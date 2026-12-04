import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Store} from '../src/store.mjs';
import {processIdentity,stopOrphanRunners} from '../src/process-identity.mjs';

test('orphan cleanup verifies process identity before touching a process group',async t=>{
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
  t.after(()=>{try{process.kill(-child.pid,'SIGKILL');}catch{}});await once(child,'spawn');
  const identity=processIdentity(child.pid);assert.ok(identity);
  const store=new Store(':memory:');t.after(()=>store.close());
  store.accept({id:'event',key:'thread',channel:'C1',root:'1.0',provider:'claude',text:'test'});
  store.db.prepare('UPDATE events SET runner_pid=?,runner_started=? WHERE id=?').run(child.pid,'different process','event');
  await stopOrphanRunners(store);assert.equal(processIdentity(child.pid),identity);
  store.db.prepare('UPDATE events SET runner_pid=?,runner_started=? WHERE id=?').run(child.pid,identity,'event');
  const exited=once(child,'exit');await stopOrphanRunners(store);await exited;
  assert.equal(store.db.prepare('SELECT runner_pid FROM events').get().runner_pid,null);
});
