import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../src/store.mjs';
import {Steering,steerId} from '../src/steering.mjs';

const first={user:'U1',provider:'claude',key:'T1:C1:10.0',id:'T1:C1:10.0',root:'10.0',channel:'C1',text:'original'};
const second={...first,id:'T1:C1:11.0',text:'correction'};
const tick=()=>new Promise(r=>setImmediate(r));
function fixture(t){
  const store=new Store(':memory:');t.after(()=>store.close());
  store.accept(first);store.eventStatus(first.id,'running');
  return {store,s:new Steering(store),status:id=>store.db.prepare('SELECT status FROM events WHERE id=?').get(id)?.status};
}
const prepare=async input=>({text:input.text,images:[]});

test('active replies have one durable claim before writing and ordered acknowledgments despite retries',async t=>{
  const {store,s,status}=fixture(t);const ack=Promise.withResolvers(),written=[];
  const last={...second,id:'T1:C1:12.0'};store.accept(second);store.accept(last);
  s.open(first,async (payload,claim)=>{assert.ok(claim());written.push(payload.id);return ack.promise;},prepare,()=>{},()=>true);
  s.wake(first.key);await tick();assert.equal(status(second.id),'steering');assert.equal(status(last.id),'queued');
  assert.equal(store.accept(second),false);ack.resolve('accepted');await tick();
  assert.deepEqual(written,[steerId(second.id),steerId(last.id)]);assert.equal(status(last.id),'steered');
});
test('a definitely ended turn queues one follow-up, without retrying against the same turn',async t=>{
  const {store,s,status}=fixture(t);store.accept(second);let n=0;
  s.open(first,async (_,claim)=>{assert.ok(claim());n++;return 'late';},prepare,()=>{},()=>true);
  await tick();s.wake(first.key);await tick();assert.equal(n,1);assert.equal(status(second.id),'queued');
});
test('Stop or completion during attachment preparation cannot inject into a closed turn',async t=>{
  const {store,s,status}=fixture(t);const file=Promise.withResolvers();store.accept(second);let written=0;
  const close=s.open(first,async (_,claim)=>{if(claim())written++;return 'late';},()=>file.promise,()=>{},()=>true);
  close();store.eventStatus(second.id,'cancelled');file.resolve({text:'attachment',images:[]});await tick();
  assert.equal(written,0);assert.equal(status(second.id),'cancelled');
});
test('queued controls, peer messages and speaker changes preserve turn order',async t=>{
  for(const change of [{kind:'compact'},{text:'!stop'},{user:'U2'},{peerBot:'UBOT'},{kind:'archive'}]){
    const {store,s,status}=fixture(t);store.accept({...second,...change});store.accept({...second,id:'T1:C1:12.0'});
    let n=0;s.open(first,async()=>{n++;},prepare,()=>{},()=>true);await tick();
    assert.equal(n,0);assert.equal(status(second.id),'queued');
  }
});
test('restart reconciles only exact user-authored transcript evidence and never replays ambiguous writes',async t=>{
  const dir=mkdtempSync(path.join(tmpdir(),'steer-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const id=steerId(second.id), marker='[Slack reply '+id+']\ncorrection';
  for(const [entry,expected] of [[{type:'user',message:{role:'user',content:marker}},'steered'],
    [{type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage',client_id:id}}},'steered'],
    [{type:'queue-operation',operation:'remove',reason:'absorbed_mid_turn',commandUuid:id},'steered'],
    [{type:'queue-operation',operation:'enqueue',commandUuid:id},'sending'],
    [{type:'assistant',message:{role:'assistant',content:marker}},'sending'],[null,'sending']]){
    const {store,s,status}=fixture(t);store.accept(second);store.eventStatus(second.id,'steering');
    const transcript=path.join(dir,expected+(entry?.type ?? 'missing'));
    if(entry)writeFileSync(transcript,JSON.stringify(entry)+'\n');
    store.db.prepare('INSERT INTO steer_receipts VALUES(?,?,?,?)').run(second.id,first.id,id,transcript);
    await s.recover();assert.equal(status(second.id),expected);
  }
});
