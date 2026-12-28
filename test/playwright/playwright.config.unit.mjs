// First, so nothing the starting shell carries reaches what the resolver binds next
import './isolateUnitEnvironment.mjs';
import './configTemplateResolver.mjs';
import {formatStorageIsolationReachReport} from './runtimeStorageIsolationGuard.mjs';

import {defineConfig}                             from '@playwright/test';
import {existsSync, rmSync}                       from 'node:fs';
import os                                         from 'os';
import path                                       from 'path';
import {fileURLToPath}                            from 'url';
import {CHROMA_CLI_ENTRYPOINT, resolvePackageDir} from './chromaProcess.mjs';
import {resolveFreePortSync}                      from './resolveFreePort.mjs';
import {BRAIN_TIER, BRAIN_TIER_PACKAGES}          from '../../ai/scripts/diagnostics/denyCloudPlanePackages.loader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const repoRoot   = path.resolve(__dirname, '../..');

process.env.UNIT_TEST_MODE = 'true';

// Retry backoff bases resolve to 1ms for the whole unit run.
//
// These belong HERE rather than in the leaf. A `process.env.UNIT_TEST_MODE ? 1 : 1000` branch inside
// `leaf(...)` bakes imperative env-resolution into the declarative config SSOT, and a per-spec write
// to the resolved config mutates a singleton every other spec shares. The env layer is the sanctioned
// seam: the leaf keeps one declarative default, and the test context overrides it the same way any
// deployment would.
//
// What this buys is coverage that was previously traded away for seconds. A retry spec asserts the
// retry DEPTH and the terminal disposition; the sleep between attempts is not under test, so paying
// it in real wall-clock is pure cost. The leaseYield spec had already shrunk its `maxRetries` to fit
// a timeout — a workaround that quietly tested a shallower retry than production ships. Pinning the
// base lets those specs assert the real depth for free.
//
// A spec that genuinely tests timing must not rely on these values; it sets its own and says so.
process.env.NEO_KB_EMBEDDING_BACKOFF_BASE_MS = '1';

// The wake delivery projection reads the records directory the deployment declares
// (`fleet.wakeReceiverRecordsDir`, bound to this env), and a developer's environment may declare the
// real receiver's — so without this, a unit run silently reads that host's wake history. That is both
// a correctness problem (a health assertion passes or fails with the host's dispatch record) and a
// performance one: the block runs inside `healthcheck()`, so every call re-read the whole records
// directory, which is what pushed a timing-sensitive canary spec over its budget. Declaring a path
// that does not exist makes the block report its measured-absence shape, deterministically.
//
// The same rule holds for config: tests isolate BY CONSTRUCTION rather than by
// mutating and restoring shared state. A spec that needs real records injects `recordsDir`
// explicitly — see `wakeDeliveryReader.spec.mjs`, which writes its own temp tree.
process.env.NEO_WAKE_RECEIVER_RECORDS_DIR = path.join(os.tmpdir(), 'neo-unit-absent-wake-records');

// The Fleet's durable root (`fleet.dataDir`, bound to this env) holds the host's seat registry and the
// operator store every seat create claims. A spec that roots its registry elsewhere still creates seats
// whose claim reads this leaf, so each worker process gets its own root here, never the host's, and no
// two workers contend for one operator lock. Each process removes its own root when it exits.
const unitFleetRoot = path.join(os.tmpdir(), `neo-unit-fleet-${process.pid}`);

process.env.NEO_FLEET_DATA_DIR = unitFleetRoot;
// The harness-generation store defaults to the host's `~/.neo-ai/harnesses`, and an opted-in Start admits into it.
process.env.NEO_FLEET_HARNESS_GENERATIONS_ROOT = path.join(unitFleetRoot, 'harnesses');
// Installed ACP agent binaries and packages default to `~/.neo-ai/acp-agents` so seats outlive planes.
process.env.NEO_FLEET_ACP_INSTALL_ROOT = path.join(unitFleetRoot, 'acp-agents');
process.on('exit', () => rmSync(unitFleetRoot, {force: true, recursive: true}));

// Brain specs retain the Chroma capability by default. Body-focused runs do not select this
// project, so Playwright omits its setup dependency entirely instead of booting Chroma before it
// knows what the command selected. The structural boundary is deliberately conservative: a Brain
// test under either the legacy `ai/**` tree or canonical `src/evolution/**` may freely exercise
// Memory Core / KB transitively without maintaining a fragile filename allow-list, while every
// non-Brain spec remains a genuinely pure Node.js unit run.
export const brainTestMatch = /[\\/](?:ai|src[\\/]evolution)[\\/].*\.spec\.mjs$/;

// The daemon imports the eager Tier-1 + Memory Core config graph. Config-template unit specs
// intentionally unregister those singleton namespaces during their fixtures, so worker reuse can
// leave the redirected module cached after its namespace was removed. Give the daemon its own
// project/worker realm while retaining the same run-scoped Chroma capability.
export const orchestratorDaemonTestMatch =
    /[\\/]ai[\\/]daemons[\\/]orchestrator[\\/]daemon\.spec\.mjs$/;

// These config specs intentionally unregister and re-register their runtime namespaces. A reused
// worker cannot replay an already-cached template/base module after a namespace is deleted, so each
// destructive namespace-isolation spec gets its own process realm.
export const tier1ConfigTemplateTestMatch = /[\\/]ai[\\/]config\.template\.spec\.mjs$/;
export const knowledgeBaseConfigTemplateTestMatch =
    /[\\/]ai[\\/]mcp[\\/]server[\\/]knowledge-base[\\/]config\.template\.spec\.mjs$/;
export const memoryCoreConfigTemplateTestMatch =
    /[\\/]ai[\\/]mcp[\\/]server[\\/]memory-core[\\/]config\.template\.spec\.mjs$/;

// NOTE: this config carried a `unit-profiling` project for wall-clock-budget specs, isolated behind
// a `dependencies` barrier plus `workers: 1` so each measured on an uncontended CPU. Its only two
// members were the DevIndex profiling specs, and both — along with the isolation mechanism — moved
// to `neomjs/devindex` with the app. A project whose `testMatch` selects nothing does not fail; it
// reports zero tests and reads as passing, so the empty scaffold was removed rather than left as a
// green that means nothing. Reintroduce it here the same way if neo ever grows its own wall-clock
// budgets — a ratio or a loose timeout is NOT one, since those survive contention.

// Brain-tier install gate.
// The Brain root manifest owns the packages `BRAIN_TIER_PACKAGES` names — written once, in the
// denial loader, and asserted against here rather than repeated. Without a
// complete root install, Brain specs cannot even be COLLECTED — the gate therefore excludes every
// Brain-dependent project locally (one named skip line) instead of crashing mid-collection, while
// CI fails before collection. A normal `npm ci` restores the set. CI deliberately installs with
// `--ignore-scripts`, so its workflow rebuilds better-sqlite3 explicitly before invoking this config
// — which does nothing on `better-sqlite3@13`+, whose `binding.gyp` short-circuits npm's implicit
// node-gyp rebuild when the tarball already carries a prebuild for the host. The rebuild stays for
// the versions and platforms that genuinely build locally.
//
// Two graph-fixture hook specs live outside the `ai/**` path seam yet statically import
// `better-sqlite3`, so they are Brain-tier by function. Named here per this config's own
// named-match idiom — a THIRD brain-importing hook spec must be added explicitly (that is the
// fragility the path seam exists to avoid; keep the list at two).
export const brainHookTestMatch = /[\\/]hooks[\\/](codexContextHook|kimiTurnPresenceHook)\.spec\.mjs$/;

/**
 * @summary Current recovery path for an absent or partial Brain dependency set.
 *
 * `npm ci` is the fix in both layouts and leads for that reason: on a version that ships prebuilt
 * binaries the rebuild has nothing to do, so a reader whose tier is genuinely incomplete must not be
 * pointed at it first.
 * @type {String}
 */
export const BRAIN_TIER_SETUP_GUIDANCE =
    'Run `npm ci`. When reproducing CI with `--ignore-scripts`, versions that build the binding ' +
    'locally also need `npm rebuild better-sqlite3`.';

/**
 * @summary The host facts that decide WHICH native binary `better-sqlite3` will load.
 *
 * `glibcVersionRuntime` is absent on musl, which is how the package's own loader distinguishes the
 * two Linux builds. Reading it costs a full diagnostic report, so this runs once per config load.
 * @returns {{arch: String, isMusl: Boolean, platform: String}}
 */
export function sqliteHost() {
    return {
        arch    : process.arch,
        isMusl  : process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime,
        platform: process.platform
    }
}

/**
 * @summary Every location `better-sqlite3` may hold its native binary, in the order its own loader
 * tries them — so ONE of these existing is what "the binding is present" means.
 *
 * A single hardcoded path cannot express this, because the two majors produce disjoint layouts:
 * `12.x` has an `install` script (`prebuild-install || node-gyp rebuild`) that DOWNLOADS or compiles
 * the binary into `build/Release/`, and ships zero `.node` files in its tarball; `13.x` dropped the
 * install script and `prebuild-install` entirely and ships eight prebuilt binaries under
 * `prebuilds/<target>.node`, so `build/Release/` is never created. Probing only the latter reported a
 * healthy `13.x` install as a partial tier and failed CI before collection — a gate whose
 * whole purpose is refusing a silent skip, producing a silent false alarm instead.
 *
 * `linuxmusl` is a live third case rather than a hypothesis: it is a different filename on the same
 * platform and arch, so a musl runner reads a glibc-shaped probe as an absent binary.
 *
 * Mirrors `better-sqlite3/lib/binding.js#getBinding`. That function is the authority; if upstream
 * changes the convention this list is where it diverges, which is why the arms pin the target strings
 * against literals instead of recomputing them.
 * @param {Object} host As returned by {@link sqliteHost}.
 * @param {String} host.arch
 * @param {Boolean} host.isMusl
 * @param {String} host.platform
 * @returns {String[]} Package-relative paths; any one of them satisfies the requirement.
 */
export function nativeSqliteArtifacts({arch, isMusl, platform}) {
    return [
        path.join('prebuilds', `${isMusl ? 'linuxmusl' : platform}-${arch}.node`),
        path.join('build', 'Release', 'better_sqlite3.node'),
        path.join('build', 'Debug', 'better_sqlite3.node')
    ]
}

/**
 * @summary The consumable artifacts the install gate demands of each Brain-tier member.
 *
 * Keyed by {@link BRAIN_TIER} so the gate never spells a member's name. The spec asserts these keys
 * cover `BRAIN_TIER_PACKAGES` exactly, which turns a new member without a gate row into a red arm
 * instead of a silent gap. Computed per call because the native artifact list depends on the host.
 * @returns {Object<String, Array<String|String[]>>} Package name → requirements (see {@link hasBrainTier}).
 */
export function brainTierRequirements() {
    return {
        [BRAIN_TIER.sqlite]: ['lib/index.js', nativeSqliteArtifacts(sqliteHost())],
        [BRAIN_TIER.chroma]: ['dist/chromadb.mjs', CHROMA_CLI_ENTRYPOINT]
    }
}

/**
 * @summary Probes whether the Brain-tier set is installed AND consumable, as resolved from `rootDir`.
 * Directory names alone lie: a pruned or corrupt install can leave two empty husks that
 * false-green CI. The probe therefore checks each root's consumable entrypoint — for
 * `better-sqlite3` including the native binary (the thing a broken install actually
 * loses). It deliberately stops at artifact presence rather than `require()`: the only artifact
 * that realistically breaks without leaving a file-level trace is the native one.
 *
 * The husk check is why this cannot simply become `require.resolve`: resolution answers "is there an
 * entrypoint", never "is the native binary there", so it would report armed for
 * exactly the broken install this probe exists to catch. Resolution is used to find the package
 * DIRECTORY ({@link resolvePackageDir}); the file checks inside it are unchanged.
 *
 * **The entrypoint list is what each project ACTUALLY executes, not what the package advertises.**
 * `chromadb` carries two: Brain specs import `dist/chromadb.mjs`, and the `chroma-setup` dependency
 * this gate admits spawns {@link CHROMA_CLI_ENTRYPOINT}. Admitting on the first alone let a partial
 * install pass the gate and die at the heartbeat — an admission gate that proves a different
 * artifact from the one its dependent runs is not an admission gate.
 *
 * **A requirement is one string, or an array of interchangeable ones.** Every requirement must be
 * met; an array is met by any single member. The distinction is load-bearing in both directions —
 * `chromadb`'s two entrypoints are separate requirements because a dependent runs each, while
 * {@link nativeSqliteArtifacts} is one requirement with several spellings because only one binary is
 * ever loaded. Collapsing the first into an array would restore the partial install that died at the
 * heartbeat.
 * @param {String} rootDir Directory to resolve `node_modules` from — a repo root or a worktree.
 * @returns {Boolean}
 */
export function hasBrainTier(rootDir) {
    return Object.entries(brainTierRequirements()).every(([pkg, requirements]) => {
        const packageDir = resolvePackageDir(rootDir, pkg);

        return packageDir !== null && requirements.every(
            requirement => [requirement].flat().some(entry => existsSync(path.join(packageDir, entry)))
        )
    })
}

/**
 * @summary The CI admission rule for the Brain tier. A local base install SKIPS its brain
 * projects loudly (the gate's whole point); a CI environment with an absent or partial tier is
 * not a skip — it is silent coverage loss on a green run, so it must fail before collection.
 * @param {Object} options
 * @param {Boolean} options.brainPresent
 * @param {Boolean} options.isCI
 * @throws {Error} when CI runs without a complete Brain tier.
 */
export function assertBrainTierForEnvironment({brainPresent, isCI}) {
    if (isCI && !brainPresent) {
        throw new Error(
            `[playwright.config.unit] CI requires the complete Brain tier (${BRAIN_TIER_PACKAGES.join(', ')}) ` +
            'but it is absent or partial — a skipped brain matrix on a green CI run is silent coverage ' +
            `loss. ${BRAIN_TIER_SETUP_GUIDANCE}`
        )
    }
}

/**
 * @summary Builds the project list for a given Brain-tier state. Pure by injection: specs pass
 * the boolean and never read the environment, so the gate is testable from BOTH install tiers.
 * @param {Object} options
 * @param {Boolean} options.brainPresent
 * @returns {Object[]} Playwright project definitions, in the canonical run order.
 */
export function buildProjects({brainPresent}) {
    const bodyBulk = {
        name      : 'unit',
        testIgnore: [brainTestMatch, brainHookTestMatch]
    };

    if (!brainPresent) return [bodyBulk];

    return [{
        name     : 'chroma-setup',
        testMatch: /chroma\.setup\.mjs$/,
        teardown : 'chroma-teardown'
    }, {
        name     : 'chroma-teardown',
        testMatch: /chroma\.teardown\.mjs$/
    },
        bodyBulk,
    {
        name        : 'unit-brain',
        dependencies: ['chroma-setup'],
        testIgnore  : [
            orchestratorDaemonTestMatch,
            tier1ConfigTemplateTestMatch,
            knowledgeBaseConfigTemplateTestMatch,
            memoryCoreConfigTemplateTestMatch
        ],
        testMatch   : [brainTestMatch, brainHookTestMatch]
    }, {
        name        : 'unit-brain-orchestrator-daemon',
        dependencies: ['chroma-setup'],
        testMatch   : orchestratorDaemonTestMatch
    }, {
        name        : 'unit-brain-tier1-config',
        dependencies: ['chroma-setup'],
        testMatch   : tier1ConfigTemplateTestMatch
    }, {
        name        : 'unit-brain-knowledge-base-config',
        dependencies: ['chroma-setup'],
        testMatch   : knowledgeBaseConfigTemplateTestMatch
    }, {
        name        : 'unit-brain-memory-core-config',
        dependencies: ['chroma-setup'],
        testMatch   : memoryCoreConfigTemplateTestMatch
    }];
}

/**
 * @summary Builds the environment-specific unit-run policy without hiding CI semantics in module state.
 *
 * CI's measured four-worker run remains the isolation instrument; local workers stay unconstrained because
 * local ordering cannot prove that surface. Retries remain held at two, while `failOnFlakyTests` makes a
 * green-after-retry outcome disqualifying instead of silently moving either measurement variable.
 * @param {Object} options
 * @param {Boolean} options.isCI
 * @returns {Object}
 */
export function buildUnitRunPolicy({isCI}) {
    const reporter = [['json', {outputFile: path.join(__dirname, 'test-results/unit/test-results.json')}]];

    isCI && reporter.unshift(['github']);

    return {
        failOnFlakyTests: isCI,
        forbidOnly      : isCI,
        reporter,
        // Keep the measured `workers: 4` flip and its held retry variable together. A retry-pass is
        // now disqualifying in CI; changing either count would move the experiment instead.
        retries: isCI ? 2 : 0,
        workers: isCI ? 4 : undefined
    }
}

const
    isCI         = !!process.env.CI,
    brainPresent = hasBrainTier(repoRoot);

assertBrainTierForEnvironment({brainPresent, isCI});

if (!brainPresent) {
    console.info(
        '[playwright.config.unit] Brain-tier set is absent or partial — skipping chroma-setup + ' +
        `unit-brain* projects. ${BRAIN_TIER_SETUP_GUIDANCE}`
    );
}

if (brainPresent && !process.env.TEST_WORKER_INDEX && !process.env.NEO_CHROMA_PORT_TEST) {
    process.env.NEO_CHROMA_PORT_TEST = String(resolveFreePortSync());
}

if (!process.env.TEST_WORKER_INDEX) {
    console.info(formatStorageIsolationReachReport());
}

export default defineConfig({
    testDir      : path.join(__dirname, 'unit'),
    outputDir    : path.join(__dirname, 'test-results/unit'),
    fullyParallel: true,
    ...buildUnitRunPolicy({isCI}),
    use     : {trace: 'on-first-retry'},
    projects: buildProjects({brainPresent})
});
