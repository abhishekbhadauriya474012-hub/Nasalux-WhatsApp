// Not referenced by the shadow config. A deliberate cutover also needs an active D1 epoch.
import {shop,sync} from './worker.mjs';
import {live,processDue,statement} from './confirmation.mjs';
import {consume} from './incoming.mjs';
import {checkSender} from './meta-probe.mjs';
import {history} from './history.mjs';
export default {
  async fetch(){return new Response(null,{status:404});},
  async scheduled(_event,env){
    if(!live(env))return;
    const c=await statement(env,'SELECT since FROM control WHERE id=?',1).first();
    if(!c)return;
    if(!c.since){
      // Continue mirroring while staging the transfer. The CLI will arm D1 only after
      // this exact rollout has verified both Shopify and the Meta sender from the edge.
      const result=await sync({DB:env.DB,MODE:'shadow',IMPORT_FROM:env.IMPORT_FROM},Date.now(),shop(env));
      if(result!=='ok'||!env.NX_RELEASE)return;
      const status=await checkSender(env);
      await statement(env,`UPDATE nx_rollout SET ready=?,checked=? WHERE id=1 AND release=?
        AND EXISTS(SELECT 1 FROM control WHERE id=1 AND since=0)`,status,Date.now(),env.NX_RELEASE).run();
      return;
    }
    const reader=shop(env);
    await statement(env,'UPDATE nx_automation SET seen=? WHERE id=1',Date.now()).run();
    const result=await sync(env,Date.now(),reader,c.since);
    if(result==='ok')await processDue(env,reader);
    await history(env.DB,reader);
  },
  async queue(batch,env){
    if(batch.queue!=='nasalux-wa-3937'||!live(env))throw Error('Unexpected queue or mode');
    for(const item of batch.messages){
      try{await consume(env,item.body);item.ack();}
      catch{item.retry({delaySeconds:60});}
    }
  }
};
