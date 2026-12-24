import {test, expect}                                      from '@playwright/test';
import Neo                                                 from 'neo.mjs/src/Neo.mjs';
import * as core                                           from 'neo.mjs/src/core/_export.mjs';
import {createFleetNativeQuotaObserver,publishNativeQuota} from '../../../../../../ai/services/fleet/fleetNativeQuotaObserver.mjs';

const identity = '@fixture',planeBase='https://brain.example',at='2026-12-24T10:00:00.000Z',
      newer    = '2026-12-24T10:10:00.000Z',limit={kind:'limit',observedAt:at,capacity:{
          observedAt:at,windows:[{kind:'seat-quota',percentUsed:100}]
      }},
      recover={kind:'recovered',observedAt:newer,afterLimit:false},
      agent={id:'fixture',githubUsername:'fixture',launchOwner:'fleet',harnessType:'codex-desktop',mcpTarget:null};

function fixture(family){
    let currentAgent = {...agent,harnessType:family},stamp={size:1},observation=limit,
        generation   = 'start-1',threadId='root-1',registered=true,rootValid=true,deliver=true,replaceDuringPublish=false;
    const manifestPath = '/workspace/manifest.json',stateDir='/workspace/state',subscriptionId='sub',
          instanceHome = '/workspace/seat',workspaceRoot='/workspace/repo',appBundle='/app/Native.app',
          config       = {family,agentId:agent.id,instanceHome,appBundle,projectId:'project',projectRoot:workspaceRoot},
          route        = {agentIdentity:identity,admits:'wake/digest',harnessTargetMetadata:{adapter:'primary-session'},adapterConfig:{primarySession:config}},
          delivered    = [],
          fleet        = {
              planeBase,getTenantService:async()=>({}),getManagedRoot:()=>'/workspace',
              getLifecycleService:()=>({getRegistry:()=>({getAgent:()=>currentAgent}),status:()=>({})}),
              verifyCodexWakeRoute:async()=>true
          },
          read=async({previousStamp})=>previousStamp?.size===stamp.size?{stamp,unchanged:true}:{stamp,observation},
          observer=createFleetNativeQuotaObserver({fleet,now:()=>Date.parse(newer),
              managedSeat:()=>({instanceHome,workspaceRoot}),
              inspectResident:async()=>({generation,pid:101,workspaceRoot,startedAt:'birth'}),
              inspectLaunch:()=>({live:{pid:101,instanceHome,startedAt:'2026-12-24T09:00:00Z'},record:{cwd:workspaceRoot,pidStartedAt:'birth'},generation:{appBundle}}),
              readManifest:async()=>({routes:registered?{[subscriptionId]:route}:{}}),
              readEnrollment:async()=>({stateDir}),
              codexTargets:async()=>[{root:rootValid,threadId,workspaceRoot}],
              agyTarget:async()=>({root:rootValid,threadId}),
              proveAgyProject:async()=>({receipt:{projectId:config.projectId,projectRoot:workspaceRoot},hostHome:'/workspace/seat'}),
              readCodex:read,readAgy:read,
              publish:async args=>{
                  if(replaceDuringPublish)threadId='root-replaced';
                  if(!deliver||!await args.current())return false;
                  delivered.push(args.observation);return true
              }
          });
    return {delivered,observe:()=>observer({manifestPath,stateDir,subscriptionId,route}),
        next:(value)=>{stamp={size:stamp.size+1};observation=value},
        unassigned:()=>{currentAgent={...currentAgent,launchOwner:'operator'}},
        invalidate:()=>{rootValid=false},commit:()=>{deliver=true},
        refuse:()=>{deliver=false},newRoot:()=>{threadId='root-2'},unenroll:()=>{registered=false},replaceDuringPublish:()=>{replaceDuringPublish=true}
    }
}
for(const family of ['codex-desktop','antigravity']){
    test(family+' publishes only enrolled current root observations, retries refusal and recovers on a subsequent root',async()=>{
        const f = fixture(family);
        f.refuse();
        expect(await f.observe()).toBe(false);
        f.commit();
        expect(await f.observe()).toBe(true);
        expect(await f.observe()).toBe(false);
        f.newRoot();f.next(recover);
        expect(await f.observe()).toBe(true);
        f.next({...recover,observedAt:'2026-12-24T10:11:00.000Z'});
        expect(await f.observe()).toBe(false);
        expect(f.delivered).toEqual([limit,recover]);
        f.unenroll();f.next({...limit,observedAt:'2026-12-24T10:12:00.000Z'});
        expect(await f.observe()).toBe(false);
        const invalid     = fixture(family);invalid.invalidate();expect(await invalid.observe()).toBe(false);
        const unmanaged   = fixture(family);unmanaged.unassigned();expect(await unmanaged.observe()).toBe(false);
        const replacement = fixture(family);replacement.replaceDuringPublish();expect(await replacement.observe()).toBe(false);expect(replacement.delivered).toHaveLength(0);
    });
}

test('seat credential and plane must remain proved; no transcript text crosses the MC call', async()=>{
    const args          = [],closes=[];
    let   credential    = {credential:'synthetic-seat-secret',plane:{id:'plane',dataRoot:'/data'}},valid=true,rotate=false;
    const tenantService = {
        resolveSeatPlaneCredential:()=>credential,
        probeSeatPlaneCredential:async proof=>{
            expect(proof).toMatchObject({expectedIdentity:identity,expectedPlane:credential.plane});return {ok:true}
        }
    };
    const createClient = options=>({
        init:async proof=>{
            expect(options.credential).toBe('synthetic-seat-secret');
            expect(proof).toEqual({expectedIdentity:identity,expectedTarget:{planeId:'plane',dataRoot:'/data'}});
            if(rotate)credential={...credential,credential:'different'};
            return {ok:valid}
        },
        callTool:async(name,body)=>{args.push({name,body});return {status:'recorded',agentIdentity:identity}},
        close:async()=>closes.push(true)
    });
    const publish = (observation,current=async()=>true)=>publishNativeQuota({agent,identity,planeBase,tenantService,observation,current,createClient});
    expect(await publish(limit)).toBe(true);
    expect(await publish(recover)).toBe(true);
    expect(args).toEqual([{name:'record_turn_presence',body:{action:'capacity',capacity:limit.capacity}},
        {name:'record_turn_presence',body:{action:'capacity',capacityRecoveryAt:newer,source:'native-quota-recovery'}}]);
    valid=false;expect(await publish(limit)).toBe(false);
    valid=true;rotate=true;expect(await publish(limit)).toBe(false);
    expect(args).toHaveLength(2);expect(closes).toHaveLength(4);
});
