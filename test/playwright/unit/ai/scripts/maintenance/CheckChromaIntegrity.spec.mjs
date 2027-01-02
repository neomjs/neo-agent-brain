import {execFile}     from 'child_process';
import fs             from 'fs-extra';
import os             from 'os';
import path           from 'path';
import {promisify}    from 'util';
import {test, expect} from '@playwright/test';
import {
    applyVectorQueueTail,
    auditChromaVectorCoverage,
    auditCollectionDocumentPresence,
    auditCollectionVectorDimensions,
    classifySqliteCheck,
    compareMetadataToVectorIds,
    countFailedApiSteps,
    DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE,
    DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE,
    enumerateMetadataVectorDrift,
    normalizeExportabilitySampleSize,
    normalizeVectorCoverageSampleSize,
    printHuman,
    probeCollection,
    probeStoredEmbeddingExportability,
    readVectorIndexIds,
    readVectorQueueTail,
    resolveCollectionNames,
    resolveSqlitePath
} from '../../../../../../ai/scripts/maintenance/checkChromaIntegrity.mjs';

const execFileAsync = promisify(execFile);

test.describe('checkChromaIntegrity maintenance helpers', () => {
    test('classifies SQLite pragma output strictly', () => {
        expect(classifySqliteCheck('ok\n')).toEqual({
            ok    : true,
            output: 'ok'
        });

        expect(classifySqliteCheck('malformed inverted index for FTS5 table main.embedding_fulltext_search\n')).toEqual({
            ok    : false,
            output: 'malformed inverted index for FTS5 table main.embedding_fulltext_search'
        });
    });

    test('resolves the default Chroma SQLite path from the Memory Core config', () => {
        const sqlitePath = resolveSqlitePath({
            memoryCoreConfig: {
                engines: {
                    chroma: {
                        dataDir: '/tmp/neo-chroma'
                    }
                }
            }
        });

        expect(sqlitePath).toBe('/tmp/neo-chroma/chroma.sqlite3');
    });

    test('uses the configured KB and MC collection names', () => {
        expect(resolveCollectionNames({
            knowledgeBaseConfig: {
                collectionName: 'kb'
            },
            memoryCoreConfig: {
                collections: {
                    memory : 'memory',
                    session: 'sessions',
                    graph  : 'graph'
                }
            }
        })).toEqual(['kb', 'memory', 'sessions', 'graph']);
    });

    test('counts failed API probe steps', () => {
        expect(countFailedApiSteps([{
            steps: [{ok: true}, {ok: false}]
        }, {
            steps: [{ok: false}, {ok: false}]
        }])).toBe(3);
    });

    test('normalizes invalid exportability sample sizes to the default', () => {
        expect(normalizeExportabilitySampleSize('3')).toBe(3);
        expect(normalizeExportabilitySampleSize('0')).toBe(
            DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE
        );
        expect(normalizeExportabilitySampleSize('bad')).toBe(
            DEFAULT_STORED_EMBEDDING_EXPORTABILITY_SAMPLE_SIZE
        );
    });

    test('normalizes invalid vector coverage sample sizes to the default', () => {
        expect(normalizeVectorCoverageSampleSize('2')).toBe(2);
        expect(normalizeVectorCoverageSampleSize('0')).toBe(
            DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE
        );
        expect(normalizeVectorCoverageSampleSize('bad')).toBe(
            DEFAULT_VECTOR_COVERAGE_SAMPLE_SIZE
        );
    });

    test('compares metadata rows to vector index ids with bounded drift samples', () => {
        expect(compareMetadataToVectorIds({
            metadataIds: ['a', 'b', 'c', 'd'],
            vectorIds  : ['a', 'b', 'extra-1', 'extra-2'],
            sampleSize : 1
        })).toEqual({
            metadataRowCount       : 4,
            vectorIndexIdCount     : 4,
            overlapCount           : 2,
            missingFromVectorCount : 2,
            extraInVectorCount     : 2,
            missingFromVectorSample: ['c'],
            extraInVectorSample    : ['extra-1']
        });
    });

    test('enumerates full metadata/vector drift ids for repair planning', () => {
        expect(enumerateMetadataVectorDrift({
            metadataIds: ['a', 'b', 'missing-a', 'missing-b'],
            vectorIds  : ['a', 'extra']
        })).toEqual({
            allIds          : ['a', 'b', 'missing-a', 'missing-b'],
            vectorIds       : ['a', 'extra'],
            missingVectorIds: ['b', 'missing-a', 'missing-b'],
            extraVectorIds  : ['extra'],
            overlapCount    : 1
        });

        expect(compareMetadataToVectorIds({
            metadataIds   : ['a', 'b', 'missing-a', 'missing-b'],
            vectorIds     : ['a', 'extra'],
            sampleSize    : 1,
            includeFullIds: true
        })).toMatchObject({
            missingFromVectorSample: ['b'],
            extraInVectorSample    : ['extra'],
            allIds                 : ['a', 'b', 'missing-a', 'missing-b'],
            vectorIds              : ['a', 'extra'],
            missingVectorIds       : ['b', 'missing-a', 'missing-b'],
            extraVectorIds         : ['extra']
        });
    });

    test('reports stored-embedding exportability failures per sampled id', async () => {
        const collection = {
            async get(options) {
                if (options.limit) {
                    return {
                        ids: ['good-a', 'bad', 'good-b']
                    }
                }

                if (options.ids[0] === 'bad') {
                    throw new Error('Error finding id')
                }

                return {
                    ids       : options.ids,
                    embeddings: [[0.1, 0.2]]
                }
            }
        };

        const result = await probeStoredEmbeddingExportability({
            collection,
            sampleSize: 3
        });

        expect(result).toEqual({
            label: 'stored embedding exportability',
            ok   : false,
            value: {
                sampled  : 3,
                succeeded: 2,
                failed   : 1,
                failures : [{
                    id   : 'bad',
                    error: 'Error finding id'
                }]
            }
        });
    });

    test('treats empty collections as exportable with zero sampled ids', async () => {
        const collection = {
            async get() {
                return {
                    ids: []
                }
            }
        };

        await expect(probeStoredEmbeddingExportability({
            collection,
            sampleSize: 3
        })).resolves.toEqual({
            label: 'stored embedding exportability',
            ok   : true,
            value: {
                sampled  : 0,
                succeeded: 0,
                failed   : 0,
                failures : []
            }
        });
    });

    test('includes stored exportability when a collection has no ids', async () => {
        const collection = {
            async count() {
                return 0
            },
            async get() {
                return {
                    ids: []
                }
            }
        };

        const result = await probeCollection({
            collection,
            name: 'empty'
        });

        expect(result.steps.map(step => [step.label, step.ok])).toEqual([
            ['count', true],
            ['get ids limit 1', true],
            ['stored embedding exportability', true]
        ]);
    });

    test('keeps stored exportability separate from query health', async () => {
        const collection = {
            async count() {
                return 2
            },
            async get(options) {
                if (options.limit) {
                    return {
                        ids: ['good', 'bad']
                    }
                }

                if (options.ids[0] === 'bad') {
                    throw new Error('Error finding id')
                }

                return {
                    ids       : options.ids,
                    documents : ['doc'],
                    embeddings: [[0.1, 0.2]],
                    metadatas : [{}]
                }
            },
            async query() {
                return {
                    ids      : [['good']],
                    distances: [[0]]
                }
            }
        };

        const result = await probeCollection({
            collection,
            name                   : 'memory',
            exportabilitySampleSize: 2
        });

        expect(result.steps.map(step => [step.label, step.ok])).toEqual([
            ['count', true],
            ['get ids limit 1', true],
            ['get metadata/document by id', true],
            ['get embedding by id', true],
            ['stored embedding exportability', false],
            ['query by existing embedding', true]
        ]);
    });

    test('only an absent index file establishes an empty persisted map', async () => {
        const options = {persistDir: '/virtual', vectorSegmentId: 'vec'},
              denied  = async () => { throw Object.assign(new Error('access denied'), {code: 'EACCES'}); },
              missing = async () => { throw Object.assign(new Error('no python3'), {code: 'ENOENT'}); };

        const lookup = await readVectorIndexIds({...options, fsModule: {lstat: denied}}),
              reader = await readVectorIndexIds({...options, fsModule: {lstat: async () => ({})}, execFn: missing});

        expect(lookup).toMatchObject({ok: false, indexFileAbsent: false, error: 'access denied'});
        expect(reader).toMatchObject({ok: false, error: 'no python3'});
        expect(reader.indexFileAbsent).not.toBe(true);
    });

    test('audits exact vector coverage with duplicate collection rows and missing pickle files', async () => {
        const tmpDir     = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-chroma-coverage-')),
              sqlitePath = path.join(tmpDir, 'chroma.sqlite3'),
              vectorDir  = path.join(tmpDir, 'vec-a'),
              picklePath = path.join(vectorDir, 'index_metadata.pickle');

        try {
            await fs.ensureDir(vectorDir);

            await execFileAsync('sqlite3', [sqlitePath, `
                create table collections (
                    id text primary key,
                    name text not null,
                    dimension integer,
                    database_id text not null
                );
                create table segments (
                    id text primary key,
                    type text not null,
                    scope text not null,
                    collection text not null
                );
                create table embeddings (
                    id integer primary key,
                    segment_id text not null,
                    embedding_id text not null,
                    seq_id blob not null,
                    created_at timestamp not null default current_timestamp,
                    unique(segment_id, embedding_id)
                );
                insert into collections (id, name, dimension, database_id) values
                    ('collection-a', 'neo-native-graph', 4096, 'db-a'),
                    ('collection-b', 'neo-native-graph', 4096, 'db-b');
                insert into segments (id, type, scope, collection) values
                    ('meta-a', 'urn:chroma:segment/metadata/sqlite', 'METADATA', 'collection-a'),
                    ('vec-a', 'urn:chroma:segment/vector/hnsw-local-persisted', 'VECTOR', 'collection-a'),
                    ('meta-b', 'urn:chroma:segment/metadata/sqlite', 'METADATA', 'collection-b'),
                    ('vec-missing', 'urn:chroma:segment/vector/hnsw-local-persisted', 'VECTOR', 'collection-b');
                insert into embeddings (segment_id, embedding_id, seq_id) values
                    ('meta-a', 'a', x'01'),
                    ('meta-a', 'b', x'02'),
                    ('meta-a', 'c', x'03'),
                    ('meta-a', 'missing', x'04'),
                    ('meta-b', 'orphan', x'05');
            `]);

            const pickleScript = [
                'import json, pickle, sys',
                'ids = json.loads(sys.argv[2])',
                'data = {"id_to_label": {id_: index for index, id_ in enumerate(ids)}}',
                'with open(sys.argv[1], "wb") as handle:',
                '    pickle.dump(data, handle)'
            ].join('\n');

            await execFileAsync('python3', [
                '-c',
                pickleScript,
                picklePath,
                JSON.stringify(['a', 'b', 'c', 'extra'])
            ]);

            const result = await auditChromaVectorCoverage({
                snapshotPath   : sqlitePath,
                persistDir     : tmpDir,
                collectionNames: ['neo-native-graph'],
                sampleSize     : 2,
                includeFullIds : true
            });

            expect(result.duplicateCollectionNames).toEqual([{
                name         : 'neo-native-graph',
                collectionIds: ['collection-a', 'collection-b']
            }]);
            expect(result.failedCollections).toBe(2);

            const primary = result.collections.find(row => row.collectionId === 'collection-a');
            expect(primary).toMatchObject({
                name                   : 'neo-native-graph',
                metadataSegmentId      : 'meta-a',
                vectorSegmentId        : 'vec-a',
                duplicateCollectionName: true,
                ok                     : false,
                metadataRowCount       : 4,
                vectorIndexIdCount     : 4,
                overlapCount           : 3,
                missingFromVectorCount : 1,
                extraInVectorCount     : 1,
                missingFromVectorSample: ['missing'],
                extraInVectorSample    : ['extra'],
                allIds                 : ['a', 'b', 'c', 'missing'],
                missingVectorIds       : ['missing'],
                extraVectorIds         : ['extra']
            });

            const missing = result.collections.find(row => row.collectionId === 'collection-b');
            expect(missing).toMatchObject({
                indexFileAbsent        : true,
                duplicateCollectionName: true,
                ok                     : false,
                metadataRowCount       : 1,
                vectorIndexIdCount     : 0,
                missingFromVectorCount : 1,
                extraInVectorCount     : 0,
                missingFromVectorSample: ['orphan'],
                extraInVectorSample    : [],
                allIds                 : ['orphan'],
                missingVectorIds       : ['orphan'],
                extraVectorIds         : []
            });
            expect(missing.error).toContain('Vector index metadata file not found');
        } finally {
            await fs.remove(tmpDir);
        }
    });

    test('folds Chroma embeddings_queue tail entries above vector max_seq_id via execFn and SQLite snapshots, and prints pending counts', async () => {
        // 1. Pure fixture snapshot driven through execFn + fsModule:
        //    - 'persisted' is in both metadata and HNSW (and gets a metadata-only UPDATE in the tail -> stays present, not pending-only)
        //    - 'persisted-del-then-upd' was in HNSW, deleted in the tail (op 3), then touched by UPDATE (op 1, even with vector) -> stays absent (neither missing nor extra)
        //    - 'tail-add-then-meta-upd' gets vector-bearing ADD (op 0, hasVector=1) then metadata-only UPDATE (op 1, hasVector=0) -> present + pendingInQueue
        //    - 'tail-upserted' gets vector-bearing UPSERT (op 2, hasVector=1) -> present + pendingInQueue
        //    - 'tail-add-del-upd' gets vector-bearing ADD, then DELETE, then UPDATE -> stays absent (not resurrected)
        //    - 'update-only-meta' (op 1, hasVector=0) and 'update-only-vec' (op 1, hasVector=1) have no HNSW label -> remain missingFromVector
        //    - 'truly-missing' is in metadata with no vector in HNSW and no queue tail entry -> remains missingFromVector
        const fixtureExecFn = async (cmd, args) => {
            if (cmd === 'python3') {
                return {stdout: JSON.stringify(['persisted', 'persisted-del-then-upd'])};
            }

            const sql = args.at(-1);
            if (sql.includes('from collections c')) {
                expect(cmd).toBe('sqlite3');
                expect(args.slice(0, 4)).toEqual(['-readonly', '-json', '-cmd', '.timeout 5000']);
                return {
                    stdout: JSON.stringify([{
                        collectionName   : 'neo-knowledge-base',
                        collectionId     : 'col-kb',
                        databaseId       : 'db-default',
                        dimension        : 4096,
                        metadataSegmentId: 'meta-kb',
                        vectorSegmentId  : 'vec-kb'
                    }])
                };
            }

            if (sql.includes('from embeddings\n')) {
                return {
                    stdout: JSON.stringify([
                        {id: 'persisted'},
                        {id: 'tail-add-then-meta-upd'},
                        {id: 'tail-upserted'},
                        {id: 'update-only-meta'},
                        {id: 'update-only-vec'},
                        {id: 'truly-missing'}
                    ])
                };
            }

            if (sql.includes('from embeddings_queue q')) {
                return {
                    stdout: JSON.stringify([
                        {seqId: 4001, operation: 3, id: 'persisted-del-then-upd', hasVector: 0},
                        {seqId: 4002, operation: 1, id: 'persisted-del-then-upd', hasVector: 1},
                        {seqId: 4003, operation: 0, id: 'tail-add-then-meta-upd', hasVector: 1},
                        {seqId: 4004, operation: 1, id: 'tail-add-then-meta-upd', hasVector: 0},
                        {seqId: 4005, operation: 2, id: 'tail-upserted',          hasVector: 1},
                        {seqId: 4006, operation: 0, id: 'tail-add-del-upd',       hasVector: 1},
                        {seqId: 4007, operation: 3, id: 'tail-add-del-upd',       hasVector: 0},
                        {seqId: 4008, operation: 1, id: 'tail-add-del-upd',       hasVector: 1},
                        {seqId: 4009, operation: 1, id: 'persisted',              hasVector: 0},
                        {seqId: 4010, operation: 1, id: 'update-only-meta',       hasVector: 0},
                        {seqId: 4011, operation: 1, id: 'update-only-vec',        hasVector: 1}
                    ])
                };
            }

            throw new Error(`Unexpected SQL in fixtureExecFn: ${sql}`);
        };

        const execCoverage = await auditChromaVectorCoverage({
            snapshotPath   : '/virtual/chroma.sqlite3',
            persistDir     : '/virtual',
            collectionNames: ['neo-knowledge-base'],
            sampleSize     : 2,
            includeFullIds : true,
            execFn         : fixtureExecFn,
            fsModule       : {lstat: async () => ({})}
        });

        expect(execCoverage.failedCollections).toBe(1);
        expect(execCoverage.collections[0]).toMatchObject({
            name                   : 'neo-knowledge-base',
            ok                     : false,
            metadataRowCount       : 6,
            vectorIndexIdCount     : 3,
            overlapCount           : 3,
            missingFromVectorCount : 3,
            extraInVectorCount     : 0,
            pendingInQueueCount    : 2,
            missingFromVectorSample: ['update-only-meta', 'update-only-vec'],
            extraInVectorSample    : [],
            pendingInQueueSample   : ['tail-add-then-meta-upd', 'tail-upserted'],
            missingVectorIds       : ['update-only-meta', 'update-only-vec', 'truly-missing'],
            extraVectorIds         : [],
            pendingInQueueIds      : ['tail-add-then-meta-upd', 'tail-upserted']
        });

        // 2. Real SQLite snapshot with real vector blobs proving strict `seq_id > max_seq_id` boundary,
        //    vector-bearing ADD -> metadata-only UPDATE, DELETE -> UPDATE non-resurrection, UPDATE-only absence,
        //    topic scoping, clean ok=true when only valid vector-bearing tail rows differ, and CLI printHuman output
        const tmpDir     = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-chroma-queue-tail-')),
              sqlitePath = path.join(tmpDir, 'chroma.sqlite3'),
              vectorDir  = path.join(tmpDir, 'vec-kb'),
              picklePath = path.join(vectorDir, 'index_metadata.pickle');

        try {
            await fs.ensureDir(vectorDir);

            await execFileAsync('sqlite3', [sqlitePath, `
                create table collections (
                    id text primary key,
                    name text not null,
                    dimension integer,
                    database_id text not null
                );
                create table segments (
                    id text primary key,
                    type text not null,
                    scope text not null,
                    collection text not null
                );
                create table embeddings (
                    id integer primary key,
                    segment_id text not null,
                    embedding_id text not null,
                    seq_id blob not null,
                    unique(segment_id, embedding_id)
                );
                create table max_seq_id (
                    segment_id text primary key,
                    seq_id integer
                );
                create table embeddings_queue (
                    seq_id integer primary key,
                    operation integer not null,
                    topic text not null,
                    id text not null,
                    vector blob
                );
                insert into collections (id, name, dimension, database_id) values
                    ('col-kb', 'neo-knowledge-base', 2, 'db-default');
                insert into segments (id, type, scope, collection) values
                    ('meta-kb', 'urn:chroma:segment/metadata/sqlite', 'METADATA', 'col-kb'),
                    ('vec-kb', 'urn:chroma:segment/vector/hnsw-local-persisted', 'VECTOR', 'col-kb');
                insert into max_seq_id (segment_id, seq_id) values
                    ('vec-kb', 1000),
                    ('meta-kb', 1006);
                insert into embeddings (segment_id, embedding_id, seq_id) values
                    ('meta-kb', 'id_1000', x'01'),
                    ('meta-kb', 'id_1002', x'02'),
                    ('meta-kb', 'id_1003', x'03');
                insert into embeddings_queue (seq_id, operation, topic, id, vector) values
                    (999,  0, 'persistent://default/default/col-kb',    'stale-gutted-before-watermark', x'0000803f00000000'),
                    (1000, 0, 'persistent://default/default/col-kb',    'id_1000',                       x'0000803f00000000'),
                    (1001, 3, 'persistent://default/default/col-kb',    'id_deleted_in_tail',            null),
                    (1002, 1, 'persistent://default/default/col-kb',    'id_deleted_in_tail',            x'0000803f00000000'),
                    (1003, 0, 'persistent://default/default/col-kb',    'id_1002',                       x'0000803f00000000'),
                    (1004, 1, 'persistent://default/default/col-kb',    'id_1002',                       null),
                    (1005, 2, 'persistent://default/default/col-kb',    'id_1003',                       x'000000000000803f'),
                    (1006, 0, 'persistent://default/default/other-col', 'foreign-topic-row',             x'0000803f00000000');
            `]);

            const pickleScript = [
                'import json, pickle, sys',
                'ids = json.loads(sys.argv[2])',
                'data = {"id_to_label": {id_: index for index, id_ in enumerate(ids)}}',
                'with open(sys.argv[1], "wb") as handle:',
                '    pickle.dump(data, handle)'
            ].join('\n');

            await execFileAsync('python3', ['-c', pickleScript, picklePath, JSON.stringify(['id_1000', 'id_deleted_in_tail'])]);

            const tailRows = await readVectorQueueTail({
                snapshotPath   : sqlitePath,
                collectionId   : 'col-kb',
                vectorSegmentId: 'vec-kb',
                execFn         : execFileAsync
            });
            expect(tailRows).toEqual([
                {seqId: 1001, operation: 3, id: 'id_deleted_in_tail', hasVector: false},
                {seqId: 1002, operation: 1, id: 'id_deleted_in_tail', hasVector: true},
                {seqId: 1003, operation: 0, id: 'id_1002',            hasVector: true},
                {seqId: 1004, operation: 1, id: 'id_1002',            hasVector: false},
                {seqId: 1005, operation: 2, id: 'id_1003',            hasVector: true}
            ]);

            const cleanCoverage = await auditChromaVectorCoverage({
                snapshotPath   : sqlitePath,
                persistDir     : tmpDir,
                collectionNames: ['neo-knowledge-base'],
                sampleSize     : 5,
                includeFullIds : true,
                execFn         : execFileAsync
            });

            expect(cleanCoverage.failedCollections).toBe(0);
            expect(cleanCoverage.collections[0]).toMatchObject({
                ok                    : true,
                metadataRowCount      : 3,
                vectorIndexIdCount    : 3,
                overlapCount          : 3,
                missingFromVectorCount: 0,
                extraInVectorCount    : 0,
                pendingInQueueCount   : 2,
                pendingInQueueSample  : ['id_1002', 'id_1003'],
                missingVectorIds      : [],
                extraVectorIds        : [],
                pendingInQueueIds     : ['id_1002', 'id_1003']
            });

            // Insert a gutted metadata row touched only by SQLite UPDATE (both null-vector and vector-bearing) + a null-vector ADD: all stay missing
            await execFileAsync('sqlite3', [sqlitePath, `
                insert into embeddings (segment_id, embedding_id, seq_id) values
                    ('meta-kb', 'gutted_meta_update', x'04'),
                    ('meta-kb', 'gutted_vec_update',  x'05'),
                    ('meta-kb', 'null_vec_add',       x'06');
                insert into embeddings_queue (seq_id, operation, topic, id, vector) values
                    (1007, 1, 'persistent://default/default/col-kb', 'gutted_meta_update', null),
                    (1008, 1, 'persistent://default/default/col-kb', 'gutted_vec_update',  x'0000803f00000000'),
                    (1009, 0, 'persistent://default/default/col-kb', 'null_vec_add',       null);
            `]);

            const guttedCoverage = await auditChromaVectorCoverage({
                snapshotPath   : sqlitePath,
                persistDir     : tmpDir,
                collectionNames: ['neo-knowledge-base'],
                sampleSize     : 5,
                includeFullIds : true,
                execFn         : execFileAsync
            });

            expect(guttedCoverage.failedCollections).toBe(1);
            expect(guttedCoverage.collections[0]).toMatchObject({
                ok                    : false,
                metadataRowCount      : 6,
                vectorIndexIdCount    : 3,
                overlapCount          : 3,
                missingFromVectorCount: 3,
                extraInVectorCount    : 0,
                pendingInQueueCount   : 2,
                missingVectorIds      : ['gutted_meta_update', 'gutted_vec_update', 'null_vec_add'],
                pendingInQueueIds     : ['id_1002', 'id_1003']
            });

            const lines = [];
            printHuman({
                sqlite  : {sourcePath: sqlitePath, snapshotPath: sqlitePath, checks: [{pragma: 'quick_check', ok: true, output: 'ok'}]},
                coverage: cleanCoverage,
                api     : null
            }, line => lines.push(line));

            expect(lines).toContain('- neo-knowledge-base [col-kb]: ok metadata=3 vector=3 overlap=3 missing=0 extra=0 pending=2');
            expect(lines).toContain('  - pending sample: id_1002, id_1003');

            expect(applyVectorQueueTail({
                vectorIds: ['p1'],
                queueRows: [{seqId: 1, operation: 99, id: 'unknown-op', hasVector: 1}]
            })).toEqual({
                effectiveVectorIds: ['p1'],
                pendingInQueueIds : []
            });
        } finally {
            await fs.remove(tmpDir);
        }
    });
});

test.describe('auditCollectionVectorDimensions — data-integrity dimension fact-gatherer', () => {
    // mock collection: the limit-`get` (no ids) returns the sampled ids; the by-ids `get` returns embeddings.
    function makeDimCollection({ids, embeddings, failOn}) {
        return {
            get: async ({ids: reqIds} = {}) => {
                if (failOn) throw new Error('chroma unavailable');
                if (!reqIds) return {ids};                 // limit-get → ids
                return {ids: reqIds, embeddings};          // by-ids get → embeddings (positionally aligned to ids)
            }
        };
    }

    test('counts present vectors whose dimension differs from expected', async () => {
        const collection = makeDimCollection({
            ids       : ['a', 'b', 'c'],
            embeddings: [new Array(4096).fill(0), new Array(512).fill(0), new Array(4096).fill(0)]  // b is wrong-dim
        });

        expect(await auditCollectionVectorDimensions({collection, collectionName: 'neo-agent-memory', expectedDimension: 4096, sampleSize: 10}))
            .toEqual({collection: 'neo-agent-memory', expectedDimension: 4096, mismatchedVectorCount: 1, sampledCount: 3});
    });

    test('all-matching dimensions -> mismatchedVectorCount 0', async () => {
        const collection = makeDimCollection({ids: ['a', 'b'], embeddings: [new Array(4096).fill(0), new Array(4096).fill(0)]});

        const result = await auditCollectionVectorDimensions({collection, collectionName: 'c', expectedDimension: 4096});
        expect(result.mismatchedVectorCount).toBe(0);
        expect(result.sampledCount).toBe(2);
    });

    test('a missing (null) embedding is NOT a dimension mismatch and NOT a measured vector — marks incomplete (#3047)', async () => {
        const collection = makeDimCollection({ids: ['a', 'b'], embeddings: [new Array(4096).fill(0), null]});

        // the 4096 vector matches; the null is absent-not-wrong-dim and unmeasured, so sampledCount is 1.
        const result = await auditCollectionVectorDimensions({collection, collectionName: 'c', expectedDimension: 4096});
        expect(result.mismatchedVectorCount).toBe(0);
        expect(result.sampledCount).toBe(1);
        expect(result.requestedCount).toBe(2);
        expect(result.incomplete).toBe(true);
        expect(result.error).toContain('missing/non-array embeddings');
    });

    test('rejects short, duplicate, foreign, and length-mismatched embedding replies with measured sampledCount (#3047)', async () => {
        const vec4096 = new Array(4096).fill(0),
              vec512  = new Array(512).fill(0);

        // Short 1-of-4 reply
        const shortRes = await auditCollectionVectorDimensions({
            collection       : {
                get: async ({ids}) => !ids
                    ? {ids: ['a', 'b', 'c', 'd']}
                    : {ids: ['a'], embeddings: [vec512]}
            },
            collectionName   : 'c',
            expectedDimension: 4096
        });
        expect(shortRes).toMatchObject({
            collection           : 'c',
            expectedDimension    : 4096,
            mismatchedVectorCount: 1,
            sampledCount         : 1,
            requestedCount       : 4,
            incomplete           : true
        });
        expect(shortRes.error).toContain('missing 3 of 4');

        // Foreign id with wrong dimension must not increment mismatchedVectorCount or sampledCount
        const foreignRes = await auditCollectionVectorDimensions({
            collection       : {
                get: async ({ids}) => !ids
                    ? {ids: ['a', 'b']}
                    : {ids: ['a', 'foreign'], embeddings: [vec4096, vec512]}
            },
            collectionName   : 'c',
            expectedDimension: 4096
        });
        expect(foreignRes).toMatchObject({
            mismatchedVectorCount: 0,
            sampledCount         : 1,
            requestedCount       : 2,
            incomplete           : true
        });
        expect(foreignRes.error).toContain('1 foreign');

        // Duplicate id is ambiguous and must not inflate sampledCount or mismatch counts
        const dupRes = await auditCollectionVectorDimensions({
            collection       : {
                get: async ({ids}) => !ids
                    ? {ids: ['a', 'b']}
                    : {ids: ['a', 'a'], embeddings: [vec512, vec4096]}
            },
            collectionName   : 'c',
            expectedDimension: 4096
        });
        expect(dupRes).toMatchObject({
            mismatchedVectorCount: 0,
            sampledCount         : 0,
            requestedCount       : 2,
            incomplete           : true
        });
        expect(dupRes.error).toContain('1 duplicate');

        // Length mismatch between returned ids and embeddings rejects positional alignment
        const lenRes = await auditCollectionVectorDimensions({
            collection       : {
                get: async ({ids}) => !ids
                    ? {ids: ['a', 'b']}
                    : {ids: ['a', 'b'], embeddings: [vec512]}
            },
            collectionName   : 'c',
            expectedDimension: 4096
        });
        expect(lenRes).toMatchObject({
            mismatchedVectorCount: 0,
            sampledCount         : 0,
            requestedCount       : 2,
            incomplete           : true
        });
        expect(lenRes.error).toContain('equal-length arrays');
    });

    test('empty / unsampled collection -> mismatchedVectorCount 0, sampledCount 0', async () => {
        const collection = makeDimCollection({ids: [], embeddings: []});

        expect(await auditCollectionVectorDimensions({collection, collectionName: 'c', expectedDimension: 4096}))
            .toEqual({collection: 'c', expectedDimension: 4096, mismatchedVectorCount: 0, sampledCount: 0});
    });

    test('rejects duplicate or invalid ids in the original list response before certifying clean', async () => {
        let secondGetCalled = false;

        const dupListRes = await auditCollectionVectorDimensions({
            collection: {
                get: async ({ids}) => {
                    if (!ids) return {ids: ['A', 'A', 'B']};
                    secondGetCalled = true;
                    return {ids, embeddings: ids.map(() => new Array(4096).fill(0))};
                }
            },
            collectionName   : 'neo-agent-memory',
            expectedDimension: 4096
        });

        expect(secondGetCalled).toBe(false);
        expect(dupListRes).toMatchObject({
            collection           : 'neo-agent-memory',
            expectedDimension    : 4096,
            mismatchedVectorCount: 0,
            sampledCount         : 0,
            requestedCount       : 3,
            incomplete           : true,
            error                : 'invalid-id-list'
        });

        const badListRes = await auditCollectionVectorDimensions({
            collection: {
                get: async ({ids}) => !ids ? {ids: ['A', '', 'B']} : {ids, embeddings: []}
            },
            collectionName   : 'neo-agent-memory',
            expectedDimension: 4096
        });
        expect(badListRes).toMatchObject({
            mismatchedVectorCount: 0,
            sampledCount         : 0,
            requestedCount       : 3,
            incomplete           : true,
            error                : 'invalid-id-list'
        });
    });

    test('a .get failure surfaces as a bounded safe error with a zero count — never throws or leaks provider text', async () => {
        const collection = {
            get: async () => { throw new Error('SYNTHETIC_DIM_PROVIDER_MARKER sensitive detail'); }
        };

        const result = await auditCollectionVectorDimensions({collection, collectionName: 'c', expectedDimension: 4096});
        expect(result.mismatchedVectorCount).toBe(0);
        expect(result.sampledCount).toBe(0);
        expect(result.error).toBe('read-failed');
        expect(JSON.stringify(result)).not.toContain('SYNTHETIC_DIM_PROVIDER_MARKER');
    });
});

test.describe('auditCollectionDocumentPresence — data-integrity WAL-stall-vs-wipe discriminator', () => {
    // mock collection: the by-ids `get` returns documents (and optional metadatas) positionally aligned to the requested ids.
    function makeDocCollection({documents, metadatas = documents.map(() => ({})), failOn}) {
        return {
            get: async ({ids: reqIds} = {}) => {
                if (failOn) throw new Error('SYNTHETIC_DOC_PROVIDER_MARKER sensitive detail');
                return {ids: reqIds, documents, ...(metadatas !== undefined ? {metadatas} : {})};
            }
        };
    }

    test('counts rows whose document is present — the re-embeddable WAL-stall shape', async () => {
        const collection = makeDocCollection({documents: ['memory text', 'another memory', 'third']});

        expect(await auditCollectionDocumentPresence({collection, collectionName: 'neo-agent-memory', ids: ['a', 'b', 'c'], sampleSize: 10}))
            .toEqual({collection: 'neo-agent-memory', documentsPresentCount: 3, sampledCount: 3});
    });

    test('gutted rows — documents absent (null/empty/undefined) -> documentsPresentCount 0 (the unrecoverable wipe shape)', async () => {
        const collection = makeDocCollection({documents: [null, '', undefined]});

        expect((await auditCollectionDocumentPresence({collection, collectionName: 'c', ids: ['a', 'b', 'c']})).documentsPresentCount).toBe(0);
    });

    test('mixed — only non-empty-string documents count', async () => {
        const collection = makeDocCollection({documents: ['present', null, 'also present']});

        const result = await auditCollectionDocumentPresence({collection, collectionName: 'c', ids: ['a', 'b', 'c']});
        expect(result.documentsPresentCount).toBe(2);
        expect(result.sampledCount).toBe(3);
    });

    test('a turn stored without its document counts as recoverable; a non-turn without one does not (#128)', async () => {
        const collection = {
            get: async ({ids}) => ({
                ids,
                documents: [null, 'stored', null],
                metadatas: [{type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'}, {type: 'summary'}, {type: 'summary'}]
            })
        };

        expect(await auditCollectionDocumentPresence({collection, collectionName: 'neo-agent-memory', ids: ['a', 'b', 'c']}))
            .toEqual({collection: 'neo-agent-memory', documentsPresentCount: 2, sampledCount: 3});
    });

    test('a type-only or partial turn without a stored document is NOT recoverable (#128)', async () => {
        const collection = {
            get: async ({ids}) => ({
                ids,
                documents: [null, null, null],
                metadatas: [
                    {type: 'agent-interaction'},
                    {type: 'agent-interaction', prompt: 'p', thought: 't'},
                    {type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'}
                ]
            })
        };

        // Only the complete turn counts: a composed `User Prompt: undefined …` is not source text.
        expect(await auditCollectionDocumentPresence({collection, collectionName: 'neo-agent-memory', ids: ['a', 'b', 'c']}))
            .toEqual({collection: 'neo-agent-memory', documentsPresentCount: 1, sampledCount: 3});
    });

    test('probeCollection reports hasDoc for a documentless turn only when its split fields can rebuild it (#128)', async () => {
        const probe = metadata => probeCollection({
            name      : 'memory',
            collection: {
                count: async () => 1,
                get  : async options => options.limit
                    ? {ids: ['t']}
                    : {ids: options.ids, documents: [null], embeddings: [[0.1, 0.2]], metadatas: [metadata]},
                query: async () => ({ids: [['t']], distances: [[0]]})
            }
        });
        const hasDoc = result => result.steps.find(step => step.label === 'get metadata/document by id').value.hasDoc;

        expect(hasDoc(await probe({type: 'agent-interaction'}))).toBe(false);
        expect(hasDoc(await probe({type: 'agent-interaction', prompt: 'p', thought: 't'}))).toBe(false);
        expect(hasDoc(await probe({type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'}))).toBe(true);
    });

    test('sampleSize caps the ids probed', async () => {
        // chroma returns documents for the 2 requested (sampled) ids only.
        const collection = makeDocCollection({documents: ['t1', 't2']});

        expect(await auditCollectionDocumentPresence({collection, collectionName: 'c', ids: ['a', 'b', 'c'], sampleSize: 2}))
            .toEqual({collection: 'c', documentsPresentCount: 2, sampledCount: 2});
    });

    test('no gutted ids -> zero count, no probe (and no false error)', async () => {
        let   probed     = false;
        const collection = {get: async () => { probed = true; return {ids: [], documents: []}; }};

        expect(await auditCollectionDocumentPresence({collection, collectionName: 'c', ids: []}))
            .toEqual({collection: 'c', documentsPresentCount: 0, sampledCount: 0});
        expect(probed).toBe(false);
    });

    test('a .get failure surfaces as a bounded safe error with a zero count — never throws or leaks provider text', async () => {
        const collection = makeDocCollection({documents: [], failOn: true});

        const result = await auditCollectionDocumentPresence({collection, collectionName: 'c', ids: ['a']});
        expect(result.documentsPresentCount).toBe(0);
        expect(result.sampledCount).toBe(0);
        expect(result.error).toBe('read-failed');
        expect(JSON.stringify(result)).not.toContain('SYNTHETIC_DOC_PROVIDER_MARKER');
    });

    test('preserves unknown when requested metadata is missing or document/metadata entries are malformed (never certifies wipe)', async () => {
        // Expected ID + null document + omitted metadatas -> cannot exclude split-turn text -> unknown (NOT wipe)
        const noMetaRes = await auditCollectionDocumentPresence({
            collection    : {get: async ({ids}) => ({ids, documents: [null]})},
            collectionName: 'neo-agent-memory',
            ids           : ['a']
        });
        expect(noMetaRes).toMatchObject({
            collection           : 'neo-agent-memory',
            documentsPresentCount: 0,
            documentsAbsentCount : 0,
            sampledCount         : 0,
            requestedCount       : 1,
            incomplete           : true
        });

        // Malformed numeric document -> unknown (NOT wipe) even when metadatas is present
        const numericDocRes = await auditCollectionDocumentPresence({
            collection    : {get: async ({ids}) => ({ids, documents: [12345], metadatas: [{kind: 'note'}]})},
            collectionName: 'neo-agent-memory',
            ids           : ['a']
        });
        expect(numericDocRes).toMatchObject({
            documentsPresentCount: 0,
            documentsAbsentCount : 0,
            sampledCount         : 0,
            requestedCount       : 1,
            incomplete           : true
        });

        // Malformed metadata entry alongside null document -> unknown (NOT wipe)
        for (const badMeta of [42, 'corrupt', undefined, []]) {
            const badMetaRes = await auditCollectionDocumentPresence({
                collection    : {get: async ({ids}) => ({ids, documents: [null], metadatas: [badMeta]})},
                collectionName: 'neo-agent-memory',
                ids           : ['a']
            });
            expect(badMetaRes).toMatchObject({
                documentsPresentCount: 0,
                documentsAbsentCount : 0,
                sampledCount         : 0,
                requestedCount       : 1,
                incomplete           : true
            });
        }

        // Controls: verified absence (with plain/null metadata) and complete split turn
        const verifiedAbsentRes = await auditCollectionDocumentPresence({
            collection    : {get: async ({ids}) => ({ids, documents: [null, ''], metadatas: [{kind: 'note'}, null]})},
            collectionName: 'neo-agent-memory',
            ids           : ['a', 'b']
        });
        expect(verifiedAbsentRes).toEqual({
            collection           : 'neo-agent-memory',
            documentsPresentCount: 0,
            sampledCount         : 2
        });

        const completeSplitTurnRes = await auditCollectionDocumentPresence({
            collection    : {
                get: async ({ids}) => ({
                    ids,
                    documents: [null],
                    metadatas: [{type: 'agent-interaction', prompt: 'p', thought: 't', response: 'r'}]
                })
            },
            collectionName: 'neo-agent-memory',
            ids           : ['a']
        });
        expect(completeSplitTurnRes).toEqual({
            collection           : 'neo-agent-memory',
            documentsPresentCount: 1,
            sampledCount         : 1
        });
    });

    test('distinguishes verified absences from omitted, duplicate, foreign, and length-mismatched rows (#3047)', async () => {
        // Omitted row: 2 of 3 returned intact -> documentsAbsentCount MUST be 0 (never proves wipe)
        const omittedRes = await auditCollectionDocumentPresence({
            collection    : {get: async () => ({ids: ['a', 'b'], documents: ['doc-a', 'doc-b']})},
            collectionName: 'c',
            ids           : ['a', 'b', 'c']
        });
        expect(omittedRes).toMatchObject({
            collection           : 'c',
            documentsPresentCount: 2,
            documentsAbsentCount : 0,
            sampledCount         : 2,
            requestedCount       : 3,
            incomplete           : true
        });
        expect(omittedRes.error).toContain('missing 1 of 3');

        // Omitted row + 1 verified absent row -> documentsAbsentCount === 1
        const partialAbsentRes = await auditCollectionDocumentPresence({
            collection    : {get: async () => ({ids: ['a', 'b'], documents: ['doc-a', null], metadatas: [{}, {}]})},
            collectionName: 'c',
            ids           : ['a', 'b', 'c']
        });
        expect(partialAbsentRes).toMatchObject({
            documentsPresentCount: 1,
            documentsAbsentCount : 1,
            sampledCount         : 2,
            requestedCount       : 3,
            incomplete           : true
        });

        // Foreign null row must NEVER count as a verified absence
        const foreignRes = await auditCollectionDocumentPresence({
            collection    : {get: async () => ({ids: ['a', 'foreign'], documents: ['doc-a', null]})},
            collectionName: 'c',
            ids           : ['a', 'b']
        });
        expect(foreignRes).toMatchObject({
            documentsPresentCount: 1,
            documentsAbsentCount : 0,
            sampledCount         : 1,
            requestedCount       : 2,
            incomplete           : true
        });
        expect(foreignRes.error).toContain('1 foreign');

        // Duplicate id is ambiguous and never counts as present or absent
        const dupRes = await auditCollectionDocumentPresence({
            collection    : {get: async () => ({ids: ['a', 'a'], documents: ['doc-a', null]})},
            collectionName: 'c',
            ids           : ['a', 'b']
        });
        expect(dupRes).toMatchObject({
            documentsPresentCount: 0,
            documentsAbsentCount : 0,
            sampledCount         : 0,
            requestedCount       : 2,
            incomplete           : true
        });
        expect(dupRes.error).toContain('1 duplicate');

        // Length mismatch rejects positional alignment with zero verified absences
        const lenRes = await auditCollectionDocumentPresence({
            collection    : {get: async () => ({ids: ['a', 'b'], documents: ['doc-a']})},
            collectionName: 'c',
            ids           : ['a', 'b']
        });
        expect(lenRes).toMatchObject({
            documentsPresentCount: 0,
            documentsAbsentCount : 0,
            sampledCount         : 0,
            requestedCount       : 2,
            incomplete           : true
        });
    });
});
