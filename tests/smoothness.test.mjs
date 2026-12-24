// 手機順暢度：把曾經造成卡頓的寫法擋在外面。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const root = new URL('../', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, root), 'utf8');
const src = read('src/app.jsx');
const fnText = (name) => { const at = src.indexOf(`function ${name}(`); assert.ok(at >= 0, name); return src.slice(at, src.indexOf('\n}\n', at) + 3); };

test('[style] selectors only qualify the element being styled, never an ancestor', () => {
  // 當祖先條件時，滑動換頁每改一次 transform，瀏覽器就重算底下整頁的樣式。
  const inline = [...read('index.html').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
  const css = [...fs.readdirSync(root).filter((f) => f.endsWith('.css')).map(read), ...inline].join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/"[^"]*"/g, '""');
  const asAncestor = /\[style[^\]]*\][^\s,{>+~]*(\s*[>+~]\s*|\s+)[^\s,{)]/;
  assert.match('button[style*=""] *', asAncestor);
  assert.doesNotMatch('button[style*=""]:hover', asAncestor);
  assert.deepEqual([...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((s) => asAncestor.test(s)), []);
});

test('Taiwan date and time arithmetic matches the Asia/Taipei time zone', () => {
  const env = vm.createContext({ Date, Number });
  vm.runInContext(src.match(/const taiwanDateParts = [\s\S]*?\n};\n/)[0] + fnText('taipeiDateKey') + fnText('isTwseTradingHours') + fnText('weekendClosure') + 'this.taiwanDateParts = taiwanDateParts;', env);
  const zone = (date, options) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Taipei', ...options }).format(date);
  // 每 37 分鐘取一點，涵蓋跨日、跨月、跨年、週末與開收盤前後
  for (let t = Date.parse('2026-12-24T00:00:00+08:00'); t < Date.parse('2027-01-05T00:00:00+08:00'); t += 37 * 60000) {
    const date = new Date(t), day = zone(date), time = zone(date, { hour: '2-digit', minute: '2-digit' });
    const p = env.taiwanDateParts(date);
    assert.equal(`${p.year}-${p.month}-${p.day}`, day);
    assert.equal(`${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`, time);
    assert.equal(env.taipeiDateKey(date), day);
    const weekend = [0, 6].includes(new Date(day + 'T00:00:00Z').getUTCDay());
    assert.equal(Boolean(env.weekendClosure(date)), weekend, day);
    assert.equal(env.isTwseTradingHours(date), !weekend && time >= '09:00' && time <= '13:45', `${day} ${time}`);
  }
});

test('long lists draw 40 rows, extend near the end, and always include the highlighted row', () => {
  let limit, observed, onIntersect, disconnected = 0;
  const env = vm.createContext({
    useState: (first) => { limit ??= first; return [limit, (next) => { limit = typeof next === 'function' ? next(limit) : next; }]; },
    useRef: (current) => ({ current }),
    IntersectionObserver: function (callback) { onIntersect = callback; this.observe = (el) => { observed = el; }; this.disconnect = () => { disconnected++; }; },
  });
  vm.runInContext(fnText('useRowWindow'), env);
  const list = { closest: () => null, lastElementChild: 'row 40' };
  env.useRowWindow(100)[1](list);
  assert.deepEqual([limit, observed], [40, 'row 40']);
  onIntersect([{ isIntersecting: false }]); assert.equal(limit, 40);
  onIntersect([{ isIntersecting: true }]); assert.equal(limit, 80);
  env.useRowWindow(100, 95); assert.equal(limit, 96);
  observed = null; env.useRowWindow(96)[1](list); assert.equal(observed, null, 'nothing left to load');
  // 兩份幾百列的清單都要分段
  assert.match(src, /filtered\.slice\(0, rowLimit\)\.map/);
  assert.match(src, /reversed\.slice\(0, rowLimit\)\.map/);
});
