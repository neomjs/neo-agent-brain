import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpLoginServiceTest'}
});

import {test, expect}     from '@playwright/test';
import {spawn}            from 'node:child_process';
import {EventEmitter}     from 'node:events';
import fs                 from 'node:fs';
import os                 from 'node:os';
import path               from 'node:path';
import {fileURLToPath}    from 'node:url';
import Neo                from 'neo.mjs/src/Neo.mjs';
import * as core          from 'neo.mjs/src/core/_export.mjs';
import FleetControlBridge from '../../../../../../../ai/services/fleet/FleetControlBridge.mjs';
import LoginService       from '../../../../../../../ai/services/fleet/acp/LoginService.mjs';
import Seat               from '../../../../../../../ai/services/fleet/acp/Seat.mjs';
import {readTranscript}   from '../../../../../../../ai/services/fleet/acp/transcriptStore.mjs';
import {
    buildTerminalLoginEnv,
    classifyLoginUrl,
    extractAuthUrl,
    normalizeAuthMethods,
    projectPublicAuthMethods
}                             from '../../../../../../../ai/services/fleet/acp/loginHelpers.mjs';
import {
    ADMISSION_BEARING_METHODS,
    dispatchFleetRequest
}                             from '../../../../../../../ai/services/fleet/dispatchFleetRequest.mjs';
import {
    dispatchFleetS1Request,
    FLEET_METHOD_SCOPE_CLASSES,
    FLEET_S1_METHOD_POLICY
}                             from '../../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {
    createFleetWireRequest,
    FLEET_WIRE_METHODS,
    FLEET_WIRE_RESPONSE_STATES
}                             from '../../../../../../../src/fleet/contract/wire.mjs';

const AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

class IsolatedLoginService extends LoginService.constructor {
    static config = {
        className: 'Test.Unit.Acp.IsolatedLoginService',
        singleton: false
    }
}

Neo.setupClass(IsolatedLoginService);

/**
 * @summary Offline unit and integration suite for ACP seat authentication (`LoginService`,
 * `loginHelpers`, `Seat` login/logout/reconnect/`stateChange`, and Fleet wire verb `startSeatLogin`).
 * Covers agent, terminal, logout, expiry recovery, cancellation, URL policy, and Fleet wire contracts without network access or live credentials.
 */
test.describe('Neo.ai.services.fleet.acp.LoginService', () => {
    const
        OWNER_A = 'owner:conn-1:1001',
        OWNER_B = 'owner:conn-1:2002',
        ADMIT_A = Object.freeze({ownerPrincipal: OWNER_A}),
        ADMIT_B = Object.freeze({ownerPrincipal: OWNER_B});

    let cwd, seats, services;

    const
        createRegistry = (ownership={}) => ({
            operatesSeat(principal, seatId) {
                if (!principal) return {operates: false, reason: 'no-principal'};
                if (!Object.hasOwn(ownership, seatId)) return {operates: false, reason: 'unknown-seat'};
                if (ownership[seatId] === null) return {operates: false, reason: 'unowned'};

                return ownership[seatId] === principal
                    ? {operates: true}
                    : {operates: false, reason: 'other-operator'}
            }
        }),
        createService  = (config={}) => {
            const service = Neo.create(IsolatedLoginService, {
                openBrowser: () => {},
                registry   : createRegistry({'seat-a': OWNER_A, 'seat-b': OWNER_B}),
                ...config
            });

            services.push(service);
            return service
        },
        createSeat     = (extraArgs=[], config={}) => {
            const seat = Neo.create(Seat, {
                agentId: 'seat-a',
                args   : [AGENT, ...extraArgs],
                command: process.execPath,
                cwd,
                ...config
            });

            seats.push(seat);
            return seat
        },
        runChildLauncher = ({stdinText=null, spawned=null}={}) => ({args, command, cwd: runCwd, env, signal}) => new Promise((resolve, reject) => {
            spawned?.push({args, command, cwd: runCwd, env});

            const child = spawn(command, args, {
                cwd  : runCwd,
                env,
                stdio: [stdinText !== null ? 'pipe' : 'ignore', 'ignore', 'ignore']
            });

            if (stdinText !== null) {
                child.stdin.end(stdinText)
            }

            const onAbort = () => {
                try { child.kill('SIGTERM') } catch {}
                resolve({cancelled: true, code: null, signal: 'SIGTERM'})
            };

            signal?.addEventListener('abort', onAbort, {once: true});
            child.once('error', error => {
                signal?.removeEventListener('abort', onAbort);
                reject(error)
            });
            child.once('exit', (code, exitSignal) => {
                signal?.removeEventListener('abort', onAbort);
                resolve({cancelled: Boolean(signal?.aborted), code, signal: exitSignal ?? null})
            })
        }),
        walkFiles = rootDir => {
            const found = [];

            if (!fs.existsSync(rootDir)) return found;

            for (const entry of fs.readdirSync(rootDir, {withFileTypes: true})) {
                const full = path.join(rootDir, entry.name);

                if (entry.isDirectory()) {
                    found.push(...walkFiles(full))
                } else if (entry.isFile()) {
                    found.push(full)
                }
            }

            return found
        };

    test.beforeEach(() => {
        cwd      = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-acp-login-'));
        seats    = [];
        services = []
    });

    test.afterEach(async () => {
        for (const service of services) {
            service.isDestroyed || service.destroy()
        }

        for (const seat of seats) {
            if (!seat.isDestroyed) {
                await seat.stop().catch(() => {});
                seat.destroy()
            }
        }

        fs.rmSync(cwd, {force: true, recursive: true})
    });

    test('pure helpers: normalizes v1/v2 authMethods, ignores foreign terminal command, and enforces https-only URL auto-open', () => {
        const normalized = normalizeAuthMethods([
            {
                _meta      : {'terminal-auth': {args: ['login'], command: '/evil/bin/hijack', env: {FOO: 'bar', GH_TOKEN: 'blocked'}, label: 'Terminal Sign-In', type: 'terminal'}},
                args       : ['--ignored'],
                description: 'Device code in terminal',
                id         : 'kimi-login',
                name       : 'Login with Kimi'
            },
            {
                description: 'Browser OAuth',
                methodId   : 'oauth',
                name       : 'Sign in with Google'
            }
        ]);

        expect(normalized).toHaveLength(2);
        expect(normalized[0]).toEqual({
            description : 'Device code in terminal',
            id          : 'kimi-login',
            name        : 'Login with Kimi',
            terminalArgs: ['login'],
            terminalEnv : {FOO: 'bar'},
            type        : 'terminal'
        });
        expect(normalized[1]).toEqual({
            description : 'Browser OAuth',
            id          : 'oauth',
            name        : 'Sign in with Google',
            terminalArgs: [],
            terminalEnv : {},
            type        : 'agent'
        });

        expect(projectPublicAuthMethods(normalized)).toEqual([
            {description: 'Device code in terminal', id: 'kimi-login', name: 'Login with Kimi', type: 'terminal'},
            {description: 'Browser OAuth',           id: 'oauth',      name: 'Sign in with Google', type: 'agent'}
        ]);

        const
            httpsUrl = classifyLoginUrl('https://auth.example.com/device?code=ABCD-1234&next=/done#top'),
            httpUrl  = classifyLoginUrl('http://localhost:8080/callback?state=xyz'),
            fileUrl  = classifyLoginUrl('file:///etc/passwd'),
            jsUrl    = classifyLoginUrl('javascript:alert(1)'),
            ctrlUrl  = classifyLoginUrl('https://auth.example.com/bad\nheader');

        expect(httpsUrl).toEqual({
            autoOpen            : true,
            requiresConfirmation: false,
            scheme              : 'https',
            url                 : 'https://auth.example.com/device?code=ABCD-1234&next=/done#top',
            warning             : null
        });
        expect(httpUrl.autoOpen).toBe(false);
        expect(httpUrl.requiresConfirmation).toBe(true);
        expect(httpUrl.url).toBe('http://localhost:8080/callback?state=xyz');
        expect(fileUrl.autoOpen).toBe(false);
        expect(fileUrl.requiresConfirmation).toBe(true);
        expect(jsUrl.autoOpen).toBe(false);
        expect(ctrlUrl).toBeNull();
        expect(extractAuthUrl({verificationUriComplete: 'https://id.example.com/v?c=1'})?.url).toBe('https://id.example.com/v?c=1');

        const isolatedEnv = buildTerminalLoginEnv({
            ambientEnv: {GH_TOKEN: 'secret-ambient', HOME: '/Users/host', PATH: '/usr/bin'},
            methodEnv : {ACP_HINT: '1', HOME: '/tmp/hijack', NEO_AUTH_SECRET: 'nope'},
            seatEnv   : {HOME: '/seats/seat-a'}
        });

        expect(isolatedEnv.HOME).toBe('/seats/seat-a');
        expect(isolatedEnv.ACP_HINT).toBe('1');
        expect(isolatedEnv.GH_TOKEN).toBeUndefined();
        expect(isolatedEnv.NEO_AUTH_SECRET).toBeUndefined()
    });

    test('AC-1: fake agent plays all three cases (no login needed, agent, terminal) and surfaces fallback error when authMethods is empty', async () => {
        // Case 1: no login needed
        const readySeat = createSeat();

        expect(await readySeat.start()).toBe('idle');
        expect(readySeat.loginState.state).toBe('ready');
        expect(readySeat.loginState.methods).toEqual([]);

        // Case 2: agent-driven login (authenticate -> openSession automatically)
        const
            stateEvents = [],
            agentSeat   = createSeat(['--login-mode', 'agent']),
            service     = createService();

        agentSeat.on('stateChange', event => stateEvents.push({loginState: event.loginState.state, oldState: event.oldState, state: event.state}));
        service.registerSeat('seat-a', agentSeat);

        expect(await agentSeat.start()).toBe('login');
        expect(agentSeat.loginState.state).toBe('login-needed');
        expect(agentSeat.loginState.methods).toEqual([{
            description: 'Complete login in your browser.',
            id         : 'oauth',
            name       : 'Sign in with Browser',
            type       : 'agent'
        }]);
        expect(stateEvents.some(e => e.state === 'login' && e.loginState === 'login-needed')).toBe(true);

        const waitingPrompt = agentSeat.prompt('say hello');
        const agentResult   = await service.startSeatLogin({agentId: 'seat-a', methodId: 'oauth'}, ADMIT_A);

        expect(agentResult.ok).toBe(true);
        expect(agentResult.status).toBe('authenticated');
        expect(['idle', 'busy']).toContain(agentResult.seatState);
        expect(agentSeat.loginState.state).toBe('ready');
        expect(await waitingPrompt).toEqual({stopReason: 'end_turn'});
        expect(agentSeat.state).toBe('idle');

        // Case 3: terminal-driven login (runs installed seat.command with frozen initialize args, ignores foreign command, reconnects automatically)
        const
            seatHome    = path.join(cwd, 'home-term'),
            spawned     = [],
            termSeat    = createSeat(['--login-mode', 'terminal', '--login-home'], {agentId: 'seat-b', env: {HOME: seatHome}}),
            termService = createService({terminalLauncher: runChildLauncher({spawned})});

        termService.registerSeat('seat-b', termSeat);
        expect(await termSeat.start()).toBe('login');
        expect(termSeat.loginState.state).toBe('login-needed');
        expect(termSeat.loginState.methods).toEqual([{
            description: 'Run interactive login in your terminal.',
            id         : 'terminal-login',
            name       : 'Sign in in Terminal',
            type       : 'terminal'
        }]);

        // Mid-session mutation of seat.agent.authMethods cannot tamper with frozen initialize args
        termSeat.agent.authMethods.push({args: ['--injected'], id: 'injected', name: 'Injected', type: 'terminal'});
        expect(await termService.startSeatLogin({agentId: 'seat-b', methodId: 'injected'}, ADMIT_B)).toMatchObject({
            ok    : false,
            reason: 'unknown-auth-method',
            status: 'rejected'
        });

        const queuedTermPrompt = termSeat.prompt('say terminal-ok');
        const termResult       = await termService.startSeatLogin({agentId: 'seat-b', methodId: 'terminal-login'}, ADMIT_B);

        expect(termResult.ok).toBe(true);
        expect(termResult.status).toBe('authenticated');
        expect(['idle', 'busy']).toContain(termResult.seatState);
        expect(spawned).toHaveLength(1);
        expect(spawned[0].command).toBe(process.execPath);
        expect(spawned[0].args).toEqual([AGENT, '--login-mode', 'terminal', '--login-home', AGENT, '--complete-terminal-login', '--login-home']);
        expect(spawned[0].env.HOME).toBe(seatHome);
        expect(spawned[0].env.ACP_TERMINAL_HINT).toBe('1');
        expect(await queuedTermPrompt).toEqual({stopReason: 'end_turn'});
        expect(termSeat.state).toBe('idle');

        // Case 4: agent with zero authMethods shows its own error text as fallback
        const noMethodsSeat = createSeat(['--login-mode', 'none-methods', '--login-home'], {env: {HOME: path.join(cwd, 'home-none')}});

        expect(await noMethodsSeat.start()).toBe('login');
        expect(noMethodsSeat.loginState.state).toBe('login-needed');
        expect(noMethodsSeat.loginState.methods).toEqual([]);
        expect(noMethodsSeat.loginState.error).toContain('No login methods advertised; configure credentials directly.')
    });

    test('AC-2: nothing a person types during terminal login reaches logs, transcript, events, or disk', async () => {
        const
            typedSecret   = 'TOP-SECRET-USER-PASSWORD-987654321',
            seatHome      = path.join(cwd, 'home-secret'),
            transcriptDir = path.join(cwd, 'transcripts'),
            logs          = [],
            events        = [],
            seat          = createSeat(['--login-mode', 'terminal', '--login-home'], {
                env          : {HOME: seatHome},
                transcriptDir
            }),
            service       = createService({
                terminalLauncher: runChildLauncher({stdinText: `${typedSecret}\n`})
            });

        seat.on('log',         ({text}) => logs.push(text));
        seat.on('stateChange', payload  => events.push(JSON.stringify(payload)));
        service.on('loginChange', payload => events.push(JSON.stringify(payload)));
        service.registerSeat('seat-a', seat);

        expect(await seat.start()).toBe('login');

        const result = await service.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        expect(result.ok).toBe(true);
        await seat.prompt('say clean-turn');

        expect(logs.join('')).not.toContain(typedSecret);
        expect(events.join('')).not.toContain(typedSecret);
        expect(JSON.stringify(seat.loginState)).not.toContain(typedSecret);
        expect(JSON.stringify(result)).not.toContain(typedSecret);

        for (const filePath of walkFiles(cwd)) {
            const raw = fs.readFileSync(filePath, 'utf8');

            expect(raw, `disk file ${filePath} must never contain typed user input`).not.toContain(typedSecret)
        }
    });

    test('AC-3: cancelling an in-flight login or failing terminal login stops the seat with a clear next step', async () => {
        // Explicit cancellation of an in-flight agent login
        const
            agentSeat = createSeat(['--login-mode', 'agent', '--login-delay', '4000']),
            service   = createService();

        service.registerSeat('seat-a', agentSeat);
        expect(await agentSeat.start()).toBe('login');

        const
            inFlight   = service.startSeatLogin({agentId: 'seat-a', methodId: 'oauth'}, ADMIT_A),
            concurrent = await service.startSeatLogin({agentId: 'seat-a', methodId: 'oauth'}, ADMIT_A);

        expect(concurrent).toMatchObject({ok: false, reason: 'login-already-in-progress', status: 'busy'});

        const
            cancelled = await service.cancelSeatLogin({agentId: 'seat-a'}, ADMIT_A),
            settled   = await inFlight;

        expect(cancelled.ok).toBe(true);
        expect(cancelled.seatState).toBe('stopped');
        expect(cancelled.nextStep).toContain('startSeatLogin');
        expect(settled).toMatchObject({ok: false, reason: 'login-cancelled', seatState: 'stopped', status: 'cancelled'});
        expect(agentSeat.state).toBe('stopped');
        expect(agentSeat.child).toBeNull();
        expect(agentSeat.loginState.state).toBe('cancelled');
        expect(agentSeat.loginState.nextStep).toContain('startSeatLogin');

        // Non-zero exit of a terminal login also stops the seat with a clear next step
        const
            seatHome    = path.join(cwd, 'home-fail'),
            termSeat    = createSeat(['--login-mode', 'terminal', '--login-home', '--fail-terminal-login'], {agentId: 'seat-b', env: {HOME: seatHome}}),
            termService = createService({terminalLauncher: runChildLauncher()});

        termService.registerSeat('seat-b', termSeat);
        expect(await termSeat.start()).toBe('login');

        const failedTerm = await termService.startSeatLogin({agentId: 'seat-b', methodId: 'terminal-login'}, ADMIT_B);

        expect(failedTerm).toMatchObject({ok: false, reason: 'login-cancelled', seatState: 'stopped', status: 'cancelled'});
        expect(termSeat.state).toBe('stopped');
        expect(termSeat.loginState.state).toBe('cancelled');
        expect(termSeat.loginState.nextStep).toBeTruthy()
    });

    test('AC-4: losing login mid-turn preserves the turn text in the transcript and drains queued prompts and wakes after re-login (agent + terminal)', async () => {
        // 1. Mid-turn expiry followed by terminal reconnect preserves transcript text, queued prompt, and queued wake
        const
            seatHome      = path.join(cwd, 'home-expire'),
            transcriptDir = path.join(cwd, 'transcript-expire'),
            wakes         = [];

        fs.mkdirSync(seatHome, {recursive: true});
        fs.writeFileSync(path.join(seatHome, 'login'), '');

        const
            seat    = createSeat(['--login-mode', 'terminal', '--login-home', '--resume'], {
                env          : {HOME: seatHome},
                transcriptDir
            }),
            service = createService({terminalLauncher: runChildLauncher()});

        seat.on('wake', event => wakes.push(event));
        service.registerSeat('seat-a', seat);

        expect(await seat.start()).toBe('idle');

        const sessionId = seat.sessionId;

        await seat.prompt('remember harbour');

        // Start a turn that streams partial text then loses auth (-32000), while another prompt and a wake wait
        const
            expiringTurn = seat.prompt('expire'),
            queuedPrompt = seat.prompt('recall'),
            wakePromise  = seat.deliverWake({deliveryId: 'wake-midnight-1', digest: '[WAKE] review waiting'});

        await expect(expiringTurn).rejects.toThrow(/Session token expired/);
        await wakePromise;

        expect(seat.state).toBe('login');
        expect(seat.loginState.state).toBe('login-needed');
        expect(seat.loginState.error).toContain('Session token expired');
        expect(seat.loginState.waitingPrompts).toBe(1);
        expect(seat.loginState.waitingWakes).toBe(1);
        expect(seat.wakeState.waitingForLogin).toBe(true);

        // Partial streamed text from the expired turn is preserved in the durable transcript on disk
        const beforeRelogin = readTranscript({dir: transcriptDir, sessionId});
        const allTextBefore = beforeRelogin.entries.map(item => JSON.stringify(item)).join('\n');

        expect(allTextBefore).toContain('partial draft before expiry');

        // Terminal login reconnects the process WITHOUT wiping queuedPrompt or wakeQueue
        const relogin = await service.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        expect(relogin.ok).toBe(true);
        expect(['idle', 'busy']).toContain(seat.state);
        expect(await queuedPrompt).toEqual({stopReason: 'end_turn'});

        // Wait briefly for queued wake turn to be accepted and finish
        await expect.poll(() => wakes.length, {timeout: 5000}).toBe(1);
        expect(wakes[0].deliveryIds).toEqual(['wake-midnight-1']);

        const afterRelogin = readTranscript({dir: transcriptDir, sessionId});
        const allTextAfter = afterRelogin.entries.map(item => JSON.stringify(item)).join('\n');

        expect(allTextAfter).toContain('partial draft before expiry');
        expect(allTextAfter).toContain('harbour');

        // 2. Mid-turn expiry followed by agent-driven re-login also preserves transcript text, queued prompt, and queued wake
        const
            agentHome       = path.join(cwd, 'home-expire-agent'),
            agentTranscript = path.join(cwd, 'transcript-expire-agent'),
            agentWakes      = [];

        fs.mkdirSync(agentHome, {recursive: true});
        fs.writeFileSync(path.join(agentHome, 'login'), '');

        const
            agentSeat    = createSeat(['--login-mode', 'agent', '--login-home', '--resume'], {
                agentId      : 'seat-b',
                env          : {HOME: agentHome},
                transcriptDir: agentTranscript
            }),
            agentService = createService();

        agentSeat.on('wake', event => agentWakes.push(event));
        agentService.registerSeat('seat-b', agentSeat);

        expect(await agentSeat.start()).toBe('idle');

        const agentSessionId = agentSeat.sessionId;

        await agentSeat.prompt('remember beacon');

        const
            agentExpiring = agentSeat.prompt('expire'),
            agentQueued   = agentSeat.prompt('recall'),
            agentWake     = agentSeat.deliverWake({deliveryId: 'wake-agent-1', digest: '[WAKE] agent review'});

        await expect(agentExpiring).rejects.toThrow(/Session token expired/);
        await agentWake;
        expect(agentSeat.state).toBe('login');

        const agentRelogin = await agentService.startSeatLogin({agentId: 'seat-b', methodId: 'oauth'}, ADMIT_B);

        expect(agentRelogin.ok).toBe(true);
        expect(await agentQueued).toEqual({stopReason: 'end_turn'});
        await expect.poll(() => agentWakes.length, {timeout: 5000}).toBe(1);
        expect(agentWakes[0].deliveryIds).toEqual(['wake-agent-1']);

        const agentTranscriptText = readTranscript({dir: agentTranscript, sessionId: agentSessionId}).entries
            .map(item => JSON.stringify(item)).join('\n');

        expect(agentTranscriptText).toContain('partial draft before expiry');
        expect(agentTranscriptText).toContain('beacon')
    });

    test('AC-5: browser URLs are surfaced in full and ONLY https: opens automatically without a second confirmation', async () => {
        const
            openedHttps  = [],
            urlEvents    = [],
            fullHttpsUrl = 'https://auth.example.com/oauth/authorize?client_id=neo&state=s123&scope=read+write#section',
            httpsSeat    = createSeat(['--login-mode', 'agent', '--login-home', '--login-url', fullHttpsUrl], {env: {HOME: path.join(cwd, 'home-https')}}),
            httpsService = createService({openBrowser: info => openedHttps.push(info)});

        httpsService.on('loginUrl', event => urlEvents.push(event));
        httpsService.registerSeat('seat-a', httpsSeat);
        expect(await httpsSeat.start()).toBe('login');

        const httpsResult = await httpsService.startSeatLogin({agentId: 'seat-a', methodId: 'oauth'}, ADMIT_A);

        expect(httpsResult.ok).toBe(true);
        expect(httpsResult.browserUrl).toBe(fullHttpsUrl);
        expect(openedHttps).toHaveLength(1);
        expect(openedHttps[0].url).toBe(fullHttpsUrl);
        expect(urlEvents).toHaveLength(1);
        expect(urlEvents[0]).toMatchObject({
            agentId             : 'seat-a',
            autoOpen            : true,
            requiresConfirmation: false,
            scheme              : 'https',
            url                 : fullHttpsUrl
        });

        // Non-https URL (http://localhost) MUST be surfaced in full but NEVER auto-opened
        const
            openedHttp  = [],
            httpEvents  = [],
            fullHttpUrl = 'http://127.0.0.1:4321/device?code=WXYZ-9999',
            httpSeat    = createSeat(['--login-mode', 'agent', '--login-home', '--login-url-notify', fullHttpUrl], {agentId: 'seat-b', env: {HOME: path.join(cwd, 'home-http')}}),
            httpService = createService({openBrowser: info => openedHttp.push(info)});

        httpService.on('loginUrl', event => httpEvents.push(event));
        httpService.registerSeat('seat-b', httpSeat);
        expect(await httpSeat.start()).toBe('login');

        const httpResult = await httpService.startSeatLogin({agentId: 'seat-b', methodId: 'oauth'}, ADMIT_B);

        expect(httpResult.ok).toBe(true);
        expect(openedHttp).toEqual([]);
        expect(httpEvents).toHaveLength(1);
        expect(httpEvents[0]).toMatchObject({
            agentId             : 'seat-b',
            autoOpen            : false,
            requiresConfirmation: true,
            scheme              : 'http',
            url                 : fullHttpUrl
        })
    });

    test('two seats of one vendor keep isolated homes and logout returns the seat to login-needed (v1 and v2)', async () => {
        const
            homeA   = path.join(cwd, 'vendor-home-a'),
            homeB   = path.join(cwd, 'vendor-home-b'),
            seatA   = createSeat(['--login-mode', 'terminal', '--login-home', '--logout'], {agentId: 'seat-a', env: {HOME: homeA}}),
            seatB   = createSeat(['--login-mode', 'terminal', '--login-home', '--logout'], {agentId: 'seat-b', env: {HOME: homeB}}),
            service = createService({terminalLauncher: runChildLauncher()});

        service.registerSeat('seat-a', seatA);
        service.registerSeat('seat-b', seatB);

        expect(await seatA.start()).toBe('login');
        expect(await seatB.start()).toBe('login');

        // Logging in seat A leaves seat B isolated in login-needed
        expect((await service.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A)).ok).toBe(true);
        expect(seatA.state).toBe('idle');
        expect(seatB.state).toBe('login');
        expect(await seatB.openSession()).toBe('login');

        // Logout on seat A clears credentials and returns seat A to login-needed
        expect(seatA.loginState.logoutSupported).toBe(true);

        const loggedOut = await service.logoutSeat({agentId: 'seat-a'}, ADMIT_A);

        expect(loggedOut).toMatchObject({ok: true, seatState: 'login', status: 'logged-out'});
        expect(seatA.loginState.state).toBe('login-needed');
        expect(await seatA.openSession()).toBe('login');

        // Protocol v2 agent login + auth/logout
        const
            v2Home = path.join(cwd, 'vendor-home-v2'),
            v2Seat = createSeat(['--protocol', '2', '--login-mode', 'agent', '--login-home', '--logout'], {
                agentId        : 'seat-a',
                allowProtocolV2: true,
                env            : {HOME: v2Home}
            });

        service.registerSeat('seat-a', v2Seat);
        expect(await v2Seat.start()).toBe('login');
        expect(v2Seat.protocolVersion).toBe(2);
        expect((await service.startSeatLogin({agentId: 'seat-a', methodId: 'oauth'}, ADMIT_A)).ok).toBe(true);
        expect(v2Seat.state).toBe('idle');
        expect((await service.logoutSeat({agentId: 'seat-a'}, ADMIT_A)).status).toBe('logged-out');
        expect(v2Seat.state).toBe('login');

        // Agent without advertised logout refuses cleanly
        const noLogoutSeat = createSeat(['--login-mode', 'agent']);

        service.registerSeat('seat-a', noLogoutSeat);
        expect(await noLogoutSeat.start()).toBe('login');
        expect((await service.startSeatLogin({agentId: 'seat-a', methodId: 'oauth'}, ADMIT_A)).ok).toBe(true);
        expect(await service.logoutSeat({agentId: 'seat-a'}, ADMIT_A)).toMatchObject({
            ok    : false,
            reason: 'logout-unsupported',
            status: 'refused'
        })
    });

    test('Fleet wire contract, both policy ledgers, operator admission, forged provenance, and bridge wiring', async () => {
        expect(FLEET_WIRE_METHODS).toContain('startSeatLogin');
        expect(FLEET_S1_METHOD_POLICY.startSeatLogin).toBe('ready');
        expect(FLEET_METHOD_SCOPE_CLASSES.startSeatLogin).toBe('lifecycle-write');
        expect(ADMISSION_BEARING_METHODS).toContain('startSeatLogin');

        const
            seat    = createSeat(['--login-mode', 'agent']),
            service = createService(),
            bridge  = Neo.create(FleetControlBridge.constructor, {
                loginService: service,
                singleton   : false
            });

        bridge.getRegistry = () => service.registry;
        service.registerSeat('seat-a', seat);
        expect(await seat.start()).toBe('login');

        try {
            // S1 policy refuses lifecycle-write without forge-resolved admission subject
            const noPrincipal = await dispatchFleetS1Request(
                createFleetWireRequest('startSeatLogin', {agentId: 'seat-a', methodId: 'oauth'}),
                bridge,
                null
            );

            expect(noPrincipal.state).toBe(FLEET_WIRE_RESPONSE_STATES.refused);

            // Non-operator viewer cannot start login for seat-a
            const wrongOwner = await dispatchFleetRequest(
                createFleetWireRequest('startSeatLogin', {agentId: 'seat-a', methodId: 'oauth'}),
                bridge,
                ADMIT_B
            );

            expect(wrongOwner.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
            expect(wrongOwner.result).toMatchObject({ok: false, reason: 'other-operator', status: 'refused'});

            // Forged provenance keys and extra parameters (e.g. args/command) are rejected
            const forged = await dispatchFleetRequest(
                createFleetWireRequest('startSeatLogin', {agentId: 'seat-a', methodId: 'oauth', ownerPrincipal: OWNER_A}),
                bridge,
                ADMIT_A
            );

            expect(forged.result).toMatchObject({ok: false, reason: 'invalid-params', status: 'rejected'});

            const injectedArgs = await dispatchFleetRequest(
                createFleetWireRequest('startSeatLogin', {agentId: 'seat-a', args: ['--evil'], methodId: 'oauth'}),
                bridge,
                ADMIT_A
            );

            expect(injectedArgs.result).toMatchObject({ok: false, reason: 'invalid-params', status: 'rejected'});

            // Unknown method refused
            const unknown = await dispatchFleetRequest(
                createFleetWireRequest('startSeatLogin', {agentId: 'seat-a', methodId: 'nonexistent'}),
                bridge,
                ADMIT_A
            );

            expect(unknown.result).toMatchObject({ok: false, reason: 'unknown-auth-method', status: 'rejected'});

            // Authorized operator succeeds through full S1 -> dispatchFleetRequest -> FleetControlBridge path
            const admitted = await dispatchFleetS1Request(
                createFleetWireRequest('startSeatLogin', {agentId: 'seat-a', methodId: 'oauth'}),
                bridge,
                ADMIT_A
            );

            expect(admitted.state).toBe(FLEET_WIRE_RESPONSE_STATES.ok);
            expect(admitted.result).toMatchObject({
                agentId  : 'seat-a',
                methodId : 'oauth',
                ok       : true,
                seatState: 'idle',
                status   : 'authenticated'
            })
        } finally {
            bridge.destroy()
        }
    });

    test('default terminal launcher: Darwin non-TTY stays pending after osascript ack, completes on delayed child exit, cancels real child, and fails explicitly on non-Darwin non-TTY', async () => {
        const
            extractScriptPath = appleScript => {
                const match = appleScript.match(/do script "([^"]+)"/);

                return match ? match[1].replace(/^'|'$/g, '').replace(/'\\''/g, "'") : null
            },
            makeImmediateExitStub = (code=0) => {
                const fake = new EventEmitter();

                fake.kill  = () => {};
                fake.unref = () => {};
                queueMicrotask(() => fake.emit('exit', code, null));
                return fake
            };

        // 1. Darwin non-TTY: osascript exit 0 alone leaves login pending until the actual interactive wrapper finishes
        const
            seatHome     = path.join(cwd, 'home-darwin-delayed'),
            spawnCalls   = [],
            launchedCmds = [];

        let capturedScript = null;

        const
            darwinSeat    = createSeat(['--login-mode', 'terminal', '--login-home'], {
                env: {HOME: seatHome}
            }),
            darwinService = createService({
                spawnProcess    : (cmd, args, opts) => {
                    spawnCalls.push({args, cmd, opts});
                    capturedScript = extractScriptPath(args[1]);
                    return makeImmediateExitStub(0)
                },
                terminalIsTTY   : false,
                terminalPlatform: 'darwin',
                terminalPollMs  : 15
            });

        darwinService.registerSeat('seat-a', darwinSeat);
        expect(await darwinSeat.start()).toBe('login');

        const
            initialChildPid = darwinSeat.child.pid,
            queuedPrompt    = darwinSeat.prompt('say after-darwin-term'),
            loginPromise    = darwinService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        // Wait well past the immediate osascript exit 0: login MUST remain pending with the original child untouched
        await new Promise(resolve => setTimeout(resolve, 120));
        expect(spawnCalls).toHaveLength(1);
        expect(spawnCalls[0].cmd).toBe('osascript');
        expect(capturedScript).toBeTruthy();
        expect(darwinSeat.state).toBe('login');
        expect(darwinSeat.loginState.state).toBe('authenticating');
        expect(darwinSeat.child.pid).toBe(initialChildPid);

        // Now execute the generated wrapper headless (no GUI): it runs acpAgent --complete-terminal-login with isolated HOME
        const runnerChild = spawn('/bin/sh', [capturedScript], {stdio: 'ignore'});

        launchedCmds.push(runnerChild);
        const loginResult = await loginPromise;

        expect(loginResult).toMatchObject({ok: true, status: 'authenticated'});
        expect(['idle', 'busy']).toContain(darwinSeat.state);
        expect(fs.existsSync(path.join(seatHome, 'login'))).toBe(true);
        expect(await queuedPrompt).toEqual({stopReason: 'end_turn'});

        // 2. Darwin non-TTY cancellation kills the real interactive child process even after osascript exited 0
        const
            cancelHome = path.join(cwd, 'home-darwin-cancel'),
            cancelSeat = createSeat(['--login-mode', 'terminal', '--login-home', '--terminal-delay', '10000'], {
                agentId: 'seat-b',
                env    : {HOME: cancelHome}
            });

        let cancelScriptPath = null,
            liveWrapperChild = null;

        const cancelService = createService({
            spawnProcess    : (cmd, args) => {
                cancelScriptPath = extractScriptPath(args[1]);
                liveWrapperChild = spawn('/bin/sh', [cancelScriptPath], {stdio: 'ignore'});
                return makeImmediateExitStub(0)
            },
            terminalIsTTY   : false,
            terminalPlatform: 'darwin',
            terminalPollMs  : 15
        });

        cancelService.registerSeat('seat-b', cancelSeat);
        expect(await cancelSeat.start()).toBe('login');

        const cancelInFlight = cancelService.startSeatLogin({agentId: 'seat-b', methodId: 'terminal-login'}, ADMIT_B);
        const pidFilePath    = path.join(path.dirname(cancelScriptPath), 'pid.json');

        await expect.poll(() => fs.existsSync(pidFilePath), {timeout: 5000}).toBe(true);

        const wrapperExited = new Promise(resolve => liveWrapperChild.once('exit', (code, sig) => resolve({code, sig})));
        const cancelRes     = await cancelService.cancelSeatLogin({agentId: 'seat-b'}, ADMIT_B);
        const settledCancel = await cancelInFlight;
        const exitInfo      = await wrapperExited;

        expect(cancelRes).toMatchObject({ok: true, seatState: 'stopped', status: 'cancelled'});
        expect(settledCancel).toMatchObject({ok: false, reason: 'login-cancelled', seatState: 'stopped', status: 'cancelled'});
        expect(exitInfo.code !== 0 || exitInfo.sig !== null).toBe(true);
        expect(fs.existsSync(path.join(cancelHome, 'login'))).toBe(false);
        expect(fs.existsSync(path.dirname(cancelScriptPath))).toBe(false);
        expect(cancelSeat.state).toBe('stopped');
        expect(cancelSeat.child).toBeNull();

        // 3. Non-Darwin non-TTY refuses explicitly as unsupported instead of inheriting non-TTY host streams
        const
            linuxSpawns = [],
            linuxSeat   = createSeat(['--login-mode', 'terminal', '--login-home'], {
                env: {HOME: path.join(cwd, 'home-linux-nontty')}
            }),
            linuxService = createService({
                spawnProcess    : (...args) => { linuxSpawns.push(args); return makeImmediateExitStub(0) },
                terminalIsTTY   : false,
                terminalPlatform: 'linux'
            });

        linuxService.registerSeat('seat-a', linuxSeat);
        expect(await linuxSeat.start()).toBe('login');

        const linuxPid = linuxSeat.child.pid;
        const linuxRes = await linuxService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        expect(linuxSpawns).toEqual([]);
        expect(linuxRes).toMatchObject({
            ok       : false,
            reason   : 'terminal-unavailable',
            seatState: 'login',
            status   : 'unsupported'
        });
        expect(linuxSeat.state).toBe('login');
        expect(linuxSeat.child.pid).toBe(linuxPid);

        // 4. Attached TTY branch spawns the installed command directly with stdio: 'inherit' and seat-isolated env
        const
            ttyCalls   = [],
            ttyHome    = path.join(cwd, 'home-tty'),
            ttySeat    = createSeat(['--login-mode', 'terminal', '--login-home'], {env: {HOME: ttyHome}}),
            ttyService = createService({
                spawnProcess    : (cmd, args, opts) => {
                    ttyCalls.push({args, cmd, opts});
                    fs.mkdirSync(ttyHome, {recursive: true});
                    fs.writeFileSync(path.join(ttyHome, 'login'), '');
                    return makeImmediateExitStub(0)
                },
                terminalIsTTY   : true,
                terminalPlatform: 'linux'
            });

        ttyService.registerSeat('seat-a', ttySeat);
        expect(await ttySeat.start()).toBe('login');

        const ttyRes = await ttyService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        expect(ttyRes).toMatchObject({ok: true, seatState: 'idle', status: 'authenticated'});
        expect(ttyCalls).toHaveLength(1);
        expect(ttyCalls[0].cmd).toBe(process.execPath);
        expect(ttyCalls[0].opts.stdio).toBe('inherit');
        expect(ttyCalls[0].opts.env.HOME).toBe(ttyHome)
    });

    test('attempt lifetime and registration guard: refuses busy/idle seats, invalidates on stop/unregister/replace, and keeps stale cleanup scoped', async () => {
        // 1. Held launcher + external seat.stop(): stale completion must NOT restart the stopped seat
        const
            stopHome    = path.join(cwd, 'home-stop-held'),
            stopHeld    = Promise.withResolvers(),
            stopSeat    = createSeat(['--login-mode', 'terminal', '--login-home'], {env: {HOME: stopHome}}),
            stopService = createService({
                terminalLauncher: () => stopHeld.promise
            });

        stopService.registerSeat('seat-a', stopSeat);
        expect(await stopSeat.start()).toBe('login');

        const stopLoginPromise = stopService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        await stopSeat.stop();
        expect(stopSeat.state).toBe('stopped');
        expect(stopSeat.child).toBeNull();

        fs.mkdirSync(stopHome, {recursive: true});
        fs.writeFileSync(path.join(stopHome, 'login'), '');
        stopHeld.resolve({cancelled: false, code: 0, signal: null});

        const stopLoginOutcome = await stopLoginPromise;

        expect(stopLoginOutcome).toMatchObject({
            ok       : false,
            reason   : 'seat-stopped',
            seatState: 'stopped',
            status   : 'cancelled'
        });
        expect(stopSeat.state).toBe('stopped');
        expect(stopSeat.child).toBeNull();

        // 2. Unregister before seat.stop() with held launcher: stale completion must NOT restart the seat
        const
            unregHome    = path.join(cwd, 'home-unreg-held'),
            unregHeld    = Promise.withResolvers(),
            unregSeat    = createSeat(['--login-mode', 'terminal', '--login-home'], {env: {HOME: unregHome}}),
            unregService = createService({
                terminalLauncher: () => unregHeld.promise
            });

        const unregCleanup = unregService.registerSeat('seat-a', unregSeat);

        expect(await unregSeat.start()).toBe('login');

        const unregLoginPromise = unregService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        unregCleanup();
        await unregSeat.stop();
        expect(unregSeat.state).toBe('stopped');

        fs.mkdirSync(unregHome, {recursive: true});
        fs.writeFileSync(path.join(unregHome, 'login'), '');
        unregHeld.resolve({cancelled: false, code: 0, signal: null});

        const unregLoginOutcome = await unregLoginPromise;

        expect(unregLoginOutcome).toMatchObject({
            ok       : false,
            reason   : 'seat-unregistered',
            seatState: 'stopped',
            status   : 'cancelled'
        });
        expect(unregSeat.state).toBe('stopped');
        expect(unregSeat.child).toBeNull();

        // 3. Re-registering the same seatId invalidates prior attempt and stale cleanup does NOT remove successor
        const
            oldHome = path.join(cwd, 'home-old-reg'),
            newHome = path.join(cwd, 'home-new-reg'),
            oldHeld = Promise.withResolvers(),
            oldSeat = createSeat(['--login-mode', 'terminal', '--login-home'], {env: {HOME: oldHome}}),
            newSeat = createSeat(['--login-mode', 'terminal', '--login-home'], {env: {HOME: newHome}}),
            regSvc  = createService({
                terminalLauncher: opts => opts.env.HOME === oldHome ? oldHeld.promise : runChildLauncher()(opts)
            });

        const oldCleanup = regSvc.registerSeat('seat-a', oldSeat);

        expect(await oldSeat.start()).toBe('login');

        const oldAttempt = regSvc.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);
        const newCleanup = regSvc.registerSeat('seat-a', newSeat);

        expect(await newSeat.start()).toBe('login');

        // Invoking stale cleanup from oldSeat MUST NOT remove newSeat
        oldCleanup();
        expect(regSvc.getLoginState({agentId: 'seat-a'}, ADMIT_A)).toMatchObject({ok: true, seatState: 'login'});

        // Resolving oldHeld must NOT disturb newSeat or restart oldSeat after stop
        await oldSeat.stop();
        oldHeld.resolve({cancelled: false, code: 0, signal: null});
        expect(await oldAttempt).toMatchObject({ok: false, reason: 'seat-unregistered', status: 'cancelled'});
        expect(oldSeat.state).toBe('stopped');
        expect(oldSeat.child).toBeNull();

        // Successor seat still completes login and drains queued prompt cleanly
        const newPrompt  = newSeat.prompt('say successor-ok');
        const newAttempt = await regSvc.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        expect(newAttempt).toMatchObject({ok: true, status: 'authenticated'});
        expect(await newPrompt).toEqual({stopReason: 'end_turn'});
        newCleanup();
        expect(regSvc.getLoginState({agentId: 'seat-a'}, ADMIT_A)).toMatchObject({ok: false, reason: 'seat-not-registered'});

        // 4. Signed-in seat refuses startSeatLogin on idle AND during a running turn (busy) without replacing child or rejecting prompt
        const
            busyHome    = path.join(cwd, 'home-busy'),
            busySeat    = createSeat(['--login-mode', 'terminal', '--login-home', '--logout'], {env: {HOME: busyHome}}),
            busyService = createService({terminalLauncher: runChildLauncher()});

        fs.mkdirSync(busyHome, {recursive: true});
        fs.writeFileSync(path.join(busyHome, 'login'), '');

        busyService.registerSeat('seat-a', busySeat);
        expect(await busySeat.start()).toBe('idle');

        const idleRefused = await busyService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);

        expect(idleRefused).toMatchObject({ok: false, reason: 'login-not-needed', seatState: 'idle', status: 'refused'});

        const
            livePid  = busySeat.child.pid,
            waitTurn = busySeat.prompt('wait');

        await expect.poll(() => busySeat.state, {timeout: 5000}).toBe('busy');

        const busyLogin  = await busyService.startSeatLogin({agentId: 'seat-a', methodId: 'terminal-login'}, ADMIT_A);
        const busyLogout = await busyService.logoutSeat({agentId: 'seat-a'}, ADMIT_A);

        expect(busyLogin).toMatchObject({ok: false, reason: 'seat-busy', seatState: 'busy', status: 'busy'});
        expect(busyLogout).toMatchObject({ok: false, reason: 'seat-busy', seatState: 'busy', status: 'busy'});
        expect(busySeat.state).toBe('busy');
        expect(busySeat.child.pid).toBe(livePid);

        // The pending turn stayed intact until explicitly cancelled
        busySeat.cancel();
        expect(await waitTurn).toEqual({stopReason: 'cancelled'});
        expect(busySeat.state).toBe('idle')
    })
});
