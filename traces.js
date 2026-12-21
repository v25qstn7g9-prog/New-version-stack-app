// One coordinate system for the card edges and the rotating mesh.
// Layout is measured only after a size or quote-label change.
(() => {
const COMET_CYCLE_SECONDS = 3.125;
const CONTACT_PHASE = 0.64;

function phaseOffset(id) {
  let hash = 0;
  for (const char of id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return (hash * 0.61803398875) % 1;
}

// Only the hemisphere facing the viewer can receive a comet.
function visibility(z) {
  const t=Math.max(0,Math.min(1,(z+.02)/.4));
  return t*t*(3-2*t);
}
function onArc(sx,sy,cx,cy,x,y,t) {
  const q=1-t;
  return [q*q*sx+2*t*q*cx+t*t*x,q*q*sy+2*t*q*cy+t*t*y];
}
// Direction of motion along the arc at t.
function velocity(sx,sy,cx,cy,x,y,t) {
  return [(1-t)*(cx-sx)+t*(x-cx),(1-t)*(cy-sy)+t*(y-cy)];
}
// The star sits off-screen to the upper left, like the sphere's highlight.
// The ion tail points straight away from it whatever the comet's heading;
// the dust tail lags between that direction and the path behind the head.
const ANTI_SUN=(()=>{const x=.62,y=.78,n=Math.hypot(x,y);return [x/n,y/n];})();
function tailDirections(vx,vy) {
  const speed=Math.hypot(vx,vy)||1;
  const dx=ANTI_SUN[0]*.65-vx/speed*.35, dy=ANTI_SUN[1]*.65-vy/speed*.35;
  const n=Math.hypot(dx,dy)||1;
  return {ion:[...ANTI_SUN],dust:[dx/n,dy/n]};
}
function tails(ctx,x,y,vx,vy,length,color,alpha) {
  const {ion,dust}=tailDirections(vx,vy);
  for(const [dir,len,width,strength] of [[dust,length*.75,2.4,.45],[ion,length,1,.9]]){
    const ex=x+dir[0]*len, ey=y+dir[1]*len;
    const nx=-dir[1]*width, ny=dir[0]*width;
    const fade=ctx.createLinearGradient(x,y,ex,ey);
    fade.addColorStop(0,'#f0faff');
    fade.addColorStop(.35,color+'80');
    fade.addColorStop(1,color+'00');
    ctx.globalAlpha=alpha*strength;
    ctx.fillStyle=fade;
    ctx.beginPath();
    ctx.moveTo(x+nx*.35,y+ny*.35);
    ctx.lineTo(ex+nx,ey+ny);
    ctx.lineTo(ex-nx,ey-ny);
    ctx.lineTo(x-nx*.35,y-ny*.35);
    ctx.fill();
  }
}
// Free fall toward the planet. Energy conservation (vis-viva) gives the
// speed along the path, v² = μ(2/r − 1/a), with r measured from the planet's
// centre and a set to the starting distance, so the comet starts at the local
// orbital speed and speeds up as it nears the surface. μ only scales the
// whole flight, which the cycle length sets, so the shape of the speed curve
// is the physical one. Returns the path parameter reached after fraction f
// of the flight time.
const GRAVITY_STEPS = 32;
function gravityHead(sx,sy,cx,cy,x,y,body,f) {
  if (!body) return 0.45 * f + 0.55 * f ** 1.45;
  if (f <= 0) return 0;
  if (f >= 1) return 1;
  const r0 = Math.max(body.r * 1.05, Math.hypot(sx - body.x, sy - body.y));
  const times = [0];
  let [px, py] = [sx, sy], total = 0;
  for (let i = 1; i <= GRAVITY_STEPS; i++) {
    const [qx, qy] = onArc(sx, sy, cx, cy, x, y, i / GRAVITY_STEPS);
    const r = Math.max(body.r * .9, Math.hypot((px + qx) / 2 - body.x, (py + qy) / 2 - body.y));
    const speed = Math.sqrt(Math.max(.05 / r0, 2 / r - 1 / r0));
    total += Math.hypot(qx - px, qy - py) / speed;
    times.push(total);
    px = qx; py = qy;
  }
  if (!total) return f;
  const target = f * total;
  let i = 1;
  while (i < GRAVITY_STEPS && times[i] < target) i++;
  const span = times[i] - times[i - 1] || 1;
  return (i - 1 + (target - times[i - 1]) / span) / GRAVITY_STEPS;
}

// Fall in along a faint path that links the card to its point, speeding up
// near the planet. On impact the debris continues downrange.
function anchoredComet(ctx, sx, sy, cx, cy, u, v, phase, color, opacity, body) {
  if (phase <= 0 || phase >= 1) return;
  const progress = Math.min(1, phase / CONTACT_PHASE);
  const head = gravityHead(sx, sy, cx, cy, u, v, body, progress);
  const impact = Math.max(0, (phase - CONTACT_PHASE) / (1 - CONTACT_PHASE));
  const fadeIn = Math.min(1, phase * 18);
  const brightness = opacity * fadeIn * (1 - impact) ** 2;
  const [x, y] = onArc(sx, sy, cx, cy, u, v, head);
  const controlX = sx + (cx - sx) * head;
  const controlY = sy + (cy - sy) * head;
  ctx.save();
  ctx.globalAlpha = brightness * 0.35;
  ctx.strokeStyle = color;
  ctx.lineWidth = 0.7;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.quadraticCurveTo(controlX, controlY, x, y);
  ctx.stroke();
  const [vx, vy] = velocity(sx, sy, cx, cy, u, v, head);
  if (brightness > 0.01) tails(ctx, x, y, vx, vy, 12 + 22 * progress, color, brightness);

  const cooling = (1 - impact) ** 1.5;
  const flash = Math.min(1, impact * 10) * cooling;
  const atmosphericGlow = progress ** 5;
  const radius = 5 + 7 * atmosphericGlow + 21 * impact;
  const glowIntensity = fadeIn * (0.55 + 0.45 * atmosphericGlow) * cooling;
  ctx.globalAlpha = opacity * Math.min(1, glowIntensity + flash * 0.35);
  const glow = ctx.createRadialGradient(x, y, 0, x, y, radius);
  glow.addColorStop(0, '#fff');
  glow.addColorStop(0.22, color + 'ae');
  glow.addColorStop(1, color + '00');
  ctx.fillStyle = glow;
  ctx.fillRect(x - radius, y - radius, radius * 2, radius * 2);

  if (impact > 0) {
    ctx.globalAlpha = opacity * flash;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    const spread = 3 + impact * 20;
    ctx.beginPath();
    ctx.ellipse(x, y, spread, spread * 0.38, Math.atan2(v - cy, u - cx) + Math.PI / 2, 0, 2 * Math.PI);
    ctx.stroke();
    ctx.fillStyle = '#ecf7ff';
    // Oblique impacts throw most ejecta forward, along the incoming path.
    const heading = Math.atan2(v - cy, u - cx);
    for (let i = -2; i <= 2; i++) {
      const angle = heading + i * 0.42;
      const distance = (11 + 3 * Math.abs(i)) * Math.sqrt(impact);
      ctx.beginPath();
      ctx.arc(x + Math.cos(angle) * distance, y + Math.sin(angle) * distance, 0.95 - impact * 0.5, 0, 2 * Math.PI);
      ctx.fill();
    }
  }
  ctx.restore();
}

// Independent metric sparks: a short faint path, a head and anti-sun tails.
function comet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,anchored=false,body=null) {
  if (anchored) {
    anchoredComet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,body);
    return;
  }
  const flight=phase*1.23;
  if(flight<=0 || flight>1)return;
  const head=body ? gravityHead(sx,sy,cx,cy,u,v,body,flight) : flight;
  const envelope=Math.min(1,flight/.17,(1-flight)/.20);
  const alpha=opacity*envelope*envelope*(3-2*envelope);
  const [x,y]=onArc(sx,sy,cx,cy,u,v,head);
  const [a,b]=onArc(sx,sy,cx,cy,u,v,Math.max(0,head-.2));
  ctx.save();
  ctx.globalAlpha=alpha*.3;
  ctx.strokeStyle=color;
  ctx.lineWidth=.6;
  ctx.beginPath();
  ctx.moveTo(a,b);
  ctx.lineTo(x,y);
  ctx.stroke();
  const [vx,vy]=velocity(sx,sy,cx,cy,u,v,head);
  tails(ctx,x,y,vx,vy,16,color,alpha);
  ctx.globalAlpha=alpha;
  ctx.fillStyle='#fff';
  ctx.beginPath();
  ctx.arc(x,y,2.15,0,Math.PI*2);
  ctx.fill();
  ctx.restore();
}
window.drawOrbitComet=comet;
window.cometTailDirections=tailDirections;
window.cometGravityHead=gravityHead;
// planetRadius: the planet's radius as a fraction of the map canvas width.
window.createTraceMap = function(canvas, {planetRadius = 82/400} = {}) {
  const host=canvas.closest('.trace-map');
  const layer=host.querySelector('.trace-overlay');
  const ctx=layer.getContext('2d');
  const lists=[...host.querySelectorAll('.trace-list')];
  let labels=[], signature='', layout, latest;
  // Fade a comet in or out when its quote turns stale or fresh, instead of
  // cutting it mid-flight. Kept by id across label rebuilds.
  const shown=new Map();
  function measure(){
    const rect=host.getBoundingClientRect(), map=canvas.getBoundingClientRect();
    if(!rect.width || !map.width){layout=null;return;}
    const scale=Math.min(2,devicePixelRatio,4096/rect.height);
    layer.width=Math.round(rect.width*scale);
    layer.height=Math.round(rect.height*scale);
    ctx.setTransform(scale,0,0,scale,0,0);
    layout={x:map.left-rect.left+map.width/2,y:map.top-rect.top+map.height/2,size:map.width,w:rect.width,h:rect.height};
    const vertical=getComputedStyle(host).flexDirection==="column";
    for(const item of labels){
      const box=item.card.getBoundingClientRect();
      item.sx=(vertical ? box.left+box.width/2 : item.first ? box.right : box.left)-rect.left;
      item.sy=(vertical ? item.first ? box.bottom : box.top : box.top+box.height/2)-rect.top;
      item.vertical=vertical;
    }
    if(latest)paint(...latest);
  }
  function paint(nodes,time,still){
    if(!layout)return;
    const {x,y,size,w,h}=layout;
    ctx.clearRect(0,0,w,h);
    const body={x,y,r:size*planetRadius};
    for(const item of labels){
      const live=nodes.get(item.id);
      const want=live && !item.cached ? 1 : 0;
      let state=shown.get(item.id);
      if(!state){
        if(!want)continue;
        state={alpha:0,at:time};
        shown.set(item.id,state);
      }
      const step=Math.max(0,Math.min(.25,time-state.at))/.45;
      state.at=time;
      state.alpha=Math.max(0,Math.min(1,state.alpha+(want ? step : -step)));
      if(live)state.p=live;
      const p=state.p;
      if(!p || !state.alpha)continue;
      const fade=visibility(p[2])*state.alpha;
      if(!fade)continue;
      const u=x+p[0]*size,v=y+p[1]*size;
      const {sx,sy,vertical,color}=item;
      const bend=item.first?-12:12;
      const cx=vertical?sx+(u-sx)*.12+bend:sx+(u-sx)*.48;
      const cy=vertical?sy+(v-sy)*.48:sy+(v-sy)*.12+bend;
      if(still)continue;
      const phase=(time / COMET_CYCLE_SECONDS + item.phaseOffset) % 1;
      comet(ctx,sx,sy,cx,cy,u,v,phase,color,fade*(labels.length>20 ? .68 : 1),true,body);
    }
    ctx.globalAlpha=1;
  }
  const observer=new ResizeObserver(measure);
  for(const el of [host,canvas,...lists])observer.observe(el);
  return {
    set(items){
      const next=JSON.stringify(items);
      if(next===signature)return;
      signature=next;
      const half=Math.ceil(items.length/2);
      labels=items.map((item,i)=>{
        const card=document.createElement('div');
        card.className='trace-label';
        card.style.setProperty('--trace-color',item.color);
        card.textContent=item.label;
        card.title=item.title||item.label;
        if(item.note){
          const small=document.createElement('small');
          small.textContent=item.note;
          card.append(small);
        }
        return {...item,card,first:i<half,phaseOffset:phaseOffset(item.id)};
      });
      lists[0].replaceChildren(...labels.slice(0,half).map(x=>x.card));
      lists[1].replaceChildren(...labels.slice(half).map(x=>x.card));
      measure();
    },
    draw(nodes,time,still){latest=[nodes,time,still];paint(...latest);},
    destroy(){observer.disconnect();latest=null;}
  };
};
})();
