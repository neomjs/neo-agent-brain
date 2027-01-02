import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'LookBackAdmissionTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}         from '@playwright/test';
import fs                     from 'node:fs';
import * as yaml              from 'js-yaml';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import * as core              from 'neo.mjs/src/core/_export.mjs';
import GraphqlService         from '../../../../../../ai/services/github-workflow/GraphqlService.mjs';
import IssueService           from '../../../../../../ai/services/github-workflow/IssueService.mjs';
import {GET_FILE_TEXT}        from '../../../../../../ai/services/github-workflow/queries/repositoryQueries.mjs';
import {GET_REPO_OPEN_STOCK}  from '../../../../../../ai/services/github-workflow/queries/issueQueries.mjs';
import {buildOutputZodSchema} from '../../../../../../ai/mcp/validation/openApiValidator.mjs';

import {LOOK_BACK_REGISTERS, resolveLookBackRegister} from '../../../../../../ai/services/github-workflow/shared/lookBackAdmission.mjs';

const
    NOW       = '2027-01-04T00:05:00.000Z',
    exception = {category: 'urgent-release-blocker', reason: 'the release stands', owner: 'neo-gpt-emmy'},
    lookBack  = (more = {}) => ({
        id        : 'look-back-neo-2027-01-03', kind: 'look-back', repositories: ['neo-agent-brain', 'neo'], owner: 'neo-gpt-emmy',
        firstNamed: '2027-01-02', due: '2027-01-03', state: 'open', ...more
    }),
    register  = (...rows) => JSON.stringify({schema: 'dated-items.v1', rows});

test.describe('IssueService.createIssue in a repository that owes a look back', () => {
    let queries, posts;

    const {query, rest} = GraphqlService;

    /** Creates a ticket while the register has this text. A function stands for a read that fails in its own way. */
    const create = (text, options = {}, now = NOW) => {
        queries = [];
        posts   = [];

        GraphqlService.query = async (query, variables) => {
            queries.push({query, variables});
            if (query === GET_REPO_OPEN_STOCK) return {repository: {isPrivate: false, issues: {totalCount: 1}, pullRequests: {totalCount: options.pulls ?? 1}}};
            return typeof text === 'function' ? text() : {repository: {object: {text}}}
        };
        GraphqlService.rest = async (method, path, payload) => {
            posts.push({method, path, payload});
            return {number: 7, html_url: 'https://github.com/neomjs/neo-agent-brain/issues/7'}
        };

        return IssueService.createIssue({repo: 'neomjs/neo-agent-brain', title: 'a new ticket', admissionException: options.admissionException, ...(options.repo ? {repo: options.repo} : {})}, {now})
    };

    test.afterEach(() => { Object.assign(GraphqlService, {query, rest}) });

    test('a look back that was due yesterday refuses, names who owes it and ends with the first step', async () => {
        const answer = await create(register(lookBack()));

        expect(answer).toMatchObject({
            code    : 'LOOK_BACK_OVERDUE',
            lookBack: {status: 'overdue', row: 'look-back-neo-2027-01-03', owner: 'neo-gpt-emmy', due: '2027-01-03'}
        });
        expect(posts).toEqual([]);
        expect(answer.message).toMatch(/^No new ticket in neomjs\/neo-agent-brain: its look back was due on 2027-01-03, and @neo-gpt-emmy owes it \(row look-back-neo-2027-01-03\)\./);
        expect(answer.message).toMatch(/ node tools\/look-back\/facts\.mjs 2027-01-01T20:00:00Z 2027-01-03T20:00:00Z neo-agent-brain neo --loose$/);
        expect(queries).toEqual([{query: GET_FILE_TEXT, variables: {owner: 'neomjs', repo: 'business', expression: 'HEAD:strategy/dated-items.json'}}])
    });

    test('on the day itself, and where no look back is owed, the ticket is created as before', async () => {
        for (const [rows, now] of [[[lookBack()], '2027-01-03T23:59:00.000Z'], [[lookBack({repositories: ['neo']})]], [[lookBack({kind: 'missing'})]], [[]]]) {
            expect(await create(register(...rows), {}, now)).toEqual({issueNumber: 7, url: 'https://github.com/neomjs/neo-agent-brain/issues/7'});
            expect(posts).toHaveLength(1)
        }
    });

    test('a round that nobody opened says so', async () => {
        const answer = await create(register(lookBack({state: 'receipted'})), {}, '2027-01-06T08:00:00.000Z');

        expect(answer.code).toBe('LOOK_BACK_OVERDUE');
        expect(answer.message).toContain('was due on 2027-01-05, and nobody has opened it since the last one (row look-back-neo-2027-01-03). Open its row along with the page.');
        expect(answer.message).toContain(' 2027-01-03T20:00:00Z 2027-01-05T20:00:00Z ')
    });

    test('however late it is written, a round keeps its own window and every repository of its page', async () => {
        const first = (await create(register(lookBack()))).message, late = (await create(register(lookBack()), {repo: 'neomjs/neo'}, '2027-01-09T15:00:00.000Z')).message;

        expect(late.split(' The first step')[1]).toBe(first.split(' The first step')[1])
    });

    test('a date that was moved says from when it counts', async () => {
        const answer = await create(register(lookBack({due: '2027-01-20'})), {}, '2027-01-05T08:00:00.000Z');

        expect(answer).toMatchObject({code: 'LOOK_BACK_OVERDUE', lookBack: {due: '2027-01-04'}});
        expect(answer.message).toContain('was due on 2027-01-04, two days after it was opened, whatever its row says now, and @neo-gpt-emmy owes it')
    });

    test('a register that can\'t be read stops nobody, and the answer says no more than that', async () => {
        for (const [name, text] of Object.entries({
            'no access'     : () => { throw new Error('Could not resolve to a Repository with the name \'neomjs/business\'.') },
            'no file'       : () => ({repository: {object: null}}),
            'broken JSON'   : '{"schema": "dated-items.v1", "rows": [secret',
            'another schema': JSON.stringify({schema: 'dated-items.v2', rows: [lookBack()]}),
            'no rows'       : JSON.stringify({schema: 'dated-items.v1'})
        })) {
            expect(await create(text), name).toEqual({issueNumber: 7, url: 'https://github.com/neomjs/neo-agent-brain/issues/7', lookBack: {status: 'unread'}});
            expect(posts, name).toHaveLength(1)
        }
    });

    test('under another owner nothing is asked', async () => {
        expect(resolveLookBackRegister('NeoMJS')).toBe(LOOK_BACK_REGISTERS.neomjs);
        expect(resolveLookBackRegister('constructor')).toBeNull();
        expect(Object.isFrozen(LOOK_BACK_REGISTERS) && Object.isFrozen(LOOK_BACK_REGISTERS.neomjs)).toBe(true);

        expect((await create(register(lookBack()), {repo: 'acme/neo'})).issueNumber).toBe(7);
        expect(queries).toEqual([])
    });

    test('an exception lets an urgent ticket through and stands in the answer, a blanket one doesn\'t', async () => {
        const urgent = await create(register(lookBack()), {admissionException: {...exception, reason: '  the release stands '}});

        expect(urgent).toMatchObject({issueNumber: 7, lookBack: {status: 'admitted-exception', row: 'look-back-neo-2027-01-03', exception}});
        expect(posts).toHaveLength(1);

        expect((await create(register(lookBack()), {admissionException: true})).code).toBe('INVALID_ADMISSION_EXCEPTION');
        expect(posts).toEqual([])
    });

    test('the stock guard speaks first, and one exception passes both', async () => {
        expect((await create(register(lookBack()), {repo: 'neomjs/neo', pulls: 26})).code).toBe('QUEUE_PRESSURE_DEFERRED');
        expect(queries.map(({query}) => query)).toEqual([GET_REPO_OPEN_STOCK]);
        expect((await create(register(lookBack()), {repo: 'neomjs/neo'})).code).toBe('LOOK_BACK_OVERDUE');

        expect(await create(register(lookBack()), {repo: 'neomjs/neo', pulls: 26, admissionException: exception}))
            .toMatchObject({issueNumber: 7, admission: {status: 'admitted-exception'}, lookBack: {status: 'admitted-exception'}})
    });

    test('the published contract knows each answer', async () => {
        const doc    = yaml.load(fs.readFileSync(new URL('../../../../../../ai/mcp/server/github-workflow/openapi.yaml', import.meta.url), 'utf8')),
              output = buildOutputZodSchema(doc, doc.paths['/issues'].post);

        for (const answer of [
            await create(register(lookBack())),
            await create('no register'),
            await create(register(lookBack()), {admissionException: exception})
        ]) expect(output.parse(answer).lookBack).toEqual(answer.lookBack);

        expect(output.safeParse({issueNumber: 7, lookBack: {status: 'fine'}}).success).toBe(false)
    })
});
