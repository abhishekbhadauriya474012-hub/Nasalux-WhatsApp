import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {activateSQL} from './cutover.mjs';
import {moveReceiver,receiver,WORKER,QID} from './handoff.mjs';
function fakeQueue(failure=''){
  let rows=[{type:'http_pull',consumer_id:'a'.repeat(32)}];
  const calls=[];
  const api=async (method,path,body)=>{
    calls.push(method+' '+path);
    if(method==='GET')return path===''?{queue_name:'nasalux-wa-3937',queue_id:QID}:rows;
    if(method==='DELETE'){rows=[];return;}
    if(body.type==='worker'&&failure==='reject')throw Error('rejected');
    rows=[{...body,consumer_id:'b'.repeat(32)}];
    if(failure==='timeout')throw Error('response lost');
  };
  return {api,calls};
}
test('Switch only the consumer, once, while preserving queue and producer',async()=>{
  const {api,calls}=fakeQueue();
  await moveReceiver(api);await moveReceiver(api);
  assert.equal(await receiver(api),'cloud');
  assert.deepEqual(calls.filter(v=>!v.startsWith('GET')),['DELETE /consumers/'+'a'.repeat(32),'POST /consumers']);
});
test('Restore HTTP pull if the worker attachment is rejected',async()=>{
  const {api}=fakeQueue('reject');await assert.rejects(moveReceiver(api));
  assert.equal((await receiver(api)).type,'http_pull');
});
test('Reconcile an accepted attachment if response is lost',async()=>{
  const {api}=fakeQueue('timeout');await moveReceiver(api);assert.equal(await receiver(api),'cloud');
});
test('Reject a wrong or ambiguous binding',async()=>{
  for(const rows of [[{type:'worker',script_name:WORKER+'-wrong'}],[{},{}]]){
    await assert.rejects(moveReceiver(async(method,path)=>path?rows:{queue_name:'nasalux-wa-3937',queue_id:QID}));
  }
});
test('Activation requires healthy Shopify sync and a fresh 3937 probe. Retrying cannot move cutoff.',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('./schema.sql',import.meta.url),'utf8'));
  db.exec("CREATE TABLE nx_rollout(id INTEGER PRIMARY KEY,release TEXT,ready TEXT,checked INTEGER); INSERT INTO nx_rollout VALUES(1,'r','WAITING',0);");
  const activate=()=>db.prepare(activateSQL).run().changes;
  assert.equal(activate(),0);
  db.exec("UPDATE control SET last_sync=unixepoch()*1000");
  assert.equal(activate(),0);
  db.exec("UPDATE nx_rollout SET ready='PASS',checked=unixepoch()*1000; UPDATE control SET lease=123;");
  assert.equal(activate(),0);
  db.exec('UPDATE control SET lease=0');
  assert.equal(activate(),1);assert.equal(activate(),0);
  db.close();
});
