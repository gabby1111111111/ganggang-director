/* Verifies the unmodified ST import string -> release JS -> real Node bridge & TTS routes -> native browser audio.
   Required: Node >=22, matching repo checkout with pnpm deps, Playwright/Chromium, system ffmpeg.
   Usage: PW_PATH=... CHROMIUM_PATH=... node entry-integration.cjs <repo> [baseline|candidate] */
'use strict';
const fs=require('node:fs'),http=require('node:http'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {execFileSync,spawn}=require('node:child_process'),{once}=require('node:events'),crypto=require('node:crypto'),{pathToFileURL}=require('node:url');
const repo=path.resolve(process.argv[2]),baseline=process.argv[3]==='baseline',engine=require(process.env.PW_PATH||'playwright').chromium;
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dir-e2e-')), T=path.join(temp,'工具'),dist=path.join(temp,'dist','导演台');
const product=f=>fs.readFileSync(path.join(repo,...f.split('/')));fs.mkdirSync(T);fs.mkdirSync(dist,{recursive:true});
for(const f of ['本地服务.mjs','voices.json','palettes.json'])fs.writeFileSync(path.join(T,f),product('工具/'+f));
fs.writeFileSync(path.join(dist,'index.js'),product('dist/导演台/index.js'));
const getHash=buf=>crypto.createHash('sha256').update(buf).digest('hex');
const getPort=async()=>{const s=http.createServer().listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;};
const wait=async fn=>{for(let x=0;x<200;x++){if(await fn())return;await new Promise(r=>setTimeout(r,40));}throw Error('Barrier did not arrive: '+fn);};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const importer=JSON.parse(product('src/导演台/导入到酒馆中.json')).content;
const zodDir=path.dirname(require.resolve('zod/package.json',{paths:[repo]}));
const jquery=fs.readFileSync(process.env.JQUERY_PATH||require.resolve('jquery',{paths:[repo]}));
const upstreamEvents=[],errors=[],clientCalls=[],voiceKeys=[];
let proxy,svc,browser,release;
(async()=>{
 for(const [file,hz] of [['new',550],['old',330]])execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=frequency='+hz+':duration=0.3','-ar','24000',path.join(temp,file+'.mp3')]);
 // Hard isolation: intercept all upstream fetches. Only synthetic TTS and our exact loopback bridge allowed.
 fs.writeFileSync(path.join(temp,'upstream-stub.mjs'),`import fs from 'node:fs';import path from 'node:path';const native=globalThis.fetch;
 globalThis.fetch=(url,opts)=>{if(String(url)===process.env.BRIDGE_UPSTREAM)return native(url,opts);
 if(String(url)==='https://openspeech.bytedance.com/api/v3/tts/unidirectional'){const line=JSON.parse(opts.body).req_params.text;const track=line==='Valid new scene'?'new':'old';const bytes=fs.readFileSync(path.join(process.cwd(),track+'.mp3')).toString('base64');return Promise.resolve(new Response(JSON.stringify({code:0,data:bytes})+'\\n'+JSON.stringify({code:20000000})));}throw Error('outbound blocked: '+String(url));};`);
 const lines={1:'Stale old scene',2:'Valid new scene'};
 proxy=http.createServer(async(q,r)=>{const parts=[];for await(const part of q)parts.push(part);const body=JSON.parse(Buffer.concat(parts)),id=body.host_session?.request_id;upstreamEvents.push(id);const asText=JSON.stringify(body);
 if(id==='1-0')await new Promise(go=>release=go);
 if(id==='1-0'||id==='2-0'){const n=Number(id[0]);assert(asText.includes(lines[n]));r.end(JSON.stringify({choices:[{message:{role:'assistant',tool_calls:[{id:'e2e'+n,type:'function',function:{name:'speak',arguments:JSON.stringify({character:'Fixture',line:lines[n]})}}]}}]}));}
 else r.end(JSON.stringify({choices:[{message:{role:'assistant',content:'done'}}]}));}).listen(0,'127.0.0.1');await once(proxy,'listening');
 const p=await getPort(),base='http://127.0.0.1:'+p;
 // --import 只接受 file: URL: Windows 绝对盘符路径直接传会被当成裸包名
 svc=spawn(process.execPath,['--import',pathToFileURL(path.join(temp,'upstream-stub.mjs')).href,path.join(T,'本地服务.mjs')],{cwd:temp,env:{PATH:process.env.PATH,HOME:temp,HOST:'127.0.0.1',PORT:String(p),BRIDGE_UPSTREAM:'http://127.0.0.1:'+proxy.address().port+'/fixture',GABBY_ASSETS_DIR:path.join(temp,'assets'),ST_VOICE_SETTINGS:path.join(temp,'empty.json'),DOUBAO_TTS_API_KEY:'synthetic-only-not-a-key'},stdio:['ignore','pipe','pipe']});
 let serviceTrace='';svc.stdout.on('data',x=>serviceTrace+=x);svc.stderr.on('data',x=>serviceTrace+=x);
 await wait(async()=>{try{return (await fetch(base+'/dist/导演台/index.js')).ok}catch{return false}});
 browser=await engine.launch({executablePath:process.env.CHROMIUM_PATH||undefined,args:['--no-sandbox','--disable-background-networking','--autoplay-policy=no-user-gesture-required','--mute-audio']});const page=await browser.newPage();page.setDefaultTimeout(8000);page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',async r=>{const q=r.request(),u=new URL(q.url());const isST=u.hostname==='director.test'&&u.port==='8001';
 if(isST&&u.pathname==='/')return r.fulfill({contentType:'text/html',body:'<html><meta charset=utf-8><body><div id="extensions_settings"></div><main id="chat"><div class="mes" mesid="1"><div class="mes_text">Stale old scene</div></div></main></body></html>'});
 if(isST&&u.pathname.startsWith('/zod/'))return r.fulfill({contentType:'text/javascript',body:fs.readFileSync(path.join(zodDir,u.pathname.slice(5)))});
 if((u.hostname==='director.test'&&u.port==='5500')||u.origin===base){const opts={method:q.method(),headers:{'Content-Type':'application/json'}};if(q.method()==='POST')opts.body=q.postData();const res=await fetch(base+u.pathname+u.search,opts);const b=Buffer.from(await res.arrayBuffer());const headers={...Object.fromEntries(res.headers),'access-control-allow-origin':'*'};
 if(q.method()==='GET'&&decodeURIComponent(u.pathname)==='/dist/导演台/index.js')assert.equal(getHash(b),getHash(product('dist/导演台/index.js')));
 if(q.method()==='POST'&&u.pathname==='/api/tts'){clientCalls.push(q.postDataJSON().line);voiceKeys.push(JSON.parse(b).audio_url);}
 return r.fulfill({status:res.status,headers,body:b});}
 errors.push('unexpected browser request '+u.href);return r.abort();});
 await page.goto('http://director.test:8001');await page.addScriptTag({content:String(jquery)});
 await page.evaluate(async()=>{window.z=await import('/zod/index.js');window.tavern_events={MESSAGE_RECEIVED:'recv',MESSAGE_SWIPED:'swipe',MESSAGE_DELETED:'delete',MESSAGE_EDITED:'edit',CHAT_CHANGED:'chat'};window.handlers={};window.eventOn=(k,f)=>handlers[k]=f;window.errorCatched=f=>f;window.SillyTavern={getCurrentChatId:()=> 'fixture'};window.toastr={success(){},warning(){},warn(){},info(){},error(){}};window.getScriptId=()=>'fixture';window.rows={1:{message:'Stale old scene',swipes:['Stale old scene'],role:'assistant',swipe_id:0,message_id:1}};window.getChatMessages=f=>String(f).includes('-')?Object.values(rows):rows[f]?[rows[f]]:[];window.getLastMessageId=()=>Math.max(...Object.keys(rows).map(Number));window.vars={script:{},chat:{}};window.getVariables=({type})=>vars[type];window.insertOrAssignVariables=(patch,{type})=>Object.assign(vars[type],structuredClone(patch));window.played=[];const AudioClass=window.Audio;window.Audio=function(...args){const x=new AudioClass(...args);x.addEventListener('playing',()=>played.push(x.currentSrc));return x;};});
 await page.evaluate(x=>eval(x),importer);await page.waitForFunction(()=>!!handlers.recv&&!!document.querySelector('.dyt-wb__orb'));await page.evaluate(()=>handlers.recv(1,'normal'));await wait(()=>release);
 await page.evaluate(()=>{rows[1].message=rows[1].swipes[0]='Edited after request';document.querySelector('.mes_text').innerText=rows[1].message;handlers.edit(1);
 rows[2]={message:'Valid new scene',swipes:['Valid new scene'],role:'assistant',swipe_id:0,message_id:2};document.querySelector('#chat').insertAdjacentHTML('beforeend','<div class="mes" mesid="2"><div class="mes_text">Valid new scene</div></div>');handlers.recv(2,'normal');});
 release();await page.waitForFunction(()=>__daoyantai.events.some(e=>e.includes('tts_ok 2-0')));await page.waitForFunction(()=>document.querySelector('.mes[mesid="2"] .dyt-voice-pill')&&played.length);await wait(()=>voiceKeys.length>0);await page.waitForFunction(p=>played.some(x=>new URL(x,location.href).pathname===p),new URL(voiceKeys.at(-1)).pathname);await sleep(100);
 const output=await page.evaluate(()=>({voices:Object.values(vars.chat['导演台楼层语音索引']?.fixture||{}).map(x=>x.line),legacyPill:!!document.querySelector('.mes[mesid="1"] .dyt-voice-pill'),newPill:!!document.querySelector('.mes[mesid="2"] .dyt-voice-pill'),played:played.length}));assert.deepEqual(errors,[]);const want=baseline?[lines[1],lines[2]]:[lines[2]];
 assert.deepEqual(clientCalls,want);assert.deepEqual(output.voices,want);assert.equal(output.legacyPill,baseline);assert.equal(output.newPill,true);assert(output.played>0);assert.equal(voiceKeys.length,want.length);
 for(let i=0;i<voiceKeys.length;i++){const url=new URL(voiceKeys[i]);assert.equal(url.origin,base);const cold=Buffer.from(await(await fetch(url)).arrayBuffer());assert.equal(getHash(cold),getHash(fs.readFileSync(path.join(temp,want[i]===lines[2]?'new.mp3':'old.mp3'))));}
 console.log(JSON.stringify({mode:baseline?'baseline (old dispatch observed)':'candidate',browser:browser.version(),bundle:getHash(product('dist/导演台/index.js')),bridgeRequests:upstreamEvents,ttsDispatched:clientCalls,ui:output,nativePlaybackObserved:true,coldReadVerified:true,noRealSTOrMediaSuppliers:true}));
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();if(svc){svc.kill();await Promise.race([once(svc,'exit'),sleep(1500)]);}if(proxy)proxy.close();if(release)release();fs.rmSync(temp,{recursive:true,force:true});});
