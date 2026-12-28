import Model from '../../../../../../node_modules/neo.mjs/src/data/Model.mjs';
import Neo   from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Record model for a single episodic memory turn returned by `/api/search` or `/api/sessions/:id/turns`.
 *
 * @class MemoryCoreExplorer.model.Turn
 * @extends Neo.data.Model
 */
class Turn extends Model {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.model.Turn'
         * @protected
         */
        className: 'MemoryCoreExplorer.model.Turn',
        /**
         * @member {Object[]} fields
         * @reactive
         */
        fields: [{
            name: 'id',
            type: 'String'
        }, {
            name        : 'sessionId',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'timestamp',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'workspace',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'agent',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'harness',
            type        : 'String',
            defaultValue: 'unknown'
        }, {
            name        : 'model',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'prompt',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'decisionContext',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'thought',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'response',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'miniSummary',
            type        : 'String',
            defaultValue: ''
        }, {
            name        : 'facets',
            type        : 'Object',
            defaultValue: null
        }, {
            name        : 'metadata',
            type        : 'Object',
            defaultValue: null
        }, {
            name        : 'bm25Score',
            type        : 'Float',
            defaultValue: null
        }, {
            name        : 'lexicalRankScore',
            type        : 'Float',
            defaultValue: null
        }]
    }
}

export default Neo.setupClass(Turn);
