import {markdownContentLines} from 'neo-agent-skills/pr-body';

/**
 * @module ai/services/github-workflow/shared/pullRequestDeclarations
 * @summary Reads local closing declarations before a PR description and its conversation are joined.
 */

/**
 * @summary Collect distinct positive issue numbers from closing lines outside Markdown examples.
 * @param {String} body Description or legacy prefix.
 * @param {String|null} origin Lowercase owner/repository, or null without proven coordinates.
 * @param {Boolean} legacy Restrict old mirrors to the original bare-number syntax.
 * @returns {Number[]}
 * @private
 */
function closingLines(body, origin, legacy) {
    const content = markdownContentLines(body).join('\n').replace(/<!--[\s\S]*?(?:-->|$)/g, ''),
          pattern = /^ {0,3}(?:Resolves|Closes|Fixes)(:?)[ \t]+(?:([\w.-]+\/[\w.-]+))?#([1-9]\d*)(?=$|[\s.,;:!?])/gim,
          numbers = new Set();

    for (const [, colon, slug, digits] of content.matchAll(pattern)) {
        if ((legacy && colon) || (slug && slug.toLowerCase() !== origin)) continue;

        const number = Number(digits);
        if (Number.isSafeInteger(number)) numbers.add(number);
    }

    return [...numbers]
}

/**
 * @summary Read an authored description before conversation flattening. A qualified reference
 * must match the configured origin. Remove a document BOM before recognizing opening fences.
 * @param {String} body PR description without comments or reviews.
 * @param {Object} [options] Source repository coordinates.
 * @param {String} [options.owner] GitHub owner.
 * @param {String} [options.repo] GitHub repository name.
 * @returns {Number[]}
 */
export function declaredIssueNumbers(body, options) {
    const {owner, repo} = options ?? {},
          origin        = typeof owner === 'string' && typeof repo === 'string' ? `${owner}/${repo}`.toLowerCase() : null;

    return closingLines(body.replace(/^\uFEFF/, ''), origin, false)
}

/**
 * @summary Old mirrors lack an authoritative list. Read only the prefix before a possible child section.
 * A heading in the author's own text can shorten this fallback, so it never authorizes removal.
 * @param {String} body Synced Markdown after frontmatter.
 * @returns {Number[]}
 */
export function legacyIssueNumbers(body) {
    return closingLines(body.split(/^## (?:Comments|Reviews)\s*$|^### `@[^\n]+` .*?\bon \d{4}-/m, 1)[0], null, true)
}
