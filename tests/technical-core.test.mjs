import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const context = vm.createContext({});
const path = new URL('../technical-core.js', import.meta.url);
if (fs.existsSync(path)) vm.runInContext(fs.readFileSync(path, 'utf8'), context);
const analyze = (...args) => context.ZinfTechnical?.analyze(...args);
const bars = values => values.map((close, i) => ({t:`2026-${String(1+Math.floor(i/28)).padStart(2,'0')}-${String(1+i%28).padStart(2,'0')}`,open:close,high:close+1,low:close-1,close}));
const near = (a,b) => assert.ok(Math.abs(a-b)<1e-10, `${a} != ${b}`);
const wave = () => bars([...Array(40).fill(100),...Array.from({length:12},(_,i)=>99-i),...Array.from({length:30},(_,i)=>89+i*2),...Array.from({length:30},(_,i)=>145-i*3)]);

test('empty input returns neutral context without invented signals',()=>{
  const r=analyze([]);
  assert.ok(r, 'technical analysis API must exist');
  assert.equal(r.series.length,0); assert.equal(r.markers.length,0);
  assert.equal(r.latest,null); assert.equal(r.advice.tone,'neutral'); assert.ok(r.notes.length);
});
test('SMA and SMA-seeded MACD use full warmups and hand-calculated linear prices',()=>{
  const r=analyze(bars(Array.from({length:36},(_,i)=>i+10)));
  assert.equal(r.series[3].ma5,null); near(r.series[4].ma5,12);
  near(r.series[9].ma10,14.5); near(r.series[19].ma20,19.5);
  assert.equal(r.series[24].dif,null); near(r.series[25].dif,7);
  assert.equal(r.series[32].dea,null); near(r.series[33].dea,7); near(r.series[33].osc,0);
  assert.equal(r.latest.i,35); assert.equal(r.series.length,r.bars.length);
});
test('KD9 uses RSV9 followed by Taiwanese 3/3 smoothing from 50',()=>{
  const r=analyze(bars(Array.from({length:10},(_,i)=>i+10)));
  assert.equal(r.series[7].k,null); assert.equal(r.series[7].d,null);
  near(r.series[8].k,190/3); near(r.series[8].d,490/9);
  near(r.series[9].k,650/9); near(r.series[9].d,1630/27);
});
test('flat prices keep KD neutral, MACD zero, and emit no references',()=>{
  const input=bars(Array(45).fill(100)).map(b=>({...b,high:100,low:100}));
  const r=analyze(input);
  near(r.latest.k,50); near(r.latest.d,50); near(r.latest.osc,0);
  assert.equal(r.markers.length,0); assert.equal(r.advice.tone,'neutral');
  assert.ok(r.notes.some(x=>/區間|平盤/.test(x)));
});
test('technical crosses alone never invent pattern buy or sell references',()=>{
  const input=wave(), r=analyze(input);
  assert.equal(r.markers.length,0);
  assert.equal(r.advice.tone,'neutral');
  assert.ok(r.advice.lines.length);
  assert.equal(analyze(input.slice(0,30)).markers.length,0);
});
test('appending future bars cannot revise any existing indicator or reference',()=>{
  const input=wave(), full=analyze(input);
  for(let n=1;n<=input.length;n++){
    const prefix=analyze(input.slice(0,n));
    assert.deepEqual(prefix.series,full.series.slice(0,n));
    assert.deepEqual(prefix.markers,full.markers.filter(m=>m.i<n));
  }
});
test('prior-session data continues to warm indicators when sessionStart changes',()=>{
  const input=wave(), full=analyze(input), start=75, scoped=analyze(input,{sessionStart:start});
  assert.deepEqual(scoped.series,full.series);
  assert.deepEqual(scoped.markers,full.markers.filter(m=>m.i>=start));
  near(scoped.series[75].ma5,131);
});
test('ex-dividend dates and adjusted-price breaks restart warmup, blocking artificial crosses',()=>{
  const input=bars([...Array(40).fill(100),...Array(40).fill(80)]);
  const r=analyze(input,{exDays:[input[40].t]});
  assert.equal(r.series[40].ma5,null); assert.equal(r.series[40].dif,null);
  assert.equal(r.series[72].dea,null); near(r.series[73].dea,0); assert.equal(r.markers.length,0);
  const adjusted=input.map((b,i)=>({...b,adj:i<40?b.close*0.8:b.close}));
  assert.deepEqual(analyze(adjusted).series,r.series);
});
test('malformed OHLC is omitted without fabrication or input mutation',()=>{
  const good=bars([100,101]); const input=[good[0],{...good[1],high:99},good[1]];
  const before=JSON.stringify(input), r=analyze(input);
  assert.equal(r.bars.length,2); assert.equal(r.bars[1].close,101);
  assert.equal(JSON.stringify(input),before); assert.ok(r.notes.some(x=>/無效|格式/.test(x)));
});

test('MACD responds to a fresh price shock with EMA12/26 and DEA9 weights',()=>{
  const r=analyze(bars([...Array(34).fill(100),140]));
  near(r.latest.dif,1120/351); near(r.latest.dea,224/351); near(r.latest.osc,1792/351);
});

test('OHLC rounding tolerance retains pattern indices and clamps only epsilon overshoots',()=>{
  const input=bars(Array(12).fill(100));
  input[4].close=101+1e-8;input[8].open=99-1e-8;
  const r=analyze(input);
  assert.equal(r.bars.length,input.length);
  assert.deepEqual(Array.from(r.series,s=>s.t),input.map(b=>b.t));
  assert.equal(r.bars[4].close,101);assert.equal(r.bars[8].open,99);
  assert.equal(input[4].close,101+1e-8);
  for(const s of r.series)if(s.k!==null)assert.ok(s.k>=0&&s.k<=100);
  const bad=bars([100]);bad[0].close=101+1e-5;
  assert.equal(analyze(bad).bars.length,0);
});
