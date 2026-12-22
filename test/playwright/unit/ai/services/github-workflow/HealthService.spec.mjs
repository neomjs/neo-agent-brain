import {setup} from '../../../../setup.mjs';

const appName = 'GithubWorkflowHealthServiceTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

test.describe.serial('Neo.ai.services.github-workflow.HealthService - runtimeFreshness (#12765)', () => {
    let HealthService;

    test.beforeAll(async () => {
        HealthService = (await import('../../../../../../ai/services/github-workflow/HealthService.mjs')).default;
    });

    test.afterEach(() => {
        HealthService.runtimeFreshnessReader = null;
        HealthService.clearCache();
    });

    test('classifies matching boot/current identity as current', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot: {
                gitHead      : 'abc123',
                openApiDigest: 'sha256:same'
            },
            current: {
                gitHead      : 'abc123',
                openApiDigest: 'sha256:same'
            }
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'current',
            stale : {
                gitHead      : false,
                openApiDigest: false
            },
            hint: null
        });
        expect(result.details).toContain(
            'Runtime schema identity matches its boot-time digest (openApiDigest); this check does not measure distance to dev.'
        );
        expect(result.boot).toBeUndefined();
        expect(result.current).toBeUndefined();
    });

    test('classifies stale OpenAPI identity with restart guidance', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot: {
                gitHead      : 'old-head',
                openApiDigest: 'sha256:old'
            },
            current: {
                gitHead      : 'new-head',
                openApiDigest: 'sha256:new'
            }
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'stale',
            stale : {
                gitHead      : true,
                openApiDigest: true
            },
            hint: 'Restart or reconnect the GitHub Workflow MCP server to refresh cached tool definitions.'
        });
        expect(result.details[0]).toContain('Restart or reconnect the GitHub Workflow MCP server');
        expect(result.details[0]).toContain('openApiDigest');
        expect(result.details[1]).toContain('Contextual runtime identity differs (gitHead)');
    });

    test('keeps gitHead drift contextual when OpenAPI identity matches', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot: {
                gitHead      : 'old-head',
                openApiDigest: 'sha256:same'
            },
            current: {
                gitHead      : 'new-head',
                openApiDigest: 'sha256:same'
            }
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'current',
            stale : {
                gitHead      : true,
                openApiDigest: false
            },
            hint: null
        });
        expect(result.details[1]).toContain('informational');
    });

    test('classifies missing identity as unknown without throwing', async () => {
        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {},
            current: {},
            errors : ['current gitHead unavailable: fixture']
        });

        const result = await HealthService.resolveRuntimeFreshness();

        expect(result).toMatchObject({
            status: 'unknown',
            stale : {
                gitHead      : null,
                openApiDigest: null
            },
            hint: null
        });
        expect(result.details).toContain('current gitHead unavailable: fixture');
    });
});

test.describe('Neo.ai.services.github-workflow.HealthService notification projection (#12937)', () => {
    let buildNotificationPreview;
    let getWakeRelevantNotifications;
    let GITHUB_WAKE_NOTIFICATION_REASONS;

    test.beforeAll(async () => {
        ({
            buildNotificationPreview,
            getWakeRelevantNotifications,
            GITHUB_WAKE_NOTIFICATION_REASONS
        } = await import('../../../../../../ai/services/github-workflow/HealthService.mjs'));
    });

    test('wake notification projection includes mentions and review requests only', () => {
        expect(GITHUB_WAKE_NOTIFICATION_REASONS).toEqual(['mention', 'review_requested']);

        const notifications = [{
            id     : 'ghn-mention',
            reason : 'mention',
            subject: {type: 'Issue', title: 'Mentioned', url: 'https://api.github.com/repos/acme/repo/issues/1'}
        }, {
            id     : 'ghn-review',
            reason : 'review_requested',
            subject: {type: 'PullRequest', title: 'Review requested', url: 'https://api.github.com/repos/acme/repo/pulls/2'}
        }, {
            id     : 'ghn-noise',
            reason : 'subscribed',
            subject: {type: 'Issue', title: 'Noise', url: 'https://api.github.com/repos/acme/repo/issues/3'}
        }];

        const relevant = getWakeRelevantNotifications(notifications);
        expect(relevant).toEqual([{
            id    : 'ghn-mention',
            reason: 'mention',
            type  : 'Issue',
            title : 'Mentioned',
            url   : 'https://api.github.com/repos/acme/repo/issues/1'
        }, {
            id    : 'ghn-review',
            reason: 'review_requested',
            type  : 'PullRequest',
            title : 'Review requested',
            url   : 'https://api.github.com/repos/acme/repo/pulls/2'
        }]);

        expect(buildNotificationPreview(notifications)).toEqual({
            unreadCount: 2,
            latest     : relevant
        });
    });
});

test.describe.serial('Neo.ai.services.github-workflow.HealthService - runtimeRevision skew', () => {
    const
        SEAT_DEC19_SHA   = '84d37c35c12af9278512f6a3a158c23b359d42f3',
        FIX_2464_SHA     = 'a475750f',
        FIXED_NOW_MS     = Date.parse('2026-12-22T05:00:00.000Z'),
        originalIdentity = process.env.NEO_AGENT_IDENTITY;

    let
        HealthService,
        tmpDir;

    function createHealthyCommandRunner() {
        return async command => {
            if (command === 'gh --version') {
                return {stdout: 'gh version 2.100.0 (2026-12-01)\n', stderr: ''};
            }

            if (command === 'gh auth status') {
                return {stdout: 'github.com\n  ✓ Logged in to github.com account neo-gemini-julia\n', stderr: ''};
            }

            if (command.includes('notifications?participating=true')) {
                return {stdout: '[]', stderr: ''};
            }

            throw new Error(`Unexpected command in test: ${command}`);
        };
    }

    test.beforeAll(async () => {
        HealthService = (await import('../../../../../../ai/services/github-workflow/HealthService.mjs')).default;
    });

    test.beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-gh-health-'));
        delete process.env.NEO_AGENT_IDENTITY;
        HealthService.runtimeFreshnessReader = async () => ({
            boot   : {gitHead: 'same', openApiDigest: 'sha256:same'},
            current: {gitHead: 'same', openApiDigest: 'sha256:same'}
        });
    });

    test.afterEach(async () => {
        HealthService.commandRunner              = null;
        HealthService.runtimeFreshnessReader     = null;
        HealthService.runtimeRevisionSkewOptions = null;
        HealthService.agentLoginReader           = null;
        HealthService.clearCache();

        if (originalIdentity === undefined) {
            delete process.env.NEO_AGENT_IDENTITY;
        } else {
            process.env.NEO_AGENT_IDENTITY = originalIdentity;
        }

        await fs.remove(tmpDir);
    });

    test('reports behindBy > 0 and a count-only advisory in default healthcheck without changing status', async () => {
        const buildInfoPath = path.join(tmpDir, 'organism-build-info.json');

        await fs.writeJson(buildInfoPath, {
            owners: {brain: {revision: SEAT_DEC19_SHA}}
        });

        HealthService.commandRunner              = createHealthyCommandRunner();
        HealthService.runtimeRevisionSkewOptions = {
            filePath  : path.join(tmpDir, 'absent-rev'),
            buildInfoPath,
            comparedTo: FIX_2464_SHA,
            now       : () => FIXED_NOW_MS,
            compare   : async () => ({status: 'behind', ahead_by: 0, behind_by: 1, total_commits: 0})
        };

        const health = await HealthService.healthcheck();

        expect(health.status).toBe('healthy');
        expect(health.runtimeRevision).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : 1,
            comparedTo: FIX_2464_SHA,
            checkedAt : '2026-12-22T05:00:00.000Z',
            reason    : null
        });
        expect(health.advisories).toEqual([{
            axis   : 'runtimeRevision',
            state  : 'behind',
            message: `Running Brain revision 84d37c35 is 1 commit behind ${FIX_2464_SHA}.`
        }]);

        // Cached healthy call retains runtimeRevision and advisories.
        const cached = await HealthService.healthcheck();
        expect(cached.runtimeRevision.behindBy).toBe(1);
        expect(cached.advisories).toHaveLength(1);
    });

    test('reports behindBy 0 and empty advisories when running revision matches dev', async () => {
        HealthService.commandRunner              = createHealthyCommandRunner();
        HealthService.runtimeRevisionSkewOptions = {
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => ({status: 'identical', ahead_by: 0, behind_by: 0, total_commits: 0})
        };

        const health = await HealthService.healthcheck();

        expect(health.status).toBe('healthy');
        expect(health.runtimeRevision).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : 0,
            comparedTo: 'dev',
            checkedAt : '2026-12-22T05:00:00.000Z',
            reason    : null
        });
        expect(health.advisories).toEqual([]);
    });

    test('unreachable compare endpoint yields behindBy null with a reason and leaves healthcheck status unchanged', async () => {
        HealthService.commandRunner              = createHealthyCommandRunner();
        HealthService.runtimeRevisionSkewOptions = {
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => { throw new Error('ECONNREFUSED'); }
        };

        const healthy = await HealthService.healthcheck();

        expect(healthy.status).toBe('healthy');
        expect(healthy.runtimeRevision).toEqual({
            revision  : SEAT_DEC19_SHA,
            behindBy  : null,
            comparedTo: 'dev',
            checkedAt : '2026-12-22T05:00:00.000Z',
            reason    : 'compare endpoint unreachable: ECONNREFUSED'
        });
        expect(healthy.advisories).toEqual([]);

        // Unhealthy status is likewise unchanged and still reports runtimeRevision.
        HealthService.clearCache();
        HealthService.commandRunner = async () => {
            const err = new Error('spawn gh ENOENT');
            err.code  = 'ENOENT';
            throw err;
        };

        const unhealthy = await HealthService.healthcheck();

        expect(unhealthy.status).toBe('unhealthy');
        expect(unhealthy.runtimeRevision.behindBy).toBeNull();
        expect(unhealthy.runtimeRevision.reason).toContain('ECONNREFUSED');
    });

    test('concurrent and repeated healthcheck/ensureHealthy calls wait on at most one compare per cache window even on failure', async () => {
        let compareCalls = 0;

        HealthService.commandRunner              = createHealthyCommandRunner();
        HealthService.runtimeRevisionSkewOptions = {
            revision  : SEAT_DEC19_SHA,
            comparedTo: 'dev',
            now       : () => FIXED_NOW_MS,
            compare   : async () => {
                compareCalls++;
                await Promise.resolve();
                throw new Error('ECONNREFUSED');
            }
        };

        // 10 concurrent cold-cache calls share one in-flight healthcheck (1 compare total).
        const concurrent = await Promise.all(
            Array.from({length: 10}, () => HealthService.healthcheck())
        );

        expect(compareCalls).toBe(1);
        expect(concurrent.every(item => item.status === 'healthy' && item.runtimeRevision.behindBy === null)).toBe(true);

        // 10 subsequent sequential calls + tool-gate ensureHealthy() calls reuse the cached window (0 new compares).
        for (let i = 0; i < 10; i++) {
            const cached = await HealthService.healthcheck();
            expect(cached.runtimeRevision.behindBy).toBeNull();
            await HealthService.ensureHealthy();
        }

        expect(compareCalls).toBe(1);
    });
});
