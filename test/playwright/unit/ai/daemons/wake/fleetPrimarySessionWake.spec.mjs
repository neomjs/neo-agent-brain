import {test, expect}                                                                                                                                            from '@playwright/test';
import fs                                                                                                                                                        from 'node:fs/promises';
import os                                                                                                                                                        from 'node:os';
import path                                                                                                                                                      from 'node:path';
import {randomUUID}                                                                                                                                              from 'node:crypto';
import {RECORD_RETENTION_MS, WakeReceiverState}                                                                                                                  from '../../../../../../ai/daemons/wake/receiverState.mjs';
import {dispatchFleetPrimarySessionWake, drainFleetPrimaryWakeRecord, enrollNativeWake, readNativeWakeOptIn, consumeNativeWakePrompt, startFleetPrimaryWakePump} from '../../../../../../ai/daemons/wake/fleetPrimarySessionWake.mjs';
import {
    ACTIVE_TURN_UNAVAILABLE_REASON,
    CODEX_HOOK_DIAGNOSTIC_REASONS,
    NATIVE_DIAGNOSTIC_REASONS,
    primaryWakeSpoolPath,
    stagePrimaryWake,
    STALLED_ACTIVE_TURN_MS,
    STALLED_ACTIVE_TURN_REASON,
    urgentPrimaryWakeSpoolPath
} from '../../../../../../ai/daemons/wake/primaryWakeSpool.mjs';
import {readAntigravityTranscriptProgress}                        from '../../../../../../ai/daemons/wake/antigravitySessionWake.mjs';
import {runAntigravitySidecar, runAntigravitySidecarWithShutdown} from '../../../../../../ai/daemons/wake/antigravityWakeSidecar.mjs';
import {readPrimarySessionWake}                                   from '../../../../../../ai/daemons/wake/primarySessionWake.mjs';
import {runPrimarySessionWakeCli}                                 from '../../../../../../ai/scripts/fleet/primarySessionWake.mjs';
import {withOutboxLock}                                           from '../../../../../../ai/daemons/wake/outboxLock.mjs';

let tempDir, state, manifestPath, stateDir;
test.beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fleet-main-wake-'));
    manifestPath = path.join(tempDir, 'routes.json');
    stateDir = path.join(tempDir, 'receiver');
    state = new WakeReceiverState({stateDir});
    await state.init();
    await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes:{}}),{mode:0o600})
});
test.afterEach(async () => fs.rm(tempDir,{force:true,recursive:true}));

test('enrolling one host agent is explicit and idempotent; another family or state directory cannot consume it', async () => {
    const input = {agentId:'fixture', family:'codex-desktop', manifestPath, stateDir};
    expect(await readNativeWakeOptIn(input)).toBe(null);
    const args = ['enroll','--agent','fixture','--family','codex-desktop','--manifest',manifestPath,'--state',stateDir];
    expect((await runPrimarySessionWakeCli(args)).enrollment).toEqual(await enrollNativeWake(input));
    expect(await readNativeWakeOptIn({...input,agentId:'peer'})).toBe(null);
    await expect(readNativeWakeOptIn({...input,family:'antigravity'})).rejects.toThrow();
    await expect(enrollNativeWake({...input,agentId:'../fixture'})).rejects.toThrow()
});

test('native quota observation is independent of queued mail, single-flight per enrolled seat and independent of Codex dispatch',async()=>{
    const families = ['codex-desktop','antigravity'],routes={},seen=[],drained=[],warnings=[],
          hold     = Promise.withResolvers(),ready=Promise.withResolvers();
    for(const family of families){
        const agentId = 'fixture-'+family;
        await enrollNativeWake({manifestPath,stateDir,agentId,family});
        routes['sub-'+family]={agentIdentity:'@'+agentId,admits:'wake/digest',harnessTargetMetadata:{adapter:'primary-session'},
            adapterConfig:{primarySession:{family,agentId}}};
    }
    await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes}));
    const pump = startFleetPrimaryWakePump({manifestPath,intervalMs:10,logger:{warn:message=>warnings.push(message)},
        drainRecord:async({route})=>{drained.push(route.adapterConfig.primarySession.family);if(drained.length===2)ready.resolve()},
        observeQuota:async({route})=>{seen.push(route.adapterConfig.primarySession.family);await hold.promise;
            if(route.adapterConfig.primarySession.family==='antigravity')throw new Error('PRIVATE TRANSCRIPT CONTENT')}
    });
    let timer;
    try{
        await Promise.race([ready.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('dispatch starved')),2000)})]);
        expect(seen.sort()).toEqual([...families].sort());
        expect(drained).toEqual(['codex-desktop','codex-desktop']);
    }finally{clearTimeout(timer);const stopping=pump.stop();hold.resolve();await stopping}
    expect(warnings).toEqual(['Native quota observation unavailable (Error).']);
});

test('Stop while enrollment waits on the lock leaves no new marker and preserves an existing one', async () => {
    const input = {agentId:'fixture', family:'codex-desktop', manifestPath, stateDir}, controller = new AbortController();
    const file  = path.join(tempDir, 'primary-session-seats', 'fixture.json');
    await fs.mkdir(path.dirname(file), {recursive:true});
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const holding = withOutboxLock(file, async () => { entered.resolve(); await release.promise });
    await entered.promise;
    const waiting = Promise.withResolvers();
    const pending = enrollNativeWake({...input, signal:controller.signal,
        lock:(target, fn) => { waiting.resolve(); return withOutboxLock(target, fn) }});
    await waiting.promise;
    controller.abort(); release.resolve(); await holding;
    await expect(pending).rejects.toThrow();
    expect(await readNativeWakeOptIn(input)).toBeNull();
    const existing = await enrollNativeWake(input), canceled = new AbortController();
    canceled.abort();
    await expect(enrollNativeWake({...input, signal:canceled.signal})).rejects.toThrow();
    expect(await readNativeWakeOptIn(input)).toEqual(existing)
});

test('native dispatch holds a busy or unguarded root, then waits for exact recipient evidence across a receiver restart', async () => {
    const seat      = '@fixture', threadId = randomUUID(), generation = '123:birth', sent = [];
    const latest    = {root:true,threadId,startedAt:1000,receiptOffset:120};
    let   idle      = false, verified = false, accepted = false;
    const transport = {
        listCodexWakeTargets    : async () => [latest],
        readCodexWakeActivity   : async () => ({state:idle?'idle':'busy'}),
        verifyCodexWakeAdmission: async () => ({verified}),
        sendCodexSessionWake    : async request => { sent.push(request); return {state:'enqueued'} },
        readCodexWakeReceipt    : async request => accepted && request.threadId===threadId && request.text===sent[0].text &&
            request.receiptOffset===120 ? {state:'turn-started',threadId,turnId:'fixture-turn'} : {state:'unknown'}
    };
    const envelope = {eventType:'wake/digest',agentIdentity:seat,subscriptionId:'WAKE_SUB:fixture',payload:{totalEvents:1,breakdown:{sent_to_me:{count:1,latest:{subject:'Only the peer may read this'}}}}};
    const route    = {agentIdentity:seat,harnessTargetMetadata:{adapter:'primary-session'},adapterConfig:{primarySession:{agentId:'fixture',family:'codex-desktop',
        instanceHome:path.join(tempDir,'home'),appBundle:path.join(tempDir,'ChatGPT.app')}}};
    const record = (await state.accept({subscriptionId:'WAKE_SUB:fixture',eventId:'one',envelope,route})).record;
    await enrollNativeWake({manifestPath,stateDir,agentId:'fixture',family:'codex-desktop'});
    await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes:{'WAKE_SUB:fixture':route}}));
    const options = {state,stateDir,manifestPath,codexTransport:transport,inspectResident:async () => ({generation,workspaceRoot:tempDir})};
    expect((await dispatchFleetPrimarySessionWake(record,options)).status).toBe('pending');
    idle = true;
    expect((await dispatchFleetPrimarySessionWake(record,options)).status).toBe('pending');
    expect(sent).toHaveLength(0);
    verified = true;
    for (const verifyCodexRoute of [async () => false, async () => { throw new Error('custody unavailable') }]) {
        expect((await dispatchFleetPrimarySessionWake(record,{...options,verifyCodexRoute})).status).toBe('pending');
        expect(sent).toHaveLength(0)
    }
    expect((await dispatchFleetPrimarySessionWake(record,options)).status).toBe('unknown');
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/^\[NEO_WAKE_V1:[0-9a-f-]{36}\] \[WAKE\]/);
    const restarted = new WakeReceiverState({stateDir});
    expect((await dispatchFleetPrimarySessionWake(record,{...options,state:restarted})).status).toBe('unknown');
    const nonce = sent[0].text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
    expect(sent[0].text).not.toContain('Only the peer');
    const request = {...options, family:'codex-desktop',agentId:'fixture',threadId,nonce,turnId:'fixture-turn'};
    expect(await consumeNativeWakePrompt({...request,threadId:randomUUID()})).toEqual({admitted:false});
    const redemption = await consumeNativeWakePrompt(request);
    expect(redemption.admitted).toBe(true);
    expect(redemption.digest).toContain('Only the peer may read this');
    expect(await consumeNativeWakePrompt(request)).toEqual({admitted:false});
    accepted = true;
    latest.startedAt += 13; // An already-admitted receipt still settles when a fresh selection would be held.
    const receipt = await dispatchFleetPrimarySessionWake(record,{...options,state:restarted});
    expect(receipt.status).toBe('delivered');
    expect(receipt.recipient).toMatchObject({seat,generation,threadId,recordKey:record.recordKey});
    expect(sent).toHaveLength(1)
});

test('a pending marker follows the peer across a new main start and an old root or child obtains no digest', async () => {
    const seat      = '@fixture', oldRoot = randomUUID(), newRoot = randomUUID(), helper = randomUUID();
    const sub       = 'WAKE_SUB:handoff', generation = '203:birth', family = 'codex-desktop';
    let   latest    = oldRoot, attempt, admitted;
    const sent      = [];
    const transport = {
        listCodexWakeTargets    : async () => [{root:true,threadId:latest,startedAt:latest===oldRoot?1:2,receiptOffset:0}],
        readCodexWakeActivity   : async () => ({state:'idle'}),
        verifyCodexWakeAdmission: async () => ({verified:true}),
        sendCodexSessionWake    : async request => { sent.push(request); attempt = request; return {state:'enqueued'} },
        readCodexWakeReceipt    : async ({threadId,text}) => admitted && admitted.threadId === threadId && text === attempt.text ?
            {state:'turn-started',threadId,turnId:'recipient-turn'} : {state:'unknown'}
    };
    const config = {agentId:'fixture',family,instanceHome:path.join(tempDir,'home'),appBundle:path.join(tempDir,'ChatGPT.app')};
    const route  = {agentIdentity:seat,harnessTargetMetadata:{adapter:'primary-session'},adapterConfig:{primarySession:config}};
    await enrollNativeWake({manifestPath,stateDir,agentId:config.agentId,family});
    await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes:{[sub]:route}}));
    const envelope = {eventType:'wake/digest',agentIdentity:seat,subscriptionId:sub,
        payload:{totalEvents:1,breakdown:{sent_to_me:{count:1,latest:{subject:'private subject'}}}}};
    const record   = (await state.accept({subscriptionId:sub,eventId:'handoff',envelope,route})).record;
    const options  = {state,stateDir,manifestPath,codexTransport:transport,inspectResident:async () => ({generation,workspaceRoot:tempDir})};
    const dispatch = () => dispatchFleetPrimarySessionWake(record,options);
    const redeem   = (threadId,text) => consumeNativeWakePrompt({...options,agentId:config.agentId,family,threadId,
        turnId:'recipient-turn',nonce:text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1]});

    expect((await dispatch()).status).toBe('unknown');
    const staleMarker = attempt.text;
    latest = newRoot;
    expect(await redeem(oldRoot,staleMarker)).toEqual({admitted:false});
    expect((await dispatch()).status).toBe('unknown');
    expect(sent.map(s => s.threadId)).toEqual([oldRoot,newRoot]);
    expect(attempt.text).not.toContain('private subject');
    expect(await redeem(oldRoot,staleMarker)).toEqual({admitted:false});
    expect(await redeem(helper,attempt.text)).toEqual({admitted:false});
    expect(await redeem(newRoot,attempt.text)).toEqual({admitted:true,digest:expect.stringContaining('private subject')});
    admitted = {threadId:newRoot};
    expect((await dispatch()).recipient.threadId).toBe(newRoot);
    expect(sent).toHaveLength(2)
});

for (const [failure, reason] of Object.entries({
    'resident-unavailable': 'resident-unavailable',
    'selection-null'      : 'selection-unavailable',
    'selection-throws'    : 'selection-unavailable',
    'root-start-changed'  : 'selection-root-start-changed'
})) {
    test(`a spent same-root denial recovers exactly once after ${failure}`, async () => {
        const seat      = '@fixture', threadId = randomUUID(), generation = '123:birth', turnId = randomUUID(), sent = [];
        const agentId   = 'fixture', family = 'codex-desktop', sub = 'WAKE_SUB:retry';
        let   selector  = 'ready', proof = null;
        const live      = async () => ({generation,workspaceRoot:tempDir});
        const transport = {
            listCodexWakeTargets: async () => {
                if (selector === 'selection-throws') throw new Error('private driver detail');
                if (selector === 'selection-null') return [];
                return [{root:true,threadId,startedAt:selector === 'root-start-changed' ? 1013 : 1000,receiptOffset:0}]
            },
            readCodexWakeActivity   : async () => ({state:'idle'}),
            verifyCodexWakeAdmission: async () => ({verified:true}),
            sendCodexSessionWake    : async request => {sent.push(request); return {state:'enqueued'}},
            readCodexWakeReceipt    : async ({text}) => proof === text ? {state:'turn-started',threadId,turnId} : {state:'unknown'}
        };
        const route = {agentIdentity:seat,admits:'wake/digest',harnessTargetMetadata:{adapter:'primary-session'},adapterConfig:{primarySession:{agentId,family,
            instanceHome:path.join(tempDir,'home'),appBundle:path.join(tempDir,'ChatGPT.app')}}};
        const envelope = {eventType:'wake/digest',agentIdentity:seat,subscriptionId:sub,
            payload:{totalEvents:1,breakdown:{sent_to_me:{count:1,latest:{subject:'private digest'}}}}};
        const {record} = await state.accept({subscriptionId:sub,eventId:failure,envelope,route});
        await enrollNativeWake({manifestPath,stateDir,agentId,family});
        await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes:{[sub]:route}}));
        const options = {state,stateDir,manifestPath,codexTransport:transport,inspectResident:live};
        const pump    = () => drainFleetPrimaryWakeRecord({state,stateDir,manifestPath,subscriptionId:sub,route,
            dispatch:(item, extra) => dispatchFleetPrimarySessionWake(item,{...extra,...options})});
        const claimPath = path.join(stateDir,'primary-sessions','fixture.json.claim.json');
        await stagePrimaryWake(record,{state,stateDir}); await pump();
        expect(sent).toHaveLength(1);
        const oldNonce = sent[0].text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
        const base     = {manifestPath,stateDir,agentId,family,threadId,turnId,nonce:oldNonce,codexTransport:transport,inspectResident:live};
        // A different thread, nonce or unproven native turn cannot spend this attempt.
        expect(await consumeNativeWakePrompt({...base,threadId:randomUUID()})).toEqual({admitted:false});
        expect(await consumeNativeWakePrompt({...base,nonce:randomUUID()})).toEqual({admitted:false});
        expect(await consumeNativeWakePrompt({...base,turnId:null,inspectResident:async()=>null})).toEqual({admitted:false});
        await expect(fs.stat(claimPath)).rejects.toMatchObject({code:'ENOENT'});
        // An unknown submit/crash or a different process generation alone never triggers retry.
        expect(await consumeNativeWakePrompt({...base,inspectResident:async()=>({generation:'other',workspaceRoot:tempDir})})).toEqual({admitted:false});
        await pump(); expect(sent).toHaveLength(1);
        // A failed claim read/write, like a crash before the denial is durable, is still unknown.
        await fs.mkdir(claimPath);
        await expect(consumeNativeWakePrompt({...base,inspectResident:async()=>null})).rejects.toThrow();
        await fs.rmdir(claimPath);
        await pump(); expect(sent).toHaveLength(1);
        selector = failure;
        const failedResident = failure === 'resident-unavailable' ? async()=>null : live;
        expect(await consumeNativeWakePrompt({...base,inspectResident:failedResident})).toEqual({admitted:false});
        const claim = JSON.parse(await fs.readFile(claimPath,'utf8'));
        expect(claim).toMatchObject({nonce:oldNonce,threadId,turnId,generation,admitted:false,reason});
        expect(await consumeNativeWakePrompt(base)).toEqual({admitted:false});
        selector = 'ready'; await pump();
        expect((await stagePrimaryWake(record,{state,stateDir})).reason).toBe(`native-recipient:${claim.reason}`);
        expect(sent).toHaveLength(1);
        await pump(); expect(sent).toHaveLength(2);
        const newNonce = sent[1].text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
        expect(newNonce).not.toBe(oldNonce);
        expect(await consumeNativeWakePrompt(base)).toEqual({admitted:false});
        const granted = await consumeNativeWakePrompt({...base,nonce:newNonce});
        expect(granted.admitted).toBe(true); expect(granted.digest).toContain('private digest');
        expect(await consumeNativeWakePrompt({...base,nonce:newNonce})).toEqual({admitted:false});
        proof = sent[1].text; await pump();
        expect((await stagePrimaryWake(record,{state,stateDir})).status).toBe('delivered');
        expect(sent).toHaveLength(2)
    })
}

test('App denial-only cannot spend another attempt, epoch, or an already granted claim', async () => {
    const agentId = 'fixture', seat = '@fixture', family = 'antigravity', threadId = randomUUID(), nonce = randomUUID(), generation = '123:birth';
    const sub     = 'WAKE_SUB:deny-only', route = {agentIdentity:seat,admits:'wake/digest',harnessTargetMetadata:{adapter:'primary-session'},
        adapterConfig:{primarySession:{agentId,family,instanceHome:path.join(tempDir,'home'),appBundle:path.join(tempDir,'App.app')}}};
    const envelope = {eventType:'wake/digest',agentIdentity:seat,subscriptionId:sub,payload:{totalEvents:1}};
    await enrollNativeWake({manifestPath,stateDir,agentId,family});
    await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes:{[sub]:route}}));
    const {record}  = await state.accept({subscriptionId:sub,eventId:'deny-only',envelope,route});
    const directory = path.join(stateDir,'primary-sessions'), statePath = path.join(directory,'fixture.json'), claimPath = statePath + '.claim.json';
    await fs.mkdir(directory,{mode:0o700});
    await fs.writeFile(statePath,JSON.stringify({version:1,binding:{seat,family,generation,threadId},
        inflight:{status:'unknown',nonce,recordKey:record.recordKey}}),{mode:0o600});
    const request = {manifestPath,stateDir,agentId,family,threadId,nonce,denyOnly:true,expectedGeneration:generation};
    for (const changed of [{threadId:randomUUID()},{nonce:randomUUID()},{expectedGeneration:'other'}]) {
        expect(await consumeNativeWakePrompt({...request,...changed})).toEqual({admitted:false})
    }
    await expect(fs.stat(claimPath)).rejects.toMatchObject({code:'ENOENT'});
    const granted = {nonce,threadId,generation,recordKey:record.recordKey,admitted:true};
    await fs.writeFile(claimPath,JSON.stringify(granted),{mode:0o600});
    expect(await consumeNativeWakePrompt(request)).toEqual({admitted:false});
    expect(JSON.parse(await fs.readFile(claimPath,'utf8'))).toEqual(granted);
    await fs.unlink(claimPath);
    expect(await consumeNativeWakePrompt(request)).toEqual({admitted:false});
    expect(JSON.parse(await fs.readFile(claimPath,'utf8'))).toMatchObject({nonce,threadId,generation,admitted:false,reason:'selection-unavailable'})
});

test('withdrawal of enrollment while a recipient is proving its root prevents content redemption', async () => {
    const agentId = 'fixture', seat = '@fixture', family = 'codex-desktop', threadId = randomUUID(), nonce = randomUUID();
    const config  = {agentId,family,instanceHome:path.join(tempDir,'home'),appBundle:path.join(tempDir,'ChatGPT.app')};
    const sub     = 'WAKE_SUB:revocation';
    const route   = {agentIdentity:seat,harnessTargetMetadata:{adapter:'primary-session'},adapterConfig:{primarySession:config}};
    await enrollNativeWake({manifestPath,stateDir,agentId,family});
    await fs.writeFile(manifestPath,JSON.stringify({schemaVersion:1,routes:{[sub]:route}}));
    const envelope  = {eventType:'wake/digest',agentIdentity:seat,subscriptionId:sub,payload:{totalEvents:1}};
    const {record}  = await state.accept({subscriptionId:sub,eventId:'revocation',envelope,route});
    const directory = path.join(stateDir,'primary-sessions');
    await fs.mkdir(directory,{mode:0o700});
    await fs.writeFile(path.join(directory,'fixture.json'),JSON.stringify({version:1,
        binding:{seat,family,generation:'live',threadId},inflight:{status:'unknown',nonce,recordKey:record.recordKey}}),{mode:0o600});
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const attempt = consumeNativeWakePrompt({manifestPath,stateDir,agentId,family,threadId,nonce,
        inspectResident:async () => ({generation:'live',workspaceRoot:tempDir}),
        codexTransport:{listCodexWakeTargets:async () => {
            entered.resolve();
            await release.promise;
            return [{root:true,threadId,startedAt:100}]
        }}});
    await entered.promise;
    try { await fs.unlink(path.join(tempDir,'primary-session-seats','fixture.json')) } finally { release.resolve() }
    expect(await attempt).toEqual({admitted:false});
    await expect(fs.stat(path.join(directory,'fixture.json.claim.json'))).rejects.toMatchObject({code:'ENOENT'})
});

test('urgent pull follows a handoff, checks the exact turn and preserves an ambiguous normal send', async () => {
    const seat   = '@fixture', oldRoot = randomUUID(), newRoot = randomUUID();
    const sub    = 'WAKE_SUB:urgent-handoff', generation = '301:birth', family = 'codex-desktop', agentId = 'fixture';
    const config = {agentId, family, instanceHome: path.join(tempDir, 'home'), appBundle: path.join(tempDir, 'ChatGPT.app'),
        hookLauncherPath: path.join(tempDir, 'codex-hook-launcher')};
    const home       = path.join(config.instanceHome, 'codex-home'), transcriptPath = path.join(home, 'sessions', 'root.jsonl');
    const configHash = '1'.repeat(64), moduleHash = '2'.repeat(64), idleSent = [];
    const pull       = {home, transcriptPath, configHash, moduleHash, ancestors: [{pid: 301, startedAt: 'birth'}]};
    const read       = suffix => fs.readFile(path.join(stateDir, 'primary-sessions', 'fixture' + suffix + '.json'), 'utf8').then(JSON.parse);
    const request    = () => read('.codex-pull');
    let   latest     = oldRoot, busy = false, turnId = randomUUID(), proof, offset = 124;
    const transport  = {
        listCodexWakeTargets: async () => [{root: true, threadId: latest, startedAt: latest === oldRoot ? 1 : 2,
            workspaceRoot: tempDir, rolloutPath: transcriptPath, receiptOffset: {offset}}],
        readCodexWakeActivity   : async () => busy ? {state: 'busy', turnId} : {state: 'idle'},
        verifyCodexWakeAdmission: async ({activeTurn}) => activeTurn ? {verified: true, configHash, moduleHash} : {verified: true},
        sendCodexSessionWake    : async req => { idleSent.push(req); return {state: 'enqueued'} },
        readCodexWakeReceipt    : async ({activeTurnId, receiptOffset}) =>
            activeTurnId === turnId && receiptOffset.offset === 124 ? proof : {state: 'unknown'}
    };
    const route = {agentIdentity: seat, harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));
    const nowIso   = new Date().toISOString();
    const envelope = {
        eventType     : 'wake/digest',
        agentIdentity : seat,
        subscriptionId: sub,
        payload       : {
            totalEvents: 1,
            urgent     : true,
            breakdown  : {sent_to_me: {count: 1, highestPriority: 'high', latest: {priority: 'high', sentAt: nowIso, subject: 'urgent handoff'}}}
        }
    };
    const {record} = await state.accept({subscriptionId: sub, eventId: 'urgent-handoff', envelope, route, metadata: {urgent: true}});
    const options  = {state, stateDir, manifestPath, codexTransport: transport, verifyCodexRoute: async () => true,
        inspectResident: async () => ({generation, pid: 301, startedAt: 'birth', workspaceRoot: tempDir})};
    const dispatch = (extra = {}) => dispatchFleetPrimarySessionWake(record, {...options, ...extra});
    const redeem   = (nonce, extra = {}) => consumeNativeWakePrompt({...options, agentId, family,
        threadId: latest, turnId, nonce, pull, ...extra});

    const normal = (await state.accept({subscriptionId: sub, eventId: 'normal', route,
        envelope: {...envelope, payload: {totalEvents: 1}}, metadata: {urgent: false}})).record;
    expect((await dispatchFleetPrimarySessionWake(normal, options)).status).toBe('unknown');
    const original = (await read('')).inflight;
    busy = true;
    expect((await dispatch({verifyCodexRoute: async () => false})).status).toBe('pending');
    expect((await dispatch({verifyCodexRoute: async () => { busy = false; return true }})).status).toBe('pending');
    busy = true;
    for (const blocked of [
        {...record, deferReason: 'context-gate:operator-dialogue'},
        {...record, expectedRecipient: {threadId: oldRoot}},
        {...record, envelope: {...envelope, payload: {totalEvents: 1, urgent: true}}},
        {...record, envelope: {...envelope, payload: {...envelope.payload, urgent: false}}}
    ]) {
        expect((await dispatchFleetPrimarySessionWake(blocked, options)).status).toBe('pending')
    }
    await expect(request()).rejects.toMatchObject({code: 'ENOENT'});
    expect((await dispatch()).status).toBe('unknown');
    const interrupted = await request();
    // Crash window after persisting the attempt but before publishing its unclaimed hint.
    await fs.unlink(path.join(stateDir, 'primary-sessions', agentId + '.codex-pull.json'));
    expect((await dispatch({state: new WakeReceiverState({stateDir})})).status).toBe('unknown');
    const first = await request();
    expect(first.nonce).not.toBe(interrupted.nonce);
    expect(await redeem(interrupted.nonce)).toEqual({admitted: false});
    expect(first).toMatchObject({threadId: oldRoot, turnId});
    expect(JSON.stringify(first)).not.toContain('urgent handoff');
    expect((await dispatch()).status).toBe('unknown');
    expect(await request()).toEqual(first);
    let replaced = false;
    expect(await redeem(first.nonce, {
        inspectResident: async () => replaced ? null : options.inspectResident(),
        codexTransport : {...transport, readCodexWakeActivity: async () => {
            replaced = true;
            return {state: 'busy', turnId}
        }}
    })).toEqual({admitted: false});
    // Both the main and its rollout may change between the lifecycle scan and the manifest grant.
    for (const change of [() => { latest = newRoot }, () => { offset++ }]) {
        const checked = Promise.withResolvers();
        let redemption;
        await withOutboxLock(manifestPath, async () => {
            redemption = redeem(first.nonce, {codexTransport: {...transport, readCodexWakeActivity: async () => {
                checked.resolve();
                return {state: 'busy', turnId}
            }}});
            await checked.promise;
            change()
        });
        expect(await redemption).toEqual({admitted: false});
        expect(await request()).toEqual(first);
        latest = oldRoot;
        offset = 124
    }
    for (const invalid of [{threadId: randomUUID()}, {turnId: randomUUID()}, {pull: undefined}, {agentId: 'other'},
        {pull: {...pull, deadline: 0}},
        {pull: {...pull, home: tempDir}}, {pull: {...pull, transcriptPath: tempDir}}, {pull: {...pull, moduleHash: configHash}},
        {pull: {...pull, configHash: moduleHash}}, {pull: {...pull, ancestors: [{pid: 301, startedAt: 'old'}]}},
        {inspectResident: async () => ({generation: 'different'})}]) {
        expect(await redeem(first.nonce, invalid)).toEqual({admitted: false})
    }
    const previous = turnId;
    turnId = randomUUID();
    expect(await redeem(first.nonce, {turnId: previous})).toEqual({admitted: false});
    expect((await dispatch()).status).toBe('unknown');
    const second = await request();
    expect(second.nonce).not.toBe(first.nonce);
    expect((await read('')).inflight).toEqual(original);
    expect(idleSent).toHaveLength(1);
    latest = newRoot;
    expect(await redeem(second.nonce, {threadId: oldRoot})).toEqual({admitted: false});
    expect((await dispatch()).status).toBe('unknown');
    const third = await request();
    expect(third).toMatchObject({threadId: newRoot, turnId});
    expect(third.nonce).not.toBe(second.nonce);
    expect(await redeem(original.nonce, {threadId: oldRoot, pull: undefined})).toEqual({admitted: false});

    const grants = await Promise.all([redeem(third.nonce), redeem(third.nonce)]);
    expect(grants.filter(r => r.admitted)).toEqual([{admitted: true, digest: expect.stringContaining('urgent handoff')}]);
    const restarted = {state: new WakeReceiverState({stateDir})};
    await expect(request()).rejects.toMatchObject({code: 'ENOENT'});
    // A crash after granting content cannot certify that the recipient never saw it.
    latest = randomUUID();
    expect((await dispatch(restarted)).status).toBe('unknown');
    await expect(request()).rejects.toMatchObject({code: 'ENOENT'});
    latest = newRoot;
    busy = false;
    expect((await dispatch(restarted)).status).toBe('unknown');
    expect(await redeem(third.nonce)).toEqual({admitted: false});
    const observedAt = new Date().toISOString();
    for (const invalid of [{state: 'turn-started'}, {turnId: previous}, {threadId: oldRoot}, {observedAt: undefined}]) {
        proof = {state: 'turn-sampled', threadId: newRoot, turnId, observedAt, ...invalid};
        expect((await dispatch(restarted)).status).toBe('unknown')
    }
    proof = {state: 'turn-sampled', threadId: newRoot, turnId, observedAt};
    expect(await dispatch(restarted)).toMatchObject({status: 'delivered', recipientObservedAt: observedAt,
        recipient: {seat, generation, threadId: newRoot, recordKey: record.recordKey, nonce: third.nonce}});
    const {urgentInflight} = await read('');
    expect(urgentInflight).toMatchObject({activeTurnId: turnId, recipientObservedAt: observedAt});
    expect(Date.parse(urgentInflight.attemptedAt)).toBeGreaterThanOrEqual(Date.parse(record.acceptedAt));
    expect(Date.parse(urgentInflight.attemptedAt)).toBeLessThanOrEqual(Date.parse(observedAt));
    expect(idleSent).toHaveLength(1)
});

test('RA-5 — consumeNativeWakePrompt records non-root refusal onto .urgent.claim.json without touching normal .claim.json', async () => {
    const seat      = '@fixture', rootThread = randomUUID(), subThread = randomUUID();
    const sub       = 'WAKE_SUB:urgent-deny', generation = '302:birth', family = 'codex-desktop';
    const nonces    = [];
    const transport = {
        listCodexWakeTargets    : async () => [{root: true, threadId: rootThread, startedAt: 10, receiptOffset: 0}],
        readCodexWakeActivity   : async () => ({state: 'idle'}),
        verifyCodexWakeAdmission: async () => ({verified: true}),
        sendCodexSessionWake    : async ({text}) => {
            nonces.push(text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1]);
            return {status: 'accepted'}
        },
        readCodexWakeReceipt    : async () => ({state: 'unknown'})
    };
    const config = {agentId: 'fixture', family, instanceHome: path.join(tempDir, 'home'), appBundle: path.join(tempDir, 'ChatGPT.app'),
        hookLauncherPath: path.join(tempDir, 'codex-hook-launcher')};
    const route = {agentIdentity: seat, harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));
    const options = {state, stateDir, manifestPath, codexTransport: transport, inspectResident: async () => ({generation, workspaceRoot: tempDir})};
    const nowIso  = new Date().toISOString();

    const {record: urgentRecord} = await state.accept({
        subscriptionId: sub,
        eventId       : 'urgent-refuse',
        envelope      : {
            eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub,
            payload  : {totalEvents: 1, urgent: true, breakdown: {sent_to_me: {count: 1, highestPriority: 'high', latest: {priority: 'high', sentAt: nowIso}}}}
        },
        route,
        metadata: {urgent: true}
    });
    expect((await dispatchFleetPrimarySessionWake(urgentRecord, options)).status).toBe('unknown');
    expect(nonces).toHaveLength(1);

    const stateFile = path.join(stateDir, 'primary-sessions', 'fixture.json');
    // The same high event already has a queued nonce. A newly busy owner cannot also pull it.
    const activeId = randomUUID();
    const busy     = {...transport, readCodexWakeActivity: async () => ({state: 'busy', turnId: activeId}),
        verifyCodexWakeAdmission: async () => ({verified: true, configHash: 'a'.repeat(64), moduleHash: 'b'.repeat(64)})};
    const retry = await dispatchFleetPrimarySessionWake(urgentRecord, {...options, codexTransport: busy, verifyCodexRoute: async () => true});
    expect(retry).toMatchObject({status: 'unknown', nonce: nonces[0]});
    expect(JSON.parse(await fs.readFile(stateFile, 'utf8')).urgentInflight).toMatchObject({deliveryMode: 'idle', nonce: nonces[0]});
    await expect(fs.stat(path.join(stateDir, 'primary-sessions', 'fixture.codex-pull.json'))).rejects.toMatchObject({code: 'ENOENT'});
    expect(nonces).toHaveLength(1);
    const sentinelNormalClaim = {nonce: randomUUID(), recordKey: 'a'.repeat(64), admitted: true};
    await fs.writeFile(`${stateFile}.claim.json`, JSON.stringify(sentinelNormalClaim), {mode: 0o600});

    const denied = await consumeNativeWakePrompt({
        ...options,
        agentId : config.agentId,
        family,
        threadId: subThread,
        turnId  : randomUUID(),
        nonce   : nonces[0]
    });
    expect(denied).toEqual({admitted: false});

    // Unknown threadId fails the binding check before any claim file is touched; force root: false
    // on rootThread to verify the refuseSpent path writes .urgent.claim.json directly.
    expect(JSON.parse(await fs.readFile(`${stateFile}.claim.json`, 'utf8'))).toEqual(sentinelNormalClaim);

    const refuseTransport = {
        ...transport,
        listCodexWakeTargets: async () => [{root: false, threadId: rootThread, startedAt: 10, receiptOffset: 0}]
    };
    const turnId = randomUUID();
    expect(await consumeNativeWakePrompt({
        ...options,
        codexTransport: refuseTransport,
        agentId       : config.agentId,
        family,
        threadId      : rootThread,
        turnId,
        nonce         : nonces[0]
    })).toEqual({admitted: false});

    const urgentClaim = JSON.parse(await fs.readFile(`${stateFile}.urgent.claim.json`, 'utf8'));
    expect(urgentClaim).toMatchObject({
        nonce    : nonces[0],
        recordKey: urgentRecord.recordKey,
        admitted : false,
        reason   : 'selection-unavailable'
    });
    expect(JSON.parse(await fs.readFile(`${stateFile}.claim.json`, 'utf8'))).toEqual(sentinelNormalClaim);

    // Replaying the same spent urgent nonce stays denied without touching .claim.json.
    expect(await consumeNativeWakePrompt({
        ...options,
        agentId : config.agentId,
        family,
        threadId: rootThread,
        turnId,
        nonce   : nonces[0]
    })).toEqual({admitted: false});
});

test('RA-5 — concurrent normal (.claim.json) and urgent (.urgent.claim.json) claims remain isolated through settlement', async () => {
    const seat      = '@fixture', threadId = randomUUID();
    const sub       = 'WAKE_SUB:concurrent-claims', generation = '303:birth', family = 'codex-desktop';
    const sent      = [];
    const transport = {
        listCodexWakeTargets    : async () => [{root: true, threadId, startedAt: 10, receiptOffset: 0}],
        readCodexWakeActivity   : async () => ({state: 'idle'}),
        verifyCodexWakeAdmission: async () => ({verified: true}),
        sendCodexSessionWake    : async req => {
            sent.push(req);
            return {status: 'accepted'}
        },
        readCodexWakeReceipt    : async () => ({state: 'turn-started', threadId, turnId: 'turn-shared', observedAt: '2026-11-15T10:00:00.000Z'})
    };
    const config = {agentId: 'fixture', family, instanceHome: path.join(tempDir, 'home'), appBundle: path.join(tempDir, 'ChatGPT.app')};
    const route  = {agentIdentity: seat, harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));
    const options = {state, stateDir, manifestPath, codexTransport: transport, inspectResident: async () => ({generation, workspaceRoot: tempDir})};
    const nowIso  = new Date().toISOString();

    const {record: normalRecord} = await state.accept({
        subscriptionId: sub,
        eventId       : 'concurrent-normal',
        envelope      : {
            eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub,
            payload  : {totalEvents: 1, urgent: false, breakdown: {sent_to_me: {count: 1, highestPriority: 'normal', latest: {priority: 'normal', sentAt: nowIso, subject: 'ordinary msg'}}}}
        },
        route,
        metadata: {urgent: false}
    });
    const {record: urgentRecord} = await state.accept({
        subscriptionId: sub,
        eventId       : 'concurrent-urgent',
        envelope      : {
            eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub,
            payload  : {totalEvents: 1, urgent: true, breakdown: {sent_to_me: {count: 1, highestPriority: 'high', latest: {priority: 'high', sentAt: nowIso, subject: 'urgent msg'}}}}
        },
        route,
        metadata: {urgent: true}
    });

    expect((await dispatchFleetPrimarySessionWake(normalRecord, options)).status).toBe('unknown');
    expect((await dispatchFleetPrimarySessionWake(urgentRecord, options)).status).toBe('unknown');
    expect(sent).toHaveLength(2);

    const normalNonce = sent[0].text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
    const urgentNonce = sent[1].text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
    const stateFile   = path.join(stateDir, 'primary-sessions', 'fixture.json');

    const urgentConsume = await consumeNativeWakePrompt({...options, agentId: config.agentId, family, threadId, turnId: 'turn-shared', nonce: urgentNonce});
    expect(urgentConsume.admitted).toBe(true);
    expect(urgentConsume.digest).toContain('urgent msg');
    await expect(fs.stat(`${stateFile}.claim.json`)).rejects.toMatchObject({code: 'ENOENT'});

    expect(await dispatchFleetPrimarySessionWake(urgentRecord, options)).toMatchObject({status: 'delivered'});
    await state.transition(urgentRecord.recordKey, 'pending', 'delivered');

    const normalConsume = await consumeNativeWakePrompt({...options, agentId: config.agentId, family, threadId, turnId: 'turn-shared', nonce: normalNonce});
    expect(normalConsume.admitted).toBe(true);
    expect(normalConsume.digest).toContain('ordinary msg');
    expect(JSON.parse(await fs.readFile(`${stateFile}.urgent.claim.json`, 'utf8')).nonce).toBe(urgentNonce);
    expect(JSON.parse(await fs.readFile(`${stateFile}.claim.json`, 'utf8')).nonce).toBe(normalNonce);

    expect(await dispatchFleetPrimarySessionWake(normalRecord, options)).toMatchObject({status: 'delivered'});
});

test('an idle wake whose turn ended without the hook settles unacknowledged, an admitted claim never does, and a late hook gets nothing', async () => {
    const seat      = '@fixture', threadId = randomUUID();
    const sub       = 'WAKE_SUB:unacknowledged', generation = '404:birth', family = 'codex-desktop';
    const sent      = [], ended = new Set();
    const transport = {
        listCodexWakeTargets    : async () => [{root: true, threadId, startedAt: 10, receiptOffset: 0}],
        readCodexWakeActivity   : async () => ({state: 'idle'}),
        verifyCodexWakeAdmission: async () => ({verified: true}),
        sendCodexSessionWake    : async req => { sent.push(req); return {status: 'accepted'} },
        // A turn listed in `ended` finished without the acknowledgement, whether or not its hook admitted.
        readCodexWakeReceipt    : async ({text}) => ended.has(text)
            ? {state: 'turn-unacknowledged', threadId, turnId: 'turn-bare'} : {state: 'unknown'}
    };
    const config = {agentId: 'fixture', family, instanceHome: path.join(tempDir, 'home'), appBundle: path.join(tempDir, 'ChatGPT.app')};
    const route  = {agentIdentity: seat, harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));
    const options = {state, stateDir, manifestPath, codexTransport: transport, inspectResident: async () => ({generation, workspaceRoot: tempDir})};
    const accept  = async (eventId, urgent) => (await state.accept({
        subscriptionId: sub, eventId, route, metadata: {urgent},
        envelope      : {eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub, payload: {totalEvents: 1, urgent,
            breakdown: {sent_to_me: {count: 1, highestPriority: urgent ? 'high' : 'normal', latest: {priority: urgent ? 'high' : 'normal', sentAt: new Date().toISOString(), subject: eventId}}}}}
    })).record;
    const urgentRecord = await accept('bare-urgent', true), normalRecord = await accept('held-ordinary', false);
    const nonceOf      = req => req.text.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];

    expect((await dispatchFleetPrimarySessionWake(urgentRecord, options)).status).toBe('unknown');
    expect(await dispatchFleetPrimarySessionWake(normalRecord, options)).toMatchObject({status: 'pending', reason: 'urgent delivery in progress'});
    expect(sent).toHaveLength(1);

    ended.add(sent[0].text);
    expect(await dispatchFleetPrimarySessionWake(urgentRecord, options)).toMatchObject({status: 'delivered', acknowledged: false});
    expect(await consumeNativeWakePrompt({...options, agentId: config.agentId, family, threadId, turnId: 'turn-bare', nonce: nonceOf(sent[0])})).toEqual({admitted: false});

    await state.transition(urgentRecord.recordKey, 'pending', 'delivered');
    expect((await dispatchFleetPrimarySessionWake(normalRecord, options)).status).toBe('unknown');
    expect(sent).toHaveLength(2);
    const redemption = await consumeNativeWakePrompt({...options, agentId: config.agentId, family, threadId, turnId: 'turn-held', nonce: nonceOf(sent[1])});
    expect(redemption.admitted).toBe(true);
    ended.add(sent[1].text);
    expect((await dispatchFleetPrimarySessionWake(normalRecord, options)).status).toBe('unknown');
    expect((await readPrimarySessionWakeState()).inflight).toMatchObject({status: 'unknown', nonce: nonceOf(sent[1])});

    async function readPrimarySessionWakeState() {
        return JSON.parse(await fs.readFile(path.join(stateDir, 'primary-sessions', 'fixture.json'), 'utf8'))
    }
});

test('finished unacknowledged or unechoed Antigravity idle turns settle as acknowledged: false and unblock subsequent wakes', async () => {
    const seat    = '@fixture', threadId = randomUUID();
    const sub     = 'WAKE_SUB:agy-unacknowledged', generation = '405:birth', family = 'antigravity';
    const home    = path.join(tempDir, 'home'), projectRoot = tempDir, appBundle = path.join(tempDir, 'gen', 'Antigravity.app');
    const sent    = [], finished = new Set();
    const sidecar = {appPid:405, appStart:'birth', appBundle, instanceHome:home, environment:{ANTIGRAVITY_AGENTAPI_EXE:'/bin/language_server'}};
    const logsDir = path.join(tempDir, 'agy', 'brain', threadId, '.system_generated', 'logs');
    await fs.mkdir(logsDir, {recursive:true});
    await fs.writeFile(path.join(logsDir, 'transcript.jsonl'), '');
    const transport = {
        latestAntigravityWakeTarget   : async () => ({root:true, threadId, startSequence:1, status:'CASCADE_RUN_STATUS_IDLE'}),
        readAntigravityWakeTarget     : async () => ({threadId, projectId:'p', status:'CASCADE_RUN_STATUS_IDLE'}),
        verifyAntigravityWakeAdmission: async () => ({verified:true}),
        captureAntigravityWakeCursor  : () => ({dev:1, ino:1, offset:0, tailHash:'a'.repeat(64)}),
        sendAntigravitySessionWake    : async req => { sent.push(req); return {outcome:'unknown', reason:'agentapi-dispatch-exited-zero'} },
        readAntigravityWakeReceipt    : ({text}) => finished.has(text) ? {outcome:'turn-unacknowledged'} : {outcome:'unknown'}
    };
    const config = {agentId:'fixture', family, instanceHome:home, appBundle, projectId:'p', projectRoot};
    const route  = {agentIdentity:seat, harnessTargetMetadata:{adapter:'primary-session'}, adapterConfig:{primarySession:config}};
    await enrollNativeWake({manifestPath, stateDir, agentId:config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion:1, routes:{[sub]:route}}));
    const options = {state, stateDir, manifestPath, sidecar, antigravityTransport:transport, appDataDir:path.join(tempDir, 'agy'),
        inspectResident:async () => ({generation, pid:405, startedAt:'birth', workspaceRoot:projectRoot})};
    const accept = async (eventId, urgent) => (await state.accept({
        subscriptionId:sub, eventId, route, metadata:{urgent},
        envelope:{eventType:'wake/digest', agentIdentity:seat, subscriptionId:sub, payload:{totalEvents:1, urgent,
            breakdown:{sent_to_me:{count:1, highestPriority:urgent ? 'high' : 'normal', latest:{priority:urgent ? 'high' : 'normal', sentAt:new Date().toISOString(), subject:eventId}}}}}
    })).record;
    const first = await accept('agy-unredeemed', false), second = await accept('agy-unechoed', false);

    expect((await dispatchFleetPrimarySessionWake(first, options)).status).toBe('unknown');
    expect(sent).toHaveLength(1);
    finished.add(sent[0].message);
    expect(await dispatchFleetPrimarySessionWake(first, options)).toMatchObject({status:'delivered', acknowledged:false});
    await state.transition(first.recordKey, 'pending', 'delivered');

    expect((await dispatchFleetPrimarySessionWake(second, options)).status).toBe('unknown');
    expect(sent).toHaveLength(2);
    const secondNonce = sent[1].message.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
    const redemption  = await consumeNativeWakePrompt({...options, agentId:config.agentId, family, threadId, nonce:secondNonce});
    expect(redemption.admitted).toBe(true);
    finished.add(sent[1].message);
    expect(await dispatchFleetPrimarySessionWake(second, options)).toMatchObject({status:'delivered', acknowledged:false});
});

test('admitted prior-generation or killed-thread Antigravity wakes settle as acknowledged: false when unechoed, preserve consumed when echoed, and keep unredeemed restarts withdrawable (#1901)', async () => {
    const seat        = '@fixture', family = 'antigravity', sub = 'WAKE_SUB:agy-gen-restart';
    const home        = path.join(tempDir, 'home'), projectRoot = tempDir, appBundle = path.join(tempDir, 'gen', 'Antigravity.app');
    const thread1     = randomUUID(), thread2 = randomUUID(), thread3 = randomUUID(), thread4 = randomUUID();
    let   livePid     = 501, liveStart = 'gen1', currentRoot = thread1, killedThreads = new Set();
    const sent        = [], echoed = new Set();
    const makeSidecar = () => ({appPid: livePid, appStart: liveStart, appBundle, instanceHome: home, environment: {ANTIGRAVITY_AGENTAPI_EXE: '/bin/language_server'}});
    const transport   = {
        latestAntigravityWakeTarget   : async () => ({root: true, threadId: currentRoot, startSequence: 1, status: 'CASCADE_RUN_STATUS_IDLE'}),
        readAntigravityWakeTarget     : async ({threadId}) => killedThreads.has(threadId) ? null : {threadId, projectId: 'p', status: 'CASCADE_RUN_STATUS_IDLE'},
        readAntigravityWakeThreadState: async ({threadId}) => ({status: 'CASCADE_RUN_STATUS_RUNNING', terminated: killedThreads.has(threadId)}),
        verifyAntigravityWakeAdmission: async () => ({verified: true}),
        captureAntigravityWakeCursor  : () => ({dev: 1, ino: 1, offset: 0, tailHash: 'a'.repeat(64)}),
        sendAntigravitySessionWake    : async req => { sent.push(req); return {outcome: 'unknown', reason: 'agentapi-dispatch-exited-zero'} },
        readAntigravityWakeReceipt    : ({text, ownerTerminated}) => echoed.has(text)
            ? {outcome: 'observed', reason: 'private-model-ack'}
            : (ownerTerminated ? {outcome: 'turn-unacknowledged'} : {outcome: 'unknown'})
    };
    const config = {agentId: 'fixture', family, instanceHome: home, appBundle, projectId: 'p', projectRoot};
    const route  = {agentIdentity: seat, admits: 'wake/digest', harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));
    const options = () => ({
        state, stateDir, manifestPath, sidecar: makeSidecar(), antigravityTransport: transport, appDataDir: path.join(tempDir, 'agy'),
        inspectResident: async () => ({generation: `${livePid}:${liveStart}`, pid: livePid, startedAt: liveStart, workspaceRoot: projectRoot})
    });
    const accept = async eventId => (await state.accept({
        subscriptionId: sub, eventId, route, metadata: {urgent: false},
        envelope      : {eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub, payload: {totalEvents: 1, urgent: false,
            breakdown: {sent_to_me: {count: 1, highestPriority: 'normal', latest: {priority: 'normal', sentAt: new Date().toISOString(), subject: eventId}}}}}
    })).record;
    const nonceOf = req => req.message.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];

    // 1. Unredeemed wake across App generation restart withdraws and re-sends to new generation root (never swallowed as unacknowledged).
    const w1 = await accept('unredeemed-restart');
    expect((await dispatchFleetPrimarySessionWake(w1, options())).status).toBe('unknown');
    expect(sent).toHaveLength(1);
    expect(sent[0].threadId).toBe(thread1);

    livePid = 502; liveStart = 'gen2'; currentRoot = thread2;
    expect((await dispatchFleetPrimarySessionWake(w1, options())).status).toBe('unknown');
    expect(sent).toHaveLength(2);
    expect(sent[1].threadId).toBe(thread2);

    // 2. Admitted wake that DID echo before App restart still settles as consumed (no acknowledged: false).
    const redeem2 = await consumeNativeWakePrompt({...options(), agentId: config.agentId, family, threadId: thread2, nonce: nonceOf(sent[1])});
    expect(redeem2.admitted).toBe(true);
    echoed.add(sent[1].message);
    livePid = 503; liveStart = 'gen3'; currentRoot = thread3;
    const settled2 = await dispatchFleetPrimarySessionWake(w1, options());
    expect(settled2).toMatchObject({status: 'delivered'});
    expect(settled2.acknowledged).toBeUndefined();
    await state.transition(w1.recordKey, 'pending', 'delivered');

    // 3. Admitted wake on gen3 whose launch dies without echo (even with missing .cursor.json) settles as acknowledged: false on gen4.
    const w3 = await accept('admitted-unechoed-restart');
    expect((await dispatchFleetPrimarySessionWake(w3, options())).status).toBe('unknown');
    expect(sent).toHaveLength(3);
    expect(sent[2].threadId).toBe(thread3);
    const redeem3 = await consumeNativeWakePrompt({...options(), agentId: config.agentId, family, threadId: thread3, nonce: nonceOf(sent[2])});
    expect(redeem3.admitted).toBe(true);
    await fs.rm(path.join(stateDir, 'primary-sessions', 'fixture.json.cursor.json'));
    livePid = 504; liveStart = 'gen4'; currentRoot = thread4;
    expect(await dispatchFleetPrimarySessionWake(w3, options())).toMatchObject({status: 'delivered', acknowledged: false});
    await state.transition(w3.recordKey, 'pending', 'delivered');

    // 4. Same-generation killed === 1 thread settles its admitted unechoed wake as acknowledged: false.
    const w4 = await accept('admitted-killed-thread');
    expect((await dispatchFleetPrimarySessionWake(w4, options())).status).toBe('unknown');
    expect(sent).toHaveLength(4);
    expect(sent[3].threadId).toBe(thread4);
    const redeem4 = await consumeNativeWakePrompt({...options(), agentId: config.agentId, family, threadId: thread4, nonce: nonceOf(sent[3])});
    expect(redeem4.admitted).toBe(true);
    killedThreads.add(thread4);
    expect(await dispatchFleetPrimarySessionWake(w4, options())).toMatchObject({status: 'delivered', acknowledged: false});
});

test('busy Antigravity roots persist holdStartedAt across consecutive holds, suppress stalled classification while transcript.jsonl grows, emit stalled-active-turn on zero growth, and clear on IDLE delivery (#1854)', async () => {
    expect(NATIVE_DIAGNOSTIC_REASONS).toContain(STALLED_ACTIVE_TURN_REASON);

    const seat       = '@fixture', family = 'antigravity', sub = 'WAKE_SUB:agy-stalled-hold';
    const home       = path.join(tempDir, 'home'), projectRoot = tempDir, appBundle = path.join(tempDir, 'gen', 'Antigravity.app');
    const appDataDir = path.join(tempDir, 'agy'), threadId = randomUUID(), generation = '601:birth';
    const logsDir    = path.join(appDataDir, 'brain', threadId, '.system_generated', 'logs');
    const transcript = path.join(logsDir, 'transcript.jsonl');
    await fs.mkdir(logsDir, {recursive: true});
    await fs.writeFile(transcript, '{"step":1}\n');

    let   rootStatus = 'CASCADE_RUN_STATUS_RUNNING', clockMs = Date.parse('2026-11-25T10:00:00.000Z');
    const sent       = [], echoed = new Set();
    const sidecar    = {appPid: 601, appStart: 'birth', appBundle, instanceHome: home, environment: {ANTIGRAVITY_AGENTAPI_EXE: '/bin/language_server'}};
    const transport  = {
        latestAntigravityWakeTarget      : async () => ({root: true, threadId, startSequence: 1, status: rootStatus, workspaceRoot: projectRoot}),
        readAntigravityWakeThreadState   : async () => ({status: rootStatus, terminated: false}),
        verifyAntigravityWakeAdmission   : async () => ({verified: true}),
        readAntigravityTranscriptProgress: ({appDataDir: rootDir, threadId: id}) => readAntigravityTranscriptProgress({appDataDir: rootDir, threadId: id}),
        captureAntigravityWakeCursor     : () => ({dev: 1, ino: 1, offset: 0, tailHash: 'a'.repeat(64)}),
        sendAntigravitySessionWake       : async req => { sent.push(req); return {outcome: 'unknown', reason: 'agentapi-dispatch-exited-zero'} },
        readAntigravityWakeReceipt       : ({text}) => echoed.has(text) ? {outcome: 'observed', reason: 'private-model-ack'} : {outcome: 'unknown'}
    };
    const config = {agentId: 'fixture', family, instanceHome: home, appBundle, projectId: 'p', projectRoot};
    const route  = {agentIdentity: seat, admits: 'wake/digest', harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));

    const accept = async (eventId, urgent) => (await state.accept({
        subscriptionId: sub, eventId, route, metadata: {urgent},
        envelope      : {eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub, payload: {totalEvents: 1, urgent,
            breakdown: {sent_to_me: {count: 1, highestPriority: urgent ? 'high' : 'normal', latest: {priority: urgent ? 'high' : 'normal', sentAt: new Date(clockMs).toISOString(), subject: eventId}}}}}
    })).record;

    const normalRecord = await accept('normal-held', false);
    const normalPath   = primaryWakeSpoolPath(stateDir, seat);
    const holdPath     = path.join(stateDir, 'primary-sessions', 'fixture.json.hold.json');
    const runDrain     = () => drainFleetPrimaryWakeRecord({
        state, stateDir, manifestPath, subscriptionId: sub, route, sidecar,
        now                   : () => clockMs,
        stalledHoldThresholdMs: STALLED_ACTIVE_TURN_MS,
        dispatch              : (rec, opts) => dispatchFleetPrimarySessionWake(rec, {
            ...opts,
            appDataDir,
            antigravityTransport: transport,
            inspectResident     : async () => ({generation, pid: 601, startedAt: 'birth', workspaceRoot: projectRoot})
        })
    });

    // 1. Initial hold at t0 records holdStartedAt on .status and projects through stagePrimaryWake.
    expect(await stagePrimaryWake(normalRecord, {state, stateDir})).toEqual({status: 'pending', reason: 'awaiting the native recipient'});
    await runDrain();
    const t0Iso   = '2026-11-25T10:00:00.000Z';
    const status0 = JSON.parse(await fs.readFile(normalPath + '.status', 'utf8'));
    expect(status0).toMatchObject({
        recordKey             : normalRecord.recordKey,
        subscriptionId        : sub,
        reason                : 'native-recipient:awaiting-readiness',
        holdStartedAt         : t0Iso,
        lastTranscriptGrowthAt: t0Iso
    });
    expect(await stagePrimaryWake(normalRecord, {state, stateDir})).toEqual({
        status                : 'pending',
        reason                : 'native-recipient:awaiting-readiness',
        holdStartedAt         : t0Iso,
        lastTranscriptGrowthAt: t0Iso
    });

    // 2. Poll at t0 + 10m (zero growth, below 15m threshold): holdStartedAt stays t0, not stalled yet.
    clockMs += 10 * 60 * 1000;
    await runDrain();
    expect(JSON.parse(await fs.readFile(normalPath + '.status', 'utf8'))).toMatchObject({
        reason                : 'native-recipient:awaiting-readiness',
        holdStartedAt         : t0Iso,
        lastTranscriptGrowthAt: t0Iso
    });

    // 3. Active long-running turn: transcript grows at t0 + 12m and t0 + 22m (elapsed 22m > 15m, but actively growing -> NOT stalled).
    clockMs = Date.parse('2026-11-25T10:12:00.000Z');
    await fs.appendFile(transcript, '{"step":2,"tool":"run_command"}\n');
    await runDrain();
    clockMs = Date.parse('2026-11-25T10:22:00.000Z');
    await fs.appendFile(transcript, '{"step":3,"tool":"read_file"}\n');
    await runDrain();
    const activeStatus = JSON.parse(await fs.readFile(normalPath + '.status', 'utf8'));
    expect(activeStatus).toMatchObject({
        reason                : 'native-recipient:awaiting-readiness',
        holdStartedAt         : t0Iso,
        lastTranscriptGrowthAt: '2026-11-25T10:22:00.000Z'
    });

    // 4. Transcript stops growing for >= 15m (t0 + 38m, 16m since last growth at 10:22Z) -> emits STALLED_ACTIVE_TURN_REASON while preserving t0 holdStartedAt.
    clockMs = Date.parse('2026-11-25T10:38:00.000Z');
    await runDrain();
    expect(await stagePrimaryWake(normalRecord, {state, stateDir})).toEqual({
        status                : 'pending',
        reason                : STALLED_ACTIVE_TURN_REASON,
        holdStartedAt         : t0Iso,
        lastTranscriptGrowthAt: '2026-11-25T10:22:00.000Z'
    });

    // 5. Urgent wake arriving during the same stalled hold keeps ACTIVE_TURN_ADAPTER_DEPENDENCY alongside STALLED_ACTIVE_TURN_REASON and original holdStartedAt.
    const urgentRecord = await accept('urgent-during-stall', true);
    const urgentPath   = urgentPrimaryWakeSpoolPath(stateDir, seat);
    await stagePrimaryWake(urgentRecord, {state, stateDir});
    await runDrain();
    expect(await stagePrimaryWake(urgentRecord, {state, stateDir})).toEqual({
        status                : 'pending',
        reason                : STALLED_ACTIVE_TURN_REASON,
        dependency            : '#1741',
        holdStartedAt         : t0Iso,
        lastTranscriptGrowthAt: '2026-11-25T10:22:00.000Z'
    });

    // 6. Recovery to IDLE clears .hold.json on dispatch and removes .status upon delivery, starting fresh on any later hold.
    rootStatus = 'CASCADE_RUN_STATUS_IDLE';
    clockMs    = Date.parse('2026-11-25T10:40:00.000Z');
    await runDrain();
    await expect(fs.stat(holdPath)).rejects.toThrow();
    expect(sent).toHaveLength(1);
    const urgentNonce = sent[0].message.match(/^\[NEO_WAKE_V1:([^\]]+)\]/)[1];
    expect((await consumeNativeWakePrompt({
        state, stateDir, manifestPath, appDataDir, antigravityTransport: transport,
        inspectResident: async () => ({generation, pid: 601, startedAt: 'birth', workspaceRoot: projectRoot}),
        agentId        : config.agentId, family, threadId, nonce: urgentNonce
    })).admitted).toBe(true);
    echoed.add(sent[0].message);
    await runDrain();
    await expect(fs.stat(urgentPath + '.status')).rejects.toThrow();
    expect((await stagePrimaryWake(urgentRecord, {state, stateDir})).status).toBe('delivered');
});

test('busy-to-idle with pending admission clears holdStartedAt, failed .hold.json cleanup never blocks admission, and unreadable transcript samples preserve prior growth control without redundant fsync (#1854)', async () => {
    const seat       = '@fixture', family = 'antigravity', sub = 'WAKE_SUB:agy-hold-edges';
    const home       = path.join(tempDir, 'home-edges'), projectRoot = tempDir, appBundle = path.join(tempDir, 'gen', 'Antigravity.app');
    const appDataDir = path.join(tempDir, 'agy-edges'), threadId = randomUUID(), generation = '602:birth';
    const logsDir    = path.join(appDataDir, 'brain', threadId, '.system_generated', 'logs');
    const transcript = path.join(logsDir, 'transcript.jsonl');
    await fs.mkdir(logsDir, {recursive: true});
    await fs.writeFile(transcript, 'x'.repeat(1000));

    let   rootStatus         = 'CASCADE_RUN_STATUS_IDLE';
    let   admissionVerified  = false;
    let   residentLive       = false;
    let   transcriptReadable = true;
    let   clockMs            = Date.parse('2026-11-26T08:00:00.000Z');
    const sent               = [];
    const sidecar            = {appPid: 602, appStart: 'birth', appBundle, instanceHome: home, environment: {ANTIGRAVITY_AGENTAPI_EXE: '/bin/language_server'}};
    const transport          = {
        latestAntigravityWakeTarget      : async () => ({root: true, threadId, startSequence: 1, status: rootStatus, workspaceRoot: projectRoot}),
        readAntigravityWakeThreadState   : async () => ({status: rootStatus, terminated: false}),
        verifyAntigravityWakeAdmission   : async () => ({verified: admissionVerified}),
        readAntigravityTranscriptProgress: ({appDataDir: rootDir, threadId: id}) =>
            transcriptReadable ? readAntigravityTranscriptProgress({appDataDir: rootDir, threadId: id}) : null,
        captureAntigravityWakeCursor: () => ({dev: 1, ino: 1, offset: 0, tailHash: 'a'.repeat(64)}),
        sendAntigravitySessionWake  : async req => { sent.push(req); return {outcome: 'unknown', reason: 'agentapi-dispatch-exited-zero'} },
        readAntigravityWakeReceipt  : () => ({outcome: 'unknown'})
    };
    const config = {agentId: 'fixture', family, instanceHome: home, appBundle, projectId: 'p', projectRoot};
    const route  = {agentIdentity: seat, admits: 'wake/digest', harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};
    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));

    const accept = async (eventId, urgent) => (await state.accept({
        subscriptionId: sub, eventId, route, metadata: {urgent},
        envelope      : {eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub, payload: {totalEvents: 1, urgent,
            breakdown: {sent_to_me: {count: 1, highestPriority: urgent ? 'high' : 'normal', latest: {priority: urgent ? 'high' : 'normal', sentAt: new Date(clockMs).toISOString(), subject: eventId}}}}}
    })).record;

    const normalRecord = await accept('edge-normal', false);
    const normalPath   = primaryWakeSpoolPath(stateDir, seat);
    const holdPath     = path.join(stateDir, 'primary-sessions', 'fixture.json.hold.json');
    const runDrain     = () => drainFleetPrimaryWakeRecord({
        state, stateDir, manifestPath, subscriptionId: sub, route, sidecar,
        now                   : () => clockMs,
        stalledHoldThresholdMs: STALLED_ACTIVE_TURN_MS,
        dispatch              : (rec, opts) => dispatchFleetPrimarySessionWake(rec, {
            ...opts,
            appDataDir,
            antigravityTransport: transport,
            inspectResident     : async () => residentLive
                ? {generation, pid: 602, startedAt: 'birth', workspaceRoot: projectRoot}
                : null
        })
    });

    // 1. Generic pending (unproven resident) never fabricates holdStartedAt on .status.
    await stagePrimaryWake(normalRecord, {state, stateDir});
    await runDrain();
    const genericStatus = JSON.parse(await fs.readFile(normalPath + '.status', 'utf8'));
    expect(genericStatus.holdStartedAt).toBeUndefined();
    expect(genericStatus.lastTranscriptGrowthAt).toBeUndefined();

    // 2. Busy root at 08:05Z records holdStartedAt + 1000-byte transcript sample; unchanged sweep at 08:06Z does not rewrite .hold.json.
    residentLive = true;
    rootStatus   = 'CASCADE_RUN_STATUS_RUNNING';
    clockMs      = Date.parse('2026-11-26T08:05:00.000Z');
    await runDrain();
    const tBusy0    = '2026-11-26T08:05:00.000Z';
    const holdStat0 = await fs.stat(holdPath);
    await new Promise(resolve => setTimeout(resolve, 25));
    clockMs = Date.parse('2026-11-26T08:06:00.000Z');
    await runDrain();
    const holdStat1 = await fs.stat(holdPath);
    expect(holdStat1.mtimeMs).toBe(holdStat0.mtimeMs);

    // 3. Unreadable sample at +14m (08:19Z) followed by identical 1000-byte sample at +16m (08:21Z) preserves tBusy0 and classifies as stalled.
    transcriptReadable = false;
    clockMs            = Date.parse('2026-11-26T08:19:00.000Z');
    await runDrain();
    const holdDuringUnread = JSON.parse(await fs.readFile(holdPath, 'utf8'));
    expect(holdDuringUnread.transcriptSize).toBe(1000);
    expect(holdDuringUnread.lastTranscriptGrowthAt).toBe(tBusy0);

    transcriptReadable = true;
    clockMs            = Date.parse('2026-11-26T08:21:00.000Z');
    await runDrain();
    expect(await stagePrimaryWake(normalRecord, {state, stateDir})).toEqual({
        status                : 'pending',
        reason                : STALLED_ACTIVE_TURN_REASON,
        holdStartedAt         : tBusy0,
        lastTranscriptGrowthAt: tBusy0
    });

    // 4. Busy-to-IDLE while admission is still pending (verified: false) clears .hold.json AND drops holdStartedAt/lastTranscriptGrowthAt from .status.
    rootStatus        = 'CASCADE_RUN_STATUS_IDLE';
    admissionVerified = false;
    clockMs           = Date.parse('2026-11-26T09:05:00.000Z');
    await runDrain();
    await expect(fs.stat(holdPath)).rejects.toThrow();
    const idlePendingStatus = JSON.parse(await fs.readFile(normalPath + '.status', 'utf8'));
    expect(idlePendingStatus.holdStartedAt).toBeUndefined();
    expect(idlePendingStatus.lastTranscriptGrowthAt).toBeUndefined();
    expect(await stagePrimaryWake(normalRecord, {state, stateDir})).toEqual({
        status: 'pending',
        reason: 'native-recipient:awaiting-readiness'
    });

    // 5. Failed .hold.json cleanup (non-empty directory causing fs.rm({force: true}) EISDIR rejection) never blocks idle wake admission.
    await fs.mkdir(holdPath, {recursive: true});
    await fs.writeFile(path.join(holdPath, 'unremovable'), '1');
    admissionVerified = true;
    clockMs           = Date.parse('2026-11-26T09:06:00.000Z');
    await runDrain();
    expect(sent).toHaveLength(1);
    await fs.rm(holdPath, {recursive: true, force: true});

    // Urgent idle branch control under the same cleanup failure.
    const urgentRecord = await accept('edge-urgent', true);
    await stagePrimaryWake(urgentRecord, {state, stateDir});
    await fs.mkdir(holdPath, {recursive: true});
    await fs.writeFile(path.join(holdPath, 'unremovable'), '1');
    await runDrain();
    expect(sent).toHaveLength(2);
    await fs.rm(holdPath, {recursive: true, force: true});
});

test('Codex hook admission denials write closed native-recipient:codex-hook-* diagnostics onto pending .status and clear on verified delivery (#2108)', async () => {
    for (const reason of CODEX_HOOK_DIAGNOSTIC_REASONS) {
        expect(NATIVE_DIAGNOSTIC_REASONS).toContain(reason)
    }

    const seat     = '@codex-hook-seat', family = 'codex-desktop', sub = 'WAKE_SUB:codex-hook-diag';
    const home     = path.join(tempDir, 'home'), workspace = tempDir, appBundle = path.join(tempDir, 'gen', 'Codex.app');
    const threadId = randomUUID(), generation = '701:birth';
    const launcher = '/Users/u/Library/Application Support/Neo Harness/brain/hooks/codex-hook-launcher';
    const config   = {agentId: 'codex-hook-seat', family, instanceHome: home, appBundle, projectRoot: workspace, hookNodePath: '/bin/node', hookModulePath: '/opt/hook.mjs', hookLauncherPath: launcher};
    const route    = {agentIdentity: seat, admits: 'wake/digest', harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};

    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}));

    let   activityState  = 'busy';
    let   admissionReply = {verified: false, reason: 'codex-hook-modified'};
    let   turnStarted    = false;
    const sent           = [];
    const seenAdmissions = [];

    const codexTransport = {
        listCodexWakeTargets    : async () => [{threadId, root: true, startedAt: 1000, workspaceRoot: workspace, receiptOffset: {offset: 10, device: 1, inode: 1, boundaryHash: 'a'.repeat(64)}}],
        readCodexWakeTarget     : async () => ({threadId, root: true, startedAt: 1000, workspaceRoot: workspace, receiptOffset: {offset: 10, device: 1, inode: 1, boundaryHash: 'a'.repeat(64)}}),
        readCodexWakeActivity   : async () => ({state: activityState}),
        verifyCodexWakeAdmission: async req => { seenAdmissions.push(req); return admissionReply },
        sendCodexSessionWake    : async req => { sent.push(req); return {state: 'enqueued', threadId, queueId: randomUUID(), receiptOffset: {offset: 10}} },
        readCodexWakeReceipt    : async () => turnStarted ? {state: 'turn-started', threadId, turnId: 't-1'} : {state: 'unknown'}
    };

    const accept = async (eventId, urgent) => (await state.accept({
        subscriptionId: sub, eventId, route, metadata: {urgent},
        envelope      : {eventType: 'wake/digest', agentIdentity: seat, subscriptionId: sub, payload: {totalEvents: 1, urgent,
            breakdown: {sent_to_me: {count: 1, highestPriority: urgent ? 'high' : 'normal', latest: {priority: urgent ? 'high' : 'normal', sentAt: '2026-12-05T14:00:00.000Z', subject: eventId}}}}}
    })).record;

    const record     = await accept('codex-modified', false);
    const normalPath = primaryWakeSpoolPath(stateDir, seat);
    const runDrain   = () => drainFleetPrimaryWakeRecord({
        state, stateDir, manifestPath, subscriptionId: sub, route,
        dispatch: (rec, opts) => dispatchFleetPrimarySessionWake(rec, {
            ...opts,
            codexTransport,
            inspectResident: async () => ({generation, pid: 701, startedAt: 'birth', workspaceRoot: workspace})
        })
    });

    await stagePrimaryWake(record, {state, stateDir});

    // 1. Busy Codex seat stays on ordinary awaiting-readiness (never misclassified as a hook block).
    await runDrain();
    expect(JSON.parse(await fs.readFile(normalPath + '.status', 'utf8')).reason).toBe('native-recipient:awaiting-readiness');
    expect(await stagePrimaryWake(record, {state, stateDir})).toEqual({status: 'pending', reason: 'native-recipient:awaiting-readiness'});

    // 2. Idle Codex seat surfaces each closed codex-hook-* denial accurately and refuses raw vendor strings.
    activityState = 'idle';
    for (const reason of ['codex-hook-modified', 'codex-hook-untrusted', 'codex-hook-awaiting-presence', 'codex-hook-disabled', 'codex-hook-missing', 'codex-hook-inventory-unavailable']) {
        admissionReply = {verified: false, reason};
        await runDrain();
        expect(JSON.parse(await fs.readFile(normalPath + '.status', 'utf8')).reason).toBe(`native-recipient:${reason}`);
        expect(await stagePrimaryWake(record, {state, stateDir})).toEqual({status: 'pending', reason: `native-recipient:${reason}`})
    }

    // Hostile/unrecognized reason is dropped fail-closed to awaiting-readiness.
    admissionReply = {verified: false, reason: 'raw /Users/secret/vendor error'};
    await runDrain();
    expect(JSON.parse(await fs.readFile(normalPath + '.status', 'utf8')).reason).toBe('native-recipient:awaiting-readiness');

    // 3. Once admission passes and delivery settles, .status is cleared and .result is written.
    admissionReply = {verified: true, hookHash: 'sha256:ok'};
    await runDrain();
    expect(sent).toHaveLength(1);
    expect(seenAdmissions.length).toBeGreaterThan(0);
    expect(seenAdmissions.every(req => req.launcherPath === launcher)).toBe(true);
    const nonce = /^\[NEO_WAKE_V1:([0-9a-f-]{36})\]/.exec(sent[0].text)[1];
    expect((await consumeNativeWakePrompt({
        manifestPath,
        stateDir,
        agentId        : config.agentId,
        family,
        threadId,
        nonce,
        codexTransport,
        inspectResident: async () => ({generation, pid: 701, startedAt: 'birth', workspaceRoot: workspace})
    })).admitted).toBe(true);
    turnStarted = true;
    await runDrain();
    await expect(fs.stat(normalPath + '.status')).rejects.toThrow();
    expect((await stagePrimaryWake(record, {state, stateDir})).status).toBe('delivered')
});

test('drainFleetPrimaryWakeRecord drains ordinary wakes past archived urgent pointers and fails closed on missing unarchived urgent keys (#2117)', async () => {
    const seat     = '@fixture', family = 'codex-desktop', sub = 'WAKE_SUB:drain-archived-urgent';
    const home     = path.join(tempDir, 'home'), workspace = tempDir, appBundle = path.join(tempDir, 'gen', 'Codex.app');
    const threadId = randomUUID(), generation = '801:birth';
    const config   = {agentId: 'fixture', family, instanceHome: home, appBundle, projectRoot: workspace};
    const route    = {agentIdentity: seat, admits: 'wake/digest', harnessTargetMetadata: {adapter: 'primary-session'}, adapterConfig: {primarySession: config}};

    await enrollNativeWake({manifestPath, stateDir, agentId: config.agentId, family});
    await fs.writeFile(manifestPath, JSON.stringify({schemaVersion: 1, routes: {[sub]: route}}), {mode: 0o600});

    const sent           = [];
    const codexTransport = {
        listCodexWakeTargets    : async () => [{threadId, root: true, startedAt: 1000, workspaceRoot: workspace, receiptOffset: 0}],
        readCodexWakeActivity   : async () => ({state: 'idle'}),
        verifyCodexWakeAdmission: async () => ({verified: true}),
        sendCodexSessionWake    : async req => { sent.push(req); return {state: 'enqueued'} },
        readCodexWakeReceipt    : async () => ({state: 'unknown'})
    };

    const now     = Date.now(),
          day     = 24 * 60 * 60 * 1000,
          expired = new Date(now - RECORD_RETENTION_MS - day).toISOString(),
          recent  = new Date(now - day).toISOString();

    const accept = (eventId, urgent, acceptedAt) => state.accept({
        subscriptionId: sub,
        eventId,
        sourceEventIds: [`MESSAGE:${eventId}`],
        acceptedAt,
        route,
        metadata      : {urgent},
        envelope      : {
            eventType     : 'wake/digest',
            agentIdentity : seat,
            subscriptionId: sub,
            payload       : {
                totalEvents   : 1,
                urgent,
                sourceEventIds: [`MESSAGE:${eventId}`],
                breakdown     : {sent_to_me: {count: 1, highestPriority: urgent ? 'high' : 'normal', latest: {priority: urgent ? 'high' : 'normal', sentAt: acceptedAt, subject: eventId}}}
            }
        }
    }).then(result => result.record);

    const normalPath  = primaryWakeSpoolPath(stateDir, seat);
    const urgentPath  = urgentPrimaryWakeSpoolPath(stateDir, seat);
    const sessionPath = path.join(stateDir, 'primary-sessions', 'fixture.json');
    const runDrain    = () => drainFleetPrimaryWakeRecord({
        state, stateDir, manifestPath, subscriptionId: sub, route,
        dispatch: (rec, opts) => dispatchFleetPrimarySessionWake(rec, {
            ...opts,
            codexTransport,
            inspectResident: async () => ({generation, pid: 801, startedAt: 'birth', workspaceRoot: workspace})
        })
    });

    // 1. Archived delivered urgent pointer + archived delivered urgentInflight slot allows pending ordinary wake to drain cleanly.
    const deliveredUrgent = await accept('arch-urgent-delivered', true, expired);
    const ordinaryOne     = await accept('ord-after-delivered', false, recent);
    await fs.mkdir(path.dirname(urgentPath), {recursive: true, mode: 0o700});
    await fs.writeFile(urgentPath, JSON.stringify({recordKey: deliveredUrgent.recordKey, urgent: true}), {mode: 0o600});
    await fs.writeFile(urgentPath + '.fairness', JSON.stringify({
        anchorRecordKey        : deliveredUrgent.recordKey,
        preferFreshTail        : false,
        fallbackPreferFreshTail: false
    }), {mode: 0o600});
    await fs.writeFile(normalPath, JSON.stringify({recordKey: ordinaryOne.recordKey}), {mode: 0o600});
    await fs.writeFile(sessionPath, JSON.stringify({
        version       : 1,
        binding       : {seat, family, generation, threadId},
        inflight      : null,
        urgentInflight: {status: 'delivered', recordKey: deliveredUrgent.recordKey, nonce: randomUUID()}
    }), {mode: 0o600});
    await state.transition(deliveredUrgent.recordKey, 'pending', 'delivered');
    expect(await state.pruneRecords({now})).toBe(1);

    await runDrain();
    expect(sent).toHaveLength(1);
    await state.transition(ordinaryOne.recordKey, 'pending', 'delivered');

    // 2. Archived skipped urgent pointer (no urgentInflight) also allows pending ordinary wake to drain cleanly.
    const skippedUrgent = await accept('arch-urgent-skipped', true, expired);
    const ordinaryTwo   = await accept('ord-after-skipped', false, recent);
    await fs.writeFile(urgentPath, JSON.stringify({recordKey: skippedUrgent.recordKey, urgent: true}), {mode: 0o600});
    await fs.writeFile(normalPath, JSON.stringify({recordKey: ordinaryTwo.recordKey}), {mode: 0o600});
    await fs.writeFile(sessionPath, JSON.stringify({
        version       : 1,
        binding       : {seat, family, generation, threadId},
        inflight      : null,
        urgentInflight: null
    }), {mode: 0o600});
    await state.transition(skippedUrgent.recordKey, 'pending', 'skipped');
    expect(await state.pruneRecords({now})).toBe(1);

    await runDrain();
    expect(sent).toHaveLength(2);
    await state.transition(ordinaryTwo.recordKey, 'pending', 'delivered');

    // 3. Unarchived missing .urgent.request.json key fails closed and does NOT drain the pending ordinary wake.
    const ordinaryThree = await accept('ord-blocked-missing', false, recent);
    await fs.writeFile(urgentPath, JSON.stringify({recordKey: 'e'.repeat(64), urgent: true}), {mode: 0o600});
    await fs.writeFile(normalPath, JSON.stringify({recordKey: ordinaryThree.recordKey}), {mode: 0o600});
    await fs.writeFile(sessionPath, JSON.stringify({
        version       : 1,
        binding       : {seat, family, generation, threadId},
        inflight      : null,
        urgentInflight: null
    }), {mode: 0o600});

    await expect(runDrain()).rejects.toMatchObject({code: 'ENOENT'});
    expect(sent).toHaveLength(2);
});

test('aborted pre-transport not-sent clears the slot for retry while possible-send keeps no-duplicate safety, and selection lock honors shutdown signal (#2467)', async () => {
    const seat         = '@neo-agy-repair',
          agentId      = 'neo-agy-repair',
          family       = 'antigravity',
          sub          = 'WAKE_SUB:agy-repair',
          workspace    = path.join(tempDir, 'ws'),
          instanceHome = path.join(tempDir, 'home'),
          appBundle    = '/Applications/Antigravity.app',
          generation   = '901:birth',
          threadId     = randomUUID(),
          statePath    = path.join(stateDir, 'primary-sessions', 'neo-agy-repair.json');

    await fs.mkdir(workspace, {recursive: true});
    await fs.mkdir(instanceHome, {recursive: true});
    await enrollNativeWake({agentId, family, manifestPath, stateDir});

    const route = {
        agentIdentity        : seat,
        harnessTargetMetadata: {adapter: 'primary-session', addressType: 'userDataDir', instanceAddress: instanceHome},
        adapterConfig        : {primarySession: {agentId, family, instanceHome, appBundle, projectId: 'proj', projectRoot: workspace}}
    };
    const makeRecord = async id => (await state.accept({
        subscriptionId: sub,
        eventId       : id,
        sourceEventIds: [`MESSAGE:${id}`],
        acceptedAt    : '2026-12-21T03:00:00.000Z',
        route,
        envelope      : {
            schemaVersion : '1.0',
            eventType     : 'wake/digest',
            eventId       : id,
            subscriptionId: sub,
            agentIdentity : seat,
            payload       : {totalEvents: 1, sourceEventIds: [`MESSAGE:${id}`], breakdown: {}}
        }
    })).record;

    // 1. Proven not-sent: final currentRoute aborts signal and returns false -> 0 transport calls, slot cleared, next dispatch sends once.
    const rec1          = await makeRecord('not-sent-retry');
    let   sendCalls     = 0;
    const baseTransport = {
        reconcileAntigravityStarts    : async () => {},
        latestAntigravityWakeTarget   : async () => ({root: true, threadId, startSequence: 1, status: 'CASCADE_RUN_STATUS_IDLE', workspaceRoot: workspace}),
        verifyAntigravityWakeAdmission: async () => ({verified: true}),
        captureAntigravityWakeCursor  : () => ({path: 't', offset: 0}),
        sendAntigravitySessionWake    : async () => { sendCalls++; return {status: 'accepted'} },
        readAntigravityWakeThreadState: () => ({status: 'CASCADE_RUN_STATUS_IDLE', terminated: false}),
        readAntigravityWakeReceipt    : () => ({outcome: 'unknown'})
    };
    const inspectResident = async () => ({pid: 901, startedAt: 'birth', generation, workspaceRoot: workspace});
    const makeSidecar     = signal => ({
        appPid     : 901, appStart: 'birth', appBundle, instanceHome,
        environment: {ANTIGRAVITY_AGENTAPI_EXE: '/bin/echo'},
        signal
    });

    const abortedFirst = new AbortController();
    const res1         = await dispatchFleetPrimarySessionWake({...rec1, route}, {
        state, stateDir, manifestPath, appDataDir: tempDir,
        sidecar             : makeSidecar(abortedFirst.signal),
        antigravityTransport: baseTransport,
        inspectResident,
        currentRoute        : async () => { abortedFirst.abort(); return false }
    });
    expect(res1).toEqual({status: 'pending', reason: 'effect proven not sent'});
    expect(sendCalls).toBe(0);
    expect((await readPrimarySessionWake({statePath})).inflight).toBeNull();

    // Two follow-up passes with fresh signals on the same valid route/root/generation send exactly once.
    const fresh1 = new AbortController(),
          fresh2 = new AbortController();
    const res2 = await dispatchFleetPrimarySessionWake({...rec1, route}, {
        state, stateDir, manifestPath, appDataDir: tempDir,
        sidecar             : makeSidecar(fresh1.signal),
        antigravityTransport: baseTransport,
        inspectResident,
        currentRoute        : async () => true
    });
    expect(res2.status).toBe('unknown');
    expect(sendCalls).toBe(1);

    const res3 = await dispatchFleetPrimarySessionWake({...rec1, route}, {
        state, stateDir, manifestPath, appDataDir: tempDir,
        sidecar             : makeSidecar(fresh2.signal),
        antigravityTransport: baseTransport,
        inspectResident,
        currentRoute        : async () => true
    });
    expect(res3.status).toBe('unknown');
    expect(sendCalls).toBe(1);

    // 2. Possible-send control: transport throws + aborts after send may have occurred -> slot stays unknown, 0 duplicate sends.
    await state.transition(rec1.recordKey, 'pending', 'delivered');
    await fs.writeFile(statePath, JSON.stringify({
        ...(await readPrimarySessionWake({statePath})),
        inflight: null
    }), {mode: 0o600});
    const rec2      = await makeRecord('possible-send-control');
    let   possCalls = 0;
    const possAbort = new AbortController();
    const possTx    = {
        ...baseTransport,
        sendAntigravitySessionWake: async () => {
            possCalls++;
            possAbort.abort();
            throw new Error('transport reset after write')
        }
    };
    await expect(dispatchFleetPrimarySessionWake({...rec2, route}, {
        state, stateDir, manifestPath, appDataDir: tempDir,
        sidecar             : makeSidecar(possAbort.signal),
        antigravityTransport: possTx,
        inspectResident,
        currentRoute        : async () => true
    })).rejects.toMatchObject({code: 'ABORT_ERR'});
    expect(possCalls).toBe(1);
    expect((await readPrimarySessionWake({statePath})).inflight?.status).toBe('unknown');

    const possRetry = await dispatchFleetPrimarySessionWake({...rec2, route}, {
        state, stateDir, manifestPath, appDataDir: tempDir,
        sidecar             : makeSidecar(new AbortController().signal),
        antigravityTransport: baseTransport,
        inspectResident,
        currentRoute        : async () => true
    });
    expect(possRetry.status).toBe('unknown');
    expect(sendCalls).toBe(1);

    // 3. Selection lock honors shutdown signal within 65ms grace without invoking forceExit(143).
    await state.transition(rec2.recordKey, 'pending', 'delivered');
    await fs.writeFile(statePath, JSON.stringify({
        ...(await readPrimarySessionWake({statePath})),
        inflight: null
    }), {mode: 0o600});
    const rec3          = await makeRecord('selection-lock-shutdown');
    const selectionLock = `${statePath}.selection.json.lock`;
    await fs.writeFile(selectionLock, JSON.stringify({pid: process.pid, startedAt: Date.now()}), 'utf8');

    let   termHandler = null;
    const forceExits  = [];
    const rows        = [
        {pid: 1,   ppid: 0,   command: '/os',                                                                           startedAt: 'epoch'},
        {pid: 901, ppid: 1,   command: `${appBundle}/Contents/MacOS/Antigravity --user-data-dir=${path.join(instanceHome, 'antigravity-profile')}`, startedAt: 'birth'},
        {pid: 902, ppid: 901, command: 'sidecar',                                                                       startedAt: 'later'}
    ];
    try {
        await runAntigravitySidecarWithShutdown({
            shutdownGraceMs : 65,
            registerSignal  : (sig, fn) => { if (sig === 'SIGTERM') termHandler = fn },
            unregisterSignal: () => {},
            forceExit       : code => forceExits.push(code),
            run             : signal => runAntigravitySidecar({
                stateDir, manifestPath, sidecarPid: 902, signal, intervalMs: 500,
                readRows          : () => rows,
                validateCapability: () => true,
                dispatch          : ({signal: tickSignal}) => dispatchFleetPrimarySessionWake({...rec3, route}, {
                    state, stateDir, manifestPath, appDataDir: tempDir,
                    sidecar             : makeSidecar(tickSignal),
                    inspectResident,
                    antigravityTransport: {
                        ...baseTransport,
                        latestAntigravityWakeTarget: async () => {
                            setTimeout(() => termHandler?.(), 10);
                            return {root: true, threadId, startSequence: 2, status: 'CASCADE_RUN_STATUS_IDLE', workspaceRoot: workspace}
                        }
                    }
                })
            })
        });
        expect(forceExits).toEqual([]);
    } finally {
        await fs.rm(selectionLock, {force: true});
    }
});
