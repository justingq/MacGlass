// MacGlass 可自定义全局快捷键：默认值、目录元数据、解析与展示。
// Electron accelerator 字符串（如 Alt+Space、CommandOrControl+Alt+Up）。

const DEFAULT_SHORTCUTS = {
  spotlight: 'Alt+Space',
  launchpad: 'F4',
  launchpadAlt: 'Alt+L',
  missionControl: 'F3',
  missionControlAlt: 'CommandOrControl+Alt+Up',
  switcher: 'Alt+`',
  tileLeft: 'CommandOrControl+Alt+Left',
  tileRight: 'CommandOrControl+Alt+Right',
  tileCenter: 'CommandOrControl+Alt+Return',
  island: 'Alt+I',
  stageManager: 'CommandOrControl+Alt+S',
  controlCenter: 'CommandOrControl+Alt+C',
  notifCenter: 'CommandOrControl+Alt+N',
  forceQuit: 'CommandOrControl+Alt+Escape',
  toggleTaskbar: 'CommandOrControl+Alt+T',
};

/** @type {{ id: string, label: string, category: string, search: string, pauseInGame?: boolean }[]} */
const SHORTCUT_DEFS = [
  { id: 'spotlight', label: '聚焦搜索', category: '常用操作', search: '全局呼出 收起 聚焦搜索 Spotlight', pauseInGame: true },
  { id: 'launchpad', label: '启动台', category: '常用操作', search: '启动台 Launchpad F4', pauseInGame: true },
  { id: 'launchpadAlt', label: '启动台（备用）', category: '常用操作', search: '启动台 Launchpad Alt L', pauseInGame: true },
  { id: 'missionControl', label: '调度中心', category: '窗口与面板', search: '调度中心 Mission Control F3 窗口概览', pauseInGame: true },
  { id: 'missionControlAlt', label: '调度中心（备用）', category: '窗口与面板', search: '调度中心 Ctrl Alt Up', pauseInGame: true },
  { id: 'switcher', label: '应用切换器', category: '窗口与面板', search: '应用切换器 Alt Tab `', pauseInGame: true },
  { id: 'tileLeft', label: '窗口靠左', category: '窗口与面板', search: '左半屏 分屏 tile left', pauseInGame: true },
  { id: 'tileRight', label: '窗口靠右', category: '窗口与面板', search: '右半屏 分屏 tile right', pauseInGame: true },
  { id: 'tileCenter', label: '窗口居中', category: '窗口与面板', search: '居中 tile center', pauseInGame: true },
  { id: 'island', label: '展开 / 收起灵动岛', category: '窗口与面板', search: '灵动岛 Dynamic Island', pauseInGame: true },
  { id: 'controlCenter', label: '控制中心', category: '窗口与面板', search: '控制中心 Control Center', pauseInGame: false },
  { id: 'notifCenter', label: '通知中心', category: '窗口与面板', search: '通知中心 Notification', pauseInGame: false },
  { id: 'stageManager', label: '开启 / 关闭台前调度', category: '窗口与面板', search: '台前调度 Stage Manager', pauseInGame: false },
  { id: 'forceQuit', label: '强制退出应用程序', category: '窗口与面板', search: '强制退出 Force Quit', pauseInGame: false },
  { id: 'toggleTaskbar', label: '显示 / 隐藏 Windows 任务栏', category: '窗口与面板', search: '任务栏 taskbar', pauseInGame: false },
];

const KEY_LABEL = {
  CommandOrControl: 'Ctrl',
  Control: 'Ctrl',
  Ctrl: 'Ctrl',
  CmdOrCtrl: 'Ctrl',
  Command: 'Ctrl',
  Cmd: 'Ctrl',
  Alt: 'Alt',
  Option: 'Alt',
  Shift: 'Shift',
  Super: 'Win',
  Meta: 'Win',
  Win: 'Win',
  Space: 'Space',
  Return: '↵',
  Enter: '↵',
  Escape: 'Esc',
  Esc: 'Esc',
  Left: '←',
  Right: '→',
  Up: '↑',
  Down: '↓',
  Backspace: '⌫',
  Delete: 'Del',
  Tab: 'Tab',
  Plus: '+',
  Minus: '−',
};

function normalizeAccel(accel) {
  if (accel == null) return '';
  const s = String(accel).trim();
  if (!s) return '';
  const parts = s.split('+').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return '';
  const mods = [];
  let key = '';
  for (const p of parts) {
    const low = p.toLowerCase();
    if (low === 'commandorcontrol' || low === 'cmdorctrl' || low === 'command' || low === 'cmd' || low === 'control' || low === 'ctrl') {
      if (!mods.includes('CommandOrControl')) mods.push('CommandOrControl');
    } else if (low === 'alt' || low === 'option') {
      if (!mods.includes('Alt')) mods.push('Alt');
    } else if (low === 'shift') {
      if (!mods.includes('Shift')) mods.push('Shift');
    } else if (low === 'super' || low === 'meta' || low === 'win') {
      if (!mods.includes('Super')) mods.push('Super');
    } else {
      key = p.length === 1 ? p.toUpperCase() : p;
      if (/^return$/i.test(key)) key = 'Return';
      if (/^enter$/i.test(key)) key = 'Return';
      if (/^esc(ape)?$/i.test(key)) key = 'Escape';
      if (/^arrowleft$/i.test(key) || /^left$/i.test(key)) key = 'Left';
      if (/^arrowright$/i.test(key) || /^right$/i.test(key)) key = 'Right';
      if (/^arrowup$/i.test(key) || /^up$/i.test(key)) key = 'Up';
      if (/^arrowdown$/i.test(key) || /^down$/i.test(key)) key = 'Down';
      if (/^space$/i.test(key)) key = 'Space';
      if (/^backspace$/i.test(key)) key = 'Backspace';
      if (/^delete$/i.test(key)) key = 'Delete';
      if (/^tab$/i.test(key)) key = 'Tab';
    }
  }
  if (!key) return '';
  // Electron 惯例：修饰键在前
  const order = ['CommandOrControl', 'Alt', 'Shift', 'Super'];
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...mods, key].join('+');
}

function mergeShortcuts(custom) {
  const out = { ...DEFAULT_SHORTCUTS };
  if (!custom || typeof custom !== 'object') return out;
  for (const id of Object.keys(DEFAULT_SHORTCUTS)) {
    if (!Object.prototype.hasOwnProperty.call(custom, id)) continue;
    const v = custom[id];
    if (v === '' || v == null) {
      out[id] = ''; // 显式禁用
      continue;
    }
    const n = normalizeAccel(v);
    if (n) out[id] = n;
  }
  return out;
}

function isDefaultShortcut(id, accel) {
  return normalizeAccel(accel) === normalizeAccel(DEFAULT_SHORTCUTS[id] || '');
}

/** 把 accelerator 拆成展示用键帽文案 */
function accelParts(accel) {
  const n = normalizeAccel(accel);
  if (!n) return [];
  return n.split('+').map((p) => KEY_LABEL[p] || p);
}

function catalog() {
  return {
    defaults: { ...DEFAULT_SHORTCUTS },
    defs: SHORTCUT_DEFS.map((d) => ({ ...d })),
  };
}

/**
 * 从浏览器 KeyboardEvent 拼 Electron accelerator。
 * 仅修饰键 / Esc 取消 / Backspace 清空 由调用方处理。
 */
function accelFromKeyEvent(e) {
  if (!e || typeof e !== 'object') return '';
  const key = e.key;
  const code = e.code || '';
  if (!key || key === 'Process') return '';
  // 纯修饰键
  if (['Control', 'Shift', 'Alt', 'Meta', 'OS'].includes(key)) return '';

  const mods = [];
  if (e.ctrlKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (e.metaKey) mods.push('Super');

  let main = '';
  if (key === ' ') main = 'Space';
  else if (key === 'Enter') main = 'Return';
  else if (key === 'Escape') main = 'Escape';
  else if (key === 'ArrowLeft') main = 'Left';
  else if (key === 'ArrowRight') main = 'Right';
  else if (key === 'ArrowUp') main = 'Up';
  else if (key === 'ArrowDown') main = 'Down';
  else if (key === 'Backspace') main = 'Backspace';
  else if (key === 'Delete') main = 'Delete';
  else if (key === 'Tab') main = 'Tab';
  else if (key === '`') main = '`';
  else if (/^F\d{1,2}$/i.test(key)) main = key.toUpperCase();
  else if (key.length === 1) {
    // 字母数字；Shift 产生的符号用 code 还原物理键（Digit1 / KeyA）
    if (/^Key[A-Z]$/i.test(code)) main = code.slice(3).toUpperCase();
    else if (/^Digit[0-9]$/.test(code)) main = code.slice(5);
    else if (/^[a-zA-Z0-9]$/.test(key)) main = key.toUpperCase();
    else if (key === '+' || key === '=') main = 'Plus';
    else if (key === '-' || key === '_') main = 'Minus';
    else main = key.length === 1 ? key.toUpperCase() : key;
  } else {
    return '';
  }

  // 单独 Backspace/Delete 留给 UI 当「清空」；有修饰键时仍可设
  if ((main === 'Backspace' || main === 'Delete') && mods.length === 0) return '';

  return normalizeAccel([...mods, main].join('+'));
}

function findConflict(resolved, id, accel) {
  const n = normalizeAccel(accel);
  if (!n) return null;
  for (const def of SHORTCUT_DEFS) {
    if (def.id === id) continue;
    if (normalizeAccel(resolved[def.id] || '') === n) {
      return { id: def.id, label: def.label };
    }
  }
  return null;
}

module.exports = {
  DEFAULT_SHORTCUTS,
  SHORTCUT_DEFS,
  normalizeAccel,
  mergeShortcuts,
  isDefaultShortcut,
  accelParts,
  catalog,
  accelFromKeyEvent,
  findConflict,
};
