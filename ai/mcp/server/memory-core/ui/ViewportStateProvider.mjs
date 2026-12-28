import Neo           from '../../../../../node_modules/neo.mjs/src/Neo.mjs';
import Provider      from '../../../../../node_modules/neo.mjs/src/state/Provider.mjs';
import SessionsStore from './store/Sessions.mjs';
import TurnsStore    from './store/Turns.mjs';

/**
 * @summary Root state provider owning shared explorer filters, counts, selection snapshots,
 * and the `sessions` and `turns` stores bound by `SessionList` and `TurnList`.
 *
 * @class MemoryCoreExplorer.ViewportStateProvider
 * @extends Neo.state.Provider
 */
class ViewportStateProvider extends Provider {
    static config = {
        /**
         * @member {String} className='MemoryCoreExplorer.ViewportStateProvider'
         * @protected
         */
        className: 'MemoryCoreExplorer.ViewportStateProvider',
        /**
         * @member {Object} data
         * @reactive
         */
        data: {
            activeFacet             : 'all',
            activeHarness           : 'all',
            byFacet                 : {decisions: 0, failures: 0, artifacts: 0},
            byHarness               : {},
            errorMessage            : null,
            isLoading               : true,
            retrievalMode           : 'chronological',
            searchQuery             : '',
            selectedSessionId       : null,
            selectedSessionWorkspace: null,
            selectedTurnId          : null,
            totalSessions           : 0,
            totalTurns              : 0,
            turnsRevision           : 0,
            visibleTurnCount        : 0
        },
        /**
         * @member {Object} formulas
         * @reactive
         */
        formulas: {
            hasActiveFilters: data => Boolean(
                data.searchQuery
                || data.activeHarness !== 'all'
                || data.activeFacet !== 'all'
                || data.selectedSessionId
            ),
            isEmptyStore: data => !data.isLoading && data.totalTurns === 0,
            statusSummary: data => {
                if (data.isLoading) {
                    return 'Loading local memories…'
                }
                if (data.totalTurns === 0) {
                    return '0 sessions · 0 turns'
                }
                let sessionWord = data.totalSessions === 1 ? 'session' : 'sessions',
                    turnWord    = data.totalTurns === 1 ? 'turn' : 'turns',
                    modeSuffix  = data.retrievalMode === 'lexical-fts5'
                        ? ` · FTS5 (${data.visibleTurnCount})`
                        : (data.selectedSessionId ? ` · ${data.selectedSessionId}` : '');

                return `${data.totalSessions} ${sessionWord} · ${data.totalTurns} ${turnWord}${modeSuffix}`
            }
        },
        /**
         * @member {Object} stores
         * @reactive
         */
        stores: {
            sessions: {
                module: SessionsStore
            },
            turns: {
                module: TurnsStore
            }
        }
    }
}

export default Neo.setupClass(ViewportStateProvider);
