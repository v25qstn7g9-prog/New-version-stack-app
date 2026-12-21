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
// The light source is far enough away that the solar wind is parallel
// across the viewport. Dust still bends according to the comet's velocity.
const ANTI_SUN=(()=>{const x=.62,y=.78,n=Math.hypot(x,y);return [x/n,y/n];})();
function tailDirections(vx,vy) {
  const ion=[...ANTI_SUN];
  const speed=Math.hypot(vx,vy)||1;
  const dx=ion[0]*.5-vx/speed*.5, dy=ion[1]*.5-vy/speed*.5;
  const n=Math.hypot(dx,dy);
  // Heading straight away from the star, the two directions cancel.
  return {ion,dust:n>.05 ? [dx/n,dy/n] : [...ion]};
}
// Tails and head glows come from small sprites drawn once: a phone redraws
// dozens of comets every frame, and building gradients each time is costly.
// Outside a browser (tests) the same shapes are drawn with gradients.
const sprites=new Map();
function sprite(kind,color='') {
  const key=kind+color;
  if(sprites.has(key))return sprites.get(key);
  const round=kind==='glow', w=round?64:128, h=round?64:32;
  const canvas=typeof OffscreenCanvas!=='undefined' ? new OffscreenCanvas(w,h)
    : typeof document!=='undefined' ? Object.assign(document.createElement('canvas'),{width:w,height:h}) : null;
  const g=canvas?.getContext?.('2d');
  if(!g){sprites.set(key,null);return null;}
  if(round){
    const glow=g.createRadialGradient(32,32,0,32,32,32);
    glow.addColorStop(0,'#fff');
    glow.addColorStop(.22,color+'ae');
    glow.addColorStop(1,color+'00');
    g.fillStyle=glow;
    g.fillRect(0,0,64,64);
  } else {
    // The tail runs along +x from the head at x = 0 and widens as it fades.
    const ion=kind==='ion';
    const fade=g.createLinearGradient(0,0,128,0);
    fade.addColorStop(0,ion ? '#f2faffff' : '#fffaf0ff');
    fade.addColorStop(.25,ion ? '#8fcbffcc' : '#fff0d6aa');
    fade.addColorStop(1,ion ? '#5aa8ff00' : '#ffe6c000');
    g.fillStyle=fade;
    const head=ion ? 2 : 4, tail=ion ? 7 : 16;
    g.beginPath();
    g.moveTo(0,16-head);
    g.lineTo(128,16-tail);
    g.lineTo(128,16+tail);
    g.lineTo(0,16+head);
    g.fill();
  }
  sprites.set(key,canvas);
  return canvas;
}
function headGlow(ctx,x,y,radius,color) {
  const image=sprite('glow',color);
  if(image){ctx.drawImage(image,x-radius,y-radius,radius*2,radius*2);return;}
  const glow=ctx.createRadialGradient(x,y,0,x,y,radius);
  glow.addColorStop(0,'#fff');
  glow.addColorStop(.22,color+'ae');
  glow.addColorStop(1,color+'00');
  ctx.fillStyle=glow;
  ctx.fillRect(x-radius,y-radius,radius*2,radius*2);
}
// Real comets carry two tails: a straight, bluish ion tail blown directly
// away from the star, and a wider, shorter, whitish dust tail that curves
// back toward the path the comet came along.
function dustPoint(x,y,dust,back,length,t) {
  const bend=.6*t*t;
  return [x+length*(dust[0]*t+(back[0]-dust[0])*bend),y+length*(dust[1]*t+(back[1]-dust[1])*bend)];
}
function tails(ctx,x,y,vx,vy,length,alpha) {
  const {ion,dust}=tailDirections(vx,vy);
  const speed=Math.hypot(vx,vy)||1, back=[-vx/speed,-vy/speed];
  const dustLength=length*.55;
  const ionImage=sprite('ion'), dustImage=sprite('dust');
  if(!ionImage || !dustImage){
    for(const [dir,len,width,strength,color] of [[dust,dustLength,length*.12,.5,'#ffe6c0'],[ion,length,length*.05,.9,'#8fcbff']]){
      const ex=x+dir[0]*len, ey=y+dir[1]*len;
      const nx=-dir[1]*width, ny=dir[0]*width;
      const fade=ctx.createLinearGradient(x,y,ex,ey);
      fade.addColorStop(0,'#f0faff');
      fade.addColorStop(.3,color+'99');
      fade.addColorStop(1,color+'00');
      ctx.globalAlpha=alpha*strength;
      ctx.fillStyle=fade;
      ctx.beginPath();
      ctx.moveTo(x+nx*.25,y+ny*.25);
      ctx.lineTo(ex+nx,ey+ny);
      ctx.lineTo(ex-nx,ey-ny);
      ctx.lineTo(x-nx*.25,y-ny*.25);
      ctx.fill();
    }
    return;
  }
  // Dust: four sprite slices along the curve.
  ctx.globalAlpha=alpha*.5;
  const width=Math.max(4,dustLength*.4);
  for(let k=0;k<4;k++){
    const [ax,ay]=dustPoint(x,y,dust,back,dustLength,k/4);
    const [bx,by]=dustPoint(x,y,dust,back,dustLength,(k+1)/4);
    const span=Math.hypot(bx-ax,by-ay);
    if(!span)continue;
    ctx.save();
    ctx.translate(ax,ay);
    ctx.rotate(Math.atan2(by-ay,bx-ax));
    ctx.drawImage(dustImage,k*32,0,32,32,0,-width/2,span+.5,width);
    ctx.restore();
  }
  // Ion: one straight sprite.
  ctx.globalAlpha=alpha*.9;
  ctx.save();
  ctx.translate(x,y);
  ctx.rotate(Math.atan2(ion[1],ion[0]));
  const ionWidth=Math.max(3,length*.12);
  ctx.drawImage(ionImage,0,-ionWidth/2,length,ionWidth);
  ctx.restore();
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

// Lift the screen-space arc in camera depth. Its clearance falls to zero
// at the quote's local terrain radius, so crossing the visible disk alone
// cannot trigger the burst. Orbit markers do not provide a surface radius.
function touchesSurface(body, x, y, surfaceRadius, pathProgress) {
  if (!body || !(surfaceRadius > 0)) return false;
  const planar = Math.hypot(x-body.x,y-body.y);
  const altitude = body.r * (1-pathProgress);
  const flightRadius = surfaceRadius + altitude;
  const depth = Math.sqrt(Math.max(0, (flightRadius-planar)*(flightRadius+planar)));
  return Math.hypot(planar,depth) <= surfaceRadius + 1e-7;
}

// Fall in along a faint path that links the card to its point, speeding up
// near the planet. On impact the debris continues downrange.
// size: 0 to 1, already on a log scale of the money held, sets the head.
// activity: 0 to 1 from today's move, sets brightness and tail length, the
// way a more active comet sheds more gas and dust. Missing values use 0.5.
function anchoredComet(ctx, sx, sy, cx, cy, u, v, phase, color, opacity, body, size = 0.5, activity = 0.5, surfaceRadius) {
  const scale = 0.6 + 0.8 * Math.max(0, Math.min(1, size));
  const active = Math.max(0, Math.min(1, activity));
  opacity *= 0.55 + 0.45 * active;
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
  // A long tail, about the planet's size, that brightens as the comet heats up.
  const tailLength = (body ? body.r * 1.1 * (0.6 + 0.4 * progress) : 12 + 22 * progress) * (0.75 + 0.25 * scale) * (0.6 + 0.7 * active);
  if (brightness > 0.01) tails(ctx, x, y, vx, vy, tailLength, brightness);

  const cooling = (1 - impact) ** 1.5;
  const contact = touchesSurface(body, x, y, surfaceRadius, head);
  const flash = contact ? Math.min(1, impact * 10) * cooling : 0;
  const atmosphericGlow = progress ** 5;
  const radius = (5 + 7 * atmosphericGlow + 21 * impact) * scale;
  const glowIntensity = fadeIn * (0.55 + 0.45 * atmosphericGlow) * cooling;
  ctx.globalAlpha = opacity * Math.min(1, glowIntensity + flash * 0.35);
  headGlow(ctx, x, y, radius, color);

  if (contact && impact > 0) {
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
function comet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,anchored=false,body=null,size,activity,surfaceRadius) {
  if (anchored) {
    anchoredComet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,body,size,activity,surfaceRadius);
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
  tails(ctx,x,y,vx,vy,body ? body.r*.6 : 16,alpha);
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
    const width=Math.round(rect.width*scale), height=Math.round(rect.height*scale);
    // Resizing a canvas wipes it; only do so when the size really changed.
    if(layer.width!==width || layer.height!==height){layer.width=width;layer.height=height;}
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
      comet(ctx,sx,sy,cx,cy,u,v,phase,color,fade*(labels.length>20 ? .68 : 1),true,body,item.size,item.activity,p[2]>=0 && p[3]>0 ? p[3]*size : undefined);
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
