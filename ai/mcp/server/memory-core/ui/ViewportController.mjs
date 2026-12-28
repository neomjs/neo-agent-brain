import Button              from '../../../../../node_modules/neo.mjs/src/button/Base.mjs';
import ComponentController from '../../../../../node_modules/neo.mjs/src/controller/Component.mjs';
import Neo                 from '../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary View controller for the standalone Memory Core Timeline & Search Explorer.
 *
 * Manages token capture + URL stripping, authenticated `/api/*` requests (`Authorization: Bearer`),
 * reactive filter configs (`activeHarness_`, `activeFacet_`, `searchQuery_`, `selectedTurnId_`),
 * monotone request-sequence + `AbortController` race guards, and clean teardown while requests
 * are in flight.
 *
 * @class MemoryCoreExplorer.ViewportController
 * @extends Neo.controller.Component
 */
class ViewportController extends ComponentController {
    static config = {
        /**
         * Active structured facet filter (`'all'`, `'decisions'`, `'failures'`, or `'artifacts'`).
         * @member {String} activeFacet_='all'
         * @reactive
         */
        activeFacet_: 'all',
        /**
         * Active harness filter (`'all'` or a specific harness name such as `'claude-code'`).
         * @member {String} activeHarness_='all'
         * @reactive
         */
        activeHarness_: 'all',
        /**
         * Optional API origin prefix (empty string uses same-origin `/api/*` routes).
         * @member {String} apiBaseUrl_=''
         * @reactive
         */
        apiBaseUrl_: '',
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
        className: 'MemoryCoreExplorer.ViewportController',
        /**
         * Optional injectable `fetch` implementation for deterministic race/teardown tests.
         * @member {Function|null} fetchImpl_=null
         * @reactive
         */
        fetchImpl_: null,
        /**
         * Active FTS5 search query string driven by `Neo.form.field.Search`'s `change` listener.
         * @member {String} searchQuery_=''
         * @reactive
         */
        searchQuery_: '',
        /**
         * Active session ID selected from `SessionList`, or `null` for cross-session timeline.
         * @member {String|null} selectedSessionId_=null
         * @reactive
         */
        selectedSessionId_: null,
        /**
         * Workspace key paired with {@link #selectedSessionId_} so cross-workspace sessions stay distinct.
         * @member {String|null} selectedSessionWorkspace_=null
         * @reactive
         */
        selectedSessionWorkspace_: null,
        /**
         * Active turn record ID currently inspected in `TurnInspector`, or `null`.
         * @member {String|null} selectedTurnId_=null
         * @reactive
         */
        selectedTurnId_: null
    }

    /**
     * Suppresses per-setter refresh fan-out while {@link #onResetFilters} applies a batched reset.
     * @member {Boolean} batchingFilterReset=false
     * @protected
     */
    batchingFilterReset = false
    /**
     * Active `AbortController` instances keyed by request lane (`stats`, `sessions`, `turns`).
     * @member {Object<String,(AbortController|null)>} inFlightControllers
     * @protected
     */
    inFlightControllers = null
    /**
     * Cached harness button keys currently materialized inside the left-rail harness toolbar.
     * @member {String[]} renderedHarnessKeys
     * @protected
     */
    renderedHarnessKeys = null
    /**
     * Monotone request sequence counters keyed by lane (`stats`, `sessions`, `turns`).
     * @member {Object<String,Number>} requestSeqs
     * @protected
     */
    requestSeqs = null
    /**
     * Monotone counter bumped whenever `stores.turns` reloads so bound views refresh same-ID turns.
     * @member {Number} turnsRevision=0
     * @protected
     */
    turnsRevision = 0

    /**
     * @summary Initializes per-lane request sequence and abort-controller registries.
     * @param {Object} config
     */
    construct(config) {
        let me = this;

        me.inFlightControllers = {stats: null, sessions: null, turns: null};
        me.renderedHarnessKeys = ['all'];
        me.requestSeqs         = {stats: 0, sessions: 0, turns: 0};

        super.construct(config)
    }

    /**
     * @summary Cancels all in-flight lane requests and invalidates sequence tokens before teardown.
     * @param {String} lane
     * @protected
     */
    abortLane(lane) {
        let me         = this,
            controller = me.inFlightControllers?.[lane];

        if (controller) {
            me.inFlightControllers[lane] = null;
            try {
                controller.abort()
            } catch {}
        }
    }

    /**
     * @summary Reacts to `activeFacet` changes by syncing provider state and refreshing turns.
     * @param {String} value
     * @param {String} oldValue
     * @protected
     */
    afterSetActiveFacet(value, oldValue) {
        let me = this;

        if (oldValue === undefined || me.isDestroyed) {
            return
        }

        me.setState({activeFacet: value});

        if (!me.batchingFilterReset) {
            me.loadTurns()
        }
    }

    /**
     * @summary Reacts to `activeHarness` changes by syncing provider state and refreshing sessions and turns.
     * @param {String} value
     * @param {String} oldValue
     * @protected
     */
    afterSetActiveHarness(value, oldValue) {
        let me = this;

        if (oldValue === undefined || me.isDestroyed) {
            return
        }

        me.setState({activeHarness: value});

        if (!me.batchingFilterReset) {
            me.loadSessions();
            me.loadTurns()
        }
    }

    /**
     * @summary Reacts to `searchQuery` changes by syncing provider state and running live FTS5 / timeline reload.
     * @param {String} value
     * @param {String} oldValue
     * @protected
     */
    afterSetSearchQuery(value, oldValue) {
        let me = this;

        if (oldValue === undefined || me.isDestroyed) {
            return
        }

        me.setState({searchQuery: value});

        if (!me.batchingFilterReset) {
            me.loadTurns()
        }
    }

    /**
     * @summary Reacts to `selectedSessionId` changes by syncing provider state and loading session or global turns.
     * @param {String|null} value
     * @param {String|null} oldValue
     * @protected
     */
    afterSetSelectedSessionId(value, oldValue) {
        let me = this;

        if (oldValue === undefined || me.isDestroyed) {
            return
        }

        me.setState({
            selectedSessionId       : value,
            selectedSessionWorkspace: value ? me.selectedSessionWorkspace : null
        });

        if (!me.batchingFilterReset) {
            me.loadTurns()
        }
    }

    /**
     * @summary Reacts to `selectedTurnId` changes by publishing the active turn ID to `ViewportStateProvider`.
     * @param {String|null} value
     * @param {String|null} oldValue
     * @protected
     */
    afterSetSelectedTurnId(value, oldValue) {
        let me = this;

        if (oldValue === undefined || me.isDestroyed) {
            return
        }

        let turnsStore = me.getStore('turns'),
            record     = value ? turnsStore?.get(value) : null;

        me.setState({
            selectedTurnId: record ? record.id : null
        })
    }

    /**
     * @summary Normalizes `activeFacet_` to one of `'all'`, `'decisions'`, `'failures'`, or `'artifacts'`.
     * @param {*} value
     * @returns {String}
     * @protected
     */
    beforeSetActiveFacet(value) {
        let normalized = String(value ?? 'all').trim().toLowerCase();
        return ['all', 'decisions', 'failures', 'artifacts'].includes(normalized) ? normalized : 'all'
    }

    /**
     * @summary Normalizes `activeHarness_` to `'all'` or a trimmed harness identifier.
     * @param {*} value
     * @returns {String}
     * @protected
     */
    beforeSetActiveHarness(value) {
        let normalized = String(value ?? 'all').trim();
        return normalized.length > 0 ? normalized : 'all'
    }

    /**
     * @summary Normalizes `searchQuery_` to a trimmed string (never `null` or `undefined`).
     * @param {*} value
     * @returns {String}
     * @protected
     */
    beforeSetSearchQuery(value) {
        return typeof value === 'string' ? value.trim() : ''
    }

    /**
     * @summary Begins a new guarded request for `lane`, aborting any prior in-flight request on that lane.
     * @param {String} lane
     * @returns {{controller: (AbortController|null), seq: Number}}
     * @protected
     */
    beginLaneRequest(lane) {
        let me = this;

        me.abortLane(lane);

        let seq        = ++me.requestSeqs[lane],
            Controller = globalThis.AbortController,
            controller = typeof Controller === 'function' ? new Controller() : null;

        me.inFlightControllers[lane] = controller;

        return {controller, seq}
    }

    /**
     * @summary Builds an authenticated `/api/*` request URL with non-empty query parameters.
     * @param {Object} options
     * @param {String} options.endpoint API pathname (e.g. `'/api/search'`).
     * @param {Object} [options.params={}] Key-value query parameters.
     * @returns {String}
     * @protected
     */
    buildApiUrl({endpoint, params = {}}) {
        let searchParams = new URLSearchParams();

        for (const [key, rawValue] of Object.entries(params)) {
            if (rawValue !== undefined && rawValue !== null && String(rawValue).length > 0) {
                searchParams.set(key, String(rawValue))
            }
        }

        let query = searchParams.toString();
        return `${this.apiBaseUrl}${endpoint}${query ? `?${query}` : ''}`
    }

    /**
     * @summary Aborts all in-flight fetches and bumps every sequence token so settling promises perform zero mutations.
     * @param {...*} args
     * @override
     */
    destroy(...args) {
        let me = this;

        if (me.requestSeqs) {
            for (const lane of Object.keys(me.requestSeqs)) {
                me.requestSeqs[lane]++;
                me.abortLane(lane)
            }
        }

        super.destroy(...args)
    }

    /**
     * @summary Executes a read-only authenticated JSON request against `/api/*` using `Authorization: Bearer <token>`.
     * @param {Object} options
     * @param {String} options.endpoint
     * @param {Object} [options.params={}]
     * @param {AbortSignal|null} [options.signal=null]
     * @returns {Promise<Object>}
     */
    async fetchApiJson({endpoint, params = {}, signal = null}) {
        let me      = this,
            fetchFn = me.fetchImpl || globalThis.fetch,
            url     = me.buildApiUrl({endpoint, params}),
            headers = {Accept: 'application/json'};

        if (typeof fetchFn !== 'function') {
            throw new Error('ViewportController: no fetch implementation available')
        }

        if (me.authToken) {
            headers.Authorization = `Bearer ${me.authToken}`
        }

        let response = await fetchFn(url, {
            method: 'GET',
            headers,
            ...(signal ? {signal} : {})
        });

        if (!response || !response.ok) {
            let status = response ? response.status : 'network';
            throw new Error(`Memory Core API request failed (${status}) for ${endpoint}`)
        }

        return response.json()
    }

    /**
     * @summary Captures the `?token=` credential once on boot, strips it from `location` via
     * `history.replaceState` / `AuthToken` addon, and falls back to tab `sessionStorage` on reload.
     * @returns {Promise<String|null>}
     */
    async initAuthToken() {
        let me    = this,
            token = me.authToken;

        if (!token) {
            let search = Neo.config?.url?.search || globalThis.location?.search || '';
            if (search) {
                try {
                    let parsed = new URLSearchParams(search);
                    token = parsed.get('token') || null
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
        } else if (globalThis.location && globalThis.history?.replaceState) {
            try {
                let parsed = new URL(globalThis.location.href);
                if (parsed.searchParams.has('token')) {
                    token = token || parsed.searchParams.get('token');
                    parsed.searchParams.delete('token');
                    let cleanSearch = parsed.searchParams.toString(),
                        cleanUrl    = `${parsed.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${parsed.hash || ''}`;
                    globalThis.history.replaceState(globalThis.history.state ?? null, '', cleanUrl)
                }
            } catch {}
        }

        if (!me.isDestroyed && token && me.authToken !== token) {
            me.authToken = token
        }

        return me.authToken
    }

    /**
     * @summary Returns true only when this controller and its view remain live and `seq` is still latest for `lane`.
     * @param {String} lane
     * @param {Number} seq
     * @returns {Boolean}
     * @protected
     */
    isCurrentRequest(lane, seq) {
        let me = this;
        return !me.isDestroyed && !me.component?.isDestroyed && me.requestSeqs?.[lane] === seq
    }

    /**
     * @summary Loads `/api/stats`, `/api/sessions`, and initial turns concurrently once auth token boot completes.
     * @returns {Promise<void>}
     */
    async loadInitialData() {
        let me = this;

        await me.initAuthToken();

        if (me.isDestroyed || me.component?.isDestroyed) {
            return
        }

        me.setState({errorMessage: null, isLoading: true});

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
     * @summary Loads workspace-scoped session summaries from `/api/sessions` into the Provider's `sessions` store.
     * @returns {Promise<Object|null>}
     */
    async loadSessions() {
        let me                = this,
            {controller, seq} = me.beginLaneRequest('sessions'),
            params            = {limit: 200};

        if (me.activeHarness !== 'all') {
            params.harness = me.activeHarness
        }

        try {
            let payload = await me.fetchApiJson({
                endpoint: '/api/sessions',
                params,
                signal  : controller?.signal ?? null
            });

            if (!me.isCurrentRequest('sessions', seq)) {
                return null
            }

            let rows = (Array.isArray(payload?.sessions) ? payload.sessions : []).map(item => ({
                ...item,
                id: `${item.workspace || ''}\0${item.sessionId || ''}`
            }));

            let sessionsStore = me.getStore('sessions');
            if (sessionsStore) {
                sessionsStore.data = rows
            }

            me.syncSessionListSelection();
            return payload
        } catch (error) {
            if (!me.isCurrentRequest('sessions', seq) || error?.name === 'AbortError') {
                return null
            }

            me.setState({errorMessage: error?.message || String(error)});
            return null
        } finally {
            if (me.inFlightControllers?.sessions === controller) {
                me.inFlightControllers.sessions = null
            }
        }
    }

    /**
     * @summary Loads summary counts and harness breakdown from `/api/stats` and updates harness filter controls.
     * @returns {Promise<Object|null>}
     */
    async loadStats() {
        let me                = this,
            {controller, seq} = me.beginLaneRequest('stats');

        try {
            let payload = await me.fetchApiJson({
                endpoint: '/api/stats',
                signal  : controller?.signal ?? null
            });

            if (!me.isCurrentRequest('stats', seq)) {
                return null
            }

            let byHarness = payload?.byHarness && typeof payload.byHarness === 'object' ? payload.byHarness : {},
                byFacet   = payload?.byFacet   && typeof payload.byFacet   === 'object'
                    ? payload.byFacet
                    : {decisions: 0, failures: 0, artifacts: 0};

            me.setState({
                byFacet,
                byHarness,
                totalSessions: Number(payload?.totalSessions) || 0,
                totalTurns   : Number(payload?.totalTurns)    || 0
            });

            me.syncHarnessButtons(byHarness);
            return payload
        } catch (error) {
            if (!me.isCurrentRequest('stats', seq) || error?.name === 'AbortError') {
                return null
            }

            me.setState({errorMessage: error?.message || String(error)});
            return null
        } finally {
            if (me.inFlightControllers?.stats === controller) {
                me.inFlightControllers.stats = null
            }
        }
    }

    /**
     * @summary Loads turns from `/api/search` (or `/api/sessions/:id/turns` when viewing a session without search/facets)
     * guarded by monotone request sequence and `AbortController` so late stale responses never overwrite newer queries.
     * @returns {Promise<Object|null>}
     */
    async loadTurns() {
        let me                = this,
            {controller, seq} = me.beginLaneRequest('turns'),
            useSessionRoute   = Boolean(
                me.selectedSessionId
                && !me.searchQuery
                && me.activeFacet === 'all'
                && me.activeHarness === 'all'
            ),
            endpoint          = useSessionRoute
                ? `/api/sessions/${encodeURIComponent(me.selectedSessionId)}/turns`
                : '/api/search',
            params            = useSessionRoute
                ? {
                    limit    : 100,
                    workspace: me.selectedSessionWorkspace || undefined
                }
                : {
                    facet  : me.activeFacet   !== 'all' ? me.activeFacet   : undefined,
                    harness: me.activeHarness !== 'all' ? me.activeHarness : undefined,
                    limit  : 100,
                    q      : me.searchQuery || undefined
                };

        try {
            let payload = await me.fetchApiJson({
                endpoint,
                params,
                signal: controller?.signal ?? null
            });

            if (!me.isCurrentRequest('turns', seq)) {
                return null
            }

            let rawRows       = useSessionRoute
                    ? (Array.isArray(payload?.turns)   ? payload.turns   : [])
                    : (Array.isArray(payload?.results) ? payload.results : []),
                retrievalMode = useSessionRoute
                    ? 'session-timeline'
                    : (payload?.retrievalMode || (me.searchQuery ? 'lexical-fts5' : 'chronological'));

            let turnsStore = me.getStore('turns');
            if (turnsStore) {
                turnsStore.data = rawRows
            }

            me.turnsRevision++;

            me.setState({
                errorMessage    : null,
                retrievalMode,
                turnsRevision   : me.turnsRevision,
                visibleTurnCount: rawRows.length
            });

            me.syncTurnSelectionAfterLoad();
            return payload
        } catch (error) {
            if (!me.isCurrentRequest('turns', seq) || error?.name === 'AbortError') {
                return null
            }

            me.setState({errorMessage: error?.message || String(error)});
            return null
        } finally {
            if (me.inFlightControllers?.turns === controller) {
                me.inFlightControllers.turns = null
            }
        }
    }

    /**
     * @summary Starts initial data hydration once the Viewport and its references are constructed.
     */
    onComponentConstructed() {
        let me = this;

        super.onComponentConstructed();

        if (me.autoLoad) {
            me.loadInitialData()
        }
    }

    /**
     * @summary Declarative button handler (`handler: 'onFacetFilter'`) toggling the active facet filter.
     * @param {Object} data
     */
    onFacetFilter(data) {
        let facetKey = data?.component?.facetKey ?? 'all';
        this.activeFacet = facetKey
    }

    /**
     * @summary Declarative button handler (`handler: 'onHarnessFilter'`) switching the active harness filter.
     * @param {Object} data
     */
    onHarnessFilter(data) {
        let me         = this,
            harnessKey = data?.component?.harnessKey ?? 'all';

        if (me.selectedSessionId && harnessKey !== me.activeHarness) {
            me.batchingFilterReset = true;
            try {
                me.set({
                    activeHarness           : harnessKey,
                    selectedSessionId       : null,
                    selectedSessionWorkspace: null
                })
            } finally {
                me.batchingFilterReset = false
            }

            me.getReference('sessionList')?.selectionModel?.deselectAll();
            me.loadSessions();
            me.loadTurns();
            return
        }

        me.activeHarness = harnessKey
    }

    /**
     * @summary Declarative button handler (`handler: 'onResetFilters'`) clearing all search, harness,
     * facet, and session filters in one batched state update.
     */
    onResetFilters() {
        let me          = this,
            searchField = me.getReference('searchField'),
            sessionList = me.getReference('sessionList');

        me.batchingFilterReset = true;
        try {
            me.set({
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
        } finally {
            me.batchingFilterReset = false
        }

        sessionList?.selectionModel?.deselectAll();
        me.loadSessions();
        me.loadTurns()
    }

    /**
     * @summary Declarative `Neo.form.field.Search` `change` listener (`listeners: {change: 'onSearchChange'}`).
     * @param {Object} data
     */
    onSearchChange(data) {
        let me = this;

        if (me.batchingFilterReset) {
            return
        }

        me.searchQuery = data?.value ?? ''
    }

    /**
     * @summary Declarative `SessionList` `select` listener (`listeners: {select: 'onSessionSelect'}`).
     * @param {Object} data
     */
    onSessionSelect(data) {
        let me     = this,
            record = data?.record || data?.records?.[0] || null;

        if (!record) {
            return
        }

        me.batchingFilterReset = true;
        try {
            me.set({
                selectedSessionId       : record.sessionId,
                selectedSessionWorkspace: record.workspace || null
            })
        } finally {
            me.batchingFilterReset = false
        }

        me.setState({
            selectedSessionId       : record.sessionId,
            selectedSessionWorkspace: record.workspace || null
        });

        me.loadTurns()
    }

    /**
     * @summary Declarative `TurnList` `select` listener (`listeners: {select: 'onTurnSelect'}`).
     * @param {Object} data
     */
    onTurnSelect(data) {
        let record = data?.record || data?.records?.[0] || null;
        if (record) {
            this.selectedTurnId = record.id
        }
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
                    let count = byHarness[key] ?? 0;
                    item.text = `${key} (${count})`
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
     * @summary Keeps `SessionList`'s selection model aligned with {@link #selectedSessionId_}.
     * @protected
     */
    syncSessionListSelection() {
        let me            = this,
            sessionList   = me.getReference('sessionList'),
            sessionsStore = me.getStore('sessions');

        if (!sessionList || !sessionsStore) {
            return
        }

        if (!me.selectedSessionId) {
            sessionList.selectionModel?.deselectAll();
            return
        }

        let compositeId = `${me.selectedSessionWorkspace || ''}\0${me.selectedSessionId}`,
            match       = sessionsStore.get(compositeId);

        if (match) {
            sessionList.selectionModel?.select(match)
        } else {
            sessionList.selectionModel?.deselectAll()
        }
    }

    /**
     * @summary Aligns `TurnList`'s selection model and `TurnInspector` after a turns load settles.
     * @protected
     */
    syncTurnSelectionAfterLoad() {
        let me         = this,
            turnList   = me.getReference('turnList'),
            turnsStore = me.getStore('turns');

        if (!turnsStore) {
            return
        }

        let target = me.selectedTurnId ? turnsStore.get(me.selectedTurnId) : null;
        if (!target && turnsStore.getCount() > 0) {
            target = turnsStore.getAt(0)
        }

        if (!target) {
            turnList?.selectionModel?.deselectAll();
            me.selectedTurnId = null;
            me.setState({selectedTurnId: null});
            return
        }

        turnList?.selectionModel?.select(target);
        me.selectedTurnId = target.id;
        me.setState({selectedTurnId: target.id})
    }
}

export default Neo.setupClass(ViewportController);
