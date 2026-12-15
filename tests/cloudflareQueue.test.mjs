import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import worker from '../deploy/whatsapp-edge/worker.mjs';
import { cloudflareInbox } from '../dist/src/integrations/cloudflareQueue.js';
import { loadConfig } from '../dist/src/config.js';
import { createDatabase } from '../dist/src/db.js';
import { stagingServices, NASALUX_SENDER_ID } from '../dist/src/staging.js';
import { createOrder } from '../dist/src/orderService.js';
import { advanceClock } from '../dist/src/clockService.js';

const url = 'https://example.invalid/webhooks/whatsapp';
const phone = '+919999991234';
const cfg = loadConfig({mode:'live', stagingRecipient:phone,
  dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'local-test-only'},
  meta:{phoneNumberId:NASALUX_SENDER_ID,appSecret:'fixture',accessToken:'fixture',webhookVerifyToken:'test',
    apiVersion:'v25.0',templateLanguage:'en',templateName:'nasalux_cod_order_confirm'}});
const settings = {CF_ACCOUNT_ID:'1'.repeat(32), CF_QUEUE_ID:'2'.repeat(32), CF_QUEUE_TOKEN:'mock'};
const env = send => ({META_APP_SECRET:'fixture',META_WEBHOOK_VERIFY_TOKEN:'test',INCOMING:{send}});
function request(payload, sender=NASALUX_SENDER_ID, secret='fixture') {
  const body = JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',
    value:{metadata:{phone_number_id:sender},messages:[{from:phone.slice(1),id:'evt',type:'button',button:{payload}}]}}]}]});
  const signature = 'sha256=' + createHmac('sha256',secret).update(body).digest('hex');
  return new Request(url,{method:'POST',body,headers:{'x-hub-signature-256':signature}});
}
test('challenge verification, route isolation, bad signatures, other sender and queue outage',async()=>{
  let sent = 0;
  const context = env(async()=>{sent++;throw Error('unavailable')});
  const run = r => worker.fetch(r,context);
  const query = '?hub.mode=subscribe&hub.challenge=321&hub.verify_token=';
  assert.equal(await (await run(new Request(url+query+'test'))).text(),'321');
  assert.equal((await run(new Request(url+query+'wrong'))).status,403);
  assert.equal((await run(new Request(url+'/staging'))).status,404);
  assert.equal((await run(request('x',NASALUX_SENDER_ID,'wrong'))).status,401);
  assert.equal(await (await run(request('x','999'))).text(),'IGNORED');
  assert.equal((await run(request('x'.repeat(96000)))).status,413);
  assert.equal(sent,0);
  assert.equal((await run(request('x'))).status,503);
  assert.equal(sent,1);
});

function queue(rows,acks) {
  return async (endpoint,options)=>{
    assert.equal(options.redirect,'error');
    assert.ok(endpoint.startsWith('https://api.cloudflare.com/client/v4/accounts/'));
    if (endpoint.endsWith('/pull')) return Response.json({success:true,result:{messages:rows.splice(0)}});
    assert.ok(endpoint.endsWith('/ack'));
    acks.push(JSON.parse(options.body));
    return Response.json({success:true,result:{}});
  };
}
test('offline confirmation is encrypted, replay-safe and applied before the overdue reminder',async t=>{
  const db=createDatabase(':memory:'); t.after(()=>db.close());
  const rows=[], acks=[], sends=[];
  const drain=cloudflareInbox(db,cfg,settings,queue(rows,acks));
  const services=stagingServices(db,cfg,async (_,opts)=>{
    sends.push(JSON.parse(opts.body));
    return Response.json({messages:[{id:'wamid.'+sends.length}]});
  },drain);
  createOrder(db,{phone,customerName:'Test',paymentMethod:'COD',amountInr:20,orderNumber:'CF-1',
    items:[{title:'Fixture',qty:1,priceInr:20}],whatsappOptIn:true},cfg);
  await services.tick();
  const payload=sends[0].template.components[1].parameters[0].payload;
  const response=await worker.fetch(request(payload),env(async (body,opts)=>{
    assert.equal(opts.contentType,'text');
    assert.ok(!body.includes(payload) && !body.includes(phone.slice(1)));
    rows.push({body,lease_id:'1',timestamp_ms:1},
      {body:Buffer.from(body).toString('base64'),lease_id:'2',timestamp_ms:2});
  }));
  assert.equal(await response.text(),'QUEUED');
  advanceClock(db,{minutes:125});
  await services.tick();
  assert.equal(db.prepare('SELECT count(*) AS n FROM webhook_events').get().n,1);
  assert.equal(db.prepare('SELECT confirmation_status FROM orders').get().confirmation_status,'CUSTOMER_CONFIRMED');
  assert.deepEqual(sends.map(x=>x.template.name),['nasalux_cod_order_confirm','nasalux_cod_order_confirmed']);
  assert.deepEqual(acks,[{acks:[{lease_id:'1'},{lease_id:'2'}],retries:[]}]);
});
test('tampered ciphertext is retried, never acknowledged. API failure stops the sending cycle',async t=>{
  const db=createDatabase(':memory:'); t.after(()=>db.close());
  const rows=[],acks=[];
  await worker.fetch(request('test'),env(async body=>rows.push({body:body.slice(0,-12)+'AAAAAAAAAAAA',lease_id:'3'})));
  await assert.rejects(cloudflareInbox(db,cfg,settings,queue(rows,acks))(),/review/);
  assert.deepEqual(acks,[{acks:[],retries:[{lease_id:'3',delay_seconds:60}]}]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM webhook_events').get().n,0);
  const drain=cloudflareInbox(db,cfg,settings,async()=>new Response('',{status:403}));
  const services=stagingServices(db,cfg,async()=>assert.fail('Unexpected send'),drain);
  await assert.rejects(services.tick(),/HTTP 403/);
  assert.throws(()=>cloudflareInbox(db,cfg,{...settings,CF_QUEUE_ID:'wrong'}),/CF_QUEUE_ID/);
});
