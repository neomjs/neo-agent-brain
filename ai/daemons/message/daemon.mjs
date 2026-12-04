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

import fs   from 'fs-extra';
import path from 'path';

import {
    createMessageGraphIntegrityRepairCadence,
    createMessageGraphProjectionProcessor,
    startMessageDrainLoop
} from './drainCycle.mjs';
import {acquireMessageDrainLock}                           from './drainLock.mjs';
import {enforceDaemonSingleton, installDaemonExitHandlers} from '../shared/daemonSingleton.mjs';
import {getMissingMessageWalLeaves}        from '../../services/memory-core/helpers/messageWalStore.mjs';
import MailboxService                      from '../../services/memory-core/MailboxService.mjs';

const missingLeaves = getMissingMessageWalLeaves(memoryCoreConfig.messageWal,
    ['dir', 'daemonDataDir', 'pollIntervalMs', 'batchSize', 'maxRetries', 'backoffBaseMs']);

if (missingLeaves.length > 0) {
    console.error(`[Message Daemon] messageWal config leaves missing: ${missingLeaves.join(', ')} — ` +
        'sync the messageWal block from config.template.mjs into the local config.mjs ' +
        '(node ai/scripts/setup/initServerConfigs.mjs --migrate-config) and restart. Exiting.');
    process.exit(1);
}

const LOG_RETENTION_DAYS = 30;

/**
 * @summary Reads the live daemon data directory from AiConfig at use time.
 * @returns {String}
 */
function getDaemonDataDir() {
    return memoryCoreConfig.messageWal.daemonDataDir;
}

/**
 * @summary Ensures the live daemon data directory exists and returns it.
 * @returns {String}
 */
function ensureDaemonDataDir() {
    const dir = getDaemonDataDir();

    fs.ensureDirSync(dir);
    return dir;
}

/**
 * @summary Resolves the live message daemon log file path.
 * @returns {String}
 */
function getLogFile() {
    return path.join(ensureDaemonDataDir(), 'message-daemon.log');
}

/**
 * @summary Resolves the live message daemon PID file path.
 * @returns {String}
 */
function getPidFile() {
    return path.join(ensureDaemonDataDir(), 'message-daemon.pid');
}

ensureDaemonDataDir();

function rotateLogIfNewDay() {
    const logFile = getLogFile();

    if (!fs.existsSync(logFile)) return;
    try {
        const stats    = fs.statSync(logFile);
        const fileDay  = stats.mtime.toISOString().split('T')[0];
        const todayDay = new Date().toISOString().split('T')[0];
        if (fileDay !== todayDay) {
            fs.renameSync(logFile, `${logFile}.${fileDay}`);
        }
    } catch (e) {
        process.stderr.write(`[Message Daemon] Log rotation failed: ${e.message}\n`);
    }
}

function pruneOldLogs() {
    const cutoff        = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000,
          daemonDataDir = getDaemonDataDir();
    try {
        for (const entry of fs.readdirSync(daemonDataDir)) {
            if (!entry.startsWith('message-daemon.log.') || entry === 'message-daemon.log') continue;
            const fullPath = path.join(daemonDataDir, entry);
            try {
                if (fs.statSync(fullPath).mtime.getTime() < cutoff) {
                    fs.unlinkSync(fullPath);
                }
            } catch (e) {}
        }
    } catch (e) {}
}

function writeLog(level, message) {
    rotateLogIfNewDay();
    const line    = `[${new Date().toISOString()}] [PID:${process.pid}] [${level}] ${message}`,
          logFile = getLogFile();

    try {
        fs.appendFileSync(logFile, line + '\n', 'utf8');
    } catch (e) {}

    if (level === 'ERROR') {
        console.error(line);
    } else {
        console.log(line);
    }
}

pruneOldLogs();

/**
 * @summary Enforces the single-instance PID lock and installs exit/signal cleanup.
 * @protected
 */
async function enforceSingleton() {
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
}

async function main() {
    await enforceSingleton();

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
