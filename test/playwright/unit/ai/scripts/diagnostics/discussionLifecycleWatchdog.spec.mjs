import {test, expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import fs             from 'node:fs/promises';
import path           from 'node:path';
import * as yaml      from 'js-yaml';
import {
    DEFAULT_ALARM_TITLE,
    buildLiveDiscussionStatesQuery,
    createGithubGraphqlDiscussionStateFetcher,
    createGithubIssueAlarmStore,
    createMemoryIssueStore,
    evaluateWatchdog,
    formatSnapshotFreshness,
    formatWatchdogSummary,
    parseAlarmMarker,
    parseArgs,
    parseOptionalBooleanEnv,
    parseOptionalPositiveNumberEnv
} from '../../../../../../ai/scripts/diagnostics/discussionLifecycleWatchdog.mjs';
import {auditDiscussions} from '../../../../../../ai/scripts/diagnostics/audit-discussion-lifecycle.mjs';

const NOW = new Date('2027-01-02T12:00:00Z');

const PARTIAL_TRACK_BODY = [
    '**Scope: high-blast.**',
    '',
    '`[GRADUATED_TO_TICKET: neomjs/neo-agent-brain#1562]` for track 1 on 2026-11-10. Tracks 2 and 3 keep this Discussion open.',
    '',
    '## Open questions',
    '',
    '- **OQ-1** `[OQ_RESOLUTION_PENDING]`: Open harness checks remain.'
].join('\n');

const PARTIAL_SLICE_BODY = [
    '[GRADUATED_TO_TICKET: #21796] Example-local CSS selection only.',
    '',
    '## Updates',
    '',
    'Graduated the example-local CSS slice to #21796. The other CI options remain in this discussion.'
].join('\n');

const WHOLE_GRADUATION_BODY = [
    '**Status:** [GRADUATED_TO_TICKET: #9001] — full scope graduated.',
    '',
    'All open questions resolved.'
].join('\n');

/**
 * @summary Builds a throwing write-guard issue store for dry-run assertions so any accidental write
 * fails the test immediately.
 * @param {Object[]} [openIssues=[]]
 * @returns {Object}
 */
function createReadOnlyGuardStore(openIssues = []) {
    return {
        async listOpenAlarms() {
            return openIssues.map(item => ({...item}))
        },
        async createAlarm() {
            throw new Error('dryRun must never call createAlarm')
        },
        async updateAlarm() {
            throw new Error('dryRun must never call updateAlarm')
        },
        async commentOnAlarm() {
            throw new Error('dryRun must never call commentOnAlarm')
        },
        async closeAlarm() {
            throw new Error('dryRun must never call closeAlarm')
        }
    }
}

test.describe('discussionLifecycleWatchdog — standing alarm evaluator', () => {
    test('red witness: two consecutive breach runs maintain exactly ONE standing alarm issue', async () => {
        const {store, issues} = createMemoryIssueStore();
        const auditResult     = {
            scanned   : 2,
            snapshot  : {ageHours: 1.5, ingestedAt: '2027-01-02T10:30:00Z', reason: null, source: 'git'},
            candidates: [
                {
                    number         : 19001,
                    title          : 'Whole graduated discussion',
                    kind           : 'graduated-open',
                    graduationScope: 'whole',
                    ageDays        : 6
                }
            ]
        };
        const fetchLive = async numbers => {
            expect(numbers).toEqual([19001]);
            return new Map([
                [19001, {found: true, number: 19001, title: 'Whole graduated discussion', closed: false, body: WHOLE_GRADUATION_BODY}]
            ])
        };

        const run1 = await evaluateWatchdog({
            auditResult,
            options: {now: NOW},
            deps   : {issueStore: store, fetchLiveDiscussionStates: fetchLive}
        });
        const run2 = await evaluateWatchdog({
            auditResult,
            options: {now: NOW},
            deps   : {issueStore: store, fetchLiveDiscussionStates: fetchLive}
        });

        expect(run1.plannedAction).toBe('open');
        expect(run1.writesExecuted).toEqual([{action: 'open', issueNumber: run1.standingAlarmNumber}]);
        expect(run2.plannedAction).toBe('update');
        expect(run2.standingAlarmNumber).toBe(run1.standingAlarmNumber);
        expect(run2.writesExecuted).toEqual([{action: 'update', issueNumber: run1.standingAlarmNumber}]);

        const openAlarms = issues.filter(item => item.state === 'open');
        expect(openAlarms).toHaveLength(1);
        expect(openAlarms[0].title).toBe(DEFAULT_ALARM_TITLE);
        expect(parseAlarmMarker(openAlarms[0].body)).toEqual({matched: true, tracked: [19001], drill: false})
    });

    test('heals pre-existing duplicate standing alarms by keeping the oldest and closing extras', async () => {
        const {store, issues} = createMemoryIssueStore([
            {number: 10, state: 'open', title: DEFAULT_ALARM_TITLE, body: '<!-- neo-watchdog:discussion-lifecycle {"tracked":[19001]} -->'},
            {number: 14, state: 'open', title: DEFAULT_ALARM_TITLE, body: '<!-- neo-watchdog:discussion-lifecycle {"tracked":[19001]} -->'}
        ]);

        const result = await evaluateWatchdog({
            auditResult: {
                scanned   : 1,
                snapshot  : {ageHours: 1, ingestedAt: '2027-01-02T11:00:00Z', reason: null, source: 'git'},
                candidates: [{number: 19001, title: 'Graduated open', kind: 'graduated-open', graduationScope: 'whole', ageDays: 2}]
            },
            options: {now: NOW},
            deps   : {
                issueStore               : store,
                fetchLiveDiscussionStates: async () => new Map([
                    [19001, {found: true, number: 19001, title: 'Graduated open', closed: false, body: WHOLE_GRADUATION_BODY}]
                ])
            }
        });

        expect(result.plannedAction).toBe('update');
        expect(result.standingAlarmNumber).toBe(10);
        expect(result.duplicateNumbers).toEqual([14]);
        expect(issues.filter(item => item.state === 'open').map(item => item.number)).toEqual([10]);
        expect(issues.find(item => item.number === 14).state).toBe('closed')
    });

    test('forceBreach -> repeated forceBreach -> forceRecovery round-trip opens, updates in place, and closes', async () => {
        const {store, issues} = createMemoryIssueStore();
        const snapshot        = {ageHours: 2, ingestedAt: '2027-01-02T10:00:00Z', reason: null, source: 'git'};
        const emptyAudit      = {scanned: 5, candidates: [], snapshot};

        const openDrill = await evaluateWatchdog({
            auditResult: emptyAudit,
            options    : {forceBreach: true, now: NOW},
            deps       : {issueStore: store}
        });
        expect(openDrill.plannedAction).toBe('open');
        expect(openDrill.alarmBody).toContain('DRILL (`forceBreach`)');
        expect(issues.filter(item => item.state === 'open')).toHaveLength(1);

        const updateDrill = await evaluateWatchdog({
            auditResult: emptyAudit,
            options    : {forceBreach: true, now: NOW},
            deps       : {issueStore: store}
        });
        expect(updateDrill.plannedAction).toBe('update');
        expect(updateDrill.standingAlarmNumber).toBe(openDrill.standingAlarmNumber);
        expect(issues.filter(item => item.state === 'open')).toHaveLength(1);

        const closeDrill = await evaluateWatchdog({
            auditResult: emptyAudit,
            options    : {forceRecovery: true, now: NOW},
            deps       : {issueStore: store}
        });
        expect(closeDrill.plannedAction).toBe('close');
        expect(closeDrill.recoveryComment).toContain('forceRecovery');
        expect(issues.filter(item => item.state === 'open')).toHaveLength(0);
        expect(issues[0].state).toBe('closed');
        expect(issues[0].comments).toHaveLength(1);

        const noopRecovery = await evaluateWatchdog({
            auditResult: emptyAudit,
            options    : {forceRecovery: true, now: NOW},
            deps       : {issueStore: store}
        });
        expect(noopRecovery.plannedAction).toBe('noop');
        expect(noopRecovery.writesExecuted).toEqual([])
    });

    test('dryRun prints planned actions across open, update, and close while performing ZERO writes', async () => {
        const breachAudit = {
            scanned   : 1,
            snapshot  : {ageHours: 1, ingestedAt: '2027-01-02T11:00:00Z', reason: null, source: 'git'},
            candidates: [{number: 19002, title: 'Whole grad', kind: 'graduated-open', graduationScope: 'whole', ageDays: 3}]
        };
        const liveOpen = async () => new Map([
            [19002, {found: true, number: 19002, title: 'Whole grad', closed: false, body: WHOLE_GRADUATION_BODY}]
        ]);
        const liveClosed = async () => new Map([
            [19002, {found: true, number: 19002, title: 'Whole grad', closed: true, stateReason: 'RESOLVED'}]
        ]);

        const dryOpen = await evaluateWatchdog({
            auditResult: breachAudit,
            options    : {dryRun: true, now: NOW},
            deps       : {issueStore: createReadOnlyGuardStore([]), fetchLiveDiscussionStates: liveOpen}
        });
        expect(dryOpen.plannedAction).toBe('open');
        expect(dryOpen.writesExecuted).toEqual([]);
        expect(formatWatchdogSummary(dryOpen)).toContain('Planned Standing Alarm Body (dry-run; nothing written)');

        const existingAlarm = {
            number: 55,
            state : 'open',
            title : DEFAULT_ALARM_TITLE,
            body  : '<!-- neo-watchdog:discussion-lifecycle {"tracked":[19002],"drill":false} -->'
        };

        const dryUpdate = await evaluateWatchdog({
            auditResult: breachAudit,
            options    : {dryRun: true, now: NOW},
            deps       : {issueStore: createReadOnlyGuardStore([existingAlarm]), fetchLiveDiscussionStates: liveOpen}
        });
        expect(dryUpdate.plannedAction).toBe('update');
        expect(dryUpdate.writesExecuted).toEqual([]);

        const dryClose = await evaluateWatchdog({
            auditResult: breachAudit,
            options    : {dryRun: true, now: NOW},
            deps       : {issueStore: createReadOnlyGuardStore([existingAlarm]), fetchLiveDiscussionStates: liveClosed}
        });
        expect(dryClose.plannedAction).toBe('close');
        expect(dryClose.writesExecuted).toEqual([]);
        expect(formatWatchdogSummary(dryClose)).toContain('Planned Recovery Comment (dry-run; nothing written)')
    });

    test('carries snapshot freshness explicitly and keeps UNKNOWN age as UNKNOWN (never 0h or fresh)', async () => {
        const fresh   = formatSnapshotFreshness({ageHours: 1.5, ingestedAt: '2027-01-02T10:30:00Z', reason: null, source: 'git'}, 6);
        const stale   = formatSnapshotFreshness({ageHours: 18.2, ingestedAt: '2027-01-01T17:48:00Z', reason: null, source: 'git'}, 6);
        const unknown = formatSnapshotFreshness({ageHours: null, ingestedAt: null, reason: 'shallow clone lacks history', source: 'unavailable'}, 6);
        const absent  = formatSnapshotFreshness(undefined, 6);

        expect(fresh.status).toBe('FRESH');
        expect(stale.status).toBe('STALE');
        expect(stale.summaryLine).toContain('18.2h ago');
        expect(stale.summaryLine).toContain('bound 6h');

        for (const item of [unknown, absent]) {
            expect(item.status).toBe('UNKNOWN');
            expect(item.ageHours).toBeNull();
            expect(item.summaryLine).toContain('UNKNOWN');
            expect(item.summaryLine).not.toContain('0h');
            expect(item.summaryLine).not.toContain('nullh');
            expect(item.summaryLine).not.toContain('FRESH')
        }

        const {store} = createMemoryIssueStore();
        const result  = await evaluateWatchdog({
            auditResult: {
                scanned   : 1,
                snapshot  : {ageHours: null, ingestedAt: null, reason: 'no commit touches snapshot dir', source: 'git'},
                candidates: [{number: 19003, title: 'Whole grad', kind: 'graduated-open', graduationScope: 'whole', ageDays: 1}]
            },
            options: {now: NOW},
            deps   : {
                issueStore               : store,
                fetchLiveDiscussionStates: async () => new Map([
                    [19003, {found: true, number: 19003, title: 'Whole grad', closed: false, body: WHOLE_GRADUATION_BODY}]
                ])
            }
        });

        expect(result.alarmBody).toContain('UNKNOWN — no commit touches snapshot dir');
        expect(result.alarmBody).not.toContain('0h ago')
    });

    test('control: live-closed Discussion on GitHub never opens a false alarm from a stale snapshot', async () => {
        const {store, issues} = createMemoryIssueStore();
        const result          = await evaluateWatchdog({
            auditResult: {
                scanned   : 1,
                snapshot  : {ageHours: 48, ingestedAt: '2026-12-31T12:00:00Z', reason: null, source: 'git'},
                candidates: [{number: 17136, title: 'Already closed upstream', kind: 'graduated-open', graduationScope: 'whole', ageDays: 30}]
            },
            options: {now: NOW},
            deps   : {
                issueStore               : store,
                fetchLiveDiscussionStates: async () => new Map([
                    [17136, {found: true, number: 17136, title: 'Already closed upstream', closed: true, stateReason: 'RESOLVED'}]
                ])
            }
        });

        expect(result.plannedAction).toBe('noop');
        expect(result.actionableBreaches).toEqual([]);
        expect(result.closedOnGithub).toHaveLength(1);
        expect(issues).toHaveLength(0)
    });

    test('control: partial-track and partial-slice graduations (20680 / 21725 shapes) stay informational and never falsely escalate', async () => {
        const trustByLogin = new Map([
            ['neo-fable-mnemosyne', 'peer-trusted'],
            ['neo-gpt-euclid', 'peer-trusted']
        ]);
        const audited = auditDiscussions([
            {
                number   : 20680,
                title    : 'Progressive disclosure for MCP tools',
                author   : 'neo-fable-mnemosyne',
                category : 'Ideas',
                closed   : false,
                updatedAt: '2026-12-17T02:05:27Z',
                body     : PARTIAL_TRACK_BODY
            },
            {
                number   : 21725,
                title    : 'Finish CI on older PRs',
                author   : 'neo-gpt-euclid',
                category : 'Ideas',
                closed   : false,
                updatedAt: '2026-11-22T14:06:55Z',
                body     : PARTIAL_SLICE_BODY
            },
            {
                number   : 22999,
                title    : 'Untrusted contributor spoof',
                author   : 'external-unclassified',
                category : 'Ideas',
                closed   : false,
                updatedAt: '2026-12-28T00:00:00Z',
                body     : '[GRADUATED_TO_TICKET: #999]'
            }
        ], {now: NOW, staleDays: 90, trustByLogin});

        expect(audited.candidates.map(c => ({n: c.number, kind: c.kind, scope: c.graduationScope}))).toEqual([
            {n: 20680, kind: 'graduated-open', scope: 'partial'},
            {n: 21725, kind: 'graduated-open', scope: 'partial'}
        ]);

        const {store, issues} = createMemoryIssueStore();
        const result          = await evaluateWatchdog({
            auditResult: {...audited, snapshot: {ageHours: 1, ingestedAt: '2027-01-02T11:00:00Z', reason: null, source: 'git'}},
            options    : {now: NOW},
            deps       : {
                issueStore               : store,
                fetchLiveDiscussionStates: async () => new Map([
                    [20680, {found: true, number: 20680, title: 'Progressive disclosure for MCP tools', closed: false, body: PARTIAL_TRACK_BODY}],
                    [21725, {found: true, number: 21725, title: 'Finish CI on older PRs', closed: false, body: PARTIAL_SLICE_BODY}]
                ])
            }
        });

        expect(result.plannedAction).toBe('noop');
        expect(result.actionableBreaches).toEqual([]);
        expect(result.partialGraduations.map(item => item.number)).toEqual([20680, 21725]);
        expect(result.partialGraduations[0].remainingScopeSummary[0]).toContain('Tracks 2 and 3 keep this Discussion open');
        expect(result.partialGraduations[1].remainingScopeSummary[0]).toContain('other CI options remain in this discussion');
        expect(issues).toHaveLength(0)
    });

    test('lists partial graduations informatively beside a real whole-Discussion breach without conflating them', async () => {
        const {store} = createMemoryIssueStore();
        const result  = await evaluateWatchdog({
            auditResult: {
                scanned   : 2,
                snapshot  : {ageHours: 1, ingestedAt: '2027-01-02T11:00:00Z', reason: null, source: 'git'},
                candidates: [
                    {number: 20680, title: 'Partial track', kind: 'graduated-open', graduationScope: 'partial', ageDays: 10},
                    {number: 20999, title: 'Whole done', kind: 'graduated-open', graduationScope: 'whole', ageDays: 4}
                ]
            },
            options: {now: NOW},
            deps   : {
                issueStore               : store,
                fetchLiveDiscussionStates: async () => new Map([
                    [20680, {found: true, number: 20680, title: 'Partial track', closed: false, body: PARTIAL_TRACK_BODY}],
                    [20999, {found: true, number: 20999, title: 'Whole done', closed: false, body: WHOLE_GRADUATION_BODY}]
                ])
            }
        });

        expect(result.plannedAction).toBe('open');
        expect(result.actionableBreaches.map(item => item.number)).toEqual([20999]);
        expect(result.partialGraduations.map(item => item.number)).toEqual([20680]);
        expect(result.alarmBody).toContain('#20999');
        expect(result.alarmBody).toContain('Partial Graduations Observed (Informational — Not Escalated)');
        expect(result.alarmBody).toContain('#20680');
        expect(parseAlarmMarker(result.alarmBody).tracked).toEqual([20999])
    });

    test('fail-safe: live verification failure holds an open alarm and avoids opening an unverified alarm', async () => {
        const failingFetcher = async () => {
            throw new Error('GitHub GraphQL 502 Bad Gateway')
        };

        const openStore = createMemoryIssueStore([
            {
                number: 42,
                state : 'open',
                title : DEFAULT_ALARM_TITLE,
                body  : '<!-- neo-watchdog:discussion-lifecycle {"tracked":[19001],"drill":false} -->'
            }
        ]);

        const held = await evaluateWatchdog({
            auditResult: {scanned: 0, candidates: [], snapshot: {ageHours: null, ingestedAt: null, reason: 'stale', source: 'unavailable'}},
            options    : {now: NOW},
            deps       : {issueStore: openStore.store, fetchLiveDiscussionStates: failingFetcher}
        });

        expect(held.plannedAction).toBe('hold-unverified');
        expect(held.writesExecuted).toEqual([]);
        expect(openStore.issues[0].state).toBe('open');

        const emptyStore = createMemoryIssueStore();
        const unverified = await evaluateWatchdog({
            auditResult: {
                scanned   : 1,
                snapshot  : {ageHours: 1, ingestedAt: '2027-01-02T11:00:00Z', reason: null, source: 'git'},
                candidates: [{number: 19001, title: 'Candidate', kind: 'graduated-open', graduationScope: 'whole', ageDays: 1}]
            },
            options: {now: NOW},
            deps   : {issueStore: emptyStore.store, fetchLiveDiscussionStates: failingFetcher}
        });

        expect(unverified.plannedAction).toBe('noop-unverified');
        expect(unverified.writesExecuted).toEqual([]);
        expect(emptyStore.issues).toHaveLength(0)
    });

    test('a truncated snapshot missing a tracked Discussion does NOT falsely close the open alarm while GitHub still shows it open', async () => {
        const {store, issues} = createMemoryIssueStore([
            {
                number: 77,
                state : 'open',
                title : DEFAULT_ALARM_TITLE,
                body  : '<!-- neo-watchdog:discussion-lifecycle {"tracked":[19055],"drill":false} -->'
            }
        ]);

        const result = await evaluateWatchdog({
            auditResult: {
                scanned   : 0,
                snapshot  : {ageHours: 24, ingestedAt: '2027-01-01T12:00:00Z', reason: null, source: 'git'},
                candidates: []
            },
            options: {now: NOW},
            deps   : {
                issueStore               : store,
                fetchLiveDiscussionStates: async numbers => {
                    expect(numbers).toEqual([19055]);
                    return new Map([
                        [19055, {found: true, number: 19055, title: 'Still open upstream', closed: false, body: WHOLE_GRADUATION_BODY}]
                    ])
                }
            }
        });

        expect(result.plannedAction).toBe('update');
        expect(result.actionableBreaches.map(item => item.number)).toEqual([19055]);
        expect(issues[0].state).toBe('open')
    });

    test('stale-open and resolved-only-review never escalate into the standing alarm', async () => {
        const advisoryOnlyAudit = {
            scanned   : 3,
            snapshot  : {ageHours: 1, ingestedAt: '2027-01-02T11:00:00Z', reason: null, source: 'git'},
            candidates: [
                {number: 15194, title: 'Stale discussion', kind: 'stale-open', ageDays: 140},
                {number: 15195, title: 'Resolved only review', kind: 'resolved-only-review', ageDays: 12}
            ]
        };

        const freshStore = createMemoryIssueStore();
        const noopResult = await evaluateWatchdog({
            auditResult: advisoryOnlyAudit,
            options    : {now: NOW},
            deps       : {issueStore: freshStore.store}
        });

        expect(noopResult.plannedAction).toBe('noop');
        expect(noopResult.advisoryCounts).toEqual({'resolved-only-review': 1, 'stale-open': 1});
        expect(freshStore.issues).toHaveLength(0);

        const openStore = createMemoryIssueStore([
            {
                number: 88,
                state : 'open',
                title : DEFAULT_ALARM_TITLE,
                body  : '<!-- neo-watchdog:discussion-lifecycle {"tracked":[19001],"drill":false} -->'
            }
        ]);
        const closeResult = await evaluateWatchdog({
            auditResult: advisoryOnlyAudit,
            options    : {now: NOW},
            deps       : {
                issueStore               : openStore.store,
                fetchLiveDiscussionStates: async () => new Map([
                    [19001, {found: true, number: 19001, title: 'Resolved', closed: true, stateReason: 'RESOLVED'}]
                ])
            }
        });

        expect(closeResult.plannedAction).toBe('close');
        expect(openStore.issues[0].state).toBe('closed')
    });

    test('fails loud on present-but-unparseable env thresholds, booleans, repos, and conflicting drills', () => {
        expect(() => parseOptionalPositiveNumberEnv('abc', 6, 'MAX_SNAPSHOT_AGE_HOURS')).toThrow(/MAX_SNAPSHOT_AGE_HOURS/);
        expect(() => parseOptionalPositiveNumberEnv('0', 6, 'MAX_SNAPSHOT_AGE_HOURS')).toThrow(/MAX_SNAPSHOT_AGE_HOURS/);
        expect(() => parseOptionalPositiveNumberEnv('-4', 6, 'MAX_SNAPSHOT_AGE_HOURS')).toThrow(/MAX_SNAPSHOT_AGE_HOURS/);
        expect(() => parseOptionalPositiveNumberEnv('   ', 6, 'MAX_SNAPSHOT_AGE_HOURS')).toThrow(/MAX_SNAPSHOT_AGE_HOURS/);
        expect(parseOptionalPositiveNumberEnv('', 6, 'MAX_SNAPSHOT_AGE_HOURS')).toBe(6);
        expect(parseOptionalPositiveNumberEnv('12', 6, 'MAX_SNAPSHOT_AGE_HOURS')).toBe(12);

        expect(() => parseOptionalBooleanEnv('maybe', false, 'DRY_RUN')).toThrow(/DRY_RUN/);
        expect(parseOptionalBooleanEnv('true', false, 'DRY_RUN')).toBe(true);
        expect(parseOptionalBooleanEnv('false', true, 'DRY_RUN')).toBe(false);

        expect(() => parseArgs(['--force-breach', '--force-recovery'], {silent: true, env: {}})).toThrow(/mutually exclusive/);
        expect(() => parseArgs(['--alarm-repo', 'bad-repo'], {silent: true, env: {}})).toThrow(/owner\/repo/);
        expect(() => parseArgs([], {silent: true, env: {MAX_SNAPSHOT_AGE_HOURS: 'not-a-number'}})).toThrow(/MAX_SNAPSHOT_AGE_HOURS/)
    });

    test('read-only GraphQL fetcher batches queries, tolerates NOT_FOUND, and never issues mutations', async () => {
        const queryDoc = buildLiveDiscussionStatesQuery([20680, 21725]);

        expect(queryDoc).toContain('query LiveDiscussionStates');
        expect(queryDoc).not.toMatch(/\bmutation\b/i);

        let   capturedBody = null;
        const fetcher      = createGithubGraphqlDiscussionStateFetcher({
            token  : 'test-token',
            fetchFn: async (url, init) => {
                expect(url).toBe('https://api.github.com/graphql');
                capturedBody = JSON.parse(init.body);
                return {
                    ok  : true,
                    json: async () => ({
                        data: {
                            repository: {
                                d20680: {number: 20680, title: 'T1', url: 'https://github.com/neomjs/neo/discussions/20680', closed: false, stateReason: null, updatedAt: '2026-12-17T00:00:00Z', body: PARTIAL_TRACK_BODY},
                                d99999: null
                            }
                        },
                        errors: [{type: 'NOT_FOUND', message: 'Could not resolve to a Discussion'}]
                    })
                }
            }
        });

        const states = await fetcher([20680, 99999], {owner: 'neomjs', repo: 'neo'});

        expect(capturedBody.variables).toEqual({owner: 'neomjs', repo: 'neo'});
        expect(states.get(20680)).toMatchObject({found: true, closed: false});
        expect(states.get(99999)).toMatchObject({found: false, closed: false});

        const issueStore = createGithubIssueAlarmStore({owner: 'neomjs', repo: 'neo-agent-brain', token: 'test-token'});
        expect(Object.keys(issueStore).sort()).toEqual([
            'closeAlarm',
            'commentOnAlarm',
            'createAlarm',
            'listOpenAlarms',
            'updateAlarm'
        ])
    });

    test('scheduled workflow mechanically enforces read-only Discussions permissions and required inputs', async () => {
        const workflowPath = path.resolve(process.cwd(), '.github/workflows/discussion-lifecycle-watchdog.yml');
        const doc          = yaml.load(await fs.readFile(workflowPath, 'utf8'));
        const triggers     = doc.on ?? doc[true];
        const inputs       = triggers.workflow_dispatch.inputs;

        expect(triggers.schedule).toHaveLength(1);
        expect(Object.keys(inputs).sort()).toEqual([
            'dryRun',
            'forceBreach',
            'forceRecovery',
            'maxSnapshotAgeHours'
        ]);
        expect(inputs.dryRun.default).toBe(true);
        expect(parseOptionalBooleanEnv('', false, 'DRY_RUN')).toBe(false);
        expect(doc.concurrency).toEqual({
            group               : 'discussion-lifecycle-watchdog',
            'cancel-in-progress': false
        });
        expect(doc.permissions).toEqual({
            contents: 'read',
            issues  : 'write'
        });
        expect(doc.permissions.discussions).toBeUndefined();

        const corpusStep = doc.jobs.watchdog.steps.find(step => step.with?.repository === 'neomjs/github-content-sync');
        expect(corpusStep).toBeTruthy();
        expect(corpusStep.with['fetch-depth']).toBe(0)
    });

    test('CLI --self-test and --fixture --dry-run exit cleanly', async ({}, testInfo) => {
        const selfTestOut = execFileSync(process.execPath, [
            '--import', './test/playwright/configTemplateResolver.mjs',
            'ai/scripts/diagnostics/discussionLifecycleWatchdog.mjs',
            '--self-test'
        ], {encoding: 'utf8'});

        expect(selfTestOut).toContain('self-test PASS');

        const fixturePath = testInfo.outputPath('fixture.json');
        await fs.writeFile(fixturePath, JSON.stringify([
            {
                number                         : 501,
                title                          : 'Fixture whole graduation',
                category                       : 'Ideas',
                closed                         : false,
                updatedAt                      : '2026-12-20T00:00:00Z',
                routingDispositionSchemaVersion: 'discussion-routing-disposition.v1',
                routingDisposition             : 'terminal',
                routingDispositionReason       : 'graduated-to-ticket',
                routingDispositionEvidence     : ['marker:GRADUATED_TO_TICKET'],
                body                           : WHOLE_GRADUATION_BODY
            }
        ]));

        const dryOut = JSON.parse(execFileSync(process.execPath, [
            '--import', './test/playwright/configTemplateResolver.mjs',
            'ai/scripts/diagnostics/discussionLifecycleWatchdog.mjs',
            '--fixture', fixturePath,
            '--dry-run',
            '--json'
        ], {encoding: 'utf8', env: {...process.env, GITHUB_TOKEN: ''}}));

        expect(dryOut.plannedAction).toBe('open');
        expect(dryOut.dryRun).toBe(true);
        expect(dryOut.writesExecuted).toEqual([]);
        expect(dryOut.snapshotFreshness.status).toBe('UNKNOWN')
    });
});
