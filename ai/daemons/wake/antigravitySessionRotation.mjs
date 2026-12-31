import crypto from 'node:crypto';
import {
    isRotationExpired,
    ROTATION_EXPIRED,
    ROTATION_SUPERSEDED,
    rotationPrompt
} from './sessionRotation.mjs';
import {
    latestAntigravityWakeTarget,
    listAntigravityProjectRoots,
    readAntigravityLastRunModel,
    reconcileAntigravityStarts,
    registerAntigravityRotatedRoot
} from './antigravitySessionWake.mjs';

/**
 * @module ai/daemons/wake/antigravitySessionRotation
 * @summary Loopback Antigravity `ConversationService` RPC client and at-most-once `SESSION_ROTATE`
 * orchestrator. Keeps created conversation IDs durable across registration failures, retries `.starts.json`
 * registration without creating a second conversation, and distinguishes `'bound'` vs `'deferred'` results.
 */

const UUID             = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;

/** @summary Validates and normalizes an Antigravity loopback LS address into an HTTP(S) origin, or `null`. */
export function parseAntigravityLoopbackOrigin(address) {
    if (typeof address !== 'string') return null;
    const match = /^(?:(https?):\/\/)?(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})(?:\/)?$/.exec(address);
    if (!match || Number(match[3]) > 65535 || (!address.includes('://') && address.endsWith('/'))) return null;
    return `${match[1] || 'http'}://${match[2]}:${match[3]}`;
}

/** @summary Combines an optional caller abort signal with a bounded request timeout. */
function buildRpcSignal(timeoutMs, signal) {
    const controller = new AbortController();
    const timer      = setTimeout(() => controller.abort(new Error('Antigravity RPC timed out')), timeoutMs);
    const onAbort    = () => controller.abort(signal?.reason);
    if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, {once: true});
    }
    return {
        signal : controller.signal,
        cleanup: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    };
}

/** @summary Creates a fresh Antigravity conversation in `projectId` on an explicit `model` via loopback `ConversationService`. */
export async function createAntigravityConversation({projectId, model, prompt, tags = [], title = null,
    environment = process.env, signal = null, fetchFn = globalThis.fetch, timeoutMs = 15000}) {
    const origin    = parseAntigravityLoopbackOrigin(environment?.ANTIGRAVITY_LS_ADDRESS);
    const csrfToken = environment?.ANTIGRAVITY_CSRF_TOKEN;
    const modelId   = typeof model === 'string' ? model.trim() : '';
    if (!origin || typeof csrfToken !== 'string' || !csrfToken || /[\r\n]/.test(csrfToken)) {
        throw Object.assign(new Error('Antigravity loopback RPC credentials unavailable'), {code: 'AGY_ROTATE_CAPABILITY'});
    }
    if (typeof projectId !== 'string' || !projectId.trim() || !MODEL_ID_PATTERN.test(modelId) || typeof prompt !== 'string' || !prompt.trim()) {
        throw Object.assign(new TypeError('Valid projectId, explicit model and prompt required'), {code: 'AGY_ROTATE_PRECHECK', definitiveRefusal: true});
    }
    const {signal: rpcSignal, cleanup} = buildRpcSignal(timeoutMs, signal);
    try {
        const response = await fetchFn(`${origin}/product.v1.ConversationService/CreateConversation`, {
            method : 'POST',
            headers: {
                'Content-Type'            : 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': csrfToken
            },
            body  : JSON.stringify({
                projectId: projectId.trim(),
                model    : modelId,
                ...(Array.isArray(tags) && tags.length ? {tags} : {}),
                ...(typeof title === 'string' && title.trim() ? {title: title.trim()} : {}),
                prompt   : [{text: prompt}]
            }),
            signal: rpcSignal
        });
        if (!response.ok) {
            const definitive = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
            throw Object.assign(new Error(`CreateConversation HTTP ${response.status}`), {
                code             : definitive ? 'AGY_ROTATE_REFUSED' : 'AGY_ROTATE_AMBIGUOUS',
                httpStatus       : response.status,
                definitiveRefusal: definitive
            });
        }
        const payload      = await response.json();
        const conversation = payload?.conversation ?? payload;
        const id           = conversation?.id;
        const returnedProj = conversation?.metadata?.projectId;
        if (!UUID.test(id || '') || (returnedProj !== undefined && returnedProj !== projectId.trim())) {
            throw Object.assign(new Error('CreateConversation returned invalid conversation metadata'), {code: 'AGY_ROTATE_AMBIGUOUS'});
        }
        return {conversationId: id, projectId: returnedProj || projectId.trim(), runState: conversation?.state?.runState || null};
    } catch (error) {
        if (error?.code) throw error;
        throw Object.assign(new Error('CreateConversation transport error', {cause: error}), {code: 'AGY_ROTATE_AMBIGUOUS'});
    } finally {
        cleanup();
    }
}

/** @summary Reconciles an ambiguous rotation creation by querying `ListConversations` for the deterministic rotation tag. */
export async function findAntigravityRotatedConversation({projectId, tag, environment = process.env, signal = null, fetchFn = globalThis.fetch, timeoutMs = 10000}) {
    const origin    = parseAntigravityLoopbackOrigin(environment?.ANTIGRAVITY_LS_ADDRESS);
    const csrfToken = environment?.ANTIGRAVITY_CSRF_TOKEN;
    if (!origin || typeof csrfToken !== 'string' || !csrfToken || /[\r\n]/.test(csrfToken) ||
        typeof projectId !== 'string' || !projectId.trim() || typeof tag !== 'string' || !tag.trim()) {
        return {found: null};
    }
    const {signal: rpcSignal, cleanup} = buildRpcSignal(timeoutMs, signal);
    try {
        const response = await fetchFn(`${origin}/product.v1.ConversationService/ListConversations`, {
            method : 'POST',
            headers: {
                'Content-Type'            : 'application/json',
                'Connect-Protocol-Version': '1',
                'x-antigravity-csrf-token': csrfToken
            },
            body  : JSON.stringify({projectId: projectId.trim(), parentConversationId: '', tags: [tag.trim()], pageSize: 10, includeArchived: true}),
            signal: rpcSignal
        });
        if (!response.ok) return {found: null};
        const payload = await response.json();
        const list    = Array.isArray(payload?.conversations) ? payload.conversations : [];
        const match   = list.find(item => UUID.test(item?.id || '') &&
            item?.metadata?.projectId === projectId.trim() && !item?.metadata?.parentConversationId);
        return match ? {found: true, conversationId: match.id} : {found: false};
    } catch { return {found: null} }
    finally { cleanup() }
}

/**
 * @summary Resolves the explicit Antigravity model ID (including its reasoning effort tier, e.g. `gemini-4-neon-xhigh`)
 * for `SESSION_ROTATE` without ever silently downgrading.
 * Precedence:
 * 1. Seat-declared `declaredModel` from rotation route `adapterConfig.model` (`'seat-config'`) — fails closed (`invalid: true`) when malformed instead of falling back.
 * 2. Sunsetting session `record.envelope.payload.oldSessionId` (`'sunset-session'`), only when it is a verified project root.
 * 3. Current bound wake target `boundTarget.threadId` (`'bound-target'`).
 * 4. Remaining verified project roots (`'project-root'`), preferring live (`!killed`) roots before killed roots.
 * @param {Object} options
 * @param {String|null} [options.declaredModel]
 * @param {Object} [options.config]
 * @param {Object} [options.record]
 * @param {Object|null} [options.boundTarget]
 * @param {Object[]} [options.roots=[]]
 * @param {String} [options.appDataDir]
 * @param {Function} [options.readLastRunModel]
 * @returns {{model: String|null, modelSource: 'seat-config'|'sunset-session'|'bound-target'|'project-root'|null, modelThreadId: String|null, invalid: Boolean}}
 */
export function resolveAntigravityRotationModel({declaredModel, config, record, boundTarget = null, roots = [], appDataDir,
    readLastRunModel = readAntigravityLastRunModel} = {}) {
    const rawDeclared = declaredModel !== undefined ? declaredModel : config?.model;
    if (rawDeclared !== undefined && rawDeclared !== null) {
        const declared = typeof rawDeclared === 'string' ? rawDeclared.trim() : '';
        if (!MODEL_ID_PATTERN.test(declared)) {
            return {model: null, modelSource: 'seat-config', modelThreadId: null, invalid: true};
        }
        return {model: declared, modelSource: 'seat-config', modelThreadId: null, invalid: false};
    }

    const tried   = new Set();
    const readFor = threadId => {
        if (!threadId || tried.has(threadId)) return null;
        tried.add(threadId);
        const raw   = readLastRunModel({appDataDir, threadId});
        const model = typeof raw === 'string' ? raw.trim() : '';
        return MODEL_ID_PATTERN.test(model) ? model : null;
    };

    const projectRoots = Array.isArray(roots) ? roots : [];
    const oldSessionId = record?.envelope?.payload?.oldSessionId;
    if (UUID.test(oldSessionId || '') && projectRoots.some(root => root?.threadId === oldSessionId)) {
        const model = readFor(oldSessionId);
        if (model) return {model, modelSource: 'sunset-session', modelThreadId: oldSessionId, invalid: false};
    }

    if (boundTarget?.threadId) {
        const model = readFor(boundTarget.threadId);
        if (model) return {model, modelSource: 'bound-target', modelThreadId: boundTarget.threadId, invalid: false};
    }

    const orderedRoots = [
        ...projectRoots.filter(root => root?.killed !== true),
        ...projectRoots.filter(root => root?.killed === true)
    ];
    for (const root of orderedRoots) {
        const model = readFor(root?.threadId);
        if (model) return {model, modelSource: 'project-root', modelThreadId: root.threadId, invalid: false};
    }

    return {model: null, modelSource: null, modelThreadId: null, invalid: false};
}

/** @summary Runs pre-checks (expiry, capability, supersession, busy root, model), creates at-most-once, and holds delivery until `.starts.json` root registration is durably recorded. */
export async function executeAntigravitySessionRotation({record, config, declaredModel, live, sidecar, statePath, stateDir, appDataDir, databasePath, nowMs,
    readPriorAttempt, writeAttempt, transport = null}) {
    const ops = {
        parseAntigravityLoopbackOrigin, reconcileAntigravityStarts, listAntigravityProjectRoots,
        latestAntigravityWakeTarget, readAntigravityLastRunModel, createAntigravityConversation,
        findAntigravityRotatedConversation, registerAntigravityRotatedRoot, ...(transport || {})
    };
    const registerAndSettle = async (baseAttempt, conversationId) => {
        const generation = live?.generation || baseAttempt.generation;
        const observedAt = baseAttempt.observedAt || new Date(nowMs).toISOString();
        const pendingReg = {
            ...baseAttempt,
            generation,
            threadId     : conversationId,
            status       : 'pending_registration',
            ambiguous    : false,
            observedAt,
            outcomeReason: 'native-recipient:rotation-registration-pending'
        };
        await writeAttempt(pendingReg);

        let registration = null;
        try {
            registration = await ops.registerAntigravityRotatedRoot({
                databasePath, appDataDir, projectId: config.projectId, generation,
                statePath, stateDir, agentId: config.agentId, threadId: conversationId,
                ...(sidecar?.signal ? {signal: sidecar.signal} : {})
            });
        } catch (error) {
            if (error?.code === 'ABORT_ERR') throw error;
            return {status: 'pending', reason: 'native-recipient:rotation-registration-pending', attempt: pendingReg};
        }

        if (registration?.registered !== true) {
            return {status: 'pending', reason: 'native-recipient:rotation-registration-pending', attempt: pendingReg};
        }

        const bindingState                       = registration.bound === true ? 'bound' : 'deferred';
        const {outcomeReason: _cleared, ...rest} = pendingReg;
        const settled                            = {...rest, status: 'delivered', registered: true, bound: registration.bound === true, bindingState};
        await writeAttempt(settled);
        return {status: 'delivered', attempt: settled, bindingState};
    };

    const prior = await readPriorAttempt();
    if (prior?.recordKey === record.recordKey) {
        if ((prior.status === 'pending_registration' || prior.status === 'delivered') &&
            UUID.test(prior.threadId || '') && UUID.test(prior.nonce || '')) {
            return registerAndSettle(prior, prior.threadId);
        }
        if (prior.status === 'failed') return {status: 'failed', outcomeReason: prior.outcomeReason || 'native-rotation-failed'};
        if (prior.status === 'unknown') {
            const found = await ops.findAntigravityRotatedConversation({projectId: config.projectId, tag: prior.tag, environment: sidecar.environment, signal: sidecar.signal}).catch(() => ({found: null}));
            if (found?.found === true && UUID.test(found.conversationId || '')) {
                return registerAndSettle(prior, found.conversationId);
            }
            const ambig = {...prior, status: 'unknown', outcomeReason: 'antigravity-create-ambiguous', ambiguous: true};
            await writeAttempt(ambig);
            return {status: 'unknown', outcomeReason: 'antigravity-create-ambiguous'};
        }
    }

    const prompt = rotationPrompt(record.envelope);
    if (!prompt) { await writeAttempt({recordKey: record.recordKey, status: 'failed', outcomeReason: 'session-rotate-without-prompt'}); return {status: 'failed', outcomeReason: 'session-rotate-without-prompt'} }
    if (isRotationExpired(record, nowMs)) { await writeAttempt({recordKey: record.recordKey, status: 'failed', outcomeReason: ROTATION_EXPIRED}); return {status: 'failed', outcomeReason: ROTATION_EXPIRED} }
    if (!ops.parseAntigravityLoopbackOrigin(sidecar.environment?.ANTIGRAVITY_LS_ADDRESS) ||
        typeof sidecar.environment?.ANTIGRAVITY_CSRF_TOKEN !== 'string' || !sidecar.environment.ANTIGRAVITY_CSRF_TOKEN) {
        return {status: 'pending', reason: 'native-recipient:rotation-capability-unavailable'};
    }

    await ops.reconcileAntigravityStarts?.({
        databasePath, appDataDir, projectId: config.projectId, generation: live.generation,
        statePath, stateDir, agentId: config.agentId,
        ...(sidecar?.signal ? {signal: sidecar.signal} : {})
    }).catch(error => { if (error?.code === 'ABORT_ERR') throw error; return null });
    const roots      = ops.listAntigravityProjectRoots({databasePath, projectId: config.projectId, appDataDir});
    const acceptedMs = Date.parse(record.acceptedAt);
    if (Number.isFinite(acceptedMs) && roots.some(root => Number.isFinite(root.createdAtMs) && root.createdAtMs > acceptedMs)) {
        await writeAttempt({recordKey: record.recordKey, status: 'failed', outcomeReason: ROTATION_SUPERSEDED});
        return {status: 'failed', outcomeReason: ROTATION_SUPERSEDED};
    }
    const boundTarget = await ops.latestAntigravityWakeTarget({instanceHome: config.instanceHome, appDataDir, databasePath, projectId: config.projectId, projectRoot: live.workspaceRoot, generation: live.generation, statePath});
    if (boundTarget?.status === 'CASCADE_RUN_STATUS_RUNNING') return {status: 'pending', reason: 'native-recipient:rotation-waiting-for-idle'};

    const resolved = resolveAntigravityRotationModel({
        declaredModel,
        config,
        record,
        boundTarget,
        roots,
        appDataDir,
        readLastRunModel: ops.readAntigravityLastRunModel
    });
    if (!resolved.model) {
        const outcomeReason = resolved.invalid ? 'antigravity-rotation-model-invalid' : 'antigravity-rotation-model-unavailable';
        await writeAttempt({recordKey: record.recordKey, status: 'failed', outcomeReason});
        return {status: 'failed', outcomeReason};
    }

    const attempt = {
        recordKey  : record.recordKey, subscriptionId: record.subscriptionId, generation: live.generation,
        projectId  : config.projectId, nonce: crypto.randomUUID(), tag: `neo-rotate:${record.recordKey}`,
        model      : resolved.model,
        modelSource: resolved.modelSource,
        ...(resolved.modelThreadId ? {modelThreadId: resolved.modelThreadId} : {}),
        status     : 'unknown', ambiguous: true, attemptedAt: new Date(nowMs).toISOString()
    };
    await writeAttempt(attempt);

    try {
        const created = await ops.createAntigravityConversation({projectId: config.projectId, model: resolved.model, prompt, tags: ['neo-session-rotate', attempt.tag], environment: sidecar.environment, signal: sidecar.signal});
        return registerAndSettle(attempt, created.conversationId);
    } catch (error) {
        if (error?.definitiveRefusal === true) {
            const outcomeReason = `antigravity-create-refused:${error.httpStatus || 'precheck'}`;
            await writeAttempt({...attempt, status: 'failed', ambiguous: false, outcomeReason});
            return {status: 'failed', outcomeReason};
        }
        const found = await ops.findAntigravityRotatedConversation({projectId: config.projectId, tag: attempt.tag, environment: sidecar.environment, signal: sidecar.signal}).catch(() => ({found: null}));
        if (found?.found === true && UUID.test(found.conversationId || '')) {
            return registerAndSettle(attempt, found.conversationId);
        }
        await writeAttempt({...attempt, status: 'unknown', ambiguous: true, outcomeReason: 'antigravity-create-ambiguous'});
        return {status: 'unknown', outcomeReason: 'antigravity-create-ambiguous'};
    }
}
