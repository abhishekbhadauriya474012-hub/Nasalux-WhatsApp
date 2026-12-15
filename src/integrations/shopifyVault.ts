import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SHOP_DOMAIN, ShopifyProblem, type Credentials } from './shopifyClient.ts';

// The child receives only a fixed program. Bytes travel over anonymous pipes.
async function dpapi(action:'Protect'|'Unprotect', input:Buffer):Promise<Buffer> {
  if (process.platform !== 'win32') throw new ShopifyProblem('WINDOWS_REQUIRED');
  const exe=path.join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const program=[
    "$ErrorActionPreference='Stop'",
    "[void][Reflection.Assembly]::LoadWithPartialName('System.Security')",
    '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    "$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    '$out=[System.Security.Cryptography.ProtectedData]::'+action+'($data,$null,$scope)',
    '[Console]::Out.Write([Convert]::ToBase64String($out))'
  ].join(';');
  return new Promise((resolve,reject)=>{
    const fail=()=>reject(new ShopifyProblem('WINDOWS_VAULT'));
    const proc=spawn(exe,['-NoProfile','-NonInteractive','-Command',program],
      {windowsHide:true,timeout:15000,stdio:['pipe','pipe','ignore']});
    let result='';
    proc.on('error',fail);
    proc.stdout.setEncoding('ascii').on('data',chunk=>{result+=chunk});
    proc.stdin.on('error',fail);
    proc.on('close',code=>{
      if (code !== 0 || !result || !/^[A-Za-z0-9+/]+=*$/.test(result)) return fail();
      resolve(Buffer.from(result,'base64'));
    });
    proc.stdin.end(input.toString('base64'));
  });
}

export function vaultPath() {
  const base = process.env.LOCALAPPDATA;
  if (!base || !path.isAbsolute(base)) throw new ShopifyProblem('WINDOWS_PROFILE');
  return path.join(base,'Nasalux-WhatsApp',SHOP_DOMAIN+'.dpapi');
}

export async function loadCredentials(file=vaultPath()):Promise<Credentials> {
  try {
    const raw=await dpapi('Unprotect',await readFile(file));
    const v=JSON.parse(raw.toString('utf8'));
    if (v.domain!==SHOP_DOMAIN || !v.clientId || !v.clientSecret) throw new Error();
    return {clientId:v.clientId,clientSecret:v.clientSecret};
  } catch { throw new ShopifyProblem('WINDOWS_VAULT'); }
}

export async function saveCredentials(input:Credentials,file=vaultPath()) {
  const bytes=await dpapi('Protect',Buffer.from(JSON.stringify({...input,domain:SHOP_DOMAIN})));
  const tmp=file+'.'+randomUUID()+'.tmp';
  await mkdir(path.dirname(file),{recursive:true});
  try {
    await writeFile(tmp,bytes,{flag:'wx',mode:0o600});
    const check=await loadCredentials(tmp);
    if(check.clientId!==input.clientId || check.clientSecret!==input.clientSecret) throw new ShopifyProblem('WINDOWS_VAULT');
    await rename(tmp,file);
  } finally { await rm(tmp,{force:true}); }
}
