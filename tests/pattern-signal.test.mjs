// 形態辨識（pattern-core.js）測試：只用合成 K 棒，不連網、不讀任何真實行情或帳本。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import '../pattern-core.js';
import '../technical-core.js';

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
  assert.match(html, /<script src="\/pattern-core\.js\?v=4"><\/script>/);
  assert.ok(html.indexOf('/pattern-core.js') < html.indexOf('<script src="/app.js'));
  const ui = jsx.slice(jsx.indexOf('// <pattern-signal-ui>'), jsx.indexOf('// </pattern-signal-ui>'));
  assert.ok(ui.length > 500);
  assert.match(ui, /ZinfPattern/);
  assert.match(ui, /P\.DISCLAIMER/);
  assert.match(ui, /目前無符合形態/);
  assert.match(ui, /測量目標/);
  assert.match(ui, /失效參考/);
  assert.doesNotMatch(ui, /停利|停損|下單|去交易/, '進場／出場是使用者 2026-12-18 要標的點，其他交易用詞仍不用');
  assert.match(ui, /P\.INTRADAY_NOTE/, '盤中週期另外提醒假訊號較多');
  assert.match(ui, /今日尚無盤中資料/);
  assert.doesNotMatch(ui, /method:\s*["']POST/, '只讀資料，不寫任何紀錄');
  assert.doesNotMatch(ui, /TAIEX/, '加權指數不顯示');
  assert.match(ui, /if \(data\.complete\) \{ psMemo\.key = key/, '有幾檔沒抓到時不快取，重試或下次打開能補');
  assert.match(ui, /setInterval\(check, 60000\)/, '區塊開著時每分鐘檢查要不要重抓');
  assert.match(ui, /visibilitychange/);
  assert.match(ui, /\[symKey, tick, period, clockKey\]/, '跨時段或多收完一根時重抓');
  assert.match(ui, /psReadPeriod = \(\) => \{[^}]*: "15"/, '第一次打開預設 15 分K');
  assert.match(jsx, /<DashboardCollapsibleSection storageKey="holdingsPatternSignalOpen"[^>]*>\s*<PatternSignalCard /);
  assert.doesNotMatch(jsx.match(/storageKey="holdingsPatternSignalOpen"[^>]*>/)[0], /defaultOpen/, '預設關閉');
  assert.match(P.DISCLAIMER, /僅供觀賞，非交易訊號/);
});

// ---- 盤中 15／5 分K（合成資料）----
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
// 收盤序列 → /intraday-bars 的分 K 列（從 09:00 起，每根 iv 分鐘）
const toRows = (closes, iv = 5, w = 0.1) => closes.map((c, k) => ({ time: hhmm(540 + k * iv), open: c, high: +(c + w).toFixed(4), low: +(c - w).toFixed(4), close: +c.toFixed(4), samples: iv, minutes: iv }));
const flatDay = (n, at = 100) => Array.from({ length: n }, (_, k) => at + 0.08 * Math.sin(k * 1.7));
const D0 = '2026-12-16', D1 = '2026-12-17';
// 5 分K：前一天 54 根暖機 ATR，今天平盤 6 根 → 旗桿 100→103（6 根）→ 旗面 10 根 → 之後的 after（突破那根是 10:50–10:55）
const IPOLE = [100.5, 101, 101.5, 102, 102.5, 103];
const IPENNANT = path([103, 102, 102.8, 102.2, 102.6, 102.4], 2);
const IFLAG = path([103, 102.4, 102.8, 102.2, 102.6, 102], 2);
const intraday = (face, after, { iv = 5, now = null, prev = flatDay(54), pole = IPOLE, lead = 6 } = {}) => {
  const today = [...flatDay(lead), ...pole, ...face, ...after];
  return [...P.intradayBars(toRows(prev, iv), D0, iv, null), ...P.intradayBars(toRows(today, iv), D1, iv, now)];
};

test('盤中：只留 13:30 前已收完的棒，最後一根沒收完不算', () => {
  const rows = toRows(Array.from({ length: 58 }, () => 100), 5);   // 09:00–13:45
  const all = P.intradayBars(rows, D1, 5, null);
  assert.equal(all.length, 54);
  assert.equal(all.at(-1).day, `${D1} 13:25`, '13:30 之後的平盤棒不算');
  const live = P.intradayBars(rows, D1, 5, 10 * 60 + 33);
  assert.equal(live.at(-1).day, `${D1} 10:25`, '10:30–10:35 那根 10:33 還沒收完');
  assert.equal(P.intradayBars(toRows([100, 100], 15), D1, 15, 9 * 60 + 29).length, 1);
  assert.deepEqual(P.intradayBars([{ time: '08:55', high: 1, low: 1, close: 1 }, { time: 'x' }, null], D1, 5, null), []);
});

test('盤中 5 分K 三角旗：突破後給測量目標，時間只顯示時分', () => {
  const r = P.analyze(intraday(IPENNANT, [102.9]), { profile: 'm5', sessionDay: D1 });
  assert.equal(r.ok, true);
  const s = r.signals[0];
  assert.equal(s.type, 'pennant');
  assert.equal(s.status, 'broken');
  assert.ok(s.pole.from.t.startsWith(D1), '旗桿從今天開始');
  assert.ok(Math.abs(s.target - (102.9 + s.pole.height)) < 0.05, `目標 ${s.target}`);
  assert.equal(s.day, `${D1} 10:50`);
  assert.doesNotMatch(s.text.body, /2026-/, '說明只寫時分');
  assert.match(s.text.body, /\d{2}:\d{2}/);
});

test('盤中旗形：5 分與 15 分設定都抓得到', () => {
  const m5 = P.analyze(intraday(IFLAG, [102.75]), { profile: 'm5', sessionDay: D1 }).signals[0];
  assert.equal(m5.type, 'flag');
  assert.equal(m5.status, 'broken');
  // 15 分K：一天只有 18 根，平盤 2 根 → 旗桿 4 根 → 旗面 8 根 → 突破
  const opt = { iv: 15, prev: flatDay(18), lead: 2, pole: [100.75, 101.5, 102.25, 103] };
  const m15 = P.analyze(intraday(path([103, 102.4, 102.8, 102.2, 102.6], 2), [102.75], opt), { profile: 'm15', sessionDay: D1 }).signals[0];
  assert.equal(m15.type, 'flag');
  assert.equal(m15.status, 'broken');
  const pen15 = P.analyze(intraday(path([103, 102, 102.8, 102.3, 102.6], 2), [102.9], opt), { profile: 'm15', sessionDay: D1 }).signals[0];
  assert.equal(pen15.type, 'pennant');
});

test('盤中假突破：突破後收盤跌破失效參考＝已失效', () => {
  const s = P.analyze(intraday(IPENNANT, [102.9, 101.6]), { profile: 'm5', sessionDay: D1 }).signals[0];
  assert.equal(s.status, 'failed');
  assert.equal(s.target, null);
});

test('盤中最後一根還沒收完：不算突破，仍是形成中', () => {
  // 突破那根是 10:50–10:55；10:53 時還沒收完
  const s = P.analyze(intraday(IPENNANT, [102.9], { now: 10 * 60 + 53 }), { profile: 'm5', sessionDay: D1 }).signals[0];
  assert.equal(s.status, 'forming');
  const done = P.analyze(intraday(IPENNANT, [102.9], { now: 10 * 60 + 55 }), { profile: 'm5', sessionDay: D1 }).signals[0];
  assert.equal(done.status, 'broken');
});

test('盤中無形態：平盤不硬湊；今天沒資料就明說', () => {
  const r = P.analyze(intraday([], flatDay(30)), { profile: 'm5', sessionDay: D1 });
  assert.equal(r.ok, true);
  assert.equal(r.signals.length, 0);
  const none = P.analyze(P.intradayBars(toRows(flatDay(54)), D0, 5, null), { profile: 'm5', sessionDay: D1 });
  assert.equal(none.ok, false);
  assert.equal(none.reason, '今日尚無盤中資料');
});

test('盤中隔夜跳空：不當旗桿，也不灌大 ATR；旗桿不能從前一天開始', () => {
  const prev = flatDay(54, 97);
  const r = P.analyze(intraday([], flatDay(30, 100.2), { prev }), { profile: 'm5', sessionDay: D1 });
  assert.equal(r.signals.length, 0, '前一天 97 → 今天 100 的跳空不算旗桿');
  const B = r.bars, cut = r.sessionStart;
  assert.equal(B[cut].t, `${D1} 09:00`);
  const atr = P.atrSeries(B, cut), raw = P.atrSeries(B);
  assert.ok(atr[cut] < 0.3 && raw[cut] > 0.3, `跳空那根 ATR ${atr[cut]} vs 不切 ${raw[cut]}`);
  // 跳空後立刻整理：旗桿只能在今天，今天前 3 根不夠當旗桿 → 不標
  const gapPole = [...P.intradayBars(toRows(prev), D0, 5, null), ...P.intradayBars(toRows([...IPENNANT, 102.9]), D1, 5, null)];
  assert.equal(P.analyze(gapPole, { profile: 'm5', sessionDay: D1 }).signals.length, 0);
});

test('盤中旗桿漲幅太小（低於最低漲幅）就不算，即使超過 3×ATR', () => {
  // 波動極小（高低差 0.01）時 3×ATR 很容易達到；旗桿只有 0.3%（< 5 分K 的 0.4%）
  const k = 0.1;
  const tiny = (arr) => arr.map((c) => 100 + (c - 100) * k);
  const rows = [...toRows(flatDay(54).map((c) => 100 + (c - 100) * k), 5, 0.01)];
  const today = toRows(tiny([...flatDay(6), ...IPOLE, ...IPENNANT, 102.9]), 5, 0.01);
  const bars = [...P.intradayBars(rows, D0, 5, null), ...P.intradayBars(today, D1, 5, null)];
  assert.equal(P.analyze(bars, { profile: 'm5', sessionDay: D1 }).signals.length, 0);
  assert.ok(P.analyze(intraday(IPENNANT, [102.9]), { profile: 'm5', sessionDay: D1 }).signals.length, '同樣形狀放大 10 倍就抓得到');
});

test('盤中只認當天的形態：前一天尾盤的旗桿接今天的旗面不算', () => {
  const prev = [...flatDay(48), ...IPOLE];
  const bars = [...P.intradayBars(toRows(prev), D0, 5, null), ...P.intradayBars(toRows([...IPENNANT, 102.9]), D1, 5, null)];
  assert.equal(P.analyze(bars, { profile: 'm5', sessionDay: D1 }).signals.length, 0);
  assert.equal(P.analyze(bars, { profile: 'm5' }).signals[0]?.pole.from.t.slice(0, 10), D0, '不限當天時會抓到跨日旗桿');
});

// ---- 沒有今天的分 K 時改看最近一個交易日（從 app.jsx 取出讀取函式，用假的 get 跑）----
const loaderSrc = (() => {
  const a = jsx.indexOf('const psPrevWeekdays');
  const b = jsx.indexOf('// <pattern-view>');
  return jsx.slice(a, b);
})();
const psLoadIntraday = new Function(`${loaderSrc}; return psLoadIntraday;`)();
// days：有分 K 的日期；fail：這些日期的請求失敗
const fakeGet = (days, fail = []) => {
  const calls = [];
  const get = async (url) => {
    const d = /date=([\d-]+)/.exec(url)[1];
    calls.push(d);
    if (fail.includes(d)) throw new Error('timeout');
    return days.includes(d) ? { ok: true, found: true, bars: { '0050': [{ time: '09:00', d }] } } : { ok: true, found: false };
  };
  return { get, calls };
};

test('盤中讀取：今天有分 K 就用今天，前一交易日只暖機', async () => {
  const { get } = fakeGet(['2026-12-16', '2026-12-17']);
  const r = await psLoadIntraday(get, '2026-12-17', '15', '0050');
  assert.equal(r.day, '2026-12-17');
  assert.equal(r.latest, false);
  assert.equal(r.prevDay, '2026-12-16');
  assert.equal(r.complete, true);
});

test('盤中讀取：週末、夜裡過午夜、開盤前改看最近交易日，標記 latest', async () => {
  const { get, calls } = fakeGet(['2026-12-17', '2026-12-18']);
  const sat = await psLoadIntraday(get, '2026-12-19', '15', '0050');
  assert.equal(sat.day, '2026-12-18');
  assert.equal(sat.latest, true);
  assert.equal(sat.prevDay, '2026-12-17');
  assert.equal(sat.today['0050'][0].d, '2026-12-18');
  assert.equal(sat.complete, true);
  assert.ok(!calls.includes('2026-12-20'), '週日不查');
  const mon = await psLoadIntraday(get, '2026-12-21', '5', '0050');
  assert.equal(mon.day, '2026-12-18', '週一開盤前看上週五');
});

test('盤中讀取：連假跳過沒資料的平日；中途請求失敗照算但不快取', async () => {
  const { get } = fakeGet(['2027-02-05', '2027-02-08']);
  const r = await psLoadIntraday(get, '2027-02-16', '15', '0050');
  assert.equal(r.day, '2027-02-08');
  assert.equal(r.latest, true);
  assert.equal(r.prevDay, '2027-02-05');
  const failed = await psLoadIntraday(fakeGet(['2026-12-16', '2026-12-17'], ['2026-12-18']).get, '2026-12-19', '15', '0050');
  assert.equal(failed.day, '2026-12-17', '失敗那天跳過');
  assert.equal(failed.complete, false);
});

test('盤中讀取：往前 12 個平日都沒有就回 found:false；今天就失敗回 null', async () => {
  const none = await psLoadIntraday(fakeGet([]).get, '2026-12-19', '15', '0050');
  assert.equal(none.found, false);
  assert.equal(none.complete, true);
  assert.equal(await psLoadIntraday(async () => null, '2026-12-19', '15', '0050'), null);
});

test('App：看最近交易日時標題寫明日期', () => {
  const ui = jsx.slice(jsx.indexOf('// <pattern-signal-ui>'), jsx.indexOf('// </pattern-signal-ui>'));
  assert.match(ui, /state\.data\.latest \? `最近交易日 \$\{shownDate\}・` : ""/);
  assert.match(ui, /最近沒有盤中資料/);
  assert.match(ui, /d\.day === day \? minute : null/, '舊的交易日整天都算，不用現在時間切');
});

test('形態辨識放在總覽「我的持股」正下方，持股頁不再顯示', () => {
  const dash = jsx.slice(jsx.indexOf('function Dashboard('), jsx.indexOf('\nfunction ', jsx.indexOf('function Dashboard(') + 20));
  const live = dash.indexOf('<LivePricePanel ');
  const card = dash.indexOf('storageKey="holdingsPatternSignalOpen"');
  const next = dash.indexOf('<ConcentrationCard ');
  assert.ok(live > 0 && card > live && next > card, '順序要是 我的持股 → 形態辨識 → 集中度');
  assert.match(dash.slice(live, next), /holdings\.some\(\(h\) => isTaiwanSymbol\(h\.symbol\) && Number\(h\.current\) > 0\) &&/, '沒有台股持股時不顯示');
  assert.match(dash.slice(live, next), /<PatternSignalCard holdings=\{holdings\.filter\(\(h\) => isTaiwanSymbol\(h\.symbol\)\)\} \/>/, '只看台股');
  const ws = jsx.slice(jsx.indexOf('function HoldingsWorkspace('), jsx.indexOf('function HoldingsPanel('));
  assert.doesNotMatch(ws, /PatternSignalCard/);
  assert.equal(jsx.match(/<PatternSignalCard /g).length, 1, '只出現一次');
});

test('今天第一根分K還沒收完時，繼續顯示最近交易日', async () => {
  const { get } = fakeGet(['2026-12-16', '2026-12-17']);
  const r = await psLoadIntraday(get, '2026-12-17', '15', '0050', () => false);
  assert.equal(r.day, '2026-12-16');
  assert.equal(r.latest, true);
  const ok = await psLoadIntraday(get, '2026-12-17', '15', '0050', () => true);
  assert.equal(ok.day, '2026-12-17');
  assert.match(jsx, /psLoadIntraday\(get, clock\.day, period, enc,\s*\(bars\) => !P \|\| Object\.values\(bars\)\.some\(\(rows\) => P\.intradayBars\(rows, clock\.day, Number\(period\), clock\.minute\)\.length > 0\), 34\)/);
});

// ---- 形態圖：進場／出場與座標（從 app.jsx 取出 <pattern-view> 純函式）----
const viewSrc = jsx.slice(jsx.indexOf('// <pattern-view>'), jsx.indexOf('// </pattern-view>'));
const V = new Function(`${viewSrc}; return { psTrade, psChartGeometry, psStats, psNiceTicks, psSides, psPctText, PS_SIZE, PS_PAD, PS_EXIT_REASON, psSma, psEma, psIndicators, psTraderPoints, psFullWindow, psFullGeometry, PS_FULL_SPAN, PS_MACD_WARM, PS_KD_WARM };`)();
const bull = (after) => { const r = P.analyze(toBars(pennant(after))); return { r, s: r.signals.find((x) => x.e === BREAK_I) }; };

test('進場＝突破那根收盤；之後先碰到測量目標就是達標出場', () => {
  const { r, s } = bull([128, 129, 140, 160]);
  assert.equal(s.dir, 'bull');
  const t = V.psTrade(r.bars, s, r.exDays);
  assert.deepEqual([t.entry.i, t.entry.price], [BREAK_I, s.breakClose]);
  assert.equal(t.target, s.target);
  const hit = r.bars.findIndex((b, i) => i > BREAK_I && b.high >= s.target);
  assert.deepEqual([t.exit.kind, t.exit.i, t.exit.price], ['target', hit, s.target]);
});

test('收盤跌破失效參考就是失效出場（記在那根收盤）；同一根兩個都發生時先算失效', () => {
  const { r, s } = bull([128, 127, 110]);
  const t = V.psTrade(r.bars, s, r.exDays);
  assert.equal(t.exit.kind, 'failed');
  assert.equal(t.exit.i, BREAK_I + 2);
  assert.equal(t.exit.price, r.bars[BREAK_I + 2].close);
  assert.ok(t.target > s.breakClose, '已失效時核心不給目標，仍用突破收盤＋旗桿高度判斷達標');
  const bars = r.bars.map((b, i) => (i === BREAK_I + 1 ? { ...b, high: t.target + 5, close: s.failRef - 1, low: s.failRef - 2 } : b));
  assert.equal(V.psTrade(bars, s, []).exit.kind, 'failed');
});

test('都還沒發生就在最後一根標持有中；突破在最後一根時進出場同一根；形成中沒有進場', () => {
  const { r, s } = bull([128, 129]);
  const t = V.psTrade(r.bars, s, r.exDays);
  assert.deepEqual([t.exit.kind, t.exit.i, t.exit.price], ['open', r.bars.length - 1, r.bars.at(-1).close]);
  const last = bull([128]);
  assert.equal(V.psTrade(last.r.bars, last.s, []).exit.i, BREAK_I);
  const forming = P.analyze(toBars(pennant([]))).signals[0];
  assert.equal(forming.status, 'forming');
  assert.equal(V.psTrade(P.analyze(toBars(pennant([]))).bars, forming, []), null);
  const broke = P.analyze(toBars(pennant([110])));
  const down = broke.signals.find((x) => x.e === BREAK_I);
  assert.equal(down.status, 'failed');
  assert.equal(V.psTrade(broke.bars, down, []), null, '沒突破就失效：沒有進出場');
  const g = V.psChartGeometry(broke.bars, down, null, 0);
  assert.equal(g.failed.i, BREAK_I, '圖上在跌破那根標失效');
});

test('遇到除權息就停在前一根', () => {
  const { r, s } = bull([128, 129, 140]);
  const t = V.psTrade(r.bars, s, [r.bars[BREAK_I + 2].t]);
  assert.deepEqual([t.exit.kind, t.exit.i], ['open', BREAK_I + 1]);
});

test('看跌反過來：碰到下方目標達標、收盤站上失效參考失效', () => {
  const r = P.analyze(mirror(toBars(pennant([128, 129, 140, 160]))));
  const s = r.signals.find((x) => x.e === BREAK_I);
  assert.equal(s.dir, 'bear');
  const t = V.psTrade(r.bars, s, r.exDays);
  assert.ok(s.target < s.breakClose);
  assert.equal(t.exit.kind, 'target');
  assert.ok(r.bars[t.exit.i].low <= s.target);
  const f = P.analyze(mirror(toBars(pennant([128, 127, 110]))));
  const fs = f.signals.find((x) => x.e === BREAK_I);
  assert.equal(V.psTrade(f.bars, fs, f.exDays).exit.kind, 'failed');
});

test('圖的座標：價格越高 y 越小，K 棒、邊線、旗桿、目標都落在畫面內', () => {
  const { r, s } = bull([128, 129, 140, 160]);
  const t = V.psTrade(r.bars, s, r.exDays);
  const g = V.psChartGeometry(r.bars, s, t, 0);
  assert.equal(g.from, s.pole.from.i - 8);
  assert.equal(g.candles.length, r.bars.length - g.from);
  const yOf = (p) => V.PS_PAD.t + (g.hi - p) / (g.hi - g.lo) * (V.PS_SIZE.h - V.PS_PAD.b - V.PS_PAD.t);
  assert.ok(Math.abs(g.target.y - yOf(s.target)) < 1e-9);
  assert.ok(Math.abs(g.failRef.y - yOf(s.failRef)) < 1e-9);
  assert.ok(g.target.y < g.failRef.y, '看漲：目標在上、失效參考在下');
  for (let k = 1; k < g.candles.length; k++) assert.ok(g.candles[k].x > g.candles[k - 1].x);
  for (const c of g.candles) {
    assert.ok(c.highY <= c.top && c.top + c.h <= c.lowY + 1, '影線包住實體');
    assert.ok(c.x > 0 && c.x < g.right && c.highY >= V.PS_PAD.t - 1e-9 && c.lowY <= g.bottom + 1e-9);
  }
  const bar = r.bars[BREAK_I], c = g.candles[BREAK_I - g.from];
  assert.equal(c.dir, bar.close > bar.open ? 'up' : bar.close < bar.open ? 'down' : 'flat');
  assert.ok(g.pole.to.y < g.pole.from.y, '看漲旗桿往上');
  assert.equal(g.pole.from.x, g.candles[s.pole.from.i - g.from].x);
  assert.deepEqual([g.entry.x, g.entry.y], [c.x, yOf(s.breakClose)]);
  assert.equal(g.exit.y, g.target.y, '達標出場畫在目標線上');
  assert.equal(g.band.length, 4);
  assert.ok(g.upper[0].y < g.lower[0].y && g.upper[1].y <= g.lower[1].y, '上邊線在下邊線上面');
});

test('圖的座標：盤中從當天第一根起畫；形成中的邊線延伸到下一根', () => {
  const r = P.analyze(intraday(IPENNANT, []), { profile: 'm5', sessionDay: D1 });
  const s = r.signals[0];
  assert.equal(s.status, 'forming');
  const g = V.psChartGeometry(r.bars, s, null, r.sessionStart);
  assert.ok(g.from >= r.sessionStart);
  assert.equal(g.to, r.bars.length, '形成中 e 在最後一根之後');
  assert.ok(g.upper[1].x < g.right);
  assert.equal(g.entry, null);
  assert.equal(g.timeTicks[0].t.slice(0, 10), D1);
  assert.ok(g.timeTicks.every((tk) => tk.t.startsWith(D1)), '時間軸只有當天');
});

test('App：每個形態都直接畫圖，K 棒台股配色，標旗桿、旗面、進出場、目標與失效參考', () => {
  const ui = jsx.slice(jsx.indexOf('// <pattern-signal-ui>'), jsx.indexOf('// </pattern-signal-ui>'));
  assert.match(ui, /\{!!res\?\.bars\?\.length && <div className="px-2 pb-1"><PatternChart res=\{res\} sig=\{sig\} name=\{name\} onExpand=/, '有K棒即畫圖，不再需要先有形態');
  assert.match(ui, /dir === "up" \? COLORS\.gain : dir === "down" \? COLORS\.loss/, '收紅跌綠');
  for (const w of ['旗桿', '三角旗', '旗形', '測量目標', '失效參考', '上緣', '下緣', '潛在', '風險', '結果', '收漲', '收跌', '放大圖表', '關閉']) assert.ok(ui.includes(w), w);
  assert.deepEqual(V.PS_EXIT_REASON, { target: '達標', failed: '失效', open: '持有中' });
  assert.match(ui, /role="dialog" aria-modal="true"/, '點圖放大是全螢幕對話框');
  assert.match(ui, /portalSheet\(\s*<div[^>]*role="dialog"/, "放大圖掛到 body，不被總覽分頁的 transform 與 overflow 裁切");
  assert.match(ui, /e\.key === "Escape"/);
  assert.match(ui, /P\.DISCLAIMER/, '免責仍固定顯示');
  assert.doesNotMatch(ui, /AreaChart/, '改用自己畫的 SVG，不多加圖表套件');
});

test('形態事件改叫突破／跌破／出場，「買／賣」只留給買點參考與賣點參考', () => {
  assert.deepEqual(V.psSides({ dir: 'bull' }), { open: '突破', close: '出場' });
  assert.deepEqual(V.psSides({ dir: 'bear' }), { open: '跌破', close: '出場' });
});

test('價格軸刻度：整數倍、落在範圍內', () => {
  assert.deepEqual(V.psNiceTicks(88.1, 91.3, 4), [89, 90, 91]);
  assert.deepEqual(V.psNiceTicks(2040, 2130, 4), [2050, 2075, 2100, 2125]);
  assert.deepEqual(V.psNiceTicks(5, 5), []);
});

test('旗桿高度與 %、潛在漲幅、風險、結果都照形態方向算', () => {
  const { r, s } = bull([128, 129, 140, 160]);
  const t = V.psTrade(r.bars, s, r.exDays);
  const st = V.psStats(s, t);
  assert.equal(st.poleHeight, s.pole.height);
  assert.ok(Math.abs(st.polePct - (s.pole.to.price - s.pole.from.price) / s.pole.from.price * 100) < 1e-9);
  assert.ok(Math.abs(st.upside - (s.target - s.breakClose) / s.breakClose * 100) < 1e-9);
  assert.ok(st.risk < 0, '看漲時失效參考在買點下面，風險是負的');
  assert.ok(Math.abs(st.result - st.upside) < 1e-9, '達標賣出＝結果等於潛在漲幅');
  const b = P.analyze(mirror(toBars(pennant([128, 129, 140, 160]))));
  const bs = b.signals.find((x) => x.e === BREAK_I);
  const bst = V.psStats(bs, V.psTrade(b.bars, bs, b.exDays));
  assert.ok(bst.upside > 0 && bst.result > 0 && bst.risk < 0, '看跌照往下算');
  assert.ok(bst.polePct > 0);
  const f = P.analyze(toBars(pennant([])));
  const fst = V.psStats(f.signals[0], null);
  assert.equal(fst.base, f.signals[0].breakLevel, '形成中用突破價估算');
  assert.equal(fst.result, null);
  assert.equal(V.psPctText(2.345), '+2.3%');
  assert.equal(V.psPctText(-1), '−1.0%');
});

test('放大圖：同一套座標換尺寸，刻度變多、K 棒還在畫面內', () => {
  const { r, s } = bull([128, 129, 140, 160]);
  const t = V.psTrade(r.bars, s, r.exDays);
  const small = V.psChartGeometry(r.bars, s, t, 0);
  const big = V.psChartGeometry(r.bars, s, t, 0, { w: 820, h: 420 });
  assert.equal(big.candles.length, small.candles.length);
  assert.ok(big.priceTicks.length >= small.priceTicks.length);
  assert.ok(big.timeTicks.length > small.timeTicks.length);
  assert.ok(big.candles.every((c) => c.x > 0 && c.x < big.right));
  assert.ok(big.span.x0 < big.entry.x, '形態期間底色從旗桿起點開始');
  assert.ok(small.priceTicks.every((tk) => tk.y >= V.PS_PAD.t - 1e-9 && tk.y <= small.bottom + 1e-9));
});

// ---- 完整 K 線圖：均線、MACD、KD、買點參考／賣點參考 ----
const flatBars = (n, c = 100) => Array.from({ length: n }, (_, i) => ({ t: `2026-11-${String(i + 1).padStart(2, '0')}`, open: c, high: c + 1, low: c - 1, close: c, volume: 1000 }));

test('指標：SMA 前 n−1 根空著；EMA 小工具固定值；實際圖表 MACD 採 SMA 種子；平盤時 MACD 為 0、KD 停在 50', () => {
  assert.deepEqual(V.psSma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
  const e = V.psEma([10, 20], 3);
  assert.equal(e[0], 10);
  assert.equal(e[1], 15);
  const ind = V.psIndicators(flatBars(40));
  assert.equal(ind.ma[20][18], null);
  assert.equal(ind.ma[20][19], 100);
  assert.ok(ind.macd.dif.slice(25).every((v) => Math.abs(v) < 1e-12));
  assert.equal(ind.kd.k[7], null, 'KD 前 8 根空著');
  assert.ok(ind.kd.k.slice(8).every((v) => Math.abs(v - 50) < 1e-9));
  assert.equal(ind.macd.warmUntil, V.PS_MACD_WARM - 1);
});

test('指標：前一天的分K只拿來暖機，結果長度只算今天，暖機根數扣掉', () => {
  const pre = flatBars(20, 90).map((b,i)=>({...b,t:`2026-10-${String(i+1).padStart(2,"0")}`})), bars = flatBars(15, 100);
  const ind = V.psIndicators(bars, pre);
  assert.equal(ind.ma[5].length, 15);
  assert.equal(ind.macd.dif.length, 15);
  assert.equal(ind.ma[20][0], (19 * 90 + 100) / 20, 'MA20 第一根就接著前一天算');
  assert.equal(ind.macd.warmUntil, V.PS_MACD_WARM - 1 - 20);
  assert.equal(ind.kd.warmUntil, 0);
});

// 直接給指標值，測規則本身
const fakeInd = (n, o = {}) => {
  const fill = (v) => Array.from({ length: n }, (_, i) => (typeof v === 'function' ? v(i) : v));
  return {
    ma: { 5: fill(o.ma5 ?? 100), 10: fill(o.ma10 ?? 99.5), 20: fill(o.ma20 ?? 99) },
    macd: { dif: fill(o.dif ?? ((i) => (i >= 22 ? 1 : -1))), dea: fill(0), warmUntil: o.macdWarm ?? 0 },
    kd: { k: fill(o.k ?? 60), d: fill(o.d ?? 50), warmUntil: 0 },
  };
};

test('買點參考：要有觸發，而且多方條件至少 3 項；附上理由', () => {
  const bars = flatBars(30);
  const r = V.psTraderPoints(bars, fakeInd(30));
  assert.equal(r.points[0].side, 'buy');
  assert.equal(r.points[0].i, 22);
  assert.equal(r.points[0].price, 100);
  assert.deepEqual(r.points[0].reasons, ['MACD 黃金交叉', '收盤在 MA20 上', 'MA5 在 MA10 上', 'MACD 多方', 'KD 多方']);
  assert.deepEqual(r.holding, { i: 22, price: 100 }, '沒賣出就是持有中');
  const two = V.psTraderPoints(bars, fakeInd(30, { ma5: 99, k: 40 }));
  assert.equal(two.points.length, 0, '只有 2 項多方條件不出買點');
  const noTrig = V.psTraderPoints(bars, fakeInd(30, { dif: 1 }));
  assert.equal(noTrig.points.length, 0, '條件都對但沒有觸發也不出');
});

test('買點參考：指標暖機中、或盤中在當天第一根之前都不出點', () => {
  const bars = flatBars(30);
  assert.equal(V.psTraderPoints(bars, fakeInd(30, { macdWarm: 25 })).points.length, 0);
  assert.equal(V.psTraderPoints(bars, fakeInd(30), { from: 23 }).points.length, 0);
  assert.equal(V.psTraderPoints(flatBars(30), fakeInd(30, { dif: (i) => (i >= 10 ? 1 : -1), ma20: (i) => (i < 19 ? null : 99) })).points.length, 0, 'MA20 未滿 20 根前不出');
  // 前面有暖機用的分K時，今天第一根（index 0 以後的任何一根）只要指標都好了就能出點，不受固定根數限制
  const early = V.psTraderPoints(flatBars(30), fakeInd(30, { dif: (i) => (i >= 3 ? 1 : -1) }), { from: 3 });
  assert.deepEqual(early.points.map((p) => p.i), [3]);
});

test('賣點參考：收盤跌破買點那根低點先出，理由只寫這一項；一買一賣輪流', () => {
  const bars = flatBars(30);
  bars[25] = { ...bars[25], close: 98.5, open: 99.5 };
  const r = V.psTraderPoints(bars, fakeInd(30));
  assert.deepEqual(r.points.map((p) => [p.side, p.i]), [['buy', 22], ['sell', 25], ['buy', 26]], '賣出後再站上 MA20 可以再買');
  assert.deepEqual(r.points[1].reasons, ['跌破買點那根低點']);
  assert.deepEqual(r.points[2].reasons.slice(0, 1), ['站上 MA20']);
  assert.ok(!r.points[2].reasons.includes('收盤在 MA20 上'), '觸發已寫站上 MA20，不重複');
  assert.equal(r.holding.i, 26);
});

test('賣點參考：形態買點碰到測量目標就記在目標價；跌破失效參考也出', () => {
  const sig = { dir: 'bull', e: 22, breakClose: 100, failRef: 99.5, target: 103 };
  const bars = flatBars(30);
  bars[24] = { ...bars[24], high: 103.5 };
  const ind = fakeInd(30, { dif: -1 });
  const r = V.psTraderPoints(bars, ind, { signals: [sig] });
  assert.equal(r.points[0].reasons[0], '形態突破');
  assert.deepEqual([r.points[1].side, r.points[1].price, r.points[1].reasons], ['sell', 103, ['到測量目標']]);
  // 形態後來失效、target 被清成 null：仍用突破價＋旗桿高度當目標
  const failedSig = { dir: 'bull', e: 22, breakClose: 100, failRef: 99.5, target: null, pole: { height: 3 } };
  const rf = V.psTraderPoints(bars, ind, { signals: [failedSig] });
  assert.deepEqual([rf.points[1].price, rf.points[1].reasons], [103, ['到測量目標']]);
  const b2 = flatBars(30);
  b2[23] = { ...b2[23], close: 99.2, open: 99.8 };
  const r2 = V.psTraderPoints(b2, ind, { signals: [sig] });
  assert.deepEqual(r2.points[1].reasons, ['跌破失效參考']);
});

test('賣點參考：轉弱觸發要配至少 2 項空方條件', () => {
  const bars = flatBars(40);
  // 22 買進；30 起 MACD 死叉，但只有 MACD 空方 1 項 → 不賣；加上 KD 空方 → 賣
  const dif = (i) => (i >= 30 ? -1 : i >= 22 ? 1 : -1);
  assert.equal(V.psTraderPoints(bars, fakeInd(40, { dif })).points.length, 1);
  const r = V.psTraderPoints(bars, fakeInd(40, { dif, k: (i) => (i >= 30 ? 40 : 60) }));
  assert.deepEqual(r.points[1].reasons, ['MACD 死亡交叉', 'KD 高檔死亡交叉', 'MACD 空方', 'KD 空方']);
});

test('完整圖範圍：預設最新幾根，有形態時延到旗桿起點前 3 根；往前翻時照使用者的位置', () => {
  assert.deepEqual(V.psFullWindow(100, 60), { from: 40, to: 99 });
  assert.deepEqual(V.psFullWindow(100, 60, { pole: { from: { i: 30 } } }), { from: 27, to: 99 });
  assert.deepEqual(V.psFullWindow(100, 60, { pole: { from: { i: 30 } } }, 80), { from: 21, to: 80 });
  assert.deepEqual(V.psFullWindow(10, 60), { from: 0, to: 9 });
});

test('完整圖座標：日K有量就有成交量層，盤中沒量就不畫；MACD／KD 可關', () => {
  const bars = flatBars(40).map((b, i) => ({ ...b, close: 100 + i * 0.5, high: 101 + i * 0.5, low: 99 + i * 0.5, open: 100 + i * 0.5 - 0.2 }));
  const ind = V.psIndicators(bars);
  const size = { w: 800, h: 600 };
  const g = V.psFullGeometry(bars, ind, { from: 0, to: 39, size, show: { macd: true, kd: true } });
  assert.deepEqual(Object.keys(g.panes), ['main', 'vol', 'macd', 'kd']);
  assert.ok(g.panes.main.bottom < g.panes.vol.top && g.panes.vol.bottom < g.panes.macd.top && g.panes.macd.bottom < g.panes.kd.top);
  assert.ok(g.panes.kd.bottom <= size.h);
  assert.equal(g.candles.length, 40);
  assert.ok(g.candles.every((c) => c.highY >= g.panes.main.top && c.lowY <= g.panes.main.bottom));
  assert.ok(g.ma.every((m) => m.d.startsWith('M')));
  assert.ok(g.macd.warmX > 0, 'MACD 暖機區有標');
  assert.equal(g.index(g.x(17)), 17, '游標位置換回 K 棒');
  const noVol = bars.map((b) => ({ ...b, volume: undefined }));
  const g2 = V.psFullGeometry(noVol, ind, { from: 0, to: 39, size, show: {} });
  assert.deepEqual(Object.keys(g2.panes), ['main']);
  assert.equal(g2.vol, undefined);
});

test('App：完整 K 線圖對話框，有週期與股票切換、指標開關、游標，買點參考／賣點參考與免責', () => {
  const ui = jsx.slice(jsx.indexOf('// <pattern-signal-ui>'), jsx.indexOf('// </pattern-signal-ui>'));
  assert.match(ui, /function PatternChartDialog\(/);
  assert.match(ui, /\{chartSymbol && <PatternChartDialog /);
  assert.match(ui, /data-technical-chart/);
  for (const w of ['完整 K 線', 'MA5', 'MA10', 'MA20', '成交量', 'MACD (12,26,9)', 'KD (9,3,3)', '買點參考', '賣點參考', '持有中', '暖機中', '盤中取樣來源未提供成交量，不補造量柱', '較早', '較新']) assert.ok(ui.includes(w), w);
  assert.match(ui, /onPeriod=\{pick\}/, '完整圖裡可切週期');
  assert.match(ui, /onSymbol=\{setChartSymbol\}/, '完整圖裡可切股票');
  assert.match(ui, /ArrowLeft/, '鍵盤可移游標');
  assert.match(ui, /aria-live/);
  assert.match(ui, /psRulesNote\(tune\?\.params\)/);
  assert.ok(jsx.includes('規則沒有證明能賺錢'), '回測結果照實寫');
  assert.doesNotMatch(ui, /停利|停損|下單|去交易/);
  assert.ok((ui.match(/(?:P|ZinfPattern)\.DISCLAIMER/g) || []).length >= 2, '小卡與完整圖都固定顯示免責');
});

test('盤中讀取：15 分K 多抓一天前的分K給指標暖機，不影響形態判斷的資料', async () => {
  const { get } = fakeGet(['2026-12-15', '2026-12-16', '2026-12-17']);
  const r = await psLoadIntraday(get, '2026-12-17', '15', '0050');
  assert.equal(r.prevDay, '2026-12-16');
  assert.deepEqual(r.older.map((o) => o.day), ['2026-12-15']);
  const r5 = await psLoadIntraday(fakeGet(['2026-12-16', '2026-12-17']).get, '2026-12-17', '5', '0050');
  assert.deepEqual(r5.older, []);
});

test('日K 買賣點重播用整段歷史的形態：多一根 K 棒不會改寫舊的買賣點', () => {
  const closes = pennant([128, 160, ...Array(18).fill(150)]);
  const a = P.analyze(toBars(closes), { lookback: Infinity });
  const b = P.analyze(toBars([...closes, 150]), { lookback: Infinity });
  assert.ok(a.signals.some((x) => x.e === BREAK_I) && b.signals.some((x) => x.e === BREAK_I), '整段歷史都留著舊的突破');
  assert.ok(!P.analyze(toBars([...closes, 150])).signals.some((x) => x.e === BREAK_I), '卡片的預設仍只看最近 20 根');
  const pts = (r) => V.psTraderPoints(r.bars, V.psIndicators(r.bars), { signals: r.signals }).points;
  const pa = pts(a), pb = pts(b);
  assert.deepEqual(pb.slice(0, pa.length).map((p) => [p.side, p.i, p.price]), pa.map((p) => [p.side, p.i, p.price]));
  assert.match(jsx, /P\.analyze\(raw, \{ dropLast, lookback: Infinity \}\)\.signals/);
});

test('除權息／分割那天的跳空不當賣點：持有中在前一根結算，當天不出買點', () => {
  const bars = flatBars(30);
  for (let i = 26; i < 30; i++) bars[i] = { ...bars[i], open: 50, high: 51, low: 49, close: 50 };
  const ind = fakeInd(30);
  const naive = V.psTraderPoints(bars, ind);
  assert.deepEqual(naive.points[1].reasons, ['跌破買點那根低點'], '沒給除權息日時會被當成跌破');
  const r = V.psTraderPoints(bars, ind, { exDays: [bars[26].t] });
  assert.deepEqual(r.points[1], { side: 'sell', i: 25, t: bars[25].t, price: 100, reasons: ['除權息前結算'] });
  assert.ok(!r.points.some((p) => p.i === 26), '除權息當天不出點');
  assert.match(jsx, /run: \{ signals: hist, from: 0, exDays: r\.exDays \|\| \[\] \}/);
  assert.match(jsx, /psTraderPoints\(res\.bars, res\.ind, \{ \.\.\.run, \.\.\.rule \}\)/);
});

test('盤中讀取：15 分K 多抓的暖機日請求失敗就不快取；真的沒資料照常快取', async () => {
  const failed = await psLoadIntraday(fakeGet(['2026-12-15', '2026-12-16', '2026-12-17'], ['2026-12-15']).get, '2026-12-17', '15', '0050');
  assert.equal(failed.prevDay, '2026-12-16');
  assert.equal(failed.complete, false);
  const none = await psLoadIntraday(fakeGet(['2026-12-16', '2026-12-17']).get, '2026-12-17', '15', '0050');
  assert.equal(none.complete, true);
});
