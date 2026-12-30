/* 前端时序回归（Node 内置 test runner，无浏览器、无第三方依赖）
   直接加载「两份候选之一」的导演台脚本，在 vm 沙箱里跑：
     · 优先 dist/导演台/index.js（发布包，IIFE），
     · 没有发布包时用 Node 内置类型擦除转译 src/导演台/index.ts（内存里转，不落盘）。
   酒馆助手接口全部用最小桩顶替；/api/* 只经 loopback 动态端口的本地桥，绝不触达真实酒馆、
   模型站点或媒体供应商（5500 只做地址映射，不监听）。

   运行：node --test tests/director-regression/audit-story.test.mjs
   可指定仓库：node --test tests/director-regression/audit-story.test.mjs <repo>
   强制走源码：AUDIT_FORCE_SOURCE=1 node --test tests/director-regression/audit-story.test.mjs
   排障：AUDIT_DEBUG=1 打印装载与卸载信息

   覆盖三条关键时序（对应 CODEX-AUDIT-2026-12-23.md §5.B）：
   1. 等正文落楼期间点「重审本楼」→ 必须发出 -m 独立 request_id 的导演请求并带重审提示，且只发一次。
   2. 关闭 TTS 开关后，旧导演响应里的 speak 不得合成、不得留语音索引/语音胶囊。
   3. A→B：A 的在途出图与换装在切到 B 之后才返回，不得写进 B（也不得回写 A 的过期结果）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(process.argv[2] || path.join(HERE, '..', '..'));
const BUNDLE = path.join(REPO, 'dist', '导演台', 'index.js');
const SOURCE = path.join(REPO, 'src', '导演台', 'index.ts');
const DEBUG = /^(1|true|yes)$/i.test(String(process.env.AUDIT_DEBUG || ''));

const TONE = Buffer.from('SYNTHETIC-TTS-AUDIO-PAYLOAD'.repeat(32));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const waitFor = async (fn, label, timeoutMs = 10000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return;
    await sleep(20);
  }
  throw new Error(`barrier 未到达: ${label}`);
};

/** 取可执行脚本：发布包优先；AUDIT_FORCE_SOURCE=1 强制内存转译源码 */
async function loadDirectorCode() {
  const forceSource = /^(1|true|yes)$/i.test(String(process.env.AUDIT_FORCE_SOURCE || ''));
  if (!forceSource) {
    try {
      const code = await fs.readFile(BUNDLE, 'utf8');
      return {code, kind: 'dist/导演台/index.js'};
    } catch {
      /* 没有发布包：转译源码 */
    }
  }
  const {stripTypeScriptTypes} = await import('node:module');
  const raw = await fs.readFile(SOURCE, 'utf8');
  // 去掉 ESM 说明符（唯一的 import 是 workbench UI，沙箱里已提供）
  const code = stripTypeScriptTypes(raw, {mode: 'strip'}).replace(/^\s*import\s[^;]*;\s*$/gm, '');
  return {code, kind: 'src/导演台/index.ts (内存转译)'};
}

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

/** 最小 DOM：attributes/dataset/classList/closest/事件派发都可用，够工作台挂载与点击派发 */
function makeDom(state) {
  const makeEl = (tag = 'div') => {
    const attrs = new Map();
    const listeners = new Map();
    const classes = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      nodeType: 1,
      parentNode: null,
      ownerDocument: null,
      style: {setProperty() {}, removeProperty() {}, getPropertyValue: () => ''},
      dataset: {},
      id: '',
      set className(v) {
        classes.clear();
        String(v || '')
          .split(/\s+/)
          .filter(Boolean)
          .forEach(c => classes.add(c));
        attrs.set('class', String(v || ''));
      },
      get className() {
        return attrs.get('class') || '';
      },
      set innerHTML(v) {
        attrs.set('html', String(v ?? ''));
      },
      get innerHTML() {
        return attrs.get('html') || '';
      },
      textContent: '',
      innerText: '',
      value: '',
      children: [],
      isConnected: false,
      setAttribute(name, value) {
        attrs.set(String(name), String(value));
        if (name === 'class') {
          classes.clear();
          String(value || '')
            .split(/\s+/)
            .filter(Boolean)
            .forEach(c => classes.add(c));
        }
        if (String(name).startsWith('data-dyt-')) {
          const key = String(name)
            .slice(9)
            .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          el.dataset[key] = String(value);
        }
      },
      getAttribute(name) {
        return attrs.has(String(name)) ? attrs.get(String(name)) : null;
      },
      hasAttribute(name) {
        return attrs.has(String(name));
      },
      removeAttribute(name) {
        attrs.delete(String(name));
      },
      remove() {
        el.isConnected = false;
      },
      appendChild(child) {
        child.parentNode = el;
        child.isConnected = true;
        el.children.push(child);
        if (el === document.body && state) {
          const isWorkbench =
            child?.getAttribute?.('data-dyt-wb-root') === '1' || /(^|\s)dyt-wb(\s|$)/.test(String(child?.className || ''));
          if (isWorkbench) state.wbRoot = child;
        }
        return child;
      },
      insertAdjacentHTML() {},
      insertAdjacentElement(_pos, node) {
        node.parentNode = el;
        return node;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] ?? null;
      },
      querySelectorAll() {
        return [];
      },
      closest(sel) {
        const want = String(sel || '');
        let node = el;
        while (node) {
          if (want.includes('data-dyt-wb') && node.getAttribute?.('data-dyt-wb')) return node;
          if (want.includes('data-dyt-action') && node.getAttribute?.('data-dyt-action')) return node;
          if (want.includes('summary') && node.tagName === 'SUMMARY') return node;
          if (want.includes('details') && node.tagName === 'DETAILS') return node;
          node = node.parentNode;
        }
        return null;
      },
      contains(other) {
        let node = other;
        while (node) {
          if (node === el) return true;
          node = node.parentNode;
        }
        return false;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(event) {
        const type = event?.type || 'click';
        event.target = event.target ?? el;
        for (const fn of [...(listeners.get(type) || [])]) fn(event);
        return true;
      },
      click() {
        el.dispatchEvent({type: 'click', target: el, preventDefault() {}, stopPropagation() {}});
      },
      focus() {},
      getBoundingClientRect() {
        return {top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0};
      },
      classList: {
        add(c) {
          classes.add(c);
        },
        remove(c) {
          classes.delete(c);
        },
        toggle(c, force) {
          if (force === undefined) force = !classes.has(c);
          if (force) classes.add(c);
          else classes.delete(c);
          return force;
        },
        contains(c) {
          return classes.has(c);
        },
      },
    };
    return el;
  };

  const document = {
    body: makeEl('body'),
    documentElement: makeEl('html'),
    head: makeEl('head'),
    createElement: tag => {
      const el = makeEl(tag);
      el.ownerDocument = document;
      return el;
    },
    createTextNode: text => {
      const el = makeEl('#text');
      el.textContent = String(text ?? '');
      return el;
    },
    querySelector(sel) {
      const s = String(sel);
      if (s.includes('.dyt-image-card')) state.imageCardQueries += 1;
      if (s.includes('.dyt-voice-pill') || s.includes('.dyt-voice-overlay')) state.voicePillQueries += 1;
      state.domQueries.push(s);
      return null;
    },
    querySelectorAll(sel) {
      const s = String(sel);
      if (s.includes('.dyt-image-card')) state.imageCardQueries += 1;
      if (s.includes('.dyt-voice-pill') || s.includes('.dyt-voice-overlay')) state.voicePillQueries += 1;
      state.domQueries.push(s);
      return [];
    },
    getElementById() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    readyState: 'complete',
    title: 'director-fixture',
  };
  document.body.ownerDocument = document;
  return {document, makeEl};
}

/**
 * 起一个「酒馆页面」：内置本地桥（/api/*）+ 脚本运行沙箱。
 * 所有请求只打到本机动态端口；5500 只是脚本推导出来的地址，由夹具映射过去。
 */
async function bootPage({code, kind, chatId = 'room-a', floors = {}, scriptVars = {}, chatVars = {}}) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const state = {
    kind,
    port,
    origin,
    rows: JSON.parse(JSON.stringify(floors)),
    chatId,
    scriptVars: JSON.parse(JSON.stringify(scriptVars)),
    // 传入 chatVars 即等价于「刷新页面 / 重载脚本后从酒馆变量恢复」
    chatVars: structuredClone(chatVars),
    handlers: {},
    localCalls: [],
    bridgeSeq: [],
    ttsCalls: [],
    imageCalls: [],
    pageErrors: [],
    domQueries: [],
    floorReads: [],
    imageCardQueries: 0,
    voicePillQueries: 0,
    wbRoot: null,
    jqCalls: 0,
    pagehideHandlers: [],
    timers: new Set(),
    intervals: new Set(),
    held: new Map(), // request_id -> release()
    bridgeReplies: {},
    imageReply: null,
    ttsReply: null,
    wardrobeHeld: null,
    wardrobeCalls: 0,
    paletteCalls: [],
    toolResults: [], // 桥每轮回填的 role:'tool' 内容（用于断言工具真实执行结果）
    server: null,
  };

  const readJson = req =>
    new Promise((resolve, reject) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch (error) {
          reject(error);
        }
      });
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const send = (status, value) => {
      const body = Buffer.from(JSON.stringify(value));
      res.writeHead(status, {'Content-Type': 'application/json', 'Content-Length': body.length});
      res.end(body);
    };
    state.localCalls.push({method: req.method, path: decodeURIComponent(url.pathname)});
    try {
      if (url.pathname === '/api/bridge') {
        const body = await readJson(req);
        const id = String(body?.host_session?.request_id ?? '');
        state.bridgeSeq.push({id, content: String(body?.messages?.at(-1)?.content ?? '')});
        // 回填回合（request_id 带 -rN）里最后一条是 role:'tool'：记下工具真实执行结果
        for (const msg of Array.isArray(body?.messages) ? body.messages : []) {
          if (msg?.role === 'tool') state.toolResults.push(String(msg.content ?? ''));
        }
        const reply = state.bridgeReplies[id] ?? state.bridgeReplies['*'] ?? {choices: [{message: {role: 'assistant', content: 'done'}}]};
        if (state.held.has(id)) {
          await new Promise(resolve => {
            state.held.set(id, () => {
              state.held.delete(id);
              resolve();
            });
          });
        }
        return send(200, typeof reply === 'function' ? await reply(body) : reply);
      }
      if (url.pathname === '/api/tts') {
        const body = await readJson(req);
        state.ttsCalls.push(body);
        if (state.ttsReply) {
          const out = await state.ttsReply(body);
          return send(out.status ?? 200, out.json ?? out);
        }
        const name = `f${body.floor}_s${body.swipe}_${state.ttsCalls.length}.mp3`;
        return send(200, {ok: true, audio_url: `${origin}/out/director/tts/${encodeURIComponent(name)}`, filename: name});
      }
      if (url.pathname === '/api/sakuga-palette') {
        const body = await readJson(req);
        state.paletteCalls.push(body);
        return send(200, {
          ok: true,
          palette_id: 'seed_sunny',
          name: '晴天',
          custom_style: 'style',
          hex_colors: ['#112233', '#445566', '#778899'],
          provenance: {},
        });
      }
      if (url.pathname === '/api/generate-image') {
        const body = await readJson(req);
        state.imageCalls.push(body);
        const out = await state.imageReply(body, state.imageCalls.length);
        return send(out.status ?? 200, out.json ?? out);
      }
      if (url.pathname.startsWith('/out/director/tts/')) {
        res.writeHead(200, {'Content-Type': 'audio/mpeg', 'Content-Length': TONE.length});
        res.end(TONE);
        return;
      }
      if (url.pathname === '/assets/wardrobe.json') {
        state.wardrobeCalls += 1;
        if (state.wardrobeHeld) {
          await new Promise(resolve => {
            const prev = state.wardrobeHeld;
            state.wardrobeHeld = () => {
              prev?.();
              resolve();
            };
          });
        }
        return send(200, {ok: true, rows: [{id: 'o1', name: '合成套装', description: '合成的服装描述', keywords: '合成关键词'}], image_base: `${origin}/assets/img/outfits/`});
      }
      if (url.pathname === '/assets/characters.json') return send(200, {ok: true, rows: [], image_base: `${origin}/assets/img/characters/`});
      if (url.pathname.startsWith('/assets/')) return send(404, {ok: false, error: 'not_available'});
      if (url.pathname.startsWith('/api/')) return send(503, {ok: false, error: 'fixture_route_not_provided'});
      return send(404, {ok: false});
    } catch (error) {
      send(500, {ok: false, error: String(error?.message ?? error)});
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  state.server = server;

  const {document, makeEl} = makeDom(state);
  // 脚本按「父页面 hostname : 5500」拼本地服务地址；夹具把父页面伪装成该地址，端口改指本机动态端口
  const parentLocation = {
    hostname: '127.0.0.1',
    host: '127.0.0.1:5500',
    port: '5500',
    protocol: 'http:',
    href: 'http://127.0.0.1:5500/',
    origin: 'http://127.0.0.1:5500',
  };
  const location = {hostname: '127.0.0.1', host: `127.0.0.1:${port}`, port: String(port), href: `${origin}/`, origin, protocol: 'http:'};

  const inlineStorage = () => {
    const map = new Map();
    return {
      getItem: k => (map.has(String(k)) ? map.get(String(k)) : null),
      setItem: (k, v) => map.set(String(k), String(v)),
      removeItem: k => map.delete(String(k)),
      clear: () => map.clear(),
      key: i => [...map.keys()][i] ?? null,
      get length() {
        return map.size;
      },
    };
  };
  const sessionStorage = inlineStorage();
  const localStorage = inlineStorage();
  const parentWindow = {
    document,
    location: parentLocation,
    sessionStorage,
    localStorage,
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
  };

  const win = {};
  win.window = win;
  win.parent = parentWindow;
  win.top = win;
  win.self = win;
  win.document = document;
  win.location = location;
  win.navigator = {userAgent: 'node-fixture'};
  win.__daoyantai = {loadedAt: 0, events: []};
  win.innerWidth = 1280;
  win.innerHeight = 800;
  win.sessionStorage = sessionStorage;
  win.localStorage = localStorage;
  // 记录所有定时器，close() 时统一清理，避免测试进程被残留 interval 挂住
  const recordTimer = (id, set) => {
    set.add(id);
    return id;
  };
  win.setTimeout = (fn, ms, ...rest) => {
    const id = setTimeout(() => {
      state.timers.delete(id);
      fn();
    }, Math.min(Number(ms) || 0, 200));
    return recordTimer(id, state.timers);
  };
  win.clearTimeout = id => {
    state.timers.delete(id);
    clearTimeout(id);
  };
  win.setInterval = (fn, ms) => recordTimer(setInterval(fn, Math.min(Number(ms) || 0, 200)), state.intervals);
  win.clearInterval = id => {
    state.intervals.delete(id);
    clearInterval(id);
  };
  win.requestAnimationFrame = cb => recordTimer(setTimeout(() => cb(Date.now()), 0), state.timers);
  win.cancelAnimationFrame = win.clearTimeout;
  win.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  win.Audio = class {
    constructor(src) {
      this.src = src;
      this.currentSrc = src;
    }
    addEventListener() {}
    removeEventListener() {}
    play() {
      return Promise.resolve();
    }
    pause() {}
  };
  win.fetch = (url, opts) => {
    const target = String(url);
    const mapped = target.replace(/^https?:\/\/(?:127\.0\.0\.1|localhost):5500/, origin);
    const parsed = new URL(mapped, origin);
    if (parsed.origin !== origin) {
      state.pageErrors.push(`脚本试图访问夹具之外的地址: ${target}`);
      return Promise.reject(new Error('fixture: outbound blocked'));
    }
    return fetch(parsed, opts);
  };

  // —— jQuery 桩：$(fn) 立刻执行并记录；$(win).on('pagehide', fn) 单独记录，close() 时手动触发 ——
  const makeJq = arg => ({
    on(type, fn) {
      if (arg === win && type === 'pagehide') state.pagehideHandlers.push(fn);
      return this;
    },
    off() {
      return this;
    },
    ready(fn) {
      if (typeof fn === 'function') fn();
      return this;
    },
    length: 0,
  });
  const jq = arg => {
    if (typeof arg === 'function') {
      state.jqCalls += 1;
      try {
        arg();
      } catch (error) {
        state.pageErrors.push(`初始化失败: ${error?.stack ?? error}`);
      }
    }
    return makeJq(arg);
  };
  win.$ = jq;
  win.jQuery = jq;

  // —— 酒馆助手接口 ——
  win.toastr = {success() {}, info() {}, warning() {}, warn() {}, error() {}};
  win.errorCatched = fn => fn;
  win.getScriptId = () => 'fixture-script';
  win.SillyTavern = {getCurrentChatId: () => state.chatId};
  win.tavern_events = {
    MESSAGE_RECEIVED: 'message_received',
    MESSAGE_SWIPED: 'message_swiped',
    MESSAGE_DELETED: 'message_deleted',
    MESSAGE_EDITED: 'message_edited',
    CHAT_CHANGED: 'chat_changed',
    GENERATION_AFTER_COMMANDS: 'generation_after_commands',
    MESSAGE_UPDATED: 'message_updated',
  };
  win.eventOn = (name, fn) => {
    state.handlers[name] = fn;
    return {stop: () => {}};
  };
  win.eventOnce = win.eventOn;
  win.getChatMessages = (range, opts) => {
    const readOne = id => {
      const row = state.rows[id];
      if (!row) return null;
      const msg = {
        message_id: id,
        role: row.role ?? 'assistant',
        is_user: row.role === 'user',
        swipe_id: row.swipe_id ?? 0,
        get name() {
          return row.role === 'user' ? '玩家' : '角色';
        },
      };
      // 宿主「读时取最新」：message/swipes 用 getter，正文可在事件之后才落楼
      Object.defineProperty(msg, 'message', {
        enumerable: true,
        get() {
          state.floorReads.push(`f${id}.message`);
          return row.message;
        },
      });
      Object.defineProperty(msg, 'swipes', {
        enumerable: true,
        get() {
          state.floorReads.push(`f${id}.swipes`);
          return row.swipes ?? [row.message];
        },
      });
      return opts?.include_swipes === false ? {message_id: id, role: msg.role, is_user: msg.is_user, message: row.message} : msg;
    };
    if (typeof range === 'number') {
      const one = readOne(range);
      return one ? [one] : [];
    }
    if (typeof range === 'string' && range.includes('-')) {
      const [from, to] = range.split('-').map(Number);
      return Object.keys(state.rows)
        .map(Number)
        .filter(k => k >= from && k <= to)
        .sort((a, b) => a - b)
        .map(readOne)
        .filter(Boolean);
    }
    return [];
  };
  win.getLastMessageId = () => Math.max(0, ...Object.keys(state.rows).map(Number));
  win.getVariables = ({type}) => (type === 'script' ? state.scriptVars : state.chatVars);
  win.insertOrAssignVariables = (patch, {type}) => {
    const target = type === 'script' ? state.scriptVars : state.chatVars;
    const next = structuredClone(patch);
    for (const [k, v] of Object.entries(next)) {
      if (v === null) delete target[k];
      else target[k] = v;
    }
  };
  win.replaceVariables = win.insertOrAssignVariables;
  win.updateVariablesWith = patch => Object.assign(state.scriptVars, structuredClone(patch));

  // zod 复用仓库已装依赖（不新增依赖、不联网）
  // 发布包外部化为全局 z.z.object(...)，源码转译版直接调用 z.object(...)：同时挂好两种形态
  const requireRepo = createRequire(path.join(REPO, 'package.json'));
  const zod = requireRepo('zod');
  const zApi = zod.z ?? zod.default?.z ?? zod;
  const z = Object.assign({}, zApi, {z: zApi});
  assert.equal(typeof z?.object, 'function', '需要仓库已安装的 zod 才能跑本回归（不新增依赖）');
  assert.equal(typeof z?.z?.object, 'function', '需要 zod.z 命名空间供发布包调用');
  win.z = z;
  win.zod = zod;

  // 源码形态缺少模块 import：提供最小 mountDirectorUi 桩让工作台事件通路同样生效（发布包已内联真实 workbench.ts，不会用到它）
  const fallbackMountDirectorUi = bridge => {
    const root = document.createElement('div');
    root.setAttribute('data-dyt-wb-root', '1');
    root.addEventListener('click', event => {
      const target = event?.target?.closest?.('[data-dyt-wb]');
      const act = target?.dataset?.dytWb;
      if (act === 'review-floor') bridge.reviewFloor(Number(target.dataset.floor));
      if (act === 'toggle-config') {
        const key = String(target.dataset.key || '');
        const cfg = bridge.getConfig();
        if (key) bridge.updateConfig({[key]: !cfg[key]});
      }
    });
    document.body.appendChild(root);
    return {destroy() { root.remove(); }, openWorkbench() {}};
  };

  const sandbox = {
    window: win,
    self: win,
    globalThis: win,
    document,
    location,
    parent: parentWindow,
    top: win,
    console: {log() {}, info() {}, warn() {}, error() {}},
    crypto: globalThis.crypto,
    setTimeout: win.setTimeout,
    clearTimeout: win.clearTimeout,
    setInterval: win.setInterval,
    clearInterval: win.clearInterval,
    queueMicrotask,
    fetch: win.fetch,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Response,
    Headers,
    Request,
    TextEncoder,
    TextDecoder,
    structuredClone,
    // 源码形态与发布包形态都需要的全局
    $: jq,
    jQuery: jq,
    z,
    zod,
    // 发布包是 IIFE，内部 `const c = z` 直接引用全局 z（等价于酒馆宿主注入的 zod）
    c: z,
    mountDirectorUi: fallbackMountDirectorUi,
    toastr: win.toastr,
    errorCatched: win.errorCatched,
    eventOn: win.eventOn,
    eventOnce: win.eventOn,
    tavern_events: win.tavern_events,
    getScriptId: win.getScriptId,
    getChatMessages: win.getChatMessages,
    getLastMessageId: win.getLastMessageId,
    getVariables: win.getVariables,
    insertOrAssignVariables: win.insertOrAssignVariables,
    replaceVariables: win.insertOrAssignVariables,
    updateVariablesWith: win.updateVariablesWith,
    SillyTavern: win.SillyTavern,
    Audio: win.Audio,
    ResizeObserver: win.ResizeObserver,
    navigator: win.navigator,
  };

  const close = async () => {
    // 先触发脚本自己的 pagehide 清理，并清掉所有记录过的定时器/interval
    for (const fn of state.pagehideHandlers.splice(0)) {
      try {
        fn();
      } catch {
        /* 清理失败不影响退出 */
      }
    }
    for (const id of [...state.timers]) clearTimeout(id);
    state.timers.clear();
    for (const id of [...state.intervals]) clearInterval(id);
    state.intervals.clear();
    // 放行还卡在桥上的请求，避免 keep-alive 连接挂着
    for (const release of [...state.held.values()]) {
      try {
        release();
      } catch {
        /* ignore */
      }
    }
    state.held.clear();
    if (state.wardrobeHeld) {
      try {
        state.wardrobeHeld();
      } catch {
        /* ignore */
      }
      state.wardrobeHeld = null;
    }
    server.closeAllConnections?.();
    server.unref?.();
    // Windows 上 close() 的回调可能在已关闭的 socket 上迟迟不来：加超时兜底，绝不拖住测试进程
    await Promise.race([
      new Promise(resolve => server.close(() => resolve())),
      sleep(1500),
    ]);
    server.closeAllConnections?.();
    if (DEBUG) console.warn(`[debug] 已关闭端口 ${port}`);
  };

  const context = vm.createContext(sandbox);
  state.stage = 'compile';
  try {
    const script = new vm.Script(code, {filename: kind});
    state.stage = 'run';
    script.runInContext(context);
  } catch (error) {
    await close();
    throw new Error(`导演台脚本加载失败(${kind}, stage=${state.stage}):\n${error?.stack ?? error}`);
  }
  state.stage = 'ready';
  if (DEBUG) {
    console.warn(
      `[debug] 装载完成 ${kind}; $(fn)=${state.jqCalls}; 事件=${Object.keys(state.handlers).join(',')}; 工作台=${state.wbRoot ? '已挂载' : '未挂载'}`,
    );
  }

  return {
    state,
    win,
    context,
    origin,
    port,
    close,
    fire: async (event, ...args) => {
      const fn = state.handlers[event];
      if (!fn) throw new Error(`脚本没监听 ${event}`);
      return fn(...args);
    },
    hasHandler: event => Boolean(state.handlers[event]),
    until: async (fn, label, timeoutMs = 10000) => {
      try {
        await waitFor(fn, label, timeoutMs);
      } catch (error) {
        throw new Error(
          `${error.message}\n脚本: ${kind}\n已注册事件: ${JSON.stringify(Object.keys(state.handlers))}` +
            `\n页面异常: ${JSON.stringify(state.pageErrors.slice(0, 3))}` +
            `\n桥请求: ${JSON.stringify(state.bridgeSeq.map(x => x.id))}` +
            `\n本地调用: ${JSON.stringify(state.localCalls.slice(-12).map(c => `${c.method} ${c.path}`))}` +
            `\n楼层读取: ${JSON.stringify(state.floorReads.slice(-8))}` +
            `\n工作台: ${state.wbRoot ? '已挂载' : '未挂载'}`,
        );
      }
    },
  };
}

/** 通过工作台真实点击路径触发（事件委托挂在 wbRoot 上，按 data-dyt-wb + closest 匹配） */
function clickAction(page, action, dataset = {}) {
  const root = page.state.wbRoot;
  assert.ok(root, '工作台应已挂载到父文档');
  const node = {
    tagName: 'BUTTON',
    dataset: {dytWb: action, ...dataset},
    parentNode: root,
    isConnected: true,
    closest(sel) {
      return String(sel).includes('data-dyt-wb') ? node : null;
    },
  };
  root.dispatchEvent({type: 'click', target: node, preventDefault() {}, stopPropagation() {}});
}

const toolReply = (...calls) => ({
  choices: [
    {
      message: {
        role: 'assistant',
        tool_calls: calls.map(([name, args], i) => ({id: `call_${i}`, type: 'function', function: {name, arguments: JSON.stringify(args)}})),
      },
    },
  ],
});
const finalReply = content => ({choices: [{message: {role: 'assistant', content}}]});

const CODE = await loadDirectorCode();

let pages = [];
const openPage = async opts => {
  const page = await bootPage({code: CODE.code, kind: CODE.kind, ...opts});
  pages.push(page);
  return page;
};

test.after(async () => {
  const closing = pages.splice(0);
  await Promise.all(closing.map(page => page.close()));
});

test.before(() => {
  assert.ok(CODE.code.length > 1000, `导演台脚本应可加载: ${CODE.kind}`);
});

test('等正文落楼期间手动重审：重审用 -m 独立 request_id 并带重审提示', async () => {
  const text = '第二楼正文（等正文期间已落楼）';
  const page = await openPage({
    floors: {1: {role: 'user', message: '先说话'}, 2: {role: 'assistant', message: text, swipes: [text]}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');
  if (process.env.AUDIT_DUMP) console.warn('[dump1] wbRoot=' + (state.wbRoot ? 'yes' : 'no') + ' jq=' + state.jqCalls + ' errs=' + JSON.stringify(state.pageErrors.slice(0,2)) + ' handlers=' + Object.keys(state.handlers).join(','));

  // 自动回合：请求发出去，但首答被卡在桥上（导演还没回）
  state.held.set('2-0', () => {});
  state.bridgeReplies['2-0'] = finalReply('自动回合结束');
  await page.fire('message_received', 2, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '2-0'), '自动回合请求');
  assert.ok(state.held.has('2-0'), '自动回合首答应仍在途');

  // 首答返回前点「重拍/重审本楼」：重审会排在同一串行队列后面
  clickAction(page, 'review-floor', {floor: '2'});
  // 放行自动回合，队列推进到重审
  state.held.get('2-0')?.();
  state.bridgeReplies['*'] = finalReply('重审回合结束');
  await page.until(() => state.bridgeSeq.some(x => /^2-0-m\d+$/.test(x.id)), '手动重审请求');

  const manualCalls = state.bridgeSeq.filter(x => /^2-0-m\d+$/.test(x.id));
  assert.equal(manualCalls.length, 1, `一次点击只应产生一次重审请求，实际 ${manualCalls.length}`);
  const manual = manualCalls[0];
  assert.match(manual.content, /手动要求重新审阅/, '重审请求应带「用户手动要求重新审阅」提示');
  assert.match(manual.content, /第 2 楼剧情已生成/, '重审仍基于同一楼正文');
  assert.match(manual.content, /等正文期间已落楼/, '重审请求应包含该楼正文');
  assert.deepEqual(state.pageErrors, [], '不应有页面级异常');
});

test('关闭 TTS 后旧导演响应的 speak 不合成、不留语音索引', async () => {
  const text = '她轻轻说出了一句台词。';
  const page = await openPage({
    floors: {1: {role: 'assistant', message: text, swipes: [text]}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');

  // 起回合但卡住首答；在途期间用户从设置抽屉关掉语音
  state.held.set('1-0', () => {});
  state.bridgeReplies['1-0'] = toolReply(['speak', {character: '合成角色', line: '这一句不该出声'}]);
  state.bridgeReplies['*'] = finalReply('结束');
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '1-0'), '第 1 楼回合请求');

  clickAction(page, 'toggle-config', {key: 'tts_enabled'});
  assert.equal(state.scriptVars['导演台设置']?.tts_enabled, false, '开关应已关闭');

  state.held.get('1-0')?.();
  await page.until(() => state.bridgeSeq.length >= 2, '回合在关闭后继续');
  await sleep(250);

  assert.deepEqual(state.ttsCalls, [], `关闭 TTS 后不得合成语音，实际: ${JSON.stringify(state.ttsCalls)}`);
  const voiceIndex = state.chatVars['导演台楼层语音索引']?.['room-a'] ?? {};
  assert.deepEqual(Object.keys(voiceIndex), [], '关闭 TTS 后不得写入楼层语音索引');
  assert.equal(state.voicePillQueries, 0, '关闭 TTS 后不应再去查/挂语音胶囊');
  assert.deepEqual(state.pageErrors, []);
});

test('A→B：A 的在途出图与换装在切到 B 后不得写进 B', async () => {
  const textA = 'A 聊天的这一幕。';
  const textA2 = 'A 聊天的第二幕（换装）。';
  const page = await openPage({
    floors: {
      1: {role: 'assistant', message: textA, swipes: [textA]},
      2: {role: 'assistant', message: textA2, swipes: [textA2]},
    },
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const {state, origin} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');

  // —— A 的在途出图：请求发出后把回包卡住 ——
  let releaseImage = null;
  state.imageReply = body => {
    if (body.floor === 1 && !releaseImage) {
      return new Promise(resolve => {
        releaseImage = () => resolve({ok: true, image_url: `${origin}/out/director/a-shot.png`, filename: 'a-shot.png'});
      });
    }
    return {ok: false, message: 'fixture: 不应为 B 出图'};
  };
  state.bridgeReplies['1-0'] = toolReply(['show_image', {subject: 'A 聊天的主角', prompt: 'A 画面'}]);
  state.bridgeReplies['2-0'] = toolReply(['set_outfit', {character: '测试角色', outfit_id: 'o1'}]);
  state.bridgeReplies['*'] = finalReply('完成');
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.imageCalls.length >= 1, 'A 的出图请求');
  assert.ok(releaseImage, '出图回包应被卡住');

  // —— A 的换装：在 room-a 第 2 楼发起，用 outfit_id 触发 /assets/wardrobe.json，并卡住该请求 ——
  state.wardrobeHeld = () => {};
  await page.fire('message_received', 2, 'normal');
  await page.until(() => state.wardrobeCalls >= 1, 'A 的 wardrobe.json 请求');

  // 切到 B
  state.chatId = 'room-b';
  state.rows = {};
  state.imageCardQueries = 0;
  state.voicePillQueries = 0;
  await page.fire('chat_changed', 'room-b');

  // A 的图片回包这时才到
  releaseImage();
  await sleep(250);
  assert.equal(state.imageCardQueries, 0, 'A 的迟到剧照不得在 B 里挂图片卡');
  assert.deepEqual(Object.keys(state.chatVars['导演台楼层剧照索引']?.['room-b'] ?? {}), [], 'B 不得写入 A 的剧照');
  assert.equal(state.chatVars['导演台最近成图']?.['room-b'], undefined, 'B 不得把 A 的成图记成最近成图');

  // A 的换装回包这时才到
  const held = state.wardrobeHeld;
  state.wardrobeHeld = null;
  held?.();
  await sleep(250);
  assert.deepEqual(Object.keys(state.chatVars['room-b'] ?? {}), [], 'A 的换装结果不得写进 B');
  const aOutfits = state.chatVars['room-a'] ?? {};
  assert.equal(aOutfits['fixture-char'] ?? aOutfits['测试角色'], undefined, '切聊天后 A 的过期换装也不得回写');
  assert.deepEqual(state.pageErrors, []);
});

test('swipe 到新分支后新演出照常执行并各自落盘（P0-01）', async () => {
  const t0 = '第一分支的正文。';
  const t1 = '第二分支的新正文。';
  const page = await openPage({
    floors: {1: {role: 'assistant', message: t0, swipes: [t0], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');

  const perform = tag =>
    toolReply(['show_image', {subject: `合成画面 ${tag}`, prompt: `画面 ${tag}`}], ['speak', {character: '合成角色', line: `台词 ${tag}`}]);
  // swipe 切换后楼层被重写，request_id 会带版本后缀（1-1-vN），所以按前缀匹配
  state.bridgeReplies['1-0'] = perform('A');
  // 每次重逻辑都返回同一组演出，避免版本号变化后拿到「完成」而不再出图/配音
  state.bridgeReplies['*'] = body => {
    const rid = String(body?.host_session?.request_id ?? '');
    return /^1-[01](?:-v\d+)?$/.test(rid) ? perform('B') : finalReply('完成');
  };

  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.imageCalls.length >= 1 && state.ttsCalls.length >= 1, 'swipe0 的出图与配音');
  await page.until(() => Boolean(state.chatVars['导演台楼层语音索引']?.['room-a']?.['1:0']), 'swipe0 语音落盘');

  // 切到 swipe 1：旧 swipe 的动作作废，但绝不能把该楼新演出永久拉黑
  state.rows[1].swipe_id = 1;
  state.rows[1].swipes = [t0, t1];
  state.rows[1].message = t1;
  await page.fire('message_swiped', 1);
  await page.fire('message_received', 1, 'normal');

  await page.until(() => state.imageCalls.length >= 2 && state.ttsCalls.length >= 2, 'swipe1 的新出图与配音');
  await page.until(() => Boolean(state.chatVars['导演台楼层语音索引']?.['room-a']?.['1:1']), 'swipe1 语音落盘');
  const newBranch = state.bridgeSeq.filter(x => /^1-1(?:-v\d+)?$/.test(x.id));
  assert.equal(newBranch.length, 1, `新 swipe 应只审一次，实际 ${JSON.stringify(state.bridgeSeq.map(x => x.id))}`);
  assert.match(newBranch[0].content, /第二分支的新正文/, '新 swipe 请求应携带新分支正文');
  assert.deepEqual(state.pageErrors, []);
});

test('同一 swipe 编辑重写用独立 -v<rev> 的 request_id（P1-05）', async () => {
  const page = await openPage({
    floors: {1: {role: 'assistant', message: '原始正文。', swipes: ['原始正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: false, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');
  state.bridgeReplies['*'] = toolReply(['show_image', {subject: '合成画面', prompt: '画面'}]);
  state.imageReply = () => ({ok: true, image_url: `${page.origin}/out/director/e.png`, filename: 'e.png'});

  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '1-0'), '首轮审阅请求');

  // 同 swipe 下编辑正文（swipe_id 仍为 0），再重新触发
  state.rows[1].message = '编辑后新正文。';
  state.rows[1].swipes = ['编辑后新正文。'];
  await page.fire('message_edited', 1);
  await page.fire('message_received', 1, 'normal');

  await page.until(() => state.bridgeSeq.some(x => /^1-0-v\d+$/.test(x.id)), '编辑后的独立 request_id');
  const ids = state.bridgeSeq.map(x => x.id);
  assert.ok(!ids.includes('1-0-m'), '编辑重写不该走手动重审分支');
  assert.equal(ids.filter(id => id === '1-0').length, 1, '原 request_id 只应出现一次');
  const revised = state.bridgeSeq.find(x => /^1-0-v\d+$/.test(x.id));
  assert.match(revised.content, /编辑后新正文/, '编辑后的请求须携带最新正文');
  assert.deepEqual(state.pageErrors, []);
});

test('导演主动 pick_palette 成功后色卡落库并回填 ok（P1-01）', async () => {
  const page = await openPage({
    floors: {1: {role: 'assistant', message: '黄昏过场的正文。', swipes: ['黄昏过场的正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: false, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');
  state.bridgeReplies['1-0'] = toolReply(['pick_palette', {reason: '黄昏过渡', mood: '晴天'}]);
  state.bridgeReplies['*'] = finalReply('完成');

  await page.fire('message_received', 1, 'normal');
  await page.until(() => Boolean(state.chatVars['导演台当前色卡']?.['room-a']), '色卡写入聊天变量');

  const palette = state.chatVars['导演台当前色卡']['room-a'];
  assert.equal(palette.palette_id, 'seed_sunny');
  assert.deepEqual(palette.hex_colors, ['#112233', '#445566', '#778899']);
  assert.ok(state.paletteCalls.length >= 1, '应真实请求过 /api/sakuga-palette');
  // 回填是异步的（工具执行完才发下一轮），等它到达再断言
  await page.until(() => state.toolResults.some(x => String(x).includes('seed_sunny')), '色卡 tool 结果回填');
  const toolResults = state.toolResults.filter(x => String(x).includes('seed_sunny'));
  assert.ok(toolResults.every(x => JSON.parse(x)?.ok === true), '回填结果必须 ok:true');
  assert.deepEqual(state.pageErrors, []);
});

test('不同楼层连续手动重审不会被合并丢掉第二个（P1-02）', async () => {
  const page = await openPage({
    floors: {
      1: {role: 'assistant', message: '第一楼正文。', swipes: ['第一楼正文。'], swipe_id: 0},
      2: {role: 'assistant', message: '第二楼正文。', swipes: ['第二楼正文。'], swipe_id: 0},
    },
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: false, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');

  state.held.set('1-0', () => {});
  state.bridgeReplies['*'] = finalReply('完成');
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '1-0'), '第 1 楼首轮请求');

  // 第 1 楼首答仍在途时，连续给两楼各点一次重审
  clickAction(page, 'review-floor', {floor: '1'});
  clickAction(page, 'review-floor', {floor: '2'});
  state.held.get('1-0')?.();

  await page.until(() => state.bridgeSeq.some(x => /^1-0-m\d+$/.test(x.id)), '第 1 楼重审请求');
  await page.until(() => state.bridgeSeq.some(x => /^2-0-m\d+$/.test(x.id)), '第 2 楼重审请求');
  const ids = state.bridgeSeq.map(x => x.id);
  assert.equal(ids.filter(id => /^1-0-m\d+$/.test(id)).length, 1, `第 1 楼只应重审一次: ${JSON.stringify(ids)}`);
  assert.equal(ids.filter(id => /^2-0-m\d+$/.test(id)).length, 1, `第 2 楼只应重审一次: ${JSON.stringify(ids)}`);
  const second = state.bridgeSeq.find(x => /^2-0-m\d+$/.test(x.id));
  assert.match(second.content, /第二楼正文/, '第 2 楼重审应携带第 2 楼正文');
  assert.deepEqual(state.pageErrors, []);
});

test('TTS 在途关开关 / A→B→A 都不让旧语音复活（P1-03 + P1-04）', async () => {
  // (a) 语音已发出但未回包时关掉开关（再立刻开回来也不该复活）
  const pageA = await openPage({
    floors: {1: {role: 'assistant', message: '说一句台词的正文。', swipes: ['说一句台词的正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const a = pageA.state;
  await pageA.until(() => pageA.hasHandler('message_received'), 'message_received 监听');
  let releaseTtsA = null;
  a.ttsReply = async body => {
    await new Promise(resolve => {
      releaseTtsA = resolve;
    });
    const name = `f${body.floor}_s${body.swipe}_late.mp3`;
    return {ok: true, audio_url: `${pageA.origin}/out/director/tts/${encodeURIComponent(name)}`, filename: name};
  };
  a.bridgeReplies['1-0'] = toolReply(['speak', {character: '合成角色', line: '这句台词'}]);
  a.bridgeReplies['*'] = finalReply('完成');

  await pageA.fire('message_received', 1, 'normal');
  await pageA.until(() => a.ttsCalls.length >= 1 && typeof releaseTtsA === 'function', '语音请求已发出且被卡住');
  clickAction(pageA, 'toggle-config', {key: 'tts_enabled'});
  assert.equal(a.scriptVars['导演台设置']?.tts_enabled, false, '开关应已关闭');
  clickAction(pageA, 'toggle-config', {key: 'tts_enabled'});
  assert.equal(a.scriptVars['导演台设置']?.tts_enabled, true, '再点一次应重新开启');
  a.voicePillQueries = 0;
  releaseTtsA();
  await sleep(300);
  const indexA = a.chatVars['导演台楼层语音索引']?.['room-a'] ?? {};
  assert.equal(indexA['1:0'], undefined, `开关关过一轮后旧语音不得落盘: ${JSON.stringify(indexA)}`);
  assert.equal(a.voicePillQueries, 0, '不得为过期语音去挂/查语音胶囊');
  assert.deepEqual(a.pageErrors, []);

  // (b) A → B → A：旧聊天里在途的语音回包不得复活
  const pageB = await openPage({
    floors: {1: {role: 'assistant', message: 'A 聊天的台词正文。', swipes: ['A 聊天的台词正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const b = pageB.state;
  await pageB.until(() => pageB.hasHandler('message_received'), 'message_received 监听');
  let releaseTtsB = null;
  b.ttsReply = async body => {
    await new Promise(resolve => {
      releaseTtsB = resolve;
    });
    const name = `f${body.floor}_s${body.swipe}_stale.mp3`;
    return {ok: true, audio_url: `${pageB.origin}/out/director/tts/${encodeURIComponent(name)}`, filename: name};
  };
  b.bridgeReplies['1-0'] = toolReply(['speak', {character: '合成角色', line: 'A 的台词'}]);
  b.bridgeReplies['*'] = finalReply('完成');

  await pageB.fire('message_received', 1, 'normal');
  await pageB.until(() => b.ttsCalls.length >= 1 && typeof releaseTtsB === 'function', 'A 的语音请求已卡住');

  b.chatId = 'room-b';
  await pageB.fire('chat_changed', 'room-b');
  b.chatId = 'room-a';
  await pageB.fire('chat_changed', 'room-a');

  b.voicePillQueries = 0;
  releaseTtsB();
  await sleep(300);
  const indexB = b.chatVars['导演台楼层语音索引']?.['room-a'] ?? {};
  assert.deepEqual(Object.keys(indexB), [], `A→B→A 后旧语音不得复活: ${JSON.stringify(indexB)}`);
  assert.equal(b.voicePillQueries, 0, '回到 A 也不得为过期语音挂胶囊');
  assert.deepEqual(b.pageErrors, []);
});
test('刷新/重载后再次编辑同一楼层仍能照常出图与配音（P0-01）', async () => {
  const t0 = '首次编辑前的正文。';
  const floors1 = {1: {role: 'assistant', message: t0, swipes: [t0], swipe_id: 0}};
  const settings = {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}};
  const perform = tag =>
    toolReply(['show_image', {subject: `合成画面 ${tag}`, prompt: `画面 ${tag}`}], ['speak', {character: '合成角色', line: `台词 ${tag}`}]);

  // 第 1 个页面：编辑一次，拿到带 -v1 的回合
  const page1 = await openPage({floors: floors1, scriptVars: settings});
  const s1 = page1.state;
  await page1.until(() => page1.hasHandler('message_received'), 'message_received 监听');
  s1.bridgeReplies['*'] = perform('首次');
  s1.imageReply = () => ({ok: true, image_url: `${page1.origin}/out/director/r1.png`, filename: 'r1.png'});

  await page1.fire('message_received', 1, 'normal');
  await page1.until(() => s1.chatVars['导演台动作登记表'] || s1.bridgeSeq.length >= 1, '首轮审阅');
  await page1.until(() => s1.imageCalls.length >= 1 && s1.ttsCalls.length >= 1, '首轮出图与配音');
  await page1.until(() => Boolean(s1.chatVars['导演台楼层语音索引']?.['room-a']?.['1:0']), '首轮语音落盘');

  s1.rows[1].message = '第一次编辑后的正文。';
  s1.rows[1].swipes = ['第一次编辑后的正文。'];
  await page1.fire('message_edited', 1);
  await page1.fire('message_received', 1, 'normal');
  // 编辑事件的作废通知也可能排进队列，所以既可能是 -vN 也可能是 -mN；两者都算「新独立请求」
  await page1.until(() => s1.bridgeSeq.some(x => /^1-0-(?:v\d+|m\d+)$/.test(x.id)), '编辑后的独立 request_id');
  const firstRev = s1.bridgeSeq.filter(x => /^1-0-(?:v\d+|m\d+)$/.test(x.id)).map(x => x.id);
  await page1.until(
    () => String(s1.chatVars['导演台楼层语音索引']?.['room-a']?.['1:0']?.line ?? '') === '台词 首次',
    '首次编辑后语音落盘',
  );
  const imageCalls1 = s1.imageCalls.length;
  const ttsCalls1 = s1.ttsCalls.length;

  // 第 2 个页面：沿用同一份 scriptVars / chatVars，等价于刷新或脚本重载
  const page2 = await openPage({
    floors: {1: {role: 'assistant', message: '第一次编辑后的正文。', swipes: ['第一次编辑后的正文。'], swipe_id: 0}},
    scriptVars: s1.scriptVars,
    chatVars: s1.chatVars,
  });
  const s2 = page2.state;
  await page2.until(() => page2.hasHandler('message_received'), '重载后的 message_received 监听');
  s2.bridgeReplies['*'] = perform('重载后');
  s2.imageReply = () => ({ok: true, image_url: `${page2.origin}/out/director/r2.png`, filename: 'r2.png'});

  s2.rows[1].message = '重载后第二次编辑的正文。';
  s2.rows[1].swipes = ['重载后第二次编辑的正文。'];
  await page2.fire('message_edited', 1);
  await page2.fire('message_received', 1, 'normal');

  await page2.until(() => s2.bridgeSeq.some(x => /^1-0-v[2-9]\d*$/.test(x.id)), '重载后的新版本号请求');
  const fresh = s2.bridgeSeq.find(x => /^1-0-v[2-9]\d*$/.test(x.id));
  assert.match(fresh.content, /重载后第二次编辑的正文/, '新请求须携带最新正文');
  assert.notEqual(fresh.id, '1-0', '不得复用首轮 request_id');
  assert.ok(!firstRev.includes(fresh.id), `重载后不得复用刷新前的 request_id（此前用过 ${firstRev.join(',')}）`);

  await page2.until(() => s2.imageCalls.length >= 1 && s2.ttsCalls.length >= 1, '重载后的新出图与配音');
  await page2.until(
    () => String(s2.chatVars['导演台楼层语音索引']?.['room-a']?.['1:0']?.line ?? '') === '台词 重载后',
    '重载后语音索引被更新',
  );
  assert.ok(imageCalls1 >= 1 && ttsCalls1 >= 1, '首轮应真的出图与配音');
  assert.deepEqual(s1.pageErrors, []);
  assert.deepEqual(s2.pageErrors, []);
});

test('同楼重审执行期间再点一次只发一次请求（P1-01）', async () => {
  const page = await openPage({
    floors: {1: {role: 'assistant', message: '重审正文。', swipes: ['重审正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: false, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');
  let releaseManual = null;
  state.bridgeReplies['*'] = () =>
    new Promise(resolve => {
      if (!releaseManual) {
        releaseManual = () => resolve(finalReply('完成'));
        return;
      }
      resolve(finalReply('重复完成'));
    });

  clickAction(page, 'review-floor', {floor: '1'});
  await page.until(() => !!releaseManual && state.bridgeSeq.some(x => /^1-0-m\d+$/.test(x.id)), '首个重审请求已发出且仍在途');
  const inFlight = state.bridgeSeq.find(x => /^1-0-m\d+$/.test(x.id));
  clickAction(page, 'review-floor', {floor: '1'});
  await sleep(80);
  releaseManual();

  await sleep(250);
  const manual = state.bridgeSeq.filter(x => /^1-0-m\d+$/.test(x.id));
  assert.equal(manual.length, 1, `同楼重审只应发一次，实际 ${JSON.stringify(state.bridgeSeq.map(x => x.id))}`);
  assert.equal(manual[0].id, inFlight.id);
  assert.deepEqual(state.pageErrors, []);
});

test('重审排队期间切 swipe，旧请求取消不审新正文（P1-02）', async () => {
  const page = await openPage({
    floors: {
      1: {role: 'assistant', message: '第一楼正文。', swipes: ['第一楼正文。'], swipe_id: 0},
      2: {role: 'assistant', message: '旧分片', swipes: ['旧分片', '新分片'], swipe_id: 0},
    },
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: false, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');
  state.bridgeReplies['*'] = finalReply('完成');

  // 卡住第 1 楼的首轮请求，让重审只能排队
  state.held.set('1-0', () => {});
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '1-0'), '第 1 楼首轮请求');
  clickAction(page, 'review-floor', {floor: '2'});

  // 第 2 楼此时被切到 swipe 1（正文换了）：排队中的重审必须作废
  state.rows[2].swipe_id = 1;
  state.rows[2].message = '新分片';
  await page.fire('message_swiped', 2);
  state.held.get('1-0')?.();

  await sleep(250);
  const stale = state.bridgeSeq.filter(x => /^2-[01]-m\d+$/.test(x.id));
  assert.deepEqual(stale.map(x => x.id), [], `切 swipe 后旧重审不得审新正文: ${JSON.stringify(state.bridgeSeq.map(x => x.id))}`);
  assert.deepEqual(state.pageErrors, []);
});

test('等响应期间关掉再开回 TTS，旧 speak 决策不执行（P1-03）', async () => {
  const page = await openPage({
    floors: {1: {role: 'assistant', message: '说台词的正文。', swipes: ['说台词的正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');

  state.held.set('1-0', () => {});
  state.bridgeReplies['1-0'] = toolReply(['speak', {character: '甲', line: '过期语音'}]);
  state.bridgeReplies['*'] = finalReply('完成');
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '1-0'), '首轮请求已发出');

  clickAction(page, 'toggle-config', {key: 'tts_enabled'});
  clickAction(page, 'toggle-config', {key: 'tts_enabled'});
  assert.equal(state.scriptVars['导演台设置']?.tts_enabled, true, '此时开关应已开回');
  state.held.get('1-0')?.();

  await page.until(() => state.bridgeSeq.length >= 2, '回合继续');
  await sleep(300);
  assert.equal(state.ttsCalls.length, 0, `关过一轮后旧 speak 不得执行: ${JSON.stringify(state.ttsCalls)}`);
  assert.deepEqual(Object.keys(state.chatVars['导演台楼层语音索引']?.['room-a'] ?? {}), [], '不得写入语音索引');
  assert.deepEqual(state.pageErrors, []);
});

test('同楼编辑 swipe 0 后切到全新 swipe 1，新 swipe 首审保留 <楼>-1 而不带走旧 swipe 版本号', async () => {
  const page = await openPage({
    floors: {1: {role: 'assistant', message: '初稿正文。', swipes: ['初稿正文。'], swipe_id: 0}},
    scriptVars: {'导演台设置': {image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: false, camera_count: 1}},
  });
  const {state} = page;
  await page.until(() => page.hasHandler('message_received'), 'message_received 监听');

  state.bridgeReplies['*'] = finalReply('完成');
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => x.id === '1-0'), 'swipe 0 首审完成');

  // 编辑 swipe 0 触发作废与版本递增
  state.rows[1].message = '改写后的正文。';
  state.rows[1].swipes[0] = '改写后的正文。';
  await page.fire('message_edited', 1);
  await page.fire('message_received', 1, 'normal');
  await page.until(() => state.bridgeSeq.some(x => /^1-0-v\d+$/.test(x.id)), 'swipe 0 改写后带 -v<rev>');

  // 切到从未审过的 swipe 1：首审必须保留 1-1，不得继承 swipe 0 的 -v<rev>
  state.rows[1].swipes.push('全新分支正文。');
  state.rows[1].swipe_id = 1;
  state.rows[1].message = '全新分支正文。';
  await page.fire('message_swiped', 1);
  await page.fire('message_received', 1, 'swipe');
  await page.until(() => state.bridgeSeq.some(x => x.id.startsWith('1-1')), 'swipe 1 请求已发出');
  const swipe1Ids = state.bridgeSeq.filter(x => x.id.startsWith('1-1')).map(x => x.id);
  assert.equal(swipe1Ids[0], '1-1', `全新 swipe 1 首审应为 1-1，实际 ${JSON.stringify(swipe1Ids)}`);
  assert.deepEqual(state.pageErrors, []);
});
