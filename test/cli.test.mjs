import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/threadbridge.mjs', import.meta.url));

function fixture(t) {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'threadbridge-cli-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'project');
  mkdirSync(project);
  const env = { XDG_CONFIG_HOME: path.join(tmp, 'config'), XDG_STATE_HOME: path.join(tmp, 'state'), PATH: '' };
  const file = path.join(env.XDG_CONFIG_HOME, 'threadbridge', 'default.json');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' });
  return { tmp, project, file, env, run };
}

test('setup writes a private owner-only profile outside the project and preserves it on retry', t => {
  const { project, file, run } = fixture(t);
  assert.equal(run('init', '--project', project).status, 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  const original = readFileSync(file, 'utf8');
  assert.equal(JSON.parse(original).PROJECT_DIR, project);
  assert.equal(JSON.parse(original).SLACK_BOT_TOKEN, '');
  assert.notEqual(run('init', '--project', project).status, 0);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.match(run('start').stderr, /Set SLACK_BOT_TOKEN/);
  assert.notEqual(run('init', '--project', project, '--profile', '../escape').status, 0);
});

test('a symlinked XDG parent cannot place credentials in the project', t => {
  const { project, env, run } = fixture(t);
  symlinkSync(project, env.XDG_CONFIG_HOME);
  assert.notEqual(run('init', '--project', project).status, 0);
});

test('offline doctor checks only the selected CLI and refuses exposed credentials', t => {
  const { tmp, project, file, run } = fixture(t);
  const bin = path.join(tmp, 'provider');
  writeFileSync(bin, '#!/bin/sh\n[ -d "$CODEX_HOME" ] || exit 1\ncase "$*" in "--version"|"login status") exit 0;; *) exit 1;; esac\n', {mode: 0o700});
  assert.equal(run('init', '--project', project, '--provider', 'codex').status, 0);
  const profile = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(profile, {
    CODEX_BIN: bin, CODEX_HOME: tmp, SLACK_BOT_TOKEN: 'xoxb-' + randomUUID(), SLACK_APP_TOKEN: 'xapp-' + randomUUID(),
    SLACK_ALLOWED_USERS: 'U' + randomUUID().replaceAll('-', '').toUpperCase(),
  });
  writeFileSync(file, JSON.stringify(profile));
  const result = run('doctor', '--offline');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Local codex CLI and login verified/);
  assert.ok(!result.stdout.includes(profile.SLACK_BOT_TOKEN));
  chmodSync(file, 0o644);
  assert.match(run('doctor', '--offline').stderr, /mode 600/);
});
