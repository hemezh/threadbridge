import assert from 'node:assert/strict';
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { invocation } from '../src/runner.mjs';
import { collectOutputs, prepareFiles } from '../src/files.mjs';
import { createNativeProgress } from '../src/native-progress.mjs';

test('noninteractive runners scope extra workspace access to current artifact directories', () => {
  const config = { projectDir: '/project', sandbox: 'workspace-write' };
  const outputDir = '/delivery/this turn';
  const dirs = [outputDir, '/collaboration/this round'];
  const claude = invocation('claude', undefined, config, [], dirs).args;
  const codex = invocation('codex', undefined, config, [], dirs).args;
  assert.equal(claude[claude.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.deepEqual(claude.slice(claude.indexOf('--add-dir') + 1, claude.indexOf('--add-dir') + 3), dirs);
  assert.deepEqual(codex.slice(codex.indexOf('--add-dir'), codex.indexOf('--add-dir') + 4), dirs.flatMap(dir => ['--add-dir', dir]));
  for (const sandbox of ['inherit', 'read-only']) {
    assert.ok(!invocation('codex', 'existing', { ...config, sandbox }, [], dirs).args.includes('--add-dir'));
  }
});

test('file outputs work under a profile alias and still reject linked files', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bridge-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'private state');
  const alias = path.join(dir, 'profile');
  await mkdir(target);
  await symlink(target, alias);
  const { outputDir } = await prepareFiles({ stateDir: alias, input: { key: 'thread', id: 'message' } });
  assert.equal(outputDir, await realpath(outputDir));
  const manifest = path.join(outputDir, 'attachments.json');
  await writeFile(path.join(outputDir, 'report.txt'), 'Results');
  await writeFile(manifest, JSON.stringify({ files: [{ path: 'report.txt' }] }));
  assert.equal((await collectOutputs(outputDir))[0].data.toString(), 'Results');
  await symlink(path.join(outputDir, 'report.txt'), path.join(outputDir, 'link.txt'));
  await writeFile(manifest, JSON.stringify({ files: [{ path: 'link.txt' }] }));
  await assert.rejects(collectOutputs(outputDir));
});

test('long Slack responses rotate on total escaped size without duplicate or missing text', async () => {
  const segments = [];
  const stopped = [];
  const errors = [];
  const client = {
    agents: { sessions: { setStatus: async () => {} } },
    chat: {
      startStream: async () => {
        segments.push('');
        return { ts: String(segments.length) };
      },
      appendStream: async ({ ts, chunks }) => {
        for (const chunk of chunks) if (chunk.type === 'markdown_text') segments[Number(ts) - 1] += chunk.text;
        assert.ok(segments[Number(ts) - 1].length <= 12_000);
      },
      stopStream: async ({ ts }) => { stopped.push(ts); },
    },
  };
  const progress = createNativeProgress({
    client, input: { channel: 'D1', root: '1.1', provider: 'claude', text: 'Hello' },
    onError: error => errors.push(error),
  });
  await progress.update('Working');
  const text = ('Text <@U1> 🌿 ').repeat(2500);
  progress.text(text);
  await progress.finish('Completed', text);
  assert.deepEqual(errors, []);
  assert.ok(segments.length > 1);
  assert.equal(stopped.length, segments.length);
  assert.equal(segments.join(''), text.replaceAll('<@U1>', '&lt;@U1&gt;'));
});
