import {setup} from '../../../../setup.mjs';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : 'MemoryServiceSessionInitExclusionTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect}                from '@playwright/test';
import path                          from 'node:path';
import {fileURLToPath}               from 'node:url';
import Neo                           from 'neo.mjs/src/Neo.mjs';
import * as core                     from 'neo.mjs/src/core/_export.mjs';
import InstanceManager               from 'neo.mjs/src/manager/Instance.mjs';
import ToolService                   from '../../../../../../ai/mcp/ToolService.mjs';
import {
    AGENT_INTERACTION_TURN_TYPE,
    SESSION_INIT_TURN_TYPE,
    composeTurnDocumentText,
    isReconstructableTurn,
    isTurnMemoryType,
    resolveTurnDocumentForRead
}                                    from '../../../../../../ai/services/memory-core/helpers/turnDocumentText.mjs';
import {buildMemoryResolveCandidate} from '../../../../../../ai/services/memory-core/conceptWalkMemoryGate.mjs';
import MemoryService                 from '../../../../../../ai/services/memory-core/MemoryService.mjs';
import StorageRouter                 from '../../../../../../ai/services/memory-core/managers/StorageRouter.mjs';

void core;
void InstanceManager;

const __filename   = fileURLToPath(import.meta.url);
const __dirname    = path.dirname(__filename);
const REPO_ROOT    = path.resolve(__dirname, '../../../../../..');
const OPENAPI_PATH = path.join(REPO_ROOT, 'ai/mcp/server/memory-core/openapi.yaml');

/**
 * @summary Evaluates Chroma-style `$and` / `$or` / `$in` / `$ne` / equality filters in memory.
 * @param {Object} metadata Row metadata.
 * @param {Object|undefined} where Chroma where clause.
 * @returns {Boolean}
 */
function matchesChromaWhere(metadata, where) {
    if (!where) return true;
    if (where.$and) return where.$and.every(clause => matchesChromaWhere(metadata, clause));
    if (where.$or)  return where.$or.some(clause => matchesChromaWhere(metadata, clause));

    return Object.entries(where).every(([key, value]) => {
        if (value && typeof value === 'object' && '$in' in value) {
            return Array.isArray(value.$in) && value.$in.includes(metadata?.[key]);
        }
        if (value && typeof value === 'object' && '$ne' in value) {
            return metadata?.[key] !== value.$ne;
        }
        return metadata?.[key] === value;
    });
}

test.describe('Memory Core Session-Init Query Exclusion (#2839)', () => {
    test('AC-1: turnDocumentText recognizes both agent-interaction and session-init as reconstructable turn types', () => {
        expect(isTurnMemoryType(AGENT_INTERACTION_TURN_TYPE)).toBe(true);
        expect(isTurnMemoryType(SESSION_INIT_TURN_TYPE)).toBe(true);
        expect(isTurnMemoryType('summary')).toBe(false);
        expect(isTurnMemoryType(null)).toBe(false);
        expect(isTurnMemoryType(undefined)).toBe(false);

        const initMeta = {
            type    : SESSION_INIT_TURN_TYPE,
            prompt  : 'Session Initialization',
            thought : 'Read AGENTS_STARTUP.md.',
            response: 'I am ready.'
        };
        expect(isReconstructableTurn(initMeta)).toBe(true);
        expect(resolveTurnDocumentForRead({documents: [], metadata: initMeta}))
            .toBe(composeTurnDocumentText(initMeta));
    });

    test('AC-2: includeBoilerplate is declared on the plane query_raw_memories OpenAPI validator, listing, and handbook (and omitted from standalone projection)', async () => {
        const captured = [];
        const ts       = Neo.create(ToolService, {
            compactToolDescriptions     : true,
            compactToolSchemas          : true,
            openApiFilePath             : OPENAPI_PATH,
            toolListDescriptionMaxLength: 120,
            serviceMapping              : {
                query_raw_memories   : async args => { captured.push(args); return {ok: true}; },
                get_mcp_tool_handbook: toolId => ts.getToolHandbook(toolId)
            }
        });

        try {
            ts.initializeToolMapping();

            await ts.callTool('query_raw_memories', {
                query            : 'structured recall',
                undeclaredControl: 'strip-me'
            });

            await ts.callTool('query_raw_memories', {
                query             : 'structured recall',
                includeBoilerplate: true,
                undeclaredControl : 'strip-me'
            });

            await ts.callTool('query_raw_memories', {
                query             : 'structured recall',
                includeBoilerplate: false
            });

            expect(captured).toHaveLength(3);
            expect(captured[0].includeBoilerplate).toBe(false);
            expect(captured[1].includeBoilerplate).toBe(true);
            expect(captured[2].includeBoilerplate).toBe(false);
            expect(captured.every(entry => !('undeclaredControl' in entry))).toBe(true);

            await expect(
                ts.callTool('query_raw_memories', {query: 'structured recall', includeBoilerplate: 'yes'})
            ).rejects.toThrow();

            const planeListed = ts.listTools().tools;
            const planeTool   = planeListed.find(item => item.name === 'query_raw_memories');
            expect(planeTool.inputSchema.properties.includeBoilerplate.type).toBe('boolean');

            const standaloneListed = ts.listTools({toolProjection: {mode: 'standalone'}}).tools;
            const standaloneTool   = standaloneListed.find(item => item.name === 'query_raw_memories');
            expect(standaloneTool.inputSchema.properties.includeBoilerplate).toBeUndefined();

            const handbook = ts.getToolHandbook('query_raw_memories');
            expect(handbook.inputSchema.properties.includeBoilerplate.type).toBe('boolean');
            expect(handbook.inputSchema.properties.includeBoilerplate.default).toBe(false);
        } finally {
            ts.destroy();
        }
    });

    test('AC-3: plane queryMemories excludes session-init inside Chroma where behind 100 closer init rows, while includeBoilerplate keeps archived rows excluded', async () => {
        const observedQueries = [];
        const rows            = [];

        // 100 closer marked session-init rows (distances 0.10..0.595) would completely starve any post-retrieval pool.
        for (let i = 0; i < 100; i++) {
            rows.push({
                id      : `init-${String(i + 1).padStart(3, '0')}`,
                distance: Number((0.10 + i * 0.005).toFixed(4)),
                metadata: {
                    sessionId: 'sess-init-era',
                    timestamp: Date.UTC(2026, 0, 1) + i * 1000,
                    prompt   : 'Session Initialization',
                    thought  : 'Followed AGENTS_STARTUP.md.',
                    response : 'Session initialized. Context established. Ready for instructions.',
                    type     : SESSION_INIT_TURN_TYPE
                }
            });
        }

        // Archived row at distance 0.01 must stay excluded even when includeBoilerplate=true.
        rows.push({
            id      : 'archived-top',
            distance: 0.01,
            metadata: {
                sessionId : 'sess-archived',
                timestamp : Date.UTC(2026, 2, 1),
                prompt    : 'Archived turn',
                thought   : 'Archived context.',
                response  : 'Archived response.',
                type      : SESSION_INIT_TURN_TYPE,
                archivedAt: '2026-04-01T00:00:00.000Z'
            }
        });

        // 5 real engineering turns sitting behind all 100 init rows.
        for (let i = 0; i < 5; i++) {
            rows.push({
                id      : `real-${i + 1}`,
                distance: Number((0.65 + i * 0.01).toFixed(4)),
                metadata: {
                    sessionId: 'sess-real',
                    timestamp: Date.UTC(2026, 11, 20) + i * 1000,
                    prompt   : `Real engineering question ${i + 1}`,
                    thought  : `Decided concrete architecture ${i + 1}`,
                    response : `Implemented concrete fix ${i + 1}`,
                    type     : AGENT_INTERACTION_TURN_TYPE
                }
            });
        }

        rows.sort((a, b) => a.distance - b.distance);

        const collectionDouble = {
            async query(args) {
                observedQueries.push(args);
                const matched = rows
                    .filter(row => matchesChromaWhere(row.metadata, args.where))
                    .slice(0, args.nResults);

                return {
                    ids      : [matched.map(r => r.id)],
                    distances: [matched.map(r => r.distance)],
                    metadatas: [matched.map(r => r.metadata)]
                };
            },
            async get({ids}) {
                const matched = (ids || []).map(id => rows.find(r => r.id === id)).filter(Boolean);
                return {
                    ids      : matched.map(r => r.id),
                    metadatas: matched.map(r => r.metadata)
                };
            }
        };

        const originalGetColl = StorageRouter.getMemoryCollection;
        StorageRouter.getMemoryCollection = async () => collectionDouble;

        try {
            // Default: Chroma where excludes session-init BEFORE slicing -> all 5 real turns surface cleanly.
            const defaultRes = await MemoryService.queryMemories({
                query   : 'standalone neo-memory-core explorer UI structured recall pre_brief_session',
                nResults: 5
            });

            expect(observedQueries[0].where).toEqual({type: {$ne: SESSION_INIT_TURN_TYPE}});
            expect(defaultRes.count).toBe(5);
            expect(defaultRes.results.map(r => r.id)).toEqual(['real-1', 'real-2', 'real-3', 'real-4', 'real-5']);

            // Opt-in includeBoilerplate: true omits the type exclusion while archivedAt remains dropped.
            const optedInRes = await MemoryService.queryMemories({
                query             : 'standalone neo-memory-core explorer UI structured recall pre_brief_session',
                nResults          : 5,
                includeBoilerplate: true
            });

            expect(observedQueries[1].where).toBeUndefined();
            expect(optedInRes.results.some(r => r.id === 'archived-top')).toBe(false);
            expect(optedInRes.results.every(r => r.id.startsWith('init-'))).toBe(true);

            // Concept-walk gate enforces the exact same default exclusion and opt-in (while always dropping archivedAt).
            const defaultGate = buildMemoryResolveCandidate({
                collection         : collectionDouble,
                userId             : null,
                policy             : 'team',
                sharedUserId       : 'shared',
                resolveTrustTier   : () => 'peer-trusted',
                matchesMinTrustTier: () => true
            });
            const optInGate = buildMemoryResolveCandidate({
                collection         : collectionDouble,
                userId             : null,
                policy             : 'team',
                includeBoilerplate : true,
                sharedUserId       : 'shared',
                resolveTrustTier   : () => 'peer-trusted',
                matchesMinTrustTier: () => true
            });

            expect(await defaultGate('init-001', {neighborLabel: 'AGENT_MEMORY'})).toBeNull();
            expect((await defaultGate('real-1', {neighborLabel: 'AGENT_MEMORY'}))?.id).toBe('real-1');
            expect((await optInGate('init-001', {neighborLabel: 'AGENT_MEMORY'}))?.id).toBe('init-001');
            expect(await optInGate('archived-top', {neighborLabel: 'AGENT_MEMORY'})).toBeNull();
        } finally {
            StorageRouter.getMemoryCollection = originalGetColl;
        }
    });
});
