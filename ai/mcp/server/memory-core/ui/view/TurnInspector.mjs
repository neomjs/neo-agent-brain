import {isDescriptor, mergeFrom} from '../../../../../../node_modules/neo.mjs/src/core/ConfigSymbols.mjs';
import Component                 from '../../../../../../node_modules/neo.mjs/src/component/Base.mjs';
import Container                 from '../../../../../../node_modules/neo.mjs/src/container/Base.mjs';
import Neo                       from '../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Detail inspector rendering a selected turn's prompt, decision context, response,
 * harness/session metadata, and structured facets, or onboarding empty-state guidance when
 * the local SQLite store has zero turns.
 *
 * Resolves the active turn either from an explicit {@link #turn_} config or from the
 * Provider-bound {@link #store_} using {@link #turnId_} (zero duplicate selected-record array).
 * Exposes declarative child customization hooks (`headerConfig_`, `emptyStateConfig_`,
 * `detailConfig_`) via `[isDescriptor]` + `[mergeFrom]`.
 *
 * @class MemoryCoreExplorer.view.TurnInspector
 * @extends Neo.container.Base
 */
class TurnInspector extends Container {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.view.TurnInspector'
         * @protected
         */
        className: 'MemoryCoreExplorer.view.TurnInspector',
        /**
         * @member {String[]} baseCls=['mc-inspector','neo-container']
         */
        baseCls: ['mc-inspector', 'neo-container'],
        /**
         * Configuration merged into the detail body child via `[mergeFrom]`.
         * @member {Object} detailConfig_
         * @reactive
         */
        detailConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : {
                cls: ['mc-inspector-body']
            }
        },
        /**
         * Configuration merged into the empty-state card child via `[mergeFrom]`.
         * @member {Object} emptyStateConfig_
         * @reactive
         */
        emptyStateConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : {
                cls: ['mc-empty-card']
            }
        },
        /**
         * Configuration merged into the inspector header child via `[mergeFrom]`.
         * @member {Object} headerConfig_
         * @reactive
         */
        headerConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : {
                cls: ['mc-pane-header']
            }
        },
        /**
         * True when the underlying standalone SQLite store currently contains zero recorded turns.
         * @member {Boolean} isEmptyStore_=false
         * @reactive
         */
        isEmptyStore_: false,
        /**
         * Keyed declarative child map with `[mergeFrom]` specialization hooks.
         * @member {Object} items
         * @reactive
         */
        items: {
            [isDescriptor]: true,
            clone         : 'deep',
            merge         : 'deep',
            value         : {
                header: {
                    module     : Component,
                    [mergeFrom]: 'headerConfig',
                    flex       : 'none',
                    vdom       : {
                        cn: [{
                            cls: ['mc-pane-heading'],
                            cn : [{
                                tag : 'h2',
                                cls : ['mc-pane-title'],
                                text: 'Turn Inspector'
                            }, {
                                tag : 'span',
                                cls : ['mc-timestamp'],
                                text: ''
                            }]
                        }]
                    }
                },
                emptyState: {
                    module     : Component,
                    [mergeFrom]: 'emptyStateConfig',
                    flex       : 'none',
                    vdom       : {cn: []}
                },
                detail: {
                    module     : Component,
                    [mergeFrom]: 'detailConfig',
                    flex       : 1,
                    hidden     : true,
                    vdom       : {cn: []}
                }
            }
        },
        /**
         * Optional Provider-bound turns store used to resolve {@link #turnId_}.
         * @member {Neo.data.Store|null} store_=null
         * @reactive
         */
        store_: null,
        /**
         * Optional explicit turn record or plain turn snapshot overriding {@link #turnId_} lookup.
         * @member {Object|null} turn_=null
         * @reactive
         */
        turn_: null,
        /**
         * Active turn record ID resolved against {@link #store_}, or `null` when none selected.
         * @member {String|null} turnId_=null
         * @reactive
         */
        turnId_: null,
        /**
         * Monotone revision counter bumped on store reloads so same-ID refreshed records re-render.
         * @member {Number} turnsRevision_=0
         * @reactive
         */
        turnsRevision_: 0
    }

    /**
     * @summary Updates empty-state guidance when the store's emptiness changes.
     * @param {Boolean} value
     * @param {Boolean} oldValue
     * @protected
     */
    afterSetIsEmptyStore(value, oldValue) {
        if (oldValue !== undefined) {
            this.syncInspectorContent()
        }
    }

    /**
     * @summary Re-renders detail sections when the bound turns store changes.
     * @param {Neo.data.Store|null} value
     * @param {Neo.data.Store|null} oldValue
     * @protected
     */
    afterSetStore(value, oldValue) {
        if (oldValue !== undefined) {
            this.syncInspectorContent()
        }
    }

    /**
     * @summary Re-renders detail sections when an explicit turn object is assigned.
     * @param {Object|null} value
     * @param {Object|null} oldValue
     * @protected
     */
    afterSetTurn(value, oldValue) {
        if (oldValue !== undefined) {
            this.syncInspectorContent()
        }
    }

    /**
     * @summary Re-renders detail sections when the selected turn ID changes.
     * @param {String|null} value
     * @param {String|null} oldValue
     * @protected
     */
    afterSetTurnId(value, oldValue) {
        if (oldValue !== undefined) {
            this.syncInspectorContent()
        }
    }

    /**
     * @summary Re-renders detail sections when the bound turns store reloads.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetTurnsRevision(value, oldValue) {
        if (oldValue !== undefined) {
            this.syncInspectorContent()
        }
    }

    /**
     * @summary Builds VDOM section nodes for structured facets (`decisions`, `failures`, `artifacts`).
     * @param {Object|null} facets
     * @returns {Object[]}
     * @protected
     */
    buildFacetSections(facets) {
        if (!facets || typeof facets !== 'object') {
            return []
        }

        let sections = [];

        for (const [key, label] of [
            ['decisions', 'Decisions'],
            ['failures',  'Failures'],
            ['artifacts', 'Artifacts']
        ]) {
            let entries = Array.isArray(facets[key]) ? facets[key].filter(Boolean) : [];
            if (entries.length > 0) {
                sections.push({
                    tag           : 'section',
                    cls           : ['mc-inspector-section'],
                    'data-facet'  : key,
                    cn            : [{
                        tag : 'h3',
                        cls : ['mc-inspector-section-label'],
                        text: `${label} (${entries.length})`
                    }, {
                        tag: 'ul',
                        cls: ['mc-facet-list'],
                        cn : entries.map(entry => ({
                            tag : 'li',
                            cls : ['mc-facet-entry'],
                            text: String(entry)
                        }))
                    }]
                })
            }
        }

        return sections
    }

    /**
     * @summary Builds one labeled text section VDOM node (`Prompt`, `Decision Context`, `Response`).
     * @param {Object} options
     * @param {String} options.label
     * @param {String} options.testId
     * @param {String} options.text
     * @returns {Object}
     * @protected
     */
    buildTextSection({label, testId, text}) {
        return {
            tag           : 'section',
            cls           : ['mc-inspector-section'],
            'data-section': testId,
            cn            : [{
                tag : 'h3',
                cls : ['mc-inspector-section-label'],
                text: label
            }, {
                tag : 'pre',
                cls : ['mc-inspector-pre'],
                text: text || '(none recorded)'
            }]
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

    /**
     * @summary Resolves the active turn record from {@link #turn_} or {@link #store_} + {@link #turnId_}.
     * @returns {Object|null}
     */
    getEffectiveTurn() {
        let me = this;

        if (me.turn) {
            return me.turn
        }

        if (me.turnId && me.store) {
            return me.store.get(me.turnId) || null
        }

        return null
    }

    /**
     * @summary Performs initial VDOM population once child items are constructed.
     */
    onConstructed() {
        super.onConstructed();
        this.syncInspectorContent()
    }

    /**
     * @summary Synchronizes header timestamp, empty-state card, and turn detail VDOM children.
     * @protected
     */
    syncInspectorContent() {
        let me         = this,
            header     = me.down({reference: 'header'}),
            emptyState = me.down({reference: 'emptyState'}),
            detail     = me.down({reference: 'detail'}),
            turn       = me.getEffectiveTurn();

        if (!header || !emptyState || !detail) {
            return
        }

        let headerSubtitle = header.vdom?.cn?.[0]?.cn?.[1];
        if (headerSubtitle) {
            headerSubtitle.text = turn?.timestamp ? me.formatTimestamp(turn.timestamp) : '';
            header.update()
        }

        if (!turn) {
            let emptyVdom = me.isEmptyStore
                ? [{
                    tag : 'h3',
                    cls : ['mc-empty-title'],
                    text: 'No memories recorded yet'
                }, {
                    tag : 'p',
                    cls : ['mc-empty-copy'],
                    text: 'Your standalone SQLite store at ~/.neo-ai/memory-core/index.sqlite is ready and empty. Connect Claude Code, Codex, Cursor, or Antigravity via MCP and record your first turn with add_memory:'
                }, {
                    tag : 'code',
                    cls : ['mc-empty-code'],
                    text: '{\n  "mcpServers": {\n    "memory-core": {\n      "command": "npx",\n      "args": ["-y", "neo-memory-core"]\n    }\n  }\n}'
                }]
                : [{
                    tag : 'h3',
                    cls : ['mc-empty-title'],
                    text: 'Select a turn to inspect'
                }, {
                    tag : 'p',
                    cls : ['mc-empty-copy'],
                    text: 'Choose a turn from the center timeline or refine your FTS5 search, harness, or facet filters to view its full prompt, decision context, response, and structured facets.'
                }];

            emptyState.vdom.cn = emptyVdom;
            emptyState.hidden  = false;
            emptyState.update();

            detail.vdom.cn = [];
            delete detail.vdom['data-turn-id'];
            detail.hidden = true;
            detail.update();
            return
        }

        let harness         = turn.harness || turn.agent || 'unknown',
            decisionContext = turn.decisionContext || turn.thought || '',
            metaBadges      = [{
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-harness'],
                text: `harness: ${harness}`
            }];

        if (turn.sessionId) {
            metaBadges.push({
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-session'],
                text: `session: ${turn.sessionId}`
            })
        }

        if (turn.workspace) {
            metaBadges.push({
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-session'],
                text: `workspace: ${turn.workspace}`
            })
        }

        if (turn.model) {
            metaBadges.push({
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-session'],
                text: `model: ${turn.model}`
            })
        }

        if (typeof turn.lexicalRankScore === 'number') {
            metaBadges.push({
                tag : 'span',
                cls : ['mc-badge', 'mc-badge-decisions'],
                text: `rank: ${turn.lexicalRankScore.toFixed(3)}`
            })
        }

        emptyState.vdom.cn = [];
        emptyState.hidden  = true;
        emptyState.update();

        detail.vdom['data-turn-id'] = turn.id || '';
        detail.vdom.cn = [{
            cls: ['mc-inspector-meta'],
            cn : metaBadges
        }, me.buildTextSection({
            label : 'Prompt',
            testId: 'prompt',
            text  : turn.prompt || ''
        }), me.buildTextSection({
            label : 'Decision Context',
            testId: 'decision-context',
            text  : decisionContext
        }), me.buildTextSection({
            label : 'Response',
            testId: 'response',
            text  : turn.response || ''
        }), ...me.buildFacetSections(turn.facets)];
        detail.hidden = false;
        detail.update()
    }
}

export default Neo.setupClass(TurnInspector);
