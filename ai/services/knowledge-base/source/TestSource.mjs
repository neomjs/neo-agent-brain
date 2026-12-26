import Base       from './Base.mjs';
import TestParser from '../parser/TestParser.mjs';
import fs         from 'fs-extra';
import path       from 'path';
import aiConfig   from '../../../mcp/server/knowledge-base/config.mjs';

/**
 * @summary Extracts knowledge chunks from the Playwright test suite.
 *
 * This source provider recursively scans the `test/playwright` directory for `.spec.mjs` files.
 * It delegates parsing to `TestParser`, which emits bounded file-level test outlines (imports,
 * JSDoc, suite headings, test titles, and line ranges — plus bounded helper outlines for non-test
 * modules) so `query_documents(type: 'test')` locates specs fairly without exploding vector counts.
 *
 * This ensures that the Knowledge Base contains a detailed map of the project's automated
 * testing capabilities, enabling agents to find relevant test cases for regression testing
 * or example usage.
 *
 * @class Neo.ai.services.knowledge-base.source.TestSource
 * @extends Neo.ai.services.knowledge-base.source.Base
 * @singleton
 */
class TestSource extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.source.TestSource'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.source.TestSource',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * Extracts knowledge chunks from the test directory.
     * @param {Object}   writeStream  The JSONL write stream.
     * @param {Function} createHashFn Function to create content hash.
     * @returns {Promise<Number>} The number of chunks extracted.
     */
    async extract(writeStream, createHashFn) {
        // Per-source path from the `sourcePaths` config (SSOT).
        const testPath = aiConfig.sourcePaths.TestSource;
        return await this.indexRawDirectory(writeStream, createHashFn, testPath, 'test', {
            include: ['.mjs'],
            exclude: ['node_modules', 'test-results', 'reports']
        });
    }

    /**
     * @summary Parses assigned Playwright modules from one repository revision.
     * @param {Object} params Repository-bound route invocation.
     * @returns {Promise<{count: Number, yieldedSourcePaths: String[], skippedSourcePaths: Object[]}>}
     */
    async extractFromRepository({context, writeStream, createHashFn} = {}) {
        const
            reader             = this.requireRepositoryReader(context, 'TestSource'),
            assignments        = this.sortTerritoryAssignments(context),
            yieldedSourcePaths = [],
            skippedSourcePaths = [];

        let count = 0;

        for (const assignment of assignments) {
            const
                sourcePath   = assignment.entry.sourcePath,
                relativePath = assignment.relativePath;

            if (
                typeof relativePath !== 'string'
                || !relativePath.endsWith('.mjs')
                || relativePath.split('/').some(segment =>
                    ['node_modules', 'test-results', 'reports'].includes(segment))
            ) {
                skippedSourcePaths.push({sourcePath, reason: 'not-test-module'});
                continue
            }

            const {content, skipped} = await this.readRepositoryText(reader, sourcePath, skippedSourcePaths);
            if (skipped) continue;

            const chunks = TestParser.parse(content, sourcePath);
            if (!chunks.length) chunks.push(TestParser.createFallbackChunk(content, sourcePath));

            count += this.writeChunks({chunks, createHashFn, writeStream});
            yieldedSourcePaths.push(sourcePath);
        }

        return {count, yieldedSourcePaths, skippedSourcePaths};
    }

    /**
     * @summary Recursively scans a directory and indexes Playwright `.mjs` modules.
     * @param {Object}   writeStream          The stream to write chunks to.
     * @param {Function} createHashFn         Function to create content hash.
     * @param {String}   relativePath         The relative path from cwd to scan.
     * @param {String}   [defaultType='test'] Legacy type argument retained for signature compatibility.
     * @param {Object}   [options={}]         Configuration options.
     * @param {String[]} [options.include]    Array of file extensions to include (defaults to `['.mjs']`).
     * @param {String[]} [options.exclude]    Array of directory names to exclude.
     * @returns {Promise<Number>} The number of chunks created.
     * @private
     */
    async indexRawDirectory(writeStream, createHashFn, relativePath, defaultType = 'test', options = {}) {
        const exclude = options.exclude || [],
              include = options.include || ['.mjs'];

        return await this.walkRawDirectory({
            directoryPath: path.resolve(aiConfig.neoRootDir, relativePath),
            relativePath,
            shouldVisit  : ({entry}) => entry.isDirectory() ? !exclude.includes(entry.name) : include.includes(path.extname(entry.name)),
            onFile       : async ({absolutePath, relativeEntryPath}) => {
                const content = await fs.readFile(absolutePath, 'utf-8'),
                      chunks  = TestParser.parse(content, relativeEntryPath);

                if (!chunks.length) chunks.push(TestParser.createFallbackChunk(content, relativeEntryPath));

                return this.writeChunks({chunks, createHashFn, writeStream})
            }
        })
    }
}

export default Neo.setupClass(TestSource);
