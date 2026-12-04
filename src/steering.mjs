import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {createHash} from 'node:crypto';

// Both providers accept client-assigned UUIDs. Slack retries reuse the same ID.
export function steerId(event) {
  const h=createHash('sha256').update(event).digest('hex');
  return [h.slice(0,8),h.slice(8,12),'5'+h.slice(13,16),'8'+h.slice(17,20),h.slice(20,32)].join('-');
}
export const uncertainNotice='The connection changed while I was adding your reply. I could not confirm delivery. Check the answer before asking me to retry.';
export class Steering {
  constructor(store) {
    this.store=store;this.turns=new Map();
    store.db.exec('CREATE TABLE IF NOT EXISTS steer_receipts(event TEXT PRIMARY KEY,parent TEXT NOT NULL,uuid TEXT NOT NULL)');
    const cols=store.db.prepare('PRAGMA table_info(steer_receipts)').all();
    if(!cols.some(c=>c.name==='transcript'))store.db.exec('ALTER TABLE steer_receipts ADD COLUMN transcript TEXT');
  }
  async reconcile(id) {
    const {uuid,transcript}=this.store.db.prepare('SELECT uuid,transcript FROM steer_receipts WHERE event=?').get(id) ?? {};
    if(transcript && uuid){
      const stream=createReadStream(transcript,{encoding:'utf8'});
      const lines=createInterface({input:stream,crlfDelay:Infinity});
      try{
        for await (const line of lines){
          if(!line.includes(uuid))continue;
          let entry;
          try{entry=JSON.parse(line);}catch{continue;}
          const item=entry.payload?.item;
          const content=entry.message?.content;
          const first=typeof content==='string'?content:content?.[0]?.text;
          if((entry.type==='user' && entry.message?.role==='user' && (entry.uuid===uuid || first?.startsWith('[Slack reply '+uuid+']\n'))) ||
            (entry.type==='queue-operation' && entry.operation==='remove' && entry.reason==='absorbed_mid_turn' && entry.commandUuid===uuid) ||
            (entry.type==='event_msg' && entry.payload.type==='item_completed' && item?.type==='UserMessage' && item.client_id===uuid)){
            this.store.eventStatus(id,'steered');return;
          }
        }
      }catch{ /* Missing evidence leaves the delivery uncertain. */ }
      finally{lines.close();stream.destroy();}
    }
    this.store.saveResult(id,uncertainNotice,'Interrupted');
  }
  async recover(){
    for(const row of this.store.db.prepare("SELECT id FROM events WHERE status='steering'").all()) await this.reconcile(row.id);
  }
  open(input, send, prepare, feedback, valid, transcript) {
    const turn={input,send,prepare,feedback,valid,transcript,busy:false};
    this.turns.set(input.key,turn);this.wake(input.key);
    return ()=>{if(this.turns.get(input.key)===turn)this.turns.delete(input.key);};
  }
  wake(key) {
    const turn=this.turns.get(key);
    if(!turn || turn.busy)return;
    turn.busy=true;
    void this.drain(key,turn).catch(()=>console.warn('Steering preparation deferred to the normal thread queue.')).finally(()=>{turn.busy=false;});
  }
  async drain(key,turn) {
    const {store}=this, parent=turn.input;
    while(this.turns.get(key)===turn && turn.valid()) {
      const row=store.db.prepare("SELECT * FROM events WHERE thread_key=? AND status='queued' ORDER BY rowid LIMIT 1").get(key);
      if(!row?.input_json)return;
      const next=JSON.parse(row.input_json);
      // A queued command, different speaker or peer handoff is an ordering barrier.
      if(next.user!==parent.user || next.provider!==parent.provider || next.kind!==parent.kind ||
        next.councilEpoch!==parent.councilEpoch || next.peerBot || next.sourceInputs ||
        /^\s*[!/]/.test(next.text) || !(Number(next.id.split(':').at(-1))>Number(parent.contextTs ?? parent.id.split(':').at(-1)))) return;
      if(store.db.prepare('SELECT 1 FROM steer_receipts WHERE event=? AND parent=?').get(next.id,parent.id))return;
      turn.feedback('Received your thread reply.');
      const payload=await turn.prepare(next);
      let claimed=false;
      const id=steerId(next.id);
      const claim=()=>{
        if(this.turns.get(key)!==turn || !turn.valid())return false;
        store.db.exec('BEGIN IMMEDIATE');
        try{
          claimed=!!store.db.prepare("UPDATE events SET status='steering' WHERE id=? AND status='queued'").run(next.id).changes;
          if(claimed) store.db.prepare('INSERT OR REPLACE INTO steer_receipts(event,parent,uuid,transcript) VALUES(?,?,?,?)').run(next.id,parent.id,id,turn.transcript ?? null);
          store.db.exec('COMMIT');return claimed;
        }catch(e){store.db.exec('ROLLBACK');throw e;}
      };
      let outcome;
      try{outcome=await turn.send({...payload,id,text:'[Slack reply '+id+']\n'+payload.text},claim);}catch{outcome='uncertain';}
      if(!claimed)return;
      if(outcome==='accepted'){
        store.eventStatus(next.id,'steered');turn.feedback('Added your reply to the current task.');continue;
      }
      if(outcome==='late')store.eventStatus(next.id,turn.valid()?'queued':'cancelled');
      else await this.reconcile(next.id);
      return;
    }
  }
}
