import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {setImmediate as tick} from 'node:timers/promises';
import {sample} from './sample.mjs';
import {handle} from '../worker.mjs';

// Exercise the UI's event handlers and API together without a network or real phone.
for(const role of ['owner','partner','preview'])test('UI controls and API · '+role,async t=>{
 const f=await sample();t.after(()=>f.db.close());
 const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8');
 const html=read(role==='preview'?'Preview.html':'web/index.html');
 const js=role==='preview'?html.split('<script>')[1].split('</script>')[0]:read('web/app.js');
 if(role==='preview')assert.ok(!js.includes('fetch('));
 const tag=()=>({value:'',dataset:{},replaceChildren(){this.innerHTML=''},setAttribute(){},querySelector:()=>({}),reset(){},showModal(){this.open=true},close(){this.open=false;this.onclose?.()}});
 const map=Object.fromEntries(Array.from(html.matchAll(/ id="([^"]+)"/g),m=>[m[1],tag()]));
 const controls={'textarea':tag(),'#write button':tag()};
 const handlers={};
 const document={getElementById(id){if(map[id])return map[id];if(['resolve','older','newer'].includes(id)){if(map.info.innerHTML?.includes('id="'+id+'"'))return map[id]=tag();return null;}throw Error('Missing id '+id);},
 querySelector:v=>controls[v],querySelectorAll:()=>[],addEventListener:(name,handler)=>handlers[name]=handler};
 map.days.value='0';map.days.selectedOptions=[{text:'All dates'}];
 map.login.elements={next:tag(),repeat:tag(),password:tag(),role:{value:role},key:{value:(role==='owner'?'a':'b').repeat(32)}};
 const origin='https://desk.example';let cookie='';
 const fetch=async (path,init)=>{
   assert.match(path,/^\/api\//);
   const r=await handle(new Request(origin+path,{...init,headers:{...init.headers,Origin:origin,Cookie:cookie}}),f.env,f.now,f.transport);
   if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0];
   return r;
 };
 const ctx={document,window:{addEventListener(){}},fetch,crypto,TextEncoder,AbortSignal,URLSearchParams,setInterval(){},setTimeout,clearTimeout};
 const exec=src=>runInNewContext(src,ctx);
 await exec(js);const submit={preventDefault(){}};
 if(role!=='preview'){await exec('refreshMode()');map.login.elements.next.value=map.login.elements.repeat.value='example passphrase';map.login.elements.key.value=(role==='owner'?'a':'b').repeat(32);await map.login.onsubmit(submit);}
 assert.match(map.rows.innerHTML,/#1402/);assert.match(map.summary.innerHTML,/Confirmed/);
 await exec("view='inbox';load()");assert.match(map.heading.textContent,/inbox/i);
 await exec("selected='ord_0';refreshChat()");assert.match(map.thread.innerHTML,/delivery address/);
 controls.textarea.value='<img src=x> sample answer';
 await map.composer.onsubmit(submit);await tick();await exec('refreshChat()');
 assert.match(map.thread.innerHTML,/sample answer/);assert.ok(!map.thread.innerHTML.includes('<img src=x>'));
 assert.equal(f.calls.length,role==='preview'?0:1);
 await map.resolve.onclick();await tick();await exec('refreshChat()');
 assert.match(map.info.innerHTML,/Reopen/);
 if(role!=='preview'){await map.logout.onclick();assert.ok(map.desk.hidden);}
});
