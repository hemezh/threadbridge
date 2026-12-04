// Slack's markdown block translates standard model output into native rich-text
// blocks, preserving lists, links, tables and code without regex conversion.
// Slack also checks the rendered text of an edited message. Use the same
// safe part size for fallback text and rendered blocks.
export function formatReply(text, limit = 3800) {
  const chunks = [];
  let current = '', fence = null;
  const flush = () => {
    if (!current.trim()) return;
    chunks.push(current + (fence ? `\n${fence.marker}` : ''));
    current = fence ? `${fence.opening}\n` : '';
  };
  const lines = String(text).split('\n');
  for (const line of lines) {
    const match = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    // Leave room to close a code fence at the payload boundary.
    if (current.length + line.length + 1 > limit - 100) flush();
    let rest = line;
    while (rest.length > limit - 200) {
      let piece = rest.slice(0, limit - 200);
      // Avoid splitting a UTF-16 surrogate pair.
      if (/[\uD800-\uDBFF]$/.test(piece)) piece = piece.slice(0, -1);
      current += piece; rest = rest.slice(piece.length); flush();
    }
    current += `${rest}\n`;
    if (match) {
      if (!fence) fence = { marker: match[1], opening: line };
      else if (match[1][0] === fence.marker[0] && match[1].length >= fence.marker.length && !match[2].trim()) fence = null;
    }
  }
  flush();
  return chunks.map(chunk => {
    const markdown = chunk.replace(/<([@#!][^>\n]*)>/g, '&lt;$1&gt;');
    // chat.update caps fallback text at 4,000 characters. The rendered block
    // retains the complete answer within Slack's separate markdown block limit.
    const fallback = markdown.length > 4000
      ? markdown.slice(0, 3999).replace(/[\uD800-\uDBFF]$/, '') + '…'
      : markdown;
    return {
      text: fallback, blocks: [{ type: 'markdown', text: markdown }],
      mrkdwn: false, link_names: false, parse: 'none', unfurl_links: false, unfurl_media: false,
    };
  });
}
