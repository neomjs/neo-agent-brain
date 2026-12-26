/**
 * @module ai/daemons/shared/daemonSingleton
 * @summary Shared PID-file singleton enforcement and shutdown/exit handler wiring for long-lived daemons.
 *
 * Consolidates the four sibling daemon PID locks (`embed`, `message`, `wake`, `orchestrator`)
 * behind explicit policy options rather than silently flattening behavioral differences such as
 * `wx` atomic creation vs overwrite, wait/poll timings, `SIGKILL` escalation, or `ps`-error
 * fallback. Uses `execFileSync` with an argv array so PID inspection never touches a shell.
 */
import {execFileSync}                      from 'node:child_process';
import path                                from 'node:path';
import fs                                  from 'fs-extra';
import {DAEMON_EXIT_CRASH, DAEMON_EXIT_OK} from './daemonExit.mjs';

/**
 * @summary Reads the command line for a running process using `ps` without shell interpolation.
 * @param {Number} pid
 * @returns {String}
 */
function defaultReadProcessCommand(pid) {
    return execFileSync('ps', ['-p', String(pid), '-o', 'command='], {encoding: 'utf8'}).trim();
}

/**
 * @summary Removes a stale or corrupt PID file, ignoring `ENOENT` races.
 * @param {Object} fsImpl
 * @param {String} pidFile
 */
function safeUnlink(fsImpl, pidFile) {
    try {
        fsImpl.unlinkSync(pidFile);
    } catch (e) {
        if (e?.code !== 'ENOENT') {
            // Best-effort reclaim; subsequent write/wx claim determines outcome
        }
    }
}

/**
 * @summary Parses a positive integer PID from raw PID-file text, returning `NaN` for corrupt values.
 * @param {String} raw
 * @returns {Number}
 */
function parsePid(raw) {
    const trimmed = String(raw).trim();
    return /^\d+$/.test(trimmed) ? parseInt(trimmed, 10) : NaN;
}

/**
 * @summary Enforces a single-instance PID lock and returns an own-PID-guarded release handle.
 * @param {Object} options
 * @param {String} options.pidFile Target PID lock path.
 * @param {String} options.logPrefix Prefix included in diagnostic log messages.
 * @param {Function} options.isOwnCommand Predicate `(cmd: String) => Boolean` identifying this daemon.
 * @param {Function} [options.writeLog] Logger `(level: String, msg: String) => void`.
 * @param {Boolean} [options.atomicCreate=true] Claim using `{flag: 'wx'}` after reclaiming stale files.
 * @param {Number} [options.waitTimeoutMs=3000] Grace period before escalation or timeout error.
 * @param {Number} [options.pollIntervalMs=100] Poll interval while waiting for prior instance exit.
 * @param {Boolean} [options.escalateSigkill=true] Send `SIGKILL` on timeout instead of throwing.
 * @param {Boolean} [options.fallbackTerminateOnPsError=true] Send `SIGTERM` when `ps` fails instead of rethrowing.
 * @param {Number} [options.pid=process.pid] Current process PID seam for deterministic tests.
 * @param {Object} [options.fsImpl=fs] Filesystem seam for deterministic tests.
 * @param {Function} [options.kill] Signal/probe seam `(pid, signal) => void`.
 * @param {Function} [options.readProcessCommand] Command-lookup seam `(pid) => String`.
 * @param {Function} [options.sleep] Async delay seam `(ms) => Promise<void>`.
 * @param {Function} [options.exit] Process exit seam `(code) => void`.
 * @returns {Promise<{releasePidFile: Function}>}
 */
export async function enforceDaemonSingleton({
    pidFile,
    logPrefix,
    isOwnCommand,
    writeLog,
    atomicCreate               = true,
    waitTimeoutMs              = 3000,
    pollIntervalMs             = 100,
    escalateSigkill            = true,
    fallbackTerminateOnPsError = true,
    pid                        = process.pid,
    fsImpl                     = fs,
    kill                       = (p, sig) => process.kill(p, sig),
    readProcessCommand         = defaultReadProcessCommand,
    sleep                      = ms => new Promise(resolve => setTimeout(resolve, ms)),
    exit                       = code => process.exit(code)
}) {
    if (!pidFile) {
        throw new Error('enforceDaemonSingleton requires options.pidFile');
    }

    const sendSignal = (targetPid, sig) => {
        try {
            kill(targetPid, sig);
            return true
        } catch {
            return false
        }
    };

    if (fsImpl.existsSync(pidFile)) {
        try {
            const raw    = fsImpl.readFileSync(pidFile, 'utf8');
            const oldPid = parsePid(raw);

            if (Number.isNaN(oldPid) || oldPid <= 0 || oldPid === pid) {
                writeLog?.('WARN', `${logPrefix} Corrupt or stale same-PID lock file (${String(raw).trim() || 'empty'}); reclaiming.`);
                if (atomicCreate) {
                    safeUnlink(fsImpl, pidFile);
                }
            } else {
                const isAlive = sendSignal(oldPid, 0);

                if (isAlive) {
                    let shouldWait = false;
                    let psFailed   = false;
                    let cmd;

                    try {
                        cmd = readProcessCommand(oldPid);
                    } catch (psErr) {
                        if (!fallbackTerminateOnPsError) {
                            throw psErr;
                        }
                        psFailed = true;
                        writeLog?.('WARN', `${logPrefix} Could not verify process name for PID ${oldPid}. Sending SIGTERM to be safe...`);
                        shouldWait = sendSignal(oldPid, 'SIGTERM');
                    }

                    if (!psFailed) {
                        if (isOwnCommand(cmd)) {
                            writeLog?.('INFO', `${logPrefix} Found existing instance (PID: ${oldPid}). Sending SIGTERM...`);
                            shouldWait = sendSignal(oldPid, 'SIGTERM');
                        } else {
                            writeLog?.('INFO', `${logPrefix} Stale PID file found. PID ${oldPid} used by a different process. Proceeding.`);
                        }
                    }

                    if (shouldWait) {
                        const maxPolls = Math.max(1, Math.ceil(waitTimeoutMs / pollIntervalMs));
                        let   alive    = true;

                        for (let i = 0; i < maxPolls; i++) {
                            await sleep(pollIntervalMs);
                            if (!sendSignal(oldPid, 0)) {
                                alive = false;
                                break;
                            }
                        }

                        if (alive) {
                            if (escalateSigkill) {
                                writeLog?.('WARN', `${logPrefix} PID ${oldPid} did not exit after ${waitTimeoutMs}ms. Escalating to SIGKILL...`);
                                sendSignal(oldPid, 'SIGKILL');
                            } else {
                                throw new Error(`Existing daemon process ${oldPid} did not exit within ${waitTimeoutMs}ms`);
                            }
                        }
                    }
                }

                if (atomicCreate) {
                    safeUnlink(fsImpl, pidFile);
                }
            }
        } catch (e) {
            if (e?.code !== 'ENOENT') {
                writeLog?.('ERROR', `${logPrefix} Failed to check existing PID file: ${e?.message || e}`);
            }
        }
    }

    if (atomicCreate) {
        try {
            fsImpl.writeFileSync(pidFile, String(pid), {encoding: 'utf8', flag: 'wx'});
        } catch (e) {
            if (e?.code === 'EEXIST') {
                writeLog?.('ERROR', `${logPrefix} Failed to claim PID file (EEXIST). Another instance started simultaneously. Exiting.`);
                exit(DAEMON_EXIT_CRASH);
                return {releasePidFile: () => {}};
            }
            throw e;
        }
    } else {
        fsImpl.writeFileSync(pidFile, String(pid), 'utf8');
    }

    let   released       = false;
    const releasePidFile = () => {
        if (released) return;
        released = true;
        try {
            if (fsImpl.existsSync(pidFile)) {
                const currentPid = parsePid(fsImpl.readFileSync(pidFile, 'utf8'));
                if (currentPid === pid) {
                    fsImpl.unlinkSync(pidFile);
                }
            }
        } catch {
            // Best-effort release on exit
        }
    };

    return {releasePidFile};
}

/**
 * @summary Installs SIGINT, SIGTERM, exit, and uncaughtException handlers preserving exit attribution.
 * @param {Object} [options]
 * @param {Function} [options.releasePidFile] Own-PID-guarded lock release callback.
 * @param {Function} [options.onShutdown] Optional synchronous shutdown hook invoked before PID release.
 * @param {Function} [options.writeLog] Logger `(level: String, msg: String) => void`.
 * @param {String} [options.logPrefix='[Daemon]'] Prefix included in uncaught-exception logs.
 * @param {Object} [options.processRef=process] Process/EventEmitter target for listener registration.
 * @param {Function} [options.exit] Process exit seam `(code) => void`.
 * @returns {{cleanup: Function}}
 */
export function installDaemonExitHandlers({
    releasePidFile,
    onShutdown,
    writeLog,
    logPrefix  = '[Daemon]',
    processRef = process,
    exit       = code => processRef.exit(code)
} = {}) {
    let cleanedUp = false;

    const cleanup = (exitCode = DAEMON_EXIT_OK) => {
        if (cleanedUp) return;
        cleanedUp = true;

        try {
            onShutdown?.();
        } finally {
            releasePidFile?.();
        }

        exit(exitCode);
    };

    processRef.on('SIGINT',  () => cleanup(DAEMON_EXIT_OK));
    processRef.on('SIGTERM', () => cleanup(DAEMON_EXIT_OK));
    processRef.on('exit',    () => releasePidFile?.());
    processRef.on('uncaughtException', err => {
        writeLog?.('ERROR', `${logPrefix} Uncaught exception: ${err?.stack || err}`);
        cleanup(DAEMON_EXIT_CRASH);
    });

    return {cleanup};
}

/**
 * @summary Creates a lazy-dir daily-rotating dual-sink (file + console) daemon logger and path helper.
 *
 * `getDataDir` is invoked lazily on every operation (never cached at construction) so runtime
 * reads stay aligned with the live config provider while keeping this shared leaf config-free.
 * All filesystem log operations are best-effort so log integrity never gates daemon liveness.
 *
 * @param {Object}   options
 * @param {Function} options.getDataDir                 Lazy resolver returning the daemon data directory.
 * @param {String}   options.filePrefix                 Stem for `<filePrefix>.log` and `<filePrefix>.pid`.
 * @param {String}   options.logPrefix                  Prefix for rotation-failure stderr diagnostics.
 * @param {Number}   [options.retentionDays=30]         Days to retain rotated `<filePrefix>.log.*` archives.
 * @param {Object}   [options.fsImpl=fs]                Filesystem seam for deterministic tests.
 * @param {Function} [options.now=Date.now]             Clock seam (epoch ms) for deterministic tests.
 * @param {Number}   [options.pid=process.pid]          Process PID seam for deterministic tests.
 * @param {Object}   [options.consoleRef=console]       Console sink seam exposing `log` and `error`.
 * @param {Object}   [options.stderrRef=process.stderr] Stderr sink seam exposing `write`.
 * @returns {{ensureDataDir: Function, getLogFile: Function, getPidFile: Function, pruneOldLogs: Function, rotateLogIfNewDay: Function, writeLog: Function}}
 */
export function createDaemonDailyLogger({getDataDir, filePrefix, logPrefix, retentionDays = 30, fsImpl = fs, now = Date.now, pid = process.pid, consoleRef = console, stderrRef = process.stderr}) {
    const logFileName   = `${filePrefix}.log`,
          archivePrefix = `${logFileName}.`,
          pidFileName   = `${filePrefix}.pid`;

    const ensureDataDir = () => {
        const dir = getDataDir();

        fsImpl.ensureDirSync(dir);
        return dir
    };

    const getLogFile = () => path.join(ensureDataDir(), logFileName);
    const getPidFile = () => path.join(ensureDataDir(), pidFileName);

    const rotateLogIfNewDay = () => {
        const logFile = getLogFile();

        if (!fsImpl.existsSync(logFile)) return;
        try {
            const fileDay  = fsImpl.statSync(logFile).mtime.toISOString().split('T')[0],
                  todayDay = new Date(now()).toISOString().split('T')[0];

            if (fileDay !== todayDay) {
                fsImpl.renameSync(logFile, `${logFile}.${fileDay}`)
            }
        } catch (e) {
            stderrRef.write(`${logPrefix} Log rotation failed: ${e.message}\n`)
        }
    };

    const pruneOldLogs = () => {
        const cutoff        = now() - retentionDays * 24 * 60 * 60 * 1000,
              daemonDataDir = getDataDir();

        try {
            for (const entry of fsImpl.readdirSync(daemonDataDir)) {
                if (!entry.startsWith(archivePrefix) || entry === logFileName) continue;
                const fullPath = path.join(daemonDataDir, entry);

                try {
                    if (fsImpl.statSync(fullPath).mtime.getTime() < cutoff) {
                        fsImpl.unlinkSync(fullPath)
                    }
                } catch {
                    // Per-entry failure is non-fatal
                }
            }
        } catch {
            // Directory listing failure is non-fatal
        }
    };

    const writeLog = (level, message) => {
        rotateLogIfNewDay();
        const line    = `[${new Date(now()).toISOString()}] [PID:${pid}] [${level}] ${message}`,
              logFile = getLogFile();

        try {
            fsImpl.appendFileSync(logFile, line + '\n', 'utf8')
        } catch {
            // Best-effort; daemon must stay alive even if file-write fails
        }

        if (level === 'ERROR') {
            consoleRef.error(line)
        } else {
            consoleRef.log(line)
        }
    };

    return {ensureDataDir, getLogFile, getPidFile, pruneOldLogs, rotateLogIfNewDay, writeLog}
}
