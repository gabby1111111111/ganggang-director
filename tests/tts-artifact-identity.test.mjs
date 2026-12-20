// Run with: node --test tests/tts-artifact-identity.test.mjs
// Real local service, disk and HTTP; a synthetic upstream (no credentials, network or codec needed).
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

test('TTS URLs keep their original bytes, including across service restarts', { timeout: 20000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'director-tts-id-'));
  const entry = path.join(dir, '工具', '本地服务.mjs');
  const out = path.join(dir, 'out', 'director', 'tts');
  const preload = path.join(dir, 'fixture.mjs');
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => { await stop(); await fs.rm(dir, { recursive: true, force: true }); });
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.copyFile(new URL('../工具/本地服务.mjs', import.meta.url), entry);
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(dir, '工具', 'voices.json'), '{"default_voice_id":"fixture","characters":[]}');
  await fs.writeFile(preload, `
    import http from 'node:http';
    const listen = http.Server.prototype.listen;
    http.Server.prototype.listen = function (...args) {
      this.once('listening', () => process.send(this.address().port));
      return listen.apply(this, args);
    };
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [2030, 0, 2, 3, 4, 5])); }
    };
    globalThis.fetch = async (url, options) => {
      if (url !== 'https://openspeech.bytedance.com/api/v3/tts/unidirectional') throw Error('unexpected upstream');
      const { text } = JSON.parse(options.body).req_params;
      const data = Buffer.from('synthetic:' + text).toString('base64');
      return new Response([JSON.stringify({code:0,data}), JSON.stringify({code:20000000})].join('\\n'));
    };
  `);
  async function start(port = 0) {
    child = fork(entry, [], {
      cwd: dir, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: ['--import', pathToFileURL(preload).href],
      env: { HOST: '127.0.0.1', PORT: String(port), GABBY_ASSETS_DIR: dir, ST_VOICE_SETTINGS: path.join(dir, 'none'),
        DOUBAO_TTS_API_KEY: 'fixture-no-external-calls', SystemRoot: process.env.SystemRoot || '' },
    });
    const [actualPort] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
    return 'http://127.0.0.1:' + actualPort;
  }
  const base = await start();
  async function speak(line, floor, swipe) {
    const res = await fetch(base + '/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ line, floor, swipe }), signal: AbortSignal.timeout(3000) });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(new URL(data.audio_url).origin, base);
    assert.equal(new URL(data.audio_url).pathname, '/out/director/tts/' + encodeURIComponent(data.filename));
    return { url: data.audio_url, bytes: 'synthetic:' + line };
  }
  async function verify({ url, bytes }) {
    const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^audio\/mpeg\b/);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(bytes));
  }
  const old = '20300102-030405_f31_s0.mp3';
  const legacy = { url: base + '/out/director/tts/' + old, bytes: 'historical audio' };
  await fs.writeFile(path.join(out, old), legacy.bytes);
  await verify(legacy);
  const first = await speak('第一句', 31, 0);
  await verify(first);
  const second = await speak('第二句', 31, 0);
  assert.notEqual(first.url, second.url, 'same second/floor/swipe, sequential requests');
  await verify(first);
  await verify(second);
  const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => speak('并发' + i, 31, 0)));
  const controls = [await speak('不同楼层', 32, 0), await speak('切换回复', 31, 1)];
  const all = [legacy, first, second, ...burst, ...controls];
  assert.equal(new Set(all.map(x => x.url)).size, all.length, 'including old URL, concurrent requests and controls');
  await Promise.all(all.map(verify));
  await stop();
  assert.equal(await start(Number(new URL(base).port)), base);
  await Promise.all(all.map(verify));
});
