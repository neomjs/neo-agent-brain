import {buildSubjectFamilyProjection, familyAt, familiesDuring}    from '../../graph/identityFamilyProjection.mjs';
import {validateFoundingFamilySeed}                                from '../../graph/identityFoundingSeed.mjs';
import {stringifyCanonicalJson}                                    from '../shared/canonicalJson.mjs';
import {isIdentityPublicationFamily, isIdentityPublicationSubject} from '../shared/identityPublicationOperation.mjs';
import {disclosedFamiliesOf}                                       from './disclosedModelFamilies.mjs';
import {evaluateOutsideRepairCommits}                              from './outsideCommitRepair.mjs';

/**
 * @module ai/services/graph/admittedFamilyResolution
 * @summary Resolves review families from one already-qualified protected source observation.
 * The caller owns transport/viewer/plane proof and acquires one snapshot per decision.
 * This pure adapter performs no I/O, imports no roster and grants no publication authority.
 */

const MEMBER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** @summary Converts source timestamps without coercing absent values into the epoch. */
function timestamp(value) {
    const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) :
        value instanceof Date ? value.getTime() : NaN;
    return Number.isSafeInteger(time) && time >= 0 && !Object.is(time, -0) && Number.isFinite(new Date(time).getTime()) ? time : null;
}

/** @summary Freezes derived output only; inputs are detached before projection. */
function freeze(value) {
    if (value && typeof value === 'object') {Object.values(value).forEach(freeze); Object.freeze(value);}
    return value;
}

/**
 * @summary Retains a provider User's exact decimal identity without borrowing a node ID or login.
 * @param {Object|null} actor Original GraphQL Actor or an already-normalized actor.
 * @returns {Object} {login, __typename, databaseId}; only User carries an exact positive decimal ID.
 */
export function normalizeFamilyActor(actor) {
    const type = typeof actor?.__typename === 'string' ? actor.__typename : null;
    const raw  = actor?.databaseId;
    const id   = typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? String(raw) :
        typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) ? raw : null;
    return Object.freeze({login: typeof actor?.login === 'string' && actor.login ? actor.login : null,
        __typename: type, databaseId: type === 'User' ? id : null});
}

/**
 * @summary Parses only an anchored explicit identity key; social names and aliases grant no binding.
 * @param {String} body Original PR body.
 * @returns {String|null} One literal @key, or null for absent/ambiguous declarations.
 */
export function parseBoundSelfIdKey(body) {
    if (typeof body !== 'string') return null;
    const keys = new Set();
    for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith('Authored by ')) continue;
        for (const match of line.matchAll(/(?:\s|\()(@[A-Za-z0-9][A-Za-z0-9._-]*)(?=$|[\s),;])/g)) keys.add(match[1]);
    }
    return keys.size === 1 ? [...keys][0] : null;
}

/** @summary Checks a closed plain record after canonical serialization has rejected exotic values. */
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

/** @summary Checks a canonical non-empty trimmed identifier without control characters. */
const identityText = value => typeof value === 'string' && value.length > 0 && value.trim() === value &&
    !/[\u0000-\u001f\u007f]/u.test(value);

/**
 * @summary Validates a detached family snapshot and builds per-subject temporal projections once.
 * @param {Object} rawSnapshot Complete snapshot from the qualified owner.
 * @returns {{snapshot: Object, projections: Map<String, Object>, identityKeys: Map<String, String>}}
 */
function buildSnapshotProjections(rawSnapshot) {
    const snapshot     = JSON.parse(stringifyCanonicalJson(rawSnapshot));
    const projections  = new Map();
    const identityKeys = new Map();

    if (snapshot.version !== 1 || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
        timestamp(snapshot.baselineSince) === null || snapshot.foundingRevision !== 1 ||
        !validateFoundingFamilySeed(snapshot.founding) || !Array.isArray(snapshot.subjects) ||
        snapshot.counts?.subjects !== snapshot.subjects.length) {
        throw new Error('Invalid snapshot.');
    }
    for (const entry of snapshot.subjects) {
        if (!isIdentityPublicationSubject(entry.subject) || entry.source?.revision !== snapshot.revision ||
            entry.source.baselineSince !== snapshot.baselineSince) {
            throw new Error('Mixed observation.');
        }
        const key        = stringifyCanonicalJson(entry.subject);
        const projection = buildSubjectFamilyProjection({subject: entry.subject, source: entry.source, founding: snapshot.founding});
        if (projections.has(key) || !projection.valid) throw new Error('Invalid subject history.');
        projections.set(key, projection);
    }
    for (const entry of snapshot.founding.entries) {
        const key = stringifyCanonicalJson(entry.subject);
        if (!projections.has(key)) throw new Error('Missing founding subject.');
        identityKeys.set(entry.identityKey, key);
    }
    return {snapshot, projections, identityKeys};
}

/**
 * @summary Validates and indexes the protected `SubjectBinding` rows carried beside one snapshot.
 * @param {Array<Object>} rawBindings Protected `{identityId, subject, formerBaseUrls}` rows.
 * @returns {Map<String, Object>} Detached bindings keyed by exact `identityId`.
 */
function indexSubjectBindings(rawBindings) {
    const bindings   = JSON.parse(stringifyCanonicalJson(rawBindings));
    if (!Array.isArray(bindings)) throw new Error('Malformed subject bindings.');
    const byIdentity = new Map(), seenSubjects = new Set();

    for (const item of bindings) {
        if (!exact(item, ['identityId', 'subject', 'formerBaseUrls']) || !identityText(item.identityId) ||
            !exact(item.subject, ['authProvider', 'providerBaseUrl', 'providerUserId']) ||
            !isIdentityPublicationSubject(item.subject) || !Array.isArray(item.formerBaseUrls)) {
            throw new Error('Malformed subject binding entry.');
        }
        const former = new Set();
        for (const url of item.formerBaseUrls) {
            if (typeof url !== 'string' || url === item.subject.providerBaseUrl || former.has(url) ||
                !isIdentityPublicationSubject({...item.subject, providerBaseUrl: url})) {
                throw new Error('Malformed formerBaseUrls entry.');
            }
            former.add(url);
        }
        const subjectKey = stringifyCanonicalJson(item.subject);
        if (byIdentity.has(item.identityId) || seenSubjects.has(subjectKey)) {
            throw new Error('Duplicate identity or subject binding.');
        }
        byIdentity.set(item.identityId, item);
        seenSubjects.add(subjectKey);
    }
    return byIdentity;
}

/**
 * @summary Creates one detached decision resolver from the registered client's qualified observation.
 * @param {Object} options
 * @param {Object} options.source Registered client's qualified source result, not caller-supplied authority.
 * @param {String} options.providerBaseUrl GitHub acquisition owner's exact REST API base.
 * @param {Date|String|Number} options.observedAt Decision time; history is not projected beyond this observation.
 * @returns {Object} Actor/review classifiers, budget grouping and the cross-family verdict.
 */
export function createAdmittedFamilyResolver({source, providerBaseUrl, observedAt} = {}) {
    const observationTime = timestamp(observedAt);
    let   projections     = new Map(), identityKeys = new Map();
    let   metadata        = {sourceState: 'unavailable', code: source?.code ?? 'family-source-unavailable',
        revision: null, foundingRevision: null, foundingDigest: null};

    if (source?.state === 'available') {
        try {
            if (observationTime === null || !isIdentityPublicationSubject({authProvider: 'github', providerBaseUrl, providerUserId: '1'})) {
                throw new Error('Invalid decision context.');
            }
            const built = buildSnapshotProjections(source.snapshot);
            projections  = built.projections;
            identityKeys = built.identityKeys;
            metadata = {sourceState: 'available', code: null, revision: built.snapshot.revision,
                foundingRevision: built.snapshot.foundingRevision, foundingDigest: built.snapshot.founding.digest};
        } catch {
            projections.clear(); identityKeys.clear();
            metadata = {...metadata, code: 'family-snapshot-invalid'};
        }
    }

    /** @summary Selects a provider-stable subject; mutable login and seat spelling never select history. */
    const projectionFor = actor => {
        if (metadata.sourceState !== 'available') return null;
        const normalized = normalizeFamilyActor(actor);
        if (!normalized.databaseId) return null;
        return projections.get(stringifyCanonicalJson({authProvider: 'github', providerBaseUrl, providerUserId: normalized.databaseId})) ?? null;
    };

    /** @summary Classifies one actor at a witnessed instant no later than this observation. */
    const classifyActor = (actor, at = observationTime) => {
        const normalized = normalizeFamilyActor(actor), time = timestamp(at);
        let   resolved   = {state: 'unavailable', family: null}, code = metadata.code;
        if (metadata.sourceState === 'available') {
            if (!normalized.databaseId) code = 'family-actor-unbound';
            else if (time === null || time > observationTime) code = 'family-time-unavailable';
            else {
                const projection = projectionFor(normalized);
                resolved = projection ? familyAt(projection, time) : {state: 'membership-unknown', family: null};
                code = resolved.state === 'classified' ? null : 'family-' + resolved.state;
            }
        }
        return freeze({...metadata, ...normalized, ...resolved, classified: resolved.state === 'classified', code});
    };

    /** @summary Charges a submitted review at its original submittedAt, never at the current family. */
    const classifyReviewer = review => classifyActor(review?.author, timestamp(review?.submittedAt));

    /** @summary Groups exactly the reviews the budget owner selected, retaining every unclassified row. */
    const groupReviews = (reviews = []) => {
        const byFamily = Object.create(null), unclassified = [];
        if (!Array.isArray(reviews)) {
            return freeze({...metadata, code: 'review-history-unavailable', byFamily,
                unclassified: [{login: null, state: 'unavailable', code: 'review-history-unavailable'}]});
        }
        for (const review of reviews) {
            const result = classifyReviewer(review);
            if (result.classified) byFamily[result.family] = (byFamily[result.family] ?? 0) + 1;
            else unclassified.push({login: result.login, state: result.state, code: result.code});
        }
        return freeze({...metadata, byFamily, unclassified});
    };

    /** @summary Resolves author interval union and historical approval families from this single source. */
    const resolveVerdict = (pr = {}) => {
        if (!pr || typeof pr !== 'object') pr = {};
        const opener         = normalizeFamilyActor(pr.author), openerProjection = projectionFor(opener);
        const selfId         = Object.hasOwn(pr, 'selfIdIdentityKey') ? pr.selfIdIdentityKey : parseBoundSelfIdKey(pr.body);
        const selfProjection = typeof selfId === 'string' && /^@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(selfId)
            ? projections.get(identityKeys.get(selfId)) : null;
        const outside = !openerProjection && !selfProjection && typeof pr.authorAssociation === 'string' &&
            !MEMBER_ASSOCIATIONS.has(pr.authorAssociation);
        const result = {...metadata, qualified: false, authorFamily: null, authorFamilies: [], outside,
            authorLogin            : selfProjection ? selfId.replace(/^@/, '') : opener.login,
            disclosureTruncated    : outside && Boolean(pr.disclosureTruncated), approvingFamilies: [],
            excludedApprovers      : [],
            repairAuthorIds        : [],
            repairAuthorLogins     : [],
            repairAuthorFamilies   : [],
            repairEvidenceUnavailable: false,
            staleApprovers         : [],
            unclassifiedApprovers  : [], approvalsTruncated: Boolean(pr.approvalsTruncated), crossFamily: null};
        const refuse = code => freeze({...result, code});
        if (metadata.sourceState !== 'available') return freeze(result);
        if (!opener.databaseId) return refuse('family-actor-unbound');
        const createdAt = timestamp(pr.createdAt);
        if (createdAt === null || createdAt > observationTime) return refuse('author-family-unclassified');

        let repairFailureCode = null;
        if (outside) {
            const disclosed = pr.disclosedFamilies ?? disclosedFamiliesOf(pr);
            if (!Array.isArray(disclosed) || [...disclosed].some(family => !isIdentityPublicationFamily(family))) {
                return refuse('author-disclosure-unavailable');
            }
            const repair = evaluateOutsideRepairCommits({
                assistanceReceipts  : pr.assistanceReceipts ?? [],
                commits             : pr.commits,
                commitsComplete     : pr.commitsComplete === true,
                commitsTotalCount   : pr.commitsTotalCount ?? null,
                headRefOid          : pr.headRefOid ?? null,
                mode                : 'admitted',
                opener,
                resolveActorIdentity: (actor, commit) => {
                    const commitTime = timestamp(commit?.committedDate ?? commit?.authoredDate);
                    const classified = classifyActor(actor, commitTime);
                    return {
                        classified: classified.classified,
                        code      : classified.code ?? 'repair-author-family-unclassified',
                        family    : classified.family,
                        id        : classified.databaseId,
                        login     : classified.login
                    };
                }
            });
            if (repair.state !== 'complete') {
                result.repairEvidenceUnavailable = true;
                repairFailureCode = repair.code ?? 'repair-commit-history-unavailable';
                result.authorFamilies = [...new Set(disclosed)].sort();
            } else {
                result.repairAuthorIds      = [...repair.repairAuthorIds];
                result.repairAuthorLogins   = [...repair.repairAuthorLogins];
                result.repairAuthorFamilies = [...repair.repairAuthorFamilies];
                result.authorFamilies       = [...new Set([...disclosed, ...repair.repairAuthorFamilies])].sort();
            }
        } else {
            if (!openerProjection) return refuse('author-family-unclassified');
            const authors  = new Set([openerProjection, ...(selfProjection ? [selfProjection] : [])]);
            const families = new Set();
            for (const projection of authors) {
                const interval = familiesDuring(projection, createdAt, observationTime);
                if (interval.state !== 'classified') return refuse('author-family-unclassified');
                interval.families.forEach(family => families.add(family));
            }
            result.authorFamilies = [...families].sort();
        }
        result.authorFamily = result.authorFamilies.join(', ') || null;
        if (!Array.isArray(pr.reviews) || pr.reviews.some(review =>
            !review || !['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state))) {
            return refuse('approval-history-unavailable');
        }
        const approvalCommitOid = review => {
            const oid = review?.commit?.oid ?? review?.oid ?? null;
            return typeof oid === 'string' && oid.trim() ? oid.trim().toLowerCase() : null;
        };
        const approvals = pr.reviews.filter(review => review?.state === 'APPROVED')
            .map(review => ({...classifyReviewer(review), commitOid: approvalCommitOid(review)}));
        if (approvals.length === 0) {
            return result.approvalsTruncated ? refuse('approval-history-unavailable') :
                freeze({...result, qualified: true, code: null, crossFamily: false});
        }
        const excludedIds = new Set(result.repairAuthorIds);
        const headOid = typeof pr.headRefOid === 'string' && pr.headRefOid.trim() ? pr.headRefOid.trim().toLowerCase() : null;
        const requireCurrentHead = outside && Boolean(headOid) &&
            (result.repairAuthorIds.length > 0 || approvals.some(review => Boolean(review.commitOid)));
        const excludedApprovals = approvals.filter(review => review.databaseId && excludedIds.has(review.databaseId));
        const nonRepairApprovals = approvals.filter(review => !(review.databaseId && excludedIds.has(review.databaseId)));
        const staleApprovals = requireCurrentHead
            ? nonRepairApprovals.filter(review => review.commitOid !== headOid)
            : [];
        const eligibleApprovals = requireCurrentHead
            ? nonRepairApprovals.filter(review => review.commitOid === headOid)
            : nonRepairApprovals;
        result.excludedApprovers = [...new Set(excludedApprovals.map(review => review.login).filter(Boolean))].sort();
        result.staleApprovers    = [...new Set(staleApprovals.map(review => review.login).filter(Boolean))].sort();
        if (eligibleApprovals.length === 0) {
            return result.approvalsTruncated ? refuse('approval-history-unavailable') :
                freeze({...result, qualified: true, code: null, crossFamily: false});
        }
        result.approvingFamilies = [...new Set(eligibleApprovals.filter(review => review.classified).map(review => review.family))].sort();
        result.unclassifiedApprovers = eligibleApprovals.filter(review => !review.classified).map(review => review.login).filter(Boolean);
        if (!result.approvingFamilies.length) return refuse('approval-family-unclassified');
        const crossFamily = result.authorFamilies.length
            ? result.approvingFamilies.some(family => !result.authorFamilies.includes(family))
            : result.repairAuthorIds.length ? true : null;
        if (crossFamily === false && result.approvalsTruncated) return refuse('approval-history-unavailable');
        if (crossFamily !== false && result.disclosureTruncated) return refuse('author-disclosure-unavailable');
        if (crossFamily !== false && result.repairEvidenceUnavailable) return refuse(repairFailureCode ?? 'repair-commit-history-unavailable');
        return freeze({...result, qualified: true, code: null, crossFamily});
    };
    return Object.freeze({...metadata, classifyActor, classifyReviewer, groupReviews, resolveVerdict});
}

/**
 * @summary Creates one detached identity-keyed family resolver from one coherent qualified observation
 * carrying both the family snapshot and the protected `SubjectBinding` rows read in the same physical
 * snapshot. Routing, presence, revalidation and content-publication consumers resolve `AgentIdentity`
 * ids solely through `subjectBindings` (including `formerBaseUrls` continuity); mutable logins,
 * `founding.entries[].identityKey`, `currentSeatId` and ordinary graph properties confer no binding.
 * @param {Object} options
 * @param {Object} options.source Qualified MC observation `{state, snapshot, subjectBindings}` or unavailability.
 * @param {Date|String|Number} [options.observedAt=Date.now()] Evaluation instant; history is not projected beyond it.
 * @returns {Object} Single-observation identity classifier and pair comparator.
 */
export function createAdmittedIdentityFamilyResolver({source, observedAt = Date.now()} = {}) {
    const observationTime = timestamp(observedAt);
    let   projections     = new Map(), bindingsByIdentity = new Map();
    let   metadata        = {sourceState: 'unavailable', code: source?.code ?? 'family-source-unavailable',
        revision: null, foundingRevision: null, foundingDigest: null};

    if (source?.state === 'available') {
        if (observationTime === null) {
            metadata = {...metadata, code: 'family-time-unavailable'};
        } else if (!Object.hasOwn(source, 'subjectBindings') || source.subjectBindings === null || source.subjectBindings === undefined) {
            metadata = {...metadata, code: 'subject-binding-unavailable'};
        } else {
            let built;
            try {
                built = buildSnapshotProjections(source.snapshot);
            } catch {
                metadata = {...metadata, code: 'family-snapshot-invalid'};
            }
            if (built) {
                try {
                    bindingsByIdentity = indexSubjectBindings(source.subjectBindings);
                    projections        = built.projections;
                    metadata           = {sourceState: 'available', code: null, revision: built.snapshot.revision,
                        foundingRevision: built.snapshot.foundingRevision, foundingDigest: built.snapshot.founding.digest};
                } catch {
                    projections.clear(); bindingsByIdentity.clear();
                    metadata = {...metadata, code: 'family-subject-bindings-invalid'};
                }
            }
        }
    }

    /** @summary Classifies one `AgentIdentity` id at an instant no later than this observation. */
    const classifyIdentity = (identityId, at = observationTime) => {
        const time = timestamp(at);
        let   resolved = {state: 'unavailable', family: null}, code = metadata.code;

        if (metadata.sourceState === 'available') {
            if (!identityText(identityId)) {
                resolved = {state: 'invalid-identity', family: null};
                code     = 'family-identity-invalid';
            } else if (time === null || time > observationTime) {
                resolved = {state: 'unavailable', family: null};
                code     = 'family-time-unavailable';
            } else {
                const binding = bindingsByIdentity.get(identityId);
                if (!binding) {
                    resolved = {state: 'subject-unbound', family: null};
                    code     = 'family-subject-unbound';
                } else {
                    const matchedProjections = [];
                    const seenKeys           = new Set();
                    const candidates         = [binding.subject, ...binding.formerBaseUrls.map(url => ({...binding.subject, providerBaseUrl: url}))];

                    for (const candidate of candidates) {
                        const key = stringifyCanonicalJson(candidate);
                        if (seenKeys.has(key)) continue;
                        seenKeys.add(key);
                        const projection = projections.get(key);
                        if (projection) matchedProjections.push(projection);
                    }

                    if (matchedProjections.length === 0) {
                        resolved = {state: 'membership-unknown', family: null};
                        code     = 'family-membership-unknown';
                    } else {
                        const outcomes = matchedProjections.map(projection => familyAt(projection, time));
                        const nonEmpty = outcomes.filter(outcome => outcome.state !== 'empty-membership' && outcome.state !== 'membership-unknown');

                        if (nonEmpty.length === 0) {
                            const state = outcomes.some(outcome => outcome.state === 'empty-membership') ? 'empty-membership' : 'membership-unknown';
                            resolved = {state, family: null};
                            code     = 'family-' + state;
                        } else {
                            const unclassified = nonEmpty.find(outcome => outcome.state !== 'classified');
                            if (unclassified) {
                                resolved = {state: unclassified.state, family: null};
                                code     = 'family-' + unclassified.state;
                            } else {
                                const families = [...new Set(nonEmpty.map(outcome => outcome.family))];
                                if (families.length === 1) {
                                    resolved = {state: 'classified', family: families[0]};
                                    code     = null;
                                } else {
                                    resolved = {state: 'ambiguous-seats', family: null};
                                    code     = 'family-ambiguous-seats';
                                }
                            }
                        }
                    }
                }
            }
        }

        return freeze({...metadata, identityId: typeof identityId === 'string' ? identityId : null,
            ...resolved, classified: resolved.state === 'classified', code});
    };

    /** @summary Classifies two identities from this single coherent observation for cross-family checks. */
    const classifyPair = (firstIdentityId, secondIdentityId, at = observationTime) => {
        const first  = classifyIdentity(firstIdentityId, at),
              second = classifyIdentity(secondIdentityId, at);

        return freeze({
            ...metadata,
            first,
            second,
            distinct: Boolean(first.classified && second.classified && first.family !== second.family)
        });
    };

    return Object.freeze({...metadata, classifyIdentity, classifyPair});
}
