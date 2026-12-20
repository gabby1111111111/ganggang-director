#!/usr/bin/env python3
"""Verify expected red->green exactly, not just latest exit code. Args: base/summary.json candidate/summary.json."""
import json,sys
from pathlib import Path
def require(p,msg):
 if not p: raise SystemExit('NOT SIGNED: '+msg)
base,candidate=(json.loads(Path(p).read_text()) for p in sys.argv[1:3])
required={'story/edit','story/swipe','story/delete','gallery/delayed-switch','gallery/delayed-remove','bgm/pause-pending','bgm/A-late-after-B','tts/sequential','tts/concurrent'}
require(base['head']=='58f37edaafa8767f84a5f45c06f09e39606bdb9f' and base['git_state']=='','wrong baseline')
require(base['file_sha256']['dist/导演台/index.js']=='d17eb1d8d9bc3371e188a9cd2af84f341fdec1eaab104fa1af87d0a9e25bc485','wrong baseline player')
require(base['harness_sha256']==candidate['harness_sha256'],'different assertions')
require(all(x.get('all_expected_cases_measured') for x in base['suites']+candidate['suites']),'not all cases executed')
def outcomes(m):return {k:v for s in m['suites'] for k,v in s['cases'].items()}
b,c=map(outcomes,(base,candidate))
require(len(b)==17 and set(b)==set(c),'case inventory mismatch')
require({k for k,v in b.items() if not v}==required,'baseline control(s) or repro not as expected')
require(all(c.values()) and candidate['green'],'candidate failure(s): '+', '.join(k for k,v in c.items() if not v))
print(f"VERIFIED {len(c)} acceptance cases: {len(required)} reproduced on baseline then fixed, {len(c)-len(required)} controls preserved; all six harness input fingerprints match.")
print('candidate commit:',candidate['head'])
for f,h in candidate['file_sha256'].items():print(h, f)
