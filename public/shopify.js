const get = id => document.getElementById(id);
const panel = get('shopifyOrders');
const stamp = new Intl.DateTimeFormat('en-IN', {timeZone:'Asia/Kolkata', day:'numeric',month:'short',hour:'2-digit',minute:'2-digit',second:'2-digit'});
const statusText = s => String(s).toLowerCase().replaceAll('_',' ').replace(/^./, c => c.toUpperCase());
let fetchApi, timer, generation = 0, offset = 0;
const badge = get('shopifyState');
const info = get('shopifyInfo');
const rows = get('shopifyRows');
const pages = get('shopifyPages');

const period = get('shopifyPeriod');
const dates = get('shopifyDates');
const counts = get('shopifyCounts');
const dryPanel=get('codDryRun'), choice=get('dryOrder'), reply=get('dryReply');
let previews=[], selection='', sampleTime=0;
const outcomes={
  confirm:'Confirmed · Stop reminders and mark order as customer confirmed.',
  help:'Need help · Stop reminders and route to the owner inbox.',
  cancel:'Cancellation requested · Stop reminders and flag for owner review.'
};
function showPreview() {
  const order=previews.find(o=>o.id===choice.value);
  const id=order?.id||'sample';
  if(selection!==id) reply.value='none';
  selection=id;
  const price=new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR'}).format(Number(order?.amount??599));
  get('dryMessage').textContent='Please confirm your Nasalux order '+(order?.name??'#SAMPLE')+' for '+price+' (cash on delivery).';
  const times=order?.plan.times??[sampleTime,sampleTime+7200000,sampleTime+14400000];
  const timeline=times.map((t,i)=>['Confirmation','Reminder +2h','Final +4h'][i]+' · '+stamp.format(t)).join('  →  ');
  get('dryResult').textContent='Simulation · '+(outcomes[reply.value]??timeline+' IST · Stop after final reminder.');
}
choice.onchange=showPreview;
reply.onchange=showPreview;
function renderDryRun(data) {
  if(!data.dryRun) return;
  dryPanel.hidden=false;
  const started=data.dryRun.started;
  get('drySummary').textContent='Started '+stamp.format(started)+' IST. In this range, '+data.previews+' COD previews, '+
    (data.reviewed-data.previews)+' skipped and '+(data.total-data.reviewed)+' historical orders.';
  previews=data.orders.filter(o=>o.plan.reason==='Preview');
  if(!sampleTime) sampleTime=data.lastSuccess;
  const options=previews.map(o=>new Option(o.name+' · COD',o.id));
  options.push(new Option('Sample COD · fictional','sample'));
  choice.replaceChildren(...options);
  if(previews.some(o=>o.id===selection)) choice.value=selection;
  else if(selection==='sample' && reply.value!=='none') choice.value='sample';
  showPreview();
}
const dateLabel = new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'numeric',month:'short',year:'numeric'});
const control=get('codControl'), toggle=get('codToggle');
let current, changing=false;
function showControl(data) {
  current=data;
  control.hidden=!data;
  if(!data) return;
  const on=data.enabled;
  control.dataset.enabled=String(on);
  const state=on?(data.ready?'ON':'ON · Waiting for connection'):'OFF';
  get('codStatus').textContent=state;
  get('modeBadge').textContent='COD '+state;
  toggle.textContent=on?'Turn off':'Turn on';
  toggle.disabled=changing || (!on&&!data.ready);
  get('codNote').textContent=data.issue || (!data.ready?
    'Check Shopify sync, WhatsApp inbox, approved templates and 2h / 4h timing.':
    on?'Active for orders placed after '+stamp.format(data.since)+' IST. Keep the server running.':
    'No automatic customer messages. Turning on excludes existing orders.');
}
toggle.onclick=async()=>{
  if(changing || !current || !fetchApi) return;
  const enabled=!current.enabled;
  if(enabled && !window.confirm('Start real WhatsApp confirmations for new eligible COD orders, button replies and 2h / 4h reminders? Meta charges may apply.')) return;
  const api=fetchApi;
  changing=true;
  toggle.disabled=true;
  get('codError').textContent='';
  generation++;
  clearTimeout(timer);
  try {
    const data=await api('/api/shopify/automation',{method:'POST',body:JSON.stringify({
      enabled,version:current.version,acknowledge:enabled?'NEW_COD_WITH_REMINDERS':undefined
    })});
    if(api===fetchApi) showControl(data);
  } catch(err) {
    get('codError').textContent=err.message;
  } finally {
    changing=false;
    refresh();
  }
};

function clearRows() {
  get('shopifyAutomation').hidden=true;
  dryPanel.hidden=true;
  previews=[];
  choice.replaceChildren();
  get('dryMessage').textContent='';
  get('dryResult').textContent='';
  get('drySummary').textContent='';
  dates.textContent='';
  counts.replaceChildren();
  rows.replaceChildren();
  panel.querySelector('.shopify-list').hidden = true;
  pages.classList.add('hidden');
}

function render(data) {
  const {status, orders, total, lastSuccess, domain} = data;
  panel.dataset.sync = status;
  const updated = lastSuccess ? ' · Last sync ' + stamp.format(lastSuccess) + ' IST' : '';
  badge.textContent = {setup:'Setup needed',syncing:'Syncing',connected:'Connected · '+total,error:'Sync failed'}[status];
  info.textContent = domain + updated;
  if (status !== 'connected') {
    clearRows();
    showControl(data.automation);
    if(status==='setup') info.textContent+=' · Run Connect-Shopify.cmd on this laptop.';
    if(status==='error') info.textContent+=' · '+data.error+' · Retrying automatically.';
    return;
  }
  if (data.period!==period.value || !data.dryRun) {
    clearRows();
    badge.textContent='Restart required';
    info.textContent='Restart Start-Nasalux-3937.cmd to load the updated dashboard.';
    return;
  }
  clearRows();
  showControl(data.automation);
  renderDryRun(data);
  const automation=get('shopifyAutomation');
  automation.hidden=false;
  automation.textContent=data.contactChecks?
    'Automatic COD checks on · '+data.contactChecks.found+' with phone · '+data.opted+' with WhatsApp consent · '+data.contactChecks.review+' checking or missing':
    'Restart the 3937 server to load automatic phone checks.';
  dates.textContent=dateLabel.formatRange(data.from,data.until-1)+' IST';
  const other=total-data.cod-data.prepaid;
  const stats=[['Orders',total],['COD',data.cod],['Prepaid',data.prepaid]];
  if(other) stats.push(['Other payment',other]);
  stats.push(['Cancelled',data.cancelled]);
  for(const [label,value] of stats) {
    const item=document.createElement('span');
    item.textContent=label+' '+value;
    counts.append(item);
  }
  if (!total) {info.textContent+=' · No orders for this period.'; return;}
  if (!orders.length && offset) {offset=0; refresh(); return;}
  panel.querySelector('.shopify-list').hidden = false;
  rows.replaceChildren(...orders.map(order=>{
    const row=document.createElement('tr');
    const price = new Intl.NumberFormat('en-IN',{style:'currency',currency:order.currency}).format(Number(order.amount));
    const payment=order.cod?'COD':order.financial==='PAID'?'Prepaid':'';
    const isPreview=order.plan.reason==='Preview';
    if(isPreview) row.classList.add('preview-row');
    const plan=order.automationStatus || (order.plan.reason==='Historical' || (data.automation?.enabled && order.created<=data.automation.since)
      ?'Historical':order.fulfillment==='ON_HOLD'?'On hold':!isPreview?order.plan.reason:
      !data.automation?.enabled?'Preview only':order.consent!=='Yes'?'Review consent':'Checking');
    const contact=!isPreview?'—':
      ['Order phone','Shipping phone','Billing phone'].includes(order.contact)?order.contact+' · Consent '+order.consent:order.contact||'Pending';
    const values = [order.name+(order.cancelled?' \u00b7 Cancelled':''),stamp.format(order.created),
      (payment?payment+' \u00b7 ':'')+statusText(order.financial),statusText(order.fulfillment),contact,plan,price];
    for(const text of values) row.insertCell().textContent=text;
    if(order.cancelled) row.classList.add('shopify-cancelled');
    return row;
  }));
  pages.classList.toggle('hidden',total<=25);
  get('shopifyPage').textContent=(offset+1)+'–'+(offset+orders.length)+' of '+total;
  get('shopifyPrev').disabled=offset===0;
  get('shopifyNext').disabled=offset+orders.length>=total;
}

async function refresh() {
  if(!fetchApi) return;
  const seq=++generation;
  clearTimeout(timer);
  try {
    if(!document.hidden) {
      const data=await fetchApi('/api/shopify/orders?period='+period.value+'&offset='+offset,{cache:'no-store'});
      if(seq===generation) render(data);
    }
  } catch {
    if(seq!==generation) return;
    clearRows();
    panel.dataset.sync='error';
    badge.textContent='Unavailable';
    info.textContent='Cannot reach the local dashboard. Retrying automatically.';
  } finally {
    if(seq===generation) timer=setTimeout(refresh, panel.open ? 10000 : 30000);
  }
}
period.onchange=()=>{
  offset=0;
  clearRows();
  badge.textContent='Checking';
  refresh();
};
get('shopifyPrev').onclick=()=>{offset=Math.max(0,offset-25);refresh();};
get('shopifyNext').onclick=()=>{offset+=25;refresh();};
panel.ontoggle=()=>{if(panel.open) refresh();};
document.addEventListener('visibilitychange',()=>{if(!document.hidden) refresh();});
export const shopifyPanel={
  start(api) {
    if(fetchApi) return;
    fetchApi=api;
    panel.classList.remove('hidden');
    refresh();
  },
  stop() {
    generation++;
    clearTimeout(timer);
    fetchApi=undefined;
    showControl(null);
    get('codError').textContent='';
    period.value='last7';
    selection='';
    sampleTime=0;
    reply.value='none';
    offset=0;
    clearRows();
    panel.open=false;
    panel.classList.add('hidden');
    badge.textContent='Checking';
    info.textContent='';
  }
};
