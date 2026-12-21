// Same local-space relief and projection as tw-paper-trader V102.
// Kept local to avoid cross-origin requests with private holdings.
(() => {
function offset(price,base) {
  return Math.max(-21,Math.min(28,(price/base-1)*320));
}

// Stable symbol sites keep the whole portfolio in place when focus changes.
function profile(rows, points) {
  const bands = [];
  const used = new Set([349,238,939,809,441,675,845,248]);
  function nearest(x,y,z) {
    let best = Infinity, index;
    for (let i=0;i<points.length;i++) {
      const p = points[i];
      const d = (x-p[0])**2+(y-p[1])**2+(z-p[2])**2;
      if (d < best && !used.has(i)) { index=i; best=d; }
    }
    // Very large portfolios may share a sample with another symbol.
    if(index==null) {
      used.clear();
      return nearest(x,y,z);
    }
    used.add(index);
    return index;
  }
  // Golden-angle spiral on a sphere. Keep the order independent of focus,
  // quote value and portfolio weight so changing selection cannot move a peak.
  const count = rows.filter(r=>!r.index).length;
  let slot = 0;
  for (const row of rows) {
    const values = [0,...[row.low,row.price,row.high].map(v=>v>0 && row.base>0 ? offset(v,row.base) : 0),0];
    const i = row.index ? -1 : slot++;
    const lon = row.index ? -.72 : .66+i*2.399963;
    const lat = row.index ? .32 : Math.asin(.92*((2*i+1)/count-1));
    const sites = [1,0,-1].map(sign=>{
      const t = lat+sign*.25, a = lon-sign*.18;
      return nearest(Math.sin(a)*Math.cos(t),Math.sin(t),Math.cos(a)*Math.cos(t));
    });
    bands.push({sites,values,row});
  }
  return bands;
}

// Spread each sample across its neighbourhood only once per quote snapshot.
// Pin the centres after blending so the guide tips always show exact offsets.
function relief(bands,points) {
  const heights = new Float32Array(points.length);
  const weights = new Float32Array(points.length);
  for (const band of bands) band.sites?.forEach((site,j)=>{
    const [x,y,z] = points[site];
    for(let i=0;i<points.length;i++) {
      const p = points[i];
      const d = (x-p[0])**2+(y-p[1])**2+(z-p[2])**2;
      if (d>=.12) continue;
      const w = (1-d/.12)**3;
      heights[i] += w*band.values[j+1];
      weights[i] += w;
    }
  });
  for(let i=0;i<heights.length;i++) heights[i] /= Math.max(1,weights[i]);
  for(const band of bands) band.sites?.forEach((site,j)=>{ heights[site]=band.values[j+1]; });
  return heights;
}

function project(node,point,height,c,s) {
  const [x,y,z] = point, r = 72+height;
  node[0] = (x*c-z*s)*r;
  node[1] = y*r;
  node[2] = x*s+z*c;
}
function hitStock(hits,x,y,radius) {
  let best=Infinity, symbol=null;
  for(const p of hits) {
    const distance=Math.hypot(p.x-x,p.y-y);
    const score=distance+(p.depth<0?3:0);
    if(distance<=radius && score<best) { best=score; symbol=p.symbol; }
  }
  return symbol;
}

window.mountHoldingPlanet = function (canvas,focusStock) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return {update(){}, destroy(){}};
  const tau = Math.PI*2;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const points = Array.from({length:1200}, (_,i) => {
    const y = (i+.5)/600-1, r = Math.sqrt(1-y*y), a = i*2.399963;
    return [r*Math.cos(a),y,r*Math.sin(a)];
  });
  const vertices = points.map(()=>({edges:[],node:[]}));
  points.forEach(([x,y,z],i) => {
    for (let j=Math.max(0,i-72);j<i;j++) {
      const [a,b,c] = points[j];
      if ((x-a)**2+(y-b)**2+(z-c)**2 < .118**2) vertices[i].edges.push(vertices[j]);
    }
  });
  let heights, prior, terrain=[];
  const halo = document.createElement("canvas");
  halo.width = halo.height = 64;
  const brush = halo.getContext("2d");
  const grad = brush.createRadialGradient(32,32,0,32,32,32);
  grad.addColorStop(0,"white");
  grad.addColorStop(.2,"#b2efffcc");
  grad.addColorStop(1,"#388eff00");
  brush.fillStyle = grad;
  brush.fillRect(0,0,64,64);
  function glow(x,y,r) { ctx.drawImage(halo,x-r,y-r,r*2,r*2); }
  function arc(r,color,start=0,end=tau) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(0,0,r,start,end);
    ctx.stroke();
  }
  let visible=false, frame, last, time=0, quote, marks=[], started=0;
  const traces=window.createTraceMap(canvas,focusStock);
  const hits=[];
  const bursts=new Map();
  function pick(event) {
    const rect=canvas.getBoundingClientRect(), k=400/rect.width;
    const id=hitStock(hits,(event.clientX-rect.left)*k-200,(event.clientY-rect.top-rect.height/2)*k,22*k);
    if(id)focusStock(id);
  }
  canvas.addEventListener("click",pick);
  function draw() {
    const scale = canvas.width/400;
    ctx.setTransform(scale,0,0,scale,canvas.width/2,canvas.height/2);
    ctx.clearRect(-200,-130,400,260);
    for (let i=0;i<148;i++) {
      ctx.fillStyle = i%3 ? "#789cc833" : "#9cccff88";
      ctx.fillRect(195*Math.sin(i*73),125*Math.cos(i*191),1,1);
    }
    ctx.lineWidth=.75;
    arc(118,"#7396c62e");
    for (let i=0;i<96;i++) arc(116,i%8 ? "#abc8ed55" : "#e0f5ff",i*tau/96,i*tau/96+.009);
    const progress = Math.min(1,(time-started)/.68);
    const blend = (1-progress)**3;
    const dense=terrain.length>60;
    hits.length=0;
    const drawRing=(front,tilt,radius,rate,color)=>{
      if(!Number.isFinite(rate))return;
      ctx.save();
      ctx.rotate(tilt);
      ctx.scale(1,.19);
      ctx.lineWidth=3;
      arc(radius,color+(front?"b0":"44"),front?0:Math.PI,front?Math.PI:tau);
      const a=(time*.55+tau+Math.atan(rate/5))%tau;
      if ((a<Math.PI)===front) {
        ctx.scale(1,1/.19);
        const x=radius*Math.cos(a), y=radius*.19*Math.sin(a);
        glow(x,y,9);
        ctx.fillStyle=color;
        ctx.beginPath();
        ctx.arc(x,y,2.7,0,tau);
        ctx.fill();
      }
      ctx.restore();
    };
    function orbit(front) {
      drawRing(front,-.44,147,quote.metrics[3],"#ffdb81");
      drawRing(front,.33,131,quote.metrics[7],"#74bdff");
    }
    orbit(false);
    if(quote.movement>0) {
      ctx.save();
      ctx.globalAlpha=Math.min(.55,quote.movement*.09);
      glow(0,0,120);
      ctx.restore();
    }
    const fill=ctx.createRadialGradient(-36,-49,0,0,0,84);
    fill.addColorStop(0,"#b3ddff");
    fill.addColorStop(.38,"#355583");
    fill.addColorStop(.86,"#122441");
    fill.addColorStop(1,"#47719570");
    ctx.fillStyle=fill;
    ctx.beginPath();
    ctx.arc(0,0,82,0,tau);
    ctx.fill();
    if(quote.metrics[0]!=null) {
      const core=quote.hidden?13:6+Math.min(20,Math.log10(1+quote.metrics[0])*2.5);
      glow(0,0,core);
    }
    const c=Math.cos(time*.32), s=Math.sin(time*.32);
    vertices.forEach((p,i)=>{
      const h=heights[i]+(prior[i]-heights[i])*blend;
      project(p.node,points[i],h,c,s);
      p.u=p.node[0]*82/72;
      p.v=p.node[1]*82/72;
      p.depth=p.node[2];
    });
    for(const front of [false,true]){
      ctx.beginPath();
      ctx.strokeStyle=front?"#c7e7ff62":"#89acea28";
      ctx.lineWidth=.6;
      for(let k=0;k<vertices.length;k+=dense?2:1) {
        const p=vertices[k];
        if ((p.depth>0)!==front) continue;
        for(const q of p.edges) {
          ctx.moveTo(p.u,p.v);
          ctx.lineTo(q.u,q.v);
        }
      }
      ctx.stroke();
    }
    ctx.fillStyle="#daf4ffc9";
    vertices.forEach((p,i)=>{
      if(p.depth<0)return;
      ctx.fillRect(p.u-.7,p.v-.7,1.4,1.4);
      if(i%61===0)glow(p.u,p.v,5+2*Math.sin(time*2+i));
    });
    arc(82,"#d8ecff82");
    orbit(true);
    for (const {row,sites,values} of terrain) {
      if(row.index)continue;
      const p=vertices[sites[1]];
      hits.push({x:p.u,y:p.v,depth:p.depth,symbol:row.symbol});
      const focused=row.symbol===quote.symbol;
      const important=focused || row.weight>=.1;
      const detail=terrain.length<=30 || important;
      const color=row.cached || !values[2] ? "#bdcada" : values[2]>0 ? "#ff9ab0" : "#67e2bd";
      ctx.save();
      ctx.globalAlpha=.32+.68*Math.max(0,Math.min(1,.5+p.depth*2));
      ctx.lineWidth=1;
      ctx.strokeStyle=color;
      if(detail)for(const j of [0,2]){
        if(!(j===0?row.low:row.high))continue;
        const q=vertices[sites[j]];
        ctx.beginPath();
        ctx.moveTo(p.u,p.v);
        ctx.lineTo(q.u,q.v);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(q.u,q.v,1.6,0,tau);
        ctx.stroke();
      }
      const r=2+5*Math.sqrt(row.weight);
      const change=row.price/row.base-1;
      ctx.save();
      ctx.translate(p.u,p.v);
      if(!row.cached && Number.isFinite(row.relative) && Math.abs(row.relative)>.005) {
        ctx.lineWidth=1.6;
        arc(r+2,row.relative>0?"#ffdc8b":"#69baff");
        if(change*quote.metrics[3]<0)glow(0,-r-3,6);
      }
      if(!row.cached && row.weight>.3 && quote.metrics[6]!=null)arc(r+5,"#ffad42");
      if(focused)arc(r+8,"#e9f8ff");
      if(!row.cached && (important || !dense))glow(0,0,r*(2+Math.min(2,Math.abs(change)*30)));
      ctx.restore();
      for(const j of [0,2]){
        const burst=bursts.get(row.symbol+j);
        if(burst==null || time-burst>=1.25 || reduced.matches)continue;
        const q=vertices[sites[j]];
        ctx.save();
        ctx.translate(q.u,q.v);
        ctx.globalAlpha*=1-(time-burst)/1.25;
        arc(3+(time-burst)*18,j===2?"#ff9ab0":"#67e2bd");
        ctx.restore();
      }
      ctx.fillStyle=row.cached?"#98a5bc":"#fff";
      ctx.beginPath();
      ctx.arc(p.u,p.v,r,0,tau);
      ctx.fill();
      ctx.restore();
    }
    const targets=new Map();
    for(const {sites,row} of terrain){
      const p=vertices[sites[1]];
      targets.set(row.index?"@index":row.symbol,[p.u/400,p.v/400,p.depth]);
    }
    traces.draw(targets,time,reduced.matches);
    for(const mark of marks) {
      const {u:x,v:y,depth} = mark.core ? {u:0,v:0,depth:1} : vertices[mark.site];
      const f=Math.max(0,Math.min(1,.5+depth*3));
      const front=f*f*(3-2*f);
      if(mark.tip){
        ctx.save();
        ctx.globalAlpha=.27+.66*front;
        ctx.strokeStyle=quote.marketIndex.isStale?"#b7bdc9":"#ffdb81";
        ctx.beginPath();
        ctx.moveTo(vertices[mark.mid].u,vertices[mark.mid].v);
        ctx.lineTo(x,y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x,y,1.9,0,tau);
        ctx.stroke();
        ctx.restore();
        continue;
      }
      const sx=mark.factor?mark.sx:mark.left?-143:143, sy=mark.labelY;
      if(mark.factor) {
        const visible=Math.min(1,Math.max(0,(depth+.35)*3));
        if(!visible)continue;
        ctx.save();
        ctx.globalAlpha=.68*visible;
        ctx.strokeStyle=mark.color;
        ctx.lineWidth=.95;
        const bend=(mark.sx>0?1:-1)*18;
        const cx=(sx+x)/2+bend,cy=sy*.68+y*.32;
        const u=visible, q=1-u;
        ctx.beginPath();
        ctx.moveTo(sx,sy);
        ctx.quadraticCurveTo(sx*q+cx*u,sy*q+cy*u,q*q*sx+2*q*u*cx+u*u*x,q*q*sy+2*q*u*cy+u*u*y);
        ctx.stroke();
        const t=(reduced.matches?1:(time*.56+mark.phase)%1)*u;
        glow((1-t)**2*sx+2*t*(1-t)*cx+t*t*x,(1-t)**2*sy+2*t*(1-t)*cy+t*t*y,8);
        ctx.restore();
        continue;
      }
      const bend=mark.left ? .17:-.17;
      const cx=(x+sx)/2-(y-sy)*bend,cy=(y+sy)/2+(x-sx)*bend;
      const color=mark.color;
      ctx.save();
      ctx.lineWidth=mark.factor ? .85:1.35;
      ctx.strokeStyle=color;
      ctx.beginPath();
      ctx.moveTo(sx,sy);
      ctx.quadraticCurveTo(cx,cy,x,y);
      ctx.globalAlpha=.45*(1-front);
      ctx.setLineDash([2,3]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha=front*(mark.factor ? .64:.96);
      ctx.stroke();
      if(!reduced.matches) {
        const phase=(time*.52+mark.phase)%1;
        for(let i=9;i>=0;i--){
          const t=phase-i*.014;
          if(t<0)continue;
          const q=1-t;
          ctx.globalAlpha=(.34+.66*front)*(1-i/10)*Math.min(1,q*9,t*14);
          glow(q*q*sx+2*t*q*cx+t*t*x,q*q*sy+2*t*q*cy+t*t*y,i?4:10);
        }
      }
      ctx.globalAlpha=.5+.5*front;
      glow(x,y,mark.factor?6:10);
      ctx.fillStyle=color;
      ctx.beginPath();
      ctx.arc(x,y,mark.factor?2:3,0,tau);
      if(depth>=0)ctx.fill();else ctx.stroke();
      ctx.globalAlpha=1;
      ctx.font="bold 14px system-ui";
      ctx.textAlign="center";
      ctx.fillText(mark.name,mark.left?-170:170,sy+5,56);
      ctx.restore();
    }
  }
  function tick(now) {
    if(!visible || document.hidden || reduced.matches)return;
    time+=Math.min(50,Math.max(0,now-last))/1000;
    last=now;
    draw();
    frame=requestAnimationFrame(tick);
  }
  function sync(){
    cancelAnimationFrame(frame);
    if(!quote || !visible || document.hidden)return;
    const w=Math.min(1100,Math.round(canvas.clientWidth*Math.min(2,devicePixelRatio)));
    if(!w)return;
    if(canvas.width!==w){canvas.width=w;canvas.height=Math.round(w*258/400);}
    last=performance.now();
    if(reduced.matches)started=time-1;
    draw();
    if(!reduced.matches)frame=requestAnimationFrame(tick);
  }
  const resize=new ResizeObserver(sync);
  resize.observe(canvas);
  const observer=new IntersectionObserver(([e])=>{visible=e.isIntersecting;sync();});
  observer.observe(canvas);
  reduced.addEventListener("change",sync);
  document.addEventListener("visibilitychange",sync);
  return {

    update(next) {
      const same=quote && next.session && next.session===quote.session && next.symbol===quote.symbol && quote.base===next.base && !quote.cached && !next.cached;
      const index=next.marketIndex;
      const rows=next.portfolio.slice().sort((a,b)=>a.symbol.localeCompare(b.symbol));
      if(index)rows.unshift({index:true,base:Number(index.prevClose),price:Number(index.price),
        low:index.low>0 && Number(index.low)<=Number(index.price)?Number(index.low):null,
        high:Number(index.high)>=Number(index.price)?Number(index.high):null});
      for(const [key,at] of bursts)if(time-at>1.25)bursts.delete(key);
      const lastRows=new Map(terrain.map(b=>[b.row.symbol,b.row]));
      next.movement=0;
      for(const row of next.portfolio) {
        if(row.cached)continue;
        next.movement+=Math.abs(row.price/row.base-1)*row.weight*100;
        const prev=lastRows.get(row.symbol);
        if(!prev || prev.cached || !row.session || row.session!==prev.session || row.base!==prev.base)continue;
        if(prev.high && row.high>prev.high)bursts.set(row.symbol+2,time);
        if(prev.low && row.low && row.low<prev.low)bursts.set(row.symbol+0,time);
      }
      terrain=profile(rows,points);
      const band=terrain.find(b=>b.row.symbol===next.symbol);
      const benchmark=index && terrain[0];
      const fields=[next.low,next.price,next.high];
      const available=fields.map(v=>band && next.base>0 && Number.isFinite(v) && v>0);

      prior=heights;
      heights=relief(terrain,points);
      if(!same)prior=heights;
      marks=[];
      fields.forEach((value,j)=>{
        if(!available[j])return;
        const h=band.values[j+1];
        marks.push({name:["L",next.en?"NOW":"最新","H"][j],site:band.sites[j],value,
          phase:j/3,left:j!==1,labelY:[91,0,-91][j],
          color:next.cached||!h?"#d3e9ff":h>0?"#ff9ab0":"#67e2bd"});
      });
      if(benchmark) {
        marks.push({name:next.en?"TAIEX":"加權",site:benchmark.sites[1],left:false,labelY:99,
          phase:.81,color:index.isStale?"#b7bdc9":"#ffdb81"});
        [0,2].forEach(j=>{
          if(benchmark.row[j===0?"low":"high"]>0)marks.push({tip:true,site:benchmark.sites[j],mid:benchmark.sites[1]});
        });
      }
      // Non-price factors have distinct anchor sites, never price elevations.
      const stocks=terrain.filter(b=>!b.row.index);
      const strongest=score=>stocks.reduce((best,b)=>!best || score(b.row)>score(best.row)?b:best,null)?.sites[1];
      const largest=strongest(r=>r.weight);
      const mover=strongest(r=>r.weight*Math.abs(1-r.base/r.price));
      const relative=strongest(r=>Math.abs(r.relative||0)*r.weight);
      const sites=[349,mover,939,benchmark?.sites[1],809,relative,largest,675];
      next.metrics.forEach((v,i)=>{
        if(!Number.isFinite(v) || sites[i]==null)return;
        marks.push({factor:true,core:i===0,site:sites[i],sx:-150+i%4*100,labelY:i<4?-128:128,
          phase:i*.38197,color:i===3?"#ffdb81":i===7?"#74bdff":"#92bded"});
      });
      const bySymbol=new Map(next.portfolio.map(r=>[r.symbol,r]));
      const labels=next.listed.map(({symbol,name})=>{
        const row=bySymbol.get(symbol);
        const pct=row?(row.price/row.base-1)*100:null;
        return {id:symbol,label:symbol,title:[symbol,name].filter(Boolean).join(" "),selectable:!!row,
          cached:!!row?.cached,color:!row||row.cached||!pct?"#b3c4da":pct>0?"#ff9ab0":"#67e2bd",
          note:!row?(next.en?"Pending":"待報價"):row.cached?(next.en?"Cached":"上次報價"):(pct>0?"+":"")+pct.toFixed(2)+"%"};
      });
      labels.unshift({id:"@index",label:next.en?"TAIEX":"加權指數",color:"#ffda82",cached:!!index?.isStale,
        note:!index?"—":index.isStale?(next.en?"Cached":"上次報價"):Number(index.price).toLocaleString("en-US",{maximumFractionDigits:2})});
      traces.set(labels,next.symbol);
      quote=next;
      started=time;
      sync();
    },
    destroy(){
      cancelAnimationFrame(frame);
      observer.disconnect();
      canvas.removeEventListener("click",pick);
      traces.destroy();
      resize.disconnect();
      reduced.removeEventListener("change",sync);
      document.removeEventListener("visibilitychange",sync);
    }
  };
};

})();
