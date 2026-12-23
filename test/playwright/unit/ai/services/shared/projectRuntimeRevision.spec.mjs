import {test, expect} from '@playwright/test';

import {projectRuntimeRevision} from '../../../../../../ai/services/shared/projectRuntimeRevision.mjs';

const
    REVISION = '62d726ffaf12c7fef861a6f23bc55a4bb6c6433e',
    OTHER    = '84d37c35c12af9278512f6a3a158c23b359d42f3',
    CHECKED  = '2026-12-23T16:16:31.529Z',
    measured = {revision: REVISION, behindBy: 0, comparedTo: 'dev', checkedAt: CHECKED, reason: null};

test.describe('projectRuntimeRevision', () => {
    test('passes bounded measured zero and positive comparisons, normalizes time, and drops extra diagnostics', () => {
        expect(projectRuntimeRevision({...measured, path: '/synthetic/private/path'}, REVISION)).toEqual(measured);
        expect(projectRuntimeRevision({...measured, behindBy: 3, checkedAt: '2026-12-23T17:16:31.529+01:00'}))
            .toEqual({...measured, behindBy: 3});
    });

    for (const [label, input, checkedAt] of [
        ['string distance', {behindBy: '0'}, CHECKED],
        ['negative distance', {behindBy: -1}, CHECKED],
        ['fractional distance', {behindBy: 1.5}, CHECKED],
        ['unsafe integer', {behindBy: Number.MAX_SAFE_INTEGER + 1}, CHECKED],
        ['missing timestamp', {checkedAt: undefined}, null],
        ['unparseable timestamp', {checkedAt: 'never'}, null],
        ['wrong comparison branch', {comparedTo: 'main'}, CHECKED],
        ['reported reason', {reason: 'diagnostic with /synthetic/path'}, CHECKED]
    ]) {
        test(`refuses measured comparison with ${label}`, () => {
            expect(projectRuntimeRevision({...measured, ...input})).toEqual({
                revision: REVISION, behindBy: null, comparedTo: 'dev', checkedAt, reason: 'comparison-unavailable'
            });
        });
    }

    test('the local-build image marker wins over an otherwise measured response', () => {
        expect(projectRuntimeRevision({...measured, behindBy: 3}, 'local-build')).toEqual({
            revision: 'local-build', behindBy: null, comparedTo: 'dev', checkedAt: null, reason: 'comparison-unavailable'
        });
    });

    test('a different full image marker wins but cannot inherit another revision’s time or comparison', () => {
        expect(projectRuntimeRevision(measured, OTHER)).toEqual({
            revision: OTHER, behindBy: null, comparedTo: 'dev', checkedAt: null, reason: 'comparison-unavailable'
        });
    });

    test('a short revision or absent unusable inputs do not identify a service revision', () => {
        const short = REVISION.slice(0, 12);
        expect(projectRuntimeRevision({...measured, revision: short})).toBeNull();
        expect(projectRuntimeRevision(null, short)).toBeNull();
        expect(projectRuntimeRevision(null)).toBeNull();
        expect(projectRuntimeRevision({...measured, revision: short}, REVISION)).toEqual({
            revision: REVISION, behindBy: null, comparedTo: 'dev', checkedAt: null, reason: 'comparison-unavailable'
        });
    });

    test('legacy provenance alone is a bounded unknown comparison, not zero', () => {
        expect(projectRuntimeRevision(null, REVISION)).toEqual({
            revision: REVISION, behindBy: null, comparedTo: 'dev', checkedAt: null, reason: 'comparison-unavailable'
        });
    });

    test('reprojecting each bounded output cannot promote an unknown comparison or erase a measured one', () => {
        for (const output of [
            projectRuntimeRevision(measured, REVISION),
            projectRuntimeRevision({...measured, comparedTo: 'main'}),
            projectRuntimeRevision({...measured, behindBy: 3}, 'local-build'),
            projectRuntimeRevision(null, REVISION),
            projectRuntimeRevision(null)
        ]) {
            expect(projectRuntimeRevision(output)).toEqual(output);
            expect(projectRuntimeRevision(projectRuntimeRevision(output))).toEqual(output);
        }
    });
});
