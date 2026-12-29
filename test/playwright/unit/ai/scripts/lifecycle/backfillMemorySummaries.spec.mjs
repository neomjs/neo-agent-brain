import {test, expect} from '@playwright/test';

import {buildBackfillOutcome} from '../../../../../../ai/scripts/lifecycle/backfill-memory-summaries.mjs';

/**
 * @summary What one run of the turn-summary backfill tells the supervisor.
 */
test.describe('backfill-memory-summaries — a run that tried turns and summarized none has failed', () => {
    const tally = {deferred: 0, exhausted: 0, missingContent: 0, processed: 0, updated: 0};

    for (const [name, result] of [
        ['every turn waits for its next attempt',     {deferred: 6, processed: 6}],
        ['every turn has used up its last attempt',   {exhausted: 3, processed: 3}],
        ['the content store could not be read at all', {deferred: 9, processed: 9}]
    ]) {
        test(name, () => {
            expect(buildBackfillOutcome({...tally, ...result})).toEqual({...tally, ...result, reason: 'no-turn-summarized', success: false})
        });
    }

    for (const [name, result] of [
        ['one summary written beside failures',     {deferred: 5, processed: 6, updated: 1}],
        ['a turn without content left the backlog', {deferred: 1, missingContent: 1, processed: 2}],
        ['nothing to do',                           {}]
    ]) {
        test(`succeeds: ${name}`, () => {
            expect(buildBackfillOutcome({...tally, ...result})).toEqual({...tally, ...result, success: true})
        });
    }

    test('a run that gave way is a pause, whatever it got done, and keeps its failures under a name of their own', () => {
        const result = {...tally, deferred: 2, processed: 2, reason: 'heavy-maintenance-yield', yielded: true};

        expect(buildBackfillOutcome(result)).toEqual({...result, deferred: true, deferredRows: 2, success: true})
    });

    test('a repair of archived turns has no such tally and succeeds', () => {
        expect(buildBackfillOutcome({apply: false, results: []})).toEqual({apply: false, results: [], success: true})
    });
});
