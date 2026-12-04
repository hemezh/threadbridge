import { execFileSync } from 'node:child_process';
export function processIdentity(pid) {
  if(!Number.isInteger(pid)||pid<2)return null;
  try { return execFileSync('/bin/ps',['-p',String(pid),'-o','lstart=','-o','uid=','-o','pgid='],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',LC_ALL:'C'}}).trim().replace(/\s+/g,' ') || null; }
  catch { return null; }
}
export async function stopOrphanRunners(store) {
  for(const row of store.db.prepare('SELECT id,runner_pid,runner_started FROM events WHERE runner_pid IS NOT NULL').all()){
    if(row.runner_started && processIdentity(row.runner_pid)===row.runner_started){
      try{process.kill(-row.runner_pid,'SIGTERM');}catch{}
      for(let i=0;i<50 && processIdentity(row.runner_pid)===row.runner_started;i++)await new Promise(r=>setTimeout(r,100));
      if(processIdentity(row.runner_pid)===row.runner_started){try{process.kill(-row.runner_pid,'SIGKILL');}catch{}}
    }
    store.db.prepare('UPDATE events SET runner_pid=NULL,runner_started=NULL WHERE id=?').run(row.id);
  }
}
