'use strict';
// svarmo-dir.js — папка `.svarmo/` внутри проекта: единственное место, куда Svarmo и агент по его
// просьбе кладут служебные файлы (дайджест, ответ о перезапуске, эстафета, заявка найма).
//
// Раньше они лежали в корне проекта именами `.swarm-digest-<id>.json` и копились там сотнями.
// Внутри проекта папка остаётся намеренно: путь за пределами рабочей папки Клод спрашивает
// отдельным разрешением.
//
// Возобновлённый разговор помнит из своей переписки СТАРЫЙ путь и может писать туда ещё долго,
// поэтому корень не бросаем: adopt() переносит такой файл на новое место перед чтением.
const fs = require('fs');
const path = require('path');

const DIR = '.svarmo';
const LEGACY = /^\.swarm-((?:digest|restart|hire)-[\w.-]+\.json|handoff-[\w.-]+\.md|restart\.json)$/;
const OURS = /^(?:(?:digest|restart|hire|inbox)-[\w.-]+\.json|handoff-[\w.-]+\.md)$/;

// Папка со своим .gitignore: она прячет от git сама себя, и .gitignore проекта трогать не надо.
function ensure(cwd) {
  const dir = path.join(cwd, DIR);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# служебные файлы Svarmo\n*\n');
    return true;
  } catch (_) { return false; }
}

// Где этот же файл лежал раньше: <cwd>/.svarmo/digest-x.json → <cwd>/.swarm-digest-x.json.
// Файл не из нашей папки (запасной путь в настройках приложения) прежнего места не имеет.
function legacyPath(file) {
  const dir = path.dirname(String(file || ''));
  if (path.basename(dir) !== DIR) return '';
  return path.join(path.dirname(dir), '.swarm-' + path.basename(file));
}

// Откуда читать файл: переходный период ищем и в папке, и в корне. Написанный по старому пути
// уносим на новое место; не вышло (нет прав) — читаем прямо из корня. Он всегда свежее нового: прошлый мы уже
// унесли. rename сохраняет mtime, а по нему считается срок годности ответа о перезапуске.
function adopt(file) {
  const old = legacyPath(file);
  if (!old || !fs.existsSync(old)) return file;
  if (!ensure(path.dirname(old))) return old;
  try { fs.renameSync(old, file); return file; } catch (_) { return old; }
}

function drop(file) {
  for (const f of [file, legacyPath(file)]) {
    if (f) { try { fs.unlinkSync(f); } catch (_) { /* нет — и хорошо */ } }
  }
}

// Уборка на открытии вкладки: всё наше из корня — в папку, а в папке стираем то, что старше
// срока. Имена сверяем строго: чужой файл не трогаем ни там, ни там.
function tidy(cwd, keepMs, now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(cwd); } catch (_) { return; }
  for (const n of names) {
    const m = LEGACY.exec(n);
    if (!m) continue;
    const to = path.join(cwd, DIR, m[1]);
    const from = path.join(cwd, n);
    if (!ensure(cwd)) continue;
    try {
      // Есть в обоих местах — остаётся тот, что записан позже.
      if (fs.existsSync(to) && fs.statSync(to).mtimeMs > fs.statSync(from).mtimeMs) fs.unlinkSync(from);
      else fs.renameSync(from, to);
    } catch (_) { /* останется в корне — не беда */ }
  }
  let kept = [];
  try { kept = fs.readdirSync(path.join(cwd, DIR)); } catch (_) { return; }
  for (const n of kept) {
    if (!OURS.test(n)) continue;
    const p = path.join(cwd, DIR, n);
    try { if (now - fs.statSync(p).mtimeMs > keepMs) fs.unlinkSync(p); } catch (_) { /* исчез сам */ }
  }
}

module.exports = { DIR, ensure, legacyPath, adopt, drop, tidy };
