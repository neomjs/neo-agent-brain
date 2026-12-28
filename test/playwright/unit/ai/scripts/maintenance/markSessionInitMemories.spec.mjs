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
 * @summary Evaluates Chroma-style `$ne` / equality / `$and` filters matching `chromadb/chroma:1.5.9`
 * semantics (where `{type: {$ne: 'session-init'}}` retains rows whose `type` is missing or `''`).
 * @param {Object} metadata
 * @param {Object|undefined} where
 * @returns {Boolean}
 */
function matchesChromaWhere(metadata, where) {
    if (!where) return true;
    if (where.$and) return where.$and.every(clause => matchesChromaWhere(metadata, clause));

    return Object.entries(where).every(([key, value]) => {
        if (value && typeof value === 'object' && '$ne' in value) {
            return metadata?.[key] !== value.$ne;
        }
        return metadata?.[key] === value;
    });
}

/**
 * @summary Stateful in-memory Chroma collection double mirroring real `chromadb@3.5.0` + `chroma:1.5.9`
 * update semantics: `serializeMetadata` drops `null`/`undefined` values before transmission and `update`
 * merges the remaining keys onto existing row metadata rather than replacing the object.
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

        async query({where, nResults = 10} = {}) {
            const matched = [...store.entries()]
                .filter(([, metadata]) => matchesChromaWhere(metadata, where))
                .slice(0, nResults);
            return {
                ids      : [matched.map(([id]) => id)],
                metadatas: [matched.map(([, metadata]) => ({...metadata}))]
            };
        },

        async update({ids, metadatas}) {
            updateCalls.push({ids, metadatas});
            ids.forEach((id, index) => {
                // Mirror Chroma client serializeMetadata (drops null/undefined) + server merge semantics.
                const merged = {...(store.get(id) || {})};
                for (const [key, value] of Object.entries(metadatas[index] || {})) {
                    if (value !== null && value !== undefined) {
                        merged[key] = value;
                    }
                }
                store.set(id, merged);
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
            },
            {
                label   : 'early AGENTS.md greeting prompt (Oct-Nov 2025)',
                prompt  : 'hi gemini, please follow the instructions inside @AGENTS.md first',
                thought : 'Followed the instructions inside @AGENTS.md and read CodebaseOverview.md.',
                response: 'I have completed the session initialization. I am ready to assist you.'
            },
            {
                label   : 'Session Initialization colon AGENTS_STARTUP.md',
                prompt  : 'Session Initialization: Read and follow all instructions inside @AGENTS_STARTUP.md',
                thought : 'Executed AGENTS_STARTUP.md protocol.',
                response: 'Session initialized. Context established. Ready for instructions.'
            },
            {
                label   : 'System Startup bracketed prompt',
                prompt  : '[System Startup] Read and follow AGENTS_STARTUP.md to initialize the session.',
                thought : 'Executed standard startup protocol.',
                response: 'Initialization complete. I am ready to begin.'
            },
            {
                label   : 'System colon Session Initialization',
                prompt  : 'System: Session Initialization',
                thought : 'Completed the initialization steps.',
                response: 'Session initialized. Ready for instructions.'
            },
            {
                label   : 'Session Initialization (Retry)',
                prompt  : 'Session Initialization (Retry)',
                thought : 'Completed the initialization steps.',
                response: 'Session initialization complete. I am ready.'
            },
            {
                label   : 'Session initialization requested by system context',
                prompt  : 'Session initialization requested by system context.',
                thought : 'Completed the initialization sequence.',
                response: 'I am ready to assist you with the Neo.mjs codebase overview.'
            },
            {
                label   : 'Initialize session multi-clause overview/core/memory prompt',
                prompt  : 'Initialize session. Read codebase overview, core files, and load memory context.',
                thought : 'Read all required initialization files and loaded recent summaries.',
                response: 'I have successfully initialized the session and reviewed the core documentation. I am ready.'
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
            },
            {
                label   : 'AGENTS.md greeting with real follow-up task never flagged',
                prompt  : 'hi gemini, please follow the instructions inside @AGENTS.md first and then fix #1234',
                thought : 'Followed AGENTS.md and started investigating #1234.',
                response: 'I have reviewed AGENTS.md and opened issue #1234.'
            }
        ];

        for (const row of substantiveFalsePositiveGuards) {
            expect(isSessionInitTurn(row), row.label).toBe(false);
        }
    });

    test('dry-run census leaves non-turn types untouched, drift-guarded apply marks candidates, and Chroma-merge rollback restores default recall and fingerprint parity', async () => {
        const collection = createMemoryCollectionDouble([
            {
                id      : 'row-init-typed',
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
                id      : 'row-init-missing-type',
                metadata: {
                    sessionId: 's1b',
                    timestamp: Date.UTC(2025, 10, 5),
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
            },
            {
                id      : 'plan_dbcb5ae9-8420-4bab-9e8e-6a65330f3af1',
                metadata: {
                    type    : 'implementation_plan',
                    prompt  : 'Session Initialization',
                    thought : 'Executed AGENTS_STARTUP.md protocol.',
                    response: 'Session initialized.'
                }
            }
        ]);

        const tmpDir       = fs.mkdtempSync(path.join(os.tmpdir(), 'mark-session-init-'));
        const manifestPath = path.join(tmpDir, 'manifest.json');
        const out          = [];
        const err          = [];

        try {
            // 1. Dry-run succeeds even with non-turn types (implementation_plan), reports them in census, and touches nothing.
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
                totalRows      : 6,
                plannedMark    : 2,
                archivedSkipped: 1,
                substantiveKept: 2,
                otherTypes     : 1
            });
            expect(dryReport.typeCounts).toEqual({
                'agent-interaction': 3,
                __missing__        : 2,
                implementation_plan: 1
            });
            expect(dryReport.otherTypeRows).toEqual([
                {id: 'plan_dbcb5ae9-8420-4bab-9e8e-6a65330f3af1', type: 'implementation_plan'}
            ]);

            const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            expect(manifest.selectionFingerprint).toBe(dryReport.selectionFingerprint);
            expect(manifest.candidates.map(c => c.id)).toEqual(['row-init-missing-type', 'row-init-typed']);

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

            // 3. Apply with matching fingerprint marks both init rows and leaves implementation_plan & missing-type real rows intact.
            const applyCode = await runCli(
                ['--apply', '--expected-fingerprint', dryReport.selectionFingerprint],
                {
                    collectionFactory: async () => collection,
                    stdout           : line => out.push(line),
                    stderr           : line => err.push(line)
                }
            );
            expect(applyCode).toBe(0);
            expect(JSON.parse(out.at(-1))).toMatchObject({
                mode  : 'APPLY',
                marked: 2
            });
            expect(collection.store.get('row-init-typed')).toMatchObject({
                type                : 'session-init',
                sessionInitPriorType: 'agent-interaction',
                sessionInitMarkRule : 'short-init-label'
            });
            expect(collection.store.get('row-init-missing-type')).toMatchObject({
                type                : 'session-init',
                sessionInitPriorType: '__missing__',
                sessionInitMarkRule : 'short-init-label'
            });
            expect(collection.store.get('plan_dbcb5ae9-8420-4bab-9e8e-6a65330f3af1').type).toBe('implementation_plan');
            expect(collection.store.get('row-missing-type-real').type).toBeUndefined();
            expect(collection.store.get('row-archived-init').type).toBe('agent-interaction');
            expect(collection.store.size).toBe(6);

            // Default $ne query excludes both marked init rows while retaining typed, missing-type, and implementation_plan rows.
            const duringApplyQuery = await collection.query({where: {type: {$ne: 'session-init'}}, nResults: 10});
            expect(duringApplyQuery.ids[0]).not.toContain('row-init-typed');
            expect(duringApplyQuery.ids[0]).not.toContain('row-init-missing-type');
            expect(duringApplyQuery.ids[0]).toEqual(expect.arrayContaining([
                'row-real-1',
                'row-missing-type-real',
                'plan_dbcb5ae9-8420-4bab-9e8e-6a65330f3af1'
            ]));

            // 4. Re-running dry-run after apply plans 0 marks and reports alreadyMarked: 2.
            const postDryCode = await runCli([], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(postDryCode).toBe(0);
            expect(JSON.parse(out.at(-1)).counts).toMatchObject({plannedMark: 0, alreadyMarked: 2, otherTypes: 1});

            // 5. Rollback under real Chroma merge+drop-null semantics restores BOTH typed and originally-missing-type rows
            //    to default recall and clears journal fields to '', preserving identical dry-run fingerprint parity.
            const rollbackCode = await runCli(['--rollback'], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(rollbackCode).toBe(0);
            expect(JSON.parse(out.at(-1))).toMatchObject({
                mode          : 'ROLLBACK',
                restoredMarked: 2
            });

            expect(collection.store.get('row-init-typed')).toMatchObject({
                type                : 'agent-interaction',
                sessionInitPriorType: '',
                sessionInitMarkRule : ''
            });
            expect(collection.store.get('row-init-missing-type')).toMatchObject({
                type                : '',
                sessionInitPriorType: '',
                sessionInitMarkRule : ''
            });

            // Both rolled-back rows immediately return in default $ne query!
            const afterRollbackQuery = await collection.query({where: {type: {$ne: 'session-init'}}, nResults: 10});
            expect(afterRollbackQuery.ids[0]).toEqual(expect.arrayContaining([
                'row-init-typed',
                'row-init-missing-type',
                'row-real-1',
                'row-missing-type-real',
                'plan_dbcb5ae9-8420-4bab-9e8e-6a65330f3af1'
            ]));

            // Second rollback is an idempotent no-op, and second dry-run produces the exact same selectionFingerprint.
            const secondRollback = await runCli(['--rollback'], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(secondRollback).toBe(0);
            expect(JSON.parse(out.at(-1))).toMatchObject({mode: 'ROLLBACK', restoredMarked: 0});

            const afterRollbackDry = await runCli([], {
                collectionFactory: async () => collection,
                stdout           : line => out.push(line),
                stderr           : line => err.push(line)
            });
            expect(afterRollbackDry).toBe(0);
            const afterDryReport = JSON.parse(out.at(-1));
            expect(afterDryReport.selectionFingerprint).toBe(dryReport.selectionFingerprint);
            expect(afterDryReport.counts).toMatchObject({plannedMark: 2, alreadyMarked: 0, otherTypes: 1});
            expect(parseArgs(['--help']).help).toBe(true);
            expect(() => parseArgs(['--backfill-missing-type'])).toThrow(/unknown argument/);
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    test('applySessionInitMarking rejects drifted fingerprint without writing', async () => {
        const collection = createMemoryCollectionDouble([
            {
                id      : 'row-plan',
                metadata: {type: 'implementation_plan', prompt: 'p', thought: 't', response: 'r'}
            }
        ]);

        const plan = planSessionInitMarking([{id: 'row-plan', metadata: {type: 'implementation_plan'}}]);
        expect(plan.counts.otherTypes).toBe(1);
        expect(plan.counts.plannedMark).toBe(0);
        await expect(
            applySessionInitMarking({collection, plan, expectedFingerprint: '0'.repeat(64)})
        ).rejects.toThrow(/Selection drift detected/);
        expect(collection.updateCalls).toHaveLength(0);
    });
});
