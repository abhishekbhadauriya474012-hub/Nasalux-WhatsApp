const utf8 = new TextEncoder();
const reply = (status, body = '') => new Response(body, {
  status, headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' }
});

// Keep the signed bytes intact. The queue and its pull token alone cannot read customer data.
async function seal(secret, raw, mac) {
  const material = await crypto.subtle.importKey('raw', utf8.encode(secret), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: utf8.encode('nasalux-wa-3937'),
    info: utf8.encode('queue/v1')
  }, material, {name: 'AES-GCM', length: 256}, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const clear = new Uint8Array(32 + raw.byteLength);
  clear.set(mac);
  clear.set(new Uint8Array(raw), 32);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,clear));
  let data = String.fromCharCode(...iv);
  for (let i=0; i<encrypted.length; i+=8192) data += String.fromCharCode(...encrypted.subarray(i,i+8192));
  return 'v1.' + btoa(data);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/webhooks/whatsapp') return reply(404);
    if (!env.META_APP_SECRET || !env.META_WEBHOOK_VERIFY_TOKEN || !env.INCOMING) return reply(503);
    if (request.method === 'GET') {
      const q = url.searchParams;
      const challenge = q.get('hub.challenge');
      return q.get('hub.mode') === 'subscribe' && challenge && challenge.length <= 512 &&
        q.get('hub.verify_token') === env.META_WEBHOOK_VERIFY_TOKEN ? reply(200,challenge) : reply(403);
    }
    if (request.method !== 'POST') return reply(405);
    const sig = request.headers.get('x-hub-signature-256') || '';
    if (!/^sha256=[a-f0-9]{64}$/.test(sig)) return reply(401);
    // Leave room for the authentication tag, signature, base64 and queue metadata.
    const limit = 96_000;
    if (Number(request.headers.get('content-length')) > limit) return reply(413);
    const raw = await request.arrayBuffer();
    if (raw.byteLength > limit) return reply(413);
    const mac = Uint8Array.from(sig.slice(7).match(/../g), x => parseInt(x,16));
    const key = await crypto.subtle.importKey('raw',utf8.encode(env.META_APP_SECRET),
      {name:'HMAC',hash:'SHA-256'},false,['verify']);
    if (!await crypto.subtle.verify('HMAC',key,mac,raw)) return reply(401);
    let event;
    try { event = JSON.parse(new TextDecoder().decode(raw)); } catch { return reply(400); }
    if (event?.object !== 'whatsapp_business_account' || !Array.isArray(event.entry)) return reply(400);
    // Only queue 3937 or Meta's synthetic dashboard sample. The adapter also filters recipients.
    const relevant = event.entry.some(e => Array.isArray(e?.changes) && e.changes.some(c => {
      const id = c?.value?.metadata?.phone_number_id;
      return c?.field === 'messages' && (id === '1543368302191108' || id === '123456123');
    }));
    if (!relevant) return reply(200,'IGNORED');
    try {
      await env.INCOMING.send(await seal(env.META_APP_SECRET,raw,mac), {contentType:'text'});
      return reply(200,'QUEUED');
    } catch { return reply(503); }
  }
};
