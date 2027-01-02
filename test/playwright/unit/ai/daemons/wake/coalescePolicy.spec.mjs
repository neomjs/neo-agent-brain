import {test, expect} from '@playwright/test';
import {
    COALESCE_HARD_CAP_MS,
    computeFlushDelayMs,
    computeFlushHoldMs,
    computeUrgentFlushDelayMs,
    computeUrgentFlushHoldMs,
    groupWakeEventsByBucket,
    isMessageWakeFresh,
    isOpenWorkWakeSuperseded,
    isPullDigestDue,
    isUrgentWakeEnvelope,
    isUrgentWakeEvent,
    MESSAGE_WAKE_MAX_AGE_MS,
    parseOpenWorkWakeIdentity,
    partitionSupersededOpenWorkWakes,
    POST_FLUSH_REFRACTORY_MS,
    resolveCoalesceWindowMs
} from '../../../../../../ai/services/memory-core/wakeCoalescePolicy.mjs';
import {match as matchWakeTrigger} from '../../../../../../ai/services/memory-core/heartbeatPulseEvaluator.mjs';

/**
 * @summary The wake-coalescing policy, pinned at the pure seam.
 *
 * Every witness maps to a ticket AC: override-else-default window resolution with the pre-existing
 * clamp semantics, the rolling window whose t=0/100/170s arrivals converge on ONE flush at the
 * hard cap, the post-flush refractory that keeps a just-flushed seat from re-waking at
 * just-outside-window spacing, cap-beats-refractory (worst-case latency is a guarantee, the
 * refractory only a floor), and the explicit-immediate exemption (`windowMs === 0` bypasses both).
 */
test.describe('ai/services/memory-core/wakeCoalescePolicy', () => {
    const T0 = 1_000_000;

    test.describe('resolveCoalesceWindowMs — override-else-default with the landed clamp', () => {
        test('a per-subscription override wins over the config default', () => {
            expect(resolveCoalesceWindowMs({overrideSeconds: 30, defaultSeconds: 150})).toBe(30_000)
        });

        test('undefined and null overrides fall through to the default (the pre-existing ?? semantics)', () => {
            expect(resolveCoalesceWindowMs({overrideSeconds: undefined, defaultSeconds: 150})).toBe(150_000);
            expect(resolveCoalesceWindowMs({overrideSeconds: null,      defaultSeconds: 150})).toBe(150_000)
        });

        test('the clamp bounds both ends: the hard cap above, zero below — and explicit 0 survives as 0', () => {
            expect(resolveCoalesceWindowMs({overrideSeconds: 900, defaultSeconds: 150})).toBe(COALESCE_HARD_CAP_MS);
            expect(resolveCoalesceWindowMs({overrideSeconds: 450, defaultSeconds: 150})).toBe(450_000);
            expect(resolveCoalesceWindowMs({overrideSeconds: 450, defaultSeconds: 150, capMs: 300_000})).toBe(300_000);
            expect(resolveCoalesceWindowMs({overrideSeconds: -5,  defaultSeconds: 150})).toBe(0);
            expect(resolveCoalesceWindowMs({overrideSeconds: 0,   defaultSeconds: 150})).toBe(0)
        })
    });

    test.describe('computeFlushDelayMs — rolling window with the hard cap', () => {
        test('rolling events across the 150s window converge on ONE flush at the 600s cap', () => {
            const windowMs = 150_000, firstQueuedAt = T0;

            // each queued event re-arms; the previous timer is replaced, so the LAST delay decides
            const d1 = computeFlushDelayMs({now: T0,           windowMs, firstQueuedAt});
            const d2 = computeFlushDelayMs({now: T0 + 140_000, windowMs, firstQueuedAt});
            const d3 = computeFlushDelayMs({now: T0 + 280_000, windowMs, firstQueuedAt});
            const d4 = computeFlushDelayMs({now: T0 + 420_000, windowMs, firstQueuedAt});
            const d5 = computeFlushDelayMs({now: T0 + 520_000, windowMs, firstQueuedAt});

            expect(d1).toBe(150_000);                    // quiet would flush at t+150s
            expect(d2).toBe(150_000);                    // rolled: would flush at t+290s
            expect(d3).toBe(150_000);                    // rolled: would flush at t+430s
            expect(d4).toBe(150_000);                    // rolled: would flush at t+570s
            expect(d5).toBe(80_000);                     // cap-bounded: fires exactly at t+600s
            expect(T0 + 520_000 + d5).toBe(firstQueuedAt + COALESCE_HARD_CAP_MS)
        });

        test('a quiet stream flushes at exactly the window', () => {
            expect(computeFlushDelayMs({now: T0, windowMs: 150_000, firstQueuedAt: T0})).toBe(150_000)
        });

        test('the cap fully elapsed returns 0 — flush now, never negative', () => {
            expect(computeFlushDelayMs({now: T0 + 700_000, windowMs: 150_000, firstQueuedAt: T0})).toBe(0)
        })
    });

    test.describe('computeFlushDelayMs — post-flush refractory', () => {
        test('an event 10s after a delivered flush does NOT arm an immediate wake: the refractory floor holds a short window out', () => {
            const delay = computeFlushDelayMs({
                now          : T0 + 10_000,
                windowMs     : 30_000,          // short per-subscription override — where the floor is visible
                firstQueuedAt: T0 + 10_000,
                lastFlushAt  : T0
            });

            expect(delay).toBe(POST_FLUSH_REFRACTORY_MS - 10_000)   // held to the refractory boundary
        });

        test('follow-ups 2–5m after a delivered flush fold into ONE flush at the 600s refractory boundary while isolated wakes stay 150s (ADR 0002 §6.4.1.2)', () => {
            const windowMs = 150_000;

            // Follow-up at +2m and +5m after confirmed flush at T0 both target T0 + 600s
            const dFirst  = computeFlushDelayMs({now: T0 + 120_000, windowMs, firstQueuedAt: T0 + 120_000, lastFlushAt: T0});
            const dSecond = computeFlushDelayMs({now: T0 + 300_000, windowMs, firstQueuedAt: T0 + 120_000, lastFlushAt: T0});

            expect(T0 + 120_000 + dFirst).toBe(T0 + 600_000);
            expect(T0 + 300_000 + dSecond).toBe(T0 + 600_000);

            // Isolated wake after > 10m quiet still fires in 150s
            expect(computeFlushDelayMs({now: T0 + 601_000, windowMs, firstQueuedAt: T0 + 601_000, lastFlushAt: T0})).toBe(150_000)
        });

        test('the refractory is a floor, not additive: a window already longer than the remaining refractory dominates', () => {
            expect(computeFlushDelayMs({
                now          : T0 + 500_000,    // 100s of 600s refractory left < 150s window
                windowMs     : 150_000,
                firstQueuedAt: T0 + 500_000,
                lastFlushAt  : T0
            })).toBe(150_000)
        });

        test('an old flush (beyond the refractory) contributes nothing', () => {
            expect(computeFlushDelayMs({
                now          : T0,
                windowMs     : 150_000,
                firstQueuedAt: T0,
                lastFlushAt  : T0 - POST_FLUSH_REFRACTORY_MS - 1
            })).toBe(150_000)
        });

        test('the cap BEATS the refractory: worst-case latency is the guarantee, the floor yields', () => {
            const delay = computeFlushDelayMs({
                now          : T0 + 590_000,     // 10s of 600s cap left
                windowMs     : 150_000,
                firstQueuedAt: T0,
                lastFlushAt  : T0 + 580_000      // refractory would want 590s more
            });

            expect(delay).toBe(10_000)
        })
    });

    test('windowMs === 0 is the explicit-immediate contract: refractory and cap both ignored', () => {
        expect(computeFlushDelayMs({
            now          : T0,
            windowMs     : 0,
            firstQueuedAt: T0 - 999_999,        // cap long passed
            lastFlushAt  : T0                   // refractory at its freshest
        })).toBe(0)
    });

    test.describe('computeFlushHoldMs — the flush-time refractory gate', () => {
        test('a flush firing right after a confirmed delivery is held to the refractory boundary', () => {
            expect(computeFlushHoldMs({
                now          : T0 + 10_000,
                windowMs     : 150_000,
                firstQueuedAt: T0 + 5_000,
                lastFlushAt  : T0
            })).toBe(POST_FLUSH_REFRACTORY_MS - 10_000)
        });

        test('no confirmed delivery, or one beyond the refractory, holds nothing', () => {
            expect(computeFlushHoldMs({now: T0, windowMs: 150_000, firstQueuedAt: T0})).toBe(0);
            expect(computeFlushHoldMs({
                now          : T0,
                windowMs     : 150_000,
                firstQueuedAt: T0,
                lastFlushAt  : T0 - POST_FLUSH_REFRACTORY_MS - 1
            })).toBe(0)
        });

        test('the cap beats the hold: a queue at its latency bound flushes despite an active refractory', () => {
            expect(computeFlushHoldMs({
                now          : T0 + 595_000,     // 5s of 600s cap left on this queue
                windowMs     : 150_000,
                firstQueuedAt: T0,
                lastFlushAt  : T0 + 590_000      // refractory wants 595s more
            })).toBe(5_000)
        });

        test('explicit-immediate subscriptions are exempt from the hold gate too', () => {
            expect(computeFlushHoldMs({
                now          : T0,
                windowMs     : 0,
                firstQueuedAt: T0 - 999_999,
                lastFlushAt  : T0
            })).toBe(0)
        });

        test('the mechanism constants are injectable parameters with the module constants as defaults', () => {
            expect(computeFlushHoldMs({
                now          : T0 + 500,
                windowMs     : 2_000,
                firstQueuedAt: T0 + 500,
                lastFlushAt  : T0,
                refractoryMs : 1_500
            })).toBe(1_000);
            expect(computeFlushDelayMs({
                now          : T0 + 3_000,
                windowMs     : 2_000,
                firstQueuedAt: T0,
                capMs        : 4_000
            })).toBe(1_000)
        })
    });

    test('constants sanity: 600s defaults keep the refractory within the hard cap (ADR 0002 §6.4.1.2)', () => {
        expect(COALESCE_HARD_CAP_MS).toBe(600_000);
        expect(POST_FLUSH_REFRACTORY_MS).toBe(600_000);
        expect(POST_FLUSH_REFRACTORY_MS).toBeGreaterThan(0);
        expect(POST_FLUSH_REFRACTORY_MS).toBeLessThanOrEqual(COALESCE_HARD_CAP_MS)
    })

    test.describe('isMessageWakeFresh — canonical mailbox age is the wake eligibility authority', () => {
        test('accepts canonical timestamps through the closed one-hour boundary', () => {
            expect(isMessageWakeFresh({
                now   : T0,
                sentAt: new Date(T0).toISOString()
            })).toBe(true);
            expect(isMessageWakeFresh({
                now   : T0,
                sentAt: new Date(T0 - MESSAGE_WAKE_MAX_AGE_MS).toISOString()
            })).toBe(true)
        });

        test('rejects messages beyond the horizon instead of promoting replay age to live urgency', () => {
            expect(isMessageWakeFresh({
                now   : T0,
                sentAt: new Date(T0 - MESSAGE_WAKE_MAX_AGE_MS - 1).toISOString()
            })).toBe(false)
        });

        test('fails closed for missing, invalid, numeric, and future timestamps', () => {
            expect(isMessageWakeFresh({now: T0})).toBe(false);
            expect(isMessageWakeFresh({now: T0, sentAt: 'not-an-iso-timestamp'})).toBe(false);
            expect(isMessageWakeFresh({now: T0, sentAt: T0})).toBe(false);
            expect(isMessageWakeFresh({
                now   : T0,
                sentAt: new Date(T0 + 1).toISOString()
            })).toBe(false)
        })
    });

    test.describe('urgent wake qualification and scheduling', () => {
        test('isUrgentWakeEvent admits only fresh high-priority sent_to_me events', () => {
            const freshIso = new Date(T0 - 5_000).toISOString(),
                  staleIso = new Date(T0 - MESSAGE_WAKE_MAX_AGE_MS - 1).toISOString();

            expect(isUrgentWakeEvent({
                eventType: 'wake/sent_to_me',
                payload  : {messageId: 'M-1', priority: 'high', sentAt: freshIso}
            }, T0)).toBe(true);

            expect(isUrgentWakeEvent({
                eventType: 'wake/sent_to_me',
                payload  : {messageId: 'M-2', priority: 'normal', sentAt: freshIso}
            }, T0)).toBe(false);

            expect(isUrgentWakeEvent({
                eventType: 'wake/sent_to_me',
                payload  : {messageId: 'M-4', priority: 'high', sentAt: staleIso}
            }, T0)).toBe(false);

            expect(isUrgentWakeEvent({
                eventType: 'wake/task_state_changed',
                payload  : {taskId: 'T-1', priority: 'high', sentAt: freshIso}
            }, T0)).toBe(false);

            // Standalone legacy daemon flat message shape
            expect(isUrgentWakeEvent({type: 'message', messageId: 'M-5', priority: 'high',   sentAt: freshIso}, T0)).toBe(true);
            expect(isUrgentWakeEvent({type: 'message', messageId: 'M-6', priority: 'normal', sentAt: freshIso}, T0)).toBe(false);
            expect(isUrgentWakeEvent({type: 'message', messageId: 'M-7', priority: 'high',   sentAt: staleIso}, T0)).toBe(false);
            expect(isUrgentWakeEvent({type: 'task',    taskId   : 'T-2', priority: 'high',   sentAt: freshIso}, T0)).toBe(false)
        });

        test('isUrgentWakeEnvelope validates urgent wake/digest envelopes and rejects stale or ordinary digests', () => {
            const freshIso = new Date(T0 - 1_000).toISOString(),
                  staleIso = new Date(T0 - MESSAGE_WAKE_MAX_AGE_MS - 1).toISOString();

            expect(isUrgentWakeEnvelope({
                eventType: 'wake/digest',
                payload  : {
                    breakdown: {sent_to_me: {count: 1, highestPriority: 'high', latest: {priority: 'high', sentAt: freshIso}}}
                }
            }, T0)).toBe(true);

            expect(isUrgentWakeEnvelope({
                eventType: 'wake/digest',
                payload  : {
                    breakdown: {sent_to_me: {count: 1, highestPriority: 'normal', latest: {priority: 'normal', sentAt: freshIso}}}
                }
            }, T0)).toBe(false);

            expect(isUrgentWakeEnvelope({
                eventType: 'wake/digest',
                payload  : {
                    breakdown: {sent_to_me: {count: 1, highestPriority: 'high', latest: {priority: 'high', sentAt: staleIso}}}
                }
            }, T0)).toBe(false);
        });

        test('computeUrgentFlushDelayMs and computeUrgentFlushHoldMs bypass ordinary debounce while honoring caller-supplied leaves', () => {
            expect(computeUrgentFlushDelayMs({
                now                : T0,
                windowMs           : 150_000,
                firstUrgentQueuedAt: T0,
                lastUrgentFlushAt  : 0,
                urgentWindowMs     : 50,
                urgentRefractoryMs : 5_000
            })).toBe(50);

            expect(computeUrgentFlushDelayMs({
                now                : T0 + 1_000,
                windowMs           : 150_000,
                firstUrgentQueuedAt: T0 + 1_000,
                lastUrgentFlushAt  : T0,
                urgentWindowMs     : 50,
                urgentRefractoryMs : 5_000
            })).toBe(4_000);

            expect(computeUrgentFlushDelayMs({
                now                : T0 + 1_000,
                windowMs           : 150_000,
                firstUrgentQueuedAt: T0 + 1_000,
                lastUrgentFlushAt  : T0,
                urgentWindowMs     : 120,
                urgentRefractoryMs : 9_000
            })).toBe(8_000);

            expect(computeUrgentFlushHoldMs({
                now                : T0 + 1_500,
                windowMs           : 150_000,
                firstUrgentQueuedAt: T0 + 1_000,
                lastUrgentFlushAt  : T0,
                urgentRefractoryMs : 5_000
            })).toBe(3_500);

            expect(computeUrgentFlushDelayMs({
                now                : T0,
                windowMs           : 0,
                firstUrgentQueuedAt: T0,
                lastUrgentFlushAt  : T0,
                urgentWindowMs     : 50,
                urgentRefractoryMs : 5_000
            })).toBe(0);
        });
    });

    test.describe('isPullDigestDue — the push routes\' flush, asked at read time (#1983)', () => {
        const pull = {windowMs: 150_000, urgentWindowMs: 50, urgentRefractoryMs: 5_000};

        test('a burst inside the rolling window is due once, when the window after its last arrival closes', () => {
            const queuedAt = [T0, T0 + 60_000, T0 + 100_000];

            expect(isPullDigestDue({...pull, queuedAt, now: T0 + 249_999})).toBe(false);
            expect(isPullDigestDue({...pull, queuedAt, now: T0 + 250_000})).toBe(true)
        });

        test('the hard cap from the first arrival beats a window that keeps rolling', () => {
            const queuedAt = [T0, T0 + 140_000, T0 + 280_000, T0 + 420_000, T0 + 520_000];

            expect(isPullDigestDue({...pull, queuedAt, now: T0 + COALESCE_HARD_CAP_MS - 1})).toBe(false);
            expect(isPullDigestDue({...pull, queuedAt, now: T0 + COALESCE_HARD_CAP_MS})).toBe(true)
        });

        test('after a delivered digest, follow-ups at 2–5m fold into ONE pull digest at 600s while urgent still fires in 50ms', () => {
            const opts = {...pull, lastFlushAt: T0, queuedAt: [T0 + 120_000, T0 + 300_000]};

            expect(isPullDigestDue({...opts, now: T0 + POST_FLUSH_REFRACTORY_MS - 1})).toBe(false);
            expect(isPullDigestDue({...opts, now: T0 + POST_FLUSH_REFRACTORY_MS})).toBe(true);

            // Urgent arrival 2m into the 600s ordinary refractory dispatches in 50ms
            expect(isPullDigestDue({
                ...opts,
                urgentQueuedAt: [T0 + 120_000],
                now           : T0 + 120_049
            })).toBe(false);
            expect(isPullDigestDue({
                ...opts,
                urgentQueuedAt: [T0 + 120_000],
                now           : T0 + 120_050
            })).toBe(true)
        });

        test('a fresh high-priority arrival takes the urgent micro-window, held only by an urgent digest\'s refractory', () => {
            expect(isPullDigestDue({...pull, queuedAt: [T0], urgentQueuedAt: [T0], now: T0 + 49})).toBe(false);
            expect(isPullDigestDue({...pull, queuedAt: [T0], urgentQueuedAt: [T0], now: T0 + 50})).toBe(true);

            const arrival = {...pull, queuedAt: [T0 + 1_000], urgentQueuedAt: [T0 + 1_000], lastFlushAt: T0};

            // After an ordinary digest, the micro-window alone delays it, as on a push route
            expect(isPullDigestDue({...arrival, now: T0 + 1_049})).toBe(false);
            expect(isPullDigestDue({...arrival, now: T0 + 1_050})).toBe(true);

            // After a digest that carried an urgent event, the urgent refractory holds it
            expect(isPullDigestDue({...arrival, lastUrgentFlushAt: T0, now: T0 + 4_999})).toBe(false);
            expect(isPullDigestDue({...arrival, lastUrgentFlushAt: T0, now: T0 + 5_000})).toBe(true)
        });

        test('nothing pending is never due, and a zero window is due at once', () => {
            expect(isPullDigestDue({...pull, queuedAt: [], now: T0})).toBe(false);
            expect(isPullDigestDue({...pull, windowMs: 0, queuedAt: [T0], now: T0})).toBe(true)
        })
    });

    test.describe('open-work wake supersession (#2162)', () => {
        const
            SENT_AT = '2026-12-07T00:14:44.051Z',
            NEWER   = '2026-12-07T00:17:29.198Z',
            OLDER   = '2026-12-07T00:14:29.000Z',
            makeMsg = ({from = '@system', repo = 'neomjs/neo-agent-brain', number = 2160, kind = 'repair-ci', producerRole = 'fleet-open-work', taskId} = {}) => ({
                id        : 'MESSAGE:ow-1',
                label     : 'MESSAGE',
                properties: {
                    from,
                    to     : '@alice',
                    subject: `[open-work:${kind}] ${repo}#${number}`,
                    sentAt : SENT_AT,
                    task   : {
                        id   : taskId ?? `open-work:${JSON.stringify([repo, number, 'a'.repeat(40), '@alice', kind, '2026-12-07T00:14:00Z'])}`,
                        state: 'Submitted',
                        producerRole,
                        kind
                    }
                }
            }),
            makeEvt = ({repo = 'neomjs/neo-agent-brain', number = 2160, kind = 'repair-ci', sentAt = SENT_AT} = {}) => ({
                eventType: 'wake/sent_to_me',
                payload  : {messageId: `MESSAGE:${kind}`, from: '@system', sentAt, openWork: {repo, number, kind}}
            }),
            makeCopy = ({state = 'ok', coverage = 'complete', observedAt = NEWER, unobserved = 0, authoredComplete = true, authored = [], reviewing = []} = {}) => ({
                state, coverage, observedAt, unobserved, authoredComplete, authored, reviewing
            });

        test('parseOpenWorkWakeIdentity accepts verified @system fleet-open-work tasks and rejects spoofed or malformed nodes', () => {
            const validNode = makeMsg();

            expect(parseOpenWorkWakeIdentity(validNode)).toEqual({repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'repair-ci'});
            expect(parseOpenWorkWakeIdentity(makeMsg({from: '@mallory'}))).toBeNull();
            expect(parseOpenWorkWakeIdentity(makeMsg({producerRole: 'peer'}))).toBeNull();
            expect(parseOpenWorkWakeIdentity(makeMsg({taskId: 'open-work:{not-json'}))).toBeNull();
            expect(parseOpenWorkWakeIdentity(makeMsg({taskId: 'open-work:["neomjs/neo",1,"h","@a","review"]'}))).toBeNull();

            const matched = matchWakeTrigger(
                {trigger: 'SENT_TO_ME', agentIdentity: '@alice', filters: {}},
                {entity: {type: 'SENT_TO', source: validNode.id, target: '@alice'}, getNode: () => validNode, hasDeliveryReceipts: () => false},
                {entity_type: 'edges', entity_id: 'e1', log_id: 1}
            );

            expect(matched?.payload?.openWork).toEqual({repo: 'neomjs/neo-agent-brain', number: 2160, kind: 'repair-ci'});

            const peerNode    = {id: 'MESSAGE:peer-1', label: 'MESSAGE', properties: {from: '@bob', to: '@alice', subject: 'hi', sentAt: SENT_AT}};
            const peerMatched = matchWakeTrigger(
                {trigger: 'SENT_TO_ME', agentIdentity: '@alice', filters: {}},
                {entity: {type: 'SENT_TO', source: peerNode.id, target: '@alice'}, getNode: () => peerNode, hasDeliveryReceipts: () => false},
                {entity_type: 'edges', entity_id: 'e2', log_id: 2}
            );

            expect(peerMatched?.payload).not.toHaveProperty('openWork')
        });

        test('drops superseded own-PR author and requested-reviewer wakes when holder moved to a known role/kind', () => {
            const pendingRow  = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'none', kind: null}};
            const operatorRow = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'operator', kind: 'merge'}};
            const liveRepair  = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'author', kind: 'repair-ci'}};
            const liveReview  = {repo: 'neomjs/neo', number: 23602, stale: false, observedAt: NEWER, holder: {role: 'reviewer', kind: 'review'}};
            const movedReview = {repo: 'neomjs/neo', number: 23602, stale: false, observedAt: NEWER, holder: {role: 'author', kind: 'address-changes'}};

            for (const kind of ['repair-ci', 'rebase', 'address-changes', 'route-review', 'await-prerequisite']) {
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [pendingRow]}))).toBe(true);
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [operatorRow]}))).toBe(true);
            }

            expect(isOpenWorkWakeSuperseded(makeEvt({kind: 'repair-ci'}), makeCopy({authored: [liveRepair]}))).toBe(false);

            // Strictly author-owned kinds absent from a complete authored snapshot prove the PR merged or closed
            for (const kind of ['address-changes', 'route-review', 'await-prerequisite']) {
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: []}))).toBe(true);
            }

            // Requested review superseded once holder moves off reviewer/review, preserved while still live
            expect(isOpenWorkWakeSuperseded(makeEvt({repo: 'neomjs/neo', number: 23602, kind: 'review'}), makeCopy({reviewing: [movedReview]}))).toBe(true);
            expect(isOpenWorkWakeSuperseded(makeEvt({repo: 'neomjs/neo', number: 23602, kind: 'review'}), makeCopy({reviewing: [liveReview]}))).toBe(false)
        });

        test('fails open on incomplete, stale, older-row, missing-row-clock, unobserved-aged, incomplete-search, unknown-holder, rotation-absent, and non-holder wakes', () => {
            const pendingRow      = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'none', kind: null}};
            const olderRow        = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: OLDER, holder: {role: 'none', kind: null}};
            const equalRow        = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: SENT_AT, holder: {role: 'none', kind: null}};
            const missingClockRow = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: null, holder: {role: 'none', kind: null}};
            const staleRow        = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: true,  observedAt: NEWER, holder: {role: 'none', kind: null}};
            const unknownRow      = {repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'unknown', kind: null}};
            const olderReviewRow  = {repo: 'neomjs/neo', number: 23602, stale: false, observedAt: OLDER, holder: {role: 'author', kind: 'address-changes'}};
            const unclockedReview = {repo: 'neomjs/neo', number: 23602, stale: false, observedAt: null,  holder: {role: 'author', kind: 'address-changes'}};

            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({state: 'stale', authored: [pendingRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({state: 'unavailable', authored: [pendingRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({coverage: 'partial', authored: [pendingRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({observedAt: OLDER, authored: [pendingRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({observedAt: SENT_AT, authored: [pendingRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({authored: [olderRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({authored: [equalRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({authored: [missingClockRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({authored: [staleRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt(), makeCopy({authored: [unknownRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt({sentAt: 'not-a-date'}), makeCopy({authored: [pendingRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt({repo: 'neomjs/neo', number: 23602, kind: 'review'}), makeCopy({reviewing: [olderReviewRow]}))).toBe(false);
            expect(isOpenWorkWakeSuperseded(makeEvt({repo: 'neomjs/neo', number: 23602, kind: 'review'}), makeCopy({reviewing: [unclockedReview]}))).toBe(false);

            // Absent strict-author PRs fail open when projection aged rows out, search was incomplete, or legacy copy omitted proofs
            for (const kind of ['address-changes', 'route-review', 'await-prerequisite']) {
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [], unobserved: 1}))).toBe(false);
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [], unobserved: null}))).toBe(false);
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [], authoredComplete: false}))).toBe(false);
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [], authoredComplete: null}))).toBe(false);
            }

            // Absent dual/rotation-capable kinds MUST fail open to protect outside-contributor rotation wakes
            for (const kind of ['repair-ci', 'rebase', 'review']) {
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [], reviewing: []}))).toBe(false);
            }

            // Transition, escalation, comment, and outside kinds are never dropped
            for (const kind of ['post-merge', 'unblocked', 'closeout', 'triage-outside', 'approve-runs', 'respond-comment', 'external-issue-reply', 'unowned', 'holder-unreachable', 'holder-silent']) {
                expect(isOpenWorkWakeSuperseded(makeEvt({kind}), makeCopy({authored: [pendingRow], reviewing: [pendingRow]}))).toBe(false);
            }
        });

        test('partitionSupersededOpenWorkWakes and groupWakeEventsByBucket preserve non-superseded events in order', () => {
            const
                dead   = makeEvt({kind: 'repair-ci'}),
                peer   = {eventType: 'wake/sent_to_me', payload: {messageId: 'MESSAGE:peer', from: '@bob', sentAt: SENT_AT}},
                task   = {eventType: 'wake/task_state_changed', payload: {taskId: 'TASK:1'}},
                copy   = makeCopy({authored: [{repo: 'neomjs/neo-agent-brain', number: 2160, stale: false, observedAt: NEWER, holder: {role: 'none', kind: null}}]}),
                result = partitionSupersededOpenWorkWakes([dead, peer, task], copy);

            expect(result.suppressed).toEqual([dead]);
            expect(result.eligible).toEqual([peer, task]);

            const buckets = groupWakeEventsByBucket(result.eligible);

            expect(buckets.pending).toBe(2);
            expect(buckets.messages).toHaveLength(1);
            expect(buckets.tasks).toHaveLength(1)
        });

        test('an open P0 holds back the seat\'s own work elsewhere, and nothing else', () => {
            const
                repo  = 'neomjs/neo-agent-brain',
                row   = {repo, number: 2160, stale: false, observedAt: OLDER, holder: {role: 'author', kind: 'repair-ci'}},
                p0    = {scope: ['neomjs/neo-stage', 'neomjs/business#256']},
                held  = (event, copy = makeCopy({authored: [row], reviewing: [row]}), by = p0) =>
                    partitionSupersededOpenWorkWakes([event], copy, by).suppressed.length === 1,
                OWN   = ['address-changes', 'await-prerequisite', 'closeout', 'post-merge', 'rebase', 'repair-ci', 'review', 'route-review', 'unblocked'],
                OTHER = ['approve-runs', 'deployment-update', 'holder-silent', 'holder-unreachable', 'host-disk-pressure', 'respond-comment', 'triage-outside', 'unowned'];

            for (const kind of OWN) {
                expect(held(makeEvt({kind})), kind).toBe(true);
                // no P0 on the seat, or the work belongs to it: by its repository, or by its number
                expect(held(makeEvt({kind}), undefined, null), `${kind} without a P0`).toBe(false);
                expect(held(makeEvt({kind}), undefined, {scope: [repo]}), `${kind} in the repository`).toBe(false);
                expect(held(makeEvt({kind}), undefined, {scope: [`${repo}#2160`]}), `${kind} by number`).toBe(false);
                expect(held(makeEvt({kind}), undefined, {scope: [`${repo}#216`]}), `${kind} beside a shorter number`).toBe(true);
                expect(held(makeEvt({kind}), undefined, {}), `${kind} without a scope`).toBe(true)
            }

            for (const kind of OTHER) expect(held(makeEvt({kind})), kind).toBe(false);

            // handed to this seat for an outside contributor: its copy lists no such pull request
            for (const kind of ['rebase', 'repair-ci', 'review']) {
                for (const copy of [makeCopy(), makeCopy({state: 'stale'}), {state: 'unavailable'}, null]) {
                    expect(held(makeEvt({kind}), copy), kind).toBe(false)
                }
            }

            // a wake names the pull request, and the scope often only its ticket: the title joins them
            const titled = title => makeCopy({authored: [{...row, title}], reviewing: [{...row, title}]}),
                  ticket = {scope: [`${repo}#2150`]};

            for (const kind of ['address-changes', 'repair-ci', 'review', 'route-review']) {
                expect(held(makeEvt({kind}), titled('fix(wake): hold it back (#2150)'), ticket), kind).toBe(false);
                expect(held(makeEvt({kind}), titled('fix(wake): hold it back (neomjs/business#256)')), kind).toBe(false);
                for (const title of ['fix(wake): hold it back (#215)', 'fix(wake): as in #2150', 'fix (neomjs/neo#2150)', undefined]) {
                    expect(held(makeEvt({kind}), titled(title), ticket), `${kind}: ${title}`).toBe(true)
                }
            }

            // a stale copy still says whose pull request it is
            expect(held(makeEvt({kind: 'review'}), makeCopy({state: 'stale', reviewing: [row]}))).toBe(true);

            const peer = {eventType: 'wake/sent_to_me', payload: {messageId: 'MESSAGE:peer', from: '@bob', sentAt: SENT_AT}},
                  beat = {eventType: 'wake/heartbeat_pulse', payload: {pulseId: 'HEARTBEAT:1'}};

            expect(partitionSupersededOpenWorkWakes([peer, makeEvt({kind: 'closeout'}), beat], null, p0).eligible).toEqual([peer, beat])
        })
    })
});
