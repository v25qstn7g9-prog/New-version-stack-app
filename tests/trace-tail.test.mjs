import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

test('彗尾固定在卡片，光頭沿弧前進，到達後整條淡出',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const scope={window:{}};
  vm.runInNewContext(src,scope);
  function frame(phase){
    const segments=[];
    const ctx={save(){},restore(){},beginPath(){},stroke(){},arc(){},fill(){},
      moveTo(x,y){segments.push({x,y,alpha:this.globalAlpha,width:this.lineWidth});},
      lineTo(x,y){Object.assign(segments.at(-1),{endX:x,endY:y});}};
    scope.window.drawOrbitComet(ctx,10,20,60,60,110,20,phase,'white',1,true);
    return segments;
  }
  for(const phase of [.12,.5,.8,.94]){
    const path=frame(phase), start=path[0], head=path.at(-1);
    assert.deepEqual([start.x,start.y],[10,20]);
    assert.ok(start.alpha>0 && start.alpha<head.alpha && start.width<head.width);
    const t=Math.min(1,phase*1.23);
    assert.ok(Math.abs(head.endX-(10+100*t))<1e-6);
    assert.ok(Math.abs(head.endY-(20+80*t*(1-t)))<1e-6);
  }
  assert.ok(frame(.94)[0].alpha<frame(.83)[0].alpha);
  assert.equal(frame(1).length,0);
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
