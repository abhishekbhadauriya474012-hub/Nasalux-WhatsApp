import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import type {AddressInfo} from 'node:net';
import {ShopifyReader,SHOP_DOMAIN} from '../src/integrations/shopifyClient.ts';
import {ShopifySync} from '../src/integrations/shopifySync.ts';
import {loadCredentials,saveCredentials} from '../src/integrations/shopifyVault.ts';
import {createDatabase} from '../src/db.ts';
import {loadConfig} from '../src/config.ts';
import {stagingServices} from '../src/staging.ts';

const fixture={clientId:'shopify-client-fixture',clientSecret:'fake-private-fixture-123456'};
const login=async()=>fixture;
const instant=Date.parse('2026-12-14T12:00:00Z');
const row=(id=1,updated=instant)=>({
  id:'gid://shopify/Order/'+id,name:'#'+id,createdAt:new Date(instant-60000).toISOString(),
  updatedAt:new Date(updated).toISOString(),cancelledAt:null,test:false,
  currentTotalPriceSet:{shopMoney:{amount:'499.00',currencyCode:'INR'}},
  paymentGatewayNames:['Cash on Delivery (COD)'],displayFinancialStatus:'PENDING',displayFulfillmentStatus:'UNFULFILLED',
  phone:'must-not-leak'
});
const auth=()=>Response.json({access_token:'fake-shop-token',expires_in:86399});
const ok=(nodes:any[]=[row()],cursor:string|null=null,scope='read_orders',domain=SHOP_DOMAIN)=>Response.json({
  data:{shop:{myshopifyDomain:domain},currentAppInstallation:{accessScopes:[{handle:scope}]},
    orders:{nodes,pageInfo:{hasNextPage:!!cursor,endCursor:cursor}}}
});
const send=(fn:(r:Request)=>Response|Promise<Response>):typeof fetch=>async(input,init)=>{
  const req=new Request(input,init);
  assert.equal(req.redirect,'error');
  assert.equal(new URL(req.url).origin,'https://'+SHOP_DOMAIN);
  assert.equal(req.method,'POST');
  if(req.url.endsWith('/oauth/access_token')) {
    const data=new URLSearchParams(await req.clone().text());
    assert.equal(data.get('client_secret'),fixture.clientSecret);
    assert.equal(data.get('grant_type'),'client_credentials');
  } else {
    assert.match(req.url,/2026-10\/graphql.json$/);
    assert.equal(req.headers.get('x-shopify-access-token'),'fake-shop-token');
    const body=await req.clone().text();
    assert.doesNotMatch(body,/mutation|customer|\bphone\b|address|email|client_secret/i);
  }
  return fn(req);
};
test('Shopify uses fixed read-only requests, one token for concurrent reads and renews before expiry',async()=>{
  let clock=instant,tokens=0;
  const reader=new ShopifyReader(login,send(req=>{
    if(req.url.endsWith('access_token')) {tokens++;return auth();}
    return ok();
  }),()=>clock);
  const [result]=await Promise.all([reader.page(''),reader.page('')]);
  assert.equal(tokens,1);
  assert.equal(result.orders[0].cod,true);
  assert.doesNotMatch(JSON.stringify(result),/must-not-leak/);
  clock+=86100_000;
  await reader.page('');
  assert.equal(tokens,2);
});
test('401 renews once, 403 and malformed or partial responses fail closed',async()=>{
  let tokens=0,code=401;
  const reader=new ShopifyReader(login,send(req=>{
    if(req.url.endsWith('access_token')) {tokens++;return auth();}
    return new Response('secret failure',{status:code});
  }));
  await assert.rejects(reader.page(''),/ORDERS_HTTP_401/);
  assert.equal(tokens,2);
  code=403;
  // The second 401 invalidated the replacement. A new call needs a fresh
  // token, but 403 must neither retry the request nor invalidate this token.
  await assert.rejects(reader.page(''),/ORDERS_HTTP_403/);
  assert.equal(tokens,3);
  await assert.rejects(reader.page(''),/ORDERS_HTTP_403/);
  assert.equal(tokens,3);
  for(const [response,reason] of [
    [ok([],null,'read_products'),/CHECK_SCOPE/],
    [ok([],null,'read_orders','wrong.example'),/CHECK_SHOP/],
    [ok([{}]),/ORDER_FORMAT/],
    [Response.json({errors:[{message:'protected customer data'}]}),/CHECK_DATA_APPROVAL/],
    [Response.json({errors:[{extensions:{code:'THROTTLED'}}]}),/THROTTLED/]
  ] as const){
    const api=new ShopifyReader(login,send(req=>req.url.endsWith('access_token')?auth():response));
    await assert.rejects(api.page(''),reason);
  }
});
test('Shopify persists an independent cursor only after every page, catches up and ignores duplicates and stale updates',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nx-shop-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'mirror.db');
  let clock=instant,fail=true,changed=false;
  const queries:string[]=[];
  const reader=new ShopifyReader(login,send(async req=>{
    if(req.url.endsWith('access_token'))return auth();
    const {variables}=await req.json() as any;
    queries.push(variables.filter);
    if(changed)return ok([{...row(1,instant+5000),cancelledAt:new Date(instant+5000).toISOString()},row(1)]);
    if(!variables.after)return ok([row()],'second');
    if(fail)throw Error('connection dropped');
    return ok([row(),row(2)]);
  }));
  const make=()=>new ShopifySync(file,()=>({key:'a',reader}),()=>clock);
  const mirror=make();
  try{
    await Promise.all([mirror.sync(),mirror.sync()]);
    assert.equal(queries.length,2);
    assert.equal(mirror.snapshot().status,'error');
    assert.equal(mirror.snapshot().total,0);
    fail=false;
    await mirror.sync();
    assert.equal(queries[0],queries[2]);
    assert.equal(mirror.snapshot().total,2);
  } finally {mirror.stop();}
  const next=make();
  try{
    changed=true;clock+=10_000;
    await next.sync();
    assert.match(queries.at(-1)!,/11:58:00/);
    assert.equal(next.snapshot().total,2);
    assert.equal(next.snapshot().orders[0].cancelled,true);
    clock+=8*86400000; await next.sync();
    assert.equal(next.snapshot().total,0);
  }finally{next.stop();}
});
test('Shopify order dates use IST, backfill a legacy cursor and keep older edits out of the list',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nx-shop-date-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'legacy.db');
  const db=new DatabaseSync(file);
  db.exec('CREATE TABLE shopify_cursor(store TEXT PRIMARY KEY, checked INTEGER NOT NULL)');
  db.prepare('INSERT INTO shopify_cursor VALUES(?,?)').run(SHOP_DOMAIN,instant-30000);
  db.close();
  const floor=Date.parse('2026-12-07T00:00:00+05:30');
  const midnight=Date.parse('2026-12-14T00:00:00+05:30');
  const placed=(id:number,date:number,updated=date)=>({...row(id,updated),createdAt:new Date(date).toISOString()});
  const orders=[
    placed(1,floor-1,instant), placed(2,floor), placed(3,midnight-1,instant),
    {...placed(4,midnight),cancelledAt:new Date(instant).toISOString()},
    {...placed(5,instant-1000),displayFinancialStatus:'PAID',paymentGatewayNames:['UPI']},
    {...placed(6,instant),test:true},
    ...Array.from({length:24},(_,i)=>placed(i+10,midnight-10000-i))
  ];
  const filters:string[]=[];
  let clock=instant;
  const reader=new ShopifyReader(login,send(async req=>{
    if(req.url.endsWith('access_token')) return auth();
    const {variables}=await req.json() as any;
    filters.push(variables.filter);
    return ok(filters.length===1?orders:[placed(1,floor-1,instant+1000)]);
  }));
  const mirror=new ShopifySync(file,()=>({key:'x',reader}),()=>clock);
  try {
    await mirror.sync();
    assert.equal(filters[0],"updated_at:>='2026-12-06T18:30:00.000Z'");
    const first=mirror.snapshot();
    assert.equal(first.total,28);
    assert.equal(first.orders.length,25);
    assert.equal(first.from,floor);
    assert.deepEqual(first.orders.slice(0,3).map(x=>x.name),['#5','#4','#3']);
    const last=mirror.snapshot(25);
    assert.equal(last.orders.at(-1)?.name,'#2');
    assert.equal(new Set([...first.orders,...last.orders].map(x=>x.name)).size,28);
    assert.ok('cod' in last);
    assert.deepEqual([last.total,last.cod,last.prepaid,last.cancelled],[28,27,1,1]);
    assert.equal(mirror.snapshot(0,'today').total,2);
    assert.equal(mirror.snapshot(0,'yesterday').total,25);
    clock+=30000;
    await mirror.sync();
    assert.match(filters[1],/11:58:00/);
    assert.equal(mirror.snapshot().total,28);
    clock=midnight+86400000;
    assert.equal(mirror.snapshot().total,27);
    assert.equal(mirror.snapshot(0,'today').total,0);
    assert.equal(mirror.snapshot(0,'yesterday').total,2);
  } finally {mirror.stop();}
});
test('COD preview keeps its cutoff, ignores history and replays, stops on cancellation and never queues a send',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nx-shop-preview-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'preview.db');
  let clock=instant;
  let nodes:any[]=[row(1)];
  const reader=new ShopifyReader(login,send(req=>req.url.endsWith('access_token')?auth():ok(nodes)));
  const make=()=>new ShopifySync(file,()=>({key:'a',reader}),()=>clock);
  let mirror=make();
  const find=(id:number)=>mirror.snapshot().orders.find(o=>o.name==='#'+id)?.plan;
  try {
    await mirror.sync();
    assert.equal(find(1)?.reason,'Historical');
    clock+=30000;
    const fresh=(id:number)=>({...row(id,clock),createdAt:new Date(instant+1000).toISOString()});
    nodes=[row(1,clock),fresh(2),fresh(2),
      {...fresh(3),paymentGatewayNames:['UPI'],displayFinancialStatus:'PAID'},
      {...fresh(4),displayFulfillmentStatus:'IN_PROGRESS'},
      {...fresh(5),displayFinancialStatus:'REFUNDED'},
      {...fresh(6),test:true},{...fresh(7),createdAt:new Date(instant).toISOString()},
      {...fresh(8),cancelledAt:new Date(clock).toISOString()}];
    await mirror.sync();
    const s=mirror.snapshot();
    assert.ok('dryRun' in s);
    assert.deepEqual(s.dryRun,{started:instant,phoneVerified:false,optInVerified:false,sending:false});
    assert.deepEqual([s.total,s.reviewed,s.previews],[7,5,1]);
    assert.deepEqual([1,2,3,4,5,6,7,8].map(i=>find(i)?.reason),
      ['Historical','Preview','Prepaid','Fulfillment changed','Payment changed',undefined,'Historical','Cancelled']);
    const times=[clock,clock+7200000,clock+14400000];
    assert.deepEqual(find(2),{reason:'Preview',times,stage:1});
    mirror.stop();
    mirror=make();
    clock=times[1];
    await mirror.sync();
    assert.deepEqual(find(2),{reason:'Preview',times,stage:2});
    clock=times[2];
    await mirror.sync();
    assert.deepEqual(find(2),{reason:'Preview',times,stage:3});
    nodes=[{...fresh(2),cancelledAt:new Date(clock).toISOString()}];
    await mirror.sync();
    assert.deepEqual(find(2),{reason:'Cancelled',times:[],stage:0});
    nodes=[fresh(3),{...fresh(2),updatedAt:new Date(instant+5000).toISOString()}];
    await mirror.sync();
    assert.equal(find(2)?.reason,'Cancelled');
  } finally {mirror.stop();}
});
test('Missing credentials, safe errors, no infinite cursor loop and recovery',async()=>{
  let mode=0;
  const reader=new ShopifyReader(login,send(req=>{
    if(req.url.endsWith('access_token'))return auth();
    if(mode===1)throw Error(fixture.clientSecret);
    return ok([],mode===2?'repeated':null);
  }));
  const sync=new ShopifySync(':memory:',()=>mode?{key:String(mode),reader}:null);
  try {
    await sync.sync(); assert.equal(sync.snapshot().status,'setup');
    mode=1;await sync.sync();assert.equal(sync.snapshot().error,'NETWORK');
    assert.ok(!JSON.stringify(sync.snapshot()).includes(fixture.clientSecret));
    mode=2;await sync.sync();assert.equal(sync.snapshot().error,'REPEATED_CURSOR');
    mode=3;await sync.sync();assert.equal(sync.snapshot().status,'connected');
    assert.equal(sync.snapshot().total,0);
  }finally{sync.stop();}
});
test('Authenticated 3937 dashboard only, no staging orders, outbound messages, dispatches or public API',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nx-shop-ui-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let now=instant-120000;
  const reader=new ShopifyReader(login,send(req=>req.url.endsWith('access_token')?auth():ok(now<instant?[]:[row()])));
  const mirror=new ShopifySync(':memory:',()=>({key:'fixture',reader}),()=>now);
  await mirror.sync();
  now=instant;
  await mirror.sync();
  const config=loadConfig({mode:'live',stagingRecipient:'+919999991234',dbPath:join(dir,'orders.db'),
    dashboardAuth:{enabled:true,adminPassword:'testing-only',sessionSecret:'fixture-session-only'},
    mailboxMode:'local'});
  config.verifiedSender='+919999993937';
  Object.assign(config.meta,{phoneNumberId:NASALUX_SENDER_ID,accessToken:'fake',appSecret:'fake',
    templateName:'fixture',confirmedTemplateName:'fixture_confirmed'});
  const db=createDatabase(config.dbPath);
  let sends=0;
  const service=stagingServices(db,config,async()=>{sends++;throw Error('Unexpected send')},async()=>true,mirror,()=>now);
  const owner=service.owner.listen(0,'127.0.0.1');
  const cb=service.callback.listen(0,'127.0.0.1');
  try{
    await Promise.all([once(owner,'listening'),once(cb,'listening')]);
    const origin='http://127.0.0.1:'+(owner.address() as AddressInfo).port;
    const basic={origin,authorization:'Basic '+Buffer.from('owner:testing-only').toString('base64')};
    const url=origin+'/api/shopify/orders';
    assert.equal((await fetch('http://127.0.0.1:'+(cb.address() as AddressInfo).port+'/api/shopify/orders')).status,404);
    assert.equal((await fetch(url)).status,401);
    assert.equal((await fetch(url,{headers:basic})).status,401);
    const session=await fetch(origin+'/api/auth/login',{method:'POST',headers:{...basic,'content-type':'application/json'},body:JSON.stringify({password:'testing-only'})});
    const headers={...basic,cookie:session.headers.get('set-cookie')!.split(';')[0]};
    const res=await fetch(url,{headers});
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    const text=await res.text();
    assert.equal(JSON.parse(text).total,1);
    assert.equal(JSON.parse(text).previews,1);
    assert.equal(JSON.parse(text).dryRun.sending,false);
    assert.doesNotMatch(text,/must-not-leak|fake-shop-token|fake-private/);
    assert.equal((await fetch(url+'?offset=-1',{headers})).status,400);
    assert.equal((await fetch(url+'?period=unsupported',{headers})).status,400);
    assert.equal((await fetch(url+'?period=today&period=yesterday',{headers})).status,400);
    const previous=await fetch(url+'?period=yesterday',{headers});
    assert.equal((await previous.json() as any).total,0);
    assert.equal((await fetch(url,{method:'POST',headers})).status,403);
    await service.tick();
    const endpoint=origin+'/api/shopify/automation';
    const body={enabled:true,version:0,acknowledge:'NEW_COD_WITH_REMINDERS'};
    const post=(data:object,extra:Record<string,string>={})=>fetch(endpoint,{method:'POST',
      headers:{...headers,'content-type':'application/json',...extra},body:JSON.stringify(data)});
    assert.equal(JSON.parse(text).automation.enabled,false);
    assert.equal((await fetch('http://127.0.0.1:'+(cb.address() as AddressInfo).port+'/api/shopify/automation',{method:'POST'})).status,404);
    assert.equal((await post(body,{origin:'https://invalid.example'})).status,403);
    assert.equal((await post(body,{cookie:''})).status,401);
    assert.equal((await post({...body,acknowledge:false})).status,400);
    assert.equal((await post(body)).status,200);
    assert.equal((await post(body)).status,409);
    assert.equal(service.automation?.status().enabled,true);
    await mirror.sync();await service.tick();
    assert.equal((await post({enabled:false,version:1})).status,200);
    assert.equal(service.automation?.status().enabled,false);
    assert.equal(sends,0);
    for(const table of ['orders','messages'])
      assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get()?.n,0);
  }finally{owner.close();cb.close();service.close();mirror.stop();db.close();}
});
test('Windows encrypted credentials round-trip and replace with no plaintext in file',{skip:process.platform!=='win32'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nx-shop-vault-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const f=join(dir,'sample.dpapi');
  await saveCredentials(fixture,f);
  assert.deepEqual(await loadCredentials(f),fixture);
  assert.ok(!readFileSync(f).includes(fixture.clientSecret));
  const rotated={...fixture,clientSecret:'other-fake-private-value'};
  await saveCredentials(rotated,f);
  assert.deepEqual(await loadCredentials(f),rotated);
});
import {createHmac} from 'node:crypto';
import {processMetaWhatsAppWebhook} from '../src/integrations/whatsappAdapter.ts';
import {NASALUX_SENDER_ID} from '../src/staging.ts';

for(const scenario of ['confirm','help','automatic','other-order','wrong-phone','offline','cancelled','disarmed','historical','prepaid','missing-phone','declined','sms-only','billing-only','hold-release','hold-paid','reenable','default-off','optout','reminders','paid-before-reminder','consent-revoked','pause-queued','stop','repeat-order','old-test','help-chat','restart','late-payment','inbox-backlog']) {
  test('Customer COD automation with simulated Meta and Shopify - '+scenario,async t=>{
    const dir=mkdtempSync(join(tmpdir(),'nx-partner-'));
    const partner='+919999990123';
    const config=loadConfig({mode:'live',stagingRecipient:'+919999991234',dbPath:join(dir,'owner.db'),
      dashboardAuth:{enabled:true,adminPassword:'fixture-only',sessionSecret:'fixture-session'},
      mailboxMode:'local',meta:{phoneNumberId:NASALUX_SENDER_ID,
        appSecret:'fixture',accessToken:'fixture',webhookVerifyToken:'fixture',apiVersion:'v25.0',
        templateLanguage:'en',templateName:'nasalux_cod_order_confirm',confirmedTemplateName:'nasalux_cod_order_confirmed'}});
    config.verifiedSender='+919999993937';
    const db=createDatabase(config.dbPath);
    let now=Date.now(), available=false,details=0;
    const start=now;
    const raw={...row(scenario==='old-test'?1301:scenario==='other-order'?1355:1302,now+500),createdAt:new Date(scenario==='historical'?start-10:start+500).toISOString(),
      paymentGatewayNames:scenario==='prepaid'?['UPI']:['COD']};
    const reader=new ShopifyReader(login,async(url,req)=>{
      if(String(url).endsWith('access_token'))return auth();
      const body=JSON.parse(String(req?.body));
      if(body.query.includes('CodOrder')) {
        details++;
        assert.equal(body.variables.id,raw.id);
        return Response.json({data:{shop:{myshopifyDomain:SHOP_DOMAIN},currentAppInstallation:{accessScopes:[{handle:'read_orders'}]},
          order:{...raw,phone:['missing-phone','billing-only'].includes(scenario)?null:partner,
            billingAddress:{phone:scenario==='billing-only'?partner:null},
            customAttributes:[{key:scenario==='sms-only'?'SMS_consent':'whatsapp_sms_consent',value:scenario==='declined'||(scenario==='consent-revoked'&&sends.length>0)?'No':'Yes'}],
            cancelledAt:scenario==='cancelled'?new Date(now).toISOString():null,
            shippingAddress:{phone:scenario==='wrong-phone'?'+919999992222':null},
            lineItems:{pageInfo:{hasNextPage:false},nodes:[{title:'Comb',currentQuantity:1,originalUnitPriceSet:{shopMoney:{amount:'499'}}}]}}}});
      }
      return ok(available?[raw]:[]);
    });
    const mirror=new ShopifySync(':memory:',()=>({key:'trial',reader}),()=>now);
    const sends:any[]=[]; let clean=true;
    const startService=()=>stagingServices(db,config,async(_,req)=>{
      sends.push(JSON.parse(String(req?.body)));
      return Response.json({messages:[{id:'wamid.fixture.'+sends.length}]});
    },async()=>clean,mirror,()=>now);
    let service=startService(); const guard=service.automation!;
    t.after(()=>{service.close();mirror.stop();db.close();rmSync(dir,{recursive:true,force:true});});
    await mirror.sync();
    assert.equal(guard.status().enabled,false);
    assert.equal(guard.change(true,0),null);
    await service.tick();
    if(scenario!=='default-off')assert.equal(guard.change(true,0)?.enabled,true);
    if(scenario==='disarmed'||scenario==='reenable')guard.change(false,1);
    if(scenario==='optout')db.prepare('INSERT INTO cod_opt_out VALUES(?)').run(partner);
    now+=1000;
    if(scenario==='reenable')guard.change(true,2);
    if(scenario==='offline')now+=100000;
    if(scenario==='inbox-backlog')clean=false;
    available=true;
    if(scenario.startsWith('hold-')){
      raw.displayFulfillmentStatus='ON_HOLD';
      await mirror.sync();await service.tick();
      assert.equal(guard.status().enabled,true);
      assert.equal(sends.length,0);
      raw.displayFulfillmentStatus='UNFULFILLED';
      if(scenario==='hold-paid')raw.displayFinancialStatus='PAID';
      now+=1000;
      raw.updatedAt=new Date(now).toISOString();
    }
    await mirror.sync();
    if(scenario==='pause-queued') guard.change(false,1);
    if(scenario==='late-payment')raw.displayFinancialStatus='PAID';
    if(scenario==='offline') {assert.equal(details,0);return;}
    await service.tick();
    if(scenario==='inbox-backlog'){assert.equal(sends.length,0);clean=true;await service.tick();}
    if(scenario==='restart'){service.close();service=startService();await service.tick();}
    await mirror.sync();await service.tick();
    assert.equal(mirror.snapshot().status,'connected');
    if(['pause-queued','late-payment'].includes(scenario)){assert.equal(sends.length,0);return;}
    if(['old-test','historical','prepaid'].includes(scenario)){
      assert.equal(sends.length,0);
      assert.equal(db.prepare('SELECT count(*) n FROM orders').get()?.n,0);
      return;
    }
    if(['wrong-phone','cancelled','disarmed','missing-phone','declined','sms-only','hold-paid','reenable','default-off','optout'].includes(scenario)){
      assert.equal(sends.length,0);
      const visible=db.prepare('SELECT visibility_state FROM orders').get() as {visibility_state:string}|undefined;
      assert.ok(visible, 'Expected visible dashboard order for '+scenario);
      const expectedVisibility =
        scenario==='cancelled' ? 'CANCELLED' :
        scenario==='hold-paid' ? 'PREPAID' :
        scenario==='optout' ? 'OPTED_OUT' :
        ['disarmed','reenable','default-off'].includes(scenario) ? 'AUTOMATION_OFF' :
        'NEEDS_ACTION';
      assert.equal(visible.visibility_state, expectedVisibility);
      return;
    }
    assert.equal(sends.length,1);
    assert.equal(sends[0].to,partner.slice(1));
    assert.equal(sends[0].template.components[0].parameters[1].text,raw.name);
    assert.ok(db.prepare('SELECT next_reminder_at FROM orders').get()?.next_reminder_at);
    if(['reminders','paid-before-reminder','consent-revoked'].includes(scenario)){
      if(scenario==='paid-before-reminder')raw.displayFinancialStatus='PAID';
      for(let i=0;i<3;i++){
        db.exec("UPDATE orders SET next_reminder_at='2000-01-01T00:00:00.000Z' WHERE reminders_stopped=0");
        await service.tick();
      }
      assert.equal(sends.length,scenario==='reminders'?3:1);
      assert.equal(db.prepare('SELECT reminders_stopped FROM orders').get()?.reminders_stopped,1);
      return;
    }
    const hook=async(value:object)=>{
      const body=Buffer.from(JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',
        value:{metadata:{phone_number_id:NASALUX_SENDER_ID},...value}}]}]}));
      await processMetaWhatsAppWebhook(db,config,body,{'x-hub-signature-256':'sha256='+createHmac('sha256','fixture').update(body).digest('hex')});
      await service.tick();
    };
    await hook({statuses:[{recipient_id:partner.slice(1),id:'wamid.fixture.1',status:'delivered'}]});
    assert.equal(db.prepare('SELECT delivery_status FROM messages').get()?.delivery_status,'DELIVERED');
    if(scenario==='stop'||scenario==='repeat-order'){
      if(scenario==='stop') await hook({messages:[{id:'stop',from:partner.slice(1),type:'text',text:{body:'STOP'}}]});
      raw.id='gid://shopify/Order/1303';raw.name='#1303';
      await mirror.sync();await service.tick();
      assert.equal(sends.length,scenario==='stop'?1:2);
      return;
    }
    const button=(idx:number,id:string,from=partner.slice(1))=>hook({messages:[{id,from,type:'button',timestamp:String(Math.floor(Date.now()/1000)),
      button:{payload:sends[0].template.components[idx].parameters[0].payload}}]});
    await button(1,'wrong','919999994444');
    assert.equal(sends.length,1);
    const confirm=scenario==='confirm'||scenario==='automatic';
    await button(confirm?1:2,'first');
    await button(confirm?1:2,'second');
    assert.equal(db.prepare('SELECT next_reminder_at FROM orders').get()?.next_reminder_at,null);
    if(scenario==='help-chat'){
      await hook({messages:[{id:'help-text',from:partner.slice(1),type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'Please help'}}]});
      const {replyBlockReason}=await import('../src/ownerMessaging.ts');
      const {getOrderDetail}=await import('../src/orderService.ts');
      const order=getOrderDetail(db,String(db.prepare('SELECT id FROM orders').get()?.id)).order;
      assert.equal(order.conversationStatus,'OPEN');
      assert.equal(replyBlockReason(db,config,order),null);
    }
    assert.equal(sends.length,2);
    assert.equal(sends[1].to,partner.slice(1));
    assert.equal(sends[1].type,confirm?'template':'text');
    assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master WHERE name=\'dispatch_handoffs\'').get()?.n,0);
    assert.equal(config.stagingRecipient,'+919999991234');
  });
}

test('Ordinary new COD orders are checked without a dashboard or partner test, numbers never enter the mirror',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nx-auto-cod-'));
  const file=join(dir,'mirror.db');
  let clock=instant,reads=0,fail=true;
  const phone='+919999990123';
  const make=(id:number,updated=instant+250)=>({...row(id,updated),createdAt:new Date(instant+100).toISOString()});
  let rows:Array<Omit<ReturnType<typeof row>,'cancelledAt'> & {cancelledAt:string|null}>=[row(1299)];
  const api=new ShopifyReader(login,async(url,req)=>{
    if(String(url).endsWith('access_token'))return auth();
    const body=JSON.parse(String(req?.body));
    if(body.query.includes('CheckOrderPhones')){
      reads++;
      if(fail) return new Response('',{status:503});
      const nodes=rows.filter(x=>body.variables.ids.includes(x.id)).map(x=>({
        id:x.id,updatedAt:x.updatedAt,phone:['#1303','#1304'].includes(x.name)?null:phone,
        shippingAddress:{phone:x.name==='#1304'?null:x.name==='#1305'?'+919999992222':'9999990123'},
        customAttributes:[{key:'whatsapp_sms_consent',value:x.name==='#1302'?'Yes':'No'}]
      }));
      return Response.json({data:{shop:{myshopifyDomain:SHOP_DOMAIN},currentAppInstallation:{accessScopes:[{handle:'read_orders'}]},nodes}});
    }
    return ok(rows);
  });
  const start=()=>new ShopifySync(file,()=>({key:'auto',reader:api}),()=>clock);
  let mirror=start();
  t.after(()=>{mirror.stop();rmSync(dir,{recursive:true,force:true});});
  await mirror.sync();
  assert.equal(reads,0);
  clock+=1000;
  rows=[row(1299,clock),make(1302),make(1303),make(1304),make(1305),
    {...make(1306),displayFinancialStatus:'PAID',paymentGatewayNames:['upi']},
    {...make(1307),displayFulfillmentStatus:'FULFILLED'}];
  await mirror.sync();
  assert.equal(mirror.snapshot().status,'connected');
  assert.equal(reads,1);
  await mirror.sync();assert.equal(reads,1);
  fail=false;clock+=61000;
  await mirror.sync();
  const snapshot=mirror.snapshot();
  assert.ok('contactChecks' in snapshot);
  assert.deepEqual(snapshot.contactChecks,{found:2,review:2});
  assert.equal(snapshot.opted,1);
  assert.deepEqual(snapshot.orders.map(o=>o.contact),['Order phone','Shipping phone','Phone missing','Phone mismatch',null,null,null]);
  assert.equal(JSON.stringify(snapshot).includes('9999990123'),false);
  assert.equal(snapshot.dryRun.sending,false);
  mirror.stop();
  assert.ok(!readFileSync(file).includes('9999990123'));
  mirror=start();
  await mirror.sync();
  assert.equal(reads,2);
  rows=[{...make(1302,clock),cancelledAt:new Date(clock).toISOString()}];
  await mirror.sync();
  assert.equal(mirror.snapshot().orders.find(x=>x.name==='#1302')?.contact,null);
  assert.equal(reads,2);
});

