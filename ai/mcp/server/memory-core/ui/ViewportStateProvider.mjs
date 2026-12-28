import Neo           from '../../../../../node_modules/neo.mjs/src/Neo.mjs';
import Provider      from '../../../../../node_modules/neo.mjs/src/state/Provider.mjs';
import SessionsStore from './store/Sessions.mjs';
import TurnsStore    from './store/Turns.mjs';

/**
 * @summary Root state provider owning shared explorer filters, truncation counts, selection
 * snapshots, and the `sessions` and `turns` stores bound by `SessionList`, `TurnList`, and
 * `TurnInspector`.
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
            activeFacet          : 'all',
            activeHarness        : 'all',
            byFacet              : {decisions: 0, failures: 0, artifacts: 0},
            byHarness            : {},
            isLoading            : true,
            isLoadingMoreSessions: false,
            isLoadingMoreTurns   : false,
            laneErrors           : {
                sessions: null,
                stats   : null,
                turns   : null
            },
            matchedSessionCount     : 0,
            matchedTurnCount        : 0,
            retrievalMode           : 'chronological',
            searchQuery             : '',
            selectedSessionId       : null,
            selectedSessionWorkspace: null,
            selectedTurnId          : null,
            totalSessions           : 0,
            totalTurns              : 0,
            visibleSessionCount     : 0,
            visibleTurnCount        : 0
        },
        /**
         * @member {Object} formulas
         * @reactive
         */
        formulas: {
            errorMessage: data => {
                let {sessions, stats, turns} = data.laneErrors || {};

                return sessions || turns || stats || null
            },
            hasActiveFilters: data => Boolean(
                data.searchQuery
                || data.activeHarness !== 'all'
                || data.activeFacet !== 'all'
                || data.selectedSessionId
            ),
            hasMoreSessions: data => !data.isLoading
                && (Number(data.visibleSessionCount) || 0) < (Number(data.matchedSessionCount) || 0),
            hasMoreTurns: data => !data.isLoading
                && (Number(data.visibleTurnCount) || 0) < (Number(data.matchedTurnCount) || 0),
            isEmptyStore         : data => !data.isLoading && data.totalTurns === 0,
            loadMoreSessionsLabel: data => {
                let remaining = Math.max(0, (Number(data.matchedSessionCount) || 0) - (Number(data.visibleSessionCount) || 0));

                return remaining > 0 ? `Load more sessions (${remaining} remaining)` : 'Load more sessions'
            },
            loadMoreTurnsLabel: data => {
                let remaining = Math.max(0, (Number(data.matchedTurnCount) || 0) - (Number(data.visibleTurnCount) || 0));

                return remaining > 0 ? `Load more turns (${remaining} remaining)` : 'Load more turns'
            },
            sessionsCountLabel: data => {
                if (data.isLoading) {
                    return ''
                }

                let visible = Number(data.visibleSessionCount) || 0,
                    matched = Number(data.matchedSessionCount) || 0;

                if (matched > visible) {
                    return `${visible} of ${matched} sessions`
                }

                return `${matched} ${matched === 1 ? 'session' : 'sessions'}`
            },
            statusSummary: data => {
                if (data.isLoading) {
                    return 'Loading local memories…'
                }
                if (data.totalTurns === 0) {
                    return '0 sessions · 0 turns'
                }

                let sessionWord = data.totalSessions === 1 ? 'session' : 'sessions',
                    turnWord    = data.totalTurns === 1 ? 'turn' : 'turns',
                    parts       = [
                        `${data.totalSessions} ${sessionWord}`,
                        `${data.totalTurns} ${turnWord}`
                    ];

                if (data.selectedSessionId) {
                    parts.push(data.selectedSessionId)
                }

                if (data.retrievalMode === 'lexical-fts5') {
                    let ftsLabel = data.matchedTurnCount > data.visibleTurnCount
                        ? `FTS5 (${data.visibleTurnCount} of ${data.matchedTurnCount})`
                        : `FTS5 (${data.visibleTurnCount})`;
                    parts.push(ftsLabel)
                }

                return parts.join(' · ')
            },
            turnsCountLabel: data => {
                if (data.isLoading) {
                    return ''
                }

                let visible = Number(data.visibleTurnCount) || 0,
                    matched = Number(data.matchedTurnCount) || 0;

                if (matched > visible) {
                    return `${visible} of ${matched} turns`
                }

                return `${matched} ${matched === 1 ? 'turn' : 'turns'}`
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
