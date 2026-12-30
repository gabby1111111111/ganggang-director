/* 服务端隔离回归（Node 内置 test runner，无第三方依赖）
   在完全隔离的临时目录里启动 工具/本地服务.mjs，配合成 fixture + 本机假上游：
   只读隔离目录内的文件，只连 127.0.0.1 动态端口，不占 5500/8000、不接业务网络、不读仓库外真实配置。

   运行：node --test tests/director-regression/audit-server.test.mjs
   可指定仓库：node --test tests/director-regression/audit-server.test.mjs <repo>

   断言口径（与 CODEX-AUDIT-2026-12-23.md §5.A 对应）：
   1. 同秒同楼同机位两束图不覆盖：文件名独立、各自字节可回读（顺序 + 并发）。
   2. 色卡并发保存：全部条目保留、无丢失、内置色卡不被冲掉；库满时有明确上限错误。
   3. 非法色码 / 非法 id 一律 400 且不落库；合法色码统一大写入库。
   4. mood / reason / 自由 tags 不外发（默认远端抽取关闭，只本地打分）。
   5. 静态访问是「回环 + 允许列表」：跨源只回显受信任 Origin、陌生来源 403 且拿不到 ACAO、
      路径穿越与私密文件（.env.local / 库外配置）一律 404、Host 头不参与地址推导。
   6. TTS 同秒同楼同 swipe 并发不覆盖：两条 URL 各自回读最初字节。 */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));
const SERVICE = path.join(REPO, '工具', '本地服务.mjs');
const EXTRA_ORIGIN = 'http://localhost:8000'; // 通过 DIRECTOR_ALLOWED_ORIGINS 显式追加的来源
const LOOPBACK_DEFAULT_ORIGIN = 'http://127.0.0.1:8001'; // 内置默认允许列表里的回环成员
const TRUSTED_ORIGIN = EXTRA_ORIGIN; // 下面「受信任 Origin」一律指显式登记的那一个
const HOSTILE_ORIGIN = 'http://evil.example:8080';
const TIGHT = 5;

// —— 合成素材：两种「频率」用不同填充区分，不依赖 ffmpeg；1x1 PNG 作为出图结果 ——
const TONE_A = Buffer.from('SYNTHETIC-TONE-A'.repeat(64));
const TONE_B = Buffer.from('SYNTHETIC-TONE-B'.repeat(64));
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const sha = b => createHash('sha256').update(b).digest('hex');
// 冻结时间：服务端文件名带本地时间戳，只有同秒才可能互相覆盖
const FROZEN_MS = new Date(2026, 0, 2, 3, 4, 5).getTime();

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const UPSTREAM_STUB = `import fs from 'node:fs';
import dnsPromises from 'node:dns/promises';
const orig = Date;
globalThis.Date = class extends orig {
  constructor(...args) { super(...(args.length ? args : [${FROZEN_MS}])); }
  static now() { return ${FROZEN_MS}; }
};
const origLookup = dnsPromises.lookup.bind(dnsPromises);
const FAKE_DNS = {
  'dualstack-public.example': [
    {address: '104.21.1.2', family: 4},
    {address: '2606:4700::6815:102', family: 6},
  ],
  'dualstack-private-v6.example': [
    {address: '104.21.1.2', family: 4},
    {address: 'fc00::1', family: 6},
  ],
  'dualstack-mapped-loopback.example': [
    {address: '104.21.1.2', family: 4},
    {address: '::ffff:127.0.0.1', family: 6},
  ],
};
dnsPromises.lookup = async (host, opts) => {
  const key = String(host ?? '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FAKE_DNS, key)) {
    return opts && opts.all ? FAKE_DNS[key] : FAKE_DNS[key][0];
  }
  return origLookup(host, opts);
};
const PNG_FIXTURE = Buffer.from('${PNG_1PX.toString('base64')}', 'base64');
const log = (x) => fs.appendFileSync(process.env.FIX_EVENTS, x + '\\n');
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (raw, opts = {}) => {
  const u = new URL(raw);
  const body = typeof opts.body === 'string' ? opts.body : '';
  const json = (v, status = 200) => Response.json(v, {status});
  const line = (o) => JSON.stringify(o) + '\\n';
  if (u.hostname === 'dualstack-public.example' && u.pathname === '/pic.png') {
    log('DUALSTACK_PUBLIC ' + u.pathname);
    return new Response(PNG_FIXTURE, {status: 200, headers: {'content-type': 'image/png'}});
  }
  // 合法上游只有本机假图片服务与假豆包 TTS；任何别的绝对地址（含私网诱饵端口）都是泄漏
  if (process.env.IMAGE_API_BASE && u.origin === process.env.IMAGE_API_BASE) {
    log('IMAGE ' + u.pathname);
    return nativeFetch(raw, opts);
  }
  if (u.hostname === 'openspeech.bytedance.com' && u.pathname === '/api/v3/tts/unidirectional') {
    const rp = JSON.parse(body).req_params;
    log('TTS ' + rp.text);
    if (rp.text === '拒绝样本') return json({message: 'fixture unavailable'}, 503);
    const blob = (rp.text.includes('乙') ? process.env.FIX_TONE_B : process.env.FIX_TONE_A).toString('base64');
    // 模拟流式：拆两段 + 结束码
    return new Response(line({code: 0, data: blob.slice(0, 96)}) + line({code: 0, data: blob.slice(96)}) + line({code: 20000000}));
  }
  log('ESCAPED ' + u.href);
  throw new Error('fixture: 上游未提供该路由，已阻断: ' + u.hostname + u.pathname);
};
`;

async function startFixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'director-audit-srv-'));
  const toolsDir = path.join(dir, '工具');
  await fs.mkdir(toolsDir);
  await fs.mkdir(path.join(dir, 'dist', '导演台'), {recursive: true});
  await fs.mkdir(path.join(dir, 'assets', 'img'), {recursive: true});
  // 交互校验：测试机若把 TEMP 放在点开头目录（如 .tmp），服务的隐藏文件规则会波及整个夹具，必须先判定
  const realDir = await fs.realpath(dir);
  const dotSegments = path
    .relative(await fs.realpath(path.parse(realDir).root), realDir)
    .split(path.sep)
    .filter(seg => seg.startsWith('.'));
  assert.deepEqual(dotSegments, [], `隔离目录路径含点开头段，静态夹具不可靠: ${realDir}`);
  await fs.copyFile(SERVICE, path.join(toolsDir, '本地服务.mjs'));
  await fs.writeFile(path.join(dir, 'dist', '导演台', 'index.js'), '/* fixture release bundle */\n');
  await fs.writeFile(path.join(dir, 'assets', 'img', 'fixture.png'), PNG_1PX);
  await fs.writeFile(path.join(dir, 'assets', 'img', 'fixture.txt'), 'synthetic asset');
  // 隔离目录里放两个「像私密配置」的哨兵，用来证明它们不会被静态服务读出去
  await fs.writeFile(path.join(toolsDir, '.env.local'), 'SECRET_SENTINEL=1\n');
  await fs.writeFile(path.join(dir, 'local-settings.json'), '{"SENTINEL":"must-not-be-served"}');
  await fs.writeFile(
    path.join(toolsDir, 'palettes.json'),
    JSON.stringify({version: 1, palettes: [{id: 'seed_sunny', name: '合成晴天', moods: ['晴天'], hex_colors: ['#AABBCC', '#112233', '#445566'], provenance: {source: 'fixture'}}]}),
  );
  await fs.writeFile(path.join(toolsDir, 'bgm-playlists.json'), JSON.stringify({default_playlist_id: '10', playlists: []}));
  await fs.writeFile(
    path.join(toolsDir, 'voices.json'),
    JSON.stringify({default_voice_id: 'fixture-default', characters: [{id: 'fixture-char', names: ['测试角色'], voice_id: 'fixture-voice'}]}),
  );

  const events = path.join(dir, 'upstream-events.log');
  await fs.writeFile(events, '');
  const stub = path.join(dir, 'fixture-upstream.mjs');
  await fs.writeFile(stub, UPSTREAM_STUB);

  // 本机假图片上游（独立回环动态端口，不是业务网络）
  // 支持 /redir：返回 302 跳到 ?to= 指定的地址，用来验证服务端不会顺着重定向摸到私网
  const imageUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname === '/redir') {
        const target = url.searchParams.get('to') || '';
        res.writeHead(302, {Location: target});
        res.end();
        return;
      }
      const json = {data: [{b64_json: PNG_1PX.toString('base64')}]};
      const body = Buffer.concat(chunks).toString('utf8');
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      // 测试可通过 subject 里嵌入 FIXTURE-URL:<地址> 让上游改回「第三方直链」
      // （subject 会出现在 upstreamBody.prompt 里；用 subject 而非 prompt 是为了不被任何改写规则吃掉）
      const marker = String(parsed?.prompt ?? parsed?.subject ?? '').match(/FIXTURE-URL:(https?:\/\/[A-Za-z0-9.:/?=&_%-]+)/);
      if (marker) json.data[0] = {url: marker[1]};
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(json));
    });
  });
  imageUpstream.listen(0, '127.0.0.1');
  await once(imageUpstream, 'listening');
  const imageUpstreamBase = `http://127.0.0.1:${imageUpstream.address().port}`;

  // 私网诱饵：任何命中都说明服务端（或它的重定向跟随）摸到了本不该访问的地址
  const secretHits = {count: 0, paths: []};
  const secretSrv = http.createServer((req, res) => {
    secretHits.count += 1;
    secretHits.paths.push(req.url || '');
    res.writeHead(200, {'Content-Type': 'image/png'});
    res.end(PNG_1PX);
  });
  secretSrv.listen(0, '127.0.0.1');
  await once(secretSrv, 'listening');
  const secretBase = `http://127.0.0.1:${secretSrv.address().port}`;

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['--import', pathToFileURL(stub).href, path.join(toolsDir, '本地服务.mjs')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      USERPROFILE: dir,
      PORT: String(port),
      HOST: '127.0.0.1',
      GABBY_ASSETS_DIR: path.join(dir, 'assets'),
      DIRECTOR_ASSETS_DIR: path.join(dir, 'assets'),
      ST_VOICE_SETTINGS: path.join(dir, 'local-settings.json'),
      DOUBAO_TTS_API_KEY: 'synthetic-only-not-a-key',
      IMAGE_API_BASE: imageUpstreamBase,
      IMAGE_MODEL: 'fixture-image-model',
      JUDGE_MODEL: 'fixture-judge-model',
      IMAGE_API_KEY: 'synthetic-only-image-key',
      DIRECTOR_ALLOWED_ORIGINS: EXTRA_ORIGIN,
      FIX_EVENTS: events,
      FIX_TONE_A: TONE_A.toString('base64'),
      FIX_TONE_B: TONE_B.toString('base64'),
      FIX_PNG_B64: PNG_1PX.toString('base64'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', x => (logs += x));
  child.stderr.on('data', x => (logs += x));
  for (let i = 0; i < 240; i++) {
    if (child.exitCode !== null) throw new Error(`夹具服务提前退出 (${child.exitCode}):\n${logs}`);
    try {
      if ((await fetch(base + '/dist/' + encodeURIComponent('导演台') + '/index.js')).ok) break;
    } catch {
      /* 还没起来 */
    }
    await new Promise(r => setTimeout(r, 50));
    if (i === 239) throw new Error(`夹具服务未就绪:\n${logs}`);
  }
  return {
    dir,
    base,
    port,
    child,
    logs: () => logs,
    imageUpstreamBase,
    secretBase,
    secretHits,
    palettesPath: path.join(toolsDir, 'palettes.json'),
    outDirector: path.join(dir, 'out', 'director'),
    readEvents: async () => (await fs.readFile(events, 'utf8')).split('\n').filter(Boolean),
    stop: async () => {
      child.kill();
      await Promise.race([once(child, 'exit'), new Promise(r => setTimeout(r, 2000))]);
      await new Promise(r => imageUpstream.close(r));
      await new Promise(r => secretSrv.close(r));
      await fs.rm(dir, {recursive: true, force: true});
    },
  };
}

/** 服务端返回的绝对地址可能是 127.0.0.1 或 localhost，只要端口对得上就是本夹具 */
const sameOrigin = (url, fx) => {
  const u = new URL(url);
  return Number(u.port) === fx.port && ['127.0.0.1', 'localhost'].includes(u.hostname);
};

const readBytes = async (url, fx) => {
  assert.ok(sameOrigin(url, fx), `返回地址必须指回夹具服务: ${url}`);
  const resp = await fetch(url);
  assert.equal(resp.status, 200, `回读失败 ${url}`);
  return Buffer.from(await resp.arrayBuffer());
};

const post = async (base, route, body, headers = {}) => {
  const resp = await fetch(base + route, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', ...headers},
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return {status: resp.status, json, text, headers: resp.headers};
};

/** 同时收 Origin 与 Host 的变体（Host 是 fetch 的受限头：跨源请求里会被丢弃，本机同源校验下才可信） */
async function requestWithHeaders(base, route, {method = 'GET', body = null, origin = null, host = null} = {}) {
  const url = new URL(base + route);
  const headers = {Connection: 'close'};
  if (origin) headers.Origin = origin;
  if (host) headers.Host = host;
  let payload = '';
  if (body !== null) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(payload);
  }
  const raw = await new Promise((resolve, reject) => {
    const req = net.connect(Number(url.port), url.hostname, () => {
      req.write(`${method} ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${host || url.host}\r\n`);
      for (const [k, v] of Object.entries(headers)) req.write(`${k}: ${v}\r\n`);
      req.write('\r\n');
      if (payload) req.write(payload);
    });
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const split = raw.indexOf('\r\n\r\n');
  const head = raw.slice(0, split).split('\r\n');
  const status = Number(head[0].split(' ')[1]);
  const resHeaders = new Map(
    head.slice(1).map(line => {
      const at = line.indexOf(':');
      return [line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()];
    }),
  );
  return {status, headers: resHeaders, body: raw.slice(split + 4)};
}

const shoot = (fx, floor, swipe) =>
  post(fx.base, '/api/generate-image', {subject: `合成镜头 f${floor}`, prompt: `FIXTURE f${floor} s${swipe}`, floor, swipe});

const palette = fx => fetch(fx.base + '/api/palettes').then(r => r.json());

let fx;
const fixtureState = {};
test.before(async () => {
  fx = await startFixture();
});
test.after(async () => {
  if (fx) await fx.stop();
});

test('同秒同楼同机位两束图不互相覆盖（顺序 + 并发）', async () => {
  const first = await shoot(fx, 41, 1);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.ok, true);
  // 第一束先记下字节，再做第二束：旧实现后写会覆盖前一张
  const hashFirst = sha(await readBytes(first.json.image_url, fx));
  const second = await shoot(fx, 41, 1);
  assert.equal(second.status, 200, second.text);
  assert.notEqual(second.json.filename, first.json.filename, '同秒同楼同机位不得复用文件名');
  assert.notEqual(second.json.image_url, first.json.image_url);
  assert.equal(sha(await readBytes(first.json.image_url, fx)), hashFirst, '后一次出图不得覆盖前一张的字节');
  assert.equal(sha(await readBytes(second.json.image_url, fx)), sha(PNG_1PX));

  // 并发：同一秒、同楼、同 swipe 的 TIGHT 张同时提交
  const many = await Promise.all(Array.from({length: TIGHT}, () => shoot(fx, 42, 1)));
  const names = [];
  for (const r of many) {
    assert.equal(r.status, 200, r.text);
    names.push(r.json.filename);
    assert.equal(sha(await readBytes(r.json.image_url, fx)), sha(PNG_1PX));
  }
  assert.equal(new Set(names).size, names.length, `并发文件名必须互不相同: ${names.join(', ')}`);
  const outFiles = await fs.readdir(path.join(fx.dir, 'out', 'director'));
  for (const n of names) assert.ok(outFiles.includes(n), `磁盘上应保留 ${n}`);
});

test('色卡并发保存不丢条目，内置色卡不被冲掉', async () => {
  const items = Array.from({length: TIGHT}, (_, i) => ({
    id: `audit_pal_${i}`,
    name: `合成色卡 ${i}`,
    moods: [`合成氛围${i}`],
    hex_colors: [`#00000${i}`, '#FFFFFF', '#123456'],
  }));
  const results = await Promise.all(items.map(item => post(fx.base, '/api/palettes/save', item)));
  results.forEach((r, i) => {
    assert.equal(r.status, 200, `第 ${i} 条保存应成功: ${r.text}`);
    assert.equal(r.json.ok, true);
  });
  const lib = await palette(fx);
  const ids = (lib.palettes || []).map(p => p.id);
  fixtureState.savedPaletteId = items[0].id;
  for (const item of items) assert.ok(ids.includes(item.id), `并发保存后 ${item.id} 丢失（实际 ${ids.join(',')}）`);
  assert.ok(ids.includes('seed_sunny'), '内置色卡不能被并发保存覆盖掉');
  // 落盘文件必须是完整合法 JSON（原子替换，不能留下半截）
  const onDisk = JSON.parse(await fs.readFile(path.join(fx.dir, '工具', 'palettes.json'), 'utf8'));
  assert.equal(onDisk.palettes.length, ids.length);
});

test('非法色码与非法 id 一律 400 且不落库', async () => {
  const before = await palette(fx);
  const cases = [
    {name: '非 hex 字符串', body: {id: 'audit_bad_hex', hex_colors: ['red', 'javascript:alert(1)', '#AABBCC']}},
    {name: '色码数量不足', body: {id: 'audit_short_hex', hex_colors: ['#AABBCC', '#112233']}},
    {name: '空色码', body: {id: 'audit_empty_hex', hex_colors: []}},
    {name: 'id 含路径字符', body: {id: '../escape', hex_colors: ['#AABBCC', '#112233', '#445566']}},
    {name: '缺 id', body: {hex_colors: ['#AABBCC', '#112233', '#445566']}},
  ];
  for (const c of cases) {
    const r = await post(fx.base, '/api/palettes/save', c.body);
    assert.equal(r.status, 400, `${c.name} 应 400，实际 ${r.status}: ${r.text}`);
    assert.equal(r.json?.ok, false);
  }
  const after = await palette(fx);
  assert.equal(after.palettes.length, before.palettes.length, '被拒绝的请求不得改动色卡库');
  assert.ok(!after.palettes.some(p => String(p.id).includes('escape')));
});

test('mood / reason / 自由 tags 不外发（默认只本地打分）', async () => {
  const mood = 'MOOD-SENTINEL-7f3a';
  const reason = 'REASON-SENTINEL-9c1b';
  const tags = 'TAG-SENTINEL-5d2e';
  const hit = await post(fx.base, '/api/sakuga-palette', {mood: '晴天', reason, tags});
  assert.equal(hit.status, 200, hit.text);
  assert.equal(hit.json.palette_id, 'seed_sunny', '命中招牌库时按本地氛围返回');
  const miss = await post(fx.base, '/api/sakuga-palette', {mood, reason, tags, force_random: true});
  assert.equal(miss.status, 200, miss.text);
  assert.equal(miss.json.ok, true);
  assert.equal(miss.json.fallback, true, '远端抽取未开启时应走本地兜底');
  const wire = JSON.stringify(hit.json) + JSON.stringify(miss.json);
  assert.ok(!wire.includes(mood), '响应体不应回显用户 mood');
  assert.ok(!wire.includes(reason), '响应体不应回显 reason 原文');
  assert.ok(!wire.includes(tags), '响应体不应回显自由 tags 原文');
  const escaped = (await fx.readEvents()).filter(l => l.startsWith('ESCAPED'));
  assert.deepEqual(escaped, [], `不该有任何出网请求: ${escaped.join(' / ')}`);
});

test('静态与跨源：回环允许列表、越界与私密路径拒绝、Host 头不参与推导', async () => {
  // 出图字节本身是可读图片：用它的文件名 + 正确扩展名验证只读图片允许列表（不额外造 fixture 文件）
  const shot = await shoot(fx, 43, 1);
  assert.equal(shot.status, 200, shot.text);
  const asset = await fetch(fx.base + '/out/director/' + encodeURIComponent(shot.json.filename));
  if (asset.status !== 200) {
    const onDisk = await fs.readdir(path.join(fx.dir, 'out', 'director')).catch(e => String(e));
    assert.fail(`出图产物应可作为只读图片回读，实际 ${asset.status}；dir=${JSON.stringify(onDisk)}；name=${shot.json.filename}`);
  }
  assert.equal(sha(Buffer.from(await asset.arrayBuffer())), sha(PNG_1PX));
  // 非图片扩展名一律不可读
  const nonImage = await fetch(fx.base + '/out/director/probe.txt');
  assert.ok([403, 404].includes(nonImage.status), `非图片扩展名不得对外，实际 ${nonImage.status}`);

  // 非图片/目录/越界/私密配置一律不对外（每个路径打标签，避免非 ASCII 路径在控制台里看不清）
  for (const [label, p] of [
    ['非图片扩展名', '/assets/img/fixture.txt'],
    ['图片目录内路径穿越', '/assets/img/../../../local-settings.json'],
    ['编码后的工具/.env.local', '/' + encodeURIComponent('工具') + '/.env.local'],
    ['裸中文工具/.env.local', '/工具/.env.local'],
    ['仓库根 local-settings.json', '/local-settings.json'],
    ['根 .env.local', '/.env.local'],
    ['工具/palettes.json', '/' + encodeURIComponent('工具') + '/palettes.json'],
    ['点开头隐藏文件', '/assets/img/.hidden.png'],
  ]) {
    const resp = await fetch(fx.base + p);
    const body = await resp.text();
    assert.ok([400, 403, 404].includes(resp.status), `${label} 不得对外，实际 ${resp.status}（${body.slice(0, 80)}）`);
    assert.ok(!body.includes('SENTINEL'), `${label} 泄漏了哨兵内容`);
  }
  const bundle = await fetch(fx.base + '/dist/' + encodeURIComponent('导演台') + '/index.js');
  if (bundle.status !== 200) {
    const listing = await fs.readdir(path.join(fx.dir, 'dist', '导演台')).catch(e => String(e));
    assert.fail(`精确发布的酒馆脚本必须可取，实际 ${bundle.status}；dist 内容=${JSON.stringify(listing)}；日志尾部=${fx.logs().slice(-600)}`);
  }

  // 跨源预检：只有受信任 Origin 才回显 ACAO，陌生站点 403 且得不到 ACAO
  const preflight = origin =>
    fetch(fx.base + '/api/palettes', {
      method: 'OPTIONS',
      headers: {'Origin': origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type'},
    });
  const trusted = await preflight(EXTRA_ORIGIN);
  assert.equal(trusted.headers.get('access-control-allow-origin'), EXTRA_ORIGIN);
  assert.equal(trusted.headers.get('vary'), 'Origin');
  const builtin = await preflight(LOOPBACK_DEFAULT_ORIGIN);
  assert.equal(builtin.headers.get('access-control-allow-origin'), LOOPBACK_DEFAULT_ORIGIN, '内置默认允许列表应生效');
  const hostile = await preflight(HOSTILE_ORIGIN);
  assert.equal(hostile.headers.get('access-control-allow-origin'), null, '未登记来源不得获得 ACAO');
  assert.notEqual(hostile.headers.get('access-control-allow-origin'), '*');

  // 陌生来源的写请求被拒，且不留下音频文件
  const badTts = await post(fx.base, '/api/tts', {line: '陌生来源台词', floor: 7, swipe: 0}, {Origin: HOSTILE_ORIGIN});
  assert.ok(badTts.status >= 400, `陌生来源写请求应被拒绝，实际 ${badTts.status}`);
  assert.equal(badTts.headers.get('access-control-allow-origin'), null);
  assert.deepEqual(await fs.readdir(path.join(fx.dir, 'out', 'director', 'tts')).catch(() => []), []);

  // 伪造 Host 头不得改变返回的绝对地址（raw socket：fetch 会按规范丢弃 Host）
  const spoofHost = `attacker.example:${fx.port}`;
  const spoofedTts = await requestWithHeaders(fx.base, '/api/tts', {
    method: 'POST',
    origin: EXTRA_ORIGIN,
    host: spoofHost,
    body: {line: '合成一句甲', floor: 9, swipe: 0},
  });
  assert.equal(spoofedTts.status, 200, spoofedTts.body);
  const spoofJson = JSON.parse(spoofedTts.body);
  assert.ok(!String(spoofJson.audio_url).includes('attacker.example'), '不得信任 Host 头');
  assert.equal(new URL(spoofJson.audio_url).origin, `http://localhost:${fx.port}`, '受信任 Origin 推导绝对地址（回到服务端口，不指回 8000）');
  // 无 Origin 时也只能回落到回环自身，绝不回到伪造的 Host
  const noOrigin = await requestWithHeaders(fx.base, '/api/tts', {
    method: 'POST',
    host: spoofHost,
    body: {line: '合成一句乙', floor: 10, swipe: 0},
  });
  assert.equal(noOrigin.status, 200, noOrigin.body);
  const noOriginJson = JSON.parse(noOrigin.body);
  assert.ok(!String(noOriginJson.audio_url).includes('attacker.example'), '无 Origin 时同样不得信任 Host');
  assert.ok(['127.0.0.1', 'localhost'].includes(new URL(noOriginJson.audio_url).hostname));
  assert.equal(Number(new URL(noOriginJson.audio_url).port), fx.port);
});

test('TTS 同秒同楼同机位并发不覆盖（各自回读到最初字节）', async () => {
  const send = (line, floor, swipe = 0) => post(fx.base, '/api/tts', {line, floor, swipe, character: '测试角色'});
  const [a, b] = await Promise.all([send('并发样本甲', 55), send('并发样本乙', 55)]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  assert.notEqual(a.json.filename, b.json.filename);
  assert.notEqual(a.json.audio_url, b.json.audio_url);
  const hashA = sha(await readBytes(a.json.audio_url, fx));
  const hashB = sha(await readBytes(b.json.audio_url, fx));
  assert.equal(hashA, sha(TONE_A));
  assert.equal(hashB, sha(TONE_B));

  // 顺序再来一轮：第二次生成后，第一次的 URL 仍指向最初音频
  const c = await send('并发样本乙', 55);
  assert.equal(c.status, 200, c.text);
  assert.equal(sha(await readBytes(a.json.audio_url, fx)), hashA, '后一次 TTS 不得覆盖前一条语音');
  assert.equal(sha(await readBytes(c.json.audio_url, fx)), hashB);
  const ev = await fx.readEvents();
  assert.ok(ev.includes('TTS 并发样本甲'));
  assert.ok(!ev.some(l => l.startsWith('ESCAPED')), 'TTS 不得打到真实豆包接口');
});

test('第三方图片直链与 302 重定向都不许摸到私网（P1-06）', async () => {
  const secretUrl = `${fx.secretBase}/secret.png`;
  const hex = ['#111111', '#222222', '#333333'];
  assert.ok(hex.length === 3);

  const direct = await post(fx.base, '/api/generate-image', {
    subject: `FIXTURE-URL:${secretUrl}`,
    prompt: '合成直链',
    floor: 51,
    swipe: 1,
  });
  assert.equal(direct.status, 502, `第三方直链指向私网必须被拒: ${direct.status} ${direct.text}`);
  assert.equal(direct.json?.ok, false);

  const redirect = await post(fx.base, '/api/generate-image', {
    subject: `FIXTURE-URL:${fx.imageUpstreamBase}/redir?to=${encodeURIComponent(secretUrl)}`,
    prompt: '合成重定向',
    floor: 52,
    swipe: 1,
  });
  assert.equal(redirect.status, 502, `302 跳私网必须被拒: ${redirect.status} ${redirect.text}`);
  assert.equal(fx.secretHits.count, 0, `私网诱饵不该被命中，实际 ${JSON.stringify(fx.secretHits.paths)}`);
});

test('色卡库 200 上限与损坏文件防覆盖（P2-07 + P2-08）', async () => {
  const hex = ['#111111', '#222222', '#333333'];
  const bulk = {
    version: 1,
    palettes: Array.from({length: 200}, (_, i) => ({id: `bulk_${i}`, name: `批量 ${i}`, moods: [], hex_colors: hex, provenance: {source: 'fixture'}})),
  };
  await fs.writeFile(fx.palettesPath, `${JSON.stringify(bulk)}\n`, 'utf8');

  const overflow = await post(fx.base, '/api/palettes/save', {id: 'bulk_new_201', name: '第 201 套', hex_colors: hex});
  assert.equal(overflow.status, 400, `库满时新增第 201 套必须 400，实际 ${overflow.status}: ${overflow.text}`);
  assert.equal(overflow.json?.error, 'palette_library_full');

  const update = await post(fx.base, '/api/palettes/save', {id: 'bulk_7', name: '改名后的第 7 套', hex_colors: hex});
  assert.equal(update.status, 200, `库满时更新既有条目仍应成功: ${update.status} ${update.text}`);

  const sentinel = '{ "palettes": [ BROKEN SENTINEL ';
  await fs.writeFile(fx.palettesPath, sentinel, 'utf8');
  const corrupt = await post(fx.base, '/api/palettes/save', {id: 'audit_after_corrupt', name: '不该写入', hex_colors: hex});
  assert.equal(corrupt.status, 500, `色卡库损坏时必须 500，实际 ${corrupt.status}: ${corrupt.text}`);
  const after = await fs.readFile(fx.palettesPath, 'utf8');
  assert.equal(after, sentinel, '损坏的色卡库不得被空库覆盖');
});

test('视觉裁判的空占位下标不被误判成第 0 张（P2-11）', async () => {
  await fs.mkdir(fx.outDirector, {recursive: true});
  const shot1 = 'judge-fixture-1.png';
  const shot2 = 'judge-fixture-2.png';
  await fs.writeFile(path.join(fx.outDirector, shot1), PNG_1PX);
  await fs.writeFile(path.join(fx.outDirector, shot2), PNG_1PX);
  const judged = await post(fx.base, '/api/judge-shots', {
    subject: '合成裁判',
    filenames: ['', shot1, shot2],
    cam_names: ['空', '机位1', '机位2'],
  });
  assert.equal(judged.status, 200, judged.text);
  assert.equal(judged.json?.ok, true);
  assert.ok(
    judged.json.winner === 1 || judged.json.winner === 2,
    `winner 必须是真实机位 1 或 2，实际 ${judged.json.winner}（${judged.text}）`,
  );
});

test('localhost 域名直链与 302 重定向均被 DNS/私网边界拦截（P1-04）', async () => {
  const secretPort = new URL(fx.secretBase).port;
  const localDomainUrl = `http://localhost:${secretPort}/secret.png`;
  const hitsBefore = fx.secretHits.count;

  const direct = await post(fx.base, '/api/generate-image', {
    subject: `FIXTURE-URL:${localDomainUrl}`,
    prompt: '合成域名直链',
    floor: 53,
    swipe: 1,
  });
  assert.equal(direct.status, 502, `localhost 直链必须被拒: ${direct.status} ${direct.text}`);

  const redirect = await post(fx.base, '/api/generate-image', {
    subject: `FIXTURE-URL:${fx.imageUpstreamBase}/redir?to=${encodeURIComponent(localDomainUrl)}`,
    prompt: '合成域名重定向',
    floor: 54,
    swipe: 1,
  });
  assert.equal(redirect.status, 502, `302 跳 localhost 必须被拒: ${redirect.status} ${redirect.text}`);
  assert.equal(fx.secretHits.count, hitsBefore, 'localhost 私网诱饵不得被命中');
});

test('视觉裁判仅有 1 张非零下标有效候选时返回真实下标（P2-02）', async () => {
  await fs.mkdir(fx.outDirector, {recursive: true});
  const shot2 = 'judge-single-nonzero.png';
  await fs.writeFile(path.join(fx.outDirector, shot2), PNG_1PX);
  const judged = await post(fx.base, '/api/judge-shots', {
    subject: '单有效候选',
    filenames: ['', shot2],
    cam_names: ['空', '机位2'],
  });
  assert.equal(judged.status, 200, judged.text);
  assert.equal(judged.json?.ok, true);
  assert.equal(judged.json?.winner, 1, `单张有效图在下标 1 时必须返回 1，实际 ${judged.text}`);
});

test('色卡库合法 JSON 但 palettes 结构异常时返 500 且不覆盖原文件（P2-03）', async () => {
  const hex = ['#111111', '#222222', '#333333'];
  const badShape = '{"version":1,"palettes":"not-an-array"}';
  await fs.writeFile(fx.palettesPath, badShape, 'utf8');
  const res = await post(fx.base, '/api/palettes/save', {id: 'audit_bad_shape', name: '结构异常测试', hex_colors: hex});
  assert.equal(res.status, 500, `结构异常时必须 500，实际 ${res.status}: ${res.text}`);
  const after = await fs.readFile(fx.palettesPath, 'utf8');
  assert.equal(after, badShape, '结构异常的色卡库文件不得被覆盖');
});

test('双栈公网域名（含公网 IPv6 AAAA）可正常下载，混入私网/映射回环 IPv6 仍被拦截', async () => {
  const okRes = await post(fx.base, '/api/generate-image', {
    subject: 'FIXTURE-URL:https://dualstack-public.example/pic.png',
    prompt: '双栈公网图片',
    floor: 55,
    swipe: 1,
  });
  assert.equal(okRes.status, 200, `双栈公网域名不应被 IPv6 DNS 校验误杀: ${okRes.status} ${okRes.text}`);
  assert.equal(okRes.json?.ok, true);

  for (const [label, host, floor] of [
    ['私网 ULA IPv6', 'dualstack-private-v6.example', 56],
    ['IPv4 映射回环 IPv6', 'dualstack-mapped-loopback.example', 57],
  ]) {
    const blocked = await post(fx.base, '/api/generate-image', {
      subject: `FIXTURE-URL:https://${host}/pic.png`,
      prompt: label,
      floor,
      swipe: 1,
    });
    assert.equal(blocked.status, 502, `${label} 必须被拦截: ${blocked.status} ${blocked.text}`);
    assert.equal(blocked.json?.ok, false);
  }
  const escaped = (await fx.readEvents()).filter(l => l.startsWith('ESCAPED'));
  assert.deepEqual(escaped, [], `被拦截的私网 IPv6 域名不得发出实际 fetch: ${escaped.join(' / ')}`);
});
