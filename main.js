const { app, BrowserWindow, ipcMain, screen, globalShortcut, Tray, Menu, nativeImage, nativeTheme, clipboard, shell, desktopCapturer } = require('electron');

// 鼠标穿透只在真的变了时才设：菜单栏、Dock 等页面每 0.4 秒会重发一次当前状态（防主程序在背后改了不知道），
// 每设一次 Windows 都会重新判断一次指针形状——鼠标停在按钮、Dock 边上时箭头和小手来回闪。所有地方都走这里，状态一直是准的
{
  const ignoreState = new WeakMap();
  const orig = BrowserWindow.prototype.setIgnoreMouseEvents;
  BrowserWindow.prototype.setIgnoreMouseEvents = function setIgnoreMouseEventsOnce(ignore, opts) {
    const key = `${ignore ? 1 : 0}${opts && opts.forward ? 'f' : ''}`;
    if (ignoreState.get(this) === key) return undefined;
    ignoreState.set(this, key);
    return orig.call(this, ignore, opts);
  };
}

// 菜单栏高度（DIP）：和 macOS 无刘海屏的菜单栏一样 24pt；renderer/menubar.html 的 --bar-h 同步改
const MENUBAR_H = 24;
const APP_STARTED_AT = Date.now();
const path = require('path');
const fs = require('fs');
const http = require('http');
const win32 = require('./services/win32-service');
const clip = require('./services/clip'); // 剪贴板（兼容 Electron 45 的异步接口）
const diag = require('./services/diagnostics');
const { LocalStore } = require('./services/store');
const lyricsService = require('./services/lyrics-service');
const updater = require('./services/updater-service');
const { createGenieController } = require('./services/genie-controller');
const { createPerfService } = require('./services/perf-service');
const { IconPackService } = require('./services/icon-pack-service');
const shortcutSvc = require('./services/shortcuts');

// 数据目录固定为 %APPDATA%\mac-glass-shell：源码运行和安装版共用同一份待办、设置
app.setPath('userData', path.join(app.getPath('appData'), 'mac-glass-shell'));

// Enable native GPU rasterization & zero-copy compositing for silky 60Hz-240Hz animations
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
// 程序坞、菜单栏这些透明浮层被启动台这类全屏窗口盖住时，Chromium 会算成「完全被挡住」而暂停绘制和动画；
// 盖着的窗口关掉后又没及时恢复，程序坞就停在悬停放大的样子（点一下桌面才动）。外壳的窗口要一直活着，关掉这项检测
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

// Prevent duplicate Dock / MenuBar instances if user launches twice
let gotLock = app.requestSingleInstanceLock();
// 更新后重启：旧进程可能还没完全退出，等它放开单实例锁（最多 15 秒），别一启动就因为「已经开着」退掉
if (!gotLock && process.argv.includes('--mg-after-update')) {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + 15000;
  while (!gotLock && Date.now() < until) {
    Atomics.wait(pause, 0, 0, 300);
    gotLock = app.requestSingleInstanceLock();
  }
}
if (!gotLock) {
  try { if (typeof global.__mgBootGuardCancel === 'function') global.__mgBootGuardCancel(); } catch { }
  app.quit();
  process.exit(0);
}

const windows = {
  top: null,
  dock: null,
  controlCenter: null,
  spotlight: null,
  launchpad: null,
  quickLook: null,
  stageManager: null,
  widgets: null,
};

let store = null;
let tray = null;
let httpServer = null;
let cachedInstalledApps = [];
let cachedLocalFiles = [];
let lastNowPlaying = { hasSession: false };
let currentLyrics = { title: '', lines: [], startedAt: 0 };
let lastClipboardText = '';
let clipPollBusy = false;
let islandFeeds = null; // 灵动岛的系统事件（services/island-feeds.js）
let hubSvc = null; // 灵动岛中枢的数据（services/hub-service.js）
let mailSvc = null; // 灵动岛「邮件」（services/mail-service.js）
let aiSvc = null; // 灵动岛「AI 额度」（services/ai-quota-service.js）
let assistSvc = null; // 灵动岛 AI：每日简报、休息时解乏（services/ai-assist-service.js，用户自己的 MiniMax Key）
let calSvc = null; // 灵动岛日程的日历订阅（services/cal-sync-service.js）
let perfSvc = null; // 智能性能加速控制器（services/perf-service.js）
let iconPacks = null; // 插件化圆角磁贴图标包 & 单应用自定义图标（services/icon-pack-service.js）
let preGameDockScene = null; // 进全屏游戏自动切「游戏」场景前记住原场景，退出时还原

function macCursorBackupPath() {
  return path.join(app.getPath('userData'), 'cursor-backup.json');
}

function broadcastIconPackMap() {
  try {
    broadcast('icon-pack-update', iconPacks ? iconPacks.buildResolvedPackPayload() : {});
  } catch { }
}

async function syncMacCursors(forceRestore = false) {
  if (process.platform !== 'win32') return { ok: false };
  const s = (store && store.getState().settings) || {};
  const enabled = Boolean(!forceRestore && s.macCursorEnabled);
  const backupPath = macCursorBackupPath();
  if (enabled) {
    try {
      const sz = ['s', 'm', 'l', 'xl'].includes(s.macCursorSize) ? s.macCursorSize : 'm';
      const srcSized = path.join(__dirname, 'services', 'cursors', 'macos', sz);
      const srcDir = fs.existsSync(srcSized) ? srcSized : path.join(__dirname, 'services', 'cursors', 'macos');
      // 每个尺寸档位使用独立目录名，确保切换大小时注册表路径变化、Windows 立即重新加载高分多 DPI 光标不走旧缓存
      const dstDir = path.join(app.getPath('userData'), 'cursors', `macos-${sz}`);
      fs.mkdirSync(dstDir, { recursive: true });
      if (fs.existsSync(srcDir)) {
        for (const f of fs.readdirSync(srcDir)) {
          if (!/\.(cur|ani)$/i.test(f)) continue;
          const sFile = path.join(srcDir, f);
          const dFile = path.join(dstDir, f);
          const ss = fs.statSync(sFile);
          if (!fs.existsSync(dFile) || fs.statSync(dFile).size !== ss.size || fs.statSync(dFile).mtimeMs < ss.mtimeMs) {
            fs.copyFileSync(sFile, dFile);
          }
        }
      }
      return await win32.applyMacCursors(dstDir, backupPath);
    } catch (e) {
      return { ok: false, error: e && e.message };
    }
  }
  if (fs.existsSync(backupPath)) {
    try { return await win32.restoreMacCursors(backupPath); } catch { }
  }
  return { ok: true, skipped: true };
}

function ensureTaskbarRecoveryCmd() {
  try {
    const src = path.join(__dirname, 'scripts', 'MacGlass-TaskbarRecovery.cmd');
    if (!fs.existsSync(src)) return;
    const dst = path.join(app.getPath('userData'), 'MacGlass-一键恢复任务栏.cmd');
    fs.copyFileSync(src, dst);
  } catch { }
}

function extractAmbientFromBitmap(bmp, width, height) {
  if (!bmp || !bmp.length || !width || !height) return { r: 120, g: 145, b: 195 };
  let rSum = 0; let gSum = 0; let bSum = 0; let wSum = 0;
  for (let i = 0; i + 3 < bmp.length; i += 4) {
    const b = bmp[i]; const g = bmp[i + 1]; const r = bmp[i + 2];
    const max = Math.max(r, g, b); const min = Math.min(r, g, b);
    const sat = max > 0 ? (max - min) / max : 0;
    const w = 0.35 + sat * 1.65; // 偏向取更有氛围感的环境色，不至于全灰
    rSum += r * w; gSum += g * w; bSum += b * w; wSum += w;
  }
  if (!wSum) return { r: 120, g: 145, b: 195 };
  return {
    r: Math.max(24, Math.min(240, Math.round(rSum / wSum))),
    g: Math.max(24, Math.min(240, Math.round(gSum / wSum))),
    b: Math.max(24, Math.min(240, Math.round(bSum / wSum))),
  };
}

function extractAmbientFromJpg(jpgBuf) {
  try {
    const im = nativeImage.createFromBuffer(jpgBuf);
    if (!im || im.isEmpty()) return { r: 120, g: 145, b: 195 };
    const tiny = im.resize({ width: 16, height: 16, quality: 'good' });
    const sz = tiny.getSize();
    return extractAmbientFromBitmap(tiny.toBitmap(), sz.width, sz.height);
  } catch {
    return { r: 120, g: 145, b: 195 };
  }
}
let lastQuickLookPath = '';
let isFullscreenHidden = false;
let cursorWasInDock = false;
let dockIgnoring = true; // Dock 现在是不是鼠标穿透（页面通过 set-ignore-mouse 告诉主进程）
let dockPtrLast = '';

// Dock 穿透时靠 Electron 转发鼠标移动来知道「鼠标进来了」，但启动台这类全屏窗口盖过一次之后转发经常断掉：
// 鼠标停在 Dock 上，Dock 却一直穿透，点下去点到了桌面（触发显示桌面，窗口全被推开）。
// 所以主进程自己每 50ms 看一眼鼠标，在 Dock 窗口范围里动了就直接把位置告诉 Dock
// Dock 在哪块屏（null = 主屏）。macOS：鼠标在哪块屏的底边往下推一下，Dock 就挪到那块屏
let dockDisplayId = null;
function dockDisplay() {
  return screen.getAllDisplays().find((d) => d.id === dockDisplayId) || screen.getPrimaryDisplay();
}
function dockBoundsOn(d) {
  const { x, y, width, height } = d.bounds;
  const h = Math.min(320, Math.max(200, Math.round(height * 0.44)));
  return { x, y: y + height - h, width, height: h };
}
let dockEdgeSince = 0;
let dockEdgeDisp = null;
let dockHopBusy = false;
let dockFgHereSent = null;
let dockBusyFlag = false; // Dock 正在拖图标 / 开着菜单或弹层（renderer/dock.js 报来的）
ipcMain.on('dock-busy', (_e, busy) => { dockBusyFlag = Boolean(busy); });
let cachedDisplayCount = 0;
function displayCount() {
  if (!cachedDisplayCount) cachedDisplayCount = screen.getAllDisplays().length;
  return cachedDisplayCount;
}
function watchDockEdge() {
  const d = windows.dock;
  if (!d || d.isDestroyed() || isQuitting || overlayActive) return;
  const cur = dockDisplay();
  // 最大化窗口在别的屏上时，这块屏的 Dock 不用藏
  const here = fgDisplayId == null || fgDisplayId === cur.id;
  if (here !== dockFgHereSent && !d.webContents.isLoading()) { dockFgHereSent = here; d.webContents.send('dock-fg-here', here); }
  // 全屏游戏在前台：鼠标碰到哪块屏的底边都不把程序坞挪过去（程序坞盖到游戏上，游戏会被收回桌面）
  if (dockHopBusy || dockBusyFlag || fullscreenEdgeLocked() || displayCount() < 2) { dockEdgeSince = 0; return; }
  const lp = windows.launchpad;
  if (lp && !lp.isDestroyed() && lp.isVisible()) { dockEdgeSince = 0; return; }
  const cp = screen.getCursorScreenPoint();
  const disp = screen.getDisplayNearestPoint(cp);
  const atBottom = cp.y >= disp.bounds.y + disp.bounds.height - 2 && cp.x >= disp.bounds.x && cp.x < disp.bounds.x + disp.bounds.width;
  if (!atBottom || disp.id === cur.id) { dockEdgeSince = 0; dockEdgeDisp = null; return; }
  if (dockEdgeDisp !== disp.id || !dockEdgeSince) { dockEdgeDisp = disp.id; dockEdgeSince = Date.now(); return; }
  // 在底边停一下才换（路过底边不算）
  if (Date.now() - dockEdgeSince < 200) return;
  dockEdgeSince = 0;
  moveDockTo(disp);
}
function moveDockTo(disp) {
  const d = windows.dock;
  if (!d || d.isDestroyed() || dockHopBusy) return;
  dockHopBusy = true;
  diag.log('dock-display', { to: disp.id });
  // 先在原来的屏上滑下去，换到新屏后再滑上来
  d.webContents.send('dock-hop', 'out');
  setTimeout(() => {
    try {
      dockDisplayId = disp.id === screen.getPrimaryDisplay().id ? null : disp.id;
      if (!d.isDestroyed()) setBoundsIfChanged(d, dockBoundsOn(dockDisplay()), 'hop');
      dockPtrLast = '';
    } catch { }
    // 程序坞常驻时，留出来的底部跟着换到新屏
    setTimeout(() => { applyDockWorkAreas().catch(() => { }); }, 400);
    setTimeout(() => {
      dockHopBusy = false;
      if (!d.isDestroyed()) d.webContents.send('dock-hop', 'in');
    }, 50);
  }, 230);
}

let dockPtrBoostTimer = null;
function syncDockPointer(force) {
  const d = windows.dock;
  if (!d || d.isDestroyed() || !d.isVisible()) return;
  // 全屏游戏锁定时：绝不向 Dock 转发底边鼠标位置，并确保 Dock 保持穿透，彻底防止点击底边把游戏切回桌面
  if (fullscreenEdgeLocked() && !dockPopupOpenNow && !dockBusyFlag) {
    if (!dockIgnoring) {
      dockIgnoring = true;
      d.setIgnoreMouseEvents(true, { forward: true });
      d.webContents.send('dock-pointer-out');
    }
    dockPtrLast = '';
    return;
  }
  const lp = windows.launchpad;
  if (lp && !lp.isDestroyed() && lp.isVisible()) return; // 启动台开着时它盖在 Dock 上
  const cp = screen.getCursorScreenPoint();
  const db = dockBoundsOn(dockDisplay());
  const inBounds = cp.x >= db.x && cp.x < db.x + db.width && cp.y >= db.y && cp.y < db.y + db.height;
  // 根治 dock:hover-stuck：如果 Dock 仍处于非穿透态但鼠标已经离开 Dock 窗口且没有开菜单/拖动，立刻复原穿透与悬停态
  if (!inBounds) {
    dockPtrLast = '';
    if (!dockIgnoring && !dockBusyFlag && !dockPopupOpenNow) {
      dockIgnoring = true;
      d.setIgnoreMouseEvents(true, { forward: true });
      d.webContents.send('dock-pointer-out');
    }
    return;
  }
  if (!dockIgnoring && !force) return;
  const key = cp.x + ',' + cp.y;
  if (key === dockPtrLast && !force) return;
  dockPtrLast = key;
  d.webContents.send('dock-pointer-at', { x: cp.x - db.x, y: cp.y - db.y });
  // 穿透态下光标已在程序坞内：16ms 补一帧高频跟踪，直到 Dock 接管鼠标事件，消除 50ms 20Hz 掉帧感
  if (dockIgnoring && !dockPtrBoostTimer) {
    dockPtrBoostTimer = setTimeout(() => { dockPtrBoostTimer = null; if (dockIgnoring && !isQuitting) syncDockPointer(false); }, 16);
  }
}

let isQuitting = false;
let screenshotHideUntil = 0;

function getResolvedTheme() {
  const mode = (store && store.getState().settings && store.getState().settings.themeMode) || 'dark';
  if (mode === 'light') return 'light';
  if (mode === 'auto') return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  return 'dark';
}

// Windows 默认把开机自启的软件推迟约 10 秒才一起启动：取消这个推迟（只改当前用户），一登录 MacGlass 和「登录时打开」的软件就马上开
function noStartupDelay() {
  if (process.platform !== 'win32') return;
  try { require('child_process').execFile('reg', ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Serialize', '/v', 'StartupDelayInMSec', '/t', 'REG_DWORD', '/d', '0', '/f'], { windowsHide: true }, () => { }); } catch { }
}

function syncLoginItem() {
  try {
    const enabled = Boolean(store && store.getState().settings && store.getState().settings.autoStart);
    // enabled：同时写「启动应用已允许」，任务管理器里被关掉过的也重新打开
    app.setLoginItemSettings({ openAtLogin: enabled, enabled, path: process.execPath, args: [] });
    if (enabled && process.platform === 'win32') noStartupDelay();
  } catch {
    // ignore in dev mode if restricted
  }
}

// 进程优先级：MacGlass 的主进程、界面、显卡进程都设成「高」（不用「实时」，会抢系统本身导致整机卡死）。
// 新开的界面进程隔一会儿补上；MacGlass 打开的别的软件按 Windows 规则仍是「正常」，不受影响
const prioApplied = new Map();
function applyProcessPriority() {
  if (process.platform !== 'win32') return;
  const on = !store || (store.getState().settings || {}).highPriority !== false;
  const level = on ? require('os').constants.priority.PRIORITY_HIGH : require('os').constants.priority.PRIORITY_NORMAL;
  try { win32.setHighPriority(on); } catch { }
  const pids = [process.pid];
  try { for (const m of app.getAppMetrics()) if (m && m.pid) pids.push(m.pid); } catch { }
  for (const pid of pids) {
    if (prioApplied.get(pid) === level) continue;
    try { require('os').setPriority(pid, level); prioApplied.set(pid, level); } catch { }
  }
}

function getPrimaryScale() {
  try {
    return screen.getPrimaryDisplay().scaleFactor || 1;
  } catch {
    return 1;
  }
}

function getWinHwnd(bw) {
  if (!bw || bw.isDestroyed()) return null;
  try {
    const buf = bw.getNativeWindowHandle();
    if (buf.length >= 8) return buf.readBigInt64LE(0).toString();
    return String(buf.readInt32LE(0));
  } catch {
    return null;
  }
}

// 位置没变就不重设：给透明窗口反复 setBounds 会让它重画一下，看起来就是在抖
function setBoundsIfChanged(win, b, why) {
  if (!win || win.isDestroyed()) return;
  const c = win.getBounds();
  if (c.x === b.x && c.y === b.y && c.width === b.width && c.height === b.height) return;
  win.setBounds(b);
  try { diag.log('move', { w: win === windows.top ? 'top' : win === windows.dock ? 'dock' : 'other', why, from: c, to: b }); } catch { }
}

let pinningLock = false;
async function pinTopAndDockToEdges() {
  if (pinningLock) return;
  pinningLock = true;
  try {
    const display = screen.getPrimaryDisplay();
    const { x, y, width, height } = display.bounds;
    const dockHeight = 320;

    // Use Electron's native DIP-aware setBounds ONLY (never raw Win32 SetWindowPos with SWP_NOSENDCHANGING,
    // which desyncs Chromium's viewport width at 125%/150%/200% Windows DPI scaling!)
    setBoundsIfChanged(windows.top, { x, y, width, height: topHeightOf(windows.top, display) }, 'pin');
    setBoundsIfChanged(windows.dock, dockBoundsOn(dockDisplay()), 'pin');
  } finally {
    setTimeout(() => { pinningLock = false; }, 120);
  }
}

// 桌面图标和 macOS 一样：菜单栏正下方、右上角开始，从上往下排满一列再往左。
// 图标数变了（新建/删除）就重排；压到菜单栏下面也重排；用户自己拖开的位置不管。设置 macDesktopIcons=false 时不管桌面
let desktopIconCount = -1;
let desktopTidyBusy = false;
let desktopTidyQueued = false;
// 桌面小组件占的位置（小组件窗口里的坐标 = 主屏 DIP），排桌面图标时让开
let widgetRectsDip = [];
let lastAvoidSig = '';
function widgetAvoid() {
  const s = (store && store.getState().settings) || {};
  if (!s.widgetsEnabled || !Array.isArray(widgetRectsDip)) return '';
  const sf = getPrimaryScale();
  const b = screen.getPrimaryDisplay().bounds;
  return widgetRectsDip
    .filter((r) => Array.isArray(r) && r.length === 4)
    .map((r) => [b.x + r[0], b.y + r[1], b.x + r[2], b.y + r[3]].map((v) => Math.round(v * sf)).join(','))
    .join(';');
}

// 每块屏的图标排列区域（物理像素屏幕坐标）：系统工作区，顶边让开这块屏的菜单栏；
// 主屏有小组件时，从小组件所在的一侧切掉一条（四个方向里留下面积最大的那种切法）
function desktopWinAreas(opts = {}) {
  if (process.platform !== 'win32' || typeof screen.dipToScreenRect !== 'function') return {};
  const parts = [];
  const prim = screen.getPrimaryDisplay();
  const avoid = widgetAvoid();
  const wr = avoid && !opts.noWidgets ? avoid.split(';').map((t) => t.split(',').map(Number)).filter((v) => v.length === 4 && v.every(Number.isFinite)) : [];
  // 主屏放第一个（「左上角」排法按第一块排）
  for (const d of [prim, ...screen.getAllDisplays().filter((x) => x.id !== prim.id)]) {
    const b = screen.dipToScreenRect(null, d.bounds);
    const w = screen.dipToScreenRect(null, d.workArea);
    const sf = d.scaleFactor || 1;
    let l = w.x, t = Math.max(w.y, b.y + Math.round(MENUBAR_H * sf)), r = w.x + w.width, btm = w.y + w.height;
    if (d.id === prim.id && wr.length) {
      const inside = wr.filter((q) => q[0] < r && q[2] > l && q[1] < btm && q[3] > t);
      if (inside.length) {
        const bl = Math.min(...inside.map((q) => q[0])), bt = Math.min(...inside.map((q) => q[1]));
        const br = Math.max(...inside.map((q) => q[2])), bb = Math.max(...inside.map((q) => q[3]));
        const gap = Math.round(8 * sf);
        const opts = [
          { area: (bl - gap - l) * (btm - t), set: () => { r = bl - gap; } },
          { area: (r - br - gap) * (btm - t), set: () => { l = br + gap; } },
          { area: (r - l) * (btm - bb - gap), set: () => { t = bb + gap; } },
          { area: (r - l) * (bt - gap - t), set: () => { btm = bt - gap; } },
        ].sort((a, c) => c.area - a.area);
        if (opts[0].area > 0) opts[0].set();
      }
    }
    if (r - l < 100 || btm - t < 100) return {};
    parts.push([l, t, r, btm].map((v) => Math.round(v)).join(','));
  }
  return { rects: parts.join(';'), avoid };
}

let deskClipHasFiles = false; // 剪贴板里有复制 / 剪切的文件：桌面菜单的「粘贴」才能点
let deskPin = null;
let lastDeskLayout = null; // 最近一次桌面整理的结果（排查用）
// 远程排查用：global.__mgDesk.last() 看最近一次摆放结果
global.__mgDesk = { last: () => lastDeskLayout, pin: (x, y) => { deskPin = { x, y, at: Date.now() }; }, tidy: (f) => tidyDesktopIcons(f) }; // 最近一次在桌面空白处右键的位置（物理像素）和时间
// 桌面文件夹一有新文件（粘贴、新建、下载到桌面）马上摆好位置，不等每 4 秒一次的轮询（不然会先在左上角出现一下）
let deskWatchers = [];
let deskWatchTimer = null;
function watchDesktopFolders() {
  for (const w of deskWatchers) { try { w.close(); } catch { } }
  deskWatchers = [];
  const dirs = [app.getPath('desktop'), process.env.PUBLIC ? path.join(process.env.PUBLIC, 'Desktop') : ''].filter(Boolean);
  for (const d of dirs) {
    try {
      const w = fs.watch(d, { persistent: false }, () => {
        clearTimeout(deskWatchTimer);
        deskWatchTimer = setTimeout(() => {
          tidyDesktopIcons(false);
          // 浏览器/微信保存文件常先写临时文件再改名，资源管理器刷新列表也需 0.2~3.5 秒：多档跟进确保新图标必归位到右侧，绝不留在左侧小组件区
          for (const ms of [180, 500, 1000, 1700, 2700, 4000]) setTimeout(() => tidyDesktopIcons(false), ms);
        }, 90);
      });
      w.on('error', () => { });
      deskWatchers.push(w);
    } catch { }
  }
}

// 和别的软件 / 系统设置冲突时提示用户：写清是什么冲突、去哪改。
// 以前只在灵动岛上闪一下，过后找不到、也不知道怎么解决：现在每条冲突都留在「设置 → 冲突与兼容」里（苹果菜单也有入口），
// 写清是哪个软件 / 哪项设置、为什么冲突、怎么解决，能一键处理（退出那个软件 / 打开对应设置 / 不再提醒）。
// 冲突没了（软件退出了、设置改回来了）自动从列表里消失。每种冲突这次运行只在灵动岛上提示一次
const conflictShown = new Set();
const activeConflicts = new Map(); // key → { key, title, body, why, fix, procs, actions, at }
function ignoredConflicts() {
  const s = (store && store.getState().settings) || {};
  return new Set(Array.isArray(s.ignoredConflicts) ? s.ignoredConflicts : []);
}
function conflictList() {
  const ign = ignoredConflicts();
  return [...activeConflicts.values()].map((c) => ({ ...c, ignored: ign.has(c.key) })).sort((a, b) => (a.ignored - b.ignored) || (b.at - a.at));
}
function pushConflictsUpdate() { try { broadcast('conflicts-update', conflictList()); } catch { } }
function notifyConflict(key, title, body, extra = {}) {
  if (!store) return;
  const prev = activeConflicts.get(key);
  activeConflicts.set(key, { key, title, body, actions: [], ...extra, at: prev ? prev.at : Date.now() });
  if (!prev || JSON.stringify(prev.procs || []) !== JSON.stringify(extra.procs || [])) pushConflictsUpdate();
  if (conflictShown.has(key) || ignoredConflicts().has(key)) return;
  conflictShown.add(key);
  try { diag.log('conflict', { key }); } catch { }
  try {
    const alert = store.pushAlert({ source: 'MacGlass', title, body: `${body}（点这里查看和解决）` });
    sendIslandAlert({ ...alert, action: 'open-conflicts' });
    broadcast('state-update', store.getState());
  } catch { }
}
function clearConflict(key) {
  if (!activeConflicts.delete(key)) return;
  conflictShown.delete(key);
  pushConflictsUpdate();
}
async function conflictAction(key, action) {
  const c = activeConflicts.get(key);
  if (action === 'ignore' || action === 'unignore') {
    const ign = ignoredConflicts();
    if (action === 'ignore') ign.add(key); else ign.delete(key);
    store.updateSettings({ ignoredConflicts: [...ign] });
    pushConflictsUpdate();
    return conflictList();
  }
  if (action === 'recheck') { await checkConflicts(); return conflictList(); }
  if (!c) return conflictList();
  if (action === 'quit' && Array.isArray(c.procs)) {
    // 先请它自己关，关不掉再强制
    for (const p of c.procs) { try { await win32.quitAppFull(p.pid); } catch { } }
    await new Promise((r) => setTimeout(r, 1200));
    await checkConflicts();
    const still = activeConflicts.get(key);
    if (still && Array.isArray(still.procs)) {
      for (const p of still.procs) { try { await win32.quitAppFull(p.pid, true); } catch { } }
      await new Promise((r) => setTimeout(r, 800));
      await checkConflicts();
    }
  } else if (action === 'open-contrast') {
    shell.openExternal('ms-settings:easeofaccess-highcontrast').catch(() => { });
  } else if (action === 'mac-desktop-off') {
    store.updateSettings({ macDesktopIcons: false });
    broadcast('state-update', store.getState());
    clearConflict(key);
    tidyDesktopIcons(true);
  } else if (action === 'desk-resume') {
    // 已经把别的整理软件关掉了：重新开始按 Mac 排列
    deskFight.pauseUntil = 0;
    deskFight.hits = [];
    clearConflict(key);
    tidyDesktopIcons(true);
  }
  return conflictList();
}

// 会和 MacGlass 打架的软件 / 系统设置：打开后 15 秒查一次，之后每 5 分钟查一次（新开的软件也能发现）
const CONFLICT_APPS = [
  { re: /^(mydockfinder|dockfinder)/i, name: 'MyDockFinder', why: '它也是仿 Mac 的程序坞和菜单栏，两套会叠在一起、抢着隐藏任务栏', fix: '退出 MyDockFinder，或者在它的设置里关掉程序坞和菜单栏' },
  { re: /^(rocketdock|objectdock|nexus|winstep|circledock|xwindowsdock|aquadock|stardock.*dock)/i, name: '其他程序坞软件', why: '屏幕底部会出现两条程序坞', fix: '退出那个程序坞软件，或者关掉它的开机启动' },
  { re: /^(translucenttb|taskbarx|roundedtb|smarttaskbar)/i, name: 'TranslucentTB / TaskbarX', why: '它会改任务栏，隐藏起来的 Windows 任务栏可能突然冒出来', fix: '退出它，或者在它的设置里关掉对任务栏的修改' },
  { re: /^(startallback|startallbackcfg|startisback|explorerpatcher|ep_dwm)/i, name: 'StartAllBack / ExplorerPatcher', why: '它改了资源管理器的任务栏，MacGlass 隐藏任务栏可能失效', fix: '在它的设置里恢复 Windows 默认任务栏，或者卸载' },
  { re: /^(fences|desktopmgr\d*|360desktop\w*|deskgo|desktoporganizer|tencentdesktop)/i, name: '桌面整理软件（Fences、360 桌面助手、腾讯桌面整理…）', why: '它和 MacGlass 抢着排桌面图标，图标会来回跳', fix: '关掉它的桌面整理功能，或者在 MacGlass 设置 → 桌面与程序坞 里关闭「桌面图标按 Mac 排列」' },
  { re: /^(seelen-ui|seelen|glazewm|komorebi|fancywm|workspacer)/i, name: '平铺窗口管理器（Seelen UI、GlazeWM、komorebi…）', why: '它会自动挪窗口，和 MacGlass 的全屏让位、台前调度互相挪来挪去', fix: '退出它，或者关掉它的自动平铺' },
];
async function checkConflicts() {
  if (!store || isQuitting) return;
  try {
    const out = await new Promise((resolve) => require('child_process').execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (e, o) => resolve(e ? '' : String(o))));
    // tasklist 没跑成：不知道有哪些进程，别把已有的冲突当成没了（下面高对比度的检查照样做）
    const procs = !out ? null : out.split(/\r?\n/).map((l) => l.match(/^"([^"]+)","(\d+)"/)).filter(Boolean).map((m) => ({ name: m[1], base: m[1].replace(/\.exe$/i, '').toLowerCase(), pid: Number(m[2]) }));
    for (const c of procs ? CONFLICT_APPS : []) {
      const hits = procs.filter((p) => c.re.test(p.base));
      const key = 'app:' + c.name;
      if (!hits.length) { clearConflict(key); continue; }
      const names = [...new Set(hits.map((p) => p.name))].join('、');
      notifyConflict(key, `${c.name} 和 MacGlass 冲突`, `检测到 ${names} 正在运行：${c.why}。解决办法：${c.fix}。`,
        { kind: 'app', why: c.why, fix: c.fix, procs: hits.map((p) => ({ name: p.name, pid: p.pid })), actions: ['quit'] });
    }
  } catch { }
  try {
    if (nativeTheme.shouldUseHighContrastColors) {
      notifyConflict('high-contrast', '高对比度模式开着', 'MacGlass 的玻璃效果和配色会显示不正常。可以在 Windows 设置 → 辅助功能 → 对比度主题 里选「无」。',
        { kind: 'setting', why: 'Windows 的高对比度模式会强制改掉所有颜色', fix: '在 Windows 设置 → 辅助功能 → 对比度主题 里选「无」', actions: ['open-contrast'] });
    } else clearConflict('high-contrast');
  } catch { }
}

const deskFight = { hits: [], pauseUntil: 0 };
const deskWaFight = { hits: [], pauseUntil: 0 };
// 每个桌面图标的位置记在这里（和 macOS 一样，下次打开放回原处）
// 每种分辨率各记一份：游戏（CF、红警…）临时把分辨率改小，资源管理器把图标挤乱，乱的位置只记在小分辨率那份里；
// 分辨率改回来以后按原来那份放回去
function deskPosFile() {
  const base = path.join(app.getPath('userData'), 'desk-icons.txt');
  try {
    const d = screen.getPrimaryDisplay();
    const w = Math.round(d.size.width * d.scaleFactor), h = Math.round(d.size.height * d.scaleFactor);
    const f = path.join(app.getPath('userData'), `desk-icons-${w}x${h}.txt`);
    if (!fs.existsSync(f) && fs.existsSync(base) && !deskPosMigrated) { deskPosMigrated = true; fs.copyFileSync(base, f); }
    return f;
  } catch { return base; }
}
let deskPosMigrated = false;
let deskResChangedAt = 0;
let deskResTimer = null;
async function tidyDesktopIcons(force) {
  if (!store) return;
  if (desktopTidyBusy) { desktopTidyQueued = true; return; }
  if (!force && isGameGuardActive()) return;
  // 分辨率刚变过（游戏切分辨率、接了投影）：等它稳定了由下面统一放回一次，中间不去动图标
  if (Date.now() - deskResChangedAt < 2500) return;
  const s = store.getState().settings || {};
  if (s.macDesktopIcons === false || s.desktopNewIconSpot === 'win') {
    // 按 Windows 方式排（或用户指定新图标按系统默认）：把桌面图标的排列区域改成「每块屏让开菜单栏，主屏让开小组件」
    desktopTidyBusy = true;
    try {
      const { rects, avoid } = desktopWinAreas();
      const r = rects ? await win32.desktopWinFix(rects, avoid) : null;
      if (!r || r.error) await win32.desktopClearTop(Math.ceil(36 * getPrimaryScale())).catch(() => { });
      else if (r.changed || r.moved) diag.log('desktop-winfix', r);
    } catch { } finally {
      desktopTidyBusy = false;
    }
    return;
  }
  // 前面几次整排都被别的东西（资源管理器重排、别的桌面软件…）挪回去了：先停 10 分钟，不跟它来回抢（图标会一直跳）
  if (Date.now() < deskFight.pauseUntil && !force) return;
  desktopTidyBusy = true;
  try {
    const sf = getPrimaryScale();
    // 排列区域的顶边设到菜单栏下面：资源管理器自己重排（自动排列、对齐网格、刷新、工作区变了）时也不会把图标排到菜单栏底下
    // 若资源管理器在 60 秒内连续 3 次把它改回 0,0（常见于双屏/任务栏隐藏状态），退避 10 分钟，避免每秒死磕导致 explorer 卡顿和 main-stall
    if (force || Date.now() >= deskWaFight.pauseUntil) {
      try {
        const { rects } = desktopWinAreas({ noWidgets: true });
        if (rects) {
          const wa = await win32.desktopWorkAreasSet(rects);
          if (wa && wa.changed) {
            diag.log('desktop-areas', { before: wa.before, after: wa.after, auto: wa.auto });
            if (!force) {
              const now = Date.now();
              deskWaFight.hits = deskWaFight.hits.filter((t) => now - t < 90000);
              deskWaFight.hits.push(now);
              if (deskWaFight.hits.length >= 3) {
                deskWaFight.hits = [];
                deskWaFight.pauseUntil = now + 60 * 60 * 1000;
              }
            }
          }
        }
      } catch { }
    }
    const avoid = widgetAvoid();
    // 小组件挪了 / 加了 / 删了：图标整体重排一次
    const avoidChanged = avoid !== lastAvoidSig;
    lastAvoidSig = avoid;
    // 仅当用户选择「右键新建/粘贴放点击处」且 8 秒内确实点了新建文件夹/粘贴时，才放到右键点击处；
    // 默认 'right' 模式下，所有新保存/下载到桌面的文件一律归位到右上角第一个避开小组件的空位，绝不误落左侧小组件区
    const newSpot = s.desktopNewIconSpot || 'right';
    const pin = (newSpot === 'pin' && deskPin && deskPin.action && Date.now() - deskPin.at < 8000) ? deskPin : null;
    const keep = s.deskSortBy || '';
    const r = await win32.desktopMacLayout(MENUBAR_H * sf, 96 * sf, force || avoidChanged ? -1 : desktopIconCount, keep ? `keep-${keep}` : '', avoid, pin, deskPosFile());
    if (pin && r && Array.isArray(r.placed) && r.placed.length > 0) deskPin = null;
    const prevCount = desktopIconCount;
    if (r && typeof r.count === 'number') desktopIconCount = r.count;
    if (r && (r.moved || r.relayout)) diag.log('desktop-layout', r);
    // 图标数没变、也不是强制整理，却又要整排：说明图标被别人挪了。90 秒里第 3 次就先停手
    if (r && r.relayout && r.moved > 0 && !force && !avoidChanged && prevCount === r.count && !keep) {
      const now = Date.now();
      deskFight.hits = deskFight.hits.filter((t) => now - t < 90000);
      deskFight.hits.push(now);
      if (deskFight.hits.length >= 3) {
        deskFight.hits = [];
        // 这次运行里不再抢（以前停 10 分钟又接着抢，图标隔一阵就跳一次，看着像一直在跳）；在桌面右键「整理」还能手动排
        deskFight.pauseUntil = Infinity;
        diag.log('desktop-fight', { count: r.count, snap: r.snap });
        notifyConflict('desk-fight', '桌面图标被别的程序反复重排',
          '为了不让图标来回跳，MacGlass 先停止排列桌面图标。解决办法：桌面右键 → 查看 → 关掉「自动排列图标」；装了桌面整理软件（360 桌面助手、Fences 等）的，关掉它的整理功能；或者在 MacGlass 设置 → 桌面与程序坞 里关闭「桌面图标按 Mac 排列」。',
          { kind: 'desktop', why: '别的程序（资源管理器的「自动排列图标」或桌面整理软件）一直把图标排回它的位置，两边来回抢，图标会跳', fix: '桌面右键 → 查看 → 关掉「自动排列图标」；或关掉桌面整理软件的整理功能，然后点「重新排列」；也可以让 MacGlass 不再排桌面图标', actions: ['desk-resume', 'mac-desktop-off'] });
      }
    }
    lastDeskLayout = r;
  } catch { } finally {
    desktopTidyBusy = false;
    if (desktopTidyQueued) {
      desktopTidyQueued = false;
      setTimeout(() => tidyDesktopIcons(false), 60);
    }
  }
}

async function applyTaskbarAndWorkArea() {
  if (!store) return;
  const s = store.getState().settings || {};
  const sf = getPrimaryScale();
  // When dockAutoHide is OFF, reserve 76 logical px at bottom so maximized windows never overlap Dock!
  // 程序坞常驻时底部留的位置由 applyDockWorkAreas 登记成应用栏（直接设工作区会被资源管理器改回去）
  const bottomReserve = 0;
  win32.setStoredAutoHideOrig(typeof s.taskbarAutoHideOrig === 'number' ? s.taskbarAutoHideOrig : -1);
  win32.setReserveTop(s.maximizeCoversMenubar === false);
  await win32.setTaskbarVisible(!s.hideWindowsTaskbar, sf, bottomReserve);
  // 记下任务栏原来是不是自动隐藏，万一 MacGlass 和守护进程都被强杀，下次启动/退出时也能按原样恢复
  if (s.hideWindowsTaskbar && typeof s.taskbarAutoHideOrig !== 'number' && win32.getTaskbarAutoHideOrig() >= 0) {
    store.updateSettings({ taskbarAutoHideOrig: win32.getTaskbarAutoHideOrig() });
  } else if (!s.hideWindowsTaskbar && typeof s.taskbarAutoHideOrig === 'number') {
    store.updateSettings({ taskbarAutoHideOrig: null }); // 已经按原样恢复了
  }
  // Immediately re-pin top MenuBar to y=0 and Dock to bottom (Windows SPI_SETWORKAREA shifts windows!)
  await pinTopAndDockToEdges();
  setTimeout(() => pinTopAndDockToEdges(), 180);
  // 资源管理器收到工作区变化会重设桌面图标的排列范围，等它弄完再把范围改回菜单栏下面
  setTimeout(() => tidyDesktopIcons(true), 1500);
  // 守护进程（主屏顶部应用栏）起来以后再登记程序坞那条
  setTimeout(() => { applyDockWorkAreas().catch(() => { }); }, 1200);
}

function dockReservesBottom(s) {
  return s.dockAutoHide !== true && s.maximizeCoversMenubar === false;
}
function dockReserveDip(s) {
  return Math.ceil(56 * (s.dockScale || 1) * 1.38) + 2;
}
// 程序坞「不自动隐藏」时，最大化窗口要停在程序坞上面：程序坞在哪块屏，就在哪块屏底部登记一条应用栏；
// 菜单栏设成「一直占着」时，副屏顶部也登记一条（主屏顶部由守护进程登记）。
// 不能直接设工作区：资源管理器会在 0.1 秒内按已登记的应用栏改回去。只在设置变化、程序坞换屏、显示器变化时调用
async function applyDockWorkAreas(restore = false) {
  if (!store) return;
  const s = store.getState().settings || {};
  const on = s.hideWindowsTaskbar && !restore;
  const primary = screen.getPrimaryDisplay();
  const dockId = dockDisplay().id;
  const bars = [];
  if (on) {
    for (const d of screen.getAllDisplays()) {
      const sf = d.scaleFactor || 1;
      const b = d.bounds;
      let p = { x: b.x + Math.round(b.width / 2), y: b.y + Math.round(b.height / 2) };
      if (typeof screen.dipToScreenPoint === 'function') p = screen.dipToScreenPoint(p);
      if (d.id !== primary.id && s.maximizeCoversMenubar === false) bars.push({ edge: 'top', x: p.x, y: p.y, px: Math.round(MENUBAR_H * sf) });
      // 「最大化铺满整个屏幕」开着（默认）：底部不给程序坞留位置，最大化的窗口铺满，程序坞跟着收起、碰底边再出来（同菜单栏）
      if (dockReservesBottom(s) && d.id === dockId) bars.push({ edge: 'bottom', x: p.x, y: p.y, px: Math.round(dockReserveDip(s) * sf) });
    }
  }
  try {
    const r = await win32.setEdgeBars(bars);
    if (r && !r.same) diag.log('edge-bars', bars);
  } catch { }
  setTimeout(() => pinTopAndDockToEdges(), 300);
}

// 资源管理器有时会把任务栏占的那一条（底部 48）又加回工作区：最大化的窗口底下就会露出一条壁纸。
// 轮询时发现工作区和我们设的不一样就重新设
let lastWorkAreaFix = 0;
function checkWorkAreaDrift() {
  // 0.6.13 起工作区靠「顶部 appbar + 任务栏自动隐藏」由系统自己维护，这里只记录，不再用 SPI 去改（会和资源管理器来回抢）
  if (workAreaGaveUp || !store || !store.getState().settings.hideWindowsTaskbar) return;
  if (!checkWorkAreaDrift.logged) {
    checkWorkAreaDrift.logged = true;
    setTimeout(() => { try { diag.log('workarea', screen.getPrimaryDisplay().workArea); } catch { } }, 8000);
  }
  // 自检（1.0.5）：程序坞自动隐藏时，主屏工作区底边应该就是屏幕底边。别的电脑上资源管理器有时没按「任务栏自动隐藏」让出底下那条，
  // 最大化的窗口下面就空着一条（看起来像给程序坞留的）。发现了就重新设一次任务栏，最多两次
  // 以前整次运行最多纠正 2 次：第 3 次起最大化窗口底下就一直空一条，直到重启。现在不限总数，只防来回抢：
  // 两次纠正至少隔 15 秒；1 分钟里被改回去 3 次，说明这台电脑上资源管理器不让，这次运行就不再抢
  const gapFixTimes = (checkWorkAreaDrift.fixTimes || []).filter((t) => Date.now() - t < 60000);
  checkWorkAreaDrift.fixTimes = gapFixTimes;
  if (Date.now() < (checkWorkAreaDrift.pauseUntil || 0)) return;
  if (Date.now() - (checkWorkAreaDrift.lastGapFix || 0) > 15000 && gapFixTimes.length < 3) {
    const s = store.getState().settings || {};
    const d = screen.getPrimaryDisplay();
    const gap = (d.bounds.y + d.bounds.height) - (d.workArea.y + d.workArea.height);
    if (!dockReservesBottom(s) && gap > 4 && Date.now() - APP_STARTED_AT > 10000) {
      checkWorkAreaDrift.lastGapFix = Date.now();
      gapFixTimes.push(Date.now());
      checkWorkAreaDrift.gapFixes = (checkWorkAreaDrift.gapFixes || 0) + 1;
      diag.log('workarea-gap', { gap, wa: d.workArea, n: checkWorkAreaDrift.gapFixes });
      if (checkWorkAreaDrift.gapFixes >= 6) {
        // 累计纠正 6 次仍有底部留白，暂停 30 分钟，防止任何环境下无限循环抢工作区
        checkWorkAreaDrift.pauseUntil = Date.now() + 30 * 60 * 1000;
        diag.log('workarea-gap-pause', { n: checkWorkAreaDrift.gapFixes, gap });
        return;
      }
      applyTaskbarAndWorkArea().catch(() => { });
    }
  }
  return;
  if (Date.now() - lastWorkAreaFix < 5000) return;
  const s = store.getState().settings || {};
  const d = screen.getPrimaryDisplay();
  const reserve = s.dockAutoHide !== true ? Math.ceil(56 * (s.dockScale || 1) * 1.38) + 2 : 0;
  const wantTop = d.bounds.y + MENUBAR_H;
  const wantBottom = d.bounds.y + d.bounds.height - reserve;
  const wa = d.workArea;
  if (Math.abs(wa.y - wantTop) > 2 || Math.abs(wa.y + wa.height - wantBottom) > 2) {
    // 连着纠正 2 次还被改回去：这台电脑上资源管理器不让改，这次运行就不再抢了
    // （每抢一次，所有最大化窗口、菜单栏和 Dock 都会跟着动一下，看起来就是一直在抖）
    workAreaFixStreak = Date.now() - lastWorkAreaFix < 60000 ? workAreaFixStreak + 1 : 1;
    if (workAreaFixStreak > 2) {
      if (!workAreaGaveUp) diag.log('workarea-giveup', { wa });
      workAreaGaveUp = true;
      return;
    }
    lastWorkAreaFix = Date.now();
    diag.log('workarea-fix', { wa, wantTop, wantBottom, streak: workAreaFixStreak });
    // 只重设工作区，不动 Dock 和菜单栏的位置
    win32.setWorkArea(Math.round(MENUBAR_H * getPrimaryScale()), Math.round(reserve * getPrimaryScale()));
  }
}
let workAreaFixStreak = 0;
let workAreaGaveUp = false;

function repositionAllWindows() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;

  setBoundsIfChanged(windows.top, { x, y, width, height: topHeightOf(windows.top, display) }, 'display');
  setBoundsIfChanged(windows.dock, dockBoundsOn(dockDisplay()), 'display');
  if (windows.controlCenter && !windows.controlCenter.isDestroyed()) {
    const ccWidth = Math.min(368, Math.max(280, width - 16));
    const ccHeight = Math.min(780, Math.max(380, height - MENUBAR_H - 12));
    windows.controlCenter.setBounds({ x: x + width - ccWidth - 12, y: y + MENUBAR_H + 6, width: ccWidth, height: ccHeight });
  }
  if (windows.spotlight && !windows.spotlight.isDestroyed()) {
    // 面板四周留了阴影的位置（spotlight.html 的 body padding 36 48 64）：小屏/高缩放时自动收紧防越界
    const spWidth = Math.min(748, Math.max(360, width - 16));
    const spHeight = Math.min(566, Math.max(320, height - MENUBAR_H - 20));
    const spY = Math.max(y + MENUBAR_H + 4, Math.min(y + height - spHeight - 6, Math.round(y + Math.max(96, height * 0.16)) - 26));
    windows.spotlight.setBounds({
      x: Math.round(x + (width - spWidth) / 2),
      y: spY,
      width: spWidth,
      height: spHeight,
    });
  }
  if (windows.quickLook && !windows.quickLook.isDestroyed()) {
    const qlWidth = Math.min(920, Math.round(width * 0.72));
    const qlHeight = Math.min(680, Math.round(height * 0.76));
    windows.quickLook.setBounds({
      x: Math.round(x + (width - qlWidth) / 2),
      y: Math.round(y + (height - qlHeight) / 2),
      width: qlWidth,
      height: qlHeight,
    });
  }
  if (windows.settings && !windows.settings.isDestroyed()) {
    windows.settings.setBounds(fitWindowRect(display, 736 + 56, 496 + 56, 18, 38));
  }
  if (windows.forceQuit && !windows.forceQuit.isDestroyed()) {
    windows.forceQuit.setBounds(fitWindowRect(display, 390, 420, 12, 12, 32));
  }
  if (windows.switcher && !windows.switcher.isDestroyed()) {
    const swW = Math.min(Math.max(320, width - 24), 1600 + 52);
    const swH = Math.min(280, Math.max(180, height - MENUBAR_H - 24));
    windows.switcher.setBounds({ x: x + Math.round((width - swW) / 2), y: y + Math.round((height - swH) / 2), width: swW, height: swH });
  }
}

// 分辨率、缩放、接拔显示器之后再设一次任务栏和工作区（合并成一次，1 秒后）
let taskbarApplyTimer = null;
function scheduleTaskbarApply() {
  clearTimeout(taskbarApplyTimer);
  taskbarApplyTimer = setTimeout(() => { workAreaGaveUp = false; workAreaFixStreak = 0; applyTaskbarAndWorkArea(); }, 1000);
}

// 系统信息（每 0.5 秒）、窗口列表（每 1.5 秒）只发给在听的界面：以前发给全部近 20 个界面，
// 藏着的启动台、调度中心、设置…每次都被叫醒一回（它们都关了后台节流）
const LIVE_FEED_RE = /^(top|top2:.*|dock|controlCenter|widgets)$/;
function broadcastLive(channel, payload) {
  for (const [k, win] of Object.entries(windows)) {
    if (LIVE_FEED_RE.test(k) && win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }
}
function broadcast(channel, payload) {
  Object.values(windows).forEach((win) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  });
}

// 副屏的菜单栏：和 macOS 一样每块屏都有一条（内容一样，前台窗口不在这块屏上时变淡）。key = 'top2:<显示器 id>'
const SECOND_TOP = 'top2:';
function secondaryTops() {
  return Object.keys(windows).filter((k) => k.startsWith(SECOND_TOP)).map((k) => windows[k]).filter((w) => w && !w.isDestroyed());
}
function allTops() {
  return [windows.top, ...secondaryTops()].filter((w) => w && !w.isDestroyed());
}
function isTopWin(w) {
  return Boolean(w) && (w === windows.top || secondaryTops().includes(w));
}
// 菜单栏窗口平时只有 560 高（够下拉菜单、灵动岛用）；通知中心、关于本机打开时要用整块屏的高度：
// 通知中心从上到下完整显示（以前超过 560 的部分被截在一个框里），关于本机能拖到屏幕任何位置
const tallTops = new Set();
// 页面崩溃重载后，主进程里记着的这个页面的状态（整屏高、菜单开着、程序坞弹出层开着）要清掉，见 render-process-gone
let resetRendererState = () => { };
function topHeightOf(w, d) {
  const mh = (d && d.bounds && d.bounds.height) || 560;
  try { return w && !w.isDestroyed() && tallTops.has(w.webContents.id) ? mh : Math.min(560, mh); } catch { return Math.min(560, mh); }
}
// ── 程序坞右键「新建窗口」：认出是哪类应用、用什么参数开新窗口；认不出的不显示这一项 ──
const NEWWIN_CHROMIUM = /^(chrome|msedge|brave|vivaldi|opera|opera_gx|yandex|browser|chromium|thorium|centbrowser|360chrome|360chromex|360se|qqbrowser|sogouexplorer|2345explorer|liebao|supermium|maxthon|catsxp|twinkstar|arc)$/i;
const NEWWIN_FIREFOX = /^(firefox|librewolf|waterfox|floorp|zen|mullvadbrowser|tor)$/i;
const NEWWIN_EDITOR = /^(code|code - insiders|cursor|windsurf|trae|vscodium|kiro|positron)$/i;
const NEWWIN_CONSOLE = /^(cmd|powershell|pwsh)$/i;
const newWinCache = new Map();
function isChromiumDir(exe) {
  try {
    const dir = path.dirname(exe);
    // 系统目录很大，读一遍会卡；里面也没有浏览器
    const win = String(process.env.SystemRoot || 'C:\\Windows').toLowerCase();
    if (dir.toLowerCase().startsWith(win)) return false;
    // 认浏览器内核本身（chrome.dll / msedge.dll），不认 chrome_elf.dll：Spotify、网易云这类 CEF 程序也带它，但不能「新建窗口」
    const core = (d) => fs.existsSync(path.join(d, 'chrome.dll')) || fs.existsSync(path.join(d, 'msedge.dll'));
    if (core(dir)) return true;
    // Chrome / Edge 把内核放在版本号子目录里（Application\131.0.x\chrome.dll）
    return fs.readdirSync(dir, { withFileTypes: true }).some((d) => d.isDirectory() && /^\d+\.\d+/.test(d.name) && core(path.join(dir, d.name)));
  } catch { return false; }
}
function newWindowSpec(target) {
  let t = String(target || '').trim();
  if (!t) return null;
  if (newWinCache.has(t)) return newWinCache.get(t);
  let spec = null;
  try {
    if (t === 'explorer' || /(^|\\)explorer\.exe$/i.test(t)) spec = { exe: 'explorer.exe', args: [] };
    else if (/^(cmd|powershell|pwsh)$/i.test(t)) spec = { exe: `${t}.exe`, args: [], console: true }; // 固定项只写了 cmd / powershell
    else if (/WindowsTerminal/i.test(t) || /(^|\\)wt(\.exe)?$/i.test(t)) {
      const wt = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'wt.exe');
      spec = { exe: fs.existsSync(wt) ? wt : 'wt.exe', args: ['-w', 'new'] };
    } else {
      let exe = t;
      if (/\.lnk$/i.test(exe)) { try { exe = shell.readShortcutLink(exe).target || ''; } catch { exe = ''; } }
      // 快捷方式指向的程序已经不在了（卸载了、挪了位置）：不显示「新建窗口」
      if (exe && path.isAbsolute(exe) && !fs.existsSync(exe)) exe = '';
      if (exe && /\.exe$/i.test(exe)) {
        const base = path.basename(exe, path.extname(exe));
        if (NEWWIN_FIREFOX.test(base)) spec = { exe, args: ['-new-window'], privArgs: ['-private-window'], privLabel: '新建隐私窗口' };
        else if (/^msedge$/i.test(base)) spec = { exe, args: ['--new-window'], privArgs: ['--inprivate'], privLabel: '新建 InPrivate 窗口' };
        else if (NEWWIN_CHROMIUM.test(base) || (path.isAbsolute(exe) && isChromiumDir(exe))) spec = { exe, args: ['--new-window'], privArgs: ['--incognito'], privLabel: '新建无痕窗口' };
        else if (NEWWIN_EDITOR.test(base)) spec = { exe, args: ['--new-window'] };
        else if (/^notepad\+\+$/i.test(base)) spec = { exe, args: ['-multiInst', '-nosession'] };
        else if (NEWWIN_CONSOLE.test(base)) spec = { exe, args: [], console: true };
        else if (/^(windowsterminal|wt)$/i.test(base)) spec = { exe, args: ['-w', 'new'] };
      }
    }
  } catch { spec = null; }
  newWinCache.set(t, spec);
  return spec;
}

function senderTop(e) {
  try {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (isTopWin(w)) return w;
  } catch { }
  return windows.top;
}
function displayOfWin(w) {
  try { return screen.getDisplayMatching(w.getBounds()); } catch { return screen.getPrimaryDisplay(); }
}
// 接上 / 拔掉显示器、改分辨率：副屏菜单栏跟着增减、贴回各自屏幕的上沿
function syncSecondaryTops() {
  if (isQuitting || !windows.top) return;
  const prim = screen.getPrimaryDisplay();
  const want = store.getState().settings.menubarAllDisplays === false ? [] : screen.getAllDisplays().filter((d) => d.id !== prim.id);
  const keys = new Set(want.map((d) => SECOND_TOP + d.id));
  for (const k of Object.keys(windows)) {
    if (!k.startsWith(SECOND_TOP) || keys.has(k)) continue;
    const w = windows[k];
    delete windows[k];
    secondBar.delete(k);
    if (w && !w.isDestroyed()) w.destroy();
  }
  // 神奇效果的动画窗口：每块副屏一个（不受菜单栏开关影响）
  const others = screen.getAllDisplays().filter((d) => d.id !== prim.id);
  const gKeys = new Set(others.map((d) => 'genie2:' + d.id));
  for (const k of Object.keys(windows)) {
    if (!k.startsWith('genie2:') || gKeys.has(k)) continue;
    const w = windows[k];
    delete windows[k];
    if (w && !w.isDestroyed()) w.destroy();
  }
  for (const d of others) {
    const k = 'genie2:' + d.id;
    if (!windows[k] || windows[k].isDestroyed()) createGenieWindow(d, k);
  }
  if (genie) genie.park();
  for (const d of want) {
    const k = SECOND_TOP + d.id;
    const w = windows[k];
    if (!w || w.isDestroyed()) createTopWindow(d, k);
    else setBoundsIfChanged(w, { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: topHeightOf(w, d) }, 'display');
  }
}

function createTopWindow(display = screen.getPrimaryDisplay(), key = 'top') {
  const { x, y, width } = display.bounds;
  const secondary = key !== 'top';

  const win = new BrowserWindow({
    x,
    y,
    width,
    height: 560,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    focusable: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setMenu(null);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.once('ready-to-show', () => {
    win.showInactive();
    if (secondary) syncSecondaryTops(); else pinTopAndDockToEdges();
  });
  win.on('move', () => {
    const b = win.getBounds();
    if (b.y !== y) {
      if (secondary) setTimeout(syncSecondaryTops, 50); else pinTopAndDockToEdges();
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'menubar.html'), secondary ? { query: { secondary: '1' } } : undefined);
  windows[key] = win;
}

function createDockWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  const dockHeight = 320;

  const win = new BrowserWindow({
    x,
    y: y + height - dockHeight,
    width,
    height: dockHeight,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    focusable: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setMenu(null);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.once('ready-to-show', () => {
    win.showInactive();
    pinTopAndDockToEdges();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'dock.html'));
  windows.dock = win;
}

function createControlCenterWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  const ccWidth = 368;
  const ccHeight = Math.min(780, Math.max(420, height - MENUBAR_H - 12));

  const win = new BrowserWindow({
    x: x + width - ccWidth - 12,
    y: y + MENUBAR_H + 6,
    width: ccWidth,
    height: ccHeight,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.on('blur', () => {
    if (!win.isDestroyed() && win.isVisible() && overlayBlurShouldHide(win)) { ccBlurHiddenAt = Date.now(); win.hide(); }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'control-center.html'));
  windows.controlCenter = win;
}

function createSpotlightWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  const spWidth = 748; // 面板四周留了阴影的位置，见 spotlight.html 的 body padding
  const spHeight = 566;

  const win = new BrowserWindow({
    x: Math.round(x + (width - spWidth) / 2),
    y: Math.round(y + Math.max(96, height * 0.16)) - 26,
    width: spWidth,
    height: spHeight,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.on('blur', () => {
    if (!win.isDestroyed() && overlayBlurShouldHide(win)) win.hide();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'spotlight.html'));
  windows.spotlight = win;
}

function createQuickLookWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  const qlWidth = Math.min(920, Math.round(width * 0.72));
  const qlHeight = Math.min(680, Math.round(height * 0.76));

  const win = new BrowserWindow({
    x: Math.round(x + (width - qlWidth) / 2),
    y: Math.round(y + (height - qlHeight) / 2),
    width: qlWidth,
    height: qlHeight,
    frame: false,
    transparent: true,
    resizable: true,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'floating');
  win.loadFile(path.join(__dirname, 'renderer', 'quicklook.html'));
  // 藏起来以后停掉视频/音频、清空内容，Esc 还给别的软件
  win.on('hide', () => {
    setQuickLookEsc(false);
    win32.setQuickLookFollow(false);
    if (!win.isDestroyed()) win.webContents.send('quicklook-hidden');
  });
  windows.quickLook = win;
}

// 快速查看和 macOS 一样：从文件图标的位置放大出来，关掉时缩回去；Esc / 空格关闭（窗口没拿到焦点时也能用 Esc）
let quickLookOrigin = null; // 文件图标位置（主屏 DIP，{x,y,width,height}）
let quickLookBusy = false;
function originToDip(origin) {
  if (!Array.isArray(origin) || origin.length < 4) return null;
  try {
    const d = screen.getPrimaryDisplay();
    const r = screen.screenToDipRect(null, { x: origin[0], y: origin[1], width: origin[2] - origin[0], height: origin[3] - origin[1] });
    return { x: r.x - d.bounds.x, y: r.y - d.bounds.y, width: Math.max(16, r.width), height: Math.max(16, r.height) };
  } catch {
    return null;
  }
}
function quickLookWindowRect() {
  const b = windows.quickLook.getBounds();
  const d = screen.getPrimaryDisplay().bounds;
  return { x: b.x - d.x + QL_PAD, y: b.y - d.y + QL_PAD, width: b.width - QL_PAD * 2, height: b.height - QL_PAD * 2 };
}
// 页面四周留了 12px 给阴影：动画只用窗口本体（带上阴影那圈，放大缩小时会看到一个方方的黑色渐变框）
const QL_PAD = 12;
async function snapQuickLook() {
  const [cw, ch] = windows.quickLook.getContentSize();
  const img = await windows.quickLook.webContents.capturePage({ x: QL_PAD, y: QL_PAD, width: cw - QL_PAD * 2, height: ch - QL_PAD * 2 });
  if (!img || img.isEmpty()) return null;
  const file = path.join(app.getPath('temp'), `macglass-ql-${Date.now()}.png`);
  fs.writeFileSync(file, img.toPNG());
  setTimeout(() => { try { fs.unlinkSync(file); } catch { } }, 4000);
  return file;
}
// 全局 Esc 只注册一次，谁需要就登记一下（快速查看、托盘菜单……）；按下时交给最后登记的那个
const escOwners = new Map();
let escRegistered = false;
function setEscOwner(name, fn) {
  escOwners.delete(name);
  if (fn) escOwners.set(name, fn);
  try {
    if (escOwners.size && !escRegistered) {
      escRegistered = globalShortcut.register('Escape', () => {
        const last = [...escOwners.values()].pop();
        if (last) { try { last(); } catch { } }
      });
    } else if (!escOwners.size && escRegistered) {
      escRegistered = false;
      globalShortcut.unregister('Escape');
    }
  } catch { }
}
function setQuickLookEsc(on) {
  setEscOwner('quicklook', on ? () => closeQuickLook() : null);
}

async function closeQuickLook() {
  const w = windows.quickLook;
  if (!w || w.isDestroyed() || !w.isVisible() || quickLookBusy) return;
  quickLookBusy = true;
  setQuickLookEsc(false);
  try {
    const origin = quickLookOrigin;
    const img = origin && genie ? await snapQuickLook().catch(() => null) : null;
    if (img) {
      const anim = await genie.zoom({ imgPath: img, windowRect: quickLookWindowRect(), iconRect: origin, direction: 'close' });
      await anim.ready; // 动画第一帧已经盖在窗口上，再藏窗口
      w.hide();
      await anim.done;
    } else {
      w.webContents.send('quicklook-close-anim');
      await new Promise((r) => setTimeout(r, 150));
      w.hide();
    }
  } finally {
    lastQuickLookPath = '';
    quickLookBusy = false;
  }
}

// 只读文件头拿图片尺寸（PNG/GIF/BMP/WebP/JPEG，JPEG 还看 EXIF 方向），大图也是瞬间；认不出的格式再整张解码
function imageSizeQuick(p) {
  let buf;
  try {
    const fd = fs.openSync(p, 'r');
    try { buf = Buffer.alloc(512 * 1024); buf = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)); } finally { fs.closeSync(fd); }
  } catch { return null; }
  try {
    if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    if (buf.length > 26 && buf.toString('ascii', 0, 2) === 'BM') return { w: buf.readInt32LE(18), h: Math.abs(buf.readInt32LE(22)) };
    if (buf.length > 30 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const k = buf.toString('ascii', 12, 16);
      if (k === 'VP8 ') return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
      if (k === 'VP8L') { const b = buf.readUInt32LE(21); return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 }; }
      if (k === 'VP8X') return { w: buf.readUIntLE(24, 3) + 1, h: buf.readUIntLE(27, 3) + 1 };
    }
    if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2, orient = 1;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        const len = buf.readUInt16BE(i + 2);
        if (m === 0xe1 && buf.toString('ascii', i + 4, i + 8) === 'Exif') {
          const t = i + 10; const le = buf.toString('ascii', t, t + 2) === 'II';
          const r16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
          const r32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
          const ifd = t + r32(t + 4); const n = r16(ifd);
          for (let k = 0; k < n; k++) { const e = ifd + 2 + k * 12; if (e + 10 > buf.length) break; if (r16(e) === 0x0112) { orient = r16(e + 8); break; } }
        }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
          return orient >= 5 && orient <= 8 ? { w: h, h: w } : { w, h }; // 竖拍的照片：浏览器会按方向转过来显示
        }
        i += 2 + len;
      }
    }
  } catch { }
  try { const sz = nativeImage.createFromPath(p).getSize(); if (sz.width && sz.height) return { w: sz.width, h: sz.height }; } catch { }
  return null;
}
// 快速查看窗口大小：图片按比例（和 macOS 一样图片铺满，四周没有黑边）；其他文件用默认大小
function quickLookBoundsFor(payload) {
  const d = screen.getPrimaryDisplay();
  const { x, y, width, height } = d.bounds;
  const defW = Math.min(920, Math.round(width * 0.72)), defH = Math.min(680, Math.round(height * 0.76));
  let w = defW, h = defH;
  if (payload && payload.kind === 'image') {
    const sz = imageSizeQuick(payload.path || '');
    if (sz && sz.w > 0 && sz.h > 0) {
      const sf = d.scaleFactor || 1;
      const maxCW = Math.round(width * 0.72) - QL_PAD * 2, maxCH = Math.round(height * 0.76) - QL_PAD * 2 - 42;
      let cw = sz.w / sf, ch = sz.h / sf; // 小图按实际像素显示，不放大
      const k = Math.min(1, maxCW / cw, maxCH / ch);
      cw *= k; ch *= k;
      const minCW = 380, minCH = 200; // 标题栏放得下按钮；太扁的图上下留一点
      w = Math.round(Math.max(minCW, cw)) + QL_PAD * 2;
      h = Math.round(Math.max(minCH, ch)) + QL_PAD * 2 + 42;
    }
  }
  return { x: Math.round(x + (width - w) / 2), y: Math.round(y + (height - h) / 2), width: w, height: h };
}

async function showQuickLook(filePath, toggleIfSame = false, origin = null) {
  const w = windows.quickLook;
  if (!w || w.isDestroyed() || !filePath || quickLookBusy) return;
  if (toggleIfSame && w.isVisible() && lastQuickLookPath === filePath) {
    closeQuickLook();
    return;
  }
  const payload = win32.buildQuickLookPayload(filePath);
  if (!payload.ok) return;
  lastQuickLookPath = filePath;
  const wasVisible = w.isVisible();
  quickLookOrigin = originToDip(origin) || (wasVisible ? quickLookOrigin : null);
  const zoomIn = !wasVisible && quickLookOrigin && genie;
  try { w.setBounds(quickLookBoundsFor({ ...payload, path: filePath })); } catch { }
  w.webContents.send('quicklook-data', { ...payload, silentOpen: Boolean(zoomIn) });
  setQuickLookEsc(true);
  // 开着的时候在资源管理器 / 桌面上点别的文件：预览跟着换（不抢焦点，方向键还能在资源管理器里接着选）
  win32.setQuickLookFollow(true, filePath, (p, o) => {
    if (!windows.quickLook || windows.quickLook.isDestroyed() || !windows.quickLook.isVisible()) return;
    showQuickLook(p, false, o);
  });
  if (wasVisible) return;
  if (!zoomIn) {
    w.show();
    w.focus();
    return;
  }
  quickLookBusy = true;
  try {
    // 先不透明度 0 显示出来让页面画好，截一张，再从图标位置放大到窗口位置，最后把真窗口亮出来
    w.setOpacity(0);
    w.show();
    w.focus();
    await new Promise((r) => setTimeout(r, 90));
    const img = await snapQuickLook().catch(() => null);
    if (img) {
      const anim = await genie.zoom({ imgPath: img, windowRect: quickLookWindowRect(), iconRect: quickLookOrigin, direction: 'open' });
      await anim.done;
    }
  } finally {
    if (!w.isDestroyed()) w.setOpacity(1);
    quickLookBusy = false;
  }
}

// 远程排查：global.__mgQL(path, [l,t,r,b]) 打开快速查看
global.__mgQL = (p, o) => showQuickLook(p, false, o || null);
global.__mgQLClose = () => closeQuickLook();
global.__mgQLPath = () => lastQuickLookPath;

function toggleSpotlight() {
  if (!windows.spotlight || windows.spotlight.isDestroyed()) return;
  if (windows.spotlight.isVisible()) {
    windows.spotlight.hide();
  } else {
    // macOS：在鼠标所在的那块屏上打开（屏幕中间偏上；小屏/竖屏/高缩放自动防越界）
    try {
      const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const { x, y, width, height } = d.bounds;
      const spW = Math.min(748, Math.max(360, width - 16));
      const spH = Math.min(566, Math.max(320, height - MENUBAR_H - 20));
      const spY = Math.max(y + MENUBAR_H + 4, Math.min(y + height - spH - 6, Math.round(y + Math.max(96, height * 0.16)) - 26));
      windows.spotlight.setBounds({ x: Math.round(x + (width - spW) / 2), y: spY, width: spW, height: spH });
    } catch { }
    windows.spotlight.show();
    windows.spotlight.focus();
    windows.spotlight.webContents.send('spotlight-focus');
  }
}

function createLaunchpadWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  // 和 macOS 一样铺满整个屏幕
  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver');
  win.on('blur', () => {
    if (!win.isDestroyed() && overlayBlurShouldHide(win)) win.hide();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'launchpad.html'));
  windows.launchpad = win;
  // 启动台不管怎么关（点空白、Esc、打开了应用、失焦）都让 Dock 复原
  win.on('hide', () => {
    if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('dock-pointer-out');
    // 鼠标还停在 Dock 上：马上让 Dock 重新接住它（不然要等鼠标动了才行）
    setTimeout(() => syncDockPointer(true), 30);
  });
}

function createStageManagerWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, height } = display.bounds;

  const win = new BrowserWindow({
    x,
    y: y + 48,
    width: 268,
    height: Math.max(400, height - 160),
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    focusable: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'floating');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.loadFile(path.join(__dirname, 'renderer', 'stage-manager.html'));
  windows.stageManager = win;
}

// ── 桌面小组件（macOS 27 桌面小组件）：铺满主屏的透明窗口，只有小组件和编辑面板接鼠标；
//    平时压在所有应用窗口后面（bridge z-bottom），点「编辑小组件…」时临时浮到最前面并显示小组件库 ──
let widgetsEditing = false;
let widgetsDesktopState = { desktop: true, cpu: null };
let widgetsZTimer = null;
let widgetsCpuPrev = null;
let widgetsCpuTick = 0;
let widgetsFramed = false;

// 铺满整块主屏的层（小组件、启动台、调度中心）：Windows 建窗口时任务栏还在，会把它们压成「屏幕高度减任务栏」，
// 底下空出一条（编辑小组件时底下那条没变暗、启动台底下露一截）。定时对一下，和屏幕不一样就拉回去
function fitFullWindows() {
  const b = screen.getPrimaryDisplay().bounds;
  for (const k of ['widgets', 'launchpad', 'missionControl']) {
    const w = windows[k];
    if (!w || w.isDestroyed()) continue;
    const c = w.getBounds();
    if (c.x !== b.x || c.y !== b.y || c.width !== b.width || c.height !== b.height) {
      w.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
      diag.log('full-refit', { k, from: [c.x, c.y, c.width, c.height], to: [b.width, b.height] });
    }
  }
}

function widgetsWin() {
  const w = windows.widgets;
  return w && !w.isDestroyed() ? w : null;
}

// 把小组件窗口压回桌面层（稍等一下，等 Windows 把点到的窗口提到前面以后再压）
function widgetsToBottom(delay = 40) {
  clearTimeout(widgetsZTimer);
  widgetsZTimer = setTimeout(() => {
    const w = widgetsWin();
    if (!w || widgetsEditing || !w.isVisible()) return;
    const hwnd = getWinHwnd(w);
    if (hwnd && typeof win32.zBottom === 'function') win32.zBottom(hwnd);
  }, delay);
}

function setWidgetsEditing(on) {
  const w = widgetsWin();
  widgetsEditing = Boolean(on);
  if (!w) return;
  if (widgetsEditing) {
    fitFullWindows();
    if (!w.isVisible()) w.showInactive();
    w.setAlwaysOnTop(true, 'floating');
    w.setIgnoreMouseEvents(false);
    w.focus();
    // 菜单栏留在最上面（macOS 编辑小组件时菜单栏还在）
    if (windows.top && !windows.top.isDestroyed()) windows.top.moveTop();
  } else {
    w.setAlwaysOnTop(false);
    w.setIgnoreMouseEvents(true, { forward: true });
    widgetsToBottom(10);
  }
}

// 从设置 / 托盘 / 主进程任何地方打开「编辑小组件」
function openWidgetsEditor() {
  if (!store) return;
  if (!store.getState().settings.widgetsEnabled) {
    store.updateSettings({ widgetsEnabled: true });
    syncOptionalOverlays();
    broadcast('state-update', store.getState());
  }
  const w = widgetsWin();
  if (!w) return;
  if (windows.settings && !windows.settings.isDestroyed() && windows.settings.isVisible()) windows.settings.hide();
  setWidgetsEditing(true);
  w.webContents.send('widgets-edit');
}

// CPU 占用（Node 自己算，system-info 里没有）
function sampleCpuPercent() {
  const cpus = require('os').cpus() || [];
  let idle = 0;
  let total = 0;
  cpus.forEach((c) => {
    const t = c.times || {};
    idle += t.idle || 0;
    total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.irq || 0) + (t.idle || 0);
  });
  const prev = widgetsCpuPrev;
  widgetsCpuPrev = { idle, total };
  if (!prev || total <= prev.total) return null;
  return Math.max(0, Math.min(100, Math.round((1 - (idle - prev.idle) / (total - prev.total)) * 100)));
}

// 每轮系统轮询调用：桌面是不是在前台（决定小组件彩色还是单色）、Win+D 之后重新显示、CPU
function syncWidgetsDesktop(sysInfo) {
  const w = widgetsWin();
  if (!w || !store) return;
  const s = store.getState().settings || {};
  if (!s.widgetsEnabled) return;
  if (!w.__painted) return; // 还没画好：ready-to-show 时自己显示
  if (!w.isVisible() || w.isMinimized()) {
    // Win+D「显示桌面」会把它一起藏掉：重新显示，再压回底层
    w.showInactive();
    widgetsToBottom(60);
  }
  let desktop = widgetsDesktopState.desktop;
  if (sysInfo) {
    const hwnd = String(sysInfo.foregroundHwnd || '');
    const proc = String(sysInfo.foregroundProcess || '').toLowerCase();
    const title = String(sysInfo.foregroundTitle || '');
    if (!hwnd) {
      // 前台是 MacGlass 自己的窗口：小组件窗口算桌面，设置窗口算应用，其余（菜单栏、程序坞）维持原样
      const fw = BrowserWindow.getFocusedWindow();
      if (fw && fw === w) desktop = true;
      else if (fw && windows.settings && fw === windows.settings) desktop = false;
      // 应用窗口全都最小化了（或一个都没有）：和 macOS 一样算回到桌面，小组件恢复彩色
      else if (Array.isArray(mcWindowCache) && mcWindowCache.every((x) => x && x.isMinimized)) desktop = true;
    } else {
      desktop = proc === 'explorer' && (title === '' || title === 'Program Manager');
      // 「全部最小化」后 Windows 会把前台留在一个已经最小化的窗口上：这时也算回到桌面
      if (!desktop && (windowMinimized.get(hwnd) === true || (Array.isArray(mcWindowCache) && mcWindowCache.length && mcWindowCache.every((x) => x && x.isMinimized)))) desktop = true;
    }
  }
  if (widgetsEditing) desktop = true;
  widgetsCpuTick++;
  let cpu = widgetsDesktopState.cpu;
  if (widgetsCpuTick % 4 === 1) {
    const v = sampleCpuPercent();
    if (v != null) cpu = v;
  }
  if (desktop !== widgetsDesktopState.desktop || cpu !== widgetsDesktopState.cpu) {
    widgetsDesktopState = { desktop, cpu };
    w.webContents.send('widgets-desktop', widgetsDesktopState);
  }
}

function createWidgetsWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;

  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: false,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setIgnoreMouseEvents(true, { forward: true });
  // 页面画出第一帧以前不能显示：铺满整屏的透明窗口没画好时 Windows 拿深灰色填，开机那一下整个桌面闪一块灰（2026-12-05 录屏看到的）
  win.__painted = false;
  win.once('ready-to-show', () => {
    win.__painted = true;
    const s = (store && store.getState().settings) || {};
    if (s.widgetsEnabled && !win.isDestroyed() && !win.isVisible()) { win.showInactive(); widgetsToBottom(60); }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'widgets.html'));
  windows.widgets = win;

  // 点了小组件（窗口被激活）以后，立刻压回所有应用窗口后面
  win.on('focus', () => { if (!widgetsEditing) widgetsToBottom(40); });
  win.on('blur', () => {
    if (widgetsEditing) return;
    widgetsToBottom(20);
  });
  win.on('show', () => {
    // 去掉 Alt+Tab 里的这一项（工具窗口样式），只做一次
    if (!widgetsFramed) {
      const hwnd = getWinHwnd(win);
      if (hwnd) { widgetsFramed = true; win32.stripOverlayFrame(hwnd, false); }
    }
    if (!widgetsEditing) widgetsToBottom(60);
  });
  // 分辨率 / 缩放变了：继续铺满主屏
  const refit = () => {
    if (win.isDestroyed()) return;
    const b = screen.getPrimaryDisplay().bounds;
    win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
  };
  screen.on('display-metrics-changed', (_e, _d, changed) => {
    if (Array.isArray(changed) && changed.length && changed.every((c) => c === 'workArea')) return;
    refit();
  });
  screen.on('display-added', refit);
  screen.on('display-removed', refit);
}

let lastSysInfoCache = null;
const liveWindowMeta = new Map(); // hwnd -> { path, rect }：前台窗口最近的清晰快照（标题栏原生最小化时用）
const fgSnapAt = new Map(); // hwnd -> ts：右上角按钮按下预截时间戳，用于 0ms 直通原生最小化免攒批
// 进程名 -> { hwnd, path, rect }：每个应用最近一次在前台时的窗口快照。窗口收进托盘后也留着（liveWindowMeta 会被清掉），
// 从菜单栏右上角点它的图标时，窗口用神奇效果从图标里展开
const trayWinMeta = new Map();
// 存到磁盘：重启 MacGlass 后第一次点图标也有快照可用（窗口句柄还在、截图文件还在才会用上）
let trayWinMetaLoaded = false;
let trayWinMetaSaveTimer = null;
function trayWinMetaFile() { return path.join(app.getPath('userData'), 'tray-win-meta.json'); }
function loadTrayWinMeta() {
  if (trayWinMetaLoaded) return;
  trayWinMetaLoaded = true;
  try {
    const o = JSON.parse(fs.readFileSync(trayWinMetaFile(), 'utf8')) || {};
    for (const [k, v] of Object.entries(o)) if (v && v.hwnd && v.path && v.rect && !trayWinMeta.has(k)) trayWinMeta.set(k, v);
  } catch { }
}
function saveTrayWinMetaSoon() {
  if (trayWinMetaSaveTimer) return;
  trayWinMetaSaveTimer = setTimeout(() => {
    trayWinMetaSaveTimer = null;
    try {
      const f = trayWinMetaFile();
      fs.writeFileSync(f + '.tmp', JSON.stringify(Object.fromEntries(trayWinMeta)));
      fs.renameSync(f + '.tmp', f);
    } catch { }
  }, 5000);
}
// 矩形（DIP）有像样的一块落在某块屏上
function onSomeDisplay(r) {
  if (!r) return false;
  const w = r.right - r.left, h = r.bottom - r.top;
  if (w < 160 || h < 120) return false;
  return screen.getAllDisplays().some((d) => {
    const b = d.bounds;
    const ix = Math.min(r.right, b.x + b.width) - Math.max(r.left, b.x);
    const iy = Math.min(r.bottom, b.y + b.height) - Math.max(r.top, b.y);
    return ix > 120 && iy > 90;
  });
}
function procKey(name) { return String(name || '').toLowerCase().replace(/\.exe$/, ''); }
// 进程名 -> true/false：左键点它的托盘图标会不会把它的窗口带到前台（第一次点时看一眼记下来）。
// 左键只弹小面板、什么都不开的应用（Realtek）不能播展开动画，不然动画放完什么都没出来
let trayLeftLearned = null;
function trayLeftFile() { return path.join(app.getPath('userData'), 'tray-left-learned.json'); }
function trayLeft() {
  if (!trayLeftLearned) {
    try { trayLeftLearned = JSON.parse(fs.readFileSync(trayLeftFile(), 'utf8')) || {}; } catch { trayLeftLearned = {}; }
  }
  return trayLeftLearned;
}
function learnTrayLeft(proc, exePath) {
  const dir = safeAppDir(exePath);
  const check = (final) => {
    const si = lastSysInfoCache || {};
    const r = si.fgRect || {};
    // 点托盘图标时，应用托盘背后的隐藏小窗口会短暂拿到前台：要真正打开了一个像样的窗口才算
    const real = (r.right - r.left) >= 200 && (r.bottom - r.top) >= 150;
    const fgMatch = procKey(si.foregroundProcess) === proc || (dir && safeAppDir(si.fgExePath || ((mcWindowCache || []).find((w) => w && String(w.hwnd) === String(si.foregroundHwnd)) || {}).exePath) === dir);
    // 记过「不会」的以后每次点还会再看：哪次真打开了窗口就改成「会」（第一次可能是冷启动太慢）；「会」不再改回去
    if (fgMatch && real) { trayLeft()[proc] = true; } else if (final && trayLeft()[proc] === undefined) { trayLeft()[proc] = false; } else return;
    try { fs.writeFileSync(trayLeftFile(), JSON.stringify(trayLeftLearned)); } catch { }
  };
  setTimeout(() => { if (trayLeft()[proc] !== true) check(false); }, 900);
  setTimeout(() => { if (trayLeft()[proc] !== true) check(true); }, 2000);
}
const windowMinimized = new Map(); // hwnd -> 最近一次列表里是否最小化
// 程序坞给没有截图的最小化窗口补画面：每个窗口只试一次；补的那一下（屏幕外还原 ~0.3 秒）窗口列表照样当它是最小化的
const minSnapTried = new Set();
const minSnapping = new Set();
let minSnapQueue = Promise.resolve();
function requestMinSnap(arg) {
  const key = typeof arg === 'object' && arg ? String(arg.hwnd || '') : String(arg || '');
  const badPath = typeof arg === 'object' && arg ? String(arg.bad || '') : '';
  const badNorm = badPath ? path.normalize(badPath).toLowerCase() : '';
  const tryKey = badNorm ? `${key}|force` : key;
  if (!key || minSnapTried.has(tryKey) || process.platform !== 'win32') return;
  minSnapTried.add(tryKey);
  minSnapQueue = minSnapQueue.then(async () => {
    if (windowMinimized.get(key) !== true) return; // 已经被用户还原了
    // 优先复用本机磁盘已有的高清 genie 实景快照；若该路径已被前端判定为全黑图（如 PrintWindow 黑图 win-*.jpg），绝不重复回传，直接走屏幕外 DWM 真截屏！
    const cachedWin = Array.isArray(mcWindowCache) ? mcWindowCache.find((w) => w && String(w.hwnd) === key) : null;
    const diskThumb = resolveWindowThumbPath(cachedWin || { hwnd: key });
    const isRejected = diskThumb && ((badNorm && path.normalize(diskThumb).toLowerCase() === badNorm) || (badNorm && /\\win-\d+\.jpg$/i.test(diskThumb)));
    if (diskThumb && !isRejected) {
      if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('min-snap-done', { hwnd: key, path: diskThumb });
      return;
    }
    minSnapping.add(key);
    let r = null;
    try { r = await win32.snapMinimized(key); } finally { setTimeout(() => minSnapping.delete(key), 400); }
    diag.log('min-snap', { ok: Boolean(r && r.ok), reason: r && r.reason });
    if (r && r.ok && r.path) {
      if (cachedWin) cachedWin.thumbPath = r.path;
      if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('min-snap-done', { hwnd: key, path: r.path });
      // 同步回填台前调度侧栏中暂缺实景图的卡片
      if (stage.on && stage.sets.length) {
        let updatedStage = false;
        for (const st of stage.sets) {
          if (!st.hwnds.includes(key)) continue;
          if (!st.snap || !st.snap.path || (badNorm && path.normalize(st.snap.path).toLowerCase() === badNorm)) {
            st.snap = { path: r.path, rect: (st.snap && st.snap.rect) || null, t: Date.now() };
            updatedStage = true;
          }
          if (!Array.isArray(st.thumbs) || !st.thumbs.length) {
            st.thumbs = [r.path];
            updatedStage = true;
          }
          if (updatedStage) st.v = Date.now();
        }
        if (updatedStage) pushStage();
      }
    }
  }).catch(() => { });
}
let genie = null; // 神奇效果调度（services/genie-controller.js）

function createGenieWindow(display = screen.getPrimaryDisplay(), key = 'genie') {
  const { x, y, width, height } = display.bounds;

  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    frame: false,
    titleBarStyle: 'hidden',
    transparent: true,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver', 4);
  win.setIgnoreMouseEvents(true);
  win.loadFile(path.join(__dirname, 'renderer', 'genie.html'));
  windows[key] = win;
  // 一开始就显示出来、停在屏幕外，播动画时只挪位置（见 genie-controller 的 park）
  win.webContents.once('did-finish-load', () => { if (genie) genie.park(); });
}

function createSwitcherWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  // 四周留阴影的位置（switcher.html body padding 4 26 36）：HUD 还在原来的地方
  const swW = Math.min(width - 80, 1600) + 52;
  const swH = 240 + 40;

  const win = new BrowserWindow({
    x: x + Math.round((width - swW) / 2),
    y: y + Math.round((height - 240) / 2) - 4,
    width: swW,
    height: swH,
    frame: false,
    titleBarStyle: 'hidden',
    transparent: true,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver', 3);
  win.on('blur', () => win.hide());
  win.loadFile(path.join(__dirname, 'renderer', 'switcher.html'));
  windows.switcher = win;
}

// 最近用过的窗口（新的在前）。⌘Tab 按这个排：快速按一下 = 回到上一个窗口，和 macOS / Windows 一样。
// 以前只按「谁在前台」+ 窗口列表的顺序：列表是缓存的，刚切完前台标记还是旧的，连按两下会跑到第三个窗口去
const fgMru = [];
function noteFgMru(h) {
  h = String(h || '');
  if (!h || fgMru[0] === h) return;
  const i = fgMru.indexOf(h);
  if (i > 0) fgMru.splice(i, 1);
  fgMru.unshift(h);
  if (fgMru.length > 64) fgMru.length = 64;
}
async function switcherApps() {
  const wins = await win32.listWindows();
  const rankOf = (w) => { const i = fgMru.indexOf(String(w.hwnd)); return i < 0 ? 1e6 : i; };
  const map = new Map();
  (wins || []).forEach((w, zi) => {
    const key = (w.processName || '').toLowerCase();
    if (!key) return;
    const r = rankOf(w);
    const cur = map.get(key);
    if (!cur || r < cur.r || (r === cur.r && w.isForeground && !cur.w.isForeground)) map.set(key, { w, r, zi: cur ? Math.min(cur.zi, zi) : zi });
  });
  // 用过的按先后；没记过的（MacGlass 启动前就开着的）排后面，按窗口叠放顺序
  return Array.from(map.values()).sort((a, b) => a.r - b.r || (b.w.isForeground ? 1 : 0) - (a.w.isForeground ? 1 : 0) || a.zi - b.zi).map((x) => x.w);
}

// ⌘Tab（Alt+Tab）：键盘钩子把按键交给这里（Windows 自带的 Alt+Tab 不出来）。
// 切换器不抢焦点（showInactive）：取消时前台还是原来的应用，松开 Alt 直接切过去。
// 快速按一下就松开（列表还没出来）：不闪 HUD，直接切到上一个应用，和 macOS 一样
let swOpening = null; // { steps, end }
let swReadyTimer = null;
function onSwitcherKey(action) {
  win32.macKeysSend('sw-ack'); // 先回话：主进程活着，钩子不用交给 Windows
  const w = windows.switcher;
  if (!w || w.isDestroyed()) return;
  if (action === 'switcher-next' || action === 'switcher-prev') {
    const d = action === 'switcher-next' ? 1 : -1;
    if (swOpening) { swOpening.steps += d; return; }
    if (w.isVisible()) { w.webContents.send('switcher-cmd', { cmd: 'step', d }); return; }
    const st = swOpening = { steps: d, end: '' };
    userActedAt = Date.now();
    switcherApps().then((apps) => {
      swOpening = null;
      if (st.end === 'cancel' || !apps.length || w.isDestroyed()) return;
      const n = apps.length;
      // 列表第一个就是现在前台的应用：按一下到第二个；前台是桌面 / MacGlass 自己的窗口（不在列表里）：按一下到第一个
      const si = lastSysInfoCache;
      const fgProc = si && !si.ownForeground && !si.fgSelf ? String(si.foregroundProcess || '').toLowerCase() : '';
      const curFirst = Boolean(fgProc && String(apps[0].processName || '').toLowerCase() === fgProc);
      const steps = curFirst || st.steps < 0 ? st.steps : st.steps - 1;
      const idx = (((steps >= 0 ? steps : n + steps) % n) + n) % n;
      if (st.end === 'commit') { userActedAt = Date.now(); noteFgMru(apps[idx].hwnd); win32.focusWindow(apps[idx].hwnd).catch(() => { }); return; }
      fitSwitcherToCursorDisplay();
      w.webContents.send('switcher-open', { apps, selected: idx, ready: true });
      clearTimeout(swReadyTimer);
      swReadyTimer = setTimeout(() => { if (!w.isDestroyed() && !w.isVisible()) w.showInactive(); }, 120); // 页面没回话也照样显示
    }, () => { swOpening = null; });
    return;
  }
  const cmd = action === 'switcher-commit' ? 'commit' : action === 'switcher-cancel' ? 'cancel' : action === 'switcher-quit' ? 'quit' : '';
  if (!cmd) return;
  if (swOpening) { if (cmd !== 'quit') swOpening.end = cmd; return; }
  if (cmd === 'commit') userActedAt = Date.now();
  if (w.isVisible()) w.webContents.send('switcher-cmd', { cmd });
}

function fitSwitcherToCursorDisplay() {
  const w = windows.switcher;
  if (!w || w.isDestroyed()) return;
  try {
    const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const { x, y, width, height } = d.bounds;
    const swW = Math.min(Math.max(320, width - 24), 1600 + 52);
    const swH = Math.min(280, Math.max(180, height - MENUBAR_H - 24));
    w.setBounds({ x: x + Math.round((width - swW) / 2), y: y + Math.round((height - swH) / 2), width: swW, height: swH });
  } catch { }
}

async function toggleSwitcher() {
  if (!windows.switcher || windows.switcher.isDestroyed()) return;
  if (windows.switcher.isVisible()) {
    windows.switcher.webContents.send('switcher-open', { stepOnly: true });
    return;
  }
  fitSwitcherToCursorDisplay();
  const apps = await switcherApps();
  windows.switcher.show();
  windows.switcher.focus();
  windows.switcher.webContents.send('switcher-open', { apps });
}

// ---------- 被系统服务守护的应用 ----------
function psRun(cmd, timeout = 10000) {
  return new Promise((resolve) => {
    try {
      require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${cmd}`],
        { windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 }, (e, o) => { try { resolve(JSON.parse(String(o || '').trim() || 'null')); } catch { resolve(null); } });
    } catch { resolve(null); }
  });
}
// PowerShell 单引号字符串：' 和弯引号 ‘ ’ ‚ ‛ 都是引号（文件名「Tom’s Tool.lnk」以前会把字符串截断，后半截被当命令执行）。每个都写两遍就是它自己
const psq = (v) => `'${String(v).replace(/['\u2018\u2019\u201A\u201B]/g, (c) => c + c)}'`;
// root 目录下：t0 之后新起来的进程 + 正在运行、程序也在这个目录下的系统服务。两样都有 = 被服务拉起来了
async function findGuardian(root, t0) {
  if (!root || String(root).length < 4) return null;
  const j = await psRun(`$r=${psq(root)}; `
    + `$p=@(Get-CimInstance Win32_Process | ? { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($r, [StringComparison]::OrdinalIgnoreCase) } | % { [int64](($_.CreationDate.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds) }); `
    + `$s=@(Get-CimInstance Win32_Service | ? { $_.State -eq 'Running' -and $_.PathName -and $_.PathName.Replace('"','').TrimStart().StartsWith($r, [StringComparison]::OrdinalIgnoreCase) } | % { $_.Name }); `
    + `ConvertTo-Json -Compress @{ p = $p; s = $s }`);
  if (!j) return null;
  const born = [].concat(j.p || []).filter((t) => Number(t) >= t0 - 300);
  const services = [].concat(j.s || []).map(String).filter((n) => /^[\w .\-]{1,80}$/.test(n));
  return born.length && services.length ? { services, root } : null;
}
// 彻底退出：停掉它的系统服务、结束这个目录下的进程（要管理员权限，Windows 弹一次确认；用户点「否」就什么都不做）
async function stopGuardService(services, root) {
  services = [].concat(services || []).map(String).filter((n) => /^[\w .\-]{1,80}$/.test(n));
  if (!services.length || !root || String(root).length < 4) return { ok: false };
  const inner = `Stop-Service -Name ${services.map(psq).join(',')} -Force -ErrorAction SilentlyContinue; `
    + `Get-CimInstance Win32_Process | ? { $_.ExecutablePath -and $_.ExecutablePath.StartsWith(${psq(root)}, [StringComparison]::OrdinalIgnoreCase) } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
  const enc = Buffer.from(inner, 'utf16le').toString('base64');
  const r = await psRun(`try { $p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-EncodedCommand','${enc}'; ConvertTo-Json -Compress @{ ok = $true } } catch { ConvertTo-Json -Compress @{ ok = $false; denied = $true } }`, 120000);
  try { diag.log('guard-stop', { services, r }); } catch { }
  setTimeout(() => { try { win32.trayPrune(); } catch { } }, 600);
  return r || { ok: false };
}

function createForceQuitWindow() {
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  const fqW = 390;
  const fqH = 420;

  const win = new BrowserWindow({
    x: x + Math.round((width - fqW) / 2),
    y: y + Math.round((height - fqH) / 2) - 40,
    width: fqW,
    height: fqH,
    frame: false,
    titleBarStyle: 'hidden',
    transparent: true,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'screen-saver', 3);
  win.loadFile(path.join(__dirname, 'renderer', 'force-quit.html'));
  windows.forceQuit = win;
}

function toggleForceQuit() {
  if (!windows.forceQuit || windows.forceQuit.isDestroyed()) return;
  if (windows.forceQuit.isVisible()) {
    windows.forceQuit.hide();
  } else {
    try {
      const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      windows.forceQuit.setBounds(fitWindowRect(d, 390, 420, 12, 12, 32));
    } catch { }
    windows.forceQuit.show();
    windows.forceQuit.focus();
    windows.forceQuit.webContents.send('force-quit-open');
  }
}

// 固定大小的窗口（设置、反馈）放进这块屏：小屏 / 高缩放（1366×768 的 125% 只有 614 高）时
// 标题栏不能钻到菜单栏底下、底部不压程序坞；放不下就把高度收小（页面内容自己滚动）。
// padTop / padBottom：页面四周给阴影留的透明边（窗口比看得见的内容大这么多）
function fitWindowRect(d, W, H, padTop, padBottom, lift = 16) {
  const wa = d.workArea || d.bounds;
  const minY = d.bounds.y + 26 - padTop; // 内容上沿在菜单栏下面
  const maxBottom = wa.y + wa.height + padBottom; // 内容下沿不压程序坞（阴影可以）
  const h = Math.max(320, Math.min(H, maxBottom - minY));
  let y = d.bounds.y + Math.round((d.bounds.height - h) / 2) - lift;
  y = Math.max(minY, Math.min(y, maxBottom - h));
  const w = Math.min(W, d.bounds.width);
  const x = d.bounds.x + Math.round((d.bounds.width - w) / 2);
  return { x, y, width: w, height: h };
}

function createSettingsWindow() {
  const display = screen.getPrimaryDisplay();
  // 内容 736×496，四周留阴影的地方：左右 28、上 18、下 38（renderer/settings.html 的 body padding）
  const stW = 736 + 56;
  const stH = 496 + 56;

  const fit = fitWindowRect(display, stW, stH, 18, 38);
  const win = new BrowserWindow({
    ...fit,
    title: '',
    frame: false,
    titleBarStyle: 'hidden',
    transparent: true,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  win.setAlwaysOnTop(true, 'floating');
  // 关掉（Alt+F4、⌘W、页面里 window.close）只是藏起来：窗口销毁了，冲突提示、更新进度这些就没地方显示了，下次打开还要重新加载
  // Windows 注销 / 关机、app 正在退出：放行，不能挡住关机
  let endingSession = false;
  win.on('session-end', () => { endingSession = true; });
  app.once('before-quit', () => { endingSession = true; });
  win.on('close', (e) => {
    if (isQuitting || endingSession) return;
    e.preventDefault();
    win.hide();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  windows.settings = win;
}

// ---------- 用户反馈（设置「退出和问题反馈」、苹果菜单「反馈问题…」）：文字 + 图片 / 视频 + 可选诊断信息 ----------
// 有上传账号（阿宁自己的版本）：传到服务器 <机器>/feedback-<时间>/；公开版：在桌面放一个反馈文件夹，让用户发给开发者
const FB_IMG = /\.(png|jpe?g|gif|webp|bmp|heic)$/i;
const FB_VID = /\.(mp4|mov|m4v|webm|mkv|avi|wmv)$/i;
const FB_LIMIT = { files: 9, img: 20 * 1024 * 1024, vid: 400 * 1024 * 1024, total: 600 * 1024 * 1024 };
const FB_PART = Math.floor(7.5 * 1024 * 1024); // 服务器一次最多收 8 MB 左右：大文件按 7.5 MB 一段分开传
function fbFileInfo(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return null;
    const kind = FB_IMG.test(p) ? 'image' : FB_VID.test(p) ? 'video' : '';
    if (!kind) return { path: p, name: path.basename(p), size: st.size, kind: '', error: '只能附图片或视频' };
    const max = kind === 'image' ? FB_LIMIT.img : FB_LIMIT.vid;
    return { path: p, name: path.basename(p), size: st.size, kind, error: st.size > max ? `太大了（${kind === 'image' ? '图片' : '视频'}最大 ${Math.round(max / 1048576)} MB）` : '' };
  } catch { return null; }
}
function openFeedback() {
  if (windows.feedback && !windows.feedback.isDestroyed()) { windows.feedback.show(); windows.feedback.focus(); return; }
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const W = 536 + 56, H = 596 + 56; // 内容 536×596 + 阴影留边（feedback.html 的 body padding）
  const win = new BrowserWindow({
    ...fitWindowRect(d, W, H, 18, 38, 20),
    title: '反馈', frame: false, titleBarStyle: 'hidden', transparent: true, roundedCorners: false, thickFrame: false, resizable: false, movable: true,
    skipTaskbar: false, alwaysOnTop: true, show: false, hasShadow: false, backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setAlwaysOnTop(true, 'floating');
  win.on('closed', () => { if (windows.feedback === win) windows.feedback = null; });
  win.loadFile(path.join(__dirname, 'renderer', 'feedback.html'));
  win.once('ready-to-show', () => { win.show(); win.focus(); });
  windows.feedback = win;
}
async function sendFeedback(sender, data) {
  const files = (Array.isArray(data && data.files) ? data.files : []).map(fbFileInfo).filter((f) => f && !f.error).slice(0, FB_LIMIT.files);
  const total = files.reduce((a, f) => a + f.size, 0);
  if (total > FB_LIMIT.total) return { ok: false, error: `附件加起来太大了（最多 ${Math.round(FB_LIMIT.total / 1048576)} MB）` };
  const d = new Date(); const z = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
  const meta = {
    at: d.toISOString(), version: app.getVersion(), os: require('os').release(), machine: diag.machineId(),
    type: String((data && data.type) || 'problem'), text: String((data && data.text) || '').slice(0, 20000), contact: String((data && data.contact) || '').slice(0, 200),
    files: files.map((f, i) => ({ name: `${i + 1}-${f.name}`, size: f.size, kind: f.kind, parts: Math.max(1, Math.ceil(f.size / FB_PART)) })),
  };
  let report = null;
  if (data && data.diag) { try { report = await diag.report({ ...diagCtx(), captureStrips }, { icons: false, screens: false }); } catch { } }
  const progress = (done) => { try { if (!sender.isDestroyed()) sender.send('feedback-progress', { done, total: total || 1 }); } catch { } };
  if (diag.enabled()) {
    const dir = `feedback-${stamp}`;
    let code = await diag.putText(`${dir}/feedback.json`, JSON.stringify(meta, null, 2));
    if (!(code >= 200 && code < 300)) return { ok: false, error: `发不出去（服务器返回 ${code || '无响应'}），检查一下网络` };
    if (report) await diag.putText(`${dir}/diagnostics.json`, JSON.stringify(report));
    // 有分段的：附一份怎么合回去的说明
    if (meta.files.some((f) => f.parts > 1)) {
      const lines = ['大文件分成了几段（服务器一次最多收 8 MB 左右），按顺序拼起来就是原文件：', ''];
      for (const f of meta.files.filter((x) => x.parts > 1)) {
        const parts = Array.from({ length: f.parts }, (_, j) => `"${f.name}.part${String(j + 1).padStart(3, '0')}"`);
        lines.push(`Mac：cat ${parts.join(' ')} > "${f.name}"`, `Windows：copy /b ${parts.join('+')} "${f.name}"`, '');
      }
      await diag.putText(`${dir}/合并大文件.txt`, lines.join('\n'));
    }
    let base = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const nm = `${dir}/${i + 1}-${f.name}`;
      const parts = Math.max(1, Math.ceil(f.size / FB_PART));
      for (let j = 0; j < parts; j++) {
        const range = parts > 1 ? { start: j * FB_PART, end: Math.min(f.size, (j + 1) * FB_PART) - 1 } : null;
        const off = base + (range ? range.start : 0);
        // 一段没传上去就再试两次（网络抖一下不至于整个重来）
        for (let t = 0; t < 3; t++) {
          code = await diag.putFile(parts > 1 ? `${nm}.part${String(j + 1).padStart(3, '0')}` : nm, f.path, (n) => progress(off + n), range);
          if (code >= 200 && code < 300) break;
        }
        if (!(code >= 200 && code < 300)) return { ok: false, error: `「${f.name}」没传上去（${code === 413 ? '文件太大' : code || '网络断了'}），再试一次` };
      }
      base += f.size;
      progress(base);
    }
    diag.log('feedback-sent', { files: files.length, mb: Math.round(total / 1048576) });
    return { ok: true, how: 'uploaded' };
  }
  // 公开版：放到桌面
  const out = path.join(app.getPath('desktop'), `MacGlass反馈-${stamp}`);
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'feedback.json'), JSON.stringify(meta, null, 2));
  if (report) fs.writeFileSync(path.join(out, 'diagnostics.json'), JSON.stringify(report));
  let base = 0;
  for (let i = 0; i < files.length; i++) { fs.copyFileSync(files[i].path, path.join(out, `${i + 1}-${files[i].name}`)); base += files[i].size; progress(base); }
  try { shell.showItemInFolder(path.join(out, 'feedback.json')); } catch { }
  return { ok: true, how: 'saved', path: out };
}

function openSettings(pane = 'general') {
  if (isQuitting) return;
  // 设置窗口没了（页面崩溃收不回来、被意外关掉）：重新建一个，加载完再打开（以前直接什么都不做，设置再也打不开）
  if (!windows.settings || windows.settings.isDestroyed()) {
    createSettingsWindow();
    const w = windows.settings;
    if (w && !w.isDestroyed()) w.webContents.once('did-finish-load', () => { if (!w.isDestroyed()) openSettings(pane); });
    return;
  }
  // 拔掉副屏或改过分辨率时：如果设置窗跑出所有屏幕外或超宽超高，自动收回到主屏可视区内
  try {
    const b = windows.settings.getBounds();
    const onAny = screen.getAllDisplays().some((d) => b.x + b.width > d.bounds.x + 40 && b.x < d.bounds.x + d.bounds.width - 40 && b.y + b.height > d.bounds.y + 40 && b.y < d.bounds.y + d.bounds.height - 40);
    const prim = screen.getPrimaryDisplay();
    if (!onAny || b.width > prim.bounds.width || b.height > prim.bounds.height) {
      windows.settings.setBounds(fitWindowRect(prim, 736 + 56, 496 + 56, 18, 38));
    }
  } catch { }
  windows.settings.show();
  windows.settings.focus();
  windows.settings.webContents.send('settings-open', pane);
}

function toggleLaunchpad() {
  if (!windows.launchpad || windows.launchpad.isDestroyed()) return;
  if (lpWarming) { lpWarmPending = !lpWarmPending; return; } // 开机预热这一下还没收完：收完马上打开（按了两下就抵消）
  if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('dock-pointer-out'); setTimeout(() => syncDockPointer(true), 30);
  if (windows.launchpad.isVisible()) {
    // 和点空白处一样：页面里放完 macOS 的缩小淡出再收起；页面没反应（卡住了）就直接收
    const lp = windows.launchpad;
    lp.webContents.send('launchpad-close');
    clearTimeout(toggleLaunchpad.fallback);
    toggleLaunchpad.fallback = setTimeout(() => { if (!lp.isDestroyed() && lp.isVisible()) lp.hide(); }, 700);
  } else {
    clearTimeout(toggleLaunchpad.fallback);
    // 显示器分辨率可能变过：每次打开都铺满主屏
    const b = screen.getPrimaryDisplay().bounds;
    windows.launchpad.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
    windows.launchpad.show();
    windows.launchpad.focus();
    windows.launchpad.webContents.send('launchpad-focus');
    refreshInstalledApps(60 * 1000); // 打开启动台时清单旧了就在后台重读：刚装的软件马上能看到、能搜到
  }
}

// ---------- 调度中心（Mission Control）：所有窗口不重叠地平铺开，点哪个就去哪个（renderer/mission-control.*） ----------
// F3 / Ctrl+Alt+Up / 菜单栏「调度中心」/ 左上角热角都走 toggleMissionControl；mode 'app' 只看前台应用的窗口（App Exposé）
let mcWindowCache = []; // refreshWindowList 最近一次的窗口列表（Dock 用的那份），打开时不用再等一轮枚举
let mcSeq = 0;
let mcBusy = false;
let mcHideTimer = null;
let mcReadyWaiter = null;

function createMissionControlWindow() {
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;
  const win = new BrowserWindow({
    x,
    y,
    width,
    height,
    title: '',
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    autoHideMenuBar: true,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.on('blur', () => {
    if (!win.isDestroyed() && win.isVisible() && overlayBlurShouldHide(win)) win.hide();
  });
  win.on('hide', () => {
    mcLiveHide();
    clearTimeout(mcHideTimer);
    if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('dock-pointer-out'); setTimeout(() => syncDockPointer(true), 30);
  });
  win.loadFile(path.join(__dirname, 'renderer', 'mission-control.html'));
  windows.missionControl = win;
}

// 物理像素的屏幕矩形 -> 相对主屏左上角的 DIP（混合 DPI 多屏时用系统换算）
function mcToDip(r) {
  if (!r) return null;
  const b = screen.getPrimaryDisplay().bounds;
  let d = null;
  try {
    if (process.platform === 'win32' && typeof screen.screenToDipRect === 'function') {
      const q = screen.screenToDipRect(null, { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top });
      d = { left: q.x, top: q.y, right: q.x + q.width, bottom: q.y + q.height };
    }
  } catch { d = null; }
  if (!d) {
    const sf = getPrimaryScale();
    d = { left: r.left / sf, top: r.top / sf, right: r.right / sf, bottom: r.bottom / sf };
  }
  return { left: Math.round(d.left - b.x), top: Math.round(d.top - b.y), right: Math.round(d.right - b.x), bottom: Math.round(d.bottom - b.y) };
}

// 调度中心里截不到画面的窗口：用系统实时缩略图盖在卡片上（见 win32-bridge-livethumb.cs）
const mcLiveSnaps = new Map(); // hwnd -> 从实时画面取下来的图（下次打开先用它）
let mcLiveOn = false;
function onLiveThumbEvent(m) {
  if (!m) return;
  if (m.event === 'live-snap' && m.hwnd && m.path) {
    mcLiveSnaps.set(String(m.hwnd), m.path);
    const win = windows.missionControl;
    if (win && !win.isDestroyed() && win.isVisible()) {
      win.webContents.send('mission-control-show', { type: 'update', seq: mcSeq, stamp: Date.now(), thumbs: [{ hwnd: String(m.hwnd), thumbPath: m.path }] });
    }
  }
  if (m.event === 'live-shown') diag.log('mc-live', { n: m.n });
}
function mcLiveShow(items) {
  if (mcWarming) return; // 开机透明预热时不盖实时缩略图（那几个小窗口不透明，会闪一下）
  const win = windows.missionControl;
  if (!win || win.isDestroyed() || !win.isVisible() || !Array.isArray(items) || !items.length) return;
  if (process.platform !== 'win32' || typeof screen.dipToScreenRect !== 'function') return;
  const b = win.getBounds();
  const sf = (screen.getDisplayMatching(b) || screen.getPrimaryDisplay()).scaleFactor || 1;
  const parts = [];
  for (const it of items) {
    if (!it || !/^\d+$/.test(String(it.hwnd)) || !(it.w > 8) || !(it.h > 8)) continue;
    const r = screen.dipToScreenRect(win, { x: b.x + it.x, y: b.y + it.y, width: it.w, height: it.h });
    parts.push([String(it.hwnd), Math.round(r.x), Math.round(r.y), Math.round(r.x + r.width), Math.round(r.y + r.height), Math.round(8 * sf)].join(','));
  }
  if (!parts.length) return;
  if (win32.liveThumbSend('show ' + parts.join(';'))) {
    dockLiveOn = false;
    mcLiveOn = true;
    // 淡入完以后取一张下来，换到卡片底下（实时画面收起时卡片上就是这张图）
    setTimeout(() => { if (mcLiveOn) win32.liveThumbSend('snap'); }, 300);
  }
}
function mcLiveHide() {
  if (!mcLiveOn) return;
  mcLiveOn = false;
  win32.liveThumbSend('hide');
}
// 程序坞悬停窗口预览的原生 DwmRegisterThumbnail 零拷贝实时画面（抖音播放视频实时动、零 CPU、零截屏闪烁）
let dockLiveOn = false;
function dockLiveShow(items) {
  if (mcLiveOn || mcWarming) return;
  const win = windows.dock;
  if (!win || win.isDestroyed() || !win.isVisible() || !Array.isArray(items) || !items.length) {
    dockLiveHide();
    return;
  }
  if (process.platform !== 'win32' || typeof screen.dipToScreenRect !== 'function') return;
  const b = win.getBounds();
  const sf = (screen.getDisplayMatching(b) || screen.getPrimaryDisplay()).scaleFactor || 1;
  const parts = [];
  for (const it of items) {
    if (!it || !/^\d+$/.test(String(it.hwnd)) || !(it.w > 12) || !(it.h > 12)) continue;
    const r = screen.dipToScreenRect(win, { x: b.x + it.x, y: b.y + it.y, width: it.w, height: it.h });
    parts.push([String(it.hwnd), Math.round(r.x), Math.round(r.y), Math.round(r.x + r.width), Math.round(r.y + r.height), Math.round(6 * sf)].join(','));
  }
  if (!parts.length) { dockLiveHide(); return; }
  if (win32.liveThumbSend('showfit ' + parts.join(';'))) dockLiveOn = true;
}
function dockLiveHide() {
  if (!dockLiveOn) return;
  dockLiveOn = false;
  if (!mcLiveOn) win32.liveThumbSend('hide');
}

// 开机 12 秒后把调度中心「透明地」打开关上一次：字体、截图解码、样式、GPU 图层都预热好，
// 第一次真打开时动画开头不再卡 80～90 毫秒（实测冷启动第一次会卡，之后都不卡）
let mcWarming = false;
let mcWarmSelf = false; // 预热自己调的那一次
let mcWarmPending = null; // 预热期间用户按了打开：预热收完马上真打开（以前这一下被当成「关」吞掉）
async function warmMissionControl() {
  if (process.platform !== 'win32' || isQuitting) return;
  if (!windows.missionControl || windows.missionControl.isDestroyed()) createMissionControlWindow();
  const win = windows.missionControl;
  if (win.isVisible() || mcBusy) return; // 用户已经在用了：不用预热
  mcWarming = true;
  try {
    try { win.setOpacity(0); win.setIgnoreMouseEvents(true); } catch { }
    mcWarmSelf = true;
    try { await toggleMissionControl('all'); } finally { mcWarmSelf = false; }
    await new Promise((r) => setTimeout(r, 800));
    if (!win.isDestroyed() && win.isVisible() && win.getOpacity() < 0.01) {
      win.webContents.send('mission-control-show', { type: 'close' });
      await new Promise((r) => setTimeout(r, 450));
      if (!win.isDestroyed() && win.getOpacity() < 0.01) hideMissionControl();
    }
  } catch { } finally {
    mcWarming = false;
    try { if (!win.isDestroyed() && !win.isVisible()) { win.setOpacity(1); win.setIgnoreMouseEvents(false); } } catch { }
    diag.log('mc-warm', {});
    if (mcWarmPending) { const m = mcWarmPending; mcWarmPending = null; setTimeout(() => toggleMissionControl(m), 0); }
  }
}

// 启动台也一样：开机后透明地显示一下再收起（窗口第一次合成在这时做掉），第一次打开不再卡一帧
let lpWarming = false;
let lpWarmPending = false;
async function warmLaunchpad() {
  const win = windows.launchpad;
  if (process.platform !== 'win32' || isQuitting || !win || win.isDestroyed() || win.isVisible()) return;
  lpWarming = true;
  try {
    win.setOpacity(0);
    win.setIgnoreMouseEvents(true);
    const b = screen.getPrimaryDisplay().bounds;
    win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
    win.showInactive();
    // 整套打开、关闭的动画透明地走一遍（图标、模糊背景第一次在 GPU 上画的活在这时做掉）
    win.webContents.send('launchpad-focus');
    await new Promise((r) => setTimeout(r, 800));
    if (!win.isDestroyed() && win.getOpacity() < 0.01) win.webContents.send('launchpad-close');
    await new Promise((r) => setTimeout(r, 700));
  } catch { } finally {
    try { if (!win.isDestroyed() && win.getOpacity() < 0.01) win.hide(); } catch { }
    try { if (!win.isDestroyed()) { win.setOpacity(1); win.setIgnoreMouseEvents(false); } } catch { }
    lpWarming = false;
    if (lpWarmPending) { lpWarmPending = false; setTimeout(toggleLaunchpad, 0); }
  }
}

function hideMissionControl() {
  mcLiveHide();
  const win = windows.missionControl;
  if (win && !win.isDestroyed() && win.isVisible()) win.hide();
}

async function toggleMissionControl(mode) {
  // 预热期间按了两下（开、关）：两下抵消，别预热完只开不关
  if (mcWarming && !mcWarmSelf) { mcWarmPending = mcWarmPending ? null : (mode || 'all'); return; }
  const appMode = mode === 'app' || Boolean(mode && typeof mode === 'object' && mode.mode === 'app');
  if (!windows.missionControl || windows.missionControl.isDestroyed()) createMissionControlWindow();
  const win = windows.missionControl;
  if (win.isVisible()) {
    // 再按一次：界面先把窗口飞回原位再关；界面没响应也保证关掉
    win.webContents.send('mission-control-show', { type: 'close' });
    clearTimeout(mcHideTimer);
    mcHideTimer = setTimeout(() => hideMissionControl(), 900);
    return;
  }
  if (mcBusy) return;
  mcBusy = true;
  try {
    if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('dock-pointer-out'); setTimeout(() => syncDockPointer(true), 30);
    let list = mcWindowCache.length ? mcWindowCache : await win32.listWindows();
    // 和 macOS 一样：最小化的窗口在 Dock 里，不在调度中心
    list = (Array.isArray(list) ? list : []).filter((w) => w && w.hwnd && !w.isMinimized);
    if (appMode) {
      const fgHwnd = String((lastSysInfoCache && lastSysInfoCache.foregroundHwnd) || '');
      const fg = list.find((w) => String(w.hwnd) === fgHwnd) || list.find((w) => w.isForeground) || list[0];
      const appKey = (w) => String(w.exePath || w.processName || '').toLowerCase();
      if (fg) list = list.filter((w) => appKey(w) === appKey(fg));
    }
    list = list.slice(0, 40);
    const hwnds = list.map((w) => String(w.hwnd));
    const seq = ++mcSeq;
    // 截新图和取位置同时开始；位置几十毫秒就回来，先用已有的缩略图把界面摆出来，新截图到了再换上
    const capP = win32.captureMany(hwnds, 1280).catch(() => []);
    const rects = await win32.windowRects(hwnds).catch(() => []);
    const rectMap = new Map();
    (Array.isArray(rects) ? rects : []).forEach((r) => { if (r && r.ok && r.rect) rectMap.set(String(r.hwnd), r.rect); });
    let freshCaps = null;
    if (!rectMap.size && hwnds.length) {
      // 老版本 bridge 没有 window-rects：等截图结果里的位置
      freshCaps = await capP;
      (freshCaps || []).forEach((r) => { if (r && r.ok && r.rect) rectMap.set(String(r.hwnd), r.rect); });
    }
    const stamp = Date.now();
    const items = [];
    list.forEach((w, i) => {
      const key = String(w.hwnd);
      const rect = mcToDip(rectMap.get(key));
      if (!rect || rect.right - rect.left < 40 || rect.bottom - rect.top < 30) return;
      const meta = liveWindowMeta.get(key);
      const fresh = freshCaps && freshCaps.find((c) => c && c.ok && String(c.hwnd) === key);
      items.push({
        hwnd: key,
        title: w.title || '',
        appName: w.appName || w.processName || '',
        iconPath: w.iconPath || '',
        thumbPath: (fresh && fresh.path) || (meta && meta.path) || mcLiveSnaps.get(key) || w.thumbPath || '',
        rect,
        z: i,
        isForeground: Boolean(w.isForeground),
      });
    });
    const b = screen.getPrimaryDisplay().bounds;
    win.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
    const wallKey = (wallpaperState && wallpaperState.key) || '';
    const ready = new Promise((resolve) => {
      mcReadyWaiter = resolve;
      setTimeout(resolve, 150);
    });
    win.webContents.send('mission-control-show', {
      type: 'open',
      seq,
      mode: appMode ? 'app' : 'all',
      stamp,
      windows: items,
      display: { width: b.width, height: b.height },
      wallpaperPath: wallKey ? wallKey.slice(0, wallKey.lastIndexOf('|') > 0 ? wallKey.lastIndexOf('|') : wallKey.length) : '',
    });
    await ready; // 界面把窗口摆在原位以后再显示，避免先闪一下上一次的画面
    mcReadyWaiter = null;
    if (seq !== mcSeq || win.isDestroyed()) return;
    // 截图遮罩那段逻辑会把所有窗口设成穿透鼠标再恢复成穿透，这里要能点
    if (mcWarming) {
      // 开机预热：完全透明、点得穿、不抢焦点地走一遍（见 warmMissionControl）
      try { win.setIgnoreMouseEvents(true); win.setOpacity(0); } catch { }
      win.showInactive();
    } else {
      try { win.setIgnoreMouseEvents(false); win.setOpacity(1); } catch { }
      win.show();
      win.focus();
    }
    if (!freshCaps) {
      capP.then((res) => {
        if (seq !== mcSeq || win.isDestroyed() || !win.isVisible()) return;
        const thumbs = (res || []).filter((r) => r && r.ok && r.path).map((r) => ({ hwnd: String(r.hwnd), thumbPath: r.path, rect: mcToDip(r.rect) }));
        // 没截到的（软件不让截、被挡着）：界面给这些卡片盖系统实时缩略图
        const okSet = new Set(thumbs.map((t) => t.hwnd));
        const failed = hwnds.filter((h) => !okSet.has(h));
        if (thumbs.length || failed.length) win.webContents.send('mission-control-show', { type: 'update', seq, stamp: Date.now(), thumbs, failed });
      });
    }
  } catch {
    // ignore
  } finally {
    mcBusy = false;
  }
}

// ───────────── 1:1 macOS 台前调度（Stage Manager） ─────────────
// 完整复刻 Apple macOS 台前调度工作区组（Workspace Sets）设计：
//   · 当前专注的工作区（1 个或多个已合并同屏的应用）留在屏幕中央
//   · 切换到别的工作区时，刚才同屏组合的多个应用会「保持成一整组卡片」收纳进侧边（保留多应用重叠图标 + 多窗实景叠层）
//   · 点击该组卡片，整组应用一键一起飞回前台；拖出卡片到桌面中央 / Shift+点击 / 点 + 可把其他应用拉进当前工作区组
//   · 右键卡片支持拆分组合、居中避让侧栏、切换左右停靠与直关窗口；关掉台前调度或退出 MacGlass 时全部无损还原
const GAME_WIN_CLS_RE = /^(RiotWindowClass|UnrealWindow|UnityWndClass|Valve001|SDL_app|GLFW30|CryENGINE|Direct3DWindowClass|LaunchUnrealUWindowsClient|Respawn001|grcWindow|LWJGL)$/i;
const GAME_WIN_PROC_RE = /^(league of legends|valorant(-win64-shipping)?|cs2|csgo|dota2|tslgame|narakabladepoint|yuanshen|genshinimpact|r5apex|overwatch|starrail|zenlesszonezero|deltaforce.*|crossfire|dnf)$/i;
// 这台电脑上 Windows 游戏栏认出来的游戏（exe 完整路径，小写）+ Steam 游戏目录：名单之外的游戏也认得
let gameExePaths = new Set();
function refreshGameExePaths() {
  win32.runBridge(['game-exes'], 6000).then((r) => {
    if (r && Array.isArray(r.paths)) gameExePaths = new Set(r.paths.map((p) => String(p || '').toLowerCase()).filter(Boolean));
  }).catch(() => { });
}
function isGameExePath(exe) {
  const p = String(exe || '').toLowerCase();
  if (!p) return false;
  return /\\steamapps\\common\\/.test(p) || gameExePaths.has(p);
}
function isGameWinInfo(w) {
  if (!w) return false;
  return GAME_WIN_CLS_RE.test(String(w.className || '')) || GAME_WIN_PROC_RE.test(String(w.processName || '')) || isGameExePath(w.exePath);
}

const stage = { on: false, fgKey: '', activeKeys: new Set(), sets: [], landingIds: new Set(), busy: Promise.resolve(), covered: false, hidden: false, hovering: false, peekUntil: 0, seq: 0, lastPrewarmAt: 0, swapping: false, swappingUntil: 0, desktopStashedId: '', cardRects: new Map() };
const STAGE_MAX = 5;
// 台前调度的操作排队执行（一次只切一个，不打架）；每一步最多等 4.5 秒——
// 哪个软件卡住（唤醒托盘软件、bridge 一时没回）也不能让后面的点击全部「点了没反应」
function stageQueue(fn, label) {
  const run = () => {
    let timer = null;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => {
        try { diag.log('stage-step-timeout', { what: label || '' }); } catch { }
        stage.swapping = false;
        resolve();
      }, 4500);
    });
    return Promise.race([Promise.resolve().then(fn), guard]).catch(() => { }).finally(() => clearTimeout(timer));
  };
  stage.busy = stage.busy.then(run, run);
  return stage.busy;
}
function stageSyncMinState(hwnds, isMin) {
  if (!Array.isArray(hwnds) || !hwnds.length) return;
  const set = new Set(hwnds.map((h) => String(h)));
  for (const h of set) windowMinimized.set(h, Boolean(isMin));
  if (Array.isArray(mcWindowCache)) {
    for (const w of mcWindowCache) {
      if (w && set.has(String(w.hwnd))) w.isMinimized = Boolean(isMin);
    }
  }
}
function stageFindSetFor(hwnd, info, procHint) {
  const h = hwnd ? String(hwnd) : '';
  const k = info ? stageKeyOf(info) : (procHint ? String(procHint).toLowerCase() : '');
  if (h) {
    const byH = stage.sets.find((st) => st.hwnds.includes(h));
    if (byH) return byH;
  }
  if (k) {
    const byK = stage.sets.find((st) => st.keys.some((sk) => sk === k || (k.length >= 4 && sk.includes(k))));
    if (byK) return byK;
  }
  return null;
}
global.__mgStage = () => ({ on: stage.on, fgKey: stage.fgKey, active: [...stage.activeKeys], sets: stage.sets.map((s) => ({ id: s.id, keys: s.keys, n: s.hwnds.length })), covered: stage.covered });
function stageKeyOf(w) { return String((w && (w.processName || w.exePath || w.hwnd)) || '').toLowerCase(); }
function stageable(w) {
  if (!w || w.isMinimized || !w.hwnd) return false;
  if (/^(explorer)$/i.test(String(w.processName || '')) && !String(w.title || '').trim()) return false;
  return true;
}
function stageSideNow() {
  const s = (store && store.getState().settings) || {};
  return s.stageManagerSide === 'right' ? 'right' : 'left';
}
function stageHideModeNow() {
  const s = (store && store.getState().settings) || {};
  return ['auto', 'always', 'never'].includes(s.stageManagerHideMode) ? s.stageManagerHideMode : 'auto';
}
function stageAnimNow() {
  const s = (store && store.getState().settings) || {};
  return s.stageManagerAnim === 'genie' ? 'genie' : 'stage3d';
}
function refitStageManagerWindow() {
  const sm = windows.stageManager;
  if (!sm || sm.isDestroyed()) return;
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = display.bounds;
  const W = 286;
  const side = stageSideNow();
  const wx = side === 'right' ? x + width - W : x;
  sm.setBounds({ x: wx, y: y + 48, width: W, height: Math.max(400, height - 156) });
}
function stageSlot(i, n) {
  const sm = windows.stageManager;
  if (!sm || sm.isDestroyed()) return null;
  const b = sm.getBounds();
  const side = stageSideNow();
  const count = Math.max(1, Math.min(n, STAGE_MAX));
  const idx = Math.max(0, Math.min(count - 1, i));
  const H = 100, GAP = 26, inner = b.height - 32;
  const top = b.y + 16 + Math.max(0, (inner - (count * H + (count - 1) * GAP)) / 2) + idx * (H + GAP);
  // 卡片静止时是 scale(0.96)（以靠屏幕边的那条边为轴），和页面 cardScreenRect 一致
  const S = 0.96, w = 160 * S, h = H * S;
  const cx = side === 'right' ? (b.x + b.width - 18 - w / 2) : (b.x + 18 + w / 2);
  return { x: Math.round(cx), y: Math.round(top + (H - h) / 2), w: Math.round(w), h: Math.round(h) };
}
// 0ms 极速快照解析：优先直读 liveWindowMeta（15 秒内免重新截屏），缺失时并行竞速截屏（上限 85ms），绝不拖慢起飞帧
async function stageSnapFast(w) {
  const key = String(w.hwnd);
  const m = liveWindowMeta.get(key);
  if (m && m.path && m.rect && Date.now() - (m.t || 0) < 15000) return { path: m.path, rect: m.rect, t: m.t || Date.now() };
  const cap = await Promise.race([
    win32.captureWindow(w.hwnd).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), 85)),
  ]);
  if (cap && cap.path && cap.rect && genie) {
    const res = { path: cap.path, rect: genie.toDip(cap.rect), t: Date.now() };
    liveWindowMeta.set(key, res);
    return res;
  }
  if (m && m.path && m.rect) return { path: m.path, rect: m.rect, t: m.t || Date.now() };
  const fallbackThumb = resolveWindowThumbPath(w);
  let nr = null;
  try { nr = await Promise.race([win32.windowNormalRect(w.hwnd).catch(() => null), new Promise((r) => setTimeout(() => r(null), 50))]); } catch { }
  if (nr && genie) return { path: fallbackThumb || '', rect: genie.toDip(nr), t: Date.now() };
  return null;
}
function stagePrewarmForHover(hoveredKey) {
  if (!stage.on || !genie || typeof genie.prewarmStage !== 'function') return;
  const now = Date.now();
  if (now - stage.lastPrewarmAt < 90) return;
  stage.lastPrewarmAt = now;
  const items = [];
  const seen = new Set();
  const add = (p, at) => {
    if (!p || seen.has(p)) return;
    seen.add(p);
    items.push({ imgPath: p, at: at || now });
  };
  // 预热当前悬停的卡片（及其工作区多窗快照）
  const st = hoveredKey ? stage.sets.find((x) => x.id === hoveredKey || x.keys.includes(hoveredKey)) : stage.sets[0];
  if (st) {
    if (st.snap && st.snap.path) add(st.snap.path, st.v);
    if (Array.isArray(st.thumbs)) st.thumbs.slice(0, 2).forEach((t) => add(t, st.v));
  }
  // 同时预热当前前台工作区所有窗口快照，点击瞬间入场+退场纹理全在显存里，0ms 同步起飞
  for (const w of mcWindowCache || []) {
    if (!stageable(w)) continue;
    const wk = stageKeyOf(w);
    if (stage.activeKeys.has(wk)) {
      const m = liveWindowMeta.get(String(w.hwnd));
      if (m && m.path) add(m.path, m.t);
    }
  }
  if (items.length) genie.prewarmStage(items);
}
function stageIconFor(w) {
  let packUrl = '';
  try {
    if (iconPacks) {
      const m = iconPacks.buildResolvedPackPayload(); // 自定义图标（以前调的 getResolvedMap 根本不存在）
      const proc = String((w && w.processName) || '').toLowerCase();
      if (proc && m[`exe:${proc}`]) packUrl = m[`exe:${proc}`];
      else if (proc && m[proc]) packUrl = m[proc];
    }
  } catch { }
  return { iconPath: (w && w.iconPath) || '', iconDataUrl: packUrl || (w && w.iconDataUrl) || '' };
}
function stageBuildMetaFromWins(wins) {
  const keys = [];
  const apps = [];
  const seen = new Set();
  for (const w of wins) {
    const k = stageKeyOf(w);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    keys.push(k);
    const ico = stageIconFor(w);
    apps.push({
      key: k,
      name: w.appName || w.title || w.processName || '',
      iconPath: ico.iconPath,
      iconDataUrl: ico.iconDataUrl,
      exePath: w.exePath || '',
      processName: w.processName || '',
      pid: w.pid || 0,
    });
  }
  const name = apps.length > 1
    ? apps.slice(0, 2).map((a) => a.name).filter(Boolean).join(' + ') + (apps.length > 2 ? ` 等${apps.length}个` : '')
    : (apps[0] ? apps[0].name : '');
  return { keys, apps: apps.slice(0, 3), name };
}
function stageCollectOutgoingBuckets(keepKeys, prevActiveKeys) {
  const keep = keepKeys instanceof Set ? keepKeys : new Set([String(keepKeys || '')]);
  const outgoingGroupWins = [];
  const otherGroups = new Map();
  const prevSet = prevActiveKeys instanceof Set && prevActiveKeys.size > 1 ? prevActiveKeys : null;
  for (const w of mcWindowCache || []) {
    const wk = stageKeyOf(w);
    if (!stageable(w) || keep.has(wk)) continue;
    if (prevSet && prevSet.has(wk)) {
      outgoingGroupWins.push(w);
    } else {
      const g = otherGroups.get(wk) || [];
      g.push(w);
      otherGroups.set(wk, g);
    }
  }
  const buckets = [];
  if (outgoingGroupWins.length) buckets.push(outgoingGroupWins); // 最近离开的工作区组排在最顶上（Slot 0）
  for (const [, wins] of otherGroups) buckets.push(wins);
  return buckets;
}
async function stagePrepareOutgoing(buckets) {
  if (!buckets.length) return [];
  const now = Date.now();
  return Promise.all(buckets.map(async (wins) => {
    const primary = wins[0];
    const snap = await stageSnapFast(primary);
    const thumbs = [];
    const snapsByHwnd = new Map();
    if (snap) snapsByHwnd.set(String(primary.hwnd), snap);
    if (snap && snap.path) thumbs.push(snap.path);
    for (const extra of wins.slice(1, 3)) {
      const m = liveWindowMeta.get(String(extra.hwnd));
      if (m && m.path && m.rect) {
        snapsByHwnd.set(String(extra.hwnd), m);
        thumbs.push(m.path);
      } else if (extra.thumbPath) {
        thumbs.push(extra.thumbPath);
      }
    }
    const meta = stageBuildMetaFromWins(wins);
    const setObj = {
      id: `set-${++stage.seq}`,
      keys: meta.keys,
      apps: meta.apps,
      name: meta.name,
      hwnds: wins.map((w) => String(w.hwnd)),
      snap,
      snapsByHwnd,
      thumbs,
      v: now,
    };
    return { setObj, wins, snapsByHwnd };
  }));
}
function stagePrune(aliveHwnds) {
  if (!stage.on || !stage.sets.length) return;
  let changed = false;
  const next = [];
  for (const st of stage.sets) {
    const kept = st.hwnds.filter((h) => aliveHwnds.has(String(h)));
    if (kept.length !== st.hwnds.length) changed = true;
    if (kept.length) {
      st.hwnds = kept;
      next.push(st);
    }
  }
  if (changed) {
    stage.sets = next;
    pushStage();
  }
}
function pushStage(extra = {}) {
  const sm = windows.stageManager;
  if (!sm || sm.isDestroyed()) return;
  // 正在拖一个窗口（可能要拖进侧栏）：侧栏先露出来，和 macOS 一样
  const draggingWin = Boolean(stage.winDrag) && Date.now() - (stage.winDragAt || 0) < 15000;
  sm.webContents.send('stage-update', {
    covered: Boolean(stage.hidden) && !draggingWin,
    side: stageSideNow(),
    hideMode: stageHideModeNow(),
    activeCount: stage.activeKeys.size,
    justEnabled: Boolean(extra.justEnabled),
    launching: extra.launching ? String(extra.launching) : '',
    apps: stage.sets.slice(0, 12).map((st) => ({
      key: st.id,
      hwnd: st.hwnds[0] || '',
      keys: st.keys,
      name: st.name,
      iconPath: st.apps[0] ? st.apps[0].iconPath : '',
      iconDataUrl: st.apps[0] ? st.apps[0].iconDataUrl : '',
      icons: st.apps.map((a) => ({ name: a.name, iconPath: a.iconPath, iconDataUrl: a.iconDataUrl })),
      thumb: st.snap && st.snap.path,
      thumbs: Array.isArray(st.thumbs) ? st.thumbs : (st.snap && st.snap.path ? [st.snap.path] : []),
      v: st.v,
      count: st.hwnds.length,
      isGroup: st.keys.length > 1,
      landing: stage.landingIds.has(st.id),
    })),
  });
}
function stageOnForeground(si, justEnabled) {
  if (!stage.on) return;
  // 交叉切换动画进行中及刚落地 420ms 内屏蔽 Windows 最小化触发的 Z 序短暂回弹，杜绝延迟二次收回
  if (!justEnabled && (stage.swapping || Date.now() < stage.swappingUntil)) return;
  let fg = si && !si.ownForeground && si.foregroundHwnd ? (mcWindowCache || []).find((w) => w && String(w.hwnd) === String(si.foregroundHwnd)) : null;
  if (!fg && justEnabled) fg = (mcWindowCache || []).find(stageable);
  if (!fg) return;
  const k = stageKeyOf(fg);
  if (stage.activeKeys.has(k)) { stage.fgKey = k; return; }
  const prevActive = new Set(stage.activeKeys);
  stage.fgKey = k;
  stage.activeKeys = new Set([k]);
  stageQueue(() => stageSweep(new Set([k]), prevActive), 'sweep-fg');
}
// incoming（可选）：同时要从程序坞展开的窗口 [{ hwnd, snap, target, genie }]，和收进侧栏的那段合成一次动画
async function stageSweep(keepKeys, prevActiveKeys, incoming = null) {
  const keep = keepKeys instanceof Set ? keepKeys : new Set([String(keepKeys || '')]);
  const inList = Array.isArray(incoming) ? incoming.filter((x) => x && x.hwnd) : [];
  const buckets = stageCollectOutgoingBuckets(keep, prevActiveKeys);
  const removedAny = stage.sets.some((st) => st.keys.some((k) => keep.has(k)));
  if (!buckets.length) {
    if (removedAny) {
      stage.sets = stage.sets.filter((st) => !st.keys.some((k) => keep.has(k)));
      pushStage();
    }
    if (inList.length && genie && typeof genie.stageSwap === 'function') {
      stageSyncMinState(inList.map((x) => x.hwnd), false);
      await genie.stageSwap({ outgoing: [], incoming: inList, side: stageSideNow(), fx: stageAnimNow() });
    }
    return;
  }
  const prepared = await stagePrepareOutgoing(buckets);
  if (![...keep].every((k) => stage.activeKeys.has(k))) {
    // 准备期间舞台又换了：收舞台这段作罢，但用户点开的那个窗口照样打开
    for (const x of inList) await win32.focusWindow(x.hwnd).catch(() => null);
    return;
  }

  const newKeys = new Set(prepared.flatMap((p) => p.setObj.keys));
  const remaining = stage.sets.filter((st) => !st.keys.some((k) => keep.has(k) || newKeys.has(k)));
  const newSets = prepared.map((p) => p.setObj);
  const nextSets = [...newSets, ...remaining].slice(0, 12);
  const nextVisCount = Math.min(nextSets.length, STAGE_MAX);
  const outgoingAnim = [];
  const extraMinimize = [];

  prepared.forEach((p, idx) => {
    const slot = stageSlot(Math.min(idx, STAGE_MAX - 1), nextVisCount);
    for (const w of p.wins) markClosedToBackground(w.hwnd);
    const primary = p.wins[0];
    outgoingAnim.push({
      hwnd: primary.hwnd,
      snap: p.setObj.snap,
      target: slot,
      iconPath: p.setObj.apps[0] ? p.setObj.apps[0].iconPath : '',
    });
    for (const w of p.wins.slice(1)) {
      const sp = p.snapsByHwnd.get(String(w.hwnd));
      if (sp && sp.rect) {
        outgoingAnim.push({ hwnd: w.hwnd, snap: sp, target: slot, iconPath: w.iconPath || '' });
      } else {
        extraMinimize.push(w.hwnd);
      }
    }
  });

  const landIds = newSets.map((s) => s.id);
  const allOutHwnds = [...outgoingAnim.map((o) => o.hwnd), ...extraMinimize];
  const commitList = () => {
    stageSyncMinState(allOutHwnds, true);
    if (inList.length) stageSyncMinState(inList.map((x) => x.hwnd), false);
    stage.sets = nextSets;
    landIds.forEach((id) => stage.landingIds.add(id));
    pushStage();
  };
  const revealLanded = () => {
    landIds.forEach((id) => stage.landingIds.delete(id));
    pushStage();
  };

  stage.swapping = true;
  try {
    if (genie && typeof genie.stageSwap === 'function') {
      await genie.stageSwap({
        outgoing: outgoingAnim,
        incoming: inList,
        side: stageSideNow(),
        fx: stageAnimNow(),
        onBeforeStart: () => {
          commitList();
          if (extraMinimize.length) Promise.all(extraMinimize.map((h) => win32.minimizeWindow(h).catch(() => null)));
        },
        onLanded: revealLanded,
      });
    } else {
      commitList();
      await Promise.all(allOutHwnds.map((h) => win32.minimizeWindow(h).catch(() => null)));
      for (const x of inList) await win32.focusWindow(x.hwnd).catch(() => null);
      revealLanded();
    }
  } finally {
    stage.swapping = false;
    stage.swappingUntil = Date.now() + 420;
  }
  refreshWindowList();
}
// 台前调度开着时从程序坞点开一个最小化在程序坞里的窗口：旧舞台收进侧栏 + 它从程序坞展开，同一次动画
async function stageRestoreFromDock(info) {
  if (!stage.on || !info || !info.hwnd) return false;
  const k = stageKeyOf(info);
  const h = String(info.hwnd);
  const prevActive = new Set(stage.activeKeys);
  stage.fgKey = k;
  stage.activeKeys = new Set([k]);
  stage.desktopStashedId = '';
  stage.swapping = true;
  try {
    const wInfo = { ...info, fallbackSnap: findTrayWinMeta(info.processName, info.exePath) };
    const plan = genie && typeof genie.restorePlan === 'function' ? await genie.restorePlan(h, wInfo).catch(() => null) : null;
    if (!plan) {
      // 不播动画（减弱动态效果 / 没截图）：先收舞台，再直接还原
      await stageSweep(new Set([k]), prevActive);
      await win32.focusWindow(h).catch(() => null);
    } else {
      await stageSweep(new Set([k]), prevActive, [{
        hwnd: h,
        snap: { path: plan.imgPath, rect: plan.rect, t: Date.now() },
        target: plan.target,
        iconPath: info.iconPath || '',
        genie: { effect: plan.effect, card: plan.card, hasTile: plan.hasTile },
      }]);
    }
    windowMinimized.set(h, false);
  } finally {
    stage.swapping = false;
    stage.swappingUntil = Date.now() + 420;
  }
  refreshWindowList();
  return true;
}
// 1:1 Apple macOS 同步交叉切换：退场工作区与入场工作区在同一 240Hz WebGL2 帧内并行 3D 滑翔，侧栏剩余卡片同步 FLIP 平移补位
async function stageActivate(setId, merge = false, fromRect = null) {
  const st = stage.sets.find((x) => x.id === setId || x.keys.includes(setId));
  if (!st) return;
  const stIdx = stage.sets.indexOf(st);
  const oldVisCount = Math.min(stage.sets.length, STAGE_MAX);
  const launchTarget = (fromRect && Number.isFinite(fromRect.x) && Number.isFinite(fromRect.y) && fromRect.w > 20 && fromRect.h > 20)
    ? fromRect
    : (stage.cardRects.get(st.id) || stageSlot(Math.max(0, Math.min(STAGE_MAX - 1, stIdx)), oldVisCount));
  const alive = new Set((mcWindowCache || []).map((w) => String(w.hwnd)));
  const hwnds = st.hwnds.filter((h) => alive.has(h));
  if (!hwnds.length) {
    // 窗口已被软件自己藏入系统托盘（如微信点 × 后）：清理失效卡片并自动走托盘唤醒，绝不点了没反应
    stage.sets = stage.sets.filter((x) => x !== st);
    pushStage();
    const ap = st.apps && st.apps[0];
    if (ap && (ap.pid || ap.exePath || ap.processName)) {
      const prevActive = new Set(stage.activeKeys);
      if (!merge) {
        stage.activeKeys = new Set(st.keys);
        stage.fgKey = st.keys[0] || '';
        await stageSweep(new Set(stage.activeKeys), prevActive).catch(() => { });
      } else {
        for (const k of st.keys) stage.activeKeys.add(k);
      }
      await win32.wakeApp(ap.pid || 0, ap.name || ap.processName || '', ap.exePath || '', 0).catch(() => null);
      setTimeout(refreshWindowList, 360);
    }
    return;
  }
  stage.desktopStashedId = '';

  const prevActive = new Set(stage.activeKeys);
  if (merge) {
    for (const k of st.keys) stage.activeKeys.add(k);
    if (st.keys[0]) stage.fgKey = st.keys[0];
  } else {
    stage.activeKeys = new Set(st.keys);
    stage.fgKey = st.keys[0] || '';
  }

  stage.swapping = true;
  try {
    // 入场快照与退场快照全并行准备（不串行等待），点击后下一帧直接双窗同步交叉起飞！
    const prepIncoming = Promise.all(hwnds.slice(0, 3).map(async (h, idx) => {
      let snap = (st.snapsByHwnd && st.snapsByHwnd.get(String(h))) || (idx === 0 ? st.snap : null) || liveWindowMeta.get(String(h));
      if (snap && snap.path && !snap.rect) {
        try {
          const nr = await Promise.race([win32.windowNormalRect(h).catch(() => null), new Promise((r) => setTimeout(() => r(null), 50))]);
          if (nr && genie) snap = { path: snap.path, rect: genie.toDip(nr), t: st.v };
        } catch { }
      }
      if (!snap || !snap.rect) {
        try {
          const nr = await Promise.race([win32.windowNormalRect(h).catch(() => null), new Promise((r) => setTimeout(() => r(null), 50))]);
          const w = (mcWindowCache || []).find((x) => x && String(x.hwnd) === String(h));
          if (nr && genie) snap = { path: (w && resolveWindowThumbPath(w)) || '', rect: genie.toDip(nr), t: st.v };
        } catch { }
      }
      return {
        hwnd: h,
        snap,
        target: launchTarget,
        iconPath: (st.apps[idx] || st.apps[0] || {}).iconPath || '',
      };
    }));
    const prepOutgoing = !merge
      ? stagePrepareOutgoing(stageCollectOutgoingBuckets(new Set(stage.activeKeys), prevActive))
      : Promise.resolve([]);

    const [incomingItems, preparedOutgoing] = await Promise.all([prepIncoming, prepOutgoing]);
    const extraIncomingHwnds = hwnds.slice(3);

    const newOutKeys = new Set(preparedOutgoing.flatMap((p) => p.setObj.keys));
    const remaining = stage.sets.filter((x) => x !== st && !x.keys.some((k) => newOutKeys.has(k)));
    const newOutSets = preparedOutgoing.map((p) => p.setObj);
    const nextSets = [...newOutSets, ...remaining].slice(0, 12);
    const nextVisCount = Math.min(nextSets.length, STAGE_MAX);

    const outgoingItems = [];
    const extraOutgoingMinimize = [];
    preparedOutgoing.forEach((p, idx) => {
      const slot = stageSlot(Math.min(idx, STAGE_MAX - 1), nextVisCount);
      for (const w of p.wins) markClosedToBackground(w.hwnd);
      const primary = p.wins[0];
      outgoingItems.push({
        hwnd: primary.hwnd,
        snap: p.setObj.snap,
        target: slot,
        iconPath: p.setObj.apps[0] ? p.setObj.apps[0].iconPath : '',
      });
      for (const w of p.wins.slice(1)) {
        const sp = p.snapsByHwnd.get(String(w.hwnd));
        if (sp && sp.rect) {
          outgoingItems.push({ hwnd: w.hwnd, snap: sp, target: slot, iconPath: w.iconPath || '' });
        } else {
          extraOutgoingMinimize.push(w.hwnd);
        }
      }
    });

    const landIds = newOutSets.map((s) => s.id);
    const allOutHwnds = [...outgoingItems.map((o) => o.hwnd), ...extraOutgoingMinimize];
    const onBeforeStart = () => {
      // 同步刷新缓存态，连点 3 个应用也绝不漏收或二次滞后收回
      stageSyncMinState(allOutHwnds, true);
      stageSyncMinState(hwnds, false);
      stage.sets = nextSets;
      landIds.forEach((id) => stage.landingIds.add(id));
      pushStage({ launching: st.id });
      if (extraOutgoingMinimize.length) Promise.all(extraOutgoingMinimize.map((h) => win32.minimizeWindow(h).catch(() => null)));
    };
    const onLanded = () => {
      if (landIds.length) {
        landIds.forEach((id) => stage.landingIds.delete(id));
        pushStage();
      }
      if (extraIncomingHwnds.length) Promise.all(extraIncomingHwnds.map((h) => win32.focusWindow(h).catch(() => null)));
    };

    if (genie && typeof genie.stageSwap === 'function') {
      await genie.stageSwap({
        outgoing: outgoingItems,
        incoming: incomingItems,
        side: stageSideNow(),
        fx: stageAnimNow(),
        onBeforeStart,
        onLanded,
      });
    } else {
      onBeforeStart();
      if (allOutHwnds.length) await Promise.all(allOutHwnds.map((h) => win32.minimizeWindow(h).catch(() => null)));
      for (const h of hwnds.slice(1).reverse()) await win32.focusWindow(h).catch(() => null);
      await win32.focusWindow(hwnds[0]).catch(() => null);
      onLanded();
    }
  } finally {
    stage.swapping = false;
    stage.swappingUntil = Date.now() + 420;
  }
  refreshWindowList();
}
// 从程序坞 / 3D 预览 / 切换器切到某个「已在桌面上可见但非当前舞台」的窗口：点击瞬间立刻并行把旧舞台收回侧栏 + 聚焦新窗，绝不等 500ms 轮询滞后收回！
async function stageSwitchToVisible(w) {
  if (!stage.on || !w || !w.hwnd) return false;
  const k = stageKeyOf(w);
  if (!k) return false;
  if (stage.activeKeys.has(k)) {
    stage.fgKey = k;
    await win32.focusWindow(w.hwnd).catch(() => null);
    return true;
  }
  const prevActive = new Set(stage.activeKeys);
  stage.fgKey = k;
  stage.activeKeys = new Set([k]);
  stage.swapping = true;
  try {
    const focusP = win32.focusWindow(w.hwnd).catch(() => null);
    await stageSweep(new Set([k]), prevActive);
    await focusP;
  } finally {
    stage.swapping = false;
    stage.swappingUntil = Date.now() + 420;
  }
  return true;
}
// 台前调度开启时，统一接管程序坞 / 3D 预览 / 切换器的窗口激活：若目标已在侧栏直接走同步交叉 3D 切换，绝不先弹出压顶再滞后收回！
function stageTryRouteActivate(hwnd, info, procHint) {
  try {
    if (!stage.on) return null;
    if (info && isGameWinInfo(info)) return null;
    const st = stageFindSetFor(hwnd, info, procHint);
    if (st) {
      const alive = new Set((mcWindowCache || []).map((w) => String(w && w.hwnd)));
      const liveHwnds = st.hwnds.filter((h) => alive.has(h));
      if (!liveHwnds.length) {
        // 句柄已转入系统托盘（例如微信关闭主窗驻留托盘）：移除旧卡片，交还 dock-activate 第 3 步托盘唤醒
        stage.sets = stage.sets.filter((x) => x !== st);
        pushStage();
        return null;
      }
      return stageQueue(() => stageActivate(st.id, false), 'activate-route').then(() => ({ ok: true, how: 'stage-swap' }));
    }
    if (info && !info.isMinimized) {
      const k = stageKeyOf(info);
      if (k && !stage.activeKeys.has(k)) {
        return stageQueue(() => stageSwitchToVisible(info), 'switch-vis').then(() => ({ ok: true, how: 'stage-switch-vis' }));
      }
    }
    if (info && info.isMinimized) {
      // 从程序坞点开一个最小化在程序坞里（不在侧栏）的窗口：当前舞台收进侧栏 + 这个窗口从程序坞神奇效果展开，
      // 两段动画合成一次同时播（以前分两次播，后一段把前一段打断：图标上先冒出一个窗口、再突然变大）
      const k = stageKeyOf(info);
      if (k && !stage.activeKeys.has(k) && stage.activeKeys.size > 0) {
        return stageQueue(() => stageRestoreFromDock(info), 'dock-restore').then(() => ({ ok: true, how: 'stage-dock-restore' }));
      }
    }
  } catch { }
  return null;
}
// 侧栏内把卡片 A 拖到卡片 B 上松手：直接合并成同一个 macOS 多应用工作区组
async function stageCombine(fromId, intoId) {
  if (!fromId || !intoId || fromId === intoId) return;
  const src = stage.sets.find((x) => x.id === fromId || x.keys.includes(fromId));
  const dst = stage.sets.find((x) => x.id === intoId || x.keys.includes(intoId));
  if (!src || !dst || src === dst) return;
  const mergedKeys = [...new Set([...dst.keys, ...src.keys])];
  const appMap = new Map();
  for (const a of [...dst.apps, ...src.apps]) if (a && a.key && !appMap.has(a.key)) appMap.set(a.key, a);
  const apps = [...appMap.values()].slice(0, 3);
  const name = apps.length > 1
    ? apps.slice(0, 2).map((a) => a.name).filter(Boolean).join(' + ') + (apps.length > 2 ? ` 等${apps.length}个` : '')
    : (apps[0] ? apps[0].name : dst.name);
  dst.keys = mergedKeys;
  dst.apps = apps;
  dst.name = name;
  dst.hwnds = [...new Set([...dst.hwnds, ...src.hwnds])];
  if (src.snapsByHwnd && dst.snapsByHwnd) {
    for (const [hk, sv] of src.snapsByHwnd.entries()) if (!dst.snapsByHwnd.has(hk)) dst.snapsByHwnd.set(hk, sv);
  }
  const thumbs = [...(Array.isArray(dst.thumbs) ? dst.thumbs : []), ...(Array.isArray(src.thumbs) ? src.thumbs : [])];
  dst.thumbs = [...new Set(thumbs.filter(Boolean))].slice(0, 3);
  dst.v = Date.now();
  stage.sets = stage.sets.filter((x) => x !== src);
  pushStage();
}
// 1:1 macOS 台前调度「点击桌面壁纸」：把当前舞台工作区整组收进侧栏 Slot 0 露出纯净桌面（侧栏保持常驻可见），再点壁纸一键飞回原舞台
async function stageToggleDesktopReveal() {
  if (!stage.on) return false;
  const visStageWins = (mcWindowCache || []).filter(stageable);
  if (visStageWins.length > 0) {
    const prevActive = new Set(stage.activeKeys.size ? stage.activeKeys : visStageWins.map(stageKeyOf));
    stage.fgKey = '';
    stage.activeKeys = new Set();
    await stageSweep(new Set(['__desktop_empty__']), prevActive);
    stage.desktopStashedId = stage.sets[0] ? stage.sets[0].id : '';
    stage.hidden = false;
    stage.covered = false;
    pushStage();
    return true;
  }
  if (stage.desktopStashedId) {
    const targetId = stage.desktopStashedId;
    stage.desktopStashedId = '';
    const hit = stage.sets.find((s) => s.id === targetId) || stage.sets[0];
    if (hit) {
      await stageActivate(hit.id, false);
      return true;
    }
  }
  return false;
}
// 台前调度开启时点窗口「—」最小化：直接以 3D 滑翔收归台前调度侧栏（不往程序坞右侧重复塞缩略图）
// 拖窗口：开始拖时侧栏露出来；在侧栏那一列上松手 → 这个窗口收进侧栏，自己成一组（1:1 macOS）。
// 贴着屏幕最边上松手（Windows 自己的「贴边分屏」）不算，照样分屏
function stageOnWinMove(m) {
  if (!stage.on || !m) return;
  const hwnd = String(m.hwnd || '');
  if (m.phase === 'start') {
    const w = (mcWindowCache || []).find((x) => x && String(x.hwnd) === hwnd);
    if (!w || w.isMinimized || isGameWinInfo(w)) return;
    stage.winDrag = hwnd;
    stage.winDragAt = Date.now();
    stage.winDragSize = [Number(m.w) || 0, Number(m.h) || 0];
    if (stage.hidden) pushStage();
    return;
  }
  if (m.phase !== 'end') return;
  const was = stage.winDrag;
  stage.winDrag = '';
  if (!was || was !== hwnd) return;
  // 拉窗口边改大小也是这对事件：大小变了就是在改大小，不是拖进侧栏
  const sz = stage.winDragSize || [0, 0];
  if (Math.abs((Number(m.w) || 0) - sz[0]) > 4 || Math.abs((Number(m.h) || 0) - sz[1]) > 4) { pushStage(); return; }
  const sm = windows.stageManager;
  let dropped = false;
  try {
    if (sm && !sm.isDestroyed() && sm.isVisible()) {
      let p = { x: Number(m.x) || 0, y: Number(m.y) || 0 };
      if (typeof screen.screenToDipPoint === 'function') p = screen.screenToDipPoint(p);
      const b = stage.narrowBounds || sm.getBounds();
      const d = screen.getPrimaryDisplay().bounds;
      const right = stageSideNow() === 'right';
      const colL = right ? b.x + b.width - 192 - 24 : b.x;
      const colR = right ? b.x + b.width : b.x + 192 + 24;
      const atSnapEdge = right ? p.x >= d.x + d.width - 2 : p.x <= d.x + 1;
      if (!atSnapEdge && p.x >= colL && p.x <= colR && p.y >= b.y && p.y <= b.y + b.height) {
        dropped = true;
        diag.log('stage-drag-shelve', { hwnd });
        stageQueue(() => stageShelveWindow(hwnd), 'drag-shelve');
      }
    }
  } catch { }
  if (!dropped) pushStage();
}
async function stageShelveWindow(hwnd, freshSnap) {
  if (!stage.on || !hwnd) return false;
  const key = String(hwnd);
  const w = (mcWindowCache || []).find((x) => x && String(x.hwnd) === key);
  if (!w) return false;
  if (freshSnap && freshSnap.path && freshSnap.rect) {
    liveWindowMeta.set(key, { path: freshSnap.path, rect: freshSnap.rect, t: Date.now() });
  }
  const wk = stageKeyOf(w);
  const otherSameAppVis = (mcWindowCache || []).some((x) => x && String(x.hwnd) !== key && !x.isMinimized && stageKeyOf(x) === wk);
  if (!otherSameAppVis) stage.activeKeys.delete(wk);
  const snap = (freshSnap && freshSnap.path && freshSnap.rect) ? freshSnap : await stageSnapFast(w);
  const meta = stageBuildMetaFromWins([w]);
  markClosedToBackground(w.hwnd);
  let st = stage.sets.find((x) => x.keys.length === 1 && x.keys[0] === wk);
  if (st) {
    if (!st.hwnds.includes(key)) st.hwnds.unshift(key);
    if (snap) {
      st.snap = snap;
      if (st.snapsByHwnd) st.snapsByHwnd.set(key, snap);
      st.thumbs = [snap.path, ...(st.thumbs || []).filter((p) => p !== snap.path)].filter(Boolean).slice(0, 3);
    }
    st.v = Date.now();
    stage.sets = [st, ...stage.sets.filter((x) => x !== st)];
  } else {
    const snapsByHwnd = new Map();
    if (snap) snapsByHwnd.set(key, snap);
    st = {
      id: `set-${++stage.seq}`,
      keys: meta.keys,
      apps: meta.apps,
      name: meta.name,
      hwnds: [key],
      snap,
      snapsByHwnd,
      thumbs: snap && snap.path ? [snap.path] : [],
      v: Date.now(),
    };
    stage.sets.unshift(st);
    stage.sets = stage.sets.slice(0, 12);
  }
  const slot = stageSlot(0, Math.min(stage.sets.length, STAGE_MAX));
  stage.swapping = true;
  try {
    if (genie && typeof genie.stageSwap === 'function') {
      await genie.stageSwap({
        outgoing: [{ hwnd: key, snap, target: slot, iconPath: meta.apps[0] ? meta.apps[0].iconPath : '' }],
        incoming: [],
        side: stageSideNow(),
        fx: stageAnimNow(),
        onBeforeStart: () => {
          stageSyncMinState([key], true);
          stage.landingIds.add(st.id);
          pushStage();
        },
        onLanded: () => {
          stage.landingIds.delete(st.id);
          pushStage();
        },
      });
    } else {
      stageSyncMinState([key], true);
      await win32.minimizeWindow(key).catch(() => null);
      pushStage();
    }
  } finally {
    stage.swapping = false;
    stage.swappingUntil = Date.now() + 420;
  }
  refreshWindowList();
  return true;
}
async function stageSplit(setId) {
  const st = stage.sets.find((x) => x.id === setId);
  if (!st || st.keys.length <= 1) return;
  const idx = stage.sets.indexOf(st);
  const byKey = new Map();
  for (const h of st.hwnds) {
    const w = (mcWindowCache || []).find((x) => x && String(x.hwnd) === String(h));
    if (!w) continue;
    const k = stageKeyOf(w);
    const list = byKey.get(k) || [];
    list.push(w);
    byKey.set(k, list);
  }
  const replacements = [];
  for (const [, wins] of byKey) {
    const meta = stageBuildMetaFromWins(wins);
    const t = resolveWindowThumbPath(wins[0]);
    replacements.push({
      id: `set-${++stage.seq}`,
      keys: meta.keys,
      apps: meta.apps,
      name: meta.name,
      hwnds: wins.map((w) => String(w.hwnd)),
      snap: t ? { path: t, rect: null } : null,
      thumbs: t ? [t] : [],
      v: Date.now(),
    });
  }
  stage.sets.splice(idx, 1, ...replacements);
  pushStage();
}
async function stageClose(setId) {
  const st = stage.sets.find((x) => x.id === setId || x.keys.includes(setId));
  if (!st) return;
  stage.sets = stage.sets.filter((x) => x !== st);
  pushStage();
  for (const h of st.hwnds) { try { await win32.closeWindow(h); } catch { } }
  setTimeout(refreshWindowList, 260);
}
async function stageCenterFg() {
  const fg = lastExternalFg && lastExternalFg.f && lastExternalFg.f.foregroundHwnd;
  if (!fg) return;
  try { await win32.tileWindow(fg, 'center'); } catch { }
}
async function stageRestoreAll() {
  const sets = stage.sets.splice(0);
  stage.fgKey = '';
  stage.activeKeys.clear();
  stage.landingIds.clear();
  stage.hovering = false;
  pushStage();
  const alive = new Set((mcWindowCache || []).map((w) => String(w.hwnd)));
  for (const st of sets.reverse()) for (const h of st.hwnds) if (alive.has(h)) { try { await win32.focusWindow(h); } catch { } }
  const fg = lastExternalFg && lastExternalFg.f && lastExternalFg.f.foregroundHwnd;
  if (fg) { try { await win32.focusWindow(fg); } catch { } }
  refreshWindowList();
}
let stageEdgeTimer = null;
function startStageEdgeWatch() {
  if (stageEdgeTimer) return;
  stageEdgeTimer = setInterval(() => {
    if (!stage.on) { clearInterval(stageEdgeTimer); stageEdgeTimer = null; return; }
    if (isGameGuardActive() || overlayActive) return;
    try { stageCoverCheck(lastSysInfoCache); } catch { }
  }, 50);
}
function stopStageEdgeWatch() {
  if (stageEdgeTimer) { clearInterval(stageEdgeTimer); stageEdgeTimer = null; }
}
function stageCoverCheck(si) {
  if (!stage.on) return;
  const sm = windows.stageManager;
  if (!sm || sm.isDestroyed()) return;
  // 1:1 macOS 全屏空间规则：进入真全屏（视频全屏 / F11 / 全屏游戏）时台前调度完全隐退且不响应边缘呼出，退出全屏立即恢复
  const trueFs = Boolean(lastIsTrueFs || (si && (si.isFullscreen || si.barCoverFs)));
  if (trueFs) {
    if (sm.isVisible()) sm.hide();
    return;
  }
  if (!sm.isVisible()) sm.showInactive();
  const b = sm.getBounds();
  const d = screen.getPrimaryDisplay().bounds;
  const side = stageSideNow();
  const hideMode = stageHideModeNow();
  const proc = String((si && si.foregroundProcess) || '').toLowerCase();
  const isDeskFg = !si || !si.foregroundHwnd || (proc === 'explorer' && !String(si.foregroundTitle || '').trim()) || stage.activeKeys.size === 0;
  const r = (!isDeskFg && si) ? si.fgRectDip : null;
  const cardLeft = side === 'right' ? (b.x + b.width - 192) : b.x;
  const cardRight = cardLeft + 192;
  const overlap = Boolean(r && !si.ownForeground && r.left < cardRight && r.right > cardLeft && r.bottom > b.y && r.top < b.y + b.height);
  const covered = hideMode === 'never' ? false : (hideMode === 'always' ? true : overlap);
  const cp = screen.getCursorScreenPoint();
  const atEdge = side === 'right'
    ? (cp.x >= d.x + d.width - 5 && cp.y > b.y && cp.y < b.y + b.height)
    : (cp.x <= d.x + 4 && cp.y > b.y && cp.y < b.y + b.height);
  const farFromStrip = side === 'right'
    ? (cp.x < d.x + d.width - 250)
    : (cp.x > d.x + 250);
  if (atEdge) stage.peekUntil = Date.now() + 1500;
  else if (farFromStrip && !stage.hovering && stage.peekUntil > 0 && Date.now() < stage.peekUntil - 1100) {
    // 刚弹出来还在移向卡片途中保留缓冲；若鼠标已远离侧栏区域则立刻收回，绝不死板遮挡最大化窗口 1.8 秒
  } else if (farFromStrip && !stage.hovering) {
    stage.peekUntil = 0;
  }
  stage.covered = covered;
  const hide = covered && !stage.hovering && Date.now() > stage.peekUntil;
  if (hide !== stage.hidden) { stage.hidden = hide; pushStage(); }
}

function syncOptionalOverlays() {
  if (!store) return;
  const s = store.getState().settings || {};
  refitStageManagerWindow();
  if (Boolean(s.stageManagerEnabled) !== stage.on) {
    stage.on = Boolean(s.stageManagerEnabled);
    if (stage.on) {
      stage.fgKey = '';
      stage.activeKeys.clear();
      stage.hidden = false;
      stage.peekUntil = Date.now() + 3400;
      startStageEdgeWatch();
      stageOnForeground(lastSysInfoCache, true);
      const existingKeys = new Set([...stage.activeKeys, ...stage.sets.flatMap((x) => x.keys)]);
      for (const w of mcWindowCache || []) {
        if (!w || !w.hwnd || !w.isMinimized) continue;
        const wk = stageKeyOf(w);
        if (!wk || existingKeys.has(wk)) continue;
        existingKeys.add(wk);
        const t = resolveWindowThumbPath(w);
        if (!t) requestMinSnap(w.hwnd);
        const meta = stageBuildMetaFromWins([w]);
        stage.sets.push({
          id: `set-${++stage.seq}`,
          keys: meta.keys,
          apps: meta.apps,
          name: meta.name,
          hwnds: [String(w.hwnd)],
          snap: t ? { path: t, rect: null } : null,
          thumbs: t ? [t] : [],
          v: Date.now(),
        });
        if (stage.sets.length >= 12) break;
      }
      pushStage({ justEnabled: true });
      if (windows.top && !windows.top.isDestroyed()) {
        const edgeTxt = stageSideNow() === 'right' ? '最右缘' : '最左缘';
        windows.top.webContents.send('island-alert', { title: 'macOS 台前调度已开启', body: `单击切换工作区，拖动卡片入屏可多应用合组，碰${edgeTxt}随时呼出` });
      }
    } else {
      stopStageEdgeWatch();
      stageRestoreAll();
    }
  } else if (stage.on) {
    stageCoverCheck(lastSysInfoCache);
    pushStage();
  }
  if (windows.stageManager && !windows.stageManager.isDestroyed()) {
    if (s.stageManagerEnabled) windows.stageManager.showInactive();
    else windows.stageManager.hide();
  }
  if (windows.widgets && !windows.widgets.isDestroyed()) {
    if (s.widgetsEnabled) { if (windows.widgets.__painted) windows.widgets.showInactive(); }
    else { if (widgetsEditing) setWidgetsEditing(false); windows.widgets.hide(); }
  }
}

// 再点一次菜单栏图标要关上（和 macOS 一样）：点图标那一下控制中心先失去焦点自己收起，接着这次点击又会把它打开——刚收起的就不再打开
let ccBlurHiddenAt = 0;
function toggleControlCenter(anchorX, fromTop) {
  if (!windows.controlCenter || windows.controlCenter.isDestroyed()) return;
  if (windows.controlCenter.isVisible()) {
    windows.controlCenter.hide();
  } else if (Date.now() - ccBlurHiddenAt < 350) {
    ccBlurHiddenAt = 0;
  } else {
    // 从哪块屏的菜单栏点的，就在哪块屏上打开（小屏/高缩放时自动收紧高度不越出底边）
    const display = fromTop && fromTop !== windows.top ? displayOfWin(fromTop) : screen.getPrimaryDisplay();
    const { x, y, width, height } = display.bounds;
    const ccWidth = Math.min(368, Math.max(280, width - 16));
    const ccHeight = Math.min(780, Math.max(380, height - MENUBAR_H - 12));
    let targetX = x + width - ccWidth - 12;
    if (typeof anchorX === 'number' && anchorX > 0) {
      targetX = Math.max(x + 8, Math.min(x + width - ccWidth - 8, Math.round(x + anchorX - ccWidth / 2)));
    }
    windows.controlCenter.setBounds({ x: targetX, y: y + MENUBAR_H + 4, width: ccWidth, height: ccHeight });
    // 弹出前先截下背后那一块（自己还没出来，截到的就是后面的桌面和窗口），页面里模糊后当背景——和 macOS 一样的毛玻璃。
    // 截图最多等 0.12 秒：截不到也照常弹出，用不透明的底
    const cc = windows.controlCenter;
    const pr = screen.dipToScreenRect(null, cc.getBounds());
    const shot = path.join(app.getPath('temp'), 'mac-glass-thumbs', 'cc-backdrop.jpg');
    // 弹出不闪：窗口先全透明再显示——Windows 显示窗口时先拿上次关掉时那一帧（旧背景、面板完整显示），
    // 页面换好新背景图、回到弹出动画第一帧以后才露出来（最多等 0.2 秒）
    const show = (p) => {
      if (cc.isDestroyed()) return;
      cc.setOpacity(0);
      const v = Date.now();
      cc.webContents.send('cc-backdrop', { path: p || '', v });
      cc.show();
      cc.focus();
      // 没拿到焦点（focus 事件没来）也别让面板一直停在透明的第一帧
      const reveal = () => {
        if (cc.isDestroyed() || !cc.isVisible()) return;
        cc.webContents.executeJavaScript(`(() => { const el = document.getElementById('cc-root'); if (el && el.classList.contains('pre-open')) { el.classList.remove('pre-open'); el.classList.add('opening'); } })()`).catch(() => { });
        cc.setOpacity(1);
      };
      // 等这一次（v 对得上）的背景准备好：IPC 和这里的脚本不保证谁先到
      const wait = `new Promise((res) => { const t0 = Date.now(); (function chk() { if (window.__ccReadyV === ${v}) return window.__ccReady.then(res); if (Date.now() - t0 > 150) return res(); setTimeout(chk, 4); })(); })` +
        `.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1)))))`;
      withTimeout(cc.webContents.executeJavaScript(wait, true), 220, 'cc-ready')
        .catch(() => 0).then(reveal);
    };
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; show(''); } }, 120);
    // 截图来晚了（已经用不透明的底弹出来）：不再中途换背景——面板颜色、透明度一变就是闪一下
    win32.screenRect(pr, 3, shot).then((p) => { if (!done) { done = true; clearTimeout(timer); show(p); } });
  }
}

function syncQuickLookDaemon() {
  const enabled = store && store.getState().settings.quickLookEnabled !== false;
  if (enabled) {
    try { win32.setWinMoveHandler(stageOnWinMove); } catch { }
    win32.startQuickLookDaemon(
      (filePath, origin) => showQuickLook(filePath, true, origin),
      (hwnd) => {
        if (genie) {
          const info = Array.isArray(mcWindowCache) ? mcWindowCache.find((w) => w && String(w.hwnd) === String(hwnd)) : null;
          const meta = liveWindowMeta.get(String(hwnd));
          // 点的是窗口右上角的 ✕（抖音这类软件的「关闭」其实是最小化、自己留在后台）：按关闭处理——
          // 不播神奇效果、不放进程序坞右边的最小化区，应用照常在后台运行（Dock 小圆点、托盘图标都在，点一下就回来）
          // Dock「隐藏」收起来的：不播动画
          if (closedToBg.has(String(hwnd))) { refreshWindowList(); return; }
          if (Date.now() < massMinUntil) { closedToBg.add(String(hwnd)); refreshWindowList(); return; }
          // 刚刚 700ms 内用户点了这个窗口的右上角区域（fg-snap 命中）：确定是单窗点「—」而非 Win+D 显示桌面，0ms 立即播动画不攒批！
          const snappedAt = fgSnapAt.get(String(hwnd)) || 0;
          if (Date.now() - snappedAt < 700 && !minBatch) {
            handleNativeMin(hwnd, meta, info);
            return;
          }
          // 先攒 20 毫秒（Win+D 显示桌面在同一批 1~12ms 内发完所有 HWND）：既能精准识别显示桌面，又消除原先 90ms 空白闪屏断层
          if (!minBatch) {
            minBatch = { list: [], timer: setTimeout(() => {
              const b = minBatch; minBatch = null;
              const procs = new Set(b.list.map((x) => (x.info && x.info.processName) || x.hwnd));
              if (b.list.length >= 3 || (b.list.length >= 2 && procs.size >= 2)) {
                massMinUntil = Date.now() + 1500;
                diag.log('min-mass', { n: b.list.length });
                b.list.forEach((x) => closedToBg.add(String(x.hwnd)));
                refreshWindowList();
                return;
              }
              b.list.forEach((x) => x.run());
            }, 20) };
          }
          minBatch.list.push({ hwnd, info, run: () => { if (closedToBg.has(String(hwnd))) refreshWindowList(); else handleNativeMin(hwnd, meta, info); } });
        }
      },
      (hwnd, overlay, fs) => {
        noteForegroundForDesktop(hwnd);
        setScreenshotOverlay(overlay);
        if (!overlay && typeof fs === 'boolean') applyGameFullscreenInstant(fs);
      }
    );
  } else {
    win32.stopQuickLookDaemon();
  }
}

function handleNativeMin(hwnd, meta, info) {
        {
          const proc = info && String(info.processName || '').toLowerCase();
          let close = minimizedByCloseButton(hwnd, meta);
          // 点一下关闭，软件同时收起好几个窗口（抖音：主窗口 + 另一个窗口）：同一时刻、同一个软件的都算关闭
          if (!close && proc && lastCloseMin.proc === proc && Date.now() - lastCloseMin.t < 1500) close = true;
          diag.log('min-native', { snap: Boolean(meta && meta.path), age: meta ? Date.now() - (meta.t || 0) : -1, p: proc, close, known: Boolean(info) });
          if (close) {
            if (proc) lastCloseMin = { proc, t: Date.now() };
            markClosedToBackground(hwnd);
            refreshWindowList();
            return;
          }
          if (!info) {
            // 窗口列表里没有的窗口（软件的附属窗口、刚冒出来的窗口）：先看一眼是不是同一刻点了关闭、它是不是真的应用窗口，
            // 再决定播不播动画——不然它会飞进程序坞右边的最小化区，留一个点不开的格子
            setTimeout(async () => {
              if (Date.now() - lastCloseMin.t < 1500) { markClosedToBackground(hwnd); refreshWindowList(); return; }
              try { await refreshWindowList(); } catch { }
              const info2 = Array.isArray(mcWindowCache) ? mcWindowCache.find((w) => w && String(w.hwnd) === String(hwnd)) : null;
              if (!info2) return;
              const p2 = String(info2.processName || '').toLowerCase();
              if (p2 && lastCloseMin.proc === p2 && Date.now() - lastCloseMin.t < 1500) { markClosedToBackground(hwnd); refreshWindowList(); return; }
              genie.onNativeMinimize(hwnd, meta, info2);
            }, 120);
            return;
          }
          genie.onNativeMinimize(hwnd, meta, info);
        }
}

// ───────────── 桌面交互（和 macOS 一样） ─────────────
// · 单击墙纸显示桌面：桌面上有窗口开着时，单击墙纸空白处 → 窗口全部让开（显示桌面）；再单击一次 → 回来
// · 右键桌面空白处 → 访达桌面那样的菜单（新建文件夹 / 更改墙纸 / 整理 / 整理方式 / 显示设置 / 更多选项）
//   按住 Shift 右键、或点在图标上，还是 Windows 原来的菜单
let desktopRevealed = false;
let desktopMenuAt = null; // 物理像素，「更多选项…」在这里重新右键一次
let desktopMenuDip = null;
let desktopMenuOwner = null; // 小组件借用这个菜单窗口时，选中结果发回给它（小组件窗口在最底层，菜单会被别的窗口挡住）

// 显卡不可用（虚拟机、远程桌面、显卡驱动坏了，Chromium 退回软件渲染）：神奇效果 / 缩放效果是 WebGL 画的，
// 软件渲染下要么画不出来、要么一卡一卡，还会拖慢最小化（等 350ms 超时才真的最小化）。这时改用 Windows 自己的最小化动画
global.__mgNoGpu = false;
function checkGpu() {
  let st = {};
  try { st = app.getGPUFeatureStatus() || {}; } catch { }
  const ok = (k) => /^enabled/.test(String(st[k] || ''));
  const noGpu = !(ok('gpu_compositing') && ok('webgl'));
  if (noGpu === global.__mgNoGpu) return;
  global.__mgNoGpu = noGpu;
  diag.log('gpu-status', { noGpu, compositing: st.gpu_compositing, webgl: st.webgl });
  try { syncDesktopMouse(); } catch { }
  try { if (genie && genie.syncSystemAnimation) genie.syncSystemAnimation(); } catch { }
}

function syncDesktopMouse() {
  const s0 = store && store.getState().settings;
  const s = s0 && global.__mgNoGpu ? { ...s0, minimizeEffect: 'none' } : s0;
  // 标题栏「—」的神奇效果也靠这个钩子接管点击
  // 同一个进程还管「普通窗口不能拖进 / 跑到菜单栏下面」。最大化、全屏的窗口不管（菜单栏照样自动收起）
  const barDip = MENUBAR_H;
  const want = s && (s.desktopMacMenu !== false || s.clickWallpaperReveal !== false || s.minimizeEffect !== 'none' || barDip > 0);
  const key = want ? `${s.minimizeEffect !== 'none' ? 'min' : 'nomin'}|${barDip}` : '';
  if (key === syncDesktopMouse.key && win32.isDesktopMouseRunning && win32.isDesktopMouseRunning()) return;
  syncDesktopMouse.key = key;
  if (want) win32.startDesktopMouse(onDesktopMouseEvent, { barDip, noMin: s.minimizeEffect === 'none' });
  else win32.stopDesktopMouse();
}

// ---------- 妙控鼠标 / 触控板左右轻扫：在铺满屏幕的窗口之间整屏滑动切换（和 macOS 在全屏应用之间切换一样） ----------
// 顺序按窗口第一次铺满屏幕的先后排（和 macOS 新的全屏空间加在最右边一样）；到头了往那边拽一下再弹回来
const spaceOrder = new Map();
let spaceSeq = 0;
let spaceBusy = false;
let spaceShownResolve = null;
let spaceDoneResolve = null;
function spaceParkRect(w) {
  const d = screen.getPrimaryDisplay();
  const b = w.getBounds();
  return { x: d.bounds.x, y: d.bounds.y + d.bounds.height + 6000, width: b.width, height: b.height };
}
function createSpaceSlideWindow() {
  const d = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y + d.bounds.height + 6000, width: d.bounds.width, height: d.bounds.height,
    frame: false, titleBarStyle: 'hidden', transparent: false, backgroundColor: '#000000', roundedCorners: false, thickFrame: false,
    resizable: false, movable: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver', 5);
  win.setIgnoreMouseEvents(true);
  win.loadFile(path.join(__dirname, 'renderer', 'space-slide.html'));
  // 一直「显示」着停在屏幕外：用的时候只挪位置，不用现开窗口
  win.webContents.once('did-finish-load', () => { try { win.showInactive(); } catch { } });
  windows.spaceSlide = win;
  return win;
}
ipcMain.on('space-slide-shown', () => { if (spaceShownResolve) spaceShownResolve(); });
ipcMain.on('space-slide-done', () => { if (spaceDoneResolve) spaceDoneResolve(); });

// 远程排查：global.__mgSpace(dx) 模拟一次轻扫（光标所在的屏）
global.__mgSpace = (dx) => { const p = screen.getCursorScreenPoint(); const q = screen.dipToScreenPoint(p); return spaceSwipe({ dx, x: q.x, y: q.y, ms: 0 }); };
async function spaceSwipe(msg) {
  const s = store.getState().settings || {};
  if (s.swipeSpaces === false || spaceBusy || overlayActive || isGameGuardActive() || isQuitting) return;
  const win = windows.spaceSlide;
  if (!win || win.isDestroyed() || win.webContents.isLoading()) return;
  spaceBusy = true;
  try {
    const dipPt = screen.screenToDipPoint({ x: Number(msg.x) || 0, y: Number(msg.y) || 0 });
    const disp = screen.getDisplayNearestPoint(dipPt);
    const pb = screen.dipToScreenRect(null, disp.bounds);
    const all = (mcWindowCache || []).filter((w) => w && w.hwnd && !w.isMinimized);
    const rects = all.length ? await win32.windowRects(all.map((w) => w.hwnd)).catch(() => []) : [];
    const rectMap = new Map();
    (Array.isArray(rects) ? rects : []).forEach((r) => { if (r && r.ok && r.rect) rectMap.set(String(r.hwnd), r.rect); });
    // 这块屏上铺满的窗口：最大化的，或者整块屏那么大（真全屏）
    const full = all.filter((w) => {
      const r = rectMap.get(String(w.hwnd));
      if (!r) return false;
      const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
      if (cx < pb.x || cx >= pb.x + pb.width || cy < pb.y || cy >= pb.y + pb.height) return false;
      return w.isMaximized || (r.right - r.left >= pb.width - 4 && r.bottom - r.top >= pb.height - 4);
    });
    for (const w of full) if (!spaceOrder.has(String(w.hwnd))) spaceOrder.set(String(w.hwnd), ++spaceSeq);
    full.sort((a, b) => spaceOrder.get(String(a.hwnd)) - spaceOrder.get(String(b.hwnd)));
    const fg = String((lastSysInfoCache && lastSysInfoCache.foregroundHwnd) || '');
    const dir = Number(msg.dx) > 0 ? 1 : -1;
    const idx = full.findIndex((w) => String(w.hwnd) === fg);
    diag.log('space-swipe', { dx: msg.dx, ms: msg.ms, n: full.length, idx, dir });
    if (idx < 0) {
      // 现在不在铺满的窗口上（普通桌面）：往右轻扫进第一个铺满的窗口，不播过场
      if (dir > 0 && full[0]) await win32.focusWindow(full[0].hwnd);
      return;
    }
    const target = full[idx + dir] || null;
    const ids = [fg, target && target.hwnd].filter(Boolean);
    const caps = await win32.captureMany(ids, Math.round(pb.width)).catch(() => []);
    const urlOf = (h) => {
      const c = (Array.isArray(caps) ? caps : []).find((x) => x && x.ok && String(x.hwnd) === String(h));
      return c && c.path ? `${require('url').pathToFileURL(c.path).href}?t=${Date.now()}` : '';
    };
    const fromUrl = urlOf(fg);
    if (!fromUrl) { if (target) await win32.focusWindow(target.hwnd); return; }
    const shown = new Promise((r) => { spaceShownResolve = r; setTimeout(r, 500); });
    const done = new Promise((r) => { spaceDoneResolve = r; setTimeout(r, 1300); });
    win.webContents.send('space-slide', { from: fromUrl, to: target ? urlOf(target.hwnd) : '', dir });
    await shown;
    spaceShownResolve = null;
    // 第一帧画好了再挪上来盖住屏幕，然后在下面把目标窗口切到前台
    win.setBounds({ x: disp.bounds.x, y: disp.bounds.y, width: disp.bounds.width, height: disp.bounds.height });
    win.moveTop();
    if (target) win32.focusWindow(target.hwnd).catch(() => { });
    await done;
    spaceDoneResolve = null;
  } catch (e) {
    diag.log('space-swipe-error', String(e && e.message));
  } finally {
    try { if (win && !win.isDestroyed()) win.setBounds(spaceParkRect(win)); } catch { }
    spaceBusy = false;
  }
}

// 程序坞的菜单 / 堆栈 / 窗口列表开着（程序坞窗口只有底下一条，点上面它收不到）
let dockPopupOpenNow = false;
// 点桌面那一下有没有先关掉了 MacGlass 的菜单 / 弹出面板：有的话这一下只算「关菜单」，不推开窗口（和 macOS 一样，要再点一下）
let popupDismissAt = 0;
const POPUP_PAGE_RE = /(control-center|startmenu|spotlight|launchpad|mission-control|force-quit|quicklook|context-menu|switcher)\.html/;
// 面板关掉后「还前台」走 bridge，可能要几百毫秒才落地；这期间用户又开了另一个面板（关聚焦马上开启动台），
// 落地的那一下会让新面板失焦，新面板一失焦就收起——看起来像「点了没反应」。
// 所以：还前台还在路上时，新显示的面板失焦先不收，等还前台落地后把焦点还给新面板
let refocusStartedAt = 0;
let refocusBusyUntil = 0;
let refocusReclaim = null;
function overlayBlurShouldHide(win) {
  // 刚弹出来不到 0.3 秒就失焦：人不可能这么快去点别处，是别的程序 / 系统把前台抢走了（比如前台窗口刚关、系统把前台还给别人）。
  // 把焦点拿回来，别当成「点了外面」收起——不然就是开了一闪就关
  if (Date.now() - (win.__shownAt || 0) < 300) {
    // 每次打开只抢回一次：两个窗口来回抢焦点时不打转
    if (win.__earlyRefocusFor === win.__shownAt) return false;
    win.__earlyRefocusFor = win.__shownAt;
    setTimeout(() => { if (!win.isDestroyed() && win.isVisible() && !win.isFocused()) win.focus(); }, 0);
    try { diag.log('overlay-early-blur', String(win.webContents.getURL()).split('/').pop()); } catch { }
    return false;
  }
  if (Date.now() < refocusBusyUntil && (win.__shownAt || 0) >= refocusStartedAt) {
    refocusReclaim = win;
    // 已经落地了（在收尾的宽限期里）：马上把焦点拿回来
    if (!refocusInFlight) setTimeout(() => { if (refocusReclaim === win) { refocusReclaim = null; if (!win.isDestroyed() && win.isVisible()) win.focus(); } }, 0);
    try { diag.log('overlay-blur-kept', String(win.webContents.getURL()).split('/').pop()); } catch { }
    return false;
  }
  return true;
}
let refocusInFlight = false;
function refocusBack(target) {
  refocusStartedAt = Date.now();
  refocusBusyUntil = Date.now() + 2500;
  refocusInFlight = true;
  return win32.focusWindow(target).catch(() => { }).finally(() => {
    refocusInFlight = false;
    refocusBusyUntil = Date.now() + 250; // blur 事件可能比回话晚到一点
    const w = refocusReclaim;
    refocusReclaim = null;
    if (w && !w.isDestroyed() && w.isVisible()) w.focus();
  });
}
app.on('browser-window-created', (_, bw) => {
  bw.on('show', () => { bw.__shownAt = Date.now(); });
  const note = () => {
    try { if (!bw.isDestroyed() && bw.isVisible() && POPUP_PAGE_RE.test(bw.webContents.getURL())) popupDismissAt = Date.now(); } catch { }
  };
  bw.on('blur', note);
  bw.on('hide', note);
  // 弹出层（调度中心、启动台、控制中心、聚焦搜索…）要拿到真正的键盘焦点：从快捷键（bridge 的键盘钩子）、
  // 热角这些「不是点 MacGlass」的地方打开时，Windows 不让后台进程抢前台，win.focus() 悄悄失败，
  // 页面以为自己有焦点，Esc、方向键却打到了后面的窗口。所以每次 focus 之后再让 bridge 设一次真正的前台
  const origFocus = bw.focus.bind(bw);
  let realFocusTimer = null;
  let prevFg = '';
  // 关掉以后：前台还停在这个藏起来的窗口上（没有点别的窗口、也没有切到别的应用），就把前台还给打开前的那个窗口，
  // 和 macOS 一样，不然键盘打字没地方去
  // 同一次关闭有时连着来两个 hide（先 hide 再 setOpacity/hide 收尾）：第二个已经没有 prevFg 了，
  // 以前会再排一次「还给 MacGlass 自己」，把第一次还给应用的前台抢走（关掉聚焦搜索后打字没反应）。合成一次
  let refocusTimer = null;
  // 别叫 refocusBack：以前和外面的 refocusBack() 函数同名，把它盖住了，关掉面板时调用的是个字符串，报错被吞，前台一直没还回去
  let pendingBack = '';
  // 这一次显示有没有真的拿到过键盘焦点：开机预热（透明地 showInactive 一下）、不抢焦点的显示，藏起来时不用「还前台」——
  // 以前预热的启动台一收起就把前台抢给 MacGlass，刚开机正在用的窗口打字没反应
  let hadFocus = false;
  bw.on('show', () => { hadFocus = bw.isFocused(); });
  bw.on('focus', () => { hadFocus = true; });
  bw.on('hide', () => {
    const back = prevFg || (refocusTimer ? pendingBack : '');
    prevFg = '';
    try { if (!FOCUS_PAGE_RE.test(bw.webContents.getURL())) return; } catch { return; }
    if (!hadFocus && !refocusTimer) { diag.log('overlay-refocus', { w: String(bw.webContents.getURL()).split('/').pop(), skip: 'never-focused' }); return; }
    hadFocus = false;
    clearTimeout(refocusTimer);
    pendingBack = back;
    refocusTimer = setTimeout(async () => {
      refocusTimer = null;
      try {
        if (isQuitting) return;
        const si = await win32.getSystemInfo();
        // 关了这个马上又开了另一个面板（关聚焦接着开启动台、关调度中心接着开控制中心）：新面板正在拿焦点，
        // 这时候「还前台」会把它抢走，新面板一失焦就自己收起（以前只看「有焦点的」，新面板刚显示还没拿到焦点就漏了）
        const ours = BrowserWindow.getAllWindows().some((w) => w !== bw && !w.isDestroyed() && w.isVisible() && w.getOpacity() > 0.01 && POPUP_PAGE_RE.test(w.webContents.getURL()) && !/switcher\.html|context-menu\.html/.test(w.webContents.getURL()) || (w !== bw && !w.isDestroyed() && w.isVisible() && w.isFocused() && FOCUS_PAGE_RE.test(w.webContents.getURL())));
        // 桌面右键菜单刚弹出来（还没拿到焦点）也算：不然这一下把前台还走，菜单一失焦就自己关了
        const skip = !si || !si.fgSelf ? 'other-app' : Date.now() - userActedAt < 3000 ? 'acted' : (ours || desktopMenuOpen) ? 'ours' : '';
        if (skip) { diag.log('overlay-refocus', { w: String(bw.webContents.getURL()).split('/').pop(), skip }); return; }
        // 打开时没记到原来的窗口（从一个面板直接切到另一个面板，打开那一刻前台还是 MacGlass 自己）：
        // 还给最后一个在前台的别的窗口，不是一律还给桌面——以前这样会把 Windows 本来会自己恢复的那个窗口挤掉
        const target = back || fgMru[0] || 'shell';
        diag.log('overlay-refocus', { w: String(bw.webContents.getURL()).split('/').pop(), back: target, guess: !back || undefined });
        refocusBack(target);
      } catch { }
    }, 160);
  });
  // 打开前在前台的窗口：显示的那一刻记下（系统信息每半秒刷新，这时候还是打开前的样子）
  const notePrev = () => { try { const si = lastSysInfoCache; if (si && !si.fgSelf && si.foregroundHwnd) prevFg = String(si.foregroundHwnd); } catch { } };
  bw.on('show', notePrev);
  bw.focus = () => {
    if (!prevFg) notePrev();
    origFocus();
    try { if (!FOCUS_PAGE_RE.test(bw.webContents.getURL())) return; } catch { return; }
    clearTimeout(realFocusTimer);
    realFocusTimer = setTimeout(() => {
      if (bw.isDestroyed() || !bw.isVisible()) return;
      const h = getWinHwnd(bw);
      if (h) win32.focusWindow(h).then(() => { if (!bw.isDestroyed() && bw.isVisible() && bw.isFocused()) bw.webContents.focus(); }, () => { });
    }, 16);
  };
});
let userActedAt = 0;
const FOCUS_PAGE_RE = /(control-center|startmenu|spotlight|launchpad|mission-control|force-quit|switcher|settings|feedback|stage-manager)\.html/;
function onDesktopMouseEvent(msg) {
  const s = store && store.getState().settings;
  // 钩子只在菜单栏菜单 / 程序坞菜单开着时报 any-down：这一下按下就是来关菜单的
  if (msg && msg.event === 'any-down') popupDismissAt = Date.now();
  if (msg && msg.event === 'any-down' && dockPopupOpenNow && windows.dock && !windows.dock.isDestroyed()) {
    const p = physicalToTopClient(msg.x, msg.y, windows.dock);
    if (p) {
      const b = windows.dock.getBounds();
      windows.dock.webContents.send('outside-down', { x: p.x, y: p.y, inside: p.x >= 0 && p.y >= 0 && p.x < b.width && p.y < b.height, b: msg.b });
    }
  }
  // 桌面右键菜单开着时按在菜单窗口外面：马上关（以前只靠失焦：右键桌面时系统常常不让菜单真正拿到前台，再点桌面前台没变，要点好几下才关）
  if (msg && msg.event === 'any-down' && desktopMenuOpen && windows.desktopMenu && !windows.desktopMenu.isDestroyed()) {
    const dm = windows.desktopMenu;
    const p = physicalToTopClient(msg.x, msg.y, dm);
    const b = dm.getBounds();
    const inside = p && p.x >= 0 && p.y >= 0 && p.x < b.width && p.y < b.height;
    if (!inside && Date.now() - desktopMenuShownAt > 150) { desktopMenuBlurred = true; dm.webContents.send('desktop-menu-close'); }
  }
  if (msg && msg.event === 'any-down') {
    // 菜单栏的菜单开着时点了任意地方：告诉每条菜单栏（点在它自己窗口外面就收起菜单）
    for (const w of allTops()) {
      if (!w || w.isDestroyed()) continue;
      const p = physicalToTopClient(msg.x, msg.y, w);
      if (!p) continue;
      const b = w.getBounds();
      const inside = p.x >= 0 && p.y >= 0 && p.x < b.width && p.y < b.height;
      w.webContents.send('outside-down', { x: p.x, y: p.y, inside, b: msg.b });
    }
    return;
  }
  if (msg && msg.event === 'hswipe') { spaceSwipe(msg); return; }
  if (msg && msg.event === 'min-click') {
    // 窗口标题栏上的「—」：钩子已经把这次点击接过来了，这里一定要把窗口最小化（有神奇效果就带效果）
    const hwnd = String(msg.hwnd || '');
    if (!hwnd) return;
    diag.log('min-click', { hwnd, fx: s && s.minimizeEffect });
    // 钩子在按下「—」那一刻就截好了图（msg.path / msg.rect）：直接用，松手动画马上开始。
    // 没截到再看轮询里 1 秒内的前台快照
    let fresh = null;
    if (msg.path && msg.rect && genie) fresh = { path: msg.path, rect: genie.toDip(msg.rect) };
    if (!fresh) {
      const meta = liveWindowMeta.get(hwnd);
      fresh = meta && meta.path && meta.rect && Date.now() - (meta.t || 0) < 1000 ? meta : null;
    }
    const info = Array.isArray(mcWindowCache) ? mcWindowCache.find((w) => w && String(w.hwnd) === hwnd) : null;
    if (stage.on && info && !isGameWinInfo(info)) {
      stageQueue(() => stageShelveWindow(hwnd, fresh).catch(() => win32.minimizeWindow(hwnd).catch(() => { })), 'shelve');
      return;
    }
    const run = genie ? genie.minimize(hwnd, fresh, info) : win32.minimizeWindow(hwnd);
    Promise.resolve(run).catch(() => win32.minimizeWindow(hwnd).catch(() => { }));
    return;
  }
  if (msg && msg.event === 'desktop-drop') {
    // 桌面上拖完图标：压到菜单栏下面的马上挪开（以前要等定时检查，最多 4 秒）
    setTimeout(() => tidyDesktopIcons(false), 250);
    return;
  }
  if (msg && msg.event === 'window-hide') {
    // 最小化后又缩回托盘的窗口：Dock 上的最小化格子马上撤掉
    const h = String(msg.hwnd || '');
    if (h && Array.isArray(mcWindowCache) && mcWindowCache.some((w) => w && String(w.hwnd) === h)) refreshWindowList();
    return;
  }
  if (msg && msg.event === 'fg-snap') {
    // 点在窗口右上角按钮那块时钩子补截的一张（自己画按钮的软件点「—」也有最新的图）：同时立刻预热到 Genie WebGL 显存
    if (genie && msg.hwnd && msg.path && msg.rect) {
      const k = String(msg.hwnd);
      liveWindowMeta.set(k, { path: msg.path, rect: genie.toDip(msg.rect), t: Date.now() });
      fgSnapAt.set(k, Date.now());
      if (genie.prewarm) genie.prewarm(k, msg.path);
    }
    return;
  }
  if (!s || overlayActive || isGameGuardActive()) return;
  if (msg.event === 'desktop-click') {
    if (dockPopupOpenNow && windows.dock && !windows.dock.isDestroyed()) {
      try { windows.dock.webContents.send('outside-down', { x: -1, y: -1, inside: false, b: 'left' }); } catch { }
      popupDismissAt = Date.now();
      return;
    }
    if (s.clickWallpaperReveal === false && !stage.on) return;
    if (desktopMenuOpen) return;
    // 450 毫秒内 = 同一次点击的按下（松开才报 desktop-click）；关掉菜单后马上再点一下照常推开
    if (Date.now() - popupDismissAt < 450) { popupDismissAt = 0; return; }
    // 1:1 macOS 台前调度点击桌面行为：将当前舞台整组平滑收归侧栏露出干净桌面（侧栏保持可见），再点桌面一键飞回
    if (stage.on) {
      stageQueue(() => stageToggleDesktopReveal(), 'desktop-reveal');
      return;
    }
    const anyOpen = Array.isArray(mcWindowCache) && mcWindowCache.some((w) => w && !w.isMinimized);
    if (desktopRevealed || anyOpen) {
      desktopRevealed = !desktopRevealed;
      const on = desktopRevealed;
      win32.revealDesktop(on ? 'on' : 'off').then((r) => {
        diag.log('desktop-click', { mode: on ? 'reveal' : 'restore', moved: r && r.moved, frames: r && r.frames, maxGapMs: r && r.maxGapMs, hung: r && r.hung });
        // 一个窗口都没推开（全是最小化的）：状态不算
        if (on && r && r.moved === 0) desktopRevealed = false;
      }).catch(() => { });
    }
  } else if (msg.event === 'desktop-menu') {
    if (s.desktopMacMenu === false) {
      // 设置里关了：把这次右键原样还给资源管理器
      win32.desktopNativeMenu(msg.x, msg.y);
      return;
    }
    openDesktopMenu(msg.x, msg.y);
  }
}

// 前台换成了真正的应用窗口：之前「显示桌面」的状态就不算了
// macOS：点了边上露出的那条窗口、或打开了别的应用，推开的窗口都滑回来
function noteForegroundForDesktop(hwnd) {
  if (!desktopRevealed || !hwnd) return;
  if (Array.isArray(mcWindowCache) && mcWindowCache.some((w) => w && String(w.hwnd) === String(hwnd))) {
    desktopRevealed = false;
    win32.revealDesktop('off').then((r) => diag.log('desktop-click', { mode: 'restore-fg', moved: r && r.moved })).catch(() => { });
  }
}

// 右键菜单要「一按就出来」（1.0.5）：窗口启动时就建好、一直显示着停在屏幕外很远处，打开菜单只是挪个位置。
// 以前每次从隐藏状态 show 一个透明窗口，Windows 上第一帧要等几百毫秒；第一次右键还要先加载页面
let desktopMenuOpen = false;
const topMenusOpen = new Set(); // 开着菜单的菜单栏窗口（webContents id）
// 全局鼠标钩子报「按下了哪里」（any-down）：菜单栏菜单、程序坞弹层、桌面右键菜单开着时才报，点外面就收起
function syncMouseTap() {
  if (win32.desktopMouseTap) win32.desktopMouseTap(topMenusOpen.size > 0 || dockPopupOpenNow || desktopMenuOpen);
}
let desktopMenuShownAt = 0;
function parkDesktopMenu(win) {
  if (!win || win.isDestroyed()) return;
  const b = screen.getPrimaryDisplay().bounds;
  win.setBounds({ x: b.x + Math.round(b.width / 2), y: b.y + b.height + 6000, width: 300, height: 300 });
  if (!win.isVisible()) win.showInactive();
}
function createDesktopMenuWindow() {
  const win = new BrowserWindow({
    type: 'toolbar', // 一直显示着也不出现在 Alt+Tab 里
    width: 300,
    height: 300,
    frame: false,
    transparent: true,
    roundedCorners: false,
    thickFrame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.setAlwaysOnTop(true, 'pop-up-menu');
  win.loadFile(path.join(__dirname, 'renderer', 'context-menu.html'));
  win.on('blur', () => {
    if (!desktopMenuOpen) return;
    // 刚弹出来那一下系统会短暂把焦点拿走（后台程序抢前台受限，我们再强制拿回来）：这不是用户点了别处，不能关
    const left = 600 - (Date.now() - desktopMenuShownAt);
    if (left > 0) {
      // 宽限期过了再看一眼：那时焦点还不在菜单上（真点了别处），照样关
      setTimeout(() => {
        if (desktopMenuOpen && !win.isDestroyed() && BrowserWindow.getFocusedWindow() !== win) { desktopMenuBlurred = true; win.webContents.send('desktop-menu-close'); }
      }, left + 50);
      return;
    }
    desktopMenuBlurred = true; // 点到别处关的：前台已经是点的那个，不用还
    win.webContents.send('desktop-menu-close');
  });
  win.webContents.once('did-finish-load', () => { if (!desktopMenuOpen) parkDesktopMenu(win); });
  windows.desktopMenu = win;
  return win;
}

function desktopMenuItems() {
  const s = store.getState().settings;
  // 照 macOS 访达的桌面右键菜单：新建文件夹 / 更改墙纸 / 编辑小组件 / 排序方式 / 整理 / 整理方式；Windows 自己的菜单收在最后的「更多选项」里
  const keep = s.deskSortBy || '';
  const sorted = ['name', 'kind', 'modified', 'created', 'size'].includes(keep); // 一直按名称…排着：「整理」「整理方式」和 macOS 一样变灰
  // 「刷新」放在第二个（Windows 用户最常用）；右键后直接按 E 也能刷新（和 Windows 的「刷新(E)」一样，只是不显示字母）
  const items = [{ id: 'new-folder', label: '新建文件夹' }, { id: 'refresh', label: '刷新', key: 'KeyE' }];
  if (deskClipHasFiles) items.push({ id: 'paste', label: '粘贴项目' });
  items.push(
    { sep: true },
    { id: 'wallpaper', label: '更改壁纸…' },
    { id: 'widgets', label: '编辑小组件…' },
    { sep: true },
    {
      label: '排序方式',
      submenu: [
        { id: 'keep:', label: '无', checked: keep === '' },
        { id: 'keep:grid', label: '对齐网格', checked: keep === 'grid' },
        { sep: true },
        { id: 'keep:name', label: '名称', checked: keep === 'name' },
        { id: 'keep:kind', label: '种类', checked: keep === 'kind' },
        { id: 'keep:modified', label: '修改日期', checked: keep === 'modified' },
        { id: 'keep:created', label: '创建日期', checked: keep === 'created' },
        { id: 'keep:size', label: '大小', checked: keep === 'size' },
      ],
    },
    { id: 'tidy', label: '整理', disabled: sorted },
    {
      label: '整理方式',
      disabled: sorted,
      submenu: [
        { id: 'sort:name', label: '名称' },
        { id: 'sort:kind', label: '种类' },
        { id: 'sort:modified', label: '修改日期' },
        { id: 'sort:created', label: '创建日期' },
        { id: 'sort:size', label: '大小' },
      ],
    },
    { sep: true },
    { id: 'native', label: '更多选项…' },
  );
  return items;
}

let lastDeskMenuSize = { mw: 214, mh: 264, sw: 164, sh: 164, rowY: 168 };
function applyDesktopMenuBounds(win, size) {
  if (!win || win.isDestroyed() || !desktopMenuDip || !size) return null;
  const pad = 44; // 给阴影留够边（阴影模糊 28px + 下移 10px）
  const p = { x: Math.round(desktopMenuDip.x), y: Math.round(desktopMenuDip.y) };
  const b = screen.getDisplayNearestPoint(p).bounds;
  const mw = Math.ceil(size.mw), mh = Math.ceil(size.mh), sw = Math.ceil(size.sw || 0), sh = Math.ceil(size.sh || 0);
  const menuX = p.x + mw <= b.x + b.width - 4 ? p.x : p.x - mw;
  const menuY = p.y + mh <= b.y + b.height - 4 ? p.y : Math.max(b.y + MENUBAR_H, p.y - mh);
  const subOnRight = menuX + mw + sw <= b.x + b.width - 4;
  const winX = (subOnRight ? menuX : menuX - sw) - pad;
  const winY = menuY - pad;
  const W = mw + sw + pad * 2;
  const H = Math.max(mh, (size.rowY || 0) + sh) + pad * 2;
  desktopMenuOpen = true;
  desktopMenuShownAt = Date.now();
  syncMouseTap();
  win.setBounds({ x: winX, y: winY, width: W, height: Math.min(H, b.height) });
  if (!win.isVisible()) win.show();
  win.focus();
  const mh2 = getWinHwnd(win);
  if (mh2) win32.focusWindow(mh2).then(() => { if (!win.isDestroyed() && desktopMenuOpen) { win.focus(); win.webContents.focus(); } }, () => { });
  return { menuLeft: menuX - winX, menuTop: pad, subOnRight };
}

function openDesktopMenu(px, py) {
  // 右键桌面时如果程序坞右键菜单/弹窗正开着，先同步收起程序坞菜单
  if (dockPopupOpenNow && windows.dock && !windows.dock.isDestroyed()) {
    try { windows.dock.webContents.send('outside-down', { x: -1, y: -1, inside: false, b: 'right' }); } catch { }
  }
  let win = windows.desktopMenu;
  if (!win || win.isDestroyed()) win = createDesktopMenuWindow();
  desktopMenuOwner = null;
  desktopMenuAt = { x: px, y: py };
  // 菜单会抢前台（要接键盘）：记下原来的前台窗口，关菜单后还给它
  desktopMenuPrevFg = (lastSysInfoCache && !lastSysInfoCache.fgSelf && lastSysInfoCache.foregroundHwnd) || '';
  deskPin = { x: px, y: py, at: Date.now(), action: false };
  desktopMenuDip = process.platform === 'win32' ? screen.screenToDipPoint({ x: px, y: py }) : { x: px, y: py };
  // 极速查剪贴板是否有文件（<1ms），最多等 15ms 绝不阻塞弹出；并提前把窗口摆到鼠标位置，免去二次 IPC 往返延迟
  const filesReady = (clip.hasFiles ? clip.hasFiles() : clip.types().then(clip.hasFilesTypes))
    .then((v) => { deskClipHasFiles = Boolean(v); }, () => { deskClipHasFiles = false; });
  const send = async () => {
    await Promise.race([filesReady, new Promise((r) => setTimeout(r, 15))]);
    if (win.isDestroyed()) return;
    const preLayout = applyDesktopMenuBounds(win, lastDeskMenuSize);
    win.webContents.send('desktop-menu-open', { theme: getResolvedTheme(), items: desktopMenuItems(), layout: preLayout, cachedSize: lastDeskMenuSize });
  };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
}

// 小组件右键：用最上层的桌面菜单窗口显示（pt 是小组件页面里的坐标）
ipcMain.on('widgets-menu', (e, pt, items) => {
  const src = BrowserWindow.fromWebContents(e.sender);
  if (!src || !pt || !Array.isArray(items)) return;
  let win = windows.desktopMenu;
  if (!win || win.isDestroyed()) win = createDesktopMenuWindow();
  const b = src.getContentBounds();
  desktopMenuDip = { x: b.x + Number(pt.x || 0), y: b.y + Number(pt.y || 0) };
  desktopMenuAt = null;
  desktopMenuOwner = e.sender;
  desktopMenuPrevFg = (lastSysInfoCache && !lastSysInfoCache.fgSelf && lastSysInfoCache.foregroundHwnd) || '';
  const send = () => win.webContents.send('desktop-menu-open', { theme: getResolvedTheme(), items });
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
  else send();
});

ipcMain.handle('desktop-menu-layout', (_, size) => {
  const win = windows.desktopMenu;
  if (!win || win.isDestroyed() || !desktopMenuDip || !size) return null;
  if (!desktopMenuOwner) lastDeskMenuSize = { mw: Math.ceil(size.mw), mh: Math.ceil(size.mh), sw: Math.ceil(size.sw || 0), sh: Math.ceil(size.sh || 0), rowY: Math.ceil(size.rowY || 0) };
  return applyDesktopMenuBounds(win, size);
});

let desktopMenuPrevFg = '';
let desktopMenuBlurred = false;
ipcMain.on('desktop-menu-choose', async (_, id) => {
  const win = windows.desktopMenu;
  desktopMenuOpen = false;
  syncMouseTap();
  if (win && !win.isDestroyed()) parkDesktopMenu(win);
  // 前台还给右键前的窗口（菜单窗口停到屏幕外了，留着前台键盘就没处去）；「更多选项」要打开资源管理器自己的菜单，不用还
  const prevFg = desktopMenuPrevFg;
  desktopMenuPrevFg = '';
  // 选的是打开 MacGlass 自己界面的（编辑小组件）：前台要给它，不能再还给桌面——以前还回去，编辑栏一失焦就退出，开了秒关
  const opensOwnUi = id === 'widgets';
  if (opensOwnUi) userActedAt = Date.now();
  if (id !== 'native' && !desktopMenuBlurred && !opensOwnUi) {
    // 用 refocusBack：还前台的这一会儿里要是刚好开了别的面板（聚焦、启动台…），面板会把焦点拿回去，不会被这次还前台挤得一闪就关
    refocusBack(prevFg || 'shell').then(() => {
      // 桌面窗口拿到前台时会被系统提到小组件上面：压回去（只在需要时）
      const ww = widgetsWin(); const wh = ww && ww.isVisible() ? getWinHwnd(ww) : 0;
      if (wh && typeof win32.zBottom === 'function') setTimeout(() => win32.zBottom(wh, true).catch(() => { }), 120);
    }, () => { });
  }
  desktopMenuBlurred = false;
  if (desktopMenuOwner) {
    const owner = desktopMenuOwner;
    desktopMenuOwner = null;
    if (!owner.isDestroyed()) owner.send('widgets-menu-choose', id || null);
    return;
  }
  if (!id) return;
  diag.log('desktop-menu', id);
  try {
    if (id === 'new-folder') {
      if (deskPin) { deskPin.at = Date.now(); deskPin.action = true; }
      const dir = app.getPath('desktop');
      let name = '未命名文件夹';
      for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `未命名文件夹 ${i}`;
      fs.mkdirSync(path.join(dir, name));
      // 新文件夹创建后立刻归位（'pin' 模式放右键点击处，'right' 模式放右上角避开小组件）
      setTimeout(() => tidyDesktopIcons(false), 150);
    } else if (id === 'paste') {
      if (deskPin) { deskPin.at = Date.now(); deskPin.action = true; }
      await win32.desktopPaste(false);
      setTimeout(() => tidyDesktopIcons(false), 150);
    } else if (id === 'refresh') {
      await win32.runBridge(['desktop-refresh']);
      setTimeout(() => tidyDesktopIcons(true), 800);
    } else if (id === 'wallpaper') {
      shell.openExternal('ms-settings:personalization-background');
    } else if (id === 'widgets') {
      openWidgetsEditor();
    } else if (id === 'display') {
      shell.openExternal('ms-settings:display');
    } else if (id.startsWith('pos:')) {
      const mode = id.slice(4);
      store.updateSettings({ macDesktopIcons: mode !== 'win' });
      if (mode === 'win') await win32.arrangeDesktop('win');
      else setTimeout(() => tidyDesktopIcons(true), 100);
      broadcast('state-update', store.getState());
    } else if (id.startsWith('keep:')) {
      // 排序方式：一直保持（新建、删除、拖动后都按它排回去）；「无」= 图标放哪就在哪
      store.updateSettings({ deskSortBy: id.slice(5) });
      broadcast('state-update', store.getState());
      setTimeout(() => tidyDesktopIcons(true), 100);
    } else if (id === 'tidy' || id.startsWith('sort:')) {
      // 整理：每个图标吸到最近的格子（相对位置不变）；整理方式：按名称 / 种类…从右上角重新排一次
      if (store.getState().settings.macDesktopIcons === false) await win32.arrangeDesktop('win');
      else {
        const sf = getPrimaryScale();
        const r = await win32.desktopMacLayout(MENUBAR_H * sf, 96 * sf, -1, id === 'tidy' ? 'cleanup' : id.slice(5), widgetAvoid(), null, deskPosFile());
        if (r && typeof r.count === 'number') desktopIconCount = r.count;
      }
    } else if (id === 'native' && desktopMenuAt) {
      setTimeout(() => win32.desktopNativeMenu(desktopMenuAt.x, desktopMenuAt.y), 60);
    }
  } catch (e) {
    diag.log('desktop-menu-error', String(e && e.message));
  }
});

// 软件内更新只换程序文件，exe 自带的旧图标不会变：把桌面、开始菜单里指向 MacGlass 的快捷方式换成新图标
function refreshShortcutIcons() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const ico = path.join(__dirname, 'renderer', 'assets', 'app-icon.ico');
  if (!fs.existsSync(ico)) return;
  const dirs = [app.getPath('desktop'), path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs')];
  const canon = (p) => {
    try { return fs.realpathSync(p).toLowerCase(); } catch { return path.resolve(String(p || '')).toLowerCase(); }
  };
  const exeCanon = canon(process.execPath);
  const icoCanon = canon(ico);
  // 图标文件本身换了（新版本换了 logo）：路径没变，Windows 会一直用缓存的旧图标——这次把快捷方式都重写一遍，再让资源管理器刷新图标缓存
  let icoStamp = '';
  try { icoStamp = String(Math.round(fs.statSync(ico).mtimeMs)); } catch { }
  const icoChanged = icoStamp && store && store.getState().settings.shortcutIconStamp !== icoStamp;
  const candidates = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => /\.lnk$/i.test(n) && /mac\s*glass/i.test(n)); } catch { continue; }
    for (const n of names) candidates.push({ f: path.join(dir, n), n });
  }
  let touched = 0;
  let idx = 0;
  const step = () => {
    if (idx >= candidates.length) {
      if (icoChanged) {
        try { store.updateSettings({ shortcutIconStamp: icoStamp }); } catch { }
        if (touched && win32.desktopRefresh) win32.desktopRefresh().catch(() => { });
      }
      return;
    }
    const { f, n } = candidates[idx++];
    try {
      const l = shell.readShortcutLink(f);
      if (l && canon(l.target || '') === exeCanon && (canon(l.icon || '') !== icoCanon || icoChanged)) {
        shell.writeShortcutLink(f, 'update', { icon: ico, iconIndex: 0 });
        touched++;
        diag.log('shortcut-icon', { file: n });
      }
    } catch { }
    setImmediate(step);
  };
  setImmediate(step);
}

function createTray() {
  // 应用图标（build/icon.svg 设计稿，renderer/assets/app-icon.png 是 256px 版）
  let img = nativeImage.createFromPath(path.join(__dirname, 'renderer', 'assets', 'app-icon.png'));
  if (img.isEmpty()) img = nativeImage.createEmpty();
  tray = new Tray(img.resize({ width: 16, height: 16 }));
  tray.setToolTip('MacGlass Shell — Windows macOS 液态玻璃桌面');
  updateTrayMenu();
}

function shortcutLabel(id) {
  try {
    const map = shortcutSvc.mergeShortcuts(store && store.getState().settings.customShortcuts);
    const parts = shortcutSvc.accelParts(map[id] || '');
    return parts.length ? parts.join('+') : '';
  } catch { return ''; }
}

function updateTrayMenu() {
  if (!tray) return;
  const hidden = win32.isTaskbarHidden();
  const qlOn = store.getState().settings.quickLookEnabled !== false;
  const spotLbl = shortcutLabel('spotlight');
  const islandLbl = shortcutLabel('island');
  const menu = Menu.buildFromTemplate([
    { label: spotLbl ? `Spotlight 搜索 (${spotLbl})` : 'Spotlight 搜索', click: () => toggleSpotlight() },
    { label: islandLbl ? `展开 / 收起灵动岛 (${islandLbl})` : '展开 / 收起灵动岛', click: () => windows.top && windows.top.webContents.send('toggle-island') },
    { label: '控制中心', click: () => toggleControlCenter() },
    { type: 'separator' },
    {
      label: hidden ? '恢复 Windows 原生任务栏' : '隐藏 Windows 原生任务栏',
      click: async () => {
        await win32.setTaskbarVisible(hidden);
        store.updateSettings({ hideWindowsTaskbar: !hidden });
        broadcast('state-update', store.getState());
        updateTrayMenu();
      },
    },
    {
      label: qlOn ? '✓ 空格键快速预览 (Quick Look)' : '开启空格键快速预览 (Quick Look)',
      click: () => {
        store.updateSettings({ quickLookEnabled: !qlOn });
        syncQuickLookDaemon();
        broadcast('state-update', store.getState());
        updateTrayMenu();
      },
    },
    { type: 'separator' },
    {
      label: '退出并恢复任务栏',
      click: () => quitCleanly(),
    },
  ]);
  tray.setContextMenu(menu);
}

// Windows 应用通知 → Mac 样式横幅 + 通知中心（逻辑在 services/notifications-service.js）
let winNotifs = null;
global.__mgNotifs = () => winNotifs; // 远程排查用
global.__mgDbg = () => ({ psq, psRun, toggleStartMenu, closeStartMenu, startAnchor: () => startAnchor, openDesktopMenu, onDesktopMouseEvent, desktopMenuOpen: () => desktopMenuOpen, toggleShowDesktop, hideAppWindows, hiddenByUser, deskShown: () => deskShown, closedToBg, notifyConflict, clearConflict, conflictList, slideTaskbar, applyTaskbarAndWorkArea, newWindowSpec, fitWindowRect, isChromiumDir, store, win32, windows, screen, snapLiveWallpaper, refreshWallpaper, toggleSpotlight }); // 远程排查用
function startWinNotifications() {
  try {
    winNotifs = require('./services/notifications-service').create({
      app, ipcMain, shell, win32, diag,
      getSettings: () => (store ? store.getState().settings : {}),
      sendTop: (ch, data) => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send(ch, data); },
      sendAll: (ch, data) => allTops().forEach((w) => w.webContents.send(ch, data)),
      isFullscreen: () => lastIsTrueFs,
      listWindows: () => mcWindowCache,
      installedApps: () => cachedInstalledApps,
      focusWindow: (hwnd) => {
        const key = String(hwnd);
        if (genie) return genie.restore(hwnd, windowMinimized.has(key) ? windowMinimized.get(key) : true);
        return win32.focusWindow(hwnd);
      },
    });
    winNotifs.start();
  } catch (e) {
    winNotifs = null;
    diag.log('win-notif', { error: String((e && e.message) || e).slice(0, 120) });
  }
}

// Local AI Agent Notification Server (compatible with TO-DO-Panel: 127.0.0.1:43821)
function startLocalNotifyServer() {
  httpServer = http.createServer((req, res) => {
    // 浏览器里的网页跨域 POST 一定带 Origin；Codex / Claude Code 的回调、curl、PowerShell 都不带。
    // 带了就拒绝，防止随便一个网页往灵动岛塞假通知
    if (req.headers.origin) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.method === 'POST' && req.url && req.url.startsWith('/notify/')) {
      let source = req.url.replace('/notify/', '').split('?')[0];
      try { source = decodeURIComponent(source); } catch { }
      source = source.replace(/[<>"'&\u0000-\u001f]/g, '').slice(0, 32) || 'agent';
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 64 * 1024) req.destroy();
      });
      req.on('end', () => {
        try {
          const data = JSON.parse(body || '{}');
          const alert = store.pushAlert({
            source,
            title: data.title || `${source} 任务已完成`,
            body: data.project || data.message || '',
          });
          if (windows.top && !windows.top.isDestroyed()) {
            sendIslandAlert(alert);
          }
          broadcast('state-update', store.getState());
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, id: alert.id }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  httpServer.on('error', () => {
    // port already in use
  });
  httpServer.listen(43821, '127.0.0.1');
}

function registerIpc() {
  ipcMain.handle('conflicts-get', () => conflictList());
  ipcMain.handle('conflict-action', (_e, a) => conflictAction(a && a.key, a && a.action).catch(() => conflictList()));
  // 桌面小组件：进入 / 退出编辑模式、点过以后压回底层、从设置里打开编辑
  ipcMain.on('widgets-set-mode', (_, mode) => setWidgetsEditing(mode === 'edit'));
  ipcMain.on('widgets-z', () => widgetsToBottom(40));
  ipcMain.on('widgets-rects', (_, rects) => {
    widgetRectsDip = Array.isArray(rects) ? rects : [];
    setTimeout(() => tidyDesktopIcons(false), 200);
  });
  ipcMain.on('widgets-edit-open', () => openWidgetsEditor());
  // 小组件的数据（天气 / 照片 / 最近文件 / 常用应用）和点小组件打开对应的应用，逻辑在 services/widget-feeds.js
  const widgetFeeds = require('./services/widget-feeds').create({
    app, shell, net: require('electron').net, nativeImage, store: { getState: () => store.getState() }, win32,
    focusWindow: (hwnd) => {
      const key = String(hwnd);
      if (genie) return genie.restore(hwnd, windowMinimized.has(key) ? windowMinimized.get(key) : true);
      return win32.focusWindow(hwnd);
    },
    toggleLaunchpad: () => toggleLaunchpad(),
    installedApps: () => cachedInstalledApps,
  });
  ipcMain.handle('widgets-data', (_, kind, arg) => widgetFeeds.data(kind, arg));
  // 灵动岛中枢（services/hub-service.js）
  ipcMain.handle('hub', async (e, op, a, b) => {
    if (!hubSvc) return null;
    switch (op) {
      case 'load': return hubSvc.load();
      case 'save': {
        const r = hubSvc.save(a, b);
        // 设置页和灵动岛都能改专注 / 喝水这些：告诉别的页面，各自跟着变
        for (const w of BrowserWindow.getAllWindows()) {
          if (!w.isDestroyed() && w.webContents !== e.sender) w.webContents.send('hub-data', { key: a, value: b });
        }
        return r;
      }
      case 'weather': return hubSvc.weather(a);
      case 'geocode': return hubSvc.geocode(a);
      case 'locate': return hubSvc.locate();
      case 'ics': return hubSvc.importIcs(BrowserWindow.fromWebContents(e.sender));
      case 'perf': return hubSvc.perf();
      case 'bt': return hubSvc.bt(a);
      case 'clip-list': return hubSvc.clipList();
      case 'clip-copy': return hubSvc.clipCopy(a);
      case 'clip-pin': return hubSvc.clipPin(a, b);
      case 'clip-remove': return hubSvc.clipRemove(a);
      case 'clip-clear': return hubSvc.clipClear();
      case 'mail-list': return mailSvc ? mailSvc.list() : { accounts: [], mails: [] };
      case 'mail-providers': return mailSvc ? mailSvc.providers() : [];
      case 'mail-add': return mailSvc ? mailSvc.add(a || {}) : { ok: false, error: '邮件服务没启动' };
      case 'mail-remove': return mailSvc ? mailSvc.remove(String(a || '')) : false;
      case 'mail-opt': return mailSvc ? mailSvc.setOpt(String(a || ''), b || {}) : false;
      case 'mail-body': return mailSvc ? mailSvc.body(String(a || '')) : null;
      case 'mail-markall': return mailSvc ? mailSvc.markAll() : false;
      case 'mail-refresh': return mailSvc ? mailSvc.refresh() : false;
      case 'ai-list': return aiSvc ? aiSvc.list(Boolean(a)) : [];
      // 灵动岛 AI（多家服务商，OpenAI 兼容）：Key 状态 / 保存 / 服务商·地址·模型 / 测试；每日简报（一天一次）；休息时的一句话
      case 'assist-status': return assistSvc ? assistSvc.status() : { hasKey: false };
      case 'assist-key': return assistSvc ? assistSvc.setKey(a) : { hasKey: false };
      case 'assist-config': return assistSvc ? assistSvc.config(a || {}) : { hasKey: false };
      case 'assist-test': return assistSvc ? assistSvc.test() : { ok: false, error: '没有启动' };
      case 'assist-brief-due': {
        const s = store.getState().settings || {};
        return Boolean(assistSvc && s.aiBrief !== false && assistSvc.briefDue());
      }
      case 'assist-brief': return assistSvc && (store.getState().settings || {}).aiBrief !== false ? assistSvc.brief(a || {}) : { ok: false, skip: true };
      case 'assist-brief-now': return assistSvc ? assistSvc.brief(a || {}, true) : { ok: false, error: '没有启动' };
      case 'assist-relief-now': return assistSvc ? assistSvc.reliefNow() : { ok: false, error: '没有启动' };
      case 'assist-relief': return assistSvc && (store.getState().settings || {}).aiRelief !== false ? assistSvc.reliefLine() : '';
      case 'ai-kinds': return aiSvc ? aiSvc.kinds() : [];
      case 'ai-add': return aiSvc ? aiSvc.add(a || {}) : { ok: false, error: '没有启动' };
      case 'ai-remove': return aiSvc ? aiSvc.remove(String(a || '')) : false;
      case 'ai-claude-connect': return aiSvc ? aiSvc.connectClaude() : { ok: false };
      case 'ai-claude-disconnect': return aiSvc ? aiSvc.disconnectClaude() : { ok: false };
      case 'cal-state': return calSvc ? calSvc.state() : { sources: [], events: [] };
      case 'cal-presets': return calSvc ? calSvc.presets() : [];
      case 'cal-add': return calSvc ? calSvc.add(a || {}) : { ok: false, error: '没有启动' };
      case 'cal-remove': return calSvc ? calSvc.remove(String(a || '')) : false;
      case 'cal-toggle': return calSvc ? calSvc.toggleCal(String(a || ''), String(b || '')) : false;
      case 'cal-refresh': return calSvc ? calSvc.refresh() : false;
      case 'open-url': {
        // 邮件正文里的链接交给默认浏览器；只放行 http(s)
        const u = String(a || '');
        if (/^https?:\/\//i.test(u)) { shell.openExternal(u); return true; }
        return false;
      }
      case 'file-icon': {
        let p = String(a || '');
        // 快捷方式：取它指向的程序 / 文件的图标（.lnk 本身只有一张白纸）
        if (/\.lnk$/i.test(p)) { try { const t = shell.readShortcutLink(p).target; if (t) p = t; } catch { } }
        try { const img = await app.getFileIcon(p, { size: 'large' }); return img && !img.isEmpty() ? img.toDataURL() : ''; } catch { return ''; }
      }
      default: return null;
    }
  });
  // 从灵动岛把暂存的文件 / 剪贴板图片拖出去
  ipcMain.on('hub-drag', async (e, p) => {
    try {
      const f = String(p || '');
      if (!f || !fs.existsSync(f)) return;
      let ic = null;
      try { ic = await app.getFileIcon(f, { size: 'normal' }); } catch { }
      e.sender.startDrag({ file: f, icon: ic && !ic.isEmpty() ? ic : nativeImage.createEmpty() });
    } catch { }
  });
  ipcMain.handle('widgets-open', (_, kind, arg) => widgetFeeds.open(kind, arg));

  ipcMain.handle('top-tall', (e, on) => {
    const w = senderTop(e);
    if (!w || w.isDestroyed()) return false;
    const id = w.webContents.id;
    if (on) tallTops.add(id); else tallTops.delete(id);
    const d = displayOfWin(w);
    const b = w.getBounds();
    const h = topHeightOf(w, d);
    if (b.height !== h) w.setBounds({ x: b.x, y: b.y, width: b.width, height: h });
    return true;
  });
  ipcMain.on('set-ignore-mouse', (e, name, ignore) => {
    const win = name === 'top' ? senderTop(e) : windows[name];
    let nextIgnore = Boolean(ignore);
    // 硬兜底：全屏游戏锁定时不允许 Dock 或已隐藏的菜单栏关闭鼠标穿透，彻底杜绝碰边缘把游戏切回桌面
    if (name === 'dock' && !nextIgnore && fullscreenEdgeLocked() && !dockPopupOpenNow && !dockBusyFlag) {
      nextIgnore = true;
    }
    if (name === 'top' && !nextIgnore && fullscreenEdgeLocked() && !topOverlaysOpen && (win === windows.top ? isFullscreenHidden : true)) {
      nextIgnore = true;
    }
    if (name === 'dock') dockIgnoring = nextIgnore;
    if (name === 'widgets' && widgetsEditing) return;
    if (win && !win.isDestroyed()) {
      win.setIgnoreMouseEvents(nextIgnore, { forward: true });
    }
  });

  resetRendererState = (wc) => {
    try {
      const id = wc.id;
      const w = BrowserWindow.fromWebContents(wc);
      if (tallTops.delete(id) && w && !w.isDestroyed()) {
        const b = w.getBounds();
        if (b.height !== 560) w.setBounds({ x: b.x, y: b.y, width: b.width, height: 560 });
      }
      topMenusOpen.delete(id);
      topOverlaysOpen = topMenusOpen.size > 0;
      if (windows.dock && !windows.dock.isDestroyed() && windows.dock.webContents === wc) dockPopupOpenNow = false;
      // 小组件在编辑模式时页面崩了：重载后的页面不知道自己在编辑，不会发「退出编辑」，
      // 整屏的小组件窗口就一直置顶、接收点击，主屏上什么都点不了
      const ww = widgetsWin();
      if (widgetsEditing && ww && ww.webContents === wc) setWidgetsEditing(false);
      syncMouseTap();
    } catch { }
  };
  ipcMain.on('top-menu-open', (e, on) => {
    const id = e.sender.id;
    if (on) topMenusOpen.add(id); else topMenusOpen.delete(id);
    topOverlaysOpen = topMenusOpen.size > 0;
    syncMouseTap();
  });
  // 程序坞弹出的东西开着时也要知道「点了任意地方」：点程序坞外面（桌面、别的窗口）就收起来，和 macOS 一样
  // 设置里拖「大小」滑块时程序坞跟着变（只是预览，松手才保存）
  // 设置页「管理…」：打开灵动岛并切到对应的页（天气、邮件、日程…）
  ipcMain.on('open-island-tab', (_, tab) => {
    if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send('open-island-tab', String(tab || ''));
  });
  ipcMain.on('dock-preview', (_, patch) => {
    if (windows.dock && !windows.dock.isDestroyed() && patch && typeof patch === 'object') windows.dock.webContents.send('dock-preview', patch);
  });
  ipcMain.on('dock-popup-open', (_, on) => {
    dockPopupOpenNow = Boolean(on);
    syncMouseTap();
  });
  ipcMain.on('set-top-focusable', (e, focusable) => {
    const win = senderTop(e);
    if (win && !win.isDestroyed() && focusable) {
      win.focus();
    }
  });

  ipcMain.on('toggle-control-center', (e, anchorX) => toggleControlCenter(anchorX, senderTop(e)));
  ipcMain.on('stage-activate', (_, arg) => {
    const key = typeof arg === 'object' && arg ? String(arg.key || '') : String(arg || '');
    const fromRect = typeof arg === 'object' && arg ? arg.fromRect || null : null;
    stageQueue(() => stageActivate(key, false, fromRect), 'activate');
  });
  ipcMain.on('stage-merge', (_, arg) => {
    const key = typeof arg === 'object' && arg ? String(arg.key || '') : String(arg || '');
    const fromRect = typeof arg === 'object' && arg ? arg.fromRect || null : null;
    stageQueue(() => stageActivate(key, true, fromRect), 'merge');
  });
  ipcMain.on('stage-split', (_, key) => { stageQueue(() => stageSplit(String(key || '')), 'split'); });
  ipcMain.on('stage-combine', (_, arg) => {
    const fromKey = arg && typeof arg === 'object' ? String(arg.fromKey || '') : '';
    const intoKey = arg && typeof arg === 'object' ? String(arg.intoKey || '') : '';
    if (fromKey && intoKey) stageQueue(() => stageCombine(fromKey, intoKey), 'combine');
  });
  ipcMain.on('stage-center-fg', () => { stageCenterFg().catch(() => { }); });
  ipcMain.on('stage-close', (_, key) => { stageQueue(() => stageClose(String(key || '')), 'close'); });
  // 侧栏卡片在屏幕上的确切位置（页面量好报上来）：从卡片起飞的动画第一帧和卡片严丝合缝
  ipcMain.on('stage-rects', (_, rects) => {
    stage.cardRects = new Map();
    if (!rects || typeof rects !== 'object') return;
    for (const [k, r] of Object.entries(rects)) {
      if (r && Number.isFinite(r.x) && Number.isFinite(r.y) && r.w > 20 && r.h > 20) stage.cardRects.set(String(k), { x: r.x, y: r.y, w: r.w, h: r.h });
    }
  });
  // 拖侧栏卡片期间窗口临时整屏宽：侧栏那条边不动（左侧栏左边不动，右侧栏右边不动），松手还原
  ipcMain.on('stage-drag-wide', (_, on) => {
    const sm = windows.stageManager;
    if (!sm || sm.isDestroyed()) return;
    const b = sm.getBounds();
    if (on) {
      if (stage.narrowBounds) return;
      const d = screen.getDisplayMatching(b).bounds;
      stage.narrowBounds = b;
      const right = stageSideNow() === 'right';
      sm.setBounds({ x: right ? d.x : b.x, y: b.y, width: right ? (b.x + b.width - d.x) : (d.x + d.width - b.x), height: b.height });
    } else if (stage.narrowBounds) {
      const nb = stage.narrowBounds;
      stage.narrowBounds = null;
      sm.setBounds(nb);
    }
  });
  ipcMain.on('stage-hover', (_, arg) => {
    const on = typeof arg === 'object' && arg ? Boolean(arg.on) : Boolean(arg);
    const key = typeof arg === 'object' && arg ? String(arg.key || '') : '';
    stage.hovering = on;
    if (on) stagePrewarmForHover(key);
    if (!on && stage.covered) stage.peekUntil = Date.now() + 320;
  });
  ipcMain.on('stage-ready', () => pushStage());
  // 点了菜单栏空白处：焦点还给正在用的应用（macOS 点菜单栏不会让当前应用失去焦点）
  // 只把焦点还给「还开在桌面上」的窗口：它要是已经最小化、被应用自己藏起来（缩到托盘）或关掉了，就什么都不做。
  // 以前不管三七二十一 focusWindow，藏起来的窗口会走「唤醒应用」，点菜单栏空白处把虎牙助手这类软件叫了出来
  ipcMain.on('restore-fg-focus', () => {
    const h = lastExternalFg && lastExternalFg.f && lastExternalFg.f.foregroundHwnd;
    if (!h) return;
    const w = (mcWindowCache || []).find((x) => x && String(x.hwnd) === String(h));
    if (!w || w.isMinimized || w.isHidden || w.cloaked) return;
    win32.focusWindow(h).catch(() => { });
  });
  ipcMain.on('toggle-spotlight', () => toggleSpotlight());
  ipcMain.on('toggle-launchpad', () => toggleLaunchpad());
  ipcMain.on('hide-launchpad', () => {
    if (windows.launchpad) windows.launchpad.hide();
    // 点启动台空白处关掉时 Dock 收不到鼠标离开：主动让它复原
    if (windows.dock && !windows.dock.isDestroyed()) windows.dock.webContents.send('dock-pointer-out'); setTimeout(() => syncDockPointer(true), 30);
  });
  ipcMain.on('hide-spotlight', () => windows.spotlight && windows.spotlight.hide());
  ipcMain.on('hide-control-center', () => windows.controlCenter && windows.controlCenter.hide());
  ipcMain.on('close-quicklook', () => closeQuickLook());
  ipcMain.on('quit-app', () => quitCleanly());

  ipcMain.handle('get-state', () => store.getState());
  ipcMain.handle('update-settings', async (_, patch) => {
    const next = store.updateSettings(patch);
    if (typeof patch.hideWindowsTaskbar === 'boolean' || typeof patch.dockAutoHide === 'boolean' || typeof patch.maximizeCoversMenubar === 'boolean' || typeof patch.dockScale === 'number') {
      await applyTaskbarAndWorkArea();
    }
    if (typeof patch.quickLookEnabled === 'boolean') {
      syncQuickLookDaemon();
    }
    if (typeof patch.desktopMacMenu === 'boolean' || typeof patch.clickWallpaperReveal === 'boolean' || typeof patch.maximizeCoversMenubar === 'boolean') {
      syncDesktopMouse();
    }
    if (typeof patch.minimizeEffect === 'string') syncDesktopMouse();
    if (typeof patch.minimizeEffect === 'string' && genie) {
      genie.syncSystemAnimation();
    }
    if (typeof patch.autoStart === 'boolean') {
      syncLoginItem();
    }
    if (typeof patch.highPriority === 'boolean') {
      prioApplied.clear();
      applyProcessPriority();
    }
    if (typeof patch.themeMode === 'string') {
      broadcast('theme-update', getResolvedTheme());
    }
    if (
      typeof patch.stageManagerEnabled === 'boolean' ||
      typeof patch.stageManagerSide === 'string' ||
      typeof patch.stageManagerHideMode === 'string' ||
      typeof patch.stageManagerAnim === 'string' ||
      typeof patch.widgetsEnabled === 'boolean'
    ) {
      syncOptionalOverlays();
    }
    // 桌面小组件布局（desktopWidgets）已经随 store 保存，靠下面的 state-update 同步给小组件窗口
    if (typeof patch.macKeyboard === 'boolean' && typeof syncMacKeyboard === 'function') {
      syncMacKeyboard();
    }
    // 用 Mac 样式显示通知：开 = 关掉 Windows 自己的弹窗，关 = 原样还回去
    if (typeof patch.macStyleNotifications === 'boolean' && winNotifs) {
      winNotifs.syncNativeBanners();
      winNotifs.refresh();
    }
    if (
      perfSvc && (
        typeof patch.perfBoostManual === 'boolean' ||
        typeof patch.perfAutoGame === 'boolean' ||
        typeof patch.perfPowerPlan === 'boolean' ||
        typeof patch.perfBackgroundQuiet === 'boolean'
      )
    ) {
      perfSvc.sync().catch(() => { });
    }
    if (typeof patch.macCursorEnabled === 'boolean' || typeof patch.macCursorSize === 'string') {
      syncMacCursors().catch(() => { });
    }
    updateTrayMenu();
    broadcast('state-update', store.getState());
    return next;
  });

  ipcMain.handle('get-shortcut-catalog', () => {
    const custom = (store && store.getState().settings.customShortcuts) || {};
    return {
      ...shortcutSvc.catalog(),
      resolved: shortcutSvc.mergeShortcuts(custom),
      custom: { ...custom },
    };
  });

  ipcMain.handle('set-shortcut', async (_, id, accel) => applyShortcutChange(id, accel));

  ipcMain.handle('reset-shortcuts', async () => {
    writeCustomShortcuts({});
    return { ok: true, shortcuts: shortcutSvc.mergeShortcuts({}) };
  });

  ipcMain.handle('accel-from-key-event', (_, e) => shortcutSvc.accelFromKeyEvent(e || {}));

  ipcMain.handle('toggle-taskbar', async (_, hide) => {
    store.updateSettings({ hideWindowsTaskbar: Boolean(hide) });
    await applyTaskbarAndWorkArea();
    updateTrayMenu();
    broadcast('state-update', store.getState());
    return { hideWindowsTaskbar: Boolean(hide) };
  });

  ipcMain.handle('pin-app', async (_, appObj) => {
    const nextObj = { ...(appObj || {}) };
    if (!nextObj.processMatch && nextObj.target && nextObj.target !== '__spotlight__' && nextObj.target !== '__startmenu__') {
      const exe = exeForLogin(nextObj.target);
      if (exe) nextObj.processMatch = path.basename(exe, '.exe').toLowerCase();
    }
    if (!nextObj.iconDataUrl && nextObj.target && nextObj.target !== '__spotlight__' && nextObj.target !== '__startmenu__') {
      const ico = await win32.extractIcon(nextObj.target);
      if (ico.iconDataUrl) nextObj.iconDataUrl = ico.iconDataUrl;
      if (ico.iconPath && !nextObj.iconPath) nextObj.iconPath = ico.iconPath;
    }
    store.pinApp(nextObj);
    store.syncActiveScenePins();
    store.save();
    broadcast('state-update', store.getState());
    return store.getState().pinnedApps;
  });
  ipcMain.handle('unpin-app', (_, id) => {
    store.unpinApp(id);
    store.syncActiveScenePins();
    store.save();
    broadcast('state-update', store.getState());
    return store.getState().pinnedApps;
  });
  ipcMain.handle('reorder-pinned-apps', (_, fromIdx, toIdx) => {
    store.reorderPinnedApps(fromIdx, toIdx);
    store.syncActiveScenePins();
    store.save();
    broadcast('state-update', store.getState());
    return store.getState().pinnedApps;
  });
  // ── 图标包 & 单应用右键自定义图标 ──
  ipcMain.handle('get-icon-pack-map', () => (iconPacks ? iconPacks.buildResolvedPackPayload() : {}));
  ipcMain.handle('pick-custom-icon', async (e, key) => {
    if (!iconPacks || !key) return { ok: false };
    const win = BrowserWindow.fromWebContents(e.sender);
    const r = await require('electron').dialog.showOpenDialog(win || undefined, {
      title: '选择自定义应用图标（PNG / SVG / WebP / ICO）',
      properties: ['openFile'],
      filters: [{ name: '图标图片', extensions: ['png', 'svg', 'webp', 'jpg', 'jpeg', 'ico'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    const res = iconPacks.saveCustomIconFile(key, r.filePaths[0]);
    if (res.ok) {
      store.setCustomIcon(res.key, res.filePath);
      iconPacks.setCustomMap(store.getState().customIcons || {});
      broadcastIconPackMap();
      broadcast('state-update', store.getState());
    }
    return res;
  });
  ipcMain.handle('clear-custom-icon', (_, key) => {
    if (!iconPacks || !key) return { ok: false };
    iconPacks.removeCustomIcon(key);
    store.setCustomIcon(key, '');
    iconPacks.setCustomMap(store.getState().customIcons || {});
    broadcastIconPackMap();
    broadcast('state-update', store.getState());
    return { ok: true };
  });
  // ── 多场景程序坞预设（日常 / 工作 / 游戏）──
  ipcMain.handle('switch-dock-scene', (_, sceneId) => {
    const res = store.switchDockScene(sceneId);
    if (res.ok) {
      preGameDockScene = null; // 用户手动切换场景时取消自动回切记忆
      broadcast('state-update', store.getState());
    }
    return res;
  });
  ipcMain.handle('save-dock-scene', (_, sceneId, newName) => {
    const res = store.saveCurrentToDockScene(sceneId, newName);
    if (res.ok) broadcast('state-update', store.getState());
    return res;
  });

  // ── 时光机自动快照与全量配置导出/导入迁移 ──
  const applyRestoredConfig = async () => {
    try { await applyTaskbarAndWorkArea(); } catch { }
    try { syncOptionalOverlays(); } catch { }
    try { syncDesktopMouse(); } catch { }
    try { broadcast('theme-update', getResolvedTheme()); } catch { }
    try { broadcastIconPackMap(); } catch { }
    try { await syncMacCursors(); } catch { }
    try { updateTrayMenu(); } catch { }
    broadcast('state-update', store.getState());
  };
  ipcMain.handle('list-snapshots', () => store.listSnapshots());
  ipcMain.handle('create-snapshot', (_, label) => store.createSnapshot(label || '手动快照', false));
  ipcMain.handle('restore-snapshot', async (_, id) => {
    const res = store.restoreSnapshot(id);
    if (res && res.ok) await applyRestoredConfig();
    return res;
  });
  ipcMain.handle('export-config', async () => {
    const parent = windows.settings && !windows.settings.isDestroyed() ? windows.settings : undefined;
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const r = await dialog.showSaveDialog(parent, {
      title: '导出 MacGlass 配置文件',
      defaultPath: path.join(app.getPath('desktop'), `MacGlass-配置备份-${stamp}.json`),
      filters: [{ name: 'MacGlass 配置', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(r.filePath, JSON.stringify(store.exportConfig(), null, 2), 'utf8');
      return { ok: true, filePath: r.filePath };
    } catch (e) {
      return { ok: false, error: e.message || '导出失败' };
    }
  });
  ipcMain.handle('import-config', async () => {
    const parent = windows.settings && !windows.settings.isDestroyed() ? windows.settings : undefined;
    const r = await dialog.showOpenDialog(parent, {
      title: '导入 MacGlass 配置文件',
      properties: ['openFile'],
      filters: [{ name: 'MacGlass 配置', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
    try {
      const raw = fs.readFileSync(r.filePaths[0], 'utf8');
      const res = store.importConfig(raw);
      if (res && res.ok) await applyRestoredConfig();
      return res;
    } catch (e) {
      return { ok: false, error: e.message || '导入失败' };
    }
  });
  ipcMain.handle('get-resolved-theme', () => getResolvedTheme());
  ipcMain.handle('list-local-files', async () => {
    if (!cachedLocalFiles.length) cachedLocalFiles = await refreshLocalFiles();
    return cachedLocalFiles;
  });
  // Dock 上的「下载」堆栈：默认系统的下载文件夹（app.getPath 跟着 Windows 设置里挪过的位置走），右键可以换成任意文件夹、选排序
  const stackDir = () => {
    const d = (store.getState().settings || {}).dockStackDir;
    if (d && fs.existsSync(d)) return d;
    try { return app.getPath('downloads'); } catch { return path.join(require('os').homedir(), 'Downloads'); }
  };
  ipcMain.handle('list-downloads-stack', () => {
    const s = store.getState().settings || {};
    const r = win32.listDownloadsStack(stackDir(), s.dockStackSort || 'added');
    const custom = Boolean(s.dockStackDir && fs.existsSync(s.dockStackDir));
    return { ...r, custom, sort: s.dockStackSort || 'added', name: custom ? path.basename(r.dir) || r.dir : '下载' };
  });
  ipcMain.handle('choose-stack-dir', async () => {
    const r = await require('electron').dialog.showOpenDialog({ title: '选择要放在程序坞里的文件夹', defaultPath: stackDir(), properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    store.updateSettings({ dockStackDir: r.filePaths[0] });
    broadcast('state-update', store.getState());
    return r.filePaths[0];
  });
  ipcMain.handle('set-stack-option', (_, key, val) => {
    if (key === 'sort' && ['added', 'modified', 'name', 'kind'].includes(val)) store.updateSettings({ dockStackSort: val });
    if (key === 'reset') store.updateSettings({ dockStackDir: '' });
    broadcast('state-update', store.getState());
    return true;
  });
  ipcMain.handle('set-tray-visibility-bulk', (_, keys, mode) => {
    store.setTrayAppVisibilityBulk(keys, mode);
    broadcast('state-update', store.getState());
    return store.getState();
  });
  ipcMain.handle('set-tray-visibility', (_, procName, mode) => {
    store.setTrayAppVisibility(procName, mode);
    broadcast('state-update', store.getState());
    return store.getState();
  });
  ipcMain.handle('set-desktop-sticky-note', (_, text) => {
    const val = store.setDesktopStickyNote(text);
    broadcast('state-update', store.getState());
    return val;
  });
  ipcMain.handle('get-current-lyrics', () => currentLyrics);
  ipcMain.handle('get-now-playing', () => lastNowPlaying);
  ipcMain.handle('get-island-activity', () => ({ privacy: islandFeeds && islandFeeds.privacy ? islandFeeds.privacy() : { mic: false, cam: false } }));
  ipcMain.handle('get-volume', () => win32.getVolume());
  ipcMain.handle('cc-sys', (_, cmd, args) => win32.ccSys(String(cmd || ''), args));
  ipcMain.handle('perf-status', () => (perfSvc ? perfSvc.refreshStatus() : null));
  ipcMain.handle('perf-set-manual', async (_, on) => {
    if (!perfSvc) return null;
    const snap = await perfSvc.setManual(Boolean(on));
    broadcast('state-update', store.getState());
    return snap;
  });
  ipcMain.handle('perf-trim-memory', () => (perfSvc ? perfSvc.trimMemory() : { ok: false, freedMb: 0 }));
  // 开始菜单
  ipcMain.on('start-anchor', (_, a) => { if (a && Number.isFinite(a.x) && Number.isFinite(a.top)) startAnchor = { x: a.x, top: a.top }; });
  ipcMain.on('toggle-start-menu', (_, a) => { if (a && Number.isFinite(a.x) && Number.isFinite(a.top)) startAnchor = { x: a.x, top: a.top }; toggleStartMenu('dock'); });
  ipcMain.on('hide-start-menu', () => closeStartMenu());
  ipcMain.handle('start-recent', () => startRecentFiles());
  ipcMain.handle('start-user', () => startUserInfo());
  ipcMain.handle('start-file-icon', async (_, p) => {
    try { return (await app.getFileIcon(String(p || ''), { size: 'large' })).toDataURL(); } catch { return ''; }
  });
  // 以管理员身份运行（会弹 Windows 的权限确认）
  ipcMain.handle('run-as-admin', (_, target) => {
    const t = String(target || '');
    if (!t) return { ok: false };
    return psRun(`try { Start-Process -FilePath ${psq(t)} -Verb RunAs; ConvertTo-Json -Compress @{ ok = $true } } catch { ConvertTo-Json -Compress @{ ok = $false } }`, 60000).then((r) => r || { ok: false });
  });
  ipcMain.handle('set-volume', async (_, pct) => {
    const res = await win32.setVolume(pct);
    if (windows.top && !windows.top.isDestroyed()) {
      windows.top.webContents.send('osd-hud', { kind: 'volume', value: res.volume ?? pct, muted: false });
      sendIslandAlert({
        source: '音量',
        title: `系统音量 ${res.volume ?? pct}%`,
        body: '',
        progress: res.volume ?? pct,
      });
    }
    return res;
  });
  ipcMain.handle('toggle-mute', async () => {
    const res = await win32.toggleMute();
    if (windows.top && !windows.top.isDestroyed()) {
      windows.top.webContents.send('osd-hud', { kind: 'volume', value: res.volume ?? 0, muted: Boolean(res.muted) });
      sendIslandAlert({
        source: '音量',
        title: res.muted ? '已静音 🔇' : `音量 ${res.volume}%`,
        body: '',
        progress: res.muted ? 0 : res.volume,
      });
    }
    return res;
  });
  ipcMain.handle('get-brightness', () => win32.getBrightness());
  ipcMain.handle('set-brightness', async (_, pct) => {
    const res = await win32.setBrightness(pct);
    if (windows.top && !windows.top.isDestroyed()) {
      windows.top.webContents.send('osd-hud', { kind: 'brightness', value: pct, muted: false });
      sendIslandAlert({
        source: '亮度',
        title: `屏幕亮度 ${pct}%`,
        body: '',
        progress: pct,
      });
    }
    return res;
  });

  ipcMain.handle('open-quicklook', (_, filePath) => {
    showQuickLook(filePath, false);
    return { ok: true };
  });

  ipcMain.handle('get-system-info', () => win32.getSystemInfo());
  ipcMain.handle('list-windows', async () => { const l = await win32.listWindows(); try { if (Array.isArray(l)) { tagDockMin(l); fixWindowAppNames(l); } } catch { } return l; });
  ipcMain.handle('list-tray-apps', async () => {
    const list = await (win32.trayHostActive() ? trayIconsToApps(win32.getTrayIcons()) : win32.listTrayApps());
    // 名字和 Dock、菜单栏用同一套规则：开始菜单快捷方式的名字 → 去掉说明的描述 → 进程名（以前列表里是 douyin_tray、「WPS服务程序，提供……」）
    try { for (const t of list || []) if (t) t.name = appDisplayName(t.name, t.processName, t.exePath); } catch { }
    return list;
  });
  // 菜单栏的真托盘图标（tray-host 不可用时返回 null，菜单栏退回老办法；统一过 appDisplayName 保证和 Dock 名称一致）
  ipcMain.handle('get-tray-icons', () => (win32.trayHostActive() ? normalizeTrayIcons(win32.getTrayIcons()) : null));
  // 菜单栏里点了托盘图标：clientX/Y 是菜单栏窗口里的坐标（DIP），换成屏幕物理像素转给应用
  ipcMain.on('tray-click', (e, id, button, clientX, clientY, clientLeft) => {
    const tw = senderTop(e);
    if (tw !== trayTop) { trayTop = tw; pushTrayRects(); }
    const p = topClientToPhysical(clientX, clientY, tw);
    const l = topClientToPhysical(clientLeft == null ? clientX : clientLeft, clientY, tw);
    if (!p) return;
    let sent = false;
    const syncDockSoon = () => {
      setTimeout(() => { if (!isQuitting) refreshWindowList(); }, 180);
      setTimeout(() => { if (!isQuitting) refreshWindowList(); }, 700);
    };
    const send = () => { if (sent) return; sent = true; win32.trayClick(id, button, p.x, p.y, l ? l.x : p.x); syncDockSoon(); };
    if ((button === 'left' || button === 'double') && genie) {
      const icons = win32.trayHostActive() ? win32.getTrayIcons() : null;
      const ic = Array.isArray(icons) ? icons.find((i) => i && i.id === id) : null;
      const proc = ic ? procKey(ic.processName) : '';
      const exePath = (ic && ic.exePath) || '';
      // 1) 该应用当前有最小化窗口（在程序坞右侧缩略图里）：直接走与程序坞完全一致的 240Hz 神奇效果还原，同时同步收起程序坞缩略图
      const minW = findAppWindowForTray(proc, exePath, true);
      if (minW) {
        closedToBg.delete(String(minW.hwnd));
        closedToBgAt.delete(String(minW.hwnd));
        markTrayGenieActive(proc, exePath);
        if (isGameWinInfo(minW)) fastSwitchToGame(minW.hwnd);
        else genie.restore(minW.hwnd, true, { ...minW, fallbackSnap: findTrayWinMeta(proc, exePath) }).catch(() => win32.focusWindow(minW.hwnd));
        windowMinimized.set(String(minW.hwnd), false);
        syncDockSoon();
        return;
      }
      // 点之前它已经在前台了：看不出点击有没有打开窗口，不学
      if (proc && trayLeft()[proc] !== true && procKey((lastSysInfoCache || {}).foregroundProcess) !== proc) learnTrayLeft(proc, exePath);
      // 2) 应用隐藏在系统托盘里（无可见窗、且存在有效的真实主窗口快照）：不再被历史误学成 false 的黑名单挡住，直接从右上角图标用神奇效果展开
      const plan = proc && proc !== 'explorer' ? trayExpandPlan(id, clientX, clientLeft, tw) : null;
      if (plan) {
        try {
          const tb = tw && !tw.isDestroyed() ? tw.getBounds() : null;
          if (tb) plan.iconTarget = { x: tb.x + Number(clientX || 0), y: tb.y + 4, w: 22, h: 18 };
        } catch { }
        if (plan.key) { closedToBg.delete(String(plan.key)); closedToBgAt.delete(String(plan.key)); }
        markTrayGenieActive(proc, exePath);
        const open = plan.restoreHwnd
          ? () => { win32.focusWindow(plan.restoreHwnd); syncDockSoon(); }
          : () => {
              send();
              // 对 WeGame / 抖音 / Steam 等需双击才弹出主窗的托盘软件：220ms 后若仍未出现可见窗，自动补一次 wakeApp 兜底
              setTimeout(() => {
                if (isQuitting || findAppWindowForTray(proc, exePath, false)) return;
                if (ic && win32.wakeApp) win32.wakeApp(ic.pid, ic.appName || ic.processName, ic.exePath, ic.hwnd).catch(() => { });
              }, 220);
            };
        genie.expandFromTray({ ...plan, proc, open }).catch(() => open());
        return;
      }
    }
    send();
  });
  // 托盘应用的菜单开着时键盘焦点还在原来的窗口（应用的菜单要靠它自己的前台才不会关），Esc 到不了菜单栏：
  // 菜单开着的这段时间临时注册全局 Esc，按下就关菜单（和 macOS 一样）。最多 60 秒，页面没了就自动撤
  let menuEscWin = null;
  let menuEscReg = false;
  let menuEscTimer = null;
  const menuEscOff = () => {
    clearTimeout(menuEscTimer);
    menuEscWin = null;
    if (menuEscReg) { menuEscReg = false; setEscOwner('traymenu', null); }
  };
  // 排查多屏状态用（远程调试时在页面里调 macShell.screenState()）
  ipcMain.handle('screen-state', () => ({
    fgDisplayId, dockDisplayId, dockFgHereSent, dockCur: dockDisplay().id, primary: screen.getPrimaryDisplay().id,
    displays: screen.getAllDisplays().map((d) => ({ id: d.id, b: d.bounds, sf: d.scaleFactor })),
    dock: windows.dock && !windows.dock.isDestroyed() ? windows.dock.getBounds() : null,
  }));
  ipcMain.on('menu-esc', (e, on) => {
    if (!on) { menuEscOff(); return; }
    // 谁注册的就回给谁（程序坞的右键菜单也用它；以前一律回给菜单栏，程序坞收不到）
    let from = null;
    try { from = BrowserWindow.fromWebContents(e.sender); } catch { }
    menuEscWin = from || senderTop(e);
    clearTimeout(menuEscTimer);
    menuEscTimer = setTimeout(menuEscOff, 60000);
    menuEscReg = true;
    setEscOwner('traymenu', () => {
      const w = menuEscWin;
      if (w && !w.isDestroyed()) w.webContents.send('menu-esc-pressed');
      menuEscOff();
    });
  });
  ipcMain.on('tray-menu-cancel', () => win32.trayMenuCancel && win32.trayMenuCancel());
  // 菜单栏画的托盘菜单的位置（窗口内 DIP 矩形）→ 物理像素交给 tray-host
  ipcMain.on('tray-menu-rects', (e, list) => {
    const tw = senderTop(e);
    const out = [];
    for (const r of list || []) {
      if (!Array.isArray(r) || r.length < 4) continue;
      const a = topClientToPhysical(r[0], r[1], tw);
      const b = topClientToPhysical(r[2], r[3], tw);
      if (a && b) out.push([a.x, a.y, b.x, b.y]);
    }
    if (win32.trayMenuRects) win32.trayMenuRects(out);
  });
  ipcMain.on('tray-menu-select', (_, path) => win32.trayMenuSelect && win32.trayMenuSelect(path));
  ipcMain.on('tray-menu-expand', (_, path) => win32.trayMenuExpand && win32.trayMenuExpand(path));
  // 菜单栏页面准备好画托盘菜单时打开（页面重新加载会先关再开）
  ipcMain.on('tray-menu-skin', (_, on) => win32.trayMenuSkin && win32.trayMenuSkin(Boolean(on)));
  ipcMain.on('tray-native-next', () => win32.trayNativeNext && win32.trayNativeNext());
  // 退出之后两边同步刷新：立刻清掉右上角托盘图标 + 刷新程序坞运行态（进程可能晚一点才结束，700ms 再补一次）
  const pruneTrayAfterQuit = () => {
    try { if (win32.trayPrune) win32.trayPrune(); } catch { }
    try { if (!isQuitting) refreshWindowList(); } catch { }
    setTimeout(() => {
      try { if (win32.trayPrune) win32.trayPrune(); } catch { }
      try { if (!isQuitting) refreshWindowList(); } catch { }
    }, 700);
  };
  ipcMain.on('tray-quit-app', (_, id, pid) => {
    if (pid && win32.quitAppFull) win32.quitAppFull(pid).then((r) => { diag.log('quit-app', { from: 'tray', pid, r }); pruneTrayAfterQuit(); }).catch(() => { });
    else if (win32.trayQuitApp) { win32.trayQuitApp(id); pruneTrayAfterQuit(); }
  });
  ipcMain.handle('quit-app-full', async (_, pid, force, from) => {
    const t0 = Date.now();
    const r = win32.quitAppFull ? await win32.quitAppFull(pid, Boolean(force)) : null;
    try { diag.log('quit-app', { from: from || 'dock', pid, force: Boolean(force), r }); } catch { }
    pruneTrayAfterQuit();
    // 结束了进程、马上又被它自己的系统服务拉起来（ToDesk、向日葵这类远控，一些安全 / 同步软件）：告诉用户，给「彻底退出」
    if (r && r.ok && r.killed > 0 && r.root) {
      await new Promise((res) => setTimeout(res, 2500));
      const g = await findGuardian(r.root, t0).catch(() => null);
      try { diag.log('quit-guarded', { root: r.root, g }); } catch { }
      if (g) r.guarded = g;
    }
    return r;
  });
  ipcMain.handle('stop-guard-service', async (_, services, root) => stopGuardService(services, root));
  // 菜单栏里每个托盘图标的位置（DIP，窗口内坐标）{ id: [l, t, r, b] }
  ipcMain.on('tray-rects', (e, rects) => {
    const tw = senderTop(e);
    trayRectsBy.set(tw, rects || {});
    if (tw === (trayTop && !trayTop.isDestroyed() ? trayTop : windows.top)) pushTrayRects();
  });
  ipcMain.handle('wake-app', async (_, pid, name, exePath, hwnd) => {
    const proc = exePath ? procKey(path.basename(String(exePath), '.exe')) : procKey(name);
    // 若刚才 tray-click 已经在播神奇效果，跳过 320ms 兜底重复唤醒，防止打断动画或把微信等再次点回托盘
    if (isTrayGenieActive(proc, exePath)) {
      return { ok: true, how: 'genie-in-flight' };
    }
    if (genie) {
      // 1) 从 ‹ 抽屉或托盘菜单唤醒时，若应用有最小化窗口 → 同步走程序坞神奇效果还原
      const minW = findAppWindowForTray(proc, exePath, true);
      if (minW) {
        markTrayGenieActive(proc, exePath);
        if (isGameWinInfo(minW)) await fastSwitchToGame(minW.hwnd);
        else await genie.restore(minW.hwnd, true, minW).catch(() => win32.focusWindow(minW.hwnd));
        diag.log('wake-app', { pid, name, how: 'genie-restore', ok: true });
        return { ok: true, how: 'genie-restore' };
      }
      // 2) 若应用完全藏在托盘（无可见窗）且有历史窗口快照 → 从右上角菜单栏位置用神奇效果展开
      const visW = findAppWindowForTray(proc, exePath, false);
      const meta = !visW ? findTrayWinMeta(proc, exePath) : null;
      if (meta && meta.path && meta.rect && fs.existsSync(meta.path) && onSomeDisplay(meta.rect)) {
        markTrayGenieActive(proc, exePath);
        let iconTarget = null;
        try {
          const tw = trayTopWin();
          const tb = tw && !tw.isDestroyed() ? tw.getBounds() : null;
          if (tb) iconTarget = { x: tb.x + tb.width - 210, y: tb.y + 4, w: 22, h: 18 };
        } catch { }
        let wakeRes = null;
        const open = () => { wakeRes = win32.wakeApp(pid, name, exePath, hwnd).catch(() => null); return wakeRes; };
        await genie.expandFromTray({ imgPath: meta.path, rect: meta.rect, key: meta.hwnd, iconTarget, proc, open }).catch(() => open());
        const r = wakeRes ? await wakeRes : { ok: true, how: 'genie-tray' };
        diag.log('wake-app', { pid, name, how: 'genie-expand-tray', ok: Boolean(r && r.ok) });
        return r || { ok: true, how: 'genie-expand-tray' };
      }
    }
    const r = await win32.wakeApp(pid, name, exePath, hwnd);
    diag.log('wake-app', { pid, name, how: r && r.how, ok: Boolean(r && r.ok) });
    return r;
  });

  // 程序坞统一闭环激活引擎：固定区 / 运行区 / 最近使用区 / 最小化缩略图全部走此唯一入口，
  // 基于主进程权威窗口与托盘状态逐级执行（切可见窗 → 还原最小化 → 纯净托盘单击/双击唤醒 → 重启激活），每步真实验证并记录日志
  const DOCK_DUP_LOGIN = new Set(['qq', 'tim', 'weixin', 'wechat', 'wxwork', 'dingtalk']);
  function dockSafeDir(p) {
    const s = String(p || '').replace(/\//g, '\\').toLowerCase();
    const i = s.lastIndexOf('\\');
    if (i <= 0) return '';
    const d = s.slice(0, i + 1);
    if (d.split('\\').filter(Boolean).length < 3) return '';
    if (/^[a-z]:\\windows\\/.test(d)) return '';
    if (/^[a-z]:\\program files( \(x86\))?\\(common files\\|windowsapps\\)?$/.test(d)) return '';
    return d;
  }
  function dockProcMatch(cand, want) {
    const c = String(cand || '').toLowerCase();
    const w = String(want || '').toLowerCase();
    if (!c || !w) return false;
    return c === w || (w.length >= 4 && c.includes(w));
  }
  function fastSwitchToGame(hwnd) {
    // 切回全屏/无边框游戏前 0ms 让 Dock 和顶栏立刻收起并穿透，避免透明置顶窗口在 DirectX SwapChain 恢复瞬间拖慢 DWM 合成导致卡顿
    if (windows.dock && !windows.dock.isDestroyed()) {
      try {
        windows.dock.webContents.send('dock-pointer-out');
        windows.dock.setIgnoreMouseEvents(true, { forward: true });
        dockIgnoring = true;
      } catch { }
    }
    applyGameFullscreenInstant(true);
    return win32.focusWindow(hwnd).catch(() => null);
  }
  ipcMain.handle('dock-activate', async (_, spec) => {
    const t0 = Date.now();
    const s = spec && typeof spec === 'object' ? spec : {};
    userActedAt = t0;
    const rawTarget = String(s.target || s.exe || '').trim();
    const finish = (res) => {
      try { diag.log('dock-activate', { name: s.name || '', proc: s.proc || '', how: (res && res.how) || '', ok: Boolean(res && res.ok), ms: Date.now() - t0 }); } catch { }
      return res;
    };
    if (rawTarget === '__startmenu__') { toggleStartMenu('dock'); return finish({ ok: true, how: 'startmenu' }); }
    if (rawTarget === '__spotlight__') { toggleLaunchpad(); return finish({ ok: true, how: 'launchpad' }); }

    const resolvedExe = rawTarget ? exeForLogin(rawTarget) : '';
    const exe = resolvedExe || (s.exe && /\.exe$/i.test(String(s.exe)) ? String(s.exe) : '');
    const exeLow = exe.toLowerCase();
    const proc = (exe ? path.basename(exe, '.exe') : String(s.proc || '')).toLowerCase();
    const dirLow = dockSafeDir(exe || rawTarget);
    const nameLow = String(s.name || '').trim().toLowerCase();
    const cache = Array.isArray(mcWindowCache) ? mcWindowCache : [];

    // 1) 若指定了具体窗口句柄（如点击最小化缩略图或单窗应用）
    const wantHwnd = s.hwnd ? String(s.hwnd) : '';
    if (wantHwnd) {
      const w = cache.find((x) => x && String(x.hwnd) === wantHwnd);
      if (w) {
        const fgNow = String((lastSysInfoCache && lastSysInfoCache.foregroundHwnd) || '');
        if (!w.isMinimized && fgNow === wantHwnd && !s.forceFocus) return finish({ ok: true, how: 'already-fg' });
        noteFgMru(wantHwnd);
        const stageRouted = stageTryRouteActivate(wantHwnd, w);
        if (stageRouted) return finish(await stageRouted);
        const isMin = windowMinimized.has(wantHwnd) ? windowMinimized.get(wantHwnd) : Boolean(w.isMinimized);
        const isGame = isGameWinInfo(w);
        const wInfo = isMin ? { ...w, fallbackSnap: findTrayWinMeta(w.processName, w.exePath) } : w;
        const fr = isGame
          ? await fastSwitchToGame(wantHwnd)
          : (genie && isMin ? await genie.restore(wantHwnd, true, wInfo).catch(() => null) : await win32.focusWindow(wantHwnd).catch(() => null));
        if (isMin) windowMinimized.set(wantHwnd, false);
        if (fr && fr.ok !== false) return finish({ ok: true, how: isGame ? 'focus-game' : (isMin ? 'restore-hwnd' : 'focus-hwnd') });
      }
    }

    // 2) 查找该应用在主进程权威窗口列表中的存活窗口
    let liveWins = [];
    if (s.id === 'finder' || rawTarget === 'explorer') {
      liveWins = cache.filter((w) => w && (w.className === 'CabinetWClass' || w.className === 'ExploreWClass'));
    } else if (exeLow || proc || dirLow || (nameLow && s.id !== 'settings')) {
      liveWins = cache.filter((w) => {
        if (!w) return false;
        if (exeLow && String(w.exePath || '').toLowerCase() === exeLow) return true;
        if (proc && dockProcMatch(w.processName, proc)) return true;
        if (dirLow) {
          const wd = dockSafeDir(w.exePath);
          if (wd && (wd === dirLow || wd.startsWith(dirLow))) return true;
        }
        if (!proc && !exeLow && nameLow && String(w.appName || '').trim().toLowerCase() === nameLow) return true;
        return false;
      });
    }
    const visWin = liveWins.find((w) => !w.isMinimized);
    if (visWin) {
      const h = String(visWin.hwnd);
      const fgNow = String((lastSysInfoCache && lastSysInfoCache.foregroundHwnd) || '');
      if (fgNow === h && !s.forceFocus) return finish({ ok: true, how: 'already-fg' });
      noteFgMru(h);
      const stageRouted = stageTryRouteActivate(h, visWin);
      if (stageRouted) return finish(await stageRouted);
      const isGame = isGameWinInfo(visWin);
      const fr = isGame ? await fastSwitchToGame(h) : await win32.focusWindow(h).catch(() => null);
      if (fr && fr.ok !== false) return finish({ ok: true, how: isGame ? 'focus-game' : 'focus-vis' });
    }
    const minWin = liveWins.find((w) => (windowMinimized.has(String(w.hwnd)) ? windowMinimized.get(String(w.hwnd)) : Boolean(w.isMinimized)));
    if (minWin) {
      const h = String(minWin.hwnd);
      noteFgMru(h);
      const stageRouted = stageTryRouteActivate(h, minWin);
      if (stageRouted) return finish(await stageRouted);
      const isGame = isGameWinInfo(minWin);
      const wInfo = { ...minWin, fallbackSnap: findTrayWinMeta(minWin.processName, minWin.exePath) };
      const fr = isGame
        ? await fastSwitchToGame(h)
        : (genie ? await genie.restore(h, true, wInfo).catch(() => null) : await win32.focusWindow(h).catch(() => null));
      windowMinimized.set(h, false);
      if (fr && fr.ok !== false) return finish({ ok: true, how: isGame ? 'focus-game' : 'restore-min' });
    }

    // 3) 窗口不可见/已收进托盘：查找实时托盘图标并走闭环纯净唤醒（先检可见 → 单击 → 双击 → UIA/重激活）
    // 资源管理器是系统外壳：托盘里的蓝牙、音量、网络这些图标都挂在 explorer.exe 名下，拿它们去「唤醒」会点开蓝牙设置，
    // 再用不带参数的 explorer.exe 打开主文件夹（程序坞点「计算机」弹出两个窗口）。外壳不走托盘唤醒，直接开「此电脑」
    const shellExplorer = s.id === 'finder' || rawTarget === 'explorer' || proc === 'explorer';
    const icons = (!shellExplorer && win32.trayHostActive()) ? win32.getTrayIcons() : [];
    const ic = Array.isArray(icons) ? (
      (s.pid && icons.find((i) => i && Number(i.pid) === Number(s.pid))) ||
      (exeLow && icons.find((i) => i && String(i.exePath || '').toLowerCase() === exeLow)) ||
      (proc && icons.find((i) => i && String(i.processName || '').toLowerCase() === proc)) ||
      (proc.length >= 4 && icons.find((i) => i && String(i.processName || '').toLowerCase().includes(proc))) ||
      (dirLow && icons.find((i) => { const d = dockSafeDir(i && i.exePath); return d && (d === dirLow || d.startsWith(dirLow) || dirLow.startsWith(d)); })) ||
      (nameLow && s.id !== 'settings' && icons.find((i) => i && String(i.appName || i.tip || '').trim().toLowerCase() === nameLow)) ||
      null
    ) : null;
    if (!shellExplorer && (ic || s.pid)) {
      const wakePid = (ic && ic.pid) || s.pid || 0;
      const wakeName = (ic && (ic.appName || ic.processName)) || s.name || proc;
      const wakeExe = (ic && ic.exePath) || exe;
      const wakeHwnd = (ic && ic.hwnd) || 0;
      const wakeProc = proc || (ic ? procKey(ic.processName) : '');
      // 台前调度开启时从程序坞唤醒托盘常驻软件（如微信）：同步把旧舞台收归侧栏并将微信设为新舞台焦点
      if (stage.on && wakeProc && !stage.activeKeys.has(wakeProc) && stage.activeKeys.size > 0) {
        const prevActive = new Set(stage.activeKeys);
        stage.fgKey = wakeProc;
        stage.activeKeys = new Set([wakeProc]);
        stageQueue(() => stageSweep(new Set([wakeProc]), prevActive), 'sweep-wake');
      }
      const meta = genie ? findTrayWinMeta(wakeProc, wakeExe) : null;
      if (genie && meta && meta.path && meta.rect && fs.existsSync(meta.path) && onSomeDisplay(meta.rect)) {
        markTrayGenieActive(wakeProc, wakeExe);
        let iconTarget = null;
        try {
          // 托盘常驻应用（微信、QQ 等）实际收在右上角菜单栏托盘里：从程序坞点开时直接从右上角对应托盘图标向下以神奇效果展开，自然流畅不摞在 Dock 图标上
          const tw = trayTopWin();
          const tb = tw && !tw.isDestroyed() ? tw.getBounds() : null;
          if (tb) {
            const rects = trayRectsBy.get(tw) || {};
            const r = ic && ic.id ? rects[ic.id] : null;
            if (Array.isArray(r) && r.length >= 4 && r[2] > r[0]) {
              iconTarget = { x: tb.x + Math.round((r[0] + r[2]) / 2), y: tb.y + 2, w: Math.max(20, Math.round(r[2] - r[0])), h: 16 };
            } else {
              iconTarget = { x: tb.x + tb.width - 210, y: tb.y + 2, w: 22, h: 16 };
            }
          }
        } catch { }
        let wakePromise = null;
        const open = () => { wakePromise = win32.wakeApp(wakePid, wakeName, wakeExe, wakeHwnd).catch(() => null); return wakePromise; };
        await genie.expandFromTray({ imgPath: meta.path, rect: meta.rect, key: meta.hwnd, iconTarget, proc: wakeProc, open }).catch(() => open());
        const wRes = wakePromise ? await wakePromise : null;
        if (wRes && wRes.ok && wRes.how && wRes.how !== 'none') {
          setTimeout(() => { try { refreshWindowList(); } catch { } }, 350);
          return finish({ ok: true, how: `wake-genie:${wRes.how}` });
        }
      }
      const wRes = await win32.wakeApp(wakePid, wakeName, wakeExe, wakeHwnd).catch(() => null);
      if (wRes && wRes.ok && wRes.how && wRes.how !== 'none') {
        setTimeout(() => { try { refreshWindowList(); } catch { } }, 350);
        return finish({ ok: true, how: `wake:${wRes.how}` });
      }
    }

    // 4) 兜底启动（跳过微信/QQ 等已有托盘进程时的重复启动，防止弹双登录框）
    if (rawTarget && s.allowLaunch !== false && !(ic && DOCK_DUP_LOGIN.has(proc))) {
      const lr = await win32.launchTarget(shellExplorer ? 'explorer' : rawTarget).catch((e) => ({ ok: false, error: e && e.message }));
      setTimeout(() => { try { refreshWindowList(); } catch { } }, 600);
      return finish({ ...(lr || { ok: false }), how: lr && lr.missing ? 'missing' : 'launch' });
    }
    return finish({ ok: false, how: 'none' });
  });
  ipcMain.handle('kill-pid', (_, pid) => win32.killPid(pid));
  ipcMain.handle('arrange-desktop', async (_, mode) => {
    // macOS 方式 = 以后一直按 macOS 排；Windows 方式 = 不再自动排
    // 'mac' = 改回右上角排法（放回记下的位置）；'cleanup' = 整理（吸到最近的格子）；'sort:…' = 整理方式；'keep:…' = 排序方式
    mode = String(mode || '');
    if (mode.startsWith('keep:')) {
      store.updateSettings({ deskSortBy: mode.slice(5) });
      broadcast('state-update', store.getState());
      setTimeout(() => tidyDesktopIcons(true), 100);
      return { ok: true };
    }
    if (mode === 'mac' && store.getState().settings.macDesktopIcons !== false) mode = 'cleanup';
    store.updateSettings({ macDesktopIcons: mode !== 'win' });
    let res;
    if (mode === 'win') {
      // 先把排列区域设好（每块屏让开菜单栏，主屏让开小组件，见 desktopWinAreas），再请系统在区域里从左上角排
      await tidyDesktopIcons(true);
      // 主屏那块排列区域（第一块就是主屏，见 desktopWinAreas）
      const { rects } = desktopWinAreas();
      res = await win32.desktopWinLayout(rects ? rects.split(';')[0] : '');
      diag.log('desktop-win-layout', res);
    }
    else {
      const sf = getPrimaryScale();
      const sortBy = mode.startsWith('sort:') ? mode.slice(5) : mode === 'cleanup' ? 'cleanup' : '';
      const r = await win32.desktopMacLayout(MENUBAR_H * sf, 96 * sf, -1, sortBy, widgetAvoid(), null, deskPosFile());
      if (r && typeof r.count === 'number') desktopIconCount = r.count;
      res = { count: r && r.count };
    }
    // 和访达一样：整理完图标直接就位，不弹提示
    return res;
  });
  ipcMain.handle('peek-native-taskbar', async () => {
    const sf = getPrimaryScale();
    await win32.setTaskbarVisible(true, sf);
    setTimeout(async () => {
      if (!isQuitting && store.getState().settings.hideWindowsTaskbar) {
        await applyTaskbarAndWorkArea();
      }
    }, 6000);
    return { ok: true };
  });
  ipcMain.handle('recover-taskbar', async () => {
    try {
      store.updateSettings({ hideWindowsTaskbar: false });
      broadcast('state-update', store.getState());
      await win32.stopWatchdog().catch(() => { });
      await win32.setEdgeBars([]).catch(() => { });
      const r = await (win32.recoverTaskbar ? win32.recoverTaskbar() : win32.setTaskbarVisible(true, getPrimaryScale()));
      return { ok: true, r };
    } catch (e) {
      return { ok: false, error: e && e.message };
    }
  });
  ipcMain.handle('list-installed-apps', async () => {
    if (!cachedInstalledApps.length) await refreshInstalledApps(0);
    return cachedInstalledApps;
  });
  ipcMain.handle('extract-icon', (_, filePath) => win32.extractIcon(filePath));
  ipcMain.on('request-min-snap', (_, arg) => requestMinSnap(arg));
  // 启动台右键「卸载…」：找这个应用在「已安装的应用」里登记的卸载程序并运行（卸载程序自己会问要不要卸载）；
  // 商店应用、找不到登记的：打开 Windows 设置的「已安装的应用」。返回 { ok, how: 'uninstaller' | 'settings' }
  ipcMain.handle('uninstall-app', async (_, target, name) => uninstallApp(String(target || ''), String(name || '')));
  ipcMain.handle('login-items', () => loginEnabledExes());
  ipcMain.handle('login-exe', (_, target) => exeForLogin(target));
  ipcMain.handle('set-login-item', (_, target, on, name) => setLoginItem(target, Boolean(on), name));
  // 文件内容缩略图（和 macOS 一样：图片、视频、PDF 显示内容本身，不显示一张写着扩展名的白纸）；取不到返回 ''，页面继续用图标
  const thumbCache = new Map();
  ipcMain.handle('file-thumb', async (_, filePath, size) => {
    const p = String(filePath || '');
    if (!THUMB_EXT.test(p) || !fs.existsSync(p)) return '';
    let st;
    try { st = fs.statSync(p); } catch { return ''; }
    const key = `${p}|${st.mtimeMs}|${size || 128}`;
    if (thumbCache.has(key)) return thumbCache.get(key);
    let url = '';
    try {
      const n = Math.max(32, Math.min(512, Number(size) || 128));
      const img = await nativeImage.createThumbnailFromPath(p, { width: n, height: n });
      if (img && !img.isEmpty()) url = img.toDataURL();
    } catch { }
    thumbCache.set(key, url);
    if (thumbCache.size > 300) thumbCache.delete(thumbCache.keys().next().value);
    return url;
  });

  ipcMain.on('genie-ready', (_, id) => genie && genie.onReady(id));
  ipcMain.on('genie-done', (_, id) => genie && genie.onDone(id));
  ipcMain.on('dock-metrics', (_, m) => genie && genie.onDockMetrics(m));
  // 程序坞玻璃底板（1:1 macOS）：底下垫系统实时模糊；拖窗口碰到上沿先顿住。换成屏幕物理像素交给桌面鼠标进程
  ipcMain.on('dock-slab', (e, r) => {
    try {
      const d = windows.dock;
      if (!d || d.isDestroyed() || e.sender !== d.webContents) return;
      if (!r || !d.isVisible()) { global.__mgDockSlab = null; win32.setDockSlab(null); return; }
      const b = d.getBounds();
      const dip = { x: b.x + r.x, y: b.y + r.y, width: r.w, height: r.h };
      const sf = screen.getDisplayMatching({ x: Math.round(dip.x), y: Math.round(dip.y), width: Math.max(1, Math.round(dip.width)), height: Math.max(1, Math.round(dip.height)) }).scaleFactor || 1;
      let phys;
      if (typeof screen.dipToScreenPoint === 'function') {
        const p0 = screen.dipToScreenPoint({ x: Math.round(b.x), y: Math.round(b.y) });
        phys = { l: Math.round(p0.x + r.x * sf), t: Math.round(p0.y + r.y * sf), r: Math.round(p0.x + (r.x + r.w) * sf), b: Math.round(p0.y + (r.y + r.h) * sf) };
      } else {
        phys = { l: Math.round(dip.x), t: Math.round(dip.y), r: Math.round(dip.x + dip.width), b: Math.round(dip.y + dip.height) };
      }
      global.__mgDockSlab = phys; // 体检用
      win32.setDockSlab({ ...phys, push: Math.round(16 * sf), rad: Math.round((r.rad || 0) * sf), hwnd: getWinHwnd(d) || '0' });
    } catch { }
  });
  ipcMain.on('dock-live-thumbs-show', (_, items) => dockLiveShow(items));
  ipcMain.on('dock-live-thumbs-hide', () => dockLiveHide());
  ipcMain.on('dock-tile-shown', (_, hwnd) => genie && genie.onDockTileShown(hwnd));

  ipcMain.handle('focus-window', async (_, hwnd) => {
    userActedAt = Date.now(); // 弹出层关掉时不要把前台抢回去（见 browser-window-created）
    noteFgMru(hwnd);
    const key = String(hwnd);
    const info = Array.isArray(mcWindowCache) ? mcWindowCache.find((w) => w && String(w.hwnd) === key) : null;
    const stageRouted = stageTryRouteActivate(key, info);
    if (stageRouted) return stageRouted;
    // 窗口列表里没有的（软件自己藏到托盘的，比如灵动岛记下的微信窗口）不是最小化：不播从程序坞飞出来的动画
    const minimized = windowMinimized.has(key) ? windowMinimized.get(key) : Boolean(info ? info.isMinimized !== false : false);
    if (genie) return genie.restore(hwnd, minimized, info);
    return win32.focusWindow(hwnd);
  });

  ipcMain.handle('minimize-window', async (_, hwnd) => {
    const info = Array.isArray(mcWindowCache) ? mcWindowCache.find((w) => w && String(w.hwnd) === String(hwnd)) : null;
    if (genie) return genie.minimize(hwnd, null, info);
    return win32.minimizeWindow(hwnd);
  });
  ipcMain.handle('maximize-toggle', (_, hwnd) => win32.toggleMaximizeWindow(hwnd));
  ipcMain.handle('tile-window', (_, hwnd, mode) => win32.tileWindow(hwnd, mode));
  ipcMain.on('toggle-switcher', () => toggleSwitcher());
  ipcMain.handle('get-cursor-point', () => { try { return screen.getCursorScreenPoint(); } catch { return null; } });
  ipcMain.on('selfheal', (e, what, extra) => {
    let w = '';
    try { w = String(e.sender.getURL()).split('/').pop().replace(/\.html.*$/, ''); } catch { }
    selfHeal(`${w}:${what}`, extra && typeof extra === 'object' ? extra : undefined);
  });
  ipcMain.on('switcher-ready', () => {
    clearTimeout(swReadyTimer);
    const w = windows.switcher;
    if (w && !w.isDestroyed() && !w.isVisible()) w.showInactive();
  });
  ipcMain.handle('switcher-visible', () => Boolean(windows.switcher && !windows.switcher.isDestroyed() && windows.switcher.isVisible()));
  ipcMain.on('hide-switcher', () => {
    if (windows.switcher && !windows.switcher.isDestroyed()) windows.switcher.hide();
  });
  ipcMain.on('toggle-force-quit', () => toggleForceQuit());
  ipcMain.on('hide-force-quit', () => {
    if (windows.forceQuit && !windows.forceQuit.isDestroyed()) windows.forceQuit.hide();
  });
  ipcMain.on('toggle-notif', () => {
    if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send('toggle-notif');
  });
  ipcMain.on('open-settings', (_, pane) => openSettings(pane || 'general'));
  ipcMain.on('open-feedback', () => openFeedback());
  ipcMain.on('close-feedback', (e) => {
    const w = BrowserWindow.fromWebContents(e.sender) || windows.feedback;
    if (w && !w.isDestroyed()) w.close();
  });
  ipcMain.handle('feedback-files', (_, paths) => (Array.isArray(paths) ? paths : []).map(fbFileInfo).filter(Boolean));
  ipcMain.handle('feedback-pick', async (e) => {
    const r = await require('electron').dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      title: '添加图片或视频', properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片和视频', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'wmv'] }],
    });
    return r.canceled ? [] : r.filePaths.map(fbFileInfo).filter(Boolean);
  });
  ipcMain.handle('feedback-send', (e, data) => sendFeedback(e.sender, data).catch((err) => ({ ok: false, error: String((err && err.message) || err) })));
  ipcMain.handle('feedback-mode', () => (diag.enabled() ? 'upload' : 'save'));
  ipcMain.on('hide-settings', () => {
    if (windows.settings && !windows.settings.isDestroyed()) windows.settings.hide();
  });
  ipcMain.handle('get-app-version', () => updater.getCurrentVersion());
  ipcMain.handle('check-for-updates', async () => {
    const r = await checkUpd();
    noteUpdateCheck(r);
    return r;
  });
  ipcMain.handle('download-and-apply-update', (_, manifest) => runUpdate(manifest));
  ipcMain.handle('trigger-screenshot', async () => {
    if (windows.top && !windows.top.isDestroyed()) {
      isFullscreenHidden = true;
      screenshotHideUntil = Date.now() + 2500;
      windows.top.hide();
    }
    return win32.triggerScreenshot();
  });
  // 关于本机：和 macOS「macOS Tahoe 26.1」一样写「MacGlass 版本名 版本号」（版本名在 package.json 的 codename；bridge 里原来写死了 v2.0）
  ipcMain.handle('get-about-info', async () => {
    const info = (await win32.getAboutInfo().catch(() => null)) || {};
    let codename = '';
    try { codename = require('./package.json').codename || ''; } catch { }
    return { ...info, macGlassVersion: `MacGlass ${codename ? `${codename} ` : ''}${app.getVersion()}`, codename };
  });
  ipcMain.handle('close-window', (_, hwnd) => win32.closeWindow(hwnd));
  ipcMain.handle('send-media-key', async (_, action) => {
    const res = await win32.sendMediaKey(action);
    const hudMap = {
      playpause: { source: '媒体', title: '播放 / 暂停' },
      next: { source: '媒体', title: '下一曲' },
      prev: { source: '媒体', title: '上一曲' },
      volup: { source: '音量', title: '提高音量 🔊' },
      voldown: { source: '音量', title: '降低音量 🔉' },
      mute: { source: '音量', title: '静音切换 🔇' },
    };
    if (hudMap[action] && windows.top && !windows.top.isDestroyed()) {
      sendIslandAlert({ ...hudMap[action], body: 'HUD' });
    }
    return res;
  });
  ipcMain.handle('lock-screen', () => win32.lockScreen());
  ipcMain.handle('show-desktop', () => toggleShowDesktop());
  ipcMain.handle('mission-control', (_, mode) => { toggleMissionControl(mode); return { ok: true }; });
  ipcMain.on('toggle-mission-control', (_, mode) => toggleMissionControl(mode));
  ipcMain.on('hide-mission-control', () => hideMissionControl());
  ipcMain.on('mission-control-ready', () => { if (mcReadyWaiter) mcReadyWaiter(); });
  ipcMain.on('mc-live-show', (_, items) => mcLiveShow(items));
  ipcMain.on('mc-live-hide', () => mcLiveHide());
  ipcMain.handle('switch-space', (_, dir) => win32.switchSpace(dir));
  let lastTrashMeta = null; // { path, rect, hwnd }
  const isTrashWin = (w) => Boolean(w && (w.className === 'CabinetWClass' || w.className === 'ExploreWClass') && /回收站|recycle\s*bin/i.test(String(w.title || '')));
  ipcMain.handle('open-recycle-bin', async (_, anchorX) => {
    const cache = Array.isArray(mcWindowCache) ? mcWindowCache : [];
    const trashWins = cache.filter(isTrashWin);
    const visTrash = trashWins.find((w) => !(windowMinimized.has(String(w.hwnd)) ? windowMinimized.get(String(w.hwnd)) : Boolean(w.isMinimized)));
    if (visTrash) {
      noteFgMru(String(visTrash.hwnd));
      return win32.focusWindow(visTrash.hwnd);
    }
    const minTrash = trashWins.find((w) => (windowMinimized.has(String(w.hwnd)) ? windowMinimized.get(String(w.hwnd)) : Boolean(w.isMinimized)));
    if (minTrash) {
      const h = String(minTrash.hwnd);
      noteFgMru(h);
      const wInfo = { ...minTrash, fallbackSnap: lastTrashMeta };
      const r = genie ? await genie.restore(h, true, wInfo).catch(() => win32.focusWindow(h)) : await win32.focusWindow(h);
      windowMinimized.set(h, false);
      return r;
    }
    if (!genie) return win32.openRecycleBin();
    const d = dockDisplay();
    const db = d.bounds;
    const ax = Number(anchorX) > 0 ? db.x + Number(anchorX) : db.x + Math.round(db.width * 0.65);
    const iconTarget = { x: ax, y: db.y + db.height - 46, w: 48, h: 48 };
    const hasSnap = Boolean(lastTrashMeta && lastTrashMeta.path && lastTrashMeta.rect && fs.existsSync(lastTrashMeta.path) && onSomeDisplay(lastTrashMeta.rect));
    const defW = Math.min(960, Math.round(db.width * 0.60));
    const defH = Math.min(620, Math.round(db.height * 0.62));
    const defRect = {
      left: db.x + Math.round((db.width - defW) / 2),
      top: db.y + Math.round((db.height - defH) / 2),
      right: db.x + Math.round((db.width + defW) / 2),
      bottom: db.y + Math.round((db.height + defH) / 2),
    };
    const open = () => win32.openRecycleBin().catch(() => null);
    await genie.expandFromTray({
      imgPath: hasSnap ? lastTrashMeta.path : '',
      rect: hasSnap ? lastTrashMeta.rect : defRect,
      card: !hasSnap,
      iconTarget,
      proc: 'explorer',
      open,
    }).catch(() => open());
    // 打开后静默拍一张真实回收站窗口快照和准确位置，下次点废纸篓直接用真实画面和精准坐标展开
    setTimeout(async () => {
      try {
        await refreshWindowList();
        const tw = (Array.isArray(mcWindowCache) ? mcWindowCache : []).find(isTrashWin);
        if (tw && tw.hwnd) {
          const shot = await win32.captureWindow(tw.hwnd).catch(() => null);
          const rect = shot && shot.rect ? genie.toDip(shot.rect) : null;
          if (shot && shot.path && rect) lastTrashMeta = { path: shot.path, rect, hwnd: String(tw.hwnd) };
        }
      } catch { }
    }, 650);
    return { ok: true };
  });
  ipcMain.handle('empty-recycle-bin', () => win32.emptyRecycleBin());
  // Dock 右键「隐藏」：窗口收起来但不算最小化（不进程序坞右边、不播神奇效果），点应用图标就还原
  ipcMain.handle('hide-app-windows', (_, hwnds) => hideAppWindows(hwnds));
  // 「全部显示」：把隐藏起来的窗口都放回来（不抢前台）
  ipcMain.handle('show-hidden-apps', async () => {
    const list = [...hiddenByUser];
    hiddenByUser.clear();
    if (list.length) { try { await win32.unhideWindows(list); } catch { } }
    refreshWindowList();
    return { ok: true, n: list.length };
  });
  ipcMain.on('hidden-count', (e) => { e.returnValue = hiddenByUser.size; });

  ipcMain.handle('get-wallpaper', () => wallpaperState);
  // 渲染进程的诊断事件（Dock 重画原因等）；设置里「发送诊断信息」
  ipcMain.on('diag-log', (_, type, data) => diag.log(String(type).slice(0, 40), data));
  ipcMain.handle('diag-enabled', () => diag.enabled());
  // 调试用：把程序坞挪到第 n 块屏（按 x 坐标从左到右），返回各屏工作区
  ipcMain.handle('debug-dock-display', async (_e, n) => {
    const all = screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x);
    if (typeof n === 'number' && all[n] && all[n].id !== dockDisplay().id) moveDockTo(all[n]);
    return { dock: dockDisplay().id, displays: all.map((d) => ({ id: d.id, bounds: d.bounds, workArea: d.workArea, scale: d.scaleFactor })) };
  });
  ipcMain.handle('send-diagnostics', () => diag.send({ ...diagCtx(), captureStrips }, { icons: true, screens: true }));
  ipcMain.handle('export-diagnostics', async () => {
    try {
      const d = new Date(); const z = (n) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
      const file = path.join(app.getPath('desktop'), `MacGlass诊断-${stamp}.json`);
      const r = await diag.exportTo({ ...diagCtx(), captureStrips }, file, { icons: true, screens: true });
      try { shell.showItemInFolder(file); } catch { }
      return r;
    } catch (e) { return { ok: false, error: e && e.message }; }
  });
  ipcMain.handle('system-power', (_, action) => runSystemPower(action));
  // 程序坞右键「新建窗口」（和 macOS 一样）：按应用自己的方式开一个新窗口，不是把已有的窗口切到前面
  ipcMain.on('new-window-spec', (e, target) => {
    const sp = newWindowSpec(target);
    e.returnValue = sp ? { ok: true, priv: sp.privLabel || '' } : { ok: false };
  });
  // 「再开一个」：开完 6 秒看有没有多出一个窗口 / 进程，没有就告诉用户这个软件不让多开（不假装成功）
  ipcMain.handle('multi-open', async (_, exe, pids, name) => {
    if (!exe || !/\.exe$/i.test(exe)) return { ok: false };
    const same = () => (mcWindowCache || []).filter((w) => w && String(w.exePath || '').toLowerCase() === exe.toLowerCase());
    const before = new Set(same().map((w) => String(w.hwnd)));
    userActedAt = Date.now();
    const r = await win32.multiOpen(exe, pids || []);
    diag.log('multi-open', { exe: path.basename(exe), r });
    setTimeout(async () => {
      try { await refreshWindowList(); } catch { }
      const now = same();
      const grew = now.some((w) => !before.has(String(w.hwnd))); // 多了一个窗口就算（有的软件第二份由原来的进程开窗口）
      if (!grew) {
        try {
          const alert = store.pushAlert({ source: 'MacGlass', title: `${name || path.basename(exe, '.exe')} 没能再开一个`, body: '这个软件不让同时开两份（它会把已经开着的那份叫到前面）' });
          sendIslandAlert(alert);
        } catch { }
      }
    }, 6000);
    return r || { ok: false };
  });
  ipcMain.handle('new-app-window', (_, target, priv) => {
    const sp = newWindowSpec(target);
    if (!sp) return { ok: false };
    try {
      const args = priv && sp.privArgs ? sp.privArgs : sp.args;
      const { spawn } = require('child_process');
      // 找不到程序时 spawn 不抛异常，而是之后发 error 事件：不接住会弹主进程报错框
      const child = sp.console
        ? spawn('cmd.exe', ['/c', 'start', '""', sp.exe], { detached: true, stdio: 'ignore', windowsHide: true })
        : spawn(sp.exe, args, { detached: true, stdio: 'ignore' });
      child.on('error', (err) => { newWinCache.delete(String(target || '').trim()); diag.log('new-window-fail', { exe: sp.exe, err: String((err && err.message) || err) }); });
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    }
  });
  ipcMain.handle('launch-target', async (_, target) => {
    userActedAt = Date.now(); // 弹出层关掉时不要把前台抢回去（见 browser-window-created）
    // 程序坞「开始」：打开 Windows 自带的开始菜单
    if (target === '__startmenu__') return toggleStartMenu('dock');
    if (target === '__spotlight__') {
      toggleLaunchpad();
      return { ok: true };
    }
    // 全应用统一智能唤醒：若目标（.lnk / .exe）已经在托盘后台运行且当前无可见窗口（如 WeGame / GameViewer / QQ / 微信 / Steam / 网易云等），
    // 直接走 wakeApp 唤醒其主窗口，避免重复启动一个单实例进程后静默退出导致「点了打不开」
    try {
      const exe = exeForLogin(target);
      if (exe) {
        const proc = path.basename(exe, '.exe').toLowerCase();
        const exeLow = exe.toLowerCase();
        const liveWins = (mcWindowCache || []).filter((w) => w && (
          String(w.exePath || '').toLowerCase() === exeLow ||
          String(w.processName || '').toLowerCase() === proc
        ));
        const visWin = liveWins.find((w) => !w.isMinimized);
        const minWin = liveWins.find((w) => w.isMinimized);
        if (!visWin) {
          const icons = win32.trayHostActive() ? win32.getTrayIcons() : [];
          const dirLow = path.dirname(exeLow);
          const dirSafe = dirLow.split('\\').filter(Boolean).length >= 3 && !/^[a-z]:\\windows($|\\)/.test(dirLow) && !/^[a-z]:\\program files( \(x86\))?(\\(common files|windowsapps))?$/.test(dirLow);
          const ic = Array.isArray(icons) ? (
            icons.find((i) => i && String(i.exePath || '').toLowerCase() === exeLow) ||
            icons.find((i) => i && String(i.processName || '').toLowerCase() === proc) ||
            (dirSafe ? icons.find((i) => i && i.exePath && path.dirname(String(i.exePath).toLowerCase()) === dirLow) : null)
          ) : null;
          if (ic) {
            const wRes = await win32.wakeApp(ic.pid, ic.appName || ic.processName, ic.exePath || exe, ic.hwnd || 0);
            if (wRes && wRes.ok && wRes.how && wRes.how !== 'none') return wRes;
          } else if (minWin) {
            return genie ? genie.restore(minWin.hwnd, true, minWin) : win32.focusWindow(minWin.hwnd);
          }
        }
      }
    } catch { }
    return win32.launchTarget(target);
  });

  ipcMain.handle('update-todo', (_, id, patch) => {
    const list = store.updateTodo(id, patch);
    broadcast('state-update', store.getState());
    return list;
  });
  ipcMain.handle('add-todo', (_, text, category, extra) => {
    const item = store.addTodo(text, category, extra);
    broadcast('state-update', store.getState());
    return item;
  });
  ipcMain.handle('toggle-todo', (_, id) => {
    const list = store.toggleTodo(id);
    broadcast('state-update', store.getState());
    return list;
  });
  ipcMain.handle('delete-todo', (_, id) => {
    const list = store.deleteTodo(id);
    broadcast('state-update', store.getState());
    return list;
  });
  ipcMain.handle('set-quick-note', (_, text) => {
    const note = store.setQuickNote(text);
    broadcast('state-update', store.getState());
    return note;
  });
  ipcMain.handle('add-shelf-files', (_, files) => {
    const list = store.addShelfFiles(files);
    broadcast('state-update', store.getState());
    return list;
  });
  ipcMain.handle('remove-shelf-file', (_, filePath) => {
    const list = store.removeShelfFile(filePath);
    broadcast('state-update', store.getState());
    return list;
  });
  ipcMain.handle('open-path', async (_, filePath) => {
    userActedAt = Date.now(); // 弹出层关掉时不要把前台抢回去（见 browser-window-created）
    if (filePath) await shell.openPath(filePath);
    return { ok: true };
  });
  ipcMain.handle('reveal-in-explorer', (_, filePath) => {
    if (filePath) shell.showItemInFolder(filePath);
    return { ok: true };
  });
  ipcMain.handle('copy-text', (_, text) => {
    clip.writeText(String(text || ''));
    return { ok: true };
  });
}

let lastIsMaxOrFs = false;
let lastIsTrueFs = false;
let isTopHoveredInFs = false;
let topOverlaysOpen = false; // 菜单栏上有菜单 / 灵动岛 / 面板开着（全屏时这期间菜单栏不收回）
let topEdgeDwellSince = 0;
let lastFg = null; // { hwnd, rect }：前台窗口（物理像素）
// 前台窗口在哪块屏上（macOS：那块屏的菜单栏是「活跃」的，其他屏的菜单栏变淡；最大化 / 全屏只让那块屏的菜单栏收起）
let fgDisplayId = null;
// 自己的菜单栏 / 灵动岛 / Dock / 启动台拿到前台时（点灵动岛、打开菜单、点 Dock…），底下那个窗口其实还在：
// 沿用它的前台信息。不然系统报「前台不是最大化」，让下来的窗口弹回去、菜单栏透明地盖在标题栏上、Dock 冒出来（1.0.13 修）
// 设置窗口算正常窗口，不沿用
const FG_FIELDS = ['foregroundApp', 'foregroundTitle', 'foregroundProcess', 'foregroundPath', 'foregroundHwnd', 'fgRect', 'fgRectDip', 'fgClass', 'fgMaximized', 'isFullscreen', 'isMaximized'];
let lastExternalFg = null;
// 远程排查：global.__mgFg() 看前台判断
global.__mgFg = () => ({ second: [...secondBar.entries()].map(([k, v]) => [k, v.hidden, v.hover, v.dwell]), barShift, lastFgRect: lastFg && lastFg.rect, trueFs: lastIsTrueFs, ext: lastExternalFg, last: lastSysInfoCache && { p: lastSysInfoCache.foregroundProcess, h: lastSysInfoCache.foregroundHwnd, max: lastSysInfoCache.fgMaximized, own: lastSysInfoCache.ownForeground }, maxOrFs: lastIsMaxOrFs, hidden: isFullscreenHidden, shift: barShift, fgDisp: fgDisplayId, prim: screen.getPrimaryDisplay().id });
// 左上角应用名：程序文件没写描述时 bridge 给的是进程名（douyin_tray），描述太长时是一句话（「WPS服务程序，提供账号登录…」）。
// 和 Dock、托盘用同一套规则：开始菜单快捷方式的名字 → 去掉说明和「服务 / 托盘」后缀的描述 → 进程名
function fixForegroundAppName(si) {
  const proc = String(si.foregroundProcess || '').toLowerCase();
  const app = String(si.foregroundApp || '');
  if (!proc || !app) return;
  const raw = app.toLowerCase() === proc || app.toLowerCase() === `${proc}.exe`;
  let name = app;
  if (raw || app.length > 16 || /[，,（(—–]/.test(app)) {
    const byShortcut = si.foregroundPath ? shortcutNameFor(si.foregroundPath) : '';
    if (byShortcut) name = byShortcut;
    else {
      let t = app.split(/[，,（(—–\n]|\s-\s/)[0].trim();
      t = t.replace(/\s*(服务程序|后台服务|托盘程序|托盘|助手程序|系统托盘|tray( app)?|helper|service|daemon|agent|launcher|systray)$/i, '').trim();
      t = t.replace(/[_\-\s]+(tray|helper|service|daemon|agent)$/i, '').trim();
      if (t) name = t;
    }
  }
  si.foregroundApp = name;
}

function keepExternalForeground(si) {
  if (!si) return;
  try { fixForegroundAppName(si); } catch { }
  // bridge 把自己的窗口报成「访达」、窗口句柄为空（fgSelf 标出来）；设置窗口是正常窗口，不算
  const own = si.fgSelf === true && !(windows.settings && !windows.settings.isDestroyed() && windows.settings.isFocused());
  if (!own) {
    const f = {};
    for (const k of FG_FIELDS) f[k] = si[k];
    lastExternalFg = { at: Date.now(), f };
    return;
  }
  if (!lastExternalFg) return;
  Object.assign(si, lastExternalFg.f, { ownForeground: true });
  delete si.fgSnap; // 别把自己的窗口当成那个窗口的快照
}

let lastFgSolid = false;
function updateFgDisplay(si) {
  if (!si) return;
  const proc = String(si.foregroundProcess || '');
  if (/mac ?glass/i.test(proc)) return; // 自己的窗口（菜单栏、启动台）拿到前台：保持原来的
  const r = si.fgRect;
  const desk = !si.foregroundHwnd || (/^explorer$/i.test(proc) && !si.foregroundTitle) || !r || r.right - r.left < 40;
  try {
    if (desk) {
      fgDisplayId = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
    } else {
      // 不在任何一块屏上的窗口（托盘菜单被停在屏幕外时拿到了前台、应用藏起来的消息窗口）不算：
      // 以前按「离哪块屏最近」算，停在 (-32000,-32000) 的菜单被算到左边的副屏，主屏菜单栏右键时整条变淡
      const onScreen = screen.getAllDisplays().some((d) => {
        let b = d.bounds;
        try { if (typeof screen.dipToScreenRect === 'function') b = screen.dipToScreenRect(null, d.bounds); } catch { }
        const L = b.x, T = b.y, R = b.x + b.width, B = b.y + b.height;
        const iw = Math.min(r.right, R) - Math.max(r.left, L), ih = Math.min(r.bottom, B) - Math.max(r.top, T);
        return iw > 20 && ih > 20;
      });
      if (!onScreen) return;
      let p = { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) };
      if (typeof screen.screenToDipPoint === 'function') p = screen.screenToDipPoint(p);
      fgDisplayId = screen.getDisplayNearestPoint(p).id;
    }
  } catch { }
  // 菜单栏底下盖着最大化 / 全屏窗口（前台是桌面、浮层时也算）：滑出来要有底色，不能透明地叠在窗口内容上
  lastFgSolid = (!desk && Boolean(si.fgMaximized || si.isFullscreen)) || Boolean(si.barCoverMax || si.barCoverFs);
}
function fgOnPrimary() {
  return fgDisplayId == null || fgDisplayId === screen.getPrimaryDisplay().id;
}

// 灵动岛的提醒发到正在用的那块屏：前台窗口在副屏上时，发给那块屏的菜单栏（右上角横幅，副屏没有灵动岛）；
// 媒体键 HUD、进度条这类一直刷新的只在主屏灵动岛上显示
// 统一全屏游戏免打扰总闸：触发角、切空间手势、桌面点击、自动更新、非紧急横幅、全局热键共用同一入口，防止同类打断游戏 bug 复发
function isGameGuardActive() {
  return Boolean(lastIsTrueFs || (lastSysInfoCache && lastSysInfoCache.barCoverFs));
}
// 前台事件（0ms）与系统轮询（500ms）共用的全屏状态切换：瞬间释放/恢复全局热键并同步顶栏，消除 500ms 真空期
function applyGameFullscreenInstant(fsNow, proc, isMax) {
  const next = Boolean(fsNow);
  if (next === lastIsTrueFs) return;
  lastIsTrueFs = next;
  if (proc !== undefined) diag.log('fullscreen', { on: next, p: proc, max: isMax });
  try { if (typeof global.__syncGameGlobalShortcuts === 'function') global.__syncGameGlobalShortcuts(next); } catch { }
  try { if (perfSvc) perfSvc.setInGame(next); } catch { }
  try {
    if (stage.on && windows.stageManager && !windows.stageManager.isDestroyed()) {
      if (next) windows.stageManager.hide();
      else { windows.stageManager.showInactive(); stageCoverCheck(lastSysInfoCache); pushStage(); }
    }
  } catch { }
  // 多场景程序坞 × 游戏模式联动：开启后进入全屏游戏自动切至「游戏」场景，退出还原原场景
  try {
    const st = store && store.getState();
    if (st && st.settings && st.settings.autoGameDockScene) {
      if (next && st.activeDockScene !== 'game') {
        preGameDockScene = st.activeDockScene || 'default';
        const r = store.switchDockScene('game');
        if (r && r.ok) broadcast('state-update', store.getState());
      } else if (!next && preGameDockScene) {
        const back = preGameDockScene;
        preGameDockScene = null;
        const r = store.switchDockScene(back);
        if (r && r.ok) broadcast('state-update', store.getState());
      }
    }
  } catch { }
  if (next) {
    lastIsMaxOrFs = true;
    try { syncTopVisibilityInFullscreen(); syncBarStates(); } catch { }
    if (windows.dock && !windows.dock.isDestroyed()) {
      try {
        windows.dock.webContents.send('dock-pointer-out');
        windows.dock.webContents.send('system-info', { ...(lastSysInfoCache || {}), isFullscreen: true });
        windows.dock.setIgnoreMouseEvents(true, { forward: true });
        dockIgnoring = true;
      } catch { }
    }
  }
}

function sendIslandAlert(alert) {
  let target = windows.top;
  const live = alert && (alert.body === 'HUD' || typeof alert.progress === 'number' || /音量|亮度/.test(alert.source || ''));
  if (!live && isGameGuardActive() && store && store.getState().settings.fullscreenAutoHide !== false) return;
  if (!live && !fgOnPrimary()) {
    const w = windows[SECOND_TOP + fgDisplayId];
    if (w && !w.isDestroyed() && !w.webContents.isLoading()) target = w;
  }
  if (target && !target.isDestroyed()) target.webContents.send('island-alert', alert);
}

// 每条菜单栏的状态：active（前台窗口在这块屏上）、solid（那个窗口最大化 / 全屏，菜单栏滑出来时要有底色）；
// 副屏菜单栏的全屏收起和碰顶滑出（主屏的在 syncTopVisibilityInFullscreen）
const secondBar = new Map();
function syncBarStates() {
  if (isQuitting) return;
  const prim = screen.getPrimaryDisplay();
  const send = (w, st, active, solid) => {
    const key = `${active ? 1 : 0}${solid ? 1 : 0}`;
    // 页面还没加载完（监听还没挂上）先不发，不然这一条丢了、之后状态不变就再也不补
    if (st.sent === key || w.webContents.isLoading()) return;
    st.sent = key;
    w.webContents.send('bar-state', { active, solid });
  };
  if (windows.top && !windows.top.isDestroyed()) {
    let st = secondBar.get('top');
    if (!st) { st = { sent: '' }; secondBar.set('top', st); }
    const here = fgDisplayId == null || fgDisplayId === prim.id;
    // 只有一块屏时不用变淡
    send(windows.top, st, here || displayCount() < 2, here && lastFgSolid);
  }
  if (Date.now() < screenshotHideUntil || overlayActive) return;
  const fsAuto = store.getState().settings.fullscreenAutoHide !== false;
  const pt = screen.getCursorScreenPoint();
  for (const k of Object.keys(windows)) {
    if (!k.startsWith(SECOND_TOP)) continue;
    const w = windows[k];
    if (!w || w.isDestroyed()) continue;
    const d = displayOfWin(w);
    let st = secondBar.get(k);
    if (!st) { st = { hidden: false, dwell: 0, hover: false, sent: '' }; secondBar.set(k, st); }
    const here = fgDisplayId === d.id;
    send(w, st, here, here && lastFgSolid);
    let hide = false;
    if (fsAuto && lastIsMaxOrFs && here) {
      const relX = pt.x - d.bounds.x;
      const relY = pt.y - d.bounds.y;
      const inX = relX >= 0 && relX < d.bounds.width;
      if (inX && relY >= 0 && relY <= 2 && !fullscreenEdgeLocked()) {
        if (!st.dwell) st.dwell = Date.now();
        if (Date.now() - st.dwell >= 140) st.hover = true;
      } else {
        st.dwell = 0;
        const keep = MENUBAR_H + (barShift ? 46 : 14);
        if ((relY > keep || !inX) && !topOverlaysOpen) st.hover = false;
      }
      hide = !st.hover;
    } else {
      st.hover = false;
      st.dwell = 0;
    }
    if (hide !== st.hidden) {
      st.hidden = hide;
      w.webContents.send('top-bar-slide', hide);
      if (hide) w.setIgnoreMouseEvents(true, { forward: true });
      // 副屏的菜单栏滑下来：这块屏上最大化的窗口也跟着往下让（以前不让，菜单栏盖住窗口的标题栏和 — □ ×）
      if (fsAuto && lastIsMaxOrFs && here) shiftForegroundForBar(!hide, d);
    }
  }
}
let barShift = null; // { hwnd, dy }：菜单栏滑下来时跟着往下让的最大化窗口（物理像素）

// macOS 全屏碰顶：菜单栏滑下来，窗口的标题栏也跟着下来一格，排在菜单栏下面（关闭按钮、标签页不会被挡住）
function shiftForegroundForBar(down, display) {
  if (down) {
    if (barShift || lastIsTrueFs) return;
    const d = display || screen.getPrimaryDisplay();
    const sf = d.scaleFactor || 1;
    // 铺满这块屏的最大化窗口（每块屏都有自己的菜单栏）；屏幕的物理坐标按整块换算（副屏不能直接乘缩放）
    let px;
    try { const pr = screen.dipToScreenRect(null, d.bounds); px = { x: pr.x, y: pr.y, w: pr.width }; } catch { px = { x: Math.round(d.bounds.x * sf), y: Math.round(d.bounds.y * sf), w: Math.round(d.bounds.width * sf) }; }
    const fills = (r) => r && !(r.left > px.x + 20 || r.right < px.x + px.w - 20 || r.top > px.y + 2 || r.top < px.y - 40);
    // 先看前台窗口；前台是桌面、透明浮层、中间的小窗口时，改挪菜单栏底下实际盖着的那个最大化窗口
    // （和 macOS 全屏一样：菜单栏滑下来，窗口顶上的标签栏 / 工具栏跟着往下让，不被挡住）
    let hwnd = lastFg && lastFg.hwnd && fills(lastFg.rect) ? lastFg.hwnd : '';
    const si = lastSysInfoCache;
    if (!hwnd && si && si.barCoverHwnd && si.barCoverMax && !si.barCoverFs && fills(si.barCoverRect)) hwnd = String(si.barCoverHwnd);
    if (!hwnd) return;
    barShift = { hwnd, dy: Math.round(MENUBAR_H * sf), disp: d.id };
    win32.shiftWindow(barShift.hwnd, barShift.dy, 300).catch(() => { });
  } else if (barShift) {
    const b = barShift;
    barShift = null;
    win32.shiftWindow(b.hwnd, -b.dy, 260).catch(() => { });
  }
}

// 前台是真全屏（铺满整块屏、无边框游戏、F11，含游戏弹子窗时 barCoverFs）：菜单栏、程序坞碰边缘都不出来。设置「全屏时碰到边缘也显示」打开时照旧
function fullscreenEdgeLocked() {
  const fs = Boolean(lastIsTrueFs || (lastSysInfoCache && lastSysInfoCache.barCoverFs));
  return fs && store.getState().settings.fullscreenEdgeReveal !== true;
}
function syncTopVisibilityInFullscreen() {
  if (!windows.top || windows.top.isDestroyed() || isQuitting) return;
  if (Date.now() < screenshotHideUntil || overlayActive) return;
  const fsAuto = store.getState().settings.fullscreenAutoHide !== false;

  // 全屏和 macOS 一样：菜单栏（连灵动岛）收上去，鼠标碰到屏幕最上沿停一下再滑下来（以前是整个窗口藏掉，碰顶也出不来）
  if (!windows.top.isVisible()) {
    windows.top.showInactive();
    diag.log('top-show');
  }

  // 最大化 / 全屏的窗口在副屏上：主屏菜单栏不用收
  if (!fsAuto || !lastIsMaxOrFs || !fgOnPrimary()) {
    isTopHoveredInFs = false;
    topEdgeDwellSince = 0;
    // 只撤主屏菜单栏让下来的（副屏菜单栏让的窗口由副屏那边管，不然刚让下来就被这里撤回去）
    if (barShift && barShift.disp === screen.getPrimaryDisplay().id) shiftForegroundForBar(false);
    if (isFullscreenHidden) {
      isFullscreenHidden = false;
      windows.top.webContents.send('top-bar-slide', false);
    }
    return;
  }

  const pt = screen.getCursorScreenPoint();
  const bounds = screen.getPrimaryDisplay().bounds;
  const relX = pt.x - bounds.x;
  const relY = pt.y - bounds.y;

  // macOS：整条上沿都能把菜单栏叫出来（窗口的标题栏会跟着让到菜单栏下面，— □ × 不会被挡）
  // 真全屏（游戏、无边框全屏、F11）：碰顶也不出来，免得打游戏时鼠标一甩到顶菜单栏就盖下来（设置里可以打开）
  const edgeLocked = fullscreenEdgeLocked();
  const inTopSlideZone = !edgeLocked && relY <= 0 && relY >= -1 && relX >= 0 && relX < bounds.width;
  if (edgeLocked && !topOverlaysOpen) isTopHoveredInFs = false;

  if (inTopSlideZone) {
    if (!topEdgeDwellSince) topEdgeDwellSince = Date.now();
    // 停稳 0.45 秒才滑下来（和 macOS 全屏一样）：去点浏览器标签页、截图从最上面开始框选时一扫而过，不会被菜单栏挡住
    if (Date.now() - topEdgeDwellSince >= 450) {
      isTopHoveredInFs = true;
    }
  } else {
    topEdgeDwellSince = 0;
    // 鼠标还在菜单栏或让下来的标题栏上就一直显示（macOS 一样），往下离开了才一起收回
    const keepBand = MENUBAR_H + (barShift ? 46 : 14);
    // 以前是「菜单栏窗口有焦点就一直显示」：点一下菜单栏空白处它就拿到焦点，全屏窗口让下来以后再也收不回去（窗口和菜单栏叠在一起）
    if ((relY > keepBand || relX < 0 || relX > bounds.width) && !topOverlaysOpen) {
      isTopHoveredInFs = false;
    }
  }

  const shouldHide = !isTopHoveredInFs;
  if (shouldHide !== isFullscreenHidden) {
    isFullscreenHidden = shouldHide;
    diag.log('top-slide', shouldHide);
    windows.top.webContents.send('top-bar-slide', shouldHide);
    shiftForegroundForBar(!shouldHide);
    if (shouldHide) {
      windows.top.setIgnoreMouseEvents(true, { forward: true });
    }
  }
}

// 1Password、Bitwarden、KeePass 等复制密码时会打上这些标记，Windows 自己的剪贴板历史也会跳过它们
// 返回 Promise（Electron 45 起剪贴板只能异步读）
function isSensitiveClipboard() {
  return clip.isSensitive();
}

// 网络断开 / 连上：每 3 秒看一次（net.isOnline 很便宜），变了才报；连上时顺便读一下 Wi-Fi 名字
function wifiName() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') { resolve(''); return; }
    require('child_process').execFile('netsh', ['wlan', 'show', 'interfaces'], { encoding: 'buffer', windowsHide: true, timeout: 4000 }, (err, out) => {
      if (err || !out) { resolve(''); return; }
      let text = '';
      try { text = new TextDecoder('gbk').decode(out); } catch { text = out.toString(); }
      const m = /^\s*SSID\s*:\s*(.+?)\s*$/m.exec(text);
      resolve(m ? m[1] : '');
    });
  });
}
function startNetWatch(onChange) {
  const { net } = require('electron');
  let last = null;
  let lastSsid = '';
  const tick = async () => {
    let on = true;
    try { on = net.isOnline(); } catch { on = true; }
    if (last === null) { last = on; if (on) lastSsid = await wifiName(); return; }
    if (on === last) return;
    last = on;
    const ssid = on ? await wifiName() : '';
    onChange({ online: on, ssid, prevSsid: lastSsid });
    if (on) lastSsid = ssid;
  };
  setInterval(() => { tick().catch(() => { }); }, 3000);
  tick().catch(() => { });
}

function startBackgroundPollers() {
  let pollTick = 0;
  let lastSysBroadcastJson = '';
  let lastSysBroadcastAt = 0;
  // Ultra-snappy 100ms cursor check for silky fullscreen MenuBar slide-down/slide-up
  setInterval(() => { syncTopVisibilityInFullscreen(); try { syncBarStates(); } catch { } }, 100);
  setInterval(() => { syncDockPointer(false); try { watchDockEdge(); } catch { } }, 50);

  // Fast 500ms system-info poll so MenuBar hides/restores INSTANTLY when maximizing or restoring any window!
  let sysPollBusy = false;
  setInterval(async () => {
    if (isQuitting || sysPollBusy) return;
    sysPollBusy = true;
    try {
      await pollSystemOnce();
    } catch {
      // 某一轮出错不影响下一轮
    } finally {
      sysPollBusy = false;
    }
  }, 500);

  async function pollSystemOnce() {
    pollTick++;
    if (pollTick % 6 === 0 && !lastIsTrueFs) pinTopAndDockToEdges();
    const sysInfo = await win32.getSystemInfo();
    // 截图遮罩兜底（前台事件漏掉时靠轮询）
    if (sysInfo && typeof sysInfo.isOverlay === 'boolean') setScreenshotOverlay(sysInfo.isOverlay);
    // 遮罩期间什么都不刷新：菜单栏的应用名、Dock 的自动隐藏、全屏判断都保持截图前的样子
    if (overlayActive || (sysInfo && sysInfo.isOverlay)) return;
    keepExternalForeground(sysInfo);
    // 前台窗口的位置（逻辑像素）：程序坞用它判断窗口有没有挡到自己（挡到就让开，和 macOS 自动隐藏一样）
    if (sysInfo && sysInfo.fgRect && sysInfo.foregroundHwnd && genie && !/^(Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd)$/.test(sysInfo.fgClass || '')) {
      try { sysInfo.fgRectDip = genie.toDip(sysInfo.fgRect); } catch { }
    }
    lastSysInfoCache = sysInfo;
    if (sysInfo && sysInfo.foregroundHwnd && sysInfo.fgRect && sysInfo.fgSnap && genie) {
      const r0 = sysInfo.fgRect;
      if ((r0.right - r0.left) > 120 && (r0.bottom - r0.top) > 100) {
        liveWindowMeta.set(String(sysInfo.foregroundHwnd), { path: sysInfo.fgSnap, rect: genie.toDip(r0), t: Date.now() });
      }
    }
    if (sysInfo && sysInfo.foregroundHwnd && !sysInfo.ownForeground && !sysInfo.fgSelf) noteFgMru(sysInfo.foregroundHwnd);
    try { stageOnForeground(sysInfo); stageCoverCheck(sysInfo); } catch { } // 要在 fgRectDip 和 liveWindowMeta 算好之后
    const nowSys = Date.now();
    let sysJson = '';
    try { sysJson = JSON.stringify(sysInfo); } catch { sysJson = String(nowSys); }
    if (sysJson !== lastSysBroadcastJson || nowSys - lastSysBroadcastAt >= 5000) {
      lastSysBroadcastJson = sysJson;
      lastSysBroadcastAt = nowSys;
      broadcastLive('system-info', sysInfo);
    }
    try { syncWidgetsDesktop(sysInfo); } catch { }
    // 小组件永远在应用窗口后面：后台启动、没抢到前台的新窗口会被系统排到小组件下面，隔一会儿查一次，有就压回去
    if (pollTick % 3 === 0 && !widgetsEditing && !lastIsTrueFs) {
      const ww = widgetsWin();
      const wh = ww && ww.isVisible() ? getWinHwnd(ww) : 0;
      if (wh && typeof win32.zBottom === 'function') win32.zBottom(wh, true).catch(() => { });
    }

    // 鼠标离开 Dock 但 Dock 没收到 mouseleave（被启动台等全屏窗口盖住时）：告诉它复原放大和名字标签
    if (windows.dock && !windows.dock.isDestroyed()) {
      const cp = screen.getCursorScreenPoint();
      const db = windows.dock.getBounds();
      // 按整个 Dock 窗口算（放大后的图标会伸到上面去）。只算底下那条会在悬停放大的图标上半截时误判「离开」，
      // Dock 复原→缩回→（有最大化窗口时）自动藏起→又冒出来，来回闪。启动台/调度中心关掉时由它们自己的 hide 事件通知 Dock
      const inDock = cp.x >= db.x && cp.x < db.x + db.width && cp.y >= db.y && cp.y < db.y + db.height;
      if (!inDock && cursorWasInDock) windows.dock.webContents.send('dock-pointer-out');
      cursorWasInDock = inDock;
    }
    // 后台低频维护（全屏游戏或性能加速降噪期间暂停，避免打断帧率或引发 explorer 卡顿）
    const perfQuiet = Boolean(perfSvc && perfSvc.isBoosted() && (store.getState().settings || {}).perfBackgroundQuiet !== false);
    if (!lastIsTrueFs && !perfQuiet) {
      if (pollTick % 10 === 5) refreshWallpaper(); // 5 秒查一次（只读设置，换了才读图）
      if (pollTick % 12 === 7) fitFullWindows();
      // 每 15 秒检查一次桌面图标（原代码重复挂了 %8 和 %6 两次，导致每 1~3 秒向 explorer 注入 LVM_SETWORKAREAS 造成卡顿）
      if (pollTick % 30 === 10 && !overlayActive) tidyDesktopIcons(false);
      if (pollTick % 6 === 2 && !overlayActive) measureBarLuma();
    }

    const fsAuto = store.getState().settings.fullscreenAutoHide !== false;
    const fsNow = Boolean(sysInfo && sysInfo.isFullscreen);
    applyGameFullscreenInstant(fsNow, sysInfo && sysInfo.foregroundProcess, sysInfo && sysInfo.fgMaximized);
    updateFgDisplay(sysInfo);
    if (sysInfo && sysInfo.foregroundHwnd) {
      lastFg = { hwnd: String(sysInfo.foregroundHwnd), rect: sysInfo.fgRect || null };
      // 前台换了别的窗口：之前让下来的窗口回原位
      if (barShift && barShift.hwnd !== lastFg.hwnd && barShift.hwnd !== String(sysInfo.barCoverHwnd || '')) shiftForegroundForBar(false);
    }
    // 最大化的窗口在菜单栏下面（工作区从菜单栏下开始），菜单栏不用让开；只有真全屏才藏
    // 最大化的窗口铺满整屏时（默认），菜单栏和全屏一样自动隐藏
    // 前台是浮层 / 桌面 / 小窗口时，看菜单栏底下实际盖着的窗口（barCoverMax / barCoverFs）：
    // 底下是最大化或全屏的窗口，菜单栏就收起、碰顶边再滑出来（和 macOS 全屏一样），不和窗口的标签栏叠在一起
    lastIsMaxOrFs = Boolean(sysInfo && (sysInfo.isFullscreen || sysInfo.barCoverFs || ((sysInfo.fgMaximized || sysInfo.barCoverMax) && store.getState().settings.maximizeCoversMenubar !== false)));
    syncTopVisibilityInFullscreen();

    // 前台窗口的清晰快照 + 可见区域：用户点窗口自己的「—」时，神奇效果从这里开始
    if (sysInfo && sysInfo.foregroundHwnd && sysInfo.fgRect && sysInfo.fgSnap && genie) {
      const r = sysInfo.fgRect;
      if ((r.right - r.left) > 120 && (r.bottom - r.top) > 100) {
        liveWindowMeta.set(String(sysInfo.foregroundHwnd), { path: sysInfo.fgSnap, rect: genie.toDip(r), t: Date.now() });
        if (sysInfo.foregroundProcess && !/^(explorer|mac ?glass shell)$/i.test(sysInfo.foregroundProcess) && onSomeDisplay(genie.toDip(r))) {
          const dipR = genie.toDip(r);
          // 只记录真实大窗口（>=240×180），防止右键小菜单或托盘隐藏浮窗覆盖主窗口快照
          if ((dipR.right - dipR.left) >= 240 && (dipR.bottom - dipR.top) >= 180) {
            loadTrayWinMeta();
            const pk = procKey(sysInfo.foregroundProcess);
            const prev = trayWinMeta.get(pk);
            const liveHit = (mcWindowCache || []).find((w) => w && String(w.hwnd) === String(sysInfo.foregroundHwnd));
            const exeP = (liveHit && liveHit.exePath) || (prev && prev.exePath) || '';
            const next = { hwnd: String(sysInfo.foregroundHwnd), path: sysInfo.fgSnap, rect: dipR, exePath: exeP, t: Date.now() };
            trayWinMeta.set(pk, next);
            if (!prev || prev.hwnd !== next.hwnd || prev.path !== next.path) saveTrayWinMetaSoon();
          }
        }
      }
    }

    // 全屏时 Dock 窗口不再整个藏掉：由 Dock 自己收到屏幕下面，鼠标碰底边再滑出来（和 macOS 一样）
    if (windows.dock && !windows.dock.isDestroyed() && !windows.dock.isVisible() && !overlayActive) {
      windows.dock.showInactive();
      diag.log('dock-show');
    }

    // 每 1.5 秒刷新一次窗口列表；每 3.5 秒确认一次任务栏还藏着
    if (pollTick % 3 === 1) await refreshWindowList();
    if (pollTick % 7 === 0 && store.getState().settings.hideWindowsTaskbar && !isFullscreenHidden) {
      win32.enforceTaskbarHidden();
    }
    if (pollTick % 4 === 2) checkWorkAreaDrift();
  }

  setInterval(() => {
    if (isQuitting) return;
    if (store.getState().settings.clipboardEnabled && !clipPollBusy) {
      clipPollBusy = true;
      (async () => {
        if (await isSensitiveClipboard()) return;
        const txt = await clip.readText();
        if (txt && txt !== lastClipboardText) {
          lastClipboardText = txt;
          if (store.pushClipboard(txt)) {
            broadcast('state-update', store.getState());
          }
        }
      })().catch(() => { }).finally(() => { clipPollBusy = false; });
    }
    const imported = store.scanTodoInbox();
    if (imported > 0) {
      broadcast('state-update', store.getState());
      if (windows.top && !windows.top.isDestroyed()) {
        sendIslandAlert({
          source: 'inbox',
          title: `已自动导入 ${imported} 条待办`,
          body: '来自 todo-inbox/',
        });
      }
    }
  }, 2000);

  // 灵动岛：下载完成 / 剪贴板图片 / 麦克风摄像头在用（services/island-feeds.js）
  try {
    islandFeeds = require('./services/island-feeds').start({
      app, clip, nativeImage,
      isQuitting: () => isQuitting,
      clipboardAllowed: () => store.getState().settings.clipboardEnabled !== false,
      clipSeq: process.platform === 'win32' ? () => win32.hubClipSeq() : null,
      privacyState: process.platform === 'win32' && win32.hubPrivacy ? () => win32.hubPrivacy() : null,
      send: (ch, data) => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send(ch, data); },
    });
  } catch { islandFeeds = null; }
  try {
    hubSvc = require('./services/hub-service').create({
      app, clip, nativeImage, dialog: require('electron').dialog, net: require('electron').net, win32,
      sensitive: () => isSensitiveClipboard(),
      send: (ch, data) => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send(ch, data); },
    });
    global.__mgHub = hubSvc; // 调试用（主进程里可以直接看中枢的状态）
    try {
      mailSvc = require('./services/mail-service').create({
        app, safeStorage: require('electron').safeStorage,
        send: (ch, data) => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send(ch, data); },
      });
    } catch { mailSvc = null; }
    try {
      aiSvc = require('./services/ai-quota-service').create({
        app, safeStorage: require('electron').safeStorage, net: require('electron').net,
        bridgeExe: process.platform === 'win32' ? path.join(__dirname, 'services', 'win32-bridge.exe') : '',
      });
    } catch { aiSvc = null; }
    try {
      assistSvc = require('./services/ai-assist-service').create({
        app, safeStorage: require('electron').safeStorage, net: require('electron').net, powerMonitor: require('electron').powerMonitor,
      });
    } catch { assistSvc = null; }
    try {
      calSvc = require('./services/cal-sync-service').create({ app, safeStorage: require('electron').safeStorage, net: require('electron').net });
      calSvc.start((ch, data) => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send(ch, data); });
    } catch { calSvc = null; }
    setTimeout(() => { try { hubSvc.clipStart(); } catch { } }, 3000);
  } catch { hubSvc = null; }
  // 灵动岛的小提示：大写锁定、输入法中英文、网络断开 / 连上
  const sendTop = (ch, data) => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send(ch, data); };
  if (win32.setKeyStateHandler) win32.setKeyStateHandler((m) => sendTop('hub-key', m));
  startNetWatch((m) => sendTop('hub-net', m));

  refreshInstalledApps(0).then(() => resolveBrowserPin());
  setTimeout(checkConflicts, 15000);
  setTimeout(() => refreshLoginItems(), 20000); // 程序坞菜单「登录时打开」的勾：先在后台读好
  screen.on('display-added', () => { cachedDisplayCount = 0; });
  screen.on('display-removed', () => { cachedDisplayCount = 0; });
  screen.on('display-metrics-changed', () => { cachedDisplayCount = 0; });
  setTimeout(() => warmMissionControl(), 12000); // 调度中心第一次打开不卡
  setTimeout(() => warmLaunchpad(), 15000); // 启动台第一次打开不卡
  setInterval(checkConflicts, 5 * 60 * 1000);

  // Refresh local files index for Spotlight
  refreshLocalFiles();
  setInterval(() => { if (!isQuitting) refreshLocalFiles(); }, 60000);

  // Poll WinRT SMTC Now Playing & background tray apps (WeChat, Clash, etc.) every 2.8s
  let mediaPollBusy = false;
  setInterval(async () => {
    if (isQuitting || mediaPollBusy) return;
    mediaPollBusy = true;
    try {
      await pollMediaOnce();
    } catch {
      // ignore
    } finally {
      mediaPollBusy = false;
    }
  }, 4000);

  // 正在播放的来源是音乐还是视频（照 iPhone 灵动岛：音乐给封面卡片；抖音、B 站、浏览器里的视频这类在前台不显示，
  // 切到后台还在出声时灵动岛只显示一条细声波，点一下回到它；小组件只显示音乐）
  const MUSIC_APP_RE = /(cloudmusic|qqmusic|spotify|kugou|kwmusic|applemusic|foobar2000|musicbee|aimp|itunes|lx-?music|listen1|yesplaymusic|qishui|soda ?music|tidal|deezer|amazonmusic|ytmusic|youtube ?music|ximalaya|lizhi|qingting|cider|winamp|dopamine|musicfree|huahuo|motrix-?music|neteasemusic)/i;
  const VIDEO_APP_RE = /(抖音|哔哩|快手|爱奇艺|腾讯视频|优酷|芒果|西瓜视频|虎牙|斗鱼|迅雷|douyin|aweme|bilibili|iqiyi|qiyi|qqlive|tencentvideo|youku|mgtv|kuaishou|xigua|huya|douyu|potplayer|vlc|mpc-hc|mpc-be|\bmpv\b|kmplayer|baofeng|thunder|xunlei|msedge|chrome|firefox|opera|brave|vivaldi|360se|360chrome|qqbrowser|sogouexplorer|2345explorer|liebao|quark|\barc\b|\bzen\b|movies ?tv|zunevideo|wmplayer|netflix|disney|primevideo)/i;
  function mediaKind(np) {
    const id = String(np.appId || '');
    if (MUSIC_APP_RE.test(id)) return 'music';
    // 浏览器里的 YouTube Music、网页版网易云这类会给专辑名
    if (VIDEO_APP_RE.test(id)) return np.album ? 'music' : 'video';
    // 不认识的软件：有专辑名、或有歌手且不超过 15 分钟 → 当音乐；别的当视频
    if (np.album) return 'music';
    if (np.artist && Number(np.duration) > 0 && Number(np.duration) <= 900) return 'music';
    return 'video';
  }

  async function pollMediaOnce() {
    // 托盘宿主在工作时托盘应用来自真托盘图标（startMenubarTrayHost 里广播），不再按进程猜
    const trayHostOn = win32.trayHostActive();
    const [np, trayApps] = await Promise.all([win32.getNowPlaying(), trayHostOn ? null : win32.listTrayApps()]);
    if (np && np.hasSession) {
      np.kind = mediaKind(np);
      np.srcBase = String(np.appId || '').replace(/^.*[\\/!]/, '').replace(/\.exe$/i, '').replace(/_[a-z0-9]{10,}$/i, '').toLowerCase();
    }
    const prevKey = `${lastNowPlaying.hasSession}|${lastNowPlaying.isPlaying}|${lastNowPlaying.title}|${lastNowPlaying.artist}|${lastNowPlaying.thumbnailPath}|${lastNowPlaying.kind}`;
    const nextKey = `${np.hasSession}|${np.isPlaying}|${np.title}|${np.artist}|${np.thumbnailPath}|${np.kind}`;
    // 灵动岛进度条：按收到时间推算进度，和实际差 3 秒以上（拖动 / 跳转）也要广播
    np.posAt = Date.now();
    const posNow = (x) => (Number(x.position) || 0) + (x.isPlaying && x.posAt ? (Date.now() - x.posAt) / 1000 : 0);
    const seeked = np.duration > 0 && lastNowPlaying.duration > 0 && Math.abs(posNow(np) - posNow(lastNowPlaying)) > 3;
    if (prevKey !== nextKey || seeked) {
      const trackChanged = np.title !== lastNowPlaying.title || np.artist !== lastNowPlaying.artist;
      lastNowPlaying = np;
      broadcast('media-update', np);
      if (trackChanged && np.hasSession && np.title && np.kind !== 'video') { // 视频没有歌词，不去查
        lyricsService.getLyricsForTrack(np.title, np.artist).then((lines) => {
          // 歌词下载慢时，可能已经切到下一首了，别用上一首的歌词覆盖
          if (lastNowPlaying.title !== np.title || lastNowPlaying.artist !== np.artist) return;
          currentLyrics = { title: np.title, artist: np.artist || '', lines, startedAt: Date.now() };
          broadcast('lyrics-update', currentLyrics);
        });
      } else if (!np.hasSession) {
        currentLyrics = { title: '', artist: '', lines: [], startedAt: 0 };
        broadcast('lyrics-update', currentLyrics);
      }
    }
    // 托盘宿主没开时才走这里：变了才发（以前每 4 秒原样发给全部界面）
    if (!trayHostOn && trayApps) {
      const k = JSON.stringify(trayApps);
      if (k !== lastPolledTrayKey) { lastPolledTrayKey = k; broadcast('tray-apps-update', trayApps); }
    }
  }
}
let lastPolledTrayKey = '';

// 记下 Windows 任务栏原本占的位置，退出 / 显示任务栏时按原样恢复（Win10 是 40，Win11 是 48，也可能在顶部）
function captureNativeTaskbarInsets() {
  try {
    const d = screen.getPrimaryDisplay();
    const top = d.workArea.y - d.bounds.y;
    const bottom = d.bounds.y + d.bounds.height - (d.workArea.y + d.workArea.height);
    const looksNative = (top >= 24 && top <= 120 && bottom === 0) || (bottom >= 24 && bottom <= 120 && top === 0);
    if (looksNative) {
      store.updateSettings({ nativeTaskbarInsets: { top, bottom } });
      win32.setNativeInsets({ top, bottom });
    } else if (store.getState().settings.nativeTaskbarInsets) {
      win32.setNativeInsets(store.getState().settings.nativeTaskbarInsets);
    }
  } catch {
    // ignore
  }
}

// 刷新窗口列表并广播给 Dock / 菜单栏。最小化、还原后会立刻调一次，不用等下一轮
let windowListBusy = false;
let windowListAgain = false;
// 程序坞右边的「最小化窗口」只放 MacGlass 开着时最小化的（和 macOS 一样）。
// 装好 / 启动之前就已经最小化着的旧窗口不往上堆（以前一装上，右边就排满资源管理器、终端、记事本，像是自动打开了一堆窗口）。
// 记到文件里：MacGlass 重启（更新）后，之前最小化进去的还在；电脑重启后清空
const dockMinSeen = new Map(); // hwnd -> 上一次看到时是不是最小化
const dockMinMarkedAt = new Map(); // hwnd -> markDockMin 时间戳，防止 DWM 28~55ms 预呈期里定时刷新误把 dockMinSet 删掉
let dockMinSet = null;
let dockMinSaveTimer = null;
const DOCK_MIN_FILE = () => path.join(app.getPath('userData'), 'dock-minimized.json');
const bootStamp = () => Math.round((Date.now() / 1000 - require('os').uptime()) / 120);
function loadDockMin() {
  dockMinSet = new Set();
  try {
    const j = JSON.parse(fs.readFileSync(DOCK_MIN_FILE(), 'utf8'));
    if (j && j.boot === bootStamp() && Array.isArray(j.hwnds)) j.hwnds.forEach((h) => dockMinSet.add(String(h)));
  } catch { }
}
function saveDockMinSoon() {
  clearTimeout(dockMinSaveTimer);
  dockMinSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(DOCK_MIN_FILE(), JSON.stringify({ boot: bootStamp(), hwnds: [...(dockMinSet || [])] })); } catch { }
  }, 800);
}
function markDockMin(hwnd) {
  if (!dockMinSet) loadDockMin();
  const k = String(hwnd);
  dockMinMarkedAt.set(k, Date.now());
  closedToBg.delete(k);
  closedToBgAt.delete(k);
  if (!dockMinSet.has(k)) { dockMinSet.add(k); saveDockMinSoon(); }
}
// 用窗口自己的 ✕ 「关」到后台的窗口（系统看来是最小化）：不算最小化，不进程序坞右边
// 显示桌面（触发角、菜单栏「显示桌面」、聚焦）：和 macOS 一样所有窗口一齐动——一起缩进各自应用的程序坞图标（不在右边留缩略图），
// 再按一次一起飞回原位、原来的前台还是前台。Windows 自己的 Win+D 照旧（那条路不播动画，见 min-mass）
let deskShown = null; // { hwnds, fg }
let deskBusy = false;
// 程序坞「开始」：Windows 自带的开始菜单
async function openStartMenu() {
  userActedAt = Date.now();
  try { await win32.runBridge(['start-menu']); } catch { }
  return { ok: true };
}

// ───────────── MacGlass 自己的开始菜单（程序坞「开始」、单按 Win 键） ─────────────
// 不用 Windows 的开始菜单界面，功能照旧：搜索（应用 / 设置 / 文件）、已固定、全部应用、推荐（最近打开的文件）、账户、电源。
// 面板的底边贴着程序坞上沿，从「开始」图标的位置长出来；设置里关掉「用 MacGlass 的开始菜单」就还是打开 Windows 的
// 窗口 = 面板 620×694 + 四周 60 的透明边：阴影整个放得下（边留小了阴影会被窗口边缘切成一个方框）。
// 透明边不接鼠标（穿到下面的程序坞 / 桌面），只有面板接（startmenu.js 里切换）
const START_PAD = 60;
const START_W = 620 + START_PAD * 2;
const START_H = 694 + START_PAD * 2;
let startAnchor = null; // { x, top }：程序坞「开始」图标中心、程序坞上沿（屏幕 DIP）
let startClosedAt = 0;
function createStartMenuWindow() {
  const d = screen.getPrimaryDisplay().bounds;
  const win = new BrowserWindow({
    x: Math.round(d.x + (d.width - START_W) / 2), y: d.y + d.height - START_H - 80, width: START_W, height: START_H,
    title: '', frame: false, thickFrame: false, roundedCorners: false, autoHideMenuBar: true, transparent: true,
    resizable: false, movable: false, skipTaskbar: true, alwaysOnTop: true, show: false, hasShadow: false,
    backgroundColor: '#00000000',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true, { forward: true });
  win.on('blur', () => {
    if (!win.isDestroyed() && win.isVisible() && overlayBlurShouldHide(win)) closeStartMenu();
  });
  win.loadFile(path.join(__dirname, 'renderer', 'startmenu.html'));
  windows.startMenu = win;
}
function placeStartMenu(win) {
  const a = startAnchor;
  const d = a ? screen.getDisplayNearestPoint({ x: Math.round(a.x), y: Math.round(a.top) }) : screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const b = d.bounds;
  const ax = a ? a.x : b.x + b.width / 2;
  // 跨机器防越界：在 1080p@150%(720高) / 1366x768 等小屏笔记本上自动收紧开始菜单宽高，绝不裁出屏幕底边或顶栏
  const w = Math.min(START_W, Math.max(360, b.width - 12));
  const h = Math.min(START_H, Math.max(380, b.height - MENUBAR_H - 10));
  // 程序坞藏起来了（自动隐藏 / 全屏）：贴屏幕底边留一点
  const dockTop = a && a.top > b.y + b.height * 0.5 && a.top <= b.y + b.height ? a.top : b.y + b.height - 12;
  // 水平居中（和程序坞一样居中）；底边贴着程序坞上沿。弹出动画从「开始」图标那边长出来
  const x = Math.max(b.x + 6, Math.min(b.x + b.width - w - 6, Math.round(b.x + (b.width - w) / 2)));
  const minY = b.y + MENUBAR_H + 6 - START_PAD;
  const maxY = Math.max(minY, b.y + b.height - h);
  const y = Math.max(minY, Math.min(maxY, Math.round(dockTop - 10 - h + START_PAD)));
  win.setBounds({ x, y, width: w, height: h });
  win.setIgnoreMouseEvents(true, { forward: true });
  return { originX: Math.round(ax - x), pad: START_PAD };
}
function toggleStartMenu(from) {
  // 设置里关了「用 MacGlass 的开始菜单」：用 Windows 自己的（先判断这个——自己的窗口没了也不能让 Win 键什么都不做）
  if ((store.getState().settings || {}).ownStartMenu === false) return openStartMenu();
  let win = windows.startMenu;
  // 窗口没了（页面崩了收不回来）：重新建一个，这一下交给 Windows 自己的开始菜单，不让 Win 键没反应
  if (!win || win.isDestroyed()) { try { createStartMenuWindow(); } catch { } return openStartMenu(); }
  if (win.isVisible() && !win.__closing) { closeStartMenu(); return { ok: true }; }
  // 刚才是因为点程序坞（失焦）收起的：这一下是想关，不再打开
  if (from === 'dock' && Date.now() - startClosedAt < 400) return { ok: true };
  clearTimeout(win.__hideT);
  const { originX, pad } = placeStartMenu(win);
  // 鼠标本来就停在面板上（按 Win 键打开）：一开始就接鼠标，不动鼠标直接点也点得到
  const c = screen.getCursorScreenPoint(); const wb = win.getBounds();
  const mouseIn = c.x >= wb.x + pad && c.x < wb.x + wb.width - pad && c.y >= wb.y + pad && c.y < wb.y + wb.height - pad;
  if (mouseIn) win.setIgnoreMouseEvents(false);
  win.__closing = false;
  win.__shownAt = Date.now();
  win.show();
  win.focus();
  win.webContents.send('startmenu-open', { originX, pad, mouseIn });
  return { ok: true };
}
function closeStartMenu() {
  const win = windows.startMenu;
  if (!win || win.isDestroyed() || !win.isVisible() || win.__closing) return;
  win.__closing = true;
  startClosedAt = Date.now();
  win.webContents.send('startmenu-close');
  clearTimeout(win.__hideT);
  win.__hideT = setTimeout(() => { if (!win.isDestroyed() && win.__closing) { win.hide(); win.__closing = false; } }, 190);
}
// 「推荐」：最近打开过的文件（Windows 自己记的「最近使用」文件夹）
// 「推荐」：Windows 最近打开的文件。全部异步——每次按 Win 都会读，以前同步读整个 Recent 文件夹、逐个查目标在不在，
// 目标在断开的网络盘上时一个就卡几秒，整个 MacGlass 跟着卡。网络路径不去查在不在；结果留 10 秒
let startRecentCache = null;
const startLnkTargets = new Map();
async function startRecentFiles() {
  if (startRecentCache && Date.now() - startRecentCache.at < 10000) return startRecentCache.list;
  const fsp = fs.promises;
  const dir = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Recent');
  let list = [];
  try {
    const names = (await fsp.readdir(dir)).filter((n) => /\.lnk$/i.test(n));
    list = (await Promise.all(names.map(async (n) => {
      try { return { lnk: path.join(dir, n), t: (await fsp.stat(path.join(dir, n))).mtimeMs }; } catch { return null; }
    }))).filter(Boolean).sort((a, b) => b.t - a.t).slice(0, 40);
  } catch { return []; }
  const out = [];
  for (const it of list) {
    if (out.length >= 12) break;
    // 快捷方式指向哪：按「文件 + 修改时间」记住，没变过的不再解析（每次按 Win 都要过一遍，最多 40 个）
    const ck = it.lnk + '|' + it.t;
    let target = startLnkTargets.get(ck);
    if (target === undefined) {
      target = '';
      try { target = shell.readShortcutLink(it.lnk).target || ''; } catch { }
      if (startLnkTargets.size > 400) startLnkTargets.clear();
      startLnkTargets.set(ck, target);
    }
    if (!target) continue;
    if (/^\\\\/.test(target)) { if (!/\.[a-z0-9]{1,8}$/i.test(target)) continue; } // 网络路径：不碰网络，只按有没有扩展名当文件
    else {
      try { const st = await fsp.stat(target); if (st.isDirectory()) continue; } catch { continue; }
    }
    if (out.some((o) => o.path.toLowerCase() === target.toLowerCase())) continue;
    out.push({ name: path.basename(target), path: target, mtime: it.t });
  }
  startRecentCache = { at: Date.now(), list: out };
  return out;
}
// 账户：用户名和 Windows 账户头像（没有就用名字首字）
let startUserCache = null;
async function startUserInfo() {
  if (startUserCache) return startUserCache;
  const name = (() => { try { return require('os').userInfo().username; } catch { return ''; } })();
  let avatar = '';
  try {
    // 只看当前用户自己的头像（这个键下面是本机所有账户，以前多账户的电脑上可能显示别人的头像）
    const who = await new Promise((res) => require('child_process').execFile('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true, timeout: 4000 }, (e, so) => res(so || '')));
    const sid = (/(S-1-[\d-]+)/.exec(String(who)) || [])[1];
    if (!sid) throw new Error('no sid');
    const out = await new Promise((res) => require('child_process').execFile('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AccountPicture\\Users\\' + sid], { windowsHide: true, timeout: 4000 }, (e, so) => res(so || '')));
    const m = [...String(out).matchAll(/Image(\d+)\s+REG_SZ\s+(.+)/g)].map((x) => ({ size: Number(x[1]), p: x[2].trim() })).filter((x) => fs.existsSync(x.p)).sort((a, b) => Math.abs(a.size - 96) - Math.abs(b.size - 96));
    if (m[0]) avatar = m[0].p;
  } catch { }
  startUserCache = { name, avatar };
  return startUserCache;
}
async function toggleShowDesktop() {
  if (deskBusy) return { ok: false, busy: true };
  deskBusy = true;
  try {
    try { await refreshWindowList(); } catch { }
    const wins = (mcWindowCache || []).filter((w) => w && w.hwnd);
    const visible = wins.filter((w) => !w.isMinimized);
    if (deskShown) {
      const back = deskShown.hwnds.filter((h) => wins.some((w) => String(w.hwnd) === h && w.isMinimized));
      const fg = deskShown.fg;
      deskShown = null;
      // 收起来以后又开了别的窗口：这次是再显示一次桌面，不是放回来
      if (back.length && !visible.length) {
        const anim = genie ? genie.restoreAllFromApps(back) : null;
        if (anim) await anim.done;
        // 从最下面的开始还原，最后一个在最上面：叠放次序和收起来之前一样
        await (genie ? genie.holdSysWhile(() => win32.unhideWindows(back.slice().reverse())) : win32.unhideWindows(back.slice().reverse()));
        if (fg && back.includes(fg)) { try { await win32.focusWindow(fg); } catch { } }
        if (anim && genie) genie.clearSoon(60);
        refreshWindowList();
        return { ok: true, restored: back.length };
      }
    }
    if (!visible.length) return { ok: true, n: 0 };
    const list = visible.map((w) => ({ hwnd: String(w.hwnd), info: w }));
    for (const x of list) markClosedToBackground(x.hwnd);
    const si = lastSysInfoCache;
    deskShown = { hwnds: list.map((x) => x.hwnd), fg: si && si.foregroundHwnd ? String(si.foregroundHwnd) : '' };
    const anim = genie ? await genie.minimizeAllToApps(list) : null;
    if (anim) await anim.ready; // 第一帧已经盖在窗口上，窗口再收起来看不出空档
    await (genie ? genie.holdSysWhile(() => win32.hideWindows(list.map((x) => x.hwnd))) : win32.hideWindows(list.map((x) => x.hwnd)));
    refreshWindowList();
    if (anim) { await anim.done; genie.clearSoon(40); }
    diag.log('show-desktop', { n: list.length, anim: Boolean(anim) });
    return { ok: true, n: list.length };
  } finally { deskBusy = false; }
}
const closedToBg = new Set();
const closedToBgAt = new Map(); // 标记的时间：刚标记、窗口还没来得及收起时刷新列表，别把标记当成「已经还原」删掉
// 菜单栏 / 程序坞「隐藏」收起来的窗口（「全部显示」放回来的就是这些；被 ✕ 关到后台的、显示桌面让开的不算）
const hiddenByUser = new Set();
async function hideAppWindows(hwnds) {
  const list = (Array.isArray(hwnds) ? hwnds : []).map(String).filter((h) => h && h !== '0');
  if (!list.length) return { ok: false };
  for (const h of list) { markClosedToBackground(h); hiddenByUser.add(h); }
  try { await win32.hideWindows(list); } catch { }
  refreshWindowList();
  return { ok: true, n: list.length };
}
let lastCloseMin = { proc: '', t: 0 }; // 最近一次「点关闭被软件当最小化」的软件和时间
let massMinUntil = 0; // 「显示桌面」一下最小化了一批窗口：这段时间里最小化的都不进程序坞右边
let minBatch = null; // 原生最小化事件攒一小批（90 毫秒）再处理，认出「显示桌面」
function markClosedToBackground(hwnd) {
  const k = String(hwnd);
  closedToBg.add(k);
  closedToBgAt.set(k, Date.now());
  if (dockMinSet && dockMinSet.delete(k)) saveDockMinSoon();
}
// 最小化那一刻鼠标在窗口右上角关闭按钮的位置上（所有软件的关闭按钮都在最右边：右边 56、上边 56 以内，DIP）
function minimizedByCloseButton(hwnd, meta) {
  try {
    const k = String(hwnd);
    let r = null;
    const si = lastSysInfoCache;
    if (si && String(si.foregroundHwnd) === k && si.fgRectDip) r = si.fgRectDip;
    else if (lastExternalFg && lastExternalFg.f && String(lastExternalFg.f.foregroundHwnd) === k && lastExternalFg.f.fgRectDip) r = lastExternalFg.f.fgRectDip;
    else if (meta && meta.rect && Date.now() - (meta.t || 0) < 15000) r = meta.rect;
    if (!r) return false;
    const x = r.x != null ? r.x : r.left, y = r.y != null ? r.y : r.top;
    const w = r.width != null ? r.width : r.right - r.left;
    if (!(w > 120)) return false;
    const c = screen.getCursorScreenPoint();
    // 精确限定在右上角关闭「×」按钮实际宽度内（40×44 DIP），避免点击「—」最小化或微移鼠标被误判成点击关闭而跳过神奇效果
    return c.x >= x + w - 40 && c.x <= x + w + 2 && c.y >= y - 2 && c.y <= y + 44;
  } catch { return false; }
}

function tagDockMin(winList) {
  if (!dockMinSet) loadDockMin();
  let changed = false;
  const alive = new Set();
  // 一次刷新里 3 个以上窗口同时变成最小化 = 「显示桌面」（Win+D、全部最小化）：和 macOS 一样不进程序坞右边，
  // 只是让开桌面（以前 6、7 个窗口一下全挤进最小化区，程序坞一下拉长、一排空白格子慢慢才出图）
  const newlyMin = winList.filter((w) => w && w.hwnd && w.isMinimized && dockMinSeen.get(String(w.hwnd)) === false && !closedToBg.has(String(w.hwnd)) && !dockMinSet.has(String(w.hwnd)));
  if (newlyMin.length >= 3 || Date.now() < massMinUntil) newlyMin.forEach((w) => closedToBg.add(String(w.hwnd)));
  for (const w of winList) {
    if (!w || !w.hwnd) continue;
    const k = String(w.hwnd);
    alive.add(k);
    const was = dockMinSeen.get(k);
    if (w.isMinimized && closedToBg.has(k)) {
      if (dockMinSet.delete(k)) changed = true;
    } else if (w.isMinimized) {
      if (was === false && !dockMinSet.has(k)) { dockMinSet.add(k); changed = true; }
    } else if (!(closedToBg.has(k) && Date.now() - (closedToBgAt.get(k) || 0) < 1500)) {
      closedToBg.delete(k);
      closedToBgAt.delete(k);
      hiddenByUser.delete(k); // 自己点回来了
      // 刚点「—」进入 DWM 首帧上屏等待的 1.5 秒内，绝不因 ShowWindow 尚未完成而误删 dockMinSet 导致右下角缩略图消失
      const recentMarked = Date.now() - (dockMinMarkedAt.get(k) || 0) < 1500;
      if (!recentMarked && dockMinSet.has(k)) { dockMinSet.delete(k); dockMinMarkedAt.delete(k); changed = true; }
    }
    dockMinSeen.set(k, Boolean(w.isMinimized));
    w.dockMin = Boolean(w.isMinimized && dockMinSet.has(k));
  }
  for (const k of [...dockMinSeen.keys()]) if (!alive.has(k)) dockMinSeen.delete(k);
  for (const k of [...closedToBg]) if (!alive.has(k)) { closedToBg.delete(k); closedToBgAt.delete(k); }
  for (const k of [...hiddenByUser]) if (!alive.has(k)) hiddenByUser.delete(k);
  for (const k of [...dockMinSet]) if (!alive.has(k)) { dockMinSet.delete(k); dockMinMarkedAt.delete(k); changed = true; }
  if (changed) saveDockMinSoon();
}

const THUMB_CACHE_DIR = path.join(require('os').tmpdir(), 'mac-glass-thumbs');
function resolveWindowThumbPath(w) {
  if (!w || !w.hwnd) return '';
  const k = String(w.hwnd);
  // 1) 主进程内存里最新前台快照
  const lm = liveWindowMeta.get(k);
  if (lm && lm.path) {
    try { if (fs.existsSync(lm.path)) return lm.path; } catch { }
  }
  // 2) 磁盘上最新的 genie 清晰截图（更新重启后依然可用，且包含微信/抖音等 Chromium/Qt6 窗口）
  let bestPath = '';
  let bestMtime = 0;
  for (const name of [`genie-${k}.jpg`, `genie-pre-${k}.jpg`, `genie-fg-${k}.jpg`]) {
    const p = path.join(THUMB_CACHE_DIR, name);
    try {
      const st = fs.statSync(p);
      if (st.size > 512 && st.mtimeMs > bestMtime) { bestMtime = st.mtimeMs; bestPath = p; }
    } catch { }
  }
  if (bestPath) return bestPath;
  // 3) 原生窗口列表自带的 win-<hwnd>.jpg
  if (w.thumbPath) {
    try { if (fs.existsSync(w.thumbPath)) return w.thumbPath; } catch { }
  }
  // 4) 持久化历史主窗口快照（trayWinMeta）
  if (w.processName || w.exePath) {
    const tm = findTrayWinMeta(w.processName, w.exePath);
    if (tm && tm.path) {
      try { if (fs.existsSync(tm.path)) return tm.path; } catch { }
    }
  }
  return '';
}

// 窗口的应用名：程序文件里的描述就是进程名（douyin、Weixin、Feishu）时，换成开始菜单快捷方式的名字（抖音、微信、飞书）；
// 没有快捷方式就用像名字的窗口标题。对所有软件同一套规则
let shortcutNameCacheSrc = null;
let shortcutIdx = { byPath: new Map(), byBase: new Map(), byDir: new Map() };
const GENERIC_DIR = /^(bin|bin64|x64|x86|app|apps|current|resources|program files( \(x86\))?|programs|windows|system32|syswow64|common files|microsoft|local|roaming|appdata|users|[a-z]:|v?\d+(\.\d+)+|tray|常用软件|软件|应用|tools|software)$/i;
function shortcutIndex() {
  if (shortcutNameCacheSrc === cachedInstalledApps) return shortcutIdx;
  shortcutNameCacheSrc = cachedInstalledApps;
  const byPath = new Map(), baseCount = new Map(), byBase = new Map(), byDir = new Map();
  const put = (m, k, name) => { const prev = m.get(k); if (!prev || name.length < prev.length) m.set(k, name); };
  for (const a of cachedInstalledApps || []) {
    const t = String((a && a.target) || '').toLowerCase();
    if (!/\.exe$/.test(t) || !a.name || a.kind === 'hidden' || a.group === 'other') continue;
    put(byPath, t, a.name);
    const parts = t.split('\\');
    const base = parts[parts.length - 1];
    baseCount.set(base, (baseCount.get(base) || 0) + 1);
    put(byBase, base, a.name);
    const dir = parts[parts.length - 2] || '';
    if (dir && !GENERIC_DIR.test(dir)) put(byDir, dir, a.name);
  }
  for (const [b, n] of baseCount) if (n > 1) byBase.delete(b); // 同名程序文件不止一个（launcher.exe 之类）就不按文件名认
  shortcutIdx = { byPath, byBase, byDir };
  return shortcutIdx;
}
// 开始菜单里这个程序的名字：完整路径 → 程序文件名 → 安装文件夹名（快捷方式和运行的路径可能不一样：盘符映射、软链接、版本子目录）
function shortcutNameFor(exePath) {
  const p = String(exePath || '').toLowerCase();
  if (!p) return '';
  const idx = shortcutIndex();
  if (idx.byPath.has(p)) return idx.byPath.get(p);
  const parts = p.split('\\');
  const base = parts[parts.length - 1];
  if (idx.byBase.has(base)) return idx.byBase.get(base);
  for (let i = parts.length - 2; i >= 1; i--) {
    if (GENERIC_DIR.test(parts[i])) continue;
    if (idx.byDir.has(parts[i])) return idx.byDir.get(parts[i]);
  }
  return '';
}
const THUMB_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif|tiff?|ico|psd|svg|mp4|mov|mkv|avi|wmv|webm|m4v|pdf)$/i;
const IMAGE_FILE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif|avif|tiff?|ico|psd|svg)$/i;

// ---------- Dock 默认的「浏览器」：换成系统默认浏览器（Edge / Chrome / Firefox…）自己的图标和名字 ----------
// 以前是一个 Safari 样子的图标，Windows 上没有 Safari，看着像装了个别的浏览器
function regQuery(key, value) {
  return new Promise((resolve) => {
    const args = ['query', key].concat(value ? ['/v', value] : ['/ve']);
    require('child_process').execFile('reg', args, { windowsHide: true, timeout: 4000 }, (err, out) => {
      if (err || !out) return resolve('');
      const line = String(out).split(/\r?\n/).find((l) => /REG_(SZ|EXPAND_SZ)/.test(l));
      resolve(line ? line.replace(/^.*?REG_(?:EXPAND_)?SZ\s+/, '').trim() : '');
    });
  });
}
async function defaultBrowserExe() {
  let prog = await regQuery('HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice', 'ProgId');
  if (!prog) prog = await regQuery('HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice', 'ProgId');
  let cmd = prog ? await regQuery(`HKCR\\${prog}\\shell\\open\\command`, '') : '';
  let exe = (cmd.match(/^"([^"]+\.exe)"/i) || cmd.match(/^([^\s]+\.exe)/i) || [])[1] || '';
  if (!exe || !fs.existsSync(exe)) {
    for (const p of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]) {
      const e = p && path.join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if (e && fs.existsSync(e)) { exe = e; break; }
    }
  }
  return exe && fs.existsSync(exe) ? exe : '';
}
async function resolveBrowserPin() {
  try {
    const pin = (store.getState().pinnedApps || []).find((a) => a.id === 'browser' && a.icon === 'browser');
    if (!pin) return;
    const exe = await defaultBrowserExe();
    if (!exe) return;
    const base = path.basename(exe, '.exe').toLowerCase();
    const KNOWN = { msedge: 'Microsoft Edge', chrome: 'Google Chrome', firefox: 'Firefox', brave: 'Brave', opera: 'Opera', vivaldi: 'Vivaldi', '360se': '360安全浏览器', '360chrome': '360极速浏览器', qqbrowser: 'QQ浏览器', sogouexplorer: '搜狗浏览器' };
    await refreshInstalledApps(60 * 60 * 1000).catch(() => null);
    const name = shortcutNameFor(exe) || KNOWN[base] || path.basename(exe, '.exe');
    const ico = await win32.extractIcon(exe).catch(() => null);
    store.updatePinnedApp('browser', { name, target: exe, processMatch: base, icon: '', iconPath: (ico && ico.iconPath) || '', iconDataUrl: (ico && !ico.iconPath && ico.iconDataUrl) || '' });
    broadcast('state-update', store.getState());
  } catch { }
}

// ---------- 登录时打开（程序坞右键 选项 ▸ 登录时打开） ----------
// 读写 Windows 真正的开机启动项：注册表 Run、「启动」文件夹；开关记在 StartupApproved（和任务管理器的「启动应用」一样，关掉能再开）
let loginItemsCache = { at: 0, list: [] };
let loginItemsBusy = null;
function runLoginScript(args) {
  const script = path.join(__dirname, 'services', 'login-items.ps1');
  return new Promise((resolve) => require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (e, o) => {
      let list = null;
      try { list = JSON.parse(String(o || '').trim() || 'null'); } catch { }
      if (list && !Array.isArray(list)) list = [list];
      resolve(Array.isArray(list) ? list : null);
    }));
}
function refreshLoginItems() {
  if (process.platform !== 'win32') return Promise.resolve(loginItemsCache.list);
  if (loginItemsBusy) return loginItemsBusy;
  loginItemsBusy = runLoginScript(['-mode', 'list']).then((list) => {
    if (list) loginItemsCache = { at: Date.now(), list };
    return loginItemsCache.list;
  }).finally(() => { loginItemsBusy = null; });
  return loginItemsBusy;
}
// 页面要的：开着的开机启动程序（exe 路径小写）。先给缓存，旧了后台刷新
function loginEnabledExes() {
  if (Date.now() - loginItemsCache.at > 20000) refreshLoginItems();
  return loginItemsCache.list.filter((x) => x && x.on && x.exe).map((x) => String(x.exe).toLowerCase());
}
function exeForLogin(target) {
  let exe = String(target || '');
  try { if (/\.lnk$/i.test(exe)) { const l = shell.readShortcutLink(exe); if (l && l.target) exe = l.target; } } catch { }
  return /^[a-z]:[\\/].*\.exe$/i.test(exe) ? exe : '';
}
async function setLoginItem(target, on, name) {
  const exe = exeForLogin(target);
  if (!exe) return { ok: false, reason: 'noexe' };
  const safeName = String(name || path.basename(exe, '.exe')).replace(/[\\/:*?"<>|]/g, ' ').trim() || 'App';
  const list = await runLoginScript(['-mode', 'set', '-exe', exe, '-on', on ? '1' : '0', '-name', safeName]);
  if (list) loginItemsCache = { at: Date.now(), list };
  const mine = (list || []).filter((x) => x && String(x.exe || '').toLowerCase() === exe.toLowerCase());
  const nowOn = mine.some((x) => x.on);
  if (nowOn) noStartupDelay(); // 登录时打开的软件：开机不再等 10 秒
  if (nowOn === Boolean(on)) return { ok: true, on: nowOn };
  // 没改成：给所有用户设的开机启动要管理员权限。告诉用户是什么、去哪改
  const where = '任务管理器 →「启动应用」';
  const body = mine.some((x) => x.scope === 'machine')
    ? `「${safeName}」的开机启动是给这台电脑所有用户设的，要管理员权限才能改。请在 ${where} 里${on ? '启用' : '禁用'}它。`
    : `没能${on ? '打开' : '关闭'}「${safeName}」的开机启动。可以在 ${where} 里手动改。`;
  try {
    const alert = store.pushAlert({ source: 'MacGlass', title: '登录时打开没有改成', body });
    sendIslandAlert(alert);
    broadcast('state-update', store.getState());
  } catch { }
  return { ok: false, on: nowOn, reason: 'denied' };
}

// ---------- 卸载应用（启动台右键） ----------
let uninstallRegCache = null;
// 两个名字是不是同一个软件：'eq' 去掉版本号、括号、位数和标点后完全一样；'contain' 一个包含另一个且长度差不多；否则 false。
// 不看「第一个词一样」：NVIDIA App 和 NVIDIA 图形驱动程序、Python 和 Python Launcher 都不是同一个
function sameAppName(a, b) {
  const clean = (t) => String(t || '').toLowerCase()
    .replace(/\(.*?\)|（.*?）|\bv?\d+(\.\d+)+\S*|版本\s*\S+|x64|x86|64[- ]?bit|32[- ]?bit|64 位|32 位/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
  const x = clean(a);
  const y = clean(b);
  if (x.length < 2 || y.length < 2) return false;
  if (x === y) return 'eq';
  if ((x.includes(y) || y.includes(x)) && Math.min(x.length, y.length) / Math.max(x.length, y.length) >= 0.6) return 'contain';
  return false;
}
// dry：只说会用哪个卸载程序，不运行（测试用，global.__mgUninstall）
async function uninstallApp(target, name, dry = false) {
  const openSettings = () => { if (!dry) shell.openExternal('ms-settings:appsfeatures').catch(() => { }); return { ok: true, how: 'settings' }; };
  if (process.platform !== 'win32' || !target) return openSettings();
  let exe = target;
  try { if (/\.lnk$/i.test(exe)) { const l = shell.readShortcutLink(exe); if (l && l.target) exe = l.target; } } catch { }
  if (/^shell:|^ms-|^steam:|^[a-z]+:\/\//i.test(exe) && !/^[a-z]:[\\/]/i.test(exe)) return openSettings();
  const norm = (p) => String(p || '').replace(/^"|"$/g, '').replace(/,\s*-?\d+$/, '').replace(/^"|"$/g, '').trim().toLowerCase();
  const exeL = norm(exe);
  const exeDir = path.dirname(exeL);
  // 读三处登记（本机 64 位、32 位、当前用户），一次 PowerShell 读完
  const ps = "$ErrorActionPreference='SilentlyContinue'; $all = foreach ($r in 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall') { Get-ChildItem $r | ForEach-Object { $p = Get-ItemProperty $_.PSPath; if ($p.UninstallString -and $p.DisplayName -and -not $p.SystemComponent) { [pscustomobject]@{ n = $p.DisplayName; u = $p.UninstallString; i = $p.DisplayIcon; l = $p.InstallLocation } } } }; @($all) | ConvertTo-Json -Compress";
  let list = uninstallRegCache && Date.now() - uninstallRegCache.at < 60000 ? uninstallRegCache.list : null;
  if (!list) {
    const out = await new Promise((resolve) => require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${ps}`], { windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 }, (e, o) => resolve(e ? '' : String(o))));
    list = [];
    try { list = JSON.parse(out); if (!Array.isArray(list)) list = [list]; } catch { }
    if (list.length) uninstallRegCache = { at: Date.now(), list };
  }
  const nameL = name.trim().toLowerCase();
  let best = null;
  let bestScore = 0;
  for (const it of list) {
    if (!it || !it.u) continue;
    let sc = 0;
    const ico = norm(it.i);
    const loc = norm(it.l).replace(/[\\/]+$/, '');
    // 安全第一：只有登记的图标就是这个程序、或名字对得上，才运行它的卸载程序。
    // 只是目录对上不算——好几个软件可能装在同一个文件夹（实测 CC Switch 和 Clash Verge 都在「常用软件」里），
    // 跑错卸载程序会卸掉别的软件；拿不准时打开 Windows「已安装的应用」让用户自己点
    const same = sameAppName(name, it.n);
    const near = (loc && loc.length > 3 && (exeDir === loc || exeDir.startsWith(loc + '\\'))) || (ico && path.dirname(ico) === exeDir);
    if (ico && ico === exeL) sc = 100;
    else if (same && near) sc = 90;
    else if (same === 'eq') sc = 75; // 名字一样（版本号不算），装在别处也认
    if (sc > bestScore) { bestScore = sc; best = it; }
  }
  if (!best) return openSettings();
  if (dry) return { ok: true, how: 'uninstaller', match: best.n, score: bestScore };
  diag.log('uninstall-app', { name, score: bestScore });
  try {
    const cmd = String(best.u).trim();
    const msi = /msiexec(\.exe)?\s+\/[ix]\s*(\{[0-9a-f-]+\})/i.exec(cmd);
    if (msi) require('child_process').spawn('msiexec.exe', ['/x', msi[2]], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    else require('child_process').spawn(cmd, { shell: true, detached: true, stdio: 'ignore', windowsHide: false }).unref();
    return { ok: true, how: 'uninstaller' };
  } catch {
    return openSettings();
  }
}

global.__mgUninstall = uninstallApp;

// ---------- 启动台 / 聚焦搜索的应用清单 ----------
// 开始菜单、商店、.url、桌面、Steam、已安装的应用（bridge 收）+ 用过的软件（这里记）。打开启动台时清单旧了就后台重读，读完推给页面
let installedAppsAt = 0;
let installedAppsBusy = null;
function refreshInstalledApps(maxAgeMs) {
  if (installedAppsBusy) return installedAppsBusy;
  if (cachedInstalledApps.length && Date.now() - installedAppsAt < maxAgeMs) return Promise.resolve(cachedInstalledApps);
  installedAppsBusy = win32.listInstalledApps(seenAppsRaw()).then((apps) => {
    if (Array.isArray(apps) && apps.length) {
      // MacGlass 自己：exe 里带的是安装时的旧图标（软件内更新换不了 exe），用程序里现在的图标
      const selfIcon = path.join(__dirname, 'renderer', 'assets', 'app-icon.png');
      const exe = path.resolve(process.execPath).toLowerCase();
      if (fs.existsSync(selfIcon)) {
        for (const a of apps) {
          const t = String(a.target || a.path || '');
          const isSelf = (t && path.resolve(t).toLowerCase() === exe) || /^mac ?glass( shell)?$/i.test(String(a.name || '').trim()) || /[\\/]mac ?glass[^\\/]*\.(exe|bat)$/i.test(t);
          if (isSelf) { a.iconPath = selfIcon; a.iconDataUrl = ''; }
        }
      }
      const changed = JSON.stringify(apps.map((a) => a.id)) !== JSON.stringify(cachedInstalledApps.map((a) => a.id));
      cachedInstalledApps = apps;
      installedAppsAt = Date.now();
      if (changed && windows.launchpad && !windows.launchpad.isDestroyed()) windows.launchpad.webContents.send('installed-apps-update', apps);
    }
    return cachedInstalledApps;
  }).catch(() => cachedInstalledApps).finally(() => { installedAppsBusy = null; });
  return installedAppsBusy;
}
// 用过的软件（解压就能用的绿色软件没有开始菜单快捷方式，也没登记在「已安装的应用」里）：
// 出现过正常窗口的程序记下来，下次启动台里也有、也能搜到。系统目录里的、MacGlass 自己的不记
let seenApps = null;
let seenAppsSaveTimer = null;
const SEEN_FILE = () => path.join(app.getPath('userData'), 'seen-apps.json');
function loadSeenApps() {
  seenApps = new Map();
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(SEEN_FILE(), 'utf8')) || {})) seenApps.set(k, v); } catch { }
}
function noteSeenApps(list) {
  if (!seenApps) loadSeenApps();
  let changed = false;
  for (const w of list || []) {
    const exe = String((w && w.exePath) || '');
    if (!/\.exe$/i.test(exe) || /^[a-z]:\\windows\\/i.test(exe) || /\\windowsapps\\/i.test(exe)) continue;
    if (/^(explorer|applicationframehost|mac ?glass shell|electron|win32-bridge|dwm|searchhost|shellexperiencehost)$/i.test(String(w.processName || ''))) continue;
    if (exe.toLowerCase() === process.execPath.toLowerCase()) continue;
    const k = exe.toLowerCase();
    const name = String(w.appName || w.processName || '').trim();
    const prev = seenApps.get(k);
    if (prev && prev.name === name) continue;
    seenApps.set(k, { exe, name, at: Date.now() });
    changed = true;
  }
  if (!changed) return;
  // 最多记 400 个，太久没用的先丢
  if (seenApps.size > 400) [...seenApps.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, seenApps.size - 400).forEach(([k]) => seenApps.delete(k));
  clearTimeout(seenAppsSaveTimer);
  seenAppsSaveTimer = setTimeout(() => { try { fs.writeFileSync(SEEN_FILE(), JSON.stringify(Object.fromEntries(seenApps))); } catch { } }, 3000);
}
function seenAppsRaw() {
  if (!seenApps) loadSeenApps();
  return [...seenApps.values()].filter((v) => v && v.name && fs.existsSync(v.exe)).map((v) => ({ name: v.name, path: v.exe, target: v.exe, args: '', folder: '', source: 'seen' }));
}

// 给人看的应用名（Dock、强制退出、托盘列表…）：名字就是进程名、或者是一长句说明时，换成开始菜单里的名字，没有就去掉说明和后缀
function appDisplayName(name, proc, exePath) {
  const n = String(name || '').trim();
  const p = String(proc || '').trim();
  const raw = !n || n.toLowerCase() === p.toLowerCase() || n.toLowerCase() === `${p.toLowerCase()}.exe`;
  if (!raw && n.length <= 16 && !/[，,（(—–]/.test(n)) return n;
  const byShortcut = exePath ? shortcutNameFor(exePath) : '';
  if (byShortcut) return byShortcut;
  let t = (n || p).split(/[，,（(—–\n]|\s-\s/)[0].trim();
  t = t.replace(/\s*(服务程序|后台服务|托盘程序|托盘|助手程序|系统托盘|tray( app)?|helper|service|daemon|agent|launcher|systray)$/i, '').trim();
  t = t.replace(/[_\-\s]+(tray|helper|service|daemon|agent)$/i, '').trim();
  return t || n || p;
}

function fixWindowAppNames(list) {
  for (const w of list || []) {
    if (!w) continue;
    const proc = String(w.processName || '').toLowerCase();
    const raw = !w.appName || String(w.appName).toLowerCase() === proc || String(w.appName).toLowerCase() === `${proc}.exe`;
    if (!raw) continue;
    const byShortcut = shortcutNameFor(w.exePath);
    // 没有快捷方式：用窗口标题里像名字的那段（「抖音-记录美好生活」→「抖音」）
    // 「文档 - 应用」这种带空格的分隔：应用名在最后；「抖音-记录美好生活」这种不带空格的：名字在前面
    const t0 = String(w.title || '').trim();
    const title = /\s[-–—|]\s/.test(t0) ? t0.split(/\s[-–—|]\s/).pop() : t0.split(/[-–—|·]/)[0];
    const titleLike = title && title.length <= 12 && !/[\\/:*?"<>]|\.\w{2,4}$/.test(title) ? title : '';
    const better = byShortcut || titleLike;
    if (better) w.appName = better;
  }
  return list;
}

let lastWinBroadcastJson = '';
let lastWinBroadcastAt = 0;
async function refreshWindowList() {
  if (windowListBusy) {
    windowListAgain = true;
    return;
  }
  windowListBusy = true;
  try {
    const winList = await win32.listWindows();
    if (Array.isArray(winList)) {
      // 正在补截图的窗口（在屏幕外还原了一下）：照样算最小化，程序坞上的格子不闪
      if (minSnapping.size) winList.forEach((w) => { if (w && minSnapping.has(String(w.hwnd))) w.isMinimized = true; });
      const alive = new Set(winList.map((w) => String(w && w.hwnd)));
      windowMinimized.clear();
      winList.forEach((w) => {
        if (!w || !w.hwnd) return;
        const k = String(w.hwnd);
        windowMinimized.set(k, Boolean(w.isMinimized));
        // 窗口已还原时清除补截记录，下次再次最小化时可重新补截最新高清窗口画面
        if (!w.isMinimized) minSnapTried.delete(k);
      });
      // 已关闭窗口的快照和位置信息不能一直攒着
      for (const k of liveWindowMeta.keys()) if (!alive.has(k)) liveWindowMeta.delete(k);
      for (const k of [...minSnapTried]) if (!alive.has(k)) minSnapTried.delete(k);
      for (const k of mcLiveSnaps.keys()) if (!alive.has(k)) mcLiveSnaps.delete(k);
      if (genie) genie.prune(alive);
      try { stagePrune(alive); } catch { }
      try { tagDockMin(winList); } catch { }
      try {
        for (const w of winList) {
          if (!w || !w.hwnd) continue;
          const best = resolveWindowThumbPath(w);
          if (best) w.thumbPath = best;
        }
      } catch { }
      try { fixWindowAppNames(winList); } catch { }
      try { noteSeenApps(winList); } catch { }
      mcWindowCache = winList;
      // 窗口列表内容未变化时跳过重复 IPC 广播（每 6 秒兜底心跳一次），避免程序坞/菜单栏每 1.5 秒白白重算
      const nowW = Date.now();
      let wJson = '';
      try { wJson = JSON.stringify(winList); } catch { wJson = String(nowW); }
      if (wJson !== lastWinBroadcastJson || nowW - lastWinBroadcastAt >= 6000) {
        lastWinBroadcastJson = wJson;
        lastWinBroadcastAt = nowW;
        broadcastLive('windows-update', winList);
      }
    }
  } catch {
    // ignore
  } finally {
    windowListBusy = false;
    if (windowListAgain) {
      windowListAgain = false;
      setTimeout(refreshWindowList, 0);
    }
  }
}

// ---------- 软件更新：下载 → 校验 → MacGlass 自己把文件盖上去 → 记下结果 → 重启；下次启动告诉用户装没装上 ----------
const UPDATE_RESULT = () => path.join(app.getPath('userData'), 'update-result.json');
let updateBusy = false;

function sendUpdateProgress(prog) {
  if (windows.settings && !windows.settings.isDestroyed()) windows.settings.webContents.send('update-progress', prog);
}

function updateLog(msg) {
  try { fs.appendFileSync(path.join(app.getPath('userData'), 'update-log.txt'), `${new Date().toISOString()} ${msg}\n`); } catch { }
  try { diag.log('update', msg); } catch { }
}

// 透明窗口第一次显示时，页面第一帧还没交给系统，Windows 先拿深灰色把整个窗口填一下（开机录屏：整屏闪灰 0.1 秒）。
// 所有窗口第一次显示都先全透明，等页面真画出来两帧再亮；以后再显示不用（画面一直留着）。
// 调用方自己在做透明显示（预热先 setOpacity(0)），或者这期间自己设了透明度：都不插手
function guardFirstShow(win) {
  let first = true;
  let touched = false;
  const origSetOpacity = win.setOpacity.bind(win);
  win.setOpacity = (v) => { touched = true; return origSetOpacity(v); };
  for (const m of ['show', 'showInactive']) {
    const orig = win[m].bind(win);
    win[m] = (...a) => {
      if (!first || win.isDestroyed()) return orig(...a);
      first = false;
      let op = 1;
      try { op = win.getOpacity(); } catch { }
      if (!(op > 0)) return orig(...a);
      touched = false;
      origSetOpacity(0);
      orig(...a);
      win.__firstShown = (async () => {
        try { await withTimeout(win.webContents.executeJavaScript('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(1))))', true), 600, '首帧'); } catch { }
        await new Promise((r) => setTimeout(r, 34));
        if (!win.isDestroyed() && !touched) origSetOpacity(op);
      })();
      return undefined;
    };
  }
}
app.on('browser-window-created', (_e, w) => { try { guardFirstShow(w); } catch { } });

// Windows 任务栏进出也要滑（和菜单栏、程序坞一样），不是一下子没了 / 冒出来、整屏跳一下。
// 资源管理器不许别的程序挪任务栏窗口，就用一张一模一样的图来演：
//   out：截任务栏 → 原位盖一张 → 真任务栏藏起来（被盖着，看不出变化）→ 图往下滑走
//   in ：截那块桌面盖上 → 真任务栏显示出来（被盖着）→ 截任务栏 → 图从下面滑上来 → 拿掉
const TB_SLIDE_MS = 320;
async function openTbCover(snap) {
  const r = screen.screenToDipRect(null, { x: snap.l, y: snap.t, width: snap.r - snap.l, height: snap.b - snap.t });
  const win = new BrowserWindow({
    x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)),
    frame: false, transparent: true, resizable: false, movable: false, focusable: false, skipTaskbar: true,
    alwaysOnTop: true, show: false, hasShadow: false, roundedCorners: false, thickFrame: false, enableLargerThanScreen: true,
    backgroundColor: '#00000000',
    webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver', 6);
  win.setIgnoreMouseEvents(true);
  // 任务栏一出现，工作区变小，Windows 会把压在底部的窗口往上推：盖板必须钉在任务栏的位置上
  const pin = win.getBounds();
  const keep = () => {
    if (win.isDestroyed()) return;
    const b = win.getBounds();
    if (b.x !== pin.x || b.y !== pin.y || b.width !== pin.width || b.height !== pin.height) win.setBounds(pin);
  };
  win.on('move', keep);
  win.on('resize', keep);
  // 推它的不一定发 move 事件：活着的这一两秒里每 8ms 也看一眼
  const iv = setInterval(() => { if (win.isDestroyed()) clearInterval(iv); else keep(); }, 8);
  win.on('closed', () => clearInterval(iv));
  await win.loadFile(path.join(__dirname, 'renderer', 'tbslide.html'));
  return { win, snap, keep };
}
const tbUrl = (p) => (p ? `${require('url').pathToFileURL(p).href}` : '');
async function tbCoverRun(c, fn, arg) {
  if (!c || !c.win || c.win.isDestroyed()) return;
  try { await withTimeout(c.win.webContents.executeJavaScript(`${fn}(${JSON.stringify(arg)})`, true), TB_SLIDE_MS + 800, '任务栏动画'); } catch { }
}
async function tbCoverShow(c) {
  if (!c || c.win.isDestroyed()) return;
  c.win.showInactive();
  if (c.win.__firstShown) await c.win.__firstShown;
}
function tbCoversClose(covers, files) {
  for (const c of covers || []) { try { if (c && c.win && !c.win.isDestroyed()) c.win.destroy(); } catch { } }
  for (const f of files || []) { if (f) fs.promises.unlink(f).catch(() => { }); }
}
let tbSliding = false;
const tbNear = (a, b) => Math.abs(a.l - b.l) < 4 && Math.abs(a.t - b.t) < 4 && Math.abs(a.r - b.r) < 4;
// 退出时提前把盖板窗口建好（建窗口、载页面要两三百毫秒），轮到恢复任务栏时直接用
async function tbPreopen() {
  const snaps = await win32.taskbarSnap('bg').catch(() => []);
  const covers = (await Promise.all(snaps.map((s) => openTbCover(s).catch(() => null)))).filter(Boolean);
  await Promise.all(covers.map((c) => tbCoverRun(c, 'prep', { bgSrc: tbUrl(c.snap.path), at: 1 })));
  covers.forEach((c) => { c.prepped = true; });
  const guard = covers.length && win32.startTopmostGuard ? win32.startTopmostGuard(covers.map((c) => getWinHwnd(c.win)), 5000) : null;
  if (guard && guard.ready) await guard.ready;
  return { covers, snaps, guard, files: snaps.map((s) => s.path) };
}
async function slideTaskbar(dir, apply, pre) {
  if (tbSliding || !win32.taskbarSnap) return apply();
  tbSliding = true;
  let covers = [];
  const files = [];
  const t0 = Date.now();
  const marks = [];
  const mark = (k) => marks.push(`${k}:${Date.now() - t0}`);
  try {
    if (dir === 'out') {
      const shots = await win32.taskbarSnap('shot').catch(() => []);
      if (!shots.length) return await apply(); // 任务栏本来就藏着：没什么可滑的
      shots.forEach((s) => files.push(s.path));
      covers = await Promise.all(shots.map((s) => openTbCover(s).catch(() => null)));
      covers = covers.filter(Boolean);
      await Promise.all(covers.map((c) => tbCoverRun(c, 'prep', { fgSrc: tbUrl(c.snap.path), at: 0 })));
      await Promise.all(covers.map(tbCoverShow));
      const res = await apply();
      await new Promise((r) => setTimeout(r, 40));
      await Promise.all(covers.map((c) => tbCoverRun(c, 'play', { to: 1, ms: TB_SLIDE_MS })));
      return res;
    }
    // in
    const ready = pre ? await pre.catch(() => null) : null;
    if (ready) { covers = ready.covers; files.push(...ready.files); }
    mark('pre');
    // 提前建好的盖板带着刚截的背景，直接用；没有才现截
    const bgs = ready && ready.snaps && ready.snaps.length ? ready.snaps : await win32.taskbarSnap('bg').catch(() => []);
    mark('bg');
    if (!bgs.length) return await apply();
    bgs.forEach((s) => files.push(s.path));
    const used = new Set();
    const fresh = [];
    for (const b of bgs) {
      const c = covers.find((x) => !used.has(x) && tbNear(x.snap, b));
      if (c) { used.add(c); c.snap = b; fresh.push(c); }
      else fresh.push(await openTbCover(b).catch(() => null));
    }
    for (const c of covers) if (!used.has(c)) tbCoversClose([c]);
    covers = fresh.filter(Boolean);
    mark('open');
    await Promise.all(covers.filter((c) => !c.prepped).map((c) => tbCoverRun(c, 'prep', { bgSrc: tbUrl(c.snap.path), at: 1 })));
    await Promise.all(covers.map(tbCoverShow));
    let guard = ready && ready.guard && ready.guard.exitCode === null && covers.every((c) => c.prepped) ? ready.guard : null;
    if (!guard && ready && ready.guard) { try { ready.guard.kill(); } catch { } }
    if (!guard && win32.startTopmostGuard) guard = win32.startTopmostGuard(covers.map((c) => getWinHwnd(c.win)), 4000);
    if (guard && guard.ready) await guard.ready;
    mark('show');
    // 不等恢复任务栏的每一步都做完：任务栏一出现（被盖着）就截它、开始滑
    let applied = 0;
    const applying = Promise.resolve().then(apply).finally(() => { applied = Date.now(); });
    applying.catch(() => { });
    let shots = [];
    const giveUp = Date.now() + 3500;
    while (Date.now() < giveUp) {
      shots = await win32.taskbarSnap('shot').catch(() => []);
      if (shots.length) break;
      if (applied && Date.now() - applied > 500) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    shots.forEach((s) => files.push(s.path));
    mark('shot');
    for (const c of covers) { try { c.keep(); c.win.setAlwaysOnTop(true, 'screen-saver', 6); c.win.moveTop(); } catch { } }
    await Promise.all(covers.map(async (c) => {
      const s = shots.find((x) => tbNear(x, c.snap));
      if (!s) return;
      await tbCoverRun(c, 'prep', { fgSrc: tbUrl(s.path), bgSrc: tbUrl(c.snap.path), at: 1 });
      await tbCoverRun(c, 'play', { to: 0, ms: TB_SLIDE_MS });
    }));
    mark('play');
    const res = await applying;
    mark('apply');
    setTimeout(() => { try { if (guard) guard.kill(); } catch { } }, 200);
    return res;
  } catch (e) {
    try { diag.log('tb-slide-err', String(e && e.message)); } catch { }
    return undefined;
  } finally {
    tbCoversClose(covers, files);
    tbSliding = false;
    mark('end');
    try { diag.log('tb-slide', { dir, marks: marks.join(' ') }); } catch { }
  }
}

function withTimeout(promise, ms, what) {
  return Promise.race([promise, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}超时`)), ms))]);
}

// 自动更新：发现新版本先在灵动岛说一声；「自动安装更新」开着（默认）时，等用户 90 秒没碰电脑、也没在全屏（游戏、看视频）
// 再装好重启——不在人用着的时候突然重启。没等到空闲就一直等，每 15 秒看一次
let autoUpdatePending = null; // 等空闲要装的版本
let autoUpdateNotified = '';
// 检查更新：设置里开了「接收测试版」就连测试版渠道一起问
function checkUpd() {
  try { updater.setBeta(Boolean(store && (store.getState().settings || {}).betaUpdates)); } catch { }
  return updater.checkForUpdates();
}
async function autoUpdateTick() {
  if (isQuitting || !store || updateBusy) return;
  const s = store.getState().settings || {};
  if (s.autoCheckUpdates === false) return;
  let res = null;
  try { res = await checkUpd(); } catch { res = null; }
  noteUpdateCheck(res);
  if (!res || !res.ok || !res.hasUpdate || !res.manifest) return;
  const ver = res.manifest.version;
  // 这个版本装过、启动不起来被自动退回了（services/boot-guard.js）：不再自动装，等下一个版本（手动「立即更新」还能装）
  try { const sk = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'update-skip.json'), 'utf8')); if (sk && sk.version === ver) return; } catch { }
  const auto = s.autoInstallUpdates !== false;
  if (autoUpdateNotified !== ver) {
    autoUpdateNotified = ver;
    sendIslandAlert({
      source: '软件更新',
      title: `有新版本 MacGlass ${ver}`,
      body: auto ? (process.uptime() < 180 ? '正在自动更新，几秒后 MacGlass 会重新打开' : '会在你不用电脑时自动更新，也可以现在去「系统设置 → 软件更新」立即更新') : '打开「系统设置 → 软件更新」，点「立即更新」',
      action: 'open-update',
    });
  }
  if (auto && !autoUpdatePending) {
    autoUpdatePending = ver;
    waitIdleThenUpdate();
  }
}
function waitIdleThenUpdate() {
  const t = setInterval(async () => {
    if (isQuitting || !store) { clearInterval(t); return; }
    tick2();
  }, 15000);
  const tick2 = async () => {
    if (isQuitting || !store) { clearInterval(t); return; }
    const s = store.getState().settings || {};
    if (s.autoInstallUpdates === false || s.autoCheckUpdates === false) { clearInterval(t); autoUpdatePending = null; return; }
    let idle = 0;
    try { idle = require('electron').powerMonitor.getSystemIdleTime(); } catch { idle = 0; }
    // 刚开机 / 刚打开 MacGlass（3 分钟内）：直接装，重启一下几秒就好，装完右上角告诉用户「已更新」；
    // 之后再发现的新版本：等用户 90 秒没碰电脑再装，不在人用着的时候突然重启。全屏（游戏、视频）时都不装
    const fresh = process.uptime() < 180;
    if ((!fresh && idle < 90) || isGameGuardActive() || overlayActive || updateBusy) return;
    clearInterval(t);
    updateLog(`auto ${autoUpdatePending} idle=${idle}`);
    const r = await runUpdate(null);
    if (!r || !r.ok) autoUpdatePending = null; // 没装上：下次检查再试
  };
  setTimeout(tick2, 4000); // 刚打开时不用等 15 秒
}

// 最近一次查到新版本的结果（runUpdate 直接用，不再重查一遍）
let lastGoodCheck = null;
function noteUpdateCheck(r) {
  if (r && r.ok && r.hasUpdate && r.manifest) lastGoodCheck = { r, at: Date.now() };
}
async function runUpdate(manifest) {
  if (updateBusy) return { ok: false, error: '正在更新中' };
  updateBusy = true;
  updateLog('start');
  let helpersStopped = false;
  const restartHelpers = () => {
    if (isQuitting || !store || !helpersStopped) return;
    helpersStopped = false;
    try { syncQuickLookDaemon(); } catch { }
    try { syncDesktopMouse(); } catch { }
    try { syncMacKeyboard(); } catch { }
    try { startMenubarTrayHost(); } catch { }
    try { if (genie) genie.syncSystemAnimation(); } catch { }
  };
  const from = updater.getCurrentVersion();
  try {
    // 以主进程自己查到的清单为准（不信任界面传来的）。刚查到过新版本（15 分钟内）就直接用那一次的结果：
    // 再查一遍可能落到慢的 / 还没同步的镜像上，得到「已经是最新版本」或者连不上——以前第一次点更新常常因此失败、第二次才成功
    let check = lastGoodCheck && Date.now() - lastGoodCheck.at < 15 * 60 * 1000 ? lastGoodCheck.r : null;
    if (!check) {
      check = await withTimeout(checkUpd(), 30000, '检查更新');
      noteUpdateCheck(check);
    }
    if (!check.ok) throw new Error(check.error);
    if (!check.hasUpdate) return { ok: false, error: `已经是最新版本 v${check.currentVersion}` };
    updateLog(`download ${check.manifest.version}`);
    let dl;
    try {
      dl = await withTimeout(updater.downloadUpdatePackage(check.manifest, '', sendUpdateProgress), 5 * 60 * 1000, '下载');
    } catch (e1) {
      // 下载失败（某个地址半路断了、网络抖了一下）：重新查一次、换地址自动再下一次，不让用户再点
      updateLog(`download retry: ${e1 && e1.message}`);
      const again = await withTimeout(checkUpd(), 30000, '检查更新').catch(() => null);
      if (again && again.ok && again.hasUpdate) { noteUpdateCheck(again); check = again; }
      dl = await withTimeout(updater.downloadUpdatePackage(check.manifest, '', sendUpdateProgress), 5 * 60 * 1000, '下载');
    }
    sendUpdateProgress({ stage: 'installing', percent: 100 });
    updateLog('downloaded, stopping helpers');
    // 先停掉会占用 win32-bridge.exe 的常驻进程
    helpersStopped = true;
    win32.stopQuickLookDaemon();
    win32.stopDesktopMouse();
    win32.stopSmtcReader();
    try { await withTimeout(win32.stopTrayHost(), 3000, '停止托盘'); } catch { }
    win32.stopMacKeys();
    if (genie) genie.shutdown();
    await new Promise((r) => setTimeout(r, 400));
    updateLog('installing');
    const res = updater.installUpdate(dl.zipPath, check.manifest.version);
    updateLog(`installed ${res.mode} ${res.version}`);
    fs.writeFileSync(UPDATE_RESULT(), JSON.stringify({ from, to: res.version, notes: check.manifest.notes || '', at: Date.now() }));
    try { fs.unlinkSync(dl.zipPath); } catch { }
    if (res.mode === 'elevated') {
      // 等管理员确认（UAC）这段时间 MacGlass 照常能用：先把停掉的常驻进程拉回来，真要退出时 quitCleanly 会再停
      restartHelpers();
      const started = await updater.launchElevatedCopy(res.stageDir);
      if (!started) {
        try { fs.unlinkSync(UPDATE_RESULT()); } catch { }
        updateLog('elevated canceled');
        return { ok: false, error: '装到这个文件夹需要管理员权限，这次没有同意，继续用现在的版本' };
      }
      // 同意了：脚本 2 秒后开始复制，常驻进程马上再停掉，别占着 win32-bridge.exe
      win32.stopQuickLookDaemon(); win32.stopDesktopMouse(); win32.stopMacKeys();
      try { await withTimeout(win32.stopTrayHost(), 3000, '停止托盘'); } catch { }
      sendUpdateProgress({ stage: 'restarting', percent: 100, version: res.version });
      setTimeout(() => quitCleanly(), 500);
    } else {
      sendUpdateProgress({ stage: 'restarting', percent: 100, version: res.version });
      setTimeout(() => quitCleanly({ relaunch: true }), 500);
    }
    return { ok: true, version: res.version };
  } catch (err) {
    updateLog(`failed: ${err && err.message}`);
    // 没装上：把停掉的 bridge 常驻进程全部重新拉起来，继续用旧版本（以前漏了键盘钩子和菜单栏托盘：
    // Mac 键位、⌘Tab、单按 Win 开开始菜单都没了，右上角托盘图标也没了，要重启 MacGlass 才回来）
    restartHelpers();
    return { ok: false, error: err && err.message ? err.message : '更新失败' };
  } finally {
    updateBusy = false;
  }
}

// 启动时：报告上次更新的结果
function reportUpdateResult() {
  let rec = null;
  try { rec = JSON.parse(fs.readFileSync(UPDATE_RESULT(), 'utf8')); } catch { return; }
  try { fs.unlinkSync(UPDATE_RESULT()); } catch { }
  if (!rec || !rec.to || Date.now() - (rec.at || 0) > 7 * 24 * 3600 * 1000) return;
  const now = updater.getCurrentVersion();
  if (rec.rolledBack) {
    // services/boot-guard.js：新版本连续启动不起来，自动退回了旧版本
    updateLog(`rolled back ${rec.from} -> ${now}: ${rec.reason || ''}`);
    setTimeout(() => {
      if (!windows.top || windows.top.isDestroyed()) return;
      sendIslandAlert({ source: '软件更新', title: `MacGlass ${rec.from} 启动不起来，已自动退回 ${now}`, body: '修好的版本出来后会自动更新。' });
    }, 2500);
    return;
  }
  const ok = updater.compareSemver(now, rec.to) >= 0;
  setTimeout(() => {
    if (!windows.top || windows.top.isDestroyed()) return;
    sendIslandAlert(ok
      ? { source: '软件更新', title: `已更新到 MacGlass ${now}`, body: rec.notes || '' }
      : { source: '软件更新', title: '更新没有装上', body: `现在还是 ${now}。打开「设置 → 软件更新」再试一次，或者重新安装最新安装包。` });
  }, 2500);
}

// ---------- 截图工具的全屏遮罩（PixPin、Snipaste、微信 Alt+A、Win+Shift+S…） ----------
// 遮罩里冻结的画面本来就带着菜单栏和 Dock，和 macOS 截出来一样。所以 MacGlass 什么都不改（不透明、不滑走，画面一点不动），
// 只是退到遮罩下面（取消置顶，不重绘），鼠标也不拦；遮罩期间不刷新系统信息，免得菜单栏/Dock 因为前台变了而动。
// 遮罩关掉后再回到最上层。
let overlayActive = false;
let overlayOffTimer = null;
const overlayLowered = [];
const overlayMouse = [];
function setScreenshotOverlay(on) {
  if (on) {
    clearTimeout(overlayOffTimer);
    overlayOffTimer = null;
    if (overlayActive) return;
    overlayActive = true;
    diag.log('overlay', 1);
    for (const w of Object.values(windows)) {
      if (!w || w.isDestroyed() || !w.isVisible() || w === windows.settings) continue;
      try {
        if (w.isAlwaysOnTop()) {
          w.setAlwaysOnTop(false);
          overlayLowered.push(w);
        }
        if (w !== windows.genie && !Object.keys(windows).some((k) => k.startsWith('genie2:') && windows[k] === w)) {
          w.setIgnoreMouseEvents(true);
          overlayMouse.push(w);
        }
      } catch { }
    }
    return;
  }
  if (!overlayActive || overlayOffTimer) return;
  overlayOffTimer = setTimeout(() => {
    overlayOffTimer = null;
    overlayActive = false;
    diag.log('overlay', 0);
    // 菜单栏最后恢复，保证它在 Dock 等上面
    const list = overlayLowered.splice(0);
    list.sort((x, y) => (isTopWin(x) ? 1 : 0) - (isTopWin(y) ? 1 : 0));
    for (const w of list) {
      if (w && !w.isDestroyed()) { try { w.setAlwaysOnTop(true, 'screen-saver'); } catch { } }
    }
    // 鼠标：平时就「穿透 + 转发」的透明窗口恢复成那样，其他（启动台、聚焦搜索…）恢复成正常接收
    const forwardWins = new Set([windows.top, windows.dock, windows.stageManager, windows.widgets]);
    for (const w of overlayMouse.splice(0)) {
      if (!w || w.isDestroyed()) continue;
      try {
        if (w === windows.widgets && widgetsEditing) w.setIgnoreMouseEvents(false);
        else if (forwardWins.has(w) || isTopWin(w)) {
          w.setIgnoreMouseEvents(true, { forward: true });
          if (w === windows.dock) dockIgnoring = true;
        } else w.setIgnoreMouseEvents(false);
      } catch { }
    }
  }, 80);
}

// ---------- 菜单栏白字 / 黑字：看每条菜单栏下面实际显示的桌面（纯色背景、幻灯片、聚焦、动态壁纸、「适应」留边都准） ----------
const barInk = new Map(); // 显示器 id -> { bright, sentTo }
let barLumaBusy = false;
async function measureBarLuma() {
  if (process.platform !== 'win32' || barLumaBusy || typeof screen.dipToScreenRect !== 'function') return;
  barLumaBusy = true;
  try {
    const prim = screen.getPrimaryDisplay();
    for (const d of screen.getAllDisplays()) {
      const win = d.id === prim.id ? windows.top : windows[SECOND_TOP + d.id];
      if (!win || win.isDestroyed()) continue;
      const b = screen.dipToScreenRect(null, d.bounds);
      const h = Math.max(8, Math.round(MENUBAR_H * (d.scaleFactor || 1)));
      const r = await win32.barLuma(b.x, b.y, b.width, h).catch(() => null);
      if (!r || typeof r.luma !== 'number') continue; // 被窗口挡住了 / 截不准：保持上一次
      const st = barInk.get(d.id) || { bright: null, sentTo: 0 };
      // 来回抖的边界留一点余量
      const bright = st.bright == null ? r.luma > 0.6 : st.bright ? r.luma > 0.54 : r.luma > 0.66;
      const wcId = win.webContents.id;
      if (bright !== st.bright || st.sentTo !== wcId) {
        if (st.bright != null && bright !== st.bright) diag.log('bar-ink', { d: d.id, luma: r.luma, frac: r.frac, bright });
        win.webContents.send('bar-luma', bright);
        st.sentTo = wcId;
      }
      st.bright = bright;
      barInk.set(d.id, st);
    }
  } catch { } finally { barLumaBusy = false; }
}

// ---------- 壁纸：启动台用它做模糊背景，菜单栏按它顶部的明暗决定白字还是黑字（和 macOS 一样） ----------
let wallpaperState = null; // { key, dataUrl, topLuma, luma }

// ---------- 动态壁纸（Wallpaper Engine、Lively…）：Windows 设置里的壁纸文件还是以前那张，
// 启动台、小组件库、调度中心的背景要跟着现在真正显示的壁纸走。它们的画面截不下来（DirectX 画的），
// 所以在桌面露出来的时候（前台是桌面、主屏上没有窗口挡着）截一张屏幕：截的那一下 MacGlass 自己的窗口不进截图。
// 换了壁纸（标识变了）就重新截；同一张壁纸 20 分钟有机会就更新一次（有的壁纸跟着时间变）。
const liveWallFile = () => path.join(app.getPath('userData'), 'live-wallpaper.jpg');
const liveWallMetaFile = () => path.join(app.getPath('userData'), 'live-wallpaper.json');
let liveWallId = '';
let liveSnapBusy = false;
let liveSnapLastTry = 0;
function liveWallMeta() {
  try { return JSON.parse(fs.readFileSync(liveWallMetaFile(), 'utf8')); } catch { return null; }
}
async function snapLiveWallpaper() {
  if (liveSnapBusy || !liveWallId || overlayActive) return false;
  const now = Date.now();
  if (now - liveSnapLastTry < 3000) return false;
  liveSnapLastTry = now;
  const si = lastSysInfoCache;
  if (!si || !/^(Progman|WorkerW)$/.test(si.fgClass || '')) return false;
  // 截图、压 JPEG 会占主进程两三百毫秒：用户正在操作（刚按了显示桌面、在点东西）时不截，等停手 2 秒以上
  try { if (require('electron').powerMonitor.getSystemIdleTime() < 2) { liveSnapLastTry = now - 2000; return false; } } catch { }
  const d = screen.getPrimaryDisplay();
  const sf = d.scaleFactor || 1;
  const pb = { l: Math.round(d.bounds.x * sf), t: Math.round(d.bounds.y * sf), r: Math.round((d.bounds.x + d.bounds.width) * sf), b: Math.round((d.bounds.y + d.bounds.height) * sf) };
  // 主屏上有没最小化的窗口挡着就不截（挡住一小块也不行，不然背景里会糊着一块窗口）
  const wins = await win32.listWindows().catch(() => null);
  if (!Array.isArray(wins)) return false;
  const open = wins.filter((w) => w && !w.isMinimized && w.hwnd);
  if (open.length) {
    const rects = await win32.windowRects(open.map((w) => w.hwnd)).catch(() => null);
    if (!Array.isArray(rects)) return false;
    const hit = rects.some((r) => {
      const q = (r && r.rect) || r || {};
      const l = Number(q.left), t = Number(q.top), rr = Number(q.right), bb = Number(q.bottom);
      if (![l, t, rr, bb].every(Number.isFinite) || rr - l < 8 || bb - t < 8) return false;
      return l < pb.r && rr > pb.l && t < pb.b && bb > pb.t;
    });
    if (hit) return false;
  }
  liveSnapBusy = true;
  const ours = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && w.isVisible());
  let r = null;
  try {
    // 我们自己的窗口先排除在截图外（大部分是分层窗口本来就截不进去，有的显卡设置下不是）
    ours.forEach((w) => { try { w.setContentProtection(true); } catch { } });
    await new Promise((res) => setTimeout(res, 180));
    // 在 bridge 进程里截、缩小、压 JPEG、判断是不是全黑全白：主进程不卡
    r = await win32.wallSnap(pb, 1600, liveWallFile()).catch(() => null);
  } finally {
    ours.forEach((w) => { try { if (!w.isDestroyed()) w.setContentProtection(false); } catch { } });
    liveSnapBusy = false;
  }
  if (!r || !r.ok) return false;
  try { await fs.promises.writeFile(liveWallMetaFile(), JSON.stringify({ id: liveWallId, at: Date.now() })); } catch { return false; }
  diag.log('live-wallpaper-snap', { id: liveWallId.slice(-80) });
  refreshWallpaper(true);
  return true;
}

let wallThumbSeq = 0;
async function refreshWallpaper(force = false) {
  try {
    let info = await win32.getWallpaperInfo();
    if (!info || !(info.path || info.solid)) return;
    liveWallId = info.live || '';
    if (liveWallId) {
      const m = liveWallMeta();
      const have = m && m.id === liveWallId && fs.existsSync(liveWallFile());
      if (!have || Date.now() - (m.at || 0) > 20 * 60 * 1000) snapLiveWallpaper();
      if (have) info = { path: liveWallFile(), mtime: String(m.at || 0) };
      // 动态壁纸还没截到：系统给的壁纸（常是被清空后的纯色 / 旧图）和屏幕上看到的不一样，先留着上一张，截到再换
      else if (wallpaperState) return;
      else if (m && fs.existsSync(liveWallFile())) info = { path: liveWallFile(), mtime: String(m.at || 0) };
    }
    const key = info.solid ? `solid|${info.solid}` : `${info.path}|${info.mtime}`;
    if (!force && wallpaperState && wallpaperState.key === key) return;
    // 图片壁纸：交给 bridge 解码、缩小、算明暗，主进程只读一张几十 KB 的小图（以前在这里同步解码整张大图，卡几百毫秒）
    if (!info.solid) {
      const d0 = screen.getPrimaryDisplay().size;
      const thumbFile = path.join(app.getPath('userData'), `wallpaper-thumb-${++wallThumbSeq % 4}.jpg`);
      const t = await win32.wallThumb(info.path, thumbFile, 720, d0.width, d0.height).catch(() => null);
      if (t && t.ok) {
        const jpg = await fs.promises.readFile(thumbFile).catch(() => null);
        fs.promises.unlink(thumbFile).catch(() => { });
        if (jpg && jpg.length) {
          if (!force && wallpaperState && wallpaperState.key === key) return; // 等的时候别处已经换好了
          if (!wallpaperState || wallpaperState.key !== key) for (const st of barInk.values()) st.sentTo = 0;
          const ambient = extractAmbientFromJpg(jpg);
          wallpaperState = { key, dataUrl: `data:image/jpeg;base64,${jpg.toString('base64')}`, width: t.width, height: t.height, topLuma: Number(t.topLuma) || 0, luma: Number(t.luma) || 0, ambient };
          broadcast('wallpaper-update', wallpaperState);
          return;
        }
      }
      // bridge 读不了的格式（webp 之类）：退回原来的办法
    }
    let img;
    if (info.solid) {
      // 纯色背景：拿颜色本身做一张小图（启动台、菜单的模糊底也用它）
      const [r, g, b] = String(info.solid).split(',').map((n) => Math.max(0, Math.min(255, Number(n) || 0)));
      const px = Buffer.alloc(16 * 9 * 4);
      for (let i = 0; i < px.length; i += 4) { px[i] = b; px[i + 1] = g; px[i + 2] = r; px[i + 3] = 255; }
      img = nativeImage.createFromBitmap(px, { width: 16, height: 9 });
    } else {
      const buf = fs.readFileSync(info.path);
      img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) img = nativeImage.createFromPath(info.path);
    }
    if (img.isEmpty()) return;
    // 换了壁纸：菜单栏下次量到亮度一定重新发（量不到时先用新壁纸算的）
    if (!wallpaperState || wallpaperState.key !== key) for (const st of barInk.values()) st.sentTo = 0;
    const size = img.getSize();
    const small = img.resize({ width: 720, quality: 'good' });
    // 明暗：按屏幕比例从中间裁（壁纸是「填充」方式铺的），顶部 4% 是菜单栏那一条
    const d = screen.getPrimaryDisplay().size;
    const tiny = img.resize({ width: 96, quality: 'good' });
    const ts = tiny.getSize();
    const bmp = tiny.toBitmap();
    const visH = Math.min(ts.height, Math.round(ts.width * d.height / d.width));
    const y0 = Math.max(0, Math.round((ts.height - visH) / 2));
    const lumaOf = (rows) => {
      let sum = 0;
      let n = 0;
      for (let y = rows[0]; y < rows[1]; y++) {
        for (let x = 0; x < ts.width; x++) {
          const i = (y * ts.width + x) * 4;
          sum += (0.2126 * bmp[i + 2] + 0.7152 * bmp[i + 1] + 0.0722 * bmp[i]) / 255;
          n++;
        }
      }
      return n ? sum / n : 0.3;
    };
    const topRows = Math.max(1, Math.round(visH * 0.04));
    const ambient = extractAmbientFromBitmap(bmp, ts.width, ts.height);
    wallpaperState = {
      key,
      dataUrl: `data:image/jpeg;base64,${small.toJPEG(82).toString('base64')}`,
      width: size.width,
      height: size.height,
      topLuma: lumaOf([y0, y0 + topRows]),
      luma: lumaOf([y0, y0 + visH]),
      ambient,
    };
    broadcast('wallpaper-update', wallpaperState);
  } catch { }
}

// ---------- Mac 键位（Alt 当 ⌘）：设置里可关 ----------
// MacGlass 自己的 Alt+L（启动台）、Alt+I（灵动岛）会挡住 ⌘L / ⌘I，开着 Mac 键位时让给应用
// 自检巡逻：各处发现「本该成立的规则不成立」并当场纠正时报到这里，记进诊断日志（同一种 10 秒内只记一次）。
// 看日志里哪一种最多，就知道哪里还有没修到根上的问题
const selfHealSeen = new Map();
function selfHeal(what, extra) {
  what = String(what || '').slice(0, 80);
  if (!what) return;
  const now = Date.now();
  const last = selfHealSeen.get(what) || 0;
  selfHealSeen.set(what, now);
  if (now - last < 10000) return;
  try { diag.log('selfheal', extra ? { what, ...extra } : { what }); } catch { }
}
function onMacKey(action) {
  if (/^selfheal:/.test(action)) { selfHeal(action.slice(9)); return; }
  if (/^switcher-/.test(action)) { onSwitcherKey(action); return; }
  // ⌘H：键盘钩子收起前台应用前先报上来，这些窗口是「隐藏」，不播最小化动画、不进程序坞右边
  if (action === 'start-menu') { toggleStartMenu('key'); return; } // 单按 Win（键盘钩子拦下来交给这里）
  if (action === 'show-desktop') { toggleShowDesktop(); return; } // Win+D（键盘钩子拦下来交给这里）
  if (/^hiding:/.test(action)) { action.slice(7).split(',').filter(Boolean).forEach((h) => { markClosedToBackground(h); hiddenByUser.add(h); }); return; }
  if (action === 'logout') {
    if (windows.top && !windows.top.isDestroyed()) {
      windows.top.webContents.send('open-power-dialog', 'logout');
      windows.top.focus();
    }
  } else if (action === 'mission-control' || action === 'app-expose') {
    const mode = action === 'app-expose' ? 'app' : 'all';
    if (typeof toggleMissionControl === 'function') toggleMissionControl(mode);
    else win32.missionControl();
  }
}
function syncMacKeyboard() {
  const on = !store || store.getState().settings.macKeyboard !== false;
  if (on) win32.startMacKeys(onMacKey);
  else win32.stopMacKeys();
  // 全局快捷键统一由 syncDesktopShortcuts 注册；Mac 键位钩子遇到已被 Electron 占用的 Alt 组合会原样放行
}

// ───────────── 可自定义全局快捷键 ─────────────
let registeredDesktopShortcuts = []; // [{ id, accel, pauseInGame }]
let gameShortcutsPaused = false;

function shortcutActionFor(id) {
  switch (id) {
    case 'spotlight': return () => toggleSpotlight();
    case 'launchpad':
    case 'launchpadAlt': return () => toggleLaunchpad();
    case 'missionControl':
    case 'missionControlAlt': return () => toggleMissionControl('all');
    case 'switcher': return () => toggleSwitcher();
    case 'tileLeft': return () => { if (lastSysInfoCache && lastSysInfoCache.foregroundHwnd) win32.tileWindow(lastSysInfoCache.foregroundHwnd, 'left'); };
    case 'tileRight': return () => { if (lastSysInfoCache && lastSysInfoCache.foregroundHwnd) win32.tileWindow(lastSysInfoCache.foregroundHwnd, 'right'); };
    case 'tileCenter': return () => { if (lastSysInfoCache && lastSysInfoCache.foregroundHwnd) win32.tileWindow(lastSysInfoCache.foregroundHwnd, 'center'); };
    case 'island': return () => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send('toggle-island'); };
    case 'stageManager': return () => {
      const next = !(store.getState().settings && store.getState().settings.stageManagerEnabled);
      store.updateSettings({ stageManagerEnabled: next });
      syncOptionalOverlays();
      broadcast('state-update', store.getState());
    };
    case 'controlCenter': return () => toggleControlCenter();
    case 'notifCenter': return () => { if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send('toggle-notif'); };
    case 'forceQuit': return () => toggleForceQuit();
    case 'toggleTaskbar': return async () => {
      const next = !(store.getState().settings && store.getState().settings.hideWindowsTaskbar);
      store.updateSettings({ hideWindowsTaskbar: next });
      await slideTaskbar(next ? 'out' : 'in', () => applyTaskbarAndWorkArea());
      updateTrayMenu();
      broadcast('state-update', store.getState());
    };
    default: return null;
  }
}

function syncDesktopShortcuts() {
  for (const s of registeredDesktopShortcuts) {
    try { globalShortcut.unregister(s.accel); } catch { }
  }
  registeredDesktopShortcuts = [];

  const resolved = shortcutSvc.mergeShortcuts(store ? store.getState().settings.customShortcuts : {});
  const used = new Set();
  for (const def of shortcutSvc.SHORTCUT_DEFS) {
    const accel = shortcutSvc.normalizeAccel(resolved[def.id] || '');
    if (!accel || used.has(accel)) continue;
    const fn = shortcutActionFor(def.id);
    if (!fn) continue;
    let ok = false;
    try { ok = Boolean(globalShortcut.register(accel, fn)); } catch { ok = false; }
    if (!ok) {
      try { diag.log('shortcut-register-fail', { id: def.id, accel }); } catch { }
      continue;
    }
    used.add(accel);
    registeredDesktopShortcuts.push({
      id: def.id,
      accel,
      pauseInGame: def.pauseInGame !== false,
    });
  }

  // macOS 物理键位备用：⌥⌘⎋ 强制退出、⇧⌘Q 退出登录（不被设置页改；系统占用时注册失败无所谓）
  try { globalShortcut.register('Super+Alt+Escape', () => toggleForceQuit()); } catch { }
  try {
    globalShortcut.register('Shift+Super+Q', () => {
      if (windows.top && !windows.top.isDestroyed()) {
        windows.top.webContents.send('open-power-dialog', 'logout');
        windows.top.focus();
      }
    });
  } catch { }

  global.__syncGameGlobalShortcuts = (inGame) => {
    const wantPause = Boolean(inGame);
    if (wantPause === gameShortcutsPaused) return;
    gameShortcutsPaused = wantPause;
    if (wantPause) {
      for (const s of registeredDesktopShortcuts) {
        if (s.pauseInGame) { try { globalShortcut.unregister(s.accel); } catch { } }
      }
    } else {
      for (const s of registeredDesktopShortcuts) {
        if (!s.pauseInGame) continue;
        const fn = shortcutActionFor(s.id);
        if (!fn) continue;
        try { globalShortcut.register(s.accel, fn); } catch { }
      }
    }
  };

  if (gameShortcutsPaused) {
    for (const s of registeredDesktopShortcuts) {
      if (s.pauseInGame) { try { globalShortcut.unregister(s.accel); } catch { } }
    }
  }
}

function writeCustomShortcuts(custom) {
  store.state.settings.customShortcuts = custom && typeof custom === 'object' ? custom : {};
  store.save();
  syncDesktopShortcuts();
  updateTrayMenu();
  broadcast('state-update', store.getState());
}

async function applyShortcutChange(id, accelRaw) {
  id = String(id || '');
  if (!shortcutSvc.DEFAULT_SHORTCUTS[id]) return { ok: false, error: 'unknown' };
  const custom = { ...(store.getState().settings.customShortcuts || {}) };
  if (accelRaw === '' || accelRaw == null) {
    custom[id] = '';
  } else {
    const accel = shortcutSvc.normalizeAccel(accelRaw);
    if (!accel) return { ok: false, error: 'invalid' };
    const resolved = shortcutSvc.mergeShortcuts(custom);
    resolved[id] = accel;
    const conflict = shortcutSvc.findConflict(resolved, id, accel);
    if (conflict) return { ok: false, error: 'conflict', conflict };
    if (shortcutSvc.isDefaultShortcut(id, accel)) delete custom[id];
    else custom[id] = accel;
  }
  writeCustomShortcuts(custom);
  return { ok: true, shortcuts: shortcutSvc.mergeShortcuts(custom) };
}

// 手动发送诊断时：连拍几张主屏最上面（菜单栏）和最下面（Dock）那一条，看抖动/错位用。只截这两条，不截中间的内容
async function captureStrips(frames = 8, gapMs = 150) {
  const d = screen.getPrimaryDisplay();
  const sf = d.scaleFactor || 1;
  const W = Math.round(d.bounds.width * sf);
  const H = Math.round(d.bounds.height * sf);
  const topH = Math.round(90 * sf);
  const botH = Math.round(160 * sf);
  const out = [];
  for (let i = 0; i < frames; i++) {
    try {
      const t = Date.now();
      const srcs = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: W, height: H } });
      const src = srcs.find((s) => String(s.display_id) === String(d.id)) || srcs[0];
      if (!src) break;
      const img = src.thumbnail;
      const sz = img.getSize();
      const k = sz.height / H || 1;
      const top = img.crop({ x: 0, y: 0, width: sz.width, height: Math.round(topH * k) }).resize({ width: Math.min(1600, sz.width) });
      const bot = img.crop({ x: 0, y: sz.height - Math.round(botH * k), width: sz.width, height: Math.round(botH * k) }).resize({ width: Math.min(1600, sz.width) });
      out.push({ t, top: top.toJPEG(70).toString('base64'), bottom: bot.toJPEG(70).toString('base64') });
    } catch (e) {
      out.push({ error: String(e && e.message) });
      break;
    }
    await new Promise((r) => setTimeout(r, gapMs));
  }
  return out;
}

// 诊断上报要用的取数函数
function diagCtx() {
  return {
    version: app.getVersion(),
    screen,
    settings: () => (store ? store.getState().settings : {}),
    apps: () => cachedInstalledApps,
    windows: () => (typeof mcWindowCache !== 'undefined' && mcWindowCache.length ? mcWindowCache : []),
    sysInfo: () => (lastSysInfoCache ? { ...lastSysInfoCache } : null),
    trayIcons: () => (win32.getTrayIcons ? win32.getTrayIcons() : []),
    runBridge: win32.runBridge,
  };
}

// 睡眠 / 重启 / 关机 / 退出登录：先把任务栏还原
async function runSystemPower(action) {
  if (!['sleep', 'restart', 'shutdown', 'logout'].includes(action)) return { ok: false };
  if (action !== 'sleep') {
    try { await win32.setTaskbarVisible(true, getPrimaryScale()); } catch { }
  }
  return win32.systemPower(action);
}

// ───────────── 菜单栏的真托盘图标（win32-bridge.exe tray-host） ─────────────
// 菜单栏窗口里的坐标（DIP）→ 屏幕物理像素
// 托盘菜单开在哪条菜单栏上（副屏点的托盘图标，菜单就画在副屏的菜单栏里）；各条菜单栏报来的图标位置
let trayTop = null;
const trayRectsBy = new WeakMap(); // 拔掉显示器后，销毁的菜单栏窗口不会被这里留在内存里
function trayTopWin() {
  return trayTop && !trayTop.isDestroyed() ? trayTop : windows.top;
}
// 告诉 tray-host 图标在哪（菜单开着时点了哪个图标靠它判断）：用正在用托盘的那条菜单栏
function pushTrayRects() {
  const tw = trayTopWin();
  const rects = trayRectsBy.get(tw);
  if (!rects || !win32.trayRects) return;
  const out = {};
  for (const [id, r] of Object.entries(rects)) {
    if (!Array.isArray(r) || r.length < 4) continue;
    const a = topClientToPhysical(r[0], r[1], tw);
    const b = topClientToPhysical(r[2], r[3], tw);
    if (a && b) out[id] = [a.x, a.y, b.x, b.y];
  }
  win32.trayRects(out);
}

function topClientToPhysical(clientX, clientY, win) {
  const top = win || windows.top;
  if (!top || top.isDestroyed()) return null;
  const wb = top.getBounds();
  const dip = { x: Math.round(wb.x + (Number(clientX) || 0)), y: Math.round(wb.y + (Number(clientY) || 0)) };
  try {
    if (typeof screen.dipToScreenPoint === 'function') return screen.dipToScreenPoint(dip);
  } catch { }
  const d = screen.getDisplayNearestPoint(dip);
  const sf = d.scaleFactor || 1;
  return { x: Math.round(d.bounds.x + (dip.x - d.bounds.x) * sf), y: Math.round(d.bounds.y + (dip.y - d.bounds.y) * sf) };
}

// 托盘图标 → 老的「后台应用」格式（Dock 运行点、强制退出列表用），同一进程只留一个
let lastTrayAppsKey = '';
const trayGenieActiveUntil = new Map();
function safeAppDir(p) {
  const s = String(p || '').replace(/\//g, '\\').toLowerCase();
  const i = s.lastIndexOf('\\');
  if (i <= 0) return '';
  const d = s.slice(0, i + 1);
  if (d.split('\\').filter(Boolean).length < 3) return '';
  if (/^[a-z]:\\windows\\/.test(d)) return '';
  if (/^[a-z]:\\program files( \(x86\))?\\(common files\\|windowsapps\\)?$/.test(d)) return '';
  return d;
}
function markTrayGenieActive(proc, exePath) {
  const until = Date.now() + 900;
  if (proc) trayGenieActiveUntil.set(`p:${proc}`, until);
  const d = safeAppDir(exePath);
  if (d) trayGenieActiveUntil.set(`d:${d}`, until);
}
function isTrayGenieActive(proc, exePath) {
  const now = Date.now();
  if (proc && (trayGenieActiveUntil.get(`p:${proc}`) || 0) > now) return true;
  const d = safeAppDir(exePath);
  if (d && (trayGenieActiveUntil.get(`d:${d}`) || 0) > now) return true;
  return false;
}
// 查找托盘图标对应的真实窗口（支持主进程名、exe 路径、同目录辅助托盘进程如 douyin_tray -> douyin）
function findAppWindowForTray(proc, exePath, wantMinimized) {
  const cache = Array.isArray(mcWindowCache) ? mcWindowCache : [];
  const exeLow = String(exePath || '').toLowerCase();
  const dir = safeAppDir(exePath);
  const pk = procKey(proc);
  const matches = cache.filter((w) => {
    if (!w) return false;
    const isMin = windowMinimized.has(String(w.hwnd)) ? windowMinimized.get(String(w.hwnd)) : Boolean(w.isMinimized);
    if (wantMinimized ? !isMin : isMin) return false;
    if (exeLow && String(w.exePath || '').toLowerCase() === exeLow) return true;
    if (pk && procKey(w.processName) === pk) return true;
    if (dir) {
      const wd = safeAppDir(w.exePath);
      if (wd && (wd === dir || wd.startsWith(dir) || dir.startsWith(wd))) return true;
    }
    return false;
  });
  return matches[0] || null;
}
function isGoodTrayMeta(v) {
  if (!v || !v.path || !v.rect) return false;
  if (!onSomeDisplay(v.rect)) return false;
  if ((v.rect.right - v.rect.left) < 240 || (v.rect.bottom - v.rect.top) < 180) return false;
  try { return fs.existsSync(v.path); } catch { return false; }
}
function findTrayWinMeta(proc, exePath) {
  loadTrayWinMeta();
  const pk = procKey(proc);
  // 1) 精确进程名命中且截图文件真实存活、在屏幕内、尺寸为正常主窗口
  if (pk && trayWinMeta.has(pk)) {
    const direct = trayWinMeta.get(pk);
    if (isGoodTrayMeta(direct)) return direct;
  }
  // 2) 同安装目录匹配（支持 douyin_tray -> douyin、lghub_system_tray -> lghub 等独立托盘进程）
  const dir = safeAppDir(exePath);
  if (dir) {
    let best = null;
    for (const v of trayWinMeta.values()) {
      if (!isGoodTrayMeta(v) || !v.exePath) continue;
      const vd = safeAppDir(v.exePath);
      if (vd && (vd === dir || vd.startsWith(dir) || dir.startsWith(vd))) {
        if (!best || (v.t || 0) > (best.t || 0)) best = v;
      }
    }
    if (best) return best;
  }
  // 3) 剥离 _tray / _system_tray / 64 / 32 等后缀匹配主程序快照（如 douyin_tray -> douyin、steam -> steamwebhelper、wallpaper64 -> wallpaperui）
  const base = pk.replace(/(?:[_\-.]?(?:system[_\-.]?tray|tray|helper|agent|daemon|launcher|service)|(?:64|32))$/i, '');
  if (base.length >= 4) {
    let best = null;
    for (const [k, v] of trayWinMeta.entries()) {
      if (!isGoodTrayMeta(v)) continue;
      if (k === base || k.startsWith(base)) {
        if (!best || (v.t || 0) > (best.t || 0)) best = v;
      }
    }
    if (best) return best;
  }
  return null;
}
// 左键点菜单栏右上角的应用图标：这个应用有窗口收在托盘 / 最小化着，而且有它的快照 → 用神奇效果从图标展开
function trayExpandPlan(id, clientX, clientLeft, topWin) {
  try {
    const icons = win32.trayHostActive() ? win32.getTrayIcons() : null;
    const ic = Array.isArray(icons) ? icons.find((i) => i && i.id === id) : null;
    if (!ic) return null;
    const proc = procKey(ic.processName);
    const meta = findTrayWinMeta(proc, ic.exePath);
    if (!meta || !meta.path || !meta.rect || !fs.existsSync(meta.path)) return null;
    // 托盘程序藏在屏幕外的小窗口（罗技、UU 在 -25600）被记成了「窗口」：不能拿来播展开动画
    if (!onSomeDisplay(meta.rect)) return null;
    // 窗口现在就开着（没最小化）：应用自己会把它提到前面，不需要展开
    const visibleLive = findAppWindowForTray(proc, ic.exePath, false);
    if (visibleLive) return null;
    // 最小化着的：我们自己还原（应用对「窗口最小化时点托盘图标」的处理五花八门，QQ 音乐会把它藏起来）
    const minLive = findAppWindowForTray(proc, ic.exePath, true);
    if (minLive) return { imgPath: meta.path, rect: meta.rect, key: String(minLive.hwnd), restoreHwnd: String(minLive.hwnd) };
    return { imgPath: meta.path, rect: meta.rect, key: meta.hwnd };
  } catch {
    return null;
  }
}

function normalizeTrayIcons(icons) {
  if (!Array.isArray(icons)) return icons;
  return icons.map((ic) => {
    if (!ic) return ic;
    const cleanName = appDisplayName(ic.appName, ic.processName, ic.exePath);
    return cleanName && cleanName !== ic.appName ? { ...ic, appName: cleanName } : ic;
  });
}

function trayIconsToApps(icons) {
  const seen = new Set();
  const out = [];
  for (const ic of icons || []) {
    if (!ic || ic.hidden) continue;
    const key = String(ic.processName || '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: ic.id || '',
      pid: ic.pid, processName: ic.processName, name: appDisplayName(ic.appName, ic.processName, ic.exePath), exePath: ic.exePath || '',
      hwnd: ic.hwnd, iconPath: '', iconDataUrl: ic.png || '', isKnown: true,
    });
  }
  return out;
}

function syncTrayHostBounds() {
  try {
    const d = screen.getPrimaryDisplay();
    const a = topClientToPhysical(0, 0) || { x: d.bounds.x, y: d.bounds.y };
    const sf = d.scaleFactor || 1;
    win32.trayBounds(a.x, a.y, a.x + Math.round(d.bounds.width * sf), a.y + Math.round(MENUBAR_H * sf));
  } catch { }
}

// 屏幕物理像素 → 菜单栏窗口里的坐标（DIP）
function physicalToTopClient(x, y, win) {
  const top = win || windows.top;
  if (!top || top.isDestroyed()) return null;
  let dip = null;
  try {
    if (typeof screen.screenToDipPoint === 'function') dip = screen.screenToDipPoint({ x: Math.round(x), y: Math.round(y) });
  } catch { }
  if (!dip) {
    const sf = getPrimaryScale();
    dip = { x: x / sf, y: y / sf };
  }
  const wb = top.getBounds();
  return { x: dip.x - wb.x, y: dip.y - wb.y };
}

// tray-host 的菜单/弹窗事件：把物理像素矩形换成菜单栏窗口坐标再交给菜单栏
function forwardTrayMenuEvent(msg) {
  // 每次托盘菜单会话的结果写进诊断日志（弹窗类名、读法、读到几项、选择方式、失败原因）
  if (msg && msg.event === 'diag') {
    try { diag.log(msg.type || 'tray-session', msg); } catch { }
    return;
  }
  // 窗口闪任务栏按钮（微信 / QQ / 飞书等来新消息）：交给灵动岛的消息提醒
  if (msg && (msg.event === 'flash' || msg.event === 'shellhook')) {
    if (windows.top && !windows.top.isDestroyed()) windows.top.webContents.send('hub-flash', msg);
    return;
  }
  const tw = trayTopWin();
  if (!tw || tw.isDestroyed()) return;
  const conv = (r) => {
    if (!Array.isArray(r) || r.length < 4) return null;
    const a = physicalToTopClient(r[0], r[1], tw);
    const b = physicalToTopClient(r[2], r[3], tw);
    return a && b ? [a.x, a.y, b.x, b.y] : null;
  };
  const out = { ...msg };
  if (msg.rect) out.rect = conv(msg.rect);
  if (Array.isArray(msg.items) && msg.items.some((it) => it && it.rect)) out.items = msg.items.map((it) => ({ ...it, rect: conv(it.rect) }));
  if (typeof msg.x === 'number' && typeof msg.y === 'number') {
    const p = physicalToTopClient(msg.x, msg.y, tw);
    if (p) { out.x = p.x; out.y = p.y; }
  }
  tw.webContents.send('tray-menu-event', out);
}

let trayPowerBound = false;
function startMenubarTrayHost() {
  if (!win32.startTrayHost) return;
  if (win32.setTrayHostEventHandler) win32.setTrayHostEventHandler(forwardTrayMenuEvent);
  win32.startTrayHost((rawIcons) => {
    diag.count('tray-icons-event');
    const icons = normalizeTrayIcons(rawIcons);
    for (const w of allTops()) w.webContents.send('tray-icons', icons);
    if (icons) {
      const apps = trayIconsToApps(icons);
      const key = apps.map((a) => `${a.pid}:${a.processName}:${a.name}:${(a.iconDataUrl || '').length}`).join('|');
      if (key !== lastTrayAppsKey) {
        lastTrayAppsKey = key;
        broadcast('tray-apps-update', apps);
      }
    }
  });
  syncTrayHostBounds();
  if (!trayPowerBound) {
    trayPowerBound = true;
    screen.on('display-metrics-changed', (_e, _d, changed) => {
      if (Array.isArray(changed) && changed.length && changed.every((c) => c === 'workArea')) return;
      syncTrayHostBounds();
    });
    // 睡眠唤醒或解锁后，资源管理器常把自己的 Shell_TrayWnd 提回最上层，主动夺回并补发一次 TaskbarCreated 防止托盘漏显
    try {
      const pm = require('electron').powerMonitor;
      if (pm && typeof pm.on === 'function') {
        const resync = () => setTimeout(() => { try { if (!isQuitting && win32.trayRebroadcast) win32.trayRebroadcast(); } catch { } }, 1200);
        pm.on('resume', resync);
        pm.on('unlock-screen', resync);
      }
    } catch { }
  }
}

async function quitCleanly(opts = {}) {
  if (isQuitting) return;
  isQuitting = true;
  const qt0 = Date.now();
  const qstep = (k) => { try { diag.log('quit-step', { k, ms: Date.now() - qt0 }); } catch { } };
  if (opts.relaunch) {
    // 更新后重开：先登记重开，再给收尾最多 8 秒，卡在哪一步都强制退出（以前会一直停在「正在更新」）
    const args = process.argv.slice(1).filter((a) => a !== '--mg-after-update');
    app.relaunch({ args: [...args, '--mg-after-update'] });
    setTimeout(() => app.exit(0), 8000);
  }
  // 菜单栏和程序坞先滑出屏幕（和启动时滑进来对称），放完再收尾
  for (const w of [...allTops(), windows.dock]) {
    if (w && !w.isDestroyed()) { try { w.webContents.send('shell-exit'); } catch { } }
  }
  await new Promise((r) => setTimeout(r, 360));
  qstep('slid');
  win32.stopQuickLookDaemon();
  win32.stopDesktopMouse();
  // 台前调度收到左边的窗口先还原，不然退出后它们一直是最小化
  if (stage.apps.length) { try { await withTimeout(stageRestoreAll(), 3000, '还原台前调度'); } catch { } }
  // 推到两边的窗口先还原，不然退出后它们停在屏幕外
  if (desktopRevealed) { desktopRevealed = false; try { await withTimeout(win32.revealDesktop('off'), 3000, '还原窗口'); } catch { } }
  if (barShift) { const b = barShift; barShift = null; try { await withTimeout(win32.shiftWindow(b.hwnd, -b.dy, 0), 1500, '窗口回位'); } catch { } }
  if (perfSvc) { try { await withTimeout(perfSvc.shutdown(), 2500, '恢复电源计划'); } catch { } }
  try { await withTimeout(syncMacCursors(true), 2000, '恢复系统鼠标指针'); } catch { }
  qstep('restored');
  // 任务栏要滑上来：盖板窗口现在就开始建（菜单栏、程序坞已经滑走，窗口也都回位了，底下露出来的就是最后的样子）
  const tbWasHidden = Boolean(store && (store.getState().settings || {}).hideWindowsTaskbar);
  const tbPre = tbWasHidden ? tbPreopen() : null;
  win32.stopSmtcReader();
  win32.stopBridgeServers();
  win32.stopMacKeys();
  if (genie) genie.shutdown();
  // 托盘宿主占着一个 Shell_TrayWnd 窗口，先停掉再恢复任务栏
  try { await withTimeout(win32.stopTrayHost(), 3000, '停止托盘'); } catch { }
  qstep('trayhost');
  // 关掉的 Windows 通知弹窗原样还回去
  // 和恢复任务栏同时进行（要将近一秒，以前排在前面，程序坞滑走以后底下空着好几秒任务栏才上来）
  const notifsDone = winNotifs ? withTimeout(winNotifs.shutdown(), 6000, '恢复通知弹窗').catch(() => { }) : null;
  // 程序坞 / 副屏菜单栏登记的应用栏先注销，再恢复任务栏
  try { await withTimeout(applyDockWorkAreas(true), 4000, '注销应用栏'); } catch { }
  qstep('appbars');
  try {
    // 任务栏从下面滑上来（菜单栏、程序坞刚滑走，对称）
    const show = () => win32.setTaskbarVisible(true, getPrimaryScale());
    await withTimeout(tbWasHidden ? slideTaskbar('in', show, tbPre) : show(), 7000, '恢复任务栏');
  } catch {
    // ignore
  }
  if (tbPre) tbPre.then((p) => { if (p) { tbCoversClose(p.covers.filter((c) => c.win && !c.win.isDestroyed() && !c.win.isVisible())); try { if (p.guard) p.guard.kill(); } catch { } } }).catch(() => { });
  if (notifsDone) await notifsDone;
  qstep('notifs');
  if (httpServer) {
    try { httpServer.close(); } catch { }
  }
  if (opts.relaunch) {
    // 有窗口拦着 close 的话 app.quit 会卡住，更新时直接退出
    setTimeout(() => app.exit(0), 1500);
  }
  qstep('taskbar');
  app.quit();
}

app.on('second-instance', () => {
  toggleSpotlight();
});

// 卡顿记录：主进程被堵住超过 300ms、某个界面没响应 / 崩了，都记下来（diag-live.log 里能直接看到）
// 聚焦搜索的本地文件列表：异步扫，同一时间只扫一遍
let localFilesScan = null;
function refreshLocalFiles() {
  if (!localFilesScan) {
    localFilesScan = Promise.resolve(win32.scanLocalFiles()).then((r) => { if (Array.isArray(r)) cachedLocalFiles = r; return cachedLocalFiles; }, () => cachedLocalFiles)
      .finally(() => { localFilesScan = null; });
  }
  return localFilesScan;
}

function startStallWatch() {
  try { diag.setLiveFile(path.join(app.getPath('userData'), 'diag-live.log')); } catch { }
  // 生产级异常兜底：隔离偶发系统 API / 文件锁 / IPC 异步异常，杜绝向用户弹 Electron 报错窗或静默闪退
  process.on('uncaughtException', (err) => {
    try { diag.log('uncaught-exception', { msg: err && err.message ? err.message : String(err), stack: String((err && err.stack) || '').slice(0, 400) }); } catch { }
  });
  process.on('unhandledRejection', (reason) => {
    try { diag.log('unhandled-rejection', { msg: reason && reason.message ? reason.message : String(reason) }); } catch { }
  });
  let last = Date.now();
  setInterval(() => {
    const now = Date.now();
    const lag = now - last - 100;
    last = now;
    if (lag > 300) diag.log('main-stall', lag);
  }, 100);
  const nameOf = (wc) => { for (const [k, w] of Object.entries(windows)) { try { if (w && !w.isDestroyed() && w.webContents === wc) return k; } catch { } } return '?'; };
  // 程序坞 / 菜单栏卡住：停掉给任务栏守护进程的心跳，8 秒后它先把系统任务栏还回来（不然桌面上什么都点不了）
  const stuckWins = new Set();
  try { win32.setWatchdogHealth(() => stuckWins.size === 0); } catch { }
  app.on('browser-window-created', (_, w) => {
    const id = w.id;
    w.on('unresponsive', () => {
      const n = nameOf(w.webContents);
      diag.log('win-unresponsive', n);
      if (n === 'dock' || n === 'top') stuckWins.add(id);
    });
    w.on('responsive', () => { stuckWins.delete(id); diag.log('win-responsive', nameOf(w.webContents)); });
    w.on('closed', () => stuckWins.delete(id));
  });
  // 页面进程没了（显卡驱动重置、远程控制软件崩溃、杀毒软件误杀、内存不够……）：自己把那个页面重新加载回来并回灌最新状态
  const goneAt = new Map();
  app.on('render-process-gone', (_, wc, d) => {
    diag.log('render-gone', { w: nameOf(wc), reason: d && d.reason });
    if (isQuitting || !wc || wc.isDestroyed()) return;
    const id = wc.id;
    const now = Date.now();
    const hist = (goneAt.get(id) || []).filter((t) => now - t < 60000);
    hist.push(now);
    goneAt.set(id, hist);
    if (hist.length > 4) { diag.log('render-gone-giveup', { w: nameOf(wc) }); return; } // 一分钟里反复崩：别死循环
    setTimeout(() => {
      try {
        if (isQuitting || wc.isDestroyed()) return;
        resetRendererState(wc);
        wc.reload();
        setTimeout(() => { try { if (!isQuitting && !wc.isDestroyed() && store) wc.send('state-update', store.getState()); } catch { } }, 700);
        diag.log('render-reload', { w: nameOf(wc) });
      } catch { }
    }, 400 + hist.length * 600);
  });
  app.on('child-process-gone', (_, d) => diag.log('child-gone', { type: d && d.type, reason: d && d.reason }));
}

app.on('child-process-gone', (_, d) => { if (d && d.type === 'GPU') setTimeout(checkGpu, 1500); });

app.whenReady().then(async () => {
  // 游戏名单：启动 20 秒后读一次（别和开机抢），之后每 30 分钟刷新（新装的游戏）
  setTimeout(refreshGameExePaths, 20000);
  setInterval(refreshGameExePaths, 30 * 60 * 1000);
  setTimeout(checkGpu, 4000);
  setTimeout(refreshShortcutIcons, 15000);
  startStallWatch();
  store = new LocalStore();
  store.ensureDockScenes();
  iconPacks = new IconPackService(app.getPath('userData'), __dirname);
  // 圆角磁贴图标包功能已删掉（2026-12-07 用户要求）：只留程序坞右键「更换图标…」的单应用自定义图标
  iconPacks.setCustomMap(store.getState().customIcons || {});
  ensureTaskbarRecoveryCmd();
  setTimeout(() => { syncMacCursors().catch(() => { }); }, 1600);
  updater.cleanupOldFiles();
  genie = createGenieController({
    getWindows: () => windows,
    screen,
    win32,
    store,
    getScale: getPrimaryScale,
    refreshWindowList: () => refreshWindowList(),
    onMinimized: (hwnd) => { markDockMin(hwnd); windowMinimized.set(String(hwnd), true); },
  });
  perfSvc = createPerfService({
    app,
    win32,
    store,
    diag,
    onChange: (snap) => {
      try {
        if (windows.controlCenter && !windows.controlCenter.isDestroyed()) windows.controlCenter.webContents.send('perf-update', snap);
        if (windows.settings && !windows.settings.isDestroyed()) windows.settings.webContents.send('perf-update', snap);
      } catch { }
    },
  });
  setTimeout(() => { if (perfSvc) perfSvc.init().catch(() => { }); }, 2200);
  registerIpc();
  // 为历史上固定进程序坞但缺少 processMatch（或含空格如 google chrome）的快捷方式自动补全真实 exe 进程名
  try {
    const pinned = (store.getState().pinnedApps || []);
    for (const a of pinned) {
      if (!a || (a.processMatch && !/\s/.test(a.processMatch)) || !a.target || a.target.startsWith('__') || a.id === 'finder' || a.id === 'settings') continue;
      const exe = exeForLogin(a.target);
      if (exe) store.updatePinnedApp(a.id, { processMatch: path.basename(exe, '.exe').toLowerCase() });
    }
  } catch { }
  createTopWindow();
  setTimeout(syncSecondaryTops, 1500);
  createDockWindow();
  setTimeout(() => { try { if (!windows.desktopMenu || windows.desktopMenu.isDestroyed()) createDesktopMenuWindow(); } catch { } }, 2500);
  setTimeout(() => {
    try { if (win32.warmBridgeServers) win32.warmBridgeServers(); } catch { }
    try { if (win32.startLiveThumbHost) win32.startLiveThumbHost(onLiveThumbEvent); } catch { }
  }, 3000);
  createControlCenterWindow();
  createSpotlightWindow();
  createStartMenuWindow();
  createLaunchpadWindow();
  createMissionControlWindow();
  createQuickLookWindow();
  createStageManagerWindow();
  createWidgetsWindow();
  createSwitcherWindow();
  createForceQuitWindow();
  createGenieWindow();
  createSettingsWindow();
  createTray();
  startLocalNotifyServer();
  startWinNotifications();
  startBackgroundPollers();
  syncQuickLookDaemon();
  syncDesktopMouse();
  // 上次推开窗口后 MacGlass 没正常退出（崩溃、强制结束）：把窗口还回原位
  win32.revealDesktop('off').catch(() => { });
  syncOptionalOverlays();
  genie.syncSystemAnimation();

  // 可自定义全局快捷键（全屏游戏期间自动释放 pauseInGame 的热键；设置页可改）
  syncDesktopShortcuts();
  syncMacKeyboard();

  captureNativeTaskbarInsets();
  win32.cleanupTempCaches();
  setInterval(() => win32.cleanupTempCaches(), 3 * 3600 * 1000);

  if (store.getState().settings.hideWindowsTaskbar) {
    await slideTaskbar('out', () => applyTaskbarAndWorkArea());
    updateTrayMenu();
  }

  let displayMetricsTimer = null;
  screen.on('display-metrics-changed', (_e, d, changed) => {
    try { diag.log('display-metrics', { id: d.id, changed, wa: d.workArea }); } catch { }
    // 只是工作区变了（资源管理器改回它自己的、或者我们刚设的）：窗口位置不用动，也绝不能再去设工作区——
    // 以前这里会重设工作区 → 资源管理器改回去 → 又触发这里，一秒一次死循环，菜单栏和 Dock 一直抖
    // 但工作区一变，Windows 会把菜单栏往下推、Dock 往上推：只把它俩贴回屏幕边（不碰工作区，不会循环）
    if (Array.isArray(changed) && changed.length && changed.every((c) => c === 'workArea')) {
      pinTopAndDockToEdges();
      setTimeout(() => pinTopAndDockToEdges(), 250);
      // 工作区一变资源管理器会重设图标的排列范围（顶边回到 0）、可能把图标往上挪到菜单栏下面：马上放回去，不等 4 秒一次的检查
      // 按记下的位置放回（force：不算「和别人抢位置」，也不会把挤乱的位置记下来）
      for (const ms of [120, 600]) setTimeout(() => tidyDesktopIcons(true), ms);
      // 资源管理器把任务栏那条又占回来了：马上看一眼（以前等 2 秒一次的轮询，最大化窗口底下先露一条缝）。里面限了频率，不会来回抢
      setTimeout(() => { try { checkWorkAreaDrift(); } catch { } }, 300);
      return;
    }
    // 防抖 260ms：独占全屏游戏启动时常在 100~300ms 内瞬切 640×480 等临时模式，避免同步重排全部窗口导致 600ms+ 卡顿或把游戏切出全屏
    clearTimeout(displayMetricsTimer);
    displayMetricsTimer = setTimeout(() => {
      displayMetricsTimer = null;
      repositionAllWindows();
      scheduleTaskbarApply();
    }, 260);
    // 分辨率 / 缩放变了：等稳定 3 秒，再按这个分辨率记下的位置把桌面图标放回去
    if (Array.isArray(changed) && changed.some((c) => c === 'bounds' || c === 'scaleFactor')) {
      deskResChangedAt = Date.now();
      clearTimeout(deskResTimer);
      deskResTimer = setTimeout(() => { deskResChangedAt = 0; tidyDesktopIcons(true); }, 3000);
    }
  });
  screen.on('display-added', () => { repositionAllWindows(); scheduleTaskbarApply(); });
  screen.on('display-removed', () => { repositionAllWindows(); scheduleTaskbarApply(); });
  for (const ev of ['display-added', 'display-removed']) screen.on(ev, () => setTimeout(syncSecondaryTops, 300));
  screen.on('display-metrics-changed', (_e, _d, changed) => {
    if (Array.isArray(changed) && changed.length && changed.every((c) => c === 'workArea')) return;
    setTimeout(syncSecondaryTops, 300);
  });
  nativeTheme.on('updated', () => broadcast('theme-update', getResolvedTheme()));
  syncLoginItem();
  applyProcessPriority();
  setInterval(applyProcessPriority, 5000).unref();
  reportUpdateResult();
  setTimeout(() => refreshWallpaper(true), 1500);
  // 老程序的小图标现在会做成 macOS 样式（bridge 里）；固定在程序坞上的应用存的是旧图，开机后台换一次
  setTimeout(async () => {
    try {
      let changed = false;
      for (const app of (store.getState().pinnedApps || []).slice()) {
        if (!app || !app.target || !/-xl\.png$/i.test(String(app.iconPath || '')) || !app.iconDataUrl) continue;
        const ico = await win32.extractIcon(app.target).catch(() => null);
        if (ico && ico.iconDataUrl && ico.iconDataUrl !== app.iconDataUrl) { store.updatePinnedApp(app.id, { iconDataUrl: ico.iconDataUrl }); changed = true; }
      }
      if (changed) broadcast('state-update', store.getState());
    } catch { }
  }, 9000);
  // 只在装好的正式版里自动上报（开发、测试时不传）
  if (app.isPackaged) diag.start(diagCtx());
  setTimeout(() => { if (!isQuitting) startMenubarTrayHost(); }, 600);
  // 写入开始菜单「MacGlass 一键恢复任务栏」独立急救入口：即使主程序意外退出也能一键恢复原生任务栏与工作区
  setTimeout(() => {
    try {
      if (process.platform === 'win32' && win32.BRIDGE_PATH && fs.existsSync(win32.BRIDGE_PATH)) {
        const startDir = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs');
        if (fs.existsSync(startDir)) {
          shell.writeShortcutLink(path.join(startDir, 'MacGlass 一键恢复任务栏.lnk'), 'replace', {
            target: win32.BRIDGE_PATH,
            args: 'taskbar-recover --ui',
            cwd: path.dirname(win32.BRIDGE_PATH),
            description: '一键恢复 Windows 原生任务栏与桌面工作区（MacGlass 任务栏急救工具）',
            icon: process.execPath,
            iconIndex: 0,
          });
        }
      }
    } catch { }
  }, 3500);
  setTimeout(() => tidyDesktopIcons(true), 4000);
  setTimeout(() => { try { watchDesktopFolders(); } catch { } }, 5000);
  setTimeout(() => { try { if (!windows.spaceSlide || windows.spaceSlide.isDestroyed()) createSpaceSlideWindow(); } catch { } }, 6000);

  // 自动检查更新：启动 6 秒后查一次，之后每 2 小时查一次（一直开着电脑的人也能收到）
  setTimeout(() => autoUpdateTick(), 6000);
  setInterval(() => autoUpdateTick(), 2 * 3600 * 1000).unref();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (islandFeeds) islandFeeds.stop();
  if (hubSvc) { try { hubSvc.flush(); } catch { } }
  win32.stopQuickLookDaemon();
  win32.stopDesktopMouse();
  // 推到两边的窗口先还原，不然退出后它们停在屏幕外（这里不能等异步，用同步调用）
  if (desktopRevealed) { desktopRevealed = false; win32.revealDesktopOffSync(); }
  win32.stopSmtcReader();
});

app.on('window-all-closed', () => {
  quitCleanly();
});
