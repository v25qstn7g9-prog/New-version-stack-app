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
fx=json.loads(Path('tests/fixtures/ledger-90.json').read_text())
fx['trades']=[trade for trade in fx['trades'] if trade['symbol']!='VOO']
values={key:fx[key] for key in ['holdings','trades','dailyRecords','dividends']}
values['livePrices']={'map':fx['quotes'],'at':fx['now']}
baseline={}
with sync_playwright() as p:
 for engine in [p.chromium,p.webkit][:1 if 'probe' in sys.argv else 2]:
  b=engine.launch(executable_path='/usr/bin/chromium' if engine==p.chromium else None)
  for phase in (['after'] if 'probe' in sys.argv else ['before','after']):
   root=Path.cwd() if phase=='after' else Path('/tmp/'+app+'-before')
   if (root/'public/index.html').exists():root=root/'public'
   for mode in ('light','dark'):
    t=b.new_page(viewport={'width':390,'height':844},color_scheme=mode,service_workers='block',reduced_motion='reduce')
    t.set_default_timeout(8000)
    t.route('**/*',route)
    t.on('pageerror',lambda e:print('ERROR',str(e)[:130]))
    t.clock.set_fixed_time(fx['now'])
    t.add_init_script('for (const [key,v] of Object.entries('+json.dumps(values)+')) localStorage.setItem(key,JSON.stringify(v))')
    t.goto('https://mock.test/',wait_until='domcontentloaded')
    t.locator('.portfolio-plot').first.wait_for()
    t.wait_for_timeout(450)
    def read():
     return [t.locator(selector).first.inner_text() for selector in ['.forma-asset-total','.forma-hero-change']]+t.locator('[data-live-amount]').all_inner_texts()
    metrics=read()
    print(engine.name,mode,phase,metrics,flush=True)
    if phase=='before':baseline[mode]=metrics
    else:assert metrics==baseline[mode]
    assert '271,200' in metrics[0]
    if engine==p.chromium:t.screenshot(path=out/f'{phase}-{mode}-valuation.png',animations='disabled')
    t.locator('#hideAmountsToggle').first.click()
    t.wait_for_timeout(200)
    assert '••••' in read()[0]
    assert not any(x in t.locator('.premium-dashboard').first.inner_text() for x in ['271,200','105,000','91,200','75,000'])
    assert t.evaluate("localStorage.zaHideAmounts==='1'")
    t.close()
  b.close()
