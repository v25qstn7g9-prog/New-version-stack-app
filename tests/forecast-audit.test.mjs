import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const ctx=vm.createContext({}), file=new URL('../forecast-audit.js',import.meta.url);
if(fs.existsSync(file))vm.runInContext(fs.readFileSync(file,'utf8'),ctx);
const A=new Proxy({}, {get:(_,name)=>(...args)=>ctx.ZinfForecastAudit?.[name](...args)});
const day='2026-12-18';
const at=(time,date=day)=>`${date}T${time}:00+08:00`;
const bar=(time,low=99,high=101,date=day)=>({t:`${date} ${time}`,open:100,high,low,close:100});
const ref=bar('09:20');
const args=(extra={})=>({symbol:'0050',period:'5',forecast:{buyPrice:95,sellPrice:105,source:'range',asOf:ref.t},bars:[ref],now:at('09:28'),...extra});
const plain=x=>JSON.parse(JSON.stringify(x));
const create=extra=>A.record([],args(extra));
const evaluate=(r,bars,now='10:00',period='5')=>A.evaluate(r,{symbol:'0050',period,bars,now:at(now)});

test('a valid completed reference creates pending audit with frozen forecast and session deadline',()=>{
  const r=create(); assert.ok(r,'audit API required');assert.equal(r.length,1);
  assert.equal(r[0].buy.status,'pending');assert.equal(r[0].sell.status,'pending');
  assert.equal(r[0].firstFutureStart,at('09:30'));assert.equal(r[0].deadline,at('10:00'));
  assert.equal(r[0].createdAt,at('09:28'));assert.equal(r[0].buyPrice,95);
});
test('first forecast per reference wins; reopen and JSON restart never overwrite original prices or timestamps',()=>{
  const r=create(),saved=JSON.stringify(r);
  const again=A.record(JSON.parse(saved),args({forecast:{buyPrice:90,sellPrice:110,source:'changed',asOf:ref.t},now:at('09:29')}));
  assert.deepEqual(plain(again),JSON.parse(saved));assert.equal(JSON.stringify(r),saved);
});
test('invalid, stale, incomplete, future, or post-session references do not backfill records',()=>{
  for(const extra of [
    {forecast:{buyPrice:110,sellPrice:95,asOf:ref.t}},
    {forecast:{buyPrice:NaN,sellPrice:105,asOf:ref.t}},
    {bars:[]}, {now:at('10:04')}, {now:at('09:24')}, {now:at('13:30')},
    {now:at('09:28','2026-12-21')},
    {forecast:{buyPrice:95,sellPrice:105,asOf:`${day} 09:30`},bars:[bar('09:30')]}
  ])assert.equal(create(extra).length,0);
});
test('reference and partially elapsed next candle cannot claim precreation high/low as hits',()=>{
  const r=create(),result=evaluate(r,[bar('09:20',90,110),bar('09:25',90,110)],'09:31');
  assert.equal(result[0].buy.status,'pending');assert.equal(result[0].sell.status,'pending');
  assert.equal(evaluate(r,[bar('09:30',90,110)],'09:34')[0].buy.status,'pending');
});
test('touches resolve buy and sell independently only after full future candle closes',()=>{
  const r=create(),before=JSON.stringify(r);
  const one=evaluate(r,[bar('09:30',94,102)],'09:35');
  assert.equal(one[0].buy.status,'hit');assert.equal(one[0].sell.status,'pending');
  const two=evaluate(JSON.parse(JSON.stringify(one)),[bar('09:35',99,106)],'09:40');
  assert.equal(two[0].sell.status,'hit');assert.deepEqual(plain(two[0].buy),plain(one[0].buy));
  assert.equal(JSON.stringify(r),before);
  assert.equal(A.summarize(two).buy.rate,100);
});
test('deadline with complete untouched bars resolves miss; absent candles are excluded as data_missing',()=>{
  const six=['09:30','09:35','09:40','09:45','09:50','09:55'].map(t=>bar(t));
  const miss=evaluate(create(),six);
  assert.equal(miss[0].buy.status,'miss');assert.equal(miss[0].sell.status,'miss');
  const missing=evaluate(create(),six.slice(1));assert.equal(missing[0].buy.status,'data_missing');
  const stats=A.summarize([...miss,...missing]);
  assert.equal(stats.buy.n,1);assert.equal(stats.buy.miss,1);assert.equal(stats.buy.missing,1);assert.equal(stats.buy.rate,0);
});
test('actual touch proves hit despite another missing bar; gap-through without a touch is not hit',()=>{
  const hit=evaluate(create(),[bar('09:35',94,106)]);assert.equal(hit[0].buy.status,'hit');
  const gap={t:`${day} 09:30`,open:90,close:91,low:89,high:92};
  assert.equal(evaluate(create(),[gap])[0].buy.status,'data_missing');
});
test('session cap reduces expected horizon and 15-minute audit remains separate',()=>{
  const r=create({bars:[bar('13:15')],forecast:{buyPrice:95,sellPrice:105,asOf:`${day} 13:15`},now:at('13:23')});
  assert.equal(r[0].deadline,at('13:30'));
  assert.equal(evaluate(r,[bar('13:25')],'13:30')[0].buy.status,'miss');
  const m15=create({period:'15',bars:[bar('09:00')],forecast:{buyPrice:95,sellPrice:105,asOf:`${day} 09:00`}});
  assert.equal(m15[0].firstFutureStart,at('09:30'));assert.equal(m15[0].deadline,at('10:30'));
  assert.equal(evaluate(m15,[bar('09:30',90,110)],'09:45','5')[0].buy.status,'pending');
});
test('daily audit excludes creation-day highs and resolves only after five observed future completed daily bars',()=>{
  const dbar=(d,low=99,high=101)=>({t:d,open:100,close:100,low,high});
  const r=create({period:'day',bars:[dbar(day)],forecast:{buyPrice:95,sellPrice:105,asOf:day},now:at('14:00')});
  assert.equal(r.length,1);
  const evalDay=(b,now)=>A.evaluate(r,{symbol:'0050',period:'day',bars:b,now});
  assert.equal(evalDay([dbar(day,90,110)],at('14:30'))[0].buy.status,'pending');
  const dates=['2026-12-21','2026-12-22','2026-12-23','2026-12-24','2026-12-28'];
  assert.equal(evalDay(dates.map(dbar),at('13:39','2026-12-28'))[0].buy.status,'pending');
  const done=evalDay(dates.map(d=>dbar(d)),at('13:40','2026-12-28'));
  assert.equal(done[0].buy.status,'miss');
  assert.equal(evalDay([],at('14:00','2027-02-01'))[0].buy.status,'pending');
  assert.equal(create({period:'day',bars:[dbar(day)],forecast:{buyPrice:95,sellPrice:105,asOf:day},now:at('13:39')}).length,0);
});
test('summary filters symbol and timeframe and keeps unresolved samples outside rate denominator',()=>{
  const r=create(),stats=A.summarize(r,{symbol:'2330'});
  assert.equal(stats.buy.n,0);assert.equal(stats.buy.rate,null);assert.equal(stats.total.pending,0);
  const all=A.summarize(r);assert.equal(all.buy.pending,1);assert.equal(all.total.pending,2);
});
test('history is capped to latest 500 original forecasts',()=>{
  let r=[];
  for(let i=0;i<503;i++)r=A.record(r,args({symbol:String(i)}));
  assert.equal(r.length,500);assert.equal(r[0].symbol,'3');assert.equal(r.at(-1).symbol,'502');
});

test('timezone-free wall times are interpreted explicitly as Taipei and Date inputs remain deterministic',()=>{
  assert.equal(create({now:`${day}T09:28:00`})[0].createdAt,at('09:28'));
  assert.equal(create({now:new Date(at('09:28'))})[0].createdAt,at('09:28'));
});
test('an exact future candle boundary is eligible but an elapsed second excludes that candle',()=>{
  const fresh = {bars:[bar('09:25')],forecast:{buyPrice:95,sellPrice:105,asOf:day+' 09:25'}};
  assert.equal(create({...fresh,now:at('09:30')})[0].firstFutureStart,at('09:30'));
  assert.equal(create({...fresh,now:`${day}T09:30:01+08:00`})[0].firstFutureStart,at('09:35'));
});
test('unknown missing bars can resolve on actual late-arriving evidence without rewriting original forecast',()=>{
  const r=evaluate(create(),[]),original=r[0].createdAt;
  assert.equal(r[0].buy.status,'data_missing');
  const later=evaluate(JSON.parse(JSON.stringify(r)),[bar('09:35',94,106)],'10:05');
  assert.equal(later[0].buy.status,'hit');assert.equal(later[0].createdAt,original);assert.equal(later[0].buyPrice,95);
});
test('retained closed-bar evidence survives rolling inputs and JSON restart',()=>{
  const six=['09:30','09:35','09:40','09:45','09:50','09:55'];let r=create();
  for(let i=0;i<six.length;i++)r=evaluate(JSON.parse(JSON.stringify(r)),[bar(six[i])],i===5?'10:00':six[i+1]);
  assert.equal(r[0].buy.status,'miss');assert.equal(r[0].observed.length,6);
});

test('daily ex-dividend touch invalidates unresolved sides without counting the nominal price drop',()=>{
  const ref={t:'2026-12-17',open:100,close:100,low:99,high:101};
  let r=create({period:'day',forecast:{buyPrice:95,sellPrice:105,asOf:ref.t},bars:[ref],now:'2026-12-17T14:00:00+08:00'});
  const exBar={t:day,open:95,close:95,low:94,high:96};
  r=A.evaluate(r,{symbol:'0050',period:'day',bars:[ref,exBar],exDays:[day],now:at('14:00')});
  assert.equal(r[0].buy.status,'data_missing');assert.equal(r[0].sell.status,'data_missing');
  assert.equal(r[0].corporateAction,true);assert.ok(r[0].invalidatedAt);assert.match(r[0].buy.reason,/除權息/);
  const later=A.evaluate(JSON.parse(JSON.stringify(r)),{symbol:'0050',period:'day',bars:[exBar],now:at('14:00','2026-12-21')});
  assert.equal(later[0].buy.status,'data_missing');assert.equal(A.summarize(later).buy.n,0);
});
test('pre-action hits survive both prior evaluation and a same-run corporate action',()=>{
  let r=create();
  const pre=bar('09:30',94,101),ex=bar('09:35',94,106);
  const opts={symbol:'0050',period:'5',bars:[pre,ex],exDays:[ex.t],now:at('09:40')};
  const one=A.evaluate(r,opts);
  assert.equal(one[0].buy.status,'hit');assert.equal(one[0].sell.status,'data_missing');
  r=evaluate(r,[pre],'09:35');const saved=JSON.stringify(r[0].buy);
  assert.equal(JSON.stringify(A.evaluate(r,opts)[0].buy),saved);
});
test('adjusted-price ratio breaks invalidate while events after the observation horizon do not',()=>{
  const first={...bar('09:30'),adj:80},ex={...bar('09:35',94,106),adj:100};
  const adjusted=A.evaluate(create(),{symbol:'0050',period:'5',bars:[first,ex],now:at('09:40')});
  assert.equal(adjusted[0].buy.status,'data_missing');assert.equal(adjusted[0].corporateAction,true);
  const six=['09:30','09:35','09:40','09:45','09:50','09:55'].map(t=>bar(t));
  const after=A.evaluate(create(),{symbol:'0050',period:'5',bars:six,exDays:[`${day} 10:00`],now:at('10:05')});
  assert.equal(after[0].buy.status,'miss');assert.notEqual(after[0].corporateAction,true);
});

test('corporate action indices use input bars and future events never invalidate prematurely',()=>{
  const rows=[bar('09:30'),bar('09:35',94,106)];
  const byIndex=A.evaluate(create(),{symbol:'0050',period:'5',bars:rows,exDays:[1],now:at('09:40')});
  assert.equal(byIndex[0].buy.status,'data_missing');
  const future=A.evaluate(create(),{symbol:'0050',period:'5',bars:[rows[0]],exDays:[rows[1].t],now:at('09:34')});
  assert.equal(future[0].buy.status,'pending');assert.notEqual(future[0].corporateAction,true);
});
