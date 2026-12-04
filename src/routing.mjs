export function isDirectMessage(event) {
  return event.type === 'message' && event.channel_type === 'im' && /^D[A-Z0-9]+$/.test(event.channel ?? '');
}

export const threadReviewRequest = 'Review the thread and any available attachments. Answer the most recent substantive question from the requesting user, using the parent message and other replies as context. If there is no such question, briefly explain the issue raised in the parent. A bare mention or pointer such as ^ means look above, not approval of an agent proposal. Do not make changes or take external actions based on this pointer alone. Ask a clarifying question if the request is unclear.';
export function isThreadPointer(text) {
  return /^(?:[.\^↑]+|👆|☝️?)$/u.test(text.trim());
}

// A channel conversation starts with a mention. An app DM already has a recipient.
export function routeEvent({ team, event, botId, expectedTeam, allowedUsers, existing, defaultProvider = 'claude', fixedProvider }) {
  if (team !== expectedTeam || !allowedUsers.includes(event.user)) return null;
  if (event.bot_id || event.bot_profile || (event.subtype && event.subtype !== 'file_share') || event.hidden) return null;
  const direct = isDirectMessage(event);
  if ((!direct && !/^[CG][A-Z0-9]+$/.test(event.channel ?? '')) || !/^\d+\.\d+$/.test(event.ts ?? '')) return null;
  const root = event.thread_ts ?? event.ts;
  if (!/^\d+\.\d+$/.test(root)) return null;
  const originalText = typeof event.text === 'string' ? event.text : '';
  const mentions = [...originalText.matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)];
  // A message addressed to someone else must not trigger this agent, even in
  // an activated thread or when our bot is mentioned alongside that recipient.
  if (mentions.some(match => match[1] !== botId)) return null;
  if (/<!subteam\^[^>]+>|<!(?:here|channel|everyone)>/.test(originalText)) return null;
  const mentioned = mentions.some(match => match[1] === botId);
  if (event.thread_ts ? (!existing && !mentioned) : (!direct && !mentioned)) return null;
  let text = originalText.replace(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g, '').trim();
  if (!text && !event.files?.length && mentioned && event.thread_ts) {
    text = threadReviewRequest;
  }
  if (event.thread_ts && isThreadPointer(text)) text = threadReviewRequest;
  if (!text && !event.files?.length) return null;
  const selector = text.match(/^!(codex|claude)\b\s*/i);
  const requested = selector?.[1].toLowerCase();
  if (selector) text = text.slice(selector[0].length).trim();
  if (!text && !event.files?.length) return null;
  if (!text) text = 'Inspect the attached files in the context of this conversation. If the intended task is unclear, briefly describe what arrived and ask what I want done.';
  if (fixedProvider && requested && requested !== fixedProvider) {
    return { error: `This bot runs ${fixedProvider}. Tag the other bot to use ${requested}.` };
  }
  if (fixedProvider && existing && existing.provider !== fixedProvider) return null;
  const provider = fixedProvider ?? existing?.provider ?? requested ?? defaultProvider;
  if (existing && requested && requested !== existing.provider) {
    return { error: 'This thread already uses ' + existing.provider + '. Start a new thread to choose another agent.' };
  }
  return { key: `${team}:${event.channel}:${root}`, id: `${team}:${event.channel}:${event.ts}`,
    channel: event.channel, root, provider, text, user: event.user, files: event.files ?? [] };
}
