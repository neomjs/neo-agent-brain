import {test, expect}                           from '@playwright/test';
import {redactFilesystemPaths, redactReadFailure} from '../../../../../../ai/services/fleet/redactReadFailure.mjs';

test.describe('Neo.ai.services.fleet.redactReadFailure', () => {
    test('redacts Unix, Windows, quoted, and file:// paths including paths with spaces while keeping trailing prose and HTTP URLs', () => {
        const spacePath = '/Users/x/Library/Application Support/NeoFleet/agents/seat-1';
        const out1      = redactReadFailure(new Error(`failed reading ${spacePath}`), {stripPaths: true});

        expect(out1).toBe('failed reading [path]');
        expect(out1).not.toContain('Support');
        expect(out1).not.toContain('NeoFleet');
        expect(out1).not.toContain('seat-1');

        const deepSpacePath = '/Users/x/Library/Application Support/Neo Harness/agents/seat-1/.neo-fleet-window.json';
        expect(redactReadFailure(`failed reading ${deepSpacePath} for display`, {stripPaths: true}))
            .toBe('failed reading [path] for display');

        expect(redactReadFailure("open '/Users/x/Library/Application Support/Neo Harness': EACCES", {stripPaths: true}))
            .toBe("open '[path]': EACCES");

        expect(redactReadFailure('failed opening /Users/x/Library/Application Support/Neo Harness.app for display', {stripPaths: true}))
            .toBe('failed opening [path] for display');

        const winOut = redactReadFailure('C:\\Users\\x\\Application Data\\Neo Fleet\\agents\\seat-1 failed', {stripPaths: true});
        expect(winOut).toBe('[path] failed');
        expect(winOut).not.toContain('Application Data');
        expect(winOut).not.toContain('Neo Fleet');

        expect(redactFilesystemPaths('file:///Users/x/Library/Application Support/NeoFleet/seat-1 failed'))
            .toBe('[path] failed');

        // Positive controls: HTTP(S) URLs and ordinary diagnostics survive intact
        expect(redactFilesystemPaths('https://api.github.com/repos/neomjs/neo-agent-brain failed'))
            .toBe('https://api.github.com/repos/neomjs/neo-agent-brain failed');
        expect(redactReadFailure('Host display list is unavailable.', {stripPaths: true}))
            .toBe('Host display list is unavailable.')
    });

    test('masks credentials and paths together before applying maxLength', () => {
        const token = 'ghp_AAAABBBBCCCCDDDDEEEEFFFFGGGG1234';
        const out   = redactReadFailure(
            new Error(`token=${token} failed at /Users/x/Library/Application Support/NeoFleet/agents/seat-1`),
            {stripPaths: true, maxLength: 80}
        );

        expect(out).not.toContain(token);
        expect(out).not.toContain('Support');
        expect(out).not.toContain('NeoFleet');
        expect(out).toBe('token=[redacted] failed at [path]')
    });

    test('preserves default credential-only behavior and returns null for empty messages', () => {
        expect(redactReadFailure(new Error(''))).toBeNull();
        expect(redactReadFailure(null)).toBeNull();
        expect(redactReadFailure('auth failed: token=sk-live-1, retry')).toBe('auth failed: token=[redacted], retry')
    })
});
