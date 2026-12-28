import List from '../../../../../../node_modules/neo.mjs/src/list/Base.mjs';
import Neo  from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Session list rendering workspace-scoped sessions, turn counts, harness tags,
 * timestamps, and excerpts via {@link #createItemContent}.
 *
 * @class MemoryCoreExplorer.view.SessionList
 * @extends Neo.list.Base
 */
class SessionList extends List {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.view.SessionList'
         * @protected
         */
        className: 'MemoryCoreExplorer.view.SessionList',
        /**
         * @member {String[]} baseCls=['mc-session-list','neo-list']
         */
        baseCls: ['mc-session-list', 'neo-list'],
        /**
         * @member {String} displayField='sessionId'
         */
        displayField: 'sessionId',
        /**
         * @member {Boolean} highlightFilterValue=false
         */
        highlightFilterValue: false
    }

    /**
     * @summary Renders one session list item VDOM node from its store record.
     * @param {MemoryCoreExplorer.model.Session} record
     * @param {Number} index
     * @returns {Object}
     */
    createItemContent(record, index) {
        let me        = this,
            harnesses = Array.isArray(record.harnesses) ? record.harnesses : [],
            turnCount = Number(record.turnCount) || 0,
            turnLabel = turnCount === 1 ? '1 turn' : `${turnCount} turns`,
            summary   = me.truncateText(record.latestSummary || 'No summary recorded yet.', 140),
            badges    = harnesses.map(name => ({
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-harness'],
                text: String(name)
            }));

        return {
            cls              : ['mc-session-item'],
            'data-session-id': record.sessionId,
            'data-workspace' : record.workspace || '',
            cn               : [{
                cls: ['mc-session-row-top'],
                cn : [{
                    tag  : 'span',
                    cls  : ['mc-session-id'],
                    text : record.sessionId || '(unnamed session)',
                    title: record.sessionId || ''
                }, {
                    tag : 'span',
                    cls : ['mc-turn-count'],
                    text: turnLabel
                }]
            }, {
                cls: ['mc-session-row-top'],
                cn : [{
                    tag  : 'span',
                    cls  : ['mc-session-workspace'],
                    text : record.workspace || 'default',
                    title: record.workspace || ''
                }, {
                    tag : 'span',
                    cls : ['mc-timestamp'],
                    text: me.formatTimestamp(record.lastTimestamp)
                }]
            }, {
                cls : ['mc-session-summary'],
                text: summary
            }, ...(badges.length > 0 ? [{
                cls: ['mc-badge-row'],
                cn : badges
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

        return date.toISOString().replace('T', ' ').slice(0, 16) + 'Z'
    }

    /**
     * @summary Collapses whitespace and bounds preview text cleanly for list rows.
     * @param {String} text
     * @param {Number} maxLength
     * @returns {String}
     * @protected
     */
    truncateText(text, maxLength) {
        let normalized = String(text ?? '').replace(/\s+/g, ' ').trim();
        if (normalized.length <= maxLength) {
            return normalized
        }
        return `${normalized.slice(0, Math.max(0, maxLength - 1))}…`
    }
}

export default Neo.setupClass(SessionList);
