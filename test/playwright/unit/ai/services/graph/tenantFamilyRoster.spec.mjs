import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'TenantFamilyRosterTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import http           from 'node:http';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import                'neo.mjs/src/manager/Instance.mjs';
import {
    createTenantFamilyResolver,
    parseBoundSelfIdKey,
    readTenantFamilyRosterSource,
    validateTenantFamilyRoster
} from '../../../../../../ai/services/graph/tenantFamilyRoster.mjs';
import {projectOpenWork}                     from '../../../../../../ai/services/fleet/fleetOpenWorkSource.mjs';
import {createAdmittedPublishFamilyResolver} from '../../../../../../ai/services/fleet/publishExecutor.mjs';
import {normalizePullRequest}                from '../../../../../../ai/services/fleet/openWorkReducer.mjs';
import RequestContextService                 from '../../../../../../ai/mcp/server/shared/services/RequestContextService.mjs';

const
    API  = 'https://api.github.com',
    HEAD = 'a'.repeat(40),
    iso  = hour => `2026-07-29T${String(hour).padStart(2, '0')}:00:00.000Z`,
    ms   = hour => Date.parse(iso(hour));

function makeRosterSource(seats) {
    return {state: 'available', roster: {version: 1, seats}};
}

test.describe('Option D tenant-roster family API (#2420)', () => {
    test('AC-1: reads validated tenant roster JSON from disk and rejects malformed rosters without hardcoded fallbacks', () => {
        const tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-tenant-roster-'));
        const rosterPath = path.join(tmpDir, 'tenant-family-roster.json');
        try {
            // Unconfigured path returns bounded unavailability
            expect(readTenantFamilyRosterSource({rosterPath: ''})).toMatchObject({
                state: 'unavailable',
                code : 'tenant-roster-unconfigured'
            });

            // Missing file returns tenant-roster-missing
            expect(readTenantFamilyRosterSource({rosterPath})).toMatchObject({
                state: 'unavailable',
                code : 'tenant-roster-missing'
            });

            // Valid operator-owned JSON file loads cleanly
            const doc = {
                version: 1,
                seats  : [
                    {
                        identityId     : '@tenant-seat-alpha',
                        provider       : 'github',
                        providerBaseUrl: API,
                        providerUserId : '10001',
                        login          : 'tenant-seat-alpha',
                        formerLogins   : ['tenant-seat-old'],
                        initialFamily  : 'gemini',
                        initialSince   : iso(0)
                    }
                ]
            };
            fs.writeFileSync(rosterPath, JSON.stringify(doc, null, 2));

            const loaded   = readTenantFamilyRosterSource({rosterPath});
            const resolver = createTenantFamilyResolver({source: loaded, providerBaseUrl: API, observedAt: ms(5)});

            expect(loaded.state).toBe('available');
            expect(resolver.current('@tenant-seat-alpha')).toMatchObject({
                status    : 'classified',
                family    : 'gemini',
                classified: true,
                source    : 'tenant-roster'
            });
            // Product-code identityRoots logins are NEVER implicitly resolved when absent from tenant config
            expect(resolver.current('@neo-opus-ada')).toMatchObject({
                status         : 'unknown',
                family         : null,
                explicitUnknown: false,
                reason         : 'seat-absent',
                classified     : false
            });

            // Malformed JSON / schema fails closed
            fs.writeFileSync(rosterPath, JSON.stringify({
                version: 1,
                seats  : [
                    {identityId: '@dup-a', providerUserId: '1', initialFamily: 'gpt'},
                    {identityId: '@dup-b', providerUserId: '1', initialFamily: 'claude'}
                ]
            }));
            expect(readTenantFamilyRosterSource({rosterPath})).toMatchObject({
                state: 'unavailable',
                code : 'tenant-roster-invalid'
            });

            expect(() => validateTenantFamilyRoster({version: 2, seats: []})).toThrow();
            expect(() => validateTenantFamilyRoster({
                version: 1,
                seats  : [{
                    identityId    : '@bad-rot',
                    providerUserId: '2',
                    initialFamily : 'gpt',
                    initialSince  : ms(5),
                    rotations     : [{id: 'r1', effectiveAt: ms(5), family: 'claude'}]
                }]
            })).toThrow();
            expect(() => validateTenantFamilyRoster({
                version: 1,
                seats  : [{
                    identityId    : '@bad-corr',
                    providerUserId: '3',
                    initialFamily : 'gpt',
                    corrections   : [{id: 'c1', targetId: 'missing-segment', family: 'gemini'}]
                }]
            })).toThrow();

            // GitHub providerUserId enforces the same canonical positive-decimal domain as actor parsing
            const numericAndCanonicalRaw = {
                version: 1,
                seats  : [
                    {identityId: '@num-seat', providerUserId: 123, initialFamily: 'gpt'},
                    {identityId: '@str-seat', providerUserId: '456', initialFamily: 'claude'}
                ]
            };
            expect(validateTenantFamilyRoster(numericAndCanonicalRaw).seats.map(s => s.providerUserId)).toEqual(['123', '456']);
            const idResolver = createTenantFamilyResolver({
                source    : {state: 'available', roster: numericAndCanonicalRaw},
                observedAt: ms(5)
            });
            expect(idResolver.current({databaseId: 123, login: 'num-seat'}).family).toBe('gpt');
            expect(idResolver.current({databaseId: '456', login: 'str-seat'}).family).toBe('claude');
            expect(idResolver.current({databaseId: '00123', login: 'num-seat'})).toMatchObject({
                status: 'unknown', reason: 'actor-unbound', classified: false
            });

            for (const badId of ['00123', '0', 0, -5, '-5', ' 123', '123 ', '12.3', 12.3, 'abc', '']) {
                expect(() => validateTenantFamilyRoster({
                    version: 1,
                    seats  : [{identityId: '@bad-gh-id', provider: 'github', providerUserId: badId, initialFamily: 'gpt'}]
                }), `should reject malformed GitHub providerUserId ${JSON.stringify(badId)}`).toThrow();
            }

            // Reject duplicate canonical spellings (numeric 123 vs string '123') before classification
            expect(() => validateTenantFamilyRoster({
                version: 1,
                seats  : [
                    {identityId: '@dup-num', providerUserId: 123, initialFamily: 'gpt'},
                    {identityId: '@dup-str', providerUserId: '123', initialFamily: 'claude'}
                ]
            })).toThrow(/Duplicate seat/);
            const invalidResolver = createTenantFamilyResolver({
                source: makeRosterSource([
                    {identityId: '@leading-zero', providerUserId: '00123', initialFamily: 'gpt'},
                    {identityId: '@canonical', providerUserId: '123', initialFamily: 'claude'}
                ]),
                observedAt: ms(5)
            });
            expect(invalidResolver.sourceState).toBe('unavailable');
            expect(invalidResolver.code).toBe('tenant-roster-invalid');
            expect(invalidResolver.classifyIdentity('@leading-zero')).toMatchObject({
                status: 'unavailable', family: null, code: 'tenant-roster-invalid'
            });
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test('AC-2 Replay 1: renamed seat preserves history by stable providerUserId while reused old login cannot steal it', () => {
        const resolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {
                    identityId    : '@neo-gemini-julia',
                    providerUserId: '101',
                    login         : 'neo-gemini-julia',
                    formerLogins  : ['neo-gemini-pro'],
                    initialFamily : 'gemini',
                    initialSince  : ms(0)
                }
            ]),
            providerBaseUrl: API,
            observedAt     : ms(10)
        });

        // Stable providerUserId matches under both current and former login
        expect(resolver.asOf({databaseId: 101, login: 'neo-gemini-julia'}, ms(8))).toMatchObject({
            status: 'classified', family: 'gemini', identityId: '@neo-gemini-julia'
        });
        expect(resolver.asOf({databaseId: 101, login: 'neo-gemini-pro'}, ms(2))).toMatchObject({
            status: 'classified', family: 'gemini', identityId: '@neo-gemini-julia'
        });

        // A different account reusing the old login NEVER inherits history
        expect(resolver.asOf({databaseId: 999, login: 'neo-gemini-pro'}, ms(8))).toMatchObject({
            status: 'unknown', family: null, reason: 'seat-absent', classified: false
        });

        // Live classifyIdentity NEVER inherits a prior owner's family through formerLogins, even when unrostered
        expect(resolver.classifyIdentity('@neo-gemini-pro', ms(8))).toMatchObject({
            status: 'unknown', family: null, reason: 'seat-absent', code: 'family-seat-absent', classified: false
        });
        expect(resolver.classifyIdentity('@neo-gemini-julia', ms(8))).toMatchObject({
            status: 'classified', family: 'gemini', identityId: '@neo-gemini-julia'
        });

        // Explicit historical alias lookup stays cleanly separated from live identity classification
        expect(resolver.lookupHistoricalAlias('@neo-gemini-pro', ms(2))).toMatchObject({
            status: 'classified', family: 'gemini', identityId: '@neo-gemini-julia', providerUserId: '101', matchedBy: 'former-login'
        });
        expect(resolver.intervalUnion({databaseId: 101, login: 'neo-gemini-pro'}, ms(0), ms(8))).toMatchObject({
            status: 'classified', families: ['gemini'], identityId: '@neo-gemini-julia'
        });

        // Once a new rostered seat owns the old login, live lookup resolves the new owner and historical alias fails closed
        const reusedResolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {
                    identityId    : '@neo-gemini-julia',
                    providerUserId: '101',
                    login         : 'neo-gemini-julia',
                    formerLogins  : ['neo-gemini-pro'],
                    initialFamily : 'gemini',
                    initialSince  : ms(0)
                },
                {
                    identityId    : '@neo-gemini-pro',
                    providerUserId: '999',
                    login         : 'neo-gemini-pro',
                    initialFamily : 'unknown',
                    initialSince  : ms(5)
                }
            ]),
            providerBaseUrl: API,
            observedAt     : ms(10)
        });
        expect(reusedResolver.classifyIdentity('@neo-gemini-pro', ms(8))).toMatchObject({
            status         : 'unknown',
            family         : 'unknown',
            explicitUnknown: true,
            reason         : 'explicit-unknown',
            identityId     : '@neo-gemini-pro'
        });
        expect(reusedResolver.lookupHistoricalAlias('@neo-gemini-pro', ms(2))).toMatchObject({
            status: 'unknown', family: null, reason: 'alias-reclaimed', code: 'family-alias-reclaimed'
        });
    });

    test('AC-2 Replay 2: post-founding arrival, absent seat, and explicitly unknown bound seat return stated reasons', () => {
        const resolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {
                    identityId    : '@late-arrival',
                    providerUserId: '201',
                    initialFamily : 'gemini',
                    initialSince  : ms(5)
                },
                {
                    identityId    : '@preview-seat',
                    providerUserId: '202',
                    initialFamily : 'unknown',
                    initialSince  : ms(0)
                }
            ]),
            providerBaseUrl: API,
            observedAt     : ms(10)
        });

        // Before initialSince
        expect(resolver.asOf({databaseId: 201, login: 'late-arrival'}, ms(4))).toMatchObject({
            status: 'unknown', family: null, explicitUnknown: false, reason: 'before-initial-since', classified: false
        });
        // At and after initialSince
        expect(resolver.asOf({databaseId: 201, login: 'late-arrival'}, ms(5))).toMatchObject({
            status: 'classified', family: 'gemini', classified: true
        });
        // Absent seat
        expect(resolver.asOf({databaseId: 404, login: 'absent-seat'}, ms(8))).toMatchObject({
            status: 'unknown', family: null, explicitUnknown: false, reason: 'seat-absent', classified: false
        });
        // Explicitly unclassified bound seat
        expect(resolver.asOf({databaseId: 202, login: 'preview-seat'}, ms(8))).toMatchObject({
            status: 'unknown', family: 'unknown', explicitUnknown: true, reason: 'explicit-unknown', classified: false
        });
    });

    test('AC-2 Replay 3: reviewer switching after requesting changes preserves historical RC family charging', () => {
        const resolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {
                    identityId    : '@rotating-reviewer',
                    providerUserId: '301',
                    initialFamily : 'claude',
                    initialSince  : ms(0),
                    rotations     : [
                        {id: 'rot-to-gemini', effectiveAt: ms(5), family: 'gemini'}
                    ]
                }
            ]),
            providerBaseUrl: API,
            observedAt     : ms(8)
        });

        const priorRc = {state: 'CHANGES_REQUESTED', author: {__typename: 'User', databaseId: 301, login: 'rotating-reviewer'}, submittedAt: iso(2)};
        expect(resolver.asOf({databaseId: 301, login: 'rotating-reviewer'}, ms(2)).family).toBe('claude');
        expect(resolver.current({databaseId: 301, login: 'rotating-reviewer'}).family).toBe('gemini');
        expect(resolver.classifyReviewer(priorRc).family).toBe('claude');
        expect(resolver.groupReviews([priorRc]).byFamily).toEqual({claude: 1});
    });

    test('AC-2 Replay 4: A -> B -> A author interval union captures intermediate family and rejects same-family approval', () => {
        const resolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {
                    identityId    : '@author-aba',
                    providerUserId: '401',
                    initialFamily : 'gpt',
                    initialSince  : ms(0),
                    rotations     : [
                        {id: 'rot-b', effectiveAt: ms(3), family: 'claude'},
                        {id: 'rot-a', effectiveAt: ms(6), family: 'gpt'}
                    ]
                },
                {
                    identityId    : '@rev-claude',
                    providerUserId: '402',
                    initialFamily : 'claude',
                    initialSince  : ms(0)
                },
                {
                    identityId    : '@rev-gemini',
                    providerUserId: '403',
                    initialFamily : 'gemini',
                    initialSince  : ms(0)
                }
            ]),
            providerBaseUrl: API,
            observedAt     : ms(8)
        });

        expect(resolver.intervalUnion({databaseId: 401, login: 'author-aba'}, ms(1), ms(8))).toMatchObject({
            status  : 'classified',
            families: ['claude', 'gpt']
        });

        const basePr = {
            author           : {__typename: 'User', databaseId: 401, login: 'author-aba'},
            authorAssociation: 'MEMBER',
            createdAt        : iso(1),
            headRefOid       : HEAD,
            body             : 'Authored by Author (@author-aba).'
        };
        expect(parseBoundSelfIdKey(basePr.body)).toBe('@author-aba');

        const claudeApproval = resolver.resolveVerdict({
            ...basePr,
            reviews: [{state: 'APPROVED', author: {__typename: 'User', databaseId: 402, login: 'rev-claude'}, submittedAt: iso(7), commit: {oid: HEAD}}]
        });
        expect(claudeApproval).toMatchObject({qualified: true, authorFamilies: ['claude', 'gpt'], crossFamily: false});

        const geminiApproval = resolver.resolveVerdict({
            ...basePr,
            reviews: [{state: 'APPROVED', author: {__typename: 'User', databaseId: 403, login: 'rev-gemini'}, submittedAt: iso(7), commit: {oid: HEAD}}]
        });
        expect(geminiApproval).toMatchObject({qualified: true, authorFamilies: ['claude', 'gpt'], crossFamily: true});
    });

    test('AC-2 Replay 5: retroactive correction after two reviews rewrites both historical reviews without altering later rotations', () => {
        const resolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {
                    identityId     : '@corrected-reviewer',
                    providerUserId : '501',
                    initialFamily  : 'gpt',
                    initialSince   : ms(0),
                    initialFamilyId: 'init',
                    rotations      : [
                        {id: 'rot-later', effectiveAt: ms(6), family: 'claude'}
                    ],
                    corrections    : [
                        {id: 'corr-1', targetId: 'init', family: 'gemini', reason: 'mis-recorded initial family'}
                    ]
                }
            ]),
            providerBaseUrl: API,
            observedAt     : ms(9)
        });

        const review1 = {state: 'CHANGES_REQUESTED', author: {__typename: 'User', databaseId: 501, login: 'corrected-reviewer'}, submittedAt: iso(2)};
        const review2 = {state: 'CHANGES_REQUESTED', author: {__typename: 'User', databaseId: 501, login: 'corrected-reviewer'}, submittedAt: iso(4)};
        const review3 = {state: 'CHANGES_REQUESTED', author: {__typename: 'User', databaseId: 501, login: 'corrected-reviewer'}, submittedAt: iso(7)};

        expect(resolver.classifyReviewer(review1).family).toBe('gemini');
        expect(resolver.classifyReviewer(review2).family).toBe('gemini');
        expect(resolver.classifyReviewer(review3).family).toBe('claude');
        expect(resolver.groupReviews([review1, review2, review3]).byFamily).toEqual({gemini: 2, claude: 1});
    });

    test('AC-4: 3-way OQ1 replay on the same approved outside head preserves unavailable vs explicit-unknown vs known family', () => {
        const
            nowMs    = ms(10),
            approval = {id: 'PRR_24258', state: 'APPROVED', author: {id: 'U_REV1', __typename: 'User', databaseId: 601, login: 'neo-reviewer-one'}, submittedAt: iso(9), commit: {oid: HEAD}},
            row      = normalizePullRequest({
                id                      : 'PR_24258',
                repository              : {nameWithOwner: 'neomjs/neo'},
                number                  : 24258,
                title                   : 'fix(slider): disclosed gpt outside contribution',
                url                     : 'https://github.com/neomjs/neo/pull/24258',
                isDraft                 : false,
                baseRefName             : 'dev',
                headRefOid              : HEAD,
                mergeable               : 'MERGEABLE',
                mergeStateStatus        : 'CLEAN',
                reviewDecision          : 'APPROVED',
                author                  : {id: 'U_OUT', __typename: 'User', databaseId: 9001, login: 'outside-contributor'},
                authorAssociation       : 'FIRST_TIME_CONTRIBUTOR',
                body                    : 'Built with GPT-5.4 Codex.',
                commits                 : {totalCount: 1, nodes: [{commit: {oid: HEAD, message: 'fix: slider', author: {user: {databaseId: 9001, login: 'outside-contributor'}}, statusCheckRollup: {state: 'SUCCESS'}}}]},
                comments                : {nodes: [], pageInfo: {hasNextPage: false}},
                latestReviews           : {nodes: [approval], pageInfo: {hasNextPage: false}},
                latestOpinionatedReviews: {nodes: [approval], pageInfo: {hasNextPage: false}},
                timelineItems           : {nodes: [], pageInfo: {hasPreviousPage: false, hasNextPage: false}},
                reviewRequests          : {nodes: [], pageInfo: {hasNextPage: false}},
                closingIssuesReferences : {nodes: [], pageInfo: {hasNextPage: false}}
            }, {complete: () => true, byName: () => null, byLogin: login => login === 'neo-reviewer-one' ? '@neo-reviewer-one' : null}, {apiBase: API}),
            normalizedRow = {
                ...row,
                observedAt   : iso(10),
                outsideRepair: {state: 'complete', head: HEAD, repairSeats: [], repairAuthorIds: [], repairAuthorFamilies: [], code: null}
            },
            state = {
                observedAt: iso(10),
                coverage  : 'complete',
                reason    : null,
                detail    : null,
                snapshot  : {rows: {'neomjs/neo#24258': normalizedRow}}
            };

        // Way 1: unavailable family source -> visible & flagged unverifiable in awaitingMerge
        const unavailableResolver = createTenantFamilyResolver({
            source    : {state: 'unavailable', code: 'tenant-roster-unconfigured'},
            observedAt: nowMs
        });
        const way1 = projectOpenWork(state, {now: () => nowMs, familyResolver: unavailableResolver});
        expect(way1.coverage).toBe('partial');
        expect(way1.awaitingMerge).toHaveLength(1);
        expect(way1.awaitingMerge[0].familyVerification).toBe('unverifiable');

        // Way 1b: healthy roster missing this reviewer -> still incomplete evidence, visible & flagged unverifiable
        const partialResolver = createTenantFamilyResolver({
            source    : makeRosterSource([{identityId: '@other-seat', providerUserId: '699', initialFamily: 'gemini'}]),
            observedAt: nowMs
        });
        const way1b = projectOpenWork(state, {now: () => nowMs, familyResolver: partialResolver});
        expect(way1b.coverage).toBe('partial');
        expect(way1b.awaitingMerge).toHaveLength(1);
        expect(way1b.awaitingMerge[0].familyVerification).toBe('unverifiable');

        // Way 2: bound seat explicitly classified as 'unknown' -> excluded under OQ1
        const explicitUnknownResolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {identityId: '@neo-reviewer-one', providerUserId: '601', initialFamily: 'unknown'}
            ]),
            observedAt: nowMs
        });
        const way2 = projectOpenWork(state, {now: () => nowMs, familyResolver: explicitUnknownResolver});
        expect(way2.coverage).toBe('complete');
        expect(way2.awaitingMerge).toEqual([]);

        // Way 3: known independent family ('claude' != disclosed 'gpt') -> verified operator merge
        const independentResolver = createTenantFamilyResolver({
            source: makeRosterSource([
                {identityId: '@neo-reviewer-one', providerUserId: '601', initialFamily: 'claude'}
            ]),
            observedAt: nowMs
        });
        const way3 = projectOpenWork(state, {now: () => nowMs, familyResolver: independentResolver});
        expect(way3.coverage).toBe('complete');
        expect(way3.awaitingMerge).toHaveLength(1);
        expect(way3.awaitingMerge[0].holder).toMatchObject({role: 'operator', kind: 'merge'});
        expect(way3.awaitingMerge[0].familyVerification).toBeUndefined();
    });

    test('AC-3: known pair vs unresolved pair across MailboxService, WakeSubscriptionService, and publishExecutor', async () => {
        const
            GraphService            = (await import('../../../../../../ai/services/memory-core/GraphService.mjs')).default,
            MailboxService          = (await import('../../../../../../ai/services/memory-core/MailboxService.mjs')).default,
            PermissionService       = (await import('../../../../../../ai/services/memory-core/PermissionService.mjs')).default,
            WakeSubscriptionService = (await import('../../../../../../ai/services/memory-core/WakeSubscriptionService.mjs')).default;

        await GraphService.ready();
        const
            origMailboxReader = MailboxService.familySourceReader,
            origWakeReader    = WakeSubscriptionService.familySourceReader,
            rosterSource      = makeRosterSource([
                {identityId: '@optd-gemini', providerUserId: '701', formerLogins: ['optd-reused-old'], initialFamily: 'gemini', initialSince: 0},
                {identityId: '@optd-claude', providerUserId: '702', initialFamily: 'claude', initialSince: 0},
                {identityId: '@optd-unknown', providerUserId: '703', initialFamily: 'unknown', initialSince: 0}
            ]);

        try {
            // Seed human operator and AgentIdentity nodes (including auto-provisioned unrostered @optd-reused-old)
            GraphService.upsertNode({
                id        : '@tobiu',
                type      : 'AgentIdentity',
                name      : 'Tobi',
                properties: {accountType: 'human', displayName: 'Tobi'}
            });
            for (const id of ['@optd-gemini', '@optd-claude', '@optd-unknown', '@optd-absent', '@optd-reused-old']) {
                GraphService.upsertNode({
                    id,
                    type      : 'AgentIdentity',
                    name      : id,
                    properties: {accountType: 'agent', participationStatus: 'active', displayName: id}
                });
            }
            for (const target of ['@optd-claude', '@optd-absent', '@optd-reused-old']) {
                await RequestContextService.run({agentIdentityNodeId: target}, () =>
                    PermissionService.grantPermission({to: '@optd-gemini', scope: 'CAN_REPLY_TO'})
                );
            }
            await RequestContextService.run({agentIdentityNodeId: '@optd-gemini'}, () =>
                PermissionService.grantPermission({to: '@optd-claude', scope: 'CAN_REPLY_TO'})
            );

            // 1. MailboxService: known cross-family pair passes, unresolved & unrostered reused-login fail closed
            MailboxService.familySourceReader = () => rosterSource;

            // Family alias routes unambiguously to @optd-gemini; unrostered @optd-reused-old never inherits gemini
            const routedGemini = await RequestContextService.run({agentIdentityNodeId: '@optd-claude'}, () =>
                MailboxService.addMessage({to: 'AGENT:gemini', subject: 'reused login guard', body: 'routes only to active owner'})
            );
            expect(GraphService.db.nodes.get(routedGemini.messageId).properties.to).toBe('@optd-gemini');

            const payload = {
                schemaVersion: 1, channel: 'x', account: '@neomjs',
                text         : 'Option D known pair test', media: [],
                hypothesis   : 'Verifies tenant-roster attestation.',
                format       : 'post', inReplyTo: null
            };
            const digest = MailboxService.computePublishRevisionDigest(payload);

            const revKnown = await RequestContextService.run({agentIdentityNodeId: '@optd-claude'}, () =>
                MailboxService.addMessage({to: '@tobiu', subject: 'review ok', body: `LGTM ${digest}`})
            );
            const revUnresolved = await RequestContextService.run({agentIdentityNodeId: '@optd-absent'}, () =>
                MailboxService.addMessage({to: '@tobiu', subject: 'review ok', body: `LGTM ${digest}`})
            );
            const revReusedOld = await RequestContextService.run({agentIdentityNodeId: '@optd-reused-old'}, () =>
                MailboxService.addMessage({to: '@tobiu', subject: 'review ok', body: `LGTM ${digest}`})
            );

            const admitted = await RequestContextService.run({agentIdentityNodeId: '@optd-gemini'}, () =>
                MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : 'publish known pair',
                    body          : 'known pair',
                    requestPublish: {...payload, attestation: {reviewerMessageId: revKnown.messageId, revisionDigest: digest}}
                })
            );
            expect(admitted.messageId).toMatch(/^MESSAGE:/);

            await expect(RequestContextService.run({agentIdentityNodeId: '@optd-gemini'}, () =>
                MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : 'publish unresolved pair',
                    body          : 'unresolved pair',
                    requestPublish: {...payload, attestation: {reviewerMessageId: revUnresolved.messageId, revisionDigest: digest}}
                })
            )).rejects.toThrow(/refused: attestation/i);

            // Auto-provisioned unrostered @optd-reused-old cannot attest as 'gemini' for @optd-claude
            await expect(RequestContextService.run({agentIdentityNodeId: '@optd-claude'}, () =>
                MailboxService.addMessage({
                    to            : '@tobiu',
                    subject       : 'publish reused login reviewer',
                    body          : 'reused login must fail closed',
                    requestPublish: {...payload, attestation: {reviewerMessageId: revReusedOld.messageId, revisionDigest: digest}}
                })
            )).rejects.toThrow(/refused: attestation/i);

            // 2. WakeSubscriptionService: family filter excludes unrostered reused login; preserves explicit 'unknown' vs null
            WakeSubscriptionService.familySourceReader = () => rosterSource;

            const claudeOnline = await WakeSubscriptionService.whoIsOnline({family: 'claude', verbose: true});
            expect(claudeOnline.agents.map(a => a.identity)).toEqual(['@optd-claude']);

            const geminiOnline = await WakeSubscriptionService.whoIsOnline({family: 'gemini', verbose: true});
            expect(geminiOnline.agents.map(a => a.identity)).toEqual(['@optd-gemini']);

            const allOnline = await WakeSubscriptionService.whoIsOnline({verbose: true});
            const byId      = new Map(allOnline.agents.map(a => [a.identity, a]));
            expect(byId.get('@optd-gemini')?.family).toBe('gemini');
            expect(byId.get('@optd-unknown')?.family).toBe('unknown');
            expect(byId.get('@optd-absent')?.family).toBeNull();
            expect(byId.get('@optd-reused-old')?.family).toBeNull();

            // 3. publishExecutor: known cross-family pair distinct=true, unresolved & reused-login pairs distinct=false
            const publishResolve = createAdmittedPublishFamilyResolver({readFamilySource: () => rosterSource});
            const knownPair      = await publishResolve.resolvePair('@optd-gemini', '@optd-claude');
            const unresolvedPair = await publishResolve.resolvePair('@optd-gemini', '@optd-absent');
            const reusedPair     = await publishResolve.resolvePair('@optd-claude', '@optd-reused-old');
            expect(knownPair.distinct).toBe(true);
            expect(knownPair.first.family).toBe('gemini');
            expect(knownPair.second.family).toBe('claude');
            expect(unresolvedPair.distinct).toBe(false);
            expect(unresolvedPair.second).toMatchObject({classified: false, reason: 'seat-absent'});
            expect(reusedPair.distinct).toBe(false);
            expect(reusedPair.second).toMatchObject({classified: false, reason: 'seat-absent'});
        } finally {
            MailboxService.familySourceReader          = origMailboxReader;
            WakeSubscriptionService.familySourceReader = origWakeReader;
        }
    });

    test('AC-5: Streamable-HTTP AuthService/TransportService boot without Ed25519 signing, keep PAT admission independent, and read tenantFamilyRosterPath at decision time (#700)', async () => {
        const
            BaseServer       = (await import('../../../../../../ai/mcp/server/BaseServer.mjs')).default,
            TransportService = (await import('../../../../../../ai/mcp/server/shared/services/TransportService.mjs')).default,
            origFetch        = globalThis.fetch,
            tmpDir           = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-auth-optd-'));

        const makeCfg = (rosterPath = '') => ({
            transport  : 'streamable-http',
            mcpHttpHost: '127.0.0.1', mcpListenHost: '127.0.0.1', mcpHttpPort: 0,
            fleet      : {cockpitOrigins: ['http://127.0.0.1:8080']},
            auth       : {
                mode                   : 'github-pat',
                githubApiBaseUrl       : 'https://forge.fixture',
                patCacheTtlSeconds     : 60,
                patStaleGraceSeconds   : 0,
                patDiskCachePath       : '',
                tenantFamilyRosterPath : rosterPath,
                patValidationTimeoutMs : 1000,
                allowedUsers           : [],
                pinFirstProviderSubject: false,
                host                   : null,
                issuerUrl              : null,
                trustProxyIdentity     : false
            }
        });

        const stopTransport = async () => {
            if (TransportService.httpServer?.listening) {
                await new Promise((resolve, reject) => TransportService.httpServer.close(err => err ? reject(err) : resolve()));
            }
            TransportService.app = null;
            TransportService.httpServer = null;
            TransportService.transports = new Map();
            TransportService.mcpServers = new Map();
        };

        globalThis.fetch = async url => {
            expect(String(url)).toBe('https://forge.fixture/user');
            return {
                ok     : true,
                status : 200,
                headers: new Headers(),
                json   : async () => ({id: 8888, login: 'unrostered-pat-user', name: 'Unrostered User'})
            };
        };

        try {
            // 1. Unconfigured tenantFamilyRosterPath boots cleanly without Ed25519 keys & admits provider PAT
            const fixtureCfg = makeCfg('');
            const server     = {
                aiConfig : fixtureCfg,
                mcpServer: {connect: async () => {}},
                onSessionClosed() {},
                logger                           : {info() {}, warn() {}, error() {}},
                getServerMetadata                : () => ({name: 'OptionDAuthIndependent'}),
                createIdentityPublicationBoundary: () => null
            };
            await BaseServer.prototype.connectTransport.call(server);
            expect(readTenantFamilyRosterSource({aiConfig: fixtureCfg})).toMatchObject({
                state: 'unavailable',
                code : 'tenant-roster-unconfigured'
            });

            // Provider PAT admission succeeds even though the tenant supplied NO family roster
            const port1 = TransportService.httpServer.address().port;
            const res1  = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1', port: port1, path: '/mcp', method: 'POST', agent: false,
                    headers : {authorization: 'Bearer ghp_valid_fixture', 'content-type': 'application/json'}
                }, res => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode));
                });
                req.on('error', reject);
                req.end(JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'}));
            });
            expect(res1).not.toBe(401);
            expect(res1).not.toBe(403);

            // 2. ADR 0019 use-site read: changing auth.tenantFamilyRosterPath reflects immediately at decision time
            const rosterPath = path.join(tmpDir, 'roster.json');
            fixtureCfg.auth.tenantFamilyRosterPath = rosterPath;
            expect(readTenantFamilyRosterSource({aiConfig: fixtureCfg})).toMatchObject({
                state: 'unavailable',
                code : 'tenant-roster-missing'
            });

            fs.writeFileSync(rosterPath, JSON.stringify({
                version: 1,
                seats  : [{identityId: '@known-seat', providerUserId: '777', initialFamily: 'claude'}]
            }));
            const liveSource = readTenantFamilyRosterSource({aiConfig: fixtureCfg});
            expect(liveSource.state).toBe('available');
            const resolver = createTenantFamilyResolver({source: liveSource, observedAt: ms(5)});
            expect(resolver.current('@known-seat').family).toBe('claude');
            expect(resolver.current({databaseId: 8888, login: 'unrostered-pat-user'})).toMatchObject({
                status: 'unknown', reason: 'seat-absent'
            });
        } finally {
            globalThis.fetch = origFetch;
            await stopTransport();
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });
});
