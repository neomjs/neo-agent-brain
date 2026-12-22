import {test, expect}                                                             from '@playwright/test';
import fs                                                                         from 'node:fs';
import os                                                                         from 'node:os';
import path                                                                       from 'node:path';
import {configureCompactWindow, convergeSeatCompactWindow, readSeatCompactWindow} from '../../../../../../ai/services/fleet/seatCompactWindow.mjs';

/**
 * @summary A Claude seat's compact window on real temp checkouts: a declared window goes into the local settings
 * without touching another entry, a withdrawn one takes only what Fleet wrote, and the read follows Claude Code's
 * own order, the local file before the project's.
 */
test.describe('seatCompactWindow: a Claude seat keeps its window in its checkout', () => {
    let root, repoRoot, seat;

    const
        LOCAL = 'settings.local.json',
        read  = name => fs.readFileSync(path.join(repoRoot, '.claude', name), 'utf8'),
        write = (name, source) => {
            fs.mkdirSync(path.join(repoRoot, '.claude'), {recursive: true});
            fs.writeFileSync(path.join(repoRoot, '.claude', name), source)
        },
        // the registry's three verbs over the one record `seat`
        registry  = {
            getAgent      : id => id === seat.id ? structuredClone(seat) : null,
            getDefinition : id => registry.getAgent(id),
            configureAgent: ({id, compactWindow}) => {
                if (id !== seat.id) return null;
                compactWindow === null ? delete seat.compactWindow : seat.compactWindow = compactWindow;
                return structuredClone(seat)
            }
        },
        configure = (compactWindow, id = 'seat') => configureCompactWindow({registry, intent: {id, compactWindow}, getManagedRoot: () => root});

    test.beforeEach(() => {
        root     = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seat-window-')));
        repoRoot = path.join(root, 'seat', 'neomjs', 'neo');
        seat     = {id: 'seat', harnessType: 'claude-desktop', launchOwner: 'fleet', seatHome: path.join(root, 'seat'), metadata: {repo: {repoSlug: 'neomjs/neo'}}};
        fs.mkdirSync(repoRoot, {recursive: true})
    });

    test.afterEach(() => {
        fs.rmSync(root, {recursive: true, force: true})
    });

    test('a named window is recorded and in the checkout before the answer; handing it back takes it out again', async () => {
        expect((await configure(850000)).agent.compactWindow).toBe(850000);
        expect(JSON.parse(read(LOCAL))).toEqual({autoCompactWindow: 850000});

        expect((await configure(600000)).agent.compactWindow).toBe(600000);
        expect(JSON.parse(read(LOCAL))).toEqual({autoCompactWindow: 600000});

        expect(await configure(null)).toEqual({agent: seat});
        expect(JSON.parse(read(LOCAL))).toEqual({})
    });

    test('a file that cannot take the window is no rejection: the record stands and the answer says why, without a path', async () => {
        write(LOCAL, '[]\n');

        expect(await configure(850000)).toEqual({agent: seat, pending: "the seat's local settings did not take it: not a JSON object"});
        expect(seat.compactWindow).toBe(850000);
        expect(read(LOCAL)).toBe('[]\n');

        fs.rmSync(path.join(repoRoot, '.claude'), {recursive: true});
        fs.writeFileSync(path.join(repoRoot, '.claude'), 'a file where the folder belongs');
        expect((await configure(600000)).pending).toBe("the seat's local settings did not take it: the file could not be written")
    });

    test('an intent without a window, an unknown seat, a seat with its own launcher and one without a checkout write no file', async () => {
        const plain = await configureCompactWindow({registry, intent: {id: 'seat'}, getManagedRoot: () => { throw new Error('asked without a window') }});

        expect(plain.agent.id).toBe('seat');
        expect(await configure(850000, 'ghost')).toEqual({agent: null});

        seat.launchOwner = 'external';
        expect(await configure(850000)).toEqual({agent: seat});
        expect(fs.readdirSync(repoRoot)).toEqual([]);

        seat.launchOwner = 'fleet';
        fs.rmSync(repoRoot, {recursive: true});
        expect(await configure(850000), 'its first Start writes the window').toEqual({agent: seat});
        expect(fs.existsSync(repoRoot)).toBe(false)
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

    test('the read takes the seat\'s own window before the repository\'s, keeps the repository\'s beside it, and answers null where no file names one', () => {
        const reads = (compactWindow, compactWindowDefault, message) =>
            expect(readSeatCompactWindow(repoRoot), message).toEqual({compactWindow, compactWindowDefault});

        reads(null, null);

        write(LOCAL, '{"autoCompactWindow": 1000000}');
        reads(1000000, null, 'handing this one back leaves no window');

        write('settings.json', '{"autoCompactWindow": 850000}');
        reads(1000000, 850000);

        write(LOCAL, '{"permissions": {}}');
        reads(850000, 850000, 'local settings without a window');

        write(LOCAL, '{ broken');
        reads(850000, 850000, 'an unreadable file names no window')
    });
});
