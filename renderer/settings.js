// 设置窗口常驻：页面里关窗口只是藏起来（销毁了冲突提示、更新进度就没地方显示）
window.close = () => window.macShell.hideSettings();
let state = null;
let latestManifest = null;

const navItems = Array.from(document.querySelectorAll('.st-nav-item'));
const panes = document.querySelectorAll('.st-pane');
const titleEl = document.getElementById('st-main-title');
const bodyEl = document.getElementById('st-body');
const toolbarEl = document.getElementById('st-toolbar');
const btnBack = document.getElementById('nav-back');
const btnFwd = document.getElementById('nav-fwd');

const PANE_TITLES = {
  update: '软件更新',
  general: '通用',
  appearance: '外观',
  desktop: '桌面与程序坞',
  notif: '通知',
  conflicts: '冲突与兼容',
  perf: '性能加速',
  menubar: '菜单栏',
  shortcuts: '键盘快捷键',
  about: '关于本机',
};

// ── 面板切换 + 工具栏前进/后退（和 macOS 系统设置一样记历史） ──
let currentPane = 'general';
const history = ['general'];
let histIdx = 0;

// 侧栏上没有自己那一项的页（macOS 里它们在「通用」下面）：高亮「通用」。软件更新有新版本时侧栏会出现「软件更新可用」
function navKeyFor(key) {
  if (key === 'about') return 'about';
  if (key === 'update') return document.getElementById('nav-upd')?.classList.contains('upd-none') ? 'general' : 'update';
  return key;
}
function syncNavActive() {
  const navKey = navKeyFor(currentPane);
  navItems.forEach((n) => n.classList.toggle('active', n.getAttribute('data-pane') === navKey));
}
function showPane(key) {
  if (!PANE_TITLES[key]) key = 'general';
  currentPane = key;
  if (key === 'menubar') refreshTrayVis(); else stopTrayVis();
  if (key === 'conflicts') loadConflicts();
  if (key === 'perf') refreshPerfPane();
  if (key === 'shortcuts') renderShortcutEditor();
  syncNavActive();
  panes.forEach((p) => p.classList.toggle('active', p.id === `pane-${key}`));
  titleEl.textContent = PANE_TITLES[key];
  bodyEl.scrollTop = 0;
  toolbarScrolled = false;
  toolbarEl.classList.remove('scrolled');
  btnBack.disabled = histIdx <= 0;
  btnFwd.disabled = histIdx >= history.length - 1;
}

function switchPane(key, record = true) {
  if (!PANE_TITLES[key]) key = 'general';
  closeMenu();
  if (record && key !== currentPane) {
    history.splice(histIdx + 1);
    history.push(key);
    histIdx = history.length - 1;
  }
  showPane(key);
}

btnBack.addEventListener('click', () => { if (histIdx > 0) { histIdx--; closeMenu(); showPane(history[histIdx]); } });
btnFwd.addEventListener('click', () => { if (histIdx < history.length - 1) { histIdx++; closeMenu(); showPane(history[histIdx]); } });

navItems.forEach((n) => n.addEventListener('click', () => {
  // 「Windows 设置」不是本窗口的面板：直接打开系统的设置应用
  if (n.getAttribute('data-action') === 'ms-settings') {
    window.macShell.launchTarget('ms-settings:');
    return;
  }
  switchPane(n.getAttribute('data-pane'));
}));

// 通用 →「退出 MacGlass…」（苹果菜单里已经去掉了，放在这里）
document.getElementById('btn-quit').addEventListener('click', () => window.macShell.quitApp());
const btnRecoverTaskbar = document.getElementById('btn-recover-taskbar');
if (btnRecoverTaskbar) {
  btnRecoverTaskbar.addEventListener('click', async () => {
    btnRecoverTaskbar.disabled = true;
    btnRecoverTaskbar.textContent = '正在恢复…';
    try {
      await window.macShell.recoverTaskbar();
      btnRecoverTaskbar.textContent = '已恢复';
      setTimeout(() => { btnRecoverTaskbar.textContent = '立即恢复'; btnRecoverTaskbar.disabled = false; }, 1800);
    } catch {
      btnRecoverTaskbar.textContent = '立即恢复';
      btnRecoverTaskbar.disabled = false;
    }
  });
}
// 公开发布的版本不带上传账号：按钮改成「导出诊断信息」，存到桌面，发给开发者
let diagUpload = true;
if (window.macShell.diagEnabled) {
  window.macShell.diagEnabled().then((on) => {
    diagUpload = Boolean(on);
    if (!on) {
      document.getElementById('btn-diag').textContent = '导出诊断信息';
      document.getElementById('diag-desc').textContent = '导出到桌面，发给开发者';
    }
  }).catch(() => { });
}
document.getElementById('btn-feedback').addEventListener('click', () => window.macShell.openFeedback());
document.getElementById('btn-diag').addEventListener('click', async () => {
  const btn = document.getElementById('btn-diag');
  const desc = document.getElementById('diag-desc');
  const label = diagUpload ? '发送诊断信息' : '导出诊断信息';
  const fn = diagUpload ? window.macShell.sendDiagnostics : window.macShell.exportDiagnostics;
  if (!fn) return;
  btn.disabled = true;
  btn.textContent = diagUpload ? '正在发送…' : '正在导出…';
  const r = await fn().catch(() => null);
  btn.disabled = false;
  btn.textContent = label;
  if (diagUpload) desc.textContent = r && r.ok ? `已发送（${new Date().toLocaleTimeString()}）` : '发送失败，请检查网络';
  else desc.textContent = r && r.ok ? `已存到桌面：${r.path.split(/[\\/]/).pop()}` : '导出失败';
});
document.querySelectorAll('[data-goto]').forEach((r) => r.addEventListener('click', () => switchPane(r.getAttribute('data-goto'))));

let scrollTimer = null;
let toolbarScrolled = false;
let scrollingShown = false;
bodyEl.addEventListener('scroll', () => {
  // 只在状态真的变了才改 class，滚动时不反复触发样式重算
  const sc = bodyEl.scrollTop > 2;
  if (sc !== toolbarScrolled) { toolbarScrolled = sc; toolbarEl.classList.toggle('scrolled', sc); }
  // macOS 浮动滚动条：滚动时出现，停下一会儿后淡出
  if (!scrollingShown) { scrollingShown = true; bodyEl.classList.add('scrolling'); }
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => { scrollingShown = false; bodyEl.classList.remove('scrolling'); }, 900);
}, { passive: true });

// ── 红绿灯：关闭 / 最小化都是收起设置窗口；窗口失焦时变灰 ──
document.getElementById('st-close').addEventListener('click', () => window.macShell.hideSettings());
document.getElementById('st-min').addEventListener('click', () => window.macShell.hideSettings());
window.addEventListener('blur', () => { document.body.classList.add('blurred'); closeMenu(); });
window.addEventListener('focus', () => document.body.classList.remove('blurred'));

// ── 侧边栏搜索：按面板里的文字过滤 ──
const searchEl = document.getElementById('st-search');
const searchBox = document.getElementById('sb-search');
const emptyEl = document.getElementById('sb-empty');
// 面板文字 + 各行 data-search 里的关键词（行上只留短标签，详细说明放在关键词里照样搜得到）
function paneText(key) {
  const p = document.getElementById(`pane-${key}`);
  if (!p) return (PANE_TITLES[key] || '').toLowerCase();
  const kw = Array.from(p.querySelectorAll('[data-search]'), (e) => e.getAttribute('data-search')).join(' ');
  return `${PANE_TITLES[key] || ''} ${p.textContent} ${kw}`.replace(/\s+/g, ' ').toLowerCase();
}
function applySearch() {
  const q = searchEl.value.trim().toLowerCase();
  searchBox.classList.toggle('has-text', Boolean(q));
  let shown = 0;
  navItems.forEach((n) => {
    const key = n.getAttribute('data-pane');
    const hay = `${n.textContent} ${n.getAttribute('data-search') || ''} ${paneText(key)}`.toLowerCase();
    const hit = !q || hay.includes(q);
    n.classList.toggle('hidden', !hit);
    if (hit) shown++;
  });
  document.querySelectorAll('.sb-sec').forEach((s) => {
    s.style.display = Array.from(s.querySelectorAll('.st-nav-item')).some((n) => !n.classList.contains('hidden')) ? '' : 'none';
  });
  emptyEl.classList.toggle('show', shown === 0);
}
searchEl.addEventListener('input', applySearch);
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = navItems.find((n) => !n.classList.contains('hidden') && !n.classList.contains('sb-account') && n.getAttribute('data-pane')) || navItems.find((n) => !n.classList.contains('hidden'));
    if (first) first.click();
  } else if (e.key === 'Escape' && searchEl.value) {
    e.stopPropagation();
    searchEl.value = '';
    applySearch();
  }
});
document.getElementById('st-search-clear').addEventListener('click', (e) => {
  e.preventDefault();
  searchEl.value = '';
  applySearch();
  searchEl.focus();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (openMenu) { closeMenu(); return; }
    if (e.target === searchEl && searchEl.value) return;
    window.macShell.hideSettings();
    return;
  }
  if (e.ctrlKey && (e.key === 'f' || e.key === 'F')) { e.preventDefault(); searchEl.focus(); searchEl.select(); }
  if (e.ctrlKey && (e.key === 'w' || e.key === 'W')) { e.preventDefault(); window.macShell.hideSettings(); }
  if (e.ctrlKey && e.key === '[') btnBack.click();
  if (e.ctrlKey && e.key === ']') btnFwd.click();
});

// ── macOS 弹出式菜单（选中项盖在按钮上，和系统一样） ──
let openMenu = null;
function closeMenu() {
  if (!openMenu) return;
  openMenu.btn.classList.remove('open');
  openMenu.el.remove();
  openMenu = null;
}

function showPopupMenu(btn, options, current, onPick) {
  closeMenu();
  const win = document.getElementById('st-window');
  const menu = document.createElement('div');
  menu.className = 'mac-menu';
  let hl = Math.max(0, options.findIndex((o) => o.value === current));
  const openedAt = performance.now();
  const items = options.map((o, i) => {
    const it = document.createElement('div');
    it.className = `mac-menu-item${o.value === current ? ' checked' : ''}`;
    it.innerHTML = '<span class="chk"><svg viewBox="0 0 10 10"><use href="#i-check"/></svg></span><span class="t"></span>';
    it.querySelector('.t').textContent = o.label;
    it.addEventListener('mouseenter', () => setHl(i));
    // 和 macOS 一样两种用法都行：按住拖到某项松开就选它；快速点一下按钮菜单留着，再点要的那项。
    // 点一下的那次松开正好落在当前项上，不能当成「选了当前项」（以前菜单一闪就关，只能长按拖着选）
    it.addEventListener('mouseup', () => { if (performance.now() - openedAt < 350) return; pick(i); });
    it.addEventListener('click', () => pick(i));
    menu.appendChild(it);
    return it;
  });
  function setHl(i) {
    hl = i;
    items.forEach((it, k) => it.classList.toggle('hl', k === i));
  }
  let picked = false;
  function pick(i) {
    if (picked) return;
    picked = true;
    // macOS 选中后菜单项会闪一下再收起
    const it = items[i];
    it.classList.remove('hl');
    setTimeout(() => it.classList.add('hl'), 60);
    setTimeout(() => {
      menu.classList.add('closing');
      setTimeout(() => { if (openMenu && openMenu.el === menu) closeMenu(); }, 160);
      onPick(options[i].value);
    }, 130);
  }
  if (!options || !options.length) return;
  win.appendChild(menu);
  const wr = win.getBoundingClientRect();
  const br = btn.getBoundingClientRect();
  const mw = Math.max(menu.offsetWidth, br.width + 24);
  menu.style.minWidth = `${mw}px`;
  const firstItem = items[0].getBoundingClientRect();
  const itemH = firstItem.height || 24;
  const selIdx = Math.max(0, options.findIndex((o) => o.value === current));
  // 让选中项的文字和按钮文字重合
  let top = br.top - wr.top + (br.height - itemH) / 2 - 5 - selIdx * itemH;
  // 菜单内边距 5 + 项内边距 6 + 勾选列 14 + 间距 4 = 29；按钮文字左边距 9
  let left = br.left - wr.left + 9 - 29;
  const mh = menu.offsetHeight;
  top = Math.max(8, Math.min(top, wr.height - mh - 8));
  left = Math.max(8, Math.min(left, wr.width - mw - 8));
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
  btn.classList.add('open');
  openMenu = {
    el: menu,
    btn,
    key(e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setHl(Math.min(items.length - 1, hl + 1)); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); setHl(Math.max(0, hl - 1)); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(hl); }
    },
  };
}
document.addEventListener('keydown', (e) => { if (openMenu) openMenu.key(e); }, true);
document.addEventListener('mousedown', (e) => {
  if (openMenu && !openMenu.el.contains(e.target) && !openMenu.btn.contains(e.target)) closeMenu();
});
bodyEl.addEventListener('scroll', closeMenu);

// 最小化效果：三张缩略图（神奇效果 / 缩放效果 / 不用动画），和外观的浅色深色一样点图选择
const MINFX_VALUES = ['genie', 'scale', 'none'];
const minfxOpts = Array.from(document.querySelectorAll('.minfx-opt'));
function markMinfx(v) {
  minfxOpts.forEach((o) => o.classList.toggle('sel', o.getAttribute('data-fx') === v));
}
minfxOpts.forEach((o) => o.addEventListener('click', () => {
  const v = o.getAttribute('data-fx');
  markMinfx(v);
  if (state && state.settings) state.settings.minimizeEffect = v;
  window.macShell.updateSettings({ minimizeEffect: v });
}));

// 程序坞大小
// ── 程序坞大小 / 放大：macOS 那样的滑块 ──
// makeSlider：拖动时 onInput(0..1) 随时调，松手 onCommit(0..1)；setValue 只改样子（拖着时不被状态刷新打断）
// def：默认值的位置（0~1）。滑块下面标「默认」刻度；拖到默认附近会轻轻吸住；双击滑块回到默认
function makeSlider(el, { onInput, onCommit, snap, def }) {
  const fill = el.querySelector('.sl-fill');
  const knob = el.querySelector('.sl-knob');
  let v = 0;
  let dragging = false;
  const paint = (t) => {
    v = Math.max(0, Math.min(1, t));
    if (typeof def === 'number' && Math.abs(v - def) < 0.022) v = def;
    el.classList.toggle('at-def', typeof def === 'number' && Math.abs(v - def) < 0.001);
    const pct = `${(v * 100).toFixed(2)}%`;
    knob.style.left = pct;
    fill.style.width = pct;
  };
  const at = (ev) => { const r = el.getBoundingClientRect(); return (ev.clientX - r.left) / Math.max(1, r.width); };
  el.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0 || el.classList.contains('disabled')) return;
    ev.preventDefault();
    dragging = true;
    el.classList.add('drag');
    el.setPointerCapture(ev.pointerId);
    paint(at(ev));
    if (onInput) onInput(v);
  });
  el.addEventListener('pointermove', (ev) => {
    if (!dragging) return;
    paint(at(ev));
    if (onInput) onInput(v);
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    el.classList.remove('drag');
    if (snap) paint(snap(v));
    if (onCommit) onCommit(v);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
  if (typeof def === 'number') {
    el.addEventListener('dblclick', () => {
      if (el.classList.contains('disabled')) return;
      paint(def);
      if (onInput) onInput(v);
      if (onCommit) onCommit(v);
    });
  }
  return { setValue: (t) => { if (!dragging) paint(t); } };
}
// 大小：0.55（小）~ 1.5（大），拖的时候程序坞跟着变（只预览），松手才保存（保存会重排最大化窗口的工作区，拖动中不能一直改）
const SCALE_MIN = 0.55;
const SCALE_MAX = 1.5;
let scalePreviewAt = 0;
const SCALE_DEF_T = (1 - SCALE_MIN) / (SCALE_MAX - SCALE_MIN); // 默认大小 1 倍
const slScale = makeSlider(document.getElementById('sl-dockscale'), {
  def: SCALE_DEF_T,
  onInput: (t) => {
    const now = performance.now();
    if (now - scalePreviewAt < 30) return;
    scalePreviewAt = now;
    if (window.macShell.dockPreview) window.macShell.dockPreview({ dockScale: SCALE_MIN + t * (SCALE_MAX - SCALE_MIN) });
  },
  onCommit: (t) => window.macShell.updateSettings({ dockScale: Math.round((SCALE_MIN + t * (SCALE_MAX - SCALE_MIN)) * 100) / 100 }),
});
// 放大：最左边是「关」，12% 处是「小」（1.25 倍），最右是「大」（2.4 倍）；关和小之间松手吸到近的那头（和 macOS 一样）
const MAG_OFF_END = 0.12;
const MAG_MIN = 1.25;
const MAG_MAX = 2.4;
const magFromT = (t) => MAG_MIN + Math.max(0, (t - MAG_OFF_END) / (1 - MAG_OFF_END)) * (MAG_MAX - MAG_MIN);
const tFromMag = (m) => MAG_OFF_END + ((Math.max(MAG_MIN, Math.min(MAG_MAX, m)) - MAG_MIN) / (MAG_MAX - MAG_MIN)) * (1 - MAG_OFF_END);
const slMag = makeSlider(document.getElementById('sl-mag'), {
  def: tFromMag(1.75), // 默认放大 1.75 倍（renderer/dock.js 的 MAG_DEFAULT）
  snap: (t) => (t < MAG_OFF_END ? (t < MAG_OFF_END / 2 ? 0 : MAG_OFF_END) : t),
  onCommit: (t) => {
    if (t < MAG_OFF_END / 2) window.macShell.updateSettings({ dockMagnification: false });
    else window.macShell.updateSettings({ dockMagnification: true, dockMagAmount: Math.round(magFromT(t) * 100) / 100 });
  },
});

// 桌面图标排在哪
const DESKICON_OPTIONS = [
  { value: 'mac', label: '右上角' },
  { value: 'win', label: '左上角' },
];
const popDeskIcons = document.getElementById('pop-deskicons');
popDeskIcons.addEventListener('mousedown', (e) => {
  e.preventDefault();
  if (openMenu && openMenu.btn === popDeskIcons) { closeMenu(); return; }
  const s = (state && state.settings) || {};
  const cur = s.macDesktopIcons === false ? 'win' : 'mac';
  showPopupMenu(popDeskIcons, DESKICON_OPTIONS, cur, (v) => {
    popDeskIcons.querySelector('.pop-text').textContent = (DESKICON_OPTIONS.find((o) => o.value === v) || DESKICON_OPTIONS[0]).label;
    if (window.macShell.arrangeDesktop) window.macShell.arrangeDesktop(v);
  });
});

// 程序坞自动隐藏：鼠标离开后等多久收起
const HIDEDELAY_OPTIONS = [
  { value: '0', label: '立即' },
  { value: '0.5', label: '0.5 秒' },
  { value: '1', label: '1 秒' },
  { value: '2', label: '2 秒' },
  { value: '3', label: '3 秒' },
  { value: '5', label: '5 秒' },
];
const popHideDelay = document.getElementById('pop-hidedelay');
popHideDelay.addEventListener('mousedown', (e) => {
  e.preventDefault();
  if (openMenu && openMenu.btn === popHideDelay) { closeMenu(); return; }
  const s = (state && state.settings) || {};
  const cur = String(s.dockHideDelay == null ? 1 : s.dockHideDelay);
  showPopupMenu(popHideDelay, HIDEDELAY_OPTIONS, cur, (v) => {
    popHideDelay.querySelector('.pop-text').textContent = (HIDEDELAY_OPTIONS.find((o) => o.value === v) || HIDEDELAY_OPTIONS[2]).label;
    window.macShell.updateSettings({ dockHideDelay: Number(v) });
  });
});

// ── 灵动岛里的专注 / 喝水 / 天气等（存在灵动岛自己的数据里，和灵动岛「专注」页是同一份） ──
let hubData = {};
const FOCUS_DEF = { focusMin: 25, shortMin: 5, longMin: 15, autoBreak: true };
const WATER_DEF = { on: true, target: 2000, cup: 250, interval: 60, from: '09:00', to: '21:00' };
const focusSet = () => ({ ...FOCUS_DEF, ...(hubData.focus || {}) });
const waterSet = () => ({ ...WATER_DEF, ...(hubData.water || {}) });
function saveHub(key, val) {
  hubData[key] = val;
  window.macShell.hub('save', key, val);
  renderHub();
}
const hours = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `${String(from + i).padStart(2, '0')}:00`);
// 弹出菜单：选项 [值, 显示文字]；get / set 读写对应那一项
function hubPopup(id, opts, get, set) {
  const btn = document.getElementById(id);
  btn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === btn) { closeMenu(); return; }
    const cur = String(get());
    const list = opts.map(([v, l]) => ({ value: String(v), label: l }));
    if (!list.some((o) => o.value === cur)) list.unshift({ value: cur, label: cur }); // 灵动岛里设过的非整点时间也列出来
    showPopupMenu(btn, list, cur, (v) => set(v));
  });
  return () => {
    const cur = String(get());
    const o = opts.find(([v]) => String(v) === cur);
    btn.querySelector('.pop-text').textContent = o ? o[1] : cur;
  };
}
const minOpts = (arr) => arr.map((v) => [v, `${v} 分钟`]);
const mlOpts = (arr) => arr.map((v) => [v, `${v} ml`]);
const hubPainters = [
  hubPopup('pop-focusmin', minOpts([15, 20, 25, 30, 40, 45, 50, 60, 90]), () => focusSet().focusMin, (v) => saveHub('focus', { ...focusSet(), focusMin: Number(v) })),
  hubPopup('pop-shortmin', minOpts([3, 5, 10, 15]), () => focusSet().shortMin, (v) => saveHub('focus', { ...focusSet(), shortMin: Number(v) })),
  hubPopup('pop-longmin', minOpts([10, 15, 20, 25, 30]), () => focusSet().longMin, (v) => saveHub('focus', { ...focusSet(), longMin: Number(v) })),
  hubPopup('pop-waterint', minOpts([30, 45, 60, 90, 120]), () => waterSet().interval, (v) => saveHub('water', { ...waterSet(), interval: Number(v) })),
  hubPopup('pop-waterfrom', hours(5, 14).map((h) => [h, h]), () => waterSet().from, (v) => saveHub('water', { ...waterSet(), from: v })),
  hubPopup('pop-waterto', hours(15, 23).map((h) => [h, h]), () => waterSet().to, (v) => saveHub('water', { ...waterSet(), to: v })),
  hubPopup('pop-watertarget', mlOpts([1200, 1500, 1800, 2000, 2500, 3000]), () => waterSet().target, (v) => saveHub('water', { ...waterSet(), target: Number(v) })),
  hubPopup('pop-watercup', mlOpts([150, 200, 250, 300, 400, 500]), () => waterSet().cup, (v) => saveHub('water', { ...waterSet(), cup: Number(v) })),
];
document.getElementById('sw-autobreak').addEventListener('click', () => saveHub('focus', { ...focusSet(), autoBreak: focusSet().autoBreak === false }));
document.getElementById('sw-water').addEventListener('click', () => saveHub('water', { ...waterSet(), on: !waterSet().on }));
document.querySelectorAll('[data-isltab]').forEach((b) => b.addEventListener('click', () => window.macShell.openIslandTab(b.dataset.isltab)));
let islMailN = 0;
let islCalN = 0;
function renderHub() {
  hubPainters.forEach((p) => p());
  document.getElementById('sw-autobreak').classList.toggle('on', focusSet().autoBreak !== false);
  const w = waterSet();
  document.getElementById('sw-water').classList.toggle('on', Boolean(w.on));
  ['row-water-interval', 'row-water-hours'].forEach((id) => { document.getElementById(id).style.opacity = w.on ? '' : '0.45'; });
  const city = (hubData.weather || {}).city;
  document.getElementById('isl-city').textContent = city && city.name ? [city.name, city.admin1].filter(Boolean).join('，') : '自动定位';
  document.getElementById('isl-mail').textContent = islMailN ? `${islMailN} 个邮箱，新邮件和验证码会在灵动岛提醒` : '还没有添加';
  document.getElementById('isl-cal').textContent = islCalN ? `${islCalN} 个日历订阅` : '还没有订阅（iCloud、Outlook、飞书等都能订阅）';
}
async function loadHub() {
  try { hubData = (await window.macShell.hub('load')) || {}; } catch { hubData = {}; }
  try { const m = await window.macShell.hub('mail-list'); islMailN = ((m && m.accounts) || []).length; } catch { }
  try { const c = await window.macShell.hub('cal-state'); islCalN = ((c && c.sources) || []).length; } catch { }
  renderHub();
}
loadHub();
if (window.macShell.onHubData) window.macShell.onHubData((m) => { if (m && m.key) { hubData[m.key] = m.value; renderHub(); } });
window.addEventListener('focus', () => loadHub()); // 在灵动岛里加了邮箱、换了城市，回到设置时更新

// ── 设置值渲染 ──
function renderState() {
  if (!state) return;
  const s = state.settings || {};

  document.getElementById('sw-auto-check').classList.toggle('on', s.autoCheckUpdates !== false);
  document.getElementById('sw-auto-install').classList.toggle('on', s.autoInstallUpdates !== false);
  document.getElementById('sw-beta').classList.toggle('on', s.betaUpdates === true);
  document.getElementById('sw-taskbar').classList.toggle('on', Boolean(s.hideWindowsTaskbar));
  document.getElementById('sw-autostart').classList.toggle('on', Boolean(s.autoStart));
  document.getElementById('sw-highprio').classList.toggle('on', s.highPriority !== false);
  document.getElementById('sw-autohide').classList.toggle('on', s.dockAutoHide === true);
  const hd = HIDEDELAY_OPTIONS.find((o) => o.value === String(s.dockHideDelay == null ? 1 : s.dockHideDelay)) || HIDEDELAY_OPTIONS[2];
  popHideDelay.querySelector('.pop-text').textContent = hd.label;
  document.getElementById('row-hidedelay').style.opacity = s.dockAutoHide === true ? '' : '0.45';
  slScale.setValue(((Number(s.dockScale) || 1) - SCALE_MIN) / (SCALE_MAX - SCALE_MIN));
  slMag.setValue(s.dockMagnification === false ? 0 : tFromMag(Number(s.dockMagAmount) || (typeof s.dockMagnification === 'number' ? s.dockMagnification : 1.75)));
  popDeskIcons.querySelector('.pop-text').textContent = s.macDesktopIcons === false ? '左上角' : '右上角';
  const nsVal = s.desktopNewIconSpot || 'right';
  const nsOpt = DESK_NEWSPOT_OPTIONS.find((o) => o.value === nsVal) || DESK_NEWSPOT_OPTIONS[0];
  if (popDeskNewSpot) popDeskNewSpot.querySelector('.pop-text').textContent = nsOpt.label;
  document.getElementById('sw-reducemotion').classList.toggle('on', s.reduceMotion === true);
  document.getElementById('sw-tray-newhidden').classList.toggle('on', s.trayNewHidden === true);
  document.getElementById('sw-swipe').classList.toggle('on', s.swipeSpaces !== false);
  document.getElementById('sw-island').classList.toggle('on', s.islandEnabled !== false);
  document.getElementById('sw-islpeek').classList.toggle('on', s.islandSongPeek !== false);
  document.getElementById('sw-islmsg').classList.toggle('on', s.islandMsgHint !== false);
  document.getElementById('sw-islkeys').classList.toggle('on', s.islandKeyHint !== false);
  document.getElementById('sw-islnet').classList.toggle('on', s.islandNetHint !== false);
  document.getElementById('sw-islwheel').classList.toggle('on', s.islandWheel !== false);
  document.getElementById('sw-islbatt').classList.toggle('on', s.islandBattery !== false);
  ['sw-islpeek', 'sw-islwheel', 'sw-islbatt'].forEach((id) => { const r = document.getElementById(id).closest('.st-row'); r.style.opacity = s.islandEnabled === false ? '0.45' : ''; });
  document.getElementById('sw-ql').classList.toggle('on', s.quickLookEnabled !== false);
  document.getElementById('sw-wallreveal').classList.toggle('on', s.clickWallpaperReveal !== false);
  document.getElementById('sw-maxcover').classList.toggle('on', s.maximizeCoversMenubar !== false);
  document.getElementById('sw-deskmenu').classList.toggle('on', s.desktopMacMenu !== false);
  document.getElementById('sw-fsauto').classList.toggle('on', s.fullscreenAutoHide !== false);
  document.getElementById('sw-fsedge').classList.toggle('on', s.fullscreenEdgeReveal === true);
  document.getElementById('sw-clip').classList.toggle('on', Boolean(s.clipboardEnabled));
  document.getElementById('sw-traycolor').classList.toggle('on', Boolean(s.menubarTrayColor));
  document.getElementById('sw-stage').classList.toggle('on', Boolean(s.stageManagerEnabled));
  document.getElementById('sw-widgets').classList.toggle('on', Boolean(s.widgetsEnabled));
  document.getElementById('sw-mackbd').classList.toggle('on', s.macKeyboard !== false);
  document.getElementById('sw-macnotif').classList.toggle('on', s.macStyleNotifications !== false);
  document.getElementById('sw-dnd').classList.toggle('on', Boolean(s.doNotDisturb));
  document.getElementById('sw-aibrief').classList.toggle('on', s.aiBrief !== false);
  document.getElementById('sw-airelief').classList.toggle('on', s.aiRelief !== false);
  document.getElementById('sw-perf-manual')?.classList.toggle('on', Boolean(s.perfBoostManual));
  document.getElementById('sw-perf-auto')?.classList.toggle('on', s.perfAutoGame !== false);
  document.getElementById('sw-perf-power')?.classList.toggle('on', s.perfPowerPlan !== false);
  document.getElementById('sw-perf-quiet')?.classList.toggle('on', s.perfBackgroundQuiet !== false);
  document.getElementById('sw-dock-minapp')?.classList.toggle('on', Boolean(s.dockMinimizeIntoApp));
  document.getElementById('sw-dock-hoverprev')?.classList.toggle('on', s.dockHoverPreview !== false);
  document.getElementById('sw-dock-flat')?.classList.toggle('on', Boolean(s.dockFlatLayout));
  document.getElementById('sw-dock-recent')?.classList.toggle('on', Boolean(s.dockShowRecent));
  document.getElementById('sw-mac-cursor')?.classList.toggle('on', Boolean(s.macCursorEnabled));
  document.getElementById('sw-auto-game-scene')?.classList.toggle('on', Boolean(s.autoGameDockScene));
  const curSizeRow = document.getElementById('row-cursor-size');
  if (curSizeRow) curSizeRow.style.opacity = s.macCursorEnabled ? '' : '0.45';
  const curSz = s.macCursorSize || 'm';
  const curSzOpt = CURSOR_SIZE_OPTIONS.find((o) => o.value === curSz) || CURSOR_SIZE_OPTIONS[1];
  if (popCursorSize) popCursorSize.querySelector('.pop-text').textContent = curSzOpt.label;

  const langCode = s.language || 'zh-CN';
  const langOpt = LANG_OPTIONS.find((o) => o.value === langCode) || LANG_OPTIONS[0];
  if (popLang) popLang.querySelector('.pop-text').textContent = langOpt.label;
  if (window.mgI18n) window.mgI18n.apply(langCode);

  const gs = s.glassStyle === 'classic' ? 'classic' : 'tahoe';
  const gsOpt = GLASS_OPTIONS.find((o) => o.value === gs) || GLASS_OPTIONS[0];
  if (popGlassStyle) popGlassStyle.querySelector('.pop-text').textContent = gsOpt.label;

  const stOn = Boolean(s.stageManagerEnabled);
  ['row-stage-side', 'row-stage-hide', 'row-stage-anim'].forEach((id) => {
    const r = document.getElementById(id);
    if (r) r.style.opacity = stOn ? '' : '0.48';
  });
  const stSideOpt = STAGE_SIDE_OPTIONS.find((o) => o.value === (s.stageManagerSide || 'left')) || STAGE_SIDE_OPTIONS[0];
  if (popStageSide) popStageSide.querySelector('.pop-text').textContent = stSideOpt.label;
  const stHideOpt = STAGE_HIDE_OPTIONS.find((o) => o.value === (s.stageManagerHideMode || 'auto')) || STAGE_HIDE_OPTIONS[0];
  if (popStageHide) popStageHide.querySelector('.pop-text').textContent = stHideOpt.label;
  const stAnimOpt = STAGE_ANIM_OPTIONS.find((o) => o.value === (s.stageManagerAnim || 'scale')) || STAGE_ANIM_OPTIONS[0];
  if (popStageAnim) popStageAnim.querySelector('.pop-text').textContent = stAnimOpt.label;

  renderDockSceneUi();

  markMinfx(MINFX_VALUES.includes(s.minimizeEffect) ? s.minimizeEffect : 'genie');

  const tm = s.themeMode || 'dark';
  document.querySelectorAll('.appear-opt').forEach((o) => o.classList.toggle('sel', o.getAttribute('data-mode') === tm));

  if (currentPane === 'shortcuts') renderShortcutEditor();
}

// 开关：点一下先在界面上翻转（和 macOS 一样立刻有反馈），再等主进程回传的 state 校正
function bindSwitch(id, key, opts = {}) {
  const el = document.getElementById(id);
  el.addEventListener('click', async () => {
    const s = (state && state.settings) || {};
    const cur = opts.defaultOn ? s[key] !== false : Boolean(s[key]);
    const next = !cur;
    if (state && state.settings) state.settings[key] = next;
    el.classList.toggle('on', next);
    try {
      if (opts.isTaskbar) await window.macShell.toggleTaskbar(next);
      else await window.macShell.updateSettings({ [key]: next });
    } catch { }
  });
}

bindSwitch('sw-auto-check', 'autoCheckUpdates', { defaultOn: true });
bindSwitch('sw-auto-install', 'autoInstallUpdates', { defaultOn: true });
bindSwitch('sw-beta', 'betaUpdates', { defaultOn: false });
bindSwitch('sw-taskbar', 'hideWindowsTaskbar', { isTaskbar: true });
bindSwitch('sw-autostart', 'autoStart');
bindSwitch('sw-highprio', 'highPriority', { defaultOn: true });
bindSwitch('sw-autohide', 'dockAutoHide');
bindSwitch('sw-reducemotion', 'reduceMotion');
bindSwitch('sw-tray-newhidden', 'trayNewHidden');
bindSwitch('sw-swipe', 'swipeSpaces', { defaultOn: true });
bindSwitch('sw-island', 'islandEnabled', { defaultOn: true });
bindSwitch('sw-islpeek', 'islandSongPeek', { defaultOn: true });
bindSwitch('sw-islmsg', 'islandMsgHint', { defaultOn: true });
bindSwitch('sw-islkeys', 'islandKeyHint', { defaultOn: true });
bindSwitch('sw-islnet', 'islandNetHint', { defaultOn: true });
bindSwitch('sw-islwheel', 'islandWheel', { defaultOn: true });
bindSwitch('sw-islbatt', 'islandBattery', { defaultOn: true });
bindSwitch('sw-ql', 'quickLookEnabled', { defaultOn: true });
bindSwitch('sw-wallreveal', 'clickWallpaperReveal', { defaultOn: true });
bindSwitch('sw-maxcover', 'maximizeCoversMenubar', { defaultOn: true });
bindSwitch('sw-deskmenu', 'desktopMacMenu', { defaultOn: true });
bindSwitch('sw-fsauto', 'fullscreenAutoHide', { defaultOn: true });
bindSwitch('sw-fsedge', 'fullscreenEdgeReveal', { defaultOn: false });
bindSwitch('sw-clip', 'clipboardEnabled');
bindSwitch('sw-traycolor', 'menubarTrayColor');
bindSwitch('sw-stage', 'stageManagerEnabled');
bindSwitch('sw-widgets', 'widgetsEnabled');
bindSwitch('sw-mackbd', 'macKeyboard', { defaultOn: true });
bindSwitch('sw-macnotif', 'macStyleNotifications', { defaultOn: true });
bindSwitch('sw-dnd', 'doNotDisturb');
bindSwitch('sw-mac-cursor', 'macCursorEnabled');
bindSwitch('sw-auto-game-scene', 'autoGameDockScene');

const DESK_NEWSPOT_OPTIONS = [
  { value: 'right', label: '右上角空位（避开小组件）' },
  { value: 'pin', label: '右键新建放点击处，其它放右上角' },
  { value: 'win', label: '按系统默认（左上角）' },
];
const popDeskNewSpot = document.getElementById('pop-desknewspot');
if (popDeskNewSpot) {
  popDeskNewSpot.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === popDeskNewSpot) { closeMenu(); return; }
    const cur = (state && state.settings && state.settings.desktopNewIconSpot) || 'right';
    showPopupMenu(popDeskNewSpot, DESK_NEWSPOT_OPTIONS, cur, (v) => {
      popDeskNewSpot.querySelector('.pop-text').textContent = (DESK_NEWSPOT_OPTIONS.find((o) => o.value === v) || DESK_NEWSPOT_OPTIONS[0]).label;
      if (state && state.settings) state.settings.desktopNewIconSpot = v;
      window.macShell.updateSettings({ desktopNewIconSpot: v });
    });
  });
}

// ── macOS 鼠标指针大小（s / m / l / xl 四档多 DPI 清晰尺寸）──
const CURSOR_SIZE_OPTIONS = [
  { value: 's', label: '小号（紧凑）' },
  { value: 'm', label: '标准（推荐）' },
  { value: 'l', label: '偏大（适合 4K 屏）' },
  { value: 'xl', label: '大号（高可见度）' },
];
const popCursorSize = document.getElementById('pop-cursorsize');
if (popCursorSize) {
  popCursorSize.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === popCursorSize) { closeMenu(); return; }
    const cur = (state && state.settings && state.settings.macCursorSize) || 'm';
    showPopupMenu(popCursorSize, CURSOR_SIZE_OPTIONS, cur, (v) => {
      popCursorSize.querySelector('.pop-text').textContent = (CURSOR_SIZE_OPTIONS.find((o) => o.value === v) || CURSOR_SIZE_OPTIONS[1]).label;
      if (state && state.settings) state.settings.macCursorSize = v;
      window.macShell.updateSettings({ macCursorSize: v });
    });
  });
}

// ── 界面语言（i18n）──
const LANG_OPTIONS = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
];
const popLang = document.getElementById('pop-lang');
if (popLang) {
  popLang.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === popLang) { closeMenu(); return; }
    const cur = (state && state.settings && state.settings.language) || 'zh-CN';
    showPopupMenu(popLang, LANG_OPTIONS, cur, (v) => {
      popLang.querySelector('.pop-text').textContent = (LANG_OPTIONS.find((o) => o.value === v) || LANG_OPTIONS[0]).label;
      if (window.mgI18n) window.mgI18n.apply(v);
      window.macShell.updateSettings({ language: v });
    });
  });
}

// ── 玻璃视觉质感（Tahoe 液态玻璃 / 经典毛玻璃）──
const GLASS_OPTIONS = [
  { value: 'tahoe', label: 'Tahoe 液态玻璃' },
  { value: 'classic', label: '经典毛玻璃' },
];
const popGlassStyle = document.getElementById('pop-glassstyle');
if (popGlassStyle) {
  popGlassStyle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === popGlassStyle) { closeMenu(); return; }
    const cur = (state && state.settings && state.settings.glassStyle) || 'tahoe';
    showPopupMenu(popGlassStyle, GLASS_OPTIONS, cur, (v) => {
      popGlassStyle.querySelector('.pop-text').textContent = (GLASS_OPTIONS.find((o) => o.value === v) || GLASS_OPTIONS[0]).label;
      window.macShell.updateSettings({ glassStyle: v });
    });
  });
}

// ── 台前调度高级配置（停靠位置 / 列表显示方式 / 切换动画） ──
const STAGE_SIDE_OPTIONS = [
  { value: 'left', label: '屏幕左侧' },
  { value: 'right', label: '屏幕右侧（避开左侧小组件）' },
];
const STAGE_HIDE_OPTIONS = [
  { value: 'auto', label: '窗口遮挡时自动隐藏' },
  { value: 'always', label: '始终收起，碰边缘呼出' },
  { value: 'never', label: '始终置顶显示' },
];
const STAGE_ANIM_OPTIONS = [
  { value: 'scale', label: '流畅缩放（推荐）' },
  { value: 'genie', label: '神奇漏斗' },
];
function bindPopupOpt(el, opts, key, defVal) {
  if (!el) return;
  el.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === el) { closeMenu(); return; }
    const cur = (state && state.settings && state.settings[key]) || defVal;
    showPopupMenu(el, opts, cur, (v) => {
      el.querySelector('.pop-text').textContent = (opts.find((o) => o.value === v) || opts[0]).label;
      if (state && state.settings) state.settings[key] = v;
      window.macShell.updateSettings({ [key]: v });
    });
  });
}
const popStageSide = document.getElementById('pop-stageside');
const popStageHide = document.getElementById('pop-stagehide');
const popStageAnim = document.getElementById('pop-stageanim');
bindPopupOpt(popStageSide, STAGE_SIDE_OPTIONS, 'stageManagerSide', 'left');
bindPopupOpt(popStageHide, STAGE_HIDE_OPTIONS, 'stageManagerHideMode', 'auto');
bindPopupOpt(popStageAnim, STAGE_ANIM_OPTIONS, 'stageManagerAnim', 'scale');

// ── 插件化 macOS 圆角磁贴图标包 ──

// ── 多场景程序坞预设（日常 / 工作 / 游戏）──
const popDockScene = document.getElementById('pop-dockscene');
const btnDockSceneSave = document.getElementById('btn-dockscene-save');
function renderDockSceneUi() {
  if (!popDockScene || !state) return;
  const scenes = Array.isArray(state.dockScenes) && state.dockScenes.length
    ? state.dockScenes
    : [{ id: 'default', name: '日常' }, { id: 'work', name: '工作' }, { id: 'game', name: '游戏' }];
  const curId = state.activeDockScene || 'default';
  const cur = scenes.find((x) => x.id === curId) || scenes[0];
  popDockScene.querySelector('.pop-text').textContent = cur ? cur.name : '日常';
}
if (popDockScene) {
  popDockScene.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (openMenu && openMenu.btn === popDockScene) { closeMenu(); return; }
    const scenes = (state && Array.isArray(state.dockScenes) && state.dockScenes.length)
      ? state.dockScenes
      : [{ id: 'default', name: '日常' }, { id: 'work', name: '工作' }, { id: 'game', name: '游戏' }];
    const cur = (state && state.activeDockScene) || 'default';
    showPopupMenu(popDockScene, scenes.map((x) => ({ value: x.id, label: x.name })), cur, (v) => {
      if (window.macShell.switchDockScene) window.macShell.switchDockScene(v);
    });
  });
}
if (btnDockSceneSave) {
  btnDockSceneSave.addEventListener('click', async () => {
    if (!window.macShell.saveDockScene) return;
    const cur = (state && state.activeDockScene) || 'default';
    btnDockSceneSave.disabled = true;
    try {
      await window.macShell.saveDockScene(cur);
      btnDockSceneSave.textContent = '已保存';
      setTimeout(() => { btnDockSceneSave.textContent = '保存当前布局'; btnDockSceneSave.disabled = false; }, 1400);
    } catch {
      btnDockSceneSave.disabled = false;
    }
  });
}
bindSwitch('sw-aibrief', 'aiBrief', { defaultOn: true });
bindSwitch('sw-airelief', 'aiRelief', { defaultOn: true });
bindSwitch('sw-perf-manual', 'perfBoostManual');
bindSwitch('sw-perf-auto', 'perfAutoGame', { defaultOn: true });
bindSwitch('sw-perf-power', 'perfPowerPlan', { defaultOn: true });
bindSwitch('sw-perf-quiet', 'perfBackgroundQuiet', { defaultOn: true });
bindSwitch('sw-dock-minapp', 'dockMinimizeIntoApp');
bindSwitch('sw-dock-hoverprev', 'dockHoverPreview', { defaultOn: true });
bindSwitch('sw-dock-flat', 'dockFlatLayout');
bindSwitch('sw-dock-recent', 'dockShowRecent');

// ── 性能加速状态与一键安全内存整理 ──
function fmtPerfMb(mb) {
  const n = Number(mb) || 0;
  return n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${Math.round(n)} MB`;
}
function renderPerfPane(p) {
  const title = document.getElementById('perf-hero-title');
  const desc = document.getElementById('perf-hero-desc');
  const trimDesc = document.getElementById('perf-trim-desc');
  if (!title || !desc || !p) return;
  if (p.active) {
    title.textContent = p.reason === 'game' ? '全屏游戏自动加速中' : '性能加速已开启';
  } else {
    title.textContent = p.perfAutoGame !== false ? '标准模式（全屏游戏自动加速）' : '标准模式';
  }
  const parts = [];
  if (p.powerName) parts.push(`电源计划：${p.powerName}${p.acOnline === false ? '（电池供电）' : ''}`);
  if (p.memTotalMb > 0) parts.push(`内存占用 ${p.memLoadPct}%（可用 ${fmtPerfMb(p.memAvailMb)} / 共 ${fmtPerfMb(p.memTotalMb)}）`);
  desc.textContent = parts.join(' · ') || '已就绪';
  if (trimDesc) {
    if (p.lastTrimAt > 0 && p.lastFreedMb > 0) {
      trimDesc.textContent = `上次已安全释放 ${fmtPerfMb(p.lastFreedMb)} · 当前可用 ${fmtPerfMb(p.memAvailMb)}`;
    } else if (p.memTotalMb > 0) {
      trimDesc.textContent = `当前已用 ${fmtPerfMb(p.memUsedMb)}，可用 ${fmtPerfMb(p.memAvailMb)}（${p.memLoadPct}%）`;
    }
  }
}
async function refreshPerfPane() {
  if (!window.macShell.perfStatus) return;
  try { renderPerfPane(await window.macShell.perfStatus()); } catch { }
}
if (window.macShell.onPerfUpdate) window.macShell.onPerfUpdate((p) => renderPerfPane(p));
document.getElementById('btn-st-perf-trim')?.addEventListener('click', async (e) => {
  const b = e.currentTarget;
  if (!window.macShell.perfTrimMemory || b.disabled) return;
  b.disabled = true;
  b.textContent = '整理中…';
  try {
    const r = await window.macShell.perfTrimMemory();
    if (r && r.status) renderPerfPane(r.status);
    b.textContent = r && r.freedMb > 0 ? `已释放 ${fmtPerfMb(r.freedMb)}` : '已整理';
  } catch {
    b.textContent = '立即整理';
  } finally {
    b.disabled = false;
    setTimeout(() => { b.textContent = '立即整理'; }, 3000);
  }
});

// ── 灵动岛 AI：服务商 / Key / 接口地址 / 模型。Key 保存后只显示前后四位；测试会真的调一次 ──
const aiKeyEl = document.getElementById('ai-key');
const aiKeyDesc = document.getElementById('ai-key-desc');
const aiTestDesc = document.getElementById('ai-test-desc');
const aiBaseEl = document.getElementById('ai-base');
const aiModelEl = document.getElementById('ai-model');
const AI_TEST_HINT = aiTestDesc.innerHTML;
let aiSt = null;
function paintAiStatus(st) {
  if (!st) return;
  aiSt = st;
  const name = st.name || 'MiniMax';
  document.querySelector('#pop-aiprov .pop-text').textContent = name;
  aiKeyDesc.innerHTML = st.hasKey ? `已保存（${esc(st.masked)}），加密存在这台电脑上` : `加密存在这台电脑上，只发给 ${esc(name)}`;
  aiKeyEl.placeholder = st.hasKey ? '已保存，要换就粘贴新的' : `粘贴 ${name} 的 API Key`;
  aiBaseEl.value = st.base || '';
  aiBaseEl.placeholder = st.needBase ? 'https://你的服务/v1' : (st.defaultBase || 'https://…/v1');
  document.getElementById('ai-base-desc').textContent = st.needBase ? '必填：OpenAI 兼容的地址，一般以 /v1 结尾' : '一般不用改；用中转或自建服务才填';
  aiModelEl.value = st.userModel || '';
  aiModelEl.placeholder = st.needModel ? '必填（比如接入点 ID）' : (st.defaultModel || '自动');
  document.getElementById('ai-model-desc').textContent = st.needModel ? '必填：在服务商后台创建的模型 / 接入点名' : (st.userModel ? '只用这个模型' : `留空自动选${st.model ? `（现在用 ${st.model}）` : '这个 Key 能用的模型'}`);
  aiTestDesc.querySelector('#ai-get-key') && (aiTestDesc.querySelector('#ai-get-key').style.display = st.keyUrl ? '' : 'none');
}
function esc(t) { return String(t || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
window.macShell.hub('assist-status').then(paintAiStatus).catch(() => { });
document.getElementById('pop-aiprov').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const btn = e.currentTarget;
  if (openMenu && openMenu.btn === btn) { closeMenu(); return; }
  const list = ((aiSt && aiSt.providers) || []).map((p) => ({ value: p.id, label: p.has ? `${p.name}（已填 Key）` : p.name }));
  showPopupMenu(btn, list, (aiSt && aiSt.provider) || 'minimax', async (v) => {
    try {
      paintAiStatus(await window.macShell.hub('assist-config', { provider: v }));
      aiTestDesc.innerHTML = AI_TEST_HINT;
      paintAiStatus(aiSt);
    } catch { }
  });
});
document.getElementById('ai-key-save').addEventListener('click', async () => {
  const v = aiKeyEl.value.trim();
  if (!v) return;
  try {
    const st = await window.macShell.hub('assist-key', v);
    aiKeyEl.value = '';
    aiTestDesc.innerHTML = AI_TEST_HINT;
    paintAiStatus(st);
  } catch { }
});
aiKeyEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('ai-key-save').click(); });
const saveAiCfg = async (k, el) => {
  const st = await window.macShell.hub('assist-config', { [k]: el.value });
  if (st && st.error) { aiTestDesc.innerHTML = `<span class="bad">${esc(st.error)}</span>`; return; }
  aiTestDesc.innerHTML = '已保存，点「测试」看看能不能连上';
  paintAiStatus(st);
};
document.getElementById('ai-base-save').addEventListener('click', () => saveAiCfg('base', aiBaseEl));
document.getElementById('ai-model-save').addEventListener('click', () => saveAiCfg('model', aiModelEl));
aiBaseEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAiCfg('base', aiBaseEl); });
aiModelEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAiCfg('model', aiModelEl); });
document.getElementById('ai-test').addEventListener('click', async () => {
  const b = document.getElementById('ai-test');
  const name = (aiSt && aiSt.name) || 'AI 服务';
  b.disabled = true;
  aiTestDesc.textContent = `正在连接 ${name}…`;
  const r = await window.macShell.hub('assist-test').catch(() => null);
  b.disabled = false;
  aiTestDesc.innerHTML = r && r.ok ? `<span class="ok">连接正常</span>，${esc(r.model || name)} 回复：${esc(r.text)}` : `<span class="bad">没连上</span>：${esc((r && r.error) || '未知错误')}`;
  window.macShell.hub('assist-status').then(paintAiStatus).catch(() => { });
});
document.getElementById('ai-test-desc').addEventListener('click', (e) => {
  if (e.target.id === 'ai-get-key') { e.preventDefault(); if (aiSt && aiSt.keyUrl) window.macShell.hub('open-url', aiSt.keyUrl); }
});
document.getElementById('btn-win-notif').addEventListener('click', () => window.macShell.launchTarget('ms-settings:notifications'));
// 桌面与程序坞 →「编辑小组件…」：打开桌面上的小组件库（没开小组件会先打开）
document.getElementById('btn-edit-widgets').addEventListener('click', () => {
  if (typeof window.macShell.editWidgets === 'function') window.macShell.editWidgets();
});

document.querySelectorAll('.appear-opt').forEach((o) => {
  o.addEventListener('click', async () => {
    const mode = o.getAttribute('data-mode');
    document.querySelectorAll('.appear-opt').forEach((x) => x.classList.toggle('sel', x === o));
    if (state && state.settings) state.settings.themeMode = mode;
    // 本窗口先换上（不等主进程广播），自动模式按主进程解析出来的结果
    if (mode !== 'auto') document.body.classList.toggle('theme-light', mode === 'light');
    await window.macShell.updateSettings({ themeMode: mode });
    if (mode === 'auto') {
      try {
        const t = await window.macShell.getResolvedTheme();
        document.body.classList.toggle('theme-light', t === 'light');
      } catch {}
    }
  });
});

// ── 软件更新 ──
const statusEl = document.getElementById('upd-status-text');
const heroEl = document.getElementById('upd-hero');
const notesEl = document.getElementById('upd-notes');
const notesTextEl = document.getElementById('upd-notes-text');
const progWrap = document.getElementById('upd-prog-wrap');
const progFill = document.getElementById('upd-prog-fill');
const btnCheck = document.getElementById('btn-check-upd');
const btnApply = document.getElementById('btn-apply-upd');
const badgeEl = document.getElementById('nav-upd-badge');
const lastCheckEl = document.getElementById('upd-last-check');

let updating = false;

function renderLastCheck() {
  const ts = Number(localStorage.getItem('mg-last-update-check') || 0);
  if (!ts) { lastCheckEl.textContent = ''; return; }
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  lastCheckEl.textContent = `上次检查：${sameDay ? '今天' : `${d.getMonth() + 1}月${d.getDate()}日`} ${hm}`;
}

async function runCheck() {
  if (updating) return;
  btnCheck.disabled = true;
  heroEl.classList.add('checking');
  statusEl.textContent = '正在检查更新…';
  notesEl.classList.remove('show');
  btnApply.style.display = 'none';
  progWrap.classList.remove('show');

  let res = null;
  try { res = await window.macShell.checkForUpdates(); } catch (e) { res = { ok: false, error: e && e.message }; }
  btnCheck.disabled = false;
  heroEl.classList.remove('checking');

  if (!res || !res.ok) {
    statusEl.textContent = `无法检查更新：${(res && res.error) || '未知错误'}`;
    return;
  }
  localStorage.setItem('mg-last-update-check', String(Date.now()));
  renderLastCheck();
  if (res.hasUpdate && res.manifest) {
    latestManifest = res.manifest;
    badgeEl.classList.add('show');
    document.getElementById('nav-upd')?.classList.remove('upd-none');
    syncNavActive();
    const size = res.manifest.size ? ` · ${(res.manifest.size / 1024 / 1024).toFixed(1)} MB` : '';
    document.getElementById('upd-ver-title').textContent = `MacGlass ${res.manifest.version}`;
    statusEl.textContent = `有可用更新${size}（当前 ${res.currentVersion}）`;
    notesTextEl.textContent = res.manifest.notes || '';
    notesEl.classList.toggle('show', Boolean(res.manifest.notes));
    btnApply.textContent = '立即更新';
    btnApply.disabled = false;
    btnApply.style.display = 'inline-block';
  } else {
    latestManifest = null;
    badgeEl.classList.remove('show');
    document.getElementById('nav-upd')?.classList.add('upd-none');
    syncNavActive();
    document.getElementById('upd-ver-title').textContent = `MacGlass ${res.currentVersion}`;
    statusEl.textContent = 'MacGlass 已是最新版本';
  }
}

btnCheck.addEventListener('click', runCheck);

btnApply.addEventListener('click', async () => {
  if (!latestManifest || updating) return;
  updating = true;
  btnApply.disabled = true;
  btnCheck.disabled = true;
  btnApply.textContent = '正在更新…';
  progWrap.classList.add('show');
  progFill.style.width = '3%';
  statusEl.textContent = `正在下载 MacGlass ${latestManifest.version}…`;

  let res = null;
  try { res = await window.macShell.downloadAndApplyUpdate(latestManifest); } catch (e) { res = { ok: false, error: e && e.message }; }
  if (!res || !res.ok) {
    updating = false;
    btnApply.disabled = false;
    btnCheck.disabled = false;
    btnApply.textContent = '再试一次';
    progWrap.classList.remove('show');
    statusEl.textContent = `更新失败：${(res && res.error) || '下载中断'}`;
  } else {
    progFill.style.width = '100%';
    statusEl.textContent = `已装好 ${res.version}，MacGlass 正在重新打开…`;
  }
});

window.macShell.onUpdateProgress((p) => {
  if (!p) return;
  progWrap.classList.add('show');
  progFill.style.width = `${p.percent || 0}%`;
  if (p.stage === 'downloading') {
    const mb = p.totalBytes ? ` · ${(p.received / 1024 / 1024).toFixed(1)} / ${(p.totalBytes / 1024 / 1024).toFixed(1)} MB` : '';
    statusEl.textContent = `正在下载 ${p.percent || 0}%${mb}`;
  } else if (p.stage === 'verified' || p.stage === 'installing') {
    statusEl.textContent = '下载完成，正在安装…';
  } else if (p.stage === 'restarting') {
    statusEl.textContent = `已装好 ${p.version || ''}，MacGlass 正在重新打开…`;
  }
});

window.macShell.onSettingsOpen((pane) => {
  if (pane) switchPane(pane);
});

function prettyOs(v) {
  const m = /NT\s+(\d+)\.(\d+)\.(\d+)/.exec(v || '');
  if (!m) return v || 'Windows';
  const build = Number(m[3]);
  if (m[1] === '10') return `${build >= 22000 ? 'Windows 11' : 'Windows 10'}（版本 ${build}）`;
  return v;
}

async function init() {
  showPane(currentPane);
  state = await window.macShell.getState();
  renderState();
  renderLastCheck();

  const ver = await window.macShell.getAppVersion();
  document.getElementById('st-ver-side').textContent = `版本 ${ver}`;
  document.getElementById('upd-ver-title').textContent = `MacGlass ${ver}`;
  document.getElementById('st-about-ver').textContent = ver;
  document.getElementById('st-about-sub').textContent = `MacGlass ${ver}`;

  const t = await window.macShell.getResolvedTheme();
  document.body.classList.toggle('theme-light', t === 'light');
  window.macShell.onThemeUpdate((theme) => document.body.classList.toggle('theme-light', theme === 'light'));
  window.macShell.onStateUpdate((st) => {
    state = st;
    scCatalog = null; // 快捷键自定义可能已变
    renderState();
    if (currentPane === 'menubar') refreshTrayVis(); // 在菜单栏 / 抽屉里改了显示隐藏，这里的开关跟着变
  });

  // 关于本机的显示器里放当前壁纸
  const setAboutWall = (w) => {
    ['ab-wall-img', 'art-wp-image'].forEach((id) => {
      const im = document.getElementById(id);
      if (!im) return;
      if (w && w.dataUrl) im.setAttribute('href', w.dataUrl); else im.removeAttribute('href');
    });
  };
  if (window.macShell.getWallpaper) window.macShell.getWallpaper().then(setAboutWall).catch(() => { });
  if (window.macShell.onWallpaperUpdate) window.macShell.onWallpaperUpdate(setAboutWall);

  let info = null;
  try { info = await window.macShell.getAboutInfo(); } catch { info = null; }
  if (info) {
    document.getElementById('st-about-title').textContent = info.machineName || 'Windows PC';
    document.getElementById('st-about-name').textContent = info.machineName || '--';
    document.getElementById('st-about-hw').textContent = info.cpuCount ? `${info.cpuCount} 个逻辑处理器` : '--';
    document.getElementById('st-about-ram').textContent = info.totalRamGb ? `${Math.round(info.totalRamGb)} GB` : '--';
    document.getElementById('st-about-res').textContent = info.resolution || '--';
    document.getElementById('st-about-os').textContent = prettyOs(info.osVersion);
  } else {
    document.getElementById('st-about-hw').textContent = '--';
  }
}

init();


// ── 菜单栏：右上角哪些应用图标显示、哪些收进「›」（和菜单栏、抽屉用同一份 hiddenTrayApps） ──
// 名字规则和 menubar.js 的 trayAppName 一样（两个页面不共用脚本，改一边记得改另一边）
function trayCleanLabel(x) {
  let t = String(x || '').split(/[，,（(—–\n]|\s-\s/)[0].trim();
  t = t.replace(/\s*(服务程序|后台服务|托盘程序|托盘|助手程序|系统托盘|tray( app)?|helper|service|daemon|agent|launcher|systray)$/i, '').trim();
  return t.replace(/[_\-\s]+(tray|helper|service|daemon|agent)$/i, '').trim();
}
function trayNameLike(t) {
  if (!t || t.length > 16) return false;
  if (/[:：%]|\d+\.\d+|https?:|已连接|正在|未连接|音量/.test(t)) return false;
  return /[一-龥A-Za-z]/.test(t);
}
function trayVisName(ic) {
  const proc = String(ic.processName || '');
  if (proc.toLowerCase() === 'explorer') return String(ic.tip || '').split(/\r?\n/)[0].trim() || '系统图标';
  const tip = trayCleanLabel(String(ic.tip || '').split('\n')[0]);
  const desc = trayCleanLabel(ic.appName || '');
  const descIsRaw = !desc || desc.toLowerCase() === proc.toLowerCase();
  if (trayNameLike(tip) && (descIsRaw || /[一-龥]/.test(tip) || tip.length <= desc.length)) return tip;
  if (!descIsRaw && desc.length <= 20) return desc;
  if (trayNameLike(tip)) return tip;
  return trayCleanLabel(proc) || proc || '应用';
}
function trayVisKey(ic) { return `${ic.processName || ''}:${ic.guid || ic.uid}`.toLowerCase(); }
// var：showPane 在脚本前面就会被调用（打开设置时直接跳到这页），let 在这之前用会报错
var trayVisTimer = null;
var trayVisFp = '';
var trayVisIcons = [];
async function refreshTrayVis() {
  clearTimeout(trayVisTimer);
  let icons = null;
  try { icons = await window.macShell.getTrayIcons(); } catch { }
  icons = (Array.isArray(icons) ? icons : []).filter((ic) => ic && !ic.hidden);
  // 同一个应用的多个图标（比如两个窗口各一个）都列出来，名字后面带上提示的第二段区分
  trayVisIcons = icons;
  const hidden = new Set(((state && state.hiddenTrayApps) || []).map((x) => String(x).toLowerCase()));
  const fp = JSON.stringify([icons.map((ic) => [trayVisKey(ic), trayVisName(ic), (ic.png || '').length]), [...hidden]]);
  if (fp !== trayVisFp) {
    trayVisFp = fp;
    const list = document.getElementById('tray-vis-list');
    list.innerHTML = '';
    icons.forEach((ic) => {
      const key = trayVisKey(ic);
      const row = document.createElement('div');
      row.className = 'st-row';
      const left = document.createElement('div');
      left.className = 'tray-vis-left';
      const ico = document.createElement('div');
      ico.className = 'tray-vis-ico';
      const name = trayVisName(ic);
      if (ic.png) { const img = document.createElement('img'); img.src = ic.png; img.alt = ''; img.draggable = false; ico.appendChild(img); }
      else { const sp = document.createElement('span'); sp.textContent = name.slice(0, 1); ico.appendChild(sp); }
      const nm = document.createElement('span');
      nm.className = 'tray-vis-name st-row-label';
      nm.textContent = name;
      nm.title = [ic.appName, ic.tip].filter(Boolean).join('\n');
      left.append(ico, nm);
      const sw = document.createElement('div');
      sw.className = 'mac-switch' + (hidden.has(key) ? '' : ' on');
      sw.addEventListener('click', () => {
        const show = !sw.classList.contains('on');
        sw.classList.toggle('on', show);
        window.macShell.setTrayAppVisibility(key, show ? 'show' : 'hide');
      });
      row.append(left, sw);
      list.appendChild(row);
    });
    list.style.display = icons.length ? '' : 'none';
    document.getElementById('tray-vis-empty').style.display = icons.length ? 'none' : '';
  }
  // 停在这页且窗口可见时跟着变（窗口隐藏时暂停轮询，省电省 CPU）
  if (currentPane === 'menubar' && !document.hidden) trayVisTimer = setTimeout(refreshTrayVis, 2000);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopTrayVis();
  else if (currentPane === 'menubar' && !trayVisTimer) refreshTrayVis();
});
function stopTrayVis() { clearTimeout(trayVisTimer); trayVisTimer = null; }
async function trayVisAll(show) {
  const keys = trayVisIcons.map(trayVisKey);
  if (!keys.length) return;
  if (window.macShell.setTrayAppVisibilityBulk) await window.macShell.setTrayAppVisibilityBulk(keys, show ? 'show' : 'hide');
  else for (const k of keys) await window.macShell.setTrayAppVisibility(k, show ? 'show' : 'hide');
  trayVisFp = '';
  setTimeout(refreshTrayVis, 60);
}
document.getElementById('btn-tray-showall').addEventListener('click', () => trayVisAll(true));
document.getElementById('btn-tray-hideall').addEventListener('click', () => trayVisAll(false));


// ── 冲突与兼容：每条写清是什么、为什么、怎么解决，能一键处理 ──
let conflicts = [];
const CONFLICT_BTNS = {
  quit: { label: '退出这个软件', primary: true },
  'open-contrast': { label: '打开对比度设置', primary: true },
  'desk-resume': { label: '已处理，重新排列', primary: true },
  'mac-desktop-off': { label: '不再排列桌面图标' },
};
function conflictAgo(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return '刚刚发现';
  if (m < 60) return `${m} 分钟前发现`;
  return `${Math.round(m / 60)} 小时前发现`;
}
function renderConflicts() {
  const list = document.getElementById('conflict-list');
  const empty = document.getElementById('conflict-empty');
  const badge = document.getElementById('nav-conflict-badge');
  const live = conflicts.filter((c) => !c.ignored);
  if (badge) { badge.textContent = String(live.length); badge.classList.toggle('show', live.length > 0); }
  const heroIco = document.getElementById('conflict-hero-ico');
  const heroTitle = document.getElementById('conflict-hero-title');
  if (heroIco && heroTitle) {
    heroIco.classList.toggle('ico-green', !live.length);
    heroIco.classList.toggle('ico-orange', live.length > 0);
    heroIco.querySelector('use').setAttribute('href', live.length ? '#i-warn' : '#i-okbig');
    heroTitle.textContent = live.length ? `发现 ${live.length} 个冲突` : '没有发现冲突';
  }
  if (!list) return;
  list.innerHTML = '';
  empty.style.display = conflicts.length ? 'none' : '';
  for (const c of conflicts) {
    const card = document.createElement('div');
    card.className = 'st-group conflict-card' + (c.ignored ? ' ignored' : '');
    const head = document.createElement('div');
    head.className = 'conflict-head';
    const t = document.createElement('div');
    t.className = 'conflict-title';
    t.textContent = (c.ignored ? '（已不再提醒）' : '') + c.title;
    const tm = document.createElement('div');
    tm.className = 'conflict-time';
    tm.textContent = conflictAgo(c.at);
    head.append(t, tm);
    card.appendChild(head);
    const line = (k, v) => { if (!v) return; const d = document.createElement('div'); d.className = 'conflict-line'; const b = document.createElement('b'); b.textContent = k; d.append(b, document.createTextNode(v)); card.appendChild(d); };
    if (c.procs && c.procs.length) line('正在运行', [...new Set(c.procs.map((p) => p.name))].join('、'));
    line('为什么冲突', c.why || (c.fix ? '' : c.body));
    line('怎么解决', c.fix);
    const btns = document.createElement('div');
    btns.className = 'conflict-btns';
    const mk = (label, primary, fn) => { const b = document.createElement('button'); b.className = 'mac-btn' + (primary ? ' primary' : ''); b.textContent = label; b.addEventListener('click', async () => { b.disabled = true; try { await fn(); } finally { b.disabled = false; } }); btns.appendChild(b); };
    const act = async (a) => { const r = await window.macShell.conflictAction(c.key, a); if (Array.isArray(r)) { conflicts = r; renderConflicts(); } };
    mk(c.ignored ? '恢复提醒' : '不再提醒', false, () => act(c.ignored ? 'unignore' : 'ignore'));
    for (const a of c.actions || []) { const d = CONFLICT_BTNS[a]; if (d) mk(d.label, d.primary, () => act(a)); }
    card.appendChild(btns);
    list.appendChild(card);
  }
}
async function loadConflicts() {
  try { const r = await window.macShell.getConflicts(); if (Array.isArray(r)) conflicts = r; } catch { }
  renderConflicts();
}
if (window.macShell.onConflictsUpdate) window.macShell.onConflictsUpdate((r) => { if (Array.isArray(r)) { conflicts = r; renderConflicts(); } });
document.getElementById('btn-conflict-recheck')?.addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true; b.textContent = '检查中…';
  try { const r = await window.macShell.conflictAction('', 'recheck'); if (Array.isArray(r)) conflicts = r; } catch { }
  b.disabled = false; b.textContent = '重新检查';
  renderConflicts();
});
loadConflicts();

// ── 时光机快照与全量配置迁移 ──
function fmtSnapTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
async function loadSnapshots() {
  const listEl = document.getElementById('tm-snap-list');
  if (!listEl || !window.macShell.listSnapshots) return;
  let snaps = [];
  try { snaps = await window.macShell.listSnapshots(); } catch { snaps = []; }
  listEl.innerHTML = '';
  if (!Array.isArray(snaps) || !snaps.length) {
    const emp = document.createElement('div');
    emp.className = 'tm-snap-empty';
    emp.textContent = '暂无历史快照；点击右上角「立即快照」，或在切换场景 / 图标包 / 小组件时会自动留存';
    listEl.appendChild(emp);
    return;
  }
  snaps.slice(0, 6).forEach((sn) => {
    const row = document.createElement('div');
    row.className = 'tm-snap-row';
    const info = document.createElement('div');
    const t = document.createElement('div');
    t.className = 'tm-snap-title';
    t.textContent = sn.label || '配置快照';
    const meta = document.createElement('div');
    meta.className = 'tm-snap-meta';
    meta.textContent = `${fmtSnapTime(sn.createdAt)}${sn.summary ? ` · ${sn.summary}` : ''}`;
    info.append(t, meta);
    const btn = document.createElement('button');
    btn.className = 'mac-btn';
    btn.textContent = '还原';
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = '还原中…';
      try {
        const res = await window.macShell.restoreSnapshot(sn.id);
        const desc = document.getElementById('tm-status-desc');
        if (desc) desc.textContent = res && res.ok ? `已还原快照「${sn.label || ''}」，并已自动保留还原前备份` : (res && res.error) || '还原失败';
        await loadSnapshots();
      } finally {
        btn.disabled = false; btn.textContent = '还原';
      }
    });
    row.append(info, btn);
    listEl.appendChild(row);
  });
}
document.getElementById('btn-tm-snap')?.addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true; b.textContent = '保存中…';
  try {
    const res = await window.macShell.createSnapshot('手动快照');
    const desc = document.getElementById('tm-status-desc');
    if (desc) desc.textContent = res && res.ok ? '已创建当前布局与外观的时光机快照' : (res && res.error) || '创建失败';
    await loadSnapshots();
  } finally {
    b.disabled = false; b.textContent = '立即快照';
  }
});
document.getElementById('btn-tm-export')?.addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true;
  try {
    const res = await window.macShell.exportConfig();
    const desc = document.getElementById('tm-status-desc');
    if (desc && res && !res.canceled) desc.textContent = res.ok ? `已导出配置至 ${res.filePath}` : (res.error || '导出失败');
  } finally {
    b.disabled = false;
  }
});
document.getElementById('btn-tm-import')?.addEventListener('click', async (e) => {
  const b = e.currentTarget; b.disabled = true;
  try {
    const res = await window.macShell.importConfig();
    const desc = document.getElementById('tm-status-desc');
    if (desc && res && !res.canceled) {
      desc.textContent = res.ok ? '已导入配置并实时生效（导入前状态已自动留存快照）' : (res.error || '导入失败');
      if (res.ok) await loadSnapshots();
    }
  } finally {
    b.disabled = false;
  }
});
loadSnapshots();

// ── 自定义全局快捷键 ──
let scCatalog = null;
let scRecordingId = null;
let scStatusTimer = null;

function scKeysHtml(accel) {
  if (!accel) return '<span class="sc-empty">未设置</span>';
  const parts = String(accel).split('+').filter(Boolean);
  const label = {
    CommandOrControl: 'Ctrl', Control: 'Ctrl', Ctrl: 'Ctrl',
    Alt: 'Alt', Shift: 'Shift', Super: 'Win', Meta: 'Win',
    Space: 'Space', Return: '↵', Enter: '↵', Escape: 'Esc', Esc: 'Esc',
    Left: '←', Right: '→', Up: '↑', Down: '↓', Backspace: '⌫', Delete: 'Del',
  };
  const html = [];
  parts.forEach((p, i) => {
    if (i) html.push('<i>+</i>');
    html.push(`<kbd>${label[p] || p}</kbd>`);
  });
  return `<span class="keys">${html.join('')}</span>`;
}

function scEventPayload(e) {
  return {
    key: e.key,
    code: e.code,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    metaKey: e.metaKey,
  };
}

async function ensureShortcutCatalog() {
  if (scCatalog) return scCatalog;
  try { scCatalog = await window.macShell.getShortcutCatalog(); } catch { scCatalog = null; }
  return scCatalog;
}

function stopShortcutRecording() {
  scRecordingId = null;
  document.querySelectorAll('.sc-edit.recording').forEach((el) => el.classList.remove('recording'));
  document.querySelectorAll('.sc-edit .sc-rec').forEach((el) => { el.style.display = 'none'; });
  document.querySelectorAll('.sc-edit .sc-keys-slot').forEach((el) => { el.style.display = ''; });
}

function showShortcutStatus(msg, isErr) {
  const foot = document.querySelector('#pane-shortcuts .st-footnote');
  if (!foot) return;
  clearTimeout(scStatusTimer);
  if (!foot.dataset.base) foot.dataset.base = foot.textContent;
  foot.textContent = msg || foot.dataset.base;
  foot.style.color = isErr ? '#ff453a' : '';
  if (msg) {
    scStatusTimer = setTimeout(() => {
      foot.textContent = foot.dataset.base;
      foot.style.color = '';
    }, 2800);
  }
}

async function renderShortcutEditor() {
  const host = document.getElementById('sc-custom-list');
  if (!host) return;
  const cat = await ensureShortcutCatalog();
  if (!cat || !Array.isArray(cat.defs)) {
    host.innerHTML = '<div class="st-row"><div class="st-row-desc">快捷键列表加载失败</div></div>';
    return;
  }
  const custom = (state && state.settings && state.settings.customShortcuts) || cat.custom || {};
  // 与主进程 mergeShortcuts 一致：未改用默认；显式 '' 表示禁用
  const resolved = { ...(cat.defaults || {}) };
  for (const id of Object.keys(cat.defaults || {})) {
    if (Object.prototype.hasOwnProperty.call(custom, id)) resolved[id] = custom[id];
  }

  const groups = new Map();
  for (const def of cat.defs) {
    const g = def.category || '其它';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(def);
  }

  const wasRecording = scRecordingId;
  host.innerHTML = '';
  for (const [catName, defs] of groups) {
    const title = document.createElement('div');
    title.className = 'st-section-title';
    title.style.cssText = 'padding:10px 14px 2px;margin:0;';
    title.textContent = catName;
    host.appendChild(title);
    for (const def of defs) {
      const accel = resolved[def.id] || '';
      const isCustom = Object.prototype.hasOwnProperty.call(custom, def.id);
      const isCleared = isCustom && !accel;
      const row = document.createElement('div');
      row.className = `sc-edit${isCustom ? ' custom' : ''}${wasRecording === def.id ? ' recording' : ''}`;
      row.dataset.id = def.id;
      row.dataset.search = `${def.search || ''} ${def.label}`.trim();
      const main = document.createElement('div');
      main.className = 'sc-main';
      let desc = '';
      if (isCleared) desc = '<div class="st-row-desc">已清除（不会触发）</div>';
      else if (isCustom) desc = '<div class="st-row-desc">已自定义</div>';
      main.innerHTML = `<div class="st-row-label">${def.label}</div>${desc}`;
      const wrap = document.createElement('div');
      wrap.className = 'sc-keys-wrap';
      const rec = document.createElement('span');
      rec.className = 'sc-rec';
      rec.textContent = '按下新快捷键…';
      rec.style.display = wasRecording === def.id ? '' : 'none';
      const slot = document.createElement('span');
      slot.className = 'sc-keys-slot';
      slot.innerHTML = scKeysHtml(accel);
      slot.style.display = wasRecording === def.id ? 'none' : '';
      const actions = document.createElement('div');
      actions.className = 'sc-actions';

      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'sc-act danger';
      clearBtn.textContent = '清除';
      clearBtn.title = '清除后该项不再响应快捷键';
      clearBtn.disabled = !accel;
      clearBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        stopShortcutRecording();
        const res = await window.macShell.setShortcut(def.id, '');
        scCatalog = null;
        if (!res || !res.ok) { showShortcutStatus('清除失败', true); return; }
        state = await window.macShell.getState();
        renderShortcutEditor();
        showShortcutStatus(`已清除「${def.label}」`);
      });

      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'sc-act';
      reset.textContent = '默认';
      reset.title = '恢复此项默认快捷键';
      reset.disabled = !isCustom;
      reset.addEventListener('click', async (e) => {
        e.stopPropagation();
        stopShortcutRecording();
        const defAccel = (cat.defaults || {})[def.id] || '';
        const res = await window.macShell.setShortcut(def.id, defAccel);
        if (!res || !res.ok) {
          showShortcutStatus(res && res.error === 'conflict' ? `与「${res.conflict.label}」冲突` : '恢复失败', true);
          return;
        }
        scCatalog = null;
        state = await window.macShell.getState();
        renderShortcutEditor();
        showShortcutStatus(`已恢复「${def.label}」默认快捷键`);
      });

      actions.append(clearBtn, reset);
      wrap.append(rec, slot, actions);
      row.append(main, wrap);
      row.addEventListener('click', () => {
        if (scRecordingId === def.id) { stopShortcutRecording(); return; }
        stopShortcutRecording();
        scRecordingId = def.id;
        row.classList.add('recording');
        rec.style.display = '';
        slot.style.display = 'none';
        showShortcutStatus(`正在为「${def.label}」录制快捷键…（Backspace 清除）`);
      });
      host.appendChild(row);
    }
  }
  if (wasRecording) {
    const still = host.querySelector(`.sc-edit[data-id="${wasRecording}"]`);
    if (still) scRecordingId = wasRecording;
    else stopShortcutRecording();
  }
}

document.addEventListener('keydown', async (e) => {
  if (!scRecordingId || currentPane !== 'shortcuts') return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;

  if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
    stopShortcutRecording();
    showShortcutStatus('已取消');
    return;
  }
  if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
    const id = scRecordingId;
    stopShortcutRecording();
    const res = await window.macShell.setShortcut(id, '');
    scCatalog = null;
    if (!res || !res.ok) { showShortcutStatus('清除失败', true); return; }
    state = await window.macShell.getState();
    renderShortcutEditor();
    showShortcutStatus('已清除该项快捷键');
    return;
  }

  const accel = await window.macShell.accelFromKeyEvent(scEventPayload(e));
  if (!accel) return; // 还在按修饰键
  const id = scRecordingId;
  stopShortcutRecording();
  const res = await window.macShell.setShortcut(id, accel);
  scCatalog = null;
  if (!res || !res.ok) {
    if (res && res.error === 'conflict') showShortcutStatus(`与「${res.conflict.label}」冲突，未更改`, true);
    else showShortcutStatus(res && res.error === 'invalid' ? '无效的快捷键' : '设置失败', true);
    renderShortcutEditor();
    return;
  }
  state = await window.macShell.getState();
  renderShortcutEditor();
  showShortcutStatus('快捷键已更新');
}, true);

document.getElementById('btn-sc-reset')?.addEventListener('click', async () => {
  stopShortcutRecording();
  const res = await window.macShell.resetShortcuts();
  scCatalog = null;
  if (!res || !res.ok) { showShortcutStatus('恢复失败', true); return; }
  state = await window.macShell.getState();
  renderShortcutEditor();
  showShortcutStatus('已全部恢复为默认快捷键');
});
