import path from 'path';
import {
    countBy,
    createDiagnosticError as createContractError
} from '../../memory-core/helpers/deploymentStateBridgeStore.mjs';

/**
 * @summary Normalizes and guards tenant repo-access config entries for server-side KB ingestion.
 *
 * The tenant repo-sync lane intentionally separates clean repository identity from
 * credential material. A tenant config entry may name a `credentialRef`, but `cloneUrl` and
 * `repoSlug` must stay safe for graph persistence, logs, and telemetry. Git credentials are
 * injected later by the Git mirror worker, not stored in the Knowledge Base config node.
 *
 * @see https://github.com/neomjs/neo/issues/11787
 * @see https://github.com/neomjs/neo/issues/16045
 */

const URL_WITH_USERINFO_RE   = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/iu;
const SCP_LIKE_USERINFO_RE   = /^[^/\s@:]+@[^/\s@:]+:/u;
const URL_SCHEME_RE          = /^[a-z][a-z0-9+.-]*:\/\//iu;
const SCP_LIKE_ENDPOINT_RE   = /^[^/\s:]{2,}:(?!\/\/)/u;
const ENV_CREDENTIAL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const SSH_USERNAME_RE        = /^[A-Za-z0-9._-]+$/u;
const SECRET_REPLACEMENT     = '[REDACTED]';

export const TenantRepoAccessStatus = Object.freeze({
    READY   : 'ready',
    DEGRADED: 'degraded',
    UNKNOWN : 'unknown'
});

export const TenantRepoAccessCode = Object.freeze({
    CREDENTIAL_RESOLVED: 'KB_TENANT_REPO_ACCESS_CREDENTIAL_RESOLVED',
    CREDENTIAL_INVALID : 'KB_TENANT_REPO_ACCESS_CREDENTIAL_INVALID',
    CREDENTIAL_REJECTED: 'KB_TENANT_REPO_ACCESS_CREDENTIAL_REJECTED',
    INSUFFICIENT_SCOPE : 'KB_TENANT_REPO_ACCESS_INSUFFICIENT_SCOPE',
    READY              : 'KB_TENANT_REPO_ACCESS_READY',
    TIMEOUT            : 'KB_TENANT_REPO_ACCESS_TIMEOUT',
    TRANSPORT_FAILED   : 'KB_TENANT_REPO_ACCESS_TRANSPORT_FAILED',
    DENIED_OR_NOT_FOUND: 'KB_TENANT_REPO_ACCESS_DENIED_OR_NOT_FOUND',
    REF_NOT_FOUND      : 'KB_TENANT_REPO_ACCESS_REF_NOT_FOUND',
    REF_UNVERIFIED     : 'KB_TENANT_REPO_ACCESS_REF_UNVERIFIED',
    PROBE_FAILED       : 'KB_TENANT_REPO_ACCESS_PROBE_FAILED',
    EVIDENCE_EXPIRED   : 'KB_TENANT_REPO_ACCESS_EVIDENCE_EXPIRED',
    PROBE_UNAVAILABLE  : 'KB_TENANT_REPO_ACCESS_PROBE_UNAVAILABLE',
    SYNC_FAILED        : 'KB_TENANT_REPO_ACCESS_SYNC_FAILED'
});

const TENANT_REPO_ACCESS_CODES_BY_STATUS = Object.freeze({
    [TenantRepoAccessStatus.READY]: Object.freeze([
        TenantRepoAccessCode.READY
    ]),
    [TenantRepoAccessStatus.DEGRADED]: Object.freeze([
        TenantRepoAccessCode.CREDENTIAL_INVALID,
        TenantRepoAccessCode.CREDENTIAL_REJECTED,
        TenantRepoAccessCode.INSUFFICIENT_SCOPE,
        TenantRepoAccessCode.TIMEOUT,
        TenantRepoAccessCode.TRANSPORT_FAILED,
        TenantRepoAccessCode.DENIED_OR_NOT_FOUND,
        TenantRepoAccessCode.REF_NOT_FOUND,
        TenantRepoAccessCode.PROBE_FAILED,
        TenantRepoAccessCode.SYNC_FAILED
    ]),
    [TenantRepoAccessStatus.UNKNOWN]: Object.freeze([
        TenantRepoAccessCode.REF_UNVERIFIED,
        TenantRepoAccessCode.EVIDENCE_EXPIRED,
        TenantRepoAccessCode.PROBE_UNAVAILABLE
    ])
});

const CREDENTIAL_REF_SPECS = Object.freeze({
    env : Object.freeze({field: 'name',     validate: value => ENV_CREDENTIAL_NAME_RE.test(value), message: 'Tenant repo env credentialRef requires a valid environment-variable name'}),
    file: Object.freeze({field: 'filePath', validate: Boolean,                                     message: 'Tenant repo file credentialRef requires filePath'}),
    ssh : Object.freeze({field: 'keyPath',  validate: Boolean,                                     message: 'Tenant repo ssh credentialRef requires keyPath'})
});

/**
 * @summary Allowlisted bootstrap diagnostic projection keyed by resolver status.
 * @member {Object<String, {errorCode: String|null, messageClass: String|null}>} KB_CONFIG_BOOTSTRAP_PROJECTION_BY_STATUS
 */
export const KB_CONFIG_BOOTSTRAP_PROJECTION_BY_STATUS = Object.freeze({
    missing        : {errorCode: null, messageClass: null},
    empty          : {errorCode: null, messageClass: null},
    loaded         : {errorCode: null, messageClass: null},
    'read-failed'  : {errorCode: 'KB_CONFIG_BOOTSTRAP_READ_FAILED', messageClass: 'filesystem-read'},
    'parse-failed' : {errorCode: 'KB_CONFIG_BOOTSTRAP_PARSE_FAILED', messageClass: 'yaml-parse'},
    'invalid-shape': {errorCode: 'KB_CONFIG_BOOTSTRAP_INVALID_SHAPE', messageClass: 'document-shape'}
});

/**
 * @summary Checks the strict public status/code pairing for tenant-repo access evidence.
 * @param {String} status Candidate readiness status.
 * @param {String} code Candidate stable readiness code.
 * @returns {Boolean}
 */
export function isTenantRepoAccessReadinessOutcome(status, code) {
    return TENANT_REPO_ACCESS_CODES_BY_STATUS[status]?.includes(code) === true;
}

/** @summary Reports whether a tenant repository config entry is disabled. */
export function isTenantRepoDisabled(repo) {
    return repo.disabled === true || repo.enabled === false;
}

/**
 * @summary Summarizes effective tenant-repo config and projects bounded bootstrap provenance.
 *
 * Bootstrap document content never crosses this public diagnostic boundary. Failure fields are
 * derived from the allowlisted status rather than copied from the upstream payload, preventing a
 * malformed diagnostic from carrying paths, YAML, tenant identities, credentials, or raw messages.
 *
 * @param {Object[]} repos Effective tenant repository entries.
 * @param {Object} [configDiagnostics] Resolver-owned bounded config diagnostics.
 * @returns {Object}
 */
export function summarizeTenantRepoConfig(repos, configDiagnostics) {
    const
        tierCounts    = countBy(repos, repo => repo.configTier || 'unreported'),
        disabledCount = repos.filter(isTenantRepoDisabled).length,
        bootstrap     = summarizeKbConfigBootstrapDiagnostic(configDiagnostics?.bootstrap),
        errors        = bootstrap?.errorCode
            ? [{reason: `kb-config-bootstrap-${bootstrap.status}`, code: bootstrap.errorCode, messageClass: bootstrap.messageClass}]
            : [];

    return {
        status   : errors.length > 0 ? 'degraded' : 'available',
        repoCount: repos.length,
        disabledCount,
        tierCounts,
        bootstrap,
        errors
    };
}

/**
 * @summary Reduces an internal bootstrap diagnostic to the public allowlisted projection.
 * @param {*} diagnostic Candidate resolver diagnostic.
 * @returns {Object|null} Safe bootstrap state, or `null` for a legacy absent diagnostic.
 */
export function summarizeKbConfigBootstrapDiagnostic(diagnostic) {
    if (diagnostic === null || diagnostic === undefined) return null;

    const
        candidateStatus = typeof diagnostic === 'object' ? diagnostic.status : null,
        status          = Object.hasOwn(KB_CONFIG_BOOTSTRAP_PROJECTION_BY_STATUS, candidateStatus) ? candidateStatus : 'invalid-shape',
        projection      = KB_CONFIG_BOOTSTRAP_PROJECTION_BY_STATUS[status],
        tenantCount     = status === 'missing' || status === 'empty'
            ? 0
            : status === 'loaded' && Number.isInteger(diagnostic.tenantCount) && diagnostic.tenantCount >= 0
                ? diagnostic.tenantCount
                : null;

    return {status, tenantCount, errorCode: projection.errorCode, messageClass: projection.messageClass};
}

/**
 * @summary Reduces one cached access result to its strict public allowlist.
 * @param {Object|null} candidate Process-local readiness candidate.
 * @param {Boolean} disabled Whether the repository is disabled.
 * @returns {{status: String, code: String|null, checkedAt: String|null}}
 */
export function summarizeTenantRepoAccessState(candidate, disabled) {
    if (disabled) return {status: 'not-required', code: null, checkedAt: null};

    const
        status    = candidate?.status,
        code      = typeof candidate?.code === 'string' ? candidate.code : null,
        checkedAt = typeof candidate?.checkedAt === 'string' && Number.isFinite(Date.parse(candidate.checkedAt))
            ? new Date(candidate.checkedAt).toISOString()
            : null;

    return checkedAt && isTenantRepoAccessReadinessOutcome(status, code)
        ? {status, code, checkedAt}
        : {status: 'unknown', code: null, checkedAt: null};
}

/**
 * @summary Builds aggregate access-readiness counts without exposing repository identities.
 * @param {Object[]} repoStates Redacted per-repo diagnostic rows.
 * @param {Boolean} stateAvailable Whether effective repo enumeration succeeded.
 * @returns {Object}
 */
export function summarizeTenantRepoAccessReadiness(repoStates, stateAvailable) {
    if (!stateAvailable) {
        return {status: 'unknown', requiredCount: null, readyCount: null, degradedCount: null, unknownCount: null, checkedCount: null};
    }

    const required = repoStates.filter(repo => !repo.disabled),
          summary  = {status: 'not-required', requiredCount: required.length, readyCount: 0, degradedCount: 0, unknownCount: 0, checkedCount: 0};

    for (const repo of required) {
        const status = repo.accessReadiness.status;

        if (status === 'ready')         summary.readyCount++;
        else if (status === 'degraded') summary.degradedCount++;
        else                            summary.unknownCount++;

        if (repo.accessReadiness.checkedAt) summary.checkedCount++;
    }

    summary.status = summary.degradedCount > 0
        ? 'degraded'
        : summary.unknownCount > 0 ? 'unknown' : summary.readyCount > 0 ? 'ready' : 'not-required';

    return summary;
}

// Stderr signatures, matched against ALREADY-REDACTED text. They exist because a remote operator
// with no host access must be able to tell "the credential is wrong" from "the credential lacks the
// scope" from "the network never reached the host" — three different fixes. Order is load-bearing:
// a scope failure also says "denied", and an auth failure also says "not found" on some providers,
// so the narrower signature has to win.
const ACCESS_TRANSPORT_RE = /could not resolve host|temporary failure in name resolution|network is unreachable|failed to connect|connection (?:timed out|refused|reset)|ssh: connect to host/iu;
const ACCESS_SCOPE_RE     = /write access to repository not granted|insufficient scope|requires? the [^\n]{0,40}scope|403 forbidden|resource not accessible by (?:personal access token|integration)/iu;
const ACCESS_REJECTED_RE  = /authentication failed|invalid username or password|could not read username|terminal prompts disabled|permission denied \(publickey|bad credentials|401 unauthorized/iu;
const ACCESS_ABSENT_RE    = /repository not found|does not appear to be a git repository|remote:? .{0,20}not found/iu;

/**
 * @summary Classifies a redacted Git access failure into the public access-readiness vocabulary.
 *
 * Single classifier for the whole lane. It lives beside the vocabulary it returns so the probe path
 * and the sync path cannot disagree — before this was shared, the sync path recognised exactly ONE
 * error code and flattened every other cause to `SYNC_FAILED`, discarding a classification the probe
 * path had already computed correctly. A remote operator then saw "sync failed" for an under-scoped
 * token, an absent repository, and an unreachable host alike.
 *
 * `DENIED_OR_NOT_FOUND` stays a deliberately COMBINED cause. Providers answer 404 for both "no
 * access" and "does not exist" on purpose, so that repository existence is not leakable by probing.
 * Splitting it would mean inventing a distinction the provider refuses to make; reporting the honest
 * combined cause is the accurate answer.
 *
 * @param {Error} error Redacted access error (never carries credential material).
 * @returns {String} A `TenantRepoAccessCode` value.
 */
export function classifyTenantRepoAccessFailure(error) {
    if (error?.code === 'KB_GITMIRROR_ACCESS_PROBE_TIMEOUT') return TenantRepoAccessCode.TIMEOUT;
    // The credential REFERENCE could not be resolved at all — a config defect, upstream of any
    // network call, and distinct from a credential the remote rejected.
    if (error?.code === 'KB_GITMIRROR_CREDENTIAL_REF_INVALID') return TenantRepoAccessCode.CREDENTIAL_INVALID;

    const stderr = String(error?.stderr || '');

    if (ACCESS_TRANSPORT_RE.test(stderr)) return TenantRepoAccessCode.TRANSPORT_FAILED;
    if (ACCESS_SCOPE_RE.test(stderr))     return TenantRepoAccessCode.INSUFFICIENT_SCOPE;
    if (ACCESS_REJECTED_RE.test(stderr))  return TenantRepoAccessCode.CREDENTIAL_REJECTED;
    if (ACCESS_ABSENT_RE.test(stderr))    return TenantRepoAccessCode.DENIED_OR_NOT_FOUND;

    // A Git process that ran and exited non-zero without a recognised signature is still evidence
    // that acquisition was refused; only a failure with no exit status at all is unclassifiable.
    if (Number.isInteger(error?.exitCode)) return TenantRepoAccessCode.DENIED_OR_NOT_FOUND;

    return TenantRepoAccessCode.PROBE_FAILED;
}

/**
 * @summary Escapes a string for safe literal use inside a regular expression.
 * @param {String} value String to escape.
 * @returns {String}
 * @private
 */
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * @summary Strips the terminal `.git` suffix and surrounding slashes from a repo identity segment.
 * @param {String} value Repo identity candidate.
 * @returns {String}
 * @private
 */
function stripRepoSuffix(value) {
    return value.replace(/^\/+/u, '').replace(/\/+$/u, '').replace(/\.git$/iu, '');
}

/**
 * @summary Normalizes one path segment used in tenant repo mirror paths.
 * @param {String} value Segment candidate.
 * @param {String} code Stable error code.
 * @param {String} label Human-readable segment label.
 * @returns {String}
 * @private
 */
function normalizeMirrorPathSegment(value, code, label) {
    const segment = String(value || '').trim();

    if (
        !segment ||
        segment === '.' ||
        segment === '..' ||
        segment.includes('/') ||
        segment.includes('\\') ||
        segment.includes('@') ||
        segment.includes(':') ||
        /\s/u.test(segment)
    ) {
        throw createContractError(code, `Tenant repo mirror path requires a clean ${label}`);
    }

    return segment;
}

/**
 * @summary Returns true when a clone URL embeds userinfo that could carry credentials.
 * @param {String} cloneUrl Candidate clone URL.
 * @returns {Boolean}
 */
export function hasCloneUrlUserInfo(cloneUrl) {
    const value = String(cloneUrl || '').trim();

    return URL_WITH_USERINFO_RE.test(value) || SCP_LIKE_USERINFO_RE.test(value);
}

/**
 * @summary Returns true when a clone URL is fetched over a transport rather than copied from a local path.
 *
 * The distinction is not cosmetic: git applies `--filter` only over a transport, and **ignores it silently
 * for local path clones** — so anything asserting a filter took effect must ask this question, and must ask
 * it about transport-ness rather than about a `://` scheme. `git@host:org/repo.git` carries no scheme and is
 * a documented tenant `cloneUrl` form; a scheme test excludes it and, with it, the assertion.
 *
 * Two accepted transport shapes, matching what config normalization already admits:
 * - scheme-qualified — `https://…`, `ssh://…`, `file://…`
 * - SCP-like — a colon appearing before any slash, with or without `user@`. A colon-before-slash is
 *   git's own SCP test; the `{2,}` guard keeps a single-character prefix out, so a Windows drive
 *   (`C:\repos\mirror`) stays a path rather than becoming a host.
 *
 * A single-character prefix is deliberately NOT transport: `C:\repos\mirror` is a Windows drive letter, and
 * git resolves the same ambiguity the same way. Everything else without a colon-before-slash is a path.
 *
 * Found by @neo-opus-grace, whose review showed the scheme test skipped the guard on the one URL form where
 * nothing else looks.
 *
 * @param {String} cloneUrl Candidate clone URL.
 * @returns {Boolean}
 */
export function isTransportCloneUrl(cloneUrl) {
    const value = String(cloneUrl || '').trim();

    return URL_SCHEME_RE.test(value) || SCP_LIKE_ENDPOINT_RE.test(value);
}

/**
 * @summary Returns true only for a non-secret SSH login name in a clone endpoint.
 * @param {String} cloneUrl Candidate clone URL.
 * @returns {Boolean}
 * @private
 */
function hasCleanSshUsername(cloneUrl) {
    const value = String(cloneUrl || '').trim();

    try {
        const url      = new URL(value);
        const username = decodeURIComponent(url.username);

        return url.protocol === 'ssh:'
            && !url.password
            && SSH_USERNAME_RE.test(username);
    } catch {
        const match = value.match(/^([^/\s@:]+)@([^/\s@:]+):(.+)$/u);

        return Boolean(match && SSH_USERNAME_RE.test(match[1]));
    }
}

/**
 * @summary Throws when a clone URL contains credential-shaped material.
 * @param {String} cloneUrl Candidate clone URL.
 * @returns {String} Trimmed clone URL.
 */
export function assertCleanCloneUrl(cloneUrl) {
    const value = String(cloneUrl || '').trim();

    if (!value) {
        throw createContractError(
            'KB_TENANT_REPO_CLONE_URL_REQUIRED',
            'Tenant repo config requires a non-empty cloneUrl'
        );
    }

    if (hasCloneUrlUserInfo(value) && !hasCleanSshUsername(value)) {
        throw createContractError(
            'KB_TENANT_REPO_CLONE_URL_CREDENTIALS',
            'Tenant repo cloneUrl must not embed userinfo or credentials'
        );
    }

    if (/[?#]/u.test(value)) {
        throw createContractError(
            'KB_TENANT_REPO_CLONE_URL_CREDENTIALS',
            'Tenant repo cloneUrl must not include query strings or fragments'
        );
    }

    return value;
}

/**
 * @summary Derives a deterministic, credential-free repo slug from a clean clone URL.
 *
 * The output is `host/org/repo` for URL-style clone URLs, or `host/path` for clean scp-like
 * clone strings. Caller-provided `repoSlug` values pass through {@link normalizeRepoSlug}
 * instead; this helper only fills the omission case.
 *
 * @param {String} cloneUrl Clean clone URL.
 * @returns {String}
 */
export function deriveRepoSlugFromCloneUrl(cloneUrl) {
    const value = assertCleanCloneUrl(cloneUrl);

    try {
        const url = new URL(value);

        if (!url.hostname || !url.pathname || url.pathname === '/') {
            throw new Error('missing repo path');
        }

        return normalizeRepoSlug(`${url.hostname}/${stripRepoSuffix(url.pathname)}`);
    } catch (error) {
        const scpLike = value.match(/^(?:[^/\s@:]+@)?([^/\s@:]+):(.+)$/u);

        if (scpLike) {
            return normalizeRepoSlug(`${scpLike[1]}/${stripRepoSuffix(scpLike[2])}`);
        }

        throw createContractError(
            'KB_TENANT_REPO_CLONE_URL_INVALID',
            'Tenant repo cloneUrl must be a clean URL or host:path git reference'
        );
    }
}

/**
 * @summary Normalizes a repo slug while keeping it safe for graph persistence and logs.
 * @param {String} repoSlug Repo slug candidate.
 * @returns {String}
 */
export function normalizeRepoSlug(repoSlug) {
    const value = stripRepoSuffix(String(repoSlug || '').trim());

    if (!value) {
        throw createContractError(
            'KB_TENANT_REPO_SLUG_REQUIRED',
            'Tenant repo config requires a repoSlug or derivable cloneUrl'
        );
    }

    if (
        value.includes('://') ||
        value.includes('@') ||
        value.includes(':') ||
        value.includes('..') ||
        value.startsWith('/') ||
        value.includes('\\') ||
        /[\s?#]/u.test(value)
    ) {
        throw createContractError(
            'KB_TENANT_REPO_SLUG_INVALID',
            'Tenant repo repoSlug must be a clean repository identity'
        );
    }

    return value;
}

/**
 * @summary Normalizes the shared, reference-only credential grammar for tenant repositories.
 *
 * Supported string forms are `none`, `env:NAME`, `file:/path`, and `ssh:/path`.
 * A bare environment-variable name remains supported for backward compatibility, but
 * any string containing an unknown scheme delimiter is rejected instead of being
 * reinterpreted as an environment-variable name.
 *
 * Object forms use the same four `type` values and the corresponding `name`,
 * `filePath`, or `keyPath` property. The returned object contains only fields consumed
 * by GitMirror, preventing unrelated config data from crossing the credential boundary.
 *
 * @param {String|Object|null} credentialRef Durable credential reference.
 * @param {Object} [options]
 * @param {Boolean} [options.allowOmitted=false] Allow `null` / `undefined` for local GitMirror callers.
 * @returns {Object|null}
 */
export function normalizeTenantRepoCredentialRef(credentialRef, {allowOmitted = false} = {}) {
    if (credentialRef === null || credentialRef === undefined) {
        if (allowOmitted) return null;

        throw createContractError('KB_TENANT_REPO_CREDENTIAL_REF_REQUIRED', 'Tenant repo config entries require credentialRef');
    }

    const invalidRef = message => createContractError('KB_TENANT_REPO_CREDENTIAL_REF_INVALID', message);
    let candidate;

    if (typeof credentialRef === 'string') {
        const value = credentialRef.trim();

        if (!value) throw invalidRef('Tenant repo credentialRef must be a non-empty supported reference');
        if (value === 'none') return {type: 'none'};

        const separatorIndex = value.indexOf(':');

        if (separatorIndex === -1) {
            candidate = {type: 'env', name: value};
        } else {
            const
                type   = value.slice(0, separatorIndex),
                target = value.slice(separatorIndex + 1).trim();

            if (!Object.hasOwn(CREDENTIAL_REF_SPECS, type)) {
                throw invalidRef('Tenant repo credentialRef uses an unsupported scheme');
            }

            candidate = {type, [CREDENTIAL_REF_SPECS[type].field]: target};
        }
    } else if (typeof credentialRef === 'object' && !Array.isArray(credentialRef)) {
        candidate = credentialRef;
    } else {
        throw invalidRef('Tenant repo credentialRef must be a supported string or object reference');
    }

    const type = candidate.type;

    if (!['none', 'env', 'file', 'ssh'].includes(type)) {
        throw invalidRef('Tenant repo credentialRef uses an unsupported type');
    }

    const normalized = {type};

    if (type !== 'none') {
        const spec  = CREDENTIAL_REF_SPECS[type],
              value = typeof candidate[spec.field] === 'string' ? candidate[spec.field].trim() : '';

        if (!spec.validate(value)) throw invalidRef(spec.message);
        normalized[spec.field] = value;
    }

    if (Object.hasOwn(candidate, 'username')) {
        const username = typeof candidate.username === 'string' ? candidate.username.trim() : '';

        if (!['env', 'file'].includes(type) || !username || /[\r\n]/u.test(username)) {
            throw invalidRef('Tenant repo env/file credentialRef username must be a non-empty single-line string');
        }

        normalized.username = username;
    }

    return normalized;
}

/**
 * @summary Normalizes one tenant repo-access config entry and enforces the no-secret boundary.
 * @param {Object} entry Tenant repo-access config entry.
 * @param {String} [entry.branchRef] Optional git ref (branch / tag / sha) to ingest from. When
 *     omitted the downstream envelope builder defaults to `'HEAD'` (= remote default branch).
 *     Useful for tenants whose canonical product-source-of-truth branch differs from the
 *     repo's default branch (e.g., trunk-based teams using `dev` as integration line and
 *     `main` as release-tag-only).
 * @returns {{cloneUrl: String, credentialRef: (String|Object), repoSlug: String, branchRef: String}} `branchRef` only present when configured.
 */
export function normalizeTenantRepoEntry(entry = {}) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw createContractError(
            'KB_TENANT_REPO_ENTRY_INVALID',
            'Tenant repo config entries must be objects'
        );
    }

    const cloneUrl = assertCleanCloneUrl(entry.cloneUrl);

    if (!entry.credentialRef) {
        throw createContractError(
            'KB_TENANT_REPO_CREDENTIAL_REF_REQUIRED',
            'Tenant repo config entries require credentialRef'
        );
    }

    normalizeTenantRepoCredentialRef(entry.credentialRef);

    if (Object.hasOwn(entry, 'branchRef') && (typeof entry.branchRef !== 'string' || entry.branchRef.trim() === '')) {
        throw createContractError(
            'KB_TENANT_REPO_ENTRY_INVALID',
            'Tenant repo config branchRef must be a non-empty string when present'
        );
    }

    return {
        ...entry,
        cloneUrl,
        credentialRef: entry.credentialRef,
        repoSlug     : entry.repoSlug ? normalizeRepoSlug(entry.repoSlug) : deriveRepoSlugFromCloneUrl(cloneUrl)
    };
}

/**
 * @summary Normalizes an optional `tenantRepos` config array.
 * @param {Object} config Tenant KB config payload.
 * @returns {Object}
 */
export function normalizeTenantRepoConfig(config = {}) {
    if (!Object.hasOwn(config, 'tenantRepos')) {
        return config;
    }

    if (!Array.isArray(config.tenantRepos)) {
        throw createContractError(
            'KB_TENANT_REPOS_INVALID',
            'Tenant repo config tenantRepos must be an array'
        );
    }

    return {
        ...config,
        tenantRepos: config.tenantRepos.map(entry => normalizeTenantRepoEntry(entry))
    };
}

/**
 * @summary Derives the credential-free local mirror path for a tenant repo.
 *
 * This helper intentionally only maps already-normalized identity values to a filesystem path.
 * Git clone/fetch lifecycle and credential injection remain owned by the Git mirror primitive.
 *
 * @param {Object} data
 * @param {String} data.mirrorRoot Root directory for tenant repo mirrors.
 * @param {String} data.tenantId Tenant id.
 * @param {String} data.repoSlug Clean repo slug.
 * @returns {String}
 */
export function deriveTenantRepoMirrorPath({mirrorRoot, tenantId, repoSlug} = {}) {
    const root = String(mirrorRoot || '').trim();

    if (!root) {
        throw createContractError(
            'KB_TENANT_REPO_MIRROR_ROOT_REQUIRED',
            'Tenant repo mirror path requires mirrorRoot'
        );
    }

    const tenantSegment = normalizeMirrorPathSegment(
        tenantId,
        'KB_TENANT_REPO_MIRROR_TENANT_INVALID',
        'tenantId'
    );
    const repoSegments = normalizeRepoSlug(repoSlug)
        .split('/')
        .map(segment => normalizeMirrorPathSegment(
            segment,
            'KB_TENANT_REPO_MIRROR_REPO_INVALID',
            'repoSlug segment'
        ));

    return path.join(root, 'tenant-repos', tenantSegment, ...repoSegments);
}

/**
 * @summary Redacts tenant repo credentials from strings or structured log payloads.
 *
 * This is deliberately small: it strips URL/scp-style userinfo and replaces explicit secret hints.
 * The helper is for defensive log formatting; credential acquisition remains outside this module.
 *
 * @param {*} input String, array, object, or primitive to redact.
 * @param {Object} [options]
 * @param {String[]} [options.secretHints] Optional known secret values to replace.
 * @returns {*} A redacted copy of `input`.
 */
export function redactTenantRepoSecrets(input, {secretHints = []} = {}) {
    if (typeof input === 'string') {
        let redacted = input
            .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/giu, `$1${SECRET_REPLACEMENT}@`)
            .replace(/(^|\s)([^/\s@:]+)@([^/\s@:]+:)/gu, `$1${SECRET_REPLACEMENT}@$3`);

        for (const secret of secretHints) {
            if (typeof secret === 'string' && secret.length > 0) {
                redacted = redacted.replace(new RegExp(escapeRegExp(secret), 'gu'), SECRET_REPLACEMENT);
            }
        }

        return redacted;
    }

    if (Array.isArray(input)) {
        return input.map(item => redactTenantRepoSecrets(item, {secretHints}));
    }

    if (input && typeof input === 'object') {
        return Object.fromEntries(
            Object.entries(input).map(([key, value]) => [key, redactTenantRepoSecrets(value, {secretHints})])
        );
    }

    return input;
}
