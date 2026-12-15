import {spawn} from 'node:child_process';
import {readFileSync, writeFileSync, rmSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';

const output = 'data/staging/callback-url.txt';
try {
  const settings = parseEnv(readFileSync('data/staging/settings.env','utf8'));
  const challenge = randomUUID();
  const query = new URLSearchParams({'hub.mode':'subscribe','hub.verify_token':settings.META_WEBHOOK_VERIFY_TOKEN,'hub.challenge':challenge});
  const verified = await fetch('http://127.0.0.1:3111/webhooks/whatsapp?'+query,{redirect:'error'});
  if (!verified.ok || await verified.text() !== challenge) throw Error();
  rmSync(output,{force:true});
  const tunnel = spawn('cloudflared',['tunnel','--no-autoupdate','--url','http://127.0.0.1:3111'],{stdio:['ignore','pipe','pipe']});
  let issued=false;
  for (const stream of [tunnel.stdout,tunnel.stderr]){
    createInterface({input:stream}).on('line',line=>{
      const host = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/i)?.[0];
      if(host && !issued){
        issued=true;
        const url=host+'/webhooks/whatsapp';
        writeFileSync(output,url+'\n');
        console.log('Meta Callback URL: '+url+
          '\nBefore sending an order, check WhatsApp > Configuration in Meta.'+
          '\nIf the saved URL differs, replace it with the full URL above, then Verify and Save.'+
          '\nKeep this terminal open. Restarting the tunnel can change the URL.');
      }
    });
  }
  tunnel.on('error',()=>console.error('Could not start cloudflared. Check that it is installed and on PATH.'));
  tunnel.on('exit',code=>{rmSync(output,{force:true}); console.log('Callback tunnel stopped.');process.exitCode=code??1;});
  process.on('SIGINT',()=>tunnel.kill());
} catch { console.error('Start WhatsApp staging first. The local callback challenge did not pass.'); process.exitCode=1; }
