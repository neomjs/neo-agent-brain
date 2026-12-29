import path from 'path';

/**
 * The one shape every seat path segment must have: lowercase letters, digits, `.`, `_` and `-`, at
 * most 100 characters, never a leading `-` and never `.` or `..`. Lowercase only because the default
 * macOS volume is case-insensitive: `Ada` and `ada` would otherwise share a folder.
 * @type {RegExp}
 * @private
 */
const SEGMENT = /^(?!\.{1,2}$)(?!-)[a-z0-9._-]{1,100}$/;

/**
 * The segment under an agent's folder that holds its harness homes. No clone owner may take it, so a
 * checkout can never land inside a harness home.
 * @type {String}
 */
export const HARNESS_SEGMENT = 'harness';

/**
 * The segment under an agent's folder that holds the memory the seat keeps whichever checkout it opens.
 * No clone owner may take it, so a checkout can never land inside that memory.
 * @type {String}
 */
export const MEMORY_SEGMENT = 'memory';

/**
 * The segment under an agent's folder that holds expiry-dated throwaway outputs (`throwaway/<YYYY-MM-DD>/...`)
 * reclaimed automatically by the Fleet host (`hostThrowawayCleanup.mjs`). No clone owner may take it, so a
 * checkout can never collide with host-managed throwaway reclamation.
 * @type {String}
 */
export const THROWAWAY_SEGMENT = 'throwaway';

/**
 * What each reserved owner segment holds, for the refusal.
 * @type {Object<String, String>}
 * @private
 */
const RESERVED_OWNERS = {
    [HARNESS_SEGMENT]  : "an agent's harness homes",
    [MEMORY_SEGMENT]   : "an agent's memory",
    [THROWAWAY_SEGMENT]: "an agent's throwaway outputs"
};

/**
 * The forges a seat's repository can live on. `github` is the default and is never recorded; `gitlab`
 * is, because a self-hosted host does not say which forge it is.
 * @type {ReadonlyArray<String>}
 */
export const REPO_FORGES = Object.freeze(['github', 'gitlab']);

/**
 * @summary Derive the managed checkout path of a Fleet agent's clone of a repo:
 * `<managedRoot>/<agentId>/<owner>/<repo>`, the layout a person would make by hand.
 *
 * The pure half of Fleet repo provisioning: path math only, with no fs / git / env / config access.
 * The clone / locate / health-check consumes it.
 *
 * Two invariants are load-bearing because Claude file-memory is **keyed by the checkout path**:
 * - **Stable:** identical inputs map to the identical path, so an agent's memory never forks.
 * - **Collision-free:** every segment is the raw value itself — an invalid value is refused, never
 *   rewritten — so distinct agents or repos never share a path.
 *
 * The values are untrusted (an agent id may be any explicit string), so each segment is validated by
 * {@link assertSeatSegment} and the resolved path is asserted to stay **contained** under
 * `managedRoot`.
 *
 * `managedRoot` is required, never defaulted, derived or read from env here: the composing
 * entrypoint passes the resolved `AiConfig.fleet.agentsRoot`.
 *
 * @param {Object} options
 * @param {String} options.managedRoot An absolute path to the trusted agents root.
 * @param {String} options.agentId     The Fleet agent id (untrusted).
 * @param {String} options.repoSlug    `<owner>/<repo>`, e.g. `'neomjs/neo'`, or deeper for a GitLab
 * project in nested groups (untrusted).
 * @returns {String} `<managedRoot>/<agentId>/<owner>/…/<repo>`, absolute, stable, contained.
 * @throws {Error} If `managedRoot` is not an absolute path, `repoSlug` has fewer than two segments, a
 * segment fails {@link assertSeatSegment}, the owner is {@link HARNESS_SEGMENT}, {@link MEMORY_SEGMENT},
 * or {@link THROWAWAY_SEGMENT}, or (defense-in-depth) the resolved path escapes `managedRoot`.
 */
export function deriveAgentRepoPath({managedRoot, agentId, repoSlug} = {}) {
    const root = assertRoot(managedRoot, 'managedRoot', 'deriveAgentRepoPath');

    assertSeatSegment(agentId, 'agentId', 'deriveAgentRepoPath');

    return assertContained(root, path.resolve(root, agentId, ...assertRepoSlug(repoSlug, 'deriveAgentRepoPath')), 'deriveAgentRepoPath')
}

/**
 * @summary The working checkout of a seat this Fleet launches, the only one it may write to while the seat runs.
 * @param {Object}      options
 * @param {Object|null} options.agent       The seat's internal definition.
 * @param {String}      options.managedRoot The resolved agents root.
 * @returns {String|null} `null` for a seat another harness launches, a raw launch, a seat without a repository or
 * with a home recorded under another root, and a slug that names no checkout.
 */
export function deriveManagedCheckout({agent, managedRoot}) {
    const repoSlug = agent?.metadata?.repo?.repoSlug;

    if (!repoSlug || agent.launchOwner !== 'fleet' || agent.metadata.launch ||
        !path.isAbsolute(managedRoot || '') || agent.seatHome !== path.join(managedRoot, agent.id)) {
        return null
    }

    try {
        return deriveAgentRepoPath({managedRoot, agentId: agent.id, repoSlug})
    } catch {
        return null
    }
}

/**
 * @summary Refuse any repo slug that could not name a seat's checkout: `<owner>/<repo>` or deeper (a
 * GitLab project in nested groups), every part a seat segment, and never a reserved owner
 * ({@link HARNESS_SEGMENT}, {@link MEMORY_SEGMENT}, {@link THROWAWAY_SEGMENT}). How deep a forge allows is the registration rule's
 * (`FleetManager`), not the path's: a GitHub slug registers as exactly `<owner>/<repo>`.
 * @param {*} repoSlug
 * @param {String} caller For the error message
 * @returns {String[]} The segments, `[owner, …groups, repo]`.
 * @throws {Error} On any other shape.
 */
export function assertRepoSlug(repoSlug, caller) {
    const segments = typeof repoSlug === 'string' ? repoSlug.split('/') : [];

    if (segments.length < 2) {
        throw new Error(`${caller}: 'repoSlug' must be '<owner>/<repo>' or deeper, received '${repoSlug}'.`);
    }

    segments.forEach((segment, index) => assertSeatSegment(segment, index === 0 ? 'owner' : 'repo', caller));

    if (Object.hasOwn(RESERVED_OWNERS, segments[0])) {
        throw new Error(`${caller}: the owner '${segments[0]}' is reserved for ${RESERVED_OWNERS[segments[0]]}.`);
    }

    return segments
}

/**
 * @summary Refuse a seat's repositories whose checkouts would collide: two slugs that derive one path,
 * or one checkout nested inside another (a GitLab `acme/tools/cli` beside `acme/tools`, or one slug on
 * two forges). Seats never share a folder, so the rule runs over one seat's set.
 * @param {String[]} repoSlugs One seat's validated slugs: its working repository and the others.
 * @param {String} caller For the error message
 * @throws {Error} Naming the rule, never the values.
 */
export function assertNoCheckoutCollision(repoSlugs, caller) {
    const paths = repoSlugs.map(repoSlug => repoSlug.split('/'));

    paths.forEach((a, i) => paths.slice(i + 1).forEach(b => {
        const [shorter, longer] = a.length <= b.length ? [a, b] : [b, a];

        if (shorter.every((segment, index) => segment === longer[index])) {
            throw new Error(`${caller}: two of the seat's repositories would share one checkout, or nest one inside the other.`)
        }
    }))
}

/**
 * @summary Refuse any value that is not a valid seat path segment. Nothing is sanitized: a lossy
 * rewrite is what once needed a hash to stay collision-free.
 * @param {*}      value  The untrusted value.
 * @param {String} name   The argument name, for the error.
 * @param {String} caller The deriving function, for the error.
 * @throws {Error} If `value` is not a string matching the segment shape.
 */
export function assertSeatSegment(value, name, caller) {
    if (typeof value !== 'string' || !SEGMENT.test(value)) {
        throw new Error(
            `${caller}: '${name}' must be 1–100 lowercase letters, digits, '.', '_' or '-' (not '.', '..' ` +
            `or a leading '-'), received '${value}'.`
        )
    }
}

/**
 * @summary Guard the trusted root: a non-empty absolute path.
 * @param {*}      value  The root.
 * @param {String} name   The argument name, for the error.
 * @param {String} caller The deriving function, for the error.
 * @returns {String} The resolved root.
 * @throws {Error} If `value` is not a non-empty absolute path.
 */
export function assertRoot(value, name, caller) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) {
        throw new Error(`${caller}: '${name}' must be an absolute path, received '${value}'.`)
    }

    return path.resolve(value)
}

/**
 * @summary Defense-in-depth over the segment rule: the resolved path must stay strictly within the
 * root. `path.relative` is the robust containment idiom (a root of `/`, cross-drive targets).
 * @param {String} root   The resolved root.
 * @param {String} target The resolved path.
 * @param {String} caller The deriving function, for the error.
 * @returns {String} `target`.
 * @throws {Error} If `target` escapes `root`.
 */
export function assertContained(root, target, caller) {
    const rel = path.relative(root, target);

    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`${caller}: the derived path escaped the root ('${target}').`)
    }

    return target
}
