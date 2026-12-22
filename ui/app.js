'use strict';

const api = window.mcii;
const icons = window.mciiIcons;
const flags = window.mciiFlags;
const ui = window.mciiUI;
const pagination = window.mciiPagination;
const $ = id => document.getElementById(id);

function loadJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJsonStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function errorMessage(error, fallback = '操作失败') {
  if (!error) return fallback;
  if (typeof error === 'string') return error.trim() || fallback;
  if (typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  const str = String(error).trim();
  return str && str !== '[object Object]' ? str : fallback;
}

const USER_TEST_CACHE_PREFIX = 'mcii:userTestCache:v1:';
let userTestCacheSaveTimer = null;

function userTestCacheKey(userId = state.user?.id) {
  return `${USER_TEST_CACHE_PREFIX}${window.mciiAllNodes?.scopeCachePrefix?.() || ''}${userId ?? 'anon'}`;
}

function flushUserTestCache(userId = state.user?.id) {
  if (userTestCacheSaveTimer) {
    clearTimeout(userTestCacheSaveTimer);
    userTestCacheSaveTimer = null;
  }
  const key = userTestCacheKey(userId);
  const byIdEntries = [...state.results.entries()].slice(-2000);
  const byId = Object.fromEntries(byIdEntries.map(([id, r]) => [id, {
    id,
    outcome: r.outcome,
    delay: r.delay ?? null,
    exitIp: r.exitIp ?? null,
    exitCountry: r.exitCountry ?? null,
    ipQuality: r.ipQuality ?? null,
    testedAt: r.testedAt || Date.now()
  }]));
  const byNameEntries = [...state.proxyOfflineDelays.entries()].slice(-2000);
  const byName = Object.fromEntries(byNameEntries.map(([name, delay]) => [name, {
    delay,
    testedAt: Date.now()
  }]));
  saveJsonStorage(key, { byId, byName });
}

function scheduleSaveUserTestCache() {
  if (userTestCacheSaveTimer) return;
  const uid = state.user?.id;
  userTestCacheSaveTimer = setTimeout(() => flushUserTestCache(uid), 60);
}

function loadUserTestCache(userId = state.user?.id) {
  const cached = loadJsonStorage(userTestCacheKey(userId), null);
  if (!cached || typeof cached !== 'object') return;
  if (cached.byId && typeof cached.byId === 'object') {
    for (const [id, entry] of Object.entries(cached.byId)) {
      if (id && entry && typeof entry.outcome === 'string') {
        state.results.set(id, { ...entry, id });
      }
    }
  }
  if (cached.byName && typeof cached.byName === 'object') {
    for (const [name, entry] of Object.entries(cached.byName)) {
      if (name && typeof entry?.delay === 'number') {
        state.proxyOfflineDelays.set(name, entry.delay);
      }
    }
  }
}

function saveNodeTestResult(nodeId, result, proxyName = null) {
  if (!nodeId || !result) return;
  const entry = { ...result, id: nodeId, testedAt: Date.now() };
  state.results.set(nodeId, entry);
  const d = entry.outcome === 'pass' ? (entry.delay ?? 1) : 0;
  if (proxyName) {
    state.proxyOfflineDelays.set(proxyName, d);
  } else {
    for (const [name, meta] of state.proxyNodeMeta) {
      if (meta?.id === nodeId) {
        state.proxyOfflineDelays.set(name, d);
      }
    }
  }
  scheduleSaveUserTestCache();
}

function saveProxyDelay(name, delay) {
  if (!name) return;
  const cleanDelay = typeof delay === 'number' && delay > 0 ? delay : 0;
  state.proxyOfflineDelays.set(name, cleanDelay);
  if (state.proxyGroups?.delays) {
    state.proxyGroups.delays[name] = cleanDelay;
  }
  const meta = state.proxyNodeMeta.get(name);
  if (meta?.id) {
    const prev = state.results.get(meta.id);
    state.results.set(meta.id, {
      id: meta.id,
      outcome: cleanDelay > 0 ? 'pass' : 'timeout',
      delay: cleanDelay > 0 ? cleanDelay : undefined,
      exitIp: prev?.exitIp ?? undefined,
      exitCountry: prev?.exitCountry ?? meta.exitCountry ?? undefined,
      ipQuality: prev?.ipQuality ?? undefined,
      testedAt: Date.now()
    });
  }
  scheduleSaveUserTestCache();
}

const MIRROR_META = {
  'mcii-cdn': { name: 'MCII 官方 CDN', domain: '高速直连镜像' },
  'hk-gh-proxy': { name: 'GH-Proxy 香港源', domain: 'hk.gh-proxy.org' },
  ghfile: { name: 'GHFile 加速源', domain: 'ghfile.geekertao.top' },
  'wget-la': { name: 'Wget.la 加速源', domain: 'wget.la' },
  'gh-proxy-org': { name: 'GH-Proxy 主站源', domain: 'gh-proxy.org' },
  'gh-proxy': { name: 'GH-Proxy 备用源', domain: 'gh-proxy.com' },
  official: { name: 'GitHub 官方源', domain: 'github.com' },
  ghfast: { name: 'GHFast 加速源', domain: 'ghfast.top' }
};
const INSTALL_PHASE_LABELS = {
  connecting: '正在连接下载源…',
  downloading: '正在下载安装包…',
  verifying: '正在校验 SHA-256 与可执行文件…',
  complete: '安装与校验完成'
};
const SOURCE_STATUS_LABELS = {
  current: ['当前可用', 'is-ok'],
  changed: ['来源已更新', 'is-warn'],
  source_unavailable: ['来源已下架', 'is-bad'],
  legacy: ['历史快照', 'is-warn']
};
const MATCH_VIA_LABELS = {
  id: '指纹精确匹配',
  credentials: '凭据自动匹配',
  name: '名称自动匹配'
};
const NODE_STATUS_LABELS = {
  available: '可用',
  missing: '节点已缺失',
  ambiguous: '匹配存在歧义',
  source_unavailable: '所属来源已下架'
};
const RULE_GROUP_COUNTRY_CODES = ['JP', 'HK', 'TW', 'SG', 'US', 'GB', 'DE', 'KR', 'NL', 'FR', 'CA', 'AU'];

const state = {
  tab: 'discover',
  user: null,
  register: false,
  cards: [],
  next: null,
  chosen: new Map(),
  discoverFilters: {
    countries: [],
    provider: '',
    providerLabel: '',
    favorites: false,
    exclusive: false,
    sort: 'availability',
    query: ''
  },
  providersCache: [],
  discoverPage: 1,
  discoverTotal: 0,
  discoverTotalPages: 1,
  discoverScrollTop: 0,
  lastOpenedId: null,
  pullCache: new Map(), // sourceId -> { version, etag, nodes, fetchedAt }
  catalogCache: new Map(), // filter+page key -> { at, data }
  detailsCache: new Map(), // sourceId:version:page:countries -> { at, snapshot }
  tabFetchedAt: {},
  editSource: null,
  settings: {
    testConcurrency: 32,
    mixedPort: 17890,
    outboundMode: 'rule',
    updateSource: 'auto',
    updateRepo: 'LectWolf/MciiNodeHub',
    autoCheckUpdate: true
  },
  proxy: {
    running: false,
    mode: 'rule',
    systemProxy: false,
    tunEnabled: false,
    tunElevated: false,
    mixedPort: 17890,
    upRate: 0,
    downRate: 0,
    upTotal: 0,
    downTotal: 0,
    connections: 0,
    telemetrySentCount: 0
  },
  proxyGroups: null,
  proxyGroupsMode: 'none', // 'live' | 'offline-sub' | 'offline-compose' | 'none'
  proxyGroupsTitle: '',
  proxyActiveTabGroup: 'MCII节点共享',
  proxyPrefs: loadJsonStorage('mcii:proxyDisplayPrefs', {
    style: 'list',
    sort: 'default',
    cols: 'auto',
    size: 'medium',
    iconStyle: 'standard',
    hideTimeout: false
  }),
  proxyTestSources: [],
  proxyNodeMeta: new Map(), // nodeName -> { id, exitCountry, protocol, sourceId, sourceVersion, providerId }
  proxyOfflineDelays: new Map(), // nodeName -> delay (number; 0 = timeout/fail)
  activeSubscriptionId: localStorage.getItem('mcii:activeSubId') || null,
  offlineGroupSelections: loadJsonStorage('mcii:offlineGroupSel', {}),
  subDetail: null, // { sub, data, sourceFilter, filter, page, pulledBySource: Map }
  discoverTests: new Map(),

  detail: null,
  detailSeq: 0,
  detailStatsExpanded: false,
  detailCountries: [],
  detailFilter: '',
  detailPicked: new Set(),

  compose: {
    view: 'sources', // 'sources' | 'nodes'
    sources: new Map(), // sourceId -> { id, title, provider, providerId, version, status, kind, fetchedAt, availableNodes, selectedEntries }
    editingSubId: null,
    editingSubTitle: '',
    profileId: '0',
    legacy: false,
    page: 0
  },

  testingNodes: new Set(),
  results: new Map(),
  draft: null,
  self: null,
  defaultKeywords: null,
  keywordsMode: 'default', // 'default' | 'custom' | 'empty'
  subscriptions: [],
  subSelectionCache: new Map(), // subId -> { updatedAt, fetchedAt, data }
  subYamlCache: new Map(), // subId -> { updatedAt, fetchedAt, yaml }
  catalogCountries: [], // [{ code, count }]
  mySources: [],

  ruleProfiles: [],
  ruleProfileCache: new Map(), // id -> profile
  activeRuleId: '0',
  editingRule: null,
  ruleDraftDirty: false,
  ruleTab: 'groups', // 'groups' | 'rules'
  ruleSearch: '',
  ruleTargetFilter: '',
  ruleRawMode: false,
  rulePage: 0,

  engineMirrors: [],
  engineMirrorsProbed: false,
  engineMirrorsProbing: false,
  selectedMirror: null,
  engineInstalling: false,
  updateMirrors: [],
  updateMirrorsProbed: false,
  selectedUpdateMirror: 'auto',
  updateInfo: null,
  updateChecking: false,
  updateInstalling: false,
  updateHasNotified: false,
  authMode: 'login',
  authOptions: {
    registrationEnabled: true,
    requireEmail: false,
    emailEnabled: false,
    providers: [],
    maintenance: { enabled: false, message: '' }
  },
  busy: false
};

const time = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
const formatDate = unixSec => unixSec ? new Date(Number(unixSec) * 1000).toLocaleDateString('zh-CN') : '';
const formatBytes = bytes => {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};
const outcome = { pass: '可用', fail: '不可用', timeout: '超时' };
const initial = value => Array.from(value?.trim() || '?')[0].toUpperCase();
const detailsPerPage = 50;
const workspacePerPage = 50;

function hydrateIconSlots(root = document) {
  for (const slot of root.querySelectorAll('[data-icon-slot]')) {
    const name = slot.dataset.iconSlot;
    if (name && icons) slot.replaceChildren(icons.createIcon(name));
  }
}
hydrateIconSlots();

/* ---------------- Chrome & Appearance ---------------- */

function showChromeError(error) {
  if (error) message(error.message || String(error), true);
}

function showWindowState(maximized) {
  const control = $('window-maximize');
  const label = maximized ? '还原窗口' : '最大化';
  control.dataset.maximized = String(maximized);
  control.setAttribute('aria-label', label);
  control.dataset.tip = label;
  const glyph = $('window-maximize-glyph');
  if (glyph && icons) glyph.replaceChildren(icons.createIcon(maximized ? 'restore' : 'maximize'));
}

const appearance = $('theme-toggle');
const themeMenu = $('theme-menu');
const themes = {
  system: ['themeSystem', '跟随系统'],
  light: ['themeLight', '浅色'],
  dark: ['themeDark', '深色']
};

function showAppearance(theme) {
  const key = themes[theme] ? theme : 'system';
  document.documentElement.dataset.theme = key;
  const [iconName, label] = themes[key];
  if (icons) $('theme-icon').replaceChildren(icons.createIcon(iconName));
  appearance.dataset.tip = label;
  appearance.removeAttribute('title');
  $('account-theme-text').textContent = '切换外观';
  appearance.dataset.tip = `外观模式：${label}`;
  for (const choice of themeMenu.querySelectorAll('[data-theme-choice]')) {
    choice.setAttribute('aria-checked', String(choice.dataset.themeChoice === key));
  }
}

function toggleThemeMenu(open, focus = false) {
  themeMenu.hidden = !open;
  appearance.setAttribute('aria-expanded', String(open));
  if (open) themeMenu.querySelector('[aria-checked=true]')?.focus();
  else if (focus) appearance.focus();
}

appearance.disabled = true;
void api.appearance().then(showAppearance).catch(showChromeError).finally(() => { appearance.disabled = false; });
appearance.onclick = () => toggleThemeMenu(themeMenu.hidden);
themeMenu.onclick = async event => {
  const choice = event.target.closest('[data-theme-choice]');
  if (!choice) return;
  toggleThemeMenu(false, true);
  appearance.disabled = true;
  showChromeError();
  try { showAppearance(await api.setAppearance(choice.dataset.themeChoice)); }
  catch (error) { showChromeError(error); }
  finally { appearance.disabled = false; appearance.focus(); }
};
document.addEventListener('pointerdown', event => {
  if (!$('theme-control').contains(event.target)) toggleThemeMenu(false);
  const prefsWrap = $('proxy-prefs-wrap');
  if (prefsWrap && !prefsWrap.contains(event.target)) toggleProxyPrefsMenu(false);
  const subSwitcher = $('proxy-sub-switcher');
  if (subSwitcher && !subSwitcher.contains(event.target)) {
    const m = subSwitcher.querySelector('.proxy-sub-menu');
    const t = subSwitcher.querySelector('.proxy-sub-trigger');
    if (m) m.hidden = true;
    if (t) t.setAttribute('aria-expanded', 'false');
  }
});

let cachedClientReleaseInfo = null;
async function openWebClientDownloadModal() {
  const body = element('div', null, 'web-dl-modal-body');
  const loading = element('p', '正在获取最新客户端版本信息…', 'muted');
  body.append(loading);
  const donePromise = openModal({
    title: '下载桌面客户端',
    bodyNodes: [body],
    buttons: [{ label: '关闭', cls: 'quiet', value: true }]
  });
  try {
    const info = cachedClientReleaseInfo || await api.clientRelease();
    if (info?.version) cachedClientReleaseInfo = info;
    body.replaceChildren();
    const head = element('div', null, 'web-dl-head');
    head.append(
      element('strong', `MCII 节点共享桌面版 v${info?.version || '1.0.5'}`),
      element('span', 'Windows x64', 'status-pill is-ok')
    );
    const perks = element('div', null, 'web-dl-perks');
    for (const txt of ['查看节点机房类型与出口质量评估', '本机并发 Mihomo 实测与回报', '发布与管理节点来源，解锁无限订阅数量', '一键系统代理 / TUN 虚拟网卡']) {
      const item = element('div', null, 'web-dl-perk');
      item.append(icons.createIcon('check'), element('span', txt));
      perks.append(item);
    }
    const channels = element('div', null, 'web-download-channels');
    const sources = Array.isArray(info?.sources) && info.sources.length
      ? info.sources
      : [{ id: 'site', name: '本站服务端', url: '/downloads/mcii-desktop-windows-x64.exe', kind: 'server' }];
    sources.forEach((src, idx) => {
      const a = document.createElement('a');
      a.className = idx === 0 ? 'primary web-dl-link' : 'quiet web-dl-link';
      a.href = src.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.append(icons.createIcon('download'), element('span', `${idx === 0 ? '推荐下载 · ' : ''}${src.name || src.domain || '直链'}`));
      channels.append(a);
    });
    const meta = element('div', null, 'web-dl-meta');
    if (info?.sha256) {
      const shaRow = element('div', null, 'web-dl-sha-row');
      shaRow.append(element('span', `SHA-256: ${String(info.sha256).slice(0, 16)}…`, 'muted'));
      const cpBtn = button('复制校验值', async () => {
        await api.copy(info.sha256);
        message('SHA-256 已复制');
      }, 'link compact-btn');
      shaRow.append(cpBtn);
      meta.append(shaRow);
    }
    if (info?.githubRepo) {
      const ghLink = document.createElement('a');
      ghLink.className = 'link web-dl-gh-link';
      ghLink.href = `https://github.com/${info.githubRepo}/releases/latest`;
      ghLink.target = '_blank';
      ghLink.rel = 'noopener noreferrer';
      ghLink.textContent = '查看 GitHub Releases 全部安装包';
      meta.append(ghLink);
    }
    body.append(head, perks, channels, meta);
  } catch (err) {
    body.replaceChildren(element('p', errorMessage(err, '暂时无法获取版本信息，请直接访问下载入口。'), 'muted'));
    const a = document.createElement('a');
    a.className = 'primary web-dl-link';
    a.href = '/downloads/mcii-desktop-windows-x64.exe';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.append(icons.createIcon('download'), element('span', '直接下载 Windows 客户端'));
    body.append(a);
  }
  return donePromise;
}

function maybeShowWebClientNotice() {
  if (!api.isWeb) return;
  try {
    if (localStorage.getItem('mcii:webClientNoticeDone') === '1') return;
  } catch {}
  const wrap = element('div', null, 'web-notice-wrap');
  wrap.append(element('p', '欢迎使用 MCII 节点共享网页版。你已可直接登录、浏览公开节点、预览策略组与规则，并管理最多 3 条订阅。', 'muted'));
  const grid = element('div', null, 'web-notice-grid');
  const webCard = element('div', null, 'web-notice-card');
  webCard.append(element('strong', '网页版支持'));
  webCard.append(element('small', '账号 / OAuth 登录、节点浏览与用户均值、策略组与规则预览、导出最多 3 条订阅', 'muted'));
  const deskCard = element('div', null, 'web-notice-card is-highlight');
  deskCard.append(element('strong', '桌面客户端解锁'));
  deskCard.append(element('small', '机房类型与出口质量评估、本机并发测速、发布节点来源、无限订阅数量', 'muted'));
  grid.append(webCard, deskCard);
  wrap.append(grid);
  void openModal({
    title: '建议使用桌面客户端',
    bodyNodes: [wrap],
    buttons: [
      { label: '继续使用网页版', cls: 'quiet', value: 'continue' },
      { label: '下载桌面客户端', cls: 'primary', value: 'download' }
    ]
  }).then(choice => {
    try { localStorage.setItem('mcii:webClientNoticeDone', '1'); } catch {}
    if (choice === 'download') void openWebClientDownloadModal();
  });
}

function renderWebQualityGate() {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'web-quality-gate';
  btn.dataset.tip = '节点机房类型与出口质量评估需下载桌面客户端查看';
  btn.setAttribute('aria-label', '下载桌面客户端查看机房与出口质量');
  btn.append(icons.createIcon('lock'), element('span', '机房与质量 · 客户端'));
  btn.onclick = ev => {
    ev.stopPropagation();
    void openWebClientDownloadModal();
  };
  return btn;
}

function updateWebSubQuotaUi() {
  const show = Boolean(api.isWeb && state.user);
  const count = state.subscriptions.filter(s => !s.isTourDemo).length;
  const label = `网页版订阅：${count} / 3`;
  for (const id of ['web-sub-quota-badge', 'subscriptions-web-quota-badge']) {
    const el = $(id);
    if (!el) continue;
    el.hidden = !show;
    if (show) {
      el.textContent = label;
      el.className = `status-pill web-sub-quota-badge${count >= 3 ? ' is-warn' : ''}`;
    }
  }
}

function openWebSubLimitModal() {
  const box = element('div', null, 'web-notice-wrap');
  box.append(element('p', '网页版最多支持新建 3 条订阅。你仍可编辑、导出、刷新或删除现有订阅；如需创建更多订阅，请下载桌面客户端。', 'muted'));
  void openModal({
    title: '网页版订阅数量已达上限',
    bodyNodes: [box],
    buttons: [
      { label: '知道了', cls: 'quiet', value: 'ok' },
      { label: '下载桌面客户端', cls: 'primary', value: 'download' }
    ]
  }).then(choice => {
    if (choice === 'download') void openWebClientDownloadModal();
  });
}

function setMobileDrawerOpen(open) {
  const sidebar = $('main-sidebar');
  const backdrop = $('mobile-drawer-backdrop');
  const toggleBtn = $('mobile-nav-toggle');
  if (!sidebar || !backdrop) return;
  const next = Boolean(open);
  sidebar.classList.toggle('is-open', next);
  backdrop.hidden = !next;
  if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(next));
}

function syncMobileBottomNav(tab) {
  const bar = $('mobile-bottom-bar');
  if (!bar) return;
  const activeKey = tab === 'details' ? 'discover' : tab;
  for (const btn of bar.querySelectorAll('[data-mobile-tab]')) {
    btn.classList.toggle('active', btn.dataset.mobileTab === activeKey);
  }
}

const mobileNavToggle = $('mobile-nav-toggle');
if (mobileNavToggle) {
  mobileNavToggle.onclick = () => {
    hideTooltip();
    setMobileDrawerOpen(!$('main-sidebar')?.classList.contains('is-open'));
  };
}
const mobileBackdrop = $('mobile-drawer-backdrop');
if (mobileBackdrop) {
  mobileBackdrop.onclick = () => setMobileDrawerOpen(false);
}
const mobileBottomBar = $('mobile-bottom-bar');
if (mobileBottomBar) {
  for (const btn of mobileBottomBar.querySelectorAll('[data-mobile-tab]')) {
    btn.onclick = () => {
      setMobileDrawerOpen(false);
      void navigateTo(() => showTab(btn.dataset.mobileTab, { restoreDiscover: btn.dataset.mobileTab === 'discover' }));
    };
  }
  const moreBtn = mobileBottomBar.querySelector('[data-mobile-action="more"]');
  if (moreBtn) {
    moreBtn.onclick = () => setMobileDrawerOpen(!$('main-sidebar')?.classList.contains('is-open'));
  }
}

if (api.isWeb) {
  document.body.classList.add('web');
  document.querySelector('.window-controls').hidden = true;
  document.querySelector('[data-tab=proxy]').hidden = true;
  const navLabels = [...document.querySelectorAll('#main-sidebar .nav-group-label')];
  const proxyGroupLabel = navLabels.find(el => el.textContent.trim() === '本地代理');
  if (proxyGroupLabel) proxyGroupLabel.textContent = '策略预览';
  $('open-publish-modal').hidden = true;
  const webPubGate = $('web-publish-gate');
  if (webPubGate) webPubGate.hidden = false;
  const webPubDlBtn = $('web-publish-download-btn');
  if (webPubDlBtn) webPubDlBtn.onclick = () => void openWebClientDownloadModal();
  const webDlBtn = $('web-download-btn');
  if (webDlBtn) {
    webDlBtn.hidden = false;
    webDlBtn.onclick = () => void openWebClientDownloadModal();
  }
  $('engine-status-row').hidden = true;
  $('open-engine-modal').hidden = true;
  $('test-composition').hidden = true;
  $('start-proxy-from-compose').hidden = true;
  $('web-test-hint').hidden = false;
  $('web-test-hint').textContent = '节点测速与机房质量请在桌面端查看';
  $('test-composition').textContent = '请在桌面端测速';
  const mobileBar = $('mobile-bottom-bar');
  if (mobileBar) mobileBar.hidden = false;
  if (mobileNavToggle) mobileNavToggle.hidden = false;
} else {
  api.onWindowState(showWindowState);
  api.onCloseRequested(()=>void requestWindowClose().catch(showChromeError));
  api.onTrayError(error=>message(error,true));
  api.onTrayStart(()=>{ if (state.user) $('proxy-toggle-run').click(); });
  void api.windowState().then(showWindowState).catch(showChromeError);
  for (const [buttonId, action] of [['window-minimize', 'minimize'], ['window-maximize', 'toggle-maximize'], ['window-close', 'close']]) {
    $(buttonId).onclick = () => {
      showChromeError();
      void (action==='close' ? requestWindowClose() : api.windowAction(action)).catch(showChromeError);
    };
  }
}

/* ---------------- Custom Tooltip & Source Hover Popover ---------------- */

const tooltipEl = $('app-tooltip');
let tooltipOwner = null;
let tooltipByFocus = false;
let tooltipShownAt = 0;

function positionPopover(el, target, preferBelow = false) {
  const rect = target.getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const margin = 8;
  let top = preferBelow ? rect.bottom + 8 : rect.top - box.height - 8;
  if (!preferBelow && top < margin) top = rect.bottom + 8;
  if (preferBelow && top + box.height > window.innerHeight - margin) top = rect.top - box.height - 8;
  top = Math.min(window.innerHeight - box.height - margin, Math.max(margin, top));
  let left = rect.left + rect.width / 2 - box.width / 2;
  left = Math.min(window.innerWidth - box.width - margin, Math.max(margin, left));
  el.style.top = `${Math.round(top)}px`;
  el.style.left = `${Math.round(left)}px`;
}

function showTooltip(target, byFocus = false) {
  const text = target?.dataset?.tip;
  const sub = target?.dataset?.tipSub;
  if (!text) { hideTooltip(); return; }
  tooltipOwner = target;
  tooltipByFocus = byFocus;
  tooltipShownAt = performance.now();
  if (sub) {
    const titleEl = document.createElement('strong');
    titleEl.className = 'tooltip-title';
    titleEl.textContent = text;
    const subEl = document.createElement('span');
    subEl.className = 'tooltip-sub';
    subEl.textContent = sub;
    tooltipEl.replaceChildren(titleEl, subEl);
    tooltipEl.classList.add('is-card');
  } else {
    tooltipEl.textContent = text;
    tooltipEl.classList.remove('is-card');
  }
  tooltipEl.hidden = false;
  positionPopover(tooltipEl, target, false);
}

function hideTooltip() {
  tooltipOwner = null;
  tooltipByFocus = false;
  tooltipEl.hidden = true;
  tooltipEl.classList.remove('is-card');
}

const sourceHoverEl = $('source-hover-card');
let sourceHoverOwner = null;
let sourceHoverHideTimer = null;

function cancelHideSourceHoverCard() {
  clearTimeout(sourceHoverHideTimer);
  sourceHoverHideTimer = null;
}

function scheduleHideSourceHoverCard() {
  cancelHideSourceHoverCard();
  sourceHoverHideTimer = setTimeout(() => {
    hideSourceHoverCard();
  }, 180);
}

sourceHoverEl.addEventListener('pointerenter', cancelHideSourceHoverCard);
sourceHoverEl.addEventListener('pointerleave', scheduleHideSourceHoverCard);

function showSourceHoverCard(cardEl, source) {
  cancelHideSourceHoverCard();
  if (!source || !source.selectedEntries.length) { hideSourceHoverCard(); return; }
  sourceHoverOwner = cardEl;
  sourceHoverEl.replaceChildren();
  const head = element('div', null, 'source-hover-row');
  head.append(element('strong', `${source.title} · 已选 ${source.selectedEntries.length} 个`), element('span', source.provider || '', 'muted'));
  sourceHoverEl.append(head);

  for (const entry of source.selectedEntries.slice(0, 200)) {
    const row = element('div', null, 'source-hover-row');
    const left = element('span', null, 'source-hover-name');
    const exitInfo = entry.country ? { country: entry.country, verified: true } : null;
    left.append(flags.renderExitBadge(exitInfo, time));
    left.append(element('span', entry.name));

    const test = state.results.get(entry.id || entry.originalId);
    let rightText = NODE_STATUS_LABELS[entry.status] || '未测';
    let rightCls = entry.status === 'available' ? 'muted' : 'state-fail';
    if (entry.status === 'available' && test) {
      rightText = latencyLabel(test);
      rightCls = latencyStateClass(test);
    } else if (entry.status === 'available' && entry.via && entry.via !== 'id') {
      rightText = MATCH_VIA_LABELS[entry.via] || '已匹配';
      rightCls = 'state-pass';
    }
    row.append(left, element('span', rightText, rightCls));
    sourceHoverEl.append(row);
  }
  if (source.selectedEntries.length > 200) {
    sourceHoverEl.append(element('p', `另有 ${source.selectedEntries.length - 200} 个已选节点…`, 'muted'));
  }
  sourceHoverEl.hidden = false;
  positionPopover(sourceHoverEl, cardEl, true);
}

function hideSourceHoverCard() {
  cancelHideSourceHoverCard();
  sourceHoverOwner = null;
  sourceHoverEl.hidden = true;
}

document.addEventListener('pointerover', event => {
  const target = event.target.closest?.('[data-tip]');
  if (target) showTooltip(target, false);
});
document.addEventListener('pointerout', event => {
  if (!tooltipOwner || tooltipByFocus) return;
  const next = event.relatedTarget?.closest?.('[data-tip]');
  if (next && next === tooltipOwner) return;
  if (next) showTooltip(next, false);
  else hideTooltip();
});
document.addEventListener('focusin', event => {
  const target = event.target.closest?.('[data-tip]');
  if (target && target.matches(':focus-visible')) showTooltip(target, true);
});
document.addEventListener('focusout', event => {
  if (tooltipOwner && tooltipByFocus && (event.target === tooltipOwner || tooltipOwner.contains(event.target))) {
    hideTooltip();
  }
});
window.addEventListener('scroll', event => {
  if (!tooltipEl.hidden && performance.now() - tooltipShownAt > 120) hideTooltip();
  if (!sourceHoverEl.hidden && event.target !== sourceHoverEl && !sourceHoverEl.contains(event.target)) {
    hideSourceHoverCard();
  }
}, true);
window.addEventListener('resize', () => { hideTooltip(); hideSourceHoverCard(); });

/* ---------------- Custom Modal & Confirm Dialog ---------------- */

const modalBackdrop = $('app-modal');
const modalDialog = $('app-modal-dialog');
const modalTitle = $('modal-title');
const modalBody = $('modal-body');
const modalFoot = $('modal-foot');
let modalResolve = null;
let modalReturnFocus = null;

function closeModal(result = false) {
  if (modalBackdrop.hidden) return;
  modalBackdrop.hidden = true;
  modalDialog.className = 'app-modal';
  modalBody.replaceChildren();
  modalFoot.replaceChildren();
  const resolver = modalResolve;
  modalResolve = null;
  if (modalReturnFocus && typeof modalReturnFocus.focus === 'function') modalReturnFocus.focus();
  modalReturnFocus = null;
  resolver?.(result);
}

$('modal-close').onclick = () => closeModal(false);
modalBackdrop.addEventListener('pointerdown', event => {
  if (event.target === modalBackdrop) closeModal(false);
});

function openModal({ title, bodyNodes, buttons, wide = false, onReady = null }) {
  if (modalResolve) closeModal(false);
  hideTooltip();
  hideSourceHoverCard();
  modalReturnFocus = document.activeElement;
  modalDialog.className = wide ? 'app-modal app-modal-wide' : 'app-modal';
  modalTitle.textContent = title;
  modalBody.replaceChildren(...bodyNodes);
  modalFoot.replaceChildren();
  return new Promise(resolve => {
    modalResolve = resolve;
    for (const cfg of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = cfg.cls || 'quiet';
      btn.textContent = cfg.label;
      btn.onclick = () => {
        if (cfg.onClick) {
          const out = cfg.onClick();
          if (out === false) return;
          closeModal(out ?? cfg.value);
          return;
        }
        closeModal(cfg.value);
      };
      modalFoot.append(btn);
    }
    modalBackdrop.hidden = false;
    onReady?.();
    const primaryBtn = modalFoot.querySelector('.primary, .danger-btn') || modalFoot.firstElementChild || $('modal-close');
    primaryBtn?.focus();
  });
}

function confirmDialog({ title, messageText, confirmText = '确认', danger = false }) {
  return openModal({
    title,
    bodyNodes: [element('p', messageText)],
    buttons: [
      { label: '取消', cls: 'quiet', value: false },
      { label: confirmText, cls: danger ? 'danger-btn' : 'primary', value: true }
    ]
  });
}

/* ---------------- Custom Select Component ---------------- */

const customSelectSyncers = new Map();

function syncCustomSelect(select) {
  const fn = customSelectSyncers.get(select);
  if (fn) fn();
}

function populateSelect(select, options, selectedValue = '') {
  select.replaceChildren(...options.map(([val, label]) => new Option(label, val)));
  select.value = selectedValue;
  if (select.value !== selectedValue && options.length) select.value = options[0][0];
  syncCustomSelect(select);
}

function initCustomSelects() {
  for (const wrap of document.querySelectorAll('.custom-select-wrap')) {
    const select = wrap.querySelector('select');
    if (!select) continue;
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'custom-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const labelSpan = document.createElement('span');
    const arrowSpan = icons ? icons.createIcon('chevronDown') : element('span', '▾');
    trigger.append(labelSpan, arrowSpan);

    const menu = document.createElement('div');
    menu.className = 'custom-select-menu';
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;

    const sync = () => {
      const options = [...select.options];
      const current = options.find(opt => opt.value === select.value) || options[0];
      labelSpan.textContent = current ? current.textContent : '请选择';
      menu.replaceChildren();
      for (const opt of options) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'custom-select-option';
        item.setAttribute('role', 'option');
        const selected = opt.value === select.value;
        item.setAttribute('aria-selected', String(selected));
        item.textContent = opt.textContent;
        if (selected && icons) item.append(icons.createIcon('check'));
        item.onclick = () => {
          select.value = opt.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          sync();
          menu.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
          trigger.focus();
        };
        menu.append(item);
      }
    };

    trigger.onclick = () => {
      const opening = menu.hidden;
      for (const other of document.querySelectorAll('.custom-select-menu')) {
        if (other !== menu) {
          other.hidden = true;
          other.previousElementSibling?.setAttribute('aria-expanded', 'false');
        }
      }
      if (opening) sync();
      menu.hidden = !opening;
      trigger.setAttribute('aria-expanded', String(opening));
    };

    select.addEventListener('change', sync);
    document.addEventListener('pointerdown', event => {
      if (!wrap.contains(event.target)) {
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
      }
    });

    wrap.append(trigger, menu);
    customSelectSyncers.set(select, sync);
    sync();
  }
}
initCustomSelects();

/* ---------------- Helpers & Actionable Floating Toast ---------------- */

function element(tag, body, cls) {
  const node = document.createElement(tag);
  if (body !== null && body !== undefined) node.textContent = body;
  if (cls) node.className = cls;
  return node;
}

function button(label, action, disabled = false) {
  const node = element('button', label, 'quiet');
  node.disabled = disabled;
  node.type = 'button';
  node.onclick = event => { event.stopPropagation(); void perform(action); };
  return node;
}

function createCheckBtn(checked, ariaLabel, onToggle) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'check-toggle-btn';
  btn.setAttribute('role', 'checkbox');
  btn.setAttribute('aria-checked', String(Boolean(checked)));
  btn.setAttribute('aria-label', ariaLabel);
  btn.append(icons.createIcon('check'));
  btn.onclick = event => {
    event.stopPropagation();
    const next = btn.getAttribute('aria-checked') !== 'true';
    btn.setAttribute('aria-checked', String(next));
    onToggle(next);
  };
  return btn;
}


const toasts = [];
let toastTimer;

function scheduleToast() {
  clearTimeout(toastTimer);
  const oldest = toasts[0];
  if (!oldest) return;
  oldest.node.classList.add('is-counting');
  toastTimer = setTimeout(() => dismissToast(oldest), oldest.duration);
}

function dismissToast(item) {
  const index = toasts.indexOf(item);
  if (index < 0) return;
  toasts.splice(index, 1);
  item.node.classList.add('is-leaving');
  item.node.inert=true;
  setTimeout(()=>item.node.remove(),160);
  if (index === 0) scheduleToast();
}

function actionIcon(icon, label, action, managed = true) {
  const control = element('button', null, 'icon-btn');
  control.type = 'button';
  control.setAttribute('aria-label', label);
  control.dataset.tip = label;
  control.append(icons.createIcon(icon));
  control.onclick = event => {
    event.stopPropagation();
    if (managed) void perform(action);
    else action();
  };
  return control;
}

function message(value, bad = false, action = null) {
  if (!value) return;
  const node = element('div', null, 'toast-notice' + (bad ? ' bad' : ''));
  node.setAttribute('role', bad ? 'alert' : 'status');
  node.append(element('span', value, 'toast-text'));
  const item = { node, duration: action?.duration || (action ? 4800 : bad ? 3400 : 2300) };
  node.style.setProperty('--toast-duration',item.duration+'ms');
  if (action?.label && action.onClick) {
    const button = element('button', action.label, 'compact-btn primary toast-action');
    button.type = 'button';
    button.onclick = () => { dismissToast(item); action.onClick(); };
    node.append(button);
  }
  const close = actionIcon('close','关闭提示',()=>dismissToast(item),false);
  close.classList.add('toast-close');
  const progress=element('span',null,'toast-progress');
  progress.setAttribute('aria-hidden','true');
  node.append(close,progress);
  $('toast-stack').append(node);
  toasts.push(item);
  if (toasts.length === 1) scheduleToast();
  if (toasts.length > 5) dismissToast(toasts[0]);
}

let navSeq = 0;

async function navigateTo(action) {
  const token = ++navSeq;
  try {
    await action(token);
  } catch (error) {
    if (token === navSeq && !handleEngineError(error)) {
      message(errorMessage(error, '页面切换失败'), true);
    }
  }
}

async function perform(action) {
  if (state.busy) return;
  state.busy = true;
  try { await action(); }
  catch (error) {
    if (!handleEngineError(error)) message(errorMessage(error), true);
  }
  finally { state.busy = false; }
}

function handleEngineError(error) {
  if (!error) return false;
  const msg = String(error.message || error);
  if (msg.includes('ENGINE_NOT_INSTALLED')) {
    message('请先安装 Mihomo 才能测速', true, {
      label: '安装',
      onClick: () => void openEngineModal()
    });
    return true;
  }
  return false;
}

function protoClass(type) {
  const t = String(type || '').toLowerCase();
  if (t === 'vless') return 'proto-vless';
  if (t === 'trojan') return 'proto-trojan';
  if (t === 'hysteria2' || t === 'hysteria') return 'proto-hy2';
  if (t === 'ss' || t === 'ssr') return 'proto-ss';
  return '';
}

function isSourceFull(item) {
  return item.owner_id !== state.user?.id &&
    Number.isInteger(item.max_users) &&
    Number(item.active_users || 0) >= item.max_users;
}

function quotaText(item) {
  if (!Number.isInteger(item.max_users)) return null;
  return `${Number(item.active_users || 0)}/${item.max_users} 人`;
}

function renderQuotaRow(quota) {
  if (!quota || typeof quota !== 'object') return null;
  const hasRem = Number.isFinite(quota.remainingBytes) && quota.remainingBytes >= 0;
  const hasTotal = Number.isFinite(quota.totalBytes) && quota.totalBytes > 0;
  const hasExp = Number.isFinite(quota.expiresAt) && quota.expiresAt > 0;

  if (hasRem && hasTotal) {
    const pct = Math.max(0, Math.min(100, (quota.remainingBytes / quota.totalBytes) * 100));
    const tone = pct < 10 ? 'is-bad' : pct < 25 ? 'is-warn' : 'is-good';
    const card = element('div', null, `quota-meter-card ${tone}`);
    const head = element('div', null, 'quota-meter-head');
    head.append(element('span', `剩余 ${formatBytes(quota.remainingBytes)} / ${formatBytes(quota.totalBytes)}`, 'quota-meter-text'));
    head.append(element('span', hasExp ? `到期 ${formatDate(quota.expiresAt)}` : `${Math.round(pct)}%`, 'quota-meter-sub'));
    const track = element('div', null, 'quota-meter-track');
    track.setAttribute('aria-hidden', 'true');
    const fill = element('div', null, 'quota-meter-fill');
    fill.style.width = `${pct.toFixed(1)}%`;
    track.append(fill);
    card.append(head, track);
    return card;
  }

  const parts = [];
  if (hasRem) parts.push(`剩余 ${formatBytes(quota.remainingBytes)}`);
  else if (hasTotal) parts.push(`总流量 ${formatBytes(quota.totalBytes)}`);
  if (hasExp) parts.push(`到期 ${formatDate(quota.expiresAt)}`);
  if (!parts.length) return null;
  const wrap = element('div', null, 'quota-inline');
  for (const part of parts) wrap.append(element('span', part, 'quota-pill'));
  return wrap;
}

function latencyLabel(test) {
  if (!test) return '未测';
  if (test.outcome === 'pass' && Number.isFinite(test.delay)) return `${test.delay} ms`;
  return outcome[test.outcome] || '不可用';
}

function latencyStateClass(test) {
  if (!test) return 'state-untested';
  if (test.outcome === 'pass') return 'state-pass';
  if (test.outcome === 'timeout') return 'state-timeout';
  return 'state-fail';
}

function setProgressUI(prefix, completed, total) {
  const wrap = $(prefix);
  const fill = $(`${prefix}-fill`);
  const label = $(`${prefix}-text`);
  wrap.hidden = false;
  const pct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0;
  fill.classList.remove('is-indeterminate');
  fill.style.width = `${pct}%`;
  label.textContent = `${completed} / ${total} (${pct}%)`;
}

/* ---------------- Mihomo Install & Mirror Probe Modal ---------------- */

const engineModal = $('engine-modal');
let unlistenInstallProgress = null;

const ENGINE_MIRROR_IDS = ['hk-gh-proxy', 'ghfile', 'wget-la', 'gh-proxy-org', 'gh-proxy', 'official'];
let unlistenEngineMirrorProbe = null;

function mirrorSortRank(m) {
  if (m.probing) return [1, Number.MAX_SAFE_INTEGER, m.id];
  if (m.firstByteMs !== null && m.firstByteMs !== undefined) return [0, m.elapsedMs ?? m.firstByteMs, m.id];
  return [2, Number.MAX_SAFE_INTEGER, m.id];
}

function renderMirrorList() {
  const list = $('engine-mirrors-list');
  list.replaceChildren();
  const allMirrorIds = [...new Set([...state.engineMirrors.map(m => m.id), ...ENGINE_MIRROR_IDS])];
  const items = allMirrorIds.map(id => {
    const found = state.engineMirrors.find(m => m.id === id);
    return found || { id, firstByteMs: null, elapsedMs: null, probing: state.engineMirrorsProbing };
  });
  const sorted = [...items].sort((a, b) => {
    const ra = mirrorSortRank(a);
    const rb = mirrorSortRank(b);
    if (ra[0] !== rb[0]) return ra[0] - rb[0];
    if (ra[1] !== rb[1]) return ra[1] - rb[1];
    return String(ra[2]).localeCompare(String(rb[2]));
  });
  const bestAvailable = sorted.find(m => !m.probing && m.firstByteMs !== null && m.firstByteMs !== undefined)?.id || null;
  if (!state.selectedMirror || !allMirrorIds.includes(state.selectedMirror)) {
    state.selectedMirror = bestAvailable || sorted[0]?.id || 'official';
  }

  for (const m of sorted) {
    const meta = MIRROR_META[m.id] || { name: m.id, domain: m.id };
    const available = !m.probing && m.firstByteMs !== null && m.firstByteMs !== undefined;
    const isBest = m.id === bestAvailable;
    const checked = m.id === state.selectedMirror;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mirror-card';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(checked));
    btn.disabled = state.engineInstalling;

    const info = element('div', null, 'mirror-info');
    const titleLine = element('div', null, 'mirror-title-line');
    titleLine.append(element('span', meta.name));
    if (isBest) titleLine.append(element('span', '推荐 · 最快', 'status-pill is-ok'));
    info.append(titleLine, element('span', meta.domain, 'mirror-domain'));

    const lat = element('div', null, 'mirror-latency');
    if (m.probing) {
      const spinning = element('span', null, 'is-probing');
      spinning.append(icons.createIcon('spinner'), element('span', '测速中…'));
      lat.append(spinning);
    } else if (available) {
      lat.append(
        element('span', `采样 ${m.elapsedMs} ms`, 'state-pass'),
        element('small', `首字节 ${m.firstByteMs} ms`)
      );
    } else {
      lat.append(element('span', '测速超时或不可达', 'state-fail'));
    }

    btn.append(info, lat);
    btn.onclick = () => {
      if (state.engineInstalling) return;
      state.selectedMirror = m.id;
      state.selectedMirrorManual = true;
      renderMirrorList();
    };
    list.append(btn);
  }
  $('engine-install-btn').disabled = state.engineInstalling || !state.selectedMirror;
}

async function probeEngineMirrors({ force = false } = {}) {
  if (api.isWeb || state.engineInstalling || state.engineMirrorsProbing) return;
  if (!force && state.engineMirrorsProbed && state.engineMirrors.length) {
    renderMirrorList();
    return;
  }
  state.engineMirrorsProbing = true;
  state.selectedMirrorManual = false;
  state.engineMirrors = ENGINE_MIRROR_IDS.map(id => ({ id, firstByteMs: null, elapsedMs: null, probing: true }));
  $('engine-reprobe-btn').disabled = true;
  $('engine-install-btn').disabled = false;
  $('engine-install-status').hidden = true;
  renderMirrorList();

  if (unlistenEngineMirrorProbe) { unlistenEngineMirrorProbe(); unlistenEngineMirrorProbe = null; }
  if (typeof api.onEngineMirrorProbe === 'function') {
    unlistenEngineMirrorProbe = api.onEngineMirrorProbe(probe => {
      if (!probe?.id) return;
      const idx = state.engineMirrors.findIndex(m => m.id === probe.id);
      const nextItem = { ...probe, probing: false };
      if (idx >= 0) state.engineMirrors[idx] = nextItem;
      else state.engineMirrors.push(nextItem);
      const fastest = [...state.engineMirrors]
        .filter(m => !m.probing && m.firstByteMs !== null && m.firstByteMs !== undefined)
        .sort((a, b) => (a.elapsedMs ?? a.firstByteMs) - (b.elapsedMs ?? b.firstByteMs))[0];
      if (fastest && !state.selectedMirrorManual) state.selectedMirror = fastest.id;
      renderMirrorList();
    });
  }

  try {
    const results = await api.engineMirrors();
    state.engineMirrors = (results || []).map(m => ({ ...m, probing: false }));
    state.engineMirrorsProbed = true;
    state.engineMirrorsProbing = false;
    const best = state.engineMirrors.find(m => m.firstByteMs !== null && m.firstByteMs !== undefined)?.id;
    if (!state.selectedMirrorManual && best) state.selectedMirror = best;
    else if (!state.selectedMirror) state.selectedMirror = state.engineMirrors[0]?.id || 'official';
    renderMirrorList();
  } catch (error) {
    state.engineMirrorsProbing = false;
    state.engineMirrors = ENGINE_MIRROR_IDS.map(id => ({ id, firstByteMs: null, elapsedMs: null, probing: false }));
    renderMirrorList();
    const statusBox = $('engine-install-status');
    statusBox.hidden = false;
    statusBox.className = 'draft-status-card';
    statusBox.textContent = error.message;
  } finally {
    state.engineMirrorsProbing = false;
    if (unlistenEngineMirrorProbe) { unlistenEngineMirrorProbe(); unlistenEngineMirrorProbe = null; }
    $('engine-reprobe-btn').disabled = false;
  }
}

async function openEngineModal() {
  if (api.isWeb) return;
  hideTooltip();
  engineModal.hidden = false;
  $('engine-install-progress-box').hidden = true;
  $('engine-install-status').hidden = true;
  $('engine-install-btn').textContent = '下载并安装';
  renderMirrorList();

  try {
    const info = await api.engineStatus();
    $('engine-installed-banner').hidden = !info.installed;
    if (info.installed) {
      $('engine-installed-title').textContent = `当前已安装 Mihomo ${info.version}`;
      const mirrorName = MIRROR_META[info.mirror]?.name || info.mirror || '本地校验通过';
      $('engine-installed-desc').textContent = `来源：${mirrorName} · 可直接测速，或重新选择下载源校验安装。`;
    }
  } catch {}

  if (!state.engineMirrorsProbed) {
    void probeEngineMirrors({ force: true });
  } else {
    renderMirrorList();
  }
}

function closeEngineModal() {
  if (state.engineInstalling) return;
  engineModal.hidden = true;
  if (unlistenInstallProgress) { unlistenInstallProgress(); unlistenInstallProgress = null; }
  if (unlistenEngineMirrorProbe) { unlistenEngineMirrorProbe(); unlistenEngineMirrorProbe = null; }
}

$('open-engine-modal').onclick = () => void openEngineModal();
$('engine-modal-close').onclick = closeEngineModal;
$('engine-modal-cancel').onclick = closeEngineModal;
engineModal.addEventListener('pointerdown', event => {
  if (event.target === engineModal) closeEngineModal();
});
$('engine-reprobe-btn').onclick = () => void probeEngineMirrors({ force: true });

$('engine-install-btn').onclick = async () => {
  if (state.engineInstalling || !state.selectedMirror) return;
  state.engineInstalling = true;
  $('engine-install-btn').disabled = true;
  $('engine-reprobe-btn').disabled = true;
  $('engine-modal-cancel').disabled = true;
  renderMirrorList(false);

  const pBox = $('engine-install-progress-box');
  const fill = $('engine-install-fill');
  const phaseEl = $('engine-install-phase');
  const bytesEl = $('engine-install-bytes');
  const statusBox = $('engine-install-status');
  pBox.hidden = false;
  statusBox.hidden = true;
  fill.classList.add('is-indeterminate');
  fill.style.width = '';
  phaseEl.textContent = '正在准备下载…';
  bytesEl.textContent = '0 B';

  if (unlistenInstallProgress) { unlistenInstallProgress(); unlistenInstallProgress = null; }
  unlistenInstallProgress = api.onInstallProgress(evt => {
    phaseEl.textContent = INSTALL_PHASE_LABELS[evt.phase] || evt.phase;
    const received = Number(evt.received || 0);
    const total = Number(evt.total || 0);
    if (evt.phase === 'verifying' || evt.phase === 'complete') {
      fill.classList.remove('is-indeterminate');
      fill.style.width = '100%';
      bytesEl.textContent = total > 0 ? `${formatBytes(received)} / ${formatBytes(total)} (100%)` : formatBytes(received);
    } else if (total > 0) {
      fill.classList.remove('is-indeterminate');
      const pct = Math.min(100, Math.round((received / total) * 100));
      fill.style.width = `${pct}%`;
      bytesEl.textContent = `${formatBytes(received)} / ${formatBytes(total)} (${pct}%)`;
    } else {
      fill.classList.add('is-indeterminate');
      fill.style.width = '';
      bytesEl.textContent = `已下载 ${formatBytes(received)}`;
    }
  });

  try {
    const res = await api.install(state.selectedMirror);
    await showEngine();
    $('engine-installed-banner').hidden = false;
    $('engine-installed-title').textContent = `Mihomo ${res.version} 安装成功`;
    $('engine-installed-desc').textContent = `已通过 SHA-256 与启动校验（源：${MIRROR_META[res.mirror]?.name || res.mirror}）。`;
    statusBox.hidden = false;
    statusBox.className = 'draft-status-card is-ready';
    statusBox.textContent = '安装完成，现在可以进行本机测速。';
    $('engine-install-btn').textContent = '重新安装';
    message('Mihomo 核心已就绪');
  } catch (error) {
    fill.classList.remove('is-indeterminate');
    statusBox.hidden = false;
    statusBox.className = 'draft-status-card';
    statusBox.textContent = `安装失败：${error.message}。请切换其他镜像或重试。`;
    $('engine-install-btn').textContent = '重试安装';
  } finally {
    if (unlistenInstallProgress) { unlistenInstallProgress(); unlistenInstallProgress = null; }
    state.engineInstalling = false;
    $('engine-reprobe-btn').disabled = false;
    $('engine-modal-cancel').disabled = false;
    $('engine-install-btn').disabled = false;
    renderMirrorList(false);
  }
};

/* ---------------- Workspace & Auth ---------------- */

function resetWorkspace() {
  state.discoverTests.clear();
  toggleAccountMenu(false);
  state.cards = [];
  state.next = null;
  state.chosen.clear();
  state.discoverFilters = { countries: [], provider: '', providerLabel: '', favorites: false, exclusive: false, sort: 'availability', query: '' };
  state.providersCache = [];
  state.discoverScrollTop = 0;
  state.discoverPage = 1;
  state.discoverTotal = 0;
  state.discoverTotalPages = 1;
  state.lastOpenedId = null;
  state.pullCache.clear();
  state.catalogCache.clear();
  state.detailsCache.clear();
  state.tabFetchedAt = {};
  state.editSource = null;

  state.detail = null;
  state.detailStatsExpanded = false;
  state.detailCountries = [];
  state.detailFilter = '';
  state.detailPicked.clear();

  state.compose = { view: 'sources', sources: new Map(), editingSubId: null, editingSubTitle: '', profileId: '0', legacy: false, page: 0 };
  state.testingNodes.clear();
  state.results.clear();
  state.proxyOfflineDelays.clear();
  autoTestedProxyKey = '';
  state.draft = null;
  state.self = null;
  state.defaultKeywords = null;
  state.keywordsMode = 'default';
  state.subscriptions = [];
  state.subSelectionCache.clear();
  state.subYamlCache.clear();
  state.catalogCountries = [];
  state.subDetail = null;
  state.proxyGroups = null;
  state.proxyGroupsMode = 'none';
  state.proxyGroupsTitle = '';
  state.proxyNodeMeta.clear();
  state.mySources = [];
  state.ruleProfiles = [];
  state.ruleProfileCache.clear();
  state.activeRuleId = '0';
  state.editingRule = null;
  state.updateHasNotified = false;
  state.updateInfo = null;
  window.mciiAllNodes?.onReset?.();
  renderUpdateReleaseState?.();

  $('publish-form').reset();
  $('save-form').reset();
  $('discover-search').value = '';
  $('details-node-filter').value = '';
  $('country-picker-search').value = '';
  $('details-country-picker-search').value = '';
  discoverCountryPicker.renderGrid();
  discoverCountryPicker.updateLabel();
  detailsCountryPicker.renderGrid();
  detailsCountryPicker.updateLabel();
  $('filter-sort').value = 'availability';
  syncCustomSelect($('filter-sort'));
  $('provider-picker-label').textContent = '提供者：全部';
  $('filter-favorites-btn').setAttribute('aria-pressed', 'false');
  const exBtn = $('filter-exclusive-btn');
  if (exBtn) exBtn.setAttribute('aria-pressed', 'false');
  for (const select of document.querySelectorAll('.custom-select-wrap select')) syncCustomSelect(select);
  $('engine-label').textContent = '';
  $('draft-summary').hidden = true;
  $('publish-preview-list').hidden = true;
  $('publish-next-btn').textContent = '下一步';
  $('publish-next-btn').disabled = false;
  $('publish-prev-btn').hidden = true;
  $('publish-retest-btn').hidden = true;
  for (const id of ['publish-progress', 'composition-progress']) $(id).hidden = true;
}

const BOOT_SNAP_PREFIX = 'mcii:bootSnap:v1:';
const BOOT_SNAP_TTL = 10 * 60 * 1000;

function readBootSnap(userId) {
  try {
    const raw = localStorage.getItem(BOOT_SNAP_PREFIX + (window.mciiAllNodes?.scopeCachePrefix?.() || '') + userId);
    if (!raw) return null;
    const snap = JSON.parse(raw);
    if (!snap || typeof snap.savedAt !== 'number' || Date.now() - snap.savedAt > BOOT_SNAP_TTL) return null;
    return snap;
  } catch { return null; }
}

function writeBootSnap(userId, boot) {
  try {
    const snap = {
      savedAt: Date.now(),
      catalog: boot?.catalog || null,
      catalogCountries: Array.isArray(boot?.catalogCountries) ? boot.catalogCountries : [],
      subscriptions: boot?.subscriptions?.items || [],
      ruleProfiles: boot?.ruleProfiles?.items || [],
      favoriteProviderIds: Array.isArray(boot?.favoriteProviderIds) ? boot.favoriteProviderIds : []
    };
    localStorage.setItem(BOOT_SNAP_PREFIX + (window.mciiAllNodes?.scopeCachePrefix?.() || '') + userId, JSON.stringify(snap));
  } catch {}
}

function applyBootData(boot) {
  if (boot?.catalog) {
    state.cards = boot.catalog.items || [];
    state.next = boot.catalog.next ?? null;
    state.discoverPage = boot.catalog.page || 1;
    state.discoverTotal = boot.catalog.total ?? state.cards.length;
    state.discoverTotalPages = boot.catalog.totalPages || 1;
    state.tabFetchedAt.discover = Date.now();
  }
  if (Array.isArray(boot?.subscriptions)) {
    state.subscriptions = boot.subscriptions;
    state.tabFetchedAt.subscriptions = Date.now();
  } else if (boot?.subscriptions?.items) {
    state.subscriptions = boot.subscriptions.items;
    state.tabFetchedAt.subscriptions = Date.now();
  }
  if (Array.isArray(boot?.catalogCountries) && boot.catalogCountries.length) {
    state.catalogCountries = boot.catalogCountries;
    discoverCountryPicker.renderGrid();
  }
  const rpItems = Array.isArray(boot?.ruleProfiles) ? boot.ruleProfiles : boot?.ruleProfiles?.items;
  if (Array.isArray(rpItems) && rpItems.length) {
    state.ruleProfiles = rpItems;
    state.tabFetchedAt.rulesList = Date.now();
    const sel = $('save-profile');
    if (sel) {
      populateSelect(
        sel,
        state.ruleProfiles.map(p => [String(p.id), p.readonly ? `${p.name}（官方只读）` : p.name]),
        sel.value || state.compose.profileId || '0'
      );
    }
  }
  if (Array.isArray(boot?.favoriteProviderIds)) {
    state.favoriteIds = new Set(boot.favoriteProviderIds.map(String));
  }
  if (Array.isArray(boot?.defaultFilterKeywords)) {
    state.defaultKeywords = boot.defaultFilterKeywords;
  }
  window.mciiAllNodes?.onBootData?.(boot);
}

function hideBootSplash() {
  const el = $('boot-splash');
  if (el) el.hidden = true;
}

async function setUser(user) {
  cleanupTourDemo(true);
  resetLogoutConfirm?.();
  hideBootSplash();
  state.user = user;
  resetWorkspace();
  $('login').hidden = Boolean(user);
  $('shell').hidden = !user;
  setMobileDrawerOpen(false);
  if (!user) {
    document.body.classList.remove('has-session');
    const sAdm = $('sidebar-admin-link');
    const aAdm = $('account-admin-link');
    if (sAdm) sAdm.hidden = true;
    if (aAdm) aAdm.hidden = true;
    setAuthMode(false);
    return;
  }
  document.body.classList.add('has-session');
  const showAdminEntry = Boolean(api.isWeb && user.is_admin);
  const sAdm = $('sidebar-admin-link');
  const aAdm = $('account-admin-link');
  if (sAdm) sAdm.hidden = !showAdminEntry;
  if (aAdm) aAdm.hidden = !showAdminEntry;
  await window.mciiAllNodes?.beforeUserInit?.(user);
  loadUserTestCache(user.id);
  window.mciiAllNodes?.onUserChanged?.(user);
  if (typeof api.origin === 'function') {
    apiOrigin = String(await api.origin().catch(() => '') || '').replace(/\/+$/, '');
  }
  $('account').textContent = user.display_name;
  fillAccountAvatar(user);
  $('account-menu-name').textContent=user.display_name;
  $('account-menu-user').textContent=user.username || '';
  const idLabel = $('account-menu-id');
  if (idLabel) idLabel.textContent = user.id ? `ID #${user.id}` : 'ID #—';
  await loadUserSettings();
  let bootstrapped = false;
  const cachedSnap = readBootSnap(user.id);
  if (cachedSnap) {
    applyBootData(cachedSnap);
    if (state.cards.length) {
      drawCards();
      bootstrapped = true;
    }
  }
  if (typeof api.bootstrap === 'function') {
    try {
      const boot = await api.bootstrap();
      if (boot?.user) state.user = boot.user;
      applyBootData(boot);
      writeBootSnap(user.id, boot);
      fillAccountAvatar(state.user);
      if (bootstrapped && state.tab === 'discover') drawCards();
      bootstrapped = true;
    } catch {}
  }
  if (bootstrapped) {
    await Promise.all([showTab('discover', { restoreDiscover: true }), showEngine(), refreshProxyStatus()]);
    if (!state.catalogCountries.length && typeof api.catalogCountries === 'function') {
      api.catalogCountries().then(res => {
        if (Array.isArray(res?.items)) {
          state.catalogCountries = res.items;
          discoverCountryPicker.renderGrid();
        }
      }).catch(() => {});
    }
  } else {
    await Promise.all([showTab('discover'), showEngine(), refreshRuleOptions(), refreshProxyStatus()]);
    if (typeof api.catalogCountries === 'function') {
      api.catalogCountries().then(res => {
        if (Array.isArray(res?.items)) {
          state.catalogCountries = res.items;
          discoverCountryPicker.renderGrid();
        }
      }).catch(() => {});
    }
  }
  updateWebSubQuotaUi();
  try {
    if (!api.isWeb && !localStorage.getItem('mcii:tourDone:' + user.id)) {
      startTour({ manual: false });
    }
  } catch {}
  if (!api.isWeb && state.settings.autoCheckUpdate !== false) {
    void checkForAppUpdate({ silent: true });
  }
}

async function showEngine() {
  const info = await api.engineStatus();
  $('engine-label').textContent = api.isWeb
    ? '浏览器浏览与组合'
    : info.installed ? `Mihomo ${info.version} · 已就绪` : '未安装测速核心';
  $('engine-status-row').querySelector('.engine-status').dataset.ready = String(info.installed);
}

function showEmpty(parent, body) {
  parent.replaceChildren(element('p', body, 'empty'));
}

async function showTab(next, { restoreDiscover = false, fromTour = false } = {}) {
  const prevTab = state.tab;
  const workspaceEl = $('workspace');
  if (state.tab === 'discover' && (next === 'details' || next === 'compose')) {
    state.discoverScrollTop = workspaceEl.scrollTop;
  } else if (state.tab !== next && next !== 'discover') {
    workspaceEl.scrollTop = 0;
  } else if (state.tab !== next && next === 'discover' && !restoreDiscover) {
    workspaceEl.scrollTop = 0;
  }

  state.tab = next;
  setMobileDrawerOpen(false);
  syncMobileBottomNav(next);
  for (const view of document.querySelectorAll('.view')) view.hidden = view.id !== next;
  for (const item of document.querySelectorAll('[data-tab]')) {
    const active = item.dataset.tab === (next === 'details' ? 'discover' : next);
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  if (prevTab !== next && !tourActive && !fromTour) {
    const head = next === 'details'
      ? document.querySelector('#details .details-header-bar')
      : document.querySelector(`#${next} > .page-head, #${next} > div > .page-head`);
    if (head) {
      head.classList.remove('is-head-entering');
      requestAnimationFrame(() => head.classList.add('is-head-entering'));
    }
  }

  if (fromTour) {
    if (next === 'discover' && state.cards.length) drawCards();
    if (next === 'compose') drawWorkspace();
    if (next === 'subscriptions') renderSubscriptionsCards();
    return;
  }

  const now = Date.now();
  const isStale = (key, maxMs = 30000) => !state.tabFetchedAt[key] || (now - state.tabFetchedAt[key]) > maxMs;

  if (next === 'discover') {
    if (restoreDiscover && state.cards.length) {
      drawCards();
      workspaceEl.scrollTop = state.discoverScrollTop;
      requestAnimationFrame(() => {
        workspaceEl.scrollTop = state.discoverScrollTop;
        if (state.lastOpenedId) {
          const cardBtn = document.querySelector(`[data-source-id="${state.lastOpenedId}"] .card-title`);
          cardBtn?.focus({ preventScroll: true });
        }
      });
    } else if (!state.cards.length || isStale('discover', 45000)) {
      await catalog(state.discoverPage || 1);
    } else {
      drawCards();
    }
  }
  if (next === 'all-nodes') { await window.mciiAllNodes?.onShowTab?.(); }
  if (next === 'publish') {
    if (state.mySources.length && !isStale('publish', 30000)) {
      // Already rendered; refresh quietly if stale
    } else if (state.mySources.length) {
      void mine().catch(() => {});
    } else {
      await mine();
    }
  }
  if (next === 'compose') {
    drawWorkspace();
    if (!state.subscriptions.length || !state.ruleProfiles.length || isStale('subscriptions', 30000)) {
      void Promise.all([subscriptions(), refreshRuleOptions()]).then(() => {
        if (state.tab === 'compose') drawWorkspace();
      }).catch(() => {});
    }
  }
  if (next === 'proxy') {
    await refreshProxyStatus(true);
  }
  if (next === 'proxy-groups') {
    void refreshProxyStatus(false).catch(() => {});
    await refreshProxyGroups();
    scheduleAutoGroupTestIfNeeded();
  }
  if (next === 'subscriptions') {
    $('subscriptions-list-wrap').hidden = false;
    $('subscriptions-detail').hidden = true;
    state.subDetail = null;
    if (state.subscriptions.length) {
      renderSubscriptionsCards();
      if (isStale('subscriptions', 30000)) {
        void Promise.all([refreshRuleOptions(), subscriptions()]).catch(() => {});
      }
    } else {
      await Promise.all([refreshRuleOptions(), subscriptions()]);
    }
  }
  if (next === 'rules') {
    if (state.editingRule && state.ruleProfiles.length) {
      renderRulesList();
      renderRuleEditor();
      if (isStale('rulesList', 60000)) void refreshRuleOptions().then(() => { if (state.tab === 'rules') renderRulesList(); }).catch(() => {});
    } else {
      await loadRulesView();
    }
  }
}

async function returnToDiscover() {
  hideTooltip();
  hideSourceHoverCard();
  await showTab('discover', { restoreDiscover: true });
}

/* ---------------- Discover: Filters, Providers & Catalog ---------------- */

const providerPicker = $('provider-picker');
const providerMenu = $('provider-picker-menu');
const providerSearchInput = $('provider-search-input');

async function loadProvidersList(query = '') {
  try {
    const { items } = await api.providers({ query, favorites: false });
    state.providersCache = items || [];
    renderProviderMenu();
  } catch (error) {
    message(error.message, true);
  }
}

function renderProviderMenu() {
  const list = $('provider-picker-list');
  list.replaceChildren();

  const allRow = element('div', null, 'provider-row');
  const allBtn = element('button', null, 'provider-pick-btn');
  allBtn.type = 'button';
  allBtn.setAttribute('role', 'option');
  allBtn.setAttribute('aria-selected', String(!state.discoverFilters.provider));
  allBtn.append(element('span', '提供者：全部'));
  allBtn.onclick = () => {
    state.discoverFilters.provider = '';
    state.discoverFilters.providerLabel = '';
    $('provider-picker-label').textContent = '提供者：全部';
    providerMenu.hidden = true;
    $('provider-picker-btn').setAttribute('aria-expanded', 'false');
    void perform(() => catalog(false));
  };
  allRow.append(allBtn);
  list.append(allRow);

  if (!state.providersCache.length) {
    list.append(element('p', '无匹配提供者', 'muted'));
    return;
  }

  for (const p of state.providersCache) {
    const row = element('div', null, 'provider-row');
    const pick = element('button', null, 'provider-pick-btn');
    pick.type = 'button';
    pick.setAttribute('role', 'option');
    pick.setAttribute('aria-selected', String(String(state.discoverFilters.provider) === String(p.id)));
    pick.append(element('span', p.display_name));
    pick.onclick = () => {
      state.discoverFilters.provider = String(p.id);
      state.discoverFilters.providerLabel = p.display_name;
      $('provider-picker-label').textContent = `提供者：${p.display_name}`;
      providerMenu.hidden = true;
      $('provider-picker-btn').setAttribute('aria-expanded', 'false');
      void perform(() => catalog(false));
    };

    const fav = createFavoriteButton(p.id, p.favorite, nextFav => {
      p.favorite = nextFav;
      renderProviderMenu();
      drawCards();
      if (state.detail?.source.owner_id && String(state.detail.source.owner_id) === String(p.id)) {
        updateDetailFavoriteButton(nextFav);
      }
    });
    row.append(pick, fav);
    list.append(row);
  }
}

function createFavoriteButton(providerId, initialFav, onChanged) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'icon-btn fav-btn';
  const apply = fav => {
    btn.setAttribute('aria-pressed', String(Boolean(fav)));
    btn.setAttribute('aria-label', fav ? '取消收藏该提供者' : '收藏该提供者');
    btn.dataset.tip = fav ? '已收藏（点击取消）' : '收藏该提供者';
    btn.replaceChildren(icons.createIcon(fav ? 'starFilled' : 'star'));
  };
  apply(initialFav);
  btn.onclick = async event => {
    event.stopPropagation();
    const next = btn.getAttribute('aria-pressed') !== 'true';
    btn.disabled = true;
    try {
      const res = await api.providerFavorite(String(providerId), next);
      apply(res.favorite);
      invalidateCatalogCaches();
      onChanged?.(res.favorite);
      if (state.discoverFilters.favorites && !res.favorite) await catalog(1, { force: true });
    } catch (error) {
      message(error.message, true);
    } finally {
      btn.disabled = false;
    }
  };
  return btn;
}

$('provider-picker-btn').onclick = () => {
  const opening = providerMenu.hidden;
  providerMenu.hidden = !opening;
  $('provider-picker-btn').setAttribute('aria-expanded', String(opening));
  if (opening) {
    void loadProvidersList(providerSearchInput.value.trim());
    providerSearchInput.focus();
  }
};
providerSearchInput.oninput = () => void loadProvidersList(providerSearchInput.value.trim());
/* ---------------- Image-4 Multi-Select Country / Region Picker ---------------- */

const ALL_FILTER_COUNTRIES = [
  ...Object.entries(flags.COUNTRY_NAMES).filter(([c]) => c !== 'CN'),
  ['CN', flags.countryLabel('CN')]
];

const pickerControllers = [];

function bindCountryPicker({
  rootId,
  btnId,
  labelId,
  panelId,
  searchId,
  gridId,
  clearId,
  doneId,
  summaryId,
  getSelected,
  setSelected,
  getCountries,
  onApply
}) {
  const root = $(rootId);
  const btn = $(btnId);
  const panel = $(panelId);
  const search = $(searchId);
  const grid = $(gridId);
  const labelEl = $(labelId);
  const summaryEl = $(summaryId);
  const clearBtn = $(clearId);
  const doneBtn = $(doneId);

  function updateLabel() {
    const sel = getSelected() || [];
    if (!sel.length) {
      labelEl.textContent = '国家 / 地区：全部';
    } else if (sel.length === 1) {
      labelEl.textContent = `国家 / 地区：${flags.countryLabel(sel[0])}`;
    } else {
      labelEl.textContent = `国家 / 地区：已选 ${sel.length} 项`;
    }
    summaryEl.textContent = sel.length
      ? `已选 ${sel.length} 个地区（${sel.map(c => flags.countryLabel(c)).join('、')}）`
      : '当前显示全部地区';
  }

  function renderGrid() {
    grid.replaceChildren();
    const q = search.value.trim().toLowerCase();
    const selectedSet = new Set(getSelected() || []);

    if (!q) {
      const allTile = document.createElement('button');
      allTile.type = 'button';
      allTile.className = 'country-tile';
      allTile.setAttribute('aria-pressed', String(selectedSet.size === 0));
      allTile.append(icons.createIcon('grid'), element('span', '全部', 'country-tile-name'));
      if (selectedSet.size === 0) {
        const chk = element('span', null, 'country-tile-check');
        chk.append(icons.createIcon('check'));
        allTile.append(chk);
      }
      allTile.onclick = () => {
        setSelected([]);
        renderGrid();
        updateLabel();
      };
      grid.append(allTile);
    }

    const list = typeof getCountries === 'function'
      ? getCountries(selectedSet)
      : ALL_FILTER_COUNTRIES.map(([code, name]) => ({ code, name, count: null }));
    for (const item of list) {
      const code = item.code;
      const name = item.name || flags.countryLabel(code);
      if (q && !name.toLowerCase().includes(q) && !code.toLowerCase().includes(q)) continue;
      const isSel = selectedSet.has(code);
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'country-tile';
      tile.dataset.countryCode = code;
      tile.setAttribute('aria-pressed', String(isSel));
      tile.append(flags.createFlagSvg(code), element('span', name, 'country-tile-name'));
      if (Number.isFinite(item.count) && item.count > 0) {
        tile.append(element('span', String(item.count), 'country-tile-count'));
      }
      if (isSel) {
        const chk = element('span', null, 'country-tile-check');
        chk.append(icons.createIcon('check'));
        tile.append(chk);
      }
      tile.onclick = () => {
        if (selectedSet.has(code)) selectedSet.delete(code);
        else selectedSet.add(code);
        setSelected([...selectedSet]);
        renderGrid();
        updateLabel();
      };
      grid.append(tile);
    }
    if (!grid.childElementCount) {
      grid.append(element('p', '无匹配国家或地区', 'muted'));
    }
  }

  btn.onclick = () => {
    const opening = panel.hidden;
    panel.hidden = !opening;
    btn.setAttribute('aria-expanded', String(opening));
    if (opening) {
      renderGrid();
      updateLabel();
      search.focus();
    }
  };
  search.oninput = renderGrid;
  clearBtn.onclick = () => {
    setSelected([]);
    search.value = '';
    renderGrid();
    updateLabel();
  };
  doneBtn.onclick = () => {
    panel.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    onApply();
  };

  const controller = { root, btn, panel, updateLabel, renderGrid, onApply };
  pickerControllers.push(controller);
  return controller;
}

const discoverCountryPicker = bindCountryPicker({
  rootId: 'country-picker',
  btnId: 'country-picker-btn',
  labelId: 'country-picker-label',
  panelId: 'country-picker-panel',
  searchId: 'country-picker-search',
  gridId: 'country-picker-grid',
  clearId: 'country-picker-clear',
  doneId: 'country-picker-done',
  summaryId: 'country-picker-summary',
  getSelected: () => state.discoverFilters.countries,
  setSelected: list => { state.discoverFilters.countries = list; },
  getCountries: selectedSet => {
    const counts = new Map();
    for (const item of state.catalogCountries || []) {
      if (item?.code && Number(item.count) > 0) counts.set(item.code.toUpperCase(), Number(item.count));
    }
    if (!counts.size) {
      return ALL_FILTER_COUNTRIES.map(([code, name]) => ({ code, name, count: null }));
    }
    for (const code of selectedSet) {
      if (!counts.has(code)) counts.set(code, 0);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([code, count]) => ({ code, name: flags.countryLabel(code), count }));
  },
  onApply: () => void perform(() => catalog(false))
});

const detailsCountryPicker = bindCountryPicker({
  rootId: 'details-country-picker',
  btnId: 'details-country-picker-btn',
  labelId: 'details-country-picker-label',
  panelId: 'details-country-picker-panel',
  searchId: 'details-country-picker-search',
  gridId: 'details-country-picker-grid',
  clearId: 'details-country-picker-clear',
  doneId: 'details-country-picker-done',
  summaryId: 'details-country-picker-summary',
  getSelected: () => state.detailCountries,
  setSelected: list => { state.detailCountries = list; },
  getCountries: selectedSet => {
    const counts = new Map();
    for (const node of state.detail?.snapshot?.nodes || []) {
      const code = node?.exitRegion?.country?.toUpperCase();
      if (code && /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'ZZ') {
        counts.set(code, (counts.get(code) || 0) + 1);
      }
    }
    const sourceCountries = state.detail?.snapshot?.exit_countries || state.detail?.source?.exit_countries || [];
    for (const raw of sourceCountries) {
      const code = String(raw || '').toUpperCase();
      if (code && /^[A-Z]{2}$/.test(code) && !counts.has(code)) counts.set(code, 0);
    }
    if (!counts.size) {
      return ALL_FILTER_COUNTRIES.map(([code, name]) => ({ code, name, count: null }));
    }
    for (const code of selectedSet) {
      if (!counts.has(code)) counts.set(code, 0);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([code, count]) => ({ code, name: flags.countryLabel(code), count }));
  },
  onApply: () => void loadDetailsPage(0)
});

document.addEventListener('pointerdown', event => {
  if (!providerPicker.contains(event.target)) {
    providerMenu.hidden = true;
    $('provider-picker-btn').setAttribute('aria-expanded', 'false');
  }
  for (const ctrl of pickerControllers) {
    if (!ctrl.root.contains(event.target) && !ctrl.panel.hidden) {
      ctrl.panel.hidden = true;
      ctrl.btn.setAttribute('aria-expanded', 'false');
      ctrl.onApply();
    }
  }
});

$('filter-sort').onchange = e => {
  state.discoverFilters.sort = e.target.value || 'availability';
  void perform(() => catalog(false));
};
$('filter-favorites-btn').onclick = () => {
  const next = !state.discoverFilters.favorites;
  state.discoverFilters.favorites = next;
  $('filter-favorites-btn').setAttribute('aria-pressed', String(next));
  void perform(() => catalog(false));
};
const filterExclusiveBtn = $('filter-exclusive-btn');
if (filterExclusiveBtn) {
  filterExclusiveBtn.onclick = () => {
    const next = !state.discoverFilters.exclusive;
    state.discoverFilters.exclusive = next;
    filterExclusiveBtn.setAttribute('aria-pressed', String(next));
    void perform(() => catalog(false));
  };
}

function putBoundedCache(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function invalidateCatalogCaches(sourceId = null) {
  state.catalogCache.clear();
  state.tabFetchedAt.discover = 0;
  if (sourceId === '*') {
    state.detailsCache.clear();
    state.pullCache.clear();
  } else if (sourceId) {
    state.pullCache.delete(sourceId);
    const prefix = `${sourceId}:`;
    for (const k of [...state.detailsCache.keys()]) {
      if (k.startsWith(prefix)) state.detailsCache.delete(k);
    }
  }
}

function catalogCacheKey(filters, pageNum) {
  return JSON.stringify([
    [...(filters.countries || [])].sort(),
    filters.provider || '',
    Boolean(filters.favorites),
    Boolean(filters.exclusive),
    filters.sort || 'availability',
    (filters.q || '').trim().toLowerCase(),
    pageNum
  ]);
}

function detailsCacheKey(sourceId, version, page, countries = []) {
  const cKey = [...(countries || [])].map(c => String(c).toUpperCase()).sort().join(',') || 'all';
  return `${sourceId}:${version}:${page}:${cKey}`;
}

function mergeDetailSnapshotNodes(source, snapshot) {
  if (!(source.nodeMap instanceof Map)) {
    source.nodeMap = new Map((source.nodes || []).filter(n => n?.id && n?.config).map(n => [n.id, n]));
  }
  for (const sample of snapshot?.nodes || []) {
    if (sample?.id && sample?.config) {
      source.nodeMap.set(sample.id, { id: sample.id, config: sample.config });
    }
  }
  source.nodes = [...source.nodeMap.values()];
}

let activeCatalogKey = '';

function applyCatalogPageData(pageData, pageNum) {
  state.cards = pageData.items || [];
  state.next = pageData.next ?? null;
  state.discoverPage = pageData.page || pageNum;
  state.discoverTotal = pageData.total ?? state.cards.length;
  state.discoverTotalPages = pageData.totalPages || Math.max(1, Math.ceil(state.discoverTotal / 24));
  state.tabFetchedAt.discover = Date.now();
  drawCards();
}

async function catalog(pageOrReset = 1, { force = false } = {}) {
  const target = $('cards');
  const pageNum = typeof pageOrReset === 'number' && pageOrReset >= 1 ? Math.floor(pageOrReset) : 1;
  const f = state.discoverFilters;
  const queryFilters = {
    countries: f.countries,
    provider: f.provider,
    favorites: f.favorites,
    exclusive: f.exclusive,
    sort: f.sort,
    q: f.query?.trim() || '',
    page: pageNum
  };
  const key = catalogCacheKey(queryFilters, pageNum);
  activeCatalogKey = key;

  if (force) state.catalogCache.clear();
  const cached = !force ? state.catalogCache.get(key) : null;
  const age = cached ? (Date.now() - cached.at) : Infinity;
  if (cached && age < 45000) {
    applyCatalogPageData(cached.data, pageNum);
    if (age >= 15000) {
      void api.catalog(false, null, queryFilters).then(fresh => {
        putBoundedCache(state.catalogCache, key, { at: Date.now(), data: fresh }, 30);
        if (activeCatalogKey === key && state.tab === 'discover') {
          if (JSON.stringify(fresh.items) !== JSON.stringify(cached.data.items) || fresh.total !== cached.data.total) {
            applyCatalogPageData(fresh, pageNum);
          }
        }
      }).catch(() => {});
    }
    return;
  }

  if (!state.cards.length) target.replaceChildren(element('p', '正在加载订阅列表…', 'empty'));
  const pageData = await api.catalog(false, null, queryFilters);
  putBoundedCache(state.catalogCache, key, { at: Date.now(), data: pageData }, 30);
  if (activeCatalogKey !== key) return;
  applyCatalogPageData(pageData, pageNum);
}


function avatarBadge(name, id, source) {
  const fallback = initial(name);
  const avatar=element('span',fallback,'avatar generated-avatar');
  const seed=Array.from(String(id ?? name ?? '')).reduce((value,char)=>((value*31)+char.codePointAt(0))>>>0,0);
  avatar.dataset.tone=String(seed%6);
  const src=resolveAvatarSrc(source);
  if (src) avatar.replaceChildren(avatarImage(src, fallback));
  avatar.setAttribute('aria-hidden','true');
  return avatar;
}

function selectProvider(id, label) {
  state.discoverFilters.provider=String(id ?? '');
  state.discoverFilters.providerLabel=label ?? '';
  $('provider-picker-label').textContent=label ? '提供者：'+label : '提供者：全部';
  providerMenu.hidden=true;
  $('provider-picker-btn').setAttribute('aria-expanded','false');
  if (state.tab!=='discover') return showTab('discover');
  return catalog(false);
}

function drawCards() {
  const target = $('cards');
  target.replaceChildren();
  const query = state.discoverFilters.query.trim().toLowerCase();
  const visible = query
    ? state.cards.filter(item =>
      item.title.toLowerCase().includes(query) || item.provider.toLowerCase().includes(query))
    : state.cards;

  if (!state.cards.length) {
    showEmpty(target, '没有符合当前筛选条件的订阅来源。');
  } else if (!visible.length) {
    showEmpty(target, '当前页面没有匹配搜索词的来源。');
  }

  for (const item of visible) {
    const quota = quotaText(item);
    const full = isSourceFull(item);
    const card = element('article', null, 'card');
    card.dataset.sourceId = item.id;
    card.classList.toggle('chosen', state.chosen.has(item.id));

    const checkBtn = createCheckBtn(state.chosen.has(item.id), '选择 ' + item.title, checked => {
      if (checked) state.chosen.set(item.id,item);
      else state.chosen.delete(item.id);
      card.classList.toggle('chosen',checked);
      drawBasket();
    });
    checkBtn.classList.add('catalog-check');
    checkBtn.disabled=full && !state.chosen.has(item.id);
    checkBtn.dataset.tip=checkBtn.disabled ? '该来源已满' : '选择订阅';

    const head = element('div', null, 'card-head');
    const detail = element('div', null, 'card-head-main');
    const titleRow = element('div', null, 'card-title-row');
    const open = button(item.title, () => navigateTo(() => openDetails(item)));
    open.className = 'card-title';
    titleRow.append(checkBtn, open);
    if (item.is_private) {
      const privPill = element('span', null, `card-private-pill${item.shared_with_me ? ' is-shared-me' : ''}`);
      privPill.append(icons.createIcon('lock'), document.createTextNode(item.shared_with_me ? '共享给我' : '私密'));
      privPill.dataset.tip = item.shared_with_me ? '该私密来源由提供者定向分享给你' : '仅自己和指定分享的用户可见';
      titleRow.append(privPill);
    }
    if (quota) {
      const qPill = element('span', full ? `已满 ${quota}` : quota, `card-quota-pill${full ? ' is-full' : ''}`);
      qPill.dataset.tip = full ? '该来源已达到提供者设置的同时使用人数上限' : '当前使用人数 / 上限';
      titleRow.append(qPill);
    }

    const providerLine = element('div', null, 'card-provider-line');
    const avatar = avatarBadge(item.provider, item.owner_id, item.provider_avatar);
    avatar.classList.add('avatar-xs');
    const providerLink=button(item.provider,()=>selectProvider(item.owner_id,item.provider));
    providerLink.className='provider-link';
    providerLink.dataset.tip='筛选此提供者的订阅';
    providerLine.append(avatar, providerLink);
    const isFav = Boolean(state.favoriteIds?.has(String(item.owner_id)));
    providerLine.append(createFavoriteButton(item.owner_id, isFav, nextFav => {
      if (!state.favoriteIds) state.favoriteIds = new Set();
      if (nextFav) state.favoriteIds.add(String(item.owner_id));
      else state.favoriteIds.delete(String(item.owner_id));
      drawCards();
    }));

    detail.append(titleRow, providerLine);
    head.append(detail);

    const stats = element('div', null, 'stats');
    const repTotal = (item.passed || 0) + (item.failed || 0);
    const repPct = item.reporters && repTotal > 0 ? Math.round((item.passed / repTotal) * 100) : null;
    const estUsable = repPct !== null && item.node_count > 0
      ? Math.min(item.node_count, Math.round((item.node_count * item.passed) / repTotal))
      : null;
    const recentTip = repPct !== null
      ? `近 7 天 ${item.reporters} 位用户实测 · 累计 ${item.passed}/${repTotal} 节点次通过${estUsable !== null ? `（约 ${estUsable}/${item.node_count} 节点可用）` : ''}`
      : '近 7 天暂无其他用户实测回报';
    for (const [value, label, tip] of [
      [item.node_count, '节点总数', null],
      [item.provider_version === item.version ? `${item.provider_passed}/${item.provider_total}` : '待测', '提供者自测', null],
      [repPct !== null ? `${repPct}%` : '暂无', '近期可用', recentTip]
    ]) {
      const box = element('div');
      box.append(element('b', value), element('span', label));
      if (tip) {
        box.dataset.tip = tip;
        box.tabIndex = 0;
        box.setAttribute('aria-label', `${label}：${value}，${tip}`);
      }
      stats.append(box);
    }

    const metaRow = element('div', null, 'card-meta-row');
    metaRow.append(element('span', item.reporters ? `近 7 天 ${item.reporters} 人实测` : '暂无近期反馈'));
    metaRow.append(element('span', quota ? `使用名额 ${quota}` : '不限人数'));

    const quotaRow = renderQuotaRow(item.quota);

    const footer = element('div', null, 'card-footer');
    const fetched = element('time', '更新于 ' + time(item.fetched_at), 'muted');
    fetched.dateTime = item.fetched_at;
    footer.append(fetched,actionIcon('eye','查看节点',()=>openDetails(item)));

    card.addEventListener('click', event => {
      if (event.target.closest('button, input, label, a') || performance.now()<suppressCatalogClick) return;
      if (state.chosen.size && !checkBtn.disabled) checkBtn.click();
      else void navigateTo(() => openDetails(item));
    });

    card.append(head, stats, metaRow);
    const localTest=state.discoverTests.get(item.id);
    if (localTest) card.append(element('span','本机 '+localTest.passed+'/'+localTest.total+' 可用','card-local-test'));
    if (quotaRow) card.append(quotaRow);
    card.append(footer);
    target.append(card);
  }
  const pagerEl = $('discover-pagination');
  if (pagerEl) {
    pagination.renderPagination(pagerEl, {
      current: state.discoverPage || 1,
      total: state.discoverTotalPages || 1,
      ariaLabel: '发现订阅分页',
      onPageChange: nextPage => {
        void perform(async () => {
          await catalog(nextPage);
          $('workspace').scrollTop = 0;
        });
      }
    });
  }
  drawBasket();
}

function drawBasket() {
  let count = 0;
  for (const s of state.compose.sources.values()) count += s.selectedEntries.length;
  $('basket-count').textContent = count || '';
  $('import').disabled = !state.chosen.size;
  const picked=state.chosen.size>0;
  $('discover-batch').hidden = !picked && $('batch-progress').hidden;
  for (const id of ['batch-clear','batch-all','batch-invert','import','batch-count']) $(id).hidden=!picked;
  $('batch-test').hidden = !picked || api.isWeb;
  $('batch-count').textContent = picked ? '已选 '+state.chosen.size : '';
}

/* ---------------- Details & Node Selection ---------------- */

function renderDetailsSkeleton() {
  const grid = $('details-nodes');
  const wrap = element('div', null, 'skeleton-grid');
  for (let i = 0; i < 8; i++) wrap.append(element('div', null, 'skeleton-item'));
  grid.replaceChildren(wrap);
}

function updateDetailFavoriteButton(fav) {
  const btn = $('details-fav-btn');
  btn.setAttribute('aria-pressed', String(Boolean(fav)));
  btn.setAttribute('aria-label', fav ? '取消收藏提供者' : '收藏提供者');
  btn.dataset.tip = fav ? '已收藏提供者（点击取消）' : '收藏该提供者';
  btn.replaceChildren(icons.createIcon(fav ? 'starFilled' : 'star'));
}

async function openDetails(item) {
  if (state.tab === 'discover') state.discoverScrollTop = $('workspace').scrollTop;
  state.lastOpenedId = item.id;
  state.detailFilter = '';
  state.detailCountries = [...state.discoverFilters.countries];
  detailsCountryPicker.updateLabel();
  $('details-node-filter').value = '';
  state.detailStatsExpanded = false;
  $('details-overview').hidden = true;
  const statsBtn = $('details-stats-toggle');
  statsBtn.setAttribute('aria-expanded', 'false');
  statsBtn.setAttribute('aria-label', '展开统计');
  statsBtn.dataset.tip = '展开统计';

  const seq = ++state.detailSeq;
  const existingCompose = state.compose.sources.get(item.id);
  state.detailPicked = new Set(existingCompose ? existingCompose.selectedEntries.map(e => e.id).filter(Boolean) : []);
  // Switch view immediately; seed nodeMap from any cached pull entries so edits/picks never lose data
  const cachedPull = state.pullCache.get(item.id);
  const seedNodes = (cachedPull && cachedPull.version === item.version && Array.isArray(cachedPull.nodes))
    ? cachedPull.nodes
    : [];
  const source = {
    ...item,
    nodeMap: new Map(seedNodes.filter(n => n?.id && n?.config).map(n => [n.id, n])),
    nodes: seedNodes,
    fetchedAt: cachedPull?.fetchedAt ?? item.fetched_at,
    version: item.version
  };
  const dKey = detailsCacheKey(item.id, item.version, 0, state.detailCountries);
  const cachedDetail = state.detailsCache.get(dKey);
  if (cachedDetail && (Date.now() - cachedDetail.at) < 90000) {
    mergeDetailSnapshotNodes(source, cachedDetail.snapshot);
    state.detail = { source, page: 0, snapshot: cachedDetail.snapshot };
    await showTab('details');
    drawDetailsHeader();
    drawDetailsNodes();
    return;
  }

  state.detail = {
    source,
    page: 0,
    snapshot: { ...item, filteredNodeCount: item.node_count ?? 0, nodes: [], regions: [] }
  };
  await showTab('details');
  drawDetailsHeader();
  renderDetailsSkeleton();
  $('details-pagination').hidden = true;
  $('details-pagination').replaceChildren();

  try {
    const snapshot = await api.details(item.id, item.version, 0, state.detailCountries);
    if (seq !== state.detailSeq) return;
    putBoundedCache(state.detailsCache, dKey, { at: Date.now(), snapshot }, 40);
    mergeDetailSnapshotNodes(source, snapshot);
    source.pulledAt = new Date().toISOString();
    state.detail = { source, page: 0, snapshot };
    if (state.tab === 'details') {
      drawDetailsHeader();
      drawDetailsNodes();
    }
  } catch (error) {
    if (seq === state.detailSeq) {
      message(errorMessage(error, '加载节点详情失败'), true);
      if (state.tab === 'details') drawDetailsNodes();
    }
  }
}

async function loadDetailsPage(pageIndex) {
  if (!state.detail) return;
  const { source, snapshot: curSnap } = state.detail;
  const totalCount = curSnap?.filteredNodeCount ?? source.node_count ?? source.nodes.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / detailsPerPage));
  const clamped = Math.min(totalPages - 1, Math.max(0, pageIndex));
  const seq = ++state.detailSeq;
  const dKey = detailsCacheKey(source.id, source.version, clamped, state.detailCountries);
  const cachedDetail = state.detailsCache.get(dKey);
  if (cachedDetail && (Date.now() - cachedDetail.at) < 90000) {
    mergeDetailSnapshotNodes(source, cachedDetail.snapshot);
    state.detail.page = clamped;
    state.detail.snapshot = cachedDetail.snapshot;
    drawDetailsNodes();
    $('workspace').scrollTop = 0;
    return;
  }
  renderDetailsSkeleton();
  try {
    const snapshot = await api.details(source.id, source.version, clamped, state.detailCountries);
    if (seq !== state.detailSeq) return;
    putBoundedCache(state.detailsCache, dKey, { at: Date.now(), snapshot }, 40);
    mergeDetailSnapshotNodes(source, snapshot);
    state.detail.page = clamped;
    state.detail.snapshot = snapshot;
    drawDetailsNodes();
    $('workspace').scrollTop = 0;
  } catch (error) {
    if (seq === state.detailSeq) {
      message(errorMessage(error), true);
      drawDetailsNodes();
    }
  }
}

function buildDetailStatCard({ iconName, title, tag, headline, percent = null, delayMs = null, lines = [], tone = 'neutral' }) {
  const card = element('article', null, `detail-summary detail-stat-card is-${tone}`);
  const head = element('div', null, 'detail-stat-head');
  const titleWrap = element('div', null, 'detail-stat-title');
  if (icons?.createIcon && iconName) titleWrap.append(icons.createIcon(iconName));
  titleWrap.append(element('h3', title));
  head.append(titleWrap);
  if (tag) head.append(element('span', tag, 'detail-stat-tag'));
  card.append(head);

  const hero = element('div', null, 'detail-stat-hero');
  hero.append(element('strong', headline));
  if (percent !== null && Number.isFinite(percent)) {
    hero.append(element('span', `${percent}% 可用`, 'detail-stat-pct'));
  }
  if (delayMs !== null && Number.isFinite(delayMs)) {
    const dCls = delayMs >= 600 ? 'state-warn' : 'state-pass';
    hero.append(element('span', `${delayMs} ms`, `detail-stat-delay ${dCls}`));
  }
  card.append(hero);

  if (percent !== null && Number.isFinite(percent)) {
    const meter = element('div', null, 'stat-meter');
    meter.setAttribute('aria-hidden', 'true');
    const fill = element('div', null, 'stat-meter-fill');
    fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
    meter.append(fill);
    card.append(meter);
  }

  if (lines.length) {
    const meta = element('div', null, 'detail-stat-lines');
    for (const row of lines) {
      if (!row) continue;
      const p = element('p');
      if (row.label) p.append(element('span', row.label, 'detail-stat-k'));
      p.append(element('span', row.value, 'detail-stat-v'));
      meta.append(p);
    }
    card.append(meta);
  }
  return card;
}


function updateDetailsImportButton() {
  if (!state.detail) return;
  const count=state.detailPicked.size;
  const full=isSourceFull(state.detail.snapshot);
  const testing=activeTest?.area==='details';
  const importBtn=$('details-import');
  $('details-batch').hidden=!count && !testing;
  for (const id of ['details-clear','details-all','details-invert','details-select-available','details-import','details-picked-count']) $(id).hidden=!count;
  $('details-picked-count').textContent=count ? '已选 '+count+' 个':'';
  $('details-test').hidden=!count || api.isWeb || testing;
  $('details-test').disabled=!count || Boolean(activeTest);
  importBtn.disabled=!count || full || testing;
  importBtn.dataset.tip=full ? '使用名额已满':'加入工作台';
  updateTestCancel('details');
}

function drawDetailsHeader() {
  const { source, snapshot } = state.detail;
  $('details-title').textContent = snapshot.title;
  const privPill = $('details-private-pill');
  if (privPill) {
    const isPriv = Boolean(snapshot.is_private || source.is_private);
    const sharedMe = Boolean(snapshot.shared_with_me || source.shared_with_me);
    privPill.hidden = !isPriv;
    if (isPriv) {
      privPill.className = `card-private-pill${sharedMe ? ' is-shared-me' : ''}`;
      privPill.replaceChildren(icons.createIcon('lock'), document.createTextNode(sharedMe ? '共享给我' : '私密'));
      privPill.dataset.tip = sharedMe ? '该私密来源由提供者定向分享给你' : '仅自己和指定分享的用户可见';
    }
  }

  const isFav = Boolean(state.favoriteIds?.has(String(snapshot.owner_id)));
  updateDetailFavoriteButton(isFav);
  $('details-fav-btn').onclick = async () => {
    const next = $('details-fav-btn').getAttribute('aria-pressed') !== 'true';
    try {
      const res = await api.providerFavorite(String(snapshot.owner_id), next);
      if (!state.favoriteIds) state.favoriteIds = new Set();
      if (res.favorite) state.favoriteIds.add(String(snapshot.owner_id));
      else state.favoriteIds.delete(String(snapshot.owner_id));
      invalidateCatalogCaches();
      updateDetailFavoriteButton(res.favorite);
    } catch (error) { message(error.message, true); }
  };

  const providerCurrent = snapshot.provider_version === source.version;
  const retest = snapshot.providerRetest;
  const retestLabel = retest ? `${retest.passed}/${retest.passed+retest.failed} 可用${retest.avgDelay!=null ? ` · 平均 ${retest.avgDelay} ms` : ''}` : '';
  const rateText = providerCurrent && snapshot.provider_total
    ? `${Math.round((snapshot.provider_passed / snapshot.provider_total) * 100)}% 可用`
    : '待实测';
  const quota = quotaText(snapshot);
  const metaParts = [snapshot.provider, `${snapshot.node_count} 个节点`, `自测 ${rateText}`];
  if (quota) metaParts.push(`使用名额 ${quota}`);
  metaParts.push(`更新于 ${time(snapshot.fetched_at)}`);
  $('details-subtitle').textContent = metaParts.join(' · ');

  updateDetailsImportButton();

  const pills = $('details-summary-pills');
  pills.replaceChildren();

  const pPill = element('span', null, `summary-pill ${providerCurrent ? 'is-good' : ''}`);
  pPill.append(
    element('span', '提供者自测'),
    element('strong', providerCurrent ? `${snapshot.provider_passed}/${snapshot.provider_total}` : '待实测'),
    element('span', providerCurrent ? time(snapshot.provider_tested_at) : '待完成', 'muted')
  );
  pills.append(pPill);
  if (retest) {
    const pill=element('span',null,'summary-pill');
    pill.append(element('span','提供者复测'),element('strong',retestLabel));
    pills.append(pill);
  }

  const reporterCount = snapshot.regions.reduce((total, region) => total + region.reporters, 0);
  const uPassed = snapshot.regions.reduce((total, region) => total + region.passed, 0);
  const uTotal = snapshot.regions.reduce((total, region) => total + region.passed + region.failed, 0);
  const uPct = reporterCount && uTotal > 0 ? Math.round((uPassed / uTotal) * 100) : null;
  const uEstUsable = uPct !== null && snapshot.node_count > 0
    ? Math.min(snapshot.node_count, Math.round((snapshot.node_count * uPassed) / uTotal))
    : null;
  const latest = snapshot.latestReport || null;
  const uPill = element('span', null, `summary-pill ${reporterCount && uPassed ? 'is-good' : ''}`);
  uPill.dataset.tip = uPct !== null
    ? `近 7 天 ${reporterCount} 位用户实测 · 累计 ${uPassed}/${uTotal} 节点次通过${uEstUsable !== null ? `（约 ${uEstUsable}/${snapshot.node_count} 节点可用）` : ''}`
    : '近 7 天暂无其他用户实测回报';
  uPill.tabIndex = 0;
  uPill.append(
    element('span', '用户实测'),
    element('strong', uPct !== null ? `${reporterCount} 人 · ${uPct}%` : '暂无其他用户样本'),
    element('span', latest ? `最近 ${latest.passed}/${latest.passed + latest.failed}${latest.avgDelay != null ? ' · ' + latest.avgDelay + ' ms' : ''}` : '近 7 天', 'muted')
  );
  pills.append(uPill);

  const qRow = renderQuotaRow(snapshot.quota);
  if (qRow) pills.append(qRow);

  const pPct = providerCurrent && snapshot.provider_total
    ? Math.round((snapshot.provider_passed / snapshot.provider_total) * 100)
    : null;
  const providerPanel = buildDetailStatCard({
    iconName: 'shield',
    title: '提供者自测',
    tag: providerCurrent ? '当前版本' : '待实测',
    headline: providerCurrent ? `${snapshot.provider_passed} / ${snapshot.provider_total}` : '暂未自测',
    percent: pPct,
    delayMs: retest?.avgDelay ?? null,
    tone: providerCurrent && pPct >= 60 ? 'good' : 'neutral',
    lines: [
      {
        label: '发布自测',
        value: providerCurrent ? time(snapshot.provider_tested_at) : '尚未完成当前版本发布自测'
      },
      retest
        ? {
            label: '提供者复测',
            value: `${retest.passed}/${retest.passed + retest.failed} 可用 · ${time(retest.tested_at)}`
          }
        : null
    ]
  });

  const latestTotal = latest ? latest.passed + latest.failed : 0;
  const latestPct = latestTotal ? Math.round((latest.passed / latestTotal) * 100) : null;
  const usersPanel = buildDetailStatCard({
    iconName: 'activity',
    title: '使用者最近实测',
    tag: reporterCount ? `近 7 天 ${reporterCount} 人` : '暂无样本',
    headline: latest ? `${latest.passed} / ${latestTotal}` : '暂无近期反馈',
    percent: latestPct,
    delayMs: latest?.avgDelay ?? null,
    tone: latest && latest.passed > 0 ? 'good' : 'neutral',
    lines: latest
      ? [
          { label: '最近回报', value: time(latest.tested_at) },
          {
            label: '7 天累计',
            value: `${reporterCount} 位使用者 · ${uPassed} / ${uTotal} 次节点通过`
          }
        ]
      : [{ label: '统计说明', value: '其他用户测速当前版本后将实时更新' }]
  });
  $('details-overview').replaceChildren(providerPanel, usersPanel);
  $('details-sampling').textContent = `用户均值取最近 ${snapshot.sampleLimit} 位其他用户的成功测速`;
}

function addPickedNodesToCompose(source, nodeIds) {
  if (!nodeIds.length) return;
  if (!state.compose.sources.has(source.id) && state.compose.sources.size >= 30) {
    message('单条订阅最多组合 30 个来源，请先精简工作台来源', true);
    return;
  }
  const nodeMap = source.nodeMap instanceof Map
    ? source.nodeMap
    : new Map((source.nodes || []).map(n => [n.id, n]));
  const existingMap = new Map((state.compose.sources.get(source.id)?.selectedEntries || []).map(e => [e.id, e]));
  const byId = new Map((state.detail?.snapshot?.nodes || []).map(s => [s.id, s]));
  const selectedEntries = [];
  for (const nid of new Set(nodeIds)) {
    const n = nodeMap.get(nid);
    if (n?.config) {
      selectedEntries.push({
        originalId: n.id,
        id: n.id,
        name: n.config.name,
        protocol: n.config.type,
        country: byId.get(n.id)?.exitRegion?.country || existingMap.get(nid)?.country || null,
        status: 'available',
        via: 'id',
        config: n.config
      });
    } else if (existingMap.has(nid)) {
      selectedEntries.push(existingMap.get(nid));
    }
  }

  state.compose.sources.set(source.id, {
    id: source.id,
    title: source.title,
    provider: source.provider,
    providerId: source.owner_id,
    version: source.version,
    status: 'current',
    kind: source.kind,
    fetchedAt: source.fetchedAt || source.fetched_at,
    availableNodes: source.nodes,
    selectedEntries
  });
  drawBasket();
}

function openNodeDetailModal(node, sample, local, snapshot) {
  if (window.mciiAllNodes?.openNodeDetailModal?.(node, sample, local, snapshot, { nodeIpQuality, renderWebQualityGate })) return;
  const exitVerified = flags.resolveVerifiedExit(local?.exitCountry
    ? {exitCountry:local.exitCountry,method:'desktop-egress'} : sample?.exitRegion || sample?.exit || node.exit);
  const rows = [
    ['节点名称', node.config.name],
    ['传输协议', `${String(node.config.type || '').toUpperCase()}${node.config.network ? ' / ' + node.config.network : ''}`],
    ['服务器地址', `${node.config.server}:${node.config.port}`],
    ['实测出口', exitVerified ? `${exitVerified.name} (${exitVerified.code})${exitVerified.verifiedAt ? ' · ' + time(exitVerified.verifiedAt) : ''}` : '出口地区未知'],
    ...(!api.isWeb && local?.exitIp ? [['实测出口 IP', local.exitIp]] : []),
    ['提供者自测', sample?.provider ? latencyLabel(sample.provider) : '未测'],
    ...(sample?.providerRetest ? [['提供者复测', latencyLabel(sample.providerRetest)]] : []),
    ['用户均值', sample?.usage ? `${sample.usage.delay === null ? '无延迟记录' : sample.usage.delay + ' ms'} · ${sample.usage.passed} / ${sample.usage.total} 可用` : '暂无'],
    ...(!api.isWeb ? [['我的测速', latencyLabel(local)]] : [])
  ];
  const dl = document.createElement('dl');
  dl.className = 'kv-grid';
  for (const [k, v] of rows) dl.append(element('dt', k), element('dd', v));
  const qualityCell=element('dd');
  if (api.isWeb) {
    qualityCell.append(renderWebQualityGate());
  } else {
    qualityCell.append(renderQualityBadges(nodeIpQuality(local,sample?.exitRegion)));
  }
  dl.append(element('dt','出口质量'),qualityCell);
  void openModal({
    title: '节点详情',
    bodyNodes: [dl],
    buttons: [{ label: '关闭', cls: 'primary', value: true }]
  });
}

function drawDetailsNodes() {
  if (!state.detail) return;
  const { source, page, snapshot } = state.detail;
  const grid = $('details-nodes');
  grid.replaceChildren();

  const sourceNodeById = source.nodeMap instanceof Map
    ? source.nodeMap
    : new Map((source.nodes || []).map(node => [node.id, node]));
  const byId = new Map((snapshot.nodes || []).map(sample => [sample.id, sample]));
  const pageSlice = (snapshot.nodes || [])
    .map(sample => (sample?.config ? { id: sample.id, config: sample.config } : sourceNodeById.get(sample.id)))
    .filter(Boolean);
  const q = state.detailFilter.trim().toLowerCase();
  const visible = q
    ? pageSlice.filter(node =>
      node.config.name.toLowerCase().includes(q) || String(node.config.type || '').toLowerCase().includes(q))
    : pageSlice;

  if (!pageSlice.length && state.detailCountries.length) {
    const emptyBox = element('div', null, 'empty details-filtered-empty');
    emptyBox.append(element('p', '当前筛选国家下暂无已验证节点。'));
    const resetBtn = button('清空国家筛选', () => {
      state.detailCountries = [];
      detailsCountryPicker.updateLabel();
      void loadDetailsPage(0);
    });
    resetBtn.className = 'quiet compact-btn';
    emptyBox.append(resetBtn);
    grid.append(emptyBox);
  } else if (!pageSlice.length) showEmpty(grid, '该来源暂无节点。');
  else if (!visible.length) showEmpty(grid, '当前页没有匹配的节点。');

  const composeEntry = state.compose.sources.get(source.id);
  const inComposeIds = new Set(composeEntry ? composeEntry.selectedEntries.map(e => e.id).filter(Boolean) : []);

  const frag = document.createDocumentFragment();
  for (const node of visible) {
    const sample = byId.get(node.id);
    const local = state.results.get(node.id);
    const testing = state.testingNodes.has(node.id);
    const picked = state.detailPicked.has(node.id);
    const inWorkspace = inComposeIds.has(node.id);

    const exitInfo = local?.exitCountry
      ? { exitCountry: local.exitCountry, method: 'desktop-egress' }
      : (sample?.exitRegion || null);
    const proto = String(node.config.type || '').toUpperCase();

    const metrics = element('div', null, 'node-metrics');
    const pBox = element('div', null, 'node-metric');
    const providerResult=sample?.providerRetest ?? sample?.provider;
    pBox.append(
      element('span', '提供者', 'node-metric-label'),
      element('span', latencyLabel(providerResult), `node-metric-value ${latencyStateClass(providerResult)}`),
      element('span', sample?.providerRetest ? '提供者复测' : sample?.provider ? '提供者自测' : '—', 'node-metric-sub')
    );

    const uBox = element('div', null, 'node-metric');
    let uVal = '暂无';
    let uCls = 'state-untested';
    let uSub = '暂无其他用户样本';
    if (sample?.usage) {
      const u = sample.usage;
      uVal = u.delay === null ? (u.passed ? '可用' : '不可用') : `${u.delay} ms`;
      uCls = u.passed > 0 ? 'state-pass' : 'state-fail';
      uSub = `${u.passed}/${u.total} 样本`;
    }
    uBox.append(
      element('span', '用户均值', 'node-metric-label'),
      element('span', uVal, `node-metric-value ${uCls}`),
      element('span', uSub, 'node-metric-sub')
    );

    if (api.isWeb) {
      metrics.append(pBox, uBox);
    } else {
      const mBox = element('div', null, 'node-metric');
      mBox.append(
        element('span', '我的测速', 'node-metric-label'),
        element('span', testing ? '测速中…' : latencyLabel(local), `node-metric-value ${testing ? 'state-testing' : latencyStateClass(local)}`),
        element('span', testing ? '进行中' : (local ? '本机实测' : '未测试'), 'node-metric-sub')
      );
      metrics.append(pBox, uBox, mBox);
    }

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = `node-action-btn${testing ? ' is-testing' : ''}`;
    testBtn.disabled = api.isWeb || testing;
    const testTip = api.isWeb ? '单节点测速请在桌面端体验' : (testing ? '正在测速…' : '测试此节点');
    testBtn.dataset.tip = testTip;
    testBtn.setAttribute('aria-label', `${testTip}：${node.config.name}`);
    testBtn.append(icons.createIcon(testing ? 'spinner' : 'bolt'));
    testBtn.onclick = () => void performNodeTest(node);

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = `node-action-btn${inWorkspace ? ' is-active' : ''}`;
    const addTip = inWorkspace ? '已加入工作台（点击移出）' : '单独加入工作台';
    addBtn.dataset.tip = addTip;
    addBtn.setAttribute('aria-label', `${addTip}：${node.config.name}`);
    addBtn.append(icons.createIcon(inWorkspace ? 'added' : 'plus'));
    addBtn.onclick = () => {
      if (inWorkspace) {
        state.detailPicked.delete(node.id);
        const cur = state.compose.sources.get(source.id);
        if (cur) {
          cur.selectedEntries = cur.selectedEntries.filter(e => e.id !== node.id);
          if (!cur.selectedEntries.length) state.compose.sources.delete(source.id);
        }
        message(`已从工作台移出「${node.config.name}」`);
      } else {
        state.detailPicked.add(node.id);
        const cur = state.compose.sources.get(source.id);
        const mergedIds = [...new Set([...(cur ? cur.selectedEntries.map(e => e.id).filter(Boolean) : []), node.id])];
        addPickedNodesToCompose(source, mergedIds);
        message(`已将「${node.config.name}」加入工作台`);
      }
      updateDetailsImportButton();
      drawDetailsNodes();
      drawBasket();
    };

    const infoBtn = document.createElement('button');
    infoBtn.type = 'button';
    infoBtn.className = 'node-action-btn';
    infoBtn.dataset.tip = '查看详情';
    infoBtn.setAttribute('aria-label', `查看节点详情：${node.config.name}`);
    infoBtn.append(icons.createIcon('eye'));
    infoBtn.onclick = () => openNodeDetailModal(node, sample, local, snapshot);

    const card = ui.renderNodeCard({
      nodeId: node.id,
      name: node.config.name,
      protocol: proto,
      exitInfo,
      formatTime: time,
      picked,
      inWorkspace,
      onTogglePick: checked => {
        if (checked) state.detailPicked.add(node.id);
        else state.detailPicked.delete(node.id);
        updateDetailsImportButton();
      },
      renderCheckBtn: createCheckBtn,
      metricsNode: metrics,
      qualityNode: api.isWeb ? renderWebQualityGate() : renderQualityBadges(nodeIpQuality(local, sample?.exitRegion)),
      actions: api.isWeb ? [addBtn, infoBtn] : [testBtn, addBtn, infoBtn]
    });
    frag.append(card);
  }
  grid.append(frag);

  const totalCount = snapshot.filteredNodeCount ?? source.node_count ?? source.nodes.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / detailsPerPage));
  pagination.renderPagination($('details-pagination'), {
    current: page + 1,
    total: totalPages,
    ariaLabel: '节点列表分页',
    onPageChange: target1Based => void loadDetailsPage(target1Based - 1)
  });
}

function detailsReportPayloadResults(results) {
  return (results || []).map(r => ({
    id: r.id,
    outcome: r.outcome,
    ...(r.delay != null && { delay: r.delay }),
    ...(r.exitCountry && { exitCountry: r.exitCountry }),
    ...(r.ipQuality && { ipQuality: r.ipQuality })
  }));
}

async function testDetailNodes(nodes) {
  if (!state.detail || !nodes.length) return;
  const { source, page } = state.detail;
  const { results, cancelled } = await runInteractiveTest('details', nodes);
  for (const result of results) saveNodeTestResult(result.id, result);
  if (results.length) {
    enqueueReportTests(
      [{ id: source.id, version: source.version, ids: results.map(row => row.id) }],
      detailsReportPayloadResults(results),
      async report => {
        if (report.count && state.detail?.source.id === source.id && state.detail.page === page) {
          try {
            state.detail.snapshot = await api.details(source.id, source.version, page, state.detailCountries);
            drawDetailsHeader();
            drawDetailsNodes();
          } catch { /* Source changed during background report. */ }
        }
      }
    );
  }
  drawDetailsNodes();
  testingMessage(results, nodes.length === 1, cancelled);
}

async function performNodeTest(node) {
  if (!state.detail || !node?.id || state.testingNodes.has(node.id)) return;
  const { source, page } = state.detail;
  state.testingNodes.add(node.id);
  drawDetailsNodes();
  try {
    const [result] = await api.test([node], 'usage', true);
    if (result) {
      saveNodeTestResult(node.id, result);
      enqueueReportTests(
        [{ id: source.id, version: source.version, ids: [node.id] }],
        detailsReportPayloadResults([result]),
        async report => {
          if (report.count && state.detail?.source.id === source.id && state.detail.page === page) {
            try {
              state.detail.snapshot = await api.details(source.id, source.version, page, state.detailCountries);
              drawDetailsHeader();
              drawDetailsNodes();
            } catch {}
          }
        }
      );
    }
  } catch (error) {
    if (!handleEngineError(error)) message(errorMessage(error), true);
  } finally {
    state.testingNodes.delete(node.id);
    if (state.tab === 'details' && state.detail?.source.id === source.id) drawDetailsNodes();
  }
}

$('details-test').onclick = () => {
  const nodes = state.detail?.source.nodes.filter(node => state.detailPicked.has(node.id)) ?? [];
  void testDetailNodes(nodes).catch(error => {
    if (!handleEngineError(error)) message(errorMessage(error), true);
  });
};

$('details-back').onclick = () => void navigateTo(returnToDiscover);
$('details-stats-toggle').onclick = () => {
  state.detailStatsExpanded = !state.detailStatsExpanded;
  const btn = $('details-stats-toggle');
  $('details-overview').hidden = !state.detailStatsExpanded;
  btn.setAttribute('aria-expanded', String(state.detailStatsExpanded));
  const label = state.detailStatsExpanded ? '收起统计' : '展开统计';
  btn.setAttribute('aria-label', label);
  btn.dataset.tip = label;
};
$('details-node-filter').oninput = event => {
  state.detailFilter = event.target.value;
  drawDetailsNodes();
};
$('details-import').onclick = () => perform(async () => {
  if (!state.detail || !state.detailPicked.size) return;
  const added = state.detailPicked.size;
  const source=state.detail.source;
  const existing=state.compose.sources.get(source.id)?.selectedEntries.map(item=>item.id).filter(Boolean) ?? [];
  addPickedNodesToCompose(source,[...new Set([...existing,...state.detailPicked])]);
  drawDetailsNodes();
  updateDetailsImportButton();
  message(`已加入 ${added} 个节点至组合工作台`, false, {
    label: '查看工作台',
    onClick: () => void perform(() => showTab('compose'))
  });
});


let suppressCatalogClick = 0;
const cardsGrid=$('cards');
const selectionBox=element('div',null,'marquee-selection');
selectionBox.hidden=true;
document.body.append(selectionBox);
let dragSelection=null;
const selectionWorkspace=$('workspace');

function visibleSourceCards() {
  return [...cardsGrid.querySelectorAll('[data-source-id]')].filter(card=>!card.querySelector('.catalog-check')?.disabled);
}

function updateDiscoverSelection(ids, baseline, invert) {
  for (const id of ids) {
    const card = state.cards.find(item=>item.id===id);
    if (!card) continue;
    if (invert && baseline.has(id)) state.chosen.delete(id);
    else state.chosen.set(id,card);
  }
}


const detailsGrid=$('details-nodes');
function selectionControls(area) {
  const details=area==='details';
  return [...(details ? detailsGrid : cardsGrid).querySelectorAll(details ? '[data-node-id]' : '[data-source-id]')]
    .map(card=>({card,id:details ? card.dataset.nodeId : card.dataset.sourceId,button:card.querySelector('.check-toggle-btn')}))
    .filter(item=>item.button && !item.button.disabled);
}

function paintSelection(area,controls,selected) {
  for (const {card,id,button} of controls) {
    const checked=selected.has(id);
    card.classList.toggle(area==='details' ? 'is-picked':'chosen',checked);
    button.setAttribute('aria-checked',String(checked));
  }
  if (area==='details') updateDetailsImportButton();
  else drawBasket();
}

document.addEventListener('pointerdown',event=>{
  if (tourActive && !tourLayer.hidden) return;
  const area=state.tab;
  if (!['discover','details'].includes(area) || event.pointerType!=='mouse' || event.button!==0 ||
      event.target.closest('button,input,textarea,select,a,[role=dialog],.app-modal-backdrop,.discover-batch')) return;
  if (!selectionWorkspace.contains(event.target)) return;
  const bounds=selectionWorkspace.getBoundingClientRect();
  if (event.clientX>=bounds.left+selectionWorkspace.clientWidth || event.clientY>=bounds.top+selectionWorkspace.clientHeight) return;
  if (event.target.closest('.details-sticky-top,.page-head,.catalog-toolbar,#details-pagination,#catalog-pagination,[role=menu]')) return;
  const baseline=area==='details' ? new Set(state.detailPicked) : new Map(state.chosen);
  dragSelection={area,pointerId:event.pointerId,x:event.clientX,y:event.clientY,scrollTop:selectionWorkspace.scrollTop,active:false,baseline};
});
document.addEventListener('pointermove',event=>{
  if (!dragSelection || event.pointerId!==dragSelection.pointerId) return;
  const {area,x,y}=dragSelection;
  if (!(event.buttons&1)) return stopMarquee(true);
  if (area!==state.tab) return stopMarquee(true);
  if (!dragSelection.active && Math.hypot(event.clientX-x,event.clientY-y)<7) return;
  dragSelection.active=true;
  dragSelection.currentX=event.clientX;
  dragSelection.currentY=event.clientY;
  paintMarquee();
});
selectionWorkspace.addEventListener('scroll',()=>{
  if (tourActive && !tourLayer.hidden) {
    positionTourSpotlight(TOUR_STEPS[tourIndex]?.target);
    return;
  }
  if (dragSelection?.active) paintMarquee();
  else if (dragSelection) stopMarquee(true);
},{passive:true});

function paintMarquee() {
  const {area,x,y,scrollTop,baseline,currentX,currentY}=dragSelection;
  if (area!==state.tab) return stopMarquee(true);
  const clip=selectionWorkspace.getBoundingClientRect();
  const left=Math.max(clip.left,Math.min(x,currentX)),right=Math.min(clip.right,Math.max(x,currentX));
  const anchorY=y+scrollTop-selectionWorkspace.scrollTop;
  const pointerY=Math.min(clip.bottom,Math.max(clip.top,currentY));
  const top=Math.min(anchorY,pointerY),bottom=Math.max(anchorY,pointerY);
  const shownTop=Math.max(top,clip.top),shownBottom=Math.min(bottom,clip.bottom);
  Object.assign(selectionBox.style,{left:left+'px',top:shownTop+'px',width:Math.max(0,right-left)+'px',
    height:Math.max(0,shownBottom-shownTop)+'px'});
  selectionBox.hidden=false;
  const controls=selectionControls(area);
  const hit=controls.filter(({card})=>{
    const rect=card.getBoundingClientRect();
    return Math.max(left,rect.left)<Math.min(right,rect.right) &&
      Math.max(top,rect.top)<Math.min(bottom,rect.bottom);
  });
  if (area==='details') {
    state.detailPicked=new Set(baseline);
    for (const {id} of hit) {
      if (baseline.has(id)) state.detailPicked.delete(id);
      else state.detailPicked.add(id);
    }
    paintSelection(area,controls,state.detailPicked);
  } else {
    state.chosen=new Map(baseline);
    updateDiscoverSelection(hit.map(card=>card.id),baseline,true);
    paintSelection(area,controls,state.chosen);
  }
}
function stopMarquee(cancel=false) {
  if (!dragSelection) return;
  const {area,active,baseline}=dragSelection;
  dragSelection=null;
  selectionBox.hidden=true;
  if (!active) return;
  suppressCatalogClick=performance.now()+300;
  if (cancel) {
    if (area==='details') state.detailPicked=baseline;
    else state.chosen=baseline;
    paintSelection(area,selectionControls(area),baseline);
  }
}
document.addEventListener('pointerup',event=>{if (event.pointerId===dragSelection?.pointerId) stopMarquee();});
document.addEventListener('pointercancel',event=>{if (event.pointerId===dragSelection?.pointerId) stopMarquee(true);});
window.addEventListener('blur',()=>stopMarquee(true));

$('batch-clear').onclick=()=>{state.chosen.clear();drawCards();};
$('batch-all').onclick=()=>{
  updateDiscoverSelection(visibleSourceCards().map(card=>card.dataset.sourceId),state.chosen,false);
  drawCards();
};
$('batch-invert').onclick=()=>{
  updateDiscoverSelection(visibleSourceCards().map(card=>card.dataset.sourceId),new Map(state.chosen),true);
  drawCards();
};

function isDetailNodeAvailable(nodeId, sample) {
  const local = state.results.get(nodeId);
  if (local) return local.outcome === 'pass';
  if (sample?.usage && sample.usage.total > 0) return sample.usage.passed > 0;
  if (sample?.providerRetest) return sample.providerRetest.outcome === 'pass';
  if (sample?.provider) return sample.provider.outcome === 'pass';
  return false;
}

function changeDetailsSelection(mode) {
  const controls=selectionControls('details');
  if (mode==='clear') {
    state.detailPicked.clear();
  } else if (mode==='available') {
    const sampleById = new Map((state.detail?.snapshot?.nodes || []).map(n => [n.id, n]));
    let matched = 0;
    for (const {id} of controls) {
      if (isDetailNodeAvailable(id, sampleById.get(id))) {
        state.detailPicked.add(id);
        matched++;
      } else {
        state.detailPicked.delete(id);
      }
    }
    if (!matched) {
      message('当前列表暂无已验证可用的节点');
    } else {
      message(`已选中 ${matched} 个可用节点`);
    }
  } else {
    for (const {id} of controls) {
      if (mode==='invert' && state.detailPicked.has(id)) state.detailPicked.delete(id);
      else state.detailPicked.add(id);
    }
  }
  paintSelection('details',controls,state.detailPicked);
}
$('details-all').onclick=()=>changeDetailsSelection('all');
$('details-invert').onclick=()=>changeDetailsSelection('invert');
$('details-select-available').onclick=()=>changeDetailsSelection('available');
$('details-pick-available-btn').onclick=()=>changeDetailsSelection('available');
$('details-clear').onclick=()=>changeDetailsSelection('clear');

const testControls={
  details:'details-test-cancel',
  compose:'compose-test-cancel',
  discover:'discover-test-cancel'
};
let activeTest=null;

function updateTestCancel(area) {
  const button=$(testControls[area]);
  const current=activeTest?.area===area ? activeTest : null;
  button.hidden=!current;
  button.disabled=!current?.ready || current.stopping;
}

for (const [area,id] of Object.entries(testControls)) $(id).onclick=async()=>{
  const current=activeTest;
  if (current?.area!==area || current.stopping || !current.ready) return;
  current.stopping=true;
  updateTestCancel(area);
  try { current.cancelled=await api.cancelTest(); }
  catch(error) { message(error.message || String(error),true); }
  finally {
    if (!current.cancelled && activeTest===current) {
      current.stopping=false;
      updateTestCancel(area);
    }
  }
};

async function runInteractiveTest(area,nodes) {
  if (activeTest) throw new Error('已有测速任务在运行');
  const job={area,ready:false,stopping:false,cancelled:false};
  activeTest=job;
  if (area==='details') {
    for (const node of nodes) state.testingNodes.add(node.id);
    $('details-test-progress').hidden=false;
    $('details-test-progress').textContent='0 / '+nodes.length;
    updateDetailsImportButton();
    drawDetailsNodes();
  } else updateTestCancel(area);
  try {
    const results=await api.test(nodes,'usage',true);
    return {results,cancelled:results.length<nodes.length && (job.stopping || job.cancelled)};
  } finally {
    activeTest=null;
    updateTestCancel(area);
    if (area==='details') {
      for (const node of nodes) state.testingNodes.delete(node.id);
      $('details-test-progress').hidden=true;
      updateDetailsImportButton();
      drawDetailsNodes();
    }
  }
}

const reportQueue = [];
let reportWorkerRunning = false;

function enqueueReportTests(sources, results, onDone = null) {
  if (!sources?.length || !results?.length) return;
  reportQueue.push({ sources, results, onDone });
  if (reportWorkerRunning) return;
  reportWorkerRunning = true;
  void (async () => {
    try {
      while (reportQueue.length) {
        const job = reportQueue.shift();
        try {
          const outcome = await reportTests(job.sources, job.results);
          if (outcome?.count > 0) {
            for (const s of job.sources) {
              if (s?.id) invalidateCatalogCaches(s.id);
            }
          }
          if (typeof job.onDone === 'function') await job.onDone(outcome);
        } catch (error) {
          console.debug('后台测速上报失败', errorMessage(error));
        }
      }
    } finally {
      reportWorkerRunning = false;
    }
  })();
}

async function reportTests(sources, results) {
  const measured=new Map(results.map(row=>[row.id,row]));
  const reports=sources.map(source=>({
    id:source.id,version:source.version,
    results:[...new Set(source.ids)].filter(id=>measured.has(id)).map(id=>measured.get(id))
  })).filter(source=>source.results.length);
  let count=0;
  for (let offset=0;offset<reports.length;offset+=30) {
    const part=reports.slice(offset,offset+30);
    try {
      const {ticket}=await api.ticket('usage',part.map(({id,version})=>({id,version})));
      for (const {id,results} of part) {
        try { await api.report(id,{ticket,results}); count++; }
        catch (error) { console.debug('节点实测回报失败',error.message || String(error)); }
      }
    } catch (error) {
      const reason=error.message || String(error);
      console.debug('无法获取实测回报凭证',reason);
      if (/中国大陆/.test(reason)) break;
    }
  }
  return {count};
}

function testingMessage(results,detail=false,cancelled=false) {
  if (cancelled) return message('已取消测速 · 已完成 '+results.length+' 个');
  if (detail) return message('测速完成 · '+latencyLabel(results[0]));
  const passed=results.filter(row=>row.outcome==='pass').length;
  message('已测 '+results.length+' 个，可用 '+passed+' 个');
}

$('batch-test').onclick = () => void (async () => {
  if (api.isWeb) return;
  const progress = $('batch-progress');
  try {
    const engine = await api.engineStatus();
    if (!engine.installed) throw new Error('ENGINE_NOT_INSTALLED');
    if (state.chosen.size > 30) throw new Error('一次最多测速 30 份来源');
    const catalogSources = [...state.chosen.values()];
    const loaded = [], broken = [];
    progress.hidden = false;
    progress.textContent = '读取中…';
    for (const source of catalogSources) {
      try {
        const pulled = await api.pull(source.id, null, false);
        loaded.push({ ...source, ...pulled });
      } catch { broken.push(source.title); }
    }
    const nodes = [...new Map(loaded.flatMap(source => (source.nodes ?? []).map(node => [node.id, node]))).values()];
    if (!nodes.length || nodes.length > 50000) throw new Error(nodes.length ? '一次最多测速 50000 个节点' : '没有可测速的节点');
    progress.textContent = '0 / ' + nodes.length;
    const { results, cancelled } = await runInteractiveTest('discover', nodes);
    for (const result of results) saveNodeTestResult(result.id, result);
    const latest = new Map(results.map(result => [result.id, result]));
    for (const source of loaded) {
      const samples = source.nodes.map(node => latest.get(node.id)).filter(Boolean);
      state.discoverTests.set(source.id, { total: samples.length, passed: samples.filter(row => row.outcome === 'pass').length });
    }
    enqueueReportTests(loaded.map(source => ({ id: source.id, version: source.version, ids: source.nodes.map(node => node.id) })), detailsReportPayloadResults(results));
    testingMessage(results, false, cancelled);
    if (broken.length) message('未能读取 ' + broken.join('、'), true);
    drawCards();
  } catch (error) {
    if (!handleEngineError(error)) message(errorMessage(error), true);
  } finally {
    progress.hidden = true;
    drawBasket();
  }
})();

/* ---------------- Multi-Source Node Picker Dialog ---------------- */

async function openMultiSourceImportModal() {
  if (state.chosen.size > 30) throw new Error('一次最多组合 30 份来源');
  const pulledSources = [];
  const problems = [];
  for (const item of state.chosen.values()) {
    try {
      const [packet, snap] = await Promise.all([
        api.pull(item.id, null, false),
        api.details(item.id, item.version, 0).catch(() => null)
      ]);
      pulledSources.push({
        ...item,
        ...packet,
        nodes: packet.nodes || [],
        snapshot: snap
      });
    } catch (error) {
      problems.push(`${item.title}：${error.message}`);
    }
  }
  if (!pulledSources.length) throw new Error(problems.join('；') || '未能读取任何来源节点');

  const selectedBySource = new Map(pulledSources.map(s => {
    const prev = state.compose.sources.get(s.id);
    if (prev) {
      const initialIds = prev.follow ? s.nodes.map(n => n.id) : prev.selectedEntries.map(e => e.id).filter(Boolean);
      return [s.id, new Set(initialIds)];
    }
    return [s.id, new Set(s.nodes.map(n => n.id))];
  }));
  const followBySource = new Map(pulledSources.map(s => {
    const prev = state.compose.sources.get(s.id);
    return [s.id, prev ? Boolean(prev.follow) : true];
  }));

  const bodyNodes = [];
  if (problems.length) {
    bodyNodes.push(element('p', `部分来源读取失败：${problems.join('；')}`, 'error'));
  }
  bodyNodes.push(element('p', '默认开启「整源跟随」（自动同步上游新增与更新，失效节点自动清理）；取消勾选任意节点将切换为自选节点模式。', 'muted'));

  for (const src of pulledSources) {
    const sec = element('div', null, 'rules-section');
    const head = element('div', null, 'rules-section-head');
    head.append(element('h3', `${src.title} (${src.nodes.length} 个节点)`));
    const tools = element('div', null, 'advanced-section-actions');
    const selSet = selectedBySource.get(src.id);
    const byId = new Map((src.snapshot?.nodes || []).map(n => [n.id, n]));
    const listWrap = element('div', null, 'publish-preview-grid');

    const followBtn = element('button', '整源跟随', 'quiet compact-btn');
    followBtn.type = 'button';
    const syncFollowBtn = () => {
      const isFollow = followBySource.get(src.id);
      followBtn.classList.toggle('is-active', isFollow);
      followBtn.setAttribute('aria-pressed', String(isFollow));
      followBtn.textContent = isFollow ? '整源跟随 · 已开启' : '切换为整源跟随';
    };

    const rerenderSourceChecks = () => {
      syncFollowBtn();
      listWrap.replaceChildren();
      for (const n of src.nodes) {
        const sample = byId.get(n.id);
        const card = element('div', null, 'preview-node-card');
        const top = element('div', null, 'preview-node-top');
        const chk = createCheckBtn(selSet.has(n.id), `选择 ${n.config.name}`, ok => {
          if (ok) selSet.add(n.id);
          else {
            selSet.delete(n.id);
            followBySource.set(src.id, false);
          }
          syncFollowBtn();
        });
        const exitInfo = sample?.exitRegion || null;
        top.append(chk, flags.renderExitBadge(exitInfo, time), element('span', n.config.name, 'preview-node-name'));
        const foot = element('div', null, 'preview-node-foot');
        foot.append(
          element('span', String(n.config.type || '').toUpperCase(), 'muted'),
          element('span', sample?.provider ? latencyLabel(sample.provider) : '未测', latencyStateClass(sample?.provider))
        );
        card.append(top, foot);
        listWrap.append(card);
      }
    };

    followBtn.onclick = () => {
      const nextFollow = !followBySource.get(src.id);
      followBySource.set(src.id, nextFollow);
      if (nextFollow) {
        for (const n of src.nodes) selSet.add(n.id);
      }
      rerenderSourceChecks();
    };
    const allBtn = element('button', '全选', 'quiet compact-btn');
    allBtn.type = 'button';
    allBtn.onclick = () => {
      followBySource.set(src.id, true);
      for (const n of src.nodes) selSet.add(n.id);
      rerenderSourceChecks();
    };
    const passBtn = element('button', '仅选可用', 'quiet compact-btn');
    passBtn.type = 'button';
    passBtn.onclick = () => {
      followBySource.set(src.id, false);
      selSet.clear();
      for (const n of src.nodes) {
        const s = byId.get(n.id);
        if (s?.provider?.outcome === 'pass' || (s?.usage && s.usage.passed > 0)) selSet.add(n.id);
      }
      rerenderSourceChecks();
    };
    const clearBtn = element('button', '清空', 'quiet compact-btn');
    clearBtn.type = 'button';
    clearBtn.onclick = () => {
      followBySource.set(src.id, false);
      selSet.clear();
      rerenderSourceChecks();
    };

    tools.append(followBtn, allBtn, passBtn, clearBtn);
    head.append(tools);
    rerenderSourceChecks();
    sec.append(head, listWrap);
    bodyNodes.push(sec);
  }

  const confirmed = await openModal({
    title: '选择要导入的节点',
    wide: true,
    bodyNodes,
    buttons: [
      { label: '取消', cls: 'quiet', value: false },
      {
        label: '加入工作台',
        cls: 'primary',
        onClick: () => {
          let totalAdded = 0;
          for (const src of pulledSources) {
            const isFollow = followBySource.get(src.id);
            const ids = [...selectedBySource.get(src.id)];
            if (!isFollow && !ids.length) continue;
            totalAdded += isFollow ? Math.max(1, src.nodes.length) : ids.length;
            const byId = new Map((src.snapshot?.nodes || []).map(n => [n.id, n]));
            const chosenNodes = isFollow ? src.nodes : src.nodes.filter(n => selectedBySource.get(src.id).has(n.id));
            state.compose.sources.set(src.id, {
              id: src.id,
              title: src.title,
              provider: src.provider,
              providerId: src.owner_id,
              version: src.version,
              status: 'current',
              kind: src.kind,
              follow: isFollow,
              fetchedAt: src.fetchedAt || src.fetched_at,
              availableNodes: src.nodes,
              selectedEntries: chosenNodes.map(n => ({
                originalId: n.id,
                id: n.id,
                name: n.config.name,
                protocol: n.config.type,
                country: byId.get(n.id)?.exitRegion?.country || null,
                status: 'available',
                via: isFollow ? 'follow' : 'id',
                config: n.config
              }))
            });
          }
          if (!totalAdded) {
            message('请至少勾选一个节点或开启整源跟随', true);
            return false;
          }
          return true;
        }
      }
    ]
  });

  if (confirmed) {
    const importedSources = [...selectedBySource.values()].reduce((sum, set) => sum + set.size, 0);
    state.chosen.clear();
    drawCards();
    drawBasket();
    message(`已加入 ${importedSources} 个节点至组合工作台`, false, {
      label: '查看工作台',
      onClick: () => void perform(() => showTab('compose'))
    });
  }
}

/* ---------------- Compose Workspace ---------------- */

function composeAllSelectedEntries() {
  const list = [];
  for (const src of state.compose.sources.values()) {
    for (const entry of src.selectedEntries) {
      list.push({ source: src, entry });
    }
  }
  return list;
}

function composeUniqueTestableNodes() {
  const byId = new Map();
  for (const src of state.compose.sources.values()) {
    if (src.status === 'source_unavailable') continue;
    const availMap = new Map(src.availableNodes.map(n => [n.id, n]));
    for (const entry of src.selectedEntries) {
      if (entry.status !== 'available' || !entry.id) continue;
      const node = availMap.get(entry.id) || (entry.config ? { id: entry.id, config: entry.config } : null);
      if (node && !byId.has(node.id)) byId.set(node.id, node);
    }
  }
  return [...byId.values()];
}

function composePayloadSources() {
  const sources = [];
  for (const src of state.compose.sources.values()) {
    if (src.follow) {
      sources.push({ id: src.id, version: src.version, follow: true });
      continue;
    }
    const selected = [];
    const seen = new Set();
    for (const entry of src.selectedEntries) {
      const targetId = entry.status === 'available' ? entry.id : entry.originalId;
      if (targetId && !seen.has(targetId)) {
        seen.add(targetId);
        selected.push(targetId);
      }
    }
    if (selected.length) {
      sources.push({ id: src.id, version: src.version, selected });
    }
  }
  return sources;
}

function composeExportablePayloadSources() {
  const sources = [];
  for (const src of state.compose.sources.values()) {
    if (src.status === 'source_unavailable') continue;
    if (src.follow) {
      sources.push({ id: src.id, version: src.version, follow: true });
      continue;
    }
    const selected = [];
    const seen = new Set();
    for (const entry of src.selectedEntries) {
      if (entry.status === 'available' && entry.id && !seen.has(entry.id)) {
        seen.add(entry.id);
        selected.push(entry.id);
      }
    }
    if (selected.length) {
      sources.push({ id: src.id, version: src.version, selected });
    }
  }
  return sources;
}

function setComposeView(view) {
  state.compose.view = view;
  hideSourceHoverCard();
  for (const btn of document.querySelectorAll('[data-compose-view]')) {
    const active = btn.dataset.composeView === view;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  $('compose-sources-view').hidden = view !== 'sources';
  $('compose-nodes-view').hidden = view !== 'nodes';
  drawWorkspace();
}

for (const btn of document.querySelectorAll('[data-compose-view]')) {
  btn.onclick = () => setComposeView(btn.dataset.composeView);
}

function drawWorkspace() {
  const banner = $('compose-status-banner');
  banner.replaceChildren();
  const sourcesList = [...state.compose.sources.values()];
  const hasChanged = sourcesList.some(s => s.status === 'changed');
  const hasUnavailable = sourcesList.some(s => s.status === 'source_unavailable');
  const invalidCount = sourcesList.reduce((n, s) => n + s.selectedEntries.filter(e => e.status !== 'available').length, 0);

  if (state.compose.legacy) {
    banner.hidden = false;
    const h = element('div', null, 'compose-alert-head');
    h.append(icons.createIcon('alert'), element('span', '当前打开的是早期版本的组合快照'));
    banner.append(h, element('p', '该订阅尚未按新结构记录节点来源。你可以直接下载当前可用 YAML，或从「发现订阅」重新挑选节点并保存以保留原链接。'));
  } else if (hasChanged || hasUnavailable || invalidCount > 0) {
    banner.hidden = false;
    const h = element('div', null, 'compose-alert-head');
    h.append(icons.createIcon('alert'), element('span', '组合中有来源更新、匹配异常或已下架项'));
    const tips = [];
    if (hasChanged) tips.push('部分来源已发布新版本，系统已自动更新匹配节点并清理上游已删除的旧节点。');
    if (invalidCount) tips.push(`共有 ${invalidCount} 个下架来源节点记录（已自动跳过导出）。`);
    if (hasUnavailable) tips.push('有来源已下架，保留其记录不影响其他可用来源的导出。');
    banner.append(h, element('p', tips.join(' ')));
  } else {
    banner.hidden = true;
  }

  const testable = composeUniqueTestableNodes();
  const allEntries = composeAllSelectedEntries();
  const failedCount = allEntries.filter(({ entry }) => {
    if (entry.status !== 'available') return false;
    const r = state.results.get(entry.id);
    return r && r.outcome !== 'pass';
  }).length;
  $('workspace-count').textContent = `已选 ${allEntries.length} 条记录（去重可用 ${testable.length} 个）`;
  $('test-composition').disabled = api.isWeb || !testable.length;
  $('remove-failed').hidden = failedCount === 0;
  $('remove-invalid').hidden = invalidCount === 0;
  $('export').disabled = !composeExportablePayloadSources().length && !state.compose.legacy;
  $('start-proxy-from-compose').disabled = api.isWeb || (!composeExportablePayloadSources().length && !state.compose.legacy);
  $('save-form').querySelector('[type=submit]').disabled = !composePayloadSources().length;

  if (state.compose.view === 'sources') drawComposeSourceCards();
  else drawComposeNodesTable();
  window.mciiAllNodes?.onDrawWorkspace?.();
  drawBasket();
}

function drawComposeSourceCards() {
  const grid = $('compose-sources-view');
  grid.replaceChildren();
  const sources = [...state.compose.sources.values()];
  if (!sources.length) {
    showEmpty(grid, '暂无选中的来源。请在「发现订阅」点开来源详情勾选节点，或直接批量导入。');
    return;
  }

  for (const src of sources) {
    const validEntries = src.selectedEntries.filter(e => e.status === 'available');
    const invalidEntries = src.selectedEntries.filter(e => e.status !== 'available');
    const tested = validEntries.filter(e => state.results.has(e.id)).length;
    const passed = validEntries.filter(e => state.results.get(e.id)?.outcome === 'pass').length;
    const failed = validEntries.filter(e => {
      const r = state.results.get(e.id);
      return r && r.outcome !== 'pass';
    }).length;

    const cardCls = `compose-source-card${src.status === 'source_unavailable' ? ' is-unavailable' : (invalidEntries.length || src.status === 'changed' ? ' has-warning' : '')}`;
    const card = element('article', null, cardCls);
    card.tabIndex = 0;

    const top = element('div', null, 'compose-source-top');
    const titleBox = element('div');
    titleBox.append(element('h3', src.title), element('p', src.follow ? '整源跟随 · 自动同步上游新增与删除' : (src.provider ? `提供者：${src.provider}` : '社区来源')));
    const [stLabel, stCls] = src.follow && src.status !== 'source_unavailable'
      ? ['整源跟随', 'is-ok']
      : (SOURCE_STATUS_LABELS[src.status] || ['可用', 'is-ok']);
    top.append(titleBox, element('span', stLabel, `status-pill ${stCls}`));

    const metrics = element('div', null, 'compose-source-metrics');
    for (const [val, lbl] of [
      [src.selectedEntries.length, '已选'],
      [tested, '已测'],
      [passed, '可用'],
      [failed + invalidEntries.length, '失败/失效']
    ]) {
      const box = element('div');
      box.append(element('b', val), element('span', lbl));
      metrics.append(box);
    }

    card.append(top, metrics);

    if (invalidEntries.length) {
      const invBox = element('div', null, 'compose-invalid-list');
      for (const inv of invalidEntries) {
        const row = element('div', null, 'compose-invalid-row');
        row.append(element('span', `${inv.name} · ${NODE_STATUS_LABELS[inv.status] || '失效'}`));
        const rmBtn = element('button', '移除', 'quiet compact-btn');
        rmBtn.type = 'button';
        rmBtn.onclick = event => {
          event.stopPropagation();
          src.selectedEntries = src.selectedEntries.filter(e => e !== inv);
          if (!src.selectedEntries.length) state.compose.sources.delete(src.id);
          hideSourceHoverCard();
          drawWorkspace();
        };
        row.append(rmBtn);
        invBox.append(row);
      }
      card.append(invBox);
    }

    const foot = element('div', null, 'compose-source-foot');
    if (src.status !== 'source_unavailable') {
      const followToggle = element('button', src.follow ? '改为自选' : '整源跟随', `quiet compact-btn${src.follow ? ' is-active' : ''}`);
      followToggle.type = 'button';
      followToggle.onclick = event => {
        event.stopPropagation();
        src.follow = !src.follow;
        if (src.follow && Array.isArray(src.availableNodes) && src.availableNodes.length) {
          src.selectedEntries = src.availableNodes.map(n => ({
            originalId: n.id,
            id: n.id,
            name: n.config.name,
            protocol: n.config.type,
            country: n.exitCountry || null,
            status: 'available',
            via: 'follow',
            config: n.config
          }));
        }
        hideSourceHoverCard();
        drawWorkspace();
      };
      foot.append(followToggle);
      const detailBtn = element('button', '来源详情', 'quiet compact-btn');
      detailBtn.type = 'button';
      detailBtn.onclick = event => {
        event.stopPropagation();
        hideSourceHoverCard();
        void perform(() => openDetails({ id: src.id, title: src.title, provider: src.provider, owner_id: src.providerId, version: src.version }));
      };
      foot.append(detailBtn);
    } else {
      foot.append(element('span', '该来源已下架，保留记录不影响导出', 'muted'));
    }

    const rmAllBtn = element('button', '移出来源', 'quiet compact-btn');
    rmAllBtn.type = 'button';
    rmAllBtn.onclick = event => {
      event.stopPropagation();
      state.compose.sources.delete(src.id);
      hideSourceHoverCard();
      drawWorkspace();
    };
    foot.append(rmAllBtn);
    card.append(foot);

    card.addEventListener('pointerenter', () => showSourceHoverCard(card, src));
    card.addEventListener('pointerleave', () => {
      if (sourceHoverOwner === card) scheduleHideSourceHoverCard();
    });
    card.addEventListener('focusin', event => {
      if (event.target === card) showSourceHoverCard(card, src);
    });
    card.addEventListener('focusout', () => {
      if (sourceHoverOwner === card) scheduleHideSourceHoverCard();
    });

    grid.append(card);
  }
}

function renderCompactDelayControl({ name, status, result, testing, canTest, onTest }) {
  if (status && status !== 'available') {
    return element('span', NODE_STATUS_LABELS[status] || '失效', 'compact-delay-text state-fail');
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'proxy-delay-btn compact-delay-btn';
  if (testing) {
    btn.classList.add('is-testing', 'state-testing');
    btn.disabled = true;
    btn.dataset.tip = '测速中…';
    btn.setAttribute('aria-label', `测速中：${name}`);
    btn.append(icons.createIcon('spinner'));
    return btn;
  }
  if (!result) {
    if (!canTest) {
      return element('span', '—', 'compact-delay-text state-untested');
    }
    btn.classList.add('is-untested');
    btn.dataset.tip = '点击测速此节点';
    btn.setAttribute('aria-label', `测速节点：${name}`);
    btn.append(icons.createIcon('bolt'));
    btn.onclick = event => {
      event.stopPropagation();
      onTest();
    };
    return btn;
  }
  if (result.outcome !== 'pass') {
    btn.classList.add('state-fail');
    btn.textContent = result.outcome === 'timeout' ? '超时' : '失败';
  } else {
    const d = result.delay ?? 1;
    btn.classList.add(ui.delayStateClass(d));
    btn.textContent = `${d} ms`;
  }
  if (canTest) {
    btn.dataset.tip = '点击重测';
    btn.setAttribute('aria-label', `重测节点：${name}`);
    btn.onclick = event => {
      event.stopPropagation();
      onTest();
    };
  } else {
    btn.disabled = true;
  }
  return btn;
}

function drawComposeNodesTable() {
  const target = $('nodes');
  const entries = composeAllSelectedEntries();
  const pages = Math.ceil(entries.length / workspacePerPage) || 1;
  state.compose.page = Math.min(state.compose.page, pages - 1);
  target.replaceChildren();

  if (!entries.length) {
    showEmpty(target, '这里会展示当前组合已选的全部节点。');
    $('compose-pagination').replaceChildren();
    return;
  }

  for (const { source, entry } of entries.slice(state.compose.page * workspacePerPage, (state.compose.page + 1) * workspacePerPage)) {
    const res = entry.status === 'available' ? state.results.get(entry.id) : null;
    const testing = entry.id && state.testingNodes.has(entry.id);
    const exitInfo = res?.exitCountry
      ? { exitCountry: res.exitCountry, method: 'desktop-egress' }
      : (entry.country ? { country: entry.country, verified: true } : null);

    const canTest = entry.status === 'available' && entry.config && !api.isWeb;
    const statusBadge = renderCompactDelayControl({
      name: entry.name,
      status: entry.status,
      result: res,
      testing,
      canTest,
      onTest: () => {
        if (!entry.id || state.testingNodes.has(entry.id)) return;
        state.testingNodes.add(entry.id);
        drawComposeNodesTable();
        void (async () => {
          try {
            const [result] = await api.test([{ id: entry.id, config: entry.config }], 'usage', true);
            if (result) {
              saveNodeTestResult(entry.id, result, entry.name);
              if (source.status !== 'source_unavailable') {
                enqueueReportTests(
                  [{ id: source.id, version: source.version, ids: [entry.id] }],
                  detailsReportPayloadResults([result])
                );
              }
            }
          } catch (error) {
            if (!handleEngineError(error)) message(errorMessage(error), true);
          } finally {
            state.testingNodes.delete(entry.id);
            if (state.tab === 'compose') drawWorkspace();
          }
        })();
      }
    });

    const metaPills = [element('span', source.title, 'node-meta-chip')];
    if (entry.via && entry.via !== 'id' && MATCH_VIA_LABELS[entry.via]) {
      metaPills.push(element('span', MATCH_VIA_LABELS[entry.via], 'node-meta-chip is-warn'));
    }

    const nodeActions = [];
    if (entry.config) {
      const infoBtn = document.createElement('button');
      infoBtn.type = 'button';
      infoBtn.className = 'node-action-btn';
      infoBtn.dataset.nodeAction = 'info';
      infoBtn.dataset.tip = '查看详情';
      infoBtn.setAttribute('aria-label', `查看详情：${entry.name}`);
      infoBtn.append(icons.createIcon('eye'));
      infoBtn.onclick = event => {
        event.stopPropagation();
        openNodeDetailModal({ id: entry.id, config: entry.config }, null, res, null);
      };
      nodeActions.push(infoBtn);
    }

    const card = ui.renderNodeCard({
      nodeId: entry.id || entry.originalId || '',
      name: entry.name,
      protocol: entry.protocol,
      exitInfo,
      formatTime: time,
      picked: true,
      compact: true,
      onTogglePick: checked => {
        if (!checked) {
          source.selectedEntries = source.selectedEntries.filter(e => e !== entry);
          if (!source.selectedEntries.length) state.compose.sources.delete(source.id);
          drawWorkspace();
        }
      },
      renderCheckBtn: createCheckBtn,
      metaPills,
      latencyNode: statusBadge,
      actions: nodeActions
    });
    target.append(card);
  }

  pagination.renderPagination($('compose-pagination'), {
    current: state.compose.page + 1,
    total: pages,
    ariaLabel: '工作台节点分页',
    onPageChange: target1Based => { state.compose.page = target1Based - 1; drawComposeNodesTable(); }
  });
}

$('remove-failed').onclick = () => {
  let removed = 0;
  for (const [sid, src] of state.compose.sources) {
    const kept = src.selectedEntries.filter(entry => {
      if (entry.status !== 'available') return true;
      const r = state.results.get(entry.id);
      if (r && r.outcome !== 'pass') { removed++; return false; }
      return true;
    });
    if (kept.length) src.selectedEntries = kept;
    else state.compose.sources.delete(sid);
  }
  drawWorkspace();
  message(`已移出 ${removed} 个不可用节点`);
};

$('remove-invalid').onclick = () => {
  let removed = 0;
  for (const [sid, src] of state.compose.sources) {
    const kept = src.selectedEntries.filter(entry => {
      if (entry.status !== 'available') { removed++; return false; }
      return true;
    });
    if (kept.length) src.selectedEntries = kept;
    else state.compose.sources.delete(sid);
  }
  drawWorkspace();
  message(`已清理 ${removed} 条失效记录`);
};

$('test-composition').onclick = () => void (async () => {
  try {
    const info = await api.engineStatus().catch(() => ({ installed: false }));
    if (!info.installed) { handleEngineError(new Error('ENGINE_NOT_INSTALLED')); return; }

    const nodes = composeUniqueTestableNodes();
    if (!nodes.length) throw new Error('没有可测试的节点');

    setProgressUI('composition-progress', 0, nodes.length);
    let results, cancelled;
    try { ({ results, cancelled } = await runInteractiveTest('compose', nodes)); }
    finally { $('composition-progress').hidden = true; }

    for (const result of results) saveNodeTestResult(result.id, result);
    enqueueReportTests(
      [...state.compose.sources.values()].filter(source => source.status !== 'source_unavailable').map(source => ({
        id: source.id,
        version: source.version,
        ids: source.selectedEntries.filter(entry => entry.status === 'available').map(entry => entry.id)
      })),
      detailsReportPayloadResults(results)
    );
    await showEngine();
    if (state.tab === 'compose') drawWorkspace();
    testingMessage(results, false, cancelled);
  } catch (error) {
    if (!handleEngineError(error)) message(errorMessage(error), true);
  }
})();

$('save-form').onsubmit = event => {
  event.preventDefault();
  const submitBtn = event.target.querySelector('button[type="submit"]');
  const submitLabel = submitBtn?.querySelector('span:last-child');
  const prevLabel = submitLabel?.textContent || '';
  void perform(async () => {
    const form = Object.fromEntries(new FormData(event.target));
    if (api.isWeb && !form.existing && state.subscriptions.filter(s => !s.isTourDemo).length >= 3) {
      openWebSubLimitModal();
      return;
    }
    const sources = composePayloadSources();
    if (!sources.length) throw new Error('请至少保留一个来源中的节点');
    if (await window.mciiAllNodes?.handleComposeSave?.(form, sources, Number($('save-profile').value || 0))) return;
    if (sources.length > 30) throw new Error('单条订阅最多组合 30 个来源，请精简来源数量');
    const approxNodes = [...state.compose.sources.values()].reduce((sum, s) => sum + (s.follow ? Number(s.nodeCount || s.total || 0) : (s.selectedEntries?.length || 0)), 0);
    if (approxNodes > 2000) throw new Error(`单条订阅最多导出 2000 个节点（当前约 ${approxNodes} 个），请精简节点以避免客户端卡顿`);
    const profileId = Number($('save-profile').value || 0);
    if (submitBtn) submitBtn.disabled = true;
    if (submitLabel) submitLabel.textContent = '保存中…';
    try {
      const result = await api.save(form.existing || null, {
        title: form.title,
        profileId,
        sources
      });
      if (result?.id) {
        state.subSelectionCache.delete(result.id);
        state.subYamlCache.delete(result.id);
      }
      if (form.existing) {
        state.subSelectionCache.delete(form.existing);
        state.subYamlCache.delete(form.existing);
      }
      const savedSub = {
        ...result,
        source_ids: Array.isArray(result?.source_ids) ? result.source_ids : sources.map(s => s.id),
        source_versions: Array.isArray(result?.source_versions) ? result.source_versions : sources.map(s => s.version),
        profile_id: result?.profile_id ?? profileId,
        updated_at: result?.updated_at || new Date().toISOString()
      };
      if (savedSub.id) {
        state.subscriptions = [savedSub, ...state.subscriptions.filter(s => s.id !== savedSub.id && !s.isTourDemo)];
        state.activeSubscriptionId = savedSub.id;
        try { localStorage.setItem('mcii:activeSubId', savedSub.id); } catch {}
        state.tabFetchedAt.subscriptions = Date.now();
        updateWebSubQuotaUi();
      }
      if (result?.url) void api.copy(result.url).catch(() => {});
      state.compose.editingSubId = savedSub.id;
      state.compose.editingSubTitle = savedSub.title;
      state.compose.profileId = String(profileId);
      state.compose.legacy = false;
      await showTab('subscriptions');
      message('订阅已保存，链接已复制');
      void subscriptions().catch(() => {});
    } finally {
      if (submitBtn) submitBtn.disabled = false;
      if (submitLabel) submitLabel.textContent = prevLabel || '保存订阅';
    }
  });
};

$('export').onclick = async () => {
  const btn = $('export');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    const sources = composeExportablePayloadSources();
    const title = $('save-form').elements.title.value.trim() || state.compose.editingSubTitle || 'MCII-订阅';
    if (sources.length) {
      const profileId = Number($('save-profile').value || 0);
      if (await window.mciiAllNodes?.handleComposeExport?.(sources, title, profileId)) return;
      const yaml = await api.compositionYaml({ profileId, sources });
      const saved = await api.downloadYaml(yaml, `${title}.yaml`);
      if (saved) message('已保存 YAML 配置文件');
      return;
    }
    if (state.compose.legacy && state.compose.editingSubId) {
      const yaml = await api.subscriptionYaml(state.compose.editingSubId);
      const saved = await api.downloadYaml(yaml, `${title}.yaml`);
      if (saved) message('已保存历史 YAML 配置文件');
      return;
    }
    throw new Error('当前没有可导出的可用节点');
  } catch (error) {
    message(errorMessage(error, '导出 YAML 失败'), true);
  } finally {
    btn.disabled = false;
  }
};

async function startProxyFromCompose() {
  const exportSources = composeExportablePayloadSources();
  const title = $('save-form').elements.title.value.trim() || state.compose.editingSubTitle || '工作台组合';
  let yaml = '';
  const activeSources = [];
  if (exportSources.length) {
    const profileId = Number($('save-profile').value || 0);
    if (await window.mciiAllNodes?.handleComposeStartProxy?.(exportSources, title, profileId)) return;
    yaml = await api.compositionYaml({ profileId, sources: exportSources });
    for (const src of state.compose.sources.values()) {
      if (src.status === 'source_unavailable') continue;
      const nodes = src.selectedEntries
        .filter(e => e.status === 'available' && e.id)
        .map(e => ({ id: e.id, name: e.name }));
      if (nodes.length) {
        activeSources.push({ id: src.id, version: Number(src.version), providerId: src.providerId == null ? null : Number(src.providerId), nodes });
      }
    }
  } else if (state.compose.legacy && state.compose.editingSubId) {
    yaml = await api.subscriptionYaml(state.compose.editingSubId);
  } else {
    throw new Error('请先在组合工作台保留可用节点');
  }
  const st = await api.proxyStart({
    yaml,
    title,
    sources: activeSources,
    mode: state.settings.outboundMode || 'rule',
    systemProxy: true,
    tun: state.proxy?.tunEnabled || false
  });
  state.proxyTestSources = activeSources;
  indexProxyNodeMetaFromSources(sourcesForMeta(activeSources));
  await applyOfflineGroupSelectionsToLive(st);
  renderProxyStatus(st, true);
  await showTab('proxy');
  message(`已启动代理：${title}`);
}

$('start-proxy-from-compose').onclick = () => perform(startProxyFromCompose);

/* ---------------- Publish Modal & Keywords & Preview ---------------- */

const publishModal = $('publish-modal');
const publication = $('publish-form');
let publishAdvancedOpen = false;
let publishWizardStep = 1;
let publishForceFullRetest = false;
let publishTesting = false;
let publishEnabledValue = true;
let publishPrivateValue = false;

async function ensureDefaultKeywords() {
  if (state.defaultKeywords) return state.defaultKeywords;
  try {
    const opts = await api.sourceOptions();
    state.defaultKeywords = Array.isArray(opts.defaultFilterKeywords) ? opts.defaultFilterKeywords : [];
  } catch {
    state.defaultKeywords = [];
  }
  return state.defaultKeywords;
}


let publishKeywords = [];

function setKeywords(words, mode) {
  publishKeywords = [...new Set(words.map(word => word.trim().toLowerCase()).filter(Boolean))].slice(0,64);
  state.keywordsMode = mode ?? (publishKeywords.length ? 'custom' : 'empty');
  const tags = $('publish-keyword-tags');
  tags.replaceChildren(...publishKeywords.map(word => {
    const tag=element('span',null,'keyword-tag');
    tag.append(element('span',word),actionIcon('close','移除 '+word,()=>{
      setKeywords(publishKeywords.filter(value=>value!==word));
      invalidateKeywordDraft();
    },false));
    return tag;
  }));
}

function invalidateKeywordDraft() {
  state.draft = null;
  state.self = null;
  syncPublishAdvancedSummary();
  draftStatus();
}

function commitKeywordInput() {
  const input = $('publish-keywords-input');
  const words = parseKeywordsInput(input.value).filter(word => word.length <= 80);
  if (!words.length) return;
  input.value = '';
  const updated = [...new Set([...publishKeywords, ...words.map(word=>word.toLowerCase())])];
  if (updated.length>64) message('最多可添加 64 个过滤关键词',true);
  setKeywords(updated);
  invalidateKeywordDraft();
}

function parseKeywordsInput(raw) {
  return [...new Set(
    String(raw || '')
      .split(/[\r\n,，]+/)
      .map(s => s.trim())
      .filter(Boolean)
  )];
}

function syncPublishAdvancedSummary() {
  const enabled = $('publish-limit-enabled').checked;
  $('publish-limit-field').hidden = !enabled;
  const val = Number($('publish-max-users').value);
  const limitLabel = enabled
    ? (Number.isInteger(val) && val >= 1 ? `限 ${val} 人` : '已限人数')
    : '不限人数';
  const kwLabel = state.keywordsMode === 'default'
    ? '默认关键词'
    : (state.keywordsMode === 'empty' ? '不过滤关键词' : `自定义 ${publishKeywords.length} 条词`);
  $('publish-limit-preview').textContent = `${kwLabel} · ${limitLabel}`;
}

function setPublishEnabledState(enabled) {
  publishEnabledValue = Boolean(enabled);
  const toggle = $('publish-enabled-toggle');
  const label = $('publish-enabled-label');
  if (toggle) toggle.setAttribute('aria-checked', String(publishEnabledValue));
  if (label) label.textContent = publishEnabledValue ? '已上架' : '已下架';
}

function setPublishPrivateState(isPrivate) {
  publishPrivateValue = Boolean(isPrivate);
  const toggle = $('publish-private-toggle');
  const label = $('publish-private-label');
  if (toggle) toggle.setAttribute('aria-checked', String(publishPrivateValue));
  if (label) label.textContent = publishPrivateValue ? '私密' : '公开';
  const hint = document.querySelector('#publish-private-row p');
  if (hint) {
    hint.textContent = publishPrivateValue && state.editSource && !state.editSource.isPrivate
      ? '切换为私密后，不在共享名单内的用户在刷新订阅时将不再获取此来源节点。'
      : '仅自己和指定分享的用户可见、可选用，不会出现在公开大厅。';
  }
}

function updatePublishSteps() {
  const passedAny = Boolean(state.self?.results.some(row => row.outcome === 'pass'))
    || Boolean(state.editSource && state.draft && getDeltaPublishNodes().length === 0 && !publishForceFullRetest);
  $('pub-step-1').className = `step-item ${publishWizardStep > 1 ? 'is-done' : 'is-active'}`;
  $('pub-step-2').className = `step-item ${publishWizardStep === 2 ? (passedAny && state.self ? 'is-done is-active' : 'is-active') : ''}`;
}

function setPublishStep(step) {
  publishWizardStep = step === 2 ? 2 : 1;
  $('publish-step-config').hidden = publishWizardStep !== 1;
  $('publish-step-preview').hidden = publishWizardStep !== 2;
  draftStatus();
}

function setPublishKind(kind) {
  publication.elements.kind.value = kind;
  for (const btn of document.querySelectorAll('[data-kind-tab]')) {
    const active = btn.dataset.kindTab === kind;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  const link = kind === 'url';
  $('url-field').hidden = !link;
  $('body-field').hidden = link;
  state.draft = null;
  state.self = null;
  draftStatus();
}

function currentKeywordsArray() {
  if (state.keywordsMode === 'empty') return [];
  if (state.keywordsMode === 'default') return [...(state.defaultKeywords || [])];
  return [...publishKeywords];
}

function isPublishContentDirty() {
  if (!state.editSource) return true;
  const form = Object.fromEntries(new FormData(publication));
  if (form.kind !== state.editSource.origKind) return true;
  if (form.kind === 'url') {
    if (String(form.url || '').trim() !== state.editSource.origUrl) return true;
  } else if (String(form.body || '').trim() !== state.editSource.origBody.trim()) {
    return true;
  }
  const curKw = JSON.stringify([...new Set(currentKeywordsArray().map(s => s.toLowerCase()))]);
  const origKw = JSON.stringify([...new Set((state.editSource.filterKeywords || []).map(s => String(s).toLowerCase()))]);
  return curKw !== origKw;
}

function getDeltaPublishNodes() {
  if (!state.draft?.nodes) return [];
  if (publishForceFullRetest || !state.editSource?.providerNodes) return state.draft.nodes;
  return state.draft.nodes.filter(n => !state.editSource.providerNodes[n.id]);
}

function renderPublishPreviewCards() {
  const container = $('publish-preview-list');
  container.replaceChildren();
  if (!state.draft || !state.draft.nodes.length) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const byId = new Map((state.self?.results || []).map(r => [r.id, r]));

  for (const node of state.draft.nodes) {
    const fresh = byId.get(node.id);
    const prev = !fresh && !publishForceFullRetest ? state.editSource?.providerNodes?.[node.id] : null;
    const res = fresh || prev;
    const card = element('div', null, 'preview-node-card');
    const top = element('div', null, 'preview-node-top');
    const prevExit = !fresh ? state.editSource?.exitRegions?.[node.id] : null;
    const exitInfo = fresh?.exitCountry ? { exitCountry: fresh.exitCountry, method: 'desktop-egress' } : prevExit;
    top.append(flags.renderExitBadge(exitInfo, time), element('span', node.config.name, 'preview-node-name'));

    const foot = element('div', null, 'preview-node-foot');
    const proto = String(node.config.type || '').toUpperCase();
    foot.append(
      element('span', proto, `proto-tag ${protoClass(proto)}`),
      element('span', res ? (prev ? `沿用 · ${latencyLabel(res)}` : latencyLabel(res)) : '待自测', res ? latencyStateClass(res) : 'muted')
    );
    card.append(top, foot);
    container.append(card);
  }
}

function toB64Url(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toB64Std(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function configToShareLink(c) {
  if (!c || typeof c !== 'object') return '';
  const type = String(c.type || '').toLowerCase();
  const host = String(c.server || '').includes(':') && !String(c.server).startsWith('[') ? `[${c.server}]` : c.server;
  const frag = c.name ? `#${encodeURIComponent(c.name)}` : '';

  if (type === 'ssr') {
    const q = new URLSearchParams();
    if (c['obfs-param']) q.set('obfsparam', toB64Url(c['obfs-param']));
    if (c['protocol-param']) q.set('protoparam', toB64Url(c['protocol-param']));
    if (c.name) q.set('remarks', toB64Url(c.name));
    const core = `${c.server}:${c.port}:${c.protocol || 'origin'}:${c.cipher || 'none'}:${c.obfs || 'plain'}:${toB64Url(c.password || '')}`;
    const qs = q.toString();
    return `ssr://${toB64Url(qs ? `${core}/?${qs}` : core)}`;
  }

  if (type === 'vmess') {
    const payload = {
      v: '2', ps: c.name || c.server, add: c.server, port: c.port, id: c.uuid,
      aid: String(c.alterId || 0), net: c.network || 'tcp', tls: c.tls ? 'tls' : ''
    };
    if (c.servername) payload.sni = c.servername;
    if (c.network === 'ws') {
      payload.path = c['ws-opts']?.path || '/';
      payload.host = c['ws-opts']?.headers?.Host || '';
    } else if (c.network === 'grpc') {
      payload.path = c['grpc-opts']?.['grpc-service-name'] || '';
    }
    return `vmess://${toB64Std(JSON.stringify(payload))}`;
  }

  if (type === 'ss') {
    const user = toB64Url(`${c.cipher || 'aes-128-gcm'}:${c.password || ''}`);
    return `ss://${user}@${host}:${c.port}${frag}`;
  }

  const q = new URLSearchParams();
  const sni = c.servername || c.sni;
  if (sni) q.set('sni', sni);
  if (c['client-fingerprint']) q.set('fp', c['client-fingerprint']);
  if (c['skip-cert-verify']) q.set('allowInsecure', '1');
  if (c.network) q.set('type', c.network);
  if (c.network === 'ws') {
    if (c['ws-opts']?.path) q.set('path', c['ws-opts'].path);
    if (c['ws-opts']?.headers?.Host) q.set('host', c['ws-opts'].headers.Host);
  } else if (c.network === 'grpc' && c['grpc-opts']?.['grpc-service-name']) {
    q.set('serviceName', c['grpc-opts']['grpc-service-name']);
  }

  if (type === 'vless') {
    if (c.flow) q.set('flow', c.flow);
    if (c['reality-opts']) {
      q.set('security', 'reality');
      if (c['reality-opts']['public-key']) q.set('pbk', c['reality-opts']['public-key']);
      if (c['reality-opts']['short-id']) q.set('sid', c['reality-opts']['short-id']);
    } else if (c.tls) {
      q.set('security', 'tls');
    }
    const qs = q.toString();
    return `vless://${encodeURIComponent(c.uuid || '')}@${host}:${c.port}${qs ? '?' + qs : ''}${frag}`;
  }

  if (type === 'tuic') {
    if (c['congestion-controller']) q.set('congestion_control', c['congestion-controller']);
    if (c['udp-relay-mode']) q.set('udp_relay_mode', c['udp-relay-mode']);
    if (Array.isArray(c.alpn) && c.alpn.length) q.set('alpn', c.alpn.join(','));
    const qs = q.toString();
    const auth = `${encodeURIComponent(c.uuid || '')}:${encodeURIComponent(c.password || '')}`;
    return `tuic://${auth}@${host}:${c.port}${qs ? '?' + qs : ''}${frag}`;
  }

  if (['trojan', 'hysteria2', 'anytls'].includes(type)) {
    if (c.obfs) q.set('obfs', c.obfs);
    if (c['obfs-password']) q.set('obfs-password', c['obfs-password']);
    const scheme = type === 'hysteria2' ? 'hy2' : type;
    const qs = q.toString();
    return `${scheme}://${encodeURIComponent(c.password || '')}@${host}:${c.port}${qs ? '?' + qs : ''}${frag}`;
  }

  if (['http', 'socks5', 'ssh'].includes(type)) {
    const scheme = (type === 'http' && c.tls) ? 'https' : type;
    const auth = c.username || c.password
      ? `${encodeURIComponent(c.username || '')}${c.password ? ':' + encodeURIComponent(c.password) : ''}@`
      : '';
    return `${scheme}://${auth}${host}:${c.port}${frag}`;
  }

  return JSON.stringify(c);
}

function serializeNodesForTextarea(nodes) {
  return nodes.map(n => configToShareLink(n.config)).filter(Boolean).join('\n');
}

async function openPublishModal(existingItem = null) {
  hideTooltip();
  publication.reset();
  state.draft = null;
  state.self = null;
  state.editSource = null;
  publishForceFullRetest = false;
  publishTesting = false;
  $('publish-progress').hidden = true;
  $('publish-preview-list').hidden = true;
  setPublishKind('url');

  const defaults = await ensureDefaultKeywords();
  setKeywords(defaults,'default');

  if (existingItem) {
    const info = await api.sourceEditInfo(existingItem.id);
    const origBody = info.kind === 'list' ? serializeNodesForTextarea(info.nodes) : '';
    state.editSource = {
      ...info,
      origKind: info.kind,
      origUrl: info.upstreamUrl || '',
      origBody
    };
    $('publish-modal-title').textContent = '编辑来源';
    $('publish-modal-subtitle').textContent = `修改「${info.title}」的名称/限流/上架状态可直接保存；调整订阅内容或复测须完成实测`;
    publication.elements.existing.value = info.id;
    publication.elements.title.value = info.title;
    setPublishKind(info.kind === 'list' ? 'list' : 'url');
    if (info.kind === 'url') publication.elements.url.value = info.upstreamUrl || '';
    else publication.elements.body.value = origBody;

    const kw = Array.isArray(info.filterKeywords) ? info.filterKeywords : defaults;
    const isSameDefault = JSON.stringify(kw) === JSON.stringify(defaults);
    setKeywords(kw,isSameDefault ? 'default' : undefined);

    const hasLimit = Number.isInteger(info.maxUsers);
    $('publish-limit-enabled').checked = hasLimit;
    $('publish-max-users').value = hasLimit ? String(info.maxUsers) : '';
    $('publish-enabled-row').hidden = false;
    setPublishEnabledState(info.enabled !== false);
    setPublishPrivateState(Boolean(info.isPrivate));
    publishAdvancedOpen = hasLimit || !isSameDefault;
  } else {
    $('publish-modal-title').textContent = '发布新来源';
    $('publish-modal-subtitle').textContent = '配置来源后进入下一步完成预览与本机实测，即可分享给社区';
    publication.elements.existing.value = '';
    $('publish-limit-enabled').checked = false;
    $('publish-max-users').value = '';
    $('publish-enabled-row').hidden = true;
    setPublishEnabledState(true);
    setPublishPrivateState(false);
    publishAdvancedOpen = false;
  }

  $('publish-advanced-panel').hidden = !publishAdvancedOpen;
  $('publish-advanced-toggle').setAttribute('aria-expanded', String(publishAdvancedOpen));
  syncPublishAdvancedSummary();
  setPublishStep(1);
  publishModal.hidden = false;
  publication.elements.title.focus();
}

function closePublishModal() {
  if (publishModal.hidden) return;
  publishModal.hidden = true;
}

$('open-publish-modal').onclick = () => void perform(() => openPublishModal(null));
$('publish-modal-close').onclick = closePublishModal;
publishModal.addEventListener('pointerdown', event => {
  if (event.target === publishModal) closePublishModal();
});
$('publish-enabled-toggle').onclick = () => setPublishEnabledState(!publishEnabledValue);
$('publish-private-toggle').onclick = () => setPublishPrivateState(!publishPrivateValue);
for (const btn of document.querySelectorAll('[data-kind-tab]')) {
  btn.onclick = () => setPublishKind(btn.dataset.kindTab);
}
$('publish-advanced-toggle').onclick = () => {
  publishAdvancedOpen = !publishAdvancedOpen;
  $('publish-advanced-panel').hidden = !publishAdvancedOpen;
  $('publish-advanced-toggle').setAttribute('aria-expanded', String(publishAdvancedOpen));
};
$('publish-kw-reset').onclick = async () => {
  $('publish-keywords-input').value = '';
  setKeywords(await ensureDefaultKeywords(),'default');
  invalidateKeywordDraft();
};
$('publish-kw-clear').onclick = () => {
  $('publish-keywords-input').value = '';
  setKeywords([]);
  invalidateKeywordDraft();
};
$('publish-keywords-input').addEventListener('keydown', event => {
  if (!event.isComposing && event.key === 'Enter') {
    event.preventDefault();
    commitKeywordInput();
  }
});
$('publish-keywords-input').addEventListener('paste', event => {
  const pasted=event.clipboardData?.getData('text') ?? '';
  if (!/[\r\n,，]/.test(pasted)) return;
  event.preventDefault();
  $('publish-keywords-input').value=pasted;
  commitKeywordInput();
});
$('publish-keywords-input').addEventListener('blur', commitKeywordInput);
$('publish-limit-enabled').onchange = () => { syncPublishAdvancedSummary(); draftStatus(); };
$('publish-max-users').oninput = () => { syncPublishAdvancedSummary(); draftStatus(); };
publication.elements.title.oninput = draftStatus;

for (const name of ['url', 'body']) {
  publication.elements[name].oninput = () => {
    state.draft = null;
    state.self = null;
    publishForceFullRetest = false;
    draftStatus();
  };
}

async function preparePublishDraft({ forceRetest = false } = {}) {
  const form = Object.fromEntries(new FormData(publication));
  const payload = { kind: form.kind, url: form.url, body: form.body };
  if (state.keywordsMode === 'empty') payload.keywords = [];
  else if (state.keywordsMode === 'custom') payload.keywords = currentKeywordsArray();

  publishForceFullRetest = Boolean(forceRetest);
  state.draft = null;
  state.self = null;
  draftStatus();
  state.draft = await api.preview(payload);
  setPublishStep(2);
}

async function runPublishSelfTest() {
  if (!state.draft) throw new Error('请先读取并预览节点');
  const deltaNodes = getDeltaPublishNodes();
  const isIncremental = Boolean(state.editSource) && !publishForceFullRetest;
  if (!isIncremental || deltaNodes.length > 0) {
    const info = await api.engineStatus().catch(() => ({ installed: false }));
    if (!info.installed) { handleEngineError(new Error('ENGINE_NOT_INSTALLED')); return; }
  }

  state.self = null;
  publishTesting = true;
  draftStatus();
  try {
    const draft = state.draft;
    const { ticket } = await api.ticket('publish', draft.draft);
    let results = [];
    if (deltaNodes.length > 0) {
      setProgressUI('publish-progress', 0, deltaNodes.length);
      try {
        results = await api.test(deltaNodes, 'publish', true);
      } finally {
        $('publish-progress').hidden = true;
      }
    }
    if (draft === state.draft) state.self = { ticket, results, incremental: isIncremental };
    await showEngine();
  } finally {
    publishTesting = false;
    draftStatus();
  }
}

function getParsedPublishMaxUsers(form) {
  if (!$('publish-limit-enabled').checked) return null;
  const parsedLimit = Number(form.maxUsers);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100000) {
    throw new Error('使用人数上限须为 1–100000 的整数');
  }
  return parsedLimit;
}

async function submitPublishSource() {
  const form = Object.fromEntries(new FormData(publication));
  const maxUsers = getParsedPublishMaxUsers(form);
  if (state.editSource && !isPublishContentDirty() && !publishForceFullRetest && !state.self) {
    await api.patchSource(form.existing, {
      title: form.title,
      maxUsers,
      enabled: publishEnabledValue,
      isPrivate: publishPrivateValue
    });
    invalidateCatalogCaches(form.existing);
    state.tabFetchedAt.publish = 0;
    closePublishModal();
    await mine();
    message('来源信息已更新');
    return;
  }
  if (!state.self || !state.draft) throw new Error('请先完成节点预览与实测');
  await api.publish(form.existing || null, {
    title: form.title,
    configs: state.draft.nodes.map(n => n.config),
    maxUsers,
    enabled: state.editSource ? publishEnabledValue : true,
    isPrivate: publishPrivateValue,
    incremental: Boolean(state.editSource) && !publishForceFullRetest,
    ...state.self
  });
  invalidateCatalogCaches(form.existing || null);
  state.tabFetchedAt.publish = 0;
  closePublishModal();
  await mine();
  message(form.existing ? '来源已更新并发布' : '来源已发布');
}

$('publish-prev-btn').onclick = () => {
  if (publishTesting) return;
  publishForceFullRetest = false;
  setPublishStep(1);
};

$('publish-retest-btn').onclick = () => perform(() => preparePublishDraft({ forceRetest: true }));

$('publish-next-btn').onclick = () => perform(async () => {
  const form = Object.fromEntries(new FormData(publication));
  if (publishWizardStep === 1) {
    if (!String(form.title || '').trim()) throw new Error('请填写来源名称');
    if (state.editSource && !isPublishContentDirty()) {
      await submitPublishSource();
      return;
    }
    await preparePublishDraft({ forceRetest: false });
    return;
  }
  const deltaNodes = getDeltaPublishNodes();
  const reusedPassed = state.draft && state.editSource && !publishForceFullRetest
    ? state.draft.nodes.filter(n => state.editSource.providerNodes?.[n.id]?.outcome === 'pass').length
    : 0;
  const freshPassed = state.self?.results.filter(row => row.outcome === 'pass').length || 0;
  const hasTestReady = Boolean(state.self) && (freshPassed + reusedPassed > 0);
  if (!hasTestReady) {
    await runPublishSelfTest();
    return;
  }
  await submitPublishSource();
});

publication.onsubmit = event => {
  event.preventDefault();
  $('publish-next-btn').click();
};

function draftStatus() {
  const summary = $('draft-summary');
  const metadataOnly = Boolean(state.editSource && !isPublishContentDirty() && !publishForceFullRetest);
  const deltaNodes = getDeltaPublishNodes();
  const reusedPassed = state.draft && state.editSource && !publishForceFullRetest
    ? state.draft.nodes.filter(n => state.editSource.providerNodes?.[n.id]?.outcome === 'pass').length
    : 0;
  const freshPassed = state.self?.results.filter(row => row.outcome === 'pass').length || 0;
  const hasTestReady = Boolean(state.self) && (freshPassed + reusedPassed > 0);

  const prevBtn = $('publish-prev-btn');
  const retestBtn = $('publish-retest-btn');
  const nextBtn = $('publish-next-btn');

  if (publishWizardStep === 1) {
    prevBtn.hidden = true;
    retestBtn.hidden = !metadataOnly;
    retestBtn.disabled = publishTesting;
    nextBtn.disabled = publishTesting;
    nextBtn.textContent = metadataOnly ? '保存修改' : '下一步';
  } else {
    prevBtn.hidden = false;
    prevBtn.disabled = publishTesting;
    retestBtn.hidden = true;
    nextBtn.disabled = publishTesting;
    if (publishTesting) {
      nextBtn.textContent = '本机实测中…';
    } else if (hasTestReady) {
      nextBtn.textContent = state.editSource ? '保存并发布' : '确认发布';
    } else if (state.self && !hasTestReady) {
      nextBtn.textContent = '重新实测';
    } else if (publishForceFullRetest) {
      nextBtn.textContent = `开始全量复测 (${deltaNodes.length})`;
    } else if (state.editSource && state.draft && deltaNodes.length < state.draft.nodes.length) {
      nextBtn.textContent = deltaNodes.length ? `增量实测 (${deltaNodes.length})` : '确认沿用并下一步';
    } else {
      nextBtn.textContent = state.draft ? `开始本机实测 (${state.draft.nodes.length})` : '开始本机实测';
    }
  }

  updatePublishSteps();
  renderPublishPreviewCards();

  if (!state.draft) {
    summary.hidden = true;
    summary.replaceChildren();
    summary.classList.remove('is-ready');
    return;
  }
  summary.hidden = false;
  summary.replaceChildren();
  const { nodes, skipped = 0, filtered = 0, duplicates = 0, draft } = state.draft;
  summary.classList.toggle('is-ready', hasTestReady);

  const statsRow = element('div', null, 'draft-stats-row');
  statsRow.append(
    element('strong', `有效节点 ${nodes.length} 个`),
    element('span', `关键词过滤 ${filtered} 条`),
    element('span', `去重 ${duplicates} 条`),
    element('span', `无法解析 ${skipped} 条`)
  );
  if (state.editSource && !publishForceFullRetest) {
    const reusedTotal = nodes.length - deltaNodes.length;
    statsRow.append(element('strong', `· 沿用 ${reusedTotal} 个，待增测 ${deltaNodes.length} 个`));
  } else if (publishForceFullRetest) {
    statsRow.append(element('strong', `· 全量复测 ${nodes.length} 个`));
  }
  if (state.self) {
    const totalPassed = freshPassed + reusedPassed;
    statsRow.append(element('strong', `· 实测可用 ${totalPassed} / ${nodes.length}`));
  }
  summary.append(statsRow);

  const qRow = renderQuotaRow(draft?.quota);
  if (qRow) summary.append(qRow);
}

async function mine() {
  const target = $('mine');
  const { items } = await api.catalog(true);
  state.mySources = items;
  state.tabFetchedAt.publish = Date.now();
  target.replaceChildren();
  if (!items.length) {
    showEmpty(target, api.isWeb
      ? '你还没有发布过来源。如需发布新来源，请下载桌面客户端完成本机实测后上传。'
      : '你还没有发布过来源。点击右上角「发布新来源」即可开始分享。');
    return;
  }
  for (const item of items) {
    const isEnabled = item.enabled !== false;
    const card = element('article', null, `mine-card${isEnabled ? '' : ' is-unpublished'}`);
    const head = element('div', null, 'mine-card-head');
    head.append(element('h3', item.title));
    head.append(element('span', item.kind === 'url' ? '订阅链接' : '节点列表', 'mine-badge'));
    if (item.is_private) {
      head.append(element('span', '私密', 'mine-badge is-private'));
    }
    head.append(element('span', isEnabled ? '已上架' : '已下架', `mine-badge mine-state-badge${isEnabled ? ' is-good' : ' is-off'}`));

    const badges = element('div', null, 'mine-card-badges');
    badges.append(element('span', `${item.node_count} 个节点`, 'mine-badge'));
    const passedOk = item.provider_passed > 0;
    badges.append(element('span', `自测 ${item.provider_passed}/${item.provider_total} 可用`, `mine-badge${passedOk ? ' is-good' : ''}`));
    const quota = quotaText(item);
    badges.append(element('span', quota ? `在用 ${quota}` : `不限人数（当前 ${item.active_users || 0} 人）`, 'mine-badge'));

    const qRow = renderQuotaRow(item.quota);

    const foot = element('div', null, 'mine-card-foot');
    foot.append(element('span', `更新于 ${time(item.updated_at)}`, 'muted'));

    const actions = element('div', null, 'mine-card-actions');
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'switch-card compact-switch mine-switch-btn';
    toggleBtn.setAttribute('role', 'switch');
    toggleBtn.setAttribute('aria-checked', String(isEnabled));
    toggleBtn.setAttribute('aria-label', isEnabled ? `下架 ${item.title}` : `上架 ${item.title}`);
    toggleBtn.dataset.tip = isEnabled ? '点击下架（保留记录，可再上架）' : '点击重新上架发布';
    const track = element('span', null, 'switch-track');
    track.setAttribute('aria-hidden', 'true');
    track.append(element('span', null, 'switch-thumb'));
    toggleBtn.append(element('span', isEnabled ? '上架' : '下架', 'mine-switch-text'), track);
    toggleBtn.onclick = () => perform(async () => {
      const nextState = !isEnabled;
      await api.patchSource(item.id, { enabled: nextState });
      invalidateCatalogCaches(item.id);
      await mine();
      message(nextState ? '来源已重新上架' : '来源已下架并保留记录');
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'icon-btn danger-action mine-delete-btn';
    delBtn.dataset.tip = '删除此来源';
    delBtn.setAttribute('aria-label', `删除 ${item.title}`);
    delBtn.append(icons.createIcon('trash'));
    let delArmed = false;
    let delTimer = null;
    const resetDel = () => {
      delArmed = false;
      if (delTimer) { clearTimeout(delTimer); delTimer = null; }
      delBtn.classList.remove('is-confirming');
      delBtn.replaceChildren(icons.createIcon('trash'));
      delBtn.dataset.tip = '删除此来源';
      delBtn.setAttribute('aria-label', `删除 ${item.title}`);
    };
    delBtn.onclick = () => {
      if (!delArmed) {
        delArmed = true;
        delBtn.classList.add('is-confirming');
        delBtn.replaceChildren(icons.createIcon('alert'), element('span', '确认删除'));
        delBtn.dataset.tip = '再次点击删除';
        delBtn.setAttribute('aria-label', `确认删除 ${item.title}`);
        delTimer = setTimeout(resetDel, 4000);
        return;
      }
      resetDel();
      void perform(async () => {
        await api.unpublish(item.id);
        invalidateCatalogCaches(item.id);
        await mine();
        message('来源已永久删除');
      });
    };

    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'icon-btn mine-share-btn';
    const shareCnt = Number(item.share_count || 0);
    shareBtn.dataset.tip = item.is_private ? '管理私密共享用户' : '预设私密共享对象';
    shareBtn.setAttribute('aria-label', `共享 ${item.title}`);
    shareBtn.append(icons.createIcon('users'));
    if (shareCnt > 0) shareBtn.append(element('span', String(shareCnt), 'share-btn-count'));
    shareBtn.onclick = () => void openSourceSharesModal(item);

    if (api.isWeb) {
      actions.append(actionIcon('eye', '查看节点', () => openDetails(item)));
    } else {
      actions.append(
        toggleBtn,
        shareBtn,
        actionIcon('eye', '查看节点', () => openDetails(item)),
        actionIcon('edit', '编辑', async () => openPublishModal(item)),
        delBtn
      );
    }
    foot.append(actions);
    card.append(head, badges);
    if (qRow) card.append(qRow);
    card.append(foot);
    target.append(card);
  }
}

/* ---------------- Subscriptions ---------------- */

async function openSubscriptionInCompose(sub,view='sources') {
  const data = await api.subscriptionSelection(sub.id);
  state.compose.sources.clear();
  state.compose.editingSubId = sub.id;
  state.compose.editingSubTitle = sub.title;
  state.compose.profileId = String(data.profileId ?? sub.profile_id ?? 0);
  state.compose.legacy = Boolean(data.legacy);
  state.compose.page = 0;
  setComposeView(view);

  for (const s of data.sources || []) {
    let availableNodes = [];
    let fetchedAt = sub.updated_at;
    if (s.status !== 'source_unavailable') {
      try {
        const packet = await api.pull(s.id, null, false);
        availableNodes = packet.nodes || [];
        fetchedAt = packet.fetchedAt || fetchedAt;
      } catch {}
    }
    const availById = new Map(availableNodes.map(n => [n.id, n]));
    const selectedEntries = (s.nodes || []).map(node => ({
      ...node,
      config: node.id ? availById.get(node.id)?.config || null : null
    }));
    state.compose.sources.set(s.id, {
      id: s.id,
      title: s.title,
      provider: '',
      providerId: s.providerId,
      version: s.version || 1,
      status: s.status || 'current',
      kind: 'url',
      follow: Boolean(s.follow),
      fetchedAt,
      availableNodes,
      selectedEntries
    });
  }

  await showTab('compose');
  $('save-form').elements.title.value = sub.title;
  $('save-form').elements.existing.value = sub.id;
  syncCustomSelect($('save-form').elements.existing);
  $('save-profile').value = state.compose.profileId;
  syncCustomSelect($('save-profile'));
}

async function setActiveSubscription(sub) {
  if (!sub) return;
  state.activeSubscriptionId = sub.id;
  try { localStorage.setItem('mcii:activeSubId', sub.id); } catch {}
  renderSubscriptionsCards();
  if (!api.isWeb && state.proxy.running) {
    await startSavedProxy(sub, { switchTab: false });
    return;
  }
  await refreshProxyStatus(false);
  if (state.tab === 'proxy-groups') await refreshProxyGroups();
}

function renderSubscriptionsCards() {
  const control = $('save-form').elements.existing;
  const selected = control.value || state.compose.editingSubId || '';
  control.replaceChildren(new Option('保存为新订阅', ''));
  const target = $('subscriptions-list');
  target.replaceChildren();
  if (!state.subscriptions.length) showEmpty(target, '在组合工作台保存后，你的专属订阅会出现在这里。');
  if (state.subscriptions.length && (!state.activeSubscriptionId || !state.subscriptions.some(s => s.id === state.activeSubscriptionId))) {
    state.activeSubscriptionId = state.subscriptions[0].id;
    try { localStorage.setItem('mcii:activeSubId', state.activeSubscriptionId); } catch {}
  }

  for (const sub of state.subscriptions) {
    if (!sub.isTourDemo) control.add(new Option(`覆盖：${sub.title}`, sub.id));
    const isActive = sub.id === state.activeSubscriptionId;
    const row = element('article', null, `subscription-config${isActive ? ' is-active' : ''}`);
    const preferredSubUrl = sub.publicUrl || sub.url || '';
    if (preferredSubUrl) row.dataset.subUrl = preferredSubUrl;
    if (sub.isTourDemo) row.dataset.tourDemo = '1';
    row.tabIndex = 0;
    row.setAttribute('aria-current', isActive ? 'true' : 'false');
    row.onclick = event => {
      if (event.target.closest('button, a, input, select')) return;
      if (sub.isTourDemo) { message('这是新手教程演示订阅（仅本地展示，未上传服务端）'); return; }
      void perform(() => setActiveSubscription(sub));
    };
    row.onkeydown = event => {
      if ((event.key === 'Enter' || event.key === ' ') && event.target === row) {
        event.preventDefault();
        if (sub.isTourDemo) { message('这是新手教程演示订阅（仅本地展示，未上传服务端）'); return; }
        void perform(() => setActiveSubscription(sub));
      }
    };

    const detail = element('header', null, 'subscription-config-head');
    const profName = state.ruleProfiles.find(p => String(p.id) === String(sub.profile_id ?? 0))?.name || '官方默认规则';
    const title = element('h2', sub.title);
    title.dataset.tip = sub.title;
    const info = element('div');
    info.append(title, element('p', sub.isTourDemo ? '教程本地演示（无上传）' : time(sub.updated_at), 'muted'));
    detail.append(icons.createIcon('subscriptions'), info);
    if (sub.isTourDemo) {
      detail.append(element('span', '演示示例', 'status-pill tour-demo-pill'));
    } else if (isActive) {
      detail.append(element('span', '当前使用', 'status-pill is-ok sub-active-pill'));
    }

    const settings = element('div', null, 'subscription-config-options');
    const rules = button(profName, async () => {
      if (sub.isTourDemo) { message('这是本地演示订阅，可前往规则配置查看分流模板'); return; }
      await openSubscriptionInCompose(sub);
      const trigger = $('save-profile').closest('.custom-select-wrap')?.querySelector('.custom-select-trigger');
      trigger?.focus();
      trigger?.click();
    });
    rules.setAttribute('aria-label', '调整绑定规则');
    rules.dataset.tip = '调整绑定规则';

    const nodes = button((sub.source_ids?.length ?? 0) + ' 个来源', () => {
      if (sub.isTourDemo) { message('教程演示包含 2 个本地节点示例，关闭教程后自动清除'); return; }
      return navigateTo(() => openSubscriptionDetail(sub));
    });
    nodes.setAttribute('aria-label', '查看来源与节点');
    nodes.dataset.tip = '在此查看订阅节点与来源';
    settings.append(element('span', '规则', 'muted'), rules, element('span', '来源', 'muted'), nodes);

    const actions = element('footer', null, 'subscription-config-actions');
    actions.append(
      actionIcon('refresh', '更新订阅（拉取最新来源）', async () => {
        if (sub.isTourDemo) { message('这是本地演示订阅，无上游来源可更新'); return; }
        await triggerSubscriptionRefresh(sub);
      }),
      actionIcon('copy', '复制订阅链接', async () => { await api.copy(sub.publicUrl || sub.url); message('已复制订阅链接'); }),
      actionIcon('download', '导出', () => openExportModal(sub), false),
      actionIcon('edit', '在工作台编辑', () => {
        if (sub.isTourDemo) { message('这是本地演示订阅，关闭教程后自动清除'); return; }
        return openSubscriptionInCompose(sub);
      }),
      actionIcon('trash', '删除订阅', async () => {
        if (sub.isTourDemo) { message('结束教程后将自动清除演示订阅'); return; }
        const ok = await confirmDialog({
          title: '删除订阅',
          messageText: `删除「${sub.title}」后，原订阅链接将立即失效。确定删除？`,
          confirmText: '确认删除',
          danger: true
        });
        if (!ok) return;
        await api.deleteSub(sub.id);
        state.subSelectionCache.delete(sub.id);
        state.subYamlCache.delete(sub.id);
        if (state.compose.editingSubId === sub.id) {
          state.compose.editingSubId = null;
          state.compose.editingSubTitle = '';
        }
        if (state.activeSubscriptionId === sub.id) {
          state.activeSubscriptionId = null;
          try { localStorage.removeItem('mcii:activeSubId'); } catch {}
        }
        await subscriptions();
        message('订阅已删除');
      })
    );
    row.append(detail, settings, actions);
    target.append(row);
  }
  if (state.subscriptions.some(s => s.id === selected)) control.value = selected;
  syncCustomSelect(control);
}

const exportModal = $('export-modal');
let activeExportSub = null;
let exportQrFormat = 'auto';
let rotateArmed = false;
let rotateArmTimer = null;

function exportUrlForFormat(rawUrl, fmt) {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl, location.origin);
    u.searchParams.delete('format');
    if (fmt && fmt !== 'auto') u.searchParams.set('format', fmt);
    return u.href;
  } catch {
    return rawUrl;
  }
}

function resetRotateConfirm() {
  rotateArmed = false;
  if (rotateArmTimer) { clearTimeout(rotateArmTimer); rotateArmTimer = null; }
  const btn = $('export-rotate-url');
  if (!btn) return;
  btn.classList.remove('is-confirming');
  btn.dataset.tip = '重置订阅链接';
  btn.dataset.tipSub = '生成新令牌，旧订阅链接立即失效';
  btn.setAttribute('aria-label', '重置订阅链接');
  if (tooltipOwner === btn && !tooltipEl.hidden) showTooltip(btn, tooltipByFocus);
}

function preferredSubUrlFor(sub) {
  return sub?.publicUrl || sub?.url || '';
}

function renderExportQr() {
  const frame = $('export-qr-frame');
  if (!frame || !activeExportSub) return;
  const baseUrl = preferredSubUrlFor(activeExportSub);
  const formattedUrl = exportUrlForFormat(baseUrl, exportQrFormat);
  const pill = $('export-origin-pill');
  if (pill) {
    if (activeExportSub.isTourDemo) {
      pill.textContent = '本地演示';
      pill.classList.remove('is-public');
    } else if (activeExportSub.isPublicUrl && activeExportSub.publicUrl) {
      pill.textContent = '公网订阅';
      pill.classList.add('is-public');
    } else {
      pill.textContent = '本地订阅';
      pill.classList.remove('is-public');
    }
  }
  const descs = {
    auto: '按客户端 UA 自动返回 Clash YAML 或 V2Ray Base64。',
    clash: '包含完整策略组、国家分组与分流规则。',
    v2ray: '输出通用 V2Ray URI 节点分享列表，不含规则。'
  };
  $('export-qr-desc').textContent = descs[exportQrFormat] || descs.auto;
  for (const btn of $('export-qr-formats').querySelectorAll('[data-qr-format]')) {
    const on = btn.dataset.qrFormat === exportQrFormat;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
  }
  frame.replaceChildren();
  if (typeof window.qrcode === 'function' && formattedUrl) {
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(formattedUrl);
      qr.make();
      frame.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    } catch {
      frame.textContent = '二维码生成失败';
    }
  } else {
    frame.textContent = '暂不可用';
  }
}

function openExportModal(sub) {
  if (!sub) return;
  hideTooltip();
  activeExportSub = sub;
  exportQrFormat = 'auto';
  resetRotateConfirm();
  const hasPublic = Boolean(!sub.isTourDemo && sub.isPublicUrl && sub.publicUrl);
  $('export-modal-title').textContent = `导出「${sub.title}」`;
  $('export-modal-sub').textContent = sub.isTourDemo
    ? '本地演示订阅仅用于展示多方式导出入口，不连接服务端'
    : hasPublic
      ? '点击图标导出或复制，也可扫码直接导入'
      : '点击图标导出配置、复制链接或一键导入客户端';
  const qrSection = $('export-qr-section');
  if (qrSection) qrSection.hidden = !hasPublic;
  $('export-rotate-url').hidden = !hasPublic;
  if (hasPublic) renderExportQr();
  exportModal.hidden = false;
}

function closeExportModal() {
  if (exportModal.hidden) return;
  resetRotateConfirm();
  exportModal.hidden = true;
  activeExportSub = null;
}

async function triggerSubscriptionRefresh(sub) {
  const res = await api.refreshSubscription(sub.id);
  state.subSelectionCache.delete(sub.id);
  state.subYamlCache.delete(sub.id);
  const refreshedSub = (await api.subscriptions()).items.find(s => s.id === sub.id) || sub;
  state.subscriptions = state.subscriptions.map(s => s.id === sub.id ? refreshedSub : s);
  renderSubscriptionsCards();
  if (state.subDetail?.sub?.id === sub.id) {
    await openSubscriptionDetail(refreshedSub);
  }
  if (!api.isWeb && state.activeSubscriptionId === sub.id && state.proxy.running) {
    const yaml = await api.subscriptionYaml(sub.id);
    await api.proxyStart({
      yaml,
      outboundMode: state.settings.outboundMode || 'rule',
      mixedPort: state.settings.mixedPort || 17890,
      systemProxy: Boolean(state.proxy.systemProxy),
      tun: Boolean(state.proxy.tunEnabled)
    });
    await refreshProxyStatus();
  }
  const parts = [];
  if (res.refreshed) parts.push(`已更新 ${res.refreshed} 个来源`);
  if (res.skipped) parts.push(`${res.skipped} 个近期已拉取`);
  if (res.failed) parts.push(`${res.failed} 个拉取失败`);
  if (res.updatedCount) parts.push(`同步 ${res.updatedCount} 个变动节点`);
  if (res.prunedCount) parts.push(`清理 ${res.prunedCount} 个失效节点`);
  message(parts.length ? `订阅更新完成：${parts.join('，')}` : '当前订阅包含的手动来源已是最新版本', Boolean(res.failed && !res.refreshed));
}

async function resolveSubscriptionNodeConfigs(sub) {
  if (sub.isTourDemo) {
    return (sub.demoNodes || []).map(config => ({ config }));
  }
  const selection = await api.subscriptionSelection(sub.id);
  const availIdsBySource = new Map();
  const pullIds = [];
  for (const src of selection.sources || []) {
    if (src.status === 'source_unavailable') continue;
    const ids = new Set((src.nodes || [])
      .filter(n => n.status === 'available' && (n.resolvedId || n.originalId))
      .map(n => n.resolvedId || n.originalId));
    if (ids.size) {
      availIdsBySource.set(src.id, ids);
      pullIds.push(src.id);
    }
  }
  const packets = await Promise.all(pullIds.map(id => api.pull(id, null, false).catch(() => null)));
  const out = [];
  for (let i = 0; i < pullIds.length; i++) {
    const packet = packets[i];
    const wanted = availIdsBySource.get(pullIds[i]);
    if (!packet?.nodes || !wanted) continue;
    for (const node of packet.nodes) {
      if (wanted.has(node.id) && node.config) out.push({ config: node.config });
    }
  }
  return out;
}

$('export-modal-close').onclick = closeExportModal;
exportModal.addEventListener('pointerdown', event => {
  if (event.target === exportModal) closeExportModal();
});
$('export-qr-copy').onclick = async () => {
  if (!activeExportSub) return;
  await api.copy(exportUrlForFormat(preferredSubUrlFor(activeExportSub), exportQrFormat));
  message('已复制托管订阅链接');
};
for (const btn of $('export-qr-formats').querySelectorAll('[data-qr-format]')) {
  btn.onclick = () => {
    exportQrFormat = btn.dataset.qrFormat;
    renderExportQr();
  };
}
$('export-rotate-url').onclick = async () => {
  if (!activeExportSub || activeExportSub.isTourDemo || !activeExportSub.isPublicUrl) return;
  const btn = $('export-rotate-url');
  if (!rotateArmed) {
    rotateArmed = true;
    btn.classList.add('is-confirming');
    btn.dataset.tip = '确认重置链接';
    btn.dataset.tipSub = '再次点击使旧链接立即失效';
    btn.setAttribute('aria-label', '再次点击确认重置订阅链接');
    showTooltip(btn, false);
    rotateArmTimer = setTimeout(resetRotateConfirm, 4000);
    return;
  }
  resetRotateConfirm();
  try {
    const updated = await api.rotateSubscription(activeExportSub.id);
    state.subSelectionCache.delete(activeExportSub.id);
    state.subYamlCache.delete(activeExportSub.id);
    activeExportSub = { ...activeExportSub, ...updated };
    state.subscriptions = state.subscriptions.map(s => s.id === activeExportSub.id ? { ...s, ...updated } : s);
    renderSubscriptionsCards();
    renderExportQr();
    message('订阅链接已重置，旧链接已立即失效');
  } catch (error) {
    message(errorMessage(error, '重置订阅链接失败'), true);
  }
};
$('export-clash-yaml').onclick = async () => {
  if (!activeExportSub) return;
  try {
    const yaml = activeExportSub.isTourDemo
      ? 'mixed-port: 7890\nmode: rule\nproxies:\n  - name: 🇯🇵 教程示例节点\n    type: ss\n    server: demo.example\n    port: 443\n'
      : await api.subscriptionYaml(activeExportSub.id);
    const saved = await api.downloadYaml(yaml, `${activeExportSub.title}.yaml`);
    if (saved) { closeExportModal(); message('已导出 Clash YAML 配置'); }
  } catch (error) {
    message(errorMessage(error, '导出 Clash 配置失败'), true);
  }
};
$('export-v2ray-file').onclick = async () => {
  if (!activeExportSub) return;
  try {
    const nodes = await resolveSubscriptionNodeConfigs(activeExportSub);
    const links = serializeNodesForTextarea(nodes);
    if (!links) throw new Error('没有可导出为 V2Ray 链接的节点');
    const saved = await api.saveTextFile(toB64Std(links), `${activeExportSub.title}-v2ray.txt`);
    if (saved) { closeExportModal(); message('已导出 V2Ray Base64 订阅文件'); }
  } catch (error) {
    message(errorMessage(error, '导出 V2Ray 订阅失败'), true);
  }
};
$('export-v2ray-copy').onclick = async () => {
  if (!activeExportSub) return;
  try {
    const nodes = await resolveSubscriptionNodeConfigs(activeExportSub);
    const links = serializeNodesForTextarea(nodes);
    if (!links) throw new Error('没有可复制的分享链接');
    await api.copy(links);
    closeExportModal();
    message(`已复制 ${links.split('\n').length} 条节点分享链接`);
  } catch (error) {
    message(errorMessage(error, '复制分享链接失败'), true);
  }
};
$('export-sub-url').onclick = async () => {
  if (!activeExportSub) return;
  await api.copy(exportUrlForFormat(preferredSubUrlFor(activeExportSub), exportQrFormat));
  closeExportModal();
  message('已复制托管订阅链接');
};
$('export-clash-import').onclick = async () => {
  if (!activeExportSub) return;
  if (activeExportSub.isTourDemo) {
    message('这是教程本地演示订阅，实际订阅点击后会通过 clash:// 唤起客户端导入');
    return;
  }
  const btn = $('export-clash-import');
  const publicCandidate = activeExportSub.publicUrl || null;
  const localCandidate = activeExportSub.localUrl || activeExportSub.url || '';
  let targetUrl = localCandidate;
  let usedFallback = false;
  if (publicCandidate) {
    btn.classList.add('is-busy');
    let reachable = false;
    try {
      reachable = typeof api.probeUrl === 'function' ? await api.probeUrl(publicCandidate) : true;
    } catch {
      reachable = false;
    } finally {
      btn.classList.remove('is-busy');
    }
    if (reachable || !localCandidate || localCandidate === publicCandidate) {
      targetUrl = publicCandidate;
    } else {
      targetUrl = localCandidate;
      usedFallback = true;
    }
  }
  const clashUri = `clash://install-config?url=${encodeURIComponent(targetUrl)}&name=${encodeURIComponent(activeExportSub.title)}`;
  try {
    await api.openExternalUrl(clashUri);
    closeExportModal();
    message(usedFallback ? '公网订阅暂时不可达，已回退本地地址唤起 Clash' : '已尝试唤起 Clash 客户端导入');
  } catch (error) {
    message(errorMessage(error, '未检测到支持 clash:// 协议的客户端，可改为复制订阅链接'), true);
  }
};

async function subscriptions() {
  state.subscriptions = (await api.subscriptions()).items;
  state.tabFetchedAt.subscriptions = Date.now();
  renderSubscriptionsCards();
  updateWebSubQuotaUi();
}

function renderSubscriptionDetailHeader(sub, data) {
  const profName = state.ruleProfiles.find(p => String(p.id) === String(data?.profileId ?? sub.profile_id ?? 0))?.name || '官方默认规则';
  const totalNodes = data ? (data.sources || []).reduce((sum, s) => sum + (s.nodes?.length || 0), 0) : null;
  $('sub-detail-title').textContent = sub.title;
  $('sub-detail-badge').hidden = sub.id !== state.activeSubscriptionId;
  $('sub-detail-meta').textContent = data
    ? `${profName} · ${(data.sources || []).length} 个来源 · ${totalNodes} 个节点`
    : `${profName} · 正在加载节点列表…`;
}

function renderSubDetailSkeleton() {
  const grid = $('sub-detail-nodes');
  const wrap = element('div', null, 'skeleton-grid');
  for (let i = 0; i < 6; i++) wrap.append(element('div', null, 'skeleton-item'));
  grid.replaceChildren(wrap);
}

async function openSubscriptionDetail(sub) {
  const cached = state.subSelectionCache.get(sub.id);
  const hasFreshCache = Boolean(cached && cached.updatedAt === (sub.updated_at || null) && cached.data);

  $('sub-detail-refresh').onclick = () => {
    const btn = $('sub-detail-refresh');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('is-refreshing');
    void triggerSubscriptionRefresh(sub).finally(() => {
      btn.disabled = false;
      btn.classList.remove('is-refreshing');
    });
  };
  $('sub-detail-filter').value = '';
  $('subscriptions-list-wrap').hidden = true;
  $('subscriptions-detail').hidden = false;
  renderSubscriptionDetailHeader(sub, hasFreshCache ? cached.data : null);

  if (hasFreshCache) {
    state.subDetail = {
      sub,
      data: cached.data,
      sourceFilter: '',
      filter: '',
      page: 0,
      pulledBySource: new Map()
    };
    renderSubscriptionDetail();
    if (Date.now() - cached.fetchedAt > 30000) {
      api.subscriptionSelection(sub.id).then(fresh => {
        state.subSelectionCache.set(sub.id, { updatedAt: sub.updated_at || null, fetchedAt: Date.now(), data: fresh });
        if (state.subDetail?.sub?.id === sub.id) {
          state.subDetail.data = fresh;
          renderSubscriptionDetailHeader(sub, fresh);
          renderSubscriptionDetail();
        }
      }).catch(() => {});
    }
    return;
  }

  state.subDetail = {
    sub,
    data: { sources: [], profileId: sub.profile_id ?? 0 },
    sourceFilter: '',
    filter: '',
    page: 0,
    pulledBySource: new Map()
  };
  $('sub-detail-sources').replaceChildren();
  $('sub-detail-pagination').replaceChildren();
  renderSubDetailSkeleton();

  const data = await api.subscriptionSelection(sub.id);
  state.subSelectionCache.set(sub.id, { updatedAt: sub.updated_at || null, fetchedAt: Date.now(), data });
  if (state.subDetail?.sub?.id !== sub.id) return;
  state.subDetail.data = data;
  renderSubscriptionDetailHeader(sub, data);
  renderSubscriptionDetail();
}

function renderSubscriptionDetail() {
  const sd = state.subDetail;
  if (!sd) return;
  const sourcesWrap = $('sub-detail-sources');
  sourcesWrap.replaceChildren();

  const allNodes = [];
  for (const src of sd.data.sources || []) {
    for (const node of src.nodes || []) {
      allNodes.push({ src, node });
    }
  }

  const mkChip = (label, count, active, onClick) => {
    const btn = element('button', null, `sub-source-chip${active ? ' is-active' : ''}`);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(active));
    btn.append(element('span', label), element('small', count));
    btn.onclick = onClick;
    return btn;
  };

  sourcesWrap.append(mkChip('全部来源', allNodes.length, sd.sourceFilter === '', () => {
    sd.sourceFilter = '';
    sd.page = 0;
    renderSubscriptionDetail();
  }));
  for (const src of sd.data.sources || []) {
    const label = src.follow ? `${src.title} · 跟随` : src.title;
    sourcesWrap.append(mkChip(label, (src.nodes || []).length, sd.sourceFilter === src.id, () => {
      sd.sourceFilter = src.id;
      sd.page = 0;
      renderSubscriptionDetail();
    }));
  }

  const q = sd.filter.trim().toLowerCase();
  const filtered = allNodes.filter(({ src, node }) => {
    if (sd.sourceFilter && src.id !== sd.sourceFilter) return false;
    if (!q) return true;
    return String(node.name || '').toLowerCase().includes(q)
      || String(node.protocol || '').toLowerCase().includes(q)
      || String(src.title || '').toLowerCase().includes(q);
  });

  const grid = $('sub-detail-nodes');
  grid.replaceChildren();
  const perPage = workspacePerPage;
  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  sd.page = Math.min(sd.page, totalPages - 1);

  if (!filtered.length) {
    showEmpty(grid, allNodes.length ? '没有匹配的节点，请调整筛选关键词。' : '该订阅暂无已选节点。');
    $('sub-detail-pagination').replaceChildren();
    return;
  }

  const frag = document.createDocumentFragment();
  for (const { src, node } of filtered.slice(sd.page * perPage, (sd.page + 1) * perPage)) {
    const nodeId = node.id || node.originalId || '';
    const local = nodeId ? state.results.get(nodeId) : null;
    const testing = nodeId && state.testingNodes.has(nodeId);
    const exitInfo = local?.exitCountry
      ? { exitCountry: local.exitCountry, method: 'desktop-egress' }
      : (node.country ? { country: node.country, verified: true } : null);

    const canTest = node.status === 'available' && nodeId && src.status !== 'source_unavailable' && !api.isWeb;
    const statusBadge = renderCompactDelayControl({
      name: node.name,
      status: node.status,
      result: local,
      testing,
      canTest,
      onTest: () => {
        if (!nodeId || state.testingNodes.has(nodeId)) return;
        state.testingNodes.add(nodeId);
        renderSubscriptionDetail();
        void (async () => {
          try {
            let pulled = sd.pulledBySource.get(src.id);
            if (!pulled) {
              const memPull = state.pullCache.get(src.id);
              if (memPull && Array.isArray(memPull.nodes)) {
                pulled = memPull.nodes;
                sd.pulledBySource.set(src.id, pulled);
              } else {
                const packet = await api.pull(src.id, null, false);
                pulled = packet.nodes || [];
                sd.pulledBySource.set(src.id, pulled);
                if (pulled.length) {
                  state.pullCache.set(src.id, { version: packet.version ?? src.version, etag: packet.etag ?? null, nodes: pulled, fetchedAt: packet.fetchedAt ?? null });
                }
              }
            }
            const targetNode = pulled.find(n => n.id === nodeId);
            if (!targetNode) throw new Error('该节点已在来源中更新或下线');
            const [result] = await api.test([targetNode], 'usage', true);
            if (result) {
              saveNodeTestResult(nodeId, result, node.name);
              enqueueReportTests(
                [{ id: src.id, version: Number(src.version || 1), ids: [nodeId] }],
                detailsReportPayloadResults([result])
              );
            }
          } catch (error) {
            if (!handleEngineError(error)) message(errorMessage(error), true);
          } finally {
            state.testingNodes.delete(nodeId);
            if (state.subDetail?.sub.id === sd.sub.id) renderSubscriptionDetail();
          }
        })();
      }
    });

    const metaPills = [];
    if ((sd.data.sources || []).length > 1 || src.status === 'source_unavailable') {
      metaPills.push(element('span', src.title, 'node-meta-chip'));
    }
    if (src.status === 'source_unavailable') {
      metaPills.push(element('span', '来源已下架', 'node-meta-chip is-bad'));
    } else if (node.via && node.via !== 'id' && MATCH_VIA_LABELS[node.via]) {
      metaPills.push(element('span', MATCH_VIA_LABELS[node.via], 'node-meta-chip is-warn'));
    }

    const actions = [];
    const infoBtn = document.createElement('button');
    infoBtn.type = 'button';
    infoBtn.className = 'node-action-btn';
    infoBtn.dataset.nodeAction = 'info';
    infoBtn.dataset.tip = '查看详情';
    infoBtn.setAttribute('aria-label', `查看节点详情：${node.name}`);
    infoBtn.append(icons.createIcon('eye'));
    infoBtn.onclick = event => {
      event.stopPropagation();
      void navigateTo(async () => {
        let pulled = sd.pulledBySource.get(src.id);
        if (!pulled && src.status !== 'source_unavailable') {
          const packet = await api.pull(src.id, null, false).catch(() => null);
          if (packet?.nodes) {
            pulled = packet.nodes;
            sd.pulledBySource.set(src.id, pulled);
          }
        }
        const fullNode = pulled?.find(n => n.id === nodeId);
        if (fullNode) {
          openNodeDetailModal(fullNode, null, local, null);
        } else {
          openNodeDetailModal({
            id: nodeId,
            config: { name: node.name, type: node.protocol || 'node', server: '来源已隐藏/下架', port: '—' }
          }, null, local, null);
        }
      });
    };
    actions.push(infoBtn);

    frag.append(ui.renderNodeCard({
      nodeId,
      name: node.name,
      protocol: node.protocol || 'node',
      exitInfo,
      formatTime: time,
      compact: true,
      metaPills,
      latencyNode: statusBadge,
      actions
    }));
  }
  grid.append(frag);

  pagination.renderPagination($('sub-detail-pagination'), {
    current: sd.page + 1,
    total: totalPages,
    ariaLabel: '订阅节点分页',
    onPageChange: target1Based => { sd.page = target1Based - 1; renderSubscriptionDetail(); }
  });
}

$('sub-detail-back').onclick = () => {
  $('subscriptions-detail').hidden = true;
  $('subscriptions-list-wrap').hidden = false;
  state.subDetail = null;
};
$('sub-detail-filter').oninput = event => {
  if (!state.subDetail) return;
  state.subDetail.filter = event.target.value;
  state.subDetail.page = 0;
  renderSubscriptionDetail();
};
$('sub-detail-edit').onclick = () => {
  if (!state.subDetail?.sub) return;
  void navigateTo(() => openSubscriptionInCompose(state.subDetail.sub, 'nodes'));
};

/* ---------------- Rule Profiles (Official Preview + Private Copy & Edit) ---------------- */

async function refreshRuleOptions() {
  try {
    const { items } = await api.ruleProfiles();
    state.ruleProfiles = items || [];
    state.tabFetchedAt.rulesList = Date.now();
    const sel = $('save-profile');
    const prev = sel.value || state.compose.profileId || '0';
    populateSelect(
      sel,
      state.ruleProfiles.map(p => [String(p.id), p.readonly ? `${p.name}（官方只读）` : p.name]),
      prev
    );
  } catch {}
}

async function loadRulesView(selectId = null) {
  await refreshRuleOptions();
  if (selectId !== null) state.activeRuleId = String(selectId);
  if (!state.ruleProfiles.some(p => String(p.id) === String(state.activeRuleId))) {
    state.activeRuleId = '0';
  }
  renderRulesList();
  await openRuleProfile(state.activeRuleId);
}

function renderRulesList() {
  const list = $('rules-list');
  list.replaceChildren();
  for (const item of state.ruleProfiles) {
    const idStr = String(item.id);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `rule-list-item${idStr === String(state.activeRuleId) ? ' is-active' : ''}`;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(idStr === String(state.activeRuleId)));
    btn.append(element('span', item.name));
    if (item.readonly) btn.append(element('span', '官方', 'status-pill is-ok'));
    btn.onclick = () => void perform(async () => {
      state.activeRuleId = idStr;
      state.rulePage = 0;
      renderRulesList();
      await openRuleProfile(idStr);
    });
    list.append(btn);
  }
}

function ensureParsedRules(profile) {
  if (!profile) return [];
  if (Array.isArray(profile._parsedRules) && profile._parsedRulesRef === profile.rules) {
    return profile._parsedRules;
  }
  const allRules = profile.rules || [];
  const parsed = new Array(allRules.length);
  for (let idx = 0; idx < allRules.length; idx++) {
    const line = allRules[idx];
    parsed[idx] = { line, lower: String(line || '').toLowerCase(), idx, parsed: parseRuleLineParts(line) };
  }
  profile._parsedRules = parsed;
  profile._parsedRulesRef = profile.rules;
  return parsed;
}

function invalidateParsedRules(profile) {
  if (!profile) return;
  profile._parsedRules = null;
  profile._parsedRulesRef = null;
}

const OFFICIAL_PROFILE_CACHE_KEY = 'mcii.officialRuleProfile.v1';
const OFFICIAL_PROFILE_CACHE_TTL = 24 * 60 * 60 * 1000;
const OFFICIAL_PROFILE_REFRESH_AGE = 60 * 60 * 1000;

function readCachedOfficialProfile() {
  try {
    const raw = localStorage.getItem(OFFICIAL_PROFILE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.profile || typeof parsed.savedAt !== 'number') return null;
    if (Date.now() - parsed.savedAt > OFFICIAL_PROFILE_CACHE_TTL) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCachedOfficialProfile(profile) {
  try {
    localStorage.setItem(OFFICIAL_PROFILE_CACHE_KEY, JSON.stringify({ savedAt: Date.now(), profile }));
  } catch {}
}

async function openRuleProfile(id) {
  const key = String(id);
  const cached = state.ruleProfileCache.get(key);
  if (cached) {
    state.editingRule = cached;
    state.rulePage = 0;
    renderRuleEditor();
    return;
  }
  if (key === '0') {
    const stored = readCachedOfficialProfile();
    if (stored) {
      const cloned = structuredClone(stored.profile);
      state.ruleProfileCache.set('0', cloned);
      state.editingRule = cloned;
      state.rulePage = 0;
      renderRuleEditor();
      if (Date.now() - stored.savedAt > OFFICIAL_PROFILE_REFRESH_AGE) {
        api.ruleProfiles('0').then(fresh => {
          writeCachedOfficialProfile(fresh);
          const freshClone = structuredClone(fresh);
          state.ruleProfileCache.set('0', freshClone);
        }).catch(() => {});
      }
      return;
    }
  }
  const profile = await api.ruleProfiles(key);
  if (key === '0') writeCachedOfficialProfile(profile);
  const cloned = structuredClone(profile);
  state.ruleProfileCache.set(key, cloned);
  state.editingRule = cloned;
  state.rulePage = 0;
  renderRuleEditor();
}

async function copyOfficialAsPrivate() {
  const cached = state.ruleProfileCache.get('0') || readCachedOfficialProfile()?.profile;
  const official = cached ? structuredClone(cached) : await api.ruleProfiles('0');
  if (!cached) writeCachedOfficialProfile(official);
  const copy = {
    name: `${official.name} · 私人副本`,
    routingEnabled: official.routingEnabled,
    dnsEnabled: official.dnsEnabled,
    dnsServers: [...(official.dnsServers || [])],
    rules: [...(official.rules || [])],
    groups: structuredClone(official.groups || [])
  };
  const created = await api.saveRuleProfile(null, copy);
  await loadRulesView(created.id);
  message('已复制为私人规则，现在可自由编辑');
}

const DNS_PRESET_SERVERS = [
  { label: '阿里 DoH', value: 'https://dns.alidns.com/dns-query' },
  { label: '腾讯 DoH', value: 'https://doh.pub/dns-query' },
  { label: 'Cloudflare', value: 'https://1.1.1.1/dns-query' },
  { label: '阿里 TLS', value: 'tls://223.5.5.5' }
];

const QUICK_RULE_RECIPES = [
  {
    label: '+ AI 服务走代理',
    rules: [
      'DOMAIN-SUFFIX,openai.com,MCII节点共享',
      'DOMAIN-SUFFIX,chatgpt.com,MCII节点共享',
      'DOMAIN-SUFFIX,claude.ai,MCII节点共享',
      'DOMAIN-SUFFIX,anthropic.com,MCII节点共享'
    ]
  },
  {
    label: '+ GitHub 走代理',
    rules: [
      'DOMAIN-SUFFIX,github.com,MCII节点共享',
      'DOMAIN-SUFFIX,githubusercontent.com,MCII节点共享'
    ]
  },
  {
    label: '+ Steam 下载直连',
    rules: [
      'DOMAIN-SUFFIX,steamserver.net,DIRECT',
      'DOMAIN-SUFFIX,dl.steam.clngaa.com,DIRECT'
    ]
  },
  {
    label: '+ 常见广告拦截',
    rules: [
      'DOMAIN-KEYWORD,adservice,🛑 拦截广告',
      'DOMAIN-SUFFIX,doubleclick.net,🛑 拦截广告'
    ]
  }
];

function parseRuleLineParts(line) {
  const parts = String(line || '').split(',');
  if (parts.length < 2) return null;
  const type = parts[0].trim();
  const hasNoResolve = parts.length >= 4 && parts.at(-1).trim() === 'no-resolve';
  const target = (hasNoResolve ? parts.at(-2) : parts.at(-1))?.trim() || '';
  const value = parts.length >= 3
    ? parts.slice(1, hasNoResolve ? -2 : -1).join(',').trim()
    : '默认兜底';
  return { type, value, target, hasNoResolve };
}

function renderRuleEditor() {
  const pane = $('rules-editor-pane');
  const topActions = $('rules-top-actions');
  pane.replaceChildren();
  topActions.replaceChildren();

  const profile = state.editingRule;
  if (!profile) {
    showEmpty(pane, '请先在上方选择一套规则配方。');
    return;
  }

  const readonly = Boolean(profile.readonly || profile.id === 0);

  if (readonly) {
    const copyBtn = element('button', null, 'primary');
    copyBtn.type = 'button';
    copyBtn.append(icons.createIcon('copy'), element('span', '复制为私人规则'));
    copyBtn.onclick = () => void perform(copyOfficialAsPrivate);
    topActions.append(copyBtn);
  } else {
    const saveBtn = element('button', null, 'primary');
    saveBtn.type = 'button';
    saveBtn.append(icons.createIcon('save'), element('span', '保存配方'));
    saveBtn.onclick = () => void perform(async () => {
      const saved = await api.saveRuleProfile(profile.id, {
        name: profile.name,
        routingEnabled: profile.routingEnabled,
        dnsEnabled: profile.dnsEnabled,
        dnsServers: profile.dnsServers,
        rules: profile.rules,
        groups: profile.groups
      });
      state.ruleProfileCache.delete(String(profile.id));
      if (saved?.id !== undefined) state.ruleProfileCache.delete(String(saved.id));
      state.tabFetchedAt.subscriptions = 0;
      await loadRulesView(saved.id);
      message('规则配方已保存');
    });
    const delBtn = element('button', null, 'danger-btn');
    delBtn.type = 'button';
    delBtn.append(icons.createIcon('trash'), element('span', '删除'));
    delBtn.onclick = () => void perform(async () => {
      const ok = await confirmDialog({
        title: '删除私人规则',
        messageText: `确认删除私人规则「${profile.name}」？若仍有订阅绑定此规则，系统将拒绝删除并提示原因。`,
        confirmText: '确认删除',
        danger: true
      });
      if (!ok) return;
      await api.deleteRuleProfile(profile.id);
      state.ruleProfileCache.delete(String(profile.id));
      state.tabFetchedAt.subscriptions = 0;
      await loadRulesView('0');
      message('私人规则已删除');
    });
    topActions.append(saveBtn, delBtn);
  }

  // Overview & Smart DNS Card
  const overview = element('div', null, 'rules-overview-card');
  const overviewHead = element('div', null, 'rules-overview-head');
  const summaryMeta = element('div', null, 'rules-summary-pills');
  const hasAutoCountry = (profile.groups || []).some(g => g.countryGroups);
  summaryMeta.append(
    element('h2', profile.name),
    element('span', `${(profile.groups || []).length} 个策略组`, 'node-meta-chip'),
    element('span', `${(profile.rules || []).length.toLocaleString()} 条规则`, 'node-meta-chip'),
    element('span', hasAutoCountry ? '自动国家分组已启用' : '手动分组', 'node-meta-chip'),
    element('span', (profile.dnsServers || []).length ? `${profile.dnsServers.length} 条自定义 DNS` : '默认引导 DNS (223.5.5.5)', 'node-meta-chip')
  );
  overviewHead.append(summaryMeta);
  if (readonly) {
    overviewHead.append(element('p', '官方内置配方仅只读展示。点击右上角「复制为私人规则」即可自定义分组与规则。', 'muted'));
  }

  const overviewGrid = element('div', null, 'rules-overview-grid');
  const leftCol = element('div', null, 'rules-config-col');
  const nameInput = document.createElement('input');
  nameInput.value = profile.name;
  nameInput.maxLength = 80;
  nameInput.disabled = readonly;
  nameInput.setAttribute('aria-label', '配方名称');
  nameInput.placeholder = '输入规则配方名称';
  nameInput.oninput = e => { profile.name = e.target.value; };
  const nameField = element('div', null, 'field-group');
  nameField.append(element('span', '配方名称', 'field-label'), nameInput);

  const toggles = element('div', null, 'advanced-toggles-row');
  const routingChk = document.createElement('input');
  routingChk.type = 'checkbox';
  routingChk.className = 'custom-check-input';
  routingChk.checked = profile.routingEnabled !== false;
  routingChk.disabled = readonly;
  routingChk.onchange = () => { profile.routingEnabled = routingChk.checked; };
  const routingRow = element('label', null, 'custom-check-row');
  const rBox = element('span', null, 'custom-check-box'); rBox.append(icons.createIcon('check'));
  routingRow.append(routingChk, rBox, element('span', '启用策略组与分流规则'));

  const dnsChk = document.createElement('input');
  dnsChk.type = 'checkbox';
  dnsChk.className = 'custom-check-input';
  dnsChk.checked = profile.dnsEnabled !== false;
  dnsChk.disabled = readonly;
  dnsChk.onchange = () => { profile.dnsEnabled = dnsChk.checked; };
  const dnsRow = element('label', null, 'custom-check-row');
  const dBox = element('span', null, 'custom-check-box'); dBox.append(icons.createIcon('check'));
  dnsRow.append(dnsChk, dBox, element('span', '启用 DNS 解析'));
  toggles.append(routingRow, dnsRow);
  leftCol.append(nameField, toggles);

  const rightCol = element('div', null, 'rules-dns-col');
  const dnsHead = element('div', null, 'rules-dns-head');
  dnsHead.append(element('span', 'DNS 上游配方', 'field-label'));
  if (!readonly) {
    const presetsRow = element('div', null, 'dns-presets-row');
    for (const preset of DNS_PRESET_SERVERS) {
      const active = (profile.dnsServers || []).includes(preset.value);
      const pBtn = element('button', preset.label, `quiet compact-btn${active ? ' is-active' : ''}`);
      pBtn.type = 'button';
      pBtn.onclick = () => {
        const list = new Set(profile.dnsServers || []);
        if (list.has(preset.value)) list.delete(preset.value);
        else list.add(preset.value);
        profile.dnsServers = [...list];
        renderRuleEditor();
      };
      presetsRow.append(pBtn);
    }
    dnsHead.append(presetsRow);
  }

  const dnsTags = element('div', null, 'dns-tags-wrap');
  const currentDns = profile.dnsServers || [];
  if (!currentDns.length) {
    dnsTags.append(
      element('span', '223.5.5.5（默认国内引导 DNS）', 'dns-chip is-default'),
      element('span', '119.29.29.29（默认备选 DNS）', 'dns-chip is-default')
    );
  } else {
    for (const srv of currentDns) {
      const chip = element('span', null, 'dns-chip');
      chip.append(element('span', srv));
      if (!readonly) {
        const rm = element('button', null, 'icon-btn');
        rm.type = 'button';
        rm.setAttribute('aria-label', `移除 DNS ${srv}`);
        rm.append(icons.createIcon('close'));
        rm.onclick = () => {
          profile.dnsServers = (profile.dnsServers || []).filter(item => item !== srv);
          renderRuleEditor();
        };
        chip.append(rm);
      }
      dnsTags.append(chip);
    }
  }
  rightCol.append(dnsHead, dnsTags);

  if (!readonly) {
    const dnsInputRow = element('div', null, 'dns-add-row');
    const dnsInput = document.createElement('input');
    dnsInput.placeholder = '添加自定义 DNS（如 https://dns.alidns.com/dns-query）';
    dnsInput.setAttribute('aria-label', '添加自定义 DNS 服务器');
    const addDnsVal = () => {
      const val = dnsInput.value.trim();
      if (!val) return;
      if (!/^(?:(?:https|tls|quic):\/\/)?[\w.:/[\]-]+$/i.test(val)) {
        message('DNS 地址格式无效', true);
        return;
      }
      profile.dnsServers = [...new Set([...(profile.dnsServers || []), val])];
      renderRuleEditor();
    };
    dnsInput.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addDnsVal();
      }
    };
    const dnsAddBtn = element('button', '添加', 'quiet compact-btn');
    dnsAddBtn.type = 'button';
    dnsAddBtn.onclick = addDnsVal;
    dnsInputRow.append(dnsInput, dnsAddBtn);
    rightCol.append(dnsInputRow);
  }

  overviewGrid.append(leftCol, rightCol);
  overview.append(overviewHead, overviewGrid);
  pane.append(overview);

  // Sub-Tab Switcher (Groups Recipe vs Rules Matcher)
  const subBar = element('div', null, 'rules-subbar');
  const subSwitch = element('div', null, 'segmented rules-subtabs');
  subSwitch.setAttribute('role', 'tablist');
  for (const [key, label] of [
    ['groups', `策略组配方 (${(profile.groups || []).length})`],
    ['rules', `分流规则 (${(profile.rules || []).length})`]
  ]) {
    const b = element('button', label, `seg-btn${state.ruleTab === key ? ' is-active' : ''}`);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(state.ruleTab === key));
    b.onclick = () => {
      if (state.ruleTab === key) return;
      state.ruleTab = key;
      renderRuleEditor();
    };
    subSwitch.append(b);
  }
  subBar.append(subSwitch);

  if (state.ruleTab === 'groups' && !readonly) {
    const addGrpBtn = element('button', '+ 新增策略组', 'quiet compact-btn');
    addGrpBtn.type = 'button';
    addGrpBtn.onclick = () => {
      let idx = profile.groups.length + 1;
      while (profile.groups.some(g => g.name === `自定义组 ${idx}`)) idx++;
      profile.groups.push({
        name: `自定义组 ${idx}`,
        type: 'select',
        includeAll: false,
        countryGroups: false,
        groups: ['MCII节点共享', 'DIRECT'],
        countries: [],
        interval: 300,
        tolerance: 50
      });
      renderRuleEditor();
    };
    subBar.append(addGrpBtn);
  }
  pane.append(subBar);

  const allGroupNames = (profile.groups || []).map(g => g.name);
  const allTargets = [...new Set([...allGroupNames, 'DIRECT', 'REJECT'])];

  if (state.ruleTab === 'groups') {
    const grpGrid = element('div', null, 'rules-groups-grid');
    for (const group of profile.groups || []) {
      const isRoot = group.name === 'MCII节点共享';
      const gCard = element('div', null, 'rule-group-card');
      const { avatar } = ui.renderGroupAvatar(group.name, group.type);

      const row = element('div', null, 'rule-group-row');
      const gNameInput = document.createElement('input');
      gNameInput.value = group.name;
      gNameInput.disabled = readonly || isRoot;
      gNameInput.oninput = e => { group.name = e.target.value; };

      const gTypeWrap = element('div', null, 'custom-select-wrap compact-select');
      const gTypeSelect = document.createElement('select');
      gTypeSelect.className = 'native-select-sr';
      gTypeSelect.setAttribute('aria-hidden', 'true');
      gTypeSelect.tabIndex = -1;
      for (const [val, lbl] of [['select', '手动选择'], ['url-test', '自动测速'], ['fallback', '故障转移'], ['load-balance', '负载均衡']]) {
        gTypeSelect.add(new Option(lbl, val));
      }
      gTypeSelect.value = group.type;
      const gTypeBtn = document.createElement('button');
      gTypeBtn.type = 'button';
      gTypeBtn.className = 'custom-select-trigger';
      gTypeBtn.disabled = readonly;
      const gTypeLabel = element('span', gTypeSelect.selectedOptions[0]?.textContent || '手动选择');
      gTypeBtn.append(gTypeLabel, icons.createIcon('chevronDown'));
      const gTypeMenu = document.createElement('div');
      gTypeMenu.className = 'custom-select-menu';
      gTypeMenu.setAttribute('role', 'listbox');
      gTypeMenu.hidden = true;
      for (const opt of gTypeSelect.options) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'custom-select-option';
        item.setAttribute('role', 'option');
        item.setAttribute('aria-selected', String(opt.value === group.type));
        item.textContent = opt.textContent;
        item.onclick = () => {
          group.type = opt.value;
          if (group.type !== 'select') group.countryGroups = false;
          gTypeMenu.hidden = true;
          renderRuleEditor();
        };
        gTypeMenu.append(item);
      }
      gTypeBtn.onclick = event => {
        event.stopPropagation();
        const opening = gTypeMenu.hidden;
        for (const other of document.querySelectorAll('.custom-select-menu')) other.hidden = true;
        gTypeMenu.hidden = !opening;
      };
      gTypeWrap.append(gTypeSelect, gTypeBtn, gTypeMenu);
      row.append(avatar, gNameInput, gTypeWrap);
      if (!readonly && !isRoot) {
        const delGrpBtn = actionIcon('trash', '移除此组', () => {
          profile.groups = profile.groups.filter(g => g !== group);
          renderRuleEditor();
        }, false);
        row.append(delGrpBtn);
      }
      gCard.append(row);

      if (group.type !== 'select') {
        const timingRow = element('div', null, 'rule-group-timing-row');
        const intLabel = element('label', '测速间隔 (秒)');
        const intInput = document.createElement('input');
        intInput.type = 'text';
        intInput.inputMode = 'numeric';
        intInput.value = String(group.interval ?? 300);
        intInput.disabled = readonly;
        intInput.onchange = e => {
          const v = Number(e.target.value);
          if (Number.isInteger(v) && v >= 60 && v <= 86400) group.interval = v;
        };
        intLabel.append(intInput);
        const tolLabel = element('label', '容差 (ms)');
        const tolInput = document.createElement('input');
        tolInput.type = 'text';
        tolInput.inputMode = 'numeric';
        tolInput.value = String(group.tolerance ?? 50);
        tolInput.disabled = readonly;
        tolInput.onchange = e => {
          const v = Number(e.target.value);
          if (Number.isInteger(v) && v >= 0 && v <= 1000) group.tolerance = v;
        };
        tolLabel.append(tolInput);
        timingRow.append(intLabel, tolLabel);
        gCard.append(timingRow);
      }

      const gFlags = element('div', null, 'advanced-toggles-row');
      const incInput = document.createElement('input');
      incInput.type = 'checkbox'; incInput.className = 'custom-check-input';
      incInput.checked = Boolean(group.includeAll); incInput.disabled = readonly;
      incInput.onchange = () => { group.includeAll = incInput.checked; };
      const incLbl = element('label', null, 'custom-check-row');
      const incBox = element('span', null, 'custom-check-box'); incBox.append(icons.createIcon('check'));
      incLbl.append(incInput, incBox, element('span', '含全部节点'));
      gFlags.append(incLbl);

      if (group.type === 'select') {
        const cgInput = document.createElement('input');
        cgInput.type = 'checkbox'; cgInput.className = 'custom-check-input';
        cgInput.checked = Boolean(group.countryGroups); cgInput.disabled = readonly;
        cgInput.onchange = () => { group.countryGroups = cgInput.checked; };
        const cgLbl = element('label', null, 'custom-check-row');
        const cgBox = element('span', null, 'custom-check-box'); cgBox.append(icons.createIcon('check'));
        cgLbl.append(cgInput, cgBox, element('span', '自动国家分组'));
        gFlags.append(cgLbl);
      }
      gCard.append(gFlags);

      const cLabel = element('span', '按实测出口国家筛选节点：', 'muted rule-sub-label');
      const cWrap = element('div', null, 'country-chips');
      for (const code of RULE_GROUP_COUNTRY_CODES) {
        const active = (group.countries || []).includes(code);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'country-chip-btn';
        chip.setAttribute('aria-pressed', String(active));
        chip.disabled = readonly;
        chip.append(flags.createFlagSvg(code), element('span', flags.countryLabel(code)));
        chip.onclick = () => {
          const set = new Set(group.countries || []);
          if (set.has(code)) set.delete(code);
          else set.add(code);
          group.countries = [...set];
          chip.setAttribute('aria-pressed', String(set.has(code)));
        };
        cWrap.append(chip);
      }
      gCard.append(cLabel, cWrap);

      const refLabel = element('span', '引用组 / 策略：', 'muted rule-sub-label');
      const refWrap = element('div', null, 'country-chips');
      const refCandidates = [...new Set([...allGroupNames.filter(n => n !== group.name), 'DIRECT', 'REJECT'])];
      for (const targetName of refCandidates) {
        const active = (group.groups || []).includes(targetName);
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'country-chip-btn';
        chip.setAttribute('aria-pressed', String(active));
        chip.disabled = readonly;
        chip.textContent = targetName;
        chip.onclick = () => {
          const set = new Set(group.groups || []);
          if (set.has(targetName)) set.delete(targetName);
          else set.add(targetName);
          group.groups = [...set];
          chip.setAttribute('aria-pressed', String(set.has(targetName)));
        };
        refWrap.append(chip);
      }
      gCard.append(refLabel, refWrap);
      grpGrid.append(gCard);
    }
    pane.append(grpGrid);
    return;
  }

  // Tab 2: Structured Rules Matcher & Quick Builder
  const ruleSec = element('div', null, 'rules-section rules-matcher-sec');

  if (!readonly) {
    const builder = element('div', null, 'rule-builder-bar');
    let draftType = 'DOMAIN-SUFFIX';
    let draftTarget = allTargets[0] || 'MCII节点共享';

    const typeSel = createInlineDropdown([
      ['DOMAIN-SUFFIX', '域名后缀'],
      ['DOMAIN', '完整域名'],
      ['DOMAIN-KEYWORD', '关键词'],
      ['IP-CIDR', 'IP 段'],
      ['DST-PORT', '目标端口'],
      ['GEOIP', 'GeoIP 国家']
    ], draftType, val => { draftType = val; });

    const valInput = document.createElement('input');
    valInput.placeholder = '匹配内容，如 openai.com 或 CN';
    valInput.setAttribute('aria-label', '分流规则匹配值');

    const targetSel = createInlineDropdown(allTargets.map(t => [t, t]), draftTarget, val => { draftTarget = val; });

    const addRuleBtn = element('button', '+ 插入前置规则', 'primary compact-btn');
    addRuleBtn.type = 'button';
    addRuleBtn.onclick = () => {
      const val = valInput.value.trim();
      if (!val || val.includes(',')) {
        message('请输入有效的匹配值（不可包含逗号）', true);
        return;
      }
      const line = (draftType === 'IP-CIDR' || draftType === 'IP-CIDR6')
        ? `${draftType},${val},${draftTarget},no-resolve`
        : `${draftType},${val},${draftTarget}`;
      profile.rules = [line, ...(profile.rules || []).filter(r => r !== line)];
      state.rulePage = 0;
      renderRuleEditor();
    };
    valInput.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addRuleBtn.click();
      }
    };
    builder.append(typeSel, valInput, targetSel, addRuleBtn);
    ruleSec.append(builder);

    const quickRow = element('div', null, 'rule-quick-recipes');
    quickRow.append(element('span', '常用场景包：', 'muted'));
    for (const pack of QUICK_RULE_RECIPES) {
      const qBtn = element('button', pack.label, 'quiet compact-btn');
      qBtn.type = 'button';
      qBtn.onclick = () => {
        const validAdditions = pack.rules.filter(line => {
          const parsed = parseRuleLineParts(line);
          return parsed && allTargets.includes(parsed.target);
        });
        const existingSet = new Set(profile.rules || []);
        const fresh = validAdditions.filter(r => !existingSet.has(r));
        profile.rules = [...fresh, ...(profile.rules || [])];
        invalidateParsedRules(profile);
        state.rulePage = 0;
        renderRuleEditor();
        message(fresh.length ? `已前置添加 ${fresh.length} 条规则` : '相关规则已存在');
      };
      quickRow.append(qBtn);
    }
    ruleSec.append(quickRow);
  }

  const filterRow = element('div', null, 'rules-filter-toolbar');
  const searchWrap = element('div', null, 'search-box compact');
  const searchIcon = element('span', null, 'search-icon');
  searchIcon.append(icons.createIcon('search'));
  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.placeholder = '搜索域名、关键词或规则类型…';
  searchInput.value = state.ruleSearch;
  let ruleSearchTimer = null;
  searchInput.oninput = e => {
    state.ruleSearch = e.target.value;
    state.rulePage = 0;
    if (ruleSearchTimer) clearTimeout(ruleSearchTimer);
    ruleSearchTimer = setTimeout(renderRuleRows, 100);
  };
  searchWrap.append(searchIcon, searchInput);

  const targetFilter = createInlineDropdown(
    [['', '全部目标组'], ...allTargets.map(t => [t, `目标：${t}`])],
    state.ruleTargetFilter,
    val => {
      state.ruleTargetFilter = val;
      state.rulePage = 0;
      renderRuleRows();
    }
  );

  const rawToggle = element('button', state.ruleRawMode ? '返回可视化列表' : '纯文本批量模式', 'quiet compact-btn');
  rawToggle.type = 'button';
  rawToggle.onclick = () => {
    state.ruleRawMode = !state.ruleRawMode;
    renderRuleEditor();
  };

  filterRow.append(searchWrap, targetFilter, rawToggle);
  ruleSec.append(filterRow);

  if (state.ruleRawMode) {
    const rulesArea = document.createElement('textarea');
    rulesArea.rows = 16;
    rulesArea.className = 'rules-raw-textarea';
    rulesArea.disabled = readonly;
    rulesArea.value = (profile.rules || []).join('\n');
    rulesArea.oninput = e => {
      profile.rules = e.target.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      invalidateParsedRules(profile);
    };
    ruleSec.append(rulesArea);
    pane.append(ruleSec);
    return;
  }

  const listWrap = element('div', null, 'rule-rows-list');
  const pagerWrap = element('div', null, 'pagination-wrap');
  ruleSec.append(listWrap, pagerWrap);
  pane.append(ruleSec);

  function renderRuleRows() {
    listWrap.replaceChildren();
    const q = state.ruleSearch.trim().toLowerCase();
    const tf = state.ruleTargetFilter;
    const allParsed = ensureParsedRules(profile);
    const matched = [];
    for (let i = 0; i < allParsed.length; i++) {
      const entry = allParsed[i];
      if (tf && entry.parsed?.target !== tf) continue;
      if (q && !entry.lower.includes(q)) continue;
      matched.push(entry);
    }

    const perPage = 36;
    const totalPages = Math.max(1, Math.ceil(matched.length / perPage));
    state.rulePage = Math.min(state.rulePage, totalPages - 1);

    if (!matched.length) {
      showEmpty(listWrap, '没有匹配的分流规则，可调整搜索词或新增规则。');
      pagerWrap.replaceChildren();
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of matched.slice(state.rulePage * perPage, (state.rulePage + 1) * perPage)) {
      const row = element('div', null, 'rule-item-row');
      const kindPill = element('span', item.parsed?.type || 'RULE', 'node-meta-chip rule-type-tag');
      const valText = element('span', item.parsed?.value || item.line, 'rule-item-val');
      valText.dataset.tip = item.line;

      row.append(kindPill, valText);

      if (!readonly && item.parsed && item.parsed.type !== 'MATCH') {
        const moveSel = createInlineDropdown(allTargets.map(t => [t, t]), item.parsed.target, nextTarget => {
          const updated = `${item.parsed.type},${item.parsed.value},${nextTarget}${item.parsed.hasNoResolve ? ',no-resolve' : ''}`;
          profile.rules[item.idx] = updated;
          invalidateParsedRules(profile);
          renderRuleRows();
        });
        const delRuleBtn = actionIcon('trash', '删除此规则', () => {
          profile.rules.splice(item.idx, 1);
          invalidateParsedRules(profile);
          renderRuleRows();
        }, false);
        row.append(moveSel, delRuleBtn);
      } else {
        row.append(element('span', item.parsed?.target || '', 'node-meta-chip rule-target-pill'));
      }
      frag.append(row);
    }
    listWrap.append(frag);

    pagination.renderPagination(pagerWrap, {
      current: state.rulePage + 1,
      total: totalPages,
      ariaLabel: '分流规则分页',
      onPageChange: target1Based => { state.rulePage = target1Based - 1; renderRuleRows(); }
    });
  }

  renderRuleRows();
}

function createInlineDropdown(options, value, onChange) {
  const wrap = element('div', null, 'custom-select-wrap compact-select');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'custom-select-trigger';
  const curOpt = options.find(([v]) => v === value) || options[0] || ['', ''];
  const lbl = element('span', curOpt[1]);
  btn.append(lbl, icons.createIcon('chevronDown'));
  const menu = document.createElement('div');
  menu.className = 'custom-select-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  for (const [val, text] of options) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'custom-select-option';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', String(val === value));
    item.textContent = text;
    item.onclick = () => {
      lbl.textContent = text;
      menu.hidden = true;
      onChange(val);
    };
    menu.append(item);
  }
  btn.onclick = event => {
    event.stopPropagation();
    const opening = menu.hidden;
    for (const other of document.querySelectorAll('.custom-select-menu')) other.hidden = true;
    menu.hidden = !opening;
  };
  wrap.append(btn, menu);
  return wrap;
}

/* ---------------- User Settings & Concurrency ---------------- */

const settingsModal = $('settings-modal');
let closeBehavior='ask';
let closeDialogOpen=false;
let activeSettingsTab='proxy';
let availableOAuthProviders = [];

function switchSettingsTab(tab) {
  const allowed = [...document.querySelectorAll('#settings-nav [data-settings-tab]')].filter(b => !b.hidden).map(b => b.dataset.settingsTab);
  const next = allowed.includes(tab) ? tab : (allowed[0] || 'profile');
  activeSettingsTab = next;
  for (const btn of document.querySelectorAll('#settings-nav [data-settings-tab]')) {
    const active = btn.dataset.settingsTab === next;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  for (const pane of document.querySelectorAll('.settings-pane[data-settings-pane]')) {
    pane.hidden = pane.dataset.settingsPane !== next;
  }
  if (next === 'update' && !api.isWeb) {
    if (!state.updateMirrorsProbed) void probeUpdateMirrors({ force: false });
    if (!state.updateInfo && !state.updateChecking) void checkForAppUpdate({ silent: true });
  }
}

const UPDATE_MIRROR_META = {
  auto: { name: '自动优选（服务端通道优先）', domain: '优先 Cloudflare CDN / 本站直连并自动择优' },
  site: { name: '本站服务端', domain: '服务端直连' },
  cloudflare: { name: 'Cloudflare CDN', domain: 'Cloudflare R2' },
  github: { name: 'GitHub 备用源', domain: 'github.com' },
  official: { name: 'GitHub 官方备用', domain: 'github.com' },
  ghfast: { name: 'GHFast 备用镜像', domain: 'ghfast.top' },
  'gh-proxy': { name: 'GH-Proxy 备用镜像', domain: 'gh-proxy.com' },
  'ghproxy-net': { name: 'GHProxy.net 备用镜像', domain: 'ghproxy.net' }
};
const UPDATE_PHASE_LABELS = {
  connecting: '正在连接更新源…',
  downloading: '正在下载新版本安装包…',
  verifying: '正在校验 SHA-256 与签名完整性…',
  installing: '正在准备替换并重启客户端…',
  restarting: '正在重启新版本…',
  complete: '更新已就绪'
};
let unlistenUpdateProgress = null;

function setAutoCheckUpdateState(enabled) {
  const on = Boolean(enabled);
  const btn = $('update-auto-check-toggle');
  const lbl = $('update-auto-check-label');
  if (btn) btn.setAttribute('aria-checked', String(on));
  if (lbl) lbl.textContent = on ? '已开启' : '已关闭';
}

function renderUpdateMirrorList(probing = false) {
  const list = $('update-mirror-list');
  if (!list) return;
  list.replaceChildren();
  if (probing) {
    const known = state.updateInfo?.sources?.length ? state.updateInfo.sources : [];
    if (!known.length) {
      list.append(element('p', '正在探测服务端下发的下载通道…', 'empty'));
      return;
    }
    for (const src of known) {
      const meta = UPDATE_MIRROR_META[src.id] || {};
      const row = element('div', null, 'mirror-card');
      const info = element('div', null, 'mirror-info');
      info.append(
        element('div', src.name || meta.name || src.id, 'mirror-title-line'),
        element('span', src.domain || meta.domain || src.id, 'mirror-domain')
      );
      const lat = element('div', null, 'mirror-latency');
      const spinning = element('span', null, 'is-probing');
      spinning.append(icons.createIcon('spinner'), element('span', '测速中…'));
      lat.append(spinning);
      row.append(info, lat);
      list.append(row);
    }
    return;
  }

  const bestObj = state.updateMirrors.find(m => m.firstByteMs !== null && m.firstByteMs !== undefined) || null;
  const bestId = bestObj?.id || null;
  if (!state.updateMirrors.length) {
    list.append(element('p', '暂无可用的服务端分发通道，可点击「重新测速」重试。', 'empty'));
    return;
  }
  const rows = [
    { id: 'auto', name: '自动优选', domain: '优先 Cloudflare CDN / 本站直连并自动择优', firstByteMs: bestId ? 0 : null, elapsedMs: null, isAuto: true },
    ...state.updateMirrors
  ];
  if (!state.selectedUpdateMirror) state.selectedUpdateMirror = 'auto';

  for (const m of rows) {
    const fallbackMeta = UPDATE_MIRROR_META[m.id] || {};
    const displayName = m.name || fallbackMeta.name || m.id;
    const displayDomain = m.domain || fallbackMeta.domain || m.id;
    const checked = state.selectedUpdateMirror === m.id;
    const isBest = !m.isAuto && m.id === bestId;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mirror-card';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(checked));
    btn.dataset.updateMirror = m.id;
    btn.disabled = state.updateInstalling;

    const info = element('div', null, 'mirror-info');
    const titleLine = element('div', null, 'mirror-title-line');
    titleLine.append(element('span', displayName));
    if (isBest) titleLine.append(element('span', '推荐 · 最快', 'status-pill is-ok'));
    info.append(titleLine, element('span', displayDomain, 'mirror-domain'));

    const lat = element('div', null, 'mirror-latency');
    if (m.isAuto) {
      const bestName = bestObj ? (bestObj.name || UPDATE_MIRROR_META[bestId]?.name || bestId) : '等待测速';
      lat.append(element('span', bestId ? `当前推荐 ${bestName}` : '自动选择', bestId ? 'state-pass' : 'muted'));
    } else if (m.firstByteMs !== null && m.firstByteMs !== undefined) {
      lat.append(element('span', `${m.elapsedMs ?? m.firstByteMs} ms`, 'state-pass'), element('small', '可达'));
    } else {
      lat.append(element('span', '超时 / 不可达', 'state-fail'));
    }

    btn.onclick = () => {
      if (state.updateInstalling) return;
      state.selectedUpdateMirror = m.id;
      renderUpdateMirrorList(false);
    };
    btn.append(info, lat);
    list.append(btn);
  }
}

async function probeUpdateMirrors({ force = false } = {}) {
  if (api.isWeb || state.updateInstalling) return;
  if (!force && state.updateMirrorsProbed && state.updateMirrors.length) {
    renderUpdateMirrorList(false);
    return;
  }
  const reprobeBtn = $('update-reprobe-btn');
  if (reprobeBtn) reprobeBtn.disabled = true;
  renderUpdateMirrorList(true);
  try {
    state.updateMirrors = await api.updateMirrors();
    state.updateMirrorsProbed = true;
    renderUpdateMirrorList(false);
  } catch {
    state.updateMirrors = [];
    renderUpdateMirrorList(false);
  } finally {
    if (reprobeBtn) reprobeBtn.disabled = false;
  }
}

function appendInlineMarkdown(parent, text) {
  const tokenRe = /(\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.append(strong);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      const em = document.createElement('em');
      em.textContent = tok.slice(1, -1);
      parent.append(em);
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'md-code';
      code.textContent = tok.slice(1, -1);
      parent.append(code);
    } else if (tok.startsWith('[') && m[2]) {
      const closeBracket = tok.indexOf('](');
      const label = tok.slice(1, closeBracket);
      let safeHref = '';
      try {
        const u = new URL(m[2]);
        if (u.protocol === 'https:' || u.protocol === 'http:') safeHref = u.toString();
      } catch {}
      if (safeHref) {
        const a = document.createElement('a');
        a.className = 'md-link';
        a.href = safeHref;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = label;
        parent.append(a);
      } else {
        parent.append(document.createTextNode(label));
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderMarkdownNotes(container, rawText) {
  if (!container) return;
  const cleaned = String(rawText || '').replace(/\r\n?/g, '\n').split('\n').filter(line => {
    const t = line.trim();
    if (/^SHA256:\s*[a-f0-9]{64}$/i.test(t)) return false;
    if (/^Primary-Asset:\s*/i.test(t)) return false;
    if (/^\*\*Full Changelog\*\*:/i.test(t)) return false;
    return true;
  });
  while (cleaned.length && (!cleaned[cleaned.length - 1].trim() || /^---+$/.test(cleaned[cleaned.length - 1].trim()))) {
    cleaned.pop();
  }
  const frag = document.createDocumentFragment();
  let listEl = null;
  let listTag = '';
  const flushList = () => {
    if (listEl) { frag.append(listEl); listEl = null; listTag = ''; }
  };
  for (const rawLine of cleaned) {
    const t = rawLine.trim();
    if (!t) { flushList(); continue; }
    if (/^---+$/.test(t)) {
      flushList();
      const hr = document.createElement('hr');
      hr.className = 'md-hr';
      frag.append(hr);
      continue;
    }
    const hMatch = t.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      flushList();
      const level = hMatch[1].length;
      const h = document.createElement(`h${level + 2}`);
      h.className = `md-h${level}`;
      appendInlineMarkdown(h, hMatch[2].trim());
      frag.append(h);
      continue;
    }
    const qMatch = t.match(/^>\s?(.*)$/);
    if (qMatch) {
      flushList();
      const bq = document.createElement('blockquote');
      bq.className = 'md-quote';
      appendInlineMarkdown(bq, qMatch[1]);
      frag.append(bq);
      continue;
    }
    const ulMatch = t.match(/^[-*]\s+(.+)$/);
    if (ulMatch) {
      if (listTag !== 'ul') {
        flushList();
        listEl = document.createElement('ul');
        listEl.className = 'md-list';
        listTag = 'ul';
      }
      const li = document.createElement('li');
      appendInlineMarkdown(li, ulMatch[1]);
      listEl.append(li);
      continue;
    }
    const olMatch = t.match(/^\d+\.\s+(.+)$/);
    if (olMatch) {
      if (listTag !== 'ol') {
        flushList();
        listEl = document.createElement('ol');
        listEl.className = 'md-list is-ordered';
        listTag = 'ol';
      }
      const li = document.createElement('li');
      appendInlineMarkdown(li, olMatch[1]);
      listEl.append(li);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    p.className = 'md-p';
    appendInlineMarkdown(p, t);
    frag.append(p);
  }
  flushList();
  container.replaceChildren(frag);
}

function renderUpdateReleaseState() {
  const pill = $('update-status-pill');
  const box = $('update-release-box');
  const navDot = $('settings-update-dot');
  const accDot = $('account-update-dot');
  const info = state.updateInfo;
  if (!pill || !box) return;

  if (!info) {
    pill.className = 'status-pill';
    pill.textContent = state.updateChecking ? '正在检查…' : '等待检查';
    box.hidden = true;
    if (navDot) navDot.hidden = true;
    if (accDot) accDot.hidden = true;
    return;
  }

  $('update-current-version').textContent = `v${info.currentVersion}`;
  if (info.hasUpdate) {
    pill.className = 'status-pill is-ok';
    pill.textContent = `发现新版本 v${info.latestVersion}`;
    box.hidden = false;
    $('update-release-title').textContent = info.releaseName || `MCII 节点共享 v${info.latestVersion}`;
    const sizeLabel = info.assetSize ? formatBytes(info.assetSize) : '';
    const srcLabel = UPDATE_MIRROR_META[info.sourceUsed]?.name || info.sourceUsed;
    const limitLabel = info.downloadLimitKbps > 0 && info.sourceUsed === 'site' ? `限速 ${info.downloadLimitKbps} KB/s` : '';
    $('update-release-meta').textContent = [sizeLabel, srcLabel, limitLabel].filter(Boolean).join(' · ');
    renderMarkdownNotes($('update-release-notes'), (info.notes || '包含体验改进与问题修复，推荐更新到最新版本。').trim());
    $('update-verify-hint').textContent = info.sha256 ? '已包含 SHA-256 完整性校验，下载后自动替换并重启' : '下载校验可执行文件签名头后自动替换并重启';
    $('update-install-btn').disabled = !info.assetUrl || state.updateInstalling;
    if (navDot) navDot.hidden = false;
    if (accDot) accDot.hidden = false;
  } else {
    pill.className = 'status-pill';
    pill.textContent = `已是最新 v${info.currentVersion}`;
    box.hidden = true;
    if (navDot) navDot.hidden = true;
    if (accDot) accDot.hidden = true;
  }
}

function pushUpdateAvailableToast(info) {
  if (!info?.hasUpdate) return;
  state.updateHasNotified = true;
  message(`发现新版本 v${info.latestVersion}`, false, {
    label: '立即更新',
    duration: 14000,
    onClick: async () => {
      await openSettingsModal('update');
      void startAppUpdateInstall();
    }
  });
}

async function checkForAppUpdate({ silent = false } = {}) {
  if (api.isWeb || state.updateChecking) return null;
  state.updateChecking = true;
  const checkBtn = $('update-check-btn');
  if (checkBtn) checkBtn.disabled = true;
  renderUpdateReleaseState();
  try {
    const info = await api.updateCheck();
    state.updateInfo = info;
    renderUpdateReleaseState();
    if (info.hasUpdate && (!silent || (!state.updateHasNotified && (!tourActive || tourLayer.hidden)))) {
      pushUpdateAvailableToast(info);
    } else if (!silent && !info.hasUpdate) {
      message(`当前已是最新版本 v${info.currentVersion}`);
    }
    return info;
  } catch (error) {
    if (!silent) message(errorMessage(error, '检查更新失败，可尝试切换镜像源'), true);
    return null;
  } finally {
    state.updateChecking = false;
    if (checkBtn) checkBtn.disabled = false;
    renderUpdateReleaseState();
  }
}

async function startAppUpdateInstall() {
  const info = state.updateInfo;
  if (api.isWeb || state.updateInstalling || !info?.hasUpdate || !info?.assetUrl) return;
  state.updateInstalling = true;
  renderUpdateMirrorList(false);
  renderUpdateReleaseState();

  const pBox = $('update-progress-box');
  const fill = $('update-progress-fill');
  const phaseEl = $('update-phase');
  const bytesEl = $('update-bytes');
  pBox.hidden = false;
  fill.classList.remove('is-error');
  fill.classList.add('is-indeterminate');
  fill.style.width = '';
  phaseEl.textContent = '正在准备下载新版本…';
  bytesEl.textContent = '0 B';

  if (unlistenUpdateProgress) { unlistenUpdateProgress(); unlistenUpdateProgress = null; }
  unlistenUpdateProgress = api.onUpdateProgress(evt => {
    phaseEl.textContent = UPDATE_PHASE_LABELS[evt.phase] || evt.phase;
    const received = Number(evt.received || 0);
    const total = Number(evt.total || 0);
    if (['verifying', 'installing', 'restarting', 'complete'].includes(evt.phase)) {
      fill.classList.remove('is-indeterminate');
      fill.style.width = '100%';
      bytesEl.textContent = total > 0 ? `${formatBytes(received)} / ${formatBytes(total)} (100%)` : formatBytes(received);
    } else if (total > 0) {
      fill.classList.remove('is-indeterminate');
      const pct = Math.min(100, Math.round((received / total) * 100));
      fill.style.width = `${pct}%`;
      bytesEl.textContent = `${formatBytes(received)} / ${formatBytes(total)} (${pct}%)`;
    } else {
      fill.classList.add('is-indeterminate');
      fill.style.width = '';
      bytesEl.textContent = `已下载 ${formatBytes(received)}`;
    }
  });

  try {
    const mirror = state.selectedUpdateMirror || state.settings.updateSource || 'auto';
    const res = await api.updateInstall({
      assetUrl: info.assetUrl,
      assetName: info.assetName || `MCII-windows-${info.latestVersion}.exe`,
      mirror,
      sha256: info.sha256 || null,
      speedLimitKbps: info.sourceUsed === 'site' ? (info.downloadLimitKbps || null) : null
    });
    phaseEl.textContent = res.restarted ? '更新已应用，正在重启…' : '新版本已完成下载校验并暂存';
    message(res.restarted ? '更新安装完成，正在自动重启…' : `新版本已通过 ${UPDATE_MIRROR_META[res.mirror]?.name || res.mirror} 校验就绪`);
  } catch (error) {
    fill.classList.remove('is-indeterminate');
    fill.classList.add('is-error');
    if (!fill.style.width || fill.style.width === '0%') fill.style.width = '100%';
    const errText = errorMessage(error, '下载失败，请稍后重试');
    phaseEl.textContent = '更新失败';
    bytesEl.textContent = errText;
    message(errText, true);
  } finally {
    if (unlistenUpdateProgress) { unlistenUpdateProgress(); unlistenUpdateProgress = null; }
    state.updateInstalling = false;
    renderUpdateMirrorList(false);
    renderUpdateReleaseState();
  }
}

function setSettingsOutboundMode(mode) {
  const clean = ['rule', 'global', 'direct'].includes(mode) ? mode : 'rule';
  for (const btn of $('settings-outbound-mode').querySelectorAll('[data-settings-mode]')) {
    const active = btn.dataset.settingsMode === clean;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
}

function syncSettingsThemeButtons() {
  const cur = document.documentElement.dataset.themeSetting || 'system';
  for (const btn of $('settings-theme-seg').querySelectorAll('[data-settings-theme]')) {
    const active = btn.dataset.settingsTheme === cur;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-checked', String(active));
  }
}

function refreshSettingsProfileSection() {
  const user = state.user;
  if (!user) return;
  const preview = avatarBadge(user.display_name, user.id, user.avatar);
  preview.id = 'settings-avatar-preview';
  preview.classList.add('avatar-lg');
  $('settings-avatar-preview').replaceWith(preview);
  $('settings-display-name').value = user.display_name || '';
  $('settings-email').value = user.email || '';
  $('settings-acc-username').textContent = user.username || '—';
  $('settings-acc-display').textContent = user.display_name || '—';
  const idCode = $('settings-user-id-value');
  if (idCode) idCode.textContent = user.id ? `#${user.id}` : '#—';
  const emailBadge = $('settings-email-badge');
  if (emailBadge) {
    if (user.email) {
      emailBadge.hidden = false;
      emailBadge.textContent = user.emailVerified ? '已验证' : '未验证';
      emailBadge.className = `status-pill ${user.emailVerified ? 'is-ok' : 'is-warn'}`;
    } else {
      emailBadge.hidden = true;
    }
  }
  $('settings-acc-email').textContent = user.email ? `${user.email}${user.emailVerified ? '（已验证）' : '（未验证）'}` : '未绑定';
  const verifyRow = $('settings-email-verify-row');
  if (verifyRow) verifyRow.hidden = !state.authOptions?.emailEnabled;
  const hasPwd = user.hasPassword !== false;
  $('settings-pwd-title').textContent = hasPwd ? '修改登录密码' : '设置登录密码';
  $('settings-pwd-hint').textContent = hasPwd
    ? '修改密码后将自动退出其他设备登录会话。'
    : '你当前通过第三方登录或迁移免密登录，设置密码后可直接用账号密码登录，也便于解绑第三方平台。';
  $('settings-current-pwd-wrap').hidden = !hasPwd;
  $('settings-current-pwd').required = hasPwd;
  refreshOAuthLinkUI();
}

const unbindArmState = new Map();
function resetUnbindArm(provider) {
  const prev = unbindArmState.get(provider);
  if (prev?.timer) clearTimeout(prev.timer);
  unbindArmState.delete(provider);
  const btn = document.querySelector(`#oauth-link [data-oauth-unbind="${provider}"]`);
  if (btn) {
    btn.classList.remove('is-confirming');
    btn.textContent = '解绑';
  }
}

function refreshOAuthLinkUI() {
  const identities = new Set(state.user?.identities || []);
  for (const provider of ['github', 'linuxdo']) {
    const enabled = availableOAuthProviders.includes(provider);
    const linked = identities.has(provider);
    const statusEl = $('oauth-status-' + provider);
    const btn = document.querySelector(`#oauth-link [data-oauth-provider="${provider}"]`);
    const unbindBtn = document.querySelector(`#oauth-link [data-oauth-unbind="${provider}"]`);
    if (statusEl) {
      statusEl.textContent = linked ? '已绑定此平台账号' : (enabled ? '未绑定，可立即授权绑定' : '未启用（需管理员在网页后台配置）');
      statusEl.classList.toggle('is-linked', linked);
    }
    if (btn) {
      btn.hidden = linked;
      btn.disabled = linked || !enabled;
      btn.textContent = enabled ? `绑定 ${provider === 'github' ? 'GitHub' : 'LINUX DO'}` : '后台未配置';
    }
    if (unbindBtn) {
      unbindBtn.hidden = !linked;
      if (!linked) resetUnbindArm(provider);
    }
  }
}

async function requestWindowClose() {
  if (closeDialogOpen) return;
  closeDialogOpen=true;
  try {
    const settings=await api.settings();
    const behavior=settings.closeBehavior || 'ask';
    if (behavior!=='ask') return await api.windowAction(behavior);

    const wrap = element('div', null, 'close-prompt-card');
    const hero = element('div', null, 'close-prompt-hero');
    const badge = element('span', null, 'close-prompt-badge');
    badge.append(icons.createIcon('shield'));
    const copy = element('div', null, 'close-prompt-copy');
    copy.append(
      element('strong', '选择关闭窗口后的行为'),
      element('p', '最小化到系统托盘后，代理服务与后台遥测将继续运行；也可以直接完全退出客户端。', 'muted')
    );
    hero.append(badge, copy);

    const remember = element('label', null, 'custom-check-row close-prompt-remember');
    const check = element('input', null, 'custom-check-input');
    check.type = 'checkbox';
    const mark = element('span', null, 'custom-check-box');
    mark.setAttribute('aria-hidden', 'true');
    mark.append(icons.createIcon('check'));
    remember.append(check, mark, element('span', '不再提示，下次按此选择执行'));
    wrap.append(hero, remember);

    const choice = await openModal({
      title: '关闭 MCII',
      bodyNodes: [wrap],
      buttons: [
        { label: '取消', value: false },
        { label: '退出程序', cls: 'danger-soft', value: 'exit' },
        { label: '最小化到托盘', cls: 'primary', value: 'tray' }
      ]
    });
    if (!choice) return;
    if (check.checked) state.settings=await api.setSettings({...settings,closeBehavior:choice});
    await api.windowAction(choice);
  } finally { closeDialogOpen=false; }
}

async function loadUserSettings() {
  try {
    state.settings = await api.settings();
  } catch {
    state.settings = { testConcurrency: 32, mixedPort: 17890, outboundMode: 'rule', closeBehavior:'ask' };
  }
  $('account-concurrency-hint').textContent = api.isWeb ? '网页工作台' : `并发 ${state.settings.testConcurrency}`;
}

function syncConcurrencyPresets(val) {
  for (const btn of $('settings-concurrency-presets').querySelectorAll('[data-concurrency]')) {
    const active=Number(btn.dataset.concurrency)===Number(val);
    btn.classList.toggle('is-active',active);
    btn.setAttribute('aria-pressed',String(active));
  }
  $('concurrency-minus').disabled=Number(val)<=4 && val!=='';
  $('concurrency-plus').disabled=Number(val)>=64;
}

function setCloseBehavior(value) {
  closeBehavior=value;
  for (const button of $('settings-close-behavior').querySelectorAll('[data-close-behavior]')) {
    const selected=button.dataset.closeBehavior===value;
    button.setAttribute('aria-checked',String(selected));
    button.classList.toggle('is-active',selected);
  }
}

async function refreshAvailableOAuth() {
  if (!api.oauthProviders) return;
  try {
    const { providers } = await api.oauthProviders();
    availableOAuthProviders = Array.isArray(providers) ? providers : [];
    for (const button of $('oauth-login').querySelectorAll('[data-oauth-provider]')) {
      button.hidden = !availableOAuthProviders.includes(button.dataset.oauthProvider);
    }
    $('oauth-login').hidden = !availableOAuthProviders.length;
    refreshOAuthLinkUI();
  } catch (error) {
    console.debug('无法获取登录方式', error);
  }
}

async function openSettingsModal(initialTab = 'proxy') {
  hideTooltip();
  await loadUserSettings();
  await refreshAuthOptions();
  refreshSettingsProfileSection();
  void refreshAvailableOAuth();

  const proxyNavBtn = document.querySelector('#settings-nav [data-settings-tab="proxy"]');
  if (proxyNavBtn) proxyNavBtn.hidden = api.isWeb;
  const updateNavBtn = document.querySelector('#settings-nav [data-settings-tab="update"]');
  if (updateNavBtn) updateNavBtn.hidden = api.isWeb;
  $('settings-close-block').hidden = api.isWeb;
  if ($('settings-cache-block')) $('settings-cache-block').hidden = api.isWeb;
  $('settings-save-btn').hidden = api.isWeb;

  $('settings-concurrency').value = String(state.settings.testConcurrency || 32);
  $('settings-mixed-port').value = String(state.settings.mixedPort ?? 17890);
  const repoInput = $('settings-update-repo');
  if (repoInput) repoInput.value = state.settings.updateRepo || 'LectWolf/MciiNodeHub';
  state.selectedUpdateMirror = state.settings.updateSource || 'auto';
  setAutoCheckUpdateState(state.settings.autoCheckUpdate !== false);
  if (!api.isWeb && api.appVersion) {
    try { $('update-current-version').textContent = `v${await api.appVersion()}`; } catch {}
  }
  renderUpdateMirrorList(false);
  renderUpdateReleaseState();
  setCloseBehavior(state.settings.closeBehavior || 'ask');
  setSettingsOutboundMode(state.proxy.mode || state.settings.outboundMode || 'rule');
  syncConcurrencyPresets($('settings-concurrency').value);
  syncSettingsThemeButtons();
  switchSettingsTab(api.isWeb && (initialTab === 'proxy' || initialTab === 'update') ? 'profile' : initialTab);
  window.mciiAllNodes?.onOpenSettings?.();
  settingsModal.hidden = false;
  if (activeSettingsTab === 'proxy') $('settings-concurrency').focus();
  else if (activeSettingsTab === 'profile') $('settings-display-name').focus();
}

function closeSettingsModal() {
  settingsModal.hidden = true;
}

async function uploadProcessedAvatarFile(file) {
  if (!file?.type?.startsWith('image/') || file.size > 5 * 1024 * 1024) {
    message('请选择不超过 5 MB 的图片文件', true);
    return;
  }
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const side = Math.min(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 64, 64);
    bitmap.close();
    const encoded = canvas.toDataURL('image/webp', 0.72);
    if (!encoded.startsWith('data:image/webp;base64,') || encoded.length > 8192) {
      throw new Error('图片体积过大，请换一张再试');
    }
    const { avatar } = await api.setAvatar(encoded);
    state.user.avatar = avatar;
    fillAccountAvatar(state.user);
    refreshSettingsProfileSection();
    for (const card of state.cards) if (String(card.owner_id) === String(state.user.id)) card.provider_avatar = avatar;
    if (state.tab === 'discover') drawCards();
    message('已更换头像');
  } catch (error) {
    message(errorMessage(error, '无法处理图片'), true);
  }
}

for (const navBtn of document.querySelectorAll('#settings-nav [data-settings-tab]')) {
  navBtn.onclick = () => switchSettingsTab(navBtn.dataset.settingsTab);
}

const settingsAvatarZone = $('settings-avatar-zone');
const settingsAvatarInput = $('settings-avatar-input');
$('settings-avatar-pick').onclick = () => settingsAvatarInput.click();
settingsAvatarInput.onchange = () => {
  const file = settingsAvatarInput.files?.[0];
  settingsAvatarInput.value = '';
  if (file) void uploadProcessedAvatarFile(file);
};
$('settings-avatar-clear').onclick = async () => {
  try {
    const { avatar } = await api.setAvatar(null);
    state.user.avatar = avatar;
    fillAccountAvatar(state.user);
    refreshSettingsProfileSection();
    for (const card of state.cards) if (String(card.owner_id) === String(state.user.id)) card.provider_avatar = avatar;
    if (state.tab === 'discover') drawCards();
    message('已恢复默认头像');
  } catch (error) {
    message(errorMessage(error, '恢复默认头像失败'), true);
  }
};
settingsAvatarZone.addEventListener('paste', event => {
  const file = [...(event.clipboardData?.items || [])].find(item => item.kind === 'file')?.getAsFile();
  if (file) { event.preventDefault(); void uploadProcessedAvatarFile(file); }
});
settingsAvatarZone.addEventListener('dragover', event => event.preventDefault());
settingsAvatarZone.addEventListener('drop', event => {
  event.preventDefault();
  const file = event.dataTransfer?.files?.[0];
  if (file) void uploadProcessedAvatarFile(file);
});

$('settings-profile-form').onsubmit = async event => {
  event.preventDefault();
  const saveBtn = $('settings-profile-save');
  if (saveBtn.disabled) return;
  saveBtn.disabled = true;
  try {
    const displayName = $('settings-display-name').value.trim();
    const email = $('settings-email').value.trim();
    if (!displayName) throw new Error('用户显示名不能为空');
    const payload = { displayName };
    if (!state.authOptions?.emailEnabled) payload.email = email || null;
    const updated = await api.updateProfile(payload);
    state.user = { ...state.user, ...updated };
    $('account').textContent = state.user.display_name;
    $('account-menu-name').textContent = state.user.display_name;
    fillAccountAvatar(state.user);
    refreshSettingsProfileSection();
    for (const card of state.cards) if (String(card.owner_id) === String(state.user.id)) card.provider = state.user.display_name;
    if (state.tab === 'discover') drawCards();
    message('个人资料已保存');
  } catch (error) {
    message(errorMessage(error, '保存个人资料失败'), true);
  } finally {
    saveBtn.disabled = false;
  }
};

function startCodeCooldown(btn, seconds = 60, defaultLabel = '发送验证码') {
  let left = Number(seconds) || 60;
  btn.disabled = true;
  btn.textContent = `${left}s`;
  const timer = setInterval(() => {
    if (!btn.isConnected || --left <= 0) {
      clearInterval(timer);
      btn.disabled = false;
      btn.textContent = defaultLabel;
      return;
    }
    btn.textContent = `${left}s`;
  }, 1000);
}

$('settings-email-send-code').onclick = async () => {
  const email = $('settings-email').value.trim();
  if (!email) { message('请先输入要绑定的邮箱地址', true); return; }
  const btn = $('settings-email-send-code');
  btn.disabled = true;
  try {
    const res = await api.sendBindEmailCode({ email });
    startCodeCooldown(btn, res?.cooldown || 60);
    message('验证码已发送到邮箱，请注意查收');
  } catch (error) {
    btn.disabled = false;
    message(errorMessage(error, '发送验证码失败'), true);
  }
};

$('settings-email-verify-btn').onclick = async () => {
  const email = $('settings-email').value.trim();
  const code = $('settings-email-code').value.trim();
  if (!email || !/^\d{6}$/.test(code)) { message('请输入邮箱与 6 位数字验证码', true); return; }
  const btn = $('settings-email-verify-btn');
  btn.disabled = true;
  try {
    const updated = await api.bindEmail({ email, code });
    state.user = { ...state.user, ...updated };
    $('settings-email-code').value = '';
    refreshSettingsProfileSection();
    message('邮箱已验证并绑定');
  } catch (error) {
    message(errorMessage(error, '邮箱验证失败'), true);
  } finally { btn.disabled = false; }
};

$('settings-password-form').onsubmit = async event => {
  event.preventDefault();
  const btn = $('settings-pwd-save');
  if (btn.disabled) return;
  const currentPassword = $('settings-current-pwd').value;
  const newPassword = $('settings-new-pwd').value;
  const confirmPassword = $('settings-confirm-pwd').value;
  if (newPassword !== confirmPassword) { message('两次输入的新密码不一致', true); return; }
  btn.disabled = true;
  try {
    const res = await api.changePassword({ currentPassword, newPassword });
    if (res?.user) state.user = { ...state.user, ...res.user };
    $('settings-password-form').reset();
    refreshSettingsProfileSection();
    message('登录密码已更新');
  } catch (error) {
    message(errorMessage(error, '修改密码失败'), true);
  } finally { btn.disabled = false; }
};

for (const unbindBtn of document.querySelectorAll('#oauth-link [data-oauth-unbind]')) {
  unbindBtn.onclick = async () => {
    const provider = unbindBtn.dataset.oauthUnbind;
    if (!unbindArmState.has(provider)) {
      const timer = setTimeout(() => resetUnbindArm(provider), 4000);
      unbindArmState.set(provider, { timer });
      unbindBtn.classList.add('is-confirming');
      unbindBtn.textContent = '确认解绑？';
      return;
    }
    resetUnbindArm(provider);
    unbindBtn.disabled = true;
    try {
      const updated = await api.unbindOAuth(provider);
      state.user = { ...state.user, ...updated };
      refreshSettingsProfileSection();
      message(`已解绑 ${provider === 'github' ? 'GitHub' : 'LINUX DO'}`);
    } catch (error) {
      message(errorMessage(error, '解绑失败'), true);
    } finally { unbindBtn.disabled = false; }
  };
}

for (const btn of $('settings-outbound-mode').querySelectorAll('[data-settings-mode]')) {
  btn.onclick = () => setSettingsOutboundMode(btn.dataset.settingsMode);
}
for (const btn of $('settings-theme-seg').querySelectorAll('[data-settings-theme]')) {
  btn.onclick = async () => {
    try {
      showAppearance(await api.setAppearance(btn.dataset.settingsTheme));
      syncSettingsThemeButtons();
    } catch (error) {
      message(errorMessage(error, '切换外观失败'), true);
    }
  };
}
$('settings-clear-cache-btn').onclick = () => {
  state.results.clear();
  state.proxyOfflineDelays.clear();
  autoTestedProxyKey = '';
  if (state.user) flushUserTestCache(state.user.id);
  if (state.tab === 'details' && state.detail) drawDetailsNodes();
  if (state.tab === 'proxy-groups') renderProxyGroups();
  if (state.subDetail) renderSubscriptionDetail();
  if (state.tab === 'compose') drawComposeNodesTable();
  void window.mciiAllNodes?.onClearCache?.();
  message('已清空本机测速缓存');
};

let apiOrigin = '';
function resolveAvatarSrc(source) {
  if (typeof source !== 'string' || !source) return '';
  if (/^data:image\/(?:webp|png|jpeg|gif);base64,[A-Za-z0-9+/=]+$/.test(source)) return source;
  if (/^\/api\/avatars\/[1-9]\d*(?:\?v=\d+)?$/.test(source)) return `${apiOrigin}${source}`;
  return '';
}

function avatarImage(source, fallbackEl) {
  const image=element('img');
  image.alt='';
  image.draggable=false;
  image.decoding='async';
  image.src=source;
  image.onerror=()=>{
    if (fallbackEl && image.parentNode) {
      image.parentNode.replaceChildren(document.createTextNode(fallbackEl));
    } else {
      image.remove();
    }
  };
  return image;
}

function fillAccountAvatar(user) {
  $('account-avatar').replaceWith(Object.assign(avatarBadge(user.display_name,user.id,user.avatar),{id:'account-avatar'}));
}

const accountMenu=$('account-menu');
let logoutArmed = false;
let logoutArmTimer = null;
function resetLogoutConfirm() {
  logoutArmed = false;
  if (logoutArmTimer) { clearTimeout(logoutArmTimer); logoutArmTimer = null; }
  const btn = $('logout');
  if (!btn) return;
  btn.classList.remove('is-confirming');
  const iconSlot = $('logout-icon');
  if (iconSlot) iconSlot.replaceChildren(icons.createIcon('back'));
  const labelEl = $('logout-label');
  if (labelEl) labelEl.textContent = '退出登录';
}
function toggleAccountMenu(open,focus=false) {
  if (!open) resetLogoutConfirm();
  accountMenu.hidden=!open;
  $('account-card-btn').setAttribute('aria-expanded',String(open));
  if (focus) (open ? accountMenu.querySelector('button:not([hidden])') : $('account-card-btn'))?.focus();
}
$('account-card-btn').onclick=()=>toggleAccountMenu(accountMenu.hidden,true);
$('account-settings').hidden=false;
$('account-settings').onclick=()=>{toggleAccountMenu(false);void openSettingsModal(api.isWeb ? 'profile' : 'proxy');};
$('account-tour').onclick=()=>{toggleAccountMenu(false);startTour({ manual: true });};
$('account-theme').onclick=async()=>{
  const themes=['system','light','dark'];
  const next=themes[(themes.indexOf(document.documentElement.dataset.theme)+1)%themes.length];
  try { showAppearance(await api.setAppearance(next)); }
  catch(error) { showChromeError(error); }
};
document.addEventListener('pointerdown',event=>{
  if (!event.target.closest('.account')) toggleAccountMenu(false);
});

$('settings-modal-close').onclick = closeSettingsModal;
settingsModal.addEventListener('pointerdown', event => {
  if (event.target === settingsModal) closeSettingsModal();
});
$('settings-concurrency-presets').onclick = event => {
  const btn = event.target.closest('[data-concurrency]');
  if (!btn) return;
  $('settings-concurrency').value = btn.dataset.concurrency;
  syncConcurrencyPresets(btn.dataset.concurrency);
};
$('settings-concurrency').oninput = e => syncConcurrencyPresets(e.target.value);
for (const [id,step] of [['concurrency-minus',-1],['concurrency-plus',1]]) $(id).onclick=()=>{
  const input=$('settings-concurrency');
  input.value=String(Math.max(4,Math.min(64,(Number(input.value)||24)+step)));
  syncConcurrencyPresets(input.value);
};
$('settings-close-behavior').onclick=event=>{
  const control=event.target.closest('[data-close-behavior]');
  if (control) setCloseBehavior(control.dataset.closeBehavior);
};
$('update-check-btn').onclick = () => void checkForAppUpdate({ silent: false });
$('update-reprobe-btn').onclick = () => void probeUpdateMirrors({ force: true });
$('update-install-btn').onclick = () => void startAppUpdateInstall();
$('update-auto-check-toggle').onclick = () => {
  const cur = $('update-auto-check-toggle').getAttribute('aria-checked') === 'true';
  setAutoCheckUpdateState(!cur);
};

$('settings-save-btn').onclick = () => perform(async () => {
  const conc = Number($('settings-concurrency').value);
  const port = Number($('settings-mixed-port').value.trim() || '0');
  if (!Number.isInteger(conc) || conc < 4 || conc > 64) throw new Error('测速并发数须为 4–64 的整数');
  if (!Number.isInteger(port) || port < 0 || (port > 0 && port < 1024) || port > 65535) throw new Error('混合代理端口须填 0 或 1024–65535 的整数');
  const activeModeBtn = $('settings-outbound-mode').querySelector('[data-settings-mode].is-active');
  const desiredMode = activeModeBtn?.dataset.settingsMode || state.settings.outboundMode || 'rule';
  const updateRepo = $('settings-update-repo')?.value.trim() || state.settings.updateRepo || 'MCII-Official/MciiNodeHub';
  const autoCheckUpdate = $('update-auto-check-toggle').getAttribute('aria-checked') === 'true';
  state.settings = await api.setSettings({
    testConcurrency: conc,
    mixedPort: port,
    closeBehavior,
    outboundMode: desiredMode,
    updateSource: state.selectedUpdateMirror || 'auto',
    updateRepo,
    autoCheckUpdate
  });
  if (desiredMode !== state.proxy.mode && !api.isWeb) {
    await api.proxySetMode(desiredMode).catch(() => {});
  }
  $('account-concurrency-hint').textContent = `并发 ${state.settings.testConcurrency}`;
  closeSettingsModal();
  await refreshProxyStatus(true);
  message('客户端设置已保存');
});

/* ---------------- Mihomo Proxy Runtime, System Proxy, TUN & Telemetry ---------------- */

const formatRate = bps => `${formatBytes(bps)}/s`;


const trafficRates = { up: [], down: [], last: 0 };
const trafficPeak = { up: 0, down: 0 };
const trafficSvgCache = new WeakMap();

function drawTrafficChart(target, samples) {
  let refs = trafficSvgCache.get(target);
  if (!refs) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 180 36');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('traffic-chart');
    const area = document.createElementNS(ns, 'polygon');
    const line = document.createElementNS(ns, 'polyline');
    svg.append(area, line);
    target.replaceChildren(svg);
    refs = { area, line, prev: '' };
    trafficSvgCache.set(target, refs);
  }
  const peak = Math.max(1, ...samples);
  const padded = [...Array(Math.max(0, 40 - samples.length)).fill(0), ...samples];
  const points = padded.map((sample, i) => (i * 180 / 39).toFixed(1) + ',' + (35 - 32 * sample / peak).toFixed(1)).join(' ');
  if (points !== refs.prev) {
    refs.prev = points;
    refs.area.setAttribute('points', '0,36 ' + points + ' 180,36');
    refs.line.setAttribute('points', points);
  }
}

const networkLabels={hosting:'机房',mobile:'移动',business:'商业',residential:'住宅'};

function nodeIpQuality(local,shared) {
  if (!local?.exitCountry || !shared?.country || local.exitCountry===shared.country) {
    return local?.ipQuality?.qualityScore==null && shared?.quality?.qualityScore!=null
      ? shared.quality : local?.ipQuality ?? shared?.quality;
  }
  return local.ipQuality;
}

function renderQualityBadges(quality) {
  const group=element('span',null,'ip-quality-chips');
  const network=quality && Object.hasOwn(networkLabels,quality.network) ? networkLabels[quality.network] : null;
  if (network) {
    const badge=element('span',network,'quality-chip');
    badge.dataset.tip='出口网络类型：'+network;
    badge.tabIndex=0;
    group.append(badge);
  }
  const score=quality?.qualityScore;
  const measured=Number.isInteger(score) && score>=0 && score<=100;
  const level=measured && (score>=80 ? 'good' : score>=50 ? 'fair' : 'poor');
  const grade=level ? {good:'优',fair:'普通',poor:'风险'}[level] : '待评估';
  const badge=element('span','质量 '+grade,'quality-chip');
  if (level) {
    badge.dataset.grade=level;
    badge.prepend(icons.createIcon('shield'));
  }
  badge.dataset.tip=measured ? '出口 IP 质量 · '+score+'/100' : '暂无足够的出口质量数据，测速后更新';
  badge.tabIndex=0;
  group.append(badge);
  return group;
}

function proxyTestTarget(st) {
  if (!st.running || !st.activeNode) return null;
  const candidates=[];
  for (const source of state.compose.sources.values()) {
    for (const entry of source.selectedEntries) {
      if (entry.status==='available' && entry.name===st.activeNode && entry.config) {
        candidates.push({source,node:{id:entry.id,config:entry.config}});
      }
    }
  }
  if (candidates.length===1) return candidates[0];
  const tracked=state.proxyTestSources.flatMap(source=>source.nodes.filter(node=>node.name===st.activeNode).map(node=>({source,node})));
  return tracked.length===1 ? tracked[0] : null;
}

$('proxy-egress-test').onclick=()=>perform(async()=>{
  const selected=proxyTestTarget(state.proxy);
  if (!selected) return;
  let {node,source}=selected;
  if (!node.config) {
    const packet=await api.pull(source.id,null,false);
    const live=packet.nodes?.find(entry=>entry.id===node.id);
    if (!live || packet.version!==source.version) throw new Error('来源已经变化，请刷新组合后重试');
    node=live;
  }
  const [result]=await api.test([node],'usage',true);
  if (!result) throw new Error('没有收到测速结果');
  saveNodeTestResult(node.id, result, node.config?.name || st.activeNode);
  enqueueReportTests([{id:source.id,version:source.version,ids:[node.id]}], detailsReportPayloadResults([result]));
  renderProxyStatus(state.proxy, true);
  testingMessage([result],true);
});

const proxyDomCache = {
  runState: '',
  mode: null,
  egressKey: null
};

function renderProxyStatus(st, forceDom = false) {
  if (!st || typeof st !== 'object') return;
  const wasRunning = state.proxy.running;
  state.proxy = st;

  const badge = $('proxy-nav-badge');
  badge.hidden = !st.running;
  if (st.running && badge.textContent !== '运行中') badge.textContent = '运行中';

  const mini = $('sidebar-proxy-mini');
  mini.hidden = !st.running;
  if (st.running) {
    $('sidebar-proxy-text').textContent = `↑ ${formatRate(st.upRate || 0)} ↓ ${formatRate(st.downRate || 0)}`;
  }

  if (!st.running) {
    trafficRates.up.length = 0;
    trafficRates.down.length = 0;
    trafficPeak.up = trafficPeak.down = 0;
  } else if (performance.now() - trafficRates.last > 1000) {
    trafficRates.last = performance.now();
    for (const [key, rate] of [['up', st.upRate], ['down', st.downRate]]) {
      const val = Math.max(0, Number(rate) || 0);
      trafficPeak[key] = Math.max(trafficPeak[key], val);
      trafficRates[key].push(val);
      if (trafficRates[key].length > 40) trafficRates[key].shift();
    }
  }

  if (wasRunning && !st.running) {
    if (state.tab === 'proxy-groups') void refreshProxyGroups();
  } else if (!wasRunning && st.running && state.tab === 'proxy-groups') {
    void refreshProxyGroups();
  }

  if (!forceDom && (state.tab !== 'proxy' || document.hidden)) {
    return;
  }

  const pill = $('proxy-status-pill');
  const nextRunState = st.running ? 'running' : st.paused ? 'paused' : 'stopped';
  if (forceDom || proxyDomCache.runState !== nextRunState) {
    proxyDomCache.runState = nextRunState;
    pill.textContent = st.running ? '运行中' : st.paused ? '已暂停' : '未启动';
    pill.className = `status-pill ${st.running ? 'is-ok' : ''}`;
    const toggleBtn = $('proxy-toggle-run');
    toggleBtn.replaceChildren(
      icons.createIcon(st.running ? 'pause' : 'play'),
      element('span', st.running ? '暂停代理' : st.paused ? '恢复代理' : '启动代理')
    );
    toggleBtn.className = 'primary proxy-power';
    $('proxy-sys-toggle').disabled = $('proxy-tun-toggle').disabled = !st.running || api.isWeb;
  }

  const duration = Number(st.uptimeSeconds) || 0;
  $('proxy-uptime').textContent = '运行 ' + [Math.floor(duration / 3600), Math.floor(duration / 60) % 60, duration % 60].map(n => String(n).padStart(2, '0')).join(':');
  const activeSubObj = state.subscriptions.find(s => s.id === state.activeSubscriptionId);
  $('proxy-config-title').textContent = st.activeTitle || activeSubObj?.title || '选择组合配置';

  $('proxy-up-rate').textContent = formatRate(st.upRate || 0);
  $('proxy-up-total').textContent = `累计 ${formatBytes(st.upTotal || 0)}`;
  $('proxy-down-rate').textContent = formatRate(st.downRate || 0);
  $('proxy-down-total').textContent = `累计 ${formatBytes(st.downTotal || 0)}`;
  $('proxy-up-peak').textContent = '峰值 ' + formatRate(trafficPeak.up);
  $('proxy-down-peak').textContent = '峰值 ' + formatRate(trafficPeak.down);

  drawTrafficChart($('proxy-up-chart'), trafficRates.up);
  drawTrafficChart($('proxy-down-chart'), trafficRates.down);

  $('proxy-conn-count').textContent = `${st.connections || 0} 个连接`;
  $('proxy-active-meta').textContent = st.activeTitle
    ? (st.activeNode || st.activeTitle)
    : (activeSubObj ? `${activeSubObj.title}（未启动）` : '等待从工作台或已保存订阅启动');

  const active = proxyTestTarget(st);
  const tested = active && state.results.get(active.node.id);
  $('proxy-egress-test').disabled = api.isWeb || !active;
  const nextEgressKey = `${st.running}|${Boolean(active)}|${tested?.exitCountry || ''}|${tested?.outcome || ''}|${tested?.ipQuality?.qualityScore ?? ''}`;
  if (forceDom || proxyDomCache.egressKey !== nextEgressKey) {
    proxyDomCache.egressKey = nextEgressKey;
    const egressMeta = $('proxy-egress-meta');
    egressMeta.textContent = !st.running ? '启动代理后可测试当前节点' : !active ? '等待识别到组合内的当前节点' :
      (tested?.exitCountry ? flags.countryLabel(tested.exitCountry) : '已识别当前节点');
    if (active && tested?.outcome === 'pass') egressMeta.append(renderQualityBadges(tested.ipQuality));
  }

  const modeVal = st.mode || 'rule';
  if (forceDom || proxyDomCache.mode !== modeVal) {
    proxyDomCache.mode = modeVal;
    for (const btn of $('proxy-mode-seg').querySelectorAll('[data-proxy-mode]')) {
      const isMode = btn.dataset.proxyMode === modeVal;
      btn.classList.toggle('is-active', isMode);
      btn.setAttribute('aria-checked', String(isMode));
    }
  }

  const sysStr = String(Boolean(st.systemProxy));
  $('proxy-sys-toggle').setAttribute('aria-checked', sysStr);
  $('proxy-sys-desc').textContent = st.systemProxy
    ? `已启用 (127.0.0.1:${st.mixedPort})`
    : st.running || st.mixedPort ? `关闭 · 端口 ${st.mixedPort}` : '关闭 · 自动选端口';

  const tunStr = String(Boolean(st.tunEnabled));
  $('proxy-tun-toggle').setAttribute('aria-checked', tunStr);
  $('proxy-tun-desc').textContent = st.tunEnabled
    ? '已接管系统流量与 DNS'
    : (st.tunElevated ? '管理员已就绪 · 点击开启' : '需要管理员权限');

  if (st.tunElevated || !st.running) $('proxy-uac-banner').hidden = true;
}

async function refreshProxyStatus(forceDom = false) {
  try {
    const st = await api.proxyStatus();
    renderProxyStatus(st, forceDom);
  } catch {}
}

function sourcesForMeta(sources) {
  return sources.map(s => ({
    id: s.id,
    version: Number(s.version),
    providerId: s.providerId == null ? null : Number(s.providerId),
    nodes: (s.nodes || []).map(n => ({ id: n.id, name: n.name, country: n.country || null, protocol: n.protocol || null }))
  }));
}

function indexProxyNodeMetaFromSources(sources) {
  state.proxyNodeMeta.clear();
  for (const s of sources || []) {
    for (const n of s.nodes || []) {
      if (!n.name) continue;
      state.proxyNodeMeta.set(n.name, {
        id: n.id,
        exitCountry: n.country || null,
        protocol: n.protocol || null,
        sourceId: s.id,
        sourceVersion: Number(s.version || 1),
        providerId: s.providerId ?? null
      });
      const cached = n.id ? state.results.get(n.id) : null;
      if (cached && !state.proxyOfflineDelays.has(n.name)) {
        state.proxyOfflineDelays.set(n.name, cached.outcome === 'pass' ? (cached.delay ?? 1) : 0);
      }
    }
  }
}

let activeOfflineGroupContext = null; // { yaml, title, sources }

function saveOfflineGroupSelection(groupName, choice) {
  state.offlineGroupSelections[groupName] = choice;
  saveJsonStorage('mcii:offlineGroupSel', state.offlineGroupSelections);
}

async function applyOfflineGroupSelectionsToLive(status) {
  if (!status?.running || api.isWeb) return;
  const entries = Object.entries(state.offlineGroupSelections || {});
  if (!entries.length) return;
  try {
    const live = await api.proxyProxies();
    const byName = new Map((live.groups || []).map(g => [g.name, g]));
    for (const [group, choice] of entries) {
      const g = byName.get(group);
      if (g && g.kind === 'Selector' && g.all.includes(choice) && g.now !== choice) {
        await api.proxySelect(group, choice).catch(() => {});
      }
    }
  } catch {}
}

async function resolveOfflinePreviewContext() {
  if (!state.subscriptions.length && state.user) {
    state.subscriptions = (await api.subscriptions().catch(() => ({ items: [] }))).items || [];
  }
  const sub = state.subscriptions.find(s => s.id === state.activeSubscriptionId) || state.subscriptions[0] || null;
  if (sub) {
    const cachedYaml = state.subYamlCache.get(sub.id);
    const cachedSel = state.subSelectionCache.get(sub.id);
    const verMatch = sub.updated_at || null;
    const yamlPromise = (cachedYaml && cachedYaml.updatedAt === verMatch && cachedYaml.yaml)
      ? Promise.resolve(cachedYaml.yaml)
      : api.subscriptionYaml(sub.id).then(y => {
          state.subYamlCache.set(sub.id, { updatedAt: verMatch, fetchedAt: Date.now(), yaml: y });
          return y;
        });
    const selPromise = (cachedSel && cachedSel.updatedAt === verMatch && cachedSel.data)
      ? Promise.resolve(cachedSel.data)
      : api.subscriptionSelection(sub.id).then(d => {
          state.subSelectionCache.set(sub.id, { updatedAt: verMatch, fetchedAt: Date.now(), data: d });
          return d;
        });
    const [yaml, sel] = await Promise.all([yamlPromise, selPromise]);
    const sources = (sel.sources || [])
      .filter(s => s.status !== 'source_unavailable')
      .map(s => ({
        id: s.id,
        version: Number(s.version),
        providerId: s.providerId == null ? null : Number(s.providerId),
        nodes: (s.nodes || []).filter(n => n.status === 'available' && n.id)
      }))
      .filter(s => s.nodes.length);
    indexProxyNodeMetaFromSources(sources);
    return { mode: 'offline-sub', subscriptionId: sub.id, title: sub.title, yaml, sources };
  }

  const exportSources = composeExportablePayloadSources();
  if (exportSources.length) {
    const profileId = Number($('save-profile').value || state.compose.profileId || 0);
    const yaml = await api.compositionYaml({ profileId, sources: exportSources });
    const sources = [];
    for (const src of state.compose.sources.values()) {
      if (src.status === 'source_unavailable') continue;
      const nodes = src.selectedEntries.filter(e => e.status === 'available' && e.id)
        .map(e => ({ id: e.id, name: e.name, country: e.country || null, protocol: e.protocol || null }));
      if (nodes.length) {
        sources.push({ id: src.id, version: Number(src.version), providerId: src.providerId == null ? null : Number(src.providerId), nodes });
      }
    }
    indexProxyNodeMetaFromSources(sources);
    return { mode: 'offline-compose', title: '组合工作台预览', yaml, sources };
  }
  return null;
}

async function refreshProxyGroups() {
  const list = $('proxy-groups-list');
  try {
    if (!api.isWeb && state.proxy.running) {
      const snap = await api.proxyProxies();
      state.proxyGroups = snap;
      state.proxyGroupsMode = 'live';
      state.proxyGroupsTitle = state.proxy.activeTitle || '运行中代理';
      if (!state.proxyNodeMeta.size) {
        const sub = state.subscriptions.find(s => s.id === state.activeSubscriptionId) || state.subscriptions[0];
        if (sub) {
          const sel = await api.subscriptionSelection(sub.id).catch(() => null);
          if (sel?.sources) indexProxyNodeMetaFromSources(sel.sources);
        }
      }
    } else {
      const ctx = await resolveOfflinePreviewContext();
      if (!ctx) {
        activeOfflineGroupContext = null;
        state.proxyGroups = null;
        state.proxyGroupsMode = 'none';
        state.proxyGroupsTitle = '';
        renderProxyGroups();
        return;
      }
      activeOfflineGroupContext = {
        yaml: ctx.yaml,
        title: ctx.title,
        sources: ctx.sources.map(s => ({
          id: s.id,
          version: s.version,
          providerId: s.providerId,
          nodes: s.nodes.map(n => ({ id: n.id, name: n.name }))
        }))
      };
      const snap = await api.proxyPreviewGroups(ctx.yaml, ctx.subscriptionId || null);
      for (const grp of snap.groups || []) {
        const saved = state.offlineGroupSelections?.[grp.name];
        if (grp.kind === 'Selector' && saved && grp.all.includes(saved)) {
          grp.now = saved;
        }
      }
      state.proxyGroups = snap;
      state.proxyGroupsMode = api.isWeb ? 'web-preview' : ctx.mode;
      state.proxyGroupsTitle = ctx.title;
      if (!api.isWeb) syncAutoGroupSelections();
    }
    renderProxyGroups();
  } catch (error) {
    list.replaceChildren(element('p', error.message || String(error), 'muted'));
  }
}

const expandedGroups = new Set(['MCII节点共享']);
const testingGroups = new Set();
const testingProxyNodes = new Set();
$('proxy-group-search').oninput = renderProxyGroups;
$('proxy-open-subscriptions').onclick = () => void navigateTo(() => showTab('subscriptions'));
$('proxy-open-groups').onclick = () => void navigateTo(() => showTab('proxy-groups'));

const proxyPrefsBtn = $('proxy-prefs-btn');
const proxyPrefsMenu = $('proxy-prefs-menu');

function updateProxyPref(key, value) {
  state.proxyPrefs[key] = value;
  saveJsonStorage('mcii:proxyDisplayPrefs', state.proxyPrefs);
  renderProxyPrefsMenu();
  renderProxyGroups();
}

function toggleProxyPrefsMenu(open) {
  if (!proxyPrefsMenu || !proxyPrefsBtn) return;
  proxyPrefsMenu.hidden = !open;
  proxyPrefsBtn.setAttribute('aria-expanded', String(Boolean(open)));
  if (open) renderProxyPrefsMenu();
}

if (proxyPrefsBtn) {
  proxyPrefsBtn.onclick = event => {
    event.stopPropagation();
    toggleProxyPrefsMenu(proxyPrefsMenu.hidden);
  };
}

function renderProxyPrefsMenu() {
  if (!proxyPrefsMenu) return;
  proxyPrefsMenu.replaceChildren();
  const prefs = state.proxyPrefs;

  const addChoiceRow = (iconName, title, prefKey, choices) => {
    const row = element('div', null, 'proxy-pref-row');
    const lbl = element('div', null, 'proxy-pref-label');
    lbl.append(icons.createIcon(iconName), element('span', title));
    const opts = element('div', null, 'proxy-pref-opts');
    for (const [val, text] of choices) {
      const b = element('button', text, `proxy-pref-opt${prefs[prefKey] === val ? ' is-active' : ''}`);
      b.type = 'button';
      b.dataset.prefKey = prefKey;
      b.dataset.prefVal = val;
      b.onclick = event => {
        event.stopPropagation();
        updateProxyPref(prefKey, val);
      };
      opts.append(b);
    }
    row.append(lbl, opts);
    proxyPrefsMenu.append(row);
  };

  addChoiceRow('list', '风格', 'style', [['list', '列表'], ['tabs', '标签页']]);
  addChoiceRow('sort', '排序', 'sort', [['default', '默认'], ['delay', '延迟'], ['name', '名称']]);
  addChoiceRow('columns', '布局', 'cols', [['auto', '自动'], ['2', '2列'], ['3', '3列'], ['4', '4列']]);
  addChoiceRow('typeSize', '尺寸', 'size', [['compact', '紧凑'], ['medium', '标准'], ['large', '舒适']]);
  addChoiceRow('image', '图标样式', 'iconStyle', [['standard', '标准'], ['compact', '简洁'], ['hidden', '隐藏']]);

  const hideRow = element('button', null, 'proxy-pref-switch-row');
  hideRow.type = 'button';
  hideRow.setAttribute('role', 'menuitemcheckbox');
  hideRow.setAttribute('aria-checked', String(Boolean(prefs.hideTimeout)));
  const lbl = element('div', null, 'proxy-pref-label');
  lbl.append(icons.createIcon('eyeOff'), element('span', '隐藏超时代理'));
  const track = element('span', null, 'switch-track');
  track.append(element('span', null, 'switch-thumb'));
  hideRow.append(lbl, track);
  hideRow.onclick = event => {
    event.stopPropagation();
    updateProxyPref('hideTimeout', !prefs.hideTimeout);
  };
  proxyPrefsMenu.append(hideRow);
}

function resolveProxyDelay(candidate, liveDelays = state.proxyGroups?.delays || {}, depth = 0) {
  if (depth > 6 || !candidate) return undefined;
  const groups = state.proxyGroups?.groups || [];
  const childGrp = groups.find(g => g.name === candidate);
  if (childGrp) {
    if (childGrp.kind === 'Selector') {
      if (childGrp.now) {
        const d = resolveProxyDelay(childGrp.now, liveDelays, depth + 1);
        if (d !== undefined) return d;
      }
    } else if (childGrp.kind === 'URLTest' || childGrp.kind === 'Fallback') {
      const memberDelays = (childGrp.all || [])
        .map(m => resolveProxyDelay(m, liveDelays, depth + 1))
        .filter(d => d !== undefined);
      const positives = memberDelays.filter(d => d > 0);
      if (positives.length) {
        return childGrp.kind === 'URLTest' ? Math.min(...positives) : positives[0];
      }
      if (childGrp.now) {
        const nowD = resolveProxyDelay(childGrp.now, liveDelays, depth + 1);
        if (nowD !== undefined) return nowD;
      }
      if (memberDelays.length && memberDelays.every(d => d <= 0)) return 0;
    }
  }
  if (Object.hasOwn(liveDelays, candidate) && liveDelays[candidate] !== undefined) {
    return liveDelays[candidate];
  }
  if (state.proxyOfflineDelays.has(candidate)) {
    return state.proxyOfflineDelays.get(candidate);
  }
  const meta = state.proxyNodeMeta.get(candidate);
  const res = meta?.id ? state.results.get(meta.id) : null;
  if (res) {
    return res.outcome === 'pass' ? (res.delay ?? 1) : 0;
  }
  return undefined;
}

function syncAutoGroupSelections() {
  if (state.proxy.running || !state.proxyGroups?.groups?.length) return;
  const delays = state.proxyGroups.delays || {};
  // Two passes resolve nested groups -> sub-groups -> leaf nodes cleanly.
  for (let pass = 0; pass < 2; pass++) {
    for (const grp of state.proxyGroups.groups) {
      if (grp.kind !== 'URLTest' && grp.kind !== 'Fallback') continue;
      let bestName = null;
      let bestDelay = Infinity;
      for (const candidate of grp.all || []) {
        if (['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(candidate)) continue;
        const d = resolveProxyDelay(candidate, delays);
        if (typeof d === 'number' && d > 0) {
          if (grp.kind === 'Fallback') {
            bestName = candidate;
            bestDelay = d;
            break;
          }
          if (d < bestDelay) {
            bestDelay = d;
            bestName = candidate;
          }
        }
      }
      if (bestName) grp.now = bestName;
    }
  }
}

function collectGroupTrackedNames(groupName, seen = new Set()) {
  if (!groupName || seen.has(groupName)) return [];
  seen.add(groupName);
  const groups = state.proxyGroups?.groups || [];
  const grp = groups.find(g => g.name === groupName);
  if (!grp) return [groupName];
  const out = [];
  for (const m of grp.all || []) {
    if (['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(m)) continue;
    out.push(m);
    if (groups.some(g => g.name === m)) {
      out.push(...collectGroupTrackedNames(m, seen));
    }
  }
  return out;
}

function patchProxyGroupHeadTestingDom(groupName, isTesting) {
  for (const btn of document.querySelectorAll('[data-group-test-btn]')) {
    if (btn.dataset.groupTestBtn !== groupName) continue;
    const wasTesting = btn.classList.contains('is-testing');
    btn.disabled = isTesting;
    if (wasTesting === isTesting) continue;
    btn.classList.toggle('is-testing', isTesting);
    btn.dataset.tip = isTesting ? '正在测速…' : `测速 ${groupName}`;
    btn.replaceChildren(icons.createIcon(isTesting ? 'spinner' : 'bolt'));
  }
}

function patchProxyGroupNowDom(grp) {
  const card = [...document.querySelectorAll('[data-group-name]')].find(el => el.dataset.groupName === grp.name);
  if (!card) return;
  const textEl = card.querySelector('.proxy-now-text');
  if (textEl) textEl.textContent = grp.now ? (ui.stripDecorEmoji(grp.now) || grp.now) : '等待选择';
  for (const tile of card.querySelectorAll('.proxy-node-tile[data-proxy-node]')) {
    tile.classList.toggle('is-selected', tile.dataset.proxyNode === grp.now);
  }
}

function patchAllGroupTilesDom() {
  const delays = state.proxyGroups?.delays || {};
  for (const grp of state.proxyGroups?.groups || []) {
    if (testingProxyNodes.has(grp.name)) continue;
    const resolved = resolveProxyDelay(grp.name, delays);
    if (resolved !== undefined) {
      patchProxyDelayTileDom(grp.name, resolved, false);
    }
  }
}

function resolveCandidateCountry(candidate, groupCountryCode, liveKinds) {
  const meta = state.proxyNodeMeta.get(candidate);
  if (meta?.id) {
    const res = state.results.get(meta.id);
    if (res?.exitCountry) return res.exitCountry;
    if (meta.exitCountry) return meta.exitCountry;
  }
  const parsed = flags.extractFlagFromText(candidate);
  if (parsed?.code) return parsed.code;
  const kind = liveKinds[candidate];
  if (groupCountryCode && kind && !ui.GROUP_KIND_LABELS[kind] && !['Direct', 'Reject', 'Pass', 'Compatible'].includes(kind)) {
    return groupCountryCode;
  }
  return null;
}

let autoTestedProxyKey = '';

function patchProxyDelayTileDom(name, delay, testing = false) {
  const cleanName = ui.stripDecorEmoji(name) || name;
  for (const tile of document.querySelectorAll('.proxy-node-tile[data-proxy-node]')) {
    if (tile.dataset.proxyNode !== name) continue;
    const btn = tile.querySelector('[data-delay-btn]');
    if (!btn) continue;
    if (testing && btn.classList.contains('is-testing')) continue;
    btn.className = 'proxy-delay-btn';
    btn.replaceChildren();
    if (testing) {
      btn.classList.add('is-testing', 'state-testing');
      btn.disabled = true;
      btn.dataset.tip = '测速中…';
      btn.setAttribute('aria-label', `测速中：${cleanName}`);
      btn.append(icons.createIcon('spinner'));
    } else if (delay === null || delay === undefined) {
      btn.classList.add('is-untested');
      btn.disabled = false;
      btn.dataset.tip = '点击测速此节点';
      btn.setAttribute('aria-label', `测速节点：${cleanName}`);
      btn.append(icons.createIcon('bolt'));
    } else if (delay <= 0) {
      btn.classList.add('state-fail');
      btn.disabled = false;
      btn.textContent = '超时';
      btn.dataset.tip = '点击重测';
      btn.setAttribute('aria-label', `重测节点：${cleanName}`);
    } else {
      btn.classList.add(ui.delayStateClass(delay));
      btn.disabled = false;
      btn.textContent = `${delay} ms`;
      btn.dataset.tip = delay >= 600 ? '延迟较高，点击重测' : '点击重测';
      btn.setAttribute('aria-label', `重测节点：${cleanName}`);
    }
  }
}

async function testProxySingleNode(candidate, groupName) {
  if (testingProxyNodes.has(candidate)) return;
  testingProxyNodes.add(candidate);
  patchProxyDelayTileDom(candidate, undefined, true);
  try {
    const res = await api.proxyTestNode({
      name: candidate,
      yaml: state.proxy.running ? null : (activeOfflineGroupContext?.yaml || null),
      sources: state.proxy.running ? state.proxyTestSources : (activeOfflineGroupContext?.sources || [])
    });
    const d = typeof res?.delay === 'number' ? res.delay : 0;
    saveProxyDelay(candidate, d);
    patchProxyDelayTileDom(candidate, d, false);
    if (state.proxy.running) {
      await refreshProxyGroups();
    }
  } catch (error) {
    if (!handleEngineError(error)) message(errorMessage(error), true);
  } finally {
    testingProxyNodes.delete(candidate);
    patchProxyDelayTileDom(candidate, resolveProxyDelay(candidate, state.proxyGroups?.delays || {}), false);
  }
}

async function testProxyGroupNow(grp, { quiet = false } = {}) {
  if (testingGroups.has(grp.name)) return;
  testingGroups.add(grp.name);
  const trackedNodes = [...new Set(collectGroupTrackedNames(grp.name))];
  for (const name of trackedNodes) testingProxyNodes.add(name);
  patchProxyGroupHeadTestingDom(grp.name, true);
  for (const name of trackedNodes) patchProxyDelayTileDom(name, undefined, true);
  try {
    if (state.proxy.running) {
      const res = await api.proxyTestGroup(grp.name);
      if (res?.delays && typeof res.delays === 'object') {
        for (const [k, v] of Object.entries(res.delays)) {
          saveProxyDelay(k, typeof v === 'number' && v > 0 ? v : 0);
        }
      }
      if (state.tab === 'proxy-groups' && testingGroups.size === 1) await refreshProxyGroups();
    } else {
      if (!activeOfflineGroupContext?.yaml) throw new Error('当前没有可测速的配置');
      const res = await api.proxyTestOfflineGroup({
        yaml: activeOfflineGroupContext.yaml,
        group: grp.name,
        sources: activeOfflineGroupContext.sources || []
      });
      if (res?.delays && typeof res.delays === 'object') {
        for (const [k, v] of Object.entries(res.delays)) {
          saveProxyDelay(k, typeof v === 'number' && v > 0 ? v : 0);
        }
      }
      syncAutoGroupSelections();
      if (state.tab === 'proxy-groups' && testingGroups.size === 1) await refreshProxyGroups();
    }
  } catch (error) {
    if (!quiet && !handleEngineError(error)) message(errorMessage(error), true);
  } finally {
    for (const name of trackedNodes) testingProxyNodes.delete(name);
    testingGroups.delete(grp.name);
    syncAutoGroupSelections();
    patchProxyGroupHeadTestingDom(grp.name, false);
    if (state.tab === 'proxy-groups') {
      if (testingGroups.size === 0) {
        if (state.proxy.running) await refreshProxyGroups();
        else renderProxyGroups();
      } else {
        const delays = state.proxyGroups?.delays || {};
        for (const name of trackedNodes) {
          if (!testingProxyNodes.has(name)) {
            patchProxyDelayTileDom(name, resolveProxyDelay(name, delays), false);
          }
        }
        patchAllGroupTilesDom();
        patchProxyGroupNowDom(grp);
      }
    }
  }
}

function scheduleAutoGroupTestIfNeeded() {
  if (api.isWeb || !state.proxyGroups?.groups?.length) return;
  const groups = state.proxyGroups.groups;
  const target = groups.find(g => g.name === state.proxyActiveTabGroup)
    || groups.find(g => g.kind === 'URLTest')
    || groups[0];
  if (!target) return;
  const key = `${state.proxyGroupsMode}:${state.proxyGroupsTitle}:${target.name}`;
  if (autoTestedProxyKey === key) return;
  const delays = state.proxyGroups.delays || {};
  const hasUntested = (target.all || []).some(c =>
    !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'COMPATIBLE'].includes(c)
    && resolveProxyDelay(c, delays) === undefined
  );
  if (!hasUntested) {
    autoTestedProxyKey = key;
    return;
  }
  autoTestedProxyKey = key;
  void testProxyGroupNow(target, { quiet: true });
}

async function selectProxyGroupCandidate(grp, candidate) {
  if (grp.kind !== 'Selector') return;
  if (state.proxy.running) {
    const st = await api.proxySelect(grp.name, candidate);
    renderProxyStatus(st, true);
    await refreshProxyGroups();
  } else {
    saveOfflineGroupSelection(grp.name, candidate);
    grp.now = candidate;
    renderProxyGroups();
  }
}

function getSortedFilteredCandidates(candidates, grp, delays) {
  const prefs = state.proxyPrefs;
  let items = [...candidates];
  if (prefs.hideTimeout) {
    items = items.filter(c => c === grp.now || resolveProxyDelay(c, delays) !== 0);
  }
  if (prefs.sort === 'delay') {
    const rank = name => {
      const d = resolveProxyDelay(name, delays);
      if (typeof d === 'number' && d > 0) return d;
      if (d === 0) return 999999;
      return 500000;
    };
    items.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh-CN'));
  } else if (prefs.sort === 'name') {
    items.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }
  return items;
}

function renderProxySubSwitcher() {
  const wrap = $('proxy-sub-switcher');
  if (!wrap) return;
  wrap.replaceChildren();
  const subs = state.subscriptions.filter(s => !s.isTourDemo);
  if (!api.isWeb || subs.length < 2) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const active = subs.find(s => s.id === state.activeSubscriptionId) || subs[0];
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'custom-select-trigger proxy-sub-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.append(element('span', active?.title || '切换订阅', 'custom-select-label'), icons.createIcon('chevronDown', 'custom-select-caret'));
  const menu = element('div', null, 'custom-select-menu proxy-sub-menu');
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  for (const sub of subs) {
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = `custom-select-option${sub.id === active?.id ? ' is-selected' : ''}`;
    opt.setAttribute('role', 'option');
    opt.setAttribute('aria-selected', String(sub.id === active?.id));
    opt.append(element('span', sub.title));
    opt.onclick = ev => {
      ev.stopPropagation();
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      state.activeSubscriptionId = sub.id;
      try { localStorage.setItem('mcii:activeSubId', sub.id); } catch {}
      void refreshProxyGroups();
    };
    menu.append(opt);
  }
  trigger.onclick = ev => {
    ev.stopPropagation();
    const opening = menu.hidden;
    menu.hidden = !opening;
    trigger.setAttribute('aria-expanded', String(opening));
  };
  wrap.append(trigger, menu);
}

function renderProxyGroups() {
  const list = $('proxy-groups-list');
  const tabsBar = $('proxy-group-tabs');
  list.replaceChildren();
  tabsBar.replaceChildren();
  renderProxySubSwitcher();

  const prefs = state.proxyPrefs;
  list.dataset.cardSize = prefs.size || 'medium';
  list.dataset.cols = prefs.cols || 'auto';
  list.dataset.iconStyle = prefs.iconStyle || 'standard';
  list.dataset.viewStyle = prefs.style || 'list';

  const modePill = $('proxy-groups-mode-pill');
  const groups = state.proxyGroups?.groups || [];
  $('proxy-group-summary').textContent = groups.length ? `${groups.length} 个策略组` : '查看策略组';

  if (state.proxyGroupsMode === 'live') {
    modePill.hidden = false;
    modePill.className = 'status-pill is-ok';
    modePill.textContent = `代理运行中 · ${state.proxyGroupsTitle || '已应用'}`;
  } else if (state.proxyGroupsMode === 'web-preview') {
    modePill.hidden = false;
    modePill.className = 'status-pill';
    modePill.textContent = `网页策略预览 · ${state.proxyGroupsTitle}`;
  } else if (state.proxyGroupsMode === 'offline-sub' || state.proxyGroupsMode === 'offline-compose') {
    modePill.hidden = false;
    modePill.className = 'status-pill';
    modePill.textContent = `离线配置预览 · ${state.proxyGroupsTitle}`;
  } else {
    modePill.hidden = true;
  }

  if (!groups.length) {
    tabsBar.hidden = true;
    showEmpty(list, '暂无可预览的策略组。请先在「组合工作台」保存订阅或保留可用节点。');
    return;
  }

  const delays = state.proxyGroups.delays || {};
  const kinds = state.proxyGroups.kinds || {};
  const query = $('proxy-group-search').value.trim().toLowerCase();
  const matching = value => value.toLowerCase().includes(query);

  const visibleGroups = [];
  for (const grp of groups) {
    const rawCandidates = matching(grp.name) ? grp.all : grp.all.filter(matching);
    if (query && !matching(grp.name) && !rawCandidates.length) continue;
    const candidates = getSortedFilteredCandidates(rawCandidates, grp, delays);
    visibleGroups.push({ grp, candidates });
  }

  if (!visibleGroups.length) {
    tabsBar.hidden = true;
    showEmpty(list, '未找到匹配的策略组或节点');
    return;
  }

  const buildCandidateGrid = (grp, candidates, groupCountry) => {
    const grid = element('div', null, 'proxy-node-chips');
    for (const candidate of candidates) {
      const d = resolveProxyDelay(candidate, delays);
      const exitCountry = resolveCandidateCountry(candidate, groupCountry, kinds);
      const selectable = grp.kind === 'Selector';
      const tile = ui.renderProxyNodeTile({
        name: candidate,
        rawName: candidate,
        kind: kinds[candidate] || 'node',
        delay: d,
        testing: testingProxyNodes.has(candidate),
        exitCountry,
        iconStyle: prefs.iconStyle || 'standard',
        selected: candidate === grp.now,
        selectable,
        hideDelayAction: api.isWeb,
        onSelect: selectable ? () => perform(() => selectProxyGroupCandidate(grp, candidate)) : null,
        onTestDelay: api.isWeb ? null : () => void testProxySingleNode(candidate, grp.name)
      });
      grid.append(tile);
    }
    return grid;
  };

  if (prefs.style === 'tabs') {
    tabsBar.hidden = false;
    if (!visibleGroups.some(item => item.grp.name === state.proxyActiveTabGroup)) {
      state.proxyActiveTabGroup = visibleGroups[0].grp.name;
    }
    for (const { grp } of visibleGroups) {
      const { avatar, title: cleanTitle } = ui.renderGroupAvatar(grp.name, grp.kind);
      const tabBtn = element('button', null, `proxy-group-tab-btn${grp.name === state.proxyActiveTabGroup ? ' is-active' : ''}`);
      tabBtn.type = 'button';
      tabBtn.setAttribute('role', 'tab');
      tabBtn.setAttribute('aria-selected', String(grp.name === state.proxyActiveTabGroup));
      tabBtn.append(avatar, element('span', cleanTitle));
      tabBtn.onclick = () => {
        state.proxyActiveTabGroup = grp.name;
        renderProxyGroups();
      };
      tabsBar.append(tabBtn);
    }

    const activeItem = visibleGroups.find(item => item.grp.name === state.proxyActiveTabGroup) || visibleGroups[0];
    const { grp, candidates } = activeItem;
    const { avatar, title: cleanGroupTitle, countryCode: groupCountry } = ui.renderGroupAvatar(grp.name, grp.kind);
    const panel = element('article', null, 'proxy-group-card proxy-group-tab-panel');
    panel.dataset.groupName = grp.name;
    const head = element('div', null, 'proxy-group-head');
    const infoWrap = element('div', null, 'proxy-group-toggle is-static');
    const info = element('div', null, 'proxy-group-title-col');
    const nowText = grp.now ? ui.stripDecorEmoji(grp.now) || grp.now : '等待选择';
    const subRow = element('div', null, 'proxy-group-now-row');
    const nowCountry = grp.now ? resolveCandidateCountry(grp.now, groupCountry, kinds) : null;
    if (nowCountry) {
      const mf = element('span', null, 'proxy-now-flag');
      mf.append(flags.createFlagSvg(nowCountry));
      subRow.append(mf);
    }
    subRow.append(element('small', nowText, 'muted proxy-now-text'));
    info.append(element('strong', cleanGroupTitle), subRow);
    infoWrap.append(avatar, info);

    const pillTools = element('div', null, 'proxy-head-pill');
    const isGroupTesting = testingGroups.has(grp.name);
    if (grp.now) {
      pillTools.append(actionIcon('target', '定位当前节点', () => {
        const activeTile = panel.querySelector('.proxy-node-tile.is-selected');
        activeTile?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }, false));
    }
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.dataset.groupTestBtn = grp.name;
    testBtn.className = `icon-btn${isGroupTesting ? ' is-testing' : ''}`;
    testBtn.disabled = isGroupTesting;
    testBtn.hidden = api.isWeb;
    testBtn.dataset.tip = isGroupTesting ? '正在测速…' : `测速 ${cleanGroupTitle}`;
    testBtn.setAttribute('aria-label', `测速 ${cleanGroupTitle}`);
    testBtn.append(icons.createIcon(isGroupTesting ? 'spinner' : 'bolt'));
    testBtn.onclick = () => void testProxyGroupNow(grp);
    pillTools.append(element('span', ui.formatGroupKind(grp.kind), 'proxy-head-kind-text'));
    if (!api.isWeb) pillTools.append(testBtn);

    head.append(infoWrap, pillTools);
    panel.append(head, buildCandidateGrid(grp, candidates, groupCountry));
    list.append(panel);
    return;
  }

  tabsBar.hidden = true;
  const columns = [element('div', null, 'proxy-group-column'), element('div', null, 'proxy-group-column')];
  let index = 0;

  for (const { grp, candidates } of visibleGroups) {
    const card = element('article', null, 'proxy-group-card');
    card.dataset.groupName = grp.name;
    card.style.order = String(index);

    const { avatar, title: cleanGroupTitle, countryCode: groupCountry } = ui.renderGroupAvatar(grp.name, grp.kind);

    const head = element('div', null, 'proxy-group-head');
    const toggle = element('button', null, 'proxy-group-toggle');
    toggle.type = 'button';

    const info = element('div', null, 'proxy-group-title-col');
    const subRow = element('div', null, 'proxy-group-now-row');
    const nowText = grp.now ? ui.stripDecorEmoji(grp.now) || grp.now : '等待选择';
    const nowCountry = grp.now ? resolveCandidateCountry(grp.now, groupCountry, kinds) : null;
    if (nowCountry) {
      const miniFlag = element('span', null, 'proxy-now-flag');
      miniFlag.append(flags.createFlagSvg(nowCountry));
      subRow.append(miniFlag);
    }
    subRow.append(element('small', nowText, 'muted proxy-now-text'));
    info.append(element('strong', cleanGroupTitle), subRow);
    toggle.append(avatar, info);

    const opened = Boolean(query) || expandedGroups.has(grp.name);
    const kindLabel = element('span', ui.formatGroupKind(grp.kind), 'proxy-head-kind-text');
    const headPill = element('div', null, `proxy-head-pill${opened ? ' is-open' : ''}`);

    const locateBtn = actionIcon('target', '定位当前节点', () => {
      if (!expandedGroups.has(grp.name)) {
        expandedGroups.add(grp.name);
        setExpanded(true);
      }
      requestAnimationFrame(() => {
        const activeTile = chipsWrap.querySelector('.proxy-node-tile.is-selected');
        activeTile?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
    }, false);
    locateBtn.hidden = !grp.now || !opened;

    const isGroupTesting = testingGroups.has(grp.name);
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.dataset.groupTestBtn = grp.name;
    testBtn.className = `icon-btn${isGroupTesting ? ' is-testing' : ''}`;
    testBtn.disabled = isGroupTesting;
    testBtn.hidden = api.isWeb;
    testBtn.dataset.tip = isGroupTesting ? '正在测速…' : `测速 ${cleanGroupTitle}`;
    testBtn.setAttribute('aria-label', `测速 ${cleanGroupTitle}`);
    testBtn.append(icons.createIcon(isGroupTesting ? 'spinner' : 'bolt'));
    testBtn.onclick = event => {
      event.stopPropagation();
      void testProxyGroupNow(grp);
    };

    const chevronBtn = document.createElement('button');
    chevronBtn.type = 'button';
    chevronBtn.className = 'icon-btn proxy-chevron-btn';
    chevronBtn.setAttribute('aria-label', opened ? '收起节点列表' : '展开节点列表');
    chevronBtn.append(icons.createIcon('chevronDown', 'proxy-chevron'));

    headPill.append(locateBtn);
    if (!api.isWeb) headPill.append(testBtn);
    headPill.append(chevronBtn);
    head.append(toggle, kindLabel, headPill);

    const collapseWrap = element('div', null, 'proxy-group-collapse');
    const collapseInner = element('div', null, 'proxy-group-collapse-inner');
    const chipsWrap = element('div', null, 'proxy-node-wrap');
    collapseInner.append(chipsWrap);
    collapseWrap.append(collapseInner);

    const setExpanded = value => {
      toggle.setAttribute('aria-expanded', String(value));
      chevronBtn.setAttribute('aria-expanded', String(value));
      chevronBtn.setAttribute('aria-label', value ? '收起节点列表' : '展开节点列表');
      headPill.classList.toggle('is-open', value);
      locateBtn.hidden = !grp.now || !value;
      kindLabel.hidden = value;
      collapseWrap.classList.toggle('is-open', value);
      if (value && !chipsWrap.childElementCount) {
        chipsWrap.append(buildCandidateGrid(grp, candidates, groupCountry));
      }
    };

    const onToggleExpand = () => {
      const expand = !collapseWrap.classList.contains('is-open');
      if (expand) expandedGroups.add(grp.name);
      else expandedGroups.delete(grp.name);
      setExpanded(expand);
    };
    toggle.onclick = onToggleExpand;
    chevronBtn.onclick = event => {
      event.stopPropagation();
      onToggleExpand();
    };

    setExpanded(opened);
    card.append(head, collapseWrap);
    columns[index % 2].append(card);
    index++;
  }
  list.append(...columns);
}

$('proxy-toggle-run').onclick = () => perform(async () => {
  if (state.proxy.running || state.proxy.paused) {
    const st = await api.proxyPause();
    renderProxyStatus(st, true);
    if (st.running) await refreshProxyGroups();
    return;
  }
  if (!state.subscriptions.length) await subscriptions().catch(() => {});
  const firstSub = state.subscriptions.find(sub => sub.id === state.activeSubscriptionId) || state.subscriptions[0];
  if (firstSub) {
    await startSavedProxy(firstSub, { switchTab: false });
    return;
  }
  if (composeExportablePayloadSources().length || (state.compose.legacy && state.compose.editingSubId)) {
    await startProxyFromCompose();
    await refreshProxyGroups();
    return;
  }
  throw new Error('请先在「组合工作台」勾选可用节点后再启动代理');
});

async function startSavedProxy(firstSub, { switchTab = true } = {}) {
  const [yaml, sel] = await Promise.all([
    api.subscriptionYaml(firstSub.id),
    api.subscriptionSelection(firstSub.id)
  ]);
  const sources = (sel.sources || [])
    .filter(s => s.status !== 'source_unavailable')
    .map(s => ({
      id: s.id,
      version: Number(s.version),
      providerId: s.providerId == null ? null : Number(s.providerId),
      nodes: (s.nodes || []).filter(n => n.status === 'available' && n.id).map(n => ({ id: n.id, name: n.name }))
    }))
    .filter(s => s.nodes.length);
  const metaSources = (sel.sources || []).filter(s => s.status !== 'source_unavailable');
  const st = await api.proxyStart({
    yaml,
    title: firstSub.title,
    sources,
    mode: state.proxy.mode || state.settings.outboundMode || 'rule',
    systemProxy: state.proxy.running ? state.proxy.systemProxy : true,
    tun: state.proxy.running && state.proxy.tunEnabled
  });
  state.proxyTestSources = sources;
  state.activeSubscriptionId = firstSub.id;
  try { localStorage.setItem('mcii:activeSubId', firstSub.id); } catch {}
  indexProxyNodeMetaFromSources(metaSources);
  await applyOfflineGroupSelectionsToLive(st);
  renderProxyStatus(st, true);
  await refreshProxyGroups();
  if (switchTab) await showTab('proxy');
  message(`已启动代理：${firstSub.title}`);
}

for (const btn of $('proxy-mode-seg').querySelectorAll('[data-proxy-mode]')) {
  btn.onclick = async () => {
    if (api.isWeb) return;
    const mode = btn.dataset.proxyMode;
    try {
      const st = await api.proxySetMode(mode);
      state.settings.outboundMode = st.mode || mode;
      renderProxyStatus(st, true);
    } catch (error) {
      message(errorMessage(error, '切换出站模式失败'), true);
    }
  };
}

$('proxy-sys-toggle').onclick = () => perform(async () => {
  const next = $('proxy-sys-toggle').getAttribute('aria-checked') !== 'true';
  const st = await api.proxySetSystemProxy(next);
  renderProxyStatus(st);
});

$('proxy-tun-toggle').onclick = () => perform(async () => {
  const next = $('proxy-tun-toggle').getAttribute('aria-checked') !== 'true';
  try {
    const st = await api.proxySetTun(next);
    renderProxyStatus(st);
  } catch (error) {
    if (String(error.message || '').includes('TUN_REQUIRES_ADMIN')) {
      $('proxy-uac-banner').hidden = false;
      throw new Error('开启 TUN 虚拟网卡需要管理员权限，请点击上方「管理员重启」');
    }
    throw error;
  }
});

$('proxy-elevate-btn').onclick = () => perform(async () => {
  await api.proxyElevate();
});

$('proxy-refresh-groups').onclick = () => void navigateTo(refreshProxyGroups);
api.onProxyStats(st => {
  renderProxyStatus(st);
});
if (api.onProxyNodeDelay) {
  api.onProxyNodeDelay(({ group, name, delay }) => {
    if (!name) return;
    testingProxyNodes.delete(name);
    saveProxyDelay(name, delay);
    syncAutoGroupSelections();
    patchProxyDelayTileDom(name, typeof delay === 'number' ? delay : 0, false);
    patchAllGroupTilesDom();
  });
}
if (api.onTestNodeResult) {
  api.onTestNodeResult(({ result }) => {
    if (!result?.id) return;
    saveNodeTestResult(result.id, result);
    state.testingNodes.delete(result.id);
    if (state.tab === 'details' && state.detail) drawDetailsNodes();
    window.mciiAllNodes?.onTestNodeResult?.(result);
  });
}

/* ---------------- Auth & Global Bindings ---------------- */

function setAuthMode(modeOrBool) {
  let mode = typeof modeOrBool === 'boolean' ? (modeOrBool ? 'register' : 'login') : (modeOrBool || 'login');
  const opts = state.authOptions || {};
  if (mode === 'register' && opts.registrationEnabled === false) mode = 'login';
  if ((mode === 'emailLogin' || mode === 'reset') && !opts.emailEnabled) mode = 'login';

  state.authMode = mode;
  state.register = mode === 'register';
  const form = $('login-form');
  const isLogin = mode === 'login';
  const isRegister = mode === 'register';
  const isEmailLogin = mode === 'emailLogin';
  const isReset = mode === 'reset';
  const directRegisterBlocked = isRegister && Boolean(opts.requireEmail) && !opts.emailEnabled;

  const registerCaption = directRegisterBlocked
    ? '当前仅支持通过第三方账号注册登录，请使用下方 GitHub / LINUX DO 授权进入。'
    : opts.requireEmail
      ? '需完成邮箱验证码校验后注册，也可直接使用下方第三方账号登录。'
      : '创建账号后即可发布来源和组合订阅。';

  const headings = {
    login: ['欢迎回来', '登录后即可浏览节点、测速并组合你的订阅。', '登录'],
    emailLogin: ['邮箱快捷登录', '通过已绑定邮箱接收 6 位验证码登录。', '验证并登录'],
    register: ['创建账号', registerCaption, '注册'],
    reset: ['找回密码', '通过已绑定邮箱验证码重设新的登录密码。', '重置密码']
  };
  const [h, cap, btnLabel] = headings[mode] || headings.login;
  $('auth-heading').textContent = h;
  $('auth-caption').textContent = cap;
  $('auth-submit').textContent = btnLabel;
  $('auth-submit').hidden = directRegisterBlocked;

  $('auth-mode-tabs').hidden = !(opts.emailEnabled && (isLogin || isEmailLogin));
  for (const tabBtn of $('auth-mode-tabs').querySelectorAll('[data-auth-mode]')) {
    tabBtn.classList.toggle('is-active', tabBtn.dataset.authMode === mode);
  }

  const showUsername = isLogin || (isRegister && !directRegisterBlocked);
  const showDisplay = isRegister && !directRegisterBlocked;
  const showEmail = isEmailLogin || isReset || (isRegister && !directRegisterBlocked && (opts.emailEnabled || opts.requireEmail));
  const showCode = isEmailLogin || isReset || (isRegister && !directRegisterBlocked && opts.emailEnabled);
  const showPassword = isLogin || (isRegister && !directRegisterBlocked) || isReset;

  $('username-field').hidden = !showUsername;
  form.elements.username.required = showUsername;
  $('display-field').hidden = !showDisplay;
  $('email-field').hidden = !showEmail;
  form.elements.email.required = isEmailLogin || isReset || (isRegister && !directRegisterBlocked && Boolean(opts.requireEmail));
  $('email-code-field').hidden = !showCode;
  form.elements.code.required = isEmailLogin || isReset || (isRegister && !directRegisterBlocked && Boolean(opts.requireEmail));
  $('password-field').hidden = !showPassword;
  $('password-field-label').textContent = isReset ? '新密码' : '密码';
  form.elements.password.required = showPassword;
  form.elements.password.autocomplete = 'new-password';

  $('switch-auth').hidden = !isLogin && !isRegister && opts.registrationEnabled === false ? true : (isLogin && opts.registrationEnabled === false);
  $('switch-auth').textContent = isLogin ? '创建账号' : '返回密码登录';
  $('switch-reset').hidden = !opts.emailEnabled || isReset;
  $('login-error').textContent = '';
}

async function refreshAuthOptions() {
  if (!api.authOptions) return;
  try {
    const opts = await api.authOptions();
    state.authOptions = opts;
    const banner = $('login-maintenance-banner');
    if (banner) {
      if (opts.maintenance?.enabled) {
        banner.hidden = false;
        banner.textContent = opts.maintenance.message ? `系统维护中：${opts.maintenance.message}` : '系统维护中，普通用户暂时只能浏览与拉取订阅。';
      } else {
        banner.hidden = true;
      }
    }
    setAuthMode(state.authMode || 'login');
  } catch {}
}

$('switch-auth').onclick = () => setAuthMode(state.authMode === 'login' ? 'register' : 'login');
$('switch-reset').onclick = () => setAuthMode('reset');
for (const tabBtn of $('auth-mode-tabs').querySelectorAll('[data-auth-mode]')) {
  tabBtn.onclick = () => setAuthMode(tabBtn.dataset.authMode);
}
$('auth-send-code').onclick = async () => {
  const email = $('login-form').elements.email.value.trim();
  if (!email) { $('login-error').textContent = '请先输入邮箱地址'; return; }
  const purpose = state.authMode === 'register' ? 'register' : state.authMode === 'reset' ? 'reset' : 'login';
  const btn = $('auth-send-code');
  btn.disabled = true;
  $('login-error').textContent = '';
  try {
    const res = await api.sendAuthEmailCode({ email, purpose });
    startCodeCooldown(btn, res?.cooldown || 60);
    message('验证码已发送至邮箱');
  } catch (error) {
    btn.disabled = false;
    $('login-error').textContent = errorMessage(error, '发送验证码失败');
  }
};

let authorization=null;
const oauthButtons=[...document.querySelectorAll('[data-oauth-provider]')];
const oauthUi=(link)=>link ? 'oauth-link' : 'oauth-login';

function finishAuthorization(attempt) {
  if (authorization!==attempt) return;
  authorization=null;
  $(oauthUi(attempt.link)+'-wait').hidden=true;
  $('auth-submit').disabled=false;
  for (const button of oauthButtons) button.disabled=false;
}

async function authorizeInBrowser(provider,link) {
  if (authorization || $('auth-submit').disabled) return;
  const attempt={link};
  const section=oauthUi(link);
  const status=$(section+'-status');
  const cancel=$(section+'-cancel');
  authorization=attempt;
  cancelStartupRetry();
  $('login-error').textContent='';
  for (const button of oauthButtons) button.disabled=true;
  $('auth-submit').disabled=true;
  cancel.disabled=false;
  $(section+'-wait').hidden=false;
  status.textContent='正在打开浏览器…';
  try {
    const startRes=await api.oauthStart(provider,link);
    if (startRes?.redirecting) {
      status.textContent='正在跳转至第三方授权页…';
      return;
    }
    const {poll,expiresIn}=startRes;
    if (authorization!==attempt) return;
    const providerLabel = provider === 'github' ? 'GitHub' : 'LINUX DO';
    status.textContent=`已在浏览器打开 ${providerLabel} 登录页，授权完成后将自动返回…`;
    const deadline=Date.now()+expiresIn*1000;
    while (authorization===attempt && Date.now()<deadline) {
      await new Promise(resolve=>setTimeout(resolve,1500));
      if (authorization!==attempt) return;
      cancel.disabled=true;
      const result=await api.oauthPoll(poll);
      cancel.disabled=false;
      if (result.pending) continue;
      if (link) {
        const refreshed = await api.me().catch(() => null);
        if (refreshed) state.user = refreshed;
        refreshSettingsProfileSection();
        message('第三方账号已绑定');
      } else {
        await setUser(result.user);
        maybePromptOAuthSetup(result.user);
      }
      return;
    }
    if (authorization===attempt) throw new Error('授权已过期，请重新发起');
  } catch (error) {
    if (authorization!==attempt) return;
    if (link || state.user) message(error.message || String(error),true);
    else $('login-error').textContent=error.message || String(error);
  } finally { finishAuthorization(attempt); }
}

for (const link of [false,true]) {
  const section=oauthUi(link);
  $(section+'-cancel').onclick=()=>{if (authorization?.link===link) finishAuthorization(authorization);};
  for (const button of $(section).querySelectorAll('[data-oauth-provider]')) {
    button.onclick=()=>void authorizeInBrowser(button.dataset.oauthProvider,link);
  }
}
void refreshAvailableOAuth();
void refreshAuthOptions();

$('login-form').onsubmit = async event => {
  event.preventDefault();
  cancelStartupRetry();
  const submit = $('auth-submit');
  if (submit.disabled) return;
  submit.disabled = true;
  $('login-error').textContent = '';
  try {
    const fd = Object.fromEntries(new FormData(event.target));
    if (state.authMode === 'emailLogin') {
      const user = await api.loginWithEmailCode({ email: fd.email, code: fd.code });
      event.target.reset();
      await setUser(user);
    } else if (state.authMode === 'reset') {
      await api.resetPassword({ email: fd.email, code: fd.code, newPassword: fd.password });
      event.target.reset();
      setAuthMode('login');
      message('密码已重置，请使用新密码登录');
    } else {
      const user = await api.auth(state.authMode === 'register' ? 'register' : 'login', fd);
      event.target.reset();
      await setUser(user);
    }
  } catch (error) {
    if (state.user) message(errorMessage(error), true);
    else $('login-error').textContent = errorMessage(error, '操作失败，请检查输入或服务端连接');
  } finally {
    submit.disabled = false;
  }
};

for (const navBtn of document.querySelectorAll('[data-tab]')) {
  navBtn.onclick = () => void navigateTo(() => showTab(navBtn.dataset.tab, { restoreDiscover: navBtn.dataset.tab === 'discover' }));
}
$('subscriptions-to-discover').onclick = () => void navigateTo(returnToDiscover);
let discoverSearchTimer = null;
$('discover-search').oninput = event => {
  state.discoverFilters.query = event.target.value;
  drawCards();
  if (discoverSearchTimer) clearTimeout(discoverSearchTimer);
  discoverSearchTimer = setTimeout(() => {
    if (state.tab === 'discover') void catalog(1).catch(() => {});
  }, 300);
};
$('logout').onclick = () => {
  if (!logoutArmed) {
    logoutArmed = true;
    $('logout').classList.add('is-confirming');
    $('logout-icon').replaceChildren(icons.createIcon('alert'));
    $('logout-label').textContent = '确认退出';
    logoutArmTimer = setTimeout(resetLogoutConfirm, 4000);
    return;
  }
  resetLogoutConfirm();
  toggleAccountMenu(false);
  void perform(async () => { await api.logout(); await setUser(null); });
};
$('reload').onclick = () => perform(() => catalog(state.discoverPage || 1, { force: true }));
$('import').onclick = () => perform(openMultiSourceImportModal);

api.onProgress(({ mode, completed, total }) => {
  if (window.mciiAllNodes?.onProgress?.({ mode, completed, total })) return;
  if (mode==='usage' && activeTest) {
    activeTest.ready=true;
    updateTestCancel(activeTest.area);
    if (activeTest.area==='details') $('details-test-progress').textContent=completed+' / '+total;
  }
  if (!$('batch-progress').hidden) $('batch-progress').textContent=completed+' / '+total;
  else if (mode==='publish' || state.tab==='compose') setProgressUI(mode === 'publish' ? 'publish-progress' : 'composition-progress', completed, total);
});


const contextMenu=$('context-menu');
function hideContextMenu(){ contextMenu.hidden=true; }
if (!api.isWeb) {
  document.addEventListener('keydown', event=>{
    const key=event.key.toLowerCase();
    const editable=event.target.closest('input,textarea,[contenteditable=true]');
    if (['f5','f7','f11','f12','browserrefresh','browserback','browserforward'].includes(key) ||
       (event.ctrlKey && (['r','l','u','p','s','o','j','-','=','0','+'].includes(key) || event.shiftKey && ['i','c','j'].includes(key) || key==='f' && !editable))) {
      event.preventDefault();
      event.stopPropagation();
    }
  },true);
  document.addEventListener('contextmenu',event=>{
    event.preventDefault();
    const input=event.target.closest('input:not([type=password]),textarea,[contenteditable=true]');
    const card=event.target.closest('[data-source-id],.node-card,.mine-card');
    const items=[];
    const add=(label,icon,action)=>{
      const button=element('button',null,'context-action');
      button.type='button';
      button.append(icons.createIcon(icon),element('span',label));
      button.onclick=()=>{hideContextMenu();action();};
      items.push(button);
    };
    if (input) {
      add('全选','check',()=>{input.focus();input.select?.();});
      if (typeof input.selectionStart==='number' && input.selectionEnd>input.selectionStart) {
        add('复制','copy',()=>void api.copy(input.value.slice(input.selectionStart,input.selectionEnd)));
      }
      if (!input.readOnly && !input.disabled && api.paste) add('粘贴','copy',()=>void api.paste().then(text=>{
        input.focus();
        input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }).catch(error=>message(String(error.message || error),true)));
    } else if (card) {
      for (const control of card.querySelectorAll('button[data-tip]:not(:disabled)')) {
        if (control.matches('.fav-btn,.provider-link')) continue;
        add(control.dataset.tip,'chevronRight',()=>control.click());
      }
    } else if (state.tab==='discover' && state.user && !event.target.closest('.app-modal-backdrop,.titlebar')) {
      add('刷新订阅','refresh',()=>$('reload').click());
    }
    if (!items.length) return hideContextMenu();
    contextMenu.replaceChildren(...items);
    contextMenu.hidden=false;
    const box=contextMenu.getBoundingClientRect();
    const anchor=event.target.getBoundingClientRect();
    contextMenu.style.left=Math.max(6,Math.min(event.clientX || anchor.left,innerWidth-box.width-6))+'px';
    contextMenu.style.top=Math.max(46,Math.min(event.clientY || anchor.bottom,innerHeight-box.height-6))+'px';
    items[0].focus();
  });
  document.addEventListener('pointerdown',event=>{if (!contextMenu.contains(event.target)) hideContextMenu();});
  window.addEventListener('resize',hideContextMenu);
}

/* ---------------- Spotlight Onboarding Tutorial (Zero Upload Demo) ---------------- */

const tourLayer = $('tour-layer');
const tourSpotlight = $('tour-spotlight');
const tourCard = $('tour-card');
let tourActive = false;
let tourIndex = 0;
let tourSnapshot = null;

const DESKTOP_TOUR_STEPS = [
  {
    icon: 'compass',
    title: '欢迎使用 MCII 节点共享',
    lead: '1 分钟了解核心流程：从发现节点、组合成专属订阅，到本机代理与导出使用。',
    points: [
      '左侧导航分为「节点发现」「本地代理」「订阅与分享」三个清晰分区',
      '桌面端支持离线预设策略组、本机 Mihomo 实测与系统代理接管',
      '随时可在左下角头像菜单中点击「使用教程」再次打开本引导'
    ],
    example: '示例流程：发现订阅挑选来源 → 加入组合工作台 → 绑定规则并保存 → 在我的订阅随时导出',
    actionHint: '按下一步继续，或按 ESC 随时退出教程',
    target: '.sidebar nav'
  },
  {
    icon: 'discover',
    title: '第一步：发现订阅',
    lead: '浏览社区成员分享并完成实测验证的可用节点来源。',
    points: [
      '支持按出口国家多选、提供者筛选以及只看收藏提供者过滤',
      '每张卡片直接显示提供者自测率、近期用户可用率及剩余流量进度条',
      '点开订阅详情可按单节点测速，或勾选加入组合工作台'
    ],
    example: '推荐做法：先勾选 1–2 个高可用来源，也可以点进详情精细挑选节点。',
    actionHint: '高亮区域为目录筛选栏，支持多国旗筛选与可用度优先排序',
    tab: 'discover',
    target: '#discover .filter-bar'
  },
  {
    icon: 'compose',
    title: '第二步：组合工作台（演示订阅）',
    lead: '已为你填入一份纯本地演示组合，展示如何拼装第一个测试订阅。',
    points: [
      '可自由混搭多个来源的节点，并切换「按来源」或「全部已选节点」视图',
      '保存前可选择绑定的分流规则配方（含自动国家分组如 🇯🇵 日本组 / 🇺🇸 美国组）',
      '本步骤仅作本地界面展示，不会向服务器上传或保存任何数据'
    ],
    example: '演示操作：工作台已加载「教程示例来源（2 节点）」，底部保存栏可一键存为「我的订阅」。',
    actionHint: '实际使用时填写名称后点击「保存订阅」即可生成托管订阅链接',
    tab: 'compose',
    setup: () => injectTourComposeDemo(),
    target: '#compose-sources-view'
  },
  {
    icon: 'activity',
    title: '第三步：代理与分流控制',
    lead: '一站式接管本地代理运行状态、出站模式与系统网络设置。',
    points: [
      '未启动代理时也可以提前调整「规则分流 / 全局代理 / 直接连接」出站模式',
      '启动后实时查看上传/下载速率折线、活跃连接与当前出口 IP 质量',
      '支持 Windows 系统代理及管理员模式下的 TUN 虚拟网卡全局接管'
    ],
    example: '小技巧：切到「直接连接」可让流量绕过代理节点；日常推荐使用「规则分流」。',
    actionHint: '高亮面板可直接启动/暂停代理并切换出站模式',
    tab: 'proxy',
    target: '#proxy .proxy-dashboard'
  },
  {
    icon: 'layers',
    title: '第四步：策略组选路与测速',
    lead: '所有分组与节点卡片均支持在启动前后自由测速和预设选路。',
    points: [
      '点击各分组右上角闪电按钮可并发测速所有子组与节点并自动优选延迟最低线路',
      '「自动选择」与「🇺🇸 美国组 / 🇯🇵 日本组」等国家分组会自动更新延迟与当前节点',
      '支持点击右上角三点菜单调节卡片尺寸、排列列数、视图风格与图标样式'
    ],
    example: '示例：离线预设好的节点会在启动代理后自动应用到对应的运行策略组。',
    actionHint: '右侧或下方即为策略组网格，可直接点击闪电图标测速',
    tab: 'proxy-groups',
    target: '#proxy-groups-list'
  },
  {
    icon: 'publish',
    title: '第五步：如何提供与分享节点',
    lead: '你也可以作为提供者将闲置订阅或节点列表分享给社区（仅两步向导）。',
    points: [
      '第 1 步填写 HTTPS 订阅链接或粘贴 V2Ray / Clash 节点列表，高级区可设过滤词与人数上限',
      '第 2 步预览解析结果并完成本机实测（至少 1 个节点可用）即可发布',
      '原始订阅链接绝不会展示给他人；支持一键上架/下架切换，删除前需二次点击确认'
    ],
    example: '隐私保护：编辑来源时若仅改名、限流或切换上架状态，可直接保存，无需重测。',
    actionHint: '点击右上角「发布新来源」即可打开两步发布向导',
    tab: 'publish',
    target: '#open-publish-modal'
  },
  {
    icon: 'subscriptions',
    title: '第六步：我的订阅与多方式导出',
    lead: '创建后的订阅会集中展示在此，并支持多种导出与导入方式。',
    points: [
      '这里为你展示了 1 张本地「首个测试订阅（教程演示）」卡片（结束教程即自动消失）',
      '点击卡片即可切换当前使用订阅；点击操作栏导出图标打开多格式导出弹窗',
      '支持：导出 Clash YAML、导出 V2Ray Base64 .txt、复制分享链接、复制订阅链接及 clash:// 一键导入'
    ],
    example: '全部完成！结束本教程后演示数据将自动清理，你可以立即去「发现订阅」开始组合。',
    actionHint: '点击「完成教程」退出引导并自动清理本次本地演示数据',
    tab: 'subscriptions',
    setup: () => injectTourSubscriptionDemo(),
    target: '#subscriptions-list [data-tour-demo="1"]'
  }
];

const WEB_TOUR_STEPS = [
  {
    icon: 'compass',
    title: '欢迎使用 MCII 节点共享网页版',
    lead: '1 分钟了解网页版核心流程：无需安装，即可浏览节点、预览策略组与规则并导出订阅。',
    points: [
      '左侧导航（手机端为底部导航与抽屉）包含「节点发现」「策略预览」「订阅与分享」三个分区',
      '点击顶栏下载图标可随时获取 Windows 桌面客户端，解锁机房质量、本机测速、发布来源与无限订阅',
      '随时可在账号菜单中点击「使用教程」再次打开本引导'
    ],
    example: '推荐路径：发现订阅挑选来源 → 加入组合工作台 → 绑定规则并保存 → 在我的订阅导出使用',
    actionHint: '按下一步继续，或按 ESC 随时退出教程',
    target: () => (window.innerWidth <= 768 ? '#mobile-bottom-bar' : '.sidebar nav')
  },
  {
    icon: 'discover',
    title: '第一步：发现订阅',
    lead: '浏览社区成员分享并完成实测验证的可用节点来源。',
    points: [
      '支持按出口国家多选、提供者筛选以及只看收藏提供者过滤',
      '每张卡片直接显示提供者自测率、近期用户可用率（百分比）及剩余流量进度条',
      '点开订阅详情可查看节点提供者延迟与用户均值；机房类型与出口质量需在桌面客户端查看'
    ],
    example: '小技巧：先勾选 1–2 个高可用来源，也可以点进详情精细挑选具体节点。',
    actionHint: '高亮区域为目录筛选栏，支持多国旗筛选与可用度优先排序',
    tab: 'discover',
    target: '#discover .filter-bar'
  },
  {
    icon: 'compose',
    title: '第二步：组合工作台（演示订阅）',
    lead: '已为你填入一份纯本地演示组合，展示如何拼装第一个测试订阅。',
    points: [
      '支持混搭多个来源的节点（单条订阅最多 30 个来源 / 2000 个导出节点）',
      '网页版最多可新建 3 条订阅，已创建的订阅仍可随时编辑、刷新与导出',
      '本步骤仅作本地界面展示，不会向服务器上传或保存任何数据'
    ],
    example: '演示操作：工作台已加载「教程示例来源（2 节点）」，底部保存栏可一键存为「我的订阅」。',
    actionHint: '实际使用时填写名称并选择绑定的规则配方，点击「保存订阅」即可生成订阅链接',
    tab: 'compose',
    setup: () => injectTourComposeDemo(),
    target: '#compose-sources-view'
  },
  {
    icon: 'layers',
    title: '第三步：策略组预览',
    lead: '查看你的订阅生成的策略组结构、自动国家分组与节点分布。',
    points: [
      '有多条订阅时可在右上角切换不同订阅进行预览，并支持搜索分组或节点',
      '点击右上角三点菜单可调节卡片尺寸、排列列数、视图风格与图标样式',
      '如需本机并发测速、实时代理与 TUN 虚拟网卡，请下载桌面客户端体验'
    ],
    example: '提示：保存订阅或调整规则配置后，刷新此页即可实时看到最新的分组结构。',
    actionHint: '下方即为策略组只读预览区域',
    tab: 'proxy-groups',
    target: '#proxy-groups-list'
  },
  {
    icon: 'rules',
    title: '第四步：规则配置',
    lead: '预览官方默认分流规则配方，或创建属于你的个人规则配置。',
    points: [
      '官方默认规则开箱即用，自动生成带国旗的国家分组与常用分流策略',
      '可复制官方配方后自由编辑 DNS、策略组与分流规则，保存订阅时直接绑定'
    ],
    example: '建议：初次使用直接绑定「官方默认规则」，有进阶分流需求再复制为私人规则微调。',
    actionHint: '左侧列表可切换官方默认与个人规则配置',
    tab: 'rules',
    target: '#rules-list'
  },
  {
    icon: 'subscriptions',
    title: '第五步：我的订阅与多方式导出',
    lead: '创建后的订阅会集中展示在此，并支持多种导出与导入方式。',
    points: [
      '这里为你展示了 1 张本地「首个测试订阅（教程演示）」卡片（结束教程即自动消失）',
      '支持导出 Clash YAML、V2Ray Base64、复制公网订阅链接、二维码扫码及 clash:// 一键导入',
      '如需发布或管理自己的节点来源（需本机实测后上传），请在桌面客户端操作'
    ],
    example: '全部完成！结束本教程后演示数据将自动清理，你可以立即去「发现订阅」开始组合。',
    actionHint: '点击「完成教程」退出引导并自动清理本次本地演示数据',
    tab: 'subscriptions',
    setup: () => injectTourSubscriptionDemo(),
    target: '#subscriptions-list [data-tour-demo="1"]'
  }
];

const TOUR_STEPS = api.isWeb ? WEB_TOUR_STEPS : DESKTOP_TOUR_STEPS;

function ensureTourSnapshot() {
  if (tourSnapshot) return;
  tourSnapshot = {
    composeSources: new Map(state.compose.sources),
    composeTitle: $('save-form').elements.title.value,
    subscriptions: [...state.subscriptions],
    activeSubscriptionId: state.activeSubscriptionId
  };
}

function injectTourComposeDemo() {
  ensureTourSnapshot();
  state.compose.sources = new Map([[
    'tour-demo-source',
    {
      id: 'tour-demo-source',
      title: '教程示例来源（仅本地展示）',
      provider: 'MCII 引导演示',
      version: 1,
      status: 'current',
      kind: 'url',
      fetchedAt: new Date().toISOString(),
      availableNodes: [],
      selectedEntries: [
        {
          id: 'tour-node-jp',
          name: '🇯🇵 日本演示节点 01',
          country: 'JP',
          status: 'available',
          config: { type: 'vless', name: '🇯🇵 日本演示节点 01', server: 'jp-demo.example', port: 443, uuid: '11111111-1111-1111-1111-111111111111' }
        },
        {
          id: 'tour-node-us',
          name: '🇺🇸 美国演示节点 02',
          country: 'US',
          status: 'available',
          config: { type: 'ss', name: '🇺🇸 美国演示节点 02', server: 'us-demo.example', port: 443, cipher: 'aes-128-gcm', password: 'demo' }
        }
      ]
    }
  ]]);
  $('save-form').elements.title.value = '我的首个测试订阅（演示）';
}

function injectTourSubscriptionDemo() {
  ensureTourSnapshot();
  tourSnapshot.subscriptions = (state.subscriptions || []).filter(s => !s.isTourDemo);
  const demoSub = {
    id: 'tour-demo-sub',
    title: '首个测试订阅（教程演示）',
    profile_id: 0,
    source_ids: ['tour-demo-source'],
    updated_at: new Date().toISOString(),
    url: 'https://demo.local/sub/tour-example',
    isTourDemo: true,
    demoNodes: [
      { type: 'vless', name: '🇯🇵 日本演示节点 01', server: 'jp-demo.example', port: 443, uuid: '11111111-1111-1111-1111-111111111111' },
      { type: 'ss', name: '🇺🇸 美国演示节点 02', server: 'us-demo.example', port: 443, cipher: 'aes-128-gcm', password: 'demo' }
    ]
  };
  state.subscriptions = [demoSub, ...tourSnapshot.subscriptions];
}

function cleanupTourDemo(silent = false) {
  if (!tourActive && !tourSnapshot) return;
  tourActive = false;
  if (tourLayer) tourLayer.hidden = true;
  if (tourSnapshot) {
    state.compose.sources = new Map(tourSnapshot.composeSources);
    state.compose.sources.delete('tour-demo-source');
    if ($('save-form')?.elements?.title) {
      $('save-form').elements.title.value = tourSnapshot.composeTitle || '';
    }
    state.subscriptions = tourSnapshot.subscriptions.filter(s => !s.isTourDemo);
    state.activeSubscriptionId = tourSnapshot.activeSubscriptionId;
    tourSnapshot = null;
  } else {
    state.compose.sources.delete('tour-demo-source');
    state.subscriptions = (state.subscriptions || []).filter(s => !s.isTourDemo);
  }
  if (!silent) {
    drawBasket();
    drawWorkspace();
    renderSubscriptionsCards();
  }
}

function positionTourSpotlight(targetSelector) {
  if (!tourActive || tourLayer.hidden) return;
  const resolvedSelector = typeof targetSelector === 'function' ? targetSelector() : targetSelector;
  const el = resolvedSelector ? document.querySelector(resolvedSelector) : null;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let rect = null;
  if (el && el.getClientRects().length > 0) {
    el.closest('.is-head-entering')?.classList.remove('is-head-entering');
    el.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    const raw = el.getBoundingClientRect();
    if (raw.width > 0 && raw.height > 0) {
      const pad = 6;
      const minTop = el.closest('.titlebar') ? 4 : 48;
      const top = Math.max(minTop, raw.top - pad);
      const left = Math.max(6, raw.left - pad);
      const right = Math.min(vw - 6, raw.right + pad);
      const bottom = Math.min(vh - 6, Math.max(top + 28, raw.bottom + pad));
      rect = {
        top: Math.round(top),
        left: Math.round(left),
        width: Math.max(40, Math.round(right - left)),
        height: Math.max(34, Math.round(bottom - top))
      };
    }
  }

  if (rect) {
    tourSpotlight.hidden = false;
    tourSpotlight.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    tourSpotlight.style.top = '0px';
    tourSpotlight.style.left = '0px';
    tourSpotlight.style.width = rect.width + 'px';
    tourSpotlight.style.height = rect.height + 'px';
  } else {
    tourSpotlight.hidden = true;
  }

  const cardW = Math.min(460, vw - 32);
  tourCard.style.width = cardW + 'px';
  const cardH = tourCard.offsetHeight || 360;
  let top = Math.max(48, (vh - cardH) / 2);
  let left = Math.max(16, (vw - cardW) / 2);

  if (rect) {
    const spaceRight = vw - (rect.left + rect.width) - 18;
    const spaceLeft = rect.left - 18;
    const spaceBottom = vh - (rect.top + rect.height) - 18;
    const spaceTop = rect.top - 52;
    if (spaceRight >= cardW) {
      left = rect.left + rect.width + 14;
      top = Math.min(Math.max(48, rect.top), Math.max(48, vh - cardH - 16));
    } else if (spaceBottom >= cardH) {
      top = rect.top + rect.height + 14;
      left = Math.min(Math.max(16, rect.left), Math.max(16, vw - cardW - 16));
    } else if (spaceTop >= cardH) {
      top = rect.top - cardH - 14;
      left = Math.min(Math.max(16, rect.left), Math.max(16, vw - cardW - 16));
    } else if (spaceLeft >= cardW) {
      left = rect.left - cardW - 14;
      top = Math.min(Math.max(48, rect.top), Math.max(48, vh - cardH - 16));
    } else {
      top = Math.max(48, Math.min(vh - cardH - 16, vh - cardH - 24));
      left = Math.max(16, vw - cardW - 24);
    }
  }
  tourCard.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
}

async function goToTourStep(idx) {
  if (!tourActive) return;
  tourIndex = Math.max(0, Math.min(TOUR_STEPS.length - 1, idx));
  const step = TOUR_STEPS[tourIndex];

  if (step.tab && state.tab !== step.tab) {
    await showTab(step.tab, { restoreDiscover: step.tab === 'discover', fromTour: true });
  }
  if (typeof step.setup === 'function') {
    step.setup();
    if (step.tab === 'compose') { drawBasket(); drawWorkspace(); }
    if (step.tab === 'subscriptions') renderSubscriptionsCards();
  } else if (tourSnapshot) {
    if (step.tab === 'compose') {
      state.compose.sources = new Map(tourSnapshot.composeSources);
      drawBasket();
      drawWorkspace();
    } else if (step.tab === 'subscriptions') {
      state.subscriptions = tourSnapshot.subscriptions.filter(s => !s.isTourDemo);
      renderSubscriptionsCards();
    }
  }

  $('tour-step-icon').replaceChildren(icons.createIcon(step.icon));
  $('tour-title').textContent = step.title;
  $('tour-lead').textContent = step.lead;
  $('tour-points').replaceChildren(...step.points.map(txt => element('li', txt)));
  const exampleEl = $('tour-example');
  if (step.example) {
    exampleEl.hidden = false;
    exampleEl.textContent = step.example;
  } else {
    exampleEl.hidden = true;
    exampleEl.textContent = '';
  }
  $('tour-action-hint').textContent = step.actionHint || '';
  $('tour-progress').textContent = `${tourIndex + 1} / ${TOUR_STEPS.length}`;
  $('tour-prev').disabled = tourIndex === 0;
  $('tour-next').textContent = tourIndex === TOUR_STEPS.length - 1 ? '完成教程' : '下一步';

  tourLayer.hidden = false;
  requestAnimationFrame(() => positionTourSpotlight(step.target));
  setTimeout(() => {
    if (tourActive && !tourLayer.hidden && TOUR_STEPS[tourIndex] === step) {
      positionTourSpotlight(step.target);
    }
  }, 180);
}

function endTour(markDone = true) {
  if (markDone && state.user?.id) {
    try { localStorage.setItem('mcii:tourDone:' + state.user.id, '1'); } catch {}
  }
  cleanupTourDemo(false);
  if (state.updateInfo?.hasUpdate && !state.updateHasNotified && state.settings.autoCheckUpdate !== false) {
    pushUpdateAvailableToast(state.updateInfo);
  }
}

function startTour({ manual = false } = {}) {
  if (!state.user) return;
  hideTooltip();
  closeSettingsModal();
  closePublishModal();
  closeExportModal();
  ensureTourSnapshot();
  tourActive = true;
  if (manual) tourIndex = 0;
  void goToTourStep(0);
}

$('tour-prev').onclick = () => { if (tourIndex > 0) void goToTourStep(tourIndex - 1); };
$('tour-next').onclick = () => {
  if (tourIndex < TOUR_STEPS.length - 1) void goToTourStep(tourIndex + 1);
  else endTour(true);
};
$('tour-close').onclick = () => endTour(true);
window.addEventListener('resize', () => {
  if (tourActive && !tourLayer.hidden) positionTourSpotlight(TOUR_STEPS[tourIndex]?.target);
});

/* Global keyboard shortcuts */
document.addEventListener('keydown', event => {
  if (tourActive && !tourLayer.hidden) {
    if (event.key === 'Escape') { event.preventDefault(); endTour(true); return; }
    if (event.key === 'ArrowRight' || (event.key === 'Enter' && !event.target.closest('button'))) {
      event.preventDefault();
      $('tour-next').click();
      return;
    }
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      $('tour-prev').click();
      return;
    }
  }
  if (event.key === 'Escape') {
    if (!contextMenu.hidden) { hideContextMenu(); return; }
    if (!accountMenu.hidden) { toggleAccountMenu(false,true); return; }
    if (dragSelection) { stopMarquee(true); return; }
    if (!exportModal.hidden) { closeExportModal(); return; }
    if (!engineModal.hidden) { closeEngineModal(); return; }
    if (!settingsModal.hidden) { closeSettingsModal(); return; }
    if (!modalBackdrop.hidden) { closeModal(false); return; }
    if (!publishModal.hidden) { closePublishModal(); return; }
    if (!themeMenu.hidden) { toggleThemeMenu(false, true); return; }
    if (proxyPrefsMenu && !proxyPrefsMenu.hidden) { toggleProxyPrefsMenu(false); return; }
    for (const ctrl of pickerControllers) {
      if (!ctrl.panel.hidden) { ctrl.panel.hidden = true; ctrl.btn.setAttribute('aria-expanded', 'false'); return; }
    }
    if (!providerMenu.hidden) { providerMenu.hidden = true; $('provider-picker-btn').setAttribute('aria-expanded', 'false'); return; }
    for (const menu of document.querySelectorAll('.custom-select-menu')) {
      if (!menu.hidden) {
        menu.hidden = true;
        menu.previousElementSibling?.setAttribute('aria-expanded', 'false');
        menu.previousElementSibling?.focus();
        return;
      }
    }
    if (!sourceSharesModal.hidden) { closeSourceSharesModal(); return; }
    if (!oauthSetupModal.hidden) { skipOAuthSetup(); return; }
    if (state.tab==='details' && state.detailPicked.size) {
      changeDetailsSelection('clear');
      return;
    }
    if (state.tab==='discover' && state.chosen.size) { state.chosen.clear(); drawCards(); return; }
    if (!tooltipEl.hidden) { hideTooltip(); return; }
    if (!sourceHoverEl.hidden) { hideSourceHoverCard(); return; }
    if ((state.tab === 'details' || state.tab === 'compose') && !event.target.matches('input, textarea, select')) {
      void navigateTo(returnToDiscover);
    }
    return;
  }
  if (event.altKey && event.key === 'ArrowLeft' && (state.tab === 'details' || state.tab === 'compose')) {
    event.preventDefault();
    void navigateTo(returnToDiscover);
  }
});

/* ---------------- OAuth Post-Login Optional Setup & Private Source Sharing ---------------- */

const oauthSetupModal = $('oauth-setup-modal');
const oauthSetupForm = $('oauth-setup-form');

function closeOAuthSetupModal() {
  oauthSetupModal.hidden = true;
  oauthSetupForm.reset();
  $('oauth-setup-error').textContent = '';
}

function skipOAuthSetup() {
  if (state.user?.id) {
    try { localStorage.setItem('mcii:oauthSetupSkipped:' + state.user.id, '1'); } catch {}
  }
  closeOAuthSetupModal();
}

function maybePromptOAuthSetup(user) {
  if (!user || (user.hasPassword && user.email)) return;
  try {
    if (localStorage.getItem('mcii:oauthSetupSkipped:' + user.id)) return;
  } catch {}
  oauthSetupForm.reset();
  $('oauth-setup-error').textContent = '';
  $('oauth-setup-email').value = user.email || '';
  $('oauth-setup-code-row').hidden = !state.authOptions?.emailEnabled;
  oauthSetupModal.hidden = false;
}

$('oauth-setup-close').onclick = skipOAuthSetup;
$('oauth-setup-skip').onclick = skipOAuthSetup;
oauthSetupModal.addEventListener('pointerdown', event => {
  if (event.target === oauthSetupModal) skipOAuthSetup();
});

$('oauth-setup-send-code').onclick = async () => {
  const email = $('oauth-setup-email').value.trim();
  const errEl = $('oauth-setup-error');
  errEl.textContent = '';
  if (!email) { errEl.textContent = '请先填写邮箱地址'; return; }
  const btn = $('oauth-setup-send-code');
  btn.disabled = true;
  try {
    const res = await api.sendBindEmailCode({ email });
    startCodeCooldown(btn, res?.cooldown || 60);
    message('验证码已发送到邮箱');
  } catch (err) {
    btn.disabled = false;
    errEl.textContent = errorMessage(err, '发送验证码失败');
  }
};

oauthSetupForm.onsubmit = async event => {
  event.preventDefault();
  const errEl = $('oauth-setup-error');
  errEl.textContent = '';
  const email = $('oauth-setup-email').value.trim();
  const code = $('oauth-setup-code').value.trim();
  const password = $('oauth-setup-password').value;
  const confirmPwd = $('oauth-setup-password-confirm').value;

  if (!email && !password) {
    skipOAuthSetup();
    return;
  }
  if (password) {
    if (password.length < 8) { errEl.textContent = '密码长度至少 8 位'; return; }
    if (password !== confirmPwd) { errEl.textContent = '两次输入的密码不一致'; return; }
  }
  const saveBtn = $('oauth-setup-save');
  saveBtn.disabled = true;
  try {
    if (email && email !== (state.user?.email || '')) {
      if (state.authOptions?.emailEnabled) {
        if (!/^\d{6}$/.test(code)) { errEl.textContent = '请输入 6 位邮箱验证码'; saveBtn.disabled = false; return; }
        const updated = await api.bindEmail({ email, code });
        state.user = { ...state.user, ...updated };
      } else {
        const updated = await api.updateProfile({ displayName: state.user.display_name, email });
        state.user = { ...state.user, ...updated };
      }
    }
    if (password) {
      const updated = await api.changePassword({ newPassword: password });
      state.user = { ...state.user, ...updated, hasPassword: true };
    }
    try { localStorage.setItem('mcii:oauthSetupSkipped:' + state.user.id, '1'); } catch {}
    closeOAuthSetupModal();
    message('账号安全设置已保存');
  } catch (err) {
    errEl.textContent = errorMessage(err, '保存失败，请检查输入');
  } finally {
    saveBtn.disabled = false;
  }
};

const sourceSharesModal = $('source-shares-modal');
let activeShareSource = null;
let activeShareLimit = 200;
let shareRemoveArmed = { id: null, timer: null };

function resetShareRemoveArm() {
  if (shareRemoveArmed.timer) clearTimeout(shareRemoveArmed.timer);
  shareRemoveArmed = { id: null, timer: null };
  for (const btn of $('source-shares-list').querySelectorAll('.share-rm-btn.is-confirming')) {
    btn.classList.remove('is-confirming');
    btn.textContent = '移除';
  }
}

function closeSourceSharesModal() {
  resetShareRemoveArm();
  sourceSharesModal.hidden = true;
  activeShareSource = null;
  $('source-shares-error').textContent = '';
  $('source-shares-input').value = '';
}

function renderSourceSharesList(items, limit = activeShareLimit) {
  activeShareLimit = Number(limit) > 0 ? Number(limit) : 200;
  resetShareRemoveArm();
  const list = $('source-shares-list');
  const countEl = $('source-shares-count');
  countEl.textContent = `已共享 ${items.length} / ${activeShareLimit} 位用户`;
  if (!items.length) {
    list.replaceChildren(element('p', '暂未添加共享用户。', 'empty'));
    return;
  }
  list.replaceChildren(...items.map(item => {
    const row = element('div', null, 'share-user-row');
    const meta = element('div', null, 'share-user-meta');
    const av = avatarBadge(item.displayName || item.username, item.accountId, item.avatar);
    av.classList.add('avatar-xs');
    const names = element('div', null, 'share-user-names');
    names.append(
      element('strong', item.displayName || item.username),
      element('span', `@${item.username} · ID #${item.accountId}`)
    );
    meta.append(av, names);
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'danger-soft compact-btn share-rm-btn';
    rmBtn.textContent = '移除';
    rmBtn.onclick = () => {
      if (shareRemoveArmed.id !== item.accountId) {
        resetShareRemoveArm();
        rmBtn.classList.add('is-confirming');
        rmBtn.textContent = '确认移除';
        shareRemoveArmed = {
          id: item.accountId,
          timer: setTimeout(resetShareRemoveArm, 4000)
        };
        return;
      }
      resetShareRemoveArm();
      void perform(async () => {
        await api.removeSourceShare(activeShareSource.id, item.accountId);
        const next = await api.sourceShares(activeShareSource.id);
        renderSourceSharesList(next.items || [], next.limit);
        void mine();
      });
    };
    row.append(meta, rmBtn);
    return row;
  }));
}

async function openSourceSharesModal(sourceItem) {
  activeShareSource = sourceItem;
  $('source-shares-title').textContent = `私密共享 · ${sourceItem.title}`;
  $('source-shares-subtitle').textContent = sourceItem.is_private
    ? '该来源为私密状态，仅你和以下用户可见，并出现在对方「专属」筛选中。'
    : '可提前配置共享名单；当来源切换为私密后仅你和以下用户可见。';
  $('source-shares-error').textContent = '';
  $('source-shares-input').value = '';
  $('source-shares-list').replaceChildren(element('p', '加载中…', 'empty'));
  sourceSharesModal.hidden = false;
  try {
    const data = await api.sourceShares(sourceItem.id);
    if (activeShareSource?.id === sourceItem.id) {
      renderSourceSharesList(data.items || [], data.limit);
    }
  } catch (err) {
    $('source-shares-error').textContent = errorMessage(err, '加载共享列表失败');
  }
}

$('source-shares-close').onclick = closeSourceSharesModal;
$('source-shares-done').onclick = closeSourceSharesModal;
sourceSharesModal.addEventListener('pointerdown', event => {
  if (event.target === sourceSharesModal) closeSourceSharesModal();
});
$('source-shares-form').onsubmit = async event => {
  event.preventDefault();
  if (!activeShareSource) return;
  const target = $('source-shares-input').value.trim();
  const errEl = $('source-shares-error');
  errEl.textContent = '';
  if (!target) { errEl.textContent = '请输入用户 ID 或 @用户名'; return; }
  const btn = $('source-shares-add-btn');
  btn.disabled = true;
  try {
    await api.addSourceShare(activeShareSource.id, target);
    $('source-shares-input').value = '';
    const data = await api.sourceShares(activeShareSource.id);
    renderSourceSharesList(data.items || [], data.limit);
    void mine();
    message('已添加共享用户');
  } catch (err) {
    errEl.textContent = errorMessage(err, '添加共享失败');
  } finally {
    btn.disabled = false;
  }
};

function disableFormAutofill(root = document) {
  for (const form of root.querySelectorAll('form')) {
    form.setAttribute('autocomplete', 'off');
  }
  for (const input of root.querySelectorAll('input')) {
    const type = (input.type || 'text').toLowerCase();
    if (type === 'password') {
      input.setAttribute('autocomplete', 'new-password');
    } else if (['text', 'email', 'search', 'url', 'tel'].includes(type)) {
      input.setAttribute('autocomplete', 'off');
      input.setAttribute('autocorrect', 'off');
      input.setAttribute('autocapitalize', 'off');
      input.setAttribute('spellcheck', 'false');
    }
  }
}
disableFormAutofill();

async function copyOwnUserId() {
  if (!state.user?.id) return;
  const idText = String(state.user.id);
  try {
    await api.copy(idText);
    message('用户 ID 已复制，可发给好友用于私密共享');
  } catch {
    message(`你的用户 ID 是 #${idText}`);
  }
}
const accCopyIdBtn = $('account-copy-id-btn');
if (accCopyIdBtn) {
  accCopyIdBtn.onclick = ev => {
    ev.stopPropagation();
    void copyOwnUserId();
  };
}
const settingsCopyIdBtn = $('settings-copy-id-btn');
if (settingsCopyIdBtn) {
  settingsCopyIdBtn.onclick = () => void copyOwnUserId();
}

window.addEventListener('pagehide', () => {
  if (state.user) flushUserTestCache(state.user.id);
});

let startupRetryTimer = null;
let startupRetryStopped = false;
function cancelStartupRetry() {
  startupRetryStopped = true;
  if (startupRetryTimer) {
    clearTimeout(startupRetryTimer);
    startupRetryTimer = null;
  }
}
async function bootstrapSession() {
  const delays = [1500, 3000, 5000];
  const splashText = $('boot-splash-text');
  if (api.isWeb) {
    const sp = new URLSearchParams(location.search);
    const oauthErr = sp.get('oauth_error');
    const oauthDone = sp.get('oauth_done');
    let pending = null;
    try {
      const rawPending = sessionStorage.getItem('mcii-web-oauth-pending');
      if (rawPending) {
        pending = JSON.parse(rawPending);
        sessionStorage.removeItem('mcii-web-oauth-pending');
      }
    } catch {}
    if (oauthErr || oauthDone) {
      try { history.replaceState(null, '', '/app'); } catch {}
    }
    if (oauthErr) {
      hideBootSplash();
      $('login').hidden = false;
      $('login-error').textContent = oauthErr;
      maybeShowWebClientNotice();
      return;
    }
    if (pending?.poll && (!pending.expiresAt || pending.expiresAt > Date.now())) {
      if (splashText) splashText.textContent = '正在完成第三方授权…';
      try {
        const result = await api.oauthPoll(pending.poll);
        if (pending.link) {
          const refreshed = await api.me().catch(() => null);
          if (refreshed) {
            await setUser(refreshed);
            message('第三方账号已绑定');
            return;
          }
        } else if (result?.user) {
          await setUser(result.user);
          maybePromptOAuthSetup(result.user);
          maybeShowWebClientNotice();
          return;
        }
      } catch (err) {
        hideBootSplash();
        $('login').hidden = false;
        $('login-error').textContent = errorMessage(err, '第三方授权失败，请重试');
        maybeShowWebClientNotice();
        return;
      }
    }
  }
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (startupRetryStopped || state.user) { hideBootSplash(); return; }
    try {
      const user = await api.me();
      if (startupRetryStopped || state.user) { hideBootSplash(); return; }
      if (user) {
        $('login-error').textContent = '';
        await setUser(user);
      } else {
        hideBootSplash();
        $('login').hidden = false;
      }
      if (api.isWeb) maybeShowWebClientNotice();
      return;
    } catch (error) {
      if (startupRetryStopped || state.user) { hideBootSplash(); return; }
      const msg = errorMessage(error, '无法连接服务端，请检查服务是否启动');
      $('login-error').textContent = msg;
      const transient = /无法连接|超时|Failed to fetch|NetworkError/i.test(msg);
      if (!transient || attempt === delays.length) {
        hideBootSplash();
        $('login').hidden = false;
        if (api.isWeb) maybeShowWebClientNotice();
        return;
      }
      if (splashText) splashText.textContent = '正在重新连接服务端…';
      await new Promise(resolve => {
        startupRetryTimer = setTimeout(() => { startupRetryTimer = null; resolve(); }, delays[attempt]);
      });
    }
  }
}
window.__mciiAppBridge = {
  state, element, button, message, openModal, perform, navigateTo, handleEngineError, showTab,
  drawBasket, drawWorkspace, composeUniqueTestableNodes, composePayloadSources, composeExportablePayloadSources,
  createCheckBtn, renderQualityBadges, openNodeDetailModal, bindCountryPicker, ALL_FILTER_COUNTRIES,
  setProgressUI, latencyLabel, time, errorMessage, saveNodeTestResult, scheduleSaveUserTestCache,
  flushUserTestCache, setUser, closeSettingsModal, refreshAuthOptions, refreshAvailableOAuth,
  indexProxyNodeMetaFromSources, sourcesForMeta, applyOfflineGroupSelectionsToLive, renderProxyStatus,
  hydrateIconSlots, loadJsonStorage, saveJsonStorage, setApiOriginGlobal: v => { apiOrigin = v; }
};
void bootstrapSession();
