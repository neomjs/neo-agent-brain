import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import {
    assertWaitingTrialGeneration,
    harnessGenerationId,
    isBindingRejection,
    listHarnessGenerations,
    markHarnessGenerationProven,
    materializeHarnessGeneration,
    pendingTrialHarnessGeneration,
    readHarnessHostGate,
    recordHarnessGenerationBindingRefusal,
    resolveWaitingTrialGeneration,
    retireHarnessGenerations,
    selectHarnessGeneration,
    selectStartHarnessGeneration
} from '../../../../../../ai/services/fleet/harnessGeneration.mjs';

const CODEX = {bundleId: 'com.openai.codex', teamId: '2DC432GLL2'};

/** @summary A source `.app` with a main executable; its plist and signature come from the seams. */
function makeSource(roots, name = 'ChatGPT') {
    const
        parent    = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-source-')),
        appBundle = path.join(parent, `${name}.app`),
        main      = path.join(appBundle, 'Contents', 'MacOS', name);

    fs.mkdirSync(path.dirname(main), {recursive: true});
    fs.writeFileSync(main, '#!/bin/sh\n', {mode: 0o755});
    roots.push(parent);
    return appBundle
}

/** @summary Host-tool seams describing one vendor build; every field can be overridden per test. */
function build({
    bundleId = CODEX.bundleId, teamId = CODEX.teamId, shortVersion = '26.1103.60933', buildVersion = '25894',
    cdhash = 'a'.repeat(64), verified = true, gatekeeper = true, executable = 'ChatGPT',
    probe = () => ({available: true, reason: null}), inspectSignature
} = {}) {
    return {
        copyBundle      : (source, target) => fs.cpSync(source, target, {recursive: true}),
        readBundleInfo  : () => ({bundleId, shortVersion, buildVersion, executable}),
        inspectSignature: inspectSignature ?? (() => ({verified, teamId, cdhash})),
        assessGatekeeper: () => gatekeeper,
        probe
    }
}

test.describe('harnessGeneration', () => {
    const roots = [];
    let   root;

    test.beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-generations-'));
        roots.push(root)
    });

    test.afterEach(() => {
        for (const directory of roots.splice(0)) fs.rmSync(directory, {recursive: true, force: true})
    });

    const familyDir = () => path.join(root, 'codex-desktop');
    const staging   = () => fs.readdirSync(familyDir()).filter(entry => entry.startsWith('.staging-'));
    const ledger    = () => JSON.parse(fs.readFileSync(path.join(familyDir(), 'ledger.json'), 'utf8'));

    test('identity is location-free and moves with version, build and cdhash', () => {
        const identity = {bundleId: CODEX.bundleId, shortVersion: '1.0', buildVersion: '7', cdhash: 'b'.repeat(40)};
        const id       = harnessGenerationId(identity);

        expect(id).toMatch(/^[a-f0-9]{64}$/);
        expect(harnessGenerationId({...identity})).toBe(id);

        for (const change of [{shortVersion: '1.1'}, {buildVersion: '8'}, {cdhash: 'c'.repeat(40)}]) {
            expect(harnessGenerationId({...identity, ...change})).not.toBe(id)
        }

        expect(() => harnessGenerationId({...identity, cdhash: 'not-hex'})).toThrow(/identity-invalid/);
        expect(() => harnessGenerationId({...identity, buildVersion: ' '})).toThrow(/identity-invalid/)
    });

    test('admits a verified build by copying it, probes the COPY, and selects it', async () => {
        const source = makeSource(roots);
        let   probedPath;

        const result = await materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: source,
            seams: build({probe: ({binaryPath}) => (probedPath = binaryPath, {available: true})})
        });

        expect(result).toMatchObject({admitted: true, reason: null});
        expect(result.appBundle).toBe(path.join(familyDir(), result.id, 'ChatGPT.app'));
        expect(fs.existsSync(result.binaryPath)).toBe(true);
        expect(probedPath.startsWith(familyDir())).toBe(true);
        expect(probedPath.startsWith(source)).toBe(false);
        expect(staging()).toEqual([]);
        expect(ledger().admitted).toHaveLength(1);
        expect(selectHarnessGeneration({root, family: 'codex-desktop'})).toEqual({
            id: result.id, appBundle: result.appBundle, binaryPath: result.binaryPath, shortVersion: '26.1103.60933', buildVersion: '25894'
        })
    });

    test('each failed check refuses by name, cleans its staging copy, and keeps the selection', async () => {
        const source  = makeSource(roots);
        const current = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams: build()});
        const next    = {shortVersion: '26.1110.1', buildVersion: '26000', cdhash: 'd'.repeat(64)};

        for (const [seams, reason, options = {}] of [
            [build({...next, bundleId: 'com.example.other'}),            'bundle-identity-mismatch'],
            [build({...next, verified: false}),                          'signature-invalid'],
            [build({...next, teamId: 'AAAAAAAAAA'}),                     'team-identity-mismatch'],
            [build({...next, gatekeeper: false}),                        'gatekeeper-rejected'],
            [build({...next, executable: '../escape'}),                  'bundle-metadata-invalid'],
            [build({...next, probe: () => ({available: false, reason: 'updater-disable-predicate-missing'})}),
                                                                         'probe-refused:updater-disable-predicate-missing'],
            [build({...next, probe: () => { throw new Error('boom') }}), 'probe-refused:error'],
            [{...build(next), copyBundle: () => { throw new Error('disk full') }}, 'copy-failed'],
            [build(next), 'bundle-version-mismatch', {expectedShortVersion: '26.1110.2'}]
        ]) {
            const result = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams, ...options});

            expect(result, reason).toMatchObject({admitted: false, appBundle: null, binaryPath: null, reason});
            expect(staging(), reason).toEqual([]);
            expect(selectHarnessGeneration({root, family: 'codex-desktop'}).id, reason).toBe(current.id)
        }

        expect(ledger().rejected.map(entry => entry.reason)).toHaveLength(9);
        expect(ledger().admitted).toHaveLength(1)
    });

    test('a family whose capability probe is missing is refused, not admitted on its signature alone', async () => {
        const result = await materializeHarnessGeneration({
            root, family: 'claude-desktop', sourceBundle: makeSource(roots, 'Claude'),
            seams: {...build({bundleId: 'com.anthropic.claudefordesktop', teamId: 'Q6L2SF6YDW', executable: 'Claude'}), probe: undefined}
        });

        expect(result).toMatchObject({admitted: false, reason: 'family-probe-unavailable'})
    });

    test('Claude Desktop admission runs its registered probe on the copy and refuses a build that drops the updater gate', async () => {
        const
            gate    = 'Auto-updates disabled by enterprise policy',
            markers = ['/Library/Managed Preferences/com.anthropic.claudefordesktop.plist', 'disableAutoUpdates', gate],
            // every host step but the probe, so the family's own probe runs
            {probe, ...claude} = build({bundleId: 'com.anthropic.claudefordesktop', teamId: 'Q6L2SF6YDW', executable: 'Claude'}),
            claudeSource = asar => {
                const appBundle = makeSource(roots, 'Claude'), contents = path.join(appBundle, 'Contents');

                fs.mkdirSync(path.join(contents, 'Resources'));
                fs.writeFileSync(path.join(contents, 'Resources', 'app.asar'), asar.join('\n'));
                fs.mkdirSync(path.join(contents, 'Frameworks', 'Electron Framework.framework'), {recursive: true});
                fs.writeFileSync(path.join(contents, 'Frameworks', 'Electron Framework.framework', 'Electron Framework'), 'user-data-dir');
                return appBundle
            };

        const admitted = await materializeHarnessGeneration({root, family: 'claude-desktop', sourceBundle: claudeSource(markers), seams: claude});

        expect(admitted).toMatchObject({admitted: true, reason: null});

        const refused = await materializeHarnessGeneration({
            root, family: 'claude-desktop', sourceBundle: claudeSource(markers.filter(marker => marker !== gate)),
            seams: {...claude, readBundleInfo: () => ({bundleId: 'com.anthropic.claudefordesktop', shortVersion: '5.2', buildVersion: '5.2', executable: 'Claude'}),
                inspectSignature: () => ({verified: true, teamId: 'Q6L2SF6YDW', cdhash: 'f'.repeat(64)})}
        });

        expect(refused).toMatchObject({admitted: false, reason: `probe-refused:app-contract-marker-missing:${gate}`});
        expect(selectHarnessGeneration({root, family: 'claude-desktop'}).id).toBe(admitted.id)
    });

    test('the host gate holds for every family but Claude Desktop, which needs its updater off by policy', () => {
        expect(readHarnessHostGate({family: 'codex-desktop'})).toEqual({ready: true, reason: null});
        expect(readHarnessHostGate({family: 'antigravity'})).toEqual({ready: true, reason: null});
        expect(readHarnessHostGate({family: 'claude-desktop', seams: {extract: () => 'true'}})).toEqual({ready: true, reason: null});

        const blocked = readHarnessHostGate({family: 'claude-desktop', seams: {extract: () => null}});

        expect(blocked.ready).toBe(false);
        expect(blocked.reason).toContain('does not set disableAutoUpdates');
        expect(() => readHarnessHostGate({family: 'codex'})).toThrow(/unknown-family/)
    });

    test('re-admitting a known build is a no-op that never displaces a newer selection', async () => {
        const source = makeSource(roots);
        const older  = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams: build()});
        const newer  = await materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: source, seams: build({shortVersion: '26.1110.1', buildVersion: '26000', cdhash: 'e'.repeat(64)})
        });
        const again = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams: build()});

        expect(again).toEqual(older);
        expect(ledger().admitted.map(entry => entry.id)).toEqual([older.id, newer.id]);
        expect(selectHarnessGeneration({root, family: 'codex-desktop'}).id).toBe(newer.id);
        expect(staging()).toEqual([])
    });

    test('lists every admitted generation whose copy is present, newest first; a removed copy drops out of the list and the selection', async () => {
        const source = makeSource(roots);
        const older  = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams: build()});
        const newer  = await materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: source, seams: build({shortVersion: '26.1110.1', buildVersion: '26000', cdhash: 'e'.repeat(64)})
        });

        expect(listHarnessGenerations({root, family: 'codex-desktop'})).toMatchObject([
            {id: newer.id, binaryPath: newer.binaryPath, shortVersion: '26.1110.1', buildVersion: '26000'},
            {id: older.id, binaryPath: older.binaryPath}
        ]);

        fs.rmSync(path.join(familyDir(), newer.id), {recursive: true, force: true});

        expect(listHarnessGenerations({root, family: 'codex-desktop'}).map(({id}) => id)).toEqual([older.id]);
        expect(selectHarnessGeneration({root, family: 'codex-desktop'}).id).toBe(older.id)
    });

    /** @summary Admits `count` builds of one source, oldest first. */
    const admitBuilds = async count => {
        const source = makeSource(roots), admitted = [];

        for (let i = 0; i < count; i++) {
            admitted.push(await materializeHarnessGeneration({
                root, family: 'codex-desktop', sourceBundle: source,
                seams: build({shortVersion: `26.11${i}.0`, buildVersion: String(26000 + i), cdhash: String(i).repeat(64)})
            }))
        }

        return admitted
    };

    test('retirement keeps the selected generation, its rollback and every held one, removes the other copies and stamps their ledger entries', async () => {
        const [g0, g1, g2, g3, g4] = await admitBuilds(5), at = new Date('2026-11-13T03:00:00Z');

        expect(await retireHarnessGenerations({root, family: 'codex-desktop', held: () => [g1.id], now: () => at}))
            .toEqual({retired: [g2.id, g0.id], kept: [g4.id, g3.id, g1.id]});

        expect(listHarnessGenerations({root, family: 'codex-desktop'}).map(({id}) => id)).toEqual([g4.id, g3.id, g1.id]);
        expect(selectHarnessGeneration({root, family: 'codex-desktop'}).id, 'a retirement never moves the selection').toBe(g4.id);
        expect(fs.existsSync(path.join(familyDir(), g2.id))).toBe(false);
        expect(ledger().admitted, 'the ledger keeps every admission').toHaveLength(5);
        expect(ledger().admitted.filter(entry => entry.retiredAt).map(entry => [entry.id, entry.retiredAt]))
            .toEqual([[g0.id, at.toISOString()], [g2.id, at.toISOString()]]);

        expect(await retireHarnessGenerations({root, family: 'codex-desktop', held: () => [g1.id]})).toEqual({retired: [], kept: [g4.id, g3.id, g1.id]})
    });

    test('retirement reads what is held on the family\'s chain, after the admission queued before it; a read that throws or is missing keeps every copy', async () => {
        const [g0, g1, g2] = await admitBuilds(3), holds = [];
        let release;
        const gate = new Promise(resolve => release = resolve);

        // an admission still copying, so the retirement queues behind it
        const admission = materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: makeSource(roots),
            seams: {
                ...build({shortVersion: '26.113.0', buildVersion: '26003', cdhash: '3'.repeat(64)}),
                copyBundle: async (source, target) => { await gate; fs.cpSync(source, target, {recursive: true}) }
            }
        });
        const retirement = retireHarnessGenerations({root, family: 'codex-desktop', held: () => holds});

        holds.push(g0.id);
        release();

        const g3 = await admission;

        expect(await retirement, 'the newest two after that admission, and the hold published while waiting').toEqual({retired: [g1.id], kept: [g3.id, g2.id, g0.id]});

        expect(await retireHarnessGenerations({root, family: 'codex-desktop', held: () => { throw new Error('a pin cannot be read') }}))
            .toEqual({retired: [], kept: [g3.id, g2.id, g0.id], reason: 'a pin cannot be read'});
        expect(await retireHarnessGenerations({root, family: 'codex-desktop'})).toMatchObject({retired: [], kept: [g3.id, g2.id, g0.id]});
        expect(fs.existsSync(path.join(familyDir(), g0.id))).toBe(true)
    });

    test('a retired build admitted again has its copy back without its retiredAt stamp, and never displaces the selection', async () => {
        const [g0, , g2] = await admitBuilds(3);

        await retireHarnessGenerations({root, family: 'codex-desktop', held: () => []});
        expect(ledger().admitted[0]).toMatchObject({id: g0.id, retiredAt: expect.any(String)});

        const again = await materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: makeSource(roots), seams: build({shortVersion: '26.110.0', buildVersion: '26000', cdhash: '0'.repeat(64)})
        });

        expect(again).toMatchObject({admitted: true, id: g0.id});
        expect(ledger().admitted[0].retiredAt).toBeUndefined();
        expect(selectHarnessGeneration({root, family: 'codex-desktop'}).id).toBe(g2.id)
    });

    test('the first bound Start proves a generation once, and the list carries its provenAt', async () => {
        const [g0, g1] = await admitBuilds(2), at = new Date('2026-11-22T06:00:00Z'), family = 'codex-desktop';

        expect(await markHarnessGenerationProven({root, family, id: g0.id, now: () => at})).toEqual({proven: true});
        expect(await markHarnessGenerationProven({root, family, id: g0.id}), 'a second bound Start records nothing').toEqual({proven: false});
        expect(await markHarnessGenerationProven({root, family, id: 'f'.repeat(64)})).toEqual({proven: false});

        expect(listHarnessGenerations({root, family}).map(({id, provenAt}) => [id, provenAt]))
            .toEqual([[g1.id, undefined], [g0.id, at.toISOString()]]);
        expect(selectHarnessGeneration({root, family}).id, 'a proof never moves the selection').toBe(g1.id)
    });

    test('a late refusal rejects at once: the generation leaves admitted for rejected, the selection falls back, and the next retirement removes its copy', async () => {
        const [g0, g1] = await admitBuilds(2), family = 'codex-desktop';

        expect(await recordHarnessGenerationBindingRefusal({root, family, id: g1.id, code: 'route-mismatch', weight: 'late'})).toEqual({rejected: true});

        expect(ledger().admitted.map(entry => entry.id)).toEqual([g0.id]);
        expect(ledger().rejected.at(-1)).toMatchObject({id: g1.id, shortVersion: '26.111.0', reason: 'binding-refused:route-mismatch', bindingProofRevision: 1});
        expect(isBindingRejection(ledger().rejected.at(-1))).toBe(true);
        expect(selectHarnessGeneration({root, family}).id).toBe(g0.id);
        expect(fs.existsSync(path.join(familyDir(), g1.id)), 'the rejection itself removes nothing').toBe(true);

        expect(await retireHarnessGenerations({root, family, held: () => []})).toEqual({retired: [g1.id], kept: [g0.id]});
        expect(fs.existsSync(path.join(familyDir(), g1.id))).toBe(false)
    });

    test('an early refusal is inconclusive once, rejects on the same code again, and a different early code replaces it', async () => {
        const [, g1] = await admitBuilds(2), family = 'codex-desktop', at = new Date('2026-11-22T06:00:00Z');
        const refuse = code => recordHarnessGenerationBindingRefusal({root, family, id: g1.id, code, weight: 'early', now: () => at});

        expect(await refuse('listener-unproven')).toEqual({rejected: false});
        expect(ledger().admitted[1].bindingRefusal).toEqual({code: 'listener-unproven', at: at.toISOString()});

        expect(await refuse('renderer-unproven'), 'another step is a first refusal at that step').toEqual({rejected: false});
        expect(ledger().admitted[1].bindingRefusal.code).toBe('renderer-unproven');

        expect(await refuse('renderer-unproven')).toEqual({rejected: true});
        expect(ledger().rejected.at(-1)).toMatchObject({id: g1.id, reason: 'binding-refused:renderer-unproven'})
    });

    test('a proven or unknown generation records nothing, and a proof clears an early refusal', async () => {
        const [g0, g1] = await admitBuilds(2), family = 'codex-desktop';

        await markHarnessGenerationProven({root, family, id: g0.id});
        expect(await recordHarnessGenerationBindingRefusal({root, family, id: g0.id, code: 'route-mismatch', weight: 'late'})).toEqual({rejected: false});
        expect(await recordHarnessGenerationBindingRefusal({root, family, id: 'f'.repeat(64), code: 'route-mismatch', weight: 'late'})).toEqual({rejected: false});

        await recordHarnessGenerationBindingRefusal({root, family, id: g1.id, code: 'listener-unproven', weight: 'early'});
        await markHarnessGenerationProven({root, family, id: g1.id});
        expect(ledger().admitted[1].bindingRefusal).toBeUndefined();
        expect(ledger().admitted.map(entry => entry.id)).toEqual([g0.id, g1.id])
    });

    test('a rejected copy something holds, or whose hold cannot be read, survives the retirement; only a binding rejection reads as one', async () => {
        const [g0, g1] = await admitBuilds(2), family = 'codex-desktop';

        await recordHarnessGenerationBindingRefusal({root, family, id: g1.id, code: 'route-mismatch', weight: 'late'});

        expect(await retireHarnessGenerations({root, family, held: () => [g1.id]})).toEqual({retired: [], kept: [g0.id]});
        expect(await retireHarnessGenerations({root, family, held: () => { throw new Error('a pin cannot be read') }}))
            .toEqual({retired: [], kept: [g0.id], reason: 'a pin cannot be read'});
        expect(fs.existsSync(path.join(familyDir(), g1.id))).toBe(true);
        expect(listHarnessGenerations({root, family}).map(({id}) => id), 'and it is never listed again').toEqual([g0.id]);

        expect(isBindingRejection({reason: 'probe-refused:error'})).toBe(false);
        expect(isBindingRejection({reason: 'gatekeeper-rejected'})).toBe(false);
        expect(isBindingRejection(undefined)).toBe(false)
    });

    test('a published copy whose seal no longer verifies is reported, never replaced', async () => {
        const source   = makeSource(roots);
        const admitted = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams: build()});
        const result   = await materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: source,
            seams: build({inspectSignature: bundle => ({verified: bundle.includes('.staging-'), teamId: CODEX.teamId, cdhash: 'a'.repeat(64)})})
        });

        expect(result).toMatchObject({admitted: false, id: admitted.id, reason: 'existing-generation-invalid'});
        expect(fs.existsSync(admitted.binaryPath)).toBe(true)
    });

    test('an interrupted run leaves nothing selectable, and the next run recovers', async () => {
        const source = makeSource(roots);
        const id     = harnessGenerationId({bundleId: CODEX.bundleId, shortVersion: '26.1103.60933', buildVersion: '25894', cdhash: 'a'.repeat(64)});

        // A crash after staging, and a crash after the rename but before the ledger write.
        fs.mkdirSync(path.join(familyDir(), '.staging-crashed', 'ChatGPT.app'), {recursive: true});
        fs.cpSync(source, path.join(familyDir(), id, 'ChatGPT.app'), {recursive: true});

        expect(selectHarnessGeneration({root, family: 'codex-desktop'})).toBeNull();

        const result = await materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: source, seams: build()});

        expect(result).toMatchObject({admitted: true, id});
        expect(staging()).toEqual([]);
        expect(selectHarnessGeneration({root, family: 'codex-desktop'}).id).toBe(id)
    });

    test('concurrent runs for one family serialize, so no verdict is lost', async () => {
        const source  = makeSource(roots);
        const results = await Promise.all(['1', '2', '3'].map(n => materializeHarnessGeneration({
            root, family: 'codex-desktop', sourceBundle: source, seams: build({buildVersion: n, cdhash: n.repeat(64)})
        })));

        expect(results.every(result => result.admitted)).toBe(true);
        expect(ledger().admitted.map(entry => entry.buildVersion)).toEqual(['1', '2', '3'])
    });

    test('invalid arguments and a malformed ledger refuse loudly', () => {
        const source = makeSource(roots);

        expect(() => materializeHarnessGeneration({root: 'relative', family: 'codex-desktop', sourceBundle: source})).toThrow(/root-must-be-absolute/);
        expect(() => materializeHarnessGeneration({root, family: 'codex', sourceBundle: source})).toThrow(/unknown-family/);
        expect(() => materializeHarnessGeneration({root, family: 'codex-desktop', sourceBundle: path.dirname(source)})).toThrow(/source-must-be-an-app-bundle/);

        fs.mkdirSync(familyDir(), {recursive: true});
        fs.writeFileSync(path.join(familyDir(), 'ledger.json'), '{not json');
        expect(() => selectHarnessGeneration({root, family: 'codex-desktop'})).toThrow(/ledger-invalid/)
    });

    test('Antigravity normal Start prefers newest proven, falls back to bootstrap newest admitted, and surfaces waiting trial cleanly (#2410)', () => {
        const
            proven   = {id: 'a'.repeat(64), shortVersion: '2.38.0', buildVersion: '2380', provenAt: '2026-12-10T00:00:00.000Z'},
            older    = {id: 'b'.repeat(64), shortVersion: '2.37.0', buildVersion: '2370', provenAt: '2026-12-01T00:00:00.000Z'},
            unproven = {id: 'c'.repeat(64), shortVersion: '2.40.0', buildVersion: '2400'},
            olderUnp = {id: 'd'.repeat(64), shortVersion: '2.39.0', buildVersion: '2390'};

        // Proven + newer unproven: normal Start picks proven; waiting trial names newest unproven
        expect(selectStartHarnessGeneration({family: 'antigravity', generations: [unproven, proven, older]})).toBe(proven);
        expect(pendingTrialHarnessGeneration({family: 'antigravity', generations: [unproven, proven, older]}))
            .toEqual({id: unproven.id, shortVersion: '2.40.0', buildVersion: '2400'});
        expect(resolveWaitingTrialGeneration({family: 'antigravity', generations: [unproven, proven, older], trialGenerationId: unproven.id})).toBe(unproven);
        expect(resolveWaitingTrialGeneration({family: 'antigravity', generations: [unproven, proven, older], trialGenerationId: proven.id})).toBeNull();
        expect(resolveWaitingTrialGeneration({family: 'antigravity', generations: [unproven, proven, older], trialGenerationId: 'f'.repeat(64)})).toBeNull();

        // Older unproven behind newer proven is superseded, never waiting
        expect(pendingTrialHarnessGeneration({family: 'antigravity', generations: [proven, olderUnp]})).toBeNull();
        expect(resolveWaitingTrialGeneration({family: 'antigravity', generations: [proven, olderUnp], trialGenerationId: olderUnp.id})).toBeNull();

        // Bootstrap (0 proven builds): normal Start takes newest admitted; no separate waiting trial banner
        expect(selectStartHarnessGeneration({family: 'antigravity', generations: [unproven]})).toBe(unproven);
        expect(pendingTrialHarnessGeneration({family: 'antigravity', generations: [unproven]})).toBeNull();
        expect(resolveWaitingTrialGeneration({family: 'antigravity', generations: [unproven], trialGenerationId: unproven.id})).toBe(unproven);

        // Non-Antigravity families have no binding proof: always take newest admitted and never emit pendingTrialGeneration
        expect(selectStartHarnessGeneration({family: 'claude-desktop', generations: [unproven, proven]})).toBe(unproven);
        expect(pendingTrialHarnessGeneration({family: 'claude-desktop', generations: [unproven, proven]})).toBeNull();
        expect(resolveWaitingTrialGeneration({family: 'codex-desktop', generations: [unproven, proven], trialGenerationId: unproven.id})).toBeNull();

        // Typed refusal for proven, gone, malformed, non-opted-in, or custom-launch seats
        for (const bad of [
            {optedIn: true,  generations: [unproven, proven], trialGenerationId: proven.id},
            {optedIn: true,  generations: [unproven, proven], trialGenerationId: 'e'.repeat(64)},
            {optedIn: true,  generations: [unproven, proven], trialGenerationId: 'not-a-generation-id'},
            {optedIn: false, generations: [unproven, proven], trialGenerationId: unproven.id},
            {optedIn: true,  generations: [unproven, proven], trialGenerationId: unproven.id, agent: {harnessType: 'antigravity', metadata: {launch: {command: '/x'}}}},
            {optedIn: true,  generations: [unproven, proven], trialGenerationId: unproven.id, agent: {harnessType: 'claude-desktop', metadata: {}}}
        ]) {
            expect(() => assertWaitingTrialGeneration({family: 'antigravity', caller: 'FleetManager.startAgent', ...bad}))
                .toThrow(expect.objectContaining({code: 'generation-not-waiting'}))
        }
    });

    test('retirement preserves the newest proven build even when two newer unproven builds wait untried (#2410)', async () => {
        const
            ag     = {bundleId: 'com.google.antigravity', teamId: 'EQHXZ8M8AV', executable: 'Electron'},
            source = makeSource(roots, 'Electron'),
            first  = await materializeHarnessGeneration({root, family: 'antigravity', sourceBundle: source, seams: build({...ag, shortVersion: '2.38.0', buildVersion: '2380', cdhash: '1'.repeat(64)})}),
            second = await materializeHarnessGeneration({root, family: 'antigravity', sourceBundle: source, seams: build({...ag, shortVersion: '2.39.0', buildVersion: '2390', cdhash: '2'.repeat(64)})}),
            third  = await materializeHarnessGeneration({root, family: 'antigravity', sourceBundle: source, seams: build({...ag, shortVersion: '2.40.0', buildVersion: '2400', cdhash: '3'.repeat(64)})});

        await markHarnessGenerationProven({root, family: 'antigravity', id: first.id});
        const retired = await retireHarnessGenerations({root, family: 'antigravity', held: () => []});

        expect(retired.retired).toEqual([]);
        expect(retired.kept).toEqual([third.id, second.id, first.id]);
        expect(fs.existsSync(first.binaryPath)).toBe(true)
    })
});
