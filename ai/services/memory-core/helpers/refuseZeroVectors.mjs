/**
 * @summary The one check every embedding answer passes, whichever provider gave it.
 *
 * @module ai/services/memory-core/helpers/refuseZeroVectors
 */

/**
 * @summary Refuses a provider answer in which an embedding is 0 in every place, and returns any other as it came.
 *
 * Such a vector has no direction. It lies at the same distance from every question, and the document stored with
 * it counts as embedded until its text changes.
 * @param {Number[][]} embeddings One answer, in the order of its inputs.
 * @param {String} provider
 * @returns {Number[][]}
 * @throws {Error} Names the provider and the position of the input.
 */
export function refuseZeroVectors(embeddings, provider) {
    const position = embeddings.findIndex(embedding => embedding?.length > 0 && embedding.every(value => value === 0));

    if (position > -1) {
        throw new Error(`${provider} embedding response carries only zeros for input ${position} of ${embeddings.length}; refusing it as an embedding`)
    }

    return embeddings
}
