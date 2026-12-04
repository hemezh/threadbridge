#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { accountEnvironment } from '../src/claude-account.mjs';

const help = `Threadbridge — run Claude Code and Codex from Slack

  threadbridge init --project PATH [--provider claude|codex]
  threadbridge doctor [--offline]
  threadbridge start

Use --profile NAME on any command to select a separate installation.
Run doctor after filling in the private configuration file printed by init.`;

const providers = ['claude', 'codex'];
const checkout = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const profileSettings = new Set([
  'PROJECT_DIR', 'DEFAULT_PROVIDER', 'FIXED_PROVIDER', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN',
  'SLACK_ALLOWED_USERS', 'SLACK_TEAM_ID', 'SLACK_SIBLING_BOT_IDS', 'BOT_ROUTING_DIR',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_EXPECTED_EMAIL',
  'CLAUDE_BIN', 'CODEX_BIN', 'CLAUDE_MODEL', 'CODEX_MODEL', 'CLAUDE_EFFORT', 'CODEX_SANDBOX',
  'MAX_CONCURRENT_THREADS', 'AGENT_TIMEOUT_MINUTES', 'ALLOW_TEAM_THREAD_REPLIES', 'CHANNEL_CONTEXT_MESSAGES',
]);

function resolvedTarget(target) {
  // Resolve symlinked XDG parents even before the private directory exists.
  if (lstatSync(target, { throwIfNoEntry: false })) return realpathSync(target);
  return path.join(resolvedTarget(path.dirname(target)), path.basename(target));
}

function privateRoot(key, fallback) {
  const base = process.env[key] || path.join(homedir(), fallback);
  if (!path.isAbsolute(base)) throw new Error(key + ' must be an absolute path.');
  return path.join(resolvedTarget(base), 'threadbridge');
}

function projectDir(project) {
  if (!project || !statSync(project, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Choose an existing project directory with --project PATH.');
  }
  return realpathSync(project);
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return !relative || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function checkPlacement(project, ...targets) {
  for (const target of targets) {
    const resolved = resolvedTarget(target);
    if (within(project, resolved) || within(checkout, resolved) || within(resolved, project)) {
      throw new Error('Choose separate paths for your project, private config and state. Keep private files outside the checkout.');
    }
  }
}

function privateDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Expected a private directory owned by you (mode 700) at ' + dir);
  }
  accessSync(dir, constants.W_OK);
}

function readProfile(file) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
      throw new Error('Your profile must be owned by you with mode 600. Check ' + file);
    }
    let profile;
    try { profile = JSON.parse(readFileSync(fd, 'utf8')); }
    catch { throw new Error('Invalid JSON in ' + file + '. Use double quotes and remove trailing commas.'); }
    if (!profile || Array.isArray(profile) || typeof profile !== 'object') {
      throw new Error('Expected a JSON object in ' + file);
    }
    for (const [key, value] of Object.entries(profile)) {
      if (!profileSettings.has(key) || typeof value !== 'string') {
        throw new Error('Unknown setting or non-string value in profile. See docs/configuration.md.');
      }
    }
    return profile;
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Missing profile. Run setup with --project PATH first.');
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function validate(profile) {
  if (!path.isAbsolute(profile.PROJECT_DIR ?? '')) throw new Error('PROJECT_DIR must be absolute.');
  if (!providers.includes(profile.DEFAULT_PROVIDER)) throw new Error('DEFAULT_PROVIDER must be claude or codex.');
  if (profile.FIXED_PROVIDER && !providers.includes(profile.FIXED_PROVIDER)) {
    throw new Error('FIXED_PROVIDER must be claude or codex.');
  }
  for (const [key, prefix] of [['SLACK_BOT_TOKEN', 'xoxb-'], ['SLACK_APP_TOKEN', 'xapp-']]) {
    if (!profile[key]?.startsWith(prefix) || profile[key].length <= prefix.length) {
      throw new Error('Set ' + key + ' in the private profile.');
    }
  }
  if (!profile.SLACK_ALLOWED_USERS || profile.SLACK_ALLOWED_USERS.split(',').some(id => !/^U[A-Z0-9]+$/.test(id.trim()))) {
    throw new Error('Set SLACK_ALLOWED_USERS to the Slack member ID from your profile.');
  }
  if (profile.CHANNEL_CONTEXT_MESSAGES !== undefined && !/^(?:[0-9]|[12][0-9]|30)$/.test(profile.CHANNEL_CONTEXT_MESSAGES)) {
    throw new Error('CHANNEL_CONTEXT_MESSAGES must be an integer from 0 through 30.');
  }
  if (profile.BOT_ROUTING_DIR && !path.isAbsolute(profile.BOT_ROUTING_DIR)) {
    throw new Error('BOT_ROUTING_DIR must be an absolute path.');
  }
  if (profile.SLACK_SIBLING_BOT_IDS && (!profile.FIXED_PROVIDER || !profile.BOT_ROUTING_DIR)) {
    throw new Error('Two-bot routing requires FIXED_PROVIDER and BOT_ROUTING_DIR.');
  }
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CLAUDE_BIN', 'CODEX_BIN']) {
    if (key in profile && !path.isAbsolute(profile[key])) throw new Error(key + ' must be an absolute path.');
  }
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    if (key in profile && !statSync(profile[key], { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(key + ' must refer to the existing provider settings directory.');
    }
  }
  if ('CLAUDE_EXPECTED_EMAIL' in profile && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile.CLAUDE_EXPECTED_EMAIL)) {
    throw new Error('CLAUDE_EXPECTED_EMAIL must contain an email address.');
  }
  return projectDir(profile.PROJECT_DIR);
}

function providerCheck(profile) {
  const name = profile.FIXED_PROVIDER || profile.DEFAULT_PROVIDER;
  const bin = profile[name.toUpperCase() + '_BIN'] || name;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('SLACK_')));
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) {
    if (key in profile) env[key] = profile[key];
  }
  const authEnv = name === 'claude' ? accountEnvironment(env, {
    claudeExpectedEmail: profile.CLAUDE_EXPECTED_EMAIL,
    claudeConfigDir: env.CLAUDE_CONFIG_DIR,
  }) : env;
  const options = { cwd: profile.PROJECT_DIR, env: authEnv, timeout: 15000, stdio: 'pipe', encoding: 'utf8' };
  try { execFileSync(bin, ['--version'], options); }
  catch { throw new Error('Could not run ' + name + '. Install it on PATH or set its absolute binary path in the profile.'); }
  try {
    if (name === 'claude') {
      const status = JSON.parse(execFileSync(bin, ['auth', 'status', '--json'], options));
      if (status.loggedIn !== true) throw new Error();
      if (profile.CLAUDE_EXPECTED_EMAIL && (status.authMethod !== 'claude.ai'
        || status.email?.toLowerCase() !== profile.CLAUDE_EXPECTED_EMAIL.toLowerCase())) {
        throw new Error();
      }
    } else {
      execFileSync(bin, ['login', 'status'], options);
    }
  } catch { throw new Error('Could not verify ' + name + ' login. Check the CLI login and any configured account settings, then run doctor again.'); }
  console.log('Local ' + name + ' CLI and login verified.');
}

async function slackCheck(method, token) {
  let data;
  let grantedScopes;
  try {
    const response = await fetch('https://slack.com/api/' + method, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    grantedScopes = response.headers.get('x-oauth-scopes');
    data = await response.json();
  } catch { throw new Error('Could not reach slack.com for ' + method + '. Check network access and retry.'); }
  if (!data?.ok) {
    const code = /^[a-z_]+$/.test(data?.error ?? '') ? data.error : 'request_failed';
    throw new Error(method + ' failed (' + code + '). Check the token, app installation, scopes and Socket Mode.');
  }
  if (method === 'auth.test' && grantedScopes !== null) {
    const manifest = JSON.parse(readFileSync(path.join(checkout, 'slack-manifest.json'), 'utf8'));
    const granted = new Set(grantedScopes.split(',').map(value => value.trim()));
    const missing = manifest.oauth_config.scopes.bot.filter(scope => !granted.has(scope));
    if (missing.length) throw new Error('Missing Slack bot scopes: ' + missing.join(', ') + '. Apply the manifest and reinstall the app.');
  }
  return data;
}

function initialize(file, project, provider) {
  const starter = {
    PROJECT_DIR: project,
    DEFAULT_PROVIDER: provider,
    SLACK_ALLOWED_USERS: '',
    SLACK_APP_TOKEN: '',
    SLACK_BOT_TOKEN: '',
  };
  try { writeFileSync(file, JSON.stringify(starter, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Profile already exists. Edit ' + file);
    throw error;
  }
  console.log('Edit your private profile at ' + file + '\nFill in your Slack member ID and the two Slack tokens, then run doctor.');
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['--help', '-h', 'help'].includes(command)) { console.log(help); return; }
  if (!['init', 'doctor', 'start'].includes(command)) throw new Error('Unknown command. Run threadbridge --help.');
  const options = { profile: { type: 'string', default: 'default' } };
  if (command === 'init') {
    options.project = { type: 'string' };
    options.provider = { type: 'string', default: 'claude' };
  }
  if (command === 'doctor') options.offline = { type: 'boolean' };
  const { values } = parseArgs({ args, options });
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 14)) throw new Error('Threadbridge requires Node.js 24.14 or later.');
  if (!['linux', 'darwin'].includes(process.platform)) throw new Error('Use macOS or Linux.');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(values.profile)) throw new Error('Invalid profile name. Use letters, digits, underscores or hyphens.');

  process.umask(0o077);
  const configRoot = privateRoot('XDG_CONFIG_HOME', '.config');
  const stateRoot = privateRoot('XDG_STATE_HOME', '.local/state');
  const file = path.join(configRoot, values.profile + '.json');
  const state = path.join(stateRoot, values.profile);
  if (command === 'init') {
    if (!providers.includes(values.provider)) throw new Error('--provider must be claude or codex.');
    const project = projectDir(values.project);
    checkPlacement(project, configRoot, stateRoot);
    privateDirectory(configRoot);
    initialize(file, project, values.provider);
    return;
  }

  const profile = readProfile(file);
  const project = validate(profile);
  checkPlacement(project, configRoot, stateRoot, state);
  privateDirectory(configRoot);
  privateDirectory(stateRoot);
  privateDirectory(state);
  if (profile.BOT_ROUTING_DIR) {
    checkPlacement(project, profile.BOT_ROUTING_DIR);
    privateDirectory(profile.BOT_ROUTING_DIR);
  }

  if (command === 'doctor') {
    console.log('Profile, project and state directory verified.');
    providerCheck(profile);
    if (values.offline) { console.log('Skipped Slack checks (--offline).'); return; }
    const identity = await slackCheck('auth.test', profile.SLACK_BOT_TOKEN);
    if (!identity.bot_id) throw new Error('SLACK_BOT_TOKEN must identify the installed bot.');
    if (profile.SLACK_TEAM_ID && profile.SLACK_TEAM_ID !== identity.team_id) throw new Error('Bot token does not match the configured workspace.');
    await slackCheck('apps.connections.open', profile.SLACK_APP_TOKEN);
    console.log(`Slack bot token verified (workspace ${identity.team_id}, bot user ${identity.user_id}). Socket Mode token accepted.`);
    return;
  }

  // Prevent an exported setting for a different profile from changing this listener.
  for (const key of profileSettings) {
    if (!['CLAUDE_CONFIG_DIR', 'CODEX_HOME'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, profile, { STATE_DIR: state });
  await import('../src/main.mjs');
}

main().catch(error => {
  console.error('Threadbridge: ' + error.message);
  process.exitCode = 1;
});
