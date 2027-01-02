import {EventEmitter} from 'node:events';
import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import {
    ASSISTIVE_ACCESS_REFUSAL_REASON,
    AUTOMATION_ACCESS_REFUSAL_REASON,
    PRIVILEGE_VIOLATION_REFUSAL_REASON,
    SEAT_WINDOW_FILE,
    assistiveAccessRefusal,
    convertNsScreenRectToTopLeft,
    desktopRectToDisplayRelative,
    formatHostWindowError,
    isAssistiveAccessError,
    isWindowRect,
    isWindowRefusal,
    listHostDisplays,
    listHostDisplaysArgs,
    matchDisplayForRect,
    normalizeDisplayId,
    normalizeDisplayUuid,
    normalizeWindowTarget,
    parseHostDisplays,
    parseWindowRect,
    placeDevToolsWindowRect,
    placeSeatWindow,
    placeWindowRectArgs,
    readSeatWindowRecord,
    readSeatWindowRect,
    readWindowRectArgs,
    resolveTargetRectOnDisplay,
    sameWindowRect,
    settleSeatWindowPlacement,
    waitForSeatWindowRect,
    windowRefusalRemedy,
    writeSeatWindowRecord,
    writeSeatWindowTarget
} from '../../../../../../ai/services/fleet/seatWindowRect.mjs';

const
    RECT         = {x: 2056, y: 30, width: 892, height: 1055},
    OTHER        = {x: 79, y: 39, width: 1280, height: 820},
    REL_RECT     = {x: 960, y: 0, width: 960, height: 1067},
    LAPTOP_UUID  = '37D8832A-2D66-02CA-B9F7-8F30A301B230',
    BENQ_UUID    = 'CD0777E9-12A6-4060-A69A-A0721A04AD24',
    OVERHEAD_UUID = '9B2E6C10-55AF-44B1-81D2-77B8E9F10003',
    OWNER        = {pid: 4242, startedAt: '2026-10-29T10:00:00.000Z'};

test.describe('seatWindowRect — a GUI seat\'s window rectangle across stop and start', () => {
    test('a rectangle is four finite numbers with a positive size; sameness is to the point', () => {
        expect(isWindowRect(RECT)).toBe(true);
        expect(isWindowRect({x: 0, y: 0, width: 0, height: 10})).toBe(false);
        expect(isWindowRect({x: '1', y: 2, width: 3, height: 4})).toBe(false);
        expect(isWindowRect(null)).toBe(false);
        expect(sameWindowRect(RECT, {...RECT, x: 2056.4})).toBe(true);
        expect(sameWindowRect(RECT, {...RECT, x: 2057})).toBe(false);
    });

    test('the CoreGraphics read argv and System Events fallback place argv address the process by unix id, and the answer parses as four integers', () => {
        const read = readWindowRectArgs(71976).join('\n');

        expect(read).toContain('JavaScript');
        expect(read).toContain('CoreGraphics');
        expect(read).toContain('CGWindowListCopyWindowInfo');
        expect(read).toContain('w.kCGWindowOwnerPID === 71976');
        expect(read).toContain('w.kCGWindowLayer === 0');
        expect(read).not.toContain('System Events');
        expect(read).not.toContain('set position');

        const place = placeWindowRectArgs(71976, {x: 2056.4, y: 30, width: 892, height: 1055}, OTHER).join('\n');

        expect(place).toContain('first window whose position is {79, 39} and size is {1280, 820}');
        expect(place).toContain('set position of targetWin to {2056, 30}');
        expect(place).toContain('set size of targetWin to {892, 1055}');
        expect(place).not.toContain('window 1');

        const placeWithoutCurrent = placeWindowRectArgs(71976, {x: 2056.4, y: 30, width: 892, height: 1055}).join('\n');
        expect(placeWithoutCurrent).toContain('repeat with w in windows');
        expect(placeWithoutCurrent).toContain('set position of targetWin to {2056, 30}');
        expect(placeWithoutCurrent).not.toContain('window 1');

        expect(() => readWindowRectArgs(0)).toThrow(/positive integer pid/);
        expect(() => placeWindowRectArgs('71976; rm', RECT)).toThrow(/positive integer pid/);

        expect(parseWindowRect('2056, 30, 892, 1055\n')).toEqual(RECT);
        expect(parseWindowRect('2056, 30, 892')).toBeNull();
        expect(parseWindowRect('a, b, c, d')).toBeNull();
        expect(parseWindowRect('2056, 30, 0, 1055')).toBeNull();
        expect(parseWindowRect('')).toBeNull();
    });

    test('Antigravity CDP placement proves profile listener ownership via withOwnedAntigravityCdp, grants windowManagement, polls until the frame settles, and falls back to System Events on failure (#1351)', async () => {
        const
            home        = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-devtools-'))),
            browserPath = '/devtools/browser/7db79dc6-dd64-4a12-9abc-0123456789ab';

        fs.writeFileSync(path.join(home, 'DevToolsActivePort'), `54648\n${browserPath}\n`);

        const
            rpcLog          = [],
            listenerCalls   = [],
            socketOptions   = [];
        let
            polls           = 0,
            evalException   = null;

        class FakeWebSocket extends EventEmitter {
            static OPEN = 1;

            constructor(url, options) {
                super();
                this.url        = url;
                this.readyState = 0;
                socketOptions.push({url, options});
                queueMicrotask(() => {
                    this.readyState = FakeWebSocket.OPEN;
                    this.emit('open')
                })
            }

            send(raw) {
                const msg = JSON.parse(raw);
                rpcLog.push(msg);
                queueMicrotask(() => {
                    if (msg.method === 'Target.getTargets') {
                        polls += 1;
                        const targetInfos = polls === 1
                            ? [{targetId: 't0', type: 'page', url: 'about:blank'}]
                            : [{targetId: 't1', type: 'page', url: 'https://127.0.0.1:49939/c/abc'}];
                        this.emit('message', Buffer.from(JSON.stringify({id: msg.id, result: {targetInfos}})));
                        return
                    }
                    if (msg.method === 'Browser.grantPermissions') {
                        this.emit('message', Buffer.from(JSON.stringify({id: msg.id, result: {}})));
                        return
                    }
                    if (msg.method === 'Target.attachToTarget') {
                        this.emit('message', Buffer.from(JSON.stringify({id: msg.id, result: {sessionId: 'sess-1'}})));
                        return
                    }
                    if (msg.method === 'Runtime.evaluate') {
                        const result = evalException
                            ? {result: {type: 'object'}, exceptionDetails: evalException}
                            : {result: {value: RECT}};
                        this.emit('message', Buffer.from(JSON.stringify({id: msg.id, sessionId: msg.sessionId, result})))
                    }
                })
            }

            close() {
                this.readyState = 3;
                this.emit('close')
            }

            terminate() {
                this.readyState = 3;
                this.emit('close')
            }
        }

        const verifyProfileListener = async input => {
            listenerCalls.push(input);
            return {
                verified           : true,
                processTreeVerified: true,
                profileDirectory   : input.profileDirectory,
                port               : input.port,
                browserPath        : input.browserPath,
                pid                : input.expectedProcess.pid,
                startedAt          : input.expectedProcess.startedAt
            }
        };

        // 1. Unverified listener (pid mismatch) refuses before opening any socket
        const mismatchPlaced = await placeDevToolsWindowRect(RECT, {
            instanceHome         : home,
            expectedProcess      : OWNER,
            verifyProfileListener: async input => ({
                verified           : true,
                processTreeVerified: true,
                profileDirectory   : input.profileDirectory,
                port               : input.port,
                browserPath        : input.browserPath,
                pid                : 9999,
                startedAt          : input.expectedProcess.startedAt
            }),
            WebSocketCtor: FakeWebSocket,
            pollMs       : 1,
            timeoutMs    : 200
        });

        expect(mismatchPlaced).toBe(false);
        expect(socketOptions).toHaveLength(0);

        // 2. Verified listener connects with maxPayload, grants windowManagement, and evaluates moveTo/resizeTo
        const placed = await placeDevToolsWindowRect(
            {...RECT, x: 2056.4},
            {
                instanceHome         : home,
                expectedProcess      : OWNER,
                verifyProfileListener,
                WebSocketCtor        : FakeWebSocket,
                pollMs               : 1,
                timeoutMs            : 500
            }
        );

        expect(placed).toBe(true);
        expect(listenerCalls).toHaveLength(1);
        expect(listenerCalls[0]).toMatchObject({
            profileDirectory: home,
            port            : 54648,
            browserPath,
            expectedProcess : OWNER
        });
        expect(socketOptions[0]).toEqual({
            url    : `ws://127.0.0.1:54648${browserPath}`,
            options: {maxPayload: 4 * 1024 * 1024}
        });
        expect(rpcLog.map(m => m.method)).toEqual([
            'Target.getTargets',
            'Target.getTargets',
            'Browser.grantPermissions',
            'Target.attachToTarget',
            'Runtime.evaluate'
        ]);
        expect(rpcLog[2].params).toEqual({
            permissions: ['windowManagement'],
            origin     : 'https://127.0.0.1:49939'
        });
        expect(rpcLog[4]).toMatchObject({
            sessionId: 'sess-1',
            params   : {
                expression : 'window.moveTo(2056, 30); window.resizeTo(892, 1055); window.moveTo(2056, 30);',
                userGesture: true
            }
        });

        // 3. Runtime.evaluate exceptionDetails is treated as not placed (false)
        evalException = {text: 'TypeError: window.moveTo failed'};
        expect(await placeDevToolsWindowRect(RECT, {
            instanceHome         : home,
            expectedProcess      : OWNER,
            verifyProfileListener,
            WebSocketCtor        : FakeWebSocket,
            pollMs               : 1,
            timeoutMs            : 500
        })).toBe(false);
        evalException = null;

        // 4. placeSeatWindow for antigravity polls readSeatWindowRect until the frame settles, without calling System Events
        const
            osascriptCalls = [],
            readAnswers    = ['79, 39, 1280, 820', '2056, 30, 892, 1055'],
            execFileFn     = async (file, args) => {
                osascriptCalls.push([file, args]);
                return {stdout: readAnswers.shift() ?? '2056, 30, 892, 1055'}
            };

        const observed = await placeSeatWindow(OWNER.pid, RECT, {
            execFileFn,
            platform       : 'darwin',
            instanceHome   : home,
            harnessType    : 'antigravity',
            expectedProcess: OWNER,
            pollMs         : 1,
            placeDevToolsFn: async (rect, opts) => placeDevToolsWindowRect(rect, {
                ...opts,
                verifyProfileListener,
                WebSocketCtor: FakeWebSocket
            })
        });

        expect(observed).toEqual(RECT);
        expect(osascriptCalls).toHaveLength(2);
        expect(osascriptCalls.every(([, args]) => args.join('\n').includes('CGWindowListCopyWindowInfo'))).toBe(true);
        expect(osascriptCalls.some(([, args]) => args.join('\n').includes('set position'))).toBe(false);

        // 5. Non-antigravity harnessType ignores instanceHome CDP and goes straight to System Events
        const nonAgCalls = [];
        let   cdpCalled  = false;
        const nonAgObserved = await placeSeatWindow(OWNER.pid, RECT, {
            execFileFn     : async (file, args) => { nonAgCalls.push([file, args]); return {stdout: '2056, 30, 892, 1055'} },
            platform       : 'darwin',
            instanceHome   : home,
            harnessType    : 'claude-desktop',
            expectedProcess: OWNER,
            currentRect    : OTHER,
            placeDevToolsFn: async () => { cdpCalled = true; return true }
        });

        expect(nonAgObserved).toEqual(RECT);
        expect(cdpCalled).toBe(false);
        expect(nonAgCalls).toHaveLength(2);
        expect(nonAgCalls[0][1].join('\n')).toContain('first window whose position is {79, 39} and size is {1280, 820}');
        expect(nonAgCalls[0][1].join('\n')).toContain('set position of targetWin to {2056, 30}');
        expect(nonAgCalls[0][1].join('\n')).not.toContain('window 1');

        // 6. Antigravity seat where CDP fails falls back to System Events placement and succeeds
        const fallbackCalls = [];
        evalException = {text: 'CDP move failed'};
        const fallbackObserved = await placeSeatWindow(OWNER.pid, RECT, {
            execFileFn     : async (file, args) => { fallbackCalls.push([file, args]); return {stdout: '2056, 30, 892, 1055'} },
            platform       : 'darwin',
            instanceHome   : home,
            harnessType    : 'antigravity',
            expectedProcess: OWNER,
            currentRect    : OTHER,
            pollMs         : 1,
            placeDevToolsFn: async (rect, opts) => placeDevToolsWindowRect(rect, {
                ...opts,
                verifyProfileListener,
                WebSocketCtor: FakeWebSocket
            })
        });

        expect(fallbackObserved).toEqual(RECT);
        expect(fallbackCalls).toHaveLength(2);
        expect(fallbackCalls[0][1].join('\n')).toContain('first window whose position is {79, 39} and size is {1280, 820}');
        expect(fallbackCalls[0][1].join('\n')).toContain('set position of targetWin to {2056, 30}');
        expect(fallbackCalls[1][1].join('\n')).toContain('CGWindowListCopyWindowInfo');
    });

    test('read and place run osascript on darwin only, never throw, and the placement reports the read-back', async () => {
        const calls      = [];
        const execFileFn = async (file, args) => { calls.push([file, args]); return {stdout: '2056, 30, 892, 1055'} };

        expect(await readSeatWindowRect(4242, {execFileFn, platform: 'linux'})).toBeNull();
        expect(calls).toEqual([]);

        expect(await readSeatWindowRect(4242, {execFileFn, platform: 'darwin'})).toEqual(RECT);
        expect(calls[0][0]).toBe('osascript');

        expect(await placeSeatWindow(4242, RECT, {execFileFn, platform: 'darwin', currentRect: OTHER})).toEqual(RECT);
        expect(calls).toHaveLength(3);
        expect(calls[1][1].join('\n')).toContain('set position of targetWin to {2056, 30}');
        expect(calls[1][1].join('\n')).not.toContain('window 1');

        const missingWindow = async () => { throw new Error('System Events got an error: Can’t get window 1 of process 1. Invalid index. (-1719)') };
        expect(isAssistiveAccessError(new Error('Can’t get window 1. Invalid index. (-1719)'))).toBe(false);
        expect(await readSeatWindowRect(4242, {execFileFn: missingWindow, platform: 'darwin'})).toBeNull();
        expect(await placeSeatWindow(4242, RECT, {execFileFn: missingWindow, platform: 'darwin'})).toBeNull();

        const refusing = async () => { throw new Error('System Events got an error: osascript is not allowed assistive access. (-25211)') };
        expect(isAssistiveAccessError(new Error('osascript is not allowed assistive access. (-25211)'))).toBe(true);
        expect(assistiveAccessRefusal(new Error('osascript is not allowed assistive access. (-25211)'))).toEqual({
            refused: true,
            reason : ASSISTIVE_ACCESS_REFUSAL_REASON
        });
        expect(assistiveAccessRefusal({stderr: 'execution error: Not authorized to send Apple events to System Events. (-1743)'})).toEqual({
            refused: true,
            reason : AUTOMATION_ACCESS_REFUSAL_REASON
        });
        expect(assistiveAccessRefusal({stderr: 'execution error: A privilege violation occurred. (-10004)'})).toEqual({
            refused: true,
            reason : PRIVILEGE_VIOLATION_REFUSAL_REASON
        });
        expect(windowRefusalRemedy(ASSISTIVE_ACCESS_REFUSAL_REASON)).toBe('grant Accessibility permission to Neo Harness.app in System Settings');
        expect(windowRefusalRemedy(AUTOMATION_ACCESS_REFUSAL_REASON)).toBe('grant Automation of System Events permission to Neo Harness.app in System Settings');
        expect(windowRefusalRemedy(PRIVILEGE_VIOLATION_REFUSAL_REASON)).toBeNull();
        expect(await readSeatWindowRect(4242, {execFileFn: refusing, platform: 'darwin'})).toEqual({
            refused: true,
            reason : ASSISTIVE_ACCESS_REFUSAL_REASON
        });
        expect(await placeSeatWindow(4242, RECT, {execFileFn: refusing, platform: 'darwin'})).toEqual({
            refused: true,
            reason : ASSISTIVE_ACCESS_REFUSAL_REASON
        });
        expect(isWindowRefusal({refused: true, reason: ASSISTIVE_ACCESS_REFUSAL_REASON})).toBe(true);
        expect(isWindowRefusal(RECT)).toBe(false);
        expect(await placeSeatWindow(4242, {x: 1, y: 1, width: 0, height: 0}, {execFileFn, platform: 'darwin'})).toBeNull();
    });

    test('waiting for the first window polls the reader until a rectangle or the bound, and short-circuits immediately on macOS Accessibility denial (#1301)', async () => {
        const answers = [null, null, RECT];
        let   clock   = 0;
        const sleeps  = [];

        const rect = await waitForSeatWindowRect(7, {readFn: async () => answers.shift() ?? null, timeoutMs: 1000, pollMs: 100, now: () => clock, sleep: async ms => { sleeps.push(ms); clock += ms }});

        expect(rect).toEqual(RECT);
        expect(sleeps).toEqual([100, 100]);

        clock = 0;
        expect(await waitForSeatWindowRect(7, {readFn: async () => null, timeoutMs: 250, pollMs: 100, now: () => clock, sleep: async ms => { clock += ms }})).toBeNull();

        let   deniedCalls  = 0;
        const deniedSleeps = [];
        const deniedResult = await waitForSeatWindowRect(7, {
            readFn   : pid => readSeatWindowRect(pid, {
                execFileFn: async () => {
                    deniedCalls += 1;
                    throw new Error('System Events got an error: osascript is not allowed assistive access. (-25211)')
                },
                platform: 'darwin'
            }),
            timeoutMs: 20000,
            pollMs   : 250,
            now      : () => 0,
            sleep    : async ms => { deniedSleeps.push(ms) }
        });

        expect(deniedResult).toEqual({refused: true, reason: ASSISTIVE_ACCESS_REFUSAL_REASON});
        expect(deniedCalls).toBe(1);
        expect(deniedSleeps).toEqual([]);

        let   thrownCalls  = 0;
        const thrownResult = await waitForSeatWindowRect(7, {
            readFn   : async () => {
                thrownCalls += 1;
                throw new Error('osascript is not allowed assistive access (-25211)')
            },
            timeoutMs: 20000,
            pollMs   : 250,
            now      : () => 0,
            sleep    : async ms => { deniedSleeps.push(ms) }
        });

        expect(thrownResult).toEqual({refused: true, reason: ASSISTIVE_ACCESS_REFUSAL_REASON});
        expect(thrownCalls).toBe(1);
        expect(deniedSleeps).toEqual([]);
    });

    test('the record is written atomically beside the lease, mode 0600, and read back only when valid', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-rect-'));

        expect(writeSeatWindowRecord({instanceHome: home, agentId: 'seat', harnessType: 'antigravity', rect: {x: 1, y: 1, width: 0, height: 1}})).toMatch(/not usable/);
        expect(readSeatWindowRecord(home)).toBeNull();

        expect(writeSeatWindowRecord({instanceHome: home, agentId: 'seat', harnessType: 'antigravity', rect: {...RECT, x: 2056.4}, capturedAt: '2026-10-17T15:00:00.000Z'})).toBeNull();

        const file = path.join(home, SEAT_WINDOW_FILE);

        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({version: 1, agentId: 'seat', harnessType: 'antigravity', rect: RECT, capturedAt: '2026-10-17T15:00:00.000Z'});
        expect(readSeatWindowRecord(home)).toMatchObject({rect: RECT, harnessType: 'antigravity'});

        fs.writeFileSync(file, JSON.stringify({version: 1, rect: {x: 1, y: 2, width: -3, height: 4}}));
        expect(readSeatWindowRecord(home)).toBeNull();

        fs.writeFileSync(file, '{not json');
        expect(readSeatWindowRecord(home)).toBeNull();

        fs.writeFileSync(path.join(home, 'file-as-dir'), '');
        expect(writeSeatWindowRecord({instanceHome: path.join(home, 'file-as-dir', 'deeper'), agentId: 'seat', harnessType: 'antigravity', rect: RECT})).toMatch(/ENOTDIR|not a directory|EEXIST/i);
    });

    test('NSScreen bottom-left Y-up to CoreGraphics top-left Y-down conversion works across primary and above/below/left/right secondary displays', async () => {
        // Primary display 2056x1329 (25px menu bar top, 75px dock left)
        const primaryHeight = 1329;
        expect(convertNsScreenRectToTopLeft({x: 0, y: 0, width: 2056, height: 1329}, primaryHeight))
            .toEqual({x: 0, y: 0, width: 2056, height: 1329});
        expect(convertNsScreenRectToTopLeft({x: 75, y: 0, width: 1981, height: 1304}, primaryHeight))
            .toEqual({x: 75, y: 25, width: 1981, height: 1304});

        // External display RIGHT of primary (3840x2160, top-aligned at yTop = 0 -> Cocoa y = 1329 - 2160 = -831)
        expect(convertNsScreenRectToTopLeft({x: 2056, y: -831, width: 3840, height: 2160}, primaryHeight))
            .toEqual({x: 2056, y: 0, width: 3840, height: 2160});
        // External RIGHT workArea (25px menu bar -> Cocoa visibleFrame height 2135 at y = -831)
        expect(convertNsScreenRectToTopLeft({x: 2056, y: -831, width: 3840, height: 2135}, primaryHeight))
            .toEqual({x: 2056, y: 25, width: 3840, height: 2135});

        // External display ABOVE primary (2560x1440 -> Cocoa y = 1329 -> yTop = 1329 - (1329 + 1440) = -1440)
        expect(convertNsScreenRectToTopLeft({x: 0, y: 1329, width: 2560, height: 1440}, primaryHeight))
            .toEqual({x: 0, y: -1440, width: 2560, height: 1440});
        expect(convertNsScreenRectToTopLeft({x: 0, y: 1329, width: 2560, height: 1415}, primaryHeight))
            .toEqual({x: 0, y: -1415, width: 2560, height: 1415});

        // External display BELOW primary (1920x1080 -> Cocoa y = -1080 -> yTop = 1329 - (-1080 + 1080) = 1329)
        expect(convertNsScreenRectToTopLeft({x: 0, y: -1080, width: 1920, height: 1080}, primaryHeight))
            .toEqual({x: 0, y: 1329, width: 1920, height: 1080});

        // External display LEFT of primary, bottom-aligned (2560x1440 -> Cocoa x = -2560, y = 0 -> yTop = 1329 - 1440 = -111)
        expect(convertNsScreenRectToTopLeft({x: -2560, y: 0, width: 2560, height: 1440}, primaryHeight))
            .toEqual({x: -2560, y: -111, width: 2560, height: 1440});

        // JXA argv uses AppKit NSScreen + CGMainDisplayID + CGDisplayCreateUUIDFromDisplayID with zero System Events / TCC calls
        const args = listHostDisplaysArgs().join('\n');
        expect(args).toContain('AppKit');
        expect(args).toContain('CoreFoundation');
        expect(args).toContain('NSScreen');
        expect(args).toContain('CGMainDisplayID');
        expect(args).toContain('CGDisplayCreateUUIDFromDisplayID');
        expect(args).toContain('CFUUIDCreateString');
        expect(args).not.toContain('System Events');

        const rawCocoaPayload = JSON.stringify({
            coordinateSpace: 'nsscreen',
            primaryHeight,
            displays       : [
                {
                    displayUuid : LAPTOP_UUID,
                    displayId   : 1,
                    name        : 'Built-in Retina Display',
                    isPrimary   : true,
                    frame       : {x: 0, y: 0, width: 2056, height: 1329},
                    visibleFrame: {x: 75, y: 0, width: 1981, height: 1304}
                },
                {
                    displayUuid : BENQ_UUID,
                    displayId   : 69734406,
                    name        : 'Studio Display',
                    isPrimary   : false,
                    frame       : {x: 2056, y: -831, width: 3840, height: 2160},
                    visibleFrame: {x: 2056, y: -831, width: 3840, height: 2135}
                },
                {
                    displayUuid : OVERHEAD_UUID,
                    displayId   : 3,
                    name        : 'Overhead Monitor',
                    isPrimary   : false,
                    frame       : {x: 0, y: 1329, width: 2560, height: 1440},
                    visibleFrame: {x: 0, y: 1329, width: 2560, height: 1415}
                }
            ]
        });

        let execCalls = 0;
        const execResult = await listHostDisplays({
            platform  : 'darwin',
            execFileFn: async (file, argv) => {
                execCalls += 1;
                expect(file).toBe('osascript');
                expect(argv.join('\n')).toContain('CGDisplayCreateUUIDFromDisplayID');
                return {stdout: rawCocoaPayload}
            }
        });

        expect(execCalls).toBe(1);
        expect(execResult).toEqual({
            supported: true,
            displays : [
                {
                    displayUuid: LAPTOP_UUID,
                    displayId  : '1',
                    name       : 'Built-in Retina Display',
                    isPrimary  : true,
                    bounds     : {x: 0, y: 0, width: 2056, height: 1329},
                    workArea   : {x: 75, y: 25, width: 1981, height: 1304}
                },
                {
                    displayUuid: BENQ_UUID,
                    displayId  : '69734406',
                    name       : 'Studio Display',
                    isPrimary  : false,
                    bounds     : {x: 2056, y: 0, width: 3840, height: 2160},
                    workArea   : {x: 2056, y: 25, width: 3840, height: 2135}
                },
                {
                    displayUuid: OVERHEAD_UUID,
                    displayId  : '3',
                    name       : 'Overhead Monitor',
                    isPrimary  : false,
                    bounds     : {x: 0, y: -1440, width: 2560, height: 1440},
                    workArea   : {x: 0, y: -1415, width: 2560, height: 1415}
                }
            ]
        });

        // Missing displayUuid fails closed (never silently emits UUID-less display entries)
        expect(parseHostDisplays(JSON.stringify({
            coordinateSpace: 'nsscreen',
            primaryHeight,
            displays       : [{displayId: 1, name: 'No UUID', isPrimary: true, frame: {x: 0, y: 0, width: 2056, height: 1329}}]
        }))).toBeNull();

        // Also supports injectable runJxa runner
        let jxaCalls = 0;
        const result = await listHostDisplays({
            platform: 'darwin',
            runJxa  : async () => { jxaCalls += 1; return rawCocoaPayload }
        });
        expect(jxaCalls).toBe(1);
        expect(result).toEqual(execResult);

        // Non-darwin returns honest unsupported without invoking execFileFn or runJxa
        let linuxCalled = false;
        expect(await listHostDisplays({
            platform  : 'linux',
            execFileFn: async () => { linuxCalled = true; return {stdout: rawCocoaPayload} }
        })).toEqual({supported: false, reason: 'Window placement is not supported on linux.', displays: []});
        expect(linuxCalled).toBe(false);

        // JXA failure maps numeric osascript exit status (e.g. code 1) to plain English and redacts paths with spaces
        const exitOne = await listHostDisplays({
            platform  : 'darwin',
            execFileFn: async () => {
                const err = new Error('Command failed: osascript -l JavaScript -e ObjC.import("AppKit")');
                err.code  = 1;
                throw err
            }
        });
        expect(exitOne).toEqual({supported: true, degraded: true, reason: 'Host display list is unavailable.', displays: []});
        expect(exitOne.reason).not.toBe('1');

        const timedOut = await listHostDisplays({
            platform  : 'darwin',
            execFileFn: async () => {
                const err  = new Error('Command failed: osascript ...');
                err.killed = true;
                err.signal = 'SIGTERM';
                throw err
            }
        });
        expect(timedOut).toEqual({supported: true, degraded: true, reason: 'Timed out waiting for macOS window scripting.', displays: []});

        const failed = await listHostDisplays({
            platform: 'darwin',
            runJxa  : async () => { throw new Error('osascript failed at /Users/secret/Library/Application Support/NeoFleet/agents/seat-1') }
        });
        expect(failed).toMatchObject({supported: true, degraded: true, displays: []});
        expect(failed.reason).not.toContain('/Users/secret');
        expect(failed.reason).not.toContain('Support');
        expect(failed.reason).not.toContain('NeoFleet');
        expect(failed.reason).not.toContain('seat-1');

        expect(formatHostWindowError(Object.assign(new Error(''), {code: 1}), 'Host display list is unavailable.'))
            .toBe('Host display list is unavailable.');

        expect(await listHostDisplays({
            platform: 'darwin',
            runJxa  : async () => '{corrupt'
        })).toEqual({supported: true, degraded: true, reason: 'Host display list could not be read.', displays: []});

        // matchDisplayForRect chooses largest intersection area (and null when off-screen)
        expect(matchDisplayForRect({x: 2100, y: 40, width: 900, height: 1000}, result.displays)?.displayUuid).toBe(BENQ_UUID);
        expect(matchDisplayForRect({x: 1900, y: 40, width: 1000, height: 800}, result.displays)?.displayUuid).toBe(BENQ_UUID);
        expect(matchDisplayForRect({x: 100, y: -1200, width: 800, height: 600}, result.displays)?.displayUuid).toBe(OVERHEAD_UUID);
        expect(matchDisplayForRect({x: 9000, y: 9000, width: 400, height: 400}, result.displays)).toBeNull();
        expect(parseHostDisplays('[]')).toEqual([])
    });

    test('one saved monitor-relative target resolves to exact desktop coordinates when the monitor is right of laptop, left of laptop, or alone (lid closed), and clamps to live workArea', async () => {
        const
            savedTarget = {displayUuid: BENQ_UUID, rect: {x: 960, y: 0, width: 960, height: 1067}},
            benqRight   = {displayUuid: BENQ_UUID, displayId: '4', name: 'BenQ MA270U', isPrimary: false, bounds: {x: 2056, y: 0, width: 3840, height: 2160}, workArea: {x: 2056, y: 25, width: 3840, height: 2135}},
            benqLeft    = {displayUuid: BENQ_UUID, displayId: '7', name: 'BenQ MA270U', isPrimary: false, bounds: {x: -3840, y: 0, width: 3840, height: 2160}, workArea: {x: -3840, y: 25, width: 3840, height: 2135}},
            benqAlone   = {displayUuid: BENQ_UUID, displayId: '1', name: 'BenQ MA270U', isPrimary: true,  bounds: {x: 0, y: 0, width: 3840, height: 2160}, workArea: {x: 0, y: 25, width: 3840, height: 2135}},
            benqCompact = {displayUuid: BENQ_UUID, displayId: '1', name: 'BenQ MA270U', isPrimary: true,  bounds: {x: 0, y: 0, width: 1920, height: 1080}, workArea: {x: 75, y: 25, width: 1845, height: 1055}};

        // Round-trip desktop -> monitor-relative -> desktop
        expect(desktopRectToDisplayRelative({x: 3016, y: 25, width: 960, height: 1067}, benqRight)).toEqual(savedTarget.rect);

        // (a) Right of laptop
        expect(resolveTargetRectOnDisplay(savedTarget.rect, benqRight)).toEqual({x: 3016, y: 25, width: 960, height: 1067});
        // (b) Left of laptop (even when CGDirectDisplayID changed from 4 -> 7)
        expect(resolveTargetRectOnDisplay(savedTarget.rect, benqLeft)).toEqual({x: -2880, y: 25, width: 960, height: 1067});
        // (c) Alone / laptop lid closed (origin 0,0; CGDirectDisplayID changed to 1)
        expect(resolveTargetRectOnDisplay(savedTarget.rect, benqAlone)).toEqual({x: 960, y: 25, width: 960, height: 1067});
        // (d) Scaled / docked workArea clamps cleanly without mutating the saved target
        expect(resolveTargetRectOnDisplay({x: 2880, y: 1067, width: 960, height: 1067}, benqCompact)).toEqual({x: 960, y: 25, width: 960, height: 1055});

        // Verify through the unified settleSeatWindowPlacement across all three topologies
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-topology-'));
        try {
            writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: savedTarget});

            for (const [label, display, expectedDesktop] of [
                ['right-of-laptop', benqRight, {x: 3016, y: 25, width: 960, height: 1067}],
                ['left-of-laptop',  benqLeft,  {x: -2880, y: 25, width: 960, height: 1067}],
                ['alone-lid-closed', benqAlone, {x: 960, y: 25, width: 960, height: 1067}]
            ]) {
                const placed = [];
                const result = await settleSeatWindowPlacement({
                    instanceHome     : home,
                    record           : {id: 'maryam', pid: 4242, pidStartedAt: OWNER.startedAt, instanceHome: home, harnessType: 'antigravity'},
                    readFn           : async () => OTHER,
                    placeFn          : async (_pid, rect) => { placed.push(rect); return {...rect} },
                    displaysReadFn   : async () => ({supported: true, displays: [display]}),
                    platform         : 'darwin',
                    waitForWindow    : false,
                    allowLastCaptured: false
                });
                expect(result, label).toMatchObject({state: 'applied', source: 'target', displayUuid: BENQ_UUID, rect: expectedDesktop});
                expect(placed, label).toEqual([expectedDesktop])
            }
        } finally {
            fs.rmSync(home, {recursive: true, force: true})
        }
    });

    test('v1 window record carries optional monitor-anchored target backward-compatibly: Stop capture preserves target and clearing target preserves lastCaptured and unrelated fields', () => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-target-'));
        const file = path.join(home, SEAT_WINDOW_FILE);

        try {
            // 1. Existing v1 file without target (plus an unrelated field) reloads with target: null
            fs.writeFileSync(file, JSON.stringify({
                version    : 1,
                agentId    : 'maryam',
                harnessType: 'antigravity',
                rect       : OTHER,
                capturedAt : '2026-12-26T08:00:00.000Z',
                customNote : 'keep-me'
            }), {mode: 0o600});

            expect(readSeatWindowRecord(home)).toEqual({
                version    : 1,
                agentId    : 'maryam',
                harnessType: 'antigravity',
                rect       : OTHER,
                capturedAt : '2026-12-26T08:00:00.000Z',
                target     : null
            });

            // 2. Setting target validates monitor-relative inputs fail-closed, preserves existing rect/capturedAt/unrelated fields, writes mode 0600
            expect(writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: {displayUuid: BENQ_UUID, rect: {x: 0, y: 0, width: 0, height: 500}}}).error)
                .toMatch(/positive width, height/);
            expect(writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: {displayUuid: '', rect: REL_RECT}}).error)
                .toMatch(/displayUuid/);
            expect(writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: {displayUuid: BENQ_UUID, rect: {x: -10, y: 0, width: 960, height: 540}}}).error)
                .toMatch(/non-negative/);
            expect(writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: {displayId: '69734406', rect: REL_RECT}}).error)
                .toMatch(/Unsupported/);
            expect(normalizeDisplayId(69734406)).toEqual({valid: true, displayId: '69734406'});
            expect(normalizeDisplayUuid(BENQ_UUID)).toEqual({valid: true, displayUuid: BENQ_UUID});
            expect(normalizeWindowTarget({displayUuid: BENQ_UUID, rect: {x: 0, y: 120, width: 960, height: 540}}, {setAt: '2026-12-26T09:00:00.000Z'})).toEqual({
                valid : true,
                reason: null,
                target: {displayUuid: BENQ_UUID, rect: {x: 0, y: 120, width: 960, height: 540}, setAt: '2026-12-26T09:00:00.000Z'}
            });

            const setRes = writeSeatWindowTarget({
                instanceHome: home,
                agentId     : 'maryam',
                harnessType : 'antigravity',
                target      : {displayUuid: BENQ_UUID, rect: REL_RECT},
                setAt       : '2026-12-26T09:00:00.000Z'
            });
            expect(setRes).toEqual({
                error : null,
                target: {displayUuid: BENQ_UUID, rect: REL_RECT, setAt: '2026-12-26T09:00:00.000Z'}
            });
            expect(fs.statSync(file).mode & 0o777).toBe(0o600);
            expect(JSON.parse(fs.readFileSync(file, 'utf8')).customNote).toBe('keep-me');
            expect(readSeatWindowRecord(home)).toEqual({
                version    : 1,
                agentId    : 'maryam',
                harnessType: 'antigravity',
                rect       : OTHER,
                capturedAt : '2026-12-26T08:00:00.000Z',
                target     : {displayUuid: BENQ_UUID, rect: REL_RECT, setAt: '2026-12-26T09:00:00.000Z'}
            });

            // 3. Stop capture updates rect/capturedAt while keeping target and unrelated fields untouched
            const manualMove = {x: 120, y: 80, width: 1000, height: 700};
            expect(writeSeatWindowRecord({
                instanceHome: home,
                agentId     : 'maryam',
                harnessType : 'antigravity',
                rect        : manualMove,
                capturedAt  : '2026-12-26T09:30:00.000Z'
            })).toBeNull();

            expect(JSON.parse(fs.readFileSync(file, 'utf8')).customNote).toBe('keep-me');
            expect(readSeatWindowRecord(home)).toEqual({
                version    : 1,
                agentId    : 'maryam',
                harnessType: 'antigravity',
                rect       : manualMove,
                capturedAt : '2026-12-26T09:30:00.000Z',
                target     : {displayUuid: BENQ_UUID, rect: REL_RECT, setAt: '2026-12-26T09:00:00.000Z'}
            });

            // 4. Clearing target removes target without erasing lastCaptured or unrelated fields
            expect(writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: null}))
                .toEqual({error: null, target: null});
            const clearedDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
            expect(Object.hasOwn(clearedDisk, 'target')).toBe(false);
            expect(clearedDisk.customNote).toBe('keep-me');
            expect(readSeatWindowRecord(home)).toEqual({
                version    : 1,
                agentId    : 'maryam',
                harnessType: 'antigravity',
                rect       : manualMove,
                capturedAt : '2026-12-26T09:30:00.000Z',
                target     : null
            });

            // 5. Target-only seat (never stopped yet) creates instanceHome dir and removes file cleanly when cleared
            const freshHome = path.join(home, 'brand-new-seat', 'harness', 'codex-desktop');
            expect(writeSeatWindowTarget({
                instanceHome: freshHome,
                agentId     : 'brand-new-seat',
                harnessType : 'codex-desktop',
                target      : {displayUuid: LAPTOP_UUID, rect: REL_RECT},
                setAt       : '2026-12-26T09:45:00.000Z'
            })).toEqual({error: null, target: {displayUuid: LAPTOP_UUID, rect: REL_RECT, setAt: '2026-12-26T09:45:00.000Z'}});
            expect(readSeatWindowRecord(freshHome)).toEqual({
                version    : 1,
                agentId    : 'brand-new-seat',
                harnessType: 'codex-desktop',
                rect       : null,
                capturedAt : null,
                target     : {displayUuid: LAPTOP_UUID, rect: REL_RECT, setAt: '2026-12-26T09:45:00.000Z'}
            });
            expect(writeSeatWindowTarget({instanceHome: freshHome, agentId: 'brand-new-seat', harnessType: 'codex-desktop', target: null}))
                .toEqual({error: null, target: null});
            expect(fs.existsSync(path.join(freshHome, SEAT_WINDOW_FILE))).toBe(false)
        } finally {
            fs.rmSync(home, {recursive: true, force: true})
        }
    });

    test('settleSeatWindowPlacement returns state kept with zero placeFn calls when a target seat is already in place, and applied when moved', async () => {
        const
            home          = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-kept-')),
            savedTarget   = {displayUuid: BENQ_UUID, rect: {x: 960, y: 0, width: 960, height: 1067}},
            benqRight     = {displayUuid: BENQ_UUID, displayId: '4', name: 'BenQ MA270U', isPrimary: false, bounds: {x: 2056, y: 0, width: 3840, height: 2160}, workArea: {x: 2056, y: 25, width: 3840, height: 2135}},
            desiredRect   = {x: 3016, y: 25, width: 960, height: 1067},
            record        = {id: 'maryam', pid: 4242, pidStartedAt: OWNER.startedAt, instanceHome: home, harnessType: 'antigravity'};

        try {
            writeSeatWindowTarget({instanceHome: home, agentId: 'maryam', harnessType: 'antigravity', target: savedTarget});

            const keptCalls = [];
            const alreadyThere = await settleSeatWindowPlacement({
                instanceHome     : home,
                record,
                readFn           : async () => ({...desiredRect}),
                placeFn          : async (_pid, rect) => { keptCalls.push(rect); return {...rect} },
                displaysReadFn   : async () => ({supported: true, displays: [benqRight]}),
                platform         : 'darwin',
                waitForWindow    : false,
                allowLastCaptured: false
            });

            expect(alreadyThere).toMatchObject({state: 'kept', source: 'target', displayUuid: BENQ_UUID, rect: desiredRect});
            expect(keptCalls).toEqual([]);

            const movedCalls = [];
            const moved = await settleSeatWindowPlacement({
                instanceHome     : home,
                record,
                readFn           : async () => OTHER,
                placeFn          : async (_pid, rect) => { movedCalls.push(rect); return {...rect} },
                displaysReadFn   : async () => ({supported: true, displays: [benqRight]}),
                platform         : 'darwin',
                waitForWindow    : false,
                allowLastCaptured: false
            });

            expect(moved).toMatchObject({state: 'applied', source: 'target', displayUuid: BENQ_UUID, rect: desiredRect});
            expect(movedCalls).toEqual([desiredRect])
        } finally {
            fs.rmSync(home, {recursive: true, force: true})
        }
    });
});
