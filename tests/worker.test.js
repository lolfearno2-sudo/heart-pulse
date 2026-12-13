import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import api from '../worker/src/index.js';
import relay from '../worker/telegram-relay.js';

const schema = readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
const origin = 'https://lolfearno2-sudo.github.io';
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

// Use the same SQL as the Worker and make D1 batch boundaries explicit in SQLite.
function database(filename = ':memory:') {
  const sql = new DatabaseSync(filename);
  sql.exec(schema);
  return {
    sql,
    prepare(query) {
      const statement = sql.prepare(query);
      let params = [];
      return {
        bind(...args) { params = args; return this; },
        all() { return { results: statement.all(...params) }; },
        first() { return statement.get(...params); },
        run() { return statement.run(...params); }
      };
    },
    batch(items) {
      sql.exec('BEGIN IMMEDIATE');
      try {
        const result = items.map(s => s.all());
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

function environment() {
  return { DB: database(), ALLOWED_ORIGIN: origin, BOT_TOKEN: crypto.randomUUID(), CHAT_ID: 'testing' };
}
function call(env, path, method = 'GET', body, site = origin) {
  return api.fetch(new Request('https://unit.invalid/api/' + path, {
    method, headers: { Origin: site, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), env);
}
const post = (env, id = crypto.randomUUID()) => call(env, 'reaction', 'POST', { id });
const count = async env => (await (await call(env, 'count')).json()).count;
const success = () => Response.json({ ok: true, result: { message_id: 1 } });

test('GET has no side effects, and only the configured site may write', async () => {
  const env = environment();
  globalThis.fetch = () => { throw Error('unexpected notification'); };
  assert.equal(await count(env), 0);
  assert.equal(await count(env), 0);
  assert.equal((await call(env, 'reaction', 'OPTIONS')).status, 204);
  assert.equal((await call(env, 'reaction', 'GET')).status, 405);
  const forbidden = await call(env, 'reaction', 'POST', { id: crypto.randomUUID() }, 'https://unrelated.invalid');
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.has('access-control-allow-origin'), false);
  assert.equal((await call(env, 'count')).headers.get('access-control-allow-origin'), origin);
  assert.equal((await call(env, 'reaction', 'POST', { id: crypto.randomUUID(), count: 100 })).status, 400);
  assert.equal((await call(env, 'reaction', 'POST', { id: 'x'.repeat(160) })).status, 413);
  assert.equal(await count(env), 0);
  assert.equal(env.DB.sql.prepare('select count(*) as n from limits').get().n, 0);
});

test('one click persists across a database reopen and replay returns the same result', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pulse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'counter.db');
  const env = { ...environment(), DB: database(dbPath) };
  const id = crypto.randomUUID();
  const messages = [];
  globalThis.fetch = async (_, options) => { messages.push(JSON.parse(options.body)); return success(); };
  const first = await post(env, id);
  assert.equal(first.status, 201);
  assert.deepEqual(await first.json(), { count: 1, delivery: 'sent' });
  env.DB.sql.close();
  env.DB = database(dbPath);
  assert.equal(await count(env), 1);
  assert.equal((await post(env, id)).status, 200);
  assert.deepEqual(messages, [{ chat_id: 'testing', text: '💗 Получена новая реакция!\n\nОбщее количество реакций: 1' }]);
  assert.equal(await count(env), 1);
  env.DB.sql.close();
});

test('five concurrent requests get unique values; excess requests return 429', async () => {
  const env = environment();
  globalThis.fetch = success;
  const responses = await Promise.all(Array.from({ length: 5 }, () => post(env)));
  const totals = await Promise.all(responses.map(async r => (await r.json()).count));
  assert.deepEqual(totals.sort(), [1,2,3,4,5]);
  // Fill the current window explicitly to avoid a boundary at the end of the test.
  env.DB.sql.prepare("UPDATE limits SET used=5, period=? WHERE bucket='burst'").run(Math.floor(Date.now()/10000));
  const result = await post(env);
  assert.equal(result.status, 429);
  assert.ok(+result.headers.get('retry-after') >= 1);
  assert.equal(await count(env), 5);
});

test('concurrent copies of the same request take a single delivery lease', async () => {
  const env = environment();
  const id = crypto.randomUUID();
  let requests = 0;
  globalThis.fetch = async () => { requests++; await new Promise(resolve => setTimeout(resolve, 10)); return success(); };
  const responses = await Promise.all(Array.from({ length: 5 }, () => post(env, id)));
  assert.equal(responses.filter(r => r.status === 201).length, 1);
  assert.equal(requests, 1);
  assert.equal(await count(env), 1);
});

test('Telegram throttling keeps the entry pending and retry sends the original number once', async () => {
  const env = environment();
  const id = crypto.randomUUID();
  globalThis.fetch = async () => Response.json({ ok: false, parameters: { retry_after: 40 } }, { status: 429 });
  const result = await post(env, id);
  assert.equal(result.status, 202);
  assert.equal((await result.json()).retryAfter, 40);
  globalThis.fetch = success;
  assert.equal((await post(env, id)).status, 202);
  env.DB.sql.exec('UPDATE reactions SET next_try=0');
  assert.equal((await (await post(env, id)).json()).delivery, 'sent');
  assert.equal(await count(env), 1);
});

test('no secrets, offline API, rejection, scheduled retry, database outage and recovery', async () => {
  const env = environment();
  const key = crypto.randomUUID();
  const token = env.BOT_TOKEN;
  delete env.BOT_TOKEN;
  globalThis.fetch = async () => { throw Error(token); };
  assert.equal((await (await post(env, key)).json()).delivery, 'unconfigured');
  env.BOT_TOKEN = token;
  const result = await post(env, key);
  assert.equal(result.status, 202);
  assert.ok(!(await result.text()).includes(token));
  globalThis.fetch = () => Response.json({ ok: false });
  assert.equal((await post(env)).status, 202);
  env.DB.sql.exec('UPDATE reactions SET next_try=0');
  globalThis.fetch = success;
  await api.scheduled(null, env);
  assert.equal(env.DB.sql.prepare('SELECT SUM(delivered) as n FROM reactions').get().n, 2);
  assert.equal(await count(env), 2);
  const broken = { ...env, DB: null };
  assert.equal((await call(broken, 'count')).status, 503);
  assert.equal((await post(broken)).status, 503);
  assert.equal(await count(env), 2);
});

test('unsigned calls to the external sender never reach Telegram', async () => {
  const env = environment();
  let calls = 0;
  globalThis.fetch = () => { calls++; return success(); };
  const req = new Request('https://example.invalid/notify', {
    method: 'POST', body: '{}', headers: { 'X-Signature': 'x'.repeat(88), 'Content-Length': '2' }
  });
  assert.equal((await relay.fetch(req, env)).status, 403);
  assert.equal(calls, 0);
});

test('signed handoff reaches the intended chat, tampered counts are refused', async () => {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const encode = async (type, key) => Buffer.from(await crypto.subtle.exportKey(type, key)).toString('base64');
  const publicKey = await encode('spki', keys.publicKey);
  const source = readFileSync(new URL('../worker/telegram-relay.js', import.meta.url), 'utf8')
    .replace(/const PUBLIC_KEY = '[^']+'/, "const PUBLIC_KEY = '" + publicKey + "'");
  const sender = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
  const server = {
    DB: database(), ALLOWED_ORIGIN: origin, RELAY_URL: 'https://relay.example.workers.dev',
    RELAY_SIGNING_KEY: await encode('pkcs8', keys.privateKey)
  };
  const secretEnv = environment();
  const messages = [];
  let rejected;
  globalThis.fetch = async (url, opts) => {
    if (url === server.RELAY_URL + '/notify') {
      const relayRequest = body => new Request(url, { ...opts, body, headers: {
        ...opts.headers, 'Content-Length': String(Buffer.byteLength(body))
      }});
      const altered = JSON.stringify({ ...JSON.parse(opts.body), count: 9 });
      rejected = (await sender.fetch(relayRequest(altered), secretEnv)).status;
      return sender.fetch(relayRequest(opts.body), secretEnv);
    }
    assert.equal(url, 'https://api.telegram.org/bot' + secretEnv.BOT_TOKEN + '/sendMessage');
    messages.push(JSON.parse(opts.body));
    return success();
  };
  const result = await post(server);
  assert.equal(result.status, 201);
  assert.equal(rejected, 403);
  assert.deepEqual(messages, [{ chat_id: 'testing', text: '💗 Получена новая реакция!\n\nОбщее количество реакций: 1' }]);
});

test('Workers use manual redirects and never forward Telegram credentials to another host', async () => {
  const env = environment();
  let requests = 0;
  let mode;
  globalThis.fetch = async (_, options) => {
    requests++;
    mode = options.redirect;
    return Response.redirect('https://unrelated.invalid/', 307);
  };
  const id = crypto.randomUUID();
  const response = await post(env, id);
  assert.equal(mode, 'manual');
  assert.equal(response.status, 202);
  assert.equal((await response.json()).delivery, 'pending');
  assert.equal(await count(env), 1);
  assert.equal(requests, 1);
  env.DB.sql.exec('UPDATE reactions SET next_try=0');
  globalThis.fetch = success;
  assert.equal((await (await post(env, id)).json()).delivery, 'sent');
  assert.equal(await count(env), 1);
});
