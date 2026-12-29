#!/usr/bin/env node

/**
 * @module ai/scripts/diagnostics/acpWalk
 * @summary `npm run ai:acp-walk`: walks one coding agent through the eight steps a seat asks of it.
 *
 * It needs no part of the Agent OS besides this repository after `npm install`: no Docker, no plane, no key of ours.
 * It prints each step, then one row for the table of agents, and writes the report where `--out` says.
 * With --command, install checks the executable in the agent's environment. Hello starts it.
 *
 * The agent gets a handful of small prompts, on the account it is logged in with. An agent that waits for its service,
 * because a free limit is used up for example, often says nothing: the step then fails with "no end of the turn".
 *
 *     npm run ai:acp-walk -- --agent qwen-code
 *     npm run ai:acp-walk -- --agent goose --command "goose acp" --fresh-home --out report.json
 *     npm run ai:acp-walk -- --agent cline --only install,hello
 *
 * The steps are the methods of {@link Neo.ai.services.fleet.acp.Walk}.
 */

import 'neo.mjs/src/Neo.mjs';
import 'neo.mjs/src/core/_export.mjs';
import {once}                          from 'node:events';
import fs                              from 'node:fs';
import {Command, InvalidArgumentError} from 'commander';
import Walk                            from '../../services/fleet/acp/Walk.mjs';

const
    {options}          = parse(process.argv),
    [command, ...args] = options.command?.trim().split(/\s+/) ?? [],
    walk               = Neo.create(Walk, {
        agentId  : options.agent,
        args,
        command  : command ?? null,
        env      : options.env,
        freshHome: options.freshHome,
        idleMs   : options.idle * 60000,
        listeners: {
            step: ({name, note, result, seconds}) => console.log(`${name.padEnd(12)}${result.padEnd(9)}${`${seconds} s`.padStart(8)}  ${note}`)
        },
        loginFn        : waitForLogin,
        only           : options.only ?? null,
        protocolVersion: options.protocol,
        registryFile   : options.registryFile ?? null,
        turnTimeoutMs  : options.turn * 60000
    });

/**
 * @summary Reads a number of minutes from the command line.
 * @param {String} value
 * @returns {Number}
 */
function minutes(value) {
    if (!(value.trim() && Number(value) >= 0)) throw new InvalidArgumentError('Expected a number of minutes.');

    return Number(value)
}

/**
 * @summary Reads the ACP protocol version (`1` or `2`) from the command line.
 * @param {String} value
 * @returns {Number}
 */
function protocol(value) {
    const version = Number(value);

    if (version !== 1 && version !== 2) throw new InvalidArgumentError('Expected protocol version 1 or 2.');

    return version
}

/**
 * @summary Reads the command line.
 * @param {String[]} argv
 * @returns {{options: Object}}
 */
function parse(argv) {
    const program = new Command('ai:acp-walk')
        .description('Walks one coding agent through the eight steps a seat asks of it.')
        .requiredOption('--agent <id>', 'its id in the registry of the Agent Client Protocol')
        .option('--command <line>', 'an installed program with its arguments, instead of the version in the registry')
        .option('--env <name=value>', 'a variable for the agent, repeatable; the report has only its name', (pair, all) => {
            const at = pair.indexOf('=');

            if (at < 1) throw new InvalidArgumentError('Expected NAME=value.');

            return {...all, [pair.slice(0, at)]: pair.slice(at + 1)}
        }, {})
        .option('--fresh-home', 'an empty home folder: no login, no settings of yours', false)
        .option('--idle <minutes>', 'how long the agent rests before the last step', minutes, 10)
        .option('--only <steps>', `some of: ${Walk.steps.join(', ')}`, value => {
            const names = value.split(','), unknown = names.find(name => !Walk.steps.includes(name));

            if (unknown) throw new InvalidArgumentError(`There is no step "${unknown}".`);

            return names
        })
        .option('--out <file>', 'where the report goes, as JSON')
        .option('--protocol <version>', 'ACP protocol version to offer (1 or 2)', protocol, 1)
        .option('--registry-file <file>', 'local ACP registry JSON file to read instead of fetching the public URL')
        .option('--turn <minutes>', 'how long one turn may take; a model on your own machine may need more', minutes, 3)
        .parse(argv);

    return {options: program.opts()}
}

/**
 * @summary Shows how the agent wants its person to log in, and waits for them.
 * @param {Object}   data
 * @param {Object[]} data.authMethods
 * @returns {Promise<Boolean>} `false` where nobody sits at a terminal.
 */
async function waitForLogin({authMethods}) {
    if (!process.stdin.isTTY) return false;

    console.log('\nThe agent wants a login. Do it in another terminal, in one of these ways:');
    authMethods.forEach(({description, name}) => console.log(`- ${name}${description ? `: ${description}` : ''}`));

    process.stdout.write('\nPress Enter when you are logged in. ');

    // A plain read and no line editor, which would keep Ctrl+C to itself
    await once(process.stdin.resume(), 'data');
    process.stdin.pause();

    return true
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
        walk.destroy();
        process.exit(code)
    })
}

try {
    const report = await walk.run();

    console.log(`\n${Walk.toRow(report)}`);
    options.out && fs.writeFileSync(options.out, `${JSON.stringify(report, null, 4)}\n`);

    process.exitCode = report.steps.some(({result}) => result === 'failed') ? 1 : 0
} finally {
    walk.isDestroyed || walk.destroy()
}
