import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {name: 'AcpInstallServiceTest', isMounted: () => true, vnodeInitialising: false}
});

import {test, expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import crypto         from 'node:crypto';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import process        from 'node:process';
import zlib           from 'node:zlib';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import AiConfig       from '../../../../../../../ai/config.template.mjs';
import InstallService from '../../../../../../../ai/services/fleet/acp/InstallService.mjs';
import {
    normalizeNpxPackageSpec,
    normalizeUvxPackageSpec
}                              from '../../../../../../../ai/services/fleet/acp/installArchive.mjs';

/**
 * @summary Builds a minimal POSIX ustar `.tar.gz` buffer in memory for deterministic AC-1 archive tests.
 * @param {Array<{content?: Buffer|String, linkname?: String, mode?: Number, name: String, type?: 'directory'|'file'|'hardlink'|'symlink'}>} entries
 * @returns {Buffer}
 */
function buildTarGz(entries) {
    const blocks = [];

    for (const entry of entries) {
        const
            type     = entry.type ?? 'file',
            content  = type === 'file' ? Buffer.from(entry.content ?? '') : Buffer.alloc(0),
            header   = Buffer.alloc(512, 0),
            typeByte = type === 'directory' ? 0x35 : (type === 'symlink' ? 0x32 : (type === 'hardlink' ? 0x31 : 0x30)),
            mode     = entry.mode ?? (type === 'directory' ? 0o755 : 0o755);

        header.write(entry.name, 0, Math.min(entry.name.length, 100), 'utf8');
        header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
        header.write('0000000\0', 108, 8, 'ascii');
        header.write('0000000\0', 116, 8, 'ascii');
        header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
        header.write('00000000000\0', 136, 12, 'ascii');
        header.fill(0x20, 148, 156);
        header[156] = typeByte;

        if (entry.linkname) {
            header.write(entry.linkname, 157, Math.min(entry.linkname.length, 100), 'utf8')
        }

        header.write('ustar\0', 257, 6, 'ascii');
        header.write('00', 263, 2, 'ascii');

        let sum = 0;

        for (let i = 0; i < 512; i++) sum += header[i];
        header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');

        blocks.push(header);

        if (content.length > 0) {
            blocks.push(content);
            const rem = content.length % 512;

            if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0))
        }
    }

    blocks.push(Buffer.alloc(1024, 0));

    return zlib.gzipSync(Buffer.concat(blocks))
}

/**
 * @summary Builds a minimal `.zip` buffer in memory (Deflate or Store) with optional Unix symlink bits.
 * @param {Array<{content?: Buffer|String, corruptCrc?: Boolean, mode?: Number, name: String, symlink?: Boolean}>} entries
 * @returns {Buffer}
 */
function buildZip(entries) {
    const
        localParts   = [],
        centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const
            nameBuf    = Buffer.from(entry.name, 'utf8'),
            data       = Buffer.from(entry.content ?? ''),
            compressed = zlib.deflateRawSync(data),
            crc        = entry.corruptCrc ? ((zlib.crc32(data) ^ 0xffffffff) >>> 0) : zlib.crc32(data),
            unixMode   = entry.symlink ? (0o120777) : (0o100000 | (entry.mode ?? 0o755)),
            localHdr   = Buffer.alloc(30);

        localHdr.writeUInt32LE(0x04034b50, 0);
        localHdr.writeUInt16LE(20, 4);
        localHdr.writeUInt16LE(0, 6);
        localHdr.writeUInt16LE(8, 8);
        localHdr.writeUInt32LE(crc, 14);
        localHdr.writeUInt32LE(compressed.length, 18);
        localHdr.writeUInt32LE(data.length, 22);
        localHdr.writeUInt16LE(nameBuf.length, 26);
        localHdr.writeUInt16LE(0, 28);

        localParts.push(localHdr, nameBuf, compressed);

        const centralHdr = Buffer.alloc(46);

        centralHdr.writeUInt32LE(0x02014b50, 0);
        centralHdr.writeUInt16LE((3 << 8) | 20, 4);
        centralHdr.writeUInt16LE(20, 6);
        centralHdr.writeUInt16LE(0, 8);
        centralHdr.writeUInt16LE(8, 10);
        centralHdr.writeUInt32LE(crc, 16);
        centralHdr.writeUInt32LE(compressed.length, 20);
        centralHdr.writeUInt32LE(data.length, 24);
        centralHdr.writeUInt16LE(nameBuf.length, 28);
        centralHdr.writeUInt16LE(0, 30);
        centralHdr.writeUInt16LE(0, 32);
        centralHdr.writeUInt32LE((unixMode << 16) >>> 0, 38);
        centralHdr.writeUInt32LE(offset, 42);

        centralParts.push(centralHdr, nameBuf);
        offset += localHdr.length + nameBuf.length + compressed.length
    }

    const
        centralBuf = Buffer.concat(centralParts),
        eocd       = Buffer.alloc(22);

    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...localParts, centralBuf, eocd])
}

/**
 * @summary Computes lowercase SHA-256 hex digest of a buffer.
 * @param {Buffer} buf
 * @returns {String}
 */
function sha256Of(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex')
}

/**
 * @summary Builds a Node executable script payload printing a deterministic version string.
 * @param {String} label
 * @returns {String}
 */
function makeAgentScript(label) {
    return `#!${process.execPath}\nconsole.log(${JSON.stringify(label)});\n`
}

/**
 * @summary Builds a mock binary `fetch` response supporting `HEAD` and chunked `GET` streaming.
 * @param {Map<String, Buffer>} fixtures
 * @param {Object}              [options={}]
 * @returns {{calls: Array<{method: String, url: String}>, fetchImpl: Function}}
 */
function createFixtureFetch(fixtures, {chunkSize = 64, delayMs = 0} = {}) {
    const calls = [];

    const fetchImpl = async (url, {method = 'GET', signal} = {}) => {
        calls.push({method, url});

        if (signal?.aborted) {
            throw signal.reason ?? new Error('aborted')
        }

        const buf = fixtures.get(url);

        if (!buf) {
            return {headers: new Headers(), ok: false, status: 404}
        }

        const headers = new Headers({'content-length': String(buf.length)});

        if (method === 'HEAD') {
            return {headers, ok: true, status: 200}
        }

        async function* streamChunks() {
            for (let offset = 0; offset < buf.length; offset += chunkSize) {
                if (delayMs > 0) {
                    await new Promise((resolve, reject) => {
                        const timer = setTimeout(resolve, delayMs);

                        signal?.addEventListener('abort', () => {
                            clearTimeout(timer);
                            reject(signal.reason ?? new Error('aborted'))
                        }, {once: true})
                    })
                }

                if (signal?.aborted) {
                    throw signal.reason ?? new Error('aborted')
                }

                yield buf.subarray(offset, Math.min(buf.length, offset + chunkSize))
            }
        }

        return {
            arrayBuffer: async () => buf,
            body       : streamChunks(),
            headers,
            ok         : true,
            status     : 200
        }
    };

    return {calls, fetchImpl}
}

/**
 * @summary Builds a binary registry entry targeting the current host platform/arch.
 * @param {Object} options
 * @returns {Object}
 */
function makeBinaryEntry({archive, args = [], cmd = './demo-agent', id = 'demo-agent', license = 'Apache-2.0', sha256, version = '1.0.0'}) {
    const
        platKey = `${process.platform === 'darwin' ? 'darwin' : (process.platform === 'win32' ? 'windows' : 'linux')}-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`,
        spec    = {archive, args, cmd, ...(sha256 !== undefined ? {sha256} : {})};

    return {
        distribution: {binary: {[platKey]: spec}},
        id,
        license,
        licenseUrl  : 'https://example.invalid/LICENSE',
        name        : 'Demo Agent',
        version
    }
}

test.describe('Neo.ai.services.fleet.acp.InstallService (#2846)', () => {
    let tempRoot;

    test.beforeEach(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-acp-install-'));
        InstallService.resetForTests();
        InstallService.installRoot = tempRoot;
        InstallService.now         = () => Date.parse('2026-12-28T12:00:00.000Z')
    });

    test.afterEach(() => {
        InstallService.resetForTests();
        fs.rmSync(tempRoot, {force: true, recursive: true})
    });

    test('AiConfig isolates fleet.acp.installRoot under unit fleet root instead of host ~/.neo-ai', () => {
        expect(AiConfig.fleet.acp.installRoot).toBe(path.join(AiConfig.fleet.dataDir, 'acp-agents'));
        expect(AiConfig.fleet.acp.installRoot).not.toBe(path.resolve(os.homedir(), '.neo-ai', 'acp-agents'));
        expect(AiConfig.fleet.acp.downloadTimeoutMs).toBeGreaterThan(0)
    });

    test('AC-1 & AC-3: inspect reports source, size, licence, and checksum before download; binary verifies right, wrong, and missing checksums', async () => {
        const
            archiveUrl         = 'https://fixtures.invalid/demo-agent-1.0.0.tar.gz',
            tarGz              = buildTarGz([{content: makeAgentScript('demo-v1'), mode: 0o755, name: 'demo-agent'}]),
            validSha           = sha256Of(tarGz),
            wrongSha           = '0'.repeat(64),
            fixtures           = new Map([[archiveUrl, tarGz]]),
            {calls, fetchImpl} = createFixtureFetch(fixtures);

        InstallService.fetchImpl = fetchImpl;

        // AC-3: inspect probes HEAD only, never downloads archive bytes
        const entryWithSha = makeBinaryEntry({archive: archiveUrl, sha256: validSha, version: '1.0.0'});
        const preview      = await InstallService.inspect({entry: entryWithSha, id: 'demo-agent'});

        expect(preview).toMatchObject({
            alreadyInstalled       : false,
            hasChecksum            : true,
            id                     : 'demo-agent',
            license                : 'Apache-2.0',
            licenseUrl             : 'https://example.invalid/LICENSE',
            method                 : 'binary',
            requiresChecksumConsent: false,
            sha256                 : validSha,
            sizeBytes              : tarGz.length,
            sizeKnown              : true,
            source                 : archiveUrl,
            version                : '1.0.0'
        });
        expect(calls).toEqual([{method: 'HEAD', url: archiveUrl}]);

        // AC-1: wrong checksum fails at verify-checksum and leaves nothing behind
        const entryWrongSha = makeBinaryEntry({archive: archiveUrl, sha256: wrongSha, version: '1.0.0'});

        await expect(InstallService.install({entry: entryWrongSha, id: 'demo-agent'})).rejects.toMatchObject({
            code: 'checksum-mismatch',
            step: 'verify-checksum'
        });
        expect(fs.readdirSync(tempRoot)).toEqual(['demo-agent']);
        expect(fs.readdirSync(path.join(tempRoot, 'demo-agent'))).toEqual([]);

        // AC-1 & Requirement 3: missing checksum refuses until agreed, then records computed hash
        const entryNoSha   = makeBinaryEntry({archive: archiveUrl, version: '1.0.1'});
        const noShaPreview = await InstallService.inspect({entry: entryNoSha, id: 'demo-agent'});

        expect(noShaPreview.hasChecksum).toBe(false);
        expect(noShaPreview.requiresChecksumConsent).toBe(true);

        await expect(InstallService.install({entry: entryNoSha, id: 'demo-agent'})).rejects.toMatchObject({
            code: 'checksum-consent-required',
            step: 'verify-checksum'
        });

        const agreed = await InstallService.install({
            allowUnverifiedChecksum: true,
            entry                  : entryNoSha,
            id                     : 'demo-agent'
        });

        expect(agreed.checksumProvided).toBe(false);
        expect(agreed.checksumAgreed).toBe(true);
        expect(agreed.sha256).toBe(validSha);

        // AC-1: right checksum succeeds, emits progress events, and runs executable
        const progressPhases = [];
        const onProgress     = payload => progressPhases.push(payload.phase);

        InstallService.on('progress', onProgress);

        const installed = await InstallService.install({entry: entryWithSha, id: 'demo-agent'});

        InstallService.un('progress', onProgress);

        expect(installed.alreadyInstalled).toBe(false);
        expect(installed.checksumProvided).toBe(true);
        expect(installed.sha256).toBe(validSha);
        expect(progressPhases).toContain('download');
        expect(progressPhases).toContain('verify-checksum');
        expect(progressPhases).toContain('unpack');
        expect(progressPhases).toContain('done');
        expect(execFileSync(installed.launch.command, {encoding: 'utf8'}).trim()).toBe('demo-v1')
    });

    test('AC-1: rejects path traversal (../), escaping symlinks, broken archives, and escaping zip entries cleanly', async () => {
        const
            traversalTar = buildTarGz([
                {content: 'evil', name: '../escape.txt'},
                {content: makeAgentScript('ok'), name: 'demo-agent'}
            ]),
            symlinkTar   = buildTarGz([
                {content: makeAgentScript('ok'), name: 'demo-agent'},
                {linkname: '../../etc/passwd', name: 'leak', type: 'symlink'}
            ]),
            brokenTarGz  = Buffer.from('not-a-valid-gzip-stream', 'utf8'),
            corruptZip   = buildZip([{content: makeAgentScript('bad'), corruptCrc: true, name: 'demo-agent'}]),
            symlinkZip   = buildZip([
                {content: makeAgentScript('ok'), name: 'demo-agent'},
                {content: '../../../outside', name: 'escape-link', symlink: true}
            ]),
            validZip     = buildZip([{content: makeAgentScript('zip-ok'), name: 'bin/demo-agent'}]),
            fixtures     = new Map([
                ['https://fixtures.invalid/traversal.tar.gz', traversalTar],
                ['https://fixtures.invalid/symlink.tar.gz', symlinkTar],
                ['https://fixtures.invalid/broken.tar.gz', brokenTarGz],
                ['https://fixtures.invalid/corrupt.zip', corruptZip],
                ['https://fixtures.invalid/symlink.zip', symlinkZip],
                ['https://fixtures.invalid/valid.zip', validZip]
            ]);

        InstallService.fetchImpl = createFixtureFetch(fixtures).fetchImpl;

        await expect(InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/traversal.tar.gz', sha256: sha256Of(traversalTar), version: '1.0.0'}),
            id   : 'demo-agent'
        })).rejects.toMatchObject({code: 'path-traversal', step: 'unpack'});

        await expect(InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/symlink.tar.gz', sha256: sha256Of(symlinkTar), version: '1.0.0'}),
            id   : 'demo-agent'
        })).rejects.toMatchObject({code: 'symlink-escape', step: 'unpack'});

        await expect(InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/broken.tar.gz', sha256: sha256Of(brokenTarGz), version: '1.0.0'}),
            id   : 'demo-agent'
        })).rejects.toMatchObject({code: 'broken-archive', step: 'unpack'});

        await expect(InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/corrupt.zip', sha256: sha256Of(corruptZip), version: '1.0.0'}),
            id   : 'demo-agent'
        })).rejects.toMatchObject({code: 'broken-archive', step: 'unpack'});

        await expect(InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/symlink.zip', sha256: sha256Of(symlinkZip), version: '1.0.0'}),
            id   : 'demo-agent'
        })).rejects.toMatchObject({code: 'symlink-escape', step: 'unpack'});

        // Command escaping install directory is refused too
        await expect(InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/valid.zip', cmd: '../outside', sha256: sha256Of(validZip), version: '1.0.0'}),
            id   : 'demo-agent'
        })).rejects.toMatchObject({code: 'path-traversal'});

        // No failed attempt leaves files or stage directories behind
        expect(fs.readdirSync(path.join(tempRoot, 'demo-agent'))).toEqual([]);

        // Valid zip installs and runs cleanly
        const okZip = await InstallService.install({
            entry: makeBinaryEntry({archive: 'https://fixtures.invalid/valid.zip', cmd: './bin/demo-agent', sha256: sha256Of(validZip), version: '1.0.0'}),
            id   : 'demo-agent'
        });

        expect(execFileSync(okZip.launch.command, {encoding: 'utf8'}).trim()).toBe('zip-ok')
    });

    test('AC-2 & AC-6: two versions run side by side, start offline without network, pin against uninstall, and prune once unused', async () => {
        const
            tar1     = buildTarGz([{content: makeAgentScript('agent-v1.0.0'), name: 'demo-agent'}]),
            tar2     = buildTarGz([{content: makeAgentScript('agent-v2.0.0'), name: 'demo-agent'}]),
            url1     = 'https://fixtures.invalid/demo-1.0.0.tar.gz',
            url2     = 'https://fixtures.invalid/demo-2.0.0.tar.gz',
            fixtures = new Map([[url1, tar1], [url2, tar2]]);

        InstallService.fetchImpl = createFixtureFetch(fixtures).fetchImpl;

        const v1 = await InstallService.install({
            entry: makeBinaryEntry({archive: url1, sha256: sha256Of(tar1), version: '1.0.0'}),
            id   : 'demo-agent'
        });
        const v2 = await InstallService.install({
            entry: makeBinaryEntry({archive: url2, sha256: sha256Of(tar2), version: '2.0.0'}),
            id   : 'demo-agent'
        });

        // Two distinct folders, both runnable side by side
        expect(v1.installDir).not.toBe(v2.installDir);
        expect(execFileSync(v1.launch.command, {encoding: 'utf8'}).trim()).toBe('agent-v1.0.0');
        expect(execFileSync(v2.launch.command, {encoding: 'utf8'}).trim()).toBe('agent-v2.0.0');

        // AC-6: offline machine starts both installed versions without touching network
        InstallService.fetchImpl = async () => {
            throw new Error('offline: network unavailable')
        };

        const offlineV1 = await InstallService.resolveInstalled({id: 'demo-agent', version: '1.0.0'});
        const offlineV2 = await InstallService.resolveInstalled({id: 'demo-agent', version: '2.0.0'});

        expect(offlineV1).not.toBeNull();
        expect(offlineV2).not.toBeNull();
        expect(execFileSync(offlineV1.command, {encoding: 'utf8'}).trim()).toBe('agent-v1.0.0');
        expect(execFileSync(offlineV2.command, {encoding: 'utf8'}).trim()).toBe('agent-v2.0.0');

        // Update offer & pinning guard
        InstallService.pinSeat('seat-alpha', {id: 'demo-agent', version: '1.0.0'});

        const offer = await InstallService.getUpdateOffer({
            entry        : makeBinaryEntry({archive: url2, sha256: sha256Of(tar2), version: '2.0.0'}),
            id           : 'demo-agent',
            pinnedVersion: '1.0.0'
        });

        expect(offer.updateAvailable).toBe(true);
        expect(offer.latestVersion).toBe('2.0.0');

        await expect(InstallService.uninstall({id: 'demo-agent', version: '1.0.0'})).rejects.toMatchObject({
            code: 'version-in-use',
            step: 'uninstall'
        });

        // Once seat switches to 2.0.0, 1.0.0 is pruned cleanly while 2.0.0 stays intact
        InstallService.pinSeat('seat-alpha', {id: 'demo-agent', version: '2.0.0'});

        const pruned = await InstallService.pruneUnused({id: 'demo-agent'});

        expect(pruned.removed).toEqual(['1.0.0']);
        expect(pruned.kept).toEqual(['2.0.0']);
        expect(await InstallService.resolveInstalled({id: 'demo-agent', version: '1.0.0'})).toBeNull();
        expect(await InstallService.resolveInstalled({id: 'demo-agent', version: '2.0.0'})).not.toBeNull()
    });

    test('AC-4: npx installs with --ignore-scripts first and refuses lifecycle scripts until agreed; uvx installs in isolated .venv', async () => {
        const
            executedCommands = [],
            scriptMarker     = path.join(tempRoot, 'postinstall-ran.txt');

        InstallService.runCommandImpl = async (cmd, args, {cwd}) => {
            executedCommands.push({args, cmd});

            if (cmd === 'npm' || cmd === 'npm.cmd') {
                if (args[0] === 'install') {
                    expect(args).toContain('--ignore-scripts');

                    const pkgSpec     = args[args.length - 1];
                    const isScriptPkg = pkgSpec.startsWith('scripted-agent@');
                    const pkgName     = isScriptPkg ? 'scripted-agent' : 'clean-agent';
                    const pkgDir      = path.join(cwd, 'node_modules', pkgName);
                    const binDir      = path.join(cwd, 'node_modules', '.bin');

                    fs.mkdirSync(pkgDir, {recursive: true});
                    fs.mkdirSync(binDir, {recursive: true});

                    const pkgJson = {
                        bin    : {[pkgName]: './cli.js'},
                        name   : pkgName,
                        version: '1.2.3',
                        ...(isScriptPkg ? {scripts: {postinstall: 'node setup.js'}} : {})
                    };

                    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(pkgJson));
                    fs.writeFileSync(path.join(pkgDir, 'cli.js'), makeAgentScript(`${pkgName}-ok`), {mode: 0o755});
                    fs.symlinkSync(`../${pkgName}/cli.js`, path.join(binDir, pkgName));

                    return {code: 0, stderr: '', stdout: ''}
                }

                if (args[0] === 'rebuild') {
                    fs.writeFileSync(scriptMarker, 'ran-after-agreement');
                    return {code: 0, stderr: '', stdout: ''}
                }
            }

            if (cmd === 'uv') {
                if (args[0] === 'venv') {
                    fs.mkdirSync(path.join(args[1], process.platform === 'win32' ? 'Scripts' : 'bin'), {recursive: true});
                    return {code: 0, stderr: '', stdout: ''}
                }

                if (args[0] === 'pip' && args[1] === 'install') {
                    const binDir  = path.join(cwd, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
                    const binName = process.platform === 'win32' ? 'minion-code.exe' : 'minion-code';

                    fs.writeFileSync(path.join(binDir, binName), makeAgentScript('uvx-minion-ok'), {mode: 0o755});
                    return {code: 0, stderr: '', stdout: ''}
                }
            }

            throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
        };

        // 1. Clean npx package without lifecycle scripts succeeds with --ignore-scripts
        const cleanEntry = {
            distribution: {npx: {args: ['--acp'], package: 'clean-agent@1.2.3'}},
            id          : 'clean-agent',
            license     : 'MIT',
            name        : 'Clean Agent',
            version     : '1.2.3'
        };

        const cleanRes = await InstallService.install({entry: cleanEntry, id: 'clean-agent'});

        expect(cleanRes.method).toBe('npx');
        expect(cleanRes.scriptsAllowed).toBe(false);
        expect(execFileSync(cleanRes.launch.command, {encoding: 'utf8'}).trim()).toBe('clean-agent-ok');

        // 2. Package declaring postinstall script MUST NOT run script before agreement
        const scriptedEntry = {
            distribution: {npx: {args: ['--acp'], package: 'scripted-agent@1.2.3'}},
            id          : 'scripted-agent',
            license     : 'MIT',
            name        : 'Scripted Agent',
            version     : '1.2.3'
        };

        await expect(InstallService.install({entry: scriptedEntry, id: 'scripted-agent'})).rejects.toMatchObject({
            code          : 'scripts-consent-required',
            skippedScripts: [{package: 'scripted-agent', scripts: {postinstall: 'node setup.js'}}],
            step          : 'npm-scripts'
        });
        expect(fs.existsSync(scriptMarker)).toBe(false);
        expect(fs.readdirSync(path.join(tempRoot, 'scripted-agent'))).toEqual([]);

        // 3. Explicit user agreement runs rebuild and commits cleanly
        const agreedRes = await InstallService.install({
            allowScripts: true,
            entry       : scriptedEntry,
            id          : 'scripted-agent'
        });

        expect(agreedRes.scriptsAllowed).toBe(true);
        expect(fs.existsSync(scriptMarker)).toBe(true);
        expect(execFileSync(agreedRes.launch.command, {encoding: 'utf8'}).trim()).toBe('scripted-agent-ok');

        // 4. uvx installs exact pinned spec into isolated .venv
        const uvxEntry = {
            distribution: {uvx: {args: ['acp'], package: 'minion-code@0.1.44'}},
            id          : 'minion-code',
            license     : 'Apache-2.0',
            name        : 'Minion Code',
            version     : '0.1.44'
        };

        const uvxRes = await InstallService.install({entry: uvxEntry, id: 'minion-code'});

        expect(uvxRes.method).toBe('uvx');
        expect(uvxRes.receipt.packageSpec).toBe('minion-code==0.1.44');
        expect(execFileSync(uvxRes.launch.command, {encoding: 'utf8'}).trim()).toBe('uvx-minion-ok');

        // Reject unpinned npx/uvx specs (never @latest)
        expect(() => normalizeNpxPackageSpec('demo@latest')).toThrow(/exact version/i);
        expect(() => normalizeUvxPackageSpec('demo')).toThrow(/exact version/i)
    });

    test('interrupted download via AbortSignal cleans up staging directory and leaves nothing behind', async () => {
        const
            archiveUrl = 'https://fixtures.invalid/slow.tar.gz',
            tarGz      = buildTarGz([{content: 'x'.repeat(2048), name: 'demo-agent'}]),
            fixtures   = new Map([[archiveUrl, tarGz]]),
            controller = new AbortController();

        InstallService.fetchImpl = createFixtureFetch(fixtures, {chunkSize: 16, delayMs: 25}).fetchImpl;

        setTimeout(() => controller.abort(new Error('user cancelled')), 40);

        await expect(InstallService.install({
            entry : makeBinaryEntry({archive: archiveUrl, sha256: sha256Of(tarGz), version: '1.0.0'}),
            id    : 'demo-agent',
            signal: controller.signal
        })).rejects.toMatchObject({code: 'aborted', step: 'download'});

        expect(fs.readdirSync(path.join(tempRoot, 'demo-agent'))).toEqual([])
    });

    test('binds requested version to the distribution across binary, npx, and uvx while keeping installed offline pins usable', async () => {
        const
            tar1     = buildTarGz([{content: makeAgentScript('agent-v1.0.0'), name: 'demo-agent'}]),
            tar2     = buildTarGz([{content: makeAgentScript('agent-v2.0.0'), name: 'demo-agent'}]),
            url1     = 'https://fixtures.invalid/demo-1.0.0.tar.gz',
            url2     = 'https://fixtures.invalid/demo-2.0.0.tar.gz',
            fixtures = new Map([[url1, tar1], [url2, tar2]]);

        InstallService.fetchImpl = createFixtureFetch(fixtures).fetchImpl;

        // Install 1.0.0 while 1.0.0 is available
        const installedV1 = await InstallService.install({
            entry: makeBinaryEntry({archive: url1, sha256: sha256Of(tar1), version: '1.0.0'}),
            id   : 'demo-agent'
        });

        expect(installedV1.version).toBe('1.0.0');

        // Registry now advances so it ONLY serves 2.0.0 entries across binary, npx, and uvx
        const registryEntries = new Map([
            ['demo-agent', makeBinaryEntry({archive: url2, id: 'demo-agent', sha256: sha256Of(tar2), version: '2.0.0'})],
            ['uninstalled-bin', makeBinaryEntry({archive: url2, id: 'uninstalled-bin', sha256: sha256Of(tar2), version: '2.0.0'})],
            ['npx-demo', {
                distribution: {npx: {args: ['--acp'], package: 'npx-demo@2.0.0'}},
                id          : 'npx-demo',
                license     : 'MIT',
                name        : 'NPX Demo',
                version     : '2.0.0'
            }],
            ['uvx-demo', {
                distribution: {uvx: {args: ['acp'], package: 'uvx-demo==2.0.0'}},
                id          : 'uvx-demo',
                license     : 'Apache-2.0',
                name        : 'UVX Demo',
                version     : '2.0.0'
            }],
            ['uvx-at-demo', {
                distribution: {uvx: {args: ['acp'], package: 'uvx-at-demo@2.0.0'}},
                id          : 'uvx-at-demo',
                license     : 'Apache-2.0',
                name        : 'UVX At Demo',
                version     : '2.0.0'
            }]
        ]);

        InstallService.registryService = {
            getAgent: agentId => registryEntries.get(agentId) ?? null
        };
        InstallService.fetchImpl = async () => {
            throw new Error('offline: network unavailable')
        };

        // Existing offline pin 1.0.0 remains inspectable and launchable after registry moves to 2.0.0
        const pinnedPreview = await InstallService.inspect({id: 'demo-agent', probeSize: false, version: '1.0.0'});

        expect(pinnedPreview).toMatchObject({
            alreadyInstalled: true,
            id              : 'demo-agent',
            method          : 'binary',
            sha256          : sha256Of(tar1),
            source          : url1,
            version         : '1.0.0'
        });

        const pinnedReuse = await InstallService.install({id: 'demo-agent', version: '1.0.0'});

        expect(pinnedReuse.alreadyInstalled).toBe(true);
        expect(pinnedReuse.version).toBe('1.0.0');
        expect(pinnedReuse.receipt.source).toBe(url1);
        expect(execFileSync(pinnedReuse.launch.command, {encoding: 'utf8'}).trim()).toBe('agent-v1.0.0');

        // Requesting unavailable 1.0.0 when registry offers only 2.0.0 fails before installing across all 3 methods
        for (const [agentId, expectedMethod] of [
            ['uninstalled-bin', 'binary'],
            ['npx-demo', 'npx'],
            ['uvx-demo', 'uvx'],
            ['uvx-at-demo', 'uvx']
        ]) {
            await expect(InstallService.inspect({id: agentId, probeSize: false, version: '1.0.0'})).rejects.toMatchObject({
                availableVersion: '2.0.0',
                code            : 'version-unavailable',
                id              : agentId,
                method          : expectedMethod,
                requestedVersion: '1.0.0',
                step            : 'resolve-entry'
            });

            await expect(InstallService.install({id: agentId, version: '1.0.0'})).rejects.toMatchObject({
                availableVersion: '2.0.0',
                code            : 'version-unavailable',
                id              : agentId,
                method          : expectedMethod,
                requestedVersion: '1.0.0',
                step            : 'resolve-entry'
            });

            expect(fs.existsSync(path.join(tempRoot, agentId))).toBe(false)
        }

        // Matching 2.0.0 preview agrees between version and artifact source across all methods
        const binPreview = await InstallService.inspect({id: 'uninstalled-bin', probeSize: false, version: '2.0.0'});
        const npxPreview = await InstallService.inspect({id: 'npx-demo', probeSize: false, version: '2.0.0'});
        const uvxPreview = await InstallService.inspect({id: 'uvx-demo', probeSize: false, version: '2.0.0'});

        expect(binPreview).toMatchObject({source: url2, version: '2.0.0'});
        expect(npxPreview).toMatchObject({source: 'npm:npx-demo@2.0.0', version: '2.0.0'});
        expect(uvxPreview).toMatchObject({source: 'pypi:uvx-demo==2.0.0', version: '2.0.0'})
    });

    test('preserves a real Python .venv console entry point through staging promotion and subsequent offline lookup', async () => {
        const pythonCandidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
        let   hostPython       = null;

        for (const candidate of pythonCandidates) {
            try {
                execFileSync(candidate, ['--version'], {stdio: 'ignore'});
                hostPython = candidate;
                break
            } catch {
                // Try next Python executable
            }
        }

        expect(hostPython).not.toBeNull();

        const runPromotionCase = async rootDir => {
            InstallService.installRoot = rootDir;

            let capturedStageDir = null;

            InstallService.runCommandImpl = async (cmd, args, {cwd}) => {
                expect(cmd).toBe('uv');

                if (args[0] === 'venv') {
                    capturedStageDir = cwd;
                    execFileSync(hostPython, ['-m', 'venv', '--without-pip', args[1]], {stdio: 'pipe'});
                    return {code: 0, stderr: '', stdout: ''}
                }

                if (args[0] === 'pip' && args[1] === 'install') {
                    const
                        binDirName = process.platform === 'win32' ? 'Scripts' : 'bin',
                        binDir     = path.join(cwd, '.venv', binDirName),
                        venvPython = path.join(binDir, process.platform === 'win32' ? 'python.exe' : 'python3'),
                        scriptPath = path.join(binDir, 'py-acp-demo'),
                        scriptBody = [
                            `#!${venvPython}`,
                            'import os, sys',
                            'expected = os.path.realpath(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))',
                            'actual = os.path.realpath(sys.prefix)',
                            'assert actual == expected, f"venv prefix mismatch: {actual} != {expected}"',
                            'print("demo-v2")'
                        ].join('\n') + '\n';

                    fs.writeFileSync(scriptPath, scriptBody, {mode: 0o755});
                    return {code: 0, stderr: '', stdout: ''}
                }

                throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
            };

            const uvxEntry = {
                distribution: {uvx: {args: ['acp'], package: 'py-acp-demo==2.0.0'}},
                id          : 'py-acp-demo',
                license     : 'Apache-2.0',
                name        : 'Python ACP Demo',
                version     : '2.0.0'
            };

            const installed = await InstallService.install({entry: uvxEntry, id: 'py-acp-demo'});

            // Staging directory must have disappeared after atomic promotion
            expect(capturedStageDir).toBeTruthy();
            expect(fs.existsSync(capturedStageDir)).toBe(false);

            // Final promoted console script executes cleanly via the relocated .venv interpreter
            expect(execFileSync(installed.launch.command, {encoding: 'utf8'}).trim()).toBe('demo-v2');

            // Subsequent offline lookup still launches cleanly with network and package runner disabled
            InstallService.fetchImpl = async () => {
                throw new Error('offline: network unavailable')
            };
            InstallService.runCommandImpl = async () => {
                throw new Error('offline: package runner must not run on lookup')
            };

            const offline = await InstallService.resolveInstalled({id: 'py-acp-demo', version: '2.0.0'});

            expect(offline).not.toBeNull();
            expect(offline.installDir).toBe(installed.installDir);
            expect(execFileSync(offline.command, {encoding: 'utf8'}).trim()).toBe('demo-v2')
        };

        // 1. Standard install root
        await runPromotionCase(tempRoot);

        // 2. Deeply nested install root exceeding POSIX 127-byte #! limit (exercises polyglot wrapper)
        const deepRoot = path.join(tempRoot, 'deep-nested-install-root-segment-alpha', 'deep-nested-install-root-segment-beta');

        fs.mkdirSync(deepRoot, {recursive: true});
        await runPromotionCase(deepRoot)
    })
});
