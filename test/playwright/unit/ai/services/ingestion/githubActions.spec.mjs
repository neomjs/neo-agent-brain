import {test, expect}   from '@playwright/test';
import {deflateRawSync} from 'node:zlib';
import {
    createGithubActionsClient,
    DEFAULT_MAX_ARTIFACT_ARCHIVE_BYTES,
    DEFAULT_MAX_ARTIFACT_TEXT_BYTES,
    extractFirstZipText,
    readGithubToken,
    resolveGithubToken
} from '../../../../../../ai/services/ingestion/githubActions.mjs';

/**
 * Builds a minimal valid `.zip` buffer for testing both store (method 0) and deflate (method 8),
 * optionally zeroing Local File Header sizes (bit-3 data descriptor shape used by Actions artifacts).
 * @param {Array<{name: String, content: String, deflate?: Boolean, dataDescriptor?: Boolean}>} entries
 * @returns {Buffer}
 */
function buildTestZip(entries) {
    const locals   = [],
          centrals = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf    = Buffer.from(entry.name, 'utf8'),
              raw        = Buffer.from(entry.content, 'utf8'),
              compressed = entry.deflate ? deflateRawSync(raw) : raw,
              method     = entry.deflate ? 8 : 0,
              flags      = entry.dataDescriptor ? 0x0008 : 0,
              local      = Buffer.alloc(30 + nameBuf.length);

        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(flags, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(entry.dataDescriptor ? 0 : compressed.length, 18);
        local.writeUInt32LE(entry.dataDescriptor ? 0 : raw.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);

        const central = Buffer.alloc(46 + nameBuf.length);

        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(flags, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(compressed.length, 20);
        central.writeUInt32LE(entry.declaredUncompressedSize ?? raw.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);

        locals.push(local, compressed);
        centrals.push(central);
        offset += local.length + compressed.length;
    }

    const cdBuf = Buffer.concat(centrals),
          eocd  = Buffer.alloc(22);

    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);

    return Buffer.concat([...locals, cdBuf, eocd]);
}

function binaryResponse(buf, {headers = null, chunkSize = buf.length || 1, streaming = true, onChunkRead = null, onCancel = null, onArrayBuffer = null} = {}) {
    const headerMap = new Map(Object.entries(headers || {}).map(([key, value]) => [key.toLowerCase(), String(value)])),
          body      = streaming
              ? new ReadableStream({
                  start() {
                      this.offset = 0;
                  },
                  pull(controller) {
                      if (this.offset >= buf.length) {
                          controller.close();
                          return;
                      }
                      const slice = buf.subarray(this.offset, Math.min(this.offset + chunkSize, buf.length));
                      this.offset += slice.length;
                      onChunkRead?.(slice.length);
                      controller.enqueue(slice);
                  },
                  cancel() {
                      onCancel?.();
                  }
              }, {highWaterMark: 0})
              : null;

    return {
        ok         : true,
        status     : 200,
        statusText : 'OK',
        headers    : {get: name => headerMap.get(String(name).toLowerCase()) ?? null},
        body,
        arrayBuffer: async () => {
            onArrayBuffer?.();
            return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
    };
}

// Pure over an injected fetch — no network, no shell.

function jsonResponse(body, {status = 200} = {}) {
    return {ok: status >= 200 && status < 300, status, statusText: status === 200 ? 'OK' : 'Error', json: async () => body, text: async () => JSON.stringify(body)};
}

function textResponse(text) {
    return {ok: true, status: 200, statusText: 'OK', json: async () => { throw new Error('not json') }, text: async () => text};
}

test.describe('githubActions — the bounded Actions REST reads', () => {
    test('the credential comes from the environment only, override first, and the failure names the knobs', () => {
        expect(resolveGithubToken({override: ' tok ', env: {GH_TOKEN: 'env'}})).toBe('tok');
        expect(resolveGithubToken({env: {GH_TOKEN: 'gh', GITHUB_TOKEN: 'github'}})).toBe('gh');
        expect(resolveGithubToken({env: {GITHUB_TOKEN: ' github '}})).toBe('github');
        expect(() => resolveGithubToken({env: {}})).toThrow(/GH_TOKEN or GITHUB_TOKEN/);
        // Typed, so a caller can tell an unconfigured credential from a failing one
        expect(() => resolveGithubToken({env: {}})).toThrow(expect.objectContaining({code: 'github-token-unset'}));
    });

    test('the optional read answers null instead of refusing, in the same precedence', () => {
        expect(readGithubToken({env: {}})).toBeNull();
        expect(readGithubToken({override: '  ', env: {GH_TOKEN: ' '}})).toBeNull();
        expect(readGithubToken({override: ' tok ', env: {GH_TOKEN: 'env'}})).toBe('tok');
        expect(readGithubToken({env: {GH_TOKEN: 'gh', GITHUB_TOKEN: 'github'}})).toBe('gh');
        expect(readGithubToken({override: '  ', env: {GITHUB_TOKEN: ' github '}})).toBe('github');
    });

    test('the client refuses a malformed repo slug or a missing token before any request', () => {
        expect(() => createGithubActionsClient({repoSlug: 'neo', token: 't'})).toThrow(/owner\/name/);
        expect(() => createGithubActionsClient({repoSlug: 'neomjs/neo', token: ''})).toThrow(/token/);
    });

    test('listRuns pages the created window across every status, projects the fields, and returns oldest first', async () => {
        const calls     = [];
        const fetchImpl = async (url, init) => {
            calls.push({url, init});
            const page = new URL(url).searchParams.get('page');
            if (page === '1') {
                return jsonResponse({workflow_runs: [
                    {id: 2, name: 'Engine Tests', path: '.github/workflows/test.yml', event: 'push', head_branch: 'dev', head_sha: 'b', html_url: 'https://github.com/neomjs/neo/actions/runs/2', created_at: '2026-09-05T01:00:00Z', updated_at: '2026-09-05T01:06:00Z', status: 'in_progress', conclusion: null},
                    {id: 1, name: 'File Size Guard', path: '.github/workflows/file-size-guard.yml', event: 'pull_request', head_branch: 'agent/x', head_sha: 'a', html_url: 'https://github.com/neomjs/neo/actions/runs/1', created_at: '2026-09-05T00:00:00Z', updated_at: '2026-09-05T00:01:00Z', status: 'completed', conclusion: 'success'}
                ]});
            }
            return jsonResponse({workflow_runs: []});
        };

        const client           = createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', fetchImpl}),
              {runs, complete} = await client.listRuns({since: '2026-09-04T00:00:00Z', perPage: 2});

        expect(complete, 'the short second page is the window\'s start').toBe(true);
        expect(runs.map(run => run.id)).toEqual([1, 2]);
        expect(runs[1]).toEqual({
            id     : 2, name: 'Engine Tests', path: '.github/workflows/test.yml', event: 'push', headBranch: 'dev', headSha: 'b',
            htmlUrl: 'https://github.com/neomjs/neo/actions/runs/2', createdAt: '2026-09-05T01:00:00Z', updatedAt: '2026-09-05T01:06:00Z', status: 'in_progress', conclusion: null
        });
        // A full page asks for the next one; a short page stops. No status filter: a running run is
        // listed so the caller can carry it as pending.
        expect(calls).toHaveLength(2);
        expect(calls[0].url).toBe('https://api.github.com/repos/neomjs/neo/actions/runs?per_page=2&page=1&created=%3E%3D2026-09-04T00%3A00%3A00Z');
        expect(calls[0].init.headers).toMatchObject({Authorization: 'Bearer secret', 'X-GitHub-Api-Version': '2022-11-28'});
    });

    test('a listing that exhausts its page bound says so and hands back the newest runs; an upper bound becomes a created range', async () => {
        const calls     = [];
        const fetchImpl = async url => {
            calls.push(url);
            const page = Number(new URL(url).searchParams.get('page'));
            // Every page full: 2 runs a page, 2 pages allowed — the window is not read to its start.
            return jsonResponse({workflow_runs: [
                {id: 100 - page * 2, name: 'Engine Tests', path: '.github/workflows/test.yml', event: 'push', head_branch: 'dev', head_sha: 'a', html_url: '', created_at: `2026-09-05T0${9 - page}:30:00Z`, updated_at: '', status: 'completed', conclusion: 'failure'},
                {id: 99 - page * 2,  name: 'Engine Tests', path: '.github/workflows/test.yml', event: 'push', head_branch: 'dev', head_sha: 'a', html_url: '', created_at: `2026-09-05T0${9 - page}:00:00Z`, updated_at: '', status: 'completed', conclusion: 'success'}
            ]});
        };

        const client           = createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', fetchImpl}),
              {runs, complete} = await client.listRuns({since: '2026-09-05T00:00:00Z', perPage: 2, maxPages: 2});

        expect(complete).toBe(false);
        expect(runs).toHaveLength(4);
        expect(runs[0].createdAt, 'oldest first; the caller keeps since..this as the slice to drain').toBe('2026-09-05T07:00:00Z');
        expect(calls).toHaveLength(2);

        await client.listRuns({since: '2026-09-05T00:00:00Z', until: '2026-09-05T07:00:00Z', perPage: 2, maxPages: 1});

        expect(calls[2]).toBe('https://api.github.com/repos/neomjs/neo/actions/runs?per_page=2&page=1&created=2026-09-05T00%3A00%3A00Z..2026-09-05T07%3A00%3A00Z');
    });

    test('getRun reads one run by id', async () => {
        const fetchImpl = async url => {
            if (url.endsWith('/actions/runs/20')) {
                return jsonResponse({id: 20, name: 'Engine Tests', path: '.github/workflows/test.yml', event: 'push', head_branch: 'dev', head_sha: 'c', html_url: 'https://github.com/neomjs/neo/actions/runs/20', created_at: '2026-09-05T00:30:00Z', updated_at: '2026-09-05T02:00:00Z', status: 'completed', conclusion: 'failure'});
            }
            return jsonResponse({message: 'Not Found'}, {status: 404});
        };

        const client = createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', fetchImpl});

        expect(await client.getRun(20)).toMatchObject({id: 20, status: 'completed', conclusion: 'failure', headSha: 'c'});
        await expect(client.getRun(21)).rejects.toThrow(/404/);
    });

    test('listJobs keeps runAttempt and step conclusions and fetchJobLog returns the redirected text', async () => {
        const fetchImpl = async url => {
            if (url.endsWith('/actions/runs/7/jobs?per_page=100')) {
                return jsonResponse({jobs: [
                    {id: 70, name: 'components', run_attempt: 2, conclusion: 'failure', html_url: 'https://github.com/neomjs/neo/actions/runs/7/job/70', steps: [{name: 'Run components tests', conclusion: 'failure', number: 9}]},
                    {id: 71, name: 'unit', conclusion: 'success', html_url: 'https://github.com/neomjs/neo/actions/runs/7/job/71', steps: []}
                ]});
            }
            if (url.endsWith('/actions/jobs/70/logs')) {
                return textResponse('2026-09-05T01:00:51.2134944Z   1 failed\n');
            }
            return jsonResponse({message: 'Not Found'}, {status: 404});
        };

        const client = createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', fetchImpl});

        expect(await client.listJobs(7)).toEqual([
            {id: 70, name: 'components', runAttempt: 2, conclusion: 'failure', htmlUrl: 'https://github.com/neomjs/neo/actions/runs/7/job/70', steps: [{name: 'Run components tests', conclusion: 'failure'}]},
            {id: 71, name: 'unit', runAttempt: null, conclusion: 'success', htmlUrl: 'https://github.com/neomjs/neo/actions/runs/7/job/71', steps: []}
        ]);
        expect(await client.fetchJobLog(70)).toBe('2026-09-05T01:00:51.2134944Z   1 failed\n');
        await expect(client.fetchJobLog(71)).rejects.toThrow(/404/);
    });

    test('extractFirstZipText and fetchRunArtifactText decode stored, deflated, and data-descriptor zips and reject ambiguous duplicates (#2253)', async () => {
        const payload     = JSON.stringify({version: 1, runId: 7, jobId: 70, runAttempt: 1, jobName: 'unit', surfaces: ['test/playwright/unit/a.spec.mjs › suite › passes']}),
              storedZip   = buildTestZip([{name: 'pass-manifest.json', content: payload, deflate: false}]),
              deflatedZip = buildTestZip([{name: 'nested/', content: ''}, {name: 'nested/pass-manifest.json', content: payload, deflate: true, dataDescriptor: true}]);

        expect(extractFirstZipText(storedZip)).toBe(payload);
        expect(extractFirstZipText(deflatedZip)).toBe(payload);
        expect(extractFirstZipText(Buffer.from('not a zip'))).toBeNull();
        expect(extractFirstZipText(null)).toBeNull();

        const fetchImpl = async url => {
            if (url.endsWith('/actions/runs/7/artifacts?name=pass-manifest-unit-70&per_page=10')) {
                return jsonResponse({artifacts: [
                    {id: 1, name: 'pass-manifest-unit-70', expired: true,  size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/1/zip'},
                    {id: 2, name: 'pass-manifest-unit-70', expired: false, size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/2/zip'}
                ]});
            }
            if (url === 'https://api.github.com/repos/neomjs/neo/actions/artifacts/2/zip') {
                return binaryResponse(deflatedZip, {chunkSize: 32});
            }
            if (url.endsWith('/actions/runs/8/artifacts?name=pass-manifest-unit-80&per_page=10')) {
                return jsonResponse({artifacts: []});
            }
            if (url.endsWith('/actions/runs/9/artifacts?name=pass-manifest-unit-90&per_page=10')) {
                return jsonResponse({artifacts: [
                    {id: 3, name: 'pass-manifest-unit-90', expired: false, size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/3/zip'},
                    {id: 4, name: 'pass-manifest-unit-90', expired: false, size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/4/zip'}
                ]});
            }
            return jsonResponse({message: 'Not Found'}, {status: 404});
        };

        const client = createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', fetchImpl});

        expect(await client.fetchRunArtifactText(7, 'pass-manifest-unit-70')).toBe(payload);
        expect(await client.fetchRunArtifactText(8, 'pass-manifest-unit-80')).toBeNull();
        expect(await client.fetchRunArtifactText(9, 'pass-manifest-unit-90'), 'multiple active artifacts are ambiguous and fail closed').toBeNull();
    });

    test('artifact download and zip extraction enforce byte limits before materializing oversized payloads (#2253)', async () => {
        expect(DEFAULT_MAX_ARTIFACT_ARCHIVE_BYTES).toBeGreaterThan(0);
        expect(DEFAULT_MAX_ARTIFACT_TEXT_BYTES).toBeGreaterThan(0);
        expect(() => createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', maxArtifactArchiveBytes: 0})).toThrow(/positive integer/);
        expect(() => createGithubActionsClient({repoSlug: 'neomjs/neo', token: 'secret', maxArtifactTextBytes: -5})).toThrow(/positive integer/);

        // Highly compressible ordinary small fixture: ~240 bytes UTF-8 text inflates from a tiny deflated stream.
        const payload        = JSON.stringify({version: 1, runId: 7, jobId: 70, runAttempt: 1, jobName: 'unit', surfaces: [`test/playwright/unit/${'a'.repeat(160)}.spec.mjs › suite › passes`]}),
              payloadBytes   = Buffer.byteLength(payload, 'utf8'),
              storedZip      = buildTestZip([{name: 'pass-manifest.json', content: payload, deflate: false}]),
              deflatedZip    = buildTestZip([{name: 'pass-manifest.json', content: payload, deflate: true}]),
              lyingHeaderZip = buildTestZip([{name: 'pass-manifest.json', content: payload, deflate: true, declaredUncompressedSize: 8}]);

        // Extracted-text limit: exact limit succeeds; one byte below fails closed for stored, deflated, and lying CD headers.
        expect(extractFirstZipText(storedZip, {maxBytes: payloadBytes})).toBe(payload);
        expect(extractFirstZipText(storedZip, {maxBytes: payloadBytes - 1})).toBeNull();
        expect(extractFirstZipText(deflatedZip, {maxBytes: payloadBytes})).toBe(payload);
        expect(extractFirstZipText(deflatedZip, {maxBytes: payloadBytes - 1})).toBeNull();
        expect(extractFirstZipText(lyingHeaderZip, {maxBytes: 64}), 'inflateRawSync maxOutputLength still stops a lying Central Directory header').toBeNull();

        // 1. Metadata pre-check: `size_in_bytes` over limit returns null without fetching the archive URL.
        const downloadCalls  = [];
        const metadataClient = createGithubActionsClient({
            repoSlug               : 'neomjs/neo',
            token                  : 'secret',
            maxArtifactArchiveBytes: deflatedZip.length - 1,
            fetchImpl              : async url => {
                if (url.includes('/artifacts?')) {
                    return jsonResponse({artifacts: [{id: 10, name: 'pass-manifest-unit-70', expired: false, size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/10/zip'}]});
                }
                downloadCalls.push(url);
                return binaryResponse(deflatedZip);
            }
        });

        expect(await metadataClient.fetchRunArtifactText(7, 'pass-manifest-unit-70')).toBeNull();
        expect(downloadCalls).toEqual([]);

        // 2. Content-Length pre-check: rejects and cancels the stream before reading any chunk.
        let headerChunksRead = 0,
            headerCancelled  = false;
        const headerClient = createGithubActionsClient({
            repoSlug               : 'neomjs/neo',
            token                  : 'secret',
            maxArtifactArchiveBytes: deflatedZip.length - 1,
            fetchImpl              : async url => {
                if (url.includes('/artifacts?')) {
                    return jsonResponse({artifacts: [{id: 11, name: 'pass-manifest-unit-70', expired: false, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/11/zip'}]});
                }
                return binaryResponse(deflatedZip, {
                    headers    : {'content-length': deflatedZip.length},
                    chunkSize  : 16,
                    onChunkRead: () => { headerChunksRead++; },
                    onCancel   : () => { headerCancelled = true; }
                });
            }
        });

        expect(await headerClient.fetchRunArtifactText(7, 'pass-manifest-unit-70')).toBeNull();
        expect(headerChunksRead).toBe(0);
        expect(headerCancelled).toBe(true);

        // 3. Streaming chunk cap (no size_in_bytes, no Content-Length): cancels mid-stream before draining remaining chunks.
        let streamChunksRead = 0,
            streamCancelled  = false;
        const totalChunks  = Math.ceil(deflatedZip.length / 16),
              streamClient = createGithubActionsClient({
                  repoSlug               : 'neomjs/neo',
                  token                  : 'secret',
                  maxArtifactArchiveBytes: 24,
                  fetchImpl              : async url => {
                      if (url.includes('/artifacts?')) {
                          return jsonResponse({artifacts: [{id: 12, name: 'pass-manifest-unit-70', expired: false, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/12/zip'}]});
                      }
                      return binaryResponse(deflatedZip, {
                          chunkSize  : 16,
                          onChunkRead: () => { streamChunksRead++; },
                          onCancel   : () => { streamCancelled = true; }
                      });
                  }
              });

        expect(await streamClient.fetchRunArtifactText(7, 'pass-manifest-unit-70')).toBeNull();
        expect(streamCancelled).toBe(true);
        expect(streamChunksRead).toBeLessThan(totalChunks);

        // 4. Archive passes archive cap, but extracted text exceeds `maxArtifactTextBytes`.
        const textBoundClient = createGithubActionsClient({
            repoSlug               : 'neomjs/neo',
            token                  : 'secret',
            maxArtifactArchiveBytes: deflatedZip.length + 64,
            maxArtifactTextBytes   : 64,
            fetchImpl              : async url => {
                if (url.includes('/artifacts?')) {
                    return jsonResponse({artifacts: [{id: 13, name: 'pass-manifest-unit-70', expired: false, size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/13/zip'}]});
                }
                return binaryResponse(deflatedZip, {chunkSize: 32});
            }
        });

        expect(await textBoundClient.fetchRunArtifactText(7, 'pass-manifest-unit-70')).toBeNull();
        expect(await textBoundClient.fetchRunArtifactText(7, 'pass-manifest-unit-70', {maxTextBytes: payloadBytes})).toBe(payload);

        // 5. Non-streaming response lacking `body.getReader()` fails closed (`null`) without calling `arrayBuffer()`.
        let   arrayBufferCalls   = 0;
        const nonStreamingClient = createGithubActionsClient({
            repoSlug : 'neomjs/neo',
            token    : 'secret',
            fetchImpl: async url => {
                if (url.includes('/artifacts?')) {
                    return jsonResponse({artifacts: [{id: 14, name: 'pass-manifest-unit-70', expired: false, size_in_bytes: deflatedZip.length, archive_download_url: 'https://api.github.com/repos/neomjs/neo/actions/artifacts/14/zip'}]});
                }
                return binaryResponse(deflatedZip, {streaming: false, onArrayBuffer: () => { arrayBufferCalls++; }});
            }
        });

        expect(await nonStreamingClient.fetchRunArtifactText(7, 'pass-manifest-unit-70')).toBeNull();
        expect(arrayBufferCalls).toBe(0);
    });
});
