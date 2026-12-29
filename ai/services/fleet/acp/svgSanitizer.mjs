import crypto from 'node:crypto';

/**
 * Default maximum UTF-8 byte length accepted for raw and sanitized SVG icon payloads (256 KiB).
 * @type {Number}
 */
export const MAX_SVG_BYTES = 256 * 1024;

const
    MAX_ELEMENT_COUNT = 4096,
    MAX_NESTING_DEPTH = 64,
    LOCAL_FRAGMENT_RE = /^#[A-Za-z_][A-Za-z0-9._:-]*$/,
    XML_NAME_RE       = /^[A-Za-z_][A-Za-z0-9._:-]*$/,
    CSS_PROP_NAME_RE  = /^[a-z][a-z0-9-]*$/,
    CSS_SELECTOR_RE   = /^[A-Za-z0-9_\s.#,:>+~*-]+$/,
    STRIP_OBFUSCATE   = /[\u0000-\u0020\u007F-\u009F\u200B-\u200F\uFEFF]+/g,
    DANGEROUS_SCHEMES = Object.freeze([
        'javascript:',
        'vbscript:',
        'livescript:',
        'mocha:',
        'data:',
        'file:',
        'expression(',
        '-moz-binding',
        'behavior:'
    ]),

    /**
     * Active or unsafe elements whose entire subtree (opening tag, attributes, children, and text)
     * is unconditionally dropped.
     * @type {ReadonlySet<String>}
     */
    FORBIDDEN_SUBTREE_ELEMENTS = new Set([
        'script', 'foreignobject', 'iframe', 'object', 'embed', 'applet', 'audio', 'video',
        'animate', 'animatetransform', 'animatemotion', 'animatecolor', 'set', 'handler',
        'listener', 'meta', 'link', 'base', 'form', 'input', 'button', 'textarea', 'select',
        'noscript', 'template', 'canvas', 'portal', 'frame', 'frameset', 'discard', 'mpath',
        'a', 'image', 'feimage', 'metadata'
    ]),

    /**
     * Strict allowlist mapping lowercased SVG tag names to canonical XML casing.
     * @type {ReadonlyMap<String, String>}
     */
    ALLOWED_ELEMENTS = new Map([
        ['svg', 'svg'],
        ['g', 'g'],
        ['defs', 'defs'],
        ['symbol', 'symbol'],
        ['switch', 'switch'],
        ['title', 'title'],
        ['desc', 'desc'],
        ['style', 'style'],
        ['path', 'path'],
        ['circle', 'circle'],
        ['ellipse', 'ellipse'],
        ['rect', 'rect'],
        ['line', 'line'],
        ['polyline', 'polyline'],
        ['polygon', 'polygon'],
        ['text', 'text'],
        ['tspan', 'tspan'],
        ['textpath', 'textPath'],
        ['use', 'use'],
        ['lineargradient', 'linearGradient'],
        ['radialgradient', 'radialGradient'],
        ['stop', 'stop'],
        ['clippath', 'clipPath'],
        ['mask', 'mask'],
        ['pattern', 'pattern'],
        ['marker', 'marker'],
        ['filter', 'filter'],
        ['feblend', 'feBlend'],
        ['fecolormatrix', 'feColorMatrix'],
        ['fecomponenttransfer', 'feComponentTransfer'],
        ['fecomposite', 'feComposite'],
        ['feconvolvematrix', 'feConvolveMatrix'],
        ['fediffuselighting', 'feDiffuseLighting'],
        ['fedisplacementmap', 'feDisplacementMap'],
        ['fedistantlight', 'feDistantLight'],
        ['fedropshadow', 'feDropShadow'],
        ['feflood', 'feFlood'],
        ['fefunca', 'feFuncA'],
        ['fefuncb', 'feFuncB'],
        ['fefuncg', 'feFuncG'],
        ['fefuncr', 'feFuncR'],
        ['fegaussianblur', 'feGaussianBlur'],
        ['femerge', 'feMerge'],
        ['femergenode', 'feMergeNode'],
        ['femorphology', 'feMorphology'],
        ['feoffset', 'feOffset'],
        ['fepointlight', 'fePointLight'],
        ['fespecularlighting', 'feSpecularLighting'],
        ['fespotlight', 'feSpotLight'],
        ['fetile', 'feTile'],
        ['feturbulence', 'feTurbulence']
    ]),

    /**
     * Direct rendered graphic elements that paint visible geometry or text when placed inside a
     * rendered subtree (not solely inside `<defs>`, `<clipPath>`, `<mask>`, `<symbol>`, etc.).
     * @type {ReadonlySet<String>}
     */
    DIRECT_DRAWABLE_ELEMENTS = new Set([
        'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon',
        'text', 'tspan', 'textPath'
    ]),

    /**
     * Non-rendered definition/template containers whose descendants do not paint directly in place.
     * `<symbol>` can still paint when instantiated by a visible local `<use href="#id">`.
     * @type {ReadonlySet<String>}
     */
    NON_RENDERED_CONTAINERS = new Set([
        'defs', 'clipPath', 'mask', 'symbol', 'pattern', 'marker'
    ]),

    /**
     * Elements that produce zero painted geometry even if targeted by a visible `<use href="#id">`.
     * @type {ReadonlySet<String>}
     */
    NON_INSTANTIABLE_USE_TARGETS = new Set([
        'defs', 'clipPath', 'mask', 'pattern', 'marker',
        'linearGradient', 'radialGradient', 'stop', 'filter',
        'style', 'title', 'desc'
    ]),

    /**
     * Elements permitted to retain text node content.
     * @type {ReadonlySet<String>}
     */
    TEXT_CONTAINER_ELEMENTS = new Set([
        'text', 'tspan', 'textPath', 'title', 'desc', 'style'
    ]),

    /**
     * Elements permitted to carry local `#id` fragment `href` / `xlink:href` references.
     * @type {ReadonlySet<String>}
     */
    HREF_ALLOWED_ELEMENTS = new Set([
        'use', 'linearGradient', 'radialGradient', 'pattern', 'textPath'
    ]),

    /**
     * Strict allowlist mapping lowercased attribute names to canonical XML casing.
     * All `on*` event handler attributes are unconditionally excluded.
     * @type {ReadonlyMap<String, String>}
     */
    ALLOWED_ATTRIBUTES = new Map([
        ['id', 'id'], ['class', 'class'], ['style', 'style'], ['lang', 'lang'],
        ['xmlns', 'xmlns'], ['xmlns:xlink', 'xmlns:xlink'], ['xml:space', 'xml:space'],
        ['viewbox', 'viewBox'], ['preserveaspectratio', 'preserveAspectRatio'],
        ['width', 'width'], ['height', 'height'],
        ['x', 'x'], ['y', 'y'], ['x1', 'x1'], ['y1', 'y1'], ['x2', 'x2'], ['y2', 'y2'],
        ['cx', 'cx'], ['cy', 'cy'], ['r', 'r'], ['rx', 'rx'], ['ry', 'ry'],
        ['fx', 'fx'], ['fy', 'fy'], ['fr', 'fr'], ['dx', 'dx'], ['dy', 'dy'],
        ['d', 'd'], ['points', 'points'], ['pathlength', 'pathLength'],
        ['transform', 'transform'], ['transform-origin', 'transform-origin'],
        ['href', 'href'], ['xlink:href', 'xlink:href'],
        ['fill', 'fill'], ['fill-opacity', 'fill-opacity'], ['fill-rule', 'fill-rule'],
        ['stroke', 'stroke'], ['stroke-width', 'stroke-width'], ['stroke-linecap', 'stroke-linecap'],
        ['stroke-linejoin', 'stroke-linejoin'], ['stroke-miterlimit', 'stroke-miterlimit'],
        ['stroke-dasharray', 'stroke-dasharray'], ['stroke-dashoffset', 'stroke-dashoffset'],
        ['stroke-opacity', 'stroke-opacity'],
        ['opacity', 'opacity'], ['color', 'color'], ['display', 'display'], ['visibility', 'visibility'],
        ['overflow', 'overflow'], ['direction', 'direction'], ['unicode-bidi', 'unicode-bidi'],
        ['paint-order', 'paint-order'], ['vector-effect', 'vector-effect'],
        ['shape-rendering', 'shape-rendering'], ['text-rendering', 'text-rendering'],
        ['image-rendering', 'image-rendering'], ['mix-blend-mode', 'mix-blend-mode'],
        ['isolation', 'isolation'], ['color-interpolation', 'color-interpolation'],
        ['color-interpolation-filters', 'color-interpolation-filters'],
        ['clip-path', 'clip-path'], ['clip-rule', 'clip-rule'], ['mask', 'mask'], ['filter', 'filter'],
        ['marker-start', 'marker-start'], ['marker-mid', 'marker-mid'], ['marker-end', 'marker-end'],
        ['offset', 'offset'], ['stop-color', 'stop-color'], ['stop-opacity', 'stop-opacity'],
        ['gradientunits', 'gradientUnits'], ['gradienttransform', 'gradientTransform'],
        ['spreadmethod', 'spreadMethod'],
        ['clippathunits', 'clipPathUnits'], ['maskunits', 'maskUnits'],
        ['maskcontentunits', 'maskContentUnits'], ['mask-type', 'mask-type'],
        ['patternunits', 'patternUnits'], ['patterncontentunits', 'patternContentUnits'],
        ['patterntransform', 'patternTransform'],
        ['markerwidth', 'markerWidth'], ['markerheight', 'markerHeight'],
        ['markerunits', 'markerUnits'], ['refx', 'refX'], ['refy', 'refY'], ['orient', 'orient'],
        ['filterunits', 'filterUnits'], ['primitiveunits', 'primitiveUnits'],
        ['in', 'in'], ['in2', 'in2'], ['result', 'result'], ['mode', 'mode'], ['type', 'type'],
        ['values', 'values'], ['operator', 'operator'], ['k1', 'k1'], ['k2', 'k2'], ['k3', 'k3'], ['k4', 'k4'],
        ['stddeviation', 'stdDeviation'], ['basefrequency', 'baseFrequency'], ['numoctaves', 'numOctaves'],
        ['stitchtiles', 'stitchTiles'], ['seed', 'seed'], ['scale', 'scale'], ['radius', 'radius'],
        ['slope', 'slope'], ['intercept', 'intercept'], ['amplitude', 'amplitude'], ['exponent', 'exponent'],
        ['tablevalues', 'tableValues'], ['edgemode', 'edgeMode'], ['order', 'order'],
        ['kernelmatrix', 'kernelMatrix'], ['divisor', 'divisor'], ['bias', 'bias'],
        ['targetx', 'targetX'], ['targety', 'targetY'], ['preservealpha', 'preserveAlpha'],
        ['kernelunitlength', 'kernelUnitLength'], ['surfacescale', 'surfaceScale'],
        ['specularconstant', 'specularConstant'], ['specularexponent', 'specularExponent'],
        ['diffuseconstant', 'diffuseConstant'], ['limitingconeangle', 'limitingConeAngle'],
        ['azimuth', 'azimuth'], ['elevation', 'elevation'],
        ['pointsatx', 'pointsAtX'], ['pointsaty', 'pointsAtY'], ['pointsatz', 'pointsAtZ'],
        ['xchannelselector', 'xChannelSelector'], ['ychannelselector', 'yChannelSelector'],
        ['flood-color', 'flood-color'], ['flood-opacity', 'flood-opacity'], ['lighting-color', 'lighting-color'],
        ['font-family', 'font-family'], ['font-size', 'font-size'], ['font-style', 'font-style'],
        ['font-weight', 'font-weight'], ['letter-spacing', 'letter-spacing'], ['word-spacing', 'word-spacing'],
        ['text-anchor', 'text-anchor'], ['text-decoration', 'text-decoration'],
        ['dominant-baseline', 'dominant-baseline'], ['alignment-baseline', 'alignment-baseline'],
        ['baseline-shift', 'baseline-shift'], ['writing-mode', 'writing-mode'],
        ['startoffset', 'startOffset'], ['textlength', 'textLength'], ['lengthadjust', 'lengthAdjust'],
        ['method', 'method'], ['spacing', 'spacing'], ['side', 'side'], ['rotate', 'rotate'],
        ['aria-label', 'aria-label'], ['aria-hidden', 'aria-hidden'], ['role', 'role']
    ]),

    /**
     * Strict allowlist of safe SVG presentation CSS properties permitted inside `style` attributes
     * and `<style>` blocks.
     * @type {ReadonlySet<String>}
     */
    ALLOWED_CSS_PROPERTIES = new Set([
        'alignment-baseline', 'baseline-shift', 'clip-path', 'clip-rule', 'color',
        'color-interpolation', 'color-interpolation-filters', 'display', 'dominant-baseline',
        'fill', 'fill-opacity', 'fill-rule', 'filter', 'flood-color', 'flood-opacity',
        'font-family', 'font-size', 'font-style', 'font-weight', 'isolation', 'letter-spacing',
        'lighting-color', 'marker', 'marker-end', 'marker-mid', 'marker-start', 'mask',
        'mask-type', 'mix-blend-mode', 'opacity', 'overflow', 'paint-order', 'shape-rendering',
        'stop-color', 'stop-opacity', 'stroke', 'stroke-dasharray', 'stroke-dashoffset',
        'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-opacity', 'stroke-width',
        'text-anchor', 'text-decoration', 'text-rendering', 'transform', 'transform-origin',
        'vector-effect', 'visibility', 'word-spacing', 'writing-mode'
    ]),

    PREDEFINED_ENTITIES = Object.freeze({
        amp : '&',
        apos: '\'',
        gt  : '>',
        lt  : '<',
        quot: '"'
    });

/**
 * @summary Decodes predefined XML entities and numeric character references while stripping
 * control characters and undeclared named entities (preventing entity-expansion and obfuscated
 * scheme bypasses).
 * @param {String} value
 * @returns {String}
 * @private
 */
function decodeXmlEntities(value) {
    return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([A-Za-z_][A-Za-z0-9._:-]*));/g, (_, dec, hex, named) => {
        if (named) {
            return Object.hasOwn(PREDEFINED_ENTITIES, named) ? PREDEFINED_ENTITIES[named] : ''
        }

        const cp = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);

        if (!Number.isFinite(cp) || cp < 0x20 || cp === 0x7F || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) {
            return (cp === 0x09 || cp === 0x0A || cp === 0x0D) ? String.fromCodePoint(cp) : ''
        }

        return String.fromCodePoint(cp)
    })
}

/**
 * @summary Escapes text for canonical XML attribute serialization.
 * @param {String} value
 * @returns {String}
 * @private
 */
function escapeXmlAttr(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
}

/**
 * @summary Escapes text for canonical XML text-node serialization.
 * @param {String} value
 * @returns {String}
 * @private
 */
function escapeXmlText(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
}

/**
 * @summary Reports whether `value` contains any dangerous active/scriptable scheme or CSS trap
 * after stripping whitespace, control characters, and zero-width obfuscators.
 * @param {String} value
 * @returns {Boolean}
 * @private
 */
function hasDangerousScheme(value) {
    const normalized = value.replace(STRIP_OBFUSCATE, '').toLowerCase();

    return DANGEROUS_SCHEMES.some(token => normalized.includes(token))
}

/**
 * @summary Verifies that every `url(...)` occurrence in `value` references strictly a local
 * fragment (`#id`), rejecting external URLs, protocol-relative URLs, `data:`, and malformed calls.
 * @param {String} value
 * @returns {Boolean}
 * @private
 */
function hasOnlySafeUrls(value) {
    const matcher = /url\s*\(/gi;
    let   match;

    while ((match = matcher.exec(value)) !== null) {
        const afterOpen = match.index + match[0].length;
        const close     = value.indexOf(')', afterOpen);

        if (close === -1) return false;

        let inner = value.slice(afterOpen, close).trim();

        if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith('\'') && inner.endsWith('\''))) {
            inner = inner.slice(1, -1).trim()
        }

        if (!LOCAL_FRAGMENT_RE.test(inner)) {
            return false
        }

        matcher.lastIndex = close + 1
    }

    return true
}

/**
 * @summary Sanitizes a CSS declaration list (used for both inline `style` attributes and rule
 * bodies inside `<style>`), keeping strictly allowlisted presentation properties with safe values.
 * @param {String} rawDeclarations
 * @returns {String}
 * @private
 */
function sanitizeCssDeclarations(rawDeclarations) {
    const cleaned = rawDeclarations.replace(/\/\*[\s\S]*?\*\//g, '');
    const kept    = [];

    for (const part of cleaned.split(';')) {
        const trimmed = part.trim();

        if (!trimmed) continue;

        const colon = trimmed.indexOf(':');

        if (colon === -1) continue;

        const
            prop = trimmed.slice(0, colon).trim().toLowerCase(),
            val  = trimmed.slice(colon + 1).trim();

        if (!prop || !val || !CSS_PROP_NAME_RE.test(prop) || !ALLOWED_CSS_PROPERTIES.has(prop)) {
            continue
        }

        if (val.includes('\\') || val.includes('<') || val.includes('>') || val.includes('@') || val.includes('&') || val.includes(']]>')) {
            continue
        }

        if (hasDangerousScheme(val) || !hasOnlySafeUrls(val)) {
            continue
        }

        kept.push(`${prop}:${val}`)
    }

    return kept.join(';')
}

/**
 * @summary Sanitizes a `<style>` element's CSS text by stripping comments and all `@`-rules
 * (`@import`, `@font-face`, `@charset`, etc.) and allowing only simple safe selector blocks whose
 * declarations pass {@link sanitizeCssDeclarations}.
 * @param {String} rawCss
 * @returns {String}
 * @private
 */
function sanitizeStyleBlock(rawCss) {
    const source = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    const blocks = [];
    let   i      = 0;

    while (i < source.length) {
        while (i < source.length && /\s/.test(source[i])) i++;
        if (i >= source.length) break;

        if (source[i] === '@') {
            // Skip entire @-rule (either `;`-terminated like @import or `{...}`-blocked like @font-face)
            let depth = 0;

            while (i < source.length) {
                const ch = source[i++];

                if (ch === '{') {
                    depth++
                } else if (ch === '}') {
                    if (depth > 0) depth--;
                    if (depth === 0) break
                } else if (ch === ';' && depth === 0) {
                    break
                }
            }
            continue
        }

        const openBrace = source.indexOf('{', i);

        if (openBrace === -1) break;

        const closeBrace = source.indexOf('}', openBrace + 1);

        if (closeBrace === -1) break;

        const
            selector = source.slice(i, openBrace).trim(),
            body     = source.slice(openBrace + 1, closeBrace);

        i = closeBrace + 1;

        if (!selector || selector.includes('\\') || !CSS_SELECTOR_RE.test(selector)) {
            continue
        }

        const safeDecls = sanitizeCssDeclarations(body);

        if (safeDecls) {
            blocks.push(`${selector}{${safeDecls}}`)
        }
    }

    return blocks.join('\n')
}

/**
 * @summary Advances past an XML `<!DOCTYPE ...>` or `<!ENTITY ...>` declaration, respecting
 * quoted literals and `[...]` internal subsets so nested entity declarations cannot truncate early.
 * @param {String} input
 * @param {Number} startIndex Index of `<`.
 * @returns {Number} Index immediately after the closing `>`, or `-1` when malformed/unterminated.
 * @private
 */
function skipBangDeclaration(input, startIndex) {
    let i            = startIndex + 2,
        bracketDepth = 0,
        angleDepth   = 1,
        quote        = null;

    while (i < input.length) {
        const ch = input[i++];

        if (quote) {
            if (ch === quote) quote = null;
            continue
        }

        if (ch === '"' || ch === '\'') {
            quote = ch
        } else if (ch === '[') {
            bracketDepth++
        } else if (ch === ']') {
            if (bracketDepth > 0) bracketDepth--
        } else if (ch === '<' && bracketDepth > 0) {
            angleDepth++
        } else if (ch === '>') {
            angleDepth--;
            if (angleDepth === 0 && bracketDepth === 0) return i
        }
    }

    return -1
}

/**
 * @summary Tokenizes an XML/SVG document deterministically without regex-only tag stripping.
 * Strips XML comments, processing instructions (`<?...?>`), and `<!DOCTYPE>`/`<!ENTITY>`
 * declarations; extracts CDATA text cleanly; parses opening, self-closing, and closing tags.
 * @param {String} input
 * @returns {{ok: true, tokens: Object[]}|{ok: false, reason: String}}
 * @private
 */
function tokenizeXml(input) {
    const tokens = [];
    let   i      = 0;

    while (i < input.length) {
        const lt = input.indexOf('<', i);

        if (lt === -1) {
            const text = input.slice(i);

            if (text) tokens.push({type: 'text', value: decodeXmlEntities(text)});
            break
        }

        if (lt > i) {
            tokens.push({type: 'text', value: decodeXmlEntities(input.slice(i, lt))})
        }

        if (input.startsWith('<!--', lt)) {
            const end = input.indexOf('-->', lt + 4);

            if (end === -1) return {ok: false, reason: 'malformed-xml'};
            i = end + 3;
            continue
        }

        if (input.startsWith('<![CDATA[', lt)) {
            const end = input.indexOf(']]>', lt + 9);

            if (end === -1) return {ok: false, reason: 'malformed-xml'};
            tokens.push({type: 'text', value: input.slice(lt + 9, end)});
            i = end + 3;
            continue
        }

        if (input.startsWith('<?', lt)) {
            const end = input.indexOf('?>', lt + 2);

            if (end === -1) return {ok: false, reason: 'malformed-xml'};
            i = end + 2;
            continue
        }

        if (input.startsWith('<!', lt)) {
            const nextIdx = skipBangDeclaration(input, lt);

            if (nextIdx === -1) return {ok: false, reason: 'malformed-xml'};
            i = nextIdx;
            continue
        }

        if (input[lt + 1] === '/') {
            const gt = input.indexOf('>', lt + 2);

            if (gt === -1) return {ok: false, reason: 'malformed-xml'};

            const closeName = input.slice(lt + 2, gt).trim();

            if (!XML_NAME_RE.test(closeName)) return {ok: false, reason: 'malformed-xml'};

            tokens.push({name: closeName, type: 'close'});
            i = gt + 1;
            continue
        }

        // Opening or self-closing tag
        let cursor = lt + 1;

        while (cursor < input.length && !/[\s/>]/.test(input[cursor])) cursor++;

        const tagName = input.slice(lt + 1, cursor);

        if (!XML_NAME_RE.test(tagName)) {
            return {ok: false, reason: 'malformed-xml'}
        }

        const attrs       = [];
        let   selfClosing = false;

        while (cursor < input.length) {
            while (cursor < input.length && /\s/.test(input[cursor])) cursor++;
            if (cursor >= input.length) return {ok: false, reason: 'malformed-xml'};

            if (input[cursor] === '>') {
                cursor++;
                break
            }

            if (input[cursor] === '/' && input[cursor + 1] === '>') {
                selfClosing = true;
                cursor += 2;
                break
            }

            const attrStart = cursor;

            while (cursor < input.length && !/[\s=/>"'<]/.test(input[cursor])) cursor++;

            const attrName = input.slice(attrStart, cursor);

            if (!attrName) return {ok: false, reason: 'malformed-xml'};

            while (cursor < input.length && /\s/.test(input[cursor])) cursor++;

            let attrVal = '';

            if (input[cursor] === '=') {
                cursor++;
                while (cursor < input.length && /\s/.test(input[cursor])) cursor++;
                if (cursor >= input.length) return {ok: false, reason: 'malformed-xml'};

                const q = input[cursor];

                if (q === '"' || q === '\'') {
                    cursor++;
                    const valStart = cursor;

                    while (cursor < input.length && input[cursor] !== q) cursor++;
                    if (cursor >= input.length) return {ok: false, reason: 'malformed-xml'};

                    attrVal = decodeXmlEntities(input.slice(valStart, cursor));
                    cursor++
                } else {
                    const valStart = cursor;

                    while (cursor < input.length && !/[\s>]/.test(input[cursor])) {
                        if (input[cursor] === '/' && input[cursor + 1] === '>') break;
                        cursor++
                    }

                    attrVal = decodeXmlEntities(input.slice(valStart, cursor))
                }
            }

            attrs.push({name: attrName, value: attrVal})
        }

        tokens.push({attrs, name: tagName, selfClosing, type: 'open'});
        i = cursor
    }

    return {ok: true, tokens}
}

/**
 * @summary Sanitizes one element's attribute list against the strict SVG allowlist.
 * @param {String}   canonicalTag
 * @param {Object[]} rawAttrs
 * @param {Boolean}  isRootSvg
 * @returns {Array<[String, String]>}
 * @private
 */
function sanitizeElementAttributes(canonicalTag, rawAttrs, isRootSvg) {
    const seen = new Map();

    for (const {name, value} of rawAttrs) {
        const lower = name.trim().toLowerCase();

        if (!lower || lower.startsWith('on') || !ALLOWED_ATTRIBUTES.has(lower)) {
            continue
        }

        const canonicalAttr = ALLOWED_ATTRIBUTES.get(lower);

        if (canonicalAttr === 'xmlns') {
            if (isRootSvg && value.trim() === 'http://www.w3.org/2000/svg') {
                seen.set('xmlns', 'http://www.w3.org/2000/svg')
            }
            continue
        }

        if (canonicalAttr === 'xmlns:xlink') {
            if (isRootSvg && value.trim() === 'http://www.w3.org/1999/xlink') {
                seen.set('xmlns:xlink', 'http://www.w3.org/1999/xlink')
            }
            continue
        }

        if (canonicalAttr === 'href' || canonicalAttr === 'xlink:href') {
            const trimmed = value.trim();

            if (HREF_ALLOWED_ELEMENTS.has(canonicalTag) && LOCAL_FRAGMENT_RE.test(trimmed)) {
                seen.set(canonicalAttr, trimmed)
            }
            continue
        }

        if (canonicalAttr === 'style') {
            const safeStyle = sanitizeCssDeclarations(value);

            if (safeStyle) seen.set('style', safeStyle);
            continue
        }

        if (hasDangerousScheme(value) || !hasOnlySafeUrls(value)) {
            continue
        }

        seen.set(canonicalAttr, value)
    }

    if (isRootSvg) {
        seen.set('xmlns', 'http://www.w3.org/2000/svg')
    }

    return [...seen.entries()]
}

/**
 * @summary Serializes a sanitized SVG AST node back to canonical UTF-8 XML.
 * @param {Object} node
 * @returns {String}
 * @private
 */
function serializeNode(node) {
    if (node.type === 'text') {
        return node.raw === true ? node.value : escapeXmlText(node.value)
    }

    const attrsStr = node.attrs.length > 0
        ? ' ' + node.attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')
        : '';

    if (node.children.length === 0) {
        return `<${node.tag}${attrsStr}/>`
    }

    const inner = node.children.map(serializeNode).join('');

    return `<${node.tag}${attrsStr}>${inner}</${node.tag}>`
}

/**
 * @summary Returns the value of canonical attribute `name` on an AST element, or `null` if absent.
 * @param {Object} node
 * @param {String} name
 * @returns {String|null}
 * @private
 */
function getNodeAttr(node, name) {
    for (const [key, value] of node.attrs) {
        if (key === name) return value
    }

    return null
}

/**
 * @summary Reports whether a sanitized element suppresses rendering via `display="none"` or an
 * inline `style` declaration setting `display:none`.
 * @param {Object} node
 * @returns {Boolean}
 * @private
 */
function isNodeHidden(node) {
    const styleAttr     = getNodeAttr(node, 'style');
    let   inlineDisplay = null;

    if (styleAttr) {
        for (const decl of styleAttr.split(';')) {
            const colon = decl.indexOf(':');

            if (colon === -1) continue;
            if (decl.slice(0, colon).trim().toLowerCase() === 'display') {
                inlineDisplay = decl.slice(colon + 1).trim().toLowerCase()
            }
        }
    }

    if (inlineDisplay !== null) {
        return inlineDisplay === 'none'
    }

    const displayAttr = getNodeAttr(node, 'display');

    return typeof displayAttr === 'string' && displayAttr.trim().toLowerCase() === 'none'
}

/**
 * @summary Extracts the local fragment target ID from a `<use>` element's `href` or `xlink:href`.
 * @param {Object} node
 * @returns {String|null}
 * @private
 */
function getUseTargetId(node) {
    const ref = getNodeAttr(node, 'href') ?? getNodeAttr(node, 'xlink:href');

    return typeof ref === 'string' && ref.startsWith('#') && ref.length > 1
        ? ref.slice(1)
        : null
}

/**
 * @summary Indexes sanitized elements by `id` (first occurrence wins, matching `getElementById`)
 * and detects whether any element in the tree uses `xlink:href`.
 * @param {Object}              node
 * @param {Map<String, Object>} elementsById
 * @returns {Boolean}
 * @private
 */
function indexSanitizedTree(node, elementsById) {
    let usesXlink = false;

    for (const [key, value] of node.attrs) {
        if (key === 'id' && value && !elementsById.has(value)) {
            elementsById.set(value, node)
        } else if (key === 'xlink:href') {
            usesXlink = true
        }
    }

    for (const child of node.children) {
        if (child.type === 'element' && indexSanitizedTree(child, elementsById)) {
            usesXlink = true
        }
    }

    return usesXlink
}

/**
 * @summary Determines whether a sanitized subtree produces at least one visible painted element,
 * ignoring unreferenced definition containers (`<defs>`, `<clipPath>`, `<mask>`, `<symbol>`,
 * `<pattern>`, `<marker>`) and `display="none"` nodes, while resolving visible local `<use>`
 * references (including `<symbol>` instantiation) with cycle detection and memoization.
 * @param {Object}              node
 * @param {Map<String, Object>} elementsById
 * @param {Object}              state
 * @param {Map<String, Boolean>} state.memo
 * @param {Set<String>}         state.visiting
 * @param {Boolean}             [allowSymbolRoot=false]
 * @returns {{hitCycle: Boolean, visible: Boolean}}
 * @private
 */
function checkVisibleDrawable(node, elementsById, state, allowSymbolRoot = false) {
    if (isNodeHidden(node)) {
        return {hitCycle: false, visible: false}
    }

    if (NON_RENDERED_CONTAINERS.has(node.tag) && !(allowSymbolRoot && node.tag === 'symbol')) {
        return {hitCycle: false, visible: false}
    }

    if (DIRECT_DRAWABLE_ELEMENTS.has(node.tag)) {
        return {hitCycle: false, visible: true}
    }

    if (node.tag === 'use') {
        const targetId = getUseTargetId(node);

        if (!targetId) {
            return {hitCycle: false, visible: false}
        }

        if (state.memo.has(targetId)) {
            return {hitCycle: false, visible: state.memo.get(targetId)}
        }

        if (state.visiting.has(targetId)) {
            return {hitCycle: true, visible: false}
        }

        const target = elementsById.get(targetId);

        if (!target || NON_INSTANTIABLE_USE_TARGETS.has(target.tag)) {
            state.memo.set(targetId, false);
            return {hitCycle: false, visible: false}
        }

        state.visiting.add(targetId);
        const result = checkVisibleDrawable(target, elementsById, state, true);
        state.visiting.delete(targetId);

        if (result.visible || !result.hitCycle) {
            state.memo.set(targetId, result.visible)
        }

        return result
    }

    let hitCycle = false;

    for (const child of node.children) {
        if (child.type !== 'element') continue;

        const result = checkVisibleDrawable(child, elementsById, state, false);

        if (result.visible) {
            return {hitCycle: false, visible: true}
        }

        if (result.hitCycle) {
            hitCycle = true
        }
    }

    return {hitCycle, visible: false}
}

/**
 * @summary Checks whether the sanitized `<svg>` tree paints at least one visible drawable element
 * and detects whether any element uses `xlink:href`.
 * @param {Object} rootSvg
 * @returns {{hasVisibleDrawable: Boolean, usesXlink: Boolean}}
 * @private
 */
function inspectSanitizedTree(rootSvg) {
    const elementsById = new Map();
    const usesXlink    = indexSanitizedTree(rootSvg, elementsById);
    const {visible}    = checkVisibleDrawable(rootSvg, elementsById, {
        memo    : new Map(),
        visiting: new Set()
    });

    return {hasVisibleDrawable: visible, usesXlink}
}

/**
 * @summary Strictly sanitizes untrusted SVG icon input using an XML tokenizer and element/attribute
 * allowlist, stripping active content (`<script>`, `<foreignObject>`, `<iframe>`, animation/event
 * elements), `on*` handlers, scriptable schemes, external `href`/`xlink:href` & CSS `url(...)`,
 * `@import`, processing instructions, comments, and `<!DOCTYPE>`/`<!ENTITY>` declarations.
 *
 * Returns `{ok: true, svg, dataUri, sha256}` when a valid `<svg>` root with at least one drawable
 * element survives within `maxBytes`, or `{ok: false, reason}` otherwise.
 *
 * @param {String|Buffer|Uint8Array} rawInput
 * @param {Object}                   [options={}]
 * @param {Number}                   [options.maxBytes=MAX_SVG_BYTES]
 * @returns {{ok: true, svg: String, dataUri: String, sha256: String}|{ok: false, reason: String}}
 */
export function sanitizeSvg(rawInput, {maxBytes = MAX_SVG_BYTES} = {}) {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
        return {ok: false, reason: 'invalid-max-bytes'}
    }

    let text;

    if (typeof rawInput === 'string') {
        if (Buffer.byteLength(rawInput, 'utf8') > maxBytes) {
            return {ok: false, reason: 'exceeds-max-bytes'}
        }
        text = rawInput
    } else if (Buffer.isBuffer(rawInput) || rawInput instanceof Uint8Array) {
        if (rawInput.byteLength > maxBytes) {
            return {ok: false, reason: 'exceeds-max-bytes'}
        }
        try {
            text = new TextDecoder('utf-8', {fatal: true}).decode(rawInput)
        } catch {
            return {ok: false, reason: 'invalid-utf8'}
        }
    } else {
        return {ok: false, reason: 'invalid-input'}
    }

    if (text.includes('\u0000')) {
        return {ok: false, reason: 'nul-byte'}
    }

    if (text.startsWith('\uFEFF')) {
        text = text.slice(1)
    }

    if (text.trim().length === 0) {
        return {ok: false, reason: 'empty-input'}
    }

    const tokenized = tokenizeXml(text);

    if (!tokenized.ok) {
        return {ok: false, reason: tokenized.reason}
    }

    let rootSvg      = null,
        skipDepth    = 0,
        elementCount = 0;

    const stack = [];

    for (const token of tokenized.tokens) {
        if (skipDepth > 0) {
            if (token.type === 'open' && !token.selfClosing) {
                skipDepth++
            } else if (token.type === 'close') {
                skipDepth--
            }
            continue
        }

        if (token.type === 'text') {
            if (stack.length > 0) {
                const parent = stack[stack.length - 1];

                if (TEXT_CONTAINER_ELEMENTS.has(parent.tag) && token.value.length > 0) {
                    parent.children.push({type: 'text', value: token.value})
                }
            }
            continue
        }

        if (token.type === 'close') {
            if (stack.length === 0) {
                return {ok: false, reason: 'malformed-xml'}
            }

            const top = stack[stack.length - 1];

            if (top.rawLower !== token.name.toLowerCase()) {
                return {ok: false, reason: 'malformed-xml'}
            }

            stack.pop();

            if (top.tag === 'style') {
                const rawCss  = top.children.map(c => c.value).join('');
                const safeCss = sanitizeStyleBlock(rawCss);

                if (safeCss) {
                    top.children = [{raw: true, type: 'text', value: safeCss}]
                } else if (stack.length > 0) {
                    const parent = stack[stack.length - 1];

                    parent.children.pop()
                }
            }
            continue
        }

        // Opening or self-closing element
        const lowerTag = token.name.toLowerCase();

        if (!rootSvg) {
            if (lowerTag !== 'svg') {
                return {ok: false, reason: 'missing-svg-root'}
            }
        } else if (stack.length === 0) {
            return {ok: false, reason: 'multiple-roots'}
        }

        if (FORBIDDEN_SUBTREE_ELEMENTS.has(lowerTag) || !ALLOWED_ELEMENTS.has(lowerTag)) {
            if (!token.selfClosing) {
                skipDepth = 1
            }
            continue
        }

        elementCount++;
        if (elementCount > MAX_ELEMENT_COUNT || stack.length >= MAX_NESTING_DEPTH) {
            return {ok: false, reason: 'complexity-limit-exceeded'}
        }

        const
            canonicalTag = ALLOWED_ELEMENTS.get(lowerTag),
            isRootSvg    = !rootSvg,
            attrs        = sanitizeElementAttributes(canonicalTag, token.attrs, isRootSvg);

        // Drop <use> elements whose external href/xlink:href was stripped so they cannot count as drawable.
        if (canonicalTag === 'use' && !attrs.some(([k]) => k === 'href' || k === 'xlink:href')) {
            if (!token.selfClosing) skipDepth = 1;
            continue
        }

        const node = {
            attrs,
            children: [],
            rawLower: lowerTag,
            tag     : canonicalTag,
            type    : 'element'
        };

        if (isRootSvg) {
            rootSvg = node
        } else {
            stack[stack.length - 1].children.push(node)
        }

        if (!token.selfClosing) {
            stack.push(node)
        } else if (canonicalTag === 'style' && stack.length > 0) {
            stack[stack.length - 1].children.pop()
        }
    }

    if (skipDepth !== 0 || stack.length !== 0) {
        return {ok: false, reason: 'malformed-xml'}
    }

    if (!rootSvg) {
        return {ok: false, reason: 'missing-svg-root'}
    }

    const {hasVisibleDrawable, usesXlink} = inspectSanitizedTree(rootSvg);

    if (!hasVisibleDrawable) {
        return {ok: false, reason: 'empty-svg'}
    }

    if (usesXlink && !rootSvg.attrs.some(([k]) => k === 'xmlns:xlink')) {
        rootSvg.attrs.push(['xmlns:xlink', 'http://www.w3.org/1999/xlink'])
    }

    const svg = serializeNode(rootSvg);

    if (Buffer.byteLength(svg, 'utf8') > maxBytes) {
        return {ok: false, reason: 'exceeds-max-bytes'}
    }

    return {
        dataUri: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
        ok     : true,
        sha256 : crypto.createHash('sha256').update(svg, 'utf8').digest('hex'),
        svg
    }
}
