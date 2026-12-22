import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
const repo = process.argv[2];
if (!repo) throw Error('Usage: node 05-backend.mjs /path/of/pinned/repo');
const d = await fs.mkdtemp(path.join(tmpdir(),'director05-media-'));
await fs.mkdir(path.join(d,'工具'));
await fs.mkdir(path.join(d,'out','bgm'),{recursive:true});
await fs.copyFile(path.join(repo,'工具','本地服务.mjs'),path.join(d,'工具','本地服务.mjs'));
await fs.writeFile(path.join(d,'工具','bgm-playlists.json'),JSON.stringify({default_playlist_id:'10',playlists:[{id:'10',name:'Fixture default',moods:['晴天']},{id:'20',name:'Fixture soft',moods:['雨夜']}]}));
await fs.writeFile(path.join(d,'工具','voices.json'),JSON.stringify({default_voice_id:'fixture-default',characters:[{id:'fixture-character',names:['测试角色'],voice_id:'fixture-specific'}]}));
await fs.writeFile(path.join(d,'local-settings.json'),'{}');
for (const [hz,file] of [['440','local.wav'],['530','good.mp3'],['680','partial.mp3']])
 execFileSync('ffmpeg',['-y','-nostdin','-f','lavfi','-i','sine=frequency='+hz+':duration=0.25','-ar','24000',path.join(d,file)],{stdio:'ignore'});
await fs.copyFile(path.join(d,'local.wav'),path.join(d,'out','bgm','Fixture Local.wav'));
const portSrv = net.createServer().listen(0,'127.0.0.1');
await once(portSrv,'listening');
const port = portSrv.address().port;
await new Promise(r=>portSrv.close(r));
const base = 'http://127.0.0.1:'+port;
const stub = path.join(d,'stub.mjs');
await fs.writeFile(stub,`
import fs from 'node:fs';
const orig=Date; globalThis.Date=class extends orig { constructor(...args){super(...(args.length?args:[1700000000000]));} };
const events=process.env.FIX_EVENTS;
globalThis.fetch = async (raw,opts) => {
 const u=new URL(raw);
 const j=(x,status=200)=>Response.json(x,{status});
 const line=(o)=>JSON.stringify(o)+'\\n';
 if(u.hostname==='api.chksz.com'){
  fs.appendFileSync(events, u.pathname+'\\n');
  const id=u.searchParams.get('id');
  if(u.pathname==='/api/163_playlist') return j({data:{tracks:[{id:100,name:'Fixture Rain',ar:[{name:'Synthetic Artist'}],al:{name:'Fake Album'}},{id:101,name:'Fixture Sun',artist:'Synthetic Artist'},{id:0,name:''}]}});
  if(u.pathname==='/api/163_music'){
    if(id==='650') return j({msg:'Fixture rate limit'},429);
    if(id==='649') return j({data:{}});
    return j({data:{url: process.env.FIX_ORIGIN+'/out/bgm/Fixture%20Local.wav',name:'Fixture track',artist:'Synthetic Artist'}});
  }
  if(u.pathname==='/api/163_search') return j({data:{songs:[{id:100,name:'Fixture Search'}]}});
 }
 if (u.hostname==='openspeech.bytedance.com' && u.pathname==='/api/v3/tts/unidirectional'){
  fs.appendFileSync(events, 'TTS\\n');
  const rp=JSON.parse(opts.body).req_params;
  if(rp.text==='拒绝样本') return j({message:'fixture unavailable'},503);
  if(rp.text==='空音频样本') return new Response(line({code:1,message:'fixture synthesis failed'}));
  const p=rp.text.includes('样本乙')?'partial.mp3':'good.mp3';
  const blob=fs.readFileSync(process.env.FIX_DIR+'/'+p).toString('base64');
  if(rp.text==='截断样本') return new Response(line({code:0,data:blob.slice(0,160)})+line({code:93001,message:'fixture stream interrupted'}));
  if(rp.text==='并发样本甲' || rp.text==='并发样本乙') { return new Response(line({code:0,data:blob})+line({code:20000000}));}
  return new Response(line({code:0,data:blob.slice(0,160)})+line({code:0,data:blob.slice(160)})+line({code:20000000}));
 }
 throw new Error('Upstream network disabled for fixture: '+u.hostname);
};
`);
const events=path.join(d,'events.txt');
await fs.writeFile(events,'');
// --import 只接受 file: URL: Windows 绝对盘符路径 (E:\...) 直接传会被当成裸包名而失败
const svc=spawn(process.execPath,['--import',pathToFileURL(stub).href,path.join(d,'工具','本地服务.mjs')],{
 cwd:d,env:{PATH:process.env.PATH, HOME:d, PORT:String(port), HOST:'127.0.0.1', GABBY_ASSETS_DIR:path.join(d,'assets'), ST_VOICE_SETTINGS:path.join(d,'local-settings.json'), CHKSZ_API_KEY:'chksz_SYNTHETIC_MOCK_ONLY',DOUBAO_TTS_API_KEY:'SYNTHETIC_MOCK_ONLY', FIX_DIR:d,FIX_EVENTS:events,FIX_ORIGIN:base}
});
let logs='';
svc.stdout.on('data',x=>logs+=x);svc.stderr.on('data',x=>logs+=x);
const get=async r=>{const resp=await fetch(base+r);return {status:resp.status,...await resp.json()}};
const post=async (r,body)=>{const resp=await fetch(base+r,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:resp.status,...await resp.json()}};
const tts=(line,floor,swipe=0,character='测试角色')=>post('/api/tts',{line,floor,swipe,character});
const bytes=async url=>{assert.equal(new URL(url).origin,base);const r=await fetch(url);assert.equal(r.status,200);return Buffer.from(await r.arrayBuffer());};
try {
 for(let i=0;i<80;i++) { try{ await fetch(base+'/');break; }catch{ await new Promise(r=>setTimeout(r,25));} }

 const sha=(b)=>createHash('sha256').update(b).digest('hex');
 const toneA=sha(await fs.readFile(path.join(d,'good.mp3')));
 const toneB=sha(await fs.readFile(path.join(d,'partial.mp3')));
 assert.notEqual(toneA,toneB);
 const capture=async(u)=>sha(await bytes(u));
 for (const mode of ['sequential','concurrent','distinct-floor','distinct-swipe']) {
   const trials=[];
   for(let i=0;i<(mode==='sequential'||mode==='concurrent'?5:1);i++){
    const floor={sequential:40,concurrent:55,'distinct-floor':75,'distinct-swipe':80}[mode]+i;
    let a,b,immediate;
    if(mode==='concurrent'){[a,b]=await Promise.all([tts('并发样本甲',floor),tts('并发样本乙',floor)]);}
    else {a=await tts('并发样本甲',floor);immediate=await capture(a.audio_url);b=await tts('并发样本乙',floor+(mode==='distinct-floor'?1:0),mode==='distinct-swipe'?1:0);}
    assert.equal(a.status,200);assert.equal(b.status,200);
    const hashA=await capture(a.audio_url),hashB=await capture(b.audio_url);
    trials.push({fileA:a.filename,fileB:b.filename,immediate,hashA,hashB,ok:a.audio_url!==b.audio_url&&hashA===toneA&&hashB===toneB&&(!immediate||immediate===toneA)});
   }
   console.log(JSON.stringify({id:'tts/'+mode,pass:trials.every(x=>x.ok),toneA,toneB,trials}));
 }
}finally{
 svc.kill();
 await Promise.race([once(svc,'exit'),new Promise(r=>setTimeout(r,1500))]);
 if(process.env.KEEP_FIXTURE==='1') console.log(d,logs);
 else await fs.rm(d,{recursive:true,force:true});
}
