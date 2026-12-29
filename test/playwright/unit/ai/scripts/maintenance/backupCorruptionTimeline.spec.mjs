import {execFileSync}  from 'node:child_process';
import fs              from 'node:fs/promises';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {test, expect}  from '@playwright/test';
import {
    analyzeSubsystem,
    buildCoverageTimeline,
    buildReport,
    classifyBackup,
    extractBackupCounts,
    formatReport,
    readArtifactSizes,
    readBackupEntries
} from '../../../../../../ai/scripts/maintenance/backupCorruptionTimeline.mjs';

/**
 * @summary Unit coverage for the artifact-verified backup-corruption timeline diagnostic.
 * Fixture-based — never touches a real backup dir or the live store. Covers the live incident shape:
 * a manifest claiming N memories while the actual memory JSONL artifact is empty (false-green).
 * @see ai/scripts/maintenance/backupCorruptionTimeline.mjs
 */

const claimMeta = (memories, chunks = 30000, graph = 100000) => ({
    completedAt: '2026-06-18T07:42:41Z',
    gitSha     : 'abc123',
    subsystems : {
        mc   : {message: `Export complete. Exported ${memories} memories, 1023 summaries, and 0 graph elements.`},
        kb   : {message: `Export complete. Exported ${chunks} knowledge base chunks.`},
        graph: {message: `Export complete. Exported 0 memories, 0 summaries, and ${graph} graph elements.`}
    }
});

// artifacts: bytes per ARTIFACT_SPECS key. The incident shape = mcMemory 0 bytes despite a positive claim.
const falseGreenArtifacts = {mcMemory: 0,      mcSummaries: 5622247, kb: 1688668103, graph: 72821271};
const verifiedArtifacts   = {mcMemory: 500000, mcSummaries: 5622247, kb: 1688668103, graph: 72821271};

test('the CLI scans the writer’s root unless the reader selects another archive', async ({}, testInfo) => {
    const root       = testInfo.outputPath('timeline'),
          home       = path.join(root, 'home'),
          defaultDir = path.join(home, '.neo-ai', 'backups'),
          configured = path.join(root, 'configured'),
          legacy     = path.join(root, '.neo-ai-data', 'backups'),
          checkout   = fileURLToPath(new URL('../../../../../../', import.meta.url)),
          script     = 'ai/scripts/maintenance/backupCorruptionTimeline.mjs',
          cli        = path.join(root, script),
          env        = {HOME: home, USERPROFILE: home, NEO_PLANE_DATA_ROOT: path.join(root, 'plane')},
          scan       = (settings, ...args) => JSON.parse(execFileSync(process.execPath, [cli, '--json', ...args], {
              cwd: home, encoding: 'utf8', env: {...env, ...settings}
          }));

    // A regression to a package-relative path must only reach our decoy, never a developer's backups.
    await fs.mkdir(path.dirname(cli), {recursive: true});
    await fs.copyFile(path.join(checkout, script), cli);
    for (const dir of ['node_modules', 'ai/services']) {
        await fs.symlink(path.join(checkout, dir), path.join(root, dir), 'junction')
    }

    const template = new URL('../../../../../../ai/config.template.mjs', import.meta.url);

    await fs.writeFile(path.join(root, 'ai/config.mjs'), `export {default} from '${template.href}'`);
    for (const [dir, content] of [[defaultDir, '{}\n'], [configured, '']]) {
        const bundle = path.join(dir, 'backup-2026-06-18');

        await fs.mkdir(path.join(bundle, 'mc'), {recursive: true});
        await fs.writeFile(path.join(bundle, 'bundle-meta.json'), JSON.stringify(claimMeta(1)));
        await fs.writeFile(path.join(bundle, 'mc/memory-backup-1.jsonl'), content)
    }

    expect(scan({})).toMatchObject({backupsDir: defaultDir, totalBackups: 1, artifactVerifiedClean: 1});
    expect(scan({NEO_BACKUP_PATH: configured})).toMatchObject({backupsDir: configured, totalBackups: 1, manifestFalseGreen: 1});

    await fs.unlink(path.join(root, 'ai/config.mjs'));
    expect(scan({NEO_BACKUP_PATH: configured}, '--backups', legacy)).toMatchObject({backupsDir: legacy, totalBackups: 0})
});

test.describe('backupCorruptionTimeline — extractBackupCounts (manifest claim only)', () => {
    test('parses mc / kb / graph counts from a manifest', () => {
        const counts = extractBackupCounts(claimMeta(18835));

        expect(counts.mc).toEqual({memories: 18835, summaries: 1023});
        expect(counts.kb).toEqual({chunks: 30000});
        expect(counts.graph).toEqual({elements: 100000});
    });

    test('returns null for an absent or shapeless manifest', () => {
        expect(extractBackupCounts(null)).toBeNull();
        expect(extractBackupCounts({subsystems: {}})).toMatchObject({mc: null, kb: null, graph: null});
    });
});

test.describe('backupCorruptionTimeline — classifyBackup (artifact verification)', () => {
    test('THE incident shape: manifest claims 18835 memories but the artifact is 0 bytes → manifest-false-green, NOT clean', () => {
        const {status, subsystems} = classifyBackup({counts: extractBackupCounts(claimMeta(18835)), artifacts: falseGreenArtifacts});

        expect(subsystems.mcMemory).toMatchObject({claim: 18835, bytes: 0, verdict: 'false-green'});
        expect(status).toBe('manifest-false-green');
        expect(status).not.toBe('clean');
    });

    test('manifest claim + non-empty artifact → verified / clean', () => {
        const {status, subsystems} = classifyBackup({counts: extractBackupCounts(claimMeta(18835)), artifacts: verifiedArtifacts});

        expect(subsystems.mcMemory).toMatchObject({claim: 18835, bytes: 500000, verdict: 'verified'});
        expect(status).toBe('clean');
    });

    test('no manifest at all → export-failed (every subsystem no-manifest)', () => {
        const {status, subsystems} = classifyBackup({counts: null, artifacts: {}});

        expect(status).toBe('export-failed');
        expect(subsystems.mcMemory.verdict).toBe('no-manifest');
    });
});

test.describe('backupCorruptionTimeline — buildCoverageTimeline + analyzeSubsystem', () => {
    test('a series of manifest-false-green MC backups has zero verified-clean and no recoverable backup', () => {
        const timeline = buildCoverageTimeline([
            {timestamp: '2026-06-18', meta: claimMeta(18835), artifacts: falseGreenArtifacts},
            {timestamp: '2026-05-27', meta: claimMeta(14520), artifacts: falseGreenArtifacts},
            {timestamp: '2026-06-20', meta: null,             artifacts: {}}
        ]);

        // sorted chronologically
        expect(timeline.map(r => r.timestamp)).toEqual(['2026-05-27', '2026-06-18', '2026-06-20']);
        expect(timeline[0].status).toBe('manifest-false-green');
        expect(timeline[2].status).toBe('export-failed');

        const mc = analyzeSubsystem(timeline, 'mcMemory');

        expect(mc.verifiedClean).toBe(0);
        expect(mc.falseGreen).toBe(2);
        expect(mc.noRecoverableBackup).toBe(true);
        expect(mc.falseGreenSpan).toEqual({from: '2026-05-27', to: '2026-06-18'});
        expect(mc.firstManifestAbsent).toBe('2026-06-20');
    });

    test('a verified-clean MC backup makes the series recoverable', () => {
        const timeline = buildCoverageTimeline([
            {timestamp: '2026-06-18', meta: claimMeta(18835), artifacts: verifiedArtifacts}
        ]);

        const mc = analyzeSubsystem(timeline, 'mcMemory');

        expect(mc.verifiedClean).toBe(1);
        expect(mc.noRecoverableBackup).toBe(false);
        expect(mc.lastVerifiedClean).toBe('2026-06-18');
    });
});

test.describe('backupCorruptionTimeline — readArtifactSizes (injected fs)', () => {
    test('stats the per-subsystem artifact byte sizes; missing file → null', async () => {
        const fsModule = {
            pathExists: async dir => !dir.endsWith('/graph'),         // graph subdir missing
            readdir   : async dir => dir.endsWith('/mc') ? ['memory-backup-x.jsonl', 'summaries-backup-x.jsonl']
                                   : dir.endsWith('/kb') ? ['knowledge-base-backup-x.jsonl']
                                   : [],
            stat      : async p => ({size: p.includes('memory-backup') ? 0 : 4242})
        };

        const sizes = await readArtifactSizes({backupDir: '/b', fsModule});

        expect(sizes).toEqual({mcMemory: 0, mcSummaries: 4242, kb: 4242, graph: null});
    });

    test('a bundle written at the head names its artifacts .jsonl.br — their bytes are the artifact bytes (#974)', async () => {
        const fsModule = {
            pathExists: async () => true,
            readdir   : async dir => dir.endsWith('/mc') ? ['memory-backup-x.jsonl.br', 'summaries-backup-x.jsonl.br']
                                   : dir.endsWith('/kb') ? ['knowledge-base-backup-x.jsonl.br']
                                   : ['graph-backup-x.jsonl.br'],
            stat      : async () => ({size: 777})
        };

        expect(await readArtifactSizes({backupDir: '/b', fsModule})).toEqual({mcMemory: 777, mcSummaries: 777, kb: 777, graph: 777});
    });
});

test.describe('backupCorruptionTimeline — readBackupEntries (injected fs)', () => {
    test('reads manifest + artifact sizes per backup; non-backup dirs filtered', async () => {
        const meta     = claimMeta(18835),
              fsModule = {
                  pathExists: async p => !p.endsWith('graph'),
                  readdir   : async dir => {
                      if (dir.endsWith('backups')) return ['backup-2026-06-18Z', 'not-a-backup'];
                      if (dir.endsWith('/mc'))     return ['memory-backup-x.jsonl'];
                      if (dir.endsWith('/kb'))     return ['knowledge-base-backup-x.jsonl'];
                      return []
                  },
                  readJson: async () => meta,
                  stat    : async p => ({size: p.includes('memory-backup') ? 0 : 999})
              };

        const entries = await readBackupEntries({backupsDir: '/x/backups', fsModule});

        expect(entries.map(e => e.timestamp)).toEqual(['2026-06-18Z']);
        expect(entries[0].meta).toEqual(meta);
        expect(entries[0].artifacts.mcMemory).toBe(0);
        expect(entries[0].artifacts.kb).toBe(999);
    });

    test('returns [] when the backups dir does not exist', async () => {
        const entries = await readBackupEntries({backupsDir: '/nope', fsModule: {pathExists: async () => false}});

        expect(entries).toEqual([]);
    });
});

test.describe('backupCorruptionTimeline — buildReport', () => {
    test('aggregates artifact-verified / false-green / export-failed totals + per-subsystem analysis', () => {
        const timeline = buildCoverageTimeline([
            {timestamp: '2026-06-18', meta: claimMeta(18835), artifacts: falseGreenArtifacts},
            {timestamp: '2026-06-20', meta: null,             artifacts: {}}
        ]);

        const report = buildReport(timeline, '/backups');

        expect(report.totalBackups).toBe(2);
        expect(report.artifactVerifiedClean).toBe(0);
        expect(report.manifestFalseGreen).toBe(1);
        expect(report.exportFailed).toBe(1);
        expect(report.perSubsystem.mcMemory.noRecoverableBackup).toBe(true);
        expect(formatReport(report)).toContain('No verified file found in this directory.');
        expect(formatReport(report)).toContain('A clean memory file alone cannot prove a restore.');
    });
});
