import {test, expect} from '@playwright/test';

import {buildSweepOutcome} from '../../../../../../ai/scripts/lifecycle/summarize-sessions.mjs';

/**
 * @summary What one run of the session-summary sweep tells the supervisor.
 */
test.describe('summarize-sessions — a run that leaves everything open has failed', () => {
    const none = {processed: 0};

    for (const [name, drift] of [
        ['every session it tried failed',                       {backoff: 0, failed: 5, processed: 0}],
        ['every open session still waits out its last failure', {backoff: 7, failed: 0, processed: 0}]
    ]) {
        test(name, () => {
            expect(buildSweepOutcome({drift, pending: none})).toEqual({...drift, reason: 'no-session-summarized', success: false})
        });
    }

    for (const [name, pending, drift] of [
        ['one summary written beside failures',     none,           {backoff: 2, failed: 4, processed: 1}],
        ['the only summary came from a marked one', {processed: 1}, {backoff: 3, failed: 0, processed: 0}],
        ['nothing to do',                           none,           {backoff: 0, failed: 0, processed: 0}]
    ]) {
        test(`succeeds: ${name}`, () => {
            expect(buildSweepOutcome({drift, pending})).toEqual({...drift, processed: pending.processed + drift.processed, success: true})
        });
    }
});
