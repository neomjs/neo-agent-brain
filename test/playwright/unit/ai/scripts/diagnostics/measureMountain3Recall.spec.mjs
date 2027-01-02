import {expect, test} from '@playwright/test';
import {execFile}     from 'node:child_process';
import {
    mkdtemp,
    readFile,
    rm,
    writeFile
}                        from 'node:fs/promises';
import os              from 'node:os';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify}     from 'node:util';
import {
    ALLOWED_MISS_CLASSES,
    ALLOWED_RECORD_KINDS,
    DEFAULT_FIXTURE_PATH,
    compareRecallRuns,
    evaluateRecallSnapshot,
    isValidExpectedRecordId,
    main,
    matchesExpectedRecord,
    validateFixture
}                        from '../../../../../../ai/scripts/diagnostics/measureMountain3Recall.mjs';

const
    execFileAsync = promisify(execFile),
    here          = path.dirname(fileURLToPath(import.meta.url)),
    brainRoot     = path.resolve(here, '../../../../../..'),
    scriptPath    = path.join(brainRoot, 'ai/scripts/diagnostics/measureMountain3Recall.mjs');

/**
 * @summary Builds a baseline judged-hits map where every baseline "yes" ticket is returned at rank 1.
 * @param {Object} fixture Loaded recall fixture.
 * @returns {Object}
 */
function buildPassingJudgedHits(fixture) {
    const judgedHits = {};

    for (const q of fixture.fourTypeJudgedQuestions.questions) {
        if (q.verdict === 'yes') {
            judgedHits[String(q.n)] = [{kind: 'ticket', ref: q.record}];
        }
    }

    return judgedHits;
}

test.describe('measureMountain3Recall', () => {
    test('committed fixture satisfies schema, public-safety, slot-count, companion, and 40-question invariants', async () => {
        const
            fixture    = JSON.parse(await readFile(DEFAULT_FIXTURE_PATH, 'utf8')),
            validation = validateFixture(fixture);

        expect(validation.valid).toBe(true);
        expect(validation.errors).toEqual([]);
        expect(validation.summary).toMatchObject({
            targetGatingCount  : 20,
            gatingMissCount    : 17,
            openSlotsRemaining : 3,
            companionCount     : 4,
            judgedQuestionCount: 40,
            judgedBar          : 12,
            judgedVerdicts     : {yes: 12, partly: 17, no: 11}
        });

        expect(validation.summary.gatingByClass).toEqual({
            'class-1-wrong-door'       : 3,
            'class-1-missed-invocation': 0,
            'class-2-free-form'        : 14,
            'class-2-explicit-ticket'  : 0
        });

        const sophieCompanion = fixture.companions.find(item => item.id === 'companion-sophie-codex-3103');
        expect(sophieCompanion).toMatchObject({
            expectedKind    : 'memory',
            expectedRecordId: '91903ea9-2477-41f8-9fd0-b4d27731a3f3',
            observedK       : 3,
            missClass       : 'class-2-explicit-ticket',
            gating          : false,
            calibrationOnly : true,
            publicPermalink : 'https://github.com/neomjs/neo-agent-brain/issues/3103#issuecomment-8307715034'
        });

        const
            yesYounger = fixture.fourTypeJudgedQuestions.questions
                .filter(q => q.verdict === 'yes' && q.younger === true)
                .map(q => q.n);

        expect(yesYounger).toEqual([36, 38]);
    });

    test('validator rejects forbidden private fields, host paths, private repos, and invalid typed IDs', async () => {
        const base = JSON.parse(await readFile(DEFAULT_FIXTURE_PATH, 'utf8'));

        const withPrivateKey = structuredClone(base);
        withPrivateKey.seatMisses[0].turnText = 'private turn excerpt';
        withPrivateKey.companions[0].decisionContext = 'hidden context';
        const privateKeyResult = validateFixture(withPrivateKey);
        expect(privateKeyResult.valid).toBe(false);
        expect(privateKeyResult.errors.some(e => e.includes('turnText'))).toBe(true);
        expect(privateKeyResult.errors.some(e => e.includes('decisionContext'))).toBe(true);

        const withHostPath = structuredClone(base);
        withHostPath.seatMisses[0].question = 'leak from /Users/alice/private/file.mjs';
        withHostPath.companions[0].question = 'leak from neo-pro internal repo';
        const hostPathResult = validateFixture(withHostPath);
        expect(hostPathResult.valid).toBe(false);
        expect(hostPathResult.errors.some(e => e.includes('unix-host-path'))).toBe(true);
        expect(hostPathResult.errors.some(e => e.includes('private-repo-pro'))).toBe(true);

        const withUntypedId = structuredClone(base);
        withUntypedId.seatMisses[0].expectedRecordId = '19';
        withUntypedId.seatMisses[1].expectedRecordId = '/Users/alice/learn/agentos/decisions/0019-aiconfig.md';
        withUntypedId.companions[0].gating = true;
        const untypedResult = validateFixture(withUntypedId);
        expect(untypedResult.valid).toBe(false);
        expect(untypedResult.errors.some(e => e.includes('invalid for kind "adr"'))).toBe(true);
        expect(untypedResult.errors.some(e => e.includes('gating must be false'))).toBe(true);
    });

    test('four-kind typed identity matcher prevents cross-kind collisions and rejects stale passage versions', () => {
        expect(ALLOWED_RECORD_KINDS).toEqual(['ticket', 'pull', 'discussion', 'adr', 'memory']);
        expect(ALLOWED_MISS_CLASSES).toEqual([
            'class-1-wrong-door',
            'class-1-missed-invocation',
            'class-2-free-form',
            'class-2-explicit-ticket'
        ]);

        expect(isValidExpectedRecordId('ticket', 'neomjs/neo#19')).toBe(true);
        expect(isValidExpectedRecordId('pull', 'neomjs/neo#13617')).toBe(true);
        expect(isValidExpectedRecordId('discussion', 'discussion:neomjs/neo#19')).toBe(true);
        expect(isValidExpectedRecordId('discussion', 'discussion:neo#19')).toBe(true);
        expect(isValidExpectedRecordId('adr', 'neomjs/neo-agent-brain#adr:0019')).toBe(true);
        expect(isValidExpectedRecordId('adr', 'adr:github.com:1344062228:neomjs%2Fneo-agent-brain:0019')).toBe(true);
        expect(isValidExpectedRecordId('adr', 'learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md')).toBe(true);
        expect(isValidExpectedRecordId('adr', '/Users/alice/learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md')).toBe(false);
        expect(isValidExpectedRecordId('adr', '../learn/agentos/decisions/0019-aiconfig-reactive-provider-ssot.md')).toBe(false);
        expect(isValidExpectedRecordId('memory', '91903ea9-2477-41f8-9fd0-b4d27731a3f3')).toBe(true);
        expect(isValidExpectedRecordId('ticket', '19')).toBe(false);

        const
            ticketHit     = {kind: 'ticket',     ref: 'neomjs/neo#19'},
            pullHit       = {kind: 'pull',       ref: 'neomjs/neo#19'},
            discussionHit = {kind: 'discussion', ref: 'discussion:neomjs/neo#19'},
            adrHit        = {kind: 'adr',        ref: 'neomjs/neo-agent-brain#adr:0019'};

        expect(matchesExpectedRecord(ticketHit, 'ticket', 'neomjs/neo#19')).toEqual({matched: true, staleVersionRejected: false});
        expect(matchesExpectedRecord(pullHit, 'ticket', 'neomjs/neo#19')).toEqual({matched: false, staleVersionRejected: false});
        expect(matchesExpectedRecord(discussionHit, 'ticket', 'neomjs/neo#19')).toEqual({matched: false, staleVersionRejected: false});
        expect(matchesExpectedRecord(ticketHit, 'discussion', 'discussion:neomjs/neo#19')).toEqual({matched: false, staleVersionRejected: false});
        expect(matchesExpectedRecord(pullHit, 'adr', 'neomjs/neo-agent-brain#adr:0019')).toEqual({matched: false, staleVersionRejected: false});
        expect(matchesExpectedRecord(adrHit, 'adr', 'neomjs/neo-agent-brain#adr:0019')).toEqual({matched: true, staleVersionRejected: false});

        expect(matchesExpectedRecord(
            {kind: 'pull', ref: 'neomjs/neo#13617', stalePassageVersion: true},
            'pull',
            'neomjs/neo#13617'
        )).toEqual({matched: false, staleVersionRejected: true});

        expect(matchesExpectedRecord(
            {kind: 'adr', ref: 'neomjs/neo/learn/agentos/decisions/0050-an-app-is-data.md', sourceVersion: 'rev-old'},
            'adr',
            'neomjs/neo/learn/agentos/decisions/0050-an-app-is-data.md',
            'rev-superseding'
        )).toEqual({matched: false, staleVersionRejected: true});
    });

    test('evaluateRecallSnapshot labels retrievability, separates miss classes, and isolates companions with observedK', async () => {
        const fixture = JSON.parse(await readFile(DEFAULT_FIXTURE_PATH, 'utf8'));

        const snapshot = {
            corpusVersion: 'corpus-v1',
            seatMissHits : {
                'miss-01-grace-json-app-registry': [
                    {kind: 'adr', ref: 'neomjs/neo/learn/agentos/decisions/0050-an-app-is-data.md'}
                ],
                'miss-04-maryam-container-aftersetmounted': [
                    {kind: 'memory', ref: '387a2a18-8347-46c5-989a-f46a60839812'}
                ]
            },
            companionHits: {
                'companion-sophie-codex-3103': [
                    {kind: 'memory', ref: '00000000-0000-0000-0000-000000000001'},
                    {kind: 'memory', ref: '00000000-0000-0000-0000-000000000002'},
                    {kind: 'memory', ref: '00000000-0000-0000-0000-000000000003'},
                    {kind: 'memory', ref: '91903ea9-2477-41f8-9fd0-b4d27731a3f3'}
                ],
                'companion-sophie-open-landing': [
                    {kind: 'discussion', ref: 'discussion:neomjs/neo-agent-brain#2828'}
                ]
            },
            judgedHits: buildPassingJudgedHits(fixture)
        };

        const evaluated = evaluateRecallSnapshot(fixture, snapshot, {k: 5});

        expect(evaluated.measurementKind).toBe('retrievability');
        expect(evaluated.measuresPeerActionChange).toBe(false);
        expect(evaluated.seatMisses.total).toBe(17);
        expect(evaluated.seatMisses.hits).toBe(2);
        expect(evaluated.seatMisses.byClass['class-1-wrong-door'].hits).toBe(1);
        expect(evaluated.seatMisses.byClass['class-1-missed-invocation'].total).toBe(0);
        expect(evaluated.seatMisses.byClass['class-2-free-form'].hits).toBe(1);

        expect(evaluated.companions.total).toBe(4);
        expect(evaluated.companions.hits).toBe(1);
        expect(evaluated.companions.byClass['class-1-missed-invocation'].hits).toBe(1);

        const sophieEval = evaluated.companions.perCase.find(item => item.id === 'companion-sophie-codex-3103');
        expect(sophieEval.effectiveK).toBe(3);
        expect(sophieEval.hit).toBe(false);

        expect(evaluated.fourTypeJudgedQuestions.hits).toBe(12);
        expect(evaluated.fourTypeJudgedQuestions.meetsBar).toBe(true);
    });

    test('compareRecallRuns detects hidden per-question regressions, enforces bar, and flags corpus or passage mismatches inconclusive', async () => {
        const
            fixture          = JSON.parse(await readFile(DEFAULT_FIXTURE_PATH, 'utf8')),
            baseJudgedHits   = buildPassingJudgedHits(fixture),
            baselineSnapshot = {
                corpusVersion: 'corpus-2027-01-02',
                seatMissHits : {
                    'miss-04-maryam-container-aftersetmounted': [
                        {kind: 'memory', ref: '387a2a18-8347-46c5-989a-f46a60839812'}
                    ]
                },
                judgedHits: baseJudgedHits
            };

        const improvedCandidate = {
            corpusVersion: 'corpus-2027-01-02',
            seatMissHits : {
                'miss-01-grace-json-app-registry': [
                    {kind: 'adr', ref: 'neomjs/neo/learn/agentos/decisions/0050-an-app-is-data.md'}
                ],
                'miss-04-maryam-container-aftersetmounted': [
                    {kind: 'memory', ref: '387a2a18-8347-46c5-989a-f46a60839812'}
                ]
            },
            judgedHits: baseJudgedHits
        };

        const improved = compareRecallRuns(fixture, baselineSnapshot, improvedCandidate);
        expect(improved.verdict).toBe('improved');
        expect(improved.sameCorpusVerified).toBe(true);
        expect(improved.meetsJudgedBar).toBe(true);
        expect(improved.flippedSeatMissIds).toEqual(['miss-01-grace-json-app-registry']);
        expect(improved.flippedByClass['class-1-wrong-door']).toEqual({flipped: 1, regressed: 0, netFlipped: 1});

        const hiddenRegressionCandidate = {
            corpusVersion: 'corpus-2027-01-02',
            seatMissHits : {
                'miss-01-grace-json-app-registry': [
                    {kind: 'adr', ref: 'neomjs/neo/learn/agentos/decisions/0050-an-app-is-data.md'}
                ],
                'miss-02-maryam-writeguard-adr-0045': [
                    {kind: 'adr', ref: 'neomjs/neo/learn/agentos/decisions/0045-touch-gesture-events.md'}
                ]
            },
            judgedHits: {
                ...baseJudgedHits,
                '12': []
            },
            judgedVerdicts: {
                '1': 'yes',
                '5': 'yes'
            }
        };

        const regressed = compareRecallRuns(fixture, baselineSnapshot, hiddenRegressionCandidate);
        expect(regressed.verdict).toBe('regressed');
        expect(regressed.candidate.seatMisses.hits).toBeGreaterThan(regressed.baseline.seatMisses.hits);
        expect(regressed.candidate.fourTypeJudgedQuestions.hits).toBeGreaterThan(regressed.baseline.fourTypeJudgedQuestions.hits);
        expect(regressed.regressedSeatMissIds).toEqual(['miss-04-maryam-container-aftersetmounted']);
        expect(regressed.regressedJudgedQuestionNumbers).toEqual([12]);

        const belowBarBaseline = {
            corpusVersion: 'corpus-2027-01-02',
            seatMissHits : {},
            judgedHits   : Object.fromEntries(Object.entries(baseJudgedHits).slice(0, 11))
        };

        const failedBar = compareRecallRuns(fixture, belowBarBaseline, belowBarBaseline);
        expect(failedBar.verdict).toBe('failed-bar');
        expect(failedBar.reason).toBe('below-judged-bar');

        const mismatchedCorpus = compareRecallRuns(fixture, baselineSnapshot, {
            ...improvedCandidate,
            corpusVersion: 'corpus-2027-01-03'
        });
        expect(mismatchedCorpus.verdict).toBe('inconclusive');
        expect(mismatchedCorpus.reason).toBe('corpus-version-mismatch');
        expect(mismatchedCorpus.sameCorpusVerified).toBe(false);

        const stalePassageCandidate = {
            corpusVersion: 'corpus-2027-01-02',
            seatMissHits : {
                'miss-04-maryam-container-aftersetmounted': [
                    {kind: 'memory', ref: '387a2a18-8347-46c5-989a-f46a60839812'}
                ],
                'miss-01-grace-json-app-registry': [
                    {kind: 'adr', ref: 'neomjs/neo/learn/agentos/decisions/0050-an-app-is-data.md', stalePassageVersion: true}
                ]
            },
            judgedHits: baseJudgedHits
        };

        const staleInconclusive = compareRecallRuns(fixture, baselineSnapshot, stalePassageCandidate);
        expect(staleInconclusive.verdict).toBe('inconclusive');
        expect(staleInconclusive.reason).toBe('stale-passage-version');
        expect(staleInconclusive.candidate.staleVersionRejections.seatMissIds).toEqual(['miss-01-grace-json-app-registry']);
    });

    test('CLI --validate-only, --help, and --baseline/--candidate --json-out behave cleanly without Neo boot', async () => {
        const validateRun = await execFileAsync(process.execPath, [scriptPath, '--validate-only']);
        const parsed      = JSON.parse(validateRun.stdout);
        expect(parsed.mode).toBe('validate');
        expect(parsed.valid).toBe(true);
        expect(parsed.summary.gatingMissCount).toBe(17);

        const helpRun = await execFileAsync(process.execPath, [scriptPath, '--help']);
        expect(helpRun.stdout).toContain('measureMountain3Recall');
        expect(helpRun.stdout).toContain('--validate-only');

        const root = await mkdtemp(path.join(os.tmpdir(), 'm3-recall-spec-'));

        try {
            const
                fixture      = JSON.parse(await readFile(DEFAULT_FIXTURE_PATH, 'utf8')),
                baselineFile = path.join(root, 'baseline.json'),
                candFile     = path.join(root, 'candidate.json'),
                outFile      = path.join(root, 'out', 'compare.json'),
                judgedHits   = buildPassingJudgedHits(fixture);

            await writeFile(baselineFile, JSON.stringify({corpusVersion: 'v1', seatMissHits: {}, judgedHits}), 'utf8');
            await writeFile(candFile, JSON.stringify({corpusVersion: 'v2', seatMissHits: {}, judgedHits}), 'utf8');

            let   captured = '';
            const exitCode = await main([
                'node',
                'measureMountain3Recall.mjs',
                '--baseline', baselineFile,
                '--candidate', candFile,
                '--json-out', outFile
            ], {
                stdout: {write: chunk => { captured += chunk; }}
            });

            expect(exitCode).toBe(2);
            expect(JSON.parse(captured).verdict).toBe('inconclusive');
            expect(JSON.parse(await readFile(outFile, 'utf8')).reason).toBe('corpus-version-mismatch');
        } finally {
            await rm(root, {recursive: true, force: true});
        }
    });
});
