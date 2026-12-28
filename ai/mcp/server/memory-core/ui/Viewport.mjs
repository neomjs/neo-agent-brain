import {isDescriptor, mergeFrom} from '../../../../../node_modules/neo.mjs/src/core/ConfigSymbols.mjs';
import BaseViewport              from '../../../../../node_modules/neo.mjs/src/container/Viewport.mjs';
import Button                    from '../../../../../node_modules/neo.mjs/src/button/Base.mjs';
import Component                 from '../../../../../node_modules/neo.mjs/src/component/Base.mjs';
import Container                 from '../../../../../node_modules/neo.mjs/src/container/Base.mjs';
import Neo                       from '../../../../../node_modules/neo.mjs/src/Neo.mjs';
import SearchField               from '../../../../../node_modules/neo.mjs/src/form/field/Search.mjs';
import SessionList               from './view/SessionList.mjs';
import Toolbar                   from '../../../../../node_modules/neo.mjs/src/toolbar/Base.mjs';
import TurnInspector             from './view/TurnInspector.mjs';
import TurnList                  from './view/TurnList.mjs';
import ViewportController        from './ViewportController.mjs';
import ViewportStateProvider     from './ViewportStateProvider.mjs';

/**
 * @summary Root three-zone Neo.mjs Viewport for the standalone `neo-memory-core ui` explorer.
 *
 * Composes the left session/harness rail, center FTS5 search & facet timeline, and right
 * turn detail inspector over {@link MemoryCoreExplorer.ViewportStateProvider} and
 * {@link MemoryCoreExplorer.ViewportController}, exposing keyed `[mergeFrom]` hooks so
 * downstream views (such as the 3D Project & Harness Tree) can specialize any zone declaratively.
 *
 * @class MemoryCoreExplorer.Viewport
 * @extends Neo.container.Viewport
 */
class Viewport extends BaseViewport {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.Viewport'
         * @protected
         */
        className: 'MemoryCoreExplorer.Viewport',
        /**
         * @member {String[]} cls=['mc-explorer-viewport']
         * @reactive
         */
        cls: ['mc-explorer-viewport'],
        /**
         * @member {Neo.controller.Component} controller=ViewportController
         * @reactive
         */
        controller: ViewportController,
        /**
         * Optional config override merged into the top header bar via `[mergeFrom]`.
         * @member {Object|null} headerConfig_=null
         * @reactive
         */
        headerConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Optional config override merged into the right-hand `TurnInspector` via `[mergeFrom]`.
         * @member {Object|null} inspectorConfig_=null
         * @reactive
         */
        inspectorConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Keyed three-zone layout tree with declarative `[mergeFrom]` child customization hooks.
         * @member {Object} items
         * @reactive
         */
        items: {
            [isDescriptor]: true,
            clone         : 'deep',
            merge         : 'deep',
            value         : {
                header: {
                    module     : Toolbar,
                    [mergeFrom]: 'headerConfig',
                    cls        : ['mc-header'],
                    flex       : 'none',
                    tag        : 'header',
                    items      : [{
                        module: Component,
                        cls   : ['mc-brand'],
                        flex  : 'none',
                        vdom  : {
                            cn: [{
                                tag : 'span',
                                cls : ['mc-brand-mark'],
                                text: 'MC'
                            }, {
                                tag : 'h1',
                                cls : ['mc-brand-title'],
                                text: 'Neo Memory Core'
                            }, {
                                tag : 'span',
                                cls : ['mc-brand-subtitle'],
                                text: 'Local Timeline & Search Explorer'
                            }]
                        }
                    }, {
                        module: Component,
                        cls   : ['mc-header-spacer'],
                        flex  : 1
                    }, {
                        module   : Component,
                        bind     : {text: data => data.statusSummary},
                        cls      : ['mc-status-pill'],
                        flex     : 'none',
                        reference: 'status-pill'
                    }, {
                        module   : Button,
                        bind     : {disabled: data => !data.hasActiveFilters},
                        flex     : 'none',
                        handler  : 'onResetFilters',
                        reference: 'reset-filters-btn',
                        text     : 'Reset Filters'
                    }]
                },
                errorBanner: {
                    module: Component,
                    bind  : {
                        hidden: data => !data.errorMessage,
                        text  : data => data.errorMessage || ''
                    },
                    cls : ['mc-error-banner'],
                    flex: 'none',
                    role: 'alert'
                },
                workspace: {
                    module: Container,
                    cls   : ['mc-workspace-grid'],
                    flex  : 1,
                    layout: null,
                    items : {
                        leftRail: {
                            module     : Container,
                            [mergeFrom]: 'leftRailConfig',
                            cls        : ['mc-pane', 'mc-rail-zone'],
                            tag        : 'aside',
                            items      : {
                                railHeader: {
                                    module: Container,
                                    cls   : ['mc-pane-header'],
                                    flex  : 'none',
                                    layout: null,
                                    items : {
                                        heading: {
                                            module: Container,
                                            cls   : ['mc-pane-heading'],
                                            layout: null,
                                            items : {
                                                title: {
                                                    module: Component,
                                                    cls   : ['mc-pane-title'],
                                                    tag   : 'h2',
                                                    text  : 'Harnesses & Sessions'
                                                },
                                                sessionsCount: {
                                                    module   : Component,
                                                    bind     : {text: data => data.sessionsCountLabel},
                                                    cls      : ['mc-pane-count'],
                                                    reference: 'sessions-count',
                                                    tag      : 'span'
                                                }
                                            }
                                        },
                                        harnessToolbar: {
                                            module: Toolbar,
                                            cls   : ['mc-harness-toolbar'],
                                            layout: null,
                                            items : [{
                                                module    : Button,
                                                bind      : {pressed: data => data.activeHarness === 'all'},
                                                handler   : 'onHarnessFilter',
                                                harnessKey: 'all',
                                                text      : 'All'
                                            }]
                                        }
                                    }
                                },
                                sessionList: {
                                    module     : SessionList,
                                    [mergeFrom]: 'sessionListConfig',
                                    bind       : {store: 'stores.sessions'},
                                    flex       : 1,
                                    listeners  : {select: 'onSessionSelect'}
                                },
                                loadMoreSessions: {
                                    module: Button,
                                    bind  : {
                                        disabled: data => data.isLoadingMoreSessions,
                                        hidden  : data => !data.hasMoreSessions,
                                        text    : data => data.isLoadingMoreSessions ? 'Loading sessions…' : data.loadMoreSessionsLabel
                                    },
                                    cls    : ['mc-load-more-btn'],
                                    flex   : 'none',
                                    handler: 'onLoadMoreSessions',
                                    text   : 'Load more sessions'
                                }
                            }
                        },
                        timeline: {
                            module     : Container,
                            [mergeFrom]: 'timelineConfig',
                            cls        : ['mc-pane', 'mc-timeline-zone'],
                            tag        : 'main',
                            items      : {
                                timelineHeader: {
                                    module: Container,
                                    cls   : ['mc-pane-header'],
                                    flex  : 'none',
                                    layout: null,
                                    items : {
                                        heading: {
                                            module: Container,
                                            cls   : ['mc-pane-heading'],
                                            layout: null,
                                            items : {
                                                title: {
                                                    module: Component,
                                                    cls   : ['mc-pane-title'],
                                                    tag   : 'h2',
                                                    text  : 'FTS5 Search & Timeline'
                                                },
                                                turnsCount: {
                                                    module   : Component,
                                                    bind     : {text: data => data.turnsCountLabel},
                                                    cls      : ['mc-pane-count'],
                                                    reference: 'turns-count',
                                                    tag      : 'span'
                                                }
                                            }
                                        },
                                        searchField: {
                                            module     : SearchField,
                                            [mergeFrom]: 'searchFieldConfig',
                                            cls        : ['mc-search-field'],
                                            listeners  : {change: 'onSearchChange'}
                                        },
                                        facetToolbar: {
                                            module: Toolbar,
                                            cls   : ['mc-facet-toolbar'],
                                            layout: null,
                                            items : [{
                                                module  : Button,
                                                bind    : {pressed: data => data.activeFacet === 'all'},
                                                facetKey: 'all',
                                                handler : 'onFacetFilter',
                                                text    : 'All'
                                            }, {
                                                module: Button,
                                                bind  : {
                                                    pressed: data => data.activeFacet === 'decisions',
                                                    text   : data => `Decisions (${data.byFacet?.decisions ?? 0})`
                                                },
                                                facetKey: 'decisions',
                                                handler : 'onFacetFilter',
                                                text    : 'Decisions (0)'
                                            }, {
                                                module: Button,
                                                bind  : {
                                                    pressed: data => data.activeFacet === 'failures',
                                                    text   : data => `Failures (${data.byFacet?.failures ?? 0})`
                                                },
                                                facetKey: 'failures',
                                                handler : 'onFacetFilter',
                                                text    : 'Failures (0)'
                                            }, {
                                                module: Button,
                                                bind  : {
                                                    pressed: data => data.activeFacet === 'artifacts',
                                                    text   : data => `Artifacts (${data.byFacet?.artifacts ?? 0})`
                                                },
                                                facetKey: 'artifacts',
                                                handler : 'onFacetFilter',
                                                text    : 'Artifacts (0)'
                                            }]
                                        }
                                    }
                                },
                                turnList: {
                                    module     : TurnList,
                                    [mergeFrom]: 'turnListConfig',
                                    bind       : {store: 'stores.turns'},
                                    flex       : 1,
                                    listeners  : {select: 'onTurnSelect'}
                                },
                                loadMoreTurns: {
                                    module: Button,
                                    bind  : {
                                        disabled: data => data.isLoadingMoreTurns,
                                        hidden  : data => !data.hasMoreTurns,
                                        text    : data => data.isLoadingMoreTurns ? 'Loading turns…' : data.loadMoreTurnsLabel
                                    },
                                    cls    : ['mc-load-more-btn'],
                                    flex   : 'none',
                                    handler: 'onLoadMoreTurns',
                                    text   : 'Load more turns'
                                }
                            }
                        },
                        inspector: {
                            module     : TurnInspector,
                            [mergeFrom]: 'inspectorConfig',
                            bind       : {
                                isEmptyStore: data => data.isEmptyStore,
                                store       : 'stores.turns',
                                turnId      : data => data.selectedTurnId
                            },
                            cls: ['mc-pane', 'mc-inspector-zone'],
                            tag: 'section'
                        }
                    }
                }
            }
        },
        /**
         * Optional config override merged into the left session rail via `[mergeFrom]`.
         * @member {Object|null} leftRailConfig_=null
         * @reactive
         */
        leftRailConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Configuration merged into the `Neo.form.field.Search` field via `[mergeFrom]`.
         * Subclasses override properties such as `placeholderText` declaratively here.
         * @member {Object} searchFieldConfig_
         * @reactive
         */
        searchFieldConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : {
                placeholderText: 'Search FTS5 memories…'
            }
        },
        /**
         * Optional config override merged into `SessionList` via `[mergeFrom]`.
         * @member {Object|null} sessionListConfig_=null
         * @reactive
         */
        sessionListConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * @member {Neo.state.Provider} stateProvider=ViewportStateProvider
         * @reactive
         */
        stateProvider: ViewportStateProvider,
        /**
         * Optional config override merged into the center timeline container via `[mergeFrom]`.
         * @member {Object|null} timelineConfig_=null
         * @reactive
         */
        timelineConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        },
        /**
         * Optional config override merged into `TurnList` via `[mergeFrom]`.
         * @member {Object|null} turnListConfig_=null
         * @reactive
         */
        turnListConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        }
    }
}

export default Neo.setupClass(Viewport);
