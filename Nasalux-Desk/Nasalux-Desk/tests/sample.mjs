import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {digest} from '../worker.mjs';
export async function sample(){
 const db=new DatabaseSync(':memory:');
 for(const name of ['fixture.sql','../panel.sql','../panel.sql'])db.exec(readFileSync(new URL(name,import.meta.url),'utf8'));
 const prepare=(sql,...args)=>{
   const st=db.prepare(sql);
   return {query:/^SELECT/i.test(sql),bind:(...a)=>prepare(sql,...a),first:()=>st.get(...args),run:()=>({meta:st.run(...args)}),all:()=>({results:st.all(...args)})};
 };
 const env={DB:{prepare,batch:cmds=>cmds.map(c=>c.query?c.all():c.run())},META_ACCESS_TOKEN:'fake',META_API_VERSION:'v25.0',LOGIN_LIMIT:{limit:()=>({success:true})},
 SENDER_PHONE:'+919000003937',EXCLUDED_PHONE:'+919000000701',OWNER_HASH:await digest('a'.repeat(32)),PARTNER_HASH:await digest('b'.repeat(32))};
 const now=Date.now();
 db.prepare("INSERT INTO control VALUES(1,?,?,'',NULL,0)").run(now-604800000,now);
 db.exec(readFileSync(new URL('../../../deploy/cloud/desk.sql',import.meta.url),'utf8'));
 db.prepare('UPDATE nx_automation SET seen=?').run(now);
 const items=JSON.stringify([{title:'Hair Colour Comb',qty:2}]);
 const add=db.prepare('INSERT INTO purchases(gid,id,number,customer,phone,token,created,updated,items,amount,consent,reason,state,replied,attempts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
 const states=['CUSTOMER_SUPPORT','CONFIRMED','AWAITING_CONFIRMATION','NEEDS_ACTION','CONFIRMED','AWAITING_CONFIRMATION','ON_HOLD','CANCELLED'];
 for(const [i,state] of states.entries()){
  const created=now-[1,2,3,3.5,26,27,69,133][i]*3600000;
  add.run('gid'+i,'ord_'+i,'#'+(1402-i),['Aditi Sharma','Karan Singh','Priya Patel','Nisha Jain','Sunil Rao','Meera Das','Jaya Sen','Om Rawat'][i],'+91900000000'+i,'secret-token',created,now,items,i%3?499:899,i===3?0:1,i===3?'Missing consent':'',state,i===0?now-10000:0,[3,6,7].includes(i)?0:1);
  if(![3,6,7].includes(i))db.prepare("INSERT INTO chats VALUES(?,?,?,'order_confirmation_v1',?,?,?,'cloud')").run('m'+i,'ord_'+i,'evt'+i,'Please confirm your COD order #'+(1402-i)+' for the Hair Colour Comb.',i===2?'DELIVERED':'READ',created+1000);
 }
 db.prepare("INSERT INTO chats VALUES('1','ord_0','evt12','in','Need help','RECEIVED',?,'customer')").run(now-15000);
 db.prepare("INSERT INTO chats VALUES('2','ord_0','evt13','in','Can I change my delivery address?','RECEIVED',?,'customer')").run(now-10000);
 const calls=[];
 const transport=async(url,init)=>{calls.push(JSON.parse(init.body));return Response.json({messages:[{id:'wamid.'+calls.length}]});};
 return {env,db,now,transport,calls};
}
