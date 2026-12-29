import {markdownContentLines} from 'neo-agent-skills/pr-body';

/**
 * @module ai/services/github-workflow/shared/pullRequestDeclarations
 * @summary Reads local closing declarations before a PR description and its conversation are joined.
 */

/**
 * @summary Collect distinct issue numbers from authored closing lines, retaining historical suffixes.
 * @param {String} body PR description without comments or reviews.
 * @returns {Number[]}
 */
export function declaredIssueNumbers(body) {
    const content = markdownContentLines(body).join('\n').replace(/<!--[\s\S]*?(?:-->|$)/g, ''),
          matches = content.matchAll(/^ {0,3}(?:Resolves|Closes|Fixes)[ \t]+#([1-9]\d*)(?=$|[\s.,;:!?])/gim);

    return [...new Set(Array.from(matches, match => Number(match[1])).filter(Number.isSafeInteger))]
}

/**
 * @summary Old mirrors lack an authoritative list. Read only the prefix before a possible child section.
 * A heading in the author's own text can shorten this fallback, so it never authorizes removal.
 * @param {String} body Synced Markdown after frontmatter.
 * @returns {Number[]}
 */
export function legacyIssueNumbers(body) {
    return declaredIssueNumbers(body.split(/^## (?:Comments|Reviews)\s*$|^### `@[^\n]+` .*?\bon \d{4}-/m, 1)[0])
}
