#!/usr/bin/env node
/**
 * @module ai/scripts/setup/packMcpServer
 * @summary Assembles standalone MCP server npm packages from their static import closure, runtime
 * assets, tracked config overlays, and `server.json` manifest.
 *
 * This repository is `private` and is never published whole. An outside developer's MCP client
 * needs one server that runs with no checkout, no Agent OS, and no native dependency, and the MCP
 * Registry needs an npm package whose `mcpName` equals its manifest `name`. Each packaged target
 * is therefore the closure of its entrypoints and nothing more, copied with its paths intact so
 * every relative import resolves identically outside the checkout.
 *
 * **One declaration owns each target's package identity:** `<serverDir>/server.json`. Its `name`
 * supplies `mcpName`, and its npm `packages` entry supplies the published package name and version.
 * Renaming a package is a one-line change there, so the registry entry cannot drift from npm.
 *
 * **Overlays are written the way `prepare` writes them on a clean clone** — from tracked
 * `config.template.mjs` files through `initTier1Config` and `initConfigs`. An npm/registry install
 * never runs `prepare`, so the standalone package embeds generated overlays derived strictly from
 * tracked templates; local operator deltas in this checkout can never ship.
 *
 * @example
 * npm run ai:pack-memory-core -- --out /tmp/neo-memory-core
 * (cd /tmp/neo-memory-core && npm pack)
 */

import {parse}                        from 'acorn';
import {Command}                      from 'commander';
import {execFileSync}                 from 'node:child_process';
import fs                             from 'node:fs';
import {builtinModules}               from 'node:module';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath}                from 'node:url';
import {initConfigs, initTier1Config} from './initServerConfigs.mjs';
import {isEntryModule}                from '../../services/shared/isEntryModule.mjs';

const
    brainRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'),
    OVERLAY   = 'config.mjs',
    TEMPLATE  = 'config.template.mjs';

/**
 * Heavy Agent OS or native packages that must never enter standalone `npx` closures.
 * @type {ReadonlyArray<String>}
 */
export const FORBIDDEN_RUNTIME_DEPS = Object.freeze([
    'better-sqlite3',
    'chromadb',
    '@google/generative-ai',
    'playwright'
]);

/**
 * @summary Generates the README for the packaged Neural Link server.
 * @param {Object} manifest Generated `package.json` manifest.
 * @returns {String}
 */
function neuralLinkReadme({name, description}) {
    return `# ${name}

${description} The [Neural Link](https://neomjs.com) MCP server, packaged to run with no checkout:
your coding agent inspects and verifies the neo.mjs app it is building, live.

## Use it

Claude Code (\`.mcp.json\` in your workspace):

\`\`\`json
{"mcpServers": {"neural-link": {"command": "npx", "args": ["-y", "${name}"]}}}
\`\`\`

Codex (\`.codex/config.toml\` in a trusted project):

\`\`\`toml
[mcp_servers.neural-link]
command = "npx"
args    = ["-y", "${name}"]
\`\`\`

Then let the app connect in development: \`"useAiClient": "development"\` in its \`neo-config.json\`.
Workspaces created by \`npx neo-app\` are set up this way already.

## What it writes

Logs go to \`~/.neo-ai/neural-link/logs\`. In environments with a read-only \`HOME\`, pass
\`--data-root <dir>\` (or set \`NEO_NL_DATA_ROOT=<dir>\`) to relocate the standalone root and logs;
inherited \`NEO_PLANE_DATA_ROOT\` from another Agent OS deployment is intentionally ignored. The Bridge
listens on \`127.0.0.1:8081\`; set \`NEO_NL_PORT\` to use another port. Nothing else on the machine is touched.

MIT licensed. Source: https://github.com/neomjs/neo-agent-brain/tree/dev/ai/mcp/server/neural-link
`
}

/**
 * @summary Generates the README for the packaged standalone Memory Core server.
 * @param {Object} manifest Generated `package.json` manifest.
 * @returns {String}
 */
function memoryCoreReadme({name, description}) {
    return `# ${name}

${description} Zero-daemon cross-harness episodic memory powered by append-locked JSONL WAL segments
and a derived \`node:sqlite\` FTS5 lexical index — no Docker, no native C++ addons, and no embedding server.

## Use it

Claude Code (\`.mcp.json\` in your workspace):

\`\`\`json
{"mcpServers": {"memory-core": {"command": "npx", "args": ["-y", "${name}"]}}}
\`\`\`

Codex (\`.codex/config.toml\` in a trusted project):

\`\`\`toml
[mcp_servers.memory-core]
command = "npx"
args    = ["-y", "${name}"]
\`\`\`

Workspaces created with \`npx neo-app --memory\` configure this server alongside Neural Link automatically.

## Local Timeline & Search Explorer

Inspect cross-harness sessions, FTS5 search results, and structured facets locally in your browser:

\`\`\`bash
npx -y ${name} ui
\`\`\`

## Storage & promotion

Turns are appended to \`~/.neo-ai/memory-core/wal/wal-YYYY-MM-DD.jsonl\` and indexed in
\`~/.neo-ai/memory-core/index.sqlite\` scoped by resolved git remote / repository root.
Logs go to \`~/.neo-ai/memory-core/logs\`. Promote standalone segments into a full Agent OS plane with:

\`\`\`bash
npx -y ${name} promote --target-wal-dir <walDir> --target-graph-db <graphSqlite> --owner <agentIdentity>
\`\`\`

MIT licensed. Source: https://github.com/neomjs/neo-agent-brain/tree/dev/ai/mcp/server/memory-core
`
}

/**
 * @summary Declarative packaging registry keyed by MCP server folder name.
 *
 * Each target entry declares:
 * - `serverDir` — checkout-relative directory holding `<serverDir>/server.json`; published `bin` resolves to `<serverDir>/standalone.mjs`.
 * - `entrypoints` — checkout-relative `.mjs` entrypoints whose static import closure defines shipped code.
 * - `assets` — runtime files read by path (`openapi.yaml`, `server.json`) that static import walks cannot reach.
 * - `keywords` — curated, unique lowercase kebab-case npm discovery keywords emitted into the packaged `package.json`.
 * - `scripts` — optional npm `scripts` map copied into the packaged `package.json`, or `null`.
 * - `readme` — function receiving the generated manifest and returning the package `README.md`.
 *
 * @type {Object<String, {serverDir: String, entrypoints: ReadonlyArray<String>, assets: ReadonlyArray<String>, keywords: ReadonlyArray<String>, scripts: Object|null, readme: Function}>}
 */
export const PACK_TARGETS = Object.freeze({
    'neural-link': Object.freeze({
        serverDir  : 'ai/mcp/server/neural-link',
        entrypoints: Object.freeze([
            'ai/mcp/server/neural-link/standalone.mjs',
            'ai/mcp/server/neural-link/mcp-server.mjs',
            'ai/mcp/server/neural-link/run-bridge.mjs'
        ]),
        assets: Object.freeze([
            'ai/mcp/server/neural-link/openapi.yaml',
            'ai/mcp/server/neural-link/server.json'
        ]),
        keywords: Object.freeze([
            'mcp',
            'model-context-protocol',
            'ai-agent',
            'claude-code',
            'codex',
            'gemini-cli',
            'neomjs',
            'browser-automation',
            'vdom',
            'devtools',
            'frontend-debugging',
            'playwright',
            'web-workers',
            'dom-inspection',
            'live-debugging'
        ]),
        scripts: Object.freeze({
            'ai:server-neural-link': 'node ./ai/mcp/server/neural-link/run-bridge.mjs'
        }),
        readme: neuralLinkReadme
    }),
    'memory-core': Object.freeze({
        serverDir  : 'ai/mcp/server/memory-core',
        entrypoints: Object.freeze([
            'ai/mcp/server/memory-core/standalone.mjs'
        ]),
        assets: Object.freeze([
            'ai/mcp/server/memory-core/openapi.yaml',
            'ai/mcp/server/memory-core/server.json',
            'ai/mcp/server/memory-core/ui'
        ]),
        keywords: Object.freeze([
            'mcp',
            'model-context-protocol',
            'ai-agent',
            'claude-code',
            'codex',
            'gemini-cli',
            'neomjs',
            'agent-memory',
            'persistent-memory',
            'sqlite',
            'fts5',
            'knowledge-graph',
            'rag',
            'session-memory',
            'llm-memory'
        ]),
        scripts: null,
        readme : memoryCoreReadme
    })
});

/**
 * @summary Every node of an acorn AST, depth-first.
 * @param {Object} node AST node.
 * @param {Function} visit Visitor callback.
 */
function walk(node, visit) {
    visit(node);

    for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
            if (child && typeof child.type === 'string') walk(child, visit);
        }
    }
}

/**
 * @summary Collects static imports, re-exports, and string-literal dynamic imports from ESM source.
 * @param {String} source Module source text.
 * @returns {String[]}
 */
export function moduleSpecifiers(source) {
    const specifiers = [];

    walk(parse(source, {ecmaVersion: 'latest', sourceType: 'module'}), node => {
        if (['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration'].includes(node.type) && node.source) {
            specifiers.push(node.source.value);
        } else if (node.type === 'ImportExpression' && node.source.type === 'Literal') {
            specifiers.push(node.source.value);
        }
    });

    return specifiers;
}

/**
 * @summary Computes the transitive relative-file and npm-package closure for an MCP target or custom entrypoints.
 *
 * An import of an untracked `config.mjs` overlay resolves to its tracked `config.template.mjs` template,
 * because standalone packages write their overlays from tracked templates. An import that resolves to
 * nothing is thrown as an error, never skipped: a broken closure that only loads inside this checkout
 * would fail on an outside developer's machine where nobody can inspect why.
 *
 * @param {Object} [options={}]
 * @param {String} [options.root=brainRoot] Checkout or package root directory.
 * @param {String} [options.target='neural-link'] Named target key in {@link PACK_TARGETS}.
 * @param {String[]} [options.entrypoints] Explicit root-relative entrypoints overriding `target`.
 * @returns {{files: String[], packages: String[]}}
 */
export function collectClosure({root = brainRoot, target = 'neural-link', entrypoints} = {}) {
    const resolvedEntrypoints = entrypoints ?? PACK_TARGETS[target]?.entrypoints;

    if (!resolvedEntrypoints) {
        throw new Error(`collectClosure: unknown MCP server target "${target}"`);
    }

    const
        files    = new Set(),
        packages = new Set(),
        queue    = [...resolvedEntrypoints];

    while (queue.length) {
        const file = queue.shift();

        if (files.has(file)) continue;
        files.add(file);

        for (const specifier of moduleSpecifiers(fs.readFileSync(path.join(root, file), 'utf8'))) {
            if (specifier.startsWith('.')) {
                let targetPath = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));

                if (path.posix.basename(targetPath) === OVERLAY) {
                    const template = path.posix.join(path.posix.dirname(targetPath), TEMPLATE);

                    if (fs.existsSync(path.join(root, template))) targetPath = template;
                }

                if (!fs.existsSync(path.join(root, targetPath))) {
                    throw new Error(`${file} imports ${specifier}, which resolves to nothing at ${targetPath}`);
                }

                queue.push(targetPath);
            } else {
                const name = specifier.startsWith('@')
                    ? specifier.split('/').slice(0, 2).join('/')
                    : specifier.split('/')[0];

                if (!specifier.startsWith('node:') && !builtinModules.includes(name)) packages.add(name);
            }
        }
    }

    return {files: [...files].sort(), packages: [...packages].sort()};
}

/**
 * @summary The range a dependency is published with: this repository's own range passes through, or —
 * where this repository pins a git URL or tarball, as it does the engine — resolves to a caret on the
 * installed version so the published package installs from the npm registry.
 * @param {Object} brain Root `package.json` manifest.
 * @param {String} name Package name.
 * @param {String} root Checkout root directory.
 * @returns {String}
 */
function publishedRange(brain, name, root) {
    const range = brain.dependencies?.[name];

    if (!range) {
        throw new Error(`the closure imports ${name}, which this repository's package.json does not declare`);
    }
    if (/^[~^]?\d/.test(range)) return range;

    return `^${JSON.parse(fs.readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version}`;
}

/**
 * @summary Throws before emitting artifacts if any forbidden runtime package enters a standalone closure.
 * @param {String} target Target identifier.
 * @param {String[]} packages Collected external npm dependencies.
 * @param {ReadonlyArray<String>} [forbidden=FORBIDDEN_RUNTIME_DEPS] Blocked runtime packages.
 */
export function assertNoForbiddenDeps(target, packages, forbidden = FORBIDDEN_RUNTIME_DEPS) {
    const blocked = new Set(forbidden);
    const hits    = packages.filter(name => blocked.has(name));

    if (hits.length > 0) {
        throw new Error(
            `packMcpServer (${target}): closure imports forbidden runtime dependencies: ${hits.join(', ')}`
        );
    }
}

/**
 * @summary Throws before emitting artifacts if a standalone target lacks valid lowercase kebab-case npm keywords.
 * @param {String} target Target identifier.
 * @param {ReadonlyArray<String>} keywords Declared npm `package.json` discovery keywords.
 */
export function assertValidKeywords(target, keywords) {
    if (!Array.isArray(keywords) || keywords.length === 0) {
        throw new Error(`packMcpServer (${target}): target must declare a non-empty keywords array`);
    }

    const seen = new Set();

    for (const keyword of keywords) {
        if (typeof keyword !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(keyword)) {
            throw new Error(
                `packMcpServer (${target}): invalid npm keyword ${JSON.stringify(keyword)} (expected lowercase kebab-case)`
            );
        }

        if (seen.has(keyword)) {
            throw new Error(`packMcpServer (${target}): duplicate npm keyword "${keyword}"`);
        }

        seen.add(keyword);
    }
}

/**
 * @summary Resolves the single standalone MCP server target for a CI publish run and fails closed on ambiguity.
 *
 * - On `workflow_dispatch`, requires `inputServer` to match a declared key in {@link PACK_TARGETS}.
 * - On `push`, matches `changedFiles` against `<serverDir>/server.json` for every key in {@link PACK_TARGETS}
 *   and returns the target only when exactly one standalone server manifest changed. Pushes modifying
 *   multiple standalone manifests or none throw so CI never publishes the wrong server or silently skips one.
 *
 * @param {Object} [options={}]
 * @param {String} [options.eventName] GitHub Actions event name (`'push'` | `'workflow_dispatch'`).
 * @param {String} [options.inputServer] Dispatch input server key (used when `eventName === 'workflow_dispatch'`).
 * @param {String[]} [options.changedFiles=[]] Repo-relative POSIX paths changed in a `push` event.
 * @returns {String} Key in {@link PACK_TARGETS}.
 */
export function resolvePublishTarget({eventName, inputServer, changedFiles = []} = {}) {
    const validTargets = Object.keys(PACK_TARGETS);

    if (eventName === 'workflow_dispatch') {
        const selected = typeof inputServer === 'string' ? inputServer.trim() : '';

        if (!Object.hasOwn(PACK_TARGETS, selected)) {
            throw new Error(
                `resolvePublishTarget: invalid workflow_dispatch server "${inputServer ?? ''}" (expected: ${validTargets.join(', ')})`
            );
        }

        return selected;
    }

    if (eventName === 'push') {
        const changed = new Set(
            (Array.isArray(changedFiles) ? changedFiles : [])
                .map(file => String(file).trim().replace(/\\/g, '/'))
                .filter(Boolean)
        );

        const matched = validTargets.filter(
            target => changed.has(`${PACK_TARGETS[target].serverDir}/server.json`)
        );

        if (matched.length === 0) {
            throw new Error(
                `resolvePublishTarget: push changed no standalone MCP server.json manifest (expected exactly one of: ${validTargets.map(target => `${PACK_TARGETS[target].serverDir}/server.json`).join(', ')})`
            );
        }

        if (matched.length > 1) {
            throw new Error(
                `resolvePublishTarget: push changed multiple standalone MCP server.json manifests (${matched.join(', ')}); dispatch publish-mcp-npm.yml once per server instead`
            );
        }

        return matched[0];
    }

    throw new Error(
        `resolvePublishTarget: unsupported event "${eventName ?? ''}" (expected: push, workflow_dispatch)`
    );
}

/**
 * @summary Expands declared static asset files and directories into sorted root-relative file paths.
 * @param {String} root Checkout root directory.
 * @param {ReadonlyArray<String>} entries Declared relative file or directory asset paths.
 * @returns {String[]}
 */
export function expandTargetAssets(root, entries) {
    const resolved = [];

    const walkDir = relDir => {
        const absDir = path.join(root, relDir);
        for (const entry of fs.readdirSync(absDir, {withFileTypes: true})) {
            const childRel = path.posix.join(relDir, entry.name);
            if (entry.isDirectory()) {
                walkDir(childRel);
            } else if (entry.isFile()) {
                resolved.push(childRel);
            }
        }
    };

    for (const relEntry of entries) {
        const absEntry = path.join(root, relEntry);
        if (!fs.existsSync(absEntry)) {
            throw new Error(`packMcpServer: declared asset "${relEntry}" does not exist under ${root}`);
        }
        const stat = fs.statSync(absEntry);
        if (stat.isDirectory()) {
            walkDir(relEntry);
        } else if (stat.isFile()) {
            resolved.push(relEntry);
        }
    }

    return resolved.sort();
}

/**
 * @summary Assembles a standalone MCP server package directory (and optional npm tarball) for the named target.
 * @param {Object} options
 * @param {String} [options.target='neural-link'] Target key (`'neural-link'` | `'memory-core'`).
 * @param {String} options.out Destination directory (replaced).
 * @param {String} [options.root=brainRoot] Checkout root directory.
 * @param {Boolean} [options.packTarball=false] Run `npm pack` inside `out` and return `tarballPath`.
 * @param {ReadonlyArray<String>} [options.forbiddenDeps=FORBIDDEN_RUNTIME_DEPS] Forbidden dependency list.
 * @returns {Promise<{files: String[], manifest: Object, packages: String[], tarballPath?: String}>}
 */
export async function packMcpServer({
    target        = 'neural-link',
    out,
    root          = brainRoot,
    packTarball   = false,
    forbiddenDeps = FORBIDDEN_RUNTIME_DEPS
} = {}) {
    const spec = PACK_TARGETS[target];

    if (!spec) throw new Error(`packMcpServer: unknown target "${target}" (expected: ${Object.keys(PACK_TARGETS).join(', ')})`);
    if (!out)  throw new Error(`packMcpServer (${target}): an output directory is required`);

    const
        server = JSON.parse(fs.readFileSync(path.join(root, spec.serverDir, 'server.json'), 'utf8')),
        npm    = server.packages?.find(entry => entry.registryType === 'npm');

    if (!npm) {
        throw new Error(`${spec.serverDir}/server.json declares no npm package; it owns the package's name and version`);
    }

    const
        brain             = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')),
        {files, packages} = collectClosure({root, target}),
        quiet             = {log() {}, warn() {}, error: console.error};

    assertNoForbiddenDeps(target, packages, forbiddenDeps);
    assertValidKeywords(target, spec.keywords);

    const expandedAssets = expandTargetAssets(root, spec.assets);

    fs.rmSync(out, {force: true, recursive: true});

    for (const file of [...files, ...expandedAssets]) {
        fs.mkdirSync(path.dirname(path.join(out, file)), {recursive: true});
        fs.copyFileSync(path.join(root, file), path.join(out, file));
    }

    await initTier1Config({aiRoot: path.join(out, 'ai'), argv: [], logger: quiet});
    await initConfigs({aiRoot: path.join(out, 'ai'), argv: [], logger: quiet, serversRoot: path.join(out, 'ai/mcp/server')});

    const manifest = {
        name       : npm.identifier,
        version    : npm.version,
        description: server.description,
        mcpName    : server.name,
        type       : 'module',
        license    : 'MIT',
        homepage   : server.websiteUrl,
        repository : {type: 'git', url: `git+${server.repository.url}.git`, directory: server.repository.subfolder},
        keywords   : [...spec.keywords],
        engines    : brain.engines,
        bin        : {[npm.identifier]: `${spec.serverDir}/standalone.mjs`},
        ...(spec.scripts ? {scripts: {...spec.scripts}} : {}),
        files       : [...new Set([...files, ...expandedAssets].map(file => file.split('/')[0]))].sort(),
        dependencies: Object.fromEntries(packages.map(name => [name, publishedRange(brain, name, root)]))
    };

    fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(manifest, null, 4)}\n`);
    fs.writeFileSync(path.join(out, 'README.md'), spec.readme(manifest));

    if (!packTarball) {
        return {files, manifest, packages};
    }

    const filename = execFileSync('npm', ['pack', '--silent'], {
        cwd     : out,
        encoding: 'utf8'
    }).trim().split(/\r?\n/).pop();

    return {
        files,
        manifest,
        packages,
        tarballPath: path.join(out, filename)
    };
}

if (isEntryModule(import.meta.url)) {
    const opts = new Command()
        .option('-t, --target <server>', 'MCP server target (neural-link | memory-core)', 'neural-link')
        .option('-o, --out <dir>', 'directory the package is written into (replaced)')
        .option('--tarball', 'also run npm pack inside the output directory', false)
        .option('--resolve-target', 'resolve and print the single CI publish target instead of packing', false)
        .option('--event <name>', 'GitHub event name for --resolve-target (push | workflow_dispatch)')
        .option('--input-server <server>', 'workflow_dispatch inputs.server value for --resolve-target')
        .option('--changed-files <paths...>', 'changed repo-relative paths for --resolve-target on push')
        .parse(process.argv)
        .opts();

    if (opts.resolveTarget) {
        console.log(resolvePublishTarget({
            eventName   : opts.event,
            inputServer : opts.inputServer,
            changedFiles: opts.changedFiles || []
        }));
    } else {
        const resolvedOut = path.resolve(opts.out || path.join(os.tmpdir(), `neo-pack-${opts.target}`));
        const result      = await packMcpServer({
            target     : opts.target,
            out        : resolvedOut,
            packTarball: Boolean(opts.tarball)
        });

        console.log(
            `✅ ${result.manifest.name}@${result.manifest.version} → ${resolvedOut}: ${result.files.length} modules, ${result.packages.length} dependencies (${result.packages.join(', ')})`
        );
        if (result.tarballPath) {
            console.log(`📦 ${result.tarballPath}`);
        }
    }
}
