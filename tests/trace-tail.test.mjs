import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('彗尾固定在卡片，光頭沿弧前進，到達後整條淡出',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  function frame(phase){
    const starts=[], heads=[], rings=[];
    const gradient={addColorStop(){}};
    const ctx={save(){},restore(){},beginPath(){},stroke(){},arc(){},fill(){},fillRect(){},
      createLinearGradient(){return gradient;},
      createRadialGradient(x,y){heads.push([x,y,this.globalAlpha]);return gradient;},
      moveTo(x,y){starts.push([x,y]);},
      lineTo(){},quadraticCurveTo(){},
      ellipse(x,y,r){rings.push([x,y,r]);}};
    scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,phase,'#eeeeff',1,true);
    return {starts,heads,rings};
  }
  const early=frame(.16), middle=frame(.32), late=frame(.48), contact=frame(.64), impact=frame(.82);
  for(const frame of [early,middle,late,contact,impact]) assert.deepEqual(frame.starts[0],[10,20]);
  assert.ok(late.heads[0][0]-middle.heads[0][0]>middle.heads[0][0]-early.heads[0][0]);
  assert.deepEqual(contact.heads[0].slice(0,2),[110,20]);
  assert.deepEqual(impact.rings[0].slice(0,2),[110,20]);
  assert.ok(impact.heads[0][2]<contact.heads[0][2]);
  assert.ok(impact.heads[0][2]>.3, '撞擊約半秒後仍看得到餘光');
  assert.ok(frame(.94).heads[0][2]<impact.heads[0][2]);
  assert.equal(frame(1).heads.length,0);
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
