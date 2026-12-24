import fs                                                       from 'node:fs/promises';
import path                                                     from 'node:path';
import {WakeReceiverState}                                      from './receiverState.mjs';
import {readPrivateWakeJson as readPrivate,readNativeWakeOptIn} from './nativeWakeEnrollment.mjs';
import {routeAdmits,WAKE_DIGEST_EVENT_TYPE}                     from './sessionRotation.mjs';

/** @module ai/daemons/wake/fleetNativeWakePump */

/**
 * @summary Owns native Codex dispatch in the host Fleet process. Antigravity's App sidecar
 * independently consumes its requests. An inactive host reads only its enrollment directory.
 * @returns {{stop:Function}} Stops scheduling and waits for an in-flight pass.
 */
export function startFleetNativeWakePump({manifestPath,verifyCodexRoute,intervalMs=5000,logger=console,drainRecord,observeQuota=null,failureName}) {
    let timer, stopped=false, running=Promise.resolve();
    const quotaFlights = new Map();
    async function tick() {
        try {
            const dir     = path.join(path.dirname(manifestPath),'primary-session-seats');
            const entries = await fs.readdir(dir).catch(error => { if(error.code==='ENOENT') return []; throw error });
            if (entries.length) {
                const manifest = await readPrivate(manifestPath);
                for (const [subscriptionId,route] of Object.entries(manifest?.routes ?? {})) {
                    const config = route?.adapterConfig?.primarySession;
                    if (!['codex-desktop','antigravity'].includes(config?.family) || route.harnessTargetMetadata?.adapter !== 'primary-session' ||
                        routeAdmits(route) !== WAKE_DIGEST_EVENT_TYPE) continue;
                    try {
                        const enrollment = await readNativeWakeOptIn({manifestPath,agentId:config.agentId,family:config.family});
                        if (!enrollment) continue;
                        const stateDir = enrollment.stateDir;
                        // Observation is independent of queued wakes and never delays their delivery.
                        // The Fleet-owned observer receives only a manifest route, not a credential.
                        if (!stopped && observeQuota && !quotaFlights.has(route.agentIdentity)) {
                            const flight = Promise.resolve().then(()=>observeQuota({manifestPath,stateDir,subscriptionId,route}))
                                .catch(error=>logger.warn?.('Native quota observation unavailable ('+failureName(error)+').'))
                                .finally(()=>quotaFlights.delete(route.agentIdentity));
                            quotaFlights.set(route.agentIdentity,flight)
                        }
                        if(config.family==='codex-desktop'){
                            const state = new WakeReceiverState({stateDir});
                            await drainRecord({state,stateDir,manifestPath,subscriptionId,route,verifyCodexRoute})
                        }
                    } catch (error) {
                        logger.warn?.(`Native wake route ${subscriptionId} could not reconcile (${failureName(error)}); its signed record remains pending.`)
                    }
                }
            }
        } catch (error) { logger.warn?.(`Native wake pass could not reconcile a seat (${failureName(error)}); signed records remain pending.`) }
        if (!stopped) schedule(intervalMs)
    }
    function schedule(delay) {
        timer=setTimeout(() => { running=tick() },delay);
        timer.unref?.()
    }
    schedule(0);
    return {stop: async () => { stopped=true; clearTimeout(timer); await running; await Promise.all(quotaFlights.values()) }}
}
