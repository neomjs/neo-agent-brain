import Button              from '../../../../../node_modules/neo.mjs/src/button/Base.mjs';
import ComponentController from '../../../../../node_modules/neo.mjs/src/controller/Component.mjs';
import Neo                 from '../../../../../node_modules/neo.mjs/src/Neo.mjs';

const SESSIONS_PAGE_SIZE = 200;
const TURNS_PAGE_SIZE    = 100;
const VALID_FACETS       = ['all', 'decisions', 'failures', 'artifacts'];

/**
 * @summary View controller for the standalone Memory Core Timeline & Search Explorer.
 *
 * Writes filter and selection state solely to {@link MemoryCoreExplorer.ViewportStateProvider},
 * coalesces rapid filter/search updates via `static delayable` buffering, queries `/api/search`
 * with every active filter combined, and guards stale/teardown responses with `AbortController`.
 *
 * @class MemoryCoreExplorer.ViewportController
 * @extends Neo.controller.Component
 */
class ViewportController extends ComponentController {
    /**
     * Buffers interactive turns reloads so rapid typing and multi-filter resets coalesce cleanly.
     * @member {Object} delayable
     * @static
     */
    static delayable = {
        queueLoadTurns: {
            type : 'buffer',
            timer: 120
        }
    }

    static config = {
        /**
         * Bearer token captured once from `?token=` on boot (or tab `sessionStorage` on reload).
         * @member {String|null} authToken_=null
         * @reactive
         */
        authToken_: null,
        /**
         * True triggers initial `/api/stats`, `/api/sessions`, and `/api/search` loads on mount.
         * @member {Boolean} autoLoad=true
         */
        autoLoad: true,
        /**
         * @member {String} className='MemoryCoreExplorer.ViewportController'
         * @protected
         */
        className: 'MemoryCoreExplorer.ViewportController'
    }

    /**
     * Active `AbortController` instances keyed by request lane (`stats`, `sessions`, `turns`).
     * @member {Object<String,(AbortController|null)>} inFlight
     * @protected
     */
    inFlight = null
    /**
     * Cached harness button keys currently materialized inside the left-rail harness toolbar.
     * @member {String[]} renderedHarnessKeys
     * @protected
     */
    renderedHarnessKeys = null
    /**
     * True while a filter/search change has a buffered fresh turns reload queued before `loadTurns()` starts.
     * @member {Boolean} turnsReloadQueued=false
     * @protected
     */
    turnsReloadQueued = false

    /**
     * @summary Initializes per-lane abort-controller and harness-button registries.
     * @param {Object} config
     */
    construct(config) {
        let me = this;

        me.inFlight            = {stats: null, sessions: null, turns: null};
        me.renderedHarnessKeys = ['all'];
        me.turnsReloadQueued   = false;

        super.construct(config)
    }

    /**
     * @summary Aborts any active request on `lane`.
     * @param {String} lane
     * @protected
     */
    abortLane(lane) {
        let me         = this,
            controller = me.inFlight?.[lane];

        if (controller) {
            me.inFlight[lane] = null;
            try {
                controller.abort()
            } catch {}
        }
    }

    /**
     * @summary Builds an `/api/*` request URL with non-empty query parameters.
     * @param {String} endpoint
     * @param {Object} [params={}]
     * @returns {String}
     * @protected
     */
    buildApiUrl(endpoint, params = {}) {
        let searchParams = new URLSearchParams();

        for (const [key, value] of Object.entries(params)) {
            if (value !== undefined && value !== null && String(value).length > 0) {
                searchParams.set(key, String(value))
            }
        }

        let query = searchParams.toString();
        return `${endpoint}${query ? `?${query}` : ''}`
    }

    /**
     * @summary Aborts all in-flight fetches before teardown; `super.destroy()` cancels buffered loads.
     * @param {...*} args
     * @override
     */
    destroy(...args) {
        let me = this;

        me.turnsReloadQueued = false;

        if (me.inFlight) {
            for (const lane of Object.keys(me.inFlight)) {
                me.abortLane(lane)
            }
        }

        super.destroy(...args)
    }

    /**
     * @summary Executes an authenticated `GET` JSON request on `lane`, aborting any prior in-flight
     * request on that lane, dropping late or post-destroy responses via `signal.aborted`, and scoping
     * error state to `laneErrors.<lane>` so one lane's success never clears another lane's failure.
     * @param {String}   lane
     * @param {String}   endpoint
     * @param {Object}   [params={}]
     * @param {Object}   [options={}]
     * @param {Function} [options.onError] Invoked only on non-aborted failures while this request is still active
     * @returns {Promise<Object|null>}
     * @protected
     */
    async fetchLane(lane, endpoint, params = {}, options = {}) {
        let me = this;

        me.abortLane(lane);

        let controller = new AbortController(),
            headers    = {Accept: 'application/json'},
            url        = me.buildApiUrl(endpoint, params);

        me.inFlight[lane] = controller;

        if (me.authToken) {
            headers.Authorization = `Bearer ${me.authToken}`
        }

        try {
            let response = await globalThis.fetch(url, {
                method: 'GET',
                headers,
                signal: controller.signal
            });

            if (controller.signal.aborted || me.isDestroyed || me.component?.isDestroyed) {
                return null
            }

            if (!response || !response.ok) {
                let status = response ? response.status : 'network';
                throw new Error(`Memory Core API request failed (${status}) for ${endpoint}`)
            }

            let payload = await response.json();

            if (controller.signal.aborted || me.isDestroyed || me.component?.isDestroyed) {
                return null
            }

            me.setState({[`laneErrors.${lane}`]: null});

            return payload
        } catch (error) {
            if (controller.signal.aborted || error?.name === 'AbortError' || me.isDestroyed || me.component?.isDestroyed) {
                return null
            }

            me.setState({[`laneErrors.${lane}`]: error?.message || String(error)});

            if (!me.isDestroyed && !me.component?.isDestroyed && me.inFlight?.[lane] === controller) {
                options.onError?.(error)
            }

            return null
        } finally {
            if (me.inFlight?.[lane] === controller) {
                me.inFlight[lane] = null
            }
        }
    }

    /**
     * @summary Captures `?token=` once on boot, strips it via `AuthToken` addon / `history.replaceState`,
     * and falls back to tab `sessionStorage` on reload.
     * @returns {Promise<String|null>}
     */
    async initAuthToken() {
        let me    = this,
            token = me.authToken;

        if (!token) {
            let search = Neo.config?.url?.search || globalThis.location?.search || '';
            if (search) {
                try {
                    token = new URLSearchParams(search).get('token') || null
                } catch {}
            }
        }

        let addon = Neo.main?.addon?.AuthToken;
        if (addon) {
            try {
                let result = await addon.stripUrlToken();
                if (!token && result?.token) {
                    token = result.token
                }
            } catch {}

            if (!token) {
                try {
                    token = await addon.readSessionToken()
                } catch {}
            }
        }

        if (!me.isDestroyed && token && me.authToken !== token) {
            me.authToken = token
        }

        return me.authToken
    }

    /**
     * @summary Cancels any in-flight turns append and marks a fresh buffered turns reload pending.
     * @protected
     */
    scheduleTurnsReload() {
        let me = this;

        me.cancelPendingTurnAppend();
        me.turnsReloadQueued = true;
        me.queueLoadTurns()
    }

    /**
     * @summary Builds `/api/sessions` query parameters from the current provider filters.
     * @param {Number} [offset=0]
     * @returns {Object}
     * @protected
     */
    getSessionQueryParams(offset = 0) {
        let activeHarness = this.getState('activeHarness');

        return {
            harness: activeHarness && activeHarness !== 'all' ? activeHarness : undefined,
            limit  : SESSIONS_PAGE_SIZE,
            offset : offset > 0 ? offset : undefined
        }
    }

    /**
     * @summary Builds `/api/search` query parameters combining every active provider filter.
     * @param {Number} [offset=0]
     * @returns {Object}
     * @protected
     */
    getTurnQueryParams(offset = 0) {
        let me            = this,
            activeFacet   = me.getState('activeFacet'),
            activeHarness = me.getState('activeHarness'),
            searchQuery   = me.getState('searchQuery'),
            sessionId     = me.getState('selectedSessionId'),
            sessionWs     = me.getState('selectedSessionWorkspace');

        return {
            facet    : activeFacet   && activeFacet   !== 'all' ? activeFacet   : undefined,
            harness  : activeHarness && activeHarness !== 'all' ? activeHarness : undefined,
            limit    : TURNS_PAGE_SIZE,
            offset   : offset > 0 ? offset : undefined,
            q        : searchQuery || undefined,
            session  : sessionId   || undefined,
            workspace: sessionId && sessionWs ? sessionWs : undefined
        }
    }

    /**
     * @summary Normalizes `/api/sessions` rows with composite `(workspace, sessionId)` keys.
     * @param {Object[]} [sessions]
     * @returns {Object[]}
     * @protected
     */
    mapSessionRows(sessions) {
        return (Array.isArray(sessions) ? sessions : []).map(item => ({
            ...item,
            id: `${item.workspace || ''}\0${item.sessionId || ''}`
        }))
    }

    /**
     * @summary Loads `/api/stats`, `/api/sessions`, and initial `/api/search` concurrently after token boot.
     * @returns {Promise<void>}
     */
    async loadInitialData() {
        let me = this;

        await me.initAuthToken();

        if (me.isDestroyed || me.component?.isDestroyed) {
            return
        }

        me.setState({
            isLoading            : true,
            isLoadingMoreSessions: false,
            isLoadingMoreTurns   : false,
            laneErrors           : {
                sessions: null,
                stats   : null,
                turns   : null
            }
        });

        await Promise.all([
            me.loadStats(),
            me.loadSessions(),
            me.loadTurns()
        ]);

        if (!me.isDestroyed && !me.component?.isDestroyed) {
            me.setState({isLoading: false})
        }
    }

    /**
     * @summary Aborts any in-flight turns page append synchronously when a filter changes.
     * @protected
     */
    cancelPendingTurnAppend() {
        let me = this;

        if (me.getState('isLoadingMoreTurns')) {
            me.abortLane('turns');
            me.setState({isLoadingMoreTurns: false})
        }
    }

    /**
     * @summary Appends the next page of session summaries from `/api/sessions` using `offset = store.getCount()`.
     * Ignores triggers while a sessions request is already in flight and clamps paging when a page adds no new rows.
     * @returns {Promise<Object|null>}
     */
    async loadMoreSessions() {
        let me            = this,
            sessionsStore = me.getStore('sessions');

        if (
            !sessionsStore
            || me.inFlight?.sessions
            || me.getState('isLoading')
            || me.getState('isLoadingMoreSessions')
            || !me.getState('hasMoreSessions')
        ) {
            return null
        }

        let offset = sessionsStore.getCount();
        me.setState({isLoadingMoreSessions: true});

        try {
            let payload = await me.fetchLane('sessions', '/api/sessions', me.getSessionQueryParams(offset));

            if (!payload) {
                return null
            }

            let rows = me.mapSessionRows(payload.sessions);
            if (rows.length > 0) {
                sessionsStore.add(rows)
            }

            let visible = sessionsStore.getCount(),
                matched = visible === offset ? visible : Math.max(Number(payload.total) || 0, visible);

            me.setState({
                matchedSessionCount: matched,
                visibleSessionCount: visible
            });

            me.syncSessionListSelection();
            return payload
        } finally {
            if (!me.isDestroyed && !me.component?.isDestroyed) {
                me.setState({isLoadingMoreSessions: false})
            }
        }
    }

    /**
     * @summary Appends the next page of turns from `/api/search` using `offset = store.getCount()`,
     * preserving active filters, current `selectedTurnId`, and inspector state. Ignores triggers while a
     * turns request or buffered filter reload is pending and clamps paging when a page adds no new rows.
     * @returns {Promise<Object|null>}
     */
    async loadMoreTurns() {
        let me         = this,
            turnsStore = me.getStore('turns');

        if (
            !turnsStore
            || me.inFlight?.turns
            || me.turnsReloadQueued
            || me.getState('isLoading')
            || me.getState('isLoadingMoreTurns')
            || !me.getState('hasMoreTurns')
        ) {
            return null
        }

        let offset = turnsStore.getCount();
        me.setState({isLoadingMoreTurns: true});

        try {
            let payload = await me.fetchLane('turns', '/api/search', me.getTurnQueryParams(offset));

            if (!payload) {
                return null
            }

            let rows = Array.isArray(payload.results) ? payload.results : [];
            if (rows.length > 0) {
                turnsStore.add(rows)
            }

            let visible = turnsStore.getCount(),
                matched = visible === offset ? visible : Math.max(Number(payload.total) || 0, visible);

            me.setState({
                matchedTurnCount: matched,
                visibleTurnCount: visible
            });

            if (!me.getState('selectedTurnId') && visible > 0) {
                me.syncTurnSelectionAfterLoad()
            }

            return payload
        } finally {
            if (!me.isDestroyed && !me.component?.isDestroyed) {
                me.setState({isLoadingMoreTurns: false})
            }
        }
    }

    /**
     * @summary Loads session summaries from `/api/sessions` into the Provider's `sessions` store.
     * On a non-aborted failure, clears the sessions store and zeroes its counts so stale rows from
     * a previous filter cannot be appended to; an aborted load leaves existing state untouched.
     * @returns {Promise<Object|null>}
     */
    async loadSessions() {
        let me = this;

        me.setState({isLoadingMoreSessions: false});

        let payload = await me.fetchLane('sessions', '/api/sessions', me.getSessionQueryParams(0), {
            onError: () => {
                let sessionsStore = me.getStore('sessions');

                if (sessionsStore) {
                    sessionsStore.data = []
                }

                me.setState({
                    matchedSessionCount: 0,
                    visibleSessionCount: 0
                });

                me.syncSessionListSelection()
            }
        });

        if (!payload) {
            return null
        }

        let rows          = me.mapSessionRows(payload.sessions),
            sessionsStore = me.getStore('sessions');

        if (sessionsStore) {
            sessionsStore.data = rows
        }

        me.setState({
            matchedSessionCount: Number(payload.total) || rows.length,
            visibleSessionCount: rows.length
        });

        me.syncSessionListSelection();
        return payload
    }

    /**
     * @summary Loads store summary counts and harness breakdown from `/api/stats`.
     * @returns {Promise<Object|null>}
     */
    async loadStats() {
        let me      = this,
            payload = await me.fetchLane('stats', '/api/stats');

        if (!payload) {
            return null
        }

        let byHarness = payload.byHarness && typeof payload.byHarness === 'object' ? payload.byHarness : {},
            byFacet   = payload.byFacet   && typeof payload.byFacet   === 'object'
                ? payload.byFacet
                : {decisions: 0, failures: 0, artifacts: 0};

        me.setState({
            byFacet,
            byHarness,
            totalSessions: Number(payload.totalSessions) || 0,
            totalTurns   : Number(payload.totalTurns)    || 0
        });

        me.syncHarnessButtons(byHarness);
        return payload
    }

    /**
     * @summary Loads newest-first or FTS5-ranked turns from `/api/search` combining every active filter
     * (session, workspace, harness, facet, and query) in one route. On a non-aborted failure, clears
     * the turns store and zeroes its counts so stale rows from a previous filter cannot be appended to;
     * an aborted load leaves existing state untouched.
     * @returns {Promise<Object|null>}
     */
    async loadTurns() {
        let me = this;

        me.turnsReloadQueued = false;
        me.queueLoadTurns?.cancel?.();
        me.setState({isLoadingMoreTurns: false});

        let searchQuery = me.getState('searchQuery'),
            payload     = await me.fetchLane('turns', '/api/search', me.getTurnQueryParams(0), {
                onError: () => {
                    let turnsStore = me.getStore('turns');

                    if (turnsStore) {
                        turnsStore.data = []
                    }

                    me.setState({
                        matchedTurnCount: 0,
                        visibleTurnCount: 0
                    });

                    me.syncTurnSelectionAfterLoad()
                }
            });

        if (!payload) {
            return null
        }

        let rows       = Array.isArray(payload.results) ? payload.results : [],
            turnsStore = me.getStore('turns');

        if (turnsStore) {
            turnsStore.data = rows
        }

        me.setState({
            matchedTurnCount: Number(payload.total) || rows.length,
            retrievalMode   : payload.retrievalMode || (searchQuery ? 'lexical-fts5' : 'chronological'),
            visibleTurnCount: rows.length
        });

        me.syncTurnSelectionAfterLoad();
        return payload
    }

    /**
     * @summary Starts initial hydration once the Viewport and its references are constructed.
     */
    onComponentConstructed() {
        let me = this;

        super.onComponentConstructed();

        if (me.autoLoad) {
            me.loadInitialData()
        }
    }

    /**
     * @summary Declarative button handler updating `activeFacet` in the state provider.
     * @param {Object} data
     */
    onFacetFilter(data) {
        let me         = this,
            normalized = String(data?.component?.facetKey ?? 'all').trim().toLowerCase(),
            facetKey   = VALID_FACETS.includes(normalized) ? normalized : 'all';

        if (facetKey === me.getState('activeFacet')) {
            return
        }

        me.setState({activeFacet: facetKey});
        me.scheduleTurnsReload()
    }

    /**
     * @summary Declarative button handler updating `activeHarness` while preserving any chosen session.
     * @param {Object} data
     */
    onHarnessFilter(data) {
        let me         = this,
            normalized = String(data?.component?.harnessKey ?? 'all').trim(),
            harnessKey = normalized.length > 0 ? normalized : 'all';

        if (harnessKey === me.getState('activeHarness')) {
            return
        }

        me.setState({activeHarness: harnessKey});
        me.loadSessions();
        me.scheduleTurnsReload()
    }

    /**
     * @summary Declarative button handler resetting all search, harness, facet, and session filters.
     */
    onResetFilters() {
        let me          = this,
            searchField = me.getReference('searchField'),
            sessionList = me.getReference('sessionList');

        me.setState({
            activeFacet             : 'all',
            activeHarness           : 'all',
            searchQuery             : '',
            selectedSessionId       : null,
            selectedSessionWorkspace: null,
            selectedTurnId          : null
        });

        if (searchField && searchField.value) {
            searchField.value = ''
        }

        sessionList?.selectionModel?.deselectAll();
        me.loadSessions();
        me.scheduleTurnsReload()
    }

    /**
     * @summary Declarative `Neo.form.field.Search` `change` listener writing `searchQuery` to the provider.
     * @param {Object} data
     */
    onSearchChange(data) {
        let me    = this,
            query = typeof data?.value === 'string' ? data.value.trim() : '';

        if (query === me.getState('searchQuery')) {
            return
        }

        me.setState({searchQuery: query});
        me.scheduleTurnsReload()
    }

    /**
     * @summary Declarative `SessionList` `select` listener writing the active session to the provider.
     * @param {Object} data
     */
    onSessionSelect(data) {
        let me     = this,
            record = data?.record || data?.records?.[0] || null;

        if (!record) {
            return
        }

        let workspace = record.workspace || null;
        if (
            record.sessionId === me.getState('selectedSessionId')
            && workspace === me.getState('selectedSessionWorkspace')
        ) {
            return
        }

        me.setState({
            selectedSessionId       : record.sessionId,
            selectedSessionWorkspace: workspace
        });
        me.scheduleTurnsReload()
    }

    /**
     * @summary Declarative `TurnList` `select` listener writing `selectedTurnId` to the provider.
     * @param {Object} data
     */
    onTurnSelect(data) {
        let me     = this,
            record = data?.record || data?.records?.[0] || null;

        if (record && record.id !== me.getState('selectedTurnId')) {
            me.setState({selectedTurnId: record.id})
        }
    }

    /**
     * @summary Buffered turns reload entry point configured via {@link #delayable}.
     * @protected
     */
    queueLoadTurns() {
        this.loadTurns()
    }

    /**
     * @summary Synchronizes harness filter buttons inside the left rail when discovered harnesses change.
     * @param {Object<String,Number>} byHarness
     * @protected
     */
    syncHarnessButtons(byHarness) {
        let me      = this,
            toolbar = me.getReference('harnessToolbar');

        if (!toolbar || toolbar.isDestroyed) {
            return
        }

        let discovered = Object.keys(byHarness || {}).sort(),
            nextKeys   = ['all', ...discovered],
            changed    = nextKeys.length !== me.renderedHarnessKeys.length
                || nextKeys.some((key, index) => key !== me.renderedHarnessKeys[index]);

        if (!changed) {
            for (const item of toolbar.items || []) {
                let key = item.harnessKey;
                if (key && key !== 'all') {
                    item.text = `${key} (${byHarness[key] ?? 0})`
                }
            }
            return
        }

        me.renderedHarnessKeys = nextKeys;
        toolbar.removeAll();
        toolbar.add(nextKeys.map(key => ({
            module    : Button,
            bind      : {pressed: data => data.activeHarness === key},
            handler   : 'onHarnessFilter',
            harnessKey: key,
            text      : key === 'all' ? 'All' : `${key} (${byHarness[key] ?? 0})`
        })))
    }

    /**
     * @summary Keeps `SessionList`'s selection model aligned with the provider's selected session.
     * @protected
     */
    syncSessionListSelection() {
        let me            = this,
            sessionList   = me.getReference('sessionList'),
            sessionsStore = me.getStore('sessions'),
            sessionId     = me.getState('selectedSessionId'),
            sessionWs     = me.getState('selectedSessionWorkspace');

        if (!sessionList || !sessionsStore) {
            return
        }

        if (!sessionId) {
            sessionList.selectionModel?.deselectAll();
            return
        }

        let match = sessionsStore.get(`${sessionWs || ''}\0${sessionId}`);
        if (match) {
            sessionList.selectionModel?.select(match)
        } else {
            sessionList.selectionModel?.deselectAll()
        }
    }

    /**
     * @summary Aligns `TurnList`'s selection model and `selectedTurnId` after a turns load settles.
     * @protected
     */
    syncTurnSelectionAfterLoad() {
        let me         = this,
            turnList   = me.getReference('turnList'),
            turnsStore = me.getStore('turns');

        if (!turnsStore) {
            return
        }

        let currentId = me.getState('selectedTurnId'),
            target    = currentId ? turnsStore.get(currentId) : null;

        if (!target && turnsStore.getCount() > 0) {
            target = turnsStore.getAt(0)
        }

        if (!target) {
            turnList?.selectionModel?.deselectAll();
            me.setState({selectedTurnId: null});
            return
        }

        turnList?.selectionModel?.select(target);
        me.setState({selectedTurnId: target.id})
    }
}

export default Neo.setupClass(ViewportController);
