// 杠杠の导演台 · 阶段 1+3+眼睛: 导演人设 + 重 roll 防护 + 三个只读查询工具
//
// 监听酒馆新楼 → 把剧情 POST 给本机 ST-bridge (the host 导演 Agent) → 导演按人设判断这一楼
// 该呈现什么 (nothing / show_image / play_music, 阶段 1 假执行只打印) → 回显结果.
// 只读查询 (get_story_context / get_character_info / get_outfit): await 真实结果并回填 role:'tool'.
// 阶段 3: 动作登记表持久化, swipe/删除/编辑时作废, 下一楼告知导演.
// 工具往返协议见 E:\ST-bridge\EXTERNAL-TOOLS.md:
//   stream:false, 串行, 每次返回一个 tool_call, 按 tool_call_id 回填, 回填用新 request_id,
//   网络重试必须复用原 request_id 与相同请求内容.

// 模块导入即信标 (区分"模块没被导入"与"模块内初始化崩溃")
try {
  (top.window.__daoyantai_m ??= { importedAt: Date.now() });
} catch { /* ignore */ }

const TAG = '【导演台】';
const BRIDGE_URL = 'http://127.0.0.1:43121/v1/chat/completions';
const CLIENT_ID = 'daoyantai';
const TASK_ID = 'director';
const REQUEST_TIMEOUT_MS = 120_000;
/** 网络失败重试次数 (同 request_id 同内容, 符合桥的去重协议) */
const MAX_RETRY = 2;
/** 导演回合最大轮数 (工具调用次数上限), 防止意外死循环 */
const MAX_ROUNDS = 8;
/** 只处理这些类型的 MESSAGE_RECEIVED, 其余 (quiet/continue/append...) 忽略 */
const INTERESTING_TYPES = ['normal', 'first_message', 'swipe', 'regenerate'];
/** 等正文落楼的最长时间 (message_received 在本环境早于文本落楼触发) */
const WAIT_TEXT_MS = 60_000;

/** 临时调试足迹开关: 验完可一键删除 (删本常量 + 下方 debugTrace、recordDebug*、summarizeQuery、emitDebugTrace 及 runDirectorRound/executeToolCall 里的调用点) */
const DEBUG_BEACON = true;

/** 生图素材库 (角色四视图 + 衣柜) 的静态资源根; 与脚本同端口 5500, 酒馆里直接可 fetch */
const ASSETS_BASE = 'http://localhost:5500/assets';
/** 素材库请求超时: 拿不到就降级/报错, 不拖全局队列 */
const ASSETS_TIMEOUT_MS = 1500;

/** 导演人设与判断规则, 随每楼请求注入 (the host 侧 Agent preset 之上) */
const DIRECTOR_RULES = `你是酒馆剧情的幕后导演, 每读完毕一楼剧情, 决定现实中要不要呈现画面或音乐。

判断规则:
- 关键楼 (考虑 show_image): 强情绪转折、新地点/新角色登场、重要物件或承诺、战斗或亲密时刻、有明确"画面感"的描写。
- 过场楼 (通常 nothing): 日常对话、内心独白、信息量低、赶路或等待。
- play_music 只在场景基调明确变化时给 (新场景、氛围转折); 同一场景不重复给同一首。
- show_image 要给出画面主体与视觉提示词 (场景/人物动作/氛围, 中文)。
- 宁可安静也不要硬凑: 没有合适的呈现就 nothing。
查资料 (信息不足时先查, 不要自己猜):
- 不确定"上一幕/此前剧情"时, 先调 get_story_context。
- 不确定"在场人物/关系/性格/世界观"时, 先调 get_character_info。
- 出图要锁定"当前穿着/外观"时, 先调 get_outfit。
- 查不到 (source 为 none / 返回空) 就明确说"信息不足, 本楼不演", 调 nothing; 绝不自己编造人物、前情或服装。
- 查资料不计入"呈现动作", 查完按结果再决定 nothing / show_image / play_music。

换装 (get_wardrobe / set_outfit):
- 剧情明确写「换衣服/换了身衣服」→ 按剧情描述调 get_wardrobe, 命中后 set_outfit 记下这一套。
- 剧情没提换装 → 先 get_outfit 看当前造型, 有就保持上一次那套, 不要重挑。
- 只有地点/时间/场合发生明显变化 (如外出→家居、白天→睡前、通勤→派对) 才重新 get_wardrobe 挑一套。
- 每楼最多换一次 (set_outfit 最多调一次)。
- get_wardrobe 拿不到 (assets_unavailable / 空) → 调 nothing, 绝不自己编一套衣服。
- 选衣只看衣柜数据, 不编造场景/季节/风格/描述。
- 称呼角色尽量用角色名, 系统会自动归一化成角色 id (别名/大小写/宏都会对上); 拿不准就用 get_character_info 里的角色 id。

预算约束:
- 你每楼最多可调用 8 次工具 (含查询), 用尽后将不再提供工具, 必须直接给出最终结论, 不要继续调用工具。

输出约束:
- 决定说明放在工具参数里, 最终回复一句话即可, 不要复述剧情。`;

/** 阶段 1 工具: 演出类假执行 (只打印); 只读查询类 await 真实结果并回填 */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'nothing',
      description: '这一楼不需要任何呈现',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '一句话理由' },
        },
        required: ['reason'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'show_image',
      description: '在现实中呈现一幅画面',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '画面主体' },
          prompt: { type: 'string', description: '视觉提示词: 场景/人物动作/氛围' },
        },
        required: ['subject', 'prompt'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'play_music',
      description: '为当前场景配乐',
      parameters: {
        type: 'object',
        properties: {
          mood: { type: 'string', description: '曲风与情绪' },
          title: { type: 'string', description: '可选: 具体歌名' },
        },
        required: ['mood'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_story_context',
      description: '查询最近几楼的前情/剧情上下文 (用于判断上一幕演了什么、场景连续性)',
      parameters: {
        type: 'object',
        properties: {
          floor: { type: 'number', description: '可选: 查询截至第几楼 (0基) 的上下文; 省略则查到最新楼' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_character_info',
      description: '查询当前角色卡与用户人设的核心设定 (人物/关系/性格/世界观)',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_outfit',
      description: '查询当前外观/穿着 (优先上次 set_outfit 记录, 再退回「外观来源」设置; 查不到 source 为 none)',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_wardrobe',
      description: '从衣柜素材库按角色/场景/季节/风格/关键词检索服装候选',
      parameters: {
        type: 'object',
        properties: {
          character: { type: 'string', description: '可选: 角色 id 或名称; 命中该角色专属与「通用」两类并标注来源' },
          scene: { type: 'string', description: '可选: 场景 (约会/外出/通勤/校园/家居/睡前/运动/泳池/派对)' },
          season: { type: 'string', description: '可选: 季节 (春/夏/秋/冬/四季)' },
          style: { type: 'string', description: '可选: 风格 (甜美/优雅/学院/通勤/简约/休闲/温柔/清爽/复古/街头/纯欲/轻熟/甜酷/可爱/动漫/亚系/度假/辣妹/运动/清冷/嘻哈)' },
          keyword: { type: 'string', description: '可选: 关键词/描述包含匹配' },
          limit: { type: 'number', description: '可选: 返回条数, 默认 5' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_outfit',
      description: '记录某角色当前穿的是哪一套 (按聊天写入, 用于保持换装连续性)',
      parameters: {
        type: 'object',
        properties: {
          character: { type: 'string', description: '角色 id 或名称' },
          outfit_id: { type: 'string', description: '衣柜条目 id (来自 get_wardrobe)' },
          reason: { type: 'string', description: '可选: 为什么换这套 (一句话)' },
        },
        required: ['character', 'outfit_id'],
        additionalProperties: false,
      },
    },
  },
];

/**
 * 演出类工具白名单 (阶段 3): 只有这些工具才登记进动作登记表.
 * nothing 与只读查询类工具 (get_story_context 等) 均不登记; speak 未启用, 留作后续接入.
 */
const PERFORMANCE_TOOLS = new Set(['show_image', 'play_music']);

interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
};

interface DshSession {
  protocol_version: number;
  client_id: string;
  chat_id: string;
  task_id: string;
  request_id: string;
  action: string;
  fixed_message_count: number;
  fixed_message_types: never[];
  session_id?: string;
}

interface BridgeResponse {
  choices?: { message?: ChatMessage; finish_reason?: string }[];
  host_session?: { session_id?: string } | null;
  bridge?: { session_id?: string };
}

// ---------------------------------------------------------------------------
// 与导演对话
// ---------------------------------------------------------------------------

async function postChat(messages: ChatMessage[], host_session: DshSession, tools?: typeof TOOLS): Promise<BridgeResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(BRIDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stream: false,
        ...(tools ? { tool_choice: 'auto', parallel_tool_calls: false, tools } : {}),
        messages,
        // 双写会话: 新版桥先读 host_session, 旧版桥只读 dshSession; 两份等价对象都发, 不送 model (旧版只认 default/缺省)
        host_session,
        dshSession: host_session,
      }),
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      // 桥接错误体为 {error:{message, code, type}}; 4xx 属协议/参数错误, 不重试, 把 code+message 报给界面与足迹
      let code = `http_${resp.status}`;
      let message = text.slice(0, 500);
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error) {
          code = parsed.error.code ?? parsed.error.type ?? code;
          message = parsed.error.message ?? message;
        }
      } catch { /* 非 JSON 错误体, 用原始 text */ }
      const error = new Error(`桥返回 ${resp.status} ${code}: ${message}`);
      (error as Error & { status?: number; code?: string }).status = resp.status;
      (error as Error & { code?: string }).code = code;
      throw error;
    }
    return JSON.parse(text) as BridgeResponse;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 失败重试: 协议要求复用同一 request_id 与相同请求内容, 因此在原地重试而非换 ID.
 * 只重试网络类错误 (fetch/超时) 与 5xx; 4xx (如 409 幂等冲突) 重试必然复现, 直接抛出.
 */
async function postChatWithRetry(messages: ChatMessage[], host_session: DshSession, tools?: typeof TOOLS): Promise<BridgeResponse> {
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    try {
      return await postChat(messages, host_session, tools);
    } catch (error) {
      const status = (error as Error & { status?: number }).status;
      const retryable = status === undefined || status >= 500;
      if (attempt === MAX_RETRY || !retryable) {
        throw error;
      }
      console.warn(`${TAG}请求失败 (第 ${attempt} 次), 复用 request_id=${host_session.request_id} 重试:`, error);
      await new Promise(resolve => setTimeout(resolve, 3_000));
    }
  }
  throw new Error('unreachable');
}

/**
 * 跑完一个导演回合: 请求 → (工具调用则真实执行并回填) → 最终正文.
 * 查询类工具 await 真实结果; 演出类工具阶段 1 假执行. 回填用新 request_id (`-rN` 后缀), 重试复用同一 request_id.
 * 最后一轮不再提供工具并明确告知轮数用尽, 逼导演直接给结论.
 */
async function runDirectorRound(dyt_chat_id: string, base_request_id: string, messages: ChatMessage[]) {
  let session_id: string | undefined;
  const boundChatId = dyt_chat_id.replace(/^dyt-/, '');
  resetDebugTrace();
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const isLastRound = round === MAX_ROUNDS - 1;
      const host_session: DshSession = {
        protocol_version: 1,
        client_id: CLIENT_ID,
        chat_id: dyt_chat_id,
        task_id: TASK_ID,
        request_id: round === 0 ? base_request_id : `${base_request_id}-r${round}`,
        action: 'generate',
        fixed_message_count: 0,
        fixed_message_types: [],
        ...(session_id ? { session_id } : {}),
      };
      const resp = await postChatWithRetry(messages, host_session, isLastRound ? undefined : TOOLS);
      session_id = resp.bridge?.session_id ?? resp.host_session?.session_id ?? session_id;

      const choice = resp.choices?.[0]?.message;
      if (!choice) {
        throw new Error('桥返回缺少 choices[0].message');
      }

      if (choice.tool_calls?.length) {
        messages.push(choice);
        for (const call of choice.tool_calls) {
          beacon(`tool ${base_request_id} ${call.function.name}`);
          // 先真实执行 (查询类 await 取资料 / 演出类假执行), 再把结果回填; 任何情况都不写死 {ok:true}
          const content = await executeToolCall(call, base_request_id, boundChatId);
          messages.push({ role: 'tool', tool_call_id: call.id, content });
          // 仅演出类工具登记动作 (查询类/ nothing 不登记)
          if (PERFORMANCE_TOOLS.has(call.function.name)) {
            const [floorStr, ...rest] = base_request_id.split('-');
            recordAction({
              key: `${dyt_chat_id}:${base_request_id}`,
              // 存裸 chat_id (不带 dyt- 前缀), 与入队绑定/作废事件里的裸 chat_id 一致
              chat_id: dyt_chat_id.replace(/^dyt-/, ''),
              floor: Number(floorStr),
              swipe: Number(rest.join('-')) || 0,
              tool: call.function.name,
              args: call.function.arguments,
            });
          }
        }
        continue;
      }

      console.info(`${TAG}导演: ${choice.content ?? '(空回复)'}`);
      beacon(`done ${base_request_id} ${(choice.content ?? '').slice(0, 80).replace(/\s+/g, ' ')}`);
      return;
    }
    // 正常情况下最后一轮不给工具, 不会走到这里; 兜底提示
    recordDebugFailure({ code: 'max_rounds', message: `导演回合超过 ${MAX_ROUNDS} 轮` });
    console.warn(`${TAG}导演回合超过 ${MAX_ROUNDS} 轮, 放弃等待`);
    toastr.warn(`导演回合超过 ${MAX_ROUNDS} 轮, 放弃等待`, TAG);
  } catch (error) {
    recordDebugFailure(error);
    throw error;
  } finally {
    emitDebugTrace(base_request_id);
  }
}

/** 阶段 1 假执行: 只打印与提示; show_image/play_music 弹 toast, nothing 保持安静 */
function executeTool(call: ToolCall, base_request_id: string) {
  console.info(`${TAG}导演调用 ${call.function.name}(${call.function.arguments})`);
  const floor = base_request_id.split('-', 1)[0];
  if (call.function.name === 'show_image') {
    const args = JSON.parse(call.function.arguments) as { subject?: string; prompt?: string };
    toastr.success(`出图: ${args.subject ?? ''} —— ${args.prompt ?? ''}`, `${TAG}第 ${floor} 楼`, { timeOut: 30000 });
  } else if (call.function.name === 'play_music') {
    const args = JSON.parse(call.function.arguments) as { mood?: string; title?: string };
    toastr.success(`配乐: ${args.title ? `《${args.title}》` : ''}${args.mood ?? ''}`, `${TAG}第 ${floor} 楼`, { timeOut: 30000 });
  }
}

/** 执行一次工具调用并返回 role:'tool' 的回填内容 (查询类返回真实资料, 演出类返回执行结果) */
async function executeToolCall(call: ToolCall, base_request_id: string, boundChatId: string): Promise<string> {
  const name = call.function.name;
  try {
    if (name === 'get_story_context') {
      const result = await queryStoryContext(parseToolArgs(call.function.arguments), boundChatId);
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'get_character_info') {
      const result = await queryCharacterInfo(boundChatId);
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'get_outfit') {
      const result = await queryOutfit(boundChatId);
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'get_wardrobe') {
      const result = await queryWardrobe(parseToolArgs(call.function.arguments), boundChatId);
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'set_outfit') {
      const floor = Number(base_request_id.split('-', 1)[0]);
      const result = await setOutfit(parseToolArgs(call.function.arguments), boundChatId, floor);
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'nothing' || PERFORMANCE_TOOLS.has(name)) {
      executeTool(call, base_request_id); // 阶段 1 假执行: 日志 + toast
      recordDebugDecision(name);
      return JSON.stringify({ ok: true, action: name });
    }
    const result = { ok: false, error: { code: 'unknown_tool', message: `未知工具: ${name}` } };
    recordDebugQuery(summarizeQuery(name, result));
    return JSON.stringify(result);
  } catch (error) {
    const result = { ok: false, error: { code: 'exception', message: String((error as Error)?.message ?? error).slice(0, 500) } };
    recordDebugQuery(`${name} 查询异常`);
    return JSON.stringify(result);
  }
}

// ---------------------------------------------------------------------------
// 只读查询工具 (给导演配"眼睛"): 查前情 / 查角色人设 / 查外观
// ---------------------------------------------------------------------------

function parseToolArgs(raw: string): Record<string, any> {
  try {
    const v = JSON.parse(raw || '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** 带 1.5s 超时抓 JSON; 失败/超时/非 2xx 返回 null (调用方降级) */
async function fetchJson<T>(url: string): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ASSETS_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 截断到 n 个字 (中文按字符计), 避免把整段描述塞进足迹/回填 */
function truncateText(text: any, max = 80): string {
  return String(text ?? '').slice(0, max);
}

/** 用 JSON 里的 image_base 拼完整图片 URL (文件名做 encodeURI, 已是 http 则原样) */
function imageUrl(imageBase: string, image: string): string {
  if (!image) return '';
  if (/^https?:\/\//i.test(image)) return image;
  const base = imageBase || `${ASSETS_BASE}/`;
  return `${base}${encodeURI(String(image).replace(/^\//, ''))}`;
}

/** 取父窗口的柏宝书接口; 未就绪时等 st-baibai-book:ready, 超时返回 null */
async function getBaiBaiBook(timeoutMs = 2500): Promise<any | null> {
  const parent = window.parent as any;
  if (parent?.STBaiBaiBook) return parent.STBaiBaiBook;
  await Promise.race([
    new Promise<void>(resolve => {
      parent?.addEventListener?.('st-baibai-book:ready', () => resolve(), { once: true });
    }),
    new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
  ]);
  return parent?.STBaiBaiBook ?? null;
}

/** 剥壳: 去掉代码块与 <pic>/<status>/<update>/<杠杠-…> 等标签, 供导演读正文 */
function stripMessageForDirector(text: string): string {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 过滤给正文 AI 的排版/格式模板句 (世界书/设定里常见), 别把这些当导演指令 */
function stripFormatTemplate(text: string): string {
  const bad = /请按.*格式|按以下格式|输出格式|格式如下|字数|字左右|字以内|必须|禁止|不要|请勿|不得|结尾.*输出|开头.*输出/;
  return String(text ?? '')
    .split('\n')
    .filter(line => {
      const t = line.trim();
      return t && !bad.test(t);
    })
    .join('\n')
    .trim();
}

/** 无柏宝书时的降级: 取最近 count 楼 (hide_state:'all') 并剥壳, 标明缺了哪几楼 */
function recentFloorsFallback(count = 6) {
  const lastId = getLastMessageId();
  const from = Math.max(0, lastId - (count - 1));
  const msgs = getChatMessages(`${from}-${lastId}`, { hide_state: 'all', include_swipes: true }) as any[];
  const present = new Set(msgs.map(m => m.message_id));
  const missingFloors: number[] = [];
  for (let id = from; id <= lastId; id++) {
    if (!present.has(id)) missingFloors.push(id);
  }
  const text = msgs
    .map(m => {
      const body = String(m?.message ?? '').trim() || String(m?.swipes?.[m?.swipe_id ?? 0] ?? '').trim();
      return `[第 ${m.message_id} 楼 ${m.name ?? ''}] ${stripMessageForDirector(body)}`;
    })
    .filter(s => s.trim())
    .join('\n\n');
  return { source: 'chat_messages', floors: [from, lastId], missingFloors, text };
}

/** 校验当前聊天仍是入队绑定的聊天 (防止 A 在途切 B 后拿 B 的资料回填 A 的会话) */
function chatBoundOk(boundChatId: string): boolean {
  try {
    return SillyTavern.getCurrentChatId() === boundChatId;
  } catch {
    return false;
  }
}

/** get_story_context: 优先柏宝书 getContextAtFloor, 无则降级最近几楼 */
async function queryStoryContext(args: { floor?: number }, boundChatId: string) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝读取新聊天资料` } };
  }
  const bbb = await getBaiBaiBook();
  if (bbb) {
    try {
      const floor = typeof args.floor === 'number' ? args.floor : getLastMessageId();
      const ctx = typeof bbb.getContextAtFloor === 'function'
        ? await bbb.getContextAtFloor({ floor })
        : null;
      if (ctx) {
        return {
          ok: true,
          source: 'baibaobook',
          floor,
          coverage: ctx.coverage ?? null,
          text: [ctx.historyBefore?.text, ctx.floorSummary].filter(Boolean).join('\n\n'),
        };
      }
    } catch (error) {
      console.warn(`${TAG}柏宝书查询失败, 降级到聊天记录:`, error);
    }
  }
  const fb = recentFloorsFallback(6);
  return { ok: true, ...fb, note: '柏宝书不可用, 已降级到最近楼层聊天记录' };
}

/** get_character_info: 优先素材库 characters.json (固定特征/景别/四视图), 取不到退回角色卡 */
async function queryCharacterInfo(boundChatId: string) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝读取新聊天资料` } };
  }
  const currentName = getCurrentCharacterName();
  const charsEnvelope = await fetchJson<any>(`${ASSETS_BASE}/characters.json`);
  const chars = charsEnvelope?.rows;
  const imageBase = charsEnvelope?.image_base ?? `${ASSETS_BASE}/img/characters/`;
  if (Array.isArray(chars) && currentName) {
    const hit = matchCharacterByName(chars, currentName);
    if (hit) {
      return {
        ok: true,
        source: 'assets',
        character: {
          id: hit.id ?? null,
          name: currentName,
          image_type: hit.type ?? hit.image_type ?? null,
          fixed_features: hit.features ?? null,
          framing: hit.shot ?? hit.framing ?? null,
          four_view_url: imageUrl(imageBase, hit.image ?? ''),
        },
        persona: null,
      };
    }
  }
  const out: any = { ok: true, source: 'character_card', character: null, persona: null };
  try {
    const char = getCharData('current') as any;
    if (char) {
      out.character = {
        name: char.name,
        description: char.description,
        personality: char.personality,
        scenario: char.scenario,
        mes_example: char.mes_example,
      };
    }
  } catch (error) {
    console.warn(`${TAG}读取角色卡失败:`, error);
  }
  try {
    if (getCurrentPersonaName()) {
      const p = getPersona('current');
      out.persona = { name: p.name, description: p.description };
    }
  } catch (error) {
    console.warn(`${TAG}读取人设失败:`, error);
  }
  if (!out.character && !out.persona) {
    return { ok: false, error: { code: 'no_data', message: '读不到角色卡与用户人设' } };
  }
  return out;
}

/** 角色库按名称/别名匹配 (名称列是数组; 跳过 {{...}} 酒馆宏占位) */
function matchCharacterByName(chars: any[], name: string): any | null {
  if (!name) return null;
  const n = String(name).trim().toLowerCase();
  for (const c of chars) {
    const names = Array.isArray(c.names) ? c.names : String(c.names ?? c.name ?? '').split(/[,、]/);
    const hit = names.some((x: any) => {
      const s = String(x).trim();
      if (!s || /\{\{.*\}\}/.test(s)) return false; // 跳过 {{user}}/{{PERSON_xxx}} 宏占位
      return s.toLowerCase() === n;
    });
    if (hit) return c;
    if (String(c.id ?? '').toLowerCase() === n) return c;
  }
  return null;
}

/** 素材库角色表 (characters.json 的 rows), 内存缓存避免每工具重复 fetch */
let charactersCache: any[] | null = null;
async function getCharacters(): Promise<any[]> {
  if (charactersCache) return charactersCache;
  const env = await fetchJson<any>(`${ASSETS_BASE}/characters.json`);
  charactersCache = Array.isArray(env?.rows) ? env.rows : [];
  return charactersCache;
}

/** 把任意称呼归一化成角色 id: 先精确、再不区分大小写、再包含匹配取最长命中; 匹配不到返回 null (不猜) */
function normalizeCharacterId(raw: string, chars: any[]): string | null {
  const input = String(raw ?? '').trim();
  if (!input) return null;
  const lower = input.toLowerCase();
  let best: { id: string; len: number } | null = null;
  for (const c of chars) {
    const id = String(c.id ?? '').trim();
    const names = Array.isArray(c.names) ? c.names : String(c.names ?? '').split(/[,、]/);
    const candidates = [...new Set([id, ...names.map((x: any) => String(x).trim())])].filter(s => s && !/\{\{.*\}\}/.test(s));
    for (const cand of candidates) {
      const cl = cand.toLowerCase();
      if (input === cand) return id;
      if (lower === cl) return id;
      if (input.includes(cand) || cand.includes(input)) {
        if (!best || cand.length > best.len) best = { id, len: cand.length };
      }
    }
  }
  return best ? best.id : null;
}

/** 「外观来源」设置: 变量路径 / 世界书条目名, 默认都为空 */
const OutfitSourceSetting = z.object({
  variable_path: z.string().default(''),
  worldbook_entry: z.string().default(''),
});
const OUTFIT_SOURCE_KEY = '导演台外观来源';

function readOutfitSourceSetting(): z.infer<typeof OutfitSourceSetting> {
  try {
    const vars = getVariables({ type: 'script', script_id: getScriptId() });
    return OutfitSourceSetting.parse(vars[OUTFIT_SOURCE_KEY]);
  } catch {
    return { variable_path: '', worldbook_entry: '' };
  }
}

/** 按点路径取值 (不依赖 lodash, 支持 a.b.c) */
function getPath(obj: any, path: string): any {
  let cur = obj;
  for (const key of path.split('.')) {
    if (cur == null) return undefined;
    cur = cur[key];
  }
  return cur;
}

/** 按条目名在角色/聊天/全局世界书里找一个启用的条目 */
async function findWorldbookEntryByName(entryName: string): Promise<{ worldbook: string; content: string } | null> {
  const candidates: string[] = [];
  try {
    const cb = getCharWorldbookNames('current');
    if (cb?.primary) candidates.push(cb.primary);
    if (cb?.additional) candidates.push(...cb.additional);
  } catch { /* ignore */ }
  try {
    const cw = getChatWorldbookName('current');
    if (cw) candidates.push(cw);
  } catch { /* ignore */ }
  try {
    candidates.push(...getGlobalWorldbookNames());
  } catch { /* ignore */ }

  for (const name of candidates) {
    try {
      const entries = await getWorldbook(name);
      const hit = entries.find(e => e.enabled && e.name === entryName);
      if (hit) return { worldbook: name, content: hit.content };
    } catch { /* 某本世界书读不到就跳过 */ }
  }
  return null;
}

/** get_outfit: 优先上次 set_outfit 记录, 再退回「外观来源」设置, 最后 source:'none' (绝不编) */
async function queryOutfit(boundChatId: string) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝读取新聊天资料` } };
  }
  // ① 优先 set_outfit 聊天变量记录 (附楼层与是否过时提示)
  try {
    const chatVars = getVariables({ type: 'chat' });
    const chat = chatVars?.[String(boundChatId)];
    if (chat && typeof chat === 'object') {
      const cur = getCurrentCharacterName();
      const chars = await getCharacters();
      const curId = normalizeCharacterId(cur ?? '', chars);
      let hit = curId ? chat[curId] : undefined;
      let hitKey = curId;
      // 旧键兼容: 归一化 id 没查到, 退回原始字符串键 (不迁移旧数据)
      if (!hit && cur) {
        hit = chat[cur];
        hitKey = cur;
      }
      if (!hit) {
        const keys = Object.keys(chat);
        if (keys.length === 1) {
          hit = chat[keys[0]];
          hitKey = keys[0];
        }
      }
      if (hit && typeof hit === 'object' && hit.outfit_id) {
        const floor = Number(hit.floor ?? 0);
        const stale = floor < getLastMessageId();
        const displayName = hit.character_name ?? hitKey ?? cur ?? '';
        return {
          ok: true,
          source: 'set_outfit',
          character: hitKey,
          character_name: displayName,
          outfit_id: hit.outfit_id,
          name: hit.name ?? '',
          floor,
          reason: hit.reason ?? '',
          updated_at: hit.updated_at ?? null,
          stale,
          note: stale ? `该造型是第 ${floor} 楼设置的, 当前已到第 ${getLastMessageId()} 楼, 可能已过时` : '当前造型',
        };
      }
    }
  } catch (error) {
    console.warn(`${TAG}读 set_outfit 记录失败:`, error);
  }

  const setting = readOutfitSourceSetting();

  if (setting.variable_path) {
    try {
      let value: any;
      const msgVars = getVariables({ type: 'message', message_id: 'latest' });
      value = getPath(msgVars, setting.variable_path);
      if (value === undefined) {
        const chatVars = getVariables({ type: 'chat' });
        value = getPath(chatVars, setting.variable_path);
      }
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        return { ok: true, source: 'var', path: setting.variable_path, value };
      }
    } catch (error) {
      console.warn(`${TAG}读外观变量失败:`, error);
    }
  }

  if (setting.worldbook_entry) {
    try {
      const hit = await findWorldbookEntryByName(setting.worldbook_entry);
      if (hit) {
        const content = stripFormatTemplate(hit.content);
        if (content) {
          return { ok: true, source: 'worldbook', entry: setting.worldbook_entry, worldbook: hit.worldbook, text: content };
        }
      }
    } catch (error) {
      console.warn(`${TAG}读外观世界书失败:`, error);
    }
  }

  return { ok: true, source: 'none', note: '未配置外观来源或读不到, 请勿编造服装' };
}

/** get_wardrobe: 从衣柜素材库按条件过滤候选 (角色专属与通用都标注来源) */
async function queryWardrobe(args: { character?: string; scene?: string; season?: string; style?: string; keyword?: string; limit?: number }, boundChatId: string) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝读取新聊天资料` } };
  }
  const env = await fetchJson<any>(`${ASSETS_BASE}/wardrobe.json`);
  const raw = env?.rows;
  const imageBase = env?.image_base ?? `${ASSETS_BASE}/img/outfits/`;
  if (!Array.isArray(raw)) {
    return { ok: false, error: { code: 'assets_unavailable', message: '衣柜素材库不可用' } };
  }
  const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 5;
  const chars = await getCharacters();
  const charId = args.character ? normalizeCharacterId(args.character, chars) : undefined;
  const charTarget = charId ?? (args.character ? String(args.character).trim() : '');
  const containsAny = (field: any, filter: string | undefined): boolean => {
    if (!filter) return true;
    const f = String(filter).trim();
    if (!f) return true;
    const parts = Array.isArray(field) ? field : String(field ?? '').split(/[,、]/);
    return parts.some((part: any) => {
      const p = String(part).trim();
      return p && (p.includes(f) || f.includes(p));
    });
  };
  const charSource = (item: any): '专属' | '通用' | null => {
    const c = String(item.character ?? '').trim();
    if (!c) return '通用';
    if (charTarget) {
      const hit = c.split(/[,、]/).some(x => x.trim().toLowerCase() === charTarget.toLowerCase());
      return hit ? '专属' : null;
    }
    return '专属';
  };
  const matched: any[] = [];
  for (const item of raw) {
    const source = charSource(item);
    if (source === null) continue;
    if (!containsAny(item.scene, args.scene)) continue;
    if (!containsAny(item.season, args.season)) continue;
    if (!containsAny(item.style, args.style)) continue;
    if (args.keyword) {
      const kw = String(args.keyword).trim().toLowerCase();
      const hay = [item.keywords, item.description, item.name].map(x => String(x ?? '').toLowerCase());
      if (!hay.some(h => h.includes(kw))) continue;
    }
    matched.push({ item, source });
  }
  const items = matched.slice(0, limit).map(({ item, source }) => ({
    id: item.id,
    name: item.name,
    category: item.category,
    scene: item.scene,
    season: item.season,
    style: item.style,
    keywords: item.keywords,
    description: truncateText(item.description, 80),
    image: imageUrl(imageBase, item.image),
    source,
  }));
  return { ok: true, source: 'assets', total: raw.length, matched: matched.length, limit, items, ...(args.character ? { character_resolved: !!charId, character_id: charId ?? null } : {}) };
}

/** set_outfit: 把「当前造型」按聊天写入聊天变量 (只改自己那片, 不整表覆盖) */
async function setOutfit(args: { character: string; outfit_id: string; reason?: string }, boundChatId: string, floor: number) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝写入新聊天` } };
  }
  if (!args.character || !args.outfit_id) {
    return { ok: false, error: { code: 'bad_input', message: 'set_outfit 需要 character 与 outfit_id' } };
  }
  const chars = await getCharacters();
  const charId = normalizeCharacterId(args.character, chars);
  const key = charId ?? String(args.character).trim();
  const unresolved = !charId;
  let displayName = String(args.character).trim();
  if (charId) {
    const c = chars.find(x => x.id === charId);
    if (c) {
      const names = Array.isArray(c.names) ? c.names : String(c.names ?? '').split(/[,、]/);
      displayName = names.find((x: any) => { const s = String(x).trim(); return s && !/\{\{.*\}\}/.test(s); }) ?? charId;
    }
  }
  let name = args.outfit_id;
  const env = await fetchJson<any>(`${ASSETS_BASE}/wardrobe.json`);
  const rows = env?.rows;
  if (Array.isArray(rows)) {
    const hit = rows.find(o => o.id === args.outfit_id);
    if (hit?.name) name = hit.name;
  }
  const chatKey = String(boundChatId);
  const vars = getVariables({ type: 'chat' });
  const chat = { ...(vars?.[chatKey] ?? {}) };
  chat[key] = {
    outfit_id: args.outfit_id,
    name,
    floor,
    reason: args.reason ?? '',
    updated_at: Date.now(),
    character_name: displayName,
  };
  insertOrAssignVariables({ [chatKey]: chat }, { type: 'chat' });
  return {
    ok: true,
    source: 'chat_var',
    chat_id: chatKey,
    character: key,
    character_name: displayName,
    resolved: !unresolved,
    unresolved,
    outfit_id: args.outfit_id,
    name,
    floor,
    ...(unresolved ? { note: `称呼「${args.character}」未匹配到角色库 id, 已按原文记录 (unresolved)` } : {}),
  };
}

// ---------------------------------------------------------------------------
// 调试信标: 供外部确认脚本存活与事件流 (调试期手段, 稳定后移除)
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    __daoyantai?: { loadedAt: number; events: string[] };
  }
}

function beacon(event: string) {
  try {
    const b = (top.window.__daoyantai ??= { loadedAt: Date.now(), events: [] });
    b.events.push(`${new Date().toISOString().slice(11, 19)} ${event}`);
    if (b.events.length > 50) b.events.shift();
  } catch {
    /* 跨源不可达时静默 */
  }
}

// ---------------------------------------------------------------------------
// 临时调试足迹 (DEBUG_BEACON 开关, 验完整段删除): 每楼一行, 只报数量/楼号/来源/决定
// ---------------------------------------------------------------------------

interface DebugTrace {
  queries: string[];
  decisions: string[];
  failure?: string;
}
let debugTrace: DebugTrace | null = null;

function resetDebugTrace() {
  debugTrace = DEBUG_BEACON ? { queries: [], decisions: [] } : null;
}

function recordDebugQuery(summary: string) {
  if (!debugTrace) return;
  debugTrace.queries.push(summary);
}

function recordDebugDecision(tool: string) {
  if (!debugTrace) return;
  const label = ({ nothing: '不演', show_image: '出图', play_music: '换歌' } as Record<string, string>)[tool] ?? tool;
  if (!debugTrace.decisions.includes(label)) debugTrace.decisions.push(label);
}

function recordDebugFailure(error: any) {
  if (!debugTrace) return;
  const code = error?.code ?? error?.status ?? 'error';
  const msg = String(error?.message ?? error).slice(0, 200);
  debugTrace.failure = `${code}: ${msg}`;
}

/** 把查询结果压缩成"数量/楼号/来源"摘要, 绝不带正文/人设原文/隐私值 */
function summarizeQuery(tool: string, result: any): string {
  if (!result || result.ok === false) return tool === 'get_outfit' ? '外观未读到' : '查询失败';
  if (tool === 'get_story_context') {
    if (result.source === 'baibaobook') {
      const missing = result.coverage?.complete === false ? '·缺摘要' : '';
      return `前情${result.floor ?? ''}楼·柏宝书${missing}`;
    }
    const from = result.floors?.[0];
    const to = result.floors?.[1];
    const missing = result.missingFloors?.length ? `·缺第${result.missingFloors.join(',')}楼` : '';
    return `前情${from}-${to}楼·聊天记录${missing}`;
  }
  if (tool === 'get_character_info') {
    const name = result.character?.name ? `[${result.character.name}]` : '未读到';
    const persona = result.persona ? '+人设' : '';
    return `角色卡${name}${persona}`;
  }
  if (tool === 'get_outfit') {
    if (result.source === 'set_outfit') return `外观·set_outfit[${result.name ?? ''}]${result.stale ? '(过时)' : ''}`;
    if (result.source === 'var') return `外观·变量${result.path}`;
    if (result.source === 'worldbook') return `外观·世界书${result.entry}`;
    return '外观·未配置';
  }
  if (tool === 'get_wardrobe') {
    return `衣柜·命中${result.matched ?? 0}/${result.total ?? 0}`;
  }
  if (tool === 'set_outfit') {
    return `已换装·${result.name ?? result.outfit_id ?? ''}`;
  }
  return tool;
}

function emitDebugTrace(base_request_id: string) {
  if (!debugTrace) return;
  const floor = base_request_id.split('-', 1)[0];
  const queries = debugTrace.queries.length ? debugTrace.queries.join(' | ') : '未查资料';
  const decision = debugTrace.decisions.length ? debugTrace.decisions.join('+') : '未给呈现决定';
  const failure = debugTrace.failure ? `; 失败: ${debugTrace.failure}` : '';
  const line = `第 ${floor} 楼: ${queries}; 决定: ${decision}${failure}`;
  console.info(`${TAG}[足迹] ${line}`);
  beacon(`trace ${line}`);
  toastr.info(line, `${TAG}足迹`, { timeOut: 10000 });
  debugTrace = null;
}

// ---------------------------------------------------------------------------
// 动作登记表 (阶段 3): 持久化导演决定, 楼层重写/删除时作废
// ---------------------------------------------------------------------------

const ActionEntry = z.object({
  key: z.string(),
  chat_id: z.string(),
  floor: z.number(),
  swipe: z.number(),
  tool: z.string(),
  args: z.string(),
  at: z.number(),
  status: z.enum(['submitted', 'void']),
  /** 作废原因是否已告知导演 (只告知一次, 省调用) */
  told: z.boolean().default(false),
});
type ActionEntry = z.infer<typeof ActionEntry>;

const ActionLog = z.object({ version: z.literal(1), actions: z.array(ActionEntry).max(100) }).default({ version: 1, actions: [] });

/** 登记表变量名 (脚本变量空间) */
const ACTION_LOG_KEY = '导演台动作登记表';
/** 内存中的登记表, 写盘走串行链 */
let actionLog: z.infer<typeof ActionLog> = ActionLog.parse(undefined);
let actionLogDirty = false;

function loadActionLog() {
  try {
    const vars = getVariables({ type: 'script', script_id: getScriptId() });
    actionLog = ActionLog.parse(vars[ACTION_LOG_KEY]);
  } catch (error) {
    console.warn(`${TAG}动作登记表读取失败, 使用空表:`, error);
    actionLog = ActionLog.parse(undefined);
  }
}

function flushActionLog() {
  if (!actionLogDirty) {
    return;
  }
  actionLogDirty = false;
  try {
    insertOrAssignVariables({ [ACTION_LOG_KEY]: actionLog }, { type: 'script', script_id: getScriptId() });
  } catch (error) {
    console.error(`${TAG}动作登记表写盘失败:`, error);
    actionLogDirty = true;
  }
}

/** 登记一个动作 (submitted); 同 key 只登记一次 */
function recordAction(entry: Omit<ActionEntry, 'at' | 'status' | 'told'>) {
  if (actionLog.actions.some(a => a.key === entry.key)) {
    return;
  }
  actionLog.actions.push({ ...entry, at: Date.now(), status: 'submitted', told: false });
  // 只保留最近 100 条
  if (actionLog.actions.length > 100) {
    actionLog.actions.splice(0, actionLog.actions.length - 100);
  }
  actionLogDirty = true;
  flushActionLog();
}

/** 作废某楼层的所有未作废动作; 返回本次作废的条目 (供告知导演) */
function voidActionsFor(chatId: string, floor: number, reason: string): ActionEntry[] {
  const hit = actionLog.actions.filter(
    a => a.chat_id === chatId && a.floor === floor && a.status === 'submitted',
  );
  beacon(`void ${floor} ${reason} hit=${hit.length} mem=${actionLog.actions.length} chat=${String(chatId).slice(0, 10)}`);
  for (const a of hit) {
    a.status = 'void';
    a.told = false;
    console.info(`${TAG}动作作废 (${reason}): 第 ${floor} 楼 ${a.tool}`);
  }
  if (hit.length) {
    actionLogDirty = true;
    flushActionLog();
  }
  return hit;
}

/**
 * 取一条属于指定聊天的未告知作废 (下一楼带给导演, 每次只带一条).
 * 只按该聊天名下取, 不跨聊天串台; 且不在此处标 told——必须等通知成功送达导演后才销账 (见 markVoidTold).
 */
function peekUntoldVoid(chatId: string): { key: string; text: string } | null {
  const entry = actionLog.actions.find(a => a.chat_id === chatId && a.status === 'void' && !a.told);
  if (!entry) {
    return null;
  }
  return {
    key: entry.key,
    text: `注意: 第 ${entry.floor} 楼已被重写, 你此前对它的 ${entry.tool} 决定已作废, 请以最新内容为准。`,
  };
}

/** 作废通知确认送达导演后, 才把该条标为已告知; 送达失败则保持未告知, 下次继续带 */
function markVoidTold(key: string) {
  const entry = actionLog.actions.find(a => a.key === key);
  if (!entry || entry.status !== 'void' || entry.told) {
    return;
  }
  entry.told = true;
  actionLogDirty = true;
  flushActionLog();
}

// ---------------------------------------------------------------------------
// 楼层监听
// ---------------------------------------------------------------------------

/** 已处理过的 (聊天, 楼层, swipe) 去重, 防止同一事件重复进桥 */
const handled = new Set<string>();
/** 串行队列: 桥的导演回合必须串行, 不能并发抢占 */
let queue: Promise<void> = Promise.resolve();

async function handleFloor(message_id: number, chat_id: string) {
  try {
    await handleFloorInner(message_id, chat_id);
  } catch (error) {
    console.error(`${TAG}处理第 ${message_id} 楼时出错:`, error);
    toastr.error(String((error as Error)?.message ?? error).slice(0, 300), `${TAG}处理出错`);
  }
}

async function handleFloorInner(message_id: number, chat_id: string) {
  beacon(`handle ${message_id} chat=${String(chat_id).slice(0, 10)}`);

  // 等正文落楼: message_received 可能在文本写入前触发 (本环境实测如此).
  // chat_id 已在入队时绑定, 此后等待/处理/作废通知全程只用这一个聊天.
  // 等待期间仍校验聊天未被切走 (getChatMessages 只读当前聊天, 切走会串台), 切走即放弃本楼——新聊天的新楼自会触发新事件.
  let text = '';
  let swipe_id = 0;
  for (let waited = 0; waited < WAIT_TEXT_MS; waited += 2_000) {
    if (SillyTavern.getCurrentChatId() !== chat_id) {
      beacon(`bail ${message_id} chat changed`);
      console.info(`${TAG}第 ${message_id} 楼等待期间聊天已切换 (仍绑 ${String(chat_id).slice(0, 10)}), 放弃`);
      return;
    }
    const cur = getChatMessages(message_id, { include_swipes: true })[0];
    swipe_id = cur?.swipe_id ?? 0;
    text = (cur?.message ?? '').trim() || String(cur?.swipes?.[swipe_id] ?? '').trim();
    if (text) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
  beacon(`floor ${message_id} swipe=${swipe_id} text_len=${text.length}`);
  if (!text) {
    console.warn(`${TAG}第 ${message_id} 楼迟迟没有正文, 放弃`);
    return;
  }

  const key = `${chat_id}:${message_id}:${swipe_id}`;
  if (handled.has(key)) {
    console.info(`${TAG}第 ${message_id} 楼 (swipe ${swipe_id}) 已处理过, 跳过`);
    return;
  }
  handled.add(key);

  console.info(`${TAG}第 ${message_id} 楼 (swipe ${swipe_id}) 已生成, 交给导演审阅…`);
  toastr.info(`第 ${message_id} 楼 (swipe ${swipe_id})`, `${TAG}交给导演审阅`, { timeOut: 5000 });
  // 阶段 3: 若有本聊天的未告知作废, 让导演知道楼被重写过; 通知送达成功后才销账
  const pendingVoid = peekUntoldVoid(chat_id);
  const messages: ChatMessage[] = [
    { role: 'system', content: DIRECTOR_RULES },
    {
      role: 'user',
      content:
        (pendingVoid ? `${pendingVoid.text}\n\n` : '') +
        `第 ${message_id} 楼剧情已生成 (swipe ${swipe_id})。` +
        `请阅读以下内容, 按你的判断调用工具 (nothing / show_image / play_music; 信息不足可先查 get_story_context / get_character_info / get_outfit):\n\n${text}`,
    },
  ];
  await runDirectorRound(`dyt-${chat_id}`, `${message_id}-${swipe_id}`, messages);
  if (pendingVoid) {
    markVoidTold(pendingVoid.key);
  }
}

function enqueueFloor(message_id: number, type: string) {
  beacon(`enqueue ${message_id} type=${type}`);
  if (!INTERESTING_TYPES.includes(type)) {
    console.info(`${TAG}忽略楼层事件 (第 ${message_id} 楼, type=${type})`);
    return;
  }
  // 入队时即绑定聊天: 事件触发当时所在的聊天, 此后该楼等待/处理/作废通知全程只用它, 不再中途改绑
  const chat_id = SillyTavern.getCurrentChatId();
  if (!chat_id) {
    toastr.warn('拿不到聊天 ID, 跳过', TAG);
    return;
  }
  queue = queue
    .then(() => errorCatched(handleFloor)(message_id, chat_id))
    .catch(error => {
      console.error(`${TAG}队列异常:`, error);
      toastr.error(String(error).slice(0, 200), `${TAG}出错`);
    });
}

$(() => {
  beacon('loaded');
  loadActionLog();
  eventOn(tavern_events.MESSAGE_RECEIVED, (message_id: number, type: string) => enqueueFloor(message_id, type));
  // 阶段 3: 楼层被切走/删除/编辑 → 该楼未完成动作作废
  eventOn(tavern_events.MESSAGE_SWIPED, (message_id: number) => {
    beacon(`evt swiped ${message_id}`);
    const chat_id = SillyTavern.getCurrentChatId();
    if (chat_id) {
      voidActionsFor(chat_id, message_id, 'swipe 切换');
    }
  });
  eventOn(tavern_events.MESSAGE_DELETED, (message_id: number) => {
    beacon(`evt deleted ${message_id}`);
    const chat_id = SillyTavern.getCurrentChatId();
    if (chat_id) {
      voidActionsFor(chat_id, message_id, '楼层删除');
    }
  });
  eventOn(tavern_events.MESSAGE_EDITED, (message_id: number) => {
    beacon(`evt edited ${message_id}`);
    const chat_id = SillyTavern.getCurrentChatId();
    if (chat_id) {
      voidActionsFor(chat_id, message_id, '楼层编辑');
    }
  });
  console.info(`${TAG}已加载 (阶段 1+3+只读工具), 监听新楼中 (桥: ${BRIDGE_URL})`);
  toastr.success('导演出勤, 剧情到了就叫!', TAG);
  $(window).on('pagehide', () => {
    console.info(`${TAG}脚本卸载`);
  });
});
