import { Steering } from './steering.mjs';
import { App, SocketModeReceiver } from '@slack/bolt';
import { mkdirSync, realpathSync, chmodSync, writeFileSync, renameSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { Store } from './store.mjs';
import { isDirectMessage, routeEvent } from './routing.mjs';
import { runAgent } from './runner.mjs';
import { prepareFiles, uploadOutputs } from './files.mjs';
import { loadThreadContext } from './context.mjs';
import { createNativeProgress, authorizedStop } from './native-progress.mjs';
import { formatReply } from './formatting.mjs';
import { ThreadScheduler } from './scheduler.mjs';
import { BotSelection } from './bot-selection.mjs';
import { validateClaudeAccount } from './claude-account.mjs';
import { journalBeforeAck, drainInbox, catchUp, deliverSavedResult } from './recovery.mjs';
import { processIdentity, stopOrphanRunners } from './process-identity.mjs';
import { authorizedThreadUsers, authorizedQueuedUsers, configureThreadSharing, requesterIdentity } from './thread-participation.mjs';
import { prepareTurnBatch } from './turn-batching.mjs';
import { nativeCommandRequest } from './native-commands.mjs';
import { Collaboration } from './collaboration.mjs';

process.umask(0o077);
if (!process.env.PROJECT_DIR || !path.isAbsolute(process.env.PROJECT_DIR)) throw new Error('Set PROJECT_DIR to an explicit absolute project path.');
const config = {
  team: process.env.SLACK_TEAM_ID,
  users: (process.env.SLACK_ALLOWED_USERS ?? '').split(',').map(x => x.trim()).filter(Boolean),
  projectDir: realpathSync(process.env.PROJECT_DIR ?? '..'),
  codexBin: process.env.CODEX_BIN ?? 'codex', claudeBin: process.env.CLAUDE_BIN ?? 'claude',
  sandbox: process.env.CODEX_SANDBOX ?? 'workspace-write',
  defaultProvider: process.env.DEFAULT_PROVIDER ?? 'claude',
  fixedProvider: process.env.FIXED_PROVIDER || undefined,
  siblingBotIds: (process.env.SLACK_SIBLING_BOT_IDS ?? '').split(',').filter(Boolean),
  allowTeamThreadReplies: process.env.ALLOW_TEAM_THREAD_REPLIES === 'true',
  codexModel: process.env.CODEX_MODEL || undefined,
  claudeModel: process.env.CLAUDE_MODEL || undefined,
  claudeEffort: process.env.CLAUDE_EFFORT || undefined,
  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR || undefined,
  claudeExpectedEmail: process.env.CLAUDE_EXPECTED_EMAIL || undefined,
  concurrency: Number(process.env.MAX_CONCURRENT_THREADS ?? 3),
  channelContextMessages: Number(process.env.CHANNEL_CONTEXT_MESSAGES ?? 0),
  timeoutMs: Number(process.env.AGENT_TIMEOUT_MINUTES ?? 0) * 60_000,
};
validateClaudeAccount(config);
if (!Number.isInteger(config.channelContextMessages) || config.channelContextMessages < 0 || config.channelContextMessages > 30)
  throw new Error('CHANNEL_CONTEXT_MESSAGES must be an integer between 0 and 30.');
if ((config.team && !/^T[A-Z0-9]+$/.test(config.team)) || !config.users.length || config.users.some(x => !/^U[A-Z0-9]+$/.test(x))) {
  throw new Error('Set SLACK_TEAM_ID and explicit SLACK_ALLOWED_USERS.');
}
if (!['inherit', 'read-only', 'workspace-write'].includes(config.sandbox)) throw new Error('Unsupported sandbox');
if (!['claude', 'codex'].includes(config.defaultProvider)) throw new Error('Unsupported default provider');
if (config.fixedProvider && !['claude', 'codex'].includes(config.fixedProvider)) throw new Error('Unsupported fixed provider');
if (config.claudeEffort && !['low', 'medium', 'high', 'xhigh', 'max'].includes(config.claudeEffort)) throw new Error('Unsupported Claude effort');
if (!Number.isSafeInteger(config.concurrency) || config.concurrency < 1) throw new Error('MAX_CONCURRENT_THREADS must be a positive integer.');
if (!Number.isFinite(config.timeoutMs) || config.timeoutMs < 0) throw new Error('AGENT_TIMEOUT_MINUTES must be nonnegative; 0 disables the cutoff');
if (!process.env.SLACK_BOT_TOKEN?.startsWith('xoxb-') || !process.env.SLACK_APP_TOKEN?.startsWith('xapp-')) {
  throw new Error('Set both Slack tokens in your private profile before starting.');
}
if (!path.isAbsolute(process.env.STATE_DIR ?? '')) throw new Error('Set STATE_DIR to an absolute private directory.');
const stateDir = process.env.STATE_DIR;
mkdirSync(stateDir, { recursive: true, mode: 0o700 }); chmodSync(stateDir, 0o700);
// OS releases the exclusive lock if the daemon crashes.
const lease = new DatabaseSync(path.join(stateDir, 'daemon-lock.sqlite'));
try { lease.exec('BEGIN EXCLUSIVE'); } catch { throw new Error('A bot already uses this state directory.'); }
const store = new Store(path.join(stateDir, 'bridge.sqlite'));
const receiver = new SocketModeReceiver({appToken:process.env.SLACK_APP_TOKEN,autoReconnectEnabled:true});
journalBeforeAck(receiver,store,config);
const app = new App({ token: process.env.SLACK_BOT_TOKEN, receiver,
  clientOptions: { retryConfig: { retries: 0 }, timeout: 15_000 } });
const auth = await app.client.auth.test();
if (config.team && auth.team_id !== config.team) throw new Error('Bot token belongs to a different Slack workspace.');
config.team = auth.team_id;
const botId = auth.user_id;
config.botId = botId;
const binding = JSON.stringify([config.team, botId, config.projectDir]);
if (store.checkpoint('binding') && store.checkpoint('binding') !== binding)
  throw new Error('This state directory belongs to a different Slack app, workspace, or project. Use a separate profile.');
store.checkpoint('binding', binding);
configureThreadSharing({ store, enabled: config.allowTeamThreadReplies });
await stopOrphanRunners(store);
store.recover();
const steering = new Steering(store);
await steering.recover();

const siblingBotIds = (process.env.SLACK_SIBLING_BOT_IDS ?? '').split(',').filter(Boolean);
if (siblingBotIds.some(id => !/^U[A-Z0-9]+$/.test(id))) throw new Error('Invalid sibling bot ID');
if (siblingBotIds.includes(botId)) throw new Error('Loaded the other bot credentials; refusing to start a duplicate listener');
let selection;
let collaboration;
if (siblingBotIds.length) {
  if (!config.fixedProvider || !path.isAbsolute(process.env.BOT_ROUTING_DIR ?? '')) throw new Error('Separate bots require FIXED_PROVIDER and absolute BOT_ROUTING_DIR');
  mkdirSync(process.env.BOT_ROUTING_DIR, { recursive: true, mode: 0o700 });
  selection = new BotSelection(path.join(process.env.BOT_ROUTING_DIR, 'selections.sqlite'));
  // Preserve the original provider of existing threads on first migration.
  for (const thread of store.db.prepare('SELECT key,root FROM threads WHERE provider=?').all(config.fixedProvider)) {
    for (const user of config.users) selection.select(thread.key, user, thread.root, botId);
  }
  if (siblingBotIds.length === 1) collaboration = new Collaboration(selection.db, {
    team: config.team, owners: config.users, botId, peerId: siblingBotIds[0],
    leadId: config.fixedProvider === 'claude' ? botId : siblingBotIds[0],
    directory: path.join(process.env.BOT_ROUTING_DIR, 'council-artifacts'),
  });
}
for (const previous of store.db.prepare("SELECT * FROM events WHERE status='interrupted'").all()) {
  store.saveResult(previous.id,'The local runner restarted while this request was in progress. Your session was retained if it had started. Reply in this thread to continue; the interrupted task was not automatically repeated.','Interrupted');
}
const scheduler = new ThreadScheduler(config.concurrency);
let stopping = false;
const active = new Map();
const cancelled = new Set();
const waiting = new Map();
const scheduled = new Set();

async function reply(input, text) {
  for (const payload of formatReply(text)) {
    await app.client.chat.postMessage({ channel: input.channel, thread_ts: input.root,
      ...payload });
  }
}

async function execute(input) {
  if (stopping) return;
  if (store.db.prepare('SELECT status FROM events WHERE id=?').get(input.id)?.status !== 'queued') {
    waiting.delete(input.id); cancelled.delete(input.id); return;
  }
  if (cancelled.delete(input.id)) { store.eventStatus(input.id, 'cancelled'); await input.progress?.finish('Cancelled'); return; }
  // Claude already has the completed turn in its session while Slack retries delivery.
  if (store.db.prepare("SELECT 1 FROM events WHERE thread_key=? AND rowid<(SELECT rowid FROM events WHERE id=?) AND status IN ('queued','running','result_ready')").get(input.key,input.id)) {
    store.db.prepare("UPDATE events SET retry_at=? WHERE id=?").run(Date.now()+5_000,input.id);return;
  }
  const prepared = await prepareTurnBatch({ store, input, stopping: () => stopping,
    authorize: async candidate => {
      if (candidate.kind === 'council' && !collaboration?.valid(candidate)) throw new Error('This collaboration was stopped or replaced. No agent was started.');
      if (candidate.kind === 'compact' && !config.users.includes(candidate.user)) throw new Error('Only the configured owner can compact this chat.');
      if (!config.users.includes(candidate.user) && !await authorizedQueuedUsers({ input: candidate, config, store,
        client: app.client, botId, existing: store.thread(candidate.key) })) {
        throw new Error('Teammate access is no longer active for this request. It was not started.');
      }
    } });
  if (stopping) return;
  waiting.delete(input.id);
  if (!prepared) { cancelled.delete(input.id); return; }
  input = prepared.input;
  for (const source of input.sourceInputs ?? []) if (source.id !== input.id) waiting.delete(source.id);
  input.progress = progressFor(input);
  const current = store.thread(input.key);
  const controller = new AbortController(); active.set(input.key, controller);
  store.status(input.key, 'running'); store.eventStatus(input.id, 'running');
  let closeSteering;
  let text, outcome = 'Completed';
  let attachments, resultReceived = false, agentStarted = false;
  try {
    if (prepared.error) throw prepared.error;
    const compact = input.kind === 'compact';
    if (compact && !current.session) throw new Error('There is no saved Claude chat to compact yet. Start a normal conversation first.');
    await input.progress?.update(compact ? 'Compacting' : 'Reading thread', compact ? 'Summarizing the saved Claude chat.' : '').catch(()=>{});
    // The native compaction command must reach the CLI verbatim.
    const context = compact
      ? { prompt: input.text, messageCount: 0, channelMessageCount: 0, fileReferences: [] }
      : await loadThreadContext({ client: app.client, input, botId, channelContextMessages: config.channelContextMessages });
    if (controller.signal.aborted) throw new Error('Stopped before starting the agent.');
    if (!compact) {
      attachments = await prepareFiles({ client: app.client, token: process.env.SLACK_BOT_TOKEN, stateDir, input,
        references: context.fileReferences, signal: controller.signal, onProgress: detail => input.progress?.activity(detail) });
      await input.progress?.update('Working', `Loaded ${context.messageCount} thread and ${context.channelMessageCount} recent channel messages.`).catch(()=>{});
    }
    agentStarted = true;
    const collaborationDir = collaboration?.artifactDir(input);
    const result = await runAgent({ provider: current.provider, session: current.session,
      prompt: compact ? input.text : `${collaboration?.instructions(input, collaborationDir) ?? ""}${requesterIdentity(input, config.users)}Other Slack threads may be running concurrently. For any code changes in a Git repository, create or reuse a dedicated git worktree for this bot and thread (${botId}-${input.channel}-${input.root}) and work there. Do not modify the shared repository checkout or another thread's worktree. Read-only investigation may use the shared project files. Report any created worktree paths in your result.\n\n${context.prompt}\n\n${attachments.prompt}`, config, signal: controller.signal, outputDir: attachments?.outputDir, incomingDir: attachments?.incomingDir, collaborationDir, images: attachments?.images ?? [],
      ...(compact ? { nativeCommand: input.text } : {}),
      ...((!input.kind || input.kind==='council') ? {onReady: (send,transcript) => {
        closeSteering=steering.open(input,send,async next=>{
          if (!config.users.includes(next.user) && !await authorizedQueuedUsers({input:next,config,store,client:app.client,botId,existing:current}))
            throw new Error('Thread access changed.');
          const context=await loadThreadContext({client:app.client,input:next,botId,channelContextMessages:config.channelContextMessages});
          const refs=context.fileReferences.filter(ref=>ref.origin==='current');
          const files=refs.length ? await prepareFiles({client:app.client,token:process.env.SLACK_BOT_TOKEN,stateDir,input:next,
            references:refs, signal:controller.signal, existingOutputDir:attachments.outputDir}) : null;
          return {text:requesterIdentity(next,config.users)+context.prompt+(files?'\n'+files.prompt:''),images:files?.images ?? []};
        },detail=>{void input.progress?.update('Working',detail).catch(()=>{});},()=>!controller.signal.aborted &&
          (input.kind!=='council' || collaboration?.valid(input)),transcript);
      }} : {}),
      onProgress: detail => input.progress?.activity(detail),
      onText: delta => input.progress?.text(delta),
      onSpawn: pid => {
        const identity=processIdentity(pid);if(!identity)throw new Error('Could not record runner identity');
        store.db.prepare('UPDATE events SET runner_pid=?,runner_started=? WHERE id=?').run(pid,identity,input.id);
      },
      onExit: () => store.db.prepare('UPDATE events SET runner_pid=NULL,runner_started=NULL WHERE id=?').run(input.id),
      onSession: id => store.saveSession(input.key, id) });
    text = result.text; resultReceived = true;
    store.saveResult(input.id,text,'Completed','result_ready');
    const limitNotice = collaboration?.reserve(input, text);
    if (limitNotice) text += `\n\n${limitNotice}`;
    const uploaded = attachments ? await uploadOutputs({ client: app.client, outputDir: attachments.outputDir, input, signal: controller.signal,
      onProgress: detail => input.progress?.activity(detail) }) : [];
    if (uploaded.length) {
      const notice = `\n\nAttached ${uploaded.length} file(s) to this thread: ${uploaded.map(file => file.name).join(', ')}.`;
      text += notice; input.progress?.text(notice);
    }
    store.status(input.key, 'idle');
  } catch (error) {
    if (error.code === 'CLAUDE_AUTH_CHECK_UNAVAILABLE' && !controller.signal.aborted &&
        store.db.prepare('SELECT attempts FROM events WHERE id=?').get(input.id).attempts < 2) {
      // This error can only be raised before the model subprocess is spawned.
      store.status(input.key, 'idle');
      store.retry(input.id, 'queued', Date.now(), 30_000);
      await input.progress?.finish('Retry queued', 'Claude’s login check is temporarily unavailable. I’ll retry this request automatically.').catch(() => {});
      return;
    }
    if (!agentStarted && error.retryable && !controller.signal.aborted) {
      store.status(input.key,'idle');store.retry(input.id,'queued');
      await input.progress?.finish('Waiting for Slack connection').catch(()=>{});return;
    }
    outcome = controller.signal.aborted ? 'Stopped' : 'Failed';
    if (text) { input.progress?.text(`\n\n${error.message}`); text += `\n\n${error.message}`; }
    else text = error.message;
    store.status(input.key, 'failed');
    // Never log raw model output, prompts, tokens or potentially sensitive stderr.
    console.error(`Runner failed: ${current.provider}; event ${input.id}`);
  } finally { closeSteering?.(); active.delete(input.key); }
  if (attachments?.warnings.length) {
    const notice = `\n\nAttachment notice: ${attachments.warnings.join(' ')}`;
    // finish() adds the final text when no agent response has streamed.
    if (resultReceived) input.progress?.text(notice);
    text += notice;
  }
  store.saveResult(input.id,text,outcome);
  try {
    await input.progress.finish(outcome, text); store.eventStatus(input.id, 'delivered');
  }
  catch { store.retry(input.id,'sending'); console.error(`Slack delivery queued for retry: ${input.id}`); }
}

function progressFor(input) {
  return createNativeProgress({ client: app.client,
    input: { ...input, text: input.sourceInputs?.[0].text ?? input.text }, team: config.team, workspaceName: auth.team,
    onStream: ts => store.saveStream(input.id, ts),
    onError: error => {
      const rawCode = error.data?.error ?? error.code;
      const code = typeof rawCode === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(rawCode) ? rawCode : 'unknown';
      console.error(`Slack progress delivery failed: ${input.id}; ${code}`);
    } });
}

function enqueue(input) {
  if (!stopping) steering.wake(input.key);
  if(stopping || scheduled.has(input.id))return;
  scheduled.add(input.id);
  waiting.set(input.id, input);
  void scheduler.enqueue(input.key, () => execute(input)).catch(() => console.error(`Processing failed: ${input.id}`)).finally(()=>scheduled.delete(input.id));
}

async function cancelThread(key) {
  collaboration?.stop(key);
  active.get(key)?.abort();
  for(const row of store.db.prepare("SELECT id FROM events WHERE thread_key=? AND status='queued'").all(key)){
    cancelled.add(row.id);store.eventStatus(row.id,'cancelled');
  }
  for (const [id, pending] of waiting) if (pending.key === key) {
    cancelled.add(id); waiting.delete(id); store.eventStatus(id, 'cancelled');
    await pending.progress?.finish('Cancelled');
  }
}

async function receive(body, event) {
  if (stopping) return;
  const peerInput = collaboration?.peerInput(event, body.team_id, config.fixedProvider);
  const dual = peerInput ? null : collaboration?.humanEvent(event, body.team_id);
  if (dual?.skip) return;
  event = dual?.event ?? event;
  const key = `${body.team_id}:${event.channel}:${event.thread_ts ?? event.ts}`;
  const existing = store.thread(key);
  const allowedUsers = peerInput ? config.users : await authorizedThreadUsers({ team: body.team_id, event, config, store, client: app.client, botId, existing });
  if (!allowedUsers) return;
  if (!peerInput && selection && !isDirectMessage(event) && !selection.allows({ team: body.team_id, expectedTeam: config.team, allowedUsers,
    sharedThread: config.allowTeamThreadReplies, event, botId, botIds: [botId, ...siblingBotIds] })) return;
  let input = peerInput ?? routeEvent({ team: body.team_id, event, botId, expectedTeam: config.team,
    allowedUsers, existing, defaultProvider: config.defaultProvider, fixedProvider: config.fixedProvider });
  if (!input) return;
  if (!peerInput) input = nativeCommandRequest(input, config.users);
  if (!input.error && !input.kind && !input.text.startsWith('!')) input = collaboration?.decorate(input) ?? input;
  if (!config.users.includes(input.user) && ['!stop', '!status'].includes(input.text)) {
    input.error = 'Only the configured owner can use !stop and !status. You can ask questions in this thread.';
  }
  if (input.error) {
    // These messages can arrive as both message and app_mention events.
    const rejected = { key, id: `${body.team_id}:${event.channel}:${event.ts}`, channel: event.channel,
      root: event.thread_ts ?? event.ts, provider: existing?.provider ?? config.fixedProvider ?? config.defaultProvider, text: event.text };
    if (store.acceptControl(`rejected:${rejected.id}`)) await reply(rejected, input.error);
    return;
  }
  const control = !peerInput && ['!stop', '!status'].includes(input.text);
  // A crash during a control operation must never enqueue it as model input.
  if (!store.accept(input, control ? 'running' : 'queued')) return;
  if (input.kind === 'council') console.log(`Collaboration turn queued: ${input.id}; peer=${input.peerBot ?? 'owner'}`);
  if (!peerInput && input.text === '!stop') {
    await cancelThread(input.key);
    store.saveResult(input.id, 'Stop requested. Queued requests in this thread were cancelled.'); return;
  }
  if (!peerInput && input.text === '!status') {
    const current = store.thread(input.key);
    const last = store.db.prepare("SELECT result FROM events WHERE thread_key=? AND result IS NOT NULL ORDER BY rowid DESC LIMIT 1").get(input.key);
    store.saveResult(input.id, `${current.provider}: ${current.status}\nSession: ${current.session ?? 'not started'}\nProject: ${config.projectDir}`
      + (last?.result ? `\n\nLatest result:\n${last.result}` : ''));
    return;
  }
  // Replies in one thread are serialized; independent threads run concurrently.
  enqueue(input);
}
app.event('app_mention', async ({ body, event }) => { await receive(body, event); if(!stopping)store.handled(body.event_id); });
app.event('message', async ({ body, event }) => { await receive(body, event); if(!stopping)store.handled(body.event_id); });
app.event('agent_session_stopped', async ({ body, event }) => {
  const key = authorizedStop({ body, event, team: config.team, users: config.users, store });
  if (!key) return;
  const controlId = body.event_id ?? event.event_ts;
  if (!controlId || !store.acceptControl(`${config.team}:${controlId}`)) return;
  await cancelThread(key);
  console.log(`Native stop accepted: ${key}`);
});
app.error(async () => { console.error('Slack event handler failed; inspect configuration and connection.'); });
let connected=false, pumping=false, catchupRetryAt=0;
const recoveryEpoch=(Date.now()/1000).toFixed(6);
if(!store.checkpoint('recovery_epoch'))store.checkpoint('recovery_epoch',recoveryEpoch);
if(store.checkpoint('last_online') && !store.checkpoint('catchup_since'))store.checkpoint('catchup_since',store.checkpoint('last_online'));
function noteDisconnected(){
  connected=false;
  if(!store.checkpoint('catchup_since'))store.checkpoint('catchup_since',store.checkpoint('last_online')??recoveryEpoch);
}
receiver.client.on('connected',()=>{connected=true;void pumpRecovery();});
receiver.client.on('disconnected',noteDisconnected);
receiver.client.on('reconnecting',noteDisconnected);
async function pumpRecovery(){
  if(stopping||pumping)return;pumping=true;
  try{
    // A Stop on either bot cancels both sides, including work already running.
    collaboration?.cancelRevoked({ store, active, waiting });
    await drainInbox({ store, receive, stopping: () => stopping,
      onError: () => console.warn('Incoming request verification delayed; event retained for retry.') });
    for(const row of store.db.prepare("SELECT * FROM events WHERE status='queued' AND retry_at<=? ORDER BY rowid").all(Date.now())){
      if(!row.input_json || !JSON.parse(row.input_json).user){store.saveResult(row.id,'This queued request predates durable recovery. Reply in the thread to continue.','Interrupted');continue;}
      enqueue(JSON.parse(row.input_json));
    }
    for(const event of store.db.prepare("SELECT * FROM events WHERE status='sending' AND result IS NOT NULL AND retry_at<=? ORDER BY rowid").all(Date.now())){
      if(stopping)break;if(scheduled.has(event.id))continue;
      const thread=store.thread(event.thread_key);
      try{await deliverSavedResult({client:app.client,store,event,thread});}
      catch (error) {
        const rawCode = error.data?.error ?? error.code;
        const code = typeof rawCode === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(rawCode) ? rawCode : 'unknown';
        console.warn(`Slack saved reply delivery failed: ${event.id}; ${code}`);
        store.retry(event.id,'sending',Date.now(),Number(error.retryAfter??0)*1000);
      }
    }
    await collaboration?.pump({ client: app.client, store, receive, stopping: () => stopping });
    if(connected && store.checkpoint('catchup_since') && Date.now()>=catchupRetryAt){
      try{await catchUp({client:app.client,store,team:config.team,receive:async(...args)=>{
        if(stopping)throw new Error('Draining; preserve catch-up checkpoint');
        await receive(...args);
      }});}
      catch{catchupRetryAt=Date.now()+60_000;console.error('Slack catch-up delayed; checkpoint retained');}
    }
  }catch{console.error('Recovery delayed; durable requests retained');}
  finally{pumping=false;}
}
function heartbeat(){
  if(connected && !store.checkpoint('catchup_since'))store.checkpoint('last_online',(Date.now()/1000).toFixed(6));
  const temporary=path.join(stateDir,`health.${process.pid}.tmp`);
  writeFileSync(temporary,JSON.stringify({pid:process.pid,connected,updatedAt:Date.now(),active:active.size,queued:waiting.size,stopping}),{mode:0o600});
  renameSync(temporary,path.join(stateDir,'health.json'));
}
const recoveryTimer=setInterval(()=>{void pumpRecovery();},5_000);
const heartbeatTimer=setInterval(heartbeat,10_000);
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(recoveryTimer);clearInterval(heartbeatTimer);heartbeat();
  await app.stop();
  await scheduler.idle();
  while(pumping)await new Promise(resolve=>setTimeout(resolve,100));
  selection?.close(); store.close(); lease.close(); process.exit(0);
}
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
process.once('SIGUSR1', () => { void stop(); });
await app.start();
heartbeat();void pumpRecovery();
console.log(`Threadbridge connected as ${botId} in workspace ${config.team}.`);
