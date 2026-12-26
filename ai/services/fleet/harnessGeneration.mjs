import {spawnSync}                     from 'node:child_process';
import {createHash, randomUUID}        from 'node:crypto';
import nodeFs                          from 'node:fs';
import {createRequire}                 from 'node:module';
import path                            from 'node:path';
import {writeFileAtomicSync}           from '../shared/atomicFileWrite.mjs';
import {readClaudeDesktopUpdatePolicy} from './claudeDesktopUpdatePolicy.mjs';
import {probeCodexDesktopCapabilities} from './manageCodexDesktopRuntime.mjs';
import {probeAntigravityRuntime}       from './probeAntigravityRuntime.mjs';
import {probeClaudeDesktopRuntime}     from './probeClaudeDesktopRuntime.mjs';

/**
 * @module ai/services/fleet/harnessGeneration
 * @summary Immutable, admitted copies of vendor GUI harness builds — the vendor-bundle sibling of
 * `runtimeGeneration.mjs`. A seat that launches a generation never shares a mutable
 * bundle with an updater, and a build that fails admission never replaces the selected one.
 * Admission cannot prove a seat's project binding, so a generation's first bound Start proves it,
 * and a build whose binding is refused while a proven one binds is rejected.
 * The Fleet service is the store's only writer; runs for one family are serialized in-process.
 * Also provides pure `.app` bundle/launch path helpers (`appBundleOf`, `harnessGenerationBinaryPath`,
 * `harnessGenerationLaunch`) and the default store facade (`HARNESS_GENERATION_STORE`).
 */

// Bundle bytes are data: Electron's ASAR view must not turn a copied app.asar into a directory.
const fs = process.versions.electron ? createRequire(import.meta.url)('original-fs') : nodeFs;

const
    LEDGER         = 'ledger.json',
    LEDGER_VERSION = 1,
    MAX_REJECTIONS = 20,
    STAGING_PREFIX = '.staging-',
    PLIST_BUDDY    = '/usr/libexec/PlistBuddy',
    // the selected generation and its rollback survive every retirement
    KEPT_NEWEST    = 2,
    // a rejection a refused project binding caused, as opposed to one admission caused
    BINDING_REASON = 'binding-refused:',
    chains         = new Map();

/**
 * Vendor identity per GUI harness family. Bundle id and Team ID pin WHO built a candidate, never
 * WHICH build, so every new vendor version stays admissible without a Fleet release.
 */
export const HARNESS_GENERATION_FAMILIES = Object.freeze({
    'antigravity'   : Object.freeze({bundleId: 'com.google.antigravity',         teamId: 'EQHXZ8M8AV'}),
    'claude-desktop': Object.freeze({bundleId: 'com.anthropic.claudefordesktop', teamId: 'Q6L2SF6YDW'}),
    'codex-desktop' : Object.freeze({bundleId: 'com.openai.codex',               teamId: '2DC432GLL2'})
});

// The capability contract each family's seats depend on, run against the copy. A family without
// one is refused rather than admitted on its signature alone.
const FAMILY_PROBES = {
    'antigravity'   : ({binaryPath}) => probeAntigravityRuntime({selectedBinaryPath: binaryPath}),
    'claude-desktop': ({binaryPath}) => probeClaudeDesktopRuntime({binaryPath}),
    'codex-desktop' : ({binaryPath}) => probeCodexDesktopCapabilities({binaryPath})
};

// What the host must hold before a family's seats may run its generations, as `(seams) => {inForce, reason}`.
// Claude Desktop's updater has no per-seat switch, only a machine policy the operator installs once.
const FAMILY_HOST_GATES = {
    'claude-desktop': readClaudeDesktopUpdatePolicy
};

/** @summary A named refusal for invalid arguments or an unreadable store. */
function refusal(code, detail = '') {
    return Object.assign(new Error(`harnessGeneration: ${code}${detail ? ` — ${detail}` : ''}`), {code})
}

/** @summary A path segment taken from bundle metadata or the ledger must name one entry, never a route. */
function isPlainName(value) {
    return typeof value === 'string' && value.length > 0 && path.basename(value) === value && value !== '..' && value !== '.'
}

/** @summary Runs one host tool without a shell; a missing tool reads as a failed status. */
function run(command, args) {
    const result = spawnSync(command, args, {encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 10 * 60 * 1000});
    return {status: result.error ? null : result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? ''}
}

/** macOS host tools behind each admission step; tests replace them per call. */
const HOST_SEAMS = Object.freeze({
    copyBundle(source, target) {
        // An APFS clone is instant and shares blocks until the vendor replaces the source;
        // ditto is the cross-volume fallback and also preserves the bundle's metadata.
        if (run('/bin/cp', ['-c', '-R', source, target]).status === 0) return;
        fs.rmSync(target, {recursive: true, force: true});
        const copied = run('/usr/bin/ditto', [source, target]);
        if (copied.status !== 0) throw refusal('copy-failed', copied.stderr.trim())
    },
    readBundleInfo(appBundle) {
        const
            plist = path.join(appBundle, 'Contents', 'Info.plist'),
            read  = key => run(PLIST_BUDDY, ['-c', `Print :${key}`, plist]).stdout.trim();

        return {
            bundleId    : read('CFBundleIdentifier'),
            shortVersion: read('CFBundleShortVersionString'),
            buildVersion: read('CFBundleVersion'),
            executable  : read('CFBundleExecutable')
        }
    },
    inspectSignature(appBundle) {
        const details = run('/usr/bin/codesign', ['-dvvv', appBundle]).stderr;

        return {
            verified: run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appBundle]).status === 0,
            teamId  : details.match(/^TeamIdentifier=(\S+)$/m)?.[1] ?? null,
            cdhash  : details.match(/^CandidateCDHashFull sha256=([a-f0-9]{64})$/m)?.[1] ??
                      details.match(/^CDHash=([a-f0-9]{40,64})$/m)?.[1] ?? null
        }
    },
    assessGatekeeper(appBundle) {
        return run('/usr/sbin/spctl', ['--assess', '--type', 'execute', appBundle]).status === 0
    }
});

/**
 * @summary The generation id: SHA-256 of the JSON array `[bundleId, shortVersion, buildVersion, cdhash]`.
 * Location and staging time are not identity. The cdhash seals the signed contents, so one id can
 * never name two different payloads that both pass `codesign --verify --deep --strict`.
 * @param {Object} identity
 * @param {String} identity.bundleId
 * @param {String} identity.shortVersion
 * @param {String} identity.buildVersion
 * @param {String} identity.cdhash Hex code-directory hash of the main executable.
 * @returns {String} 64 hex characters.
 * @throws {Error} `identity-invalid` when a field is empty or the cdhash is not hex.
 */
export function harnessGenerationId({bundleId, shortVersion, buildVersion, cdhash} = {}) {
    const identity = [bundleId, shortVersion, buildVersion, cdhash];

    if (identity.some(value => typeof value !== 'string' || !value.trim()) || !/^[a-f0-9]{40,64}$/.test(cdhash)) {
        throw refusal('identity-invalid')
    }

    return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

/**
 * @summary Whether a value has the shape of a {@link harnessGenerationId}, as a ledger entry or a seat's pin.
 * @param {*} value
 * @returns {Boolean}
 */
export function isHarnessGenerationId(value) {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

/** @summary Validates the arguments every entry point shares. */
function familyDirectory(root, family) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw refusal('root-must-be-absolute');
    if (!Object.hasOwn(HARNESS_GENERATION_FAMILIES, family)) throw refusal('unknown-family', String(family));
    return path.join(root, family)
}

/** @summary Reads one family's ledger; a missing ledger is empty, a malformed one refuses. */
function readLedger(directory) {
    let source;

    try {
        source = fs.readFileSync(path.join(directory, LEDGER), 'utf8')
    } catch (error) {
        if (error.code === 'ENOENT') return {version: LEDGER_VERSION, admitted: [], rejected: []};
        throw error
    }

    let ledger;

    try {
        ledger = JSON.parse(source)
    } catch {
        throw refusal('ledger-invalid', directory)
    }

    if (ledger?.version !== LEDGER_VERSION || !Array.isArray(ledger.admitted) || !Array.isArray(ledger.rejected) ||
        !ledger.admitted.every(entry => isHarnessGenerationId(entry?.id) && isPlainName(entry.appName) && isPlainName(entry.executable))) {
        throw refusal('ledger-invalid', directory)
    }

    return ledger
}

/** @summary Publishes a family's ledger in one atomic write. */
function writeLedger(directory, ledger) {
    writeFileAtomicSync(path.join(directory, LEDGER), JSON.stringify(ledger, null, 4))
}

/** @summary Queues `run(directory)` on the family's chain, so the store's writers never interleave. */
function onChain(directory, run) {
    const
        key  = `${directory}\0`,
        next = (chains.get(key) ?? Promise.resolve()).then(() => run(directory));

    chains.set(key, next.catch(() => {}));
    return next
}

/**
 * @summary Reads one family's generation ledger (`{version, admitted, rejected}`), returning
 * an empty ledger when absent and throwing `ledger-invalid` when malformed.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @returns {{version: Number, admitted: Object[], rejected: Object[]}}
 * @throws {Error} `root-must-be-absolute`, `unknown-family`, or `ledger-invalid`.
 */
export function readHarnessGenerationLedger({root, family} = {}) {
    const ledger = readLedger(familyDirectory(root, family));

    return {
        version : ledger.version,
        admitted: ledger.admitted.map(entry => ({...entry})),
        rejected: ledger.rejected.map(entry => ({...entry}))
    }
}

/**
 * @summary The family's admitted generations whose copy is present, newest admission first, each with
 * the paths derived from the store root and its ledger entry. A seat that runs any of them is a seat
 * of this family, whichever one is selected now. A generation a bound Start proved carries `provenAt`.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @returns {Array<{id: String, appBundle: String, binaryPath: String, shortVersion: String, buildVersion: String, provenAt?: String}>}
 */
export function listHarnessGenerations({root, family} = {}) {
    const directory = familyDirectory(root, family);

    return [...readLedger(directory).admitted].reverse().map(entry => {
        const appBundle = path.join(directory, entry.id, entry.appName);

        return {id: entry.id, appBundle, binaryPath: path.join(appBundle, 'Contents', 'MacOS', entry.executable),
            shortVersion: entry.shortVersion, buildVersion: entry.buildVersion, ...(entry.provenAt ? {provenAt: entry.provenAt} : {})}
    }).filter(generation => fs.existsSync(generation.binaryPath))
}

/**
 * @summary The family's selected generation: the most recently admitted build whose copy is present.
 * Re-admitting a known build never reorders the ledger, so an older bundle seen again (for example
 * the untouched `/Applications` copy) cannot displace a newer admitted one. An older build admitted
 * for the first time would, so the Fleet admits the installed copy only to bootstrap a family that holds none.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @returns {{id: String, appBundle: String, binaryPath: String, shortVersion: String, buildVersion: String}|null}
 */
export function selectHarnessGeneration({root, family} = {}) {
    return listHarnessGenerations({root, family})[0] ?? null
}

/**
 * @summary The generation an opted-in family's normal Start launches from its newest-first present
 * admissions. Antigravity proves builds at Start, so once a build is proven a normal Start stays on
 * the newest proven build rather than launching a newer unproven build; before any build is proven,
 * it takes the newest admitted build to bootstrap. Families without binding proof keep the newest
 * admitted build.
 * @param {Object} options
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {Array<Object>} [options.generations=[]] Present admitted generations, newest admission first.
 * @returns {Object|null}
 */
export function selectStartHarnessGeneration({family, generations = []} = {}) {
    if (!Array.isArray(generations) || !generations.length) return null;

    if (family === 'antigravity') {
        return generations.find(entry => Boolean(entry?.provenAt)) ?? generations[0]
    }

    return generations[0]
}

/**
 * @summary The newest admitted Antigravity build awaiting an explicit operator trial: present,
 * lacking `provenAt`, and held behind an already-proven build that normal Starts use. Returns `null`
 * for families without binding proof, when no proven build exists yet (normal Start already runs the
 * newest admitted build), or when the newest admitted build is already proven.
 * @param {Object} options
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {Array<Object>} [options.generations=[]] Present admitted generations, newest admission first.
 * @returns {{id: String, shortVersion: String, buildVersion: String}|null}
 */
export function pendingTrialHarnessGeneration({family, generations = []} = {}) {
    if (family !== 'antigravity' || !Array.isArray(generations) || !generations.length) return null;

    const [newest] = generations;

    if (!newest || newest.provenAt || !isHarnessGenerationId(newest.id)) return null;
    if (!generations.some(entry => Boolean(entry?.provenAt))) return null;

    return {id: newest.id, shortVersion: newest.shortVersion, buildVersion: newest.buildVersion}
}

/**
 * @summary Resolves one explicit Antigravity trial build from the family's newest-first present
 * admissions. Only an admitted, present, unproven Antigravity build newer than any proven build is
 * waiting for trial; a proven, rejected, missing, or superseded build returns `null`.
 * @param {Object} options
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {Array<Object>} [options.generations=[]] Present admitted generations, newest admission first.
 * @param {*} options.trialGenerationId Operator-requested trial generation id.
 * @returns {Object|null}
 */
export function resolveWaitingTrialGeneration({family, generations = [], trialGenerationId} = {}) {
    if (family !== 'antigravity' || !isHarnessGenerationId(trialGenerationId) || !Array.isArray(generations)) {
        return null
    }

    const
        index       = generations.findIndex(entry => entry?.id === trialGenerationId),
        provenIndex = generations.findIndex(entry => Boolean(entry?.provenAt));

    if (index === -1 || generations[index].provenAt || (provenIndex !== -1 && index > provenIndex)) return null;

    return generations[index]
}

/**
 * @summary Validates an explicit Antigravity trial build request and throws a typed
 * `generation-not-waiting` refusal when the seat is not a curated opted-in Antigravity seat or the
 * build is proven, rejected, gone, or superseded. Accepts either resolved `{agent, optedIn, generations}`
 * or `{lifecycle, agentId}` to read them from the lifecycle collaborator.
 * @param {Object} options
 * @param {Object|null} [options.lifecycle=null] Optional `FleetLifecycleService` collaborator.
 * @param {String|null} [options.agentId=null] Seat id when resolving through `lifecycle`.
 * @param {Object|null} [options.agent=null] Raw seat definition when validating for a specific seat.
 * @param {String} [options.family=agent?.harnessType] Harness family.
 * @param {Boolean} [options.optedIn=false] Whether the family starts from admitted generations.
 * @param {Array<Object>} [options.generations=[]] Present admitted generations, newest admission first.
 * @param {*} options.trialGenerationId Operator-requested trial generation id.
 * @param {String} [options.caller='harnessGeneration'] Caller prefix for domain refusal matching.
 * @returns {Object} The matching waiting generation entry.
 * @throws {Error} Refusal carrying `code: 'generation-not-waiting'`.
 */
export function assertWaitingTrialGeneration({
    lifecycle = null, agentId = null, agent = null, family, optedIn, generations, trialGenerationId, caller = 'harnessGeneration'
} = {}) {
    if (lifecycle && agent === null && agentId) {
        const registry = lifecycle.getRegistry?.();
        agent = registry?.getDefinition?.(agentId) ?? registry?.getAgent?.(agentId) ?? null
    }
    const
        resolvedFamily = family ?? agent?.harnessType,
        resolvedOpted  = optedIn ?? (lifecycle?.harnessGenerationsOptedIn?.(resolvedFamily) === true),
        resolvedGens   = generations ?? (lifecycle?.harnessGenerationsOf?.(resolvedFamily) ?? []),
        curated        = !agent || (agent.harnessType === 'antigravity' && !agent.metadata?.launch),
        selected       = curated && resolvedOpted ? resolveWaitingTrialGeneration({family: resolvedFamily, generations: resolvedGens, trialGenerationId}) : null;

    if (!selected) {
        const label = typeof trialGenerationId === 'string' && trialGenerationId.trim() ? trialGenerationId.trim().slice(0, 12) : 'unknown';

        throw Object.assign(
            new Error(`${caller}: harness generation '${label}' is not waiting for trial.`),
            {code: 'generation-not-waiting'}
        )
    }

    return selected
}

/**
 * @summary Whether this host lets a family's seats run its admitted generations. A family without a host
 * gate is always ready. Claude Desktop is ready only while its own updater is off by policy, because that
 * updater would replace the bundle under its seats and relaunch the default app.
 * @param {Object} options
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {Object} [options.seams] Passed to the family's gate (Claude Desktop: `plistPath`, `extract`).
 * @returns {{ready: Boolean, reason: String|null}} `reason` says what the host lacks and how to supply it.
 * @throws {Error} `unknown-family`.
 */
export function readHarnessHostGate({family, seams = {}} = {}) {
    if (!Object.hasOwn(HARNESS_GENERATION_FAMILIES, family)) throw refusal('unknown-family', String(family));

    const gate = FAMILY_HOST_GATES[family];

    if (!gate) return {ready: true, reason: null};

    const {inForce, reason} = gate(seams);

    return {ready: inForce, reason}
}

/**
 * @summary Reads a bundle's identity fields from its `Info.plist` with the read admission runs on a copy,
 * so a caller can tell whether a build is new to a ledger without copying it.
 * @param {String} appBundle Absolute path of a `.app`.
 * @returns {{bundleId: String, shortVersion: String, buildVersion: String, executable: String}}
 */
export function readHarnessBundleInfo(appBundle) {
    return HOST_SEAMS.readBundleInfo(appBundle)
}

/**
 * @summary Copies a candidate bundle into the family's store and admits it only if, ON THE COPY, its
 * bundle id and signing Team ID match the family's vendor, `codesign --verify --deep --strict` and
 * the Gatekeeper assessment pass, its signed short version is the one its source advertised (when the
 * source advertised one), and the family's capability probe answers `available`.
 * An admitted copy is published by one atomic rename to `<root>/<family>/<id>/`; an interrupted
 * run leaves only a staging directory, which is never selectable and is swept by the family's next
 * run. A rejection records its reason in the ledger and never changes the selection.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {String} options.sourceBundle Absolute path of the candidate `.app`.
 * @param {String} [options.source='installed'] Provenance recorded with the verdict (e.g. a feed URL).
 * @param {String|null} [options.expectedShortVersion=null] The version the source advertised. Selection follows
 * admission order, so a build that carries another version is refused before publication.
 * @param {Object} [options.seams] Replaces any of `copyBundle`, `readBundleInfo`, `inspectSignature`,
 * `assessGatekeeper` and `probe` (`({binaryPath}) => {available, reason}`).
 * @param {Function} [options.now] Clock seam.
 * @returns {Promise<{admitted: Boolean, id: String|null, appBundle: String|null, binaryPath: String|null, reason: String|null}>}
 * @throws {Error} `root-must-be-absolute`, `unknown-family`, `source-must-be-an-app-bundle` or `ledger-invalid`.
 */
export function materializeHarnessGeneration({
    root, family, sourceBundle, source = 'installed', expectedShortVersion = null, seams = {}, now = () => new Date()
} = {}) {
    const directory = familyDirectory(root, family);

    if (typeof sourceBundle !== 'string' || !path.isAbsolute(sourceBundle) || !sourceBundle.endsWith('.app')) {
        throw refusal('source-must-be-an-app-bundle', String(sourceBundle))
    }

    return onChain(directory, () =>
        materialize({directory, family, sourceBundle, source, expectedShortVersion, host: {...HOST_SEAMS, probe: FAMILY_PROBES[family], ...seams}, now}))
}

/** @summary One serialized admission run; see {@link materializeHarnessGeneration}. */
async function materialize({directory, family, sourceBundle, source, expectedShortVersion, host, now}) {
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});

    const ledger = readLedger(directory);

    for (const entry of fs.readdirSync(directory)) {
        if (entry.startsWith(STAGING_PREFIX)) fs.rmSync(path.join(directory, entry), {recursive: true, force: true})
    }

    const
        vendor    = HARNESS_GENERATION_FAMILIES[family],
        appName   = path.basename(sourceBundle),
        staging   = path.join(directory, STAGING_PREFIX + randomUUID()),
        stagedApp = path.join(staging, appName),
        verdict   = {id: null, shortVersion: null, buildVersion: null};

    const reject = reason => {
        fs.rmSync(staging, {recursive: true, force: true});
        ledger.rejected = [...ledger.rejected, {...verdict, source, at: now().toISOString(), reason}].slice(-MAX_REJECTIONS);
        writeLedger(directory, ledger);
        return {admitted: false, id: verdict.id, appBundle: null, binaryPath: null, reason}
    };

    // A host step that throws is that step's refusal, never an escape that skips the ledger.
    const attempt = async (step, ...args) => {
        try { return await host[step](...args) } catch { return null }
    };

    fs.mkdirSync(staging, {mode: 0o700});

    try {
        await host.copyBundle(sourceBundle, stagedApp)
    } catch {
        return reject('copy-failed')
    }

    const info = await attempt('readBundleInfo', stagedApp);
    Object.assign(verdict, {shortVersion: info?.shortVersion || null, buildVersion: info?.buildVersion || null});

    if (!info?.bundleId || !verdict.shortVersion || !verdict.buildVersion || !isPlainName(info.executable)) return reject('bundle-metadata-invalid');
    if (info.bundleId !== vendor.bundleId) return reject('bundle-identity-mismatch');

    const signature = await attempt('inspectSignature', stagedApp);

    if (!signature?.verified)                return reject('signature-invalid');
    if (signature.teamId !== vendor.teamId)  return reject('team-identity-mismatch');

    try {
        verdict.id = harnessGenerationId({...info, cdhash: signature.cdhash})
    } catch {
        return reject('identity-invalid')
    }

    if (expectedShortVersion !== null && verdict.shortVersion !== expectedShortVersion) return reject('bundle-version-mismatch');
    if (!await attempt('assessGatekeeper', stagedApp)) return reject('gatekeeper-rejected');
    if (typeof host.probe !== 'function')              return reject('family-probe-unavailable');

    const probed = await attempt('probe', {binaryPath: path.join(stagedApp, 'Contents', 'MacOS', info.executable)});
    if (!probed?.available) return reject(`probe-refused:${probed?.reason ?? 'error'}`);

    const target = path.join(directory, verdict.id);

    if (fs.existsSync(target)) {
        // Only admitted copies are ever renamed into place; one whose seal no longer verifies was
        // altered after admission and is reported, never silently replaced.
        const existing = await attempt('inspectSignature', path.join(target, appName));
        if (!existing?.verified || existing.cdhash !== signature.cdhash) return reject('existing-generation-invalid');
        fs.rmSync(staging, {recursive: true, force: true})
    } else {
        fs.renameSync(staging, target)
    }

    const known = ledger.admitted.find(entry => entry.id === verdict.id);

    if (known?.retiredAt) {
        // a retired build admitted again has its copy back, so it is no longer retired
        delete known.retiredAt;
        writeLedger(directory, ledger)
    } else if (!known) {
        ledger.admitted.push({
            id          : verdict.id,
            bundleId    : info.bundleId,
            shortVersion: verdict.shortVersion,
            buildVersion: verdict.buildVersion,
            cdhash      : signature.cdhash,
            teamId      : signature.teamId,
            appName,
            executable  : info.executable,
            source,
            at          : now().toISOString()
        });
        writeLedger(directory, ledger)
    }

    const appBundle = path.join(target, appName);
    return {admitted: true, id: verdict.id, appBundle, binaryPath: path.join(appBundle, 'Contents', 'MacOS', info.executable), reason: null}
}

/**
 * @summary Removes the copies of a family's admitted generations that nothing holds: every present
 * generation except the newest two (the selected one and its rollback) and the ones `held` names. A
 * removed copy's ledger entry stays, stamped `retiredAt`, so the build is never selected or acquired
 * again. The copy a build rejected at binding left behind goes too, unless `held` names it. Runs on the
 * family's admission chain and calls `held` there, in the same synchronous step as the removals, so
 * neither an admission nor a new reference lands between the check and a removal.
 * A `held` that throws keeps every copy, and the result carries its message.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {Function} options.held `() => Iterable<String>`: the generation ids something holds now.
 * @param {Function} [options.now] Clock seam.
 * @returns {Promise<{retired: String[], kept: String[], reason?: String}>} Ids, newest first, rejected copies last.
 * @throws {Error} `root-must-be-absolute`, `unknown-family` or `ledger-invalid`.
 */
export function retireHarnessGenerations({root, family, held, now = () => new Date()} = {}) {
    return onChain(familyDirectory(root, family), directory => retire({directory, held, now}))
}

/** @summary One serialized retirement run; see {@link retireHarnessGenerations}. */
function retire({directory, held, now}) {
    const
        ledger  = readLedger(directory),
        present = [...ledger.admitted].reverse()
            .filter(entry => fs.existsSync(path.join(directory, entry.id, entry.appName, 'Contents', 'MacOS', entry.executable))),
        // a build rejected at binding left `admitted` with its copy in place
        rejected = ledger.rejected.filter(entry => isBindingRejection(entry) && isHarnessGenerationId(entry.id) &&
            !ledger.admitted.some(admitted => admitted.id === entry.id) && fs.existsSync(path.join(directory, entry.id))),
        retired  = [];

    let keep;

    try {
        const newestProven = present.find(entry => Boolean(entry.provenAt));

        keep = new Set([
            ...present.slice(0, KEPT_NEWEST).map(entry => entry.id),
            ...(newestProven ? [newestProven.id] : []),
            ...held()
        ])
    } catch (error) {
        return {retired, kept: present.map(entry => entry.id), reason: error?.message ?? String(error)}
    }

    for (const entry of present) {
        if (keep.has(entry.id)) continue;

        fs.rmSync(path.join(directory, entry.id), {recursive: true, force: true});
        entry.retiredAt = now().toISOString();
        retired.push(entry.id)
    }

    if (retired.length > 0) writeLedger(directory, ledger);

    for (const entry of rejected) {
        if (keep.has(entry.id)) continue;

        fs.rmSync(path.join(directory, entry.id), {recursive: true, force: true});
        retired.push(entry.id)
    }

    return {retired, kept: present.filter(entry => keep.has(entry.id)).map(entry => entry.id)}
}

/**
 * @summary Records that a Start's project binding succeeded on an admitted generation. Its first bound
 * Start proves it: from then on it is a fallback that a refused binding on a newer build retries on,
 * and a refusal on it never counts against it. Runs on the family's chain.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {String} options.id The generation the bound Start ran.
 * @param {Function} [options.now] Clock seam.
 * @returns {Promise<{proven: Boolean}>} `true` only for the Start that proved it; an already proven or
 * unknown generation records nothing.
 * @throws {Error} `root-must-be-absolute`, `unknown-family` or `ledger-invalid`.
 */
export function markHarnessGenerationProven({root, family, id, now = () => new Date()} = {}) {
    return onChain(familyDirectory(root, family), directory => {
        const
            ledger = readLedger(directory),
            entry  = ledger.admitted.find(admitted => admitted.id === id);

        if (!entry || entry.provenAt) return {proven: false};

        entry.provenAt = now().toISOString();
        // an early refusal a proven build once had no longer counts toward its rejection
        delete entry.bindingRefusal;
        writeLedger(directory, ledger);
        return {proven: true}
    })
}

/**
 * @summary Weighs a refused project binding against the unproven generation that ran it, after a retry on a
 * proven generation bound: that retry is what makes the refusal the build's. A `late` refusal rejects the
 * generation. An `early` one is inconclusive the first time and is kept as `bindingRefusal`; the same early
 * code again rejects. A rejected generation leaves `admitted` for `rejected`, with `binding-refused:<code>`
 * as its reason and `bindingProofRevision` identifying the proof that failed. Older verdicts omit
 * the revision. A proven or unknown generation records nothing. Runs on the family's chain.
 * @param {Object} options
 * @param {String} options.root Absolute store root.
 * @param {String} options.family A key of {@link HARNESS_GENERATION_FAMILIES}.
 * @param {String} options.id The generation whose Start was refused.
 * @param {String} options.code The refusal code.
 * @param {'early'|'late'} options.weight The code's weight for the build.
 * @param {Function} [options.now] Clock seam.
 * @returns {Promise<{rejected: Boolean}>}
 * @throws {Error} `root-must-be-absolute`, `unknown-family` or `ledger-invalid`.
 */
export function recordHarnessGenerationBindingRefusal({root, family, id, code, weight, now = () => new Date()} = {}) {
    return onChain(familyDirectory(root, family), directory => {
        const
            ledger = readLedger(directory),
            index  = ledger.admitted.findIndex(admitted => admitted.id === id),
            entry  = ledger.admitted[index];

        if (!entry || entry.provenAt) return {rejected: false};

        if (weight === 'early' && entry.bindingRefusal?.code !== code) {
            entry.bindingRefusal = {code, at: now().toISOString()};
            writeLedger(directory, ledger);
            return {rejected: false}
        }

        ledger.admitted.splice(index, 1);
        ledger.rejected = [...ledger.rejected, {id, shortVersion: entry.shortVersion, buildVersion: entry.buildVersion,
            source: entry.source, at: now().toISOString(), reason: `${BINDING_REASON}${code}`, bindingProofRevision: 1}].slice(-MAX_REJECTIONS);
        writeLedger(directory, ledger);
        return {rejected: true}
    })
}

/**
 * @summary Whether a `rejected` ledger entry is a build whose project binding was refused while a proven one
 * bound, as {@link recordHarnessGenerationBindingRefusal} writes it. The family updater decides re-admission.
 * @param {Object} entry One entry of a ledger's `rejected`.
 * @returns {Boolean}
 */
export function isBindingRejection(entry) {
    return typeof entry?.reason === 'string' && entry.reason.startsWith(BINDING_REASON)
}

/**
 * @summary The outermost `.app` bundle a harness binary path lies in, or `null` for a path outside one.
 * @param {String|null} binaryPath
 * @returns {String|null}
 */
export function appBundleOf(binaryPath) {
    const at = typeof binaryPath === 'string' ? binaryPath.indexOf('.app/') : -1;
    return at > 0 ? binaryPath.slice(0, at + 4) : null
}

/**
 * @summary Re-roots a configured family binary path inside its installed `.app` onto an admitted generation's copy.
 * @param {Object} options `{generation, binaryFamily, configuredBinaryPath, caller}`
 * @returns {String}
 * @throws {Error} When `configuredBinaryPath` lies outside the installed bundle matching `generation.appBundle`.
 */
export function harnessGenerationBinaryPath({generation, binaryFamily, configuredBinaryPath, caller = 'FleetLifecycleService'} = {}) {
    const installed = appBundleOf(configuredBinaryPath);
    if (!installed || path.basename(installed) !== path.basename(generation.appBundle)) {
        throw new Error(`${caller}: the '${binaryFamily}' binary '${configuredBinaryPath}' is not inside the installed ` +
            `${path.basename(generation.appBundle)}, so it cannot come from the ${generation.family} generation.`)
    }
    return path.join(generation.appBundle, path.relative(installed, configuredBinaryPath))
}

/**
 * @summary Builds the capability-proof launch descriptor for a seat launched from an admitted generation.
 * @param {Object} options `{harnessType, generation, configuredCodexBinary, caller}`
 * @returns {{harnessType: String, binaryPath: String, launchBinaryPath: String, harnessGeneration: Object}}
 */
export function harnessGenerationLaunch({harnessType, generation, configuredCodexBinary = null, caller = 'FleetLifecycleService'} = {}) {
    return {
        harnessType,
        binaryPath       : harnessType === 'codex-desktop'
            ? harnessGenerationBinaryPath({generation, binaryFamily: 'codex', configuredBinaryPath: configuredCodexBinary, caller})
            : generation.binaryPath,
        launchBinaryPath : generation.binaryPath,
        harnessGeneration: {family: harnessType, generationId: generation.id, shortVersion: generation.shortVersion, buildVersion: generation.buildVersion}
    }
}

/** @summary Default harness-generation store facade consumed by the Fleet lifecycle. */
export const HARNESS_GENERATION_STORE = Object.freeze({
    list                : listHarnessGenerations,
    markProven          : markHarnessGenerationProven,
    materialize         : materializeHarnessGeneration,
    readBundleInfo      : readHarnessBundleInfo,
    readLedger          : readHarnessGenerationLedger,
    recordBindingRefusal: recordHarnessGenerationBindingRefusal,
    retire              : retireHarnessGenerations
});
