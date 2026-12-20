"""Offline gallery race regression. pnpm build; python -m pip install playwright;
playwright install chromium; python tests/gallery_race.py (or set CHROMIUM_FIXTURE and DIRECTOR_BUNDLE).
Only in-memory fixtures: never route these requests to a real Tavern or media provider.
"""
import asyncio
import base64
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright, expect

BUNDLE = Path(os.environ.get('DIRECTOR_BUNDLE', Path(__file__).resolve().parents[1] / 'dist/导演台/index.js')).read_text()
PIXEL = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+AElcAAAAASUVORK5CYII=')
HTML = """<!doctype html><meta charset=utf-8><script src="/stub.js"></script><script defer src="/bundle.js"></script>
<div id="extensions_settings2"></div><div id="chat"><article class="mes" mesid="1"><div class="mes_text">fixture</div></article></div><div id="send_form"></div>"""
STUB = r"""
const schema=new Proxy(()=>schema,{get:(_,k)=>k==='parse'?(v=>v??{version:1,actions:[]}):schema});
window.z=schema;
const variables={script:{},chat:JSON.parse(sessionStorage.seed||'null')||{}};
const key='导演台楼层剧照索引', chat='demo-chat';
if (!sessionStorage.seed) {
  variables.chat[key]={[chat]:{'1:0':{floor:1,swipe:0,subject:'fixture',activeIdx:1,shots:['a','b','c'].map(n=>({camId:{a:'ots_closeup',b:'foreground_occlusion',c:'low_angle_up'}[n],camName:n,imageUrl:'/out/'+n+'.png',filename:n+'.png'})),updatedAt:1}}};
  sessionStorage.seed=JSON.stringify(variables.chat);
}
window.SillyTavern={getCurrentChatId:()=>chat,getRequestHeaders:()=>({})};
window.getScriptId=()=> 'stub'; window.getVariables=({type})=>structuredClone(variables[type]??{});
window.insertOrAssignVariables=(p,{type})=>{Object.assign(variables[type]??={},structuredClone(p));if(type==='chat')sessionStorage.seed=JSON.stringify(variables.chat)};
const msg={message_id:1,role:'assistant',message:'纯合成示例：小灯亮起来。',swipe_id:0};
window.getChatMessages=(ids)=>typeof ids!=='number'||ids===1?[msg]:[];
window.getLastMessageId=()=>1; window.errorCatched=f=>f;
window.toastr=Object.fromEntries(['warning','warn','error','info','success'].map(k=>[k,()=>{}]));
window.tavern_events=Object.fromEntries(['MESSAGE_RECEIVED','MESSAGE_SWIPED','MESSAGE_DELETED','MESSAGE_EDITED','CHAT_CHANGED'].map(k=>[k,k]));
const events={}; window.eventOn=(e,fn)=>(events[e]??=[]).push(fn);
window.$=x=>typeof x==='function'?(document.readyState==='loading'?document.addEventListener('DOMContentLoaded',x):x()):{on:(e,f)=>x.addEventListener(e,f)};
window.replies=[]; const fetch_=window.fetch.bind(window);
window.fetch=async(...args)=>{const r=await fetch_(...args); if(args[0]==='/api/images/upload'){
 const read=r.json.bind(r); r.json=async()=>{const d=await read();setTimeout(()=>replies.push(d.path||'failed'),0);return d;};
}return r;};
window.probe=()=>{const e=variables.chat[key]?.[chat]?.['1:0'],saved=JSON.parse(sessionStorage.seed)[key]?.[chat]?.['1:0'];
 const selected=document.querySelector('details[data-floor="1"] [data-dyt-wb="select-shot"][aria-pressed="true"]');
 return {active:e?.activeIdx??null, saved:saved?.activeIdx??null, wb:selected?Number(selected.dataset.index):null,
 img:document.querySelector('.dyt-image-card img')?.getAttribute('src')?.split('/').pop()??null,
 generation:e?.generationId??null, urls:e?.shots?.map(s=>s.galleryUrl||null)??null, subject:e?.subject??null, fingerprint:e?.shots?.[0]?[e.shots[0].camId,e.shots[0].imageUrl,e.shots[0].filename]:null};};
"""
async def trial(browser, mode):
    ctx = await browser.new_context(viewport={'width':1100,'height':850},service_workers='block')
    page = await ctx.new_page()
    page.set_default_timeout(6000)
    hold, started = asyncio.Event(), asyncio.Event()
    events, warnings = [], []
    page.on('pageerror', lambda e: warnings.append(str(e)))
    async def intercept(route):
        url = urlsplit(route.request.url)
        if url.hostname not in {'director.test','127.0.0.1'}:
            warnings.append('unexpected host '+url.netloc); return await route.abort()
        path=url.path
        headers={'access-control-allow-origin':'*','access-control-allow-methods':'GET, POST, OPTIONS','access-control-allow-headers':'content-type'}
        async def reply(value): await route.fulfill(json=value,headers=headers)
        if route.request.method=='OPTIONS': return await route.fulfill(status=204,headers=headers)
        if path=='/': return await route.fulfill(body=HTML,content_type='text/html')
        if path=='/stub.js': return await route.fulfill(body=STUB,content_type='text/javascript')
        if path=='/bundle.js': return await route.fulfill(body=BUNDLE,content_type='text/javascript')
        if path.endswith('.png'): return await route.fulfill(body=PIXEL,content_type='image/png',headers=headers)
        if path=='/api/images/upload':
            name=route.request.post_data_json['filename']
            serial=1+len([e for e in events if e=='start:'+name])
            events.append('start:'+name)
            if name=='a.png' and serial==1: started.set(); await hold.wait()
            events.append('end:'+name+':'+str(serial))
            return await reply({'path':f'/user/images/fixture/{serial}/{name}'})
        if path=='/api/bridge':
            rid=route.request.post_data_json['host_session']['request_id']
            body={'role':'assistant','content':'done'} if rid.endswith('-r1') else {'role':'assistant','content':None,'tool_calls':[{'id':'q','type':'function','function':{'name':'show_image','arguments':json.dumps({'subject':'fixture','prompt':'fixture','camera_type':'ots_closeup','camera':'fixture angle'})}}]}
            return await reply({'choices':[{'message':body}]})
        if path=='/assets/characters.json': return await reply([])  # empty synthetic cast
        if path=='/api/sakuga-palette': return await reply({'ok':True,'palette_id':'fixture','name':'fixture','custom_style':'fixture'})
        if path=='/api/generate-image':
            n=route.request.post_data_json['swipe'];name='abc'[n-1]+'.png'
            await asyncio.sleep(.04*n)
            return await reply({'ok':True,'image_url':'/out/'+name,'filename':name,'elapsed_ms':1})
        if path=='/api/judge-shots': return await reply({'ok':True,'winner':1,'reason':'fixture'})
        warnings.append('unexpected path '+path);return await route.abort()
    await ctx.route('**/*',intercept)
    try:
        await page.goto('http://director.test/')
        panel=page.locator('.dyt-wb__panel')
        async def open_panel():
            if not await panel.is_visible(): await page.locator('[data-dyt-action="open-workbench"]').click()
        await open_panel()
        floor=page.locator('details[data-floor="1"]')
        async def select(i): await floor.locator(f'[data-dyt-wb="select-shot"][data-index="{i}"]').click()
        async def completed(url): await page.wait_for_function('p=>replies.includes(p)',arg=url)
        async def state(): return await page.evaluate('probe()')
        a='/user/images/fixture/1/a.png'; c='/user/images/fixture/1/c.png'
        if mode.startswith('inline'):
            await page.locator('[data-dyt-nav="prev"]').click()
        else: await select(0)
        await asyncio.wait_for(started.wait(),6)
        first=await state()
        if mode=='inline-switch': await open_panel()
        if mode.startswith('early'): hold.set(); await completed(a)
        deleted=mode.endswith('remove')
        if deleted:
            btn=page.locator('[data-dyt-remove]') if mode.startswith('inline') else floor.locator('[data-dyt-wb="remove-shot"]')
            await btn.click();await btn.click();await expect(floor).to_have_count(0)
        elif mode=='regenerate':
            # Real workbench re-generation: same chat, floor, swipe, subject and filenames.
            await floor.locator('[data-dyt-wb="review-floor"]').click()
            await completed('/user/images/fixture/1/b.png')
            await floor.locator('[data-dyt-wb="step-shot"][data-delta="1"]').click(); await completed(c)
        elif mode=='inline-switch': await select(2); await completed(c)
        else:
            await floor.locator('[data-dyt-wb="step-shot"][data-delta="-1"]').click(); await completed(c)
        hold.set(); await completed(a)
        expect_idx=None if deleted else 2
        before=await state()
        await page.reload();await open_panel()
        if not deleted:await expect(page.locator('.dyt-image-card img')).to_have_count(1)
        else:await page.wait_for_timeout(1200) # allow the startup restore pass to run
        after=await state()
        for obs in [before,after]:
            assert (obs['active'],obs['saved'],obs['wb'],obs['img'])==(expect_idx,expect_idx,expect_idx,None if deleted else 'c.png'),obs
            if not deleted:
                assert obs['urls'][2]==c,obs
                if mode=='regenerate':
                    assert obs['fingerprint']==first['fingerprint'] and obs['generation']!=first['generation'] and obs['urls'][0] is None and obs['urls'][1].endswith('/b.png'),obs
                else: assert obs['urls'][0]==a,obs
        assert not warnings,warnings
        print(json.dumps({'case':mode,'pass':True,'before_reload':before,'after_reload':after,'events':events},ensure_ascii=False),flush=True)
    finally:
        hold.set(); await ctx.close()
async def main():
    async with async_playwright() as p:
        browser=await p.chromium.launch(executable_path=os.environ.get('CHROMIUM_FIXTURE'),args=['--no-sandbox','--mute-audio'])
        print('Chromium',browser.version,flush=True)
        try:
            for name in ['late-switch','early-switch','late-remove','early-remove','inline-switch','inline-remove','regenerate']:
                await trial(browser,name)
        finally: await browser.close()
if __name__=='__main__': asyncio.run(main())
