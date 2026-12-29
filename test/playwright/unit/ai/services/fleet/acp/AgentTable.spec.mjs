import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpAgentTableTest'}
});

import {test, expect}           from '@playwright/test';
import fs                       from 'node:fs';
import path                     from 'node:path';
import {fileURLToPath}          from 'node:url';
import * as yaml                from 'js-yaml';
import Neo                      from 'neo.mjs/src/Neo.mjs';
import * as core                from 'neo.mjs/src/core/_export.mjs';
import Walk                     from '../../../../../../../ai/services/fleet/acp/Walk.mjs';
import {resolvePlatformTargets} from '../../../../../../../ai/services/fleet/acp/registrySchema.mjs';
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
import {runWalkBatch}         from '../../../../../../../ai/scripts/diagnostics/runAcpWalkBatch.mjs';
import {
    updateAcpAgentTable
}                             from '../../../../../../../ai/scripts/diagnostics/updateAcpAgentTable.mjs';

const
    __filename    = fileURLToPath(import.meta.url),
    REPO_ROOT     = path.resolve(path.dirname(__filename), '../../../../../../..'),
    WORKFLOW_YML  = path.join(REPO_ROOT, '.github/workflows/acp-agent-table.yml'),
    SNAPSHOT_JSON = path.join(REPO_ROOT, 'ai/services/fleet/acp/registrySnapshot.json'),
    SEED_README   = path.join(REPO_ROOT, 'learn/agentos/agents/README.md'),
    SEED_STATE    = path.join(REPO_ROOT, 'learn/agentos/agents/state.json'),
    MANUAL_DIR    = path.join(REPO_ROOT, 'learn/agentos/agents/reports/manual'),
    FIXTURE_AGENT = fileURLToPath(new URL('../fixtures/acpAgent.mjs', import.meta.url));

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
        expect(startsById['fixture-noise']).toBe('stdout noise');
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

    test('AC-5: agents removed from the registry leave the table and are noted in removedAgents and commitMessage', () => {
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
            ]
        });

        expect(day2.changed).toBe(true);
        expect(day2.rows.map(row => row.id)).toEqual(['keep-me']);
        expect(day2.removedAgents).toEqual([{id: 'drop-me', name: 'Drop Me'}]);
        expect(day2.removedCommitNote).toBe('Removed from registry: Drop Me');
        expect(day2.commitMessage).toContain('Removed from registry: Drop Me');

        const markdown = renderAgentTableMarkdown({rows: day2.rows});

        expect(markdown).toContain('| Keep Me |');
        expect(markdown).not.toContain('Drop Me')
    });

    test('AC-6: table is sorted alphabetically by name, renders "not tried", stays compact for mobile, and matches committed seed', async () => {
        const merged = mergeAgentStatus({
            registryAgents: [
                {id: 'zeta',      name: 'Zeta',      version: '1.0.0'},
                {id: 'beta-b',    name: 'Beta',      version: '1.0.0'},
                {id: 'alpha',      name: 'alpha',         version: '1.0.0'},
                {id: 'beta-a',     name: 'beta',          version: '1.0.0'},
                {id: 'pipe-name',  name: 'Pipe | AI',     version: '1.0.0'},
                {id: 'slash-pipe', name: 'Slash \\ | AI', version: '1.0.0'}
            ]
        });

        expect(merged.rows.map(row => row.id)).toEqual(['alpha', 'beta-a', 'beta-b', 'pipe-name', 'slash-pipe', 'zeta']);

        const markdown = renderAgentTableMarkdown({rows: merged.rows});

        expect(markdown).toContain(`| ${TABLE_COLUMNS.join(' | ')} |`);
        expect(markdown).toContain('no rankings, scores, or quality judgments');
        expect(markdown).toContain('| Pipe \\| AI | 1.0.0 | not tried | not tried | not tried | not tried | not tried | — | — |');
        expect(markdown).toContain('| Slash \\\\ \\| AI | 1.0.0 | not tried | not tried | not tried | not tried | not tried | — | — |');

        // Every table row has exact column count and concise mobile-friendly labels
        const tableLines = markdown.split('\n').filter(line => line.startsWith('| '));

        expect(tableLines.length).toBe(merged.rows.length + 2);
        for (const label of Object.values(CELL_LABELS)) {
            expect(label.length).toBeLessThanOrEqual(16)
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
    })
});
