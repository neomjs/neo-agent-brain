import {isDeepStrictEqual}  from 'node:util';
import {parse as parseToml} from 'smol-toml';

/**
 * @module ai/services/fleet/codexConfigToml
 * @summary What Fleet reads and writes in a Codex `config.toml`, so every other key and comment stays as its writer
 * left it: where a table header starts, and the seat settings at the top level (`model`, `model_reasoning_effort`).
 * A seat's declaration replaces those at Start, and its status reads them back.
 *
 * Reads go through a TOML parser. A write replaces only the value of the root assignment it means: a lexer finds
 * the statements of the top level, quoted keys, multiline strings, arrays and inline tables included, so text that
 * merely looks like an assignment is never touched. Every write is checked by parsing it: the result equals the
 * source except for the declared values, or nothing is written.
 */

/**
 * The seat settings at a Codex config's top level, each with the record field that declares it.
 * @type {Object[]}
 */
const
    SEAT_KEYS                      = [{key: 'model', field: 'model'}, {key: 'model_reasoning_effort', field: 'reasoningEffort'}],
    NEO_MCP_NAME_PREFIX            = 'neo-mjs-',
    DEFAULT_TRANSPORT_SERVER_NAMES = Object.freeze([`${NEO_MCP_NAME_PREFIX}memory-core`, `${NEO_MCP_NAME_PREFIX}knowledge-base`]),
    isNeoMcpName                   = name => name.startsWith(NEO_MCP_NAME_PREFIX),
    sortRecord                     = record => Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));

/** @summary Begin marker for a Fleet-managed remote MCP project trust block in Codex home `config.toml`. */
export const CODEX_REMOTE_TRUST_BEGIN = '# Fleet-managed remote MCP project trust begin';
/** @summary End marker for a Fleet-managed remote MCP project trust block in Codex home `config.toml`. */
export const CODEX_REMOTE_TRUST_END   = '# Fleet-managed remote MCP project trust end';
/** @summary Current header written above Fleet-managed Neo MCP tables in a Codex project `config.toml`. */
export const CODEX_PROJECT_HEADER     = '# Fleet-managed Neo MCP tables: executable paths come from the installed canonical checkout; cwd/project paths stay bound to this prepared resident checkout; `enabled = false` marks a server the Fleet switches off, the others follow the seat\'s own switch.';
/** @summary Former v1 header written while Fleet-managed Codex project tables still carried `enabled = true`. */
export const CODEX_PROJECT_HEADER_V1  = '# Fleet-managed Neo MCP tables: executable paths come from the installed canonical checkout; cwd/project paths stay bound to this prepared resident checkout; enabled values are the current Brain projection.';
/** @summary Default Fleet-owned policy seed for a Codex seat's isolated home `config.toml`. */
export const CODEX_HOME_CONFIG        = [
    '# Fleet-owned Codex home policy. Authentication material itself is created by Codex login, never by Fleet.',
    'cli_auth_credentials_store = "file"',
    'mcp_oauth_credentials_store = "file"',
    '',
    '[features]',
    'memories = true',
    ''
].join('\n');

/**
 * @summary Parse a TOML table header without mistaking brackets or `#` inside quoted keys for the
 * structural close/comment boundary. Both `[table]` and `[[array.table]]` forms are recognized,
 * including legal trailing comments.
 * @param {String} line One physical TOML line.
 * @returns {{array: Boolean, body: String}|null}
 */
export function parseTomlTableHeader(line) {
    const
        source    = String(line).trimStart(),
        array     = source.startsWith('[['),
        openWidth = array ? 2 : 1;

    if ((!array && !source.startsWith('[')) || source.length <= openWidth) return null;

    let quote = null, escaped = false;

    for (let index = openWidth; index < source.length; index++) {
        const char = source[index];

        if (quote) {
            if (quote === '"' && escaped) {
                escaped = false
            } else if (quote === '"' && char === '\\') {
                escaped = true
            } else if (char === quote) {
                quote = null
            }

            continue
        }

        if (char === '"' || char === "'") {
            quote = char;
            continue
        }

        if (char === '#') return null;

        const closes = array
            ? char === ']' && source[index + 1] === ']'
            : char === ']';

        if (!closes) continue;

        const
            body   = source.slice(openWidth, index).trim(),
            suffix = source.slice(index + (array ? 2 : 1)).trim();

        if (!body || (suffix && !suffix.startsWith('#'))) return null;

        return {array, body}
    }

    return null
}

/**
 * @summary The statements of a TOML document's top level, before its first table header: each one's key, when it is a
 * single key rather than a dotted one, its extent, and its value's extent.
 * @param {String} source
 * @returns {Object[]} `{name: String|null, start, end, valueStart, valueEnd}`, offsets into `source`
 * @throws {Error} On text the lexer cannot read as TOML.
 */
function rootStatements(source) {
    const
        statements = [],
        length     = source.length,
        malformed  = what => new Error(`not valid TOML at offset ${index}: ${what}`);

    let index = 0;

    const
        skipSpace = () => { while (source[index] === ' ' || source[index] === '\t') index++ },
        skipLine  = () => { while (index < length && source[index] !== '\n') index++ },
        // one string of any of TOML's four kinds, the cursor on its opening quote
        skipString = () => {
            const quote = source[index], triple = source.startsWith(quote.repeat(3), index);

            index += triple ? 3 : 1;

            while (index < length) {
                if (quote === '"' && source[index] === '\\') {
                    index += 2;
                    continue
                }

                if (triple && source.startsWith(quote.repeat(3), index)) {
                    index += 3;
                    // up to two more quotes belong to the content
                    while (source[index] === quote && index < length) index++;
                    return
                }

                if (!triple && source[index] === quote) {
                    index++;
                    return
                }

                if (!triple && source[index] === '\n') throw malformed('a string runs past its line');

                index++
            }

            throw malformed('an unterminated string')
        },
        // an array or inline table, the cursor on its opening bracket
        skipNested = () => {
            let depth = 0;

            while (index < length) {
                const char = source[index];

                if (char === '"' || char === "'") {
                    skipString();
                    continue
                }

                if (char === '#') {
                    skipLine();
                    continue
                }

                if (char === '[' || char === '{') depth++;
                if (char === ']' || char === '}') depth--;

                index++;

                if (depth === 0) return
            }

            throw malformed('an unterminated array or inline table')
        },
        simpleKey = () => {
            if (source[index] === '"') {
                const start = index;

                skipString();

                try {
                    return JSON.parse(source.slice(start, index))
                } catch {
                    return source.slice(start + 1, index - 1)
                }
            }

            if (source[index] === "'") {
                const start = index + 1;

                skipString();

                return source.slice(start, index - 1)
            }

            const start = index;

            while (index < length && /[A-Za-z0-9_-]/.test(source[index])) index++;

            if (start === index) throw malformed('a key was expected');

            return source.slice(start, index)
        };

    while (index < length) {
        skipSpace();

        const char = source[index];

        if (char === '\n' || char === '\r') {
            index++;
            continue
        }

        if (char === '#') {
            skipLine();
            continue
        }

        // a table header ends the top level
        if (char === '[' || index >= length) break;

        const
            start = index,
            parts = [simpleKey()];

        skipSpace();

        while (source[index] === '.') {
            index++;
            skipSpace();
            parts.push(simpleKey());
            skipSpace()
        }

        if (source[index] !== '=') throw malformed('an assignment was expected');

        index++;
        skipSpace();

        const valueStart = index;

        if (source[index] === '"' || source[index] === "'") {
            skipString()
        } else if (source[index] === '[' || source[index] === '{') {
            skipNested()
        } else {
            while (index < length && source[index] !== '\n' && source[index] !== '#') index++;
            while (source[index - 1] === ' ' || source[index - 1] === '\t' || source[index - 1] === '\r') index--
        }

        const valueEnd = index;

        skipSpace();
        source[index] === '#' && skipLine();

        statements.push({name: parts.length === 1 ? parts[0] : null, start, end: index, valueStart, valueEnd})
    }

    return statements
}

/**
 * @summary The model and reasoning effort a Codex config is set to now: configured state, which a running or resumed
 * thread may override, so never proof of what a chat runs on.
 * @param {String} source The file's text.
 * @returns {{model: String|null, reasoningEffort: String|null}} `null` for a key the top level does not set as a string.
 * @throws {Error} On text that is not valid TOML.
 */
export function readCodexSeatSettings(source) {
    const parsed = parseToml(String(source));

    return Object.fromEntries(SEAT_KEYS.map(({key, field}) => [field, typeof parsed[key] === 'string' ? parsed[key] : null]))
}

/**
 * @summary Writes a seat's declared settings into a Codex config's top level. The value of the root assignment that
 * sets one is replaced wherever its writer put it, quoted key included. A key nothing sets goes in after Fleet's own
 * policy keys, or at the top of a file without them. A field the seat does not declare stays as it is, because Fleet
 * cannot tell its own earlier write from anyone else's.
 * @param {String} source The file's text.
 * @param {Object} seat   The seat's record, read for `model` and `reasoningEffort`.
 * @returns {String} The text to publish, the same text when nothing changes.
 * @throws {Error} On a source that is not valid TOML, or a result that would change anything but the declared values;
 * nothing is to be written then.
 */
export function applyCodexSeatSettings(source, seat) {
    const declared = SEAT_KEYS.filter(({field}) => typeof seat?.[field] === 'string' && seat[field]);

    if (!declared.length) return source;

    const
        text     = String(source),
        before   = parseToml(text),
        changing = declared.filter(({key, field}) => before[key] !== seat[field]);

    if (!changing.length) return text;

    const
        statements = rootStatements(text),
        policy     = statements.find(statement => statement.name === 'mcp_oauth_credentials_store'),
        edits      = [],
        inserted   = [];

    for (const {key, field} of changing) {
        const statement = statements.find(candidate => candidate.name === key);

        statement
            ? edits.push({start: statement.valueStart, end: statement.valueEnd, text: JSON.stringify(seat[field])})
            : inserted.push(`${key} = ${JSON.stringify(seat[field])}`)
    }

    if (inserted.length) {
        edits.push(policy
            ? {start: policy.end, end: policy.end, text: `\n${inserted.join('\n')}`}
            : {start: 0, end: 0, text: `${inserted.join('\n')}\n`})
    }

    const next = edits
        .sort((left, right) => right.start - left.start)
        .reduce((result, edit) => result.slice(0, edit.start) + edit.text + result.slice(edit.end), text);

    // parsed again rather than copied, so it carries the parser's own object shape
    const expected = parseToml(text);

    for (const {key, field} of declared) expected[key] = seat[field];

    if (!isDeepStrictEqual(parseToml(next), expected)) {
        throw new Error('writing the declared model and effort would change other settings in the file')
    }

    return next
}

/**
 * @summary Render only structurally valid Fleet-owned MCP tables from the resolved plan. Disabled
 * `streamable-http` rows with no plane target (`url: null`) are omitted rather than written without
 * a transport (`codex mcp list` rejects tables lacking both `url` and `command`). Project policy
 * belongs to the resident; convergence preserves existing settings without a runtime-root setup template.
 * @param {Object[]} plan Bound MCP server plan rows.
 * @returns {String}
 */
export function renderCodexProjectConfig(plan) {
    return [
        CODEX_PROJECT_HEADER,
        plan.filter(server => server.transport !== 'streamable-http' || Boolean(server.url)).map(renderCodexMcpTable).join('\n\n'),
        ''
    ].join('\n')
}

/**
 * @summary Render one Codex project MCP server table. Only a server the Fleet switches off carries `enabled`.
 * @param {Object} server Bound MCP server row.
 * @returns {String}
 */
export function renderCodexMcpTable(server) {
    const transportLines = server.transport === 'streamable-http'
        ? [
            `url = ${JSON.stringify(server.url)}`,
            `bearer_token_env_var = ${JSON.stringify(server.credentialEnvVar)}`
        ]
        : [
            `command = ${JSON.stringify(server.command)}`,
            `args = ${JSON.stringify(server.args)}`,
            ...(server.environment ? [`env = { ${Object.entries(server.environment)
                .map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ')} }`] : []),
            `env_vars = ${JSON.stringify(server.runtimeEnv)}`
        ];

    return [
        `[mcp_servers."${server.name}"]`,
        ...transportLines,
        'startup_timeout_sec = 30',
        'tool_timeout_sec = 120',
        ...(server.enabled ? [] : ['enabled = false'])
    ].join('\n')
}

/**
 * @summary Extract a Codex MCP server name from one parsed TOML table header.
 * @param {{array: Boolean, body: String}|null} header
 * @returns {String|null}
 */
export function codexMcpServerName(header) {
    if (!header || header.array) return null;

    return header.body.match(/^mcp_servers\."([^"]+)"$/)?.[1] ?? null
}

/**
 * @summary Project Fleet-owned `mcp_servers."neo-mjs-*"` tables from a Codex project `config.toml`.
 * @param {String} source Codex project `config.toml` text.
 * @returns {Object<String, String>}
 */
export function projectCodexOwnedProjection(source) {
    const lines   = source.split(/\r?\n/), result = {};
    let   current = null, buffer = [];

    const flush = () => {
        if (current && isNeoMcpName(current)) {
            result[current] = trimTomlTableSuffix(buffer.map(line => line.trimEnd()).join('\n')).trim()
        }
    };

    for (const line of lines) {
        const header = parseTomlTableHeader(line);

        if (header) {
            flush();
            current = codexMcpServerName(header);
            buffer  = current ? [line] : [];
            continue
        }
        if (current) buffer.push(line)
    }
    flush();

    return sortRecord(result)
}

/**
 * @summary Project Fleet-owned policy keys (`cli_auth_credentials_store`, `mcp_oauth_credentials_store`,
 * `features.memories`) from a Codex home `config.toml`.
 * @param {String} source Codex home `config.toml` text.
 * @returns {Object<String, String>}
 */
export function codexHomeOwnedProjection(source) {
    const wanted = new Set([
        'cli_auth_credentials_store',
        'mcp_oauth_credentials_store',
        'features.memories'
    ]), result = {};
    let table = '';

    for (const rawLine of source.split(/\r?\n/)) {
        const header = parseTomlTableHeader(rawLine);

        if (header) {
            table = header.array ? '' : header.body;
            continue
        }

        const line = rawLine.replace(/\s+#.*$/, '').trim();
        if (!line) continue;
        const entry = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
        if (!entry) continue;
        const key = table ? `${table}.${entry[1]}` : entry[1];
        if (wanted.has(key)) result[key] = entry[2].trim()
    }

    return sortRecord(result)
}

/**
 * @summary Render the marked remote MCP project-trust TOML block for `repoPath`.
 * @param {String} repoPath Canonical repository path.
 * @returns {String}
 */
export function renderCodexRemoteTrustBlock(repoPath) {
    return [
        CODEX_REMOTE_TRUST_BEGIN,
        `[projects.${JSON.stringify(repoPath)}]`,
        'trust_level = "trusted"',
        CODEX_REMOTE_TRUST_END
    ].join('\n')
}

/**
 * @summary Rewrite `enabled` lines inside Fleet-owned `neo-mjs-*` tables in a Codex project `config.toml`
 * to match `plan`: disabled tables receive `enabled = false`, enabled tables omit `enabled` so the seat's
 * home switch decides, and the v1 header updates to the current project header.
 * @param {String}   source Existing Codex project `config.toml` text.
 * @param {Object[]} plan   Bound MCP plan rows (`name`, `enabled`).
 * @returns {String}
 */
export function rewriteCodexProjectSwitches(source, plan) {
    const
        off    = new Set(plan.filter(server => !server.enabled).map(server => server.name)),
        output = [];
    let table = null, lastContent = -1;

    const close = () => {
        if (table && off.has(table)) output.splice(lastContent + 1, 0, 'enabled = false')
    };

    for (const line of source.replace(CODEX_PROJECT_HEADER_V1, CODEX_PROJECT_HEADER).split('\n')) {
        const header = parseTomlTableHeader(line);

        if (header) {
            const name = codexMcpServerName(header);

            close();
            table       = name && isNeoMcpName(name) ? name : null;
            output.push(line);
            lastContent = output.length - 1;
            continue
        }

        if (table && /^\s*enabled\s*=\s*(?:true|false)\s*(?:#.*)?\r?$/.test(line)) continue;

        output.push(line);

        if (table && line.trim() && !line.trim().startsWith('#')) lastContent = output.length - 1
    }

    close();

    return output.join('\n')
}

/**
 * @summary Replace each named managed table with its desired one. A table only one side has moves with the
 * server's carrier or retires when a disabled `streamable-http` server has no plane target (omitted so
 * `codex mcp list` stays valid). The caller's recognised projection vouched for the transition.
 * @param {String}   existing Existing Codex project `config.toml` text.
 * @param {String}   desired  Desired Codex project `config.toml` text.
 * @param {String[]} [names]  Managed server names to reconcile.
 * @returns {String}
 */
export function mergeCodexTransport(existing, desired, names = DEFAULT_TRANSPORT_SERVER_NAMES) {
    let   output       = existing;
    const added        = [];
    const replacements = names.flatMap(name => {
        const
            current = findTomlMcpTable(existing, name),
            target  = findTomlMcpTable(desired, name);

        if (!current && !target) return [];
        if (!current) {
            added.push(target.value);
            return []
        }

        if (target) return [{start: current.start, end: current.end, value: target.value}];

        const after = existing.slice(current.end).startsWith('\n\n') ? 2 : existing.slice(current.end).startsWith('\n') ? 1 : 0;
        const start = !after && existing.slice(Math.max(0, current.start - 2), current.start) === '\n\n' ? current.start - 1 : current.start;

        return [{start, end: current.end + after, value: ''}]
    }).sort((a, b) => b.start - a.start);

    for (const replacement of replacements) {
        output = output.slice(0, replacement.start) + replacement.value + output.slice(replacement.end)
    }

    return added.length ? output.replace(/\s*$/, '\n\n') + added.join('\n\n') + '\n' : output
}

/**
 * @summary Exclude resident separator whitespace and comment lines from an owned TOML table.
 * @param {String} source Raw TOML table slice.
 * @returns {String}
 */
export function trimTomlTableSuffix(source) {
    return source.replace(/(?:\r?\n[ \t]*(?:#[^\r\n]*)?)*[ \t]*$/, '')
}

/**
 * @summary Locate one `[mcp_servers."<name>"]` table span in a TOML document, trimming resident trailing comments.
 * @param {String} source TOML document text.
 * @param {String} name   MCP server name inside quotes.
 * @returns {{start: Number, end: Number, value: String}|null}
 */
export function findTomlMcpTable(source, name) {
    let start = null, boundary = source.length, lineStart = 0;

    while (lineStart < source.length) {
        const
            lineEnd = source.indexOf('\n', lineStart),
            line    = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd),
            header  = parseTomlTableHeader(line);

        if (start === null) {
            if (codexMcpServerName(header) === name) start = lineStart
        } else if (header) {
            boundary = lineStart;
            break
        }

        if (lineEnd === -1) break;

        lineStart = lineEnd + 1
    }

    if (start === null) return null;

    const value = trimTomlTableSuffix(source.slice(start, boundary));

    return {start, end: start + value.length, value}
}
