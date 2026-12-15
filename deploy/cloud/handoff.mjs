// Manage the receiver only. The existing producer, URL, signing secret and queues stay intact.
export const WORKER='nasalux-3937-cloud';
export const QID='1f061cbe0522402a964fba8c6992bd36';
export const ACCOUNT='9eb7e253cb7bd6291dbd35d1fc91cec3';
const queue='nasalux-wa-3937';
const review=queue+'-review';
export function queueClient(config,transport=fetch){
  if(config.CF_ACCOUNT_ID!==ACCOUNT||config.CF_QUEUE_ID!==QID||!config.CF_QUEUE_TOKEN)
    throw Error('Stopped: local queue configuration does not match 3937');
  return async function api(method,path,body){
    const url='https://api.cloudflare.com/client/v4/accounts/'+ACCOUNT+'/queues/'+QID+path;
    const res=await transport(url,{method,redirect:'error',headers:{
      Authorization:'Bearer '+config.CF_QUEUE_TOKEN,'Content-Type':'application/json'
    },signal:AbortSignal.timeout(20000),body:body?JSON.stringify(body):undefined});
    if(method==='DELETE'&&res.status===204)return;
    const json=await res.json().catch(()=>null);
    if(!res.ok||json?.success!==true)
      throw Error('Check queue '+method+' access (HTTP '+res.status+')');
    return json.result;
  };
}
export async function receiver(api){
  const info=await api('GET','');
  if(info?.queue_name!==queue||info?.queue_id!==QID||info.settings?.delivery_paused===true)
    throw Error('Stopped: queue name, ID or delivery status unexpected');
  const rows=await api('GET','/consumers');
  if(!Array.isArray(rows)||rows.length>1)throw Error('Stopped: review the queue bindings');
  const row=rows[0];
  if(!row)return 'none';
  if(row.type==='worker'&&(row.script_name===WORKER||row.service===WORKER||row.service_name===WORKER))return 'cloud';
  if(row.type==='http_pull'&&/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(row.consumer_id))return row;
  throw Error('Stopped: unexpected existing queue consumer');
}
export async function moveReceiver(api){
  const prior=await receiver(api);
  if(prior==='cloud')return;
  if(prior!=='none')await api('DELETE','/consumers/'+prior.consumer_id);
  try {
    await api('POST','/consumers',{type:'worker',script_name:WORKER,dead_letter_queue:review,
      settings:{batch_size:1,max_concurrency:1,max_retries:10,max_wait_time_ms:1000,retry_delay:60}});
  } catch(e){
    // Inspect a potentially successful write before restoring a removed HTTP pull consumer.
    const current=await receiver(api);
    if(current==='cloud')return;
    if(current==='none'&&prior!=='none')await api('POST','/consumers',{type:'http_pull',
      dead_letter_queue:prior.dead_letter_queue||review,settings:{max_retries:prior.settings?.max_retries??10,
        visibility_timeout_ms:prior.settings?.visibility_timeout_ms??120000}});
    throw e;
  }
  if(await receiver(api)!=='cloud')throw Error('Stopped: check queue binding before activation');
}
