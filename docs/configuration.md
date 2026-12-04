# Configuration and operation

## Private profiles

Run setup once per Slack app. Each profile has its own JSON config and SQLite state. Use the same profile name on setup, doctor, and start. An omitted name uses `default`.

| Location | Purpose |
| --- | --- |
| `~/.config/threadbridge/<profile>.json` | Project path, provider, access list, and tokens. |
| `~/.local/state/threadbridge/<profile>/` | Thread/session mappings, accepted requests, results, and local copies of files. |

`XDG_CONFIG_HOME` and `XDG_STATE_HOME` override the respective parent directories. Use absolute paths outside your project. An editor that changes the private profile’s permissions may require you to restore mode `600`. Keep settings as JSON strings. Re-running setup preserves an existing profile.

| Setting | Meaning |
| --- | --- |
| `PROJECT_DIR` | Absolute path of the project the CLI should open. |
| `DEFAULT_PROVIDER` | `claude` or `codex`. |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | Installed bot’s OAuth token and same app’s Socket Mode token. |
| `SLACK_ALLOWED_USERS` | One Slack member ID, or a comma-separated list of people trusted to use this runner. |
| `SLACK_TEAM_ID` | Optional workspace ID. When specified it must match the verified bot token. |
| `CLAUDE_BIN`, `CODEX_BIN` | Absolute executable path if the CLI is missing from your runner’s PATH. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | Optional absolute path to an existing provider settings directory. Sign in with that directory selected in your shell first. Doctor and the runner honor it for that provider. Omitting the field uses the launching shell's CLI account. |
| `CLAUDE_EXPECTED_EMAIL` | Optional guard for a Claude subscription login. Set it to the signed-in account email for this profile. A missing or mismatched identity stops the Claude run. |
| `CLAUDE_MODEL`, `CODEX_MODEL`, `CLAUDE_EFFORT` | Optional overrides. Use a model and effort supported by your installed CLI and subscription. |
| `CODEX_SANDBOX` | Defaults to `workspace-write`. Set `read-only` for investigation. Choosing `inherit` uses the local CLI settings, which can grant broader access. |
| `CHANNEL_CONTEXT_MESSAGES` | Number of earlier channel messages and their attachments to include on a new top-level mention. Defaults to `0`. Maximum `30`. |
| `ALLOW_TEAM_THREAD_REPLIES` | Defaults to `false`. Set `true` to allow other people in a channel thread to use the runner once an owner has participated in that thread. This delegates access to the local coding CLI, including its tools. |
| `MAX_CONCURRENT_THREADS` | Maximum active threads on this profile at once. Defaults to `3`. |
| `AGENT_TIMEOUT_MINUTES` | Optional per-run time limit in minutes. Defaults to `0`, which disables the time limit. |

Claude runs with `dontAsk`. Tools requiring approval must already be allowed by your local Claude Code permissions. Configure the specific tools you need in the project’s trusted CLI settings. CLI sessions use the provider credentials available to the runner’s OS account.

## Two bots in one workspace

Use one app when you only want a choice of providers. Two apps give each CLI a separate Slack identity and let you explicitly start a joint review.

1. Follow the README’s Slack install steps twice. Use distinct app and bot display names in the manifest, such as **Claude Review** and **Codex Review**. Invite both apps to the same channel.
2. From the Threadbridge checkout initialize one profile for each app. Point both at the same project, and install and sign in to both CLIs.

   ```sh
   npm run setup -- --project "$PWD" --profile claude --provider claude
   npm run setup -- --project "$PWD" --profile codex --provider codex
   ```

3. Fill in each profile’s **own** pair of Slack tokens and the same owner member ID. Run both checks. Each prints that app’s **bot user** ID.

   ```sh
   npm run doctor -- --profile claude
   npm run doctor -- --profile codex
   ```

4. Add the following string fields to both JSON files. JSON paths must be absolute. For a private shared path, run `printf '%s\n' "${XDG_STATE_HOME:-$HOME/.local/state}/threadbridge/shared-routing"` and paste the printed path into both files.

   | Field | Claude profile | Codex profile |
   | --- | --- | --- |
   | `FIXED_PROVIDER` | `claude` | `codex` |
   | `SLACK_SIBLING_BOT_IDS` | Codex bot user ID | Claude bot user ID |
   | `BOT_ROUTING_DIR` | Shared private path | Same shared private path |

5. Start each profile in its own terminal using `npm start -- --profile claude` and `npm start -- --profile codex`. Keep both processes running on the same machine with access to the shared routing directory.
6. In a fresh channel thread, mention **both** bots using Slack’s mention picker. Try **Have one of you propose a small improvement to the README and the other review it. Give me one recommendation in this thread.** Claude leads. The agents can pass files and review notes through the shared directory, with a maximum of six handoffs. Mention just one bot for an individual request.

## Files and thread context

The app requests channel, private-channel and direct-message history for conversations it can access. It also requests mention events, bot replies, agent status, file reads, and file uploads. Invite it only to conversations you want to use with the configured provider. Open a one-to-one DM with the bot for private work. A private conversation between two humans has a different membership.

The bridge accepts up to 20 input files and 10 generated files per request with limits of 20 MiB per file and 100 MiB in total per direction. Image support depends on the provider and format. Text previews are bounded, and previewing some document formats needs local tools such as Python or Poppler. For a Codex turn using the workspace-write sandbox, the bridge also grants write access to that turn’s private output directory for returning files. In a joint review, it also grants access to the shared folder for that specific review. A read-only sandbox cannot generate files there.

## Troubleshooting

- **No reply.** Keep `npm start` running on an awake machine. Check the profile’s member ID, app membership, and workspace. Choose the bot from Slack’s mention picker. In a fresh channel thread, only a direct mention activates the bot. Messages addressed to another person are skipped.
- **Slack refused a token or permission.** Use both tokens from the same Slack app. Check that Socket Mode is enabled and the app token has `connections:write`. After a scope change, reinstall the app, update the private bot token if Slack issues a new one, and restart the runner. [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/)
- **The native progress display is unavailable.** Some Slack agent features depend on your workspace plan. For development, Slack offers a fully featured sandbox through its Developer Program. [Slack agent requirements](https://docs.slack.dev/ai/developing-agents/)
- **The selected CLI failed its check.** Run it in the same terminal, OS account and project. Check `claude auth status --json` or `codex login status`. Use the profile’s binary-path setting if your terminal and service have different PATHs. `npm run doctor -- --offline` skips the Slack API checks.
- **A reply arrived during a run.** Active threads handle follow-ups independently. Delivery depends on the running provider and its support for steering. Check `!status` before sending the same instruction a second time.
- **The machine restarted.** Launch the same profile again. The bridge can resume a saved CLI session from the next thread reply. An interrupted task may have already changed files or invoked tools. Inspect the last status before asking it to retry. Setup starts a foreground process. Configure your OS service manager separately if you need startup at login.
- **You want to update the runner.** Let active turns finish, stop the process, pull the new release or commit, run `npm ci`, and start the same profile. The configuration and state paths survive repository updates.
