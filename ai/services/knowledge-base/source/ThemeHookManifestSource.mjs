import fs              from 'node:fs/promises';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';

const cssRoot = 'resources/css/';

/**
 * @summary Reads the compiler exported by the installed Engine bound to this Brain image.
 * @param {String} brainRoot Brain image or checkout root.
 * @returns {Promise<Function|null>} Compiler, or null for Engine pins that predate it.
 */
export async function loadInstalledThemeHookCompiler(brainRoot) {
    const specifier = 'neo.mjs/buildScripts/util/themeHookManifest.mjs',
          file      = path.join(brainRoot, 'node_modules', specifier);

    let selectedFile;

    try {
        selectedFile = await fs.realpath(file)
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error
    }

    if (selectedFile !== fileURLToPath(import.meta.resolve(specifier))) {
        throw new Error('Installed Engine theme-hook compiler does not match the selected Brain root')
    }

    const {compileThemeHookManifest} = await import('neo.mjs/buildScripts/util/themeHookManifest.mjs');

    return typeof compileThemeHookManifest === 'function' ? compileThemeHookManifest : null
}

/**
 * @summary Creates the shared Engine theme-hook extractor using the Engine's own manifest compiler.
 * @param {Function} compileManifest Compiler exported by the pinned Engine.
 * @returns {Object} Immutable-catalogue descriptor.
 */
export function createThemeHookManifestExtractor(compileManifest) {
    return {
        extractorId: 'ThemeHookManifestSource',
        version    : '1.0.0',
        // Declarations join readers across files, so a single changed sheet can affect other records.
        deltaSafe  : false,

        /**
         * @summary Projects version 1 hook records from the profile's pinned CSS territory.
         * @param {Object} options Extraction context, JSONL writer and content hash function.
         * @returns {Promise<Object>} Record count and source-path receipts.
         */
        async extract({context, writeStream, createHashFn}) {
            const reader   = context.repositoryReader,
                  paths    = context.territory.assignments.map(item => item.entry.sourcePath).sort(),
                  selected = new Set(paths),
                  entries  = await Promise.all(paths.map(async sourcePath => [
                      sourcePath.slice(cssRoot.length), await reader.readText(sourcePath)
                  ])),
                  manifest = compileManifest(entries),
                  yielded  = new Set();

            if (manifest?.schemaVersion !== 1) throw new Error('Unsupported Engine theme-hook manifest version');

            let count = 0;

            for (const [component, hooks] of Object.entries(manifest.components)) {
                const structural = cssRoot + 'src/' + component,
                      sourcePath = selected.has(structural) ? structural : cssRoot + 'theme-base/' + component;

                if (!selected.has(sourcePath)) throw new Error('Theme-hook record has no selected CSS source: ' + component);

                for (const hook of hooks) {
                    const content = [
                        'Engine theme hook ' + hook.name,
                        'Component CSS ' + component,
                        ...hook.roles.map(role => 'Role ' + role),
                        ...hook.declaredIn.map(file => 'Declaration ' + cssRoot + file),
                        ...hook.readers.map(reader => 'Reader ' + structural + ':' + reader.line + ' ' + reader.property + ' ' + reader.selector)
                    ].join('\n');
                    const chunk = {
                        schemaVersion: '1.0.0',
                        sourcePath,
                        source       : sourcePath,
                        content,
                        hashInputs   : ['kind', 'name', 'content', 'sourcePath', 'parserId', 'parserVersion'],
                        parserId     : 'theme-hook-manifest',
                        parserVersion: '1.0.0',
                        rootKind     : 'neo-workspace',
                        kind         : 'doc-section',
                        type         : 'theme-hook',
                        name         : hook.name
                    };

                    if (hook.readers.length) chunk.line_start = hook.readers[0].line;
                    chunk.hash = createHashFn(chunk);
                    writeStream.write(JSON.stringify(chunk) + '\n');
                    yielded.add(sourcePath);
                    count++
                }
            }

            return {
                count,
                yieldedSourcePaths: [...yielded].sort(),
                skippedSourcePaths: paths.filter(sourcePath => !yielded.has(sourcePath))
                    .map(sourcePath => ({sourcePath, reason: 'manifest-input'}))
            }
        }
    }
}
