import Base from '../../../../../../../../node_modules/neo.mjs/src/main/addon/Base.mjs';
import Neo  from '../../../../../../../../node_modules/neo.mjs/src/Neo.mjs';

/**
 * @summary Main-thread addon that captures the initial `?token=` query parameter into tab-scoped
 * `sessionStorage` and immediately strips it from the browser URL via `history.replaceState`.
 *
 * @class Neo.main.addon.AuthToken
 * @extends Neo.main.addon.Base
 */
class AuthToken extends Base {
    static config = {
        /**
         * @member {String} className='Neo.main.addon.AuthToken'
         * @protected
         */
        className: 'Neo.main.addon.AuthToken',
        /**
         * No external libraries to preload; become ready immediately on boot.
         * @member {Boolean|Number} preloadFilesDelay=false
         * @protected
         */
        preloadFilesDelay: false,
        /**
         * Remote methods callable from the App worker.
         * @member {Object} remote
         * @protected
         */
        remote: {
            app: [
                'readSessionToken',
                'stripUrlToken'
            ]
        },
        /**
         * `sessionStorage` key holding the ephemeral per-tab bearer token across reloads.
         * @member {String} storageKey='neo.memoryCore.uiToken'
         */
        storageKey: 'neo.memoryCore.uiToken'
    }

    /**
     * In-memory mirror of the captured token when `sessionStorage` is unavailable.
     * @member {String|null} cachedToken=null
     * @protected
     */
    cachedToken = null

    /**
     * @summary Captures any `?token=` boot credential and strips it from `location` immediately.
     * @param {Object} config
     */
    construct(config) {
        super.construct(config);
        this.stripUrlToken()
    }

    /**
     * @summary Returns the captured bearer token from memory or tab-scoped `sessionStorage`.
     * @returns {String|null}
     */
    readSessionToken() {
        let me = this;

        if (me.cachedToken) {
            return me.cachedToken
        }

        try {
            let stored = globalThis.sessionStorage?.getItem(me.storageKey);
            if (typeof stored === 'string' && stored.length > 0) {
                me.cachedToken = stored;
                return stored
            }
        } catch {}

        return null
    }

    /**
     * @summary Persists the bearer token in memory and tab-scoped `sessionStorage`.
     * @param {String} token
     * @protected
     */
    persistToken(token) {
        let me = this;

        if (typeof token !== 'string' || token.length === 0) {
            return
        }

        me.cachedToken = token;

        try {
            globalThis.sessionStorage?.setItem(me.storageKey, token)
        } catch {}
    }

    /**
     * @summary Removes `?token=` from the active browser URL via `history.replaceState` without
     * altering other query parameters or the hash fragment.
     * @returns {{stripped: Boolean, token: (String|null)}}
     */
    stripUrlToken() {
        let me       = this,
            location = globalThis.location,
            history  = globalThis.history;

        if (!location || typeof location.href !== 'string') {
            return {stripped: false, token: me.readSessionToken()}
        }

        let parsed;
        try {
            parsed = new URL(location.href)
        } catch {
            return {stripped: false, token: me.readSessionToken()}
        }

        let token = parsed.searchParams.get('token');
        if (token) {
            me.persistToken(token);
            parsed.searchParams.delete('token');

            let cleanSearch = parsed.searchParams.toString(),
                cleanUrl    = `${parsed.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${parsed.hash || ''}`;

            try {
                history?.replaceState?.(history.state ?? null, '', cleanUrl)
            } catch {}

            return {stripped: true, token}
        }

        return {stripped: false, token: me.readSessionToken()}
    }
}

export default Neo.setupClass(AuthToken);
