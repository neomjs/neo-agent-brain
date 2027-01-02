import {createHash}    from 'node:crypto';
import fs              from 'node:fs/promises';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import {Command}       from 'commander';
import {
    CORE_CORPUS_REPO_SLUGS,
    EVIDENCED_ADR_TERRITORY_ROOTS
} from '../../services/knowledge-base/helpers/coreCorpusProfilePlan.mjs';
import {
    ADR_FILE_REGEX,
    ADR_NUMBER_REGEX,
    ADR_SLUG_REGEX,
    KNOWN_CUT_REPOSITORIES,
    buildCanonicalAdrKey,
    createCodedError,
    parseCanonicalAdrKey
} from '../../services/shared/adrIdentityCodec.mjs';
import {
    parseAdrFilename,
    parseAdrOpeningAliases
} from '../../services/shared/adrDocumentParser.mjs';
import {isAdrRedirect}                      from '../../services/shared/adrRedirect.mjs';
import {isEntryModule}                      from '../../services/shared/isEntryModule.mjs';
import {REVIEWED_41_ADR_MIGRATION_MANIFEST} from '../migrations/adrMigrationManifest.mjs';

/**
 * @module ai.scripts.maintenance.retireLegacyAdrRows
 * @summary One-shot, dry-run-first retirement of legacy un-stamped ADR rows in the KB collection.
 *
 * Legacy ADR rows (`type: 'adr'` or `type: 'guide'`) under evidenced ADR territory roots without
 * `extractionIdentity`, `canonicalKey`, or `repositoryId` stamps can remain after canonical
 * profile-driven ADR ingestion lands. This CLI plans the exact candidate population by default,
 * proves per-source coverage of every distinct candidate source by a unique current stamped
 * canonical decision using canonical identity and rename/lineage evidence, and deletes only with
 * explicit confirmation, optional digest pinning, zero absent/ambiguous coverage refusals, and a
 * KB-exclusive heavy-maintenance lease with writer-drain acknowledgement.
 *
 * Usage:
 *   node ai/scripts/maintenance/retireLegacyAdrRows.mjs
 *   node ai/scripts/maintenance/retireLegacyAdrRows.mjs --apply --confirm CONFIRM_RETIRE_LEGACY_ADR_ROWS --expected-digest <sha256>
 */

/**
 * @summary Required explicit `--confirm` token for mutating `--apply` runs.
 * @type {String}
 */
export const APPLY_CONFIRMATION_TOKEN = 'CONFIRM_RETIRE_LEGACY_ADR_ROWS';

/**
 * @summary Default pagination batch size for Chroma reads and bounded deletes.
 * @type {Number}
 */
export const DEFAULT_PAGE_SIZE = 2000;

/**
 * @summary Default legacy ADR ownership scope in the shared Knowledge Base collection.
 * @type {Readonly<{tenantId: String, repoSlug: String}>}
 */
export const DEFAULT_SCOPE = Object.freeze({tenantId: 'neo-shared', repoSlug: 'neo'});

/**
 * @summary Core shared-corpus repositories tracked in canonical ADR count summaries.
 * @type {ReadonlyArray<String>}
 */
export const REQUIRED_CANONICAL_REPOS = CORE_CORPUS_REPO_SLUGS;

/**
 * @summary Legacy chunk types eligible for un-stamped ADR retirement.
 * @type {Readonly<Set<String>>}
 */
export const LEGACY_ADR_TYPES = Object.freeze(new Set(['adr', 'guide']));

/**
 * @summary Canonical 64-character lowercase SHA-256 hex pattern for `extractionIdentity`.
 * @type {RegExp}
 */
export const EXTRACTION_IDENTITY_RE = /^[a-f0-9]{64}$/u;

const DEFAULT_BRAIN_ROOT     = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const KNOWN_REPO_BY_SLUG     = new Map(KNOWN_CUT_REPOSITORIES.map(repo => [repo.namespace.split('/')[1], repo]));
const STATUS_RENAME_RE       = /\bRenamed\b[^|`]*?\bfrom\s+`([^`]+\.md)`/giu;
const INSTALLED_RENAME_CACHE = new Map();

/** @summary Reports whether a metadata field carries a non-empty scalar value. */
function hasNonEmptyMetadataValue(value) {
    return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

/** @summary Validates pagination size before scanning or deleting rows. */
function assertPageSize(pageSize) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_PAGE_SIZE_INVALID', `Invalid pageSize: ${String(pageSize)}`);
    }
}

/** @summary Strips one single layer of Markdown strong emphasis (`**...**` or `__...__`). */
function stripSingleStrong(text) {
    const trimmed = String(text ?? '').trim(),
          match   = trimmed.match(/^(?:\*\*([^*]+)\*\*|__([^_]+)__)$/);
    return match ? (match[1] ?? match[2]).trim() : trimmed;
}

/**
 * @summary Normalizes a path under an evidenced ADR territory root and parses its `NNNN-<slug>.md` filename.
 * @param {String} rawPath Candidate `sourcePath` or `source` value.
 * @returns {{root: String, fileName: String, normalizedPath: String, adrNumber: String|null, slug: String|null, validFilename: Boolean}|null}
 */
export function parseEvidencedAdrPath(rawPath) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return null;

    let normalized = rawPath.trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

    if (normalized.startsWith('node_modules/neo.mjs/')) {
        normalized = normalized.slice('node_modules/neo.mjs/'.length);
    }

    for (const root of EVIDENCED_ADR_TERRITORY_ROOTS) {
        const prefix = `${root}/`;
        if (!normalized.startsWith(prefix)) continue;

        const fileName = normalized.slice(prefix.length);
        if (fileName.includes('/') || !ADR_FILE_REGEX.test(fileName)) return null;

        try {
            const {adrNumber, slug} = parseAdrFilename(fileName);
            return {root, fileName, normalizedPath: `${root}/${fileName}`, adrNumber, slug, validFilename: true};
        } catch {
            return {root, fileName, normalizedPath: `${root}/${fileName}`, adrNumber: null, slug: null, validFilename: false};
        }
    }

    return null;
}

/**
 * @summary Checks whether a path resolves directly to a numbered ADR markdown file under an
 * evidenced ADR territory root (`learn/agentos/decisions` or `learn/decisions`).
 * @param {String} rawPath Candidate `sourcePath` or `source` value.
 * @returns {Boolean}
 */
export function isEvidencedAdrFilePath(rawPath) {
    return parseEvidencedAdrPath(rawPath) !== null;
}

/**
 * @summary Extracts historical slug aliases from an ADR's canonical opening `Attribute | Value` table
 * (`Aliases` row via `parseAdrOpeningAliases` and `Status` rename records naming `NNNN-<slug>.md`).
 * @param {String} content Raw ADR markdown body.
 * @param {String} expectedAdrNumber Four-digit ADR number (`0001`..`9999`) that renamed filenames must match.
 * @returns {String[]} Sorted unique lowercase kebab historical slugs.
 */
export function extractAdrRenameAliases(content, expectedAdrNumber) {
    if (typeof content !== 'string' || !content) return [];

    const aliases = new Set();

    try {
        for (const alias of parseAdrOpeningAliases(content).aliases) {
            if (ADR_SLUG_REGEX.test(alias)) aliases.add(alias);
        }
    } catch {
        // Partial oversized split chunks or legacy tables without canonical Aliases rows fall through cleanly.
    }

    if (typeof expectedAdrNumber !== 'string' || !ADR_NUMBER_REGEX.test(expectedAdrNumber)) {
        return [...aliases].sort();
    }

    const lines  = content.split(/\r?\n/);
    let   index  = 0, inFence = false, fenceMarker = null, seenRootH1 = false, inRootList = false, currentTable = null;
    const tables = [];

    if (lines[0]?.trim() === '---') {
        index = lines.findIndex((line, pos) => pos > 0 && line.trim() === '---');
        index = index >= 0 ? index + 1 : lines.length;
    }

    const flushTable = () => {
        if (currentTable) { tables.push(currentTable); currentTable = null; }
    };

    for (; index < lines.length; index++) {
        const line = lines[index], trimmed = line.trim(), fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fenceMatch) {
            const marker = fenceMatch[1][0];
            if (!inFence) { inFence = true; fenceMarker = marker; flushTable(); }
            else if (fenceMarker === marker) { inFence = false; fenceMarker = null; }
            continue;
        }
        if (inFence) continue;
        if (/^\s*>/.test(line)) { flushTable(); continue; }
        if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) { inRootList = true; flushTable(); continue; }
        if (inRootList) {
            if (trimmed !== '' && /^\s{2,}/.test(line)) continue;
            inRootList = false;
        }
        if (!seenRootH1) { if (/^#\s+.+$/.test(line)) seenRootH1 = true; continue; }
        if (/^##\s+.+$/.test(line)) break;

        if (/^\|.*\|$/.test(trimmed)) (currentTable ??= []).push(trimmed);
        else flushTable();
    }
    flushTable();

    for (const tableLines of tables) {
        const rows = tableLines.map(line => line.slice(1, -1).split('|').map(cell => cell.trim()));
        if (rows.length < 3 || rows.some(cells => cells.length !== 2)) continue;
        const [header, separator, ...dataRows] = rows;
        if (stripSingleStrong(header[0]) !== 'Attribute' || stripSingleStrong(header[1]) !== 'Value') continue;
        if (!separator.every(cell => /^:?-{2,}:?$/.test(cell))) continue;

        for (const [label, value] of dataRows) {
            if (stripSingleStrong(label) !== 'Status') continue;
            for (const match of value.matchAll(STATUS_RENAME_RE)) {
                try {
                    const parsed = parseAdrFilename(match[1]);
                    if (parsed.adrNumber === expectedAdrNumber) aliases.add(parsed.slug);
                } catch {
                    // Ignore non-ADR historical re-homes (e.g. contract docs).
                }
            }
        }
    }

    return [...aliases].sort();
}

/**
 * @summary Loads historical rename/alias lineage evidence from the installed Brain and Engine ADR trees.
 * Skips ADR redirect documents (`isAdrRedirect`) and binds each extracted alias to the file's canonical key.
 * @param {Object} [options={}]
 * @param {String} [options.brainRoot=DEFAULT_BRAIN_ROOT] Brain checkout root.
 * @param {Array<{dir: String, repo: Object}>} [options.sources] Optional explicit source directory descriptors.
 * @returns {Promise<Array<{canonicalKey: String, adrNumber: String, currentSlug: String, alias: String, source: String}>>}
 */
export async function loadInstalledAdrRenameEvidence({brainRoot = DEFAULT_BRAIN_ROOT, sources = null} = {}) {
    const cacheKey = sources ? null : path.resolve(brainRoot);
    if (cacheKey && INSTALLED_RENAME_CACHE.has(cacheKey)) return INSTALLED_RENAME_CACHE.get(cacheKey);

    const brainRepo  = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo-agent-brain'),
          engineRepo = KNOWN_CUT_REPOSITORIES.find(repo => repo.namespace === 'neomjs/neo'),
          scanDirs   = sources ?? [
              {dir: path.join(brainRoot, 'learn/agentos/decisions'), repo: brainRepo},
              {dir: path.join(brainRoot, 'node_modules/neo.mjs/learn/agentos/decisions'), repo: engineRepo}
          ],
          manifestByRepoNum = new Map(
              REVIEWED_41_ADR_MIGRATION_MANIFEST.map(entry => [`${entry.sourceTuple.repositoryId}:${entry.adrNumber}`, entry])
          ),
          evidence = [];

    for (const {dir, repo} of scanDirs) {
        if (!dir || !repo) continue;
        const names = await fs.readdir(dir).then(list => list.sort(), () => []);
        for (const name of names) {
            if (!ADR_FILE_REGEX.test(name)) continue;
            const content = await fs.readFile(path.join(dir, name), 'utf8').catch(() => null);
            if (!content || isAdrRedirect(content)) continue;

            let parsed;
            try { parsed = parseAdrFilename(name); } catch { continue; }

            const manifestEntry = manifestByRepoNum.get(`${repo.repositoryId}:${parsed.adrNumber}`),
                  canonicalKey  = manifestEntry?.canonicalKey ?? buildCanonicalAdrKey({
                      forge: repo.forge, repositoryId: repo.repositoryId, namespace: repo.namespace, number: parsed.adrNumber
                  });

            for (const alias of extractAdrRenameAliases(content, parsed.adrNumber)) {
                if (alias !== parsed.slug) {
                    evidence.push(Object.freeze({
                        canonicalKey, adrNumber: parsed.adrNumber, currentSlug: parsed.slug, alias, source: 'installed-adr'
                    }));
                }
            }
        }
    }

    const frozen = Object.freeze(evidence);
    if (cacheKey) INSTALLED_RENAME_CACHE.set(cacheKey, frozen);
    return frozen;
}

/** @summary Parses row-stamped `aliases` metadata (JSON array string from `buildChunkRowMetadata` or array). */
function parseMetadataAliases(rawAliases) {
    let values = [];
    if (Array.isArray(rawAliases)) {
        values = rawAliases;
    } else if (typeof rawAliases === 'string' && rawAliases.trim().length > 0) {
        const trimmed = rawAliases.trim();
        if (trimmed.startsWith('[')) {
            try { const parsed = JSON.parse(trimmed); if (Array.isArray(parsed)) values = parsed; } catch { return []; }
        } else {
            values = trimmed.split(',').map(item => item.trim());
        }
    }
    return [...new Set(values.map(v => typeof v === 'string' ? v.trim() : '').filter(v => ADR_SLUG_REGEX.test(v)))].sort();
}

/**
 * @summary Identifies an un-stamped legacy ADR row eligible for retirement in the target scope.
 * @param {Object} metadata Chroma row metadata.
 * @param {Object} [scope=DEFAULT_SCOPE] Exact `{tenantId, repoSlug}` scope.
 * @returns {Boolean}
 */
export function isLegacyUnstampedAdrRow(metadata, scope = DEFAULT_SCOPE) {
    if (!metadata || typeof metadata !== 'object' || !scope || typeof scope !== 'object') return false;
    if (metadata.tenantId !== scope.tenantId || metadata.repoSlug !== scope.repoSlug) return false;
    if (Object.hasOwn(metadata, 'extractionIdentity')) return false;
    if (hasNonEmptyMetadataValue(metadata.canonicalKey) || hasNonEmptyMetadataValue(metadata.repositoryId)) return false;
    if (!LEGACY_ADR_TYPES.has(metadata.type)) return false;

    return isEvidencedAdrFilePath(metadata.sourcePath ?? metadata.source);
}

/**
 * @summary Identifies a canonical profile-stamped ADR row for one tenant (and optional repository slug),
 * validating its RFC 3986 `canonicalKey`, 64-hex `extractionIdentity`, and field consistency.
 * @param {Object} metadata Chroma row metadata.
 * @param {Object} [target={}] Target `{tenantId, repoSlug}` coordinates (`repoSlug` optional).
 * @param {String} [target.tenantId]
 * @param {String} [target.repoSlug]
 * @returns {Boolean}
 */
export function isCanonicalStampedAdrRow(metadata, {tenantId, repoSlug} = {}) {
    if (!metadata || typeof metadata !== 'object' || !tenantId) return false;
    if (metadata.tenantId !== tenantId || metadata.type !== 'adr') return false;
    if (repoSlug ? metadata.repoSlug !== repoSlug : (typeof metadata.repoSlug !== 'string' || metadata.repoSlug.trim().length === 0)) {
        return false;
    }
    if (typeof metadata.extractionIdentity !== 'string' || !EXTRACTION_IDENTITY_RE.test(metadata.extractionIdentity)) return false;
    if (typeof metadata.repositoryId !== 'string' || metadata.repositoryId.trim().length === 0) return false;

    let parsedKey;
    try {
        parsedKey = parseCanonicalAdrKey(metadata.canonicalKey);
    } catch {
        return false;
    }

    if (hasNonEmptyMetadataValue(metadata.adrNumber) && String(metadata.adrNumber) !== parsedKey.number) return false;

    const knownRepo = KNOWN_REPO_BY_SLUG.get(metadata.repoSlug);
    if (knownRepo && metadata.repositoryId !== knownRepo.repositoryId) return false;

    const rawPath = metadata.sourcePath ?? metadata.source;
    let parsedPath = null;
    if (hasNonEmptyMetadataValue(rawPath)) {
        parsedPath = parseEvidencedAdrPath(rawPath);
        if (!parsedPath?.validFilename || parsedPath.adrNumber !== parsedKey.number) return false;
    }

    if (hasNonEmptyMetadataValue(metadata.slug)) {
        const slug = String(metadata.slug);
        if (!ADR_SLUG_REGEX.test(slug)) return false;
        if (parsedPath && parsedPath.slug !== slug) return false;
    }

    return true;
}

/**
 * @summary Computes a deterministic SHA-256 hex digest over collection, scope, and sorted candidate IDs.
 * @param {Object} options
 * @param {String} options.collectionId Collection identifier.
 * @param {Object} options.scope Target `{tenantId, repoSlug}` scope.
 * @param {String[]} options.candidateIds Candidate row IDs to retire.
 * @returns {String} 64-character lowercase SHA-256 hex digest.
 */
export function computePlanDigest({collectionId, scope, candidateIds}) {
    const payload = JSON.stringify({
        collectionId: String(collectionId ?? ''),
        scope       : {tenantId: String(scope?.tenantId ?? ''), repoSlug: String(scope?.repoSlug ?? '')},
        candidateIds: [...(candidateIds ?? [])].sort()
    });

    return createHash('sha256').update(payload).digest('hex');
}

/** @summary Paginates a Chroma `collection.get` filter query without omitting trailing pages. */
async function scanCollectionPages(collection, {where, include, pageSize}) {
    const ids              = [],
          metadatas        = [],
          seen             = new Set(),
          includeMetadatas = include.includes('metadatas');

    for (let offset = 0; ; offset += pageSize) {
        const page    = await collection.get({where, include, limit: pageSize, offset}),
              pageIds = Array.isArray(page?.ids) ? page.ids : [];

        if (includeMetadatas && (!Array.isArray(page?.metadatas) || page.metadatas.length !== pageIds.length)) {
            throw createCodedError('KB_LEGACY_ADR_RETIRE_METADATA_UNREADABLE', 'Chroma page returned mismatched metadata length.');
        }

        for (let i = 0; i < pageIds.length; i++) {
            const id = pageIds[i];
            if (seen.has(id)) continue;

            seen.add(id);
            ids.push(id);
            if (includeMetadatas) metadatas.push(page.metadatas[i]);
        }

        if (pageIds.length < pageSize) break;
    }

    return {ids, metadatas};
}

/** @summary Scans and aggregates canonical stamped ADR decisions in one tenant, grouped by `canonicalKey`. */
async function scanCanonicalAdrDecisions(collection, {tenantId, pageSize}) {
    const canonicalScan      = await scanCollectionPages(collection, {
              where  : {$and: [{tenantId}, {type: 'adr'}]},
              include: ['metadatas'],
              pageSize
          }),
          canonicalAdrCounts = Object.fromEntries(REQUIRED_CANONICAL_REPOS.map(repo => [repo, 0])),
          decisions          = new Map();

    for (let i = 0; i < canonicalScan.ids.length; i++) {
        const id       = canonicalScan.ids[i],
              metadata = canonicalScan.metadatas[i];

        if (!isCanonicalStampedAdrRow(metadata, {tenantId})) continue;

        canonicalAdrCounts[metadata.repoSlug] = (canonicalAdrCounts[metadata.repoSlug] ?? 0) + 1;

        const parsedKey = parseCanonicalAdrKey(metadata.canonicalKey);
        let   decision  = decisions.get(parsedKey.canonicalKey);
        if (!decision) {
            decision = {
                canonicalKey  : parsedKey.canonicalKey,
                forge         : parsedKey.forge,
                repositoryId  : parsedKey.repositoryId,
                namespace     : parsedKey.namespace,
                adrNumber     : parsedKey.number,
                repoSlugs     : new Set(),
                rowIds        : [],
                currentSlugs  : new Set(),
                rowAliases    : new Set(),
                contentAliases: new Set(),
                conflicting   : false
            };
            decisions.set(parsedKey.canonicalKey, decision);
        }

        decision.repoSlugs.add(metadata.repoSlug);
        decision.rowIds.push(id);

        const parsedPath = parseEvidencedAdrPath(metadata.sourcePath ?? metadata.source);
        if (parsedPath?.slug) decision.currentSlugs.add(parsedPath.slug);
        if (hasNonEmptyMetadataValue(metadata.slug) && ADR_SLUG_REGEX.test(String(metadata.slug))) {
            decision.currentSlugs.add(String(metadata.slug));
        }
        for (const alias of parseMetadataAliases(metadata.aliases)) {
            decision.rowAliases.add(alias);
        }
        if (typeof metadata.content === 'string' && metadata.content.length > 0) {
            for (const alias of extractAdrRenameAliases(metadata.content, parsedKey.number)) {
                decision.contentAliases.add(alias);
            }
        }
        if (decision.repoSlugs.size > 1 || decision.currentSlugs.size > 1) {
            decision.conflicting = true;
        }
    }

    return {canonicalAdrCounts, decisions};
}

/** @summary Builds lookup maps for reviewed manifest assignments and external canonical rename/alias lineage. */
function buildLineageEvidenceIndex({manifest = [], sourceLineageEvidence = [], admissionRecords = []}) {
    const manifestByNumber        = new Map(),
          manifestByNumberAndSlug = new Map(),
          lineageByCanonicalKey   = new Map(),
          unkeyedLineageByNumber  = new Map();

    const pushTo   = (map, key, entry) => (map.get(key) ?? map.set(key, []).get(key)).push(entry);
    const addAlias = (canonicalKey, adrNumber, alias, currentSlug, source) => {
        if (typeof alias !== 'string' || !ADR_SLUG_REGEX.test(alias) || /^adr-\d{4}$/.test(alias)) return;
        const record = {adrNumber, alias, currentSlug, source};
        if (canonicalKey) pushTo(lineageByCanonicalKey, canonicalKey, record);
        else pushTo(unkeyedLineageByNumber, adrNumber, record);
    };

    for (const entry of Array.isArray(manifest) ? manifest : []) {
        if (!entry?.adrNumber || !entry?.canonicalKey) continue;
        manifestByNumber.set(entry.adrNumber, entry);
        if (entry.currentSlug && ADR_SLUG_REGEX.test(entry.currentSlug)) {
            manifestByNumberAndSlug.set(`${entry.adrNumber}:${entry.currentSlug}`, entry);
        }
        for (const hist of entry.historicalAliases ?? []) {
            addAlias(entry.canonicalKey, entry.adrNumber, hist, entry.currentSlug ?? null, 'manifest-alias');
        }
    }

    for (const raw of Array.isArray(sourceLineageEvidence) ? sourceLineageEvidence : []) {
        const alias = typeof raw?.alias === 'string' ? raw.alias.trim() : '';
        if (!ADR_SLUG_REGEX.test(alias)) continue;

        let canonicalKey = null,
            adrNumber    = typeof raw?.adrNumber === 'string' && ADR_NUMBER_REGEX.test(raw.adrNumber) ? raw.adrNumber : null;

        if (typeof raw?.canonicalKey === 'string' && raw.canonicalKey.trim()) {
            try {
                const parsed = parseCanonicalAdrKey(raw.canonicalKey.trim());
                canonicalKey = parsed.canonicalKey;
                adrNumber  ??= parsed.number;
                if (adrNumber !== parsed.number) continue;
            } catch {
                continue;
            }
        }
        if (!adrNumber) continue;

        const currentSlug = typeof raw?.currentSlug === 'string' && ADR_SLUG_REGEX.test(raw.currentSlug) ? raw.currentSlug : null;
        addAlias(canonicalKey, adrNumber, alias, currentSlug, raw.source || 'source-lineage');
    }

    for (const raw of Array.isArray(admissionRecords) ? admissionRecords : []) {
        const record = raw?.adrAdmissionRecord ?? raw;
        if (!record?.canonicalKey) continue;

        let parsedKey;
        try { parsedKey = parseCanonicalAdrKey(record.canonicalKey); } catch { continue; }

        const currentSlug = typeof record.currentSlug === 'string' && ADR_SLUG_REGEX.test(record.currentSlug) ? record.currentSlug : null;

        for (const alias of record.historicalAliases ?? []) {
            addAlias(parsedKey.canonicalKey, parsedKey.number, alias, currentSlug, 'admission-record');
        }
        for (const binding of record.aliasBindings ?? []) {
            if (binding?.kind === 'slug') addAlias(parsedKey.canonicalKey, parsedKey.number, binding.value, currentSlug, 'admission-alias-binding');
        }
        for (const ev of record.provenance?.sourceLineage ?? []) {
            addAlias(parsedKey.canonicalKey, parsedKey.number, ev?.alias, currentSlug, 'admission-source-lineage');
        }
    }

    return {manifestByNumber, manifestByNumberAndSlug, lineageByCanonicalKey, unkeyedLineageByNumber};
}

/** @summary Evaluates canonical replacement coverage for one distinct legacy candidate source string. */
function evaluateSourceCoverage(rawSource, {decisions, lineageIndex}) {
    const parsed = parseEvidencedAdrPath(rawSource);
    if (!parsed?.validFilename) {
        return {
            source: rawSource, normalizedPath: parsed?.normalizedPath ?? null,
            adrNumber: null, slug: null, status: 'missing', reason: 'UNPARSEABLE_ADR_FILENAME', matches: []
        };
    }

    const manifestExact  = lineageIndex.manifestByNumberAndSlug.get(`${parsed.adrNumber}:${parsed.slug}`) ?? null,
          manifestForNum = lineageIndex.manifestByNumber.get(parsed.adrNumber) ?? null,
          matches        = [];

    for (const decision of decisions.values()) {
        if (decision.adrNumber !== parsed.adrNumber) continue;

        const proofs = [],
              addProof = name => { if (!proofs.includes(name)) proofs.push(name); };

        if (decision.currentSlugs.has(parsed.slug)
            && (!manifestExact || decision.canonicalKey === manifestExact.canonicalKey || decision.canonicalKey === manifestExact.originCanonicalKey)) {
            addProof('exact-slug');
        }
        if (decision.rowAliases.has(parsed.slug)) addProof('row-alias');
        if (decision.contentAliases.has(parsed.slug)) addProof('content-rename');

        for (const ev of lineageIndex.lineageByCanonicalKey.get(decision.canonicalKey) ?? []) {
            if (ev.adrNumber === parsed.adrNumber && ev.alias === parsed.slug && (!ev.currentSlug || decision.currentSlugs.has(ev.currentSlug))) {
                addProof(ev.source);
            }
        }
        for (const ev of lineageIndex.unkeyedLineageByNumber.get(parsed.adrNumber) ?? []) {
            if (ev.alias !== parsed.slug || (ev.currentSlug && !decision.currentSlugs.has(ev.currentSlug))) continue;
            if (!manifestForNum || decision.canonicalKey === manifestForNum.canonicalKey || decision.canonicalKey === manifestForNum.originCanonicalKey) {
                addProof(ev.source);
            }
        }

        if (proofs.length > 0) {
            matches.push({
                canonicalKey: decision.canonicalKey,
                repoSlugs   : [...decision.repoSlugs].sort(),
                conflicting : decision.conflicting,
                proofs
            });
        }
    }

    matches.sort((left, right) => left.canonicalKey.localeCompare(right.canonicalKey));
    const base = {source: rawSource, normalizedPath: parsed.normalizedPath, adrNumber: parsed.adrNumber, slug: parsed.slug};

    if (matches.length === 0) return {...base, status: 'missing', reason: 'NO_MATCHING_CANONICAL_DECISION', matches};
    if (matches.length > 1 || matches[0].conflicting) {
        return {
            ...base,
            status : 'ambiguous',
            reason : matches.length > 1 ? 'MULTIPLE_CANONICAL_DECISIONS' : 'CONFLICTING_CANONICAL_DECISION_ROWS',
            matches
        };
    }

    return {...base, status: 'covered', canonicalKey: matches[0].canonicalKey, repoSlugs: matches[0].repoSlugs, proofs: matches[0].proofs};
}

/** @summary Builds the retirement plan and returns the live canonical decision index alongside it. */
async function buildPlanWithDecisions({
    collection,
    scope                 = DEFAULT_SCOPE,
    pageSize              = DEFAULT_PAGE_SIZE,
    manifest              = REVIEWED_41_ADR_MIGRATION_MANIFEST,
    sourceLineageEvidence = undefined,
    admissionRecords      = []
}) {
    if (!collection || typeof collection.get !== 'function') {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_INVALID_COLLECTION', 'A Chroma collection with get() is required.');
    }

    if (!scope || typeof scope.tenantId !== 'string' || !scope.tenantId || typeof scope.repoSlug !== 'string' || !scope.repoSlug) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_INVALID_SCOPE', 'A non-empty {tenantId, repoSlug} scope is required.');
    }

    assertPageSize(pageSize);

    const normalizedScope = {tenantId: scope.tenantId, repoSlug: scope.repoSlug},
          collectionId    = String(collection.id ?? collection.name ?? '');

    const candidateScan = await scanCollectionPages(collection, {
        where  : {$and: [{tenantId: normalizedScope.tenantId}, {repoSlug: normalizedScope.repoSlug}, {type: {$in: [...LEGACY_ADR_TYPES]}}]},
        include: ['metadatas'],
        pageSize
    });

    const candidateIds = [],
          byType       = {adr: 0, guide: 0},
          sourceSet    = new Set();

    for (let i = 0; i < candidateScan.ids.length; i++) {
        const metadata = candidateScan.metadatas[i];
        if (!isLegacyUnstampedAdrRow(metadata, normalizedScope)) continue;

        candidateIds.push(candidateScan.ids[i]);
        byType[metadata.type] += 1;
        sourceSet.add(String(metadata.sourcePath ?? metadata.source));
    }

    candidateIds.sort();

    const scopeScan = await scanCollectionPages(collection, {
        where  : {$and: [{tenantId: normalizedScope.tenantId}, {repoSlug: normalizedScope.repoSlug}]},
        include: [],
        pageSize
    });

    const {canonicalAdrCounts, decisions} = await scanCanonicalAdrDecisions(collection, {
        tenantId: normalizedScope.tenantId,
        pageSize
    });

    const uniqueSources    = [...sourceSet].sort(),
          coveredSources   = [],
          missingSources   = [],
          missingDetails   = [],
          ambiguousSources = [],
          refusals         = [];

    if (uniqueSources.length > 0) {
        const resolvedLineage = sourceLineageEvidence === undefined
                  ? await loadInstalledAdrRenameEvidence()
                  : sourceLineageEvidence,
              lineageIndex    = buildLineageEvidenceIndex({
                  manifest,
                  sourceLineageEvidence: resolvedLineage,
                  admissionRecords
              });

        for (const rawSource of uniqueSources) {
            const evaluation = evaluateSourceCoverage(rawSource, {decisions, lineageIndex});

            if (evaluation.status === 'covered') {
                coveredSources.push({
                    source        : evaluation.source,
                    normalizedPath: evaluation.normalizedPath,
                    adrNumber     : evaluation.adrNumber,
                    slug          : evaluation.slug,
                    canonicalKey  : evaluation.canonicalKey,
                    repoSlugs     : evaluation.repoSlugs,
                    proofs        : evaluation.proofs
                });
            } else if (evaluation.status === 'ambiguous') {
                ambiguousSources.push({
                    source                : evaluation.source,
                    normalizedPath        : evaluation.normalizedPath,
                    adrNumber             : evaluation.adrNumber,
                    slug                  : evaluation.slug,
                    reason                : evaluation.reason,
                    candidateCanonicalKeys: evaluation.matches.map(match => match.canonicalKey)
                });
            } else {
                missingSources.push(evaluation.source);
                missingDetails.push({
                    source        : evaluation.source,
                    normalizedPath: evaluation.normalizedPath,
                    adrNumber     : evaluation.adrNumber,
                    slug          : evaluation.slug,
                    reason        : evaluation.reason
                });
            }
        }
    }

    if (missingSources.length > 0) {
        refusals.push({
            code          : 'KB_LEGACY_ADR_RETIRE_NO_CANONICAL_REPLACEMENT',
            message       : `Missing current canonical stamped ADR replacement for ${missingSources.length} source(s): ${missingSources.join(', ')}.`,
            missingSources: [...missingSources],
            missingDetails
        });
    }

    if (ambiguousSources.length > 0) {
        refusals.push({
            code            : 'KB_LEGACY_ADR_RETIRE_AMBIGUOUS_REPLACEMENT',
            message         : `Ambiguous canonical stamped ADR replacement for ${ambiguousSources.length} source(s): ${ambiguousSources.map(item => item.source).join(', ')}.`,
            ambiguousSources: ambiguousSources.map(item => item.source),
            ambiguousDetails: ambiguousSources
        });
    }

    const scopeTotal     = scopeScan.ids.length,
          candidateCount = candidateIds.length;

    return {
        decisions,
        plan: {
            collectionId,
            scope                 : normalizedScope,
            candidateIds,
            candidateCount,
            byType,
            uniqueSources,
            canonicalAdrCounts,
            canonicalDecisionCount: decisions.size,
            coveredSources,
            missingSources,
            ambiguousSources,
            scopeTotal,
            preservedScopeCount   : scopeTotal - candidateCount,
            planDigest            : computePlanDigest({collectionId, scope: normalizedScope, candidateIds}),
            refusals
        }
    };
}

/**
 * @summary Scans the target KB collection and builds a deterministic legacy ADR retirement plan,
 * proving per-source coverage of every distinct candidate source by a unique current stamped decision.
 * @param {Object} options
 * @param {Object} options.collection Existing Chroma collection handle.
 * @param {Object} [options.scope=DEFAULT_SCOPE] Target `{tenantId, repoSlug}` scope.
 * @param {Number} [options.pageSize=DEFAULT_PAGE_SIZE] Pagination page size.
 * @param {Object[]} [options.manifest=REVIEWED_41_ADR_MIGRATION_MANIFEST] Reviewed legacy ADR manifest.
 * @param {Object[]} [options.sourceLineageEvidence] Optional explicit rename/lineage evidence (defaults to installed ADR files).
 * @param {Object[]} [options.admissionRecords=[]] Optional retained `adrAdmissionRecord` entries.
 * @returns {Promise<Object>} Structured retirement plan with candidate IDs, coverage proofs, digest, and refusals.
 */
export async function buildLegacyAdrRetirementPlan(options) {
    return (await buildPlanWithDecisions(options)).plan;
}

/**
 * @summary Executes dry-run planning or confirmed, fenced, paginated retirement of legacy ADR rows.
 * @param {Object} options
 * @param {Object} options.collection Existing Chroma collection handle.
 * @param {Object} [options.scope=DEFAULT_SCOPE] Target `{tenantId, repoSlug}` scope.
 * @param {Boolean} [options.apply=false] When `true`, deletes matched candidate rows after all safety checks pass.
 * @param {String} [options.confirmation=''] Must equal `APPLY_CONFIRMATION_TOKEN` when `apply` is `true`.
 * @param {String} [options.expectedDigest=''] Optional plan digest pin verified before deletion.
 * @param {Number} [options.pageSize=DEFAULT_PAGE_SIZE] Pagination size for scans and delete batches.
 * @param {Function|null} [options.assertWriteFence=null] Async writer-fence check before each delete slice and after verification.
 * @param {Object[]} [options.manifest=REVIEWED_41_ADR_MIGRATION_MANIFEST] Reviewed legacy ADR manifest.
 * @param {Object[]} [options.sourceLineageEvidence] Optional explicit rename/lineage evidence.
 * @param {Object[]} [options.admissionRecords=[]] Optional retained `adrAdmissionRecord` entries.
 * @returns {Promise<Object>} Structured operational receipt.
 */
export async function runLegacyAdrRetirement({
    collection, scope = DEFAULT_SCOPE, apply = false, confirmation = '',
    expectedDigest = '', pageSize = DEFAULT_PAGE_SIZE, assertWriteFence = null,
    manifest = REVIEWED_41_ADR_MIGRATION_MANIFEST, sourceLineageEvidence = undefined, admissionRecords = []
}) {
    assertPageSize(pageSize);

    if (apply && confirmation !== APPLY_CONFIRMATION_TOKEN) {
        throw createCodedError(
            'KB_LEGACY_ADR_RETIRE_UNCONFIRMED',
            `Applying legacy ADR retirement requires --confirm ${APPLY_CONFIRMATION_TOKEN}.`
        );
    }

    const {plan} = await buildPlanWithDecisions({
        collection, scope, pageSize, manifest, sourceLineageEvidence, admissionRecords
    });

    if (!apply) {
        return {apply: false, noOp: plan.candidateCount === 0, retired: 0, plan, after: null};
    }

    if (plan.candidateIds.length === 0) {
        return {
            apply  : true,
            noOp   : true,
            retired: 0,
            plan,
            after  : {
                remainingCandidates   : 0,
                scopeTotal            : plan.scopeTotal,
                canonicalAdrCounts    : {...plan.canonicalAdrCounts},
                canonicalDecisionCount: plan.canonicalDecisionCount
            }
        };
    }

    if (expectedDigest && expectedDigest !== plan.planDigest) {
        throw createCodedError(
            'KB_LEGACY_ADR_RETIRE_DIGEST_MISMATCH',
            `Expected plan digest ${expectedDigest} did not match live plan digest ${plan.planDigest}.`
        );
    }

    if (plan.refusals.length > 0) {
        const error    = createCodedError(plan.refusals[0].code, plan.refusals[0].message);
        error.refusals = plan.refusals;
        error.plan     = plan;
        throw error;
    }

    let retired = 0;

    for (let offset = 0; offset < plan.candidateIds.length; offset += pageSize) {
        const batch = plan.candidateIds.slice(offset, offset + pageSize);
        await assertWriteFence?.();
        await collection.delete({ids: batch});
        retired += batch.length;
    }

    const {plan: postPlan, decisions: postDecisions} = await buildPlanWithDecisions({
              collection, scope, pageSize, manifest, sourceLineageEvidence, admissionRecords
          }),
          after              = {
              remainingCandidates   : postPlan.candidateCount,
              scopeTotal            : postPlan.scopeTotal,
              canonicalAdrCounts    : postPlan.canonicalAdrCounts,
              canonicalDecisionCount: postPlan.canonicalDecisionCount
          },
          canonicalPreserved = postPlan.canonicalDecisionCount === plan.canonicalDecisionCount
              && Object.entries(plan.canonicalAdrCounts).every(
                  ([repo, count]) => (postPlan.canonicalAdrCounts[repo] ?? 0) === count
              )
              && plan.coveredSources.every(entry => postDecisions.has(entry.canonicalKey));

    if (after.remainingCandidates !== 0 || after.scopeTotal !== plan.scopeTotal - retired || !canonicalPreserved) {
        const error = createCodedError(
            'KB_LEGACY_ADR_RETIRE_PRESERVATION_VIOLATED',
            `Post-delete preservation failed: remainingCandidates=${after.remainingCandidates}, ` +
            `scopeTotal=${after.scopeTotal} (expected ${plan.scopeTotal - retired}).`
        );
        error.receipt = {apply: true, noOp: false, retired, plan, after};
        throw error;
    }

    await assertWriteFence?.();

    return {apply: true, noOp: false, retired, plan, after};
}

/**
 * @summary Defines the manual Commander CLI without importing any runtime service.
 * @returns {Command}
 */
export function createCommand() {
    return new Command()
        .name('retireLegacyAdrRows')
        .description('Plan or explicitly apply one-shot retirement of legacy un-stamped ADR rows.')
        .option('--apply', 'Delete matched legacy un-stamped ADR rows; requires explicit --confirm token.', false)
        .option('--confirm <token>', `Explicit confirmation token (${APPLY_CONFIRMATION_TOKEN}).`, '')
        .option('--expected-digest <sha256>', 'Optional dry-run plan digest pin verified before deletion.', '')
        .option('--page-size <n>', 'Maximum IDs per Chroma read/delete batch.', String(DEFAULT_PAGE_SIZE));
}

/**
 * @summary Supervises continuity of one KB-exclusive maintenance lease until the callback settles.
 * @param {Object} options Lease acquisition, lease primitives, and clock collaborators.
 * @param {Function} run Async callback receiving a fresh local lease assertion helper.
 * @returns {Promise<*>}
 */
export async function withAdrRetirementLeaseHeartbeat({
    acquisition, leasePath, inspectLease, renewLease,
    clock = Date.now, schedule = setTimeout, cancel = clearTimeout
}, run) {
    const {lease}                        = acquisition,
          {token, leaseId, staleAfterMs} = lease ?? {};
    let   expiresAt                      = Date.parse(lease?.expiresAt),
          lost                           = false,
          stopped                        = false,
          timer,
          heartbeat                      = Promise.resolve();

    const matchingDeadline = candidate => candidate?.token === token && candidate.leaseId === leaseId
        && candidate.kbWriteExclusive === true ? Date.parse(candidate.expiresAt) : NaN;
    const lose = () => {
        lost = true;
        return createCodedError('KB_LEGACY_ADR_RETIRE_LEASE_LOST', 'KB-exclusive maintenance lease was lost.');
    };

    if (!token || !leaseId || !Number.isFinite(expiresAt) || !Number.isFinite(staleAfterMs)
        || staleAfterMs <= 0 || !Number.isFinite(matchingDeadline(lease))) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_WRITER_FENCE_UNBOUND', 'KB-exclusive maintenance lease metadata is unbound.');
    }

    const assertLease = async () => {
        const previousDeadline = expiresAt;
        if (lost || clock() >= previousDeadline) throw lose();

        const current  = await inspectLease({leasePath}).catch(() => null),
              deadline = matchingDeadline(current?.lease);

        if (lost || !current?.active || !Number.isFinite(deadline) || clock() >= Math.min(deadline, previousDeadline)) {
            throw lose();
        }
        expiresAt = Math.max(expiresAt, deadline);
    };

    const interval      = Math.max(1, Math.min(2_147_483_647, Math.floor(staleAfterMs / 3)));
    const maintainLease = async () => {
        await assertLease();
        if (stopped || !acquisition.acquired) return;

        const previousDeadline = expiresAt,
              renewed          = await renewLease({leasePath, token, staleAfterMs}),
              deadline         = matchingDeadline(renewed.lease);

        if (!renewed.renewed || clock() >= previousDeadline || !Number.isFinite(deadline)
            || deadline <= previousDeadline || clock() >= deadline) {
            throw lose();
        }
        expiresAt = deadline;
    };

    const scheduleHeartbeat = () => {
        timer = schedule(() => {
            if (stopped) return;
            heartbeat = maintainLease().then(() => {
                if (!stopped) scheduleHeartbeat();
            }).catch(() => {lost = true;});
        }, interval);
        timer?.unref?.();
    };

    scheduleHeartbeat();

    let result;
    try {
        result = await run(assertLease);
    } finally {
        stopped = true;
        cancel(timer);
        await heartbeat;
    }

    if (lost) throw lose();
    return result;
}

/** @summary Waits for the selected KB server to acknowledge the exclusive lease and returns a boundary recheck. */
async function requireKbWriterDrain(lease, assertLease) {
    const {default: AiConfig} = await import('../../config.mjs'),
          bridge              = AiConfig.orchestrator.deploymentStateBridge,
          plane               = AiConfig.plane,
          leaseId             = lease.leaseId,
          url                 = bridge.directProbeUrls.find(candidate => {
              try {
                  return new URL(candidate).hostname === 'kb-server';
              } catch {
                  return false;
              }
          });

    if (!url || !plane.id || !plane.dataRoot) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_WRITER_FENCE_UNBOUND', 'KB writer-drain healthcheck coordinates are unbound.');
    }

    const bearerToken              = bridge.bearerTokenFile ? (await fs.readFile(bridge.bearerTokenFile, 'utf8')).trim() : null,
          {runHealthcheck}         = await import('../diagnostics/mcpHealthcheck.mjs'),
          {waitForKbWriteDrainAck} = await import('../../services/memory-core/helpers/defragHeal.mjs');

    const probeKbWriteGate = async () => (await runHealthcheck({
        url,
        bearerToken,
        identity             : 'neo-kb-legacy-adr-retirement-drain',
        clientName           : 'neo-kb-legacy-adr-retirement-drain',
        expectedStatus       : bridge.directProbeExpectedStatus,
        timeoutMs            : bridge.directProbeTimeoutMs,
        expectedPlaneId      : plane.id,
        expectedPlaneDataRoot: plane.dataRoot,
        reportWriteGate      : true
    })).writeGate;

    const assertAcknowledged = async timeoutMs => {
        await assertLease();
        const {acknowledged} = await waitForKbWriteDrainAck({leaseId, probeKbWriteGate, timeoutMs});
        if (!acknowledged) throw createCodedError('KB_LEGACY_ADR_RETIRE_WRITER_DRAIN_UNACKNOWLEDGED', 'KB server did not acknowledge writer drain.');
        await assertLease();
    };

    await assertAcknowledged();
    return () => assertAcknowledged(0);
}

/**
 * @summary Parses CLI options, acquires the KB-exclusive maintenance lease, verifies writer drain,
 * and runs legacy ADR retirement against the selected KB collection.
 * @param {String[]} [argv=process.argv] Process argument vector.
 * @returns {Promise<Object>} Structured operational receipt.
 */
export async function runCli(argv = process.argv) {
    const options  = createCommand().parse(argv).opts(),
          pageSize = Number(options.pageSize);

    assertPageSize(pageSize);

    if (options.apply && options.confirm !== APPLY_CONFIRMATION_TOKEN) {
        throw createCodedError(
            'KB_LEGACY_ADR_RETIRE_UNCONFIRMED',
            `Applying legacy ADR retirement requires --confirm ${APPLY_CONFIRMATION_TOKEN}.`
        );
    }

    const {default: AiConfig} = await import('../../config.mjs'),
          {
              inspectHeavyMaintenanceLease,
              renewHeavyMaintenanceLease,
              resolveHeavyMaintenanceLeasePath,
              withHeavyMaintenanceLease
          }                   = await import('../../daemons/orchestrator/services/heavyMaintenanceLeasePrimitives.mjs'),
          leasePath           = resolveHeavyMaintenanceLeasePath({dataDir: AiConfig.orchestrator.dataDir});

    const outcome = await withHeavyMaintenanceLease(acquisition => withAdrRetirementLeaseHeartbeat({
        acquisition,
        leasePath,
        inspectLease: inspectHeavyMaintenanceLease,
        renewLease  : renewHeavyMaintenanceLease
    }, async assertLease => {
        const assertWriteFence        = await requireKbWriterDrain(acquisition.lease, assertLease),
              {default: kbConfig}      = await import('../../mcp/server/knowledge-base/config.mjs'),
              {default: ChromaManager} = await import('../../services/knowledge-base/ChromaManager.mjs');

        await ChromaManager.ready();

        // Bypass get-or-create: an absent KB collection is a hard refusal.
        const collection = await ChromaManager.client.getCollection({
            name             : kbConfig.collectionName,
            embeddingFunction: kbConfig.dummyEmbeddingFunction
        });

        return runLegacyAdrRetirement({
            collection,
            scope         : {tenantId: kbConfig.defaultTenantId, repoSlug: kbConfig.defaultRepoSlug},
            apply         : options.apply,
            confirmation  : options.confirm,
            expectedDigest: options.expectedDigest,
            pageSize,
            assertWriteFence
        });
    }), {
        leasePath,
        owner           : 'kbLegacyAdrRetirement',
        reason          : 'manual-cli',
        staleAfterMs    : AiConfig.orchestrator.heavyMaintenanceLease.staleAfterMs,
        kbWriteExclusive: true,
        onInheritedTokenStale() {
            throw createCodedError('KB_LEGACY_ADR_RETIRE_LEASE_LOST', 'Inherited maintenance lease became stale.');
        },
        metadata: {script: 'ai/scripts/maintenance/retireLegacyAdrRows.mjs'}
    });

    if (!['completed', 'inherited'].includes(outcome.status)) {
        throw createCodedError('KB_LEGACY_ADR_RETIRE_LEASE_UNAVAILABLE', `Heavy maintenance lease unavailable (${outcome.status}).`);
    }

    console.log(JSON.stringify(outcome.result, null, 2));

    if (outcome.result.plan.refusals.length > 0) {
        process.exitCode = 1;
    }

    return outcome.result;
}

if (isEntryModule(import.meta.url)) {
    try {
        await runCli();
    } catch (error) {
        console.error(JSON.stringify({
            code    : error.code || 'KB_LEGACY_ADR_RETIRE_INTERRUPTED',
            message : error.message,
            refusals: error.refusals,
            receipt : error.receipt
        }));
        process.exitCode = 1;
    }
}
