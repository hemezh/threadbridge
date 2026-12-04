// Different Slack threads may run concurrently; turns within one thread never overlap.
export class ThreadScheduler {
  constructor(limit = 3) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error('MAX_CONCURRENT_THREADS must be 1–8');
    this.limit = limit; this.running = new Set(); this.pending = []; this.waiters = [];
  }
  enqueue(key, task) {
    return new Promise((resolve, reject) => { this.pending.push({ key, task, resolve, reject }); this.pump(); });
  }
  pump() {
    while (this.running.size < this.limit) {
      const index = this.pending.findIndex(item => !this.running.has(item.key));
      if (index < 0) break;
      const item = this.pending.splice(index, 1)[0]; this.running.add(item.key);
      Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => {
        this.running.delete(item.key); this.pump();
        if (!this.running.size && !this.pending.length) this.waiters.splice(0).forEach(resolve => resolve());
      });
    }
  }
  idle() { return !this.running.size && !this.pending.length ? Promise.resolve() : new Promise(resolve => this.waiters.push(resolve)); }
}
