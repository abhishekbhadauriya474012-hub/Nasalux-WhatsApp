import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createDatabase } from '../src/db.ts';
import { advanceClock } from '../src/clockService.ts';
import { createOrder, handleWhatsAppButtonTap } from '../src/orderService.ts';
import { loadConfig } from '../src/config.ts';
import { stagingServices } from '../src/staging.ts';
import { createWhatsAppProvider } from '../src/integrations/whatsappAdapter.ts';

test('staging owner form -> Meta template -> signed button -> only matching order confirmed; reminders stop',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'nasalux-wa-'));
 const phone='+919999991234';
 const config=loadConfig({mode:'live',stagingRecipient:phone,dbPath:path.join(dir,'orders.db'),
   dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'local-test-only'},
   meta:{accessToken:'fixture',phoneNumberId:'1234',appSecret:'fixture',webhookVerifyToken:'fixture',templateName:'nasalux_cod_order_confirm',templateLanguage:'en',apiVersion:'v25.0'}});
 const db=createDatabase(config.dbPath);
 const sends:any[]=[];
 const services=stagingServices(db,config,async (_url,init)=>{
   const payload=JSON.parse(String(init?.body));sends.push(payload);
   return Response.json({messages:[{id:'wamid.fixture.'+sends.length}]});
 });
 const a=services.owner.listen(0,'127.0.0.1'), b=services.callback.listen(0,'127.0.0.1');
 try {
   await Promise.all([a,b].map(s=>new Promise<void>(r=>s.once('listening',r))));
   const base=(s:typeof a)=>'http://127.0.0.1:'+(s.address() as AddressInfo).port;
   const origin=base(a),url=base(b)+'/webhooks/whatsapp';
   const headers={origin,authorization:'Basic '+Buffer.from('owner:test-only').toString('base64')};
   assert.equal((await fetch(origin+'/staging')).status,401);
   assert.equal((await fetch(base(b)+'/')).status,404);
   assert.equal((await fetch(base(b)+'/staging')).status,404);
   assert.equal((await fetch(url+'?hub.mode=subscribe&hub.verify_token=fixture&hub.challenge=159')).status,200);
   assert.equal(await (await fetch(url+'?hub.mode=subscribe&hub.verify_token=fixture&hub.challenge=159')).text(),'159');
   assert.equal((await fetch(origin+'/staging/sample',{method:'POST',headers,redirect:'manual'})).status,303);
   assert.equal((await fetch(origin+'/staging/sample',{method:'POST',headers,redirect:'manual'})).status,303);
   assert.equal(sends.length,1);
   assert.equal(sends[0].to,phone.slice(1));
   assert.equal(sends[0].template.components[0].parameters.length,5);
   const input={phone,customerName:'Second tester',paymentMethod:'COD' as const,amountInr:20,items:[{title:'Test item',qty:1,priceInr:20}]};
   assert.throws(()=>createOrder(db,{...input,phone:'+919999999998'},config));
   createOrder(db,{...input,orderNumber:'SECOND'},config);
   await services.tick();assert.equal(sends.length,2);
   const body=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'1234'},messages:[{
     id:'fixture-in',from:phone.slice(1),type:'button',button:{payload:sends[0].template.components[1].parameters[0].payload}}]}}]}]});
   const post=(sig:string)=>fetch(url,{method:'POST',body,headers:{'content-type':'application/json','x-hub-signature-256':sig}});
   assert.equal((await post('invalid')).status,401);
   const sig='sha256='+createHmac('sha256','fixture').update(body).digest('hex');
   assert.equal((await post(sig)).status,200);assert.equal((await post(sig)).status,200);
   const state=db.prepare('SELECT confirmation_status,reminders_stopped,next_reminder_at FROM orders WHERE order_number=?');
   assert.equal(state.get('NX-WA-STAGING-01')?.confirmation_status,'CUSTOMER_CONFIRMED');
   assert.equal(state.get('NX-WA-STAGING-01')?.reminders_stopped,1);
   assert.equal(state.get('NX-WA-STAGING-01')?.next_reminder_at,null);
   assert.equal(state.get('SECOND')?.confirmation_status,'AWAITING_CONFIRMATION');
   await Promise.all([services.tick(), services.tick()]);
   assert.equal(sends.length,3);
   assert.equal(sends[0].template.name,'nasalux_cod_order_confirm');
   assert.equal(sends[2].to,phone.slice(1));
   assert.equal(sends[2].template.name,'nasalux_cod_order_confirmed');
   assert.equal(sends[2].template.language.code,'en');
   assert.deepEqual(sends[2].template.components,[sends[0].template.components[0]]);
   assert.equal(state.get('NX-WA-STAGING-01')?.next_reminder_at,null);
   const secondTap=body.replace('fixture-in','fixture-new-id');
   const secondSig='sha256='+createHmac('sha256','fixture').update(secondTap).digest('hex');
   assert.equal((await fetch(url,{method:'POST',body:secondTap,headers:{'content-type':'application/json','x-hub-signature-256':secondSig}})).status,200);
   await services.tick();
   assert.equal(sends.length,3);
   db.prepare("UPDATE orders SET next_reminder_at='2000-01-01' WHERE order_number='SECOND'").run();
   await services.tick();assert.equal(sends.length,4);
   assert.equal(sends[3].template.components[1].parameters[0].payload,sends[1].template.components[1].parameters[0].payload);
   assert.equal(createWhatsAppProvider({...config,mode:'demo'}).name,'SimulatedWhatsAppProvider');
   const status=await (await fetch(origin+'/staging/status',{headers})).text();
   assert.match(status,/Reminders: stopped/);
   assert.match(status,/OUTBOUND \(confirmation receipt\).*SENT/);
   const page=await (await fetch(origin+'/staging',{headers})).text();
   const route=page.match(/action="(\/staging\/retry\/[^"]+)"/)?.[1]; assert.ok(route);
   const fresh=()=>fetch(origin+route,{method:'POST',headers,redirect:'manual'});
   await Promise.all([fresh(),fresh()]);
   assert.equal(sends.length,5);
   assert.equal(sends[4].template.components[0].parameters[1].text,'NX-WA-STAGING-01-R1');
   assert.equal(state.get('NX-WA-STAGING-01')?.confirmation_status,'CUSTOMER_CONFIRMED');
   const helpBody=body.replace('fixture-in','help-in').replace(sends[0].template.components[1].parameters[0].payload,
     sends[4].template.components[2].parameters[0].payload);
   const helpSig='sha256='+createHmac('sha256','fixture').update(helpBody).digest('hex');
   const tapHelp=()=>fetch(url,{method:'POST',body:helpBody,headers:{'content-type':'application/json','x-hub-signature-256':helpSig}});
   assert.equal((await tapHelp()).status,200);
   assert.equal((await tapHelp()).status,200);
   await services.tick();
   assert.equal(sends.length,6);
   assert.equal(sends[5].type,'text');
   assert.equal(sends[5].to,phone.slice(1));
   assert.match(sends[5].text.body,/Nasalux tester.*NX-WA-STAGING-01-R1/);
   assert.match(sends[5].text.body,/Nasalux team will contact you on WhatsApp/);
   assert.equal(state.get('NX-WA-STAGING-01-R1')?.confirmation_status,'ON_HOLD');
   assert.equal(state.get('NX-WA-STAGING-01-R1')?.next_reminder_at,null);
   assert.match(await (await fetch(origin+'/staging/status',{headers})).text(),/OUTBOUND \(help reply\).*SENT/);
   assert.match(await (await fetch(origin+'/staging',{headers})).text(),/Send fresh test order/);
 } finally { await Promise.all([a,b].map(s=>new Promise<void>(r=>s.close(()=>r())))); db.close(); rmSync(dir,{recursive:true,force:true}); }
});


test('fresh test order receives plain replies despite older help sessions, then sends one confirmation', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(),'nasalux-repeat-'));
  const phone = '+919999991234';
  const config = loadConfig({mode:'live',stagingRecipient:phone,dbPath:path.join(dir,'orders.db'),
    dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'fixture'},
    meta:{accessToken:'fixture',phoneNumberId:'1234',appSecret:'fixture',webhookVerifyToken:'fixture',
      templateName:'nasalux_cod_order_confirm',templateLanguage:'en',apiVersion:'v25.0'},
    mailboxMode:'local'});
  config.hermes.enabled = false;
  const db = createDatabase(config.dbPath);
  const sent:any[] = [];
  const services = stagingServices(db,config,async(_,init)=>{
    sent.push(JSON.parse(String(init?.body)));
    return Response.json({messages:[{id:'wamid.sample.'+sent.length}]});
  });
  const owner = services.owner.listen(0,'127.0.0.1'), cb = services.callback.listen(0,'127.0.0.1');
  try {
    await Promise.all([owner,cb].map(s=>new Promise<void>(r=>s.once('listening',r))));
    const base = (s:typeof owner) => 'http://127.0.0.1:'+(s.address() as AddressInfo).port;
    const origin = base(owner), headers = {origin,authorization:'Basic '+Buffer.from('owner:test-only').toString('base64')};
    const submit = async(path:string)=>assert.equal((await fetch(origin+path,{method:'POST',headers,redirect:'manual'})).status,303);
    const webhook = async(id:string,fields:object)=>{
      const body=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{
        metadata:{phone_number_id:'1234'},messages:[{from:phone.slice(1),timestamp:String(Math.floor(Date.now()/1000)),id,...fields}]}}]}]});
      const sig='sha256='+createHmac('sha256','fixture').update(body).digest('hex');
      assert.equal((await fetch(base(cb)+'/webhooks/whatsapp',{method:'POST',body,
        headers:{'content-type':'application/json','x-hub-signature-256':sig}})).status,200);
    };
    await submit('/staging/sample');
    const old = db.prepare('SELECT id FROM orders').get()!.id;
    await webhook('first-help',{type:'button',button:{payload:sent[0].template.components[2].parameters[0].payload}});
    await services.tick();
    await submit('/staging/retry/'+old);
    const latest = db.prepare('SELECT order_id FROM staging_sample_retries').get()!.order_id;
    const text = {type:'text',text:{body:'hye'}};
    await webhook('late',{...text,timestamp:'1000'});
    await webhook('unknown',{...text,context:{id:'unrecognized'}});
    await webhook('plain',text);
    await webhook('plain',text);
    const target = db.prepare('SELECT order_id FROM messages WHERE external_message_id=?');
    assert.deepEqual(target.all('plain').map(m=>m.order_id),[latest]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM whatsapp_inbox').get()?.n,2);
    assert.equal(db.prepare('SELECT reminders_stopped FROM orders WHERE id=?').get(latest)?.reminders_stopped,1);
    const tap = {type:'button',button:{payload:sent[2].template.components[1].parameters[0].payload}};
    await webhook('confirm',tap);
    await webhook('second-tap',tap);
    await services.tick();
    assert.equal(sent.length,4);
    assert.equal(sent[3].template.name,'nasalux_cod_order_confirmed');
    assert.match(await (await fetch(origin+'/staging/status',{headers})).text(),/CUSTOMER_CONFIRMED[\s\S]*confirmation receipt\).*SENT/);
    await webhook('quoted',{...text,context:{id:'wamid.sample.1'}});
    assert.equal(target.get('quoted')?.order_id,old);
    await webhook('explicit',{type:'text',text:{body:'question about NX-WA-STAGING-01'}});
    assert.equal(target.get('explicit')?.order_id,old);
  } finally {
    await Promise.all([owner,cb].map(s=>new Promise<void>(r=>s.close(()=>r()))));
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('staging sends at 0, 2 and 4 hours only, then accepts a late confirmation',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'nasalux-wa-gap-'));
 const phone='+919999991234';
 const config=loadConfig({mode:'live',stagingRecipient:phone,dbPath:path.join(dir,'orders.db'),
   dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'fixture'},
   mailboxMode:'local'});
 let db=createDatabase(config.dbPath);
 const names:string[]=[];
 const transport:typeof fetch=async (_url,init)=>{
   names.push(JSON.parse(String(init?.body)).template.name);
   return Response.json({messages:[{id:'wamid.gap.'+names.length}]});
 };
 try {
   const order=createOrder(db,{orderNumber:'SILENT',customerName:'Tester',phone,paymentMethod:'COD',
     amountInr:499,items:[{title:'Sample',qty:1,priceInr:499}],whatsappOptIn:true},config).order;
   const worker=stagingServices(db,config,transport);
   await worker.tick();
   for (const count of [1,2]) {
     advanceClock(db,{minutes:119});
     await worker.tick();
     assert.equal(names.length,count);
     advanceClock(db,{minutes:1});
     await worker.tick();
     assert.equal(names.length,count+1);
   }
   const state=()=>db.prepare('SELECT * FROM orders WHERE id=?').get(order.id)!;
   assert.equal(state().reminders_stopped,1);
   assert.equal(state().next_reminder_at,null);
   assert.deepEqual(names,Array(3).fill(config.meta.templateName));
   // Simulate the legacy timeout left by an older version.
   db.prepare("UPDATE orders SET reminders_stopped=0,next_reminder_at='2020-01-01' WHERE id=?").run(order.id);
   db.close();
   db=createDatabase(config.dbPath);
   const restarted=stagingServices(db,config,transport);
   advanceClock(db,{hours:72});
   await restarted.tick();
   assert.equal(names.length,3);
   assert.equal(state().confirmation_status,'AWAITING_CONFIRMATION');
   assert.equal(state().needs_action,0);
   assert.equal(state().reminders_stopped,1);
   assert.equal(state().next_reminder_at,null);
   handleWhatsAppButtonTap(db,{orderId:order.id,fromPhone:phone,buttonId:'confirm',actionToken:order.actionToken},config);
   await restarted.tick();
   assert.equal(state().confirmation_status,'CUSTOMER_CONFIRMED');
   assert.equal(names[3],'nasalux_cod_order_confirmed');
 } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test('help sends one text only, rejected receipt preserves confirmation across restart',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'nasalux-wa-receipt-'));
 const phone='+919999991234';
 const config=loadConfig({mode:'live',stagingRecipient:phone,dbPath:path.join(dir,'orders.db'),
   dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'fixture'},
   mailboxMode:'local'});
 config.meta.confirmedTemplateName='custom_receipt';
 const db=createDatabase(config.dbPath);
 const names:string[]=[];
 const transport:typeof fetch=async (_url,init)=>{
   const payload=JSON.parse(String(init?.body));
   names.push(payload.template?.name ?? payload.type);
   return payload.template?.name==='custom_receipt' || payload.type==='text'
     ? Response.json({error:{code:132001}},{status:400})
     : Response.json({messages:[{id:'wamid.fixture.'+names.length}]});
 };
 try {
   const worker=stagingServices(db,config,transport);
   const sample=(orderNumber:string)=>createOrder(db,{orderNumber,customerName:'Tester',phone,paymentMethod:'COD',
     amountInr:20,items:[{title:'Sample',qty:1,priceInr:20}],whatsappOptIn:true},config).order;
   const help=sample('HELP'), confirmed=sample('RECEIPT');
   await worker.tick();
   const tapHelp=()=>handleWhatsAppButtonTap(db,{orderId:help.id,fromPhone:phone,buttonId:'help',actionToken:help.actionToken},config);
   tapHelp();
   await worker.tick();
   assert.equal(tapHelp().idempotent,true);
   await worker.tick();
   assert.deepEqual(names.slice(2),['text']);
   const held=db.prepare('SELECT * FROM orders WHERE id=?').get(help.id)!;
   assert.equal(held.action_reason,'CUSTOMER_REQUESTED_HELP');
   assert.equal(held.needs_action,1);
   assert.equal(held.reminders_stopped,1);
   assert.equal(held.attempts_count,1);
   const confirm=()=>handleWhatsAppButtonTap(db,{orderId:confirmed.id,fromPhone:phone,buttonId:'confirm',actionToken:confirmed.actionToken},config);
   confirm();
   await stagingServices(db,config,transport).tick();
   assert.equal(confirm().idempotent,true);
   await stagingServices(db,config,transport).tick();
   assert.deepEqual(names.slice(2),['text','custom_receipt']);
   const order=db.prepare('SELECT * FROM orders WHERE id=?').get(confirmed.id)!;
   assert.equal(order.confirmation_status,'CUSTOMER_CONFIRMED');
   assert.equal(order.reminders_stopped,1);
   assert.equal(order.needs_action,1);
   assert.equal(order.attempts_count,1);
   assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE order_id=? AND delivery_status='FAILED'").get(confirmed.id)?.n,1);
 } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});

test('rejected sample permits one explicit fresh order per failure and preserves its history',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'nasalux-wa-retry-'));
 const config=loadConfig({mode:'live', stagingRecipient:'+919999991234', dbPath:path.join(dir,'orders.db'),
   dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'fixture'}});
 const db=createDatabase(config.dbPath);
 let sends=0;
 const services=stagingServices(db,config,async()=>{
   sends++;
   return sends===1 ? Response.json({error:{code:132001,message:'fixture'}},{status:400})
                    : Response.json({messages:[{id:'wamid.fixture.accepted'}]});
 });
 const server=services.owner.listen(0,'127.0.0.1');
 try {
   await new Promise<void>(r=>server.once('listening',r));
   const origin='http://127.0.0.1:'+(server.address() as AddressInfo).port;
   const headers={origin,authorization:'Basic '+Buffer.from('owner:test-only').toString('base64')};
   const post=(p:string)=>fetch(origin+p,{method:'POST',headers,redirect:'manual'});
   assert.equal((await post('/staging/sample')).status,303);
   assert.match(await (await fetch(origin+'/staging/status',{headers})).text(),/HTTP 400, Meta code 132001/);
   db.prepare("UPDATE messages SET failure_reason='Meta rejected the template. Check template, recipient, token and API version.' WHERE delivery_status='FAILED'").run();
   const page=await (await fetch(origin+'/staging',{headers})).text();
   const route=page.match(/action="(\/staging\/retry\/[^"]+)"/)?.[1]; assert.ok(route);
   await post('/staging/sample'); assert.equal(sends,1);
   await Promise.all([post(route),post(route)]); assert.equal(sends,2);
   assert.match(await (await fetch(origin+'/staging/status',{headers})).text(),/STAGING-01-R1/);
   assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE confirmation_status='ON_HOLD'").get()?.n,1);
 } finally {await new Promise<void>(r=>server.close(()=>r()));db.close();rmSync(dir,{recursive:true,force:true});}
});
test('manual replies require owner login and a recent verified inbound, use Meta text once and track status',async()=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'nasalux-owner-'));
 const phone='+919999991234';
 const config=loadConfig({mode:'live',stagingRecipient:phone,dbPath:path.join(dir,'orders.db'),
   dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'local-test-only'},
   meta:{accessToken:'fixture',phoneNumberId:'1234',appSecret:'fixture',webhookVerifyToken:'fixture',templateName:'nasalux_cod_order_confirm',templateLanguage:'en',apiVersion:'v25.0'},
   mailboxMode:'local'});
 const db=createDatabase(config.dbPath);
 const sends:any[]=[];
 let reject=false, timeout=false;
 const services=stagingServices(db,config,async (url,init)=>{
   assert.equal(url,'https://graph.facebook.com/v25.0/1234/messages');
   assert.equal(new Headers(init?.headers).get('authorization'),'Bearer fixture');
   const payload=JSON.parse(String(init?.body));sends.push(payload);
   if(timeout) throw Error('private transport details');
   if(reject) return Response.json({error:{code:10,message:'private Meta details'}},{status:400});
   return Response.json({messages:[{id:'wamid.fixture.'+sends.length}]});
 });
 const owner=services.owner.listen(0,'127.0.0.1'), callback=services.callback.listen(0,'127.0.0.1');
 try {
   await Promise.all([owner,callback].map(s=>new Promise<void>(r=>s.once('listening',r))));
   const base=(s:typeof owner)=>'http://127.0.0.1:'+(s.address() as AddressInfo).port;
   const origin=base(owner);
   const auth={origin,authorization:'Basic '+Buffer.from('owner:test-only').toString('base64'),'content-type':'application/json'};
   const login=await fetch(origin+'/api/auth/login',{method:'POST',headers:auth,body:JSON.stringify({password:'test-only'})});
   assert.equal(login.status,200);
   const headers={...auth,cookie:login.headers.get('set-cookie')!.split(';')[0]};
   await fetch(origin+'/staging/sample',{method:'POST',headers,redirect:'manual'});
   const orderId=String(db.prepare('SELECT id FROM orders').get()!.id);
   const path='/api/orders/'+orderId;
   const endpoint=origin+path+'/owner-reply';
   const detail=async()=> (await fetch(origin+path,{headers})).json();
   const post=(data:object,extra:Record<string,string>={})=>fetch(endpoint,{method:'POST',headers:{...headers,...extra},body:JSON.stringify(data)});
   const hook=async(value:object)=>{
     const body=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'1234'},...value}}]}]});
     const sig='sha256='+createHmac('sha256','fixture').update(body).digest('hex');
     const res=await fetch(base(callback)+'/webhooks/whatsapp',{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':sig},body});
     assert.equal(res.status,200);
   };
   const input={text:'  How can I help?  ',resolveAction:true,requestId:'send-once-1',toPhone:'+919999990000'};
   assert.equal((await post(input,{cookie:''})).status,401);
   assert.equal((await post(input,{origin:'https://untrusted.example'})).status,403);
   assert.equal((await fetch(base(callback)+path+'/owner-reply',{method:'POST',headers,body:JSON.stringify(input)})).status,404);
   assert.equal((await fetch(origin+path+'/cancel',{method:'POST',headers})).status,403);
   assert.equal((await post(input)).status,403);
   assert.equal(sends.length,1);
   const timestamp=Math.floor(Date.now()/1000);
   const tap=(at:number)=>hook({messages:[{id:'tap'+at,from:phone.slice(1),type:'button',timestamp:String(at),
     button:{payload:sends[0].template.components[2].parameters[0].payload}}]});
   await tap(timestamp-86401);
   assert.equal((await post(input)).status,403);
   await tap(timestamp);
   await services.tick();
   assert.equal(sends.length,2);
   assert.equal((await detail()).replyBlocked,null);
   assert.equal((await post({text:' '})).status,400);
   assert.equal((await post({text:'x'.repeat(4097)})).status,400);
   db.prepare('UPDATE orders SET whatsapp_opt_in=0').run();
   assert.equal((await post(input)).status,403);
   db.prepare("UPDATE orders SET whatsapp_opt_in=1,phone='+919999990000'").run();
   assert.equal((await post(input)).status,403);
   db.prepare('UPDATE orders SET phone=?').run(phone);

   reject=true;
   const bad=await post({...input,requestId:'reject-once'});
   assert.equal(bad.status,502);
   const failed=await bad.json();
   assert.match(failed.error,/Meta code 10/);
   assert.doesNotMatch(JSON.stringify(failed),/private Meta details/);
   assert.equal(failed.message.deliveryStatus,'FAILED');
   assert.equal(failed.order.actionReason,'CUSTOMER_REQUESTED_HELP');
   assert.equal(failed.order.needsAction,1);
   reject=false;
   const twice=await Promise.all([post(input),post(input)]);
   assert.deepEqual(twice.map(r=>r.status).sort(),[200,409]);
   const sent=await twice.find(r=>r.status===200)!.json();
   assert.equal(sent.message.deliveryStatus,'SENT');
   assert.equal(sent.order.needsAction,0);
   assert.equal(sent.order.confirmationStatus,'ON_HOLD');
   assert.equal('dispatchStatus' in sent.order,false);
   assert.equal(sent.order.remindersStopped,1);
   assert.equal(sends.length,4);
   assert.equal(sends[3].type,'text');
   assert.equal(sends[3].text.body,'How can I help?');
   assert.equal(sends[3].to,phone.slice(1));
   const status=(id:string,status:string)=>hook({statuses:[{id,status,recipient_id:phone.slice(1),timestamp:String(timestamp)}]});
   await status('wamid.fixture.4','read');
   assert.equal((await detail()).messages.find((m:any)=>m.id===sent.message.id).deliveryStatus,'READ');
   const again=await post({text:'Another reply',resolveAction:false});
   assert.equal(again.status,200);
   await status('wamid.fixture.5','failed');
   assert.equal((await detail()).order.needsAction,1);
   timeout=true;
   const unknown=await post({text:'Timeout test',resolveAction:true});
   assert.equal(unknown.status,502);
   assert.match((await unknown.json()).error,/outcome unknown/);
   await services.tick();
   assert.equal(sends.length,6);
   assert.equal((await detail()).order.needsAction,1);
   const customer=(text:string)=>hook({messages:[{id:'in-'+text,from:phone.slice(1),type:'text',
     timestamp:String(timestamp),context:{id:'wamid.fixture.4'},text:{body:text}}]});
   db.prepare('DELETE FROM whatsapp_reply_windows').run();
   await customer('Can you help with the address?');
   assert.equal((await detail()).replyBlocked,null);
   assert.match((await detail()).order.actionReason,/address/);
   await customer('STOP');
   assert.equal((await detail()).order.confirmationStatus,'OPTED_OUT');
   assert.equal((await post({text:'Should not send'})).status,403);
   assert.equal(sends.length,6);
 } finally {
   await Promise.all([owner,callback].map(s=>new Promise<void>(r=>s.close(()=>r()))));
   db.close(); rmSync(dir,{recursive:true,force:true});
 }
});

test('signed replies across ten orders route once, survive replays and preserve the original service window', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nasalux-inbox-'));
  const phone = '+919999991234';
  const config = loadConfig({mode:'live', stagingRecipient:phone, dbPath:path.join(dir,'orders.db'),
    dashboardAuth:{enabled:true, adminPassword:'test-only', sessionSecret:'local-test-only'},
    meta:{accessToken:'fixture',phoneNumberId:'1234',appSecret:'fixture',webhookVerifyToken:'fixture',
      templateName:'nasalux_cod_order_confirm',templateLanguage:'en',apiVersion:'v25.0'},
    mailboxMode:'local'});
  config.hermes.enabled = false;
  const db = createDatabase(config.dbPath);
  let sends = 0;
  const services = stagingServices(db,config,async () =>
    Response.json({messages:[{id:'outbound-'+(++sends)}]}));
  const owner = services.owner.listen(0,'127.0.0.1');
  const callback = services.callback.listen(0,'127.0.0.1');
  try {
    await Promise.all([owner, callback].map(s=>new Promise<void>(r=>s.once('listening',r))));
    const base = (s:typeof owner) => 'http://127.0.0.1:'+(s.address() as AddressInfo).port;
    const origin = base(owner);
    const auth = {origin,authorization:'Basic '+Buffer.from('owner:test-only').toString('base64'),
      'content-type':'application/json'};
    const login = await fetch(origin+'/api/auth/login',{method:'POST',headers:auth,body:JSON.stringify({password:'test-only'})});
    const headers = {...auth,cookie:login.headers.get('set-cookie')!.split(';')[0]};
    const inboxUrl = origin+'/api/whatsapp-inbox';
    const inbox = async () => (await (await fetch(inboxUrl,{headers})).json()).items;
    const detail = async (id:string) => (await fetch(origin+'/api/orders/'+id,{headers})).json();
    const create = (i:number) => createOrder(db,{orderNumber:'NX-R'+i, customerName:'Tester',phone,
      paymentMethod:'COD',amountInr:499,items:[{title:'Sample',qty:1,priceInr:499}],whatsappOptIn:true},config).order.id;
    const now = Math.floor(Date.now()/1000);
    let batch = 0;
    const inbound = async (id:string,bodyText:string,quote?:string,at=now) => {
      const body = JSON.stringify({object:'whatsapp_business_account',entry:[{id:String(++batch),
        changes:[{field:'messages',value:{metadata:{phone_number_id:'1234'},messages:[{
          from:phone.slice(1),id,timestamp:String(at),type:'text',text:{body:bodyText},context:quote?{id:quote}:undefined,
        }]}}]}]});
      const signature = 'sha256='+createHmac('sha256','fixture').update(body).digest('hex');
      const res = await fetch(base(callback)+'/webhooks/whatsapp',{method:'POST',body,
        headers:{'content-type':'application/json','x-hub-signature-256':signature}});
      assert.equal(res.status,200);
    };
    const matches = (id:string) => db.prepare("SELECT order_id FROM messages WHERE external_message_id=? AND direction='INBOUND'")
      .all(id).map(row=>row.order_id);
    const first = create(1);
    await services.tick();
    await inbound('single','Please help');
    assert.deepEqual(matches('single'),[first]);
    const ids = [first,...Array.from({length:9},(_,i)=>create(i+2))];
    await services.tick();
    assert.equal(sends,10);
    const before = db.prepare('SELECT * FROM orders ORDER BY id').all();
    await inbound('plain','Where is my order?',undefined,now-90000);
    await inbound('plain','Where is my order?',undefined,now-90000);
    assert.deepEqual(matches('plain'),[]);
    assert.deepEqual(db.prepare('SELECT * FROM orders ORDER BY id').all(),before);
    assert.equal((await fetch(inboxUrl,{headers:auth})).status,401);
    assert.equal((await fetch(base(callback)+'/api/whatsapp-inbox')).status,404);
    const items = await inbox();
    assert.equal(items.length,1);
    assert.equal(items[0].orders.length,10);
    const assign = (orderId:string,requestOrigin=origin) => fetch(inboxUrl+'/'+items[0].id+'/assign',{
      method:'POST', headers:{...headers,origin:requestOrigin}, body:JSON.stringify({orderId,text:'ignore client text'})});
    assert.equal((await assign(first,'https://example.invalid')).status,403);
    const requests = await Promise.all([assign(ids[4]),assign(ids[4])]);
    assert.deepEqual(requests.map(r=>r.status).sort(),[200,409]);
    assert.deepEqual(matches('plain'),[ids[4]]);
    const assigned = await detail(ids[4]);
    assert.match(assigned.replyBlocked,/24-hour/);
    assert.equal(assigned.messages.at(-1).body,'Where is my order?');
    assert.equal(assigned.order.confirmationStatus,'ON_HOLD');
    assert.equal((await detail(ids[5])).order.remindersStopped,0);
    await inbound('plain','Where is my order?',undefined,now-90000);
    assert.deepEqual(await inbox(),[]);
    assert.deepEqual(matches('plain'),[ids[4]]);
    await inbound('quoted','Please help','outbound-5');
    assert.deepEqual(matches('quoted'),[ids[4]]);
    assert.equal((await detail(ids[4])).replyBlocked,null);
    await inbound('exact','Regarding NX-R10, please help');
    assert.deepEqual(matches('exact'),[ids[9]]);
    await inbound('unknown','Question','missing-quote');
    assert.equal((await inbox()).length,1);
    await inbound('stop','STOP');
    assert.deepEqual(matches('stop'),[]);
    assert.equal((await inbox()).length,2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE reminders_stopped=0 OR whatsapp_opt_in=1').get()?.n,0);
    assert.equal(sends,10);
  } finally {
    await Promise.all([owner,callback].map(s=>new Promise<void>(r=>s.close(()=>r()))));
    db.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('Need Help decisions close only the reviewed conversation and do not send or ship', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(),'nasalux-chat-'));
  const phone = '+919999991234';
  const config = loadConfig({mode:'live', stagingRecipient:phone, dbPath:path.join(dir,'chat.db'),
    dashboardAuth:{enabled:true,adminPassword:'test-only',sessionSecret:'test-session'},
    meta:{accessToken:'fixture',phoneNumberId:'1234',appSecret:'fixture',webhookVerifyToken:'fixture',
      templateName:'nasalux_cod_order_confirm',templateLanguage:'en',apiVersion:'v25.0'},
    mailboxMode:'local'});
  config.hermes.enabled = false;
  const db = createDatabase(config.dbPath);
  let sent = 0;
  const services = stagingServices(db,config,async()=>Response.json({messages:[{id:'out-'+(++sent)}]}));
  const owner = services.owner.listen(0,'127.0.0.1');
  const callback = services.callback.listen(0,'127.0.0.1');
  try {
    await Promise.all([owner,callback].map(s=>new Promise<void>(r=>s.once('listening',r))));
    const base = (s:typeof owner) => 'http://127.0.0.1:'+(s.address() as AddressInfo).port;
    const origin = base(owner);
    const auth = {origin,authorization:'Basic '+Buffer.from('owner:test-only').toString('base64'),'content-type':'application/json'};
    const login = await fetch(origin+'/api/auth/login',{method:'POST',headers:auth,body:JSON.stringify({password:'test-only'})});
    const headers = {...auth,cookie:login.headers.get('set-cookie')!.split(';')[0]};
    await fetch(origin+'/staging/sample',{method:'POST',headers,redirect:'manual'});
    const order = db.prepare('SELECT id,action_token FROM orders').get()!;
    const id = String(order.id);
    const url = origin+'/api/orders/'+id;
    const detail = async () => (await fetch(url,{headers})).json();
    const decide = (action:string,revision:string,edits={}) => fetch(url+'/conversation',{
      method:'POST',headers:{...headers,...edits},body:JSON.stringify({action,revision})});
    const taps = () => handleWhatsAppButtonTap(db,{orderId:id,fromPhone:phone,actionToken:String(order.action_token),buttonId:'help'},config);
    let seq=0;
    const reply = async (text:string) => {
      const body = JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',
        value:{metadata:{phone_number_id:'1234'},messages:[{id:'reply-'+(++seq),type:'text',from:phone.slice(1),
        timestamp:String(Math.floor(Date.now()/1000)),text:{body:text}}]}}]}]});
      const sig='sha256='+createHmac('sha256','fixture').update(body).digest('hex');
      assert.equal((await fetch(base(callback)+'/webhooks/whatsapp',{method:'POST',headers:{
        'content-type':'application/json','x-hub-signature-256':sig},body})).status,200);
    };
    assert.equal((await detail()).conversation,null);
    assert.equal((await decide('confirm','invalid')).status,409);
    taps();
    assert.equal((await detail()).conversation.sending,true);
    await services.tick();
    assert.equal(sent,2);
    const active = await detail();
    assert.equal(active.order.conversationStatus,'OPEN');
    for (const key of ['end','cancel','confirm']) assert.equal(active.conversation[key],true);
    const rev = active.conversation.revision;
    assert.equal((await decide('end',rev,{cookie:''})).status,401);
    assert.equal((await decide('cancel',rev,{origin:'https://other.invalid'})).status,403);
    assert.equal((await decide('ship',rev)).status,400);
    assert.equal((await fetch(base(callback)+'/api/orders/'+id+'/conversation',{method:'POST',headers})).status,404);
    assert.equal((await decide('end',rev)).status,200);
    const closed = await detail();
    assert.equal(closed.order.conversationStatus,'CLOSED');
    assert.equal(closed.order.needsAction,0);
    assert.equal(closed.order.confirmationStatus,'ON_HOLD');
    assert.equal('dispatchStatus' in closed.order,false);
    assert.equal(closed.order.remindersStopped,1);
    assert.equal('handoffs' in closed,false);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM owner_alerts WHERE status='OPEN'").get()?.n,0);
    assert.equal((await decide('end',rev)).status,409);
    assert.equal((await fetch(url+'/owner-reply',{method:'POST',headers,body:JSON.stringify({text:'should be blocked'})})).status,403);
    assert.match(await (await fetch(origin+'/staging',{headers})).text(),/Send fresh test order/);
    await reply('I have a new question');
    const reopened = await detail();
    assert.equal(reopened.order.conversationStatus,'OPEN');
    assert.equal(reopened.order.needsAction,1);
    assert.equal(reopened.replyBlocked,null);
    assert.ok(reopened.timeline.some((e:any)=>e.eventType==='CONVERSATION_REOPENED'));
    assert.equal((await decide('cancel',rev)).status,409);
    await reply('Please confirm the order');
    assert.equal((await decide('end',reopened.conversation.revision)).status,409);
    const fresh = (await detail()).conversation.revision;
    const clicks = await Promise.all([decide('confirm',fresh),decide('confirm',fresh)]);
    assert.deepEqual(clicks.map(r=>r.status).sort(),[200,409]);
    const confirmed = await detail();
    assert.equal(confirmed.order.confirmationStatus,'CUSTOMER_CONFIRMED');
    assert.equal('dispatchStatus' in confirmed.order,false);
    assert.equal(confirmed.order.nextActionLabel,'Confirmed');
    assert.equal(confirmed.order.confirmationBadge,'Chat Confirmed (Manual)');
    assert.equal(confirmed.order.conversationStatus,'CLOSED');
    assert.equal('handoffs' in confirmed,false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master WHERE name=\'dispatch_handoffs\'').get()?.n,0);
    assert.ok(confirmed.timeline.some((e:any)=>e.eventType==='CHAT_CONFIRMED' && e.actor==='OPERATOR'));
    await reply('Actually, please cancel');
    const after = await detail();
    assert.equal(after.order.conversationStatus,'OPEN');
    assert.equal(after.order.confirmationStatus,'CUSTOMER_CONFIRMED');
    assert.equal((await decide('cancel',after.conversation.revision)).status,200);
    const cancelled = await detail();
    assert.equal(cancelled.order.confirmationStatus,'CANCELLED');
    assert.equal('dispatchStatus' in cancelled.order,false);
    assert.equal('handoffs' in cancelled,false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master WHERE name=\'dispatch_handoffs\'').get()?.n,0);
    assert.equal(cancelled.order.conversationStatus,'CLOSED');
    assert.equal(cancelled.order.needsAction,0);
    assert.equal((await decide('confirm',cancelled.conversation.revision)).status,409);
    await reply('Is the cancellation complete?');
    const followUp = await detail();
    assert.equal(followUp.order.conversationStatus,'OPEN');
    assert.equal(followUp.order.confirmationStatus,'CANCELLED');
    assert.equal(followUp.replyBlocked,null);
    assert.equal(followUp.conversation.confirm,false);
    assert.equal(followUp.conversation.cancel,false);
    await services.tick();
    assert.equal(sent,2);
  } finally {
    await Promise.all([owner,callback].map(s=>new Promise<void>(r=>s.close(()=>r()))));
    db.close();rmSync(dir,{recursive:true,force:true});
  }
});
