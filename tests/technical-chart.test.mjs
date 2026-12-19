import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import '../pattern-core.js';
import '../technical-core.js';
const jsx = fs.readFileSync(new URL('../src/app.jsx', import.meta.url), 'utf8');
const view = jsx.match(/\/\/ <technical-chart-view>([\s\S]*?)\/\/ <\/technical-chart-view>/)?.[1] || '';
const oldView = jsx.match(/\/\/ <pattern-view>([\s\S]*?)\/\/ <\/pattern-view>/)[1];
const context = vm.createContext({});
vm.runInContext(oldView + '\n' + view + '\nthis.api={geometry:typeof tcGeometry===\'function\'?tcGeometry:null,forecast:typeof tcForecast===\'function\'?tcForecast:null,marks:typeof tcMarks===\'function\'?tcMarks:null};', context);
const api = context.api;
const plain = v => JSON.parse(JSON.stringify(v));
const bars = (n=60) => Array.from({length:n}, (_,i) => ({t:`2026-12-${String(1+Math.floor(i/54)).padStart(2,'0')} ${String(9+Math.floor((i%54)*5/60)).padStart(2,'0')}:${String(i%12*5).padStart(2,'0')}`,open:40+i/100,high:40.2+i/100,low:39.8+i/100,close:40.05+i/100}));

test('valid candles render without a recognized flag, including indicator geometry', () => {
  assert.equal(typeof api.geometry, 'function', 'candles need an independent chart geometry');
  const b=bars(), t=globalThis.ZinfTechnical.analyze(b);
  const g=api.geometry(b,t,{width:360,mainHeight:240,count:40,offset:0,sessionStart:0});
  assert.equal(g.candles.length,40);
  assert.ok(g.candles.every(c=>c.x>=g.left&&c.x<=g.right&&c.highY<=c.lowY));
  assert.ok(g.ma5.length>1&&g.macd.length>1&&g.kd.length>1);
});

test('previous-session warmup is used by indicators but is not drawn as the current session',()=>{
  assert.ok(api.geometry);
  const b=bars(62), t=globalThis.ZinfTechnical.analyze(b);
  const g=api.geometry(b,t,{width:320,mainHeight:240,count:40,offset:0,sessionStart:54});
  assert.equal(g.from,54);assert.equal(g.candles.length,8);
  assert.ok(g.ma20.length>0,'prior candles must warm the current-session moving average');
  const small=api.geometry(b,t,{width:280,mainHeight:240,count:30,offset:0,sessionStart:54});
  assert.ok(small.right<280);
});

test('zoom and pan select real historical bars without extrapolating or negative bounds',()=>{
  assert.ok(api.geometry);
  const b=bars(100),t=globalThis.ZinfTechnical.analyze(b);
  const newest=api.geometry(b,t,{width:360,mainHeight:240,count:30,offset:0,sessionStart:0});
  const older=api.geometry(b,t,{width:360,mainHeight:240,count:30,offset:20,sessionStart:0});
  assert.equal(newest.to,99);assert.equal(older.to,79);assert.equal(older.from,50);
  const clamped=api.geometry(b,t,{width:360,mainHeight:240,count:30,offset:9999,sessionStart:0});
  assert.equal(clamped.from,0);assert.ok(clamped.to>=0);
});

test('unconfirmed forecasts are sourced only from the available range and labeled as conditions',()=>{
  assert.equal(typeof api.forecast,'function');
  const b=bars(30),f=api.forecast(b,null,[]);
  assert.equal(f.source,'range');assert.equal(f.asOf,b.at(-1).t);
  assert.equal(f.buyPrice,Math.min(...b.slice(-20).map(x=>x.low)));
  assert.equal(f.sellPrice,Math.max(...b.slice(-20).map(x=>x.high)));
  assert.match(f.buyReason,/支撐|止跌/);assert.match(f.sellReason,/壓力|轉弱/);
  assert.equal(f.confirmed,false);
  assert.equal(api.forecast(b.slice(0,5),null,[]),null);
});

test('a pattern forecast uses its own levels, not a later bar high or an invented execution',()=>{
  assert.ok(api.forecast);
  const b=bars(40),sig={dir:'bull',status:'forming',breakLevel:41,failRef:39,target:43};
  const f=api.forecast(b,sig,[]);
  assert.equal(f.buyPrice,41);assert.equal(f.sellPrice,43);assert.equal(f.riskPrice,39);
  assert.equal(f.source,'pattern');assert.equal(f.confirmed,false);
  assert.deepEqual(plain(api.marks(b,sig,[])),[],'forming is never an actual buy or sell marker');
});

test('range forecasts do not cross an ex-dividend discontinuity',()=>{
  assert.ok(api.forecast);
  const b=bars(40);
  assert.equal(api.forecast(b,null,[b[35].t]),null,'five post-event bars cannot form a forecast');
  assert.equal(api.forecast([],null,[]),null);
  const sig={dir:'bull',status:'broken',breakLevel:41,failRef:39,target:43,exCut:true};
  assert.equal(api.forecast(b,sig,[b[39].t]),null,'an expired pre-dividend pattern cannot bypass the new warmup');
});

test('constant-price axes remain finite and volume is not invented',()=>{
  assert.ok(api.geometry);
  const b=bars(40).map(x=>({...x,open:40,high:40,low:40,close:40}));
  const g=api.geometry(b,globalThis.ZinfTechnical.analyze(b),{width:280,mainHeight:240,count:40,offset:0,sessionStart:0});
  assert.ok(g.hi>g.lo&&Number.isFinite(g.candles[0].highY));
  assert.equal(g.volumeAvailable,false);
  assert.equal(api.forecast(b,null,[]),null);
});

test('a confirmed pattern failure is a historical sell reference even without an earlier breakout',()=>{
  assert.ok(api.marks);
  const b=bars(30),sig={dir:'bull',status:'failed',breakClose:null,failedDay:b[20].t};
  const m=api.marks(b,sig,[]);
  assert.equal(m.length,1);assert.equal(m[0].i,20);assert.equal(m[0].side,'sell');
  assert.equal(m[0].price,b[20].close);
});

test('15-minute MACD can warm up from multiple archived sessions',async()=>{
  const io=jsx.slice(jsx.indexOf('const psPrevWeekdays ='),jsx.indexOf('// <pattern-view>'));
  const c=vm.createContext({});vm.runInContext(io+'\nthis.load=psLoadIntraday;',c);
  const get=async url=>{const day=/date=([\d-]+)/.exec(url)[1];return {ok:true,found:true,bars:{'0056':Array.from({length:day==='2026-12-18'?3:18},(_,i)=>({time:`${String(9+Math.floor(i*15/60)).padStart(2,'0')}:${String(i%4*15).padStart(2,'0')}`}))}};};
  const data=await c.load(get,'2026-12-18','15','0056',()=>true,34);
  assert.equal(data.history.length,2,'one previous 15-minute session is too short for MACD34');
  assert.ok(data.history[0].day<data.history[1].day,'historical warmup is chronological');
  assert.equal(data.day,'2026-12-18');assert.equal(data.latest,false);
});

test('one holding with no closed current-session bars cannot display yesterday as today',()=>{
  const io=jsx.slice(jsx.indexOf('const psPrevWeekdays ='),jsx.indexOf('// <pattern-view>'));
  const c=vm.createContext({});vm.runInContext(io+'\nthis.result=typeof psIntradayResult===\'function\'?psIntradayResult:null;',c);
  assert.ok(c.result,'session assembly must be explicit per symbol');
  const row=(time)=>({time,open:40,high:41,low:39,close:40});
  const d={day:'2026-12-18',found:true,today:{'0056':[row('09:25')]},prevDay:'2026-12-17',prev:{'0056':[row('09:00'),row('09:05')]}};
  assert.equal(c.result(globalThis.ZinfPattern,d,'0056',5,'2026-12-18',568),null,'09:25 bar is still open at09:28; prior warmup is not a current session');
});

test('a supplied zero volume remains known zero rather than unavailable',()=>{
  const P=globalThis.ZinfPattern;
  const normalized=P.cleanBars(P.intradayBars([{time:'09:00',open:40,high:41,low:39,close:40,volume:0}],'2026-12-18',5,550));
  assert.equal(normalized[0].volume,0);
});

test('forecast memory ignores a stale optional remote store and serializes local writes',async()=>{
  const block=jsx.match(/\/\/ <pattern-audit-storage>([\s\S]*?)\/\/ <\/pattern-audit-storage>/)?.[1]||'';
  const data=new Map();
  const c=vm.createContext({window:{localStorage:{getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v)},storage:{get:async()=>({value:'{"records":[]}'}),set:async()=>{throw new Error('remote unavailable');}}}});
  vm.runInContext(block+'\nthis.update=typeof psAuditUpdate===\'function\'?psAuditUpdate:null;',c);
  assert.ok(c.update,'local-only forecasts need one authoritative local persistence path');
  await Promise.all(['a','b'].map(key=>c.update(async current=>({records:[...current.records,{key}]}))));
  assert.deepEqual(JSON.parse(data.get('patternForecastHistory')).records.map(x=>x.key),['a','b']);
});

test('breakouts need two consecutive closes and retire when the target or invalidation occurs',()=>{
  const evidence=vm.runInContext('tcEvidence',context);
  for(const sign of [1,-1]){
    const b=bars(13),sig={dir:sign===1?'bull':'bear',status:'broken',start:3,e:11,interval:5,breakLevel:40,boundary:40+sign*.004,failRef:40-sign,target:40+2*sign};
    b[11].close=b[12].close=40+.1*sign;
    assert.equal(evidence(b.slice(0,-1),sig).label,'待確認');
    assert.equal(api.forecast(b.slice(0,-1),sig),null);
    assert.equal(api.forecast(b,sig).source,'pattern');
    assert.equal(api.forecast(b,{...sig,reachedDay:b.at(-1).t}),null);
    assert.equal(api.forecast(b,{...sig,status:'failed'}),null);
    assert.equal(api.forecast(b,{...sig,exCut:true}),null);
    assert.equal(api.forecast(b.filter((_,i)=>i!==7),{...sig,e:10}),null);
    b[12].partial=true;
    assert.equal(api.forecast(b,sig),null);
    b[12].partial=false;b[12].close=40+.002*sign;
    assert.equal(evidence(b,sig).label,'退回旗面');
    assert.equal(api.forecast(b,sig),null);
  }
});
