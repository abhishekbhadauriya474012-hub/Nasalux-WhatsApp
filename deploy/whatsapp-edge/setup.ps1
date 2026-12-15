param([switch]$FirstInstall, [switch]$ConfigureReceiver)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if ($FirstInstall -eq $ConfigureReceiver) { throw 'Select either -FirstInstall or -ConfigureReceiver.' }
function Invoke-NasaluxWrangler {
    & npx.cmd --yes wrangler@4 @args
    if ($LASTEXITCODE -ne 0) { throw 'Wrangler stopped. Check the account and existing resources before continuing.' }
}
if ($FirstInstall) {
    Invoke-NasaluxWrangler whoami
    $account = (Read-Host 'Cloudflare account ID for the new Nasalux Worker and queues').Trim()
    if ($account -notmatch '^[0-9a-f]{32}$') { throw 'Invalid Cloudflare account ID.' }
    $env:CLOUDFLARE_ACCOUNT_ID = $account
    if ((Read-Host 'Only for a new installation. Confirm no worker named nasalux-wa-3937 exists in this account. Type NEW') -cne 'NEW') { return }
    Invoke-NasaluxWrangler queues create nasalux-wa-3937-review
    Invoke-NasaluxWrangler queues create nasalux-wa-3937
    Invoke-NasaluxWrangler queues consumer http add nasalux-wa-3937 --message-retries 10 --dead-letter-queue nasalux-wa-3937-review --visibility-timeout-secs 120
    Invoke-NasaluxWrangler deploy
    # Pass only the two webhook secrets to Wrangler via stdin. Never print the JSON.
    $secrets = & node -e "const s = require('node:util').parseEnv(require('node:fs').readFileSync('../../data/staging/settings.env','utf8')); const {META_APP_SECRET,META_WEBHOOK_VERIFY_TOKEN}=s; if(!META_APP_SECRET||!META_WEBHOOK_VERIFY_TOKEN)process.exit(1);process.stdout.write(JSON.stringify({META_APP_SECRET,META_WEBHOOK_VERIFY_TOKEN}))"
    if ($LASTEXITCODE -ne 0) { throw 'Check the private staging settings.' }
    try {
        $secrets | & npx.cmd --yes wrangler@4 secret bulk
        if ($LASTEXITCODE -ne 0) { throw 'Worker secrets not confirmed. Keep the existing Meta callback.' }
    } finally { Remove-Variable secrets }
    Invoke-NasaluxWrangler queues info nasalux-wa-3937
    Write-Output 'Next configure the receiver. Do not switch Meta until a signed smoke test succeeds.'
    return
}
$file = Join-Path $PSScriptRoot '../../data/staging/cloudflare.env'
if (Test-Path -LiteralPath $file) { throw 'Receiver already configured. No credentials changed.' }
$account = (Read-Host 'Cloudflare account ID').Trim()
$queue = (Read-Host 'Main queue ID for nasalux-wa-3937').Trim()
if ($account -notmatch '^[0-9a-f]{32}$' -or $queue -notmatch '^[0-9a-f]{32}$') { throw 'Invalid IDs.' }
$token = Read-Host 'Cloudflare Queues Edit token scoped to this account' -AsSecureString
$credential = [System.Net.NetworkCredential]::new('nasalux',$token)
try {
    $uri = "https://api.cloudflare.com/client/v4/accounts/$account/queues/$queue"
    $info = Invoke-RestMethod -Method Get -Uri $uri -MaximumRedirection 0 -Headers @{Authorization=('Bearer '+$credential.Password)}
    if (!$info.success -or $info.result.queue_name -cne 'nasalux-wa-3937' -or $info.result.consumers.type -notcontains 'http_pull') { throw 'Main queue and HTTP pull consumer could not be verified.' }
    $content = "CF_ACCOUNT_ID=$account`nCF_QUEUE_ID=$queue`nCF_QUEUE_TOKEN=" + $credential.Password + "`n"
    $stream = [IO.File]::Open($file,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($content)
        $stream.Write($bytes,0,$bytes.Length)
    } finally { $stream.Dispose() }
} finally { Remove-Variable credential,token,content,bytes -ErrorAction SilentlyContinue }
Write-Output 'Receiver configured. Restart Start-Nasalux-3937.cmd to load it.'
