import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BotSelection } from '../src/bot-selection.mjs';
import { routeEvent } from '../src/routing.mjs';

test('two listeners select exactly one bot, persist choice and retain event-time ordering', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'bot-selection-'));
  const file = path.join(dir, 'selection.sqlite');
  const a = new BotSelection(file), b = new BotSelection(file);
  t.after(() => { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); });
  const args = { team: 'T1', expectedTeam: 'T1', allowedUsers: ['UOWNER'], botIds: ['UCLAUDE', 'UCODEX'] };
  const event = { user: 'UOWNER', channel: 'C1', thread_ts: '1.0' };
  const receive = (ts, text, extra = {}) => [a.allows({ ...args, botId: 'UCLAUDE', event: { ...event, ts, text, ...extra } }),
    b.allows({ ...args, botId: 'UCODEX', event: { ...event, ts, text, ...extra } })];
  assert.deepEqual(receive('1.1', 'unsolicited'), [false, false]);
  assert.deepEqual(receive('1.2', '<@UCLAUDE> help'), [true, false]);
  assert.deepEqual(receive('1.3', 'continue'), [true, false]);
  assert.deepEqual(receive('1.4', '<@UCODEX> inspect too'), [false, true]);
  assert.deepEqual(receive('1.5', 'continue'), [false, true]);
  assert.deepEqual(receive('1.6', '<@UCODEX> <@UOTHER> ask'), [false, false]);
  assert.deepEqual(receive('1.7', '<@UCLAUDE> <!here> ask'), [false, false]);
  assert.deepEqual(receive('1.8', '<@UCLAUDE> ask', { user: 'UOTHER' }), [false, false]);
  assert.deepEqual(receive('1.9', '<@UCLAUDE> ask', { bot_id: 'BBOT' }), [false, false]);
  assert.deepEqual(receive('2.0', '<@UCLAUDE> ask', { subtype: 'message_changed' }), [false, false]);
  assert.deepEqual(receive('2.1', 'still codex'), [false, true]);
  assert.deepEqual(receive('1.35', 'late reply before Codex tag'), [true, false]);
  assert.deepEqual(receive('1.2', '<@UCLAUDE> help'), [true, false]);
  assert.deepEqual(receive('2.2', 'retry did not change selection'), [false, true]);
  assert.deepEqual(receive('2.3', '', { subtype: 'file_share', files: [{ id: 'F1' }] }), [false, true]);
  assert.deepEqual(receive('2.4', '<@UCLAUDE> switch back'), [true, false]);
  assert.deepEqual(receive('2.45', '<@UCODEX>'), [false, true]);
  assert.deepEqual(receive('2.46', 'continue'), [false, true]);
  assert.deepEqual(receive('2.47', '<@UCLAUDE> switch back'), [true, false]);
  const restarted = new BotSelection(file);
  assert.equal(restarted.allows({ ...args, botId: 'UCLAUDE', event: { ...event, ts: '2.5', text: 'continue' } }), true);
  restarted.close();
});

test('fixed provider cannot be overridden and wrong-provider commands do not silently run', () => {
  const args = { team: 'T1', expectedTeam: 'T1', allowedUsers: ['UOWNER'], botId: 'UCODEX', fixedProvider: 'codex',
    event: { user: 'UOWNER', channel: 'C1', ts: '1.1', text: '<@UCODEX> help' } };
  assert.equal(routeEvent(args).provider, 'codex');
  assert.equal(routeEvent({ ...args, event: { ...args.event, text: '<@UCODEX> !claude help' } }).error,
    'This bot runs codex. Tag the other bot to use claude.');
  assert.equal(routeEvent({ ...args, existing: { provider: 'claude' } }), null);
});
