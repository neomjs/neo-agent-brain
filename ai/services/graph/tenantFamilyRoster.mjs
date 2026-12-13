import fs                    from 'node:fs';
import AiConfig              from '../../config.mjs';
import {disclosedFamiliesOf} from './disclosedModelFamilies.mjs';
import {
    applyOutsideRepairVerdict,
    evaluateOutsideRepairCommits,
    isKnownModelFamily,
    normalizeCommitActor as normalizeFamilyActor,
    partitionOutsideApprovals,
    resolveOutsideCrossFamilyBoolean
} from './outsideCommitRepair.mjs';

export {normalizeFamilyActor};

/**
 * @module ai/services/graph/tenantFamilyRoster
 * @summary Operator-owned Option D tenant-roster family reader and temporal resolver.
 *
 * Replaces the Class-9 signed `identityPublication` + `SubjectBinding` stack with one
 * tenant-configured roster keyed by stable provider identity (`provider`, `providerBaseUrl`,
 * `providerUserId`), with `formerLogins` as bounded lookup aids that never let a reused login
 * steal another account's history. Supports initial family, dated rotations (`effectiveAt`),
 * targeted retroactive corrections (`targetId`), explicit `'unknown'` seats, `current`, `asOf`,
 * and `[start, end]` `intervalUnion`, plus the boot/admission boundary for Auth/Transport.
 */

const
    DEFAULT_PROVIDER          = 'github',
    DEFAULT_PROVIDER_BASE_URL = 'https://api.github.com',
    FAMILY_PATTERN            = /^[a-z0-9][a-z0-9._-]{0,63}$/,
    MEMBER_ASSOCIATIONS       = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']),
    VALID_REVIEW_STATES       = new Set(['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

/** @summary Parses a timestamp (epoch ms, ISO string, or Date) without coercing absent values. */
function parseTimestamp(value) {
    const time = typeof value === 'number' ? value
        : typeof value === 'string' && value.trim().length > 0 ? Date.parse(value)
            : value instanceof Date ? value.getTime() : NaN;
    return Number.isSafeInteger(time) && time >= 0 && !Object.is(time, -0) && Number.isFinite(new Date(time).getTime())
        ? time
        : null;
}

/** @summary Checks a non-empty trimmed string free of ASCII control characters. */
function isCleanText(value) {
    return typeof value === 'string' && value.length > 0 && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** @summary Normalizes a family label to lowercase; accepts concrete family tokens or `'unknown'`. */
function normalizeFamilyValue(value) {
    if (typeof value !== 'string') return null;
    const lower = value.trim().toLowerCase();
    return FAMILY_PATTERN.test(lower) ? lower : null;
}

/** @summary Normalizes a provider base URL by removing trailing slashes after URL validation. */
function normalizeBaseUrl(value) {
    if (!isCleanText(value)) return null;
    try {
        const parsed = new URL(value);
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
        return parsed.origin + parsed.pathname.replace(/\/+$/, '');
    } catch {
        return null;
    }
}

/** @summary Normalizes a stable provider user id into a canonical non-empty string. */
function normalizeProviderUserId(value) {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
    }
    return isCleanText(value) ? value : null;
}

/** @summary Normalizes a bare login handle (`@`-stripped, lowercase) for lookup keys. */
function normalizeBareLogin(value) {
    if (!isCleanText(value)) return null;
    const bare = value.replace(/^@+/, '').trim().toLowerCase();
    return bare.length > 0 && !/[\s:/]/.test(bare) ? bare : null;
}

/** @summary Builds the canonical lookup key for a stable provider subject. */
function subjectKey(provider, providerBaseUrl, providerUserId) {
    return `${provider}\0${providerBaseUrl}\0${providerUserId}`;
}

/** @summary Deep-freezes a derived result object without mutating caller inputs. */
function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }
    return value;
}

/**
 * @summary Parses an unambiguous `@handle` self-id anchor from an `Authored by ...` PR body line.
 * @param {String} body Original PR body text.
 * @returns {String|null} One literal `@handle`, or `null` for absent/ambiguous declarations.
 */
export function parseBoundSelfIdKey(body) {
    if (typeof body !== 'string') return null;
    const keys = new Set();
    for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith('Authored by ')) continue;
        for (const match of line.matchAll(/(?:\s|\()(@[A-Za-z0-9][A-Za-z0-9._-]*)(?=$|[\s),;])/g)) {
            keys.add(match[1]);
        }
    }
    return keys.size === 1 ? [...keys][0] : null;
}

/**
 * @summary Validates one tenant-roster JSON document and builds immutable per-seat timelines and indexes.
 * @param {Object} rawRoster Operator-owned tenant roster (`{version: 1, seats: [...]}`).
 * @returns {Readonly<Object>} Validated compiled roster with subject, identity, login, and former-login indexes.
 */
export function validateTenantFamilyRoster(rawRoster) {
    if (!rawRoster || typeof rawRoster !== 'object' || Array.isArray(rawRoster)) {
        throw new Error('Tenant family roster must be an object.');
    }
    if (rawRoster.version !== 1 || !Array.isArray(rawRoster.seats)) {
        throw new Error('Tenant family roster requires version 1 and a seats array.');
    }

    const
        seats        = [],
        bySubject    = new Map(),
        byIdentity   = new Map(),
        byLogin      = new Map(),
        formerOwners = new Map();

    for (const rawSeat of rawRoster.seats) {
        if (!rawSeat || typeof rawSeat !== 'object' || Array.isArray(rawSeat)) {
            throw new Error('Tenant family roster seat entry must be an object.');
        }

        const
            identityId      = isCleanText(rawSeat.identityId) && rawSeat.identityId.startsWith('@') ? rawSeat.identityId : null,
            provider        = rawSeat.provider === undefined ? DEFAULT_PROVIDER : (isCleanText(rawSeat.provider) ? rawSeat.provider.toLowerCase() : null),
            providerBaseUrl = rawSeat.providerBaseUrl === undefined ? DEFAULT_PROVIDER_BASE_URL : normalizeBaseUrl(rawSeat.providerBaseUrl),
            providerUserId  = normalizeProviderUserId(rawSeat.providerUserId),
            login           = rawSeat.login === undefined ? normalizeBareLogin(identityId) : normalizeBareLogin(rawSeat.login),
            initialFamily   = normalizeFamilyValue(rawSeat.initialFamily),
            initialSince    = rawSeat.initialSince === undefined ? 0 : parseTimestamp(rawSeat.initialSince),
            initialFamilyId = rawSeat.initialFamilyId === undefined ? 'init' : (isCleanText(rawSeat.initialFamilyId) ? rawSeat.initialFamilyId : null),
            initialModel    = rawSeat.initialModel === undefined || rawSeat.initialModel === null ? null
                : (isCleanText(rawSeat.initialModel) ? rawSeat.initialModel : undefined);

        if (!identityId || !provider || !providerBaseUrl || !providerUserId || !login ||
            !initialFamily || initialSince === null || !initialFamilyId || initialModel === undefined) {
            throw new Error(`Malformed tenant family roster seat entry for '${rawSeat.identityId ?? rawSeat.providerUserId ?? 'unknown'}'.`);
        }

        const
            idKey   = identityId.toLowerCase(),
            subjKey = subjectKey(provider, providerBaseUrl, providerUserId);

        if (byIdentity.has(idKey) || bySubject.has(subjKey) || byLogin.has(login)) {
            throw new Error(`Duplicate seat identity, login, or providerUserId in tenant family roster (${identityId}).`);
        }

        const formerLogins = [];
        if (rawSeat.formerLogins !== undefined) {
            if (!Array.isArray(rawSeat.formerLogins)) throw new Error(`Seat '${identityId}' formerLogins must be an array.`);
            const seenFormer = new Set();
            for (const rawFormer of rawSeat.formerLogins) {
                const former = normalizeBareLogin(rawFormer);
                if (!former) throw new Error(`Seat '${identityId}' has invalid formerLogin entry.`);
                if (former !== login && !seenFormer.has(former)) {
                    seenFormer.add(former);
                    formerLogins.push(former);
                }
            }
        }

        const rawRotations = rawSeat.rotations === undefined ? [] : rawSeat.rotations;
        if (!Array.isArray(rawRotations)) throw new Error(`Seat '${identityId}' rotations must be an array.`);

        const segmentMap = new Map();
        const segments   = [{
            id    : initialFamilyId,
            since : initialSince,
            until : null,
            family: initialFamily,
            model : initialModel
        }];
        segmentMap.set(initialFamilyId, segments[0]);

        for (const rawRot of rawRotations) {
            if (!rawRot || typeof rawRot !== 'object' || Array.isArray(rawRot)) {
                throw new Error(`Seat '${identityId}' rotation must be an object.`);
            }
            const
                rotId       = isCleanText(rawRot.id) ? rawRot.id : null,
                effectiveAt = parseTimestamp(rawRot.effectiveAt),
                rotFamily   = normalizeFamilyValue(rawRot.family),
                rotModel    = rawRot.model === undefined || rawRot.model === null ? null
                    : (isCleanText(rawRot.model) ? rawRot.model : undefined),
                prev        = segments[segments.length - 1];

            if (!rotId || segmentMap.has(rotId) || effectiveAt === null || effectiveAt <= prev.since || !rotFamily || rotModel === undefined) {
                throw new Error(`Seat '${identityId}' has invalid or out-of-order rotation '${rawRot.id ?? ''}'.`);
            }
            prev.until = effectiveAt;
            const seg = {id: rotId, since: effectiveAt, until: null, family: rotFamily, model: rotModel};
            segments.push(seg);
            segmentMap.set(rotId, seg);
        }

        const rawCorrections = rawSeat.corrections === undefined ? [] : rawSeat.corrections;
        if (!Array.isArray(rawCorrections)) throw new Error(`Seat '${identityId}' corrections must be an array.`);

        const correctionIds = new Set();
        for (const rawCorr of rawCorrections) {
            if (!rawCorr || typeof rawCorr !== 'object' || Array.isArray(rawCorr)) {
                throw new Error(`Seat '${identityId}' correction must be an object.`);
            }
            const
                corrId     = isCleanText(rawCorr.id) ? rawCorr.id : null,
                targetId   = isCleanText(rawCorr.targetId) ? rawCorr.targetId : null,
                corrFamily = normalizeFamilyValue(rawCorr.family),
                corrModel  = rawCorr.model === undefined ? undefined
                    : rawCorr.model === null ? null
                        : (isCleanText(rawCorr.model) ? rawCorr.model : NaN);

            if (!corrId || correctionIds.has(corrId) || !targetId || !segmentMap.has(targetId) || !corrFamily || Number.isNaN(corrModel)) {
                throw new Error(`Seat '${identityId}' has invalid correction '${rawCorr.id ?? ''}'.`);
            }
            correctionIds.add(corrId);
            const target = segmentMap.get(targetId);
            target.family = corrFamily;
            if (corrModel !== undefined) target.model = corrModel;
        }

        const compiledSeat = deepFreeze({
            identityId,
            provider,
            providerBaseUrl,
            providerUserId,
            login,
            formerLogins,
            initialSince,
            segments
        });

        seats.push(compiledSeat);
        byIdentity.set(idKey, compiledSeat);
        bySubject.set(subjKey, compiledSeat);
        byLogin.set(login, compiledSeat);
        for (const former of formerLogins) {
            if (!formerOwners.has(former)) formerOwners.set(former, []);
            formerOwners.get(former).push(compiledSeat);
        }
    }

    return Object.freeze({
        version: 1,
        seats  : Object.freeze(seats),
        bySubject,
        byIdentity,
        byLogin,
        formerOwners
    });
}

/**
 * @summary Reads and validates the operator-owned tenant family roster from tenant configuration.
 * Reads `AiConfig.auth.tenantFamilyRosterPath` at the use site when `rosterPath` is omitted.
 * @param {Object} [options]
 * @param {String} [options.rosterPath] Explicit roster JSON file path (tests / isolated fixtures).
 * @param {Object} [options.aiConfig] Optional resolved ConfigProvider for explicit boot boundaries.
 * @returns {Readonly<Object>} Qualified `{state: 'available', roster, rosterPath}` or `{state: 'unavailable', code, reason}`.
 */
export function readTenantFamilyRosterSource({rosterPath, aiConfig} = {}) {
    const rawPath = rosterPath !== undefined ? rosterPath
        : aiConfig ? aiConfig.auth.tenantFamilyRosterPath
            : AiConfig.auth.tenantFamilyRosterPath;

    const trimmedPath = typeof rawPath === 'string' ? rawPath.trim() : '';
    if (!trimmedPath) {
        return Object.freeze({
            state     : 'unavailable',
            code      : 'tenant-roster-unconfigured',
            reason    : 'No tenant family roster path is configured.',
            rosterPath: null
        });
    }

    let text;
    try {
        text = fs.readFileSync(trimmedPath, 'utf8');
    } catch (error) {
        const missing = error?.code === 'ENOENT';
        return Object.freeze({
            state     : 'unavailable',
            code      : missing ? 'tenant-roster-missing' : 'tenant-roster-unreadable',
            reason    : missing ? `Tenant family roster file not found at '${trimmedPath}'.` : `Could not read tenant family roster at '${trimmedPath}'.`,
            rosterPath: trimmedPath
        });
    }

    try {
        const parsed = JSON.parse(text);
        validateTenantFamilyRoster(parsed);
        return Object.freeze({
            state     : 'available',
            code      : null,
            reason    : null,
            roster    : parsed,
            rosterPath: trimmedPath
        });
    } catch (error) {
        return Object.freeze({
            state     : 'unavailable',
            code      : 'tenant-roster-invalid',
            reason    : error?.message || 'Tenant family roster JSON is invalid.',
            rosterPath: trimmedPath
        });
    }
}

/**
 * @summary Evaluates one compiled seat's family at an instant `time`.
 * @param {Object} seat Compiled seat record.
 * @param {Number} time Epoch milliseconds.
 * @returns {{family: String|null, status: String, state: String, explicitUnknown: Boolean, reason: String|null, code: String|null}}
 * @private
 */
function seatFamilyAt(seat, time) {
    if (time < seat.initialSince) {
        return {family: null, status: 'unknown', state: 'before-initial-since', explicitUnknown: false, reason: 'before-initial-since', code: 'family-before-initial-since'};
    }
    for (const seg of seat.segments) {
        if (time >= seg.since && (seg.until === null || time < seg.until)) {
            if (seg.family === 'unknown') {
                return {family: 'unknown', status: 'unknown', state: 'explicit-unknown', explicitUnknown: true, reason: 'explicit-unknown', code: 'family-explicit-unknown'};
            }
            return {family: seg.family, status: 'classified', state: 'classified', explicitUnknown: false, reason: null, code: null};
        }
    }
    return {family: null, status: 'unknown', state: 'seat-absent', explicitUnknown: false, reason: 'seat-absent', code: 'family-seat-absent'};
}

/**
 * @summary Computes the sorted union of families active for one compiled seat across `[start, end]`.
 * @param {Object} seat Compiled seat record.
 * @param {Number} start Inclusive start epoch ms.
 * @param {Number} end Inclusive end epoch ms.
 * @returns {{status: String, families: String[], explicitUnknown: Boolean, reason: String|null, code: String|null}}
 * @private
 */
function seatFamiliesDuring(seat, start, end) {
    if (start < seat.initialSince) {
        return {status: 'unknown', families: [], explicitUnknown: false, reason: 'before-initial-since', code: 'family-before-initial-since'};
    }
    const families = new Set();
    for (const seg of seat.segments) {
        if (seg.since <= end && (seg.until === null || seg.until > start)) {
            if (seg.family === 'unknown') {
                return {status: 'unknown', families: [], explicitUnknown: true, reason: 'explicit-unknown', code: 'family-explicit-unknown'};
            }
            families.add(seg.family);
        }
    }
    if (families.size === 0) {
        return {status: 'unknown', families: [], explicitUnknown: false, reason: 'seat-absent', code: 'family-seat-absent'};
    }
    return {status: 'classified', families: [...families].sort(), explicitUnknown: false, reason: null, code: null};
}

/**
 * @summary Creates one detached Option D temporal family resolver over a validated tenant roster.
 * @param {Object} [options]
 * @param {Object} [options.source] Qualified source `{state: 'available', roster}` or unavailability.
 * @param {String} [options.provider='github'] Auth provider scope for actor lookups.
 * @param {String} [options.providerBaseUrl='https://api.github.com'] Provider API base URL for actor lookups.
 * @param {Date|String|Number} [options.observedAt=Date.now()] Evaluation instant; history is not projected past it.
 * @returns {Readonly<Object>} Current, historical (`asOf`), interval (`intervalUnion`), PR verdict, pair, and open-work adapters.
 */
export function createTenantFamilyResolver({
    source,
    provider        = DEFAULT_PROVIDER,
    providerBaseUrl = DEFAULT_PROVIDER_BASE_URL,
    observedAt      = Date.now()
} = {}) {
    const
        observationTime = parseTimestamp(observedAt),
        baseUrl         = normalizeBaseUrl(providerBaseUrl),
        providerKey     = isCleanText(provider) ? provider.toLowerCase() : null;

    let compiled = null;
    let metadata = {
        sourceState: 'unavailable',
        code       : source?.code ?? 'tenant-roster-unavailable',
        reason     : source?.reason ?? null,
        version    : null,
        rosterPath : source?.rosterPath ?? null
    };

    if (source?.state === 'available') {
        if (observationTime === null || !baseUrl || !providerKey) {
            metadata = {...metadata, code: 'family-context-invalid', reason: 'Invalid observation time or provider base URL.'};
        } else {
            try {
                compiled = validateTenantFamilyRoster(source.roster);
                metadata = {
                    sourceState: 'available',
                    code       : null,
                    reason     : null,
                    version    : compiled.version,
                    rosterPath : source.rosterPath ?? null
                };
            } catch (error) {
                compiled = null;
                metadata = {...metadata, code: 'tenant-roster-invalid', reason: error?.message || 'Invalid tenant family roster.'};
            }
        }
    }

    /** @summary Looks up a seat strictly by stable provider user ID; never lets a reused login match a different ID. */
    const seatForActor = actor => {
        if (!compiled) return {seat: null, reason: metadata.code, code: metadata.code};
        const normalized = normalizeFamilyActor(actor);
        if (!normalized.databaseId) {
            return {seat: null, normalized, reason: 'actor-unbound', code: 'family-actor-unbound'};
        }
        const seat = compiled.bySubject.get(subjectKey(providerKey, baseUrl, normalized.databaseId)) ?? null;
        return seat
            ? {seat, normalized, reason: null, code: null}
            : {seat: null, normalized, reason: 'seat-absent', code: 'family-seat-absent'};
    };

    /** @summary Looks up a seat by canonical identityId, current login, or unambiguous unused formerLogin aid. */
    const seatForIdentity = identityOrLogin => {
        if (!compiled) return {seat: null, reason: metadata.code, code: metadata.code};
        if (!isCleanText(identityOrLogin)) {
            return {seat: null, reason: 'invalid-identity', code: 'family-identity-invalid'};
        }
        const lower = identityOrLogin.toLowerCase();
        const byId  = compiled.byIdentity.get(lower);
        if (byId) return {seat: byId, reason: null, code: null};

        const bare = normalizeBareLogin(identityOrLogin);
        if (!bare) return {seat: null, reason: 'invalid-identity', code: 'family-identity-invalid'};

        const byCurrentLogin = compiled.byLogin.get(bare);
        if (byCurrentLogin) return {seat: byCurrentLogin, reason: null, code: null};

        const formerCandidates = compiled.formerOwners.get(bare) ?? [];
        if (formerCandidates.length === 1) {
            return {seat: formerCandidates[0], reason: null, code: null};
        }
        if (formerCandidates.length > 1) {
            return {seat: null, reason: 'ambiguous-login', code: 'family-ambiguous-login'};
        }
        return {seat: null, reason: 'seat-absent', code: 'family-seat-absent'};
    };

    /** @summary Resolves either a provider actor object or an identity string to its compiled seat record. */
    const resolveTarget = target => {
        if (typeof target === 'string') return {kind: 'identity', ...seatForIdentity(target)};
        if (target && typeof target === 'object') {
            if (target.databaseId != null || target.providerUserId != null) {
                const actor = {
                    ...target,
                    __typename: target.__typename ?? 'User',
                    databaseId: target.databaseId ?? target.providerUserId
                };
                return {kind: 'actor', ...seatForActor(actor)};
            }
            if (typeof target.identityId === 'string') return {kind: 'identity', ...seatForIdentity(target.identityId)};
            if (typeof target.login === 'string') return {kind: 'actor', ...seatForActor(target)};
        }
        return {kind: 'unknown', seat: null, reason: 'invalid-identity', code: 'family-identity-invalid'};
    };

    /** @summary Evaluates one seat's family at `at`, preserving unavailable vs explicit-unknown vs absent distinctions. */
    const asOf = (target, at = observationTime) => {
        const
            time       = parseTimestamp(at),
            normalized = target && typeof target === 'object' ? normalizeFamilyActor(target) : {databaseId: null, login: null},
            identityId = typeof target === 'string' ? target : (target?.identityId ?? null);

        if (metadata.sourceState !== 'available') {
            return deepFreeze({
                ...metadata,
                ...normalized,
                identityId,
                family         : null,
                status         : 'unavailable',
                state          : 'unavailable',
                explicitUnknown: false,
                classified     : false,
                source         : 'tenant-roster',
                reason         : metadata.reason ?? metadata.code,
                code           : metadata.code
            });
        }
        if (time === null || time > observationTime) {
            return deepFreeze({
                ...metadata,
                ...normalized,
                identityId,
                family         : null,
                status         : 'unavailable',
                state          : 'unavailable',
                explicitUnknown: false,
                classified     : false,
                source         : 'tenant-roster',
                reason         : 'time-unavailable',
                code           : 'family-time-unavailable'
            });
        }

        const lookup = resolveTarget(target);
        if (!lookup.seat) {
            return deepFreeze({
                ...metadata,
                ...(lookup.normalized ?? normalized),
                identityId,
                family         : null,
                status         : 'unknown',
                state          : lookup.reason,
                explicitUnknown: false,
                classified     : false,
                source         : 'tenant-roster',
                reason         : lookup.reason,
                code           : lookup.code
            });
        }

        const outcome = seatFamilyAt(lookup.seat, time);
        return deepFreeze({
            ...metadata,
            ...(lookup.normalized ?? normalized),
            identityId     : lookup.seat.identityId,
            family         : outcome.family,
            status         : outcome.status,
            state          : outcome.state,
            explicitUnknown: outcome.explicitUnknown,
            classified     : outcome.status === 'classified',
            source         : 'tenant-roster',
            reason         : outcome.reason,
            code           : outcome.code
        });
    };

    /** @summary Evaluates one seat's current family at this resolver's `observedAt` instant. */
    const current = target => asOf(target, observationTime);

    /** @summary Computes the sorted union of families active for one target across `[start, end]`. */
    const intervalUnion = (target, start, end = observationTime) => {
        const startMs = parseTimestamp(start), endMs = parseTimestamp(end);
        if (metadata.sourceState !== 'available') {
            return deepFreeze({...metadata, status: 'unavailable', families: [], explicitUnknown: false, reason: metadata.reason ?? metadata.code, code: metadata.code});
        }
        if (startMs === null || endMs === null || startMs > endMs || endMs > observationTime) {
            return deepFreeze({...metadata, status: 'unavailable', families: [], explicitUnknown: false, reason: 'time-unavailable', code: 'family-time-unavailable'});
        }
        const lookup = resolveTarget(target);
        if (!lookup.seat) {
            return deepFreeze({...metadata, status: 'unknown', families: [], explicitUnknown: false, reason: lookup.reason, code: lookup.code});
        }
        const union = seatFamiliesDuring(lookup.seat, startMs, endMs);
        return deepFreeze({...metadata, identityId: lookup.seat.identityId, ...union});
    };

    /** @summary Classifies one forge actor strictly by stable provider user ID at instant `at`. */
    const classifyActor = (actor, at = observationTime) => {
        const normalized = normalizeFamilyActor(actor);
        if (metadata.sourceState !== 'available') return asOf(normalized, at);
        if (!normalized.databaseId) {
            return deepFreeze({
                ...metadata,
                ...normalized,
                identityId     : null,
                family         : null,
                status         : 'unknown',
                state          : 'actor-unbound',
                explicitUnknown: false,
                classified     : false,
                source         : 'tenant-roster',
                reason         : 'actor-unbound',
                code           : 'family-actor-unbound'
            });
        }
        return asOf(normalized, at);
    };

    /** @summary Charges a submitted review to its author's family at `review.submittedAt`. */
    const classifyReviewer = review => classifyActor(review?.author, parseTimestamp(review?.submittedAt));

    /** @summary Groups submitted reviews by historical family while retaining every unclassified row. */
    const groupReviews = (reviews = []) => {
        const byFamily = Object.create(null), unclassified = [];
        if (!Array.isArray(reviews)) {
            return deepFreeze({
                ...metadata,
                code        : 'review-history-unavailable',
                byFamily,
                unclassified: [{login: null, state: 'unavailable', code: 'review-history-unavailable'}]
            });
        }
        for (const review of reviews) {
            const result = classifyReviewer(review);
            if (result.classified) byFamily[result.family] = (byFamily[result.family] ?? 0) + 1;
            else unclassified.push({login: result.login, state: result.state, code: result.code});
        }
        return deepFreeze({...metadata, byFamily, unclassified});
    };

    /** @summary Resolves PR author interval union, outside repair/disclosure rules, and cross-family approvals. */
    const resolveVerdict = (pr = {}) => {
        if (!pr || typeof pr !== 'object') pr = {};
        const
            opener     = normalizeFamilyActor(pr.author),
            openerSeat = seatForActor(opener).seat,
            selfId     = Object.hasOwn(pr, 'selfIdIdentityKey') ? pr.selfIdIdentityKey : parseBoundSelfIdKey(pr.body),
            selfSeat   = typeof selfId === 'string' && /^@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(selfId)
                ? seatForIdentity(selfId).seat : null,
            outside    = !openerSeat && !selfSeat && typeof pr.authorAssociation === 'string' &&
                !MEMBER_ASSOCIATIONS.has(pr.authorAssociation);

        const result = {
            ...metadata,
            qualified                : false,
            authorFamily             : null,
            authorFamilies           : [],
            outside,
            authorLogin              : selfSeat ? selfSeat.login : opener.login,
            disclosureTruncated      : outside && Boolean(pr.disclosureTruncated),
            approvingFamilies        : [],
            excludedApprovers        : [],
            repairAuthorIds          : [],
            repairAuthorLogins       : [],
            repairAuthorFamilies     : [],
            repairEvidenceUnavailable: false,
            staleApprovers           : [],
            unclassifiedApprovers    : [],
            approvalsTruncated       : Boolean(pr.approvalsTruncated),
            crossFamily              : null
        };
        const refuse = code => deepFreeze({...result, code});

        if (metadata.sourceState !== 'available') return deepFreeze(result);
        if (!opener.databaseId) return refuse('family-actor-unbound');

        const createdAt = parseTimestamp(pr.createdAt);
        if (createdAt === null || createdAt > observationTime) return refuse('author-family-unclassified');

        let repairFailureCode = null;
        if (outside) {
            const disclosed = pr.disclosedFamilies ?? disclosedFamiliesOf(pr);
            if (!Array.isArray(disclosed) || disclosed.some(family => !isKnownModelFamily(family))) {
                return refuse('author-disclosure-unavailable');
            }
            const
                repair   = evaluateOutsideRepairCommits({
                    assistanceReceipts         : pr.assistanceReceipts ?? [],
                    assistanceReceiptsTruncated: Boolean(pr.assistanceReceiptsTruncated),
                    commits                    : pr.commits,
                    commitsComplete            : pr.commitsComplete === true,
                    commitsTotalCount          : pr.commitsTotalCount ?? null,
                    headRefOid                 : pr.headRefOid ?? null,
                    mode                       : 'admitted',
                    opener,
                    resolveActorIdentity       : (actor, commit) => {
                        const commitTime = parseTimestamp(commit?.committedDate ?? commit?.authoredDate);
                        const classified = classifyActor(actor, commitTime);
                        return {
                            classified: classified.classified,
                            code      : classified.code ?? 'repair-author-family-unclassified',
                            family    : classified.family,
                            id        : classified.databaseId,
                            login     : classified.login
                        };
                    }
                }),
                unpacked = applyOutsideRepairVerdict(repair, disclosed);

            result.repairEvidenceUnavailable = unpacked.repairEvidenceUnavailable;
            repairFailureCode                = unpacked.repairEvidenceCode;
            result.repairAuthorIds           = unpacked.repairAuthorIds;
            result.repairAuthorLogins        = unpacked.repairAuthorLogins;
            result.repairAuthorFamilies      = unpacked.repairAuthorFamilies;
            result.authorFamilies            = unpacked.authorFamilies;
        } else {
            if (!openerSeat) return refuse('author-family-unclassified');
            const authors  = new Set([openerSeat, ...(selfSeat ? [selfSeat] : [])]);
            const families = new Set();
            for (const seat of authors) {
                const interval = seatFamiliesDuring(seat, createdAt, observationTime);
                if (interval.status !== 'classified') return refuse('author-family-unclassified');
                interval.families.forEach(family => families.add(family));
            }
            result.authorFamilies = [...families].sort();
        }

        result.authorFamily = result.authorFamilies.join(', ') || null;
        if (!Array.isArray(pr.reviews) || pr.reviews.some(review => !review || !VALID_REVIEW_STATES.has(review.state))) {
            return refuse('approval-history-unavailable');
        }

        const approvals = pr.reviews
            .filter(review => review?.state === 'APPROVED')
            .map(review => ({...classifyReviewer(review), commit: review?.commit, oid: review?.oid}));

        if (approvals.length === 0) {
            return result.approvalsTruncated
                ? refuse('approval-history-unavailable')
                : deepFreeze({...result, qualified: true, code: null, crossFamily: false});
        }

        const {eligible: eligibleApprovals, excludedApprovers, staleApprovers} = partitionOutsideApprovals(approvals, {
            outside,
            headRefOid     : pr.headRefOid ?? null,
            repairAuthorIds: result.repairAuthorIds,
            getId          : review => review.databaseId,
            getLogin       : review => review.login
        });
        result.excludedApprovers = excludedApprovers;
        result.staleApprovers    = staleApprovers;

        if (eligibleApprovals.length === 0) {
            return result.approvalsTruncated
                ? refuse('approval-history-unavailable')
                : deepFreeze({...result, qualified: true, code: null, crossFamily: false});
        }

        result.approvingFamilies     = [...new Set(eligibleApprovals.filter(review => review.classified).map(review => review.family))].sort();
        result.unclassifiedApprovers = eligibleApprovals.filter(review => !review.classified).map(review => review.login).filter(Boolean);
        if (!result.approvingFamilies.length) return refuse('approval-family-unclassified');

        const crossFamily = resolveOutsideCrossFamilyBoolean({
            eligibleCount    : eligibleApprovals.length,
            approvalsCount   : approvals.length,
            authorFamilies   : result.authorFamilies,
            approvingFamilies: result.approvingFamilies,
            repairAuthorIds  : result.repairAuthorIds
        });
        if (crossFamily === false && result.approvalsTruncated) return refuse('approval-history-unavailable');
        if (crossFamily !== false && result.disclosureTruncated) return refuse('author-disclosure-unavailable');
        if (crossFamily !== false && result.repairEvidenceUnavailable) return refuse(repairFailureCode ?? 'repair-commit-history-unavailable');

        return deepFreeze({...result, qualified: true, code: null, crossFamily});
    };

    /** @summary Classifies one canonical `@identity` (or unambiguous formerLogin aid) at instant `at`. */
    const classifyIdentity = (identityId, at = observationTime) => {
        if (typeof identityId !== 'string') return asOf(null, at);
        return asOf(identityId, at);
    };

    /** @summary Classifies two identities from this single coherent observation for cross-family checks. */
    const classifyPair = (firstIdentityId, secondIdentityId, at = observationTime) => {
        const
            first  = classifyIdentity(firstIdentityId, at),
            second = classifyIdentity(secondIdentityId, at);
        return deepFreeze({
            ...metadata,
            first,
            second,
            distinct: Boolean(first.classified && second.classified && first.family !== second.family)
        });
    };

    /**
     * @summary Projects the roster at `at` into `{seatFamilies, unclassifiedSeats}` for `fleetOpenWorkSource` /
     * `outsideCommitRepair`, preserving the unavailable-evidence vs explicit-`unknown` vs known-family 3-way split.
     * @param {Date|String|Number} [at=observationTime]
     * @returns {Readonly<{sourceState: String, code: String|null, seatFamilies: Object<String,String>|null, unclassifiedSeats: String[]|null}>}
     */
    const toSeatFamilyMaps = (at = observationTime) => {
        const time = parseTimestamp(at);
        if (metadata.sourceState !== 'available' || !compiled || time === null || time > observationTime) {
            return deepFreeze({
                sourceState      : 'unavailable',
                code             : metadata.sourceState !== 'available' ? metadata.code : 'family-time-unavailable',
                seatFamilies     : null,
                unclassifiedSeats: null
            });
        }
        const seatFamilies = {}, unclassifiedSeats = [];
        for (const seat of compiled.seats) {
            const outcome = seatFamilyAt(seat, time);
            if (outcome.status === 'classified') seatFamilies[seat.identityId] = outcome.family;
            else if (outcome.explicitUnknown) unclassifiedSeats.push(seat.identityId);
        }
        return deepFreeze({sourceState: 'available', code: null, seatFamilies, unclassifiedSeats});
    };

    return Object.freeze({
        ...metadata,
        asOf,
        classifyActor,
        classifyIdentity,
        classifyPair,
        classifyReviewer,
        current,
        groupReviews,
        intervalUnion,
        resolveVerdict,
        toSeatFamilyMaps
    });
}

/**
 * @summary Validates and installs the Option D tenant-roster boot/admission boundary for Auth/Transport.
 * Performs zero Ed25519 signature checks and keeps provider admission independent of family configuration.
 * @param {Object} [options]
 * @param {Object} [options.aiConfig] Resolved ConfigProvider at the caller's boot boundary.
 * @param {Object|null} [options.tenantFamilyRoster=null] Optional explicit boundary `{roster?, rosterPath?, readSource?}`.
 * @returns {Readonly<Object>} Detached boot boundary exposing `readSource()` and `createResolver(opts)`.
 */
export function resolveTenantFamilyBoundary({aiConfig, tenantFamilyRoster = null} = {}) {
    if (tenantFamilyRoster !== null && tenantFamilyRoster !== undefined) {
        if (typeof tenantFamilyRoster !== 'object' || Array.isArray(tenantFamilyRoster)) {
            throw new Error('AuthService: tenantFamilyRoster boundary must be an object or null.');
        }

        if (typeof tenantFamilyRoster.readSource === 'function') {
            const readSource = () => tenantFamilyRoster.readSource();
            return Object.freeze({
                configured    : true,
                rosterPath    : null,
                readSource,
                createResolver: opts => createTenantFamilyResolver({source: readSource(), ...opts})
            });
        }

        if (Object.hasOwn(tenantFamilyRoster, 'roster') && tenantFamilyRoster.roster !== null) {
            // Validate detached roster up front so malformed explicit boot config fails loud.
            const detached = JSON.parse(JSON.stringify(tenantFamilyRoster.roster));
            validateTenantFamilyRoster(detached);
            const source = Object.freeze({state: 'available', code: null, reason: null, roster: detached, rosterPath: null});
            return Object.freeze({
                configured    : true,
                rosterPath    : null,
                readSource    : () => source,
                createResolver: opts => createTenantFamilyResolver({source, ...opts})
            });
        }

        if (typeof tenantFamilyRoster.rosterPath === 'string') {
            const rosterPath = tenantFamilyRoster.rosterPath.trim();
            const readSource = () => readTenantFamilyRosterSource({rosterPath});
            return Object.freeze({
                configured    : rosterPath.length > 0,
                rosterPath    : rosterPath || null,
                readSource,
                createResolver: opts => createTenantFamilyResolver({source: readSource(), ...opts})
            });
        }

        throw new Error('AuthService: tenantFamilyRoster boundary requires roster, rosterPath, or readSource.');
    }

    const configPath = aiConfig && aiConfig.auth && typeof aiConfig.auth.tenantFamilyRosterPath === 'string'
        ? aiConfig.auth.tenantFamilyRosterPath.trim()
        : '';
    const readSource = () => readTenantFamilyRosterSource({rosterPath: configPath});

    return Object.freeze({
        configured    : configPath.length > 0,
        rosterPath    : configPath || null,
        readSource,
        createResolver: opts => createTenantFamilyResolver({source: readSource(), ...opts})
    });
}
