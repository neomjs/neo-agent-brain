import {buildHydrationIndex}          from '../../graph/identityHydration.mjs';
import {migrateResident}              from '../../graph/identityRootsMigration.mjs';
import {IDENTITIES}                   from '../../graph/identityRoots.mjs';
import {disclosedFamiliesOf}          from './disclosedModelFamilies.mjs';
import {evaluateOutsideRepairCommits} from './outsideCommitRepair.mjs';

/**
 * @module ai/services/graph/agentFamilyResolution
 * @summary Pure agent-identity / model-family resolution, extracted from `GoldenPathSynthesizer`
 * as part of the GoldenPathSynthesizer SRP decomposition.
 *
 * Owner contract: resolve a maintainer's bare GitHub login + model family from the canonical
 * `identityRoots.mjs` roster (and a PR body's `Authored by …` self-id), and decide whether a PR
 * carries cross-family review coverage. These are import-safe utilities over the identity roster;
 * runtime owners inject their warning sink rather than pulling a server logger/config closure into
 * every source-only consumer.
 * Identity dictionaries contribute only their own entries; prototypes carry no roster authority.
 * `GoldenPathSynthesizer` keeps thin static delegating shims so its public API stays stable.
 */

/**
 * @summary Emits a non-fatal family-resolution warning through an injected source-neutral sink.
 * Warning delivery must never change the family verdict, so a broken sink falls back to
 * `console.warn` and a broken fallback is swallowed.
 * @param {String} message
 * @param {Function} [warn=console.warn]
 * @private
 */
function emitWarning(message, warn=console.warn) {
    try {
        (typeof warn === 'function' ? warn : console.warn)(message)
    } catch {
        try {
            console.warn(message)
        } catch {
            // Warning transport is optional; family resolution is not.
        }
    }
}

/**
 * The roster's family value for a seat whose underlying model is not publicly known — an unreleased
 * preview behind a codename, where the seat itself cannot state its engine.
 *
 * **It COUNTS as differing for the cross-family mandate. Operator ruling, 2026-08-24.** That is a
 * decision, not a consequence of string comparison, and it is recorded here because the next reader
 * would otherwise re-derive it from `'unknown' !== 'claude'` and be right by accident.
 *
 * The trade, stated so nobody has to rediscover it: an `unknown` family cannot be SHOWN uncorrelated
 * with the author's, so admitting it assumes part of what the mandate checks. It was weighed against
 * the alternative — a guest seat whose approvals can never unblock anything is a seat with no
 * merge-path value — and for a Claude-family author it is the difference between two eligible
 * cross-family seats and three. The permissive reading won on that basis.
 * @type {String}
 */
export const UNKNOWN_FAMILY = 'unknown';

/**
 * GitHub's `authorAssociation` values that make an author one of ours. Any other value is an outside
 * author, whose family is the one their pull request names ({@link resolveCrossFamilyVerdict}).
 * @type {Set<String>}
 */
const MEMBER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Social Name → `@`-stripped GitHub login, derived from the canonical identity roster. The PR-body
 * self-id leads with the Social Name (`Authored by <Social Name> (…)`); this resolves it to the login
 * the family map keys on. The legacy `@identity` form is still parsed for transitional / pre-trim bodies.
 */
export const SOCIAL_NAME_TO_LOGIN = Object.freeze(Object.fromEntries(
    IDENTITIES
        .filter(identity => identity.name && identity.properties?.githubLogin)
        .map(identity => [identity.name, identity.properties.githubLogin.replace(/^@/, '')])
));

/**
 * Former `@<login>` handle → canonical resident resolution descriptor, derived from
 * `properties.formerLogins` in `ai/graph/identityRoots.mjs`.
 */
export const FORMER_LOGIN_TO_IDENTITY = Object.freeze(Object.fromEntries(
    IDENTITIES
        .filter(identity => identity.type === 'AgentIdentity' && Array.isArray(identity.properties?.formerLogins))
        .flatMap(identity => {
            const
                displayName  = identity.properties.displayName || identity.name || identity.id,
                githubLogin  = identity.properties.githubLogin.replace(/^@/, ''),
                formerLogins = Object.freeze([...identity.properties.formerLogins]);

            return identity.properties.formerLogins.map(rawFormer => {
                const formerLogin = rawFormer.startsWith('@') ? rawFormer : `@${rawFormer}`;

                return [
                    formerLogin,
                    Object.freeze({
                        id    : identity.id,
                        githubLogin,
                        displayName,
                        formerLogin,
                        formerLogins,
                        notice: `${formerLogin} resolved to ${identity.id} (${displayName})`
                    })
                ];
            });
        })
));

const FORMER_LOGIN_TOKEN_PATTERN = (() => {
    const
        escape  = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        handles = Object.keys(FORMER_LOGIN_TO_IDENTITY).sort((a, b) => b.length - a.length),
        bare    = handles.map(handle => escape(handle.slice(1)));

    return bare.length > 0
        ? new RegExp(`(?<![A-Za-z0-9])@(?:${bare.join('|')})(?![A-Za-z0-9@-])`, 'g')
        : null;
})();

/**
 * @summary Resolves a former maintainer handle (`@neo-fable`, `@neo-gpt`, `@neo-gemini-pro`, bare
 * or `AGENT:`-prefixed) to its current canonical `AgentIdentity` descriptor.
 * @param {*} handle Candidate handle or mailbox target.
 * @returns {Readonly<{id: String, githubLogin: String, displayName: String, formerLogin: String, formerLogins: ReadonlyArray<String>, notice: String}>|null}
 */
export function resolveAgentIdentityAlias(handle) {
    if (typeof handle !== 'string') return null;

    let value = handle.trim();
    if (!value) return null;

    if (value.startsWith('AGENT:')) {
        value = value.slice('AGENT:'.length).trim();
    }
    if (!value || value.includes(':')) return null;

    const bare = value.replace(/^@+/, '');
    if (!bare) return null;

    return FORMER_LOGIN_TO_IDENTITY[`@${bare}`] ?? null;
}

/**
 * @summary Expands an `@`-stripped or `@`-prefixed author handle into all canonical and
 * `formerLogins` bare-handle variants without introducing a new runtime reader of `identityRoots.mjs`.
 * @param {String|null|undefined} handle Candidate handle (`@neo-gemini-julia`, `neo-gemini-pro`, etc.).
 * @returns {Set<String>|null} Set of `@`-stripped handle variants, or `null` when empty/unscoped.
 */
export function expandAgentIdentityVariants(handle) {
    if (!handle) return null;

    const bare = String(handle).trim().replace(/^@+/, '');
    if (!bare) return null;

    const variants  = new Set([bare]);
    const canonical = resolveAgentIdentityAlias(`@${bare}`);

    if (canonical?.id) {
        variants.add(canonical.id.replace(/^@+/, ''));
        for (const login of canonical.formerLogins || []) {
            variants.add(String(login).replace(/^@+/, ''));
        }
    }

    for (const descriptor of Object.values(FORMER_LOGIN_TO_IDENTITY)) {
        const entryBare   = descriptor.id.replace(/^@+/, '');
        const formerBares = (descriptor.formerLogins || []).map(login => String(login).replace(/^@+/, ''));

        if (variants.has(entryBare) || formerBares.some(login => variants.has(login))) {
            variants.add(entryBare);
            for (const login of formerBares) {
                variants.add(login);
            }
        }
    }

    return variants;
}

/**
 * @summary Detects whole-token `@`-prefixed mentions of former logins in a query or text string
 * without matching sibling prefixes (`@neo-gpt-emmy`), email addresses (`neo-fable@neomjs.com`),
 * filesystem paths (`agents/neo-fable/memory`), or bare Fleet ids (`id neo-fable`), returning the
 * matched alias descriptors, an expanded retrieval query, and a human/agent-readable resolution notice.
 * @param {String} text Input query or prose.
 * @returns {{aliases: Object[], expandedQuery: String, notice: (String|null)}}
 */
export function resolveFormerLoginMentions(text) {
    if (typeof text !== 'string' || !text || !FORMER_LOGIN_TOKEN_PATTERN) {
        return {aliases: [], expandedQuery: typeof text === 'string' ? text : '', notice: null};
    }

    const
        seen    = new Set(),
        aliases = [];

    for (const match of text.matchAll(FORMER_LOGIN_TOKEN_PATTERN)) {
        const alias = resolveAgentIdentityAlias(match[0]);
        if (alias && !seen.has(alias.formerLogin)) {
            seen.add(alias.formerLogin);
            aliases.push(alias);
        }
    }

    if (aliases.length === 0) {
        return {aliases: [], expandedQuery: text, notice: null};
    }

    const
        canonicalTerms = [...new Set(aliases.map(alias => `${alias.id} ${alias.displayName}`))].join(' '),
        expandedQuery  = `${text} (${canonicalTerms})`,
        notice         = `Identity alias resolution: ${aliases.map(alias => `${alias.formerLogin} resolves to ${alias.id} (${alias.displayName})`).join('; ')}.`;

    return {aliases, expandedQuery, notice};
}

/**
 * @summary Normalizes an `identityRoots.mjs` GitHub login for local GitHub payload matching.
 *
 * AgentIdentity roots store canonical handles with a leading `@`, while GitHub API
 * payloads expose bare login strings. Keeping the conversion in one helper prevents
 * repo-enrichment projections from reintroducing hardcoded handle lists.
 *
 * @param {Object} identity AgentIdentity root entry.
 * @returns {String|null} Bare GitHub login, or `null` when unavailable.
 */
export function getIdentityGithubLogin(identity) {
    const login = identity.properties?.githubLogin;

    return typeof login === 'string' && login ? login.replace(/^@/, '') : null
}

/**
 * @summary Resolves one resident's model family through the identity trail — the hydration index
 * is the truth source; the flat registry property is the DOCUMENTED, retirement-gated fallback.
 *
 * Read order:
 *  1. **Era chain** (`migrateResident` → `buildHydrationIndex` → `index.currentEra.family`): the
 *     regenerable projection over the resident's validated era chain. No caching happens here, so
 *     no `isIndexCurrent` gate applies — every call projects the trail fresh (a consumer that
 *     caches the index owns that gate).
 *  2. **Flat `properties.modelFamily` fallback**: engaged exactly for residents the migration
 *     module refuses by design — post-epoch residents whose first era is observation-owned and
 *     does not exist until the graph-seeding slice lands. The fallback population is the
 *     mechanical witness of the flat-field retirement blocker: when it reaches zero, the
 *     era-owned flat fields can leave the registry entries.
 * @param {Object} identity AgentIdentity root entry.
 * @returns {String|undefined} The model family, or undefined when neither source resolves.
 */
export function resolveResidentFamily(identity) {
    const migrated = migrateResident(identity);

    if (migrated.valid) {
        const hydrated = buildHydrationIndex({identityNode: migrated.identity, episodes: migrated.episodes});

        if (hydrated.valid) {
            return hydrated.index.currentEra.family
        }
    }

    return identity?.properties?.modelFamily
}

/**
 * Registry entries keyed by canonical `@<identity>` id — the lookup seam for id-keyed family
 * resolution ({@link resolveResidentFamilyById}).
 * @type {Map<String,Object>}
 */
const IDENTITY_BY_ID = new Map(IDENTITIES.map(identity => [identity.id, identity]));

/**
 * @summary Resolves a model family by canonical identity id — era-chain-first for rostered
 * residents ({@link resolveResidentFamily}), `undefined` for ids outside the static registry.
 *
 * Consumers holding a GRAPH node (mailbox alias resolution, wake routing) call this with the
 * node id and fall back to the node's own flat property when it returns `undefined` — that
 * fallback population is runtime-provisioned identities (auto-provisioned at request time,
 * never in the static roster), the second retirement witness beside the post-epoch residents.
 * @param {String} id Canonical `@<identity>` node id.
 * @returns {String|undefined} The model family, or `undefined` when the id is not rostered.
 */
export function resolveResidentFamilyById(id) {
    const identity = IDENTITY_BY_ID.get(id);

    return identity ? resolveResidentFamily(identity) : undefined
}

/**
 * @summary Derives the core swarm login-to-family map from the AgentIdentity registry.
 *
 * `identityRoots.mjs` is the canonical handle indirection seam for named Neo maintainers.
 * Golden Path renders must consume that registry instead of duplicating agent handles in
 * daemon code. Family facts read through the identity trail ({@link resolveResidentFamily});
 * the flat property remains only as the documented post-epoch fallback until retirement.
 *
 * @returns {Object<String,String>} GitHub login to model-family map.
 */
export function getCoreSwarmAgentFamilies() {
    return Object.fromEntries(
        IDENTITIES
            .filter(identity =>
                identity.type === 'AgentIdentity' &&
                identity.properties?.accountType === 'agent' &&
                identity.properties?.githubLogin &&
                resolveResidentFamily(identity)
            )
            .map(identity => [
                getIdentityGithubLogin(identity),
                resolveResidentFamily(identity)
            ])
    )
}

/**
 * @summary Returns canonical Neo agent GitHub logins from `identityRoots.mjs`.
 *
 * @returns {String[]} Agent logins without leading `@`.
 */
export function getAgentLogins() {
    return Object.keys(getCoreSwarmAgentFamilies())
}

/**
 * @summary Extracts the canonical author login (`@`-stripped) from a PR body's `Authored by …`
 * self-id line, resolving both the Social-Name-led form and the legacy `@identity` form.
 *
 * The body self-id is the drift-free author source: the GitHub PR opener can mis-resolve (an MCP
 * `@me` identity-resolution drift stamps a different agent's login on the opener), but the body
 * declares its own canonical author. The current convention leads with the **Social Name**
 * (`Authored by <Social Name> (<Model>, <Wrapper>).`), resolved to a login via the identity roster;
 * the legacy `Authored by … @identity` form is still parsed for transitional / pre-trim bodies.
 * Returns null when no self-id is present (external bodies) or the Social Name is unregistered, so the
 * caller falls back to the advisory login. The pattern is **line-anchored** (`^…/m`) to the self-id
 * line, so a `Co-Authored by` trailer or prose that merely contains `Authored by` mid-line does not match.
 * @param {String} body
 * @returns {(String|null)} The `@`-stripped author login, or null.
 */
export function parseSelfIdLogin(body) {
    if (typeof body !== 'string') return null;

    // Legacy form first: `Authored by … @identity` (transitional / pre-trim bodies).
    const legacyMatch = body.match(/^Authored by[^\n]*?@([A-Za-z0-9-]+)/m);
    if (legacyMatch) {
        return resolveAgentIdentityAlias(legacyMatch[1])?.githubLogin || legacyMatch[1];
    }

    // Current form: `Authored by <Social Name> (…)` — resolve the Social Name to a login via the roster.
    const socialMatch = body.match(/^Authored by (.+?) \(/m);
    return socialMatch && Object.hasOwn(SOCIAL_NAME_TO_LOGIN, socialMatch[1].trim())
        ? SOCIAL_NAME_TO_LOGIN[socialMatch[1].trim()]
        : null
}

/**
 * @summary Resolves an author family from ALREADY-PARSED logins, so a caller can carry the canonical
 * self-id without carrying the body it came from.
 *
 * {@link resolveAuthorFamily} takes a PR and parses `body` itself, which is right for a caller that
 * already holds the body. The merge-readiness projection does not: its snapshot is compared by
 * `stableStringify` across two reads to detect source drift, so putting the raw `body` on it would
 * make **any** prose edit mid-read invalidate the observation. Parsing the self-id once and carrying
 * only the derived login keeps the drift signal pointed at what actually matters — a change to the
 * declared author invalidates it, a typo fix in the description does not.
 *
 * Precedence is identical to the body-parsing form and that is the whole point: the declared self-id
 * WINS over the opener login, because the GitHub opener can mis-resolve (an MCP `@me` drift stamps a
 * different agent's login on the PR) while the body declares its own canonical author. A gate that
 * read the opener would let that drift decide whether a merge is eligible.
 *
 * @param {Object} logins
 * @param {String|null} [logins.selfIdLogin] `@`-stripped login parsed from the body self-id.
 * @param {String|null} [logins.openerLogin] `@`-stripped GitHub opener login (advisory).
 * @param {Object} [agentFamilies=getCoreSwarmAgentFamilies()] Login-to-family map.
 * @param {Object} [options]
 * @param {Function} [options.warn=console.warn] Runtime-owner warning sink.
 * @returns {(String|undefined)} The model family, or undefined when neither login resolves.
 */
export function resolveAuthorFamilyFromLogins(
    {selfIdLogin = null, openerLogin = null} = {},
    agentFamilies = getCoreSwarmAgentFamilies(),
    {warn = console.warn} = {}
) {
    const
        selfIdFamily = selfIdLogin && Object.hasOwn(agentFamilies, selfIdLogin) ? agentFamilies[selfIdLogin] : undefined,
        openerFamily = openerLogin && Object.hasOwn(agentFamilies, openerLogin) ? agentFamilies[openerLogin] : undefined;

    if (selfIdFamily) {
        if (openerFamily && openerFamily !== selfIdFamily) {
            emitWarning(
                `[agentFamilyResolution] author identity drift — body self-id @${selfIdLogin} ` +
                `(${selfIdFamily}) != opener @${openerLogin} (${openerFamily}); using the canonical self-id.`,
                warn
            )
        }

        return selfIdFamily
    }

    return openerFamily
}

/**
 * @summary Resolves a PR author's model family from the canonical body self-id (Social-Name-led, or
 * legacy `@identity`), falling back to the drift-prone GitHub login as an advisory source.
 *
 * The body's self-declared `@identity` wins; the GitHub author login is advisory-only (used when the
 * body carries no self-id), and a body-vs-login family disagreement is logged as drift rather than
 * silently trusted. Model-name substring inference is deliberately NOT used — the self-id is the
 * canonical source, the login is the legacy bridge until every agent PR body carries `@identity`.
 * @param {Object} pr GitHub PR payload (`author`, `body`, `number`).
 * @param {Object} [agentFamilies=getCoreSwarmAgentFamilies()] Login-to-family map.
 * @param {Object} [options]
 * @param {Function} [options.warn=console.warn] Runtime-owner warning sink.
 * @returns {(String|undefined)} The model family, or undefined when neither source resolves.
 */
export function resolveAuthorFamily(
    pr,
    agentFamilies = getCoreSwarmAgentFamilies(),
    {warn = console.warn} = {}
) {
    const selfIdLogin  = parseSelfIdLogin(pr?.body),
          openerLogin  = pr?.author?.login,
          selfIdFamily = selfIdLogin && Object.hasOwn(agentFamilies, selfIdLogin) ? agentFamilies[selfIdLogin] : undefined,
          loginFamily  = openerLogin && Object.hasOwn(agentFamilies, openerLogin) ? agentFamilies[openerLogin] : undefined;

    if (selfIdFamily) {
        if (loginFamily && loginFamily !== selfIdFamily) {
            emitWarning(
                `[GoldenPathSynthesizer] PR #${pr.number}: author identity drift — body self-id ` +
                `@${selfIdLogin} (${selfIdFamily}) != GitHub login @${pr.author?.login} ` +
                `(${loginFamily}); using the canonical self-id.`,
                warn
            )
        }

        return selfIdFamily
    }

    return loginFamily
}

/**
 * @summary Resolves the model family that a submitted review SPENDS budget against.
 *
 * Separate from {@link resolveAuthorFamily} because the two answer different questions from
 * different evidence. An author is resolved through the PR body's self-id, which survives an
 * opener whose login mis-resolved. A reviewer has no such body convention: the submitting login
 * IS the act, so the login is the only honest source and no fallback exists to soften it.
 *
 * The verdict is a pair rather than a bare family, and that distinction is the whole point of
 * this function. A budget consumer must be able to tell "resolved to `gpt`" from "could not be
 * resolved", because those demand opposite handling — one spends a family's round, the other
 * must refuse rather than quietly spend nobody's. Returning `undefined` for both would let an
 * unclassifiable reviewer slip through whichever branch happened to be the permissive one.
 *
 * @param {Object} review GitHub review payload; `author.login` is the subject.
 * @param {Object} [agentFamilies=getCoreSwarmAgentFamilies()] Login-to-family map.
 * @returns {{classified: Boolean, family: (String|null), login: (String|null)}}
 */
export function resolveReviewerFamily(review, agentFamilies = getCoreSwarmAgentFamilies()) {
    const login = review?.author?.login || null;

    if (!login) return {classified: false, family: null, login: null};

    const key    = login.replace(/^@/, ''),
          family = Object.hasOwn(agentFamilies, key) ? agentFamilies[key] : undefined;

    return family
        ? {classified: true,  family, login}
        : {classified: false, family: null, login}
}

/**
 * @summary Groups submitted reviews by the family whose budget each one spends.
 *
 * The counting unit is the FAMILY, never the identity: two identities of one family reviewing the
 * same PR are one family's round, or a family could buy extra rounds by rotating seats. Counting
 * is by occurrence across the whole review population, so later heads and retractions cannot
 * refund a round that was already spent — a spent round is a fact about the review economy, not
 * about the current diff.
 *
 * Unclassifiable reviewers are returned SEPARATELY rather than dropped or bucketed under a
 * placeholder family. Dropping them would let an unrostered login review without limit; bucketing
 * them together would let two unrelated strangers share one budget. Neither is a decision this
 * function may make silently, so it reports and lets the admission point fail closed.
 *
 * The count dictionary has no prototype, so arbitrary family keys and absent counts stay data.
 *
 * @param {Object[]} reviews Submitted review payloads.
 * @param {Object} [agentFamilies=getCoreSwarmAgentFamilies()] Login-to-family map.
 * @returns {{byFamily: Object<String,Number>, unclassified: Array<{login: (String|null)}>}}
 */
export function groupReviewsByFamily(reviews = [], agentFamilies = getCoreSwarmAgentFamilies()) {
    const byFamily = Object.create(null), unclassified = [];

    for (const review of reviews) {
        const resolved = resolveReviewerFamily(review, agentFamilies);

        if (resolved.classified) byFamily[resolved.family] = (byFamily[resolved.family] || 0) + 1;
        else                     unclassified.push({login: resolved.login})
    }

    return {byFamily, unclassified}
}

/**
 * @summary Determines whether a PR has cross-family review coverage.
 *
 * @param {Object} pr GitHub PR payload from `gh pr list`.
 * @param {Object} [agentFamilies=getCoreSwarmAgentFamilies()] Login-to-family map.
 * @param {Object} [options]
 * @param {Function} [options.warn=console.warn] Runtime-owner warning sink.
 * @returns {Boolean}
 */
export function hasCrossFamilyReview(pr, agentFamilies = getCoreSwarmAgentFamilies(), options = {}) {
    const verdict = resolveCrossFamilyVerdict(pr, agentFamilies, options);

    // `null` (no author family to compare) maps to "any classified approver" here. For an outside
    // author whose pull request names no model, that is the ruling itself: any seat may approve. An
    // outside pull request that names a model gets a boolean verdict and never reaches this branch.
    // The verdict form keeps `null` distinct so a gate can decide for itself rather than inheriting a
    // report's charity.
    return verdict.crossFamily === null
        ? verdict.approvingFamilies.length > 0
        : verdict.crossFamily
}

/**
 * @summary The cross-family mandate as a VERDICT rather than a boolean — the shape a merge gate needs.
 *
 * `hasCrossFamilyReview` above answers a report line, where an optimistic guess costs a wrong word.
 * A gate cannot spend the same optimism, and the two differences are load-bearing:
 *
 * **1. Only an APPROVED review counts.** The mandate is "at least one cross-family *Approved*
 * review", so a cross-family `COMMENT` or `CHANGES_REQUESTED` is not coverage — it is the opposite
 * of coverage in the `CHANGES_REQUESTED` case. Reviews arrive in every state on the same
 * connection, so the state filter is the difference between counting approvals and counting
 * attention.
 *
 * **2. An outside author's family is the family its pull request names.** Operator ruling,
 * 2026-11-14: outside pull requests are presumed model-written, so one that names a model needs an
 * approval from another family, and one that names none may be approved by any seat. "Outside" is
 * GitHub's `authorAssociation` (not an owner, member or collaborator), so it is read only when the
 * caller passes that fact. The named families come from `pr.disclosedFamilies` when the caller derived
 * them, otherwise from the body and `pr.commitMessages` ({@link disclosedFamiliesOf}). A pull request
 * may name several families; an approval counts when its family is none of them. When the caller read
 * only some of the commits (`pr.disclosureTruncated`), the families it found may be only some of them.
 *
 * **3. No author family to compare reports `null`, not a verdict.** That is an outside pull request
 * that names no model (`outside: true`, `authorFamilies: []`), or an author who is neither rostered
 * nor known to be outside. `null` is deliberately neither `true` nor `false`; the gate tells the two
 * apart by `outside`. The gate decides; the resolver reports.
 *
 * The approving families are returned alongside the verdict because a blocker that cannot name who
 * approved and what family they belong to sends the reader back to the API to find out.
 *
 * @param {Object} pr GitHub PR payload (`author`, `body`, `reviews`; `authorAssociation`,
 *     `disclosedFamilies`, `disclosureTruncated` and `commitMessages` when the caller has them).
 * @param {Object} [agentFamilies=getCoreSwarmAgentFamilies()] Login-to-family map.
 * @param {Object} [options]
 * @param {Function} [options.warn=console.warn] Runtime-owner warning sink.
 * @returns {{crossFamily: (Boolean|null), authorFamily: (String|null), authorFamilies: String[], outside: Boolean,
 *     disclosureTruncated: Boolean, approvingFamilies: String[], unclassifiedApprovers: String[],
 *     approvalsTruncated: Boolean}}
 */
export function resolveCrossFamilyVerdict(pr, agentFamilies = getCoreSwarmAgentFamilies(), options = {}) {
    const
        canonicalLogin = login => {
            const bare = String(login ?? '').replace(/^@/, '').trim().toLowerCase();
            if (!bare) return null;
            const alias = resolveAgentIdentityAlias(bare);
            return (alias?.githubLogin ?? bare).replace(/^@/, '').toLowerCase();
        },
        aliasMappedLogin = login => {
            const bare = String(login ?? '').replace(/^@/, '').trim();
            if (!bare) return null;
            return resolveAgentIdentityAlias(bare.toLowerCase())?.githubLogin ?? bare;
        },
        // A caller that already resolved the canonical author passes it directly; everyone else
        // keeps the body-parsing path. Same precedence either way — the self-id wins over the opener.
        rostered          = (pr?.authorFamily ?? resolveAuthorFamily(pr, agentFamilies, options)) ?? null,
        outside           = !rostered && typeof pr?.authorAssociation === 'string' && !MEMBER_ASSOCIATIONS.has(pr.authorAssociation),
        disclosedFamilies = outside ? (pr.disclosedFamilies ?? disclosedFamiliesOf(pr)) : [],
        unreadCommits     = outside && Boolean(pr?.disclosureTruncated);

    let repairAuthorIds           = [],
        repairAuthorLogins        = [],
        repairAuthorFamilies      = [],
        repairEvidenceUnavailable = false,
        repairEvidenceCode        = null;

    if (outside) {
        const repair = evaluateOutsideRepairCommits({
            assistanceReceipts  : pr?.assistanceReceipts ?? [],
            commits             : pr?.commits,
            commitsComplete     : pr?.commitsComplete === true,
            commitsTotalCount   : pr?.commitsTotalCount ?? null,
            headRefOid          : pr?.headRefOid ?? null,
            mode                : 'legacy',
            opener              : pr?.author,
            sameActor           : (a, b) => {
                const ca = canonicalLogin(a?.login), cb = canonicalLogin(b?.login);
                return Boolean(ca && cb && ca === cb);
            },
            resolveActorIdentity: actor => {
                const mappedLogin = aliasMappedLogin(actor?.login);
                const res = resolveReviewerFamily(
                    {author: mappedLogin ? {...actor, login: mappedLogin} : actor},
                    agentFamilies
                );
                const id  = canonicalLogin(actor?.login);
                return {
                    classified: res.classified,
                    code      : res.classified ? null : 'repair-author-family-unclassified',
                    family    : res.family,
                    id,
                    login     : mappedLogin ?? actor?.login ?? null
                };
            }
        });
        if (repair.state !== 'complete') {
            repairEvidenceUnavailable = true;
            repairEvidenceCode        = repair.code;
        } else {
            repairAuthorIds      = [...repair.repairAuthorIds];
            repairAuthorLogins   = [...repair.repairAuthorLogins];
            repairAuthorFamilies = [...repair.repairAuthorFamilies];
        }
    }

    const
        authorFamilies = rostered
            ? [rostered]
            : outside
                ? [...new Set([...disclosedFamilies, ...repairAuthorFamilies])].sort()
                : [],
        approvalCommitOid = review => {
            const oid = review?.commit?.oid ?? review?.oid ?? null;
            return typeof oid === 'string' && oid.trim() ? oid.trim().toLowerCase() : null;
        },
        headOid           = typeof pr?.headRefOid === 'string' && pr.headRefOid.trim() ? pr.headRefOid.trim().toLowerCase() : null,
        reviews           = Array.isArray(pr?.reviews) ? pr.reviews : [],
        approvals         = reviews.filter(review => review?.state === 'APPROVED'),
        requireCurrentHead = outside && Boolean(headOid) &&
            (repairAuthorIds.length > 0 || approvals.some(review => Boolean(approvalCommitOid(review)))),
        excludedIdSet     = new Set(repairAuthorIds),
        excluded          = [],
        stale             = [],
        eligible          = [];

    for (const review of approvals) {
        const reviewerId = canonicalLogin(review?.author?.login);
        if (reviewerId && excludedIdSet.has(reviewerId)) {
            excluded.push(review?.author?.login);
        } else if (requireCurrentHead && approvalCommitOid(review) !== headOid) {
            stale.push(review?.author?.login);
        } else {
            eligible.push(review);
        }
    }

    const
        resolved              = eligible.map(review => {
            const mappedLogin = aliasMappedLogin(review?.author?.login);
            return resolveReviewerFamily(
                mappedLogin ? {...review, author: {...review.author, login: mappedLogin}} : review,
                agentFamilies
            );
        }),
        // `UNKNOWN_FAMILY` participates as an ordinary family value — see its declaration for the
        // operator ruling and the trade behind it. Deliberately NOT filtered out: an earlier cut of
        // this function treated it as unresolved, which was the honest-but-costly reading and is not
        // the one the swarm chose.
        approvingFamilies     = [...new Set(resolved.filter(item => item.classified).map(item => item.family))],
        unclassifiedApprovers = resolved.filter(item => !item.classified).map(item => item.login).filter(Boolean),
        excludedApprovers     = [...new Set(excluded.filter(Boolean))].sort(),
        staleApprovers        = [...new Set(stale.filter(Boolean))].sort();

    let crossFamily;
    if (eligible.length === 0 && (approvals.length > 0 && requireCurrentHead || repairAuthorIds.length > 0)) {
        crossFamily = false;
    } else if (authorFamilies.length === 0 && repairAuthorIds.length === 0) {
        crossFamily = null;
    } else if (eligible.length === 0) {
        crossFamily = false;
    } else if (authorFamilies.length === 0) {
        crossFamily = approvingFamilies.length > 0;
    } else {
        crossFamily = approvingFamilies.some(family => !authorFamilies.includes(family));
    }

    return {
        authorFamily             : authorFamilies.join(', ') || null,
        authorFamilies,
        outside,
        disclosureTruncated      : unreadCommits,
        repairAuthorIds,
        repairAuthorLogins,
        repairAuthorFamilies,
        repairEvidenceUnavailable,
        repairEvidenceCode,
        excludedApprovers,
        staleApprovers,
        approvingFamilies,
        unclassifiedApprovers,
        approvalsTruncated       : Boolean(pr?.approvalsTruncated),
        // A POSITIVE witness is decisive; a NEGATIVE over a truncated window is not a negative.
        //
        // The approvals connection is bounded (`reviews(last: 100)`), so a qualifying older approval
        // can sit outside the retained suffix. Finding a cross-family approver inside the window
        // settles the question whatever lies beyond it — one witness is enough. Finding none does
        // NOT, because the witness may simply be off the end: that is missing evidence, not evidence
        // of absence, and reporting it as `false` would state a fact the data cannot support.
        //
        // So truncation degrades a negative to `null`, which the consumer already fails closed on
        // with its own message. No author family short-circuits before any of it: comparing against
        // nothing would make every classified approver look cross-family.
        //
        // Unread commits and unavailable repair commit evidence mirror it: an unread commit or
        // repair diff may add an author family or exclude an approver, so they degrade any non-false
        // result. A known same-family miss (`false`) stands, since more excluded families/seats can
        // never rescue an already-excluded approval.
        crossFamily: (crossFamily === false && Boolean(pr?.approvalsTruncated)) ||
            (crossFamily !== false && (unreadCommits || repairEvidenceUnavailable))
            ? null
            : crossFamily
    }
}
