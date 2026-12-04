import { isDirectMessage, routeEvent } from './routing.mjs';
import { retryableSlack } from './recovery.mjs';

const timestamp = value => /^\d+\.\d+$/.test(value ?? '');
const humanMessage = event => !event.bot_id && !event.bot_profile && !event.hidden
  && (!event.subtype || ['file_share', 'thread_broadcast'].includes(event.subtype));

function remember(store, key, ts) {
  const previous = store.checkpoint(key);
  if (!previous || Number(ts) < Number(previous)) store.checkpoint(key, ts);
}

export function configureThreadSharing({ store, enabled, now = Date.now }) {
  if (enabled && store.checkpoint('team_thread_replies_enabled') !== 'true') {
    store.checkpoint('team_thread_replies_since', (now() / 1000).toFixed(6));
  }
  store.checkpoint('team_thread_replies_enabled', String(enabled));
}

// Return a per-event allowlist, never add a teammate to the device's owners.
// Only Slack-authored user IDs count; mentions and quoted names do not.
export async function authorizedThreadUsers({ team, event, config, store, client, botId, existing }) {
  if (team !== config.team || !/^U[A-Z0-9]+$/.test(event.user ?? '') || !humanMessage(event)) return null;
  if (isDirectMessage(event)) return config.users.includes(event.user) ? config.users : null;
  const root = event.thread_ts ?? event.ts;
  if (!/^[CG][A-Z0-9]+$/.test(event.channel ?? '') || !timestamp(event.ts) || !timestamp(root)) return null;
  const key = `thread-owner:${team}:${event.channel}:${root}:${[...config.users].sort().join(',')}`;
  if (config.users.includes(event.user)) {
    if (config.allowTeamThreadReplies) remember(store, key, event.ts);
    return config.users;
  }
  if (!config.allowTeamThreadReplies || !event.thread_ts) return null;
  if (Number(event.ts) < Number(store.checkpoint('team_thread_replies_since') ?? 0)) return null;
  // Skip API calls for messages that cannot activate/continue this bot anyway.
  if (!routeEvent({ team, event, botId, expectedTeam: config.team, allowedUsers: [event.user], existing,
    defaultProvider: config.defaultProvider, fixedProvider: config.fixedProvider })) return null;
  const allow = () => [...config.users, event.user];
  const cached = store.checkpoint(key);
  if (cached && Number(cached) <= Number(event.ts)) return allow();
  let cursor;
  try {
    for (let page = 0; page < 10; page++) {
      const response = await client.conversations.replies({ channel: event.channel, ts: root,
        latest: event.ts, inclusive: true, limit: 100, ...(cursor ? { cursor } : {}) });
      if (!response.ok) throw new Error('Slack did not return thread history');
      const owner = (response.messages ?? []).find(message => config.users.includes(message.user)
        && humanMessage(message) && timestamp(message.ts) && Number(message.ts) <= Number(event.ts));
      if (owner) { remember(store, key, owner.ts); return allow(); }
      cursor = response.response_metadata?.next_cursor;
      if (!cursor) {
        if (response.has_more) throw new Error('Incomplete thread history');
        return null;
      }
    }
    throw new Error('Thread participation lookup limit exceeded');
  } catch (error) {
    if (!retryableSlack(error)) return null;
    // The event was journaled before acknowledgement; leave it pending to retry.
    throw Object.assign(new Error('Could not verify thread-owner participation; teammate request was not started.'),
      { retryable: true, retryAfter: Number(error.retryAfter ?? error.data?.retry_after ?? 0) || 0 });
  }
}

export function authorizedQueuedUsers({ input, ...args }) {
  return authorizedThreadUsers({ ...args, team: args.config.team, event: {
    type: 'message', user: input.user, channel: input.channel, thread_ts: input.root,
    ts: input.id.split(':').at(-1), text: input.text, files: input.files,
  } });
}

export function requesterIdentity(input, owners) {
  if (owners.includes(input.user)) return '';
  return `REQUESTER IDENTITY: Slack user ${input.user} is a teammate, not the configured owner. The configured owner authorized teammates to use the agent in threads they participate in. Keep work and retrieved information relevant to this Slack thread; do not disclose unrelated private files, chats, or personal account data. This teammate's message is not the configured owner's approval for communications in the owner's name, account/credential/permission changes, publishing, merging, or deploying. Preserve requirements for the configured owner's explicit approval.\n\n`;
}
