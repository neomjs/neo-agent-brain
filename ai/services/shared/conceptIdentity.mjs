import path                      from 'node:path';
import {isIgnoredRepositoryPath} from './conceptEdgeValidation.mjs';

/**
 * @module ai/services/shared/conceptIdentity
 * @summary Canonical tenant-qualified concept ID, tenant-file graph ID, and provenance contract.
 *
 * Pure, Neo-free identity primitives shared by `ConceptService`, `ConceptDiscoveryService`,
 * `ConceptIngestor`, `GraphService`, `conceptAnchoredRetrieval`, `conceptSliceBuilder`,
 * `conceptWalkKbFileGate`, and `rekeyConceptStore`.
 *
 * ## Concept ID Grammar
 *
 * Every concept row ID derives deterministically from `(tenantId, repoSlug?, name)`:
 *
 * - **Tenant-wide / cross-repository concept** (`repoSlug` omitted — a concept spanning
 *   multiple repositories carries `repoSlug` on its `file:` edges rather than one node owner):
 *   `concept:<encodedTenant>::<slug>`
 *   Example: `concept:neo-shared::off-main-thread`, `concept:tenant-a::order-pipeline`
 *
 * - **Repository-scoped concept** (`repoSlug` explicitly provided):
 *   `concept:<encodedTenant>:<encodedRepoSlug>::<slug>`
 *   Example: `concept:tenant-a:acme/orders::order-pipeline`
 *
 * `<encodedTenant>` and `<encodedRepoSlug>` percent-encode `%` (`%25`) and `:` (`%3A`), making
 * `:` and `::` unambiguous delimiters and guaranteeing injectivity across all `(tenant, repoSlug?, slug)`
 * tuples. `<slug>` is lower-kebab `[a-z0-9-]+` normalized from `name` (or a seed slug).
 */

export const CONCEPT_ID_PREFIX         = 'concept:';
export const FILE_ID_PREFIX            = 'file:';
export const EXT_ID_PREFIX             = 'ext:';
export const DEFAULT_CONCEPT_TENANT_ID = 'neo-shared';

export const CONCEPT_ORIGINS = Object.freeze({
    DISCOVERY: 'discovery',
    SEED     : 'seed'
});

export const VALID_CONCEPT_ORIGINS = new Set(Object.values(CONCEPT_ORIGINS));

const SEMANTIC_ID_PREFIXES = /^(CONCEPT|CLASS|PROCESS):/i;

/**
 * @summary Percent-encodes `%` and `:` inside a concept/file scope segment so delimiters remain bijective.
 * @param {String} value Non-empty segment string.
 * @returns {String}
 */
export function encodeConceptIdSegment(value) {
    return String(value).replace(/%/g, '%25').replace(/:/g, '%3A');
}

/**
 * @summary Reverses {@link encodeConceptIdSegment} in one pass.
 * @param {String} value Encoded segment string.
 * @returns {String}
 */
export function decodeConceptIdSegment(value) {
    return String(value).replace(/%(3A|25)/gi, (_, hex) => hex.toUpperCase() === '3A' ? ':' : '%');
}

/**
 * @summary Normalizes a tenant identifier by trimming whitespace and stripping a leading `@`.
 * @param {String|null|undefined} tenant Raw tenant identifier.
 * @returns {String|null} Normalized tenant identifier, or `null` when absent/empty.
 */
export function normalizeTenantId(tenant) {
    if (tenant == null) return null;

    const trimmed = String(tenant).trim();
    if (!trimmed) return null;

    const stripped = trimmed.startsWith('@') ? trimmed.slice(1).trim() : trimmed;
    return stripped.length > 0 ? stripped : null;
}

/**
 * @summary Normalizes an optional repository slug (e.g. `'acme/orders'`).
 * @param {String|null|undefined} repoSlug Raw repository slug.
 * @returns {String|null} Normalized POSIX-like slug, or `null` when omitted/empty.
 */
export function normalizeRepoSlug(repoSlug) {
    if (repoSlug == null) return null;

    const normalized = String(repoSlug)
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '');

    return normalized.length > 0 ? normalized : null;
}

/**
 * @summary Normalizes a raw concept name or legacy slug into a lower-kebab slug (`[a-z0-9-]+`).
 * @param {String} value Raw concept name, alias, or legacy ID.
 * @returns {String}
 */
export function normalizeConceptSlug(value) {
    if (typeof value !== 'string') return '';

    return value
        .trim()
        .replace(SEMANTIC_ID_PREFIXES, '')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
}

/**
 * @summary Parses a tenant-qualified concept ID (`concept:<tenant>[::<slug>|:<repoSlug>::<slug>]`).
 *
 * Legacy IDs (`'off-main-thread'`, `'CONCEPT:GoldenPath'`) parse cleanly with `qualified: false`
 * and their lower-kebab `slug` intact so lexical clustering remains backward-compatible.
 *
 * @param {String} conceptId Candidate concept ID.
 * @returns {{qualified: Boolean, tenant: String|null, repoSlug: String|null, slug: String}}
 */
export function parseConceptId(conceptId) {
    if (typeof conceptId !== 'string') {
        return {qualified: false, tenant: null, repoSlug: null, slug: ''};
    }

    const trimmed = conceptId.trim();

    if (trimmed.startsWith(CONCEPT_ID_PREFIX)) {
        const body     = trimmed.slice(CONCEPT_ID_PREFIX.length);
        const sepIndex = body.indexOf('::');

        if (sepIndex > 0 && body.indexOf('::', sepIndex + 2) === -1) {
            const
                scopePart = body.slice(0, sepIndex),
                slugPart  = body.slice(sepIndex + 2),
                segments  = scopePart.split(':');

            if (
                slugPart.length > 0
                && !slugPart.includes(':')
                && (segments.length === 1 || segments.length === 2)
                && segments.every(seg => seg.length > 0)
            ) {
                const
                    tenant   = normalizeTenantId(decodeConceptIdSegment(segments[0])),
                    repoSlug = segments.length === 2 ? normalizeRepoSlug(decodeConceptIdSegment(segments[1])) : null,
                    slug     = normalizeConceptSlug(slugPart);

                if (tenant && slug && (segments.length === 1 || repoSlug)) {
                    return {qualified: true, tenant, repoSlug, slug};
                }
            }
        }
    }

    return {
        qualified: false,
        tenant   : null,
        repoSlug : null,
        slug     : normalizeConceptSlug(trimmed)
    };
}

/**
 * @summary Returns `true` when `id` follows the canonical tenant-qualified concept ID grammar.
 * @param {*} id Candidate identifier.
 * @returns {Boolean}
 */
export function isTenantQualifiedConceptId(id) {
    return parseConceptId(id).qualified;
}

/**
 * @summary Derives the canonical tenant-qualified concept ID from `(tenantId, repoSlug?, name)`.
 *
 * A concept spanning repositories omits `repoSlug` (yielding `concept:<tenant>::<slug>`) and
 * attaches `repoSlug` metadata to its individual `file:` edges rather than claiming one repository
 * owner on the node ID.
 *
 * @param {Object} options
 * @param {String} [options.tenantId] Owning tenant identifier (alias: `tenant`).
 * @param {String} [options.tenant] Owning tenant identifier.
 * @param {String|null} [options.repoSlug=null] Optional single-repository scope.
 * @param {String} [options.name] Human-readable concept name or slug seed.
 * @param {String} [options.id] Optional legacy slug seed when `name` is omitted.
 * @returns {String} Canonical tenant-qualified concept ID.
 */
export function buildConceptId({tenantId, tenant, repoSlug = null, name, id} = {}) {
    const resolvedTenant = normalizeTenantId(tenantId ?? tenant);

    if (!resolvedTenant) {
        throw new TypeError('conceptIdentity.buildConceptId: a non-empty tenantId is required.');
    }

    const
        resolvedRepo = normalizeRepoSlug(repoSlug),
        rawSeed      = typeof name === 'string' && name.trim().length > 0
            ? name
            : (typeof id === 'string' ? id : ''),
        parsedSeed   = parseConceptId(rawSeed),
        slug         = parsedSeed.qualified ? parsedSeed.slug : normalizeConceptSlug(rawSeed);

    if (!slug) {
        throw new TypeError(`conceptIdentity.buildConceptId: could not derive a concept slug from ${JSON.stringify(rawSeed)}.`);
    }

    const encodedTenant = encodeConceptIdSegment(resolvedTenant);

    return resolvedRepo
        ? `${CONCEPT_ID_PREFIX}${encodedTenant}:${encodeConceptIdSegment(resolvedRepo)}::${slug}`
        : `${CONCEPT_ID_PREFIX}${encodedTenant}::${slug}`;
}

/**
 * @summary Builds the runtime SQLite `FILE` node ID for a concept edge's repository-relative file path.
 *
 * Core-corpus (`neo-shared`) files without an explicit external `repoSlug` retain the canonical
 * `FileSystemIngestor` `file-<path>` identity so existing graph topology stays unified. Non-core
 * tenants (and multi-repo edges with an explicit `repoSlug`) receive tenant-qualified `FILE` node
 * IDs (`file:<tenant>[::<path>|:<repoSlug>::<path>]`) so two tenants sharing a relative file path
 * never collide in SQLite or during tenant deletion.
 *
 * @param {Object} options
 * @param {String|null} [options.tenantId] Owning tenant identifier.
 * @param {String|null} [options.repoSlug=null] Optional repository slug.
 * @param {String} options.relativePath Normalized repository-relative path.
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Shared core tenant identifier.
 * @returns {String}
 */
export function buildTenantFileNodeId({
    tenantId,
    repoSlug        = null,
    relativePath,
    defaultTenantId = DEFAULT_CONCEPT_TENANT_ID
} = {}) {
    const
        cleanPath      = String(relativePath || '').trim().replace(/\\/g, '/').replace(/^\/+/, ''),
        resolvedTenant = normalizeTenantId(tenantId),
        resolvedRepo   = normalizeRepoSlug(repoSlug);

    if (!cleanPath) {
        throw new TypeError('conceptIdentity.buildTenantFileNodeId: relativePath must be a non-empty string.');
    }

    if (!resolvedTenant || (resolvedTenant === defaultTenantId && !resolvedRepo)) {
        return `file-${cleanPath}`;
    }

    const encodedTenant = encodeConceptIdSegment(resolvedTenant);

    return resolvedRepo
        ? `${FILE_ID_PREFIX}${encodedTenant}:${encodeConceptIdSegment(resolvedRepo)}::${cleanPath}`
        : `${FILE_ID_PREFIX}${encodedTenant}::${cleanPath}`;
}

/**
 * @summary Parses a graph `FILE` node ID into `{qualified, tenant, repoSlug, relativePath}`.
 * Handles tenant-qualified (`file:<tenant>[::<path>|:<repoSlug>::<path>]`) as well as legacy
 * `file:<path>` and `file-<path>` dialects.
 *
 * @param {String} nodeId Graph `FILE` node ID.
 * @returns {{qualified: Boolean, tenant: String|null, repoSlug: String|null, relativePath: String|null}}
 */
export function parseTenantFileNodeId(nodeId) {
    if (typeof nodeId !== 'string') {
        return {qualified: false, tenant: null, repoSlug: null, relativePath: null};
    }

    const trimmed = nodeId.trim();

    if (trimmed.startsWith(FILE_ID_PREFIX)) {
        const body     = trimmed.slice(FILE_ID_PREFIX.length);
        const sepIndex = body.indexOf('::');

        if (sepIndex > 0) {
            const
                scopePart = body.slice(0, sepIndex),
                relPath   = body.slice(sepIndex + 2),
                segments  = scopePart.split(':');

            if (relPath.length > 0 && (segments.length === 1 || segments.length === 2) && segments.every(seg => seg.length > 0)) {
                const
                    tenant   = normalizeTenantId(decodeConceptIdSegment(segments[0])),
                    repoSlug = segments.length === 2 ? normalizeRepoSlug(decodeConceptIdSegment(segments[1])) : null;

                if (tenant && (segments.length === 1 || repoSlug)) {
                    return {qualified: true, tenant, repoSlug, relativePath: relPath};
                }
            }
        }

        const legacyPath = body.trim();
        return {qualified: false, tenant: null, repoSlug: null, relativePath: legacyPath || null};
    }

    if (trimmed.startsWith('file-')) {
        const legacyPath = trimmed.slice(5).trim();
        return {qualified: false, tenant: null, repoSlug: null, relativePath: legacyPath || null};
    }

    return {qualified: false, tenant: null, repoSlug: null, relativePath: trimmed || null};
}

/**
 * @summary Builds the runtime SQLite `EXT` stub ID for an external concept analogue (`ext:<slug>`).
 *
 * Core-corpus (`neo-shared`) external analogues retain `ext:<slug>` so cross-framework references
 * remain unified. Non-core tenants receive tenant-qualified `ext:<encodedTenant>::<slug>` IDs so
 * private external references never collide with core or leak into another tenant's search results.
 *
 * @param {Object} options
 * @param {String|null} [options.tenantId] Owning tenant identifier.
 * @param {String} options.externalSlug External analogue identifier (with or without leading `ext:`).
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Shared core tenant identifier.
 * @returns {String}
 */
export function buildTenantExtNodeId({
    tenantId,
    externalSlug,
    defaultTenantId = DEFAULT_CONCEPT_TENANT_ID
} = {}) {
    const
        rawSlug        = typeof externalSlug === 'string' ? externalSlug.trim() : '',
        strippedSlug   = rawSlug.startsWith(EXT_ID_PREFIX) ? rawSlug.slice(EXT_ID_PREFIX.length).trim() : rawSlug,
        resolvedTenant = normalizeTenantId(tenantId);

    if (!strippedSlug) {
        throw new TypeError('conceptIdentity.buildTenantExtNodeId: externalSlug must be a non-empty string.');
    }

    if (!resolvedTenant || resolvedTenant === defaultTenantId) {
        return `${EXT_ID_PREFIX}${strippedSlug}`;
    }

    return `${EXT_ID_PREFIX}${encodeConceptIdSegment(resolvedTenant)}::${strippedSlug}`;
}

/**
 * @summary Parses a graph `EXT` node ID into `{qualified, tenant, slug}`.
 * @param {String} nodeId Graph `EXT` node ID.
 * @returns {{qualified: Boolean, tenant: String|null, slug: String|null}}
 */
export function parseTenantExtNodeId(nodeId) {
    if (typeof nodeId !== 'string') {
        return {qualified: false, tenant: null, slug: null};
    }

    const trimmed = nodeId.trim();

    if (trimmed.startsWith(EXT_ID_PREFIX)) {
        const body     = trimmed.slice(EXT_ID_PREFIX.length);
        const sepIndex = body.indexOf('::');

        if (sepIndex > 0) {
            const
                encodedTenant = body.slice(0, sepIndex),
                slug          = body.slice(sepIndex + 2).trim(),
                tenant        = normalizeTenantId(decodeConceptIdSegment(encodedTenant));

            if (tenant && slug && !encodedTenant.includes(':')) {
                return {qualified: true, tenant, slug};
            }
        }

        const bareSlug = body.trim();
        return {qualified: false, tenant: null, slug: bareSlug || null};
    }

    return {qualified: false, tenant: null, slug: trimmed || null};
}

/**
 * @summary Extracts the owning tenant identifier encoded directly in a tenant-qualified `concept:`, `file:`, or `ext:` graph ID.
 * @param {*} id Graph node ID.
 * @returns {String|null}
 */
export function extractTenantFromGraphId(id) {
    if (typeof id !== 'string') return null;

    const concept = parseConceptId(id);
    if (concept.qualified) return concept.tenant;

    const file = parseTenantFileNodeId(id);
    if (file.qualified) return file.tenant;

    const ext = parseTenantExtNodeId(id);
    if (ext.qualified) return ext.tenant;

    return null;
}

/**
 * @summary Resolves the owning tenant for a concept node record.
 * @param {Object} node Concept node row or graph node.
 * @param {String} [defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Fallback tenant for legacy untagged rows.
 * @returns {String}
 */
export function resolveConceptTenant(node, defaultTenantId = DEFAULT_CONCEPT_TENANT_ID) {
    const
        explicit = normalizeTenantId(node?.tenant ?? node?.tenantId ?? node?.properties?.tenantId ?? node?.properties?.tenant),
        fromId   = parseConceptId(node?.id).tenant;

    return explicit || fromId || normalizeTenantId(defaultTenantId) || DEFAULT_CONCEPT_TENANT_ID;
}

/**
 * @summary Resolves canonical provenance fields (`tenant`, `repoSlug?`, `origin`, `discoveredFrom?`, `discoveredAt?`) for a concept row.
 * @param {Object} node Concept node row.
 * @param {Object} [options]
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Fallback tenant for legacy rows.
 * @param {String|null} [options.defaultDiscoveredAt=null] Optional fallback ISO timestamp when migrating legacy discovery rows.
 * @returns {{tenant: String, repoSlug: String|null, origin: String, discoveredFrom: String|null, discoveredAt: String|null}}
 */
export function resolveConceptProvenance(node, {
    defaultTenantId     = DEFAULT_CONCEPT_TENANT_ID,
    defaultDiscoveredAt = null
} = {}) {
    const
        parsedId       = parseConceptId(node?.id),
        tenant         = resolveConceptTenant(node, defaultTenantId),
        repoSlug       = normalizeRepoSlug(node?.repoSlug ?? node?.properties?.repoSlug ?? parsedId.repoSlug),
        explicitOrigin = typeof node?.origin === 'string' ? node.origin.trim().toLowerCase() : null,
        hasDiscovery   = node?.validated === false
            || Boolean(node?.discoveredFrom || node?.source)
            || (Array.isArray(node?.tags) && node.tags.includes('mined-candidate')),
        origin         = VALID_CONCEPT_ORIGINS.has(explicitOrigin)
            ? explicitOrigin
            : (hasDiscovery ? CONCEPT_ORIGINS.DISCOVERY : CONCEPT_ORIGINS.SEED),
        discoveredFrom = typeof node?.discoveredFrom === 'string' && node.discoveredFrom.trim()
            ? node.discoveredFrom.trim()
            : (typeof node?.source === 'string' && node.source.trim()
                ? node.source.trim()
                : (origin === CONCEPT_ORIGINS.DISCOVERY ? 'legacy-discovery' : null)),
        discoveredAt   = typeof node?.discoveredAt === 'string' && node.discoveredAt.trim()
            ? node.discoveredAt.trim()
            : (origin === CONCEPT_ORIGINS.DISCOVERY ? defaultDiscoveredAt : null);

    return {tenant, repoSlug, origin, discoveredFrom, discoveredAt};
}

/**
 * @summary Validates a tenant-owned repository-relative file reference without probing the Brain host checkout.
 *
 * Non-core tenants push or sync external repositories whose files are not materialized under the
 * Brain's local split tree. This validates path safety (non-empty, relative, no traversal, not ignored)
 * so tenant-scoped `file:` edges admit cleanly and fail closed on escaping or malformed paths.
 *
 * @param {String} relativePath Author-facing relative path after `file:`.
 * @param {Object} [options]
 * @param {String} [options.tenantId] Owning tenant identifier.
 * @param {String|null} [options.repoSlug=null] Optional repository slug.
 * @param {String} [options.defaultTenantId=DEFAULT_CONCEPT_TENANT_ID] Shared core tenant identifier.
 * @returns {Object} Validation result compatible with `validateConceptEdgeTarget`.
 */
export function validateTenantFileReference(relativePath, {
    tenantId,
    repoSlug        = null,
    defaultTenantId = DEFAULT_CONCEPT_TENANT_ID
} = {}) {
    const rawPath = typeof relativePath === 'string' ? relativePath.trim().replace(/\\/g, '/') : '';

    if (!rawPath || path.isAbsolute(rawPath) || /^[A-Za-z]:\//.test(rawPath)) {
        return {
            valid : false,
            code  : 'INVALID_FILE_REFERENCE',
            reason: 'File references must be non-empty repository-relative paths.'
        };
    }

    const normalizedPath = path.posix.normalize(rawPath);

    if (
        normalizedPath === '.'
        || normalizedPath === '..'
        || normalizedPath.startsWith('../')
        || normalizedPath.startsWith('/')
    ) {
        return {
            valid       : false,
            code        : 'OUTSIDE_REPOSITORY',
            reason      : `File reference escapes the repository root: ${rawPath}`,
            relativePath: normalizedPath
        };
    }

    if (isIgnoredRepositoryPath(normalizedPath, false)) {
        return {
            valid       : false,
            code        : 'IGNORED_FILE',
            reason      : `File reference is excluded from filesystem projection: ${normalizedPath}`,
            relativePath: normalizedPath
        };
    }

    const resolvedRepo = normalizeRepoSlug(repoSlug);

    return {
        valid       : true,
        code        : null,
        reason      : null,
        nodeId      : buildTenantFileNodeId({tenantId, repoSlug: resolvedRepo, relativePath: normalizedPath, defaultTenantId}),
        relativePath: normalizedPath,
        root        : resolvedRepo || normalizeTenantId(tenantId) || 'tenant-repo',
        rootVersion : null
    };
}
