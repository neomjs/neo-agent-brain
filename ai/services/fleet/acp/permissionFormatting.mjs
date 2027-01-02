/**
 * @module ai/services/fleet/acp/permissionFormatting
 * @summary Pure display formatter and invisible/direction-changing character revealer for ACP
 * permission and option-confirmation requests. Composes `summary`, `command`, `paths`, and
 * remaining-input `details` strictly from structured fields (never the agent-authored `title`,
 * which is exposed separately in `agentTitle`), listing only plain identifier keys in `summary`'s
 * `(also: ...)` suffix while keeping every remaining key/value JSON-quoted in `details`, so the
 * cockpit, confirmation dialogs, and durable transcripts present identical, tamper-resistant
 * descriptions of the requested act.
 */

import {redactValue} from './transcriptParts.mjs';

const
    EXPLICIT_INVISIBLE_CODEPOINTS = new Set([
        0x00A0, // NO-BREAK SPACE
        0x00AD, // SOFT HYPHEN
        0x034F, // COMBINING GRAPHEME JOINER
        0x061C, // ARABIC LETTER MARK
        0x115F, // HANGUL CHOSEONG FILLER
        0x1160, // HANGUL JUNGSEONG FILLER
        0x1680, // OGHAM SPACE MARK
        0x17B4, // KHMER VOWEL INHERENT AQ
        0x17B5, // KHMER VOWEL INHERENT AA
        0x180B, // MONGOLIAN FREE VARIATION SELECTOR ONE
        0x180C, // MONGOLIAN FREE VARIATION SELECTOR TWO
        0x180D, // MONGOLIAN FREE VARIATION SELECTOR THREE
        0x180E, // MONGOLIAN VOWEL SEPARATOR
        0x2800, // BRAILLE PATTERN BLANK
        0x3000, // IDEOGRAPHIC SPACE
        0x3164, // HANGUL FILLER
        0xFEFF, // ZERO WIDTH NO-BREAK SPACE / BOM
        0xFFA0, // HALFWIDTH HANGUL FILLER
        0x1D159 // MUSICAL SYMBOL NULL NOTEHEAD
    ]),
    UNICODE_HIDDEN_RE    = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u,
    EMOJI_KEYCAP_BASE_RE = /[0-9#*]/,
    EXTENDED_PICT_RE     = /\p{Extended_Pictographic}/u,
    EMOJI_MODIFIER_RE    = /\p{Emoji_Modifier}/u,
    PLAIN_SUMMARY_KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/,
    COMMAND_KEYS         = Object.freeze(['command', 'cmd', 'script']),
    PATH_SCALAR_KEYS  = Object.freeze([
        'path', 'filePath', 'file_path', 'filepath',
        'target', 'targetPath', 'source', 'sourcePath',
        'destination', 'dest', 'cwd', 'dir', 'directory'
    ]),
    PATH_ARRAY_KEYS         = Object.freeze(['paths', 'files', 'targets']),
    TOOL_CALL_METADATA_KEYS = Object.freeze(new Set([
        'content', 'itemKind', 'kind', 'locations', 'rawInput',
        'rawOutput', 'sessionUpdate', 'status', 'title', 'toolCallId'
    ]));

/**
 * @summary Reports whether one Unicode code point is invisible, control, format, direction-changing,
 * or a non-ASCII whitespace character that must be stripped or revealed in foreign/permission text.
 * @param {String} char Single Unicode scalar (may be a surrogate pair for astral code points).
 * @param {Number} [cp=char.codePointAt(0)] Numeric Unicode code point.
 * @returns {Boolean}
 */
export function isHiddenCodePoint(char, cp = char.codePointAt(0)) {
    if (cp === 0x20) return false;
    if (cp <= 0x1F || (cp >= 0x7F && cp <= 0x9F)) return true;
    if (cp >= 0x2000 && cp <= 0x200F) return true;
    if (cp >= 0x2028 && cp <= 0x202F) return true;
    if (cp >= 0x205F && cp <= 0x206F) return true;
    if (cp >= 0xFE00 && cp <= 0xFE0F) return true;
    if (cp >= 0xFFF0 && cp <= 0xFFFF) return true;
    if (cp >= 0x1D173 && cp <= 0x1D17A) return true;
    if (cp >= 0xE0000 && cp <= 0xE01EF) return true;
    if (EXPLICIT_INVISIBLE_CODEPOINTS.has(cp)) return true;

    return UNICODE_HIDDEN_RE.test(char)
}

/**
 * @summary Formats a Unicode code point as `U+XXXX` (minimum 4 uppercase hex digits).
 * @param {Number} cp
 * @returns {String}
 * @private
 */
function formatCodePoint(cp) {
    return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`
}

/**
 * @summary Reports whether `cp` is an ASCII lowercase alphanumeric Unicode tag character
 * (`0xE0030..0xE0039` or `0xE0061..0xE007A`) used inside Unicode emoji subdivision flag sequences.
 * @param {Number} cp
 * @returns {Boolean}
 * @private
 */
function isEmojiTagSpecCodePoint(cp) {
    return (cp >= 0xE0030 && cp <= 0xE0039) || (cp >= 0xE0061 && cp <= 0xE007A)
}

/**
 * @summary Reports whether `chars[index]` belongs to a valid Unicode emoji subdivision flag tag
 * sequence (`U+1F3F4` + 2–6 lowercase alphanumeric tag chars + `U+E007F`), keeping bare,
 * unanchored, non-alphanumeric, or oversized tag payloads revealed as `[U+E00XX]`.
 * @param {String[]} chars Unicode scalar sequence of the full text.
 * @param {Number}   index Current index in `chars`.
 * @param {Number}   cp    Numeric Unicode code point at `index`.
 * @returns {Boolean}
 * @private
 */
function isProseEmojiTagCodePoint(chars, index, cp) {
    if (cp !== 0xE007F && !isEmojiTagSpecCodePoint(cp)) return false;

    let start = index,
        end   = cp === 0xE007F ? index : index + 1;

    while (start > 0 && index - start < 7 && isEmojiTagSpecCodePoint(chars[start - 1].codePointAt(0))) {
        start--
    }

    if (cp !== 0xE007F) {
        while (end < chars.length && end - start < 7 && isEmojiTagSpecCodePoint(chars[end].codePointAt(0))) {
            end++
        }
    }

    const specLength = end - start;

    return specLength >= 2
        && specLength <= 6
        && start > 0
        && chars[start - 1].codePointAt(0) === 0x1F3F4
        && end < chars.length
        && chars[end].codePointAt(0) === 0xE007F
}

/**
 * @summary Reports whether one hidden code point is a normal prose character (`\n`, `\r\n`,
 * `\t`, `U+00A0` no-break space) or part of a valid emoji presentation, ZWJ, or subdivision
 * flag tag sequence (`❤️`, `👨‍👩‍👧`, `1️⃣`, `🏴󠁧󠁢󠁥󠁮󠁧󠁿`) rather than invisible obfuscation.
 * @param {String[]} chars Unicode scalar sequence of the full text.
 * @param {Number}   index Current index in `chars`.
 * @param {Number}   cp    Numeric Unicode code point at `index`.
 * @returns {Boolean}
 * @private
 */
function isProseAllowedCodePoint(chars, index, cp) {
    if (cp === 0x0A || cp === 0x09 || cp === 0x00A0) return true;

    const prev = index > 0 ? chars[index - 1] : '',
          next = index + 1 < chars.length ? chars[index + 1] : '';

    if (cp === 0x0D) return next === '\n';

    if (cp === 0xFE0E || cp === 0xFE0F) {
        return EXTENDED_PICT_RE.test(prev) || (EMOJI_KEYCAP_BASE_RE.test(prev) && next === '\u20E3')
    }

    if (cp === 0x200D) {
        const joinedPrev = EXTENDED_PICT_RE.test(prev)
            || EMOJI_MODIFIER_RE.test(prev)
            || (prev === '\uFE0F' && index >= 2 && EXTENDED_PICT_RE.test(chars[index - 2]));

        return joinedPrev && EXTENDED_PICT_RE.test(next)
    }

    return isProseEmojiTagCodePoint(chars, index, cp)
}

/**
 * @summary Replaces every invisible, control, format, bidi-override/isolate, and non-ASCII space
 * character in `input` with an explicit `[U+XXXX]` marker so hidden command/path obfuscation is
 * immediately visible to a reviewer. Ordinary printable ASCII and standard space (`U+0020`) pass
 * through unchanged. When `prose` is `true`, real `\n`/`\r\n` line breaks, `\t` tabs, `U+00A0`
 * no-break spaces, and valid emoji variation, ZWJ, and subdivision-flag tag sequences pass
 * through unchanged while genuinely hidden characters are still revealed.
 * @param {*}       input
 * @param {Object}  [options={}]
 * @param {Boolean} [options.prose=false]
 * @returns {{hiddenCodePoints: String[], text: String}}
 */
export function revealInvisibleCharacters(input, {prose = false} = {}) {
    if (typeof input !== 'string' || !input.length) {
        return {hiddenCodePoints: [], text: ''}
    }

    const
        chars = [...input],
        found = new Set(),
        parts = [];

    for (let i = 0; i < chars.length; i++) {
        const
            char = chars[i],
            cp   = char.codePointAt(0);

        if (isHiddenCodePoint(char, cp) && !(prose && isProseAllowedCodePoint(chars, i, cp))) {
            const label = formatCodePoint(cp);

            found.add(label);
            parts.push(`[${label}]`)
        } else {
            parts.push(char)
        }
    }

    return {
        hiddenCodePoints: [...found].sort(),
        text            : parts.join('')
    }
}

/**
 * @summary Defines an own enumerable data property without triggering `Object.prototype.__proto__`.
 * @param {Object} target
 * @param {String} key
 * @param {*}      value
 * @private
 */
function defineOwnProp(target, key, value) {
    Object.defineProperty(target, key, {
        configurable: true,
        enumerable  : true,
        value,
        writable    : true
    })
}

/**
 * @summary Records one `(source, key)` pair as fully represented in `command` or `paths` so
 * {@link extractRemainingInput} omits only keys already extracted without keeping a second key list.
 * @param {WeakMap<Object, Set<String>>} consumed
 * @param {Object}                       source
 * @param {String}                       key
 * @private
 */
function markConsumed(consumed, source, key) {
    let keys = consumed.get(source);

    if (!keys) {
        keys = new Set();
        consumed.set(source, keys)
    }

    keys.add(key)
}

/**
 * @summary Extracts a string command from a structured tool-call input object without ever consulting
 * the untrusted `title` field, marking every fully represented key in `consumed`.
 * @param {Object|null}                  toolCall
 * @param {WeakMap<Object, Set<String>>} consumed
 * @returns {String|null}
 * @private
 */
function extractCommand(toolCall, consumed) {
    if (!toolCall || typeof toolCall !== 'object') return null;

    const
        rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
            ? toolCall.rawInput
            : null,
        sources  = [toolCall, rawInput].filter(Boolean);

    for (const source of sources) {
        if (Array.isArray(source.argv) && source.argv.length) {
            const tokens = source.argv.filter(item => typeof item === 'string' && item.length > 0);

            if (tokens.length) {
                if (tokens.length === source.argv.length) markConsumed(consumed, source, 'argv');
                return tokens.join(' ')
            }
        }

        for (const key of COMMAND_KEYS) {
            const value = source[key];

            if (typeof value === 'string' && value.length > 0) {
                markConsumed(consumed, source, key);

                if (Array.isArray(source.args) && source.args.length) {
                    const args = source.args.filter(item => typeof item === 'string' && item.length > 0);

                    if (args.length) {
                        if (args.length === source.args.length) markConsumed(consumed, source, 'args');
                        return `${value} ${args.join(' ')}`
                    }
                }

                return value
            }

            if (Array.isArray(value) && value.length) {
                const tokens = value.filter(item => typeof item === 'string' && item.length > 0);

                if (tokens.length) {
                    if (tokens.length === value.length) markConsumed(consumed, source, key);
                    return tokens.join(' ')
                }
            }
        }
    }

    return null
}

/**
 * @summary Extracts deduplicated filesystem or target paths from structured ACP `locations` and
 * `rawInput` fields without consulting the untrusted `title` field, marking every fully represented
 * key in `consumed`.
 * @param {Object|null}                  toolCall
 * @param {WeakMap<Object, Set<String>>} consumed
 * @returns {String[]}
 * @private
 */
function extractPaths(toolCall, consumed) {
    if (!toolCall || typeof toolCall !== 'object') return [];

    const
        seen   = new Set(),
        result = [],
        add    = value => {
            if (typeof value === 'string' && value.length > 0 && !seen.has(value)) {
                seen.add(value);
                result.push(value)
            }
        };

    if (Array.isArray(toolCall.locations)) {
        for (const entry of toolCall.locations) {
            if (typeof entry === 'string') {
                add(entry)
            } else if (entry && typeof entry === 'object') {
                add(entry.path)
            }
        }
    }

    const
        rawInput = toolCall.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)
            ? toolCall.rawInput
            : null,
        sources  = [toolCall, rawInput].filter(Boolean);

    for (const source of sources) {
        for (const key of PATH_SCALAR_KEYS) {
            const value = source[key];

            if (typeof value === 'string' && value.length > 0) {
                add(value);
                markConsumed(consumed, source, key)
            }
        }

        for (const key of PATH_ARRAY_KEYS) {
            if (Array.isArray(source[key]) && source[key].length > 0) {
                let allConsumed = true;

                for (const item of source[key]) {
                    if (typeof item === 'string' && item.length > 0) {
                        add(item)
                    } else if (item && typeof item === 'object' && !Array.isArray(item) && typeof item.path === 'string' && item.path.length > 0) {
                        add(item.path);

                        if (Object.keys(item).some(prop => prop !== 'path')) {
                            allConsumed = false
                        }
                    } else {
                        allConsumed = false
                    }
                }

                if (allConsumed) markConsumed(consumed, source, key)
            }
        }
    }

    return result
}

/**
 * @summary Extracts all structured tool input fields not already represented in `command` or `paths`
 * (tracked dynamically in `consumed`), strictly excluding protocol metadata and the untrusted
 * agent-authored `title`, while preserving own `__proto__` properties.
 * @param {Object|null}                  toolCall
 * @param {WeakMap<Object, Set<String>>} consumed
 * @returns {*}
 * @private
 */
function extractRemainingInput(toolCall, consumed) {
    if (!toolCall || typeof toolCall !== 'object') return undefined;

    const
        rawInput    = toolCall.rawInput,
        isPlainRaw  = Boolean(rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)),
        consumedRaw = isPlainRaw ? consumed.get(rawInput) : null,
        consumedTop = consumed.get(toolCall);

    let remainingRaw    = undefined,
        hasRemainingRaw = false;

    if (isPlainRaw) {
        const filteredRaw = {};

        for (const [key, value] of Object.entries(rawInput)) {
            if (consumedRaw?.has(key) || value === undefined) continue;

            defineOwnProp(filteredRaw, key, value);
            hasRemainingRaw = true
        }

        if (hasRemainingRaw) remainingRaw = filteredRaw
    } else if (rawInput !== undefined && rawInput !== null) {
        remainingRaw    = rawInput;
        hasRemainingRaw = true
    }

    const extra    = {};
    let   hasExtra = false;

    for (const [key, value] of Object.entries(toolCall)) {
        if (TOOL_CALL_METADATA_KEYS.has(key) || consumedTop?.has(key) || value === undefined) continue;

        defineOwnProp(extra, key, value);
        hasExtra = true
    }

    if (hasRemainingRaw && hasExtra) {
        defineOwnProp(extra, 'rawInput', remainingRaw);
        return extra
    }

    if (hasRemainingRaw) return remainingRaw;

    return hasExtra ? extra : undefined
}

/**
 * @summary Recursively prepares a structured tool input payload for JSON serialization, revealing
 * every invisible, control, format, and bidi-control character (including CR, LF, ESC, C0/C1, DEL,
 * and zero-width characters) as explicit `[U+XXXX]` markers across both object keys and string
 * values before `JSON.stringify` runs, preserving own `__proto__` keys.
 * @param {*}       value
 * @param {Set}     hidden Accumulator for discovered hidden Unicode code-point labels.
 * @param {WeakSet} [seen=new WeakSet()] Cycle guard.
 * @returns {*}
 * @private
 */
function sanitizeInputForJson(value, hidden, seen=new WeakSet()) {
    if (typeof value === 'string') {
        const cleaned = revealInvisibleCharacters(value);

        cleaned.hiddenCodePoints.forEach(cp => hidden.add(cp));
        return cleaned.text
    }

    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number')                    return Number.isFinite(value) ? value : String(value);
    if (typeof value === 'bigint')                    return String(value);
    if (typeof value !== 'object')                    return undefined;

    if (seen.has(value)) return '[Circular]';

    seen.add(value);

    try {
        if (Array.isArray(value)) {
            return value.map(item => {
                const sanitized = sanitizeInputForJson(item, hidden, seen);

                return sanitized === undefined ? null : sanitized
            })
        }

        const out = {};

        for (const [rawKey, rawVal] of Object.entries(value)) {
            const sanitizedVal = sanitizeInputForJson(rawVal, hidden, seen);

            if (sanitizedVal === undefined) continue;

            const keyClean = revealInvisibleCharacters(rawKey);

            keyClean.hiddenCodePoints.forEach(cp => hidden.add(cp));
            defineOwnProp(out, keyClean.text, sanitizedVal)
        }

        return out
    } finally {
        seen.delete(value)
    }
}

/**
 * @summary Formats omitted top-level remaining keys for `summary`'s `(also: ...)` suffix.
 * Only plain identifier keys (`[A-Za-z0-9_.-]{1,40}`) are named directly; any other keys
 * (sentences, whitespace, brackets, punctuation, or long names) are counted as `N more` while
 * `details` still displays every key inside JSON quotes.
 * @param {String[]} keys
 * @returns {String}
 * @private
 */
function formatOmittedSummaryKeys(keys) {
    if (!keys.length) return 'rawInput';

    const plain = [];
    let   other = 0;

    for (const key of keys) {
        if (PLAIN_SUMMARY_KEY_RE.test(key)) {
            plain.push(key)
        } else {
            other++
        }
    }

    if (other > 0) {
        plain.push(`${other} more`)
    }

    return plain.join(', ')
}

/**
 * @summary Composes the single canonical human-visible description of an ACP permission request
 * from structured `kind`, `command`, `paths`, and remaining unconsumed input (`details`).
 * Any arguments not already shown in `command` or `paths` are serialized as JSON into `details`
 * (`null` when nothing remains); `summary` lists plain omitted top-level identifier keys
 * (`[A-Za-z0-9_.-]{1,40}`) via `(also: k1, k2, ...)` and counts non-plain keys as `N more` so
 * agent-chosen key names cannot smuggle prose or closing punctuation into `summary` while
 * `details` shows every key in JSON quotes. The agent-authored `title` is never included in
 * `summary` or `details`; it is scrubbed and revealed separately in `agentTitle` (`null` when
 * absent). Secrets are redacted across keys and values, own `__proto__` keys are preserved, and
 * every invisible, control, format, and bidi-override code point is rendered explicitly as `[U+XXXX]`.
 * @param {Object|null} toolCall Raw ACP `toolCall` object from `session/request_permission`.
 * @returns {Readonly<{agentTitle: String|null, command: String|null, details: String|null, hasHiddenCharacters: Boolean, hiddenCodePoints: String[], kind: String, paths: String[], summary: String}>}
 */
export function formatPermissionPrompt(toolCall) {
    const
        safeToolCall = redactValue(toolCall),
        consumed     = new WeakMap(),
        rawKind      = typeof safeToolCall?.kind === 'string' && safeToolCall.kind.trim().length > 0 ? safeToolCall.kind.trim() : 'action',
        rawCommand   = extractCommand(safeToolCall, consumed),
        rawPaths     = extractPaths(safeToolCall, consumed),
        remaining    = extractRemainingInput(safeToolCall, consumed),
        hidden       = new Set(),
        kindClean    = revealInvisibleCharacters(rawKind);

    kindClean.hiddenCodePoints.forEach(cp => hidden.add(cp));

    let agentTitle = null;

    if (typeof safeToolCall?.title === 'string' && safeToolCall.title.length > 0) {
        const
            titleClean   = revealInvisibleCharacters(safeToolCall.title),
            trimmedTitle = titleClean.text.trim();

        if (trimmedTitle.length > 0) {
            agentTitle = trimmedTitle;
            titleClean.hiddenCodePoints.forEach(cp => hidden.add(cp))
        }
    }

    let command = null;

    if (rawCommand !== null) {
        const commandClean = revealInvisibleCharacters(rawCommand);

        command = commandClean.text;
        commandClean.hiddenCodePoints.forEach(cp => hidden.add(cp))
    }

    const paths = rawPaths.map(entry => {
        const cleaned = revealInvisibleCharacters(entry);

        cleaned.hiddenCodePoints.forEach(cp => hidden.add(cp));
        return cleaned.text
    });

    let details       = null,
        remainingKeys = [];

    if (remaining !== undefined) {
        const sanitized = sanitizeInputForJson(remaining, hidden);

        if (sanitized !== undefined) {
            const json = JSON.stringify(sanitized);

            if (json !== undefined) {
                details = json;

                if (sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)) {
                    remainingKeys = Object.keys(sanitized)
                }
            }
        }
    }

    let summary;

    if (command !== null || paths.length > 0) {
        if (command !== null && paths.length > 0) {
            summary = `${kindClean.text}: ${command} [${paths.join(', ')}]`
        } else if (command !== null) {
            summary = `${kindClean.text}: ${command}`
        } else {
            summary = `${kindClean.text}: ${paths.join(', ')}`
        }

        if (details !== null) {
            summary = `${summary} (also: ${formatOmittedSummaryKeys(remainingKeys)})`
        }
    } else if (details !== null) {
        summary = `${kindClean.text}: ${details}`
    } else {
        summary = `${kindClean.text} (no command or paths provided)`
    }

    const hiddenCodePoints = [...hidden].sort();

    return Object.freeze({
        agentTitle,
        command,
        details,
        hasHiddenCharacters: hiddenCodePoints.length > 0,
        hiddenCodePoints   : Object.freeze(hiddenCodePoints),
        kind               : kindClean.text,
        paths              : Object.freeze(paths),
        summary
    })
}

/**
 * @summary Formats one ACP config option choice scalar using the vendor's display label when present.
 * @param {*}           value
 * @param {Object|null} [choice=null]
 * @returns {String}
 * @private
 */
function formatOptionChoiceLabel(value, choice=null) {
    if (value === null || value === undefined || value === '') {
        return 'unset'
    }

    if (typeof value === 'boolean') {
        return value ? 'On (true)' : 'Off (false)'
    }

    const
        raw        = String(value),
        choiceName = typeof choice?.name === 'string' && choice.name.trim().length > 0 ? choice.name.trim() : null;

    return choiceName && choiceName !== raw ? `${choiceName} (${raw})` : raw
}

/**
 * @summary Composes a confirmation-prompt description for a `setSeatOption` change in the exact
 * same frozen shape as {@link formatPermissionPrompt}: `{agentTitle, command, details,
 * hasHiddenCharacters, hiddenCodePoints, kind, paths, summary}`. Includes which seat, which option,
 * from what to what, and the vendor's own option/choice words, with secrets redacted and invisible
 * or direction-changing characters revealed as `[U+XXXX]` so one client renderer draws both
 * permission and option prompts.
 * @param {Object}        params
 * @param {Object|null}   [params.choice=null]        Vendor select/boolean choice entry for `value`.
 * @param {Object|null}   [params.currentChoice=null] Vendor select/boolean choice entry for `currentValue`.
 * @param {*}             [params.currentValue=null]  Current active or saved option value, or `null`.
 * @param {Object|null}   [params.option=null]        Normalized ACP `SessionConfigOption` (or partial `{id, name, type, description}`).
 * @param {String|null}   [params.seatId=null]        Seat identifier whose option would change.
 * @param {String|Boolean} params.value               Proposed option value.
 * @returns {Readonly<{agentTitle: String|null, command: String|null, details: String|null, hasHiddenCharacters: Boolean, hiddenCodePoints: String[], kind: String, paths: String[], summary: String}>}
 */
export function formatOptionConfirmationPrompt({
    choice        = null,
    currentChoice = null,
    currentValue  = null,
    option        = null,
    seatId        = null,
    value
}={}) {
    const
        seatLabel   = typeof seatId === 'string' && seatId.trim().length > 0 ? seatId.trim() : null,
        optionId    = typeof option?.id === 'string' && option.id.trim().length > 0 ? option.id.trim() : 'option',
        optionName  = typeof option?.name === 'string' && option.name.trim().length > 0 ? option.name.trim() : optionId,
        optionLabel = optionName !== optionId ? `${optionName} (${optionId})` : optionName,
        fromLabel   = formatOptionChoiceLabel(currentValue, currentChoice),
        toLabel     = formatOptionChoiceLabel(value, choice),
        choiceDesc  = typeof choice?.description === 'string' && choice.description.trim().length > 0 ? choice.description.trim() : null,
        optionDesc  = (typeof value === 'boolean' || option?.type === 'boolean') && typeof option?.description === 'string' && option.description.trim().length > 0
            ? option.description.trim()
            : null,
        vendorDesc  = choiceDesc ?? optionDesc,
        prefix      = seatLabel ? `${seatLabel}: ` : '',
        suffix      = vendorDesc ? ` — ${vendorDesc}` : '',
        command     = `${prefix}${optionLabel} ${fromLabel} -> ${toLabel}${suffix}`;

    return formatPermissionPrompt(redactValue({
        kind    : 'config_option',
        rawInput: {command}
    }))
}

/**
 * @summary Builds the canonical Fleet `confirmation-required` reply envelope shared across
 * permission answers, seat option changes, model-lane writes, and publish-gate confirmations.
 * Canonical envelope keys always win over `extra` so no caller field can overwrite `ok`,
 * `status`, `reason`, `requiresConfirmation`, or `asked`.
 * @param {Object} params
 * @param {Object} params.asked Canonical frozen `asked` prompt built via {@link formatPermissionPrompt}.
 * @param {Object} [params.extra={}] Additional domain-specific fields merged into the reply.
 * @param {String} [params.reason='confirmation-required'] Confirmation reason tag.
 * @returns {Object}
 */
export function buildConfirmationRequiredResponse({asked, extra = {}, reason = 'confirmation-required'} = {}) {
    return {
        ...extra,
        asked,
        ok                  : false,
        reason,
        requiresConfirmation: true,
        status              : 'confirmation-required'
    }
}

/**
 * @summary Normalizes offered ACP permission options for wire and transcript persistence, making any
 * invisible or bidi-control characters in option labels visible.
 * @param {Object[]|null} options
 * @returns {ReadonlyArray<{kind: String|null, name: String, optionId: String}>}
 */
export function normalizePermissionOptions(options) {
    if (!Array.isArray(options)) return Object.freeze([]);

    const normalized = [];

    for (const option of options) {
        if (!option || typeof option !== 'object' || typeof option.optionId !== 'string' || !option.optionId.length) {
            continue
        }

        const
            kind = typeof option.kind === 'string' && option.kind.trim() ? option.kind.trim() : null,
            name = revealInvisibleCharacters(typeof option.name === 'string' ? option.name : option.optionId).text;

        normalized.push(Object.freeze({
            kind,
            name,
            optionId: option.optionId
        }))
    }

    return Object.freeze(normalized)
}

/**
 * @summary Selects the safest offered rejection option for automatic denials (such as permission wait
 * timeouts). Prefers `reject_once`, falls back to `reject_always`, skips any duplicate/ambiguous
 * `optionId`, and never chooses an `allow_*` option — returning `null` when no unambiguous
 * rejection option was offered so the seat cancels instead.
 * @param {Object[]|null} options
 * @returns {Object|null}
 */
export function pickRejectionOption(options) {
    if (!Array.isArray(options)) return null;

    const counts = new Map();

    for (const option of options) {
        if (typeof option?.optionId === 'string' && option.optionId.length > 0) {
            counts.set(option.optionId, (counts.get(option.optionId) ?? 0) + 1)
        }
    }

    const unique = options.filter(option => counts.get(option?.optionId) === 1);

    return unique.find(option => option?.kind === 'reject_once')
        ?? unique.find(option => option?.kind === 'reject_always')
        ?? null
}

/**
 * @summary Builds the redacted permission outcome, normalized option list, and wire result for one
 * settled `session/request_permission` decision.
 * @param {Object}      params
 * @param {Boolean}     params.aborted
 * @param {Object|null} params.chosen
 * @param {Object|null} params.decisionObj
 * @param {Function}    params.redact
 * @param {Object[]}    params.scrubbedRawOptions
 * @param {Object|null} params.scrubbedToolCall
 * @param {Boolean}     params.seatGone
 * @returns {Object}
 */
export function buildPermissionOutcome({aborted, chosen, decisionObj, redact, scrubbedRawOptions, scrubbedToolCall, seatGone}) {
    const
        reason            = aborted
            ? (decisionObj?.reason ?? (seatGone ? 'seat-exited' : 'turn-cancelled'))
            : (decisionObj?.reason ?? (chosen ? null : 'cancelled')),
        normalizedPairs   = normalizePermissionOptions(scrubbedRawOptions).map(option => ({
            raw      : option.optionId,
            sanitized: Object.freeze({
                kind    : option.kind,
                name    : redact(option.name),
                optionId: redact(option.optionId)
            })
        })),
        normalizedOptions = Object.freeze(normalizedPairs.map(pair => pair.sanitized)),
        chosenOption      = chosen
            ? normalizedPairs.find(pair => pair.raw === chosen.optionId)?.sanitized ?? Object.freeze({
                kind    : typeof chosen.kind === 'string' && chosen.kind.trim() ? chosen.kind.trim() : null,
                name    : redact(typeof chosen.name === 'string' ? chosen.name : chosen.optionId),
                optionId: redact(chosen.optionId)
            })
            : null,
        scrubbedOptionId  = chosen ? redact(chosen.optionId) : null,
        asked             = decisionObj?.asked !== undefined && decisionObj?.asked !== null
            ? redact(decisionObj.asked)
            : formatPermissionPrompt(scrubbedToolCall),
        decidedAt         = decisionObj?.decidedAt ?? new Date().toISOString(),
        decidedBy         = aborted
            ? (decisionObj?.decidedBy ?? (seatGone ? 'system:seat-exit' : 'system:cancelled'))
            : (decisionObj?.decidedBy ?? (chosen ? 'seat:default' : 'system:cancelled')),
        outcome           = chosen ? {optionId: chosen.optionId, outcome: 'selected'} : {outcome: 'cancelled'},
        publicOutcome     = chosen ? {optionId: scrubbedOptionId, outcome: 'selected'} : {outcome: 'cancelled'},
        result            = reason === 'permission-timeout' ? {_meta: {reason}, outcome} : {outcome};

    return {
        asked,
        chosenOption,
        decidedAt,
        decidedBy,
        normalizedOptions,
        publicOutcome,
        reason,
        result,
        scrubbedOptionId
    }
}

/**
 * @summary Redacts secret values from incoming `session/request_permission` params, options,
 * and `toolCall` before handing them to `permissionFn` or transcript formatters.
 * @param {Object}      params
 * @param {*}           params.hookParams
 * @param {Object[]}    params.options
 * @param {Function}    params.redact
 * @param {Object|null} params.toolCall
 * @returns {{scrubbedParams: *, scrubbedRawOptions: Object[], scrubbedToolCall: Object|null}}
 */
export function scrubPermissionRequest({hookParams, options, redact, toolCall}) {
    const
        scrubbedToolCall   = redact(toolCall),
        scrubbedRawOptions = options.map(option => (
            option && typeof option === 'object'
                ? {...option, ...(typeof option.name === 'string' ? {name: redact(option.name)} : {})}
                : option
        )),
        scrubbedParams     = hookParams && typeof hookParams === 'object'
            ? {
                ...hookParams,
                ...(Object.hasOwn(hookParams, 'options')  || options.length ? {options : scrubbedRawOptions} : {}),
                ...(Object.hasOwn(hookParams, 'toolCall') || toolCall != null ? {toolCall: scrubbedToolCall} : {})
            }
            : hookParams;

    return {scrubbedParams, scrubbedRawOptions, scrubbedToolCall}
}
