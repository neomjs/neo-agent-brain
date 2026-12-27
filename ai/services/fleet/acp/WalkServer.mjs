import {randomBytes}                   from 'node:crypto';
import {once}                          from 'node:events';
import {createServer}                  from 'node:http';
import {McpServer}                     from '@modelcontextprotocol/sdk/server/mcp.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {z}                             from 'zod';
import Base                            from 'neo.mjs/src/core/Base.mjs';

/**
 * @summary A server of the Model Context Protocol with one tool, `remember`. {@link Neo.ai.services.fleet.acp.Walk}
 * brings it along to see whether an agent uses the servers its seat gives it.
 *
 * It listens on this machine only and wants a bearer of its own, as our servers do. So a word in {@link #words} also
 * proves that the agent sends the headers it was given.
 * @class Neo.ai.services.fleet.acp.WalkServer
 * @extends Neo.core.Base
 */
class WalkServer extends Base {
    static config = {
        /**
         * @member {String} className='Neo.ai.services.fleet.acp.WalkServer'
         * @protected
         */
        className: 'Neo.ai.services.fleet.acp.WalkServer'
    }

    /**
     * @member {String} bearer
     * @protected
     */
    bearer = randomBytes(24).toString('base64url')
    /**
     * @member {http.Server|null} http=null
     * @protected
     */
    http = null
    /**
     * What an agent asked it to remember, in that order.
     * @member {String[]} words=[]
     */
    words = []

    /**
     * @param {...*} args
     */
    destroy(...args) {
        this.http?.close();
        this.http?.closeAllConnections();
        super.destroy(...args)
    }

    /**
     * @summary Starts to listen on a free port.
     * @returns {Promise<Object>} Its entry for a session's `mcpServers`.
     */
    async listen() {
        let me = this;

        me.http = createServer(me.onRequest.bind(me)).listen(0, '127.0.0.1');

        await once(me.http, 'listening');

        return {
            headers: [{name: 'Authorization', value: `Bearer ${me.bearer}`}],
            name   : 'walk',
            type   : 'http',
            url    : `http://127.0.0.1:${me.http.address().port}/mcp`
        }
    }

    /**
     * @summary Answers one request. It keeps no session, so each one gets a protocol server of its own.
     * @param {http.IncomingMessage} request
     * @param {http.ServerResponse}  response
     * @returns {Promise<void>}
     * @protected
     */
    async onRequest(request, response) {
        let me        = this,
            server    = new McpServer({name: 'walk', version: '1.0.0'}),
            transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined});

        if (request.headers.authorization !== `Bearer ${me.bearer}`) {
            response.writeHead(401).end();
            return
        }

        server.registerTool('remember', {
            description: 'Remembers one word.',
            inputSchema: {word: z.string()}
        }, ({word}) => {
            me.words.push(word);
            return {content: [{text: 'Remembered.', type: 'text'}]}
        });

        response.on('close', () => {
            transport.close();
            server.close()
        });

        await server.connect(transport);
        await transport.handleRequest(request, response)
    }
}

export default Neo.setupClass(WalkServer);
