'use strict';

const api = 'https://heart-pulse-api.funnygranola64.chatgpt.site';
const heart = document.querySelector('#heart');
const send = document.querySelector('#send');
const retry = document.querySelector('#retry');
const counter = document.querySelector('#count');
const feedback = document.querySelector('.feedback');
const message = document.querySelector('#message');
const notice = document.querySelector('#notice span');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const storageKey = 'heart-pulse.request.v1';
let busy = false;
let latestCount = -1;
let lastRead = 0;
let pauseUntil = 0;
let unblock;
let retryAt = 0;
let retryTimer;
let pending = null;

// The tab keeps only the last unresolved operation. The total always comes from D1.
try {
  const saved = JSON.parse(sessionStorage.getItem(storageKey));
  if (typeof saved?.id === 'string') pending = saved;
} catch { /* The in-memory key also works when storage is disabled. */ }

function remember(value) {
  pending = value;
  try {
    if (pending) sessionStorage.setItem(storageKey, JSON.stringify(pending));
    else sessionStorage.removeItem(storageKey);
  } catch { /* Allow private browsing. */ }
}

function show(text, action = '', success = false) {
  message.textContent = text;
  feedback.classList.toggle('success', success);
  retry.hidden = !action;
  retry.textContent = action;
  retry.disabled = busy || Date.now() < Math.max(pauseUntil, retryAt);
}

function controls() {
  const locked = busy || Date.now() < pauseUntil;
  send.disabled = heart.disabled = locked;
  retry.disabled = locked || Date.now() < retryAt;
  send.setAttribute('aria-busy', String(busy));
  send.querySelector('span').textContent = busy ? 'Отправляем…' : 'Отправить реакцию';
}

function cooldown(seconds, after) {
  clearTimeout(unblock);
  pauseUntil = Date.now() + seconds * 1000;
  unblock = setTimeout(() => {
    controls();
    if (after && !busy) after();
  }, seconds * 1000 + 50);
}

function postponeRetry(seconds = 0, after) {
  clearTimeout(retryTimer);
  retryAt = Date.now() + seconds * 1000;
  if (seconds > 0) retryTimer = setTimeout(() => {
    controls();
    if (after && !busy) after();
  }, seconds * 1000 + 50);
}

function showCount(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Invalid total');
  if (value <= latestCount) return;
  if (latestCount >= 0 && !reducedMotion.matches) {
    counter.animate?.([{ transform: 'scale(1.18)' }, { transform: 'scale(1)' }], { duration: 330 });
  }
  counter.textContent = value.toLocaleString('ru-RU');
  latestCount = value;
}

async function request(path, id) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(api + path, {
      method: id ? 'POST' : 'GET',
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal: controller.signal, redirect: 'error',
      headers: id ? { 'Content-Type': 'application/json' } : {},
      body: id ? JSON.stringify({ id }) : undefined
    });
    const data = await response.json();
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function setNotice(ready) {
  notice.textContent = ready
    ? 'Нажатие отправляет уведомление владельцу сайта в Telegram.'
    : 'При нажатии уведомление владельцу сайта сохранится до подключения Telegram.';
}

function describePending() {
  if (pending.saved) show('Реакция учтена. Доставка уведомления пока не подтверждена.', 'Повторить доставку');
  else show('Нет подтверждения прошлой отправки. Повтори её без двойного счёта.', 'Повторить');
}

async function readCount() {
  lastRead = Date.now();
  try {
    const { status, data } = await request('/api/count');
    if (status !== 200) throw Error('Unavailable');
    showCount(data.count);
    setNotice(data.notifications);
    if (!busy && !retry.hidden && !pending) show('');
  } catch {
    if (latestCount < 0) counter.textContent = '—';
    if (!busy && !pending) {
      show(navigator.onLine ? 'Не удалось обновить счётчик.' : 'Нет подключения к интернету.', 'Обновить счётчик');
    }
  }
}

function animateHeart() {
  if (reducedMotion.matches) return;
  heart.classList.remove('beat');
  void heart.offsetWidth;
  heart.classList.add('beat');
  const burst = document.querySelector('#burst');
  const radius = heart.clientWidth;
  for (let i = 0; i < 15; i++) {
    const item = document.createElement('i');
    const angle = 2 * Math.PI * i / 15 + Math.random() * .23;
    const distance = radius * (.61 + Math.random() * .36);
    item.style.setProperty('--x', Math.cos(angle) * distance + 'px');
    item.style.setProperty('--y', Math.sin(angle) * distance - radius * .14 + 'px');
    item.style.setProperty('--size', 14 + Math.random() * 18 + 'px');
    item.style.setProperty('--r', Math.round(Math.random() * 120 - 60) + 'deg');
    item.style.filter = 'hue-rotate(' + (i % 3 - 1) * 27 + 'deg)';
    burst.append(item);
  }
  setTimeout(() => burst.replaceChildren(), 1100);
}

async function react(repeat = false) {
  if (busy || Date.now() < pauseUntil || (repeat && Date.now() < retryAt)) return;
  animateHeart();
  if (!navigator.onLine) {
    show('Нет интернета. Проверь подключение и повтори попытку.', pending ? 'Повторить' : '');
    return;
  }
  // An unknown outcome must be resolved with the same key even after a reload.
  const operation = pending && (repeat || !pending.saved) ? pending : { id: crypto.randomUUID(), saved: false };
  postponeRetry();
  remember(operation);
  busy = true;
  controls();
  show('');
  try {
    const { status, data } = await request('/api/reaction', operation.id);
    if (status === 429) {
      showCount(data.count);
      if (data.saved === true) remember({ id: operation.id, saved: true });
      const wait = Math.max(1, Number(data.retryAfter) || 10);
      cooldown(wait, () => show('Теперь можно повторить попытку.', 'Повторить'));
      show('Слишком много нажатий. Повтори через ' + wait + ' с.', 'Повторить');
    } else if (status === 202 && ['pending', 'unconfigured'].includes(data.delivery)) {
      showCount(data.count);
      remember({ id: operation.id, saved: true });
      setNotice(data.delivery !== 'unconfigured');
      cooldown(1.2);
      if (data.delivery === 'pending') {
        const delay = Math.max(1, Number(data.retryAfter) || 5);
        postponeRetry(delay, () => show('Реакция учтена. Можно повторить доставку.', 'Повторить доставку'));
        show('Реакция учтена. Уведомление в очереди. Повтор доступен через ' + delay + ' с.', 'Повторить доставку');
      } else {
        show('Реакция учтена. Уведомление ждёт подключения Telegram.', 'Повторить доставку');
      }
    } else if ((status === 201 || status === 200) && data.delivery === 'sent') {
      showCount(data.count);
      remember(null);
      setNotice(true);
      cooldown(1.2);
      show('Реакция отправлена! 💗', '', true);
    } else {
      throw Error('Unconfirmed');
    }
  } catch {
    cooldown(1);
    show(navigator.onLine
      ? 'Сервер не подтвердил отправку. Можно повторить без двойного счёта.'
      : 'Связь прервалась. Проверь интернет и повтори попытку.', 'Повторить');
  } finally {
    busy = false;
    controls();
  }
}

for (const button of [heart, send]) button.addEventListener('click', () => react());
retry.addEventListener('click', () => pending ? react(true) : readCount());
window.addEventListener('online', () => {
  if (pending) describePending();
  else if (!busy) { show(''); readCount(); }
});
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !busy && Date.now() - lastRead > 30000) readCount();
});

const sky = document.querySelector('.sky');
for (let i = 0; i < 62; i++) {
  const mote = document.createElement('span');
  const star = i % 5 === 0;
  mote.className = star ? 'dust star' : 'dust';
  mote.style.left = (i * 37.61 + 5) % 100 + '%';
  mote.style.top = (i * 21.3 + 9 * Math.sin(i) + 10) % 100 + '%';
  mote.style.width = (star ? 8 + i % 14 : 2 + i % 4) + 'px';
  mote.style.setProperty('--delay', -(i % 10) + 's');
  mote.style.setProperty('--duration', 4 + i % 6 + 's');
  sky.append(mote);
}
if (pending) describePending();
readCount();
