const {chromium}=require(process.env.PW_PATH||'playwright'),fs=require('node:fs'),assert=require('node:assert/strict');
(async()=>{
const {sample}=await import('./sample.mjs'),{handle}=await import('../worker.mjs');
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,headless:true});
try{
for(const [width,height] of [[1440,900],[390,844],[820,1000],[320,678]]){
 const f=await sample(),role=width>820?'owner':'partner';
 const page=await browser.newPage({viewport:{width,height}});
 const errors=[];
 page.on('pageerror',e=>{errors.push(e.message);console.log(e.stack)});page.on('console',m=>{if(m.type()==='error')console.log(m.text())});
 let lists=0;page.on('request',r=>{if(r.url().includes('/api/orders?'))lists++;});
 await page.route('**/*',async route=>{
  const request=route.request(),u=new URL(request.url());
  if(u.origin!=='https://desk.example')return route.abort();
  const ASSETS={fetch:async()=>{
   const path=u.pathname==='/'?'/index.html':u.pathname;
   if(!['/index.html','/app.js','/style.css','/layers.svg','/mark.svg'].includes(path))return new Response(null,{status:404});
   const contentType={html:'text/html',js:'text/javascript',css:'text/css',svg:'image/svg+xml'}[path.split('.').pop()];
   return new Response(fs.readFileSync(__dirname+'/../web'+path),{headers:{'Content-Type':contentType+';charset=utf-8'}});
  }};
  const res=await handle(new Request(u,{method:request.method(),headers:await request.allHeaders(),body:request.postData()??undefined}),{...f.env,ASSETS},f.now,f.transport);
  return route.fulfill({status:res.status,headers:Object.fromEntries(res.headers),body:await res.text()});
 });
 page.setDefaultTimeout(7000);
 await page.goto('https://desk.example/');
 const shot=name=>page.screenshot({path:require('node:path').join(require('node:os').tmpdir(),'nx-'+name+width+'.png'),animations:'disabled'});
 await page.locator('#firstSetup').waitFor();if(width===1440)await shot('signin');
 await page.locator('[name=role]').selectOption(role);
 await page.locator('input[name=key]').fill((role==='owner'?'a':'b').repeat(32));
 await page.locator('#login input[name=next]').fill('sample passphrase');
 await page.locator('#login input[name=repeat]').fill('sample passphrase');
 await page.locator('#login button').click();
 await page.waitForSelector('button.row');
 const check=async()=>assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
 await check();await shot('desk');
 assert.equal(await page.locator('#automation').isDisabled(),role!=='owner');
 if(role==='owner'){
   page.once('dialog',d=>d.accept());await page.locator('#automation').click();
   await page.waitForSelector('#automation:has-text("Live OFF"):enabled');
   await page.waitForFunction(()=>!document.querySelector('#refresh').disabled);
   assert.equal(f.calls.length,0);
 }
 const startLists=lists;
 await page.locator('#search').fill('aditi');await page.waitForFunction(()=>document.querySelectorAll('button.row').length===1);
 await page.locator('[data-view=inbox]').click();await page.waitForSelector('#heading:has-text("WhatsApp inbox")');
 assert.equal(lists,startLists);
 await page.locator('button.row').first().click();await page.waitForSelector('textarea');await check();await shot('chat');
 await page.locator('textarea').fill('Test reply');await page.locator('#write button').click();
 await page.waitForSelector('.bubble:has-text("Test reply")');assert.equal(f.calls.length,1);
 await page.locator('#resolve').click();await page.waitForSelector('#resolve:has-text("Reopen")');
 
 await page.locator('#close').click();await page.locator('#security').click();
 await page.locator('[name=current]').fill('sample passphrase');
 await page.locator('#changePassword input[name=next]').fill('replacement passphrase');
 await page.locator('#changePassword input[name=repeat]').fill('replacement passphrase');
 await page.locator('#changePassword .primary').click();await page.waitForSelector('#saved');
 await page.locator('#logout').click();
 await page.locator('[name=role]').selectOption(role);
 await page.locator('#login input[name=password]').fill('replacement passphrase');
 await page.locator('#login button').click();await page.waitForSelector('button.row');
 await page.locator('#logout').click();
 await page.waitForSelector('#login');assert.deepEqual(errors,[]);
 console.log('Layout and inbox passed',width);f.db.close();await page.close();
}
}finally{await browser.close();}
})();
