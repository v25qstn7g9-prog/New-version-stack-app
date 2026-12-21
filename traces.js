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
    for(const item of labels){
      const box=item.card.getBoundingClientRect();
      const vertical=getComputedStyle(host).flexDirection==="column";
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
      ctx.strokeStyle=ctx.fillStyle=color;
      ctx.globalAlpha=fade*(labels.length>20 ? .36 : .72);
      ctx.lineWidth=1.15;
      ctx.beginPath();
      ctx.moveTo(sx,sy);
      ctx.quadraticCurveTo(cx,cy,u,v);
      ctx.stroke();
      ctx.globalAlpha=fade;
      ctx.beginPath();
      ctx.arc(u,v,2.4,0,Math.PI*2);
      ctx.fill();
      if(still)continue;
      const phase=(time*.51+i*.618034)%1;
      for(let k=9;k>=0;k--){
        const t=phase-k*.013;
        if(t<0)continue;
        const [px,py]=onArc(sx,sy,cx,cy,u,v,t);
        ctx.globalAlpha=fade*(1-k/10)*Math.min(1,(1-t)*12,t*18);
        ctx.fillStyle=k?color:'#fff';
        ctx.beginPath();
        ctx.arc(px,py,2.1-k*.14,0,Math.PI*2);
        ctx.fill();
      }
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
