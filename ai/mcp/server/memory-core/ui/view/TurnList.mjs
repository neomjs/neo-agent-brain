import List from '../../../../../../node_modules/neo.mjs/src/list/Base.mjs';
import Neo  from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Timeline and FTS5 result list rendering each turn's harness, timestamp, session,
 * excerpt, and typed facet badges via {@link #createItemContent}.
 *
 * @class MemoryCoreExplorer.view.TurnList
 * @extends Neo.list.Base
 */
class TurnList extends List {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.view.TurnList'
         * @protected
         */
        className: 'MemoryCoreExplorer.view.TurnList',
        /**
         * @member {String[]} baseCls=['mc-turn-list','neo-list']
         */
        baseCls: ['mc-turn-list', 'neo-list'],
        /**
         * @member {String} displayField='miniSummary'
         */
        displayField: 'miniSummary',
        /**
         * @member {Boolean} highlightFilterValue=false
         */
        highlightFilterValue: false
    }

    /**
     * @summary Builds a single-line excerpt prioritizing prompt text, then deterministic summary or response.
     * @param {MemoryCoreExplorer.model.Turn} record
     * @returns {String}
     * @protected
     */
    buildExcerpt(record) {
        let raw        = record.prompt || record.miniSummary || record.response || '(empty turn)',
            normalized = String(raw).replace(/\s+/g, ' ').trim();

        if (normalized.length <= 180) {
            return normalized
        }

        return `${normalized.slice(0, 179)}…`
    }

    /**
     * @summary Builds facet pill VDOM nodes for non-empty `decisions`, `failures`, and `artifacts` arrays.
     * @param {Object|null} facets
     * @returns {Object[]}
     * @protected
     */
    buildFacetBadges(facets) {
        if (!facets || typeof facets !== 'object') {
            return []
        }

        let badges = [];

        for (const key of ['decisions', 'failures', 'artifacts']) {
            let items = Array.isArray(facets[key]) ? facets[key] : [];
            if (items.length > 0) {
                badges.push({
                    tag : 'span',
                    cls : ['mc-badge', `mc-badge-${key}`],
                    text: `${key}: ${items.length}`
                })
            }
        }

        return badges
    }

    /**
     * @summary Renders one turn item VDOM node from its store record.
     * @param {MemoryCoreExplorer.model.Turn} record
     * @param {Number} index
     * @returns {Object}
     */
    createItemContent(record, index) {
        let me          = this,
            harness     = record.harness || record.agent || 'unknown',
            facetBadges = me.buildFacetBadges(record.facets),
            metaBadges  = [{
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-harness'],
                text: String(harness)
            }];

        if (record.sessionId) {
            metaBadges.push({
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-session'],
                text: String(record.sessionId)
            })
        }

        return {
            cls           : ['mc-turn-item'],
            'data-turn-id': record.id,
            cn            : [{
                cls: ['mc-turn-row-top'],
                cn : [{
                    cls: ['mc-badge-row'],
                    cn : metaBadges
                }, {
                    tag : 'span',
                    cls : ['mc-timestamp'],
                    text: me.formatTimestamp(record.timestamp)
                }]
            }, {
                cls : ['mc-turn-excerpt'],
                text: me.buildExcerpt(record)
            }, ...(facetBadges.length > 0 ? [{
                cls: ['mc-badge-row'],
                cn : facetBadges
            }] : [])]
        }
    }

    /**
     * @summary Formats an ISO-8601 timestamp into a compact UTC display string.
     * @param {String} isoTimestamp
     * @returns {String}
     * @protected
     */
    formatTimestamp(isoTimestamp) {
        if (typeof isoTimestamp !== 'string' || isoTimestamp.length === 0) {
            return ''
        }

        let date = new Date(isoTimestamp);
        if (Number.isNaN(date.getTime())) {
            return isoTimestamp
        }

        return date.toISOString().replace('T', ' ').slice(0, 19) + 'Z'
    }
}

export default Neo.setupClass(TurnList);
