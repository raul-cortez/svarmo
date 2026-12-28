'use strict';
// tracker.js — Яндекс Трекер для «Входящих»: кто я, где меня позвали, комментарии, ответ.
// Не бросает: сетевая беда и отказ сервера выглядят одинаково — { ok: false, error }.
const BASE = 'https://api.tracker.yandex.net/v3';
const TIMEOUT_MS = 20_000;

function explain(status, net) {
  if (status === 401) return 'Трекер не принял токен';
  if (status === 403) return 'Нет доступа: проверьте ID организации и права токена';
  if (status === 404) return 'Не найдено в Трекере';
  if (status === 429) return 'Трекер просит подождать: слишком много запросов';
  if (status) return `Трекер ответил ошибкой ${status}`;
  return net === 'AbortError' ? 'Трекер не ответил вовремя' : 'Нет связи с Трекером';
}

function createTracker({ token, org, fetch: f = fetch, query = '' }) {
  // Числовой id — Яндекс 360, остальное — Yandex Cloud. Перепутанный заголовок Трекер отбивает.
  const headers = {
    Authorization: `OAuth ${token}`,
    [/^\d+$/.test(org) ? 'X-Org-ID' : 'X-Cloud-Org-ID']: org,
    'Content-Type': 'application/json',
  };
  let goodQuery = query;

  async function call(method, p, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await f(BASE + p, { method, headers, signal: ctl.signal, body: body ? JSON.stringify(body) : undefined });
      if (!res.ok) return { ok: false, status: res.status, error: explain(res.status) };
      return { ok: true, status: res.status, body: await res.json().catch(() => null) };
    } catch (e) {
      return { ok: false, status: 0, error: explain(0, e && e.name) };
    } finally { clearTimeout(timer); }
  }

  const me = () => call('GET', '/myself');

  // Документация знает «Pending Reply From» с логином, а про me() молчит — поэтому пробуем формы
  // по очереди и дальше ходим той, что сработала.
  async function pending(login) {
    const forms = ['me()', login && `"${login}"`, login && `${login}@`].filter(Boolean)
      .map((who) => `"Pending Reply From": ${who} "Sort By": Updated DESC`);
    let last = null;
    for (const q of goodQuery ? [goodQuery] : forms) {
      last = await call('POST', '/issues/_search?perPage=50', { query: q });
      if (last.ok) { goodQuery = q; return { ok: true, query: q, issues: Array.isArray(last.body) ? last.body : [] }; }
      if (last.status !== 400 && last.status !== 422) return last;
    }
    goodQuery = '';
    return last;
  }

  // Все страницы: порядок комментариев не описан, а новый вопрос обычно на последней.
  async function comments(key) {
    const all = [];
    let after = '';
    for (let page = 0; page < 20; page++) {
      const r = await call('GET', `/issues/${encodeURIComponent(key)}/comments?perPage=100${after}`);
      if (!r.ok) return r;
      const list = Array.isArray(r.body) ? r.body : [];
      all.push(...list);
      const lastId = list.length ? list[list.length - 1].id : null;
      if (list.length < 100 || lastId == null) break;
      after = `&id=${encodeURIComponent(lastId)}`;
    }
    return { ok: true, comments: all };
  }

  const reply = (key, text, authorId) => call('POST', `/issues/${encodeURIComponent(key)}/comments`,
    { text, markupType: 'md', ...(authorId ? { summonees: [authorId] } : {}) });

  return { me, pending, comments, reply };
}

module.exports = { createTracker, issueUrl: (key) => 'https://tracker.yandex.ru/' + encodeURIComponent(key) };
