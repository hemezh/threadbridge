import { DatabaseSync } from 'node:sqlite';

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS threads (
        key TEXT PRIMARY KEY, channel TEXT NOT NULL, root TEXT NOT NULL,
        provider TEXT NOT NULL, session TEXT, status TEXT NOT NULL DEFAULT 'idle');
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, thread_key TEXT NOT NULL, text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued', result TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE IF NOT EXISTS control_events(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, body TEXT NOT NULL, handled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS checkpoints(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deliveries(event_id TEXT, part INTEGER, ts TEXT NOT NULL, PRIMARY KEY(event_id,part));`);
    if (!this.db.prepare('PRAGMA table_info(events)').all().some(column => column.name === 'stream_ts')) {
      this.db.exec('ALTER TABLE events ADD COLUMN stream_ts TEXT');
    }
    const columns = new Set(this.db.prepare('PRAGMA table_info(events)').all().map(c => c.name));
    for (const [name, type] of Object.entries({input_json:'TEXT',outcome:"TEXT DEFAULT 'Completed'",retry_at:'INTEGER DEFAULT 0',attempts:'INTEGER DEFAULT 0',runner_pid:'INTEGER',runner_started:'TEXT'})) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE events ADD COLUMN ${name} ${type}`);
    }
    const inboxColumns = new Set(this.db.prepare('PRAGMA table_info(inbox)').all().map(c => c.name));
    for (const name of ['retry_at', 'attempts']) if (!inboxColumns.has(name)) this.db.exec(`ALTER TABLE inbox ADD COLUMN ${name} INTEGER DEFAULT 0`);
  }
  thread(key) { return this.db.prepare('SELECT * FROM threads WHERE key=?').get(key); }
  acceptControl(id) { return this.db.prepare('INSERT OR IGNORE INTO control_events(id) VALUES(?)').run(id).changes > 0; }
  saveStream(id, ts) { this.db.prepare('UPDATE events SET stream_ts=? WHERE id=?').run(ts, id); }
  accept(input, status = 'queued') {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT OR IGNORE INTO threads(key,channel,root,provider) VALUES(?,?,?,?)')
        .run(input.key, input.channel, input.root, input.provider);
      const added = this.db.prepare('INSERT OR IGNORE INTO events(id,thread_key,text,input_json,status) VALUES(?,?,?,?,?)')
        .run(input.id, input.key, input.text, JSON.stringify(input), status).changes > 0;
      this.db.exec('COMMIT'); return added;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  saveSession(key, session) { this.db.prepare('UPDATE threads SET session=? WHERE key=?').run(session, key); }
  status(key, status) { this.db.prepare('UPDATE threads SET status=? WHERE key=?').run(status, key); }
  eventStatus(id, status, result = null) {
    this.db.prepare('UPDATE events SET status=?, result=COALESCE(?,result) WHERE id=?').run(status, result, id);
  }
  recover() {
    // Queued work is safe to start. Never replay agent work that may have acted.
    this.db.exec(`UPDATE threads SET status='interrupted' WHERE status='running';
      UPDATE events SET status='interrupted' WHERE status='running' OR (status='queued' AND input_json IS NULL);
      UPDATE events SET result=result || '\n\nFile delivery may have been interrupted; generated files remain on this machine.' WHERE status='result_ready';
      UPDATE events SET status='sending',retry_at=0 WHERE status IN ('result_ready','delivery_uncertain');
      UPDATE threads SET status='idle' WHERE status='interrupted'
        AND NOT EXISTS(SELECT 1 FROM events WHERE thread_key=threads.key AND status='interrupted');`);
  }
  checkpoint(key, value) {
    if (value === undefined) return this.db.prepare('SELECT value FROM checkpoints WHERE key=?').get(key)?.value;
    this.db.prepare('INSERT INTO checkpoints VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,String(value));
  }
  journal({ team_id, event_id, event }) {
    if (!event_id) throw new Error('Slack event has no durable ID');
    this.db.prepare('INSERT OR IGNORE INTO inbox(id,body) VALUES(?,?)').run(event_id,JSON.stringify({team_id, event_id, event}));
  }
  handled(id) { if (id) this.db.prepare("UPDATE inbox SET handled=1,body='' WHERE id=?").run(id); }
  saveResult(id, text, outcome='Completed', status='sending') {
    this.db.prepare('UPDATE events SET status=?,result=?,outcome=?,retry_at=0 WHERE id=?').run(status,text,outcome,id);
  }
  retry(id, status, now=Date.now(), minimumDelay=0) {
    const row=this.db.prepare('SELECT attempts FROM events WHERE id=?').get(id);
    const delay=Math.max(minimumDelay, Math.min(300_000, 5_000 * 2 ** Math.min(row.attempts,6)));
    this.db.prepare('UPDATE events SET status=?,attempts=attempts+1,retry_at=? WHERE id=?').run(status,now+delay,id);
  }
  close() { this.db.close(); }
}
