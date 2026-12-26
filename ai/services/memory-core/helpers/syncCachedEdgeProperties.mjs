/**
 * @module ai/services/memory-core/helpers/syncCachedEdgeProperties
 * @summary Synchronizes edge property updates across `GraphService.db.edges` without splitting
 * `autoInitRecords: false` secondary-index raw objects from hydrated `Record` instances.
 */

/**
 * @summary Merges `propertyPatch` onto every cached edge reference (primary map + source/target indices)
 * matching `edgeRef.id` in `db.edges`.
 * @param {Object|null|undefined} db Graph database instance.
 * @param {{id: String, source?: String, target?: String}} edgeRef Edge identity and endpoints.
 * @param {Object} propertyPatch Properties to merge onto cached edge instances.
 */
export function syncCachedEdgeProperties(db, {id, source, target}, propertyPatch) {
    const edgeStore = db?.edges;
    if (!edgeStore || !id) return;

    const refs    = new Set();
    const mapEdge = edgeStore.map instanceof Map
        ? edgeStore.map.get(id)
        : edgeStore.get?.(id);

    if (mapEdge) refs.add(mapEdge);

    if (typeof edgeStore.getByIndex === 'function') {
        for (const [property, value] of [['source', source], ['target', target]]) {
            if (!value) continue;
            for (const indexed of edgeStore.getByIndex(property, value)) {
                if (indexed?.id === id) refs.add(indexed);
            }
        }
    }

    for (const ref of refs) {
        if (ref.isRecord) {
            ref.set({
                properties: {
                    ...(ref.get('properties') || {}),
                    ...propertyPatch
                }
            });
        } else {
            ref.properties = {
                ...(ref.properties || {}),
                ...propertyPatch
            };
        }
    }
}
