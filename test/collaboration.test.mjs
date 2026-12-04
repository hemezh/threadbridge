import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BotSelection } from '../src/bot-selection.mjs';
import { Collaboration, MAX_HANDOFFS } from '../src/collaboration.mjs';
import { Store } from '../src/store.mjs';
import { routeEvent } from '../src/routing.mjs';
import { loadThreadContext } from '../src/context.mjs';
import { journalBeforeAck } from '../src/recovery.mjs';

const event = { type: 'message', user: 'UOWNER', channel: 'C1', ts: '101.000001',
  text: '<@UCLAUDE> <@UCODEX> Investigate the test fixture and review each other.' };
const key = 'T1:C1:101.000001';
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'slack-council-'));
  const a = new BotSelection(path.join(dir, 'routing.sqlite'));
  const b = new BotSelection(path.join(dir, 'routing.sqlite'));
  const claude = new Collaboration(a.db, { team: 'T1', owners: ['UOWNER'], botId: 'UCLAUDE', peerId: 'UCODEX', leadId: 'UCLAUDE', directory: path.join(dir, 'files'), now: () => 100000 });
  const codex = new Collaboration(b.db, { team: 'T1', owners: ['UOWNER'], botId: 'UCODEX', peerId: 'UCLAUDE', leadId: 'UCLAUDE', directory: path.join(dir, 'files'), now: () => 100000 });
  const stores = { UCLAUDE: new Store(path.join(dir, 'claude.sqlite')), UCODEX: new Store(path.join(dir, 'codex.sqlite')) };
  t.after(() => { for (const s of Object.values(stores)) s.close(); a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); });
  const start = () => {
    const normalized = claude.humanEvent(event, 'T1').event;
    assert.equal(codex.humanEvent(event, 'T1').skip, true);
    assert.equal(a.allows({ team: 'T1', expectedTeam: 'T1', allowedUsers: ['UOWNER'], event: normalized, botId: 'UCLAUDE', botIds: ['UCLAUDE', 'UCODEX'] }), true);
    const input = claude.decorate(routeEvent({ team: 'T1', event: normalized, botId: 'UCLAUDE', expectedTeam: 'T1', allowedUsers: ['UOWNER'], fixedProvider: 'claude' }));
    stores.UCLAUDE.accept(input); return input;
  };
  const messages = [{ ...event }]; let ts = 200;
  const clientFor = botId => ({ conversations: { replies: async () => ({ ok: true, messages }) },
    chat: { postMessage: async payload => { const m = { ...payload, thread_ts: payload.thread_ts, user: botId, bot_id: 'B1', ts: `${ts++}.000001` }; messages.push(m); return { ok: true, ts: m.ts }; } } });
  const incoming = [];
  const receive = bot => async (body, e) => {
    const input = bot.peerInput(e, body.team_id, bot.botId === 'UCLAUDE' ? 'claude' : 'codex');
    if (input && stores[bot.botId].accept(input)) incoming.push(input);
  };
  const pump = bot => bot.pump({ client: clientFor(bot.botId), store: stores[bot.botId], receive: receive(bot) });
  return { dir, a, b, claude, codex, stores, start, messages, clientFor, incoming, receive, pump };
}

test('only a fresh owner double tag starts collaboration; normal recipient filters stay intact', t => {
  const f = fixture(t);
  for (const patch of [{ user: 'UTEAM' }, { bot_id: 'BOTHER' }, { hidden: true }, { subtype: 'message_changed' },
    { channel: 'D1' }, { text: '<@UCLAUDE> <@UOTHER> hello' }, { text: event.text + ' <@UOTHER>' }, { text: event.text + ' <!here>' }]) {
    assert.equal(f.claude.humanEvent({ ...event, ...patch }, 'T1'), null);
  }
  assert.equal(f.claude.humanEvent(event, 'TOTHER'), null);
  assert.equal(f.claude.humanEvent({ ...event, ts: '99.0' }, 'T1').skip, true);
  const input = f.start(); assert.equal(input.kind, 'council');
  assert.equal(f.claude.valid(input), true);
  assert.equal(f.claude.current(key).owner, 'UOWNER');
  assert.equal(f.claude.humanEvent({ ...event, ts: '100.5', thread_ts: event.ts }, 'T1').skip, true);
  assert.equal(f.claude.current(key).epoch, event.ts);
  assert.equal(f.a.allows({ team: 'T1', expectedTeam: 'T1', allowedUsers: ['UOWNER'], event: { ...event, ts: '102.0', thread_ts: event.ts, text: 'continue' }, botId: 'UCODEX', botIds: ['UCLAUDE', 'UCODEX'] }), false);
});

test('completed handoff traverses Slack, context and existing queues exactly once, then returns to lead', async t => {
  const f = fixture(t), initial = f.start();
  const result = 'Wrote findings.md.\nHANDOFF: <@UCODEX> Review findings.md and identify missing evidence.';
  f.claude.reserve(initial, result); f.claude.reserve(initial, result);
  assert.equal(f.a.db.prepare('SELECT count(*) n FROM council_handoffs').get().n, 1);
  await f.pump(f.claude); assert.equal(f.messages.length, 1); // source still queued
  f.stores.UCLAUDE.saveResult(initial.id, result, 'Completed', 'delivered');
  await f.pump(f.claude); await f.pump(f.claude); assert.equal(f.messages.length, 2);
  await f.pump(f.codex); await f.pump(f.codex); assert.equal(f.incoming.length, 1);
  const review = f.incoming[0]; assert.equal(review.peerBot, 'UCLAUDE');
  assert.equal(review.user, 'UOWNER'); assert.equal(review.provider, 'codex');
  const context = await loadThreadContext({ client: f.clientFor('UCODEX'), input: review, botId: 'UCODEX' });
  assert.match(context.prompt, /Investigate the test fixture/);
  assert.equal(context.messageCount, 1); // current handoff is not repeated as history
  f.stores.UCODEX.saveSession(key, 'codex-session');
  const response = 'Found missing evidence.\nHANDOFF: <@UCLAUDE> Fix the issue in review.md and present the final report.';
  f.stores.UCODEX.saveResult(review.id, response, 'Completed', 'delivered');
  await f.pump(f.codex); await f.pump(f.claude);
  assert.equal(f.incoming.length, 2); assert.equal(f.incoming[1].peerBot, 'UCODEX');
  assert.equal(f.incoming[1].provider, 'claude');
  assert.equal(f.stores.UCODEX.thread(key).session, 'codex-session');
});

test('bot chatter, unregistered tags, copied tokens, edited tasks, other threads and workspaces never invoke a peer', async t => {
  const f = fixture(t), initial = f.start();
  const result = 'HANDOFF: <@UCODEX> Review the findings.';
  f.stores.UCLAUDE.saveResult(initial.id, result, 'Completed', 'delivered');
  await f.pump(f.claude);
  const e = f.messages.at(-1);
  assert.ok(f.codex.peerInput(e, 'T1', 'codex'));
  for (const patch of [{ user: 'UOTHER' }, { bot_id: undefined }, { ts: '999.0' }, { channel: 'COTHER' },
    { thread_ts: '999.0' }, { text: e.text + ' edited' }, { text: '<@UCODEX> please review this' }, { subtype: 'message_changed' }]) {
    assert.equal(f.codex.peerInput({ ...e, ...patch }, 'T1', 'codex'), null);
  }
  assert.equal(f.codex.peerInput(e, 'TOTHER', 'codex'), null);
  f.codex.owners = ['UNEWOWNER']; assert.equal(f.codex.peerInput(e, 'T1', 'codex'), null);
});

test('ambiguous Slack delivery reconciles without another message or model replay', async t => {
  const f = fixture(t), initial = f.start();
  const result = 'HANDOFF: <@UCODEX> Review findings.';
  f.stores.UCLAUDE.saveResult(initial.id, result, 'Completed', 'delivered');
  const client = f.clientFor('UCLAUDE'), send = client.chat.postMessage;
  client.chat.postMessage = async payload => { await send(payload); throw new Error('connection dropped after send'); };
  await assert.rejects(f.claude.pump({ client, store: f.stores.UCLAUDE, receive: f.receive(f.claude) }), /connection dropped/);
  await f.pump(f.claude); await f.pump(f.codex);
  assert.equal(f.messages.length, 2); assert.equal(f.incoming.length, 1);
});

test('Stop is shared and durable; delayed events cannot reactivate it; a new owner double tag can', async t => {
  const f = fixture(t), initial = f.start();
  f.stores.UCLAUDE.saveResult(initial.id, 'HANDOFF: <@UCODEX> Review.', 'Completed', 'delivered');
  await f.pump(f.claude); const e = f.messages.at(-1);
  f.codex.stop(key);
  assert.equal(f.claude.valid(initial), false);
  assert.equal(f.codex.peerInput(e, 'T1', 'codex'), null);
  f.claude.humanEvent(event, 'T1'); assert.equal(f.claude.current(key).stopped, 1);
  await f.pump(f.codex); assert.equal(f.incoming.length, 0);
  f.claude.humanEvent({ ...event, thread_ts: event.ts, ts: '301.0' }, 'T1');
  assert.equal(f.claude.current(key).stopped, 0); assert.equal(f.claude.valid(initial), false);
  assert.equal(f.codex.peerInput(e, 'T1', 'codex'), null);
});

test('global handoff budget is atomic across both listeners and generation scoped', t => {
  const f = fixture(t), initial = f.start();
  for (let n = 0; n < MAX_HANDOFFS; n++) {
    const bot = n % 2 ? f.codex : f.claude;
    assert.equal(bot.reserve({ ...initial, id: `event-${n}` }, `HANDOFF: <@${bot.peerId}> Review round ${n}.`), undefined);
  }
  assert.match(f.claude.reserve({ ...initial, id: 'over-limit' }, 'HANDOFF: <@UCODEX> Again.'), /limit reached/);
  assert.equal(f.a.db.prepare('SELECT count(*) n FROM council_handoffs').get().n, MAX_HANDOFFS);
  f.claude.humanEvent({ ...event, thread_ts: event.ts, ts: '301.0' }, 'T1');
  f.claude.reserve({ ...initial, id: 'new', councilEpoch: '301.0' }, 'HANDOFF: <@UCODEX> New round.');
  assert.equal(f.a.db.prepare('SELECT count(*) n FROM council_handoffs').get().n, MAX_HANDOFFS + 1);
});

test('Stop aborts active council work and cancels queued handoffs on both bots, leaving unrelated work alone', t => {
  const f = fixture(t), initial = f.start();
  const peer = { ...initial, id: 'peer', peerBot: 'UCLAUDE' };
  f.stores.UCODEX.accept(peer);
  const controllers = [new AbortController(), new AbortController(), new AbortController()];
  for (const [n, bot] of [f.claude, f.codex].entries()) {
    const store = f.stores[bot.botId], input = n ? peer : initial;
    store.eventStatus(input.id, 'running');
    store.accept({ ...input, id: 'queued' });
    store.accept({ ...input, id: 'unrelated', kind: undefined, key: 'T1:COTHER:1.0' });
  }
  f.claude.stop(key);
  for (const [n, bot] of [f.claude, f.codex].entries()) {
    const store = f.stores[bot.botId], waiting = new Map([['queued', {}]]);
    bot.cancelRevoked({ store, waiting, active: new Map([[key, controllers[n]], ['T1:COTHER:1.0', controllers[2]]]) });
    assert.equal(controllers[n].signal.aborted, true);
    assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get('queued').status, 'cancelled');
    assert.equal(waiting.size, 0);
    assert.equal(store.db.prepare('SELECT status FROM events WHERE id=?').get('unrelated').status, 'queued');
  }
  assert.equal(controllers[2].signal.aborted, false);
});

test('handoffs cannot invoke owner-only controls; ordinary answers and partial/mid-answer mentions do not dispatch', t => {
  const f = fixture(t), initial = f.start();
  for (const result of ['Done.', 'HANDOFF: <@UOTHER> Review.', 'HANDOFF: <@UCODEX> !stop',
    'HANDOFF: <@UCODEX> /compact', 'HANDOFF: <@UCODEX> Review.\nMore output.', 'Ask <@UCODEX> to review this.']) f.claude.reserve(initial, result);
  assert.equal(f.a.db.prepare('SELECT count(*) n FROM council_handoffs').get().n, 0);
});

test('known peer messages are journaled before acknowledgement; unrelated bots are ignored', async t => {
  const f = fixture(t), receiver = { init(app) { this.app = app; } };
  journalBeforeAck(receiver, f.stores.UCLAUDE, { team: 'T1', users: ['UOWNER'], siblingBotIds: ['UCODEX'] });
  receiver.init({ processEvent: async () => {} });
  await receiver.app.processEvent({ body: { team_id: 'T1', event_id: 'peer', event: { ...event, bot_id: 'B1', user: 'UCODEX' } } });
  await receiver.app.processEvent({ body: { team_id: 'T1', event_id: 'other', event: { ...event, bot_id: 'B2', user: 'UOTHER' } } });
  assert.equal(f.stores.UCLAUDE.db.prepare('SELECT count(*) n FROM inbox').get().n, 1);
});
