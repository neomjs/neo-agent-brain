import {Client}                        from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
    normalizeAgentIdentity,
    normalizeExpectedPlaneTarget,
    normalizeSecureMcpEndpoint,
    readMcpToolResultPayload
} from './mcpWireParsing.mjs';

/**
 * @module ai/services/fleet/planeMailboxClient
 * @summary The containerized-plane MCP client the Fleet server binds its mailbox, compose, and
 * catch-up seams to — the post-hard-cut split-brain fix, riding the OFFICIAL MCP SDK client and
 * Streamable-HTTP transport rather than a hand-rolled protocol state machine: the SDK owns request
 * ids (unique across in-flight calls), response correlation, protocol negotiation, and the
 * initialized handshake, so concurrent consumers (the catch-up source issues two tool calls via
 * `Promise.allSettled`) correlate safely by construction.
 *
 * **Endpoint boundary before any request.** Construction validates through the shared
 * `normalizeSecureMcpEndpoint` policy (http/https only, no URL-embedded credentials, TLS required
 * off-loopback) — the same single definition the tenant connect flow enforces. A rejected endpoint
 * never emits a request.
 *
 * **One living session, proven every time it is (re)established.** `init({expectedIdentity})`
 * connects and proves the bearer's plane-side subject via `list_permissions` ("returns the
 * canonical identity it actually used"). The Fleet server is single-viewer by design (viewer
 * resolved at boot, stamped per request), so plane mode is only honest when that subject IS the
 * boot viewer — any other subject refuses fail-closed. The SAME proof gates every recovery: a
 * transport-level failure mid-call triggers exactly one reconnect, which must re-prove the SAME
 * identity before the original call is replayed; a changed or unprovable identity throws WITHOUT
 * replaying (a session replacement is a new trust decision, not a retry detail).
 *
 * **Error shape mirrors the in-process services.** The wire modules and adapters map a THROWN read
 * into their honest degraded/denied snapshots — so `callTool` throws on failure exactly like the
 * singletons do. Transport failures throw with bounded diagnostics; a tool-level `isError` result
 * throws the tool's own text — that text is OUR plane's service message (e.g. the admission denial
 * the mirror adapter classifies by contract), not arbitrary remote prose. Request timeout is the
 * SDK protocol default (60s), which matches the measured local plane under embed/WAL load
 * (initialize ~17s, list_messages ~25s observed 2026-08-02) while still bounding every call —
 * an unbounded hang is the sender-eating failure mode the wake fabric taught the same night.
 *
 * **A successor bearer is proven before it serves.** `rotate({credential})` proves a candidate for
 * the same viewer and only then makes it the bearer every new session presents; the replaced session
 * retires once the calls riding it settle. A refusal leaves the current binding serving.
 *
 * Zero config reads: `baseUrl` + `credential` are injected by the boot entry, which resolves the
 * `AiConfig.fleet.planeBase` / `planeBearer` leaves at its use site per the AiConfig SSOT
 * discipline.
 *
 * @see ai/services/fleet/devFleetServer.mjs — the consuming entry (binding decision + fallback)
 * @see ai/services/fleet/mcpWireParsing.mjs — the shared wire-parsing + endpoint-boundary authority
 * @see test/playwright/integration/fixtures/mcpClient.mjs — the SDK client/transport precedent
 */

/**
 * @summary Create one plane mailbox client. Construction validates the endpoint and is otherwise
 * passive — no request leaves before `init()`.
 * @param {Object} options
 * @param {String} options.baseUrl Full MCP resource URL (`<planeBase>/mc/mcp`), derived by the
 *     entry per the connected-tenant resource contract.
 * @param {String} [options.credential] Plane bearer; empty omits the Authorization header
 *     (tokenless planes decide admission themselves, fail-closed).
 * @param {Function} [options.fetchImpl] Injection seam for tests — forwarded to the SDK transport's
 *     custom-fetch option; defaults to global `fetch`.
 * @param {Function} [options.createSession] Full session-factory override for tests:
 *     `bearer => {client, transport}` with SDK-compatible shapes. Defaults to the real SDK pair.
 * @param {String[]} [options.allowPlainHttpHosts=[]] Deployment-declared confidential internal
 *     hostnames forwarded to the shared endpoint policy (compose-internal service DNS); empty
 *     keeps the strict loopback-or-TLS rule unchanged.
 * @returns {Object} `{init, rotate, callTool, listMessages, addMessage, close}`
 * @throws {Error} When the endpoint fails the shared secure-endpoint policy.
 */
/**
 * The typed binding-class blocker code this client stamps on refusals it KNOWS are viewer-binding
 * failures — the identity-oracle refusals in `connectProven` (no canonical identity / identity
 * mismatch), the one class whose leak would re-attribute the whole surface. Transport failures,
 * timeouts, and 5xx stay UNSTAMPED: they are ambiguous, and an ambiguous stamp would misclassify
 * exactly the way the mirror adapter's bare-`Unauthorized` warning names. Consumers (the presence
 * adapter's `reasonCode` passthrough) bind to this string BY CONTRACT and guard with their own
 * closed set — never by message-matching.
 * @type {String}
 */
export const VIEWER_BINDING_UNAVAILABLE = 'viewer-binding-unavailable'

/** Refusal when the authenticated session cannot prove its independently bound plane and root. */
export const PLANE_BINDING_UNAVAILABLE = 'plane-binding-unavailable'

/** Refusal code when the connected plane cannot prove it supports a requested observer scope. */
export const MAILBOX_OBSERVER_UNAVAILABLE = 'MAILBOX_OBSERVER_UNAVAILABLE'

const MAX_OBSERVER_TOOL_PAGES = 16;

export function createPlaneMailboxClient({baseUrl, credential = '', fetchImpl = null, createSession = null, allowPlainHttpHosts = []}) {
    const endpoint = normalizeSecureMcpEndpoint(baseUrl, {allowPlainHttpHosts});

    if (!endpoint) {
        throw new Error(
            'planeMailboxClient refused the endpoint: http/https only, no URL-embedded ' +
            'credentials, and TLS is required for non-loopback hosts.'
        )
    }

    const buildSession = createSession || (presented => {
        const headers = presented ? {Authorization: `Bearer ${presented}`} : {};

        return {
            transport: new StreamableHTTPClientTransport(new URL(endpoint), {
                requestInit: {headers},
                ...(fetchImpl ? {fetch: fetchImpl} : {})
            }),
            client: new Client({name: 'neo-fleet-plane-mailbox', version: '1'}, {capabilities: {}})
        }
    });

    let session = null, // {client, transport, identity} once proven
        bearer       = credential, // what every new session presents; a proven rotation replaces it
        expected     = null,
        expectedTarget = null,
        establishing = null, // the single-flight proof attempt every concurrent acquirer shares
        closing      = null, // the shared terminal close barrier every closer awaits
        generation   = 0,    // bumped when a rotation stores its successor
        rotation     = null; // the tail of the one-at-a-time rotation chain

    /**
     * Every teardown in flight, OBSERVABLE to the close barrier: a failing caller's candidate-local
     * teardown runs outside the barrier's own awaits, and an unobservable one would let `close()`
     * resolve — and a signal handler exit — while a stale-session DELETE is still pending.
     * @type {Set<Promise>}
     */
    const pendingTeardowns = new Set();

    /**
     * @summary Tear one session down, awaited and tolerant: the plane-side session DELETE
     * (`terminateSession`) then the transport close, each best-effort so a refusal exit can never
     * leak a half-open session or mask the refusal itself. Enrolled in {@link pendingTeardowns} so
     * the close barrier drains EVERY in-flight teardown before it resolves, whoever started it.
     * @param {Object|null} candidate `{client, transport}`
     * @returns {Promise<void>}
     * @private
     */
    function teardown(candidate) {
        if (!candidate) return Promise.resolve();

        const work = (async () => {
            try { await candidate.transport?.terminateSession?.() } catch { /* reaped or unreachable */ }
            try { await candidate.client?.close?.() }               catch { /* already closed */ }
        })().finally(() => pendingTeardowns.delete(work));

        pendingTeardowns.add(work);

        return work
    }

    /**
     * @summary Tear down a session a rotation replaced, once the calls riding it have settled: a
     * teardown under a call would fail that call as ambiguous. Enrolled in {@link pendingTeardowns},
     * so the close barrier drains it too.
     * @param {Object} replaced The session the rotation replaced
     * @private
     */
    function retire(replaced) {
        const work = (async () => {
            while (replaced.calls?.size) {
                await Promise.allSettled([...replaced.calls])
            }

            await teardown(replaced)
        })().finally(() => pendingTeardowns.delete(work));

        pendingTeardowns.add(work)
    }

    /**
     * @summary Classifies positively identified HTTP authentication vs access-policy refusals from
     * the plane's streamable-HTTP ingress so a rejected bearer (`401` / `UnauthorizedError`) never
     * masquerades as a downed plane and an ingress/policy `403` never prescribes replacing a PAT.
     * @param {*} error
     * @returns {{cause: String, reason: String}|null}
     * @private
     */
    function classifyPlaneRefusal(error) {
        if (error?.code === 401
            || error?.name === 'UnauthorizedError'
            || /\bHTTP 401\b/.test(error?.message ?? '')) {
            return {cause: 'credential-refused', reason: 'credential refused'}
        }

        if (error?.code === 403 || /\bHTTP 403\b/.test(error?.message ?? '')) {
            return {cause: 'access-refused', reason: 'access refused (HTTP 403)'}
        }

        return null
    }

    /**
     * @summary PROVE one candidate without storing it: SDK connect (initialize handshake included),
     * then the `list_permissions` identity oracle against the held expectation. Any failure tears the
     * candidate down and reports a bounded refusal (`cause: 'credential-refused'` on HTTP 401 /
     * `UnauthorizedError`, `cause: 'access-refused'` on HTTP 403, `cause: 'unreachable'` on transport
     * failure); a subject other than the expected one is named as `resolvedIdentity`.
     * @param {String} presented The bearer the candidate presents
     * @returns {Promise<Object>} `{ok: true, identity, candidate}` or a bounded `{ok: false, cause?, reason}`.
     * @private
     */
    async function proveCandidate(presented) {
        const candidate = buildSession(presented), target = expectedTarget, wantedIdentity = expected;

        try {
            await candidate.client.connect(candidate.transport)
        } catch (error) {
            await teardown(candidate);

            const refusal = classifyPlaneRefusal(error);

            return refusal
                ? {ok: false, ...refusal}
                : {ok: false, cause: 'unreachable', reason: `plane unreachable (${error?.name ?? 'connect failure'})`}
        }

        let result;

        try {
            result = await candidate.client.callTool({name: 'list_permissions', arguments: {}})
        } catch (error) {
            await teardown(candidate);

            const refusal = classifyPlaneRefusal(error);

            return refusal
                ? {ok: false, ...refusal}
                : {ok: false, cause: 'unreachable', reason: `plane identity probe unreachable (${error?.name ?? 'call failure'})`}
        }

        const identity = normalizeAgentIdentity(readMcpToolResultPayload(result)?.identity);

        if (!identity) {
            await teardown(candidate);

            return {ok: false, reason: 'plane identity probe returned no canonical identity', blockerCode: VIEWER_BINDING_UNAVAILABLE}
        }

        if (identity !== expected) {
            // The one refusal that protects every admission decision downstream: a bearer resolving
            // to a different subject would silently re-attribute the whole surface.
            await teardown(candidate);

            return {ok: false, reason: 'plane identity mismatch', blockerCode: VIEWER_BINDING_UNAVAILABLE, resolvedIdentity: identity}
        }

        if (target) {
            let plane;
            try {
                plane = readMcpToolResultPayload(await candidate.client.callTool({name: 'healthcheck', arguments: {scope: 'plane'}}))?.plane;
            } catch (error) {
                await teardown(candidate);

                const refusal = classifyPlaneRefusal(error);

                return refusal
                    ? {ok: false, ...refusal, blockerCode: PLANE_BINDING_UNAVAILABLE}
                    : {ok: false, cause: 'unreachable', reason: 'plane target probe unreachable', blockerCode: PLANE_BINDING_UNAVAILABLE};
            }
            if (!plane || plane.id !== target.planeId || plane.dataRoot !== target.dataRoot) {
                await teardown(candidate);
                return {ok: false, reason: 'plane target mismatch or unavailable', blockerCode: PLANE_BINDING_UNAVAILABLE};
            }
        }
        // Target proof awaits another response. Close or a replacement expectation wins that interval.
        if (expected !== wantedIdentity || expectedTarget !== target) {
            await teardown(candidate);
            return {ok: false, reason: 'client closed or rebound during proof'};
        }

        return {ok: true, identity, candidate}
    }

    /**
     * @summary Establish + PROVE one session with the current bearer and store it. A rotation that
     * stored its successor while this proof ran wins: the candidate is torn down and the successor
     * answers. A session is only ever stored proven.
     * @returns {Promise<Object>} Bounded `{ok, identity?, reason?}`.
     * @private
     */
    async function connectProven() {
        const started = generation,
              proof   = await proveCandidate(bearer);

        if (started !== generation) {
            proof.ok && await teardown(proof.candidate);

            return session ? {ok: true, identity: session.identity} : {ok: false, reason: 'plane bearer rotated during the proof'}
        }

        if (!proof.ok) return proof;

        session = {...proof.candidate, identity: proof.identity};

        return {ok: true, identity: proof.identity}
    }

    /**
     * @summary Prove `next` for the held expectation and make it the bearer every session presents.
     * The successor serves the next call and the replaced session retires; any refusal, or a close
     * that lands first, leaves the current binding as it was.
     * @param {String} next The successor bearer
     * @returns {Promise<Object>} `{ok: true, identity}` or a bounded `{ok: false, reason}`.
     * @private
     */
    async function rotateOnce(next) {
        if (!expected) return {ok: false, reason: closing ? 'client closed' : 'client not initialized'};

        const proof = await proveCandidate(next);

        if (!expected || closing) {
            proof.ok && await teardown(proof.candidate);

            return {ok: false, reason: 'client closed'}
        }

        if (!proof.ok) return proof;

        const replaced = session;

        bearer  = next;
        session = {...proof.candidate, identity: proof.identity};
        generation++;

        replaced && retire(replaced);

        return {ok: true, identity: proof.identity}
    }

    /**
     * @summary SINGLE-FLIGHT, GENERATION-SAFE proven-session acquisition: every concurrent acquirer
     * (recovering callers, lazy re-establishment, init) shares ONE `connectProven` attempt — and an
     * acquirer arriving while a proven session ALREADY exists rides it instead of starting a later
     * proof. The two guards together kill both windows of the overwrite/orphan race: overlapping
     * acquisitions share the latch, and post-completion acquisitions see the stored session — no
     * generation-3 proof can ever overwrite and orphan generation 2. A closed client (no held
     * expectation) refuses instead of reacquiring.
     * @returns {Promise<Object>} Bounded `{ok, identity?, reason?}`.
     * @private
     */
    function acquireProven() {
        if (!expected) return Promise.resolve({ok: false, reason: 'client closed'});
        if (session)   return Promise.resolve({ok: true, identity: session.identity});

        establishing ||= connectProven().finally(() => { establishing = null });

        return establishing
    }

    /**
     * @summary Positively identified session-invalid failure — the SDK's proven 404 class (the
     * streamable-HTTP server answers 404 for a stale/unknown `mcp-session-id`). ONLY this class is
     * replay-eligible: a timeout, network error, or 5xx is AMBIGUOUS — the server may have already
     * committed the call — and an ambiguous mutating replay double-sends (MC assigns a fresh
     * message id per `add_message` invocation, so a replay is a second durable message, never a
     * dedupe).
     * @param {*} error
     * @returns {Boolean}
     * @private
     */
    /**
     * @summary Build the session-lost throw, carrying the readmission's typed blocker code
     * verbatim when the refusal site stamped one — the refusal site already classified; the
     * throw only CARRIES the type, never derives it.
     * @param {String} name
     * @param {Object} readmission
     * @returns {Error}
     * @private
     */
    function sessionLostError(name, readmission) {
        const failure = new Error(`plane ${name} failed: session lost and ${readmission.reason}`);

        if (readmission.blockerCode) {
            failure.planeBlockerCode = readmission.blockerCode
        }

        return failure
    }

    function isSessionInvalid(error) {
        return error?.code === 404 || /\bHTTP 404\b/.test(error?.message ?? '')
    }

    /**
     * @summary Map one SDK CallToolResult into the in-process contract: tool errors throw their own
     * text, malformed payloads throw bounded, valid payloads return parsed.
     * @param {String} name
     * @param {Object} result
     * @returns {Object}
     * @private
     */
    function mapToolResult(name, result) {
        if (result?.isError) {
            const text = result.content?.find?.(item => item?.type === 'text')?.text;

            throw new Error(typeof text === 'string' && text ? text : `plane ${name} failed: tool error`)
        }

        const payload = readMcpToolResultPayload(result);

        if (payload === null) {
            throw new Error(`plane ${name} failed: malformed tool payload`)
        }

        return payload
    }

    /**
     * @summary Proves observer support from this exact session's advertised schema before dispatch.
     * @param {Object} candidate Proven MCP session.
     * @param {String} name Mailbox tool.
     * @param {Object} request Requested observer scope and optional sharing policy.
     * @returns {Promise<Boolean>}
     * @private
     */
    async function supportsObserver(candidate, name, request) {
        if (!candidate.observerToolsPromise) {
            candidate.observerToolsPromise = (async () => {
                const tools = [], cursors = new Set();
                let cursor;

                for (let page = 0; page < MAX_OBSERVER_TOOL_PAGES; page++) {
                    const result = await candidate.client.listTools(cursor ? {cursor} : {});

                    if (!Array.isArray(result?.tools)) return null;

                    tools.push(...result.tools);

                    if (result.nextCursor === undefined) return tools;
                    if (typeof result.nextCursor !== 'string' || !result.nextCursor || cursors.has(result.nextCursor)) return null;

                    cursors.add(result.nextCursor);
                    cursor = result.nextCursor
                }

                return null
            })().catch(error => {
                candidate.observerToolsPromise = null;
                throw error
            })
        }

        const tools = await candidate.observerToolsPromise;

        if (!tools) return false;

        const matches = tools.filter(tool => tool?.name === name);

        if (matches.length !== 1) return false;

        const schema = matches[0]?.inputSchema,
            observer = schema?.type === 'object' && schema.properties?.observer;

        const scope = request.scope,
            sharing = request.memorySharing;

        if (observer?.type !== 'object'
            || !Array.isArray(observer.properties?.scope?.enum)
            || !observer.properties.scope.enum.includes(scope)) return false;

        return sharing === undefined || (Array.isArray(observer.properties?.memorySharing?.enum)
            && observer.properties.memorySharing.enum.includes(sharing))
    }

    /**
     * @summary Creates a typed refusal without sending an observer-bearing content call.
     * @param {String} name Requested tool.
     * @param {String} scope Requested scope, or `invalid` when absent.
     * @returns {Error} A bounded error carrying `MAILBOX_OBSERVER_UNAVAILABLE`.
     */
    function observerUnavailable(name, scope) {
        const error = new Error(`plane ${name} refused: observer scope '${scope}' is not advertised by this session`);

        error.code = MAILBOX_OBSERVER_UNAVAILABLE;

        return error
    }

    /**
     * @summary Checks a proven session's observer schema before sending an observer read.
     * @param {Object} candidate Proven MCP session.
     * @param {String} name Tool name.
     * @param {Object} args Tool arguments.
     * @returns {Promise<Object>} SDK CallToolResult.
     * @throws {Error} Typed observer refusal or SDK transport/tool error.
     */
    async function callProvenSession(candidate, name, args) {
        // Tracked on the session before its first await, observer discovery included, so a rotation
        // retires it only after the whole operation settles
        const call = (async () => {
            if ((name === 'list_messages' || name === 'get_message') && args?.observer !== undefined) {
                const scope = args.observer?.scope;

                if (typeof scope !== 'string' || !await supportsObserver(candidate, name, args.observer)) {
                    throw observerUnavailable(name, typeof scope === 'string' ? scope : 'invalid')
                }
            }

            return candidate.client.callTool({name, arguments: args})
        })();

        (candidate.calls ??= new Set()).add(call);

        try {
            return await call
        } finally {
            candidate.calls.delete(call)
        }
    }

    return {
        /**
         * @summary Connect + prove the single-viewer invariant. REQUIRED before any tool call.
         * @param {Object} options
         * @param {String} options.expectedIdentity Boot-resolved viewer the bearer's plane-side
         *     subject must equal (canonical `@login` form).
         * @param {Object} [options.expectedTarget] Independent {planeId,dataRoot}, proven on every session and rotation.
         * @returns {Promise<Object>} Bounded `{ok, identity?, reason?}`.
         */
        async init({expectedIdentity, expectedTarget: requestedTarget}) {
            const next = normalizeAgentIdentity(expectedIdentity);

            if (!next) {
                return {ok: false, reason: 'plane init requires a canonical expectedIdentity'}
            }
            const target = requestedTarget === undefined ? null : normalizeExpectedPlaneTarget(requestedTarget);
            if (requestedTarget !== undefined && !target) {
                return {ok: false, reason: 'plane init requires a complete expected target', blockerCode: PLANE_BINDING_UNAVAILABLE};
            }

            // Terminal-close any prior life FIRST — close() clears the expectation, so the new one
            // is installed after it, never nulled by it. Re-arming opens a NEW close epoch: the
            // spent barrier is reset so a later close() tears THIS life down too.
            await this.close();

            closing  = null;
            expected = next;
            expectedTarget = target;

            return acquireProven()
        },

        /**
         * @summary Adopt a successor bearer once the plane proves it for the same viewer, with no
         * new `init`: every consumer keeps this client. Rotations run one at a time; a refusal
         * leaves the current binding serving.
         * @param {Object} options
         * @param {String} options.credential The successor bearer
         * @returns {Promise<Object>} `{ok: true, identity}`, or a bounded `{ok: false, reason}` that
         *     names another account's subject as `resolvedIdentity`.
         */
        rotate({credential: next}) {
            const run = () => rotateOnce(next);

            rotation = (rotation || Promise.resolve()).then(run, run);

            return rotation
        },

        /**
         * @summary Call one plane tool and return its parsed JSON payload. Throws bounded diagnostics
         * on both the initial dispatch and the single permitted post-404 replay so adapters'
         * degraded/denied mapping applies unchanged.
         *
         * Recovery contract, three rules with teeth:
         * 1. **Replay only the proven session-invalid class** (the SDK's 404 on a stale
         *    `mcp-session-id`), at most once per invocation. HTTP 401 (`credential refused`) and
         *    HTTP 403 (`access refused (HTTP 403)`) throw their bounded refusal without replay on
         *    both the initial dispatch and the post-reconnect replay. A timeout, network error, or
         *    5xx is AMBIGUOUS — the server may have committed the call — so it throws instead of
         *    replaying: for `add_message` a replay would be a SECOND durable message, and the
         *    honest answer for reads is the adapters' degraded state, not a maybe-doubled read.
         * 2. **Acquisition is single-flight** ({@link acquireProven}): concurrent recovering
         *    callers share one re-proof; a lazy re-establishment after an earlier failed recovery
         *    rides the same gate, so the client never bricks and never races handshakes.
         * 3. **Clearing is candidate-local**: a failing caller only clears/tears the session IT
         *    rode, and only while that session is still current — a caller failing on an
         *    already-replaced session must not destroy its successor.
         * @param {String} name Registered MC tool name (e.g. `list_messages`).
         * @param {Object} [args]
         * @returns {Promise<Object>}
         */
        async callTool(name, args = {}) {
            if (!expected) throw new Error(`plane ${name} failed: client not initialized`);

            let recovered = false;

            if (!session) {
                const readmission = await acquireProven();

                if (!readmission.ok) {
                    throw sessionLostError(name, readmission)
                }

                recovered = true
            }

            const mine = session;

            let result;

            try {
                result = await callProvenSession(mine, name, args)
            } catch (error) {
                if (error?.code === MAILBOX_OBSERVER_UNAVAILABLE) throw error;

                // Candidate-local clear: only the still-current failed session is cleared and torn
                // down; when a concurrent caller already replaced it, the successor stays untouched
                // (the replacer's own failure path tore the shared predecessor exactly once).
                if (session === mine) {
                    session = null;
                    await teardown(mine)
                }

                const refusal = classifyPlaneRefusal(error);
                if (refusal) {
                    throw new Error(`plane ${name} failed: ${refusal.reason}`)
                }

                if (!isSessionInvalid(error)) {
                    throw new Error(`plane ${name} failed: ${error?.name ?? 'call failure'} (ambiguous — not replayed)`)
                }

                if (recovered) {
                    // This invocation already spent its one reconnect — a second failure on a
                    // freshly proven session is the plane failing NOW, not a stale-session artifact.
                    throw new Error(`plane ${name} failed: ${error?.name ?? 'call failure'} on a freshly established session`)
                }

                // Generation-safe: a concurrent caller may already have proven the replacement —
                // ride it. Only acquire when no current session exists (and acquireProven itself
                // re-checks, so a still-later arrival cannot start an overwriting proof either).
                let fresh = session;

                if (!fresh) {
                    const readmission = await acquireProven();

                    if (!readmission.ok) {
                        throw sessionLostError(name, readmission)
                    }

                    fresh = session
                }

                if (!fresh) {
                    // A terminal close raced the acquisition — closed beats replay.
                    throw new Error(`plane ${name} failed: client closed during recovery`)
                }

                try {
                    result = await callProvenSession(fresh, name, args)
                } catch (replayError) {
                    if (replayError?.code === MAILBOX_OBSERVER_UNAVAILABLE) throw replayError;

                    if (session === fresh) {
                        session = null;
                        await teardown(fresh)
                    }

                    const replayRefusal = classifyPlaneRefusal(replayError);
                    if (replayRefusal) {
                        throw new Error(`plane ${name} failed: ${replayRefusal.reason}`)
                    }

                    throw new Error(`plane ${name} failed: ${replayError?.name ?? 'call failure'} on a freshly established session`)
                }
            }

            return mapToolResult(name, result)
        },

        /**
         * @summary MailboxService-compatible `listMessages(args)`.
         * @param {Object} [args]
         * @returns {Promise<Object>}
         */
        listMessages(args = {}) {
            return this.callTool('list_messages', args)
        },

        /**
         * @summary MailboxService-compatible `addMessage(args)`.
         * @param {Object} [args]
         * @returns {Promise<Object>}
         */
        addMessage(args = {}) {
            return this.callTool('add_message', args)
        },

        /**
         * @summary MailboxService-compatible `getMessage(args)`.
         * @param {Object} args `{messageId}`
         * @returns {Promise<Object>}
         */
        getMessage(args) {
            return this.callTool('get_message', args)
        },

        /**
         * @summary MailboxService-compatible `markRead(args)`.
         * @param {Object} args `{messageId}`
         * @returns {Promise<Object>}
         */
        markRead(args) {
            return this.callTool('mark_read', args)
        },

        /**
         * @summary MailboxService-compatible `transitionTask(args)`.
         * @param {Object} args `{taskId, newState, expectedCurrentState}`
         * @returns {Promise<Object>}
         */
        transitionTask(args) {
            return this.callTool('transition_task', args)
        },

        /**
         * @summary The SHARED TERMINAL close barrier. Every closer — explicit close, concurrent
         * signal handlers, refusal exits — awaits the SAME promise, and that promise resolves only
         * after (1) any in-flight establishment is fenced (awaited; with the expectation already
         * cleared it lands on its own mismatch path and tears its candidate down — and a proof that
         * beat the clear is captured late and torn here), and (2) the held session's teardown
         * completed. Post-close reacquisition is refused at {@link acquireProven} (`client closed`),
         * and later calls answer "client not initialized". `init` opens a new epoch by resetting
         * the spent barrier after awaiting it.
         * @returns {Promise<void>}
         */
        close() {
            closing ||= (async () => {
                const held = session;

                session  = null;
                expected = null;
                expectedTarget = null;

                if (establishing) {
                    try { await establishing } catch { /* refusal paths tear their own candidate */ }
                }

                // A rotation proving its candidate sees the cleared expectation and tears it down
                if (rotation) {
                    try { await rotation } catch { /* rotateOnce settles every path itself */ }
                }

                // A proof that completed between the clear above and its own mismatch check may
                // have stored — capture and tear it so no candidate survives the barrier.
                const late = session;

                session = null;

                teardown(held);
                teardown(late);

                // Drain EVERY in-flight teardown — the barrier's own two above AND any
                // candidate-local teardown a concurrently failing caller started before or during
                // this close. A signal handler awaiting close() therefore never exits while a
                // stale-session DELETE is still pending.
                while (pendingTeardowns.size) {
                    await Promise.allSettled([...pendingTeardowns])
                }
            })();

            return closing
        }
    }
}
