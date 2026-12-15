// Staged mirror + optional GET-only sender verification. No message sends or queue access.
import { probe } from './meta-probe.mjs';
import { ShopifyReader, ShopifyProblem, safeProblem } from '../../src/integrations/shopifyClient.ts';
import { classify, resolveOrderPhone } from '../../src/integrations/shopifyDryRun.ts';

// Worker APIs can require the global receiver. Keep errors stage-specific without logging requests.
async function shopifyFetch(url,init) {
  const stage=url.endsWith('/oauth/access_token')?'LOGIN':'GRAPHQL';
  try {
    // This Worker's compatibility date predates redirect:'error' support.
    // Never follow a Location with credentials. ShopifyReader rejects all non-2xx responses.
    return await globalThis.fetch(url,{...init,redirect:'manual'});
  } catch (err) {
    const cause=init.signal?.aborted?'TIMEOUT':
      /illegal invocation/i.test(err?.message||'')?'BINDING':
      /dns|resolve host/i.test(err?.message||'')?'DNS':
      /certificate|TLS/i.test(err?.message||'')?'TLS':'NETWORK';
    throw new ShopifyProblem(stage+'_'+cause);
  }
}

let reader, credentials;
export function shop(env) {
  if (!env.SHOPIFY_CLIENT_ID || !env.SHOPIFY_CLIENT_SECRET) throw Error('Not configured');
  if (!reader || credentials.clientId !== env.SHOPIFY_CLIENT_ID ||
      credentials.clientSecret !== env.SHOPIFY_CLIENT_SECRET) {
    const current = { clientId: env.SHOPIFY_CLIENT_ID, clientSecret: env.SHOPIFY_CLIENT_SECRET };
    credentials = current;
    reader = new ShopifyReader(async () => current,shopifyFetch);
  }
  return reader;
}

function classifyDetail(d, phone, blocked) {
  const o = d.order;
  if (o.cancelled) return ['CANCELLED','Cancelled in Shopify'];
  if (!o.cod || o.financial === 'PAID') return ['PREPAID','No pending COD'];
  if (blocked) return ['OPTED_OUT','Customer opted out'];
  if (o.fulfillment === 'ON_HOLD') return ['ON_HOLD','Shopify hold'];
  if (!phone.phone) return ['NEEDS_ACTION',phone.reason];
  if (d.consent !== 'Yes') return ['NEEDS_ACTION','WhatsApp consent missing'];
  if (!d.items.length) return ['NEEDS_ACTION','Missing order items'];
  const result = classify(o);
  if (result !== 'Preview') return ['NEEDS_ACTION',result];
  return ['AUTOMATION_OFF','Cloud preview only'];
}

const UPSERT = `INSERT INTO purchases
 (gid,id,number,customer,phone,token,created,updated,items,amount,consent,reason,state)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(gid) DO UPDATE SET
 updated=excluded.updated,items=excluded.items,amount=excluded.amount,
 consent=excluded.consent,customer=excluded.customer,phone=excluded.phone,
 state=CASE WHEN excluded.state IN ('OPTED_OUT','CANCELLED','PREPAID') THEN excluded.state
            WHEN purchases.state IN ('CONFIRMED','CUSTOMER_SUPPORT','OPTED_OUT') THEN purchases.state
            ELSE excluded.state END,
 reason=CASE WHEN excluded.state IN ('OPTED_OUT','CANCELLED','PREPAID') THEN excluded.reason
             WHEN purchases.state IN ('CONFIRMED','CUSTOMER_SUPPORT','OPTED_OUT') THEN purchases.reason
             ELSE excluded.reason END
 WHERE excluded.updated>purchases.updated AND purchases.epoch=0`;

// Bound each invocation and commit the cursor with the page. An interrupted page is replayable.
export async function sync(env, now=Date.now(), source,epoch=0) {
  if (epoch===0 ? env.MODE!=='shadow' : env.MODE!=='live'||!Number.isSafeInteger(epoch)||epoch<1)
    throw Error('Mismatched sync mode');
  const db=env.DB, stmt=(sql,...args)=>db.prepare(sql).bind(...args);
  const lease=now+120000;
  const claim=await stmt('UPDATE control SET lease=?,last_tick=? WHERE id=1 AND since=? AND lease<?',lease,now,epoch,now).run();
  if (!claim.meta.changes) return 'busy';
  try {
    const s=await db.prepare('SELECT * FROM control WHERE id=1').first();
    if (!source && !(env.SHOPIFY_CLIENT_ID && env.SHOPIFY_CLIENT_SECRET)) {
      await stmt("UPDATE control SET issue='WAITING_FOR_SHOPIFY',lease=0 WHERE id=1 AND lease=?",lease).run();
      return 'waiting';
    }
    const client=source || shop(env);
    const floor=Number(env.IMPORT_FROM);
    if (!Number.isSafeInteger(floor) || floor<=0 || floor>now) throw Error('Missing visibility cutoff');
    const end=s.page ? s.scan : now;
    const start=Math.max(floor,s.last_sync-120000);
    const filter="updated_at:>='"+new Date(start).toISOString()+"' AND updated_at:<='"+new Date(end).toISOString()+"'";
    const {orders,next}=await client.page(filter,s.page,6);
    if (next && next===s.page) throw Error('Invalid cursor');
    const writes=[];
    for (const item of orders) {
      if (item.test || item.created<floor || item.created>now || item.name==='#1301') continue;
      const known=await stmt('SELECT updated,epoch FROM purchases WHERE gid=?',item.id).first();
      if ((!item.cod && !known) || (known && known.updated>item.updated)) continue;
      // Validate one existing record on the first pass, even if copied from the laptop.
      if (known?.updated===item.updated && (s.last_sync || writes.length)) continue;
      const d=await client.codDetails(item.id), o=d.order;
      if (o.test || o.id!==item.id || o.created!==item.created || o.name!==item.name ||
          o.updated<item.updated || !Number.isFinite(+o.amount)) throw Error('Order changed');
      const phone=resolveOrderPhone(d.phones);
      const blocked=phone.phone && await stmt('SELECT 1 FROM optouts WHERE phone=?',phone.phone).first();
      const [state,reason]=classifyDetail(d,phone,blocked);
      if(known?.epoch) {
        // Never re-target an existing conversation to a different phone or modified order.
        writes.push(stmt(`UPDATE purchases SET updated=?,consent=?,
          state=CASE WHEN ? IN ('CANCELLED','PREPAID','OPTED_OUT') THEN ?
            WHEN state IN ('CONFIRMED','CUSTOMER_SUPPORT','OPTED_OUT') THEN state
            WHEN ?<>phone OR ?<>items OR ?<>amount THEN 'NEEDS_ACTION'
            WHEN ?='ON_HOLD' THEN 'ON_HOLD'
            WHEN ?='AUTOMATION_OFF' AND state='ON_HOLD' THEN 'AWAITING_CONFIRMATION'
            WHEN ?='AUTOMATION_OFF' THEN state ELSE ? END,
          reason=CASE WHEN ?<>phone OR ?<>items OR ?<>amount THEN 'Order details changed'
            WHEN ?='AUTOMATION_OFF' THEN '' ELSE ? END
          WHERE gid=? AND epoch=? AND updated<?`,o.updated,Number(d.consent==='Yes'),state,state,
          phone.phone,JSON.stringify(d.items),+o.amount,state,state,state,state,phone.phone,
          JSON.stringify(d.items),+o.amount,state,reason,o.id,known.epoch,o.updated));
        continue;
      }
      writes.push(stmt(UPSERT,o.id,'ord_'+crypto.randomUUID().replaceAll('-',''),o.name,
        d.customerName||'Customer',phone.phone,crypto.randomUUID().replaceAll('-',''),o.created,o.updated,
        JSON.stringify(d.items),+o.amount,Number(d.consent==='Yes'),reason,state));
    }
    writes.push(stmt(`UPDATE control SET page=?,scan=?,last_sync=?,issue='',lease=0
      WHERE id=1 AND since=? AND lease=?`,next||null,next?end:0,next?s.last_sync:end,epoch,lease));
    await db.batch(writes);
    return next?'more':'ok';
  } catch (error) {
    await stmt('UPDATE control SET issue=?,lease=0 WHERE id=1 AND lease=?',safeProblem(error),lease).run();
    throw Error('Shadow sync failed. Inspect control.issue');
  }
}

export default {
  async scheduled(_event,env) {
    const result=await sync(env);
    if(result==='ok'||result==='more') await probe(env);
  },
  async fetch() { return new Response(null,{status:404}); }
};
