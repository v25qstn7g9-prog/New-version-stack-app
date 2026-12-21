// Same local-space relief and projection as tw-paper-trader V102.
// Kept local to avoid cross-origin requests with private holdings.
(() => {
const HOLDING_PRICE_RANGE = 0.10;
const HOLDING_MAX_RELIEF = 40;

function offset(price, base, isIndex) {
  const change = (price - base) / base;
  if (isIndex) return Math.max(-21, Math.min(28, change * 320));
  const position = Math.min(1, Math.abs(change) / HOLDING_PRICE_RANGE);
  // Give small moves more space near the previous close, with symmetric limits.
  const relief = position * (1.5 - 0.5 * position);
  return Math.sign(change) * relief * HOLDING_MAX_RELIEF;
}

// Stable symbol sites keep the whole portfolio in place when focus changes.
function profile(rows, points, order) {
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
  function place(i,count) {
    const lon = i<0 ? -.72 : .66+i*2.399963;
    const lat = i<0 ? .32 : Math.asin(.92*((2*i+1)/count-1));
    return [1,0,-1].map(sign=>{
      const t = lat+sign*.25, a = lon-sign*.18;
      return nearest(Math.sin(a)*Math.cos(t),Math.sin(t),Math.cos(a)*Math.cos(t));
    });
  }
  // With the full holding list, every symbol keeps its site even while one
  // quote is missing for a round, so the others never jump across the globe.
  const fixed = order ? new Map([["@index",place(-1)],...order.map((symbol,i)=>[symbol,place(i,order.length)])]) : null;
  const count = rows.filter(r=>!r.index).length;
  let slot = 0;
  for (const row of rows) {
    const values = [0,...[row.low,row.price,row.high].map(v=>v>0 && row.base>0 ? offset(v,row.base,row.index) : 0),0];
    const key = row.index ? "@index" : row.symbol;
    const sites = fixed?.get(key) || place(row.index ? -1 : slot, count);
    if(!row.index)slot++;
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

// Interpolate on the rotating sphere, keeping the quote's own radial height.
function quotePoint(points,sites,row,price) {
  const {low,high}=row;
  if(!(low>0 && high>low && price>=low && price<=high))return points[sites[1]];
  const t=(price-low)/(high-low);
  const a=points[sites[0]], b=points[sites[2]];
  const x=a[0]+(b[0]-a[0])*t, y=a[1]+(b[1]-a[1])*t, z=a[2]+(b[2]-a[2])*t;
  const norm=Math.hypot(x,y,z);
  return [x/norm,y/norm,z/norm];
}

const AXIAL_TILT = 23.44 * Math.PI / 180;
const TILT_COS = Math.cos(AXIAL_TILT);
const TILT_SIN = Math.sin(AXIAL_TILT);

function project(node,point,height,c,s) {
  const [x,y,z] = point, r = 72+height;
  const east = x*c-z*s;
  node[0] = (east*TILT_COS-y*TILT_SIN)*r;
  node[1] = (east*TILT_SIN+y*TILT_COS)*r;
  node[2] = x*s+z*c;
}
// One star lights the planet from the upper left, slightly in front,
// matching the highlight of the sphere's fill gradient.
const LIGHT = (() => {
  const x = -36/82, y = -49/82;
  return [x, y, Math.sqrt(1-x*x-y*y)];
})();
function shade(nx, ny, nz) {
  return .22 + .78*Math.max(0, nx*LIGHT[0] + ny*LIGHT[1] + nz*LIGHT[2]);
}
// Fade across the limb instead of switching at depth 0.
function limb(z) {
  const t = Math.max(0, Math.min(1, (z+.04)/.16));
  return t*t*(3-2*t);
}
// Kepler's third law: both rings circle the same planet, so the outer
// ring moves slower (angular speed ∝ radius^-1.5).
function ringRate(radius) {
  return .55 * (131/radius) ** 1.5;
}
// The planet in canvas units: centre and radius, for comets falling onto it.
const PLANET = {x:0, y:0, r:82};
window.mountHoldingPlanet = function (canvas) {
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
  // Glows, rings and dot halos ease toward their target so a quote that turns
  // cached or comes back for one round never switches them on or off at once.
  const eased=new Map();
  let easedAt=0;
  function ease(key,target,seconds=.45){
    const prev=eased.get(key);
    const value=prev==null || reduced.matches ? target : prev+(target-prev)*(1-Math.exp(-Math.max(0,time-easedAt)/seconds));
    eased.set(key,value);
    return value;
  }
  const edgeLevels=24;
  const edgeBuckets=Array.from({length:edgeLevels},()=>[]);
  // Metric comets keep their target until the current flight ends, so a
  // change of leading holding never bends a comet mid-flight.
  const flights=new Map();
  const traces=window.createTraceMap(canvas);
  const bursts=new Map();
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
    const drawRing=(front,tilt,radius,value,color)=>{
      const known=Number.isFinite(value);
      const key="ring"+radius;
      if(known)eased.set(key+"rate",value);
      const rate=eased.get(key+"rate");
      const alpha=front ? ease(key,known?1:0) : eased.get(key) ?? 0;
      if(!Number.isFinite(rate) || alpha<.01)return;
      ctx.save();
      ctx.globalAlpha*=alpha;
      ctx.rotate(tilt);
      ctx.scale(1,.19);
      ctx.lineWidth=3;
      arc(radius,color+(front?"b0":"44"),front?0:Math.PI,front?Math.PI:tau);
      const a=(time*ringRate(radius)+tau+Math.atan(rate/5))%tau;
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
    const haloAlpha=ease("halo",Math.min(.55,Math.max(0,quote.movement)*.09));
    if(haloAlpha>.005) {
      ctx.save();
      ctx.globalAlpha=haloAlpha;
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
    if(quote.metrics[0]!=null)eased.set("coreSize",quote.hidden?13:6+Math.min(20,Math.log10(1+quote.metrics[0])*2.5));
    const coreAlpha=ease("core",quote.metrics[0]!=null?1:0);
    if(coreAlpha>.01 && eased.has("coreSize")) {
      ctx.save();
      ctx.globalAlpha=coreAlpha;
      glow(0,0,ease("coreRadius",eased.get("coreSize")));
      ctx.restore();
    }
    const c=Math.cos(time*.32), s=Math.sin(time*.32);
    vertices.forEach((p,i)=>{
      const h=heights[i]+(prior[i]-heights[i])*blend;
      project(p.node,points[i],h,c,s);
      p.u=p.node[0]*82/72;
      p.v=p.node[1]*82/72;
      p.depth=p.node[2];
    });
    // Brightness follows the star, the far side fainter than any lit face, and a smooth
    // fade across the limb so no vertex or edge pops in or out.
    vertices.forEach((p,i)=>{
      const r=72+heights[i];
      p.facing=limb(p.depth);
      p.lit=shade(p.node[0]/r,p.node[1]/r,p.depth);
      p.light=.07+(.38*p.lit-.07)*p.facing;
    });
    // Bucket edges by brightness so each level is one stroke. Fine levels
    // keep a rotating edge from visibly stepping between brightnesses.
    for(const bucket of edgeBuckets)bucket.length=0;
    for(let k=0;k<vertices.length;k+=dense?2:1) {
      const p=vertices[k];
      for(const q of p.edges)
        edgeBuckets[Math.min(edgeLevels-1,Math.floor((p.light+q.light)/.76*edgeLevels))].push(p,q);
    }
    ctx.lineWidth=.6;
    ctx.strokeStyle="#bfdcff";
    edgeBuckets.forEach((bucket,level)=>{
      if(!bucket.length)return;
      ctx.globalAlpha=(level+.5)/edgeLevels*.38;
      ctx.beginPath();
      for(let k=0;k<bucket.length;k+=2) {
        ctx.moveTo(bucket[k].u,bucket[k].v);
        ctx.lineTo(bucket[k+1].u,bucket[k+1].v);
      }
      ctx.stroke();
    });
    ctx.fillStyle="#daf4ff";
    vertices.forEach((p,i)=>{
      if(p.facing<.01)return;
      ctx.globalAlpha=.79*p.facing*p.lit;
      ctx.fillRect(p.u-.7,p.v-.7,1.4,1.4);
      if(i%61===0){
        // Glints only where the star lights the surface.
        const lit=(p.lit-.22)/.78;
        ctx.globalAlpha=p.facing*lit*lit;
        if(ctx.globalAlpha>.02)glow(p.u,p.v,5+2*Math.sin(time*2+i));
      }
    });
    ctx.globalAlpha=1;
    arc(82,"#d8ecff82");
    orbit(true);
    // Reuse this frame's marker for both the quote and the incoming comet.
    for (const {row,sites,values,from} of terrain) {
      const p=vertices[sites[1]];
      const price=row.price+(from-row.price)*blend;
      const height=offset(price,row.base,row.index);
      project(p.node,quotePoint(points,sites,row,price),height,c,s);
      p.quoteRadius=(72+height)*82/72;
      p.u=p.node[0]*82/72;
      p.v=p.node[1]*82/72;
      p.depth=p.node[2];
      if(row.index){
        ctx.save();
        ctx.globalAlpha=.25+.75*Math.max(0,Math.min(1,.5+p.depth*2));
        ctx.fillStyle=row.cached?"#98a5bc":"#ffdb81";
        ctx.beginPath();
        ctx.arc(p.u,p.v,2.8,0,tau);
        ctx.fill();
        ctx.restore();
        continue;
      }
      const important=row.weight>=.1;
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
      const live=ease("dot"+row.symbol,row.cached?0:1);
      if(live>.01 && (important || !dense)){
        ctx.globalAlpha*=live;
        glow(0,0,r*(2+Math.min(2,Math.abs(change)*30)));
      }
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
      targets.set(row.index?"@index":row.symbol,[p.u/400,p.v/400,p.depth,p.quoteRadius/400]);
    }
    traces.draw(targets,time,reduced.matches);
    easedAt=time;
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
    }
    for(const [key,flight] of flights) {
      const dt=Math.max(0,time-(flight.at ?? time));
      flight.at=time;
      const phase=flight.phase=(flight.phase+dt/(flight.period ?? 2.5))%1;
      if(flight.last!=null && phase<flight.last) {
        flight.mark=flight.next;
        if(!flight.mark){flights.delete(key);continue;}
      }
      flight.last=phase;
      const mark=flight.mark;
      if(!mark || reduced.matches)continue;
      const {u:x,v:y,depth} = mark.core ? {u:0,v:0,depth:1} : vertices[mark.site];
      const sx=mark.sx, sy=mark.labelY;
      // A comet can only land on the hemisphere facing the viewer.
      const v=Math.max(0,Math.min(1,(depth+.02)/.4));
      const facing=v*v*(3-2*v);
      if(!facing)continue;
      const cx=(sx+x)/2+(sx>0?18:-18),cy=sy*.68+y*.32;
      flight.period=1.23*window.orbitSparkDuration(sx,sy,cx,cy,x,y,PLANET);
      window.drawOrbitComet(ctx,sx,sy,cx,cy,x,y,phase,mark.color,facing*.70,false,mark.core ? null : PLANET);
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
      const same=quote && next.portfolio.length===quote.portfolio.length &&
        next.portfolio.every((r,i)=>r.session && r.session===quote.portfolio[i].session &&
          r.symbol===quote.portfolio[i].symbol && r.base===quote.portfolio[i].base && !r.cached && !quote.portfolio[i].cached);
      const index=next.marketIndex;
      const rows=next.portfolio.slice().sort((a,b)=>a.symbol.localeCompare(b.symbol));
      if(index)rows.unshift({index:true,cached:!!index.isStale,base:Number(index.prevClose),price:Number(index.price),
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
      const order=next.listed.map(r=>r.symbol).sort((a,b)=>a.localeCompare(b));
      terrain=profile(rows,points,order);
      for(const band of terrain){
        const row=band.row, prev=lastRows.get(row.symbol);
        band.from=same && prev?.base===row.base && !prev.cached && !row.cached ? prev.price : row.price;
      }
      const benchmark=index && terrain[0];
      // Morph from what is on screen now, even mid-morph or after a cached
      // round, instead of snapping the whole relief.
      if(heights){
        const blend=(1-Math.min(1,(time-started)/.68))**3;
        prior=heights.map((h,i)=>h+(prior[i]-h)*blend);
      }
      heights=relief(terrain,points);
      if(!prior)prior=heights;
      marks=[];
      if(benchmark) {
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
        const mark=!Number.isFinite(v) || sites[i]==null ? null : {core:i===0,site:sites[i],sx:-150+i%4*100,labelY:i<4?-128:128,
          color:i===3?"#ffdb81":i===7?"#74bdff":"#92bded"};
        const flight=flights.get(i);
        // A new metric waits for its slot to come round instead of popping in mid-flight.
        if(flight)flight.next=mark;
        else if(mark)flights.set(i,{phase:i*.38197,mark:null,next:mark,last:null});
      });
      const bySymbol=new Map(next.portfolio.map(r=>[r.symbol,r]));
      const labels=next.listed.map(({symbol,name})=>{
        const row=bySymbol.get(symbol);
        const pct=row?(row.price/row.base-1)*100:null;
        // Comet size: log10 of the holding's share of the portfolio, 1% to 100%.
        const size=row?.weight>0 ? Math.round(Math.max(0,Math.min(1,(Math.log10(row.weight)+2)/2))*100)/100 : undefined;
        // Activity: today's move, full at ±3%. Cached quotes draw no comet.
        const activity=row && !row.cached && Number.isFinite(pct) ? Math.round(Math.min(1,Math.abs(pct)/3)*100)/100 : undefined;
        return {id:symbol,label:symbol,size,activity,title:[symbol,name].filter(Boolean).join(" "),
          cached:!!row?.cached,color:!row||row.cached||!pct?"#b3c4da":pct>0?"#ff9ab0":"#67e2bd",
          note:!row?(next.en?"Pending":"待報價"):row.cached?(next.en?"Cached":"上次報價"):(pct>0?"+":"")+pct.toFixed(2)+"%"};
      });
      labels.unshift({id:"@index",label:next.en?"TAIEX":"加權指數",color:"#ffda82",cached:!!index?.isStale,
        note:!index?"—":index.isStale?(next.en?"Cached":"上次報價"):Number(index.price).toLocaleString("en-US",{maximumFractionDigits:2})});
      traces.set(labels);
      quote=next;
      started=time;
      sync();
    },
    destroy(){
      cancelAnimationFrame(frame);
      observer.disconnect();
      traces.destroy();
      resize.disconnect();
      reduced.removeEventListener("change",sync);
      document.removeEventListener("visibilitychange",sync);
    }
  };
};

})();
