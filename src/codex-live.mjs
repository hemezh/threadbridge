// One stdio app-server connection owns one Slack turn, including all corrections.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
const items = (text, images) => [{ type: 'text', text, text_elements: [] }, ...images.map(i => ({type:'localImage', path:i.path}))];

export async function runCodexLive({ config, env, instructions, session, prompt, images, additionalDirs = [], signal,
  onSession, onProgress, onText, onSpawn, onExit, onReady }) {
  signal?.throwIfAborted();
  const child = spawn(config.codexBin, ['app-server','--listen','stdio://'], {
    cwd:config.projectDir, env, detached:true, stdio:['pipe','pipe','ignore'],
  });
  let threadId, turnId, finalText='', seq=0, finished=false, failure;
  const completion = Promise.withResolvers(), closed = Promise.withResolvers(), pending=new Map();
  completion.promise.catch(()=>{});
  const write = packet => child.stdin.write(JSON.stringify(packet)+'\n');
  function request(method, params) {
    if (failure) return Promise.reject(failure);
    const id=++seq, call=Promise.withResolvers();
    pending.set(id,call);
    try { write({id,method,params}); } catch(e) { pending.delete(id);call.reject(e); }
    return call.promise;
  }
  function fail(error) {
    failure ??= error;
    finished=true;
    for (const p of pending.values()) p.reject(error);
    pending.clear(); completion.reject(error);
  }
  const abort=()=>fail(new Error('Codex turn interrupted.'));
  signal?.addEventListener('abort',abort,{once:true});
  child.on('error',fail);
  child.stdin.on('error',fail);
  child.once('close',()=>{fail(new Error('Codex connection closed.'));closed.resolve();});
  child.once('spawn',()=>{try{onSpawn?.(child.pid);}catch(e){fail(e);}});
  const lines=createInterface({input:child.stdout});
  lines.on('line', line=>{
    try {
      const event=JSON.parse(line), a=event.params;
      if (event.method && event.id!=null) {
        // The Slack client has no interactive approval UI.
        write({id:event.id,error:{code:-32601,message:'Interactive request unavailable in Slack.'}});return;
      }
      if (event.id!=null) {
        const p=pending.get(event.id); pending.delete(event.id);
        if(event.error) p?.reject(Object.assign(new Error('Codex request rejected.'),{rpcError:event.error}));
        else p?.resolve(event.result);
        return;
      }
      if (!threadId || a?.threadId!==threadId || (turnId && (a.turnId ?? a.turn?.id)!==turnId)) return;
      if (event.method==='item/started' && a.item.type==='commandExecution') onProgress?.('Running a local command.');
      if (event.method==='item/agentMessage/delta') onText?.(a.delta);
      if (event.method==='item/completed' && a.item.type==='agentMessage') { finalText=a.item.text;onText?.('\n\n'); }
      if (event.method==='turn/completed') {
        finished=true;
        if(a.turn.status==='completed') completion.resolve();
        else completion.reject(new Error('Codex turn '+a.turn.status+'. Your session was retained.'));
      }
    }catch(e){fail(e);}
  });
  const startup=setTimeout(()=>fail(new Error('Codex app server did not start the turn.')),90000);
  const timeout=config.timeoutMs>0 ? setTimeout(abort,config.timeoutMs) : null;
  try {
    await request('initialize',{clientInfo:{name:'slack_agent',version:'1'}});
    write({method:'initialized'});
    const spec={...(config.codexModel ? {model:config.codexModel} : {}),cwd:config.projectDir,developerInstructions:instructions,
      ...(config.sandbox && config.sandbox!=='inherit'?{sandbox:config.sandbox}:{})};
    const opened=await request(session?'thread/resume':'thread/start',{...spec,...(session?{threadId:session}:{})});
    threadId=opened.thread.id;
    if(session && session!==threadId) throw new Error('Codex resumed a different thread.');
    onSession(threadId);
    // Preserve the granted policy and add only this turn's artifact directories.
    const policy = opened.sandbox;
    const outputPolicy = config.sandbox === 'workspace-write' && additionalDirs.length && policy?.type === 'workspaceWrite'
      ? { sandboxPolicy: { ...policy, writableRoots: [...new Set([...policy.writableRoots, ...additionalDirs])] } }
      : {};
    turnId=(await request('turn/start',{threadId,input:items(prompt,images),...outputPolicy})).turn.id;
    clearTimeout(startup);
    onReady(async ({text,images,id},claim)=>{
      if(finished || signal?.aborted || !claim()) return 'late';
      try {
        const ack=await request('turn/steer',{threadId,expectedTurnId:turnId,clientUserMessageId:id,input:items(text,images)});
        return ack.turnId===turnId?'accepted':'uncertain';
      }catch(e){return /no active turn|expected turn.*mismatch/i.test(e.rpcError?.message ?? '')?'late':'uncertain';}
    }, opened.thread.path);
    await completion.promise;
    return {session:threadId,text:finalText || '(The agent returned no text.)'};
  } finally {
    finished=true;clearTimeout(startup);clearTimeout(timeout);signal?.removeEventListener('abort',abort);
    child.stdin.end();
    // Only this dedicated connection and its children are stopped.
    const kill=sig=>{try{process.kill(-child.pid,sig);}catch{}};
    if(signal?.aborted || !finalText) kill('SIGTERM');
    const timer=setTimeout(()=>kill('SIGKILL'),2500);
    await closed.promise; clearTimeout(timer);lines.close();onExit?.();
  }
}
