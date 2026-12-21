import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { buildAutoRecord } from '../functions/auto-daily.js';
import { readAppSource } from './_app-source.mjs';
const html=readAppSource();
const ctx=vm.createContext({uid:()=> 'new-id'});
const a=html.indexOf('const isTaiwanSymbol =');
const b=html.indexOf('\n}',html.indexOf('function tradeAmountNtd(',a))+2;
vm.runInContext(html.slice(a,b)+'\nglobalThis.api={holdingShareCount,mergeLegacyUsHoldings,tradeAmountNtd,isStockSymbol};',ctx);
const {holdingShareCount,mergeLegacyUsHoldings,tradeAmountNtd,isStockSymbol}=ctx.api;
test('migration retains fractional US shares without double-counting prior trades and is idempotent',()=>{
 const trades=[{symbol:'AAPL',action:'buy',shares:3},{symbol:'AAPL',action:'sell',shares:.5}];
 const legacy=[{id:'us1',symbol:'aapl',name:'Apple',shares:1.25}];
 const merged=mergeLegacyUsHoldings([{id:'tw',symbol:'0050',initialShares:100}],legacy,trades);
 assert.equal(merged.length,2); assert.equal(holdingShareCount(merged[1],trades),1.25);
 assert.equal(holdingShareCount(merged[1],[...trades,{symbol:'AAPL',action:'buy',shares:.75}]),2);
 assert.equal(mergeLegacyUsHoldings(merged,legacy,trades).length,2);
});
test('USD trades preserve transaction FX and fees while old TWD amounts are unchanged',()=>{
 assert.equal(tradeAmountNtd({symbol:'AAPL',currency:'USD',action:'buy',shares:.5,price:200,fee:1},32),3232);
 assert.equal(tradeAmountNtd({symbol:'AAPL',currency:'USD',action:'sell',shares:.5,price:200,fee:1,tax:.1},31),3065.9);
 assert.equal(tradeAmountNtd({symbol:'0050',action:'buy',shares:10,price:100,fee:1},undefined),1001);
 assert.equal(tradeAmountNtd({symbol:'AAPL',currency:'USD',action:'buy',shares:1,price:100},undefined),null);
 assert.equal(isStockSymbol('BRK.B'),true);assert.equal(isStockSymbol('USDTWD'),false);
});
test('one mixed-market automatic record includes both markets and TWD costs',()=>{
 const portfolio={holdings:[{symbol:'0050',shares:10,costBasis:800},{symbol:'AAPL',shares:1.25,costBasis:7000}],dataset:{dailyRecords:[]}};
 const result=buildAutoRecord(portfolio,{'0050':100,AAPL:200,USDTWD:32},'2026-10-05');
 assert.equal(result.ok,true);assert.equal(result.record.valuationVersion,2);assert.equal(result.record.twValue,1000);assert.equal(result.record.usValue,8000);
 assert.equal(result.record.twCost,800);assert.equal(result.record.usCost,7000);
 assert.equal(buildAutoRecord(portfolio,{'0050':100,AAPL:200},'2026-10-05').ok,false);
});
test('US-only automatic record works, and a missing US quote blocks a partial record',()=>{
 const portfolio={holdings:[{symbol:'AAPL',shares:.5,costBasis:3000}],dataset:{dailyRecords:[]}};
 const record=buildAutoRecord(portfolio,{AAPL:200,USDTWD:32},'2026-10-05');
 assert.equal(record.record.twValue,0);assert.equal(record.record.usValue,3200);
 assert.equal(buildAutoRecord(portfolio,{USDTWD:32},'2026-10-05').ok,false);
});
test('background recording uses previous US session and current TW close in a single record',()=>{
 const c=vm.createContext({self:{}});vm.runInContext(fs.readFileSync('bg-core.js','utf8'),c);
 const tw={price:100,asOfDate:'2026-10-05T05:30:00Z'};
 const us={price:200,asOfDate:'2026-10-02T20:00:00Z'};
 const fx={price:32,asOfDate:'2026-10-05T05:30:00Z'};
 const p={holdings:[{symbol:'0050',shares:10,costBasis:800},{symbol:'AAPL',shares:1.25,costBasis:7000}]};
 const r=c.self.ZinfBg.buildRecord(p,{'0050':tw,AAPL:us,USDTWD:fx},'2026-10-05');
 assert.equal(r.ok,true);assert.equal(r.record.valuationVersion,2);assert.equal(r.record.usValue,8000);
 assert.equal(c.self.ZinfBg.buildRecord(p,{'0050':tw,AAPL:us},'2026-10-05').ok,false);
 assert.equal(c.self.ZinfBg.buildRecord(p,{'0050':tw,AAPL:{...us,asOfDate:'2026-09-01T20:00:00Z'},USDTWD:fx},'2026-10-05').ok,false);
});
function formHarness(name, form, props, extra={}) {
 const start=html.indexOf(`function ${name}(`), end=html.indexOf('  const remove =',start);
 const code=html.slice(start,end)+'  return { add, form };\n}';
 let first=true;
 const c=vm.createContext({UI_SHOW_ENGLISH:false,todayStr:()=> '2026-10-05',uid:()=> 'new-record',uiText:x=>x,useState:initial=>{const value=first?(first=false,form):initial;return[value,()=>{}];},useEffect:()=>{},useRef:v=>({current:v}),...extra});
 vm.runInContext(fs.readFileSync('ledger-core.js','utf8'),c); // Issue #90：表單送出去重用到 ZinfLedger
 vm.runInContext(html.slice(a,b),c);vm.runInContext(code,c);
 return c[name](props);
}
test('the shared US trade form writes TWD amounts without converting them again',()=>{
 let writes=0,rows=[];
 const form={date:'2026-10-05',symbol:'aapl',action:'buy',shares:'.5',price:'200',fee:'1',tax:'',note:'',fxRate:''};
 const panel=formHarness('TradesPanel',form,{usLive:{state:{fx:32}},setTrades:fn=>{writes++;rows=fn(rows);}});
 panel.add();assert.equal(writes,1);assert.equal(rows[0].symbol,'AAPL');assert.equal(rows[0].amount,101);assert.equal(rows[0].currency,'TWD');assert.equal(rows[0].fxRate,1);
 assert.equal(holdingShareCount({symbol:'AAPL',initialShares:1.25},rows),1.75);
});
test('the shared US dividend form saves net TWD income without multiplying by FX',()=>{
 let rows=[];
 const panel=formHarness('DividendsPanel',{date:'2026-10-05',symbol:'AAPL',shares:'2',perShare:'.5',fxRate:'32',withholdingTax:'.1'},{holdings:[],usLive:{state:{fx:33}},setDividends:fn=>rows=fn(rows)});
 panel.add();assert.equal(rows.length,1);assert.equal(rows[0].amount,.9);assert.equal(rows[0].nativeAmount,.9);assert.equal(rows[0].currency,'TWD');assert.equal(rows[0].fxRate,1);
});
test('past US trades entered in TWD do not require an exchange rate',()=>{
 let writes=0;
 const panel=formHarness('TradesPanel',{date:'2026-09-30',symbol:'AAPL',action:'buy',shares:'1',price:'200',fee:'',tax:'',fxRate:''},{usLive:{state:{fx:32}},setTrades:()=>writes++});
 panel.add();assert.equal(writes,1);
});
test('backup validation accepts USD transaction amounts with saved FX',()=>{
 const c=vm.createContext({UI_SHOW_ENGLISH:false,BACKUP_SCHEMA_VERSION:2,parseLocalDate:s=>new Date(s+'T00:00:00')});
 const begin=html.indexOf('function isObject('), finish=html.indexOf('\n}',html.indexOf('function inspectBackupPayload('))+2;
 vm.runInContext(html.slice(begin,finish),c);
 const payload={schemaVersion:2,data:{holdings:[{id:'a',symbol:'AAPL',initialShares:1.25,target2035:0}],dailyRecords:[],trades:[{id:'t',date:'2026-10-05',symbol:'AAPL',action:'buy',shares:.5,price:200,fee:1,tax:0,amount:3232,currency:'USD',fxRate:32}],dividends:[],planItems:[],goal:{targetAmount:100000,targetYear:2035},planSchedule:{startDate:'2026-10-05',monthlyAmount:0}}};
 const checked=c.inspectBackupPayload(payload);assert.equal(checked.ok,true);assert.equal(checked.warnings.length,0);
 payload.data.trades[0].fxRate=0;assert.equal(c.inspectBackupPayload(payload).ok,false);
});
test('a buy in the shared trade form creates the holding without a second entry',async()=>{
 let hs=[],rows=[];
 const panel=formHarness('TradesPanel',{date:'2026-10-05',symbol:'aapl',action:'buy',shares:'.5',price:'200',fee:'0',tax:'',note:'',fxRate:'32'},{holdings:[],setHoldings:fn=>hs=fn(hs),setTrades:fn=>rows=fn(rows),usLive:{state:{}}},{fetchWithTimeout:async()=>({ok:true,json:async()=>({found:true,name:'Apple Inc.'})})});
 panel.add();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(hs.length,1);assert.equal(hs[0].name,'Apple Inc.');assert.equal(holdingShareCount(hs[0],rows),.5);
});
test('mixed holdings reject old background calculations and import one compatible record',()=>{
 const start=html.indexOf('  const insertAutoRecords ='),end=html.indexOf('  useEffect(',start);
 let rows=[];const c=vm.createContext({usHoldings:[{symbol:'AAPL',shares:1}],uid:()=> 'daily-id',setDailyRecords:fn=>rows=fn(rows)});
 vm.runInContext(html.slice(start,end)+'\nthis.insert=insertAutoRecords;',c);
 const old={date:'2026-10-05',twValue:1000,usValue:0,twCost:800,usCost:0};
 c.insert([old]);assert.equal(rows.length,0);
 c.insert([{...old,usValue:8000,valuationVersion:2}]);assert.equal(rows.length,1);assert.equal(rows[0].usValue,8000);
 c.insert([{...old,usValue:8000,valuationVersion:2}]);assert.equal(rows.length,1);
});
test('automatic recording requires a recent FX quote and a recent US price',()=>{
 const start=html.indexOf('function usSnapshotCanRecord('), end=html.indexOf('\n}',start)+2;
 const c=vm.createContext({normalizeStockSymbol:s=>s.toUpperCase()});vm.runInContext(html.slice(start,end),c);
 const now=new Date('2026-10-05T15:00:00Z'), hs=[{symbol:'AAPL',shares:.5}];
 const snapshot={fx:32,fxAsOfDate:'2026-10-05T14:59:00Z',failed:[],quotes:{AAPL:{price:200,asOfDate:'2026-10-05T14:59:00Z'}}};
 assert.equal(c.usSnapshotCanRecord(hs,snapshot,now),true);
 assert.equal(c.usSnapshotCanRecord(hs,{...snapshot,fxAsOfDate:'2026-09-01T00:00:00Z'},now),false);
 assert.equal(c.usSnapshotCanRecord(hs,{...snapshot,quotes:{AAPL:{...snapshot.quotes.AAPL,intradayFresh:false}}},now),false);
});
test('the app can derive US shares on the first render with a populated portfolio',()=>{
 const begin=html.indexOf('  const [dailyRecords, setDailyRecords] = useState([]);'),end=html.indexOf('  const [dividends,',begin);
 let i=0;const seeds=[[],[{symbol:'AAPL',initialShares:.5}],[{symbol:'AAPL',action:'buy',shares:1.5}]];
 const c=vm.createContext({ready:true,showUsFields:true,useEffect:()=>{},useState:value=>[seeds[i++]??value,()=>{}],useUsLivePrices:h=>({active:h})});
 vm.runInContext(html.slice(a,b),c);
 vm.runInContext(html.slice(begin,end)+'\nthis.result=usHoldings[0].shares;',c);
 assert.equal(c.result,2);
});

test('US TWD settlements preserve fees and taxes without a second conversion',()=>{
 assert.equal(tradeAmountNtd({symbol:'VOO',action:'buy',shares:3.81853,price:22000,fee:20},32),84027.66);
 assert.equal(tradeAmountNtd({symbol:'VOO',action:'sell',shares:.5,price:22000,fee:20,tax:10},32),10970);
});
test('legacy USD values use their saved transaction FX, while TWD values remain unchanged',()=>{
 const begin=html.indexOf('function recordValueNtd('),end=html.indexOf('function tradeAmountNtd(',begin);
 assert.ok(begin>=0,'legacy history needs explicit currency conversion');
 const c=vm.createContext({});vm.runInContext(html.slice(begin,end),c);
 assert.equal(c.recordValueNtd({currency:'USD',fxRate:31},200),6200);
 assert.equal(c.recordValueNtd({currency:'TWD',fxRate:32},6200),6200);
 assert.equal(c.recordValueNtd({symbol:'AAPL'},6200),6200);
 assert.equal(c.recordValueNtd({currency:'USD'},200),null);
});
test('mixed legacy USD and new TWD trades produce TWD average cost and holding cost',()=>{
 const start=html.indexOf('  const holdingsWithShares = useMemo('),end=html.indexOf('  // 台股成本：',start);
 const c=vm.createContext({showEnglish:false,UI_SHOW_ENGLISH:false,useMemo:fn=>fn(),holdings:[{symbol:'AAPL',initialShares:0,target2035:10}],trades:[
  {symbol:'AAPL',date:'2026-10-01',action:'buy',shares:1,price:200,fee:1,currency:'USD',fxRate:32,amount:6432},
  {symbol:'AAPL',date:'2026-10-02',action:'buy',shares:1,price:6500,fee:20,currency:'TWD',fxRate:1,amount:6520}
 ]});
 vm.runInContext(html.slice(a,b),c);vm.runInContext(html.slice(start,end)+'this.rows=holdingsWithShares;',c);
 assert.equal(c.rows[0].current,2);assert.equal(c.rows[0].estCostBasis,12952);
 assert.equal(c.rows[0].avgCost,6476);assert.equal(c.rows[0].avgTradePrice,6450);
});
test('US quotes convert displayed prices to TWD but portfolio value is converted only once',()=>{
 const panel=html.indexOf('function LivePricePanel('),start=html.indexOf('  const rows = activeHoldings.map(',panel),end=html.indexOf('  const totalValue =',start);
 const c=vm.createContext({activeHoldings:[{symbol:'AAPL',current:2}],live:{},failedSymbols:[],usLive:{state:{fx:32,failed:[],quotes:{AAPL:{price:200,prevClose:190,high:210,low:180}}}}});
 vm.runInContext(html.slice(a,b),c);vm.runInContext(html.slice(start,end)+'this.rows=rows;this.display=quoteNtd;',c);
 assert.equal(c.rows[0].value,12800);assert.equal(c.display(c.rows[0],c.rows[0].price),6400);
 assert.equal(c.display(c.rows[0],c.rows[0].prevClose),6080);assert.equal(c.display(c.rows[0],c.rows[0].chg),320);
});

test('live detail: missing USD/TWD is not zero and missing Taiwan quotes cannot form an index comparison',async()=>{
 await import('../ledger-core.js');
 const panel=html.indexOf('function LivePricePanel(');
 const start=html.indexOf('  const rows = activeHoldings.map(',panel),end=html.indexOf('  const todayKeyForSpark =',start);
 const at='2026-12-21T13:30:00+08:00';
 const q=(price,prevClose)=>({price,prevClose,asOfDate:at});
 const base={
   activeHoldings:[{symbol:'0050',current:100},{symbol:'00878',current:10},{symbol:'VOO',current:1}],
   live:{'0050':q(100,99)},failedSymbols:[],
   usLive:{totalNtd:null,state:{fx:null,failed:['USD/TWD'],quotes:{VOO:q(500,490)}}},
   marketIndex:q(120,118),ledger:null,ZinfLedger:globalThis.ZinfLedger,yesterdayTwValue:12000,yesterdayUsValue:16000,
   isNonTradingDay:()=>false,taipeiDateKey:()=>'2026-12-21',todayStr:()=>'2026-12-21',
 };
 const results=(over={})=>{
   const c=vm.createContext({...base,...over});
   const calc=html.slice(html.indexOf('function quoteDayChange('),html.indexOf('function changeLabelDate('));
   vm.runInContext(html.slice(a,b)+calc+html.slice(start,end)+'this.out=[twLiveValue,usLiveValue,totalValue,vsMarketPct,rowDay?.change??null]',c);
   return Array.from(c.out);
 };
 assert.deepEqual(results(),[null,null,10000,null,null]);
 const allTw={'0050':q(100,99),'00878':q(200,190)};
 assert.deepEqual(results({live:allTw}).slice(0,3),[12000,null,12000]);
 const allUs={totalNtd:16000,state:{fx:32,failed:[],quotes:{VOO:q(500,490)}}};
 const complete=results({live:allTw,usLive:allUs});
 assert.deepEqual(complete.slice(0,3),[12000,16000,28000]);
 assert.ok(Number.isFinite(complete[3]));
 assert.equal(complete[4],520);
 const panelText=html.slice(panel,html.indexOf('function mergeUsQuoteSnapshot(',panel));
 assert.match(panelText,/\{rowDay && \(\(\) => \{/,'no comparison to a full historical value from a partial total');
});

test('live US valuation requires one valid New York market date, independently of the Taiwan date', async () => {
 await import('../ledger-core.js');
 const panel=html.indexOf('function LivePricePanel('), start=html.indexOf('  const rows = activeHoldings.map(',panel), end=html.indexOf('  const todayKeyForSpark =',start);
 const old='2026-12-17T16:00:00-05:00', usDate='2026-12-18T16:00:00-05:00', twDate='2026-12-21T13:30:00+08:00';
 const q=(asOfDate)=>({price:100,prevClose:99,asOfDate});
 const base={activeHoldings:[{symbol:'0050',current:100},{symbol:'VOO',current:1},{symbol:'QQQ',current:1}],
   live:{'0050':q(twDate)},failedSymbols:[], marketIndex:q(twDate),
   isNonTradingDay:()=>false,taipeiDateKey:()=>'2026-12-21',todayStr:()=>'2026-12-21',ZinfLedger:globalThis.ZinfLedger};
 const get=(second, ledger=null)=>{
   const c=vm.createContext({...base,ledger,usLive:{totalNtd:6400,state:{fx:32,failed:[],quotes:{VOO:q(usDate),QQQ:q(second)}}}});
   const calc=html.slice(html.indexOf('function quoteDayChange('),html.indexOf('function changeLabelDate('));
   vm.runInContext(html.slice(a,b)+calc+html.slice(start,end)+'this.out=[quoteComplete,rowDay?.change??null]',c);
   return Array.from(c.out);
 };
 assert.deepEqual(get(old),[false,null]);
 assert.deepEqual(get('invalid'),[false,null]);
 // Two UTC dates may still be the same New York date; neither is the Taiwan date.
 assert.deepEqual(get('2026-12-19T00:01:00Z'),[true,164]);
 assert.deepEqual(get(usDate,{fx:{stale:true}}),[false,null]);
});
