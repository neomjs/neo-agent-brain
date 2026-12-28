import Base from '../../../../../../node_modules/neo.mjs/src/core/Base.mjs';
import Neo  from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Shared display formatting helpers for the standalone Memory Core Explorer views.
 *
 * @class MemoryCoreExplorer.util.Format
 * @extends Neo.core.Base
 */
class Format extends Base {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.util.Format'
         * @protected
         */
        className: 'MemoryCoreExplorer.util.Format'
    }

    /**
     * @summary Formats an ISO-8601 timestamp into a compact UTC display string.
     * @param {String} isoTimestamp
     * @param {Boolean} [includeSeconds=true]
     * @returns {String}
     */
    static formatTimestamp(isoTimestamp, includeSeconds = true) {
        if (typeof isoTimestamp !== 'string' || isoTimestamp.length === 0) {
            return ''
        }

        let date = new Date(isoTimestamp);
        if (Number.isNaN(date.getTime())) {
            return isoTimestamp
        }

        return date.toISOString().replace('T', ' ').slice(0, includeSeconds ? 19 : 16) + 'Z'
    }
}

export default Neo.setupClass(Format);
