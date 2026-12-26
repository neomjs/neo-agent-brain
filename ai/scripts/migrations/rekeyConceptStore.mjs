#!/usr/bin/env node
import 'dotenv/config';
import {Command}             from 'commander';
import fs                    from 'node:fs';
import path                  from 'node:path';
import Neo                   from 'neo.mjs/src/Neo.mjs';
import * as core             from 'neo.mjs/src/core/_export.mjs';
import InstanceManager       from 'neo.mjs/src/manager/Instance.mjs';
import AiConfig              from '../../config.mjs';
import kbConfig              from '../../mcp/server/knowledge-base/config.mjs';
import {writeFileAtomicSync} from '../../services/shared/atomicFileWrite.mjs';
import {
    CONCEPT_ORIGINS,
    DEFAULT_CONCEPT_TENANT_ID,
    buildConceptId,
    isTenantQualifiedConceptId,
    normalizeRepoSlug,
    normalizeTenantId,
    parseConceptId,
    resolveConceptProvenance
} from '../../services/shared/conceptIdentity.mjs';
import {isEntryModule}           from '../../services/shared/isEntryModule.mjs';
import {assertTestWriteIsolated} from '../../services/shared/storeWriteGuard.mjs';

/**
 * @module ai/scripts/migrations/rekeyConceptStore
 * @summary One-shot idempotent migration that re-keys legacy Concept Ontology `nodes.jsonl` and
 * `edges.jsonl` rows together onto tenant-qualified concept IDs (`concept:<tenant>[::<slug>|:<repo>::<slug>]`)
 * and stamps canonical provenance fields (`tenant`, `origin`, `discoveredFrom`, `discoveredAt`).
 *
 * Usage:
 *   node ./ai/scripts/migrations/rekeyConceptStore.mjs [--tenant <defaultTenant>] [--concepts-dir <dir>] [--dry-run]
 *
 * Contract:
 * - Reads and re-keys `nodes.jsonl` and `edges.jsonl` together in one pass.
 * - Fails closed without writing if two distinct source rows collide on one target ID or if any
 *   concept edge endpoint would dangle (`danglingReferences > 0`).
 * - Idempotent: already-qualified rows retain their IDs and provenance cleanly.
 * - Prints node and edge counts before and after plus `danglingReferences` (must be `0`).
 */

/**
 * @summary Parses UTF-8 JSONL text into plain row objects, failing closed on malformed lines.
 * @param {String} content Raw JSONL text.
 * @param {String} label File label for error reporting.
 * @returns {Object[]}
 */
function parseStrictJsonl(content, label) {
    const
        lines = String(content || '').split(/\r?\n/),
        rows  = [];

    for (let index = 0; index < lines.length; index++) {
        const trimmed = lines[index].trim();
        if (!trimmed) continue;

        let parsed;
        try {
            parsed = JSON.parse(trimmed);
        } catch (cause) {
            throw new Error(`Malformed JSONL in ${label}:${index + 1}: ${cause.message}`);
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Malformed JSONL in ${label}:${index + 1}: row must be a JSON object.`);
        }

        rows.push(parsed);
    }

    return rows;
}

/**
 * @summary Pure in-memory re-key planner over parsed `nodes` and `edges` arrays.
 *
 * Re-keys every node to `concept:<tenant>[::<slug>|:<repo>::<slug>]`, stamps provenance
 * (`tenant`, `repoSlug?`, `origin`, `discoveredFrom?`, `discoveredAt?`), rewrites all concept
 * edge endpoints (`source` and non-`file:`/`ext:` `target`) through the exact ID map, and
 * verifies zero collisions and zero dangling references.
 *
 * @param {Object} options
 * @param {Object[]} [options.nodes=[]] Parsed rows from `nodes.jsonl`.
 * @param {Object[]} [options.edges=[]] Parsed rows from `edges.jsonl`.
 * @param {String} [options.defaultTenant=DEFAULT_CONCEPT_TENANT_ID] Tenant assigned to legacy untagged rows.
 * @param {Function} [options.now] Clock returning an ISO-8601 UTC timestamp for legacy discovery rows lacking `discoveredAt`.
 * @returns {Object} Migration plan and report `{ok, defaultTenant, nodesBefore, nodesAfter, edgesBefore, edgesAfter, rekeyedNodes, rekeyedEdges, danglingReferences, danglingDetails, collisions, nodes, edges}`.
 */
export function rekeyConceptRecords({
    nodes         = [],
    edges         = [],
    defaultTenant = DEFAULT_CONCEPT_TENANT_ID,
    now           = () => new Date().toISOString()
} = {}) {
    const
        resolvedDefault = normalizeTenantId(defaultTenant) || DEFAULT_CONCEPT_TENANT_ID,
        timestamp       = now(),
        idMap           = new Map(),
        claimedByTarget = new Map(),
        collisions      = [],
        migratedNodes   = [],
        migratedEdges   = [],
        danglingDetails = [];

    let rekeyedNodes = 0,
        rekeyedEdges = 0;

    for (let index = 0; index < nodes.length; index++) {
        const
            node       = nodes[index],
            oldId      = typeof node?.id === 'string' ? node.id.trim() : '',
            provenance = resolveConceptProvenance(node, {
                defaultTenantId    : resolvedDefault,
                defaultDiscoveredAt: timestamp
            });

        if (!oldId) {
            collisions.push({index, reason: 'Node row is missing a non-empty string id.'});
            continue;
        }

        const newId = isTenantQualifiedConceptId(oldId)
            ? oldId
            : buildConceptId({
                tenantId: provenance.tenant,
                repoSlug: provenance.repoSlug,
                name    : oldId || node.name
            });

        if (claimedByTarget.has(newId) && claimedByTarget.get(newId) !== oldId) {
            collisions.push({
                index,
                oldId,
                newId,
                previousOldId: claimedByTarget.get(newId),
                reason       : `Target concept ID '${newId}' collides between '${claimedByTarget.get(newId)}' and '${oldId}'.`
            });
            continue;
        }

        claimedByTarget.set(newId, oldId);
        idMap.set(oldId, newId);

        if (newId !== oldId) {
            rekeyedNodes++;
        }

        const nextNode = {
            ...node,
            id    : newId,
            tenant: provenance.tenant,
            origin: provenance.origin
        };

        if (provenance.repoSlug) {
            nextNode.repoSlug = provenance.repoSlug;
        }

        if (provenance.origin === CONCEPT_ORIGINS.DISCOVERY) {
            nextNode.discoveredFrom = provenance.discoveredFrom;
            nextNode.discoveredAt   = provenance.discoveredAt;
        }

        migratedNodes.push(nextNode);
    }

    const newNodeIds = new Set(migratedNodes.map(node => node.id));

    for (let index = 0; index < edges.length; index++) {
        const
            edge        = edges[index],
            oldSource   = typeof edge?.source === 'string' ? edge.source.trim() : '',
            oldTarget   = typeof edge?.target === 'string' ? edge.target.trim() : '',
            newSource   = idMap.get(oldSource) ?? oldSource,
            isFileOrExt = oldTarget.startsWith('file:') || oldTarget.startsWith('ext:'),
            newTarget   = isFileOrExt ? oldTarget : (idMap.get(oldTarget) ?? oldTarget);

        if (newSource !== oldSource || newTarget !== oldTarget) {
            rekeyedEdges++;
        }

        if (!newSource || !newNodeIds.has(newSource)) {
            danglingDetails.push({index, field: 'source', oldRef: oldSource, newRef: newSource});
        }

        if (!isFileOrExt && (!newTarget || !newNodeIds.has(newTarget))) {
            danglingDetails.push({index, field: 'target', oldRef: oldTarget, newRef: newTarget});
        }

        const
            edgeTenant = normalizeTenantId(edge?.tenant ?? edge?.tenantId)
                || parseConceptId(newSource).tenant
                || resolvedDefault,
            repoSlug   = normalizeRepoSlug(edge?.repoSlug),
            nextEdge   = {
                ...edge,
                source: newSource,
                target: newTarget,
                tenant: edgeTenant
            };

        if (repoSlug) {
            nextEdge.repoSlug = repoSlug;
        }

        migratedEdges.push(nextEdge);
    }

    const
        danglingReferences = danglingDetails.length,
        ok                 = collisions.length === 0 && danglingReferences === 0;

    return {
        ok,
        defaultTenant: resolvedDefault,
        nodesBefore  : nodes.length,
        nodesAfter   : migratedNodes.length,
        edgesBefore  : edges.length,
        edgesAfter   : migratedEdges.length,
        rekeyedNodes,
        rekeyedEdges,
        danglingReferences,
        danglingDetails,
        collisions,
        nodes        : migratedNodes,
        edges        : migratedEdges
    };
}

/**
 * @summary Re-keys `nodes.jsonl` and `edges.jsonl` on disk together with atomic replacement.
 * Refuses to write if collisions or dangling references are detected (`danglingReferences > 0`).
 *
 * @param {Object} [options={}]
 * @param {String} [options.conceptsDir] Store directory; defaults to `AiConfig.conceptsDir`.
 * @param {String} [options.defaultTenant] Fallback tenant for legacy untagged rows; defaults to `kbConfig.defaultTenantId`.
 * @param {Boolean} [options.dryRun=false] Plan and report without modifying files on disk.
 * @param {Function} [options.now] Injectable clock for deterministic tests.
 * @returns {Object} Migration summary report (without raw row payloads).
 */
export function rekeyConceptStore({
    conceptsDir   = AiConfig.conceptsDir,
    defaultTenant = kbConfig.defaultTenantId,
    dryRun        = false,
    now           = () => new Date().toISOString()
} = {}) {
    if (!conceptsDir || typeof conceptsDir !== 'string' || !path.isAbsolute(conceptsDir)) {
        throw new Error(`rekeyConceptStore: conceptsDir must be an absolute path; got ${JSON.stringify(conceptsDir)}.`);
    }

    const
        resolvedDir = path.resolve(conceptsDir),
        nodesPath   = path.join(resolvedDir, 'nodes.jsonl'),
        edgesPath   = path.join(resolvedDir, 'edges.jsonl');

    if (!fs.existsSync(nodesPath)) {
        throw new Error(`rekeyConceptStore: nodes.jsonl not found at ${nodesPath}.`);
    }

    if (!dryRun) {
        assertTestWriteIsolated({storePath: resolvedDir, subsystem: 'concept-ontology'});
    }

    const
        rawNodes = parseStrictJsonl(fs.readFileSync(nodesPath, 'utf8'), nodesPath),
        rawEdges = fs.existsSync(edgesPath)
            ? parseStrictJsonl(fs.readFileSync(edgesPath, 'utf8'), edgesPath)
            : [],
        plan     = rekeyConceptRecords({nodes: rawNodes, edges: rawEdges, defaultTenant, now});

    let written = false;

    if (!dryRun && plan.ok) {
        const
            nodesText = plan.nodes.length > 0 ? `${plan.nodes.map(row => JSON.stringify(row)).join('\n')}\n` : '',
            edgesText = plan.edges.length > 0 ? `${plan.edges.map(row => JSON.stringify(row)).join('\n')}\n` : '';

        writeFileAtomicSync(nodesPath, nodesText, {fsync: true, mode: 0o644, preserveMode: true});
        writeFileAtomicSync(edgesPath, edgesText, {fsync: true, mode: 0o644, preserveMode: true});
        written = true;
    }

    return {
        ok                : plan.ok,
        written,
        dryRun            : Boolean(dryRun),
        conceptsDir       : resolvedDir,
        defaultTenant     : plan.defaultTenant,
        nodesBefore       : plan.nodesBefore,
        nodesAfter        : plan.nodesAfter,
        edgesBefore       : plan.edgesBefore,
        edgesAfter        : plan.edgesAfter,
        rekeyedNodes      : plan.rekeyedNodes,
        rekeyedEdges      : plan.rekeyedEdges,
        danglingReferences: plan.danglingReferences,
        danglingDetails   : plan.danglingDetails,
        collisions        : plan.collisions
    };
}

/**
 * @summary Builds a Commander parser for the concept-store re-key CLI.
 * @returns {Command}
 */
export function createProgram() {
    const program = new Command();

    program
        .name('rekeyConceptStore')
        .usage('[--tenant <id>] [--concepts-dir <path>] [--dry-run]')
        .description('Re-keys legacy Concept Ontology nodes.jsonl and edges.jsonl onto tenant-qualified IDs with provenance.')
        .option('--tenant <id>', 'Default tenant assigned to legacy untagged rows', kbConfig.defaultTenantId)
        .option('--concepts-dir <path>', 'Explicit concepts store directory (defaults to AiConfig.conceptsDir)')
        .option('--dry-run', 'Compute and print migration counts without writing files', false)
        .allowUnknownOption(false)
        .allowExcessArguments(false);

    return program;
}

/**
 * @summary Parses CLI arguments via Commander.
 * @param {String[]} [argv=[]]
 * @returns {{tenant: String, conceptsDir: String|null, dryRun: Boolean, help: Boolean, helpText: String}}
 */
export function parseArgs(argv = []) {
    const program = createProgram();

    program.exitOverride();
    program.configureOutput({writeOut: () => {}, writeErr: () => {}});

    try {
        program.parse(argv, {from: 'user'});
    } catch (error) {
        if (error?.code === 'commander.helpDisplayed') {
            return {
                tenant     : kbConfig.defaultTenantId,
                conceptsDir: null,
                dryRun     : false,
                help       : true,
                helpText   : program.helpInformation()
            };
        }

        throw error;
    }

    const options = program.opts();

    return {
        tenant     : options.tenant,
        conceptsDir: options.conceptsDir ? path.resolve(options.conceptsDir) : null,
        dryRun     : Boolean(options.dryRun),
        help       : false,
        helpText   : program.helpInformation()
    };
}

/**
 * @summary Executes the re-key CLI and prints before/after node & edge counts plus dangling reference count.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @param {Object} [deps={}]
 * @returns {{ok: Boolean, exitCode: Number, report?: Object, error?: Error}}
 */
export function runCli(argv = process.argv.slice(2), deps = {}) {
    const {
        stdout = process.stdout,
        stderr = process.stderr
    } = deps;

    let args;

    try {
        args = parseArgs(argv);
    } catch (error) {
        stderr.write(`${error.message}\n`);
        return {ok: false, exitCode: 1, error};
    }

    if (args.help) {
        stdout.write(args.helpText);
        return {ok: true, exitCode: 0};
    }

    try {
        const report = rekeyConceptStore({
            conceptsDir  : args.conceptsDir || AiConfig.conceptsDir,
            defaultTenant: args.tenant,
            dryRun       : args.dryRun
        });

        stdout.write(`${JSON.stringify(report, null, 2)}\n`);

        return {
            ok      : report.ok,
            exitCode: report.ok ? 0 : 1,
            report
        };
    } catch (error) {
        stderr.write(`${error.message}\n`);
        return {ok: false, exitCode: 1, error};
    }
}

if (isEntryModule(import.meta.url)) {
    const {exitCode} = runCli(process.argv.slice(2));
    process.exitCode = exitCode;
}
