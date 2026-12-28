import {test, expect} from '@playwright/test';
import fs             from 'node:fs';
import os             from 'node:os';
import path           from 'node:path';
import {
    classifySessionInitTurn,
    isSessionInitTurn
} from '../../../../../../ai/scripts/maintenance/sessionInitTurnClassifier.mjs';
import {
    applySessionInitMarking,
    parseArgs,
    planSessionInitMarking,
    rollbackSessionInitMarking,
    runCli
} from '../../../../../../ai/scripts/maintenance/markSessionInitMemories.mjs';

/**
 * @summary Stateful in-memory Chroma collection double supporting paginated `get` and batched `update`.
 * @param {Array<{id: String, metadata: Object}>} initialRows
 * @returns {Object}
 */
function createMemoryCollectionDouble(initialRows) {
    const store       = new Map(initialRows.map(row => [row.id, {...row.metadata}]));
    const updateCalls = [];

    return {
        store,
        updateCalls,

        async get({limit = 2000, offset = 0} = {}) {
            const entries = [...store.entries()].slice(offset, offset + limit);
            return {
                ids      : entries.map(([id]) => id),
                metadatas: entries.map(([, metadata]) => ({...metadata}))
            };
        },

        async update({ids, metadatas}) {
            updateCalls.push({ids, metadatas});
            ids.forEach((id, index) => {
                const next = {};
                for (const [key, value] of Object.entries(metadatas[index] || {})) {
                    if (value !== null && value !== undefined) {
                        next[key] = value;
                    }
                }
                store.set(id, next);
            });
        }
    };
}

test.describe('sessionInitTurnClassifier & markSessionInitMemories (#2839)', () => {
    test('classifies real historical AGENTS_STARTUP.md and Gemini CLI init shapes while failing closed on substantive turns', () => {
        const trueInitCases = [
            {
                label   : 'short Session Initialization + Vega phrasing 1',
                prompt  : 'Session Initialization',
                thought : 'Executed AGENTS_STARTUP.md protocol: 1. Read Codebase Overview. 2. Read Core Concepts.',
                response: 'Session initialized. Context established. Ready for instructions.'
            },
            {
                label   : 'Initialize session + Vega phrasing 2',
                prompt  : 'Initialize session and load core context.',
                thought : 'I have performed the mandatory initialization steps defined in AGENTS_STARTUP.md.',
                response: 'I have successfully initialized the session and loaded the core context. I am ready to assist you.'
            },
            {
                label   : 'parenthesized label',
                prompt  : '(Session Initialization)',
                thought : 'I have completed the initialization by reading the foundational codebase documentation.',
                response: 'Initialization complete. I have reviewed the core architecture and synchronized with recent sessions.'
            },
            {
                label   : 'AGENTS_STARTUP absolute path',
                prompt  : 'read and follow all instructions inside @[/Users/Shared/github/neomjs/neo/AGENTS_STARTUP.md]',
                thought : 'Initial session setup. Checked Memory Core, fetched context frontier and recent summaries.',
                response: 'Initialization complete. I have successfully assimilated the Neo.mjs architectural paradigm. I am ready to begin.'
            },
            {
                label   : 'Gemini CLI setup preamble',
                prompt  : "This is the Gemini CLI. We are setting up the context for our chat. Today's date is Tuesday, December 30, 2025. My setup is complete. I will provide my first command in the next turn.",
                thought : 'I followed the AGENTS_STARTUP.md protocol and read the required files.',
                response: 'I have completed the session initialization. I am ready.'
            },
            {
                label   : 'slash agentstartup',
                prompt  : '@[/agentstartup]',
                thought : 'Executed the Session Initialization Workflow and read CodebaseOverview.md.',
                response: 'I have successfully initialized the session.'
            }
        ];

        for (const row of trueInitCases) {
            const verdict = classifySessionInitTurn(row);
            expect(verdict.isSessionInit, row.label).toBe(true);
            expect(verdict.rule, row.label).toBeTruthy();
        }

        const substantiveFalsePositiveGuards = [
            {
                label   : 'PR review fix opening with AGENTS_STARTUP.md (863969ae shape)',
                prompt  : 'hi gemini, please switch to dev and do a pull. then read and follow all instructions inside AGENTS_STARTUP.md. then explore PR 10375.',
                thought : "I need to address Claude's review comments on PR #10375 and update AGENTS_STARTUP.md.",
                response: "I've successfully addressed Claude's feedback! Modified `AGENTS_STARTUP.md` and pushed to branch."
            },
            {
                label   : 'Worktree bootstrap with sunset proposal (f5df9520 shape)',
                prompt  : 'hi claude, read and follow all instructions inside @AGENTS_STARTUP.md first.',
                thought : 'Session bootstrap on a fresh Claude Code worktree. Digested sunset handoff from prior session.',
                response: "Boot complete. Here's the state and the proposal. Sunset handoff digested from prior session 80ce4e52."
            },
            {
                label   : 'Sophie identical-excerpt substantive decision/recovery control',
                prompt  : 'Session Initialization',
                thought : 'Decision to retain the prior index pending validation and recovery outcome verified.',
                response: 'Session initialized.'
            },
            {
                label   : 'Grace architectural decision turn (fda13931 shape)',
                prompt  : 'do not rush too far ahead without a clear picture: regarding safety: 2 worlds. our harness vs deployed app configs.',
                thought : 'Pace + scope correction on harness app-as-code vs deployed config boundary.',
                response: 'Acknowledged the two-world boundary.'
            },
            {
                label    : 'Turn carrying structured facets never flagged',
                prompt   : 'Session Initialization',
                thought  : 'Executed AGENTS_STARTUP.md protocol.',
                response : 'I am ready.',
                decisions: ['Keep WAL intact']
            }
        ];

        for (const row of substantiveFalsePositiveGuards) {
            expect(isSessionInitTurn(row), row.label).toBe(false);
        }
    });

    test('dry-run census, drift-guarded apply, idempotent re-run, missing-type backfill, and lossless rollback', async () => {
        const collection = createMemoryCollectionDouble([
            {
                id      : 'row-init-1',
                metadata: {
                    type     : 'agent-interaction',
                    sessionId: 's1',
                    timestamp: Date.UTC(2026, 0, 11),
                    prompt   : 'Session Initialization',
                    thought  : 'Executed AGENTS_STARTUP.md protocol.',
                    response : 'Session initialized. Context established. Ready for instructions.'
                }
            },
            {
                id      : 'row-real-1',
                metadata: {
                    type     : 'agent-interaction',
                    sessionId: 's2',
                    timestamp: Date.UTC(2026, 5, 15),
                    prompt   : 'Export running component tree as config vs workspace',
                    thought  : 'Two worlds: harness app as code vs deployed config.',
                    response : 'Recorded the architectural boundary.'
                }
            },
            {
                id      : 'row-missing-type-real',
                metadata: {
                    sessionId: 's3',
                    timestamp: Date.UTC(2025, 9, 10),
                    prompt   : 'Legacy substantive turn without metadata.type',
                    thought  : 'Important early design decision.',
                    response : 'Confirmed.'
                }
            },
            {
                id      : 'row-archived-init',
                metadata: {
                    type      : 'agent-interaction',
                    archivedAt: '2026-04-01T00:00:00.000Z',
                    prompt    : 'Session Initialization',
                    thought   : 'Executed AGENTS_STARTUP.md protocol.',
                    response  : 'I am ready.'
                }
            }
        ]);

        const tmpDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-session-init-'));
        const manifestPath = path.join(tmpDir, 'manifest.json');
        const out          = [];
        const err          = [];

        try {
            // 1. Dry-run writes peer-reviewable manifest and touches nothing.
            const dryCode = await runCli(['--manifest', manifestPath], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(dryCode).toBe(0);
            expect(err).toEqual([]);
            expect(collection.updateCalls).toHaveLength(0);

            const dryReport = JSON.parse(out.at(-1));
            expect(dryReport.mode).toBe('DRY-RUN');
            expect(dryReport.counts).toMatchObject({
                totalRows          : 4,
                plannedMark        : 1,
                archivedSkipped    : 1,
                substantiveKept    : 2,
                missingTypeNonInit : 1,
                plannedTypeBackfill: 0,
                unexpectedTypes    : 0
            });
            expect(dryReport.typeCounts).toEqual({'agent-interaction': 3, __missing__: 1});

            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            expect(manifest.selectionFingerprint).toBe(dryReport.selectionFingerprint);
            expect(manifest.candidates.map(c => c.id)).toEqual(['row-init-1']);

            // 2. Apply rejects missing or stale fingerprint without writing.
            const noFpCode = await runCli(['--apply'], {
                collectionFactory: async () => collection,
                stdout           : () => {},
                stderr           : line => err.push(line)
            });
            expect(noFpCode).toBe(1);

            const staleFpCode = await runCli(['--apply', '--expected-fingerprint', '0'.repeat(64)], {
                collectionFactory: async () => collection,
                stdout           : () => {},
                stderr           : line => err.push(line)
            });
            expect(staleFpCode).toBe(1);
            expect(collection.updateCalls).toHaveLength(0);

            // 3. Apply with matching fingerprint + --backfill-missing-type updates cleanly and reversibly.
            const rowsBefore   = await collection.get();
            const backfillPlan = planSessionInitMarking(
                rowsBefore.ids.map((id, i) => ({id, metadata: rowsBefore.metadatas[i]})),
                {backfillMissingType: true}
            );
            const applyCode = await runCli(
                ['--apply', '--backfill-missing-type', '--expected-fingerprint', backfillPlan.selectionFingerprint],
                {
                    collectionFactory: async () => collection,
                    stdout           : line => out.push(line),
                    stderr           : line => err.push(line)
                }
            );
            expect(applyCode).toBe(0);

            const applyReport = JSON.parse(out.at(-1));
            expect(applyReport).toMatchObject({
                mode          : 'APPLY',
                marked        : 1,
                typeBackfilled: 1
            });
            expect(collection.store.get('row-init-1')).toMatchObject({
                type                : 'session-init',
                sessionInitPriorType: 'agent-interaction',
                sessionInitMarkRule : 'short-init-label'
            });
            expect(collection.store.get('row-missing-type-real')).toMatchObject({
                type                     : 'agent-interaction',
                sessionInitPriorType     : '__missing__',
                sessionInitTypeBackfilled: true
            });
            // Archived row untouched and total row count preserved (zero deletions).
            expect(collection.store.size).toBe(4);
            expect(collection.store.get('row-archived-init').type).toBe('agent-interaction');

            // 4. Re-running dry-run after apply plans 0 marks and reports alreadyMarked: 1.
            const postDryCode = await runCli([], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(postDryCode).toBe(0);
            const postDry = JSON.parse(out.at(-1));
            expect(postDry.counts).toMatchObject({plannedMark: 0, alreadyMarked: 1, missingTypeNonInit: 0});

            // 5. Rollback restores exact prior types (including removing backfilled type) and clears journal keys.
            const rollbackCode = await runCli(['--rollback'], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(rollbackCode).toBe(0);
            expect(JSON.parse(out.at(-1))).toMatchObject({
                mode                : 'ROLLBACK',
                restoredMarked      : 1,
                restoredTypeBackfill: 1
            });
            expect(collection.store.get('row-init-1').type).toBe('agent-interaction');
            expect('sessionInitPriorType' in collection.store.get('row-init-1')).toBe(false);
            expect('type' in collection.store.get('row-missing-type-real')).toBe(false);
            expect('sessionInitTypeBackfilled' in collection.store.get('row-missing-type-real')).toBe(false);
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test('fails closed on unexpected metadata.type values in both dry-run and apply', async () => {
        const collection = createMemoryCollectionDouble([
            {
                id      : 'row-weird-type',
                metadata: {type: 'unexpected-custom-kind', prompt: 'p', thought: 't', response: 'r'}
            }
        ]);

        const dryOut  = [];
        const dryCode = await runCli([], {
            collectionFactory: async () => collection,
            stdout           : line => dryOut.push(line),
            stderr           : () => {}
        });
        expect(dryCode).toBe(1);
        expect(JSON.parse(dryOut[0]).counts.unexpectedTypes).toBe(1);

        const plan = planSessionInitMarking([{id: 'row-weird-type', metadata: {type: 'unexpected-custom-kind'}}]);
        await expect(
            applySessionInitMarking({collection, plan, expectedFingerprint: plan.selectionFingerprint})
        ).rejects.toThrow(/unexpected metadata\.type/);
        expect(collection.updateCalls).toHaveLength(0);
        expect(parseArgs(['--help']).help).toBe(true);
    });
});
