import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import fs                              from 'node:fs/promises';
import path                            from 'node:path';
import process                         from 'node:process';
import {execFile}                      from 'node:child_process';
import {promisify}                     from 'node:util';
import {Command, InvalidArgumentError} from 'commander';
import {JSON_SCHEMA, load as loadYaml} from 'js-yaml';
import githubWorkflowConfig            from '../../mcp/server/github-workflow/config.mjs';
import {isEntryModule}                 from '../../services/shared/isEntryModule.mjs';
import {
    classifyDiscussionRoutingDisposition,
    classifyGraduationScope,
    normalizeDiscussionRoutingProjection
} from '../../services/github-workflow/shared/discussionRoutingDisposition.mjs';

const execFileAsync = promisify(execFile);

/**
 * Pre-Flight (structural fast-path): `ai/scripts/diagnostics/audit-discussion-lifecycle.mjs`
 * matches sibling diagnostics guards such as `check-retired-primitives.mjs` and
 * `check-substrate-size.mjs`: a read-only CI/maintenance script enforcing agent-substrate
 * lifecycle invariants without introducing a new daemon or MCP surface.
 *
 * @summary Audits synced Ideation Sandbox Discussions for lifecycle-close compliance.
 *
 * @see .agents/skills/ideation-sandbox/references/ideation-sandbox-workflow.md §6.7
 * @see https://github.com/neomjs/neo/issues/11236
 */

const DEFAULT_STALE_DAYS = 90;

/**
 * Resolves the synced Discussions corpus directory from CLI `--discussions-dir` or the declared
 * `issueSync.discussionsDir` config leaf, refusing when none is configured.
 * @param {Object} [options={}]
 * @param {String} [options.discussionsDir]
 * @param {String} [options.configuredDir=githubWorkflowConfig.issueSync.discussionsDir]
 * @returns {String}
 */
function resolveDiscussionsDir({discussionsDir, configuredDir = githubWorkflowConfig.issueSync.discussionsDir} = {}) {
    if (typeof discussionsDir === 'string' && discussionsDir.trim().length > 0) {
        return path.resolve(discussionsDir.trim());
    }

    if (typeof configuredDir === 'string' && configuredDir.trim().length > 0) {
        return path.resolve(configuredDir.trim());
    }

    throw new Error(
        'audit-discussion-lifecycle: no discussions directory configured (pass --discussions-dir <path> or set ' +
        'issueSync.discussionsDirOverride / NEO_MCP_GITHUB_DISCUSSIONS_DIR or issueSync.contentRootOverride / NEO_MCP_GITHUB_CONTENT_ROOT).'
    );
}

/**
 * How old the synced snapshot may be before its verdicts are labelled stale.
 *
 * The data-sync pipeline runs hourly, so six hours is roughly six consecutive missed runs — past
 * the noise of one transient failure and comfortably short of the multi-day outages that make this
 * guard actively misleading. It is a reporting threshold, never a refusal: the findings are still
 * printed, they are just no longer presented as current.
 * @type {Number}
 */
const DEFAULT_MAX_SNAPSHOT_AGE_HOURS = 6;

const CANDIDATE_ORDER = {
    'graduated-open'      : 0,
    'resolved-only-review': 1,
    'stale-open'          : 2
};

const FAIL_ON_CHOICES = ['none', 'all', 'graduated-open', 'resolved-only-review', 'stale-open'];

/**
 * @summary Reads the writer's YAML without coercing ISO timestamp strings into Dates.
 * @param {String} raw Synced Markdown.
 * @returns {{data: Object, body: String}}
 */
function parseFrontmatter(raw) {
    const header = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);

    if (!header) {
        return {data: {}, body: raw}
    }

    const data = loadYaml(header[1], {schema: JSON_SCHEMA}) ?? {};

    // Only raw fixtures can supply authorTrust. Synced files carry the writer's routing tuple.
    delete data.authorTrust;

    return {data, body: raw.slice(header[0].length)}
}

/**
 * @param {unknown} value
 * @returns {Boolean}
 */
function isTruthyClosed(value) {
    return value === true || String(value).toLowerCase() === 'true'
}

/**
 * @param {unknown} value
 * @returns {String}
 */
function normalizeCategory(value) {
    return String(value || 'General').trim()
}

/**
 * @param {String|Date} updatedAt
 * @param {Date} now
 * @returns {Number|null}
 */
function getAgeDays(updatedAt, now) {
    if (!updatedAt) {
        return null
    }

    const updatedDate = new Date(updatedAt);

    if (Number.isNaN(updatedDate.getTime())) {
        return null
    }

    return Math.floor((now.getTime() - updatedDate.getTime()) / 86400000)
}

/**
 * @summary Validates the whole routing tuple. Only raw inputs with explicit trust can use
 * the source classifier. Comments never supply root evidence.
 * @param {Object} discussion
 * @param {Object} options
 * @param {Date} options.now
 * @param {Number} options.staleDays
 * @param {Map<String, String>|Object|null} [options.trustByLogin=null]
 * @returns {Object|null}
 */
function classifyDiscussion(discussion, {now, staleDays, trustByLogin = null}) {
    if (normalizeCategory(discussion.category) !== 'Ideas' || isTruthyClosed(discussion.closed) ||
        String(discussion.state).toLowerCase() === 'closed') {
        return null
    }

    const
        ageDays  = getAgeDays(discussion.updatedAt || discussion.createdAt, now),
        rootBody = String(discussion.body || '').split(/^## Comments\s*$/m)[0],
        raw      = (trustByLogin || discussion.authorTrust) &&
            !Object.keys(discussion).some(key => key.startsWith('routingDisposition')),
        routing  = raw
            ? classifyDiscussionRoutingDisposition({
                author     : discussion.author,
                authorTrust: discussion.authorTrust,
                body       : rootBody,
                trustByLogin
            })
            : normalizeDiscussionRoutingProjection({
                schemaVersion: discussion.routingDispositionSchemaVersion,
                disposition  : discussion.routingDisposition,
                reasonCode   : discussion.routingDispositionReason,
                evidence     : discussion.routingDispositionEvidence
            });

    const base = {
        number   : discussion.number,
        title    : discussion.title || '(untitled)',
        updatedAt: discussion.updatedAt || discussion.createdAt || '',
        ageDays,
        filePath : discussion.filePath || ''
    };

    if (routing.disposition === 'terminal' && routing.reasonCode === 'graduated-to-ticket') {
        const scopeInfo       = rootBody.trim() ? classifyGraduationScope(rootBody) : null;
        const graduationScope = scopeInfo?.graduationScope || 'whole';

        return {
            ...base,
            kind                  : 'graduated-open',
            graduationScope,
            graduationScopeReasons: scopeInfo?.reasons || [],
            remainingScopeSummary : scopeInfo?.remainingScopeLines || [],
            action                : graduationScope === 'partial'
                ? 'partial graduation cues present; verify remaining tracks on GitHub before any close recommendation'
                : 'check remaining scope on GitHub and close as RESOLVED only if none remains',
            reason                : graduationScope === 'partial'
                ? 'The synced Discussion records a graduation alongside remaining-scope cues and is still open.'
                : 'The synced Discussion records a graduation and is still open.'
        }
    }

    if (routing.disposition === 'terminal' || routing.reasonCode === 'resolved-scope-without-terminal-signal') {
        const hasExplicitTerminalSignal = routing.disposition === 'terminal';

        return {
            ...base,
            kind  : 'resolved-only-review',
            action: hasExplicitTerminalSignal
                ? 'maintainer review, then close RESOLVED if no scope remains'
                : 'maintainer scope review; add an explicit terminal signal only if no scope remains',
            reason: hasExplicitTerminalSignal
                ? `Discussion routing disposition is terminal (${routing.reasonCode}).`
                : 'Discussion contains resolved-scope evidence without an explicit whole-Discussion terminal signal.'
        }
    }

    if (ageDays !== null && ageDays >= staleDays) {
        return {
            ...base,
            kind  : 'stale-open',
            action: 'maintainer stale-archive review',
            reason: routing.disposition === 'active'
                ? `Explicit active source state has no activity for ${ageDays} days (threshold: ${staleDays}); age is diagnostic only.`
                : `No activity for ${ageDays} days (threshold: ${staleDays}).`
        }
    }

    return null
}

/**
 * @param {Object[]} discussions
 * @param {Object} options
 * @param {Date} options.now
 * @param {Number} options.staleDays
 * @param {Map<String, String>|Object|null} [options.trustByLogin=null]
 * @returns {{scanned: Number, candidates: Object[]}}
 */
function auditDiscussions(discussions, {now, staleDays, trustByLogin = null}) {
    const candidates = [];
    let   scanned    = 0;

    for (const discussion of discussions) {
        if (normalizeCategory(discussion.category) === 'Ideas') {
            scanned++;
        }

        const candidate = classifyDiscussion(discussion, {now, staleDays, trustByLogin});

        if (candidate) {
            candidates.push(candidate);
        }
    }

    candidates.sort((a, b) => {
        const byKind = CANDIDATE_ORDER[a.kind] - CANDIDATE_ORDER[b.kind];

        if (byKind !== 0) {
            return byKind
        }

        return Number(a.number || 0) - Number(b.number || 0)
    });

    return {scanned, candidates}
}

/**
 * @param {String} dir
 * @returns {Promise<String[]>}
 */
async function collectDiscussionFiles(dir) {
    let entries;

    try {
        entries = await fs.readdir(dir, {withFileTypes: true});
    } catch (err) {
        if (err.code === 'ENOENT') {
            return []
        }
        throw err
    }

    const files = [];

    for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            files.push(...await collectDiscussionFiles(fullPath));
        } else if (/^discussion-\d+\.md$/.test(entry.name)) {
            files.push(fullPath);
        }
    }

    return files
}

/**
 * @param {String} discussionsDir
 * @returns {Promise<Object[]>}
 */
async function loadDiscussionsFromDir(discussionsDir) {
    const files       = await collectDiscussionFiles(discussionsDir);
    const discussions = [];

    for (const filePath of files) {
        const
            raw          = await fs.readFile(filePath, 'utf8'),
            {data, body} = parseFrontmatter(raw);

        discussions.push({
            ...data,
            body,
            filePath: path.relative(process.cwd(), filePath)
        });
    }

    return discussions
}

/**
 * @param {String} fixturePath
 * @returns {Promise<Object[]>}
 */
async function loadFixture(fixturePath) {
    return JSON.parse(await fs.readFile(fixturePath, 'utf8'))
}

/**
 * @param {Object[]} candidates
 * @returns {Object}
 */
function groupCandidates(candidates) {
    return candidates.reduce((acc, candidate) => {
        acc[candidate.kind] = (acc[candidate.kind] || 0) + 1;
        return acc
    }, {})
}

/**
 * @summary Dates the selected corpus by its last directory commit. File mtimes reflect checkout
 * time. Run Git there without the caller's repository overrides, even when invoked from a hook.
 *
 * @param {Object} options
 * @param {String} options.discussionsDir
 * @param {Function} options.execFileFn Promise-returning `execFile` seam.
 * @param {Date} options.now Reference instant for the snapshot age.
 * @returns {Promise<{ingestedAt: String|null, ageHours: Number|null, source: String, reason: String|null}>}
 */
async function resolveSnapshotFreshness({discussionsDir, execFileFn = execFileAsync, now}) {
    try {
        const {stdout} = await execFileFn('git', ['log', '-1', '--format=%cI', '--', '.'], {
            cwd     : discussionsDir,
            encoding: 'utf8',
            env     : {PATH: process.env.PATH},
            timeout : 5000
        });

        const ingestedAt = String(stdout ?? '').trim();

        if (!ingestedAt) {
            return {
                ageHours  : null,
                ingestedAt: null,
                reason    : 'no commit touches the snapshot directory',
                source    : 'git'
            }
        }

        const ingestedMs = Date.parse(ingestedAt),
              nowMs      = Date.parse(now);

        if (!Number.isFinite(ingestedMs) || !Number.isFinite(nowMs)) {
            return {ageHours: null, ingestedAt, reason: 'unparsable commit timestamp', source: 'git'}
        }

        return {
            ageHours: Math.round((nowMs - ingestedMs) / 36e5 * 10) / 10,
            ingestedAt,
            reason  : null,
            source  : 'git'
        }
    } catch (error) {
        return {
            ageHours  : null,
            ingestedAt: null,
            reason    : `snapshot age could not be determined (${error.message})`,
            source    : 'unavailable'
        }
    }
}

/**
 * @summary Presents freshness before the first finding or returns the complete machine report.
 * @param {{scanned: Number, candidates: Object[], snapshot: Object}} result
 * @param {Object} options
 * @param {Boolean} options.json
 * @param {Number} options.maxSnapshotAgeHours
 * @returns {String}
 */
function formatReport(result, {json = false, maxSnapshotAgeHours = DEFAULT_MAX_SNAPSHOT_AGE_HOURS} = {}) {
    if (json) {
        return JSON.stringify(result, null, 2)
    }

    const grouped  = groupCandidates(result.candidates),
          snapshot = result.snapshot ?? {ageHours: null, ingestedAt: null, reason: 'not measured'},
          lines    = [];

    // An invalid timestamp stays in the diagnostic. Only a measured age can establish freshness.
    if (snapshot.ageHours === null) {
        lines.push(
            `[discussion-lifecycle-audit] SNAPSHOT AGE UNKNOWN — ${snapshot.reason}.` +
            // Printed when present: whoever debugs the git output needs the string that failed to parse.
            (snapshot.ingestedAt === null ? '' : ` Raw commit timestamp: ${snapshot.ingestedAt}.`) +
            ' Findings below may be arbitrarily stale and must be confirmed against GitHub.'
        )
    } else if (snapshot.ageHours > maxSnapshotAgeHours) {
        lines.push(
            `[discussion-lifecycle-audit] STALE SNAPSHOT — last refreshed ${snapshot.ingestedAt}` +
            ` (${snapshot.ageHours}h ago, bound ${maxSnapshotAgeHours}h).` +
            ' Findings below describe that snapshot, NOT current GitHub state; a Discussion closed' +
            ' since then still reports as open. Confirm before acting.'
        )
    } else {
        lines.push(
            `[discussion-lifecycle-audit] snapshot refreshed ${snapshot.ingestedAt}` +
            ` (${snapshot.ageHours}h ago).`
        )
    }

    lines.push(
        `[discussion-lifecycle-audit] scanned ${result.scanned} Ideas discussions.`,
        `[discussion-lifecycle-audit] candidates: ${result.candidates.length}` +
            ` (graduated-open=${grouped['graduated-open'] || 0},` +
            ` resolved-only-review=${grouped['resolved-only-review'] || 0},` +
            ` stale-open=${grouped['stale-open'] || 0})`
    );

    for (const candidate of result.candidates) {
        const age = candidate.ageDays === null ? 'age=unknown' : `age=${candidate.ageDays}d`;

        lines.push(
            `- #${candidate.number} [${candidate.kind}] ${candidate.action}; ${age}; ${candidate.filePath}` +
            ` — ${candidate.title}`
        );
    }

    return `${lines.join('\n')}\n`
}

/**
 * @param {Object[]} candidates
 * @param {String} failOn
 * @returns {Boolean}
 */
function shouldFail(candidates, failOn) {
    if (failOn === 'none') {
        return false
    }

    if (failOn === 'all') {
        return candidates.length > 0
    }

    return candidates.some(candidate => candidate.kind === failOn)
}

/**
 * @param {String} value
 * @returns {Number}
 */
function parsePositiveNumber(value) {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed < 1) {
        throw new InvalidArgumentError('must be a positive number')
    }

    return parsed
}

/**
 * @param {String} value
 * @returns {String}
 */
function parseFailOn(value) {
    if (!FAIL_ON_CHOICES.includes(value)) {
        throw new InvalidArgumentError(`must be one of: ${FAIL_ON_CHOICES.join(', ')}`)
    }

    return value
}

/**
 * @param {String} value
 * @returns {Date}
 */
function parseDateOption(value) {
    const parsed = new Date(value);

    if (Number.isNaN(parsed.getTime())) {
        throw new InvalidArgumentError('must be a valid date')
    }

    return parsed
}

/**
 * @param {Object} [options]
 * @param {Boolean} [options.silent=false]
 * @returns {Command}
 */
function createArgParser({silent = false} = {}) {
    const program = new Command()
        .name('node ai/scripts/diagnostics/audit-discussion-lifecycle.mjs')
        .description('Audit synced Ideation Sandbox Discussions for lifecycle-close compliance.')
        .exitOverride()
        .allowExcessArguments(false)
        .option('--discussions-dir <path>', 'Synced Discussions corpus directory.')
        .option('--fixture <path>', 'JSON fixture file to audit instead of the synced corpus.')
        .option('--stale-days <days>', 'Open-discussion age threshold.', parsePositiveNumber, DEFAULT_STALE_DAYS)
        .option('--max-snapshot-age-hours <hours>', 'Snapshot age past which findings are labelled stale.', parsePositiveNumber, DEFAULT_MAX_SNAPSHOT_AGE_HOURS)
        .option('--fail-on <kind>', `Candidate kind that fails the run: ${FAIL_ON_CHOICES.join(', ')}.`, parseFailOn, 'graduated-open')
        .option('--today <date>', 'Reference date for age calculations.', parseDateOption, new Date())
        .option('--json', 'Emit the audit report as JSON.', false)
        .option('--report-only', 'Report candidates without failing the run.', false)
        .option('--self-test', 'Run deterministic fixture coverage.', false)

    if (silent) {
        program.configureOutput({
            writeErr: () => {},
            writeOut: () => {}
        });
    }

    return program
}

/**
 * @param {String[]} argv
 * @param {Object} [options]
 * @param {Boolean} [options.silent=false]
 * @returns {Object}
 */
function parseArgs(argv, {silent = false} = {}) {
    const program = createArgParser({silent});

    program.parse(argv, {from: 'user'});

    const options = program.opts();

    return {
        discussionsDir     : options.discussionsDir ? path.resolve(options.discussionsDir) : null,
        failOn             : options.reportOnly ? 'none' : options.failOn,
        fixture            : options.fixture ? path.resolve(options.fixture) : null,
        json               : options.json,
        maxSnapshotAgeHours: options.maxSnapshotAgeHours,
        now                : options.today,
        reportOnly         : options.reportOnly,
        selfTest           : options.selfTest,
        staleDays          : options.staleDays
    }
}

/**
 * @returns {void}
 */
function runSelfTest() {
    const trustByLogin = new Map([['neo-gpt-euclid', 'peer-trusted']]);
    const result       = auditDiscussions([
        {
            number   : 1,
            title    : 'graduated',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-06-01T00:00:00Z',
            body     : '[GRADUATED_TO_TICKET: #2]'
        },
        {
            number   : 5,
            title    : 'future criterion',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-06-01T00:00:00Z',
            body     : 'This Discussion graduates when it can emit `[GRADUATED_TO_TICKET]`.'
        },
        {
            number   : 2,
            title    : 'partial',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-06-01T00:00:00Z',
            body     : '[RESOLVED_TO_AC] OQ1\n[OQ_RESOLUTION_PENDING] OQ2'
        },
        {
            number   : 6,
            title    : 'instructional resolved marker',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-06-01T00:00:00Z',
            body     : 'A STEP_BACK sweep is required before any `[RESOLVED_TO_AC]` / graduation.\n\nSeeding only.'
        },
        {
            number   : 7,
            title    : 'resolved only',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-06-01T00:00:00Z',
            body     : 'OQ1 [RESOLVED_TO_AC] resolved.\nAll scope complete.'
        },
        {
            number   : 3,
            title    : 'stale',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-01-01T00:00:00Z',
            body     : 'No markers.'
        },
        {
            number   : 8,
            title    : 'stale but explicitly active',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : false,
            updatedAt: '2026-01-01T00:00:00Z',
            body     : 'OQ2 [OQ_RESOLUTION_PENDING] still open.'
        },
        {
            number   : 4,
            title    : 'closed graduated',
            author   : 'neo-gpt-euclid',
            category : 'Ideas',
            closed   : true,
            updatedAt: '2026-01-01T00:00:00Z',
            body     : '[GRADUATED_TO_TICKET: #5]'
        }
    ], {
        now      : new Date('2026-06-13T00:00:00Z'),
        staleDays: 90,
        trustByLogin
    });

    const kinds = result.candidates.map(candidate => `${candidate.number}:${candidate.kind}`);

    if (result.scanned !== 8 || kinds.join(',') !== '1:graduated-open,7:resolved-only-review,3:stale-open,8:stale-open') {
        throw new Error(`Self-test failed: ${JSON.stringify({scanned: result.scanned, kinds})}`);
    }

    const untrustedFormer = classifyDiscussion({
        number   : 9,
        title    : 'former login without graph trust',
        author   : 'neo-gpt',
        category : 'Ideas',
        closed   : false,
        updatedAt: '2026-06-01T00:00:00Z',
        body     : '[GRADUATED_TO_TICKET: #2]'
    }, {
        now      : new Date('2026-06-13T00:00:00Z'),
        staleDays: 90,
        trustByLogin
    });

    if (untrustedFormer !== null) {
        throw new Error(`Self-test failed: former login should fail closed, got ${JSON.stringify(untrustedFormer)}`);
    }

    const parsed = parseArgs([
        '--json',
        '--report-only',
        '--stale-days',
        '12',
        '--fail-on',
        'all',
        '--today',
        '2026-06-13T00:00:00Z'
    ]);

    if (
        parsed.failOn !== 'none' ||
        parsed.json !== true ||
        parsed.staleDays !== 12 ||
        parsed.now.toISOString() !== '2026-06-13T00:00:00.000Z'
    ) {
        throw new Error(`Argument self-test failed: ${JSON.stringify(parsed)}`);
    }

    for (const badArgs of [
        ['--stale-days'],
        ['--stale-days', '0'],
        ['--fail-on', 'unexpected'],
        ['--today', 'not-a-date'],
        ['--unknown']
    ]) {
        let failed = false;

        try {
            parseArgs(badArgs, {silent: true});
        } catch {
            failed = true;
        }

        if (!failed) {
            throw new Error(`Argument self-test failed to reject: ${badArgs.join(' ')}`);
        }
    }

    console.log('[discussion-lifecycle-audit] self-test PASS');
}

/**
 * @returns {Promise<void>}
 */
async function main() {
    let options;

    try {
        options = parseArgs(process.argv.slice(2));
    } catch (err) {
        if (err.code === 'commander.helpDisplayed') {
            return
        }

        throw err
    }

    if (options.selfTest) {
        runSelfTest();
        return
    }

    const discussionsDir = options.fixture
        ? null
        : resolveDiscussionsDir({discussionsDir: options.discussionsDir});

    const discussions = options.fixture
        ? await loadFixture(options.fixture)
        : await loadDiscussionsFromDir(discussionsDir);

    const result = auditDiscussions(discussions, {
        now      : options.now,
        staleDays: options.staleDays
    });

    // A fixture run has no snapshot to be stale — its input IS the subject under test, so measuring
    // repository history against it would report an age for something that was never ingested.
    result.snapshot = options.fixture
        ? {ageHours: null, ingestedAt: null, reason: 'fixture input — not a synced snapshot', source: 'fixture'}
        : await resolveSnapshotFreshness({
            discussionsDir,
            execFileFn: execFileAsync,
            now       : options.now
        });

    const report = formatReport(result, {
        json               : options.json,
        maxSnapshotAgeHours: options.maxSnapshotAgeHours
    });

    if (shouldFail(result.candidates, options.failOn)) {
        console.error(report);
        console.error(`[discussion-lifecycle-audit] FAIL: ${options.failOn} candidate(s) require lifecycle action.`);
        process.exit(1);
    }

    console.log(report);
}


if (isEntryModule(import.meta.url)) {
    main().catch(err => {
        if (err.code?.startsWith('commander.')) {
            process.exit(1);
        }

        console.error(`[discussion-lifecycle-audit] ERROR: ${err.message}`);
        process.exit(1);
    });
}

export {
    DEFAULT_MAX_SNAPSHOT_AGE_HOURS,
    DEFAULT_STALE_DAYS,
    auditDiscussions,
    classifyDiscussion,
    formatReport,
    loadDiscussionsFromDir,
    loadFixture,
    parseArgs,
    parseFrontmatter,
    resolveDiscussionsDir,
    resolveSnapshotFreshness,
    shouldFail
};
