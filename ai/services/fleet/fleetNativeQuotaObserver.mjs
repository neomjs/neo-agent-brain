import path                                                                  from 'node:path';
import {isDeepStrictEqual}                                                   from 'node:util';
import {nativeWakeLaunch, nativeWakeSeat, proveAntigravityNativeWakeProject} from './FleetManager.mjs';
import {observePrimaryWakeResident, statePathFor}                            from '../../daemons/wake/fleetPrimarySessionWake.mjs';
import {readNativeWakeOptIn, readPrivateWakeJson}                            from '../../daemons/wake/nativeWakeEnrollment.mjs';
import {deriveCodexHome}                                                     from './deriveHarnessLaunchSpec.mjs';
import {listCodexWakeTargets, readCodexQuotaObservation}                     from '../../daemons/wake/codexSessionWake.mjs';
import {latestAntigravityWakeTarget, readAntigravityQuotaObservation}        from '../../daemons/wake/antigravitySessionWake.mjs';
import {resolveSeatPlaneTarget}                                              from './resolveSeatPlaneTarget.mjs';
import {normalizeSecureMcpEndpoint}                                          from './mcpWireParsing.mjs';
import {createPlaneMailboxClient}                                            from './planeMailboxClient.mjs';

/**
 * @module ai/services/fleet/fleetNativeQuotaObserver
 * @summary Host-owned read-only native quota evidence. The observer uses the existing
 * managed Start, native root and plane credential proofs; no credential enters a wake
 * manifest, sidecar or exported result. One pending receipt per seat; only normalized
 * capacity/recovery data crosses the already authenticated seat's MC client.
 */

/**
 * @summary Resolve the same seat authority that already arms native wakes, not the
 * Fleet viewer credential. Never publish to a different tenant or unproved seat.
 */
export async function publishNativeQuota({agent,identity,planeBase,tenantService,observation,current,createClient=createPlaneMailboxClient}){
    if(typeof current!=='function'||!agent||identity!==('@'+String(agent.githubUsername??'').trim().replace(/^@/,'')))return false;
    const placement = resolveSeatPlaneTarget({target:agent.mcpTarget,harnessType:agent.harnessType,planeBase});
    let plan,credential,stored;
    if(placement.kind==='tenant'){
        plan=tenantService?.resolveMcpResources(placement.tenantId);
        credential=plan&&tenantService.resolveMcpCredential(placement.tenantId);
        if(!plan||!credential||normalizeSecureMcpEndpoint(planeBase??'')!==plan.endpoint)return false
    }else if(placement.kind==='plane'){
        stored=tenantService?.resolveSeatPlaneCredential({planeBase:placement.endpoint,agentId:agent.id});
        if(!stored)return false;
        plan=placement;credential=stored.credential;
        const proof = await tenantService.probeSeatPlaneCredential({planeBase:placement.endpoint,credential,expectedIdentity:identity,expectedPlane:stored.plane});
        if(!proof?.ok||!await current())return false
    }else return false;
    if(!credential||!await current())return false;
    const client = createClient({baseUrl:plan.resources['memory-core'].url,credential});
    try{
        const proof = await client.init({expectedIdentity:identity,...(stored?{expectedTarget:{planeId:stored.plane.id,dataRoot:stored.plane.dataRoot}}:{})});
        if(!proof?.ok||!await current())return false;
        const binding = stored?tenantService.resolveSeatPlaneCredential({planeBase:placement.endpoint,agentId:agent.id}):null;
        if(stored?!isDeepStrictEqual(binding,stored):tenantService.resolveMcpCredential(placement.tenantId)!==credential)return false;
        const args = observation.kind==='limit'?{action:'capacity',capacity:observation.capacity}
            :{action:'capacity',capacityRecoveryAt:observation.observedAt,source:'native-quota-recovery'};
        const receipt = await client.callTool('record_turn_presence',args);
        return receipt?.status==='recorded'&&receipt.agentIdentity===identity
    }finally{await Promise.resolve(client.close?.()).catch(()=>{})}
}

/**
 * @summary One read-only observer per running host Fleet. The previously proven native
 * route names the candidate; re-prove original managed Start and current root before
 * reading and again before publication. Last stamps/cache never contain transcript text.
 */
export function createFleetNativeQuotaObserver({
    fleet,
    inspectResident=observePrimaryWakeResident,
    managedSeat=nativeWakeSeat,
    inspectLaunch=nativeWakeLaunch,
    proveAgyProject=proveAntigravityNativeWakeProject,
    readManifest=readPrivateWakeJson,
    readEnrollment=readNativeWakeOptIn,
    codexTargets=listCodexWakeTargets,
    agyTarget=latestAntigravityWakeTarget,
    readCodex=readCodexQuotaObservation,
    readAgy=readAntigravityQuotaObservation,
    publish=publishNativeQuota,
    now=Date.now,
    timeZone=Intl.DateTimeFormat().resolvedOptions().timeZone
}={}){
    const checked = new Map();
    return async function observe({manifestPath,stateDir,subscriptionId,route}){
        const config = route?.adapterConfig?.primarySession,identity=route?.agentIdentity;
        if(!config||!['codex-desktop','antigravity'].includes(config.family)||
            route.harnessTargetMetadata?.adapter!=='primary-session'||route.admits!=='wake/digest')return false;
        const lifecycle = fleet.getLifecycleService(),agent=lifecycle.getRegistry().getAgent(config.agentId);
        if(!agent||agent.launchOwner!=='fleet'||agent.harnessType!==config.family||
            identity!==('@'+String(agent.githubUsername??'').trim().replace(/^@/,'')))return false;
        const admittedAgent = structuredClone(agent),managed=managedSeat(agent,fleet.getManagedRoot(),lifecycle),planeBase=fleet.planeBase;
        if(!managed||managed.instanceHome!==config.instanceHome)return false;

        const root = async()=>{
            const liveAgent = lifecycle.getRegistry().getAgent(config.agentId);
            if(!isDeepStrictEqual(liveAgent,admittedAgent)||fleet.planeBase!==planeBase)return null;
            const current    = (await readManifest(manifestPath))?.routes?.[subscriptionId],
                  enrollment = await readEnrollment({manifestPath,agentId:config.agentId,family:config.family});
            if(!isDeepStrictEqual(current,route)||enrollment?.stateDir!==stateDir)return null;
            const resident = await inspectResident(config);
            if(!resident||resident.workspaceRoot!==managed.workspaceRoot)return null;
            const {live,record,generation} = inspectLaunch(lifecycle,config.agentId,lifecycle.status(config.agentId),config.family);
            if(live.pid!==resident.pid||record.cwd!==resident.workspaceRoot||live.instanceHome!==config.instanceHome||
                generation.appBundle!==config.appBundle||(record.pidStartedAt&&record.pidStartedAt!==resident.startedAt)||
                !Number.isFinite(Date.parse(live.startedAt)))return null;
            if(config.family==='codex-desktop'){
                if(!await fleet.verifyCodexWakeRoute(config,resident))return null;
                const home   = deriveCodexHome({harnessType:config.family,instanceHome:config.instanceHome}),
                      target = (await codexTargets({home,workspaceRoot:resident.workspaceRoot}))[0];
                if(target?.root!==true||target.workspaceRoot!==resident.workspaceRoot)return null;
                return {resident,startedAt:live.startedAt,threadId:target.threadId,home}
            }
            const {receipt,hostHome} = await proveAgyProject({lifecycle,agentId:config.agentId,live,record});
            if(receipt.projectId!==config.projectId||receipt.projectRoot!==config.projectRoot||record.cwd!==config.projectRoot)return null;
            const appDataDir = path.join(hostHome,'.gemini','antigravity'),databasePath=path.join(appDataDir,'conversation_summaries.db'),
                  target     = await agyTarget({databasePath,appDataDir,projectId:config.projectId,projectRoot:record.cwd,
                      generation:resident.generation,statePath:statePathFor(stateDir,identity)});
            if(target?.root!==true)return null;
            return {resident,startedAt:live.startedAt,threadId:target.threadId,appDataDir,databasePath,projectId:config.projectId}
        };
        const target = await root();
        if(!target)return false;
        const key   = target.resident.generation+':'+target.threadId,prior=checked.get(identity),
              stamp = prior?.key===key?prior.stamp:null,
              read  = async(previousStamp)=>config.family==='codex-desktop'
                  ? readCodex({home:target.home,threadId:target.threadId,now:now(),timeZone,previousStamp})
                  : readAgy({appDataDir:target.appDataDir,databasePath:target.databasePath,projectId:target.projectId,
                      threadId:target.threadId,now:now(),timeZone:null,previousStamp});
        const receipt = await read(stamp);
        if(!receipt||receipt.unchanged)return false;
        const observation = receipt.observation,last=prior?.last;
        // Never re-publish history from another launch or a success without evidence
        // of a preceding hard refusal. A new successful root can recover a previously
        // reported limit for the same running seat.
        const eligible = observation&&Date.parse(observation.observedAt)>=Date.parse(target.startedAt)&&
            (observation.kind==='limit'||observation.afterLimit||last?.kind==='limit')&&
            (!last||Date.parse(observation.observedAt)>Date.parse(last.observedAt));
        if(!eligible){checked.set(identity,{key,stamp:receipt.stamp,last});return false}
        const stillCurrent = async()=>{
            const latest = await root();
            if(!latest||latest.resident.generation!==target.resident.generation||latest.threadId!==target.threadId||latest.startedAt!==target.startedAt)return false;
            const unchanged = await read(receipt.stamp);
            return unchanged?.unchanged===true
        };
        if(!await stillCurrent())return false;
        const delivered = await publish({agent:admittedAgent,identity,planeBase,tenantService:await fleet.getTenantService(),observation,current:stillCurrent});
        if(delivered)checked.set(identity,{key,stamp:receipt.stamp,last:observation});
        return Boolean(delivered)
    }
}
