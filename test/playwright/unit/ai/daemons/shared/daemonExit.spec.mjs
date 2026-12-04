import {expect, test} from '@playwright/test';
import {EventEmitter}   from 'node:events';
import fs             from 'fs-extra';
import path           from 'path';
import {fileURLToPath} from 'url';
import {DAEMON_EXIT_CRASH, DAEMON_EXIT_OK} from '../../../../../../ai/daemons/shared/daemonExit.mjs';
import {installDaemonExitHandlers}         from '../../../../../../ai/daemons/shared/daemonSingleton.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');

/**
 * @summary Behavioral and delegation coverage for the daemon exit-code and handler contract.
 *
 * 1. Behavioral tests over `DAEMON_EXIT_*` constants and `installDaemonExitHandlers` using an
 *    isolated `EventEmitter` and injected `exit` port (`SIGINT` → `0`, `SIGTERM` → `0`,
 *    `uncaughtException` → `DAEMON_EXIT_CRASH`, `exit` → release-only, `onShutdown` ordering,
 *    and double-signal idempotency).
 * 2. Concise delegation checks verifying all four daemons delegate singleton locking and exit
 *    handler installation to `../shared/daemonSingleton.mjs` with zero bare `process.exit()`.
 */

const DAEMONS = [
    {key: 'orchestrator', file: 'ai/daemons/orchestrator/daemon.mjs'},
    {key: 'embed',        file: 'ai/daemons/embed/daemon.mjs'},
    {key: 'message',      file: 'ai/daemons/message/daemon.mjs'},
    {key: 'wake',         file: 'ai/daemons/wake/daemon.mjs'}
];

/**
 * @summary Reads a daemon source file with comments stripped so assertions evaluate executable code only.
 * @param {String} relativePath
 * @returns {String}
 */
function readCode(relativePath) {
    return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
}

test.describe('daemon exit-code contract', () => {
    test('success and crash are DISTINCT codes, and success is 0', () => {
        expect(DAEMON_EXIT_OK).toBe(0);
        expect(DAEMON_EXIT_CRASH).not.toBe(DAEMON_EXIT_OK);
        expect(Number.isInteger(DAEMON_EXIT_CRASH)).toBe(true);
        expect(DAEMON_EXIT_CRASH).toBeGreaterThan(0);
    });

    test('SIGINT exits with DAEMON_EXIT_OK and runs onShutdown before releasePidFile', () => {
        const proc   = new EventEmitter();
        const order  = [];
        const exits  = [];

        installDaemonExitHandlers({
            processRef    : proc,
            logPrefix     : '[Test Daemon]',
            onShutdown    : () => order.push('shutdown'),
            releasePidFile: () => order.push('release'),
            exit          : code => exits.push(code)
        });

        proc.emit('SIGINT', 'SIGINT');

        expect(order).toEqual(['shutdown', 'release']);
        expect(exits).toEqual([DAEMON_EXIT_OK]);
    });

    test('SIGTERM exits with DAEMON_EXIT_OK and runs onShutdown before releasePidFile', () => {
        const proc  = new EventEmitter();
        const order = [];
        const exits = [];

        installDaemonExitHandlers({
            processRef    : proc,
            logPrefix     : '[Test Daemon]',
            onShutdown    : () => order.push('shutdown'),
            releasePidFile: () => order.push('release'),
            exit          : code => exits.push(code)
        });

        proc.emit('SIGTERM', 'SIGTERM');

        expect(order).toEqual(['shutdown', 'release']);
        expect(exits).toEqual([DAEMON_EXIT_OK]);
    });

    test('uncaughtException logs ERROR, cleans up, and exits with DAEMON_EXIT_CRASH', () => {
        const proc  = new EventEmitter();
        const order = [];
        const exits = [];
        const logs  = [];

        installDaemonExitHandlers({
            processRef    : proc,
            logPrefix     : '[Test Daemon]',
            writeLog      : (level, message) => logs.push({level, message}),
            onShutdown    : () => order.push('shutdown'),
            releasePidFile: () => order.push('release'),
            exit          : code => exits.push(code)
        });

        proc.emit('uncaughtException', new Error('boom'));

        expect(order).toEqual(['shutdown', 'release']);
        expect(exits).toEqual([DAEMON_EXIT_CRASH]);
        expect(logs).toHaveLength(1);
        expect(logs[0].level).toBe('ERROR');
        expect(logs[0].message).toContain('[Test Daemon] Uncaught exception:');
        expect(logs[0].message).toContain('boom');
    });

    test('exit event calls releasePidFile ONLY without calling exit()', () => {
        const proc     = new EventEmitter();
        let   released = 0;
        const exits    = [];

        installDaemonExitHandlers({
            processRef    : proc,
            logPrefix     : '[Test Daemon]',
            releasePidFile: () => { released++; },
            exit          : code => exits.push(code)
        });

        proc.emit('exit', DAEMON_EXIT_CRASH);

        expect(released).toBe(1);
        expect(exits).toEqual([]);
    });

    test('double-signal cleanup is idempotent and invokes exit once', () => {
        const proc  = new EventEmitter();
        const order = [];
        const exits = [];

        installDaemonExitHandlers({
            processRef    : proc,
            logPrefix     : '[Test Daemon]',
            onShutdown    : () => order.push('shutdown'),
            releasePidFile: () => order.push('release'),
            exit          : code => exits.push(code)
        });

        proc.emit('SIGINT', 'SIGINT');
        proc.emit('SIGTERM', 'SIGTERM');

        expect(order).toEqual(['shutdown', 'release']);
        expect(exits).toEqual([DAEMON_EXIT_OK]);
    });

    for (const daemon of DAEMONS) {
        test(`${daemon.key} — delegates singleton and exit handlers to ../shared/daemonSingleton.mjs without bare process.exit()`, () => {
            const code = readCode(daemon.file);

            expect(code).toContain("from '../shared/daemonSingleton.mjs'");
            expect(code).toContain('enforceDaemonSingleton');
            expect(code).toContain('installDaemonExitHandlers');
            expect(code).not.toMatch(/process\.exit\(\s*\)/);
            expect(code).not.toMatch(/process\.on\(\s*'(SIGINT|SIGTERM|uncaughtException)'/);
        });
    }
});
