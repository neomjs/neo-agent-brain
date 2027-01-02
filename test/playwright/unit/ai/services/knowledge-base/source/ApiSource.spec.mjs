import {setup} from '../../../../../setup.mjs';

setup({
    neoConfig: {unitTestMode: true},
    appConfig: {
        name             : 'RepositoryApiSourceTest',
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'node:path';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';

test.describe('ApiSource repository port (#261)', () => {
    let ApiSource;
    let aiConfig;
    let original;
    let root;

    test.beforeAll(async () => {
        aiConfig  = (await import('../../../../../../../ai/mcp/server/knowledge-base/config.template.mjs')).default;
        ApiSource = (await import('../../../../../../../ai/services/knowledge-base/source/ApiSource.mjs')).default;
        root      = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-api-source-port-'));

        await fs.ensureDir(path.join(root, 'src'));
        await fs.writeFile(path.join(root, 'src/Foo.mjs'), `
import Base from './Base.mjs';

class Foo extends Base {
    static config = {
        className: 'Fixture.Foo'
    }

    answer() {
        return 42
    }
}

export default Foo;
`, 'utf8');
        await fs.writeJson(path.join(root, 'hierarchy.json'), {
            'Fixture.Foo': 'Neo.core.Base'
        });

        original = {
            hierarchyPath: aiConfig.hierarchyPath,
            neoRootDir   : aiConfig.neoRootDir,
            sourceEntries: aiConfig.sourcePaths.ApiSource
        };
        aiConfig.neoRootDir = root;
        aiConfig.hierarchyPath = path.join(root, 'hierarchy.json');
        aiConfig.sourcePaths.ApiSource = [{path: 'src', type: 'src'}];
    });

    test.afterAll(async () => {
        aiConfig.neoRootDir = original.neoRootDir;
        aiConfig.hierarchyPath = original.hierarchyPath;
        aiConfig.sourcePaths.ApiSource = original.sourceEntries;
        await fs.remove(root);
    });

    test('is byte-equivalent to the one-root filesystem path without ambient config reads', async () => {
        const
            createHashFn = chunk => `hash:${chunk.kind}:${chunk.name}`,
            legacyWrites = [],
            portWrites   = [],
            legacyCount  = await ApiSource.extract({
                write: value => legacyWrites.push(value)
            }, createHashFn),
            content = await fs.readFile(path.join(root, 'src/Foo.mjs'), 'utf8');

        // Poison every ambient location input after the legacy control. The injected port must not consult
        // either; a fallback to the old path would now fail or emit nothing.
        aiConfig.sourcePaths.ApiSource = [];
        aiConfig.hierarchyPath = path.join(root, 'missing-hierarchy.json');
        aiConfig.neoRootDir = path.join(root, 'ambient-root-must-not-be-read');

        try {
            const result = await ApiSource.extractFromRepository({
                context: {
                    tenantId        : 'tenant-a',
                    repoSlug        : 'org/repo',
                    revision        : 'f'.repeat(40),
                    repositoryReader: {
                        async readText(sourcePath) {
                            expect(sourcePath).toBe('src/Foo.mjs');
                            return content;
                        }
                    },
                    territory: {
                        assignments: [{
                            root        : 'src',
                            relativePath: 'Foo.mjs',
                            entry       : {sourcePath: 'src/Foo.mjs'}
                        }]
                    },
                    hierarchyResolver: {
                        id     : 'fixture-hierarchy',
                        version: '1',
                        async resolve() {
                            return {'Fixture.Foo': 'Neo.core.Base'};
                        }
                    }
                },
                options    : {type: 'src'},
                writeStream: {write: value => portWrites.push(value)},
                createHashFn
            });

            expect(result.count).toBe(legacyCount);
            expect(result.yieldedSourcePaths).toEqual(['src/Foo.mjs']);
            expect(portWrites).toEqual(legacyWrites);
        } finally {
            aiConfig.sourcePaths.ApiSource = [{path: 'src', type: 'src'}];
            aiConfig.hierarchyPath = path.join(root, 'hierarchy.json');
            aiConfig.neoRootDir = root;
        }
    });

    test('records a matched binary blob as an extractor-owned skip', async () => {
        const result = await ApiSource.extractFromRepository({
            context: {
                tenantId        : 'tenant-a',
                repoSlug        : 'org/repo',
                revision        : 'f'.repeat(40),
                repositoryReader: {
                    async readText() {
                        const error = new Error('binary');
                        error.code = 'KB_REVISION_READER_BINARY_BLOB';
                        throw error
                    }
                },
                territory: {
                    assignments: [{
                        root        : 'src',
                        relativePath: 'Binary.mjs',
                        entry       : {sourcePath: 'src/Binary.mjs'}
                    }]
                },
                hierarchyResolver: {
                    id     : 'fixture-hierarchy',
                    version: '1',
                    async resolve() {
                        return {'Fixture.Foo': 'Neo.core.Base'};
                    }
                }
            },
            options    : {type: 'src'},
            writeStream: {write() {
                throw new Error('binary content must not emit')
            }},
            createHashFn: () => 'hash'
        });

        expect(result).toMatchObject({
            count             : 0,
            yieldedSourcePaths: [],
            skippedSourcePaths: [{
                sourcePath: 'src/Binary.mjs',
                reason    : 'binary'
            }]
        });
    });

    test('refuses malformed repository source before publishing any chunks or absence', async () => {
        const writes = [];

        await expect(ApiSource.extractFromRepository({
            context: {
                tenantId        : 'tenant-a',
                repoSlug        : 'org/repo',
                revision        : 'f'.repeat(40),
                repositoryReader: {
                    async readText() {
                        return `import x from 'y'; this is not valid javascript {{{`
                    }
                },
                territory: {
                    assignments: [{
                        root        : 'src',
                        relativePath: 'Malformed.mjs',
                        entry       : {sourcePath: 'src/Malformed.mjs'}
                    }]
                },
                hierarchyResolver: {
                    id     : 'fixture-hierarchy',
                    version: '1',
                    async resolve() {
                        return {}
                    }
                }
            },
            options     : {type: 'src'},
            writeStream : {write: value => writes.push(value)},
            createHashFn: () => 'hash'
        })).rejects.toMatchObject({
            code   : 'KB_SOURCE_PARSE_FAILED',
            details: {sourcePath: 'src/Malformed.mjs'}
        });

        expect(writes).toEqual([]);
    });

    test('treats a valid zero-chunk repository source as an ordinary completed result', async () => {
        const writes = [];
        const result = await ApiSource.extractFromRepository({
            context: {
                tenantId        : 'tenant-a',
                repoSlug        : 'org/repo',
                revision        : 'f'.repeat(40),
                repositoryReader: {
                    async readText() {
                        // Subtraction-based module-context retains value-export statements, so
                        // an empty module is the valid zero-chunk repository source.
                        return '\n'
                    }
                },
                territory: {
                    assignments: [{
                        root        : 'src',
                        relativePath: 'Value.mjs',
                        entry       : {sourcePath: 'src/Value.mjs'}
                    }]
                },
                hierarchyResolver: {
                    id     : 'fixture-hierarchy',
                    version: '1',
                    async resolve() {
                        return {}
                    }
                }
            },
            options     : {type: 'src'},
            writeStream : {write: value => writes.push(value)},
            createHashFn: () => 'hash'
        });

        expect(result).toMatchObject({
            count             : 0,
            yieldedSourcePaths: [],
            skippedSourcePaths: []
        });
        expect(writes).toEqual([]);
    });

    test('refuses a hierarchy coverage regression before writing any repository chunks', async () => {
        const writes  = [];
        const content = await fs.readFile(path.join(root, 'src/Foo.mjs'), 'utf8');

        await expect(ApiSource.extractFromRepository({
            context: {
                tenantId        : 'tenant-a',
                repoSlug        : 'org/repo',
                revision        : 'f'.repeat(40),
                repositoryReader: {
                    async readText() {
                        return content
                    }
                },
                territory: {
                    assignments: [{
                        root        : 'ai',
                        relativePath: 'Foo.mjs',
                        entry       : {sourcePath: 'ai/Foo.mjs'}
                    }]
                },
                hierarchyResolver: {
                    id     : 'empty-hierarchy',
                    version: '1',
                    async resolve() {
                        return {};
                    }
                }
            },
            options     : {type: 'ai-infrastructure'},
            writeStream : {write: value => writes.push(value)},
            createHashFn: () => 'hash'
        })).rejects.toMatchObject({code: 'CLASS_HIERARCHY_COVERAGE_REGRESSION'});

        expect(writes).toEqual([]);
    });

    test('source-path hierarchy keeps duplicate app class names distinct and refuses a missing entry before writes', async () => {
        const
            files = {
                'apps/alpha/MainContainer.mjs': `class MainContainer extends Base {
    static config = {className: 'Fixture.SharedMainContainer'}
}
export default Neo.setupClass(MainContainer);`,
                'apps/beta/MainContainer.mjs': `class MainContainer extends Viewport {
    static config = {className: 'Fixture.SharedMainContainer'}
}
export default Neo.setupClass(MainContainer);`
            },
            assignments = Object.keys(files).map(sourcePath => ({
                root: 'apps', relativePath: sourcePath.slice(5), entry: {sourcePath}
            })),
            hierarchy = {
                'apps/alpha/MainContainer.mjs': {'Fixture.SharedMainContainer': 'Neo.core.Base'},
                'apps/beta/MainContainer.mjs' : {'Fixture.SharedMainContainer': 'Neo.container.Viewport'}
            },
            writes = [],
            context = {
                tenantId         : 'neo-shared', repoSlug: 'neo', revision: 'f'.repeat(40),
                repositoryReader : {async readText(sourcePath) { return files[sourcePath] }},
                territory        : {assignments},
                hierarchyResolver: {id: 'path-hierarchy', version: '1.0.0', async resolve() { return hierarchy }}
            };

        const result = await ApiSource.extractFromRepository({
            context, options: {type: 'app', hierarchyScope: 'source-path'},
            writeStream: {write: value => writes.push(JSON.parse(value))}, createHashFn: () => 'hash'
        });

        expect(result.yieldedSourcePaths).toEqual(Object.keys(files));
        expect(writes.filter(chunk => chunk.extends).map(chunk => chunk.extends))
            .toEqual(expect.arrayContaining(['Neo.core.Base', 'Neo.container.Viewport']));

        writes.length = 0;
        await expect(ApiSource.extractFromRepository({
            context    : {...context, hierarchy: {'apps/alpha/MainContainer.mjs': hierarchy['apps/alpha/MainContainer.mjs']}},
            options    : {type: 'app', hierarchyScope: 'source-path'},
            writeStream: {write: value => writes.push(value)}, createHashFn: () => 'hash'
        })).rejects.toMatchObject({code: 'KB_REPOSITORY_HIERARCHY_SOURCE_PATH_MISSING'});
        expect(writes).toEqual([]);
    });

    test('source-path hierarchy validates every class in multi-class and export-class modules and emits function-only modules cleanly', async () => {
        const
            {RepositorySourcePathClassHierarchyResolver} = await import(
                '../../../../../../../ai/services/knowledge-base/helpers/repositoryClassHierarchyResolver.mjs'
            ),
            files = {
                'ai/helpers.mjs': `/**
 * @summary Doubles a value.
 */
export function doubleValue(n) { return n * 2; }
`,
                'ai/PolicyService.mjs': `import Base from 'neo.mjs/src/core/Base.mjs';

/**
 * @summary Refusal error.
 */
export class PolicyRefusedError extends Error {
    constructor(msg) { super(msg); }
}

/**
 * @summary Policy service.
 */
export class PolicyService extends Base {
    static config = {className: 'Fixture.PolicyService'}
    check() { return true; }
}
`
            },
            assignments = Object.keys(files).sort().map(sourcePath => ({
                root: 'ai', relativePath: sourcePath.slice(3), entry: {sourcePath}
            })),
            repositoryReader = {
                tenantId: 'neo-shared',
                repoSlug: 'neo-agent-brain',
                revision: 'f'.repeat(40),
                async listRegularEntries() {
                    return Object.keys(files).sort().map((sourcePath, i) => ({
                        sourcePath, mode: '100644', type: 'blob', oid: String(i + 1).padStart(40, '0')
                    }))
                },
                async prefetch() {},
                async readText(sourcePath) { return files[sourcePath] }
            },
            writes = [];

        const result = await ApiSource.extractFromRepository({
            context: {
                tenantId         : 'neo-shared',
                repoSlug         : 'neo-agent-brain',
                revision         : 'f'.repeat(40),
                repositoryReader,
                territory        : {assignments},
                hierarchyResolver: RepositorySourcePathClassHierarchyResolver
            },
            options     : {type: 'ai-infrastructure', hierarchyScope: 'source-path'},
            writeStream : {write: value => writes.push(JSON.parse(value))},
            createHashFn: chunk => `hash:${chunk.kind}:${chunk.name}`
        });

        expect(result.yieldedSourcePaths).toEqual(['ai/PolicyService.mjs', 'ai/helpers.mjs']);
        expect(result.coverage.ai).toEqual({declared: 2, resolved: 2});
        expect(writes.find(c => c.kind === 'function' && c.name === 'ai/helpers.mjs - doubleValue()'))
            .toMatchObject({className: '', extends: ''});
        expect(writes.find(c => c.kind === 'method' && c.className === 'PolicyRefusedError'))
            .toMatchObject({extends: 'Error'});
        expect(writes.find(c => c.kind === 'method' && c.className === 'Fixture.PolicyService'))
            .toMatchObject({extends: 'Neo.core.Base'});

        const partialWrites = [];
        await expect(ApiSource.extractFromRepository({
            context: {
                tenantId : 'neo-shared',
                repoSlug : 'neo-agent-brain',
                revision : 'f'.repeat(40),
                repositoryReader,
                territory: {assignments},
                hierarchy: {
                    'ai/PolicyService.mjs': {'Fixture.PolicyService': 'Neo.core.Base'}
                }
            },
            options     : {type: 'ai-infrastructure', hierarchyScope: 'source-path'},
            writeStream : {write: value => partialWrites.push(value)},
            createHashFn: () => 'hash'
        })).rejects.toMatchObject({code: 'KB_REPOSITORY_HIERARCHY_SOURCE_PATH_MISSING'});
        expect(partialWrites).toEqual([]);
    });
});
