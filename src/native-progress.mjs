import { formatReply } from './formatting.mjs';

const terminalErrors = new Set(['message_not_in_streaming_state', 'stream_not_found']);
const safeText = text => text.replace(/<([@#!][^>\n]*)>/g, '&lt;$1&gt;');
const maxStreamText = 12_000;

function nextTextChunk(text) {
  // Even if every token needs escaping, a chunk fits in a fresh Slack stream.
  let end = Math.min(3500, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  const part = text.slice(0, end);
  const start = part.lastIndexOf('<');
  if (end < text.length && start > 0 && /^<(?:[@#!][^>\n]{0,199})?$/.test(part.slice(start))) return part.slice(0, start);
  return part;
}

// Longest already-streamed prefix of the final response, including appended
// bridge notices. Avoid repeating the whole answer just to append a file notice.
export function finalRemainder(streamed, finalText) {
  if (!finalText || streamed.trimEnd().endsWith(finalText.trimEnd())) return '';
  // Multiple Claude results are retained together for recovery. Their paragraphs
  // may already have streamed with progress commentary between the answers.
  let cursor = 0;
  const paragraphs = finalText.split('\n\n').filter(part => part.trim());
  if (paragraphs.length && paragraphs.every(part => {
    const at = streamed.indexOf(part, cursor);
    if (at < 0) return false;
    cursor = at + part.length;
    return true;
  })) return '';
  const failure = new Array(finalText.length).fill(0);
  for (let i = 1, n = 0; i < finalText.length; i++) {
    while (n && finalText[i] !== finalText[n]) n = failure[n - 1];
    if (finalText[i] === finalText[n]) n++;
    failure[i] = n;
  }
  let matched = 0;
  for (let i = 0; i < streamed.length; i++) {
    while (matched && (matched === finalText.length || streamed[i] !== finalText[matched])) matched = failure[matched - 1];
    if (streamed[i] === finalText[matched]) matched++;
  }
  return matched ? finalText.slice(matched) : `${streamed ? '\n\n' : ''}${finalText}`;
}

export function createNativeProgress({ client, input, team, workspaceName, onError = () => {}, onStream = () => {}, intervalMs = 10_000, rotateMs = 8 * 60_000, now = Date.now, initialStreamTs, initialTextSeen = '' }) {
  let ts = initialStreamTs, openedAt = initialStreamTs ? Number(initialStreamTs) * 1000 : 0, phase = 'Queued', detail = '', pendingText = '', textSeen = initialTextSeen, segmentText = initialTextSeen;
  let timer, finished = false, failedStream = false, chain = Promise.resolve(), lastDetail = '';
  const label = input.provider === 'claude' ? 'Claude' : 'Codex';
  const contextTitle = input.kind === 'compact' ? 'Use saved Claude chat' : 'Read Slack context';
  const workspaceLabel = workspaceName ? workspaceName[0].toUpperCase() + workspaceName.slice(1) : '';
  const title = /[\p{L}\p{N}]/u.test(input.text) ? input.text.slice(0,180) : 'Review Slack thread';
  const session = status => client.agents.sessions.setStatus({ channel_id: input.channel, thread_ts: input.root, status,
    ...(input.user ? { initiator_user_id: input.user } : {}), title });
  // The session badge is advisory. Slack can reject it while chat delivery works.
  const updateSession = async status => {
    try { await session(status); } catch (error) { onError(error); }
  };
  const task = (id, title, status, details = '') => ({ type: 'task_update', id, title, status, ...(details ? { details } : {}) });
  const enqueue = work => { const next = chain.then(work); chain = next.catch(error => { onError(error); }); return next; };
  const ready = enqueue(async () => { await updateSession('processing'); });
  // Handlers await ready, but avoid unhandled rejection while a request is queued.
  void ready.catch(() => {});
  async function open() {
    const result = await client.chat.startStream({ channel: input.channel, thread_ts: input.root,
      ...(input.channel.startsWith('D') ? {} : { recipient_team_id: team, recipient_user_id: input.user }),
      task_display_mode: 'plan', chunks: [
        { type: 'plan_update', title: workspaceLabel ? `${label} · ${safeText(workspaceLabel)}` : label },
        task('context', contextTitle, phase === 'Reading thread' ? 'in_progress' : 'complete'),
        task('work', `Run ${label}`, phase === 'Reading thread' ? 'pending' : 'in_progress', detail),
      ] });
    ts = result.ts; openedAt = now(); failedStream = false; segmentText = '';
    if (!ts) throw new Error('Slack did not return a stream timestamp');
    onStream(ts);
  }
  async function flush() {
    if (!ts || failedStream) return;
    const part = nextTextChunk(pendingText);
    const markdown = safeText(part);
    if (now() - openedAt >= rotateMs || segmentText.length + markdown.length > maxStreamText) {
      // Slack caps the accumulated text and elapsed time of each stream.
      await client.chat.stopStream({ channel: input.channel, ts, session_status: 'processing', chunks: [
        task('work', 'Progress segment finished; work continues below', 'complete'),
      ] });
      await open(); lastDetail = '';
    }
    const chunks = [];
    if (detail !== lastDetail) {
      chunks.push(task('context', contextTitle, phase === 'Reading thread' ? 'in_progress' : 'complete'));
      chunks.push(task('work', `Run ${label}`, phase === 'Reading thread' ? 'pending' : 'in_progress', detail));
    }
    if (part) chunks.push({ type: 'markdown_text', text: markdown });
    if (!chunks.length) return;
    try {
      await client.chat.appendStream({ channel: input.channel, ts, chunks }); lastDetail = detail;
      segmentText += markdown;
      pendingText = pendingText.slice(part.length);
    }
    catch (error) { failedStream = true; throw error; }
  }
  return {
    ready,
    async update(nextPhase, nextDetail = '') {
      if (finished) return;
      phase = nextPhase; detail = nextDetail || nextPhase;
      // Retry opening after a transient start failure even if the model hasn't
      // produced any further tool events.
      timer ??= setInterval(() => {
        if (!finished) void enqueue(async () => {
          if (!ts) await open();
          await flush();
        }).catch(() => {});
      }, intervalMs);
      await enqueue(async () => { await updateSession('processing'); if (!ts) await open(); await flush(); });
    },
    activity(nextDetail) { if (!finished) detail = nextDetail; },
    text(delta) { if (!finished) { textSeen += delta; pendingText += delta; } },
    async finish(outcome, finalText = '', footerBlocks = []) {
      if (finished) return;
      finished = true; clearInterval(timer);
      return enqueue(async () => {
        const status = outcome === 'Completed' ? 'active' : outcome === 'Retry queued' ? 'processing' : 'suspended';
        try {
          if (ts && !failedStream) {
            // A fresh rotated segment can otherwise end with only a footer,
            // because textSeen includes content sent in earlier messages.
            pendingText += finalRemainder(segmentText.trim() ? textSeen : pendingText, finalText);
            try {
              while (pendingText) await flush();
              await client.chat.stopStream({ channel: input.channel, ts, session_status: status,
                ...(footerBlocks.length ? { blocks: footerBlocks } : {}), chunks: [
                task('work', outcome === 'Completed' ? `${label} finished` : outcome, status === 'suspended' ? 'error' : 'complete'),
              ] });
              return;
            } catch (error) { onError(error); failedStream = true; }
          }
          // Known stream failures or a user-stopped stream are repaired in place.
          // This also avoids replaying text after an ambiguous append response.
          if (finalText) {
            const payloads = formatReply(finalText);
            for (let i = 0; i < payloads.length; i++) {
              const payload = payloads[i];
              if (i === payloads.length - 1 && footerBlocks.length) payload.blocks = [...(payload.blocks ?? []), ...footerBlocks];
              if (i === 0 && ts) {
                try { await client.chat.stopStream({ channel: input.channel, ts, session_status: status }); }
                catch (error) { if (!terminalErrors.has(error.data?.error)) onError(error); }
                await client.chat.update({ channel: input.channel, ts, text: payload.text, blocks: payload.blocks });
              } else {
                const sent = await client.chat.postMessage({ channel: input.channel, thread_ts: input.root, ...payload });
                if (i === payloads.length - 1 && footerBlocks.length && sent.ts) onStream(sent.ts);
              }
            }
          }
        } finally { await updateSession(status); }
      });
    },
  };
}

export function authorizedStop({ body, event, team, users, store }) {
  if (body.team_id !== team || !users.includes(event.user)) return null;
  if (!/^[CGD][A-Z0-9]+$/.test(event.channel ?? '') || !/^\d+\.\d+$/.test(event.thread_ts ?? '')) return null;
  const key = `${team}:${event.channel}:${event.thread_ts}`;
  return store.thread(key) ? key : null;
}
