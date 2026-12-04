# Threadbridge

Run Claude Code or Codex on your machine from a Slack thread. Mention your bot to start, reply to keep the same CLI session, and see progress and results in Slack. You can also DM the bot, send it files, or invite both agents to review a change together.

You bring a Slack workspace where you can install an app, a Mac or Linux machine with Node.js 24.14 or newer, and a signed-in coding CLI. The runner connects out to Slack using Socket Mode. It can run behind a home router without a public server.

## Get a first reply

### 1. Connect a local coding CLI

Install the provider you want to try. Open the CLI as the OS user who will run Threadbridge, sign in, and confirm you can get a reply from it locally. For Claude Code, use `claude auth login`. For Codex, use `codex login`. [Claude Code setup](https://code.claude.com/docs/en/quickstart) · [Codex CLI setup](https://developers.openai.com/codex/cli/)

Clone this repository and create a private profile. This example lets the bot answer questions about the Threadbridge checkout itself. To work on another project, replace `"$PWD"` with that directory. Use `--provider claude` to choose Claude Code.

```sh
git clone https://github.com/hemezh/threadbridge.git
cd threadbridge
npm ci
npm run setup -- --project "$PWD" --provider codex
```

Setup prints the path to a JSON file readable only by your OS account. By default it lives at `~/.config/threadbridge/default.json`.

### 2. Install your Slack app

1. Open Slack’s app dashboard. Choose **Create New App → From a manifest**, select your workspace, switch to **JSON**, and paste the contents of the manifest from this repo. Review the permissions and create the app. [Slack app dashboard](https://api.slack.com/apps) · [Threadbridge manifest](slack-manifest.json)
2. Open **OAuth & Permissions → Install to Workspace** and authorize the installation. Copy the **Bot User OAuth Token** into the `SLACK_BOT_TOKEN` field of your private JSON file.
3. Open **Basic Information → App-Level Tokens → Generate Token and Scopes**. Give it a name, select `connections:write`, and generate the token. Copy it into `SLACK_APP_TOKEN`. Use both tokens from the same app.
4. In Slack, open **your own profile → More (⋯) → Copy member ID**. Paste it into `SLACK_ALLOWED_USERS` and save the file. Keep all three values inside the existing double quotes.

### 3. Start the runner and test the thread

```sh
npm run doctor
npm start
```

Doctor checks your selected CLI and its login, verifies the bot token with Slack, and tests the app-level token for Socket Mode. Keep the runner terminal open. For the quickest test, open your app’s **Messages** tab in Slack and send **Which project are you working in?** Follow up in the reply thread with **What was my first question?** The answer should identify your question from the same session.

To try it in a channel, add the app using the channel’s **Integrations → Add apps**. Type `@`, select **Threadbridge** from Slack’s mention menu, and send **Explain how this project starts.** You can also tag it inside an existing thread to have it read the discussion and its attachments.

## Using it

| In Slack | What happens |
| --- | --- |
| Mention the bot, or send it a DM | Starts a session using the profile’s default provider. |
| Start the request with `!claude` or `!codex` after the mention | Selects that CLI for a new thread. Install and sign in to each CLI you want to use. |
| Reply in an active thread | Continues its session. A follow-up during work can steer the running turn. When live delivery is unavailable, a follow-up can run after the current turn. |
| Mention another user in a reply | The bot skips messages addressed to other people. |
| Send `!status` or `!stop` in the thread | Checks the session or asks the runner to stop its active task. |
| Attach a screenshot or ask for a file | The agent receives supported attachments and can return generated files to the thread. |
| Mention two configured peer bots together | Claude and Codex can exchange reviews and shared files, then report back in Slack. [Set up two bots](docs/configuration.md#two-bots-in-one-workspace) |

## Access and privacy

The allowlist identifies the people authorized to run a coding CLI **as your local OS user**. Start with your own member ID. Use a dedicated OS account with access only to the repositories and tools you want to expose when running for a team. Profiles separate bot settings and Slack session history. OS accounts provide the permission boundary.

A request can include the Slack thread and its attachments. Channel history outside the thread is opt-in. Set `CHANNEL_CONTEXT_MESSAGES` to a number from 1 to 30 to include preceding channel messages and their attachments on a new top-level mention. The selected CLI sends the context it uses to its model provider under your account. Slack receives the bot’s replies and returned files. The runner stores thread mappings, accepted requests, results, and attachment data locally. Keep private profiles and state out of shared folders, Git, and public support reports.

[Configuration, council setup, and troubleshooting](docs/configuration.md) · [MIT license](LICENSE)
