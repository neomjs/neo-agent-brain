import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'StandalonePreBriefSessionTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}         from '@playwright/test';
import {Client}               from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import fs                     from 'node:fs';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import Neo                    from 'neo.mjs/src/Neo.mjs';
import * as core              from 'neo.mjs/src/core/_export.mjs';
import InstanceManager        from 'neo.mjs/src/manager/Instance.mjs';

import {appendWalMemory}      from '../../../../../../ai/services/memory-core/helpers/memoryWalStore.mjs';
import StandaloneSqliteIndex  from '../../../../../../ai/services/memory-core/helpers/standaloneSqliteIndex.mjs';
import {
    DEFAULT_STANDALONE_PLANE_ID,
    standalonePlacement
}                             from '../../../../../../ai/mcp/server/memory-core/standalone.mjs';
import {
    createStandaloneConfig
}                             from '../../../../../../ai/mcp/server/memory-core/standaloneConfigBase.mjs';
import StandaloneServer       from '../../../../../../ai/mcp/server/memory-core/standaloneServer.mjs';
import {
    STANDALONE_APPROVED_TOOLS
}                             from '../../../../../../ai/mcp/server/memory-core/standaloneToolService.mjs';

void core;
void InstanceManager;

const STANDALONE_BIN = fileURLToPath(
    new URL('../../../../../../ai/mcp/server/memory-core/standalone.mjs', import.meta.url)
);
const REPO_ROOT = path.resolve(path.dirname(STANDALONE_BIN), '../../../..');

// Synthetic Git origin shared by every checkout/harness in the matrix (comment 8133829554).
const WS_ALPHA = 'example.invalid/team/alpha';
const WS_BETA  = 'example.invalid/team/beta';
// Explicit slug, deliberately distinct from the Git-derived key (standaloneWorkspaceKey L162-190).
const WS_SLUG  = 'team/alpha';

/**
 * @summary Creates a temporary test directory removed by the caller's cleanup block.
 * @param {String} prefix Directory prefix.
 * @returns {String}
 */
function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * @summary Appends one synthetic turn record to the canonical WAL.
 * @param {Object} options
 * @param {String} options.walDir WAL segment directory.
 * @param {String} options.id Stable turn id (the matrix letter).
 * @param {String} options.workspace Workspace key.
 * @param {Number} options.timestamp Epoch ms.
 * @param {String} options.prompt Turn prompt text.
 * @param {String} [options.harness] Harness provenance slug.
 * @param {String[]} [options.artifacts] Structured artifacts metadata.
 * @param {String} [options.sessionId] Session id.
 */
async function writeTurn({walDir, id, workspace, timestamp, prompt, harness = 'claude-code', artifacts, sessionId}) {
    await appendWalMemory({
        id,
        timestamp,
        workspace,
        workspaceSource: workspace === WS_SLUG ? 'explicit-slug' : 'git-remote',
        metadata       : {
            prompt,
            thought        : `thought for ${id}`,
            response       : `response for ${id}`,
            sessionId      : sessionId || `session-${id}`,
            timestamp,
            type           : 'agent-interaction',
            workspace,
            workspaceSource: workspace === WS_SLUG ? 'explicit-slug' : 'git-remote',
            harness,
            ...(artifacts ? {artifacts} : {})
        },
        document              : prompt,
        graphProjectionVersion: 1
    }, {
        dir    : walDir,
        planeId: DEFAULT_STANDALONE_PLANE_ID
    });
}

/**
 * @summary Removes index.sqlite (+ -wal/-shm) so the next open rebuilds fresh from the WAL.
 * @param {String} indexPath Absolute index path.
 */
function deleteIndexFiles(indexPath) {
    for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${indexPath}${suffix}`, {force: true});
    }
}

/**
 * @summary Sorted id list of briefing turns.
 * @param {Object} brief Briefing envelope.
 * @returns {String[]}
 */
function turnIds(brief) {
    return brief.turns.map(turn => turn.id).sort();
}

test.describe('Neo.ai.services.memory-core.standalone pre_brief_session', () => {
    test.describe.configure({mode: 'serial'});

    test('matrix 1 (comment 8132943105): exact path, shared-token decoy, structured-only artifacts, and other-workspace controls pin exact IDs across initial open, reopen, and fresh WAL rebuild', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-m1-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            // R1: named session mentions the exact path src/a/widget.mjs.
            await writeTurn({walDir, id: 'r1-widget', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'Refactor src/a/widget.mjs into smaller units', harness: 'claude-code', sessionId: 'session-named'});
            // R2: UUID session mentions ONLY the shared-token decoy src/b/other.mjs.
            await writeTurn({walDir, id: 'r2-decoy', workspace: WS_ALPHA, timestamp: base + 2, prompt: 'Patch src/b/other.mjs while tuning nearby code', harness: 'codex', sessionId: 'session-uuid'});
            // R3: another workspace mentions the exact first path.
            await writeTurn({walDir, id: 'r3-other-ws', workspace: WS_BETA, timestamp: base + 3, prompt: 'Refactor src/a/widget.mjs in the beta checkout too', harness: 'antigravity'});
            // R4: structured-only artifacts metadata, zero path mentions in text.
            await writeTurn({walDir, id: 'r4-structured', workspace: WS_ALPHA, timestamp: base + 4, prompt: 'Quarterly planning notes with orchid markers', harness: 'claude-code', artifacts: ['docs/quartzflux.md']});
            // R5: pure control — no path mentions, no artifacts.
            await writeTurn({walDir, id: 'r5-control', workspace: WS_ALPHA, timestamp: base + 5, prompt: 'Standalone control turn about orchid tea', harness: 'codex'});

            /**
             * @summary Runs the full matrix-1 expectation set against one index lifecycle.
             * @param {StandaloneSqliteIndex} index Active index.
             */
            const expectMatrix1 = index => {
                // Exact path: only R1. The decoy R2 (shared tokens src/.mjs) and the other-workspace R3 never bleed in.
                let brief = index.preBriefSession({files: ['src/a/widget.mjs'], workspace: WS_ALPHA});
                expect(brief.count).toBe(1);
                expect(turnIds(brief)).toEqual(['r1-widget']);
                expect(brief.mode).toBe('standalone');
                expect(brief.workspace).toBe(WS_ALPHA);
                expect(brief.retrievalMode).toBe('wal-sqlite');
                expect(brief.summaryFallback).toBe(true);

                // Normalized forms of the same path match identically (leading ./ and backslashes).
                expect(turnIds(index.preBriefSession({files: ['./src/a/widget.mjs'], workspace: WS_ALPHA}))).toEqual(['r1-widget']);
                expect(turnIds(index.preBriefSession({files: ['src\\a\\widget.mjs'], workspace: WS_ALPHA}))).toEqual(['r1-widget']);

                // Structured-only artifacts: R4 matches files:['docs/quartzflux.md'] with zero text mentions.
                brief = index.preBriefSession({files: ['docs/quartzflux.md'], workspace: WS_ALPHA});
                expect(turnIds(brief)).toEqual(['r4-structured']);
                expect(brief.artifacts).toContain('docs/quartzflux.md');

                // Explicit cross-workspace recall adds the other workspace row.
                brief = index.preBriefSession({files: ['src/a/widget.mjs'], workspace: '*'});
                expect(turnIds(brief)).toEqual(['r1-widget', 'r3-other-ws']);

                // Conjunctive narrowing: query AND files must both match.
                expect(turnIds(index.preBriefSession({query: 'refactor', files: ['src/a/widget.mjs'], workspace: WS_ALPHA}))).toEqual(['r1-widget']);
                expect(turnIds(index.preBriefSession({query: 'refactor', files: ['src/b/other.mjs'], workspace: WS_ALPHA}))).toEqual([]);
                expect(turnIds(index.preBriefSession({query: 'refactor', workspace: WS_ALPHA}))).toEqual(['r1-widget']);

                // Cross-harness provenance: matched turns carry their harness tag, distinct from branch scope.
                brief = index.preBriefSession({query: 'orchid', workspace: WS_ALPHA});
                const harnessById = Object.fromEntries(brief.turns.map(turn => [turn.id, turn.harness]));
                expect(harnessById['r4-structured']).toBe('claude-code');
                expect(harnessById['r5-control']).toBe('codex');
                expect(brief.harnesses).toEqual([...brief.harnesses].sort());
                expect(brief.harnesses.length).toBeGreaterThanOrEqual(2);
            };

            // Lifecycle 1: initial open (index created after the WAL exists).
            let index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expectMatrix1(index);
            } finally {
                index.close();
            }

            // Lifecycle 2: reopen the same index.
            index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expectMatrix1(index);
            } finally {
                index.close();
            }

            // Lifecycle 3: fresh WAL rebuild after deleting index.sqlite.
            deleteIndexFiles(indexPath);
            expect(fs.existsSync(indexPath)).toBe(false);
            index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expectMatrix1(index);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('matrix 2 (comment 8133829554): 8-turn project-local ticket matrix A-H pins exact IDs across initial open, reopen, and fresh WAL rebuild', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-m2-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            // Every prompt contains "orchid" (case-insensitive query control).
            await writeTurn({walDir, id: 'A', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'Orchid sync: touched src/model.mjs for #42', harness: 'claude-code'});
            await writeTurn({walDir, id: 'B', workspace: WS_BETA,  timestamp: base + 2, prompt: 'Orchid sync: touched src/model.mjs for #42', harness: 'codex'});
            await writeTurn({walDir, id: 'C', workspace: WS_ALPHA, timestamp: base + 3, prompt: 'Orchid sync: touched src/model.mjs for team/beta#42', harness: 'codex'});
            await writeTurn({walDir, id: 'D', workspace: WS_ALPHA, timestamp: base + 4, prompt: 'Orchid sync: touched src/model.mjs for team/alpha#42', harness: 'antigravity'});
            await writeTurn({walDir, id: 'E', workspace: WS_ALPHA, timestamp: base + 5, prompt: 'Orchid sync: touched src/model.mjs for #420', harness: 'claude-code'});
            await writeTurn({walDir, id: 'F', workspace: WS_ALPHA, timestamp: base + 6, prompt: 'Orchid sync: touched src/other.mjs for #42', harness: 'codex'});
            await writeTurn({walDir, id: 'G', workspace: WS_SLUG,  timestamp: base + 7, prompt: 'Orchid sync: touched src/model.mjs for #42', harness: 'claude-code'});
            // H: the exact path exists ONLY as a structured artifact (positive once artifacts persist).
            await writeTurn({walDir, id: 'H', workspace: WS_ALPHA, timestamp: base + 8, prompt: 'Orchid sync: shipped the model refactor for #42', harness: 'claude-code', artifacts: ['src/model.mjs']});

            /**
             * @summary Runs the full matrix-2 expectation set against one index lifecycle.
             * @param {StandaloneSqliteIndex} index Active index.
             */
            const expectMatrix2 = index => {
                // The headline conjunctive call: query AND files AND ticket inside the active workspace.
                let brief = index.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42', workspace: WS_ALPHA});
                expect(turnIds(brief)).toEqual(['A', 'D', 'H']);
                expect(brief.count).toBe(3);

                // files axis alone: every alpha turn with the exact path (text mention or structured artifact).
                expect(turnIds(index.preBriefSession({files: ['src/model.mjs'], workspace: WS_ALPHA}))).toEqual(['A', 'C', 'D', 'E', 'H']);

                // ticket axis alone: bare local + local qualified admitted; foreign/C/#420 [not-ticket-ref: fixture example] excluded; F admitted (ticket only).
                expect(turnIds(index.preBriefSession({ticket: '#42', workspace: WS_ALPHA}))).toEqual(['A', 'D', 'F', 'H']);
                // Numeric bare form is equivalent.
                expect(turnIds(index.preBriefSession({ticket: '42', workspace: WS_ALPHA}))).toEqual(['A', 'D', 'F', 'H']);
                // Local qualified selector equals the bare local selector (project-local equivalence).
                expect(turnIds(index.preBriefSession({ticket: 'team/alpha#42', workspace: WS_ALPHA}))).toEqual(['A', 'D', 'F', 'H']);
                // Foreign qualified selector strictly matches nothing.
                brief = index.preBriefSession({ticket: 'team/beta#42', workspace: WS_ALPHA});
                expect(brief.count).toBe(0);
                expect(brief.turns).toEqual([]);
                // Exact number boundary: #420 [not-ticket-ref: fixture example] is a different ticket.
                expect(turnIds(index.preBriefSession({ticket: '#420', workspace: WS_ALPHA}))).toEqual(['E']);

                // query axis alone: every alpha turn mentions orchid; B (other workspace) and G (explicit slug) excluded.
                expect(turnIds(index.preBriefSession({query: 'orchid', workspace: WS_ALPHA}))).toEqual(['A', 'C', 'D', 'E', 'F', 'H']);

                // files AND ticket without query still narrow conjunctively.
                expect(turnIds(index.preBriefSession({files: ['src/model.mjs'], ticket: '#42', workspace: WS_ALPHA}))).toEqual(['A', 'D', 'H']);

                // Explicit cross-workspace recall: B (beta origin) and G (explicit slug) join; C stays excluded (foreign ref inside alpha).
                brief = index.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42', workspace: '*'});
                expect(turnIds(brief)).toEqual(['A', 'B', 'D', 'G', 'H']);

                // Cross-harness provenance across the matched set, distinct from branch scope (no branch key exists).
                brief = index.preBriefSession({query: 'orchid', files: ['src/model.mjs'], ticket: '#42', workspace: WS_ALPHA});
                const harnessById = Object.fromEntries(brief.turns.map(turn => [turn.id, turn.harness]));
                expect(harnessById).toEqual({A: 'claude-code', D: 'antigravity', H: 'claude-code'});
                expect(brief.harnesses).toEqual(['antigravity', 'claude-code']);

                // Deterministic recency order when no query ranks: newest first.
                brief = index.preBriefSession({ticket: '#42', workspace: WS_ALPHA});
                expect(brief.turns.map(turn => turn.id)).toEqual(['H', 'F', 'D', 'A']);
            };

            // Lifecycle 1: initial open.
            let index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expectMatrix2(index);
            } finally {
                index.close();
            }

            // Lifecycle 2: reopen.
            index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expectMatrix2(index);
            } finally {
                index.close();
            }

            // Lifecycle 3: fresh WAL rebuild.
            deleteIndexFiles(indexPath);
            index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expectMatrix2(index);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('empty store returns a valid empty briefing, missing selectors fail closed, and responses stay under 2s with zero LLM', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-empty-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');

        try {
            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Valid empty selector search: clean empty briefing, not an error.
                const startedAt = Date.now();
                const brief     = index.preBriefSession({query: 'orchid', workspace: WS_ALPHA});
                const elapsedMs = Date.now() - startedAt;

                expect(brief.error).toBeUndefined();
                expect(brief.code).toBeUndefined();
                expect(brief.count).toBe(0);
                expect(brief.turns).toEqual([]);
                expect(brief.decisions).toEqual([]);
                expect(brief.failures).toEqual([]);
                expect(brief.artifacts).toEqual([]);
                expect(brief.mode).toBe('standalone');
                expect(elapsedMs).toBeLessThan(2000);

                // No selector axis at all fails closed with a structured code.
                const noSelectors = index.preBriefSession({workspace: WS_ALPHA});
                expect(noSelectors.code).toBe('INVALID_PARAMETERS');

                // An unparseable ticket selector fails closed instead of being silently ignored.
                const badTicket = index.preBriefSession({ticket: 'not-a-ticket', workspace: WS_ALPHA});
                expect(badTicket.code).toBe('INVALID_PARAMETERS');
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('standalone tool surface exposes pre_brief_session as the 7th tool, wired deterministically through StandaloneServer', async () => {
        expect(STANDALONE_APPROVED_TOOLS).toHaveLength(7);
        expect(STANDALONE_APPROVED_TOOLS).toContain('pre_brief_session');

        const dataRoot = makeTempDir('mc-prebrief-tool-');
        const cwd      = makeTempDir('mc-prebrief-tool-cwd-');
        const cfg      = createStandaloneConfig({
            envOverrides: standalonePlacement({dataRoot})
        });
        const server   = Neo.create(StandaloneServer, {
            aiConfig     : cfg,
            connectOnBoot: false,
            cwd,
            execGit      : args => args.includes('get-url') ? 'https://example.invalid/team/alpha.git' : null
        });

        try {
            await server.ready();
            const facade = server.getToolService();

            // The standalone projection lists exactly the 7 approved tools.
            const listed = facade.listTools();
            expect(listed.tools.map(tool => tool.name)).toEqual([...STANDALONE_APPROVED_TOOLS]);

            // Empty store over the real tool wire: valid empty briefing.
            const emptyBrief = await facade.callTool('pre_brief_session', {query: 'orchid'});
            expect(emptyBrief.error).toBeUndefined();
            expect(emptyBrief.count).toBe(0);
            expect(emptyBrief.workspace).toBe(WS_ALPHA);

            // Write through add_memory, then brief via selectors on the same wire.
            const write = await facade.callTool('add_memory', {
                prompt         : 'Orchid sync: touched src/model.mjs for #42',
                decisionContext: 'Chose the model layer for the orchid refactor.',
                response       : 'Shipped src/model.mjs changes for #42.',
                artifacts      : ['docs/quartzflux.md']
            });
            expect(write.isError).toBeFalsy();

            const startedAt = Date.now();
            const brief     = await facade.callTool('pre_brief_session', {
                query : 'orchid',
                files : ['src/model.mjs'],
                ticket: '#42'
            });
            const elapsedMs = Date.now() - startedAt;

            expect(brief.error).toBeUndefined();
            expect(brief.count).toBe(1);
            expect(brief.turns[0].id).toBe(write.id);
            expect(brief.turns[0].workspace).toBe(WS_ALPHA);
            expect(brief.artifacts).toContain('docs/quartzflux.md');
            expect(elapsedMs).toBeLessThan(2000);

            // Structured-only artifact selector on the same wire.
            const artifactBrief = await facade.callTool('pre_brief_session', {files: ['docs/quartzflux.md']});
            expect(artifactBrief.count).toBe(1);
            expect(artifactBrief.turns[0].id).toBe(write.id);

            // Unknown tool refusals around the new tool still fail closed.
            const refused = await facade.callTool('query_summaries', {}).catch(error => error);
            expect(refused.code || refused.message).toBeTruthy();
        } finally {
            server.destroy();
            cfg.destroy();
            fs.rmSync(dataRoot, {recursive: true, force: true});
            fs.rmSync(cwd, {recursive: true, force: true});
        }
    });

    test('stdio MCP surface calls pre_brief_session end-to-end as the 7th tool', async () => {
        const dataRoot = makeTempDir('mc-prebrief-stdio-');
        const transport = new StdioClientTransport({
            command: process.execPath,
            args   : [STANDALONE_BIN, '--data-root', dataRoot, '--workspace', WS_ALPHA],
            cwd    : REPO_ROOT,
            stderr : 'pipe'
        });
        const client = new Client({name: 'pre-brief-stdio-spec', version: '1.0.0'});

        try {
            await client.connect(transport);

            const listed = await client.listTools();
            expect(listed.tools.map(tool => tool.name)).toEqual([...STANDALONE_APPROVED_TOOLS]);
            expect(listed.tools).toHaveLength(7);

            const write = await client.callTool({
                name     : 'add_memory',
                arguments: {
                    prompt         : 'Orchid sync: touched src/model.mjs for #42',
                    decisionContext: 'Chose the model layer.',
                    response       : 'Shipped.'
                }
            });
            expect(write.isError).toBeFalsy();

            const brief = await client.callTool({
                name     : 'pre_brief_session',
                arguments: {query: 'orchid', files: ['src/model.mjs'], ticket: '#42'}
            });
            expect(brief.isError).toBeFalsy();
            expect(brief.structuredContent.count).toBe(1);
            expect(brief.structuredContent.turns[0].id).toBe(write.structuredContent.id);

            // Unrelated tools still refuse over stdio.
            const denied = await client.callTool({name: 'delete_message', arguments: {}});
            expect(denied.isError).toBe(true);
            expect(denied.structuredContent?.code).toBe('POLICY_REFUSED');
        } finally {
            await client.close();
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('mention-side path spellings match end-to-end and absolute mentions never satisfy relative selectors', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-mentions-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            await writeTurn({walDir, id: 'm1-backslash', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'Edited src\\model.mjs today'});
            await writeTurn({walDir, id: 'm2-doubleslash', workspace: WS_ALPHA, timestamp: base + 2, prompt: 'Edited src//model.mjs today'});
            await writeTurn({walDir, id: 'm3-absolute', workspace: WS_ALPHA, timestamp: base + 3, prompt: 'Edited /src/model.mjs today'});
            await writeTurn({walDir, id: 'm4-plain', workspace: WS_ALPHA, timestamp: base + 4, prompt: 'Edited src/model.mjs today'});

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Relative selector matches every relative mention spelling, never the absolute mention.
                const brief = index.preBriefSession({files: ['src/model.mjs'], workspace: WS_ALPHA});
                expect(turnIds(brief)).toEqual(['m1-backslash', 'm2-doubleslash', 'm4-plain']);

                // Absolute selector matches only the absolute mention.
                const absoluteBrief = index.preBriefSession({files: ['/src/model.mjs'], workspace: WS_ALPHA});
                expect(turnIds(absoluteBrief)).toEqual(['m3-absolute']);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('limit below 1 fails closed with INVALID_PARAMETERS while an absent limit keeps the documented default', () => {
        const dataRoot  = makeTempDir('mc-prebrief-limit-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');

        try {
            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Zero is rejected at the service, matching the tool schema minimum of 1 (no silent default).
                const zero = index.preBriefSession({query: 'orchid', limit: 0});
                expect(zero.code).toBe('INVALID_PARAMETERS');

                // Negative values fail closed the same way instead of silently clamping.
                const negative = index.preBriefSession({query: 'orchid', limit: -3});
                expect(negative.code).toBe('INVALID_PARAMETERS');

                // An absent limit keeps the documented default and searches normally.
                const absent = index.preBriefSession({query: 'orchid'});
                expect(absent.code).toBeUndefined();
                expect(absent.count).toBe(0);

                // The boundary value 1 still searches.
                const one = index.preBriefSession({query: 'orchid', limit: 1});
                expect(one.code).toBeUndefined();
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('populated-index briefing stays under the 2s budget at 40k turns and keeps exact result semantics', () => {
        test.setTimeout(180_000);

        const dataRoot  = makeTempDir('mc-prebrief-scale-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const ROWS      = 40_000;
        const workspace = WS_ALPHA;
        // ~4 KB prompts, mirroring the review benchmark shape; every 10th row (offset 9 — including the
        // newest row) lacks the path mention, and every 1000th row (offset 5) carries a selective
        // 'zebra' token. Path-less prompts are slightly LONGER, so BM25 ranks path rows first.
        const filler      = 'Orchid notes ' + 'ordinary words '.repeat(265);
        const withPath    = `${filler}src/model.mjs`;
        const withoutPath = `${filler}other/stuff.mjs`;

        try {
            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Fixture insertion stays fast: one recursive-CTE statement per table, each its own transaction.
                index.db.prepare(`WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<${ROWS - 1})
                    INSERT INTO memories (id, session_id, timestamp, iso_timestamp, workspace, workspace_source, prompt, thought, response, type, metadata_json)
                    SELECT 'row-' || printf('%05d', i),
                           'session-' || (i % 100),
                           1735689600000 + i,
                           strftime('%Y-%m-%dT%H:%M:%fZ', (1735689600000 + i) / 1000, 'unixepoch'),
                           ?, 'git-remote',
                           CASE WHEN i % 1000 = 5 THEN ? || ' zebra' WHEN i % 10 = 9 THEN ? ELSE ? END,
                           '', 'Done.', 'agent-interaction', ?
                    FROM n`).run(workspace, withPath, withoutPath, withPath, JSON.stringify({workspace, harness: 'claude-code'}));
                index.db.exec(`INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response, facets_text)
                    SELECT id, workspace, session_id, prompt, thought, response, '' FROM memories`);

                // Headline latency budget: query + file briefing with limit 1 on the populated index.
                // The newest row (row-39999) is path-less, so the files axis must exclude it and
                // the top match is row-39998 — exclusion proven at scale, not just latency.
                const startedAt = Date.now();
                const brief     = index.preBriefSession({query: 'orchid', files: ['src/model.mjs'], workspace, limit: 1});
                const elapsedMs = Date.now() - startedAt;

                expect(brief.error).toBeUndefined();
                expect(brief.count).toBe(1);
                expect(brief.turns[0].id).toBe('row-39998');
                expect(elapsedMs).toBeLessThan(2000);

                // Repeat call stays under budget too — no warm-up caching excuses.
                const repeatStartedAt = Date.now();
                const repeat          = index.preBriefSession({query: 'orchid', files: ['src/model.mjs'], workspace, limit: 1});
                expect(Date.now() - repeatStartedAt).toBeLessThan(2000);
                expect(repeat.turns[0].id).toBe('row-39998');

                // Result semantics at scale: the files-only recency page (limit clamps to 50) skips
                // the path-less rows inside the page window exactly.
                const page = index.preBriefSession({files: ['src/model.mjs'], workspace, limit: 50});
                const expectedIds = [];
                for (let i = ROWS - 1; i >= 0 && expectedIds.length < 50; i--) {
                    if (i % 10 !== 9) {
                        expectedIds.push(`row-${String(i).padStart(5, '0')}`);
                    }
                }
                expect(page.turns.map(turn => turn.id)).toEqual(expectedIds);

                // A selective query ranks BM25-then-recency within the narrowed pool.
                const zebra = index.preBriefSession({query: 'zebra', workspace, limit: 3});
                expect(zebra.turns.map(turn => turn.id)).toEqual(['row-39005', 'row-38005', 'row-37005']);

                // Substring-only query tokens (no FTS whole-word hit) still match through the recency path.
                const substring = index.preBriefSession({query: 'orch', workspace, limit: 3});
                expect(substring.turns.map(turn => turn.id)).toEqual(['row-39999', 'row-39998', 'row-39997']);

                // B3b: valid EMPTY searches at scale stay under the 2s budget. The absent-file search
                // exhausts the whole 40k candidate scan — round 2 took ~2.4-3.3 s here because every
                // row paid a superlinear mention scan; the scanner is linear now and the exhaustive
                // paths stay cheap.
                const missStartedAt = Date.now();
                const fileMiss      = index.preBriefSession({files: ['src/missing.mjs'], workspace, limit: 1});
                const fileMissMs    = Date.now() - missStartedAt;
                expect(fileMiss.error).toBeUndefined();
                expect(fileMiss.count).toBe(0);
                expect(fileMiss.turns).toEqual([]);
                expect(fileMissMs).toBeLessThan(2000);

                const comboStartedAt = Date.now();
                const comboMiss      = index.preBriefSession({query: 'orchid', files: ['src/missing.mjs'], workspace, limit: 1});
                const comboMissMs    = Date.now() - comboStartedAt;
                expect(comboMiss.error).toBeUndefined();
                expect(comboMiss.count).toBe(0);
                expect(comboMissMs).toBeLessThan(2000);

                // Repeat stays under budget too — no warm-up caching excuses.
                const repeatMissStartedAt = Date.now();
                expect(index.preBriefSession({files: ['src/missing.mjs'], workspace, limit: 1}).count).toBe(0);
                expect(Date.now() - repeatMissStartedAt).toBeLessThan(2000);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('rooted mention spellings never satisfy relative selectors end-to-end (B2: repeated separators, UNC, drive-rooted, drive-relative, URL port)', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-rooted-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            await writeTurn({walDir, id: 'u1-repeated', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'Edited //src/model.mjs today'});
            await writeTurn({walDir, id: 'u2-unc', workspace: WS_ALPHA, timestamp: base + 2, prompt: String.raw`Edited \\server\share\x.mjs today`});
            await writeTurn({walDir, id: 'u3-drive', workspace: WS_ALPHA, timestamp: base + 3, prompt: String.raw`Edited C:\Users\dark\x.mjs today`});
            await writeTurn({walDir, id: 'u4-drive-rel', workspace: WS_ALPHA, timestamp: base + 4, prompt: String.raw`Edited C:src\x.mjs today`});
            await writeTurn({walDir, id: 'u5-url-port', workspace: WS_ALPHA, timestamp: base + 5, prompt: 'See https://host:8080/src/model.mjs now'});
            await writeTurn({walDir, id: 'u6-plain', workspace: WS_ALPHA, timestamp: base + 6, prompt: 'Edited src/model.mjs today'});

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Relative selectors match ONLY the plain relative mention — never a rooted spelling.
                expect(turnIds(index.preBriefSession({files: ['src/model.mjs'], workspace: WS_ALPHA}))).toEqual(['u6-plain']);
                expect(turnIds(index.preBriefSession({files: ['server/share/x.mjs'], workspace: WS_ALPHA}))).toEqual([]);
                expect(turnIds(index.preBriefSession({files: ['Users/dark/x.mjs'], workspace: WS_ALPHA}))).toEqual([]);
                expect(turnIds(index.preBriefSession({files: ['src/x.mjs'], workspace: WS_ALPHA}))).toEqual([]);
                expect(turnIds(index.preBriefSession({files: ['8080/src/model.mjs'], workspace: WS_ALPHA}))).toEqual([]);

                // Absolute selectors match the normalized rooted mentions exactly.
                expect(turnIds(index.preBriefSession({files: ['/src/model.mjs'], workspace: WS_ALPHA}))).toEqual(['u1-repeated', 'u5-url-port']);
                expect(turnIds(index.preBriefSession({files: ['/server/share/x.mjs'], workspace: WS_ALPHA}))).toEqual(['u2-unc']);
                expect(turnIds(index.preBriefSession({files: ['C:/Users/dark/x.mjs'], workspace: WS_ALPHA}))).toEqual(['u3-drive']);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('SF1: malformed supplied axes fail closed with INVALID_PARAMETERS instead of being silently dropped', () => {
        const dataRoot  = makeTempDir('mc-prebrief-sf1-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');

        try {
            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // A malformed axis never hides behind a valid one.
                const mixed = index.preBriefSession({query: 'orchid', files: [17]});
                expect(mixed.code).toBe('INVALID_PARAMETERS');

                // Non-string query / files / ticket each fail closed with a naming message.
                const badQuery = index.preBriefSession({query: 17});
                expect(badQuery.code).toBe('INVALID_PARAMETERS');
                expect(badQuery.error).toContain('query');

                const badFiles = index.preBriefSession({files: [17]});
                expect(badFiles.code).toBe('INVALID_PARAMETERS');
                expect(badFiles.error).toContain('files');

                const badTicket = index.preBriefSession({ticket: 42});
                expect(badTicket.code).toBe('INVALID_PARAMETERS');
                expect(badTicket.error).toContain('ticket');

                // Blank strings and empty arrays remain non-supply (not malformed).
                expect(index.preBriefSession({query: '   '}).code).toBe('INVALID_PARAMETERS');
                expect(index.preBriefSession({files: []}).code).toBe('INVALID_PARAMETERS');

                // A well-formed call still searches normally.
                const valid = index.preBriefSession({query: 'orchid'});
                expect(valid.code).toBeUndefined();
                expect(valid.count).toBe(0);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('NIT (r4): a whitespace-only limit string defaults like an absent limit — seeded with 12+ rows so the default page size is distinguishable', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-limit-ws-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            // Seed 12 matching rows — more than the documented default page size of 10 — so the
            // default-10 behavior is distinguishable from any other positive limit (the round-3
            // test used an empty store and could not tell 10 from any other positive number).
            for (let i = 0; i < 12; i++) {
                await writeTurn({walDir, id: `nit-${String(i).padStart(2, '0')}`, workspace: WS_ALPHA, timestamp: base + i, prompt: `Orchid notes row ${i}`});
            }

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Whitespace-only limit defaults to the documented default page size (10).
                const blank = index.preBriefSession({query: 'orchid', limit: '   ', workspace: WS_ALPHA});
                expect(blank.code).toBeUndefined();
                expect(blank.count).toBe(10);

                // An absent limit resolves to the same default.
                const absent = index.preBriefSession({query: 'orchid', workspace: WS_ALPHA});
                expect(absent.code).toBeUndefined();
                expect(absent.count).toBe(10);

                // An explicit limit above the default returns more rows.
                const padded = index.preBriefSession({query: 'orchid', limit: ' 12 ', workspace: WS_ALPHA});
                expect(padded.code).toBeUndefined();
                expect(padded.count).toBe(12);

                // Fail-closed rules are unchanged.
                expect(index.preBriefSession({query: 'orchid', limit: 0}).code).toBe('INVALID_PARAMETERS');
                expect(index.preBriefSession({query: 'orchid', limit: -3}).code).toBe('INVALID_PARAMETERS');
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('SF2 (r4): blank ticket is an absent axis on the standalone backend — dropped, not malformed', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-sf2-r4-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            await writeTurn({walDir, id: 'sf2-a', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'Orchid sync notes for the refactor'});
            await writeTurn({walDir, id: 'sf2-b', workspace: WS_ALPHA, timestamp: base + 2, prompt: 'Unrelated turn about tea'});

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // {query, ticket: ''} → query-only search (blank ticket dropped, not malformed).
                const queryOnly = index.preBriefSession({query: 'orchid', ticket: '', workspace: WS_ALPHA});
                expect(queryOnly.code).toBeUndefined();
                expect(queryOnly.count).toBe(1);
                expect(queryOnly.turns[0].id).toBe('sf2-a');
                expect(queryOnly.selectors.ticket).toBeNull();

                // Whitespace-only ticket behaves identically to empty.
                const wsOnly = index.preBriefSession({query: 'orchid', ticket: '   ', workspace: WS_ALPHA});
                expect(wsOnly.code).toBeUndefined();
                expect(wsOnly.count).toBe(1);

                // Blank ticket alone (no other axis) → INVALID_PARAMETERS (no axis remains).
                const blankAlone = index.preBriefSession({ticket: '', workspace: WS_ALPHA});
                expect(blankAlone.code).toBe('INVALID_PARAMETERS');

                const wsAlone = index.preBriefSession({ticket: '  ', workspace: WS_ALPHA});
                expect(wsAlone.code).toBe('INVALID_PARAMETERS');

                // Wrong-typed ticket stays INVALID_PARAMETERS (malformed, not absent).
                expect(index.preBriefSession({ticket: 42}).code).toBe('INVALID_PARAMETERS');

                // An unparseable non-blank ticket stays INVALID_PARAMETERS.
                expect(index.preBriefSession({ticket: 'junk'}).code).toBe('INVALID_PARAMETERS');
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('SF3 (r4): Phase B never point-fetches an id Phase A already verified — deterministic pin', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-sf3-r4-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            // 6 rows: 3 contain the FTS token 'orchid' (Phase A hits), 3 do not (Phase B candidates).
            // The files axis matches NONE of them, so the search exhausts both phases below limit.
            for (let i = 0; i < 3; i++) {
                await writeTurn({walDir, id: `hit-${i}`, workspace: WS_ALPHA, timestamp: base + i, prompt: `Orchid notes row ${i} with src/model.mjs`});
            }
            for (let i = 0; i < 3; i++) {
                await writeTurn({walDir, id: `miss-${i}`, workspace: WS_ALPHA, timestamp: base + 10 + i, prompt: `Plain words row ${i} without the token`});
            }

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                index.setBriefingPointFetchLogging(true);

                // Combo search: query ranks via FTS (Phase A), files axis misses everything, so
                // Phase B runs and scans the non-hit remainder. limit 50 exhausts both phases.
                const brief = index.preBriefSession({query: 'orchid', files: ['src/missing.mjs'], workspace: WS_ALPHA, limit: 50});
                expect(brief.code).toBeUndefined();
                expect(brief.count).toBe(0);

                const log = index.getBriefingPointFetchLog();
                expect(log).not.toBeNull();

                // No id is point-fetched twice: Phase B skipped every id Phase A already verified.
                // Restoring the old full-row Phase B (no hitIds skip) would re-fetch the 3 hit ids
                // and fail this assertion.
                const seen = new Set();
                for (const id of log) {
                    expect(seen.has(id), `id ${id} was point-fetched more than once`).toBe(false);
                    seen.add(id);
                }

                // All 6 rows were verified exactly once (3 Phase A hits + 3 Phase B non-hits).
                expect(log).toHaveLength(6);
                expect(seen.size).toBe(6);

                index.setBriefingPointFetchLogging(false);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('SF2: equal score and timestamp ties break by binary id DESC (SQLite BINARY order), pinned with mixed-case ids', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-tiebreak-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            // Identical prompts => identical BM25; identical timestamps => the id tiebreak decides.
            // Binary order: 'a' (0x61) sorts after 'A' (0x41), so id DESC returns 'a' first —
            // localeCompare would return 'A' first. The SQL ORDER BY id DESC is binary by construction.
            await writeTurn({walDir, id: 'A', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'tie src/model.mjs #42'});
            await writeTurn({walDir, id: 'a', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'tie src/model.mjs #42'});

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const ranked = index.preBriefSession({query: 'tie', workspace: WS_ALPHA, limit: 2});
                expect(ranked.turns.map(turn => turn.id)).toEqual(['a', 'A']);

                const recency = index.preBriefSession({ticket: '#42', workspace: WS_ALPHA, limit: 2});
                expect(recency.turns.map(turn => turn.id)).toEqual(['a', 'A']);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('B1+B3 (r6): URL authority charset and first-nonblank workspace provenance matrix', async () => {
        // Reviewer repro matrix, ported as a permanent regression.
        // Row 'url' pins B1: http://user%40mail@host/src/x must yield ONLY the absolute /src/x
        // mention — files:['/src/x'] hits, the split relative tail files:['40mail@host/src/x'] misses.
        // Row 'blank' pins B3: a record workspace of ' ' must not mask metadata.workspace
        // 'team/alpha' — the plane resolves first-nonblank (record -> metadata -> stored
        // projection), so standalone row indexing must resolve the same value for BOTH workspace
        // filtering and ticket locality.
        // Rows 'winner'/'other' pin the wildcard probe: conflicting NONBLANK top-level record
        // values still win over the metadata/stored-projection values.
        const dataRoot  = makeTempDir('r6-provenance-matrix-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const timestamp = Date.now() - 60_000;
        const rows = [
            {id: 'url',    workspace: 'team/alpha', metaWorkspace: 'team/beta',  prompt: 'http://user%40mail@host/src/x'},
            {id: 'winner', workspace: 'team/alpha', metaWorkspace: 'team/beta',  prompt: 'team/alpha#42 team/beta#42'},
            {id: 'blank',  workspace: ' ',          metaWorkspace: 'team/alpha', prompt: 'team/alpha#42 team/beta#42'},
            {id: 'other',  workspace: 'team/beta',  metaWorkspace: 'team/alpha', prompt: 'team/alpha#42 team/beta#42'}
        ];

        try {
            for (const {id, workspace, metaWorkspace, prompt} of rows) {
                await appendWalMemory({
                    id,
                    workspace,
                    timestamp,
                    document: prompt,
                    graphProjectionVersion: 1,
                    graphProjection       : {memoryProperties: {workspace: metaWorkspace}},
                    metadata              : {workspace: metaWorkspace, prompt, response: 'done', timestamp}
                }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
            }

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const check = (args, workspace = '*') => turnIds(index.preBriefSession({...args, workspace}));

                // B1: the absolute path mention hits, the split relative tail misses.
                expect(check({files: ['/src/x']})).toEqual(['url']);
                expect(check({files: ['40mail@host/src/x']})).toEqual([]);

                // B3 + wildcard probe: first-nonblank resolution for filtering AND locality,
                // with conflicting nonblank record values still winning.
                expect(check({ticket: 'team/alpha#42'})).toEqual(['blank', 'winner']);
                expect(check({ticket: 'team/beta#42'})).toEqual(['other']);
                expect(check({ticket: 'team/alpha#42'}, 'team/alpha')).toEqual(['blank', 'winner']);
                expect(check({ticket: 'team/beta#42'}, 'team/beta')).toEqual(['other']);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('B2 (r7): an index persisted by the pre-r6 workspace coercion is corrected on reopen — the WAL watermark must not freeze the stale value', async () => {
        // Reviewer repro (round-6 independent audit, sqlite-audit.log): index a WAL row with
        // workspace ' ' (blank but TRUTHY under the old coercion), metadata.workspace
        // 'team/alpha', and team/alpha#42 [not-ticket-ref: fixture example] in the turn. The pre-r6 implementation stored the
        // blank; its persisted WAL watermark then replays ZERO rows when the new code reopens
        // the index, freezing the stale value — the ticket misses under BOTH workspace scopes
        // while a fresh index over the same WAL hits. The reopen must re-derive the workspace
        // from the WAL (a one-time resolver-version migration that ignores the watermark).
        const dataRoot  = makeTempDir('r7-stale-index-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const timestamp = Date.now() - 60_000;
        const record = {
            id: 'stale', workspace: ' ', timestamp, document: 'audit team/alpha#42',
            graphProjectionVersion: 1,
            metadata: {workspace: 'team/alpha', prompt: 'audit team/alpha#42', response: 'done', timestamp}
        };
        // The pre-r6 coercion, inlined exactly as HEAD (5671e07) shipped it in
        // #normalizeWalRecord: String(record.workspace || metadata.workspace || 'default').
        const oldCoerceWorkspace = rec => String(rec.workspace || (rec.metadata && typeof rec.metadata === 'object' ? rec.metadata.workspace : undefined) || 'default');

        try {
            await appendWalMemory(record, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

            // Stage the index exactly the way the OLD implementation left it on disk: a
            // current-schema row carrying the OLD-coerced workspace value, the consumed WAL
            // watermark, and no resolver-version stamp (the old implementation never wrote one).
            const built = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const stale = oldCoerceWorkspace(record);
                expect(stale).toBe(' ');
                built.db.prepare('UPDATE memories SET workspace = ? WHERE id = ?').run(stale, record.id);
                built.db.prepare('UPDATE memories_fts SET workspace = ? WHERE id = ?').run(stale, record.id);
                built.db.prepare("DELETE FROM index_meta WHERE key = 'workspaceResolverVersion'").run();
                expect(built.db.prepare('SELECT workspace FROM memories WHERE id = ?').get(record.id).workspace).toBe(' ');
            } finally {
                built.close();
            }

            // Reopen with the current implementation: the migration must re-derive the workspace
            // from the WAL despite the consumed watermark, so both scopes hit again.
            const reopened = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const check = (args, workspace = '*') => turnIds(reopened.preBriefSession({...args, workspace}));
                expect(check({ticket: 'team/alpha#42'})).toEqual(['stale']);
                expect(check({ticket: 'team/alpha#42'}, 'team/alpha')).toEqual(['stale']);
                expect(check({ticket: 'team/alpha#42'}, 'team/beta')).toEqual([]);
                expect(reopened.db.prepare('SELECT workspace FROM memories WHERE id = ?').get(record.id).workspace).toBe('team/alpha');
            } finally {
                reopened.close();
            }

            // Control: a fresh index over the same WAL hits in both scopes (the pre-r7 "Fresh" arm).
            const fresh = new StandaloneSqliteIndex({indexPath: path.join(dataRoot, 'fresh.sqlite'), walDir});
            try {
                const check = (args, workspace = '*') => turnIds(fresh.preBriefSession({...args, workspace}));
                expect(check({ticket: 'team/alpha#42'})).toEqual(['stale']);
                expect(check({ticket: 'team/alpha#42'}, 'team/alpha')).toEqual(['stale']);
            } finally {
                fresh.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('SF1 (r7): metadata.workspaceKey beats a conflicting stored projection in fresh SQLite — blank and non-string candidates fall through', async () => {
        // Reviewer should-fix (round-6 independent audit, mut-ordering-adversarial.log): the
        // permanent B2 (r6) fixture carries no conflicting metadata, so it survived moving the
        // stored projection AHEAD of the metadata candidates in resolveWalWorkspaceProvenance.
        // This pin carries the conflict: blank record workspace ' ' and non-string
        // metadata.workspace 42 fall through, metadata.workspaceKey 'team/gamma' must beat the
        // stored projection 'team/alpha' — in the stored row value, the workspace filter, and
        // ticket locality. Under the ordering mutation the row resolves 'team/alpha' and every
        // assertion below fails.
        const dataRoot  = makeTempDir('r7-workspace-conflict-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const timestamp = Date.now() - 60_000;

        try {
            await appendWalMemory({
                id: 'conflict', workspace: ' ', timestamp, document: 'audit team/gamma#42',
                graphProjectionVersion: 1,
                graphProjection       : {memoryProperties: {workspace: 'team/alpha'}},
                metadata              : {workspace: 42, workspaceKey: 'team/gamma', prompt: 'audit team/gamma#42', response: 'done', timestamp}
            }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const check = (args, workspace = '*') => turnIds(index.preBriefSession({...args, workspace}));

                // The stored row carries the workspaceKey value, not the stored projection.
                expect(index.db.prepare('SELECT workspace FROM memories WHERE id = ?').get('conflict').workspace).toBe('team/gamma');

                // Workspace filter + ticket locality both judge the workspaceKey value.
                expect(check({ticket: 'team/gamma#42'})).toEqual(['conflict']);
                expect(check({ticket: 'team/gamma#42'}, 'team/gamma')).toEqual(['conflict']);
                expect(check({ticket: 'team/gamma#42'}, 'team/alpha')).toEqual([]);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('B1 (r8): prose adjacent to a path-less URL re-tokenizes per the general charset through SQLite — the Markdown and quoted reviewer reproductions', async () => {
        // Reviewer repro (round-7 independent review, blocker 1), pinned at the SQLite level:
        // index turns carrying [docs](https://host),src/x and see 'https://host',src/x, then
        // brief by file. The r7 flat authority walk absorbed the adjacent prose into the
        // authority and read /x as the URL path, so files:['src/x'] missed and files:['/x']
        // falsely hit. The segment-structured walk (B1 r8) terminates the URL token at the
        // host-position prose char, so the adjacent src/x becomes its own mention — the exact
        // pre-r6 baseline — and the double-URL spelling keeps the second URL's own /src/x path.
        const dataRoot  = makeTempDir('r8-b1-sqlite-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const timestamp = Date.now() - 60_000;

        const turns = [
            {id: 'md',     text: 'see [docs](https://host),src/x now'},
            {id: 'quoted', text: "see 'https://host',src/x now"},
            {id: 'bare',   text: 'see https://host,src/x now'},
            {id: 'double', text: 'see https://host,https://other/src/x now'}
        ];

        try {
            for (const turn of turns) {
                await appendWalMemory({
                    id: turn.id, workspace: WS_SLUG, timestamp, document: turn.text,
                    graphProjectionVersion: 1,
                    metadata: {workspace: WS_SLUG, prompt: turn.text, response: 'done', timestamp}
                }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
            }

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const ids = file => turnIds(index.preBriefSession({files: [file], workspace: '*'}));

                // The three adjacent-prose turns hit src/x; /x hits NOTHING (the r7 false
                // positive); the double-URL turn keeps its own absolute /src/x path.
                expect(ids('src/x')).toEqual(['bare', 'md', 'quoted']);
                expect(ids('/x')).toEqual([]);
                expect(ids('/src/x')).toEqual(['double']);
                expect(ids('/other/src/x')).toEqual([]);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('B1 (r9): a scoped mention adjacent to a path-less URL re-tokenizes per the general charset through SQLite — the Markdown and quoted reviewer reproductions', async () => {
        // Reviewer repro (round-8 independent review, blocker 1), pinned at the SQLite level:
        // index turns carrying [docs](https://host),@scope/pkg/file.js and
        // see 'https://host',@scope/pkg/file.js, then brief by file. The r8 bounded lookahead
        // searched for the depth-0 @ across userinfo-valid characters (sub-delims including )
        // and ,), so after the path-less URL had effectively ended at the prose terminator it
        // kept scanning, found the @ of the ADJACENT prose token @scope, and rewound the
        // interpretation into "userinfo@host": files:['@scope/pkg/file.js'] missed and
        // files:['/pkg/file.js'] falsely hit. The r9 lookahead stops at prose terminators (the
        // pre-R6 breaker sub-delims $ & ' ( ) * , ;) and at the first / at any bracket depth,
        // while still crossing the pinned userinfo-interior spellings (%, !, =, :), so the
        // path-less URL ends at ) or , and the adjacent @scope/pkg/file.js becomes its own
        // relative mention — the exact pre-R6 baseline.
        const dataRoot  = makeTempDir('r9-b1-sqlite-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const timestamp = Date.now() - 60_000;

        const turns = [
            {id: 'md',       text: '[docs](https://host),@scope/pkg/file.js'},
            {id: 'quoted',   text: "see 'https://host',@scope/pkg/file.js"},
            {id: 'bare',     text: 'see https://host,@scope/pkg/file.js now'},
            {id: 'userinfo', text: 'see http://user%40mail@host/src/x now'}
        ];

        try {
            for (const turn of turns) {
                await appendWalMemory({
                    id: turn.id, workspace: WS_SLUG, timestamp, document: turn.text,
                    graphProjectionVersion: 1,
                    metadata: {workspace: WS_SLUG, prompt: turn.text, response: 'done', timestamp}
                }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
            }

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                const ids = file => turnIds(index.preBriefSession({files: [file], workspace: '*'}));

                // The three adjacent-prose turns hit @scope/pkg/file.js; /pkg/file.js hits
                // NOTHING (the r8 false positive).
                expect(ids('@scope/pkg/file.js')).toEqual(['bare', 'md', 'quoted']);
                expect(ids('/pkg/file.js')).toEqual([]);
                expect(ids('pkg/file.js')).toEqual([]);

                // Control: the pinned valid-userinfo spelling keeps its absolute path through
                // SQLite, and no relative tail leaks from the split authority.
                expect(ids('/src/x')).toEqual(['userinfo']);
                expect(ids('40mail@host/src/x')).toEqual([]);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('B2 (r8): a rejected migration COMMIT leaves the open handle retryable — the same-handle retry replays and repairs', async () => {
        // Reviewer repro (round-7 independent review, blocker 2): the r7 code cleared the
        // in-memory #workspaceResolverMigrationPending flag BEFORE COMMIT, so when SQLite
        // rejected COMMIT (a deferred foreign key via an AFTER UPDATE trigger), ROLLBACK
        // restored the stale rows, the old watermark and the absent stamp — but the flag stayed
        // cleared, and the same-handle retry replayed ZERO rows against the rolled-back
        // watermark, freezing the stale workspaces until a reopen. The flag is now reset only
        // AFTER a successful COMMIT: a failed migration leaves the handle retryable, and the
        // retry on the SAME handle replays the full WAL and repairs the index. Reopen-repair
        // stays as a control.
        const dataRoot  = makeTempDir('r8-b2-retry-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const timestamp = Date.now() - 60_000;

        try {
            // Two WAL rows whose pre-r6 coercion stores a blank workspace (' ' is truthy and
            // masks metadata.workspace) — the stale-inducing shape from the B2 (r7) pin.
            for (const id of ['a', 'b']) {
                await appendWalMemory({
                    id, workspace: ' ', timestamp, document: 'team/alpha#42',
                    graphProjectionVersion: 1,
                    metadata: {workspace: WS_SLUG, prompt: 'team/alpha#42', response: 'done', timestamp}
                }, {dir: walDir, planeId: DEFAULT_STANDALONE_PLANE_ID});
            }

            // Stage the legacy index exactly as the pre-r6 implementation left it: rows
            // carrying the OLD-coerced blank workspace, the consumed WAL watermark, no stamp.
            const built = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                for (const id of ['a', 'b']) {
                    built.db.prepare('UPDATE memories SET workspace = ? WHERE id = ?').run(' ', id);
                    built.db.prepare('UPDATE memories_fts SET workspace = ? WHERE id = ?').run(' ', id);
                }
                built.db.prepare("DELETE FROM index_meta WHERE key = 'workspaceResolverVersion'").run();
                expect(built.db.prepare('SELECT workspace FROM memories WHERE id = ?').get('a').workspace).toBe(' ');
            } finally {
                built.close();
            }

            // Open with the WAL directory temporarily absent: the constructor sets the pending
            // flag from the absent stamp, but the first sync finds no segments and returns
            // early — the migration stays pending until the WAL reappears.
            fs.renameSync(walDir, `${walDir}-hidden`);
            const index = new StandaloneSqliteIndex({indexPath, walDir});
            fs.renameSync(`${walDir}-hidden`, walDir);

            try {
                // Install the fault: an AFTER UPDATE trigger whose INSERT violates a DEFERRED
                // foreign key, so SQLite rejects COMMIT rather than the individual statements.
                index.db.exec(`
                    PRAGMA foreign_keys = ON;
                    CREATE TABLE review_parent (id INTEGER PRIMARY KEY);
                    CREATE TABLE review_child (id INTEGER REFERENCES review_parent(id) DEFERRABLE INITIALLY DEFERRED);
                    CREATE TRIGGER fail_commit AFTER UPDATE ON memories WHEN NEW.id = 'b' BEGIN
                        INSERT INTO review_child VALUES (1);
                    END;
                `);

                // First sync: the migration replays, the trigger fires, COMMIT is rejected and
                // ROLLBACK restores the stale rows, the old watermark and the absent stamp.
                expect(() => index.syncFromWalWatermark()).toThrow(/FOREIGN KEY/);
                expect(index.db.prepare('SELECT workspace FROM memories WHERE id = ?').get('a').workspace).toBe(' ');
                expect(index.db.prepare("SELECT value FROM index_meta WHERE key = 'workspaceResolverVersion'").get()).toBeUndefined();

                // Remove the fault and retry on the SAME handle: the retry must replay the full
                // WAL and repair the rows (r7 replayed zero rows here and stayed stale).
                index.db.exec('DROP TRIGGER fail_commit');
                const retry = index.syncFromWalWatermark();
                expect(retry.replayedRecords).toBe(2);
                expect(index.db.prepare('SELECT workspace FROM memories WHERE id = ?').get('a').workspace).toBe(WS_SLUG);
                expect(index.db.prepare('SELECT workspace FROM memories WHERE id = ?').get('b').workspace).toBe(WS_SLUG);
                expect(index.db.prepare("SELECT value FROM index_meta WHERE key = 'workspaceResolverVersion'").get().value).toBe('2');

                // The repaired index answers the ticket query under both scopes.
                const ids = (args, workspace = '*') => turnIds(index.preBriefSession({...args, workspace}));
                expect(ids({ticket: 'team/alpha#42'})).toEqual(['a', 'b']);
                expect(ids({ticket: 'team/alpha#42'}, WS_SLUG)).toEqual(['a', 'b']);
                expect(ids({ticket: 'team/alpha#42'}, WS_BETA)).toEqual([]);
            } finally {
                index.close();
            }

            // Control: reopen-repair still works — a fresh handle re-derives the pending flag
            // from the persisted stamp and needs no replay.
            const reopened = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                expect(reopened.db.prepare('SELECT workspace FROM memories WHERE id = ?').get('a').workspace).toBe(WS_SLUG);
                expect(turnIds(reopened.preBriefSession({ticket: 'team/alpha#42'}))).toEqual(['a', 'b']);
            } finally {
                reopened.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });

    test('root-level file selectors match bare and ./-prefixed root names through SQLite and never subdirectory or suffix decoys', async () => {
        const dataRoot  = makeTempDir('mc-prebrief-root-');
        const walDir    = path.join(dataRoot, 'wal');
        const indexPath = path.join(dataRoot, 'index.sqlite');
        const base      = Date.now() - 60_000;

        try {
            await writeTurn({walDir, id: 'root-bare', workspace: WS_ALPHA, timestamp: base + 1, prompt: 'Changed README.md'});
            await writeTurn({walDir, id: 'root-dot', workspace: WS_ALPHA, timestamp: base + 2, prompt: 'Changed ./README.md'});
            await writeTurn({walDir, id: 'root-sub', workspace: WS_ALPHA, timestamp: base + 3, prompt: 'Changed docs/README.md'});
            await writeTurn({walDir, id: 'root-suffix', workspace: WS_ALPHA, timestamp: base + 4, prompt: 'Changed X-README.md'});
            await writeTurn({walDir, id: 'root-longer', workspace: WS_ALPHA, timestamp: base + 5, prompt: 'Changed docs/README.md-but-longer'});
            await writeTurn({walDir, id: 'root-pathed', workspace: WS_ALPHA, timestamp: base + 6, prompt: 'Changed src/model.mjs'});
            await writeTurn({walDir, id: 'root-other-ws', workspace: WS_BETA, timestamp: base + 7, prompt: 'Changed README.md'});

            const index = new StandaloneSqliteIndex({indexPath, walDir});
            try {
                // Both root spellings match a root-level selector; the subdirectory, suffix, and
                // longer-tail decoys never do.
                expect(turnIds(index.preBriefSession({files: ['README.md'], workspace: WS_ALPHA}))).toEqual(['root-bare', 'root-dot']);
                expect(turnIds(index.preBriefSession({files: ['./README.md'], workspace: WS_ALPHA}))).toEqual(['root-bare', 'root-dot']);
                // Controls: pathed names keep matching in both spellings.
                expect(turnIds(index.preBriefSession({files: ['src/model.mjs'], workspace: WS_ALPHA}))).toEqual(['root-pathed']);
                expect(turnIds(index.preBriefSession({files: ['./src/model.mjs'], workspace: WS_ALPHA}))).toEqual(['root-pathed']);
                // Cross-workspace recall stays explicit opt-in.
                expect(turnIds(index.preBriefSession({files: ['README.md'], workspace: '*'}))).toEqual(['root-bare', 'root-dot', 'root-other-ws']);
                // The other workspace alone never sees the alpha rows.
                expect(turnIds(index.preBriefSession({files: ['README.md'], workspace: WS_BETA}))).toEqual(['root-other-ws']);
            } finally {
                index.close();
            }
        } finally {
            fs.rmSync(dataRoot, {recursive: true, force: true});
        }
    });
});
