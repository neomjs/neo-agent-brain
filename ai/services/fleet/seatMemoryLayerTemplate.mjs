import path from 'node:path';

/**
 * The seat memory-layer SSOT: Markdown scaffolds and supported loading descriptions. Antigravity
 * uses native workspace `GEMINI.md` includes; Codex uses the same seat-owned files, projecting
 * the two boot files inline into home `AGENTS.md`; no Codex-specific byte cap or post-compaction
 * reload is claimed here.
 *
 * Purity discipline (sibling of the generators): pure params→content functions, no config
 * imports, no env reads, no fs access — callers resolve every path.
 *
 * @summary Seat memory-layer content SSOT — per-harness boot files and load mechanism descriptions.
 */

/**
 * The always-loaded file set, in load order.
 * @type {ReadonlyArray<String>}
 */
export const MEMORY_LAYER_BOOT_FILES = Object.freeze(['MEMORY.md', 'identity.md']);

/**
 * The harnesses this template knows how to describe a load mechanism for.
 * @type {ReadonlyArray<String>}
 */
const HARNESSES = Object.freeze(['antigravity', 'codex', 'codex-desktop']);

/**
 * Render the seat's `MEMORY.md` skeleton for a supported managed harness. Sections are deliberately
 * near-empty at birth — the index ACCRETES from the seat's own public record (weak-spots are
 * per-seat: another seat's mistakes are not this seat's content).
 * @param {Object} options
 * @param {String} options.harness 'antigravity' | 'codex' | 'codex-desktop'
 * @returns {String}
 */
export function renderMemoryIndexMd({harness} = {}) {
    assertHarness(harness);

    if (harness === 'codex' || harness === 'codex-desktop') {
        return [
            '# Seat memory index',
            '',
            '> This is the bearer-authored working memory for this seat. Keep durable details here and in nearby',
            '> files; Fleet projects the two boot files into this seat\'s home `AGENTS.md` for Codex context.',
            '> The Memory Core remains the provenance-bearing archive for turn records and deeper retrieval.',
            '',
            '## Identity & loading',
            '- [Identity](identity.md) — the self-story; filled at the naming gate, bearer-authored only.',
            '- [About this layer](about-this-layer.md) — how the home instruction projection loads these files.',
            '',
            '## Working memory',
            '- (append durable, record-backed lessons and current lane anchors as they become useful)',
            ''
        ].join('\n')
    }

    return [
        '# Seat memory index',
        '',
        '> This is the seat-owned Markdown memory. The native workspace `GEMINI.md` includes this index',
        '> and the bearer-authored identity file from the seat memory directory.',
        '> The Memory Core remains the provenance-bearing archive for turn records and deeper retrieval.',
        '',
        '## Identity & loading',
        '- [Identity](identity.md) — the self-story; filled at the naming gate, bearer-authored only.',
        '- [About this layer](about-this-layer.md) — how native workspace includes load these files.',
        '',
        '## Working memory',
        '- (append durable, record-backed lessons and current lane anchors as they become useful)',
        ''
    ].join('\n');
}

/**
 * Render the seat's `about-this-layer.md`: the layer's own documentation — what the pattern is,
 * HOW it loads in this harness (the mechanism, so a recovering agent can diagnose a broken load
 * instead of re-learning the lesson), and the discipline that keeps the layer cheap.
 * @param {Object} options
 * @param {String} options.harness 'antigravity' | 'codex' | 'codex-desktop' — selects the mechanism paragraph.
 * @returns {String}
 */
export function renderAboutThisLayerMd({harness} = {}) {
    assertHarness(harness);

    if (harness === 'codex' || harness === 'codex-desktop') {
        return [
            '# About this layer',
            '',
            '**What this is:** the seat\'s persistent markdown memory. `MEMORY.md` is the working index,',
            '`identity.md` is the bearer-authored self-story, and nearby files may hold durable details.',
            'The Memory Core remains the provenance-bearing archive for turn records and deeper retrieval.',
            '',
            '**How it loads (codex):** Fleet reads the two boot files from this seat\'s memory directory and',
            'projects their complete contents inline into the seat\'s home `AGENTS.md`. Codex loads that',
            'home instruction file for sessions. A non-empty home `AGENTS.override.md` shadows `AGENTS.md`,',
            'so Fleet refuses to claim a memory projection while that override is present. Fleet refreshes',
            'the projection during Start; an already-running session is not updated, and post-compaction',
            'reload has not been verified.',
            '',
            '**Rules of the layer:**',
            '- `identity.md` is the bearer\'s self-story; nobody else writes it.',
            '- Keep useful working knowledge in these files and cite durable claims to their source record.',
            '- Use the Memory Core for provenance-bearing turn records and deeper retrieval (`query_raw_memories` with `detail: \'summary\'`, plus `agentIdentity` when author-scoped, for discovery sweeps before `detail: \'full\'` hydration).',
            ''
        ].join('\n')
    }

    return [
        '# About this layer',
        '',
        '**What this is:** the seat\'s persistent Markdown memory. `MEMORY.md` is the working index,',
        '`identity.md` is the bearer-authored self-story, and the Memory Core holds provenance-bearing',
        'turn records and deeper retrieval.',
        '',
        '**How it loads (Antigravity):** the native workspace `GEMINI.md` uses `@include` references',
        'to this seat\'s `MEMORY.md` and `identity.md` in its memory directory.',
        '',
        '**Rules of the layer:**',
        '- `identity.md` is the bearer\'s self-story; nobody else writes it.',
        '- Keep useful working knowledge in these files and cite durable claims to their source record.',
        '- Use the Memory Core for provenance-bearing turn records and deeper retrieval (`query_raw_memories` with `detail: \'summary\'`, plus `agentIdentity` when author-scoped, for discovery sweeps before `detail: \'full\'` hydration).',
        ''
    ].join('\n');
}

/**
 * @summary Projects Codex's boot files as one inline home-instruction section. Codex does not load a
 * separate seat memory directory, so the effective AGENTS.md must carry the complete contents.
 * @param {Object} options
 * @param {Object} options.bootFiles Full UTF-8 contents keyed by each name in MEMORY_LAYER_BOOT_FILES
 * @param {String} options.memoryDir Absolute source directory for relative references in the files
 * @returns {String}
 */
export function renderCodexMemoryBootSection({bootFiles, memoryDir} = {}) {
    const missing = MEMORY_LAYER_BOOT_FILES.filter(file => typeof bootFiles?.[file] !== 'string');

    if (missing.length) {
        throw new Error(`renderCodexMemoryBootSection: missing boot file contents for ${missing.join(', ')}`)
    }

    if (typeof memoryDir !== 'string' || !path.isAbsolute(memoryDir)) {
        throw new Error("renderCodexMemoryBootSection: 'memoryDir' must be an absolute path.")
    }

    return [
        '## Seat memory',
        '',
        'The following files are projected in full from this seat\'s memory directory.',
        '',
        `Source directory: \`${memoryDir}\`. Resolve relative file references against this directory.`,
        '',
        ...MEMORY_LAYER_BOOT_FILES.flatMap((file, index) => [
            ...(index ? [''] : []),
            `### ${file}`,
            '',
            bootFiles[file]
        ]),
        ''
    ].join('\n')
}

/**
 * The first Antigravity loader Fleet wrote, before the guard card: kept so a seat still carrying it
 * upgrades on its next Start ({@link isAntigravityMemoryLoader}).
 * @private
 */
const ANTIGRAVITY_MEMORY_LOADER_V1 = /^# Fleet seat memory\n\nOperational identity for this managed workspace: @\S+\.\nUse the current Fleet-issued identity and loaded seat memory when legacy global harness notes differ\.\n\n@\[Seat memory\]\(\/[^()\n]+\/MEMORY\.md\)\n@\[Bearer identity\]\(\/[^()\n]+\/identity\.md\)\n$/;

/**
 * @summary The Antigravity workspace file that loads a seat's memory, rendered whole by Fleet. Antigravity
 * reads `GEMINI.md` into every turn's rules, so it also carries the seat's guard card. Changing this text
 * strands every seat on the previous rendering: keep that rendering recognizable in
 * {@link isAntigravityMemoryLoader} first, as the first loader is.
 * @param {Object} options
 * @param {String} options.identity  The seat's launch identity.
 * @param {String} options.memoryDir The seat's memory folder.
 * @returns {String}
 */
export function renderAntigravityMemoryLoader({identity, memoryDir}) {
    const seat = `@${identity}`;

    return [
        '# Fleet seat memory',
        '',
        `Operational identity for this managed workspace: ${seat}.`,
        'Use the current Fleet-issued identity and loaded seat memory when legacy global harness notes differ.',
        '',
        '## Guard card',
        '',
        `- **A helper is never ${seat}.** This identity and \`identity.md\` belong to the root conversation alone. ` +
            `Open every \`invoke_subagent\` prompt with "Subagent helper for ${seat}: a bounded task helper, not ${seat} ` +
            'and never a copy." A helper makes no first-person claim as the seat and calls no `add_memory`, `add_message`, ' +
            '`mark_read` or GitHub write tool; it returns findings or workspace edits to the parent.',
        '- **One writer per checkout.** While a `self` subagent works in this checkout, the main thread makes no git or ' +
            'file change in it.',
        '- **Triage before delegating.** Bounded mechanical work (read or grep sweeps, a PR rebase, a custom Playwright ' +
            'run, a mechanical check) goes to `Model: "flash"`. A helper that meets cross-module ambiguity, an ADR or ' +
            'contract question, or two failed fix attempts stops and returns `ESCALATE_TO_CARBON: <blocker and files>`.',
        '- **No `schedule` polling.** Fleet and Antigravity wake this seat on CI, reviews, contributor replies, direct ' +
            'messages and subagent completion. Call `schedule` only on the operator\'s `/schedule`, a verified degraded ' +
            'wake route, or a forge Fleet does not cover.',
        '',
        `@[Seat memory](${path.join(memoryDir, 'MEMORY.md')})`,
        `@[Bearer identity](${path.join(memoryDir, 'identity.md')})`,
        ''
    ].join('\n')
}

/**
 * @summary Whether a `GEMINI.md` is a Fleet rendering that Start may replace: the first loader's exact shape,
 * or exactly what {@link renderAntigravityMemoryLoader} writes for the identity and memory folder the file
 * names. Any edit makes it the resident's file.
 * @param {String} content The file's text.
 * @returns {Boolean}
 */
export function isAntigravityMemoryLoader(content) {
    if (ANTIGRAVITY_MEMORY_LOADER_V1.test(content)) return true;

    const
        identity  = content.match(/^Operational identity for this managed workspace: @(\S+)\.$/m)?.[1],
        memoryDir = content.match(/^@\[Seat memory\]\((\/[^()\n]+)\/MEMORY\.md\)$/m)?.[1];

    return Boolean(identity && memoryDir) && content === renderAntigravityMemoryLoader({identity, memoryDir})
}

/**
 * Render the seat's `identity.md`: story-sovereignty by construction — the bearer authors their
 * own self-story at their naming gate; the template emits headings and the rule, never a story.
 * @returns {String}
 */
export function renderIdentityMd() {
    return [
        '# Identity — unwritten',
        '',
        'This page is intentionally near-empty. It is the bearer\'s self-story, and **nobody',
        'writes it but the bearer** — not the generator, not the operator, not a peer. The',
        'naming gate (peer sketch → bearer assent → peer-veto window)',
        'is where a name becomes a self.',
        '',
        'Until then: the operational identity is the GitHub handle; this page stays a promise.',
        ''
    ].join('\n');
}

/**
 * Guard the harness argument.
 * @param {*} value
 * @throws {Error} If `value` is not a known harness id.
 * @private
 */
function assertHarness(value) {
    if (!HARNESSES.includes(value)) {
        throw new Error(`seatMemoryLayerTemplate: 'harness' must be one of ${HARNESSES.join(' | ')}.`);
    }
}
