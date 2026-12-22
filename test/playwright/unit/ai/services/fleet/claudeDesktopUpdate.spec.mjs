import {expect, test} from '@playwright/test';
import {createHash}   from 'node:crypto';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import {
    acquireClaudeDesktopUpdate,
    checkClaudeDesktopUpdate,
    parseClaudeCaskRecord,
    parseClaudeReleaseManifest
} from '../../../../../../ai/services/fleet/claudeDesktopUpdate.mjs';
import {
    materializeHarnessGeneration,
    readHarnessGenerationLedger,
    selectHarnessGeneration
} from '../../../../../../ai/services/fleet/harnessGeneration.mjs';

const
    RECORD_URL   = 'https://formulae.brew.sh/api/cask/claude.json',
    MANIFEST_URL = 'https://downloads.claude.ai/releases/darwin/universal/RELEASES.json',
    COMMIT       = 'ce4f8dd2e25346b37909530556abd6e2e7b00206',
    COMMIT_4     = 'bdcc341200000000000000000000000000000004',
    COMMIT_6     = '9999999600000000000000000000000000000006',
    COMMIT_7     = '8886f361d995f1da5d3c7526d77094a0002371a4',
    zipUrl       = (version, commit = COMMIT) => `https://downloads.claude.ai/releases/darwin/universal/${version}/Claude-${commit}.zip`,
    ZIP_URL      = zipUrl('5.11492.0');

/**
 * @summary A cask record in the shape Homebrew's API serves for `claude`, for the bytes given.
 * @param {Buffer} bytes
 * @param {Object} [overrides]
 * @returns {Object}
 */
const caskRecord = (bytes, overrides = {}) => ({
    token  : 'claude',
    version: `5.11492.0,${COMMIT}`,
    url    : ZIP_URL,
    sha256 : createHash('sha256').update(bytes).digest('hex'),
    ...overrides
});

/**
 * @summary A public macOS `RELEASES.json` manifest matching Anthropic's Squirrel schema (no SHA-256).
 * @param {String} [version='5.11492.0']
 * @param {Object} [options]
 * @param {String} [options.commit=COMMIT]
 * @param {String} [options.pubDate='2026-12-21T05:34:22.490Z']
 * @param {String} [options.url]
 * @param {Object} [options.overrides]
 * @returns {Object}
 */
const releaseManifest = (version = '5.11492.0', {
    commit    = COMMIT,
    pubDate   = '2026-12-21T05:34:22.490Z',
    url       = zipUrl(version, commit),
    overrides = {}
} = {}) => ({
    currentRelease: version,
    releases      : [{
        version,
        updateTo: {
            name    : `Claude ${version}`,
            version,
            pub_date: pubDate,
            url,
            notes   : ''
        }
    }],
    ...overrides
});

/** @summary A fetch double that stays silent until its `AbortSignal` fires. */
const silentFetch = (_url, {signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {once: true})
});

/**
 * @summary A fetch double serving the cask record, Anthropic's public manifest, and the archive, counting archive downloads.
 * @param {Object} record
 * @param {Buffer} bytes
 * @param {Object} [options]
 * @param {Object|Function} [options.manifest] Parsed manifest object or `(url, init) => Promise<Response>` override; defaults to matching `record`.
 * @returns {Function & {downloads: Number, downloadedUrls: String[]}}
 */
function vendorFetch(record, bytes, {manifest} = {}) {
    const
        [recordVersion = '5.11492.0', recordCommit = COMMIT] = typeof record?.version === 'string' ? record.version.split(',') : [],
        defaultManifest = releaseManifest(recordVersion, {commit: recordCommit, url: record?.url ?? zipUrl(recordVersion, recordCommit)});

    const fetchImpl = async (url, init) => {
        if (url === RECORD_URL) return Response.json(record);
        if (url === MANIFEST_URL) {
            if (typeof manifest === 'function') return manifest(url, init);
            const payload = manifest === undefined ? defaultManifest : manifest;
            return Response.json(payload)
        }
        if (url === record.url) {
            fetchImpl.downloads++;
            fetchImpl.downloadedUrls.push(url);
            return new Response(bytes, {status: 200})
        }
        throw new Error(`unexpected URL ${url}`)
    };

    fetchImpl.downloads      = 0;
    fetchImpl.downloadedUrls = [];
    return fetchImpl
}

/**
 * @summary Writes a minimal `Claude.app` into `directory`: its executable, and the version its Info.plist would
 * carry in `Contents/version`.
 * @param {String} directory
 * @param {String} [version='5.11492.0']
 * @returns {String} The bundle path.
 */
function makeClaudeBundle(directory, version = '5.11492.0') {
    const bundle = path.join(directory, 'Claude.app');

    fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), {recursive: true});
    fs.writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'Claude'), '#!/bin/sh\n', {mode: 0o755});
    fs.writeFileSync(path.join(bundle, 'Contents', 'version'), version);
    return bundle
}

/** @summary The version a test bundle carries. */
const bundleVersion = bundle => fs.readFileSync(path.join(bundle, 'Contents', 'version'), 'utf8');

/**
 * @summary The real admission, with host seams that read each copy's own version (its cdhash follows it)
 * instead of touching codesign, Gatekeeper or a probe.
 */
const claudeAdmission = options => materializeHarnessGeneration({
    ...options,
    seams: {
        copyBundle      : (src, target) => fs.cpSync(src, target, {recursive: true}),
        readBundleInfo  : bundle => ({bundleId: 'com.anthropic.claudefordesktop', shortVersion: bundleVersion(bundle), buildVersion: bundleVersion(bundle), executable: 'Claude'}),
        inspectSignature: bundle => ({verified: true, teamId: 'Q6L2SF6YDW', cdhash: createHash('sha256').update(bundleVersion(bundle)).digest('hex')}),
        assessGatekeeper: () => true,
        probe           : async () => ({available: true, reason: null})
    }
});

test.describe('claudeDesktopUpdate', () => {
    let root;

    test.beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-claude-update-'))
    });

    test.afterEach(() => {
        fs.rmSync(root, {recursive: true, force: true})
    });

    /**
     * @summary Seeds a selected generation at `seeded`, then acquires twice from a record advertising
     * `advertised` for a zip whose bundle carries `actual`.
     */
    async function acquireOverSeed({seeded, advertised, actual}) {
        const
            store     = path.join(root, 'generations'),
            bytes     = Buffer.from(`claude-${actual}-zip`),
            fetchImpl = vendorFetch(caskRecord(bytes, {version: `${advertised},${COMMIT}`, url: zipUrl(advertised)}), bytes),
            acquire   = () => acquireClaudeDesktopUpdate({
                root                 : store,
                fetchImpl,
                extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, actual),
                materializeGeneration: claudeAdmission
            });

        const seed = await claudeAdmission({root: store, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed'), seeded)});

        expect(seed.admitted, 'the seeded generation is selected').toBe(true);

        return {first: await acquire(), second: await acquire(), fetchImpl, store}
    }

    test('reads the candidate a well-formed record names, its digest in lowercase hex', () => {
        const digest = 'D43FCE37CEA2366581D5126FE07322F15C3A32C4C30E626DBD9FD54145ED39B1';

        expect(parseClaudeCaskRecord(caskRecord(Buffer.alloc(0), {sha256: digest}))).toEqual({
            version   : '5.11492.0',
            commit    : COMMIT,
            archiveUrl: ZIP_URL,
            sha256    : digest.toLowerCase()
        })
    });

    test('a record whose URL is not the vendor zip for its own version and commit, or whose digest is not a SHA-256, refuses by name', () => {
        const refusals = {
            'record-version-invalid': [{version: '5.11492.0'}, {version: 'latest'}, {version: undefined}],
            'record-url-invalid'    : [
                {url: ZIP_URL.replace('downloads.claude.ai', 'downloads.claude.ai.example.com')},
                {url: ZIP_URL.replace('https:', 'http:')},
                {url: ZIP_URL.replace('/universal/', '/arm64/')},
                {url: `${ZIP_URL}?mirror=1`}
            ],
            'record-url-mismatch'   : [
                {url: ZIP_URL.replace('/5.11492.0/', '/5.1231.0/')},
                {url: ZIP_URL.replace(COMMIT, 'f'.repeat(40))}
            ],
            'record-digest-invalid' : [{sha256: undefined}, {sha256: 'no_check'}, {sha256: 'a'.repeat(63)}]
        };

        const refusalOf = record => {
            try {
                parseClaudeCaskRecord(record)
            } catch (error) {
                return error.code
            }
            return null
        };

        for (const [code, overrides] of Object.entries(refusals)) {
            for (const override of overrides) {
                expect(refusalOf(caskRecord(Buffer.alloc(0), override)), JSON.stringify(override)).toBe(code)
            }
        }
    });

    test('a candidate counts as an update only when it is newer than the selected generation, else the installed bundle, and not admitted yet', async () => {
        const
            fetchImpl  = vendorFetch(caskRecord(Buffer.from('zip')), Buffer.from('zip')),
            emptyStore = {readLedger: () => ({admitted: []}), select: () => null},
            check      = overrides => checkClaudeDesktopUpdate({root, fetchImpl, readBundleInfo: () => ({shortVersion: '5.1231.0'}), ...emptyStore, ...overrides});

        expect(await check()).toMatchObject({updateAvailable: true, currentVersion: '5.1231.0', candidate: {version: '5.11492.0'}});
        expect(await check({select: () => ({id: 'g'.repeat(64), shortVersion: '5.11492.0'})}), 'the selected generation wins over the installed bundle')
            .toMatchObject({updateAvailable: false, currentVersion: '5.11492.0', selectedGenerationId: 'g'.repeat(64)});
        expect(await check({readLedger: () => ({admitted: [{shortVersion: '5.11492.0'}]})})).toMatchObject({updateAvailable: false, alreadyAdmitted: true});
        expect(await check({readBundleInfo: () => { throw new Error('no bundle') }}), 'a host with neither takes the candidate')
            .toMatchObject({updateAvailable: true, currentVersion: null});
        expect(fetchImpl.downloads, 'a check never downloads the archive').toBe(0)
    });

    test('acquires a newer build: the zip is verified, extracted and admitted, and the store selects it with the zip URL as its source', async () => {
        const
            bytes     = Buffer.from('claude-5.11492.0-zip'),
            fetchImpl = vendorFetch(caskRecord(bytes), bytes),
            installed = makeClaudeBundle(path.join(root, 'installed')),
            store     = path.join(root, 'generations');

        const result = await acquireClaudeDesktopUpdate({
            root          : store,
            appBundle     : installed,
            fetchImpl,
            readBundleInfo: () => ({shortVersion: '5.1231.0'}),
            extractArchive: (archivePath, destinationDir) => {
                expect(fs.readFileSync(archivePath)).toEqual(bytes);
                makeClaudeBundle(destinationDir)
            },
            materializeGeneration: claudeAdmission
        });

        expect(result).toMatchObject({status: 'admitted', check: {candidate: {version: '5.11492.0'}}, generation: {admitted: true}});
        expect(selectHarnessGeneration({root: store, family: 'claude-desktop'})).toMatchObject({id: result.generation.id, shortVersion: '5.11492.0'});
        expect(readHarnessGenerationLedger({root: store, family: 'claude-desktop'}).admitted.at(-1)).toMatchObject({source: ZIP_URL, teamId: 'Q6L2SF6YDW'});

        const again = await acquireClaudeDesktopUpdate({root: store, appBundle: installed, fetchImpl});

        expect(again).toMatchObject({status: 'up-to-date', generation: null});
        expect(fetchImpl.downloads, 'the admitted build is never downloaded twice').toBe(1)
    });

    test('a record naming a version its bundle does not carry changes nothing: rejected before publication, the selection stays, the zip is not fetched again', async () => {
        const
            {first, second, fetchImpl, store} = await acquireOverSeed({seeded: '2.0.0', advertised: '3.0.0', actual: '1.0.0'}),
            ledger                            = readHarnessGenerationLedger({root: store, family: 'claude-desktop'});

        expect(first).toMatchObject({status: 'rejected', reason: 'bundle-version-mismatch'});
        expect(ledger.admitted.map(generation => generation.shortVersion)).toEqual(['2.0.0']);
        expect(ledger.rejected.at(-1)).toMatchObject({shortVersion: '1.0.0', source: zipUrl('3.0.0'), reason: 'bundle-version-mismatch'});
        expect(selectHarnessGeneration({root: store, family: 'claude-desktop'}).shortVersion).toBe('2.0.0');
        expect(second).toMatchObject({status: 'already-rejected'});
        expect(fetchImpl.downloads).toBe(1)
    });

    test('the same record over a bundle that carries its version is admitted, selected and fetched once', async () => {
        const {first, second, fetchImpl, store} = await acquireOverSeed({seeded: '2.0.0', advertised: '3.0.0', actual: '3.0.0'});

        expect(first).toMatchObject({status: 'admitted'});
        expect(selectHarnessGeneration({root: store, family: 'claude-desktop'}).shortVersion).toBe('3.0.0');
        expect(second).toMatchObject({status: 'up-to-date'});
        expect(fetchImpl.downloads).toBe(1)
    });

    test('bytes that do not match the record\'s SHA-256 are never extracted or admitted', async () => {
        const reached = [];

        await expect(acquireClaudeDesktopUpdate({
            root                 : path.join(root, 'generations'),
            fetchImpl            : vendorFetch(caskRecord(Buffer.from('the build the record names')), Buffer.from('other bytes')),
            readBundleInfo       : () => ({shortVersion: '5.1231.0'}),
            extractArchive       : () => reached.push('extract'),
            materializeGeneration: async () => reached.push('materialize')
        })).rejects.toMatchObject({code: 'digest-mismatch'});

        expect(reached).toEqual([])
    });

    test('a record that cannot be read fetches nothing, and a relative store root refuses', async () => {
        await expect(acquireClaudeDesktopUpdate({root: path.join(root, 'generations'), fetchImpl: async () => new Response(null, {status: 503})}))
            .rejects.toMatchObject({code: 'record-fetch-failed'});
        await expect(acquireClaudeDesktopUpdate({root: path.join(root, 'generations'), fetchImpl: silentFetch, fetchTimeoutMs: 25}))
            .rejects.toMatchObject({code: 'record-fetch-timeout'});
        await expect(acquireClaudeDesktopUpdate({root: path.join(root, 'generations'), fetchImpl: async () => new Response('<html>', {status: 200})}))
            .rejects.toMatchObject({code: 'record-invalid'});
        await expect(acquireClaudeDesktopUpdate({root: 'relative/store'})).rejects.toMatchObject({code: 'invalid-root'})
    });

    test('parses Anthropic public RELEASES.json without inventing a digest, and rejects malformed, wrong-host, or contradictory manifests', () => {
        const parsed = parseClaudeReleaseManifest({
            currentRelease: '19.39161.7',
            releases      : [
                {version: '19.39161.4', updateTo: {version: '19.39161.4', url: zipUrl('19.39161.4', COMMIT_4)}},
                {
                    version : '19.39161.7',
                    updateTo: {
                        name    : 'Claude 19.39161.7',
                        version : '19.39161.7',
                        pub_date: '2026-12-21T05:34:22.490Z',
                        url     : zipUrl('19.39161.7', COMMIT_7),
                        notes   : ''
                    }
                }
            ]
        });

        expect(parsed).toEqual({
            version    : '19.39161.7',
            commit     : COMMIT_7,
            archiveUrl : zipUrl('19.39161.7', COMMIT_7),
            publishedAt: '2026-12-21T05:34:22.490Z'
        });
        expect(parsed).not.toHaveProperty('sha256');

        const refusalOf = manifest => {
            try {
                parseClaudeReleaseManifest(manifest)
            } catch (error) {
                return error.code
            }
            return null
        };

        const cases = {
            'manifest-invalid': [
                null,
                [],
                {currentRelease: '19.39161.7', releases: []},
                {currentRelease: '19.39161.7', releases: [{version: '19.39161.7'}]},
                {currentRelease: '19.39161.7', releases: [{version: '19.39161.7', updateTo: []}]}
            ],
            'manifest-version-missing': [
                {},
                {currentRelease: 'latest', releases: []},
                {currentRelease: '19', releases: []}
            ],
            'manifest-url-invalid': [
                releaseManifest('19.39161.7', {url: zipUrl('19.39161.7', COMMIT_7).replace('downloads.claude.ai', 'downloads.claude.ai.example.com')}),
                releaseManifest('19.39161.7', {url: zipUrl('19.39161.7', COMMIT_7).replace('https:', 'http:')}),
                releaseManifest('19.39161.7', {url: zipUrl('19.39161.7', COMMIT_7).replace('/universal/', '/arm64/')}),
                releaseManifest('19.39161.7', {url: `${zipUrl('19.39161.7', COMMIT_7)}?mirror=1`})
            ],
            'manifest-version-mismatch': [
                {currentRelease: '19.39161.7', releases: [{version: '19.39161.4', updateTo: {version: '19.39161.4', url: zipUrl('19.39161.4', COMMIT_4)}}]},
                {
                    currentRelease: '19.39161.7',
                    releases      : [
                        {version: '19.39161.7', updateTo: {version: '19.39161.7', url: zipUrl('19.39161.7', COMMIT_7)}},
                        {version: '19.39161.7', updateTo: {version: '19.39161.7', url: zipUrl('19.39161.7', COMMIT_4)}}
                    ]
                },
                {currentRelease: '19.39161.7', releases: [{version: '19.39161.7', updateTo: {version: '19.39161.4', url: zipUrl('19.39161.7', COMMIT_7)}}]},
                releaseManifest('19.39161.7', {url: zipUrl('19.39161.4', COMMIT_7)})
            ]
        };

        for (const [code, inputs] of Object.entries(cases)) {
            for (const input of inputs) {
                expect(refusalOf(input), JSON.stringify(input)).toBe(code)
            }
        }
    });

    test('observed 19.39161.4 / 19.39161.7 cask lag reports .7 available while .4 stays selected with zero downloads or ledger writes', async () => {
        const
            store     = path.join(root, 'generations'),
            bytes4    = Buffer.from('claude-19.39161.4-zip'),
            cask4     = caskRecord(bytes4, {version: `19.39161.4,${COMMIT_4}`, url: zipUrl('19.39161.4', COMMIT_4)}),
            manifest7 = releaseManifest('19.39161.7', {commit: COMMIT_7}),
            fetchImpl = vendorFetch(cask4, bytes4, {manifest: manifest7});

        const seed = await claudeAdmission({root: store, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed'), '19.39161.4')});
        expect(seed.admitted).toBe(true);

        const ledgerBefore = JSON.stringify(readHarnessGenerationLedger({root: store, family: 'claude-desktop'}));

        const check = await checkClaudeDesktopUpdate({root: store, fetchImpl});
        expect(check).toMatchObject({
            updateAvailable         : true,
            downloadAvailable       : false,
            alreadyAdmitted         : true,
            announcedUpdateAvailable: true,
            announcedAlreadyAdmitted: false,
            currentVersion          : '19.39161.4',
            selectedGenerationId    : seed.id,
            candidate               : {version: '19.39161.4', commit: COMMIT_4},
            announcedCandidate      : {version: '19.39161.7', commit: COMMIT_7},
            manifestError           : null
        });
        expect(check.announcedCandidate).not.toHaveProperty('sha256');

        const result = await acquireClaudeDesktopUpdate({
            root                 : store,
            fetchImpl,
            extractArchive       : () => { throw new Error('version-only manifest must never reach extractor') },
            materializeGeneration: async () => { throw new Error('version-only manifest must never reach admitter') }
        });

        expect(result).toMatchObject({
            status    : 'update-available',
            generation: null,
            check     : {
                currentVersion    : '19.39161.4',
                candidate         : {version: '19.39161.4'},
                announcedCandidate: {version: '19.39161.7'}
            }
        });
        expect(fetchImpl.downloads, 'no archive download for version-only announcement').toBe(0);
        expect(selectHarnessGeneration({root: store, family: 'claude-desktop'})).toMatchObject({id: seed.id, shortVersion: '19.39161.4'});
        expect(JSON.stringify(readHarnessGenerationLedger({root: store, family: 'claude-desktop'})), 'no ledger write').toBe(ledgerBefore);

        // Even force=true downloads ONLY the digest-backed cask archive, never the manifest URL
        const forced = await acquireClaudeDesktopUpdate({
            root                 : store,
            force                : true,
            fetchImpl,
            extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, '19.39161.4'),
            materializeGeneration: claudeAdmission
        });
        expect(forced.status).toBe('admitted');
        expect(fetchImpl.downloadedUrls).toEqual([cask4.url])
    });

    test('covers equality and newer selection as up-to-date, and refuses to treat manifest failures as freshness', async () => {
        const
            store  = path.join(root, 'generations'),
            bytes7 = Buffer.from('claude-19.39161.7-zip'),
            cask7  = caskRecord(bytes7, {version: `19.39161.7,${COMMIT_7}`, url: zipUrl('19.39161.7', COMMIT_7)});

        const seed7 = await claudeAdmission({root: store, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed7'), '19.39161.7')});
        expect(seed7.admitted).toBe(true);

        // Equality (.7 selected, cask .7, manifest .7)
        const equalFetch = vendorFetch(cask7, bytes7, {manifest: releaseManifest('19.39161.7', {commit: COMMIT_7})});
        expect(await acquireClaudeDesktopUpdate({root: store, fetchImpl: equalFetch})).toMatchObject({status: 'up-to-date', generation: null});
        expect(equalFetch.downloads).toBe(0);

        // Manifest failures while cask matches selected must surface uncertainty, never up-to-date
        const manifestFailures = [
            ['manifest-fetch-failed', async () => new Response(null, {status: 503})],
            ['manifest-fetch-timeout', silentFetch],
            ['manifest-too-large', async () => new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new Uint8Array(512 * 1024).fill(65));
                    controller.enqueue(new Uint8Array(512 * 1024 + 1).fill(65));
                    controller.close()
                }
            }), {status: 200})],
            ['manifest-invalid', async () => new Response('', {status: 200})],
            ['manifest-invalid', async () => new Response('   ', {status: 200})],
            ['manifest-invalid', async () => new Response('<html>', {status: 200})],
            ['manifest-url-invalid', releaseManifest('19.39161.8', {url: 'https://mirror.example.com/Claude.zip'})],
            ['manifest-version-mismatch', {currentRelease: '19.39161.8', releases: [{version: '19.39161.7', updateTo: {version: '19.39161.7', url: zipUrl('19.39161.7', COMMIT_7)}}]}]
        ];

        for (const [expectedCode, manifestOverride] of manifestFailures) {
            const failFetch = vendorFetch(cask7, bytes7, {manifest: manifestOverride});
            const check     = await checkClaudeDesktopUpdate({root: store, fetchImpl: failFetch, fetchTimeoutMs: 25});
            expect(check.downloadAvailable, expectedCode).toBe(false);
            expect(check.manifestError?.code, expectedCode).toBe(expectedCode);
            await expect(acquireClaudeDesktopUpdate({root: store, fetchImpl: failFetch, fetchTimeoutMs: 25}), expectedCode)
                .rejects.toMatchObject({code: expectedCode});
            expect(failFetch.downloads, expectedCode).toBe(0)
        }

        // Newer selection (.9 selected > cask .7, with manifest equal to cask or between cask and selection at .8) stays up-to-date
        const seed9 = await claudeAdmission({root: store, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed9'), '19.39161.9')});
        expect(seed9.admitted).toBe(true);
        const newerFetch = vendorFetch(cask7, bytes7, {manifest: releaseManifest('19.39161.7', {commit: COMMIT_7})});
        expect(await acquireClaudeDesktopUpdate({root: store, fetchImpl: newerFetch})).toMatchObject({status: 'up-to-date', generation: null});
        expect(newerFetch.downloads).toBe(0);

        const betweenFetch = vendorFetch(cask7, bytes7, {manifest: releaseManifest('19.39161.8', {commit: COMMIT_6})});
        expect(await checkClaudeDesktopUpdate({root: store, fetchImpl: betweenFetch})).toMatchObject({
            updateAvailable         : false,
            downloadAvailable       : false,
            announcedUpdateAvailable: false,
            currentVersion          : '19.39161.9',
            candidate               : {version: '19.39161.7'},
            announcedCandidate      : {version: '19.39161.8'}
        });
        expect(await acquireClaudeDesktopUpdate({root: store, fetchImpl: betweenFetch})).toMatchObject({status: 'up-to-date', generation: null});
        expect(betweenFetch.downloads).toBe(0)
    });

    test('preserves digest-backed cask admission through manifest trouble, intermediate builds, rejection priority, and catch-up', async () => {
        const
            store  = path.join(root, 'generations'),
            bytes6 = Buffer.from('claude-19.39161.6-zip'),
            bytes7 = Buffer.from('claude-19.39161.7-zip'),
            cask6  = caskRecord(bytes6, {version: `19.39161.6,${COMMIT_6}`, url: zipUrl('19.39161.6', COMMIT_6)}),
            cask7  = caskRecord(bytes7, {version: `19.39161.7,${COMMIT_7}`, url: zipUrl('19.39161.7', COMMIT_7)}),
            man7   = releaseManifest('19.39161.7', {commit: COMMIT_7});

        const seed4 = await claudeAdmission({root: store, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed4'), '19.39161.4')});
        expect(seed4.admitted).toBe(true);

        // 1. Intermediate eligible cask (.6) while manifest announces .7 — if .6 fails admission (wrong bundle version), rejection stays primary
        const rejectFetch = vendorFetch(cask6, bytes6, {manifest: man7});
        const rejected    = await acquireClaudeDesktopUpdate({
            root                 : store,
            fetchImpl            : rejectFetch,
            extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, '19.39161.5'),
            materializeGeneration: claudeAdmission
        });
        expect(rejected).toMatchObject({status: 'rejected', reason: 'bundle-version-mismatch', check: {candidate: {version: '19.39161.6'}, announcedCandidate: {version: '19.39161.7'}}});
        expect(selectHarnessGeneration({root: store, family: 'claude-desktop'}).shortVersion).toBe('19.39161.4');

        const alreadyRejected = await acquireClaudeDesktopUpdate({
            root                 : store,
            fetchImpl            : rejectFetch,
            extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, '19.39161.5'),
            materializeGeneration: claudeAdmission
        });
        expect(alreadyRejected).toMatchObject({status: 'already-rejected', check: {candidate: {version: '19.39161.6'}}});
        expect(rejectFetch.downloads).toBe(1);

        // 2. Intermediate eligible cask (.6) succeeds in a separate store while manifest announces .7 → admits .6 first, next poll announces .7
        const storeMid = path.join(root, 'generations-mid');
        await claudeAdmission({root: storeMid, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed4-mid'), '19.39161.4')});
        const midFetch = vendorFetch(cask6, bytes6, {manifest: man7});
        const midAdmit = await acquireClaudeDesktopUpdate({
            root                 : storeMid,
            fetchImpl            : midFetch,
            extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, '19.39161.6'),
            materializeGeneration: claudeAdmission
        });
        expect(midAdmit).toMatchObject({status: 'admitted', generation: {admitted: true}});
        expect(selectHarnessGeneration({root: storeMid, family: 'claude-desktop'}).shortVersion).toBe('19.39161.6');

        const midNext = await acquireClaudeDesktopUpdate({root: storeMid, fetchImpl: midFetch});
        expect(midNext).toMatchObject({status: 'update-available', generation: null, check: {announcedCandidate: {version: '19.39161.7'}}});
        expect(midFetch.downloads).toBe(1);

        // 3. Subsequent catch-up: cask moves to .7 even while manifest times out — digest-backed admission still proceeds
        const catchupFetch = vendorFetch(cask7, bytes7, {manifest: silentFetch});
        const admitted7    = await acquireClaudeDesktopUpdate({
            root                 : store,
            fetchImpl            : catchupFetch,
            fetchTimeoutMs       : 25,
            extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, '19.39161.7'),
            materializeGeneration: claudeAdmission
        });
        expect(admitted7).toMatchObject({status: 'admitted', generation: {admitted: true}, check: {manifestError: {code: 'manifest-fetch-timeout'}}});
        expect(selectHarnessGeneration({root: store, family: 'claude-desktop'}).shortVersion).toBe('19.39161.7');
        expect(catchupFetch.downloads).toBe(1);

        // Once manifest recovers and matches .7, store is cleanly up-to-date
        const steadyFetch = vendorFetch(cask7, bytes7, {manifest: man7});
        expect(await acquireClaudeDesktopUpdate({root: store, fetchImpl: steadyFetch})).toMatchObject({status: 'up-to-date', generation: null});
        expect(steadyFetch.downloads).toBe(0)
    });

    test('existing signing, Gatekeeper, and runtime probe gates still reject an untrusted .7 catch-up while keeping .4 selected', async () => {
        const
            store  = path.join(root, 'generations'),
            bytes7 = Buffer.from('claude-19.39161.7-zip'),
            cask7  = caskRecord(bytes7, {version: `19.39161.7,${COMMIT_7}`, url: zipUrl('19.39161.7', COMMIT_7)}),
            man7   = releaseManifest('19.39161.7', {commit: COMMIT_7});

        const seed4 = await claudeAdmission({root: store, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, 'seed4'), '19.39161.4')});
        expect(seed4.admitted).toBe(true);

        const gateCases = [
            ['team-identity-mismatch', {inspectSignature: () => ({verified: true, teamId: 'WRONGTEAM', cdhash: 'b'.repeat(64)})}],
            ['gatekeeper-rejected',    {assessGatekeeper: () => false}],
            ['probe-refused:updater-disable-predicate-missing', {probe: async () => ({available: false, reason: 'updater-disable-predicate-missing'})}]
        ];

        for (const [expectedReason, seamOverride] of gateCases) {
            const subStore = path.join(root, `gate-${expectedReason.replace(/[^a-z0-9]/gi, '_')}`);
            await claudeAdmission({root: subStore, family: 'claude-desktop', sourceBundle: makeClaudeBundle(path.join(root, `seed-${expectedReason.replace(/[^a-z0-9]/gi, '_')}`), '19.39161.4')});

            const result = await acquireClaudeDesktopUpdate({
                root                 : subStore,
                fetchImpl            : vendorFetch(cask7, bytes7, {manifest: man7}),
                extractArchive       : (_archivePath, destinationDir) => makeClaudeBundle(destinationDir, '19.39161.7'),
                materializeGeneration: options => materializeHarnessGeneration({
                    ...options,
                    seams: {
                        copyBundle      : (src, target) => fs.cpSync(src, target, {recursive: true}),
                        readBundleInfo  : bundle => ({bundleId: 'com.anthropic.claudefordesktop', shortVersion: bundleVersion(bundle), buildVersion: bundleVersion(bundle), executable: 'Claude'}),
                        inspectSignature: bundle => ({verified: true, teamId: 'Q6L2SF6YDW', cdhash: createHash('sha256').update(bundleVersion(bundle)).digest('hex')}),
                        assessGatekeeper: () => true,
                        probe           : async () => ({available: true, reason: null}),
                        ...seamOverride
                    }
                })
            });

            expect(result, expectedReason).toMatchObject({status: 'rejected', reason: expectedReason});
            expect(selectHarnessGeneration({root: subStore, family: 'claude-desktop'}).shortVersion, expectedReason).toBe('19.39161.4')
        }
    });
});
