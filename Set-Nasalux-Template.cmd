@echo off
setlocal
cd /d "%~dp0"
node -e "const f=require('node:fs');const s=f.readFileSync(process.argv[1],'utf8');eval(s.slice(s.lastIndexOf('\n// NASALUX_UPDATE')+1))" "%~f0"
if errorlevel 1 (
  echo Update failed. Check the folder and run again.
  pause
  exit /b 1
)
echo Restart Start-WhatsApp-Staging.cmd to load the template.
if /i not "%~1"=="--quiet" pause
exit /b 0
// NASALUX_UPDATE
const fs = require('node:fs');
const path = require('node:path');
const sourceFile = path.join('src','stagingServer.ts');
const settingsFile = path.join('data','staging','settings.env');
if (![sourceFile, settingsFile, 'Start-WhatsApp-Staging.cmd'].every(p => fs.existsSync(p))) {
  throw Error('Place this file next to Start-WhatsApp-Staging.cmd in your configured staging folder.');
}
const source = fs.readFileSync(sourceFile,'utf8');
const oldName = "templateName:'nasalux_order_confirmation'";
const newName = "templateName:settings.META_TEMPLATE_NAME || 'nasalux_order_confirmation'";
if (!source.includes(oldName) && !source.includes(newName)) throw Error('Different staging version. No changes made.');
const config = fs.readFileSync(settingsFile,'utf8');
const newline = config.includes('\r\n') ? '\r\n' : '\n';
function field(text, name, value) {
  const line = new RegExp('^[ \\t]*' + name + '[ \\t]*=[^\\r\\n]*','gm');
  if (line.test(text)) return text.replace(line, name + '=' + value);
  return text + (text.endsWith('\n') ? '' : newline) + name + '=' + value + newline;
}
function save(file, oldText, newText) {
  if (oldText === newText) return;
  const tmp = file + '.' + require('node:crypto').randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp,newText,{flag:'wx',mode:0o600});
    fs.renameSync(tmp,file);
  } finally {
    fs.rmSync(tmp,{force:true});
  }
}
const updated = field(field(config,'META_TEMPLATE_LANGUAGE','en'),'META_TEMPLATE_NAME','nasalux_cod_order_confirm');
save(sourceFile,source,source.replace(oldName,newName));
save(settingsFile,config,updated);
console.log('Template configured: nasalux_cod_order_confirm (en).');
