// Rotate the mesh beneath three fixed price markers. Distance from the
// reference sphere uses one common linear scale for the selected security.
window.mountHoldingPlanet = function (canvas) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return {update(){}, destroy(){}};
  const tau = Math.PI*2;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const vertices = Array.from({length:760}, (_,i) => {
    const y = (i+.5)/380-1;
    const r = Math.sqrt(1-y*y), a = i*2.399963;
    return {x:r*Math.cos(a),y,z:r*Math.sin(a),edges:[]};
  });
  vertices.forEach((p,i) => {
    for (let j=Math.max(0,i-65); j<i; j++) {
      const q = vertices[j];
      if ((p.x-q.x)**2+(p.y-q.y)**2+(p.z-q.z)**2 < .023) p.edges.push(q);
    }
  });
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
    for (const mark of marks) mark.height=mark.to+(mark.from-mark.to)*(1-progress)**3;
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
    const c=Math.cos(time*.29), s=Math.sin(time*.29);
    for(const p of vertices) {
      const x=p.x*c-p.z*s;
      p.depth=p.x*s+p.z*c;
      let r=82;
      for(const mark of marks) {
        const alignment=Math.max(0,x*mark.cos+p.y*mark.sin);
        r+=mark.height*alignment**36;
      }
      p.u=x*r;
      p.v=p.y*r;
    }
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
    for(const mark of marks) {
      const r=82+mark.height;
      const x=r*mark.cos,y=r*mark.sin;
      const sx=mark.left?-147:147, sy=mark.labelY;
      const cx=(x+sx)/2,cy=sy*.7+y*.3-13;
      const color=quote.cached||!mark.height?"#d3e9ff":mark.height>0?"#ff9ab0":"#67e2bd";
      ctx.lineWidth=1.1;
      ctx.strokeStyle=color;
      ctx.beginPath();
      ctx.moveTo(sx,sy);
      ctx.quadraticCurveTo(cx,cy,x,y);
      ctx.stroke();
      const u=(time*.52+mark.angle+tau)%1;
      ctx.globalAlpha=Math.sin(Math.PI*u);
      glow((1-u)**2*sx+2*u*(1-u)*cx+u*u*x,(1-u)**2*sy+2*u*(1-u)*cy+u*u*y,8);
      ctx.globalAlpha=1;
      glow(x,y,10);
      ctx.fillStyle=color;
      ctx.beginPath();
      ctx.arc(x,y,3,0,tau);
      ctx.fill();
      ctx.font="bold 14px monospace";
      ctx.textAlign="center";
      ctx.fillText(mark.name,mark.left?-167:167,sy+5);
      const age=time-mark.burst;
      if(age<1){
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
    if(reduced.matches||quote.paused)started=time-1;
    draw();
    if(!reduced.matches&&!quote.paused)frame=requestAnimationFrame(tick);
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
      const fields=[["H",next.high,-2.17,-73],["L",next.low,2.26,91],["NOW",next.price,.22,37]];
      const available=fields.filter(([,value])=>next.base>0 && Number.isFinite(value) && value>0);
      const span=Math.max(.05,...available.map(([,v])=>Math.abs(v/next.base-1)));
      marks=available.map(([name,value,angle,labelY])=>{
        const to=33*(value/next.base-1)/span;
        const previous=same && marks.find(m=>m.name===name);
        const breakout=previous && (name==="H" && value>previous.value || name==="L" && value<previous.value);
        return {name,value,angle,labelY,left:name!=="NOW",to,from:previous?previous.height:to,height:to,
          cos:Math.cos(angle),sin:Math.sin(angle),burst:breakout?time:-Infinity};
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
