#!/usr/bin/env node
/**
 * 嘎嘎导演台 · 本地素材服务（零依赖，只用 Node 内置模块）
 *
 * 一个端口（默认 5500）同时提供两棵树：
 *   /         → E:\ganggang-director        （酒馆脚本 dist、文档、源码；酒馆助手从这里加载 dist/导演台/index.js）
 *   /assets/  → E:\gabby-image-assets        （只读：衣柜/角色库图片 + 两份 catalog 派生的 JSON）
 *
 * 另外两个动态端点（读 CSV 现算，按 mtime + size 缓存）：
 *   /assets/wardrobe.json    衣柜目录（count = 641）
 *   /assets/characters.json  角色库目录（count = 9）
 *
 * 用法：
 *   node 工具\本地服务.mjs            # 默认 5500
 *   PORT=5501 node 工具\本地服务.mjs  # 换端口（Windows: set PORT=5501 && node ...）
 *
 * 环境变量：
 *   PORT              默认 5500
 *   HOST              默认 127.0.0.1（要让别的机器/手机访问改成 0.0.0.0）
 *   GABBY_ASSETS_DIR  默认 E:\gabby-image-assets
 *
 * 约束：本服务对 /assets/ 严格只读，不写 E:\gabby-image-assets 里任何文件。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** 仓库根 = 本文件所在目录（工具/）的上一级 */
const WORKSPACE = path.resolve(HERE, '..');
const ASSETS_ROOT = path.resolve(process.env.GABBY_ASSETS_DIR || 'E:\\gabby-image-assets');

const PORT = Number(process.env.PORT || 5500);
const HOST = process.env.HOST || '127.0.0.1';

const WARDROBE_CSV = path.join(ASSETS_ROOT, 'skills', '衣柜', 'references', 'catalog.csv');
const CHARACTERS_CSV = path.join(ASSETS_ROOT, 'skills', '角色库', 'references', 'catalog.csv');

const OUT_FIT_BASE = `http://localhost:${PORT}/assets/img/outfits/`;
const CHAR_BASE = `http://localhost:${PORT}/assets/img/characters/`;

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

/** 所有响应统一带这两条头（酒馆助手 iframe 与本地页面都要跨源取） */
function baseHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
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

/** 只给静态树用的黑名单：不把 .git 之类的东西端出去 */
function isDenied(target, rootDir) {
  const rel = path.relative(rootDir, target).split(path.sep);
  return rel.some(part => part === '.git' || part === '.workbuddy' || part === '.agents');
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

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------

async function serveFile(req, res, filePath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    sendText(res, 404, `404 找不到：${path.basename(filePath)}`);
    return;
  }
  if (stat.isDirectory()) {
    const indexFile = path.join(filePath, 'index.html');
    try {
      const indexStat = await fsp.stat(indexFile);
      if (indexStat.isFile()) return serveFile(req, res, indexFile);
    } catch {
      /* 没有 index.html */
    }
    sendText(res, 404, '404 这是一个目录，且没有 index.html');
    return;
  }
  if (!stat.isFile()) {
    sendText(res, 404, '404 不是普通文件');
    return;
  }

  const headers = baseHeaders({
    'Content-Type': mimeOf(filePath),
    'Content-Length': stat.size,
    'Last-Modified': new Date(stat.mtimeMs).toUTCString(),
  });
  if (req.method === 'HEAD') {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath);
  stream.on('error', error => {
    console.error(`${LOG_PREFIX} 读文件失败 ${filePath}:`, error.message);
    res.destroy(error);
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handle(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, baseHeaders());
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, '405 只支持 GET / HEAD');
    return;
  }

  const rawUrl = req.url || '/';
  const queryAt = rawUrl.indexOf('?');
  const pathname = queryAt === -1 ? rawUrl : rawUrl.slice(0, queryAt);

  // —— 动态端点（必须在 /assets/ 静态之前）
  if (pathname === '/assets/wardrobe.json') {
    try {
      sendJson(res, 200, await readCachedCsvJson(WARDROBE_CSV, buildWardrobe));
    } catch (error) {
      console.error(`${LOG_PREFIX} 衣柜目录生成失败:`, error);
      sendJson(res, 500, { error: 'wardrobe_csv_failed', message: String(error?.message ?? error) });
    }
    return;
  }
  if (pathname === '/assets/characters.json') {
    try {
      sendJson(res, 200, await readCachedCsvJson(CHARACTERS_CSV, buildCharacters));
    } catch (error) {
      console.error(`${LOG_PREFIX} 角色库目录生成失败:`, error);
      sendJson(res, 500, { error: 'characters_csv_failed', message: String(error?.message ?? error) });
    }
    return;
  }

  // —— /assets/ 只读静态树
  if (pathname === '/assets' || pathname.startsWith('/assets/')) {
    const rel = pathname.slice('/assets'.length) || '/';
    if (rel === '/' || rel === '') {
      // 给个人眼看的落地页，免得用户以为 404 是坏了
      sendJson(res, 200, {
        ok: true,
        assets_root: ASSETS_ROOT,
        endpoints: ['/assets/wardrobe.json', '/assets/characters.json', '/assets/img/outfits/<file>.jpg', '/assets/img/characters/<角色>/四视图.png'],
      });
      return;
    }
    const target = resolveSafe(ASSETS_ROOT, rel);
    if (!target) {
      sendText(res, 400, '400 非法路径');
      return;
    }
    await serveFile(req, res, target);
    return;
  }

  // —— 其余全部挂仓库根（酒馆脚本走这里）
  const target = resolveSafe(WORKSPACE, pathname);
  if (!target) {
    sendText(res, 400, '400 非法路径');
    return;
  }
  if (isDenied(target, WORKSPACE)) {
    sendText(res, 404, '404 该路径不对外');
    return;
  }
  await serveFile(req, res, target);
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
  if (!fs.existsSync(ASSETS_ROOT)) problems.push(`素材目录不存在：${ASSETS_ROOT}（可用 GABBY_ASSETS_DIR 指定）`);
  for (const csv of [WARDROBE_CSV, CHARACTERS_CSV]) {
    if (!fs.existsSync(csv)) problems.push(`缺少目录文件：${csv}`);
  }
  return problems;
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    console.error(`${LOG_PREFIX} 未处理的错误:`, error);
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
  console.log(`  仓库根      ${base}/            → ${WORKSPACE}`);
  console.log(`  素材（只读） ${base}/assets/      → ${ASSETS_ROOT}`);
  console.log(`  酒馆脚本    ${base}/dist/导演台/index.js`);
  console.log(`  衣柜目录    ${base}/assets/wardrobe.json`);
  console.log(`  角色库目录  ${base}/assets/characters.json`);
  console.log('');
  console.log(`${LOG_PREFIX} 这个窗口要一直开着；关掉它，酒馆里就取不到脚本和素材了。按 Ctrl+C 停止。`);
  console.log('');
});