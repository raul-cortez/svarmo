'use strict';
// inbox-service.js — «Входящие» в работе: опрос трекера, разбор, очередь вкладок, отправка.
// Решения — в inbox.js; здесь порядок действий и память на диске. Руки (сеть, вкладки, запуск
// разбора) приходят снаружи, поэтому весь путь вопроса проверяется тестом без приложения.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const I = require('./inbox');
const { createTracker, issueUrl } = require('./tracker');
const svarmoDir = require('./svarmo-dir');

const SCAN_MS = 30_000;
const TAB_GONE_MS = 60_000;      // вкладка открывается не сразу, а после запуска Svarmo — тем более
const TAB_IDLE_MS = 3 * 60_000;  // агент встал и ответа не написал
const TAB_ASKS_MS = 15_000;       // вопрос на экране мог мелькнуть и закрыться сам
// Выпуск 0.87.0, где «Входящие» появились: раньше этого подключиться было нельзя. Для тех, кто
// подключился до того, как момент подключения стали запоминать.
const BORN = Date.parse('2026-12-28T11:12:45Z');
const NUDGES = 2;                // сколько раз просить остановившегося агента довести дело
const SEND_TRIES = 20;           // Трекер молчит — ответ без человека повторяем, с паузой до 15 минут
const OPEN_CHECK = 10;           // сколько ждущих вопросов за опрос проверить «не ответил ли уже сам»

// Проекты в папке: только сами репозитории. `.git` файлом — это копия (worktree), не проект.
function scanRoot(root) {
  if (!root) return [];
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return []; }
  const isRepo = (d) => { try { return fs.statSync(path.join(d, '.git')).isDirectory(); } catch (_) { return false; } };
  const out = names.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => path.join(root, e.name)).filter(isRepo).sort();
  return isRepo(root) ? [root, ...out] : out;
}

function originOf(dir) {
  try {
    const m = /\[remote "origin"\][^[]*?\n\s*url\s*=\s*(\S+)/.exec(fs.readFileSync(path.join(dir, '.git', 'config'), 'utf8'));
    return m ? m[1] : '';
  } catch (_) { return ''; }
}

function createInbox(deps) {
  const now = deps.now || Date.now;
  const log = deps.log || (() => {});
  const bootAt = now();
  const makeTracker = deps.tracker || ((o) => createTracker(o));
  let S = load();
  let tracker = null;
  let checking = false;
  let connecting = false;
  let triaging = false;
  let error = '';
  let scan = { at: 0, root: null, list: [] };

  function load() {
    let d = null;
    try { d = JSON.parse(fs.readFileSync(deps.file, 'utf8')); } catch (_) { /* ещё не настроено */ }
    d = d && typeof d === 'object' ? d : {};
    const items = (Array.isArray(d.items) ? d.items : []).filter((i) => i && i.key && i.state);
    for (const i of items) {
      // Svarmo закрыли посреди отправки: ушло или нет — неизвестно, второй раз сами не шлём.
      // Ответ без человека повторить можно: перед отправкой смотрим, не лежит ли он уже в задаче.
      if (i.state === 'sending' && i.sendAuto) i.retryAt = 1;
      else if (i.state === 'sending') { i.state = 'ready'; i.error = 'Svarmo закрылся во время отправки. Проверьте в задаче, ушёл ли ответ.'; }
    }
    // Раньше из нескольких подходящих проектов выбирал человек. Такие вопросы разбираем заново.
    for (const i of items) if (i.state === 'ask' && (i.candidates || []).length) Object.assign(i, { state: 'triaging', want: 'triage', candidates: [] });
    const since = Number(d.since) || (d.token ? BORN : 0);
    // Прежняя версия приносила и всё накопленное до подключения; нетронутое убираем.
    const kept = d.since ? items : items.filter((i) => i.state !== 'new' || !(i.at < since));
    return {
      ackAt: Number(d.ackAt) || 0, seenAt: Number(d.seenAt) || 0,
      since, skipped: d.skipped && typeof d.skipped === 'object' ? d.skipped : {},
      token: String(d.token || ''), org: String(d.org || ''), me: d.me || null, query: String(d.query || ''),
      show: d.show !== false, line: String(d.line || ''), lastAt: d.lastAt || 0,
      settings: I.normalizeSettings(d.settings), marks: d.marks && typeof d.marks === 'object' ? d.marks : {}, items: kept,
    };
  }
  function save() {
    S.items = I.prune(S.items, now());
    try {
      // Через временный файл: в этом же файле токен и память о том, на что уже отвечено.
      const tmp = deps.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(S), { mode: 0o600 });
      fs.renameSync(tmp, deps.file);
    } catch (e) { log(`входящие: не сохранились (${e.message})`); }
  }
  function changed() { save(); deps.push(state()); }

  function projects() {
    const root = S.settings.root;
    if (scan.root !== root || now() - scan.at > SCAN_MS) scan = { at: now(), root, list: scanRoot(root) };
    return I.projectList({ found: scan.list, open: deps.openCwds(), extra: S.settings.extra, picks: S.settings.picks, origin: originOf });
  }
  const cards = () => (deps.subs ? deps.subs() : []);
  // Команда запуска и для разбора, и для вкладок.
  const line = () => { const c = I.pickSub(cards(), S.settings.sub); return c ? c.line : S.line; };
  const liveTab = (i) => { const t = i.tabKey ? deps.tab(i.tabKey) : null; return t && !t.dead ? t : null; };
  // Чем агент занят прямо сейчас — дайджест его вкладки.
  const nowIn = (i) => { const t = i.state === 'working' && liveTab(i); return (t && t.digest) || ''; };
  let shownNow = '';
  const find = (key) => S.items.find((i) => i.key === key);
  const answerFile = (i) => path.join(i.project, svarmoDir.DIR, I.answerName(`${i.key}-${i.round || 0}`));

  function state() {
    return {
      connected: !!S.token, me: S.me ? S.me.name : '', show: S.show, checking, connecting, error, lastAt: S.lastAt,
      settings: S.settings, subs: cards().map((c) => ({ line: c.line, name: c.name || c.line })), subLine: line(), projects: projects(), waiting: I.counts(S.items).waiting,
      report: I.report(S.items, S.ackAt), fresh: I.report(S.items, S.seenAt).sent > 0,
      items: S.items.map((i) => ({
        key: i.key, title: i.title, url: issueUrl(i.key), author: i.author, text: i.text, at: i.at, state: i.state,
        summary: i.summary || '', needsFix: !!i.needsFix, project: i.project || '', candidates: i.candidates || [],
        reply: i.reply || '', note: i.note || '', fixed: !!i.fixed, auto: !!i.auto, goal: i.goal || '', autoSend: !!i.autoSend, error: i.error || '',
        commentId: i.commentId, round: i.round || 0, doneAt: i.doneAt || 0, startedAt: i.startedAt || 0,
        tab: !!liveTab(i), now: nowIn(i),
      })),
    };
  }

  function api() {
    if (!tracker) tracker = makeTracker({ token: S.token, org: S.org, query: S.query });
    return tracker;
  }

  async function connect({ token, org }) {
    token = String(token || '').trim(); org = String(org || '').trim();
    if (!token || !org) return { ok: false, error: 'Нужны и токен, и ID организации' };
    if (connecting) return { ok: false, error: 'Уже подключаюсь' };
    connecting = true;
    try {
      const t = makeTracker({ token, org });
      const r = await t.me();
      if (!r.ok) return { ok: false, error: r.error };
      const u = r.body || {};
      const ids = I.myIds(u);
      if (!ids.length) return { ok: false, error: 'Трекер не сказал, кто вы' };
      const p = await t.pending(u.login);
      if (!p.ok) return { ok: false, error: `Вход есть, а поиск вопросов не сработал: ${p.error}` };
      Object.assign(S, { token, org, me: { ids, login: String(u.login || ''), name: String(u.display || u.login || '') }, query: p.query || '', since: now(), skipped: {}, lastAt: 0, marks: {}, items: [] });
      tracker = t; error = '';
    } finally { connecting = false; }
    changed();
    check();
    return { ok: true };
  }
  function disconnect() {
    Object.assign(S, { token: '', org: '', me: null, query: '', since: 0, skipped: {}, lastAt: 0, marks: {}, items: [] });
    tracker = null; error = '';
    changed();
  }

  // --- опрос ---
  async function check() {
    if (checking || !S.token) return;
    checking = true;
    const t = api();
    // Отключили или сменили аккаунт, пока шёл запрос, — ответ уже не наш.
    const stale = () => t !== tracker;
    deps.push(state());
    try {
      const r = await t.pending(S.me.login);
      if (stale()) return;
      if (!r.ok) { error = r.error; return; }
      S.query = r.query || S.query;
      const keys = new Set();
      let failed = '';
      for (const issue of r.issues) {
        if (!issue || !issue.key) continue;
        keys.add(issue.key);
        const mark = [issue.updatedAt, issue.lastCommentUpdatedAt].filter(Boolean).join('|');
        if (mark && S.marks[issue.key] === mark) continue;
        // С подключения в задаче ничего не менялось — нового призыва там нет, комментарии не качаем.
        const touched = [issue.updatedAt, issue.lastCommentUpdatedAt].map((v) => Date.parse(v || '')).filter(Boolean);
        if (touched.length && Math.max(...touched) < S.since) continue;
        const c = await t.comments(issue.key);
        if (stale()) return;
        if (!c.ok) { failed = c.error; continue; }
        S.marks[issue.key] = mark;
        const q = I.openQuestion(c.comments, S.me.ids);
        if (q && q.at >= S.since && S.skipped[issue.key] !== q.commentId) take(issue, q);
      }
      // Ответили руками в самом Трекере — вопрос больше не ждёт.
      for (const i of S.items.filter((x) => I.WAITING.includes(x.state) && !keys.has(x.key)).slice(0, OPEN_CHECK)) {
        const c = await t.comments(i.key);
        if (stale()) return;
        if (c.ok && !I.openQuestion(c.comments, S.me.ids)) finish(i, 'Вы ответили в Трекере');
      }
      for (const k of Object.keys(S.marks)) if (!keys.has(k)) delete S.marks[k];
      error = failed;
    } finally {
      checking = false;
      if (!stale()) { S.lastAt = now(); changed(); }
    }
  }

  // Новый призыв в карточку: всё от прошлого вопроса забываем.
  function ask(i, q) {
    Object.assign(i, q, {
      summary: '', reply: '', note: '', error: '', fixed: false, candidates: [], doneAt: 0, autoSend: false, auto: false, goal: '',
      nudges: 0, tries: 0, retryAt: 0, sendAuto: false,
      state: S.settings.level === 'notify' ? 'new' : 'triaging',
    });
  }

  function take(issue, q) {
    let i = find(issue.key);
    if (i && i.commentId === q.commentId) return;
    if (!i) { i = { key: issue.key }; S.items.push(i); }
    Object.assign(i, { title: String(issue.summary || ''), description: String(issue.description || ''), repos: I.repositoriesOf(issue) });
    ask(i, q);
    log(`входящие: ${i.key} — новый вопрос`);
  }

  // --- разбор ---
  async function triageNext() {
    if (triaging) return;
    const i = S.items.find((x) => x.state === 'triaging');
    if (!i) return;
    triaging = true;
    const mark = i.commentId;
    try {
      const list = projects();
      const res = I.parseTriage(await deps.runTriage(I.triagePrompt(i, list)));
      if (i.commentId !== mark || i.state !== 'triaging') return;   // пришёл новый вопрос или человек решил сам
      if (!res) throw new Error('ответ не разобрать');
      Object.assign(i, { summary: res.summary, needsFix: res.needsFix, error: '' }, I.route(i, res, list, i.want || S.settings.level));
    } catch (e) {
      if (i.commentId === mark && i.state === 'triaging') { i.state = 'new'; i.error = 'Не удалось разобрать вопрос'; }
      log(`входящие: ${i.key} не разобран (${e.message})`);
    } finally { i.want = ''; triaging = false; changed(); }
  }

  // --- вкладки ---
  // Под пределом стоят все живые вкладки «Входящих», и ждущие человека тоже: иначе за ночь их
  // набралось бы сколько угодно. Место освобождают те, чей вопрос закрыт.
  function slot() {
    const mine = S.items.filter(liveTab);
    if (mine.length < S.settings.maxTabs) return true;
    const spare = mine.find((i) => { const t = liveTab(i); return I.DONE.includes(i.state) && t.status === 'ready' && t.auto && !t.draft && !t.bg; });
    if (!spare) return false;
    deps.closeTab(liveTab(spare).id);
    spare.tabKey = '';
    return true;
  }

  function start(i) {
    if (!fs.existsSync(i.project)) { i.state = 'ask'; i.error = 'Папки проекта больше нет'; i.candidates = []; return changed(); }
    const t = liveTab(i);
    if (t && t.cwd !== i.project) i.tabKey = '';
    const same = t && t.cwd === i.project;
    if (!same && !slot()) return undefined;
    i.round = (i.round || 0) + 1;
    svarmoDir.ensure(i.project);
    svarmoDir.drop(answerFile(i));
    const text = same && i.followUp ? I.fixPrompt(i, answerFile(i)) : I.tabPrompt(i, answerFile(i), projects().filter((p) => p.on && p.path !== i.project).map((p) => p.path));
    if (same) { if (!deps.typeTo(t.id, text)) return undefined; }
    else {
      i.tabKey = crypto.randomUUID();
      deps.openTab({ cwd: i.project, name: i.key, tabKey: i.tabKey, prompt: text, line: line() });
    }
    Object.assign(i, { state: 'working', startedAt: now(), idleSince: 0, nudges: 0, tries: 0, followUp: false, reply: '', error: '' });
    log(`входящие: ${i.key} — в работе (${path.basename(i.project)})`);
    return changed();
  }

  // Работает без человека — остановку сперва лечим сами и только потом зовём.
  function nudge(i, why) {
    const t = i.autoSend && (i.nudges || 0) < NUDGES ? liveTab(i) : null;
    if (!t || !deps.typeTo(t.id, I.nudgePrompt(i, answerFile(i), why))) return false;
    Object.assign(i, { state: 'working', nudges: (i.nudges || 0) + 1, idleSince: 0, error: '' });
    log(`входящие: ${i.key} — прошу довести (${why})`);
    return true;
  }

  async function watch(i) {
    let raw = '';
    try { raw = fs.readFileSync(answerFile(i), 'utf8'); } catch (_) { /* ещё не написан */ }
    const a = raw && I.parseAnswer(raw);
    if (a) {
      svarmoDir.drop(answerFile(i));
      Object.assign(i, a, { state: 'ready', error: '' });
      if (I.canAutoSend(i, a)) return send(i, a.reply, true);
      if (i.autoSend) {
        if (nudge(i, 'secret')) return changed();
        i.error = 'В ответе есть похожее на пароль или токен, посмотрите сами';
      }
      return changed();
    }
    const t = liveTab(i);
    // Человек помог во вкладке, агент снова пишет — вопрос вернулся в работу.
    if (i.state === 'stalled' && t && t.status === 'running') { Object.assign(i, { state: 'working', idleSince: 0, error: '' }); return changed(); }
    if (i.state !== 'working') return undefined;
    if (!t) {
      if (now() - Math.max(i.startedAt || 0, bootAt) > TAB_GONE_MS) { i.state = 'stalled'; i.error = 'Вкладку закрыли до того, как ответ был готов'; changed(); }
      return undefined;
    }
    // Ждёт человека: разрешение, вопрос или «доверять ли папке», если проект в Claude ещё не открывали.
    const asks = t.status === 'waiting';
    if (!asks && (t.status !== 'ready' || t.bg)) { i.idleSince = 0; return undefined; }
    if (!i.idleSince || i.idleAsks !== asks) { i.idleSince = now(); i.idleAsks = asks; }
    else if (now() - i.idleSince > (asks ? TAB_ASKS_MS : TAB_IDLE_MS)) {
      if (!asks && nudge(i, 'idle')) { changed(); return undefined; }
      i.state = 'stalled';
      i.error = asks ? 'Агент ждёт вас во вкладке' : 'Агент остановился и не написал ответ';
      changed();
    }
    return undefined;
  }

  // --- отправка ---
  function finish(i, note) {
    Object.assign(i, { state: 'sent', doneAt: now(), error: '' });
    if (note) i.note = note;
  }
  async function send(i, text, auto) {
    const body = String(text || '').trim();
    if (!body || (i.state === 'sending' && !i.retryAt)) return;
    const t = api();
    Object.assign(i, { state: 'sending', reply: body, error: '', retryAt: 0, sendAuto: !!auto });
    changed();
    // Не вышло. Без человека повторяем сами, кроме отказов, которые время не вылечит.
    const failed = (r) => {
      i.tries = (i.tries || 0) + 1;
      if (auto && ![400, 401, 403, 404, 422].includes(r.status) && i.tries < SEND_TRIES) {
        Object.assign(i, { retryAt: now() + Math.min(i.tries, 15) * 60_000, error: `${r.error}. Повторю сам.` });
      } else {
        Object.assign(i, { state: 'ready', error: r.status ? r.error : `${r.error}. Прежде чем повторить, проверьте в задаче, не ушёл ли ответ.` });
      }
      return changed();
    };
    const sent = () => { i.auto = !!auto; finish(i); log(`входящие: ${i.key} — ответ отправлен${auto ? ' без человека' : ''}`); return changed(); };
    if (auto) {
      // Без человека — ещё раз смотрим в задачу: он мог успеть ответить сам, а коллега — дописать.
      const c = await t.comments(i.key);
      if (!c.ok) return failed(c);
      const q = I.openQuestion(c.comments, S.me ? S.me.ids : []);
      // Повтор, а вопрос уже закрыт: прошлая попытка дошла, потерялся только ответ Трекера.
      if (!q && i.tries) return sent();
      if (!q) { finish(i, 'Вы ответили в Трекере'); return changed(); }
      if (q.commentId !== i.commentId) { ask(i, q); log(`входящие: ${i.key} — пока работали, спросили ещё`); return changed(); }
    }
    const r = await t.reply(i.key, body, i.authorId);
    return r.ok ? sent() : failed(r);
  }

  // --- кнопки ---
  async function act({ key, act: what, arg }) {
    if (what === 'seen') { S.seenAt = now(); changed(); return; }
    if (what === 'ack') { S.ackAt = S.seenAt = now(); changed(); return; }
    const i = find(key);
    if (!i) return;
    const waiting = I.WAITING.includes(i.state);
    const go = (o) => { Object.assign(i, { state: 'queued', error: '' }, o); changed(); tick(); };
    if (what === 'open') { const t = liveTab(i); if (t) deps.showTab(t.id); return; }
    // Пропустить можно и то, чем уже занялся агент; только уходящий ответ не остановить. Помним
    // отдельно от списка: из него закрытое со временем уходит, а призыв в Трекере остаётся.
    if (what === 'dismiss' && (waiting || (I.BUSY.includes(i.state) && (i.state !== 'sending' || i.retryAt)))) {
      S.skipped[i.key] = i.commentId;
      Object.assign(i, { state: 'dismissed', doneAt: now(), error: '' });
      changed();
      return;
    }
    if (what === 'restore' && i.state === 'dismissed') {
      delete S.skipped[i.key];
      Object.assign(i, { state: i.reply ? 'ready' : 'new', doneAt: 0 });
      changed();
      return;
    }
    if (!waiting) return;
    if (what === 'send') await send(i, arg, false);
    else if (what === 'triage') {
      // «Разобрать» руками всегда останавливается на разборе, даже если ступень выше.
      Object.assign(i, { state: 'triaging', want: 'triage', error: '' }); changed(); tick();
    } else if (what === 'other') { Object.assign(i, { state: 'ask', candidates: [], error: '' }); changed(); }
    else if (what === 'project') {
      if (!projects().some((p) => p.path === arg)) return;
      const level = S.settings.level;
      go({ project: arg, ...I.goalFor(I.LEVELS.indexOf(level) < 2 ? 'prepare' : level) });
    } else if (what === 'prepare' && i.project) go({ goal: 'prepare', autoSend: false });
    else if (what === 'fix' && i.project) go({ goal: 'fix', autoSend: true, followUp: i.state === 'ready' });
    else if (what === 'retry' && i.project) go({});
  }

  function set(patch) {
    const p = patch && typeof patch === 'object' ? patch : {};
    if ('show' in p) S.show = !!p.show;
    if ('line' in p) S.line = String(p.line || '');
    if (p.settings) S.settings = I.normalizeSettings({ ...S.settings, ...p.settings });
    changed();
  }

  // Спрятанные «Входящие» ничего и не делают: работать без вида, где это заметно, они не должны.
  function tick() {
    if (!S.token || !S.show) return;
    if (I.dueNow(S.settings, S.lastAt, now())) check();
    for (const i of S.items) if (i.state === 'working' || i.state === 'stalled') watch(i);
    for (const i of S.items) if (i.state === 'sending' && i.retryAt && now() >= i.retryAt) send(i, i.reply, true);
    const doing = S.items.map(nowIn).join('\n');
    if (doing !== shownNow) { shownNow = doing; deps.push(state()); }
    // Регион закрыт или прокси молчит — вопросы ждут в очереди, а не падают с ошибкой.
    if (deps.netOk && !deps.netOk()) return;
    triageNext();
    for (const i of S.items) if (i.state === 'queued') start(i);
  }

  return { state, connect, disconnect, check, act, set, tick, line };
}

module.exports = { createInbox, scanRoot, originOf };
