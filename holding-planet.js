// Same local-space relief and projection as tw-paper-trader V102.
// Kept local to avoid cross-origin requests with private holdings.
(() => {
function offset(price,base) {
  return Math.max(-21,Math.min(28,(price/base-1)*320));
}

// Stable symbol sites keep the whole portfolio in place when focus changes.
function profile(rows, points) {
  const bands = [];
  const used = new Set([349,238,939,809]);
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
    function orbit(front) {
      ctx.save();
      ctx.rotate(-.44);
      ctx.scale(1,.165);
      ctx.strokeStyle=front?"#d5ecffbd":"#a6c5ff66";
      ctx.lineWidth=3;
      arc(157,ctx.strokeStyle,front?0:Math.PI,front?Math.PI:tau);
      ctx.restore();
      const a=time*1.23%tau;
      if ((a<Math.PI)===front) {
        ctx.save();
        ctx.rotate(-.44);
        for(let i=18;i>=0;i--){
          const phase=a-i*.024;
          ctx.globalAlpha=(1-i/19)**2;
          glow(157*Math.cos(phase),26*Math.sin(phase),i?5:10);
        }
        ctx.restore();
      }
    }
    orbit(false);
    const fill=ctx.createRadialGradient(-36,-49,0,0,0,84);
    fill.addColorStop(0,"#b3ddff");
    fill.addColorStop(.38,"#355583");
    fill.addColorStop(.86,"#122441");
    fill.addColorStop(1,"#47719570");
    ctx.fillStyle=fill;
    ctx.beginPath();
    ctx.arc(0,0,82,0,tau);
    ctx.fill();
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
      for(const p of vertices) {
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
      const color=row.cached || !values[2] ? "#bdcada" : values[2]>0 ? "#ff9ab0" : "#67e2bd";
      ctx.save();
      ctx.globalAlpha=.32+.68*Math.max(0,Math.min(1,.5+p.depth*2));
      ctx.lineWidth=1;
      ctx.strokeStyle=color;
      for(const j of [0,2]){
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
      glow(p.u,p.v,r*2.6);
      ctx.fillStyle=color;
      ctx.beginPath();
      ctx.arc(p.u,p.v,r,0,tau);
      ctx.fill();
      ctx.restore();
    }
    for(const mark of marks) {
      const {u:x,v:y,depth} = vertices[mark.site];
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
      const sx=mark.left?-143:143, sy=mark.labelY;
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
      const age=time-mark.burst;
      if(age<1&&!reduced.matches){
        ctx.save();
        ctx.translate(x,y);
        ctx.globalAlpha=1-age;
        arc(4+age*21,color);
        ctx.restore();
      }
    }
  }
  function tick(now) {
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
      terrain=profile(rows,points);
      const band=terrain.find(b=>b.row.symbol===next.symbol);
      const benchmark=index && terrain[0];
      const fields=[next.low,next.price,next.high];
      const available=fields.map(v=>band && next.base>0 && Number.isFinite(v) && v>0);
      const old=marks;
      prior=heights;
      heights=relief(terrain,points);
      if(!same)prior=heights;
      marks=[];
      fields.forEach((value,j)=>{
        if(!available[j])return;
        const previous=same && old.find(m=>m.site===band.sites[j] && !m.factor);
        const breakout=previous && (j===2 && value>previous.value || j===0 && value<previous.value);
        const h=band.values[j+1];
        marks.push({name:["L",next.en?"NOW":"最新","H"][j],site:band.sites[j],value,
          phase:j/3,left:j!==1,labelY:[91,0,-91][j],burst:breakout?time:-Infinity,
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
      const factors=[
        [next.shares,"股數","Shares",349,true,-31],
        [next.value,"市值","Value",238,false,-67],
        [next.day,"損益","Day",939,false,67],
        [next.weight,"占比","Weight",809,true,31]
      ];
      factors.forEach(([v,zh,en,site,left,labelY],i)=>{
        if(!Number.isFinite(v))return;
        marks.push({name:next.en?en:zh,site,left,labelY,phase:(i+.35)/4,factor:true,
          color:i===2&&v?(v>0?"#ff9ab0":"#67e2bd"):["#b0ccff","#f5d6a5","#d2e9ff","#cbb8ff"][i]});
      });
      quote=next;
      started=time;
      sync();
    },
    destroy(){
      cancelAnimationFrame(frame);
      observer.disconnect();
      resize.disconnect();
      reduced.removeEventListener("change",sync);
      document.removeEventListener("visibilitychange",sync);
    }
  };
};

})();
