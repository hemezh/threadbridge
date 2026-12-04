// Observe the CLI's task lifecycle rather than treating a result message as exit.
export class ClaudeTasks {
  active = new Map();
  unreportedStops = new Set();
  update(event) {
    if (event.type !== 'system') return null;
    const before = this.active.size;
    if (event.subtype === 'background_tasks_changed') {
      this.active = new Map((event.tasks ?? []).filter(t => !t.ambient).map(t => [t.task_id, t]));
    } else if (event.subtype === 'task_started' && !event.ambient && event.is_backgrounded !== false) {
      this.active.set(event.task_id, event);
      this.unreportedStops.delete(event.task_id);
    } else if (event.subtype === 'task_notification' && !event.ambient) {
      const current = this.active.get(event.task_id);
      if (current?.run_id && event.run_id && current.run_id !== event.run_id) return null;
      this.active.delete(event.task_id);
      if (['stopped', 'failed', 'killed'].includes(event.status)) this.unreportedStops.add(event.task_id);
    }
    if (this.active.size) return `Waiting for ${this.active.size} background task(s); the Claude session remains open.`;
    if (before) return 'Background tasks settled; preparing the final response.';
    return null;
  }
  reportedResult() { this.unreportedStops.clear(); }
  assertSettled() {
    if (this.active.size || this.unreportedStops.size) {
      throw new Error(`Claude exited with ${this.active.size || this.unreportedStops.size} background task(s) unfinished or stopped without a final report. The saved session is retained; this request is not marked complete.`);
    }
  }
}
