import {test, expect}                   from '@playwright/test';
import {parseRevertTrailer, isRevertOf} from '../../../../../../ai/services/ingestion/RevertDetection.mjs';

test.describe('ai/services/ingestion/RevertDetection', () => {
    const merge  = 'aa77b99d059a5cf932d8fa1fe6536dba7a65e461',
          parent = '6107629dcdc0f14c2615cfe76eb0f95234058453',
          first  = `This reverts commit ${merge}, reversing`,
          second = `changes made to ${parent}.`;

    test('a merge revert targets the merge alone, never its retained parent', () => {
        for (const eol of ['\n', '\r\n']) {
            const body = ['Revert "Merge"', '', first, second, 'This reverts commit ABC1234.'].join(eol);

            expect(parseRevertTrailer(body)).toEqual([merge, 'abc1234']);
            expect(isRevertOf(body, merge)).toBe(true);
            expect(isRevertOf(body, parent)).toBe(false);
        }
    });

    test('rejects incomplete or quoted merge reversals', () => {
        const trailer = `${first}\n${second}`;

        for (const body of [first, `${first}\nchanges made to broken.`, '> ' + trailer, trailer + ' discussed']) {
            expect(parseRevertTrailer(body)).toEqual([]);
        }
    });

    test.describe('parseRevertTrailer', () => {
        test('extracts a single reverted SHA from the trailer', () => {
            expect(parseRevertTrailer('Revert "feat: x"\n\nThis reverts commit abc1234.')).toEqual(['abc1234']);
        });

        test('extracts a full 40-char SHA', () => {
            const sha = 'a'.repeat(40);
            expect(parseRevertTrailer(`This reverts commit ${sha}`)).toEqual([sha]);
        });

        test('extracts multiple reverted SHAs (revert of a range/merge)', () => {
            const msg = 'Revert batch\n\nThis reverts commit abc1234.\nThis reverts commit def5678.';
            expect(parseRevertTrailer(msg)).toEqual(['abc1234', 'def5678']);
        });

        test('lowercases SHAs', () => {
            expect(parseRevertTrailer('This reverts commit ABC1234.')).toEqual(['abc1234']);
        });

        test('returns [] for a non-revert message', () => {
            expect(parseRevertTrailer('feat: a normal commit (#1234)')).toEqual([]);
        });

        test('returns [] for empty / non-string input', () => {
            expect(parseRevertTrailer('')).toEqual([]);
            expect(parseRevertTrailer(null)).toEqual([]);
            expect(parseRevertTrailer(undefined)).toEqual([]);
        });

        test('does not false-match a mid-line mention (anchored to a clean trailer line)', () => {
            expect(parseRevertTrailer('note: This reverts commit abc1234 was discussed but not applied')).toEqual([]);
        });
    });

    test.describe('isRevertOf', () => {
        test('matches an abbreviated trailer SHA against a full target', () => {
            expect(isRevertOf('This reverts commit abc1234.', 'abc1234567890abcdef')).toBe(true);
        });

        test('matches a full trailer SHA against an abbreviated target', () => {
            expect(isRevertOf(`This reverts commit ${'a'.repeat(40)}`, 'aaaaaaa')).toBe(true);
        });

        test('false when the message reverts a different commit', () => {
            expect(isRevertOf('This reverts commit deadbeef.', 'abc1234')).toBe(false);
        });

        test('false for a non-revert message', () => {
            expect(isRevertOf('feat: x', 'abc1234')).toBe(false);
        });

        test('false for an empty target', () => {
            expect(isRevertOf('This reverts commit abc1234.', '')).toBe(false);
        });
    });
});
