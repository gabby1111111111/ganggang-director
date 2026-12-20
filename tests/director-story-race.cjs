// Offline, synthetic Tavern Helper + bridge; imports the production bundle through the real importer.
// After building: PLAYWRIGHT_MODULE=/path/to/playwright CHROMIUM_PATH=/path/to/chromium node tests/director-story-race.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const repo = path.resolve(__dirname, '..');
const bundle = fs.readFileSync(process.env.DIRECTOR_BUNDLE || path.join(repo, 'dist/导演台/index.js'));
const importer = JSON.parse(fs.readFileSync(path.join(repo, 'src/导演台/导入到酒馆中.json'))).content;
const jquery = fs.readFileSync(process.env.JQUERY_JS || path.join(repo, 'node_modules/jquery/dist/jquery.js'), 'utf8');
const zod = process.env.ZOD_DIR || path.join(repo, 'node_modules/zod');
const wav = Buffer.alloc(1644); // 100 ms of mono PCM silence, generated in memory
wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);
async function barrier(test) {
  for (let i = 0; i < 300; ++i) { if (test()) return; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('Expected synthetic request barrier was not reached');
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--disable-background-networking', '--autoplay-policy=no-user-gesture-required', '--mute-audio'] });
  const cases = ['normal', 'edit', 'delete', 'swipe', 'swipe-back', 'silent-edit', 'late-registered-edit', 'fresh-after-edit'];
  try {
    console.log(JSON.stringify({ browser: browser.version(), bundleSha256: createHash('sha256').update(bundle).digest('hex') }));
    for (const op of cases) {
      const p = await browser.newPage({ serviceWorkers: 'block' });
      p.setDefaultTimeout(7000);
      const requests = [], unexpected = [], errors = [];
      p.on('pageerror', e => errors.push(e.message));
      let bridgeRelease, ttsRelease;
      const original = '旧稿台词', fresh = '新楼新台词', root = 'http://director.test';
      await p.route('**/*', async r => {
        const q = r.request(), u = new URL(q.url());
        const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
        const json = d => r.fulfill({ contentType: 'application/json', headers, body: JSON.stringify(d) });
        if (u.hostname === 'director.test') {
          if (q.method() === 'OPTIONS') return r.fulfill({ status: 204, headers });
          if (u.port === '8001' && u.pathname === '/') return r.fulfill({ contentType: 'text/html', body:
            '<!doctype html><meta charset="utf-8"><div id="extensions_settings"></div><main id="chat"><div class="mes" mesid="1"><div class="mes_text">旧稿台词</div></div></main>' });
          if (u.port === '5500' && decodeURIComponent(u.pathname) === '/dist/导演台/index.js') return r.fulfill({ contentType: 'text/javascript', headers, body: bundle });
          if (u.port === '8001' && u.pathname.startsWith('/zod/')) return r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(zod, u.pathname.slice(5))) });
          if (u.pathname === '/api/bridge') {
            const j = q.postDataJSON(), id = j.host_session.request_id;
            requests.push(['bridge', id]);
            if (id === '1-0' || id === '2-0') {
              const line = id === '1-0' ? original : fresh;
              assert(j.messages.at(-1).content.includes(line));
              if (id === '1-0') await new Promise(f => { bridgeRelease = f; });
              return json({ choices: [{ message: { role: 'assistant', tool_calls: [{ id: 't', type: 'function',
                function: { name: 'speak', arguments: JSON.stringify({ character: '合成角色', line }) } }] } }] });
            }
            return json({ choices: [{ message: { role: 'assistant', content: 'done' } }] });
          }
          if (u.pathname === '/api/tts') {
            const { floor, line } = q.postDataJSON(); requests.push(['tts', floor, line]);
            if (op === 'late-registered-edit') await new Promise(f => { ttsRelease = f; });
            return json({ ok: true, audio_url: root + ':5500/out/director/tts/fixture.wav' });
          }
          if (u.pathname === '/out/director/tts/fixture.wav') return r.fulfill({ headers, contentType: 'audio/wav', body: wav });
        }
        unexpected.push(q.method() + ' ' + u.pathname); return r.abort();
      });
      await p.goto(root + ':8001'); await p.addScriptTag({ content: jquery });
      await p.evaluate(async original => {
        window.z = await import('/zod/index.js');
        window.zevents = {}; window.eventOn = (e, f) => { zevents[e] = f; };
        window.tavern_events = { MESSAGE_RECEIVED: 'recv', MESSAGE_SWIPED: 'swipe', MESSAGE_DELETED: 'delete', MESSAGE_EDITED: 'edit', CHAT_CHANGED: 'chat' };
        window.SillyTavern = { getCurrentChatId: () => 'room' }; window.errorCatched = f => f;
        window.toastr = { success(){}, warn(){}, warning(){}, info(){}, error(){} }; window.getScriptId = () => 'qa';
        window.rows = { 1: { swipes: [original], swipe_id: 0, message_id: 1, role: 'assistant' } };
        window.getChatMessages = id => rows[id] ? [rows[id]] : []; window.getLastMessageId = () => Math.max(...Object.keys(rows).map(Number));
        const vs = { script: {}, chat: {} }; window.getVariables = ({ type }) => vs[type];
        window.insertOrAssignVariables = (patch, { type }) => Object.assign(vs[type], structuredClone(patch));
        window.played = []; document.addEventListener('playing', () => {}, true);
        const Audio0 = window.Audio; window.Audio = function(u){ const a = new Audio0(u); a.onplaying = () => played.push('playing'); return a; };
        const fetch0 = window.fetch; window.fetch = async (...a) => {
          const r = await fetch0(...a);
          if (String(a[0]).endsWith('/api/tts')) {
            const read = r.json.bind(r); r.json = async () => { const result = await read(); setTimeout(() => { window.ttsSettled = true; }, 0); return result; };
          }
          return r;
        };
      }, original);
      await p.evaluate(v => eval(v), importer); await p.waitForFunction(() => !!zevents.recv);
      await p.evaluate(() => zevents.recv(1, 'normal')); await barrier(() => bridgeRelease);
      async function mutate(op) {
        await p.evaluate(op => {
          if (op === 'delete') { delete rows[1]; document.querySelector('.mes').remove(); zevents.delete(1); }
          else if (op.startsWith('swipe')) {
            rows[1].swipes.push('重抽'); rows[1].swipe_id = 1; zevents.swipe(1);
            if (op === 'swipe-back') { rows[1].swipe_id = 0; zevents.swipe(1); }
          } else { rows[1].swipes[0] = '改稿'; if (op !== 'silent-edit') zevents.edit(1); }
        }, op);
      }
      if (op !== 'normal' && op !== 'late-registered-edit') await mutate(op);
      if (op === 'fresh-after-edit') await p.evaluate(fresh => {
        rows[2] = { swipes:[fresh], swipe_id:0, message_id:2, role:'assistant' };
        document.querySelector('#chat').insertAdjacentHTML('beforeend','<div class="mes" mesid="2"><div class="mes_text"></div></div>');
        zevents.recv(2, 'normal');
      }, fresh);
      bridgeRelease();
      if (op === 'late-registered-edit') { await barrier(() => ttsRelease); await mutate('edit'); ttsRelease(); }
      await p.waitForFunction(() => __daoyantai.events.some(x => /(?:done|stale) 1-0/.test(x)));
      const audible = op === 'normal' || op === 'fresh-after-edit';
      if (audible) await p.waitForFunction(() => played.length > 0);
      if (op === 'late-registered-edit') await p.waitForFunction(() => window.ttsSettled);
      const out = await p.evaluate(() => ({
        actions: (getVariables({ type:'script' })['导演台动作登记表']?.actions ?? []).map(a => [a.floor, a.status]),
        index: Object.values(getVariables({type:'chat'})['导演台楼层语音索引']?.room || {}).map(v => [v.floor, v.line]),
        pills: document.querySelectorAll('.dyt-voice-pill').length, playing: played.length,
      }));
      const floor = op === 'fresh-after-edit' ? 2 : 1, line = floor === 2 ? fresh : original;
      assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
      assert.deepEqual(requests.filter(x => x[0] === 'tts'), audible || op === 'late-registered-edit' ? [['tts',floor,line]] : [], op);
      assert.deepEqual(out.actions, audible ? [[floor,'submitted']] : op === 'late-registered-edit' ? [[1,'void']] : [], op);
      assert.deepEqual(out.index, audible ? [[floor,line]] : [], op);
      assert.equal(out.pills, audible ? 1 : 0, op); assert.equal(out.playing, audible ? 1 : 0, op);
      if (!audible && op !== 'late-registered-edit') assert.deepEqual(requests, [['bridge','1-0']], op);
      console.log(JSON.stringify({ op, requests, ...out })); await p.close();
    }
    console.log('PASS ' + cases.length + '/' + cases.length);
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
