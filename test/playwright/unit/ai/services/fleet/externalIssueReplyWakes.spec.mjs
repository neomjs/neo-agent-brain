import {expect, test}                  from '@playwright/test';
import fs                              from 'node:fs';
import os                              from 'node:os';
import path                            from 'node:path';
import Neo                             from 'neo.mjs/src/Neo.mjs';
import * as core                       from 'neo.mjs/src/core/_export.mjs';
import {createExternalIssueReplyRound} from '../../../../../../ai/services/fleet/externalIssueReplyWakes.mjs';
import {fileStore}                     from '../../../../../../ai/services/fleet/wireFleetOpenWorkSource.mjs';

const
    SEAT  = '@pilot-github-seat',
    SINCE = '2026-12-04T18:00:00Z',
    FIRST = {seat: SEAT, repo: 'datasets/tables-bakeoff', number: 10, since: SINCE},
    OTHER = {seat: SEAT, repo: 'statico/awesome-javascript-grids', number: 105, since: SINCE};

/** @summary A GitHub comment page contains cursor and metadata only. */
function edge(watch, id, login = 'outside-author', createdAt = SINCE) {
    return {cursor: `cursor-${id}`, node: {author: {__typename: 'User', login}, createdAt,
        url: `https://github.com/${watch.repo}/issues/${watch.number}#issuecomment-${id}`}}
}

/** @summary A bounded temporary Fleet data directory used across recreated poller objects. */
function fixture() {
    const
        dir        = fs.mkdtempSync(path.join(os.tmpdir(), 'external-issue-wake-')),
        watchStore = fileStore(path.join(dir, 'watches.json')),
        cursorPath = path.join(dir, 'cursors.json');

    watchStore.save({version: 1, watches: [FIRST, OTHER]});

    return {watchStore, cursorPath, cleanup: () => fs.rmSync(dir, {recursive: true, force: true})}
}

/** @summary Returns the issue page after the requested cursor and preserves the fixture's viewer identity. */
function readerFor(byNumber, calls, viewer = SEAT.slice(1)) {
    return async () => [{seat: SEAT, login: SEAT.slice(1), benched: false, query: async (query, {number, after}) => {
        expect(query).toContain('comments(first: 50, after: $after)');
        calls.push({number, after});
        const list = byNumber[number] ?? [], start = list.findIndex(reply => reply.cursor === after) + 1;
        return {viewer: {login: viewer}, repository: {issue: {author: {login: SEAT.slice(1)},
            comments: {edges: list.slice(start)}}}}
    }}]
}

test('external issue replies are addressed once per comment across a fresh poller, for only the two registered issues', async () => {
    const
        {watchStore, cursorPath, cleanup} = fixture(),
        calls                             = [],
        wakes                             = [],
        byNumber                          = {
            10: [edge(FIRST, 7000000000, 'old-author', '2026-12-03T18:00:00Z'), edge(FIRST, 7000000001)],
            105: [edge(OTHER, 7000000105, SEAT.slice(1))],
            999: [edge({...FIRST, number: 999}, 7000000999)]
        },
        start = () => createExternalIssueReplyRound({watchStore, cursorStore: fileStore(cursorPath), isEnabled: () => true,
            readers: readerFor(byNumber, calls), admitWake: async observation => {
                wakes.push(observation);
                return {messageId: `MESSAGE:${wakes.length}`}
            }});

    try {
        await start()();
        expect(wakes.map(wake => wake.episode)).toEqual(['issuecomment-7000000001']);
        expect(fs.readFileSync(cursorPath, 'utf8')).toContain('cursor-7000000001');

        byNumber[10].push(edge(FIRST, 7000000002));
        await start()();
        await start()();

        expect(wakes).toEqual([7000000001, 7000000002].map(id => ({
            repo: FIRST.repo, number: 10, head: null, kind: 'external-issue-reply', episode: `issuecomment-${id}`, to: SEAT
        })));
        expect(calls.map(call => call.number)).toEqual([10, 105, 10, 105, 10, 105]);
        expect(calls.filter(call => call.number === 10).map(call => call.after))
            .toEqual([null, 'cursor-7000000001', 'cursor-7000000002'])
    } finally {
        cleanup()
    }
});

test('wrong viewers and failed admission leave the reply pending for the next eligible read', async () => {
    const {watchStore, cursorPath, cleanup} = fixture(), byNumber = {10: [edge(FIRST, 7000000001)]}, calls = [];
    let   attempts                          = 0, allow = false;
    const start                             = (viewer, enabled = true) => createExternalIssueReplyRound({
        watchStore, cursorStore: fileStore(cursorPath), isEnabled: () => enabled, readers: readerFor(byNumber, calls, viewer),
        log: {warn() {}}, admitWake: async () => {
            attempts++;
            if (!allow) throw new Error('test admission refused');
            return {messageId: 'MESSAGE:accepted'}
        }
    });
    try {
        await start('wrong-account')();
        await start(SEAT.slice(1), false)();
        expect(attempts).toBe(0);
        expect(fs.existsSync(cursorPath)).toBe(false);

        await start()();
        expect(attempts).toBe(1);
        expect(fs.existsSync(cursorPath)).toBe(false);

        allow = true;
        await start()();
        await start()();
        expect(attempts).toBe(2);
        expect(calls.filter(call => call.number === 10).map(call => call.after))
            .toEqual([null, null, null, 'cursor-7000000001'])
    } finally {
        cleanup()
    }
});

test('a mid-page refusal survives restart and the following page still delivers', async () => {
    const {watchStore, cursorPath, cleanup} = fixture(), attempts = [], calls = [];
    let   refuse                            = true;
    const
        edges = Array.from({length: 51}, (_, index) => edge(FIRST, 7000000001 + index)),
        start = () => createExternalIssueReplyRound({
            watchStore, cursorStore: fileStore(cursorPath, {fsync: true}), isEnabled: () => true,
            readers: async () => [{seat: SEAT, login: SEAT.slice(1), query: async (_, {number, after}) => {
                calls.push({number, after});
                const startIndex = edges.findIndex(reply => reply.cursor === after) + 1;
                return {viewer: {login: SEAT.slice(1)}, repository: {issue: {author: {login: SEAT.slice(1)},
                    comments: {edges: number === 10 ? edges.slice(startIndex, startIndex === 0 ? 50 : startIndex === 49 ? 50 : startIndex + 50) : []}}}}
            }}],
            admitWake: async ({episode}) => {
                attempts.push(episode);
                return refuse && episode === 'issuecomment-7000000050' ? null : {messageId: 'MESSAGE:accepted'}
            }
        });

    try {
        await start()();
        expect(attempts.at(-1)).toBe('issuecomment-7000000050');
        expect(fs.readFileSync(cursorPath, 'utf8')).toContain('cursor-7000000049');

        refuse = false;
        await start()();
        await start()();
        expect(calls.filter(call => call.number === 10).map(call => call.after))
            .toEqual([null, 'cursor-7000000049', 'cursor-7000000050']);
        const expected = edges.map(({node}) => node.url.split('#').at(-1));
        expected.splice(49, 0, expected[49]);
        expect(attempts).toEqual(expected)
    } finally {
        cleanup()
    }
});
