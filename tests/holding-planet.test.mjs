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

test('流光由卡片中心邊緣抵達球面，背面透明且過渡連續',()=>{
  const source=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const {visibility,onArc}=vm.runInNewContext(source.split('window.drawOrbitComet')[0]+'return {visibility,onArc};})();');
  assert.equal(visibility(-1),0);
  assert.equal(visibility(1),1);
  for(let i=-100;i<100;i++) {
    const delta=visibility((i+1)/100)-visibility(i/100);
    assert.ok(delta>=0 && delta<.04);
  }
  assert.deepEqual([...onArc(10,20,50,10,90,80,0)],[10,20]);
  assert.deepEqual([...onArc(10,20,50,10,90,80,1)],[90,80]);
});

test('80 檔加指數不共用價格頂點，切換焦點不移動高低點',()=>{
  const rows=Array.from({length:80},(_,i)=>({symbol:String(i),price:105,base:100,high:108,low:94}));
  const bands=profile([{index:true,price:112,base:110},...rows],points);
  assert.equal(new Set(bands.flatMap(b=>b.sites)).size,243);
  const again=profile(bands.map(b=>({...b.row,selected:b.row.symbol==='19'})),points);
  assert.deepEqual(again.map(b=>b.sites),bands.map(b=>b.sites));
});

test('引線只畫光頭附近的短軌跡與彗尾，沒有跨整條路徑的常駐實線',()=>{
  const src=readFileSync(new URL('../traces.js',import.meta.url),'utf8');
  const comet=vm.runInNewContext(src.split('window.drawOrbitComet')[0]+'return comet;})();');
  const xs=[];
  const gradient={addColorStop(){}};
  const ctx={save(){},restore(){},beginPath(){},stroke(){},arc(){},fill(){},
    createLinearGradient(){return gradient;},
    moveTo(x){xs.push(x);},lineTo(x){xs.push(x);}};
  comet(ctx,0,0,50,0,100,0,.5,'white',1);
  assert.ok(xs.length>0 && Math.min(...xs)>35 && Math.max(...xs)<80);
  xs.length=0;
  comet(ctx,0,0,50,0,100,0,.999,'white',1);
  assert.equal(xs.length,0);
});

test('持股地形以前收為零，放大微幅變動，並在正負 10% 封頂', () => {
  const values = (price, low = 90, high = 110) =>
    Array.from(profile([{ symbol: '2330', price, base: 100, low, high }], points)[0].values);
  assert.deepEqual(values(100), [0, -40, 0, 40, 0]);
  assert.deepEqual(values(100, 80, 120), values(100));
  assert.ok(values(101)[2] > 3.2);
  assert.equal(values(99)[2], -values(101)[2]);
});

test('兩條外環繞同一顆星球：外環較慢，週期平方與半徑立方成正比',()=>{
  const {ringRate,shade,limb}=vm.runInNewContext(script.split('window.mountHoldingPlanet')[0]+'return {ringRate,shade,limb};})();');
  assert.ok(ringRate(147)<ringRate(131));
  assert.ok(Math.abs(ringRate(147)**2*147**3/(ringRate(131)**2*131**3)-1)<1e-9);
  assert.ok(shade(-.44,-.6,.67)>.95, '左上亮面');
  assert.ok(shade(.44,.6,-.67)<.25, '右下暗面');
  for(let z=-.1;z<.2;z+=.01) assert.ok(Math.abs(limb(z+.01)-limb(z))<.15, '球緣連續變化');
});

test('某檔少一輪報價時，其他持股的球面位置不變',()=>{
  const all=['0050','0056','2330','VOO'];
  const rows=list=>[{index:true,price:39500,base:38400},...list.map(symbol=>({symbol,price:101,base:100,low:95,high:105}))];
  const full=profile(rows(all),points,all);
  for(const missing of all){
    const part=profile(rows(all.filter(s=>s!==missing)),points,all);
    for(const band of part){
      const same=full.find(b=>b.row.index ? band.row.index : b.row.symbol===band.row.symbol);
      assert.deepEqual(band.sites,same.sites);
    }
  }
  assert.deepEqual(full.map(b=>b.sites),profile(rows(all),points).map(b=>b.sites));
});
