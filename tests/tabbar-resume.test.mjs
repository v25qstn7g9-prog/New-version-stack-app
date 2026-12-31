// 底部分頁列：iPhone 主畫面 App 切回來時重新排版，不會停在畫面中間。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../src/app.jsx', import.meta.url), 'utf8');
const tabBar = src.slice(src.indexOf('function TabBar('), src.indexOf('function defaultHoldings('));

test('tab bar re-lays out on resume and drops the keyboard when the app is hidden', () => {
  assert.match(tabBar, /document\.addEventListener\("visibilitychange", onResume\)/);
  assert.match(tabBar, /window\.addEventListener\("pageshow", onResume\)/);
  assert.match(tabBar, /bar\.style\.display = "none";\s*void bar\.offsetHeight;\s*bar\.style\.display = "";/);
  assert.match(tabBar, /requestAnimationFrame\(relayout\)/);
  assert.match(tabBar, /setTimeout\(relayout, 350\), setTimeout\(relayout, 1000\)/);
  assert.match(tabBar, /el\.blur\(\)/);
  assert.match(tabBar, /document\.removeEventListener\("visibilitychange", onResume\)/);
});

test('re-layout runs a real sequence: hide → visible fires four passes and restores display', async () => {
  const fn = tabBar.slice(tabBar.indexOf('const relayout'), tabBar.indexOf('document.addEventListener("visibilitychange", onResume)'));
  const bar = { style: { display: '' }, get offsetHeight() { return 56; } };
  let passes = 0;
  const scrolls = [];
  const env = {
    rootRef: { current: new Proxy(bar, { get: (t, k) => { if (k === 'offsetHeight') passes++; return t[k]; } }) },
    window: { scrollX: 0, scrollY: 120, scrollTo: (x, y) => scrolls.push([x, y]) },
    document: { visibilityState: 'visible', activeElement: null },
    requestAnimationFrame: (f) => f(),
    setTimeout: (f) => { f(); return 1; },
    timers: [],
  };
  // eslint-disable-next-line no-new-func
  const run = new Function(...Object.keys(env), `${fn}\nreturn onResume;`)(...Object.values(env));
  run();
  assert.equal(passes, 4);
  assert.equal(bar.style.display, '');
  assert.deepEqual(scrolls[0], [0, 120]);
  let blurred = false;
  env.document.visibilityState = 'hidden';
  env.document.activeElement = { tagName: 'INPUT', blur: () => { blurred = true; } };
  const run2 = new Function(...Object.keys(env), `${fn}\nreturn onResume;`)(...Object.values(env));
  run2();
  assert.equal(blurred, true);
  assert.equal(passes, 4);
});
