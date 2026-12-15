'use strict';
const el=id=>document.getElementById(id),$=s=>document.querySelector(s);
const icons={
 lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
 grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
 chat:'M21 11a9 9 0 0 1-13 8l-5 1 1-5a9 9 0 1 1 17-4ZM8 10h8M8 14h5',
 help:'M4 13v-2a8 8 0 0 1 16 0v6a4 4 0 0 1-4 4h-4M4 11h3v7H5a2 2 0 0 1-2-2v-3q0-2 1-2ZM20 11h-3v7h3q1 0 1-2v-3q0-2-1-2Z',
 phone:'M21 12a9 9 0 0 1-13 8l-5 1 1-5A9 9 0 1 1 21 12ZM8 8q0 6 8 8l1-2-3-1-1 1-3-3 1-1-1-3Z',
 exit:'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',refresh:'M20 4v6h-6M4 20v-6h6M4 9a8.5 8.5 0 0 1 16 1M20 15a8.5 8.5 0 0 1-16-1',
 search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',arrow:'M4 12h16m-6-6 6 6-6 6',
 left:'m14 6-6 6 6 6',right:'m10 6 6 6-6 6',x:'M6 6l12 12M6 18 18 6',send:'m3 4 18 8-18 8 3-8Zm3 8h15',
 waiting:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
 confirmed:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 3 3 5-6'
};
const icon=k=>'<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+icons[k]+'"/></svg>';
document.querySelectorAll('i[data-icon]').forEach(i=>i.outerHTML=icon(i.dataset.icon));
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const formats=new Map();
function when(n,opts){
 const key=JSON.stringify(opts);
 if(!formats.has(key))formats.set(key,new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',...opts}));
 return formats.get(key).format(n);
}
const time=n=>when(n,{hour:'2-digit',minute:'2-digit'}),date=n=>when(n,{day:'numeric',month:'short'});
const stamp=n=>date(n)+' · '+time(n);
function money(n,currency='INR'){
 if(!formats.has(currency))formats.set(currency,new Intl.NumberFormat('en-IN',{style:'currency',currency,maximumFractionDigits:2,minimumFractionDigits:0}));
 return formats.get(currency).format(n);
}
const labels={all:'All orders',confirmed:'Confirmed',waiting:'Awaiting',help:'Need help',review:'Review',resolved:'Resolved',other:'Other'};
const nice=v=>String(v).toLowerCase().replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const badge=p=>'<span class="badge '+p.bucket+'">'+esc(p.bucket==='other'?(p.state==='AUTOMATION_OFF'?'Not sent':nice(p.state)):labels[p.bucket])+'</span>';
const show=(id,msg='')=>{el(id).textContent=msg;el(id).hidden=!msg;};
const login=el('login'),drawer=el('drawer'),thread=el('thread'),input=$('textarea'),send=$('#write button');
let view='orders',filter='all',offset=0,selected='',logged=false,version=0,chatVersion=0,sending=false,replyAt=0,debounce,account='';
let older=[],last='',unlinkedPage=0,hasOlder=false;
function reset(){
 logged=false;snapshot=null;control=null;displayed=[];version++;chatVersion++;drawer.close();security.close();login.reset();refreshMode();el('desk').hidden=true;el('auth').hidden=false;
 for(const id of ['rows','summary','thread','info','title','filters','who','initial','unmatched','showing','sync'])el(id).replaceChildren();
 el('search').value=input.value=login.elements.key.value='';view='orders';offset=0;filter='all';el('days').value='0';
 older=[];last='';selected='';clearTimeout(debounce);
}
async function api(path,body){
 const r=await fetch('/api/'+path,{headers:{'X-Nasalux':'desk',...(body?{'Content-Type':'application/json'}:{})},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000),cache:'no-store'});
 if(r.status===401&&!['login','setup','change'].includes(path)){reset();throw Error('Sign in to continue.');}
 const data=await r.json();if(!r.ok)throw Error(data.error||'Request failed.');return data;
}
const security=el('securityDialog'),changeForm=el('changePassword');
let authVersion=0,loginSalt=null;
function randomSalt(){
 return Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,'0')).join('');
}
async function stretch(value,salt){
 const encode=new TextEncoder();
 const input=await crypto.subtle.importKey('raw',encode.encode(value.normalize('NFC')),'PBKDF2',false,['deriveBits']);
 const bits=await crypto.subtle.deriveBits({name:'PBKDF2',salt:encode.encode('nxdesk-v1:'+salt),iterations:600000,hash:'SHA-256'},input,256);
 return Array.from(new Uint8Array(bits),b=>b.toString(16).padStart(2,'0')).join('');
}
function newValue(fields){
 const s=fields.next.value;
 if(s.trim().length<12||s.length>128)throw Error('Use 12 to 128 characters.');
 if(s!==fields.repeat.value)throw Error('Passwords do not match.');
 if(s===fields.key?.value||s===fields.current?.value)throw Error('Choose a different password.');
 return s;
}
async function refreshMode(){
 const n=++authVersion,fields=login.elements,role=fields.role.value;
 el('submitLogin').disabled=true;show('loginError');
 fields.key.value=fields.password.value=fields.next.value=fields.repeat.value='';
 try{
  const data=await api('access?role='+role);
  if(n!==authVersion)return;
  loginSalt=data.salt;
  el('firstSetup').hidden=el('firstSetup').disabled=!!loginSalt;
  el('passwordField').hidden=fields.password.disabled=!loginSalt;
  el('hint').textContent=loginSalt?'Enter your password.':'Use your '+nice(role)+' key once to set a password.';
  el('submitText').textContent=loginSalt?'Sign in':'Set password & sign in';
  el('submitLogin').disabled=false;
 }catch(e){if(n===authVersion)show('loginError','Could not load account. Refresh this page.');}
}
login.elements.role.onchange=refreshMode;
login.onsubmit=async e=>{
 e.preventDefault();const fields=login.elements,b=el('submitLogin'),role=fields.role.value;
 if(b.disabled)return;
 b.disabled=fields.role.disabled=true;show('loginError');
 try{
  if(loginSalt){
   await api('login',{role,proof:await stretch(fields.password.value,loginSalt)});
  }else{
   const salt=randomSalt(),key=fields.key.value.trim(),value=newValue(fields);
   await api('setup',{role,key,salt,proof:await stretch(value,salt)});
  }
  login.reset();await load();
 }catch(err){show('loginError',err.message);}
 finally{b.disabled=fields.role.disabled=false;}
};
el('security').onclick=()=>{
 changeForm.reset();show('securityError');el('accountInfo').textContent=nice(account)+' account. Other devices will be signed out.';security.showModal();
};
el('dismiss').onclick=()=>security.close();
security.onclose=()=>changeForm.reset();
changeForm.onsubmit=async e=>{
 e.preventDefault();const fields=changeForm.elements,btn=changeForm.querySelector('.primary'),role=account;
 if(btn.disabled)return;
 btn.disabled=true;show('securityError');
 try{
  const current=fields.current.value,value=newValue(fields);
  const old=await api('access?role='+role),salt=randomSalt();
  const [proof,next]=await Promise.all([stretch(current,old.salt),stretch(value,salt)]);
  await api('change',{role,proof,next,salt});
  security.close();el('saved').hidden=false;setTimeout(()=>el('saved').hidden=true,4000);
 }catch(err){show('securityError',err.message);}
 finally{btn.disabled=false;}
};
el('logout').onclick=async()=>{try{await api('logout',{});reset();}catch(e){show('warning',e.message);}};
function summary(data){
 const c=Object.fromEntries(data.counts.map(x=>[x.bucket,x.n]));
 const total=data.counts.reduce((n,x)=>n+x.n,0);
 const trend=Array(7).fill(0);data.trend.forEach(x=>trend[x.day]=x.n);
 const peak=Math.max(1,...trend);
 const chart=trend.map((n,i)=>{
   const h=Math.max(2,Math.round(29*n/peak));
   return '<rect x="'+(i*17)+'" y="'+(30-h)+'" width="11" height="'+h+'" rx="2"><title>'+date(data.now-(6-i)*86400000)+' · '+n+' orders</title></rect>';
 }).join('');
 el('summary').innerHTML='<button class="hero" data-filter="all"><span>Shopify orders</span><strong>'+total+'</strong><small>'+esc(el('days').selectedOptions[0].text)+'</small></button>'+
 [['confirmed','Confirmed','of orders'],['waiting','Awaiting','Waiting for reply'],['help','Need help','Support requests']].map(([k,title,note])=>
 '<button class="metric '+k+'" data-filter="'+k+'"><span>'+icon(k)+title+'</span><strong>'+(c[k]||0)+'</strong><small>'+
 (k==='confirmed'?(total?Math.round((c[k]||0)*100/total):0)+'% ':'')+note+'</small></button>').join('')+
 '<div class="trend"><span>Last 7 days</span><strong>'+trend.reduce((a,b)=>a+b,0)+' <small>orders</small></strong><svg viewBox="0 0 113 31" role="img" aria-label="Daily orders over seven days">'+chart+'</svg></div>';
}
function render(data){
 account=data.role;el('who').textContent=nice(account);el('initial').textContent=account[0].toUpperCase();
 el('date').textContent=when(data.now,{weekday:'long',day:'numeric',month:'long',year:'numeric'});
 el('heading').textContent={orders:'Order overview',inbox:'WhatsApp inbox',action:'Needs action'}[view];
 document.querySelectorAll('nav button').forEach(b=>b.setAttribute('aria-pressed',b.dataset.view===view));
 displayed=data.rows;drawSwitch(data.health);
 const h=data.health,ok=h.since&&!h.problem&&data.now-h.last_sync<180000;
 el('sync').className=ok?'ok':'warn';el('sync').textContent=!h.since?'Sending off':ok?'Synced '+time(h.last_sync):'Check sync';
 show('warning',!ok?'Shopify sync or automation needs attention. Last sync '+(h.last_sync?stamp(h.last_sync):'unavailable'):'');
 show('history',h.history_error?'Shopify history sync failed. Retrying automatically.':h.importing||!h.history_sync?'Importing Shopify orders from the last 30 days...':!h.enabled?'Automation paused. Orders and chats still sync.':'');
 el('summary').hidden=view!=='orders';if(view==='orders')summary(data);
 el('filters').innerHTML=Object.keys(labels).filter(k=>view!=='action'||['all','review','help'].includes(k)).map(k=>
 '<button data-filter="'+k+'" aria-pressed="'+(k===filter)+'">'+(k==='all'&&view!=='orders'?'All':labels[k])+'</button>').join('');
 show('unmatched',h.unmatched?h.unmatched+' unmatched messages · Review':'');
 const chat=view==='inbox';
 el('rows').innerHTML=data.rows.length?'<div class="row head"><span>Order</span><span>Customer</span><span>'+(chat?'Last message':'Amount')+'</span><span>Status</span><span>'+(chat?'Activity':'WhatsApp')+'</span><span></span></div>'+
 data.rows.map(p=>'<button class="row" data-id="'+esc(p.id)+'"><span><b>'+esc(p.number)+'</b><small>'+stamp(p.created)+'</small></span>'+
 '<span class="customer"><b>'+esc(p.customer)+'</b><small>'+(p.tail?'•••• '+esc(p.tail):'No phone')+'</small></span>'+
 '<span class="amount">'+(chat?esc(p.preview||'—'):money(p.amount,p.currency))+'</span><span>'+badge(p)+'</span><span class="wa">'+
 (chat?stamp(p.activity):esc(p.delivery?nice(p.delivery):'Not sent'))+
 (!chat&&p.attempts>1?'<small>Reminder '+(p.attempts-1)+'</small>':'')+'</span>'+icon('right')+'</button>').join(''):
 '<div class="empty">'+icon('search')+'<b>'+(view==='action'?'No orders need attention here':'Nothing to show here')+'</b><small>Try another filter or date range.</small></div>';
 el('showing').textContent=data.rows.length?'Showing '+(offset+1)+'–'+(offset+data.rows.length)+(data.total!=null?' of '+data.total:''):'0 results';
 el('prev').disabled=!offset;el('next').disabled=!data.more;
}
let snapshot=null,displayed=[],switching=false,control=null;
function instant(data){
 const days=Number(el('days').value),q=el('search').value.trim().slice(0,80).toLowerCase();
 if(!data||data.more||/^\+?\d{5,}$/.test(q))return null;
 const day=86400000,today=Math.floor((data.now+19800000)/day)*day-19800000;
 const floor=days?today-(days===1?0:days)*day:0;
 const totals=new Map(),matches=[];
 for(const p of data.rows){
   if(p.created<floor)continue;
   totals.set(p.bucket,(totals.get(p.bucket)||0)+1);
   if(view==='inbox'&&!p.activity||view==='action'&&!['review','help'].includes(p.bucket))continue;
   if(filter!=='all'&&p.bucket!==filter)continue;
   if(q&&![p.customer,p.number,p.tail].some(s=>s?.toLowerCase().includes(q)))continue;
   matches.push(p);
 }
 if(view!=='orders')matches.sort((a,b)=>Math.max(b.created,b.activity||0)-Math.max(a.created,a.activity||0));
 offset=Math.min(offset,Math.max(0,Math.floor((matches.length-1)/20)*20));
 return {...data,counts:Array.from(totals,([bucket,n])=>({bucket,n})),total:matches.length,
   rows:matches.slice(offset,offset+20),more:matches.length>offset+20};
}
function drawSwitch(h){
 control=h;
 const b=el('automation'),ready=!!(h.seen&&h.since);
 b.disabled=switching||!ready||account!=='owner';
 b.dataset.on=ready&&h.enabled?'yes':'no';
 b.textContent=switching?'Saving...':!ready?'Live status unavailable':h.enabled?'Live ON':'Live OFF';
 b.title=account==='owner'?'Change automatic WhatsApp sending':'Only the owner can change automatic sending';
 b.setAttribute('aria-pressed',String(!!(ready&&h.enabled)));
}
el('automation').onclick=async()=>{
 if(account!=='owner'||!control||switching||el('automation').disabled)return;
 const enabled=!control.enabled,revision=control.revision;
 if(!window.confirm(enabled?'Start WhatsApp for new eligible COD orders only? Orders received while paused will be skipped. Meta charges may apply.':
   'Stop automatic WhatsApp messages and reminders? Existing reminders will not restart. In-flight sends may finish. Sync and manual replies stay available.'))return;
 switching=true;drawSwitch(control);
 try{
   const change=await api('automation',{enabled,revision});
   if(logged)drawSwitch({...control,...change});
 }catch(e){if(logged)window.alert(e.message);}
 finally{switching=false;snapshot=null;if(logged){drawSwitch(control);await load();}}
};
async function load(local=false){
 const n=++version;
 const hit=local&&instant(snapshot);
 if(hit){el('refresh').disabled=false;render(hit);return;}
 el('refresh').disabled=true;
 try{
   let data;
   if(!local||!snapshot){
     const index=await api('orders?quick=1');
     if(n!==version)return;
     snapshot=index;
     data=instant(index);
     if(!data&&view==='orders'&&filter==='all'&&!el('search').value&&!Number(el('days').value)&&offset+20<=index.rows.length)
       data={...index,rows:index.rows.slice(offset,offset+20),more:true};
   }
   if(!data)data=await api('orders?'+new URLSearchParams({view,filter,offset,q:el('search').value,days:el('days').value}));
   if(n!==version)return;
   logged=true;el('auth').hidden=true;el('desk').hidden=false;render(data);
 }catch(e){if(n===version){snapshot=null;show(logged?'warning':'loginError',e.message);el('sync').textContent='Offline';el('sync').className='warn';}}
 finally{if(n===version)el('refresh').disabled=false;}
}
function change(next=view,tab='all'){
 if(next!==view)el('search').value='';
 view=next;filter=tab;offset=0;load(true);
}
document.addEventListener('click',e=>{
 const b=e.target.closest('button');if(!b)return;
 if(b.dataset.view)change(b.dataset.view);
 if(b.dataset.filter)change(view,b.dataset.filter);
 if(b.dataset.id)openChat(b.dataset.id);
});
el('refresh').onclick=()=>load();el('days').onchange=()=>change(view,filter);
el('search').oninput=()=>{clearTimeout(debounce);debounce=setTimeout(()=>change(view,filter),100);};
el('next').onclick=()=>{offset+=20;load(true);};el('prev').onclick=()=>{offset=Math.max(0,offset-20);load(true);};
function openChat(id){
 selected=id;older=[];last='';unlinkedPage=0;input.value='';show('notice');el('composer').hidden=true;
 el('kind').textContent='WhatsApp conversation';el('title').textContent='Loading…';el('info').replaceChildren();thread.replaceChildren();
 const p=displayed.find(x=>x.id===id);
 if(p){
   el('title').textContent=p.number+' · '+p.customer;
   el('info').innerHTML='<div class="facts">'+badge(p)+'<b>'+money(p.amount,p.currency)+'</b><span>'+stamp(p.created)+'</span></div>';
   thread.innerHTML='<div class="empty">'+esc(p.preview||'Loading order details...')+'</div>';
 }
 drawer.showModal();refreshChat();
}
el('close').onclick=()=>drawer.close();
drawer.onclose=()=>{selected='';input.value='';chatVersion++;};
el('unmatched').onclick=()=>openChat('unassigned');
async function refreshChat(earlier=false){
 const id=selected,n=++chatVersion;if(!id)return;
 try{
   if(id==='unassigned'){
     const page=await api('unassigned?offset='+unlinkedPage);if(n!==chatVersion)return;
     el('title').textContent='Unmatched replies';el('kind').textContent='Review the phone before responding';
     thread.innerHTML=page.rows.map(m=>'<div class="bubble"><b>'+esc(m.actor)+'</b><p>'+esc(m.body)+'</p><small>'+stamp(m.stamp)+'</small></div>').join('')+
       (unlinkedPage?'<button id="newer">Newer</button>':'')+(page.more?'<button id="older">Older</button>':'');
     if(el('older'))el('older').onclick=()=>{unlinkedPage+=40;refreshChat();};
     if(el('newer'))el('newer').onclick=()=>{unlinkedPage-=40;refreshChat();};return;
   }
   const params=new URLSearchParams({id});
   if(earlier&&older.length){params.set('before',older[0].stamp);params.set('cursor',older[0].seq);}
   const data=await api('order?'+params);if(n!==chatVersion)return;
   const p=data.order;replyAt=p.replied;el('kind').textContent=p.readonly?'Shopify order / Read only':'WhatsApp conversation';
   el('title').textContent=p.number+' · '+p.customer;
   const line=p.items.map(i=>esc(i.title||i.name)+' × '+esc(i.qty??i.quantity??1)).join(', ');
   el('info').innerHTML='<div class="facts">'+badge(p)+'<b>'+money(p.amount,p.currency)+'</b><span>'+stamp(p.created)+'</span></div>'+
    '<div class="product">'+line+'</div><small>'+esc(p.phone||'No phone')+' &nbsp; · &nbsp; Consent '+(p.consent?'Yes':'No')+' &nbsp; · &nbsp; '+Math.max(0,p.attempts-1)+'/2 reminders</small>'+
    (p.reason?'<p>'+esc(p.reason)+'</p>':'')+
    (p.due&&p.bucket==='waiting'?'<p>Next check · '+stamp(p.due)+'</p>':'')+
    (['help','review','resolved'].includes(p.bucket)?'<button id="resolve">'+(p.bucket==='resolved'?'Reopen · handled by '+esc(p.handledBy):'Mark handled')+'</button>':'');
   if(el('resolve'))el('resolve').onclick=async()=>{
     try{await api('case',{id,resolve:p.bucket!=='resolved',replied:p.replied});if(selected===id)refreshChat();load();}
     catch(e){if(id===selected)show('notice',e.message);}
   };
   const atEnd=thread.scrollHeight-thread.scrollTop-thread.clientHeight<60,oldH=thread.scrollHeight;
   if(earlier){older=data.messages.concat(older);hasOlder=data.more;}
   else if(older.length>=60&&data.messages.some(m=>m.seq===older.at(-1)?.seq)){
     const ids=new Set(data.messages.map(m=>m.seq));older=older.filter(m=>!ids.has(m.seq)).concat(data.messages);
   }else{older=data.messages;hasOlder=data.more;}
   const rendered=(hasOlder?'<button id="older">Load earlier messages</button>':'')+older.map(m=>{
     const inbound=m.kind==='in',actor=inbound?'Customer':(['partner','owner'].includes(m.actor)?nice(m.actor):m.kind==='owner_manual_reply'?'Team':'Nasalux');
     return '<div class="bubble '+(inbound?'':'out')+'"><b>'+actor+'</b><p>'+esc(m.body)+'</p><small>'+stamp(m.stamp)+(inbound?'':' · '+esc(nice(m.status)))+'</small></div>';
   }).join('');
   if(rendered!==last||!thread.childElementCount){
     const fresh=!last;last=rendered;thread.innerHTML=rendered||'<div class="empty">'+icon('chat')+'<b>No messages yet</b></div>';
     if(el('older'))el('older').onclick=()=>refreshChat(true);
     if(earlier)thread.scrollTop+=thread.scrollHeight-oldH;
     else if(fresh||atEnd)thread.scrollTop=thread.scrollHeight;
   }
   el('composer').hidden=false;el('write').hidden=!!data.disabled;
   el('window').textContent=data.disabled||'Reply as '+nice(account)+' · Window closes '+stamp(replyAt+86400000);
   send.disabled=!!data.disabled||sending;
 }catch(e){if(n===chatVersion){show('notice',e.message);send.disabled=true;}}
}
el('composer').onsubmit=async e=>{
 e.preventDefault();const id=selected,text=input.value.trim();
 if(!text||sending||send.disabled||!id||el('write').hidden)return;
 sending=true;send.disabled=true;input.readOnly=true;show('notice');
 try{await api('reply',{id,text,replied:replyAt,requestId:crypto.randomUUID()});
   if(id===selected){input.value='';thread.scrollTop=thread.scrollHeight;}
 }catch(e){if(id===selected)show('notice',e.message+' Check the chat before retrying.');}
 finally{sending=false;input.readOnly=false;if(selected)refreshChat();if(logged)load();}
};
const visible=()=>logged&&!document.hidden;
setInterval(()=>{if(visible()&&!el('refresh').disabled)load();},30000);
setInterval(()=>{if(visible()&&selected&&!sending&&selected!=='unassigned')refreshChat();},10000);
document.addEventListener('visibilitychange',()=>{if(visible()){load();if(selected)refreshChat();}});
window.addEventListener('pageshow',e=>{if(e.persisted){reset();load();}});
load();
