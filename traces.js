// One coordinate system for the card edges and the rotating mesh.
// Layout is measured only after a size or quote-label change.
(() => {
function visibility(z) {
  const t=Math.max(0,Math.min(1,(z+.12)/.48));
  return t*t*(3-2*t);
}
function onArc(sx,sy,cx,cy,x,y,t) {
  const q=1-t;
  return [q*q*sx+2*t*q*cx+t*t*x,q*q*sy+2*t*q*cy+t*t*y];
}
// Card trails grow from the label, then fade in place on arrival.
// Independent metric sparks retain their short, freely moving tails.
function comet(ctx,sx,sy,cx,cy,u,v,phase,color,opacity,anchored=false) {
  const flight=phase*1.23;
  const head=anchored ? Math.min(1,flight) : flight;
  const fade=anchored ? Math.max(0,Math.min(1,flight*12,(1.23-flight)/.23)) : 1;
  if(!fade)return;
  const step=anchored ? head/17 : .014;
  ctx.save();
  ctx.lineCap='round';
  ctx.strokeStyle=color;
  for(let k=16;k>=0;k--){
    const t=head-k*step;
    if(t<=0 || t>1)continue;
    const [x,y]=onArc(sx,sy,cx,cy,u,v,t);
    const [a,b]=onArc(sx,sy,cx,cy,u,v,k===16 && anchored ? 0 : Math.max(0,t-step));
    const power=1-k/17;
    ctx.globalAlpha=opacity*(anchored
      ? fade*fade*(3-2*fade)*(.21+.79*power*power)
      : power*power*Math.min(1,t*20,(1-t)*18));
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
    for(const [i,item] of labels.entries()){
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
      const phase=(time*.51+i*.618034)%1;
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
        return {...item,card,first:i<half};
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
