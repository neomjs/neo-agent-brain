/**
 * @module ai/services/memory-core/helpers/briefingSelectors
 * @summary Pure shared selector-matching semantics for `pre_brief_session` across the standalone
 * SQLite index and the full plane. Zero imports: both the zero-dependency standalone import closure
 * and the plane MemoryService compile these exact rules, so agents moving between `npx neo-memory-core`
 * and the Docker plane get one parameter contract.
 *
 * Selector axes (all optional, conjunctive when combined):
 * - `query`  — every whitespace-separated token must appear case-insensitively in the turn text;
 *              the axis also ranks within the narrowed candidate pool (backend-specific ranking).
 * - `files`  — normalized relative paths (leading `./` trimmed, `\` → `/`, duplicate slashes collapsed,
 *              case-preserved exact segment match — never loose FTS OR-token splitting). A turn matches
 *              when at least one requested path equals a structured `artifacts` entry or an exact
 *              normalized path mention in the turn text. Path mentions require at least one `/`;
 *              a root-level selector (a normalized name with no separator, such as `README.md`)
 *              additionally matches a bare or `./`-prefixed occurrence of that exact name — never a
 *              subdirectory path, a prefix/suffix decoy (`X-README.md`), or a longer tail
 *              (`README.md-but-longer`).
 *              Mention-side spellings normalize through the same rule as selectors (`src\model.mjs`
 *              and `src//model.mjs` both match `src/model.mjs`). Rootedness is classified from the
 *              ORIGINAL token spelling before any separator collapsing: a leading separator of any
 *              count (`//src/model.mjs`), a UNC prefix (`\\server\share\x.mjs`), and a drive-letter
 *              root (`C:\Users\x.mjs` or `C://Users/x`) all mark the mention ABSOLUTE — they never
 *              satisfy a relative selector. A relative prefix (`./` or `../`) keeps the token
 *              RELATIVE no matter how many separators follow (`.//src/x` normalizes to the relative
 *              `src/x`, never the absolute `/src/x`). A drive-relative spelling (`C:src\x.mjs`, no
 *              separator after the colon) yields no mention at all (its meaning depends on the
 *              per-drive working directory), and a URL spelling keeps only its path portion as an
 *              absolute mention (the full authority — userinfo `user@host` including percent-encoding
 *              and the RFC 3986 sub-delims, `host:8080`, or a bracketed IPv6 literal `[::1]:8080` —
 *              is consumed before the path, so it never glues into a path mention and never leaks
 *              as a relative one; B1 r7: those extra authority characters are consumed ONLY inside
 *              a detected URL authority — after `scheme://` up to the first `/` outside brackets —
 *              so ordinary prose punctuation still breaks path tokens everywhere else. B1 r8: the
 *              authority walk is structured RFC 3986-style — a userinfo segment (sub-delims, `%`,
 *              `:` allowed, up to the depth-0 `@`) and a host segment (only letters, digits,
 *              `. - _ ~` and the `:` port separator outside bracketed literals); any other
 *              non-path char in host position TERMINATES the URL token, so prose adjacent to a
 *              path-less URL (`[docs](https://host),src/x`) re-tokenizes per the general charset
 *              and the adjacent `src/x` becomes its own mention instead of being absorbed into
 *              the authority. B1 r9: the depth-0 `@` search itself is bounded by prose
 *              terminators — it stops at the first `/` at any bracket depth and at the pre-R6
 *              breaker sub-delims `$ & ' ( ) * , ;` (while still crossing the pinned
 *              userinfo-interior spellings `%` `!` `=` `:`), so a path-less URL ends at `)` or
 *              `,` and an adjacent scoped mention (`[docs](https://host),@scope/pkg/file.js`)
 *              re-tokenizes as its own relative mention per the pre-R6 baseline instead of being
 *              absorbed as userinfo; the bounded, disjoint lookahead regions also keep total scan
 *              work strictly linear on repeated unmatched-bracket input.
 * - `ticket` — project-local ticket identity. Selector forms: `#42` [not-ticket-ref: selector-syntax example], `42`, or qualified `owner/repo#42` [not-ticket-ref: selector-syntax example].
 *              Turn references are extracted qualified-first, so `team/beta#42` [not-ticket-ref: selector-syntax example] is ONE qualified
 *              reference and never bleeds into a bare `#42` [not-ticket-ref: selector-syntax example] match. A backward-walked candidate that
 *              fails qualifier validation but wraps a VALID qualifier suffix (`/team/beta#42` [not-ticket-ref: selector-syntax example],
 *              `-team/beta#42` [not-ticket-ref: selector-syntax example], `https://github.com/team/beta#42` [not-ticket-ref: selector-syntax example]) keeps that suffix as its
 *              qualifier; a qualified-looking spelling with no valid suffix is discarded whole —
 *              it never degrades to a bare reference. A bare or locally-qualified selector
 *              matches references with the exact same number (string boundary: `#42` [not-ticket-ref: selector-syntax example] never matches
 *              `#420` [not-ticket-ref: selector-syntax example]) whose qualifier is absent or local to the turn's workspace project identity.
 *              A foreign qualified selector never matches. Local qualifiers are the project slug
 *              (last two workspace-key segments when the key has three or more, else the key itself)
 *              plus the full workspace key — keeping explicit slugs distinct from Git-derived keys.
 */

/**
 * Path-token character test for the mention scanner: segment chars, separators, colons, square
 * brackets (so a bracketed IPv6 URL authority stays inside one captured token and the URL branch
 * can parse it — the brackets are stripped as prose wrappers for non-URL tokens), and `@` (so a
 * scheme-less `user@host/path` stays one fail-closed relative token and a URL userinfo authority
 * stays inside one captured token instead of splitting before the URL classifier sees it).
 * B1 (r7): the RFC 3986 authority extras — percent-encoding `%` and the sub-delims
 * `! $ & ' ( ) * , ; =` — are deliberately NOT general token chars (the r6 widening glued ordinary
 * prose into false relative mentions: `[docs](https://host/src/x)`, `url=https://host/src/x`,
 * `src/a,src/b`). They are consumed only inside a detected URL authority, after `scheme://` and up
 * to the first `/` outside brackets (see {@link isUrlAuthorityCharCode} and the URL-mode walk in
 * {@link extractPathMentions}); the URL path then tokenizes per THIS general charset and
 * terminates at ordinary breakers. A charCode predicate (not a regex) keeps the scanner's manual
 * index walks allocation-free.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isPathTokenCharCode(code) {
    return (code >= 48 && code <= 57)   // 0-9
        || (code >= 65 && code <= 90)   // A-Z
        || (code >= 97 && code <= 122)  // a-z
        || code === 43  // +
        || code === 45  // -
        || code === 46  // .
        || code === 47  // /
        || code === 58  // :
        || code === 64  // @
        || code === 91  // [
        || code === 92  // \
        || code === 93  // ]
        || code === 95  // _
        || code === 126; // ~
}

/**
 * @summary Whether a normalized root-level target (a selector path with no separator) can be
 * located by direct occurrence search in {@link extractPathMentions}: every character must belong
 * to the path-token charset, so an occurrence always sits inside one maximal token run and the
 * expansion/classification rules apply unchanged. Targets carrying other characters (whitespace,
 * prose punctuation) can never equal a scanned mention and are skipped.
 * @param {String} target Normalized selector path without a separator.
 * @returns {Boolean}
 */
function isRootTargetScannable(target) {
    if (!target.length) {
        return false;
    }
    for (let i = 0; i < target.length; i++) {
        if (!isPathTokenCharCode(target.charCodeAt(i))) {
            return false;
        }
    }
    return true;
}

/**
 * URL-authority character test — the general path-token set PLUS the RFC 3986 authority extras
 * (percent-encoding `%` and the sub-delims `! $ & ' ( ) * , ; =`; `+` is already general).
 * B1 (r8): used ONLY by the URL-mode walk in {@link extractPathMentions} — as the bounded
 * lookahead's union charset (finding the depth-0 `@` and the authority's outer bound; B1 r9:
 * that search additionally stops at the first `/` at any bracket depth and at the prose
 * terminators in {@link isUserinfoSearchBoundCode}), inside bracketed literals, and as the
 * userinfo segment's base set ({@link isUserinfoCharCode}); the
 * HOST segment enforces the stricter {@link isHostCharCode} so adjacent prose terminates the
 * URL token instead of being absorbed. Never a general token char (B1 r7: as a general char
 * these glued prose into false relative mentions).
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isUrlAuthorityCharCode(code) {
    return isPathTokenCharCode(code)
        || code === 33  // !
        || code === 36  // $
        || code === 37  // %
        || code === 38  // &
        || code === 39  // '
        || code === 40  // (
        || code === 41  // )
        || code === 42  // *
        || code === 44  // ,
        || code === 59  // ;
        || code === 61; // =
}

/**
 * URL userinfo-segment character test (B1 r8) — RFC 3986 userinfo = unreserved / pct-encoded /
 * sub-delims / ":", i.e. the flat authority set minus the backslash (neither a userinfo char nor
 * a host char). The `/` and `@` delimiters never reach this test: the URL-mode walk handles them
 * structurally (path start / userinfo-host switch). Used ONLY inside a detected URL authority,
 * before the depth-0 `@`.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isUserinfoCharCode(code) {
    return isUrlAuthorityCharCode(code) && code !== 92; // \
}

/**
 * URL host-segment character test (B1 r8) — letters, digits, `. - _ ~` and the `:` port
 * separator, and nothing else outside bracketed literals. The sub-delims, `%` (outside brackets)
 * and a second `@` are deliberately NOT host chars: any of them in host position TERMINATES the
 * URL token, so adjacent prose (`),src/x` after `https://host`) re-tokenizes per the general
 * charset instead of being absorbed into the authority (the r7 flat walk glued it and emitted a
 * false `/x` path). `_` and `~` stay host chars (RFC 3986 unreserved, valid in a reg-name) so
 * `https://my_host/x` keeps its `/x` path; `%` stays valid inside bracketed literals (IPv6
 * zone-id) and in userinfo (`%40` spellings) via the other walk branches. Path-token chars the
 * host set rejects (`+`, a second `@`, `\`) are still consumed by the walk — they can never glue
 * prose (the general tokenizer would keep them in the token anyway), and consuming them keeps
 * every token boundary on a non-path char so the scan cursor always advances.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isHostCharCode(code) {
    return (code >= 48 && code <= 57)   // 0-9
        || (code >= 65 && code <= 90)   // A-Z
        || (code >= 97 && code <= 122)  // a-z
        || code === 45  // -
        || code === 46  // .
        || code === 58  // :
        || code === 95  // _
        || code === 126; // ~
}

/**
 * Prose-terminator test for the URL userinfo search (B1 r9) — the authority-valid characters
 * that BOUND the depth-0 `@` search in {@link extractPathMentions}: the pre-R6 breaker
 * sub-delims `$ & ' ( ) * , ;`. After prose punctuation like `)`, `'` or `,`, an `@` begins a
 * NEW prose token (a scoped mention like `@scope/pkg`), not URL userinfo — the r8 lookahead
 * crossed these characters, found the `@` of an adjacent prose token, and rewound the
 * interpretation into "userinfo@host", absorbing the adjacent mention into the authority and
 * falsely emitting its path as an absolute URL mention (the r9 blocker:
 * `[docs](https://host),@scope/pkg/file.js` yielded `/pkg/file.js` and missed
 * `@scope/pkg/file.js`). The search still crosses the pinned userinfo-interior spellings —
 * `%` (`user%40mail@`), `!` (`user!x@`, `user:pa!ss@`), `=` (`user=x@`, `user:pa=ss@`) and `:`
 * (`user:pass@`) — so every previously pinned valid-userinfo shape keeps its absolute path;
 * each bounded sub-delim instead restores the pre-R6 breaker (e.g. `https://user,foo@host/p`
 * re-tokenizes to the relative `foo@host/p`, exactly the pre-R6 baseline). Never a general
 * token char; used ONLY by the URL-mode `@` search.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isUserinfoSearchBoundCode(code) {
    return code === 36  // $
        || code === 38  // &
        || code === 39  // '
        || code === 40  // (
        || code === 41  // )
        || code === 42  // *
        || code === 44  // ,
        || code === 59; // ;
}

/**
 * URL-scheme character test (RFC 3986 scheme = ALPHA *( ALPHA / DIGIT / "+" / "-" / ".")).
 * Used by the URL-mode detection scan at the token start.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isUrlSchemeCharCode(code) {
    return (code >= 48 && code <= 57)   // 0-9
        || (code >= 65 && code <= 90)   // A-Z
        || (code >= 97 && code <= 122)  // a-z
        || code === 43  // +
        || code === 45  // -
        || code === 46; // .
}

/**
 * Ticket-qualifier character test for the reference scanner: the qualifier segment chars plus `/`.
 * A charCode predicate keeps the backward qualifier walk allocation-free.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isTicketQualifierCharCode(code) {
    return (code >= 48 && code <= 57)   // 0-9
        || (code >= 65 && code <= 90)   // A-Z
        || (code >= 97 && code <= 122)  // a-z
        || code === 45  // -
        || code === 46  // .
        || code === 47  // /
        || code === 95  // _
        || code === 126; // ~
}

/**
 * Digit character test for the ticket-number forward read.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isDigitCharCode(code) {
    return code >= 48 && code <= 57;
}

/**
 * ASCII letter test for the drive-qualifier check (avoids a regex in the scanner's hot path).
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isAsciiLetterCode(code) {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * SF (r5) test instrumentation: deterministic scan-work counters for the mention and ticket
 * scanners, mirroring the standalone index's point-fetch log pattern — default OFF (null), zero
 * cost in production; a spec enables counting explicitly and asserts linear work bounds instead
 * of timing ratios (which admit quadratic growth). `separatorScanWork` models each native
 * indexOf search's true scan distance (found ? at - from : len - from), so a per-iteration
 * suffix rescan (the round-3 quadratic regressions) grows quadratically under the model while
 * the cached-search / #-anchored designs stay linear. `walkSteps` counts manual character-walk
 * steps (token expansion, digit reads, qualifier walks).
 * @type {{separatorScanWork: Number, walkSteps: Number}|null}
 */
let scanWorkCounter = null;

/**
 * @summary Test instrumentation: enables or disables deterministic scan-work counting.
 * @param {Boolean} [enabled=true] Whether to enable counting.
 * @returns {void}
 */
export function setScanWorkCounting(enabled = true) {
    scanWorkCounter = enabled ? {separatorScanWork: 0, walkSteps: 0} : null;
}

/**
 * @summary Test instrumentation: returns the current scan-work counters (null when disabled).
 * @returns {{separatorScanWork: Number, walkSteps: Number}|null}
 */
export function getScanWorkCount() {
    return scanWorkCounter;
}

/**
 * Leading prose wrapper char-code test — the manual fast-path equivalent of
 * LEADING_PROSE_WRAPPER_RE. Square brackets wrap mentions in prose (`[src/x]`) and are path token
 * chars (for IPv6 URL authorities), so they are stripped here; the URL branch re-reads brackets
 * inside the authority itself. B1 (r7): this is the ONLY leading wrapper — the r6 authority
 * characters (`! $ % & ' ( ) * , ; =`) are token breakers again, so they can never glue onto a
 * token's leading edge and need no strip.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isLeadingProseWrapperCode(code) {
    return code === 91; // [
}

/**
 * Trailing prose punctuation char-code test — the manual fast-path equivalent of
 * TRAILING_PROSE_PUNCT_RE, used to skip the regex strip for clean token boundaries. B1 (r7):
 * the pre-r6 set — the r6 authority-character extensions (`$ % & ( * =`) are token breakers
 * again and never reach a token's trailing edge.
 * @param {Number} code Character code.
 * @returns {Boolean}
 */
function isTrailingProsePunctCode(code) {
    return code === 33  // !
        || code === 34  // "
        || code === 39  // '
        || code === 41  // )
        || code === 44  // ,
        || code === 46  // .
        || code === 58  // :
        || code === 59  // ;
        || code === 63  // ?
        || code === 93; // ]
}

/**
 * URL scheme prefix (`https://`), captured so the scanner keeps only the URL's path portion.
 * @type {RegExp}
 */
const URL_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * Prose punctuation that can glue onto a mention at sentence end and must not become part of the path.
 * B1 (r7): the pre-r6 set — the r6 authority-character extensions are token breakers again.
 * @type {RegExp}
 */
const TRAILING_PROSE_PUNCT_RE = /[.,;:!?'")\]]+$/;

/**
 * Leading prose wrappers that can glue onto a mention at sentence start. Square brackets are path
 * token chars (for IPv6 URL authorities), so a leading `[` that wraps a mention in prose
 * (`[src/x]`) is stripped here; the URL branch re-reads brackets inside the authority itself.
 * B1 (r7): the pre-r6 single-character wrapper — the r6 authority-character extensions are token
 * breakers again (see {@link isLeadingProseWrapperCode}).
 * @type {RegExp}
 */
const LEADING_PROSE_WRAPPER_RE = /^\[/;

/**
 * Qualified ticket-reference pattern, used to validate a backward-walked qualifier candidate.
 * One or more `segment/` groups followed by a final segment — the same shape the round-3 combined
 * regex enforced inline, now applied only to the candidate the `#`-anchored scan collected.
 * @type {RegExp}
 */
const TICKET_QUALIFIER_RE = /^(?:[A-Za-z0-9][A-Za-z0-9._~-]*\/)+[A-Za-z0-9][A-Za-z0-9._~-]*$/;

/**
 * @summary Normalizes one selector path: trims, converts backslashes to `/`, strips leading `./`
 * segments, collapses duplicate slashes, and drops trailing slashes. Case is preserved — matching
 * stays an exact case-sensitive segment comparison per the issue contract.
 *
 * Root classification happens BEFORE any collapsing: a leading `./` (or `../`) prefix marks the
 * path RELATIVE, and any separators that follow the prefix are part of the relative spelling —
 * they are stripped, never promoted to a root. `.//src/x` therefore normalizes to the relative
 * `src/x`, never the absolute `/src/x` (the round-3 collapse-first order misclassified it).
 * @param {*} rawPath Candidate path value.
 * @returns {String} Normalized path or `''` for non-string/empty input.
 */
export function normalizeSelectorPath(rawPath) {
    if (typeof rawPath !== 'string') {
        return '';
    }

    const trimmed = rawPath.trim();
    if (!trimmed) {
        return '';
    }

    let normalized = trimmed.replace(/\\/g, '/');

    // A leading ./ run marks the path RELATIVE: strip the entire prefix run (each `.` plus its
    // following separators) — those separators belong to the relative spelling, never to an
    // absolute root. `.//src/x` and `.//./src/x` both normalize to the relative `src/x`.
    const relativePrefix = normalized.match(/^((?:\.\/+)+)/);
    if (relativePrefix) {
        normalized = normalized.slice(relativePrefix[0].length);
    }

    return normalized
        .replace(/\/{2,}/g, '/')
        .replace(/\/+$/, '');
}

/**
 * @summary Classifies one captured mention token by its ORIGINAL root spelling and normalizes it.
 * The classification order is load-bearing (round-3 classified after collapsing and misrooted
 * both `C://Users/x` — URL branch before drive — and `.//src/x` — collapse before prefix check):
 * 1. Drive-letter root (`C:`) BEFORE URL scheme — `C://Users/x` is a drive root, never a URL.
 * 2. URL scheme — keep only the path portion, parsing bracketed IPv6 authorities (`[::1]:8080`)
 *    so the authority never glues into a path mention.
 * 3. Everything else — {@link normalizeSelectorPath}, which preserves the original root
 *    classification (leading separators stay absolute, `./`/`../` prefixes stay relative).
 *
 * A fast path returns already-normalized tokens (no `:`, no `\`, no `//`, no leading `.`, no
 * trailing `/`) untouched — the dominant case for dense path-mention fixtures, where the regex
 * pipeline would otherwise dominate the scan cost.
 * @param {String} token Captured token (already stripped of trailing prose punctuation).
 * @returns {String|null} Normalized mention, or null when the token yields no mention.
 */
function classifyMentionToken(token) {
    const colonAt = token.indexOf(':');

    // 1. Drive-letter root BEFORE URL scheme: a single letter + colon is a drive qualifier, so
    //    C://Users/x normalizes to the drive-rooted C:/Users/x and never degrades to a URL path.
    if (colonAt === 1 && isAsciiLetterCode(token.charCodeAt(0))) {
        const rest = token.slice(2);
        if (rest.startsWith('/') || rest.startsWith('\\')) {
            // Drive-rooted: keep the drive qualifier, normalize separators.
            return (token[0] + ':' + rest)
                .replace(/\\/g, '/')
                .replace(/\/{2,}/g, '/')
                .replace(/\/+$/, '');
        }
        // Drive-relative (C:src\x.mjs): meaning depends on the per-drive working directory — no mention.
        return null;
    }

    // 2. URL scheme: keep only the path portion (absolute). The FULL authority is consumed —
    //    userinfo (`user@host`), host, port, and bracketed IPv6 literals (`[::1]` or
    //    `[::1]:8080`) — so the authority never glues into a path mention and never leaks as a
    //    relative one (B2 r5: the tokenizer once split at `@` before this branch saw the
    //    authority, emitting the relative `host/path` from `http://user@host/path`). Bracketed
    //    sections are skipped to their closing bracket before the path search, so
    //    `http://user@[::1]:8080/foo` yields `/foo`.
    if (colonAt > 1) {
        const scheme = token.match(URL_SCHEME_PREFIX_RE);
        if (scheme) {
            const rest = token.slice(scheme[0].length);
            let pathStart = -1;
            for (let i = 0; i < rest.length; i++) {
                const code = rest.charCodeAt(i);
                if (code === 91) {              // [
                    const closeBracket = rest.indexOf(']', i + 1);
                    if (closeBracket === -1) {
                        break;
                    }
                    i = closeBracket;
                } else if (code === 47) {       // /
                    pathStart = i;
                    break;
                }
            }
            if (pathStart === -1) {
                return null;
            }
            return rest.slice(pathStart)
                .replace(/\\/g, '/')
                .replace(/\/{2,}/g, '/')
                .replace(/\/+$/, '');
        }
    }

    // 3. Fast path: an already-normalized token (no colon, no backslash, no duplicate forward
    //    slash, no leading dot, no trailing slash) needs no regex pipeline — return it as-is.
    //    The scanner only captures tokens containing a separator, so the `/` requirement is
    //    already satisfied.
    if (colonAt === -1
        && token.indexOf('\\') === -1
        && token.indexOf('//') === -1
        && token.charCodeAt(0) !== 46          // .
        && token.charCodeAt(token.length - 1) !== 47) { // /
        return token;
    }

    // 4. Leading separator runs, UNC prefixes, relative prefixes, and plain relative tokens all
    //    normalize through the shared rule, which classifies the root from the original spelling.
    return normalizeSelectorPath(token) || null;
}

/**
 * @summary Extracts exact normalized path mentions from turn text. Bare filenames without a directory
 * separator are not path mentions in the untargeted scan; when `targetSet` supplies a root-level
 * target (a normalized name with no separator), a bare or `./`-prefixed occurrence of that exact
 * name matches it — subdirectory paths, prefix/suffix decoys, and absolute spellings never do.
 * Surrounding prose punctuation is stripped. The separator search
 * uses cached native `indexOf` lookups — each cache entry refreshes only when the cached position
 * falls behind the scan cursor, so the native scans never overlap and total work is strictly
 * linear (the round-3 dual `indexOf` pair re-scanned the remaining suffix per iteration for the
 * absent separator kind — quadratic on common one-separator input). Root classification reads the
 * ORIGINAL token spelling before any collapsing (see {@link classifyMentionToken}), and cleanliness
 * for the targeted fast path is tracked inline during the token expansion walks.
 *
 * B1 (r7) URL mode: when the token start begins with a `scheme://` prefix, the forward walk
 * consumes the full RFC 3986 authority (userinfo incl. percent-encoding and the sub-delims, `@`,
 * host, `:port`, bracketed IPv6 literals) up to the first `/` outside brackets, then tokenizes the
 * path per the GENERAL charset — so `http://user%40mail@host/src/x` stays one token and yields only
 * the absolute `/src/x`, while ordinary prose punctuation (`](`, `=`, `,`, `%` outside a URL
 * authority) still breaks tokens exactly like the pre-r6 tokenizer.
 *
 * B1 (r8): the authority consumption is STRUCTURED into its RFC 3986 segments. A bounded lookahead
 * finds the depth-0 `@` delimiting userinfo from host; the userinfo segment admits the sub-delims,
 * `%` and `:` up to that `@`, and the host segment admits only letters, digits, `. - _ ~` and the
 * `:` port separator outside bracketed literals. Any other non-path char in host position
 * TERMINATES the URL token — no path is consumed and a path-less URL emits no mention — so
 * `[docs](https://host),src/x` and `see 'https://host',src/x` yield the adjacent `src/x` mention
 * (the pre-r6 baseline) instead of the r7 false `/x`, and `https://host,https://other/src/x`
 * yields `/src/x` instead of `/other/src/x`. Path-token chars the segment sets reject (`+`, a
 * second `@`, `\`) are still consumed, which keeps every token boundary on a non-path char and
 * the scan strictly linear.
 *
 * B1 (r9): the depth-0 `@` lookahead that selects the userinfo split is bounded by prose
 * terminators — the first `/` at any bracket depth and the pre-R6 breaker sub-delims
 * `$ & ' ( ) * , ;` ({@link isUserinfoSearchBoundCode}) — while still crossing the pinned
 * userinfo-interior spellings (`%`, `!`, `=`, `:`). A path-less URL therefore ends at `)` or `,`
 * and an adjacent scoped mention (`@scope/pkg/file.js` after `[docs](https://host),`) re-tokenizes
 * as its own relative mention (the pre-R6 baseline) instead of being absorbed into the authority
 * as userinfo; and because each lookahead region ends at or before the next token's anchor
 * separator, the regions are disjoint across tokens and total scan work stays strictly linear
 * (the r8 lookahead re-scanned the remaining suffix once per URL token on repeated
 * unmatched-bracket input — quadratic).
 *
 * When `targetSet` (a Set of normalized selector paths) is supplied, the scan collects ONLY
 * mentions that hit a target and short-circuits once every target is found — and for clean
 * tokens it compares the substring against each target via `startsWith` without slicing, which
 * is the dominant cost in exhaustive file-miss scans at scale (40k turns x 4 KB dense mentions).
 * @param {*} text Turn text.
 * @param {Set<String>|null} [targetSet=null] Optional set of normalized selector paths to match.
 * @returns {Set<String>} Normalized path mentions (filtered to `targetSet` when supplied).
 */
export function extractPathMentions(text, targetSet = null) {
    const mentions = new Set();

    if (typeof text !== 'string' || !text) {
        return mentions;
    }

    const len       = text.length;
    const remaining = targetSet ? new Set(targetSet) : null;

    // Root-level targets (normalized selector paths with no separator) never anchor the
    // separator-driven scan below — a bare `README.md` mention contains no `/` or `\` for the
    // scan to anchor on. Resolve them with a dedicated pass first: locate each candidate
    // occurrence, expand to the maximal path-token run around it, strip prose wrappers, classify
    // through the same {@link classifyMentionToken} rule the main scan uses, and compare exactly.
    // Occurrences inside an already-judged token run re-expand to the same token, so the cursor
    // skips past each run and total work stays strictly linear. Absolute spellings (a leading
    // separator, a UNC or drive root, a URL authority) classify through the same rule and never
    // satisfy a relative root target; prefix/suffix decoys expand to a longer token and miss.
    if (remaining) {
        for (const target of [...remaining]) {
            if (target.includes('/') || !isRootTargetScannable(target)) {
                continue;
            }
            let from = 0;
            while (from <= len - target.length) {
                const at = text.indexOf(target, from);
                if (scanWorkCounter) {
                    scanWorkCounter.separatorScanWork += at === -1 ? len - from : at - from;
                }
                if (at === -1) {
                    break;
                }
                let start = at;
                let end   = at + target.length;
                while (start > 0 && isPathTokenCharCode(text.charCodeAt(start - 1))) {
                    start--;
                    if (scanWorkCounter) scanWorkCounter.walkSteps++;
                }
                while (end < len && isPathTokenCharCode(text.charCodeAt(end))) {
                    end++;
                    if (scanWorkCounter) scanWorkCounter.walkSteps++;
                }
                from = end;
                let s = start;
                let e = end;
                while (s < e && isLeadingProseWrapperCode(text.charCodeAt(s))) s++;
                while (e > s && isTrailingProsePunctCode(text.charCodeAt(e - 1))) e--;
                if (s >= e) {
                    continue;
                }
                if (classifyMentionToken(text.slice(s, e)) === target) {
                    mentions.add(target);
                    remaining.delete(target);
                    break;
                }
            }
        }
        if (remaining.size === 0) {
            return mentions;
        }
    }

    // Cached native indexOf separator search: each cache entry is refreshed only when the cached
    // position falls behind the scan cursor, so the native scans never overlap — total work is
    // strictly linear (the round-3 dual indexOf re-scanned the remaining suffix per iteration for
    // the absent separator kind, quadratic on common one-separator input). A -1 cache entry means
    // the separator kind does not occur after the cursor at all and is never re-searched.
    // SF (r5) instrumentation: model each native separator search's true scan distance so specs
    // assert deterministic linear work (see scanWorkCounter). Default off — one extra call per
    // search, no allocation.
    const searchSeparator = (separator, from) => {
        const at = text.indexOf(separator, from);
        if (scanWorkCounter) {
            scanWorkCounter.separatorScanWork += at === -1 ? len - from : at - from;
        }
        return at;
    };

    let pos         = 0;
    let cachedSlash = searchSeparator('/', 0);
    let cachedBack  = searchSeparator('\\', 0);

    while (pos < len) {
        if (cachedSlash !== -1 && cachedSlash < pos) {
            cachedSlash = searchSeparator('/', pos);
        }
        if (cachedBack !== -1 && cachedBack < pos) {
            cachedBack = searchSeparator('\\', pos);
        }

        const sep = cachedSlash === -1
            ? cachedBack
            : cachedBack === -1
                ? cachedSlash
                : Math.min(cachedSlash, cachedBack);
        if (sep === -1) {
            break;
        }

        // Expand the separator to its maximal token run, tracking cleanliness inline (no
        // backslash, colon, duplicate slash, leading dot, trailing slash) so the targeted fast
        // path below never re-scans the token.
        const sepCode = text.charCodeAt(sep);
        let clean = sepCode !== 92 && sepCode !== 58;

        let start = sep;
        while (start > 0 && isPathTokenCharCode(text.charCodeAt(start - 1))) {
            const code = text.charCodeAt(start - 1);
            if (code === 92 || code === 58) {
                clean = false;
            }
            start--;
            if (scanWorkCounter) scanWorkCounter.walkSteps++;
        }
        const firstCode = text.charCodeAt(start);
        if (firstCode === 46 || firstCode === 92 || firstCode === 58) {
            clean = false;
        }
        if (sepCode === 47 && start < sep && text.charCodeAt(sep - 1) === 47) {
            clean = false;
        }

        // B1 (r7): URL-mode detection — does the token start (skipping leading `[` prose
        // wrappers, which the boundary strip below removes anyway) begin with a `scheme://`
        // prefix? The scheme must be ALPHA plus at least one scheme char: a single letter
        // followed by `:` is a DRIVE spelling (`C://x`), which classifyMentionToken resolves
        // through the drive branch, so it must not enter URL mode. When detected, the forward
        // walk below consumes the AUTHORITY with the extended RFC 3986 charset (userinfo
        // incl. %xx and the sub-delims, `@`, host, `:port`, bracketed IPv6) up to the first
        // `/` outside brackets, then the PATH per the general charset — authority characters
        // stay inside one token for the URL branch (the r6 pins) without gluing ordinary
        // prose into false relative mentions (the r6 regression).
        let urlAuthorityStart = -1;
        {
            let i = start;
            while (i < len && text.charCodeAt(i) === 91) {
                i++;
            }
            if (i < len && isAsciiLetterCode(text.charCodeAt(i))) {
                const firstSchemeChar = ++i;
                while (i < len && isUrlSchemeCharCode(text.charCodeAt(i))) {
                    i++;
                    if (scanWorkCounter) scanWorkCounter.walkSteps++;
                }
                if (i > firstSchemeChar && i + 2 < len
                    && text.charCodeAt(i) === 58 && text.charCodeAt(i + 1) === 47 && text.charCodeAt(i + 2) === 47) {
                    urlAuthorityStart = i + 3;
                }
            }
        }

        let end;
        if (urlAuthorityStart !== -1) {
            // URL mode (B1 r8/r9): the authority walk is STRUCTURED RFC 3986-style, not a flat
            // charset walk. The r7 flat walk treated the sub-delims and `%` as authority chars
            // everywhere, so it absorbed adjacent prose — `[docs](https://host),src/x` consumed
            // `),src` as authority and then read `/x` as the URL path, hiding the real `src/x`
            // mention and falsely emitting `/x`. A bounded lookahead first finds the depth-0 `@`
            // that delimits userinfo from host; the walk then enforces the segment charsets:
            // USERINFO (up to the `@`) admits the sub-delims, `%` and `:`; HOST admits only
            // letters, digits, `. - _ ~` and the `:` port separator — ANY other non-path char in
            // host position TERMINATES the URL token (no path is consumed, a path-less URL emits
            // no mention), and the remaining prose re-tokenizes per the general charset, so the
            // adjacent `src/x` becomes its own mention again. Path-token chars the segment sets
            // reject (`+`, a second `@`, `\`) are still consumed: they can never glue prose (the
            // general tokenizer would keep them in the token anyway), and consuming them keeps
            // every token boundary on a non-path char, so the scan cursor always advances.
            //
            // B1 (r9): the lookahead itself is bounded by PROSE TERMINATORS, not just by the
            // authority charset. The r8 lookahead searched for the depth-0 `@` across every
            // userinfo-valid character — sub-delims including `)` and `,` — so after a path-less
            // URL like `https://host` had effectively ended at a prose terminator, it kept
            // scanning and found the `@` of an ADJACENT prose token (`@scope`), rewinding the
            // interpretation into "userinfo@host" and absorbing the adjacent mention
            // (`[docs](https://host),@scope/pkg/file.js` yielded the false absolute
            // `/pkg/file.js` and missed `@scope/pkg/file.js`). The search now stops at the
            // first `/` at ANY bracket depth (an IP literal never contains `/`, and an unmatched
            // `[` can no longer push the bound to end-of-text — the r8 quadratic shape
            // `'https://host,['.repeat(n)` scanned the remaining suffix once per URL token) and
            // at the first prose terminator ({@link isUserinfoSearchBoundCode}), while still
            // crossing the pinned userinfo-interior spellings (`%`, `!`, `=`, `:`). Each lookahead
            // region therefore ends at or before the next token's anchor separator, so the regions
            // are disjoint across tokens and total scan work stays strictly linear.
            clean = false;
            let depth = 0;
            let atPos = -1;
            let look  = urlAuthorityStart;
            while (look < len) {
                const code = text.charCodeAt(look);
                if (code === 47 || isUserinfoSearchBoundCode(code)) {
                    break;                                                  // path start / prose terminator
                }
                if (depth === 0 && code === 64) {
                    if (atPos === -1) atPos = look;                         // userinfo delimiter
                } else if (code === 91) {
                    depth++;
                } else if (code === 93 && depth > 0) {
                    depth--;
                } else if (!isUrlAuthorityCharCode(code)) {
                    break;                                                  // authority bound
                }
                look++;
                if (scanWorkCounter) scanWorkCounter.walkSteps++;
            }

            end = urlAuthorityStart;
            depth = 0;
            let inPath     = false;
            let inUserinfo = atPos !== -1;
            while (end < len) {
                const code = text.charCodeAt(end);
                if (inPath) {
                    if (!isPathTokenCharCode(code)) break;
                } else if (code === 91) {
                    depth++;
                } else if (code === 93) {
                    if (depth > 0) depth--;   // an unmatched `]` stays consumable (pre-r8)
                } else if (depth === 0 && code === 47) {
                    inPath = true;
                } else if (depth === 0 && code === 64 && inUserinfo) {
                    inUserinfo = false;
                } else if (depth > 0) {
                    if (!isUrlAuthorityCharCode(code)) break;  // inside brackets: flat set
                } else if (inUserinfo) {
                    if (!isUserinfoCharCode(code) && !isPathTokenCharCode(code)) break;
                } else if (!isHostCharCode(code) && !isPathTokenCharCode(code)) {
                    break;  // host position: any other char terminates the URL token
                }
                end++;
                if (scanWorkCounter) scanWorkCounter.walkSteps++;
            }
        } else {
            end = sep + 1;
            let prevCode = sepCode;
            while (end < len && isPathTokenCharCode(text.charCodeAt(end))) {
                const code = text.charCodeAt(end);
                if (code === 92 || code === 58 || (code === 47 && prevCode === 47)) {
                    clean = false;
                }
                prevCode = code;
                end++;
                if (scanWorkCounter) scanWorkCounter.walkSteps++;
            }
        }
        if (text.charCodeAt(end - 1) === 47) {
            clean = false;
        }
        pos = end;

        // Adjust boundaries for prose wrappers without slicing.
        let s = start, e = end;
        while (s < e && isLeadingProseWrapperCode(text.charCodeAt(s))) s++;
        while (e > s && isTrailingProsePunctCode(text.charCodeAt(e - 1))) e--;
        if (s >= e) {
            continue;
        }

        // B1 (r5): cleanliness was tracked over the RAW token [start, end), but the targeted fast
        // path compares the WRAPPER-STRIPPED region [s, e) — stripping can expose a leading dot or
        // a trailing separator the raw-token checks never saw ([./src/x], [src/x/]). Re-check the
        // stripped boundaries so any token the general scanner would normalize is routed through
        // the general path instead of being compared raw.
        if (clean) {
            const strippedFirst = text.charCodeAt(s);
            if (strippedFirst === 46 || strippedFirst === 92 || strippedFirst === 58 || text.charCodeAt(e - 1) === 47) {
                clean = false;
            }
        }

        if (remaining && clean) {
            // Targeted fast path: compare the substring against each remaining target directly —
            // no slice, no regex, no Set add for non-matches.
            const tokenLen = e - s;
            for (const target of remaining) {
                if (target.length === tokenLen && text.startsWith(target, s)) {
                    mentions.add(target);
                    remaining.delete(target);
                    break;
                }
            }
            if (remaining.size === 0) {
                return mentions;
            }
            continue;
        }

        // General path: slice, strip prose punctuation, classify, normalize.
        let token = text.slice(s, e);
        if (isLeadingProseWrapperCode(token.charCodeAt(0)) || isTrailingProsePunctCode(token.charCodeAt(token.length - 1))) {
            token = token.replace(LEADING_PROSE_WRAPPER_RE, '').replace(TRAILING_PROSE_PUNCT_RE, '');
        }
        if (!token) {
            continue;
        }

        const normalized = classifyMentionToken(token);
        // A normalized name without a separator counts as a mention only when it hits a supplied
        // target (a root-level selector such as `README.md` matching a bare or ./-prefixed
        // spelling). The untargeted scan keeps the bare-filename exclusion, and a targeted scan
        // never collects names outside its target set.
        if (!normalized || (!normalized.includes('/') && !(remaining && remaining.has(normalized)))) {
            continue;
        }
        if (remaining) {
            if (remaining.has(normalized)) {
                mentions.add(normalized);
                remaining.delete(normalized);
                if (remaining.size === 0) {
                    return mentions;
                }
            }
        } else {
            mentions.add(normalized);
        }
    }

    return mentions;
}

/**
 * @summary Parses one ticket selector into `{number, qualifier, raw}`. Accepts `#42` [not-ticket-ref: selector-syntax example], `42`, and
 * qualified `owner/repo#42` [not-ticket-ref: selector-syntax example]; anything else returns null so callers can fail closed.
 * @param {*} raw Raw selector value.
 * @returns {{number: String, qualifier: String|null, raw: String}|null}
 */
export function parseTicketSelector(raw) {
    if (typeof raw !== 'string') {
        return null;
    }

    const trimmed = raw.trim();
    if (!trimmed) {
        return null;
    }

    const qualified = trimmed.match(/^((?:[A-Za-z0-9][A-Za-z0-9._~-]*\/)+[A-Za-z0-9][A-Za-z0-9._~-]*)#(\d+)$/);
    if (qualified) {
        return {number: qualified[2], qualifier: qualified[1], raw: trimmed};
    }

    const bare = trimmed.match(/^#?(\d+)$/);
    if (bare) {
        return {number: bare[1], qualifier: null, raw: trimmed};
    }

    return null;
}

/**
 * @summary Derives the project-local ticket identity for one workspace key. Git-derived keys
 * (`host/owner/repo`, three or more segments) project to their last two segments (`owner/repo`);
 * shorter keys (explicit slugs) are their own project identity. Local qualifiers carry both the
 * project slug and the full workspace key, so an explicit slug stays distinct from a Git-derived
 * key unless they are literally the same key.
 * @param {*} workspaceKey Workspace key string.
 * @returns {{workspaceKey: String, projectSlug: String, localQualifiers: Set<String>}}
 */
export function deriveProjectIdentity(workspaceKey) {
    const key      = typeof workspaceKey === 'string' ? workspaceKey.trim() : '';
    const segments = key.split('/').filter(Boolean);
    const projectSlug = segments.length >= 3 ? segments.slice(-2).join('/') : key;

    return {
        workspaceKey: key,
        projectSlug,
        localQualifiers: new Set(projectSlug ? [projectSlug, key] : (key ? [key] : []))
    };
}

/**
 * @summary ONE workspace-provenance resolver for WAL-carried memory records, shared by the plane
 * pending recency overlay, the graph-projection drain, and the standalone SQLite row indexing
 * (B2/B3 r6) — both backends compile this exact rule, so a turn's workspace resolves identically
 * everywhere. First NONBLANK candidate wins (trimmed): the record's top-level `workspace`, then
 * `metadata.workspace`, then `metadata.workspaceKey`, then the stored projection
 * `graphProjection.memoryProperties.workspace`. A blank value at one level never masks a valid
 * value at a later level and never qualifies as provenance itself; when every level is blank the
 * resolver returns null and each backend applies its own terminal fallback (the plane's corpus
 * origin at search time, the standalone index's `'default'` row value).
 *
 * Precedence contract (pinned by the B4 r5 / B2 r6 specs): while a record is graph-PENDING, its
 * resolved workspace is what searches judge (the pending overlay carries it, and it overrides an
 * already-visible graph node's stale stored workspace for the same id until the drain catches
 * up); on drain, the same resolved value UPDATES the node's `memoryProperties.workspace` — even
 * over a conflicting stored projection value — so the pre-drain pending view and the post-drain
 * projected view agree and search results never flip across the transition. The stored projection
 * is the LAST candidate: it yields to any nonblank record/metadata value (record-first) and only
 * supplies the workspace when the record and metadata carry none (B2 r6 — round-5 omitted this
 * fallback in the pending resolver, so the owner saw zero matches before the drain and one after).
 * @param {Object} record WAL memory record.
 * @returns {String|null} Resolved workspace, or null when the record carries none.
 */
export function resolveWalWorkspaceProvenance(record) {
    const meta = record?.metadata && typeof record.metadata === 'object' ? record.metadata : {};

    for (const candidate of [
        record?.workspace,
        meta.workspace,
        meta.workspaceKey,
        record?.graphProjection?.memoryProperties?.workspace
    ]) {
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim();
        }
    }

    return null;
}

/**
 * @summary Extracts structured ticket references from turn text, qualified-first. Each reference is
 * `{qualifier, number}`; a qualified reference never also yields a bare reference for its tail.
 *
 * Qualifier validation (B3 r5): the backward-walked candidate is validated as-is first; when it
 * fails, the longest suffix starting at the first alphanumeric is validated — a valid suffix is
 * PRESERVED as the qualifier (`/team/beta#42` [not-ticket-ref: selector-syntax example] and `-team/beta#42` [not-ticket-ref: selector-syntax example] carry `team/beta`; the URL
 * spelling carries `github.com/team/beta`), and a qualified-looking spelling (alphanumeric plus
 * `/`) with no valid suffix is DISCARDED whole. Either way a qualified spelling never degrades to
 * a bare reference that a foreign workspace's bare selector could match; candidates without a
 * `/` (plain prose glued to `#42` [not-ticket-ref: selector-syntax example]) keep the legacy bare behavior.
 *
 * The scan anchors on `#` (a single forward `indexOf` walk — the round-3 combined regex restarted
 * its match at every character position, quadratic across ordinary text), reads the number digits
 * forward, then walks backward once to collect a qualifier candidate. Backward walks never cross a
 * prior `#` (not a qualifier char), so the total work across all references stays strictly linear.
 * @param {*} text Turn text.
 * @returns {{qualifier: String|null, number: String}[]}
 */
export function extractTicketReferences(text) {
    if (typeof text !== 'string' || !text) {
        return [];
    }

    const references = [];
    const len        = text.length;
    let pos          = 0;

    // SF (r5) instrumentation: model each native `#` search's true scan distance (see
    // scanWorkCounter) so specs assert deterministic linear work. Default off.
    const searchHash = from => {
        const at = text.indexOf('#', from);
        if (scanWorkCounter) {
            scanWorkCounter.separatorScanWork += at === -1 ? len - from : at - from;
        }
        return at;
    };

    while (pos < len) {
        const hash = searchHash(pos);
        if (hash === -1) {
            break;
        }

        // Read the number: the maximal digit run immediately after `#` (the greedy run subsumes
        // the not-followed-by-a-digit boundary — `#42` [not-ticket-ref: selector-syntax example]
        // never extracts from `#420` [not-ticket-ref: selector-syntax example]).
        let numberEnd = hash + 1;
        while (numberEnd < len && isDigitCharCode(text.charCodeAt(numberEnd))) {
            numberEnd++;
            if (scanWorkCounter) scanWorkCounter.walkSteps++;
        }
        if (numberEnd === hash + 1) {
            pos = hash + 1;
            continue;
        }
        const number = text.slice(hash + 1, numberEnd);

        // Walk backward from `#` to collect a qualifier candidate (qualified-first:
        // `team/beta#42` [not-ticket-ref: selector-syntax example] is ONE qualified reference,
        // never a bare `#42` [not-ticket-ref: selector-syntax example] bleed). The walk stops at any
        // non-qualifier char — including a prior `#` — so it never re-scans text another reference already covered.
        let qualStart = hash - 1;
        while (qualStart >= 0 && isTicketQualifierCharCode(text.charCodeAt(qualStart))) {
            qualStart--;
            if (scanWorkCounter) scanWorkCounter.walkSteps++;
        }
        qualStart++;

        const candidate = qualStart < hash ? text.slice(qualStart, hash) : '';
        let qualifier   = null;
        if (candidate) {
            if (TICKET_QUALIFIER_RE.test(candidate)) {
                qualifier = candidate;
            } else {
                // B3 (r5): the raw candidate failed validation, but the walk may have collected
                // leading prose/separator characters around a VALID qualifier suffix —
                // `/team/beta#42` [not-ticket-ref: selector-syntax example], `-team/beta#42` [not-ticket-ref: selector-syntax example], and `https://github.com/team/beta#42` [not-ticket-ref: selector-syntax example] (whose
                // walk stops at the scheme colon). Preserve the valid suffix when one exists; a
                // qualified-looking spelling (alphanumeric + `/`) with NO valid suffix is
                // unsupported — discard the whole reference rather than let it degrade to a bare
                // `#42` [not-ticket-ref: selector-syntax example] that a foreign workspace's bare selector could match.
                let suffixStart = 0;
                while (suffixStart < candidate.length
                    && !isAsciiLetterCode(candidate.charCodeAt(suffixStart))
                    && !isDigitCharCode(candidate.charCodeAt(suffixStart))) {
                    suffixStart++;
                }
                const suffix = candidate.slice(suffixStart);
                if (suffix && TICKET_QUALIFIER_RE.test(suffix)) {
                    qualifier = suffix;
                } else if (suffix && candidate.includes('/')) {
                    pos = numberEnd;
                    continue;
                }
            }
        }

        references.push({qualifier, number});
        pos = numberEnd;
    }

    return references;
}

/**
 * @summary Matches the query axis: every whitespace-separated token must appear case-insensitively
 * in the turn text. An absent/blank query matches everything (axis not supplied).
 * @param {*} text Turn text.
 * @param {*} query Raw query string.
 * @returns {Boolean}
 */
export function matchQueryTokens(text, query) {
    if (typeof query !== 'string' || !query.trim()) {
        return true;
    }

    const haystack = String(text ?? '').toLowerCase();

    return query
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
        .every(token => haystack.includes(token));
}

/**
 * @summary Normalizes raw `pre_brief_session` selector arguments into canonical axis values.
 * Empty arrays and blank strings do not supply an axis; an unparseable ticket is flagged via
 * `invalidTicket` so callers fail closed instead of silently ignoring it. Malformed SUPPLY (wrong
 * types — a non-string query, a non-array files value or non-string entries, a non-string ticket)
 * is flagged via `invalidQuery` / `invalidFiles` / `invalidTicket` as well: it must fail closed at
 * the service layer, never silently degenerate into "axis not supplied".
 *
 * Blank-ticket contract (both backends): a blank or whitespace-only `ticket` string is an ABSENT
 * axis — dropped, not malformed. A known target + `ticket: ''` returns the legacy brief verbatim
 * (the mixing rule); `{query, ticket: ''}` standalone is a query-only search; a blank ticket alone
 * (no other axis, no target) returns INVALID_PARAMETERS because no axis remains. Wrong-typed axes
 * (non-string ticket) stay INVALID_PARAMETERS.
 * @param {Object} [input={}]
 * @param {*} [input.query] Raw query string.
 * @param {*} [input.files] Raw files array.
 * @param {*} [input.ticket] Raw ticket selector.
 * @returns {{query: String|null, files: String[]|null, ticket: Object|null, invalidQuery: Boolean, invalidFiles: Boolean, invalidTicket: Boolean, supplied: Boolean}}
 */
export function normalizeBriefingSelectors({query, files, ticket} = {}) {
    const invalidQuery = query !== undefined && query !== null && typeof query !== 'string';

    const invalidFiles = files !== undefined && files !== null
        && (!Array.isArray(files) || files.some(entry => typeof entry !== 'string'));

    const normalizedQuery = typeof query === 'string' && query.trim() ? query.trim() : null;

    let normalizedFiles = null;
    if (Array.isArray(files)) {
        const seen = new Set();
        for (const entry of files) {
            const normalized = normalizeSelectorPath(entry);
            if (normalized && !seen.has(normalized)) {
                seen.add(normalized);
                (normalizedFiles ??= []).push(normalized);
            }
        }
    }

    let parsedTicket  = null;
    let invalidTicket = ticket !== undefined && ticket !== null && typeof ticket !== 'string';
    if (typeof ticket === 'string' && ticket.trim()) {
        parsedTicket = parseTicketSelector(ticket);
        if (!parsedTicket) {
            invalidTicket = true;
        }
    }

    return {
        query        : normalizedQuery,
        files        : normalizedFiles,
        ticket       : parsedTicket,
        invalidQuery,
        invalidFiles,
        invalidTicket,
        supplied     : Boolean(normalizedQuery || normalizedFiles || parsedTicket)
    };
}

/**
 * @summary Builds the fail-closed error lines for malformed supplied selector axes (empty when none).
 * Shared by the plane service and the standalone index so both name the same axes the same way.
 * @param {Object} selectors Normalized selectors from {@link normalizeBriefingSelectors}.
 * @param {Object} [raw={}] The raw caller arguments (`query`, `files`, `ticket`).
 * @returns {String[]} One message line per malformed axis.
 */
export function describeInvalidSelectorAxes(selectors, {query, files, ticket} = {}) {
    const errors = [];

    if (selectors.invalidQuery) {
        errors.push(`Invalid query selector: expected a string, received ${JSON.stringify(query)}.`);
    }
    if (selectors.invalidFiles) {
        errors.push('Invalid files selector: expected an array of path strings.');
    }
    if (selectors.invalidTicket) {
        errors.push(typeof ticket === 'string'
            ? `Invalid ticket selector "${ticket}". Expected '#42', '42', or a project-qualified 'owner/repo#42'.`
            : `Invalid ticket selector ${JSON.stringify(ticket)}: expected '#42', '42', or a project-qualified 'owner/repo#42'.`);
    }

    return errors;
}

/**
 * @summary Resolves the `pre_brief_session` `limit` argument into a clamped turn count, failing closed
 * on supplied values below 1. One rule shared by the plane service and the standalone index so the
 * tool schema (`minimum: 1`), both services, and the documented clamp never diverge:
 * - absent / `null` / blank (including whitespace-only strings, trimmed first) / non-finite input
 *   falls back to `defaultValue` (legacy fall-through);
 * - a supplied finite value below 1 (zero or negative) is REJECTED (`ok: false`) — zero must never
 *   silently become the default limit, and negatives must not silently clamp;
 * - otherwise the value truncates and clamps into `1..maxValue`.
 * @param {*} rawLimit Raw caller-supplied limit.
 * @param {Object} options
 * @param {Number} options.defaultValue Limit applied when the argument is absent or unparseable.
 * @param {Number} options.maxValue Upper clamp for the resolved turn count.
 * @returns {{ok: Boolean, value: Number, raw: Number, defaulted: Boolean, error: String|undefined}}
 * `value` is the clamped turn count, `raw` the unclamped numeric value for legacy neighbor pulls.
 */
export function resolvePreBriefLimit(rawLimit, {defaultValue, maxValue}) {
    // Strings trim before the blank-default rule: a whitespace-only limit defaults exactly like ''
    // instead of coercing to zero and failing closed.
    const candidate = typeof rawLimit === 'string' ? rawLimit.trim() : rawLimit;

    if (candidate === undefined || candidate === null || candidate === '') {
        return {ok: true, value: defaultValue, raw: defaultValue, defaulted: true, error: undefined};
    }

    const numeric = Number(candidate);

    if (!Number.isFinite(numeric)) {
        return {ok: true, value: defaultValue, raw: defaultValue, defaulted: true, error: undefined};
    }

    if (numeric < 1) {
        return {
            ok       : false,
            value    : defaultValue,
            raw      : numeric,
            defaulted: false,
            error    : `Invalid limit ${JSON.stringify(rawLimit)}: pre_brief_session limit must be a number >= 1 (selector turns clamp to 1..${maxValue}).`
        };
    }

    return {
        ok       : true,
        value    : Math.min(maxValue, Math.trunc(numeric)),
        raw      : numeric,
        defaulted: false,
        error    : undefined
    };
}

/**
 * @summary Scores one candidate turn's query-match strength for within-pool ranking: the total
 * count of case-insensitive occurrences of every whitespace-separated query token in the turn
 * text. Matching itself stays conjunctive ({@link matchQueryTokens} — every token must appear),
 * so this score only orders the turns that already matched: a turn whose text repeats the query
 * tokens ranks above one that mentions each once, whatever their relative recency. Substring
 * occurrences count, exactly like the matching containment rule. An absent or blank query scores
 * zero for every turn, so ranking falls back to pure recency.
 * @param {*} text Turn text.
 * @param {*} query Raw query string.
 * @returns {Number} Total query-token occurrence count (0 when no query is supplied).
 */
export function scoreQueryTokenHits(text, query) {
    if (typeof query !== 'string' || !query.trim()) {
        return 0;
    }

    const haystack = String(text ?? '').toLowerCase();
    let hits = 0;

    for (const token of query.toLowerCase().split(/\s+/).filter(Boolean)) {
        let from = 0;
        while (from <= haystack.length - token.length) {
            const at = haystack.indexOf(token, from);
            if (at === -1) {
                break;
            }
            hits++;
            from = at + token.length;
        }
    }

    return hits;
}

/**
 * @summary Evaluates every supplied selector axis conjunctively against one candidate turn.
 * Ticket locality is judged against the turn's own workspace key (which equals the active workspace
 * under default scope), so cross-workspace recall still rejects foreign qualified references inside
 * each turn's own project.
 * @param {Object} turn Candidate turn.
 * @param {String} turn.text Searchable turn text (prompt + thought + response + facet text).
 * @param {String[]} [turn.artifacts] Structured artifacts metadata.
 * @param {String} [turn.workspaceKey] Workspace key carrying the turn.
 * @param {Object} selectors Normalized selectors from {@link normalizeBriefingSelectors}.
 * @param {Object} [context={}] Fallback context.
 * @param {String} [context.workspaceKey] Fallback workspace key when the turn carries none.
 * @returns {Boolean} True when every supplied axis matches.
 */
export function matchBriefingSelectors(turn, selectors, context = {}) {
    const text         = typeof turn?.text === 'string' ? turn.text : '';
    const artifacts    = Array.isArray(turn?.artifacts) ? turn.artifacts : [];
    const workspaceKey = turn?.workspaceKey ?? context.workspaceKey ?? '';

    if (selectors.files) {
        const artifactPaths = new Set(artifacts.map(normalizeSelectorPath).filter(Boolean));
        // Targeted scan: collect only mentions that hit a selector file and short-circuit once
        // every selector file is found — avoids materializing the full mention Set on exhaustive
        // file-miss scans at scale.
        const selectorSet  = new Set(selectors.files);
        const mentionHits  = extractPathMentions(text, selectorSet);
        const filesMatch   = selectors.files.some(file => mentionHits.has(file) || artifactPaths.has(file));

        if (!filesMatch) {
            return false;
        }
    }

    if (selectors.ticket) {
        const identity = deriveProjectIdentity(workspaceKey);

        // A foreign qualified selector can never match inside this project.
        if (selectors.ticket.qualifier && !identity.localQualifiers.has(selectors.ticket.qualifier)) {
            return false;
        }

        const ticketMatch = extractTicketReferences(text).some(reference =>
            reference.number === selectors.ticket.number &&
            (reference.qualifier === null || identity.localQualifiers.has(reference.qualifier))
        );

        if (!ticketMatch) {
            return false;
        }
    }

    if (selectors.query && !matchQueryTokens(text, selectors.query)) {
        return false;
    }

    return true;
}
