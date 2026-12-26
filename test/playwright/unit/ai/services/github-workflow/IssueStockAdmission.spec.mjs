import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'IssueStockAdmissionTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}  from '@playwright/test';
import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import * as yaml       from 'js-yaml';
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import {
    ADMISSION_EXCEPTION_CATEGORIES,
    ENFORCEMENT_BOUNDARY,
    ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
    MAX_OPEN_ISSUES,
    MAX_OPEN_PRS,
    evaluateIssueStockAdmission,
    resetRepoIssueAdmissionLocks,
    validateAdmissionException,
    withRepoIssueAdmissionLock
} from '../../../../../../ai/services/github-workflow/shared/issueStockAdmission.mjs';
import {GET_REPO_OPEN_STOCK}                  from '../../../../../../ai/services/github-workflow/queries/issueQueries.mjs';
import {buildOutputZodSchema, buildZodSchema} from '../../../../../../ai/mcp/validation/openApiValidator.mjs';

const
    __filename = fileURLToPath(import.meta.url),
    __dirname  = path.dirname(__filename),
    repoRoot   = path.resolve(__dirname, '../../../../../..');

/**
 * @summary Creates a manually controllable deferred promise for deterministic concurrency replays.
 * @returns {{promise: Promise<*>, resolve: Function, reject: Function}}
 */
function createDeferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject  = rej
    });

    return {promise, resolve, reject}
}

test.describe('issueStockAdmission — pure policy and serializer unit contract', () => {
    test.afterEach(() => {
        resetRepoIssueAdmissionLocks()
    });

    test('exports canonical thresholds, schema discriminator, exception categories, and honest boundary', () => {
        expect(MAX_OPEN_ISSUES).toBe(50);
        expect(MAX_OPEN_PRS).toBe(25);
        expect(ISSUE_STOCK_ADMISSION_SCHEMA_VERSION).toBe('issue-stock-admission.v1');
        expect(ADMISSION_EXCEPTION_CATEGORIES).toEqual([
            'urgent-release-blocker',
            'capacity-repair',
            'outside-defect-report',
            'existing-correction'
        ]);
        expect(ENFORCEMENT_BOUNDARY).toBe('shared-mcp-create-issue-only');
    });

    test('evaluates exact projected issue and PR boundaries (49/25, 50/25, 51/25, 49/26, 50/26, 95/39)', () => {
        const observedAt = '2026-12-26T04:30:00.000Z';

        const greenEdge = evaluateIssueStockAdmission({
            openIssues      : 49,
            openPullRequests: 25,
            repo            : 'neomjs/neo',
            observedAt
        });

        expect(greenEdge).toEqual({
            admitted : true,
            admission: {
                schemaVersion: ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status       : 'admitted',
                reasonCode   : 'stock-within-limits',
                repo         : 'neomjs/neo',
                observedAt,
                thresholds   : {maxOpenIssues: 50, maxOpenPullRequests: 25},
                stock        : {
                    openIssues         : 49,
                    openPullRequests   : 25,
                    projectedOpenIssues: 50,
                    state              : 'green'
                },
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            }
        });

        const zeroStock = evaluateIssueStockAdmission({
            openIssues      : 0,
            openPullRequests: 0,
            repo            : 'neomjs/neo',
            observedAt
        });

        expect(zeroStock.admitted).toBe(true);
        expect(zeroStock.admission.stock).toEqual({
            openIssues         : 0,
            openPullRequests   : 0,
            projectedOpenIssues: 1,
            state              : 'green'
        });

        const blockedWitnesses = [
            {openIssues: 50, openPullRequests: 25, expectedReason: 'projected-issues-ceiling-exceeded', projected: 51},
            {openIssues: 51, openPullRequests: 25, expectedReason: 'issues-ceiling-exceeded',           projected: 52},
            {openIssues: 49, openPullRequests: 26, expectedReason: 'prs-ceiling-exceeded',              projected: 50},
            {openIssues: 50, openPullRequests: 26, expectedReason: 'issues-and-prs-ceiling-exceeded',   projected: 51},
            {openIssues: 95, openPullRequests: 39, expectedReason: 'issues-and-prs-ceiling-exceeded',   projected: 96}
        ];

        for (const witness of blockedWitnesses) {
            const verdict = evaluateIssueStockAdmission({
                openIssues      : witness.openIssues,
                openPullRequests: witness.openPullRequests,
                repo            : 'neomjs/neo',
                observedAt
            });

            expect(verdict.admitted, `${witness.openIssues}/${witness.openPullRequests}`).toBe(false);
            expect(verdict.error).toBe('Queue Stock Admission Deferred');
            expect(verdict.code).toBe('QUEUE_PRESSURE_DEFERRED');
            expect(verdict.message).toContain(String(witness.openIssues));
            expect(verdict.message).toContain(String(witness.projected));
            expect(verdict.message).toContain(String(witness.openPullRequests));
            expect(verdict.message).toContain('50');
            expect(verdict.message).toContain('25');
            expect(verdict.message).toContain('direct gh CLI and browser UI writes are not enforced');
            expect(verdict.admission).toEqual({
                schemaVersion: ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status       : 'deferred',
                reasonCode   : witness.expectedReason,
                repo         : 'neomjs/neo',
                observedAt,
                thresholds   : {maxOpenIssues: 50, maxOpenPullRequests: 25},
                stock        : {
                    openIssues         : witness.openIssues,
                    openPullRequests   : witness.openPullRequests,
                    projectedOpenIssues: witness.projected,
                    state              : 'red'
                },
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            })
        }
    });

    test('fails closed on unknown, incomplete, negative, non-integer, or errored stock telemetry', () => {
        const invalidCases = [
            {stockError: 'GraphQL rate limit exceeded'},
            {stockError: new Error('network timeout')},
            {openIssues: undefined, openPullRequests: 10},
            {openIssues: 10, openPullRequests: null},
            {openIssues: -1, openPullRequests: 5},
            {openIssues: 10, openPullRequests: -2},
            {openIssues: 12.5, openPullRequests: 5},
            {openIssues: Number.NaN, openPullRequests: 5},
            {openIssues: Number.POSITIVE_INFINITY, openPullRequests: 5},
            {openIssues: '10', openPullRequests: 5}
        ];

        for (const stockCase of invalidCases) {
            const verdict = evaluateIssueStockAdmission({
                ...stockCase,
                repo      : 'neomjs/neo',
                observedAt: '2026-12-26T04:30:00.000Z'
            });

            expect(verdict.admitted, JSON.stringify(stockCase)).toBe(false);
            expect(verdict.error).toBe('Queue Stock Telemetry Unavailable');
            expect(verdict.code).toBe('QUEUE_STOCK_UNKNOWN');
            expect(verdict.admission.status).toBe('held-unknown');
            expect(verdict.admission.reasonCode).toBe('stock-telemetry-unavailable');
            expect(verdict.admission.stock).toMatchObject({
                openIssues         : null,
                openPullRequests   : null,
                projectedOpenIssues: null,
                state              : 'unknown'
            });
            expect(verdict.admission.stock.error.length).toBeGreaterThan(0);
            expect(verdict.admission.enforcementBoundary).toBe(ENFORCEMENT_BOUNDARY)
        }
    });

    test('validates structured exceptions and rejects blanket bypasses or incomplete objects', () => {
        expect(validateAdmissionException(undefined)).toEqual({present: false, valid: true, normalized: null});
        expect(validateAdmissionException(null)).toEqual({present: false, valid: true, normalized: null});

        for (const category of ADMISSION_EXCEPTION_CATEGORIES) {
            const validated = validateAdmissionException({
                category,
                reason: '  verified regression blocking release  ',
                owner : ' @tobiu '
            });

            expect(validated).toEqual({
                present   : true,
                valid     : true,
                normalized: {
                    category,
                    reason: 'verified regression blocking release',
                    owner : '@tobiu'
                }
            });

            const redAdmitted = evaluateIssueStockAdmission({
                openIssues        : 95,
                openPullRequests  : 39,
                admissionException: {category, reason: '  blocks release cut  ', owner: ' neo-gemini-maryam '},
                repo              : 'neomjs/neo',
                observedAt        : '2026-12-26T04:30:00.000Z'
            });

            expect(redAdmitted.admitted).toBe(true);
            expect(redAdmitted.admission).toMatchObject({
                status             : 'admitted-exception',
                reasonCode         : 'named-exception',
                blockedBy          : 'issues-and-prs-ceiling-exceeded',
                stock              : {openIssues: 95, openPullRequests: 39, projectedOpenIssues: 96, state: 'red'},
                exception          : {category, reason: 'blocks release cut', owner: 'neo-gemini-maryam'},
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            });

            const unknownAdmitted = evaluateIssueStockAdmission({
                stockError        : 'GraphQL 502',
                admissionException: {category, reason: 'urgent recovery', owner: 'tobiu'},
                repo              : 'neomjs/neo',
                observedAt        : '2026-12-26T04:30:00.000Z'
            });

            expect(unknownAdmitted.admitted).toBe(true);
            expect(unknownAdmitted.admission).toMatchObject({
                status             : 'admitted-exception',
                reasonCode         : 'named-exception',
                stock              : {openIssues: null, openPullRequests: null, projectedOpenIssues: null, state: 'unknown', error: 'GraphQL 502'},
                exception          : {category, reason: 'urgent recovery', owner: 'tobiu'},
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            })
        }

        const malformedExceptions = [
            true,
            false,
            'urgent-release-blocker',
            ['urgent-release-blocker'],
            42,
            {},
            {category: 'routine-backlog', reason: 'want ticket', owner: 'tobiu'},
            {category: 'capacity-repair', reason: '', owner: 'tobiu'},
            {category: 'capacity-repair', reason: '   ', owner: 'tobiu'},
            {category: 'capacity-repair', reason: 'valid reason', owner: ''},
            {category: 'capacity-repair', reason: 'valid reason', owner: '   '},
            {category: 'capacity-repair', reason: 123, owner: 'tobiu'},
            {category: 'capacity-repair', reason: 'valid reason', owner: null}
        ];

        for (const bad of malformedExceptions) {
            const check   = validateAdmissionException(bad);
            const verdict = evaluateIssueStockAdmission({
                openIssues        : 10,
                openPullRequests  : 5,
                admissionException: bad,
                repo              : 'neomjs/neo'
            });

            expect(check.valid, JSON.stringify(bad)).toBe(false);
            expect(check.code).toBe('INVALID_ADMISSION_EXCEPTION');
            expect(verdict.admitted).toBe(false);
            expect(verdict.error).toBe('Invalid Admission Exception');
            expect(verdict.code).toBe('INVALID_ADMISSION_EXCEPTION');
            expect(verdict.admission.status).toBe('rejected-invalid-exception');
            expect(verdict.admission.enforcementBoundary).toBe(ENFORCEMENT_BOUNDARY)
        }
    });

    test('withRepoIssueAdmissionLock serializes same repo case-insensitively, isolates repos, and releases on errors', async () => {
        const events = [];
        const gate   = createDeferred();

        const first = withRepoIssueAdmissionLock('Neomjs/Neo', async () => {
            events.push('neo-1-start');
            await gate.promise;
            events.push('neo-1-end');
            throw new Error('boom')
        });

        const second = withRepoIssueAdmissionLock('neomjs/neo', async () => {
            events.push('neo-2-start');
            return 'second-ok'
        });

        const otherRepo = withRepoIssueAdmissionLock('neomjs/devindex', async () => {
            events.push('devindex-done');
            return 'devindex-ok'
        });

        expect(await otherRepo).toBe('devindex-ok');
        expect(events).toEqual(['neo-1-start', 'devindex-done']);

        gate.resolve();

        await expect(first).rejects.toThrow('boom');
        expect(await second).toBe('second-ok');
        expect(events).toEqual(['neo-1-start', 'devindex-done', 'neo-1-end', 'neo-2-start'])
    });
});

test.describe('IssueService.createIssue — live entry-point queue-stock admission replays', () => {
    let IssueService;
    let GraphqlService;
    let RepositoryService;
    let originalQuery;
    let originalRest;
    let originalGetViewerPermission;

    test.beforeAll(async () => {
        GraphqlService    = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        RepositoryService = (await import('../../../../../../ai/services/github-workflow/RepositoryService.mjs')).default;
        IssueService      = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;

        originalQuery               = GraphqlService.query.bind(GraphqlService);
        originalRest                = GraphqlService.rest.bind(GraphqlService);
        originalGetViewerPermission = RepositoryService.getViewerPermission.bind(RepositoryService);
    });

    test.afterEach(() => {
        GraphqlService.query                  = originalQuery;
        GraphqlService.rest                   = originalRest;
        RepositoryService.getViewerPermission = originalGetViewerPermission;
        resetRepoIssueAdmissionLocks()
    });

    test('queries GET_REPO_OPEN_STOCK separately (never REST /issues) and admits at 49/25', async () => {
        const queries   = [];
        const restCalls = [];

        GraphqlService.query = async (query, variables) => {
            queries.push({query, variables});
            return {
                repository: {
                    issues      : {totalCount: 49},
                    pullRequests: {totalCount: 25}
                }
            }
        };
        GraphqlService.rest = async (method, urlPath, payload) => {
            restCalls.push({method, urlPath, payload});
            return {number: 25001, html_url: 'https://github.com/neomjs/devindex/issues/25001'}
        };

        const result = await IssueService.createIssue({
            repo : 'devindex',
            title: 'Eligible at exact boundary'
        });

        expect(queries).toHaveLength(1);
        expect(queries[0].query).toBe(GET_REPO_OPEN_STOCK);
        expect(queries[0].query).toContain('issues(states: OPEN)');
        expect(queries[0].query).toContain('pullRequests(states: OPEN)');
        expect(queries[0].variables).toEqual({owner: 'neomjs', repo: 'devindex'});

        expect(restCalls).toHaveLength(1);
        expect(restCalls[0].method).toBe('POST');
        expect(restCalls[0].urlPath).toBe('/repos/neomjs/devindex/issues');

        expect(result).toMatchObject({
            issueNumber: 25001,
            url        : 'https://github.com/neomjs/devindex/issues/25001',
            admission  : {
                schemaVersion: ISSUE_STOCK_ADMISSION_SCHEMA_VERSION,
                status       : 'admitted',
                reasonCode   : 'stock-within-limits',
                repo         : 'neomjs/devindex',
                stock        : {
                    openIssues         : 49,
                    openPullRequests   : 25,
                    projectedOpenIssues: 50,
                    state              : 'green'
                },
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            }
        })
    });

    test('refuses all red boundary witnesses (51/25, 50/26, 95/39, 50/25, 49/26 incl. drafts) with zero REST POST or project attach', async () => {
        const witnesses = [
            {openIssues: 51, openPullRequests: 25, reasonCode: 'issues-ceiling-exceeded'},
            {openIssues: 50, openPullRequests: 26, reasonCode: 'issues-and-prs-ceiling-exceeded'},
            {openIssues: 95, openPullRequests: 39, reasonCode: 'issues-and-prs-ceiling-exceeded'},
            {openIssues: 50, openPullRequests: 25, reasonCode: 'projected-issues-ceiling-exceeded'},
            {openIssues: 49, openPullRequests: 26, reasonCode: 'prs-ceiling-exceeded'}
        ];

        RepositoryService.getViewerPermission = async () => ({permission: 'WRITE'});

        for (const witness of witnesses) {
            let restCalls    = 0;
            let otherQueries = 0;

            GraphqlService.query = async query => {
                if (query === GET_REPO_OPEN_STOCK) {
                    return {
                        repository: {
                            issues      : {totalCount: witness.openIssues},
                            pullRequests: {totalCount: witness.openPullRequests}
                        }
                    }
                }
                otherQueries++;
                throw new Error('unexpected downstream GraphQL query after refusal')
            };
            GraphqlService.rest = async () => {
                restCalls++;
                throw new Error('unexpected REST call after refusal')
            };

            const result = await IssueService.createIssue({
                title    : `Deferred ${witness.openIssues}/${witness.openPullRequests}`,
                assignees: ['@me'],
                projects : [{projectNumber: 12}]
            });

            expect(result.error).toBe('Queue Stock Admission Deferred');
            expect(result.code).toBe('QUEUE_PRESSURE_DEFERRED');
            expect(result.issueNumber).toBeUndefined();
            expect(result.admission).toMatchObject({
                status    : 'deferred',
                reasonCode: witness.reasonCode,
                stock     : {
                    openIssues         : witness.openIssues,
                    openPullRequests   : witness.openPullRequests,
                    projectedOpenIssues: witness.openIssues + 1,
                    state              : 'red'
                },
                enforcementBoundary: ENFORCEMENT_BOUNDARY
            });
            expect(restCalls).toBe(0);
            expect(otherQueries).toBe(0)
        }
    });

    test('fails closed with QUEUE_STOCK_UNKNOWN and zero REST POST when stock query rejects or is incomplete', async () => {
        const failureModes = [
            async () => { throw new Error('GitHub GraphQL timeout') },
            async () => ({repository: null}),
            async () => ({repository: {issues: {totalCount: 10}, pullRequests: {}}}),
            async () => ({repository: {issues: {totalCount: '10'}, pullRequests: {totalCount: 5}}})
        ];

        for (const queryImpl of failureModes) {
            let restCalls = 0;

            GraphqlService.query = queryImpl;
            GraphqlService.rest  = async () => {
                restCalls++;
                return {number: 1, html_url: 'https://github.com/neomjs/neo/issues/1'}
            };

            const result = await IssueService.createIssue({
                title   : 'Unknown telemetry test',
                projects: [{projectNumber: 12}]
            });

            expect(result.error).toBe('Queue Stock Telemetry Unavailable');
            expect(result.code).toBe('QUEUE_STOCK_UNKNOWN');
            expect(result.admission.status).toBe('held-unknown');
            expect(result.admission.stock.state).toBe('unknown');
            expect(result.admission.enforcementBoundary).toBe(ENFORCEMENT_BOUNDARY);
            expect(restCalls).toBe(0)
        }
    });

    test('admits all four valid named exceptions at 95/39 and under unknown telemetry, and rejects invalid exceptions before any I/O', async () => {
        for (const category of ADMISSION_EXCEPTION_CATEGORIES) {
            let postCalls = 0;

            GraphqlService.query = async () => ({
                repository: {
                    issues      : {totalCount: 95},
                    pullRequests: {totalCount: 39}
                }
            });
            GraphqlService.rest = async () => {
                postCalls++;
                return {number: 25100, html_url: 'https://github.com/neomjs/neo/issues/25100'}
            };

            const redResult = await IssueService.createIssue({
                title             : `Exception ${category}`,
                admissionException: {category, reason: '  critical defect evidence  ', owner: ' @tobiu '}
            });

            expect(postCalls).toBe(1);
            expect(redResult.issueNumber).toBe(25100);
            expect(redResult.admission).toMatchObject({
                status   : 'admitted-exception',
                blockedBy: 'issues-and-prs-ceiling-exceeded',
                stock    : {openIssues: 95, openPullRequests: 39, projectedOpenIssues: 96, state: 'red'},
                exception: {category, reason: 'critical defect evidence', owner: '@tobiu'}
            });

            GraphqlService.query = async () => { throw new Error('GraphQL 503') };

            const unknownResult = await IssueService.createIssue({
                title             : `Unknown exception ${category}`,
                admissionException: {category, reason: 'emergency fix', owner: 'neo-gemini-maryam'}
            });

            expect(postCalls).toBe(2);
            expect(unknownResult.issueNumber).toBe(25100);
            expect(unknownResult.admission).toMatchObject({
                status   : 'admitted-exception',
                stock    : {openIssues: null, openPullRequests: null, projectedOpenIssues: null, state: 'unknown', error: 'GraphQL 503'},
                exception: {category, reason: 'emergency fix', owner: 'neo-gemini-maryam'}
            })
        }

        let queryCalls      = 0;
        let restCalls       = 0;
        let permissionCalls = 0;

        GraphqlService.query                  = async () => { queryCalls++; return {} };
        GraphqlService.rest                   = async () => { restCalls++; return {} };
        RepositoryService.getViewerPermission = async () => { permissionCalls++; return {permission: 'WRITE'} };

        for (const invalidException of [
            true,
            {},
            {category: 'unlisted', reason: 'x', owner: 'y'},
            {category: 'capacity-repair', reason: '   ', owner: 'tobiu'},
            {category: 'capacity-repair', reason: 'fix', owner: ''}
        ]) {
            const refused = await IssueService.createIssue({
                title             : 'Bad exception',
                assignees         : ['@me'],
                projects          : [{projectNumber: 12}],
                admissionException: invalidException
            });

            expect(refused.error).toBe('Invalid Admission Exception');
            expect(refused.code).toBe('INVALID_ADMISSION_EXCEPTION');
            expect(refused.admission.enforcementBoundary).toBe(ENFORCEMENT_BOUNDARY)
        }

        expect(queryCalls).toBe(0);
        expect(restCalls).toBe(0);
        expect(permissionCalls).toBe(0)
    });

    test('concurrent IssueService.createIssue callers at 49/25 serialize so only the first succeeds and zero overshoot occurs', async () => {
        let   openIssues    = 49;
        let   postCount     = 0;
        const firstReadGate = createDeferred();

        GraphqlService.query = async (query, variables) => {
            expect(query).toBe(GET_REPO_OPEN_STOCK);
            expect(variables).toEqual({owner: 'neomjs', repo: 'neo'});

            const snapshot = openIssues;

            if (snapshot === 49) {
                await firstReadGate.promise
            }

            return {
                repository: {
                    issues      : {totalCount: snapshot},
                    pullRequests: {totalCount: 25}
                }
            }
        };
        GraphqlService.rest = async (method, urlPath, payload) => {
            expect(method).toBe('POST');
            expect(urlPath).toBe('/repos/neomjs/neo/issues');
            postCount++;
            openIssues++;
            return {
                number  : 25200 + postCount,
                html_url: `https://github.com/neomjs/neo/issues/${25200 + postCount}`,
                title   : payload.title
            }
        };

        const firstCall  = IssueService.createIssue({repo: 'neomjs/neo', title: 'Concurrent first'});
        const secondCall = IssueService.createIssue({repo: 'neomjs/neo', title: 'Concurrent second'});

        firstReadGate.resolve();

        const [firstResult, secondResult] = await Promise.all([firstCall, secondCall]);

        expect(postCount).toBe(1);
        expect(openIssues).toBe(50);

        expect(firstResult.issueNumber).toBe(25201);
        expect(firstResult.admission).toMatchObject({
            status: 'admitted',
            stock : {openIssues: 49, openPullRequests: 25, projectedOpenIssues: 50, state: 'green'}
        });

        expect(secondResult.code).toBe('QUEUE_PRESSURE_DEFERRED');
        expect(secondResult.issueNumber).toBeUndefined();
        expect(secondResult.admission).toMatchObject({
            status    : 'deferred',
            reasonCode: 'projected-issues-ceiling-exceeded',
            stock     : {openIssues: 50, openPullRequests: 25, projectedOpenIssues: 51, state: 'red'}
        })
    });

    test('releases the repository lock after a REST failure and does not block independent repositories', async () => {
        let   neoOpenIssues = 49;
        let   neoAttempts   = 0;
        const neoGate       = createDeferred();

        GraphqlService.query = async (query, variables) => {
            if (variables.repo === 'neo' && neoAttempts === 0) {
                await neoGate.promise
            }

            return {
                repository: {
                    issues      : {totalCount: variables.repo === 'neo' ? neoOpenIssues : 10},
                    pullRequests: {totalCount: 10}
                }
            }
        };
        GraphqlService.rest = async (method, urlPath) => {
            if (urlPath === '/repos/neomjs/neo/issues') {
                neoAttempts++;
                if (neoAttempts === 1) {
                    throw new Error('GitHub 500 transient error')
                }
                neoOpenIssues++;
                return {number: 25301, html_url: 'https://github.com/neomjs/neo/issues/25301'}
            }

            return {number: 99, html_url: 'https://github.com/neomjs/devindex/issues/99'}
        };

        const neoFailCall  = IssueService.createIssue({repo: 'neomjs/neo',      title: 'Neo fails on POST'});
        const neoFollowUp  = IssueService.createIssue({repo: 'neomjs/neo',      title: 'Neo succeeds after lock release'});
        const devindexCall = IssueService.createIssue({repo: 'neomjs/devindex', title: 'Independent repo'});

        // Independent repository completes while neomjs/neo is still holding its lock.
        const devindexResult = await devindexCall;
        expect(devindexResult.issueNumber).toBe(99);

        neoGate.resolve();

        const [failedResult, followUpResult] = await Promise.all([neoFailCall, neoFollowUp]);

        expect(failedResult.code).toBe('GITHUB_API_ERROR');
        expect(followUpResult.issueNumber).toBe(25301);
        expect(neoOpenIssues).toBe(50)
    });

    test('observes drain and restore cleanly across exact issue and PR boundaries', async () => {
        let openIssues       = 50;
        let openPullRequests = 25;
        let postCount        = 0;

        GraphqlService.query = async () => ({
            repository: {
                issues      : {totalCount: openIssues},
                pullRequests: {totalCount: openPullRequests}
            }
        });
        GraphqlService.rest = async () => {
            postCount++;
            openIssues++;
            return {number: 25400 + postCount, html_url: `https://github.com/neomjs/neo/issues/${25400 + postCount}`}
        };

        const blockedAt50 = await IssueService.createIssue({title: 'Blocked at 50/25'});
        expect(blockedAt50.code).toBe('QUEUE_PRESSURE_DEFERRED');
        expect(blockedAt50.admission.reasonCode).toBe('projected-issues-ceiling-exceeded');
        expect(postCount).toBe(0);

        openIssues = 49;
        const admittedAt49 = await IssueService.createIssue({title: 'Admitted after issue drain to 49/25'});
        expect(admittedAt49.issueNumber).toBe(25401);
        expect(admittedAt49.admission.status).toBe('admitted');
        expect(postCount).toBe(1);
        expect(openIssues).toBe(50);

        openIssues       = 49;
        openPullRequests = 26;
        const blockedByPrs = await IssueService.createIssue({title: 'Blocked when PRs hit 26'});
        expect(blockedByPrs.code).toBe('QUEUE_PRESSURE_DEFERRED');
        expect(blockedByPrs.admission.reasonCode).toBe('prs-ceiling-exceeded');
        expect(postCount).toBe(1);

        openPullRequests = 25;
        const restoredAfterPrDrain = await IssueService.createIssue({title: 'Restored after PR drain to 49/25'});
        expect(restoredAfterPrDrain.issueNumber).toBe(25402);
        expect(restoredAfterPrDrain.admission.status).toBe('admitted');
        expect(postCount).toBe(2)
    });

    test('OpenAPI Zod input/output schemas enforce structured admissionException and admit admission receipts', () => {
        const doc       = yaml.load(fs.readFileSync(path.join(repoRoot, 'ai/mcp/server/github-workflow/openapi.yaml'), 'utf8'));
        const op        = doc.paths['/issues'].post;
        const inputZod  = buildZodSchema(doc, op);
        const outputZod = buildOutputZodSchema(doc, op);

        const parsedValid = inputZod.parse({
            title             : 'Critical release blocker',
            admissionException: {
                category: 'urgent-release-blocker',
                reason  : 'blocks cut',
                owner   : 'tobiu'
            }
        });

        expect(parsedValid.admissionException).toEqual({
            category: 'urgent-release-blocker',
            reason  : 'blocks cut',
            owner   : 'tobiu'
        });

        expect(inputZod.safeParse({title: 'Bypass attempt', admissionException: true}).success).toBe(false);
        expect(inputZod.safeParse({
            title             : 'Unknown category',
            admissionException: {category: 'bypass', reason: 'x', owner: 'y'}
        }).success).toBe(false);
        expect(inputZod.safeParse({
            title             : 'Extra key',
            admissionException: {category: 'capacity-repair', reason: 'x', owner: 'y', force: true}
        }).success).toBe(false);

        const sampleAdmission = evaluateIssueStockAdmission({
            openIssues      : 49,
            openPullRequests: 25,
            repo            : 'neomjs/neo',
            observedAt      : '2026-12-26T04:30:00.000Z'
        }).admission;

        expect(() => outputZod.parse({
            issueNumber: 25500,
            url        : 'https://github.com/neomjs/neo/issues/25500',
            admission  : sampleAdmission
        })).not.toThrow();

        const sampleDeferred = evaluateIssueStockAdmission({
            openIssues      : 50,
            openPullRequests: 25,
            repo            : 'neomjs/neo',
            observedAt      : '2026-12-26T04:30:00.000Z'
        });

        expect(() => outputZod.parse({
            error    : sampleDeferred.error,
            message  : sampleDeferred.message,
            code     : sampleDeferred.code,
            admission: sampleDeferred.admission
        })).not.toThrow()
    });
});
