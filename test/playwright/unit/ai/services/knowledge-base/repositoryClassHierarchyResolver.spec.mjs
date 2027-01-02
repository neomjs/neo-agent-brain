import {setup} from '../../../../setup.mjs';

const appName = 'RepositoryClassHierarchyResolverTest';

setup({
    neoConfig: {
        unitTestMode: true
    },
    appConfig: {
        name             : appName,
        isMounted        : () => true,
        vnodeInitialising: false
    }
});

import {test, expect} from '@playwright/test';
import Neo            from 'neo.mjs/src/Neo.mjs';
import * as core      from 'neo.mjs/src/core/_export.mjs';
import fs             from 'node:fs';
import path           from 'node:path';

const SHA = 'a'.repeat(40);

let RepositoryClassHierarchyResolver,
    RepositorySourcePathClassHierarchyResolver,
    REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID,
    REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION;

function createReader(files) {
    const
        prefetched = [],
        entries    = Object.keys(files).sort().map((sourcePath, index) => ({
            sourcePath,
            mode: '100644',
            type: 'blob',
            oid : String(index + 1).padStart(40, '0')
        }));

    return {
        tenantId: 'tenant-a',
        repoSlug: 'org/repo',
        revision: SHA,
        prefetched,
        async listRegularEntries() {
            return entries
        },
        async prefetch(sourcePaths) {
            prefetched.push(...sourcePaths);
        },
        async readText(sourcePath) {
            const value = files[sourcePath];

            if (value instanceof Error) {
                throw value
            }

            return value
        }
    }
}

function neoClass({name, className, parent = null, parentImport = null}) {
    const importLine = parentImport
        ? `import ${parent} from '${parentImport}';\n`
        : '';
    const extendsClause = parent ? ` extends ${parent}` : '';

    return `${importLine}class ${name}${extendsClause} {\n` +
        `    static config = {className: '${className}'}\n` +
        `}\n\nexport default Neo.setupClass(${name});\n`
}

test.describe('repository class-hierarchy resolver (#263)', () => {
    test.beforeAll(async () => {
        const module = await import(
            '../../../../../../ai/services/knowledge-base/helpers/repositoryClassHierarchyResolver.mjs'
        );

        RepositoryClassHierarchyResolver          = module.default;
        RepositorySourcePathClassHierarchyResolver = module.RepositorySourcePathClassHierarchyResolver;
        REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID      = module.REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID;
        REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION = module.REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION;
    });

    test('exposes one immutable, versioned repository capability', () => {
        expect(REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID).toBe('repository-class-hierarchy');
        expect(REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION).toBe('1.1.0');
        expect(RepositoryClassHierarchyResolver).toMatchObject({
            id     : REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID,
            version: REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION
        });
        expect(typeof RepositoryClassHierarchyResolver.resolve).toBe('function');
        expect(Object.isFrozen(RepositoryClassHierarchyResolver)).toBe(true);
    });

    test('derives the hierarchy from the exact scoped revision and resolves relative plus Engine-package parents', async () => {
        const reader = createReader({
            'ai/BaseThing.mjs': neoClass({
                name        : 'BaseThing',
                className   : 'Neo.ai.BaseThing',
                parent      : 'Base',
                parentImport: 'neo.mjs/src/core/Base.mjs'
            }),
            'ai/Child.mjs': neoClass({
                name        : 'Child',
                className   : 'Neo.ai.Child',
                parent      : 'BaseThing',
                parentImport: './BaseThing.mjs'
            }),
            'ai/Plain.mjs'  : neoClass({name: 'Plain', className: 'Neo.ai.Plain'}),
            'ai/utility.mjs': 'export const answer = 42;\n'
        });

        await expect(RepositoryClassHierarchyResolver.resolve({
            tenantId        : reader.tenantId,
            repoSlug        : reader.repoSlug,
            revision        : reader.revision,
            repositoryReader: reader,
            territory       : {roots: ['ai']}
        })).resolves.toEqual({
            'Neo.ai.BaseThing': 'Neo.core.Base',
            'Neo.ai.Child'    : 'Neo.ai.BaseThing',
            'Neo.ai.Plain'    : null
        });

        expect(reader.prefetched).toEqual([
            'ai/BaseThing.mjs',
            'ai/Child.mjs',
            'ai/Plain.mjs',
            'ai/utility.mjs'
        ]);
    });

    test('uses SourceParser class descriptors instead of minting a parallel class census', () => {
        const
            repoRoot = path.resolve(import.meta.dirname, '../../../../../..'),
            source   = fs.readFileSync(
                path.join(repoRoot, 'ai/services/knowledge-base/helpers/repositoryClassHierarchyResolver.mjs'),
                'utf8'
            );

        expect(source).toContain("import SourceParser from '../parser/SourceParser.mjs'");
        expect(source).not.toMatch(/from ['"]acorn['"]/u);
        expect(source).not.toMatch(/AiConfig|aiConfig|hierarchyPath|fs-extra/u);
    });

    test('fails closed on duplicate class identities before returning a map', async () => {
        const reader = createReader({
            'ai/One.mjs': neoClass({name: 'One', className: 'Neo.ai.Duplicate'}),
            'ai/Two.mjs': neoClass({name: 'Two', className: 'Neo.ai.Duplicate'})
        });

        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: reader}))
            .rejects.toMatchObject({code: 'KB_REPOSITORY_HIERARCHY_DUPLICATE_CLASS'});
    });

    test('the core profile keeps two same-name classes with different parents distinct by source path', async () => {
        const reader = createReader({
            'examples/ConfigurationViewport.mjs': neoClass({
                name: 'ConfigurationViewport', className: 'Neo.examples.ConfigurationViewport'
            }),
            'examples/component/timer/MainContainer.mjs': neoClass({
                name  : 'MainContainer', className: 'Neo.examples.component.timer.MainContainer',
                parent: 'ConfigurationViewport', parentImport: '../../ConfigurationViewport.mjs'
            }),
            'examples/component/video/MainContainer.mjs': neoClass({
                name  : 'MainContainer', className: 'Neo.examples.component.timer.MainContainer',
                parent: 'Viewport', parentImport: '../../../src/container/Viewport.mjs'
            })
        });

        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: reader}))
            .rejects.toMatchObject({code: 'KB_REPOSITORY_HIERARCHY_DUPLICATE_CLASS'});

        const hierarchy = await RepositorySourcePathClassHierarchyResolver.resolve({repositoryReader: reader});

        expect(RepositorySourcePathClassHierarchyResolver).toMatchObject({
            id: 'repository-source-path-class-hierarchy', version: '1.1.0'
        });
        expect(hierarchy).toEqual({
            'examples/ConfigurationViewport.mjs': {
                'Neo.examples.ConfigurationViewport': null
            },
            'examples/component/timer/MainContainer.mjs': {
                'Neo.examples.component.timer.MainContainer': 'Neo.examples.ConfigurationViewport'
            },
            'examples/component/video/MainContainer.mjs': {
                'Neo.examples.component.timer.MainContainer': 'Neo.container.Viewport'
            }
        });
        expect(Object.isFrozen(hierarchy)).toBe(true);
    });

    test('fails closed on malformed source and names the revision path', async () => {
        const reader = createReader({'ai/Broken.mjs': 'class Broken extends {'});

        const error = await RepositoryClassHierarchyResolver.resolve({repositoryReader: reader})
            .then(() => null, value => value);

        expect(error).toMatchObject({code: 'KB_SOURCE_PARSE_FAILED'});
        expect(error.message).toContain('ai/Broken.mjs');
    });

    test('resolves export class declarations and every class in multi-class modules across both resolvers', async () => {
        const reader = createReader({
            'ai/BaseService.mjs': `import Base from 'neo.mjs/src/core/Base.mjs';
export class BaseService extends Base {
    static config = {className: 'Neo.ai.BaseService'}
}
export default Neo.setupClass(BaseService);
`,
            'ai/PolicyService.mjs': `import BaseService from './BaseService.mjs';
export class PolicyRefusedError extends Error {}
class PolicyService extends BaseService {
    static config = {className: 'Neo.ai.PolicyService'}
}
export default Neo.setupClass(PolicyService);
`
        });

        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: reader}))
            .resolves.toEqual({
                'Neo.ai.BaseService'  : 'Neo.core.Base',
                'Neo.ai.PolicyService': 'Neo.ai.BaseService',
                PolicyRefusedError    : 'Error'
            });

        await expect(RepositorySourcePathClassHierarchyResolver.resolve({repositoryReader: reader}))
            .resolves.toEqual({
                'ai/BaseService.mjs': {
                    'Neo.ai.BaseService': 'Neo.core.Base'
                },
                'ai/PolicyService.mjs': {
                    PolicyRefusedError    : 'Error',
                    'Neo.ai.PolicyService': 'Neo.ai.BaseService'
                }
            });
    });

    test('tolerates duplicate named-export and secondary class names across tenant files without refusing, while refusing only legacy primary duplicates', async () => {
        const sameParentReader = createReader({
            'src/a.mjs': 'export class RetryError extends Error {}\n',
            'src/b.mjs': 'export class RetryError extends Error {}\n'
        });

        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: sameParentReader}))
            .resolves.toEqual({RetryError: 'Error'});
        await expect(RepositorySourcePathClassHierarchyResolver.resolve({repositoryReader: sameParentReader}))
            .resolves.toEqual({
                'src/a.mjs': {RetryError: 'Error'},
                'src/b.mjs': {RetryError: 'Error'}
            });

        const conflictingParentReader = createReader({
            'src/a.mjs': 'export class RetryError extends Error {}\n',
            'src/b.mjs': 'export class RetryError extends CustomError {}\n'
        });

        // Flat resolver tolerates the duplicate named export without throwing and omits the
        // conflicting parent rather than borrowing one file's superclass for the other.
        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: conflictingParentReader}))
            .resolves.toEqual({});
        await expect(RepositorySourcePathClassHierarchyResolver.resolve({repositoryReader: conflictingParentReader}))
            .resolves.toEqual({
                'src/a.mjs': {RetryError: 'Error'},
                'src/b.mjs': {RetryError: 'CustomError'}
            });

        const secondaryReader = createReader({
            'ai/First.mjs' : `class SharedHelper extends Error {}\n${neoClass({name: 'PrimaryA', className: 'Neo.ai.PrimaryA'})}`,
            'ai/Second.mjs': `class SharedHelper extends Error {}\n${neoClass({name: 'PrimaryB', className: 'Neo.ai.PrimaryB'})}`
        });

        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: secondaryReader}))
            .resolves.toEqual({
                'Neo.ai.PrimaryA': null,
                'Neo.ai.PrimaryB': null,
                SharedHelper     : 'Error'
            });

        const bareDuplicateReader = createReader({
            'ai/First.mjs' : 'class BareDup extends Error {}\n',
            'ai/Second.mjs': 'class BareDup extends Error {}\n'
        });

        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: bareDuplicateReader}))
            .rejects.toMatchObject({code: 'KB_REPOSITORY_HIERARCHY_DUPLICATE_CLASS'});
    });

    test('refuses a reader that is not a repository-bound hierarchy capability', async () => {
        await expect(RepositoryClassHierarchyResolver.resolve({repositoryReader: {}}))
            .rejects.toMatchObject({code: 'KB_REPOSITORY_HIERARCHY_READER_INVALID'});
    });
});
