import Neo       from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';
import Store     from '../../../../../../node_modules/neo.mjs/src/data/Store.mjs';
import TurnModel from '../model/Turn.mjs';

/**
 * @summary Provider-bound store holding timeline or FTS5 search turn records.
 *
 * @class MemoryCoreExplorer.store.Turns
 * @extends Neo.data.Store
 */
class Turns extends Store {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.store.Turns'
         * @protected
         */
        className: 'MemoryCoreExplorer.store.Turns',
        /**
         * @member {Neo.data.Model} model=TurnModel
         * @reactive
         */
        model: TurnModel
    }
}

export default Neo.setupClass(Turns);
