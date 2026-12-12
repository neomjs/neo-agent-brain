import aiConfig from '../../../mcp/server/memory-core/config.mjs';

/**
 * @module ai/services/shared/vector/embeddingQueryInstruction
 * @summary The one place that turns a question into the text an embedding model expects.
 */

/**
 * @summary Puts the provider's query instruction in front of a question. Stored documents never go through here.
 * @param {String} query The question to embed.
 * @param {String} provider The embedding provider whose `embeddingQueryInstruction` applies.
 * @returns {String} The question behind its instruction, or the question itself when the provider has none.
 */
export function withQueryInstruction(query, provider) {
    const instruction = provider === 'openAiCompatible' ? aiConfig.openAiCompatible.embeddingQueryInstruction
                      : provider === 'ollama'           ? aiConfig.ollama.embeddingQueryInstruction
                      : provider === 'gemini'           ? aiConfig.embeddingQueryInstruction
                      : '';

    return instruction ? `Instruct: ${instruction}\nQuery:${query}` : query;
}
