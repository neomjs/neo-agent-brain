import Base                                    from 'neo.mjs/src/core/Base.mjs';
import {findLeadingJsDoc, inspectSourceModule} from '../helpers/inspectSourceModule.mjs';
import logger                                  from '../../../mcp/server/knowledge-base/logger.mjs';

/**
 * @summary Wraps pure module inspection with Knowledge Base parse-failure logging.
 * @param {String} content Raw module source.
 * @param {String} filePath Repository-relative source path.
 * @param {Object} [options]
 * @param {Boolean} [options.strict=false]
 * @returns {Object|null}
 * @private
 */
function parseModuleSource(content, filePath, {strict = false} = {}) {
    try {
        const inspected = inspectSourceModule(content, filePath, {strict});

        if (inspected?.parseFailed) {
            logger.warn(`Failed to parse source file ${filePath}: ${inspected.message}`);
            return null
        }

        return inspected
    } catch (error) {
        if (error?.code === 'KB_SOURCE_PARSE_FAILED') {
            logger.warn(`Failed to parse source file ${filePath}: ${error.details?.causeMessage || error.message}`);
        }

        throw error
    }
}

/**
 * @summary Formats a disambiguated method chunk name preserving private identifiers,
 * getter/setter accessor kinds, and literal computed keys.
 * @param {Object} node ESTree `MethodDefinition` node.
 * @returns {String}
 * @private
 */
function formatMethodName(node) {
    let baseName;

    if (node.key?.type === 'PrivateIdentifier') {
        baseName = `#${node.key.name}`;
    } else if (node.computed) {
        baseName = node.key?.type === 'Literal' ? String(node.key.value) : '[computed]';
    } else if (node.key?.type === 'Identifier') {
        baseName = node.key.name;
    } else if (node.key?.type === 'Literal') {
        baseName = String(node.key.value);
    } else {
        baseName = '[computed]';
    }

    if (node.kind === 'get' || node.kind === 'set') {
        return `${node.kind} ${baseName}`
    }

    return baseName
}

/**
 * @summary Resolves one class's superclass from the hierarchy map and records coverage when the
 * class declares an `extends` clause.
 * @param {Object} cls Per-class descriptor from `inspectSourceModule`.
 * @param {Object} hierarchy Authoritative `className -> superClassName` map.
 * @param {Object|null} coverage Optional `{declared, resolved}` accumulator.
 * @returns {String}
 * @private
 */
function resolveClassSuper(cls, hierarchy, coverage) {
    let superClass = '';

    if (cls.className && hierarchy[cls.className]) {
        superClass = hierarchy[cls.className];
    }

    if (coverage && cls.className && cls.declaresSuper) {
        coverage.declared++;
        superClass && coverage.resolved++;
    }

    return superClass
}

/**
 * @summary Builds a compact `module-context` slice from imports, non-function top-level variable
 * declarations, and the primary class header without duplicating free-function or secondary-class
 * bodies that emit their own dedicated chunks.
 * @param {String} content Raw module source.
 * @param {Array<Object>} comments Acorn comment records.
 * @param {Object} ast Module AST.
 * @param {Array<Object>} contextNodes Top-level import and non-function variable nodes.
 * @param {Object|null} primaryClass Primary class descriptor, if any.
 * @returns {{text: String, lineStart: Number, lineEnd: Number}|null}
 * @private
 */
function buildModuleContext(content, comments, ast, contextNodes, primaryClass) {
    const
        bodySet       = new Set(ast.body),
        firstBodyStmt = ast.body[0] || null,
        contextRanges = [],
        parts         = [];
    let
        lineStart = null,
        lineEnd   = 0;

    for (const node of contextNodes) {
        const
            isBodyStmt = bodySet.has(node),
            jsdoc      = findLeadingJsDoc(content, comments, node.start),
            start      = (isBodyStmt && node === firstBodyStmt) ? 0 : (jsdoc ? jsdoc.start : node.start),
            startLine  = (isBodyStmt && node === firstBodyStmt) ? 1 : (jsdoc ? jsdoc.line : node.loc.start.line),
            end        = node.end,
            endLine    = node.loc.end.line,
            previous   = contextRanges[contextRanges.length - 1],
            canMerge   = Boolean(
                previous
                && previous.isBodyStmt
                && isBodyStmt
                && !ast.body.some(stmt => stmt.start >= previous.end && stmt.end <= node.start)
            );

        if (canMerge) {
            previous.end     = end;
            previous.endLine = Math.max(previous.endLine, endLine);
        } else {
            contextRanges.push({start, end, startLine, endLine, isBodyStmt});
        }
    }

    for (const range of contextRanges) {
        const text = content.substring(range.start, range.end).trim();

        if (text) {
            parts.push(text);
            if (lineStart === null) {
                lineStart = range.startLine;
            }
            lineEnd = Math.max(lineEnd, range.endLine);
        }
    }

    if (primaryClass && Boolean(primaryClass.classDefinition)) {
        const
            useFileStart = contextRanges.length === 0 && primaryClass.stmtNode === firstBodyStmt,
            headerStart  = useFileStart
                ? 0
                : (primaryClass.jsdoc ? primaryClass.jsdoc.start : primaryClass.stmtStart),
            headerLine   = useFileStart
                ? 1
                : (primaryClass.jsdoc ? primaryClass.jsdoc.line : primaryClass.stmtNode.loc.start.line),
            headerEnd    = primaryClass.classNode.body.start + 1,
            headerText   = content.substring(headerStart, headerEnd).trim();

        if (headerText) {
            parts.push(headerText);
            if (lineStart === null) {
                lineStart = headerLine;
            }
            lineEnd = Math.max(lineEnd, primaryClass.classNode.body.loc.start.line);
        }
    }

    const text = parts.join('\n\n').trim();

    if (!text) {
        return null
    }

    return {
        text,
        lineStart: Math.max(1, lineStart ?? 1),
        lineEnd  : Math.max(lineStart ?? 1, lineEnd || ast.loc.end.line)
    }
}

/**
 * @summary Parses Neo.mjs source files into granular knowledge chunks.
 *
 * This parser decomposes ES modules (source code) into semantically meaningful chunks,
 * providing the Knowledge Base with deep insight into implementation details, not just
 * API signatures.
 *
 * It identifies and extracts:
 * 1.  **Module Context:** Imports, top-level non-function variables, and the class definition header.
 * 2.  **Class Properties:** Static and instance fields (excluding `config`) with leading JSDoc.
 * 3.  **Config Block:** The entire `static config` object as a single, cohesive unit with leading JSDoc.
 * 4.  **Methods:** Individual class methods including their bodies and leading JSDoc.
 * 5.  **Functions:** Top-level function declarations and exported arrow/function helpers with leading JSDoc.
 *
 * It uses AST parsing (via `acorn`) to robustly handle the code structure.
 *
 * @class Neo.ai.services.knowledge-base.parser.SourceParser
 * @extends Neo.core.Base
 * @singleton
 */
class SourceParser extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.knowledge-base.parser.SourceParser'
         * @protected
         */
        className: 'Neo.ai.services.knowledge-base.parser.SourceParser',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @summary Describes one module's classes and import-bound superclasses using the same AST
     * walk as chunk generation.
     * @param {String} content Raw file content.
     * @param {String} filePath Repository-relative file path.
     * @param {Object} [options]
     * @param {Boolean} [options.strict=false]
     * @returns {{className: String, declaresSuper: Boolean, superClassReference: Object|null, imports: Object[], classes: ReadonlyArray<Object>}|null}
     */
    describeClass(content, filePath, {strict = false} = {}) {
        const inspected = parseModuleSource(content, filePath, {strict});

        if (!inspected) {
            return null
        }

        return Object.freeze({
            className          : inspected.className,
            declaresSuper      : inspected.declaresSuper,
            superClassReference: inspected.superClassReference,
            imports            : inspected.imports,
            classes            : Object.freeze(inspected.classes.map(cls => Object.freeze({
                className          : cls.className,
                declaresSuper      : cls.declaresSuper,
                superClassReference: cls.superClassReference
            })))
        })
    }

    /**
     * @summary Parses a Neo.mjs or Brain ES module into granular semantic chunks with leading JSDoc.
     * @param {String} content The raw file content.
     * @param {String} filePath The relative file path.
     * @param {String} [defaultType='src'] The type to assign to chunks (e.g., 'src', 'app', 'example').
     * @param {Object} [hierarchy={}] The authoritative class hierarchy map.
     * @param {Object} [coverage=null] Optional `{declared, resolved}` accumulator, incremented in
     *     place for every top-level class declaring a superclass. Passed in rather than returned so
     *     callers measure the SAME universe the chunks come from — a reimplemented scan measures
     *     its own, which is the producer/consumer mismatch this area exists to fix.
     * @param {Object} [options]
     * @param {Boolean} [options.strict=false] Refuse malformed input with a coded error instead of
     *     publishing the legacy empty-array result. Repository materialization enables this because
     *     an empty yield can become deletion authority; the legacy corpus path deliberately does not.
     * @returns {Array<Object>} An array of chunks.
     */
    parse(content, filePath, defaultType='src', hierarchy={}, coverage=null, {strict = false} = {}) {
        const inspected = parseModuleSource(content, filePath, {strict});

        if (!inspected) {
            return []
        }

        ({content} = inspected);

        const {
            ast,
            comments,
            contextNodes,
            classes,
            primaryClass,
            functionNodes
        } = inspected;
        const chunks       = [];
        const superByClass = new Map();

        // Resolve superclasses and record hierarchy-coverage tallies per top-level class so the
        // measured universe matches the emitted chunks across single-class and multi-class modules.
        for (const cls of classes) {
            superByClass.set(cls, resolveClassSuper(cls, hierarchy, coverage));
        }

        const primaryMeta = {
            className: primaryClass?.className || '',
            extends  : primaryClass ? (superByClass.get(primaryClass) || '') : ''
        };

        // 1. Extract Module Context Chunk
        const moduleContext = buildModuleContext(content, comments, ast, contextNodes, primaryClass);

        if (moduleContext) {
            chunks.push({
                type      : defaultType,
                kind      : 'module-context',
                name      : `${filePath} - [Module Context]`,
                content   : moduleContext.text,
                source    : filePath,
                line_start: moduleContext.lineStart,
                line_end  : moduleContext.lineEnd,
                ...primaryMeta
            });
        }

        // 2. Extract per-class definitions, properties, configs, and methods
        const isMultiClass = classes.length > 1;

        for (const cls of classes) {
            const
                meta         = {className: cls.className, extends: superByClass.get(cls) || ''},
                memberPrefix = isMultiClass && cls.className ? `${cls.className} - ` : '',
                methodPrefix = isMultiClass && cls.className ? `${cls.className}.` : '';

            if (isMultiClass && cls !== primaryClass && Boolean(cls.classDefinition)) {
                const
                    headerStart = cls.jsdoc ? cls.jsdoc.start : cls.stmtStart,
                    headerLine  = cls.jsdoc ? cls.jsdoc.line : cls.stmtNode.loc.start.line,
                    headerText  = content.substring(headerStart, cls.classNode.body.start + 1).trim();

                if (headerText) {
                    chunks.push({
                        type      : defaultType,
                        kind      : 'module-context',
                        name      : `${filePath} - ${cls.className || 'class'} - [Class Definition]`,
                        content   : headerText,
                        source    : filePath,
                        line_start: headerLine,
                        line_end  : cls.classNode.body.loc.start.line,
                        ...meta
                    });
                }
            }

            if (cls.propertyNodes.length > 0) {
                const firstJsDoc   = findLeadingJsDoc(content, comments, cls.propertyNodes[0].start);
                const propsContent = cls.propertyNodes.map(node => {
                    const jsdoc = findLeadingJsDoc(content, comments, node.start);
                    return content.substring(jsdoc ? jsdoc.start : node.start, node.end)
                }).join('\n\n');

                chunks.push({
                    type      : defaultType,
                    kind      : 'class-properties',
                    name      : `${filePath} - ${memberPrefix}[Class Properties]`,
                    content   : propsContent,
                    source    : filePath,
                    line_start: firstJsDoc ? firstJsDoc.line : cls.propertyNodes[0].loc.start.line,
                    line_end  : cls.propertyNodes[cls.propertyNodes.length - 1].loc.end.line,
                    ...meta
                });
            }

            if (cls.configNode) {
                const configJsDoc = findLeadingJsDoc(content, comments, cls.configNode.start);

                chunks.push({
                    type      : defaultType,
                    kind      : 'class-config',
                    name      : `${filePath} - ${memberPrefix}[Config]`,
                    content   : content.substring(configJsDoc ? configJsDoc.start : cls.configNode.start, cls.configNode.end),
                    source    : filePath,
                    line_start: configJsDoc ? configJsDoc.line : cls.configNode.loc.start.line,
                    line_end  : cls.configNode.loc.end.line,
                    ...meta
                });
            }

            cls.methodNodes.forEach(node => {
                const
                    methodJsDoc = findLeadingJsDoc(content, comments, node.start),
                    methodName  = formatMethodName(node);

                chunks.push({
                    type      : defaultType,
                    kind      : 'method',
                    name      : `${filePath} - ${methodPrefix}${methodName}()`,
                    content   : content.substring(methodJsDoc ? methodJsDoc.start : node.start, node.end),
                    source    : filePath,
                    line_start: methodJsDoc ? methodJsDoc.line : node.loc.start.line,
                    line_end  : node.loc.end.line,
                    ...meta
                });
            });
        }

        // 3. Extract Top-Level Function Chunks
        functionNodes.forEach(fn => {
            const startOffset = fn.jsdoc ? fn.jsdoc.start : fn.node.start;

            chunks.push({
                type      : defaultType,
                kind      : 'function',
                name      : `${filePath} - ${fn.name}()`,
                content   : content.substring(startOffset, fn.node.end),
                source    : filePath,
                line_start: fn.jsdoc ? fn.jsdoc.line : fn.node.loc.start.line,
                line_end  : fn.node.loc.end.line,
                className : '',
                extends   : ''
            });
        });

        return chunks;
    }
}

export default Neo.setupClass(SourceParser);
