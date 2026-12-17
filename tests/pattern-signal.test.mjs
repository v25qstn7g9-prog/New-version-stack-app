// 形態辨識（pattern-core.js）測試：只用合成 K 棒，不連網、不讀任何真實行情或帳本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../pattern-core.js';

const P = globalThis.ZinfPattern;
const jsx = fs.readFileSync(new URL('../src/app.jsx', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');

function days(n, start = '2025-01-06') {
  const out = [];
  const d = new Date(start + 'T00:00:00Z');
  while (out.length < n) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
// 收盤序列 → K 棒：高低各差 w；量固定 1000，可用 vol 覆寫某幾根
const toBars = (closes, { w = 0.3, vol = {} } = {}) => {
  const ds = days(closes.length);
  return closes.map((c, i) => ({ day: ds[i], open: c, high: +(c + w).toFixed(4), low: +(c - w).toFixed(4), close: +c.toFixed(4), volume: vol[i] ?? 1000 }));
};
// 依轉折價畫直線，每段 step 根（不含起點）
const path = (pts, step = 3) => {
  const out = [];
  for (let s = 0; s < pts.length - 1; s++) for (let k = 1; k <= step; k++) out.push(pts[s] + (pts[s + 1] - pts[s]) * k / step);
  return out;
};
const base = (n = 40, at = 100) => Array.from({ length: n }, (_, k) => at + 0.4 * Math.sin(k * 1.7));
const pole = () => [106, 112, 118, 124, 130];
const mirror = (bars, c = 260) => bars.map((b) => ({ ...b, open: c - b.open, high: c - b.low, low: c - b.high, close: c - b.close }));

// 平盤 40 根 → 旗桿 100→130（5 根）→ 旗面 15 根：高點 130/128/126.5 漸低、低點 121/123/124.5 漸高
const PENNANT_FACE = path([130, 121, 128, 123, 126.5, 124.5]);
// 旗形：高點 130/128/126、低點 124/122/120.5，平行往下
const FLAG_FACE = path([130, 124, 128, 122, 126, 120.5]);
const POLE_TOP = 44;   // 旗桿頂的索引
const BREAK_I = POLE_TOP + 16;
const pennant = (after = [128]) => [...base(), ...pole(), ...PENNANT_FACE, ...after];
const flag = (after = [127]) => [...base(), ...pole(), ...FLAG_FACE, ...after];

test('cleanBars：擋掉壞 K 棒、依日期排序並去重，帶量與還原收盤', () => {
  const out = P.cleanBars([
    { day: '2025-01-03', high: 11, low: 9, close: 10, volume: 5, adjustedClose: 9.8 },
    null, {}, { day: '2025-01-02', high: 9, low: 10, close: 9.5 },
    { day: '2025-01-02', high: 10, low: 9, close: 12 },
    { day: '2025-01-01', high: 10, low: 9, close: 9.5, open: 20 },
    { time: '09:05', high: 10, low: 9, close: 9.5 },
  ]);
  assert.deepEqual(out.map((b) => b.t), ['2025-01-01', '2025-01-03']);
  assert.equal(out[0].open, 9.5, 'open 超出高低區間時改用收盤');
  assert.equal(out[1].volume, 5);
  assert.equal(out[1].adj, 9.8);
});

test('K 棒不足時不判斷', () => {
  const r = P.analyze(toBars(base(20)));
  assert.equal(r.ok, false);
  assert.match(r.reason, /不足/);
});

test('看漲三角旗形：收盤站上上邊線＝已突破，測量目標＝突破價＋旗桿高度，失效參考在下邊線下方', () => {
  const r = P.analyze(toBars(pennant(), { vol: { [BREAK_I]: 3000 } }));
  assert.equal(r.ok, true);
  const s = r.signals[0];
  assert.equal(s.type, 'pennant');
  assert.equal(s.dir, 'bull');
  assert.equal(s.status, 'broken');
  assert.equal(s.statusText, '已突破');
  assert.equal(s.e, BREAK_I);
  assert.equal(s.pole.to.i, POLE_TOP);
  assert.equal(s.pole.to.price, 130.3);
  assert.ok(Math.abs(s.target - (128 + s.pole.height)) < 0.1, `目標 ${s.target}`);
  const lowerAtBreak = s.lines.lower[1].price;
  assert.ok(s.failRef < lowerAtBreak && s.failRef > lowerAtBreak - 1, `失效參考 ${s.failRef} vs 下邊線 ${lowerAtBreak}`);
  assert.ok(s.breakLevel < 128, '突破那根收盤在上邊線之上');
  assert.ok(s.converge >= 0.2);
  assert.equal(s.volume, '放量突破');
  assert.doesNotMatch(JSON.stringify(s.text), /停利|停損|進場/);
});

test('量沒放大時標「量能未確認」', () => {
  const s = P.analyze(toBars(pennant())).signals[0];
  assert.equal(s.volume, '量能未確認');
});

test('三角旗形成中：最後一根還在旗面內，給突破價與測量目標', () => {
  const r = P.analyze(toBars(pennant([])));
  const s = r.signals[0];
  assert.equal(s.type, 'pennant');
  assert.equal(s.status, 'forming');
  assert.equal(s.day, null);
  assert.ok(Math.abs(s.target - (s.breakLevel + s.pole.height)) < 0.1);
  assert.match(s.text.title, /形成中/);
});

test('看漲旗形：平行往下的通道，突破後一樣用旗桿高度量目標', () => {
  const s = P.analyze(toBars(flag())).signals[0];
  assert.equal(s.type, 'flag');
  assert.equal(s.dir, 'bull');
  assert.equal(s.status, 'broken');
  assert.ok(Math.abs(s.converge) <= 0.3);
});

test('假突破：突破後收盤跌破失效參考＝已失效，不再給測量目標', () => {
  const s = P.analyze(toBars(pennant([128, 129, 121]))).signals[0];
  assert.equal(s.type, 'pennant');
  assert.equal(s.status, 'failed');
  assert.equal(s.statusText, '已失效');
  assert.equal(s.target, null);
  assert.equal(s.failReason, 'close');
  assert.match(s.text.title, /已失效/);
});

test('旗面直接跌破下邊線：記為已失效', () => {
  const s = P.analyze(toBars(pennant([119]))).signals[0];
  assert.equal(s.status, 'failed');
  assert.equal(s.e, BREAK_I);
});

test('突破後碰到測量目標：狀態仍是已突破，記下日期', () => {
  const c = pennant([128]);
  for (let k = 1; k <= 8; k++) c.push(128 + 4 * k);
  const s = P.analyze(toBars(c)).signals.find((x) => x.e === BREAK_I);
  assert.equal(s.status, 'broken');
  assert.ok(s.reachedDay);
});

test('無形態：平盤震盪與一路緩漲都不硬湊', () => {
  assert.equal(P.analyze(toBars(base(80))).signals.length, 0);
  const slow = Array.from({ length: 80 }, (_, k) => 100 + 0.2 * k + 0.3 * Math.sin(k));
  assert.equal(P.analyze(toBars(slow)).signals.length, 0);
});

test('回檔超過旗桿一半就不算旗形', () => {
  const face = path([130, 112, 126, 115, 122, 117]);
  const r = P.analyze(toBars([...base(), ...pole(), ...face, 125]));
  assert.equal(r.signals.length, 0);
});

test('旗桿不夠陡（每根不到 0.5×ATR）就不算', () => {
  const slow = Array.from({ length: 15 }, (_, k) => 100 + 2 * (k + 1));
  const r = P.analyze(toBars([...base(), ...slow, ...PENNANT_FACE, 128], { w: 2.4 }));
  assert.equal(r.signals.length, 0);
});

test('看跌三角旗形：價格翻面後一樣抓得到，目標在下方', () => {
  const s = P.analyze(mirror(toBars(pennant()))).signals[0];
  assert.equal(s.type, 'pennant');
  assert.equal(s.dir, 'bear');
  assert.equal(s.name, '看跌三角旗形');
  assert.equal(s.status, 'broken');
  assert.ok(s.target < 260 - 128);
  assert.ok(s.failRef > s.lines.upper[1].price);
});

test('除權息日落在旗桿或旗面內：不標形態', () => {
  const bars = toBars(pennant());
  bars.forEach((b, i) => { b.adjustedClose = b.close * (i < POLE_TOP + 5 ? 0.97 : 1); });
  const r = P.analyze(bars);
  assert.deepEqual(r.exDays, [bars[POLE_TOP + 5].day]);
  assert.equal(r.signals.length, 0);
  // 比例沒跳動（沒除息）就照常判斷
  bars.forEach((b) => { b.adjustedClose = b.close * 0.97; });
  assert.equal(P.analyze(bars).signals[0].type, 'pennant');
});

test('dropLast：還沒收完的最後一根不算', () => {
  const s = P.analyze(toBars(pennant()), { dropLast: true }).signals[0];
  assert.equal(s.status, 'forming');
});

test('App：載入核心、持股頁預設收合、免責固定顯示、不用交易用詞', () => {
  assert.match(html, /<script src="\/pattern-core\.js\?v=2"><\/script>/);
  assert.ok(html.indexOf('/pattern-core.js') < html.indexOf('<script src="/app.js'));
  const ui = jsx.slice(jsx.indexOf('// <pattern-signal-ui>'), jsx.indexOf('// </pattern-signal-ui>'));
  assert.ok(ui.length > 500);
  assert.match(ui, /ZinfPattern/);
  assert.match(ui, /P\.DISCLAIMER/);
  assert.match(ui, /目前無符合形態/);
  assert.match(ui, /測量目標/);
  assert.match(ui, /失效參考/);
  assert.doesNotMatch(ui, /停利|停損|進場|下單|去交易/);
  assert.doesNotMatch(ui, /intraday-bars/, '第一階段只用日線');
  assert.match(jsx, /<DashboardCollapsibleSection storageKey="holdingsPatternSignalOpen"[^>]*>\s*<PatternSignalCard /);
  assert.doesNotMatch(jsx.match(/storageKey="holdingsPatternSignalOpen"[^>]*>/)[0], /defaultOpen/, '預設關閉');
  assert.match(P.DISCLAIMER, /僅供觀賞，非交易訊號/);
});
