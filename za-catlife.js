// Independent cat lives: personality, routes and occasional voluntary interaction.
(function(){
 'use strict';
 if(window.__zaCatLifeCore)return;
 var space=window.__zaCatSpaceCore;if(!space)return;
 // 心情（白貓 data-mood）只調權重：sad＝多休息少衝刺；happy＝多玩多跳；其他／缺值＝relaxed（原權重）。
 var MOOD={relaxed:{rest:1,run:1,row:.72,wait:1,decide:{play:.3,groom:.3,leave:.2,sleep:.2}},
  happy:{rest:.6,run:.8,row:.5,wait:.7,decide:{play:.5,groom:.25,leave:.1,sleep:.15}},
  sad:{rest:1.6,run:1.8,row:.88,wait:1.3,decide:{play:.08,groom:.27,leave:.25,sleep:.4}}};
 function moodOf(s){return MOOD[s.mood]||MOOD.relaxed;}
 function setMood(s,m){s.mood=MOOD[m]?m:'relaxed';}
 function decisionWeights(m){var d=(MOOD[m]||MOOD.relaxed).decide;return{play:d.play,groom:d.groom,leave:d.leave,sleep:d.sleep};}
 function pick(w,r){var t=0,k;for(k in w)t+=w[k];r*=t;for(k in w){r-=w[k];if(r<0)return k;}return 'leave';}
 function log(s,type,extra){s.events.push(Object.assign({t:s.elapsed,type:type},extra||{}));if(s.events.length>80)s.events.shift();}
 function overlap(a,b,size,pad){if(a.hidden||b.hidden)return false;pad=pad||0;return a.x<b.x+size+pad&&a.x+size+pad>b.x&&a.y<b.y+size+pad&&a.y+size+pad>b.y;}
 function create(layout,rng){var s={layout:space.normalizeLayout(layout),rng:rng||Math.random,reduced:false,elapsed:0,social:null,socialWait:14,mood:'relaxed',events:[],actors:[]};
  s.actors=['white','tabby'].map(function(name,i){return{name:name,index:i,x:0,y:0,hidden:true,mode:'observe',clock:0,wait:i?2:7,route:null,routeTime:0,gait:i?3.5:0,facing:i?1:-1,progress:0,history:[],speed:i?1.08:.76,hold:0};});relayout(s,layout);return s;}
 function actorLayout(s,a){var other=s.actors[1-a.index],l=s.layout;var forbid=l.forbid.slice();if(!other.hidden)forbid.push({x:other.x-5,y:other.y-5,w:l.footprint.w+10,h:l.footprint.h+10});return space.normalizeLayout({width:l.width,height:l.height,safeLeft:l.minX-8,safeTop:l.minY-8,safeRight:l.width-l.maxX-l.footprint.w-8,safeBottom:l.height-l.maxY-l.footprint.h-8,footprint:l.footprint,runThreshold:(a.index?l.runThreshold:l.runThreshold*1.6)*moodOf(s).run,allowTextTransit:l.allowTextTransit,protect:l.protect,forbid:forbid});}
 function relayout(s,raw){s.layout=space.normalizeLayout(raw);var size=s.layout.footprint.w;
  s.actors.forEach(function(a){var l=actorLayout(s,a),changed=false;if(a.route&&!space.validateRoute(l,a.route)){a.route=null;changed=true;endSocial(s);}if(a.hidden||!(a.route?space.isLegalTransitPosition(l,a):space.isLegalPosition(l,a))){changed=true;endSocial(s);a.route=null;a.hidden=true;var targets=space.findTargets(l);var p=targets.find(function(p){return !overlap(p,s.actors[1-a.index],size,6);});if(p){a.x=p.x;a.y=p.y;a.hidden=false;}}if(changed){a.hold=0;a.mode=s.reduced?'sleep':'observe';a.wait=2+s.rng()*5;a.clock=0;if(a.pendingWake&&!a.hidden&&!s.reduced)wake(s,a.index);else a.pendingWake=false;}});}
 function begin(s,a,target,directOnly){var l=actorLayout(s,a),r=space.planRoute(l,a,target,{maxNodes:24,directOnly:!!directOnly});if(!r.ok)return false;
  var resting=['observe','groom','sleep','settle'].indexOf(a.mode)>=0;
  a.departure=resting?{elapsed:0,duration:a.mode==='sleep'?2.3:.7,start:a.mode==='sleep'?0:.35}:null;
  if(Math.abs(target.y-a.y)>s.layout.height*.25)a.lastExcursion=s.elapsed;a.route=r;a.routeTime=0;a.clock=0;a.slow=1;a.history.push({x:target.x,y:target.y});if(a.history.length>8)a.history.shift();return true;}
 function roam(s,a,forced,far){if(a.hidden)return false;if(forced&&begin(s,a,forced))return true;var l=actorLayout(s,a);if(s.elapsed-(a.lastExcursion||0)>(a.index?25:50))far=true;var row=!far&&space.findRowTargets?space.findRowTargets(l,a.y):[];var candidates=s.rng()<moodOf(s).row&&row.length?row:space.findTargets(l);if(far){var distant=candidates.filter(function(p){return Math.abs(p.y-a.y)>l.height*.25;});if(distant.length)candidates=distant;}var short=!far&&s.rng()<(a.index?.32:.58),ideal=short?55+s.rng()*65:Math.max(l.width,l.height)*.65;
  candidates.sort(function(p,q){function score(p){var d=Math.hypot(p.x-a.x,p.y-a.y),nov=a.history.length?Math.min.apply(null,a.history.map(function(h){return Math.hypot(p.x-h.x,p.y-h.y);})):200;return -Math.abs(d-ideal)+nov*.15;}return score(q)-score(p);});
  for(var i=0;i<Math.min(20,candidates.length);i++){var p=candidates[i];if(Math.hypot(p.x-a.x,p.y-a.y)<25)continue;if(begin(s,a,p,true))return true;}
  // A partner can temporarily block a corridor. Try a bounded detour rather
  // than retrying the same impossible straight line at every decision.
  for(var j=0;j<Math.min(2,candidates.length);j++)if(Math.hypot(candidates[j].x-a.x,candidates[j].y-a.y)>=25&&begin(s,a,candidates[j],false))return true;
  a.mode='observe';a.wait=6+s.rng()*7;return false;}
 function idle(s,a,mode,wait){a.mode=mode;a.clock=0;a.wait=wait;a.route=null;a.departure=null;a.turn=null;a.pendingWake=false;a.progress=0;if(mode!=='sleep')a.curl=false;}
 // 不同步：另一隻剛開始同一個動作（<0.8 秒）就先坐著看一下再做，不會兩隻同時起同一個動作。
 function act(s,a,mode,wait){var o=s.actors[1-a.index];if(mode!=='sleep'&&!o.hidden&&o.mode===mode&&o.clock<.8){idle(s,a,'observe',.8-o.clock+.3+s.rng()*.6);a.next=mode;a.nextWait=wait;return;}idle(s,a,mode,wait);}
 function wake(s,index){var a=s.actors[index];if(s.reduced||!a||a.hidden)return;endSocial(s);if(a.route){a.pendingWake=true;return;}idle(s,a,'wake',1.7+a.index*.3);a.hold=0;}
 // An interrupted crossing cannot rest over soft content. Use the same safe
 // endpoint policy as reduced motion, including hiding if both ends are blocked.
 function landRoute(s,a){if(!a.route)return;var l=actorLayout(s,a),ends=[a.route.from,a.route.to].sort(function(p,q){return Math.hypot(p.x-a.x,p.y-a.y)-Math.hypot(q.x-a.x,q.y-a.y);}),ground=ends.find(function(p){return space.isLegalPosition(l,p);});if(ground){a.x=ground.x;a.y=ground.y;}else a.hidden=true;}
 function reduce(s,on){s.reduced=on;endSocial(s);s.actors.forEach(function(a){if(on&&a.route)landRoute(s,a);a.route=null;a.hold=0;idle(s,a,on?'sleep':'wake',on?999:1.7+a.index*.6);});}
 // 靠近夥伴時慢下來：距離 3.5 個身長以內線性減速，最慢 0.3 倍（不會停住）。
 function slowFor(a,o,fw){return Math.max(.3,Math.min(1,(Math.hypot(o.x-a.x,o.y-a.y)-fw)/(2.5*fw)));}
 function endSocial(s){if(!s.social)return;s.actors.forEach(function(a){a.hold=0;if(a.purpose==='social'){a.purpose=null;}if(a.wait>20&&a.mode!=='sleep')a.wait=1+s.rng()*3;if(a.nextWait>20)a.nextWait=1+s.rng()*3;});s.social=null;}
 function gather(s){var initiator=s.rng()<.8?1:0,a=s.actors[initiator],b=s.actors[1-initiator];if(a.hidden||b.hidden||a.route||b.route||b.mode==='wake'||a.mode==='wake'||a.mode==='sleep'||a.mode==='settle'||(b.mode==='sleep'&&b.clock<15))return;var nudge=b.mode==='sleep';
  var size=s.layout.footprint.w,gap=size+10,options=[{x:b.x+gap,y:b.y},{x:b.x-gap,y:b.y}];
  options.sort(function(p,q){return Math.hypot(p.x-a.x,p.y-a.y)-Math.hypot(q.x-a.x,q.y-a.y);});
  for(var p of options){if(begin(s,a,p)){s.social={initiator:initiator,stage:'approach',time:0,plan:[],action:null};b.hold=a.route.duration/a.speed*3+12;if(nudge){idle(s,b,'wake',1.7);b.next='observe';b.nextWait=99;}else idle(s,b,'observe',99);b.facing=b.x<p.x?-1:1;a.purpose='social';a.slow=slowFor(a,b,size);log(s,'approach',{who:initiator});return;}}
 }
 // 靠近後先停下互看（look），再依心情加權決定：玩（撲／回撲→追）、理毛／聞（輪流）、走開、靠著睡。
 function arrived(s,a){a.route=null;a.routeTime=0;a.clock=0;a.slow=1;
  if(a.pendingWake){wake(s,a.index);return;}
  if(a.purpose==='social'&&s.social){a.purpose=null;var b=s.actors[1-a.index];a.facing=a.x<b.x?-1:1;b.facing=-a.facing;
   s.social.stage='look';s.social.time=0;s.social.look=1.2+s.rng()*1.1;idle(s,a,'observe',99);idle(s,b,'observe',99);a.hold=b.hold=99;log(s,'look');
  }else idle(s,a,'observe',((a.index?1:4)+s.rng()*(a.index?4:9))*moodOf(s).wait);
 }
 function decide(s){var so=s.social,i=so.initiator,choice=pick(moodOf(s).decide,s.rng()),j=1-i;so.action=choice;so.stage='act';so.time=0;log(s,'decide',{action:choice});
  var A=s.actors[i],B=s.actors[j];
  if(choice==='play')so.plan=[[0,i,'pounce',1.6],[.8,j,'respond',1.8],[1.6,i,'observe',99],[2.8,i,'chase',0]];
  else if(choice==='groom')so.plan=[[0,i,'groom',2.4],[2.4,i,'observe',99],[2.7,j,'groom',2.2],[4.9,j,'observe',99],[5.3,i,'end',0]];
  else if(choice==='sleep'){so.plan=[[0,i,'settle',1.6],[1.6,i,'sleep',99],[2,j,'settle',1.6],[3.6,j,'sleep',99],[3.7,i,'end',0]];}
  else so.plan=[[0,s.rng()<.5?i:j,'leave',0]];
 }
 function runPlan(s){var so=s.social;while(so.plan.length&&so.plan[0][0]<=so.time){var e=so.plan.shift(),a=s.actors[e[1]],o=s.actors[1-e[1]];
   if(e[2]==='end'){var sleeping=so.action==='sleep';endSocial(s);s.actors.forEach(function(c){if(sleeping&&c.mode==='sleep')c.wait=((c.index?8:11)+s.rng()*(c.index?6:9))*moodOf(s).rest;else c.wait=1+s.rng()*2.5;});return;}
   if(e[2]==='chase'||e[2]==='leave'){a.hold=0;o.hold=0;endSocial(s);if(roam(s,a,null,e[2]==='leave')){log(s,e[2]);if(e[2]==='chase'){var t=a.route.to;o.follow={x:t.x+(a.x<o.x?1:-1)*(s.layout.footprint.w+12),y:t.y};o.wait=.9+s.rng()*.6;}else o.wait=1.5+s.rng()*2;}else{a.wait=1;o.wait=2;}return;}
   idle(s,a,e[2],e[3]);if(e[2]==='sleep')a.curl=true;a.hold=99;log(s,'act',{who:e[1],mode:e[2]});}
 }
 function next(s,a){if(a.next){var n=a.next,w=a.nextWait;a.next=null;a.nextWait=null;idle(s,a,n,w||(n==='settle'?1.7:3.6));return;}
  if(a.mode==='settle'){idle(s,a,'sleep',((a.index?18:42)+s.rng()*(a.index?24:48))*moodOf(s).rest);return;}
  if(a.mode==='sleep'){act(s,a,'wake',1.5+a.index*.5);return;}
  if(a.mode==='invite'||a.mode==='respond'||a.mode==='pounce'||a.mode==='groom'||a.mode==='react'){idle(s,a,'observe',a.index?1.8:3.2);return;}
  if(a.follow){var goal=a.follow;a.follow=null;if(roam(s,a,goal))return;}
  var m=moodOf(s),r=s.rng(),rest=(a.index?.12:.36)*m.rest;
  if(r<rest){act(s,a,'settle',1.8+s.rng()*.6);return;}
  if(r<rest+(a.index?.13:.14)){act(s,a,'observe',(3+s.rng()*7)*m.wait);return;}
  if(r<rest+(a.index?.26:.27)){act(s,a,'groom',3.2+s.rng()*3.8);return;}roam(s,a);
 }
 function step(s,dt){if(s.reduced)return;dt=Math.max(0,Math.min(.05,dt));s.elapsed+=dt;s.socialWait-=dt;
  for(var a of s.actors){if(a.hidden)continue;a.clock+=dt;a.hold=Math.max(0,a.hold-dt);
   if(a.route){
    if(a.departure){
     if(!a.departure.started){var partner=s.actors[1-a.index];if(partner.mode==='wake'&&partner.clock<.9)continue;a.departure.started=true;a.clock=0;}
     a.departure.elapsed+=dt;a.mode='wake';a.progress=a.departure.start+(1-a.departure.start)*Math.min(1,a.departure.elapsed/a.departure.duration);if(a.departure.elapsed>=a.departure.duration)a.departure=null;continue;}
    var old=a.routeTime,o2=s.actors[1-a.index],fw=s.layout.footprint.w;a.slow=a.purpose==='social'?slowFor(a,o2,fw):1;a.routeTime+=dt*a.speed*a.slow;var p=space.sampleRoute(a.route,a.routeTime);var other=s.actors[1-a.index];
    if(-p.facing!==a.facing){
     a.routeTime=old;if(!a.turn){a.turn={elapsed:0,facing:-p.facing};a.clock=0;}a.turn.elapsed+=dt;a.mode='turn';
     if(a.turn.elapsed>=.28){a.facing=a.turn.facing;a.turn=null;}continue;
    }
    if(overlap(p,other,s.layout.footprint.w,5)){a.routeTime=old;a.blocked=(a.blocked||0)+dt;if(a.blocked>1.2){endSocial(s);if(!space.isLegalPosition(actorLayout(s,a),a))landRoute(s,a);var waking=a.pendingWake;idle(s,a,waking?'wake':'observe',waking?1.7+a.index*.3:2+s.rng()*4);}continue;}
    a.blocked=0;if(p.kind!=='hop')a.gait+=Math.hypot(p.x-a.x,p.y-a.y)/(s.layout.footprint.w*(p.kind==='run'?1.15:.72))*8;a.x=p.x;a.y=p.y;a.mode=p.kind==='run'&&a.slow<.7?'walk':p.kind;a.progress=p.progress;a.jumpPhase=p.phase;a.facing=-p.facing;
    if(a.routeTime>=a.route.duration)arrived(s,a);
   }else{a.progress=Math.min(1,a.clock/(a.mode==='settle'?1.6:a.mode==='wake'?1.8:3));a.wait-=dt;if(a.wait<=0&&!a.hold)next(s,a);}
  }
  if(s.social){var so=s.social;so.time+=dt;
   if(so.stage==='look'&&so.time>=so.look)decide(s);
   if(s.social&&s.social.stage==='act')runPlan(s);
   if(s.social&&s.social.time>25)endSocial(s);}
  if(s.socialWait<=0&&!s.social){gather(s);s.socialWait=(16+s.rng()*24)*moodOf(s).wait;}
 }
 // 點貓：睡著（或正在趴下）→ 叫醒；坐著 → 輪流歪頭回應（react）與理毛（groom）。走路中、隱藏或減少動態效果時不理。
 function tap(s,index){var a=s.actors[index];if(s.reduced||!a||a.hidden||a.route)return null;endSocial(s);
  if(a.mode==='sleep'||a.mode==='settle'){wake(s,index);return 'wake';}
  a.taps=(a.taps||0)+1;var m=a.taps%2?'react':'groom';idle(s,a,m,m==='react'?2.6:3.4);a.hold=0;log(s,'tap',{who:index,mode:m});return m;}
 // 這隻貓的框可以點嗎？蓋到任何受保護的按鈕／控制項（layout.forbid）時不行，讓下面的按鈕照常可以按。
 function hitTestable(s,a,paused){if(!s||s.reduced||paused||!a||a.hidden)return false;var f=s.layout.footprint,box={x:a.x,y:a.y,w:f.w,h:f.h};
  return !s.layout.forbid.some(function(r){return box.x<r.x+r.w&&box.x+box.w>r.x&&box.y<r.y+r.h&&box.y+box.h>r.y;});}
 var core=window.__zaCatLifeCore={create:create,step:step,relayout:relayout,wake:wake,reduce:reduce,setMood:setMood,decisionWeights:decisionWeights,overlap:overlap,actorLayout:actorLayout,tap:tap,hitTestable:hitTestable};
 if(typeof document==='undefined')return;
 // DOM integration below is opt-in only once the existing renderer is ready.
 var pair=window.__zaCatPairCore,rt=pair&&pair.runtime;if(!rt)return;
 rt.external=true;rt.stop();
 var css=document.createElement('style');css.textContent=
 '.za-cat-arena.za-cat-fullscreen{position:fixed;inset:0;width:100%;height:100%;z-index:18;pointer-events:none;overflow:hidden;border:0;contain:layout paint}' +
 'html .za-cat-arena.za-cat-fullscreen button.za-photocat{top:0!important;bottom:auto!important;pointer-events:none!important;cursor:default}' +
 // 只有貓自己的框可以點（整片覆蓋層仍然點得穿）；蓋到受保護按鈕時不加這個 class。
 'html .za-cat-arena.za-cat-fullscreen button.za-photocat.za-cat-tappable{pointer-events:auto!important;cursor:pointer}' +
 '.za-cat-pair{contain:layout style}.za-cat-pair-bar{height:auto;min-height:34px;flex-wrap:wrap;justify-content:flex-end}.za-cat-pair-bar>span{margin-right:auto}' +
 'html .premium-header button.za-cat-control{min-width:44px!important;min-height:34px!important;font-size:10px!important;padding:4px 8px!important;border-radius:999px;background:transparent!important;border:1px solid currentColor!important;color:inherit!important}' +
 '.za-cat-safe{position:fixed;pointer-events:none;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}';document.head.appendChild(css);
 rt.arena.classList.add('za-cat-fullscreen');document.body.appendChild(rt.arena);
 [rt.white,rt.tabby].forEach(function(el){el.tabIndex=-1;el.setAttribute('aria-hidden','true');});
 var hide=document.createElement('button');hide.type='button';hide.className='za-cat-control';hide.textContent='收起小貓';hide.setAttribute('aria-pressed','false');rt.bar.appendChild(hide);
 var pet=document.createElement('button');pet.type='button';pet.className='za-cat-control';pet.textContent='叫醒／逗貓';rt.bar.appendChild(pet);
 // 頂端只留一顆小小的貓臉圖示（線條圖示用 CSS 畫；按鈕上的 emoji 會被 clean-ui.js 拿掉，所以不用 emoji），放在標題列右邊（.za-cat-slot）；狀態文字和暫停／收起／叫醒收在點開的小選單裡（標題列瘦身 2026-11-03）。
 var menu=document.createElement('button');menu.type='button';menu.className='za-cat-control za-cat-menu';menu.textContent='';menu.className+=' za-cat-icon';menu.setAttribute('aria-expanded','false');menu.setAttribute('aria-label','小貓選單');menu.title='小貓選單';
 if(typeof rt.bar.insertBefore==='function'&&rt.pause&&rt.pause.parentNode===rt.bar)rt.bar.insertBefore(menu,rt.pause);else rt.bar.appendChild(menu);
 var pop=document.createElement('div');pop.className='za-cat-pop';if(pop.setAttribute)pop.setAttribute('role','group');
 [rt.label,rt.pause,hide,pet].forEach(function(b){if(b&&b.classList&&b!==rt.label)b.classList.add('za-cat-opt');if(b&&typeof pop.appendChild==='function')pop.appendChild(b);});
 rt.bar.appendChild(pop);
 var menuCss=document.createElement('style');menuCss.textContent='.za-cat-pair-bar:not(.za-cat-open) .za-cat-opt{display:none!important}.za-cat-pair-bar:not(.za-cat-open) .za-cat-pop{display:none!important}';document.head.appendChild(menuCss);
 function setOpen(open){var cl=rt.bar.classList;if(!cl)return;cl.toggle('za-cat-open',open);menu.setAttribute('aria-expanded',String(open));}
 menu.addEventListener('click',function(e){var cl=rt.bar.classList;if(!cl)return;if(e&&e.stopPropagation)e.stopPropagation();setOpen(!cl.contains('za-cat-open'));});
 // 點選單外面就收起來。
 document.addEventListener('click',function(e){var cl=rt.bar.classList;if(!cl||!cl.contains('za-cat-open'))return;if(e&&e.target&&rt.bar.contains&&rt.bar.contains(e.target))return;setOpen(false);});
 var safe=document.createElement('i');safe.className='za-cat-safe';document.body.appendChild(safe);
 var life=null,raf=0,last=0,userHidden=false,timer=0,dirty=true,assetError=false,layoutKey='',settling=false,fadeTimer=0;
 var media=window.matchMedia('(prefers-reduced-motion: reduce)');
 function rect(r){return{x:r.left,y:r.top,w:r.width,h:r.height};}
 function measured(){
  var vp=window.visualViewport,w=vp?vp.width:window.innerWidth,h=vp?vp.height:window.innerHeight;var ox=vp?(vp.offsetLeft||0):0,oy=vp?(vp.offsetTop||0):0;function localRect(r){return{x:r.left-ox,y:r.top-oy,w:r.width,h:r.height};}function visible(r){return r.width&&r.height&&r.bottom>oy&&r.top<oy+h&&r.right>ox&&r.left<ox+w;}
  var insets=getComputedStyle(safe),protect=[],forbid=[],size=w<600?53:67;
  var els=document.querySelectorAll('button,a,input,select,textarea,[role=button],[role=dialog],.premium-tabbar,.premium-ai-launcher,svg,canvas,img,video,iframe');
  for(var el of els){if(rt.arena.contains(el)||rt.host.contains(el)||el===safe)continue;var r=el.getBoundingClientRect();if(visible(r)){(el.matches('button,a,input,select,textarea,[role=button],[role=dialog],.premium-tabbar,.premium-ai-launcher')?forbid:protect).push(localRect(r));}}
  // Text and media protect resting places; brief click-through transit can cross them.
  // Controls stay hard barriers. Never read the displayed values.
  // 整塊在畫面外的元素連同裡面的文字一起略過；逐字量整頁會讓捲動和換頁停頓。
  var node,range=document.createRange(),walker=document.createTreeWalker(document.body,5,{acceptNode:function(n){
   if(n.nodeType===3)return n.nodeValue.trim()?1:3;
   if(n===rt.arena||n===rt.host||/^(script|style|noscript)$/i.test(n.nodeName))return 2;
   var b=n.getBoundingClientRect();return b.width&&b.height&&!visible(b)?2:3;
  }});
  while((node=walker.nextNode())){range.selectNodeContents(node);for(var r of range.getClientRects())if(visible(r))protect.push(localRect(r));}
  var hr=rt.host.getBoundingClientRect();if(hr.width&&hr.height)forbid.push(localRect(hr));
  return {width:w,height:h,viewportLeft:ox,viewportTop:oy,allowTextTransit:true,footprint:{w:size,h:size},safeTop:parseFloat(insets.paddingTop)||0,safeBottom:parseFloat(insets.paddingBottom)||0,safeLeft:parseFloat(insets.paddingLeft)||0,safeRight:parseFloat(insets.paddingRight)||0,protect:protect,forbid:forbid};
 }
 var tappable=[false,false];
 function setTappable(i,on){if(tappable[i]===on)return;tappable[i]=on;var cl=(i?rt.tabby:rt.white).classList;if(cl&&cl.toggle)cl.toggle('za-cat-tappable',on);}
 rt.isCollapsed=function(){return userHidden;};
 function assetsReady(){return ['white','tabby'].every(function(n){return !!rt.assets[n];});}
 function draw(){if(!life)return;setMood(life,rt.white.getAttribute&&rt.white.getAttribute('data-mood'));pair.state.size=life.layout.footprint.w;pair.state.time=life.elapsed;pair.state.reduced=life.reduced;
  life.actors.forEach(function(a,i){var p=i?pair.state.tabby:pair.state.white;p.x=a.x;p.y=a.y;p.mode=a.mode;p.frame=a.gait;p.progress=a.progress;p.facing=a.facing;p.clock=a.clock;p.index=i;p.jumpPhase=a.jumpPhase;p.hidden=!!a.hidden;(i?rt.tabby:rt.white).style.visibility=a.hidden?'hidden':'';setTappable(i,hitTestable(life,a,rt.isPaused()||userHidden||assetError));});
  pair.state.phase=life.actors.every(function(a){return a.mode==='sleep';})?'sleep':life.social?'play':'roaming';rt.render();
  var label=assetError?'部分動作素材載入失敗，活動已暫停':userHidden?'小貓已收起':life.actors.every(function(a){return a.hidden;})?'暫時沒有安全空位':life.social?'小貓正在互相陪伴':'白貓悠閒 · 狸花好奇';
  if(rt.label.textContent!==label)rt.label.textContent=label;
 }
 // 兩隻貓都因為沒有安全空位而藏起來時也停下迴圈（影片一起暫停）；之後的 relayout／remeasure 會再呼叫 resume。
 function anyVisible(){return life.actors.some(function(a){return !a.hidden;});}
 function running(){return life&&!document.hidden&&!userHidden&&!rt.isPaused()&&!life.reduced&&!assetError&&assetsReady()&&!dirty&&anyVisible();}
 function stop(){if(raf)cancelAnimationFrame(raf);raf=0;last=0;if(rt.video)rt.video.sleep();}
 function tick(ts){raf=0;if(!running()){stop();return;}if(!last||ts-last>=1000/30){step(life,last?(ts-last)/1000:0);last=ts;draw();}if(running())raf=requestAnimationFrame(tick);else stop();}
 function resume(){if(running()&&!raf){last=0;raf=requestAnimationFrame(tick);}else if(!running())stop();}
 function applyLayout(l,key){
  rt.arena.style.left=l.viewportLeft+'px';rt.arena.style.top=l.viewportTop+'px';rt.arena.style.width=l.width+'px';rt.arena.style.height=l.height+'px';
  if(life){if(key!==layoutKey)relayout(life,l);}else life=create(l,safeRandom);
  layoutKey=key;core.state=life;if(life.reduced!==media.matches)reduce(life,media.matches);
  settling=false;dirty=false;rt.arena.style.visibility=userHidden||!assetsReady()||assetError?'hidden':'';draw();resume();
 }
 function needsReposition(l){
  if(l.viewportLeft!==parseFloat(rt.arena.style.left)||l.viewportTop!==parseFloat(rt.arena.style.top))return true;
  var next=Object.assign({},life,{layout:space.normalizeLayout(l)});
  return life.actors.some(function(a){var local=actorLayout(next,a);
   return a.hidden||!(a.route&&space.validateRoute(local,a.route)?space.isLegalTransitPosition(local,a):space.isLegalPosition(local,a));
  });
 }
 function remeasure(smooth){
  timer=0;var header=document.querySelector('.premium-header .za-cat-slot')||document.querySelector('.premium-header');if(header&&rt.host.parentNode!==header)header.appendChild(rt.host);
  var l=measured(),key=JSON.stringify(l);
  if(smooth&&life&&key!==layoutKey&&needsReposition(l)&&!userHidden&&assetsReady()&&!assetError){
   // Only relocate while fully transparent; never show a teleport after scrolling.
   rt.arena.style.transition=media.matches?'none':'opacity 120ms ease';rt.arena.style.opacity='0';
   fadeTimer=setTimeout(function(){fadeTimer=0;var latest=measured();applyLayout(latest,JSON.stringify(latest));rt.arena.style.transition=media.matches?'none':'opacity 160ms ease';rt.arena.style.opacity='1';},140);
  }else applyLayout(l,key);
 }
 function safeRandom(){return Math.random();}
 // Routine React text/style updates must not blank or restart the animation.
 function invalidate(critical){if(critical===true){dirty=true;stop();}if(!settling&&!timer)timer=setTimeout(remeasure,32);}
 // Scroll and mobile browser chrome can emit many geometry events. Freeze the
 // exact pose until 180ms after the last event, including nested scroll areas.
 function invalidateViewport(){
  if(!settling||fadeTimer){
   settling=true;dirty=true;stop();clearTimeout(fadeTimer);fadeTimer=0;
   setTappable(0,false);setTappable(1,false);
   rt.arena.style.transition='none';rt.arena.style.opacity='1';
  }
  clearTimeout(timer);timer=setTimeout(function(){remeasure(true);},180);
 }
 // 換頁時新舊兩頁並排，手指每動一格就改一次位置：跟捲動一樣，停下來才量。
 function sliding(el){return el.childElementCount>1&&el.firstElementChild.classList.contains('premium-tab');}
 window.__zaPhotoCat.roam.ignoreMutation=function(target){return rt.host.contains(target)||rt.arena.contains(target)||target===safe;};
 rt.onLayout=invalidate;rt.onControl=function(){draw();resume();};rt.onMotion=function(on){if(life){reduce(life,on);draw();resume();}};rt.onAssetError=function(){assetError=true;rt.arena.style.visibility='hidden';stop();draw();};
 hide.addEventListener('click',function(){userHidden=!userHidden;hide.textContent=userHidden?'顯示小貓':'收起小貓';hide.setAttribute('aria-pressed',String(userHidden));rt.arena.style.visibility=userHidden||!assetsReady()||assetError?'hidden':'';if(!userHidden)invalidate(true);draw();resume();});
 pet.addEventListener('click',function(){if(life){wake(life,life.rng()<.7?1:0);draw();resume();}});
 // 點全螢幕的貓（白貓原本的心情反應照舊，由 za-catphoto.js 處理）：睡著就叫醒，否則輪流歪頭／理毛。
 [rt.white,rt.tabby].forEach(function(el,i){el.addEventListener('click',function(){if(!life||!tappable[i])return;if(tap(life,i)){draw();resume();}});});
 document.addEventListener('visibilitychange',function(){if(document.hidden)stop();else invalidate(true);});
 window.addEventListener('scroll',invalidateViewport,{passive:true,capture:true});window.addEventListener('resize',invalidateViewport,{passive:true});
 if(window.visualViewport){window.visualViewport.addEventListener('resize',invalidateViewport,{passive:true});window.visualViewport.addEventListener('scroll',invalidateViewport,{passive:true});}
 if(typeof MutationObserver!=='undefined'){new MutationObserver(function(records){
  var changed=records.filter(function(r){return !window.__zaPhotoCat.roam.ignoreMutation(r.target);});
  if(changed.some(function(r){return sliding(r.target);}))invalidateViewport();else if(changed.length)invalidate();
 }).observe(document.body,{subtree:true,attributes:true,attributeFilter:['class','style','hidden','open']});}
 // Asset completions are rare. A separate callback does not poll or start extra RAFs.
 rt.onAssetsReady=function(){if(life&&!dirty){rt.arena.style.visibility=userHidden||!assetsReady()||assetError?'hidden':'';draw();}resume();};
 remeasure();
})();
