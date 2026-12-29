#!/usr/bin/env node

/**
 * @module ai/scripts/diagnostics/updateAcpAgentTable
 * @summary Merges ACP registry metadata, scrubbed Job-1 automated walk reports, and hand-run
 * manual walk reports to render `learn/agentos/agents/README.md` and `learn/agentos/agents/state.json`.
 *
 * Designed for Job 2 of `.github/workflows/acp-agent-table.yml`:
 * - Executes ZERO foreign agent code.
 * - Writes `README.md` and `state.json` strictly when semantic table state changed (AC-3),
 *   preventing daily clock-only commits.
 * - Optionally reconciles green-to-red and red-to-green GitHub issues (`--reconcile-issues`)
 *   through the GitHub REST API using `GITHUB_TOKEN` (read strictly at this CLI entrypoint).
 */

import fs              from 'node:fs';
import path            from 'node:path';
import process         from 'node:process';
import {fileURLToPath} from 'node:url';
import {Command}       from 'commander';
import {
    ISSUE_LABEL,
    applyIssueTransitions,
    mergeAgentStatus,
    planIssueTransitions,
    renderAgentTableMarkdown
}                      from '../../services/fleet/acp/agentTable.mjs';
import {parseRegistryDocument} from '../../services/fleet/acp/registrySchema.mjs';
import {isEntryModule}         from '../../services/shared/isEntryModule.mjs';

const
    __filename       = fileURLToPath(import.meta.url),
    REPO_ROOT        = path.resolve(path.dirname(__filename), '../../..'),
    DEFAULT_REGISTRY = path.join(REPO_ROOT, 'ai/services/fleet/acp/registrySnapshot.json'),
    DEFAULT_MANUAL   = path.join(REPO_ROOT, 'learn/agentos/agents/reports/manual'),
    DEFAULT_STATE    = path.join(REPO_ROOT, 'learn/agentos/agents/state.json'),
    DEFAULT_README   = path.join(REPO_ROOT, 'learn/agentos/agents/README.md'),
    GITHUB_API_BASE  = 'https://api.github.com',
    API_TIMEOUT_MS   = 15000;

/**
 * @summary Reads a JSON file if it exists, returning `null` when absent.
 * @param {String|null|undefined} filePath
 * @returns {Object|null}
 */
function readJsonIfExists(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;

    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

/**
 * @summary Loads automated Job-1 walk reports and `batch-meta.json` from a directory into a map
 * keyed by agent ID. Preserves timeout/crash entries from `batch-meta.json` even when no report
 * file was produced.
 * @param {String|null|undefined} autoDir
 * @returns {Object<String, {meta: Object, report: Object|null}>}
 */
export function loadAutoReportsDir(autoDir) {
    const out = {};

    if (!autoDir || !fs.existsSync(autoDir)) return out;

    const batchMeta = readJsonIfExists(path.join(autoDir, 'batch-meta.json'));

    if (Array.isArray(batchMeta?.results)) {
        for (const item of batchMeta.results) {
            if (!item?.agentId) continue;

            out[item.agentId] = {
                meta: {
                    agentId      : item.agentId,
                    agentVersion : item.agentVersion ?? null,
                    exitCode     : item.exitCode ?? null,
                    reportMissing: !item.reportPresent,
                    runnerError  : item.runnerError ?? '',
                    signal       : item.signal ?? null,
                    timedOut     : Boolean(item.timedOut)
                },
                report: null
            }
        }
    }

    for (const entry of fs.readdirSync(autoDir, {withFileTypes: true})) {
        if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name === 'batch-meta.json') {
            continue
        }

        const
            filePath = path.join(autoDir, entry.name),
            baseId   = entry.name.slice(0, -'.json'.length);

        try {
            const
                raw     = JSON.parse(fs.readFileSync(filePath, 'utf8')),
                agentId = raw?.agent?.id || raw?.agentId || baseId,
                prev    = out[agentId] ?? {meta: {}, report: null};

            out[agentId] = {
                meta  : {...prev.meta, agentId, reportMissing: false},
                report: raw
            }
        } catch (error) {
            const prev = out[baseId] ?? {meta: {}, report: null};

            out[baseId] = {
                meta  : {
                    ...prev.meta,
                    agentId      : baseId,
                    reportMissing: true,
                    runnerError  : `corrupt report JSON: ${error.message}`
                },
                report: null
            }
        }
    }

    return out
}

/**
 * @summary Loads hand-run manual walk reports (`*.json`) from a directory into a map keyed by agent ID.
 * Supports either a Walk report JSON with optional top-level `triedBy` or a wrapper `{agentId, date, triedBy, report}`.
 * @param {String|null|undefined} manualDir
 * @returns {Object<String, Object>}
 */
export function loadManualReportsDir(manualDir) {
    const out = {};

    if (!manualDir || !fs.existsSync(manualDir)) return out;

    for (const entry of fs.readdirSync(manualDir, {withFileTypes: true})) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;

        const
            filePath = path.join(manualDir, entry.name),
            baseId   = entry.name.slice(0, -'.json'.length),
            raw      = JSON.parse(fs.readFileSync(filePath, 'utf8')),
            agentId  = raw?.agentId || raw?.report?.agent?.id || raw?.agent?.id || baseId;

        out[agentId] = raw
    }

    return out
}

/**
 * @summary Builds a GitHub REST API client bound to `owner/repo` and bearer `token` for Job 2
 * issue reconciliation.
 * @param {Object}   options
 * @param {String}   options.repo       `owner/repo`
 * @param {String}   options.token
 * @param {Function} [options.fetchImpl=globalThis.fetch]
 * @returns {{listOpenIssues: Function, createIssue: Function, createComment: Function, closeIssue: Function}}
 */
export function createGitHubIssueClient({repo, token, fetchImpl = globalThis.fetch}) {
    const headers = {
        Accept                : 'application/vnd.github+json',
        Authorization         : `Bearer ${token}`,
        'Content-Type'        : 'application/json',
        'X-GitHub-Api-Version': '2022-11-28'
    };

    const request = async (method, apiPath, body = null) => {
        const response = await fetchImpl(`${GITHUB_API_BASE}${apiPath}`, {
            body  : body ? JSON.stringify(body) : undefined,
            headers,
            method,
            signal: AbortSignal.timeout(API_TIMEOUT_MS)
        });

        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new Error(`GitHub API ${method} ${apiPath} failed (${response.status}): ${text.slice(0, 300)}`)
        }

        return response.json()
    };

    return {
        async listOpenIssues() {
            const items = await request(
                'GET',
                `/repos/${repo}/issues?state=open&labels=${encodeURIComponent(ISSUE_LABEL)}&per_page=100`
            );

            return Array.isArray(items) ? items.filter(item => !item.pull_request) : []
        },
        async createIssue({title, body, labels}) {
            return request('POST', `/repos/${repo}/issues`, {body, labels, title})
        },
        async createComment({issueNumber, body}) {
            return request('POST', `/repos/${repo}/issues/${issueNumber}/comments`, {body})
        },
        async closeIssue({issueNumber, body}) {
            await request('POST', `/repos/${repo}/issues/${issueNumber}/comments`, {body});
            return request('PATCH', `/repos/${repo}/issues/${issueNumber}`, {state: 'closed', state_reason: 'completed'})
        }
    }
}

/**
 * @summary Runs the full Job-2 merge, conditional write (only when semantic state changed),
 * optional GitHub issue reconciliation, and summary emission.
 * @param {Object}        options
 * @param {String}        [options.registryFile=DEFAULT_REGISTRY]
 * @param {String|null}   [options.autoDir=null]
 * @param {String|null}   [options.manualDir=DEFAULT_MANUAL]
 * @param {String}        [options.stateFile=DEFAULT_STATE]
 * @param {String|null}   [options.previousStateFile=null] Optional baseline state snapshot (e.g. from pending automation PR branch).
 * @param {String}        [options.readmeFile=DEFAULT_README]
 * @param {String|null}   [options.summaryOut=null]
 * @param {Boolean|null}  [options.registryAuthoritative=null] Override authoritative-registry detection (`true`/`false`), or `null` to read metadata.
 * @param {Date|String}   [options.now=new Date()]
 * @param {Boolean}       [options.dryRun=false]
 * @param {Boolean}       [options.forceWrite=false]
 * @param {Boolean}       [options.reconcileIssues=false]
 * @param {Object|null}   [options.issueClient=null]
 * @param {String|null}   [options.runUrl=null]
 * @returns {Promise<Object>}
 */
export async function updateAcpAgentTable({
    registryFile          = DEFAULT_REGISTRY,
    autoDir               = null,
    manualDir             = DEFAULT_MANUAL,
    stateFile             = DEFAULT_STATE,
    previousStateFile     = null,
    readmeFile            = DEFAULT_README,
    summaryOut            = null,
    registryAuthoritative = null,
    now                   = new Date(),
    dryRun                = false,
    forceWrite            = false,
    reconcileIssues       = false,
    issueClient           = null,
    runUrl                = null
} = {}) {
    const
        rawRegistry = JSON.parse(fs.readFileSync(registryFile, 'utf8')),
        parsed      = parseRegistryDocument(rawRegistry);

    if (!parsed.ok) {
        throw new Error(`Invalid ACP registry document at ${registryFile}: ${parsed.reason}`)
    }

    const
        autoReports      = loadAutoReportsDir(autoDir),
        batchMeta        = autoDir ? readJsonIfExists(path.join(autoDir, 'batch-meta.json')) : null,
        manualReports    = loadManualReportsDir(manualDir),
        baselineFile     = previousStateFile && fs.existsSync(previousStateFile) ? previousStateFile : stateFile,
        previousSnapshot = readJsonIfExists(baselineFile),
        isAuthoritative  = (parsed.rejected?.length ?? 0) === 0 && (
            typeof registryAuthoritative === 'boolean'
                ? registryAuthoritative
                : Boolean(
                    rawRegistry?.registryAuthoritative === true ||
                    (rawRegistry?.registryAuthoritative !== false && batchMeta?.registryAuthoritative === true)
                )
        ),
        merged           = mergeAgentStatus({
            autoReports,
            manualReports,
            now,
            previousSnapshot,
            registryAgents       : parsed.agents,
            registryAuthoritative: isAuthoritative
        }),
        markdown         = renderAgentTableMarkdown({
            registryAgentCount: merged.rows.length,
            rows              : merged.rows
        }),
        wroteFiles       = !dryRun && (merged.changed || forceWrite);

    if (wroteFiles) {
        fs.mkdirSync(path.dirname(path.resolve(readmeFile)), {recursive: true});
        fs.mkdirSync(path.dirname(path.resolve(stateFile)), {recursive: true});
        fs.writeFileSync(readmeFile, markdown);
        fs.writeFileSync(stateFile, `${JSON.stringify(merged.nextSnapshot, null, 2)}\n`)
    }

    let plannedIssues = [],
        appliedIssues = [];

    if (reconcileIssues && issueClient) {
        const openIssues = await issueClient.listOpenIssues();

        plannedIssues = planIssueTransitions({
            changedFailures: merged.changedFailures,
            openIssues,
            recoveries     : merged.recoveries,
            regressions    : merged.regressions,
            rows           : merged.rows,
            runUrl
        });

        if (!dryRun && plannedIssues.length > 0) {
            appliedIssues = await applyIssueTransitions(plannedIssues, issueClient)
        }
    }

    const summary = {
        appliedIssueActions: appliedIssues.length,
        changed            : merged.changed,
        commitMessage      : merged.commitMessage,
        dryRun,
        issueActions       : plannedIssues.map(({action, agentId, agentName, issueNumber, title}) => ({
            action,
            agentId,
            agentName,
            ...(issueNumber != null ? {issueNumber} : {}),
            ...(title ? {title} : {})
        })),
        recoveries           : merged.recoveries,
        registryAuthoritative: isAuthoritative,
        regressions          : merged.regressions,
        removedAgents        : merged.removedAgents,
        removedCommitNote    : merged.removedCommitNote,
        rowCount             : merged.rows.length,
        rows                 : merged.rows.map(({date, id, isOld, name, permission, restart, servers, starts, triedBy, version, wake}) => ({
            date,
            id,
            isOld,
            name,
            permission,
            restart,
            servers,
            starts,
            triedBy,
            version,
            wake
        })),
        semanticDigest     : merged.semanticDigest,
        wroteFiles
    };

    if (summaryOut) {
        fs.mkdirSync(path.dirname(path.resolve(summaryOut)), {recursive: true});
        fs.writeFileSync(summaryOut, `${JSON.stringify(summary, null, 2)}\n`)
    }

    return summary
}

/**
 * @summary Parses CLI flags for `updateAcpAgentTable`.
 * @param {String[]} argv
 * @returns {Object}
 */
function parseArgs(argv) {
    const program = new Command('updateAcpAgentTable')
        .description('Renders learn/agentos/agents/README.md and state.json from scrubbed ACP walk reports.')
        .option('--registry-file <file>', 'path to ACP registry JSON', DEFAULT_REGISTRY)
        .option('--auto-dir <dir>', 'directory containing Job-1 automated walk JSON reports')
        .option('--manual-dir <dir>', 'directory containing hand-run manual walk JSON reports', DEFAULT_MANUAL)
        .option('--state-file <file>', 'path to persisted semantic state JSON', DEFAULT_STATE)
        .option('--previous-state-file <file>', 'optional prior semantic state snapshot (e.g. pending automation branch) used for comparison and preservation')
        .option('--readme-file <file>', 'path to generated Markdown table', DEFAULT_README)
        .option('--summary-out <file>', 'optional path to write machine-readable summary JSON')
        .option('--registry-authoritative', 'treat --registry-file as an authoritative complete snapshot (allows genuine removals)')
        .option('--no-registry-authoritative', 'treat --registry-file as non-authoritative/incomplete (never removes missing agents)')
        .option('--now <isoDate>', 'optional ISO date override for deterministic 90-day staleness checks')
        .option('--dry-run', 'compute summary without modifying README.md, state.json, or GitHub issues', false)
        .option('--force-write', 'write README.md and state.json even when semantic state is unchanged', false)
        .option('--reconcile-issues', 'open/comment/close GitHub issues on green-to-red and red-to-green transitions', false)
        .option('--repo <owner/repo>', 'GitHub repository for --reconcile-issues (defaults to GITHUB_REPOSITORY)')
        .option('--run-url <url>', 'optional workflow run URL cited in automated GitHub issue bodies')
        .parse(argv);

    return program.opts()
}

/**
 * @summary CLI entrypoint.
 */
async function main() {
    const
        opts  = parseArgs(process.argv),
        repo  = opts.repo || process.env.GITHUB_REPOSITORY || null,
        token = process.env.GITHUB_TOKEN || null;

    let issueClient = null;

    if (opts.reconcileIssues) {
        if (!repo || !token) {
            throw new Error('--reconcile-issues requires --repo (or GITHUB_REPOSITORY) and GITHUB_TOKEN')
        }

        issueClient = createGitHubIssueClient({repo, token})
    }

    const summary = await updateAcpAgentTable({
        autoDir              : opts.autoDir ?? null,
        dryRun               : opts.dryRun,
        forceWrite           : opts.forceWrite,
        issueClient,
        manualDir            : opts.manualDir,
        now                  : opts.now ? new Date(opts.now) : new Date(),
        previousStateFile    : opts.previousStateFile ?? null,
        readmeFile           : opts.readmeFile,
        reconcileIssues      : opts.reconcileIssues,
        registryAuthoritative: typeof opts.registryAuthoritative === 'boolean' ? opts.registryAuthoritative : null,
        registryFile         : opts.registryFile,
        runUrl               : opts.runUrl ?? null,
        stateFile            : opts.stateFile,
        summaryOut           : opts.summaryOut ?? null
    });

    console.log(
        `[acp-agent-table] ${summary.rowCount} agents | changed=${summary.changed} | wrote=${summary.wroteFiles}` +
        ` | removed=${summary.removedAgents.length} | regressions=${summary.regressions.length}` +
        ` | recoveries=${summary.recoveries.length}`
    )
}

if (isEntryModule(import.meta.url)) {
    main().catch(error => {
        console.error(`[acp-agent-table] Fatal: ${error.message}`);
        process.exit(1)
    })
}
