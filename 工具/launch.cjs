#!/usr/bin/env node
/**
 * 导演台双入口共享的运行时加载器（零依赖 CommonJS，供 cmd 与 ps1 复用）：
 *   node 工具/launch.cjs service       → 读 工具/.env.local 后启动 工具/本地服务.mjs
 *   node 工具/launch.cjs env [--json|--shell] → 只打印监听口径摘要与告警（不含任何配置值）
 *   node 工具/launch.cjs --self-test   → 用内置样例自检解析规则与监听地址缺省值（不读写真实配置）
 *
 * 解析规则：优先 Node 内置 util.parseEnv（自带 UTF-8 BOM 剥离、引号、注释、值内含 = 与空格）；
 * 内置不可用或抛错时回落到本文件的分词实现，保证 .env.local 写成什么样都不会半个变量都没加载。
 * 键值只进子进程环境，绝不打印到 stdout，也绝不落到任何生成文件里。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const HERE = __dirname; // 工具/
const ENV_FILE = path.join(HERE, '.env.local');
const SERVICE_MJS = path.join(HERE, '本地服务.mjs');
const LOOPBACK = '127.0.0.1';

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

/** 兜底分词：逐行找首个 =，两端的成对引号剥掉，之后原样保留（含 #、!、%、空格、内层 =） */
function parseEnvFallback(text) {
  const out = {};
  let body = String(text ?? '');
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1);
  for (const raw of body.split(/\r\n|\n|\r/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    let key = line.slice(0, idx).trim();
    if (key.startsWith('export ')) key = key.slice('export '.length).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(idx + 1).trim();
    const quoted = value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0];
    if (quoted) value = value.slice(1, -1);
    else {
      // 未加引号时允许行尾注释：仅当 # 前面是空白
      const hash = value.search(/\s#/);
      if (hash >= 0) value = value.slice(0, hash).trimEnd();
    }
    out[key] = value;
  }
  return out;
}

/** 解析 .env 文本 → 普通对象（同名后者覆盖前者，与 Node 内置一致） */
function parseEnvText(text) {
  let parsed = null;
  try {
    const { parseEnv } = require('node:util');
    if (typeof parseEnv === 'function') parsed = parseEnv(String(text ?? ''));
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object') parsed = parseEnvFallback(text);

  const out = {};
  for (const [rawKey, rawValue] of Object.entries(parsed)) {
    // primitive 兜底：极老的 Node 会把 BOM 留在首个键上
    const key = String(rawKey).replace(/^\uFEFF/, '').trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    out[key] = String(rawValue ?? '');
  }
  return out;
}

/** 读文件；不存在 / 读不了都当「未配置」，不抛错、不提示路径内容 */
function readEnvFile(file = ENV_FILE) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// 监听地址：缺省回环；非回环必须显式给令牌与受信任 Origin
// ---------------------------------------------------------------------------

function resolveListen(env) {
  const rawHost = String(env.HOST ?? '').trim();
  const host = rawHost || LOOPBACK;
  const port = String(env.PORT ?? '').trim() || '5500';
  const loopback = host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
  const token = String(env.DIRECTOR_TOKEN ?? '').trim();
  const origins = String(env.DIRECTOR_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const warnings = [];
  if (!loopback && !token) warnings.push('HOST 不是回环但未配置 DIRECTOR_TOKEN：本地服务会拒绝启动');
  if (!loopback && !origins.length) warnings.push('HOST 不是回环但未配置 DIRECTOR_ALLOWED_ORIGINS：本地服务会拒绝启动');
  if (!rawHost) warnings.push('未配置 HOST，按回环 127.0.0.1 启动（只本机可访问）');
  return { host, port, loopback, hasToken: !!token, origins, warnings };
}

// ---------------------------------------------------------------------------
// 两个入口
// ---------------------------------------------------------------------------

/** 给 cmd 用的 KEY=VALUE 行（不含任何配置值，只含监听口径与告警条数） */
function shellEnvLines(listen) {
  return [
    `SVC_HOST=${listen.host}`,
    `SVC_PORT=${listen.port}`,
    `SVC_LOOPBACK=${listen.loopback ? '1' : '0'}`,
    `SVC_TOKEN=${listen.hasToken ? '1' : '0'}`,
    `SVC_WARN_COUNT=${listen.warnings.length}`,
  ];
}

function cmdEnv(args) {
  // 与 cmdService 同一合并口径：显式环境变量优先，保证摘要与实际监听一致
  const env = { ...parseEnvText(readEnvFile()), ...process.env };
  const listen = resolveListen(env);
  if (args.includes('--json')) {
    process.stdout.write(JSON.stringify(listen) + '\n');
    return 0;
  }
  if (args.includes('--shell')) {
    // 纯 KEY=VALUE 输出，给 cmd 的 for /f 直接取用：不带方块括号与冒号，值里也不放换行。
    for (const line of shellEnvLines(listen)) process.stdout.write(line + '\n');
    return 0;
  }
  process.stdout.write(`[launch] ${listen.host}:${listen.port}${listen.loopback ? ' (回环)' : ' (对外)'}\n`);
  if (listen.hasToken) process.stdout.write('[launch] 已配置 DIRECTOR_TOKEN\n');
  for (const w of listen.warnings) process.stdout.write(`[launch] [WARN] ${w}\n`);
  return 0;
}

function cmdService() {
  if (!fs.existsSync(SERVICE_MJS)) {
    process.stderr.write(`[launch] 找不到 ${path.relative(process.cwd(), SERVICE_MJS)}\n`);
    return 1;
  }
  // 显式传入的变量优先：只补 .env.local 里没给的键
  const env = { ...parseEnvText(readEnvFile()), ...process.env };
  if (!String(env.HOST ?? '').trim()) env.HOST = LOOPBACK;
  const child = spawn(process.execPath, [SERVICE_MJS], { cwd: path.resolve(HERE, '..'), env, stdio: 'inherit' });
  child.on('error', error => {
    process.stderr.write(`[launch] 启动本地服务失败: ${error.message}\n`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    process.exitCode = typeof code === 'number' ? code : signal ? 1 : 0;
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, () => child.kill(sig));
    } catch {
      /* 平台不支持该信号 */
    }
  }
  return null; // 保持事件循环，等子进程退出
}

// ---------------------------------------------------------------------------
// 自检：只用内置样例，不碰真实 .env.local
// ---------------------------------------------------------------------------

const SELF_TEST_CASES = [
  ['UTF-8 BOM', '\uFEFFHOST=127.0.0.1', { HOST: '127.0.0.1' }],
  ['中文注释与中文值、空值', '# 导演台本地配置\nDIRECTOR_ASSETS_DIR=D:\\素材\\衣柜 参考\nEMPTY=\n', { DIRECTOR_ASSETS_DIR: 'D:\\素材\\衣柜 参考', EMPTY: '' }],
  ['非 ASCII 键跳过', '名称=夏夜\nA=1', { A: '1' }],
  ['export 前缀', 'export A=1', { A: '1' }],
  ['值内含等号', 'BRIDGE_UPSTREAM=http://x/y?a=1&b=2', { BRIDGE_UPSTREAM: 'http://x/y?a=1&b=2' }],
  ['值内含 ! % 空格', 'K=a !b %c d', { K: 'a !b %c d' }],
  ['单引号包裹', "K='a !b %c d'", { K: 'a !b %c d' }],
  ['双引号包裹', 'K="a b c"', { K: 'a b c' }],
  ['行尾注释', 'K=v # 说明', { K: 'v' }],
  ['CRLF 换行', 'A=1\r\nB=2\r\n', { A: '1', B: '2' }],
  ['空格键名与值', '  K  =  v  ', { K: 'v' }],
  ['只有注释', '# a\n\n   \n', {}],
  ['空文件', '', {}],
  ['重复键后者生效', 'A=1\nA=2', { A: '2' }],
  ['非回环缺令牌', 'HOST=0.0.0.0', { HOST: '0.0.0.0' }],
];

function cmdSelfTest() {
  const failures = [];
  const check = (name, actual, expected) => {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) failures.push(`${name}\n    want ${e}\n    got  ${a}`);
  };

  for (const [name, text, expected] of SELF_TEST_CASES) {
    check(`parseEnvText: ${name}`, parseEnvText(text), expected);
    check(`parseEnvFallback: ${name}`, parseEnvFallback(text), expected);
  }

  const listening = resolveListen({});
  check('缺省监听', [listening.host, listening.port, listening.loopback], [LOOPBACK, '5500', true]);
  check('HOST= (空值) 回落', resolveListen({ HOST: '  ' }).host, LOOPBACK);
  check('非回环无令牌告警', resolveListen({ HOST: '0.0.0.0' }).warnings.length >= 2, true);
  check(
    '非回环带令牌与 Origin 无告警',
    resolveListen({
      HOST: '0.0.0.0',
      DIRECTOR_TOKEN: 't',
      DIRECTOR_ALLOWED_ORIGINS: 'http://a:8000, http://b:8000',
    }).warnings.length,
    0,
  );

  if (failures.length) {
    process.stderr.write(`自检失败 ${failures.length} 项：\n  - ${failures.join('\n  - ')}\n`);
    return 1;
  }
  process.stdout.write(`自检通过：${SELF_TEST_CASES.length} 组解析样例 + 4 项监听地址规则\n`);
  if (String(process.env.LAUNCH_SELF_TEST_VERBOSE || '') === '1') {
    process.stdout.write(`  本机 util.parseEnv：${typeof require('node:util').parseEnv === 'function' ? '可用（优先使用）' : '不可用（走内置分词）'}\n`);
    process.stdout.write(`  本机 node：${process.versions.node}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------

function main(argv) {
  const command = argv[0] || 'service';
  const rest = argv.slice(1);
  if (command === 'service') return cmdService();
  if (command === 'env') return cmdEnv(rest);
  if (command === '--self-test' || command === 'self-test') return cmdSelfTest();
  process.stderr.write('用法: node launch.cjs [service|env [--json]|--self-test]\n');
  return 2;
}

if (require.main === module) {
  const code = main(process.argv.slice(2));
  if (typeof code === 'number') process.exitCode = code;
}

module.exports = { parseEnvText, parseEnvFallback, readEnvFile, resolveListen, ENV_FILE, SERVICE_MJS, LOOPBACK };
