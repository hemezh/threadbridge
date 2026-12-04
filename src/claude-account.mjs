import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function validateClaudeAccount(config) {
  if (config.claudeConfigDir && !path.isAbsolute(config.claudeConfigDir))
    throw new Error('CLAUDE_CONFIG_DIR must be an absolute path.');
  if (config.claudeExpectedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.claudeExpectedEmail))
    throw new Error('Set CLAUDE_EXPECTED_EMAIL to the signed-in Claude account email.');
}

export function accountEnvironment(env, config) {
  if (!config.claudeExpectedEmail) return env;
  // When an OAuth identity is pinned, an inherited API key or provider override
  // must not supersede the login verified by the preflight.
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !key.startsWith('ANTHROPIC_') && !key.startsWith('CLAUDE_') && key !== 'CLAUDECODE'));
  if (config.claudeConfigDir) clean.CLAUDE_CONFIG_DIR = config.claudeConfigDir;
  return clean;
}

export async function assertClaudeAccount(config, env, run = execFileAsync, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  if (!config.claudeExpectedEmail) return;
  validateClaudeAccount(config);
  let auth;
  const failures = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    let reason;
    try {
      const { stdout } = await run(config.claudeBin, ['auth', 'status', '--json'], {
        env, cwd: config.projectDir, timeout: 15_000, maxBuffer: 64 * 1024,
      });
      auth = stdout.trim() ? JSON.parse(stdout) : null;
      if (auth?.loggedIn === true) break;
      reason = auth?.loggedIn === false ? 'not_logged_in' : stdout.trim() ? 'invalid_response' : 'empty_response';
    } catch (error) {
      // auth status may return JSON with exit 1 when no login is visible.
      // Never log stdout/stderr: they may include credentials or account data.
      let failedAuth;
      try { failedAuth = JSON.parse(error.stdout); } catch {}
      reason = failedAuth?.loggedIn === false ? 'not_logged_in'
        : error.killed ? 'timeout'
        : error instanceof SyntaxError ? 'invalid_response'
        : Number.isInteger(error.code) ? `exit_${error.code}` : 'command_failed';
    }
    failures.push(reason);
    console.warn(`Claude login check: ${reason}; attempt ${attempt}/3`);
    if (attempt === 3) {
      if (failures.every(reason => reason === 'not_logged_in')) {
        throw new Error(`Claude CLI reports no login after three checks. Sign into that CLI profile on the runner, then retry.`);
      }
      const error = new Error(`Claude login could not be verified (${failures.join(', ')}). No request was sent to Claude.`);
      error.code = 'CLAUDE_AUTH_CHECK_UNAVAILABLE';
      throw error;
    }
    await wait(attempt * 500);
  }
  if (auth.authMethod !== 'claude.ai' || auth.email?.toLowerCase() !== config.claudeExpectedEmail.toLowerCase()) {
    throw new Error('The Claude login does not match the configured account. No request was sent to Claude.');
  }
}
