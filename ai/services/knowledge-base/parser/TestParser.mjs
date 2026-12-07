import * as acorn from 'acorn';
import Base       from 'neo.mjs/src/core/Base.mjs';
import logger     from '../../../mcp/server/knowledge-base/logger.mjs';

const
    TEST_MODIFIERS     = new Set(['only', 'skip', 'fixme', 'fail', 'slow']),
    DESCRIBE_MODIFIERS = new Set(['only', 'skip', 'fixme', 'serial', 'parallel']),
    MAX_TITLE_CHARS    = 300,
    MAX_HEADER_CHARS   = 1200,
    MAX_OUTLINE_CHARS  = 5500;

/**
 * @summary Extracts one compact bounded file-level outline chunk from each Playwright test file.
 *
 * Emits exactly one `kind: 'test-spec'` outline chunk per spec file (`<= MAX_OUTLINE_CHARS`)
 * containing the file's JSDoc, imports, `test.describe` headings, test titles, and `[Lstart-Lend]`
 * line coordinates. For oversized specs (> 5500 chars), preserves all suite headings first and
 * packs test titles within budget plus an omitted-count summary. Keeping strictly one chunk per
 * file eliminates multi-chunk score inflation in `QueryService.queryDocuments(type: 'test')` while
 * shrinking core test vectors ~11×.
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
     * @summary Truncates a single text value cleanly to `maxChars` with a trailing ellipsis.
     * @param {String} value
     * @param {Number} maxChars
     * @returns {String}
     * @protected
     */
    truncateText(value, maxChars) {
        if (typeof value !== 'string') return '';
        if (value.length <= maxChars) return value;
        return maxChars > 1 ? `${value.slice(0, maxChars - 1)}…` : value.slice(0, maxChars)
    }

    /**
     * @summary Extracts a bounded static string or template title from a `test` / `test.describe` call.
     * @param {Object} node Acorn `CallExpression` node.
     * @param {String} fallback Default label when title is dynamic.
     * @returns {String}
     * @protected
     */
    extractTitle(node, fallback) {
        const first = node?.arguments?.[0];

        if (!first) return fallback;
        if (first.type === 'Literal' && typeof first.value === 'string') {
            const text = first.value.replace(/\s+/gu, ' ').trim();
            return text ? this.truncateText(text, MAX_TITLE_CHARS) : fallback
        }
        if (first.type === 'TemplateLiteral' && Array.isArray(first.quasis)) {
            const text = first.quasis.map(q => q.value?.cooked ?? q.value?.raw ?? '').join('${...}').replace(/\s+/gu, ' ').trim();
            if (text) return this.truncateText(text, MAX_TITLE_CHARS)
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
     * @summary Packs a file's outline entries into strictly one bounded chunk (`<= MAX_OUTLINE_CHARS`).
     *
     * When all entries fit within budget (the common case), every heading and test title is emitted
     * verbatim. When a large spec exceeds budget, suite headings are preserved first and test titles
     * fill the remaining budget in source order, followed by an omitted-count marker so the file
     * emits exactly one vector and never inflates `QueryService` multi-chunk source scoring.
     *
     * @param {Object} options
     * @returns {Object} Single bounded `type: 'test'` chunk (`content.length <= MAX_OUTLINE_CHARS`).
     * @protected
     */
    buildBoundedOutline({header, entries, startLine, endLine, filePath}) {
        const
            boundedHeader = this.truncateText(header || '', MAX_HEADER_CHARS),
            prefixLen     = boundedHeader ? boundedHeader.length + 1 : 0,
            budget        = Math.max(1000, MAX_OUTLINE_CHARS - prefixLen),
            boundedLines  = entries.map(entry => ({
                ...entry,
                line: this.truncateText(entry.line, budget)
            }));

        const fullBody = boundedLines.map(item => item.line).join('\n');

        let body = fullBody;

        if (fullBody.length > budget) {
            const
                footerReserve = 64,
                usableBudget  = Math.max(500, budget - footerReserve),
                kept          = new Array(boundedLines.length).fill(false);

            let used = 0;

            const tryKeep = index => {
                const lineLen = boundedLines[index].line.length;
                const added   = used > 0 ? lineLen + 1 : lineLen;

                if (used + added > usableBudget) return false;
                kept[index] = true;
                used += added;
                return true
            };

            // Pass 1: preserve suite (`describe:`) headings so every section of a huge spec is indexed.
            for (let i = 0; i < boundedLines.length; i++) {
                if (boundedLines[i].isDescribe) tryKeep(i)
            }

            // Pass 2: pack test titles in source order within the remaining character budget.
            for (let i = 0; i < boundedLines.length; i++) {
                if (!kept[i] && !tryKeep(i)) break
            }

            const
                selected = boundedLines.filter((_, i) => kept[i]).map(item => item.line),
                omitted  = boundedLines.length - selected.length;

            if (omitted > 0) {
                const footer    = `- … (+${omitted} more entries in L${startLine}-L${endLine})`;
                const candidate = [...selected, footer].join('\n');
                body = candidate.length <= budget ? candidate : this.truncateText(candidate, budget)
            } else {
                body = selected.join('\n')
            }
        }

        const content = [boundedHeader, body].filter(Boolean).join('\n');

        return {
            type      : 'test',
            kind      : 'test-spec',
            name      : filePath,
            content   : this.truncateText(content, MAX_OUTLINE_CHARS),
            source    : filePath,
            line_start: startLine,
            line_end  : endLine
        }
    }

    /**
     * @summary Produces a bounded fallback `test-spec` outline chunk for non-test helper/fixture modules under `test/playwright/`.
     *
     * Keeps test helpers discoverable under `query_documents(type: 'test')` via their JSDoc, imports,
     * and top-level exported/declared symbol outline without ever emitting an unbounded raw file body.
     *
     * @param {String} content Raw file content.
     * @param {String} filePath Relative file path.
     * @returns {Object} Single bounded `type: 'test'` chunk (`content.length <= MAX_OUTLINE_CHARS`).
     */
    createFallbackChunk(content, filePath) {
        const comments = [];
        let   ast      = null;

        try {
            ast = acorn.parse(content, {
                sourceType : 'module',
                locations  : true,
                ecmaVersion: 'latest',
                onComment  : comments
            })
        } catch {
            return {
                type   : 'test',
                kind   : 'test-spec',
                name   : filePath,
                content: this.truncateText(content, MAX_OUTLINE_CHARS),
                source : filePath
            }
        }

        const
            symbols = [],
            body    = ast?.body || [];
        let firstDeclStart = Infinity;

        const recordDecl = (decl, prefix = '') => {
            if (!decl) return;
            const range = `[L${decl.loc.start.line}-L${decl.loc.end.line}]`;

            if (decl.type === 'FunctionDeclaration' && decl.id?.name) {
                symbols.push(`${prefix}function ${decl.id.name} ${range}`)
            } else if (decl.type === 'ClassDeclaration' && decl.id?.name) {
                symbols.push(`${prefix}class ${decl.id.name} ${range}`)
            } else if (decl.type === 'VariableDeclaration') {
                const names = decl.declarations.map(d => d.id?.name).filter(Boolean);
                if (names.length) symbols.push(`${prefix}${decl.kind} ${names.join(', ')} ${range}`)
            }
        };

        for (const stmt of body) {
            if (stmt.type === 'ImportDeclaration') continue;
            if (Number.isFinite(stmt.start)) firstDeclStart = Math.min(firstDeclStart, stmt.start);

            if (stmt.type === 'ExportNamedDeclaration') {
                if (stmt.declaration) recordDecl(stmt.declaration, 'export ');
                else if (stmt.specifiers?.length) {
                    const exported = stmt.specifiers.map(s => s.exported?.name).filter(Boolean);
                    if (exported.length) symbols.push(`export {${exported.join(', ')}} [L${stmt.loc.start.line}-L${stmt.loc.end.line}]`)
                }
            } else if (stmt.type === 'ExportDefaultDeclaration') {
                const name = stmt.declaration?.id?.name || stmt.declaration?.name || stmt.declaration?.type || 'default';
                symbols.push(`export default ${name} [L${stmt.loc.start.line}-L${stmt.loc.end.line}]`)
            } else {
                recordDecl(stmt)
            }
        }

        const header  = this.extractCompactHeader(content, ast, comments, firstDeclStart);
        const outline = [header, ...symbols.map(line => `- ${line}`)].filter(Boolean).join('\n');

        return {
            type   : 'test',
            kind   : 'test-spec',
            name   : filePath,
            content: this.truncateText(outline || content, MAX_OUTLINE_CHARS),
            source : filePath
        }
    }

    /**
     * @summary Parses a Playwright test file into bounded file-level outline chunks (`<= MAX_OUTLINE_CHARS`).
     * @param {String} content Raw file content.
     * @param {String} filePath Relative file path.
     * @returns {Array<Object>} Array of `type: 'test'` outline chunks (`kind: 'test-spec'`).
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

        const entries        = [];
        let   firstTestStart = Infinity;

        const visit = (node, depth) => {
            if (!node) return;

            if (node.type === 'ExpressionStatement') {
                visit(node.expression, depth);
                return
            }

            if (node.type === 'CallExpression') {
                const callKind = this.classifyCall(node);

                if (callKind === 'test') {
                    if (depth === 0 && Number.isFinite(node.start)) {
                        firstTestStart = Math.min(firstTestStart, node.start)
                    }
                    const
                        title     = this.extractTitle(node, 'Unknown Test'),
                        startLine = node.loc.start.line,
                        endLine   = node.loc.end.line;

                    entries.push({
                        line: `${'  '.repeat(depth)}- test: ${title} [L${startLine}-L${endLine}]`,
                        startLine,
                        endLine
                    });
                    return
                }

                if (callKind === 'describe') {
                    if (depth === 0 && Number.isFinite(node.start)) {
                        firstTestStart = Math.min(firstTestStart, node.start)
                    }
                    const
                        title     = this.extractTitle(node, 'Suite'),
                        startLine = node.loc.start.line,
                        endLine   = node.loc.end.line;

                    entries.push({
                        line      : `${'  '.repeat(depth)}describe: ${title} [L${startLine}-L${endLine}]`,
                        isDescribe: true,
                        startLine,
                        endLine
                    });

                    (node.arguments || []).forEach(arg => {
                        if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') {
                            visit(arg.body, depth + 1)
                        }
                    });
                    return
                }

                (node.arguments || []).forEach(arg => {
                    if (arg?.type === 'ArrowFunctionExpression' || arg?.type === 'FunctionExpression') {
                        visit(arg.body, depth)
                    }
                });
                return
            }

            if (node.body) {
                if (Array.isArray(node.body)) node.body.forEach(child => visit(child, depth));
                else visit(node.body, depth)
            }
        };

        visit(ast, 0);

        if (entries.length === 0) return [];

        const header = this.extractCompactHeader(content, ast, comments, firstTestStart);

        return [this.buildBoundedOutline({
            header,
            entries,
            startLine: entries[0].startLine,
            endLine  : Math.max(...entries.map(item => item.endLine)),
            filePath
        })]
    }
}

export default Neo.setupClass(TestParser);
