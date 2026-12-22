// 杠杠の导演台 · 导演台适配版前端 UI:
//   组件 A: 酒馆扩展菜单里的「杠杠の导演台」折叠设置抽屉 (原生 .inline-drawer)
//   组件 B: 可拖动悬浮场记板圆球 + 导演台工作台面板 (三主题 / 机位缩略图 / 大图舞台 / 语音试听 / Lightbox)
// 全部 DOM 与样式直接挂载到 window.parent.document (酒馆主页面), 卸载时干净销毁。

export interface DirectorTimelineItem {
  floor: number;
  swipe: number;
  subject: string;
  activeIdx: number;
  judgeReason?: string;
  shots: Array<{ camId: string; camName: string; displayUrl: string; sec?: string }>;
  voice: { character: string; line: string; playUrl: string } | null;
  updatedAt: number;
}

export type DirectorWorkbenchThemeMode = 'follow' | 'day' | 'night';

export interface DirectorWorkbenchUiPrefs {
  themeMode: DirectorWorkbenchThemeMode;
  compactThumbnails: boolean;
  orbPosition: { x: number; y: number } | null;
  panelPosition: { x: number; y: number } | null;
}

export interface DirectorConfigLike {
  image_enabled: boolean;
  bgm_enabled: boolean;
  tts_enabled: boolean;
  debug_toast: boolean;
  camera_count: number;
}

export interface DirectorWorkbenchBridge {
  /** 当前聊天 id; 聊天改变后工作台据此清空展开态/撤图确认/大图, 不显示上一个聊天的图 */
  getChatId(): string;
  getConfig(): DirectorConfigLike;
  updateConfig(patch: Partial<DirectorConfigLike>): DirectorConfigLike;
  getEnvironmentInfo(): { isDev: boolean; sessionPrefix: string; localSvcOrigin: string };
  getWorkbenchUiPrefs(): DirectorWorkbenchUiPrefs;
  saveWorkbenchUiPrefs(prefs: DirectorWorkbenchUiPrefs): void;
  getPendingCount(): number;
  getCurrentBgm(): { title: string; artist: string; pending?: boolean } | null;
  stopBgm(): void;
  getCurrentPalette(): { id: string; name: string; colors: string[] } | null;
  clearCurrentPalette(): void;
  getChatTimeline(): DirectorTimelineItem[];
  selectFloorShot(floor: number, nextIdx: number): void;
  removeFloorShot(floor: number): void;
  toggleVoicePlay(playUrl: string, btnEl: HTMLElement, playingClass: string): void;
  isVoiceUrlPlaying(playUrl: string): boolean;
  jumpToFloor(floor: number): void;
  reviewFloor(floor?: number): void;
  subscribe(listener: () => void): () => void;
  subscribeVoice(listener: () => void): () => void;
}

const TAG = '【导演台工作台】';
const STYLE_ID = 'dyt-workbench-style';
const SETTINGS_SELECTOR = '[data-dyt-settings-root]';
const WB_ROOT_SELECTOR = '[data-dyt-wb-root]';

const DEFAULT_PREFS: DirectorWorkbenchUiPrefs = {
  themeMode: 'follow',
  compactThumbnails: true,
  orbPosition: null,
  panelPosition: null,
};

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readPosition(value: unknown): { x: number; y: number } | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) return null;
  return { x, y };
}

function normalizePrefs(raw: DirectorWorkbenchUiPrefs | null | undefined): DirectorWorkbenchUiPrefs {
  return {
    themeMode: raw?.themeMode === 'day' || raw?.themeMode === 'night' ? raw.themeMode : 'follow',
    compactThumbnails: typeof raw?.compactThumbnails === 'boolean' ? raw.compactThumbnails : true,
    orbPosition: readPosition(raw?.orbPosition),
    panelPosition: readPosition(raw?.panelPosition),
  };
}

function themeLabel(mode: DirectorWorkbenchThemeMode): string {
  return mode === 'follow' ? '跟随酒馆' : mode === 'day' ? '日间' : '夜色';
}

function themeIcon(mode: DirectorWorkbenchThemeMode): string {
  return mode === 'follow' ? '◐' : mode === 'day' ? '☼' : '☾';
}

const WORKBENCH_CSS = `
.dyt-wb {
  --dyt-wb-bg: #faf6ef;
  --dyt-wb-panel: #fffdf8;
  --dyt-wb-text: #2a201b;
  --dyt-wb-muted: #6d5a50;
  --dyt-wb-border: #d9cec1;
  --dyt-wb-accent: #7f1d13;
  --dyt-wb-accent-soft: #f3e3d8;
  --dyt-wb-danger: #a3473e;
  --dyt-wb-bottom: 148px;
  color: var(--dyt-wb-text);
  font-family: 'Source Han Serif SC', 'Noto Serif SC', 'Songti SC', serif;
  font-size: 14px;
  line-height: 1.55;
}
.dyt-wb[data-theme="night"] {
  --dyt-wb-bg: #191411;
  --dyt-wb-panel: #221b17;
  --dyt-wb-text: #f1e3d6;
  --dyt-wb-muted: #bea28f;
  --dyt-wb-border: #4e3d32;
  --dyt-wb-accent: #d98a67;
  --dyt-wb-accent-soft: #3a2820;
  --dyt-wb-danger: #df8d83;
}
.dyt-wb[data-theme="follow"] {
  --dyt-wb-bg: var(--SmartThemeBlurTintColor, rgba(30, 30, 30, 1));
  --dyt-wb-panel: color-mix(in srgb, var(--SmartThemeBlurTintColor, rgba(30, 30, 30, 1)) 90%, var(--SmartThemeBodyColor, #eee));
  --dyt-wb-text: var(--SmartThemeBodyColor, #eee);
  --dyt-wb-muted: var(--SmartThemeEmColor, #aaa);
  --dyt-wb-border: var(--SmartThemeBorderColor, #555);
  --dyt-wb-accent: var(--SmartThemeQuoteColor, #8ab4f8);
  --dyt-wb-accent-soft: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 18%, transparent);
  --dyt-wb-danger: #d9705f;
}
.dyt-wb *,
.dyt-wb *::before,
.dyt-wb *::after { box-sizing: border-box; }
/* 彻底隔离酒馆全局 button CSS 穿透: 清除阴影/滤镜/原生外观 (组件自身规则在后覆盖) */
.dyt-wb :where(button) {
  font-family: inherit;
  cursor: pointer;
  box-shadow: none !important;
  text-shadow: none !important;
  filter: none !important;
  appearance: none;
  -webkit-appearance: none;
}
.dyt-wb button:focus-visible,
.dyt-wb summary:focus-visible {
  outline: 2px solid var(--dyt-wb-accent);
  outline-offset: 2px;
}

/* ---- 悬浮场记板圆球 ---- */
.dyt-wb__orb {
  position: fixed;
  right: 12px;
  top: calc(100dvh - var(--dyt-wb-bottom) - 56px);
  z-index: 9990;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  min-height: 48px;
  padding: 0;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 50%;
  background: var(--dyt-wb-panel);
  color: var(--dyt-wb-text);
  box-shadow: 0 4px 16px rgb(0 0 0 / 30%) !important;
  cursor: grab !important;
  touch-action: none;
  user-select: none;
  transition: border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease, opacity 0.16s ease;
}
.dyt-wb__orb:hover {
  border-color: var(--dyt-wb-accent);
  color: var(--dyt-wb-accent);
  box-shadow: 0 6px 20px rgb(0 0 0 / 36%) !important;
}
.dyt-wb__orb:active { cursor: grabbing !important; }
.dyt-wb__orb-icon {
  width: 22px;
  height: 22px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
  pointer-events: none;
}
.dyt-wb__badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--dyt-wb-accent);
  color: var(--dyt-wb-bg);
  text-align: center;
  font: 11px/18px sans-serif;
  box-shadow: 0 1px 4px rgb(0 0 0 / 35%);
  pointer-events: none;
}

/* ---- 工作台面板 ---- */
.dyt-wb__panel {
  position: fixed;
  z-index: 9991;
  top: max(48px, env(safe-area-inset-top));
  right: 12px;
  height: max(0px, calc(100dvh - max(48px, env(safe-area-inset-top)) - var(--dyt-wb-bottom) - 58px));
  display: flex;
  flex-direction: column;
  width: min(430px, calc(100vw - 24px));
  min-width: 260px;
  min-height: 220px;
  max-width: calc(100vw - 24px);
  max-height: calc(100dvh - 96px);
  overflow: hidden;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 9px;
  background: var(--dyt-wb-bg);
  color: var(--dyt-wb-text);
  box-shadow: 0 10px 34px rgb(0 0 0 / 28%);
}
.dyt-wb__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex: 0 0 auto;
  padding: 9px 16px;
  cursor: move;
  touch-action: none;
  user-select: none;
  border-bottom: 1px solid var(--dyt-wb-border);
  background: var(--dyt-wb-panel);
}
.dyt-wb__header h2 {
  margin: 0;
  color: var(--dyt-wb-accent);
  font-size: 17px;
  line-height: 1.2;
  letter-spacing: 0.02em;
}
.dyt-wb__header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.dyt-wb__header-actions button {
  width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent !important;
  border-color: transparent !important;
  border-radius: 6px;
  background: transparent !important;
  color: var(--dyt-wb-muted) !important;
  font-size: 12px;
  line-height: 1;
  outline: none;
  box-shadow: none !important;
  text-shadow: none !important;
  filter: none !important;
  appearance: none;
  -webkit-appearance: none;
  transition: border-color 0.16s ease, color 0.16s ease, background 0.16s ease;
}
.dyt-wb__header-actions button:hover,
.dyt-wb__header-actions button:focus,
.dyt-wb__header-actions button:active,
.dyt-wb__header-actions button:focus-visible {
  border-color: var(--dyt-wb-accent) !important;
  background: var(--dyt-wb-accent-soft) !important;
  color: var(--dyt-wb-accent) !important;
  outline: none;
  box-shadow: none !important;
  text-shadow: none !important;
  filter: none !important;
}
.dyt-wb__header-actions button:focus-visible {
  outline: 2px solid var(--dyt-wb-accent);
  outline-offset: 2px;
}

/* ---- 导演快捷控制台 (固定不随列表滚动) ---- */
.dyt-wb__console {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--dyt-wb-border);
  background: var(--dyt-wb-panel);
}
.dyt-wb__toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dyt-wb__toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 3px 10px;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 999px;
  background: transparent;
  color: var(--dyt-wb-muted);
  font-size: 12px;
  line-height: 1.2;
  opacity: 0.82;
  transition: border-color 0.16s ease, color 0.16s ease, background 0.16s ease, opacity 0.16s ease;
}
.dyt-wb__toggle:hover,
.dyt-wb__toggle:focus-visible {
  border-color: var(--dyt-wb-accent);
  color: var(--dyt-wb-accent);
  opacity: 1;
}
.dyt-wb__toggle--on {
  border-color: var(--dyt-wb-accent);
  background: var(--dyt-wb-accent-soft);
  color: var(--dyt-wb-accent);
  opacity: 1;
}
.dyt-wb__toggle--action {
  margin-left: auto;
  border-color: color-mix(in srgb, var(--dyt-wb-accent) 42%, var(--dyt-wb-border));
  color: var(--dyt-wb-accent);
  opacity: 0.92;
}
.dyt-wb__livebar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 10px;
  min-width: 0;
  font-size: 12px;
  color: var(--dyt-wb-muted);
}
.dyt-wb__live-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dyt-wb__swatches {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: 0 0 auto;
}
.dyt-wb__swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 1px solid rgb(0 0 0 / 20%);
  flex: 0 0 auto;
}
.dyt-wb__live-name {
  max-width: 9rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dyt-wb__mini-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  min-height: 0;
  padding: 0;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 50%;
  background: transparent;
  color: var(--dyt-wb-muted);
  font-size: 11px;
  line-height: 1;
  transition: border-color 0.16s ease, color 0.16s ease, background 0.16s ease;
}
.dyt-wb__mini-icon:hover,
.dyt-wb__mini-icon:focus-visible {
  border-color: var(--dyt-wb-accent);
  background: var(--dyt-wb-accent-soft);
  color: var(--dyt-wb-accent);
}

/* ---- 时间轴滚动区 ---- */
.dyt-wb__body {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 0 16px 16px;
}
.dyt-wb__empty {
  margin: 0;
  padding: 28px 2px;
  color: var(--dyt-wb-muted);
  text-align: center;
}
.dyt-wb__shot {
  border-top: 1px solid var(--dyt-wb-border);
}
.dyt-wb__shot:first-child { border-top: 0; }
.dyt-wb__shot-summary {
  display: block;
  padding: 14px 2px 13px;
  cursor: pointer;
  list-style: none;
}
.dyt-wb__shot-summary::-webkit-details-marker { display: none; }
.dyt-wb__shot-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}
.dyt-wb__shot-heading h3 {
  margin: 0;
  font-size: 18px;
  line-height: 1.35;
}
.dyt-wb__floor-link {
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--dyt-wb-accent);
  font: inherit;
  font-weight: 700;
  text-align: left;
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
}
.dyt-wb__floor-link:hover { color: color-mix(in srgb, var(--dyt-wb-accent) 76%, #000); }
.dyt-wb__state {
  display: inline-flex;
  align-items: center;
  min-height: 22px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--dyt-wb-accent) 32%, var(--dyt-wb-border));
  border-radius: 4px;
  background: var(--dyt-wb-accent-soft);
  color: var(--dyt-wb-accent);
  font-size: 11px;
  line-height: 1.2;
  white-space: nowrap;
}
.dyt-wb__summary-meta {
  display: flex;
  gap: 8px;
  min-width: 0;
  margin-top: 5px;
  color: var(--dyt-wb-muted);
  font-size: 12px;
}
.dyt-wb__summary-meta span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---- 楼层卡: 机位缩略图 / 大图舞台 / 工具栏 / 语音试听 ---- */
.dyt-wb__card {
  max-width: 100%;
  margin-top: 10px;
  cursor: default;
}
.dyt-wb__thumbs {
  display: flex;
  align-items: flex-start;
  justify-content: flex-start;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.dyt-wb__shot[open] .dyt-wb__thumbs { display: none; }
.dyt-wb__thumb {
  width: auto;
  height: 74px;
  min-height: 0;
  padding: 0;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 4px;
  overflow: hidden;
  background: transparent;
  line-height: 0;
  transition: border-color 0.16s ease, box-shadow 0.16s ease;
}
.dyt-wb__thumb img {
  display: block;
  width: auto;
  height: 100%;
  object-fit: cover;
}
.dyt-wb__thumb:hover,
.dyt-wb__thumb:focus-visible { border-color: var(--dyt-wb-accent); }
.dyt-wb__thumb--selected {
  border-color: var(--dyt-wb-accent);
  box-shadow: 0 0 0 1px var(--dyt-wb-accent);
}
.dyt-wb__stage {
  position: relative;
  margin-top: 8px;
}
.dyt-wb__shot:not([open]) .dyt-wb__card--compact .dyt-wb__stage,
.dyt-wb__shot:not([open]) .dyt-wb__card--compact .dyt-wb__toolbar { display: none; }
.dyt-wb__image {
  display: block;
  width: 100%;
  max-height: 340px;
  border-radius: 0.35em;
  background: color-mix(in srgb, var(--dyt-wb-text) 7%, transparent);
  object-fit: contain;
  cursor: zoom-in;
}
.dyt-wb__pager {
  position: absolute;
  top: 50%;
  width: 26px;
  height: 26px;
  min-height: 0;
  padding: 0;
  border: 1px solid rgb(255 255 255 / 30%);
  border-radius: 50%;
  background: rgb(0 0 0 / 45%);
  color: #fff;
  font-size: 13px;
  line-height: 1;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.dyt-wb__pager--prev { left: 6px; }
.dyt-wb__pager--next { right: 6px; }
.dyt-wb__pager:hover,
.dyt-wb__pager:focus-visible {
  border-color: rgb(255 255 255 / 50%);
  background: rgb(0 0 0 / 68%);
  color: #fff;
}
.dyt-wb__toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}
.dyt-wb__cam-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dyt-wb-muted);
  font-size: 12px;
}
.dyt-wb__toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.dyt-wb__tool {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 3px 10px;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 999px;
  background: transparent;
  color: var(--dyt-wb-text);
  font-size: 12px;
  line-height: 1.2;
  transition: border-color 0.16s ease, background 0.16s ease, color 0.16s ease;
}
.dyt-wb__tool:hover,
.dyt-wb__tool:focus-visible {
  border-color: var(--dyt-wb-accent);
  background: var(--dyt-wb-accent-soft);
  color: var(--dyt-wb-accent);
}
.dyt-wb__tool--danger:hover,
.dyt-wb__tool--danger:focus-visible {
  border-color: var(--dyt-wb-danger);
  color: var(--dyt-wb-danger);
}
.dyt-wb__tool--confirm,
.dyt-wb__tool--confirm:hover,
.dyt-wb__tool--confirm:focus-visible {
  border-color: var(--dyt-wb-danger) !important;
  background: color-mix(in srgb, var(--dyt-wb-danger) 16%, transparent) !important;
  color: var(--dyt-wb-danger) !important;
}
.dyt-wb__toggle,
.dyt-wb__tool,
.dyt-wb__mini-icon,
.dyt-wb__voice-btn {
  box-shadow: none;
  text-shadow: none;
  filter: none;
  appearance: none;
  -webkit-appearance: none;
}
.dyt-wb__voice-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  max-width: 100%;
  min-height: 34px;
  margin-top: 8px;
  padding: 4px 12px 4px 6px;
  border: 1px solid var(--dyt-wb-border);
  border-radius: 999px;
  background: color-mix(in srgb, var(--dyt-wb-panel) 72%, transparent);
  color: var(--dyt-wb-text);
  font-size: 13px;
  line-height: 1.3;
  text-align: left;
  transition: border-color 0.16s ease, background 0.16s ease, color 0.16s ease;
}
.dyt-wb__voice-btn:hover,
.dyt-wb__voice-btn:focus-visible { border-color: var(--dyt-wb-accent); }
.dyt-wb__voice-btn--playing {
  border-color: var(--dyt-wb-accent);
  background: var(--dyt-wb-accent-soft);
  color: var(--dyt-wb-accent);
}
.dyt-wb__voice-icon {
  width: 24px;
  height: 24px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: color-mix(in srgb, var(--dyt-wb-text) 12%, transparent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 10px;
  line-height: 1;
}
.dyt-wb__voice-btn--playing .dyt-wb__voice-icon {
  background: color-mix(in srgb, var(--dyt-wb-accent) 30%, transparent);
}
.dyt-wb__voice-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dyt-wb__voice-text b { font-weight: 700; }
.dyt-wb__shot-content { padding: 0 2px 17px; }
.dyt-wb__judge {
  margin: 0;
  color: var(--dyt-wb-muted);
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ---- 全屏大图预览 ---- */
.dyt-wb__lightbox {
  position: fixed;
  inset: 0;
  z-index: 99999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 64px 12px 16px;
  background: rgb(20 12 8 / 86%);
}
.dyt-wb__lightbox img {
  max-width: 100%;
  max-height: 100%;
  border-radius: 4px;
  object-fit: contain;
}
.dyt-wb__lightbox-close {
  position: absolute;
  top: max(12px, env(safe-area-inset-top));
  right: 12px;
  min-height: 34px;
  padding: 5px 12px;
  border: 1px solid rgb(255 244 232 / 40%);
  border-radius: 5px;
  background: rgb(0 0 0 / 35%);
  color: #fff4e8;
  font-size: 12px;
  cursor: pointer;
}
.dyt-wb__lightbox-close:hover,
.dyt-wb__lightbox-close:focus-visible {
  border-color: #fff4e8;
  color: #fff4e8;
}

/* ---- 跳楼高亮 ---- */
@keyframes dyt-mes-flash {
  0% { box-shadow: 0 0 0 0 rgba(217, 138, 103, 0.75); }
  35% { box-shadow: 0 0 0 3px rgba(217, 138, 103, 0.45); }
  100% { box-shadow: 0 0 0 0 rgba(217, 138, 103, 0); }
}
.dyt-mes-flash {
  animation: dyt-mes-flash 1.2s ease;
  border-radius: 6px;
}

/* ---- 酒馆扩展设置抽屉 ---- */
.dyt-settings { color: var(--SmartThemeBodyColor, inherit); }
.dyt-settings .inline-drawer-header > b {
  color: var(--SmartThemeBodyColor, inherit);
  font-weight: 700;
}
.dyt-settings__env-badge {
  margin-left: auto;
  margin-right: 0.45em;
  padding: 0.05em 0.55em;
  border: 1px solid var(--SmartThemeBorderColor, #555);
  border-radius: 999px;
  color: var(--SmartThemeEmColor, #aaa);
  font-size: 0.72em;
  line-height: 1.5;
  white-space: nowrap;
  opacity: 0.85;
}
.dyt-settings__body {
  display: flex;
  flex-direction: column;
  gap: 0.7em;
  padding-top: 0.35em;
  color: var(--SmartThemeBodyColor, inherit);
  font-size: 0.92em;
}
.dyt-settings__section {
  display: flex;
  flex-direction: column;
  gap: 0.35em;
}
.dyt-settings__section-title {
  font-size: 0.86em;
  font-weight: 600;
  opacity: 0.78;
  letter-spacing: 0.02em;
}
.dyt-settings__capabilities {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.35em;
}
.dyt-settings__toggle-row {
  display: flex;
  align-items: center;
  gap: 0.4em;
  min-width: 0;
  padding: 0.3em 0.45em;
  border: 1px solid transparent;
  border-radius: 0.35em;
  cursor: pointer;
  font-size: 0.9em;
  font-weight: 500;
  line-height: 1.3;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.dyt-settings__toggle-row:hover {
  border-color: color-mix(in srgb, var(--SmartThemeBorderColor, #555) 70%, transparent);
  background: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 8%, transparent);
}
.dyt-settings__toggle-row input[type="checkbox"] {
  flex: 0 0 auto;
  width: 1em;
  height: 1em;
  margin: 0;
  vertical-align: middle;
  accent-color: var(--SmartThemeQuoteColor, #8ab4f8);
}
.dyt-settings__toggle-text {
  min-width: 0;
  user-select: none;
  overflow-wrap: anywhere;
}
.dyt-settings__segmented {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.35em;
}
.dyt-settings__seg {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0.4em 0.15em;
  border: 1px solid var(--SmartThemeBorderColor, #555);
  border-radius: 0.35em;
  background: transparent;
  color: var(--SmartThemeBodyColor, #e6e6e6);
  font-size: 0.82em;
  line-height: 1.3;
  text-align: center;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
}
.dyt-settings__seg:hover,
.dyt-settings__seg:focus-visible {
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
}
.dyt-settings__seg.is-active {
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
  background: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 18%, transparent);
  color: var(--SmartThemeQuoteColor, #8ab4f8);
  font-weight: 600;
}
.dyt-settings__status-card {
  display: flex;
  flex-direction: column;
  gap: 0.5em;
  padding: 0.6em 0.7em;
  border: 1px solid var(--SmartThemeBorderColor, #555);
  border-radius: 0.45em;
  background: color-mix(in srgb, var(--SmartThemeBlurTintColor, #171717) 70%, transparent);
  font-size: 0.84em;
}
.dyt-settings__status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.45em;
  min-height: 1.7em;
}
.dyt-settings__status-row + .dyt-settings__status-row {
  padding-top: 0.45em;
  border-top: 1px dashed color-mix(in srgb, var(--SmartThemeBorderColor, #555) 70%, transparent);
}
.dyt-settings__palette-info {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4em;
  min-width: 0;
}
.dyt-settings__label { color: var(--SmartThemeEmColor, #aaa); }
.dyt-settings__palette-name {
  max-width: 11em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.dyt-settings__muted {
  color: var(--SmartThemeEmColor, #999);
  opacity: 0.85;
}
.dyt-settings__swatches {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.dyt-settings__swatch {
  display: inline-block;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 1px solid rgb(0 0 0 / 25%);
  flex: 0 0 auto;
}
.dyt-settings__mini-btn {
  padding: 0.28em 0.6em;
  border: 1px solid var(--SmartThemeBorderColor, #666);
  border-radius: 0.35em;
  background: transparent;
  color: var(--SmartThemeBodyColor, #e6e6e6);
  font-size: 0.92em;
  white-space: nowrap;
  cursor: pointer;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.dyt-settings__mini-btn:hover:not(:disabled),
.dyt-settings__mini-btn:focus-visible:not(:disabled) {
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
  background: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 14%, transparent);
}
.dyt-settings__mini-btn:disabled { opacity: 0.42; cursor: default; }
.dyt-settings__token-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4em;
  min-width: 0;
}
.dyt-settings__token-input {
  flex: 1 1 8em;
  min-width: 0;
  padding: 0.32em 0.5em;
  border: 1px solid var(--SmartThemeBorderColor, #666);
  border-radius: 0.35em;
  background: transparent;
  color: var(--SmartThemeBodyColor, #e6e6e6);
  font-size: 0.92em;
  line-height: 1.3;
}
.dyt-settings__token-input:focus-visible {
  outline: none;
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
}
.dyt-settings__token-status {
  color: var(--SmartThemeEmColor, #999);
  font-size: 0.82em;
  line-height: 1.3;
}
.dyt-settings__footer { display: flex; }
.dyt-settings__primary-btn {
  flex: 1 1 auto;
  padding: 0.48em 0.8em;
  border: 1px solid color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 42%, var(--SmartThemeBorderColor, #555));
  border-radius: 0.42em;
  background: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 10%, transparent);
  color: var(--SmartThemeQuoteColor, #8ab4f8);
  font-size: 0.92em;
  font-weight: 600;
  line-height: 1.3;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}
.dyt-settings__primary-btn:hover,
.dyt-settings__primary-btn:focus-visible {
  border-color: var(--SmartThemeQuoteColor, #8ab4f8);
  background: color-mix(in srgb, var(--SmartThemeQuoteColor, #8ab4f8) 20%, transparent);
}
.dyt-settings__env-line {
  padding-top: 0.1em;
  color: var(--SmartThemeEmColor, #999);
  font-size: 0.76em;
  line-height: 1.4;
  opacity: 0.55;
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
@media (max-width: 520px) {
  .dyt-settings__capabilities { grid-template-columns: 1fr; }
}

@media (max-width: 600px) {
  .dyt-wb__panel {
    left: 8px !important;
    right: 8px !important;
    width: auto !important;
    max-width: none !important;
  }
  .dyt-wb[data-panel-open="true"] .dyt-wb__orb {
    opacity: 0;
    pointer-events: none;
  }
  .dyt-wb__body { padding-inline: 12px; }
  .dyt-wb__console { padding-inline: 12px; }
  .dyt-wb__header { padding-inline: 12px; }
  .dyt-wb__shot-heading h3 { font-size: 17px; }
}
@media (max-height: 550px) {
  .dyt-wb__panel {
    top: 8px;
    height: max(0px, calc(100dvh - 8px - var(--dyt-wb-bottom) - 58px));
  }
}
`;

/** 已挂载实例登记: 新实例挂载时主动释放旧实例, 热重载重叠时旧实例的 delete 不会抹掉新实例 */
interface MountedDirectorUi {
  destroy: () => void;
  node?: HTMLElement | null;
  style?: HTMLStyleElement | null;
  settingsRoot?: HTMLElement | null;
  released?: boolean;
}

type DirectorUiHost = Window & typeof globalThis & { __dytWorkbenchMounted?: MountedDirectorUi | null };

const HOST_KEY = '__dytWorkbenchMounted';

export function mountDirectorUi(bridge: DirectorWorkbenchBridge): { destroy: () => void; openWorkbench: () => void } {
  const hostWin = window.parent ?? window;
  const doc = hostWin?.document ?? document;
  const win = hostWin as DirectorUiHost;

  // 先释放上一个还活着的实例 (释放后它的 destroy 只会移除自己, 不会顺带删掉本实例的节点/样式)
  try {
    win[HOST_KEY]?.destroy?.();
  } catch (error) {
    console.warn(`${TAG}释放旧工作台实例失败:`, error);
  }

  let destroyed = false;
  let prefs: DirectorWorkbenchUiPrefs = { ...DEFAULT_PREFS };
  try {
    prefs = normalizePrefs(bridge.getWorkbenchUiPrefs());
  } catch {
    prefs = { ...DEFAULT_PREFS };
  }

  let settingsRoot: HTMLElement | null = null;
  let settingsContent: HTMLElement | null = null;
  let settingsRetryTimer: number | null = null;
  let settingsRetries = 0;
  let wbRoot: HTMLElement | null = null;
  let styleEl: HTMLStyleElement | null = null;
  let orbEl: HTMLButtonElement | null = null;
  let panelEl: HTMLElement | null = null;
  let lightboxEl: HTMLElement | null = null;
  let panelOpen = false;
  let lightboxUrl = '';
  let lightboxAlt = '';
  let lastFocused: HTMLElement | null = null;
  const expandedFloors = new Set<number>();
  let orbDrag: { pointerId: number; offsetX: number; offsetY: number; startX: number; startY: number } | null = null;
  let orbDragged = false;
  let panelDrag: { pointerId: number; offsetX: number; offsetY: number; moved: boolean } | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let unsubscribe: (() => void) | null = null;
  let unsubscribeVoice: (() => void) | null = null;
  let removeArmedFloor: number | null = null;
  let removeArmTimer: number | null = null;
  let currentChatId = '';
  let chatIdKnown = false;
  let lightboxFocusIndex = -1;
  let lastFocusedBeforeLightbox: HTMLElement | null = null;
  let tokenDraft = '';
  let tokenEditing = false;

  function clampNumber(value: number, max: number): number {
    return Math.min(Math.max(0, value), Math.max(0, max));
  }

  function persistPrefs() {
    try {
      bridge.saveWorkbenchUiPrefs({
        themeMode: prefs.themeMode,
        compactThumbnails: prefs.compactThumbnails,
        orbPosition: prefs.orbPosition ? { ...prefs.orbPosition } : null,
        panelPosition: prefs.panelPosition ? { ...prefs.panelPosition } : null,
      });
    } catch (error) {
      console.warn(`${TAG}保存界面偏好失败:`, error);
    }
  }

  /** 释放时才删掉本实例自己创建的节点/样式, 不按选择器批量删除 (否则热重载重叠会误删新实例的界面) */
  function destroyOwnDom() {
    const nodes = [settingsRoot, wbRoot, styleEl];
    settingsRoot = null;
    wbRoot = null;
    styleEl = null;
    nodes.forEach(node => {
      try {
        node?.remove();
      } catch {
        /* ignore */
      }
    });
  }

  function ensureStyle() {
    styleEl?.remove();
    styleEl = doc.createElement('style');
    styleEl.id = STYLE_ID;
    styleEl.textContent = WORKBENCH_CSS;
    (doc.head ?? doc.documentElement).appendChild(styleEl);
  }

  /** 语音播放态就地更新: 只切换当前已挂载语音按钮的类名与图标, 不重建面板, 图片舞台 0 闪烁 */
  function syncVoiceButtonsInPlace() {
    if (!wbRoot) return;
    wbRoot.querySelectorAll('.dyt-wb__voice-btn').forEach(node => {
      const btn = node as HTMLElement;
      const url = btn.dataset.url || '';
      let playing = false;
      try {
        playing = !!url && bridge.isVoiceUrlPlaying(url);
      } catch {
        playing = false;
      }
      btn.classList.toggle('dyt-wb__voice-btn--playing', playing);
      const icon = btn.querySelector('.dyt-wb__voice-icon');
      if (icon) icon.textContent = playing ? '❚❚' : '▶';
    });
  }

  /** 静默清除撤图确认态 (面板重建/销毁前调用, 不碰 DOM) */
  function resetRemoveArmState() {
    if (removeArmTimer !== null) {
      try {
        win.clearTimeout(removeArmTimer);
      } catch {
        /* ignore */
      }
      removeArmTimer = null;
    }
    removeArmedFloor = null;
  }

  /** 清除撤图确认态并恢复当前已挂载按钮文案 (3 秒超时或改点别的楼层时) */
  function disarmRemoveButton() {
    if (removeArmTimer !== null) {
      try {
        win.clearTimeout(removeArmTimer);
      } catch {
        /* ignore */
      }
      removeArmTimer = null;
    }
    if (removeArmedFloor === null) return;
    const floor = removeArmedFloor;
    removeArmedFloor = null;
    const btn = wbRoot?.querySelector(`[data-dyt-wb="remove-shot"][data-floor="${floor}"]`) as HTMLElement | null;
    if (btn) {
      btn.classList.remove('dyt-wb__tool--confirm');
      btn.textContent = '× 撤图';
      btn.title = '撤掉此楼剧照';
    }
  }

  // ---- 本地服务令牌: 只放酒馆父页面 sessionStorage (仅当前标签页), 不回显/不写日志/不进聊天变量 ----
  const TOKEN_KEY_PREFIX = 'dyt:token:';
  const TOKEN_INPUT_ATTR = 'data-dyt-token-input';

  function tokenStorage(): Storage | null {
    try {
      return win.sessionStorage ?? null;
    } catch {
      return null;
    }
  }

  function localSvcOrigin(): string {
    try {
      return bridge.getEnvironmentInfo().localSvcOrigin || '';
    } catch {
      return '';
    }
  }

  function readStoredToken(): string {
    const origin = localSvcOrigin();
    const storage = tokenStorage();
    if (!origin || !storage) return '';
    try {
      return storage.getItem(TOKEN_KEY_PREFIX + origin) ?? '';
    } catch {
      return '';
    }
  }

  function onTokenInput(event: Event) {
    const input = event.target as HTMLInputElement | null;
    if (!input || input.tagName !== 'INPUT' || input.getAttribute(TOKEN_INPUT_ATTR) !== '1') return;
    tokenDraft = input.value;
  }

  function saveTokenFromDraft(statusEl: HTMLElement | null) {
    const origin = localSvcOrigin();
    const storage = tokenStorage();
    const status = statusEl ?? (settingsRoot?.querySelector('.dyt-settings__token-status') as HTMLElement | null);
    const token = tokenDraft.trim();
    if (!origin || !storage) {
      if (status) status.textContent = '当前环境不支持本地保存';
      return;
    }
    try {
      if (token) storage.setItem(TOKEN_KEY_PREFIX + origin, token);
      else storage.removeItem(TOKEN_KEY_PREFIX + origin);
    } catch {
      if (status) status.textContent = '保存失败，请检查浏览器存储权限';
      return;
    }
    tokenDraft = '';
    tokenEditing = false;
    // 清空输入框但不写回任何令牌内容
    const input = settingsRoot?.querySelector(`[${TOKEN_INPUT_ATTR}="1"]`) as HTMLInputElement | null;
    if (input) {
      input.value = '';
      try {
        input.blur();
      } catch {
        /* ignore */
      }
    }
    if (status) status.textContent = token ? '已保存到当前标签页' : '已清除';
  }

  function clearStoredToken(statusEl: HTMLElement | null) {
    tokenDraft = '';
    tokenEditing = false;
    saveTokenFromDraft(statusEl);
  }

  // -------------------------------------------------------------------------
  // 组件 A: 扩展设置抽屉
  // -------------------------------------------------------------------------

  function findSettingsTarget(): HTMLElement | null {
    return (
      (doc.getElementById('extensions_settings2') as HTMLElement | null) ??
      (doc.getElementById('extensions_settings') as HTMLElement | null)
    );
  }

  function updateConfigPatch(patch: Partial<DirectorConfigLike>) {
    try {
      bridge.updateConfig(patch);
    } catch (error) {
      console.warn(`${TAG}更新导演台设置失败:`, error);
    }
  }

  function onSettingsChange(event: Event) {
    const input = event.target as HTMLInputElement | null;
    if (!input || input.tagName !== 'INPUT' || input.type !== 'checkbox') return;
    const key = input.dataset.dytSetting as keyof DirectorConfigLike | undefined;
    if (!key) return;
    const patch: Partial<DirectorConfigLike> = {};
    if (key === 'image_enabled' || key === 'bgm_enabled' || key === 'tts_enabled' || key === 'debug_toast') {
      patch[key] = input.checked;
    }
    if (Object.keys(patch).length) updateConfigPatch(patch);
  }

  function onSettingsClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    const seg = target.closest('[data-dyt-camera]') as HTMLElement | null;
    if (seg) {
      event.preventDefault();
      const n = Number(seg.dataset.dytCamera);
      if (Number.isInteger(n) && n >= 1 && n <= 3) updateConfigPatch({ camera_count: n });
      return;
    }
    const actionEl = target.closest('[data-dyt-action]') as HTMLElement | null;
    if (!actionEl) return;
    const action = actionEl.dataset.dytAction;
    if (action === 'save-token' || action === 'clear-token') {
      event.preventDefault();
      const statusEl = actionEl.closest('.dyt-settings__token-row')?.querySelector('.dyt-settings__token-status') as
        | HTMLElement
        | null;
      if (action === 'save-token') saveTokenFromDraft(statusEl);
      else clearStoredToken(statusEl);
      return;
    }
    if (action === 'repick-palette') {
      event.preventDefault();
      if (!(actionEl as HTMLButtonElement).disabled) bridge.clearCurrentPalette();
    } else if (action === 'stop-bgm') {
      event.preventDefault();
      bridge.stopBgm();
    } else if (action === 'open-workbench') {
      event.preventDefault();
      openPanel();
    }
  }

  function buildSettingsShell(target: HTMLElement) {
    settingsRoot?.remove();
    doc
      .querySelectorAll(`${SETTINGS_SELECTOR}:not([data-dyt-owner="current"])`)
      .forEach(node => node.remove());
    const root = doc.createElement('div');
    root.className = 'dyt-settings';
    root.setAttribute('data-dyt-settings-root', '1');
    root.innerHTML =
      `<div class="inline-drawer">` +
      `<div class="inline-drawer-toggle inline-drawer-header">` +
      `<b>杠杠の导演台 v1.0</b>` +
      `<span class="dyt-settings__env-badge">8000 开发 / 纯玩静默</span>` +
      `<div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>` +
      `</div>` +
      `<div class="inline-drawer-content"><div class="dyt-settings__body"></div></div>` +
      `</div>`;
    root.addEventListener('change', onSettingsChange);
    root.addEventListener('click', onSettingsClick);
    root.addEventListener('input', onTokenInput);
    target.appendChild(root);
    settingsRoot = root;
    settingsContent = root.querySelector('.dyt-settings__body') as HTMLElement | null;
    renderSettings();
  }

  function scheduleSettingsMount() {
    if (destroyed) return;
    if (settingsRoot?.isConnected) return;
    const target = findSettingsTarget();
    if (target) {
      buildSettingsShell(target);
      return;
    }
    if (settingsRetries >= 5) return;
    settingsRetries += 1;
    settingsRetryTimer = win.setTimeout(() => {
      settingsRetryTimer = null;
      scheduleSettingsMount();
    }, 600);
  }

  function renderSettings() {
    if (!settingsRoot || !settingsRoot.isConnected) return;
    let cfg: DirectorConfigLike;
    let env: { isDev: boolean; sessionPrefix: string; localSvcOrigin: string };
    try {
      cfg = bridge.getConfig();
      env = bridge.getEnvironmentInfo();
    } catch {
      return;
    }
    const badge = settingsRoot.querySelector('.dyt-settings__env-badge');
    if (badge) {
      badge.textContent = env.isDev ? '8000 开发' : '纯玩静默';
      badge.setAttribute('title', `会话前缀 ${env.sessionPrefix} · 本地代理 ${env.localSvcOrigin}`);
    }
    if (!settingsContent) return;
    // 正在输入令牌时重建会丢内容: 只要焦点还在令牌输入框就整体跳过重建 (其余子区域很少变化)
    const activeEl = doc.activeElement as HTMLElement | null;
    const tokenInputFocused =
      !!activeEl && activeEl.getAttribute?.(TOKEN_INPUT_ATTR) === '1' && !!settingsRoot.contains(activeEl);
    if (tokenInputFocused) {
      tokenEditing = true;
      tokenDraft = (activeEl as HTMLInputElement).value;
      return;
    }
    if (tokenEditing) {
      tokenEditing = false;
      tokenDraft = '';
    }
    let palette: { id: string; name: string; colors: string[] } | null = null;
    let bgm: { title: string; artist: string; pending?: boolean } | null = null;
    try {
      palette = bridge.getCurrentPalette();
      bgm = bridge.getCurrentBgm();
    } catch {
      palette = null;
      bgm = null;
    }
    const toggleRow = (key: keyof DirectorConfigLike, checked: boolean, label: string) =>
      `<label class="dyt-settings__toggle-row">` +
      `<input type="checkbox" data-dyt-setting="${key}"${checked ? ' checked' : ''} />` +
      `<span class="dyt-settings__toggle-text">${label}</span>` +
      `</label>`;
    const swatches = palette
      ? palette.colors
          .map(c => `<span class="dyt-settings__swatch" style="background:${escapeHtml(c)}" title="${escapeHtml(c)}"></span>`)
          .join('')
      : '';
    const paletteHtml = palette
      ? `<span class="dyt-settings__palette-name" title="${escapeHtml(palette.name)}">${escapeHtml(palette.name)}</span>` +
        (swatches ? `<span class="dyt-settings__swatches">${swatches}</span>` : '')
      : `<span class="dyt-settings__muted">尚未定色，首幕自动匹配</span>`;
    const bgmTitle = bgm ? [bgm.title, bgm.artist].filter(Boolean).join(' · ') : '';
    const bgmHtml = bgm
      ? `<span class="dyt-settings__palette-name" title="${escapeHtml(bgmTitle)}">${escapeHtml(bgmTitle)}</span>`
      : `<span class="dyt-settings__muted">未在播</span>`;
    const camButtons = [1, 2, 3]
      .map(
        n =>
          `<button type="button" class="dyt-settings__seg${cfg.camera_count === n ? ' is-active' : ''}" data-dyt-camera="${n}" aria-pressed="${cfg.camera_count === n ? 'true' : 'false'}">${n} 机位${n === 3 ? ' ★' : ''}</button>`,
      )
      .join('');
    const envLineText = `${env.isDev ? '开发模式' : '纯玩模式'} (${env.sessionPrefix}) · ${env.localSvcOrigin}`;
    // 令牌只判断"是否已存", 绝不把内容塞进 HTML / 日志 / 聊天变量
    const tokenRow =
      `<div class="dyt-settings__token-row">` +
      `<input type="password" class="dyt-settings__token-input" ${TOKEN_INPUT_ATTR}="1" value="" ` +
      `autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" ` +
      `aria-label="本地服务令牌" placeholder="${readStoredToken() ? '已保存，输入新令牌可覆盖' : '可选：本地服务令牌'}" />` +
      `<button type="button" class="dyt-settings__mini-btn" data-dyt-action="save-token" title="保存到当前标签页">保存</button>` +
      `<button type="button" class="dyt-settings__mini-btn" data-dyt-action="clear-token" title="清除已保存的令牌">清除</button>` +
      `<span class="dyt-settings__token-status" role="status" aria-live="polite"></span>` +
      `</div>`;
    settingsContent.innerHTML =
      `<div class="dyt-settings__section">` +
      `<div class="dyt-settings__section-title">感官能力总开关</div>` +
      `<div class="dyt-settings__capabilities">` +
      toggleRow('image_enabled', cfg.image_enabled, '🎬 自动配图') +
      toggleRow('bgm_enabled', cfg.bgm_enabled, '🎵 场景配乐') +
      toggleRow('tts_enabled', cfg.tts_enabled, '🔊 角色语音提示音') +
      toggleRow('debug_toast', cfg.debug_toast, '🔔 调试提示弹窗') +
      `</div></div>` +
      `<div class="dyt-settings__section">` +
      `<div class="dyt-settings__section-title">并发机位数量</div>` +
      `<div class="dyt-settings__segmented" role="group" aria-label="并发机位数量">${camButtons}</div>` +
      `</div>` +
      `<div class="dyt-settings__status-card">` +
      `<div class="dyt-settings__status-row">` +
      `<div class="dyt-settings__palette-info"><span class="dyt-settings__label">当前色卡</span>${paletteHtml}</div>` +
      `<button type="button" class="dyt-settings__mini-btn" data-dyt-action="repick-palette" title="清除当前色卡，下幕出图自动重抽"${palette ? '' : ' disabled'}>重抽色卡</button>` +
      `</div>` +
      `<div class="dyt-settings__status-row">` +
      `<div class="dyt-settings__palette-info"><span class="dyt-settings__label">${bgm?.pending ? '正在搜曲' : '在播配乐'}</span>${bgmHtml}</div>` +
      (bgm ? `<button type="button" class="dyt-settings__mini-btn" data-dyt-action="stop-bgm">${bgm.pending ? '取消搜曲' : '暂停配乐'}</button>` : '') +
      `</div>` +
      `</div>` +
      `<div class="dyt-settings__section">` +
      `<div class="dyt-settings__section-title">本地服务令牌</div>` +
      tokenRow +
      `</div>` +
      `<div class="dyt-settings__footer">` +
      `<button type="button" class="dyt-settings__primary-btn" data-dyt-action="open-workbench">打开导演台工作台</button>` +
      `</div>` +
      `<div class="dyt-settings__env-line" title="${escapeHtml(envLineText)}">${escapeHtml(envLineText)}</div>`;
  }

  // -------------------------------------------------------------------------
  // 组件 B: 悬浮球 + 工作台面板
  // -------------------------------------------------------------------------

  function updateBottomInset() {
    if (!wbRoot) return;
    const input = doc.getElementById('send_form');
    const rect = input?.getBoundingClientRect();
    const inset = rect && rect.height > 0 ? Math.max(24, win.innerHeight - rect.top + 12) : 148;
    wbRoot.style.setProperty('--dyt-wb-bottom', `${Math.round(inset)}px`);
    clampFloatingPositions();
  }

  function applyOrbPosition() {
    if (!orbEl) return;
    const pos = prefs.orbPosition;
    if (!pos) {
      orbEl.style.left = '';
      orbEl.style.top = '';
      orbEl.style.right = '';
      return;
    }
    orbEl.style.left = `${pos.x}px`;
    orbEl.style.top = `${pos.y}px`;
    orbEl.style.right = 'auto';
  }

  function applyPanelPosition() {
    if (!panelEl) return;
    const pos = prefs.panelPosition;
    if (!pos) {
      panelEl.style.left = '';
      panelEl.style.top = '';
      panelEl.style.right = '';
      panelEl.style.height = '';
      panelEl.style.maxHeight = '';
      return;
    }
    panelEl.style.left = `${pos.x}px`;
    panelEl.style.top = `${pos.y}px`;
    panelEl.style.right = 'auto';
    panelEl.style.height = `max(0px, calc(100dvh - ${Math.round(pos.y)}px - 16px))`;
    panelEl.style.maxHeight = `calc(100dvh - ${Math.round(pos.y)}px - 12px)`;
  }

  function clampFloatingPositions() {
    const vw = win.innerWidth || 0;
    const vh = win.innerHeight || 0;
    if (vw <= 0 || vh <= 0) return;
    let adjusted = false;
    const orb = prefs.orbPosition;
    if (orb) {
      const size = orbEl?.offsetWidth || 48;
      const x = clampNumber(orb.x, vw - size);
      const y = clampNumber(orb.y, vh - size);
      if (x !== orb.x || y !== orb.y) {
        prefs.orbPosition = { x, y };
        applyOrbPosition();
        adjusted = true;
      }
    }
    const panel = prefs.panelPosition;
    if (panelEl && panel) {
      const width = panelEl.offsetWidth || 320;
      const height = panelEl.offsetHeight || 320;
      const x = clampNumber(panel.x, vw - width);
      const y = clampNumber(panel.y, vh - height);
      if (x !== panel.x || y !== panel.y) {
        prefs.panelPosition = { x, y };
        applyPanelPosition();
        adjusted = true;
      }
    }
    if (adjusted) persistPrefs();
  }

  function applyTheme() {
    if (wbRoot) wbRoot.dataset.theme = prefs.themeMode;
  }

  function renderOrbState() {
    if (!orbEl) return;
    let pending = 0;
    try {
      pending = bridge.getPendingCount();
    } catch {
      pending = 0;
    }
    const badge = orbEl.querySelector('.dyt-wb__badge') as HTMLElement | null;
    if (badge) {
      badge.textContent = pending > 0 ? String(pending) : '';
      badge.hidden = pending <= 0;
    }
    orbEl.setAttribute('aria-expanded', panelOpen ? 'true' : 'false');
    syncOrbAccessibility();
  }

  function renderTimelineItem(item: DirectorTimelineItem): string {
    const shotCount = item.shots.length;
    const activeIdx = shotCount ? Math.max(0, Math.min(item.activeIdx, shotCount - 1)) : 0;
    const current = shotCount ? item.shots[activeIdx] : null;
    const stateBadge = shotCount ? `${shotCount} 机位` : item.voice ? '仅语音' : '演出';
    const subject = item.subject || (item.voice ? `台词 · ${item.voice.character}` : '导演演出');
    const isOpen = expandedFloors.has(item.floor);
    const cardClass = `dyt-wb__card${prefs.compactThumbnails ? ' dyt-wb__card--compact' : ''}`;
    let cardHtml = '';
    if (current) {
      const thumbsHtml = prefs.compactThumbnails
        ? `<div class="dyt-wb__thumbs">` +
          item.shots
            .map((shot, idx) => {
              const label = shot.camName || `机位 ${idx + 1}`;
              return (
                `<button type="button" class="dyt-wb__thumb${idx === activeIdx ? ' dyt-wb__thumb--selected' : ''}" ` +
                `data-dyt-wb="select-shot" data-floor="${item.floor}" data-index="${idx}" ` +
                `aria-label="${escapeHtml(label)}" aria-pressed="${idx === activeIdx ? 'true' : 'false'}" title="${escapeHtml(label)}">` +
                `<img src="${escapeHtml(shot.displayUrl)}" alt="" loading="lazy" /></button>`
              );
            })
            .join('') +
          `</div>`
        : '';
      const prevBtn =
        shotCount > 1
          ? `<button type="button" class="dyt-wb__pager dyt-wb__pager--prev" data-dyt-wb="step-shot" data-floor="${item.floor}" data-delta="-1" aria-label="上一机位" title="上一机位">←</button>`
          : '';
      const nextBtn =
        shotCount > 1
          ? `<button type="button" class="dyt-wb__pager dyt-wb__pager--next" data-dyt-wb="step-shot" data-floor="${item.floor}" data-delta="1" aria-label="下一机位" title="下一机位">→</button>`
          : '';
      const camName = current.camName || `机位 ${activeIdx + 1}`;
      const camLabel = shotCount > 1 ? `${activeIdx + 1}/${shotCount} · ${camName}` : camName;
      cardHtml =
        `<div class="${cardClass}">` +
        thumbsHtml +
        `<div class="dyt-wb__stage">` +
        prevBtn +
        `<img class="dyt-wb__image" src="${escapeHtml(current.displayUrl)}" alt="第 ${item.floor} 楼剧照 · ${escapeHtml(camName)}" loading="lazy" data-dyt-wb="lightbox" data-floor="${item.floor}" data-index="${activeIdx}" />` +
        nextBtn +
        `</div>` +
        `<div class="dyt-wb__toolbar">` +
        `<span class="dyt-wb__cam-name" title="${escapeHtml(camLabel)}">${escapeHtml(camLabel)}</span>` +
        `<div class="dyt-wb__toolbar-actions">` +
        `<button type="button" class="dyt-wb__tool" data-dyt-wb="review-floor" data-floor="${item.floor}" title="请导演重新审阅/重拍此楼">↻ 重拍</button>` +
        `<button type="button" class="dyt-wb__tool" data-dyt-wb="lightbox" data-floor="${item.floor}" data-index="${activeIdx}" title="全屏查看大图">⤢ 大图</button>` +
        `<button type="button" class="dyt-wb__tool dyt-wb__tool--danger" data-dyt-wb="remove-shot" data-floor="${item.floor}" title="撤掉此楼剧照">× 撤图</button>` +
        `</div>` +
        `</div>` +
        `</div>`;
    }
    let voiceHtml = '';
    if (item.voice) {
      let playing = false;
      try {
        playing = bridge.isVoiceUrlPlaying(item.voice.playUrl);
      } catch {
        playing = false;
      }
      voiceHtml =
        `<button type="button" class="dyt-wb__voice-btn${playing ? ' dyt-wb__voice-btn--playing' : ''}" ` +
        `data-dyt-wb="voice" data-url="${escapeHtml(item.voice.playUrl)}" ` +
        `title="点击播放/暂停：${escapeHtml(item.voice.character)}「${escapeHtml(item.voice.line)}」">` +
        `<span class="dyt-wb__voice-icon" aria-hidden="true">${playing ? '❚❚' : '▶'}</span>` +
        `<span class="dyt-wb__voice-text"><b>${escapeHtml(item.voice.character)}</b>「${escapeHtml(item.voice.line)}」</span>` +
        `</button>`;
    }
    const judgeHtml = item.judgeReason
      ? `<div class="dyt-wb__shot-content"><p class="dyt-wb__judge">视觉裁判：${escapeHtml(item.judgeReason)}</p></div>`
      : '';
    return (
      `<details class="dyt-wb__shot" data-floor="${item.floor}"${isOpen ? ' open' : ''}>` +
      `<summary class="dyt-wb__shot-summary">` +
      `<div class="dyt-wb__shot-heading">` +
      `<h3><button type="button" class="dyt-wb__floor-link" data-dyt-wb="jump" data-floor="${item.floor}">第 ${item.floor} 楼</button></h3>` +
      `<span class="dyt-wb__state">${escapeHtml(stateBadge)}</span>` +
      `</div>` +
      `<div class="dyt-wb__summary-meta"><span>${escapeHtml(subject)}</span></div>` +
      cardHtml +
      voiceHtml +
      `</summary>` +
      judgeHtml +
      `</details>`
    );
  }

  function renderPanelHtml(): string {
    let cfg: DirectorConfigLike = {
      image_enabled: false,
      bgm_enabled: false,
      tts_enabled: false,
      debug_toast: false,
      camera_count: 3,
    };
    let timeline: DirectorTimelineItem[] = [];
    let palette: { id: string; name: string; colors: string[] } | null = null;
    let bgm: { title: string; artist: string; pending?: boolean } | null = null;
    try {
      cfg = bridge.getConfig();
      timeline = bridge.getChatTimeline();
      palette = bridge.getCurrentPalette();
      bgm = bridge.getCurrentBgm();
    } catch {
      /* 使用兜底空态 */
    }

    const thumbIcon = prefs.compactThumbnails ? '▤' : '▣';
    const thumbModeLabel = prefs.compactThumbnails ? '缩略图' : '大图';
    const modeIcon = themeIcon(prefs.themeMode);
    const modeLabel = themeLabel(prefs.themeMode);

    const liveParts: string[] = [];
    if (palette) {
      liveParts.push(
        `<div class="dyt-wb__live-group">` +
          `<span class="dyt-wb__swatches">${palette.colors
            .map(c => `<span class="dyt-wb__swatch" style="background:${escapeHtml(c)}" title="${escapeHtml(c)}"></span>`)
            .join('')}</span>` +
          `<span class="dyt-wb__live-name" title="${escapeHtml(palette.name)}">${escapeHtml(palette.name)}</span>` +
          `<button type="button" class="dyt-wb__mini-icon" data-dyt-wb="clear-palette" title="清除当前色卡，下幕自动重抽" aria-label="清除当前色卡">↺</button>` +
          `</div>`,
      );
    }
    if (bgm) {
      const bgmTitle = [bgm.title, bgm.artist].filter(Boolean).join(' · ');
      liveParts.push(
        `<div class="dyt-wb__live-group">` +
          `<span class="dyt-wb__live-name" title="${escapeHtml(bgmTitle)}">${bgm.pending ? '正在搜曲：' : '♪ '}${escapeHtml(bgmTitle)}</span>` +
          `<button type="button" class="dyt-wb__mini-icon" data-dyt-wb="stop-bgm" title="${bgm.pending ? '取消搜曲' : '暂停配乐'}" aria-label="${bgm.pending ? '取消搜曲' : '暂停配乐'}">⏸</button>` +
          `</div>`,
      );
    }
    const livebar = liveParts.length ? `<div class="dyt-wb__livebar">${liveParts.join('')}</div>` : '';
    const bodyHtml = timeline.length
      ? timeline.map(renderTimelineItem).join('')
      : `<p class="dyt-wb__empty">当前聊天暂无导演演出记录，新楼剧情触发后会自动出现在这里。</p>`;
    return (
      `<header class="dyt-wb__header">` +
      `<h2 id="dyt-wb-title">杠杠の导演台</h2>` +
      `<div class="dyt-wb__header-actions">` +
      `<button class="dyt-wb__theme" type="button" data-dyt-wb="toggle-thumbs" aria-label="切换图片显示，当前为${thumbModeLabel}" title="图片显示：${thumbModeLabel}">${thumbIcon}</button>` +
      `<button class="dyt-wb__theme" type="button" data-dyt-wb="cycle-theme" aria-label="切换主题，当前为${modeLabel}" title="主题：${modeLabel}">${modeIcon}</button>` +
      `<button type="button" data-dyt-wb="close" aria-label="关闭导演台面板" title="关闭">×</button>` +
      `</div></header>` +
      `<div class="dyt-wb__console">` +
      `<div class="dyt-wb__toggles">` +
      `<button type="button" class="dyt-wb__toggle${cfg.image_enabled ? ' dyt-wb__toggle--on' : ''}" data-dyt-wb="toggle-config" data-key="image_enabled" aria-pressed="${cfg.image_enabled ? 'true' : 'false'}">🎬 画面</button>` +
      `<button type="button" class="dyt-wb__toggle${cfg.bgm_enabled ? ' dyt-wb__toggle--on' : ''}" data-dyt-wb="toggle-config" data-key="bgm_enabled" aria-pressed="${cfg.bgm_enabled ? 'true' : 'false'}">🎵 配乐</button>` +
      `<button type="button" class="dyt-wb__toggle${cfg.tts_enabled ? ' dyt-wb__toggle--on' : ''}" data-dyt-wb="toggle-config" data-key="tts_enabled" aria-pressed="${cfg.tts_enabled ? 'true' : 'false'}">🔊 语音</button>` +
      `<button type="button" class="dyt-wb__toggle dyt-wb__toggle--action" data-dyt-wb="review-latest" title="请导演重新审阅当前聊天最新一楼的剧情/补拍画面">↻ 重审最新楼</button>` +
      `</div>` +
      livebar +
      `</div>` +
      `<div class="dyt-wb__body">${bodyHtml}</div>`
    );
  }

  function bindPanelHeaderDrag(header: HTMLElement) {
    header.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('button')) return;
      if (!panelEl) return;
      const rect = panelEl.getBoundingClientRect();
      panelDrag = {
        pointerId: event.pointerId,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
        moved: false,
      };
      try {
        header.setPointerCapture(event.pointerId);
      } catch {
        /* pointer capture 可选 */
      }
    });
    header.addEventListener('pointermove', event => {
      const drag = panelDrag;
      if (!drag || drag.pointerId !== event.pointerId || !panelEl) return;
      const maxX = Math.max(0, win.innerWidth - panelEl.offsetWidth);
      const maxY = Math.max(0, win.innerHeight - panelEl.offsetHeight);
      const x = clampNumber(event.clientX - drag.offsetX, maxX);
      const y = clampNumber(event.clientY - drag.offsetY, maxY);
      if (x !== prefs.panelPosition?.x || y !== prefs.panelPosition?.y) {
        prefs.panelPosition = { x, y };
        applyPanelPosition();
        drag.moved = true;
      }
    });
    const endDrag = (event: PointerEvent) => {
      if (panelDrag?.pointerId !== event.pointerId) return;
      try {
        header.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      const moved = panelDrag.moved;
      panelDrag = null;
      if (moved) persistPrefs();
    };
    header.addEventListener('pointerup', endDrag);
    header.addEventListener('pointercancel', endDrag);
  }

  function renderPanel() {
    if (!wbRoot) return;
    resetRemoveArmState();
    if (!panelOpen) {
      if (panelEl) {
        panelEl.remove();
        panelEl = null;
      }
      closeLightbox(false);
      return;
    }
    if (!panelEl || !panelEl.isConnected) {
      panelEl = doc.createElement('section');
      panelEl.className = 'dyt-wb__panel';
      panelEl.id = 'dyt-wb-panel';
      panelEl.setAttribute('aria-labelledby', 'dyt-wb-title');
      wbRoot.appendChild(panelEl);
    }
    const prevScroll = (panelEl.querySelector('.dyt-wb__body') as HTMLElement | null)?.scrollTop ?? 0;
    panelEl.innerHTML = renderPanelHtml();
    const nextBody = panelEl.querySelector('.dyt-wb__body') as HTMLElement | null;
    if (nextBody && prevScroll > 0) nextBody.scrollTop = prevScroll;
    applyPanelPosition();
    const header = panelEl.querySelector('.dyt-wb__header') as HTMLElement | null;
    if (header) bindPanelHeaderDrag(header);
  }

  function renderOrb() {
    if (!wbRoot) return;
    const orb = doc.createElement('button');
    orb.className = 'dyt-wb__orb';
    orb.type = 'button';
    orb.setAttribute('aria-label', '打开或关闭杠杠の导演台工作台');
    orb.setAttribute('aria-controls', 'dyt-wb-panel');
    orb.setAttribute('aria-expanded', 'false');
    orb.title = '杠杠の导演台工作台';
    orb.innerHTML =
      `<svg class="dyt-wb__orb-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">` +
      `<rect x="3" y="6" width="18" height="13" rx="2.2"/>` +
      `<path d="M3.6 10h16.8"/>` +
      `<path d="M7.4 6l2.1 4"/><path d="M12 6l2.1 4"/><path d="M16.6 6l2.1 4"/>` +
      `</svg>` +
      `<span class="dyt-wb__badge" hidden></span>`;
    const endOrbDrag = (event: PointerEvent) => {
      if (orbDrag?.pointerId !== event.pointerId) return;
      try {
        orb.releasePointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
      orbDrag = null;
      if (orbDragged) persistPrefs();
    };
    orb.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      const rect = orb.getBoundingClientRect();
      orbDragged = false;
      orbDrag = {
        pointerId: event.pointerId,
        offsetX: event.clientX - rect.left,
        offsetY: event.clientY - rect.top,
        startX: event.clientX,
        startY: event.clientY,
      };
      try {
        orb.setPointerCapture(event.pointerId);
      } catch {
        /* ignore */
      }
    });
    orb.addEventListener('pointermove', event => {
      const drag = orbDrag;
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (!orbDragged && Math.abs(event.clientX - drag.startX) + Math.abs(event.clientY - drag.startY) < 4) return;
      orbDragged = true;
      const size = orb.offsetWidth || 48;
      const maxX = Math.max(0, win.innerWidth - size);
      const maxY = Math.max(0, win.innerHeight - size);
      prefs.orbPosition = {
        x: clampNumber(event.clientX - drag.offsetX, maxX),
        y: clampNumber(event.clientY - drag.offsetY, maxY),
      };
      applyOrbPosition();
    });
    orb.addEventListener('pointerup', endOrbDrag);
    orb.addEventListener('pointercancel', endOrbDrag);
    orb.addEventListener('click', event => {
      if (orbDragged) {
        orbDragged = false;
        event.preventDefault();
        return;
      }
      togglePanel();
    });
    wbRoot.appendChild(orb);
    orbEl = orb;
  }

  /** Lightbox 内可聚焦元素 (目前只有关闭按钮), 用于打开时聚焦与 Tab 循环 */
  function lightboxFocusables(): HTMLElement[] {
    if (!lightboxEl) return [];
    const nodes = Array.from(
      lightboxEl.querySelectorAll<HTMLElement>('button, [href], input, [tabindex]:not([tabindex="-1"])'),
    );
    return nodes.filter(node => !node.hasAttribute('disabled') && node.getAttribute('aria-hidden') !== 'true');
  }

  function focusLightbox(direction: -1 | 0 | 1) {
    const nodes = lightboxFocusables();
    if (!nodes.length) return;
    const next =
      direction === 0 ? 0 : (lightboxFocusIndex + direction + nodes.length) % nodes.length;
    lightboxFocusIndex = next;
    try {
      nodes[next].focus();
    } catch {
      /* ignore */
    }
  }

  function openLightbox(url: string, alt: string) {
    if (!wbRoot || !url) return;
    if (!lightboxEl || !lightboxEl.isConnected) {
      lastFocusedBeforeLightbox = (doc.activeElement as HTMLElement | null) ?? null;
      lightboxEl = doc.createElement('div');
      lightboxEl.className = 'dyt-wb__lightbox';
      lightboxEl.setAttribute('role', 'dialog');
      lightboxEl.setAttribute('aria-modal', 'true');
      lightboxEl.setAttribute('aria-label', '剧照大图预览');
      lightboxEl.innerHTML = `<button type="button" class="dyt-wb__lightbox-close">关闭大图 ×</button><img alt="" />`;
      lightboxEl.addEventListener('click', event => {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        if (target === lightboxEl || target.closest('.dyt-wb__lightbox-close')) closeLightbox();
      });
      wbRoot.appendChild(lightboxEl);
    } else if (!lastFocusedBeforeLightbox) {
      lastFocusedBeforeLightbox = (doc.activeElement as HTMLElement | null) ?? null;
    }
    lightboxUrl = url;
    lightboxAlt = alt;
    const img = lightboxEl.querySelector('img');
    if (img) {
      img.src = lightboxUrl;
      img.alt = lightboxAlt || '剧照大图预览';
    }
    lightboxFocusIndex = -1;
    focusLightbox(0);
  }

  function closeLightbox(restoreFocus = true) {
    if (!lightboxEl) {
      lightboxUrl = '';
      lightboxAlt = '';
      lightboxFocusIndex = -1;
      lastFocusedBeforeLightbox = null;
      return;
    }
    const previous = lastFocusedBeforeLightbox;
    lightboxEl.remove();
    lightboxEl = null;
    lightboxUrl = '';
    lightboxAlt = '';
    lightboxFocusIndex = -1;
    lastFocusedBeforeLightbox = null;
    if (!restoreFocus) return;
    try {
      if (previous && previous.isConnected) previous.focus();
      else (panelEl?.querySelector('[data-dyt-wb="close"]') as HTMLElement | null)?.focus();
    } catch {
      /* ignore */
    }
  }

  function onRootClick(event: MouseEvent) {
    const target = event.target as HTMLElement | null;
    if (!target || !wbRoot) return;
    const actionEl = target.closest('[data-dyt-wb]') as HTMLElement | null;
    if (!actionEl || !wbRoot.contains(actionEl)) return;
    const action = actionEl.dataset.dytWb;
    const insideSummary = !!target.closest('summary');
    if (insideSummary) event.preventDefault();
    event.stopPropagation();
    switch (action) {
      case 'close': {
        closePanel();
        break;
      }
      case 'toggle-thumbs': {
        prefs.compactThumbnails = !prefs.compactThumbnails;
        persistPrefs();
        refreshAll();
        break;
      }
      case 'cycle-theme': {
        prefs.themeMode = prefs.themeMode === 'follow' ? 'day' : prefs.themeMode === 'day' ? 'night' : 'follow';
        applyTheme();
        persistPrefs();
        refreshAll();
        break;
      }
      case 'toggle-config': {
        const key = actionEl.dataset.key as keyof DirectorConfigLike | undefined;
        if (key !== 'image_enabled' && key !== 'bgm_enabled' && key !== 'tts_enabled') break;
        let cfg: DirectorConfigLike | null = null;
        try {
          cfg = bridge.getConfig();
        } catch {
          cfg = null;
        }
        if (!cfg) break;
        const patch: Partial<DirectorConfigLike> = {};
        patch[key] = !Boolean(cfg[key]);
        updateConfigPatch(patch);
        break;
      }
      case 'clear-palette': {
        bridge.clearCurrentPalette();
        break;
      }
      case 'stop-bgm': {
        bridge.stopBgm();
        break;
      }
      case 'jump': {
        const floor = Number(actionEl.dataset.floor);
        if (Number.isFinite(floor)) {
          if ((win.innerWidth || 0) <= 600) closePanel();
          bridge.jumpToFloor(floor);
        }
        break;
      }
      case 'select-shot': {
        const floor = Number(actionEl.dataset.floor);
        const idx = Number(actionEl.dataset.index);
        if (!Number.isFinite(floor) || !Number.isFinite(idx)) break;
        expandedFloors.add(floor);
        const details = actionEl.closest('details') as HTMLDetailsElement | null;
        if (details) details.open = true;
        bridge.selectFloorShot(floor, idx);
        break;
      }
      case 'step-shot': {
        const floor = Number(actionEl.dataset.floor);
        const delta = Number(actionEl.dataset.delta);
        if (!Number.isFinite(floor) || !Number.isFinite(delta)) break;
        let timeline: DirectorTimelineItem[] = [];
        try {
          timeline = bridge.getChatTimeline();
        } catch {
          timeline = [];
        }
        const item = timeline.find(entry => entry.floor === floor);
        if (!item || !item.shots.length) break;
        const nextIdx = (item.activeIdx + delta + item.shots.length) % item.shots.length;
        expandedFloors.add(floor);
        bridge.selectFloorShot(floor, nextIdx);
        break;
      }
      case 'lightbox': {
        const floor = Number(actionEl.dataset.floor);
        const idx = Number(actionEl.dataset.index);
        let timeline: DirectorTimelineItem[] = [];
        try {
          timeline = bridge.getChatTimeline();
        } catch {
          timeline = [];
        }
        const item = timeline.find(entry => entry.floor === floor);
        const shot = item?.shots[idx];
        if (shot?.displayUrl) {
          openLightbox(shot.displayUrl, `第 ${floor} 楼 · ${shot.camName || `机位 ${idx + 1}`}`);
        }
        break;
      }
      case 'review-latest': {
        bridge.reviewFloor();
        break;
      }
      case 'review-floor': {
        const floor = Number(actionEl.dataset.floor);
        if (Number.isFinite(floor)) bridge.reviewFloor(floor);
        break;
      }
      case 'remove-shot': {
        const floor = Number(actionEl.dataset.floor);
        if (!Number.isFinite(floor)) break;
        // 两段式防误触: 首次点进入 3 秒确认态, 再点一次才真撤图 (不弹 window.confirm)
        if (removeArmedFloor !== floor) {
          disarmRemoveButton();
          removeArmedFloor = floor;
          actionEl.classList.add('dyt-wb__tool--confirm');
          actionEl.textContent = '确认撤?';
          actionEl.title = '再点一次确认撤图';
          removeArmTimer = win.setTimeout(() => {
            removeArmTimer = null;
            disarmRemoveButton();
          }, 3000);
          break;
        }
        disarmRemoveButton();
        bridge.removeFloorShot(floor);
        break;
      }
      case 'voice': {
        const url = actionEl.dataset.url || '';
        if (!url) break;
        bridge.toggleVoicePlay(url, actionEl, 'dyt-wb__voice-btn--playing');
        // 就地同步所有语音按钮播放态 (不重建面板, 图片舞台 0 闪烁)
        syncVoiceButtonsInPlace();
        break;
      }
      default:
        break;
    }
  }

  function onRootToggle(event: Event) {
    const target = event.target as HTMLElement | null;
    if (!target || target.tagName !== 'DETAILS') return;
    const floor = Number(target.dataset.floor);
    if (!Number.isFinite(floor)) return;
    if ((target as HTMLDetailsElement).open) expandedFloors.add(floor);
    else expandedFloors.delete(floor);
  }

  function syncOrbAccessibility() {
    if (!orbEl) return;
    // 面板打开 (含 ≤600px 时 CSS 隐藏悬浮球) → 悬浮球退出 Tab 序, 不能聚焦到看不见的按钮
    const hidden = panelOpen;
    orbEl.tabIndex = hidden ? -1 : 0;
    if (hidden) orbEl.setAttribute('aria-hidden', 'true');
    else orbEl.removeAttribute('aria-hidden');
  }

  function syncPanelOpenState() {
    if (wbRoot) wbRoot.dataset.panelOpen = panelOpen ? 'true' : 'false';
    syncOrbAccessibility();
  }

  function openPanel() {
    if (panelOpen) return;
    panelOpen = true;
    syncPanelOpenState();
    lastFocused = doc.activeElement as HTMLElement | null;
    refreshAll();
    applyPanelPosition();
    clampFloatingPositions();
    try {
      (panelEl?.querySelector('[data-dyt-wb="close"]') as HTMLElement | null)?.focus();
    } catch {
      /* ignore */
    }
  }

  function closePanel() {
    if (!panelOpen) return;
    panelOpen = false;
    syncPanelOpenState();
    panelDrag = null;
    closeLightbox(false);
    refreshAll();
    if (lastFocused && lastFocused.isConnected) {
      try {
        lastFocused.focus();
      } catch {
        /* ignore */
      }
    }
  }

  function togglePanel() {
    if (panelOpen) closePanel();
    else openPanel();
  }

  function readChatId(): string {
    try {
      return String(bridge.getChatId() ?? '');
    } catch {
      return '';
    }
  }

  /** 聊天变了: 清空展开态/撤图确认并关掉旧聊天的大图, 不显示上一个聊天的剧照 */
  function handleChatChangeIfNeeded() {
    const nextChatId = readChatId();
    if (!chatIdKnown) {
      chatIdKnown = true;
      currentChatId = nextChatId;
      return;
    }
    if (nextChatId === currentChatId) return;
    currentChatId = nextChatId;
    expandedFloors.clear();
    resetRemoveArmState();
    closeLightbox(false);
  }

  function refreshAll() {
    if (destroyed) return;
    handleChatChangeIfNeeded();
    syncPanelOpenState();
    applyTheme();
    renderSettings();
    renderOrbState();
    renderPanel();
    if (lightboxEl && lightboxUrl) {
      const img = lightboxEl.querySelector('img');
      if (img) {
        img.src = lightboxUrl;
        img.alt = lightboxAlt || '剧照大图预览';
      }
    }
  }

  function isEditingTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable;
  }

  const onKeydown = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    // Lightbox 打开时焦点锁在大图内: Tab/Shift+Tab 在关闭按钮上循环
    if (lightboxEl && lightboxUrl) {
      if (event.key === 'Tab') {
        if (lightboxFocusables().length <= 1) {
          event.preventDefault();
          focusLightbox(0);
          return;
        }
        event.preventDefault();
        focusLightbox(event.shiftKey ? -1 : 1);
        return;
      }
      if (event.key === 'Escape') {
        closeLightbox();
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    if (event.key !== 'Escape') return;
    if (!panelOpen) return;
    const target = event.target as Node | null;
    const editingOutside = !!target && !wbRoot?.contains(target) && isEditingTarget(target);
    if (editingOutside) return;
    closePanel();
    event.preventDefault();
    event.stopPropagation();
  };

  const onResize = () => {
    updateBottomInset();
    clampFloatingPositions();
  };

  // ---- 初始化 ----
  // 此刻本实例尚未创建任何节点: 清掉旧 iframe 卸载时未能释放的残留界面 (旧版本或已失效 realm 的 destroy 抛错)
  try {
    doc.querySelectorAll(SETTINGS_SELECTOR).forEach(node => node.remove());
    doc.querySelectorAll(WB_ROOT_SELECTOR).forEach(node => node.remove());
    doc.getElementById(STYLE_ID)?.remove();
  } catch {
    /* ignore */
  }
  ensureStyle();

  wbRoot = doc.createElement('div');
  wbRoot.className = 'dyt-wb';
  wbRoot.setAttribute('data-dyt-wb-root', '1');
  wbRoot.dataset.theme = prefs.themeMode;
  wbRoot.dataset.panelOpen = 'false';
  wbRoot.style.setProperty('--dyt-wb-bottom', '148px');
  wbRoot.addEventListener('click', onRootClick);
  wbRoot.addEventListener('toggle', onRootToggle, true);
  (doc.body ?? doc.documentElement).appendChild(wbRoot);
  renderOrb();
  applyOrbPosition();
  currentChatId = readChatId();
  refreshAll();

  try {
    unsubscribe = bridge.subscribe(() => refreshAll());
  } catch (error) {
    console.warn(`${TAG}订阅工作台刷新失败:`, error);
  }
  try {
    unsubscribeVoice = bridge.subscribeVoice(() => syncVoiceButtonsInPlace());
  } catch (error) {
    console.warn(`${TAG}订阅语音播放态失败:`, error);
  }

  scheduleSettingsMount();
  updateBottomInset();
  doc.addEventListener('keydown', onKeydown, true);
  win.addEventListener('resize', onResize);
  const sendForm = doc.getElementById('send_form');
  const RO = (win as any).ResizeObserver;
  if (sendForm && typeof RO === 'function') {
    try {
      resizeObserver = new RO(() => updateBottomInset());
      resizeObserver?.observe(sendForm);
    } catch {
      resizeObserver = null;
    }
  }
  refreshAll();

  function releaseInstance() {
    if (destroyed) return;
    destroyed = true;
    if (settingsRetryTimer !== null) {
      try {
        win.clearTimeout(settingsRetryTimer);
      } catch {
        /* ignore */
      }
      settingsRetryTimer = null;
    }
    try {
      unsubscribe?.();
    } catch {
      /* ignore */
    }
    unsubscribe = null;
    try {
      unsubscribeVoice?.();
    } catch {
      /* ignore */
    }
    unsubscribeVoice = null;
    resetRemoveArmState();
    try {
      resizeObserver?.disconnect();
    } catch {
      /* ignore */
    }
    resizeObserver = null;
    try {
      doc.removeEventListener('keydown', onKeydown, true);
    } catch {
      /* ignore */
    }
    try {
      win.removeEventListener('resize', onResize);
    } catch {
      /* ignore */
    }
    destroyOwnDom();
    settingsContent = null;
    orbEl = null;
    panelEl = null;
    lightboxEl = null;
    lightboxFocusIndex = -1;
    panelOpen = false;
    lightboxUrl = '';
    lightboxAlt = '';
    orbDrag = null;
    panelDrag = null;
    removeArmedFloor = null;
    tokenDraft = '';
    tokenEditing = false;
    expandedFloors.clear();
  }

  function announceMounted(): MountedDirectorUi {
    const handle: MountedDirectorUi = {
      destroy: () => {
        releaseInstance();
        // 只注销自己: 若登记已换成新实例, 不能把新实例的登记抹掉
        if (win[HOST_KEY] === handle) win[HOST_KEY] = null;
      },
      get node() {
        return wbRoot;
      },
      get style() {
        return styleEl;
      },
      get settingsRoot() {
        return settingsRoot;
      },
      get released() {
        return destroyed;
      },
    };
    win[HOST_KEY] = handle;
    return handle;
  }

  const instanceHandle = announceMounted();

  return {
    openWorkbench: () => {
      if (!destroyed) openPanel();
    },
    destroy: () => instanceHandle.destroy(),
  };
}
