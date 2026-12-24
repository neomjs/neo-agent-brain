import {test, expect}                                              from '@playwright/test';
import {hardQuotaCapacity, nextClaudeWeeklyReset, parseQuotaReset} from '../../../../../../ai/daemons/wake/hardQuotaEvidence.mjs';

const observedAt = '2026-12-24T11:00:00.000Z';
test('explicit hard quota is distinct from generic transient 429, overload and model capacity errors', () => {
    const read = (family,message)=>hardQuotaCapacity({family,message,observedAt,timeZone:'Europe/Berlin'});
    expect(read('claude',"You've hit your limit · resets 3pm (Europe/Berlin)")).toEqual({
        observedAt,source:'claude-rate-limit-observer',windows:[{kind:'seat-quota',percentUsed:100,resetsAt:'2026-12-24T14:00:00.000Z'}]
    });
    expect(read('claude','API Error: Rate limit reached')).toBeNull();
    expect(read('codex-desktop',"You've hit your usage limit. You can try again at Dec 27th, 2026 7:36 PM.").windows[0].resetsAt).toBe('2026-12-27T18:36:00.000Z');
    expect(read('codex-desktop','Selected model is at capacity. Please try a different model.')).toBeNull();
    expect(read('antigravity','RESOURCE_EXHAUSTED: model quota exhausted. Try again at 2026-12-25T10:00:00+01:00').windows[0].resetsAt).toBe('2026-12-25T09:00:00.000Z');
    expect(read('antigravity','RESOURCE_EXHAUSTED: retry in 2 seconds')).toBeNull();
    expect(read('codex-desktop',"You've hit your usage limit. Try again later.").windows[0]).toEqual({kind:'seat-quota',percentUsed:100});
    expect(read('codex-desktop',"You've hit your usage limit. Try again at 2am.").windows[0]).toEqual({kind:'seat-quota',percentUsed:100});
});
test('date parsing refuses guessed timezone, DST fold/gap, past and invalid calendar; accepts exact offset', () => {
    const before = '2026-10-24T00:00:00.000Z', zone='Europe/Berlin';
    expect(parseQuotaReset('Oct 25, 2026 02:30',{observedAt:before,timeZone:zone})).toBeNull();
    expect(parseQuotaReset('2026-10-25T02:30:00+01:00',{observedAt:before})).toBe('2026-10-25T01:30:00.000Z');
    expect(parseQuotaReset('Mar 29, 2026 02:30',{observedAt:'2026-03-28T00:00:00Z',timeZone:zone})).toBeNull();
    expect(parseQuotaReset('Dec 25, 2026 12:00',{observedAt})).toBeNull();
    expect(parseQuotaReset('Feb 30, 2027 12:00',{observedAt,timeZone:zone})).toBeNull();
    expect(parseQuotaReset('2027-02-30T12:00:00Z',{observedAt})).toBeNull();
    expect(parseQuotaReset('2026-12-25T12:00:00Z',{observedAt})).toBe('2026-12-25T12:00:00.000Z');
});
test('only an explicitly configured weekly wall-clock rule derives a reset',()=>{
    expect(nextClaudeWeeklyReset('Mon 09:00 Europe/Berlin',observedAt)).toBe('2026-12-28T08:00:00.000Z');
    expect(nextClaudeWeeklyReset('Thu 09:00 Europe/Berlin',observedAt)).toBe('2026-12-31T08:00:00.000Z');
    expect(nextClaudeWeeklyReset('Sun 02:30 Europe/Berlin','2026-10-24T00:00:00Z')).toBeNull();
    expect(nextClaudeWeeklyReset('',observedAt)).toBeNull();
    expect(nextClaudeWeeklyReset('Mon 29:00 UTC',observedAt)).toBeNull();
});
