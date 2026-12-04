import {expect, test} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'path';
import {DAEMON_EXIT_CRASH}      from '../../../../../../ai/daemons/shared/daemonExit.mjs';
import {enforceDaemonSingleton} from '../../../../../../ai/daemons/shared/daemonSingleton.mjs';

/**
 * @summary Behavioral unit tests for `ai/daemons/shared/daemonSingleton.mjs`.
 */
test.describe('enforceDaemonSingleton', () => {
    let tempDir;

    test.beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-daemon-singleton-'));
    });

    test.afterEach(() => {
        fs.removeSync(tempDir);
    });

    function createLogSpy() {
        const entries = [];
        return {
            entries,
            writeLog: (level, message) => entries.push({level, message})
        };
    }

    test('first-run creation writes current PID atomically and releasePidFile unlinks it', async () => {
        const pidFile    = path.join(tempDir, 'test-daemon.pid');
        const {writeLog} = createLogSpy();
        const sleepCalls = [];

        const {releasePidFile} = await enforceDaemonSingleton({
            pidFile,
            logPrefix   : '[Test Daemon]',
            isOwnCommand: cmd => cmd.includes('test-daemon.mjs'),
            writeLog,
            pid         : 4242,
            sleep       : async ms => sleepCalls.push(ms)
        });

        expect(fs.readFileSync(pidFile, 'utf8')).toBe('4242');
        expect(sleepCalls).toEqual([]);

        releasePidFile();
        expect(fs.existsSync(pidFile)).toBe(false);
    });

    test('live own-daemon instance receives SIGTERM, waits until dead, then reclaims PID file', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const signals             = [];
        const sleeps              = [];
        let   sigtermSent             = false;
        let   pollsAliveAfterSigterm  = 2;

        fs.writeFileSync(pidFile, '1111', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix         : '[Test Daemon]',
            isOwnCommand      : cmd => cmd.includes('daemons/test/daemon.mjs'),
            writeLog,
            waitTimeoutMs     : 3000,
            pollIntervalMs    : 100,
            pid               : 2222,
            readProcessCommand: () => 'node /repo/ai/daemons/test/daemon.mjs',
            sleep             : async ms => sleeps.push(ms),
            kill              : (targetPid, sig) => {
                signals.push({targetPid, sig});
                if (sig === 'SIGTERM') {
                    sigtermSent = true;
                } else if (sig === 0 && sigtermSent) {
                    if (pollsAliveAfterSigterm <= 0) {
                        const err = new Error('ESRCH');
                        err.code  = 'ESRCH';
                        throw err;
                    }
                    pollsAliveAfterSigterm--;
                }
            }
        });

        expect(signals).toEqual([
            {targetPid: 1111, sig: 0},
            {targetPid: 1111, sig: 'SIGTERM'},
            {targetPid: 1111, sig: 0},
            {targetPid: 1111, sig: 0},
            {targetPid: 1111, sig: 0}
        ]);
        expect(sleeps).toEqual([100, 100, 100]);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('2222');
        expect(entries.some(e => e.level === 'INFO' && e.message.includes('Sending SIGTERM'))).toBe(true);
    });

    test('live own-daemon that ignores SIGTERM escalates to SIGKILL when escalateSigkill=true', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const signals             = [];
        const sleeps              = [];

        fs.writeFileSync(pidFile, '3333', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix         : '[Test Daemon]',
            isOwnCommand      : cmd => cmd.includes('daemons/test/daemon.mjs'),
            writeLog,
            waitTimeoutMs     : 300,
            pollIntervalMs    : 100,
            escalateSigkill   : true,
            pid               : 4444,
            readProcessCommand: () => 'node ai/daemons/test/daemon.mjs',
            sleep             : async ms => sleeps.push(ms),
            kill              : (targetPid, sig) => {
                signals.push({targetPid, sig});
            }
        });

        expect(sleeps).toEqual([100, 100, 100]);
        expect(signals.filter(s => s.sig === 'SIGTERM')).toHaveLength(1);
        expect(signals.filter(s => s.sig === 'SIGKILL')).toHaveLength(1);
        expect(entries.some(e => e.level === 'WARN' && e.message.includes('Escalating to SIGKILL'))).toBe(true);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('4444');
    });

    test('non-escalating timeout (orchestrator policy) logs ERROR, skips SIGKILL, and overwrites PID', async () => {
        const pidFile             = path.join(tempDir, 'orchestrator-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const signals             = [];
        const sleeps              = [];

        fs.writeFileSync(pidFile, '5555', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix                 : '[Orchestrator]',
            isOwnCommand              : cmd => cmd.includes('ai/daemons/orchestrator/daemon.mjs'),
            writeLog,
            atomicCreate              : false,
            waitTimeoutMs             : 500,
            pollIntervalMs            : 250,
            escalateSigkill           : false,
            fallbackTerminateOnPsError: false,
            pid                       : 6666,
            readProcessCommand        : () => 'node ai/daemons/orchestrator/daemon.mjs',
            sleep                     : async ms => sleeps.push(ms),
            kill                      : (targetPid, sig) => {
                signals.push({targetPid, sig});
            }
        });

        expect(sleeps).toEqual([250, 250]);
        expect(signals.filter(s => s.sig === 'SIGTERM')).toHaveLength(1);
        expect(signals.filter(s => s.sig === 'SIGKILL')).toHaveLength(0);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('did not exit within 500ms'))).toBe(true);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('6666');
    });

    test('ps failure sends SIGTERM fallback when fallbackTerminateOnPsError=true', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const signals             = [];
        let   sigtermSent         = false;

        fs.writeFileSync(pidFile, '7777', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix                 : '[Embed Daemon]',
            isOwnCommand              : () => false,
            writeLog,
            fallbackTerminateOnPsError: true,
            pid                       : 8888,
            readProcessCommand        : () => { throw new Error('ps unavailable'); },
            sleep                     : async () => {},
            kill                      : (targetPid, sig) => {
                signals.push({targetPid, sig});
                if (sig === 'SIGTERM') {
                    sigtermSent = true;
                } else if (sig === 0 && sigtermSent) {
                    const err = new Error('ESRCH');
                    err.code  = 'ESRCH';
                    throw err;
                }
            }
        });

        expect(signals.some(s => s.targetPid === 7777 && s.sig === 'SIGTERM')).toBe(true);
        expect(entries.some(e => e.level === 'WARN' && e.message.includes('Could not verify process name'))).toBe(true);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('8888');
    });

    test('ps failure does NOT send SIGTERM when fallbackTerminateOnPsError=false', async () => {
        const pidFile             = path.join(tempDir, 'orchestrator-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const signals             = [];

        fs.writeFileSync(pidFile, '7778', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix                 : '[Orchestrator]',
            isOwnCommand              : () => true,
            writeLog,
            atomicCreate              : false,
            escalateSigkill           : false,
            fallbackTerminateOnPsError: false,
            pid                       : 8889,
            readProcessCommand        : () => { throw new Error('ps unavailable'); },
            sleep                     : async () => {},
            kill                      : (targetPid, sig) => {
                signals.push({targetPid, sig});
            }
        });

        expect(signals).toEqual([{targetPid: 7778, sig: 0}]);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('ps unavailable'))).toBe(true);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('8889');
    });

    test('unrelated live PID is never signaled and PID file is reclaimed', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const signals             = [];

        fs.writeFileSync(pidFile, '9001', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix         : '[Wake Daemon]',
            isOwnCommand      : cmd => cmd.includes('daemons/wake/daemon.mjs'),
            writeLog,
            pid               : 9002,
            readProcessCommand: () => '/usr/bin/python3 -m http.server',
            kill              : (targetPid, sig) => {
                signals.push({targetPid, sig});
            }
        });

        expect(signals).toEqual([{targetPid: 9001, sig: 0}]);
        expect(entries.some(e => e.level === 'INFO' && e.message.includes('used by a different process'))).toBe(true);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('9002');
    });

    test('dead PID is reclaimed without running ps or sending signals', async () => {
        const pidFile    = path.join(tempDir, 'test-daemon.pid');
        const {writeLog} = createLogSpy();
        let   psCalled   = false;
        const signals    = [];

        fs.writeFileSync(pidFile, '9010', 'utf8');

        await enforceDaemonSingleton({
            pidFile,
            logPrefix         : '[Message Daemon]',
            isOwnCommand      : () => true,
            writeLog,
            pid               : 9011,
            readProcessCommand: () => {
                psCalled = true;
                return '';
            },
            kill: (targetPid, sig) => {
                signals.push({targetPid, sig});
                const err = new Error('ESRCH');
                err.code  = 'ESRCH';
                throw err;
            }
        });

        expect(psCalled).toBe(false);
        expect(signals).toEqual([{targetPid: 9010, sig: 0}]);
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('9011');
    });

    for (const {label, content, pid = 4500} of [
        {label: 'empty',        content: ''},
        {label: 'whitespace',   content: '   \n'},
        {label: 'non-numeric',  content: 'corrupt-pid'},
        {label: 'trailing-junk', content: '123abc'},
        {label: 'negative',     content: '-42'},
        {label: 'zero',         content: '0'},
        {label: 'same-PID',     content: '4500', pid: 4500}
    ]) {
        test(`reclaims ${label} PID file cleanly under atomicCreate=true`, async () => {
            const pidFile             = path.join(tempDir, 'test-daemon.pid');
            const {entries, writeLog} = createLogSpy();
            let   killCalled          = false;
            let   psCalled            = false;

            fs.writeFileSync(pidFile, content, 'utf8');

            await enforceDaemonSingleton({
                pidFile,
                logPrefix         : '[Embed Daemon]',
                isOwnCommand      : () => true,
                writeLog,
                atomicCreate      : true,
                pid,
                readProcessCommand: () => {
                    psCalled = true;
                    return '';
                },
                kill: () => {
                    killCalled = true;
                }
            });

            expect(killCalled).toBe(false);
            expect(psCalled).toBe(false);
            expect(entries.some(e => e.level === 'WARN' && e.message.includes('Corrupt or stale same-PID'))).toBe(true);
            expect(fs.readFileSync(pidFile, 'utf8')).toBe(String(pid));
        });
    }

    test('concurrent EEXIST on atomic wx claim logs ERROR and exits with DAEMON_EXIT_CRASH', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const exitCodes           = [];

        const fsStub = {
            existsSync   : () => false,
            readFileSync : () => '',
            unlinkSync   : () => {},
            writeFileSync: () => {
                const err = new Error('EEXIST: file already exists');
                err.code  = 'EEXIST';
                throw err;
            }
        };

        await enforceDaemonSingleton({
            pidFile,
            logPrefix   : '[Wake Daemon]',
            isOwnCommand: () => true,
            writeLog,
            atomicCreate: true,
            pid         : 5100,
            fsImpl      : fsStub,
            exit        : code => exitCodes.push(code)
        });

        expect(exitCodes).toEqual([DAEMON_EXIT_CRASH]);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('EEXIST'))).toBe(true);
    });

    test('readFileSync EACCES preserves existing atomic PID lock without unlinking and exits on EEXIST', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const exitCodes           = [];
        let   unlinkCalls         = 0;
        let   lockContent         = '4242';

        const fsStub = {
            existsSync   : () => lockContent !== null,
            readFileSync : () => {
                const err = new Error('EACCES: permission denied');
                err.code  = 'EACCES';
                throw err;
            },
            unlinkSync   : () => {
                unlinkCalls++;
                lockContent = null;
            },
            writeFileSync: (_filePath, data, opts) => {
                if (opts?.flag === 'wx' && lockContent !== null) {
                    const err = new Error('EEXIST: file already exists');
                    err.code  = 'EEXIST';
                    throw err;
                }
                lockContent = String(data);
            }
        };

        await enforceDaemonSingleton({
            pidFile,
            logPrefix   : '[Embed Daemon]',
            isOwnCommand: () => true,
            writeLog,
            atomicCreate: true,
            pid         : 9999,
            fsImpl      : fsStub,
            exit        : code => exitCodes.push(code)
        });

        expect(unlinkCalls).toBe(0);
        expect(lockContent).toBe('4242');
        expect(exitCodes).toEqual([DAEMON_EXIT_CRASH]);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('EACCES'))).toBe(true);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('EEXIST'))).toBe(true);
    });

    test('readFileSync ENOENT race preserves contender atomic PID lock without unlinking and exits on EEXIST', async () => {
        const pidFile             = path.join(tempDir, 'test-daemon.pid');
        const {entries, writeLog} = createLogSpy();
        const exitCodes           = [];
        let   unlinkCalls         = 0;
        let   lockContent         = '4242';

        const fsStub = {
            existsSync   : () => true,
            readFileSync : () => {
                // Prior file vanished mid-read, then a contender immediately claimed the lock.
                lockContent = '4243';
                const err   = new Error('ENOENT: no such file or directory');
                err.code    = 'ENOENT';
                throw err;
            },
            unlinkSync   : () => {
                unlinkCalls++;
                lockContent = null;
            },
            writeFileSync: (_filePath, data, opts) => {
                if (opts?.flag === 'wx' && lockContent !== null) {
                    const err = new Error('EEXIST: file already exists');
                    err.code  = 'EEXIST';
                    throw err;
                }
                lockContent = String(data);
            }
        };

        await enforceDaemonSingleton({
            pidFile,
            logPrefix   : '[Embed Daemon]',
            isOwnCommand: () => true,
            writeLog,
            atomicCreate: true,
            pid         : 9999,
            fsImpl      : fsStub,
            exit        : code => exitCodes.push(code)
        });

        expect(unlinkCalls).toBe(0);
        expect(lockContent).toBe('4243');
        expect(exitCodes).toEqual([DAEMON_EXIT_CRASH]);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('Failed to check existing PID file'))).toBe(false);
        expect(entries.some(e => e.level === 'ERROR' && e.message.includes('EEXIST'))).toBe(true);
    });

    test('releasePidFile is own-PID-guarded and ENOENT-safe', async () => {
        const pidFile    = path.join(tempDir, 'test-daemon.pid');
        const {writeLog} = createLogSpy();

        const first = await enforceDaemonSingleton({
            pidFile,
            logPrefix   : '[Embed Daemon]',
            isOwnCommand: () => true,
            writeLog,
            pid         : 6100
        });

        // Another process overwrote the PID file; first.releasePidFile must NOT unlink it.
        fs.writeFileSync(pidFile, '6200', 'utf8');
        first.releasePidFile();
        expect(fs.readFileSync(pidFile, 'utf8')).toBe('6200');

        // Calling release again after the file was already removed must not throw (ENOENT-safe).
        const second = await enforceDaemonSingleton({
            pidFile,
            logPrefix   : '[Embed Daemon]',
            isOwnCommand: () => true,
            writeLog,
            atomicCreate: false,
            pid         : 6200
        });

        fs.unlinkSync(pidFile);
        expect(() => second.releasePidFile()).not.toThrow();
        expect(() => second.releasePidFile()).not.toThrow();
    });
});
