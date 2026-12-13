import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('../docs/script.js', import.meta.url), 'utf8');
const ok = () => Response.json({ count: 1, delivery: 'sent' }, { status: 201 });

async function browser(post, storage = new Map(), reduced = false) {
  function element() {
    return {
      classList: { add() {}, remove() {}, toggle() {} }, style: { setProperty() {} },
      setAttribute() {}, querySelector: () => ({}), disabled: false, children: [],
      append(item) { this.children.push(item); }, replaceChildren() { this.children = []; },
      addEventListener(name, handler) { this[name] = handler; }
    };
  }
  const dom = new Map();
  const get = selector => {
    if (!dom.has(selector)) dom.set(selector, element());
    return dom.get(selector);
  };
  get('#retry').hidden = true;
  const navigator = { onLine: true };
  const ops = [];
  let tick = 0;
  let order = 0;
  const timers = new Map();
  function advance(ms) {
    tick += ms;
    for (const [id, timer] of timers) {
      if (timer.at > tick) continue;
      timers.delete(id);
      timer.cb();
    }
  }
  runInNewContext(script, {
    document: { ...element(), querySelector: get, createElement: element },
    navigator, window: element(), matchMedia: () => ({ matches: reduced }),
    crypto, AbortController, Date: { now: () => tick },
    setTimeout(cb, ms) { timers.set(++order, { at: tick + ms, cb }); return order; },
    clearTimeout(id) { timers.delete(id); },
    sessionStorage: {
      getItem: key => storage.get(key) || null, setItem: (key, val) => storage.set(key, val),
      removeItem: key => storage.delete(key)
    },
    fetch: async (_url, init) => {
      if (init.method === 'GET') return Response.json({ count: 0, notifications: true });
      ops.push(JSON.parse(init.body).id);
      return post(ops);
    }
  });
  await new Promise(resolve => setImmediate(resolve));
  return { get, advance, navigator, ops };
}

test('the client sends only on click, locks both controls and removes its flying hearts', async () => {
  const { get, advance, ops } = await browser(ok);
  assert.equal(ops.length, 0);
  const first = get('#heart').click();
  assert.ok(get('#send').disabled && get('#heart').disabled);
  await get('#send').click();
  await first;
  assert.equal(ops.length, 1);
  assert.equal(get('#count').textContent, '1');
  assert.equal(get('#message').textContent, 'Реакция отправлена! 💗');
  assert.equal(get('#burst').children.length, 15);
  advance(1300);
  assert.equal(get('#burst').children.length, 0);
  assert.equal(get('#send').disabled, false);
});

test('a lost acknowledgement survives reload and uses the same ID on manual retry', async () => {
  const storage = new Map();
  const broken = await browser(() => { throw Error('offline'); }, storage);
  await broken.get('#send').click();
  assert.match(broken.get('#message').textContent, /не подтвердил/);
  const reloaded = await browser(ok, storage);
  assert.equal(reloaded.ops.length, 0);
  await reloaded.get('#retry').click();
  assert.equal(reloaded.ops[0], broken.ops[0]);
  assert.equal(storage.size, 0);
});

test('offline and reduced motion avoid POST and particles, 503 never shows success', async () => {
  const { get, navigator, ops } = await browser(() => Response.json({ error: 'storage' }, { status: 503 }), new Map(), true);
  navigator.onLine = false;
  await get('#heart').click();
  assert.equal(ops.length, 0);
  assert.match(get('#message').textContent, /Нет интернета/);
  navigator.onLine = true;
  await get('#send').click();
  assert.equal(get('#burst').children.length, 0);
  assert.equal(get('#count').textContent, '0');
  assert.match(get('#message').textContent, /не подтвердил/);
});

test('Telegram backoff locks only the retry once the normal click delay ends', async () => {
  const { get, advance, ops } = await browser(ids => ids.length > 1 ? ok() :
    Response.json({ count: 1, delivery: 'pending', retryAfter: 10 }, { status: 202 }));
  await get('#heart').click();
  assert.equal(get('#count').textContent, '1');
  assert.match(get('#message').textContent, /в очереди/);
  advance(1500);
  assert.equal(get('#retry').disabled, true);
  assert.equal(get('#heart').disabled, false);
  await get('#retry').click();
  assert.equal(ops.length, 1);
  advance(9000);
  assert.equal(get('#retry').disabled, false);
  await get('#retry').click();
  assert.equal(ops[0], ops[1]);
  assert.equal(get('#message').textContent, 'Реакция отправлена! 💗');
});
