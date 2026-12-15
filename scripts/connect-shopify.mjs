import { ShopifyReader, SHOP_DOMAIN, safeProblem, ShopifyProblem } from '../src/integrations/shopifyClient.ts';
import { loadCredentials, saveCredentials, vaultPath } from '../src/integrations/shopifyVault.ts';
import { existsSync } from 'node:fs';

async function readHidden(label) {
  const input=process.stdin;
  if(!input.isTTY) throw new ShopifyProblem('OPEN_CMD_DIRECTLY');
  console.log(label+' (hidden). Paste one value, then press Enter. Esc cancels.');
  input.setRawMode(true);
  try {
    let value='';
    for await (const chunk of input.iterator({destroyOnReturn:false})) {
      const chars=chunk.toString();
      if (/[\x03\x1b]/.test(chars)) throw new ShopifyProblem('CANCELLED');
      for(const c of chars) {
        if(c==='\r' || c==='\n') return value.trim();
        if(c==='\b'||c==='\x7f') value=value.slice(0,-1);
        else if(value.length<260) value+=c;
      }
    }
    throw new ShopifyProblem('EMPTY_INPUT');
  } finally {input.setRawMode(false);input.pause();}
}

try {
  console.log('Nasalux  |  '+SHOP_DOMAIN+'  |  Shopify read-only');
  console.log('No messages, webhook changes or Shopify writes.');
  const file=vaultPath();
  const existing=existsSync(file);
  let replace=true;
  if(existing) {
    console.log('Saved connection found. Press Enter to test it, or type REPLACE to change it.');
    const choice=await readHidden('Choice');
    if(choice!=='' && choice!=='REPLACE') throw new ShopifyProblem('CANCELLED');
    replace=choice==='REPLACE';
  }
  if(replace) console.log('After validation, save the two credentials encrypted for this Windows user.');
  const credentials=replace ? {clientId:await readHidden('Shopify Client ID'),clientSecret:await readHidden('Shopify Client Secret')} : await loadCredentials(file);
  const reader=new ShopifyReader(async()=>credentials);
  console.log('Checking the store, order fields and read access...');
  await reader.page('',null,1);
  if(replace) await saveCredentials(credentials,file);
  console.log('RESULT: PASS | Shopify read access verified | Windows vault ready');
  console.log('Use the updated Start-Nasalux-3937.cmd. Sign in and open Shopify orders.');
} catch(err) {
  console.log('RESULT: '+safeProblem(err)+' | No settings changed');
  process.exitCode=1;
}
