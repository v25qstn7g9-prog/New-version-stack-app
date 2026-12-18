/* 預測觸價紀錄純計算。只觀察建立後完整開始、且已收完的 K；無網路／儲存。
   觸價不是報酬率。缺棒不補造；盤中到期缺棒列 data_missing，日線無交易日曆不推測缺日。 */
(function(root){
  const MINUTE=60000,DAY=86400000,OFFSET=8*60*MINUTE;
  const list=r=>Array.isArray(r)?r.slice(-500):[];
  const finite=v=>typeof v==='number'&&Number.isFinite(v)&&v>0;
  const parse=v=>{
    if(Object.prototype.toString.call(v)==='[object Date]')return Number(v);
    if(typeof v!=='string')return NaN;
    const local=/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)?$/.test(v);
    if(local){let s=v.replace(' ','T');if(s.length===10)s+='T00:00:00';else if(s.length===16)s+=':00';return Date.parse(s+'+08:00');}
    return /(?:Z|[+-]\d{2}:\d{2})$/.test(v)?Date.parse(v):NaN;
  };
  const day=t=>new Date(t+OFFSET).toISOString().slice(0,10);
  const taipei=t=>new Date(t+OFFSET).toISOString().slice(0,19)+'+08:00';
  const time=(d,m)=>parse(d)+m*MINUTE;
  function clean(bars,period,now){
    const out=[],seen=new Set();
    for(const b of Array.isArray(bars)?bars:[]){
      if(!b||![b.open,b.high,b.low,b.close].every(finite)||b.high<b.low||b.open<b.low||b.open>b.high||b.close<b.low||b.close>b.high)continue;
      const stamp=parse(b.t);if(!Number.isFinite(stamp))continue;
      const d=day(stamp),start=period==='day'?time(d,540):stamp;
      const close=period==='day'?time(d,820):start+Number(period)*MINUTE;
      const opening=time(d,540),closing=time(d,810);
      if(period!=='day'&&(start<opening||close>closing||(start-opening)%(Number(period)*MINUTE)!==0))continue;
      if(close>now||seen.has(start))continue;
      seen.add(start);out.push({t:b.t,start,close,low:b.low,high:b.high});
    }
    return out.sort((a,b)=>a.start-b.start);
  }
  function record(records,{symbol,period,forecast,bars,now}={}){
    const prior=list(records),clock=parse(now);
    if(!Number.isFinite(clock)||!['5','15','day'].includes(period)||typeof symbol!=='string'||!symbol.trim()||!forecast||!finite(forecast.buyPrice)||!finite(forecast.sellPrice)||forecast.buyPrice>=forecast.sellPrice)return prior;
    const closed=clean(bars,period,clock),ref=closed[closed.length-1];
    if(!ref||ref.t!==forecast.asOf)return prior;
    const d=day(clock),sessionEnd=time(d,810);
    if(period!=='day'&&(day(ref.start)!==d||clock>=sessionEnd||clock-ref.close>=Number(period)*MINUTE))return prior;
    const key=`${symbol}|${period}|${forecast.asOf}`;
    if(prior.some(r=>r&&r.key===key))return prior;
    let first,deadline=null,expectedStarts=[];
    if(period==='day'){
      first=time(d,540);if(first<clock)first+=DAY;
    }else{
      const step=Number(period)*MINUTE,opening=time(d,540);
      first=opening+Math.max(0,Math.ceil((clock-opening)/step))*step;
      if(first>=sessionEnd)return prior;
      deadline=Math.min(sessionEnd,first+(period==='5'?6:4)*step);
      for(let t=first;t<deadline;t+=step)expectedStarts.push(taipei(t));
    }
    return [...prior,{key,symbol,period,asOf:forecast.asOf,source:String(forecast.source||''),
      buyPrice:forecast.buyPrice,sellPrice:forecast.sellPrice,createdAt:taipei(clock),
      firstFutureStart:taipei(first),deadline:deadline===null?null:taipei(deadline),expectedStarts,
      observed:[],buy:{status:'pending'},sell:{status:'pending'}}].slice(-500);
  }
  function evaluate(records,{symbol,period,bars,now,exDays=[]}={}){
    const clock=parse(now),prior=list(records);
    if(!Number.isFinite(clock)||!['5','15','day'].includes(period))return prior;
    const closed=clean(bars,period,clock),raw=Array.isArray(bars)?bars:[];
    const eventTime=v=>{
      if(typeof v==='number')v=raw[v]?.t;
      if(typeof v!=='string')return NaN;
      return v.length===10?time(v,540):parse(v);
    };
    const actions=(Array.isArray(exDays)?exDays:[]).map(eventTime);
    const adjusted=raw.filter(b=>b&&finite(b.adj)&&finite(b.close)&&Number.isFinite(parse(b.t))).slice().sort((a,b)=>parse(a.t)-parse(b.t));
    for(let i=1;i<adjusted.length;i++){
      const a=adjusted[i-1],b=adjusted[i];
      if(Math.abs((b.adj/b.close)/(a.adj/a.close)-1)>0.001)actions.push(eventTime(b.t));
    }
    return prior.map(r=>{
      if(!r||r.symbol!==symbol||r.period!==period||!Number.isFinite(parse(r.createdAt))||!finite(r.buyPrice)||!finite(r.sellPrice)||!Number.isFinite(parse(r.firstFutureStart)))return r;
      const first=parse(r.firstFutureStart),created=parse(r.createdAt),deadline=parse(r.deadline);
      const expected=new Set((r.expectedStarts||[]).map(parse));
      const observed=new Map();
      for(const b of [...(Array.isArray(r.observed)?r.observed:[]),...closed]){
        if(!b||!Number.isFinite(b.start)||!Number.isFinite(b.close)||!finite(b.low)||!finite(b.high)||b.high<b.low||b.start<first||b.start<created||b.close<=created||b.close>clock)continue;
        if(period!=='day'&&!expected.has(b.start))continue;
        if(!observed.has(b.start))observed.set(b.start,{t:b.t,start:b.start,close:b.close,low:b.low,high:b.high});
      }
      const all=[...observed.values()].sort((a,b)=>a.start-b.start).slice(0,period==='day'?5:6);
      const horizon=period==='day'?(all.length===5?all[4].close:Infinity):deadline;
      const events=actions.filter(t=>Number.isFinite(t)&&t>created&&t<=clock&&t<horizon);
      if(r.corporateAction&&Number.isFinite(parse(r.invalidatedAt)))events.push(parse(r.invalidatedAt));
      const cut=events.length?Math.min(...events):null;
      const sample=cut===null?all:all.filter(b=>b.start<cut&&b.close<=cut);
      const resolve=(side,price)=>{
        const old=r[side]||{status:'pending'};
        if((old.status==='hit'||old.status==='miss')&&(cut===null||parse(old.resolvedAt)<=cut))return old;
        const touch=sample.find(b=>b.low<=price&&b.high>=price);
        if(touch)return {status:'hit',resolvedAt:taipei(touch.close),reason:'建立後完整收完的 K 棒區間觸及原預測價。'};
        if(cut!==null)return {status:'data_missing',resolvedAt:taipei(cut),reason:'觀察期間遇到除權息，原名目價需重估，排除命中率分母。'};
        if(period==='day')return sample.length>=5?{status:'miss',resolvedAt:taipei(sample[4].close),reason:'五根後續完整日 K 均未觸價。'}:{status:'pending',reason:'等待五根後續完整日 K；無交易日曆，不以經過日數推測缺漏。'};
        if(Number.isFinite(deadline)&&clock>=deadline){
          const complete=[...expected].every(t=>observed.has(t));
          return {status:complete?'miss':'data_missing',resolvedAt:taipei(deadline),reason:complete?'觀察期限內完整 K 棒均未觸價。':'觀察期限已到，但必要 K 棒缺漏，排除命中率分母。'};
        }
        return {status:'pending'};
      };
      return {...r,...(cut===null?{}:{invalidatedAt:taipei(cut),corporateAction:true}),observed:sample,buy:resolve('buy',r.buyPrice),sell:resolve('sell',r.sellPrice)};
    });
  }
  function summarize(records,{symbol,period}={}){
    const blank=()=>({hit:0,miss:0,pending:0,missing:0,n:0,rate:null});
    const buy=blank(),sell=blank(),total=blank();let count=0;
    for(const r of list(records)){
      if(!r||(symbol!=null&&r.symbol!==symbol)||(period!=null&&r.period!==period))continue;
      count++;
      for(const [side,stats] of [['buy',buy],['sell',sell]]){
        const status=r[side]?.status,key=status==='data_missing'?'missing':status;
        if(['hit','miss','pending','missing'].includes(key)){stats[key]++;total[key]++;}
      }
    }
    for(const stats of [buy,sell,total]){stats.n=stats.hit+stats.miss;stats.rate=stats.n?stats.hit/stats.n*100:null;}
    return {buy,sell,total,records:count};
  }
  root.ZinfForecastAudit={record,evaluate,summarize};
})(globalThis);
