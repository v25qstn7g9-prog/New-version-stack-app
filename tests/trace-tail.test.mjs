import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('流光沿弧前進，無固定實線，接觸地表後淡出',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  function frame(phase, surfaceRadius=100){
    const starts=[], heads=[], rings=[];
    const gradient={addColorStop(){}};
    const ctx={save(){},restore(){},beginPath(){},stroke(){},arc(){},fill(){},fillRect(){},
      createLinearGradient(){return gradient;},
      createRadialGradient(x,y){heads.push([x,y,this.globalAlpha]);return gradient;},
      moveTo(x,y){starts.push([x,y]);},
      lineTo(){},quadraticCurveTo(){assert.fail("不可畫固定引線");},
      ellipse(x,y,r){rings.push([x,y,r]);}};
    scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,phase,'#eeeeff',1,true,{x:90,y:20,r:100},.5,.5,surfaceRadius);
    return {starts,heads,rings};
  }
  const early=frame(.16), middle=frame(.32), late=frame(.48), contact=frame(.64), impact=frame(.82);

  assert.ok(middle.heads[0][0]>early.heads[0][0] && late.heads[0][0]>middle.heads[0][0]);
  assert.equal(late.rings.length,0);
  assert.equal(frame(.82,0).rings.length,0, '離球軌道上的標記沒有撞擊環');
  assert.equal(frame(.82,10).rings.length,0, '光頭在球面之外掠過時沒有撞擊環');
  assert.deepEqual(contact.heads[0].slice(0,2),[110,20]);
  assert.deepEqual(impact.rings[0].slice(0,2),[110,20]);
  assert.ok(impact.heads[0][2]<contact.heads[0][2]);
  assert.ok(impact.heads[0][2]>.3, '撞擊約半秒後仍看得到餘光');
  assert.ok(frame(.94).heads[0][2]<impact.heads[0][2]);
  assert.equal(frame(1).heads.length,0);
});

test('彗尾背向光源，與飛行方向無關；撞擊碎屑往前方噴',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  const left=scope.window.cometTailDirections(-1,0), right=scope.window.cometTailDirections(1,0);
  assert.deepEqual([...left.ion],[...right.ion]);
  assert.ok(left.ion[0]>0 && left.ion[1]>0, '光源在左上，離子尾朝右下');
  assert.ok(left.dust[0]>0, '塵埃尾偏向來的方向');
  const dots=[];
  const gradient={addColorStop(){}};
  const ctx={save(){},restore(){},beginPath(){},stroke(){},fill(){},fillRect(){},moveTo(){},lineTo(){},quadraticCurveTo(){assert.fail("不可畫固定引線");},ellipse(){},
    createLinearGradient(){return gradient;},createRadialGradient(){return gradient;},
    arc(x,y){dots.push([x,y]);}};
  scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,.82,'#eeeeff',1,true,{x:200,y:20,r:100},.5,.5,100);
  const [mx,my]=dots.reduce(([a,b],[x,y])=>[a+x/dots.length,b+y/dots.length],[0,0]);
  assert.ok((mx-110)*50+(my-20)*-40>0, '碎屑平均位置在入射方向前方');
});

const {quotePoint}=vm.runInNewContext(readFileSync(new URL('../holding-planet.js',import.meta.url),'utf8').split('window.mountHoldingPlanet')[0]+'return {quotePoint};})();');

test('最新價沿球面追蹤日內低高點，無區間時保留原位',()=>{
  const points=[[0,1,0],[0,0,1],[1,0,0]];
  const at=(price,low=90,high=110)=>[...quotePoint(points,[0,1,2],{low,high},price)];
  assert.deepEqual(at(90),points[0]);
  assert.deepEqual(at(110),points[2]);
  assert.ok(at(95)[0]<at(105)[0]);
  assert.ok(Math.abs(Math.hypot(...at(103))-1)<1e-9);
  assert.deepEqual(at(100,100,100),points[1]);
  assert.deepEqual(at(100,null,110),points[1]);
});

test('彗星速度照能量守恆（vis-viva）：越靠近星球越快，比例符合公式',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  const head=scope.window.cometGravityHead;
  const body={x:0,y:0,r:100};
  // Straight radial fall from r=300 to the surface at r=100.
  const at=f=>head(300,0,200,0,100,0,body,f);
  assert.equal(at(0),0);
  assert.equal(at(1),1);
  for(let f=.05;f<1;f+=.05) assert.ok(at(f)>at(f-.05));
  const speed=f=>(at(f+.005)-at(f-.005))/.01;
  const ratio=speed(.995)/speed(.005);
  // v² = μ(2/r − 1/a), a = 300: v(100)/v(300) = √5.
  assert.ok(Math.abs(ratio/Math.sqrt(5)-1)<.1, `ratio ${ratio}`);
});

test('彗尾很長：約星球半徑長，離子尾背向光源，塵埃尾較短',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  const ends=[];
  const gradient={addColorStop(){}};
  const ctx={save(){},restore(){},beginPath(){},stroke(){},fill(){},fillRect(){},moveTo(){},quadraticCurveTo(){assert.fail("不可畫固定引線");},ellipse(){},arc(){},
    createLinearGradient(x0,y0,x1,y1){ends.push([x1,y1]);return gradient;},createRadialGradient(){return gradient;},lineTo(){}};
  // Head reaches the surface point (110,20) at contact; planet radius 100.
  scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,.64,'#eeeeff',1,true,{x:200,y:20,r:100});
  const lengths=ends.map(([x,y])=>Math.hypot(x-110,y-20));
  const ion=Math.max(...lengths), dust=Math.min(...lengths);
  assert.ok(ion>100 && ion<=111, `ion ${ion}`);
  assert.ok(dust<ion*.7, `dust ${dust}`);
  const [ix,iy]=ends[lengths.indexOf(ion)];
  assert.ok(ix>110 && iy>20, '離子尾朝右下，背向左上的光源');
});

test('彗星大小：依對數規模放大光頭與彗尾，沒有規模的用中間大小',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  function measure(size){
    const radii=[], ends=[];
    const gradient={addColorStop(){}};
    const ctx={save(){},restore(){},beginPath(){},stroke(){},fill(){},fillRect(){},moveTo(){},lineTo(){},quadraticCurveTo(){assert.fail("不可畫固定引線");},ellipse(){},arc(){},
      createLinearGradient(x0,y0,x1,y1){ends.push(Math.hypot(x1-110,y1-20));return gradient;},
      createRadialGradient(x,y,r0,x1,y1,r){radii.push(r);return gradient;}};
    scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,.64,'#eeeeff',1,true,{x:200,y:20,r:100},size);
    return {head:radii[0],tail:Math.max(...ends)};
  }
  const small=measure(0), mid=measure(.5), big=measure(1), none=measure(undefined);
  assert.ok(small.head<mid.head && mid.head<big.head);
  assert.ok(small.tail<big.tail);
  assert.equal(none.head,mid.head);
  assert.ok(big.head/small.head>2 && big.head/small.head<2.5, '大小差距有上限，不會蓋住星球');
});

test('今天動得越大，彗星越亮、彗尾越長',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  function measure(activity){
    const alphas=[], ends=[];
    const gradient={addColorStop(){}};
    const ctx={save(){},restore(){},beginPath(){},stroke(){},fill(){},fillRect(){},moveTo(){},lineTo(){},quadraticCurveTo(){assert.fail("不可畫固定引線");},ellipse(){},arc(){},
      createLinearGradient(x0,y0,x1,y1){ends.push(Math.hypot(x1-110,y1-20));return gradient;},
      createRadialGradient(){alphas.push(this.globalAlpha);return gradient;}};
    scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,.64,'#eeeeff',1,true,{x:200,y:20,r:100},.5,activity);
    return {glow:alphas[0],tail:Math.max(...ends)};
  }
  const calm=measure(0), busy=measure(1);
  assert.ok(busy.glow>calm.glow);
  assert.ok(busy.tail>calm.tail*1.8);
  assert.equal(measure(undefined).tail,measure(.5).tail);
});

test('遠方太陽使離子尾平行，塵埃尾仍依飛行方向彎曲',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  const tail=scope.window.cometTailDirections;
  const body={x:0,y:0,r:82};
  const a=tail(1,0,-150,100,body), b=tail(0,-1,150,-100,body);
  assert.deepEqual([...a.ion],[...b.ion]);
  assert.ok(a.ion[0]>0 && a.ion[1]>0, '離子尾朝遠離左上角光源的方向');
  const angle=([x,y])=>Math.atan2(y,x)*180/Math.PI;
  assert.ok(Math.abs(angle(a.dust)-angle(b.dust))>20, '飛行方向不同，塵埃尾彎向不同');
  const away=tail(...a.ion);
  assert.deepEqual([...away.dust],[...away.ion]);
});

const {entry,advance}=vm.runInNewContext(readFileSync(new URL('../traces.js',import.meta.url),'utf8')
  .split('window.drawOrbitComet')[0]+'return {entry,advance};})();');
const fall=(f,size=.5,start=3,R=100)=>entry(start*R,0,(start+.5)*R/2,0,.5*R,0,{x:0,y:0,r:R},R,size,f);

test('兩端共用重力時間尺度，縮放不改變飛行時間，長程需要更多時間',()=>{
  assert.ok(fall(1,.5,4).duration>fall(1,.5,2).duration);
  assert.ok(fall(.7).speed>fall(.2).speed);
  for(const R of [48,240,420]){
    const x=fall(.6,.5,3,R);
    assert.ok(Math.abs(x.duration-fall(.6).duration)<1e-9);
    assert.ok(Math.abs(x.head-fall(.6).head)<1e-9);
  }
});

test('大氣燒蝕減少質量，小彗核消散，大彗核依剩餘動能撞擊',()=>{
  assert.equal(fall(.999).energy,0);
  assert.equal(fall(1,0).remaining,0);
  assert.equal(fall(1,0).contact,false);
  assert.equal(fall(1,0).energy,0);
  const large=fall(1,1);
  assert.ok(large.mass<fall(0,1).mass);
  assert.equal(large.energy,.5*large.mass*large.speed**2);
  assert.ok(large.energy>fall(1).energy);
  assert.ok(large.incidence>0 && large.incidence<=1);
});

test('不同更新率下抵達時間一致，變更距離不會跳回起點',()=>{
  for(const fps of [30,60,120]){
    const clock={dt:1/fps,phase:0};
    for(let i=0;i<fps;i++)advance(clock,2);
    assert.ok(Math.abs(clock.phase-.32)<1e-9);
    advance(clock,4);
    assert.ok(clock.phase>.32 && clock.phase<.33);
  }
});
