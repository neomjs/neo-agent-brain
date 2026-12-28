import Model from '../../../../../../node_modules/neo.mjs/src/data/Model.mjs';
import Neo   from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Record model for a workspace-scoped Memory Core session summary returned by `/api/sessions`.
 *
 * @class MemoryCoreExplorer.model.Session
 * @extends Neo.data.Model
 */
class Session extends Model {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.model.Session'
         * @protected
         */
        className: 'MemoryCoreExplorer.model.Session',
        /**
         * @member {Object[]} fields
         * @reactive
         */
        fields: [{
            name: 'id',
            type: 'String'
        }, {
            name: 'sessionId',
            type: 'String'
        }, {
            name        : 'workspace',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'turnCount',
            type        : 'Integer',
            defaultValue: 0
        }, {
            name        : 'firstTimestamp',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'lastTimestamp',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'latestSummary',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'agents',
            type        : 'Array',
            defaultValue: []
        }, {
            name        : 'harnesses',
            type        : 'Array',
            defaultValue: []
        }]
    }
}

export default Neo.setupClass(Session);
