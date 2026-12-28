// Папка .svarmo/: переезд служебных файлов из корня проекта и уборка старых.
// Run: node test/svarmo-dir.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const S = require('../svarmo-dir');
const digest = require('../digest');
const hire = require('../hire');
const restart = require('../restart');

let passed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
const KEEP = 1000 * 60 * 60;
function inDir(fn) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'svarmo-dir-'));
  try { fn(cwd, (n, t = 'x') => fs.writeFileSync(path.join(cwd, n), t)); } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
}

test('все имена файлов — внутри папки, а прежнее место у каждого своё в корне', () => {
  for (const [name, old] of [
    [digest.fileName('a'), '.swarm-digest-a.json'],
    [hire.fileName('a'), '.swarm-hire-a.json'],
    [restart.answerName('a'), '.swarm-restart-a.json'],
  ]) {
    assert.ok(name.startsWith(S.DIR + '/'), name);
    assert.strictEqual(S.legacyPath(path.join('/p', name)), path.join('/p', old));
  }
  assert.strictEqual(S.legacyPath('/settings/restart/restart-a.json'), '');
});

test('git не видит папку, .gitignore проекта не нужен', () => inDir((cwd) => {
  execFileSync('git', ['init', '-q'], { cwd });
  S.ensure(cwd);
  fs.writeFileSync(path.join(cwd, digest.fileName('a')), '{}');
  assert.strictEqual(execFileSync('git', ['status', '--porcelain', '-uall'], { cwd, encoding: 'utf8' }), '');
}));

test('файл по старому пути подхватывается и заменяет прежний, время записи цело', () => inDir((cwd, put) => {
  const file = path.join(cwd, digest.fileName('a'));
  S.ensure(cwd);
  fs.writeFileSync(file, 'old');
  put('.swarm-digest-a.json', 'new');
  fs.utimesSync(path.join(cwd, '.swarm-digest-a.json'), 1000, 1000);
  assert.strictEqual(S.adopt(file), file);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'new');
  assert.strictEqual(fs.statSync(file).mtimeMs, 1000000);
  assert.strictEqual(S.adopt(file), file);
}));

test('перенести не вышло — читаем прямо из корня', () => inDir((cwd, put) => {
  put(S.DIR);                                        // место папки занято файлом
  put('.swarm-digest-a.json', 'new');
  const got = S.adopt(path.join(cwd, digest.fileName('a')));
  assert.strictEqual(fs.readFileSync(got, 'utf8'), 'new');
}));

test('файл в обоих местах — остаётся более поздний', () => inDir((cwd, put) => {
  S.ensure(cwd);
  const now = Date.now() / 1000;
  for (const [id, root] of [['a', now - 10], ['b', now + 10]]) {
    put(`.swarm-digest-${id}.json`, 'root');
    fs.writeFileSync(path.join(cwd, digest.fileName(id)), 'dir');
    fs.utimesSync(path.join(cwd, `.swarm-digest-${id}.json`), root, root);
    fs.utimesSync(path.join(cwd, digest.fileName(id)), now, now);
  }
  S.tidy(cwd, KEEP);
  assert.deepStrictEqual(fs.readdirSync(cwd), [S.DIR]);
  assert.strictEqual(fs.readFileSync(path.join(cwd, digest.fileName('a')), 'utf8'), 'dir');
  assert.strictEqual(fs.readFileSync(path.join(cwd, digest.fileName('b')), 'utf8'), 'root');
}));

test('drop стирает и новое место, и старое', () => inDir((cwd, put) => {
  const file = path.join(cwd, restart.answerName('a'));
  S.ensure(cwd);
  fs.writeFileSync(file, 'x');
  put('.swarm-restart-a.json');
  S.drop(file);
  assert.deepStrictEqual(fs.readdirSync(cwd), [S.DIR]);
  assert.ok(!fs.existsSync(file));
}));

test('уборка: наше из корня переезжает, старое стирается, чужое цело', () => inDir((cwd, put) => {
  for (const n of ['.swarm-digest-a.json', '.swarm-digest-old.json', '.swarm-handoff-t.md', '.swarm-restart.json',
    '.swarm-notes-831.md', 'README.md']) put(n);
  fs.utimesSync(path.join(cwd, '.swarm-digest-old.json'), 1000, 1000);
  S.ensure(cwd);
  fs.writeFileSync(path.join(cwd, S.DIR, 'mine.txt'), 'x');
  fs.utimesSync(path.join(cwd, S.DIR, 'mine.txt'), 1000, 1000);
  S.tidy(cwd, KEEP);
  assert.deepStrictEqual(fs.readdirSync(cwd).sort(), ['.svarmo', '.swarm-notes-831.md', 'README.md']);
  assert.deepStrictEqual(fs.readdirSync(path.join(cwd, S.DIR)).sort(),
    ['.gitignore', 'digest-a.json', 'handoff-t.md', 'mine.txt', 'restart.json']);
}));

test('нечего переносить — папка в чужом проекте не появляется', () => inDir((cwd, put) => {
  put('README.md');
  S.tidy(cwd, KEEP);
  assert.deepStrictEqual(fs.readdirSync(cwd), ['README.md']);
}));

for (const [name, fn] of tests) {
  try { fn(); passed++; } catch (e) { console.error('FAIL', name, '\n', e.message); process.exit(1); }
}
console.log(`svarmo-dir: ${passed}/${tests.length} ok`);
