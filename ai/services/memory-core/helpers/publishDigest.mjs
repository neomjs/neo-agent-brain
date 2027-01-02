import crypto                                                   from 'node:crypto';
import {canonicalizeDeterministicJsonValue}                     from '../../shared/canonicalJson.mjs';
import {EXPIRABLE_TASK_STATES}                                  from '../taskAssignmentContract.mjs';
import {isNonEmptyString, isPlainObject, resolvePrincipalClass} from './mailboxReadStateClassifier.mjs';

export {canonicalizeDeterministicJsonValue} from '../../shared/canonicalJson.mjs';

/**
 * @module ai/services/memory-core/helpers/publishDigest
 * @summary Shared deterministic JSON canonicalization, `revisionDigest` SHA-256 computation,
 * `Europe/Berlin` dated-publication schedule parsing (`D-1 18:00` lock cutoff + earliest release),
 * and link-shortener-tolerant read-back text matching shared by `MailboxService` and `publishExecutor`.
 * Contains no Neo or service imports so both processes can evaluate it without instantiating singletons.
 */

/**
 * Canonical IANA timezone governing the `D-1 18:00` content-lock window (`CET`/`CEST`).
 * @type {String}
 */
export const PUBLISH_LOCK_TIMEZONE = 'Europe/Berlin';

/** @summary Canonical `requestPublish` schema vocabularies, key allow-lists, and legal publication transitions. */
export const REQUEST_PUBLISH_CHANNELS              = Object.freeze(['x', 'linkedin']),
             REQUEST_PUBLISH_FORMATS               = Object.freeze(['post', 'link-reply', 'reply']),
             PUBLICATION_STATES                    = Object.freeze(['queued', 'publishing', 'published', 'refused', 'unresolved']),
             REQUEST_PUBLISH_ALLOWED_FIELDS        = Object.freeze([
                 'schemaVersion', 'channel', 'account', 'text', 'media',
                 'hypothesis', 'format', 'inReplyTo', 'scheduledFor', 'attestation'
             ]),
             REQUEST_PUBLISH_FORBIDDEN_SECRET_KEYS = Object.freeze([
                 'token', 'accessToken', 'refreshToken', 'clientSecret', 'apiKey',
                 'secret', 'password', 'authorization', 'bearer', 'credentials',
                 'signingKey', 'privateKey', 'oauthToken'
             ]),
             REQUEST_PUBLISH_FLAT_TASK_KEYS        = Object.freeze([
                 'requestPublish', 'channel', 'format', 'hypothesis', 'account', 'scheduledFor'
             ]),
             ADD_MESSAGE_ALLOWED_TOP_KEYS          = new Set([
                 'to', 'subject', 'body', 'originSessionId', 'relatedSessions',
                 'relatedTickets', 'inReplyTo', 'priority', 'partOfThread', 'taggedConcepts',
                 'wakeSuppressed', 'task', 'requestPublish', 'writerKey', 'writerTurn'
             ]),
             SHA256_HEX_PATTERN                    = /^[0-9a-fA-F]{64}$/,
             MEDIA_DESCRIPTOR_ALLOWED_KEYS         = new Set(['uri', 'sha256', 'mimeType']),
             ATTESTATION_ALLOWED_KEYS              = new Set(['reviewerMessageId', 'revisionDigest']),
             LEGAL_PUBLICATION_MOVES               = Object.freeze({
                 queued    : new Set(['publishing', 'refused']),
                 publishing: new Set(['published', 'refused', 'unresolved']),
                 unresolved: new Set(['published', 'refused']),
                 published : new Set([])
             });

const
    REQUEST_PUBLISH_ALLOWED_FIELD_SET = new Set(REQUEST_PUBLISH_ALLOWED_FIELDS),
    FORBIDDEN_SECRET_KEY_LOWER_SET    = new Set(REQUEST_PUBLISH_FORBIDDEN_SECRET_KEYS.map(key => key.toLowerCase())),
    DATE_ONLY_SCHEDULE_PATTERN        = /^(\d{4})-(\d{2})-(\d{2})$/,
    ISO_OFFSET_SCHEDULE_PATTERN       = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/,
    zonedFormatterCache               = new Map();

/**
 * @summary Verifies that `(year, month, day)` is a real calendar date without V8 rollover.
 * @param {Number} year
 * @param {Number} month 1-indexed month (`1..12`).
 * @param {Number} day   1-indexed day (`1..31`).
 * @returns {Boolean}
 * @private
 */
function isRealCalendarDate(year, month, day) {
    if (!Number.isInteger(year) || year < 1970 || year > 9999) return false;
    if (!Number.isInteger(month) || month < 1 || month > 12) return false;
    if (!Number.isInteger(day) || day < 1 || day > 31) return false;

    const probe = new Date(Date.UTC(year, month - 1, day));
    return (
        probe.getUTCFullYear() === year &&
        probe.getUTCMonth() === month - 1 &&
        probe.getUTCDate() === day
    );
}

/**
 * @summary Extracts numeric wall-clock `{year, month, day, hour, minute, second}` in `timeZone`.
 * @param {Number} utcMs
 * @param {String} timeZone
 * @returns {{year: Number, month: Number, day: Number, hour: Number, minute: Number, second: Number}}
 * @private
 */
function getZonedDateTimeParts(utcMs, timeZone) {
    let formatter = zonedFormatterCache.get(timeZone);
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone,
            hourCycle: 'h23',
            year     : 'numeric',
            month    : '2-digit',
            day      : '2-digit',
            hour     : '2-digit',
            minute   : '2-digit',
            second   : '2-digit'
        });
        zonedFormatterCache.set(timeZone, formatter);
    }

    const raw = {};
    for (const part of formatter.formatToParts(new Date(utcMs))) {
        if (part.type !== 'literal') {
            raw[part.type] = Number(part.value);
        }
    }

    return {
        year  : raw.year,
        month : raw.month,
        day   : raw.day,
        hour  : raw.hour % 24,
        minute: raw.minute,
        second: raw.second
    };
}

/**
 * @summary Computes the millisecond offset `(localWallAsUtc - utcMs)` for `timeZone` at `utcMs`.
 * @param {Number} utcMs
 * @param {String} timeZone
 * @returns {Number}
 * @private
 */
function getTimeZoneOffsetMs(utcMs, timeZone) {
    const parts            = getZonedDateTimeParts(utcMs, timeZone),
          zonedAsUtcMs     = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second),
          wholeSecondUtcMs = Math.floor(utcMs / 1000) * 1000;

    return zonedAsUtcMs - wholeSecondUtcMs;
}

/**
 * @summary Converts a wall-clock timestamp in `timeZone` into exact UTC milliseconds using a
 * two-pass offset solver so `CET`/`CEST` transitions resolve deterministically on every host OS.
 * @param {Object} parts
 * @param {Number} parts.year
 * @param {Number} parts.month
 * @param {Number} parts.day
 * @param {Number} [parts.hour=0]
 * @param {Number} [parts.minute=0]
 * @param {Number} [parts.second=0]
 * @param {Number} [parts.millisecond=0]
 * @param {String} [timeZone=PUBLISH_LOCK_TIMEZONE]
 * @returns {Number}
 */
function zonedWallTimeToUtcMs({
    year,
    month,
    day,
    hour        = 0,
    minute      = 0,
    second      = 0,
    millisecond = 0
}, timeZone = PUBLISH_LOCK_TIMEZONE) {
    const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond),
          pass1       = wallAsUtcMs - getTimeZoneOffsetMs(wallAsUtcMs, timeZone);

    return wallAsUtcMs - getTimeZoneOffsetMs(pass1, timeZone);
}

/**
 * @summary Parses an optional `scheduledFor` string (`'YYYY-MM-DD'` or explicit-offset ISO-8601)
 * and computes both the `D-1 18:00:00.000 Europe/Berlin` lock cutoff (`lockCutoffMs`) and the
 * earliest release instant (`earliestReleaseMs`). Returns `null` when `scheduledFor` is `undefined`
 * or `null`, or `{ok: false, code: 'refused: scheduledFor', reason}` when malformed.
 * @param {*}      scheduledFor
 * @param {String} [timeZone=PUBLISH_LOCK_TIMEZONE]
 * @returns {null|{ok: true, scheduledFor: String, timeZone: String, targetDate: String, lockDate: String, lockCutoffMs: Number, lockCutoffIso: String, earliestReleaseMs: Number, earliestReleaseIso: String}|{ok: false, code: String, reason: String}}
 */
export function parsePublishSchedule(scheduledFor, timeZone = PUBLISH_LOCK_TIMEZONE) {
    if (scheduledFor === undefined || scheduledFor === null) {
        return null;
    }

    const fail = reason => ({ok: false, code: 'refused: scheduledFor', reason});

    if (!isNonEmptyString(scheduledFor)) {
        return fail("scheduledFor must be a non-empty 'YYYY-MM-DD' date or explicit-offset ISO-8601 timestamp when provided.");
    }

    const trimmed       = scheduledFor.trim(),
          dateOnlyMatch = DATE_ONLY_SCHEDULE_PATTERN.exec(trimmed);

    let targetYear,
        targetMonth,
        targetDay,
        earliestReleaseMs;

    if (dateOnlyMatch) {
        targetYear  = Number(dateOnlyMatch[1]);
        targetMonth = Number(dateOnlyMatch[2]);
        targetDay   = Number(dateOnlyMatch[3]);

        if (!isRealCalendarDate(targetYear, targetMonth, targetDay)) {
            return fail(`Invalid calendar date in scheduledFor '${trimmed}'.`);
        }

        earliestReleaseMs = zonedWallTimeToUtcMs({year: targetYear, month: targetMonth, day: targetDay}, timeZone);
    } else {
        const isoMatch = ISO_OFFSET_SCHEDULE_PATTERN.exec(trimmed);
        if (!isoMatch) {
            return fail(`Invalid scheduledFor '${trimmed}'. Expected 'YYYY-MM-DD' or ISO-8601 with explicit 'Z' / '±HH:MM' offset.`);
        }

        const isoYear   = Number(isoMatch[1]),
              isoMonth  = Number(isoMatch[2]),
              isoDay    = Number(isoMatch[3]),
              isoHour   = Number(isoMatch[4]),
              isoMinute = Number(isoMatch[5]),
              isoSecond = isoMatch[6] !== undefined ? Number(isoMatch[6]) : 0,
              offHour   = isoMatch[10] !== undefined ? Number(isoMatch[10]) : 0,
              offMinute = isoMatch[11] !== undefined ? Number(isoMatch[11]) : 0;

        if (
            !isRealCalendarDate(isoYear, isoMonth, isoDay) ||
            isoHour > 23 ||
            isoMinute > 59 ||
            isoSecond > 59 ||
            offHour > 23 ||
            offMinute > 59
        ) {
            return fail(`Out-of-range date/time component in scheduledFor '${trimmed}'.`);
        }

        earliestReleaseMs = Date.parse(trimmed);
        if (!Number.isFinite(earliestReleaseMs)) {
            return fail(`Unparseable scheduledFor timestamp '${trimmed}'.`);
        }

        const zonedTarget = getZonedDateTimeParts(earliestReleaseMs, timeZone);
        targetYear        = zonedTarget.year;
        targetMonth       = zonedTarget.month;
        targetDay         = zonedTarget.day;
    }

    const formatDate   = (year, month, day) => `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
          prevUtc      = new Date(Date.UTC(targetYear, targetMonth - 1, targetDay - 1)),
          prevYear     = prevUtc.getUTCFullYear(),
          prevMonth    = prevUtc.getUTCMonth() + 1,
          prevDay      = prevUtc.getUTCDate(),
          targetDate   = formatDate(targetYear, targetMonth, targetDay),
          lockDate     = formatDate(prevYear, prevMonth, prevDay),
          lockCutoffMs = zonedWallTimeToUtcMs({year: prevYear, month: prevMonth, day: prevDay, hour: 18}, timeZone);

    return {
        ok                : true,
        scheduledFor      : trimmed,
        timeZone,
        targetDate,
        lockDate,
        lockCutoffMs,
        lockCutoffIso     : new Date(lockCutoffMs).toISOString(),
        earliestReleaseMs,
        earliestReleaseIso: new Date(earliestReleaseMs).toISOString()
    };
}

/**
 * @summary Computes the deterministic lowercase hex SHA-256 revision digest over a publication
 * request's content-bearing fields (`{account, channel, format, inReplyTo, media, text}`).
 * @param {Object} revisionFields
 * @param {String} revisionFields.account Logical account key.
 * @param {String} revisionFields.channel Target channel (`'x' | 'linkedin'`).
 * @param {String} revisionFields.format Publication format (`'post' | 'link-reply' | 'reply'`).
 * @param {String} revisionFields.text Exact text body to publish.
 * @param {Object[]} [revisionFields.media=[]] Ordered media descriptors (`{uri, sha256, mimeType}`).
 * @param {String|null} [revisionFields.inReplyTo=null] Upstream post/thread identifier or `null`.
 * @returns {String} 64-character lowercase hexadecimal SHA-256 digest.
 */
export function computePublishRevisionDigest({account, channel, format, text, media = [], inReplyTo = null} = {}) {
    const canonicalProjection = canonicalizeDeterministicJsonValue({
        account  : String(account ?? ''),
        channel  : String(channel ?? ''),
        format   : String(format ?? ''),
        inReplyTo: inReplyTo === undefined || inReplyTo === null ? null : String(inReplyTo),
        media    : Array.isArray(media)
            ? media.map(item => ({
                mimeType: String(item?.mimeType ?? ''),
                sha256  : String(item?.sha256 ?? '').toLowerCase(),
                uri     : String(item?.uri ?? '')
            }))
            : [],
        text     : String(text ?? '')
    });

    return crypto.createHash('sha256')
        .update(JSON.stringify(canonicalProjection))
        .digest('hex');
}

/**
 * @summary Compares platform read-back text (`textAsPublished`) against the requested revision text
 * (`textAsRequested`), tolerating platform link-shortener URL rewrites (such as X wrapping `https://...`
 * links in `https://t.co/...`) when the URL count and all non-URL text match identically.
 * @param {String} textAsPublished
 * @param {String} textAsRequested
 * @returns {Boolean}
 */
export function matchesRequestedPublishText(textAsPublished, textAsRequested) {
    if (typeof textAsPublished !== 'string' || typeof textAsRequested !== 'string') {
        return false;
    }

    if (textAsPublished === textAsRequested) {
        return true;
    }

    const urlPattern    = /https?:\/\/\S+/g,
          publishedUrls = textAsPublished.match(urlPattern) || [],
          requestedUrls = textAsRequested.match(urlPattern) || [];

    if (publishedUrls.length === 0 || publishedUrls.length !== requestedUrls.length) {
        return false;
    }

    return textAsPublished.replace(urlPattern, '<URL>') === textAsRequested.replace(urlPattern, '<URL>');
}

/**
 * @summary Builds a structured refusal Error for `requestPublish` validation and state guards.
 * @param {String} code Named refusal code (e.g. `'refused: channel'`).
 * @param {String} detail Human-readable refusal explanation.
 * @returns {Error}
 */
export function refuseRequestPublish(code, detail) {
    const error = new Error(`requestPublish ${code} — ${detail}`);
    error.code   = code;
    error.reason = code;
    return error;
}

/**
 * @summary Throws a structured `requestPublish` refusal when `condition` is falsy.
 * @param {*} condition Invariant expression; truthy passes.
 * @param {String} code Named refusal code (e.g. `'refused: channel'`).
 * @param {String} detail Human-readable refusal explanation.
 * @throws {Error}
 */
export function assertPublish(condition, code, detail) {
    if (!condition) throw refuseRequestPublish(code, detail);
}

/**
 * @summary Case-insensitive comparison of two hex revision digests.
 * @param {*} actual
 * @param {*} expected
 * @returns {Boolean}
 */
export function digestMatches(actual, expected) {
    return typeof actual === 'string' && actual.toLowerCase() === String(expected || '').toLowerCase();
}

/**
 * @summary Asserts that a supplied revision digest (and optional revision number) matches the expected revision.
 * @param {*} actual Caller-supplied revision digest.
 * @param {String|null|undefined} expected Expected revision digest.
 * @param {Number|undefined} revisionNumber Expected revision number for diagnostics.
 * @param {Object} [options]
 * @param {Number|undefined} [options.actualRevisionNumber] Optional caller-supplied revision number guard.
 * @param {String} [options.code='refused: digest-mismatch'] Named refusal code.
 * @param {String} [options.label='Revision digest'] Subject label for refusal text.
 * @param {String} [options.revisionQualifier='current revision'] Revision noun phrase for refusal text.
 * @throws {Error}
 */
export function assertPublishDigestMatches(actual, expected, revisionNumber, {
    actualRevisionNumber,
    code              = 'refused: digest-mismatch',
    label             = 'Revision digest',
    revisionQualifier = 'current revision'
} = {}) {
    const sameDigest = digestMatches(actual, expected);

    assertPublish(
        sameDigest && (actualRevisionNumber === undefined || actualRevisionNumber === revisionNumber),
        code,
        sameDigest
            ? 'This post was changed while you were reading. Open it again.'
            : `${label} '${actual}' does not match ${revisionQualifier} ${revisionNumber} digest '${expected}'.`
    );
}

/**
 * @summary Returns true when stored mutable Task state belongs to a `requestPublish` Task.
 * @param {Object|null|undefined} state
 * @returns {Boolean}
 */
export function isRequestPublishState(state) {
    return Boolean(state?.requestPublish || state?.task?.requestPublish || state?.publication);
}

/**
 * @summary Returns true when a `requestPublish` Task's publication state is confirmed published with
 * a non-empty `providerId` and link-shortener-tolerant matching read-back text.
 * @param {Object|null|undefined} storedState Stored mutable Task state.
 * @returns {Boolean}
 */
export function isRequestPublishConfirmedPublished(storedState) {
    return isRequestPublishState(storedState)
        && storedState.publication?.state === 'published'
        && Boolean(storedState.publication?.providerId)
        && matchesRequestedPublishText(storedState.publication?.textAsPublished, storedState.publication?.textAsRequested);
}

/**
 * @summary Recursively scans an input object for forbidden secret/credential keys.
 * @param {*} value Candidate value to scan.
 * @returns {String|null} First matching forbidden key name, or `null`.
 */
export function findForbiddenPublishSecretKey(value) {
    if (!value || typeof value !== 'object') return null;

    if (Array.isArray(value)) {
        for (const item of value) {
            const match = findForbiddenPublishSecretKey(item);
            if (match) return match;
        }
        return null;
    }

    for (const [key, child] of Object.entries(value)) {
        const lower = key.toLowerCase();
        if (FORBIDDEN_SECRET_KEY_LOWER_SET.has(lower) || /(token|secret|password|apikey|privatekey|credential|bearer|oauth)/i.test(key)) {
            return key;
        }
        const nested = findForbiddenPublishSecretKey(child);
        if (nested) return nested;
    }

    return null;
}

/**
 * @summary Throws `refused: secret-field` if `value` contains any forbidden credential key.
 * @param {*} value Candidate payload.
 * @param {String} detail Context phrase appended to the refusal message.
 * @throws {Error}
 */
export function assertNoForbiddenPublishSecretKey(value, detail) {
    const secretKey = findForbiddenPublishSecretKey(value);
    assertPublish(!secretKey, 'refused: secret-field', `Forbidden credential or secret field '${secretKey}' ${detail}.`);
}

/**
 * @summary Throws `refused: unknown-field` if `obj` carries keys outside `allowedSet`.
 * @param {Object} obj Candidate object.
 * @param {Set<String>} allowedSet Whitelisted key set.
 * @param {String} label Diagnostic context label.
 * @throws {Error}
 */
export function assertAllowedPublishKeys(obj, allowedSet, label) {
    const unknownKeys = Object.keys(obj).filter(key => !allowedSet.has(key));
    assertPublish(unknownKeys.length === 0, 'refused: unknown-field', `Unsupported field(s) in ${label}: ${unknownKeys.sort().join(', ')}.`);
}

/**
 * @summary Resolves and validates the target `taskId` / `messageId` for a publish-lifecycle mutation.
 * @param {String|undefined} taskId
 * @param {String|undefined} messageId
 * @param {String} methodName
 * @returns {String}
 * @throws {Error} With `refused: taskId`.
 */
export function requirePublishTargetId(taskId, messageId, methodName) {
    const targetId = taskId || messageId;
    assertPublish(isNonEmptyString(targetId), 'refused: taskId', `${methodName} requires a valid taskId / messageId.`);
    return targetId;
}

/**
 * @summary Projects one revision record into the compact Task-envelope summary shape.
 * @param {Object} revision
 * @returns {Object}
 */
export function toTaskRevisionSummary(revision) {
    return {
        revisionNumber: revision.revisionNumber,
        revisionDigest: revision.revisionDigest,
        approval      : revision.approval || null,
        attestation   : revision.attestation || null
    };
}

/**
 * @summary Builds a clean `queued` publication sub-state object for admission, edits, or fallback.
 * @param {Object} args
 * @param {String} args.textAsRequested
 * @param {Number} args.revisionNumber
 * @param {String|null} args.revisionDigest
 * @param {Object|null} [args.base=null]
 * @returns {Object}
 */
export function buildQueuedPublication({textAsRequested, revisionNumber, revisionDigest, base = null}) {
    return {
        ...(base || {}),
        state                : 'queued',
        textAsRequested,
        textAsPublished      : null,
        currentRevisionNumber: revisionNumber,
        currentRevisionDigest: revisionDigest,
        reservation          : null,
        providerId           : null,
        readbackAt           : null,
        refusalReason        : null
    };
}

/**
 * @summary Builds the aligned revision, publication, node, and Task field bundles for `requestPublish` admission or edits.
 * @param {Object} validated Result of {@link validateAndNormalizeRequestPublishPayload}.
 * @param {Object} options
 * @param {Number} options.revisionNumber Revision index (`1` for admission, `N + 1` for edits).
 * @param {String} options.timestamp ISO timestamp.
 * @param {String} options.createdBy Canonical creator identity.
 * @param {Object|null} [options.attestation=null] Verified attestation record (admission only).
 * @param {Object[]} [options.existingRevisions=[]] Prior revisions to append onto.
 * @param {Object|null} [options.basePublication=null] Existing publication state to carry forward on edits.
 * @param {Object|null} [options.baseTask=null] Existing Task envelope to decorate with publish pointers.
 * @returns {{publishFields: Object, revisionDigest: String, revision: Object, revisions: Object[], publication: Object, nodeFields: Object, taskFields: Object, task: Object|null}}
 */
export function assemblePublishRevisionBundle(validated, {
    revisionNumber, timestamp, createdBy, attestation = null, existingRevisions = [], basePublication = null, baseTask = null
}) {
    const
        {revisionDigest, attestation: _rawAttestation, ...publishFields} = validated,
        revision                                                         = {revisionNumber, revisionDigest, createdAt: timestamp, createdBy, payload: {...publishFields}, approval: null, attestation},
        revisions                                                        = [...existingRevisions, revision],
        publication                                                      = buildQueuedPublication({base: basePublication, textAsRequested: publishFields.text, revisionNumber, revisionDigest}),
        nodeFields                                                       = {requestPublish: publishFields, revision, revisions, publication},
        taskFields                                                       = {requestPublish: publishFields, revision: toTaskRevisionSummary(revision), publication},
        task                                                             = baseTask ? {...baseTask, ...taskFields} : null;

    return {publishFields, revisionDigest, revision, revisions, publication, nodeFields, taskFields, task};
}

/**
 * @summary Asserts that a `requestPublish` Task is still queued and non-terminal before
 * editing or approving it.
 * @param {Object} storedState Stored mutable Task/publication state.
 * @param {String} targetId MESSAGE node id.
 * @param {String} verb Action verb (`'edit'` or `'approve'`).
 * @throws {Error} With `code: 'refused: state'`.
 */
export function assertPublishRequestActionable(storedState, targetId, verb) {
    const currentPubState  = storedState?.publication?.state || 'queued';
    const currentTaskState = storedState?.task?.state || 'Submitted';
    assertPublish(currentPubState === 'queued', 'refused: state', `Cannot ${verb} requestPublish ${targetId} while publication state is '${currentPubState}' (must be 'queued').`);
    assertPublish(EXPIRABLE_TASK_STATES.includes(currentTaskState), 'refused: state', `Cannot ${verb} requestPublish ${targetId} while Task state is '${currentTaskState}'.`);
}

/**
 * @summary Returns the active revision record on a `requestPublish` Task or throws `refused: revision`.
 * @param {Object} storedState Current stored mutable state.
 * @param {String} targetId MESSAGE node id.
 * @param {String} verb Action verb for refusal text (`'attest'` or `'approve'`).
 * @returns {Object}
 */
export function requireActivePublishRevision(storedState, targetId, verb) {
    const currentRevision = storedState.revision;
    assertPublish(currentRevision?.revisionDigest, 'refused: revision', `Task ${targetId} has no active revision to ${verb}.`);
    return currentRevision;
}

/**
 * @summary Enforces that the caller is the assigned human operator on a `requestPublish` Task.
 * @param {Object} db Graph database facade.
 * @param {String} me Normalized caller identity.
 * @param {Boolean} isAssignee Whether the caller is the Task's assignee.
 * @param {String} actionDetail Human-readable action phrase.
 * @throws {Error} With `refused: unauthorized`.
 */
export function assertHumanPublishAssignee(db, me, isAssignee, actionDetail) {
    const principalClass = resolvePrincipalClass(db, me);
    assertPublish(
        isAssignee && principalClass === 'human',
        'refused: unauthorized',
        `Only the assigned human operator may ${actionDetail} (caller='${me}', principalClass='${principalClass}').`
    );
}

/**
 * @summary Enforces the `D-1 18:00 Europe/Berlin` (`CET`/`CEST`) content-lock cutoff against a
 * server-stamped timestamp (`nowMs`) for agent-originated `requestPublish` admissions, edits, and
 * cross-family attestations.
 * @param {String|null} scheduledFor Normalized `scheduledFor` value or `null`.
 * @param {Number} nowMs Server-owned epoch milliseconds (never caller-supplied).
 * @param {String} actionLabel Diagnostic verb label for refusal text.
 * @throws {Error} With `code: 'refused: content-lock-window'` when `nowMs > schedule.lockCutoffMs`.
 */
export function assertAgentPublishScheduleLock(scheduledFor, nowMs, actionLabel) {
    const schedule = parsePublishSchedule(scheduledFor);
    if (!schedule) return;
    assertPublish(schedule.ok, schedule.code, schedule.reason);
    assertPublish(
        nowMs <= schedule.lockCutoffMs,
        'refused: content-lock-window',
        `${actionLabel} at ${new Date(nowMs).toISOString()} missed the D-1 18:00 ${schedule.timeZone} content-lock cutoff (${schedule.lockCutoffIso}) for scheduledFor '${schedule.scheduledFor}' (target date ${schedule.targetDate}). Re-date scheduledFor forward or route urgent incident/security notices through human operator direction.`
    );
}

/**
 * @summary Validates a `requestPublish` payload (at admission or operator Edit) and returns its
 * normalized fields plus computed `revisionDigest`.
 * @param {Object} rawPayload Raw `requestPublish` payload.
 * @param {Object} [options]
 * @param {Boolean} [options.requireHypothesis=true] Whether `hypothesis` is mandatory.
 * @returns {Object} Canonicalized payload with `revisionDigest`.
 * @throws {Error} With named `refused: <reason>` code on any schema or semantic violation.
 */
export function validateAndNormalizeRequestPublishPayload(rawPayload, {requireHypothesis = true} = {}) {
    assertPublish(isPlainObject(rawPayload), 'refused: payload', 'requestPublish payload must be a non-null JSON object.');
    assertNoForbiddenPublishSecretKey(rawPayload, 'is not permitted in a requestPublish payload');
    assertAllowedPublishKeys(rawPayload, REQUEST_PUBLISH_ALLOWED_FIELD_SET, 'requestPublish payload');

    const {
        schemaVersion = 1, channel, account, text, media,
        hypothesis, format, inReplyTo, scheduledFor, attestation
    } = rawPayload;

    assertPublish(schemaVersion === 1, 'refused: schemaVersion', `Unsupported requestPublish schemaVersion: ${JSON.stringify(schemaVersion)}. Expected 1.`);
    assertPublish(typeof channel === 'string' && REQUEST_PUBLISH_CHANNELS.includes(channel), 'refused: channel', `Invalid or missing channel ${JSON.stringify(channel)}. Expected one of: ${REQUEST_PUBLISH_CHANNELS.join(', ')}.`);
    assertPublish(isNonEmptyString(account), 'refused: account', 'Missing or invalid account: must be a non-empty logical account key string.');
    assertPublish(!/^(bearer\s+|oauth|sk-|ghp_|xox[baprs]-)/i.test(account.trim()), 'refused: secret-field', 'Account must be a logical account key, never a token or credential.');
    assertPublish(isNonEmptyString(text), 'refused: text', 'Missing or invalid text: must be a non-empty string.');
    assertPublish(Array.isArray(media), 'refused: media', 'Missing or invalid media: must be an array of media descriptors (use [] when no media is attached).');

    const normalizedMedia = media.map((item, idx) => {
        assertPublish(isPlainObject(item), 'refused: media', `media[${idx}] must be an object with {uri, sha256, mimeType}.`);
        assertAllowedPublishKeys(item, MEDIA_DESCRIPTOR_ALLOWED_KEYS, `media[${idx}]`);
        assertPublish(isNonEmptyString(item.uri), 'refused: media', `media[${idx}].uri must be a non-empty string.`);
        assertPublish(typeof item.sha256 === 'string' && SHA256_HEX_PATTERN.test(item.sha256), 'refused: media', `media[${idx}].sha256 must be a 64-character hexadecimal SHA-256 digest.`);
        assertPublish(isNonEmptyString(item.mimeType), 'refused: media', `media[${idx}].mimeType must be a non-empty MIME type string.`);
        return {uri: item.uri.trim(), sha256: item.sha256.toLowerCase(), mimeType: item.mimeType.trim()};
    });

    assertPublish(
        requireHypothesis ? isNonEmptyString(hypothesis) : (hypothesis == null || isNonEmptyString(hypothesis)),
        'refused: hypothesis',
        requireHypothesis
            ? 'Missing or empty hypothesis: a falsifiable statement of why this post is worth shipping is required.'
            : 'When provided, hypothesis must be a non-empty string.'
    );
    assertPublish(typeof format === 'string' && REQUEST_PUBLISH_FORMATS.includes(format), 'refused: format', `Invalid or missing format ${JSON.stringify(format)}. Expected one of: ${REQUEST_PUBLISH_FORMATS.join(', ')}.`);

    let normalizedInReplyTo = null;
    if (format === 'link-reply' || format === 'reply') {
        assertPublish(isNonEmptyString(inReplyTo), 'refused: inReplyTo', `Format '${format}' requires a non-empty inReplyTo post/thread identifier.`);
        normalizedInReplyTo = inReplyTo.trim();
    } else {
        assertPublish(inReplyTo == null, 'refused: inReplyTo', `Format 'post' must not specify inReplyTo (received ${JSON.stringify(inReplyTo)}).`);
    }

    const parsedSchedule = parsePublishSchedule(scheduledFor);
    if (parsedSchedule) assertPublish(parsedSchedule.ok, parsedSchedule.code, parsedSchedule.reason);

    const
        trimmedAccount = account.trim(),
        revisionDigest = computePublishRevisionDigest({
            account: trimmedAccount, channel, format, text, media: normalizedMedia, inReplyTo: normalizedInReplyTo
        });

    return {
        schemaVersion: 1,
        channel,
        account      : trimmedAccount,
        text,
        media        : normalizedMedia,
        hypothesis   : typeof hypothesis === 'string' ? hypothesis.trim() : null,
        format,
        inReplyTo    : normalizedInReplyTo,
        scheduledFor : parsedSchedule ? parsedSchedule.scheduledFor : null,
        attestation  : attestation === undefined ? null : attestation,
        revisionDigest
    };
}

/**
 * @summary Validates a `requestPublish` publication state transition and returns the next publication
 * sub-state, updated Task envelope, and server-stamped transition timestamp.
 * @param {Object} args
 * @param {Object} args.storedState Stored mutable Task/publication state.
 * @param {String} args.targetId MESSAGE node id.
 * @param {String} args.me Normalized human operator identity.
 * @param {String} args.newState Target publication state.
 * @param {String} [args.revisionDigest] Optional revision digest guard.
 * @param {String} [args.attemptId] Optional attempt identifier.
 * @param {String} [args.reservedAt] Optional reservation timestamp.
 * @param {String} [args.textAsPublished] Exact text returned by platform read-back.
 * @param {String} [args.providerId] Upstream platform post/urn identifier.
 * @param {Object} [args.readback] Optional read-back payload.
 * @param {String} [args.readbackAt] Optional read-back timestamp.
 * @param {String} [args.refusalReason] Named refusal/unresolved reason.
 * @param {Function} [args.now=Date.now] Server clock function returning epoch milliseconds.
 * @returns {{nextPublication: Object, nextTask: Object, timestamp: String}}
 */
export function computeNextPublicationState({
    storedState, targetId, me, newState, revisionDigest, attemptId, reservedAt,
    textAsPublished, providerId, readback, readbackAt, refusalReason, now = Date.now
}) {
    const
        currentRevision    = storedState.revision,
        currentPublication = storedState.publication || buildQueuedPublication({
            textAsRequested: storedState.requestPublish?.text ?? '',
            revisionNumber : currentRevision?.revisionNumber ?? 1,
            revisionDigest : currentRevision?.revisionDigest ?? null
        }),
        currentState       = currentPublication.state;

    if (revisionDigest !== undefined) {
        assertPublishDigestMatches(revisionDigest, currentRevision?.revisionDigest, currentRevision?.revisionNumber);
    }

    const allowedTargets = currentState === 'refused'
        ? (currentPublication.reservation ? null : new Set(['queued']))
        : LEGAL_PUBLICATION_MOVES[currentState];
    assertPublish(allowedTargets?.has(newState), 'refused: illegal-publication-transition', `Illegal publication state transition \`${currentState} → ${newState}\` for ${targetId}.`);

    const
        timestamp       = new Date(now()).toISOString(),
        textAsRequested = currentPublication.textAsRequested ?? storedState.requestPublish?.text ?? '',
        nextPublication = {
            ...currentPublication,
            state                : newState,
            textAsRequested,
            currentRevisionNumber: currentRevision?.revisionNumber ?? currentPublication.currentRevisionNumber ?? 1,
            currentRevisionDigest: currentRevision?.revisionDigest ?? currentPublication.currentRevisionDigest ?? null
        };

    if (newState === 'queued') {
        nextPublication.refusalReason = null;
    } else if (newState === 'publishing') {
        const resolvedAttemptId = attemptId ?? currentPublication.attemptId ?? null;
        nextPublication.attemptId   = resolvedAttemptId;
        nextPublication.reservation = {
            ...(resolvedAttemptId ? {attemptId: resolvedAttemptId} : {}),
            revisionNumber: nextPublication.currentRevisionNumber,
            revisionDigest: nextPublication.currentRevisionDigest,
            reservedAt    : reservedAt || timestamp,
            reservedBy    : me
        };
    } else {
        if (attemptId !== undefined) nextPublication.attemptId = attemptId;

        if (newState === 'published') {
            assertPublish(isNonEmptyString(providerId), 'refused: missing-providerId', 'Transition to published requires a non-empty providerId.');
            assertPublish(isNonEmptyString(textAsPublished), 'refused: missing-textAsPublished', 'Transition to published requires non-empty textAsPublished from read-back.');
            assertPublish(matchesRequestedPublishText(textAsPublished, textAsRequested), 'refused: text-mismatch', 'textAsPublished does not match textAsRequested; transition publication state to unresolved instead of published.');
            if (readback !== undefined) nextPublication.readback = readback;
            Object.assign(nextPublication, {providerId: providerId.trim(), textAsPublished, readbackAt: readbackAt || timestamp, refusalReason: null});
        } else {
            if (textAsPublished !== undefined) nextPublication.textAsPublished = textAsPublished;
            if (newState === 'unresolved') {
                if (providerId !== undefined) nextPublication.providerId = providerId;
                if (readbackAt !== undefined) nextPublication.readbackAt = readbackAt;
                nextPublication.refusalReason = refusalReason || 'unresolved: readback-pending';
            } else {
                nextPublication.refusalReason = refusalReason || 'refused: publication';
            }
        }
    }

    const nextTask = {
        ...(storedState.task || {state: 'Submitted'}),
        publication: nextPublication,
        ...(nextPublication.providerId ? {providerId: nextPublication.providerId} : {})
    };

    return {nextPublication, nextTask, timestamp};
}
