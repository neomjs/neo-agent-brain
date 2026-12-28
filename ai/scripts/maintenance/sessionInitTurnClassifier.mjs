import {extractMemoryFacets} from '../../services/memory-core/helpers/memoryFacets.mjs';

/**
 * @module ai/scripts/maintenance/sessionInitTurnClassifier
 * @summary Conservative pure classifier for historical `AGENTS_STARTUP.md` / Gemini CLI session-initialization
 * turns, used exclusively by the one-shot `markSessionInitMemories.mjs` maintenance script.
 *
 * Evaluates full turn content (`prompt`, `thought`/`decisionContext`, `response`, and structured facets) and
 * fails closed whenever substantive engineering work, decisions, reviews, code edits, or proposals appear —
 * even when the prompt opens with `AGENTS_STARTUP.md` or `"Session Initialization"`.
 */

const PROMPT_ENVELOPE_RULES = [
    {
        rule: 'agentstartup-slash',
        test: prompt => /^@?\[?\/agentstartup\]?\.?$/i.test(prompt)
    },
    {
        rule: 'setup-complete-prompt',
        test: prompt => /^my setup is complete\.\s*i will provide my first command in the next turn\.?$/i.test(prompt)
    },
    {
        rule: 'short-init-label',
        test: prompt => /^(?:\((?:session|system)\s+initialization\)|(?:(?:\((?:implicit|system)\)|\[system\]|system:)\s*)?(?:session\s+start\s*\/\s*)?(?:session|system)?\s*initialization(?:\s*\(retry\)|\s+(?:request|requested\s+by\s+system\s+context|and\s+startup\s+instructions))?|initialize\s+(?:the\s+|agent\s+)?session(?:\.\s*read\s+codebase\s+overview,\s*core\s+files,\s*and\s+load\s+memory\s+context|\s+(?:context|and\s+(?:read\s+(?:startup\s+guide|(?:the\s+)?(?:required\s+)?(?:core\s+)?(?:documentation|context\s+files))|setup\s+context|load\s+core\s+context|context)|(?:based\s+on|according\s+to)\s+@?`?AGENTS_STARTUP\.md`?(?:\s+instructions)?))?|session\s+initialization:\s*read\s+core\s+documentation\s+and\s+source\s+files\s*\([^)]+\)(?:\s+and\s+checked\s+memory\s+core\s+health)?)\.?$/i.test(prompt)
    },
    {
        rule: 'agents-startup-command',
        test: prompt => {
            const stripped = prompt
                .replace(/^(?:\(session initialization\)|session initialization[:.]?)\s*/i, '')
                .replace(/^please\s+initialize\s+the\s+session\s+by\s+reading\s+the\s+required\s+files\s+from\s+AGENTS_STARTUP\.md\s+and\s+checking\s+the\s+memory\s+core\s+health\.?$/i, '__MATCH__');
            if (stripped === '__MATCH__') return true;
            if (/^\[system\s+startup\]\s+read\s+and\s+follow\b[\s\S]{0,200}\bto\s+initialize\s+the\s+session\.?$/i.test(stripped)) {
                return true;
            }
            return /^(?:hi\s+(?:gemini|claude|agent|there)[,!]?\s+)?(?:please\s+)?(?:read\s+and\s+)?follow\s+(?:all\s+)?(?:the\s+)?instructions\s+(?:inside|in)\s+@?(?:\[[^\]]*AGENTS(?:_STARTUP)?\.md\]|`?[^\s`]*AGENTS(?:_STARTUP)?\.md`?)(?:\s+first)?[.!]?$/i.test(stripped);
        }
    },
    {
        rule: 'gemini-cli-or-session-context-preamble',
        test: prompt => {
            if (!/^(?:<session_context>|this is the gemini cli\.\s*we are setting up the context for our chat\.)/i.test(prompt)) {
                return false;
            }
            // Reject if any real user task follows the setup/AGENTS_STARTUP envelope.
            const afterStartup = prompt.replace(/^[\s\S]*?(?:my setup is complete\.\s*i will provide my first command in the next turn\.?|read\s+and\s+follow\s+all\s+instructions\s+inside\s*@?(?:\[[^\]]*AGENTS_STARTUP\.md\]|`?[^\s`]*AGENTS_STARTUP\.md`?)|here is the folder structure of the current working directories:[\s\S]*$)/i, '');
            const tail = afterStartup
                .replace(/---+\s*content from referenced files\s*---+[\s\S]*$/i, '')
                .replace(/<\/session_context>/gi, '')
                .replace(/\bhi\s+gemini!?\b/gi, '')
                .replace(/\.{3,}/g, '')
                .trim();

            // When the regex stripped nothing, allow pure Gemini CLI context/directory-tree dumps only.
            if (afterStartup === prompt) {
                return /^this is the gemini cli\.\s*we are setting up the context for our chat\.?$/i.test(prompt)
                    || (/^this is the gemini cli\.\s*we are setting up the context for our chat\./i.test(prompt)
                        && /(?:folder structure|temporary directory|my setup is complete|reminder:\s*do not return an empty response)/i.test(prompt)
                        && !/\b(?:fix|implement|create|refactor|review|pr\s*#?\d+|issue\s*#?\d+|ticket\s*#?\d+|bug|error)\b/i.test(prompt.slice(-240)));
            }

            return tail.length === 0;
        }
    }
];

const RESPONSE_INIT_ACK_RE = /^(?:i am (?:ready|fully initialized)\b|session initialized\b|the session is successfully initialized\b|session initialization(?:\s+is)?\s+complete\b|initialization(?:\s+sequence|\s+process|\s+phase)?\s+complete\b|i have (?:successfully\s+)?(?:completed|initialized|performed|followed|read|reviewed)\b)/i;

const RESPONSE_INIT_TOPIC_RE = /\b(?:session\s+initializ\w*|initialized\s+(?:the\s+|my\s+)?(?:session|context)|initialization\s+(?:complete|process|sequence|steps|protocols|summary)|i am ready|ready\s+(?:to\s+(?:assist|begin|work|receive|accept)|for\s+(?:your\s+)?(?:instructions|commands))|codebase\s+(?:overview|context|grounding)|agents_startup\.md|core\s+(?:documentation|concepts|architecture|framework|files))\b/i;

const THOUGHT_INIT_SIGNAL_RE = /\b(?:agents_startup\.md|(?:followed|following|executed|executing|read|reading)\s+(?:the\s+)?(?:instructions\s+(?:inside|in)\s+)?@?agents\.md|session\s+initializ\w*|initializ(?:ed|ing|ation)\s+(?:the\s+|my\s+)?(?:session|steps|sequence|protocol|process|phase|context|guide|turn|files)|complet(?:ed|ing)\s+the\s+initialization|initial\s+session\s+setup|standard\s+startup\s+protocol|mandatory\s+(?:initialization|startup|documentation|files)|codebase\s+overview|codebaseoverview(?:\.md)?|describingtheui(?:\.md)?|coding_guidelines(?:\.md)?|read\s+(?:all\s+)?(?:the\s+)?(?:required|key|requested|mandatory|core|critical)\s+(?:setup\s+|initialization\s+)?(?:files|documentation)|load\s+the\s+summaries\s+of\s+the\s+last\s+\d+\s+sessions\s+to\s+establish\s+context)\b/i;

// Substantive work disqualifiers: fail closed if thought or response records real engineering changes,
// reviews, proposals, tickets/PRs authored, or non-init architectural decisions / recovery outcomes.
const SUBSTANTIVE_WORK_RE = new RegExp([
    '\\b(?:created|filed|opened|closed|merged|commented\\s+on|reviewed|approved|rejected)\\s+(?:pr|pull\\s+request|issue|ticket|epic|discussion)\\b',
    '\\b(?:modified|edited|updated|patched|refactored|implemented|committed|pushed|force\\s+pushed|reverted|deleted)\\s+(?:`?[\\w./-]+\\.(?:mjs|js|ts|md|json|yaml|yml|scss|css)`?|the\\s+(?:file|code|branch|pr|test|script|handler|service))\\b',
    '\\b(?:sunset\\s+handoff\\s+digested|here\'s\\s+the\\s+state\\s+and\\s+the\\s+proposal|worktree\\s+bootstrap\\s+ran|memory\\s+import\\s+verified|retain(?:ed|ing)?\\s+(?:a\\s+|the\\s+)?prior\\s+index|recovery\\s+outcome|decision\\s+to\\s+retain|addressed\\s+[\\w]+(?:\'s)?\\s+(?:feedback|review|comments)|proposed\\s+fix|root\\s+cause\\s+is)\\b',
    '\\b(?:git\\s+(?:commit|push|checkout|rebase|merge|add)|replace_file_content|write_file|manage_pr_review|create_issue)\\b'
].join('|'), 'i');

/**
 * @summary Classifies whether a stored memory turn is a pure historical session-initialization turn.
 *
 * Checks full turn fields (`prompt`, `thought`/`decisionContext`, `response`, and structured facets)
 * rather than truncated excerpts. Any non-empty structured facet or substantive engineering signal
 * fails closed (`isSessionInit: false`).
 *
 * @param {Object} turn Stored metadata or read-projected turn record.
 * @returns {{isSessionInit: Boolean, rule: (String|null), reason: String}}
 */
export function classifySessionInitTurn(turn) {
    if (!turn || typeof turn !== 'object') {
        return {isSessionInit: false, rule: null, reason: 'empty-turn'};
    }

    const facets = extractMemoryFacets(turn);
    if (facets.decisions.length > 0 || facets.failures.length > 0 || facets.artifacts.length > 0) {
        return {isSessionInit: false, rule: null, reason: 'has-structured-facets'};
    }

    const prompt  = typeof turn.prompt === 'string' ? turn.prompt.trim() : '';
    const thought = typeof (turn.thought ?? turn.decisionContext) === 'string'
        ? (turn.thought ?? turn.decisionContext).trim()
        : '';
    const response = typeof turn.response === 'string' ? turn.response.trim() : '';

    if (!prompt || !response) {
        return {isSessionInit: false, rule: null, reason: 'missing-prompt-or-response'};
    }

    const matchedPromptRule = PROMPT_ENVELOPE_RULES.find(entry => entry.test(prompt));
    if (!matchedPromptRule) {
        return {isSessionInit: false, rule: null, reason: 'prompt-not-init-envelope'};
    }

    if (!RESPONSE_INIT_ACK_RE.test(response) || !RESPONSE_INIT_TOPIC_RE.test(response)) {
        return {isSessionInit: false, rule: null, reason: 'response-not-init-ack'};
    }

    if (thought.length > 0 && !THOUGHT_INIT_SIGNAL_RE.test(thought)) {
        return {isSessionInit: false, rule: null, reason: 'thought-not-init-protocol'};
    }

    if (SUBSTANTIVE_WORK_RE.test(thought) || SUBSTANTIVE_WORK_RE.test(response)) {
        return {isSessionInit: false, rule: null, reason: 'substantive-work-signal'};
    }

    return {
        isSessionInit: true,
        rule         : matchedPromptRule.rule,
        reason       : 'matched-pure-session-init'
    };
}

/**
 * @summary Boolean predicate wrapper around {@link classifySessionInitTurn}.
 * @param {Object} turn Stored metadata or read-projected turn record.
 * @returns {Boolean}
 */
export function isSessionInitTurn(turn) {
    return classifySessionInitTurn(turn).isSessionInit;
}
