import {AsyncLocalStorage} from 'node:async_hooks';

/**
 * @module ai/mcp/server/shared/services/requestContextStorage
 * @summary Shared, Neo-free `AsyncLocalStorage` backing {@link Neo.ai.mcp.server.shared.services.RequestContextService}.
 *
 * Isolating the storage instance from the `Neo.core.Base` singleton lets pure helpers
 * (concept-spine canonicalization, graph RLS visibility) read the active request or daemon
 * context without forcing a Neo runtime bootstrap in pure module imports.
 */
export const requestContextStorage = new AsyncLocalStorage();

/**
 * @summary Frozen store payload marking an explicit plane-daemon async execution scope.
 * @member {Readonly<{daemon: Boolean, source: String}>}
 */
export const DAEMON_REQUEST_CONTEXT = Object.freeze({daemon: true, source: 'daemon'});

/**
 * @summary Runs `callback` inside an explicit plane-daemon async context.
 * @param {Function} callback Synchronous or async daemon work.
 * @returns {*} Whatever `callback` returns.
 */
export function runAsDaemon(callback) {
    return requestContextStorage.run(DAEMON_REQUEST_CONTEXT, callback);
}

/**
 * @summary Returns `true` only when the active async context explicitly declared itself a plane daemon.
 * @returns {Boolean}
 */
export function isDaemonContextStore() {
    return requestContextStorage.getStore()?.daemon === true;
}
