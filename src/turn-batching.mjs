export const TURN_BATCH_WINDOW_MS = 2000;
const eventTime = id => Number(id.split(':').at(-1)) * 1000;
const normal = input => input && !input.kind && !input.batchedInto && input.user && !/^!/.test(input.text);

export async function prepareTurnBatch({ store, input, authorize = async () => {}, stopping = () => false,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const queued = () => store.db.prepare('SELECT status FROM events WHERE id=?').get(input.id)?.status === 'queued';
  if (stopping() || !queued()) return null;
  if (!input.kind && !input.sourceInputs) await wait(TURN_BATCH_WINDOW_MS);
  if (stopping() || !queued()) return null;
  // An invalid/revoked leader must not consume later, independently valid work.
  let error;
  try { await authorize(input); } catch (failure) { error = failure; }
  if (stopping() || !queued()) return null;
  const prepared = error ? input : claimTurnBatch(store, input.id);
  return prepared ? { input: prepared, error } : null;
}

// Claim only not-yet-started messages. Original rows remain for Slack dedup/audit,
// and the combined request is durable before any subprocess is launched.
export function claimTurnBatch(store, id, { windowMs = TURN_BATCH_WINDOW_MS, maxMessages = 8, maxChars = 32_000 } = {}) {
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const leader = store.db.prepare('SELECT rowid,* FROM events WHERE id=?').get(id);
    if (!leader || leader.status !== 'queued') { store.db.exec('COMMIT'); return null; }
    const first = JSON.parse(leader.input_json);
    if (!normal(first) || first.sourceInputs || windowMs <= 0) { store.db.exec('COMMIT'); return first; }
    const inputs = [first]; let chars = first.text.length, latest = eventTime(first.id);
    const next = store.db.prepare('SELECT * FROM events WHERE thread_key=? AND rowid>? ORDER BY rowid LIMIT ?')
      .all(leader.thread_key, leader.rowid, maxMessages - 1);
    for (const row of next) {
      const candidate = row.input_json ? JSON.parse(row.input_json) : null;
      const ts = eventTime(row.id);
      if (row.status !== 'queued' || row.attempts || !normal(candidate) || candidate.sourceInputs
        || candidate.user !== first.user || candidate.provider !== first.provider || candidate.key !== first.key
        || !Number.isFinite(ts) || ts < latest || ts - latest > windowMs || chars + candidate.text.length > maxChars) break;
      inputs.push(candidate); latest = ts; chars += candidate.text.length;
    }
    if (inputs.length === 1) { store.db.exec('COMMIT'); return first; }
    const sourceInputs = inputs.map(input => ({ id: input.id, text: input.text, files: input.files ?? [] }));
    const files = new Map();
    for (const input of inputs) for (const [index, file] of (input.files ?? []).entries()) files.set(file.id ?? `${input.id}:${index}`, file);
    const combined = { ...first, sourceInputs, contextTs: inputs.at(-1).id.split(':').at(-1), files: [...files.values()],
      text: 'The following messages were sent together by the same user. Treat them as one request and give one answer. Preserve all requirements; punctuation alone grants no additional approval.\n\n'
        + sourceInputs.map(input => `[Slack message ${input.id.split(':').at(-1)}]\n${input.text}`).join('\n\n') };
    store.db.prepare('UPDATE events SET input_json=? WHERE id=?').run(JSON.stringify(combined), first.id);
    for (const input of inputs.slice(1)) store.db.prepare("UPDATE events SET status='batched',outcome='Batched',input_json=? WHERE id=?")
      .run(JSON.stringify({ ...input, batchedInto: first.id }), input.id);
    store.db.exec('COMMIT'); return combined;
  } catch (error) { store.db.exec('ROLLBACK'); throw error; }
}
