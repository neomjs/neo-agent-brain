/**
 * @summary Local supervised daemon for the A2A message WAL drain topology.
 *
 * Mirrors the memory embed daemon's deployment shape: local/orchestrator-managed profiles run this
 * process with PID/log state under `.neo-ai-data`, while containerized/single-process deployments
 * host the same loop inside Memory Core via `messageWal.inProcessDrain`. The graph replay
 * processor is intentionally injectable so topology can land before projection semantics.
 */
import Neo              from 'neo.mjs/src/Neo.mjs';
import * as core        from 'neo.mjs/src/core/_export.mjs';
import InstanceManager  from 'neo.mjs/src/manager/Instance.mjs';
import memoryCoreConfig from '../../mcp/server/memory-core/config.mjs';

import {
    createMessageGraphIntegrityRepairCadence,
    createMessageGraphProjectionProcessor,
    startMessageDrainLoop
} from './drainCycle.mjs';
import {acquireMessageDrainLock}                                                     from './drainLock.mjs';
import {createDaemonDailyLogger, enforceDaemonSingleton, installDaemonExitHandlers} from '../shared/daemonSingleton.mjs';
import {getMissingMessageWalLeaves}                                                 from '../../services/memory-core/helpers/messageWalStore.mjs';
import MailboxService                                                               from '../../services/memory-core/MailboxService.mjs';

const missingLeaves = getMissingMessageWalLeaves(memoryCoreConfig.messageWal,
    ['dir', 'daemonDataDir', 'pollIntervalMs', 'batchSize', 'maxRetries', 'backoffBaseMs']);

if (missingLeaves.length > 0) {
    console.error(`[Message Daemon] messageWal config leaves missing: ${missingLeaves.join(', ')} — ` +
        'sync the messageWal block from config.template.mjs into the local config.mjs ' +
        '(node ai/scripts/setup/initServerConfigs.mjs --migrate-config) and restart. Exiting.');
    process.exit(1);
}

const {ensureDataDir, getPidFile, pruneOldLogs, writeLog} = createDaemonDailyLogger({
    getDataDir: () => memoryCoreConfig.messageWal.daemonDataDir,
    filePrefix: 'message-daemon',
    logPrefix : '[Message Daemon]'
});

ensureDataDir();
pruneOldLogs();

async function main() {
    // Enforces the single-instance PID lock and installs exit/signal cleanup.
    const {releasePidFile} = await enforceDaemonSingleton({
        pidFile     : getPidFile(),
        logPrefix   : '[Message Daemon]',
        isOwnCommand: cmd => cmd.includes('daemons/message/daemon.mjs'),
        writeLog
    });

    installDaemonExitHandlers({
        releasePidFile,
        writeLog,
        logPrefix: '[Message Daemon]'
    });

    let drainLock;
    try {
        drainLock = acquireMessageDrainLock({dir: memoryCoreConfig.messageWal.dir, owner: 'daemon', log: writeLog});
    } catch (err) {
        if (err.code === 'DRAIN_LOCK_HELD') {
            writeLog('ERROR', `[Message Daemon] ${err.message} Exiting.`);
            process.exit(1);
        }
        throw err;
    }

    process.on('exit', () => drainLock.release());

    writeLog('INFO', `[Message Daemon] Started. Observing message WAL dir: ${memoryCoreConfig.messageWal.dir} (poll: ${memoryCoreConfig.messageWal.pollIntervalMs}ms, batch: ${memoryCoreConfig.messageWal.batchSize})`);

    startMessageDrainLoop({
        getConfig   : () => memoryCoreConfig.messageWal,
        getProcessor: () => createMessageGraphProjectionProcessor(MailboxService),
        afterCycle  : createMessageGraphIntegrityRepairCadence(MailboxService, {log: writeLog}),
        log         : writeLog
    });
}

main();
