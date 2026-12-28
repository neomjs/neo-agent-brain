import Neo          from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';
import SessionModel from '../model/Session.mjs';
import Store        from '../../../../../../node_modules/neo.mjs/src/data/Store.mjs';

/**
 * @summary Provider-bound store holding standalone Memory Core session summaries.
 *
 * @class MemoryCoreExplorer.store.Sessions
 * @extends Neo.data.Store
 */
class Sessions extends Store {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.store.Sessions'
         * @protected
         */
        className: 'MemoryCoreExplorer.store.Sessions',
        /**
         * @member {Neo.data.Model} model=SessionModel
         * @reactive
         */
        model: SessionModel
    }
}

export default Neo.setupClass(Sessions);
