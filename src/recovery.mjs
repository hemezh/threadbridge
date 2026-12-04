import { createHash } from 'node:crypto';
import { formatReply } from './formatting.mjs';

export function journalBeforeAck(receiver, store, config) {
  const init=receiver.init.bind(receiver);
  receiver.init=app=>init({processEvent:async event=>{
    const body=event.body, message=body.event;
    // Ordinary top-level channel chatter cannot start a run. It never needs an
    // inbox record; owner participation can still be verified from Slack history.
    const unaddressed = message?.type === 'message' && !message.thread_ts &&
      !message.channel?.startsWith('D') && config.botId &&
      ![...(message.text ?? '').matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)].some(match => match[1] === config.botId);
    if (!unaddressed && body.team_id===config.team && ['message','app_mention'].includes(message?.type)
      && ((config.users.includes(message.user) || (config.allowTeamThreadReplies && /^[CG][A-Z0-9]+$/.test(message.channel ?? '') && message.thread_ts))
        && !message.bot_id && !message.bot_profile
        || (message.bot_id && config.siblingBotIds?.includes(message.user)))
      && !message.hidden) store.journal(body);
    // Bolt acknowledges events inside processEvent, after the synchronous journal commit.
    return app.processEvent(event);
  }});
}

export async function drainInbox({ store, receive, stopping = () => false, onError = () => {}, now = Date.now }) {
  for (const row of store.db.prepare('SELECT id,body,attempts FROM inbox WHERE handled=0 AND retry_at<=? ORDER BY rowid LIMIT 100').all(now())) {
    if (stopping()) break;
    try {
      const body = JSON.parse(row.body); await receive(body, body.event); store.handled(row.id);
    } catch (error) {
      const delay = Math.max(Number(error.retryAfter ?? 0) * 1000 || 0, Math.min(300_000, 5_000 * 2 ** Math.min(row.attempts, 6)));
      store.db.prepare('UPDATE inbox SET retry_at=?,attempts=attempts+1 WHERE id=?').run(now() + delay, row.id);
      onError(row.id);
    }
  }
}

export function retryableSlack(error) {
  const terminal=new Set(['missing_scope','not_in_channel','channel_not_found','invalid_auth','token_revoked','account_inactive','thread_not_found','message_not_found']);
  return !terminal.has(error?.data?.error);
}

export async function readPages(client, method, args, maxPages=100) {
  const messages=[];let cursor;
  for(let page=0;page<maxPages;page++){
    const result=await client.conversations[method]({...args,limit:100,...(cursor?{cursor}:{})});
    if(!result.ok)throw new Error('Slack history unavailable');
    messages.push(...(result.messages??[]));cursor=result.response_metadata?.next_cursor;
    if(!cursor){if(result.has_more)throw new Error('Incomplete Slack history');return messages;}
  }
  throw new Error('Slack recovery history limit reached; checkpoint retained');
}

// Catch up known channels and activated threads after an outage. Never scan before installation.
export async function catchUp({client,store,team,receive,now=Date.now()}) {
  const since=store.checkpoint('catchup_since');if(!since)return;
  const until=store.checkpoint('catchup_until')||(now/1000).toFixed(6), oldest=String(Math.max(Number(store.checkpoint('recovery_epoch')),Number(since)-60));
  store.checkpoint('catchup_until',until);
  const threads=store.db.prepare('SELECT channel,root FROM threads').all();
  const channels=[...new Set(threads.map(t=>t.channel))];
  for(const channel of channels){
    const key=`scan:${channel}:${since}`;
    if(store.checkpoint(key))continue;
    let messages;
    try{messages=await readPages(client,'history',{channel,oldest,latest:until,inclusive:true});}
    catch(error){if(!retryableSlack(error)){store.checkpoint(key,until);continue;}throw error;}
    const roots=new Set(threads.filter(t=>t.channel===channel).map(t=>t.root));
    for(const m of messages)if(m.reply_count>0)roots.add(m.thread_ts??m.ts);
    const all=[...messages];
    for(const root of roots){try{all.push(...await readPages(client,'replies',{channel,ts:root,oldest,latest:until,inclusive:true}));}catch(error){if(retryableSlack(error))throw error;}}
    const unique=new Map(all.map(m=>[m.ts,m]));
    for(const message of [...unique.values()].sort((a,b)=>Number(a.ts)-Number(b.ts))){
      if(Number(message.ts)<Number(oldest)||Number(message.ts)>Number(until))continue;
      await receive({team_id:team},{...message,channel,type:'message',...(channel.startsWith('D')?{channel_type:'im'}:{})});
    }
    store.checkpoint(key,until);
  }
  store.checkpoint('catchup_since','');
  store.checkpoint('catchup_until','');store.checkpoint('last_online',until);
  store.db.prepare("DELETE FROM checkpoints WHERE key LIKE 'scan:%'").run();
}

// Outbox delivery changes messages only; it never calls the model again.
export async function deliverSavedResult({client,store,event,thread,footer=[]}) {
  const marker=createHash('sha256').update(event.id).digest('hex').slice(0,32);
  const payloads=formatReply(event.result??'');
  let remote;
  for(let part=0;part<payloads.length;part++){
    const payload=payloads[part];if(part===payloads.length-1)payload.blocks.push(...footer);
    const known=store.db.prepare('SELECT ts FROM deliveries WHERE event_id=? AND part=?').get(event.id,part)?.ts ?? (part===0?event.stream_ts:null);
    let ts=known;
    const findDelivery = async () => {
      remote??=await readPages(client,'replies',{channel:thread.channel,ts:thread.root,include_all_metadata:true});
      return remote.find(m=>m.metadata?.event_type==='agent_delivery' && m.metadata.event_payload?.id===marker && Number(m.metadata.event_payload?.part)===part)?.ts;
    };
    if (!ts) ts = await findDelivery();
    if(ts){
      try {
        if (part === 0 && ts === event.stream_ts) {
          try { await client.chat.stopStream({channel:thread.channel,ts}); }
          catch (error) {
            if (!['message_not_in_streaming_state','stream_not_found','message_not_found'].includes(error.data?.error)) throw error;
          }
        }
        await client.chat.update({channel:thread.channel,ts,...payload});
      } catch (error) {
        const code = error.data?.error;
        if (!['block_mismatch','cant_update_message','message_not_found','edit_window_closed'].includes(code)) throw error;
        console.warn(`Slack cannot update saved reply ${event.id}: ${code}. Recovering in the same thread.`);
        // A finalized Slack stream can contain rich-text blocks that cannot be
        // replaced with markdown. Reconcile a previous fallback before posting.
        ts = await findDelivery();
        if (ts === known) throw error;
      }
    }
    if (!ts) {
      const hex=createHash('sha256').update(`${event.id}:${part}`).digest('hex');
      const client_msg_id=`${hex.slice(0,8)}-${hex.slice(8,12)}-4${hex.slice(13,16)}-8${hex.slice(17,20)}-${hex.slice(20,32)}`;
      const sent=await client.chat.postMessage({channel:thread.channel,thread_ts:thread.root,...payload,client_msg_id,
        metadata:{event_type:'agent_delivery',event_payload:{id:marker,part}}});ts=sent.ts;
      if(!ts)throw new Error('Slack did not return a delivery ID');
    }
    store.db.prepare('INSERT INTO deliveries VALUES(?,?,?) ON CONFLICT(event_id,part) DO UPDATE SET ts=excluded.ts').run(event.id,part,ts);
    if(part===payloads.length-1 && footer.length)store.saveStream(event.id,ts);
  }
  store.eventStatus(event.id,'delivered');
  // A status update is advisory. A failure here must not replay a saved answer.
  const status=store.thread(thread.key)?.status==='running'?'processing':event.outcome==='Completed'?'active':'suspended';
  await client.agents?.sessions?.setStatus({channel_id:thread.channel,thread_ts:thread.root,status}).catch(() => {});
}
