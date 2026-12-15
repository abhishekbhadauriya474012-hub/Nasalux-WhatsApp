'use strict';
const $=s=>document.querySelector(s), el=id=>document.getElementById(id);
const icons={
 grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
 chat:'M21 11a9 9 0 0 1-13 8l-5 1 1-5a9 9 0 1 1 17-4ZM8 10h8M8 14h5',
 help:'M4 13v-2a8 8 0 0 1 16 0v6a4 4 0 0 1-4 4h-4M4 11h3v7H5a2 2 0 0 1-2-2v-3q0-2 1-2ZM20 11h-3v7h3q1 0 1-2v-3q0-2-1-2Z',
 phone:'M21 12a9 9 0 0 1-13 8l-5 1 1-5A9 9 0 1 1 21 12ZM8 8q0 6 8 8l1-2-3-1-1 1-3-3 1-1-1-3Z',
 exit:'M10 4H4v16h6m-1-8h12m-5-5 5 5-5 5',refresh:'M20 4v6h-6M4 20v-6h6M4 9a8.5 8.5 0 0 1 16 1M20 15a8.5 8.5 0 0 1-16-1',
 search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',arrow:'M4 12h16m-6-6 6 6-6 6',
 left:'m14 6-6 6 6 6',right:'m10 6 6 6-6 6',x:'M6 6l12 12M6 18 18 6',send:'m3 4 18 8-18 8 3-8Zm3 8h15',
 waiting:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2',
 confirmed:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-13 0 3 3 5-6',
 review:'M12 8v5m0 3v.1M12 2 2 21h20Z'
};
const icon=k=>'<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+icons[k]+'"/></svg>';
document.querySelectorAll('i[data-icon]').forEach(x=>x.outerHTML=icon(x.dataset.icon));
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const when=(n,opts)=>new Date(n).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',...opts});
const time=n=>when(n,{hour:'2-digit',minute:'2-digit'});
const date=n=>when(n,{day:'numeric',month:'short'});
const money=n=>n.toLocaleString('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:2,minimumFractionDigits:0});
const labels={all:'All orders',waiting:'Awaiting',confirmed:'Confirmed',help:'Need help',review:'Review',resolved:'Resolved',other:'Other'};
const nice=v=>String(v).toLowerCase().replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
const status=p=>p.bucket==='other'?(p.state==='AUTOMATION_OFF'?'Not sent':nice(p.state)):labels[p.bucket];
const badge=p=>'<span class="badge '+p.bucket+'">'+esc(status(p))+'</span>';
const show=(id,msg='')=>{el(id).textContent=msg;el(id).hidden=!msg;};
let view='orders',bucket='all',offset=0,selected='',logged=false,version=0,chatVersion=0,sending=false,replyAt=0,debounce,account='';
const drawer=el('drawer'), input=$('textarea'), login=el('login');
function reset(){
  logged=false;version++;chatVersion++;drawer.close();el('desk').hidden=true;el('auth').hidden=false;
  for(const id of ['rows','summary','thread','info','title','filters','who','initial','unassigned','showing','sync'])el(id).replaceChildren();
  el('search').value=input.value=login.elements.key.value='';view='orders';offset=0;bucket='all';el('period').value='0';
}
async function api(path,body){
  const r=await fetch('/api/'+path,{headers:{'X-Nasalux':'desk',...(body?{'Content-Type':'application/json'}:{})},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000),cache:'no-store'});
  if(r.status===401&&path!=='login'){reset();throw Error('Sign in to continue.');}
  const data=await r.json();
  if(!r.ok)throw Error(data.error||'Request failed.');
  return data;
}
login.onsubmit=async e=>{
  e.preventDefault();const b=login.querySelector('button');b.disabled=true;show('loginError');
  try{await api('login',{role:login.elements.role.value,key:login.elements.key.value.trim()});login.elements.key.value='';await load();}
  catch(e){show('loginError',e.message);}finally{b.disabled=false;}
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
  el('summary').innerHTML='<button class="hero" data-filter="all"><span>COD orders</span><strong>'+total+'</strong><small>'+esc(el('period').selectedOptions[0].text)+'</small></button>'+
    [['confirmed','Confirmed','of orders'],['waiting','Awaiting','Waiting for reply'],['help','Need help','Support requests']].map(([k,title,note])=>
    '<button class="metric '+k+'" data-filter="'+k+'"><span>'+icon(k)+title+'</span><strong>'+(c[k]||0)+'</strong><small>'+
    (k==='confirmed'?(total?Math.round((c[k]||0)*100/total):0)+'% ':'')+note+'</small></button>').join('')+
    '<div class="trend"><span>Last 7 days</span><strong>'+trend.reduce((a,b)=>a+b,0)+' <small>orders</small></strong><svg viewBox="0 0 113 31" role="img" aria-label="Daily orders over seven days">'+chart+'</svg></div>';
}
function render(data){
  account=data.role;el('who').textContent=nice(account);el('initial').textContent=account[0].toUpperCase();
  el('date').textContent=when(data.now,{weekday:'long',day:'numeric',month:'long',year:'numeric'});
  el('heading').textContent={orders:'Order overview',inbox:'WhatsApp inbox',support:'Needs action'}[view];
  document.querySelectorAll('nav button').forEach(b=>b.setAttribute('aria-pressed',b.dataset.view===view));
  const h=data.health,ok=h.since&&!h.problem&&data.now-h.last_sync<180000;
  el('sync').className=ok?'ok':'warn';
  el('sync').textContent=!h.since?'Sending off':ok?'Synced '+time(h.last_sync):'Check sync';
  show('warning',!ok?'Shopify sync or automation needs attention. Last sync '+(h.last_sync?date(h.last_sync)+' '+time(h.last_sync):'unavailable'):'');
  el('summary').hidden=view!=='orders';if(view==='orders')summary(data);
  el('filters').innerHTML=Object.keys(labels).filter(k=>view!=='support'||['all','review','help'].includes(k)).map(k=>
    '<button data-filter="'+k+'" aria-pressed="'+(k===bucket)+'">'+(k==='all'&&view!=='orders'?'All':labels[k])+'</button>').join('');
  show('unassigned',data.unassigned?data.unassigned+' unmatched messages · Review':'');
  const chat=view==='inbox';
  el('rows').innerHTML=data.rows.length?'<div class="row head"><span>Order</span><span>Customer</span><span>'+(chat?'Last message':'Amount')+'</span><span>Status</span><span>'+(chat?'Activity':'WhatsApp')+'</span><span></span></div>'+
    data.rows.map(p=>'<button class="row" data-id="'+esc(p.id)+'"><span><b>'+esc(p.number)+'</b><small>'+date(p.created)+' · '+time(p.created)+'</small></span>'+
    '<span class="customer"><b>'+esc(p.customer)+'</b><small>'+(p.tail?'•••• '+esc(p.tail):'No phone')+'</small></span>'+
    '<span class="amount">'+(chat?esc(p.preview||'—'):money(p.amount))+'</span><span>'+badge(p)+'</span><span class="wa">'+
    (chat?date(p.activity)+' · '+time(p.activity):esc(p.delivery?nice(p.delivery):'Not sent'))+
    (!chat&&p.attempts>1?'<small>Reminder '+(p.attempts-1)+'</small>':'')+'</span>'+icon('right')+'</button>').join(''):
    '<div class="empty">'+icon('search')+'<b>'+(view==='support'?'No orders need attention here':'Nothing to show here')+'</b><small>Try another filter or date range.</small></div>';
  el('showing').textContent=data.rows.length?'Showing '+(offset+1)+'–'+(offset+data.rows.length):'0 results';
  el('prev').disabled=!offset;el('next').disabled=!data.more;
}
async function load(){
  const n=++version;el('refresh').disabled=true;
  try{
    const data=await api('orders?'+new URLSearchParams({view,bucket,offset,q:el('search').value,days:el('period').value}));
    if(n!==version)return;
    logged=true;el('auth').hidden=true;el('desk').hidden=false;render(data);
  }catch(e){if(n===version){show(logged?'warning':'loginError',e.message);el('sync').textContent='Offline';el('sync').className='warn';}}
  finally{if(n===version)el('refresh').disabled=false;}
}
function change(next=view,filter='all'){
  if(next!==view)el('search').value='';
  view=next;bucket=filter;offset=0;load();
}
document.addEventListener('click',e=>{
  const b=e.target.closest('button');if(!b)return;
  if(b.dataset.view)change(b.dataset.view);
  if(b.dataset.filter)change(view,b.dataset.filter);
  if(b.dataset.id)openThread(b.dataset.id);
});
el('refresh').onclick=()=>load();
el('period').onchange=()=>change(view,bucket);
el('search').oninput=()=>{clearTimeout(debounce);debounce=setTimeout(()=>change(view,bucket),300);};
el('next').onclick=()=>{offset+=20;load();};el('prev').onclick=()=>{offset=Math.max(0,offset-20);load();};

const thread=el('thread'),send=$('#write button');
let older=[],last='',unlinkedPage=0;
function openThread(id){
  selected=id;older=[];last='';unlinkedPage=0;input.value='';show('notice');el('composer').hidden=true;
  el('kind').textContent='WhatsApp conversation';el('title').textContent='Loading…';el('info').replaceChildren();thread.replaceChildren();
  drawer.showModal();refreshChat();
}
el('close').onclick=()=>drawer.close();
drawer.onclose=()=>{selected='';input.value='';chatVersion++;};
el('unassigned').onclick=()=>openThread('unassigned');
async function refreshChat(earlier=false){
  const id=selected,n=++chatVersion;if(!id)return;
  try{
    if(id==='unassigned'){
      const page=await api('unassigned?offset='+unlinkedPage);if(n!==chatVersion)return;
      el('title').textContent='Unmatched replies';el('kind').textContent='Review the customer phone before responding';
      thread.innerHTML=page.messages.map(m=>'<div class="bubble"><b>'+esc(m.actor)+'</b><p>'+esc(m.body)+'</p><small>'+date(m.stamp)+' · '+time(m.stamp)+'</small></div>').join('')+
        (unlinkedPage?'<button id="newer">Newer</button>':'')+(page.more?'<button id="older">Older</button>':'');
      if(el('older'))el('older').onclick=()=>{unlinkedPage+=40;refreshChat();};
      if(el('newer'))el('newer').onclick=()=>{unlinkedPage-=40;refreshChat();};return;
    }
    const params=new URLSearchParams({id});
    if(earlier&&older.length){params.set('before',older[0].stamp);params.set('cursor',older[0].seq);}
    const data=await api('order?'+params);if(n!==chatVersion)return;
    const p=data.order;replyAt=p.replied;
    el('title').textContent=p.number+' · '+p.customer;
    const line=p.items.map(i=>esc(i.title||i.name)+' × '+esc(i.qty??i.quantity??1)).join(', ');
    const info='<div class="facts">'+badge(p)+'<b>'+money(p.amount)+'</b><span>'+date(p.created)+' · '+time(p.created)+'</span></div>'+
     '<div class="product">'+line+'</div><small>'+esc(p.phone||'No phone')+' &nbsp; · &nbsp; Consent '+(p.consent?'Yes':'No')+' &nbsp; · &nbsp; '+Math.max(0,p.attempts-1)+'/2 reminders</small>'+
     (p.reason?'<p>'+esc(p.reason)+'</p>':'')+
     (p.due&&p.bucket==='waiting'?'<p>Next check · '+date(p.due)+' '+time(p.due)+'</p>':'')+
     (['help','review','resolved'].includes(p.bucket)?'<button id="resolve">'+(p.bucket==='resolved'?'Reopen · handled by '+esc(p.handledBy):'Mark handled')+'</button>':'');
    if(el('info').dataset.content!==info||!el('info').childElementCount){el('info').innerHTML=info;el('info').dataset.content=info;}
    if(el('resolve'))el('resolve').onclick=async()=>{
      const idAtClick=selected;
      try{await api('case',{id:idAtClick,resolve:p.bucket!=='resolved',replied:p.replied});if(selected===idAtClick)refreshChat();load();}
      catch(e){if(idAtClick===selected)show('notice',e.message);}
    };
    const atEnd=thread.scrollHeight-thread.scrollTop-thread.clientHeight<60,oldH=thread.scrollHeight;
    const prepend=earlier,more=prepend?data.more:(older.length>60?!!el('older'):data.more);
    if(prepend)older=data.messages.concat(older);
    else if(older.length>60&&data.messages.some(m=>m.seq===older.at(-1)?.seq)){
      const ids=new Set(data.messages.map(m=>m.seq));older=older.filter(m=>!ids.has(m.seq)).concat(data.messages);
    }else older=data.messages;
    const rendered=(more?'<button id="older">Load earlier messages</button>':'')+older.map(m=>{
      const inbound=m.kind==='in',actor=inbound?'Customer':(['partner','owner'].includes(m.actor)?nice(m.actor):m.kind==='owner_manual_reply'?'Team':'Nasalux');
      return '<div class="bubble '+(inbound?'':'out')+'"><b>'+actor+'</b><p>'+esc(m.body)+'</p><small>'+date(m.stamp)+' · '+time(m.stamp)+(inbound?'':' · '+esc(nice(m.status)))+'</small></div>';
    }).join('');
    if(rendered!==last||!thread.childElementCount){
      const fresh=!last;last=rendered;thread.innerHTML=rendered||'<div class="empty">'+icon('chat')+'<b>No messages yet</b></div>';
      if(el('older'))el('older').onclick=()=>refreshChat(true);
      if(prepend)thread.scrollTop+=thread.scrollHeight-oldH;
      else if(fresh||atEnd)thread.scrollTop=thread.scrollHeight;
    }
    el('composer').hidden=false;el('write').hidden=!!data.disabled;
    el('window').textContent=data.disabled||'Reply as '+nice(account)+' · Window closes '+date(replyAt+86400000)+' '+time(replyAt+86400000);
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
