// 買賣點參考的命中率與自動修正：只用合成資料，不連網、不讀真實行情。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const jsx = fs.readFileSync(new URL('../src/app.jsx', import.meta.url), 'utf8');
const viewSrc = jsx.slice(jsx.indexOf('// <pattern-view>'), jsx.indexOf('// </pattern-view>'));
const V = new Function(`${viewSrc}; return { psTraderPoints, psRulesNote, PS_RULES_NOTE, PS_RULE_DEFAULT, PS_TUNE_GRID, psClosedTrades, psHitStats, psTune, psTuneCut };`)();
const loaderSrc = jsx.slice(jsx.indexOf('const psPrevWeekdays'), jsx.indexOf('// <pattern-view>'));
const psLoadHistory = new Function(`${loaderSrc}; return psLoadHistory;`)();

const flatBars = (n, c = 100) => Array.from({ length: n }, (_, i) => ({ t: `2026-11-${String(i + 1).padStart(2, '0')}`, open: c, high: c + 1, low: c - 1, close: c }));
const fakeInd = (n, o = {}) => {
  const fill = (v) => Array.from({ length: n }, (_, i) => (typeof v === 'function' ? v(i) : v));
  return {
    ma: { 5: fill(o.ma5 ?? 100), 10: fill(o.ma10 ?? 99.5), 20: fill(o.ma20 ?? 99) },
    macd: { dif: fill(o.dif ?? ((i) => (i >= 22 ? 1 : -1))), dea: fill(0), warmUntil: 0 },
    kd: { k: fill(o.k ?? 60), d: fill(o.d ?? 50), warmUntil: 0 },
  };
};

test('門檻：多方條件只有 2 項時，預設不出買點，門檻降到 2 才出', () => {
  const bars = flatBars(30), ind = fakeInd(30, { ma5: 99, k: 40 });
  assert.equal(V.psTraderPoints(bars, ind).points.length, 0);
  const r = V.psTraderPoints(bars, ind, { minUp: 2 });
  assert.equal(r.points[0].side, 'buy');
  assert.equal(r.points[0].i, 22);
  assert.equal(V.psTraderPoints(bars, fakeInd(30), { minUp: 4 }).points.length, 1, '4 項都符合時門檻 4 也會出');
});

test('門檻：轉弱只有 1 項時，預設不出賣點，門檻降到 1 才出', () => {
  const bars = flatBars(30), ind = fakeInd(30, { dif: (i) => (i >= 22 && i < 26 ? 1 : -1) });
  assert.equal(V.psTraderPoints(bars, ind).points.length, 1);
  const r = V.psTraderPoints(bars, ind, { minWeak: 1 });
  assert.deepEqual(r.points.map((p) => [p.side, p.i]), [['buy', 22], ['sell', 26]]);
  assert.deepEqual(r.points[1].reasons, ['MACD 死亡交叉', 'MACD 空方']);
});

test('規則說明跟著門檻變；預設文字不變', () => {
  assert.equal(V.PS_RULES_NOTE, '歷史買點參考：觸發形態突破、MACD／KD 交叉或站上 MA20，並符合至少三項多方條件。賣點參考：跌破買點低點、失效參考、達測量目標或至少兩項轉弱確認。規則沒有證明能賺錢，與未確認預測觸價統計分開。');
  assert.match(V.psRulesNote({ minUp: 2, minWeak: 1 }), /至少兩項多方條件.*至少一項轉弱確認/);
  assert.equal(V.PS_TUNE_GRID.length, 9);
  assert.ok(V.PS_TUNE_GRID.every((p) => p.minUp >= 2 && p.minUp <= 4 && p.minWeak >= 1 && p.minWeak <= 3));
});

test('成交對：買到下一個賣點；盤中歷史日沒賣出以收盤結算，日K持有中不計', () => {
  const bars = [{ close: 100 }, { close: 103 }];
  const pts = [{ side: 'buy', t: 'a', price: 100 }, { side: 'sell', t: 'b', price: 102 }, { side: 'buy', t: 'c', price: 104 }];
  const settled = V.psClosedTrades(bars, pts, true);
  assert.deepEqual(settled.map((x) => [x.t, x.exit, x.win]), [['a', 102, true], ['c', 103, false]]);
  assert.equal(V.psClosedTrades(bars, pts, false).length, 1);
  assert.equal(V.psClosedTrades(bars, [{ side: 'buy', t: 'a', price: 100 }, { side: 'sell', t: 'b', price: 100 }])[0].win, false, '打平不算命中');
  const s = V.psHitStats(settled);
  assert.equal(s.n, 2); assert.equal(s.win, 1); assert.equal(s.rate, 50);
  assert.ok(Math.abs(s.avg - (2 + (-1 / 104 * 100)) / 2) < 1e-9);
  assert.deepEqual(V.psHitStats([]), { n: 0, win: 0, rate: null, avg: null });
});

test('切點：前 2/3 挑門檻，後 1/3 驗證', () => {
  assert.equal(V.psTuneCut(['d1', 'd2', 'd3', 'd4', 'd5', 'd6']), 'd5');
  assert.equal(V.psTuneCut([]), null);
});

// 合成：每組門檻回傳一串成交；train 用 2026-01、valid 用 2026-03，切點 2026-02
const make = (trainWin, trainN, validWin, validN, ret = 1) => [
  ...Array.from({ length: trainN }, (_, i) => ({ t: `2026-01-${String(i % 28 + 1).padStart(2, '0')}`, ret: i < trainWin ? ret : -ret, win: i < trainWin })),
  ...Array.from({ length: validN }, (_, i) => ({ t: `2026-03-${String(i % 28 + 1).padStart(2, '0')}`, ret: i < validWin ? ret : -ret, win: i < validWin })),
];
const trialOf = (table) => (p) => table[`${p.minUp}/${p.minWeak}`] || make(10, 40, 5, 20);

test('自動修正：挑選期最好、驗證期也較好才換', () => {
  const t = V.psTune(trialOf({ '3/2': make(10, 40, 5, 20), '2/1': make(30, 40, 12, 20) }), '2026-02');
  assert.equal(t.changed, true);
  assert.deepEqual(t.params, { minUp: 2, minWeak: 1 });
  assert.equal(t.base.valid.rate, 25);
  assert.equal(t.use.valid.rate, 60);
  assert.equal(t.reason, null);
});

test('自動修正：驗證期沒變好就維持預設', () => {
  const t = V.psTune(trialOf({ '3/2': make(10, 40, 10, 20), '2/1': make(30, 40, 8, 20) }), '2026-02');
  assert.equal(t.changed, false);
  assert.deepEqual(t.params, V.PS_RULE_DEFAULT);
  assert.equal(t.reason, '驗證期沒有比預設好');
  assert.deepEqual(t.pick.params, { minUp: 2, minWeak: 1 });
  const richer = make(30, 40, 8, 20).map((x) => (x.t >= '2026-02' ? { ...x, ret: x.win ? 5 : -1 } : x));
  const t2 = V.psTune(trialOf({ '3/2': make(10, 40, 10, 20), '2/1': richer }), '2026-02');
  assert.ok(t2.pick.valid.avg > t2.base.valid.avg, '平均報酬較好');
  assert.equal(t2.changed, false, '但命中率較低，不換');
});

test('自動修正：命中率較高但平均報酬變差也不換', () => {
  const big = [...make(10, 40, 5, 20).map((x) => ({ ...x, ret: x.win ? 5 : -1 }))];
  const t = V.psTune(trialOf({ '3/2': big, '2/1': make(30, 40, 12, 20, 0.1) }), '2026-02');
  assert.equal(t.changed, false);
  assert.equal(t.reason, '驗證期沒有比預設好');
});

test('自動修正：挑選期不足 30 筆、驗證期不足 10 筆都不換', () => {
  const thin = V.psTune(() => make(10, 20, 5, 20), '2026-02');
  assert.equal(thin.changed, false);
  assert.equal(thin.pick, null);
  assert.equal(thin.reason, '挑選期樣本不足 30 筆');
  const shortValid = V.psTune(trialOf({ '3/2': make(10, 40, 2, 9), '2/1': make(30, 40, 8, 9) }), '2026-02');
  assert.equal(shortValid.changed, false);
  assert.equal(shortValid.reason, '驗證期樣本不足 10 筆');
  const baseBest = V.psTune(trialOf({ '3/2': make(35, 40, 5, 20) }), '2026-02');
  assert.equal(baseBest.reason, '挑選期以預設門檻最好');
});

test('歷史分K：往前 64 個平日、一次 4 個請求，回傳由舊到新，沒抓到的天數照實回報', async () => {
  const have = ['2026-12-10', '2026-12-11', '2026-12-16'];
  const calls = [];
  let active = 0, peak = 0;
  const get = async (url) => {
    const d = /date=([\d-]+)/.exec(url)[1];
    assert.match(url, /interval=15/);
    calls.push(d); active += 1; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 1));
    active -= 1;
    if (d === '2026-12-15') throw new Error('timeout');
    if (d === '2026-12-14') return null;
    return have.includes(d) ? { ok: true, found: true, bars: { '0050': [d] } } : { ok: true, found: false };
  };
  const r = await psLoadHistory(get, '2026-12-17', '15', '0050');
  assert.equal(calls.length, 64);
  assert.ok(!calls.includes('2026-12-17'), '今天不算進歷史');
  assert.equal(peak, 4);
  assert.deepEqual(r.days.map((d) => d.day), have);
  assert.equal(r.missing, 2);
});

test('App：命中率在卡片與完整圖都顯示，門檻套到買賣點參考，不另存、不出現交易用語', () => {
  const ui = jsx.slice(jsx.indexOf('// <pattern-signal-ui>'), jsx.indexOf('// </pattern-signal-ui>'));
  const panel = ui.slice(ui.indexOf('function PatternHitRate('), ui.indexOf('function PatternForecastRate('));
  assert.match(ui, /\{ready && <PatternHitRate tune=\{tune\} period=\{period\} \/>\}/);
  assert.match(ui, /<PatternHitRate tune=\{tune\} period=\{period\} \/>\n\s+<PatternForecastRate records=\{records\}/);
  assert.match(ui, /psTraderPoints\(res\.bars, res\.ind, \{ \.\.\.run, \.\.\.rule \}\)/);
  assert.match(ui, /psRulesNote\(tune\?\.params\)/);
  for (const w of ['命中＝賣點參考價高於買點參考價，未計手續費與稅', '前 2/3 期間挑門檻、後 1/3 驗證', '自動修正可能只是貼合過去的雜訊', '每次打開重算，不另存', '樣本不足 30 筆']) assert.ok(panel.includes(w), w);
  const histCode = ui.slice(ui.indexOf('const histKey'), ui.indexOf('const rule = '));
  assert.doesNotMatch(panel + histCode, /localStorage|method:\s*"POST"/, '不另存、不寫入');
  assert.doesNotMatch(ui, /停利|停損|下單|去交易/);
});

test('跨越驗證切點才出場的收益不能用於挑門檻',()=>{
  const rows=V.psClosedTrades([], [{side:'buy',price:100,t:'2026-01-01'},{side:'sell',price:110,t:'2026-02-01'}]);
  const {base}=V.psTune(()=>rows,'2026-02-01');
  assert.equal(base.all.n,1);
  assert.equal(base.train.n,0);
  assert.equal(base.valid.n,0);
});
