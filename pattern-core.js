/* 形態辨識的純計算（持股日K與盤中 15／5 分K）。瀏覽器與測試共用，沒有網路請求、不讀寫儲存、不碰帳本。
   第一階段只做三角旗與旗形（看漲／看跌）。做法是幾何規則，不是 AI 模型：
   ATR 量波動 → 找旗桿 → 旗面取已確認的轉折點兩兩配對成上下邊線 → 收斂檢查 → 收盤越線才算突破。
   看跌用「價格翻面」重用看漲的判斷：high'=-low、low'=-high、close'=-close，算完再翻回來。
   測量目標＝突破價 ± 旗桿高度；失效參考＝另一側邊線外加 0.1×ATR。只顯示，不是操作建議。 */
(function(root){
  const ATR_N=14;
  const PIVOT_N=2;           // 轉折點：左右各 2 根都比它低（高點）／高（低點）；右邊要收完才算，不會事後改口。用 3 根時 0050／0056／2330／加權兩年日K一個都抓不到，所以日線用 2
  const MIN_CONS=5;          // 旗面至少 5 根
  const MAX_CONS=30;         // 旗面最多 30 根，且不超過旗桿根數的 2 倍
  const MIN_POLE=3, MAX_POLE=15;
  const POLE_ATR=3;          // 旗桿高度至少 3×ATR(14)
  const POLE_SLOPE_ATR=0.5;  // 旗桿平均每根至少 0.5×ATR（夠陡）
  const MAX_RETRACE=0.5;     // 旗面回檔不超過旗桿一半
  const TOUCH_ATR=0.15;      // 轉折點落在線 ±0.15×ATR 內算觸碰
  const PIERCE_ATR=0.3;      // 任一轉折點或收盤穿出超過 0.3×ATR，該線淘汰
  const FLAT_ATR=0.03;       // 斜率小於每根 0.03×ATR 視為水平
  const MIN_CONVERGE=0.2;    // 三角旗收斂率至少 0.2
  const FLAG_WIDTH=0.3;      // 旗形頭尾寬度差在 30% 內算平行
  const BREAK_ATR=0.1;       // 收盤超過邊線 0.1×ATR 才算越線（擦邊不算）
  const FAIL_ATR=0.1;        // 失效參考的緩衝
  const VOL_MULT=1.5;        // 突破量 > 旗面均量 ×1.5 才算放量
  const LOOKBACK=20;         // 只回報最近 20 根內發生的事件
  const MIN_BARS=40;
  // 週期設定。日K沿用原值；盤中依小莫第二份計畫書的根數上限，旗桿另設最低漲幅（避免一兩個跳動單位就算旗桿）。
  // 盤中只認當天的形態：前一交易日的 K 只拿來暖機 ATR，旗桿起點不能早於今天第一根。
  const PROFILES={
    day:{minCons:MIN_CONS,maxCons:MAX_CONS,minPole:MIN_POLE,maxPole:MAX_POLE,minPolePct:0,lookback:LOOKBACK,minBars:MIN_BARS},
    m15:{minCons:4,maxCons:16,minPole:2,maxPole:8,minPolePct:0.006,lookback:Infinity,minBars:10},
    m5:{minCons:5,maxCons:24,minPole:3,maxPole:12,minPolePct:0.004,lookback:Infinity,minBars:20},
  };
  const SESSION_OPEN=540,SESSION_CLOSE=810;   // 09:00、13:30（之後是收盤後的平盤棒，不算）
  const INTRADAY_NOTE='盤中週期假訊號比日線更多。';
  const DISCLAIMER='形態辨識僅供觀賞，非交易訊號。歷史統計約 35% 達測量目標（Bulkowski 美股統計）。';
  const NAMES={pennant:{bull:'看漲三角旗形',bear:'看跌三角旗形'},flag:{bull:'看漲旗形',bear:'看跌旗形'}};
  const STATUS_TEXT={forming:'形成中',broken:'已突破',failed:'已失效'};

  const fin=v=>v!=null&&v!==''&&Number.isFinite(Number(v));
  const round=v=>{const a=Math.abs(v);const d=a>=1000?0:a>=100?1:2;const m=10**d;return Math.round(v*m)/m;};

  // 有效 K 棒：high／low／close 為正、high ≥ low、close 在區間內。volume、adjustedClose 有給才帶。
  function cleanBars(bars){
    const out=[];
    for(const b of Array.isArray(bars)?bars:[]){
      if(!b||typeof b!=='object'||typeof b.day!=='string')continue;
      if(![b.high,b.low,b.close].every(v=>fin(v)&&Number(v)>0))continue;
      const h=Number(b.high),l=Number(b.low),c=Number(b.close),eps=h*1e-9;
      if(!(h>=l)||c<l-eps||c>h+eps)continue;
      const o=fin(b.open)&&Number(b.open)>=l-eps&&Number(b.open)<=h+eps?Number(b.open):c;
      out.push({t:b.day,open:o,high:h,low:l,close:c,
        volume:fin(b.volume)&&Number(b.volume)>=0?Number(b.volume):null,
        ...(b.partial===true?{partial:true}:{}),
        adj:fin(b.adjustedClose)&&Number(b.adjustedClose)>0?Number(b.adjustedClose):null});
    }
    out.sort((a,b)=>a.t<b.t?-1:a.t>b.t?1:0);
    return out.filter((b,i)=>i===0||b.t!==out[i-1].t);
  }

  // 除權息日：還原收盤／收盤的比例跳動超過 0.1% 的那天（日K沒還原，除息缺口會像旗桿或跌破）
  function exDividendIdx(B){
    const out=new Set();
    for(let i=1;i<B.length;i++){
      const a=B[i-1],b=B[i];
      if(!a.adj||!b.adj)continue;
      if(Math.abs((b.adj/b.close)/(a.adj/a.close)-1)>0.001)out.add(i);
    }
    return out;
  }

  // cut：這根之前是另一個交易日，跳空不算進真實波幅（只用當根高低差）
  function atrSeries(B,cut=-1){
    const tr=B.map((b,i)=>i&&i!==cut?Math.max(b.high-b.low,Math.abs(b.high-B[i-1].close),Math.abs(b.low-B[i-1].close)):b.high-b.low);
    let sum=0;
    return tr.map((v,i)=>{sum+=v;if(i>=ATR_N)sum-=tr[i-ATR_N];return sum/Math.min(i+1,ATR_N);});
  }

  function lineThrough(a,b){
    const slope=(b[1]-a[1])/(b[0]-a[0]);
    const f=i=>a[1]+slope*(i-a[0]);
    f.slope=slope;
    return f;
  }

  // 旗面裡的已確認轉折點：右邊 N 根要在 e 之前收完；左邊最多看到 from
  function pivots(B,from,e,key,isHigh){
    const pts=[];
    for(let j=from;j+PIVOT_N<e;j++){
      let ok=true;
      for(let k=Math.max(from,j-PIVOT_N);k<=j+PIVOT_N&&ok;k++){
        if(k===j)continue;
        if(isHigh?B[k][key]>B[j][key]:B[k][key]<B[j][key])ok=false;
      }
      if(ok)pts.push([j,B[j][key]]);
    }
    return pts;
  }

  // 轉折點兩兩配對，選觸碰最多、偏差最小、沒被穿出的線。upper=true 時「穿出」是在線上方。
  function bestLine(pts,closes,upper,a){
    let best=null;
    for(let x=0;x<pts.length;x++)for(let y=x+1;y<pts.length;y++){
      const f=lineThrough(pts[x],pts[y]);
      let touch=0,dev=0,bad=false;
      for(const [i,v] of pts){
        const d=upper?v-f(i):f(i)-v;
        if(d>PIERCE_ATR*a){bad=true;break;}
        if(Math.abs(d)<=TOUCH_ATR*a)touch++;
        dev+=Math.abs(d);
      }
      if(bad)continue;
      for(const [i,c] of closes){
        if((upper?c-f(i):f(i)-c)>PIERCE_ATR*a){bad=true;break;}
      }
      if(bad)continue;
      if(!best||touch>best.touch||(touch===best.touch&&dev<best.dev))best={f,touch,dev};
    }
    return best;
  }

  // 看漲版，e 是「事件那根」。e<n：收盤越過上線＝突破、跌破下線＝失效、旗面到上限還沒突破＝逾時失效。
  // e===n：最後一根仍在旗面內＝形成中。
  function flagAt(B,atr,ex,e,cfg,start){
    const n=B.length;
    let best=null;
    for(let L=cfg.minCons;L<=cfg.maxCons;L++){
      const p=e-L;
      if(p-cfg.minPole<start)break;
      let top=true;
      for(let i=p+1;i<e;i++)if(B[i].high>B[p].high){top=false;break;}
      if(!top)continue;
      let s=-1;
      for(let i=Math.max(start,p-cfg.maxPole);i<=p-cfg.minPole;i++)if(s<0||B[i].low<B[s].low)s=i;
      let lowest=true;
      for(let i=s+1;i<=p;i++)if(B[i].low<B[s].low){lowest=false;break;}
      if(!lowest)continue;
      const cap=Math.min(cfg.maxCons,2*(p-s));
      if(L>cap)continue;
      let crossEx=false;
      for(let i=s+1;i<=Math.min(e,n-1);i++)if(ex.has(i)){crossEx=true;break;}
      if(crossEx)continue;
      const a=atr[Math.max(s,Math.min(ATR_N-1,n-1))];
      const pole=B[p].high-B[s].low;
      if(!(a>0)||pole<POLE_ATR*a||pole/(p-s)<POLE_SLOPE_ATR*a||pole<cfg.minPolePct*Math.abs(B[s].low))continue;
      const ta=Math.max(a,atr[e-1]);
      const hs=pivots(B,p,e,'high',true),ls=pivots(B,p+1,e,'low',false);
      if(hs.length<2||ls.length<2)continue;
      const closes=[];
      for(let i=p+1;i<e;i++)closes.push([i,B[i].close]);
      const U=bestLine(hs,closes,true,ta),D=bestLine(ls,closes,false,ta);
      if(!U||!D)continue;
      const up=U.f,dn=D.f;
      let lo=Infinity;
      for(let i=p+1;i<e;i++)lo=Math.min(lo,B[i].low);
      if(B[p].high-lo>MAX_RETRACE*pole)continue;
      const w0=up(p+1)-dn(p+1),w1=up(e-1)-dn(e-1);
      if(!(w0>0&&w1>0))continue;
      const flat=FLAT_ATR*ta,conv=1-w1/w0;
      const opposite=(up.slope<-flat&&dn.slope>flat)||(Math.abs(up.slope)<=flat&&dn.slope>flat)||(up.slope<-flat&&Math.abs(dn.slope)<=flat);
      let type=null;
      if(opposite&&conv>=MIN_CONVERGE)type='pennant';
      else if(Math.abs(conv)<=FLAG_WIDTH&&up.slope<=flat&&dn.slope<=flat&&(up.slope+dn.slope)/2<-flat/2)type='flag';
      if(!type)continue;
      let event;
      if(e>=n)event='forming';
      else{
        const c=B[e].close;
        if(c>up(e)+BREAK_ATR*atr[e-1])event='broken';
        else if(c<dn(e)-BREAK_ATR*atr[e-1])event='failed';
        else if(L===cap)event='timeout';
        else continue;
      }
      const score=pole/a+(U.touch+D.touch)*0.1;
      if(best&&best.score>=score)continue;
      best={type,score,s,p,e,L,pole,up,dn,event,conv};
    }
    return best;
  }

  function detectBull(B,atr,ex,cfg,start){
    const n=B.length,out=[],seen=new Set();
    for(let e=Math.max(start+cfg.minCons+cfg.minPole,n-cfg.lookback);e<=n;e++){
      const f=flagAt(B,atr,ex,e,cfg,start);
      if(!f||seen.has(f.p))continue;   // 同一個旗桿頂只留最早的事件
      seen.add(f.p);
      out.push(f);
    }
    return out;
  }

  // 突破後：收盤跌破失效參考＝已失效（假突破）；碰到測量目標記日期（狀態仍是已突破）；遇到除權息就不再往後判斷
  function afterBreak(B,ex,f,target,failRef){
    let reached=null;
    for(let i=f.e+1;i<B.length;i++){
      if(ex.has(i))return {status:'broken',reached,exCut:true};
      if(B[i].close<failRef)return {status:'failed',reached,failedAt:i};
      if(reached==null&&B[i].high>=target)reached=i;
    }
    return {status:'broken',reached};
  }

  function volumeTag(B,f){
    const v=B[f.e].volume;
    let sum=0,k=0;
    for(let i=f.p+1;i<f.e;i++)if(B[i].volume){sum+=B[i].volume;k++;}
    if(!v||k<3)return null;
    return v>VOL_MULT*sum/k?'放量突破':'量能未確認';
  }

  const flipBars=B=>B.map(b=>({...b,open:-b.open,high:-b.low,low:-b.high,close:-b.close}));

  const label=t=>typeof t==='string'&&t.includes(' ')?t.slice(t.indexOf(' ')+1):t;
  function describe(sig){
    const f=v=>round(v).toLocaleString('en-US');
    const bull=sig.dir==='bull';
    const shape=`旗桿 ${label(sig.pole.from.t)} ${f(sig.pole.from.price)} 到 ${label(sig.pole.to.t)} ${f(sig.pole.to.price)}（${sig.pole.bars} 根、${f(sig.pole.height)}），之後旗面整理 ${sig.consBars} 根${sig.type==='pennant'?'，上下邊線收斂':`，沿著反向通道小幅${bull?'回檔':'反彈'}`}`;
    const side=bull?'上邊線':'下邊線';
    if(sig.status==='forming')return {title:`${sig.name}形成中`,body:`${shape}。收盤${bull?'站上':'跌破'} ${f(sig.breakLevel)}（${side}）才算突破；測量目標約 ${f(sig.target)}，失效參考 ${f(sig.failRef)}。`};
    if(sig.status==='failed'){
      const why=sig.failReason==='timeout'?`旗面整理到上限仍未突破，${label(sig.failedDay)} 視為逾時`:`${label(sig.failedDay)} 收盤${bull?'跌破':'站上'}失效參考`;
      return {title:`${sig.name}已失效`,body:`${shape}。${why}，不再顯示測量目標。`};
    }
    const reached=sig.reachedDay?`${label(sig.reachedDay)} 已碰到測量目標。`:'';
    const exNote=sig.exCut?'之後遇到除權息，結果不再往後判斷。':'';
    return {title:`${sig.name}已突破`,body:`${shape}。${label(sig.day)} 收盤 ${f(sig.breakClose)} ${bull?'站上':'跌破'}${side} ${f(sig.breakLevel)}${sig.volume?`（${sig.volume}）`:''}。測量目標 ${f(sig.target)}，失效參考 ${f(sig.failRef)}。${reached}${exNote}`};
  }

  // 主函式：回傳最近 20 根內的形態事件（新到舊），每個都有狀態、旗桿、邊線、測量目標、失效參考與說明
  // opts.profile：'day'（預設）、'm15'、'm5'。盤中要給 opts.sessionDay（YYYY-MM-DD）：形態只從這天第一根起算。
  function analyze(bars,opts={}){
    const base=PROFILES[opts.profile]||PROFILES.day;
    // lookback 可覆寫：買賣點重播要整段歷史的形態事件，卡片仍只看最近幾根
    const cfg=opts.lookback!=null?{...base,lookback:opts.lookback}:base;
    let B=cleanBars(bars);
    if(opts.dropLast&&B.length)B=B.slice(0,-1);
    const minBars=fin(opts.minBars)?Number(opts.minBars):cfg.minBars;
    let start=0;
    if(opts.sessionDay){
      start=B.findIndex(b=>b.t>=opts.sessionDay);
      if(start<0)return {ok:false,reason:'今日尚無盤中資料',signals:[],bars:B};
    }
    if(B.length<minBars)return {ok:false,reason:`K 棒不足 ${minBars} 根（目前 ${B.length} 根）`,signals:[],bars:B};
    const atr=atrSeries(B,opts.sessionDay?start:-1),ex=exDividendIdx(B);
    const signals=[];
    for(const dir of ['bull','bear']){
      const src=dir==='bull'?B:flipBars(B);
      const sg=dir==='bull'?1:-1;
      for(const f of detectBull(src,atr,ex,cfg,start)){
        const forming=f.event==='forming';
        const at=Math.min(f.e,B.length-1);
        const breakLevel=f.up(f.e);
        const failRef=f.dn(f.e)-FAIL_ATR*atr[f.e-1];
        const target=(forming?breakLevel:src[f.e].close)+f.pole;
        let status=forming?'forming':f.event==='broken'?'broken':'failed';
        let res={};
        if(status==='broken'){res=afterBreak(src,ex,f,target,failRef);status=res.status;}
        const pts=a=>a.map(q=>({i:q.i,t:B[Math.min(q.i,B.length-1)].t,price:round(sg*q.price)}));
        const upper=[{i:f.p,price:f.up(f.p)},{i:f.e,price:f.up(f.e)}];
        const lower=[{i:f.p+1,price:f.dn(f.p+1)},{i:f.e,price:f.dn(f.e)}];
        const sig={type:f.type,dir,name:NAMES[f.type][dir],status,statusText:STATUS_TEXT[status],
          e:f.e,start:f.s,consBars:f.L,converge:Math.round(f.conv*100)/100,
          pole:{from:{i:f.s,t:B[f.s].t,price:round(sg*src[f.s].low)},to:{i:f.p,t:B[f.p].t,price:round(sg*src[f.p].high)},height:round(f.pole),bars:f.p-f.s},
          lines:dir==='bull'?{upper:pts(upper),lower:pts(lower)}:{upper:pts(lower),lower:pts(upper)},
          breakLevel:round(sg*breakLevel),
          boundary:sg*breakLevel, interval:opts.profile==="m5"?5:opts.profile==="m15"?15:null,
          breakClose:f.event==='broken'?round(sg*src[f.e].close):null,
          target:status==='failed'?null:round(sg*target),
          failRef:round(sg*failRef),
          day:forming?null:B[at].t,
          volume:f.event==='broken'?volumeTag(B,f):null,
          reachedDay:res.reached!=null?B[res.reached].t:null,
          failedDay:res.failedAt!=null?B[res.failedAt].t:(f.event==='failed'||f.event==='timeout')?B[at].t:null,
          failReason:f.event==='timeout'?'timeout':status==='failed'?'close':null,
          exCut:!!res.exCut};
        sig.text=describe(sig);
        signals.push(sig);
      }
    }
    signals.sort((x,y)=>(y.e-x.e)||(x.dir==='bull'?-1:1));
    return {ok:true,signals,bars:B,last:B[B.length-1],exDays:[...ex].map(i=>B[i].t),sessionStart:start};
  }

  const toMinute=t=>{const m=/^(\d{2}):(\d{2})$/.exec(String(t||''));return m?Number(m[1])*60+Number(m[2]):null;};
  // /intraday-bars 的分 K → analyze 吃的格式（day 帶日期與時間）。
  // 只留 09:00–13:30 內「已收完」的棒：棒的結束時間要 ≤ 13:30；有給 nowMinute（今天）時也要 ≤ 現在，最後一根沒收完不算。
  function intradayBars(rows,date,interval,nowMinute){
    const end=fin(nowMinute)?Math.min(SESSION_CLOSE,Number(nowMinute)):SESSION_CLOSE;
    const out=[];
    for(const b of Array.isArray(rows)?rows:[]){
      const m=toMinute(b&&b.time);
      if(m==null||m<SESSION_OPEN||m+interval>end)continue;
      out.push({day:`${date} ${b.time}`,open:b.open,high:b.high,low:b.low,close:b.close,
        ...(fin(b.minutes)&&Number(b.minutes)<interval?{partial:true}:{}),
        ...(fin(b.volume)&&Number(b.volume)>=0?{volume:Number(b.volume)}:{})});
    }
    return out;
  }

  root.ZinfPattern={ATR_N,PIVOT_N,MIN_BARS,LOOKBACK,PROFILES,NAMES,STATUS_TEXT,DISCLAIMER,INTRADAY_NOTE,cleanBars,atrSeries,exDividendIdx,analyze,intradayBars};
})(globalThis);
