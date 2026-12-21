// One coordinate system for the card edges and the rotating mesh.
// Layout is measured only after a size or quote-label change.
(() => {
// Both apps use the same launch speed and GM in planet-radius units.
const TIME_SCALE=.92;
const AFTERGLOW=1.125;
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

// Advance by elapsed time, never by absolute clock / a changing duration.
// Rotation, resizing and new prices must not restart a flight.
function advance(clock,duration){
  let dt=clock.dt;
  if(clock.phase<CONTACT_PHASE){
    const left=(1-clock.phase/CONTACT_PHASE)*duration;
    if(dt<left){
      clock.phase+=dt*CONTACT_PHASE/duration;
      return clock.phase/CONTACT_PHASE;
    }
    dt-=left;
    clock.phase=CONTACT_PHASE;
  }
  clock.phase+=dt*(1-CONTACT_PHASE)/AFTERGLOW;
  if(clock.phase>=1){
    clock.phase=(clock.phase-1)*AFTERGLOW/(1-CONTACT_PHASE)*CONTACT_PHASE/duration;
  }
  return Math.min(1,clock.phase/CONTACT_PHASE);
}

// Guided approach to a moving quote. Units: planet radii, GM=1, density=1.
// The screen arc is constrained by the cards. Integrate work along its 3D
// lift, not an unconstrained orbit. The atmosphere is exaggerated for display.
const STEPS=40;
const times=new Float64Array(STEPS+1);
const speeds=new Float64Array(STEPS+1);
const densities=new Float64Array(STEPS+1);
const cores=new Float64Array(STEPS+1);
function entry(sx,sy,cx,cy,u,v,body,surface,size,f,clock) {
  const R=body.r, ground=surface/R;
  const dx=(u-body.x)/R, dy=(v-body.y)/R;
  const within=surface>0 && Math.hypot(dx,dy)<=ground+1e-7;
  const depth=within ? Math.sqrt(Math.max(0,ground*ground-dx*dx-dy*dy)) : 0;
  const initial=.08+.92*size;
  let core=initial, px,py,pz,prev,incidence=0;
  for(let i=0;i<=STEPS;i++){
    const t=i/STEPS, q=1-t;
    const x=(q*q*sx+2*q*t*cx+t*t*u-body.x)/R;
    const y=(q*q*sy+2*q*t*cy+t*t*v-body.y)/R;
    // Keep the approach above local relief until the first surface contact.
    const shell=ground+q*.5;
    const z=Math.max(depth+q*1.5,Math.sqrt(Math.max(0,shell*shell-x*x-y*y)));
    const r=Math.hypot(x,y,z);
    densities[i]=Math.exp(-Math.max(0,r-ground)/.075);
    if(i===0) speeds[i]=1.2;
    else {
      const ds=Math.hypot(x-px,y-py,z-pz);
      const density=Math.exp(-Math.max(0,(prev+r)*.5-ground)/.075);
      // Gravitational work, quadratic drag (A/m proportional to 1/core)
      // and heat flux proportional to density * speed^3 integrated over dt.
      const free=Math.max(.05,speeds[i-1]**2+2*(1/r-1/prev));
      const column=density*ds;
      speeds[i]=Math.sqrt(free)*Math.exp(-.18*column/Math.max(.08,core));
      core=Math.max(0,core-.85*column*free);
      times[i]=times[i-1]+2*ds/(speeds[i-1]+speeds[i]);
      if(i===STEPS) incidence=Math.max(0,((px-x)*x+(py-y)*y+(pz-z)*z)/(ds*r));
    }
    cores[i]=core;
    px=x; py=y; pz=z; prev=r;
  }
  const duration=times[STEPS]*TIME_SCALE;
  if(clock) f=advance(clock,duration);
  const target=f*times[STEPS];
  let i=1;
  while(i<STEPS && times[i]<target)i++;
  const mix=(target-times[i-1])/(times[i]-times[i-1]);
  const head=(i-1+mix)/STEPS;
  const remaining=cores[i-1]+mix*(cores[i]-cores[i-1]);
  const mass=4*Math.PI/3*remaining**3;
  const speed=speeds[i-1]+mix*(speeds[i]-speeds[i-1]);
  const contact=within && f>=1 && remaining>0 && prev<=ground+1e-7;
  const density=densities[i-1]+mix*(densities[i]-densities[i-1]);
  return {head,duration,density,remaining,mass,speed,incidence,contact,depth,
    energy:contact ? .5*mass*speed**2 : 0};
}

// Closed-form particle ages keep the same paths after dropped frames.
// A faint wake links the card to the nucleus without stroking the curve.
function wake(ctx,sx,sy,cx,cy,u,v,head,phase,alpha,color,length,count){
  ctx.fillStyle=color;
  for(let j=0;j<count;j++){
    const age=(j/count+phase*2)%1;
    const [x,y]=onArc(sx,sy,cx,cy,u,v,head*(1-age));
    const drift=age*age*length*(.025+.035*(j%3));
    ctx.globalAlpha=alpha*.58*(1-age)*Math.min(1,age*16);
    ctx.fillRect(x+ANTI_SUN[0]*drift,y+ANTI_SUN[1]*drift,1.3,1.3);
  }
  for(let j=0;j<count;j++){
    const age=(j/count+phase*(j%2?3:2))%1;
    const dust=j%2, distance=length*(dust ? .38*age*age:age);
    const [x,y]=onArc(sx,sy,cx,cy,u,v,head*(1-(dust ? .24:0)*age));
    const scatter=Math.sin(j*17)*length*age*(dust ? .07:.014);
    ctx.fillStyle=dust?'#ffe4b8':'#c0eaff';
    ctx.globalAlpha=alpha*.75*(1-age)*Math.min(1,age*12);
    ctx.fillRect(x+ANTI_SUN[0]*distance-scatter,y+ANTI_SUN[1]*distance+scatter,1.2,1.2);
  }
}

function anchoredComet(ctx, sx, sy, cx, cy, u, v, phase, color, opacity, body, size = 0.5, activity = 0.5, surfaceRadius,clock) {
  const scale = 0.6 + 0.8 * Math.max(0, Math.min(1, size));
  const active = Math.max(0, Math.min(1, activity));
  opacity *= 0.55 + 0.45 * active;

  let progress = Math.min(1, phase / CONTACT_PHASE);
  const flight=body && surfaceRadius>0
    ? entry(sx,sy,cx,cy,u,v,body,surfaceRadius,(scale-.6)/.8,progress,clock) : null;
  if(clock){
    // Orbit-only markers have no landing surface.
    if(!flight)advance(clock,window.orbitSparkDuration(sx,sy,cx,cy,u,v,body));
    phase=clock.phase;
    progress=Math.min(1,phase/CONTACT_PHASE);
  }
  if(phase<=0 || phase>=1)return;
  const head=flight?.head ?? gravityHead(sx,sy,cx,cy,u,v,body,progress);
  // A fully ablated grain disappears before landing.
  const survival=flight ? Math.min(1,flight.remaining/.05) : 1;
  opacity*=survival;
  if(!opacity)return;
  const impact = Math.max(0, (phase - CONTACT_PHASE) / (1 - CONTACT_PHASE));
  const fadeIn = Math.min(1, phase * 18);
  const brightness = opacity * fadeIn * (1 - impact) ** 2;
  const [x, y] = onArc(sx, sy, cx, cy, u, v, head);
  ctx.save();
  const [vx, vy] = velocity(sx, sy, cx, cy, u, v, head);
  // A long tail, about the planet's size, that brightens as the comet heats up.
  const tailLength = (body ? body.r * 1.1 * (0.6 + 0.4 * progress) : 12 + 22 * progress) * (0.75 + 0.25 * scale) * (0.6 + 0.7 * active);
  if (brightness > 0.01) tails(ctx, x, y, vx, vy, tailLength, brightness);

  if(brightness>.01)wake(ctx,sx,sy,cx,cy,u,v,head,phase,brightness,color,tailLength,body?.crowded?8:18);
  const cooling = (1 - impact) ** 1.5;
  const contact=flight?.contact;
  const strength=contact ? Math.min(1,(flight.energy*flight.incidence)**.2) : 0;
  const flash=Math.min(1,impact*10)*cooling*strength;
  const heat=flight ? Math.min(1,flight.speed**3*flight.density) : 0;
  const radius=(5+7*heat+21*impact*strength)*scale;
  ctx.globalAlpha=opacity*Math.min(1,fadeIn*(.55+.45*heat)*cooling+flash*.45);
  headGlow(ctx,x,y,radius,color);
  if(!impact){
    ctx.fillStyle='#fff';
    const r=.65+(flight?.remaining ?? scale*.5);
    ctx.beginPath();
    ctx.arc(x,y,r,0,Math.PI*2);
    ctx.fill();
  }
  if(contact && impact>0){
    ctx.globalAlpha=opacity*flash;
    ctx.strokeStyle=color;
    ctx.lineWidth=1;
    // Energy-dependent blast radius ~ (E t²)^1/5 projected onto the tangent plane.
    const spread=Math.min(surfaceRadius*.38,body.r*.32*strength*impact**.4);
    ctx.beginPath();
    ctx.ellipse(x,y,spread,spread*Math.min(1,flight.depth*body.r/surfaceRadius),
      Math.atan2(y-body.y,x-body.x)+Math.PI/2,0,2*Math.PI);
    ctx.stroke();
    ctx.fillStyle='#ecf7ff';
    const heading=Math.atan2(vy,vx);
    for(let i=-3;i<=3;i++){
      const angle=heading+i*(.28+.2*flight.incidence);
      const distance=body.r*strength*(.24+.04*Math.abs(i))*impact;
      // Ballistic height v*t - g*t²/2 along the local outward normal.
      const lift=(.52+.035*i)*strength*impact-.55*impact*impact;
      if(lift<0)continue;
      ctx.beginPath();
      ctx.arc(x+Math.cos(angle)*distance+(x-body.x)*lift,
              y+Math.sin(angle)*distance+(y-body.y)*lift,1-impact*.7,0,2*Math.PI);
      ctx.fill();
    }
  }
  ctx.restore();
}

// Independent metric sparks: a short faint path, a head and anti-sun tails.
function comet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,anchored=false,body=null,size,activity,surfaceRadius,clock) {
  if (anchored) {
    anchoredComet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,body,size,activity,surfaceRadius,clock);
    return;
  }
  const flight=phase*1.23;
  if(flight<=0 || flight>1)return;
  const head=body ? gravityHead(sx,sy,cx,cy,u,v,body,flight) : flight;
  const envelope=Math.min(1,flight/.17,(1-flight)/.20);
  const alpha=opacity*envelope*envelope*(3-2*envelope);
  const [x,y]=onArc(sx,sy,cx,cy,u,v,head);

  ctx.save();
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
// Secondary marker sparks also use the local radius as their length unit.
window.orbitSparkDuration=(sx,sy,cx,cy,u,v,body)=>entry(sx,sy,cx,cy,u,v,body,body.r,.5,1).duration;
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
    const body={x,y,r:size*planetRadius,crowded:labels.length>20};
    for(const item of labels){
      const live=nodes.get(item.id);
      const want=live && !item.cached ? 1 : 0;
      let state=shown.get(item.id);
      if(!state){
        if(!want)continue;
        state={alpha:0,at:time,phase:item.phaseOffset};
        shown.set(item.id,state);
      }
      const step=Math.max(0,Math.min(.25,time-state.at))/.45;
      state.dt=step*.45;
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
      const phase=state.phase;
      comet(ctx,sx,sy,cx,cy,u,v,phase,color,fade*(labels.length>20 ? .68 : 1),true,body,item.size,item.activity,p[2]>=0 && p[3]>0 ? p[3]*size : undefined,state);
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
        card.dataset.traceId=item.id;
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
