const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const totalSQL = 'SELECT COALESCE(MAX(number), 0) AS count FROM reactions';
const now = () => Math.floor(Date.now() / 1000);

function json(data, status = 200, extra = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...extra } });
}

function hasSender(env) {
  return Boolean((env.BOT_TOKEN && env.CHAT_ID) || (env.RELAY_URL && env.RELAY_SIGNING_KEY));
}

// Only the one global window for each limit is retained. No IP or browser identifiers.
function budget(db, name, seconds, time) {
  return db.prepare(`
    INSERT INTO limits (bucket, period, used) VALUES (?, ?, 1)
    ON CONFLICT(bucket) DO UPDATE SET
      used = CASE WHEN period = excluded.period THEN used + 1 ELSE 1 END,
      period = excluded.period
    RETURNING used
  `).bind(name, Math.floor(time / seconds));
}

async function register(db, key) {
  const time = now();
  // D1 serializes this whole batch. SQLite assigns the sequence number itself.
  // Records are never removed, so the largest number is the persistent total.
  const [short, minute, inserted, found, total] = await db.batch([
    budget(db, 'burst', 10, time),
    budget(db, 'minute', 60, time),
    db.prepare(`
      INSERT INTO reactions (request_key)
      SELECT ? WHERE (SELECT used FROM limits WHERE bucket='burst') <= 5
                 AND (SELECT used FROM limits WHERE bucket='minute') <= 20
      ON CONFLICT(request_key) DO NOTHING RETURNING number
    `).bind(key),
    db.prepare('SELECT number, delivered, next_try FROM reactions WHERE request_key = ?').bind(key),
    db.prepare(totalSQL)
  ]);
  let wait = 0;
  if (short.results[0].used > 5) wait = 10 - time % 10;
  if (minute.results[0].used > 20) wait = Math.max(wait, 60 - time % 60);
  return { row: found.results[0], count: total.results[0].count, fresh: inserted.results.length > 0, wait };
}

async function postJSON(url, payload, headers = {}) {
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(payload)
  });
  if (response.status >= 300 && response.status < 400) return { ok: false, retry: 0 };
  const result = await response.json();
  return { ok: response.ok && result.ok === true, retry: Number(result.parameters?.retry_after) || 0 };
}

async function notify(env, number) {
  if (env.BOT_TOKEN && env.CHAT_ID) {
    return postJSON('https://api.telegram.org/bot' + env.BOT_TOKEN + '/sendMessage', {
      chat_id: env.CHAT_ID,
      text: '💗 Получена новая реакция!\n\nОбщее количество реакций: ' + number
    });
  }
  // An optional sender in the owner's Cloudflare account keeps both bot secrets there.
  const url = new URL(env.RELAY_URL);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev')) throw Error('Invalid sender');
  const bytes = Uint8Array.from(atob(env.RELAY_SIGNING_KEY), char => char.charCodeAt(0));
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const key = await crypto.subtle.importKey('pkcs8', bytes, algorithm, false, ['sign']);
  const payload = { count: number, expires: now() + 30, nonce: crypto.randomUUID() };
  const data = new TextEncoder().encode(JSON.stringify(payload));
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data);
  return postJSON(url.origin + '/notify', payload, { 'X-Signature': btoa(String.fromCharCode(...new Uint8Array(signature))) });
}

async function deliver(env, number) {
  const db = env.DB;
  const lease = crypto.randomUUID();
  const claim = await db.prepare(`
    UPDATE reactions SET lease=?, next_try=?, attempts=attempts+1
    WHERE number=? AND delivered=0 AND next_try<=?
    RETURNING attempts
  `).bind(lease, now() + 45, number, now()).first();
  if (!claim) {
    const row = await db.prepare('SELECT delivered, next_try FROM reactions WHERE number=?').bind(number).first();
    return { ok: Boolean(row.delivered), retry: Math.max(1, row.next_try - now()) };
  }
  let outcome;
  try {
    outcome = await notify(env, number);
  } catch {
    // Network errors may contain the Telegram URL. Never return or log them.
    outcome = { ok: false, retry: 0 };
  }
  const retry = Math.max(outcome.retry, Math.min(3600, 5 * 2 ** Math.min(claim.attempts - 1, 10)));
  await db.prepare(`
    UPDATE reactions SET delivered=?, next_try=?, lease=NULL WHERE number=? AND lease=?
  `).bind(outcome.ok ? 1 : 0, outcome.ok ? 0 : now() + retry, number, lease).run();
  return { ok: outcome.ok, retry };
}

async function drain(env, limit) {
  if (!hasSender(env)) return;
  const pending = await env.DB.prepare(`
    SELECT number FROM reactions WHERE delivered=0 AND next_try<=? ORDER BY next_try, number LIMIT ?
  `).bind(now(), limit).all();
  for (const { number } of pending.results) {
    if (!(await deliver(env, number)).ok) break;
    if (limit > 1) await new Promise(resolve => setTimeout(resolve, 1100));
  }
}

async function reaction(request, env, ctx) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ error: 'json_required' }, 415);
  }
  if (Number(request.headers.get('Content-Length')) > 128) return json({ error: 'too_large' }, 413);
  let body;
  try {
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let raw = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (raw.length + value.length > 128) {
        reader.cancel().catch(() => {});
        return json({ error: 'too_large' }, 413);
      }
      raw += decoder.decode(value, { stream: true });
    }
    body = JSON.parse(raw + decoder.decode());
  } catch {
    return json({ error: 'bad_request' }, 400);
  }
  if (typeof body?.id !== 'string' || !UUID.test(body.id) || Object.keys(body).length !== 1) {
    return json({ error: 'invalid_id' }, 400);
  }
  const { row, count, fresh, wait } = await register(env.DB, body.id);
  if (row?.delivered) return json({ count, delivery: 'sent' });
  if (wait || !row) {
    return json({ error: 'rate_limit', retryAfter: wait || 10, count, saved: Boolean(row) }, 429,
      { 'Retry-After': String(wait || 10) });
  }
  if (!hasSender(env)) return json({ count, delivery: 'unconfigured' }, 202);
  const result = await deliver(env, row.number);
  if (!result.ok) return json({ count, delivery: 'pending', retryAfter: result.retry }, 202);
  if (ctx?.waitUntil) {
    ctx.waitUntil(new Promise(resolve => setTimeout(resolve, 1200)).then(() => drain(env, 1)).catch(() => {}));
  }
  return json({ count, delivery: 'sent' }, fresh ? 201 : 200);
}

async function route(request, env, ctx) {
  const { pathname } = new URL(request.url);
  const method = pathname === '/api/count' ? 'GET' : pathname === '/api/reaction' ? 'POST' : null;
  if (!method) return json({ error: 'not_found' }, 404);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: {
      'Access-Control-Allow-Methods': method + ', OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600'
    } });
  }
  if (request.method !== method) return json({ error: 'method' }, 405, { Allow: method + ', OPTIONS' });
  if (method === 'GET') {
    const { count } = await env.DB.prepare(totalSQL).first();
    return json({ count, notifications: hasSender(env) });
  }
  return reaction(request, env, ctx);
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin');
    if ((origin || request.method !== 'GET') && (!env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN)) {
      return json({ error: 'origin' }, 403);
    }
    let response;
    try {
      response = await route(request, env, ctx);
    } catch {
      response = json({ error: 'storage' }, 503, { 'Retry-After': '5' });
    }
    response.headers.set('Vary', 'Origin');
    if (origin) response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
  },
  async scheduled(_event, env) {
    await drain(env, 10);
  }
};
