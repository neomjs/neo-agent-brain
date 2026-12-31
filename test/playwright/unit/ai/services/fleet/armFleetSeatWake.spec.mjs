import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

import {armFleetSeatWake}                                  from '../../../../../../ai/services/fleet/armFleetSeatWake.mjs';
import {deriveHarnessLaunchSpec, deriveHarnessWakeAddress} from '../../../../../../ai/services/fleet/deriveHarnessLaunchSpec.mjs';

/**
 * Fleet-side wake arming for a launched GUI seat (`ai/services/fleet/armFleetSeatWake.mjs`).
 *
 *   Address      — the route addresses the `--user-data-dir` the Fleet launched the window with,
 *                  from one derivation, so the receiver and the launch can never disagree.
 *   One route    — every start subscribes the seat's canonical route AS ITSELF (proven credential);
 *                  the plane's route key answers a repeat with the row it holds, and a row on
 *                  another receiver, trigger or filter neither stands in for it nor is withdrawn.
 *   Ready        — only when the publish carries the route this start subscribed.
 *   The plane    — a seat on the plane the Fleet serves subscribes with its own stored plane credential.
 *   Non-vacuity  — a resident seat, a seat on another plane, a plane seat without its credential, an
 *                  undeclared receiver, an unproven credential: each stays unarmed with its own reason
 *                  and never subscribes.
 *   Never throws — a failure becomes `unarmed` with a redacted, bounded cause; the client is closed.
 *
 * The plane client, tenant service and publish step are injected; nothing leaves the process.
 */

const
    HOME     = '/agents/neo-gpt-sophie/harness/codex-desktop',
    PROFILE  = `${HOME}/electron-profile`,
    PLANE    = 'http://127.0.0.1:3102',
    RECEIVER = 'http://host.docker.internal:3199',
    MANIFEST = '/host/wake/routes.json',
    AGENT    = Object.freeze({
        id            : 'neo-gpt-sophie',
        harnessType   : 'codex-desktop',
        githubUsername: 'neo-gpt-sophie',
        mcpTarget     : {kind: 'tenant', tenantId: 'local'}
    }),
    PRIMARY  = Object.freeze({
        instanceHome  : HOME,
        appBundle     : '/opt/generation/Codex.app',
        agentId       : AGENT.id,
        family        : 'codex-desktop',
        hookNodePath  : '/bin/node',
        hookModulePath: '/brain/hook.mjs'
    }),
    // The one route every start asks the plane for.
    CANONICAL = Object.freeze({
        action               : 'subscribe',
        trigger              : 'SENT_TO_ME',
        filters              : {},
        harnessTarget        : 'a2a-webhook',
        harnessTargetMetadata: {
            adapter: 'primary-session',
            url    : `${RECEIVER}/wake`
        }
    });

/** The plane the seat's credential was stored against. */
const STORED_PLANE = Object.freeze({id: 'neo-local-canonical', dataRoot: '/app/.neo-ai-data'});

/** `served` is the plane answering now: arming must meet the stored one there before any effect. */
function tenantService({endpoint = PLANE, credential = 'seat-credential', seatCredential = 'seat-plane-credential', served = STORED_PLANE} = {}) {
    const proofs = [];

    return {
        proofs,
        resolveMcpResources : tenantId => tenantId === 'local'
            ? {tenantId, endpoint, resources: {'memory-core': {url: `${endpoint}/mc/mcp`}}}
            : null,
        resolveMcpCredential      : tenantId => tenantId === 'local' ? credential : null,
        resolveSeatPlaneCredential: ({planeBase, agentId}) => planeBase === PLANE && agentId === 'neo-gpt-sophie' && seatCredential
            ? {credential: seatCredential, plane: STORED_PLANE}
            : null,
        // the service's own comparison, over the plane this double serves
        probeSeatPlaneCredential: async args => {
            proofs.push(args);

            return served.id === args.expectedPlane?.id && served.dataRoot === args.expectedPlane?.dataRoot
                ? {ok: true}
                : {ok: false, reason: 'the plane at this endpoint is not the one the credential was stored for'}
        }
    }
}

/** A row the seat owns on the plane, addressed to the launched window: the canonical route unless overridden. */
function row({id = 'WAKE_SUB:stale', trigger = 'SENT_TO_ME', filters = {}, url = `${RECEIVER}/wake`} = {}) {
    return {
        id,
        status               : 'active',
        agentIdentity        : '@neo-gpt-sophie',
        trigger,
        filters,
        harnessTarget        : 'a2a-webhook',
        routeDeliverable     : true,
        harnessTargetMetadata: {adapter: 'primary-session', url}
    }
}

/** `rows` is what the plane lists AFTER the subscribe; `subscribed` is what the subscribe answers. */
function fakePlane({
    proof      = {ok: true, identity: '@neo-gpt-sophie'},
    rows       = [],
    subscribed = {subscriptionId: 'WAKE_SUB:minted'},
    failOn     = null,
    failure    = 'plane refused the call'
} = {}) {
    const calls = {created: null, init: [], tools: [], closed: 0};

    return {
        calls,
        subscribeCalls: () => calls.tools.filter(call => call.args.action === 'subscribe').map(call => call.args),
        createClient  : options => {
            calls.created = options;

            return {
                init    : async args => { calls.init.push(args); return proof },
                callTool: async (name, args) => {
                    calls.tools.push({name, args});
                    if (args.action === failOn) throw new Error(failure);
                    if (args.action === 'list') return {subscriptions: rows};
                    if (args.action === 'subscribe') return subscribed;
                    return {}
                },
                close: async () => { calls.closed++ }
            }
        }
    }
}

/** The publisher's contract without a manifest: every row the plane lists is published as the seat's. */
async function publishListed({listSubscriptions}) {
    const rows = await listSubscriptions();

    return {armed: rows.length > 0, subscriptionIds: rows.map(listed => listed.id)}
}

function arm({agent = AGENT, plane = fakePlane(), publish = async () => ({armed: true, subscriptionIds: ['WAKE_SUB:minted']}), ...overrides} = {}) {
    const armCalls       = [],
          defaultPrimary = overrides.routeClass === 'rotation' ? null
              : agent.harnessType === 'codex-desktop' && !('primarySession' in overrides) ? PRIMARY : null;

    return {
        armCalls,
        plane,
        result: armFleetSeatWake({
            agent,
            instanceHome  : HOME,
            planeBase     : PLANE,
            receiverBase  : RECEIVER,
            manifestPath  : MANIFEST,
            primarySession: defaultPrimary,
            tenantService : tenantService(),
            createClient  : plane.createClient,
            armRoute      : async options => { armCalls.push(options); return publish(options) },
            logger        : {info() {}, warn() {}, error() {}},
            ...overrides
        })
    }
}

test.describe('armFleetSeatWake — the address is the launch profile', () => {
    test('host-admitted native canary publishes config only for its own subscription', async () => {
        const config = {instanceHome: HOME, appBundle: '/opt/generation/Codex.app', agentId: AGENT.id, family: 'codex-desktop'},
              run    = arm({primarySession: config}), result = await run.result;
        expect(result).toMatchObject({state: 'ready', adapter: 'primary-session', recipientState: 'unknown'});
        expect(run.plane.subscribeCalls()[0].harnessTargetMetadata).toEqual({adapter: 'primary-session', url: `${RECEIVER}/wake`});
        expect(run.armCalls[0].adapterConfigById).toEqual({'WAKE_SUB:minted': {primarySession: config}});
        const bad = arm({primarySession: {...config, agentId: 'other'}});
        expect((await bad.result).state).toBe('unarmed');
        expect(bad.plane.subscribeCalls()).toHaveLength(0);
    });
    test('the wake address IS the --user-data-dir each GUI family launches with', () => {
        const antigravityHome = '/agents/neo-gemini-pro/harness/antigravity',
              antigravity     = deriveHarnessLaunchSpec({harnessType: 'antigravity', instanceHome: antigravityHome, binaryPath: '/app/Antigravity', cwd: '/agents/neo-gemini-pro/repo'}),
              codex           = deriveHarnessLaunchSpec({harnessType: 'codex-desktop', instanceHome: HOME, binaryPath: '/app/Codex', cwd: '/agents/neo-gpt-sophie/repo'}),
              claude          = deriveHarnessLaunchSpec({harnessType: 'claude-desktop', instanceHome: '/agents/a/harness/claude-desktop', binaryPath: '/app/Claude'});

        expect(antigravity.args[0]).toBe(`--user-data-dir=${deriveHarnessWakeAddress({harnessType: 'antigravity', instanceHome: antigravityHome}).instanceAddress}`);
        expect(deriveHarnessWakeAddress({harnessType: 'antigravity', instanceHome: antigravityHome})).toEqual({
            addressType    : 'userDataDir',
            instanceAddress: antigravityHome
        });
        expect(codex.args[0]).toBe(`--user-data-dir=${deriveHarnessWakeAddress({harnessType: 'codex-desktop', instanceHome: HOME}).instanceAddress}`);
        expect(claude.args[0]).toBe(`--user-data-dir=${deriveHarnessWakeAddress({harnessType: 'claude-desktop', instanceHome: '/agents/a/harness/claude-desktop'}).instanceAddress}`);
    });

    test('a Fleet-launched Antigravity seat arms its native primary-session route and reuses it on repeat Start (#1035, #1735)', async () => {
        const antigravityHome  = '/agents/neo-gemini-pro/harness/antigravity',
              antigravityAgent = Object.freeze({
                  id            : 'neo-gemini-pro',
                  harnessType   : 'antigravity',
                  githubUsername: 'neo-gemini-pro',
                  mcpTarget     : {kind: 'tenant', tenantId: 'local'}
              }),
              agyPrimary       = {
                  instanceHome: antigravityHome,
                  appBundle   : '/opt/generation/Antigravity.app',
                  agentId     : antigravityAgent.id,
                  family      : 'antigravity',
                  projectId   : 'proj-1',
                  projectRoot : '/agents/neo-gemini-pro/neomjs/neo'
              },
              expectedRoute    = {
                  action               : 'subscribe',
                  trigger              : 'SENT_TO_ME',
                  filters              : {},
                  harnessTarget        : 'a2a-webhook',
                  harnessTargetMetadata: {
                      adapter: 'primary-session',
                      url    : `${RECEIVER}/wake`
                  }
              },
              first            = fakePlane({proof: {ok: true, identity: '@neo-gemini-pro'}}),
              second           = fakePlane({
                  proof: {ok: true, identity: '@neo-gemini-pro'},
                  rows : [{
                      id                   : 'WAKE_SUB:minted',
                      status               : 'active',
                      agentIdentity        : '@neo-gemini-pro',
                      trigger              : 'SENT_TO_ME',
                      filters              : {},
                      harnessTarget        : 'a2a-webhook',
                      routeDeliverable     : true,
                      harnessTargetMetadata: expectedRoute.harnessTargetMetadata
                  }],
                  subscribed: {subscriptionId: 'WAKE_SUB:minted', status: 'existing'}
              });

        const {result, armCalls} = arm({agent: antigravityAgent, instanceHome: antigravityHome, primarySession: agyPrimary, plane: first});

        expect(await result).toEqual({
            state          : 'ready',
            reason         : 'route published; recipient not yet witnessed',
            adapter        : 'primary-session',
            addressType    : 'userDataDir',
            instanceAddress: antigravityHome,
            subscriptionId : 'WAKE_SUB:minted',
            recipientState : 'unknown'
        });
        expect(first.subscribeCalls()).toEqual([expectedRoute]);
        expect(armCalls[0]).toMatchObject({
            manifestPath     : MANIFEST,
            tuple            : {identity: '@neo-gemini-pro', instanceAddress: antigravityHome, instanceType: 'userDataDir'},
            adapterConfigById: {'WAKE_SUB:minted': {primarySession: agyPrimary}}
        });

        expect(await arm({agent: antigravityAgent, instanceHome: antigravityHome, primarySession: agyPrimary, plane: second, publish: publishListed}).result)
            .toMatchObject({state: 'ready', adapter: 'primary-session', subscriptionId: 'WAKE_SUB:minted'});
        expect(second.subscribeCalls()).toEqual(first.subscribeCalls());

        // Without native admission, Antigravity and Codex stay unarmed on primary-session and never fall back to osascript.
        for (const [family, home] of [['antigravity', antigravityHome], ['codex-desktop', HOME]]) {
            const unready = arm({agent: {...antigravityAgent, harnessType: family}, instanceHome: home, primarySession: null});
            expect(await unready.result).toMatchObject({state: 'unarmed', adapter: 'primary-session', reason: 'primary-session host admission is unavailable'});
            expect(unready.plane.subscribeCalls()).toHaveLength(0);
        }
    });

    test('a family the Fleet does not launch as a window has no wake address and no route slot', async () => {
        expect(deriveHarnessWakeAddress({harnessType: 'codex', instanceHome: HOME})).toBeNull();

        const {result, plane} = arm({agent: {...AGENT, harnessType: 'kimi-code'}});

        expect(await result).toBeNull();
        expect(plane.calls.created).toBeNull();
    });
});

test.describe('armFleetSeatWake — one route per seat, subscribed as the seat', () => {
    test('Stop while the credential proof is pending prevents subscription and publication', async () => {
        const controller = new AbortController();
        let release;
        const proof              = new Promise(resolve => { release = resolve }), calls = [];
        const {result, armCalls} = arm({
            startSignal : controller.signal,
            createClient: () => ({
                init    : () => proof,
                callTool: async () => { calls.push('subscribe'); return {subscriptionId: 'WAKE_SUB:late'} },
                close   : async () => { calls.push('close') }
            })
        });

        controller.abort();
        release({ok: true});

        expect(await result).toMatchObject({state: 'unarmed', reason: 'start canceled by Stop'});
        expect(calls).toEqual(['close']);
        expect(armCalls).toEqual([]);
    });

    for (const phase of ['subscribe', 'publish']) {
        test(`Stop during ${phase} withdraws only this attempt's route before arming settles`, async () => {
            const controller = new AbortController(), calls = [], published = [];
            let   subscribed = false;
            const {result}   = arm({
                startSignal : controller.signal,
                createClient: () => ({
                    init    : async () => ({ok: true}),
                    callTool: async (name, args) => {
                        calls.push(args);
                        if (args.action === 'subscribe') {
                            subscribed = true;
                            if (phase === 'subscribe') controller.abort();
                            return {subscriptionId: 'WAKE_SUB:late'}
                        }
                        if (args.action === 'unsubscribe') subscribed = false;
                        return {subscriptions: subscribed ? [row({id: 'WAKE_SUB:late'})] : []}
                    },
                    close: async () => {}
                }),
                publish: async ({listSubscriptions}) => {
                    const rows = await listSubscriptions();
                    published.push(rows.map(row => row.id));
                    if (phase === 'publish' && published.length === 1) controller.abort();
                    return {armed: rows.length > 0, subscriptionIds: rows.map(row => row.id)}
                }
            });

            expect(await result).toMatchObject({state: 'unarmed', reason: 'start canceled by Stop'});
            expect(calls.filter(call => call.action === 'unsubscribe')).toEqual([
                {action: 'unsubscribe', subscriptionId: 'WAKE_SUB:late'}
            ]);
            expect(published).toEqual(phase === 'publish' ? [['WAKE_SUB:late'], []] : [[]]);
            expect(subscribed).toBe(false);
        });
    }

    test('failed withdrawal retains the route id and an unresolved cleanup receipt', async () => {
        const controller         = new AbortController();
        const {result, armCalls} = arm({
            startSignal : controller.signal,
            createClient: () => ({
                init    : async () => ({ok: true}),
                callTool: async (name, args) => {
                    if (args.action === 'subscribe') {
                        controller.abort();
                        return {subscriptionId: 'WAKE_SUB:uncertain'}
                    }
                    throw new Error('withdrawal unavailable')
                },
                close: async () => {}
            })
        });

        expect(await result).toMatchObject({
            state : 'unarmed', subscriptionId: 'WAKE_SUB:uncertain', cleanupUnresolved: true,
            reason: 'wake arming failed: withdrawal unavailable'
        });
        expect(armCalls).toEqual([]);
    });

    test('a seat is proven, subscribed to its own window, and published', async () => {
        const {result, plane, armCalls} = arm();

        expect(await result).toEqual({
            state          : 'ready',
            reason         : 'route published; recipient not yet witnessed',
            adapter        : 'primary-session',
            addressType    : 'userDataDir',
            instanceAddress: PROFILE,
            subscriptionId : 'WAKE_SUB:minted',
            recipientState : 'unknown'
        });

        expect(plane.calls.created).toEqual({baseUrl: `${PLANE}/mc/mcp`, credential: 'seat-credential'});
        expect(plane.calls.init).toEqual([{expectedIdentity: '@neo-gpt-sophie'}]);
        expect(plane.subscribeCalls()).toEqual([CANONICAL]);
        expect(armCalls).toHaveLength(1);
        expect(armCalls[0]).toMatchObject({
            manifestPath: MANIFEST,
            tuple       : {identity: '@neo-gpt-sophie', instanceAddress: PROFILE, instanceType: 'userDataDir'}
        });
        expect(plane.calls.closed).toBe(1);
    });

    test('a seat on the plane the Fleet serves subscribes there with its own plane credential, once arming proves the binding', async () => {
        const
            tenants                   = tenantService(),
            {result, plane, armCalls} = arm({agent: {...AGENT, mcpTarget: null}, tenantService: tenants});

        expect(await result).toMatchObject({state: 'ready', subscriptionId: 'WAKE_SUB:minted'});
        expect(tenants.proofs).toEqual([{
            planeBase       : PLANE,
            credential      : 'seat-plane-credential',
            expectedIdentity: '@neo-gpt-sophie',
            expectedPlane   : STORED_PLANE
        }]);
        expect(plane.calls.created).toEqual({baseUrl: `${PLANE}/mc/mcp`, credential: 'seat-plane-credential'});
        expect(plane.calls.init).toEqual([{expectedIdentity: '@neo-gpt-sophie'}]);
        expect(plane.subscribeCalls()).toEqual([CANONICAL]);
        expect(armCalls).toHaveLength(1);
    });

    // FleetManager.startAgent arms after every Start, and a Start on a running seat returns before
    // the start's own proof: arming is where the binding must hold for that path.
    for (const [label, served] of [
        ['another plane id',                 {...STORED_PLANE, id: 'neo-local-recreated'}],
        ['the same id over another data root', {...STORED_PLANE, dataRoot: '/elsewhere/.neo-ai-data'}]
    ]) {
        test(`a re-arm against ${label} subscribes nothing and publishes nothing`, async () => {
            const {result, plane, armCalls} = arm({agent: {...AGENT, mcpTarget: null}, tenantService: tenantService({served})});

            expect(await result).toMatchObject({
                state : 'unarmed',
                reason: 'the seat\'s plane credential is not proven on this plane: the plane at this endpoint is not the one the credential was stored for'
            });
            expect(plane.calls.created).toBeNull();
            expect(plane.subscribeCalls()).toEqual([]);
            expect(armCalls).toHaveLength(0);
        });
    }

    test('a repeat start asks for the identical route, so the plane answers with the row it holds', async () => {
        const first  = fakePlane(),
              second = fakePlane({rows: [row({id: 'WAKE_SUB:minted'})], subscribed: {subscriptionId: 'WAKE_SUB:minted', status: 'existing'}});

        await arm({plane: first}).result;

        expect(await arm({plane: second, publish: publishListed}).result).toMatchObject({state: 'ready', subscriptionId: 'WAKE_SUB:minted'});
        expect(second.subscribeCalls()).toEqual(first.subscribeCalls());
    });

    const NOT_THIS_ROUTE = [
        ['an older receiver',    {url: 'http://host.docker.internal:3100/wake'}],
        ['another trigger',      {trigger: 'TASK_STATE_CHANGED'}],
        ['a restrictive filter', {filters: {priority: 'high'}}]
    ];

    for (const [label, differs] of NOT_THIS_ROUTE) {
        test(`a same-window row on ${label} never stands in for the route, and is never withdrawn`, async () => {
            const plane    = fakePlane({rows: [row(differs), row({id: 'WAKE_SUB:minted'})]}),
                  {result} = arm({plane, publish: publishListed});

            expect(await result).toMatchObject({state: 'ready', subscriptionId: 'WAKE_SUB:minted'});
            expect(plane.subscribeCalls()).toEqual([CANONICAL]);
            expect(plane.calls.tools.map(call => call.args.action)).toEqual(['subscribe', 'list']);
        });

        test(`a publish carrying only the row on ${label} is not ready`, async () => {
            const {result} = arm({plane: fakePlane({rows: [row(differs)]}), publish: publishListed});

            expect(await result).toMatchObject({state: 'unarmed', reason: 'the publish carried no route for WAKE_SUB:minted', subscriptionId: null});
        });
    }

});

test.describe('armFleetSeatWake — a Claude Desktop seat arms its own pull route', () => {
    test('the Fleet answers null for it: no client, no subscription, nothing published', async () => {
        const {result, plane, armCalls} = arm({agent: {...AGENT, harnessType: 'claude-desktop'}, instanceHome: '/agents/a/harness/claude-desktop'});

        // its SessionStart retires every route that types into its window, so one armed here would come back stale
        expect(await result).toBeNull();
        expect(plane.calls.created).toBeNull();
        expect(armCalls).toHaveLength(0);
    });
});

test.describe('armFleetSeatWake — non-vacuity: these seats never subscribe', () => {
    const
        ON_PLANE = {...AGENT, mcpTarget: null},
        cases    = [
            ['a seat on a Fleet with no plane',     {agent: ON_PLANE, planeBase: null},                                  /serves no plane/],
            ['a seat on another plane',             {planeBase: 'https://elsewhere.example.com'},                        /not the plane this Fleet is attached to/],
            ['a plane seat without its credential', {agent: ON_PLANE, tenantService: tenantService({seatCredential: null})}, /holds no plane credential/],
            ['an undeclared receiver',              {receiverBase: ''},                                                  /no wake receiver is declared/],
            ['an undeclared manifest',              {manifestPath: ''},                                                  /no wake receiver is declared/],
            ['a disconnected plane',                {tenantService: {resolveMcpResources: () => null}},                  /not connected/],
            ['a seat with no identity',             {agent: {...AGENT, githubUsername: ''}},                             /no GitHub identity/],
            ['a seat with no launched home',        {instanceHome: null},                                                /no launched profile/]
        ];

    for (const [label, overrides, reason] of cases) {
        test(label, async () => {
            const {result, plane, armCalls} = arm(overrides);

            expect((await result).state).toBe('unarmed');
            expect((await result).reason).toMatch(reason);
            expect(plane.calls.created).toBeNull();
            expect(armCalls).toHaveLength(0);
        });
    }

    test('a credential that proves another identity stops before any subscription', async () => {
        const plane              = fakePlane({proof: {ok: false, reason: 'identity mismatch'}}),
              {result, armCalls} = arm({plane});

        expect(await result).toMatchObject({state: 'unarmed', reason: 'the seat credential did not prove @neo-gpt-sophie: identity mismatch'});
        expect(plane.calls.tools).toHaveLength(0);
        expect(armCalls).toHaveLength(0);
        expect(plane.calls.closed).toBe(1);
    });
});

test.describe('armFleetSeatWake — never throws, and every reason is redacted and bounded', () => {
    test('a plane failure becomes unarmed with the cause, and the client is still closed', async () => {
        const plane              = fakePlane({failOn: 'subscribe'}),
              {result, armCalls} = arm({plane});

        expect(await result).toMatchObject({state: 'unarmed', reason: 'wake arming failed: plane refused the call'});
        expect(armCalls).toHaveLength(0);
        expect(plane.calls.closed).toBe(1);
    });

    test('a subscription the plane does not name is never published', async () => {
        const {result, armCalls} = arm({plane: fakePlane({subscribed: {}})});

        expect(await result).toMatchObject({state: 'unarmed', reason: 'the plane accepted the subscription without naming it'});
        expect(armCalls).toHaveLength(0);
    });

    test('a publish that leaves the seat unreachable reports the publisher\'s reason', async () => {
        const {result} = arm({publish: async () => ({armed: false, reason: 'the publish succeeded but produced no route owned by @neo-gpt-sophie'})});

        expect(await result).toMatchObject({state: 'unarmed', reason: expect.stringContaining('no route owned by @neo-gpt-sophie')});
    });

    const
        SECRET  = `ghp_${'a1B2'.repeat(9)}`,
        NOISY   = `refused for token ${SECRET} ${'x'.repeat(400)}`,
        SOURCES = [
            ['a thrown plane error', {plane: fakePlane({failOn: 'subscribe', failure: NOISY})}],
            ['the identity proof',   {plane: fakePlane({proof: {ok: false, reason: NOISY}})}],
            ['the publisher',        {publish: async () => ({armed: false, reason: NOISY})}]
        ];

    for (const [label, overrides] of SOURCES) {
        test(`a credential and an oversized message from ${label} reach the status redacted and bounded`, async () => {
            const {reason} = await arm(overrides).result;

            expect(reason).toContain('refused for token [redacted-token]');
            expect(reason).not.toContain(SECRET);
            expect(reason.length).toBeLessThanOrEqual(240);
        });
    }
});

test.describe('armFleetSeatWake — the rotation route class', () => {
    const CLAUDE_HOME  = '/agents/neo-opus-ada/harness/claude-desktop',
          CLAUDE_AGENT = Object.freeze({
              id            : 'neo-opus-ada',
              harnessType   : 'claude-desktop',
              githubUsername: 'neo-opus-ada',
              mcpTarget     : {kind: 'tenant', tenantId: 'local'}
          });

    test('a Claude Desktop Start arms one SESSION_ROTATE route, addressed to the window it launched', async () => {
        const plane              = fakePlane({proof: {ok: true, identity: '@neo-opus-ada'}}),
              address            = deriveHarnessWakeAddress({harnessType: 'claude-desktop', instanceHome: CLAUDE_HOME}),
              {result, armCalls} = arm({agent: CLAUDE_AGENT, plane, instanceHome: CLAUDE_HOME, routeClass: 'rotation'});

        expect(await result).toMatchObject({state: 'ready', subscriptionId: 'WAKE_SUB:minted', ...address});
        expect(plane.subscribeCalls()).toEqual([{
            action               : 'subscribe',
            trigger              : 'SESSION_ROTATE',
            filters              : {},
            harnessTarget        : 'a2a-webhook',
            harnessTargetMetadata: {adapter: 'osascript', appName: 'Claude', url: `${RECEIVER}/wake`, ...address}
        }]);
        expect(armCalls[0].tuple).toEqual({identity: '@neo-opus-ada', instanceAddress: address.instanceAddress, instanceType: 'userDataDir'})
    });

    test('Claude Desktop arms no wake route, and unenrolled Antigravity / Codex arm no rotation route', async () => {
        expect(await arm({agent: CLAUDE_AGENT, instanceHome: CLAUDE_HOME}).result).toBeNull();
        expect(await arm({routeClass: 'rotation'}).result).toBeNull();
        expect(await arm({agent: {...AGENT, harnessType: 'antigravity'}, routeClass: 'rotation'}).result).toBeNull()
    });

    test('an enrolled Antigravity Start arms one primary-session SESSION_ROTATE route and fails closed on incomplete admission (#2443)', async () => {
        const agyHome  = '/agents/neo-gemini-maryam/harness/antigravity',
              agyAgent = Object.freeze({
                  id            : 'neo-gemini-maryam',
                  harnessType   : 'antigravity',
                  githubUsername: 'neo-gemini-maryam',
                  mcpTarget     : {kind: 'tenant', tenantId: 'local'}
              }),
              agyConfig = {
                  instanceHome: agyHome,
                  appBundle   : '/opt/generation/Antigravity.app',
                  agentId     : agyAgent.id,
                  family      : 'antigravity',
                  projectId   : '961a1461-1264-4cd1-84ea-0102a3fdbb9c',
                  projectRoot : '/agents/neo-gemini-maryam/neomjs/neo'
              },
              plane = fakePlane({proof: {ok: true, identity: '@neo-gemini-maryam'}}),
              run   = arm({agent: agyAgent, instanceHome: agyHome, plane, primarySession: agyConfig, routeClass: 'rotation'});

        expect(await run.result).toEqual({
            state          : 'ready',
            reason         : null,
            adapter        : 'primary-session',
            addressType    : 'userDataDir',
            instanceAddress: agyHome,
            subscriptionId : 'WAKE_SUB:minted'
        });
        expect(plane.subscribeCalls()).toEqual([{
            action               : 'subscribe',
            trigger              : 'SESSION_ROTATE',
            filters              : {},
            harnessTarget        : 'a2a-webhook',
            harnessTargetMetadata: {adapter: 'primary-session', url: `${RECEIVER}/wake`}
        }]);
        expect(run.armCalls[0].adapterConfigById).toEqual({'WAKE_SUB:minted': {primarySession: agyConfig}});

        // A declared Antigravity seat model travels beside primarySession on the rotation route only,
        // keeping primarySession's closed key list intact for older receivers.
        const declaredAgent = {...agyAgent, model: 'gemini-4-neon-xhigh'},
              rotWithModel  = arm({agent: declaredAgent, instanceHome: agyHome, plane: fakePlane({proof: {ok: true, identity: '@neo-gemini-maryam'}}), primarySession: agyConfig, routeClass: 'rotation'}),
              wakeWithModel = arm({agent: declaredAgent, instanceHome: agyHome, plane: fakePlane({proof: {ok: true, identity: '@neo-gemini-maryam'}}), primarySession: agyConfig, routeClass: 'wake'});

        expect((await rotWithModel.result).state).toBe('ready');
        expect(rotWithModel.armCalls[0].adapterConfigById).toEqual({'WAKE_SUB:minted': {primarySession: agyConfig, model: 'gemini-4-neon-xhigh'}});
        expect(rotWithModel.armCalls[0].adapterConfigById['WAKE_SUB:minted'].primarySession).not.toHaveProperty('model');
        expect((await wakeWithModel.result).state).toBe('ready');
        expect(wakeWithModel.armCalls[0].adapterConfigById).toEqual({'WAKE_SUB:minted': {primarySession: agyConfig}});

        // Missing projectId/projectRoot fails closed without subscribing.
        const missingProject = arm({
            agent         : agyAgent,
            instanceHome  : agyHome,
            primarySession: {...agyConfig, projectId: ''},
            routeClass    : 'rotation'
        });
        expect((await missingProject.result).state).toBe('unarmed');
        expect(missingProject.plane.subscribeCalls()).toHaveLength(0);

        // Codex Desktop rotation stays null even when primarySession is supplied (unsupported for primary-session rotation).
        const codexRot = arm({
            primarySession: {instanceHome: HOME, appBundle: '/opt/generation/Codex.app', agentId: AGENT.id, family: 'codex-desktop'},
            routeClass    : 'rotation'
        });
        expect(await codexRot.result).toBeNull();
    });

    test('an unknown route class is a programming error, not an unarmed seat', async () => {
        await expect(arm({routeClass: 'bogus'}).result).rejects.toThrow("unknown route class 'bogus'")
    });
});
