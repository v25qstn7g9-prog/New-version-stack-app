/* MA 5/10/20、MACD 12/26/9、台股 KD 9/3/3 的純計算。
   僅接受已收完且依時間排序的 K 棒；不補行情、不改帳本。
   EMA 以完整 SMA 種子起算，OSC = 2 × (DIF − DEA)。
   不從指標產生買賣點：買賣點參考由既有形態突破／失效事件提供。 */
(function(root){
  const mean=a=>a.reduce((s,v)=>s+v,0)/a.length;
  const valid=b=>b&&typeof b.t==='string'&&/^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?$/.test(b.t)&&
    [b.open,b.high,b.low,b.close].every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0)&&
    b.high>=b.low&&b.open>=b.low-b.high*1e-9&&b.open<=b.high+b.high*1e-9&&b.close>=b.low-b.high*1e-9&&b.close<=b.high+b.high*1e-9;
  function analyze(input,{sessionStart=0,exDays=[]}={}){
    // sessionStart intentionally does not reset indicators: prior sessions warm up averages.
    const bars=[],notes=[],series=[],ex=new Set(exDays),markers=[];
    let malformed=false;
    for(const b of Array.isArray(input)?input:[]){
      if(!valid(b)||(bars.length&&b.t<=bars[bars.length-1].t)){malformed=true;continue;}
      // 與形態核心相同的浮點容差；只夾回微小超界，保留同一根的指標索引。
      bars.push({...b,open:Math.max(b.low,Math.min(b.high,b.open)),close:Math.max(b.low,Math.min(b.high,b.close))});
    }
    if(malformed)notes.push('已略過格式無效或時間未遞增的 K 棒，未補造資料。');
    let start=0,e12=null,e26=null,dea=null,k=50,d=50,difs=[],reset=false,flat=false;
    for(let i=0;i<bars.length;i++){
      const b=bars[i],prev=bars[i-1],day=b.t.slice(0,10);
      const explicit=ex.has(i)||ex.has(b.t)||(ex.has(day)&&(!prev||prev.t.slice(0,10)!==day));
      const adjusted=prev&&[prev.adj,b.adj].every(v=>typeof v==='number'&&Number.isFinite(v)&&v>0)&&
        Math.abs((b.adj/b.close)/(prev.adj/prev.close)-1)>0.001;
      if(explicit||adjusted){start=i;e12=e26=dea=null;k=d=50;difs=[];reset=true;}
      const count=i-start+1, closes=n=>bars.slice(i-n+1,i+1).map(x=>x.close);
      const s={i,t:b.t,ma5:count>=5?mean(closes(5)):null,ma10:count>=10?mean(closes(10)):null,
        ma20:count>=20?mean(closes(20)):null,dif:null,dea:null,osc:null,k:null,d:null};
      if(count===12)e12=mean(closes(12));else if(count>12)e12+=(b.close-e12)*2/13;
      if(count===26)e26=mean(closes(26));else if(count>26)e26+=(b.close-e26)*2/27;
      if(e26!==null){
        s.dif=e12-e26;
        if(difs.length<9)difs.push(s.dif);
        if(dea===null&&difs.length===9)dea=mean(difs);
        else if(dea!==null)dea+=(s.dif-dea)*2/10;
        s.dea=dea;s.osc=dea===null?null:2*(s.dif-dea);
      }
      if(count>=9){
        const recent=bars.slice(i-8,i+1),hi=Math.max(...recent.map(x=>x.high)),lo=Math.min(...recent.map(x=>x.low));
        const rsv=hi===lo?50:100*(b.close-lo)/(hi-lo);
        if(hi===lo)flat=true;
        k=(2*k+rsv)/3;d=(2*d+k)/3;s.k=k;s.d=d;
      }
      series.push(s);
    }
    const latest=series.length?series[series.length-1]:null;
    const count=bars.length-start;
    if(count<34)notes.push('MA20 需 20 根；MACD 採 SMA 種子，DIF 需 26 根、DEA／OSC 需 34 根；KD9 需 9 根，約 20 根後較穩定。');
    if(reset)notes.push('除權息日或還原比例變動後重新暖機，避免缺口誤讀。');
    if(flat)notes.push('九根高低價區間為零時 RSV 採 50，平盤不推算方向。');
    const lines=[];
    if(latest){
      const b=bars[bars.length-1];
      lines.push(`最後收完 K 棒 ${b.t}，收盤 ${b.close}。`);
      if(latest.ma20!==null)lines.push(`收盤在 MA20 ${b.close>latest.ma20?'上方':b.close<latest.ma20?'下方':'附近'}；均線只描述已發生走勢。`);
      if(latest.osc!==null)lines.push(`MACD 柱（×2）${latest.osc>0?'為正':latest.osc<0?'為負':'為零'}；KD ${latest.k>latest.d?'K 高於 D':latest.k<latest.d?'K 低於 D':'K 與 D 相同'}，僅供觀察。`);
      else lines.push('指標尚在暖機，等待更多已收完 K 棒。');
    }else lines.push('尚無有效已收完 K 棒，等待資料。');
    return {bars,series,markers,latest,advice:{tone:'neutral',headline:'技術指標觀察',lines},notes};
  }
  root.ZinfTechnical={analyze};
})(globalThis);
