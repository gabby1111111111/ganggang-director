// 杠杠の导演台 · 阶段 1+3+眼睛: 导演人设 + 重 roll 防护 + 三个只读查询工具
//
// 监听酒馆新楼 → 把剧情 POST 给本机 ST-bridge (the host 导演 Agent) → 导演按人设判断这一楼
// 该呈现什么 (nothing / show_image / play_music, 阶段 1 假执行只打印) → 回显结果.
// 只读查询 (get_story_context / get_character_info / get_outfit): await 真实结果并回填 role:'tool'.
// 阶段 3: 动作登记表持久化, swipe/删除/编辑时作废, 下一楼告知导演.
// 工具往返协议见 E:\ST-bridge\EXTERNAL-TOOLS.md:
//   stream:false, 串行, 每次返回一个 tool_call, 按 tool_call_id 回填, 回填用新 request_id,
//   网络重试必须复用原 request_id 与相同请求内容.

import { mountDirectorUi, type DirectorWorkbenchBridge, type DirectorTimelineItem } from './workbench';

const TAG = '【导演台】';
const CLIENT_ID = 'daoyantai';
const TASK_ID = 'director';

/** 工作台/设置抽屉统一刷新通知 (配置变化/出图/语音/BGM/色卡/作废/切聊天/恢复完成) */
const workbenchListeners = new Set<() => void>();
function notifyWorkbench() {
  for (const listener of [...workbenchListeners]) {
    try {
      listener();
    } catch (error) {
      console.warn(`${TAG}工作台刷新监听异常:`, error);
    }
  }
}
/** 轻量语音播放态监听 (只就地更新语音按钮, 绝不触发工作台整面板 innerHTML 重绘) */
const workbenchVoiceListeners = new Set<() => void>();
function notifyWorkbenchVoice() {
  for (const listener of [...workbenchVoiceListeners]) {
    try {
      listener();
    } catch (error) {
      console.warn(`${TAG}工作台语音态监听异常:`, error);
    }
  }
}
/** 按酒馆端口隔离 DSH 持久会话: 8000 开发环境走 dyt-dev-, 其余(如 8001 纯玩)走 dyt- */
function getSessionPrefix(): string {
  try {
    const port = window.parent?.location?.port || window.location.port;
    return port === '8000' ? 'dyt-dev-' : 'dyt-';
  } catch {
    return 'dyt-';
  }
}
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
const DEBUG_BEACON = false;

/** 动态解析 5500 本地服务源: 电脑走 127.0.0.1/localhost, 手机局域网自动走 192.168.x.x */
function getLocalSvcOrigin(): string {
  try {
    const h = window.parent?.location?.hostname || window.location.hostname || 'localhost';
    return `http://${h}:5500`;
  } catch {
    return 'http://localhost:5500';
  }
}
const LOCAL_SVC_ORIGIN = getLocalSvcOrigin();
/** 经 5500 /api/bridge 反代到本机 127.0.0.1:43121，电脑与手机局域网均可直连 */
const BRIDGE_URL = `${LOCAL_SVC_ORIGIN}/api/bridge`;
/** 生图素材库 (角色四视图 + 衣柜) 的静态资源根; 与脚本同端口 5500, 酒馆里直接可 fetch */
const ASSETS_BASE = `${LOCAL_SVC_ORIGIN}/assets`;
const IMAGE_GENERATE_URL = `${LOCAL_SVC_ORIGIN}/api/generate-image`;
const JUDGE_SHOTS_URL = `${LOCAL_SVC_ORIGIN}/api/judge-shots`;
const SAKUGA_PALETTE_URL = `${LOCAL_SVC_ORIGIN}/api/sakuga-palette`;
const BGM_SEARCH_URL = `${LOCAL_SVC_ORIGIN}/api/bgm-search`;
const BGM_CANDIDATES_URL = `${LOCAL_SVC_ORIGIN}/api/bgm-candidates`;
const POSES_QUERY_URL = `${LOCAL_SVC_ORIGIN}/api/poses`;
const TTS_SPEAK_URL = `${LOCAL_SVC_ORIGIN}/api/tts`;
const DIRECTOR_TOKEN_SESSION_KEY = `dyt:token:${LOCAL_SVC_ORIGIN}`;
/**
 * 唯一的 5500 /api/ 请求出口: 只对 LOCAL_SVC_ORIGIN 的 /api/ 附带 X-Director-Token.
 * token 由设置界面写入 window.parent.sessionStorage['dyt:token:'+LOCAL_SVC_ORIGIN]; 读不到就保持回环旧接口 (无鉴权头),
 * 且绝不把密钥带给其它地址 (/out/ 素材、酒馆 /api/images/upload、GD音乐台直连都原样走原生 fetch).
 */
function fetchDirectorApi(input: string, init: RequestInit = {}): Promise<Response> {
  let headers = init.headers;
  try {
    const target = new URL(input, LOCAL_SVC_ORIGIN);
    if (target.origin === LOCAL_SVC_ORIGIN && target.pathname.startsWith('/api/')) {
      const token = String(window.parent?.sessionStorage?.getItem(DIRECTOR_TOKEN_SESSION_KEY) ?? '').trim();
      if (token) {
        const next = new Headers(headers as HeadersInit | undefined);
        next.set('X-Director-Token', token);
        headers = next;
      }
    }
  } catch {
    /* 非法 URL 交给 fetch 自身报错 */
  }
  return fetch(input, headers === init.headers ? init : { ...init, headers });
}
/** 色卡实抽可能要下载视频+ffmpeg 抽帧, 给足超时 */
const PALETTE_TIMEOUT_MS = 45_000;
/** 导演台运行开关 (存脚本变量, 8000 默认开调试弹窗, 8001 纯玩默认静默调试弹窗) */
const DIRECTOR_CONFIG_KEY = '导演台设置';
const DIRECTOR_WORKBENCH_UI_KEY = '导演台工作台UI';
type WorkbenchThemeMode = 'follow' | 'day' | 'night';
interface DirectorWorkbenchUiPrefs {
  themeMode: WorkbenchThemeMode;
  compactThumbnails: boolean;
  orbPosition: { x: number; y: number } | null;
  panelPosition: { x: number; y: number } | null;
}
const DEFAULT_WORKBENCH_UI_PREFS: DirectorWorkbenchUiPrefs = {
  themeMode: 'follow',
  compactThumbnails: true,
  orbPosition: null,
  panelPosition: null,
};
function readWorkbenchPosition(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return null;
  return { x, y };
}
function getWorkbenchUiPrefs(): DirectorWorkbenchUiPrefs {
  try {
    const vars = getVariables({ type: 'script', script_id: getScriptId() }) as Record<string, any>;
    const saved = vars?.[DIRECTOR_WORKBENCH_UI_KEY];
    if (!saved || typeof saved !== 'object') return { ...DEFAULT_WORKBENCH_UI_PREFS };
    return {
      themeMode: saved.themeMode === 'day' || saved.themeMode === 'night' ? saved.themeMode : 'follow',
      compactThumbnails: typeof saved.compactThumbnails === 'boolean' ? saved.compactThumbnails : true,
      orbPosition: readWorkbenchPosition(saved.orbPosition),
      panelPosition: readWorkbenchPosition(saved.panelPosition),
    };
  } catch (error) {
    console.warn(`${TAG}读取工作台偏好失败:`, error);
    return { ...DEFAULT_WORKBENCH_UI_PREFS };
  }
}
function saveWorkbenchUiPrefs(prefs: DirectorWorkbenchUiPrefs) {
  try {
    insertOrAssignVariables(
      {
        [DIRECTOR_WORKBENCH_UI_KEY]: {
          themeMode: prefs.themeMode === 'day' || prefs.themeMode === 'night' ? prefs.themeMode : 'follow',
          compactThumbnails: prefs.compactThumbnails !== false,
          orbPosition: readWorkbenchPosition(prefs.orbPosition),
          panelPosition: readWorkbenchPosition(prefs.panelPosition),
        },
      },
      { type: 'script', script_id: getScriptId() },
    );
  } catch (error) {
    console.warn(`${TAG}保存工作台偏好失败:`, error);
  }
}
interface DirectorConfig {
  image_enabled: boolean;
  bgm_enabled: boolean;
  tts_enabled: boolean;
  debug_toast: boolean;
  /** 每幕并发拍摄的机位数量 (默认 3 台机位多视角抽卡) */
  camera_count: number;
}
function getDirectorConfig(): DirectorConfig {
  const isDev = getSessionPrefix() === 'dyt-dev-';
  const defaults: DirectorConfig = { image_enabled: true, bgm_enabled: true, tts_enabled: true, debug_toast: isDev, camera_count: 3 };
  try {
    const vars = getVariables({ type: 'script', script_id: getScriptId() }) as Record<string, any>;
    const saved = vars?.[DIRECTOR_CONFIG_KEY];
    if (saved && typeof saved === 'object') {
      const cnt = Number(saved.camera_count);
      return {
        image_enabled: saved.image_enabled !== false,
        bgm_enabled: saved.bgm_enabled !== false,
        tts_enabled: saved.tts_enabled !== false,
        debug_toast: typeof saved.debug_toast === 'boolean' ? saved.debug_toast : isDev,
        camera_count: Number.isInteger(cnt) && cnt >= 1 && cnt <= 3 ? cnt : 3,
      };
    }
  } catch {
    /* ignore */
  }
  return defaults;
}
function getActiveTools() {
  const cfg = getDirectorConfig();
  return TOOLS.filter(t => {
    const n = t.function.name;
    if (!cfg.image_enabled && (n === 'show_image' || n === 'pick_palette' || n === 'get_poses')) return false;
    if (!cfg.bgm_enabled && (n === 'play_music' || n === 'get_bgm_candidates')) return false;
    if (!cfg.tts_enabled && n === 'speak') return false;
    return true;
  });
}
/** 登记/执行前的开关校验: 与 getActiveTools 同一套映射, 防止关掉的工具被迟到回包再次执行 */
function toolEnabled(name: string): boolean {
  const cfg = getDirectorConfig();
  if (!cfg.image_enabled && (name === 'show_image' || name === 'pick_palette' || name === 'get_poses')) return false;
  if (!cfg.bgm_enabled && (name === 'play_music' || name === 'get_bgm_candidates')) return false;
  if (!cfg.tts_enabled && name === 'speak') return false;
  return true;
}
/**
 * 开关代次: 关掉某能力就推进对应代次, 使"开关关闭前已发出"的在途出图/配乐/语音全部作废.
 * 之后即使立刻重新打开, 旧请求也因代次不符而不再落盘/播放 (只有新发起的请求才使用新代次).
 */
const toolToggleGen = { image: 0, bgm: 0, tts: 0 };
type ToolToggleSnapshot = { image: number; bgm: number; tts: number };
/** 工具当前是否可用且开关代次仍是起跑快照: 关闭再立刻重开, 旧的导演决策照样被拒 */
function toolEnabledForSnapshot(name: string, snap?: ToolToggleSnapshot): boolean {
  if (!toolEnabled(name)) return false;
  if (!snap) return true;
  const imageTool = name === 'show_image' || name === 'pick_palette' || name === 'get_poses';
  const bgmTool = name === 'play_music' || name === 'get_bgm_candidates';
  if (imageTool && toolToggleGen.image !== snap.image) return false;
  if (bgmTool && toolToggleGen.bgm !== snap.bgm) return false;
  if (name === 'speak' && toolToggleGen.tts !== snap.tts) return false;
  return true;
}
/** 语音意图令牌 (按聊天+楼层): speak 发起时生成, 关开关/重跑/切聊天即作废 (声明前移, 供 updateConfig 清理) */
const voiceIntentTokens = new Map<string, string>();
/** 语音意图键 (拼接 `${chatId}:${floor}`) */
const voiceIntentKey = (chatId: string, floor: number) => `${chatId}:${floor}`;
function updateConfig(patch: Partial<DirectorConfig>): DirectorConfig {
  const next = { ...getDirectorConfig(), ...patch };
  insertOrAssignVariables({ [DIRECTOR_CONFIG_KEY]: next }, { type: 'script', script_id: getScriptId() });
  if (patch.image_enabled === false) {
    toolToggleGen.image++;
    // 取消全部在途拍摄: 迟到的机位/裁判回包都不再上屏, 并把还在转圈的加载卡片清掉
    const stuck = [...activeShootingFloors.values()];
    for (const job of stuck) job.cancelled = true;
    activeShootingFloors.clear();
    const chatId = getCurrentChatIdSafe();
    for (const job of stuck) {
      if (chatId && job.chatId && job.chatId !== chatId) continue;
      removeDirectorImageCard(job.floor, job.actionKey);
      // 本楼若还有语音, 退回底部纯语音胶囊, 不因关图像丢台词
      const voice = floorVoiceMap.get(job.floor);
      if (voice && chatId && getLiveFloorSwipe(job.floor) !== null) {
        upsertDirectorVoicePill(job.floor, voice.actionKey, voice.character, voice.line, voice.audioPath);
      }
    }
    notifyWorkbench();
  }
  if (patch.tts_enabled === false) {
    toolToggleGen.tts++;
    // 作废所有楼层的语音意图令牌: 关闭前已发出的合成回包不再写盘/显示/自动播放
    voiceIntentTokens.clear();
  }
  if (patch.bgm_enabled === false) {
    // 关开关: 撤销在途搜曲 (令牌作废, 回包不再落盘/播放), 但保留当前在播曲目状态, 重新开启后可继续显示
    toolToggleGen.bgm++;
    if (pendingBgm) {
      pendingBgm = null;
      notifyWorkbench();
    }
  }
  console.info(`${TAG}配置已更新`);
  notifyWorkbench();
  return next;
}

/** 聊天变量: 当前色卡 / 最近一张有效成图 / 最近 2 楼已用机位 / 楼层剧照持久化索引 (均按 boundChatId 分片存放) */
const CHAT_PALETTE_KEY = '导演台当前色卡';
const CHAT_LAST_IMAGE_KEY = '导演台最近成图';
const CHAT_RECENT_CAMERAS_KEY = '导演台最近机位';
const CHAT_SHOTS_INDEX_KEY = '导演台楼层剧照索引';
const CHAT_VOICES_INDEX_KEY = '导演台楼层语音索引';
const GALLERY_FOLDER_NAME = 'ganggang-director-shots';
/** 正在后台出图的楼层集合 (供悬浮球角标显示在途拍摄数); 带楼层/actionKey/聊天, 关开关时能精确定位加载卡片 */
type ShotSelection = { idx: number; userPicked?: boolean; judgeReason?: string };
type ShootingJob = { id: string; cancelled: boolean; selection: ShotSelection; floor: number; actionKey: string; chatId: string };
const activeShootingFloors = new Map<string, ShootingJob>();
const shotFloorKey = (chatId: string, floor: number) => JSON.stringify([chatId, floor]);
// getRandomValues 也适用于局域网 HTTP；同楼、同机位、同文件名的重拍必须有独立身份。
const newShotGeneration = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');

/**
 * 聊天 epoch: 入队/起任务时绑定, CHAT_CHANGED 或 pagehide 后所有旧任务作废 (回到同一聊天 A 也不复活).
 * 读/写/提交前一律 chatEpochOk(任务绑定的 epoch), 且 epoch 与聊天 / 楼层 / swipe 同时校验.
 */
let chatEpochState = { chatId: '', epoch: 0 };
function bindChatEpoch(): { chatId: string; epoch: number } {
  const chatId = getCurrentChatIdSafe();
  if (chatEpochState.chatId !== chatId) chatEpochState = { chatId, epoch: chatEpochState.epoch + 1 };
  return chatEpochState;
}
function chatEpochOk(token: { chatId: string; epoch: number } | undefined | null): boolean {
  return !!token && chatEpochState.chatId === token.chatId && chatEpochState.epoch === token.epoch && getCurrentChatIdSafe() === token.chatId;
}
let disposed = false;
function disposeDirectorInstance(): void {
  disposed = true;
  chatEpochState = { chatId: chatEpochState.chatId, epoch: chatEpochState.epoch + 1 };
  currentBgmState = null;
  pendingBgm = null;
  activeShootingFloors.clear();
  floorVoiceMap.clear();
  if (activeReview) activeReview.invalidated = true;
}

/** 6 种电影机位硬轮换池 (吸收 director-camera 情绪→机位映射 + shot-director 具体空间遮挡语法) */
const CAMERA_POOL = [
  {
    id: 'ots_closeup',
    name: '越肩特写',
    mood: '暧昧/试探/温柔对视',
    prompt: '越肩近景特写（Over-the-Shoulder Close-up），前景一侧是另一人略微虚化的肩颈与发丝，焦点精准锁在主体眼神与微表情上，切掉下半身',
  },
  {
    id: 'foreground_occlusion',
    name: '前景遮挡局部特写',
    mood: '克制/心动/递物细节',
    prompt: '前景局部遮挡近景特写，画面左下或右下角用虚化前景物件（杯沿/伞檐/门框/桌角/台灯边）切出一角纵深，聚焦手部微动作与半张侧脸表情',
  },
  {
    id: 'low_angle_up',
    name: '低机位微仰拍',
    mood: '压迫/气场/身高差/逆光',
    prompt: '低机位微仰斜拍，从腰部或桌面高度斜向上仰视，突出人物身高落差与肩线压迫感，上方留出通透逆光天空或顶灯光晕',
  },
  {
    id: 'high_angle_down',
    name: '高角度斜俯拍',
    mood: '慵懒/倦怠/窝沙发/脆弱',
    prompt: '高角度 45 度斜俯拍，从斜上方俯视人物蜷坐或倚靠的慵懒轮廓与环境光影，打破平视对称感',
  },
  {
    id: 'diagonal_two_shot',
    name: '斜侧近景双人',
    mood: '对峙/并肩/呼吸贴近',
    prompt: '45 度斜侧切入的近景构图，人物一前一后形成斜向纵深而非左右平排站桩，突出视线交错与近距离呼吸感',
  },
  {
    id: 'wide_negative_space',
    name: '大留白情绪中景',
    mood: '转场/余韵/孤独/街景',
    prompt: '三分法偏置大留白情绪中景，人物只占画面约三分之一，另外三分之二用通透的环境光影、建筑线条或夜空留白渲染氛围',
  },
] as const;

type CameraTypeId = (typeof CAMERA_POOL)[number]['id'];

function pickMultiCameras(
  requestedType: string | undefined,
  requestedCamera: string,
  recentIds: string[],
  count: number,
): { id: CameraTypeId; name: string; finalCamera: string; autoRotated: boolean }[] {
  const first = pickRotatedCamera(requestedType, requestedCamera, recentIds);
  const result = [first];
  const used = new Set<string>([first.id]);
  const recentSet = new Set(recentIds.slice(-2));
  // 优先选非最近用过的互补机位，不够再从剩余池子补齐
  const prefer = CAMERA_POOL.filter(c => !used.has(c.id) && !recentSet.has(c.id));
  const rest = CAMERA_POOL.filter(c => !used.has(c.id) && recentSet.has(c.id));
  const candidates = [...prefer, ...rest];
  for (const c of candidates) {
    if (result.length >= count) break;
    used.add(c.id);
    result.push({ id: c.id, name: c.name, finalCamera: c.prompt, autoRotated: true });
  }
  return result;
}

function pickRotatedCamera(
  requestedType: string | undefined,
  requestedCamera: string,
  recentIds: string[],
): { id: CameraTypeId; name: string; finalCamera: string; autoRotated: boolean } {
  const recentSet = new Set(recentIds.slice(-2));
  const hit = CAMERA_POOL.find(c => c.id === requestedType);
  const looksBoring = !requestedCamera || /平视.*全景|正面全身|摆拍/.test(requestedCamera);
  if (hit && !recentSet.has(hit.id) && !looksBoring) {
    return { id: hit.id, name: hit.name, finalCamera: requestedCamera, autoRotated: false };
  }
  const available = CAMERA_POOL.filter(c => !recentSet.has(c.id));
  const fallback = available[Math.floor(Math.random() * available.length)] || CAMERA_POOL[0];
  const merged =
    !looksBoring && requestedCamera
      ? `${fallback.prompt}；补充要求：${requestedCamera}`
      : fallback.prompt;
  return { id: fallback.id, name: fallback.name, finalCamera: merged, autoRotated: true };
}
/** 素材库请求超时: 拿不到就降级/报错, 不拖全局队列 */
const ASSETS_TIMEOUT_MS = 1500;

/** 导演人设与判断规则, 随每楼请求注入 (the host 侧 Agent preset 之上) */
const DIRECTOR_RULES = `你是酒馆剧情的幕后导演, 每读完毕一楼剧情, 决定现实中要不要呈现画面或音乐。

判断规则:
- 关键楼 (考虑 show_image): 强情绪转折、新地点/新角色登场、重要物件或承诺、战斗或亲密时刻、有明确"画面感"的描写。
- 过场楼 (通常 nothing): 日常对话、内心独白、信息量低、赶路或等待。
- play_music 只在场景基调明确变化时给 (新场景、氛围转折); 同一场景不重复给同一首。切歌前优先调 get_bgm_candidates({ mood }) 从用户的精选网易云歌单里挑一首最贴合氛围的歌，再把 song_id / title / artist 传给 play_music 播放。
- speak (角色专属回复提示音): 如果本楼有鲜活的角色对白，优先挑最抓人的 1 句极短台词 (严格 ≤20 字) 调 speak 用角色声音轻播一声，替代冰冷回复提示音（可与 show_image / play_music 同一楼同时调用，互不冲突）；纯旁白或平淡楼不调。
- show_image 要给出画面主体与视觉提示词 (场景/人物动作/氛围, 中文)。
- 宁可安静也不要硬凑: 没有合适的呈现就 nothing。

出图配方 (show_image):
- 单瞬间原文切片: show_image 的 prompt 优先直接剪出本楼最有张力的 1~2 个自然段原文细节 (约 150~300 字, 保留感官细节、去掉前后无关时间点与手机消息), 不要过度概括成干瘪摘要, 也不要硬塞整楼多个时间点。
- 色卡粘性: 同场景/同时间段默认延续当前聊天已定的色卡 (无需每楼重抽, 也不要在 show_image 里自己编色卡); 仅在地点、时间或氛围发生明显变化时, 才先调 pick_palette 换一套新色卡。
- 镜头与姿势防无聊铁律 (严禁平视摆拍全景! 禁止写"电影感/高级/4K"等空话, 必须写具体空间与遮挡):
  - 每次 show_image 必须从以下 6 种机位中选择 camera_type（且严禁复用本楼提示里列出的「最近已用机位」）：
    · ots_closeup（越肩特写）：暧昧/试探/温柔对视
    · foreground_occlusion（前景遮挡局部特写）：克制/心动/递物细节
    · low_angle_up（低机位微仰拍）：压迫/气场/身高差/逆光
    · high_angle_down（高角度斜俯拍）：慵懒/倦怠/窝沙发/脆弱
    · diagonal_two_shot（斜侧近景双人）：对峙/并肩/呼吸贴近
    · wide_negative_space（大留白情绪中景）：转场/余韵/孤独/街景
  - 遇到强亲密或大幅度肢体互动戏，可先调 get_poses（双人查 group="couple"，单人查 "upper"/"standard"）传 pose_id；日常对话戏优先靠 camera_type + camera 电影机位轮换。
- 参考图与上一幕策略: 优先用「角色四视图 + 服装锁定 + 色卡粘性 + 电影机位轮换」保证一致性与高级感; use_prev_image 默认务必为 false (避免把两楼画成找不同)。

查资料 (信息不足时先查, 不要自己猜):
- 不确定"上一幕/此前剧情"时, 先调 get_story_context。
- 不确定"在场人物/关系/性格/世界观"时, 先调 get_character_info。
- 出图要锁定"当前穿着/外观"时, 先调 get_outfit。
- 查不到 (source 为 none / 返回空) 就明确说"信息不足, 本楼不演", 调 nothing; 绝不自己编造人物、前情或服装。
- 查资料不计入"呈现动作", 查完按结果再决定 nothing / show_image / play_music。

换装 (get_wardrobe / set_outfit):
- 剧情明确写「换衣服/换了身衣服」→ 按剧情描述调 get_wardrobe, 命中后 set_outfit 记下这一套。
- 剧情首次出现某角色的具体穿着 (且不是衣柜套装) 或换装/跨天换衣时 → 先调一次 set_outfit({ character, custom_outfit }) 把原文里的完整服装描述锁定下来。
- 未换装的后续楼层无需重调 set_outfit; 系统会在 show_image 出图时自动强制带上已锁定的服装描述, 不会飘。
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
      description: '在现实中真实绘制并呈现一幅画面 (后台异步出图, 会自动贴到对应楼层下方)',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: '画面主体' },
          camera_type: {
            type: 'string',
            enum: ['ots_closeup', 'foreground_occlusion', 'low_angle_up', 'high_angle_down', 'diagonal_two_shot', 'wide_negative_space'],
            description: '必填: 电影机位类型 (不得重复本聊天最近 2 楼已用机位)',
          },
          camera: {
            type: 'string',
            description: '必填: 具体空间与遮挡镜头描述 (禁止写"电影感/高级"空话, 禁止平视摆拍全景)',
          },
          prompt: {
            type: 'string',
            description:
              '视觉提示词: 优先直接剪出本楼最有张力的 1~2 个自然段原文细节 (约 150~300 字, 保留感官细节, 去掉无关时间点与手机消息), 再加场景/人物动作/构图/光线/氛围',
          },
          pose_id: {
            type: 'string',
            description: '推荐: 从 get_poses 选中的姿势 id (如双人斜侧/俯视/仰视姿势照, 作为第 3 张姿势机位参考)',
          },
          characters: {
            type: 'array',
            items: { type: 'string' },
            description: '可选: 出场角色名或 id (最多 2 个, 如 ["dgou", "杠杠"]), 用于挂载角色四视图参考',
          },
          outfit_ids: {
            type: 'array',
            items: { type: 'string' },
            description: '可选: 服装 id (来自 get_wardrobe / set_outfit); 省略时自动沿用当前聊天的造型记忆',
          },
          style: { type: 'string', description: '可选: 画风 id (如 style_kr_minimal / style_jp_painterly)' },
          use_prev_image: {
            type: 'boolean',
            description: '默认 false; 仅极端需要延续固定室内道具时传 true (一般不传, 避免两楼画成找不同)',
          },
        },
        required: ['subject', 'camera_type', 'camera', 'prompt'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_poses',
      description: '从姿势参考库 (1439 张, 含 275 张双人多角度姿势照) 按单双人/角度/关键词检索姿势候选 (只读查询)',
      parameters: {
        type: 'object',
        properties: {
          group: { type: 'string', enum: ['couple', 'upper', 'standard', 'sexy', 'all'], description: '双人互动选 couple, 单人半身特写选 upper, 单人全身选 standard' },
          keyword: { type: 'string', description: '可选: 分类或动作词 (如 贴脸 / 坐位 / 立位 / 侧卧 / 托腮)' },
          angle: { type: 'string', description: '可选: 推荐优先传 斜侧 / 俯视 / 仰视 打破平视无聊感' },
          limit: { type: 'number', description: '可选: 返回条数, 默认 8' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'pick_palette',
      description:
        '切换当前聊天的配色色卡: 从 Sakugabooru 实时抽一套 7 色大师色卡并记到本聊天。同场景/同时间段默认沿用已定色卡, 无需调用; 只有地点/时间/氛围明显变化时才调用',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '可选: 为什么换色卡 (一句话, 如 场景切换到雨夜天台)' },
          tags: { type: 'string', description: '可选: Sakugabooru 检索标签 (空格分隔); 省略用默认 character_acting lighting ...' },
          mood: { type: 'string', description: '可选: 氛围关键词 (如 冷雨夜 / 暖阳午后)' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_bgm_candidates',
      description: '从用户的精选网易云歌单中按场景氛围抽取候选歌曲列表 (只读查询, 挑好后再调 play_music)',
      parameters: {
        type: 'object',
        properties: {
          mood: { type: 'string', description: '当前场景氛围词 (如 暧昧微醺 / 古典安静 / 居家做饭 / 活力逛街 / 情绪冲突)' },
          playlist_id: { type: 'string', description: '可选: 指定歌单 ID' },
          count: { type: 'number', description: '可选: 返回候选首数, 默认 6' },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'play_music',
      description: '为当前场景真实检索并播放背景音乐 (仅在场景/情绪基调明显变化时切换, 优先传 get_bgm_candidates 返回的 song_id)',
      parameters: {
        type: 'object',
        properties: {
          mood: { type: 'string', description: '曲风与情绪 (如 深夜微凉 Lo-fi / 晴朗轻快钢琴)' },
          song_id: { type: 'string', description: '强烈推荐: 从 get_bgm_candidates 选中的网易云歌曲 song_id (一步直出播放链接)' },
          title: { type: 'string', description: '可选: 具体歌名' },
          artist: { type: 'string', description: '可选: 歌手或作曲家名' },
          action: { type: 'string', enum: ['play', 'stop'], description: '可选: 默认 play, 需要静默停止音乐时传 stop' },
        },
        required: ['mood'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'speak',
      description: '用角色专属音色轻播 1 句 ≤20 字的本楼短台词，替代冰冷的 AI 回复提示音 (纯旁白楼不调)',
      parameters: {
        type: 'object',
        properties: {
          character: { type: 'string', description: '说话的角色名或 id (如 谢昭南 / d狗 / 邹峥)' },
          line: { type: 'string', description: '本楼最抓人的 1 句极短台词，严格控制在 20 字以内' },
        },
        required: ['character', 'line'],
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
      description: '记录某角色当前穿的是哪一套或原文描写的服装 (按聊天写入, 用于保持换装连续性); outfit_id 与 custom_outfit 至少传一个',
      parameters: {
        type: 'object',
        properties: {
          character: { type: 'string', description: '角色 id 或名称' },
          outfit_id: { type: 'string', description: '可选: 衣柜条目 id (来自 get_wardrobe)' },
          custom_outfit: {
            type: 'string',
            description: '可选: 当角色穿的是剧情原文描写的衣服、未从衣柜挑选时, 直接传入完整服装描述进行锁定',
          },
          reason: { type: 'string', description: '可选: 为什么换这套 (一句话)' },
        },
        required: ['character'],
        additionalProperties: false,
      },
    },
  },
];

/**
 * 演出类工具白名单 (阶段 3): 只有这些工具才登记进动作登记表.
 * nothing 与只读查询类工具 (get_story_context 等) 均不登记; speak 未启用, 留作后续接入.
 */
const PERFORMANCE_TOOLS = new Set(['show_image', 'play_music', 'speak']);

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
    const resp = await fetchDirectorApi(BRIDGE_URL, {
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
async function postChatWithRetry(
  messages: ChatMessage[], host_session: DshSession, tools: typeof TOOLS | undefined, sourceIsCurrent: () => boolean,
): Promise<BridgeResponse | null> {
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    if (!sourceIsCurrent()) return null;
    try {
      return await postChat(messages, host_session, tools);
    } catch (error) {
      if (!sourceIsCurrent()) return null;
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
async function runDirectorRound(
  dyt_chat_id: string,
  base_request_id: string,
  messages: ChatMessage[],
  sourceIsCurrent: () => boolean,
  epochToken: { chatId: string; epoch: number },
) {
  let session_id: string | undefined;
  const boundChatId = dyt_chat_id.replace(/^dyt-(?:dev-)?/, '');
  // 本回合已执行过的演出工具: 同工具每回合最多一次 (迟到回包里的重复调用也不再执行)
  const performedTools = new Set<string>();
  // 回合起跑时的开关代次快照: 等待响应期间关掉再重开, 旧决策也不得生效
  const roundToggleGen: ToolToggleSnapshot = { ...toolToggleGen };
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
      const activeTools = isLastRound ? undefined : getActiveTools();
      const resp = await postChatWithRetry(messages, host_session, activeTools, sourceIsCurrent);
      if (!resp || !sourceIsCurrent()) return false;
      session_id = resp.bridge?.session_id ?? resp.host_session?.session_id ?? session_id;

      const choice = resp.choices?.[0]?.message;
      if (!choice) {
        throw new Error('桥返回缺少 choices[0].message');
      }

      if (choice.tool_calls?.length) {
        // 收尾轮 (不再提供工具) 的延迟回包带着 tool_calls: 不登记、不执行、不继续对话, 直接结束本回合
        if (isLastRound) {
          console.warn(`${TAG}收尾轮返回异常 tool_calls (${choice.tool_calls.length}), 拒绝执行`);
          beacon(`reject_tool_calls ${base_request_id}`);
          return true;
        }
        messages.push(choice);
        for (const call of choice.tool_calls) {
          // 同批前一个查询也可能 await；旧剧情/旧 epoch 不得登记动作或触发媒体。
          if (!sourceIsCurrent() || !chatEpochOk(epochToken)) return false;
          // 同一回合同一工具只演一次: 重复调用只回执, 不再执行
          const duplicatedPerformance = PERFORMANCE_TOOLS.has(call.function.name) && performedTools.has(call.function.name);
          beacon(`tool ${base_request_id} ${call.function.name}`);
          const actionKey = `${dyt_chat_id}:${base_request_id}:${call.function.name}`;
          // 仅演出类工具登记动作 (查询类/ nothing 不登记); 提前登记以便异步出图回调核对是否已被重 roll 作废.
          // 登记与执行前都校验开关: 关掉的能力不登记、不执行 (关闭再开启前已在途的调用同样被拦下)
          const enabledNow = toolEnabledForSnapshot(call.function.name, roundToggleGen);
          if (PERFORMANCE_TOOLS.has(call.function.name) && enabledNow && !duplicatedPerformance) {
            performedTools.add(call.function.name);
            const [floorStr, swipeStr] = base_request_id.split('-');
            recordAction({
              key: actionKey,
              // 存裸 chat_id (不带 dyt-/dyt-dev- 前缀), 与入队绑定/作废事件里的裸 chat_id 一致
              chat_id: dyt_chat_id.replace(/^dyt-(?:dev-)?/, ''),
              floor: Number(floorStr),
              swipe: Number(swipeStr) || 0,
              tool: call.function.name,
            });
          }
          // 先真实执行 (查询类 await 取资料 / show_image 异步提交后台出图并立即回填)
          const content = await executeToolCall(call, base_request_id, boundChatId, actionKey, duplicatedPerformance, epochToken, roundToggleGen);
          if (!sourceIsCurrent() || !chatEpochOk(epochToken)) return false;
          messages.push({ role: 'tool', tool_call_id: call.id, content });
        }
        continue;
      }

      // 不打印导演正文 (可能复述剧情), 只留回合完成标记
      console.info(`${TAG}导演回合完成 (${base_request_id})`);
      beacon(`done ${base_request_id}`);
      return true;
    }
    // 正常情况下最后一轮不给工具, 不会走到这里; 兜底提示
    recordDebugFailure({ code: 'max_rounds', message: `导演回合超过 ${MAX_ROUNDS} 轮` });
    console.warn(`${TAG}导演回合超过 ${MAX_ROUNDS} 轮, 放弃等待`);
    toastr.warning(toastText(`导演回合超过 ${MAX_ROUNDS} 轮, 放弃等待`), TAG);
    return true;
  } catch (error) {
    recordDebugFailure(error);
    throw error;
  } finally {
    emitDebugTrace(base_request_id);
  }
}

const DYT_STYLE_ID = 'dyt-story-ui-style';

/** 复用「杠杠の生图机」优雅无边框内联插图 UI 规范，无缝融入 SillyTavern 主题 */
function ensureDirectorStyles(doc: Document) {
  if (doc.getElementById(DYT_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = DYT_STYLE_ID;
  style.textContent = `
@keyframes dyt-spin { to { transform: rotate(360deg); } }
.dyt-image-card {
  display: block;
  margin: 0.75em 0;
  padding: 0;
  border: 0;
  background: transparent;
  box-shadow: none;
  touch-action: manipulation;
}
.dyt-loading-row {
  display: inline-flex;
  align-items: center;
  gap: 0.5em;
  color: var(--SmartThemeBodyColor, inherit);
  font-size: 0.88em;
  opacity: 0.72;
}
.dyt-spinner {
  width: 0.9em;
  height: 0.9em;
  flex: 0 0 auto;
  border: 2px solid currentColor;
  border-right-color: transparent;
  border-radius: 50%;
  animation: dyt-spin 0.8s linear infinite;
}
.dyt-failed-row {
  color: var(--SmartThemeQuoteColor, #d66);
  font-size: 0.88em;
  opacity: 0.85;
}
.dyt-media {
  position: relative;
  display: block;
  width: fit-content;
  max-width: 100%;
  margin: 0 auto;
}
.dyt-inline-img {
  display: block;
  width: auto;
  max-width: 100%;
  max-height: 70vh;
  margin: 0 auto;
  border-radius: 0.35em;
  object-fit: contain;
  cursor: zoom-in;
}
.dyt-nav-overlay {
  position: absolute;
  z-index: 2;
  top: 50%;
  left: 0;
  right: 0;
  display: flex;
  box-sizing: border-box;
  align-items: center;
  justify-content: space-between;
  padding: 0 0.45rem;
  transform: translateY(-50%);
  pointer-events: none;
}
.dyt-nav-btn {
  width: 2rem;
  height: 2rem;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: rgb(0 0 0 / 42%);
  color: #fff;
  cursor: pointer;
  font-size: 1.15rem;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  pointer-events: auto;
  transition: background 0.15s ease;
}
.dyt-nav-btn:hover, .dyt-nav-btn:focus-visible { background: rgb(0 0 0 / 68%); }
.dyt-actions {
  position: absolute;
  z-index: 2;
  right: 0.45rem;
  bottom: 0.45rem;
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 0.22rem 0.32rem;
  border-radius: 999px;
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 78%, transparent);
  backdrop-filter: blur(6px);
  color: #fff;
  font-size: 0.78rem;
}
.dyt-count {
  padding: 0 0.35rem;
  color: rgba(255, 255, 255, 0.88);
  white-space: nowrap;
  user-select: none;
}
.dyt-act-btn {
  width: 1.75rem;
  height: 1.75rem;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: rgb(255 255 255 / 14%);
  color: #fff;
  cursor: pointer;
  font-size: 0.88rem;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  text-decoration: none;
}
.dyt-act-btn:hover { background: rgb(255 255 255 / 28%); }
.dyt-act-btn--confirm,
.dyt-act-btn--confirm:hover {
  background: rgb(214 92 80 / 62%);
  color: #fff;
  box-shadow: inset 0 0 0 1px rgb(255 255 255 / 28%);
}
.dyt-caption {
  max-width: 42rem;
  margin: 0.45em auto 0;
  color: var(--SmartThemeEmColor, #aaa);
  font-size: 0.86em;
  line-height: 1.45;
  text-align: center;
}
.dyt-voice-pill {
  margin-top: 0.55em;
  display: inline-flex;
  align-items: center;
  gap: 0.4em;
  padding: 0.22em 0.72em;
  border-radius: 999px;
  border: 1px solid var(--SmartThemeBorderColor, rgba(255,255,255,0.16));
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 55%, transparent);
  color: var(--SmartThemeBodyColor, inherit);
  font-size: 0.82em;
  opacity: 0.85;
  cursor: pointer;
  max-width: 100%;
  line-height: 1.2;
  box-sizing: border-box;
  text-align: left;
  font-family: inherit;
  transition: background 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
}
.dyt-voice-pill:hover { opacity: 1; border-color: var(--SmartThemeQuoteColor, #8ab4f8); }
.dyt-voice-pill--playing {
  opacity: 1;
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 72%, transparent);
}
.dyt-voice-overlay {
  position: absolute;
  z-index: 2;
  left: 0.45rem;
  bottom: 0.45rem;
  display: inline-flex;
  align-items: center;
  gap: 0.36rem;
  max-width: calc(100% - 8.2rem);
  padding: 0.22rem 0.62rem 0.22rem 0.34rem;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 78%, transparent);
  backdrop-filter: blur(6px);
  color: #fff;
  font-size: 0.78rem;
  line-height: 1.2;
  cursor: pointer;
  box-sizing: border-box;
  text-align: left;
  font-family: inherit;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.dyt-voice-overlay:hover {
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 88%, transparent);
  border-color: rgba(255, 255, 255, 0.34);
}
.dyt-voice-overlay--playing {
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 64%, transparent);
}
.dyt-voice-icon {
  width: 1.45rem;
  height: 1.45rem;
  flex: 0 0 auto;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.16);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 0.72rem;
  line-height: 1;
}
.dyt-voice-overlay--playing .dyt-voice-icon,
.dyt-voice-pill--playing .dyt-voice-icon {
  background: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 45%, transparent);
}
.dyt-voice-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.dyt-voice-text b { font-weight: 700; }
@media (max-width: 520px) {
  .dyt-voice-overlay {
    max-width: calc(100% - 7.2rem);
    font-size: 0.74rem;
  }
}
`;
  doc.head.appendChild(style);
}

/** 在楼层 .mes_text 底部插入/替换导演台图片卡片 (纯 DOM 呈现, 复刻生图机无边框优雅风格) */
function upsertDirectorImageCard(floor: number, html: string, actionKey?: string) {
  try {
    const doc = window.parent?.document;
    if (!doc) return;
    ensureDirectorStyles(doc);
    const mesText = doc.querySelector(`#chat .mes[mesid="${floor}"] .mes_text`);
    if (!mesText) return;
    let card = mesText.querySelector('.dyt-image-card') as HTMLElement | null;
    if (!card) {
      card = doc.createElement('div');
      card.className = 'dyt-image-card';
      mesText.appendChild(card);
    }
    if (actionKey) card.dataset.actionKey = actionKey;
    card.dataset.dytInstance = INSTANCE_ID;
    // 撤图/作废/停播时即使卡片 DOM 已被移除也能命中: 记住每张卡片上的语音地址
    card
      .querySelectorAll<HTMLElement>('.dyt-voice-overlay[data-voice-url], .dyt-voice-pill[data-voice-url]')
      .forEach(el => rememberMediaUrl(el.dataset.voiceUrl));
    card.querySelectorAll<HTMLImageElement>('img.dyt-inline-img[src]').forEach(img => rememberMediaUrl(img.getAttribute('src')));
    card.innerHTML = html;
    // 重建 DOM 时旧节点 (可能正拖着在播语音) 一并注销
    for (const url of [...mediaUrlRegistry]) {
      if (!doc.querySelector(`[data-voice-url="${cssAttrValue(url)}"]`)) mediaUrlTargets.delete(url);
    }
  } catch (error) {
    console.warn(`${TAG}渲染楼层图片卡片失败:`, error);
  }
}

/**
 * 媒体归属登记: 记住本实例渲染过的语音/图片地址, 供"按楼层或 URL 归属"的停播.
 * DOM 被移除 (撤图/删楼/重绘) 后, 仍能靠 actionKey / voice URL 找到并停掉对应的 ActiveVoicePlayback.
 */
const mediaUrlTargets = new Map<string, number>();
const mediaUrlRegistry = new Set<string>();
function rememberMediaUrl(url: string | null | undefined) {
  const u = String(url ?? '').trim();
  if (!u) return;
  mediaUrlTargets.set(u, mediaUrlTargets.get(u) ?? 0);
  mediaUrlRegistry.add(u);
  if (mediaUrlRegistry.size > 300) {
    for (const old of [...mediaUrlRegistry]) {
      if (mediaUrlRegistry.size <= 200) break;
      if (old !== activeVoicePlayback?.url) {
        mediaUrlRegistry.delete(old);
        mediaUrlTargets.delete(old);
      }
    }
  }
}
function isRegisteredMediaUrl(url: string): boolean {
  return mediaUrlTargets.has(String(url ?? '').trim());
}
function cssAttrValue(value: string): string {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
/** 停掉归属本实例的语音播放: 给了 floor/actionKey/url 就只停匹配的那一条 (DOM 已被移除也能命中) */
function stopVoicePlaybackWhere(floor?: number, actionKey?: string, urls: string[] = []) {
  const cur = activeVoicePlayback;
  if (!cur) return;
  const urlMatched = !!cur.url && (urls.includes(cur.url) || isRegisteredMediaUrl(cur.url));
  const elFloor = Number.isFinite(Number(cur.el.dataset?.voiceFloor))
    ? Number(cur.el.dataset?.voiceFloor)
    : cur.el instanceof HTMLElement
      ? Number(cur.el.closest('[mesid]')?.getAttribute('mesid'))
      : NaN;
  const floorMatched = typeof floor === 'number' && Number.isFinite(floor) && elFloor === floor;
  const keyMatched = !!actionKey && (cur.el.dataset?.actionKey ?? '') === actionKey;
  if (floorMatched || keyMatched || (urls.length ? urls.includes(cur.url) : urlMatched)) stopActiveVoicePlayback();
}

/** 移除楼层图片卡片; 若传入 expectedKey, 仅当卡片仍属于该旧 actionKey 时才删, 绝不误杀新 swipe 的卡片 */
function removeDirectorImageCard(floor: number, expectedKey?: string) {
  try {
    const doc = window.parent?.document;
    const card = doc?.querySelector(`#chat .mes[mesid="${floor}"] .mes_text .dyt-image-card`) as HTMLElement | null;
    if (!card) return;
    if (expectedKey && card.dataset.actionKey && card.dataset.actionKey !== expectedKey) return;
    card.remove();
  } catch {
    /* ignore */
  }
}

function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 弹窗文案统一转义 + 截断: 动态错误信息里的 HTML 片段不会被当成标签渲染 */
function toastText(s: unknown, max = 200): string {
  return escapeHtml(String(s ?? '').slice(0, max));
}

function isActionStillValid(actionKey: string, boundChatId: string): boolean {
  if (!chatBoundOk(boundChatId)) return false;
  const entry = actionLog.actions.find(a => a.key === actionKey);
  return !entry || entry.status === 'submitted';
}

/**
 * 楼层媒体代次 (单调递增): swipe/编辑/删楼/撤图时 bump, 使"作废前已发出"的在途出图/配音/配乐回包全部作废;
 * 之后同一楼新产生的合法演出用新代次正常执行与落盘 (不会像永久拉黑那样把该楼永久废掉).
 * 已从 actionLog 100 条窗口里被裁掉的旧动作, 其回包也因代次不符而无法复活媒体.
 */
let nextMediaGenSeq = 1;
const floorMediaGen = new Map<string, number>();
const actionMediaGen = new Map<string, number>();
const floorMediaKey = (chatId: string, floor: number) => `${chatId}:${floor}`;
function getFloorMediaGen(chatId: string, floor: number): number {
  return floorMediaGen.get(floorMediaKey(chatId, floor)) ?? 0;
}
function bumpFloorMediaGen(chatId: string, floor: number): number {
  const gen = nextMediaGenSeq++;
  floorMediaGen.set(floorMediaKey(chatId, floor), gen);
  if (floorMediaGen.size > 400) {
    const oldest = floorMediaGen.keys().next().value;
    if (typeof oldest === 'string') floorMediaGen.delete(oldest);
  }
  return gen;
}
/** 任务起跑时登记 actionKey 对应的楼层代次 (同一 actionKey 重跑时以最新一次为准) */
function bindActionMediaGen(actionKey: string, chatId: string, floor: number, mediaGen?: number): number {
  const gen = typeof mediaGen === 'number' ? mediaGen : getFloorMediaGen(chatId, floor);
  actionMediaGen.set(actionKey, gen);
  if (actionMediaGen.size > 400) {
    const oldest = actionMediaGen.keys().next().value;
    if (typeof oldest === 'string' && oldest !== actionKey) actionMediaGen.delete(oldest);
  }
  return gen;
}
/** 从 actionKey (`<聊天>:<楼层>-<swipe>[-m时间戳]:<工具>`) 取楼层 */
function floorFromActionKey(actionKey: string): number {
  return Number(actionKey.slice(actionKey.indexOf(':') + 1).split('-')[0]);
}
/** 当前聊天绑定的 epoch 副本; 任务各自持有入队时的 lease, 这里只给恢复/工作台这类非任务路径校验 */
function activeEpochFor(chatId: string): { chatId: string; epoch: number } {
  return { chatId, epoch: chatEpochState.chatId === chatId ? chatEpochState.epoch : -1 };
}
/**
 * 在途媒体是否仍有效: 聊天未切 + 动作仍 submitted + 楼层代次仍是起跑时那个.
 * expectedGen 省略时取 actionKey 登记过的代次, 没登记过 (旧路径) 按 0 兼容.
 */
function mediaStillValid(actionKey: string, boundChatId: string, expectedGen?: number): boolean {
  if (!chatBoundOk(boundChatId) || !isActionStillValid(actionKey, boundChatId)) return false;
  const gen = typeof expectedGen === 'number' ? expectedGen : (actionMediaGen.get(actionKey) ?? 0);
  return getFloorMediaGen(boundChatId, floorFromActionKey(actionKey)) === gen;
}

/** 阶段 2 真出图: 多机位并发提交给 5500 本地代理 (默认 3 机位), 先出先看 + 自动视觉裁判定稿 + 存酒馆图库 + 刷新恢复 */
interface MultiCameraShot {
  camId: string;
  camName: string;
  imageUrl: string;
  galleryUrl?: string;
  filename: string;
  refsText: string;
  sec: string;
}

interface PersistedFloorShot {
  generationId?: string; // 兼容旧索引，在首次操作时写入
  floor: number;
  swipe: number;
  subject: string;
  activeIdx: number;
  judgeReason?: string;
  shots: MultiCameraShot[];
  updatedAt: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** 持久化索引校验: 楼号/机位号必须是有限整数, 删除/重排后的脏索引一律丢弃 */
function isFloorNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000;
}
function toShotIndex(value: unknown, length: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(Math.floor(n), Math.max(0, length - 1)));
}

/** 跨端媒体地址归一: /out/ 一律走当前端 LOCAL_SVC_ORIGIN (手机局域网不再裂图); /user/images/ 原样; 其余合法 http(s) 原样 */
function resolveDirectorMediaUrl(rawUrl: string): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '';
  if (raw.startsWith('/user/images/')) return raw;
  try {
    const url = new URL(raw, LOCAL_SVC_ORIGIN);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    // 反斜杠/空白注入与控制字符一律拒绝
    if (/[\s\\]/.test(raw)) return '';
    if (url.pathname.startsWith('/out/')) return `${LOCAL_SVC_ORIGIN}${url.pathname}${url.search}`;
    // 相对路径 (非 /out/、非 /user/images/) 不当作媒体地址
    if (!/^https?:\/\//i.test(raw)) return '';
    return url.href;
  } catch {
    return /^https?:\/\//i.test(raw) ? raw : '';
  }
}

/** 复用生图机成熟协议: 把定稿图 POST /api/images/upload 永久存进酒馆图库，返回 /user/images/... 相对路径 */
async function uploadShotToTavernGallery(shot: MultiCameraShot): Promise<string> {
  if (shot.galleryUrl) return shot.galleryUrl;
  try {
    const parentWin = window.parent as any;
    const headers = parentWin?.SillyTavern?.getRequestHeaders?.() ?? (SillyTavern as any)?.getRequestHeaders?.();
    if (!headers) return '';
    const imageUrl = resolveDirectorMediaUrl(shot.imageUrl);
    if (!imageUrl) return '';
    const imgResp = await fetch(imageUrl);
    if (!imgResp.ok) return '';
    const blob = await imgResp.blob();
    const base64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
    const format = blob.type.includes('jpeg') ? 'jpg' : blob.type.includes('webp') ? 'webp' : 'png';
    const fname = (shot.filename || `director-${Date.now()}.${format}`).replace(/[^A-Za-z0-9._-]/g, '_');
    const upResp = await (parentWin?.fetch ?? fetch)('/api/images/upload', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: base64, format, ch_name: GALLERY_FOLDER_NAME, filename: fname }),
    });
    if (!upResp.ok) return '';
    const data = (await upResp.json().catch(() => ({}))) as any;
    const rawPath = String(data?.path ?? '').trim();
    if (!rawPath) return '';
    const relUrl = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    beacon(`gallery_ok ${fname} -> ${relUrl}`);
    return relUrl;
  } catch (error) {
    console.warn(`${TAG}上传酒馆图库跳过 (降级本地 URL):`, error);
    return '';
  }
}

function savePersistedFloorShot(boundChatId: string, entry: PersistedFloorShot) {
  try {
    if (!chatBoundOk(boundChatId) || !isFloorNumber(entry.floor) || !isFloorNumber(entry.swipe)) return;
    const cur = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, boundChatId) ?? {};
    const next: Record<string, PersistedFloorShot> = { ...(cur && typeof cur === 'object' ? cur : {}) };
    const key = `${entry.floor}:${entry.swipe}`;
    const oldEntry = next[key];
    // 拍摄收尾或内嵌卡片可能持有旧快照；不可抹掉同代其他机位已归档的 URL。
    next[key] = !entry.generationId || oldEntry?.generationId !== entry.generationId ? entry : {
      ...entry,
      activeIdx: toShotIndex(entry.activeIdx, entry.shots.length),
      shots: entry.shots.map((shot, i) => {
        const old = oldEntry.shots?.[i];
        return !shot.galleryUrl && old?.galleryUrl && sameGalleryShot(old, shot) ? { ...shot, galleryUrl: old.galleryUrl } : shot;
      }),
    };
    // 最近成图/最近机位跟随最终选中 (用户手动切换、裁判定稿、恢复后补归档都走这里)
    writeLastImageFor(boundChatId, entry);
    writeRecentCamerasFor(boundChatId, entry);
    // 只保留最近 80 幕防变量膨胀
    const keys = Object.keys(next);
    if (keys.length > 80) {
      keys
        .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0))
        .slice(0, keys.length - 80)
        .forEach(k => delete next[k]);
    }
    writeChatScopedVar(CHAT_SHOTS_INDEX_KEY, boundChatId, next);
    notifyWorkbench();
  } catch (error) {
    console.warn(`${TAG}保存楼层剧照索引失败:`, error);
  }
}

/** 最近成图 / 最近机位: 只记录最终选中的那一机位 (而非先回包的第 1 台) */
function writeLastImageFor(boundChatId: string, entry: PersistedFloorShot) {
  const idx = toShotIndex(entry.activeIdx, entry.shots.length);
  const shot = entry.shots[idx] ?? entry.shots[0];
  if (!shot?.filename) return;
  writeChatScopedVar(CHAT_LAST_IMAGE_KEY, boundChatId, {
    filename: String(shot.filename),
    floor: entry.floor,
    swipe: entry.swipe,
    camera: String(shot.camId ?? ''),
    updated_at: Date.now(),
  });
}
function writeRecentCamerasFor(boundChatId: string, entry: PersistedFloorShot) {
  const shot = entry.shots[toShotIndex(entry.activeIdx, entry.shots.length)] ?? entry.shots[0];
  const camId = String(shot?.camId ?? '').trim();
  if (!camId) return;
  const prev = readChatScopedVar<string[]>(CHAT_RECENT_CAMERAS_KEY, boundChatId);
  const list = Array.isArray(prev) ? prev.filter(x => typeof x === 'string') : [];
  // 同一楼重复刷新只保留一条
  const nextRecent = [...list.filter(id => id !== camId), camId].slice(-2);
  if (nextRecent.join('|') === list.slice(-2).join('|')) return;
  writeChatScopedVar(CHAT_RECENT_CAMERAS_KEY, boundChatId, nextRecent);
}

/** 撤图时同步清掉历史引用: 最近成图若属于该楼则删除, 最近机位退回本聊天仍在的其他机位 */
function clearHistoryRefsForFloor(chatId: string, floor: number) {
  try {
    const last = readChatScopedVar<{ floor?: number }>(CHAT_LAST_IMAGE_KEY, chatId);
    if (last && Number(last.floor) === floor) writeChatScopedVar(CHAT_LAST_IMAGE_KEY, chatId, null);
    const index = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, chatId);
    const remaining = Object.values(index ?? {})
      .filter(e => e && e.floor !== floor)
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
    const keep: string[] = [];
    for (const e of remaining) {
      const camId = String(e.shots?.[toShotIndex(e.activeIdx, e.shots.length)]?.camId ?? '').trim();
      if (camId && !keep.includes(camId)) keep.push(camId);
      if (keep.length >= 2) break;
    }
    writeChatScopedVar(CHAT_RECENT_CAMERAS_KEY, chatId, keep.slice(-2));
  } catch (error) {
    console.warn(`${TAG}清理历史引用失败:`, error);
  }
}

function sameGalleryShot(a: MultiCameraShot, b: MultiCameraShot) {
  return a.camId === b.camId && a.imageUrl === b.imageUrl && a.filename === b.filename;
}

// 上传回包只能补同一代同一张图的 URL，不能重新创建记录、改变选择或重画卡片。
async function archiveFloorShot(
  chatId: string,
  floor: number,
  swipe: number,
  generationId: string,
  idx: number,
  shot: MultiCameraShot,
  opts?: { epochLease?: { chatId: string; epoch: number }; mediaGen?: number; toggleGen?: ToolToggleSnapshot },
) {
  // 入口同步捕获 epoch 与楼层代次快照: 上传期间切聊天/作废, 回包一律丢弃 (绝不在 await 后重读新代次)
  const epochLease = opts?.epochLease ?? activeEpochFor(chatId);
  const mediaGen = typeof opts?.mediaGen === 'number' ? opts.mediaGen : getFloorMediaGen(chatId, floor);
  const galleryUrl = await uploadShotToTavernGallery(shot);
  // 回包落地前二次校验: 聊天/epoch/楼/swipe/同代/未作废, 任何一项过期都不写盘不换图
  if (
    !galleryUrl ||
    !chatEpochOk(epochLease) ||
    !chatBoundOk(chatId) ||
    getLiveFloorSwipe(floor) !== swipe ||
    getFloorMediaGen(chatId, floor) !== mediaGen
  ) {
    return;
  }
  const job = activeShootingFloors.get(shotFloorKey(chatId, floor));
  if (job && (job.cancelled || job.id !== generationId)) return;
  const entry = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, chatId)?.[`${floor}:${swipe}`];
  if (!entry || entry.generationId !== generationId) return;
  if (!isFloorNumber(floor) || idx < 0 || idx >= (entry.shots?.length ?? 0)) return;
  const original = entry.shots?.[idx];
  if (!original || !sameGalleryShot(original, shot)) return;
  if (!original.galleryUrl) {
    const shots = entry.shots.slice();
    shots[idx] = { ...original, galleryUrl };
    savePersistedFloorShot(chatId, { ...entry, shots, updatedAt: Date.now() });
  }
  // 仅让还在看的这张图换用持久地址；不干扰撤图按钮与语音叠层。
  const card = window.parent?.document.querySelector<HTMLElement>(`#chat .mes[mesid="${floor}"] .dyt-image-card`);
  const img = card?.querySelector<HTMLImageElement>('img.dyt-inline-img');
  // 仍要求卡片与当前选中一致: 用户已切走的图不再改动
  if (!card || !img || entry.activeIdx !== idx || card.dataset.shotGeneration !== generationId || img.getAttribute('src') !== resolveDirectorMediaUrl(shot.imageUrl)) return;
  const url = resolveDirectorMediaUrl(original.galleryUrl || galleryUrl);
  if (!url) return;
  img.src = url;
  card.querySelectorAll<HTMLAnchorElement>('.dyt-media a[href]').forEach(a => { a.href = url; });
}

function deletePersistedFloorShot(chatId: string, floor: number) {
  try {
    bumpFloorMediaGen(chatId, floor);
    const job = activeShootingFloors.get(shotFloorKey(chatId, floor));
    if (job) job.cancelled = true;
    const cur = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, chatId);
    if (!cur || typeof cur !== 'object') return;
    let changed = false;
    const next: Record<string, PersistedFloorShot> = { ...cur };
    for (const k of Object.keys(next)) {
      if (k.startsWith(`${floor}:`)) {
        delete next[k];
        changed = true;
      }
    }
    if (changed) writeChatScopedVar(CHAT_SHOTS_INDEX_KEY, chatId, next);
    // 撤图同步清掉历史引用 (最近成图/最近机位)
    clearHistoryRefsForFloor(chatId, floor);
    // 撤图后语音不丢: 退回楼层底部 .dyt-voice-pill (若本楼还有语音)
    const cachedVoice = floorVoiceMap.get(floor);
    if (cachedVoice && chatBoundOk(chatId) && getLiveFloorSwipe(floor) !== null) {
      upsertDirectorVoicePill(floor, cachedVoice.actionKey, cachedVoice.character, cachedVoice.line, cachedVoice.audioPath);
    }
    if (changed) notifyWorkbench();
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// 楼层语音 (TTS) 持久化 + 叠图显示 + 统一播放控制
// ---------------------------------------------------------------------------

interface PersistedFloorVoice {
  floor: number;
  swipe: number;
  character: string;
  line: string;
  /** 优先存相对路径 /out/director/tts/...，兼容 127.0.0.1 与手机 192.168.x.x */
  audioPath: string;
  updatedAt: number;
}

/** 把 5500 语音 URL 归一化为相对路径 (跨端兼容); 非 /out/director/tts/ 的合法 http(s) URL 原样保留 */
function toRelativeVoicePath(rawUrl: string): string {
  const raw = String(rawUrl ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw, LOCAL_SVC_ORIGIN);
    if (url.pathname.startsWith('/out/director/tts/')) return url.pathname;
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.startsWith('/')) return raw;
    return '';
  } catch {
    return /^https?:\/\//i.test(raw) || raw.startsWith('/') ? raw : '';
  }
}

/** 按当前端 LOCAL_SVC_ORIGIN 还原语音播放地址 (电脑 127.0.0.1 / 手机局域网 192.168.x.x) */
function resolveVoicePlayUrl(audioPath: string): string {
  const p = String(audioPath ?? '').trim();
  if (!p) return '';
  if (p.startsWith('/')) return `${LOCAL_SVC_ORIGIN}${p}`;
  if (/^https?:\/\//i.test(p)) return p;
  return '';
}

function savePersistedFloorVoice(boundChatId: string, entry: PersistedFloorVoice) {
  try {
    if (!entry.audioPath) return;
    const cur = readChatScopedVar<Record<string, PersistedFloorVoice>>(CHAT_VOICES_INDEX_KEY, boundChatId) ?? {};
    const next: Record<string, PersistedFloorVoice> = { ...(cur && typeof cur === 'object' ? cur : {}) };
    next[`${entry.floor}:${entry.swipe}`] = entry;
    // 只保留最近 80 条防变量膨胀
    const keys = Object.keys(next);
    if (keys.length > 80) {
      keys
        .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0))
        .slice(0, keys.length - 80)
        .forEach(k => delete next[k]);
    }
    writeChatScopedVar(CHAT_VOICES_INDEX_KEY, boundChatId, next);
    notifyWorkbench();
  } catch (error) {
    console.warn(`${TAG}保存楼层语音索引失败:`, error);
  }
}

function deletePersistedFloorVoice(chatId: string, floor: number) {
  try {
    const cur = readChatScopedVar<Record<string, PersistedFloorVoice>>(CHAT_VOICES_INDEX_KEY, chatId);
    if (!cur || typeof cur !== 'object') return;
    let changed = false;
    const next: Record<string, PersistedFloorVoice> = { ...cur };
    for (const k of Object.keys(next)) {
      if (k.startsWith(`${floor}:`)) {
        delete next[k];
        changed = true;
      }
    }
    if (changed) writeChatScopedVar(CHAT_VOICES_INDEX_KEY, chatId, next);
  } catch {
    /* ignore */
  }
}

interface FloorVoiceEntry {
  actionKey: string;
  character: string;
  line: string;
  audioPath: string;
}

/** 内存缓存: 当前聊天各楼层语音 (解决 speak 1~2s 与 show_image 60~90s 先后到达的时序协同) */
const floorVoiceMap = new Map<number, FloorVoiceEntry>();

interface ActiveVoicePlayback {
  audio: HTMLAudioElement;
  el: HTMLElement;
  url: string;
  playingClass: string;
}

let activeVoicePlayback: ActiveVoicePlayback | null = null;
const VOICE_ICON_PLAY = '▶';
const VOICE_ICON_PAUSE = '❚❚';

function setVoiceButtonPlaying(el: HTMLElement, playingClass: string, playing: boolean) {
  try {
    if (!el) return;
    if (playing) el.classList.add(playingClass);
    else el.classList.remove(playingClass);
    const icon = el.querySelector('.dyt-voice-icon, .dyt-wb__voice-icon');
    if (icon) icon.textContent = playing ? VOICE_ICON_PAUSE : VOICE_ICON_PLAY;
  } catch {
    /* ignore */
  }
}

/** 同步楼层内所有语音胶囊 (叠层/药丸) 的播放态, 并与工作台共享同一 activeVoicePlayback */
function syncFloorVoicePlayingState() {
  try {
    const doc = window.parent?.document;
    if (!doc) return;
    const activeUrl = activeVoicePlayback ? activeVoicePlayback.url : '';
    doc.querySelectorAll('#chat .mes_text .dyt-voice-overlay, #chat .mes_text .dyt-voice-pill').forEach(node => {
      const el = node as HTMLElement;
      const playingClass = el.classList.contains('dyt-voice-pill') ? 'dyt-voice-pill--playing' : 'dyt-voice-overlay--playing';
      setVoiceButtonPlaying(el, playingClass, !!activeUrl && el.dataset.voiceUrl === activeUrl);
    });
  } catch {
    /* ignore */
  }
}

/** 语音播放态变化后: 同步楼层胶囊, 仅触发工作台语音就地更新 (不重建面板, 图片舞台 0 闪烁) */
function afterVoicePlaybackChanged() {
  syncFloorVoicePlayingState();
  notifyWorkbenchVoice();
}

/** 停掉当前正在播的语音并复原其按钮状态 (独立 Audio, 不影响酒馆 BGM 通道) */
function stopActiveVoicePlayback() {
  const cur = activeVoicePlayback;
  if (!cur) return;
  activeVoicePlayback = null;
  try {
    cur.audio.pause();
  } catch {
    /* ignore */
  }
  setVoiceButtonPlaying(cur.el, cur.playingClass, false);
  afterVoicePlaybackChanged();
}

/**
 * 统一切换单条语音播放/暂停: 点同一条切暂停, 点别的先停旧的再播新的; 直接叠在 BGM 上混音不打断 BGM.
 * 播放实例按楼层/URL 归属 (媒体地址登记), 撤图/删楼即使 DOM 已移除也能停播.
 */
function toggleDirectorVoiceAudio(audioUrl: string, btnEl: HTMLElement, playingClass: string) {
  if (!audioUrl) return;
  try {
    rememberMediaUrl(audioUrl);
    const sameItem =
      !!activeVoicePlayback && (activeVoicePlayback.el === btnEl || activeVoicePlayback.url === audioUrl);
    if (sameItem && activeVoicePlayback && !activeVoicePlayback.audio.paused) {
      const cur = activeVoicePlayback;
      activeVoicePlayback = null;
      try {
        cur.audio.pause();
      } catch {
        /* ignore */
      }
      setVoiceButtonPlaying(cur.el, cur.playingClass, false);
      afterVoicePlaybackChanged();
      return;
    }
    stopActiveVoicePlayback();
    const audio = new Audio(audioUrl);
    audio.volume = 0.9;
    const player: ActiveVoicePlayback = { audio, el: btnEl, url: audioUrl, playingClass };
    activeVoicePlayback = player;
    setVoiceButtonPlaying(btnEl, playingClass, true);
    const reset = () => {
      if (activeVoicePlayback !== player) return;
      activeVoicePlayback = null;
      setVoiceButtonPlaying(player.el, player.playingClass, false);
      afterVoicePlaybackChanged();
    };
    audio.addEventListener('ended', reset);
    audio.addEventListener('pause', reset);
    audio.addEventListener('error', reset);
    void audio.play().catch(reset);
    afterVoicePlaybackChanged();
  } catch (error) {
    console.warn(`${TAG}语音播放失败:`, error);
  }
}

/** 把本楼语音胶囊叠到图片卡片 .dyt-media 左下角 (与右下角 .dyt-actions 同材质, 不遮挡) */
function mountVoiceOverlayIntoCard(card: HTMLElement, floor: number) {
  try {
    const doc = window.parent?.document;
    if (!doc) return;
    const media = card.querySelector('.dyt-media') as HTMLElement | null;
    if (!media) return;
    const v = floorVoiceMap.get(floor);
    const playUrl = v ? resolveVoicePlayUrl(v.audioPath) : '';
    if (!v || !playUrl) {
      media.querySelector('.dyt-voice-overlay')?.remove();
      return;
    }
    ensureDirectorStyles(doc);
    media.querySelector('.dyt-voice-overlay')?.remove();
    const btn = doc.createElement('button');
    btn.setAttribute('type', 'button');
    btn.className = 'dyt-voice-overlay';
    btn.dataset.actionKey = v.actionKey;
    btn.dataset.dytInstance = INSTANCE_ID;
    btn.dataset.voiceUrl = playUrl;
    btn.dataset.voiceFloor = String(floor);
    btn.title = `点击播放/暂停：${v.character}「${v.line}」`;
    btn.innerHTML =
      `<span class="dyt-voice-icon" aria-hidden="true">${VOICE_ICON_PLAY}</span>` +
      `<span class="dyt-voice-text"><b>${escapeHtml(v.character)}</b>「${escapeHtml(v.line)}」</span>`;
    rememberMediaUrl(playUrl);
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      toggleDirectorVoiceAudio(resolveVoicePlayUrl(v.audioPath), btn, 'dyt-voice-overlay--playing');
    });
    media.appendChild(btn);
    // 若同一句语音正在播放 (如纯文字药丸正在播时图片到位): 让新叠层按钮接管播放态, 点它即可暂停
    if (activeVoicePlayback && activeVoicePlayback.url === playUrl && !activeVoicePlayback.audio.paused) {
      activeVoicePlayback.el = btn;
      activeVoicePlayback.playingClass = 'dyt-voice-overlay--playing';
      setVoiceButtonPlaying(btn, 'dyt-voice-overlay--playing', true);
    }
    // 同楼层已挂左下角叠层, 移除 .mes_text 底部可能已存在的独立 .dyt-voice-pill (避免重复两份)
    doc.querySelectorAll(`#chat .mes[mesid="${floor}"] .mes_text .dyt-voice-pill`).forEach(el => el.remove());
  } catch (error) {
    console.warn(`${TAG}挂载语音叠层失败:`, error);
  }
}

function renderMultiShotCard(
  floor: number,
  actionKey: string,
  subject: string,
  shots: MultiCameraShot[],
  totalCams: number,
  doneCount: number,
  activeIdxRef: ShotSelection,
  persistCtx?: { chatId: string; swipe: number; generationId: string },
) {
  if (!shots.length) return;
  const idx = Math.max(0, Math.min(activeIdxRef.idx, shots.length - 1));
  activeIdxRef.idx = idx;
  const cur = shots[idx];
  const displayUrl = resolveDirectorMediaUrl(cur.galleryUrl || cur.imageUrl);
  const safeUrl = /^(https?:\/\/|\/user\/images\/)/i.test(displayUrl) ? escapeHtml(displayUrl) : '';
  if (!safeUrl) return;

  const isShooting = doneCount < totalCams;
  const tooltip = [
    cur.camName ? `机位：${cur.camName}` : '',
    activeIdxRef.judgeReason ? `精选理由：${activeIdxRef.judgeReason}` : '',
    cur.sec ? `耗时：${cur.sec}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const navOverlayHtml =
    shots.length > 1
      ? `<div class="dyt-nav-overlay">` +
        `<button type="button" class="dyt-nav-btn" data-dyt-nav="prev" aria-label="上一机位" title="上一机位">‹</button>` +
        `<button type="button" class="dyt-nav-btn" data-dyt-nav="next" aria-label="下一机位" title="下一机位">›</button>` +
        `</div>`
      : '';

  const countLabel = isShooting ? `${idx + 1}/${shots.length}…` : `${idx + 1}/${shots.length}`;
  const actionsHtml =
    `<div class="dyt-actions" title="${escapeHtml(tooltip)}">` +
    (shots.length > 1 || isShooting ? `<span class="dyt-count">${escapeHtml(countLabel)}</span>` : '') +
    `<a class="dyt-act-btn" href="${safeUrl}" target="_blank" rel="noopener" title="查看原图">⤢</a>` +
    `<button type="button" class="dyt-act-btn" data-dyt-remove="1" title="移除此图">×</button>` +
    `</div>`;

  const captionHtml = subject ? `<div class="dyt-caption">${escapeHtml(subject)}</div>` : '';

  upsertDirectorImageCard(
    floor,
    `<div class="dyt-media">` +
      `<a href="${safeUrl}" target="_blank" rel="noopener" title="${escapeHtml(tooltip || '查看原图')}">` +
      `<img class="dyt-inline-img" src="${safeUrl}" alt="${escapeHtml(subject)}" />` +
      `</a>` +
      `${navOverlayHtml}` +
      `${actionsHtml}` +
      `</div>` +
      `${captionHtml}`,
    actionKey,
  );

  // 绑定左右切换与移除事件 (用户手动切换后标记 userPicked 并同步定稿入库)
  try {
    const doc = window.parent?.document;
    const card = doc?.querySelector(`#chat .mes[mesid="${floor}"] .mes_text .dyt-image-card`) as HTMLElement | null;
    if (!card) return;
    // 每次渲染 (首次 / 出图更新 / 切机位 / 页面刷新恢复) 后都把本楼语音叠回图片左下角
    mountVoiceOverlayIntoCard(card, floor);
    if (card.dataset.actionKey !== actionKey) return;
    // 同代归档与用户选择保护: 只有同一代渲染才允许把 activeIdx 写回持久化
    const sameGeneration = (): boolean => {
      if (!persistCtx) return false;
      if (!chatBoundOk(persistCtx.chatId) || !chatEpochOk(activeEpochFor(persistCtx.chatId))) return false;
      if (getLiveFloorSwipe(floor) !== persistCtx.swipe) return false;
      const job = activeShootingFloors.get(shotFloorKey(persistCtx.chatId, floor));
      return !job || (job.id === persistCtx.generationId && !job.cancelled);
    };
    if (persistCtx) card.dataset.shotGeneration = persistCtx.generationId;
    const persistFloorShot = () => {
      if (!persistCtx || !sameGeneration()) return;
      const job = activeShootingFloors.get(shotFloorKey(persistCtx.chatId, floor));
      if (job?.id === persistCtx.generationId) {
        job.selection.idx = activeIdxRef.idx;
        job.selection.userPicked = true;
      }
      savePersistedFloorShot(persistCtx.chatId, {
        generationId: persistCtx.generationId,
        floor,
        swipe: persistCtx.swipe,
        subject,
        activeIdx: activeIdxRef.idx,
        judgeReason: activeIdxRef.judgeReason,
        shots,
        updatedAt: Date.now(),
      });
    };
    const onSwitch = (delta: number) => (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      // 排队/拍摄期间的旧回调: 聊天、swipe 或同代已变就丢弃, 不许改别人的选中
      if (persistCtx && !sameGeneration()) return;
      activeIdxRef.userPicked = true;
      activeIdxRef.idx = (activeIdxRef.idx + delta + shots.length) % shots.length;
      renderMultiShotCard(floor, actionKey, subject, shots, totalCams, doneCount, activeIdxRef, persistCtx);
      if (persistCtx) {
        // 立即同步持久化 activeIdx 并通知工作台, 不再等工作台/图库上传
        persistFloorShot();
        notifyWorkbench();
        const picked = shots[activeIdxRef.idx];
        if (picked) {
          void archiveFloorShot(persistCtx.chatId, floor, persistCtx.swipe, persistCtx.generationId, activeIdxRef.idx, picked);
        }
      }
    };
    card.querySelector('[data-dyt-nav="prev"]')?.addEventListener('click', onSwitch(-1));
    card.querySelector('[data-dyt-nav="next"]')?.addEventListener('click', onSwitch(1));

    // 两段式防误触撤图: 首次点击进入 3 秒确认态, 再点一次才真正撤图
    const removeBtn = card.querySelector('[data-dyt-remove="1"]') as HTMLElement | null;
    if (removeBtn) {
      let removeArmed = false;
      let removeArmTimer: number | null = null;
      const clearRemoveArm = () => {
        removeArmed = false;
        if (removeArmTimer !== null) {
          window.clearTimeout(removeArmTimer);
          removeArmTimer = null;
        }
      };
      const resetRemoveBtn = () => {
        clearRemoveArm();
        if (removeBtn.isConnected) {
          removeBtn.textContent = '×';
          removeBtn.classList.remove('dyt-act-btn--confirm');
          removeBtn.title = '移除此图';
        }
      };
      removeBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        if (!removeArmed) {
          removeArmed = true;
          removeBtn.textContent = '✓';
          removeBtn.classList.add('dyt-act-btn--confirm');
          removeBtn.title = '再点一次确认移除此图';
          removeArmTimer = window.setTimeout(resetRemoveBtn, 3000);
          return;
        }
        clearRemoveArm();
        removeDirectorImageCard(floor, actionKey);
        deletePersistedFloorShot(persistCtx?.chatId ?? getCurrentChatIdSafe(), floor);
        notifyWorkbench();
      });
    }
  } catch {
    /* ignore */
  }
}

/** 刷新页面或切换聊天时, 自动按当前楼层与 swipe_id 恢复历史剧照卡片 + 楼层语音 (绝不修改聊天原文) */
function restoreFloorShotsForCurrentChat() {
  try {
    const chatId = SillyTavern.getCurrentChatId();
    if (!chatId) return;

    // 1) 先恢复本聊天楼层语音索引 → 内存缓存 (供剧照渲染时自动叠图 + 纯文字楼兜底药丸)
    floorVoiceMap.clear();
    const voiceIndex = readChatScopedVar<Record<string, PersistedFloorVoice>>(CHAT_VOICES_INDEX_KEY, chatId);
    if (voiceIndex && typeof voiceIndex === 'object') {
      for (const entry of Object.values(voiceIndex)) {
        if (!entry || typeof entry !== 'object') continue;
        // 持久化索引校验: 楼号/swipe/协议/路径不合法就丢弃, 免得把脏数据显示成"恢复成功"
        if (!isFloorNumber(entry.floor) || !isFloorNumber(entry.swipe)) continue;
        const audioPath = toRelativeVoicePath(entry.audioPath);
        if (!audioPath || !resolveVoicePlayUrl(audioPath)) continue;
        const msg = getChatMessages(entry.floor, { include_swipes: true })[0];
        if (!msg) continue;
        const liveSwipe = msg.swipe_id ?? 0;
        if (liveSwipe !== entry.swipe) continue;
        floorVoiceMap.set(entry.floor, {
          actionKey: `restored:${chatId}:${entry.floor}:${entry.swipe}`,
          character: String(entry.character ?? ''),
          line: String(entry.line ?? ''),
          audioPath,
        });
      }
    }

    // 2) 恢复本聊天剧照 (renderMultiShotCard 内部会自动调用 mountVoiceOverlayIntoCard 把语音叠进图片左下角)
    let restored = 0;
    const index = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, chatId);
    if (index && typeof index === 'object') {
      for (const entry of Object.values(index)) {
        if (!entry || !Array.isArray(entry.shots) || !entry.shots.length) continue;
        if (!isFloorNumber(entry.floor) || !isFloorNumber(entry.swipe)) continue;
        // 机位图地址必须是 /out/、/user/images/ 或合法 http(s), 其余整条丢弃
        const shots = entry.shots.filter(
          shot => !!shot && typeof shot === 'object' && !!resolveDirectorMediaUrl(String(shot.galleryUrl || shot.imageUrl || '')),
        );
        if (!shots.length) continue;
        const msg = getChatMessages(entry.floor, { include_swipes: true })[0];
        if (!msg) continue;
        const liveSwipe = msg.swipe_id ?? 0;
        if (liveSwipe !== entry.swipe) continue;
        const actionKey = `restored:${chatId}:${entry.floor}:${entry.swipe}`;
        const existingCard = window.parent?.document?.querySelector(
          `#chat .mes[mesid="${entry.floor}"] .mes_text .dyt-image-card`,
        ) as HTMLElement | null;
        if (existingCard && existingCard.dataset.actionKey === actionKey) continue;
        const activeIdxRef = { idx: toShotIndex(entry.activeIdx, shots.length), userPicked: true, judgeReason: entry.judgeReason };
        renderMultiShotCard(
          entry.floor,
          actionKey,
          entry.subject,
          shots,
          shots.length,
          shots.length,
          activeIdxRef,
          { chatId, swipe: entry.swipe, generationId: entry.generationId || newShotGeneration() },
        );
        restored++;
      }
    }
    if (restored > 0) {
      beacon(`restored ${restored}`);
      console.info(`${TAG}已恢复本聊天 ${restored} 幕历史剧照`);
    }

    // 3) 有语音但没有 .dyt-media (纯文字楼) → 自动恢复 .dyt-voice-pill 到 .mes_text 底部
    const doc = window.parent?.document;
    if (!doc) return;
    let restoredVoices = 0;
    for (const [floor, v] of floorVoiceMap) {
      const mesText = doc.querySelector(`#chat .mes[mesid="${floor}"] .mes_text`) as HTMLElement | null;
      if (!mesText) continue;
      const card = mesText.querySelector('.dyt-image-card') as HTMLElement | null;
      if (card?.querySelector('.dyt-media')) {
        if (!card.querySelector('.dyt-media .dyt-voice-overlay')) mountVoiceOverlayIntoCard(card, floor);
        continue;
      }
      if (mesText.querySelector('.dyt-voice-pill')) continue;
      const playUrl = resolveVoicePlayUrl(v.audioPath);
      if (!playUrl) continue;
      upsertDirectorVoicePill(floor, v.actionKey, v.character, v.line, v.audioPath);
      restoredVoices++;
    }
    if (restoredVoices > 0) {
      beacon(`restored_voice ${restoredVoices}`);
      console.info(`${TAG}已恢复本聊天 ${restoredVoices} 条楼层语音`);
    }
  } catch (error) {
    console.warn(`${TAG}恢复历史剧照/语音跳过:`, error);
  } finally {
    notifyWorkbench();
  }
}

function triggerRealImageGeneration(
  args: { subject?: string; camera_type?: string; camera?: string; prompt?: string; pose_id?: string; characters?: string[]; outfit_ids?: string[]; style?: string; use_prev_image?: boolean },
  base_request_id: string,
  boundChatId: string,
  actionKey: string,
  opts?: { epochLease?: { chatId: string; epoch: number }; mediaGen?: number; toggleGen?: ToolToggleSnapshot },
) {
  const [floorStr, swipeStr] = base_request_id.split('-');
  const floor = Number(floorStr) || 0;
  const swipe = Number(swipeStr) || 0;
  // 起跑快照: epoch 与开关代次只在入口捕获一次, 之后任何 await 回来都按这一份判存活
  const epochLease = opts?.epochLease ?? bindChatEpoch();
  const imageToggleGen = toolToggleGen.image;
  const mediaGen = bindActionMediaGen(actionKey, boundChatId, floor, opts?.mediaGen);
  const stillOwned = () =>
    !disposed &&
    chatEpochOk(epochLease) &&
    toolEnabled('show_image') &&
    toolToggleGen.image === imageToggleGen &&
    mediaStillValid(actionKey, boundChatId, mediaGen);
  if (!stillOwned()) {
    removeDirectorImageCard(floor, actionKey);
    return;
  }
  const subject = String(args.subject ?? '').trim();
  const cfg = getDirectorConfig();
  const camCount = cfg.camera_count || 3;
  const recentCams = readChatScopedVar<string[]>(CHAT_RECENT_CAMERAS_KEY, boundChatId) ?? [];
  const cameras = pickMultiCameras(
    args.camera_type,
    String(args.camera ?? '').trim(),
    Array.isArray(recentCams) ? recentCams : [],
    camCount,
  );
  const prompt = String(args.prompt ?? '').trim();
  const poseId = String(args.pose_id ?? '').trim();
  const requestedCharacters = Array.isArray(args.characters)
    ? args.characters.map(x => String(x ?? '').trim()).filter(Boolean)
    : [];
  const explicitOutfitIds = Array.isArray(args.outfit_ids)
    ? args.outfit_ids.map(x => String(x ?? '').trim()).filter(Boolean)
    : [];

  const key = shotFloorKey(boundChatId, floor);
  const activeIdxRef: ShotSelection = { idx: 0 };
  const job: ShootingJob = { id: newShotGeneration(), cancelled: false, selection: activeIdxRef, floor, actionKey, chatId: boundChatId };
  activeShootingFloors.set(key, job);
  const ownsFloor = () => stillOwned() && activeShootingFloors.get(key) === job && !job.cancelled;
  notifyWorkbench();

  upsertDirectorImageCard(
    floor,
    `<div class="dyt-loading-row"><span class="dyt-spinner"></span><span>正在绘制画面…</span></div>`,
    actionKey,
  );
  if (cfg.debug_toast) {
    toastr.info(toastText(`正在拍摄 (${cameras.length} 机位): ${subject || prompt.slice(0, 30)}`), `${TAG}第 ${floor} 楼`, { timeOut: 8000 });
  }

  void (async () => {
    try {
      // 色卡粘性: 读取当前聊天的已定色卡作为 custom_style; 首次出图按本楼画面氛围精准匹配招牌色卡库
      let palette = readChatScopedVar<any>(CHAT_PALETTE_KEY, boundChatId);
      if (!palette?.custom_style) {
        // 首次自动色卡只传氛围标签, 绝不把 subject/prompt 原文送出色卡接口
        const picked = await pickPalette({ reason: '首次出图自动定下首套色卡' }, boundChatId, { epochLease, actionKey, floor, mediaGen });
        if (!ownsFloor()) return;
        if ('custom_style' in picked && picked.ok && picked.custom_style) palette = picked;
      }
      if (!ownsFloor() || !mediaStillValid(actionKey, boundChatId, mediaGen)) return;
      const customStyle = String(palette?.custom_style ?? '').trim();

      // 上一幕参考图: 仅 use_prev_image === true 时读取本聊天最近一张有效成图
      let prevImage = '';
      if (args.use_prev_image === true) {
        const last = readChatScopedVar<{ filename?: string }>(CHAT_LAST_IMAGE_KEY, boundChatId);
        prevImage = String(last?.filename ?? '').trim();
      }

      // 服装一致性强制锁定: 读取当前聊天所有已记录角色的造型条目
      let outfitIds = [...explicitOutfitIds];
      let lockedOutfits: { character: string; description: string }[] = [];
      try {
        const vars = getVariables({ type: 'chat' }) as Record<string, any>;
        const chatOutfits = vars?.[String(boundChatId)];
        const records: { charKey: string; character_name?: string; outfit_id?: string; name?: string; description?: string; keywords?: string }[] =
          chatOutfits && typeof chatOutfits === 'object'
            ? Object.entries(chatOutfits)
                .map(([charKey, v]: [string, any]) => ({ charKey, ...(v && typeof v === 'object' ? v : {}) }))
                .filter(r => String(r.outfit_id ?? '').trim() || String(r.description ?? '').trim())
            : [];

        const chars = await getCharacters();
        let selected = records;
        if (requestedCharacters.length) {
          const requestedIds = new Set(requestedCharacters.map(x => normalizeCharacterId(x, chars) ?? x.toLowerCase()));
          selected = records.filter(r => {
            const key = String(r.charKey ?? '').toLowerCase();
            const name = String(r.character_name ?? '').toLowerCase();
            if (requestedIds.has(key) || (name && requestedIds.has(name))) return true;
            return requestedCharacters.some(rc => {
              const l = rc.toLowerCase();
              return key === l || (name && (name === l || name.includes(l) || l.includes(name)));
            });
          });
        }
        selected = selected.slice(0, 3);

        if (!outfitIds.length) {
          outfitIds = [...new Set(selected.map(r => String(r.outfit_id ?? '').trim()).filter(Boolean))].slice(0, 2);
        }

        lockedOutfits = selected
          .map(r => {
            const description =
              String(r.description ?? '').trim() ||
              [String(r.name ?? '').trim(), String(r.keywords ?? '').trim()].filter(Boolean).join('，');
            return { character: String(r.character_name || r.charKey || '').trim(), description };
          })
          .filter(x => x.description)
          .slice(0, 3);

        const userProtagonistLocked = records.some(r => {
          const key = String(r.charKey ?? '').toLowerCase();
          const name = String(r.character_name ?? '').toLowerCase();
          return ['ganggang', 'user', '{{user}}', '杠杠', 'gabby'].includes(key) || ['杠杠', 'gabby'].includes(name);
        });
        if (!userProtagonistLocked) {
          try {
            const bbb = (window.parent as any)?.STBaiBaiBook;
            const snap = await bbb?.getSnapshot?.();
            const rawOutfit = snap?.protagonist?.outfit;
            const outfitText =
              typeof rawOutfit === 'string'
                ? rawOutfit.trim()
                : rawOutfit && typeof rawOutfit === 'object'
                  ? String(rawOutfit.description ?? rawOutfit.name ?? rawOutfit.text ?? '').trim()
                  : '';
            if (outfitText) {
              lockedOutfits.push({ character: '杠杠(主角)', description: outfitText });
            }
          } catch {
            /* 柏宝书不可用则跳过 */
          }
        }
      } catch (error) {
        console.warn(`${TAG}读取聊天服装锁定失败:`, error);
      }

      if (!ownsFloor()) return;
      if (!mediaStillValid(actionKey, boundChatId, mediaGen)) {
        removeDirectorImageCard(floor, actionKey);
        return;
      }

      const shots: MultiCameraShot[] = [];
      const persistCtx = { chatId: boundChatId, swipe, generationId: job.id };
      let doneCount = 0;
      let lastErrorMsg = '';

      await Promise.all(
        cameras.map(async (cam, idx) => {
          try {
            const resp = await fetchDirectorApi(IMAGE_GENERATE_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                subject,
                camera: cam.finalCamera,
                prompt,
                ...(idx === 0 && poseId ? { pose_id: poseId } : {}),
                characters: requestedCharacters,
                outfit_ids: outfitIds,
                ...(lockedOutfits.length ? { locked_outfits: lockedOutfits } : {}),
                style: args.style ?? '',
                custom_style: customStyle,
                ...(idx === 0 && prevImage ? { prev_image: prevImage } : {}),
                floor,
                swipe: swipe * 10 + idx + 1,
              }),
            });
            const data = (await resp.json().catch(() => ({}))) as any;
            doneCount++;

            if (!ownsFloor()) return;
            if (!mediaStillValid(actionKey, boundChatId, mediaGen)) {
              removeDirectorImageCard(floor, actionKey);
              return;
            }
            if (!resp.ok || !data?.ok || !data?.image_url) {
              lastErrorMsg =
                resp.status === 429
                  ? '出图配额已耗尽 (429)'
                  : String(data?.message ?? `出图失败 (HTTP ${resp.status})`);
              if (shots.length) {
                renderMultiShotCard(floor, actionKey, subject, shots, cameras.length, doneCount, activeIdxRef, persistCtx);
              }
              return;
            }

            const sec = typeof data.elapsed_ms === 'number' ? `${(data.elapsed_ms / 1000).toFixed(1)}s` : '';
            const refsText =
              Array.isArray(data.refs_used) && data.refs_used.length
                ? ` · 参考: ${data.refs_used.map((r: any) => r.name || r.id).join(' + ')}`
                : '';
            shots.push({
              camId: cam.id,
              camName: cam.name,
              imageUrl: String(data.image_url),
              filename: String(data.filename || ''),
              refsText,
              sec,
            });

            renderMultiShotCard(floor, actionKey, subject, shots, cameras.length, doneCount, activeIdxRef, persistCtx);
            beacon(`img_ok ${base_request_id} cam=${idx + 1}/${cameras.length} ${data.filename ?? ''}`);
          } catch (error) {
            doneCount++;
            lastErrorMsg = String((error as Error)?.message ?? error).slice(0, 200);
            console.warn(`${TAG}第 ${floor} 楼机位 ${cam.name} 异常:`, error);
            if (ownsFloor() && shots.length && mediaStillValid(actionKey, boundChatId, mediaGen)) {
              renderMultiShotCard(floor, actionKey, subject, shots, cameras.length, doneCount, activeIdxRef, persistCtx);
            }
          }
        }),
      );

      if (!ownsFloor()) return;
      if (!mediaStillValid(actionKey, boundChatId, mediaGen)) {
        removeDirectorImageCard(floor, actionKey);
        return;
      }
      if (!shots.length) {
        const msg = lastErrorMsg || '3 台机位均出图失败';
        upsertDirectorImageCard(floor, `<div class="dyt-failed-row">画面绘制失败：${escapeHtml(msg)}</div>`, actionKey);
        toastr.error(toastText(msg, 300), `${TAG}第 ${floor} 楼`);
      } else {
        // 3 机位全部出完后: 若用户未手动切过片且 >=2 张, 自动调视觉裁判淘汰手崩/穿帮选出冠军
        if (shots.length >= 2 && !activeIdxRef.userPicked) {
          try {
            const jResp = await fetchDirectorApi(JUDGE_SHOTS_URL, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                subject,
                filenames: shots.map(s => s.filename),
                cam_names: shots.map(s => s.camName),
              }),
            });
            const jData = (await jResp.json().catch(() => ({}))) as any;
            // 裁判回包前用户可能已切机位/撤图/切聊天: 一律不复用过期结果
            if (
              jData?.ok &&
              typeof jData.winner === 'number' &&
              !activeIdxRef.userPicked &&
              ownsFloor() &&
              mediaStillValid(actionKey, boundChatId, mediaGen)
            ) {
              activeIdxRef.idx = Math.max(0, Math.min(jData.winner, shots.length - 1));
              activeIdxRef.judgeReason = String(jData.reason || '综合画质最佳');
              beacon(`judge_ok ${base_request_id} winner=${activeIdxRef.idx + 1}/${shots.length}`);
            }
          } catch {
            /* 裁判失败不影响展示 */
          }
        }
        // 自动将冠军机位上传酒馆图库并写入持久化索引 (刷新/重进自动恢复)
        const champion = shots[activeIdxRef.idx] ?? shots[0];
        if (ownsFloor() && mediaStillValid(actionKey, boundChatId, mediaGen)) {
          renderMultiShotCard(floor, actionKey, subject, shots, cameras.length, doneCount, activeIdxRef, persistCtx);
          savePersistedFloorShot(boundChatId, {
            generationId: job.id,
            floor,
            swipe,
            subject,
            activeIdx: activeIdxRef.idx,
            judgeReason: activeIdxRef.judgeReason,
            shots,
            updatedAt: Date.now(),
          });
          if (champion) void archiveFloorShot(boundChatId, floor, swipe, job.id, activeIdxRef.idx, champion);
          if (cfg.debug_toast) {
            toastr.success(
              toastText(`拍摄定稿 (${shots.length} 机位，已自动精选 #${activeIdxRef.idx + 1})`),
              `${TAG}第 ${floor} 楼`,
              { timeOut: 8000 },
            );
          }
        }
      }
    } catch (error) {
      if (!ownsFloor()) return;
      if (!mediaStillValid(actionKey, boundChatId, mediaGen)) {
        removeDirectorImageCard(floor, actionKey);
        return;
      }
      const msg = String((error as Error)?.message ?? error).slice(0, 200);
      console.error(`${TAG}第 ${floor} 楼出图请求异常:`, error);
      upsertDirectorImageCard(floor, `<div class="dyt-failed-row">画面绘制异常：${escapeHtml(msg)}</div>`, actionKey);
      toastr.error(toastText(msg, 300), `${TAG}第 ${floor} 楼`);
    } finally {
      if (activeShootingFloors.get(key) === job) activeShootingFloors.delete(key);
      notifyWorkbench();
    }
  })();
}

/** 当前聊天正在播放的 BGM 键与曲目信息 (同场景防抖, 避免连楼打断同一首曲子) */
let currentBgmState: { chatId: string; key: string; title: string; artist: string } | null = null;
// The host has one BGM channel. Only the latest search may commit to it.
let pendingBgm: { chatId: string; title: string; artist: string } | null = null;
/** GD音乐台(music.gdstudio.xyz) 浏览器端直连节流 & 缓存 (严守 10s<=5 / 60s<=10, 仅限个人学习参考) */
const gdBrowserReqs: number[] = [];
const gdBrowserCache = new Map<string, { at: number; title: string; artist: string; url: string }>();

async function gdBrowserFetchJson(url: string): Promise<any> {
  const now = Date.now();
  while (gdBrowserReqs.length && now - gdBrowserReqs[0] > 60_000) gdBrowserReqs.shift();
  const in10s = gdBrowserReqs.filter(t => now - t <= 10_000).length;
  if (in10s >= 4 || gdBrowserReqs.length >= 9) {
    throw new Error('GD音乐台限流保护触发');
  }
  gdBrowserReqs.push(now);
  const resp = await fetch(url, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`GD音乐台 HTTP ${resp.status}`);
  return await resp.json();
}

/** 优先走 5500 本机代理 (ChKSz 网易云歌单 song_id 一步直出或搜索 + 30 分钟缓存 + 本地曲库兜底, 前端零密钥); 失败再回退浏览器直连 GD音乐台 */
async function resolveBgmTrack(query: string, fallbackTitle: string, fallbackArtist: string, songId = '') {
  const cacheKey = songId ? `id:${songId}` : query.toLowerCase();
  const hit = gdBrowserCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 30 * 60 * 1000) {
    return hit;
  }

  try {
    const resp = await fetchDirectorApi(BGM_SEARCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ song_id: songId, title: fallbackTitle, artist: fallbackArtist, mood: query }),
    });
    const data = (await resp.json().catch(() => ({}))) as any;
    if (resp.ok && data?.ok && data?.url) {
      const track = {
        at: Date.now(),
        title: String(data.title || fallbackTitle || query),
        artist: String(data.artist || fallbackArtist),
        url: String(data.url),
      };
      if (gdBrowserCache.size > 60) gdBrowserCache.clear();
      gdBrowserCache.set(cacheKey, track);
      return track;
    }
    if ([401, 402, 403, 429].includes(resp.status)) {
      console.warn(`${TAG}ChKSz 音乐接口受限 (${resp.status}):`, data?.message ?? '');
    }
  } catch (error) {
    console.warn(`${TAG}5500 BGM 接口不可用, 尝试回退 GD音乐台:`, (error as Error)?.message ?? error);
  }

  // 兜底: 浏览器直连 GD音乐台(music.gdstudio.xyz) (netease / joox / bilibili)
  for (const src of ['netease', 'joox', 'bilibili']) {
    try {
      const tracks = await gdBrowserFetchJson(
        `https://music-api.gdstudio.xyz/api.php?types=search&source=${src}&name=${encodeURIComponent(query)}&count=3&pages=1`,
      );
      if (!Array.isArray(tracks) || !tracks.length) continue;
      for (const t of tracks.slice(0, 2)) {
        const tid = t?.id;
        if (!tid) continue;
        try {
          const uData = await gdBrowserFetchJson(
            `https://music-api.gdstudio.xyz/api.php?types=url&source=${encodeURIComponent(String(t.source || src))}&id=${encodeURIComponent(String(tid))}&br=320`,
          );
          const url = String(uData?.url ?? '').trim();
          if (/^https?:\/\//i.test(url)) {
            const artist = Array.isArray(t.artist) ? t.artist.join(' / ') : String(t.artist ?? fallbackArtist).trim();
            const track = { at: Date.now(), title: String(t.name || fallbackTitle || query).trim(), artist, url };
            if (gdBrowserCache.size > 60) gdBrowserCache.clear();
            gdBrowserCache.set(cacheKey, track);
            return track;
          }
        } catch {
          /* 尝试下一首 */
        }
      }
    } catch (error) {
      console.warn(`${TAG}GD音乐台 (${src}) 跳过:`, (error as Error)?.message ?? error);
    }
  }

  return null;
}

/** 阶段 4 真配乐: 非阻塞搜歌 (ChKSz 歌单直出优先 + 本地曲库兜底) 并通过酒馆原生 playAudio('bgm') 播放 */
function triggerRealBgm(
  args: { mood?: string; song_id?: string; title?: string; artist?: string; action?: string },
  base_request_id: string,
  boundChatId: string,
  actionKey: string,
  opts?: { epochLease?: { chatId: string; epoch: number }; mediaGen?: number; toggleGen?: ToolToggleSnapshot },
) {
  const floor = base_request_id.split('-', 1)[0];
  const floorNo = Number(floor) || 0;
  // 起跑快照: epoch / 开关代次 / 楼层媒体代次只在入口捕获一次
  const epochLease = opts?.epochLease ?? bindChatEpoch();
  const bgmToggleGen = toolToggleGen.bgm;
  const mediaGen = bindActionMediaGen(actionKey, boundChatId, floorNo, opts?.mediaGen);
  if (args.action === 'stop') {
    pendingBgm = null;
    try {
      pauseAudio('bgm');
      currentBgmState = null;
      notifyWorkbench();
      if (getDirectorConfig().debug_toast) {
        toastr.info('已暂停背景音乐', `${TAG}第 ${floor} 楼`, { timeOut: 4000 });
      }
    } catch (error) {
      console.warn(`${TAG}暂停 BGM 失败:`, error);
    }
    return;
  }

  const songId = String(args.song_id ?? '').trim();
  const title = String(args.title ?? '').trim();
  const artist = String(args.artist ?? '').trim();
  const mood = String(args.mood ?? '').trim();
  const query = [title, artist].filter(Boolean).join(' ').trim() || (mood ? `${mood} 纯音乐` : '') || songId;
  if (!query) return;

  const dedupeKey = songId ? `id:${songId}` : `${title.toLowerCase()}|${artist.toLowerCase()}|${title ? '' : mood.toLowerCase()}`;
  if (currentBgmState && currentBgmState.chatId === boundChatId && currentBgmState.key === dedupeKey) {
    // Reaffirming the currently playing track also supersedes an outstanding switch.
    if (pendingBgm) {
      pendingBgm = null;
      notifyWorkbench();
    }
    console.info(`${TAG}第 ${floor} 楼 BGM 与当前在播一致 (${dedupeKey}), 跳过不打断`);
    return;
  }

  const intent = { chatId: boundChatId, title: title || mood || songId, artist };
  pendingBgm = intent;
  notifyWorkbench();
  void (async () => {
    try {
      const track = await resolveBgmTrack(query, title, artist, songId);
      // 只有最新意图、同聊天同 epoch、开关仍开着 (且没用"关闭再开启"绕过) 才允许落盘播放
      if (
        pendingBgm !== intent ||
        !chatEpochOk(epochLease) ||
        !toolEnabled('play_music') ||
        toolToggleGen.bgm !== bgmToggleGen
      ) {
        return;
      }
      if (!mediaStillValid(actionKey, boundChatId, mediaGen)) {
        console.info(`${TAG}第 ${floor} 楼 BGM 返回时已重 roll/切换聊天, 静默丢弃`);
        return;
      }
      if (!track?.url) {
        // 不打印检索词原文 (可能含剧情关键词)
        if (getDirectorConfig().debug_toast) {
          toastr.warning(toastText(`未找到合适曲目: ${title || mood}`), `${TAG}第 ${floor} 楼`, { timeOut: 5000 });
        }
        return;
      }
      const displayTitle = track.artist ? `${track.title} - ${track.artist}` : track.title;
      playAudio('bgm', { title: displayTitle, url: track.url });
      currentBgmState = { chatId: boundChatId, key: dedupeKey, title: track.title, artist: track.artist };
      beacon(`bgm_ok ${base_request_id}`);
      if (getDirectorConfig().debug_toast) {
        toastr.success(toastText(`🎵 《${displayTitle}》`), `${TAG}第 ${floor} 楼配乐`, { timeOut: 8000 });
      }
    } catch (error) {
      if (pendingBgm === intent) console.warn(`${TAG}第 ${floor} 楼 BGM 播放异常:`, error);
    } finally {
      if (pendingBgm === intent) {
        pendingBgm = null;
        notifyWorkbench();
      }
    }
  })();
}

/** 渲染楼层语音胶囊: 已有 .dyt-media 的图片卡 → 叠在图片左下角; 纯文字楼/图还在 loading → .mes_text 底部兜底药丸 */
function upsertDirectorVoicePill(floor: number, actionKey: string, character: string, line: string, audioUrl: string) {
  try {
    const doc = window.parent?.document;
    if (!doc) return;
    const audioPath = toRelativeVoicePath(audioUrl);
    const playUrl = resolveVoicePlayUrl(audioPath);
    if (!playUrl) return;
    ensureDirectorStyles(doc);
    floorVoiceMap.set(floor, { actionKey, character, line, audioPath });

    // 同楼层若已有已渲染出 .dyt-media 的图片卡 → 直接叠到图片左下角, 不再在底部挂 pill
    const imageCard = doc.querySelector(
      `#chat .mes[mesid="${floor}"] .mes_text .dyt-image-card`,
    ) as HTMLElement | null;
    if (imageCard?.querySelector('.dyt-media')) {
      mountVoiceOverlayIntoCard(imageCard, floor);
      return;
    }

    const mesText = doc.querySelector(`#chat .mes[mesid="${floor}"] .mes_text`);
    if (!mesText) return;
    let pill = mesText.querySelector('.dyt-voice-pill') as HTMLElement | null;
    if (!pill) {
      pill = doc.createElement('button');
      pill.setAttribute('type', 'button');
      pill.className = 'dyt-voice-pill';
      mesText.appendChild(pill);
    }
    pill.dataset.actionKey = actionKey;
    pill.dataset.dytInstance = INSTANCE_ID;
    pill.dataset.voiceUrl = playUrl;
    pill.dataset.voiceFloor = String(floor);
    pill.title = `点击播放/暂停：${character}「${line}」`;
    pill.innerHTML =
      `<span class="dyt-voice-icon" aria-hidden="true">${VOICE_ICON_PLAY}</span>` +
      `<span class="dyt-voice-text"><b>${escapeHtml(character)}</b>「${escapeHtml(line)}」</span>`;
    const pillEl = pill;
    if (activeVoicePlayback && activeVoicePlayback.url === playUrl && !activeVoicePlayback.audio.paused) {
      activeVoicePlayback.el = pillEl;
      activeVoicePlayback.playingClass = 'dyt-voice-pill--playing';
      setVoiceButtonPlaying(pillEl, 'dyt-voice-pill--playing', true);
    }
    pill.onclick = e => {
      e.preventDefault();
      e.stopPropagation();
      toggleDirectorVoiceAudio(resolveVoicePlayUrl(audioPath), pillEl, 'dyt-voice-pill--playing');
    };
  } catch (error) {
    console.warn(`${TAG}渲染楼层语音胶囊失败:`, error);
  }
}

function removeDirectorVoicePill(floor: number, expectedKey?: string) {
  try {
    const cached = floorVoiceMap.get(floor);
    if (cached && (!expectedKey || cached.actionKey === expectedKey)) {
      floorVoiceMap.delete(floor);
    }
    const doc = window.parent?.document;
    if (!doc) return;
    const mes = doc.querySelector(`#chat .mes[mesid="${floor}"]`);
    if (!mes) {
      // DOM 已不在 (删楼/撤图): 靠归属登记直接停掉本楼在播语音
      stopVoicePlaybackWhere(floor, expectedKey);
      return;
    }
    const pill = mes.querySelector('.mes_text .dyt-voice-pill') as HTMLElement | null;
    if (pill && (!expectedKey || !pill.dataset.actionKey || pill.dataset.actionKey === expectedKey)) {
      // 按楼层/actionKey/URL 归属停播: 胶囊可能正拖着在播语音, 先停再删 DOM
      stopVoicePlaybackWhere(floor, expectedKey, [String(pill.dataset.voiceUrl ?? '')]);
      pill.remove();
    }
    const overlay = mes.querySelector('.mes_text .dyt-voice-overlay') as HTMLElement | null;
    if (overlay && (!expectedKey || !overlay.dataset.actionKey || overlay.dataset.actionKey === expectedKey)) {
      stopVoicePlaybackWhere(floor, expectedKey, [String(overlay.dataset.voiceUrl ?? '')]);
      overlay.remove();
    }
    if (!expectedKey) stopVoicePlaybackWhere(floor);
  } catch {
    /* ignore */
  }
}

/**
 * 语音意图令牌 (按聊天+楼层): 同一楼每次 speak (含同 swipe 重跑) 生成新令牌, 旧结果一律不写盘/不显示/不自动播放.
 * swipe 也随令牌校验: 合成期间用户切了 swipe, 旧台词不能贴到新分片上. (令牌表声明在 updateConfig 前)
 */
function newVoiceIntent(chatId: string, floor: number): string {
  const token = newShotGeneration();
  voiceIntentTokens.set(voiceIntentKey(chatId, floor), token);
  return token;
}
function voiceIntentIsLatest(chatId: string, floor: number, token: string): boolean {
  return voiceIntentTokens.get(voiceIntentKey(chatId, floor)) === token;
}

/** 角色短台词语音提示音: 非阻塞调 5500 /api/tts (<1s 豆包合成) 并自动轻播一声 */
function triggerRealTts(
  args: { character?: string; line?: string },
  base_request_id: string,
  boundChatId: string,
  actionKey: string,
  opts?: { epochLease?: { chatId: string; epoch: number }; mediaGen?: number; toggleGen?: ToolToggleSnapshot },
) {
  const [floorStr, swipeStr] = base_request_id.split('-');
  const floor = Number(floorStr) || 0;
  const swipe = Number(swipeStr) || 0;
  const character = String(args.character ?? '').trim() || '角色';
  const line = String(args.line ?? '').trim().slice(0, 30);
  if (!line) return;
  // 起跑快照: epoch / 开关代次 / 楼层媒体代次; 关掉再立刻重开也不能复活这条旧请求
  const epochLease = opts?.epochLease ?? bindChatEpoch();
  const ttsGen = toolToggleGen.tts;
  const mediaGen = bindActionMediaGen(actionKey, boundChatId, floor, opts?.mediaGen);
  const intentToken = newVoiceIntent(boundChatId, floor);
  const stale = () =>
    !voiceIntentIsLatest(boundChatId, floor, intentToken) ||
    !chatEpochOk(epochLease) ||
    !toolEnabled('speak') ||
    toolToggleGen.tts !== ttsGen;

  void (async () => {
    try {
      const resp = await fetchDirectorApi(TTS_SPEAK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ character, line, floor, swipe }),
      });
      const data = (await resp.json().catch(() => ({}))) as any;
      if (stale() || !mediaStillValid(actionKey, boundChatId, mediaGen) || getLiveFloorSwipe(floor) !== swipe) {
        // 旧结果: 不写盘、不显示、不播放; 只撤掉自己那一条旧胶囊
        removeDirectorVoicePill(floor, actionKey);
        return;
      }
      if (!resp.ok || !data?.ok || !data?.audio_url) {
        console.warn(`${TAG}第 ${floor} 楼语音合成失败 (http_${resp.status}), 已跳过`);
        return;
      }
      const rawAudioUrl = String(data.audio_url);
      const audioPath = toRelativeVoicePath(rawAudioUrl);
      if (!audioPath) return;
      // 提交前再校验一次 (合成成功到写盘之间可能已切聊天/切 swipe)
      if (stale() || !mediaStillValid(actionKey, boundChatId, mediaGen) || getLiveFloorSwipe(floor) !== swipe) return;
      // 合成成功立即持久化 (跨刷新/切聊天/手机端恢复)
      savePersistedFloorVoice(boundChatId, {
        floor,
        swipe,
        character,
        line,
        audioPath,
        updatedAt: Date.now(),
      });
      upsertDirectorVoicePill(floor, actionKey, character, line, rawAudioUrl);
      notifyWorkbench();
      beacon(`tts_ok ${base_request_id}`);
      // 自动轻播一声: 走统一播放控制器 (按钮同步进入播放态; 自动播放受限时静默, 用户可点胶囊重播)
      try {
        const btn = window.parent?.document?.querySelector(
          `#chat .mes[mesid="${floor}"] .mes_text .dyt-voice-overlay[data-voice-url="${cssAttrValue(resolveVoicePlayUrl(audioPath))}"],` +
            `#chat .mes[mesid="${floor}"] .mes_text .dyt-voice-pill[data-voice-url="${cssAttrValue(resolveVoicePlayUrl(audioPath))}"]`,
        ) as HTMLElement | null;
        if (btn && !stale()) {
          const playingClass = btn.classList.contains('dyt-voice-overlay')
            ? 'dyt-voice-overlay--playing'
            : 'dyt-voice-pill--playing';
          toggleDirectorVoiceAudio(resolveVoicePlayUrl(audioPath), btn, playingClass);
        }
      } catch {
        /* ignore */
      }
    } catch (error) {
      console.warn(`${TAG}第 ${floor} 楼 TTS 异常:`, error);
    }
  })();
}

/** 演出类工具执行: show_image 走阶段 2 真出图; play_music 走阶段 4 真配乐; speak 走角色语音提示音 (均非阻塞) */
function executeTool(
  call: ToolCall,
  base_request_id: string,
  boundChatId: string,
  actionKey: string,
  opts?: { epochLease?: { chatId: string; epoch: number }; mediaGen?: number; toggleGen?: ToolToggleSnapshot },
) {
  // 原始参数只留在内存日志里, 绝不写进持久化登记表 (actionLog 只记 key/楼/swipe/工具)
  const argSize = String(call.function.arguments ?? '').length;
  console.info(`${TAG}导演调用 ${call.function.name} (参数 ${argSize} 字符)`);
  // 入口再校验一次开关快照: 导演等待响应期间关过哪怕一瞬间, 这条旧决策也不执行
  if (PERFORMANCE_TOOLS.has(call.function.name) && !toolEnabledForSnapshot(call.function.name, opts?.toggleGen)) {
    console.info(`${TAG}${call.function.name} 已过期 (开关代次变化), 跳过执行`);
    return;
  }
  if (call.function.name === 'show_image') {
    const args = parseToolArgs(call.function.arguments) as {
      subject?: string;
      camera_type?: string;
      camera?: string;
      prompt?: string;
      pose_id?: string;
      characters?: string[];
      outfit_ids?: string[];
      style?: string;
      use_prev_image?: boolean;
    };
    triggerRealImageGeneration(args, base_request_id, boundChatId, actionKey, opts);
  } else if (call.function.name === 'play_music') {
    const args = parseToolArgs(call.function.arguments) as { mood?: string; song_id?: string; title?: string; artist?: string; action?: string };
    triggerRealBgm(args, base_request_id, boundChatId, actionKey, opts);
  } else if (call.function.name === 'speak') {
    const args = parseToolArgs(call.function.arguments) as { character?: string; line?: string };
    triggerRealTts(args, base_request_id, boundChatId, actionKey, opts);
  }
}

/** get_bgm_candidates: 从用户精选网易云歌单按氛围抽取候选歌曲 */
async function queryBgmCandidates(args: { mood?: string; playlist_id?: string; count?: number }, boundChatId: string) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: '聊天已切换' } };
  }
  const qs = new URLSearchParams();
  if (args.mood) qs.set('mood', String(args.mood));
  if (args.playlist_id) qs.set('playlist_id', String(args.playlist_id));
  if (typeof args.count === 'number' && args.count > 0) qs.set('count', String(Math.min(12, Math.floor(args.count))));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18_000);
  try {
    const resp = await fetchDirectorApi(`${BGM_CANDIDATES_URL}?${qs.toString()}`, { signal: controller.signal });
    const data = await resp.json().catch(() => ({}));
    return resp.ok ? data : { ok: false, error: data?.error ?? `HTTP ${resp.status}`, message: data?.message ?? '' };
  } catch (error) {
    return { ok: false, error: 'bgm_candidates_failed', message: String((error as Error)?.message ?? error).slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/** 执行一次工具调用并返回 role:'tool' 的回填内容 (查询类返回真实资料, 演出类返回执行结果) */
async function executeToolCall(
  call: ToolCall,
  base_request_id: string,
  boundChatId: string,
  actionKey: string,
  duplicated = false,
  epochLease?: { chatId: string; epoch: number },
  toggleGen?: ToolToggleSnapshot,
): Promise<string> {
  const name = call.function.name;
  // 任务起跑时捕获楼层媒体代次并登记到 actionKey: 之后作废旧代次, 本任务的回包才失效
  const floorNo = Number(base_request_id.split('-', 1)[0]);
  const mediaGen = bindActionMediaGen(actionKey, boundChatId, floorNo);
  try {
    if (!toolEnabledForSnapshot(name, toggleGen)) {
      recordDebugDecision(`${name}(已关闭)`);
      return JSON.stringify({ ok: false, error: { code: 'disabled', message: `${name} 已在设置里关闭, 未执行` } });
    }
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
      const args = parseToolArgs(call.function.arguments) as { character: string; outfit_id?: string; custom_outfit?: string; reason?: string };
      const result = await setOutfit(args, boundChatId, floor, { actionKey, epochLease, mediaGen });
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'pick_palette') {
      const result = await pickPalette(parseToolArgs(call.function.arguments), boundChatId, { epochLease, actionKey, floor: floorNo, mediaGen });
      recordDebugQuery(summarizeQuery(name, result));
      return JSON.stringify(result);
    }
    if (name === 'get_bgm_candidates') {
      const result = await queryBgmCandidates(parseToolArgs(call.function.arguments), boundChatId);
      recordDebugQuery(result?.ok ? `歌单(${result.playlist?.name?.slice(0, 8) ?? ''}:${result.candidates?.length ?? 0}首)` : '歌单不可用');
      return JSON.stringify(result);
    }
    if (name === 'get_poses') {
      const a = parseToolArgs(call.function.arguments);
      const qs = new URLSearchParams();
      if (a.group) qs.set('group', String(a.group));
      if (a.keyword) qs.set('keyword', String(a.keyword));
      if (a.angle) qs.set('angle', String(a.angle));
      if (a.limit) qs.set('limit', String(a.limit));
      const data = await fetchJson<any>(`${POSES_QUERY_URL}?${qs.toString()}`);
      const result = data?.ok ? data : { ok: false, error: 'poses_unavailable', message: '姿势库不可用' };
      recordDebugQuery(result.ok ? `姿势库(${result.items?.length ?? 0}张)` : '姿势库不可用');
      return JSON.stringify(result);
    }
    if (PERFORMANCE_TOOLS.has(name) && duplicated) {
      // 同一回合同工具只演一次: 重复调用只回执, 不重演
      recordDebugDecision(`${name}(重复已跳过)`);
      return JSON.stringify({ ok: true, action: name, duplicate: true, message: '本回合已执行过该工具, 未重复执行' });
    }
    if (name === 'nothing' || PERFORMANCE_TOOLS.has(name)) {
      executeTool(call, base_request_id, boundChatId, actionKey, { epochLease, mediaGen, toggleGen });
      recordDebugDecision(name);
      return JSON.stringify(
        name === 'show_image'
          ? { ok: true, action: name, status: 'submitted', message: '已提交后台出图, 完成后自动呈现' }
          : { ok: true, action: name },
      );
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
    const resp = await fetchDirectorApi(url, { signal: controller.signal });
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

/** 取父窗口的柏宝书接口; 未就绪时等 st-baibai-book:ready, 超时返回 null (返回前必清监听, 不泄漏) */
async function getBaiBaiBook(timeoutMs = 2500): Promise<any | null> {
  const parent = window.parent as any;
  if (parent?.STBaiBaiBook) return parent.STBaiBaiBook;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // 记录已 resolve, 防止事件与超时双触发
  let settled = false;
  const onReady = () => resolveOnce();
  let resolveRace: () => void = () => undefined;
  function resolveOnce() {
    if (settled) return;
    settled = true;
    resolveRace();
  }
  try {
    const gate = new Promise<void>(resolve => {
      resolveRace = resolve;
    });
    timer = setTimeout(resolveOnce, timeoutMs);
    parent?.addEventListener?.('st-baibai-book:ready', onReady, { once: true });
    await gate;
  } finally {
    // 无论事件到达还是超时, 都撤掉监听与计时器 (热重载反复挂载也不堆积监听)
    if (timer !== null) clearTimeout(timer);
    parent?.removeEventListener?.('st-baibai-book:ready', onReady);
  }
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
  const rows = Array.isArray(env?.rows) ? env.rows : [];
  // 只缓存成功结果: 素材库暂时 404 不能把空表缓存到会话结束
  if (rows.length) charactersCache = rows;
  return rows;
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
      if (hit && typeof hit === 'object' && (hit.outfit_id || hit.description)) {
        const floor = Number(hit.floor ?? 0);
        const stale = floor < getLastMessageId();
        const displayName = hit.character_name ?? hitKey ?? cur ?? '';
        return {
          ok: true,
          source: 'set_outfit',
          character: hitKey,
          character_name: displayName,
          outfit_id: hit.outfit_id || '',
          name: hit.name ?? '',
          description: hit.description ?? '',
          keywords: hit.keywords ?? '',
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

/** set_outfit: 把「当前造型」按聊天写入聊天变量 (衣柜套装与剧情原文服装统一管理, 只改自己那片) */
async function setOutfit(
  args: { character: string; outfit_id?: string; custom_outfit?: string; reason?: string },
  boundChatId: string,
  floor: number,
  opts?: { actionKey?: string; epochLease?: { chatId: string; epoch: number }; mediaGen?: number },
) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝写入新聊天` } };
  }
  // 入口同步捕获快照: 后续 await 回来一律按这份 epoch/代次判断, 不在异步里重读新代次
  const epochLease = opts?.epochLease ?? bindChatEpoch();
  const actionKey = opts?.actionKey;
  const mediaGen = bindActionMediaGen(actionKey ?? `${boundChatId}:${floor}:set_outfit`, boundChatId, floor, opts?.mediaGen);
  const stillCurrent = () => chatBoundOk(boundChatId) && chatEpochOk(epochLease) && (!actionKey || mediaStillValid(actionKey, boundChatId, mediaGen));
  const outfitId = String(args.outfit_id ?? '').trim();
  const customOutfit = String(args.custom_outfit ?? '').trim();
  if (!args.character || (!outfitId && !customOutfit)) {
    return { ok: false, error: { code: 'bad_input', message: 'set_outfit 需要 character, 并且 outfit_id 与 custom_outfit 至少传一个' } };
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
  let name = outfitId;
  let description = '';
  let keywords = '';
  let sourceKind: 'wardrobe' | 'custom_outfit' = 'wardrobe';
  if (outfitId) {
    const env = await fetchJson<any>(`${ASSETS_BASE}/wardrobe.json`);
    const rows = env?.rows;
    if (Array.isArray(rows)) {
      const hit = rows.find(o => o.id === outfitId);
      if (hit) {
        if (hit.name) name = hit.name;
        description = String(hit.description ?? '').trim();
        keywords = String(hit.keywords ?? '').trim();
      }
    }
  } else {
    sourceKind = 'custom_outfit';
    name = customOutfit.slice(0, 24);
    description = customOutfit;
  }
  const chatKey = String(boundChatId);
  // await 之后、提交之前再校验聊天/epoch/源是否过期: 绝不把 B 的造型写进 A 的分片
  if (!stillCurrent()) {
    return { ok: false, error: { code: 'stale_source', message: '楼层已重写/聊天已切换, 本次换装记录作废' } };
  }
  const vars = getVariables({ type: 'chat' });
  const chat = { ...(vars?.[chatKey] ?? {}) };
  chat[key] = {
    outfit_id: outfitId,
    name,
    description,
    keywords,
    source: sourceKind,
    floor,
    reason: args.reason ?? '',
    updated_at: Date.now(),
    character_name: displayName,
  };
  insertOrAssignVariables({ [chatKey]: chat }, { type: 'chat' });
  return {
    ok: true,
    source: 'chat_var',
    source_kind: sourceKind,
    chat_id: chatKey,
    character: key,
    character_name: displayName,
    resolved: !unresolved,
    unresolved,
    outfit_id: outfitId,
    name,
    description,
    keywords,
    floor,
    ...(sourceKind === 'custom_outfit' ? { note: '已按剧情原文锁定服装描述, 后续出图自动强制带上' } : {}),
    ...(unresolved ? { note: `称呼「${args.character}」未匹配到角色库 id, 已按原文记录 (unresolved)` } : {}),
  };
}

/** 读按聊天 id 分片的独立聊天变量 (如 导演台当前色卡 / 导演台最近成图) */
function readChatScopedVar<T = any>(key: string, boundChatId: string): T | null {
  try {
    const vars = getVariables({ type: 'chat' }) as Record<string, any>;
    const map = vars?.[key];
    if (!map || typeof map !== 'object') return null;
    const entry = map[String(boundChatId)];
    return entry && typeof entry === 'object' ? (entry as T) : null;
  } catch (error) {
    console.warn(`${TAG}读聊天变量 ${key} 失败:`, error);
    return null;
  }
}

/** 写按聊天 id 分片的独立聊天变量 (只改本 key 下本聊天的分片, 不整表覆盖) */
function writeChatScopedVar(key: string, boundChatId: string, value: any) {
  try {
    const vars = getVariables({ type: 'chat' }) as Record<string, any>;
    const prev = vars?.[key];
    const map = prev && typeof prev === 'object' && !Array.isArray(prev) ? { ...prev } : {};
    map[String(boundChatId)] = value;
    insertOrAssignVariables({ [key]: map }, { type: 'chat' });
  } catch (error) {
    console.warn(`${TAG}写聊天变量 ${key} 失败:`, error);
  }
}

/** POST JSON (带超时); 非 2xx 或解析失败抛出 */
async function postJson<T>(url: string, body: any, timeoutMs: number): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetchDirectorApi(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: controller.signal,
    });
    const text = await resp.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!resp.ok) {
      const message = parsed?.message ?? text.slice(0, 200) ?? `HTTP ${resp.status}`;
      throw new Error(`HTTP ${resp.status}: ${message}`);
    }
    if (parsed === null) throw new Error('返回非 JSON');
    return parsed as T;
  } finally {
    clearTimeout(timer);
  }
}

/** pick_palette: 调 5500 从 Sakugabooru 实抽 7 色色卡, 按 boundChatId 存入聊天变量并返回给导演 */
async function pickPalette(
  args: { reason?: string; tags?: string; mood?: string },
  boundChatId: string,
  opts?: { epochLease?: { chatId: string; epoch: number }; actionKey?: string; floor?: number; mediaGen?: number },
) {
  if (!chatBoundOk(boundChatId)) {
    return { ok: false, error: { code: 'chat_mismatch', message: `当前聊天已切换 (绑定 ${boundChatId.slice(0, 10)}), 拒绝切换色卡` } };
  }
  // 入口同步捕获 epoch 与楼层代次快照 (缺省按当前聊天绑定), 之后所有校验都用这份快照
  const epochLease = opts?.epochLease ?? bindChatEpoch();
  const actionKey = opts?.actionKey;
  const floorNo = typeof opts?.floor === 'number' ? opts.floor : Number.NaN;
  const mediaGen = Number.isFinite(floorNo)
    ? bindActionMediaGen(actionKey ?? `${boundChatId}:${floorNo}:pick_palette`, boundChatId, floorNo, opts?.mediaGen)
    : undefined;
  const stillCurrent = () =>
    chatBoundOk(boundChatId) &&
    chatEpochOk(epochLease) &&
    (!actionKey || mediaStillValid(actionKey, boundChatId, mediaGen));
  let data: any;
  try {
    data = await postJson<any>(
      SAKUGA_PALETTE_URL,
      {
        ...(args.tags ? { tags: String(args.tags).trim() } : {}),
        ...(args.mood ? { mood: String(args.mood).trim() } : {}),
      },
      PALETTE_TIMEOUT_MS,
    );
  } catch (error) {
    return {
      ok: false,
      error: { code: 'palette_unavailable', message: `色卡服务不可用: ${String((error as Error)?.message ?? error).slice(0, 200)}` },
    };
  }
  if (!data?.ok || !data?.custom_style || !Array.isArray(data?.hex_colors)) {
    return {
      ok: false,
      error: { code: 'palette_failed', message: String(data?.message ?? '色卡服务未返回有效色卡').slice(0, 200) },
    };
  }
  // 抽色期间可能已切聊天/作废: 提交前再校验一次, 这一楼的色卡绝不写进别的分片
  if (!stillCurrent()) {
    return { ok: false, error: { code: 'stale_source', message: '聊天已切换或楼层已重写, 本次色卡未写入' } };
  }
  const record = {
    palette_id: data.palette_id ?? '',
    name: String(data.name ?? '').trim(),
    custom_style: data.custom_style,
    hex_colors: data.hex_colors,
    provenance: data.provenance ?? {},
    scene_reason: String(args.reason ?? ''),
    updated_at: Date.now(),
  };
  writeChatScopedVar(CHAT_PALETTE_KEY, boundChatId, record);
  notifyWorkbench();
  console.info(`${TAG}色卡已切换: ${record.palette_id} (${record.hex_colors.length} 色)`);
  return {
    ok: true,
    ...record,
    ...(data.fallback ? { fallback: true } : {}),
    ...(args.reason ? { note: '已记入本聊天色卡, 后续同场景出图自动沿用' } : {}),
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

/**
 * 调试信标: 只有调试态或测试沙箱 (Playwright webdriver / 已存在的 __daoyantai) 才写入.
 * 生产纯玩浏览器不再创建 window.top.__daoyantai; 非调试态只写简短状态标签, 绝不带正文/台词/角色原名.
 */
function beacon(event: string) {
  try {
    const topWin = (window as Window & { top?: Window }).top;
    if (!topWin) return;
    const sandbox = !!navigator?.webdriver || !!topWin.__daoyantai;
    // 生产纯玩: 既非调试态、也不是测试沙箱 → 绝不创建 window.top.__daoyantai
    if (!DEBUG_BEACON && !sandbox) return;
    const b = (topWin.__daoyantai ??= { loadedAt: Date.now(), events: [] });
    b.events.push(`${new Date().toISOString().slice(11, 19)} ${DEBUG_BEACON ? event : event.slice(0, 80)}`);
    if (b.events.length > 50) b.events.shift();
  } catch {
    /* 跨源不可达时静默 */
  }
}

/** 本实例唯一标识: 楼层 UI 节点都打上它, 卸载/热重载时只清自己的, 绝不误删新实例的 UI */
const INSTANCE_ID = newShotGeneration();

/** 卸载/重建时只清本实例挂在楼层里的导演 UI (图片卡/语音胶囊), 不碰重挂实例重建的节点 */
function cleanupOwnFloorUi() {
  try {
    const doc = window.parent?.document;
    if (!doc) return;
    doc
      .querySelectorAll('#chat .mes_text .dyt-image-card, #chat .mes_text .dyt-voice-pill, #chat .mes_text .dyt-voice-overlay')
      .forEach(el => {
        if ((el as HTMLElement).dataset.dytInstance === INSTANCE_ID) el.remove();
      });
  } catch {
    /* ignore */
  }
  mediaUrlRegistry.clear();
  mediaUrlTargets.clear();
  voiceIntentTokens.clear();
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
  const label = ({ nothing: '不演', show_image: '出图', play_music: '换歌', speak: '语音' } as Record<string, string>)[tool] ?? tool;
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
    return `已锁定服装·${result.name ?? result.outfit_id ?? ''}${result.source_kind === 'custom_outfit' ? '(原文)' : ''}`;
  }
  if (tool === 'pick_palette') {
    return `色卡·${result.palette_id ?? '失败'}${result.fallback ? '(兜底)' : ''}`;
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
  if (getDirectorConfig().debug_toast) {
    toastr.info(toastText(line, 200), `${TAG}足迹`, { timeOut: 10000 });
  }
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
  /** 旧版登记表存过原始参数: 仅为兼容既有数据保留字段, 新登记一律不写 (不用 .optional() 以兼容回归夹具最小 zod 桩) */
  args: z.string().default(''),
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

/** 登记一个动作 (submitted); 同 key 只登记一次; 原始参数不入表 (actionLog 不存 args) */
function recordAction(entry: { key: string; chat_id: string; floor: number; swipe: number; tool: string }) {
  if (actionLog.actions.some(a => a.key === entry.key)) {
    return;
  }
  actionLog.actions.push({
    key: entry.key,
    chat_id: entry.chat_id,
    floor: entry.floor,
    swipe: entry.swipe,
    tool: entry.tool,
    // 原始工具参数绝不入表 (旧数据里可能有, 新登记固定空串)
    args: '',
    at: Date.now(),
    status: 'submitted',
    told: false,
  });
  // 只保留最近 100 条: 优先淘汰"已告知"或"仍在 submitted"的旧条目, 尽量保留未告知的作废通知
  if (actionLog.actions.length > 100) {
    const excess = actionLog.actions.length - 100;
    const removable: ActionEntry[] = [];
    const protectedVoids: ActionEntry[] = [];
    for (const a of actionLog.actions) {
      if (a.status === 'void' && !a.told) protectedVoids.push(a);
      else removable.push(a);
    }
    const drop = new Set<ActionEntry>(removable.slice(0, excess));
    // 可淘汰的不够数时, 才动未告知的作废条目 (最旧的)
    if (drop.size < excess) {
      for (const a of protectedVoids) {
        if (drop.size >= excess) break;
        drop.add(a);
      }
    }
    actionLog.actions = actionLog.actions.filter(a => !drop.has(a));
  }
  actionLogDirty = true;
  flushActionLog();
}

/**
 * 同 swipe 正文被编辑重写/作废的代次: 第一次自动审阅用 `<楼>-<swipe>` (兼容 17 项门禁),
 * 之后同一 swipe 再跑用 `<楼>-<swipe>-v<rev>`, 免得桥把新请求当成旧的幂等重放。
 */
const floorContentRev = new Map<string, number>();
/**
 * 刷新/重载后内存代次归零, 但 actionLog 已持久化: 从同楼同 swipe 的历史 reqId 推出"下一可用版本",
 * 避免新请求又用回已被 void 的 `<楼>-<swipe>` / `-v1` (被 recordAction 跳过且被判无效).
 */
function getMinUnusedRevFromActionLog(chatId: string, floor: number, swipe?: number): number {
  let min = 0;
  for (const a of actionLog.actions) {
    if (a.chat_id !== chatId || a.floor !== floor) continue;
    if (typeof swipe === 'number' && a.swipe !== swipe) continue;
    // key = `<dyt_chat_id>:<reqId>:<tool>`
    const first = a.key.indexOf(':');
    const last = a.key.lastIndexOf(':');
    if (first < 0 || last <= first) continue;
    const reqId = a.key.slice(first + 1, last);
    if (reqId === `${floor}-${a.swipe}`) {
      min = Math.max(min, 1);
      continue;
    }
    const m = new RegExp(`^${floor}-${a.swipe}-v(\\d+)$`).exec(reqId);
    if (m) min = Math.max(min, Number(m[1]) + 1);
  }
  return min;
}
function floorContentRevKey(chatId: string, floor: number, swipe: number): string {
  return `${chatId}:${floor}:${swipe}`;
}
function getFloorContentRev(chatId: string, floor: number, swipe?: number): number {
  const memRev = typeof swipe === 'number' ? floorContentRev.get(floorContentRevKey(chatId, floor, swipe)) ?? 0 : 0;
  return Math.max(memRev, getMinUnusedRevFromActionLog(chatId, floor, swipe));
}
function bumpFloorContentRev(chatId: string, floor: number, swipe: number): number {
  const key = floorContentRevKey(chatId, floor, swipe);
  const rev = getFloorContentRev(chatId, floor, swipe) + 1;
  floorContentRev.set(key, rev);
  if (floorContentRev.size > 400) {
    const oldest = floorContentRev.keys().next().value;
    if (typeof oldest === 'string' && oldest !== key) floorContentRev.delete(oldest);
  }
  return rev;
}

/** 作废某楼层的所有未作废动作; 返回本次作废的条目 (供告知导演) */
function voidActionsFor(chatId: string, floor: number, reason: string): ActionEntry[] {
  // 首答前尚无动作可作废；此时先撤销正在审阅的正文，即使后来又切回相同文本也不能复活。
  if (activeReview?.chatId === chatId && activeReview.floor === floor) activeReview.invalidated = true;
  // 楼层代次 +1: 作废此前所有在途出图/配音/配乐回包; 之后新发起的演出用新代次, 正常执行与落盘
  bumpFloorMediaGen(chatId, floor);
  const hit = actionLog.actions.filter(
    a => a.chat_id === chatId && a.floor === floor && a.status === 'submitted',
  );
  // 按 swipe 精确递增内容代次: 仅递增受影响的 swipe，避免污染全新未审 swipe 的首次 `<楼>-<swipe>` reqId
  const affectedSwipes = new Set<number>();
  for (const a of hit) affectedSwipes.add(a.swipe);
  if (reason !== 'swipe 切换') {
    const liveSwipe = getLiveFloorSwipe(floor);
    if (typeof liveSwipe === 'number') affectedSwipes.add(liveSwipe);
  }
  for (const sw of affectedSwipes) bumpFloorContentRev(chatId, floor, sw);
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
  for (const k of [...handled]) {
    if (k.startsWith(`${chatId}:${floor}:`)) handled.delete(k);
  }
  removeDirectorImageCard(floor);
  removeDirectorVoicePill(floor);
  deletePersistedFloorShot(chatId, floor);
  deletePersistedFloorVoice(chatId, floor);
  notifyWorkbench();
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
/** 回合串行，最多只需要一张在途凭据；不将正文写入持久化变量或日志。 */
let activeReview: { chatId: string; floor: number; invalidated: boolean } | null = null;

function readFloorInput(floor: number) {
  const msg = getChatMessages(floor, { include_swipes: true })[0];
  if (!msg || msg.message_id !== floor) return null;
  const swipe = msg.swipe_id ?? 0;
  // 老版 Helper 有 message，新版 include_swipes 返回 swipes 数组。
  const legacy = (msg as typeof msg & { message?: string }).message;
  return { swipe, text: legacy?.trim() || String(msg.swipes?.[swipe] ?? '').trim() };
}

async function handleFloor(message_id: number, chat_id: string, opts?: { forceManual?: boolean; epoch?: number; swipe?: number; expectedSwipe?: number }) {
  try {
    await handleFloorInner(message_id, chat_id, opts);
  } catch (error) {
    console.error(`${TAG}处理第 ${message_id} 楼时出错:`, error);
    toastr.error(toastText((error as Error)?.message ?? error, 300), `${TAG}处理出错`);
  }
}

async function handleFloorInner(message_id: number, chat_id: string, opts?: { forceManual?: boolean; epoch?: number; swipe?: number; expectedSwipe?: number }) {
  beacon(`handle ${message_id} chat=${String(chat_id).slice(0, 10)}`);
  // 入队时绑定的 epoch: 排队期间聊天被切走/脚本卸载, 即使又切回同一聊天也不得执行离开前的任务
  const lease = { chatId: chat_id, epoch: typeof opts?.epoch === 'number' ? opts.epoch : bindChatEpoch().epoch };
  const stillQueued = () => !disposed && chatEpochOk(lease) && getCurrentChatIdSafe() === chat_id;

  // 等正文落楼: message_received 可能在文本写入前触发 (本环境实测如此).
  // chat_id 已在入队时绑定, 此后等待/处理/作废通知全程只用这一个聊天.
  // 等待期间仍校验聊天未被切走 (getChatMessages 只读当前聊天, 切走会串台), 切走即放弃本楼——新聊天的新楼自会触发新事件.
  let text = '';
  let swipe_id = typeof opts?.swipe === 'number' ? opts.swipe : 0;
  for (let waited = 0; waited < WAIT_TEXT_MS; waited += 2_000) {
    if (!stillQueued()) {
      beacon(`bail ${message_id} chat changed`);
      console.info(`${TAG}第 ${message_id} 楼等待期间聊天已切换 (仍绑 ${String(chat_id).slice(0, 10)}), 放弃`);
      return;
    }
    const cur = readFloorInput(message_id);
    swipe_id = cur?.swipe ?? 0;
    text = cur?.text ?? '';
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
  if (!stillQueued()) {
    beacon(`bail ${message_id} epoch changed`);
    return;
  }
  // 手动重审绑定入队时的 swipe: 排队期间切了 swipe, 这句旧台词已不是当前正文, 直接放弃
  if (typeof opts?.expectedSwipe === 'number' && swipe_id !== opts.expectedSwipe) {
    beacon(`bail ${message_id} swipe changed`);
    return;
  }

  const key = `${chat_id}:${message_id}:${swipe_id}`;
  if (!opts?.forceManual && handled.has(key)) {
    console.info(`${TAG}第 ${message_id} 楼 (swipe ${swipe_id}) 已处理过, 跳过`);
    return;
  }
  console.info(`${TAG}第 ${message_id} 楼 (swipe ${swipe_id}) 已生成, 交给导演审阅…`);
  if (getDirectorConfig().debug_toast) {
    toastr.info(toastText(`第 ${message_id} 楼 (swipe ${swipe_id})`), `${TAG}交给导演审阅`, { timeOut: 5000 });
  }
  // 阶段 3: 若有本聊天的未告知作废, 让导演知道楼被重写过; 通知送达成功后才销账
  const pendingVoid = peekUntoldVoid(chat_id);
  const recentCamIds = readChatScopedVar<string[]>(CHAT_RECENT_CAMERAS_KEY, chat_id);
  const recentCamHint =
    Array.isArray(recentCamIds) && recentCamIds.length
      ? `【机位轮换约束】最近已用机位：${recentCamIds
          .map(id => CAMERA_POOL.find(c => c.id === id)?.name || id)
          .join('、')} —— 本楼若出图，严禁重复以上机位，必须从其余机位里选。\n`
      : '';
  const manualHint = opts?.forceManual
    ? '【用户手动要求重新审阅/补拍本楼】请重新评估本楼剧情；若适合出图请换一组新机位重拍，不要因之前已审过而直接跳过。\n'
    : '';
  const messages: ChatMessage[] = [
    { role: 'system', content: DIRECTOR_RULES },
    {
      role: 'user',
      content:
        (pendingVoid ? `${pendingVoid.text}\n\n` : '') +
        manualHint +
        recentCamHint +
        `第 ${message_id} 楼剧情已生成 (swipe ${swipe_id})。` +
        `请阅读以下内容, 按你的判断调用工具 (nothing / show_image / play_music / speak; 有鲜活角色对白时优先调 speak 轻播一句 ≤20 字角色台词提示音; 信息不足可先查 get_story_context / get_character_info / get_outfit / get_wardrobe; 仅在场景明显切换时调 pick_palette):\n\n${text}`,
    },
  ];
  // 自动首审 reqId 首次保留 `<楼>-<swipe>` (17 项门禁与桥幂等依赖); 同一 swipe 被编辑重写 (含刷新前已 void) 后改用 `-v<rev>`;
  // 手动重审带独立时间戳。同一轮网络重试仍由 postChatWithRetry 复用同一 request_id 与请求体。
  const contentRev = getFloorContentRev(chat_id, message_id, swipe_id);
  const reqId = opts?.forceManual
    ? `${message_id}-${swipe_id}-m${Date.now()}`
    : contentRev > 0
      ? `${message_id}-${swipe_id}-v${contentRev}`
      : `${message_id}-${swipe_id}`;
  const review = (activeReview = { chatId: chat_id, floor: message_id, invalidated: false });
  const sourceIsCurrent = () => {
    if (review.invalidated || disposed || !chatEpochOk(lease) || getCurrentChatIdSafe() !== chat_id) return false;
    try {
      const live = readFloorInput(message_id);
      return live?.swipe === swipe_id && live.text === text;
    } catch {
      return false; // 已删楼或 Helper 暂时读不到：不能凭旧图景开演。
    }
  };
  try {
    // 同一 swipe 重写会让旧 key 失效: 重跑前撤掉旧登记, 让新版本生成新 id 的媒体也能落地
    const accepted = await runDirectorRound(`${getSessionPrefix()}${chat_id}`, reqId, messages, sourceIsCurrent, lease);
    if (!accepted) { beacon(`stale ${reqId}`); return; }
    // handled 分离失败/完成: 只有审阅成功才算"已处理", 失败后同一 swipe 仍可重新入队
    handled.add(key);
    if (pendingVoid) markVoidTold(pendingVoid.key);
  } finally {
    if (activeReview === review) activeReview = null;
  }
}

function enqueueFloor(message_id: number, type: string) {
  beacon(`enqueue ${message_id} type=${type}`);
  if (!INTERESTING_TYPES.includes(type)) {
    console.info(`${TAG}忽略楼层事件 (第 ${message_id} 楼, type=${type})`);
    return;
  }
  // 入队时即绑定聊天与 epoch: 事件触发当时所在的聊天, 此后该楼等待/处理/作废通知全程只用它, 不再中途改绑
  const chat_id = SillyTavern.getCurrentChatId();
  if (!chat_id) {
    toastr.warning('拿不到聊天 ID, 跳过', TAG);
    return;
  }
  const lease = bindChatEpoch();
  // 入队时也记下当时的 swipe (可能还读不到, 出队后 handleFloorInner 再读实时 swipe)
  let queuedSwipe = 0;
  try {
    queuedSwipe = getChatMessages(message_id, { include_swipes: true })[0]?.swipe_id ?? queuedSwipe;
  } catch {
    /* Helper 暂时读不到就沿用入队时的 swipe */
  }
  queue = queue
    .then(() => (chatEpochOk(lease) && !disposed ? errorCatched(handleFloor)(message_id, chat_id, { epoch: lease.epoch, swipe: queuedSwipe }) : undefined))
    .catch(error => {
      console.error(`${TAG}队列异常:`, error);
      toastr.error(toastText(error, 200), `${TAG}出错`);
    });
}

// ---------------------------------------------------------------------------
// 导演台工作台桥接 (供 workbench.ts 前端 UI 读写; 纯数据, 不含 DOM 渲染)
// ---------------------------------------------------------------------------

function getCurrentChatIdSafe(): string {
  try {
    return SillyTavern.getCurrentChatId() || '';
  } catch {
    return '';
  }
}

function getLiveFloorSwipe(floor: number): number | null {
  try {
    const msg = getChatMessages(floor, { include_swipes: true })[0];
    if (!msg) return null;
    return msg.swipe_id ?? 0;
  } catch {
    return null;
  }
}

/** 招牌色卡中文名兜底映射 (避免界面直接暴露程序员英文 ID) */
const CURATED_PALETTE_NAMES: Record<string, string> = {
  autumn_night_clean: '秋夜路灯·清透蓝紫暖金',
  sunny_sky_shinkai: '新海诚式·高透明晴空正午',
  summer_film_day: '日系剧场版·通透暖阳日常',
  sakuga_114428_warm: 'Sakuga #114428·黄昏暖绿金',
  rainy_neon_cool: '雨夜冷蓝·清透窗边霓虹',
  indoor_warm_cozy: '室内暖光·咖啡馆与居家柔光',
  morning_mist_fresh: '清晨微光·薄雾淡金青',
  suspense_crimson_teal: '悬疑冷青·暗红张力夜色',
};

/** 从色卡记录提取至多 7 个 hex 色点 (hex_colors / colors / custom_style 正则兜底) */
function extractPaletteColors(record: any): string[] {
  const colors: string[] = [];
  const collect = (raw: unknown) => {
    const matches = String(raw ?? '').match(/#[0-9A-Fa-f]{6}/g) ?? [];
    for (const hex of matches) {
      const normalized = hex.toUpperCase();
      if (!colors.includes(normalized)) colors.push(normalized);
      if (colors.length >= 7) return;
    }
  };
  const source = Array.isArray(record?.hex_colors)
    ? record.hex_colors
    : Array.isArray(record?.colors)
      ? record.colors
      : [];
  source.forEach(collect);
  return colors.slice(0, 7);
}

function getCurrentPaletteInfo(): { id: string; name: string; colors: string[] } | null {
  try {
    const chatId = getCurrentChatIdSafe();
    if (!chatId) return null;
    const record = readChatScopedVar<any>(CHAT_PALETTE_KEY, chatId);
    if (!record || typeof record !== 'object') return null;
    const colors = extractPaletteColors(record);
    const id = String(record.palette_id ?? record.paletteId ?? record.id ?? '').trim();
    const customStyle = String(record.custom_style ?? '').trim();
    if (!id && !customStyle && !colors.length) return null;
    const storedName = String(record.name ?? '').trim();
    const name = storedName || CURATED_PALETTE_NAMES[id] || id || '已定色卡';
    return { id: id || 'custom-palette', name, colors };
  } catch {
    return null;
  }
}

function clearCurrentPaletteInfo() {
  try {
    const chatId = getCurrentChatIdSafe();
    if (chatId) writeChatScopedVar(CHAT_PALETTE_KEY, chatId, null);
    toastr.info('已清除当前色卡，下幕自动重抽', TAG);
    notifyWorkbench();
  } catch (error) {
    console.warn(`${TAG}清除色卡失败:`, error);
  }
}

function getWorkbenchCurrentBgm() {
  const chatId = getCurrentChatIdSafe();
  if (!chatId) return null;
  if (currentBgmState && currentBgmState.chatId !== chatId) currentBgmState = null;
  if (pendingBgm && pendingBgm.chatId !== chatId) pendingBgm = null;
  // 搜曲中也有旧曲在播时: 明确标出"正在切到 X", 同时保留旧曲信息, 设置界面不再显示空白
  if (pendingBgm) {
    const switching = !!currentBgmState;
    return {
      title: pendingBgm.title,
      artist: pendingBgm.artist,
      pending: true,
      ...(switching && currentBgmState ? { switchingFrom: currentBgmState.title } : {}),
    };
  }
  if (currentBgmState) return { title: currentBgmState.title, artist: currentBgmState.artist };
  return null;
}

function stopWorkbenchBgm() {
  pendingBgm = null;
  try {
    pauseAudio('bgm');
  } catch (error) {
    console.warn(`${TAG}暂停 BGM 失败:`, error);
  }
  currentBgmState = null;
  notifyWorkbench();
}

/** 合并当前聊天的剧照索引与语音索引 (均按 live swipe 过滤), 按楼层倒序返回 */
function buildDirectorTimeline(): DirectorTimelineItem[] {
  try {
    const chatId = getCurrentChatIdSafe();
    if (!chatId) return [];
    const shotsIndex = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, chatId) ?? {};
    const voicesIndex = readChatScopedVar<Record<string, PersistedFloorVoice>>(CHAT_VOICES_INDEX_KEY, chatId) ?? {};
    const liveSwipes = new Map<number, number | null>();
    const swipeOf = (floor: number): number | null => {
      if (!liveSwipes.has(floor)) liveSwipes.set(floor, getLiveFloorSwipe(floor));
      return liveSwipes.get(floor) ?? null;
    };
    const items = new Map<number, DirectorTimelineItem>();

    if (shotsIndex && typeof shotsIndex === 'object') {
      for (const entry of Object.values(shotsIndex)) {
        if (!entry || !Array.isArray(entry.shots) || !entry.shots.length) continue;
        const live = swipeOf(entry.floor);
        if (live === null || live !== entry.swipe) continue;
        const activeIdx = Math.max(0, Math.min(Number(entry.activeIdx) || 0, entry.shots.length - 1));
        items.set(entry.floor, {
          floor: entry.floor,
          swipe: entry.swipe,
          subject: String(entry.subject ?? ''),
          activeIdx,
          ...(entry.judgeReason ? { judgeReason: entry.judgeReason } : {}),
          shots: entry.shots.map(shot => ({
            camId: String(shot.camId ?? ''),
            camName: String(shot.camName ?? ''),
            displayUrl: resolveDirectorMediaUrl(String(shot.galleryUrl || shot.imageUrl || '')),
            ...(shot.sec ? { sec: shot.sec } : {}),
          })),
          voice: null,
          updatedAt: Number(entry.updatedAt) || 0,
        });
      }
    }

    if (voicesIndex && typeof voicesIndex === 'object') {
      for (const entry of Object.values(voicesIndex)) {
        if (!entry || typeof entry !== 'object') continue;
        const live = swipeOf(entry.floor);
        if (live === null || live !== entry.swipe) continue;
        const playUrl = resolveVoicePlayUrl(entry.audioPath);
        if (!playUrl) continue;
        const voice = { character: String(entry.character ?? ''), line: String(entry.line ?? ''), playUrl };
        const existing = items.get(entry.floor);
        if (existing) {
          existing.voice = voice;
          existing.updatedAt = Math.max(existing.updatedAt, Number(entry.updatedAt) || 0);
        } else {
          items.set(entry.floor, {
            floor: entry.floor,
            swipe: entry.swipe,
            subject: '',
            activeIdx: 0,
            shots: [],
            voice,
            updatedAt: Number(entry.updatedAt) || 0,
          });
        }
      }
    }

    return [...items.values()].sort((a, b) => b.floor - a.floor);
  } catch (error) {
    console.warn(`${TAG}读取工作台时间轴失败:`, error);
    return [];
  }
}

/** 工作台切换某楼机位: 同步刷新楼层卡片 DOM (保留左下角语音叠层) + 异步上传图库并持久化 */
function selectFloorShotFromWorkbench(floor: number, nextIdx: number) {
  try {
    const chatId = getCurrentChatIdSafe();
    if (!chatId) return;
    const index = readChatScopedVar<Record<string, PersistedFloorShot>>(CHAT_SHOTS_INDEX_KEY, chatId);
    if (!index || typeof index !== 'object') return;
    const liveSwipe = getLiveFloorSwipe(floor);
    if (liveSwipe === null) return;
    const entry =
      index[`${floor}:${liveSwipe}`] ??
      Object.values(index).find(item => item?.floor === floor && item?.swipe === liveSwipe);
    if (!entry || !Array.isArray(entry.shots) || !entry.shots.length) return;
    const idx = Math.max(0, Math.min(Math.floor(Number(nextIdx) || 0), entry.shots.length - 1));
    const actionKey = `restored:${chatId}:${floor}:${entry.swipe}`;
    const generationId = entry.generationId || newShotGeneration();
    const job = activeShootingFloors.get(shotFloorKey(chatId, floor));
    if (job && (job.id !== generationId || job.cancelled)) return;
    const activeIdxRef = job?.selection ?? { idx, userPicked: true, judgeReason: entry.judgeReason };
    activeIdxRef.idx = idx;
    activeIdxRef.userPicked = true;
    renderMultiShotCard(
      floor,
      actionKey,
      entry.subject,
      entry.shots,
      entry.shots.length,
      entry.shots.length,
      activeIdxRef,
      { chatId, swipe: entry.swipe, generationId },
    );
    // 立即持久化 activeIdx, 工作台缩略图高亮/重进恢复马上生效
    savePersistedFloorShot(chatId, { ...entry, generationId, activeIdx: idx, updatedAt: Date.now() });
    void archiveFloorShot(chatId, floor, entry.swipe, generationId, idx, entry.shots[idx]);
  } catch (error) {
    console.warn(`${TAG}工作台切换机位失败:`, error);
  }
}

/** 工作台撤图: 删除楼层卡片与持久化剧照; 若本楼有语音则自动退回底部 .dyt-voice-pill */
function removeFloorShotFromWorkbench(floor: number) {
  try {
    const chatId = getCurrentChatIdSafe();
    if (!chatId) return;
    removeDirectorImageCard(floor);
    deletePersistedFloorShot(chatId, floor);
    notifyWorkbench();
  } catch (error) {
    console.warn(`${TAG}工作台撤图失败:`, error);
  }
}

function jumpToDirectorFloor(floor: number) {
  try {
    const doc = window.parent?.document;
    const mes = doc?.querySelector(`#chat .mes[mesid="${floor}"]`) as HTMLElement | null;
    if (!mes) return;
    mes.scrollIntoView({ behavior: 'smooth', block: 'center' });
    mes.classList.remove('dyt-mes-flash');
    void mes.offsetWidth;
    mes.classList.add('dyt-mes-flash');
    window.setTimeout(() => mes.classList.remove('dyt-mes-flash'), 1250);
  } catch {
    /* ignore */
  }
}

function isDirectorVoiceUrlPlaying(playUrl: string): boolean {
  return !!playUrl && !!activeVoicePlayback && activeVoicePlayback.url === playUrl;
}

/** 手动重审在途集合: 只合并"同一聊天+同一楼+同 swipe+同 epoch"的重复点击; 不同楼层各自独立入队 */
const manualReviewPending = new Set<string>();
/** 手动重审: 不跳过去重 (出队时强制重审), 连按同一楼合并成一次 (不传 floor 时取当前聊天最新一条非用户楼层) */
function manualReviewFloor(floor?: number) {
  try {
    const chatId = SillyTavern.getCurrentChatId();
    if (!chatId) {
      toastr.warning('拿不到聊天 ID，无法重审', TAG);
      return;
    }
    let targetFloor = typeof floor === 'number' && Number.isFinite(floor) ? Math.floor(floor) : NaN;
    if (!Number.isFinite(targetFloor)) {
      const lastId = getLastMessageId();
      const all = getChatMessages(`0-${lastId}`);
      for (let i = all.length - 1; i >= 0; i--) {
        const msg = all[i] as any;
        if (!msg) continue;
        const isUser = msg.is_user === true || msg.role === 'user';
        if (!isUser) {
          targetFloor = Number(msg.message_id);
          break;
        }
      }
    }
    if (!Number.isFinite(targetFloor) || targetFloor < 0) {
      toastr.info('当前聊天没有可重审的楼层', TAG);
      return;
    }
    const msg = getChatMessages(targetFloor, { include_swipes: true })[0];
    if (!msg) {
      toastr.warning(toastText(`找不到第 ${targetFloor} 楼`), TAG);
      return;
    }
    const swipeId = msg.swipe_id ?? 0;
    const reviewLease = bindChatEpoch();
    const pendingKey = `${chatId}:${targetFloor}:${swipeId}:${reviewLease.epoch}`;
    // 连按合并: 同一个键 (同聊天同楼同 swipe 同 epoch) 已在队列里就只提示, 不再重复排队
    if (manualReviewPending.has(pendingKey)) {
      toastr.info(toastText(`第 ${targetFloor} 楼已在重审队列里…`), TAG);
      return;
    }
    manualReviewPending.add(pendingKey);
    toastr.info(toastText(`已请导演重新审阅第 ${targetFloor} 楼…`), TAG);
    queue = queue
      .then(async () => {
        try {
          // 出队时重新校验: 聊天已切、epoch 已变或该楼已不存在 (删楼) 就不再执行
          if (!chatEpochOk(reviewLease) || disposed || getCurrentChatIdSafe() !== chatId) return;
          // 排队期间用户切了 swipe: 入队时那句已不是当前展示的, 不得误审新正文
          const live = readFloorInput(targetFloor);
          if (!live || live.swipe !== swipeId) return;
          if (!getChatMessages(targetFloor, { include_swipes: true })[0]) return;
          // await 到底: 审阅真正结束后才释放 pendingKey, 执行期间再点同一楼仍会被合并
          await errorCatched(handleFloor)(targetFloor, chatId, {
            forceManual: true,
            epoch: reviewLease.epoch,
            expectedSwipe: swipeId,
            swipe: swipeId,
          });
        } finally {
          // 只删自己那个键: 别的楼层/别的 epoch 的排队不受影响
          manualReviewPending.delete(pendingKey);
        }
      })
      .catch(error => {
        console.error(`${TAG}重审队列异常:`, error);
        toastr.error(toastText(String(error), 200), `${TAG}出错`);
      });
  } catch (error) {
    console.warn(`${TAG}重审楼层失败:`, error);
    toastr.error(toastText(String((error as Error)?.message ?? error), 200), TAG);
  }
}

const directorWorkbenchBridge: DirectorWorkbenchBridge = {
  getChatId: () => getCurrentChatIdSafe(),
  getConfig: () => getDirectorConfig(),
  updateConfig: patch => updateConfig(patch),
  getEnvironmentInfo: () => {
    const sessionPrefix = getSessionPrefix();
    return { isDev: sessionPrefix === 'dyt-dev-', sessionPrefix, localSvcOrigin: LOCAL_SVC_ORIGIN };
  },
  getWorkbenchUiPrefs: () => getWorkbenchUiPrefs(),
  saveWorkbenchUiPrefs: prefs => saveWorkbenchUiPrefs(prefs),
  getPendingCount: () => activeShootingFloors.size,
  getCurrentBgm: () => getWorkbenchCurrentBgm(),
  stopBgm: () => stopWorkbenchBgm(),
  getCurrentPalette: () => getCurrentPaletteInfo(),
  clearCurrentPalette: () => clearCurrentPaletteInfo(),
  getChatTimeline: () => buildDirectorTimeline(),
  selectFloorShot: (floor, nextIdx) => selectFloorShotFromWorkbench(floor, nextIdx),
  removeFloorShot: floor => removeFloorShotFromWorkbench(floor),
  toggleVoicePlay: (playUrl, btnEl, playingClass) => toggleDirectorVoiceAudio(playUrl, btnEl, playingClass),
  isVoiceUrlPlaying: playUrl => isDirectorVoiceUrlPlaying(playUrl),  jumpToFloor: floor => jumpToDirectorFloor(floor),
  reviewFloor: floor => manualReviewFloor(floor),
  subscribe: listener => {
    workbenchListeners.add(listener);
    return () => {
      workbenchListeners.delete(listener);
    };
  },
  subscribeVoice: listener => {
    workbenchVoiceListeners.add(listener);
    return () => {
      workbenchVoiceListeners.delete(listener);
    };
  },
};

$(() => {
  beacon('loaded');
  loadActionLog();
  let directorUi: { destroy: () => void; openWorkbench: () => void } | null = null;
  try {
    directorUi = mountDirectorUi(directorWorkbenchBridge);
  } catch (error) {
    console.warn(`${TAG}工作台 UI 挂载失败:`, error);
  }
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
  /** 恢复计时器按生命周期清理: 切聊天/卸载时撤掉, 免得旧计时器在别的聊天里重建楼层 UI */
  const restoreTimers = new Set<number>();
  const clearRestoreTimers = () => {
    for (const timer of restoreTimers) window.clearTimeout(timer);
    restoreTimers.clear();
  };
  const scheduleRestoreForChat = () => {
    clearRestoreTimers();
    const forChat = getCurrentChatIdSafe();
    const lease = bindChatEpoch();
    for (const delay of [800, 2500, 5000]) {
      const timer = window.setTimeout(() => {
        restoreTimers.delete(timer);
        // 只给发起恢复时的聊天恢复: 期间切走/卸载就作废, 不碰别的聊天的楼层 UI
        if (disposed || !chatEpochOk(lease) || (forChat && getCurrentChatIdSafe() !== forChat)) return;
        restoreFloorShotsForCurrentChat();
      }, delay);
      restoreTimers.add(timer);
    }
  };
  eventOn(tavern_events.CHAT_CHANGED, () => {
    // 推进 epoch: 旧聊天的排队任务、在途出图/搜曲/合成、期间定时器全部作废 (回到原聊天也不复活)
    chatEpochState = { chatId: getCurrentChatIdSafe(), epoch: chatEpochState.epoch + 1 };
    pendingBgm = null;
    if (activeReview) activeReview.invalidated = true;
    // 切换聊天: 清空本聊天语音内存缓存并停掉在播语音, 防止串台; 音乐保持原样 (不切回时误触发 pauseAudio), 仅清掉当前聊天歌名状态
    floorVoiceMap.clear();
    stopActiveVoicePlayback();
    currentBgmState = null;
    notifyWorkbench();
    scheduleRestoreForChat();
  });
  scheduleRestoreForChat();
  console.info(`${TAG}已加载 (阶段 1+3+只读工具), 会话前缀=${getSessionPrefix()}, 监听新楼中 (桥: ${BRIDGE_URL})`);
  if (getDirectorConfig().debug_toast) {
    toastr.success(toastText(`导演出勤 (${getSessionPrefix() === 'dyt-dev-' ? '8000开发' : '正式'}), 剧情到了就叫!`), TAG);
  }
  $(window).on('pagehide', () => {
    // 本实例卸载: 先停导演自己的音乐 (dispose 会清空 currentBgmState, 必须排在它前面),
    // 再作废在途任务与定时器, 最后清掉自己挂的楼层 UI (不碰重挂实例的)
    try {
      if (currentBgmState) pauseAudio('bgm');
    } catch {
      /* ignore */
    }
    disposeDirectorInstance();
    clearRestoreTimers();
    pendingBgm = null;
    currentBgmState = null;
    stopActiveVoicePlayback();
    cleanupOwnFloorUi();
    try {
      directorUi?.destroy();
    } catch {
      /* ignore */
    }
    directorUi = null;
    console.info(`${TAG}脚本卸载`);
  });
});
