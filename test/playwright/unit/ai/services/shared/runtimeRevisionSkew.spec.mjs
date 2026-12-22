import {test, expect} from '@playwright/test';

import fs        from 'fs-extra';
import os        from 'os';
import path      from 'path';
import * as yaml from 'js-yaml';

import {
    BRAIN_REPOSITORY,
    createRuntimeRevisionSkewReader,
    formatRuntimeRevisionAdvisory,
    readRunningBrainRevision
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
            calls         = [],
            reader        = createRuntimeRevisionSkewReader();

        await fs.writeJson(buildInfoFile, {
            owners: {brain: {revision: SEAT_DEC19_SHA}}
        });

        const result = await reader.read({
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
        const reader = createRuntimeRevisionSkewReader();

        const viaCompare = await reader.read({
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
        const directEqual = await reader.read({
            revision  : SEAT_DEC19_SHA,
            comparedTo: SEAT_DEC19_SHA,
            now       : () => FIXED_NOW_MS,
            compare   : async () => { called = true; return {behind_by: 99}; }
        });

        expect(called).toBe(false);
        expect(directEqual.behindBy).toBe(0);
        expect(directEqual.reason).toBeNull();
    });

    test('unreachable compare endpoint yields behindBy null with a reason and preserves revision without throwing', async () => {
        const reader = createRuntimeRevisionSkewReader();

        const result = await reader.read({
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => { throw new Error('ENOTFOUND api.github.com'); }
        });

        expect(result).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : null,
            comparedTo: 'dev',
            checkedAt : FIXED_CHECKED_AT,
            reason    : 'compare endpoint unreachable: ENOTFOUND api.github.com'
        });
    });

    test('missing provenance or invalid compare payload yields behindBy null with a reason', async () => {
        const reader = createRuntimeRevisionSkewReader();

        const missing = await reader.read({
            filePath     : path.join(root, 'absent-rev'),
            buildInfoPath: path.join(root, 'absent-build-info.json'),
            now          : () => FIXED_NOW_MS,
            compare      : async () => { throw new Error('must not be called'); }
        });

        expect(missing.revision).toBeNull();
        expect(missing.behindBy).toBeNull();
        expect(missing.reason).toContain('packaged Brain revision unavailable');

        const malformed = await reader.read({
            revision: SEAT_DEC19_SHA,
            now     : () => FIXED_NOW_MS,
            compare : async () => ({status: 'behind'})
        });

        expect(malformed.revision).toBe(SEAT_DEC19_SHA);
        expect(malformed.behindBy).toBeNull();
        expect(malformed.reason).toContain('behind_by');
    });

    test('caches successful comparisons within TTL and retries failed lookups on the next call', async () => {
        const reader = createRuntimeRevisionSkewReader({cacheDurationMs: 1000});
        let
            nowMs        = FIXED_NOW_MS,
            compareCalls = 0,
            shouldFail   = true;

        const compare = async () => {
            compareCalls++;

            if (shouldFail) {
                throw new Error('network down');
            }

            return {behind_by: compareCalls === 2 ? 1 : 2};
        };

        // Failure is never cached.
        const first = await reader.read({revision: SEAT_DEC19_SHA, compare, now: () => nowMs});
        expect(first.behindBy).toBeNull();
        expect(compareCalls).toBe(1);

        // Next call recovers immediately.
        shouldFail = false;
        const recovered = await reader.read({revision: SEAT_DEC19_SHA, compare, now: () => nowMs + 100});
        expect(recovered.behindBy).toBe(1);
        expect(compareCalls).toBe(2);

        // Within TTL: served from cache.
        const cached = await reader.read({revision: SEAT_DEC19_SHA, compare, now: () => nowMs + 500});
        expect(cached.behindBy).toBe(1);
        expect(compareCalls).toBe(2);

        // Past TTL: refreshed.
        const refreshed = await reader.read({revision: SEAT_DEC19_SHA, compare, now: () => nowMs + 1500});
        expect(refreshed.behindBy).toBe(2);
        expect(compareCalls).toBe(3);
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
});
