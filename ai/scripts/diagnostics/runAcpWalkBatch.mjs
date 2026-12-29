#!/usr/bin/env node

/**
 * @module ai/scripts/diagnostics/runAcpWalkBatch
 * @summary Runs bounded, parallel `acpWalk.mjs --only install,hello --fresh-home` checks across
 * ACP registry entries inside an isolated, secret-free runner and writes scrubbed JSON reports
 * plus `batch-meta.json` for the table publisher.
 *
 * Designed for Job 1 of `.github/workflows/acp-agent-table.yml` (`permissions: {}`, zero secrets):
 * - Limits concurrency (default `10`) and enforces a hard per-agent wall-clock timeout so the full
 *   batch finishes well within the workflow budget.
 * - Always records structured failure metadata even when a child process exits nonzero, crashes
 *   before writing its report, or hangs until killed by the per-agent timeout.
 * - Supports `--fixture-command` and `--agents` for fast, offline, deterministic PR smoke checks.
 */

import {spawn}                         from 'node:child_process';
import fs                              from 'node:fs';
import path                            from 'node:path';
import process                         from 'node:process';
import {fileURLToPath}                 from 'node:url';
import {Command, InvalidArgumentError} from 'commander';
import {
    evaluateAgentRunnability,
    parseRegistryDocument
}                                      from '../../services/fleet/acp/registrySchema.mjs';
import {isEntryModule}                 from '../../services/shared/isEntryModule.mjs';

const
    __filename           = fileURLToPath(import.meta.url),
    SCRIPT_DIR           = path.dirname(__filename),
    REPO_ROOT            = path.resolve(SCRIPT_DIR, '../../..'),
    DEFAULT_REGISTRY     = path.join(REPO_ROOT, 'ai/services/fleet/acp/registrySnapshot.json'),
    DEFAULT_WALK_SCRIPT  = path.join(SCRIPT_DIR, 'acpWalk.mjs'),
    DEFAULT_CONCURRENCY  = 10,
    DEFAULT_TIMEOUT_SEC  = 90,
    FETCH_TIMEOUT_MS     = 15000,
    STDERR_EXCERPT_LIMIT = 500;

/**
 * @summary Parses a positive integer CLI option.
 * @param {String} value
 * @returns {Number}
 */
function parsePositiveInt(value) {
    const num = Number(value);

    if (!Number.isInteger(num) || num <= 0) {
        throw new InvalidArgumentError('Expected a positive integer.')
    }

    return num
}

/**
 * @summary Parses repeatable `--fixture-command <agentId>=<commandLine>` entries.
 * @param {String} pair
 * @param {Object} acc
 * @returns {Object}
 */
function collectFixtureCommand(pair, acc) {
    const at = pair.indexOf('=');

    if (at < 1) {
        throw new InvalidArgumentError('Expected <agentId>=<commandLine>.')
    }

    const
        agentId = pair.slice(0, at).trim(),
        command = pair.slice(at + 1).trim();

    if (!agentId || !command) {
        throw new InvalidArgumentError('Expected non-empty <agentId>=<commandLine>.')
    }

    return {...acc, [agentId]: command}
}

/**
 * @summary Loads and validates a registry JSON document from disk, optionally fetching a live URL
 * first and falling back to the local snapshot on network or validation failure. Marks
 * `registryAuthoritative: true` ONLY when a live registry fetch succeeded with zero rejected
 * entries (or when an explicit local file explicitly declared `registryAuthoritative: true` with
 * zero rejected entries), so fallback or partial snapshots never declare false removals.
 * @param {Object}      options
 * @param {String}      options.registryFile
 * @param {String|null} [options.fetchRegistryUrl=null]
 * @param {Function}    [options.fetchImpl=globalThis.fetch]
 * @returns {Promise<{agents: Object[], rawDocument: Object, registryAuthoritative: Boolean, source: String, version: String}>}
 */
export async function loadRegistryForBatch({
    registryFile     = DEFAULT_REGISTRY,
    fetchRegistryUrl = null,
    fetchImpl        = globalThis.fetch
} = {}) {
    let fellBack = false;

    if (fetchRegistryUrl && typeof fetchImpl === 'function') {
        try {
            const response = await fetchImpl(fetchRegistryUrl, {
                headers: {Accept: 'application/json'},
                signal : AbortSignal.timeout(FETCH_TIMEOUT_MS)
            });

            if (response.ok) {
                const
                    raw    = await response.json(),
                    parsed = parseRegistryDocument(raw);

                if (parsed.ok && parsed.agents.length > 0) {
                    const registryAuthoritative = (parsed.rejected?.length ?? 0) === 0;

                    return {
                        agents     : parsed.agents,
                        rawDocument: {
                            agents        : parsed.agents,
                            registryAuthoritative,
                            registrySource: 'live',
                            version       : parsed.version
                        },
                        registryAuthoritative,
                        source : 'live',
                        version: parsed.version
                    }
                }
            }

            fellBack = true;
            console.warn(`[acp-walk-batch] Live registry fetch returned unusable response; falling back to ${registryFile}`)
        } catch (error) {
            fellBack = true;
            console.warn(`[acp-walk-batch] Live registry fetch failed (${error.message}); falling back to ${registryFile}`)
        }
    }

    const
        raw    = JSON.parse(fs.readFileSync(registryFile, 'utf8')),
        parsed = parseRegistryDocument(raw);

    if (!parsed.ok) {
        throw new Error(`Invalid ACP registry document at ${registryFile}: ${parsed.reason}`)
    }

    const
        source                = fellBack ? 'fallback' : 'file',
        registryAuthoritative = !fellBack && raw?.registryAuthoritative === true && (parsed.rejected?.length ?? 0) === 0;

    return {
        agents     : parsed.agents,
        rawDocument: {
            agents        : parsed.agents,
            registryAuthoritative,
            registrySource: source,
            version       : parsed.version
        },
        registryAuthoritative,
        source,
        version    : parsed.version
    }
}

/**
 * @summary Selects which registry agents to walk on this host platform/architecture.
 * @param {Object[]}    agents
 * @param {Object}      [options={}]
 * @param {String[]|null} [options.onlyAgents=null]
 * @param {Boolean}     [options.includeAll=false]
 * @param {String}      [options.platform=process.platform]
 * @param {String}      [options.arch=process.arch]
 * @returns {Object[]}
 */
export function selectAgentsForBatch(agents, {
    onlyAgents = null,
    includeAll = false,
    platform   = process.platform,
    arch       = process.arch
} = {}) {
    if (Array.isArray(onlyAgents) && onlyAgents.length > 0) {
        const wanted = new Set(onlyAgents);
        return agents.filter(agent => wanted.has(agent.id))
    }

    if (includeAll) {
        return [...agents]
    }

    return agents.filter(agent => {
        const run = evaluateAgentRunnability(agent, {
            arch,
            availableCommands: {npx: true, uvx: false},
            platform
        });

        return run.runnable
    })
}

/**
 * @summary Terminates a detached child process group safely.
 * @param {import('node:child_process').ChildProcess} child
 * @private
 */
function killProcessGroup(child) {
    if (!child?.pid) return;

    try {
        process.kill(-child.pid, 'SIGKILL')
    } catch {
        try {
            child.kill('SIGKILL')
        } catch {
            // Already exited.
        }
    }
}

/**
 * @summary Runs one isolated `acpWalk.mjs --agent <id> --fresh-home --only install,hello` child
 * process with a hard wall-clock timeout and returns structured report metadata.
 * @param {Object}      options
 * @param {String}      options.agentId
 * @param {String|null} [options.agentVersion=null]
 * @param {String}      options.outDir
 * @param {Number}      options.timeoutMs
 * @param {String}      [options.walkScript=DEFAULT_WALK_SCRIPT]
 * @param {String|null} [options.fixtureCommand=null]
 * @param {String|null} [options.registryFile=null]
 * @param {Number|null} [options.startTimeoutMs=null]
 * @param {Object}      [options.baseEnv=process.env]
 * @returns {Promise<{agentId: String, agentVersion: String|null, exitCode: Number|null, reportFile: String, reportPresent: Boolean, runnerError: String, signal: String|null, timedOut: Boolean}>}
 */
export function runSingleAgentWalk({
    agentId,
    agentVersion   = null,
    outDir,
    timeoutMs,
    walkScript     = DEFAULT_WALK_SCRIPT,
    fixtureCommand = null,
    registryFile   = null,
    startTimeoutMs = null,
    baseEnv        = process.env
}) {
    const
        reportFile = path.join(outDir, `${agentId}.json`),
        args       = [
            walkScript,
            '--agent', agentId,
            '--fresh-home',
            '--only', 'install,hello',
            '--out', reportFile
        ];

    if (registryFile) {
        args.push('--registry-file', registryFile)
    }

    if (fixtureCommand) {
        args.push('--command', fixtureCommand)
    }

    // Minimal clean environment: never forward GitHub tokens or arbitrary host secrets into foreign agents.
    const childEnv = {
        HOME  : baseEnv.HOME || '/tmp',
        LANG  : baseEnv.LANG || 'C.UTF-8',
        PATH  : baseEnv.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        TMPDIR: baseEnv.TMPDIR || '/tmp'
    };

    if (Number.isFinite(startTimeoutMs) && startTimeoutMs > 0) {
        childEnv.NEO_FLEET_ACP_START_TIMEOUT_MS = String(startTimeoutMs)
    }

    return new Promise(resolve => {
        const child = spawn(process.execPath, args, {
            cwd        : REPO_ROOT,
            detached   : process.platform !== 'win32',
            env        : childEnv,
            stdio      : ['ignore', 'pipe', 'pipe'],
            windowsHide: true
        });

        let stderr   = '',
            timedOut = false,
            settled  = false;

        const timer = setTimeout(() => {
            timedOut = true;
            killProcessGroup(child)
        }, timeoutMs);

        child.stderr.on('data', chunk => {
            if (stderr.length < STDERR_EXCERPT_LIMIT * 2) {
                stderr += chunk.toString('utf8')
            }
        });

        const finalize = ({exitCode = null, signal = null, spawnError = null}) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);

            let reportPresent = false;

            if (fs.existsSync(reportFile)) {
                try {
                    const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));

                    reportPresent = Boolean(parsed && typeof parsed === 'object' && Array.isArray(parsed.steps))
                } catch {
                    reportPresent = false
                }
            }

            const runnerError = spawnError
                ? spawnError.message
                : timedOut
                    ? `walk timed out after ${Math.round(timeoutMs / 1000)} s`
                    : (exitCode !== 0 && !reportPresent
                        ? (stderr.trim().slice(0, STDERR_EXCERPT_LIMIT) || `acpWalk exited with code ${exitCode ?? 'null'}`)
                        : '');

            resolve({
                agentId,
                agentVersion,
                exitCode,
                reportFile   : path.basename(reportFile),
                reportPresent,
                runnerError,
                signal,
                timedOut
            })
        };

        child.once('error', error => finalize({spawnError: error}));
        child.once('close', (code, signal) => finalize({exitCode: code, signal}))
    })
}

/**
 * @summary Executes a bounded parallel batch of ACP `install,hello` walks and writes per-agent
 * report files plus `batch-meta.json`.
 * @param {Object}        options
 * @param {Object[]}      options.agents
 * @param {String}        options.outDir
 * @param {Number}        [options.concurrency=DEFAULT_CONCURRENCY]
 * @param {Number}        [options.timeoutMs=DEFAULT_TIMEOUT_SEC*1000]
 * @param {Object}        [options.fixtureCommands={}]
 * @param {String|null}   [options.registryFile=null]
 * @param {String}        [options.walkScript=DEFAULT_WALK_SCRIPT]
 * @param {Number|null}   [options.startTimeoutMs=null]
 * @param {Function}      [options.runner=runSingleAgentWalk]
 * @returns {Promise<{results: Object[], metaPath: String}>}
 */
export async function runWalkBatch({
    agents,
    outDir,
    concurrency           = DEFAULT_CONCURRENCY,
    timeoutMs             = DEFAULT_TIMEOUT_SEC * 1000,
    fixtureCommands       = {},
    registryFile          = null,
    registryAuthoritative = false,
    registrySource        = 'file',
    walkScript            = DEFAULT_WALK_SCRIPT,
    startTimeoutMs        = null,
    runner                = runSingleAgentWalk
}) {
    fs.mkdirSync(outDir, {recursive: true});

    const
        queue       = [...agents],
        results     = new Array(queue.length),
        workerCount = Math.max(1, Math.min(concurrency, queue.length || 1));

    let nextIndex = 0;

    const worker = async () => {
        while (nextIndex < queue.length) {
            const
                index   = nextIndex++,
                agent   = queue[index],
                fixture = fixtureCommands[agent.id] ?? null;

            results[index] = await runner({
                agentId       : agent.id,
                agentVersion  : agent.version ?? null,
                fixtureCommand: fixture,
                outDir,
                registryFile,
                startTimeoutMs,
                timeoutMs,
                walkScript
            })
        }
    };

    if (queue.length > 0) {
        await Promise.all(Array.from({length: workerCount}, () => worker()))
    }

    const
        metaPath = path.join(outDir, 'batch-meta.json'),
        payload  = {
            agentCount           : results.length,
            concurrency,
            registryAuthoritative: Boolean(registryAuthoritative),
            registrySource,
            results,
            schemaVersion        : 1,
            timeoutSeconds       : Math.round(timeoutMs / 1000)
        };

    fs.writeFileSync(metaPath, `${JSON.stringify(payload, null, 2)}\n`);

    return {metaPath, results}
}

/**
 * @summary Parses command-line arguments for `runAcpWalkBatch`.
 * @param {String[]} argv
 * @returns {Object}
 */
function parseArgs(argv) {
    const program = new Command('runAcpWalkBatch')
        .description('Runs bounded parallel ACP install+hello checks in an isolated runner.')
        .requiredOption('--out-dir <dir>', 'directory where per-agent JSON reports and batch-meta.json are written')
        .option('--registry-file <file>', 'path to ACP registry JSON', DEFAULT_REGISTRY)
        .option('--fetch-registry <url>', 'optional live ACP registry URL to fetch before falling back to --registry-file')
        .option('--resolved-registry-out <file>', 'optional file path to write the validated registry snapshot used for this batch')
        .option('--agents <ids>', 'comma-separated agent IDs to walk (defaults to all Linux-runnable entries)', value =>
            value.split(',').map(item => item.trim()).filter(Boolean)
        )
        .option('--include-all', 'walk every registry entry regardless of host runnability', false)
        .option('--concurrency <n>', 'maximum parallel agent walks', parsePositiveInt, DEFAULT_CONCURRENCY)
        .option('--agent-timeout <seconds>', 'hard per-agent timeout in seconds', parsePositiveInt, DEFAULT_TIMEOUT_SEC)
        .option('--start-timeout-ms <ms>', 'optional NEO_FLEET_ACP_START_TIMEOUT_MS override for fast fixture smoke runs', parsePositiveInt)
        .option('--fixture-command <id=command>', 'repeatable local command override for deterministic smoke tests', collectFixtureCommand, {})
        .parse(argv);

    return program.opts()
}

/**
 * @summary CLI entrypoint.
 */
async function main() {
    const
        opts   = parseArgs(process.argv),
        loaded = await loadRegistryForBatch({
            fetchRegistryUrl: opts.fetchRegistry ?? null,
            registryFile    : opts.registryFile
        }),
        selected = selectAgentsForBatch(loaded.agents, {
            includeAll: opts.includeAll,
            onlyAgents: opts.agents ?? null
        });

    const resolvedRegistryFile = opts.resolvedRegistryOut
        ? path.resolve(opts.resolvedRegistryOut)
        : path.resolve(opts.registryFile);

    if (opts.resolvedRegistryOut) {
        fs.mkdirSync(path.dirname(resolvedRegistryFile), {recursive: true});
        fs.writeFileSync(resolvedRegistryFile, `${JSON.stringify(loaded.rawDocument, null, 2)}\n`)
    }

    console.log(`[acp-walk-batch] Registry (${loaded.source}): ${loaded.agents.length} agents total, walking ${selected.length} with concurrency=${opts.concurrency}, timeout=${opts.agentTimeout}s.`);

    const {results} = await runWalkBatch({
        agents               : selected,
        concurrency          : opts.concurrency,
        fixtureCommands      : opts.fixtureCommand,
        outDir               : opts.outDir,
        registryAuthoritative: loaded.registryAuthoritative,
        registryFile         : resolvedRegistryFile,
        registrySource       : loaded.source,
        startTimeoutMs       : opts.startTimeoutMs ?? null,
        timeoutMs            : opts.agentTimeout * 1000
    });

    const
        passedCount   = results.filter(item => item.exitCode === 0 && item.reportPresent).length,
        timedOutCount = results.filter(item => item.timedOut).length;

    console.log(`[acp-walk-batch] Done: ${results.length} walked (${passedCount} clean exit, ${timedOutCount} timed out).`)
}

if (isEntryModule(import.meta.url)) {
    main().catch(error => {
        console.error(`[acp-walk-batch] Fatal: ${error.message}`);
        process.exit(1)
    })
}
