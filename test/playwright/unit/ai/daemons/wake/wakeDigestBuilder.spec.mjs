import {test, expect}                                       from '@playwright/test';
import {buildWakeDigest, formatOwnOpenWork}                  from '../../../../../../ai/daemons/wake/wakeDigestBuilder.mjs';
import {openWorkPublicationOf}                               from '../../../../../../ai/services/fleet/wireFleetOpenWorkCopy.mjs';
import {ownOpenWorkOf, resetOpenWorkCopy, writeOpenWorkCopy} from '../../../../../../ai/services/memory-core/openWorkCopyStore.mjs';
import {
    WAKE_DEFER_DIRECTIVE,
    WAKE_LANE_DIRECTIVE
} from '../../../../../../ai/daemons/wake/wakeLaneDirective.mjs';

// Event shapes consumed by `buildWakeDigest` (`wakeDigestBuilder.mjs`):
// message carries `sentAt`, task carries `lastModifiedAt`, permission and heartbeat carry no clock.
const msg = (subject, sentAt, extra = {}) => ({
    type: 'message', messageId: `M-${subject}`, from: '@bob', subject, priority: 'normal', sentAt, logId: 1, ...extra
});

const task = (newState, lastModifiedAt, extra = {}) => ({
    type               : 'task',
    sourceEventId      : `E-${newState}-${lastModifiedAt}`,
    taskId             : 'TASK:1',
    previousState      : 'Submitted',
    newState,
    originator         : '@bob',
    assignee           : '@alice',
    assignmentAuthority: 'memory-core.v1',
    lastModifiedAt,
    logId              : 1,
    ...extra
});

const permission = (scope, grantedBy = '@bob') => ({type: 'permission', scope, grantedBy, logId: 1});

const heartbeat = (logId, summary = null) => ({type: 'heartbeat', targetIdentity: '@alice', pulseId: `P${logId}`, summary, logId});

const FRESH = '2026-08-01T11:21:47.000Z',
      STALE = '2026-07-31T23:04:46.000Z';

/**
 * @summary The daemon digest's per-bucket "latest" selection, pinned at the pure seam.
 *
 * The daemon queue is arrival-ordered, and both the live-flush and retry-union paths rebuild
 * digests over arrays that projection replay can deliver out of order. "latest" is the pointer
 * the woken agent reads first; each bucket must claim only the recency its event shape can
 * prove — messages by `sentAt`, tasks by `lastModifiedAt`, clock-less buckets by position.
 */
test.describe('ai/daemons/wake/wakeDigestBuilder', () => {

    test('an out-of-order message queue names the freshest sentAt as latest, not the last arrival', () => {
        // The replay shape: the fresh message was queued FIRST, then a replay batch of stale
        // backlog events — position would point "latest" at the backlog.
        const digest = buildWakeDigest('@alice', {
            messages: [msg('the fresh 11:21 message', FRESH), msg('stale replay 1', STALE), msg('stale replay 2', STALE)]
        });

        expect(digest).toContain('latest: "the fresh 11:21 message" from @bob');
        expect(digest).toContain('3 message events')
    });

    test('equal sentAt timestamps keep the last-enqueued message (no same-instant drift)', () => {
        const digest = buildWakeDigest('@alice', {
            messages: [msg('first', FRESH), msg('second', FRESH)]
        });

        expect(digest).toContain('latest: "second" from @bob')
    });

    test('clock-less messages fall back to arrival position', () => {
        const digest = buildWakeDigest('@alice', {
            messages: [msg('first-no-clock', undefined), msg('second-no-clock', undefined)]
        });

        expect(digest).toContain('latest: "second-no-clock" from @bob')
    });

    test('a clocked message outranks a clock-less later arrival', () => {
        const digest = buildWakeDigest('@alice', {
            messages: [msg('clocked', FRESH), msg('clock-less', undefined)]
        });

        expect(digest).toContain('latest: "clocked" from @bob')
    });

    test('an out-of-order task queue names the freshest lastModifiedAt transition as latest', () => {
        const digest = buildWakeDigest('@alice', {
            tasks: [task('Working', FRESH), task('Submitted', STALE)]
        });

        expect(digest).toContain('latest: Working on task TASK:1');
        expect(digest).toContain('2 task transitions')
    });

    test('permission grants keep arrival position (no clock on the daemon event shape)', () => {
        const digest = buildWakeDigest('@alice', {
            permissions: [permission('CAN_REVIEW'), permission('CAN_MERGE')]
        });

        expect(digest).toContain('latest: CAN_MERGE by @bob')
    });

    test('heartbeat pulses keep arrival position and still render the GitHub summary echo', () => {
        const summary = {
            source: 'github-notification',
            latest: {reason: 'review_requested', title: 'feat: x', url: 'https://example.com/pr/1', pullRequest: {number: 1, state: 'OPEN'}}
        };

        const digest = buildWakeDigest('@alice', {
            heartbeats: [heartbeat(41), heartbeat(42, summary)]
        });

        expect(digest).toContain('latest GraphLog: 42');
        expect(digest).toContain('latest GitHub review_requested: "feat: x"');
        expect(digest).toContain('[PR #1: OPEN]')
    });

    test('the retry-union concat (stale failure events before fresh ones) still names the fresh message', () => {
        // The retry path merges the failed delivery's events with the next flush's events by
        // CONCAT — first-failure events first — so the union is not arrival-sorted by design.
        const union = [msg('from the first failed flush', FRESH), msg('stale backlog row', STALE)];

        const digest = buildWakeDigest('@alice', {messages: union});

        expect(digest).toContain('latest: "from the first failed flush" from @bob')
    });

    test('priority header, divergent-latest suffix, and lane-directive gating survive the extraction', () => {
        const mixed = buildWakeDigest('@alice', {
            messages: [msg('urgent thing', STALE, {priority: 'high'}), msg('routine thing', FRESH, {priority: 'low'})]
        });

        // Header keeps the HIGHEST coalesced priority; the freshest message is weaker → suffix.
        expect(mixed).toContain('[WAKE][priority:high]');
        expect(mixed).toContain('latest: "routine thing" from @bob, latest priority: low');
        expect(mixed).not.toContain(WAKE_LANE_DIRECTIVE);
        expect(mixed).not.toContain(WAKE_DEFER_DIRECTIVE);

        const pureHeartbeat = buildWakeDigest('@alice', {heartbeats: [heartbeat(7)]});

        expect(pureHeartbeat).toContain(WAKE_LANE_DIRECTIVE);

        // an idle-out nudge without its own next action falls back to the plan's next step
        const nudge = buildWakeDigest('@alice', {heartbeats: [heartbeat(8, {source: 'idle-out-nudge', reason: 'idle'})]});

        expect(nudge).toContain('idle-out nudge — idle; next: take the plan\'s next step');

        // a nudge that carries the seat's own lane-state line and the sunset rule prints both
        const rich = buildWakeDigest('@alice', {heartbeats: [heartbeat(9, {
            source    : 'idle-out-nudge',
            reason    : 'idle: 34 min since the last known activity',
            nextAction: 'run /post-review-pickup',
            laneState : 'lane-state: next-lane (#1380)',
            sunsetRule: 'sunset at or below 200k tokens of context; wakes defer above 250k'
        })]});

        expect(rich).toContain('idle-out nudge — idle: 34 min since the last known activity; next: run /post-review-pickup; ' +
            'your last lane-state: next-lane (#1380); sunset at or below 200k tokens of context; wakes defer above 250k');
    });

    test('a normal or low content digest ends with the own-lane-first directive; high and pure heartbeats keep theirs (#1628)', () => {
        const deferred = {
            normal    : buildWakeDigest('@alice', {messages: [msg('review this', FRESH)]}),
            low       : buildWakeDigest('@alice', {messages: [msg('fyi', FRESH, {priority: 'low'})]}),
            task      : buildWakeDigest('@alice', {tasks: [task('Working', FRESH)]}),
            permission: buildWakeDigest('@alice', {permissions: [permission('repo:write')]}),
            mixed     : buildWakeDigest('@alice', {messages: [msg('review this', FRESH)], heartbeats: [heartbeat(3)]})
        };

        for (const [name, digest] of Object.entries(deferred)) {
            expect(digest.endsWith(`\n\n${WAKE_DEFER_DIRECTIVE}`), name).toBe(true);
            expect(digest, name).not.toContain(WAKE_LANE_DIRECTIVE);
        }

        const high = buildWakeDigest('@alice', {messages: [msg('stop and fix', FRESH, {priority: 'high'})]});

        expect(high).not.toContain(WAKE_DEFER_DIRECTIVE);
        expect(high).not.toContain(WAKE_LANE_DIRECTIVE);

        const pureHeartbeat = buildWakeDigest('@alice', {heartbeats: [heartbeat(4)]});

        expect(pureHeartbeat.endsWith(`\n\n${WAKE_LANE_DIRECTIVE}`)).toBe(true);
        expect(pureHeartbeat).not.toContain(WAKE_DEFER_DIRECTIVE);
    });

    test('while an open P0 binds the seat, every digest ends with it and names no other work', () => {
        const
            idle    = heartbeat(5, {source: 'idle-out-nudge', reason: 'idle: 34 min', nextAction: 'run /post-review-pickup', laneState: 'lane-state: next-lane (#1380)'}),
            context = {
                openWork: {state: 'ok', observedAt: FRESH, coverage: 'complete', authored: [{repo: 'acme/app', number: 7, title: 'a fix', holder: {role: 'author', kind: 'repair-ci'}}], reviewing: []},
                p0      : {id: 'p0-fire', item: 'the fire\n   in the hall'}
            },
            ending  = '\n\nDirective — an open P0 binds you: the fire in the hall (row p0-fire). Nothing else comes before it, and only the operator closes it.';

        for (const [name, events] of Object.entries({
            high  : {messages: [msg('stop and fix', FRESH, {priority: 'high'})]},
            idle  : {heartbeats: [idle]},
            normal: {messages: [msg('review this', FRESH)], heartbeats: [idle]}
        })) {
            const digest = buildWakeDigest('@alice', events, context);

            expect(digest.endsWith(ending), name).toBe(true);
            for (const other of [WAKE_DEFER_DIRECTIVE, WAKE_LANE_DIRECTIVE, 'next:', 'lane-state', 'Your open work', 'acme/app']) expect(digest, name).not.toContain(other)
        }

        expect(buildWakeDigest('@alice', {heartbeats: [idle]}, context)).toContain('idle-out nudge — idle: 34 min')
    });
});

test.describe('wakeDigestBuilder — the recipient\'s own open work (#762)', () => {
    const
        events = {messages: [msg('review this', FRESH)]},
        pr     = (number, extra = {}) => ({repo: 'acme/app', number, title: `change ${number}`, ci: 'green', verdict: 'APPROVED', stale: false,
            holder: {role: 'operator', kind: null}, ...extra}),
        work   = (extra = {}) => ({state: 'ok', observedAt: '2026-11-13T06:00:00.000Z', coverage: 'complete', reason: null,
            authored: [], reviewing: [], authoredComplete: true, unobserved: 0, ...extra});

    test('the push path passes no open work, and its digest is unchanged', () => {
        expect(buildWakeDigest('@alice', events, {})).toBe(buildWakeDigest('@alice', events));
        expect(formatOwnOpenWork(null)).toBe('');
        expect(buildWakeDigest('@alice', events)).not.toContain('Your open work')
    });

    test('a fresh copy names the open pull requests and requested reviews, then the directive', () => {
        const digest = buildWakeDigest('@alice', events, {openWork: work({
            authored : [pr(7), pr(8, {ci: 'red', verdict: null, stale: true, holder: {role: 'author', kind: 'repair-ci'}})],
            reviewing: [pr(9, {title: null})]
        })});

        expect(digest).toContain('\n\nYour open work (as of 2026-11-13T06:00:00.000Z):\n' +
            '- your PR acme/app#7 "change 7": CI green, APPROVED; next: operator\n' +
            '- your PR acme/app#8 "change 8" (stale): CI red; next: author (repair-ci)\n' +
            '- review requested of you: acme/app#9');
        expect(digest.endsWith(`\n\n${WAKE_DEFER_DIRECTIVE}`), 'the directive stays last').toBe(true)
    });

    test('no work, a long list, a stale or partial copy each say what they are', () => {
        expect(formatOwnOpenWork(work())).toBe('\n\nYour open work (as of 2026-11-13T06:00:00.000Z): no open pull request of yours and no review requested of you.');
        expect(formatOwnOpenWork(work({authored: Array.from({length: 7}, (_, i) => pr(i + 1))}))).toContain('- your PR acme/app#5 "change 5"');
        expect(formatOwnOpenWork(work({authored: Array.from({length: 7}, (_, i) => pr(i + 1))}))).toMatch(/- and 2 more$/);
        expect(formatOwnOpenWork(work({state: 'stale'}))).toContain('(as of 2026-11-13T06:00:00.000Z, stale since 2026-11-13T06:00:00.000Z)');
        expect(formatOwnOpenWork(work({coverage: 'partial', reason: 'one seat unread'}))).toContain(', partial: one seat unread):')
    });

    test('an incomplete empty copy cannot clear the recipient’s queue', () => {
        for (const gap of [
            {coverage: 'partial'}, {state: 'stale'}, {coverage: 'stale'}, {coverage: undefined},
            {authoredComplete: false}, {authoredComplete: null}, {unobserved: 1}, {unobserved: null}
        ]) {
            const digest = buildWakeDigest('@alice', events, {openWork: work(gap)});

            expect(digest).toContain('current work could not be verified');
            expect(digest).not.toContain('no open pull request');
            expect(digest.endsWith(WAKE_DEFER_DIRECTIVE)).toBe(true)
        }
    });

    test('a disputed review survives publication as uncertain, then expires without an all-clear', () => {
        const
            now      = () => Date.parse(FRESH),
            digestOf = (observedAt, headDisputed) => {
                const
                    row  = {...pr(7), head: 'a1', observedAt, headDisputed, partial: headDisputed,
                        owner: {kind: 'seat', seat: '@bob'}, requested: ['@alice'], opinions: [], reviews: [], mergeable: 'MERGEABLE'},
                    copy = openWorkPublicationOf({
                        coverage: headDisputed ? 'partial' : 'complete', observedAt: FRESH,
                        seatReads: {'@alice': {observedAt: FRESH}}, snapshot: {rows: {'acme/app#7': row}}
                    }, {now});

                writeOpenWorkCopy('@publisher', copy, {isAgent: () => true, now: now()});
                return buildWakeDigest('@alice', events, {openWork: ownOpenWorkOf('@alice', {now: now()})})
            };

        resetOpenWorkCopy();
        try {
            expect(digestOf(FRESH, false)).toContain('review requested of you: acme/app#7');
            expect(digestOf(FRESH, true)).toContain('next action unknown');
            const uncertain = digestOf('2026-08-01T11:15:00Z', true);
            expect(uncertain).toContain('acme/app#7 "change 7" (stale)');
            expect(uncertain).toContain('next action unknown');
            expect(uncertain).not.toContain('review requested of you');
            expect(digestOf(STALE, true)).toContain('current work could not be verified')
        } finally {
            resetOpenWorkCopy()
        }
    });

    test('an unavailable or untracked copy is named as such, never as no work', () => {
        expect(formatOwnOpenWork({state: 'unavailable', observedAt: null, reason: 'no open-work copy has reached this plane yet'}))
            .toBe('\n\nYour open work: unavailable (no open-work copy has reached this plane yet).');
        expect(formatOwnOpenWork({state: 'untracked', observedAt: null, reason: 'the open-work copy does not track @alice'}))
            .toBe('\n\nYour open work: untracked (the open-work copy does not track @alice).')
    })
});
