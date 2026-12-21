import {setup} from '../../../../setup.mjs';

const appName = 'PlaneFleetClientTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                    from '@playwright/test';
import {execFileSync}                    from 'node:child_process';
import fs                                from 'node:fs';
import os                                from 'node:os';
import path                              from 'node:path';
import {fileURLToPath}                   from 'node:url';
import Neo                               from 'neo.mjs/src/Neo.mjs';
import * as core                         from 'neo.mjs/src/core/_export.mjs';
import {createPlaneFleetClient}          from '../../../../../../ai/services/fleet/planeFleetClient.mjs';
import {dispatchFleetS1Request}          from '../../../../../../ai/services/fleet/fleetServerPolicy.mjs';
import {relayManualFamilyAct}            from '../../../../../../ai/services/fleet/familyManualAct.mjs';
import McpLaunchAdmissionService         from '../../../../../../ai/services/fleet/McpLaunchAdmissionService.mjs';
import {createManagedAgentWorkspacePlan} from '../../../../../../ai/services/fleet/managedAgentWorkspacePlan.mjs';
import {
    materializeCodexWakeAdmission,
    verifyCodexWakeAdmission
} from '../../../../../../ai/daemons/wake/codexSessionWake.mjs';
import {writePrimaryWakePresence}    from '../../../../../../ai/daemons/wake/codexWakeHook.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../..');

/**
 * @summary The host relay's client of the plane's fleet surface. The fixture plane is the plane's own S1
 * policy over a stub registry, behind one HTTP exchange: the client presents the fleet-surface credential,
 * answers a refusal in the plane's words, tells an unreachable plane apart, and sends nothing without a
 * credential.
 */
test.describe('createPlaneFleetClient — the plane defines a seat first', () => {
    const
        BASE       = 'http://127.0.0.1:3102/',
        CREDENTIAL = 'fleet-surface-mint',
        DEFINITION = Object.freeze({githubUsername: 'seat-one', harnessType: 'codex', credential: 'ghp_seat'});

    function plane(context, planeBridge = {defineAgent: def => ({id: def.githubUsername, harnessType: def.harnessType})}) {
        const exchanges = [];

        return {
            exchanges,
            async fetchImpl(url, init) {
                const request = JSON.parse(init.body);

                exchanges.push({authorization: init.headers.Authorization, request, url});

                const envelope = await dispatchFleetS1Request(request, planeBridge, context);

                return {json: async () => envelope}
            }
        }
    }

    test('a define reaches <base>/fleet with the fleet-surface credential and answers the plane\'s public definition', async () => {
        const fixture = plane({ownerPrincipal: 'owner:conn-1:1001'});
        const client  = createPlaneFleetClient({baseUrl: BASE, credential: CREDENTIAL, fetchImpl: fixture.fetchImpl});

        expect(await client.defineAgent(DEFINITION)).toEqual({status: 'defined', definition: {id: 'seat-one', harnessType: 'codex'}});
        expect(fixture.exchanges).toHaveLength(1);
        expect(fixture.exchanges[0]).toMatchObject({
            authorization: `Bearer ${CREDENTIAL}`,
            request      : {method: 'defineAgent', params: DEFINITION},
            url          : 'http://127.0.0.1:3102/fleet'
        })
    });

    test('each refusal answers in the plane\'s words: the owner resolution states, and the plane registry\'s own rejection', async () => {
        for (const state of ['uninitialized', 'unregistered', 'refused', 'unavailable']) {
            const client = createPlaneFleetClient({baseUrl: BASE, credential: CREDENTIAL, fetchImpl: plane({ownerResolution: {state, reason: `the ${state} reason`}}).fetchImpl});
            const answer = await client.defineAgent(DEFINITION);

            expect(answer.status).toBe('rejected');
            expect(answer.reason).toContain(`the owner is ${state}: the ${state} reason`)
        }

        const registryRejection = {status: 'rejected', reason: "id 'seat-one' already exists; use a scoped update operation."};
        const client            = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : plane({ownerPrincipal: 'owner:conn-1:1001'}, {defineAgent: () => registryRejection}).fetchImpl
        });

        expect(await client.defineAgent(DEFINITION)).toEqual(registryRejection)
    });

    test('an unreachable plane, or one that answers no envelope, answers unavailable', async () => {
        const refused = createPlaneFleetClient({baseUrl: BASE, credential: CREDENTIAL, fetchImpl: async () => { throw new TypeError('fetch failed') }});
        const garbled = createPlaneFleetClient({baseUrl: BASE, credential: CREDENTIAL, fetchImpl: async () => ({json: async () => { throw new SyntaxError('Unexpected token <') }})});

        for (const client of [refused, garbled]) {
            expect(await client.defineAgent(DEFINITION)).toEqual({status: 'unavailable', reason: 'the plane did not answer at http://127.0.0.1:3102/fleet'})
        }
    });

    test('a valid ok envelope carrying no definition is a refusal, never a define', async () => {
        const answering = result => createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : plane({ownerPrincipal: 'owner:conn-1:1001'}, {defineAgent: () => result}).fetchImpl
        });

        for (const result of [null, 'seat-one']) {
            expect(await answering(result).defineAgent(DEFINITION)).toEqual({status: 'rejected', reason: 'the plane answered without a definition'})
        }

        // the wire refuses an ok without any result upstream, so it arrives as the plane's failure
        expect((await answering(undefined).defineAgent(DEFINITION)).status).toBe('rejected')
    });

    test('with no fleet-surface credential, a define refuses with that reason and sends nothing', async () => {
        const fixture = plane({ownerPrincipal: 'owner:conn-1:1001'});
        const answer  = await createPlaneFleetClient({baseUrl: BASE, credential: '', fetchImpl: fixture.fetchImpl}).defineAgent(DEFINITION);

        expect(answer).toEqual({status: 'rejected', reason: expect.stringContaining('This plane connection can\'t add agents: reconnect the plane with your own GitHub or GitLab PAT.')});
        expect(answer.reason).toContain('No fleet-surface credential is declared');
        expect(fixture.exchanges).toEqual([])
    });

    test('an endpoint outside the secure policy refuses at construction', () => {
        for (const baseUrl of ['http://plane.example.org', 'https://user:secret@plane.example.org', 'not a url']) {
            expect(() => createPlaneFleetClient({baseUrl, credential: CREDENTIAL, fetchImpl: async () => { throw new Error('must not be called') }}))
                .toThrow(/secure|https|loopback/)
        }
    });

    test('ratchet: the dev fleet entry arms the plane fleet client with the fleet-surface credential, never the plane-MCP bearer', () => {
        const source = fs.readFileSync(path.join(repoRoot, 'ai/services/fleet/devFleetServer.mjs'), 'utf8');

        expect(source).toMatch(/FleetControlBridge\.planeFleet = createPlaneFleetClient\(\{baseUrl: planeBase, credential: planeAdmissionBearer\}\)/);
        expect(source).not.toMatch(/createPlaneFleetClient\(\{[^}]*assertFleetPlaneBearerClass/)
    });

    test('ratchet: the dev fleet entry wires readStartBindingTarget without Class-9 admitted-binding launch gating', () => {
        const source = fs.readFileSync(path.join(repoRoot, 'ai/services/fleet/devFleetServer.mjs'), 'utf8');

        expect(source).toMatch(/lifecycle\.readStartBindingTarget\s*=/);
        expect(source).not.toMatch(/launchAdmission\.readAdmittedBinding\s*=/);
        expect(source).not.toMatch(/launchAdmission\.requireAdmittedBinding\b/)
    });

    test('host seat boots through launch admission and verifies non-UTC Codex wake timestamps', async () => {
        const
            legacySeat = {
                id                     : 'legacy-gpt-seat',
                githubUsername         : 'legacy-gpt-seat',
                harnessType            : 'codex-desktop',
                launchOwner            : 'fleet',
                bindingIncarnation     : null,
                planeBindingIncarnation: null,
                mcpServers             : {'memory-core': false, 'knowledge-base': false, 'neural-link': true, 'github-workflow': false, 'gitlab-workflow': false}
            },
            registry = {
                getDefinition: id => id === legacySeat.id ? legacySeat : null
            },
            issuer    = Object.assign(Object.create(McpLaunchAdmissionService), {
                generations: new Map(), grants: new Map(), revocations: new Map(), unattributed: []
            }),
            plan = createManagedAgentWorkspacePlan({
                agent    : {id: legacySeat.id, harnessType: legacySeat.harnessType},
                mcpMatrix: legacySeat.mcpServers
            }).mcpServers.map(row => ({
                ...row,
                command   : process.execPath,
                sourceRoot: repoRoot,
                args      : [path.join(repoRoot, row.entrypoint), ...(row.key === 'neural-link' ? ['--cwd', repoRoot] : [])],
                runtimeEnv: [...row.runtimeEnv, 'NEO_PLANE_DATA_ROOT']
            })),
            tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'premigration-seat-smoke-')));

        try {
            const reservation = await issuer.reserve({agent: legacySeat, registry, servers: ['neural-link']});
            const active      = await issuer.activate({
                generation: reservation.generation,
                agentId   : legacySeat.id,
                plan,
                env       : {
                    NEO_FLEET_BRIDGE_TOKEN: 'bridge-fixture-token',
                    NEO_AGENT_IDENTITY    : legacySeat.githubUsername,
                    NEO_PLANE_DATA_ROOT   : '/plane',
                    HOME                  : tempRoot
                },
                probe: () => 'live'
            });
            expect(active.state).toBe('active');
            expect(active.servers).toEqual([{key: 'neural-link', state: 'active', reason: null}]);

            // Non-UTC Codex wake-receipt verification against real /bin/ps (no readProcessStart mock).
            const
                home       = path.join(tempRoot, 'codex-home'),
                stateDir   = path.join(tempRoot, 'wake-state'),
                manifest   = path.join(tempRoot, 'routes.json'),
                modulePath = path.join(repoRoot, 'ai/daemons/wake/codexWakeHook.mjs'),
                threadId   = '11111111-2222-4333-8444-555555555555',
                runtimePid = process.ppid,
                readLstart = tz => execFileSync('/bin/ps', ['-p', String(runtimePid), '-o', 'lstart='], {
                    encoding: 'utf8', timeout: 1000, env: {LC_ALL: 'C', TZ: tz}
                }).trim(),
                utcStart    = readLstart('UTC'),
                berlinStart = readLstart('Europe/Berlin');

            expect(berlinStart).not.toBe(utcStart);
            fs.mkdirSync(home, {recursive: true, mode: 0o700});
            fs.mkdirSync(stateDir, {recursive: true, mode: 0o700});
            fs.writeFileSync(manifest, '{}', {mode: 0o600});

            const materialized = await materializeCodexWakeAdmission({
                home, workspaceRoot: repoRoot, nodePath: process.execPath, modulePath,
                manifestPath: manifest, stateDir, agentId: legacySeat.id
            });
            await writePrimaryWakePresence(
                {session_id: threadId, turn_id: 'turn-1', hook_event_name: 'UserPromptSubmit'},
                {home, stateDir, agentId: legacySeat.id}
            );

            const
                markerPath = path.join(stateDir, 'codex-hook-presence', `${threadId}.json`),
                marker     = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
            expect(marker.ancestors).toContainEqual({pid: runtimePid, startedAt: utcStart});

            const verify = () => verifyCodexWakeAdmission({
                home, workspaceRoot: repoRoot, binary: process.execPath, threadId, stateDir,
                agentId      : legacySeat.id, nodePath: process.execPath, modulePath, manifestPath: manifest, runtimePid,
                readInventory: async () => ({data: [{cwd: repoRoot, errors: [], hooks: [{
                    sourcePath : materialized.sourcePath,
                    eventName  : 'userPromptSubmit',
                    command    : materialized.command,
                    enabled    : true,
                    trustStatus: 'trusted',
                    currentHash: 'sha256:premigration-smoke'
                }]}]})
            });

            expect(await verify()).toEqual({verified: true, hookHash: 'sha256:premigration-smoke'});

            // Falsifier: UTC-vs-local (Europe/Berlin) process start mismatch fails closed.
            marker.ancestors.find(item => item.pid === runtimePid).startedAt = berlinStart;
            fs.writeFileSync(markerPath, JSON.stringify(marker));
            expect(await verify()).toEqual({verified: false, reason: 'codex-hook-awaiting-presence'})
        } finally {
            if (issuer.httpServer) await new Promise(resolve => issuer.httpServer.close(resolve));
            fs.rmSync(tempRoot, {recursive: true, force: true})
        }
    });

    test('the family relay distinguishes an HTTP credential denial from a plane outage', async () => {
        const seatId = 'seat-one', incarnation = 'inc-active-1', target = {planeId: 'fleet-plane', dataRoot: '/served/fleet-plane'};
        const query  = {seatId, incarnation, target};
        const params = {
            seatId, target, selection: {incarnation, admissionRevision: 1, membershipRevision: 2},
            retryToken: 'attempt-1', family: 'gpt', newFamily: false, model: 'gpt-6', unattestedReason: null
        };
        const acts = [
            {kind: 'confirm', method: 'confirmSeatFamily', payload: params},
            {kind: 'correct', method: 'correctSeatFamily',
                payload: {...params, targetAdmissionId: 'admission-1', reason: 'Correct the recorded family'}}
        ];

        for (const [status, code] of [[401, 'fleet-credential-refused'], [403, 'fleet-credential-refused'], [503, 'family-detail-unavailable']]) {
            const client = createPlaneFleetClient({
                baseUrl   : BASE,
                credential: CREDENTIAL,
                fetchImpl : async () => ({status, json: async () => ({error: 'remote detail must stay private'})})
            });
            expect(await client.readSeatFamilyDetail(query), `Detail HTTP ${status}`).toMatchObject({
                state: 'unavailable', code, selection: null, classification: null, canConfirm: false
            });
            for (const {kind, method, payload} of acts) {
                const answer = await relayManualFamilyAct(kind, payload, () => incarnation, request => client[method](request));
                expect(answer, `${method} HTTP ${status}`).toEqual({
                    code  : status === 503 ? 'manual-family-publication-unavailable' : 'fleet-credential-refused',
                    status: status === 503 ? 'unavailable' : 'refused',
                    kind, seatId, digest: null, operationId: null, receipt: null
                });
            }
        }

        const broken = createPlaneFleetClient({
            baseUrl  : BASE, credential: CREDENTIAL,
            fetchImpl: async () => { throw new Error('Untrusted transport text including 403'); }
        });
        expect(await broken.readSeatFamilyDetail(query)).toMatchObject({code: 'family-detail-unavailable'});
        expect(await broken.confirmSeatFamily(params)).toMatchObject({
            status: 'unavailable', code: 'manual-family-publication-unavailable'
        });

        const empty = createPlaneFleetClient({
            baseUrl: BASE, credential: '', fetchImpl: async () => { throw new Error('must not send'); }
        });
        expect(await empty.confirmSeatFamily()).toMatchObject({
            status: 'refused', code: 'fleet-credential-unavailable', seatId: null
        });
    });

    test('a possession-only Fleet credential cannot confirm or correct a family', async () => {
        const denied = plane({ownerResolution: {state: 'unregistered', reason: 'verified fixture without operator authority'}});
        const client = createPlaneFleetClient({baseUrl: BASE, credential: CREDENTIAL, fetchImpl: denied.fetchImpl});
        const params = {
            seatId    : 'seat-one', target: {planeId: 'fleet-plane', dataRoot: '/served/fleet-plane'},
            selection : {incarnation: 'inc-active-1', admissionRevision: 0, membershipRevision: 1},
            retryToken: 'attempt-1', family: 'gpt', newFamily: false, model: 'gpt-6', unattestedReason: null
        };

        expect(await client.confirmSeatFamily(params)).toMatchObject({
            status: 'refused', code: 'fleet-credential-refused', operationId: null
        });
        expect(await client.correctSeatFamily({...params, targetAdmissionId: 'admission-1', reason: 'Correct the recorded family'}))
            .toMatchObject({status: 'refused', code: 'fleet-credential-refused', operationId: null});
        expect(denied.exchanges.map(({request}) => request.method)).toEqual(['confirmSeatFamily', 'correctSeatFamily']);
    });

    test('non-success HTTP status codes (401/403/4xx/5xx/ok:false) refuse or report unavailable even when response bodies spoof an ok wire envelope', async () => {
        const spoofedOkEnvelope = (request, result) => ({
            ok      : true,
            protocol: {capabilities: request.protocol?.capabilities ?? [], version: request.protocol?.versions?.[0] ?? 1},
            result,
            state   : 'ok'
        });

        for (const status of [401, 403]) {
            const client = createPlaneFleetClient({
                baseUrl   : BASE,
                credential: CREDENTIAL,
                fetchImpl : async (_url, init) => {
                    const req = JSON.parse(init.body);
                    return {
                        ok  : false,
                        status,
                        json: async () => spoofedOkEnvelope(req, {id: 'seat-one', harnessType: 'codex'})
                    };
                }
            });
            expect(await client.defineAgent(DEFINITION)).toEqual({
                reason: expect.stringContaining('unauthorized'),
                status: 'rejected'
            });
        }

        for (const status of [500, 502, 503]) {
            const spoofed5xxClient = createPlaneFleetClient({
                baseUrl   : BASE,
                credential: CREDENTIAL,
                fetchImpl : async (_url, init) => {
                    const req = JSON.parse(init.body);
                    return {
                        ok  : false,
                        status,
                        json: async () => spoofedOkEnvelope(req, {id: 'seat-one', harnessType: 'codex'})
                    };
                }
            });
            expect(await spoofed5xxClient.defineAgent(DEFINITION)).toEqual({
                reason: 'the plane did not answer at http://127.0.0.1:3102/fleet',
                status: 'unavailable'
            });
        }

        const html502Client = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async () => ({
                ok    : false,
                status: 502,
                json  : async () => { throw new SyntaxError('Unexpected token <'); }
            })
        });
        expect(await html502Client.defineAgent(DEFINITION)).toEqual({
            reason: 'the plane did not answer at http://127.0.0.1:3102/fleet',
            status: 'unavailable'
        });

        const spoofed404Client = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async (_url, init) => {
                const req = JSON.parse(init.body);
                return {
                    ok    : false,
                    status: 404,
                    json  : async () => spoofedOkEnvelope(req, {id: 'seat-one', harnessType: 'codex'})
                };
            }
        });
        expect(await spoofed404Client.defineAgent(DEFINITION)).toEqual({
            reason: expect.stringContaining('HTTP 404'),
            status: 'rejected'
        });
    });

    test('probe() reads GET <base>/fleet/probe with armed bearer, sanitizes identity/fleetDataDir, and fails closed without leaking credentials (#2156)', async () => {
        const seen           = [];
        const admittedClient = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async (url, init) => {
                seen.push({url, method: init.method, authorization: init.headers.Authorization, hasSignal: Boolean(init.signal)});
                return {
                    ok    : true,
                    status: 200,
                    json  : async () => ({
                        ok    : true,
                        result: {
                            identity: {
                                authProvider   : 'github',
                                providerBaseUrl: 'https://api.github.com',
                                ownerPrincipal : 'owner:conn-1:1001',
                                unexpectedExtra: 'strip-me'
                            },
                            fleetDataDir: '/app/.neo-ai-data/fleet',
                            pid         : 99,
                            startedAt   : '2026-12-06T20:00:00.000Z'
                        }
                    })
                }
            }
        });

        expect(await admittedClient.probe()).toEqual({
            ok      : true,
            identity: {
                authProvider   : 'github',
                providerBaseUrl: 'https://api.github.com',
                ownerPrincipal : 'owner:conn-1:1001'
            },
            fleetDataDir: '/app/.neo-ai-data/fleet'
        });
        expect(seen).toEqual([{
            url          : 'http://127.0.0.1:3102/fleet/probe',
            method       : 'GET',
            authorization: `Bearer ${CREDENTIAL}`,
            hasSignal    : true
        }]);

        const unresolvedClient = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async () => ({
                ok    : true,
                status: 200,
                json  : async () => ({
                    ok    : true,
                    result: {
                        identity: {
                            authProvider   : 'github',
                            providerBaseUrl: 'https://api.github.com',
                            ownerResolution: {state: 'uninitialized', reason: 'register-forge not run'}
                        },
                        fleetDataDir: '/app/.neo-ai-data/fleet'
                    }
                })
            })
        });

        expect(await unresolvedClient.probe()).toEqual({
            ok      : true,
            identity: {
                authProvider   : 'github',
                providerBaseUrl: 'https://api.github.com',
                ownerResolution: {state: 'uninitialized', reason: 'register-forge not run'}
            },
            fleetDataDir: '/app/.neo-ai-data/fleet'
        });

        let   calledWhenEmpty = false;
        const unarmed         = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: '',
            fetchImpl : async () => { calledWhenEmpty = true; return {ok: true, status: 200, json: async () => ({})} }
        });
        expect(await unarmed.probe()).toEqual({ok: false, reason: 'fleet-credential-unavailable'});
        expect(calledWhenEmpty).toBe(false);

        const leaking = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async () => ({
                ok    : true,
                status: 200,
                json  : async () => ({
                    ok    : true,
                    result: {
                        identity: {
                            authProvider   : 'github',
                            ownerResolution: {state: 'refused', reason: `echoed ${CREDENTIAL}`}
                        }
                    }
                })
            })
        });
        expect(await leaking.probe()).toEqual({ok: false, reason: 'fleet: secret-bearing probe response rejected'});

        const unauthorized = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async () => ({ok: false, status: 401, json: async () => ({ok: false, error: CREDENTIAL})})
        });
        const unauthAnswer = await unauthorized.probe();
        expect(unauthAnswer).toEqual({ok: false, reason: 'fleet: unauthorized'});
        expect(JSON.stringify(unauthAnswer)).not.toContain(CREDENTIAL);

        const unreachable = createPlaneFleetClient({
            baseUrl   : BASE,
            credential: CREDENTIAL,
            fetchImpl : async () => { throw new TypeError('fetch failed') }
        });
        expect(await unreachable.probe()).toEqual({ok: false, reason: expect.stringContaining('did not answer')});
    });
});
