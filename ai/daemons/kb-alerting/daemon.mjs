/**
 * @module ai/daemons/kb-alerting/daemon
 * @summary Thin Node-process boot wrapper for the KB operator-alerting daemon.
 *
 * Owns Neo namespace bootstrap + SIGTERM / SIGINT clean-stop signal handling +
 * `KbAlertingService.start()` invocation. The class definition (poll loop, rule
 * evaluation, channel dispatch) lives in `ai/daemons/kb-alerting/KbAlertingService.mjs`.
 *
 * This split matches the canonical Orchestrator class+wrapper pattern: class files in
 * `ai/daemons/` never import Neo; entry-point scripts in `ai/scripts/` own the Neo +
 * core/_export + InstanceManager bootstrap chain.
 *
 * Persistent-process invocation: launchd / systemd should target this script
 * (`node ai/daemons/kb-alerting/daemon.mjs`). The daemon
 * is opt-in — it exits early unless `aiConfig.knowledgeBase.alertingEnabled` is true.
 *
 * @see ai/daemons/kb-alerting/KbAlertingService.mjs
 * @see ai/daemons/orchestrator/daemon.mjs (sibling entry-point wrapper precedent)
 */

// Neo namespace bootstrap (entry-point invariant): `Neo` + `core/_export` populate
// `globalThis.Neo` so any module using `Neo.gatekeep()` / `Neo.setupClass()` at
// module-load succeeds. `InstanceManager` binds `Neo.find` / `Neo.get` aliases.
import Neo             from 'neo.mjs/src/Neo.mjs';
import * as core       from 'neo.mjs/src/core/_export.mjs';
import InstanceManager from 'neo.mjs/src/manager/Instance.mjs';

import AiConfig           from '../../config.mjs';
import {isEntryModule}    from '../../services/shared/isEntryModule.mjs';
import {runKbDaemonEntry} from '../shared/BaseKbPollingDaemon.mjs';
import KbAlertingService  from './KbAlertingService.mjs';

// Process-entry only: register signal handlers + run the stale-overlay boot guard + start the
// service ONLY when this daemon is the main module, never on import — preserves the process-entry
// isolation invariant (mirrors the orchestrator daemon). The guard targets the memory-core overlay:
// kb-* daemons read config via Memory_Config (that overlay) and own no overlay of their own.
if (isEntryModule(import.meta.url)) {
    const {findings} = AiConfig.validateRequiredEnv({entrypoint: 'kb-alerting-daemon'});

    runKbDaemonEntry({
        findings,
        service    : KbAlertingService,
        serviceName: 'KbAlertingService'
    })
}
