import asyncio, json, io, wave, struct
from pathlib import Path
import os
from PIL import Image
from playwright.async_api import async_playwright, expect
import sys
bundle=(Path(sys.argv[1])/'dist/导演台/index.js').read_text(encoding='utf8')
png=io.BytesIO()
Image.new('RGB',(720,480),'steelblue').save(png,'PNG')
wav=io.BytesIO()
with wave.open(wav,'wb') as w:
  w.setnchannels(1); w.setsampwidth(2); w.setframerate(8000); w.writeframes(b'\0' * 8000*2*6)
stub=r"""
const external=structuredClone, schema=new Proxy(()=>schema,{get:(_,k)=>k==='parse'?(v=>v??{version:1,actions:[]}):schema});
window.z=schema;
let sid='demo-chat'; const events={}, variables={script:{},chat:{}}, messages={};
for(let i=1;i<=5;i++)messages[i]={message_id:i,role:'assistant',message:'纯合成测试：小灯亮起来。',swipe_id:0};
window.SillyTavern={getCurrentChatId:()=>sid,getRequestHeaders:()=>({})};
window.getScriptId=()=> 'stub'; window.getVariables=({type})=>variables[type]??{};
window.insertOrAssignVariables=(p,{type})=>Object.assign(variables[type]??={},structuredClone(p));
window.getChatMessages=(ids)=> typeof ids==='number' ? (messages[ids]?[messages[ids]]:[]) : Object.values(messages);
window.getLastMessageId=()=>5;
window.errorCatched=f=>f;
window.toastr=Object.fromEntries(['warn','error','info','success','warning'].map(k=>[k,(...args)=>log.push([k,...args])]));
window.tavern_events=Object.fromEntries(['MESSAGE_RECEIVED','MESSAGE_SWIPED','MESSAGE_DELETED','MESSAGE_EDITED','CHAT_CHANGED'].map(k=>[k,k]));
window.eventOn=(e,fn)=>(events[e]??=[]).push(fn);
window.$=(x)=> typeof x==='function' ? (document.readyState==='loading'? document.addEventListener('DOMContentLoaded',x):x()) : {on:(e,f)=>x.addEventListener(e,f)};
window.log=[];
window.test={events, variables,messages,emit:(name,...a)=>events[name]?.forEach(f=>f(...a))};
if(sessionStorage.getItem('seed')) variables.chat=JSON.parse(sessionStorage.getItem('seed'));
document.addEventListener('DOMContentLoaded',()=>{for(let f=1;f<=5;f++)document.querySelector('#chat').insertAdjacentHTML('beforeend',`<article class="mes" mesid="${f}"><div class="mes_text">示例楼层 ${f}</div></article>`);});
"""
html='''<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;background:#edf0f6;color:#28405d;font:15px sans-serif}#extensions_settings2{width:min(360px,100%);padding:8px;box-sizing:border-box}#chat{width:min(500px,100%)}#send_form{position:fixed;left:0;right:0;bottom:0;height:60px}.mes{padding:10px}</style><script src="/stub.js"></script><script defer src="/bundle.js"></script></head><body><div id="extensions_settings2"></div><div id="chat"></div><div id="send_form"></div></body></html>'''
stub += """
const ix='导演台楼层剧照索引',scope='demo-chat';
if(!sessionStorage.getItem('seed')) {
  variables.chat[ix]={[scope]:{'1:0':{floor:1,swipe:0,subject:'synthetic single floor',activeIdx:1,shots:['a','b','c'].map(n=>({camId:n,camName:n,imageUrl:'/out/'+n+'.png',filename:n+'.png'})),updatedAt:1}}};
  sessionStorage.setItem('seed',JSON.stringify(variables.chat));
}
const putVariables=window.insertOrAssignVariables;
window.insertOrAssignVariables=(payload,opt)=>{
  putVariables(payload,opt);
  if(opt.type==='chat') sessionStorage.setItem('seed',JSON.stringify(variables.chat));
};
"""

from playwright.async_api import async_playwright, expect
from urllib.parse import urlsplit
probe="""() => {
const idx='导演台楼层剧照索引', key=d=>d?.[idx]?.['demo-chat']?.['1:0']?.activeIdx??null;
const name=p=>p?new URL(p,location.href).pathname.split('/').pop():null;
return {store:key(test.variables.chat),serialized:key(JSON.parse(sessionStorage.seed)),workbench:document.querySelector('details[data-floor="1"] [data-dyt-wb="select-shot"][aria-pressed="true"]')?.dataset.index??null,floorimg:name(document.querySelector('#chat .mes[mesid="1"] .dyt-image-card img')?.getAttribute('src'))};}"""
async def trial(browser,mode):
    ctx=await browser.new_context(viewport={'width':1100,'height':850},service_workers='block')
    page=await ctx.new_page(); page.set_default_timeout(4000)
    seen,release,returned=asyncio.Event(),asyncio.Event(),asyncio.Event()
    errors=[]; blocked=[]; calls=[]; observations={}
    page.on('pageerror',lambda e:errors.append(str(e)))
    async def intercept(route):
        u=route.request.url; p=urlsplit(u).path
        if urlsplit(u).hostname not in ['director.test','127.0.0.1']:blocked.append(u);return await route.abort()
        if p=='/': return await route.fulfill(body=html,content_type='text/html')
        if p=='/stub.js': return await route.fulfill(body=stub,content_type='text/javascript')
        if p=='/bundle.js': return await route.fulfill(body=bundle,content_type='text/javascript')
        if p.endswith('.png'): return await route.fulfill(body=png.getvalue(),content_type='image/png',headers={'access-control-allow-origin':'*'})
        if p=='/api/images/upload':
            filename=route.request.post_data_json['filename'];calls.append('begin:'+filename)
            if filename=='a.png':
                seen.set(); await release.wait()
            calls.append('return:'+filename)
            await route.fulfill(json={'path':'/user/images/qa/'+filename})
            if filename=='a.png':returned.set()
            return
        blocked.append(u);return await route.abort()
    await ctx.route('**/*',intercept)
    await page.goto('http://director.test/')
    async def open_panel():
        panel=page.locator('.dyt-wb__panel')
        if not await panel.is_visible():await page.locator('[data-dyt-action="open-workbench"]').click()
    await open_panel()
    f=page.locator('details[data-floor="1"]'); sel=f.locator('[data-dyt-wb="select-shot"][aria-pressed="true"]')
    async def click(i): await f.locator(f'[data-dyt-wb="select-shot"][data-index="{i}"]').click()
    async def obs(label): observations[label]=await page.evaluate(probe)
    await expect(sel).to_have_attribute('data-index','1')
    await click(0);await asyncio.wait_for(seen.wait(),4);await obs('A_upload_pending')
    if mode.startswith('normal'):
        release.set(); await page.wait_for_function("""() => !!test.variables.chat['导演台楼层剧照索引']['demo-chat']['1:0'].shots[0].galleryUrl""")
    if mode.endswith('switch'):
        await f.locator('[data-dyt-wb="step-shot"][data-delta="-1"]').click()
        await page.wait_for_function("""() => !!test.variables.chat['导演台楼层剧照索引']['demo-chat']['1:0'].shots[2].galleryUrl""")
        await expect(sel).to_have_attribute('data-index','2')
    else:
        btn=f.locator('[data-dyt-wb="remove-shot"]')
        await btn.click();await btn.click();await expect(f).to_have_count(0)
    await obs('after_latest_click')
    if not mode.startswith('normal'):
        release.set()
        await asyncio.wait_for(returned.wait(),5); await page.wait_for_load_state('networkidle');await page.wait_for_timeout(300)
    await obs('after_all_responses')
    await page.reload();await open_panel();await page.wait_for_timeout(1150)
    await obs('fresh_document')
    expectation={'store':2,'serialized':2,'workbench':'2','floorimg':'c.png'} if mode.endswith('switch') else dict.fromkeys(['store','serialized','workbench','floorimg'])
    passed=all(observations[x]==expectation for x in ['after_latest_click','after_all_responses','fresh_document']) and not errors and not blocked
    print(json.dumps({'id':'gallery/'+mode,'pass':passed,'case':mode,'events':calls,'obs':observations,'errors':errors,'blocked':blocked},ensure_ascii=False),flush=True)
    return await ctx.close()
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(executable_path=os.environ.get('CHROMIUM_FIXTURE'),args=['--no-sandbox','--mute-audio'])
        print('Chromium',b.version,flush=True)
        for mode in ['delayed-switch','normal-switch','delayed-remove','normal-remove']: await trial(b,mode)
        await b.close()
asyncio.run(main())
