import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const script = readFileSync(new URL('../holding-planet.js',import.meta.url),'utf8');
const {profile,relief,project}=vm.runInNewContext(script.split('window.mountHoldingPlanet')[0]+'return {profile,relief,project};})();');
const points=Array.from({length:1200},(_,i)=>{
  const y=(i+.5)/600-1, r=Math.sqrt(1-y*y), a=i*2.399963;
  return [r*Math.cos(a),y,r*Math.sin(a)];
});

test('連號持股分布於球體兩側，指數和各檔有獨立的低、現、高頂點',()=>{
  const rows=Array.from({length:10},(_,i)=>({symbol:String(2300+i),price:100+i,base:100,high:110,low:90}));
  const bands=profile([{index:true,price:38200,base:38100},...rows],points);
  assert.equal(new Set(bands.flatMap(b=>b.sites)).size,33);
  const heights=relief(bands,points);
  const sides=new Set();
  for (const b of bands.slice(1)) {
    const [l,m,h]=b.sites;
    assert.ok(heights[l]<0 && heights[h]>0);
    const front=[],back=[];
    project(front,points[m],heights[m],1,0);
    project(back,points[m],heights[m],-1,0);
    assert.equal(front[2],-back[2]);
    sides.add(Math.sign(front[2]));
  }
  assert.equal(sides.size,2);
  assert.equal(heights[bands[0].sites[0]],0);
  assert.equal(heights[bands[0].sites[2]],0);
  assert.ok(Math.abs(heights[bands[0].sites[1]]-320*100/38100)<1e-5);
});
