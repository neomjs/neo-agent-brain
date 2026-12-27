/**
 * @summary Embed daemon for the `add_memory` write-ahead log.
 *
 * Durably drains the JSONL WAL that `MemoryService.addMemory` appends every agent turn —
 * the daemon half of the never-fail `add_memory` design: polls the pending
 * backlog on a config-driven interval, embeds batches into the memory content store with
 * retry/backoff, reconciles embed markers, compensates purge races, and prunes reconciled
 * segments. Crash/restart-safe by construction — the WAL is the durable source of truth;
 * an interrupted cycle simply leaves records pending for the next pass (`collection.add`
 * is idempotent per id at worst-duplicate level).
 *
 * A second loop drains the accepted-message WAL into the message collection the same way, so A2A
 * messages become semantically searchable (`MESSAGE_WAL_STORE` in `./drainCycle.mjs`).
 *
 * Sibling of `ai/daemons/message/daemon.mjs`: same orchestrator supervision
 * (`taskDefinitions.mjs` → `embedDaemon`, continuous task), same singleton PID lock, same
 * dual-sink logging contract. Drain logic lives in `./drainCycle.mjs` so specs exercise the
 * exact production path without spawning this process.
 *
 * **Diagnostic log persistence:**
 * All lines are written to both stdout (live observability) and
 * `.neo-ai-data/embed-daemon/embed-daemon.log` (post-hoc audit), format
 * `[ISO-timestamp] [PID:NNN] [LEVEL] message`, with daily rotation and retention pruning.
 */
// Neo namespace bootstrap (entry-point invariant): `Neo` + `core/_export` populate
// `globalThis.Neo` so any consumed class file relying on `Neo.setupClass()` works
// at module-load. `InstanceManager` binds `Neo.find` / `Neo.findFirst` / `Neo.get`
// aliases + sets `Base.instanceManagerAvailable=true` + consumes pre-singleton
// `Neo.idMap`. All 3 MUST run before consumed class imports.
import Neo              from 'neo.mjs/src/Neo.mjs';
import * as core        from 'neo.mjs/src/core/_export.mjs';
import InstanceManager  from 'neo.mjs/src/manager/Instance.mjs';
import memoryCoreConfig from '../../mcp/server/memory-core/config.mjs';

import StorageRouter                                                                from '../../services/memory-core/managers/StorageRouter.mjs';
import {createDaemonDailyLogger, enforceDaemonSingleton, installDaemonExitHandlers} from '../shared/daemonSingleton.mjs';
import {startEmbedDrainLoops}                                                       from './drainCycle.mjs';
import {acquireDrainLock}                                                           from './drainLock.mjs';
import {getMissingMemoryWalLeaves}                                                  from '../../services/memory-core/helpers/memoryWalStore.mjs';
import {getMissingMessageWalLeaves}                                                 from '../../services/memory-core/helpers/messageWalStore.mjs';

// Stale-config boot guard: the gitignored config.mjs is a MATERIALIZED template copy — on a
// deployment whose overlay predates the memoryWal daemon leaves they resolve undefined, and
// everything below (data dir, log paths, poll loop) would crash with an unactionable TypeError.
// The message loop reads the messageWal leaves the same way, and a missing `dir` there would
// drain nothing in silence. Fail loud + name the fix instead; the orchestrator's restart cooldown
// surfaces the line.
const missingLeaves = [
    ...getMissingMemoryWalLeaves(memoryCoreConfig.memoryWal,
        ['dir', 'daemonDataDir', 'pollIntervalMs', 'batchSize', 'maxRetries', 'backoffBaseMs', 'retentionLimit']).map(leaf => `memoryWal.${leaf}`),
    ...getMissingMessageWalLeaves(memoryCoreConfig.messageWal,
        ['dir', 'pollIntervalMs', 'batchSize', 'maxRetries', 'backoffBaseMs']).map(leaf => `messageWal.${leaf}`)
];

if (missingLeaves.length > 0) {
    console.error(`[Embed Daemon] config leaves missing: ${missingLeaves.join(', ')} — ` +
        'sync the memoryWal/messageWal blocks from config.template.mjs into the local config.mjs ' +
        '(node ai/scripts/setup/initServerConfigs.mjs --migrate-config) and restart. Exiting.');
    process.exit(1);
}

const {ensureDataDir, getPidFile, pruneOldLogs, writeLog} = createDaemonDailyLogger({
    getDataDir: () => memoryCoreConfig.memoryWal.daemonDataDir,
    filePrefix: 'embed-daemon',
    logPrefix : '[Embed Daemon]'
});

// Ensure daemon data dir exists and reap archived logs older than the retention window at startup
ensureDataDir();
pruneOldLogs();

// Start loop
async function main() {
    // Enforces the one-instance-per-data-dir singleton contract and installs exit/signal cleanup.
    const {releasePidFile} = await enforceDaemonSingleton({
        pidFile     : getPidFile(),
        logPrefix   : '[Embed Daemon]',
        isOwnCommand: cmd => cmd.includes('daemons/embed/daemon.mjs'),
        writeLog
    });

    installDaemonExitHandlers({
        releasePidFile,
        writeLog,
        logPrefix: '[Embed Daemon]'
    });

    await StorageRouter.ready();

    // Sole-drainer guard: claim the per-WAL-directory drain lock BEFORE the loop. enforceSingleton
    // (above) already resolved daemon-vs-daemon succession, so any prior daemon's lock is now a dead
    // pid the claim reclaims as stale; a LIVE holder here means a SECOND host (an in-process server
    // loop) drains the same dir — a misconfiguration that silently corrupts markers. Fail loud.
    let drainLock;
    try {
        drainLock = acquireDrainLock({dir: memoryCoreConfig.memoryWal.dir, owner: 'daemon', log: writeLog});
    } catch (err) {
        if (err.code === 'DRAIN_LOCK_HELD') {
            writeLog('ERROR', `[Embed Daemon] ${err.message} Exiting.`);
            process.exit(1);
        }
        throw err;
    }

    // Release on every clean exit path: installDaemonExitHandlers' cleanup() calls process.exit(), so the
    // 'exit' listener fires for SIGINT/SIGTERM/uncaughtException too. A SIGKILL leaves the lock for
    // the next daemon to reclaim as stale.
    process.on('exit', () => drainLock.release());

    writeLog('INFO', `[Embed Daemon] Started. Draining WAL dir: ${memoryCoreConfig.memoryWal.dir} (poll: ${memoryCoreConfig.memoryWal.pollIntervalMs}ms, batch: ${memoryCoreConfig.memoryWal.batchSize})`);

    // The shared loop host (`drainCycle.mjs`) owns cycle scheduling, per-cycle config/collection
    // resolution, and failure absorption; this process wrapper owns PID/lifecycle/logging only.
    startEmbedDrainLoops({
        getMemoryCollection : () => StorageRouter.getMemoryCollection(),
        getMessageCollection: () => StorageRouter.getMessageCollection(),
        getMemoryConfig     : () => memoryCoreConfig.memoryWal,
        getMessageConfig    : () => memoryCoreConfig.messageWal,
        expectedDimension   : memoryCoreConfig.vectorDimension,
        log                 : writeLog
    });
}

main();
