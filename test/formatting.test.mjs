import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatReply } from '../src/formatting.mjs';

test('model Markdown uses native Slack rendering without breaking paragraphs into 2800-character posts', () => {
  const text = '**Findings**\n- **Cause:** delayed paywall.\n- [Source](https://example.com)\n\n`some_code`\n\n' + 'Details. '.repeat(400);
  const payloads = formatReply(text);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].blocks[0].type, 'markdown');
  assert.equal(payloads[0].blocks[0].text.trimEnd(), text.trimEnd());
  assert.equal(payloads[0].mrkdwn, false);
  assert.equal(payloads[0].link_names, false);
});
test('oversized code blocks stay balanced and Unicode remains intact across payloads', () => {
  const text = '```python\n' + 'print("🙂")\n'.repeat(1500) + '```\n\n**Done**';
  const chunks = formatReply(text);
  assert.ok(chunks.length > 1);
  for (const { blocks: [block] } of chunks) {
    assert.ok(block.text.length <= 12000);
    assert.equal((block.text.match(/^```/gm) ?? []).length % 2, 0);
    assert.ok(block.text.isWellFormed());
  }
  assert.equal(chunks.map(p => p.blocks[0].text).join('').split('print("🙂")').length - 1, 1500);
});
test('formatting does not turn generated mention syntax into notifications', () => {
  const [payload] = formatReply('**Note** <@U123> <!channel>');
  assert.ok(!payload.blocks[0].text.includes('<@'));
  assert.ok(!payload.blocks[0].text.includes('<!channel>'));
});

test('final attachment and failure notices append without repeating streamed model output', async () => {
  const { finalRemainder } = await import('../src/native-progress.mjs');
  assert.equal(finalRemainder('Earlier progress\n\nSaved report.', 'Saved report.\n\nAttached report.csv.'), '\n\nAttached report.csv.');
  assert.equal(finalRemainder('Done', 'Done'), '');
  assert.equal(finalRemainder('', 'Failed'), 'Failed');
  assert.equal(finalRemainder('Working', 'Failed'), '\n\nFailed');
});
