// Bind a fixed label to the same projected point as the moving price marker.
// Geometry is measured on resize, never inside the animation loop.
window.createTraceMap = function(canvas, choose) {
  const host=canvas.closest('.trace-map');
  if(!host)return {set(){},draw(){},destroy(){}};
  const center=host.querySelector('.trace-center');
  const list=host.querySelector('.trace-list');
  const layer=host.querySelector('.trace-overlay');
  const pen=layer.getContext('2d');
  let labels=[], key='', layout, latest, selected;
  function measure(){
    const rect=host.getBoundingClientRect(), map=canvas.getBoundingClientRect();
    if(!layer.clientWidth || !rect.width || !map.width){layout=null;return;}
    const scale=Math.min(2,devicePixelRatio,4096/rect.height);
    layer.width=Math.round(rect.width*scale);
    layer.height=Math.round(rect.height*scale);
    pen.setTransform(scale,0,0,scale,0,0);
    layout={x:map.left-rect.left+map.width/2,y:map.top-rect.top+map.height/2,size:map.width,w:rect.width,h:rect.height};
    for(const item of labels){
      const box=item.button.getBoundingClientRect();
      item.x=(item.left?box.right:box.left)-rect.left;
      item.y=box.top-rect.top+box.height/2;
    }
    if(latest)paint(...latest);
  }
  function paint(nodes,t,still){
    if(!layout)return;
    const {x,y,size,w,h}=layout;
    pen.clearRect(0,0,w,h);
    for(const [i,item] of labels.entries()){
      const p=nodes.get(item.id);
      if(!p)continue;
      const u=x+p[0]*size,v=y+p[1]*size;
      const sx=item.x,sy=item.y;
      const cx=sx+(u-sx)*.44,cy=sy+(v-sy)*.12+(item.left?-9:9);
      const focus=selected===item.id;
      const alpha=(focus ? .98:.54)*(.38+.62*Math.min(1,Math.max(0,.5+p[2]*2)));
      pen.globalAlpha=alpha;
      pen.strokeStyle=item.color;
      pen.lineWidth=focus?1.65:1;
      pen.beginPath();
      pen.moveTo(sx,sy);
      pen.quadraticCurveTo(cx,cy,u,v);
      pen.stroke();
      pen.fillStyle=item.color;
      pen.beginPath();
      pen.arc(u,v,focus?3:2,0,Math.PI*2);
      pen.fill();
      if(still || item.cached)continue;
      const phase=(t*.48+i*.618034)%1;
      for(let k=4;k>=0;k--){
        const a=phase-k*.018,b=1-a;
        if(a<0)continue;
        pen.globalAlpha=Math.min(1,alpha*2)*(1-k/5)*Math.min(1,b*10,a*12);
        pen.fillStyle=k?item.color:'#fff';
        pen.beginPath();
        pen.arc(b*b*sx+2*a*b*cx+a*a*u,b*b*sy+2*a*b*cy+a*a*v,k?1.4:2,0,Math.PI*2);
        pen.fill();
      }
    }
    pen.globalAlpha=1;
  }
  const observer=new ResizeObserver(measure);
  observer.observe(host);
  observer.observe(canvas);
  observer.observe(layer);
  return {
    set(items,active){
      const signature=JSON.stringify(items);
      if(signature!==key){
        key=signature;
        const rows=Math.max(1,Math.ceil(items.length/2));
        center.style.setProperty('--trace-rows',rows);
        labels=items.map((item,i)=>{
          const left=i<rows,button=document.createElement('button');
          button.type='button';
          button.className='trace-label';
          button.style.setProperty('--trace-color',item.color);
          button.style.setProperty('--trace-col',left?1:3);
          button.style.setProperty('--trace-row',i%rows+1);
          button.textContent=item.label;
          button.title=item.title||item.label;
          if(item.note){
            const small=document.createElement('small');
            small.textContent=item.note;
            button.append(small);
          }
          button.disabled=!item.selectable;
          if(item.selectable)button.onclick=()=>choose(item.id);
          return {...item,button,left};
        });
        list.replaceChildren(...labels.map(x=>x.button));
        measure();
      }
      selected=active;
      for(const item of labels)if(item.selectable)item.button.setAttribute('aria-pressed',String(item.id===active));
    },
    draw(nodes,t,still){latest=[nodes,t,still];paint(nodes,t,still);},
    destroy(){observer.disconnect();latest=null;}
  };
};
