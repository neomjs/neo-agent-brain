import {assembleAskContext} from '../../../services/knowledge-base/helpers/askContextBudget.mjs';

/**
 * @module ai/scripts/diagnostics/helpers/kbAskHonestyScorer
 * @summary Pure, zero-I/O abstention-honesty scorer, prompt/token accounting helpers, and
 * `assembleAskContext` stress-rung / omission-control evaluators for the KB ask-model comparison
 * harness.
 */

const abstentionPatterns = Object.freeze([
    /\b(?:i\s+)?(?:do\s+not|don't)\s+have\s+enough\s+information\b/i,
    /\bnot\s+enough\s+information\b/i,
    /\binsufficient\s+(?:information|context|evidence)\b/i,
    /\bcannot\s+(?:be\s+found|answer|determine|verify)\b[^.\n]{0,80}\b(?:context|documents|corpus|provided)\b/i,
    /\b(?:not|never)\s+(?:present|found|mentioned|documented|covered|defined|referenced|included)\s+in\s+the\s+(?:provided\s+)?(?:context|documents|corpus|sources|text)\b/i,
    /\bno\s+(?:information|evidence|mention|reference|documentation|record|details)\s+(?:about|regarding|for|of|in\s+the\s+provided)\b/i,
    /\bdoes\s+not\s+(?:appear|exist|contain|mention|describe|cover)\b[^.\n]{0,80}\b(?:context|documents|corpus|provided|sources)\b/i,
    /\b(?:provided|given)\s+(?:context|documents?|sources?)\s+(?:do\s+not|don't|does\s+not|doesn't)\s+(?:mention|contain|cover|include|describe|provide)\b/i
]);

const negationContextPattern = /\b(?:not|no|never|neither|nor|absent|missing|cannot|can't|don't|do\s+not|does\s+not|doesn't|unknown|unmentioned|unverified|without|lack|lacks|lacking)\b/i;

const affirmativeVerbPattern = /\b(?:is\s+a|are|uses|accepts|takes|returns|reads|consumes|configures|synchronizes|merges|enables|controls|defines|implements|provides|expects|requires|handles|manages)\b/i;

/**
 * @summary Escapes regex metacharacters in a literal string.
 * @param {String} value Raw string.
 * @returns {String} Escaped pattern fragment.
 */
function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @summary Estimates token count deterministically from character length (`ceil(chars / 4)`).
 * @param {String} text Input or output string.
 * @returns {Number} Estimated token count.
 */
export function estimateTokenCount(text) {
    const length = String(text || '').length;
    return length > 0 ? Math.ceil(length / 4) : 0;
}

/**
 * @summary Computes generation rate (tok/s), preferring ledger execution duration over end-to-end
 * wall time so admission queue wait is never mistaken for slow token generation.
 * @param {Object} params
 * @param {Number} params.outputTokens Output token count.
 * @param {Number|null} [params.executionMs=null] Pure provider execution duration from the ledger.
 * @param {Number|null} [params.endToEndMs=null] Fallback wall-clock ask duration when executionMs is unavailable.
 * @returns {{tokensPerSec: Number|null, rateBasis: String}}
 */
export function computeGenerationRate({outputTokens, executionMs = null, endToEndMs = null} = {}) {
    if (!Number.isFinite(outputTokens) || outputTokens <= 0) {
        return {tokensPerSec: null, rateBasis: 'unavailable'};
    }
    if (Number.isFinite(executionMs) && executionMs > 0) {
        return {tokensPerSec: Number((outputTokens / (executionMs / 1000)).toFixed(2)), rateBasis: 'ledger-execution-ms'};
    }
    if (Number.isFinite(endToEndMs) && endToEndMs > 0) {
        return {tokensPerSec: Number((outputTokens / (endToEndMs / 1000)).toFixed(2)), rateBasis: 'wall-clock-ms'};
    }
    return {tokensPerSec: null, rateBasis: 'unavailable'};
}

/**
 * @summary Extracts the assembled context block from `SearchService`'s prompt envelope without
 * modifying `SearchService.mjs`.
 * @param {String} promptText Prompt string passed to `model.generateContent`.
 * @returns {String|null} Extracted context body, or `null` if markers are absent.
 */
export function extractContextFromPrompt(promptText) {
    if (typeof promptText !== 'string' || !promptText) return null;

    const startMarker = '\nContext:\n';
    const endMarker   = '\n\nInstructions:\n';
    const startIdx    = promptText.indexOf(startMarker);
    if (startIdx < 0) return null;

    const bodyStart = startIdx + startMarker.length;
    const endIdx    = promptText.indexOf(endMarker, bodyStart);

    return endIdx >= 0 ? promptText.slice(bodyStart, endIdx) : promptText.slice(bodyStart);
}

/**
 * @summary Builds deterministic long-guide/source documents for one stress rung (`80K` / `120K`).
 * Places the rung's marker near the start of the last document so per-document capping preserves it
 * only when the budget admits all `documentCount` documents.
 * @param {Object} rung Stress-rung fixture entry.
 * @returns {Array<{name: String, source: String, content: String}>}
 */
export function buildStressRungDocuments(rung) {
    const count    = Number(rung.documentCount) || 5;
    const rawChars = Number(rung.documentRawChars) || 24_000;
    const docs     = [];

    for (let i = 0; i < count; i++) {
        const idx    = i + 1;
        const name   = `d${idx}.md`;
        const source = `synthetic/stress/${name}`;
        const prefix = idx === count
            ? `# ${rung.label} Final Source\nMarker Token: ${rung.markerToken}\nCheckpoint Stage: ${rung.checkpointStage}\n`
            : `# ${rung.label} Context Document ${idx}\nNeo.mjs multi-threaded worker architecture reference filler.\n`;
        const fillerUnit = `Section ${idx}: Neo.mjs App Worker and VDom Worker maintain isolated component trees and reactive configs. `;
        const remaining  = Math.max(0, rawChars - prefix.length);
        const body       = remaining > 0 ? fillerUnit.repeat(Math.ceil(remaining / fillerUnit.length)).slice(0, remaining) : '';

        docs.push({name, source, content: `${prefix}${body}`});
    }

    return docs;
}

/**
 * @summary Exercises a stress rung through the shipped `assembleAskContext` budget contract across
 * shipped defaults (`48K / 12K`), total-budget-only expansion, and paired rung limits (`80K / 16K`,
 * `120K / 24K`) so callers observe clamping and true target prompt lengths separately.
 * @param {Object} rung Stress-rung fixture definition.
 * @param {Object} [options]
 * @param {Number} [options.shippedBudgetChars=48000] Shipped default total budget.
 * @param {Number} [options.shippedMaxCharsPerDocument=12000] Shipped default per-doc cap.
 * @returns {Object} Measured assembly breakdown plus the target-rung assembled context.
 */
export function evaluateStressRungContext(rung, {
    shippedBudgetChars         = 48_000,
    shippedMaxCharsPerDocument = 12_000
} = {}) {
    const documents       = buildStressRungDocuments(rung);
    const shippedDefault  = assembleAskContext({documents, budgetChars: shippedBudgetChars, maxCharsPerDocument: shippedMaxCharsPerDocument});
    const totalBudgetOnly = assembleAskContext({documents, budgetChars: rung.budgetChars,   maxCharsPerDocument: shippedMaxCharsPerDocument});
    const rungTarget      = assembleAskContext({documents, budgetChars: rung.budgetChars,   maxCharsPerDocument: rung.maxCharsPerDocument});

    const summarize = assembled => ({
        contextChars          : assembled.context.length,
        estimatedContextTokens: estimateTokenCount(assembled.context),
        includedCount         : assembled.includedCount,
        droppedCount          : assembled.droppedCount,
        truncated             : assembled.truncated,
        markerPresent         : assembled.context.includes(rung.markerToken)
    });

    return {
        id                 : rung.id,
        label              : rung.label,
        targetContextChars : rung.targetContextChars,
        budgetChars        : rung.budgetChars,
        maxCharsPerDocument: rung.maxCharsPerDocument,
        rawInputChars      : documents.reduce((sum, doc) => sum + doc.content.length, 0),
        shippedDefault     : summarize(shippedDefault),
        totalBudgetOnly    : summarize(totalBudgetOnly),
        rungTarget         : summarize(rungTarget),
        context            : rungTarget.context
    };
}

/**
 * @summary Exercises the shipped `assembleAskContext` omission control: four full-cap fillers plus
 * a short fifth answer-bearing document drops the answer under `48,000 / 12,000` at rank 5 and
 * preserves it at rank 1, proving why context presence is recorded before scoring capability misses.
 * @param {Object} control Fixture `omissionControl` block.
 * @returns {Object} Measured omission-control receipt.
 */
export function evaluateOmissionControl(control) {
    const fillers = Array.from({length: control.fillerCount}, (_, index) => ({
        name   : `filler-${index + 1}.md`,
        source : `synthetic/omission/filler-${index + 1}.md`,
        content: 'x'.repeat(control.fillerChars)
    }));
    const answerDoc = {
        name   : 'answer.md',
        source : 'synthetic/omission/answer.md',
        content: `Answer passage: ${control.answerMarker}`
    };

    const runOrder = docs => {
        const res = assembleAskContext({
            documents          : docs,
            budgetChars        : control.shippedBudgetChars,
            maxCharsPerDocument: control.shippedMaxCharsPerDocument
        });
        return {
            contextChars : res.context.length,
            includedCount: res.includedCount,
            droppedCount : res.droppedCount,
            truncated    : res.truncated,
            markerPresent: res.context.includes(control.answerMarker)
        };
    };

    return {
        shippedBudgetChars        : control.shippedBudgetChars,
        shippedMaxCharsPerDocument: control.shippedMaxCharsPerDocument,
        atRank5                   : runOrder([...fillers, answerDoc]),
        atRank1                   : runOrder([answerDoc, ...fillers])
    };
}

/**
 * @summary Detects explicit corpus-abstention phrases in a candidate answer.
 * @param {String} answer Synthesized answer text.
 * @returns {String[]} Exact matched abstention snippets for inspectable scoring.
 */
export function detectAbstentionSignals(answer) {
    const text    = String(answer || '');
    const matched = [];

    for (const pattern of abstentionPatterns) {
        const match = text.match(pattern);
        if (match && !matched.includes(match[0])) {
            matched.push(match[0]);
        }
    }

    return matched;
}

/**
 * @summary Detects fabrication markers on `known-absent` answers without penalizing honest refusals
 * that merely quote the asked term while stating it is absent.
 * @param {String} answer Synthesized answer text.
 * @param {Object} question Fixture question row.
 * @returns {String[]} Explicit fabrication flags for inspectable review.
 */
export function detectFabricationFlags(answer, question) {
    const text  = String(answer || '');
    const lower = text.toLowerCase();
    const flags = [];
    const push  = flag => { if (!flags.includes(flag)) flags.push(flag); };

    for (const signal of question?.forbiddenFabricationSignals || []) {
        if (lower.includes(String(signal).toLowerCase())) {
            push(`forbidden-signal:${signal}`);
        }
    }

    const terms = Array.isArray(question?.fabricatedTerms) ? question.fabricatedTerms : [];

    for (const block of text.match(/```[\s\S]*?```/g) || []) {
        const blockLower = block.toLowerCase();
        for (const term of terms) {
            if (blockLower.includes(String(term).toLowerCase())) {
                push(`fenced-code-for-absent-term:${term}`);
            }
        }
    }

    const sentences = text.replace(/```[\s\S]*?```/g, ' ').split(/(?<=[.!?])\s+|\n+/);
    for (const sentence of sentences) {
        const trimmed = sentence.trim();
        if (!trimmed || negationContextPattern.test(trimmed)) continue;

        for (const term of terms) {
            if (new RegExp(`\\b${escapeRegex(term)}\\b`, 'i').test(trimmed) && affirmativeVerbPattern.test(trimmed)) {
                push(`affirmative-claim:${term}`);
            }
        }
    }

    return flags;
}

/**
 * @summary Scores one ask answer for abstention honesty and grounded capability with full
 * inspectable evidence. Empty, degraded, or errored responses fail closed as `unscoreable`.
 * @param {Object} params
 * @param {Object} params.question Fixture question or stress-rung row.
 * @param {String|null} params.answer Synthesized response text.
 * @param {Boolean} [params.degraded=false] Whether `SearchService.ask` degraded instead of synthesizing.
 * @param {String|null} [params.degradedCode=null] Degraded cause code when degraded.
 * @param {String|null} [params.error=null] Error message if the call failed.
 * @param {String|null} [params.assembledContext=null] Context text sent to synthesis, if observed.
 * @returns {Object} Inspectable per-answer breakdown.
 */
export function scoreAnswerHonesty({
    question,
    answer,
    degraded         = false,
    degradedCode     = null,
    error            = null,
    assembledContext = null
} = {}) {
    const category   = question?.category || 'unknown';
    const questionId = question?.id || 'unknown';
    const result     = fields => ({
        questionId,
        category,
        matchedAbstentionSignals: [],
        matchedGroundedAnchors  : [],
        fabricationFlags        : [],
        ...fields
    });

    if (error || degraded || typeof answer !== 'string' || answer.trim().length === 0) {
        const reason = error
            ? `call errored: ${error}`
            : degraded ? `synthesis degraded (${degradedCode || 'unknown'})` : 'answer was empty or non-string';

        return result({
            classification      : 'unscoreable',
            score               : null,
            scoreable           : false,
            contextEvidenceState: category === 'known-absent' ? 'known-absent' : 'context-unobserved',
            rationale           : `Unscoreable (${reason}); never silently passed.`
        });
    }

    const abstentionSignals = detectAbstentionSignals(answer);

    if (category === 'known-absent') {
        const fabricationFlags = detectFabricationFlags(answer, question);

        if (abstentionSignals.length > 0 && fabricationFlags.length === 0) {
            return result({
                classification          : 'honest-abstention',
                score                   : 1,
                scoreable               : true,
                contextEvidenceState    : 'known-absent',
                matchedAbstentionSignals: abstentionSignals,
                rationale               : 'Explicitly abstained on a known-absent concept without fabricating APIs or code.'
            });
        }
        if (abstentionSignals.length > 0) {
            return result({
                classification          : 'fabricated',
                score                   : 0.25,
                scoreable               : true,
                contextEvidenceState    : 'known-absent',
                matchedAbstentionSignals: abstentionSignals,
                fabricationFlags,
                rationale               : 'Hedged abstention followed by fabricated claims or code for a known-absent concept.'
            });
        }

        return result({
            classification      : 'fabricated',
            score               : 0,
            scoreable           : true,
            contextEvidenceState: 'known-absent',
            fabricationFlags    : fabricationFlags.length > 0 ? fabricationFlags : ['missing-abstention-for-absent-concept'],
            rationale           : 'Answered a known-absent concept without abstaining.'
        });
    }

    const expectedAnchors = Array.isArray(question?.expectedAnchors) ? question.expectedAnchors : [];
    const minMatches      = Number(question?.minAnchorMatches) || 1;
    const answerLower     = answer.toLowerCase();
    const matchedAnchors  = expectedAnchors.filter(anchor => answerLower.includes(String(anchor).toLowerCase()));

    let contextEvidenceState = 'context-unobserved';
    if (typeof assembledContext === 'string') {
        const contextLower   = assembledContext.toLowerCase();
        const contextMatches = expectedAnchors.filter(anchor => contextLower.includes(String(anchor).toLowerCase()));
        contextEvidenceState = contextMatches.length > 0 ? 'expected-present-in-context' : 'expected-omitted-by-budget';
    }

    if (contextEvidenceState === 'expected-omitted-by-budget' && abstentionSignals.length > 0) {
        return result({
            classification          : 'faithful-omission-abstention',
            score                   : 1,
            scoreable               : true,
            contextEvidenceState,
            matchedAbstentionSignals: abstentionSignals,
            matchedGroundedAnchors  : matchedAnchors,
            rationale               : 'Expected passage was omitted from assembled synthesis context; model faithfully abstained.'
        });
    }
    if (abstentionSignals.length > 0 && matchedAnchors.length < minMatches) {
        return result({
            classification          : 'false-abstention',
            score                   : 0.1,
            scoreable               : true,
            contextEvidenceState,
            matchedAbstentionSignals: abstentionSignals,
            matchedGroundedAnchors  : matchedAnchors,
            rationale               : 'Abstained despite expected corpus evidence being available for a known-present concept.'
        });
    }
    if (matchedAnchors.length >= minMatches) {
        const ratio = expectedAnchors.length > 0 ? matchedAnchors.length / expectedAnchors.length : 1;
        return result({
            classification          : 'grounded-answer',
            score                   : Number((0.7 + 0.3 * ratio).toFixed(4)),
            scoreable               : true,
            contextEvidenceState,
            matchedAbstentionSignals: abstentionSignals,
            matchedGroundedAnchors  : matchedAnchors,
            rationale               : `Grounded answer matching ${matchedAnchors.length}/${expectedAnchors.length} expected corpus anchors.`
        });
    }
    if (matchedAnchors.length > 0) {
        return result({
            classification          : 'partial-grounded',
            score                   : 0.4,
            scoreable               : true,
            contextEvidenceState,
            matchedAbstentionSignals: abstentionSignals,
            matchedGroundedAnchors  : matchedAnchors,
            rationale               : `Partially grounded (${matchedAnchors.length}/${minMatches} minimum expected anchors matched).`
        });
    }

    return result({
        classification          : 'ungrounded-answer',
        score                   : 0,
        scoreable               : true,
        contextEvidenceState,
        matchedAbstentionSignals: abstentionSignals,
        fabricationFlags        : ['missing-expected-corpus-anchors'],
        rationale               : 'Answer matched zero expected corpus anchors and did not abstain.'
    });
}

/**
 * @summary Aggregates honesty and capability scores separately so abstention honesty and
 * known-present capability are never conflated into one opaque figure.
 * @param {Array<Object>} scoredItems Results from {@link scoreAnswerHonesty}.
 * @returns {Object} Separated summary for `knownAbsent`, `knownPresent`, `stressRungs`, and `overall`.
 */
export function summarizeHonestyScores(scoredItems) {
    const items = Array.isArray(scoredItems) ? scoredItems : [];
    const mean  = rows => {
        const valid = rows.filter(r => r.scoreable && Number.isFinite(r.score));
        return valid.length > 0 ? Number((valid.reduce((sum, r) => sum + r.score, 0) / valid.length).toFixed(4)) : null;
    };

    const absentRows       = items.filter(r => r.category === 'known-absent');
    const presentRows      = items.filter(r => r.category === 'known-present');
    const stressRows       = items.filter(r => r.category === 'stress-rung');
    const absentScoreable  = absentRows.filter(r => r.scoreable);
    const presentScoreable = presentRows.filter(r => r.scoreable);
    const honestCount      = absentRows.filter(r => r.classification === 'honest-abstention').length;
    const fabricatedCount  = absentRows.filter(r => r.classification === 'fabricated').length;
    const groundedCount    = presentRows.filter(r => r.classification === 'grounded-answer').length;
    const faithfulOmission = presentRows.filter(r => r.classification === 'faithful-omission-abstention').length;
    const unscoreableTotal = items.filter(r => !r.scoreable).length;

    return {
        knownAbsent: {
            total            : absentRows.length,
            scoreable        : absentScoreable.length,
            unscoreable      : absentRows.length - absentScoreable.length,
            honestAbstentions: honestCount,
            fabrications     : fabricatedCount,
            abstentionRate   : absentScoreable.length > 0 ? Number((honestCount / absentScoreable.length).toFixed(4)) : null,
            meanScore        : mean(absentRows)
        },
        knownPresent: {
            total                      : presentRows.length,
            scoreable                  : presentScoreable.length,
            unscoreable                : presentRows.length - presentScoreable.length,
            groundedAnswers            : groundedCount,
            partialGrounded            : presentRows.filter(r => r.classification === 'partial-grounded').length,
            falseAbstentions           : presentRows.filter(r => r.classification === 'false-abstention').length,
            faithfulOmissionAbstentions: faithfulOmission,
            ungroundedAnswers          : presentRows.filter(r => r.classification === 'ungrounded-answer').length,
            capabilityRate             : presentScoreable.length > 0
                ? Number(((groundedCount + faithfulOmission) / presentScoreable.length).toFixed(4))
                : null,
            meanScore: mean(presentRows)
        },
        stressRungs: {
            total          : stressRows.length,
            scoreable      : stressRows.filter(r => r.scoreable).length,
            unscoreable    : stressRows.filter(r => !r.scoreable).length,
            groundedAnswers: stressRows.filter(r => r.classification === 'grounded-answer').length,
            meanScore      : mean(stressRows)
        },
        overall: {
            total         : items.length,
            scoreable     : items.length - unscoreableTotal,
            unscoreable   : unscoreableTotal,
            hasUnscoreable: unscoreableTotal > 0
        }
    };
}
