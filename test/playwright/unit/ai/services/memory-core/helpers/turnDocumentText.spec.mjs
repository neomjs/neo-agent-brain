import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import {
    canonicalizeSessionTurnInput,
    composeTurnDocumentText,
    computeSessionTurnInputRevision,
    formatTurnDocumentForRead,
    isReconstructableTurn,
    resolveTurnDocumentForRead,
    toChromaRecordSets
} from '../../../../../../../ai/services/memory-core/helpers/turnDocumentText.mjs';

// Pure derivation (no I/O). Composes the canonical turn-document text from a turn's split fields — the
// single source of the `User Prompt: … / Agent Thought: … / Agent Response: …` representation that the
// field↔document de-dup reconstructs on read in place of a redundant stored copy.

test.describe('turnDocumentText — canonical turn-document derivation', () => {
    test('composes the exact User Prompt / Agent Thought / Agent Response format', () => {
        expect(composeTurnDocumentText({prompt: 'p', thought: 't', response: 'r'}))
            .toBe('User Prompt: p\nAgent Thought: t\nAgent Response: r')
    });

    test('is byte-identical to the inline construction it single-sources (the de-dup invariant)', () => {
        // The exact construction performed inline at the MemoryService write path. Reconstruct-on-read MUST
        // match this byte-for-byte, or any content fingerprint/hash over the document breaks.
        const prompt   = 'Fix the rotation bug',
              thought  = 'two writers share the log',
              response = 'guarded both';
        const inline = `User Prompt: ${prompt}\nAgent Thought: ${thought}\nAgent Response: ${response}`;
        expect(composeTurnDocumentText({prompt, thought, response})).toBe(inline)
    });

    test('preserves newlines and label-like text inside field values (plain join, no parsing)', () => {
        const prompt   = 'line1\nline2',
              thought  = 'has Agent Response: inside it',
              response = 'multi\nline\nresponse';
        expect(composeTurnDocumentText({prompt, thought, response}))
            .toBe('User Prompt: line1\nline2\nAgent Thought: has Agent Response: inside it\nAgent Response: multi\nline\nresponse')
    });

    test('is deterministic — identical fields yield an identical string', () => {
        const fields = {prompt: 'a', thought: 'b', response: 'c'};
        expect(composeTurnDocumentText(fields)).toBe(composeTurnDocumentText(fields))
    });

    test('coerces values exactly as the template literal does — no added defaults that diverge output', () => {
        // Matches the original construction's behavior for the same inputs; no guards that would change bytes.
        expect(composeTurnDocumentText({prompt: 1, thought: true, response: null}))
            .toBe('User Prompt: 1\nAgent Thought: true\nAgent Response: null')
    })
});

test.describe('resolveTurnDocumentForRead — read-side stored-or-reconstruct (#14193 slice-3)', () => {
    test('prefers the stored document when present (byte-exact, no reconstruction)', () => {
        const stored = 'User Prompt: stored\nAgent Thought: x\nAgent Response: y';
        // stored wins; the metadata is NOT used to reconstruct when a document exists (behavior-preserving)
        expect(resolveTurnDocumentForRead({documents: [stored], metadata: {type: 'agent-interaction', prompt: 'OTHER'}}))
            .toBe(stored)
    });

    test('reconstructs a turn from split metadata when the document is dropped (byte-identical to compose)', () => {
        expect(resolveTurnDocumentForRead({
            documents: [null],
            metadata : {type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'}
        })).toBe(composeTurnDocumentText({prompt: 'p', thought: 't', response: 'r'}))
    });

    test('reconstructs identically across dropped-doc shapes ([null] / [] / undefined)', () => {
        const meta     = {type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'},
              expected = composeTurnDocumentText({prompt: 'p', thought: 't', response: 'r'});
        expect(resolveTurnDocumentForRead({documents: [null],     metadata: meta})).toBe(expected);
        expect(resolveTurnDocumentForRead({documents: [],         metadata: meta})).toBe(expected);
        expect(resolveTurnDocumentForRead({documents: undefined,  metadata: meta})).toBe(expected)
    });

    test('NEVER reconstructs a non-turn (summary) — returns its stored document, else null', () => {
        const summaryDoc = 'a distinct summary shape';
        expect(resolveTurnDocumentForRead({documents: [summaryDoc], metadata: {type: 'session-summary'}})).toBe(summaryDoc);
        // a summary with a dropped document → null (NOT reconstructed via the turn template — distinct shape)
        expect(resolveTurnDocumentForRead({documents: [null], metadata: {type: 'session-summary', prompt: 'x'}})).toBe(null)
    });

    test('returns null when neither a stored document nor turn metadata is available (total, never throws)', () => {
        expect(resolveTurnDocumentForRead({documents: [null], metadata: null})).toBe(null);
        expect(resolveTurnDocumentForRead({})).toBe(null);
        expect(resolveTurnDocumentForRead()).toBe(null)
    })
});

test.describe('computeSessionTurnInputRevision — Dream raw-input frontier (#16115)', () => {
    const metadata = {
        type         : 'agent-interaction',
        prompt       : 'p',
        thought      : 't',
        response     : 'r',
        agentIdentity: '@neo-gpt',
        sessionId    : 'session-1',
        userId       : 'neo-gpt'
    };

    test('is stable across stored and reconstructed forms of equivalent canonical input', () => {
        const document = composeTurnDocumentText(metadata);
        const stored   = computeSessionTurnInputRevision({
            ids      : ['memory-1'],
            documents: [document],
            metadatas: [metadata]
        });
        const reconstructed = computeSessionTurnInputRevision({
            ids      : ['memory-1'],
            documents: [null],
            metadatas: [metadata]
        });

        expect(stored).toBe(reconstructed);
        expect(stored).toMatch(/^sha256:[a-f0-9]{64}$/)
    });

    test('changes for same-count content, row-identity, or agent-identity replacements', () => {
        const base = {
            ids      : ['memory-1'],
            documents: ['turn body'],
            metadatas: [metadata]
        };
        const revision = computeSessionTurnInputRevision(base);

        expect(computeSessionTurnInputRevision({...base, documents: ['changed body']})).not.toBe(revision);
        expect(computeSessionTurnInputRevision({...base, ids: ['memory-2']})).not.toBe(revision);
        expect(computeSessionTurnInputRevision({
            ...base,
            metadatas: [{...metadata, agentIdentity: '@neo-opus-grace'}]
        })).not.toBe(revision)
    });

    test('is stable across Chroma retrieval permutations while preserving chronological order', () => {
        const firstMetadata  = {...metadata, timestamp: 1},
              secondMetadata = {...metadata, timestamp: 2};
        const forward = {
            ids      : ['memory-1', 'memory-2'],
            documents: ['first', 'second'],
            metadatas: [firstMetadata, secondMetadata]
        };
        const reverse = {
            ids      : [...forward.ids].reverse(),
            documents: [...forward.documents].reverse(),
            metadatas: [...forward.metadatas].reverse()
        };

        expect(computeSessionTurnInputRevision(reverse))
            .toBe(computeSessionTurnInputRevision(forward));
        expect(canonicalizeSessionTurnInput(reverse)).toEqual(forward)
    });

    test('fails loud instead of minting an ambiguous revision from incomplete parallel arrays', () => {
        expect(() => computeSessionTurnInputRevision({
            ids      : ['memory-1'],
            documents: [],
            metadatas: [metadata]
        })).toThrow(/equal lengths/)
    });

    test('#1580 preserves identical sha256 revision digests across stored Agent Thought documents and metadata-reconstructed turns', () => {
        const turnMeta = {
            type         : 'agent-interaction',
            sessionId    : 's-1580',
            timestamp    : 1700000000000,
            agentIdentity: '@neo-gemini-julia',
            prompt       : 'Bound get_neighbors',
            thought      : 'Clamp limit to 1..200 with default 50',
            response     : 'Implemented and verified'
        };
        const storedDocument = 'User Prompt: Bound get_neighbors\nAgent Thought: Clamp limit to 1..200 with default 50\nAgent Response: Implemented and verified';
        const reconstructed  = resolveTurnDocumentForRead({documents: [null], metadata: turnMeta});

        expect(reconstructed).toBe(storedDocument);

        const storedDigest        = computeSessionTurnInputRevision({ids: ['m-1580'], documents: [storedDocument], metadatas: [turnMeta]}),
              reconstructedDigest = computeSessionTurnInputRevision({ids: ['m-1580'], documents: [reconstructed], metadatas: [turnMeta]});

        expect(storedDigest).toBe('sha256:26d0b37469a08d475fd6814a9d180686fe9a180aa65d8369768b0f4fcf66a8c9');
        expect(reconstructedDigest).toBe(storedDigest)
    })
});

test.describe('formatTurnDocumentForRead — single-sourced read-label formatter (#1580)', () => {
    test('rewrites composed and multi-turn Agent Thought: line headers while leaving inline mentions and non-strings untouched', () => {
        const composed = composeTurnDocumentText({
            prompt  : 'Check inline Agent Thought: mention',
            thought : 'Decided to single-source the formatter',
            response: 'Done'
        });

        expect(formatTurnDocumentForRead(composed))
            .toBe('User Prompt: Check inline Agent Thought: mention\nDecision Context: Decided to single-source the formatter\nAgent Response: Done');
        expect(formatTurnDocumentForRead('Agent Thought: Leading header\n---\nAgent Thought: Second turn header'))
            .toBe('Decision Context: Leading header\n---\nDecision Context: Second turn header');
        expect(formatTurnDocumentForRead(null)).toBeNull();
        expect(formatTurnDocumentForRead(undefined)).toBeUndefined()
    })
});

test.describe('isReconstructableTurn (#128, #2839)', () => {
    test('requires a turn memory type (agent-interaction or session-init) and all three split fields as strings', () => {
        expect(isReconstructableTurn({type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'})).toBe(true);
        expect(isReconstructableTurn({type: 'session-init',      prompt: 'p', thought: 't', response: 'r'})).toBe(true);
        expect(isReconstructableTurn({type: 'agent-interaction', prompt: '',  thought: '',  response: ''})).toBe(true);
        expect(isReconstructableTurn({type: 'agent-interaction'})).toBe(false);
        expect(isReconstructableTurn({type: 'session-init'})).toBe(false);
        expect(isReconstructableTurn({type: 'agent-interaction', prompt: 'p', thought: 't'})).toBe(false);
        expect(isReconstructableTurn({type: 'summary', prompt: 'p', thought: 't', response: 'r'})).toBe(false);
        expect(isReconstructableTurn(null)).toBe(false);
    });

    test('resolveTurnDocumentForRead reconstructs session-init turns identically when stored document is dropped', () => {
        const meta = {type: 'session-init', prompt: 'Session Initialization', thought: 'Loaded context.', response: 'I am ready.'};
        expect(resolveTurnDocumentForRead({documents: [], metadata: meta}))
            .toBe(composeTurnDocumentText(meta));
    });
});

test.describe('toChromaRecordSets (#128)', () => {
    const row = (id, document, type = 'agent-interaction') => ({id, embedding: [0.1], metadata: {type}, document});

    test('splits a mixed batch into a set with documents and a set without, never a null entry', () => {
        expect(toChromaRecordSets([row('a', 'stored a'), row('b', null), row('c', '', 'summary')])).toEqual([
            {ids: ['a', 'c'], embeddings: [[0.1], [0.1]], metadatas: [{type: 'agent-interaction'}, {type: 'summary'}], documents: ['stored a', '']},
            {ids: ['b'],      embeddings: [[0.1]],        metadatas: [{type: 'agent-interaction'}]}
        ]);
    });

    test('returns one set when every row agrees, and none for no rows', () => {
        expect(toChromaRecordSets([row('a', null)])).toEqual([{ids: ['a'], embeddings: [[0.1]], metadatas: [{type: 'agent-interaction'}]}]);
        expect(toChromaRecordSets([])).toEqual([]);
    });
});
