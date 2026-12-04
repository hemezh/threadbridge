const compact = /^\/compact(?:[ \t]+[^\r\n]{1,2000})?$/;

export function isCompactCommand(text) { return compact.test(text ?? ''); }

export function nativeCommandRequest(input, owners) {
  if (!/^\/compact(?:\s|$)/i.test(input.text ?? '')) return input;
  if (!owners.includes(input.user)) return { ...input, error: 'Only the configured owner can compact this chat.' };
  if (input.provider !== 'claude') return { ...input, error: '/compact is currently supported on the Claude bots.' };
  const command = input.text.replace(/^\/compact/i, '/compact').trim();
  if (!isCompactCommand(command) || input.files?.length) {
    return { ...input, error: 'Send /compact by itself, or with one line describing what to preserve. Send attachments separately.' };
  }
  return { ...input, kind: 'compact', text: command };
}

export function compactReply({ boundary, recognized, result }) {
  if (boundary) return 'Compacted this Claude chat’s context. Your next reply will continue the same chat using its summarized history.';
  if (recognized && /not enough messages|nothing to compact/i.test(result ?? '')) {
    return 'Nothing to compact yet: Claude says this chat does not have enough messages to summarize. No manual compaction was performed.';
  }
  throw new Error('Claude did not confirm native compaction. I have not marked this chat as compacted.');
}
