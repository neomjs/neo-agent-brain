import SourceParser from '../parser/SourceParser.mjs';
import {
    REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID,
    REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION,
    REPOSITORY_SOURCE_PATH_CLASS_HIERARCHY_RESOLVER_ID,
    REPOSITORY_SOURCE_PATH_CLASS_HIERARCHY_RESOLVER_VERSION,
    resolveSuperClass
}                   from './classHierarchyResolution.mjs';

export {
    REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID,
    REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION,
    REPOSITORY_SOURCE_PATH_CLASS_HIERARCHY_RESOLVER_ID,
    REPOSITORY_SOURCE_PATH_CLASS_HIERARCHY_RESOLVER_VERSION
};

/**
 * @summary Creates a stable repository-hierarchy failure.
 * @param {String} code
 * @param {String} message
 * @returns {Error}
 */
function createResolverError(code, message) {
    const error = new Error(message);

    error.code = code;

    return error
}

/**
 * @summary Reads class descriptors from one exact, scoped repository revision.
 *
 * This capability is pure over `repositoryReader`: it reads no configuration, process filesystem,
 * cwd, generated artifact, or mutable registry. The profile runner supplies the already-admitted
 * territory, and `SourceParser.describeClass()` supplies the SAME class universe used to produce
 * chunks.
 *
 * @param {Object} options
 * @param {String} [options.tenantId]
 * @param {String} [options.repoSlug]
 * @param {String} [options.revision]
 * @param {Object} options.repositoryReader Exact scoped revision reader.
 * @param {Boolean} [options.rejectDuplicateClassNames=false] Preserve the flat resolver's uniqueness contract.
 * @returns {Promise<Map>} Source-path keyed descriptors.
 */
async function describeRepositoryClasses({
    tenantId,
    repoSlug,
    revision,
    repositoryReader,
    rejectDuplicateClassNames = false
} = {}) {
    if (
        !repositoryReader
        || typeof repositoryReader.listRegularEntries !== 'function'
        || typeof repositoryReader.prefetch !== 'function'
        || typeof repositoryReader.readText !== 'function'
    ) {
        throw createResolverError(
            'KB_REPOSITORY_HIERARCHY_READER_INVALID',
            'Repository hierarchy resolution requires one bound revision reader'
        )
    }

    for (const [name, supplied] of Object.entries({tenantId, repoSlug, revision})) {
        if (supplied != null && supplied !== repositoryReader[name]) {
            throw createResolverError(
                'KB_REPOSITORY_HIERARCHY_IDENTITY_MISMATCH',
                `Repository hierarchy ${name} does not match the bound reader`
            )
        }
    }

    const entries = (await repositoryReader.listRegularEntries())
        .filter(entry => entry.sourcePath.endsWith('.mjs'))
        .sort((left, right) => left.sourcePath === right.sourcePath
            ? 0
            : left.sourcePath < right.sourcePath ? -1 : 1);

    await repositoryReader.prefetch(entries.map(entry => entry.sourcePath));

    const descriptorsByPath = new Map();
    const classOwners       = new Map();

    for (const entry of entries) {
        let content;

        try {
            content = await repositoryReader.readText(entry.sourcePath);
        } catch (error) {
            if (error.code === 'KB_REVISION_READER_BINARY_BLOB') {
                continue
            }
            throw error
        }

        const descriptor    = SourceParser.describeClass(content, entry.sourcePath, {strict: true});
        const moduleClasses = descriptor?.classes?.filter(cls => cls.className)
            || (descriptor?.className ? [descriptor] : []);

        if (moduleClasses.length === 0) {
            continue
        }

        if (rejectDuplicateClassNames) {
            const legacyClass = descriptor?.classes
                ? descriptor.classes.find(cls => cls.isLegacyPrimary && cls.className)
                : (descriptor?.className ? descriptor : null);

            if (legacyClass) {
                const existingOwner = classOwners.get(legacyClass.className);

                if (existingOwner) {
                    throw createResolverError(
                        'KB_REPOSITORY_HIERARCHY_DUPLICATE_CLASS',
                        `Repository class '${legacyClass.className}' is declared by both '${existingOwner}' and '${entry.sourcePath}'`
                    )
                }

                classOwners.set(legacyClass.className, entry.sourcePath);
            }
        }

        descriptorsByPath.set(entry.sourcePath, descriptor);
    }

    return descriptorsByPath
}

/**
 * @summary Derives the original flat class hierarchy from one exact, scoped repository revision.
 * Preserves the exact legacy duplicate-class refusal set (bare/default primary classes) while
 * tolerating shared named-export or secondary class names across tenant files without borrowing
 * a conflicting superclass when duplicate non-legacy declarations disagree.
 * @param {Object} options Bound revision reader and optional identity assertions.
 * @returns {Promise<Object>} Frozen `className -> superClassName|null` map.
 */
async function resolve(options = {}) {
    const descriptorsByPath = await describeRepositoryClasses({
        ...options,
        rejectDuplicateClassNames: true
    });
    const
        resolvedByName = new Map(),
        authoritative  = new Set(),
        ambiguous      = new Set();

    for (const [sourcePath, descriptor] of descriptorsByPath.entries()) {
        const moduleClasses = descriptor.classes?.length ? descriptor.classes : [descriptor];

        for (const cls of moduleClasses) {
            if (!cls.className) {
                continue
            }

            const superClass = resolveSuperClass({
                sourcePath,
                descriptor: {
                    ...cls,
                    imports: descriptor.imports
                },
                descriptorsByPath
            });
            const isLegacyOwner = descriptor.classes ? Boolean(cls.isLegacyPrimary) : true;

            if (isLegacyOwner) {
                authoritative.add(cls.className);
                ambiguous.delete(cls.className);
                resolvedByName.set(cls.className, superClass);
                continue
            }

            if (authoritative.has(cls.className) || ambiguous.has(cls.className)) {
                continue
            }

            if (resolvedByName.has(cls.className)) {
                if (resolvedByName.get(cls.className) !== superClass) {
                    resolvedByName.delete(cls.className);
                    ambiguous.add(cls.className);
                }
            } else {
                resolvedByName.set(cls.className, superClass);
            }
        }
    }

    return Object.freeze(Object.fromEntries(
        [...resolvedByName.entries()].sort(([left], [right]) => left === right ? 0 : left < right ? -1 : 1)
    ))
}

/**
 * @summary Resolves each class in its source file's own namespace, so separate application trees
 * may declare the same className with different superclasses without borrowing each other's parent.
 * Multi-class files resolve every top-level class under that file's entry.
 * The result has a separate identity from the original flat resolver because hierarchy values
 * participate in chunk materialization.
 * @param {Object} options Bound revision reader and optional identity assertions.
 * @returns {Promise<Object>} Frozen `sourcePath -> {className: superClassName|null}` map.
 */
async function resolveBySourcePath(options = {}) {
    const descriptorsByPath = await describeRepositoryClasses(options);

    return Object.freeze(Object.fromEntries([...descriptorsByPath.entries()]
        .map(([sourcePath, descriptor]) => {
            const moduleClasses = descriptor.classes?.length ? descriptor.classes : [descriptor];
            const perFile       = {};

            for (const cls of moduleClasses) {
                if (!cls.className) {
                    continue
                }

                perFile[cls.className] = resolveSuperClass({
                    sourcePath,
                    descriptor: {
                        ...cls,
                        imports: descriptor.imports
                    },
                    descriptorsByPath
                });
            }

            return [sourcePath, Object.freeze(perFile)]
        })));
}

const RepositoryClassHierarchyResolver = Object.freeze({
    id     : REPOSITORY_CLASS_HIERARCHY_RESOLVER_ID,
    version: REPOSITORY_CLASS_HIERARCHY_RESOLVER_VERSION,
    resolve
});

export const RepositorySourcePathClassHierarchyResolver = Object.freeze({
    id     : REPOSITORY_SOURCE_PATH_CLASS_HIERARCHY_RESOLVER_ID,
    version: REPOSITORY_SOURCE_PATH_CLASS_HIERARCHY_RESOLVER_VERSION,
    resolve: resolveBySourcePath
});

export default RepositoryClassHierarchyResolver;
