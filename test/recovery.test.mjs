import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {journalBeforeAck,deliverSavedResult,catchUp} from '../src/recovery.mjs';
import {routeEvent} from '../src/routing.mjs';

const input={id:'T1:C1:101.0',key:'T1:C1:101.0',channel:'C1',root:'101.0',provider:'claude',user:'U1',text:'Do the work',files:[{id:'F1'}]};
function disk(t){const dir=mkdtempSync(path.join(tmpdir(),'bridge-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return path.join(dir,'db.sqlite');}
function get(store,id=input.id){return store.db.prepare('SELECT * FROM events WHERE id=?').get(id);}
test('incoming event survives a crash after acknowledgement but before routing',async t=>{
  const file=disk(t);let store=new Store(file),acknowledged=false;
  const receiver={init(app){this.app=app;}};
  journalBeforeAck(receiver,store,{team:'T1',users:['U1']});
  receiver.init({async processEvent(){assert.equal(store.db.prepare('SELECT count(*) AS n FROM inbox').get().n,1);acknowledged=true;throw new Error('crash');}});
  const body={team_id:'T1',event_id:'E1',event:{type:'app_mention',user:'U1',text:'<@UBOT> work',channel:'C1',ts:'101.0'}};
  await assert.rejects(receiver.app.processEvent({body}));assert.ok(acknowledged);store.close();
  store=new Store(file);assert.deepEqual(JSON.parse(store.db.prepare('SELECT body FROM inbox WHERE handled=0').get().body),body);
  store.journal({...body,event_id:'E2',token:'private envelope data'});
  assert.ok(!store.db.prepare('SELECT body FROM inbox WHERE id=?').get('E2').body.includes('private envelope data'));
  store.handled('E2');
  assert.equal(store.db.prepare('SELECT body FROM inbox WHERE id=?').get('E2').body,'');
  store.journal(body);assert.equal(store.db.prepare('SELECT count(*) AS n FROM inbox').get().n,2);store.close();
});
for(const provider of ['claude','codex']) test(`${provider}: restart restores queued inputs and results but never replays possibly executed work`,t=>{
  const input={id:'T1:C1:101.0',key:'T1:C1:101.0',channel:'C1',root:'101.0',provider,user:'U1',text:'Do the work',files:[{id:'F1'}]};
  const file=disk(t);let store=new Store(file);store.accept(input);
  store.accept({...input,id:'running',key:'running'});store.eventStatus('running','running');store.saveSession('running','saved-session');store.status('running','running');
  store.accept({...input,id:'finished',key:'finished'});store.status('finished','running');store.saveResult('finished','Final answer','Completed','result_ready');store.close();
  store=new Store(file);store.recover();
  assert.deepEqual(JSON.parse(get(store).input_json),input);assert.equal(get(store).status,'queued');
  assert.equal(get(store,'running').status,'interrupted');assert.equal(store.thread('running').session,'saved-session');
  assert.equal(store.thread('running').provider,provider);
  assert.equal(get(store,'finished').status,'sending');assert.match(get(store,'finished').result,/Final answer/);assert.equal(store.thread('finished').status,'idle');
  store.close();
});
test('lost acknowledgement for a known stream is retried by updating the same message',async t=>{
  const file=disk(t);let store=new Store(file);store.accept(input);store.saveStream(input.id,'102.0');store.saveResult(input.id,'Saved answer');
  let updates=0,posts=0;const client={chat:{stopStream:async()=>{throw {data:{error:'message_not_in_streaming_state'}};},update:async()=>{updates++;if(updates===1)throw new Error('connection dropped after update');},postMessage:async()=>{posts++;}},agents:{sessions:{setStatus:async()=>{}}}};
  await assert.rejects(deliverSavedResult({client,store,event:get(store),thread:store.thread(input.key)}));store.close();
  store=new Store(file);store.recover();await deliverSavedResult({client,store,event:get(store),thread:store.thread(input.key)});
  assert.equal(updates,2);assert.equal(posts,0);assert.equal(get(store).status,'delivered');store.close();
});
test('ambiguous new reply is reconciled from Slack metadata before attempting another post',async t=>{
  const store=new Store(disk(t));store.accept(input);store.saveResult(input.id,'Saved answer');
  const messages=[];let posts=0,updates=0;
  const client={conversations:{replies:async()=>({ok:true,messages})},chat:{postMessage:async args=>{posts++;messages.push({ts:'102.0',metadata:args.metadata});throw new Error('lost response');},update:async()=>{updates++;}},agents:{sessions:{setStatus:async()=>{}}}};
  await assert.rejects(deliverSavedResult({client,store,event:get(store),thread:store.thread(input.key)}));
  await deliverSavedResult({client,store,event:get(store),thread:store.thread(input.key)});
  assert.equal(posts,1);assert.equal(updates,1);assert.equal(get(store).status,'delivered');store.close();
});
test('an expired stream with incompatible blocks recovers once in the same thread even if Slack loses its acknowledgement',async t=>{
  const store=new Store(disk(t));store.accept(input);store.saveStream(input.id,'102.0');store.saveResult(input.id,'Saved answer');
  const messages=[];let posts=0;
  const client={
    conversations:{replies:async()=>({ok:true,messages})},
    chat:{
      stopStream:async()=>{throw {data:{error:'message_not_in_streaming_state'}};},
      update:async({ts})=>{assert.equal(ts,'102.0');throw {data:{error:'block_mismatch'}};},
      postMessage:async args=>{
        assert.equal(args.thread_ts,input.root);
        assert.match(args.text,/Saved answer/);
        posts++;
        messages.push({ts:'103.0',metadata:args.metadata});
        throw new Error('lost response');
      },
    },
    agents:{sessions:{setStatus:async()=>{throw new Error('status unavailable');}}},
  };
  const deliver=()=>deliverSavedResult({client,store,event:get(store),thread:store.thread(input.key)});
  await assert.rejects(deliver(),/lost response/);
  await deliver();
  assert.equal(posts,1);
  assert.equal(get(store).status,'delivered');
  store.close();
});
test('recovery respects Slack edit length limits while delivering the full rendered answer', async t => {
  const store = new Store(disk(t));
  const answer = 'a'.repeat(3998) + '😀' + 'b'.repeat(1300);
  store.accept(input);
  store.saveStream(input.id, '102.0');
  store.saveResult(input.id, answer);
  const delivered = [];
  const client = {
    chat: {
      stopStream: async () => { throw {data:{error:'message_not_in_streaming_state'}}; },
      update: async ({text, blocks}) => {
        assert.ok(text.length < 4000 && blocks[0].text.length < 4000);
        delivered.push(blocks[0].text.trimEnd());
      },
      postMessage: async ({text, blocks}) => {
        assert.ok(text.length < 4000 && blocks[0].text.length < 4000);
        delivered.push(blocks[0].text.trimEnd());
        return {ts:'103.0'};
      },
    },
    conversations: {replies:async()=>({ok:true,messages:[]})},
    agents: {sessions:{setStatus:async()=>{}}},
  };
  await deliverSavedResult({client,store,event:get(store),thread:store.thread(input.key)});
  assert.equal(delivered.length, 2);
  assert.equal(delivered.join(''), answer);
  assert.equal(get(store).status, 'delivered');
  store.close();
});
test('catch-up preserves mention routing, thread ordering and durable deduplication',async t=>{
  const store=new Store(disk(t));store.accept(input);store.eventStatus(input.id,'delivered');store.checkpoint('recovery_epoch','100');store.checkpoint('catchup_since','110');
  const received=[];
  const receive=async(body,event)=>{const existing=store.thread(`${body.team_id}:${event.channel}:${event.thread_ts??event.ts}`);const routed=routeEvent({team:body.team_id,expectedTeam:'T1',event,botId:'UBOT',allowedUsers:['U1'],existing});if(routed&&store.accept(routed))received.push(routed.text);};
  const client={conversations:{history:async()=>({ok:true,messages:[{ts:'120.0',text:'<@UBOT> new request',user:'U1',reply_count:2},{ts:'119.0',text:'<@UOTHER> not for bot',user:'U1'}]}),replies:async args=>({ok:true,messages:args.ts==='120.0'?[{ts:'122.0',thread_ts:'120.0',text:'continue',user:'U1'},{ts:'121.0',thread_ts:'120.0',text:'ignore me',user:'UOTHER'}]:[]})}};
  await catchUp({client,store,team:'T1',receive,now:130_000});assert.deepEqual(received,['new request','continue']);assert.equal(store.checkpoint('catchup_since'),'');
  store.checkpoint('catchup_since','110');await catchUp({client,store,team:'T1',receive,now:130_000});assert.deepEqual(received,['new request','continue']);store.close();
});
test('failed catch-up keeps the outage checkpoint and bounded retries preserve work',async t=>{
  const store=new Store(disk(t));store.accept(input);store.checkpoint('recovery_epoch','100');store.checkpoint('catchup_since','110');
  const client={conversations:{history:async()=>{throw new Error('offline');}}};
  await assert.rejects(catchUp({client,store,team:'T1',receive:async()=>{},now:130_000}));assert.equal(store.checkpoint('catchup_since'),'110');
  store.retry(input.id,'queued',1000);assert.equal(get(store).retry_at,6000);
  for(let i=0;i<15;i++)store.retry(input.id,'queued',1000);assert.equal(get(store).retry_at,301000);assert.equal(get(store).status,'queued');store.close();
});
