import {test, expect}                                                          from '@playwright/test';
import fs                                                                      from 'node:fs/promises';
import os                                                                      from 'node:os';
import path                                                                    from 'node:path';
import {antigravityQuotaFromRecords,codexQuotaFromRecords,readNativeQuotaTail} from '../../../../../../ai/daemons/wake/nativeQuotaObservation.mjs';

const now      = Date.parse('2026-12-24T11:00:00Z'),
      time     = minute=>'2026-12-24T10:'+String(minute).padStart(2,'0')+':00Z',
      hard     = "You've hit your usage limit. You can try again at Dec 27th, 2026 7:36 PM.",
      agyHard  = 'RESOURCE_EXHAUSTED: model quota exhausted. Try again at 2026-12-25T10:00:00+01:00',
      codex    = (type,minute,extra={})=>({type:'event_msg',timestamp:time(minute),payload:{type,turn_id:'root',root_turn_id:'root',...extra}}),
      start    = (minute,id='root')=>codex('task_started',minute,{turn_id:id,root_turn_id:id,turn_attribution:{parent_turn_id:null}}),
      complete = (minute,id='root')=>codex('task_complete',minute,{turn_id:id,root_turn_id:id,last_agent_message:'PRIVATE CONTENT'}),
      refusal  = (minute,extra={})=>codex('error',minute,{codex_error_info:'usage_limit_exceeded',message:hard,...extra}),
      agy      = (type,source,minute,extra={})=>({type,source,status:'DONE',step_index:minute,created_at:time(minute),...extra}),
      agyError = (minute,extra={})=>agy('ERROR_MESSAGE','SYSTEM',minute,{content:agyHard,...extra}),
      agyInput = minute=>agy('USER_INPUT','USER_EXPLICIT',minute,{content:'PRIVATE USER CONTENT'}),
      agyModel = (minute,extra={})=>agy('PLANNER_RESPONSE','MODEL',minute,{content:'PRIVATE MODEL CONTENT',...extra});

test('native Codex requires a classified hard root rejection, never prompt or child evidence',()=>{
    const read   = records=>codexQuotaFromRecords(records,{now,timeZone:'Europe/Berlin'});
    const result = read([start(1),refusal(2)]);
    expect(result).toEqual({kind:'limit',observedAt:'2026-12-24T10:02:00.000Z',capacity:{
        observedAt:'2026-12-24T10:02:00.000Z',source:'codex-desktop-rate-limit-observer',
        windows:[{kind:'seat-quota',percentUsed:100,resetsAt:'2026-12-27T18:36:00.000Z'}]
    }});
    for(const entry of [refusal(2,{codex_error_info:'rate_limit_exceeded'}),refusal(2,{turn_id:'child'}),
        refusal(2,{root_turn_id:undefined}),codex('user_message',2,{message:hard}),
        refusal(2,{message:'Selected model is at capacity. Please try a different model.'}),
        {...refusal(2),timestamp:'2026-12-31T10:02:00Z'},{...refusal(2),timestamp:'2026-02-30T10:02:00Z'}]){
        expect(read([start(1),entry])).toBeNull()
    }
    expect(read([start(1),refusal(2),complete(3)])).toEqual(result);
    expect(read([start(1),refusal(2),start(4,'new'),complete(5,'new')])).toEqual({
        kind:'recovered',observedAt:'2026-12-24T10:05:00.000Z',afterLimit:true
    });
    expect(read([complete(5)])).toBeNull();
    expect(read([{...start(1),timestamp:'invalid'},complete(5)])).toBeNull();
    expect(JSON.stringify(read([start(1),complete(2)]))).not.toContain('PRIVATE');
});

test('native Antigravity requires a timestamped system quota error and a new successful idle invocation',()=>{
    const read   = (records,idle=true)=>antigravityQuotaFromRecords(records,{now,idle});
    const result = read([agyInput(1),agyError(2)]);
    expect(result).toMatchObject({kind:'limit',observedAt:'2026-12-24T10:02:00.000Z',capacity:{
        windows:[{kind:'seat-quota',percentUsed:100,resetsAt:'2026-12-25T09:00:00.000Z'}]
    }});
    expect(read([agyInput(1),agyError(2),agyModel(3)])).toEqual(result);
    expect(read([agyInput(1),agyError(2),agyInput(4),agyModel(5)])).toEqual({
        kind:'recovered',observedAt:'2026-12-24T10:05:00.000Z',afterLimit:true
    });
    expect(read([agyInput(1),agyError(2),agyInput(4),agyModel(5)],false)).toEqual(result);
    expect(read([agyInput(1),agyError(2),agyInput(4),agyModel(5,{tool_calls:[{name:'tool'}]})])).toEqual(result);
    expect(read([agyInput(1),agyError(2),agyInput(4),agyModel(5,{truncated_fields:['tool_calls']})])).toEqual(result);
    for(const entry of [agyError(2,{source:'MODEL'}),agyError(2,{created_at:undefined}),agyError(2,{truncated_fields:['content']}),
        agyError(2,{content:'RESOURCE_EXHAUSTED: retry in 2 seconds'}),agyError(2,{truncated_fields:{content:true}})]){
        expect(read([agyInput(1),entry])).toBeNull()
    }
    expect(read([agyModel(5)])).toBeNull();
    expect(JSON.stringify(read([agyInput(1),agyModel(2)]))).not.toContain('PRIVATE');
});

test('the file tail admits only stable complete JSONL records, remains bounded and skips unchanged bytes',async()=>{
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'native-quota-test-')),file=path.join(root,'transcript.jsonl');
    try{
        const line = JSON.stringify(refusal(2))+'\n';
        await fs.writeFile(file,JSON.stringify({content:'x'.repeat(1024*1024+20)})+'\n'+line);
        const handle = await fs.open(file,'r');
        try {
            const tail = await readNativeQuotaTail(handle);
            expect(tail.records).toEqual([refusal(2)]);
            expect(await readNativeQuotaTail(handle,tail.stamp)).toEqual({stamp:tail.stamp,unchanged:true});
            await fs.appendFile(file,'{"incomplete":');
            expect(await readNativeQuotaTail(handle,tail.stamp)).toBeNull();
            await fs.appendFile(file,'true}\n');
            expect((await readNativeQuotaTail(handle,tail.stamp)).records.at(-1)).toEqual({incomplete:true});
            await fs.appendFile(file,'bad json\n');
            expect(await readNativeQuotaTail(handle)).toBeNull();
        }finally{await handle.close()}
    }finally{await fs.rm(root,{recursive:true,force:true})}
});
