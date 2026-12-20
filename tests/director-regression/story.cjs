const fs=require('fs'), crypto=require('crypto'), assert=require('assert/strict'), {chromium}=require('playwright');
const repo=process.argv[2], bundle=fs.readFileSync(repo+'/dist/导演台/index.js'), hash=crypto.createHash('sha256').update(bundle).digest('hex');

const mp3=fs.readFileSync(__dirname+'/tone.mp3'), jquery=fs.readFileSync(process.env.JQUERY_FIXTURE||'/usr/share/javascript/jquery/jquery.js','utf8');
const importer=JSON.parse(fs.readFileSync(repo+'/src/导演台/导入到酒馆中.json','utf8')).content;
const delay=ms=>new Promise(r=>setTimeout(r,ms)), wait=async(func)=>{for(let i=0;i<200;i++){if(func())return;await delay(20)}throw Error('barrier did not arrive '+func)};
(async()=>{const b=await chromium.launch({executablePath:process.env.CHROMIUM_FIXTURE||undefined,args:['--no-sandbox','--disable-background-networking','--autoplay-policy=no-user-gesture-required','--mute-audio']}); try {
console.log(JSON.stringify({browser:b.version(),hash}));
for(const op of ['none','edit','swipe','delete','late_registered_edit']) {
 const page=await b.newPage(), seen=[], blocked=[]; page.setDefaultTimeout(6000);
 let bridgeRead=0; const bad=[];page.on('pageerror',e=>bad.push(e.message));
 const url='http://stage-fixture.test:8001', media='http://stage-fixture.test:5500', original='旧稿里的台词', next='重写后的新台词';
 let release,ttsRelease;
 await page.route('**/*',async r=>{const q=r.request(),u=new URL(q.url()),headers={'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'*'};
 const json=d=>r.fulfill({contentType:'application/json',headers,body:JSON.stringify(d)});
 if (u.hostname!=='stage-fixture.test') {blocked.push(u.href);return r.abort();}
 if(q.method()==='OPTIONS') return r.fulfill({status:204,headers});
 if(u.port==='8001'&&u.pathname==='/') return r.fulfill({contentType:'text/html',body:'<!doctype html><meta charset=utf-8><div id="extensions_settings"></div><main id="chat"><div class="mes" mesid="1"><div class="mes_text">旧稿里的台词</div></div></main>'});
 if(u.port==='5500'&&decodeURIComponent(u.pathname)==='/dist/导演台/index.js') return r.fulfill({contentType:'text/javascript',headers,body:bundle});
 if(u.port==='8001'&&u.pathname.startsWith('/zod/')){const p=require('path').join(process.env.ZOD_FIXTURE,u.pathname.slice(5));return r.fulfill({contentType:'text/javascript',body:fs.readFileSync(p)});}
 if(u.pathname==='/api/bridge'){const j=q.postDataJSON(), id=j.host_session.request_id;seen.push({type:'bridge',id});if(id==='1-0'){assert(j.messages.at(-1).content.includes(original));await new Promise(f=>{release=f});return json({choices:[{message:{role:'assistant',tool_calls:[{id:'t1',type:'function',function:{name:'speak',arguments:JSON.stringify({character:'合成角色',line:original})}}]}}]})}return json({choices:[{message:{role:'assistant',content:'done'}}]});}
 if(u.pathname==='/api/tts'){const d=q.postDataJSON();seen.push({type:'tts',line:d.line});if(op==='late_registered_edit') await new Promise(f=>{ttsRelease=f});return json({ok:true,audio_url:media+'/out/director/tts/test.mp3'});}
 if(u.pathname==='/out/director/tts/test.mp3'){return r.fulfill({contentType:'audio/mpeg',headers,body:mp3});}
 blocked.push(u.href);return r.abort();
 });
 await page.goto(url);await page.addScriptTag({content:jquery});
 await page.evaluate(async original=>{
 window.reads=0;const text=Response.prototype.text; Response.prototype.text=async function(...args){const result=await text.apply(this,args);if(this.url.includes('/api/bridge'))window.reads++;return result};const z=await import('/zod/index.js');window.z=z;window.handlers={};window.eventOn=(e,f)=>window.handlers[e]=f;
 window.tavern_events={MESSAGE_RECEIVED:'recv',MESSAGE_SWIPED:'swipe',MESSAGE_DELETED:'delete',MESSAGE_EDITED:'edit',CHAT_CHANGED:'chat'};
 window.SillyTavern={getCurrentChatId:()=>'room'};window.errorCatched=f=>f;window.toastr={success(){},warn(){},warning(){},info(){},error(){}};
 window.getScriptId=()=> 'case';window.row={message:original,swipe_id:0,message_id:1,role:'assistant'};
 window.getChatMessages=()=>window.row?[window.row]:[];window.getLastMessageId=()=>1;
 const vs={script:{},chat:{}};window.getVariables=({type})=>vs[type];window.insertOrAssignVariables=(patch,{type})=>Object.assign(vs[type],structuredClone(patch));
 window.played=[];const Native=window.Audio;window.Audio=function(u){const a=new Native(u);a.addEventListener('playing',()=>played.push('playing'));return a;};
 },original);
 await page.evaluate(v=>eval(v),importer);await page.waitForFunction(()=>!!window.handlers.recv);
 await page.evaluate(()=>window.handlers.recv(1,'normal'));await wait(()=>release);
 const advance=async event=>{await page.evaluate(({event,next})=>{const m=document.querySelector('.mes');if(event==='delete'){window.row=null;m.remove();} else {window.row.message=next;if(event==='swipe')window.row.swipe_id=1;m.querySelector('.mes_text').textContent=next;}window.handlers[event](1);},{event,next});};
 if(['edit','swipe','delete'].includes(op))await advance(op);
 release();if(op==='late_registered_edit'){await wait(()=>ttsRelease); await advance('edit');ttsRelease();}
 await page.waitForFunction(()=>window.reads>=1);
 await page.waitForLoadState('networkidle'); await page.waitForTimeout(400);
 const res=await page.evaluate(()=>({statuses:(getVariables({type:'script'})['导演台动作登记表']?.actions||[]).map(x=>x.status),stored:Object.values(getVariables({type:'chat'})['导演台楼层语音索引']?.room||{}).map(x=>[x.swipe,x.line]),pill:!!document.querySelector('.dyt-voice-pill'),played:played.includes('playing'),text:window.row?.message??null,swipe:window.row?.swipe_id??null,events:__daoyantai.events}));
 const tts=seen.filter(x=>x.type==='tts').map(x=>x.line), normal=op==='none', late=op==='late_registered_edit';
 const passed=bad.length===0&&blocked.length===0&&(normal?tts.length===1&&tts[0]===original&&res.stored.length===1&&res.stored[0][1]===original&&res.played&&res.pill&&res.statuses.includes('submitted'):(late?(tts.length===1&&res.statuses.includes('void')):tts.length===0)&&res.stored.length===0&&!res.played&&!res.pill&&!res.statuses.includes('submitted'));
 console.log(JSON.stringify({id:'story/'+op,pass:passed,seen,...res,bad,blocked}));await page.close();
}
} finally {await b.close();}})().catch(e=>{console.error(e);process.exitCode=2;});
