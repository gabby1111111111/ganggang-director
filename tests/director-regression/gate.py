#!/usr/bin/env python3
"""Lock behavioral assertions for baseline RED and candidate GREEN, never substitute historical logs."""
import concurrent.futures,hashlib,json,os,sys,subprocess,pathlib
from pathlib import Path
here=Path(__file__).resolve().parent
repo=Path(sys.argv[1]).resolve();out=Path(sys.argv[2]).resolve();out.mkdir(parents=True,exist_ok=True)
def digest(p): return hashlib.sha256(p.read_bytes()).hexdigest()
head=subprocess.check_output(['git','rev-parse','HEAD'],cwd=repo,text=True).strip()
spec={'story':['node',str(here/'story.cjs')],'gallery':[sys.executable,str(here/'gallery.py')],'bgm':['node',str(here/'bgm.cjs')],'tts':['node',str(here/'tts.mjs')]}
must={k:set((k+'/'+i for i in ids.split())) for k,ids in {'story':'none edit swipe delete late_registered_edit','gallery':'delayed-switch normal-switch delayed-remove normal-remove','bgm':'pause-pending explicit-restart A-late-after-B no-unexpected-requests-errors','tts':'sequential concurrent distinct-floor distinct-swipe'}.items()}
def suite(k):
 try: p=subprocess.run(spec[k]+[str(repo)],capture_output=True,text=True,timeout=145)
 except subprocess.TimeoutExpired as e: return {'suite':k,'error':'timeout','pass':False}
 (out/(k+'.log')).write_text(p.stdout+'\n'+p.stderr)
 rows=[]
 for line in p.stdout.splitlines():
  try: v=json.loads(line)
  except ValueError: continue
  if isinstance(v,dict) and 'id'in v: rows.append(v)
 ids=[r['id'] for r in rows]; integrity=p.returncode==0 and len(ids)==len(must[k]) and set(ids)==must[k]
 return {'suite':k,'exit':p.returncode,'all_expected_cases_measured':integrity,'pass':integrity and all(r['pass'] for r in rows),'cases':{r['id']:r['pass'] for r in rows}}
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool: suites=list(pool.map(suite,spec))
files=['dist/导演台/index.js','工具/本地服务.mjs','src/导演台/导入到酒馆中.json']
manifest={'head':head,'git_state':subprocess.check_output(['git','status','--short','--untracked-files=no'],cwd=repo,text=True).strip(),'file_sha256':{f:digest(repo/f) for f in files},'harness_sha256':{f:digest(here/f) for f in ['gate.py','story.cjs','gallery.py','bgm.cjs','tts.mjs','tone.mp3']},'suites':suites,'green':all(v['pass'] for v in suites)}
(out/'summary.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n')
print(json.dumps(manifest,ensure_ascii=False,indent=2),flush=True)
sys.exit(0 if manifest['green'] else 1)
