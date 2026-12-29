import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpAgentTableTest'}
});

import {test, expect}                 from '@playwright/test';
import {execFile}                     from 'node:child_process';
import fs                             from 'node:fs';
import path                           from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify}                    from 'node:util';
import * as yaml                      from 'js-yaml';
import {chromium}                     from 'playwright';
import Neo                            from 'neo.mjs/src/Neo.mjs';
import * as core                      from 'neo.mjs/src/core/_export.mjs';
import Walk                           from '../../../../../../../ai/services/fleet/acp/Walk.mjs';
import {resolvePlatformTargets}       from '../../../../../../../ai/services/fleet/acp/registrySchema.mjs';
import {
    CELL_LABELS,
    ISSUE_LABEL,
    MANUAL_STALE_AFTER_DAYS,
    TABLE_COLUMNS,
    applyIssueTransitions,
    buildAgentIssueMarker,
    classifyManualStep,
    classifyWalkFailure,
    extractAgentIdFromIssue,
    isManualReportOld,
    mergeAgentStatus,
    planIssueTransitions,
    renderAgentTableMarkdown
}                             from '../../../../../../../ai/services/fleet/acp/agentTable.mjs';
import {
    loadRegistryForBatch,
    runWalkBatch
}                             from '../../../../../../../ai/scripts/diagnostics/runAcpWalkBatch.mjs';
import {
    updateAcpAgentTable
}                             from '../../../../../../../ai/scripts/diagnostics/updateAcpAgentTable.mjs';

const
    execFileAsync = promisify(execFile),
    __filename    = fileURLToPath(import.meta.url),
    REPO_ROOT     = path.resolve(path.dirname(__filename), '../../../../../../..'),
    WORKFLOW_YML  = path.join(REPO_ROOT, '.github/workflows/acp-agent-table.yml'),
    SNAPSHOT_JSON = path.join(REPO_ROOT, 'ai/services/fleet/acp/registrySnapshot.json'),
    SEED_README   = path.join(REPO_ROOT, 'learn/agentos/agents/README.md'),
    SEED_STATE    = path.join(REPO_ROOT, 'learn/agentos/agents/state.json'),
    MANUAL_DIR    = path.join(REPO_ROOT, 'learn/agentos/agents/reports/manual'),
    UPDATE_CLI    = path.join(REPO_ROOT, 'ai/scripts/diagnostics/updateAcpAgentTable.mjs'),
    FIXTURE_AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

/**
 * @summary Converts the generated Markdown table in `renderAgentTableMarkdown` into semantic HTML
 * matching GitHub's GFM table rendering (`<table>`, `<thead>`, `<tbody>`, `<strong>`, `<br>`)
 * for headless Chromium layout measurement at 390px viewport width.
 * @param {String} markdown
 * @returns {String}
 */
function renderMarkdownTableToHtml(markdown) {
    const
        tableLines = markdown.split('\n').filter(line => line.startsWith('| ')),
        splitCells = line => {
            const cells   = [];
            let   current = '';

            for (let i = 1; i < line.length - 1; i++) {
                if (line[i] === '\\' && i + 1 < line.length - 1) {
                    current += line[++i];
                    continue
                }

                if (line[i] === '|') {
                    cells.push(current.trim());
                    current = '';
                    continue
                }

                current += line[i]
            }

            cells.push(current.trim());
            return cells
        },
        formatCell = raw => raw.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>'),
        headers    = splitCells(tableLines[0]),
        bodyRows   = tableLines.slice(2).map(splitCells);

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.5;
    color: #1f2328;
  }
  .markdown-body { width: 100%; max-width: 100%; }
  .markdown-body table {
    border-spacing: 0;
    border-collapse: collapse;
    display: block;
    width: max-content;
    max-width: 100%;
    overflow: auto;
  }
  .markdown-body th, .markdown-body td {
    padding: 6px 13px;
    border: 1px solid #d1d9e0;
    vertical-align: top;
    text-align: left;
  }
  .markdown-body th { font-weight: 600; background: #f6f8fa; }
</style>
</head>
<body>
<article class="markdown-body">
  <table>
    <thead><tr>${headers.map(h => `<th>${formatCell(h)}</th>`).join('')}</tr></thead>
    <tbody>
      ${bodyRows.map(cells => `<tr>${cells.map(c => `<td>${formatCell(c)}</td>`).join('')}</tr>`).join('\n')}
    </tbody>
  </table>
</article>
</body>
</html>`
}

/**
 * @summary Builds a synthetic Walk report for offline classification and merge tests.
 * @param {Object} options
 * @returns {Object}
 */
function makeWalkReport({
    id          = 'sample-agent',
    name        = 'Sample Agent',
    version     = '1.0.0',
    date        = '2026-12-29',
    install     = {result: 'passed', note: 'sample-pkg', seconds: 0.4},
    hello       = {result: 'passed', note: 'Sample Agent 1.0.0', seconds: 0.3},
    servers     = {result: 'skipped', note: '', seconds: 0},
    permission  = {result: 'skipped', note: '', seconds: 0},
    restart     = {result: 'skipped', note: '', seconds: 0},
    wake        = {result: 'skipped', note: '', seconds: 0}
} = {}) {
    return {
        agent: {id, name, version},
        date,
        steps: [
            {name: 'install',    ...install},
            {name: 'hello',      ...hello},
            {name: 'login',      note: '', result: 'skipped', seconds: 0},
            {name: 'servers',    ...servers},
            {name: 'permission', ...permission},
            {name: 'cancel',     note: '', result: 'skipped', seconds: 0},
            {name: 'restart',    ...restart},
            {name: 'wake',       ...wake}
        ],
        walk : 1
    }
}

test.describe('ACP Agent Compatibility Table (#2858)', () => {
    test('AC-1: workflow isolates foreign agents in Job 1 and runs zero foreign code in Job 2', () => {
        const
            raw      = fs.readFileSync(WORKFLOW_YML, 'utf8'),
            workflow = yaml.load(raw),
            walkJob  = workflow.jobs.walk,
            pubJob   = workflow.jobs.publish;

        expect(workflow.on.schedule).toBeTruthy();
        expect(workflow.on.workflow_dispatch).toBeTruthy();
        expect(workflow.on.pull_request?.branches).toContain('dev');
        expect(workflow.permissions).toEqual({});

        // Job 1 (`walk`): container isolation, zero permissions, zero secrets, <= 20 min, persist-credentials: false
        expect(walkJob.permissions).toEqual({});
        expect(walkJob['timeout-minutes']).toBeLessThanOrEqual(20);
        expect(walkJob.container?.image).toMatch(/^node:24/);

        const checkoutStep = walkJob.steps.find(step => String(step.uses || '').startsWith('actions/checkout@'));

        expect(checkoutStep?.with?.['persist-credentials']).toBe(false);
        expect(JSON.stringify(walkJob)).not.toContain('secrets.');
        expect(JSON.stringify(walkJob)).toContain('--concurrency 10');

        // Job 2 (`publish`): depends on walk, runs zero foreign agent invocations, never pushes to main/dev directly
        expect(pubJob.needs).toContain('walk');
        expect(pubJob.permissions).toMatchObject({
            contents       : 'write',
            issues         : 'write',
            'pull-requests': 'write'
        });

        const publishRunText = pubJob.steps.map(step => step.run || '').join('\n');

        expect(publishRunText).not.toContain('acpWalk.mjs');
        expect(publishRunText).not.toContain('runAcpWalkBatch.mjs');
        expect(publishRunText).not.toMatch(/\bnpx\b/);
        expect(publishRunText).toContain('updateAcpAgentTable.mjs');
        expect(publishRunText).toContain('--base dev');
        expect(publishRunText).not.toMatch(/git push[^\n]*\b(main|dev)\b/)
    });

    test('AC-2: classifyWalkFailure distinguishes pass, missing/archive, broken archive, timeout, stdout noise, and missing report', () => {
        expect(classifyWalkFailure(makeWalkReport())).toMatchObject({
            label : CELL_LABELS.passed,
            status: 'green'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello  : {note: '', result: 'blocked', seconds: 0},
            install: {note: '1.0.0 comes as an archive or for uvx: install it and name it with --command', result: 'missing', seconds: 0.1}
        }))).toMatchObject({
            label : CELL_LABELS.archive,
            status: 'missing'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello  : {note: '', result: 'blocked', seconds: 0},
            install: {note: 'sha256 checksum mismatch for tarball', result: 'failed', seconds: 0.2}
        }))).toMatchObject({
            label : CELL_LABELS.brokenArchive,
            status: 'red'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello  : {note: '', result: 'blocked', seconds: 0},
            install: {note: 'HTTP 404 download failed while fetching archive', result: 'failed', seconds: 0.2}
        }))).toMatchObject({
            label : CELL_LABELS.brokenArchive,
            status: 'red'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello: {note: 'initialize: The operation was aborted due to timeout', result: 'failed', seconds: 60}
        }))).toMatchObject({
            label : CELL_LABELS.noAnswer,
            status: 'red'
        });

        expect(classifyWalkFailure(null, {
            exitCode     : null,
            reportMissing: true,
            runnerError  : 'walk timed out after 90 s',
            timedOut     : true
        })).toMatchObject({
            label : CELL_LABELS.noAnswer,
            status: 'red'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello: {note: 'initialize: the agent closed its output (non-JSON stdout before first ACP message: 1 line)', result: 'failed', seconds: 0.2}
        }))).toMatchObject({
            label : CELL_LABELS.stdoutNoise,
            status: 'red'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello: {note: 'Sample Agent 1.0.0 (non-JSON stdout noise: 1 line)', result: 'passed', seconds: 0.3}
        }))).toMatchObject({
            label : CELL_LABELS.passedWithNoise,
            status: 'warn'
        });

        expect(classifyWalkFailure(makeWalkReport({
            hello: {note: 'framing parse error: Unexpected token W in JSON', result: 'failed', seconds: 0.1}
        }))).toMatchObject({
            label : CELL_LABELS.stdoutNoise,
            status: 'red'
        });

        expect(classifyWalkFailure(null, {
            exitCode     : 2,
            reportMissing: true
        })).toMatchObject({
            label : CELL_LABELS.runnerFailed,
            status: 'red'
        });

        // Missing manual step literally says "not tried"
        expect(classifyManualStep(null)).toBe('not tried');
        expect(classifyManualStep({result: 'skipped'})).toBe('not tried');
        expect(classifyManualStep({result: 'blocked'})).toBe('not tried')
    });

    test('AC-2 (live offline batch): runWalkBatch captures pass, timeout, stdout noise, and hard-timeout kills', async ({}, testInfo) => {
        const
            outDir       = testInfo.outputPath('batch'),
            registryFile = testInfo.outputPath('registry.json'),
            summaryFile  = testInfo.outputPath('summary.json'),
            agents       = [
                {distribution: {npx: {package: 'fixture-pass'}},  id: 'fixture-pass',  name: 'Alpha Pass',  version: '1.0.0'},
                {distribution: {npx: {package: 'fixture-hang'}},  id: 'fixture-hang',  name: 'Beta Hang',   version: '1.0.0'},
                {distribution: {npx: {package: 'fixture-noise'}}, id: 'fixture-noise', name: 'Gamma Noise', version: '1.0.0'},
                {distribution: {npx: {package: 'fixture-kill'}},  id: 'fixture-kill',  name: 'Delta Kill',  version: '1.0.0'}
            ];

        fs.mkdirSync(path.dirname(registryFile), {recursive: true});
        fs.writeFileSync(registryFile, JSON.stringify({agents, version: '1.0.0'}, null, 2));

        const {results} = await runWalkBatch({
            agents         : agents.slice(0, 3),
            concurrency    : 3,
            fixtureCommands: {
                'fixture-hang' : `${process.execPath} -e setTimeout(()=>{},60000)`,
                'fixture-noise': `${process.execPath} -e console.log("banner")`,
                'fixture-pass' : `${process.execPath} ${FIXTURE_AGENT}`
            },
            outDir,
            startTimeoutMs: 800,
            timeoutMs     : 15000
        });

        expect(results).toHaveLength(3);

        // Also verify a hard wall-clock runner kill when the child exceeds agent-timeout before writing a report
        const killDir = testInfo.outputPath('batch-kill');
        const killRun = await runWalkBatch({
            agents         : [agents[3]],
            concurrency    : 1,
            fixtureCommands: {
                'fixture-kill': `${process.execPath} -e setTimeout(()=>{},60000)`
            },
            outDir        : killDir,
            startTimeoutMs: 30000,
            timeoutMs     : 1200
        });

        expect(killRun.results[0].timedOut).toBe(true);
        expect(killRun.results[0].reportPresent).toBe(false);

        const summary = await updateAcpAgentTable({
            autoDir   : outDir,
            dryRun    : true,
            manualDir : testInfo.outputPath('no-manual'),
            registryFile,
            stateFile : testInfo.outputPath('no-state.json'),
            summaryOut: summaryFile
        });

        const startsById = Object.fromEntries(summary.rows.map(row => [row.id, row.starts]));

        expect(startsById['fixture-pass']).toBe('passed');
        expect(startsById['fixture-hang']).toBe('no answer');
        expect(startsById['fixture-noise']).toBe('failed (stdout noise)');
        expect(startsById['fixture-kill']).toBe('not tried');

        const killSummary = await updateAcpAgentTable({
            autoDir  : killDir,
            dryRun   : true,
            manualDir: testInfo.outputPath('no-manual'),
            registryFile,
            stateFile: testInfo.outputPath('no-state.json')
        });

        const killStarts = Object.fromEntries(killSummary.rows.map(row => [row.id, row.starts]));

        expect(killStarts['fixture-kill']).toBe('no answer')
    });

    test('AC-2 (real Walk binary archive install): corrupt tar.gz and checksum mismatch both classify as broken archive', async ({}, testInfo) => {
        const
            {targets}    = resolvePlatformTargets(),
            targetKey    = targets[0],
            registryFile = testInfo.outputPath('binary-registry.json'),
            wrongSha     = 'a'.repeat(64),
            agents       = [
                {
                    distribution: {
                        binary: {
                            [targetKey]: {
                                archive: 'https://example.invalid/corrupt.tar.gz',
                                cmd    : './agent'
                            }
                        }
                    },
                    id     : 'corrupt-archive',
                    name   : 'Corrupt Archive',
                    version: '1.0.0'
                },
                {
                    distribution: {
                        binary: {
                            [targetKey]: {
                                archive: 'https://example.invalid/bad-sha.tar.gz',
                                cmd    : './agent',
                                sha256 : wrongSha
                            }
                        }
                    },
                    id     : 'bad-sha-archive',
                    name   : 'Bad Sha Archive',
                    version: '1.0.0'
                }
            ];

        fs.mkdirSync(path.dirname(registryFile), {recursive: true});
        fs.writeFileSync(registryFile, JSON.stringify({agents, version: '1.0.0'}, null, 2));

        const corruptWalk = Neo.create(Walk, {
            agentId      : 'corrupt-archive',
            fetchImpl    : async () => new Response(Buffer.from('not-a-valid-gzip-archive'), {status: 200}),
            freshHome    : true,
            only         : ['install', 'hello'],
            registryFile,
            turnTimeoutMs: 5000
        });

        const badShaWalk = Neo.create(Walk, {
            agentId      : 'bad-sha-archive',
            fetchImpl    : async () => new Response(Buffer.from('payload-with-wrong-hash'), {status: 200}),
            freshHome    : true,
            only         : ['install', 'hello'],
            registryFile,
            turnTimeoutMs: 5000
        });

        try {
            const [corruptReport, badShaReport] = await Promise.all([corruptWalk.run(), badShaWalk.run()]);

            expect(classifyWalkFailure(corruptReport)).toMatchObject({
                label : CELL_LABELS.brokenArchive,
                status: 'red'
            });
            expect(classifyWalkFailure(badShaReport)).toMatchObject({
                label : CELL_LABELS.brokenArchive,
                status: 'red'
            })
        } finally {
            corruptWalk.isDestroyed || corruptWalk.destroy();
            badShaWalk.isDestroyed  || badShaWalk.destroy()
        }
    });

    test('AC-3: re-running with newer automated walk dates and timings produces changed=false and zero file writes', async ({}, testInfo) => {
        const
            registryFile = testInfo.outputPath('registry.json'),
            autoDir1     = testInfo.outputPath('auto-day1'),
            autoDir2     = testInfo.outputPath('auto-day2'),
            manualDir    = testInfo.outputPath('manual'),
            stateFile    = testInfo.outputPath('state.json'),
            readmeFile   = testInfo.outputPath('README.md'),
            agents       = [
                {distribution: {npx: {package: 'a'}}, id: 'agent-a', name: 'Agent A', version: '1.2.3'}
            ];

        fs.mkdirSync(autoDir1, {recursive: true});
        fs.mkdirSync(autoDir2, {recursive: true});
        fs.mkdirSync(manualDir, {recursive: true});
        fs.writeFileSync(registryFile, JSON.stringify({agents, version: '1.0.0'}));

        fs.writeFileSync(
            path.join(autoDir1, 'agent-a.json'),
            JSON.stringify(makeWalkReport({
                date   : '2026-12-28',
                hello  : {note: 'Agent A 1.2.3', result: 'passed', seconds: 0.4},
                id     : 'agent-a',
                install: {note: 'a', result: 'passed', seconds: 1.1},
                name   : 'Agent A',
                version: '1.2.3'
            }))
        );

        const first = await updateAcpAgentTable({
            autoDir: autoDir1,
            manualDir,
            now    : '2026-12-28',
            readmeFile,
            registryFile,
            stateFile
        });

        expect(first.changed).toBe(true);
        expect(first.wroteFiles).toBe(true);

        const
            readmeBefore = fs.readFileSync(readmeFile, 'utf8'),
            stateBefore  = fs.readFileSync(stateFile, 'utf8'),
            mtimeBefore  = fs.statSync(readmeFile).mtimeMs;

        // Next day: different date and different elapsed seconds, identical semantic result
        fs.writeFileSync(
            path.join(autoDir2, 'agent-a.json'),
            JSON.stringify(makeWalkReport({
                date   : '2026-12-29',
                hello  : {note: 'Agent A 1.2.3', result: 'passed', seconds: 8.7},
                id     : 'agent-a',
                install: {note: 'a', result: 'passed', seconds: 14.2},
                name   : 'Agent A',
                version: '1.2.3'
            }))
        );

        const second = await updateAcpAgentTable({
            autoDir: autoDir2,
            manualDir,
            now    : '2026-12-29',
            readmeFile,
            registryFile,
            stateFile
        });

        expect(second.changed).toBe(false);
        expect(second.wroteFiles).toBe(false);
        expect(second.semanticDigest).toBe(first.semanticDigest);
        expect(fs.readFileSync(readmeFile, 'utf8')).toBe(readmeBefore);
        expect(fs.readFileSync(stateFile, 'utf8')).toBe(stateBefore);
        expect(fs.statSync(readmeFile).mtimeMs).toBe(mtimeBefore)
    });

    test('AC-4: manual report staleness boundary marks 91 days (old) and keeps 89 and 90 days current', () => {
        expect(MANUAL_STALE_AFTER_DAYS).toBe(90);
        expect(isManualReportOld('2026-01-11', '2026-04-10')).toBe(false); // 89 days
        expect(isManualReportOld('2026-01-10', '2026-04-10')).toBe(false); // 90 days
        expect(isManualReportOld('2026-01-09', '2026-04-10')).toBe(true);  // 91 days

        const merged = mergeAgentStatus({
            manualReports: {
                'fresh-agent': {
                    ...makeWalkReport({
                        date      : '2026-01-11',
                        id        : 'fresh-agent',
                        permission: {note: 'asked 2 times', result: 'passed', seconds: 1},
                        restart   : {note: 'with session/resume', result: 'passed', seconds: 1},
                        servers   : {note: 'over HTTP', result: 'passed', seconds: 1},
                        wake      : {note: 'after 10 min', result: 'passed', seconds: 1}
                    }),
                    triedBy: '@alice'
                },
                'stale-agent': {
                    ...makeWalkReport({
                        date   : '2026-01-09',
                        id     : 'stale-agent',
                        servers: {note: 'over HTTP', result: 'passed', seconds: 1}
                    }),
                    triedBy: '@bob'
                }
            },
            now           : '2026-04-10',
            registryAgents: [
                {id: 'fresh-agent', name: 'Fresh Agent', version: '1.0.0'},
                {id: 'stale-agent', name: 'Stale Agent', version: '1.0.0'}
            ]
        });

        const byId = Object.fromEntries(merged.rows.map(row => [row.id, row]));

        expect(byId['fresh-agent'].isOld).toBe(false);
        expect(byId['fresh-agent'].date).toBe('2026-01-11');
        expect(byId['fresh-agent'].triedBy).toBe('@alice');
        expect(byId['fresh-agent'].servers).toBe('passed');

        expect(byId['stale-agent'].isOld).toBe(true);
        expect(byId['stale-agent'].date).toBe('2026-01-09 (old)');
        expect(byId['stale-agent'].permission).toBe('not tried')
    });

    test('AC-5: agents removed from an authoritative registry leave the table and are noted in removedAgents and commitMessage', () => {
        const day1 = mergeAgentStatus({
            registryAgents: [
                {id: 'keep-me', name: 'Keep Me', version: '1.0.0'},
                {id: 'drop-me', name: 'Drop Me', version: '2.0.0'}
            ]
        });

        const day2 = mergeAgentStatus({
            previousSnapshot: day1.nextSnapshot,
            registryAgents  : [
                {id: 'keep-me', name: 'Keep Me', version: '1.0.0'}
            ],
            registryAuthoritative: true
        });

        expect(day2.changed).toBe(true);
        expect(day2.rows.map(row => row.id)).toEqual(['keep-me']);
        expect(day2.removedAgents).toEqual([{id: 'drop-me', name: 'Drop Me'}]);
        expect(day2.removedCommitNote).toBe('Removed from registry: Drop Me');
        expect(day2.commitMessage).toContain('Removed from registry: Drop Me');

        const markdown = renderAgentTableMarkdown({rows: day2.rows});

        expect(markdown).toContain('| **Keep Me**<br>1.0.0 |');
        expect(markdown).not.toContain('Drop Me')
    });

    test('AC-6: table is sorted alphabetically by name, renders "not tried", escapes special chars, and matches committed seed', async () => {
        const merged = mergeAgentStatus({
            registryAgents: [
                {id: 'zeta',      name: 'Zeta',            version: '1.0.0'},
                {id: 'beta-b',    name: 'Beta',            version: '1.0.0'},
                {id: 'alpha',     name: 'alpha',           version: '1.0.0'},
                {id: 'beta-a',    name: 'beta',            version: '1.0.0'},
                {id: 'pipe-name', name: 'Pipe | AI',       version: '1.0.0'},
                {id: 'slash-pipe', name: 'Slash \\ | <AI>', version: '1.0.0'}
            ]
        });

        expect(merged.rows.map(row => row.id)).toEqual(['alpha', 'beta-a', 'beta-b', 'pipe-name', 'slash-pipe', 'zeta']);

        const markdown = renderAgentTableMarkdown({rows: merged.rows});

        expect(markdown).toContain(`| ${TABLE_COLUMNS.join(' | ')} |`);
        expect(markdown).toContain('no rankings, scores, or quality judgments');
        expect(markdown).toContain('| **Pipe \\| AI**<br>1.0.0 | **Starts:** not tried<br>**Servers:** not tried · **Permission:** not tried · **Restart:** not tried · **Wake:** not tried<br>**Tried by:** — · **Date:** — |');
        expect(markdown).toContain('| **Slash \\\\ \\| &lt;AI&gt;**<br>1.0.0 | **Starts:** not tried<br>**Servers:** not tried · **Permission:** not tried · **Restart:** not tried · **Wake:** not tried<br>**Tried by:** — · **Date:** — |');

        // Every table row has exact 2-column mobile-safe structure
        const tableLines = markdown.split('\n').filter(line => line.startsWith('| '));

        expect(tableLines.length).toBe(merged.rows.length + 2);
        for (const label of Object.values(CELL_LABELS)) {
            expect(label.length).toBeLessThanOrEqual(22)
        }

        // Committed seed files match registrySnapshot.json with zero drift (changed === false)
        expect(fs.existsSync(SEED_README)).toBe(true);
        expect(fs.existsSync(SEED_STATE)).toBe(true);

        const seedCheck = await updateAcpAgentTable({
            dryRun      : true,
            manualDir   : MANUAL_DIR,
            readmeFile  : SEED_README,
            registryFile: SNAPSHOT_JSON,
            stateFile   : SEED_STATE
        });

        expect(seedCheck.changed).toBe(false);
        expect(seedCheck.rowCount).toBe(JSON.parse(fs.readFileSync(SNAPSHOT_JSON, 'utf8')).agents.length)
    });

    test('Fix #3: green->red opens one issue, repeat red comments without duplicating, and red->green closes it', async () => {
        const agents = [{id: 'opencode', name: 'OpenCode', version: '1.18.5'}];

        // Day 1: green
        const day1 = mergeAgentStatus({
            autoReports   : {opencode: makeWalkReport({id: 'opencode', name: 'OpenCode', version: '1.18.5'})},
            registryAgents: agents
        });

        expect(day1.regressions).toEqual([]);
        expect(day1.recoveries).toEqual([]);

        // Day 2: green -> red (opens 1 issue)
        const day2 = mergeAgentStatus({
            autoReports     : {
                opencode: makeWalkReport({
                    hello  : {note: 'initialize: The operation was aborted due to timeout', result: 'failed', seconds: 60},
                    id     : 'opencode',
                    name   : 'OpenCode',
                    version: '1.18.5'
                })
            },
            previousSnapshot: day1.nextSnapshot,
            registryAgents  : agents
        });

        expect(day2.regressions).toHaveLength(1);

        const actionsDay2 = planIssueTransitions({
            openIssues : [],
            recoveries : day2.recoveries,
            regressions: day2.regressions,
            rows       : day2.rows,
            runUrl     : 'https://github.com/neomjs/neo-agent-brain/actions/runs/100'
        });

        expect(actionsDay2).toHaveLength(1);
        expect(actionsDay2[0]).toMatchObject({
            action : 'open',
            agentId: 'opencode',
            labels : [ISSUE_LABEL]
        });
        expect(extractAgentIdFromIssue(actionsDay2[0].body)).toBe('opencode');

        // Day 3a: unchanged repeat red with existing open issue -> NO duplicate comment (anti-spam)
        const day3 = mergeAgentStatus({
            autoReports     : {
                opencode: makeWalkReport({
                    hello  : {note: 'initialize: The operation was aborted due to timeout', result: 'failed', seconds: 60},
                    id     : 'opencode',
                    name   : 'OpenCode',
                    version: '1.18.5'
                })
            },
            previousSnapshot: day2.nextSnapshot,
            registryAgents  : agents
        });

        expect(day3.regressions).toEqual([]);
        expect(day3.changedFailures).toEqual([]);

        const existingOpenIssue = {
            body  : `${buildAgentIssueMarker('opencode')}\nOpened earlier.`,
            number: 42,
            title : 'ACP agent check failed: OpenCode (opencode)'
        };

        const actionsDay3Unchanged = planIssueTransitions({
            changedFailures: day3.changedFailures,
            openIssues     : [existingOpenIssue],
            recoveries     : day3.recoveries,
            regressions    : day3.regressions,
            rows           : day3.rows
        });

        expect(actionsDay3Unchanged).toEqual([]);

        // Day 3b: failure mode or version changes on still-red open issue -> comments ONCE, never opens duplicate
        const day3Changed = mergeAgentStatus({
            autoReports     : {
                opencode: makeWalkReport({
                    hello  : {note: 'non-JSON stdout before first ACP message: 1 line', result: 'failed', seconds: 0.2},
                    id     : 'opencode',
                    name   : 'OpenCode',
                    version: '1.18.6'
                })
            },
            previousSnapshot: day3.nextSnapshot,
            registryAgents  : [{id: 'opencode', name: 'OpenCode', version: '1.18.6'}]
        });

        expect(day3Changed.changedFailures).toHaveLength(1);

        const actionsDay3 = planIssueTransitions({
            changedFailures: day3Changed.changedFailures,
            openIssues     : [existingOpenIssue],
            recoveries     : day3Changed.recoveries,
            regressions    : day3Changed.regressions,
            rows           : day3Changed.rows
        });

        expect(actionsDay3).toHaveLength(1);
        expect(actionsDay3[0]).toMatchObject({
            action     : 'comment',
            agentId    : 'opencode',
            issueNumber: 42
        });

        // Day 4: red -> green -> closes the existing open issue
        const day4 = mergeAgentStatus({
            autoReports     : {opencode: makeWalkReport({id: 'opencode', name: 'OpenCode', version: '1.18.6'})},
            previousSnapshot: day3Changed.nextSnapshot,
            registryAgents  : [{id: 'opencode', name: 'OpenCode', version: '1.18.6'}]
        });

        expect(day4.recoveries).toHaveLength(1);

        const actionsDay4 = planIssueTransitions({
            changedFailures: day4.changedFailures,
            openIssues     : [existingOpenIssue],
            recoveries     : day4.recoveries,
            regressions    : day4.regressions,
            rows           : day4.rows
        });

        expect(actionsDay4).toHaveLength(1);
        expect(actionsDay4[0]).toMatchObject({
            action     : 'close',
            agentId    : 'opencode',
            issueNumber: 42
        });

        // Verify applyIssueTransitions executes open, comment, and close via injected client
        const calls      = [];
        const fakeClient = {
            async closeIssue(payload)    { calls.push(['close', payload]); return {closed: true} },
            async createComment(payload) { calls.push(['comment', payload]); return {id: 2} },
            async createIssue(payload)   { calls.push(['open', payload]); return {number: 42} }
        };

        await applyIssueTransitions([...actionsDay2, ...actionsDay3, ...actionsDay4], fakeClient);
        expect(calls.map(([kind]) => kind)).toEqual(['open', 'comment', 'close'])
    });

    test('RA-1: all workflow run blocks pass POSIX sh/dash syntax and nightly walk builds args cleanly for empty and non-empty selection', async ({}, testInfo) => {
        const
            raw      = fs.readFileSync(WORKFLOW_YML, 'utf8'),
            workflow = yaml.load(raw),
            hasDash  = fs.existsSync('/bin/dash'),
            runSteps = [];

        for (const [jobName, job] of Object.entries(workflow.jobs)) {
            for (const step of job.steps ?? []) {
                if (typeof step.run === 'string') {
                    runSteps.push({jobName, name: step.name ?? '(unnamed)', run: step.run})
                }
            }
        }

        expect(runSteps.length).toBeGreaterThan(0);

        for (const [index, step] of runSteps.entries()) {
            // Substitute GitHub Actions expressions with safe shell literals before syntax check
            const sanitized = step.run.replace(/\$\{\{[^}]*\}\}/g, 'github_expr');

            // Reject bash-only array syntax explicitly
            expect(sanitized, `${step.jobName} / ${step.name}`).not.toMatch(/\b[A-Z_][A-Z0-9_]*=\(/);
            expect(sanitized, `${step.jobName} / ${step.name}`).not.toContain('[@]');

            const scriptFile = testInfo.outputPath(`workflow-step-${index}.sh`);
            fs.mkdirSync(path.dirname(scriptFile), {recursive: true});
            fs.writeFileSync(scriptFile, sanitized);

            await expect(execFileAsync('/bin/sh', ['-n', scriptFile]), `sh -n: ${step.jobName} / ${step.name}`).resolves.toBeDefined();

            if (hasDash) {
                await expect(execFileAsync('/bin/dash', ['-n', scriptFile]), `dash -n: ${step.jobName} / ${step.name}`).resolves.toBeDefined()
            }
        }

        // Execute the exact literal nightly walk `run:` block under dash (or sh) with a shimmed `node`
        const nightlyWalkStep = workflow.jobs.walk.steps.find(step => step.name === 'Run nightly ACP registry walk batch');
        expect(nightlyWalkStep?.run).toBeTruthy();

        const
            shellBin   = hasDash ? '/bin/dash' : '/bin/sh',
            shimDir    = testInfo.outputPath('ra1-bin'),
            runCwd     = testInfo.outputPath('ra1-cwd'),
            argvOut    = testInfo.outputPath('ra1-argv.json'),
            scriptPath = testInfo.outputPath('ra1-nightly-walk.sh');

        fs.mkdirSync(shimDir, {recursive: true});
        fs.mkdirSync(runCwd, {recursive: true});
        fs.writeFileSync(scriptPath, nightlyWalkStep.run);

        const nodeShim = path.join(shimDir, 'node');
        fs.writeFileSync(
            nodeShim,
            `#!${process.execPath}\n` +
            `import fs from 'node:fs';\n` +
            `fs.writeFileSync(process.env.CAPTURE_ARGV_FILE, JSON.stringify(process.argv.slice(2)));\n`,
            {mode: 0o755}
        );

        const baseEnv = {
            CAPTURE_ARGV_FILE: argvOut,
            PATH             : `${shimDir}:${process.env.PATH}`
        };

        // Empty selection -> zero `--agents` flag
        await execFileAsync(shellBin, ['-e', scriptPath], {
            cwd: runCwd,
            env: {...baseEnv, INPUT_AGENTS: ''}
        });

        const emptyArgv = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
        expect(emptyArgv).toEqual([
            './ai/scripts/diagnostics/runAcpWalkBatch.mjs',
            '--fetch-registry', 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
            '--resolved-registry-out', 'acp-walk-out/registry.json',
            '--out-dir', 'acp-walk-out/reports',
            '--concurrency', '10',
            '--agent-timeout', '90'
        ]);

        // Non-empty selection -> exact `--agents <value>` pair preserved intact
        await execFileAsync(shellBin, ['-e', scriptPath], {
            cwd: runCwd,
            env: {...baseEnv, INPUT_AGENTS: 'claude-acp,opencode'}
        });

        const selectedArgv = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
        expect(selectedArgv).toEqual([
            './ai/scripts/diagnostics/runAcpWalkBatch.mjs',
            '--fetch-registry', 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json',
            '--resolved-registry-out', 'acp-walk-out/registry.json',
            '--out-dir', 'acp-walk-out/reports',
            '--concurrency', '10',
            '--agent-timeout', '90',
            '--agents', 'claude-acp,opencode'
        ])
    });

    test('RA-2: pending automation branch fetches real remote SHA, suppresses duplicate night commits/comments, and updates cleanly with --force-with-lease', async ({}, testInfo) => {
        const
            workflow    = yaml.load(fs.readFileSync(WORKFLOW_YML, 'utf8')),
            prStep      = workflow.jobs.publish.steps.find(step => step.name === 'Open or update pull request when semantic table state changed'),
            shellBin    = fs.existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh',
            bareRepo    = testInfo.outputPath('origin.git'),
            seedClone   = testInfo.outputPath('seed-clone'),
            ghShimDir   = testInfo.outputPath('ra2-gh-bin'),
            ghLogFile   = testInfo.outputPath('gh-calls.jsonl'),
            ghStateFile = testInfo.outputPath('gh-pr-open.txt'),
            prScript    = testInfo.outputPath('ra2-publish-pr.sh'),
            agents      = [{distribution: {npx: {package: 'opencode'}}, id: 'opencode', name: 'OpenCode', version: '1.0.0'}],
            branch      = 'automation/acp-agent-table',
            gitEnv      = {
                ...process.env,
                GIT_AUTHOR_EMAIL   : 'test@example.com',
                GIT_AUTHOR_NAME    : 'Test',
                GIT_COMMITTER_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME : 'Test'
            };

        expect(prStep?.run).toBeTruthy();
        fs.mkdirSync(ghShimDir, {recursive: true});
        fs.writeFileSync(prScript, prStep.run);

        // Shim `gh` so the literal publish PR shell step runs offline and logs create/edit actions
        fs.writeFileSync(
            path.join(ghShimDir, 'gh'),
            `#!${process.execPath}\n` +
            `import fs from 'node:fs';\n` +
            `const args = process.argv.slice(2);\n` +
            `const log = process.env.GH_LOG_FILE;\n` +
            `const state = process.env.GH_STATE_FILE;\n` +
            `if (args[0] === 'pr' && args[1] === 'list') {\n` +
            `  const open = fs.existsSync(state) ? fs.readFileSync(state, 'utf8').trim() : '';\n` +
            `  if (open) process.stdout.write(open + '\\n');\n` +
            `  process.exit(0);\n` +
            `}\n` +
            `if (args[0] === 'pr' && args[1] === 'create') {\n` +
            `  fs.writeFileSync(state, '101');\n` +
            `  fs.appendFileSync(log, JSON.stringify({action: 'create', args}) + '\\n');\n` +
            `  process.exit(0);\n` +
            `}\n` +
            `if (args[0] === 'pr' && args[1] === 'edit') {\n` +
            `  fs.appendFileSync(log, JSON.stringify({action: 'edit', args}) + '\\n');\n` +
            `  process.exit(0);\n` +
            `}\n` +
            `if (args[0] === 'pr' && args[1] === 'close') {\n` +
            `  if (fs.existsSync(state)) fs.unlinkSync(state);\n` +
            `  fs.appendFileSync(log, JSON.stringify({action: 'close', args}) + '\\n');\n` +
            `  process.exit(0);\n` +
            `}\n` +
            `process.exit(1);\n`,
            {mode: 0o755}
        );

        // 1. Seed a bare remote repo with a `dev` branch where opencode is green
        await execFileAsync('git', ['init', '--bare', '--initial-branch=dev', bareRepo], {env: gitEnv});
        await execFileAsync('git', ['clone', bareRepo, seedClone], {env: gitEnv});
        await execFileAsync('git', ['checkout', '-B', 'dev'], {cwd: seedClone, env: gitEnv});

        const seedRegistry = testInfo.outputPath('seed-registry.json');
        const seedAuto     = testInfo.outputPath('seed-auto');
        fs.mkdirSync(seedAuto, {recursive: true});
        fs.writeFileSync(seedRegistry, JSON.stringify({agents, registryAuthoritative: true, version: '1.0.0'}));
        fs.writeFileSync(path.join(seedAuto, 'opencode.json'), JSON.stringify(makeWalkReport({id: 'opencode', name: 'OpenCode', version: '1.0.0'})));

        await updateAcpAgentTable({
            autoDir     : seedAuto,
            manualDir   : testInfo.outputPath('ra2-no-manual'),
            readmeFile  : path.join(seedClone, 'learn/agentos/agents/README.md'),
            registryFile: seedRegistry,
            stateFile   : path.join(seedClone, 'learn/agentos/agents/state.json')
        });

        await execFileAsync('git', ['add', 'learn/agentos/agents/README.md', 'learn/agentos/agents/state.json'], {cwd: seedClone, env: gitEnv});
        await execFileAsync('git', ['commit', '-m', 'chore: seed green table'], {cwd: seedClone, env: gitEnv});
        await execFileAsync('git', ['push', '-u', 'origin', 'dev'], {cwd: seedClone, env: gitEnv});

        // Shared in-memory GitHub issue tracker across simulated nights
        const
            openIssues  = [],
            issueEvents = [],
            issueClient = {
                async closeIssue(payload) {
                    issueEvents.push(['close', payload]);
                    const idx = openIssues.findIndex(item => item.number === payload.issueNumber);
                    if (idx >= 0) openIssues.splice(idx, 1);
                    return {closed: true}
                },
                async createComment(payload) {
                    issueEvents.push(['comment', payload]);
                    return {id: issueEvents.length}
                },
                async createIssue(payload) {
                    const number = 50 + openIssues.length;
                    openIssues.push({body: payload.body, number, title: payload.title});
                    issueEvents.push(['open', {...payload, number}]);
                    return {number}
                },
                async listOpenIssues() {
                    return [...openIssues]
                }
            };

        const runNight = async (label, helloStep) => {
            // Single-branch shallow clone of `dev`, matching actions/checkout@v7
            const cloneDir = testInfo.outputPath(`night-${label}`);
            await execFileAsync('git', ['clone', '--single-branch', '--branch', 'dev', '--depth=1', bareRepo, cloneDir], {env: gitEnv});

            const
                outDir       = path.join(cloneDir, 'acp-walk-out'),
                reportsDir   = path.join(outDir, 'reports'),
                regPath      = path.join(outDir, 'registry.json'),
                summaryPath  = path.join(outDir, 'summary.json'),
                pendingState = path.join(outDir, 'pending-state.json');

            fs.mkdirSync(reportsDir, {recursive: true});
            fs.writeFileSync(regPath, JSON.stringify({agents, registryAuthoritative: true, version: '1.0.0'}));
            fs.writeFileSync(path.join(reportsDir, 'opencode.json'), JSON.stringify(makeWalkReport({
                hello  : helloStep,
                id     : 'opencode',
                name   : 'OpenCode',
                version: '1.0.0'
            })));

            // Mirror the workflow's pending automation branch fetch & state extraction
            let previousStateFile = null;
            try {
                await execFileAsync('git', ['fetch', '--depth=1', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], {cwd: cloneDir, env: gitEnv});
                const {stdout} = await execFileAsync('git', ['show', `refs/remotes/origin/${branch}:learn/agentos/agents/state.json`], {cwd: cloneDir, env: gitEnv});
                fs.writeFileSync(pendingState, stdout);
                previousStateFile = pendingState
            } catch {
                previousStateFile = null
            }

            const summary = await updateAcpAgentTable({
                autoDir        : reportsDir,
                issueClient,
                manualDir      : testInfo.outputPath('ra2-no-manual'),
                previousStateFile,
                readmeFile     : path.join(cloneDir, 'learn/agentos/agents/README.md'),
                reconcileIssues: true,
                registryFile   : regPath,
                stateFile      : path.join(cloneDir, 'learn/agentos/agents/state.json'),
                summaryOut     : summaryPath
            });

            // Run the EXACT literal publish PR shell step from `.github/workflows/acp-agent-table.yml`
            await execFileAsync(shellBin, ['-e', prScript], {
                cwd: cloneDir,
                env: {
                    ...gitEnv,
                    GH_LOG_FILE  : ghLogFile,
                    GH_STATE_FILE: ghStateFile,
                    PATH         : `${ghShimDir}:${path.dirname(process.execPath)}:${process.env.PATH}`
                }
            });

            let remoteSha = null;
            try {
                const {stdout} = await execFileAsync('git', ['rev-parse', `refs/heads/${branch}`], {cwd: bareRepo, env: gitEnv});
                remoteSha = stdout.trim()
            } catch {
                remoteSha = null
            }

            return {remoteSha, summary}
        };

        // (a) Night 1: green -> red creates automation branch, pushes with --force-with-lease, opens 1 issue & 1 PR
        const night1 = await runNight('1-red', {note: 'initialize: The operation was aborted due to timeout', result: 'failed', seconds: 60});
        expect(night1.summary.changed).toBe(true);
        expect(issueEvents.map(([kind]) => kind)).toEqual(['open']);

        const ghCallsAfterNight1 = fs.readFileSync(ghLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(ghCallsAfterNight1.map(c => c.action)).toEqual(['create']);

        // (b) Night 2: IDENTICAL red before PR merges -> 0 new commits (same remote SHA!) and 0 duplicate issue comments
        const night2 = await runNight('2-same-red', {note: 'initialize: The operation was aborted due to timeout', result: 'failed', seconds: 61});
        expect(night2.summary.changed).toBe(false);
        expect(night2.remoteSha).toBe(night1.remoteSha);
        expect(issueEvents.map(([kind]) => kind)).toEqual(['open']);

        const ghCallsAfterNight2 = fs.readFileSync(ghLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(ghCallsAfterNight2).toHaveLength(1);

        // (c) Night 3: CHANGED failure mode on pending branch -> 1 comment (no duplicate open), --force-with-lease succeeds, PR edited
        const night3 = await runNight('3-changed-red', {note: 'non-JSON stdout before first ACP message: 2 lines', result: 'failed', seconds: 0.2});
        expect(night3.summary.changed).toBe(true);
        expect(night3.remoteSha).not.toBe(night1.remoteSha);
        expect(issueEvents.map(([kind]) => kind)).toEqual(['open', 'comment']);

        const ghCallsAfterNight3 = fs.readFileSync(ghLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(ghCallsAfterNight3.map(c => c.action)).toEqual(['create', 'edit']);

        // (d) Night 4: agent RECOVERS to green (matching dev) before the pending red PR merges ->
        // closes issue, closes superseded pending PR, and deletes remote automation branch with --force-with-lease
        const night4 = await runNight('4-recovered-green', {note: 'OpenCode 1.0.0', result: 'passed', seconds: 0.4});
        expect(night4.summary.changed).toBe(true);
        expect(night4.remoteSha).toBeNull();
        expect(issueEvents.map(([kind]) => kind)).toEqual(['open', 'comment', 'close']);
        expect(fs.existsSync(ghStateFile)).toBe(false);

        const ghCallsAfterNight4 = fs.readFileSync(ghLogFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        expect(ghCallsAfterNight4.map(c => c.action)).toEqual(['create', 'edit', 'close'])
    });

    test('RA-3 (real updater CLI): subset preservation, manual-command preservation, version bump invalidation, fallback non-removal, and authoritative removal', async ({}, testInfo) => {
        const
            regFile     = testInfo.outputPath('reg-v1.json'),
            autoFull    = testInfo.outputPath('auto-full'),
            autoSubset  = testInfo.outputPath('auto-subset'),
            manualDir   = testInfo.outputPath('manual'),
            stateFile   = testInfo.outputPath('state.json'),
            readmeFile  = testInfo.outputPath('README.md'),
            summaryFile = testInfo.outputPath('summary.json'),
            baseAgents  = [
                {distribution: {npx: {package: 'agent-a'}}, id: 'agent-a', name: 'Agent A', version: '1.0.0'},
                {distribution: {npx: {package: 'agent-b'}}, id: 'agent-b', name: 'Agent B', version: '1.0.0'}
            ];

        fs.mkdirSync(autoFull, {recursive: true});
        fs.mkdirSync(autoSubset, {recursive: true});
        fs.mkdirSync(manualDir, {recursive: true});
        fs.writeFileSync(regFile, JSON.stringify({agents: baseAgents, registryAuthoritative: true, version: '1.0.0'}));

        fs.writeFileSync(path.join(autoFull, 'agent-a.json'), JSON.stringify(makeWalkReport({id: 'agent-a', name: 'Agent A', version: '1.0.0'})));
        fs.writeFileSync(path.join(autoFull, 'agent-b.json'), JSON.stringify(makeWalkReport({id: 'agent-b', name: 'Agent B', version: '1.0.0'})));

        // Seed initial state where both agent-a and agent-b passed at 1.0.0
        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', regFile,
            '--auto-dir', autoFull,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile
        ]);

        let summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        expect(Object.fromEntries(summary.rows.map(r => [r.id, r.starts]))).toEqual({
            'agent-a': 'passed',
            'agent-b': 'passed'
        });

        // 1. Subset preservation: only agent-b walked (and failed); agent-a's prior passed result MUST survive
        fs.writeFileSync(path.join(autoSubset, 'agent-b.json'), JSON.stringify(makeWalkReport({
            hello  : {note: 'initialize: The operation was aborted due to timeout', result: 'failed', seconds: 60},
            id     : 'agent-b',
            name   : 'Agent B',
            version: '1.0.0'
        })));

        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', regFile,
            '--auto-dir', autoSubset,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile
        ]);

        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        expect(Object.fromEntries(summary.rows.map(r => [r.id, r.starts]))).toEqual({
            'agent-a': 'passed',
            'agent-b': 'no answer'
        });

        // 2. Manual-command preservation: running CLI WITHOUT --auto-dir preserves automated Starts while adding manual report
        fs.writeFileSync(path.join(manualDir, 'agent-a.json'), JSON.stringify({
            ...makeWalkReport({
                date      : '2026-12-28',
                id        : 'agent-a',
                name      : 'Agent A',
                permission: {note: 'asked 2 times', result: 'passed', seconds: 1},
                restart   : {note: 'with session/resume', result: 'passed', seconds: 1},
                servers   : {note: 'over HTTP', result: 'passed', seconds: 1},
                version   : '1.0.0',
                wake      : {note: 'after 10 minutes', result: 'passed', seconds: 1}
            }),
            triedBy: '@alice'
        }));

        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', regFile,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile,
            '--now', '2026-12-29'
        ]);

        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        const afterManual = Object.fromEntries(summary.rows.map(r => [r.id, r]));
        expect(afterManual['agent-a']).toMatchObject({
            date      : '2026-12-28',
            permission: 'passed',
            restart   : 'passed',
            servers   : 'passed',
            starts    : 'passed',
            triedBy   : '@alice',
            version   : '1.0.0',
            wake      : 'passed'
        });
        expect(afterManual['agent-b'].starts).toBe('no answer');

        // 3. Registry version bump (1.0.0 -> 2.0.0): must NOT show 1.0.0's automated or manual pass as if 2.0.0 passed
        const regV2 = testInfo.outputPath('reg-v2.json');
        fs.writeFileSync(regV2, JSON.stringify({
            agents: [
                {distribution: {npx: {package: 'agent-a'}}, id: 'agent-a', name: 'Agent A', version: '2.0.0'},
                {distribution: {npx: {package: 'agent-b'}}, id: 'agent-b', name: 'Agent B', version: '1.0.0'}
            ],
            registryAuthoritative: true,
            version              : '1.0.0'
        }));

        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', regV2,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile,
            '--now', '2026-12-29'
        ]);

        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        const afterBump = Object.fromEntries(summary.rows.map(r => [r.id, r]));
        expect(afterBump['agent-a']).toMatchObject({
            date      : '—',
            permission: 'not tried',
            restart   : 'not tried',
            servers   : 'not tried',
            starts    : 'not tried',
            triedBy   : '—',
            version   : '2.0.0',
            wake      : 'not tried'
        });
        expect(afterBump['agent-b'].starts).toBe('no answer');

        // 3b. Manual installed-command report with agent.version: null and omitted registryVersion
        // MUST NOT be credited to versioned registry entry 2.0.0
        const unknownManualReport = makeWalkReport({
            date      : '2026-12-29',
            id        : 'agent-a',
            name      : 'Agent A',
            permission: {note: 'asked 1 time', result: 'passed', seconds: 1},
            restart   : {note: 'with session/resume', result: 'passed', seconds: 1},
            servers   : {note: 'over HTTP', result: 'passed', seconds: 1},
            version   : null,
            wake      : {note: 'after 10 minutes', result: 'passed', seconds: 1}
        });
        delete unknownManualReport.registryVersion;
        unknownManualReport.source = 'installed';
        fs.writeFileSync(path.join(manualDir, 'agent-a.json'), JSON.stringify({
            ...unknownManualReport,
            triedBy: '@bob'
        }));

        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', regV2,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile,
            '--now', '2026-12-29'
        ]);

        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        const afterUnknownManual = Object.fromEntries(summary.rows.map(r => [r.id, r]));
        expect(afterUnknownManual['agent-a']).toMatchObject({
            date      : '—',
            permission: 'not tried',
            restart   : 'not tried',
            servers   : 'not tried',
            triedBy   : '—',
            version   : '2.0.0',
            wake      : 'not tried'
        });

        // 4. Fallback / incomplete registry MUST NOT declare missing agents as removed
        const fallbackLocal = testInfo.outputPath('fallback-incomplete.json');
        fs.writeFileSync(fallbackLocal, JSON.stringify({
            agents : [{distribution: {npx: {package: 'agent-a'}}, id: 'agent-a', name: 'Agent A', version: '2.0.0'}],
            version: '1.0.0'
        }));

        const loadedFallback = await loadRegistryForBatch({
            fetchImpl       : async () => { throw new Error('network down') },
            fetchRegistryUrl: 'https://registry.invalid/registry.json',
            registryFile    : fallbackLocal
        });
        expect(loadedFallback.source).toBe('fallback');
        expect(loadedFallback.registryAuthoritative).toBe(false);

        const resolvedFallbackFile = testInfo.outputPath('resolved-fallback.json');
        fs.writeFileSync(resolvedFallbackFile, JSON.stringify(loadedFallback.rawDocument));

        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', resolvedFallbackFile,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile,
            '--now', '2026-12-29'
        ]);

        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        expect(summary.registryAuthoritative).toBe(false);
        expect(summary.removedAgents).toEqual([]);
        expect(summary.removedCommitNote).toBeNull();
        expect(summary.rows.map(r => r.id)).toEqual(['agent-a', 'agent-b']);

        // 5. Genuine authoritative removal (live fetch succeeds with agent-b gone) removes agent-b and records commit note
        const loadedLive = await loadRegistryForBatch({
            fetchImpl       : async () => new Response(JSON.stringify({
                agents : [{distribution: {npx: {package: 'agent-a'}}, id: 'agent-a', name: 'Agent A', version: '2.0.0'}],
                version: '1.0.0'
            }), {status: 200}),
            fetchRegistryUrl: 'https://registry.invalid/registry.json',
            registryFile    : fallbackLocal
        });
        expect(loadedLive.source).toBe('live');
        expect(loadedLive.registryAuthoritative).toBe(true);

        const resolvedLiveFile = testInfo.outputPath('resolved-live.json');
        fs.writeFileSync(resolvedLiveFile, JSON.stringify(loadedLive.rawDocument));

        await execFileAsync(process.execPath, [
            UPDATE_CLI,
            '--registry-file', resolvedLiveFile,
            '--manual-dir', manualDir,
            '--state-file', stateFile,
            '--readme-file', readmeFile,
            '--summary-out', summaryFile,
            '--now', '2026-12-29'
        ]);

        summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
        expect(summary.registryAuthoritative).toBe(true);
        expect(summary.removedAgents).toEqual([{id: 'agent-b', name: 'Agent B'}]);
        expect(summary.removedCommitNote).toBe('Removed from registry: Agent B');
        expect(summary.commitMessage).toContain('Removed from registry: Agent B');
        expect(summary.rows.map(r => r.id)).toEqual(['agent-a'])
    });

    test('RA-4 (end-to-end Walk + agentTable): distinguishes clean handshake, banner + valid handshake, and banner-only failure with zero raw foreign stdout retained', async ({}, testInfo) => {
        const
            bannerPassSentinel = 'BANNER_SENTINEL_HANDSHAKE_9911',
            bannerFailSentinel = 'BANNER_SENTINEL_ONLY_9922',
            bannerPassScript   = testInfo.outputPath('banner-pass-agent.mjs'),
            bannerFailScript   = testInfo.outputPath('banner-fail-agent.mjs');

        fs.mkdirSync(path.dirname(bannerPassScript), {recursive: true});
        fs.writeFileSync(
            bannerPassScript,
            `console.log(${JSON.stringify(bannerPassSentinel)});\n` +
            `await import(${JSON.stringify(pathToFileURL(FIXTURE_AGENT).href)});\n`
        );
        fs.writeFileSync(
            bannerFailScript,
            `console.log(${JSON.stringify(bannerFailSentinel)});\n`
        );

        const cleanWalk = Neo.create(Walk, {
            agentId      : 'clean-agent',
            args         : [FIXTURE_AGENT],
            command      : process.execPath,
            freshHome    : true,
            only         : ['install', 'hello'],
            turnTimeoutMs: 10000
        });
        const bannerPassWalk = Neo.create(Walk, {
            agentId      : 'banner-pass-agent',
            args         : [bannerPassScript],
            command      : process.execPath,
            freshHome    : true,
            only         : ['install', 'hello'],
            turnTimeoutMs: 10000
        });
        const bannerFailWalk = Neo.create(Walk, {
            agentId      : 'banner-fail-agent',
            args         : [bannerFailScript],
            command      : process.execPath,
            freshHome    : true,
            only         : ['install', 'hello'],
            turnTimeoutMs: 10000
        });

        try {
            const [cleanReport, bannerPassReport, bannerFailReport] = await Promise.all([
                cleanWalk.run(),
                bannerPassWalk.run(),
                bannerFailWalk.run()
            ]);

            expect(cleanReport.foreignLines).toBe(0);
            expect(bannerPassReport.foreignLines).toBe(1);
            expect(bannerFailReport.foreignLines).toBe(1);

            // Raw foreign stdout text MUST NEVER be retained in reports or Seat state
            const serialized = JSON.stringify({bannerFailReport, bannerPassReport, cleanReport});
            expect(serialized).not.toContain(bannerPassSentinel);
            expect(serialized).not.toContain(bannerFailSentinel);
            expect(typeof bannerPassWalk.seat.lastForeignLines).toBe('number');
            expect(typeof bannerFailWalk.seat.lastForeignLines).toBe('number');

            const merged = mergeAgentStatus({
                autoReports: {
                    'banner-fail-agent': {meta: {agentVersion: '1.0.0'}, report: bannerFailReport},
                    'banner-pass-agent': {meta: {agentVersion: '1.0.0'}, report: bannerPassReport},
                    'clean-agent'      : {meta: {agentVersion: '1.0.0'}, report: cleanReport}
                },
                registryAgents: [
                    {id: 'clean-agent',       name: 'Clean Agent',       version: '1.0.0'},
                    {id: 'banner-pass-agent', name: 'Banner Pass Agent', version: '1.0.0'},
                    {id: 'banner-fail-agent', name: 'Banner Fail Agent', version: '1.0.0'}
                ]
            });

            const byId = Object.fromEntries(merged.rows.map(row => [row.id, row]));
            expect(byId['clean-agent']).toMatchObject({starts: 'passed', startsStatus: 'green'});
            expect(byId['banner-pass-agent']).toMatchObject({starts: 'passed (stdout noise)', startsStatus: 'warn'});
            expect(byId['banner-fail-agent']).toMatchObject({starts: 'failed (stdout noise)', startsStatus: 'red'});

            const markdown = renderAgentTableMarkdown({rows: merged.rows});
            expect(markdown).toContain('**Clean Agent**<br>1.0.0 | **Starts:** passed<br>');
            expect(markdown).toContain('**Banner Pass Agent**<br>1.0.0 | **Starts:** passed (stdout noise)<br>');
            expect(markdown).toContain('**Banner Fail Agent**<br>1.0.0 | **Starts:** failed (stdout noise)<br>')
        } finally {
            cleanWalk.isDestroyed      || cleanWalk.destroy();
            bannerPassWalk.isDestroyed || bannerPassWalk.destroy();
            bannerFailWalk.isDestroyed || bannerFailWalk.destroy()
        }
    });

    test('RA-5: rendered 46-row seed and worst-case long rows stay bound to agent+version at 390px phone viewport in headless Chromium', async () => {
        test.skip(!fs.existsSync(chromium.executablePath()), 'Playwright Chromium binary not installed in headless unit runner');

        const seedMarkdown = fs.readFileSync(SEED_README, 'utf8');
        const stressRows   = [
            {
                date      : '2026-01-09 (old)',
                id        : 'opencode-legacy',
                isOld     : true,
                name      : 'OpenCode (legacy ID)',
                permission: 'passed',
                restart   : 'missing',
                servers   : 'passed',
                starts    : 'passed (stdout noise)',
                triedBy   : '@neo-gemini-maryam',
                version   : '2026.12.23',
                wake      : 'not tried'
            },
            {
                date      : '2026-12-29',
                id        : 'google-antigravity',
                isOld     : false,
                name      : 'Google Antigravity',
                permission: 'no answer',
                restart   : 'failed',
                servers   : 'passed',
                starts    : 'failed (stdout noise)',
                triedBy   : '@neo-gpt-euclid',
                version   : '3000.18.13',
                wake      : 'passed'
            },
            {
                date      : '—',
                id        : 'kimi-legacy',
                isOld     : false,
                name      : 'Kimi CLI (Legacy)',
                permission: 'not tried',
                restart   : 'not tried',
                servers   : 'not tried',
                starts    : 'broken archive',
                triedBy   : '—',
                version   : '4327.12.0',
                wake      : 'not tried'
            }
        ];

        const browser = await chromium.launch({headless: true});

        try {
            const page = await browser.newPage({viewport: {height: 844, width: 390}});

            for (const [label, md] of [
                ['committed-46-row-seed', seedMarkdown],
                ['stress-long-rows', renderAgentTableMarkdown({rows: stressRows})]
            ]) {
                await page.setContent(renderMarkdownTableToHtml(md), {waitUntil: 'load'});

                const metrics = await page.evaluate(() => {
                    const
                        docScrollWidth = document.documentElement.scrollWidth,
                        table          = document.querySelector('table'),
                        tableRect      = table.getBoundingClientRect(),
                        rows           = [...table.querySelectorAll('tbody tr')].map(tr => {
                            const [agentTd, checksTd] = [...tr.querySelectorAll('td')];
                            const aRect               = agentTd.getBoundingClientRect();
                            const cRect               = checksTd.getBoundingClientRect();

                            return {
                                agentRight : Math.ceil(aRect.right),
                                agentText  : agentTd.innerText.trim(),
                                checksLeft : Math.floor(cRect.left),
                                checksRight: Math.ceil(cRect.right),
                                checksText : checksTd.innerText.trim(),
                                overlapY   : aRect.top < cRect.bottom && cRect.top < aRect.bottom
                            }
                        });

                    return {
                        docScrollWidth,
                        rowCount        : rows.length,
                        rows,
                        tableClientWidth: Math.ceil(table.clientWidth),
                        tableRight      : Math.ceil(tableRect.right),
                        tableScrollWidth: Math.ceil(table.scrollWidth)
                    }
                });

                expect(metrics.docScrollWidth, `${label}: page horizontal overflow at 390px`).toBeLessThanOrEqual(390);
                expect(metrics.tableScrollWidth, `${label}: table horizontal scroll at 390px`).toBeLessThanOrEqual(metrics.tableClientWidth);
                expect(metrics.tableRight, `${label}: table right edge within 390px`).toBeLessThanOrEqual(390);

                for (const row of metrics.rows) {
                    expect(row.agentRight, `${label}: agent cell inside 390px (${row.agentText})`).toBeLessThanOrEqual(390);
                    expect(row.checksRight, `${label}: checks cell inside 390px (${row.agentText})`).toBeLessThanOrEqual(390);
                    expect(row.overlapY, `${label}: agent & checks vertically paired (${row.agentText})`).toBe(true);
                    expect(row.checksText, `${label}: far-right fields present`).toContain('Wake:');
                    expect(row.checksText, `${label}: far-right fields present`).toContain('Tried by:');
                    expect(row.checksText, `${label}: far-right fields present`).toContain('Date:')
                }
            }
        } finally {
            await browser.close()
        }
    })
});
