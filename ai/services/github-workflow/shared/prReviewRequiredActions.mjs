import {unfencedLines} from 'neo-agent-skills/pr-review-policy';

/**
 * Pre-Flight (structural fast-path): this pure, no-I/O helper matches sibling review and
 * declaration readers in `ai/services/github-workflow/shared/` (`prReviewArchitectureDebt.mjs`,
 * `pullRequestDeclarations.mjs`, `mergeHoldTokens.mjs`) and keeps standalone diagnostics free
 * of Neo runtime bootstrap dependencies.
 *
 * @module ai/services/github-workflow/shared/prReviewRequiredActions
 * @summary Matches Required Actions headings and extracts verbatim action checklists from PR review bodies.
 */

const
    HEADING_LINE          = /^[ \t]{0,3}#{1,6}[ \t]/,
    FINDINGS_LABEL        = /^\*\*Findings:\*\*/i,
    FINDINGS_SECTION_END  = /^[ \t]{0,3}#{1,6}[ \t]|^(?:[-*][ \t]+)?\*\*[^*\n]+:\*\*/,
    CHECKLIST_ITEM_PREFIX = /^[ \t]*[-*][ \t]+\[[ x]\][ \t]*/i;

/**
 * @summary Matches an ATX Markdown Required Actions heading while rejecting unrelated headings that mention the phrase.
 *
 * Accepts optional leading non-alphanumeric markers (such as emoji or emphasis), singular or plural
 * `Required Action(s)`, optional emphasis/colon punctuation, an optional parenthetical qualifier, and
 * optional closing ATX hashes. Rejects any word before `Required Action(s)` or non-parenthetical word after it.
 * @type {RegExp}
 */
export const REQUIRED_ACTIONS_HEADING =
    /^[ \t]{0,3}#{1,6}[ \t]+[^\p{L}\p{N}\r\n]*Required[ \t]+Actions?[:*_`]*(?:[ \t]*\([^()\r\n]+\))?[:*_`]*(?:[ \t]+#+)?[ \t]*$/iu;

/**
 * @summary Extracts a review's Required Actions as ordered verbatim checklist strings outside fenced code blocks.
 *
 * Prefers the first unfenced heading matching `REQUIRED_ACTIONS_HEADING` and collects `- [ ]`, `- [x]`,
 * `* [ ]`, and `* [x]` items up to the next Markdown heading. Falls back to a micro-review `**Findings:**`
 * section only when no `REQUIRED_ACTIONS_HEADING` appears in the unfenced body, ending at the next heading
 * or column-zero bold label.
 * @param {String} body Review body Markdown.
 * @returns {String[]} Trimmed action texts with checkbox prefixes removed, in declared order.
 */
export function extractRequiredActions(body) {
    const lines      = unfencedLines(body || ''),
          headingIdx = lines.findIndex(line => REQUIRED_ACTIONS_HEADING.test(line)),
          startIdx   = headingIdx !== -1 ? headingIdx : lines.findIndex(line => FINDINGS_LABEL.test(line));

    if (startIdx === -1) return [];

    const stopPattern = headingIdx !== -1 ? HEADING_LINE : FINDINGS_SECTION_END,
          actions     = [];

    for (const line of lines.slice(startIdx + 1)) {
        if (stopPattern.test(line)) break;

        if (CHECKLIST_ITEM_PREFIX.test(line)) {
            const text = line.replace(CHECKLIST_ITEM_PREFIX, '').trim();
            if (text) actions.push(text);
        }
    }

    return actions
}
