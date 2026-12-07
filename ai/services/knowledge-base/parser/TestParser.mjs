import * as acorn from 'acorn';
import Base       from 'neo.mjs/src/core/Base.mjs';
import logger     from '../../../mcp/server/knowledge-base/logger.mjs';

const
    TEST_MODIFIERS     = new Set(['only', 'skip', 'fixme', 'fail', 'slow']),
    DESCRIBE_MODIFIERS = new Set(['only', 'skip', 'fixme', 'serial', 'parallel']),
    MAX_HEADER_CHARS   = 1200,
    MAX_OUTLINE_CHARS  = 5500;

/**
 * @summary Extracts compact file- and `test.describe`-level outlines from Playwright test files.
 *
 * Emits one bounded outline chunk per top-level `test.describe` suite (plus one file-level chunk
 * for standalone top-level `test()` calls, if any) containing the file's imports, suite headings,
 * test titles, and exact `[Lstart-Lend]` line coordinates. Preserves the multi-tenant
 * `query_documents(type: 'test')` spec-discovery contract while cutting vector volume sharply
 * compared to per-test-case body chunks.
 *
 * @class Neo.ai.services.knowledge-base.parser.TestParser
 * @extends Neo.core.Base
 * @singleton
 */
class TestParser extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.parser.TestParser'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.parser.TestParser',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Extracts a static string or template title from a `test` / `test.describe` call.
     * @param {Object} node Acorn `CallExpression` node.
     * @param {String} fallback Default label when title is dynamic.
     * @returns {String}
     * @protected
     */
    extractTitle(node, fallback) {
        const first = node?.arguments?.[0];

        if (!first) return fallback;
        if (first.type === 'Literal' && typeof first.value === 'string') return first.value;
        if (first.type === 'TemplateLiteral' && Array.isArray(first.quasis)) {
            const text = first.quasis.map(q => q.value?.cooked ?? q.value?.raw ?? '').join('${...}').trim();
            if (text) return text
        }

        return fallback
    }

    /**
     * @summary Classifies a `CallExpression` as a Playwright `describe`, `test`, or neither.
     * @param {Object} node Acorn `CallExpression` node.
     * @returns {'describe'|'test'|null}
     * @protected
     */
    classifyCall(node) {
        const
            callee     = node?.callee,
            hasHandler = (node?.arguments || []).some(arg =>
                arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression');

        if (!callee || !hasHandler) return null;

        if (callee.type === 'Identifier' && callee.name === 'test') return 'test';

        if (callee.type === 'MemberExpression' && !callee.computed) {
            if (callee.object?.type === 'Identifier' && callee.object.name === 'test') {
                if (callee.property?.name === 'describe') return 'describe';
                if (TEST_MODIFIERS.has(callee.property?.name)) return 'test'
            }

            if (
                callee.object?.type === 'MemberExpression'
                && !callee.object.computed
                && callee.object.object?.type === 'Identifier'
                && callee.object.object.name === 'test'
                && callee.object.property?.name === 'describe'
                && DESCRIBE_MODIFIERS.has(callee.property?.name)
            ) {
                return 'describe'
            }
        }

        return null
    }

    /**
     * @summary Extracts concise file context (leading/post-import module JSDoc + imports) bounded for embedding.
     * @param {String} content Raw file content.
     * @param {Object} ast Parsed Acorn Program node.
     * @param {Array<Object>} comments Acorn comment tokens collected during parse.
     * @param {Number} firstTestStart Character offset of the first `test`/`test.describe` call.
     * @returns {String}
     * @protected
     */
    extractCompactHeader(content, ast, comments = [], firstTestStart = Infinity) {
        const docs = comments
            .filter(comment =>
                comment.type === 'Block'
                && comment.value.startsWith('*')
                && comment.end <= firstTestStart
            )
            .map(comment => `/*${comment.value}*/`.trim());
        const imports = (ast?.body || [])
            .filter(stmt => stmt.type === 'ImportDeclaration')
            .map(stmt => content.slice(stmt.start, stmt.end).trim())
            .filter(Boolean);
        const parts = [...docs, imports.join('\n')].filter(Boolean).join('\n');

        return parts.length > MAX_HEADER_CHARS ? `${parts.slice(0, MAX_HEADER_CHARS - 1)}…` : parts
    }

    /**
     * @summary Splits an outline's entries into bounded chunks so oversized specs never trigger vector shredding.
     * @param {Object} options
     * @returns {Array<Object>}
     * @protected
     */
    emitBoundedChunks({kind, baseName, header, entries, startLine, endLine, filePath}) {
        const
            prefix = header ? `${header}\n` : '',
            budget = Math.max(1000, MAX_OUTLINE_CHARS - prefix.length),
            groups = [];

        let current = [], currentLen = 0;

        for (const entry of entries) {
            const lineLen = entry.line.length + 1;

            if (current.length > 0 && currentLen + lineLen > budget) {
                groups.push(current);
                current    = [];
                currentLen = 0
            }

            current.push(entry);
            currentLen += lineLen
        }

        if (current.length > 0) groups.push(current);

        return groups.map((group, index) => ({
            type      : 'test',
            kind,
            name      : groups.length > 1 ? `${baseName} [part ${index + 1}/${groups.length}]` : baseName,
            content   : [header, ...group.map(item => item.line)].filter(Boolean).join('\n'),
            source    : filePath,
            line_start: groups.length > 1 ? group[0].startLine : startLine,
            line_end  : groups.length > 1 ? group[group.length - 1].endLine : endLine
        }))
    }

    /**
     * @summary Parses a Playwright test file into bounded file- or `test.describe`-level outline chunks.
     * @param {String} content Raw file content.
     * @param {String} filePath Relative file path.
     * @returns {Array<Object>} Array of `type: 'test'` outline chunks (`test-suite` / `test-spec`).
     */
    parse(content, filePath) {
        const comments = [];
        let ast;

        try {
            ast = acorn.parse(content, {
                sourceType : 'module',
                locations  : true,
                ecmaVersion: 'latest',
                onComment  : comments
            })
        } catch (e) {
            logger.warn(`Failed to parse test file ${filePath}: ${e.message}`);
            return []
        }

        const
            topDescribes    = [],
            standaloneTests = [];
        let firstTestStart = Infinity;

        const visit = (node, activeSuite, depth) => {
            if (!node) return;

            if (node.type === 'ExpressionStatement') {
                visit(node.expression, activeSuite, depth);
                return
            }

            if (node.type === 'CallExpression') {
                const callKind = this.classifyCall(node);

                if (callKind === 'test') {
                    if (!activeSuite && Number.isFinite(node.start)) {
                        firstTestStart = Math.min(firstTestStart, node.start)
                    }
                    const
                        title     = this.extractTitle(node, 'Unknown Test'),
                        startLine = node.loc.start.line,
                        endLine   = node.loc.end.line,
                        entry     = {
                            line: `${'  '.repeat(depth)}- test: ${title} [L${startLine}-L${endLine}]`,
                            startLine,
                            endLine
                        };

                    if (activeSuite) activeSuite.entries.push(entry);
                    else standaloneTests.push(entry);
                    return
                }

                if (callKind === 'describe') {
                    if (!activeSuite && Number.isFinite(node.start)) {
                        firstTestStart = Math.min(firstTestStart, node.start)
                    }
                    const
                        title     = this.extractTitle(node, 'Suite'),
                        startLine = node.loc.start.line,
                        endLine   = node.loc.end.line,
                        heading   = {
                            line: `${'  '.repeat(depth)}describe: ${title} [L${startLine}-L${endLine}]`,
                            startLine,
                            endLine
                        };

                    let suite = activeSuite;

                    if (!suite) {
                        suite = {title, startLine, endLine, entries: [heading]};
                        topDescribes.push(suite)
                    } else {
                        suite.entries.push(heading)
                    }

                    (node.arguments || []).forEach(arg => {
                        if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') {
                            visit(arg.body, suite, depth + 1)
                        }
                    });
                    return
                }

                (node.arguments || []).forEach(arg => {
                    if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') {
                        visit(arg.body, activeSuite, depth)
                    }
                });
                return
            }

            if (node.body) {
                if (Array.isArray(node.body)) node.body.forEach(child => visit(child, activeSuite, depth));
                else visit(node.body, activeSuite, depth)
            }
        };

        visit(ast, null, 0);

        if (topDescribes.length === 0 && standaloneTests.length === 0) return [];

        const
            header      = this.extractCompactHeader(content, ast, comments, firstTestStart),
            chunks      = [],
            titleCounts = new Map(),
            titleSeen   = new Map();

        for (const suite of topDescribes) {
            titleCounts.set(suite.title, (titleCounts.get(suite.title) || 0) + 1)
        }

        for (const suite of topDescribes) {
            const count      = titleCounts.get(suite.title);
            const occurrence = (titleSeen.get(suite.title) || 0) + 1;

            titleSeen.set(suite.title, occurrence);

            const baseName = count > 1
                ? `${filePath} - ${suite.title} (#${occurrence})`
                : `${filePath} - ${suite.title}`;

            chunks.push(...this.emitBoundedChunks({
                kind     : 'test-suite',
                baseName,
                header,
                entries  : suite.entries,
                startLine: suite.startLine,
                endLine  : suite.endLine,
                filePath
            }))
        }

        if (standaloneTests.length > 0) {
            chunks.push(...this.emitBoundedChunks({
                kind     : 'test-spec',
                baseName : filePath,
                header,
                entries  : standaloneTests,
                startLine: standaloneTests[0].startLine,
                endLine  : standaloneTests[standaloneTests.length - 1].endLine,
                filePath
            }))
        }

        return chunks
    }
}

export default Neo.setupClass(TestParser);
