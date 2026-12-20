const assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path'),{execFileSync}=require('node:child_process');
const {chromium}=require('playwright');
const repo=process.argv[2];
const bundle=fs.readFileSync(path.join(repo,'dist','导演台','index.js'),'utf8');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'director05-web-'));
const f=path.join(temp,'fixture.mp3');
execFileSync('ffmpeg',['-y','-nostdin','-f','lavfi','-i','sine=frequency=440:duration=0.65','-ar','24000',f],{stdio:'ignore'});
const mp3=fs.readFileSync(f);
const JQ=process.env.JQUERY_FIXTURE || '/usr/share/javascript/jquery/jquery.js';
const html='<html><body><div id="extensions_settings"></div><div id="chat">'+Array.from({length:20},(_,i)=>'<div class="mes" mesid="'+i+'"><div class="mes_text">合成正文 '+i+'</div></div>').join('')+'</div></body></html>';
const commands={2:['speak',{character:'合成角色',line:'正常短句'}],3:['speak',{character:'合成角色',line:'异常短句'}],4:['play_music',{song_id:'pending',title:'Pending'}],5:['play_music',{song_id:'early',title:'Early'}],6:['play_music',{song_id:'late',title:'Late'}],7:['speak',{character:'合成角色',line:'稍后短句'}],8:['play_music',{song_id:'start',title:'Current'}],9:['play_music',{action:'stop'}],10:['speak',{character:'合成角色',line:'拦截自动播报样本'}],11:['get_bgm_candidates',{mood:'雨夜',playlist_id:'20',count:99}]};
commands[14]=['play_music',{song_id:'current',title:'New explicit play'}]; commands[12]=['play_music',{song_id:'A',title:'A'}]; commands[13]=['play_music',{song_id:'B',title:'B'}];
const requests=[], errors=[], gates=new Map;
async function run(){
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_FIXTURE||undefined,headless:true,args:['--no-sandbox','--autoplay-policy=no-user-gesture-required','--mute-audio']});
 try{
  const page=await browser.newPage();
  page.setDefaultTimeout(4000);
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
   const u=new URL(route.request().url()), m=route.request().method(), req=route.request();
   const headers={'access-control-allow-origin':'*','access-control-allow-methods':'*','access-control-allow-headers':'*'};
   const body=(json,status=200)=>route.fulfill({status,headers,contentType:'application/json',body:JSON.stringify(json)});
   if(m==='OPTIONS')return route.fulfill({status:204,headers});
   if(u.host==='fixture.test:8000'&&u.pathname==='/')return route.fulfill({status:200,headers,contentType:'text/html',body:html});
   if(u.host!=='fixture.test:5500'){errors.push('Unexpected URL blocked '+u.href);return route.abort();}
   if(u.pathname==='/api/bridge'){
    const b=req.postDataJSON();let id=b.host_session.request_id; const cmd=commands[Number(id.split('-')[0])]; requests.push({endpoint:'bridge',id,messageLast:b.messages.at(-1),tools:b.tools?.map(x=>x.function.name)});
    if(cmd&&!/-r/.test(id)){return body({choices:[{message:{role:'assistant',tool_calls:[{id:'id'+id,type:'function',function:{name:cmd[0],arguments:JSON.stringify(cmd[1])}}]}}]});}
    return body({choices:[{message:{role:'assistant',content:'合成回复'}}]});
   }
   if(u.pathname==='/api/bgm-candidates'){
    requests.push({endpoint:'candidates',args:Object.fromEntries(u.searchParams)});
    return body({ok:true,playlist:{id:'20',name:'Synthetic Rain'},candidates:[{song_id:'100',title:'Fixture rain'}]});
   }
   if(u.pathname==='/api/tts'){
    const t=req.postDataJSON();requests.push({endpoint:'tts',args:t});
    if(t.floor===3)return body({ok:false,error:'tts_failed'},502);
    if(t.floor===7) await new Promise(r=>gates.set('tts7',r));
    return body({ok:true,audio_url:'http://fixture.test:5500/out/director/tts/f'+t.floor+'.mp3'});
   }
   if(u.pathname==='/api/bgm-search'){
    const t=req.postDataJSON();requests.push({endpoint:'bgm',args:t});
    if(!['start','current'].includes(t.song_id)) await new Promise(r=>gates.set(t.song_id,r));
    return body({ok:true,title:t.title,artist:'Fixture',url:'http://fixture.test:5500/out/director/tts/'+t.song_id+'.mp3'});
   }
   if(u.pathname.startsWith('/out/director/tts/')){
     requests.push({endpoint:'mp3',path:u.pathname});
     return route.fulfill({status:200,headers,contentType:'audio/mpeg',body:mp3});
   }
   errors.push('Unexpected route blocked '+u.href);return route.abort();
  });
  await page.goto('http://fixture.test:8000/');
  await page.addScriptTag({path:JQ});
  await page.evaluate(()=>{
   const schema=()=>({d:undefined,default(v){this.d=v;return this;},max(){return this;},parse(v){return structuredClone(v===undefined?this.d:v);}});
   window.z={z:{object:schema,string:schema,number:schema,enum:schema,boolean:schema,literal:schema,array:schema}};
   window.events={}; window.eventOn=(e,f)=>{window.events[e]=f};
   window.tavern_events={MESSAGE_RECEIVED:'recv',MESSAGE_SWIPED:'swipe',MESSAGE_DELETED:'delete',MESSAGE_EDITED:'edit',CHAT_CHANGED:'chat'};
   window.chat='A';window.SillyTavern={getCurrentChatId:()=>window.chat};
   window.errorCatched=f=>f;
   window.toastr={success(){},info(){},warn(){},error(){}};
   window.getScriptId=()=> 'media-fixture';
   window.getChatMessages=f=>[{message:'合成正文 '+f,swipe_id:0,message_id:Number(f),is_user:false}];
   window.getLastMessageId=()=>18;
   const varsets={script:{},chat:{}};
   window.getVariables=({type})=>varsets[type]||{};
   window.insertOrAssignVariables=(patch,{type})=>Object.assign(varsets[type],structuredClone(patch));
   window.results={media:[],bgm:[]};
   window.playAudio=(ch,t)=>window.results.bgm.push(['play',ch,t.title,t.url]);
   window.pauseAudio=ch=>window.results.bgm.push(['pause',ch]);
   const native=window.Audio;
   window.Audio=function(url){const a=new native(url);['playing','ended','pause','error'].forEach(name=>a.addEventListener(name,()=>window.results.media.push([name,url,a.duration])));if(url.includes('f10.mp3')&&window.blockOnce){a.play=()=>{window.results.media.push(['mock-rejected',url]);return Promise.reject(new DOMException('mock autoplay refusal','NotAllowedError'));};window.blockOnce=false;}return a;};
  });
  await page.addScriptTag({content:bundle});
  await page.waitForFunction(()=>window.events.recv&&document.querySelector('.dyt-wb__orb')).catch(async e=>{console.log(errors,await page.evaluate(()=>({e:Object.keys(window.events||{}),orb:!!document.querySelector('.dyt-wb__orb'),d:window.__daoyantai})));throw e;});
  const floor=x=>page.evaluate(x=>window.events.recv(x,'normal'),x);
  const stop=()=>page.locator('[data-dyt-wb="stop-bgm"]').click();
  const wait=async test=>{for(let i=0;i<120;i++){ if(test()) return; await new Promise(r=>setTimeout(r,25));}throw Error('timed out waiting for '+test);};
  const finished=f=>wait(()=>requests.some(x=>x.endpoint==='bridge'&&x.id===f+'-0-r1'));

  await page.locator('.dyt-wb__orb').click();
  async function log(label){console.log(label,JSON.stringify(await page.evaluate(()=>window.results.bgm)))}
  await floor(8);await finished(8);
  await page.waitForFunction(()=>window.results.bgm.length===1);
  await stop();
  await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(()=>window.results.bgm.map(e=>e[0])),['play','pause']);
  await log('control no in-flight after pause, 300ms');
  await floor(5);await finished(5);await wait(()=>gates.has('early'));gates.get('early')();
  await page.waitForFunction(()=>window.results.bgm.length===3);
  await floor(4);await finished(4);await wait(()=>gates.has('pending'));
  await stop();
  await page.waitForTimeout(300);
  assert.deepEqual(await page.evaluate(()=>window.results.bgm.slice(-2).map(x=>x.slice(0,3))),[['play','bgm','Early - Fixture'],['pause','bgm']]);
  await log('pending response still held after pause, 300ms');
  gates.get('pending')();
  await page.waitForLoadState('networkidle'); await page.waitForTimeout(250);
  const h=()=>page.evaluate(()=>window.results.bgm.map(x=>x[0]==='play'?x[3].split('/').pop():'pause'));
  const prefix=['start.mp3','pause','early.mp3','pause'];
  const pauseHistory=await h();
  console.log(JSON.stringify({id:'bgm/pause-pending',pass:JSON.stringify(pauseHistory)===JSON.stringify(prefix),history:pauseHistory}));
  await floor(14);await finished(14);await page.waitForFunction(()=>window.results.bgm.at(-1)[3]?.endsWith('/current.mp3'));
  console.log(JSON.stringify({id:'bgm/explicit-restart',pass:(await h()).at(-1)==='current.mp3',history:await h()}));
  const length=(await h()).length;
  await floor(12);await finished(12);await wait(()=>gates.has('A'));await floor(13);await finished(13);await wait(()=>gates.has('B'));
  gates.get('B')();await page.waitForFunction(()=>window.results.bgm.at(-1)[3]?.endsWith('/B.mp3'));
  gates.get('A')();await page.waitForLoadState('networkidle');await page.waitForTimeout(250);
  const delta=(await h()).slice(length);console.log(JSON.stringify({id:'bgm/A-late-after-B',pass:JSON.stringify(delta)===JSON.stringify(['B.mp3']),delta}));
  console.log(JSON.stringify({id:'bgm/no-unexpected-requests-errors',pass:errors.length===0,errors}));
 }finally{await browser.close();fs.rmSync(temp,{recursive:true,force:true});}
}
run().catch(e=>{console.error(e);process.exitCode=2;});
