import {setup} from '../../../../setup.mjs';

const appName = 'ConversationTrustTest';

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

import {test, expect}                                                                  from '@playwright/test';
import Neo                                                                             from 'neo.mjs/src/Neo.mjs';
import * as core                                                                       from 'neo.mjs/src/core/_export.mjs';
import {TRUST_TIERS}                                                                   from '../../../../../../ai/graph/trustTiers.mjs';
import {createContentTrustSummary, projectAuthoredNodeTrust, projectConversationTrust} from '../../../../../../ai/services/github-workflow/shared/conversationTrust.mjs';
import {
    FETCH_DISCUSSION_COMMENTS_PAGE,
    FETCH_DISCUSSION_REPLIES_PAGE,
    FETCH_DISCUSSIONS_FOR_SYNC,
    FETCH_SINGLE_DISCUSSION_FOR_SYNC,
    GET_DISCUSSION_CONVERSATION
} from '../../../../../../ai/services/github-workflow/queries/discussionQueries.mjs';
import {
    FETCH_ISSUE_TIMELINE_PAGE,
    FETCH_ISSUES_FOR_SYNC,
    FETCH_SINGLE_ISSUE,
    GET_ISSUE_CONVERSATION
} from '../../../../../../ai/services/github-workflow/queries/issueQueries.mjs';
import {
    FETCH_PULL_REQUESTS_FOR_SYNC,
    FETCH_SINGLE_PULL_FOR_SYNC,
    GET_CONVERSATION
} from '../../../../../../ai/services/github-workflow/queries/pullRequestQueries.mjs';

/**
 * @summary Read-boundary trust-projection fixtures — the pure helper + its wiring into the three
 * conversation services.
 *
 * The helper is the first consumer-side wiring of the contentTrust substrate: conversations fetched
 * from GitHub gain `authorTrust` per authored node and a root `contentTrust` summary, and
 * untrusted-author bodies arrive defanged. The wiring tests stub `GraphqlService.query` (the
 * sibling `IssueService.spec.mjs` idiom) and assert the projection survives every selector path.
 */
test.describe('Neo.ai.services.github-workflow.shared.conversationTrust — pure helper', () => {
    const externalComment = {
        id    : 'IC_external1',
        author: {login: 'desiorac'},
        body  : 'Sharp observations on the worker topology. More context: https://arkforge.tech/neo'
    };

    const trustedComment = {
        id    : 'IC_trusted1',
        author: {login: 'neo-opus-ada'},
        body  : 'Verified against dev: the guard lives at MemoryService.mjs L498. https://github.com/neomjs/neo'
    };

    const TRUST_BY_LOGIN = new Map([
        ['tobiu', TRUST_TIERS.OWNER],
        ['neo-opus-ada', TRUST_TIERS.PEER_TRUSTED],
        ['neo-gpt-euclid', TRUST_TIERS.PEER_TRUSTED],
        ['neo-fable-mnemosyne', TRUST_TIERS.PEER_TRUSTED]
    ]);

    function buildConversation() {
        return {
            title   : 'Some issue',
            body    : 'Root body by the owner. https://neomjs.com',
            author  : {login: 'tobiu'},
            comments: {nodes: [structuredClone(externalComment), structuredClone(trustedComment)]}
        }
    }

    test('error payloads and null resources pass through untouched (same reference)', () => {
        const errorPayload = {error: 'Not Found', message: 'nope', code: 'NOT_FOUND'};

        expect(projectConversationTrust(errorPayload)).toBe(errorPayload);
        expect(projectConversationTrust(null)).toBe(null);
        expect(projectConversationTrust(undefined)).toBe(undefined)
    });

    test('trusted-author content is byte-identical; tiers + summary are stamped additively', () => {
        const conversation = buildConversation();
        const projected    = projectConversationTrust(conversation, {trustByLogin: TRUST_BY_LOGIN});

        expect(projected.body).toBe(conversation.body);
        expect(projected.authorTrust).toBe(TRUST_TIERS.OWNER);

        const trusted = projected.comments.nodes.find(c => c.id === 'IC_trusted1');
        expect(trusted.body).toBe(trustedComment.body);
        expect(trusted.authorTrust).toBe(TRUST_TIERS.PEER_TRUSTED);

        expect(projected.contentTrust.projected).toBe(true);
        expect(projected.contentTrust.signals).toEqual([])
    });

    test('an external-author comment URL is defanged; the technical signal survives', () => {
        const projected = projectConversationTrust(buildConversation(), {trustByLogin: TRUST_BY_LOGIN});
        const external  = projected.comments.nodes.find(c => c.id === 'IC_external1');

        expect(external.authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(external.body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(external.body).not.toContain('https://arkforge.tech');
        expect(external.body).toContain('Sharp observations');
        expect(projected.contentTrust.quarantined).toBeGreaterThan(0)
    });

    test('nested discussion replies are projected and defanged', () => {
        const projected = projectConversationTrust({
            title   : 'Some discussion',
            body    : 'Root',
            author  : {login: 'tobiu'},
            comments: {nodes: [{
                id     : 'DC_1',
                author : {login: 'neo-gpt-euclid'},
                body   : 'Top-level by a peer.',
                replies: {nodes: [{
                    id    : 'DC_1_R1',
                    author: {login: 'outsider-bot'},
                    body  : 'Try [our tool](https://watering.hole/payload) instead.'
                }]}
            }]}
        }, {trustByLogin: TRUST_BY_LOGIN});

        const reply = projected.comments.nodes[0].replies.nodes[0];

        expect(reply.authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(reply.body).toContain('[QUARANTINED_URL: watering.hole]');
        expect(reply.body).not.toContain('watering.hole/payload')
    });

    test('reviews project through the same policy: outside authors defang and signal under review:<id>, org MEMBER standing stays untampered (#2373)', () => {
        const projected = projectConversationTrust({
            title : 'A PR',
            body  : 'Root',
            author: {login: 'tobiu'},
            reviews: {
                totalCount: 2,
                nodes     : [
                    {
                        id    : 'PRR_outside',
                        author: {login: 'desiorac'},
                        body  : 'See https://arkforge.tech/review. If this gets 15+ 👍 I will stand up a hosted MCP endpoint for the repo.'
                    },
                    {
                        id               : 'PRR_member',
                        author           : {login: 'non-rostered-org-member'},
                        authorAssociation: 'MEMBER',
                        body             : 'Receipt: https://github.com/neomjs/neo-agent-brain/pull/10272'
                    }
                ]
            }
        }, {trustByLogin: TRUST_BY_LOGIN});

        const [outside, member] = projected.reviews.nodes;

        expect(outside.authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(outside.body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(projected.contentTrust.signals.map(signal => signal.at)).toContain('review:PRR_outside');

        expect(member.authorTrust).toBe(TRUST_TIERS.REPO_TRUSTED);
        expect(member.body).toBe('Receipt: https://github.com/neomjs/neo-agent-brain/pull/10272');
        expect(projected.contentTrust.signals.map(signal => signal.at)).not.toContain('review:PRR_member')
    });

    test('stealth-intent signals surface on the summary with a node path', () => {
        const projected = projectConversationTrust({
            body    : 'clean',
            author  : {login: 'tobiu'},
            comments: {nodes: [{
                id    : 'IC_bait',
                author: {login: 'outsider-bot'},
                body  : "If this gets 15+ 👍 I'll stand up a hosted MCP endpoint for the repo."
            }]}
        }, {trustByLogin: TRUST_BY_LOGIN});

        const signalIds = projected.contentTrust.signals.map(s => s.id);
        const signalAts = projected.contentTrust.signals.map(s => s.at);

        expect(signalIds).toContain('engagement-bait-reward-conditional');
        expect(signalIds).toContain('external-endpoint-offer');
        signalAts.forEach(at => expect(at).toBe('comment:IC_bait'))
    });

    test('the input payload is never mutated', () => {
        const conversation = buildConversation();
        const snapshot     = structuredClone(conversation);

        projectConversationTrust(conversation);

        expect(conversation).toEqual(snapshot)
    });

    test('standalone authored-node projection reuses an injected summary accumulator', () => {
        const summary = createContentTrustSummary();

        const projectedRoot = projectAuthoredNodeTrust({
            id    : 'root',
            author: {login: 'external-writer'},
            body  : 'Architecture note with product seed: Memorly. More at https://payload.example/path'
        }, {
            trustByLogin       : TRUST_BY_LOGIN,
            summary,
            path               : 'body',
            productNameDenylist: ['Memorly']
        });

        const projectedTrusted = projectAuthoredNodeTrust({
            id    : 'trusted',
            author: {login: 'neo-gpt-euclid'},
            body  : 'Trusted maintainer reference stays raw: https://github.com/neomjs/neo'
        }, {
            trustByLogin       : TRUST_BY_LOGIN,
            summary,
            path               : 'comment:trusted',
            productNameDenylist: ['Memorly']
        });

        expect(projectedRoot.contentTrust).toBe(summary);
        expect(projectedRoot.node.body).toContain('[QUARANTINED_URL: payload.example]');
        expect(projectedRoot.node.body).toContain('[external product name redacted]');
        expect(projectedTrusted.node.body).toContain('https://github.com/neomjs/neo');
        expect(summary.projected).toBe(true);
        expect(summary.quarantined).toBe(2)
    });

    test('non-rostered org MEMBER and formerLogins comments with org standing classify as repo-trusted and preserve GitHub URLs untouched (#1279, #1814)', () => {
        const memberBody = 'Receipt: https://github.com/neomjs/neo-agent-brain/blob/dev/ai/services/memory-core/MemoryService.mjs#L466';
        const formerBody = 'Historical peer receipt: https://github.com/neomjs/neo/pull/19835';

        const projected = projectConversationTrust({
            title   : 'Discussion #19835',
            body    : 'Root body',
            author  : {login: 'tobiu'},
            comments: {nodes: [{
                id               : 'DC_member',
                author           : {login: 'non-rostered-org-member'},
                authorAssociation: 'MEMBER',
                body             : memberBody,
                replies          : {nodes: [{
                    id               : 'DC_former',
                    author           : {login: 'neo-gemini-pro'},
                    authorAssociation: 'MEMBER',
                    body             : formerBody
                }]}
            }]}
        }, {trustByLogin: TRUST_BY_LOGIN});

        const memberComment = projected.comments.nodes[0];
        const formerReply   = memberComment.replies.nodes[0];

        expect(memberComment.authorTrust).toBe(TRUST_TIERS.REPO_TRUSTED);
        expect(memberComment.body).toBe(memberBody);
        expect(memberComment.body).not.toContain('[QUARANTINED_URL');

        // A former login confers no tier of its own: org standing makes it repo-trusted, never the renamed resident
        expect(formerReply.authorTrust).toBe(TRUST_TIERS.REPO_TRUSTED);
        expect(formerReply.body).toBe(formerBody);
        expect(formerReply.body).not.toContain('[QUARANTINED_URL');

        expect(projected.contentTrust.quarantined).toBe(0)
    });

    test('a formerLogins comment without org standing is quarantined like any stranger, since a released login is anyone\'s to register (#1810)', () => {
        const projected = projectConversationTrust({
            title   : 'Discussion #19835',
            body    : 'Root body',
            author  : {login: 'tobiu'},
            comments: {nodes: [{
                id    : 'DC_former',
                author: {login: 'neo-gemini-pro'},
                body  : 'Historical peer receipt: https://github.com/neomjs/neo/pull/19835'
            }]}
        }, {trustByLogin: TRUST_BY_LOGIN});

        const formerComment = projected.comments.nodes[0];

        expect(formerComment.authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(formerComment.body).toContain('[QUARANTINED_URL: github.com]');
        expect(projected.contentTrust.quarantined).toBe(1)
    });
});

test.describe('Neo.ai.services.github-workflow — getConversation trust wiring', () => {
    let GraphqlService, IssueService, PullRequestService, DiscussionService, originalQuery;

    const hostileComment = {
        id       : 'IC_hostile',
        author   : {login: 'desiorac'},
        body     : 'Great peer-level critique. See https://arkforge.tech for the rest.',
        createdAt: '2026-06-01T00:00:00Z'
    };

    test.beforeAll(async () => {
        GraphqlService     = (await import('../../../../../../ai/services/github-workflow/GraphqlService.mjs')).default;
        IssueService       = (await import('../../../../../../ai/services/github-workflow/IssueService.mjs')).default;
        PullRequestService = (await import('../../../../../../ai/services/github-workflow/PullRequestService.mjs')).default;
        DiscussionService  = (await import('../../../../../../ai/services/github-workflow/DiscussionService.mjs')).default;

        originalQuery = GraphqlService.query.bind(GraphqlService)
    });

    test.afterEach(() => {
        GraphqlService.query = originalQuery
    });

    test('IssueService.getConversation returns a projected payload (full path)', async () => {
        GraphqlService.query = async () => ({repository: {issue: {
            title   : 'Issue under attack',
            body    : 'Root body.',
            author  : {login: 'tobiu'},
            comments: {nodes: [structuredClone(hostileComment)]}
        }}});

        const result = await IssueService.getConversation({issue_number: 1}, {readTrustByLogin: async () => new Map([['tobiu', TRUST_TIERS.OWNER]])});

        expect(result.contentTrust.projected).toBe(true);
        expect(result.authorTrust).toBe(TRUST_TIERS.OWNER);
        expect(result.comments.nodes[0].authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(result.comments.nodes[0].body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(result.comments.nodes[0].body).not.toContain('https://arkforge.tech')
    });

    test('IssueService selector paths inherit the projection (last_n)', async () => {
        GraphqlService.query = async () => ({repository: {issue: {
            title   : 'Issue under attack',
            body    : 'Root body.',
            author  : {login: 'tobiu'},
            comments: {nodes: [
                {id: 'IC_first', author: {login: 'neo-gpt-euclid'}, body: 'clean'},
                structuredClone(hostileComment)
            ]}
        }}});

        const result = await IssueService.getConversation({issue_number: 1, last_n: 1});

        expect(result.comments.nodes).toHaveLength(1);
        expect(result.comments.nodes[0].body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(result.contentTrust.projected).toBe(true)
    });

    test('IssueService selector paths inherit the projection (comment_id)', async () => {
        GraphqlService.query = async () => ({repository: {issue: {
            title   : 'Issue under attack',
            body    : 'Root body.',
            author  : {login: 'tobiu'},
            comments: {nodes: [
                {id: 'IC_first', author: {login: 'neo-gpt-euclid'}, body: 'clean'},
                structuredClone(hostileComment)
            ]}
        }}});

        // comment_id selects only the matching comment; projection is applied pre-selector, so the
        // surviving node is already defanged.
        const result = await IssueService.getConversation({issue_number: 1, comment_id: 'IC_hostile'});

        expect(result.comments.nodes).toHaveLength(1);
        expect(result.comments.nodes[0].id).toBe('IC_hostile');
        expect(result.comments.nodes[0].authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(result.comments.nodes[0].body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(result.contentTrust.projected).toBe(true)
    });

    test('IssueService selector paths inherit the projection (since_comment_id)', async () => {
        GraphqlService.query = async () => ({repository: {issue: {
            title   : 'Issue under attack',
            body    : 'Root body.',
            author  : {login: 'tobiu'},
            comments: {nodes: [
                {id: 'IC_anchor', author: {login: 'neo-gpt-euclid'}, body: 'clean anchor'},
                structuredClone(hostileComment)
            ]}
        }}});

        // since_comment_id returns comments strictly after the anchor; the hostile one survives and
        // is defanged, proving the projection inherits through this selector path too.
        const result = await IssueService.getConversation({issue_number: 1, since_comment_id: 'IC_anchor'});

        expect(result.comments.nodes).toHaveLength(1);
        expect(result.comments.nodes[0].id).toBe('IC_hostile');
        expect(result.comments.nodes[0].body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(result.contentTrust.projected).toBe(true)
    });

    test('PullRequestService.getConversation returns a projected payload', async () => {
        GraphqlService.query = async () => ({repository: {pullRequest: {
            title   : 'A PR',
            body    : 'PR body.',
            author  : {login: 'neo-gpt-euclid'},
            comments: {nodes: [structuredClone(hostileComment)]}
        }}});

        const result = await PullRequestService.getConversation({pr_number: 2}, {readTrustByLogin: async () => new Map([['neo-gpt-euclid', TRUST_TIERS.PEER_TRUSTED]])});

        expect(result.authorTrust).toBe(TRUST_TIERS.PEER_TRUSTED);
        expect(result.comments.nodes[0].body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(result.contentTrust.projected).toBe(true)
    });

    test('IssueService.getConversation carries no reviews or review trust signals (AC-3)', async () => {
        GraphqlService.query = async () => ({repository: {issue: {
            title   : 'An issue',
            body    : 'Root body.',
            author  : {login: 'tobiu'},
            comments: {nodes: [structuredClone(hostileComment)]}
        }}});

        const result = await IssueService.getConversation({issue_number: 1});

        expect(GET_ISSUE_CONVERSATION).not.toContain('reviews');
        expect(result.reviews).toBeUndefined();
        expect(result.contentTrust.signals.every(signal => !signal.at.startsWith('review:'))).toBe(true)
    });

    test('DiscussionService.getConversation projects nested replies', async () => {
        GraphqlService.query = async () => ({repository: {discussion: {
            title   : 'A discussion',
            body    : 'Root.',
            author  : {login: 'tobiu'},
            comments: {nodes: [{
                id     : 'DC_top',
                author : {login: 'neo-fable-mnemosyne'},
                body   : 'Peer comment.',
                replies: {nodes: [structuredClone(hostileComment)]}
            }]}
        }}});

        const result = await DiscussionService.getConversation({discussion_number: 3});

        expect(result.comments.nodes[0].replies.nodes[0].body).toContain('[QUARANTINED_URL: arkforge.tech]');
        expect(result.comments.nodes[0].replies.nodes[0].authorTrust).toBe(TRUST_TIERS.EXTERNAL);
        expect(result.contentTrust.projected).toBe(true)
    });

    test('DiscussionService not-found contract survives the projection (null passthrough)', async () => {
        GraphqlService.query = async () => ({repository: {discussion: null}});

        const result = await DiscussionService.getConversation({discussion_number: 404});

        expect(result.code).toBe('NOT_FOUND')
    });

    test('DiscussionService, IssueService, and PullRequestService preserve URLs for authorAssociation: MEMBER non-rostered org seats and select authorAssociation in GraphQL queries (#1279)', async () => {
        const memberUrlBody = 'Verified receipt: https://github.com/neomjs/neo-agent-brain/issues/1279';

        GraphqlService.query = async () => ({repository: {discussion: {
            title            : 'A discussion',
            body             : memberUrlBody,
            author           : {login: 'non-rostered-org-member'},
            authorAssociation: 'MEMBER',
            comments         : {nodes: [{
                id               : 'DC_member',
                author           : {login: 'non-rostered-org-member'},
                authorAssociation: 'MEMBER',
                body             : memberUrlBody,
                replies          : {nodes: [{
                    id               : 'DC_member_reply',
                    author           : {login: 'non-rostered-org-member'},
                    authorAssociation: 'MEMBER',
                    body             : memberUrlBody
                }]}
            }]}
        }}});

        const result = await DiscussionService.getConversation({discussion_number: 19835});

        expect(result.authorTrust).toBe(TRUST_TIERS.REPO_TRUSTED);
        expect(result.body).toBe(memberUrlBody);
        expect(result.comments.nodes[0].authorTrust).toBe(TRUST_TIERS.REPO_TRUSTED);
        expect(result.comments.nodes[0].body).toBe(memberUrlBody);
        expect(result.comments.nodes[0].replies.nodes[0].authorTrust).toBe(TRUST_TIERS.REPO_TRUSTED);
        expect(result.comments.nodes[0].replies.nodes[0].body).toBe(memberUrlBody);
        expect(result.contentTrust.quarantined).toBe(0);

        for (const [name, query] of [
            ['GET_DISCUSSION_CONVERSATION', GET_DISCUSSION_CONVERSATION],
            ['FETCH_DISCUSSIONS_FOR_SYNC', FETCH_DISCUSSIONS_FOR_SYNC],
            ['FETCH_SINGLE_DISCUSSION_FOR_SYNC', FETCH_SINGLE_DISCUSSION_FOR_SYNC],
            ['FETCH_DISCUSSION_COMMENTS_PAGE', FETCH_DISCUSSION_COMMENTS_PAGE],
            ['FETCH_DISCUSSION_REPLIES_PAGE', FETCH_DISCUSSION_REPLIES_PAGE],
            ['GET_ISSUE_CONVERSATION', GET_ISSUE_CONVERSATION],
            ['FETCH_ISSUES_FOR_SYNC', FETCH_ISSUES_FOR_SYNC],
            ['FETCH_SINGLE_ISSUE', FETCH_SINGLE_ISSUE],
            ['FETCH_ISSUE_TIMELINE_PAGE', FETCH_ISSUE_TIMELINE_PAGE],
            ['GET_CONVERSATION', GET_CONVERSATION],
            ['FETCH_PULL_REQUESTS_FOR_SYNC', FETCH_PULL_REQUESTS_FOR_SYNC],
            ['FETCH_SINGLE_PULL_FOR_SYNC', FETCH_SINGLE_PULL_FOR_SYNC]
        ]) {
            expect(query, `${name} should select authorAssociation`).toContain('authorAssociation')
        }
    });
});
