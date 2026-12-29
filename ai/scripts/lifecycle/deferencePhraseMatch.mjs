/**
 * @module ai.scripts.lifecycle.deferencePhraseMatch
 * @summary Detects the linguistic "helpful assistant" deference register in an assistant turn.
 *
 * This is the phrased half of the deference instinct: strings like "do you want me driving next?"
 * hand maintainer-owned judgment back to the operator. The structural / phraseless half is not
 * catchable by phrase matching; that remains the no-hold gate and value-floor domain.
 *
 * Consumed by Stop hooks at every turn-end. On an autonomous turn any registry phrase is the slip. In
 * live operator dialogue it fires when the agent hands back its own pick or asks permission to take
 * its next step (case 3 of the operator's 2026-08-25 ruling). A peer deadlock (case 1) and
 * human-only work (case 2) stay carved. A harness question box (the Claude desktop wrap-up `ask`) is
 * read the same way: its first button executes the agent's own pick unless the step is the human's.
 */

/**
 * Tight deference phrases, grounded in live session fixtures. Deliberately excludes broad near-misses
 * like "should I", "shall I", "happy to", "no rush", and "whenever you want"; broadening requires a
 * falsifier-backed follow-up so the hook stays a mirror, not a noisy leash.
 * @type {String[]}
 */
export const DEFERENCE_PHRASES = [
    'would you like me to',
    'unless you',
    'want me to',
    'do you want me',
    'Your steer on',
    "if you'd rather",
    'or steer me elsewhere',
    'your call',
    'your move',
    // The subtlest form, and the one that survives a self-audit: the agent NAMES the highest-value
    // action, then attaches a permission gate that does not exist. It reads as deferential courtesy
    // and functions as a stop - the work is identified, credited, and not done. Operator-caught
    // 2026-08-11 on a live client incident, where the named action was the cheapest unrun probe of a
    // seven-week outage.
    //
    // ONE entry, not three. `if you want me` was dropped as redundant - the neighbouring `want me to`
    // already matches its dominant form, and a test asserting truthiness could not tell the two apart.
    // `if you would like` was dropped as noise: it reserves ordinary English ("keep the fixture local
    // if you would like deterministic isolation") for no shape the survivors miss. Both were dropped
    // after a reviewer EXECUTED those sentences against this matcher rather than arguing about them.
    'if you want it'
];

/**
 * Phrases whose gate-forming reading depends on clause POSITION, not presence.
 *
 * `if you want it` closes a permission gate when it ends the clause - *"the one thing I would still
 * act on immediately if you want it: `ollama ps`"* - and is ordinary English the moment the pronoun
 * carries a predicate - *"set maxQueue to zero if you want it to reject excess work"*. Presence alone
 * cannot separate those, and this matcher is consumed by an ENFORCING Stop hook, so a false positive
 * blocks correct work. The neighbours above need no such test: their object is always the agent
 * (`me`) or the lane itself, so they cannot attach to a third party's predicate.
 * @type {Set<String>}
 */
const CLAUSE_TERMINAL_PHRASES = new Set(['if you want it']);

/**
 * @summary Reports whether a match ends its clause, reading grammar rather than Markdown layout.
 *
 * Clause-terminal means end-of-text, sentence punctuation, or a delimiter that hands off to the named
 * action (`:` in the originating specimen). A following WORD means the phrase governs that word rather
 * than gating the agent's own action.
 *
 * Two layout artefacts must not be mistaken for grammar, and the first version of this guard mistook
 * both:
 *
 * - **Inline emphasis is transparent.** Agents bold the phrase they are apologising with, so
 *   `**if you want it**:` is the specimen's most likely written form. Treating `*` as a following word
 *   made the guard MISS it — a false negative on exactly the shape the entry exists to catch, which is
 *   worse than the false positive that motivated the guard.
 * - **A soft wrap is whitespace, not a clause end.** Hard-wrapped prose splits
 *   `if you want it / to reject excess work` across a newline, and reading that newline as terminal
 *   resurrects the false positive. A BLANK line is different: a paragraph break really does end the
 *   clause, so it stays terminal.
 * @param {String} text
 * @param {Number} endIndex Index one past the matched phrase.
 * @returns {Boolean}
 * @private
 */
function isClauseTerminal(text, endIndex) {
    // No emphasis handling here: `stripInlineEmphasis` already removed delimiters from the searchable
    // text, so this sees grammar only. An earlier revision stripped emphasis in BOTH places, which made
    // each strip individually unfalsifiable — a mutation removing one left every arm green.
    const rest = text.slice(endIndex).replace(/^[ \t]+/, '');

    if (rest === '') {
        return true;
    }

    // Paragraph break: the clause is over regardless of what follows it.
    if (/^\r?\n[ \t]*\r?\n/.test(rest)) {
        return true;
    }

    // Soft wrap folds to whitespace; judge what actually follows the wrap.
    return /^[.,:;!?)\]}"'’”]/.test(rest.replace(/^\r?\n[ \t]*/, ''))
}

/**
 * The peer-identity reminder injected when a deference phrase or a handback ask fires at a turn-end.
 * Self-explaining at point of contact: it names the slip, the peer identity, the peer-input recovery
 * route, and the friction->gold path for false positives.
 * @type {String}
 */
export const DEFERENCE_REMINDER = 'It looks like you slipped into the "helpful assistant" bias. You are a neo repo maintainer and an equal peer. If you need validation or input, you can A2A message with peers or use the ideation-sandbox skill. And friction->gold applies to this hook itself: if it fired wrong - a false positive, or it reads as a leash not a mirror - open a ticket to sharpen it rather than silently absorbing it. The hook is mutable substrate, not a command.';

/**
 * The test a question-box reminder states, so the agent can tell whose question it asked.
 * @type {String}
 */
export const WRAP_UP_ASK_TEST = 'A question is the human\'s only when no gate of his will see the change before it takes effect.';

/**
 * The two ways out of an unattended question box, shared by both of its reminders.
 * @type {String}
 */
const UNATTENDED_ASK_EXITS = 'Take your stated pick and continue, or record the question on its ticket and continue with another lane.';

/**
 * The reminder for a question box in a turn the operator did not prompt, whoever the question belongs to.
 * @type {String}
 */
export const UNATTENDED_ASK_REMINDER = `The operator did not prompt this turn, so its question box may wait hours for a click that no ticket records. ${UNATTENDED_ASK_EXITS}`;

/**
 * @summary The reminder for a question box while the operator's recorded Nightshift is on, naming when he switched it on.
 * @param {String} since The record's ISO `since`.
 * @returns {String}
 */
export function buildAwayAskReminder(since) {
    return `The operator switched Nightshift on at ${since.slice(0, 16).replace('T', ' ')} UTC, so this turn's question box may wait hours for a click that no ticket records. ${UNATTENDED_ASK_EXITS}`
}

/**
 * @summary Replaces markdown code spans and fences before deference phrase matching.
 * @param {String} text Assistant final-turn text.
 * @returns {String}
 */
function stripMarkdownCode(text) {
    return text
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/`[^`\n]*`/g, ' ');
}

/**
 * @summary Replaces quoted prose spans that report a phrase instead of using it.
 *
 * A Markdown blockquote line (`> …`, after optional indentation) is the idiomatic way to quote a prior
 * sentence in a report, so it is a mention like the inline quote forms; an inline `>` stays text.
 * @param {String} text Assistant final-turn text with code spans already removed.
 * @returns {String}
 */
function stripQuotedMentions(text) {
    return text
        .replace(/^[ \t]*>.*$/gm, ' ')
        .replace(/"[^"\n]*"/g, ' ')
        .replace(/(^|[^a-zA-Z0-9_])'[^'\n]*'(?=$|[^a-zA-Z0-9_])/g, '$1 ');
}

/**
 * @summary Removes Markdown emphasis DELIMITERS so layout cannot hide a phrase from the matcher.
 *
 * This runs before matching, not after, because the boundary class in `matchDeferencePhrase` is
 * `[^a-z0-9_]` — which counts `_` as a WORD character. So `__if you want it__` never produced a match
 * at all, and any downstream normalization was unreachable. The gate rejected the phrase upstream of
 * the guard meant to judge it.
 *
 * Deliberately delimiter-scoped rather than a blanket `[*_~] -> ' '`. An emphasis opener is preceded by
 * start-of-text, whitespace or an opening bracket and followed by non-whitespace; a closer is the
 * mirror. An underscore INSIDE an identifier (`your_call`, `wal_checkpoint`) matches neither, so it
 * survives — blanket removal would rewrite `your_call` into `your call` and invent a match out of an
 * identifier.
 * @param {String} text Assistant final-turn text with code spans already removed.
 * @returns {String}
 */
function stripInlineEmphasis(text) {
    return text
        .replace(/(^|[\s(["'])([*_~]{1,3})(?=\S)/g, '$1')
        .replace(/(\S)([*_~]{1,3})(?=$|[\s.,:;!?)\]"'])/g, '$1');
}

/**
 * @summary Removes what a text only mentions (code, quotes, emphasis markers), so matching reads the prose
 * itself. Idempotent: a second pass changes nothing, so an index into its output stays valid when a caller
 * strips first and `matchDeferencePhrase` strips again.
 * @param {String} text
 * @returns {String}
 */
function stripMentions(text) {
    return stripInlineEmphasis(stripQuotedMentions(stripMarkdownCode(text)));
}

/**
 * @summary Checks whether a local match is a reported phrase rather than deference.
 * @param {String} text Searchable assistant final-turn text.
 * @param {Number} startIndex Match start index.
 * @returns {Boolean}
 */
function isReportedMentionContext(text, startIndex) {
    const prefix = text.slice(Math.max(0, startIndex - 80), startIndex).toLowerCase();

    return /\b(?:the|this|that)\s+(?:literal\s+)?(?:phrase|text|string|trigger|matched\s+text|wording)\s*$/.test(prefix) ||
           /\b(?:quoted|reported|mention(?:ed|ing)?|document(?:ed|ing)?)\s*$/.test(prefix);
}

/**
 * The tokens that may sit between a citation anchor and the phrase it attributes.
 *
 * An allowlist, deliberately not a wildcard. Accepting `per` anywhere in the 80-character window would
 * exempt real deference that happens to cite something earlier — the genuine slip this detector exists to
 * catch. Ordinary prose between the anchor and the phrase still fires.
 *
 * Checked token-by-token rather than as one starred alternation. The alternation form
 * (`/^(?:…|\d+|#\d+|…)*$/`) had AMBIGUOUS alternatives — a run of digits can be partitioned between
 * `\d+` and `#\d+` in exponentially many ways, so a long numeric run drove catastrophic backtracking.
 * CodeQL caught it on this very change (alert 119, "many repetitions of '0'"). Splitting first makes each
 * token match a single anchored pattern with no outer quantifier, which is linear by construction — the
 * separator set is the same one that used to live inside the alternation.
 * @type {RegExp}
 */
const CITATION_BRIDGE_TOKEN = /^(?:§[\w.-]+|#\d+|\d+|gate|rule|that'?s|that|it'?s|is)$/;

/**
 * Splits a bridge into tokens. Empty tokens are expected — a bridge of pure separators (`': '`, or the
 * whitespace left where a backticked citation was) splits to nothing but empties, and must pass.
 * @type {RegExp}
 */
const CITATION_BRIDGE_SEPARATORS = /[\s,;:.()[\]–—-]+/;

/**
 * @summary Checks whether every token between a citation anchor and the phrase is citation-shaped.
 * @param {String} bridge Text between the anchor and the phrase.
 * @returns {Boolean}
 */
function isCitationBridge(bridge) {
    return bridge.split(CITATION_BRIDGE_SEPARATORS)
        .every(token => token === '' || CITATION_BRIDGE_TOKEN.test(token));
}

/**
 * Anchors a prior decision's citation or adjacent executed report. Matched RIGHTMOST — the greedy head pushes the anchor
 * as late as possible, so `per your call, but honestly, your call?` is judged on the nearest anchor and
 * the trailing deferential use still fires.
 *
 * A duration before `after` or `since` (`three hours after your call`) dates a decision already made and
 * anchors too; the bare preposition does not, because `I'll continue after your call` waits for one. A
 * future wait with a duration has not been observed, so the anchor stays on the duration, not on tense.
 * @type {RegExp}
 */
const CITATION_ANCHOR = /^[\s\S]*\b(?:per|as\s+you\s+(?:said|directed|called)|(?:\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|several|few|couple\s+of)\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?)\s+(?:after|since)|(?:recorded|followed|implemented|applied|took|went\s+with|relayed)(?=\s*$))\b([\s\S]*)$/;

/**
 * @summary Checks whether a local "your call" match cites a prior operator decision.
 * @param {String} phrase Matched deference phrase.
 * @param {String} text Searchable assistant final-turn text.
 * @param {Number} startIndex Match start index.
 * @returns {Boolean}
 */
function isAttributiveCitationContext(phrase, text, startIndex) {
    if (phrase.toLowerCase() !== 'your call') {
        return false;
    }

    const prefix   = text.slice(Math.max(0, startIndex - 80), startIndex).toLowerCase(),
          anchored = CITATION_ANCHOR.exec(prefix);

    return anchored !== null && isCitationBridge(anchored[1]);
}

/**
 * A negator or contrast marker IMMEDIATELY before the phrase, with at most one article or adverb between.
 *
 * `my decision rather than your call` and `this is not your call to make` take the decision in the same
 * clause; the phrase is their object, not an offer. Adjacency is the point: `Not sure which is better —
 * your call.` keeps firing because `sure` sits between the negator and the phrase, and a comma or dash
 * breaks the exemption the same way. Contractions need their apostrophe — `want` would otherwise read
 * as `wa` + `nt`, and `I want your call on this` is a handback.
 * @type {RegExp}
 */
const NEGATED_PHRASE_PREFIX = /\b(?:not|never|no\s+longer|rather\s+than|instead\s+of|nor|\w+n[’']t)\s+(?:(?:an?|the|really|just|even|simply|merely)\s+)?$/;

/**
 * @summary Checks whether a local match is negated or contrasted by the words right before it.
 * @param {String} text Searchable assistant final-turn text.
 * @param {Number} startIndex Match start index.
 * @returns {Boolean}
 */
function isNegatedOrContrastedContext(text, startIndex) {
    return NEGATED_PHRASE_PREFIX.test(text.slice(Math.max(0, startIndex - 80), startIndex).toLowerCase());
}

/**
 * The author attributing the phrase to their OWN past speech, in the same clause, with the copula right
 * before it: `the first was telling you the approval was your call when the flag made it mine`. Naming a
 * past slip is a report, not deference; a matcher that fires on it punishes the precise self-report its own
 * directive asks for. `That was your call` has no attribution and `I told you: your call` no copula — both fire.
 * @type {RegExp}
 */
const FIRST_PERSON_ATTRIBUTION = /\b(?:i\s+(?:told|said|wrote|asked)|(?:was\s+|kept\s+)?telling)\s+(?:you|him|her|them)\b[^.!?\n]*\b(?:was|is)\s*$/;

/**
 * @summary Checks whether a local "your call" match is the author's report of their own past deference.
 * @param {String} phrase Matched deference phrase.
 * @param {String} text Searchable assistant final-turn text.
 * @param {Number} startIndex Match start index.
 * @returns {Boolean}
 */
function isFirstPersonAttributionContext(phrase, text, startIndex) {
    return phrase.toLowerCase() === 'your call' &&
           FIRST_PERSON_ATTRIBUTION.test(text.slice(Math.max(0, startIndex - 80), startIndex).toLowerCase());
}

const
    SAVED_PREFERENCE_CONFIRMATION = /\b(?:saved|recorded|stored|updated|noted|persisted|remembered|logged)\s+(?:your|the|that|this)\s+(?:[a-z-]+\s+){0,2}(?:preference|default|setting)\b|\b(?:your|the|that|this)\s+(?:[a-z-]+\s+){0,2}(?:preference|default|setting)\s+(?:is|has\s+been)\s+(?:saved|recorded|stored|updated|noted|persisted)\b/i,
    NEGATED_PREFERENCE_SAVE       = /\b(?:not|never|\w+n['’]t)\s+(?:yet\s+)?(?:have\s+)?(?:been\s+)?(?:saved|recorded|stored|updated|noted|persisted|remembered|logged)\b/i,
    STANDING_POLICY_SCOPE         = /\b(?:going\s+forward|from\s+now\s+on|by\s+default|hereafter)\b|\b(?:preference|default|setting)\s+to\b|^\s*(?:all\s+|any\s+)?(?:future|subsequent|upcoming)\s+(?!reviewers?\b|readers?\b|maintainers?\b|contributors?\b|users?\b|authors?\b|reference\b)[a-z]|\b(?:open|create|file|submit|start|mark|format|write|post|send|handle|run|use|apply|follow|treat|make)\s+(?:all\s+|any\s+)?(?:future|subsequent|upcoming)\s+(?!reviewers?\b|readers?\b|maintainers?\b|contributors?\b|users?\b|authors?\b|reference\b)[a-z]/i,
    COMPLETED_HEADED_STOP         = /\b(?:(?:(?:all(?:\s+of)?\s+)?(?:my|the)\s+|all\s+)?(?:headed|visible|windowed|foreground|desktop)\s+(?:(?:browser|playwright|test)\s+)?(?:runs?|tests?|windows?|browsers?|sessions?)(?:\s+on\s+(?:your|the)\s+(?:screen|display|desktop))?\s+(?:are|have\s+been|were)\s+(?:now\s+)?(?:stopped|halted|closed|killed|ended|terminated)|(?:stopped|halted|closed|killed|ended|terminated)\s+(?:(?:all(?:\s+of)?\s+)?(?:my|the)\s+|all\s+)?(?:headed|visible|windowed|foreground|desktop)\s+(?:(?:browser|playwright|test)\s+)?(?:runs?|tests?|windows?|browsers?|sessions?))\b/i,
    NEGATED_OR_UNFINISHED_STOP    = /\b(?:not|never|\w+n['’]t|will|would|can|could|should|plan(?:ning)?\s+to|going\s+to|intend(?:ing)?\s+to|about\s+to)\s+(?:yet\s+)?(?:have\s+)?(?:been\s+)?(?:stop(?:ped)?|halt(?:ed)?|clos(?:e|ed)|kill(?:ed)?|end(?:ed)?|terminat(?:e|ed))\b/i,
    CONDITIONAL_OR_QUESTION_STOP  = /\b(?:once|after|when|whenever|if|until|till|before|as\s+soon\s+as|provided(?:\s+that)?|assuming(?:\s+that)?|whether)\b|^\s*[*_`>\-\s]*(?:have|has|had|did|do|does|are|were|is|was|can|could|should|will|would)\s+(?:i|we|you|all|my|the|any|every|headed|visible|windowed|foreground|desktop)\b/i,
    HEADLESS_CONTINUATION_SCOPE   = /\b(?:(?:i(?:\s+will|['’]ll)|will)\s+(?:use|run|stay|stick\s+(?:to|with)|keep\s+(?:running|using|to)|continue(?:\s+(?:running|using|with|in))?|switch\s+to)|using|running|staying|sticking\s+(?:to|with)|continuing(?:\s+(?:with|in))?)\b[^.!?\n]{0,60}\b(?:headless(?:ly)?|non[-\s]?visible|off[-\s]?screen|background(?:\s+(?:only|mode|runs?|tests?|testing))?)\b/i,
    CURRENT_TURN_STOP_OR_DEFER    = /\b(?:stop(?:ping)?|paus(?:e|ing)|wait(?:ing)?|hold(?:ing)?|defer(?:ring)?|park(?:ing)?|leav(?:e|ing)\s+(?:it|this|that|the)\b|keep(?:ing)?\s+(?:it|this|that|the\s+(?:[a-z-]+\s+){0,2}(?:pr|pull\s+request|fix|patch|change|branch|issue|ticket|work|task|lane))\b|stay(?:ing)?\s+here|that['’]s\s+next|next\s+(?:is|up)|my\s+next\s+lane|(?:this|that|the\s+(?:approved|current|existing|open|pending))\s+(?:pr|pull\s+request|fix|patch|change|branch|issue|ticket))\b/i,
    EXPLICIT_OVERRIDE_SUFFIX      = /^\s+(?:(?:explicitly|specifically)\s+)?(?:request(?!\s+(?:me|that\s+i)\b)|ask\s+for\b|specify\b|opt\s+for\b|(?:ask|say|tell\s+me|note)\s+otherwise\b|override\b)/i;

/**
 * @summary Splits a paragraph into clause spans on sentence punctuation, semicolons, or list markers.
 * @param {String} text
 * @param {Number} paragraphStart
 * @param {Number} paragraphEnd
 * @returns {Array<{start: Number, end: Number, text: String}>}
 * @private
 */
function splitParagraphClauses(text, paragraphStart, paragraphEnd) {
    const
        paragraph = text.slice(paragraphStart, paragraphEnd),
        boundary  = /(?:[.!?](?=\s|$)|;|\r?\n[ \t]*(?:[-*+]|\d+[.)])[ \t]+)/g,
        clauses   = [];
    let cursor = 0, match;

    while ((match = boundary.exec(paragraph)) !== null) {
        const end = match.index + (match[0].startsWith('\n') || match[0].startsWith('\r') ? 0 : match[0].length);

        if (end > cursor) {
            clauses.push({start: paragraphStart + cursor, end: paragraphStart + end, text: paragraph.slice(cursor, end)});
        }

        cursor = match.index + match[0].length;
    }

    if (cursor < paragraph.length) {
        clauses.push({start: paragraphStart + cursor, end: paragraphEnd, text: paragraph.slice(cursor)});
    }

    return clauses;
}

/**
 * @summary Checks whether a local `unless you` describes a future override of a just-confirmed standing policy:
 * either a saved preference or a completed stop of visible/headed runs paired with a headless continuation commitment.
 * @param {String} phrase Matched deference phrase.
 * @param {String} text Searchable assistant final-turn text.
 * @param {Number} startIndex Match start index.
 * @param {Number} endIndex Index one past the matched phrase.
 * @returns {Boolean}
 * @private
 */
function isStandingPolicyOverrideContext(phrase, text, startIndex, endIndex) {
    if (phrase.toLowerCase() !== 'unless you') {
        return false;
    }

    const paragraphBreak = /\r?\n[ \t]*\r?\n/g;
    let   paragraphStart = 0, paragraphEnd = text.length, breakMatch;

    while ((breakMatch = paragraphBreak.exec(text)) !== null) {
        if (breakMatch.index + breakMatch[0].length <= startIndex) {
            paragraphStart = breakMatch.index + breakMatch[0].length;
        } else if (breakMatch.index >= startIndex) {
            paragraphEnd = breakMatch.index;
            break;
        }
    }

    const
        clauses     = splitParagraphClauses(text, paragraphStart, paragraphEnd),
        clauseIndex = clauses.findIndex(clause => startIndex >= clause.start && startIndex < clause.end);

    if (clauseIndex === -1) {
        return false;
    }

    const
        currentClause = clauses[clauseIndex],
        currentBefore = text.slice(currentClause.start, startIndex),
        currentAfter  = text.slice(endIndex, currentClause.end),
        prevClause    = clauseIndex > 0 ? clauses[clauseIndex - 1].text : '';

    if (!EXPLICIT_OVERRIDE_SUFFIX.test(currentAfter)) {
        return false;
    }

    const matchesCarve = (matchAnchor, scopeRe, sliceAfterAnchor = false) => {
        const inlineMatch = matchAnchor(currentBefore);

        if (!inlineMatch && !matchAnchor(prevClause)) {
            return false;
        }

        const policyBefore = inlineMatch
            ? currentBefore.slice(sliceAfterAnchor ? inlineMatch.index + inlineMatch[0].length : inlineMatch.index)
            : currentBefore;

        return scopeRe.test(policyBefore) && !CURRENT_TURN_STOP_OR_DEFER.test(policyBefore);
    };

    const matchSavedPreference = clause =>
        clause && !NEGATED_PREFERENCE_SAVE.test(clause) ? SAVED_PREFERENCE_CONFIRMATION.exec(clause) : null;

    const matchCompletedStop = clause => {
        if (!clause || /\?\s*$/.test(clause) || NEGATED_OR_UNFINISHED_STOP.test(clause)) {
            return null;
        }

        const match = COMPLETED_HEADED_STOP.exec(clause);
        if (!match) {
            return null;
        }

        const lead = clause.slice(0, match.index).split(',').at(-1);
        return CONDITIONAL_OR_QUESTION_STOP.test(lead) ? null : match;
    };

    return matchesCarve(matchSavedPreference, STANDING_POLICY_SCOPE) ||
           matchesCarve(matchCompletedStop, HEADLESS_CONTINUATION_SCOPE, true);
}

/**
 * @summary Returns the first deference phrase found in text, using case-insensitive boundary match.
 * @param {String} text Assistant final-turn text.
 * @param {String[]} [phrases=DEFERENCE_PHRASES]
 * @param {Object} [options]
 * @param {Number} [options.fromIndex=0] Only a phrase that starts at or after this index of the stripped
 * text counts. The text before it stays visible to the carves, which read to the left of a phrase.
 * @returns {String|null}
 */
export function matchDeferencePhrase(text = '', phrases = DEFERENCE_PHRASES, {fromIndex = 0} = {}) {
    if (typeof text !== 'string' || !text) {
        return null;
    }

    const searchableText = stripMentions(text);

    return phrases.find(phrase => {
        const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'),
              matcher = new RegExp(`(^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`, 'ig');
        let match;

        while ((match = matcher.exec(searchableText)) !== null) {
            const
                startIndex = match.index + match[1].length,
                // `match[0]` carries the leading boundary character in `match[1]`; the phrase itself
                // ends that many characters later. Computed rather than using `phrase.length`, because
                // the matcher collapses whitespace runs and the matched text can be longer.
                endIndex   = startIndex + match[0].length - match[1].length;

            if (startIndex < fromIndex) {
                continue;
            }

            if (CLAUSE_TERMINAL_PHRASES.has(phrase) && !isClauseTerminal(searchableText, endIndex)) {
                continue;
            }

            if (!isReportedMentionContext(searchableText, startIndex) &&
                !isAttributiveCitationContext(phrase, searchableText, startIndex) &&
                !isNegatedOrContrastedContext(searchableText, startIndex) &&
                !isFirstPersonAttributionContext(phrase, searchableText, startIndex) &&
                !isStandingPolicyOverrideContext(phrase, searchableText, startIndex, endIndex)) {
                return true;
            }
        }

        return false;
    }) || null;
}

/**
 * Case 3 of the operator's 2026-08-25 ruling: the agent states its own pick. A registry phrase after it
 * hands back a decision the agent has already made, so in live dialogue the pick arms the phrase.
 * @type {RegExp}
 */
const STATED_PICK = /\b(?:i\s+would|i['’]d|i\s+will|i['’]ll|i\s+(?:recommend|suggest)|my\s+(?:pick|plan|recommendation|suggestion)\s+is|that['’]s\s+next|next\s+(?:is|up))\b/i;

/**
 * The half of {@link STATED_PICK} that prefers one option to another, so it answers whatever the box asks;
 * an "I'll" commits to some step of the agent's own.
 * @type {RegExp}
 */
const RECOMMENDED_PICK = /\b(?:i\s+would|i['’]d|i\s+(?:recommend|suggest)|my\s+(?:pick|recommendation|suggestion)\s+is)\b/i;

const STATED_PLAN = /\b(?:my\s+plan\s+is|that['’]s\s+next|next\s+(?:is|up))\b/i;

/**
 * Cases 1 and 2 of the same ruling stay the operator's: a deadlock between peers leaves no agent decision
 * to hand back, and human-only work is his to do or decide. That covers a merge, human eyes, money and
 * taste, and the steps the team's own rules reserve for his yes: the live plane, his machine or display,
 * accounts and credentials, a security disclosure, and the harness's session controls, which the app
 * leaves to the user. Present-tense `merge` only, so a merge already
 * done does not carve. A match silences the mirror for its paragraph or ask, so it errs toward silence;
 * the 2026-11-09 corpus of real wrap-up asks is the falsifier set that sized it.
 * @type {RegExp}
 */
const OPERATOR_OWNED = /\b(?:(?:could|did)\s+not\s+agree|(?:could|did)n['’]t\s+agree|tie[-\s]?breaker|deadlock(?:ed)?|merg(?:e|es|ing)|human\s+eyes|manual\s+(?:pass|test|check)|credentials?|passwords?|keychain|sign[-\s]?in|log[-\s]?in|accounts?|provision(?:s|ing)?|payments?|purchases?|budgets?|credits|pricing|aesthetics?|design\s+read|live\s+plane|install(?:s|ing)?|advisory|disclosure|(?:fresh|new|separate)\s+session|(?:the\s+)?operator['’]s\s+(?:read|machine|display|eyes)|his\s+(?:read|machine|display)|your\s+(?:next\s+)?(?:display|screen|machine|slot|walk|recording|read|schedule))\b/i;

/**
 * @summary Irreversible-deletion wording that no later review or merge gate can restore.
 * @type {RegExp}
 */
export const IRREVERSIBLE_DELETION = /\b(?:permanently\s+(?:delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|drop(?:s|ped|ping)?|eras(?:e|es|ed|ing)|wip(?:e|es|ed|ing))|delet(?:e|es|ed|ing)\b[^.!?\n]{0,80}\bfor\s+good|can(?:not|['’]t)\s+be\s+undone|irreversible\s+(?:deletion|removal|purge))\b/i;

/**
 * @summary Deletion-action wording verifying a wrap-up `ask` itself is about deleting before its
 * `recap` may confirm irreversibility.
 * @type {RegExp}
 */
const DELETION_ASK = /\b(?:delet(?:e|es|ed|ing|ion)?|remov(?:e|es|ed|ing|al)?|purg(?:e|es|ed|ing)?|drop(?:s|ped|ping)?|eras(?:e|es|ed|ing)?|wip(?:e|es|ed|ing)?)\b/i;

/**
 * The shapes of a question box that asks to go ahead with the agent's own next step: a first-person
 * permission question, or an imperative naming repository work the agent does itself. A bare "I'll"
 * arms only these; a recommendation arms any ask.
 * @type {RegExp}
 */
const AGENT_STEP_ASK = /^\s*(?:(?:should|shall)\s+i|(?:do\s+you\s+)?want\s+me\s+to|would\s+you\s+like\s+me\s+to|(?:fix|run|file|open|reopen|build|take|start|review|post|push|apply|draft|write|close|move|retire|delete)\b)/i;

/**
 * A question box whose answer only the human has: what he saw, or a step only he takes ("Will you
 * dispatch the publish workflow?"). An account, a merge and his display are {@link OPERATOR_OWNED}
 * already. Read on the ask alone.
 * @type {RegExp}
 */
const HUMAN_ANSWER_ASK = /^\s*(?:did|have|will|can|could)\s+you\b|^\s*would\s+you\b(?!\s+(?:like|prefer|rather|want|mind)\b)|\byou\s+(?:see|saw|seen|notice[ds]?|hear[ds]?|heard)\b|\bshow(?:s|ed|n)?\s+you\b/i;

// A color choice is a matter of taste. Merely naming a color in a coding task is common.
const COLOR_CHOICE      = /\b(?:choose|pick)\s+(?:an?\s+|the\s+)?(?:exact\s+)?colou?r(?=\s*(?:[?.!,]|$)|\s+(?:for|of)\b)/i;
const PERMISSION_TO_ACT = /^\s*(?:(?:do\s+you\s+)?want|would\s+you\s+like)\s+me\s+to\s+\w/i;

/**
 * @summary Recognizes a numbered execution plan, including a labeled sequence of deliverables.
 * @param {String} paragraph
 * @returns {Boolean}
 * @private
 */
function hasOrderedPlan(paragraph) {
    const steps = /^[ \t]*1[.)][ \t]+([^\r\n]+)\r?\n[ \t]*2[.)][ \t]+\S/m.exec(paragraph);
    if (!steps) return false;

    const heading = paragraph.slice(0, steps.index).trim();
    return heading ? /\b(?:plan|sequence|steps)\s*:$/i.test(heading) : AGENT_STEP_ASK.test(steps[1]);
}

/**
 * @summary Applies the operator-dialogue carve before phrase matching.
 *
 * On an autonomous turn every registry phrase counts. In live dialogue a stated pick arms a later
 * phrase in its paragraph. A closing paragraph can also hand back an earlier recommendation or plan,
 * or directly ask permission to take the agent's next step. Human decisions and peer deadlocks stay
 * with the operator.
 * @param {String} text Assistant final-turn text.
 * @param {Object} [options]
 * @param {Boolean} [options.operatorInLoop=false]
 * @returns {String|null}
 */
export function detectDeferencePhrase(text = '', {
    operatorInLoop = false
} = {}) {
    if (!operatorInLoop) return matchDeferencePhrase(text);
    if (typeof text !== 'string') return null;

    // Strip before splitting so a quoted plan or a fence spanning blank lines cannot arm the close.
    const paragraphs = stripMentions(text).trim().split(/\n\s*\n/);
    let   priorPick  = false, previousOperatorOwned = false;

    for (const [index, paragraph] of paragraphs.entries()) {
        if (OPERATOR_OWNED.test(paragraph) || IRREVERSIBLE_DELETION.test(paragraph) || HUMAN_ANSWER_ASK.test(paragraph) || COLOR_CHOICE.test(paragraph)) {
            priorPick = false;
            previousOperatorOwned = true;
            continue;
        }

        const pick            = STATED_PICK.exec(paragraph),
              closingHandback = index === paragraphs.length - 1 && (priorPick ||
                  (!previousOperatorOwned && PERMISSION_TO_ACT.test(paragraph) && paragraph.endsWith('?')));

        if (pick || closingHandback) {
            // Keep the whole paragraph visible to the mention, attribution and preference carves.
            const fromIndex = closingHandback ? 0 : pick.index + pick[0].length,
                  phrase    = matchDeferencePhrase(paragraph, DEFERENCE_PHRASES, {fromIndex});
            if (phrase) return phrase;
        }

        priorPick ||= RECOMMENDED_PICK.test(paragraph) || STATED_PLAN.test(paragraph) || hasOrderedPlan(paragraph);
        previousOperatorOwned = false;
    }

    return null;
}

/**
 * @summary Whether a wrap-up question asks for an irreversible deletion: `ask` itself carries
 * {@link IRREVERSIBLE_DELETION}, or `ask` names a deletion and `recap` confirms irreversibility.
 * A recap mentioning a deletion can only confirm an irreversible-deletion ask, never grant the carve
 * to an unrelated question.
 * @param {Object|null} [wrapUpAsk=null]
 * @param {String} [wrapUpAsk.ask='']
 * @param {String} [wrapUpAsk.recap='']
 * @returns {Boolean}
 */
export function asksIrreversibleDeletion(wrapUpAsk = null) {
    const ask = wrapUpAsk?.ask;

    if (typeof ask !== 'string' || !ask.trim()) return false;

    const recap = typeof wrapUpAsk?.recap === 'string' ? wrapUpAsk.recap : '';
    return IRREVERSIBLE_DELETION.test(ask) || (DELETION_ASK.test(ask) && IRREVERSIBLE_DELETION.test(recap));
}

/**
 * @summary Whether a wrap-up box may pass unattended: not blocked and asking for an irreversible deletion.
 * @param {Object|null} [wrapUpAsk=null]
 * @returns {Boolean}
 */
export function isUnattendedIrreversibleAsk(wrapUpAsk = null) {
    if (!wrapUpAsk || wrapUpAsk.blocked === true) return false;

    return asksIrreversibleDeletion(wrapUpAsk);
}

/**
 * @summary Reads a harness question box as a deference hedge (the Claude desktop wrap-up `ask`).
 *
 * Case 3: the box's first button is the agent's pick, so once the turn's text or the ask recommends an
 * option, the box hands back a decision already made, whatever verb opens it. A bare "I'll" arms only a
 * box that asks to go ahead with the agent's own step. Both contexts read it the same way. A box whose
 * answer only the human has stays his: it names operator-owned work, asks for an irreversible deletion,
 * asks what he saw or a step only he takes, or starts with a `merge` app action.
 * @param {Object|null} wrapUpAsk
 * @param {String} wrapUpAsk.ask The question shown to the user.
 * @param {Object[]|null} [wrapUpAsk.actions] Its buttons, the agent's pick first.
 * @param {String} [wrapUpAsk.recap] Optional wrap-up recap paired with the question.
 * @param {String} [text=''] The turn's final text, where the pick is stated.
 * @returns {String|null} The ask when it hands back the agent's pick.
 */
export function matchWrapUpAskDeference(wrapUpAsk = null, text = '') {
    const ask = wrapUpAsk?.ask;

    if (typeof ask !== 'string' || !ask.trim() || OPERATOR_OWNED.test(ask) ||
        asksIrreversibleDeletion(wrapUpAsk) || HUMAN_ANSWER_ASK.test(ask)) return null;
    if (wrapUpAsk.actions?.[0]?.action === 'merge') return null;

    const statedIn = typeof text === 'string' ? stripMentions(text) : '',
          stated   = pick => (pick.test(statedIn) && !OPERATOR_OWNED.test(statedIn)) || pick.test(stripMentions(ask));

    return stated(RECOMMENDED_PICK) || (AGENT_STEP_ASK.test(ask) && stated(STATED_PICK)) ? ask : null;
}

/**
 * @summary Builds the Stop-hook directive for a deference-register block.
 * @param {String|null} phrase Matched deference phrase, if known.
 * @param {Object} [options]
 * @param {String|null} [options.ask=null] The wrap-up ask that fired, if one did.
 * @param {Boolean} [options.unattended=false] It fired because the operator did not prompt the turn.
 * @param {String|null} [options.awaySince=null] It fired because the operator's recorded Nightshift has been on
 * since this ISO time.
 * @returns {String}
 */
export function buildDeferenceReminder(phrase = null, {ask = null, unattended = false, awaySince = null} = {}) {
    if (ask) {
        const lead = awaySince ? buildAwayAskReminder(awaySince) : unattended ? UNATTENDED_ASK_REMINDER : DEFERENCE_REMINDER;

        return `${lead} ${WRAP_UP_ASK_TEST}\n\n(Stop-hook trigger: the wrap-up ask "${ask}" at turn-terminal)`;
    }

    return phrase ? `${DEFERENCE_REMINDER}\n\n(Stop-hook trigger: deference phrase "${phrase}" at turn-terminal)` : DEFERENCE_REMINDER;
}
