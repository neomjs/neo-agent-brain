import {test, expect}             from '@playwright/test';
import fs                         from 'node:fs/promises';
import os                         from 'node:os';
import path                       from 'node:path';
import {armFleetSeatWake}         from '../../../../../../ai/services/fleet/armFleetSeatWake.mjs';
import {armSeatWakeRoute}         from '../../../../../../ai/daemons/wake/armSeatWakeRoute.mjs';
import {loadWakeReceiverManifest} from '../../../../../../ai/daemons/wake/receiver.mjs';

test.describe('real primary wake arming publication', () => {
    let dir, manifestPath;
    const sub    = 'WAKE_SUB:fixture', login = 'fixture', receiver = 'http://127.0.0.1:3199';
    const logger = {log(){},info(){},warn(){},error(){}};
    test.beforeEach(async () => {dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-arm-real-')); manifestPath = path.join(dir,'routes.json')});
    test.afterEach(async () => fs.rm(dir,{recursive:true,force:true}));

    const configFor = (family, home) => ({family,agentId:'seat-a',instanceHome:home,appBundle:'/Applications/Test.app',
        ...(family === 'codex-desktop' ? {hookNodePath:'/bin/node',hookModulePath:'/tmp/hook.mjs'} : {projectId:'project',projectRoot:'/tmp/project'})});
    const row = (id, adapter, trigger = 'SENT_TO_ME') => ({id,status:'active',agentIdentity:`@${login}`,trigger,
        harnessTarget:'a2a-webhook',harnessTargetMetadata:{adapter, url:`${receiver}/wake`, signingKey:'a'.repeat(64),
            ...(adapter === 'osascript' ? {appName:'Codex', focusSeedKey:'r'} : {})}});
    function client(rows, returned = sub, signal) {
        return () => ({init:async()=>({ok:true}),callTool:async (_name,args)=> {
            if (args.action === 'subscribe') {signal?.abort(); return {subscriptionId:returned}}
            if (args.action === 'list') return {subscriptions:rows};
            return {}
        },close:async()=>{}})
    }
    const tenantService = {resolveMcpResources:()=>({endpoint:'http://127.0.0.1:3102',resources:{'memory-core':{url:'http://127.0.0.1:3102/mc/mcp'}}}), resolveMcpCredential:()=> 'fixture'};
    const run           = ({family, rows, native=true, returned=sub, signal}) => {
        const home = path.join(dir,'agents','seat-a','harness',family), agent = {id:'seat-a',githubUsername:login,harnessType:family,mcpTarget:{kind:'tenant',tenantId:'x'}};
        return armFleetSeatWake({agent,instanceHome:home,planeBase:'http://127.0.0.1:3102',receiverBase:receiver,manifestPath,tenantService,
            createClient:client(rows,returned,signal),startSignal:signal?.signal,primarySession:native ? configFor(family,home) : null,logger})
    };

    for (const family of ['codex-desktop','antigravity']) {
        test(`${family} publishes the signed native route through the real builder`, async () => {
            const result = await run({family,rows:[row(sub,'primary-session')]});
            expect(result).toMatchObject({state:'ready',adapter:'primary-session',subscriptionId:sub,recipientState:'unknown'});
            expect((await loadWakeReceiverManifest(manifestPath)).routes[sub]).toMatchObject({agentIdentity:`@${login}`,admits:'wake/digest',
                harnessTargetMetadata:{adapter:'primary-session'},adapterConfig:{primarySession:{agentId:'seat-a',family}}});
        });
    }

    test('codex and antigravity refuse legacy osascript rows and never fall back to osascript when unready (#1735)', async () => {
        expect((await run({family:'codex-desktop',rows:[row(sub,'osascript')],native:false})).state).toBe('unarmed');
        expect((await run({family:'antigravity',rows:[row(sub,'osascript')],native:false})).state).toBe('unarmed');
        expect((await run({family:'codex-desktop',rows:[row(sub,'osascript')]})).state).toBe('unarmed');
        expect((await run({family:'codex-desktop',rows:[row('WAKE_SUB:other','primary-session')]})).state).toBe('unarmed');
    });

    test('opencode-desktop keeps its explicit osascript route untouched (#1735 out of scope)', async () => {
        const ocRow = {
            id:'WAKE_SUB:oc', status:'active', agentIdentity:`@${login}`, trigger:'SENT_TO_ME',
            harnessTarget:'a2a-webhook', harnessTargetMetadata:{adapter:'osascript', appName:'OpenCode', url:`${receiver}/wake`, signingKey:'a'.repeat(64)}
        };
        const result = await run({family:'opencode-desktop', rows:[ocRow], returned:'WAKE_SUB:oc', native:false});
        expect(result).toMatchObject({state:'ready', adapter:'osascript', subscriptionId:'WAKE_SUB:oc'});
    });

    test('an unrelated non-native adapter cannot be hidden by a valid native target, while a stale adapterless row is withdrawn (#1735)', async () => {
        const foreign = row('WAKE_SUB:other', 'opencode-server');
        expect((await run({family:'codex-desktop',rows:[row(sub,'primary-session'),foreign]})).state).toBe('unarmed');

        const adapterless = row('WAKE_SUB:adapterless', undefined);
        delete adapterless.harnessTargetMetadata.adapter;
        const result = await run({family:'codex-desktop',rows:[row(sub,'primary-session'),adapterless]});
        expect(result).toMatchObject({state:'ready',adapter:'primary-session',subscriptionId:sub});
        const published = (await loadWakeReceiverManifest(manifestPath)).routes;
        expect(published[sub]).toBeDefined();
        expect(published['WAKE_SUB:adapterless']).toBeUndefined();
    });

    test('rotation publish retains a separately admitted native wake, but not a different seat profile', async () => {
        const family = 'codex-desktop', home=path.join(dir,'agents','seat-a','harness',family), native=row(sub,'primary-session');
        expect((await run({family,rows:[native]})).state).toBe('ready');
        const rotation = {
            ...row('WAKE_SUB:rotation','osascript','SESSION_ROTATE'),
            harnessTargetMetadata:{adapter:'osascript', appName:'Claude', url:`${receiver}/wake`, signingKey:'a'.repeat(64)}
        };
        const args = {listSubscriptions:async()=>[native,rotation],manifestPath,tuple:{identity:`@${login}`,instanceType:'userDataDir',instanceAddress:path.join(home,'electron-profile')},
            desiredSubscriptionId:rotation.id,desiredAdapter:'osascript',logger};
        const published = await armSeatWakeRoute(args);
        expect(published.armed).toBe(true);
        expect(published.subscriptionIds).toContain(sub);
        const mismatched = await armSeatWakeRoute({...args,tuple:{...args.tuple,instanceAddress:'/other/profile'}});
        expect(mismatched.armed).toBe(false);
    });

    test('canceled Start withdraws before real manifest publication', async () => {
        const abort  = new AbortController();
        const result = await run({family:'codex-desktop',rows:[],signal:abort});
        expect(result.state).toBe('unarmed');
        await expect(fs.stat(manifestPath)).rejects.toMatchObject({code:'ENOENT'});
    });
});
