import fs                  from 'node:fs/promises';
import {hardQuotaCapacity} from './hardQuotaEvidence.mjs';

/**
 * @module ai/daemons/wake/nativeQuotaObservation
 * @summary Accepts complete records from an already admitted native root. Never returns raw
 * content. Provider error classifications, root attribution and actual record timestamps
 * are prerequisites; an unreadable or ambiguous record is not a recovery or an exhaustion.
 */
const MAX_TAIL_BYTES = 1024 * 1024;
const ISO_INSTANT    = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

/** @summary Reads a bounded stable tail from the caller's no-follow, verified file descriptor. */
export async function readNativeQuotaTail(handle,previousStamp=null){
    const before = await handle.stat();
    if(!before.isFile()||!before.size)return null;
    const stamp = {dev:before.dev,ino:before.ino,size:before.size,mtimeMs:before.mtimeMs};
    if(previousStamp&&Object.keys(stamp).every(key=>stamp[key]===previousStamp[key]))return {stamp,unchanged:true};
    const length = Math.min(before.size,MAX_TAIL_BYTES),offset=before.size-length,bytes=Buffer.alloc(length);
    if((await handle.read(bytes,0,length,offset)).bytesRead!==length||bytes.at(-1)!==10)return null;
    let start = 0;
    if(offset){
        const previous = Buffer.alloc(1);
        if((await handle.read(previous,0,1,offset-1)).bytesRead!==1)return null;
        if(previous[0]!==10){start=bytes.indexOf(10)+1;if(start===0)return null}
    }
    const after = await handle.stat();
    if(after.dev!==before.dev||after.ino!==before.ino||after.size!==before.size||after.mtimeMs!==before.mtimeMs)return null;
    try{return {stamp,records:bytes.subarray(start).toString('utf8').trimEnd().split('\n').map(line=>JSON.parse(line))}}
    catch{return null}
}
export async function nativeQuotaPathMatches(file,stamp){
    try{
        const stat = await fs.lstat(file);
        return stat.isFile()&&await fs.realpath(file)===file&&
            ['dev','ino','size','mtimeMs'].every(key=>stat[key]===stamp[key])
    }catch{return false}
}
function timestamp(value,now){
    if(typeof value!=='string'||!ISO_INSTANT.test(value))return null;
    const [year,month,day] = value.slice(0,10).split('-').map(Number),
          calendar         = new Date(Date.UTC(year,month-1,day));
    if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()!==month-1||calendar.getUTCDate()!==day)return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms)&&ms<=now?new Date(ms).toISOString():null
}
function observeLimit(family,message,observedAt,timeZone){
    const capacity = hardQuotaCapacity({family,message,observedAt,timeZone});
    return capacity?{kind:'limit',observedAt,capacity}:null
}
function successful(current,observedAt){
    if(current?.kind==='recovered'&&current.afterLimit)return current;
    return newer(current,{kind:'recovered',observedAt,afterLimit:current?.kind==='limit'})
}
function newer(current,next){
    if(!next)return current;
    // Equal timestamps preserve journal order.
    return !current||Date.parse(next.observedAt)>=Date.parse(current.observedAt)?next:current
}

/**
 * @summary Observe only root-attributed Codex event_msg records. ErrorEvent's protocol
 * distinguishes UsageLimitExceeded from transient RateLimitExceeded. A root task's
 * successful completion also requires a witnessed start, no error, and model output.
 * https://github.com/openai/codex/blob/main/codex-rs/protocol/src/error.rs
 */
export function codexQuotaFromRecords(records,{now=Date.now(),timeZone=null}={}){
    if(!Array.isArray(records))return null;
    let current = null,result=null;
    for(const entry of records){
        const payload = entry?.payload;
        if(entry?.type!=='event_msg'||!payload||typeof payload.turn_id!=='string'||payload.turn_id!==payload.root_turn_id)continue;
        const observedAt = timestamp(entry.timestamp,now);
        if(payload.type==='task_started'&&payload.turn_attribution?.parent_turn_id===null){
            current=observedAt?{id:payload.turn_id,startedAt:observedAt,errored:false}:null;continue
        }
        if(!observedAt)continue;
        if(payload.type==='error'){
            if(current?.id===payload.turn_id)current.errored=true;
            const code = payload.codex_error_info;
            if(code==='usage_limit_exceeded'||code==='usageLimitExceeded'){
                result=newer(result,observeLimit('codex-desktop',payload.message,observedAt,timeZone))
            }
        }else if(payload.type==='task_complete'&&current?.id===payload.turn_id&&!current.errored&&
            Date.parse(observedAt)>=Date.parse(current.startedAt)&&typeof payload.last_agent_message==='string'&&payload.last_agent_message.length>0){
            result=successful(result,observedAt);
            current=null
        }else if(payload.type==='turn_aborted'&&current?.id===payload.turn_id)current=null
    }
    return result
}

/** @summary Antigravity's host ERROR_MESSAGE / MODEL planner response records. No prompt,
 * generic tool result, truncated field or unstamped error becomes quota evidence. */
export function antigravityQuotaFromRecords(records,{now=Date.now(),timeZone=null,idle=false}={}){
    if(!Array.isArray(records))return null;
    let result = null,step=-1,invocation=null;
    for(const item of records){
        if(!item||!Number.isSafeInteger(item.step_index)||item.step_index<step)return null;
        step=item.step_index;
        const observedAt = timestamp(item.created_at,now);
        if(!observedAt)continue;
        if(item.truncated_fields!=null&&!Array.isArray(item.truncated_fields))return null;
        if(item.type==='USER_INPUT'&&item.source==='USER_EXPLICIT'&&item.status==='DONE'){
            invocation={startedAt:observedAt,errored:false};continue
        }
        if(item.truncated_fields?.includes('content'))continue;
        if(item.type==='ERROR_MESSAGE'&&item.source==='SYSTEM'&&['DONE','ERROR'].includes(item.status)){
            if(invocation)invocation.errored=true;
            result=newer(result,observeLimit('antigravity',item.content,observedAt,timeZone))
        }else if(idle&&invocation&&!invocation.errored&&Date.parse(observedAt)>=Date.parse(invocation.startedAt)&&item.type==='PLANNER_RESPONSE'&&item.source==='MODEL'&&item.status==='DONE'&&
            !item.truncated_fields?.includes('tool_calls')&&(item.tool_calls==null||Array.isArray(item.tool_calls)&&item.tool_calls.length===0)&&typeof item.content==='string'&&item.content.length){
            result=successful(result,observedAt);
            invocation=null
        }
    }
    return result
}
