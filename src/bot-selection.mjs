import { DatabaseSync } from 'node:sqlite';

// Shared by the two local listeners. Retain timestamped selections so delayed
// events cannot change which bot an earlier untagged reply was addressed to.
export class BotSelection {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS selections (
        thread_key TEXT NOT NULL, user_id TEXT NOT NULL, ts REAL NOT NULL,
        bot_id TEXT NOT NULL, PRIMARY KEY(thread_key,user_id,ts));`);
  }
  select(key, user, ts, bot) {
    this.db.prepare('INSERT OR IGNORE INTO selections VALUES(?,?,?,?)').run(key, user, Number(ts), bot);
  }
  allows({ team, expectedTeam, allowedUsers, event, botId, botIds, sharedThread = false }) {
    if (team !== expectedTeam || !allowedUsers.includes(event.user)) return false;
    if (event.bot_id || event.bot_profile || event.hidden || (event.subtype && event.subtype !== 'file_share')) return false;
    const root = event.thread_ts ?? event.ts;
    if (!/^[CG][A-Z0-9]+$/.test(event.channel ?? '') || !/^\d+\.\d+$/.test(event.ts ?? '') || !/^\d+\.\d+$/.test(root ?? '')) return false;
    const text = typeof event.text === 'string' ? event.text : '';
    const mentions = [...text.matchAll(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g)].map(x => x[1]);
    if (/<!subteam\^[^>]+>|<!(?:here|channel|everyone)>/.test(text)) return false;
    const key = `${team}:${event.channel}:${root}`;
    if (mentions.length) {
      const recipients = [...new Set(mentions)];
      if (recipients.length !== 1 || !botIds.includes(recipients[0])) return false;
      if (!text.replace(/<@([A-Z0-9]+)(?:\|[^>]+)?>/g, '').trim() && !event.files?.length && !event.thread_ts) return false;
      this.select(key, event.user, event.ts, recipients[0]);
      return recipients[0] === botId;
    }
    const selected = sharedThread
      ? this.db.prepare('SELECT bot_id FROM selections WHERE thread_key=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(key, Number(event.ts))
      : this.db.prepare('SELECT bot_id FROM selections WHERE thread_key=? AND user_id=? AND ts<=? ORDER BY ts DESC LIMIT 1').get(key, event.user, Number(event.ts));
    return selected?.bot_id === botId;
  }
  close() { this.db.close(); }
}
