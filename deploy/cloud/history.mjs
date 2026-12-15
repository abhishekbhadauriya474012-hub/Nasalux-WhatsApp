import {resolveOrderPhone} from '../../src/integrations/shopifyDryRun.ts';
import {safeProblem} from '../../src/integrations/shopifyClient.ts';

// A separate cursor and table keep backfills out of enrollment, reminders and reply matching.
const upsert=`INSERT INTO nx_history(gid,id,number,customer,phone,created,updated,items,amount,currency,consent,state,reason)
 SELECT value->>0,value->>1,value->>2,value->>3,value->>4,value->>5,value->>6,
 value->>7,value->>8,value->>9,value->>10,value->>11,value->>12 FROM json_each(?)
 WHERE NOT EXISTS(SELECT 1 FROM purchases p WHERE p.gid=(value->>0))
 ON CONFLICT(gid) DO UPDATE SET number=excluded.number,customer=excluded.customer,phone=excluded.phone,
 updated=excluded.updated,items=excluded.items,amount=excluded.amount,currency=excluded.currency,
 consent=excluded.consent,state=excluded.state,reason=excluded.reason
 WHERE excluded.updated>nx_history.updated`;
const DAY=86400000;
export async function history(db,reader,now=Date.now()){
  const q=(sql,...args)=>db.prepare(sql).bind(...args);
  const s=await db.prepare('SELECT * FROM nx_history_progress WHERE id=1').first();
  if(!s)return;
  try{
    const end=s.cursor?s.through:now;
    const floor=Math.floor((end+19800000)/DAY)*DAY-19800000-30*DAY;
    const iso=n=>new Date(n).toISOString();
    const filter="created_at:>='"+iso(floor)+"' AND updated_at:>='"+iso(Math.max(floor,s.synced-120000))+
      "' AND updated_at:<='"+iso(end)+"'";
    const {orders,next}=await reader.deskPage(filter,s.cursor);
    const rows=[];
    for(const d of orders){
      const o=d.order;
      if(o.test||o.name==='#1301'||o.created<floor||o.created>end)continue;
      const state=o.cancelled?'CANCELLED':o.financial==='PAID'?'PAID':o.cod?'COD':o.financial;
      rows.push([o.id,'shop_'+o.id.split('/').pop(),o.name,d.customerName,resolveOrderPhone(d.phones).phone,
        o.created,o.updated,JSON.stringify(d.items),+o.amount,o.currency,Number(d.consent==='Yes'),state,
        'Shopify only / '+o.financial+' / '+o.fulfillment+(d.partial?' / First 5 items shown':'')]);
    }
    const writes=rows.length?[q(upsert,JSON.stringify(rows))]:[];
    writes.push(q(`UPDATE nx_history_progress SET cursor=?,through=?,synced=?,issue='',revision=revision+1
      WHERE id=1 AND revision=?`,next,next?end:0,next?s.synced:end,s.revision));
    await db.batch(writes);
  }catch(e){
    await q('UPDATE nx_history_progress SET issue=? WHERE id=1 AND revision=?',safeProblem(e),s.revision).run();
  }
}
