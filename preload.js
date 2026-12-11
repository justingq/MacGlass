const { contextBridge, ipcRenderer, webUtils } = require('electron');

// 设置里的「减弱动态效果」：所有界面统一生效。html 上打 data-motion="reduced"，过渡和动画都缩到瞬间完成
// （仍然会触发 transitionend / animationend，等这些事件的代码照常往下走）
function applyMotionPref(st) {
  try {
    const on = Boolean(st && st.settings && st.settings.reduceMotion === true);
    if (on) document.documentElement.dataset.motion = 'reduced';
    else delete document.documentElement.dataset.motion;
  } catch { }
}
ipcRenderer.on('state-update', (_, st) => applyMotionPref(st));
window.addEventListener('DOMContentLoaded', () => {
  try {
    const style = document.createElement('style');
    style.textContent = 'html[data-motion="reduced"] *, html[data-motion="reduced"] *::before, html[data-motion="reduced"] *::after { transition-duration: 0.01ms !important; transition-delay: 0s !important; animation-duration: 0.01ms !important; animation-delay: 0s !important; }';
    document.head.appendChild(style);
  } catch { }
  ipcRenderer.invoke('get-state').then(applyMotionPref).catch(() => { });
});

// Windows 路径 -> file:// 地址（文件名里的 # % ? 空格等都要编码，否则图片/视频打不开）
function fileUrl(p, bust) {
  if (!p) return '';
  const parts = String(p).replace(/\\/g, '/').split('/');
  const enc = parts.map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg))).join('/');
  const url = enc.startsWith('//') ? 'file:' + enc : 'file:///' + enc;
  return bust ? `${url}?v=${bust}` : url;
}

contextBridge.exposeInMainWorld('macShell', {
  // Electron 32 起 File.path 没了，拖进来的文件要这样取真实路径
  getFilePath: (file) => {
    try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
  },
  fileUrl,
  // Window pointer pass-through & focus control
  setIgnoreMouse: (windowName, ignore) => ipcRenderer.send('set-ignore-mouse', windowName, ignore),
  setTopTall: (on) => ipcRenderer.invoke('top-tall', Boolean(on)),
  newWindowSpec: (target) => { try { return ipcRenderer.sendSync('new-window-spec', String(target || '')); } catch { return { ok: false }; } },
  newAppWindow: (target, priv) => ipcRenderer.invoke('new-app-window', String(target || ''), Boolean(priv)),
  multiOpen: (exe, pids, name) => ipcRenderer.invoke('multi-open', String(exe || ''), Array.isArray(pids) ? pids : [], String(name || '')),
  setTopFocusable: (focusable) => ipcRenderer.send('set-top-focusable', focusable),
  topMenuOpen: (on) => ipcRenderer.send('top-menu-open', Boolean(on)),
  dockPopupOpen: (on) => ipcRenderer.send('dock-popup-open', Boolean(on)),
  dockPreview: (patch) => ipcRenderer.send('dock-preview', patch),
  requestMinSnap: (hwnd, badPath) => ipcRenderer.send('request-min-snap', badPath ? { hwnd: String(hwnd), bad: String(badPath) } : String(hwnd)),
  onMinSnapDone: (cb) => ipcRenderer.on('min-snap-done', (_, m) => cb(m)),
  onHubData: (cb) => ipcRenderer.on('hub-data', (_, m) => cb(m)),
  openIslandTab: (tab) => ipcRenderer.send('open-island-tab', tab),
  onOpenIslandTab: (cb) => ipcRenderer.on('open-island-tab', (_, tab) => cb(tab)),
  onDockPreview: (cb) => ipcRenderer.on('dock-preview', (_, p) => cb(p)),
  onOutsideDown: (cb) => ipcRenderer.on('outside-down', (_, m) => cb(m)),

  // State & Settings
  getState: () => ipcRenderer.invoke('get-state'),
  updateSettings: (patch) => ipcRenderer.invoke('update-settings', patch),
  getShortcutCatalog: () => ipcRenderer.invoke('get-shortcut-catalog'),
  setShortcut: (id, accel) => ipcRenderer.invoke('set-shortcut', String(id || ''), accel == null ? '' : String(accel)),
  resetShortcuts: () => ipcRenderer.invoke('reset-shortcuts'),
  accelFromKeyEvent: (e) => ipcRenderer.invoke('accel-from-key-event', e || {}),
  pinApp: (appObj) => ipcRenderer.invoke('pin-app', appObj),
  unpinApp: (id) => ipcRenderer.invoke('unpin-app', id),
  reorderPinnedApps: (fromIdx, toIdx) => ipcRenderer.invoke('reorder-pinned-apps', fromIdx, toIdx),
  // 图标包 & 单应用自定义图标 & 多场景程序坞预设
  getIconPackMap: () => ipcRenderer.invoke('get-icon-pack-map'),
  pickCustomIcon: (key) => ipcRenderer.invoke('pick-custom-icon', String(key || '')),
  clearCustomIcon: (key) => ipcRenderer.invoke('clear-custom-icon', String(key || '')),
  onIconPackUpdate: (cb) => ipcRenderer.on('icon-pack-update', (_, map) => cb(map)),
  switchDockScene: (sceneId) => ipcRenderer.invoke('switch-dock-scene', String(sceneId || 'default')),
  saveDockScene: (sceneId, name) => ipcRenderer.invoke('save-dock-scene', String(sceneId || ''), name || ''),
  listSnapshots: () => ipcRenderer.invoke('list-snapshots'),
  createSnapshot: (label) => ipcRenderer.invoke('create-snapshot', String(label || '')),
  restoreSnapshot: (id) => ipcRenderer.invoke('restore-snapshot', String(id || '')),
  exportConfig: () => ipcRenderer.invoke('export-config'),
  importConfig: () => ipcRenderer.invoke('import-config'),

  // System & Win32
  getSystemInfo: () => ipcRenderer.invoke('get-system-info'),
  listWindows: () => ipcRenderer.invoke('list-windows'),
  listTrayApps: () => ipcRenderer.invoke('list-tray-apps'),
  wakeApp: (pid, name, exePath, hwnd) => ipcRenderer.invoke('wake-app', pid, name, exePath, hwnd),
  dockActivate: (spec) => ipcRenderer.invoke('dock-activate', spec || {}),
  killPid: (pid) => ipcRenderer.invoke('kill-pid', pid),
  arrangeDesktop: (mode) => ipcRenderer.invoke('arrange-desktop', mode),
  onDesktopMenuOpen: (cb) => ipcRenderer.on('desktop-menu-open', (_, p) => cb(p)),
  onDesktopMenuClose: (cb) => ipcRenderer.on('desktop-menu-close', () => cb()),
  desktopMenuLayout: (size) => ipcRenderer.invoke('desktop-menu-layout', size),
  desktopMenuChoose: (id) => ipcRenderer.send('desktop-menu-choose', id),
  peekNativeTaskbar: () => ipcRenderer.invoke('peek-native-taskbar'),
  recoverTaskbar: () => ipcRenderer.invoke('recover-taskbar'),
  listInstalledApps: () => ipcRenderer.invoke('list-installed-apps'),
  extractIcon: (filePath) => ipcRenderer.invoke('extract-icon', filePath),
  listLocalFiles: () => ipcRenderer.invoke('list-local-files'),
  listDownloadsStack: () => ipcRenderer.invoke('list-downloads-stack'),
  chooseStackDir: () => ipcRenderer.invoke('choose-stack-dir'),
  setStackOption: (key, val) => ipcRenderer.invoke('set-stack-option', key, val),
  setTrayAppVisibility: (procName, mode) => ipcRenderer.invoke('set-tray-visibility', procName, mode),
  setTrayAppVisibilityBulk: (keys, mode) => ipcRenderer.invoke('set-tray-visibility-bulk', keys, mode),
  setDesktopStickyNote: (text) => ipcRenderer.invoke('set-desktop-sticky-note', text),
  getCurrentLyrics: () => ipcRenderer.invoke('get-current-lyrics'),
  getVolume: () => ipcRenderer.invoke('get-volume'),
  ccSys: (cmd, args) => ipcRenderer.invoke('cc-sys', cmd, args || []),
  // 智能性能加速 & 安全内存整理
  perfStatus: () => ipcRenderer.invoke('perf-status'),
  perfSetManual: (on) => ipcRenderer.invoke('perf-set-manual', Boolean(on)),
  perfTrimMemory: () => ipcRenderer.invoke('perf-trim-memory'),
  onPerfUpdate: (cb) => ipcRenderer.on('perf-update', (_, data) => cb(data)),
  // 开始菜单
  toggleStartMenu: (anchor) => ipcRenderer.send('toggle-start-menu', anchor || null),
  setStartAnchor: (anchor) => ipcRenderer.send('start-anchor', anchor),
  hideStartMenu: () => ipcRenderer.send('hide-start-menu'),
  startRecent: () => ipcRenderer.invoke('start-recent'),
  startUser: () => ipcRenderer.invoke('start-user'),
  startFileIcon: (p) => ipcRenderer.invoke('start-file-icon', p),
  runAsAdmin: (target) => ipcRenderer.invoke('run-as-admin', target),
  onStartMenuOpen: (cb) => ipcRenderer.on('startmenu-open', (_, m) => cb(m)),
  onStartMenuClose: (cb) => ipcRenderer.on('startmenu-close', () => cb()),
  setVolume: (pct) => ipcRenderer.invoke('set-volume', pct),
  toggleMute: () => ipcRenderer.invoke('toggle-mute'),
  getBrightness: () => ipcRenderer.invoke('get-brightness'),
  setBrightness: (pct) => ipcRenderer.invoke('set-brightness', pct),
  getNowPlaying: () => ipcRenderer.invoke('get-now-playing'),
  // 灵动岛：{ privacy: { mic, cam } }（麦克风 / 摄像头在用）
  getIslandActivity: () => ipcRenderer.invoke('get-island-activity'),
  onIslandActivity: (cb) => ipcRenderer.on('island-activity', (_, data) => cb(data)),
  getResolvedTheme: () => ipcRenderer.invoke('get-resolved-theme'),
  focusWindow: (hwnd, anchorX) => ipcRenderer.invoke('focus-window', hwnd, anchorX),
  debugDockDisplay: (n) => ipcRenderer.invoke('debug-dock-display', n),
  minimizeWindow: (hwnd, anchorX) => ipcRenderer.invoke('minimize-window', hwnd, anchorX),
  toggleMaximizeWindow: (hwnd) => ipcRenderer.invoke('maximize-toggle', hwnd),
  tileWindow: (hwnd, mode) => ipcRenderer.invoke('tile-window', hwnd, mode),
  genieDone: (id) => ipcRenderer.send('genie-done', id),
  genieReady: (id) => ipcRenderer.send('genie-ready', id),
  onGenieClear: (cb) => ipcRenderer.on('genie-clear', () => cb()),
  onGenieFadeout: (cb) => ipcRenderer.on('genie-fadeout', (_, ms) => cb(ms)),
  onSpaceSlide: (cb) => ipcRenderer.on('space-slide', (_, m) => cb(m)),
  spaceSlideShown: () => ipcRenderer.send('space-slide-shown'),
  spaceSlideDone: () => ipcRenderer.send('space-slide-done'),
  onGenieStart: (cb) => ipcRenderer.on('genie-start', (_, m) => cb(m)),
  onGenieRetarget: (cb) => ipcRenderer.on('genie-retarget', (_, m) => cb(m)),
  onGeniePrewarm: (cb) => ipcRenderer.on('genie-prewarm', (_, m) => cb(m)),
  // Dock 和神奇效果的配合
  reportDockMetrics: (m) => ipcRenderer.send('dock-metrics', m),
  dockSlab: (r) => ipcRenderer.send('dock-slab', r || null),
  dockLiveThumbsShow: (items) => ipcRenderer.send('dock-live-thumbs-show', items),
  dockLiveThumbsHide: () => ipcRenderer.send('dock-live-thumbs-hide'),
  dockTileShown: (hwnd) => ipcRenderer.send('dock-tile-shown', hwnd),
  onGenieDock: (cb) => ipcRenderer.on('genie-dock', (_, data) => cb(data)),
  triggerScreenshot: () => ipcRenderer.invoke('trigger-screenshot'),
  getAboutInfo: () => ipcRenderer.invoke('get-about-info'),
  closeWindow: (hwnd) => ipcRenderer.invoke('close-window', hwnd),
  launchTarget: (target) => ipcRenderer.invoke('launch-target', target),
  // 睡眠 / 重启 / 关机 / 退出登录：'sleep' | 'restart' | 'shutdown' | 'logout'
  systemPower: (action) => ipcRenderer.invoke('system-power', action),
  // 壁纸：{ dataUrl（720 宽 jpeg）, width, height, topLuma（顶部 4% 的亮度 0~1）, luma（整体亮度） }，可能为 null
  getWallpaper: () => ipcRenderer.invoke('get-wallpaper'),
  onWallpaperUpdate: (cb) => ipcRenderer.on('wallpaper-update', (_, data) => cb(data)),
  onBarLuma: (cb) => ipcRenderer.on('bar-luma', (_, v) => cb(v)),
  // 鼠标已经离开 Dock（Dock 自己没收到 mouseleave 时由主进程补发）
  onDockPointerOut: (cb) => ipcRenderer.on('dock-pointer-out', () => cb()),
  onDockHop: (cb) => ipcRenderer.on('dock-hop', (_, phase) => cb(phase)),
  onDockFgHere: (cb) => ipcRenderer.on('dock-fg-here', (_, here) => cb(here)),
  dockBusy: (busy) => ipcRenderer.send('dock-busy', Boolean(busy)),
  onDockPointerAt: (cb) => ipcRenderer.on('dock-pointer-at', (_, p) => cb(p)),
  diagLog: (type, data) => ipcRenderer.send('diag-log', type, data),
  sendDiagnostics: () => ipcRenderer.invoke('send-diagnostics'),
  exportDiagnostics: () => ipcRenderer.invoke('export-diagnostics'),
  diagEnabled: () => ipcRenderer.invoke('diag-enabled'),
  onOpenPowerDialog: (cb) => ipcRenderer.on('open-power-dialog', (_, action) => cb(action)),
  sendMediaKey: (action) => ipcRenderer.invoke('send-media-key', action),
  lockScreen: () => ipcRenderer.invoke('lock-screen'),
  showDesktop: () => ipcRenderer.invoke('show-desktop'),
  missionControl: () => ipcRenderer.invoke('mission-control'),
  // 调度中心：mode 'all'（所有窗口）/ 'app'（只看前台应用的窗口）
  toggleMissionControl: (mode) => ipcRenderer.send('toggle-mission-control', mode),
  hideMissionControl: () => ipcRenderer.send('hide-mission-control'),
  missionControlReady: (seq) => ipcRenderer.send('mission-control-ready', seq),
  mcLiveShow: (items) => ipcRenderer.send('mc-live-show', items),
  mcLiveHide: () => ipcRenderer.send('mc-live-hide'),
  // { type: 'open', seq, mode, windows:[{hwnd,title,appName,iconPath,thumbPath,rect(DIP)}], wallpaperPath } / { type: 'update', seq, thumbs } / { type: 'close' }
  onMissionControlShow: (cb) => ipcRenderer.on('mission-control-show', (_, data) => cb(data)),
  switchSpace: (dir) => ipcRenderer.invoke('switch-space', dir),
  openRecycleBin: (anchorX) => ipcRenderer.invoke('open-recycle-bin', anchorX),
  emptyRecycleBin: () => ipcRenderer.invoke('empty-recycle-bin'),
  hideAppWindows: (hwnds) => ipcRenderer.invoke('hide-app-windows', hwnds),
  showHiddenApps: () => ipcRenderer.invoke('show-hidden-apps'),
  hiddenCount: () => ipcRenderer.sendSync('hidden-count'), // 菜单打开时同步问一下，「全部显示」能不能点
  onCcBackdrop: (cb) => ipcRenderer.on('cc-backdrop', (_, m) => cb(m)),
  onStageUpdate: (cb) => ipcRenderer.on('stage-update', (_, m) => cb(m)),
  stageActivate: (key, fromRect) => ipcRenderer.send('stage-activate', fromRect ? { key, fromRect } : key),
  stageMerge: (key, fromRect) => ipcRenderer.send('stage-merge', fromRect ? { key, fromRect } : key),
  stageSplit: (key) => ipcRenderer.send('stage-split', key),
  stageCombine: (fromKey, intoKey) => ipcRenderer.send('stage-combine', { fromKey: String(fromKey || ''), intoKey: String(intoKey || '') }),
  stageCenterFg: () => ipcRenderer.send('stage-center-fg'),
  stageClose: (key) => ipcRenderer.send('stage-close', key),
  stageHover: (on, key) => ipcRenderer.send('stage-hover', key ? { on: Boolean(on), key: String(key) } : Boolean(on)),
  stageReady: () => ipcRenderer.send('stage-ready'),
  stageRects: (rects) => ipcRenderer.send('stage-rects', rects && typeof rects === 'object' ? rects : {}),
  stageDragWide: (on) => ipcRenderer.send('stage-drag-wide', Boolean(on)),
  restoreFgFocus: () => ipcRenderer.send('restore-fg-focus'),
  fileThumb: (p, size) => ipcRenderer.invoke('file-thumb', p, size),
  toggleTaskbar: (hide) => ipcRenderer.invoke('toggle-taskbar', hide),

  // Popups / Overlays / Quick Look / Launchpad / Switcher / Force Quit
  toggleControlCenter: (anchorX) => ipcRenderer.send('toggle-control-center', anchorX),
  toggleSpotlight: () => ipcRenderer.send('toggle-spotlight'),
  toggleLaunchpad: () => ipcRenderer.send('toggle-launchpad'),
  toggleNotif: () => ipcRenderer.send('toggle-notif'),
  toggleSwitcher: () => ipcRenderer.send('toggle-switcher'),
  hideSwitcher: () => ipcRenderer.send('hide-switcher'),
  toggleForceQuit: () => ipcRenderer.send('toggle-force-quit'),
  hideForceQuit: () => ipcRenderer.send('hide-force-quit'),
  openSettings: (pane) => ipcRenderer.send('open-settings', pane),
  getConflicts: () => ipcRenderer.invoke('conflicts-get'),
  conflictAction: (key, action) => ipcRenderer.invoke('conflict-action', { key, action }),
  onConflictsUpdate: (cb) => ipcRenderer.on('conflicts-update', (_, list) => cb(list)),
  openFeedback: () => ipcRenderer.send('open-feedback'),
  closeFeedback: () => ipcRenderer.send('close-feedback'),
  feedbackFiles: (paths) => ipcRenderer.invoke('feedback-files', paths),
  feedbackPick: () => ipcRenderer.invoke('feedback-pick'),
  feedbackSend: (data) => ipcRenderer.invoke('feedback-send', data),
  feedbackMode: () => ipcRenderer.invoke('feedback-mode'),
  onFeedbackProgress: (cb) => ipcRenderer.on('feedback-progress', (_, p) => cb(p)),
  hideSettings: () => ipcRenderer.send('hide-settings'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  downloadAndApplyUpdate: (manifest) => ipcRenderer.invoke('download-and-apply-update', manifest),
  hideLaunchpad: () => ipcRenderer.send('hide-launchpad'),
  hideSpotlight: () => ipcRenderer.send('hide-spotlight'),
  hideControlCenter: () => ipcRenderer.send('hide-control-center'),
  openQuickLook: (filePath) => ipcRenderer.invoke('open-quicklook', filePath),
  closeQuickLook: () => ipcRenderer.send('close-quicklook'),

  // Bento Workspace (Todos, Notes, Shelf, Clipboard)
  addTodo: (text, category, extra) => ipcRenderer.invoke('add-todo', text, category, extra),
  updateTodo: (id, patch) => ipcRenderer.invoke('update-todo', id, patch),
  // 灵动岛中枢：hub(op, a, b)，op 见 main.js 'hub'；剪贴板历史变化推送；拖出文件
  hub: (op, a, b) => ipcRenderer.invoke('hub', op, a, b),
  onHubKey: (cb) => ipcRenderer.on('hub-key', (_, m) => cb(m)),
  onHubNet: (cb) => ipcRenderer.on('hub-net', (_, m) => cb(m)),
  onHubCalsync: (cb) => ipcRenderer.on('hub-calsync', (_, m) => cb(m)),
  onHubMail: (cb) => ipcRenderer.on('hub-mail', (_, m) => cb(m)),
  onHubMailNew: (cb) => ipcRenderer.on('hub-mail-new', (_, m) => cb(m)),
  onHubFlash: (cb) => ipcRenderer.on('hub-flash', (_, m) => cb(m)),
  onHubClip: (cb) => ipcRenderer.on('hub-clip', (_, list) => cb(list)),
  hubDrag: (p) => ipcRenderer.send('hub-drag', p),
  toggleTodo: (id) => ipcRenderer.invoke('toggle-todo', id),
  deleteTodo: (id) => ipcRenderer.invoke('delete-todo', id),
  setQuickNote: (text) => ipcRenderer.invoke('set-quick-note', text),
  addShelfFiles: (files) => ipcRenderer.invoke('add-shelf-files', files),
  removeShelfFile: (filePath) => ipcRenderer.invoke('remove-shelf-file', filePath),
  openPath: (filePath) => ipcRenderer.invoke('open-path', filePath),
  revealInExplorer: (filePath) => ipcRenderer.invoke('reveal-in-explorer', filePath),
  uninstallApp: (target, name) => ipcRenderer.invoke('uninstall-app', target, name),
  loginItems: () => ipcRenderer.invoke('login-items'),
  loginExe: (target) => ipcRenderer.invoke('login-exe', target),
  setLoginItem: (target, on, name) => ipcRenderer.invoke('set-login-item', target, on, name),
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  quitApp: () => ipcRenderer.send('quit-app'),

  // Event listeners
  onWindowsUpdate: (cb) => ipcRenderer.on('windows-update', (_, data) => cb(data)),
  onSystemInfo: (cb) => ipcRenderer.on('system-info', (_, data) => cb(data)),
  onStateUpdate: (cb) => ipcRenderer.on('state-update', (_, data) => cb(data)),
  onIslandAlert: (cb) => ipcRenderer.on('island-alert', (_, data) => cb(data)),
  onToggleIsland: (cb) => ipcRenderer.on('toggle-island', () => cb()),
  onToggleNotif: (cb) => ipcRenderer.on('toggle-notif', () => cb()),
  onSpotlightFocus: (cb) => ipcRenderer.on('spotlight-focus', () => cb()),
  onLaunchpadFocus: (cb) => ipcRenderer.on('launchpad-focus', () => cb()),
  onInstalledAppsUpdate: (cb) => ipcRenderer.on('installed-apps-update', (_, apps) => cb(apps)),
  onLaunchpadClose: (cb) => ipcRenderer.on('launchpad-close', () => cb()),
  onQuickLookData: (cb) => ipcRenderer.on('quicklook-data', (_, data) => cb(data)),
  onQuickLookCloseAnim: (cb) => ipcRenderer.on('quicklook-close-anim', () => cb()),
  onQuickLookHidden: (cb) => ipcRenderer.on('quicklook-hidden', () => cb()),
  onMediaUpdate: (cb) => ipcRenderer.on('media-update', (_, data) => cb(data)),
  onLyricsUpdate: (cb) => ipcRenderer.on('lyrics-update', (_, data) => cb(data)),
  onTrayAppsUpdate: (cb) => ipcRenderer.on('tray-apps-update', (_, data) => cb(data)),
  onThemeUpdate: (cb) => ipcRenderer.on('theme-update', (_, theme) => cb(theme)),
  onSwitcherOpen: (cb) => ipcRenderer.on('switcher-open', (_, data) => cb(data)),
  onSwitcherCmd: (cb) => ipcRenderer.on('switcher-cmd', (_, data) => cb(data)),
  switcherReady: () => ipcRenderer.send('switcher-ready'),
  switcherVisible: () => ipcRenderer.invoke('switcher-visible'),
  selfHeal: (what, extra) => ipcRenderer.send('selfheal', String(what || ''), extra || null),
  getCursorPoint: () => ipcRenderer.invoke('get-cursor-point'),
  onForceQuitOpen: (cb) => ipcRenderer.on('force-quit-open', (_, data) => cb(data)),
  onOsdHud: (cb) => ipcRenderer.on('osd-hud', (_, data) => cb(data)),
  onPlayGenie: (cb) => ipcRenderer.on('play-genie', (_, data) => cb(data)),
  onPlayGenieMulti: (cb) => ipcRenderer.on('play-genie-multi', (_, data) => cb(data)),
  onTopBarSlide: (cb) => ipcRenderer.on('top-bar-slide', (_, hidden) => cb(hidden)),
  onBarState: (cb) => ipcRenderer.on('bar-state', (_, s) => cb(s)),
  screenState: () => ipcRenderer.invoke('screen-state'),
  setMenuEsc: (on) => ipcRenderer.send('menu-esc', Boolean(on)),
  onMenuEscPressed: (cb) => ipcRenderer.on('menu-esc-pressed', () => cb()),
  onShellExit: (cb) => ipcRenderer.on('shell-exit', () => cb()),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (_, data) => cb(data)),
  onSettingsOpen: (cb) => ipcRenderer.on('settings-open', (_, pane) => cb(pane)),
  // Windows 应用通知（services/notifications-service.js）：列表给通知中心，新来的一条给右上角横幅
  getWinNotifications: () => ipcRenderer.invoke('win-notif-list'),
  activateWinNotification: (id) => ipcRenderer.invoke('win-notif-activate', id),
  onWinNotifications: (cb) => ipcRenderer.on('win-notif-list', (_, list) => cb(list)),
  onWinNotifBanner: (cb) => ipcRenderer.on('win-notif-banner', (_, n) => cb(n)),
  // 菜单栏的真托盘图标（null = 托盘宿主不可用，退回 listTrayApps）
  onTrayIcons: (cb) => ipcRenderer.on('tray-icons', (_, icons) => cb(icons)),
  getTrayIcons: () => ipcRenderer.invoke('get-tray-icons'),
  // button: 'left' | 'right' | 'double'；x, y 是菜单栏窗口里图标底边中点的坐标
  trayClick: (id, button, x, y, left) => ipcRenderer.send('tray-click', id, button, x, y, left),
  // 点击之后应用弹出的菜单/弹窗：{ event: 'menu'|'menu-hilite'|'menu-pop'|'popup'|'menu-none'|'menu-closed'|'hover', id, ... }
  onTrayMenuEvent: (cb) => ipcRenderer.on('tray-menu-event', (_, msg) => cb(msg)),
  trayMenuCancel: () => ipcRenderer.send('tray-menu-cancel'),
  trayMenuSkin: (on) => ipcRenderer.send('tray-menu-skin', on),
  trayMenuRects: (rects) => ipcRenderer.send('tray-menu-rects', rects),
  trayMenuSelect: (path) => ipcRenderer.send('tray-menu-select', path),
  trayMenuExpand: (path) => ipcRenderer.send('tray-menu-expand', path),
  trayQuitApp: (id, pid) => ipcRenderer.send('tray-quit-app', id, pid || 0),
  trayQuitAppAsync: (pid, force) => ipcRenderer.invoke('quit-app-full', pid, Boolean(force), 'tray'),
  stopGuardService: (services, root) => ipcRenderer.invoke('stop-guard-service', services, root),
  quitAppFull: (pid, force) => ipcRenderer.invoke('quit-app-full', pid, Boolean(force)),
  trayNativeNext: () => ipcRenderer.send('tray-native-next'),
  reportTrayRects: (rects) => ipcRenderer.send('tray-rects', rects),

  // 桌面小组件：编辑模式（'edit' | 'normal'）、点过以后压回底层、从设置里打开「编辑小组件…」
  widgetsSetMode: (mode) => ipcRenderer.send('widgets-set-mode', mode),
  widgetsRects: (rects) => ipcRenderer.send('widgets-rects', rects),
  widgetsTouch: () => ipcRenderer.send('widgets-z'),
  editWidgets: () => ipcRenderer.send('widgets-edit-open'),
  // 小组件数据：'weather' {lat,lon} | 'geocode' 城市名 | 'photos' | 'thumb' {path,size} | 'recent' | 'apps'
  widgetsData: (kind, arg) => ipcRenderer.invoke('widgets-data', kind, arg),
  // 点小组件打开应用：'clock' | 'calendar' | 'weather' | 'system' | 'music' appId | 'app' {target,processMatch} | 'path' 文件 | 'folder' 'pictures'
  widgetsOpen: (kind, arg) => ipcRenderer.invoke('widgets-open', kind, arg),
  widgetsMenu: (pt, items) => ipcRenderer.send('widgets-menu', pt, items),
  onWidgetsMenuChoose: (cb) => ipcRenderer.on('widgets-menu-choose', (_, id) => cb(id)),
  onWidgetsEdit: (cb) => ipcRenderer.on('widgets-edit', () => cb()),
  // { desktop: 桌面在前台（小组件彩色）, cpu: CPU 占用百分比或 null }
  onWidgetsDesktop: (cb) => ipcRenderer.on('widgets-desktop', (_, data) => cb(data)),
});
