const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path');
const {chromium}=require('playwright');
const repo=process.argv[2];
const bundle=fs.readFileSync(path.join(repo,'dist','导演台','index.js'),'utf8');
const JQ=process.env.JQUERY_FIXTURE || '/usr/share/javascript/jquery/jquery.js';
const html='<html><body><div id="extensions_settings"></div><div id="chat">'+Array.from({length:20},(_,i)=>'<div class="mes" mesid="'+i+'"><div class="mes_text">合成正文 '+i+'</div></div>').join('')+'</div></body></html>';
const commands={
  1:{song_id:'empty',title:'First pending'},2:{song_id:'start',title:'Start'},
  3:{song_id:'A',title:'A'},4:{song_id:'B',title:'B'},5:{song_id:'C',title:'C'},
  6:{song_id:'D',title:'D'},7:{song_id:'other',title:'Other'},8:{song_id:'D',title:'D'},
  9:{song_id:'tool',title:'Tool pause pending'},10:{action:'stop'},
  11:{song_id:'new',title:'New'},12:{song_id:'chat',title:'Old chat'},
};
const requests=[], errors=[], gates=new Map;
async function run(){
 const browser=await chromium.launch({executablePath:process.env.CHROMIUM_FIXTURE || '/usr/bin/chromium',headless:true,args:['--no-sandbox','--autoplay-policy=no-user-gesture-required','--mute-audio']});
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
    if(cmd&&!/-r/.test(id)){return body({choices:[{message:{role:'assistant',tool_calls:[{id:'id'+id,type:'function',function:{name:'play_music',arguments:JSON.stringify(cmd)}}]}}]});}
    return body({choices:[{message:{role:'assistant',content:'合成回复'}}]});
   }
   if(u.pathname==='/api/bgm-search'){
    const t=req.postDataJSON();requests.push({endpoint:'bgm',args:t});
    if(t.song_id!=='start') await new Promise(r=>gates.set(t.song_id,r));
    return body({ok:true,title:t.title,artist:'Fixture',url:'http://fixture.test:5500/out/director/tts/'+t.song_id+'.mp3'});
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

   // Record that the real caller consumed the gated response, without arbitrary timing.
   window.delivered = {};
   const json = Response.prototype.json;
   Response.prototype.json = async function() {
      const value = await json.call(this);
      if (this.url.includes('/api/bgm-search') && value.url) {
        setTimeout(()=>window.delivered[value.url.split('/').pop()]=true,0);
      }
      return value;
   };
  });
  await page.addScriptTag({content:bundle});
  await page.waitForFunction(()=>window.events.recv&&document.querySelector('.dyt-wb__orb')).catch(async e=>{console.log(errors,await page.evaluate(()=>({e:Object.keys(window.events||{}),orb:!!document.querySelector('.dyt-wb__orb'),d:window.__daoyantai})));throw e;});
  const floor=x=>page.evaluate(x=>window.events.recv(x,'normal'),x);
  const stop=()=>page.locator('[data-dyt-wb="stop-bgm"]').click();
  const wait=async test=>{for(let i=0;i<120;i++){ if(test()) return; await new Promise(r=>setTimeout(r,25));}throw Error('timed out waiting for '+test);};
  const finished=f=>wait(()=>requests.some(x=>x.endpoint==='bridge'&&x.id===f+'-0-r1'));

  await page.locator('.dyt-wb__orb').click();

  const trace=()=>page.evaluate(()=>window.results.bgm.map(x=>x[0]==='play'?'play '+x[3].split('/').pop():'pause'));
  const pending=async (n,id)=>{await floor(n); await finished(n);await wait(()=>gates.has(id));};
  const release=async id=>{gates.get(id)();await page.waitForFunction(id=>window.delivered[id+'.mp3'],id);};
  const show=async (label,expected)=>{assert.deepEqual(await trace(),expected);console.log('PASS',label,JSON.stringify(expected));};
  const stopped=()=>page.waitForFunction(()=>!document.querySelector('[data-dyt-wb="stop-bgm"]'));
  let e=[];
  await pending(1,'empty');
  await page.waitForFunction(()=>document.querySelector('.dyt-wb__live-name')?.textContent.includes('正在搜曲'));
  await stop();e.push('pause');await release('empty');await stopped();
  await show('first pending track can be paused before anything has played',e);
  await floor(2);await finished(2);await page.waitForFunction(()=>window.results.bgm.at(-1)?.[0]==='play');e.push('play start.mp3');
  await stop(); e.push('pause');await stopped();await show('ordinary play and pause without a pending request',e);
  await pending(3,'A');await pending(4,'B');await release('B');e.push('play B.mp3');await release('A');
  await show('B wins when A returns last; pause does not latch future requests',e);
  assert.match(await page.locator('.dyt-wb__live-name').last().textContent(),/B · Fixture/);
  await pending(5,'C');await stop();e.push('pause');await release('C');await stopped();
  await show('workbench click pauses while another active track is switching',e);
  await pending(6,'D');await release('D');e.push('play D.mp3');await show('new intent resumes after pause',e);
  await pending(7,'other');await floor(8);await finished(8);await release('other');
  await show('reaffirming the current D track cancels an older pending switch without replay',e);
  await pending(9,'tool');await floor(10);await finished(10);e.push('pause');await release('tool');await stopped();
  await show('tool stop also invalidates an in-flight search',e);
  await pending(11,'new');await release('new');e.push('play new.mp3');await show('new play after tool stop',e);
  await pending(12,'chat');
  await page.evaluate(()=>{window.chat='B';window.events.chat();window.chat='A';window.events.chat();});
  await release('chat');await show('switching away and back does not revive a stale search',e);
  assert.deepEqual(errors,[]);
  console.log('BGM: zero browser page errors or unhandled external URLs.');
 }finally{await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
