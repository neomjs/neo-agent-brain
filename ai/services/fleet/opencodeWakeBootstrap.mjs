import {execFile}                                              from 'node:child_process';
import fs                                                      from 'node:fs';
import path                                                    from 'node:path';
import {AGENT_IDENTITY_ENV_VAR, isPlainObject, pickAmbientEnv} from './deriveHarnessLaunchSpec.mjs';
import {execBounded}                                           from './seatRuntimeRecord.mjs';

/**
 * @module ai/services/fleet/opencodeWakeBootstrap
 * @summary Supervisor-owned OpenCode `serve` wake-route bootstrap and teardown extracted from
 * `FleetLifecycleService`. Observes the child's listening banner, creates the top-level owner
 * session, invokes the generated wake-envelope hook under the minimal credential boundary, and
 * verifies the published 0600 envelope before marking the wake route ready.
 */

/**
 * @summary Clears any pending OpenCode wake-bootstrap timer on `record`.
 * @param {Object} record Tracked lifecycle record.
 */
export function clearBootstrapTimer(record) {
    clearTimeout(record.openCodeBootstrapTimer);
    record.openCodeBootstrapTimer = null
}

/**
 * @summary Stops the OpenCode bootstrap timer, removes its wake envelope, and degrades `record.wakeRoute`.
 * @param {Object}          record
 * @param {String|Function} reason
 * @param {Object}          [options={}]
 * @param {Boolean}         [options.appendCleanupFailure=false]
 */
export function teardownOpenCodeWakeRoute(record, reason, {appendCleanupFailure = false} = {}) {
    clearBootstrapTimer(record);
    if (!record.wakeRoute) return;

    let finalReason = typeof reason === 'function' ? reason(record.wakeRoute) : reason;

    try {
        fs.rmSync(record.wakeRoute.envelopePath, {force: true})
    } catch {
        if (appendCleanupFailure) finalReason += '; stale envelope cleanup failed'
    }

    Object.assign(record.wakeRoute, {state: 'degraded', reason: finalReason, port: null, sessionId: null, projectId: null})
}

/**
 * @summary Resolve the Fleet-owned OpenCode session directory to one existing canonical
 * checkout. The supervisor creates the top-level session against this exact directory and
 * rejects any response that names another one; an inherited or relative cwd would make session
 * ownership ambiguous.
 * @param {*}      cwd Requested managed checkout.
 * @param {String} id  Agent id for the named error.
 * @returns {String} Canonical absolute directory.
 */
export function resolveOpenCodeOwnerDirectory(cwd, id) {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
        throw new Error(`FleetLifecycleService.start: Fleet-managed OpenCode agent '${id}' requires an absolute provisioned cwd for owner-session binding.`)
    }

    try {
        return fs.realpathSync(cwd)
    } catch {
        throw new Error(`FleetLifecycleService.start: Fleet-managed OpenCode agent '${id}' requires an existing provisioned cwd for owner-session binding.`)
    }
}

/**
 * @summary Mark the OpenCode wake route degraded without stopping its supervised server. The
 * reason is lifecycle-owned and bounded; raw child/fetch/hook output never reaches status.
 * @param {Object} record Tracked lifecycle record.
 * @param {String} reason Safe reason.
 */
export function degradeOpenCodeWakeRoute(record, reason) {
    clearBootstrapTimer(record);

    if (!record.wakeRoute || record.wakeRoute.state === 'ready') return;

    record.wakeRoute.state  = 'degraded';
    record.wakeRoute.reason = String(reason).slice(0, 240);
    record.failureReason    = record.wakeRoute.reason
}

/**
 * @summary Verify the generated hook actually published the exact owner tuple, credentials, and
 * 0600 mode before declaring the wake route ready.
 * @param {Object} record   Tracked OpenCode lifecycle record.
 * @param {Object} expected Expected authority and coordinate fields.
 * @throws {Error} On any missing, malformed, mismatched, or over-permissive envelope.
 */
export function verifyOpenCodeWakeEnvelope(record, {port, sessionId, projectId, env}) {
    const
        envelope = JSON.parse(fs.readFileSync(record.wakeRoute.envelopePath, 'utf8')),
        mode     = fs.statSync(record.wakeRoute.envelopePath).mode & 0o777;

    if (envelope.hostname !== '127.0.0.1' || envelope.port !== port || envelope.sessionId !== sessionId ||
        envelope.projectId !== projectId || envelope.directory !== record.wakeRoute.directory ||
        envelope.username !== env.OPENCODE_SERVER_USERNAME || envelope.password !== env.OPENCODE_SERVER_PASSWORD ||
        mode !== 0o600) {
        throw new Error('generated OpenCode wake envelope did not preserve the owner tuple')
    }
}

/**
 * @summary Create the Fleet-owned top-level OpenCode session and invoke the already-generated
 * atomic wake-envelope hook with its exact authority tuple.
 *
 * Ordering is strict: listening banner → `POST /api/session?directory=…` with no parent id →
 * validate `{id,projectID,directory,parentID}` → hook. Any failure removes the exact envelope
 * and leaves the process running with a degraded route; no session-list fallback exists.
 * @param {Object} lifecycle Tracked lifecycle service instance.
 * @param {Object} record    Tracked OpenCode lifecycle record.
 * @param {Object} options
 * @param {Object} options.env  Exact child env, including env-only server credentials.
 * @param {Number} options.port Parsed loopback server port.
 * @returns {Promise<void>}
 */
export async function bootstrapOpenCodeWakeRoute(lifecycle, record, {env, port}) {
    const route = record.wakeRoute;
    let   stage = 'session creation';

    try {
        const
            url           = new URL(`http://127.0.0.1:${port}/api/session`),
            authorization = 'Basic ' + Buffer.from(`${env.OPENCODE_SERVER_USERNAME}:${env.OPENCODE_SERVER_PASSWORD}`).toString('base64');

        url.searchParams.set('directory', route.directory);

        const response = await (lifecycle.fetchFn || globalThis.fetch)(url, {
            method  : 'POST',
            headers : {'content-type': 'application/json', authorization},
            body    : '{}',
            redirect: 'error',
            signal  : AbortSignal.timeout(5000)
        });

        if (!response?.ok) throw new Error('session creation returned a non-success status');

        stage = 'session response validation';

        const raw     = await response.json(),
              session = isPlainObject(raw?.data) ? raw.data : raw;

        if (!session?.id || typeof session.id !== 'string' || !session?.projectID || typeof session.projectID !== 'string' ||
            (session.directory ?? session.location?.directory) !== route.directory || session.parentID != null) {
            throw new Error('session creation returned an invalid owner tuple')
        }

        // A stopped/replaced record cannot publish a route after its async creation returned.
        if (!lifecycle.isTrackedRunningRecord(record)) return;

        stage = 'wake-envelope hook';

        const args = [route.hookPath, '--data-home', record.instanceHome, '--port', String(port),
            '--session-id', session.id, '--project-id', session.projectID, '--directory', route.directory];

        // The generated hook needs only benign process-runtime vars, the seat identity it stamps
        // into the envelope (it refuses to run without one), and its own server credential pair.
        // Repository/MCP/Bridge credentials belong to the harness child and must not fan out here.
        const hookEnv = pickAmbientEnv(env, {
            ...(process.versions?.electron ? {ELECTRON_RUN_AS_NODE: '1'} : {}),
            [AGENT_IDENTITY_ENV_VAR]: env[AGENT_IDENTITY_ENV_VAR],
            OPENCODE_SERVER_USERNAME: env.OPENCODE_SERVER_USERNAME,
            OPENCODE_SERVER_PASSWORD: env.OPENCODE_SERVER_PASSWORD
        });

        await execBounded(lifecycle.openCodeHookExecFileFn || execFile, process.execPath, args, {cwd: route.directory, env: hookEnv});

        stage = 'wake-envelope verification';

        if (!lifecycle.isTrackedRunningRecord(record)) {
            fs.rmSync(route.envelopePath, {force: true});
            return
        }

        verifyOpenCodeWakeEnvelope(record, {port, sessionId: session.id, projectId: session.projectID, env});

        Object.assign(route, {state: 'ready', reason: null, sessionId: session.id, projectId: session.projectID});
        record.failureReason = null
    } catch (error) {
        console.warn(`[FleetLifecycleService] OpenCode wake bootstrap failed for '${record.id}' during ${stage}: ${error?.message ?? String(error)}`);
        try { fs.rmSync(route.envelopePath, {force: true}) } catch { stage += ' and envelope cleanup' }
        degradeOpenCodeWakeRoute(record, `OpenCode wake bootstrap failed during ${stage}`)
    }
}

/**
 * @summary Drain the supervised OpenCode server stdout and consume exactly its complete
 * loopback listening-banner line. The first valid port starts the Fleet-owned session bootstrap;
 * no session-list or child-session discovery exists in this path.
 * @param {Object} lifecycle Tracked lifecycle service instance.
 * @param {Object} record    Tracked OpenCode lifecycle record.
 * @param {Object} options
 * @param {Object} options.env Exact child env, including env-only server credentials.
 */
export function observeOpenCodeWakeBootstrap(lifecycle, record, {env}) {
    let buffer = '';

    record.openCodeBootstrapTimer = setTimeout(() => {
        degradeOpenCodeWakeRoute(record, 'OpenCode listening banner was not observed before the bootstrap deadline')
    }, lifecycle.openCodeBootstrapTimeoutMs);
    record.openCodeBootstrapTimer.unref?.();

    record.child?.stdout?.on?.('data', chunk => {
        if (record.openCodeBootstrapStarted || record.wakeRoute?.state !== 'starting') return;

        buffer += String(chunk);

        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newlineIndex).replace(/\r$/, '');
            buffer     = buffer.slice(newlineIndex + 1);

            const match = /^opencode server listening on http:\/\/127\.0\.0\.1:(\d+)$/.exec(line);
            if (!match) continue;

            const port = Number(match[1]);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                degradeOpenCodeWakeRoute(record, 'OpenCode listening banner carried an invalid loopback port');
                return
            }

            record.openCodeBootstrapStarted = true;
            record.wakeRoute.port           = port;
            clearBootstrapTimer(record);
            void bootstrapOpenCodeWakeRoute(lifecycle, record, {env, port});
            return
        }

        // The banner is short. Retain only the last partial line so untrusted/noisy stdout can
        // never become an unbounded record; the listener still drains every byte.
        if (buffer.length > 4096) buffer = buffer.slice(-4096)
    })
}
