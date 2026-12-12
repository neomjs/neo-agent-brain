#!/usr/bin/env node
import {execFileSync}                    from 'node:child_process';
import {posix}                           from 'node:path';
import {canonicalizeSemanticGraphNodeId} from '../../services/graph/conceptSpineCanonicalization.mjs';
import {FAMILY_RECORD_KIND_PREFIXES}     from '../../services/shared/identityPublicationKeys.mjs';
import {isEntryModule}                   from '../../services/shared/isEntryModule.mjs';

/** @type {String[]} Source paths shared with the Brain Lint trigger check. */
export const SCAN_SURFACE = Object.freeze(['ai/**/*.mjs', 'src/**/*.mjs']);

/**
 * @summary Report tracked filenames whose REM CLASS IDs fall inside a protected publication domain.
 * Keep the extension. The dot supplies the separator after the kind in identityFamilyReceipt.mjs.
 * @returns {Number} Nonzero when at least one source needs renaming.
 */
function main() {
    const
        paths    = SCAN_SURFACE.map(glob => `:(top,glob)${glob}`),
        files    = execFileSync('git', ['ls-files', '-z', '--full-name', '--', ...paths], {encoding: 'utf8'}),
        prefixes = FAMILY_RECORD_KIND_PREFIXES.toSorted((a, b) => b.length - a.length);

    let collisions = 0;

    for (const file of files.split('\0')) {
        if (!file) continue;

        const
            id     = canonicalizeSemanticGraphNodeId({id: `CLASS:${posix.basename(file)}`, type: 'CLASS'}),
            prefix = prefixes.find(kind => id.startsWith(kind));

        if (prefix) {
            console.error(`Rename ${JSON.stringify(file)}. REM ID "${id}" uses reserved publication prefix "${prefix}".`);
            collisions++;
        }
    }

    return collisions ? 1 : 0;
}

if (isEntryModule(import.meta.url)) {
    process.exitCode = main();
}
