import {test, expect} from '@playwright/test';

import fs        from 'fs-extra';
import os        from 'os';
import path      from 'path';
import * as yaml from 'js-yaml';

import {
    BRAIN_GITHUB_API_BASE_URL,
    BRAIN_REPOSITORY,
    buildBrainCompareEndpoint,
    compareBrainRevisionsWithFetch,
    createCachedRuntimeRevisionReader,
    formatRuntimeRevisionAdvisory,
    readRunningBrainRevision,
    readRuntimeRevisionSkew
} from '../../../../../../ai/services/shared/runtimeRevisionSkew.mjs';

const
    SEAT_DEC19_SHA   = '84d37c35c12af9278512f6a3a158c23b359d42f3',
    FIX_2464_SHA     = 'a475750f',
    FIXED_NOW_MS     = Date.parse('2026-12-22T05:00:00.000Z'),
    FIXED_CHECKED_AT = '2026-12-22T05:00:00.000Z';

test.describe('runtimeRevisionSkew', () => {
    let root;

    test.beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-skew-')) });
    test.afterEach (async () => { await fs.remove(root) });

    test('builds the GitHub compare endpoint with base first and running head second', () => {
        expect(buildBrainCompareEndpoint({
            base: FIX_2464_SHA,
            head: SEAT_DEC19_SHA
        })).toBe(`repos/${BRAIN_REPOSITORY}/compare/${FIX_2464_SHA}...${SEAT_DEC19_SHA}`);

        expect(buildBrainCompareEndpoint({head: '84d37c35'}))
            .toBe(`repos/${BRAIN_REPOSITORY}/compare/dev...84d37c35`);
    });

    test('reads Brain revision from .neo-revision first, then falls back to organism-build-info.json', async () => {
        const
            revisionFile  = path.join(root, '.neo-revision'),
            buildInfoFile = path.join(root, 'organism-build-info.json');

        await fs.writeJson(buildInfoFile, {
            owners: {
                brain: {
                    name    : 'neo-agent-brain',
                    revision: SEAT_DEC19_SHA
                }
            }
        });

        // Seat runtime layout: no .neo-revision, reads owners.brain.revision from organism-build-info.json.
        expect(readRunningBrainRevision({
            filePath     : revisionFile,
            buildInfoPath: buildInfoFile
        })).toBe(SEAT_DEC19_SHA);

        // Container image layout: .neo-revision SHA takes precedence over organism-build-info.json.
        await fs.writeFile(revisionFile, 'e2db59e5941601c3fd59c691923cd83ae5aca493\n');
        expect(readRunningBrainRevision({
            filePath     : revisionFile,
            buildInfoPath: buildInfoFile
        })).toBe('e2db59e5941601c3fd59c691923cd83ae5aca493');
    });

    test('never throws when provenance files are missing, empty, or malformed', async () => {
        const
            missingRev    = path.join(root, 'missing-rev'),
            badBuildInfo  = path.join(root, 'organism-build-info.json'),
            localBuildRev = path.join(root, '.neo-revision');

        await fs.writeFile(badBuildInfo, '{not-json');

        expect(readRunningBrainRevision({
            filePath     : missingRev,
            buildInfoPath: [badBuildInfo, root]
        })).toBeNull();

        // A non-SHA marker like local-build is preserved when no build receipt supplies a SHA.
        await fs.writeFile(localBuildRev, 'local-build\n');
        expect(readRunningBrainRevision({
            filePath     : localBuildRev,
            buildInfoPath: path.join(root, 'absent.json')
        })).toBe('local-build');
    });

    test('real specimen: seat revision 84d37c35 against dev at a475750f reads behindBy 1', async () => {
        const
            buildInfoFile = path.join(root, 'organism-build-info.json'),
            calls         = [];

        await fs.writeJson(buildInfoFile, {
            owners: {brain: {revision: SEAT_DEC19_SHA}}
        });

        const result = await readRuntimeRevisionSkew({
            filePath     : path.join(root, 'absent-rev'),
            buildInfoPath: buildInfoFile,
            comparedTo   : FIX_2464_SHA,
            now          : () => FIXED_NOW_MS,
            compare      : async args => {
                calls.push(args);
                return {status: 'behind', ahead_by: 0, behind_by: 1, total_commits: 0};
            }
        });

        expect(calls).toEqual([{
            repo     : BRAIN_REPOSITORY,
            base     : FIX_2464_SHA,
            head     : SEAT_DEC19_SHA,
            timeoutMs: 5000
        }]);
        expect(result).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : 1,
            comparedTo: FIX_2464_SHA,
            checkedAt : FIXED_CHECKED_AT,
            reason    : null
        });
    });

    test('equal revisions read behindBy 0', async () => {
        const viaCompare = await readRuntimeRevisionSkew({
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => ({status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0})
        });

        expect(viaCompare).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : 0,
            comparedTo: 'dev',
            checkedAt : FIXED_CHECKED_AT,
            reason    : null
        });

        // Identical SHA strings resolve to 0 without calling compare.
        let   called      = false;
        const directEqual = await readRuntimeRevisionSkew({
            revision  : SEAT_DEC19_SHA,
            comparedTo: SEAT_DEC19_SHA,
            now       : () => FIXED_NOW_MS,
            compare   : async () => { called = true; return {behind_by: 99}; }
        });

        expect(called).toBe(false);
        expect(directEqual.behindBy).toBe(0);
        expect(directEqual.reason).toBeNull();
    });

    test('unreachable or failing compare yields behindBy null with an accurate reason and preserves revision', async () => {
        const unreachable = await readRuntimeRevisionSkew({
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => { throw new Error('ENOTFOUND api.github.com'); }
        });

        expect(unreachable).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : null,
            comparedTo: 'dev',
            checkedAt : FIXED_CHECKED_AT,
            reason    : 'compare endpoint unreachable: ENOTFOUND api.github.com'
        });

        const notFound = await readRuntimeRevisionSkew({
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => { throw new Error('gh: Not Found (HTTP 404)'); }
        });

        expect(notFound).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : null,
            comparedTo: 'dev',
            checkedAt : FIXED_CHECKED_AT,
            reason    : 'compare request failed: gh: Not Found (HTTP 404)'
        });
    });

    test('missing provenance or invalid compare payload yields behindBy null with a reason', async () => {
        const missing = await readRuntimeRevisionSkew({
            filePath     : path.join(root, 'absent-rev'),
            buildInfoPath: path.join(root, 'absent-build-info.json'),
            now          : () => FIXED_NOW_MS,
            compare      : async () => { throw new Error('must not be called'); }
        });

        expect(missing.revision).toBeNull();
        expect(missing.behindBy).toBeNull();
        expect(missing.reason).toContain('packaged Brain revision unavailable');

        const malformed = await readRuntimeRevisionSkew({
            revision: SEAT_DEC19_SHA,
            now     : () => FIXED_NOW_MS,
            compare : async () => ({status: 'behind'})
        });

        expect(malformed.revision).toBe(SEAT_DEC19_SHA);
        expect(malformed.behindBy).toBeNull();
        expect(malformed.reason).toContain('behind_by');
    });

    test('advisory text names the count and makes no claim about which commits affect this service', () => {
        expect(formatRuntimeRevisionAdvisory({revision: SEAT_DEC19_SHA, behindBy: 0, comparedTo: 'dev'})).toBeNull();
        expect(formatRuntimeRevisionAdvisory({revision: SEAT_DEC19_SHA, behindBy: null, comparedTo: 'dev'})).toBeNull();

        const singular = formatRuntimeRevisionAdvisory({revision: SEAT_DEC19_SHA, behindBy: 1, comparedTo: FIX_2464_SHA});
        expect(singular).toBe(`Running Brain revision 84d37c35 is 1 commit behind ${FIX_2464_SHA}.`);

        const plural = formatRuntimeRevisionAdvisory({revision: SEAT_DEC19_SHA, behindBy: 19, comparedTo: 'dev'});
        expect(plural).toBe('Running Brain revision 84d37c35 is 19 commits behind dev.');
        expect(plural).not.toMatch(/affect|touch|matter|break|service/i);
    });

    test('github-workflow openapi.yaml declares runtimeRevision and advisories on HealthCheckResponse', () => {
        const schema = yaml.load(
            fs.readFileSync('ai/mcp/server/github-workflow/openapi.yaml', 'utf8')
        ).components.schemas.HealthCheckResponse;

        expect(schema.properties.runtimeRevision.properties).toMatchObject({
            revision  : {type: 'string', nullable: true},
            behindBy  : {type: 'integer', nullable: true},
            comparedTo: {type: 'string'},
            checkedAt : {type: 'string', format: 'date-time'},
            reason    : {type: 'string', nullable: true}
        });
        expect(schema.properties.advisories.type).toBe('array');
    });

    test('compareBrainRevisionsWithFetch queries the published GitHub host unauthenticated without sending Authorization (#2502)', async () => {
        const calls = [];

        const ok = await compareBrainRevisionsWithFetch({
            base     : 'dev',
            head     : SEAT_DEC19_SHA,
            fetchImpl: async (url, init) => {
                calls.push({url, headers: init.headers});
                return {
                    ok    : true,
                    status: 200,
                    json  : async () => ({status: 'behind', behind_by: 49, ahead_by: 0})
                };
            }
        });

        expect(ok.behind_by).toBe(49);
        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(`${BRAIN_GITHUB_API_BASE_URL}/repos/${BRAIN_REPOSITORY}/compare/dev...${SEAT_DEC19_SHA}`);
        expect(calls[0].headers.Authorization).toBeUndefined();

        await expect(compareBrainRevisionsWithFetch({
            base     : 'dev',
            head     : SEAT_DEC19_SHA,
            fetchImpl: async () => ({ok: false, status: 503, json: async () => ({})})
        })).rejects.toThrow(/HTTP 503/);
    });

    test('createCachedRuntimeRevisionReader deduplicates concurrent callers, caches failures for the interval, and refreshes after expiry (#2502)', async () => {
        let nowMs        = FIXED_NOW_MS,
            compareCalls = 0,
            failNext     = true;

        const reader = createCachedRuntimeRevisionReader({intervalMs: 300_000});

        const opts = () => ({
            revision: SEAT_DEC19_SHA,
            now     : () => nowMs,
            compare : async () => {
                compareCalls++;
                await new Promise(resolve => setTimeout(resolve, 10));
                if (failNext) {
                    throw new Error('ENOTFOUND api.github.com');
                }
                return {status: 'behind', behind_by: 12, ahead_by: 0};
            }
        });

        const [first, second, third] = await Promise.all([
            reader.resolve(opts()),
            reader.resolve(opts()),
            reader.resolve(opts())
        ]);

        expect(compareCalls).toBe(1);
        expect(first.behindBy).toBeNull();
        expect(first.reason).toContain('ENOTFOUND');
        expect(second).toEqual(first);
        expect(third).toEqual(first);

        nowMs += 299_999;
        const cachedFailure = await reader.resolve(opts());
        expect(compareCalls).toBe(1);
        expect(cachedFailure).toEqual(first);

        nowMs += 1;
        failNext = false;
        const refreshed = await reader.resolve(opts());
        expect(compareCalls).toBe(2);
        expect(refreshed.behindBy).toBe(12);
        expect(refreshed.reason).toBeNull();

        reader.clearCache();
        await reader.resolve(opts());
        expect(compareCalls).toBe(3);
    });

    test('memory-core and knowledge-base openapi.yaml declare runtimeRevision on HealthCheckResponse (#2502)', () => {
        for (const relPath of [
            'ai/mcp/server/memory-core/openapi.yaml',
            'ai/mcp/server/knowledge-base/openapi.yaml'
        ]) {
            const schema = yaml.load(fs.readFileSync(relPath, 'utf8')).components.schemas.HealthCheckResponse;

            expect(schema.properties.runtimeRevision.properties).toMatchObject({
                revision  : {type: 'string', nullable: true},
                behindBy  : {type: 'integer', nullable: true},
                comparedTo: {type: 'string'},
                checkedAt : {type: 'string', format: 'date-time'},
                reason    : {type: 'string', nullable: true}
            });
        }
    });
});
