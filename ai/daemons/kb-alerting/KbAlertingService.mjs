// Class-only daemon implementation. Entry-point bootstrap (Neo + core/_export +
// InstanceManager) lives in `ai/daemons/kb-alerting/daemon.mjs`, following the
// canonical Orchestrator class+wrapper pattern. `Neo.setupClass(KbAlertingService)`
// at file bottom uses `globalThis.Neo`, populated by the entry-point bootstrap chain.
import BaseKbPollingDaemon            from '../shared/BaseKbPollingDaemon.mjs';
import KBRecorderService              from '../../services/knowledge-base/KBRecorderService.mjs';
import MailboxService                 from '../../services/memory-core/MailboxService.mjs';
import RequestContextService          from '../../mcp/server/shared/services/RequestContextService.mjs';
import logger                         from '../../mcp/server/knowledge-base/logger.mjs';
import {normalizeAgentIdentityNodeId} from '../../graph/normalizeAgentIdentityNodeId.mjs';
import {
    evaluateAlertRules,
    formatAlertMessage
} from '../../services/knowledge-base/helpers/kbAlertRuleEngine.mjs';

/**
 * @summary Sender identity fallback for A2A alert dispatch when `NEO_AGENT_IDENTITY` is unset.
 * @type {String}
 */
const DEFAULT_SENDER = '@system';

/**
 * @summary KB operator-alerting daemon — telemetry thresholds → A2A / console alerts.
 *
 * Provides the alerting leg of KB operability: ingestion records per-tenant metrics in
 * `kb_ingestion_metrics`; this daemon polls the per-tenant rollup, evaluates it against
 * operator-configured `aiConfig.knowledgeBase.alertRules`, and dispatches an alert to each
 * breached rule's channels. Without it, operators must manually poll telemetry.
 *
 * **Shape** — the canonical poll-loop daemon (the `SwarmHeartbeatService` precedent): a
 * `Neo.core.Base` singleton with `start()` / `stop()` / `scheduleNext()` / `pulse()`. The
 * entry-point wrapper `ai/daemons/kb-alerting/daemon.mjs` owns the Neo bootstrap + SIGTERM.
 *
 * **Split** — the *pure* threshold logic (rule validation, breach evaluation, hysteresis,
 * message formatting) lives in `kbAlertRuleEngine.mjs` and is unit-tested in isolation; this
 * class owns only the I/O: the poll loop, the telemetry read, and channel dispatch.
 *
 * **Opt-in** — `start()` is a no-op unless `aiConfig.knowledgeBase.alertingEnabled` is true,
 * so a default deployment never runs the daemon.
 *
 * **Channels** — `console` → `logger`; `a2a:<target>` → `MailboxService.addMessage`
 * under a bound sender identity; `webhook:<url>` is recognized but warn-skipped until
 * webhook delivery is implemented. Cooldown state is held in-memory and reset on `start()`.
 *
 * @class Neo.ai.daemons.KbAlertingService
 * @extends Neo.ai.daemons.BaseKbPollingDaemon
 * @singleton
 * @see ai/daemons/kb-alerting/daemon.mjs — the entry-point wrapper.
 * @see ai/services/knowledge-base/helpers/kbAlertRuleEngine.mjs — the pure rule engine.
 * @see ai/daemons/SwarmHeartbeatService.mjs — the poll-loop daemon precedent.
 * @see ai/scripts/lifecycle/idleOutNudge.mjs — the daemon-side `MailboxService.addMessage` precedent.
 */
class KbAlertingService extends BaseKbPollingDaemon {
    static config = {
        /**
         * @member {String} className='Neo.ai.daemons.KbAlertingService'
         * @protected
         */
        className: 'Neo.ai.daemons.KbAlertingService',
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true,
        /**
         * @member {String} disabledLabel='Alerting'
         * @protected
         */
        disabledLabel: 'Alerting',
        /**
         * @member {String} enabledConfigKey='alertingEnabled'
         * @protected
         */
        enabledConfigKey: 'alertingEnabled',
        /**
         * @member {String} intervalConfigKey='alertingIntervalMs'
         * @protected
         */
        intervalConfigKey: 'alertingIntervalMs',
        /**
         * @member {String} startLabel='KB operator-alerting'
         * @protected
         */
        startLabel: 'KB operator-alerting'
    }

    /**
     * @summary In-memory hysteresis state — a map of `cooldownKey` → last-fired epoch ms,
     * threaded through {@link evaluateAlertRules} across pulses. Reset on every `start()`.
     * @member {Object} cooldownState={}
     * @protected
     */
    cooldownState = {}

    /**
     * @summary Resets in-memory hysteresis state on every `start()`.
     * @returns {void}
     * @protected
     */
    onBeforeStart() {
        this.cooldownState = {}
    }

    /**
     * @summary Executes one alerting pulse: rollup → rule evaluation → channel dispatch.
     *
     * Reads the per-tenant ingestion rollup over the configured look-back window, runs the
     * pure {@link evaluateAlertRules} engine (threading the in-memory cooldown state), logs
     * any malformed rules, then dispatches each emitted alert.
     *
     * @returns {Promise<void>}
     * @protected
     */
    async runPulse() {
        const kbConfig = this.getKbConfig(),
              rules    = Array.isArray(kbConfig.alertRules) ? kbConfig.alertRules : [];

        if (rules.length === 0) {
            return // no rules configured → nothing to evaluate
        }

        const windowMs = kbConfig.alertWindowMs,
              rollup   = await this.fetchRollup(windowMs);

        const {alerts, cooldownState, skippedRules} = evaluateAlertRules({
            rules,
            rollup,
            cooldownState: this.cooldownState,
            now          : Date.now(),
            cooldownMs   : kbConfig.alertingCooldownMs
        });

        this.cooldownState = cooldownState;

        for (const {reason} of skippedRules) {
            logger.warn(`[KbAlertingService] Skipped malformed alert rule: ${reason}`)
        }

        for (const alert of alerts) {
            await this.dispatchAlert(alert)
        }
    }

    /**
     * @summary Test-stubbable seam over `KBRecorderService.getTenantIngestionRollup`.
     * @param {Number} windowMs Rolling look-back window.
     * @returns {Promise<Array<Object>>} Per-tenant rollup rows, or `[]`.
     * @protected
     */
    async fetchRollup(windowMs) {
        return KBRecorderService.getTenantIngestionRollup({sinceMs: Date.now() - windowMs}) || []
    }

    /**
     * @summary Dispatches one alert descriptor to its channel. Never throws — a channel
     * failure is logged and the remaining alerts still dispatch.
     * @param {Object} alert An entry from {@link evaluateAlertRules}'s `alerts` array.
     * @returns {Promise<void>}
     * @protected
     */
    async dispatchAlert(alert) {
        const channel = alert.channel;

        try {
            if (channel === 'console') {
                this.dispatchConsole(alert)
            } else if (channel.startsWith('a2a:')) {
                await this.dispatchA2A(alert)
            } else if (channel.startsWith('webhook:')) {
                // Webhook delivery is recognized in config but not yet POSTed.
                logger.warn(`[KbAlertingService] Webhook channel deferred to V1.5; skipping "${channel}" (tenant ${alert.tenantId})`)
            } else {
                logger.warn(`[KbAlertingService] Unknown channel "${channel}" (tenant ${alert.tenantId}); skipping`)
            }
        } catch (err) {
            logger.error(`[KbAlertingService] Alert dispatch failed (${channel}, tenant ${alert.tenantId}): ${err.message}`)
        }
    }

    /**
     * @summary Console channel — `logger.error` for `critical`, `logger.warn` otherwise.
     * @param {Object} alert
     * @returns {void}
     * @protected
     */
    dispatchConsole(alert) {
        const {subject} = formatAlertMessage(alert);

        if (alert.severity === 'critical') {
            logger.error(subject)
        } else {
            logger.warn(subject)
        }
    }

    /**
     * @summary A2A channel — sends the alert via `MailboxService.addMessage` under a bound
     * sender identity (the `idleOutNudge.mjs` daemon-side precedent).
     *
     * The channel spec `a2a:<target>` carries the recipient: a canonical `@<identity>`
     * direct recipient or `AGENT:*` for broadcast. `deliveryMode: 'audit'` maps to
     * `wakeSuppressed: true` (durable mailbox-only, no wake); `'wake'` (the default) emits
     * a wakeful message. An unresolvable target — neither a registered `@<identity>` nor
     * `AGENT:*` — is skipped with a `logger.warn` *before* dispatch (via
     * `MailboxService.isReachableTarget`), so `addMessage` is never reached for it.
     *
     * @param {Object} alert
     * @returns {Promise<void>}
     * @protected
     */
    async dispatchA2A(alert) {
        const target = alert.channel.slice('a2a:'.length);

        // Reject an unresolvable target before dispatch. A target that is neither a registered
        // `@<identity>` nor the `AGENT:*` sentinel is skipped with a warn; `MailboxService.addMessage`
        // is never reached, so a misconfigured rule cannot attempt orphan-target dispatch.
        if (!MailboxService.isReachableTarget(target)) {
            logger.warn(`[KbAlertingService] Skipping alert for unresolvable A2A target "${target}" (tenant ${alert.tenantId})`);
            return
        }

        const
            {subject, body} = formatAlertMessage(alert),
            sender          = process.env.NEO_AGENT_IDENTITY
                ? normalizeAgentIdentityNodeId(process.env.NEO_AGENT_IDENTITY)
                : DEFAULT_SENDER;

        await RequestContextService.run({agentIdentityNodeId: sender}, async () => {
            await MailboxService.addMessage({
                to            : target,
                subject,
                body,
                priority      : alert.severity === 'critical' ? 'high' : 'normal',
                wakeSuppressed: alert.deliveryMode === 'audit'
            })
        })
    }
}

export default Neo.setupClass(KbAlertingService);

export {DEFAULT_SENDER};
