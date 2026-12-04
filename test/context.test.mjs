import test from 'node:test';
import assert from 'node:assert/strict';
import { loadThreadContext } from '../src/context.mjs';

const input = { id: 'T1:C1:12.0', channel: 'C1', root: '12.0', text: 'Review' };
const parent = { ts: input.root, user: 'U1', files: [{id: 'F1'}] };
const earlier = { ts: '11.0', user: 'U2', files: [{id: 'F2'}] };

test('only explicit channel context includes earlier messages and their files', async () => {
  let historyCalls = 0;
  const client = { conversations: {
    replies: async () => ({ok: true, messages: [parent]}),
    history: async ({limit}) => {
      assert.equal(limit, 2);
      historyCalls++;
      return {ok: true, messages: [earlier]};
    },
  } };
  const args = {client, input, botId: 'UBOT'};
  const normal = await loadThreadContext(args);
  assert.equal(historyCalls, 0);
  assert.deepEqual(normal.fileReferences.map(r => r.file.id), ['F1']);
  const optedIn = await loadThreadContext({...args, channelContextMessages: 2});
  assert.equal(historyCalls, 1);
  assert.deepEqual(optedIn.fileReferences.map(r => r.file.id), ['F1','F2']);
  await loadThreadContext({...args, input: {...input, channel: 'D1'}, channelContextMessages: 2});
  assert.equal(historyCalls, 1);
});

test('ordinary channel chatter is never retained in the inbox', async () => {
  const { journalBeforeAck } = await import('../src/recovery.mjs');
  let records = 0;
  const receiver = {init(app) {this.app = app;}};
  journalBeforeAck(receiver, {journal() {records++;}}, {team: 'T1', users: ['U1'], botId: 'UBOT'});
  receiver.init({processEvent() {}});
  const send = (text) => receiver.app.processEvent({body: {team_id: 'T1',
    event: {type: 'message', channel: 'C1', user: 'U1', text}}});
  await send('ordinary conversation');
  assert.equal(records, 0);
  await send('<@UBOT|Threadbridge> hello');
  assert.equal(records, 1);
});
