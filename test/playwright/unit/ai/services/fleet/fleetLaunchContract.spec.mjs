import {setup} from '../../../../setup.mjs';

const appName = 'FleetLaunchContractTest';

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

import {test, expect}                                 from '@playwright/test';
import Neo                                            from 'neo.mjs/src/Neo.mjs';
import * as core                                      from 'neo.mjs/src/core/_export.mjs';
import {isLocalBearerToken, generateLocalBearerToken} from '../../../../../../ai/mcp/server/shared/helpers/localBearer.mjs';
import {
    MAX_FLEET_BEARER_FRAME_BYTES,
    parseFleetBearerFrame,
    probeExistingFleetServer,
    resolveFleetBearer,
    resolveFleetBearerFromLaunch,
    resolveFleetViewer
} from '../../../../../../ai/services/fleet/fleetLaunchContract.mjs';
import {startFleetBridgeServer}                       from '../../../../../../ai/services/fleet/fleetBridgeServer.mjs';

/**
 * @summary The Fleet launch contract's three trust decisions, witnessed through injected seams.
 *
 * The inversion under test: where the memory-core stdio boot treats a missing identity as
 * single-tenant fallthrough, the Fleet launch FAILS CLOSED — an unbound viewer cannot attribute
 * admission, so it must not serve. And an occupied port is only ever reused after the incumbent
 * proves "same token, same viewer" through its authenticated probe.
 */
test.describe('fleetLaunchContract — viewer binding, bearer intake, reuse-or-refuse', () => {
    const seededGraph = nodes => async () => ({
        ready  : async () => {},
        getNode: async ({id}) => nodes[id] ?? null
    });

    test('resolveFleetViewer binds a seeded identity to the canonical node', async () => {
        const viewer = await resolveFleetViewer({
            resolveIdentity: async () => ({githubLogin: 'tobiu', username: 'Tobias Uhlig', source: 'env-var'}),
            getGraphService: seededGraph({'@tobiu': {id: '@tobiu', type: 'AgentIdentity'}})
        });

        expect(viewer).toEqual({userId: 'tobiu', username: 'Tobias Uhlig', agentIdentityNodeId: '@tobiu', source: 'env-var'})
    });

    test('an unresolved identity refuses startup with the remediation, never single-tenant fallthrough', async () => {
        await expect(resolveFleetViewer({
            resolveIdentity: async () => ({githubLogin: null, username: null, source: 'unresolved'}),
            getGraphService: seededGraph({})
        })).rejects.toThrow(/no viewer identity resolved.*NEO_AGENT_IDENTITY/s)
    });

    test('a resolved handle with NO seeded AgentIdentity node refuses startup, naming the fix', async () => {
        await expect(resolveFleetViewer({
            resolveIdentity: async () => ({githubLogin: 'ghost', username: 'Ghost', source: 'env-var'}),
            getGraphService: seededGraph({'@other': {id: '@other', type: 'AgentIdentity'}})
        })).rejects.toThrow(/no seeded AgentIdentity node @ghost.*seedAgentIdentities/s)
    });

    test('a node of the WRONG type is not an identity binding', async () => {
        await expect(resolveFleetViewer({
            resolveIdentity: async () => ({githubLogin: 'tobiu', username: 'T', source: 'gh-cli'}),
            getGraphService: seededGraph({'@tobiu': {id: '@tobiu', type: 'Concept'}})
        })).rejects.toThrow(/no seeded AgentIdentity node/)
    });

    test('resolveFleetBearer: canonical supplied value wins verbatim; absence generates canonical', () => {
        const supplied = generateLocalBearerToken();

        expect(resolveFleetBearer({suppliedToken: supplied})).toBe(supplied);

        const generated = resolveFleetBearer({});
        expect(isLocalBearerToken(generated)).toBe(true);
        expect(generated).not.toBe(supplied)
    });

    test('a malformed supplied bearer REFUSES startup instead of silently regenerating — and never echoes the value', () => {
        for (const bad of ['short', `${generateLocalBearerToken()}=`, 'x'.repeat(43)]) {
            let caught = null;

            try {
                resolveFleetBearer({suppliedToken: bad})
            } catch (error) {
                caught = error
            }

            expect(caught, `bearer ${bad} must refuse`).not.toBeNull();
            expect(caught.message).toContain('NEO_FLEET_BEARER');
            expect(caught.message, 'refusals must not echo credential material').not.toContain(bad)
        }
    });

    test('parseFleetBearerFrame accepts compact JSON and JSONL frames with canonical bearers', () => {
        const token = generateLocalBearerToken();

        expect(parseFleetBearerFrame(JSON.stringify({bearer: token}))).toBe(token);
        expect(parseFleetBearerFrame(`${JSON.stringify({bearer: token})}\n`)).toBe(token);
        expect(parseFleetBearerFrame(`${JSON.stringify({bearer: token})}\r\n`)).toBe(token)
    });

    test('parseFleetBearerFrame refuses malformed, empty, non-object, missing/blank/non-string, non-canonical, and oversized frames without leaking secret bytes', () => {
        const secret    = generateLocalBearerToken(),
              sentinel  = `secret_sentinel_${secret}`,
              padded    = ` ${secret} `,
              oversized = JSON.stringify({bearer: secret, pad: 'a'.repeat(MAX_FLEET_BEARER_FRAME_BYTES)});

        const cases = [
            ['empty', '', /closed empty/],
            ['whitespace only', '   \n\t  ', /closed empty/],
            ['malformed JSON', `{"bearer":"${sentinel}"`, /not valid JSON/],
            ['trailing garbage', `{"bearer":"${secret}"}\n{"extra":"${sentinel}"}\n`, /not valid JSON/],
            ['null JSON', 'null', /must be a JSON object/],
            ['array JSON', JSON.stringify([sentinel]), /must be a JSON object/],
            ['string JSON', JSON.stringify(sentinel), /must be a JSON object/],
            ['number JSON', '42', /must be a JSON object/],
            ['missing bearer', '{}', /missing a non-empty string bearer/],
            ['null bearer', '{"bearer":null}', /missing a non-empty string bearer/],
            ['numeric bearer', '{"bearer":12345}', /missing a non-empty string bearer/],
            ['empty bearer', '{"bearer":""}', /missing a non-empty string bearer/],
            ['blank bearer', '{"bearer":"   "}', /missing a non-empty string bearer/],
            ['whitespace-padded canonical bearer', JSON.stringify({bearer: padded}), /not a canonical 32-byte/],
            ['non-canonical bearer', JSON.stringify({bearer: sentinel}), /not a canonical 32-byte/],
            ['oversized frame', oversized, /exceeded maximum frame size/]
        ];

        for (const [label, frame, pattern] of cases) {
            let caught = null;

            try {
                parseFleetBearerFrame(frame)
            } catch (error) {
                caught = error
            }

            expect(caught, `${label} must refuse`).not.toBeNull();
            expect(caught.message, `${label} static reason`).toMatch(pattern);
            expect(caught.message, `${label} must never echo secret`).not.toContain(secret);
            expect(caught.message, `${label} must never echo sentinel`).not.toContain(sentinel)
        }
    });

    test('resolveFleetBearerFromLaunch reads bearerFd when set, preserves env/ephemeral mode when null, and never mixes or falls back', async () => {
        const token = generateLocalBearerToken();

        // bearerFd === null preserves existing resolveFleetBearer behavior unchanged
        expect(await resolveFleetBearerFromLaunch({suppliedToken: token, bearerFd: null})).toBe(token);
        const generated = await resolveFleetBearerFromLaunch({suppliedToken: '', bearerFd: null});
        expect(isLocalBearerToken(generated)).toBe(true);

        // bearerFd >= 3 reads from injected readFd seam and accepts valid frame
        let   seenFd = null;
        const piped  = await resolveFleetBearerFromLaunch({
            suppliedToken: '',
            bearerFd     : 3,
            readFd       : async fd => {
                seenFd = fd;
                return `${JSON.stringify({bearer: token})}\n`
            }
        });
        expect(seenFd).toBe(3);
        expect(piped).toBe(token);

        // Simultaneous suppliedToken + bearerFd refuses before reading the fd and never leaks the token
        let readCalled = false;
        for (const envToken of [token, 'malformed_secret_candidate']) {
            let caught = null;

            try {
                await resolveFleetBearerFromLaunch({
                    suppliedToken: envToken,
                    bearerFd     : 3,
                    readFd       : async () => {
                        readCalled = true;
                        return `${JSON.stringify({bearer: token})}\n`
                    }
                })
            } catch (error) {
                caught = error
            }

            expect(caught).not.toBeNull();
            expect(caught.message).toMatch(/both fleet\.bearerFd.*and fleet\.bearer.*sole home/);
            expect(caught.message).not.toContain(envToken)
        }
        expect(readCalled).toBe(false);

        // Invalid fd (< 3 or non-integer) refuses without fallback
        for (const badFd of [0, 1, 2, -1, 1.5, '3']) {
            await expect(resolveFleetBearerFromLaunch({
                suppliedToken: '',
                bearerFd     : badFd,
                readFd       : async () => `${JSON.stringify({bearer: token})}\n`
            })).rejects.toThrow(/file descriptor >= 3/)
        }

        // Unreadable fd error never leaks underlying error details or secret bytes
        const leakedSentinel = `ebadf_secret_${token}`;
        let   readErr        = null;
        try {
            await resolveFleetBearerFromLaunch({
                suppliedToken: '',
                bearerFd     : 4,
                readFd       : async () => { throw new Error(`low-level failure: ${leakedSentinel}`) }
            })
        } catch (error) {
            readErr = error
        }
        expect(readErr).not.toBeNull();
        expect(readErr.message).toMatch(/could not be read/);
        expect(readErr.message).not.toContain(leakedSentinel);
        expect(readErr.message).not.toContain(token);

        // Oversized readFd error surfaces static size refusal without leaking secret bytes
        let oversizedErr = null;
        try {
            await resolveFleetBearerFromLaunch({
                suppliedToken: '',
                bearerFd     : 4,
                readFd       : async () => {
                    throw Object.assign(new Error(`too big: ${token}`), {code: 'FLEET_BEARER_PIPE_OVERSIZED'})
                }
            })
        } catch (error) {
            oversizedErr = error
        }
        expect(oversizedErr).not.toBeNull();
        expect(oversizedErr.message).toMatch(/exceeded maximum frame size/);
        expect(oversizedErr.message).not.toContain(token)
    });

    test('probe: a stubbed incumbent — wrong-token 401, wrong-viewer, non-JSON, unreachable all refuse with names', async () => {
        const base = {probeUrl: 'http://127.0.0.1:9/fleet/probe', bearerToken: generateLocalBearerToken(), agentIdentityNodeId: '@me'};

        const cases = [
            [{status: 401, ok: false},                                                        /rejected our bearer.*refusing silent reuse/s],
            [{status: 200, ok: true, json: async () => ({result: {agentIdentityNodeId: '@someone-else', pid: 7}})}, /wrong-viewer process/],
            [{status: 200, ok: true, json: async () => { throw new Error('nope') }},          /non-JSON body/],
            [{status: 503, ok: false},                                                        /HTTP 503/]
        ];

        for (const [response, pattern] of cases) {
            const outcome = await probeExistingFleetServer({...base, fetchImpl: async () => response});

            expect(outcome.reusable).toBe(false);
            expect(outcome.reason).toMatch(pattern)
        }

        const unreachable = await probeExistingFleetServer({...base, fetchImpl: async () => { throw new Error('ECONNREFUSED') }});

        expect(unreachable.reusable).toBe(false);
        expect(unreachable.reason).toContain('ECONNREFUSED')
    });

    test('probe against a REAL ingress: same token + same viewer reuses; a foreign token is refused by the live guard', async () => {
        const bearerToken = generateLocalBearerToken(),
              viewer      = {userId: 'probe-owner', username: 'Probe Owner', agentIdentityNodeId: '@probe-owner'};

        const server = await startFleetBridgeServer({
            port         : 0,
            bearerToken,
            viewerContext: viewer,
            runInContext : (context, fn) => fn(),
            dispatch     : async () => ({ok: true, result: null})
        });

        const probeUrl = `http://127.0.0.1:${server.address().port}/fleet/probe`;

        try {
            const same = await probeExistingFleetServer({probeUrl, bearerToken, agentIdentityNodeId: '@probe-owner'});

            expect(same.reusable).toBe(true);
            expect(same.viewer).toBe('@probe-owner');
            expect(same.pid).toBe(process.pid);

            const foreignToken = await probeExistingFleetServer({probeUrl, bearerToken: generateLocalBearerToken(), agentIdentityNodeId: '@probe-owner'});

            expect(foreignToken.reusable).toBe(false);
            expect(foreignToken.reason).toContain('rejected our bearer');

            const wrongViewer = await probeExistingFleetServer({probeUrl, bearerToken, agentIdentityNodeId: '@someone-else'});

            expect(wrongViewer.reusable).toBe(false);
            expect(wrongViewer.reason).toContain('wrong-viewer')
        } finally {
            await new Promise(resolve => server.close(resolve))
        }
    })
});
