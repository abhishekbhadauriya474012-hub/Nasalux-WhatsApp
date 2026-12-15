import {test} from 'node:test';
import assert from 'node:assert/strict';
import {sample} from './sample.mjs';
import {handle} from '../worker.mjs';
async function fixture(t,role='owner'){
 const f=await sample();t.after(()=>f.db.close());
 const origin='https://desk.example';
 let cookie='';
 async function call(path,body,overrides={},now=f.now){
   const req=new Request(origin+'/api/'+path,{method:body?'POST':'GET',headers:{Cookie:cookie,Origin:origin,'X-Nasalux':'desk','Content-Type':'application/json',...overrides},body:body?JSON.stringify(body):undefined});
   const res=await handle(req,f.env,now,f.transport);
   if(['login','setup','change'].includes(path)&&res.ok)cookie=res.headers.get('set-cookie').split(';')[0];
   return res;
 }
 const login=()=>call('setup',{role,key:(role==='owner'?'a':'b').repeat(32),salt:'1'.repeat(64),proof:'2'.repeat(64)});
 return Object.assign(f,{call,login,getCookie:()=>cookie,body:{id:'ord_0',text:'Test',replied:f.now-10000,requestId:crypto.randomUUID()}});
}
test('Private requests, safe cookies, expiry, logout revocation',async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('orders')).status,401);
 assert.equal((await f.call('login',{role:'owner',key:'b'.repeat(32)})).status,401);
 const r=await f.login();assert.equal(r.status,200);assert.match(r.headers.get('set-cookie'),/Secure; HttpOnly; SameSite=Strict/);
 assert.equal((await f.call('orders',null,{},f.now+86400000)).status,401);
 assert.equal((await f.call('logout',{})).status,200);
 assert.equal((await f.call('orders')).status,401);
});
for(const role of ['owner','partner'])test(role+' can read, search, and reply only once',async t=>{
 const f=await fixture(t,role);await f.login();
 const page=await (await f.call('orders')).json();assert.equal(page.rows.length,8);
 assert.equal(page.role,role);assert.ok(!JSON.stringify(page).includes('secret-token'));
 const result=await (await f.call('orders?q=aditi&view=inbox')).json();assert.equal(result.rows.length,1);
 assert.equal((await (await f.call('order?id=ord_0')).json()).disabled,'');
 assert.equal((await f.call('reply',f.body,{Origin:'https://elsewhere.example'})).status,403);
 assert.equal((await f.call('reply',{...f.body,phone:'fake'})).status,200);
 assert.equal((await f.call('reply',f.body)).status,409);
 assert.equal(f.calls.length,1);assert.equal(f.calls[0].to,'919000000000');
 assert.equal(f.db.prepare("SELECT actor FROM chats WHERE kind='owner_manual_reply'").get().actor,role);
});
test('No sends on missing consent, opt out, stale or expired window',async t=>{
 const f=await fixture(t);await f.login();
 assert.equal((await f.call('reply',{...f.body,id:'ord_1'})).status,409);
 f.db.exec('UPDATE nx_panel_sessions SET expires=9000000000000');
 assert.equal((await f.call('reply',f.body,{},f.now+86400000)).status,409);
 f.db.exec('UPDATE purchases SET consent=0');
 assert.equal((await f.call('reply',f.body)).status,409);
 f.db.exec("UPDATE purchases SET consent=1; INSERT INTO optouts VALUES('+919000000000');");
 assert.equal((await f.call('reply',f.body)).status,409);
 assert.equal(f.calls.length,0);
});
test('Handled cases reopen after a customer reply without changing order state',async t=>{
 const f=await fixture(t);await f.login();
 assert.equal((await f.call('case',{...f.body,resolve:true})).status,200);
 const detail=async()=>(await (await f.call('order?id=ord_0')).json()).order;
 assert.equal((await detail()).bucket,'resolved');assert.equal((await detail()).state,'CUSTOMER_SUPPORT');
 f.db.exec("UPDATE purchases SET replied=replied+1 WHERE id='ord_0'");
 assert.equal((await detail()).bucket,'help');assert.equal(f.calls.length,0);
});
test('Partner key change invalidates existing session',async t=>{
 const f=await fixture(t,'partner');await f.login();f.env.PARTNER_HASH='disabled';
 assert.equal((await f.call('orders')).status,401);
});
test('Ambiguous send cannot be resubmitted',async t=>{
 const f=await fixture(t);await f.login();f.transport=async()=>{throw Error('timeout')};
 assert.equal((await f.call('reply',f.body)).status,502);
 assert.equal((await f.call('reply',{...f.body,requestId:crypto.randomUUID()})).status,409);
});
test('Filters, page boundaries, unassigned and denied login rate',async t=>{
 const f=await fixture(t);await f.login();
 for(const [params,n] of [['filter=confirmed',2],['view=action',3],['offset=20',0],['days=1',4],['filter=waiting',2]]){
 const page=await (await f.call('orders?'+params)).json();if(params!=='days=1')assert.equal(page.rows.length,n);else assert.ok(page.rows.length<=4);}
 assert.equal((await (await f.call('unassigned')).json()).rows.length,0);
 f.env.LOGIN_LIMIT.limit=()=>({success:false});assert.equal((await f.login()).status,429);
});

test('Key is only for initial setup. A second setup cannot overwrite an existing password',async t=>{
 const f=await fixture(t);
 const role='owner',key='a'.repeat(32),salt='1'.repeat(64),proof='2'.repeat(64);
 assert.equal((await f.call('login',{role,key})).status,401);
 assert.equal((await f.call('setup',{role,key:'b'.repeat(32),salt,proof})).status,401);
 assert.equal((await f.login()).status,200);
 assert.equal((await f.call('setup',{role,key,salt,proof:'3'.repeat(64)})).status,401);
 assert.equal((await f.call('login',{role,key})).status,401);
 assert.equal((await f.call('login',{role,proof:'3'.repeat(64)})).status,401);
 assert.equal((await f.call('login',{role:'partner',proof})).status,401);
 assert.equal((await f.call('login',{role,proof})).status,200);
 assert.notEqual(f.db.prepare('SELECT verifier FROM nx_panel_passwords').get().verifier,proof);
});
test('A password change requires the existing password and account session, then invalidates previous logins',async t=>{
 const f=await fixture(t);await f.login();
 const a=f.getCookie(),role='owner',proof='2'.repeat(64),next='3'.repeat(64),salt='4'.repeat(64);
 assert.equal((await f.call('change',{role,proof:next,next,salt})).status,401);
 assert.equal((await f.call('change',{role,proof,next,salt},{Cookie:''})).status,403);
 assert.equal((await f.call('change',{role,proof,next,salt})).status,200);
 assert.equal((await f.call('orders',null,{Cookie:a})).status,401);
 assert.equal((await f.call('orders')).status,200);
 assert.equal((await f.call('login',{role,proof})).status,401);
 assert.equal((await f.call('login',{role,proof:next})).status,200);
});
test('Rotation resets only the selected account. Disabled accounts cannot re-enroll',async t=>{
 const f=await fixture(t);await f.login();
 const role='partner',key='b'.repeat(32),salt='5'.repeat(64),proof='6'.repeat(64);
 const owner=f.getCookie();
 assert.equal((await f.call('setup',{role,key,salt,proof})).status,200);
 f.env.PARTNER_HASH='disabled';
 assert.equal((await f.call('orders')).status,401);
 assert.equal((await f.call('setup',{role,key,salt,proof})).status,401);
 assert.equal((await f.call('orders',null,{Cookie:owner})).status,200);
 const newKey='c'.repeat(32);f.env.PARTNER_HASH=await (await import('../worker.mjs')).digest(newKey);
 assert.equal((await f.call('login',{role,proof})).status,401);
 assert.equal((await f.call('setup',{role,key:newKey,salt,proof})).status,200);
});

test('Only owner changes the live flag. Stale requests do not change it or re-arm timers',async t=>{
 const partner=await fixture(t,'partner');await partner.login();
 const off={enabled:false,revision:0};
 assert.equal((await partner.call('automation',off)).status,403);
 const f=await fixture(t);await f.login();
 f.db.prepare("UPDATE purchases SET epoch=10,due=? WHERE id='ord_2'").run(f.now+12000);
 assert.equal((await f.call('automation',{enabled:'0',revision:0})).status,400);
 assert.equal((await f.call('automation',off,{Origin:'https://invalid.example'})).status,403);
 assert.equal((await f.call('automation',off)).status,200);
 assert.equal(f.db.prepare("SELECT due FROM purchases WHERE id='ord_2'").get().due,null);
 assert.equal((await f.call('automation',{enabled:true,revision:0})).status,409);
 assert.equal((await (await f.call('orders?quick=1')).json()).health.enabled,0);
 assert.equal((await f.call('automation',{enabled:true,revision:1},{},f.now+600)).status,200);
 assert.equal(f.db.prepare('SELECT online_from FROM nx_automation').get().online_from,f.now+600);
 assert.equal(f.calls.length,0);
});
test('Shopify-only rows included once, searchable and strictly read-only',async t=>{
 const f=await fixture(t);await f.login();
 f.db.exec("INSERT INTO nx_history SELECT gid,'shop_'||id,number,customer,phone,created,updated,items,amount,'INR',consent,state,reason FROM purchases");
 const insert=f.db.prepare("INSERT INTO nx_history VALUES(?,?,?,?,?,?,?,'[]',20,'INR',1,'PAID','History')");
 for(let i=0;i<133;i++)insert.run('shopify-'+i,'history_'+i,'#'+(5000+i),'Example buyer','+919100002222',f.now-i*8000,f.now);
 const list=async s=>(await (await f.call('orders?'+s)).json());
 const all=await list('quick=1');
 assert.equal(all.rows.length,141);
 assert.equal(all.counts.reduce((n,x)=>n+x.n,0),141);
 assert.equal((await list('offset=140')).rows.length,1);
 assert.equal((await list('q=5132')).rows[0].readonly,1);
 assert.equal((await list('view=inbox&q=5132')).rows.length,0);
 assert.match((await (await f.call('order?id=history_132')).json()).disabled,/read-only/);
 assert.equal((await f.call('reply',{...f.body,id:'history_132'})).status,409);
 assert.equal(f.calls.length,0);
});
