import {test, expect}                                     from '@playwright/test';
import fs                                                 from 'node:fs';
import os                                                 from 'node:os';
import path                                               from 'node:path';
import {convergeSeatCompactWindow, readSeatCompactWindow} from '../../../../../../ai/services/fleet/seatCompactWindow.mjs';

/**
 * @summary A Claude seat's compact window on real temp checkouts: a declared window goes into the local settings
 * without touching another entry, a withdrawn one takes only what Fleet wrote, and the read follows Claude Code's
 * own order, the local file before the project's.
 */
test.describe('seatCompactWindow: a Claude seat keeps its window in its checkout', () => {
    let repoRoot;

    const
        LOCAL = 'settings.local.json',
        read  = name => fs.readFileSync(path.join(repoRoot, '.claude', name), 'utf8'),
        write = (name, source) => {
            fs.mkdirSync(path.join(repoRoot, '.claude'), {recursive: true});
            fs.writeFileSync(path.join(repoRoot, '.claude', name), source)
        };

    test.beforeEach(() => {
        repoRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-')))
    });

    test.afterEach(() => {
        fs.rmSync(repoRoot, {recursive: true, force: true})
    });

    test('a declared window goes into the local settings, every other byte kept, and replaces a different one', async () => {
        const original = '{\n  "permissions": {\n    "allow": ["Bash(npm test:*)"]\n  }\n}\n';

        write(LOCAL, original);

        expect(await convergeSeatCompactWindow({repoRoot, compactWindow: 850000})).toBe(true);
        expect(read(LOCAL)).toBe(original.replace('{\n', '{\n  "autoCompactWindow": 850000,\n'));
        expect(await convergeSeatCompactWindow({repoRoot, compactWindow: 850000}), 'a second run writes nothing').toBe(false);

        expect(await convergeSeatCompactWindow({repoRoot, compactWindow: 600000}), 'the record outranks the file').toBe(true);
        expect(read(LOCAL)).toBe(original.replace('{\n', '{\n  "autoCompactWindow": 600000,\n'))
    });

    test('a checkout without local settings gets a file with the window alone', async () => {
        expect(await convergeSeatCompactWindow({repoRoot, compactWindow: 850000})).toBe(true);
        expect(read(LOCAL)).toBe('{\n    "autoCompactWindow": 850000\n}\n')
    });

    test('a withdrawn window leaves the file as it was before; a window set by hand since then stays', async () => {
        const original = '{\n  "permissions": {}\n}\n';

        write(LOCAL, original);
        await convergeSeatCompactWindow({repoRoot, compactWindow: 850000});

        expect(await convergeSeatCompactWindow({repoRoot, withdrawn: 850000})).toBe(true);
        expect(read(LOCAL)).toBe(original);

        write(LOCAL, '{"autoCompactWindow": 500000}\n');

        expect(await convergeSeatCompactWindow({repoRoot, withdrawn: 850000})).toBe(false);
        expect(await convergeSeatCompactWindow({repoRoot}), 'nothing declared, nothing withdrawn').toBe(false);
        expect(read(LOCAL)).toBe('{"autoCompactWindow": 500000}\n')
    });

    test('local settings that are no JSON object refuse, untouched', async () => {
        write(LOCAL, '{ "permissions": \n');

        await expect(convergeSeatCompactWindow({repoRoot, compactWindow: 850000})).rejects.toMatchObject({
            code    : 'FLEET_WORKSPACE_DIVERGENT',
            artifact: {ownedKeys: 'autoCompactWindow', reason: 'not a JSON object'}
        });
        expect(read(LOCAL)).toBe('{ "permissions": \n')
    });

    test('the read takes the seat\'s own window before the repository\'s, and answers null where neither names one', () => {
        expect(readSeatCompactWindow(repoRoot)).toBeNull();

        write('settings.json', '{"autoCompactWindow": 850000}');
        expect(readSeatCompactWindow(repoRoot)).toBe(850000);

        write(LOCAL, '{"permissions": {}}');
        expect(readSeatCompactWindow(repoRoot), 'local settings without a window').toBe(850000);

        write(LOCAL, '{"autoCompactWindow": 600000}');
        expect(readSeatCompactWindow(repoRoot)).toBe(600000);

        write(LOCAL, '{ broken');
        expect(readSeatCompactWindow(repoRoot), 'an unreadable file names no window').toBe(850000)
    });
});
