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
    GOVERNED_ISSUE_STOCK_CEILINGS,
    evaluateIssueStockAdmission,
    resolveIssueStockCeiling,
    validateAdmissionException
} from '../../../../../../ai/services/github-workflow/shared/issueStockAdmission.mjs';
import {GET_REPO_OPEN_STOCK}                  from '../../../../../../ai/services/github-workflow/queries/issueQueries.mjs';
import {buildOutputZodSchema, buildZodSchema} from '../../../../../../ai/mcp/validation/openApiValidator.mjs';

const
    __filename = fileURLToPath(import.meta.url),
    __dirname  = path.dirname(__filename),
    repoRoot   = path.resolve(__dirname, '../../../../../..');

test.describe('issueStockAdmission — pure governed-repo policy unit contract', () => {
    test('exports frozen governed ceiling table and exception categories with case-insensitive resolution', () => {
        expect(Object.isFrozen(GOVERNED_ISSUE_STOCK_CEILINGS)).toBe(true);
        expect(Object.isFrozen(GOVERNED_ISSUE_STOCK_CEILINGS['neomjs/neo'])).toBe(true);
        expect(GOVERNED_ISSUE_STOCK_CEILINGS).toEqual({
            'neomjs/neo': {maxOpenIssues: 50, maxOpenPullRequests: 25}
        });
        expect(ADMISSION_EXCEPTION_CATEGORIES).toEqual([
            'urgent-release-blocker',
            'capacity-repair',
            'outside-defect-report',
            'existing-correction'
        ]);

        expect(resolveIssueStockCeiling('neomjs', 'neo')).toEqual({maxOpenIssues: 50, maxOpenPullRequests: 25});
        expect(resolveIssueStockCeiling('NeoMJS', 'NEO')).toEqual({maxOpenIssues: 50, maxOpenPullRequests: 25});
        expect(resolveIssueStockCeiling('neomjs', 'devindex')).toBeNull();
        expect(resolveIssueStockCeiling('neomjs', 'neo-agent-brain')).toBeNull();
        expect(resolveIssueStockCeiling('external-org', 'app')).toBeNull();
        expect(resolveIssueStockCeiling('', 'neo')).toBeNull();
        expect(resolveIssueStockCeiling('neomjs', null)).toBeNull();

        const customCeilings = Object.freeze({
            'Acme/Widget': Object.freeze({maxOpenIssues: 10, maxOpenPullRequests: 4})
        });

        expect(resolveIssueStockCeiling('acme', 'widget', customCeilings)).toEqual({maxOpenIssues: 10, maxOpenPullRequests: 4});
        expect(resolveIssueStockCeiling('neomjs', 'neo', customCeilings)).toBeNull()
    });

    test('evaluates exact projected issue and PR boundaries (49/25, 50/25, 51/25, 49/26, 50/26, 95/39) and custom ceilings', () => {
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
                status    : 'admitted',
                reasonCode: 'stock-within-limits',
                repo      : 'neomjs/neo',
                observedAt,
                stock     : {
                    openIssues         : 49,
                    openPullRequests   : 25,
                    projectedOpenIssues: 50,
                    state              : 'green'
                }
            }
        });
        expect('schemaVersion' in greenEdge.admission).toBe(false);
        expect('thresholds' in greenEdge.admission).toBe(false);
        expect('enforcementBoundary' in greenEdge.admission).toBe(false);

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
            expect(verdict.message).toContain('Direct gh CLI and browser UI writes are not enforced');
            expect(verdict.admission).toEqual({
                status    : 'deferred',
                reasonCode: witness.expectedReason,
                repo      : 'neomjs/neo',
                observedAt,
                stock     : {
                    openIssues         : witness.openIssues,
                    openPullRequests   : witness.openPullRequests,
                    projectedOpenIssues: witness.projected,
                    state              : 'red'
                }
            })
        }

        const customCeiling = {maxOpenIssues: 10, maxOpenPullRequests: 4};

        expect(evaluateIssueStockAdmission({
            openIssues      : 9,
            openPullRequests: 4,
            repo            : 'acme/widget',
            ceiling         : customCeiling,
            observedAt
        }).admitted).toBe(true);

        const customDeferred = evaluateIssueStockAdmission({
            openIssues      : 10,
            openPullRequests: 4,
            repo            : 'acme/widget',
            ceiling         : customCeiling,
            observedAt
        });

        expect(customDeferred.admitted).toBe(false);
        expect(customDeferred.admission.reasonCode).toBe('projected-issues-ceiling-exceeded');
        expect(customDeferred.message).toContain('ceiling 10');
        expect(customDeferred.message).toContain('ceiling 4')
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
            expect(verdict.admission.stock.error.length).toBeGreaterThan(0)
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
                status    : 'admitted-exception',
                reasonCode: 'named-exception',
                blockedBy : 'issues-and-prs-ceiling-exceeded',
                stock     : {openIssues: 95, openPullRequests: 39, projectedOpenIssues: 96, state: 'red'},
                exception : {category, reason: 'blocks release cut', owner: 'neo-gemini-maryam'}
            });

            const unknownAdmitted = evaluateIssueStockAdmission({
                stockError        : 'GraphQL 502',
                admissionException: {category, reason: 'urgent recovery', owner: 'tobiu'},
                repo              : 'neomjs/neo',
                observedAt        : '2026-12-26T04:30:00.000Z'
            });

            expect(unknownAdmitted.admitted).toBe(true);
            expect(unknownAdmitted.admission).toMatchObject({
                status    : 'admitted-exception',
                reasonCode: 'named-exception',
                stock     : {openIssues: null, openPullRequests: null, projectedOpenIssues: null, state: 'unknown', error: 'GraphQL 502'},
                exception : {category, reason: 'urgent recovery', owner: 'tobiu'}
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
            expect(verdict.admission.status).toBe('rejected-invalid-exception')
        }
    });
});

test.describe('IssueService.createIssue — governed vs ungoverned queue-stock admission replays', () => {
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
        RepositoryService.getViewerPermission = originalGetViewerPermission
    });

    test('ungoverned repositories skip admissionException validation and GET_REPO_OPEN_STOCK completely', async () => {
        const restCalls = [];
        let   queries   = 0;

        GraphqlService.query = async () => {
            queries++;
            throw new Error('GET_REPO_OPEN_STOCK must not run for ungoverned repositories')
        };
        GraphqlService.rest = async (method, urlPath, payload) => {
            restCalls.push({method, urlPath, payload});
            return {number: 77, html_url: `https://github.com${urlPath.replace('/repos', '')}/77`}
        };

        for (const repo of ['devindex', 'neo-agent-brain', 'external-org/my-app']) {
            const result = await IssueService.createIssue({
                repo,
                title             : `Ungoverned ${repo}`,
                admissionException: true
            });

            expect(result.error, repo).toBeUndefined();
            expect(result.issueNumber, repo).toBe(77);
            expect(result.admission, repo).toBeUndefined()
        }

        expect(queries).toBe(0);
        expect(restCalls.map(call => call.urlPath)).toEqual([
            '/repos/neomjs/devindex/issues',
            '/repos/neomjs/neo-agent-brain/issues',
            '/repos/external-org/my-app/issues'
        ])
    });

    test('governed neomjs/neo queries GET_REPO_OPEN_STOCK separately and admits at 49/25', async () => {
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
            return {number: 25001, html_url: 'https://github.com/neomjs/neo/issues/25001'}
        };

        const result = await IssueService.createIssue({
            repo : 'neomjs/neo',
            title: 'Eligible at exact boundary'
        });

        expect(queries).toHaveLength(1);
        expect(queries[0].query).toBe(GET_REPO_OPEN_STOCK);
        expect(queries[0].query).toContain('issues(states: OPEN)');
        expect(queries[0].query).toContain('pullRequests(states: OPEN)');
        expect(queries[0].variables).toEqual({owner: 'neomjs', repo: 'neo'});

        expect(restCalls).toHaveLength(1);
        expect(restCalls[0].method).toBe('POST');
        expect(restCalls[0].urlPath).toBe('/repos/neomjs/neo/issues');

        expect(result).toMatchObject({
            issueNumber: 25001,
            url        : 'https://github.com/neomjs/neo/issues/25001',
            admission  : {
                status    : 'admitted',
                reasonCode: 'stock-within-limits',
                repo      : 'neomjs/neo',
                stock     : {
                    openIssues         : 49,
                    openPullRequests   : 25,
                    projectedOpenIssues: 50,
                    state              : 'green'
                }
            }
        });
        expect(result.admission.schemaVersion).toBeUndefined();
        expect(result.admission.thresholds).toBeUndefined();
        expect(result.admission.enforcementBoundary).toBeUndefined()
    });

    test('custom ceilings enforce exact check order: admissionException -> permission -> GET_REPO_OPEN_STOCK -> evaluate -> REST POST', async () => {
        const ceilings = {'acme/widget': {maxOpenIssues: 3, maxOpenPullRequests: 2}};
        const steps    = [];

        RepositoryService.getViewerPermission = async () => {
            steps.push('permission');
            return {permission: 'READ'}
        };
        GraphqlService.query = async () => {
            steps.push('stock');
            return {repository: {issues: {totalCount: 2}, pullRequests: {totalCount: 2}}}
        };
        GraphqlService.rest = async () => {
            steps.push('post');
            return {number: 12, html_url: 'https://github.com/acme/widget/issues/12'}
        };

        // 1. Invalid admissionException fails before permission or stock query.
        const badEx = await IssueService.createIssue({
            repo              : 'acme/widget',
            title             : 'Bad exception first',
            assignees         : ['alice'],
            admissionException: true
        }, {ceilings});

        expect(badEx.code).toBe('INVALID_ADMISSION_EXCEPTION');
        expect(steps).toEqual([]);

        // 2. Permission failure stops before GraphQL stock query.
        const forbidden = await IssueService.createIssue({
            repo     : 'acme/widget',
            title    : 'No write perm',
            assignees: ['alice']
        }, {ceilings});

        expect(forbidden.code).toBe('FORBIDDEN');
        expect(steps).toEqual(['permission']);

        // 3. With WRITE permission, stock query runs before REST POST under custom ceiling.
        steps.length                          = 0;
        RepositoryService.getViewerPermission = async () => {
            steps.push('permission');
            return {permission: 'WRITE'}
        };

        const admitted = await IssueService.createIssue({
            repo     : 'acme/widget',
            title    : 'Admitted at custom boundary 2/2',
            assignees: ['alice']
        }, {ceilings});

        expect(admitted.issueNumber).toBe(12);
        expect(admitted.admission.status).toBe('admitted');
        expect(steps).toEqual(['permission', 'stock', 'post']);

        // 4. Custom ceiling defers at 3/2 (projected 4 > 3) with zero REST POST.
        steps.length         = 0;
        GraphqlService.query = async () => {
            steps.push('stock');
            return {repository: {issues: {totalCount: 3}, pullRequests: {totalCount: 2}}}
        };

        const deferred = await IssueService.createIssue({
            repo     : 'acme/widget',
            title    : 'Deferred at custom boundary 3/2',
            assignees: ['alice']
        }, {ceilings});

        expect(deferred.code).toBe('QUEUE_PRESSURE_DEFERRED');
        expect(deferred.admission.reasonCode).toBe('projected-issues-ceiling-exceeded');
        expect(steps).toEqual(['permission', 'stock'])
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
                }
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
            expect(refused.code).toBe('INVALID_ADMISSION_EXCEPTION')
        }

        expect(queryCalls).toBe(0);
        expect(restCalls).toBe(0);
        expect(permissionCalls).toBe(0)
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

    test('OpenAPI Zod input/output schemas enforce structured admissionException and admit governed/ungoverned responses', () => {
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

        expect(() => outputZod.parse({
            issueNumber: 77,
            url        : 'https://github.com/neomjs/devindex/issues/77'
        })).not.toThrow();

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
