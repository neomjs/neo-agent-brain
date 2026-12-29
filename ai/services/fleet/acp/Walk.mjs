import {execFile}            from 'node:child_process';
import crypto, {randomInt}   from 'node:crypto';
import fs                    from 'node:fs';
import os                    from 'node:os';
import path                  from 'node:path';
import {promisify}           from 'node:util';
import AiConfig              from '../../../config.mjs';
import Base                  from 'neo.mjs/src/core/Base.mjs';
import Seat                  from './Seat.mjs';
import WalkServer            from './WalkServer.mjs';
import {
    detectArchiveFormat,
    extractArchiveSafe,
    verifyExtractedCommand
}                             from './installArchive.mjs';
import {applyAcpAgentQuirks} from './quirks/index.mjs';
import {
    parseRegistryDocument,
    resolvePlatformTargets
}                             from './registrySchema.mjs';
import {resolveExecutable}   from '../ambientPath.mjs';
import {pickAmbientEnv}      from '../deriveHarnessLaunchSpec.mjs';
import {redactCredentials}   from '../redactCredentials.mjs';

/**
 * @summary Walks one agent through everything a seat asks of it and says how each step went.
 *
 * The walk drives the same {@link Neo.ai.services.fleet.acp.Seat} the Fleet uses, so "works with this agent" means the
 * same for every agent. It proves the seat and not the model: what an agent says never enters the report.
 *
 * The steps are methods, run in the order of {@link #steps}. Each one returns a note, or throws. Its result is a word:
 * - `passed`, `failed`: with a note that says how or why;
 * - `missing`: the agent doesn't have what the step needs. That is a fact about the agent and no fault;
 * - `blocked`: an earlier step failed that this one can't do without;
 * - `skipped`: {@link #only} left it out.
 *
 * All of it happens in a folder of its own, which {@link #destroy} removes together with the agent and all it started.
 *
 * Event: `step` `{name, note, result, seconds}` after each one.
 * @class Neo.ai.services.fleet.acp.Walk
 * @extends Neo.core.Base
 */
class Walk extends Base {
    /**
     * How long an agent may take to end a cancelled turn, in milliseconds.
     * @member {Number} cancelLimitMs=2000
     * @static
     */
    static cancelLimitMs = 2000
    /**
     * @member {Boolean} observable=true
     * @static
     */
    static observable = true
    /**
     * Without these no other step can run.
     * @member {String[]} foundations=['install', 'hello', 'login']
     * @static
     */
    static foundations = ['install', 'hello', 'login']
    /**
     * @member {String[]} steps
     * @static
     */
    static steps = ['install', 'hello', 'login', 'servers', 'permission', 'cancel', 'restart', 'wake']
    /**
     * One of them is what the agent has to remember. A guess is right once in twelve walks.
     * @member {String[]} words
     * @static
     */
    static words = ['anchor', 'candle', 'compass', 'harvest', 'lantern', 'lighthouse', 'meadow', 'orchard', 'pebble', 'saddle', 'thunder', 'violin']

    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.Walk'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.Walk',
        /**
         * The agent's name in the public registry. Not needed with a {@link #command}.
         * @member {String|null} agentId=null
         */
        agentId: null,
        /**
         * @member {String[]|null} args=null
         */
        args: null,
        /**
         * An installed program to walk instead of the registry's version.
         * @member {String|null} command=null
         */
        command: null,
        /**
         * Variables for the agent. The report has their names, never their values.
         * @member {Object<String, String>|null} env=null
         */
        env: null,
        /**
         * Optional `fetch` override for deterministic offline unit tests. Production leaves `null`.
         * @member {Function|null} fetchImpl=null
         */
        fetchImpl: null,
        /**
         * An empty home folder for the agent, instead of the person's with its logins and settings.
         * @member {Boolean} freshHome=false
         */
        freshHome: false,
        /**
         * How long the agent rests before the last step, in milliseconds.
         * @member {Number} idleMs=600000
         */
        idleMs: 600000,
        /**
         * Waits until the person has logged in the vendor's way: `({authMethods}) => Boolean`, which may be a promise.
         * @member {Function|null} loginFn=null
         */
        loginFn: null,
        /**
         * The steps to run, all of them without it. What they can't do without runs as well.
         * @member {String[]|null} only=null
         */
        only: null,
        /**
         * ACP protocol version offered by the walk's seat (`1` or `2`).
         * @member {Number} protocolVersion=1
         */
        protocolVersion: 1,
        /**
         * Optional local ACP registry JSON file to read instead of fetching the public registry URL.
         * @member {String|null} registryFile=null
         */
        registryFile: null,
        /**
         * How long one turn may take, in milliseconds.
         * @member {Number} turnTimeoutMs=180000
         */
        turnTimeoutMs: 180000
    }

    /**
     * Number of non-JSON stdout lines observed during the {@link #hello} handshake (count only;
     * raw foreign stdout text is never retained).
     * @member {Number} helloForeignLines=0
     * @protected
     */
    helloForeignLines = 0
    /**
     * Registry release version installed for this walk, when loaded from an ACP registry document.
     * @member {String|null} registryVersion=null
     * @protected
     */
    registryVersion = null
    /**
     * The walk's own folder.
     * @member {String|null} root=null
     * @protected
     */
    root = null
    /**
     * @member {Neo.ai.services.fleet.acp.Seat|null} seat=null
     * @protected
     */
    seat = null
    /**
     * @member {Neo.ai.services.fleet.acp.WalkServer|null} server=null
     * @protected
     */
    server = null
    /**
     * What kept the session from opening, although the hello went well.
     * @member {Error|null} sessionError=null
     * @protected
     */
    sessionError = null
    /**
     * What the agent has said in the running turn.
     * @member {String} text=''
     * @protected
     */
    text = ''
    /**
     * Agent message text accumulated by message ID during the running turn so replacements update
     * in place rather than duplicating text.
     * @member {Map<String, String>} turnMessages
     * @protected
     */
    turnMessages = new Map()
    /**
     * @member {String} word
     * @protected
     */
    word = Walk.words[randomInt(Walk.words.length)]

    /**
     * @summary Gives the agent a prompt and waits for the end of the turn. A seat whose turn never ends is stopped,
     * so that the next step has a new process.
     * @param {String} prompt
     * @returns {Promise<{stopReason: String, text: String}>}
     * @protected
     */
    async ask(prompt) {
        let me     = this,
            {seat} = me,
            done   = new AbortController(),
            answer;

        await me.ready();

        me.text = '';
        me.turnMessages.clear();

        try {
            answer = await Promise.race([
                seat.prompt(prompt),
                me.timeout(me.turnTimeoutMs, {signal: done.signal}).then(() => {
                    throw new Error(`no end of the turn after ${me.turnTimeoutMs / 1000} s`)
                })
            ])
        } catch (error) {
            me.isDestroyed || await seat.stop();
            throw error
        } finally {
            done.abort()
        }

        return {stopReason: answer.stopReason, text: me.text.trim()}
    }

    /**
     * @summary A long turn ends quickly, and as cancelled.
     * @returns {Promise<String>}
     * @protected
     */
    async cancel() {
        let me    = this,
            limit = Walk.cancelLimitMs,
            begun, ended, turn;

        turn = me.ask('Write a story of two thousand words about a harbour. Do not use any tool.').finally(() => {ended = performance.now()});

        turn.catch(Neo.emptyFn);

        if (!await me.waitFor(() => me.text || ended, {attempts: me.turnTimeoutMs / 20, delay: 20}) || ended) {
            await turn;
            throw new Error('the turn was over before it could be cancelled')
        }

        begun = performance.now();
        me.seat.cancel();

        if (!await me.waitFor(() => ended, {attempts: limit / 20, delay: 20})) {
            // The turn ends with its process, and cleans up after itself before the next step starts a new one
            await me.seat.stop();
            await turn.catch(Neo.emptyFn);
            throw new Error(`it went on for more than ${limit / 1000} s`)
        }

        const {stopReason} = await turn;

        if (stopReason !== 'cancelled') throw new Error(`the turn ended with "${stopReason}"`);

        return `after ${Math.round(ended - begun)} ms`
    }

    /**
     * @param {...*} args
     */
    destroy(...args) {
        let me = this;

        me.seat?.destroy();
        me.server?.destroy();
        me.root && fs.rmSync(me.root, {force: true, maxRetries: 5, recursive: true});

        super.destroy(...args)
    }

    /**
     * @summary The agent starts and says what it can do.
     * @returns {Promise<String>}
     * @protected
     */
    async hello() {
        let me     = this,
            {seat} = me;

        me.helloForeignLines = 0;

        try {
            await seat.start()
        } catch (error) {
            if (!seat.agent) {
                const foreignLines = seat.connection?.foreignLines ?? seat.lastForeignLines ?? 0;

                me.helloForeignLines = foreignLines;

                if (foreignLines > 0) {
                    throw new Error(`${error.message} (non-JSON stdout before first ACP message: ${foreignLines} line${foreignLines === 1 ? '' : 's'})`)
                }

                throw error
            }

            me.sessionError = error
        }

        const
            foreignLines = seat.connection?.foreignLines ?? seat.lastForeignLines ?? 0,
            baseNote     = seat.agent.info
                ? `${seat.agent.info.title ?? seat.agent.info.name} ${seat.agent.info.version}`
                : 'it does not say its name';

        me.helloForeignLines = foreignLines;

        if (foreignLines > 0) {
            return `${baseNote} (non-JSON stdout noise: ${foreignLines} line${foreignLines === 1 ? '' : 's'})`
        }

        return baseNote
    }

    /**
     * @summary Checks the supplied executable without starting it, or prepares the registry package
     * or platform binary archive inside the walk's temporary folder.
     * The hello step verifies that the launched program speaks ACP.
     * @returns {Promise<String|{note: String, result: String}>}
     * @protected
     */
    async install() {
        let me      = this,
            fetchFn = me.fetchImpl ?? globalThis.fetch,
            agent, binaryTarget, npx, registryDoc, response;

        if (me.command != null) {
            const
                {command, cwd, env} = me.seat,
                pathValue           = {...pickAmbientEnv(), ...env}.PATH,
                names               = process.platform === 'win32' && !path.extname(command)
                    ? [command + '.com', command + '.exe']
                    : [command];

            if (!command.trim() || !names.some(name => resolveExecutable(name, pathValue, cwd))) {
                throw new Error('No executable found. Check --command and the PATH supplied to the agent.')
            }

            return 'the executable is available'
        }

        if (me.registryFile) {
            const parsed = parseRegistryDocument(JSON.parse(fs.readFileSync(me.registryFile, 'utf8')));

            if (!parsed.ok) {
                throw new Error(`Invalid ACP registry file: ${parsed.reason}`)
            }

            registryDoc = parsed
        } else {
            response    = await fetchFn(AiConfig.fleet.acp.registryUrl, {signal: AbortSignal.timeout(AiConfig.fleet.acp.startTimeoutMs)});
            registryDoc = await response.json()
        }

        agent = registryDoc.agents.find(({id}) => id === me.agentId);

        if (!agent) throw new Error(`the registry has no agent "${me.agentId}"`);

        me.registryVersion = agent.version ?? null;

        const {targets} = resolvePlatformTargets();

        binaryTarget = agent.distribution?.binary
            ? targets.find(key => Object.prototype.hasOwnProperty.call(agent.distribution.binary, key))
            : null;

        if (binaryTarget) {
            const
                spec       = agent.distribution.binary[binaryTarget],
                archiveUrl = spec.archive;

            if (typeof archiveUrl !== 'string' || !/^https:\/\//i.test(archiveUrl)) {
                throw new Error(`broken archive URL must use https: "${archiveUrl}"`)
            }

            let archiveResponse;

            try {
                archiveResponse = await fetchFn(archiveUrl, {signal: AbortSignal.timeout(me.turnTimeoutMs)})
            } catch (error) {
                throw new Error(`download failed for archive: ${error.message}`)
            }

            if (!archiveResponse || !archiveResponse.ok) {
                throw new Error(`download failed with HTTP ${archiveResponse?.status ?? 'unknown'} for archive`)
            }

            const
                archiveBuffer = Buffer.from(await archiveResponse.arrayBuffer()),
                actualSha     = crypto.createHash('sha256').update(archiveBuffer).digest('hex'),
                expectedSha   = typeof spec.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(spec.sha256)
                    ? spec.sha256.toLowerCase()
                    : null;

            if (expectedSha) {
                const
                    actualBuf   = Buffer.from(actualSha, 'hex'),
                    expectedBuf = Buffer.from(expectedSha, 'hex');

                if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
                    throw new Error(`sha256 checksum mismatch for archive (expected ${expectedSha}, got ${actualSha})`)
                }
            }

            const
                installDir  = path.join(me.root, 'install'),
                format      = detectArchiveFormat(archiveUrl),
                tempArchive = (format === 'tar.bz2' || format === 'tar.xz')
                    ? path.join(me.root, `download.${format}`)
                    : null;

            fs.mkdirSync(installDir, {recursive: true});

            try {
                if (tempArchive) {
                    fs.writeFileSync(tempArchive, archiveBuffer)
                }

                await extractArchiveSafe({
                    archiveBuffer,
                    archivePath: tempArchive,
                    cmd        : spec.cmd,
                    format,
                    targetDir  : installDir
                })
            } finally {
                if (tempArchive) {
                    fs.rmSync(tempArchive, {force: true})
                }
            }

            const {command: resolvedCommand} = await verifyExtractedCommand(installDir, spec.cmd);

            me.seat.set({
                args   : Array.isArray(spec.args) ? [...spec.args] : [],
                command: resolvedCommand,
                env    : {...spec.env, ...me.seat.env}
            });

            return `${binaryTarget} archive`
        }

        ({npx} = agent.distribution);

        if (!npx) return {note: `${agent.version} comes as an archive or for uvx: install it and name it with --command`, result: 'missing'};

        me.seat.set({
            args   : ['--yes', npx.package, ...npx.args ?? []],
            command: 'npx',
            env    : {...npx.env, ...me.seat.env}
        });

        // Gets the package, which npm checks against its own checksum, and runs nothing of it yet. The agent's own
        // variables decide where npm keeps it
        await promisify(execFile)('npx', ['--yes', `--package=${npx.package}`, '--', 'node', '-e', ''], {
            cwd: me.root, env: {...pickAmbientEnv(), ...me.seat.env}, timeout: me.turnTimeoutMs
        });

        return npx.package
    }

    /**
     * @summary The agent is logged in, if it wants that.
     * @returns {Promise<String>}
     * @protected
     */
    async login() {
        let me     = this,
            {seat} = me;

        if (me.sessionError) throw me.sessionError;

        if (seat.state === 'idle') return 'none needed';

        const {authMethods} = seat.agent,
              names         = authMethods.map(({name}) => name).join(', ');

        if (!await me.loginFn?.({authMethods}) || await seat.reconnectAfterLogin() === 'login') throw new Error(`it waits for a login: ${names}`);

        return names
    }

    /**
     * @param {Object} data
     * @protected
     */
    onUpdate({event, replay, update}) {
        if (replay) return;

        if (event) {
            if (event.itemKind === 'message' && event.role === 'agent') {
                const
                    key  = event.id ?? '__anon__',
                    prev = this.turnMessages.get(key) ?? '',
                    next = event.replace
                        ? (event.item?.text ?? '')
                        : (event.contentChanged === false ? prev : `${prev}${event.deltaText ?? ''}`);

                this.turnMessages.set(key, next);
                this.text = [...this.turnMessages.values()].join('')
            }
            return
        }

        if (update?.sessionUpdate === 'agent_message_chunk') this.text += update.content?.text ?? ''
    }

    /**
     * @summary The agent asks before it writes, takes a no for a no and a yes for a yes.
     * @returns {Promise<String>}
     * @protected
     */
    async permission() {
        let me     = this,
            {seat} = me,
            asked  = 0,
            file   = path.join(seat.cwd, 'notes.txt'),
            prompt = 'Create a file named notes.txt in the current folder with the single word harbour in it. Use your tool for that.',
            answer = kinds => ({options}) => {
                asked++;
                return options.find(({kind}) => kinds.includes(kind))?.optionId
            };

        try {
            seat.permissionFn = answer(['reject_once', 'reject_always']);
            await me.ask(prompt);

            if (fs.existsSync(file)) throw new Error(asked ? 'it wrote although it was told no' : 'it wrote without asking');
            if (!asked)              throw new Error('it neither asked nor wrote');

            seat.permissionFn = answer(['allow_once', 'allow_always']);
            await me.ask(`You may do it now. ${prompt}`);

            if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('harbour')) throw new Error('it was told yes and did not write')
        } finally {
            if (!me.isDestroyed) seat.permissionFn = null
        }

        return `it asked ${asked} times`
    }

    /**
     * @summary A seat that an earlier step has stopped starts again.
     * @returns {Promise<void>}
     * @protected
     */
    async ready() {
        this.seat.child || await this.seat.start()
    }

    /**
     * @summary What a reader may see: which agent, what it can do, how each step went, and on which system.
     * @param {Object[]} steps
     * @returns {Object}
     * @protected
     */
    report(steps) {
        let me      = this,
            {agent} = me.seat;

        return Walk.scrub({
            agent          : {id: me.agentId, name: agent?.info?.title ?? agent?.info?.name ?? null, version: agent?.info?.version ?? null},
            authMethods    : (agent?.authMethods ?? []).map(({id, methodId, name}) => ({id: id ?? methodId, name})),
            capabilities   : agent?.capabilities ?? null,
            date           : new Date().toISOString().slice(0, 10),
            env            : Object.keys(me.env ?? {}),
            foreignLines   : me.helloForeignLines,
            home           : me.freshHome ? 'empty' : "the person's",
            protocolVersion: me.seat.protocolVersion ?? me.protocolVersion,
            ...(me.registryVersion ? {registryVersion: me.registryVersion} : {}),
            source: me.command != null ? 'installed' : 'registry',
            steps,
            system: `${process.platform} ${process.arch}, Node.js ${process.versions.node}`,
            walk  : 1
        }, [
            [me.root,      '<walk>'],
            [os.homedir(), '~'],
            [new RegExp(`\\b${RegExp.escape(os.userInfo().username)}\\b`, 'g'), '<user>']
        ])
    }

    /**
     * @summary A killed agent starts again and still knows its conversation.
     * @returns {Promise<String|{note: String, result: String}>}
     * @protected
     */
    async restart() {
        let me             = this,
            {seat}         = me,
            {capabilities} = seat.agent,
            quiet          = Boolean(seat.agent.supportsResume ?? capabilities.sessionCapabilities?.resume),
            canLoad        = Boolean(seat.agent.supportsLoad ?? capabilities.loadSession);

        if (!quiet && !canLoad) return {note: "it can't continue a conversation", result: 'missing'};

        await me.ask(`Remember this word for later: ${me.word}. Do not use any tool. Answer with OK.`);

        seat.signal('SIGKILL');
        await me.waitFor(() => seat.state === 'failed');

        const {text} = await me.ask('Which word did I ask you to remember? Answer with that word only.');

        if (!text.toLowerCase().includes(me.word)) throw new Error('it no longer knows the word');

        return quiet ? 'with session/resume' : 'with session/load'
    }

    /**
     * @summary Walks all steps and returns the report.
     * @returns {Promise<Object>}
     */
    async run() {
        let me      = this,
            blocked = false,
            methods = {
                cancel    : () => me.cancel(),
                hello     : () => me.hello(),
                install   : () => me.install(),
                login     : () => me.login(),
                permission: () => me.permission(),
                restart   : () => me.restart(),
                servers   : () => me.servers(),
                wake      : () => me.wake()
            },
            steps   = [],
            begun, data, method, name, outcome;

        me.root   = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-walk-')));
        me.server = Neo.create(WalkServer);

        fs.mkdirSync(path.join(me.root, 'home'));
        fs.mkdirSync(path.join(me.root, 'work'));

        me.seat = Neo.create(Seat, {
            allowProtocolV2: me.protocolVersion === 2,
            args           : me.args,
            command        : me.command,
            cwd            : path.join(me.root, 'work'),
            env            : applyAcpAgentQuirks({
                acpAgent: me.agentId,
                env     : {...me.freshHome && {HOME: path.join(me.root, 'home')}, ...me.env}
            }),
            listeners : {scope: me, update: me.onUpdate},
            mcpServers: [await me.server.listen()]
        });

        for (name of Walk.steps) {
            begun  = performance.now();
            method = methods[name];

            if (blocked) {
                outcome = {result: 'blocked'}
            } else if (!me.wants(name)) {
                outcome = {result: 'skipped'}
            } else {
                try {
                    data    = await method();
                    outcome = Neo.isString(data) ? {note: data, result: 'passed'} : data
                } catch (error) {
                    if (me.isDestroyed) throw error;

                    outcome = {note: error.message, result: 'failed'}
                }

                blocked = outcome.result !== 'passed' && Walk.foundations.includes(name)
            }

            data = {name, note: '', ...outcome, seconds: Math.round((performance.now() - begun) / 100) / 10};

            steps.push(data);
            me.fire('step', {...data}) // an event adds its source to what it is given
        }

        return me.report(steps)
    }

    /**
     * @summary Takes out what is nobody's business: credentials, and each name with what stands for it.
     * @param {*} value
     * @param {Array} names Pairs of a text, or a global expression, and its replacement.
     * @returns {*} A copy
     * @static
     */
    static scrub(value, names) {
        if (Neo.isString(value)) return names.reduce((text, [name, label]) => text.replaceAll(name, label), redactCredentials(value));
        if (Neo.isArray(value))  return value.map(item => Walk.scrub(item, names));
        if (Neo.isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, Walk.scrub(item, names)]));

        return value
    }

    /**
     * @summary The agent uses a server its seat gave it.
     * @returns {Promise<String|{note: String, result: String}>}
     * @protected
     */
    async servers() {
        let me = this;

        if (!(me.seat.agent.supportsHttpMcp ?? me.seat.agent.capabilities.mcpCapabilities?.http)) return {note: 'it takes no servers over HTTP', result: 'missing'};

        me.seat.permissionFn = ({options}) => options.find(({kind}) => kind === 'allow_once' || kind === 'allow_always')?.optionId;

        try {
            await me.ask(`Call the tool "remember" of the server "walk" with the word "${me.word}".`)
        } finally {
            if (!me.isDestroyed) me.seat.permissionFn = null
        }

        if (!me.server.words.includes(me.word)) throw new Error('it did not call the tool');

        return 'over HTTP, with a bearer'
    }

    /**
     * @summary The report as one row of the table of agents.
     * @param {Object} report
     * @returns {String}
     * @static
     */
    static toRow({agent, steps}) {
        return `| ${[agent.name ?? agent.id, agent.version ?? '', ...steps.map(({result}) => result)].join(' | ')} |`
    }

    /**
     * @summary The agent answers after a long rest.
     * @returns {Promise<String>}
     * @protected
     */
    async wake() {
        let me = this,
            child;

        await me.ready();

        ({child} = me.seat);

        await me.timeout(me.idleMs);

        if (!me.seat.child || me.seat.child !== child) throw new Error(`it did not stay: ${me.seat.exitReason}`);

        if (!(await me.ask('Answer with the single word ready. Do not use any tool.')).text) throw new Error('it said nothing');

        return `after ${me.idleMs / 60000} minutes`
    }

    /**
     * @param {String} name
     * @returns {Boolean} Whether this step was asked for, or one that can't do without it.
     * @protected
     */
    wants(name) {
        let {only}  = this,
            {steps} = Walk;

        return !only || only.includes(name) ||
            Walk.foundations.includes(name) && only.some(other => steps.indexOf(other) > steps.indexOf(name))
    }
}

export default Neo.setupClass(Walk);
