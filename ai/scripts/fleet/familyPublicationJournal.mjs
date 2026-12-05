#!/usr/bin/env node
import 'dotenv/config';
import {Command}          from 'commander';
import path               from 'node:path';
import Neo                from 'neo.mjs/src/Neo.mjs';
import * as core          from 'neo.mjs/src/core/_export.mjs';
import AiConfig           from '../../config.mjs';
import {
    initializeFamilyPublicationJournal,
    verifyFamilyPublicationJournalCustody
}                         from '../../services/fleet/familyPublicationJournalCustody.mjs';
import {isEntryModule}    from '../../services/shared/isEntryModule.mjs';

/**
 * @module ai/scripts/fleet/familyPublicationJournal
 * @summary Plane-local administrative CLI for Fleet's durable family-publication journal custody
 * (`<fleet.dataDir>/family-publication/publication-intents.json`). Invoked inside the composed
 * `fleet-server` service via `docker compose exec` during authorized publication provisioning so
 * setup and composed Fleet operate on the exact same `fleet-data` volume custody and UID without
 * disturbing existing Fleet data or bypassing runtime refusal on missing/corrupt custody.
 *
 * ```
 * familyPublicationJournal.mjs init   --plane-id <id> --data-root <path> --issuer <issuer>
 * familyPublicationJournal.mjs verify --plane-id <id> --data-root <path> --issuer <issuer>
 * ```
 */

const COMMANDS = Object.freeze(['init', 'verify']);

/**
 * @summary Parses one CLI invocation.
 * @param {String[]} argv
 * @returns {Object} `{command, planeId, dataRoot, issuer}`, with `help` or `parseError` when set.
 */
function parseArgs(argv) {
    const program = new Command();

    program
        .name('family-publication-journal')
        .description(`Initialize or verify Fleet family-publication journal custody inside the plane's Fleet data root. Commands: ${COMMANDS.join(', ')}.`)
        .exitOverride()
        .configureOutput({writeErr: () => {}})
        .allowExcessArguments(false)
        .argument('[command]', COMMANDS.join(' | '))
        .option('--plane-id <id>', 'independently declared plane identifier')
        .option('--data-root <path>', 'independently declared plane data root')
        .option('--issuer <issuer>', 'stable publication issuer identifier');

    try {
        program.parse(argv, {from: 'user'});
    } catch (error) {
        return error.code === 'commander.helpDisplayed' ? {help: true} : {parseError: error.message};
    }

    const options = program.opts();

    return {
        command : program.args[0] ?? null,
        dataRoot: options.dataRoot ?? null,
        issuer  : options.issuer ?? null,
        planeId : options.planeId ?? null
    };
}

/**
 * @summary Validates parsed CLI arguments before touching filesystem custody.
 * @param {Object} args
 * @returns {String[]}
 */
function validateArgs(args) {
    if (args.parseError) return [args.parseError];

    const errors = [];

    if (!COMMANDS.includes(args.command)) errors.push(`the command must be one of ${COMMANDS.join(', ')}.`);
    if (!args.planeId)                    errors.push('--plane-id is required.');
    if (!args.dataRoot)                   errors.push('--data-root is required.');
    if (!args.issuer)                     errors.push('--issuer is required.');

    return errors;
}

/**
 * @summary Executes one validated `init` or `verify` command against `<fleet.dataDir>/family-publication`.
 * @param {Object} options
 * @param {Object} options.args Parsed CLI arguments.
 * @param {String|null} [options.fleetDataDir=null] Optional explicit Fleet data root (defaults to `AiConfig.fleet.dataDir`).
 * @param {Number} [options.uid] Optional numeric owner UID override.
 * @returns {Object} Bounded JSON result envelope (`{ok: true, state, directory, file}` or `{ok: false, code}`).
 */
function runCli({args, fleetDataDir = null, uid} = {}) {
    const resolvedFleetDataDir = fleetDataDir ?? AiConfig.fleet.dataDir;

    if (typeof resolvedFleetDataDir !== 'string' || !path.isAbsolute(resolvedFleetDataDir)) {
        return {code: 'invalid-journal-binding', ok: false};
    }

    const
        directory = path.join(resolvedFleetDataDir, 'family-publication'),
        target    = {dataRoot: args.dataRoot, planeId: args.planeId},
        params    = {directory, issuer: args.issuer, target, ...(uid !== undefined ? {uid} : {})};

    try {
        const res = args.command === 'init'
            ? initializeFamilyPublicationJournal(params)
            : verifyFamilyPublicationJournalCustody(params);

        return {directory, file: res.file, ok: true, state: res.state};
    } catch (error) {
        const fallback = args.command === 'init' ? 'journal-initialization-failed' : 'journal-custody-unproved';

        return {code: typeof error?.code === 'string' && error.code ? error.code : fallback, ok: false};
    }
}

/**
 * @summary CLI entry point: prints canonical JSON and exits `0` on success or `1` on refusal.
 */
function familyPublicationJournalCli() {
    const args = parseArgs(process.argv.slice(2));

    if (args.help) process.exit(0);

    const errors = validateArgs(args);

    if (errors.length) {
        console.log(JSON.stringify({code: 'invalid-journal-binding', errors, ok: false}, null, 2));
        process.exit(1);
    }

    const result = runCli({args});

    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
}

if (isEntryModule(import.meta.url)) {
    familyPublicationJournalCli();
}

export {parseArgs, runCli, validateArgs};
