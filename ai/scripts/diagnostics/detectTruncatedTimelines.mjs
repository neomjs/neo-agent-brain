/**
 * @summary Diagnostic sweep for IssueSyncer timelineItems truncation.
 *
 * IssueSyncer renders GitHub comment bodies through the unified `timelineItems`
 * GraphQL channel, which is page-capped at `maxTimelineItemsPerIssue` (50). Once an
 * issue's timeline grows past that cap, newly-authored comments (and other tail
 * events) are silently dropped from the local markdown while frontmatter metadata
 * (`commentsCount`, `updatedAt`) remains correct — a classic divergence between the
 * metadata-tracking path and the content-rendering path.
 *
 * This tool walks `resources/content/issues/*.md` only (archives are immutable and
 * excluded by design) and reports two signals:
 *
 *   - **Primary (confirmed truncation):** frontmatter `commentsCount` is greater
 *     than the number of `### @login - <timestamp>` comment blocks actually rendered
 *     into the body. Comment bodies were lost.
 *   - **Secondary (cap-at-edge suspect):** the rendered timeline has exactly
 *     `TIMELINE_CAP` entries. Non-comment events past the cap may also be missing
 *     and would require a GraphQL probe to confirm.
 *
 * Recovery refetches the reported issues with `ai:sync-github-workflow --refetch-issues`; `recoveryHint`
 * prints that command only for the declared corpus the scan read.
 *
 * Usage:
 *   node ai/scripts/diagnostics/detectTruncatedTimelines.mjs           # human report
 *   node ai/scripts/diagnostics/detectTruncatedTimelines.mjs --json    # machine-readable
 *
 * @see ai/services/github-workflow/sync/IssueSyncer.mjs
 * @see ai/services/github-workflow/queries/issueQueries.mjs
 */
import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import fs                   from 'fs/promises';
import path                 from 'path';
import matter               from 'gray-matter';
import githubWorkflowConfig from '../../mcp/server/github-workflow/config.mjs';
import {isEntryModule}      from '../../services/shared/isEntryModule.mjs';


/**
 * Resolves the active issues directory from CLI `--issues-dir` or the declared
 * `issueSync.issuesDir` config leaf, refusing when none is configured.
 * @param {Object} [options={}]
 * @param {String[]} [options.argv=process.argv.slice(2)]
 * @param {String} [options.configuredDir=githubWorkflowConfig.issueSync.issuesDir]
 * @returns {String}
 */
export function resolveIssuesDir({argv = process.argv.slice(2), configuredDir = githubWorkflowConfig.issueSync.issuesDir} = {}) {
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--issues-dir') {
            const next = argv[i + 1];
            if (typeof next === 'string' && next.trim().length > 0 && !next.startsWith('--')) {
                return path.resolve(next.trim());
            }
            throw new Error('detectTruncatedTimelines: --issues-dir requires a directory path.');
        }
        if (arg.startsWith('--issues-dir=')) {
            const val = arg.slice('--issues-dir='.length).trim();
            if (val.length > 0) {
                return path.resolve(val);
            }
            throw new Error('detectTruncatedTimelines: --issues-dir requires a directory path.');
        }
    }

    if (typeof configuredDir === 'string' && configuredDir.trim().length > 0) {
        return path.resolve(configuredDir.trim());
    }

    throw new Error(
        'detectTruncatedTimelines: no issues directory configured (pass --issues-dir <path> or set ' +
        'issueSync.issuesDirOverride / NEO_MCP_GITHUB_ISSUES_DIR or issueSync.contentRootOverride / NEO_MCP_GITHUB_CONTENT_ROOT).'
    );
}

// Mirrors IssueSyncer's `maxTimelineItemsPerIssue` default. If that config changes,
// this constant must move with it — both encode the same GitHub-imposed page size.
const TIMELINE_CAP = 50;

// A comment block in the rendered timeline starts with `### @login - <ISO-8601 Z>`.
// Emitted by IssueSyncer.#formatTimelineEvent for `IssueComment` events.
const COMMENT_HEADER_RE = /^### @\S+ - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/gm;

// A structural (non-comment) event line: `- <ISO-8601 Z> @login <details>`.
// Emitted by the same formatter for all other timelineItems event types.
const EVENT_LINE_RE = /^- \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z @\S+ /gm;

// The `## Timeline` heading as a standalone line — NOT as a substring inside some
// comment body's quoted markdown (e.g., `### Timeline & Next Steps` would otherwise
// slice the section into multiple segments under a naive string split).
const TIMELINE_HEADING_RE = /^## Timeline$/m;

async function scanDir(dir) {
    const files = [];
    const walk  = async (d) => {
        const entries = await fs.readdir(d, {withFileTypes: true});
        for (const e of entries) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) {
                await walk(full);
            } else if (e.isFile() && e.name.endsWith('.md')) {
                files.push(full);
            }
        }
    };
    await walk(dir);
    return files;
}

/**
 * Analyzes one synced issue markdown file for timeline truncation signals.
 * Report paths are relative to `baseDir` (the declared `issuesDir`) — never a
 * hardcoded repo root.
 * @param {String} filePath Absolute path to the markdown file.
 * @param {String} raw File contents.
 * @param {String} [baseDir] Declared issues directory used for relative paths.
 * @returns {Object}
 */
export function analyzeFile(filePath, raw, baseDir) {
    const parsed        = matter(raw);
    const commentsCount = parsed.data.commentsCount ?? 0;
    const issueNumber   = parsed.data.id ?? null;
    const state         = parsed.data.state ?? 'UNKNOWN';

    // Everything after the `## Timeline` heading is the rendered timeline section.
    // We locate the heading with a line-anchored regex — not a substring split —
    // because comment bodies can contain text like `### Timeline & Next Steps`
    // that would otherwise slice the section and undercount events.
    const headingMatch = TIMELINE_HEADING_RE.exec(parsed.content);
    const timelineBody = headingMatch
        ? parsed.content.slice(headingMatch.index + headingMatch[0].length)
        : '';

    const commentBlocks = (timelineBody.match(COMMENT_HEADER_RE) || []).length;
    const eventLines    = (timelineBody.match(EVENT_LINE_RE) || []).length;
    const totalRendered = commentBlocks + eventLines;

    const missingComments = Math.max(0, commentsCount - commentBlocks);
    const primaryHit      = missingComments > 0;
    const atCap           = totalRendered === TIMELINE_CAP;

    return {
        issueNumber,
        state,
        filePath: baseDir ? path.relative(baseDir, filePath) : path.basename(filePath),
        commentsCount,
        commentBlocks,
        eventLines,
        totalRendered,
        missingComments,
        primaryHit,
        atCap,
        affected: primaryHit || atCap
    };
}

/**
 * @summary Builds the recovery instruction for the affected issues.
 *
 * `ai:sync-github-workflow` refetches only into a declared corpus. The command is printed only when the
 * scan read that corpus's own `<contentRoot>/<repo>/issues`; any other directory gets the inputs instead,
 * so a printed command never targets a corpus other than the one scanned.
 * @param {Object}   options
 * @param {Number[]} options.numbers   The affected issue numbers.
 * @param {String}   options.issuesDir The scanned directory.
 * @param {Object}   [options.config=githubWorkflowConfig] Supplies `owner`, `repo` and `issueSync.contentRoot`.
 * @returns {String}
 */
export function recoveryHint({numbers, issuesDir, config = githubWorkflowConfig}) {
    const
        {owner, repo} = config,
        contentRoot   = config.issueSync.contentRoot,
        refetch       = `--corpus-only --refetch-issues=${numbers.join(',')}`;

    if (contentRoot && path.resolve(issuesDir) === path.resolve(contentRoot, repo, 'issues')) {
        // POSIX single-quoting: a valid absolute root may contain spaces and apostrophes.
        return `NEO_MCP_GITHUB_OWNER=${owner} NEO_MCP_GITHUB_REPO=${repo} ` +
            `NEO_MCP_GITHUB_CONTENT_ROOT='${contentRoot.replaceAll("'", "'\\''")}' npm run ai:sync-github-workflow -- ${refetch}`;
    }

    return `${issuesDir} is not the declared corpus's <contentRoot>/<repo>/issues, so no command is printed: run ` +
        `ai:sync-github-workflow ${refetch} with NEO_MCP_GITHUB_OWNER, NEO_MCP_GITHUB_REPO and ` +
        `NEO_MCP_GITHUB_CONTENT_ROOT naming the corpus that owns it.`;
}

async function main() {
    const jsonMode  = process.argv.includes('--json');
    const issuesDir = resolveIssuesDir();

    const files   = await scanDir(issuesDir);
    const reports = [];

    for (const f of files) {
        const raw = await fs.readFile(f, 'utf-8');
        try {
            reports.push(analyzeFile(f, raw, issuesDir));
        } catch (e) {
            reports.push({filePath: path.relative(issuesDir, f), error: e.message});
        }
    }

    const affected = reports.filter(r => r.affected);
    const primary  = affected.filter(r => r.primaryHit);
    const capOnly  = affected.filter(r => !r.primaryHit && r.atCap);

    if (jsonMode) {
        console.log(JSON.stringify({
            scanned        : files.length,
            affected       : affected.length,
            primaryHits    : primary.map(r => r.issueNumber),
            capOnlySuspects: capOnly.map(r => r.issueNumber),
            details        : affected
        }, null, 2));
        return;
    }

    console.log(`Scanned ${files.length} active issues under ${issuesDir}/\n`);

    console.log(`Confirmed truncation (commentsCount > rendered comment blocks): ${primary.length}`);
    for (const r of primary) {
        console.log(`  #${r.issueNumber} [${r.state}] — rendered ${r.commentBlocks}/${r.commentsCount} comments (missing ${r.missingComments}), ${r.totalRendered} total timeline entries`);
    }

    console.log(`\nSecondary suspects (timeline at cap=${TIMELINE_CAP}, no comment body loss yet): ${capOnly.length}`);
    for (const r of capOnly) {
        console.log(`  #${r.issueNumber} [${r.state}] — ${r.totalRendered} entries rendered`);
    }

    if (affected.length === 0) {
        console.log('\nNo truncation detected.');
    } else {
        console.log(`\nRecover them:\n  ${recoveryHint({numbers: affected.map(r => r.issueNumber), issuesDir})}`);
    }
}

if (isEntryModule(import.meta.url)) {
    main().catch(e => {
        console.error('Error:', e);
        process.exit(1);
    });
}
