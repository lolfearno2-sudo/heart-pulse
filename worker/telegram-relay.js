// Standalone Cloudflare Worker for an owner who manages their own Telegram secrets.
// This is a public ECDSA verification key. Only the API has the signing key.
const PUBLIC_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEddNCEDa1sMe1pUB9IIOkiFaQ0WICDp0m5g8tnVDS2XZXQXw9XE1gAXySedhlH+8qPH3WSih+HcAqKxleEHxzGQ==';

function decode(text) {
  return Uint8Array.from(atob(text), char => char.charCodeAt(0));
}

async function verifiedCount(request) {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/notify') return null;
  const signature = request.headers.get('X-Signature');
  const length = Number(request.headers.get('Content-Length'));
  if (!signature || signature.length !== 88 || !length || length > 256) return null;
  const body = await request.text();
  const key = await crypto.subtle.importKey('spki', decode(PUBLIC_KEY),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' },
    key, decode(signature), new TextEncoder().encode(body));
  if (!valid) return null;
  const { count, expires } = JSON.parse(body);
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(expires) ||
      expires < now || expires > now + 60) return null;
  return count;
}

export default {
  async fetch(request, env) {
    const count = await verifiedCount(request).catch(() => null);
    if (!count) return Response.json({ ok: false }, { status: 403 });
    if (!env.BOT_TOKEN || !env.CHAT_ID) return Response.json({ ok: false }, { status: 503 });
    try {
      const result = await fetch('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendMessage', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(6000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: env.CHAT_ID,
          text: '💗 Получена новая реакция!\n\nОбщее количество реакций: ' + count
        })
      });
      if (result.status >= 300 && result.status < 400) return Response.json({ ok: false }, { status: 502 });
      const body = await result.json();
      if (result.ok && body.ok === true) return Response.json({ ok: true });
      const delay = Number(body.parameters?.retry_after) || 0;
      return Response.json({ ok: false, parameters: { retry_after: delay } }, { status: 502 });
    } catch {
      return Response.json({ ok: false }, { status: 502 });
    }
  }
};
