'use strict';
// inboxview.js — экран «Входящих»: список вопросов и настройки. Состояние приходит из main целиком
// (inbox-service.js), здесь только разметка и клики. Весь чужой текст идёт через esc().
(function (root) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const base = (p) => String(p || '').split(/[/\\]/).filter(Boolean).pop() || '';
  const ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="1.8" y="3.3" width="12.4" height="9.4" rx="1.8"/><path d="M2.3 4.4 8 8.9l5.7-4.5"/></svg>';
  const WAITING = ['new', 'triaged', 'ask', 'personal', 'ready', 'stalled'];
  const BUSY = ['triaging', 'queued', 'working', 'sending'];
  // Разделы экрана — путь вопроса: пришёл, им занялись, закрыт или пропущен. Разбор идёт прямо на
  // карточке в «Новых»: это секунды, и прыгать ей из-за них некуда.
  const TABS = [
    ['new', 'Новые', ['new', 'triaging', 'triaged', 'ask', 'personal'], 'Новых вопросов нет'],
    ['work', 'В работе', ['sending', 'working', 'queued'], 'Сейчас ничего не делается'],
    ['you', 'Ждут вас', ['ready', 'stalled'], 'Вас ничего не ждёт'],
    ['done', 'Сделано', ['sent'], 'За две недели ничего не закрыто'],
    ['skip', 'Пропущенные', ['dismissed'], 'Вы ничего не пропускали'],
  ];
  const tabOf = (state) => (TABS.find((t) => t[2].includes(state)) || TABS[0])[0];

  // Начало комментария вместо сути, пока её никто не написал: без разметки, цитат и обращений.
  function gist(text) {
    return String(text || '').replace(/^\s*>.*$/gm, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/(^|\s)@[\w.-]+,?/g, '$1').replace(/[*_`#]{2,}|`/g, '')
      .replace(/\s+/g, ' ').trim() || String(text || '').replace(/\s+/g, ' ').trim();
  }

  const LEVELS = [
    ['notify', 'Только сообщить', '«Вас зовут в DE-3102». Дальше вы сами.'],
    ['triage', 'Разобрать', 'Коротко: чего хотят, какой это проект, нужно ли чинить. Проект не открывается.'],
    ['prepare', 'Подготовить ответ', 'Откроет вкладку в нужном проекте, найдёт причину и напишет ответ. Отправите вы.'],
    ['fix', 'Починить', 'То же и сама правка. Ответ отправите вы.'],
    ['auto', 'Починить и ответить', 'Агент сам чинит, проверяет и отвечает комментарием. В «Сделано» останется, что исправлено и что отправлено.'],
  ];
  const DAYS = [[1, 'Пн'], [2, 'Вт'], [3, 'Ср'], [4, 'Чт'], [5, 'Пт'], [6, 'Сб'], [0, 'Вс']];

  function ago(ms, now) {
    const m = Math.max(0, Math.floor((now - ms) / 60000));
    if (!ms) return '';
    if (m < 1) return 'только что';
    if (m < 60) return `${m} мин`;
    if (m < 1440) return `${Math.floor(m / 60)} ч`;
    return `${Math.floor(m / 1440)} дн`;
  }

  function dayName(ms, now) {
    const start = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };
    const n = Math.round((start(now) - start(ms)) / 86400_000);
    return n <= 0 ? 'сегодня' : n === 1 ? 'вчера' : new Date(ms).toLocaleDateString('ru', { day: 'numeric', month: 'long' });
  }

  // Кнопки карточки: [действие, подпись, аргумент]. Первая — главная.
  function buttonsFor(i, projects, writing) {
    if (writing) return [['send', 'Отправить'], ['cancel', 'Отмена']];
    const no = ['dismiss', 'Пропустить'];
    const mine = ['write', 'Ответить самому'];
    const open = i.tab ? [['open', 'Открыть вкладку']] : [];
    const name = (p) => (projects.find((x) => x.path === p) || {}).name || base(p);
    switch (i.state) {
      case 'new': return [['triage', 'Разобрать'], mine, no];
      case 'triaged': return [['prepare', 'Подготовить ответ'], ['fix', 'Починить и ответить'], ['other', 'Другой проект'], mine, no];
      case 'ask': {
        const list = i.candidates.length ? i.candidates : projects.filter((p) => p.on).map((p) => p.path).slice(0, 20);
        return [...list.map((p) => ['project', name(p), p]), mine, no];
      }
      case 'personal': return [['write', 'Ответить'], no];
      case 'ready': return i.fixed ? [['send', 'Отправить ответ'], ...open, no]
        : [['send', 'Отправить ответ'], ['fix', 'Починить и ответить'], ...open, no];
      case 'stalled': return [...open, ['retry', 'Начать заново'], ['other', 'Другой проект'], mine, no];
      case 'dismissed': return [['restore', 'Вернуть']];
      case 'triaging': case 'queued': return [no];
      case 'working': return [...open, no];
      default: return [];
    }
  }

  // Что с вопросом сейчас, одной строкой. '' — ничего, ждёт первого шага.
  function statusLine(i, now) {
    const p = i.project ? ` <b>${esc(base(i.project))}</b>` : '';
    switch (i.state) {
      case 'triaging': return 'Claude читает вопрос, это займёт до минуты…';
      case 'triaged': return i.project ? `Проект${p}. Что делаем?` : 'Что делаем?';
      case 'personal': return 'Вопрос лично к вам, проект не нужен.';
      case 'ask': return i.project ? 'В каком проекте разбираться?' : 'Непонятно, чей это вопрос. Выберите проект.';
      case 'queued': return `Ждёт свободной вкладки в проекте${p}.`;
      case 'working': return `${i.goal === 'fix' ? 'Агент чинит' : 'Агент готовит ответ'} в проекте${p}${i.startedAt ? `, ${ago(i.startedAt, now)}` : ''}.${i.autoSend ? ' Проверит и ответит в задаче сам.' : ' Ответ покажет вам.'}${i.now ? ` Сейчас: ${esc(i.now)}` : ''}`;
      case 'sending': return 'Отправляю ответ…';
      case 'ready': return `${i.fixed ? 'Правка сделана, ответ' : 'Ответ'} готов: проверьте и отправьте.${p ? ` Проект${p}.` : ''}`;
      case 'sent': return `${i.fixed ? 'Исправлено, ответ отправлен' : i.reply ? 'Ответ отправлен' : 'Закрыто'}${i.auto ? ' без вас' : ''}.${p ? ` Проект${p}.` : ''}`;
      default: return '';
    }
  }

  function createInboxView({ el, swarm, onState, pickFolder }) {
    let st = null;
    let page = 'list';
    let tab = 'new';
    let moved = '';              // задача, с которой человек только что что-то сделал
    let find = '';
    let connectErr = '';
    const drafts = new Map();    // вопрос → что человек пишет: перерисовка не должна это терять
    const writing = new Set();
    const did = (i) => `${i.key}/${i.commentId}/${i.round}`;

    const btn = (act, label, o = {}) => `<button type="button" class="set-check-btn${o.main ? ' is-main' : ''}" data-act="${act}"${o.key ? ` data-key="${esc(o.key)}"` : ''}${o.arg ? ` data-arg="${esc(o.arg)}"` : ''}${o.off ? ' disabled' : ''}>${esc(label)}</button>`;

    function card(i, now) {
      const wr = writing.has(did(i));
      const waiting = WAITING.includes(i.state);
      const edit = waiting && (i.state === 'ready' || wr);
      const text = drafts.has(did(i)) ? drafts.get(did(i)) : i.reply;
      const fold = (id, title, body) => `<details class="inb-more" data-f="${id}:${esc(did(i))}"><summary>${title}</summary><div>${esc(body)}</div></details>`;
      const lines = [`<div class="inb-need">${esc(i.summary || gist(i.text))}</div>`];
      const status = statusLine(i, now);
      if (status) lines.push(`<div class="inb-st${BUSY.includes(i.state) ? ' is-busy' : ''}"><span>${status}</span></div>`);
      if (i.note) lines.push(`<div class="inb-st"><span>${esc(i.note)}</span></div>`);
      if (i.error) lines.push(`<div class="inb-e">${esc(i.error)}</div>`);
      if (edit) lines.push(`<textarea class="set-input inb-a" data-draft="${esc(did(i))}" data-f="d:${esc(did(i))}" rows="3" placeholder="Ваш ответ">${esc(text)}</textarea>`);
      const bs = buttonsFor(i, st.projects, wr);
      if (bs.length) lines.push(`<div class="inb-b">${bs.map(([a, l, arg], n) => btn(a, l, { key: i.key, arg, main: n === 0 && waiting && i.state !== 'ask' })).join('')}</div>`);
      if (i.state === 'sent' && i.reply) lines.push(fold('s', 'Что отправлено', i.reply));
      lines.push(fold('c', 'Комментарий целиком', i.text));
      return `<article class="inb-c" data-item="${esc(i.key)}"><div class="inb-t"><a href="#" data-act="link" data-arg="${esc(i.url)}">${esc(i.key)}</a><span>${esc(i.title)}</span><i>${esc(i.author)} · ${ago(i.doneAt || i.at, now)}</i></div>${lines.join('')}</article>`;
    }

    // Сделанное без человека не должно пройти мимо него: сводка висит, пока он её не закроет.
    function report() {
      const r = st.report;
      if (!r || !r.sent) return '';
      return `<div class="inb-rep"><span>Без вас: отвечено ${r.sent}${r.fixed ? `, починено ${r.fixed}` : ''}.</span>${tab === 'done' ? '' : btn('tab', 'Показать', { arg: 'done' })}${btn('ack', 'Понятно')}</div>`;
    }

    const inTab = (id) => st.items.filter((i) => tabOf(i.state) === id);

    function tabsBar() {
      return `<nav class="inb-tabs">${TABS.map(([id, name]) => {
        const l = inTab(id);
        // Раздел-исключение: виден, только когда без человека правда не обойтись.
        if (id === 'you' && !l.length && tab !== id) return '';
        const call = id === 'you';
        return `<button type="button" data-act="tab" data-arg="${id}" data-f="tab-${id}"${tab === id ? ' class="on" aria-current="page"' : ''}>${name}${l.length ? `<b${call ? ' class="call"' : ''}>${l.length}</b>` : ''}</button>`;
      }).join('')}</nav>`;
    }

    // Карточка ушла в другой раздел по кнопке человека — говорим, куда.
    function movedBar() {
      const i = moved && st.items.find((x) => x.key === moved);
      if (!i || tabOf(i.state) === tab) return '';
      const [id, name] = TABS.find((t) => t[0] === tabOf(i.state));
      return `<div class="inb-moved"><span>${esc(i.key)} теперь в разделе «${name}»</span>${i.state === 'dismissed' ? btn('restore', 'Вернуть', { key: i.key }) : ''}${btn('tab', 'Показать', { arg: id })}</div>`;
    }

    function listPage() {
      const now = Date.now();
      const [, , order, none] = TABS.find((t) => t[0] === tab);
      const closed = tab === 'done' || tab === 'skip';
      const items = inTab(tab).sort((a, b) => (closed ? b.doneAt - a.doneAt
        : (tab === 'work' || tab === 'you' ? order.indexOf(a.state) - order.indexOf(b.state) : 0) || b.at - a.at));
      let day = '';
      const list = items.map((i) => {
        const d = closed ? dayName(i.doneAt, now) : '';
        const head = d !== day ? `<div class="inb-sec">${d[0].toUpperCase()}${d.slice(1)}</div>` : '';
        day = d;
        return head + card(i, now);
      }).join('');
      return report() + (list || `<div class="inb-empty">${none}</div>`);
    }

    function connectForm(note) {
      return `<section class="set-group"><div class="set-group-h">Яндекс Трекер</div>
        ${note ? '<span class="set-note">Сюда приходят вопросы, в которых вас позвали в комментариях к задачам. Подключите Трекер, чтобы начать: придут призывы с этого момента, старые не появятся.</span>' : ''}
        <div class="tg-row"><input class="set-input set-code" type="password" data-f="token" data-inp="token" placeholder="OAuth-токен" autocomplete="off" spellcheck="false" />
          <input class="set-input set-code inb-org" data-f="org" data-inp="org" placeholder="ID организации" autocomplete="off" spellcheck="false" />
          ${btn('connect', st.connecting ? 'Подключаю…' : 'Подключить', { main: true, off: st.connecting })}</div>
        ${connectErr ? `<div class="inb-e">${esc(connectErr)}</div>` : ''}
        <span class="set-note">Как получить: <a href="#" data-act="link" data-arg="https://yandex.ru/support/tracker/ru/api/access-oauth">токен</a> с правами на чтение и запись, <a href="#" data-act="link" data-arg="https://tracker.yandex.ru/admin/orgs">ID организации</a>. Токен лежит обычным файлом, который читает только ваша учётная запись на этом компьютере.</span></section>`;
    }

    const select = (name, val, opts) => `<select class="set-input set-select" data-set="${name}" data-f="${name}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === (name === 'sub' ? esc(val) : String(val)) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const row = (label, control) => `<div class="set-field is-row"><div class="set-head"><span class="set-label">${label}</span></div>${control}</div>`;

    function settingsPage() {
      const s = st.settings;
      const manual = s.watch === 'manual';
      const f = find.trim().toLowerCase();
      const shown = st.projects.filter((p) => !f || p.name.toLowerCase().includes(f) || p.path.toLowerCase().includes(f));
      return `<div class="inb-set set-panel">
        ${st.connected ? '' : connectForm(true)}
        <section class="set-group"><div class="set-group-h">Что делать с новым вопросом</div><div class="inb-lad">
          ${LEVELS.map(([v, t, d]) => `<label class="${s.level === v ? 'on' : ''}"><input type="radio" name="inb-level" value="${v}" data-set="level" data-f="level-${v}"${s.level === v ? ' checked' : ''} /><span>${t}<small>${d}</small></span></label>`).join('')}
        </div></section>
        <section class="set-group"><div class="set-group-h">Когда проверять</div>
          ${row('Новые комментарии', select('watch', s.watch, [['auto', 'Svarmo следит сам'], ['manual', 'Только вручную']]))}
          ${manual ? '' : row('Как часто', select('every', s.every, [[1, 'Каждую минуту'], [5, 'Каждые 5 минут'], [15, 'Каждые 15 минут'], [30, 'Каждые полчаса'], [60, 'Раз в час']]))
            + row('Часы', `<div class="inb-hrs">с <input type="time" class="set-input" data-set="from" data-f="from" value="${s.from}" /> до <input type="time" class="set-input" data-set="to" data-f="to" value="${s.to}" /></div>`)
            + row('Дни', `<div class="inb-days">${DAYS.map(([d, l]) => `<button type="button" data-act="day" data-arg="${d}" data-f="day-${d}" aria-pressed="${s.days.includes(d)}" class="${s.days.includes(d) ? 'on' : ''}">${l}</button>`).join('')}</div>`)}
        </section>
        <section class="set-group"><div class="set-group-h">Проекты</div>
          <div class="inb-fold"><span>Папка с проектами</span><code>${esc(s.root || 'не выбрана')}</code>${btn('root', 'Выбрать папку')}</div>
          ${st.projects.length > 8 || find ? `<input class="set-input" data-f="find" data-inp="find" value="${esc(find)}" placeholder="Найти среди проектов: ${st.projects.length}" />` : ''}
          ${st.projects.length ? `<div class="inb-prl" data-scroll="prl">${shown.map((p) => `<label><input type="checkbox" data-pick="${esc(p.path)}" data-f="p:${esc(p.path)}"${p.on ? ' checked' : ''} /><b>${esc(p.name)}</b><span>${p.open ? 'открыт в Svarmo' : esc(p.path)}</span></label>`).join('') || '<div class="inb-none">Ничего не нашлось</div>'}</div>` : ''}
          <div class="inb-fold"><span class="set-note">Отмечено ${st.projects.filter((p) => p.on).length} из ${st.projects.length}. Вкладки открываются только в них.</span>${btn('extra', 'Добавить из другой папки')}</div>
          ${(st.subs || []).length > 1 ? row('Подписка', select('sub', st.subLine, st.subs.map((c) => [esc(c.line), esc(c.name)]))) : ''}
          ${row('Вкладок одновременно, не больше', select('maxTabs', s.maxTabs, [1, 2, 3, 4, 5, 6].map((n) => [n, n])))}
        </section>
        ${st.connected ? `<section class="set-group"><div class="set-group-h">Откуда</div><div class="inb-fold"><span>Яндекс Трекер</span><span class="inb-ok">подключён: ${esc(st.me)}</span>${btn('disconnect', 'Отключить')}</div></section>` : ''}
        <section class="set-group"><label class="set-check"><input type="checkbox" data-act="show" data-f="show"${st.show ? ' checked' : ''} /><span class="set-check-tx">Показывать входящие</span></label>
          <span class="set-note">Если убрать, проверка тоже остановится. Вернуть можно в Настройках → Вид.</span></section>
      </div>`;
    }

    // Перерисовка целиком, но без потерь: недописанное, курсор, раскрытое и прокрутка — на месте.
    function render() {
      if (!st || el.hidden) return;
      const act = el.contains(document.activeElement) ? document.activeElement : null;
      const keep = act && act.dataset.f ? { f: act.dataset.f, a: act.selectionStart, b: act.selectionEnd } : null;
      const typed = {};
      for (const x of el.querySelectorAll('[data-inp="token"],[data-inp="org"]')) typed[x.dataset.inp] = x.value;
      const opened = [...el.querySelectorAll('details[open]')].map((x) => x.dataset.f);
      const sizes = [...el.querySelectorAll('textarea[data-f]')].map((x) => [x.dataset.f, x.style.height]);
      const oldBody = el.querySelector('.inb-body');
      const top = oldBody && oldBody.dataset.page === `${page}/${tab}` ? oldBody.scrollTop : 0;
      const prl = el.querySelector('[data-scroll="prl"]');
      const prlTop = prl ? prl.scrollTop : 0;

      const setup = page === 'settings' || !st.connected;
      const when = st.checking ? 'проверяю…' : st.lastAt ? `проверено ${ago(st.lastAt, Date.now())}${Date.now() - st.lastAt >= 60000 ? ' назад' : ''}` : '';
      el.innerHTML = `<header class="inb-top"><h1>Входящие</h1><span>${st.connected ? `Яндекс Трекер${when ? ' · ' + when : ''}` : ''}</span><span class="sp"></span>
        ${!st.connected ? '' : setup ? btn('list', 'Назад к списку') : btn('check', 'Проверить сейчас', { off: st.checking }) + btn('settings', 'Настроить')}</header>
        ${st.error ? `<div class="inb-err">${esc(st.error)}</div>` : ''}
        ${setup ? '' : tabsBar()}
        <div class="inb-body" data-page="${page}/${tab}">${setup ? settingsPage() : listPage()}</div>${setup ? '' : movedBar()}`;

      for (const k of Object.keys(typed)) { const x = el.querySelector(`[data-inp="${k}"]`); if (x) x.value = typed[k]; }
      const byF = (f) => [...el.querySelectorAll('[data-f]')].find((x) => x.dataset.f === f);
      for (const f of opened) { const x = byF(f); if (x) x.open = true; }
      for (const [f, h] of sizes) { const x = byF(f); if (x && h) x.style.height = h; }
      el.querySelector('.inb-body').scrollTop = top;
      const prl2 = el.querySelector('[data-scroll="prl"]');
      if (prl2) prl2.scrollTop = prlTop;
      const back = keep && byF(keep.f);
      if (back) {
        back.focus({ preventScroll: true });
        if (keep.a != null) { try { back.setSelectionRange(keep.a, keep.b); } catch (_) { /* не текстовое поле */ } }
      }
    }

    function update(next) {
      if (!next) return;
      // Main шлёт состояние и тогда, когда ничего не поменялось, — лишний раз поля не трогаем.
      const same = st && JSON.stringify(st) === JSON.stringify(next);
      st = next;
      const alive = new Set(st.items.map(did));
      for (const k of [...drafts.keys()]) if (!alive.has(k)) drafts.delete(k);
      for (const k of [...writing]) if (!alive.has(k)) writing.delete(k);
      onState(st);
      if (!same) render();
    }

    const setS = (settings) => swarm.inboxSet({ settings });
    async function onAct(t) {
      const { act, key, arg } = t.dataset;
      const i = key && st.items.find((x) => x.key === key);
      if (act === 'link') swarm.openExternal(arg);
      else if (act === 'check') swarm.inboxCheck();
      else if (act === 'ack') swarm.inboxAct({ act });
      else if (act === 'tab') { tab = arg; moved = ''; render(); }
      else if (act === 'settings' || act === 'list') { page = act; find = ''; render(); }
      else if (act === 'disconnect') { page = 'list'; swarm.inboxDisconnect(); }
      else if (act === 'connect') {
        const val = (n) => el.querySelector(`[data-inp="${n}"]`).value;
        connectErr = '';
        const r = await swarm.inboxConnect({ token: val('token'), org: val('org') });
        connectErr = r && !r.ok ? r.error : '';
        if (!connectErr) page = 'list';
        render();
      } else if (act === 'day') {
        const d = Number(arg), days = st.settings.days;
        setS({ days: days.includes(d) ? days.filter((x) => x !== d) : [...days, d] });
      } else if (act === 'root') { const p = await pickFolder(st.settings.root); if (p) setS({ root: p }); }
      else if (act === 'extra') {
        const p = await pickFolder(st.settings.root);
        if (p) setS({ extra: [...st.settings.extra, p], picks: { ...st.settings.picks, [p]: true } });
      } else if (i && act === 'write') { writing.add(did(i)); render(); const x = el.querySelector(`[data-draft="${CSS.escape(did(i))}"]`); if (x) x.focus(); }
      else if (i && act === 'cancel') { writing.delete(did(i)); drafts.delete(did(i)); render(); }
      else if (i && act === 'send') {
        const text = drafts.has(did(i)) ? drafts.get(did(i)) : i.reply;
        if (text.trim()) { moved = key; swarm.inboxAct({ key, act, arg: text }); }
      } else if (i) { moved = act === 'open' ? '' : key; swarm.inboxAct({ key, act, arg }); }
    }
    el.addEventListener('click', (e) => {
      const t = e.target.closest('[data-act]');
      if (!t || !el.contains(t) || t.disabled || t.dataset.act === 'show') return;
      e.preventDefault();
      onAct(t);
    });
    el.addEventListener('input', (e) => {
      const d = e.target.dataset;
      if (d.draft) drafts.set(d.draft, e.target.value);
      else if (d.inp === 'find') { find = e.target.value; render(); }
    });
    el.addEventListener('change', (e) => {
      const d = e.target.dataset;
      if (d.act === 'show') swarm.inboxSet({ show: e.target.checked });
      else if (d.pick) setS({ picks: { ...st.settings.picks, [d.pick]: e.target.checked } });
      else if (d.set === 'sub') setS({ sub: st.subs.find((c) => c.line === e.target.value) || null });
      else if (d.set) setS({ [d.set]: d.set === 'every' || d.set === 'maxTabs' ? Number(e.target.value) : e.target.value });
    });
    // Enter в поле токена — то же, что «Подключить».
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !['token', 'org'].includes(e.target.dataset.inp)) return;
      const b = el.querySelector('[data-act="connect"]');
      if (b && !b.disabled) onAct(b);
    });
    // «9 мин назад» стареет само, пока экран открыт.
    setInterval(render, 60_000);

    return { update, render, state: () => st };
  }

  const api = { createInboxView, buttonsFor, ago, dayName, tabOf, gist, statusLine, ICON };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.SWARM_INBOXVIEW = api;
})(typeof self !== 'undefined' ? self : this);
