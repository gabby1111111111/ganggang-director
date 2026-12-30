#!/usr/bin/env node
/**
 * 导演台本地服务：从仓库提供脚本，并只读提供显式配置的素材。
 * 用法：node 工具/本地服务.mjs
 * 默认只绑定回环。环境变量及迁移方式见「本地服务配置.md」。
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根 = 本文件所在目录（工具/）的上一级 */
const WORKSPACE = path.resolve(HERE, '..');
const ASSETS_ROOT = path.resolve(process.env.DIRECTOR_ASSETS_DIR || process.env.GABBY_ASSETS_DIR || path.join(WORKSPACE, 'assets'));

const PORT = Number(process.env.PORT || 5500);
const HOST = (process.env.HOST || '127.0.0.1').trim();
const BRIDGE_UPSTREAM = process.env.BRIDGE_UPSTREAM?.trim() || '';

const WARDROBE_CSV = path.join(ASSETS_ROOT, 'skills', '衣柜', 'references', 'catalog.csv');
const CHARACTERS_CSV = path.join(ASSETS_ROOT, 'skills', '角色库', 'references', 'catalog.csv');
const STYLES_CSV = path.join(ASSETS_ROOT, 'skills', '画风库', 'references', 'catalog.csv');
const IMAGE_API_KEY_FILE = process.env.IMAGE_API_KEY_FILE?.trim() || '';
const PALETTES_JSON = path.join(HERE, 'palettes.json');
const BGM_PLAYLISTS_JSON = path.join(HERE, 'bgm-playlists.json');
const VOICES_JSON = path.join(HERE, 'voices.json');
const ST_VOICE_SETTINGS = process.env.ST_VOICE_SETTINGS?.trim() || '';
const POSE_ROOT = path.resolve(process.env.POSE_ROOT || path.join(ASSETS_ROOT, 'poses'));
const POSE_URL_BASE = 'https://paipiange.github.io/ai-pose-gallery-zh/img/';
const OUT_DIRECTOR_DIR = path.join(WORKSPACE, 'out', 'director');
const OUT_TTS_DIR = path.join(OUT_DIRECTOR_DIR, 'tts');
const IMAGE_API_BASE = (process.env.IMAGE_API_BASE?.trim() || '').replace(/\/+$/, '');
const IMAGE_MODEL = process.env.IMAGE_MODEL?.trim() || '';
const JUDGE_MODEL = process.env.JUDGE_MODEL?.trim() || '';
const IMAGE_TIMEOUT_MS = 300_000;
/** 显式开启后才允许把固定白名单标签发往 Sakugabooru；默认只走本地色卡库与兜底预设 */
const PALETTE_REMOTE_ENABLED = /^(1|true|yes|on)$/i.test(String(process.env.DIRECTOR_SAKUGA_REMOTE || '').trim());

const OUT_FIT_BASE = `http://localhost:${PORT}/assets/img/outfits/`;
const CHAR_BASE = `http://localhost:${PORT}/assets/img/characters/`;

/** 精确发布的酒馆脚本（不整树外发仓库） */
const RELEASE_JS = path.join(WORKSPACE, 'dist', '导演台', 'index.js');
const RELEASE_URL_PATH = '/dist/导演台/index.js';
/** 只读素材根：图片 / 出图 / 语音 / BGM */
const IMG_ROOT = path.resolve(ASSETS_ROOT, 'img');
const OUT_BGM_DIR = path.join(WORKSPACE, 'out', 'bgm');
/** 图片体积与远端抓取上限 */
const MAX_STATIC_BYTES = 40 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;
const SAKUGA_MAX_JSON_BYTES = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 访问边界：默认只回环；CORS 只放行明确受信任的酒馆 Origin；可选 X-Director-Token
// ---------------------------------------------------------------------------

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:8000',
  'http://127.0.0.1:8000',
  'http://localhost:8001',
  'http://127.0.0.1:8001',
];
/** 受信任酒馆 Origin（小写）。DIRECTOR_ALLOWED_ORIGINS 逗号分隔即可追加 */
const EXTRA_ALLOWED_ORIGINS = String(process.env.DIRECTOR_ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim().replace(/\/+$/, '').toLowerCase())
  .filter(Boolean);
const ALLOWED_ORIGINS = new Set([...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ALLOWED_ORIGINS]);
/** 是否为非回环监听（只用于启动前强制要求 token + 显式来源，不参与 Origin 判定） */
const NON_LOOPBACK_LISTEN = !isLoopbackHost(HOST);
/** 显式配置的对外服务地址（反代/端口转发），未配置时才回落到回环自身 */
const PUBLIC_ORIGIN = String(process.env.DIRECTOR_PUBLIC_ORIGIN || '')
  .trim()
  .replace(/\/+$/, '');
const DIRECTOR_TOKEN = String(process.env.DIRECTOR_TOKEN || '').trim();

// —— Sakugabooru 实抽大师色卡
const SAKUGA_POST_JSON = 'https://www.sakugabooru.com/post.json';
const SAKUGA_USER_AGENT = 'ganggang-director/1.0 (local palette picker; personal non-commercial use)';
const SAKUGA_DEFAULT_TAGS = 'character_acting lighting -explosions -fighting -mecha order:random';
/** 允许发往 Sakugabooru 的固定白名单标签：绝不携带用户 mood/reason/tags/正文 */
const SAKUGA_TAG_WHITELIST = new Set(
  [
    SAKUGA_DEFAULT_TAGS,
    'character_acting order:random',
    'character_acting',
    'order:random',
    'scenery order:random',
    'lighting order:random',
    'smoke order:random',
    'water order:random',
    'fire order:random',
    'rain order:random',
    'night order:random',
    'sky order:random',
    'clouds order:random',
    'reflection order:random',
    'blur order:random',
    'close-up order:random',
    'colorful order:random',
  ].map(t => t.toLowerCase()),
);
const SAKUGA_MAX_FILE_BYTES = 8 * 1024 * 1024;
const SAKUGA_PALETTE_COLORS = 7;
/** 抽取失败时的兜底大师色卡 (清透秋夜蓝紫 + 暖金 + 珊瑚红, 绝不偏灰发脏) */
const FALLBACK_PALETTE = ['#2B3E6B', '#4F6BA3', '#182038', '#FBE29D', '#F4CFC2', '#7A98CE', '#D94B4B'];
const PALETTE_STYLE_PREFIX =
  '2D手绘动画风格，高透明空气感，清晰干净的赛璐璐平涂上色，极简纤细线稿，画面洁净通透；暗部保持清澈绝不用浑浊黑褐色，人物皮肤干净明亮，服装色块整洁利落不堆积杂乱纹理，背景干净虚化；严禁半写实厚涂、严禁油画笔触、严禁粗糙织物噪点与脏灰暗部。色卡：';
/** 用 PIL 把抽出的单帧量化成 7 色, 按像素占比排序输出 JSON 数组 */
const PALETTE_PY = [
  'import sys, json',
  'from PIL import Image',
  "im = Image.open(sys.argv[1]).convert('RGB')",
  'im.thumbnail((256, 256))',
  'q = im.quantize(colors=7, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)',
  'pal = q.getpalette() or []',
  'counts = sorted(q.getcolors() or [], reverse=True)',
  'out = []',
  'seen = set()',
  'for _, idx in counts:',
  '    if idx in seen: continue',
  '    seen.add(idx)',
  '    rgb = pal[idx * 3:idx * 3 + 3]',
  '    if len(rgb) == 3: out.append("#%02X%02X%02X" % tuple(rgb))',
  '    if len(out) >= 7: break',
  'i = 0',
  'while len(out) < 7 and i * 3 + 2 < len(pal):',
  '    rgb = pal[i * 3:i * 3 + 3]',
  '    if len(rgb) == 3: out.append("#%02X%02X%02X" % tuple(rgb))',
  '    i += 1',
  'print(json.dumps(out[:7]))',
].join('\n');

const LOG_PREFIX = '[本地服务]';

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

const MIME = new Map(
  Object.entries({
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.cjs': 'text/javascript; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.scss': 'text/plain; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.yaml': 'text/plain; charset=utf-8',
    '.yml': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
    '.ico': 'image/x-icon',
    '.mp3': 'audio/mpeg',
    '.ogg': 'audio/ogg',
    '.wav': 'audio/wav',
    '.mp4': 'video/mp4',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
  }),
);

function mimeOf(file) {
  return MIME.get(path.extname(file).toLowerCase()) || 'application/octet-stream';
}

/**
 * 所有响应统一带这两条头（酒馆助手 iframe 与本地页面都要跨源取）。
 * 只回显明确受信任的酒馆 Origin，绝不回 * 或未登记来源。
 */
function baseHeaders(extra = {}) {
  return {
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Director-Token',
    'Access-Control-Expose-Headers': 'Content-Type, Content-Length',
    'Access-Control-Max-Age': '600',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function sendText(res, status, text, extra) {
  const body = Buffer.from(text, 'utf8');
  res.writeHead(
    status,
    baseHeaders({ 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, ...extra }),
  );
  res.end(body);
}

function sendJson(res, status, value, extra) {
  const body = Buffer.from(JSON.stringify(value, null, 2), 'utf8');
  res.writeHead(
    status,
    baseHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, ...extra }),
  );
  res.end(body);
}

function isLoopbackHost(host) {
  const h = String(host || '')
    .trim()
    .replace(/^\[(.*)\]$/, '$1')
    .toLowerCase();
  if (!h) return false;
  if (net.isIPv4(h)) return h.startsWith('127.');
  if (net.isIPv6(h)) return h === '::1' || h === '0:0:0:0:0:0:0:1';
  return h === 'localhost';
}

/** 规范化 Origin：去空白、去尾斜杠、小写（白名单与请求都用这同一套） */
function normalizeOrigin(origin) {
  return String(origin ?? '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

/** 是否为受信任的酒馆 Origin：只认白名单精确匹配，不做任何按端口的放宽 */
function isTrustedOrigin(origin) {
  const value = normalizeOrigin(origin);
  if (!value) return false;
  return ALLOWED_ORIGINS.has(value);
}

/** 该请求是否来自受信任前端（无 Origin = 本地脚本/Node 测试） */
function isTrustedRequest(req) {
  const origin = req.headers?.origin;
  if (origin === undefined) return true;
  return isTrustedOrigin(origin);
}

/**
 * 媒体绝对地址的基址：
 * 1) 显式配置的 DIRECTOR_PUBLIC_ORIGIN 优先；
 * 2) Origin 精确受信时，协议+主机名取自该 Origin，端口固定回本服务（媒体始终由本服务提供）；
 * 3) 其余（含无 Origin 的 Node 测试）回落到回环，绝不读 Host 头。
 */
function resolveBaseUrl(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  const origin = normalizeOrigin(req?.headers?.origin);
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    try {
      const parsed = new URL(origin);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
        return `${parsed.protocol}//${parsed.hostname}:${PORT}`;
      }
    } catch {
      /* 落到回环兜底 */
    }
  }
  return `http://${HOST === 'localhost' ? 'localhost' : '127.0.0.1'}:${PORT}`;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * 把 URL 路径解成文件系统路径，并挡住 ../ 穿越。
 * 中文路径在 URL 里是百分号编码，所以必须先 decodeURIComponent。
 */
function resolveSafe(rootDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null; // 非法百分号编码
  }
  if (decoded.includes('\0')) return null;
  // 统一分隔符再规范化；resolve 会吃掉 .. 和 .
  const target = path.resolve(rootDir, '.' + path.sep + decoded.replace(/^[/\\]+/, ''));
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : rootDir + path.sep;
  if (target !== rootDir && !target.startsWith(rootWithSep)) return null; // 越界
  return target;
}

/**
 * 静态资源用的真实路径校验：解码后必须仍在根内，且 realpath 解析掉符号链接/联接后仍在根内。
 * 返回 null 表示拒绝。
 */
async function resolveRealInside(rootDir, urlPath) {
  const target = resolveSafe(rootDir, urlPath);
  if (!target) return null;
  let realRoot;
  let realTarget;
  try {
    realRoot = await fsp.realpath(rootDir);
    realTarget = await fsp.realpath(target);
  } catch {
    return null; // 不存在或不可解析
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) return null;
  return realTarget;
}

/** 只给静态树用的黑名单：严禁把敏感文件/隐藏目录端出去 */
function isDenied(target, rootDir) {
  const rel = path.relative(rootDir, target).split(path.sep);
  return rel.some(
    part =>
      part.startsWith('.') ||
      part.toUpperCase() === 'HANDOFF.MD' ||
      part.toUpperCase() === 'HANDOFF-2026-12.MD',
  );
}

/** 脱敏日志与错误响应中的密钥、URL 查询串 */
function redactSecrets(s) {
  return String(s ?? '')
    .replace(/apikey=[^&\s"']+/gi, 'apikey=***')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***');
}

/** 对外错误文案：只放行本服务自造的几类安全文案，其余（上游原始错误、正文、路径、凭据）一律换成兜底 */
const SAFE_PUBLIC_MESSAGES = new Set([
  '响应体过大',
  '视频内容为空',
  '视频地址不受信任',
  '图片地址不受信任',
  '重定向缺少目标 HTTP',
  '重定向次数过多',
  '标签不在白名单内',
]);

function publicErrorMessage(error, fallback = '服务暂时不可用') {
  if (!error) return fallback;
  const status = Number(error.status);
  const code = String(error.code || '');
  if (Number.isInteger(status) && status >= 400) return `上游服务返回 HTTP ${status}`;
  if (/ETIMEDOUT|TIMEOUT|AbortError/i.test(code) || /timeout|aborted?/i.test(String(error.message || ''))) {
    return '上游服务超时';
  }
  const message = String(error.message ?? '').trim();
  const safe =
    Boolean(message) &&
    (SAFE_PUBLIC_MESSAGES.has(message) || /^[^A-Za-z0-9]*[^\x00-\x7F]{2,40}$/.test(message)) &&
    !/apikey|bearer|https?:\/\/|[\\/][\\/]|:///i.test(message);
  return (safe ? redactSecrets(message) : fallback).slice(0, 200);
}

// ---------------------------------------------------------------------------
// CSV 解析（RFC 4180 够用的子集：BOM / 引号 / 引号内逗号 / 引号内换行 / "" 转义 / CRLF）
// ---------------------------------------------------------------------------

export function parseCsv(text) {
  let src = text;
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1); // UTF-8 BOM

  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r') continue; // CRLF 的 CR 丢掉
    if (ch === '\n') {
      row.push(field);
      records.push(row);
      row = [];
      field = '';
      continue;
    }
    field += ch;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  // 丢掉完全空白的行（文件末尾常有一个空行）
  return records.filter(r => !(r.length === 1 && r[0].trim() === ''));
}

/** 「春、秋」→ ['春','秋']；顺带容忍中文逗号与多余空白 */
function splitList(value) {
  return String(value ?? '')
    .split(/[、,，]/)
    .map(s => s.trim())
    .filter(Boolean);
}

function cell(row, index) {
  return String(row[index] ?? '').trim();
}

// ---------------------------------------------------------------------------
// 两份目录的派生（按 mtime + size 缓存）
// ---------------------------------------------------------------------------

const cache = new Map(); // csvPath -> { mtimeMs, size, payload }

async function readCachedCsvJson(csvPath, build) {
  const stat = await fsp.stat(csvPath);
  const hit = cache.get(csvPath);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.payload;
  }
  const text = await fsp.readFile(csvPath, 'utf8');
  const payload = build(text);
  cache.set(csvPath, { mtimeMs: stat.mtimeMs, size: stat.size, payload });
  console.log(
    `${LOG_PREFIX} 重建 ${path.basename(path.dirname(path.dirname(csvPath)))}/catalog.csv → ${payload.count} 行`,
  );
  return payload;
}

function buildWardrobe(text) {
  const records = parseCsv(text);
  const header = records.shift() ?? [];
  const col = name => header.indexOf(name);
  const [iId, iName, iChar, iCat, iScene, iSeason, iStyle, iKeywords, iDesc, iShot, iImage] = [
    col('id'),
    col('名称'),
    col('角色'),
    col('分类'),
    col('场景'),
    col('季节'),
    col('风格'),
    col('关键词'),
    col('描述'),
    col('景别'),
    col('参考图'),
  ];
  const rows = records.map(row => ({
    id: cell(row, iId),
    name: cell(row, iName),
    character: cell(row, iChar), // 空串 = 通用（谁都能穿）
    category: cell(row, iCat),
    scene: splitList(row[iScene]),
    season: splitList(row[iSeason]),
    style: splitList(row[iStyle]),
    keywords: cell(row, iKeywords),
    description: cell(row, iDesc),
    shot: cell(row, iShot),
    image: cell(row, iImage),
  }));
  return {
    generated_at: new Date().toISOString(),
    count: rows.length,
    image_base: OUT_FIT_BASE,
    rows,
  };
}

function buildCharacters(text) {
  const records = parseCsv(text);
  const header = records.shift() ?? [];
  const col = name => header.indexOf(name);
  const iId = col('id');
  const iNames = col('名称');
  const iType = col('形象类型');
  const iFeature = col('固定特征');
  const iShot = col('景别');
  const iImage = col('参考图');
  const iDefault = col('默认');
  const iNote = col('备注');
  const rows = records.map(row => ({
    id: cell(row, iId),
    names: splitList(row[iNames]),
    type: cell(row, iType),
    features: cell(row, iFeature),
    shot: cell(row, iShot),
    image: cell(row, iImage), // 形如 "dgou/四视图.png"，配合 image_base 用
    is_default: /^(y|yes|true|1|是|默认)$/i.test(cell(row, iDefault)),
    note: cell(row, iNote),
  }));
  return {
    generated_at: new Date().toISOString(),
    count: rows.length,
    image_base: CHAR_BASE,
    rows,
  };
}

function buildStyles(text) {
  const records = parseCsv(text);
  const header = records.shift() ?? [];
  const col = name => header.indexOf(name);
  const [iId, iName, iPrompt, iNeg, iDefault] = [
    col('id'),
    col('名称'),
    col('提示词片段'),
    col('负面提示'),
    col('默认'),
  ];
  const rows = records.map(row => ({
    id: cell(row, iId),
    name: cell(row, iName),
    prompt: cell(row, iPrompt),
    negative: cell(row, iNeg),
    is_default: /^(y|yes|true|1|是|默认)$/i.test(cell(row, iDefault)),
  }));
  return { generated_at: new Date().toISOString(), count: rows.length, rows };
}

/** 请求体超限错误：调用方据 status 统一回 413 payload_too_large */
function payloadTooLargeError() {
  return Object.assign(new Error('请求体过大'), { status: 413, code: 'payload_too_large' });
}

async function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw payloadTooLargeError();
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

/**
 * 统一读取并解析 JSON 请求体：超限 → 413 payload_too_large，其它解析/读取失败 → 400 invalid_json。
 * 返回 { ok: true, body } 或 { ok: false }（错误响应已写完）。
 */
async function readJsonBodyOrReject(req, res, maxBytes) {
  try {
    return { ok: true, body: await readJsonBody(req, maxBytes) };
  } catch (error) {
    if (error?.status === 413) {
      sendJson(res, 413, { ok: false, error: 'payload_too_large', message: '请求体超过大小上限' });
      return { ok: false };
    }
    sendJson(res, 400, { ok: false, error: 'invalid_json', message: '请求体不是合法 JSON' });
    return { ok: false };
  }
}

const dataUrlCache = new Map(); // filePath -> { mtimeMs, size, dataUrl }
const dataUrlInFlight = new Map(); // filePath -> Promise<string> (防 3 机位并发 ffmpeg 惊群)

/** 本地参考图转 data URL: >500KB 的大图自动用 ffmpeg 压到长边<=1280 JPEG 并按 mtime 缓存，提速并防上游超时 */
async function fileToDataUrl(filePath) {
  const stat = await fsp.stat(filePath);
  const hit = dataUrlCache.get(filePath);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    return hit.dataUrl;
  }
  const pending = dataUrlInFlight.get(filePath);
  if (pending) return pending;

  const task = (async () => {
    let dataUrl;
    if (stat.size > 500 * 1024) {
      try {
        const { stdout } = await execFileAsync(
          process.env.FFMPEG_PATH || 'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            filePath,
            '-vf',
            "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease",
            '-q:v',
            '3',
            '-f',
            'image2pipe',
            '-vcodec',
            'mjpeg',
            'pipe:1',
          ],
          { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 15_000, windowsHide: true },
        );
        if (stdout && stdout.length > 1024) {
          dataUrl = `data:image/jpeg;base64,${stdout.toString('base64')}`;
          console.log(
            `${LOG_PREFIX} [压缩参考图] ${path.basename(filePath)}: ${(stat.size / 1024).toFixed(0)}KB → ${(stdout.length / 1024).toFixed(0)}KB`,
          );
        }
      } catch (error) {
        console.warn(`${LOG_PREFIX} [压缩参考图] 降级原图 (${path.basename(filePath)}):`, publicErrorMessage(error, '压缩失败'));
      }
    }
    if (!dataUrl) {
      const buf = await fsp.readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    }
    if (dataUrlCache.size > 60) dataUrlCache.clear();
    dataUrlCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, dataUrl });
    return dataUrl;
  })();

  dataUrlInFlight.set(filePath, task);
  try {
    return await task;
  } finally {
    dataUrlInFlight.delete(filePath);
  }
}

async function readLocalImageKey() {
  const envKey = process.env.IMAGE_API_KEY?.trim();
  if (envKey) return envKey;
  if (!IMAGE_API_KEY_FILE) throw new Error('missing_local_key');
  const raw = await fsp.readFile(IMAGE_API_KEY_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  const key = String(parsed?.local ?? '').trim();
  if (!key) throw new Error('missing_local_key');
  return key;
}

// ---------------------------------------------------------------------------
// Sakugabooru 实抽大师色卡: 检索 mp4 (<=8MB) → ffmpeg 抽 1 帧 → PIL 量化 7 色 → 立即删临时文件
// ---------------------------------------------------------------------------

function buildPaletteStyle(hexColors) {
  return `${PALETTE_STYLE_PREFIX}${hexColors.join('、')}`;
}

function makePaletteId(postId, hexColors) {
  const digest = crypto.createHash('sha1').update(hexColors.join(',')).digest('hex').slice(0, 6);
  return `pal_${postId ?? 'fallback'}_${digest}`;
}

function buildFallbackPalette(reason, queryTags) {
  const hexColors = [...FALLBACK_PALETTE];
  return {
    ok: true,
    palette_id: makePaletteId('fallback', hexColors),
    custom_style: buildPaletteStyle(hexColors),
    hex_colors: hexColors,
    // 绝不把用户 mood/reason 原文写进 provenance, 只回报命中的白名单标签
    provenance: {
      post_id: null,
      post_url: '',
      source: 'fallback_preset',
      tags: String(queryTags ?? '')
        .split(/\s+/)
        .filter(Boolean),
    },
    fallback: true,
    fallback_reason: String(reason ?? '').slice(0, 200),
  };
}

/** 只接受固定白名单里的标签组合，其余（含用户自由标签/氛围词）一律丢弃 */
function pickWhitelistedSakugaTags(requested) {
  const raw = String(requested ?? '').trim();
  if (!raw) return '';
  const value = raw.toLowerCase().replace(/\s+/g, ' ');
  return SAKUGA_TAG_WHITELIST.has(value) ? value : '';
}

/** 将 IPv6 字符串展开为 8 个 16-bit 段（支持 :: 压缩与末尾点分 IPv4 映射形式）。 */
function parseIpv6Groups(ip) {
  if (!ip || ip.includes('%') || !net.isIPv6(ip)) return null;
  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(part => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
    if (octets.length !== 4 || !octets.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  const groups = parts.map(part => (/^[0-9a-f]{1,4}$/.test(part) ? parseInt(part, 16) : NaN));
  return groups.length === 8 && groups.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : null;
}

/**
 * 纯函数：判断一个 IP 字面地址是否安全（可被外部下载命中）。
 * - IPv6 仅放行公网单播（2000::/3），拒绝未指定/回环/ULA/链路本地/组播/文档/隧道段，并对 IPv4 映射/NAT64 段按 IPv4 规则二次校验；
 * - IPv4 拒绝 127/8、0/8、10/8、172.16/12、192.168/16、169.254/16、100.64/10，以及 >=224 的组播/保留段。
 */
function isSafeIpAddress(ip) {
  const value = String(ip ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!value) return false;
  if (value.includes(':')) {
    const g = parseIpv6Groups(value);
    if (!g) return false;
    if (g.every(x => x === 0) || (g.slice(0, 7).every(x => x === 0) && g[7] === 1)) return false;
    const isV4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
    const isV4Compat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    const isNat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    if (isV4Mapped || isV4Compat || isNat64) {
      return isSafeIpAddress(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return false;
    if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return false;
    if ((g[0] & 0xff00) === 0xff00) return false;
    if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0x0000)) return false;
    if (g[0] === 0x2002) return false;
    return (g[0] & 0xe000) === 0x2000;
  }
  const octets = value.split('.').map(part => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (octets.length !== 4 || !octets.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  const [a, b] = octets;
  if (a === 127 || a === 0 || a === 10) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false; // 组播 / 保留
  return true;
}

/** 仅允许 http(s) 且非回环/内网的远端地址，防 SSRF */
function isSafeRemoteUrl(raw, { allowPrivate = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  if (allowPrivate) return true;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.endsWith('.localhost')) return false;
  // IP 字面量（含 127.0.0.1 / 0x7f.1 之类被 URL 规范化后的形式）统一交给 isSafeIpAddress
  if (net.isIP(host)) return isSafeIpAddress(host);
  const octets = host.split('.').map(part => Number(part.replace(/^0+(?=\d)/, '')));
  if (octets.length === 4 && octets.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return isSafeIpAddress(octets.join('.'));
  }
  return true;
}

/** 带大小上限的流式读取（远端响应体） */
async function readBodyLimited(resp, maxBytes) {
  const declared = Number(resp.headers?.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Object.assign(new Error('响应体过大'), { status: 413, tooLarge: true });
  }
  const chunks = [];
  let total = 0;
  if (resp.body) {
    const reader = resp.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value?.length ?? 0;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw Object.assign(new Error('响应体过大'), { status: 413, tooLarge: true });
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
  }
  return Buffer.concat(chunks);
}

/** 3xx 重定向状态码 */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 拉取第三方（不可信）远端资源并返回字节：
 * - 每一跳都过同一套安全边界：默认禁回环/RFC1918/链路本地/CGNAT/字面 IPv6/带凭据的 URL；
 *   只有显式给 allowSameOriginBase 且与该基址同源（用户自己配置的本地模型服务）才放行私网。
 * - redirect: 'manual'，最多 3 跳；跨源重定向同样要重新过边界，绝不因重定向落进私有网。
 * - 实际读入字节统一走 readBodyLimited 卡上限。
 */
async function fetchSafeRemoteBytes(rawUrl, { maxBytes, timeoutMs = 30_000, headers = {}, allowSameOriginBase = '' } = {}) {
  const baseOrigin = String(allowSameOriginBase || '').trim();
  let allowedOrigin = '';
  if (baseOrigin) {
    try {
      allowedOrigin = new URL(baseOrigin).origin;
    } catch {
      allowedOrigin = '';
    }
  }
  const isAllowed = raw => {
    let parsed;
    try {
      parsed = new URL(String(raw ?? ''));
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    // 唯一例外：与显式声明的本地模型服务「同源」（host+port 必须完全一致）
    if (allowedOrigin && parsed.origin === allowedOrigin) return true;
    return isSafeRemoteUrl(parsed.toString(), { allowPrivate: false });
  };

  /**
   * 解析前的二次把关：域名必须解析到的每个地址都安全，防 DNS 指向回环/私网（localhost、nip.io 之类）。
   * 与显式声明的本地模型服务同源时跳过（用户自己配的本机服务）。
   */
  const assertResolvedHostSafe = async raw => {
    const parsed = new URL(String(raw));
    if (allowedOrigin && parsed.origin === allowedOrigin) return;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (net.isIP(host)) {
      if (!isSafeIpAddress(host)) throw Object.assign(new Error('远端地址不受信任'), { status: 400, blocked: true });
      return;
    }
    let addrs;
    try {
      addrs = await dns.lookup(host, { all: true });
    } catch {
      throw Object.assign(new Error('远端地址不受信任'), { status: 400, blocked: true });
    }
    if (!Array.isArray(addrs) || !addrs.length) {
      throw Object.assign(new Error('远端地址不受信任'), { status: 400, blocked: true });
    }
    if (!addrs.every(a => isSafeIpAddress(a?.address))) {
      throw Object.assign(new Error('远端地址不受信任'), { status: 400, blocked: true });
    }
  };

  let current = String(rawUrl ?? '');
  for (let hop = 0; hop <= 3; hop++) {
    if (!isAllowed(current)) throw Object.assign(new Error('远端地址不受信任'), { status: 400, blocked: true });
    await assertResolvedHostSafe(current);
    const resp = await fetch(current, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (REDIRECT_STATUSES.has(resp.status)) {
      const location = resp.headers.get('location');
      await resp.body?.cancel?.().catch?.(() => {});
      if (hop === 3) throw new Error('重定向次数过多');
      if (!location) throw new Error('重定向缺少目标');
      current = new URL(location, current).toString();
      continue;
    }
    if (!resp.ok) {
      await resp.body?.cancel?.().catch?.(() => {});
      throw Object.assign(new Error(`下载失败 HTTP ${resp.status}`), { status: resp.status });
    }
    return { bytes: await readBodyLimited(resp, maxBytes), finalUrl: current, status: resp.status };
  }
  throw new Error('重定向次数过多');
}

async function searchSakugaCandidates(queryTags) {
  const tags = pickWhitelistedSakugaTags(queryTags);
  if (!tags) throw new Error('标签不在白名单内');
  const url = `${SAKUGA_POST_JSON}?limit=40&page=1&tags=${encodeURIComponent(tags)}`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': SAKUGA_USER_AGENT, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!resp.ok) throw new Error(`Sakugabooru 返回 HTTP ${resp.status}`);
  const raw = await readBodyLimited(resp, SAKUGA_MAX_JSON_BYTES);
  const posts = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(posts)) throw new Error('Sakugabooru 返回非数组');
  return posts
    .filter(p => {
      if (!p || !p.id || !p.file_url) return false;
      if (String(p.file_ext ?? '').toLowerCase() !== 'mp4') return false;
      const size = Number(p.file_size);
      return Number.isFinite(size) && size > 0 && size <= SAKUGA_MAX_FILE_BYTES && isSafeRemoteUrl(p.file_url);
    })
    .slice(0, 4);
}

async function extractPaletteFromPost(post, tmpDir) {
  const videoPath = path.join(tmpDir, `sakuga_${Number(post.id) || 'post'}.mp4`);
  const framePath = path.join(tmpDir, `sakuga_${Number(post.id) || 'post'}.png`);
  if (!post || !isSafeRemoteUrl(post.file_url)) throw new Error('视频地址不受信任');
  // 实际读入大小也要卡上限，不能只请 post.json 里声明的 file_size；重定向同样守在安全边界内
  const { bytes: buf } = await fetchSafeRemoteBytes(post.file_url, {
    maxBytes: SAKUGA_MAX_FILE_BYTES,
    timeoutMs: 30_000,
    headers: { 'User-Agent': SAKUGA_USER_AGENT },
  });
  if (!buf.length) throw new Error('视频内容为空');
  await fsp.writeFile(videoPath, buf);

  await execFileAsync(
    process.env.FFMPEG_PATH || 'ffmpeg',
    ['-y', '-hide_banner', '-loglevel', 'error', '-i', videoPath, '-vf', 'thumbnail=50,scale=480:-1', '-frames:v', '1', framePath],
    { timeout: 30_000, windowsHide: true },
  );
  if (!fs.existsSync(framePath)) throw new Error('ffmpeg 未产出缩略帧');

  const { stdout } = await execFileAsync(process.env.PYTHON_PATH || 'python', ['-c', PALETTE_PY, framePath], {
    timeout: 20_000,
    windowsHide: true,
  });
  const parsed = JSON.parse(String(stdout ?? '').trim());
  if (!Array.isArray(parsed) || !parsed.length) throw new Error('PIL 未返回色卡');
  const hexColors = parsed
    .map(x => String(x ?? '').trim().toUpperCase())
    .filter(x => /^#[0-9A-F]{6}$/.test(x))
    .slice(0, SAKUGA_PALETTE_COLORS);
  if (hexColors.length < 3) throw new Error('PIL 返回色码不足');
  while (hexColors.length < SAKUGA_PALETTE_COLORS) {
    hexColors.push(FALLBACK_PALETTE[hexColors.length % FALLBACK_PALETTE.length]);
  }
  return hexColors;
}

async function handleSakugaPalette(req, res) {
  const startedAt = Date.now();
  const read = await readJsonBodyOrReject(req, res);
  if (!read.ok) return;
  const body = read.body;

  const baseTags = pickWhitelistedSakugaTags(body?.tags) || SAKUGA_DEFAULT_TAGS;
  const mood = String(body?.mood ?? '').trim();
  const reason = String(body?.reason ?? '').trim();
  const forceRandom = Boolean(body?.force_random);

  // 优先匹配招牌色卡库 (工具/palettes.json), 命中即毫秒级返回, 100% 干净不发脏
  // 注意: mood/reason/自由 tags 只在本地参与打分, 绝不出本机
  if (!forceRandom) {
    try {
      const lib = JSON.parse(await fsp.readFile(PALETTES_JSON, 'utf8'));
      const list = Array.isArray(lib?.palettes) ? lib.palettes : [];
      const hay = `${mood} ${reason}`.toLowerCase().trim();
      let best = null;
      let bestScore = 0;
      for (const p of list) {
        if (!Array.isArray(p?.hex_colors) || !p.hex_colors.length) continue;
        const moods = Array.isArray(p.moods) ? p.moods : [];
        let score = 0;
        for (const m of moods) {
          const ml = String(m).toLowerCase().trim();
          if (ml && hay.includes(ml)) score += ml.length >= 2 ? 2 : 1;
        }
        if (score > bestScore) {
          bestScore = score;
          best = p;
        }
      }
      // 无任何氛围词且库里有默认首套 (已验收冠军) 时直接命中首套; 有氛围词时需至少命中 1 个关键词
      if (!best && !hay && list.length) best = list[0];
      if (best) {
        const extraNote = best.style_note ? `${best.style_note}。` : '';
        const customStyle = `${PALETTE_STYLE_PREFIX.replace(/色卡：$/, '')}${extraNote}色卡：${best.hex_colors.join('、')}`;
        console.log(`${LOG_PREFIX} [色卡] 命中招牌库 ${best.id} score=${bestScore}`);
        sendJson(res, 200, {
          ok: true,
          palette_id: best.id,
          name: best.name,
          custom_style: customStyle,
          hex_colors: best.hex_colors,
          provenance: { ...(best.provenance || {}), source: 'curated_library' },
          elapsed_ms: Date.now() - startedAt,
        });
        return;
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} [色卡] 读取招牌库跳过:`, publicErrorMessage(error, '读取失败'));
    }
  }

  // 默认未命中: 只用本地兜底预设, 不发任何远程请求
  if (!(PALETTE_REMOTE_ENABLED && !forceRandom)) {
    console.log(`${LOG_PREFIX} [色卡] 招牌库未命中, 使用本地兜底预设 (远程抽取未开启)`);
    sendJson(res, 200, buildFallbackPalette('curated_library_miss', baseTags));
    return;
  }

  // 显式开启后也只允许固定白名单标签, 用户 mood/reason/自由 tags/正文一律不外发
  const queryTags = baseTags;

  let tmpDir = null;
  try {
    // 默认标签组合可能命中 0 条 (如某标签已无内容), 逐级放宽兜底, 尽量抽到真实色卡
    const queryCandidates = [...new Set([queryTags, 'character_acting order:random', 'character_acting', 'order:random'])];
    let candidates = [];
    let usedQuery = queryTags;
    for (const q of queryCandidates) {
      try {
        const found = await searchSakugaCandidates(q);
        if (found.length) {
          candidates = found;
          usedQuery = q;
          break;
        }
      } catch (error) {
        console.warn(`${LOG_PREFIX} [色卡] 检索失败 (${q}):`, publicErrorMessage(error, '检索失败'));
      }
    }
    if (!candidates.length) throw new Error('没有符合条件的 mp4 候选 (<=8MB)');

    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ganggang-sakuga-'));
    let lastErr = null;
    for (const post of candidates) {
      try {
        const hexColors = await extractPaletteFromPost(post, tmpDir);
        const postId = Number(post.id) || post.id;
        const postTags = String(post.tags ?? '')
          .split(/\s+/)
          .filter(Boolean);
        const result = {
          ok: true,
          palette_id: makePaletteId(postId, hexColors),
          custom_style: buildPaletteStyle(hexColors),
          hex_colors: hexColors,
          provenance: {
            post_id: postId,
            post_url: `https://www.sakugabooru.com/post/show/${postId}`,
            source: post.source ?? '',
            tags: postTags.length ? postTags : usedQuery.split(/\s+/).filter(Boolean),
          },
          elapsed_ms: Date.now() - startedAt,
        };
        console.log(
          `${LOG_PREFIX} [色卡] post=${postId} ${hexColors.join(' ')} (${(Date.now() - startedAt) / 1000}s)`,
        );
        sendJson(res, 200, result);
        return;
      } catch (error) {
        lastErr = error;
        console.warn(`${LOG_PREFIX} [色卡] post=${Number(post.id) || '?'} 抽取失败, 换下一个:`, publicErrorMessage(error, '抽取失败'));
      }
    }
    throw lastErr ?? new Error('所有候选均抽取失败');
  } catch (error) {
    console.warn(`${LOG_PREFIX} [色卡] 实抽失败, 使用兜底预设:`, publicErrorMessage(error, '抽取失败'));
    sendJson(res, 200, buildFallbackPalette('remote_extract_failed', queryTags));
  } finally {
    if (tmpDir) {
      try {
        await fsp.rm(tmpDir, { recursive: true, force: true });
      } catch (error) {
        console.warn(`${LOG_PREFIX} [色卡] 清理临时目录失败:`, publicErrorMessage(error, '清理失败'));
      }
    }
  }
}

const poseCatalogCache = new Map(); // group -> rows

async function loadPoseCatalog(group = 'all') {
  const g = ['all', 'couple', 'standard', 'upper', 'sexy'].includes(group) ? group : 'all';
  if (poseCatalogCache.has(g)) return poseCatalogCache.get(g);
  const csvPath = path.join(POSE_ROOT, `pose-reference-${g}`, 'references', 'catalog.csv');
  if (!fs.existsSync(csvPath)) return [];
  const text = await fsp.readFile(csvPath, 'utf8');
  const records = parseCsv(text);
  const header = records.shift() ?? [];
  const col = name => header.indexOf(name);
  const [iId, iSys, iCat, iName, iAngle, iImg] = [
    col('id'),
    col('体系'),
    col('分类'),
    col('姿势名称'),
    col('角度'),
    col('图片'),
  ];
  const rows = records
    .map(r => {
      const id = cell(r, iId);
      const rawImg = cell(r, iImg);
      const fname = rawImg ? path.basename(rawImg) : `${id}.png`;
      return {
        id,
        system: cell(r, iSys),
        category: cell(r, iCat),
        name: cell(r, iName),
        angle: cell(r, iAngle),
        url: `${POSE_URL_BASE}${encodeURIComponent(fname)}`,
      };
    })
    .filter(x => x.id);
  poseCatalogCache.set(g, rows);
  return rows;
}

async function findPoseById(poseId) {
  const pid = String(poseId || '').trim();
  if (!pid) return null;
  for (const g of ['couple', 'all']) {
    const rows = await loadPoseCatalog(g);
    const hit = rows.find(r => r.id.toLowerCase() === pid.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

async function handlePosesQuery(req, res, queryStr) {
  const params = new URLSearchParams(queryStr);
  const group = String(params.get('group') || 'all').trim().toLowerCase();
  const keyword = String(params.get('keyword') || '').trim().toLowerCase();
  const angle = String(params.get('angle') || '').trim().toLowerCase();
  const limit = Math.min(15, Math.max(1, Number(params.get('limit')) || 8));

  try {
    const rows = await loadPoseCatalog(group);
    let list = rows;
    if (angle) {
      list = list.filter(r => r.angle.toLowerCase().includes(angle));
    }
    if (keyword) {
      list = list.filter(r => `${r.category} ${r.name} ${r.system} ${r.id}`.toLowerCase().includes(keyword));
    }
    // 随机抽样避免每次都返回前几条固定姿势
    const copy = list.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    sendJson(res, 200, {
      ok: true,
      group,
      total: rows.length,
      matched: list.length,
      items: copy.slice(0, limit),
    });
  } catch (error) {
    sendJson(res, 500, { ok: false, error: 'poses_query_failed', message: publicErrorMessage(error, '姿势库查询失败') });
  }
}

async function handleGenerateImage(req, res, isDryQuery) {
  const startedAt = Date.now();
  const read = await readJsonBodyOrReject(req, res);
  if (!read.ok) return;
  const body = read.body;

  const promptText = String(body?.prompt ?? '').trim();
  const subjectText = String(body?.subject ?? '').trim();
  if (!promptText && !subjectText) {
    sendJson(res, 400, { ok: false, error: 'missing_prompt', message: '缺少 prompt 或 subject' });
    return;
  }

  const dry = Boolean(isDryQuery || body?.dry);
  const charInputs = Array.isArray(body?.characters) ? body.characters.map(x => String(x ?? '').trim()).filter(Boolean) : [];
  const outfitInputs = Array.isArray(body?.outfit_ids) ? body.outfit_ids.map(x => String(x ?? '').trim()).filter(Boolean) : [];
  const styleId = String(body?.style ?? '').trim();
  const customStyle = String(body?.custom_style ?? '').trim();
  const poseIdInput = String(body?.pose_id ?? '').trim();
  const cameraInput = String(body?.camera ?? '').trim();
  const prevImageInput = String(body?.prev_image ?? '').trim();
  const lockedOutfits = Array.isArray(body?.locked_outfits)
    ? body.locked_outfits
        .map(x => ({
          character: String(x?.character ?? '').trim(),
          description: String(x?.description ?? '').trim(),
        }))
        .filter(x => x.description)
        .slice(0, 4)
    : [];
  const floorNum = Number.isFinite(Number(body?.floor)) ? Number(body.floor) : 0;
  const swipeNum = Number.isFinite(Number(body?.swipe)) ? Number(body.swipe) : 0;

  if (
    prevImageInput &&
    (!/^[A-Za-z0-9._-]+$/.test(prevImageInput) ||
      prevImageInput.includes('..') ||
      !/\.(png|jpe?g|webp)$/i.test(prevImageInput))
  ) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_prev_image',
      message: 'prev_image 只允许 out/director/ 下的安全图片文件名',
    });
    return;
  }

  // 解析角色四视图与衣柜参考图（上限 3 张，防多图打架）
  const refs = [];
  const refRoles = [];
  const seenFiles = new Set();

  try {
    const charsData = await readCachedCsvJson(CHARACTERS_CSV, buildCharacters);
    for (const q of charInputs) {
      if (refs.length >= 3) break;
      const ql = q.toLowerCase();
      const hit = charsData.rows.find(
        r => r.id.toLowerCase() === ql || (Array.isArray(r.names) && r.names.some(n => n.toLowerCase() === ql)),
      );
      if (!hit || !hit.image) continue;
      const absPath = path.resolve(ASSETS_ROOT, 'img', 'characters', hit.image.replace(/\//g, path.sep));
      if (seenFiles.has(absPath) || !fs.existsSync(absPath)) continue;
      seenFiles.add(absPath);
      const displayName = (hit.names && hit.names[0]) || hit.id;
      refs.push({ kind: 'character', id: hit.id, name: displayName, path: absPath });
      refRoles.push(
        `图${refs.length} 是「${displayName}」的角色参考（${hit.shot || '四视图'}）：只取人物的脸型、五官、发型发色与体型，不要照搬四视图多格排版，不要照搬四视图默认服装`,
      );
    }
  } catch (error) {
    console.warn(`${LOG_PREFIX} 解析角色参考图跳过:`, publicErrorMessage(error, '读取失败'));
  }

  try {
    const wardData = await readCachedCsvJson(WARDROBE_CSV, buildWardrobe);
    for (const oid of outfitInputs) {
      if (refs.length >= 3) break;
      const hit = wardData.rows.find(r => r.id.toLowerCase() === oid.toLowerCase());
      if (!hit || !hit.image) continue;
      const absPath = path.resolve(ASSETS_ROOT, 'img', 'outfits', hit.image.replace(/\//g, path.sep));
      if (seenFiles.has(absPath) || !fs.existsSync(absPath)) continue;
      seenFiles.add(absPath);
      refs.push({ kind: 'outfit', id: hit.id, name: hit.name || hit.id, path: absPath, keywords: hit.keywords || '' });
      refRoles.push(
        `图${refs.length} 是服装参考「${hit.name || hit.id}」${hit.keywords ? `（${hit.keywords}）` : ''}：只取这套服装的款式、材质与颜色细节，不要取图里人物的脸和姿势`,
      );
    }
  } catch (error) {
    console.warn(`${LOG_PREFIX} 解析服装参考图跳过:`, publicErrorMessage(error, '读取失败'));
  }

  // 可选姿势与镜头参考图；参考图总数不得超过 3 张。
  if (poseIdInput && refs.length < 3) {
    try {
      const pose = await findPoseById(poseIdInput);
      if (pose && pose.url) {
        refs.push({ kind: 'pose', id: pose.id, name: `姿势参考(${pose.angle || '多角度'})`, remoteUrl: pose.url });
        refRoles.push(
          `图${refs.length} 是姿势与镜头角度参考（${pose.angle || '电影机位'}）：只取人物的肢体动作、互动姿态与镜头机位角度（可按剧情需要微调或镜像），严禁参考图${refs.length}的人偶外貌、性别特征与服装`,
        );
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} 解析姿势参考图跳过:`, publicErrorMessage(error, '读取失败'));
    }
  }

  // 可选上一幕剧情参考图 (仅 out/director/ 下安全文件名; 总参考图仍严格 <= 3 张)
  if (prevImageInput) {
    const absPath = path.resolve(OUT_DIRECTOR_DIR, prevImageInput);
    const insideDir = absPath.startsWith(OUT_DIRECTOR_DIR + path.sep);
    let isFile = false;
    try {
      isFile = insideDir && (await fsp.stat(absPath)).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) {
      console.warn(`${LOG_PREFIX} prev_image 不存在或越界, 忽略: ${prevImageInput}`);
    } else if (refs.length >= 3) {
      console.warn(`${LOG_PREFIX} 参考图已满 3 张, 跳过 prev_image: ${prevImageInput}`);
    } else if (!seenFiles.has(absPath)) {
      seenFiles.add(absPath);
      refs.push({ kind: 'prev_scene', id: prevImageInput, name: '上一幕剧情参考', path: absPath });
      refRoles.push(
        `图${refs.length} 是上一幕剧情场景参考：只延续环境布置、空间光影与色调连贯性，不要照搬上一幕的人物站姿和动作`,
      );
    }
  }

  // 解析画风片段（custom_style 非空时直接接管，彻底跳过风格库默认回退）
  let stylePrompt = '韩系极简恋爱漫画插画风，干净纤细线稿，柔和自然光影';
  let styleNegative = '';
  let resolvedStyleId = styleId || 'default';
  if (customStyle) {
    stylePrompt = customStyle;
    styleNegative = '写实皮肤纹理、照片感、3D建模感、半写实厚涂、厚涂油画笔触、粗糙织物噪点、脏灰暗部、水印文字、多格漫画、文字气泡、手机聊天界面';
    resolvedStyleId = 'custom_palette';
  } else {
    try {
      const stylesData = await readCachedCsvJson(STYLES_CSV, buildStyles);
      const chosen =
        (styleId && stylesData.rows.find(r => r.id.toLowerCase() === styleId.toLowerCase() || r.name === styleId)) ||
        stylesData.rows.find(r => r.is_default) ||
        stylesData.rows[0];
      if (chosen) {
        resolvedStyleId = chosen.id;
        if (chosen.prompt) stylePrompt = chosen.prompt;
        if (chosen.negative) styleNegative = chosen.negative;
      }
    } catch {
      /* 画风库不可用时走兜底 */
    }
  }

  const parts = [];
  if (refRoles.length) {
    parts.push(`参考图分工：\n${refRoles.join('；\n')}。`);
  }
  if (lockedOutfits.length) {
    parts.push(
      `【角色当前服装锁定（必须严格遵守，严禁擅自换装或改变衣服颜色款式）】\n` +
        lockedOutfits.map(x => `- ${x.character || '角色'}：${x.description}`).join('\n'),
    );
  }
  const sceneLine = [
    subjectText ? `画面主体：${subjectText}。` : '',
    cameraInput ? `镜头与机位设计（必须严格执行，禁止退回平视摆拍全景）：${cameraInput}。` : '',
    promptText,
  ]
    .filter(Boolean)
    .join('\n');
  parts.push(`剧情画面要求：\n${sceneLine}`);
  parts.push(`画风与画面质感（必须遵守）：\n${stylePrompt}`);
  if (styleNegative) {
    parts.push(`避免元素：${styleNegative}`);
  }
  const finalPrompt = parts.join('\n\n');

  const refsSummary = refs.map(r => ({ kind: r.kind, id: r.id, name: r.name }));
  if (dry) {
    sendJson(res, 200, {
      ok: true,
      dry: true,
      model: IMAGE_MODEL,
      endpoint: refs.length ? '/v1/images/edits' : '/v1/images/generations',
      style: resolvedStyleId,
      refs_used: refsSummary,
      locked_outfits_count: lockedOutfits.length,
      prompt: finalPrompt,
      elapsed_ms: Date.now() - startedAt,
    });
    return;
  }

  let apiKey;
  try {
    apiKey = await readLocalImageKey();
  } catch {
    sendJson(res, 500, { ok: false, error: 'missing_local_key', message: '未找到本机出图密钥配置' });
    return;
  }

  const dataUrls = [];
  for (const r of refs) {
    dataUrls.push(r.remoteUrl ? r.remoteUrl : await fileToDataUrl(r.path));
  }

  const upstreamPath = dataUrls.length ? '/v1/images/edits' : '/v1/images/generations';
  const upstreamBody = dataUrls.length
    ? { model: IMAGE_MODEL, prompt: finalPrompt, n: 1, images: dataUrls.map(u => ({ image_url: u })) }
    : { model: IMAGE_MODEL, prompt: finalPrompt, n: 1 };

  console.log(
    `${LOG_PREFIX} [出图] f=${floorNum} s=${swipeNum} refs=${refsSummary.length} endpoint=${upstreamPath} model=${IMAGE_MODEL}`,
  );

  let upstreamJson = null;
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetch(`${IMAGE_API_BASE}${upstreamPath}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
      });
      if (resp.status === 429) {
        sendJson(res, 429, { ok: false, status: 429, error: 'quota_exhausted', message: '出图配额已耗尽 (429)' });
        return;
      }
      const txt = await resp.text();
      if (!resp.ok) {
        // 上游原始错误只留在本地日志里（脱敏），不回传前端
        const err = new Error(`上游返回 HTTP ${resp.status}: ${redactSecrets(txt).slice(0, 300)}`);
        err.status = resp.status;
        throw err;
      }
      upstreamJson = JSON.parse(txt);
      break;
    } catch (error) {
      lastErr = error;
      const st = error?.status;
      const msg = String(error?.message ?? '');
      // chatgpt2api 偶发技术错误常包成 400 content_policy_violation, 也值得原地重试 1 次 (429 绝不重试)
      const retryable = st === undefined || st >= 500 || (st === 400 && /技术错误|暂时没能成功|content_policy_violation/i.test(msg));
      if (attempt === 2 || !retryable) break;
      console.warn(`${LOG_PREFIX} [出图] 第 ${attempt} 次失败, 5s 后重试:`, publicErrorMessage(error, '上游请求失败'));
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }

  if (!upstreamJson?.data?.[0]) {
    const status = lastErr?.status >= 400 && lastErr?.status < 500 ? lastErr.status : 502;
    console.warn(`${LOG_PREFIX} [出图] 失败:`, publicErrorMessage(lastErr, '上游未返回图片数据'));
    sendJson(res, status, {
      ok: false,
      status,
      error: 'image_generation_failed',
      message: publicErrorMessage(lastErr, '上游未返回图片数据'),
    });
    return;
  }

  const item = upstreamJson.data[0];
  let imgBuf;
  try {
    if (item.b64_json) {
      imgBuf = Buffer.from(item.b64_json, 'base64');
      if (imgBuf.length > MAX_DOWNLOAD_BYTES) throw Object.assign(new Error('图片超过体积上限'), { status: 413 });
    } else if (item.url) {
      // 直链来自上游第三方服务: 只允许 http(s)、禁私有网; 仅放行与本机模型服务同源的地址
      const { bytes } = await fetchSafeRemoteBytes(String(item.url), {
        maxBytes: MAX_DOWNLOAD_BYTES,
        timeoutMs: 60_000,
        allowSameOriginBase: IMAGE_API_BASE,
      });
      imgBuf = bytes;
    } else {
      throw new Error('响应缺少 b64_json 与 url');
    }
  } catch (error) {
    const status = error?.status === 413 ? 413 : 502;
    console.warn(`${LOG_PREFIX} [出图] 取回图片失败:`, publicErrorMessage(error, '下载失败'));
    sendJson(res, status, { ok: false, error: status === 413 ? 'image_too_large' : 'image_download_failed', message: publicErrorMessage(error, '图片下载失败') });
    return;
  }

  await fsp.mkdir(OUT_DIRECTOR_DIR, { recursive: true });
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  // 同秒同楼同 swipe 的并发机位要有独立文件名，避免后写覆盖先写（与 TTS 的 UUID 规则一致）
  const filename = `${stamp}_f${floorNum}_s${swipeNum}_${crypto.randomUUID().replace(/-/g, '')}.png`;
  const outPath = path.join(OUT_DIRECTOR_DIR, filename);
  await fsp.writeFile(outPath, imgBuf, { flag: 'wx' });

  const elapsedMs = Date.now() - startedAt;
  // 绝对地址只由受信任配置/已验证的 Origin 推导，绝不直接信任 Host 头
  const publicUrl = `${resolveBaseUrl(req)}/out/director/${encodeURIComponent(filename)}`;
  console.log(`${LOG_PREFIX} [出图] 完成 → ${filename} (${(imgBuf.length / 1024).toFixed(0)} KB, ${(elapsedMs / 1000).toFixed(1)}s)`);
  sendJson(res, 200, {
    ok: true,
    image_url: publicUrl,
    filename,
    style: resolvedStyleId,
    refs_used: refsSummary,
    elapsed_ms: elapsedMs,
  });
}

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------

/** 只发布单个普通文件；目录一律 404（不再有整树静态兜底，也不会自动补 index.html） */
async function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    sendText(res, 404, '404 找不到该资源');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, '404 该路径不对外');
    return;
  }
  if (stat.size > MAX_STATIC_BYTES) {
    sendText(res, 413, '413 资源过大');
    return;
  }

  const headers = baseHeaders({
    'Content-Type': mimeOf(filePath),
    'Content-Length': stat.size,
    'Last-Modified': new Date(stat.mtimeMs).toUTCString(),
    'Content-Disposition': 'inline',
  });
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath);
  stream.on('error', error => {
    console.error(`${LOG_PREFIX} 读文件失败:`, publicErrorMessage(error, '读取失败'));
    res.destroy(error);
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

const bgmCache = new Map(); // query -> { at, payload }
const BGM_CACHE_TTL_MS = 30 * 60 * 1000;
const playlistTracksCache = new Map(); // playlistId -> { at, name, tracks }
const PLAYLIST_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const LOCAL_BGM_DIR = path.join(WORKSPACE, 'out', 'bgm');
/** ChKSz API 主力音乐源: Key 只从环境变量或显式指定的文件读取，绝不入库/绝不打印/绝不返回前端 */
const CHKSZ_BASE = 'https://api.chksz.com';
const CHKSZ_KEY_FILES = [process.env.CHKSZ_KEY_FILE?.trim()].filter(Boolean);

async function readChkszApiKey() {
  const envKey = String(process.env.CHKSZ_API_KEY || '').trim();
  if (/^chksz_[A-Za-z0-9_-]+$/.test(envKey)) return envKey;
  for (const fp of CHKSZ_KEY_FILES) {
    try {
      if (!fs.existsSync(fp)) continue;
      const text = await fsp.readFile(fp, 'utf8');
      const m = text.match(/chksz_[A-Za-z0-9_-]+/);
      if (m) return m[0];
    } catch {
      /* 忽略单个不可读文件 */
    }
  }
  return '';
}

async function searchViaChksz(query, fallbackTitle, fallbackArtist) {
  const apiKey = await readChkszApiKey();
  if (!apiKey) return null;

  const sResp = await fetch(
    `${CHKSZ_BASE}/api/163_search?keyword=${encodeURIComponent(query)}&limit=3&offset=0&apikey=${encodeURIComponent(apiKey)}`,
    { signal: AbortSignal.timeout(12_000) },
  );
  const sJson = await sResp.json().catch(() => ({}));
  if ([401, 402, 403, 429].includes(sResp.status)) {
    const err = new Error(String(sJson?.msg || `ChKSz 返回 HTTP ${sResp.status}`));
    err.status = sResp.status;
    err.fatal = true;
    throw err;
  }
  if (!sResp.ok) throw new Error(`ChKSz 搜索失败 HTTP ${sResp.status}`);

  const songs = Array.isArray(sJson?.data?.songs) ? sJson.data.songs : [];
  for (const s of songs.slice(0, 2)) {
    const sid = s?.id;
    if (!sid) continue;
    const uResp = await fetch(
      `${CHKSZ_BASE}/api/163_music?id=${encodeURIComponent(String(sid))}&level=exhigh&type=json&apikey=${encodeURIComponent(apiKey)}`,
      { signal: AbortSignal.timeout(12_000) },
    );
    const uJson = await uResp.json().catch(() => ({}));
    if ([401, 402, 403, 429].includes(uResp.status)) {
      const err = new Error(String(uJson?.msg || `ChKSz 解析返回 HTTP ${uResp.status}`));
      err.status = uResp.status;
      err.fatal = true;
      throw err;
    }
    const url = String(uJson?.data?.url ?? '').trim();
    if (uResp.ok && /^https?:\/\//i.test(url)) {
      return {
        ok: true,
        id: String(sid),
        title: String(uJson?.data?.name || s?.name || fallbackTitle || query).trim(),
        artist: String(uJson?.data?.artist || s?.artists || fallbackArtist || '').trim(),
        url,
        br: uJson?.data?.br ?? 320,
        query,
        cached: false,
        source: 'chksz:163',
        quota_free_remaining: uResp.headers.get('x-quota-free-remaining'),
      };
    }
  }
  return null;
}

/** 上游不可用时的本地兜底: 从 out/bgm/ 按文件名匹配或取可用音频 */
async function fallbackLocalBgm(query, baseUrl) {
  try {
    if (!fs.existsSync(LOCAL_BGM_DIR)) return null;
    const files = (await fsp.readdir(LOCAL_BGM_DIR)).filter(f => /\.(mp3|ogg|wav|m4a)$/i.test(f));
    if (!files.length) return null;
    const ql = query.toLowerCase();
    const hit = files.find(f => f.toLowerCase().includes(ql)) || files[Math.floor(Math.random() * files.length)];
    return {
      ok: true,
      id: `local:${hit}`,
      title: hit.replace(/\.[^.]+$/, ''),
      artist: '本地曲库',
      url: `${baseUrl}/out/bgm/${encodeURIComponent(hit)}`,
      query,
      cached: false,
      source: 'local_fallback',
    };
  } catch {
    return null;
  }
}

async function resolveChkszSongById(songId, fallbackTitle, fallbackArtist, query) {
  const apiKey = await readChkszApiKey();
  if (!apiKey) return null;
  const uResp = await fetch(
    `${CHKSZ_BASE}/api/163_music?id=${encodeURIComponent(String(songId))}&level=exhigh&type=json&apikey=${encodeURIComponent(apiKey)}`,
    { signal: AbortSignal.timeout(12_000) },
  );
  const uJson = await uResp.json().catch(() => ({}));
  if ([401, 402, 403, 429].includes(uResp.status)) {
    const err = new Error(String(uJson?.msg || `ChKSz 解析返回 HTTP ${uResp.status}`));
    err.status = uResp.status;
    err.fatal = true;
    throw err;
  }
  const url = String(uJson?.data?.url ?? '').trim();
  if (!uResp.ok || !/^https?:\/\//i.test(url)) return null;
  return {
    ok: true,
    id: String(songId),
    title: String(uJson?.data?.name || fallbackTitle || query || songId).trim(),
    artist: String(uJson?.data?.artist || fallbackArtist || '').trim(),
    url,
    br: uJson?.data?.br ?? 320,
    query: query || String(songId),
    cached: false,
    source: 'chksz:163_direct',
    quota_free_remaining: uResp.headers.get('x-quota-free-remaining'),
  };
}

async function handleBgmCandidates(req, res, queryStr) {
  const params = new URLSearchParams(queryStr);
  const mood = String(params.get('mood') || '').trim();
  const explicitId = String(params.get('playlist_id') || '').trim();
  const count = Math.min(12, Math.max(1, Number(params.get('count')) || 6));
  const excludeSet = new Set(
    String(params.get('exclude_ids') || '')
      .split(',')
      .map(x => x.trim())
      .filter(Boolean),
  );

  let lib;
  try {
    lib = JSON.parse(await fsp.readFile(BGM_PLAYLISTS_JSON, 'utf8'));
  } catch (error) {
    sendJson(res, 500, { ok: false, error: 'playlists_read_failed', message: publicErrorMessage(error, '读取歌单配置失败') });
    return;
  }
  const playlists = Array.isArray(lib?.playlists) ? lib.playlists : [];
  if (!playlists.length) {
    sendJson(res, 404, { ok: false, error: 'empty_playlists', message: '未配置精选歌单' });
    return;
  }

  let chosen = explicitId ? playlists.find(p => String(p.id) === explicitId) : null;
  if (!chosen && mood) {
    const ml = mood.toLowerCase();
    let bestScore = 0;
    for (const p of playlists) {
      let score = 0;
      for (const kw of p.moods || []) {
        const k = String(kw).toLowerCase().trim();
        if (k && ml.includes(k)) score += k.length >= 2 ? 2 : 1;
      }
      if (score > bestScore) {
        bestScore = score;
        chosen = p;
      }
    }
  }
  if (!chosen) {
    chosen = playlists.find(p => String(p.id) === String(lib.default_playlist_id)) || playlists[0];
  }

  const pid = String(chosen.id);
  let cached = playlistTracksCache.get(pid);
  if (!cached || Date.now() - cached.at >= PLAYLIST_CACHE_TTL_MS) {
    const apiKey = await readChkszApiKey();
    if (!apiKey) {
      sendJson(res, 500, { ok: false, error: 'missing_chksz_key', message: '未找到本机 ChKSz API Key' });
      return;
    }
    try {
      const resp = await fetch(
        `${CHKSZ_BASE}/api/163_playlist?id=${encodeURIComponent(pid)}&apikey=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(20_000) },
      );
      const j = await resp.json().catch(() => ({}));
      if ([401, 402, 403, 429].includes(resp.status)) {
        sendJson(res, resp.status, { ok: false, error: 'chksz_playlist_limited', message: '音乐服务额度受限或不可用' });
        return;
      }
      const rawTracks = Array.isArray(j?.data?.tracks) ? j.data.tracks : [];
      if (!resp.ok || !rawTracks.length) {
        sendJson(res, 502, { ok: false, error: 'playlist_empty', message: `歌单 ${pid} 拉取失败或为空` });
        return;
      }
      const tracks = rawTracks
        .filter(t => t && t.id && t.name)
        .map(t => ({
          song_id: String(t.id),
          title: String(t.name).trim(),
          artist: Array.isArray(t.ar) ? t.ar.map(a => a?.name).filter(Boolean).join(' / ') : String(t.artist || '').trim(),
          album: String(t.al?.name || '').trim(),
        }));
      cached = { at: Date.now(), name: String(chosen.name || j?.data?.name || pid), tracks };
      playlistTracksCache.set(pid, cached);
      console.log(`${LOG_PREFIX} [歌单] 已缓存 《${cached.name}》(${tracks.length} 首)`);
    } catch (error) {
      sendJson(res, 502, { ok: false, error: 'playlist_fetch_failed', message: publicErrorMessage(error, '歌单拉取失败') });
      return;
    }
  }

  const pool = cached.tracks.filter(t => !excludeSet.has(t.song_id));
  const srcPool = pool.length ? pool : cached.tracks;
  // Fisher-Yates 随机抽 count 首，保证每次都有新鲜感
  const copy = srcPool.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  sendJson(res, 200, {
    ok: true,
    playlist: { id: pid, name: cached.name },
    available_playlists: playlists.map(p => ({ id: p.id, name: p.name })),
    total_tracks: cached.tracks.length,
    candidates: copy.slice(0, count),
  });
}

async function handleBgmSearch(req, res) {
  const read = await readJsonBodyOrReject(req, res);
  if (!read.ok) return;
  const body = read.body;
  const songId = String(body?.song_id ?? '').trim();
  const title = String(body?.title ?? '').trim();
  const artist = String(body?.artist ?? '').trim();
  const mood = String(body?.mood ?? '').trim();
  const query = [title, artist].filter(Boolean).join(' ').trim() || (mood ? `${mood} 纯音乐` : '') || songId;
  if (!query) {
    sendJson(res, 400, { ok: false, error: 'missing_query', message: '需要 song_id、title 或 mood' });
    return;
  }

  const baseUrl = resolveBaseUrl(req);
  const cacheKey = songId ? `id:${songId}` : query.toLowerCase();
  const cached = bgmCache.get(cacheKey);
  if (cached && Date.now() - cached.at < BGM_CACHE_TTL_MS) {
    sendJson(res, 200, { ...cached.payload, cached: true });
    return;
  }

  try {
    const picked = songId
      ? await resolveChkszSongById(songId, title, artist, query)
      : await searchViaChksz(query, title, artist);
    if (!picked) {
      throw new Error(`未搜到可用直链: ${query}`);
    }
    if (bgmCache.size > 100) bgmCache.clear();
    bgmCache.set(cacheKey, { at: Date.now(), payload: picked });
    console.log(
      `${LOG_PREFIX} [BGM · ChKSz] 命中 《${picked.title}》${picked.artist ? ` - ${picked.artist}` : ''} (${picked.source}, 余量: ${picked.quota_free_remaining ?? '?'})`,
    );
    sendJson(res, 200, picked);
  } catch (error) {
    if (!error?.fatal) {
      const localHit = await fallbackLocalBgm(query, baseUrl);
      if (localHit) {
        console.log(`${LOG_PREFIX} [BGM] 上游不可用，已回退本地曲库: ${localHit.title}`);
        sendJson(res, 200, localHit);
        return;
      }
    }
    const status = [401, 402, 403, 429, 503].includes(error?.status) ? error.status : 502;
    // 日志与响应都不透传上游原始错误/查询原文详情
    console.warn(`${LOG_PREFIX} [BGM] 搜歌失败:`, publicErrorMessage(error, '搜歌失败'));
    sendJson(res, status, { ok: false, status, error: 'bgm_search_failed', message: publicErrorMessage(error, '搜歌失败') });
  }
}

/** 把 2~3 张候选图用 ffmpeg 等高(420px)横向拼成 1 张 JPEG（~90KB），只需上传 1 张图，提速 3 倍且方便横向对比 */
async function buildJudgeStripDataUrl(absPaths) {
  try {
    const args = ['-y', '-v', 'error'];
    for (const p of absPaths) args.push('-i', p);
    const scales = absPaths.map((_, i) => `[${i}:v]scale=-2:420[v${i}]`).join(';');
    const stackInputs = absPaths.map((_, i) => `[v${i}]`).join('');
    const filter = `${scales};${stackInputs}hstack=inputs=${absPaths.length}[out]`;
    args.push('-filter_complex', filter, '-map', '[out]', '-q:v', '4', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1');
    const { stdout } = await execFileAsync('ffmpeg', args, {
      encoding: 'buffer',
      maxBuffer: 8 * 1024 * 1024,
      timeout: 8000,
    });
    if (stdout && stdout.length > 1000) {
      return `data:image/jpeg;base64,${stdout.toString('base64')}`;
    }
  } catch (e) {
    console.warn(`${LOG_PREFIX} [视觉裁判] ffmpeg 拼图失败，降级逐张小图:`, e?.message ?? e);
  }
  return null;
}

/** 三机位视觉裁判：通过已配置的多模态服务选出候选。 */
async function handleJudgeShots(req, res) {
  const read = await readJsonBodyOrReject(req, res);
  if (!read.ok) return;
  const body = read.body;
  const subject = String(body?.subject ?? '').trim();
  // 保留原数组长度与空位：下标必须与 camNames 对齐，不能把空项过滤掉后再压缩
  const rawFiles = Array.isArray(body?.filenames) ? body.filenames.map(x => String(x ?? '').trim()) : [];
  const camNames = Array.isArray(body?.cam_names) ? body.cam_names.map(x => String(x ?? '').trim()) : [];

  const validFiles = [];
  // 先收齐有效候选并保留原始下标（含空项占位），再统一判定是否够 2 张：
  // 只有 1 张有效图落在下标 1 时必须退回 1，不能提前按「原始条数不足」返回 0。
  for (let srcIdx = 0; srcIdx < rawFiles.length && validFiles.length < 3; srcIdx++) {
    const fn = rawFiles[srcIdx];
    if (!fn || !/^[A-Za-z0-9._-]+$/.test(fn)) continue;
    const abs = path.resolve(OUT_DIRECTOR_DIR, fn);
    if (!abs.startsWith(OUT_DIRECTOR_DIR + path.sep) || !fs.existsSync(abs)) continue;
    if (!fs.statSync(abs).isFile()) continue;
    validFiles.push({ fn, abs, srcIdx, cam: camNames[srcIdx] ?? '' });
  }
  if (validFiles.length < 2) {
    const winner = validFiles.length === 1 ? validFiles[0].srcIdx : 0;
    sendJson(res, 200, { ok: true, winner, fallback: true, reason: '有效本地图不足 2 张，默认第 1 张' });
    return;
  }

  let apiKey;
  try {
    apiKey = await readLocalImageKey();
  } catch {
    sendJson(res, 200, { ok: true, winner: validFiles[0].srcIdx, fallback: true, reason: '缺少本机密钥，默认第 1 张' });
    return;
  }

  try {
    const tJudge = Date.now();
    const stripUrl = await buildJudgeStripDataUrl(validFiles.map(v => v.abs));
    const labelsText = validFiles
      .map((v, i) => `编号 ${i}（从左到右第 ${i + 1} 格${v.cam ? `，机位: ${v.cam}` : ''}）`)
      .join('；');
    const content = [
      {
        type: 'text',
        text:
          `你是专业动画电影摄影指导与质检裁判。下面${stripUrl ? `这张横向联排图从左到右拼接了 ${validFiles.length} 张` : `有 ${validFiles.length} 张`}同一幕剧情（主题：${subject || '剧情插画'}）的不同机位成图：${labelsText}。\n` +
          `请严格按以下优先级选出唯一最佳 1 张：\n` +
          `1.【一票否决】仔细检查人物双手手指数量、手腕肢体连接、人脸五官对称度与衣服穿帮——凡是多手指、畸形手、肢体错位或人物画串的直接淘汰；\n` +
          `2.【电影感与清透度】在无穿帮的图中，选镜头张力最强、眼神微表演最自然、画风最清透干净的一张。\n` +
          `只输出一行纯 JSON（不要 markdown 代码块）：{"winner": 0到${validFiles.length - 1}的整数, "reason": "15字以内简短理由"}`,
      },
    ];
    if (stripUrl) {
      content.push({ type: 'image_url', image_url: { url: stripUrl } });
    } else {
      for (let i = 0; i < validFiles.length; i++) {
        const label = validFiles[i].cam ? `（机位 ${i}: ${validFiles[i].cam}）` : `（图 ${i}）`;
        content.push({ type: 'text', text: label });
        content.push({ type: 'image_url', image_url: { url: await fileToJudgeJpegDataUrl(validFiles[i].abs) } });
      }
    }

    const modelToUse = String(body?.model || JUDGE_MODEL).trim();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`judge timeout (${modelToUse})`)), 60_000);
    let reply = '';
    let rawChunkCount = 0;
    let firstByteMs = 0;
    try {
      const resp = await fetch(`${IMAGE_API_BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelToUse,
          stream: true,
          messages: [{ role: 'user', content }],
        }),
        signal: ac.signal,
      });
      if (!resp.ok) {
        const errText = await resp.text().catch(() => '');
        const err = new Error(`HTTP ${resp.status} (${modelToUse}): ${redactSecrets(errText).slice(0, 200)}`);
        err.status = resp.status;
        throw err;
      }
      const reader = resp.body?.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!firstByteMs) firstByteMs = Date.now() - tJudge;
          rawChunkCount++;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() ?? '';
          for (const line of lines) {
            const t = line.trim();
            if (!t.startsWith('data:')) continue;
            const payload = t.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const chunk = JSON.parse(payload);
              const delta = chunk?.choices?.[0]?.delta?.content;
              if (typeof delta === 'string') reply += delta;
            } catch {
              /* ignore */
            }
          }
          if (/\{[^{}]*"winner"[^{}]*\}/.test(reply)) {
            void reader.cancel().catch(() => {});
            break;
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
    reply = reply.trim();
    const m = reply.match(/\{[^{}]*"winner"[^{}]*\}/) || reply.match(/\{[\s\S]*\}/);
    if (!m) throw new Error(`模型未返回有效 JSON (chunks=${rawChunkCount}, firstByte=${firstByteMs}ms, reply=${reply.slice(0, 120)})`);
    const parsed = JSON.parse(m[0]);
    const w = Number(parsed?.winner);
    // 模型返回的是“第几张候选”的序号，必须映射回原始下标
    const idx = Number.isInteger(w) && w >= 0 && w < validFiles.length ? w : 0;
    const winner = validFiles[idx].srcIdx;
    const reason = String(parsed?.reason ?? '综合画质与构图最佳').trim().slice(0, 60);
    console.log(
      `${LOG_PREFIX} [视觉裁判] (${modelToUse}) 选出机位 ${winner}/${rawFiles.length} (${validFiles[idx].cam || validFiles[idx].fn}) in ${Date.now() - tJudge}ms (firstByte=${firstByteMs}ms): ${reason}`,
    );
    sendJson(res, 200, { ok: true, winner, reason, model: modelToUse, fallback: false });
  } catch (error) {
    console.warn(`${LOG_PREFIX} [视觉裁判] 降级默认第 1 张:`, publicErrorMessage(error, '裁判失败'));
    sendJson(res, 200, { ok: true, winner: validFiles[0].srcIdx, fallback: true, reason: '自动精选首位' });
  }
}

/** 将候选图缩放到 512px 宽 JPEG 再发给视觉裁判，单张 ~35KB，避免多张原图 PNG 拖慢或超时 */
async function fileToJudgeJpegDataUrl(absPath) {
  try {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-y', '-v', 'error', '-i', absPath, '-vf', 'scale=512:-1', '-q:v', '5', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 5 * 1024 * 1024, timeout: 6000 },
    );
    if (stdout && stdout.length > 500) {
      return `data:image/jpeg;base64,${stdout.toString('base64')}`;
    }
  } catch {
    /* ffmpeg 不可用时降级原图 */
  }
  return fileToDataUrl(absPath);
}

/** 只读提取本机配音室已配置的豆包 TTS 凭据（绝不打印、绝不返回前端） */
async function readDoubaoCreds() {
  if (process.env.DOUBAO_TTS_API_KEY) {
    return {
      apiKey: process.env.DOUBAO_TTS_API_KEY.trim(),
      resourceId: (process.env.DOUBAO_TTS_RESOURCE_ID || 'seed-tts-2.0').trim(),
    };
  }
  if (process.env.DOUBAO_TTS_APP_ID && process.env.DOUBAO_TTS_ACCESS_KEY) {
    return {
      appId: process.env.DOUBAO_TTS_APP_ID.trim(),
      accessKey: process.env.DOUBAO_TTS_ACCESS_KEY.trim(),
      resourceId: (process.env.DOUBAO_TTS_RESOURCE_ID || 'seed-tts-2.0').trim(),
    };
  }
  try {
    if (!ST_VOICE_SETTINGS) return null;
    const raw = await fsp.readFile(ST_VOICE_SETTINGS, 'utf8');
    const d = JSON.parse(raw);
    const scripts = d?.extension_settings?.tavern_helper?.script?.scripts || [];
    let found = null;
    const walk = nodes => {
      for (const n of nodes || []) {
        if (!n || typeof n !== 'object') continue;
        if (String(n.name || '').includes('配音室')) {
          const profiles = n.data?.profiles || [];
          const dbNew = profiles.find(p => p && p.type === 'doubao' && p.apiKey);
          if (dbNew) {
            found = {
              apiKey: String(dbNew.apiKey).trim(),
              resourceId: String(dbNew.resourceId || 'seed-tts-2.0').trim(),
            };
          } else {
            const dbOld = profiles.find(p => p && p.type === 'doubao' && p.appId && p.accessKey);
            if (dbOld) {
              found = {
                appId: String(dbOld.appId).trim(),
                accessKey: String(dbOld.accessKey).trim(),
                resourceId: String(dbOld.resourceId || 'seed-tts-2.0').trim(),
              };
            }
          }
        }
        if (Array.isArray(n.scripts)) walk(n.scripts);
      }
    };
    walk(scripts);
    return found;
  } catch {
    return null;
  }
}

async function resolveVoiceForCharacter(character) {
  let lib = { default_voice_id: 'ICL_uranus_zh_male_chenwenyouya_tob', characters: [] };
  try {
    lib = JSON.parse(await fsp.readFile(VOICES_JSON, 'utf8'));
  } catch {
    /* ignore */
  }
  const q = String(character || '').trim().toLowerCase();
  const hit = (lib.characters || []).find(
    c => c.id?.toLowerCase() === q || (Array.isArray(c.names) && c.names.some(n => String(n).toLowerCase() === q)),
  );
  return {
    voiceId: hit?.voice_id || lib.default_voice_id || 'ICL_uranus_zh_male_chenwenyouya_tob',
    characterId: hit?.id || q || 'default',
  };
}

/** POST /api/tts: 角色短台词语音提示音（豆包 seed-tts-2.0，<1s 极速合成 MP3） */
async function handleTtsSpeak(req, res) {
  const startedAt = Date.now();
  const read = await readJsonBodyOrReject(req, res);
  if (!read.ok) return;
  const body = read.body;
  const line = String(body?.line ?? body?.text ?? '').trim().slice(0, 80);
  const character = String(body?.character ?? '').trim();
  const floorNum = Number.isFinite(Number(body?.floor)) ? Number(body.floor) : 0;
  const swipeNum = Number.isFinite(Number(body?.swipe)) ? Number(body.swipe) : 0;
  if (!line) {
    sendJson(res, 400, { ok: false, error: 'missing_line', message: '缺少 line' });
    return;
  }

  const creds = await readDoubaoCreds();
  if (!creds) {
    sendJson(res, 500, { ok: false, error: 'missing_tts_creds', message: '未找到本机豆包 TTS 配置' });
    return;
  }

  const { voiceId, characterId } = await resolveVoiceForCharacter(character);
  try {
    const requestId = crypto.randomUUID();
    const reqHeaders = creds.apiKey
      ? {
          'X-Api-Key': creds.apiKey,
          'X-Api-Resource-Id': creds.resourceId,
          'X-Api-Request-Id': requestId,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        }
      : {
          'X-Api-App-Id': creds.appId,
          'X-Api-Access-Key': creds.accessKey,
          'X-Api-Resource-Id': creds.resourceId,
          'Content-Type': 'application/json',
        };
    const resp = await fetch('https://openspeech.bytedance.com/api/v3/tts/unidirectional', {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({
        user: { uid: 'ganggang-director' },
        req_params: {
          text: line,
          speaker: voiceId,
          audio_params: { format: 'mp3', sample_rate: 24000 },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const raw = await resp.text();
    if (!resp.ok) throw Object.assign(new Error(`豆包 TTS 返回 HTTP ${resp.status}`), { status: resp.status });
    const chunks = [];
    let apiErr = '';
    for (const row of raw.split(/\r?\n/)) {
      const t = row.trim();
      if (!t || !t.startsWith('{')) continue;
      try {
        const obj = JSON.parse(t);
        if (typeof obj?.data === 'string' && obj.data.length) {
          chunks.push(Buffer.from(obj.data, 'base64'));
        } else if (Number.isFinite(Number(obj?.code)) && Number(obj.code) !== 0 && Number(obj.code) !== 20000000) {
          apiErr = `code=${obj.code} ${String(obj.message || obj.msg || '').slice(0, 120)}`;
        }
      } catch {
        /* 忽略非 JSON 行 */
      }
    }
    if (!chunks.length) throw new Error(apiErr ? `豆包 TTS 失败 (${apiErr})` : '豆包 TTS 未返回音频数据');
    const mp3Buf = Buffer.concat(chunks);
    await fsp.mkdir(OUT_TTS_DIR, { recursive: true });
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    // 同楼同 swipe 可在同一秒产生多句台词；每条已返回的 URL 都必须始终指向最初的音频。
    const filename = `${stamp}_f${floorNum}_s${swipeNum}_${requestId}.mp3`;
    await fsp.writeFile(path.join(OUT_TTS_DIR, filename), mp3Buf, { flag: 'wx' });
    // 回环 + 无 Origin（tests/director-regression/tts.mjs 直接 fetch）也必须拿到绝对地址
    const audioUrl = `${resolveBaseUrl(req)}/out/director/tts/${encodeURIComponent(filename)}`;
    const elapsedMs = Date.now() - startedAt;
    console.log(`${LOG_PREFIX} [TTS] ${characterId} → ${filename} (${(mp3Buf.length / 1024).toFixed(0)}KB, ${elapsedMs}ms)`);
    sendJson(res, 200, { ok: true, audio_url: audioUrl, filename, voice: voiceId, character: characterId, elapsed_ms: elapsedMs });
  } catch (error) {
    console.warn(`${LOG_PREFIX} [TTS] 合成失败:`, publicErrorMessage(error, '合成失败'));
    sendJson(res, 502, { ok: false, error: 'tts_failed', message: publicErrorMessage(error, '语音合成失败') });
  }
}

/** 转发到显式配置的导演桥；没有配置时不发网络请求。 */
async function handleBridgeProxy(req, res) {
  if (!BRIDGE_UPSTREAM) {
    sendJson(res, 503, { ok: false, error: 'bridge_not_configured' });
    return;
  }
  let rawBody = '';
  try {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 8 * 1024 * 1024) {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' });
        return;
      }
      chunks.push(chunk);
    }
    rawBody = Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    sendJson(res, 400, { ok: false, error: 'invalid_body', message: publicErrorMessage(error, '请求体读取失败') });
    return;
  }

  try {
    const up = await fetch(BRIDGE_UPSTREAM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody,
      signal: AbortSignal.timeout(180_000),
    });
    const text = await up.text();
    const buf = Buffer.from(text, 'utf8');
    res.writeHead(
      up.status,
      baseHeaders({
        'Content-Type': up.headers.get('content-type') || 'application/json; charset=utf-8',
        'Content-Length': buf.length,
      }),
    );
    res.end(buf);
  } catch (error) {
    console.error(`${LOG_PREFIX} [bridge] 转发失败:`, publicErrorMessage(error, '导演桥转发失败'));
    sendJson(res, 502, { ok: false, error: 'bridge_proxy_failed', message: publicErrorMessage(error, '导演桥转发失败') });
  }
}

// ---------------------------------------------------------------------------
// 付费请求并发与频率限制（3 机位 + 17 项门禁也要留余量；结束时务必释放）
// ---------------------------------------------------------------------------

const EXPENSIVE_LIMITS = {
  '/api/bridge': { concurrency: 8, perMinute: 60 },
  '/api/generate-image': { concurrency: 6, perMinute: 40 },
  '/api/judge-shots': { concurrency: 4, perMinute: 40 },
  '/api/tts': { concurrency: 8, perMinute: 120 },
  '/api/sakuga-palette': { concurrency: 2, perMinute: 20 },
  '/api/bgm-search': { concurrency: 4, perMinute: 40 },
  '/api/bgm-candidates': { concurrency: 4, perMinute: 60 },
};
const rateState = new Map(); // pathname -> { inFlight, hits: number[] }

function rateGate(pathname) {
  const limits = EXPENSIVE_LIMITS[pathname];
  if (!limits) return { ok: true, release: () => {} };
  let state = rateState.get(pathname);
  if (!state) {
    state = { inFlight: 0, hits: [] };
    rateState.set(pathname, state);
  }
  const now = Date.now();
  state.hits = state.hits.filter(t => now - t < 60_000);
  if (state.inFlight >= limits.concurrency) return { ok: false, status: 429, error: 'too_many_in_flight' };
  if (state.hits.length >= limits.perMinute) return { ok: false, status: 429, error: 'rate_limited' };
  state.inFlight++;
  state.hits.push(now);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    state.inFlight = Math.max(0, state.inFlight - 1);
  };
  // 连接异常中断也要释放 in-flight
  return { ok: true, release };
}

// ---------------------------------------------------------------------------
// 色卡库保存：进程内串行 + 完整校验 + 同目录临时文件 rename
// ---------------------------------------------------------------------------

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;
const PALETTE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PALETTE_COLORS = 12;
const MIN_PALETTE_COLORS = 3;

function normalizePaletteEntry(item) {
  const id = String(item?.id ?? '').trim();
  if (!PALETTE_ID_RE.test(id)) return { error: 'id 只允许 1-64 位字母数字下划线或短横线' };
  const rawHex = Array.isArray(item?.hex_colors) ? item.hex_colors : [];
  const hex = rawHex.map(x => String(x ?? '').trim().toUpperCase()).filter(Boolean);
  if (hex.length < MIN_PALETTE_COLORS) return { error: `hex_colors 至少 ${MIN_PALETTE_COLORS} 个` };
  if (hex.length > MAX_PALETTE_COLORS) return { error: `hex_colors 最多 ${MAX_PALETTE_COLORS} 个` };
  if (!hex.every(h => HEX_RE.test(h))) return { error: 'hex_colors 必须是 #RRGGBB' };
  const name = String(item?.name ?? id).trim();
  if (!name || name.length > 80) return { error: 'name 长度需在 1-80 之间' };
  const moods = (Array.isArray(item?.moods) ? item.moods : [])
    .map(x => String(x ?? '').trim())
    .filter(Boolean);
  if (moods.length > 20) return { error: 'moods 最多 20 个' };
  if (moods.some(m => m.length > 24)) return { error: 'moods 单项最长 24 字' };
  const styleNote = String(item?.style_note ?? '').trim();
  if (styleNote.length > 400) return { error: 'style_note 最长 400 字' };
  const provenance =
    item?.provenance && typeof item.provenance === 'object' && !Array.isArray(item.provenance)
      ? item.provenance
      : { source: 'user_saved' };
  if (JSON.stringify(provenance).length > 4000) return { error: 'provenance 过大' };
  return { entry: { id, name, moods, hex_colors: hex, style_note: styleNote, provenance } };
}

let palettesSaveChain = Promise.resolve();

/** 串行化：进程内同一时刻只有一个读改写 */
function withPalettesLock(task) {
  const run = palettesSaveChain.then(task, task);
  palettesSaveChain = run.catch(() => {});
  return run;
}

/** 同目录临时文件写入后 rename 替换，失败必清临时文件 */
async function writeFileAtomic(targetPath, data) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${crypto.randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tmpPath, data, { encoding: 'utf8', flag: 'wx' });
    await fsp.rename(tmpPath, targetPath);
  } catch (error) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function handlePalettesSave(req, res, body) {
  const normalized = normalizePaletteEntry(body);
  if (normalized.error) {
    sendJson(res, 400, { ok: false, error: 'bad_palette', message: normalized.error });
    return;
  }
  const entry = normalized.entry;
  await withPalettesLock(async () => {
    try {
      let lib;
      let raw;
      try {
        raw = await fsp.readFile(PALETTES_JSON, 'utf8');
      } catch (error) {
        // 只有「文件不存在」才允许建新库；其它 I/O 错误一律失败，绝不拿空库覆盖
        if (error?.code !== 'ENOENT') {
          console.error(`${LOG_PREFIX} [色卡] 读取色卡库失败:`, publicErrorMessage(error, '读取失败'));
          sendJson(res, 500, { ok: false, error: 'palettes_read_failed', message: '读取色卡库失败，已放弃保存' });
          return;
        }
      }
      if (raw !== undefined) {
        try {
          lib = JSON.parse(raw);
        } catch (error) {
          // 已有文件但内容损坏：必须失败，绝不能用空库把它盖掉
          console.error(`${LOG_PREFIX} [色卡] 色卡库内容损坏:`, publicErrorMessage(error, '解析失败'));
          sendJson(res, 500, { ok: false, error: 'palettes_read_failed', message: '色卡库内容损坏，已放弃保存以免覆盖' });
          return;
        }
        // palettes 缺失或不是数组也属于结构损坏：绝不回落空数组覆盖原文件
        if (!lib || typeof lib !== 'object' || Array.isArray(lib) || !Array.isArray(lib.palettes)) {
          console.error(`${LOG_PREFIX} [色卡] 色卡库结构异常, 已放弃保存`);
          sendJson(res, 500, { ok: false, error: 'palettes_read_failed', message: '色卡库结构异常，已放弃保存以免覆盖' });
          return;
        }
      } else {
        lib = { version: 1, palettes: [] };
      }
      const list = lib.palettes;
      const idx = list.findIndex(p => p?.id === entry.id);
      // 严格上限：已满 200 套时只允许更新既有条目，绝不写入第 201 套
      if (idx < 0 && list.length >= 200) {
        sendJson(res, 400, { ok: false, error: 'palette_library_full', message: '色卡库已满（上限 200 套）' });
        return;
      }
      if (idx >= 0) list[idx] = entry;
      else list.push(entry);
      lib.palettes = list;
      lib.updated_at = new Date().toISOString().slice(0, 10);
      await writeFileAtomic(PALETTES_JSON, JSON.stringify(lib, null, 2) + '\n');
      console.log(`${LOG_PREFIX} [色卡] 已保存 ${entry.id}（共 ${list.length} 套）`);
      sendJson(res, 200, { ok: true, count: list.length, saved: entry });
    } catch (error) {
      console.error(`${LOG_PREFIX} [色卡] 保存失败:`, publicErrorMessage(error, '保存失败'));
      sendJson(res, 500, { ok: false, error: 'palettes_save_failed', message: publicErrorMessage(error, '保存色卡失败') });
    }
  });
}

/** 图片型只读资源（浏览器 <img>/<audio> 直接加载，不带自定义头） */
const READABLE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const READABLE_AUDIO_EXTS = new Set(['.mp3', '.ogg', '.wav', '.m4a']);

async function serveReadableMedia(req, res, rootDir, relPath, exts) {
  const real = await resolveRealInside(rootDir, relPath);
  if (!real) {
    sendText(res, 404, '404 该路径不对外');
    return;
  }
  if (!exts.has(path.extname(real).toLowerCase())) {
    sendText(res, 404, '404 该类型不对外');
    return;
  }
  if (isDenied(real, rootDir)) {
    sendText(res, 404, '404 该路径不对外');
    return;
  }
  await serveFile(req, res, real);
}

async function handle(req, res) {
  const trusted = isTrustedRequest(req);
  const origin = String(req.headers?.origin || '')
    .trim()
    .replace(/\/+$/, '');
  /** 只在来源受信任时回显 ACAO，否则一律不给跨源头 */
  const corsOrigin = trusted && origin ? origin : null;
  if (corsOrigin) res.setHeader('Access-Control-Allow-Origin', corsOrigin);

  if (req.method === 'OPTIONS') {
    if (!trusted) {
      sendText(res, 403, '403 来源不受信任');
      return;
    }
    res.writeHead(204, baseHeaders(corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {}));
    res.end();
    return;
  }

  if (!trusted) {
    sendText(res, 403, '403 来源不受信任');
    return;
  }

  const rawUrl = req.url || '/';
  const queryAt = rawUrl.indexOf('?');
  const pathname = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);
  const queryStr = queryAt === -1 ? '' : rawUrl.slice(queryAt + 1);

  const isApi = pathname === '/api' || pathname.startsWith('/api/');
  // token 只认请求头，绝不做 URL 参数；/api/ 全部要求，OPTIONS 已在上面单独放行
  if (DIRECTOR_TOKEN && isApi) {
    const provided = req.headers['x-director-token'];
    if (!safeEqual(Array.isArray(provided) ? provided[0] : provided, DIRECTOR_TOKEN)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized', message: '缺少或错误的 X-Director-Token' });
      return;
    }
  }

  if (isApi) {
    const gate = rateGate(pathname);
    if (!gate.ok) {
      sendJson(res, gate.status, { ok: false, error: gate.error, message: '并发或频率超限，请稍后重试' });
      return;
    }
    res.on('close', gate.release);
    res.on('finish', gate.release);
    try {
      await handleApi(req, res, pathname, queryStr, corsOrigin);
    } finally {
      gate.release();
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, '405 只支持 GET / HEAD / POST(/api/...)');
    return;
  }

  await handleStatic(req, res, pathname);
}

async function handleApi(req, res, pathname, queryStr, corsOrigin) {
  const extra = corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin } : {};

  if (req.method === 'POST' && pathname === '/api/bridge') {
    await handleBridgeProxy(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/generate-image') {
    const params = new URLSearchParams(queryStr);
    const isDryQuery = params.get('dry') === '1' || params.get('dry') === 'true';
    if (!isDryQuery && (!IMAGE_API_BASE || !IMAGE_MODEL)) {
      sendJson(res, 503, { ok: false, error: 'image_service_not_configured' });
      return;
    }
    await handleGenerateImage(req, res, isDryQuery);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/judge-shots') {
    if (!IMAGE_API_BASE || !JUDGE_MODEL) {
      sendJson(res, 503, { ok: false, error: 'judge_service_not_configured' });
      return;
    }
    await handleJudgeShots(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/sakuga-palette') {
    await handleSakugaPalette(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/bgm-search') {
    await handleBgmSearch(req, res);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/tts') {
    await handleTtsSpeak(req, res);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/bgm-candidates') {
    await handleBgmCandidates(req, res, queryStr);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/poses') {
    await handlePosesQuery(req, res, queryStr);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/palettes') {
    try {
      const lib = JSON.parse(await fsp.readFile(PALETTES_JSON, 'utf8'));
      sendJson(res, 200, { ok: true, count: (lib.palettes || []).length, ...lib }, extra);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: 'palettes_read_failed', message: publicErrorMessage(error, '读取色卡库失败') });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/palettes/save') {
    const read = await readJsonBodyOrReject(req, res);
    if (!read.ok) return;
    await handlePalettesSave(req, res, read.body);
    return;
  }

  sendText(res, 404, '404 该接口不对外');
}

async function handleStatic(req, res, pathname) {
  // —— /assets/ 探针（保留）
  if (pathname === '/assets' || pathname === '/assets/') {
    sendJson(res, 200, {
      ok: true,
      endpoints: ['/assets/wardrobe.json', '/assets/characters.json', '/assets/img/outfits/<file>.jpg', '/assets/img/characters/<角色>/四视图.png'],
    });
    return;
  }

  // —— 动态素材目录：必须在通用 /assets/img/ 分支之前处理
  if (pathname === '/assets/wardrobe.json' || pathname === '/assets/characters.json') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(res, 405, '405 只支持 GET / HEAD');
      return;
    }
    const baseUrl = resolveBaseUrl(req);
    if (pathname === '/assets/wardrobe.json') {
      try {
        const payload = await readCachedCsvJson(WARDROBE_CSV, buildWardrobe);
        sendJson(res, 200, { ...payload, image_base: `${baseUrl}/assets/img/outfits/` });
      } catch (error) {
        console.error(`${LOG_PREFIX} 衣柜目录生成失败:`, publicErrorMessage(error, '读取失败'));
        sendJson(res, 500, { error: 'wardrobe_csv_failed', message: publicErrorMessage(error, '衣柜目录生成失败') });
      }
      return;
    }
    try {
      const payload = await readCachedCsvJson(CHARACTERS_CSV, buildCharacters);
      sendJson(res, 200, { ...payload, image_base: `${baseUrl}/assets/img/characters/` });
    } catch (error) {
      console.error(`${LOG_PREFIX} 角色库目录生成失败:`, publicErrorMessage(error, '读取失败'));
      sendJson(res, 500, { error: 'characters_csv_failed', message: publicErrorMessage(error, '角色库目录生成失败') });
    }
    return;
  }

  // —— /assets/img/ 图片（只读，已上传图库不受影响；realpath 杜绝联接越界）
  // 只接受 /assets/img/ 前缀；IMG_ROOT 本身已是 ASSETS_ROOT/img，所以要把这段前缀截掉再解析，否则会多一层 img。
  if (pathname.startsWith('/assets/img/')) {
    const rel = pathname.slice('/assets/img'.length) || '/';
    const target = resolveSafe(IMG_ROOT, rel);
    if (!target) {
      sendText(res, 400, '400 非法路径');
      return;
    }
    const relParts = path.relative(IMG_ROOT, target).split(path.sep);
    if (relParts.some(part => part.startsWith('.') || part.toUpperCase() === 'HANDOFF.MD')) {
      sendText(res, 404, '404 该路径不对外');
      return;
    }
    await serveReadableMedia(req, res, IMG_ROOT, rel, READABLE_IMAGE_EXTS);
    return;
  }

  // —— 其余 /assets/* 一律不对外
  if (pathname.startsWith('/assets/')) {
    sendText(res, 404, '404 该路径不对外');
    return;
  }

  // —— 出图（只读图片）
  if (pathname === '/out/director' || pathname === '/out/director/') {
    sendText(res, 404, '404 该路径不对外');
    return;
  }
  if (pathname.startsWith('/out/director/tts/')) {
    await serveReadableMedia(req, res, OUT_TTS_DIR, pathname.slice('/out/director/tts'.length), READABLE_AUDIO_EXTS);
    return;
  }
  if (pathname.startsWith('/out/director/')) {
    await serveReadableMedia(req, res, OUT_DIRECTOR_DIR, pathname.slice('/out/director'.length), READABLE_IMAGE_EXTS);
    return;
  }
  if (pathname.startsWith('/out/bgm/')) {
    await serveReadableMedia(req, res, OUT_BGM_DIR, pathname.slice('/out/bgm'.length), READABLE_AUDIO_EXTS);
    return;
  }
  if (pathname === '/out' || pathname === '/out/' || pathname.startsWith('/out/')) {
    sendText(res, 404, '404 该路径不对外');
    return;
  }

  // —— 酒馆脚本：只发布这一个精确文件
  let decodedPath = '';
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendText(res, 400, '400 非法路径');
    return;
  }
  if (decodedPath === RELEASE_URL_PATH) {
    await serveFile(req, res, RELEASE_JS);
    return;
  }

  sendText(res, 404, '404 该路径不对外');
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

function preflight() {
  const problems = [];
  if (!fs.existsSync(WORKSPACE)) problems.push(`仓库根不存在：${WORKSPACE}`);
  if (!fs.existsSync(path.join(WORKSPACE, 'dist', '导演台', 'index.js'))) {
    problems.push('没找到 dist\\导演台\\index.js —— 请先在仓库根跑 pnpm build（酒馆脚本靠它加载）');
  }
  if (!fs.existsSync(ASSETS_ROOT)) problems.push(`素材目录不存在：${ASSETS_ROOT}（可用 DIRECTOR_ASSETS_DIR 指定）`);
  for (const csv of [WARDROBE_CSV, CHARACTERS_CSV]) {
    if (!fs.existsSync(csv)) problems.push(`缺少目录文件：${csv}`);
  }
  return problems;
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    console.error(`${LOG_PREFIX} 未处理的错误:`, publicErrorMessage(error, '未处理的错误'));
    if (!res.headersSent) sendText(res, 500, '500 服务内部错误');
    else res.destroy(error);
  });
});

server.on('error', async error => {
  if (error.code !== 'EADDRINUSE') {
    console.error(`${LOG_PREFIX} 启动失败:`, error);
    process.exit(1);
    return;
  }

  // 端口被占：先判断是不是"另一个自己在跑"。是的话没什么可慌的，直接用就行。
  let alreadyOurs = false;
  try {
    const probe = await fetch(`http://127.0.0.1:${PORT}/assets/`, { signal: AbortSignal.timeout(1500) });
    const body = await probe.json();
    alreadyOurs = Boolean(body && body.ok === true && Array.isArray(body.endpoints));
  } catch {
    alreadyOurs = false;
  }

  if (alreadyOurs) {
    console.log(`${LOG_PREFIX} 服务已经在 ${PORT} 端口跑着了，不用再开一个。`);
    console.log(`${LOG_PREFIX} 直接用：http://localhost:${PORT}/dist/导演台/index.js`);
    process.exit(0);
    return;
  }

  console.error(`${LOG_PREFIX} 端口 ${PORT} 被别的程序占用了（不是本服务）。`);
  console.error(`${LOG_PREFIX} 要么关掉它，要么换个端口：set PORT=5501 && node 工具\\本地服务.mjs`);
  process.exit(1);
});

// ---------------------------------------------------------------------------
// 启动：非回环监听必须有 token + 显式允许来源，否则拒绝启动
// ---------------------------------------------------------------------------

const exposureProblems = [];
if (NON_LOOPBACK_LISTEN) {
  if (!DIRECTOR_TOKEN) exposureProblems.push('非回环监听必须设置 DIRECTOR_TOKEN（否则局域网任意页面可驱动付费出图/语音）');
  if (!EXTRA_ALLOWED_ORIGINS.length) exposureProblems.push('非回环监听必须用 DIRECTOR_ALLOWED_ORIGINS 显式登记酒馆来源');
}
if (exposureProblems.length) {
  console.error(`${LOG_PREFIX} 拒绝启动：暴露面配置不完整（监听 ${HOST}:${PORT}）`);
  exposureProblems.forEach(p => console.error('  - ' + p));
  console.error(`${LOG_PREFIX} 仅本机使用时请把 HOST 保持为 127.0.0.1（默认值）。`);
  process.exit(1);
}

const problems = preflight();
if (problems.length) {
  console.error(`${LOG_PREFIX} 启动前检查发现问题：`);
  problems.forEach(p => console.error('  - ' + p));
  console.error(`${LOG_PREFIX} 仍然尝试启动（缺文件时对应 URL 会 404）。`);
}

server.listen(PORT, HOST, () => {
  const base = `http://localhost:${PORT}`;
  console.log('');
  console.log(`${LOG_PREFIX} 已启动，监听 ${HOST}:${PORT}`);
  console.log(`  酒馆脚本    ${base}/dist/导演台/index.js`);
  console.log(`  素材（只读） ${base}/assets/img/  → ${IMG_ROOT}`);
  console.log(`  出图（只读） ${base}/out/director/`);
  console.log(`  语音（只读） ${base}/out/director/tts/`);
  console.log(`  配乐（只读） ${base}/out/bgm/`);
  console.log(`  衣柜目录    ${base}/assets/wardrobe.json`);
  console.log(`  角色库目录  ${base}/assets/characters.json`);
  console.log(`  受信任来源  ${[...ALLOWED_ORIGINS].join(', ')}`);
  console.log(`  访问令牌    ${DIRECTOR_TOKEN ? '已启用 (X-Director-Token)' : '未启用（仅回环）'}`);
  console.log(`  远程色卡    ${PALETTE_REMOTE_ENABLED ? '已开启' : '未开启（只用本地色卡库 + 兜底）'}`);
  console.log('');
  console.log(`${LOG_PREFIX} 这个窗口要一直开着；关掉它，酒馆里就取不到脚本和素材了。按 Ctrl+C 停止。`);
  console.log('');
});