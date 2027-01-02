import crypto from 'node:crypto';

/**
 * @module ai/services/memory-core/helpers/sessionBindingStore
 * @summary Pure SQLite-backed logical session binding, explicit-session validation, presence gating,
 * and idempotent permanent-retirement primitives for Memory Core.
 *
 * Pure over an injected `better-sqlite3` connection: zero Neo imports, zero config reads, and zero
 * store-package imports so host-barrel import reach stays clean.
 *
 * Logical sessions live apart from ephemeral MCP HTTP transports (`Mcp-Session-Id`):
 * - **D (server binding over call-carried keys):** resolves `(owner_scope, harness_namespace, key_digest)`
 *   to one opaque Memory Core session id via atomic `INSERT OR IGNORE` + `SELECT`. Only evidence
 *   carried by the call itself resolves a save: a stamped `writerKey` or Codex's `_meta.threadId`.
 *   Turn presence NEVER attributes a save.
 * - **Unresolved fallback:** a save with no call-carried evidence and no explicit `sessionId` mints an
 *   isolated opaque UUID recorded as `groupingStatus: 'unresolved'`, echoed back as `sessionId` with
 *   a `groupingHint` telling the caller to pass that id with the next save.
 * - **C (explicit `sessionId`):** validated inside the authenticated owner scope without ever refusing
 *   a save for its grouping — a conflicting, other-conversation, or foreign-owner explicit `sessionId`
 *   still saves under the caller's own bound (or isolated) session and reports both ids alongside
 *   `SESSION_BINDING_CONFLICT`.
 * - **E / S3 (verified retirement):** interim summaries leave `SummarizationJobs.finalized_at IS NULL`;
 *   only a verified, conversation-scoped permanent retirement (a settled sunset receipt resolved
 *   through the binding) sets `finalized_at` once however often delivered.
 */

export const SINGLE_TENANT_OWNER_SCOPE    = '__single_tenant__';
export const SESSION_CONFLICT_CODE        = 'SESSION_BINDING_CONFLICT';
export const SESSION_OWNERSHIP_ERROR_CODE = 'SESSION_OWNERSHIP_VIOLATION';
export const INVALID_SESSION_ID_CODE      = 'INVALID_SESSION_ID';
export const MAX_CARRIER_KEY_CHARS        = 256;
export const MAX_WRITER_STAMP_CHARS       = 128;

export const HARNESS_NAMESPACES = Object.freeze({
    WRITER_KEY  : 'writer-key',
    CODEX_THREAD: 'codex-thread'
});

const SUNSET_HANDOVER_TAG = 'sunset-protocol-handover';
const CONTROL_CHAR_RE     = /[\u0000-\u001f\u007f]/;

/**
 * @summary Normalizes an identity token by trimming and stripping a single leading `@`.
 * @param {*} value
 * @returns {String|null}
 */
function normalizeIdentityToken(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    return trimmed.startsWith('@') ? trimmed.slice(1) : trimmed;
}

/**
 * @summary Validates a bounded non-empty string key free of ASCII control characters.
 * @param {*} value
 * @param {Number} [maxChars=MAX_CARRIER_KEY_CHARS]
 * @returns {String|null}
 */
function normalizeBoundedString(value, maxChars = MAX_CARRIER_KEY_CHARS) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > maxChars || CONTROL_CHAR_RE.test(trimmed)) return null;
    return trimmed;
}

/**
 * @summary Checks whether a table exists in the given open SQLite database.
 * @param {Object|null|undefined} db
 * @param {String} tableName
 * @returns {Boolean}
 */
function hasTable(db, tableName) {
    if (!db?.open) return false;
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").get(tableName));
}

/**
 * @summary Checks whether a column exists on an existing SQLite table.
 * @param {Object|null|undefined} db
 * @param {String} tableName
 * @param {String} columnName
 * @returns {Boolean}
 */
function hasColumn(db, tableName, columnName) {
    if (!hasTable(db, tableName)) return false;
    return db.prepare(`PRAGMA table_info(${tableName})`).all().some(col => col.name === columnName);
}

/**
 * @summary Checks whether a concept tag list contains the target slug (bare or tenant-qualified).
 * @param {String[]|undefined} tags
 * @param {String} slug
 * @returns {Boolean}
 */
function hasConceptTag(tags, slug) {
    return Array.isArray(tags) && tags.some(tag => tag === slug || (typeof tag === 'string' && tag.endsWith(`::${slug}`)));
}

/**
 * @summary Builds the actionable continuation hint echoed on unresolved saves.
 * @param {String} sessionId Isolated opaque session id minted for this save.
 * @returns {String}
 */
function buildUnresolvedHint(sessionId) {
    return `No session binding key was carried on this call; pass sessionId '${sessionId}' on your next save to continue this session.`;
}

/**
 * @summary Builds the non-refusing conflict disclosure naming both ids and `SESSION_BINDING_CONFLICT`.
 * @param {Object} options
 * @param {String} options.requestedSessionId
 * @param {String} options.savedSessionId
 * @param {String} options.message
 * @returns {{code: String, requestedSessionId: String, savedSessionId: String, message: String}}
 */
function buildConflictPayload({requestedSessionId, savedSessionId, message}) {
    return {
        code: SESSION_CONFLICT_CODE,
        requestedSessionId,
        savedSessionId,
        message
    };
}

/**
 * @summary Derives the authenticated owner scope solely from server-established request context.
 * Never reads caller-supplied tool arguments (`agent`, `sessionId`, `writerKey`).
 * @param {Object|null|undefined} [context] Active RequestContextService store.
 * @returns {String} Canonical owner scope, or {@link SINGLE_TENANT_OWNER_SCOPE} for unauthenticated single-tenant calls.
 */
export function resolveOwnerScope(context = {}) {
    const tenant    = normalizeIdentityToken(context?.tenantId);
    const principal = normalizeIdentityToken(context?.userId) || normalizeIdentityToken(context?.agentIdentityNodeId);

    if (tenant && principal && tenant !== principal) {
        return `${tenant}::${principal}`;
    }

    return principal || tenant || SINGLE_TENANT_OWNER_SCOPE;
}

/**
 * @summary Computes the server-side SHA-256 binding key digest over `(ownerScope, harnessNamespace, rawKey)`.
 * Guarantees raw A' carrier values and client keys never persist verbatim in SQLite or caches.
 * @param {String} ownerScope
 * @param {String} harnessNamespace
 * @param {String} rawKey
 * @returns {String} Lowercase 64-character hex SHA-256 digest.
 */
export function computeSessionKeyDigest(ownerScope, harnessNamespace, rawKey) {
    return crypto
        .createHash('sha256')
        .update(`${ownerScope}\n${harnessNamespace}\n${rawKey}`)
        .digest('hex');
}

/**
 * @summary Extracts Codex's per-call conversation key (`params._meta.threadId`) from request context.
 * @param {Object|null|undefined} context Request context carrying optional `callMeta`.
 * @returns {{harnessNamespace: String, rawKey: String, evidenceSource: 'a-prime'}|null}
 */
export function extractAPrimeCarrier(context) {
    const meta = context?.callMeta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;

    const threadId = normalizeBoundedString(meta.threadId);
    if (!threadId) return null;

    return {
        harnessNamespace: HARNESS_NAMESPACES.CODEX_THREAD,
        rawKey          : threadId,
        evidenceSource  : 'a-prime'
    };
}

/**
 * @summary Extracts the highest-precedence call-carried evidence for logical session resolution.
 * Accepts only stamped `writerKey` or Codex's `_meta.threadId`; never consults turn presence.
 * @param {Object} [options]
 * @param {String|null|undefined} [options.writerKey]
 * @param {Object|null|undefined} [options.context]
 * @returns {{ownerScope: String, harnessNamespace: String, rawKey: String, evidenceSource: String}|null}
 */
export function extractCallEvidence({writerKey, context = {}} = {}) {
    const ownerScope     = resolveOwnerScope(context);
    const validWriterKey = normalizeBoundedString(writerKey, MAX_WRITER_STAMP_CHARS);

    if (validWriterKey) {
        return {
            ownerScope,
            harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
            rawKey          : validWriterKey,
            evidenceSource  : 'writer-key'
        };
    }

    const aPrime = extractAPrimeCarrier(context);
    if (aPrime) {
        return {
            ownerScope,
            ...aPrime
        };
    }

    return null;
}

/**
 * @summary Read-only lookup of a binding in `SessionBindings` (never mints).
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.harnessNamespace
 * @param {String} options.rawKey
 * @param {Map<String, String>} [options.fallbackMap]
 * @returns {{sessionId: String, keyDigest: String}|null}
 */
export function lookupSessionBinding(db, {ownerScope, harnessNamespace, rawKey, fallbackMap} = {}) {
    const keyDigest = computeSessionKeyDigest(ownerScope, harnessNamespace, rawKey);

    if (hasTable(db, 'SessionBindings')) {
        const row = db.prepare(`
            SELECT session_id
            FROM SessionBindings
            WHERE owner_scope = ? AND harness_namespace = ? AND key_digest = ?
            LIMIT 1
        `).get(ownerScope, harnessNamespace, keyDigest);

        if (row?.session_id) {
            return {sessionId: row.session_id, keyDigest};
        }
    }

    if (fallbackMap) {
        const cacheKey = `${ownerScope}\n${harnessNamespace}\n${keyDigest}`;
        const cached   = fallbackMap.get(cacheKey);
        if (cached) return {sessionId: cached, keyDigest};
    }

    return null;
}

/**
 * @summary Atomically resolves or mints one opaque Memory Core session id for
 * `(ownerScope, harnessNamespace, keyDigest)` using `INSERT OR IGNORE` + `SELECT`.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.harnessNamespace
 * @param {String} options.rawKey
 * @param {String|null} [options.preferredSessionId=null] Optional explicit session id validated inside `ownerScope`.
 * @param {Number} [options.now=Date.now()]
 * @param {Map<String, String>} [options.fallbackMap] Process-local degraded fallback when SQLite is closed.
 * @returns {{sessionId: String, created: Boolean, keyDigest: String}}
 */
export function ensureSessionBinding(db, {
    ownerScope,
    harnessNamespace,
    rawKey,
    preferredSessionId = null,
    now = Date.now(),
    fallbackMap
} = {}) {
    const keyDigest          = computeSessionKeyDigest(ownerScope, harnessNamespace, rawKey);
    const candidateSessionId = preferredSessionId || crypto.randomUUID();

    if (hasTable(db, 'SessionBindings')) {
        const info = db.prepare(`
            INSERT OR IGNORE INTO SessionBindings (
                owner_scope, harness_namespace, key_digest, session_id, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(ownerScope, harnessNamespace, keyDigest, candidateSessionId, now, now);

        const row = db.prepare(`
            SELECT session_id
            FROM SessionBindings
            WHERE owner_scope = ? AND harness_namespace = ? AND key_digest = ?
            LIMIT 1
        `).get(ownerScope, harnessNamespace, keyDigest);

        return {
            sessionId: row.session_id,
            created  : info.changes > 0,
            keyDigest
        };
    }

    const cacheKey = `${ownerScope}\n${harnessNamespace}\n${keyDigest}`;
    if (fallbackMap) {
        const existing = fallbackMap.get(cacheKey);
        if (existing) return {sessionId: existing, created: false, keyDigest};
        fallbackMap.set(cacheKey, candidateSessionId);
    }

    return {
        sessionId: candidateSessionId,
        created  : true,
        keyDigest
    };
}

/**
 * @summary Validates that an explicit `sessionId` does not violate cross-owner exclusivity.
 * Always rejects when `sessionId` is bound in `SessionBindings` to a different `owner_scope`.
 * When `includeUnboundMemories` is true (sunset handover `originSessionId` attribution and
 * settled-sunset retirement), also rejects when unbound `AGENT_MEMORY` rows belong to another
 * owner; `add_memory` leaves this false so distinct tenants may write unbound explicit sessions
 * under their own authenticated `req.auth` `userId` without granting cross-tenant ownership.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.sessionId
 * @param {Boolean} [options.includeUnboundMemories=false]
 * @returns {{ok: Boolean, code?: String, error?: String, message?: String, owner?: String}}
 */
export function validateExplicitSessionOwnership(db, {ownerScope, sessionId, includeUnboundMemories = false} = {}) {
    const normalizedId = normalizeBoundedString(sessionId, MAX_WRITER_STAMP_CHARS);
    if (!normalizedId) {
        return {
            ok     : false,
            code   : INVALID_SESSION_ID_CODE,
            error  : 'Invalid sessionId',
            message: 'Explicit sessionId must be a non-empty bounded string without control characters.'
        };
    }

    if (!ownerScope || ownerScope === SINGLE_TENANT_OWNER_SCOPE) {
        return {ok: true};
    }

    if (hasTable(db, 'SessionBindings')) {
        const bindingOwners = db.prepare(`
            SELECT DISTINCT owner_scope
            FROM SessionBindings
            WHERE session_id = ?
        `).all(normalizedId).map(row => row.owner_scope).filter(Boolean);

        const foreignBindingOwner = bindingOwners.find(owner =>
            owner !== ownerScope && owner !== SINGLE_TENANT_OWNER_SCOPE
        );

        if (foreignBindingOwner) {
            return {
                ok     : false,
                code   : SESSION_OWNERSHIP_ERROR_CODE,
                error  : 'Session ownership violation',
                message: `Explicit sessionId '${normalizedId}' is bound to another owner scope and cannot be joined.`,
                owner  : foreignBindingOwner
            };
        }
    }

    if (includeUnboundMemories && hasTable(db, 'Nodes')) {
        const principal    = ownerScope.includes('::') ? ownerScope.split('::').at(-1) : ownerScope;
        const memoryOwners = db.prepare(`
            SELECT DISTINCT COALESCE(
                json_extract(data, '$.properties.userId'),
                LTRIM(json_extract(data, '$.properties.agentIdentity'), '@')
            ) AS owner
            FROM Nodes
            WHERE json_extract(data, '$.label') = 'AGENT_MEMORY'
              AND json_extract(data, '$.properties.sessionId') = ?
        `).all(normalizedId)
            .map(row => normalizeIdentityToken(row.owner))
            .filter(owner => Boolean(owner) && owner !== 'shared');

        const foreignMemoryOwner = memoryOwners.find(owner =>
            owner !== principal && owner !== ownerScope
        );

        if (foreignMemoryOwner) {
            return {
                ok     : false,
                code   : SESSION_OWNERSHIP_ERROR_CODE,
                error  : 'Session ownership violation',
                message: `Explicit sessionId '${normalizedId}' belongs to another owner and cannot be joined.`,
                owner  : foreignMemoryOwner
            };
        }
    }

    return {ok: true};
}

/**
 * @summary Checks whether `sessionId` is already bound in `SessionBindings` to a different conversation
 * key within the same owner scope.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.ownerScope
 * @param {String} options.sessionId
 * @param {String} options.harnessNamespace
 * @param {String} options.keyDigest
 * @returns {Boolean}
 */
function isSessionBoundToOtherConversation(db, {ownerScope, sessionId, harnessNamespace, keyDigest}) {
    if (!hasTable(db, 'SessionBindings')) return false;

    const existing = db.prepare(`
        SELECT harness_namespace, key_digest
        FROM SessionBindings
        WHERE owner_scope = ? AND session_id = ?
        LIMIT 1
    `).get(ownerScope, sessionId);

    if (!existing) return false;

    return existing.harness_namespace !== harnessNamespace || existing.key_digest !== keyDigest;
}

/**
 * @summary Resolves the logical Memory Core session id for `add_memory` (AC-1, AC-2, AC-3).
 *
 * Never refuses a save for its grouping: when an explicit `sessionId` conflicts with the caller's
 * verified binding — including when it belongs to another conversation or another owner — the write
 * is kept under the caller's own bound (or isolated) session and `groupingResponse.sessionBindingConflict`
 * names both ids alongside `SESSION_BINDING_CONFLICT`.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String|null|undefined} [options.explicitSessionId]
 * @param {String|null|undefined} [options.writerKey]
 * @param {Object|null|undefined} [options.context]
 * @param {Number} [options.now=Date.now()]
 * @param {Map<String, String>} [options.fallbackMap]
 * @returns {{sessionId: String, groupingStatus: 'bound'|'explicit'|'unresolved', groupingMetadata: Object, groupingResponse: Object, evidenceSource: String|null}}
 */
export function resolveSessionForMemoryWrite(db, {
    explicitSessionId,
    writerKey,
    context = {},
    now = Date.now(),
    fallbackMap
} = {}) {
    const ownerScope  = resolveOwnerScope(context);
    const evidence    = extractCallEvidence({writerKey, context});
    const hasExplicit = explicitSessionId !== undefined && explicitSessionId !== null
        && (typeof explicitSessionId !== 'string' || explicitSessionId.trim() !== '');

    if (hasExplicit) {
        const normalizedExplicit = normalizeBoundedString(explicitSessionId, MAX_WRITER_STAMP_CHARS);
        const requestedLabel     = normalizedExplicit || String(explicitSessionId).trim().slice(0, MAX_CARRIER_KEY_CHARS);

        if (evidence) {
            const keyDigest = computeSessionKeyDigest(evidence.ownerScope, evidence.harnessNamespace, evidence.rawKey);
            const existing  = lookupSessionBinding(db, {...evidence, fallbackMap});

            if (existing) {
                if (normalizedExplicit && existing.sessionId === normalizedExplicit) {
                    return {
                        sessionId       : existing.sessionId,
                        groupingStatus  : 'bound',
                        groupingMetadata: {},
                        groupingResponse: {},
                        evidenceSource  : evidence.evidenceSource
                    };
                }

                return {
                    sessionId       : existing.sessionId,
                    groupingStatus  : 'bound',
                    groupingMetadata: {},
                    groupingResponse: {
                        sessionBindingConflict: buildConflictPayload({
                            requestedSessionId: requestedLabel,
                            savedSessionId    : existing.sessionId,
                            message           : `Explicit sessionId '${requestedLabel}' conflicts with this conversation's bound session '${existing.sessionId}'; saved under '${existing.sessionId}'.`
                        })
                    },
                    evidenceSource  : evidence.evidenceSource
                };
            }

            const ownership = normalizedExplicit
                ? validateExplicitSessionOwnership(db, {ownerScope, sessionId: normalizedExplicit})
                : {ok: false, code: INVALID_SESSION_ID_CODE};
            const otherConv = ownership.ok && isSessionBoundToOtherConversation(db, {
                ownerScope      : evidence.ownerScope,
                sessionId       : normalizedExplicit,
                harnessNamespace: evidence.harnessNamespace,
                keyDigest
            });

            if (!ownership.ok || otherConv) {
                const ensured = ensureSessionBinding(db, {...evidence, now, fallbackMap});
                const reason  = !normalizedExplicit
                    ? 'is invalid'
                    : !ownership.ok
                        ? 'belongs to another owner'
                        : 'is already bound to another conversation';

                return {
                    sessionId       : ensured.sessionId,
                    groupingStatus  : 'bound',
                    groupingMetadata: {},
                    groupingResponse: {
                        sessionBindingConflict: buildConflictPayload({
                            requestedSessionId: requestedLabel,
                            savedSessionId    : ensured.sessionId,
                            message           : `Explicit sessionId '${requestedLabel}' ${reason}; saved under this conversation's bound session '${ensured.sessionId}'.`
                        })
                    },
                    evidenceSource  : evidence.evidenceSource
                };
            }

            const ensured = ensureSessionBinding(db, {
                ...evidence,
                preferredSessionId: normalizedExplicit,
                now,
                fallbackMap
            });

            if (ensured.sessionId !== normalizedExplicit) {
                return {
                    sessionId       : ensured.sessionId,
                    groupingStatus  : 'bound',
                    groupingMetadata: {},
                    groupingResponse: {
                        sessionBindingConflict: buildConflictPayload({
                            requestedSessionId: normalizedExplicit,
                            savedSessionId    : ensured.sessionId,
                            message           : `Explicit sessionId '${normalizedExplicit}' conflicts with this conversation's bound session '${ensured.sessionId}'; saved under '${ensured.sessionId}'.`
                        })
                    },
                    evidenceSource  : evidence.evidenceSource
                };
            }

            return {
                sessionId       : ensured.sessionId,
                groupingStatus  : 'bound',
                groupingMetadata: {},
                groupingResponse: {},
                evidenceSource  : evidence.evidenceSource
            };
        }

        const ownership = normalizedExplicit
            ? validateExplicitSessionOwnership(db, {ownerScope, sessionId: normalizedExplicit})
            : {ok: false, code: INVALID_SESSION_ID_CODE};

        if (!ownership.ok) {
            const isolatedId = crypto.randomUUID();
            const reason     = !normalizedExplicit ? 'is invalid' : 'belongs to another owner';

            return {
                sessionId       : isolatedId,
                groupingStatus  : 'unresolved',
                groupingMetadata: {groupingStatus: 'unresolved'},
                groupingResponse: {
                    groupingHint          : buildUnresolvedHint(isolatedId),
                    sessionBindingConflict: buildConflictPayload({
                        requestedSessionId: requestedLabel,
                        savedSessionId    : isolatedId,
                        message           : `Explicit sessionId '${requestedLabel}' ${reason}; saved under isolated session '${isolatedId}'.`
                    })
                },
                evidenceSource  : null
            };
        }

        return {
            sessionId       : normalizedExplicit,
            groupingStatus  : 'explicit',
            groupingMetadata: {},
            groupingResponse: {},
            evidenceSource  : 'explicit'
        };
    }

    if (evidence) {
        const ensured = ensureSessionBinding(db, {...evidence, now, fallbackMap});
        return {
            sessionId       : ensured.sessionId,
            groupingStatus  : 'bound',
            groupingMetadata: {},
            groupingResponse: {},
            evidenceSource  : evidence.evidenceSource
        };
    }

    // AC-2: no call-carried evidence and no explicit id -> isolated opaque id marked unresolved,
    // echoed back as `sessionId` with an actionable continuation hint; never joins a shared transport.
    const isolatedId = crypto.randomUUID();
    return {
        sessionId       : isolatedId,
        groupingStatus  : 'unresolved',
        groupingMetadata: {groupingStatus: 'unresolved'},
        groupingResponse: {
            groupingHint: buildUnresolvedHint(isolatedId)
        },
        evidenceSource  : null
    };
}

/**
 * @summary Resolves the server-owned logical `sessionId` for `add_message` (AC-6 / S1).
 * Uses the same call-carried binding as `add_memory`. Returns `null` without verified evidence so
 * Option C callers keep their owner-validated `originSessionId` instead of a respawned transport id.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @returns {String|null}
 */
export function resolveServerSessionIdForMessage(db, {
    writerKey,
    context = {},
    now = Date.now(),
    fallbackMap
} = {}) {
    const evidence = extractCallEvidence({writerKey, context});
    if (!evidence) return null;

    return ensureSessionBinding(db, {...evidence, now, fallbackMap}).sessionId;
}

/**
 * @summary Read-only logical session lookup for `HealthService` (AC-6 / S1).
 * Returns the bound logical session id when call-carried evidence matches an existing binding, or
 * `null` when unbound. Never mints and never consults turn presence.
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @returns {String|null}
 */
export function resolveLogicalSessionId(db, {
    writerKey,
    context = {},
    fallbackMap
} = {}) {
    const evidence = extractCallEvidence({writerKey, context});
    if (!evidence) return null;

    return lookupSessionBinding(db, {...evidence, fallbackMap})?.sessionId ?? null;
}

/**
 * @summary Resolves the set of logical Memory Core session ids that currently hold a fresh
 * `AGENT_TURN_PRESENCE` interval (AC-4). Used ONLY to defer summarization until quiet, NEVER to
 * attribute a write.
 * @param {Object|null|undefined} db
 * @param {Object} [options]
 * @param {Number|Date|String} [options.now=Date.now()]
 * @returns {Set<String>}
 */
export function getFreshTurnPresenceSessionIds(db, {now = Date.now()} = {}) {
    const active = new Set();
    if (!hasTable(db, 'Nodes')) return active;

    const nowMs = typeof now === 'number' ? now : Date.parse(now);
    if (!Number.isFinite(nowMs)) return active;

    const nowIso = new Date(nowMs).toISOString();
    const rows   = db.prepare(`
        SELECT json_extract(data, '$.properties.agentIdentity') AS agentIdentity,
               json_extract(data, '$.properties.userId')        AS userId,
               json_extract(data, '$.properties.writerKey')     AS writerKey,
               json_extract(data, '$.properties.sessionId')     AS sessionId,
               json_extract(data, '$.properties.freshUntil')    AS freshUntil
        FROM Nodes
        WHERE json_extract(data, '$.label') = 'AGENT_TURN_PRESENCE'
          AND COALESCE(json_extract(data, '$.properties.status'), 'active') = 'active'
          AND COALESCE(json_extract(data, '$.properties.expiresAt'), '9') > ?
    `).all(nowIso);

    for (const row of rows) {
        const freshUntilMs = row.freshUntil ? Date.parse(row.freshUntil) : NaN;
        if (!Number.isFinite(freshUntilMs) || freshUntilMs <= nowMs) continue;

        if (typeof row.sessionId === 'string' && row.sessionId) {
            active.add(row.sessionId);
        }

        const key = normalizeBoundedString(row.writerKey, MAX_WRITER_STAMP_CHARS);
        if (key) {
            const ownerScope = resolveOwnerScope({
                userId             : row.userId,
                agentIdentityNodeId: row.agentIdentity
            });
            const bound = lookupSessionBinding(db, {
                ownerScope,
                harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
                rawKey          : key
            });
            if (bound?.sessionId) {
                active.add(bound.sessionId);
            }
        }
    }

    return active;
}

/**
 * @summary Returns true when `sessionId` currently holds a fresh `AGENT_TURN_PRESENCE` interval.
 * @param {Object|null|undefined} db
 * @param {String} sessionId
 * @param {Object} [options]
 * @param {Number|Date|String} [options.now=Date.now()]
 * @returns {Boolean}
 */
export function hasFreshTurnPresenceForSession(db, sessionId, {now = Date.now()} = {}) {
    if (!sessionId) return false;
    return getFreshTurnPresenceSessionIds(db, {now}).has(sessionId);
}

/**
 * @summary Returns true when `SummarizationJobs.finalized_at` is set for `sessionId`.
 * @param {Object|null|undefined} db
 * @param {String} sessionId
 * @returns {Boolean}
 */
export function isSessionFinalized(db, sessionId) {
    if (!sessionId || !hasColumn(db, 'SummarizationJobs', 'finalized_at')) return false;
    const row = db.prepare('SELECT finalized_at FROM SummarizationJobs WHERE session_id = ? LIMIT 1').get(sessionId);
    return row?.finalized_at != null;
}

/**
 * @summary Returns the set of logical session ids whose `SummarizationJobs.finalized_at` is set.
 * @param {Object|null|undefined} db
 * @returns {Set<String>}
 */
export function getFinalizedSessionIds(db) {
    if (!hasColumn(db, 'SummarizationJobs', 'finalized_at')) return new Set();
    return new Set(
        db.prepare('SELECT session_id FROM SummarizationJobs WHERE finalized_at IS NOT NULL')
            .pluck()
            .all()
    );
}

/**
 * @summary Atomically stamps `SummarizationJobs.finalized_at` for a verified permanent retirement (AC-5 / S3).
 *
 * Idempotent: once `finalized_at` is stamped, repeated deliveries leave the row untouched
 * (`alreadyFinalized: true`), preventing duplicate finalization passes. On first delivery, an
 * interim `completed` summary row is reopened to `pending` with its interim receipt cleared so the
 * final summary captures all latest writes once.
 * @param {Object|null|undefined} db
 * @param {String} sessionId
 * @param {Object} [options]
 * @param {Number} [options.now=Date.now()]
 * @param {Boolean} [options.reopenCompleted=true]
 * @returns {{sessionId: String, finalized: Boolean, alreadyFinalized: Boolean, finalizedAt: Number|null, queuedForFinalSummary: Boolean}}
 */
export function finalizeLogicalSession(db, sessionId, {now = Date.now(), reopenCompleted = true} = {}) {
    if (!sessionId || !hasColumn(db, 'SummarizationJobs', 'finalized_at')) {
        return {sessionId, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false};
    }

    const stamp = Number(now);

    return db.transaction(() => {
        const existing = db.prepare(`
            SELECT status, finalized_at
            FROM SummarizationJobs
            WHERE session_id = ?
            LIMIT 1
        `).get(sessionId);

        if (existing?.finalized_at != null) {
            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : true,
                finalizedAt          : Number(existing.finalized_at),
                queuedForFinalSummary: false
            };
        }

        if (!existing) {
            db.prepare(`
                INSERT INTO SummarizationJobs (session_id, status, lease_token, expires_at, retry_count, finalized_at)
                VALUES (?, 'pending', NULL, NULL, 0, ?)
            `).run(sessionId, stamp);

            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : false,
                finalizedAt          : stamp,
                queuedForFinalSummary: true
            };
        }

        if (existing.status === 'in_progress') {
            db.prepare(`
                UPDATE SummarizationJobs
                SET finalized_at = ?
                WHERE session_id = ? AND finalized_at IS NULL
            `).run(stamp, sessionId);

            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : false,
                finalizedAt          : stamp,
                queuedForFinalSummary: false
            };
        }

        if (existing.status === 'completed' && reopenCompleted) {
            db.prepare(`
                UPDATE SummarizationJobs
                SET status                  = 'pending',
                    lease_token             = NULL,
                    expires_at              = NULL,
                    result_envelope         = NULL,
                    result_encoding         = NULL,
                    result_staged_at        = NULL,
                    result_acknowledged_at  = NULL,
                    result_last_replayed_at = NULL,
                    finalized_at            = ?
                WHERE session_id = ? AND finalized_at IS NULL
            `).run(stamp, sessionId);

            return {
                sessionId,
                finalized            : true,
                alreadyFinalized     : false,
                finalizedAt          : stamp,
                queuedForFinalSummary: true
            };
        }

        db.prepare(`
            UPDATE SummarizationJobs
            SET status       = CASE WHEN status = 'failed' THEN 'pending' ELSE status END,
                lease_token  = CASE WHEN status = 'failed' THEN NULL ELSE lease_token END,
                expires_at   = CASE WHEN status = 'failed' THEN NULL ELSE expires_at END,
                finalized_at = ?
            WHERE session_id = ? AND finalized_at IS NULL
        `).run(stamp, sessionId);

        return {
            sessionId,
            finalized            : true,
            alreadyFinalized     : false,
            finalizedAt          : stamp,
            queuedForFinalSummary: existing.status !== 'completed'
        };
    })();
}

/**
 * @summary Resolves and idempotently finalizes the retired logical session named by a settled
 * sunset handover receipt (`sessionRotation.state === 'completed'`).
 * @param {Object|null|undefined} db
 * @param {Object} options
 * @param {String} options.identity Canonical seat identity (`@<identity>` or bare).
 * @param {String} options.receiptId Handover message node id (`MESSAGE:...`).
 * @param {String|null} [options.fallbackSessionId=null] Fallback `oldSessionId` when the receipt carried no `writerKey`.
 * @param {String|null} [options.excludedSessionId=null] Successor session id that must never be retired by mistake.
 * @param {Number} [options.now=Date.now()]
 * @returns {{sessionId: String|null, finalized: Boolean, alreadyFinalized: Boolean, finalizedAt: Number|null, queuedForFinalSummary: Boolean, reason?: String}}
 */
export function retireSessionFromSettledSunsetReceipt(db, {
    identity,
    receiptId,
    fallbackSessionId = null,
    excludedSessionId = null,
    now = Date.now()
} = {}) {
    if (!hasTable(db, 'Nodes') || !receiptId) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'missing-receipt'};
    }

    const ownerScope = normalizeIdentityToken(identity);
    const row        = db.prepare('SELECT data FROM Nodes WHERE id = ? LIMIT 1').get(receiptId);
    if (!row?.data) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'receipt-not-found'};
    }

    let props;
    try {
        props = JSON.parse(row.data)?.properties || {};
    } catch {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'corrupt-receipt'};
    }

    const fromOwner = normalizeIdentityToken(props.from);
    const toOwner   = normalizeIdentityToken(props.to);

    if (!fromOwner || fromOwner !== toOwner || (ownerScope && fromOwner !== ownerScope)) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'owner-mismatch'};
    }

    if (!hasConceptTag(props.taggedConcepts, SUNSET_HANDOVER_TAG)) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'not-sunset-handover'};
    }

    if (props.sessionRotation?.state !== 'completed') {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'receipt-not-settled'};
    }

    const effectiveOwner = ownerScope || fromOwner;
    let targetSessionId  = null;

    const receiptWriterKey = normalizeBoundedString(props.writerKey, MAX_WRITER_STAMP_CHARS);
    if (receiptWriterKey) {
        targetSessionId = lookupSessionBinding(db, {
            ownerScope      : effectiveOwner,
            harnessNamespace: HARNESS_NAMESPACES.WRITER_KEY,
            rawKey          : receiptWriterKey
        })?.sessionId ?? null;
    }

    if (!targetSessionId) {
        const candidate = normalizeBoundedString(
            props.originSessionId || props.sessionRotation?.oldSessionId || fallbackSessionId,
            MAX_WRITER_STAMP_CHARS
        );
        if (candidate && candidate !== excludedSessionId) {
            if (validateExplicitSessionOwnership(db, {
                ownerScope            : effectiveOwner,
                sessionId             : candidate,
                includeUnboundMemories: true
            }).ok) {
                targetSessionId = candidate;
            }
        }
    }

    if (!targetSessionId || targetSessionId === excludedSessionId) {
        return {sessionId: null, finalized: false, alreadyFinalized: false, finalizedAt: null, queuedForFinalSummary: false, reason: 'session-unresolved'};
    }

    return finalizeLogicalSession(db, targetSessionId, {now});
}
