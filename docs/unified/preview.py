from playwright.sync_api import sync_playwright
from pathlib import Path
from urllib.parse import urlsplit
import os,sys,json
os.environ['PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS']='1'
app='stock'
out=Path('docs/unified')
out.mkdir(parents=True,exist_ok=True)
def route(r):
 u=urlsplit(r.request.url)
 f=root/(u.path.lstrip('/') or 'index.html')
 if u.hostname=='mock.test' and f.is_file() and root.resolve() in f.resolve().parents:
  r.fulfill(path=f)
 elif '/api/' in u.path:
  r.fulfill(json={},status=503)
 else:r.abort()
with sync_playwright() as p:
 for engine in [p.chromium,p.webkit][:1 if 'probe' in sys.argv else 2]:
  b=engine.launch(executable_path='/usr/bin/chromium' if engine==p.chromium else None)
  for phase in (['after'] if 'probe' in sys.argv else ['before','after']):
   root=Path.cwd() if phase=='after' else Path('/tmp/'+app+'-before')
   if (root/'public/index.html').exists():root=root/'public'
   for mode in ('light','dark'):
    t=b.new_page(viewport={'width':390,'height':844},color_scheme=mode,service_workers='block',reduced_motion='reduce')
    t.set_default_timeout(15000)
    t.route('**/*',route)
    t.on('pageerror',lambda e:print('ERROR',str(e)[:130]))
    if app=='stock':t.add_init_script("""localStorage.holdings=JSON.stringify([{id:'mock',symbol:'0050',name:'測試基金',initialShares:100,current:100,shares:100,price:90,cost:70}]); localStorage.dailyRecords='[]'""")
    t.goto('https://mock.test/',wait_until='domcontentloaded')
    t.locator('.portfolio-assistant .premium-ai-launcher').wait_for()
    t.wait_for_timeout(900)
    print(engine.name,mode,phase,t.locator('body').inner_text()[:140],flush=True)
    def shot(name):
     if engine==p.chromium:t.screenshot(path=out/f'{phase}-{mode}-{name}.png',animations='disabled')
    shot('home')
    if app=='stock':
     assert t.locator('.forma-asset-total').first.inner_text().strip()=='—'
     assert t.locator('[data-quick-trade-btn]').first.is_visible()
     if phase=='after' and engine==p.chromium:
      t.locator('[data-quick-trade-btn]').first.click()
      t.locator('[role=dialog]').first.wait_for()
      t.keyboard.press('Escape')
      t.wait_for_timeout(350)
     t.locator('.portfolio-assistant .premium-ai-launcher').click()
     t.locator('.ai-chat-compose textarea').wait_for()
     t.wait_for_timeout(300)
     shot('chat')
     if phase=='after':
      field=t.locator('#portfolio-disclosure + .ai-chat-compose textarea')
      field.fill('合成問題')
      field.dispatch_event('keydown',{'key':'Enter','isComposing':True,'keyCode':229})
      assert field.input_value()=='合成問題'
      for width in [320,375,390,430,1366]:
       for scale in [100,150]:
        t.set_viewport_size({'width':width,'height':510})
        t.evaluate(f"document.documentElement.style.setProperty('font-size','{scale}%','important')")
        field.focus()
        t.wait_for_timeout(90)
        assert t.locator('#portfolio-disclosure').evaluate("""e=>{let r=e.getBoundingClientRect();return r.top>=0 && r.bottom<=innerHeight && r.right<=innerWidth && e.scrollWidth<=e.clientWidth && e.scrollHeight<=e.clientHeight && document.documentElement.scrollWidth<=innerWidth}"""),(width,scale)
        if width==320 and scale==150:shot('keyboard')
      print('PASS 10')
      # Simulate a software keyboard without changing the layout viewport.
      t.set_viewport_size({'width':320,'height':812})
      field.focus()
      for height in [490,410,360,320,280]:
       t.evaluate("""h=>{Object.defineProperty(visualViewport,'height',{get:()=>h,configurable:true});visualViewport.dispatchEvent(new Event('resize'))}""",height)
       t.wait_for_timeout(200)
       assert t.evaluate("""h=>['#coachDisclosure,#portfolio-disclosure','#chatBtn,.ai-chat-compose button'].every(s=>{
         const e=document.querySelector(s),r=e.getBoundingClientRect();
         return r.top>=0 && r.bottom<=h+1 && r.width>0 && e.scrollHeight<=e.clientHeight+1
       })""",height),height
      if engine==p.chromium:t.screenshot(path=out/f'{phase}-{mode}-short.png',clip={'x':0,'y':0,'width':320,'height':280})
      t.evaluate("""()=>{delete visualViewport.height;visualViewport.dispatchEvent(new Event('resize'))}""")
      print('PASS 5 compact',flush=True)
      t.set_viewport_size({'width':390,'height':844})
      t.evaluate("""window.mockCalls=[];
        window.puter={auth:{isSignedIn:()=>true},ai:{chat:async function*(messages,options){
          mockCalls.push(options.model);
          yield {type:"text",text:"合成部分回覆"};
          yield {type:"error",message:"network disconnected"};
        }}};""")
      t.locator('.ai-chat-compose button').click()
      t.locator('.forma-puter-issue').wait_for()
      assert field.input_value()=='合成問題'
      assert '合成部分回覆' in t.locator('.forma-puter-issue').inner_text()
      assert t.evaluate('mockCalls')==['openai/gpt-6-luna']
      print('PASS partial stream')
    t.close()
  b.close()
