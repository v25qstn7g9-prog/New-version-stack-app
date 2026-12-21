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

function visibility(z) {
  const t=Math.max(0,Math.min(1,(z+.24)/.57));
  return t*t*(3-2*t);
}
function onArc(sx,sy,cx,cy,x,y,t) {
  const q=1-t;
  return [q*q*sx+2*t*q*cx+t*t*x,q*q*sy+2*t*q*cy+t*t*y];
}
// Keep the tail readable on approach and let the impact glow cool gradually.
function anchoredComet(ctx, sx, sy, cx, cy, u, v, phase, color, opacity) {
  if (phase <= 0 || phase >= 1) return;
  const progress = Math.min(1, phase / CONTACT_PHASE);
  const head = 0.45 * progress + 0.55 * progress ** 1.45;
  const impact = Math.max(0, (phase - CONTACT_PHASE) / (1 - CONTACT_PHASE));
  const fadeIn = Math.min(1, phase * 18);
  const brightness = opacity * fadeIn * (1 - impact) ** 2;
  const [x, y] = onArc(sx, sy, cx, cy, u, v, head);
  const controlX = sx + (cx - sx) * head;
  const controlY = sy + (cy - sy) * head;
  const length = Math.hypot(y - sy, x - sx) || 1;
  const width = 1.18 * Math.min(1, progress * 5);
  const nx = (sy - y) / length * width;
  const ny = (x - sx) / length * width;
  ctx.save();
  ctx.globalAlpha = brightness;
  const light = ctx.createLinearGradient(sx, sy, x, y);
  light.addColorStop(0, color + '24');
  light.addColorStop(0.58, color + '80');
  light.addColorStop(1, '#f0faff');
  ctx.fillStyle = light;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.quadraticCurveTo(controlX + nx * 0.5, controlY + ny * 0.5, x + nx, y + ny);
  ctx.lineTo(x - nx, y - ny);
  ctx.quadraticCurveTo(controlX - nx * 0.5, controlY - ny * 0.5, sx, sy);
  ctx.fill();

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
  ctx.globalAlpha = Math.min(1, opacity * Math.min(1, Math.min(1, phase * 18) * (0.55 + 0.45 * atmosphericGlow) * cooling + flash * 0.35));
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
    const heading = Math.atan2(cy - v, cx - u);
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

// Independent metric sparks keep their short, freely moving tails.
function comet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,anchored=false) {
  if (anchored) {
    anchoredComet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity);
    return;
  }
  const head=phase*1.23;
  const step=.014;
  ctx.save();
  ctx.lineCap='round';
  ctx.strokeStyle=color;
  for(let k=16;k>=0;k--){
    const t=head-k*step;
    if(t<=0 || t>1)continue;
    const [x,y]=onArc(sx,sy,cx,cy,u,v,t);
    const [a,b]=onArc(sx,sy,cx,cy,u,v,Math.max(0,t-step));
    const power=1-k/17;
    const envelope=Math.min(1,t/.17,(1-t)/.20);
    ctx.globalAlpha=opacity*power*power*envelope*envelope*(3-2*envelope);
    ctx.lineWidth=.55+power*1.9;
    ctx.beginPath();
    ctx.moveTo(a,b);
    ctx.lineTo(x,y);
    ctx.stroke();
    if(k===0){
      ctx.shadowBlur=7;
      ctx.shadowColor=color;
      ctx.fillStyle='#fff';
      ctx.beginPath();
      ctx.arc(x,y,2.15,0,Math.PI*2);
      ctx.fill();
    }
  }
  ctx.restore();
}
window.drawOrbitComet=comet;
window.createTraceMap = function(canvas) {
  const host=canvas.closest('.trace-map');
  const layer=host.querySelector('.trace-overlay');
  const ctx=layer.getContext('2d');
  const lists=[...host.querySelectorAll('.trace-list')];
  let labels=[], signature='', layout, latest;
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
    for(const item of labels){
      const p=nodes.get(item.id);
      if(!p || item.cached)continue;
      const fade=visibility(p[2]);
      if(!fade)continue;
      const u=x+p[0]*size,v=y+p[1]*size;
      const {sx,sy,vertical,color}=item;
      const bend=item.first?-12:12;
      const cx=vertical?sx+(u-sx)*.12+bend:sx+(u-sx)*.48;
      const cy=vertical?sy+(v-sy)*.48:sy+(v-sy)*.12+bend;
      if(still)continue;
      const phase=(time / COMET_CYCLE_SECONDS + item.phaseOffset) % 1;
      comet(ctx,sx,sy,cx,cy,u,v,phase,color,fade*(labels.length>20 ? .68 : 1),true);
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
