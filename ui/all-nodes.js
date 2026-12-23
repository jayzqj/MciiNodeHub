'use strict';

(() => {
  const api = window.mcii;
  const icons = window.mciiIcons;
  const flags = window.mciiFlags;
  const ui = window.mciiUI;
  const pagination = window.mciiPagination;
  const bridge = window.__mciiAppBridge;
  if (!api || !bridge) return;

  const {
    state, element, button, message, openModal, perform, navigateTo, handleEngineError, showTab,
    drawBasket, drawWorkspace, composeUniqueTestableNodes, composePayloadSources, composeExportablePayloadSources,
    createCheckBtn, renderQualityBadges, openNodeDetailModal, bindCountryPicker, ALL_FILTER_COUNTRIES,
    setProgressUI, latencyLabel, time, errorMessage, saveNodeTestResult, scheduleSaveUserTestCache,
    setUser, closeSettingsModal, refreshAuthOptions, refreshAvailableOAuth,
    indexProxyNodeMetaFromSources, sourcesForMeta, applyOfflineGroupSelectionsToLive, renderProxyStatus,
    hydrateIconSlots, loadJsonStorage, saveJsonStorage, setApiOriginGlobal
  } = bridge;

  const $ = id => document.getElementById(id);
  const DEFAULT_API_ORIGIN = 'https://proxy.mcii.cc';
  const PACKED_SUB_MAP_PREFIX = 'mcii:packedPrivateSubMap:v1:';
  const EXIT_IP_KEEP_OPTIONS = [
    ['1', '仅留 1 个'],
    ['2', '保留 Top-2'],
    ['3', '保留 Top-3'],
    ['all', '全部不同入口']
  ];

  const ext = {
    maxCompositionSources: 30,
    maxCompositionNodes: 2000,
    packingPrivate: false,
    contextGen: 0,
    testLaunching: false,
    hasCache: false,
    syncing: false,
    testing: false,
    lastSyncedAt: null,
    sourcesCount: 0,
    countries: [],
    protocols: [],
    items: [],
    stats: {
      totalCount: 0,
      availableCount: 0,
      unavailableCount: 0,
      untestedCount: 0,
      preliminaryDedupRemoved: 0,
      exitIpDedupRemoved: 0,
      uniqueExitIpsCount: 0
    },
    filteredCount: 0,
    page: 1,
    pageSize: 50,
    totalPages: 1,
    picked: new Map(), // rowKey -> sourceId
    filters: {
      countries: [],
      provider: '',
      providerLabel: '',
      favorites: false,
      exclusive: false,
      protocol: '',
      q: '',
      preliminaryDedup: true,
      exitIpDedup: false,
      exitIpKeep: '1',
      statusFilter: 'all',
      sort: 'delay_asc'
    },
    querySeq: 0,
    providersCache: [],
    apiOriginInfo: {
      origin: DEFAULT_API_ORIGIN,
      defaultOrigin: DEFAULT_API_ORIGIN,
      isCustom: false,
      envLocked: false
    },
    storageInfo: {
      baseDir: '',
      defaultBaseDir: '',
      activeDir: '',
      isCustom: false,
      fileCount: 0,
      totalBytes: 0
    },
    storageBusy: false,
    storageInputDirty: false,
    mirrorSync: {
      enabled: false,
      origin: '',
      syncUpstreamToken: true,
      adminUsername: '',
      hasSession: false
    },
    mirrorBusy: false,
    mirrorInputDirty: false,
    pendingSettingsFocus: null
  };

  /* ---------------- Pure DOM Builders (Zero innerHTML, Zero Native Select/Checkbox) ---------------- */

  function makeIconSlot(name) {
    const span = document.createElement('span');
    span.dataset.iconSlot = name;
    span.setAttribute('aria-hidden', 'true');
    if (icons) span.append(icons.createIcon(name));
    return span;
  }

  function makeBtn({ id, cls = 'quiet compact-btn', icon = null, text = '', tip = '', tipSub = '', ariaLabel = '', hidden = false, disabled = false, attrs = {} }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (id) btn.id = id;
    if (cls) btn.className = cls;
    if (icon) btn.append(makeIconSlot(icon));
    if (text) btn.append(element('span', text));
    if (tip) btn.dataset.tip = tip;
    if (tipSub) btn.dataset.tipSub = tipSub;
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    if (hidden) btn.hidden = true;
    if (disabled) btn.disabled = true;
    for (const [k, v] of Object.entries(attrs)) btn.setAttribute(k, String(v));
    return btn;
  }

  const anSelectRegistry = new Map();

  function closeAllAnSelects(except = null) {
    for (const [id, inst] of anSelectRegistry.entries()) {
      if (id === except) continue;
      inst.menu.hidden = true;
      inst.trigger.setAttribute('aria-expanded', 'false');
    }
  }

  function createAnSelect({ id, options, value = '', ariaLabel = '', onChange }) {
    const wrap = element('div', null, 'custom-select-wrap compact-select');
    wrap.id = id;
    let current = String(value);
    let opts = options.map(([v, l]) => [String(v), String(l)]);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'custom-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const labelSpan = document.createElement('span');
    trigger.append(labelSpan, makeIconSlot('chevronDown'));

    const menu = element('div', null, 'custom-select-menu');
    menu.setAttribute('role', 'listbox');
    if (ariaLabel) menu.setAttribute('aria-label', ariaLabel);
    menu.hidden = true;

    const renderOptions = () => {
      const found = opts.find(([v]) => v === current) || opts[0];
      labelSpan.textContent = found ? found[1] : '请选择';
      if (ariaLabel) trigger.setAttribute('aria-label', `${ariaLabel}，${labelSpan.textContent}`);
      menu.replaceChildren();
      for (const [optVal, optLabel] of opts) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'custom-select-option';
        item.setAttribute('role', 'option');
        const selected = optVal === current;
        item.setAttribute('aria-selected', String(selected));
        item.textContent = optLabel;
        if (selected && icons) item.append(icons.createIcon('check'));
        item.onclick = () => {
          current = optVal;
          renderOptions();
          menu.hidden = true;
          trigger.setAttribute('aria-expanded', 'false');
          trigger.focus();
          onChange?.(current);
        };
        menu.append(item);
      }
    };

    trigger.onclick = () => {
      const opening = menu.hidden;
      closeAllAnSelects(opening ? id : null);
      if (opening) renderOptions();
      menu.hidden = !opening;
      trigger.setAttribute('aria-expanded', String(opening));
    };

    wrap.append(trigger, menu);
    renderOptions();

    const inst = {
      wrap, trigger, menu,
      getValue: () => current,
      setValue: next => { current = String(next); renderOptions(); },
      setOptions: (nextOpts, nextVal) => {
        opts = nextOpts.map(([v, l]) => [String(v), String(l)]);
        if (nextVal !== undefined) current = String(nextVal);
        renderOptions();
      }
    };
    anSelectRegistry.set(id, inst);
    return inst;
  }

  /* ---------------- Mount Extension DOM Anchors ---------------- */

  let protocolSelect = null;
  let sortSelect = null;
  let exitIpKeepSelect = null;

  function mountAllDom() {
    // 1. Sidebar Nav Entry (Desktop only)
    const discoverNav = document.querySelector('#main-sidebar [data-tab="discover"]');
    if (discoverNav && !$('an-nav-tab')) {
      const navBtn = document.createElement('button');
      navBtn.type = 'button';
      navBtn.id = 'an-nav-tab';
      navBtn.dataset.tab = 'all-nodes';
      navBtn.hidden = Boolean(api.isWeb);
      const ic = makeIconSlot('grid');
      ic.className = 'nav-icon';
      navBtn.append(ic, element('span', '全部节点'));
      navBtn.onclick = () => void navigateTo(() => showTab('all-nodes'));
      discoverNav.insertAdjacentElement('afterend', navBtn);
    }

    // 2. Main View Section <section id="all-nodes">
    const discoverView = $('discover');
    if (discoverView && !$('all-nodes')) {
      const section = document.createElement('section');
      section.id = 'all-nodes';
      section.className = 'view all-nodes-view';
      section.setAttribute('aria-labelledby', 'all-nodes-title');
      section.hidden = true;

      // Page Head
      const head = document.createElement('header');
      head.className = 'page-head an-page-head';
      const headLeft = document.createElement('div');
      const titleRow = element('div', null, 'page-title-row');
      const h1 = element('h1', '全部节点');
      h1.id = 'all-nodes-title';
      const cachePill = element('span', '尚未同步', 'status-pill');
      cachePill.id = 'an-cache-pill';
      cachePill.hidden = true;
      titleRow.append(h1, cachePill);
      const subP = element('p', '全站节点本地增量缓存，支持本机测速、真实出口 IP 择优去重与一键跨源组合。');
      subP.id = 'an-subtitle';
      headLeft.append(titleRow, subP);

      const headActions = element('div', null, 'page-head-actions an-head-actions');
      const mirrorBtn = document.createElement('button');
      mirrorBtn.type = 'button';
      mirrorBtn.id = 'an-mirror-sync-btn';
      mirrorBtn.className = 'quiet compact-btn an-mirror-btn';
      mirrorBtn.dataset.tip = '配置后，点击「增量同步 / 全量重拉」将自动联动触发自建服务器源站同步';
      const mDot = element('span', null, 'an-mirror-dot');
      mDot.setAttribute('aria-hidden', 'true');
      const mLbl = element('span', '自建服联动：未开启');
      mLbl.id = 'an-mirror-sync-label';
      mirrorBtn.append(mDot, mLbl);
      headActions.append(
        mirrorBtn,
        makeBtn({ id: 'an-sync-btn', cls: 'primary compact-btn', icon: 'refresh', text: '增量同步' }),
        makeBtn({ id: 'an-sync-force-btn', cls: 'quiet compact-btn', icon: 'rotateCcw', text: '全量重拉', tip: '忽略目录版本缓存，重新全量拉取全站节点' }),
        makeBtn({ id: 'an-open-storage-btn', cls: 'quiet compact-btn', icon: 'externalLink', text: '打开保存目录', tip: '在资源管理器中打开本地节点保存位置' }),
        makeBtn({ id: 'an-sync-cancel-btn', cls: 'danger-btn compact-btn', icon: 'stop', text: '停止同步', hidden: true })
      );
      head.append(headLeft, headActions);

      // Sync Progress Bar
      const syncProg = element('div', null, 'custom-progress-wrap an-progress-bar');
      syncProg.id = 'an-sync-progress';
      syncProg.hidden = true;
      const syncTrack = element('div', null, 'custom-progress-track');
      const syncFill = element('div', null, 'custom-progress-fill');
      syncFill.id = 'an-sync-progress-fill';
      syncTrack.append(syncFill);
      const syncText = element('span', '正在同步全站目录…', 'custom-progress-label');
      syncText.id = 'an-sync-progress-text';
      syncProg.append(syncTrack, syncText);

      // First-Run Empty Guide
      const guide = element('div', null, 'panel an-empty-guide');
      guide.id = 'an-empty-guide';
      guide.hidden = true;
      const guideIcon = element('div', null, 'an-empty-guide-icon');
      guideIcon.append(makeIconSlot('globeUnknown'));
      const guideCopy = element('div', null, 'an-empty-guide-copy');
      guideCopy.append(
        element('strong', '首次使用请先同步全站节点目录'),
        element('p', '同步完成后节点索引将缓存至本机磁盘，后续秒开检索、按本机实测出口 IP 去重与批量测速，增量同步仅拉取有更新的来源。', 'muted')
      );
      guide.append(guideIcon, guideCopy, makeBtn({ id: 'an-guide-sync-btn', cls: 'primary', icon: 'refresh', text: '立即同步全部节点' }));

      // 4-Stat KPI Strip
      const kpiStrip = element('div', null, 'an-kpi-strip');
      kpiStrip.id = 'an-kpi-strip';
      kpiStrip.setAttribute('role', 'group');
      kpiStrip.setAttribute('aria-label', '筛选节点统计');
      const makeKpi = (filterVal, cls, label, valId, subId, subDefault, tip = '') => {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = `an-kpi-card ${cls}`.trim();
        card.dataset.anKpiFilter = filterVal;
        card.setAttribute('aria-pressed', String(filterVal === 'all'));
        if (tip) card.dataset.tip = tip;
        const vEl = element('strong', '0');
        vEl.id = valId;
        const sEl = element('small', subDefault, 'muted');
        sEl.id = subId;
        card.append(element('span', label, 'an-kpi-label'), vEl, sEl);
        return card;
      };
      kpiStrip.append(
        makeKpi('all', 'is-active', '筛选后全部节点', 'an-stat-total', 'an-stat-total-sub', '去重后节点池'),
        makeKpi('only_available', 'is-pass', '本机测速可用', 'an-stat-available', 'an-stat-available-sub', '独立出口 IP 0 个'),
        makeKpi('hide_failed', 'is-fail', '本机测速不可用', 'an-stat-unavailable', 'an-stat-unavailable-sub', '超时或连接失败', '点击切换「隐藏测速失败」视图'),
        makeKpi('only_untested', 'is-untested', '本机未测速', 'an-stat-untested', 'an-stat-untested-sub', '本机未测视为不可用')
      );

      // Dual-Row Filter & Dedup Toolbar
      const toolbar = element('div', null, 'an-toolbar');
      toolbar.id = 'an-toolbar';
      toolbar.setAttribute('aria-label', '全部节点筛选与去重');

      // Row 1: Filters + Search + Sort
      const row1 = element('div', null, 'an-toolbar-row');
      const fgLeft = element('div', null, 'filter-group');

      // Country Picker DOM
      const cPicker = element('div', null, 'country-picker');
      cPicker.id = 'an-country-picker';
      const cBtn = document.createElement('button');
      cBtn.type = 'button';
      cBtn.id = 'an-country-picker-btn';
      cBtn.className = 'custom-select-trigger country-trigger';
      cBtn.setAttribute('aria-haspopup', 'dialog');
      cBtn.setAttribute('aria-expanded', 'false');
      const cLbl = element('span', '国家 / 地区：全部');
      cLbl.id = 'an-country-picker-label';
      cBtn.append(cLbl, makeIconSlot('chevronDown'));
      const cPanel = element('div', null, 'country-picker-panel');
      cPanel.id = 'an-country-picker-panel';
      cPanel.setAttribute('role', 'dialog');
      cPanel.setAttribute('aria-label', '按国家或地区筛选节点');
      cPanel.hidden = true;
      const cHead = element('div', null, 'country-picker-head');
      const cClear = makeBtn({ id: 'an-country-picker-clear', cls: 'link', text: '清空' });
      cHead.append(element('strong', '国家 / 地区'), cClear);
      const cSearchWrap = element('div', null, 'country-picker-search');
      const cSearchInput = document.createElement('input');
      cSearchInput.type = 'text';
      cSearchInput.id = 'an-country-picker-search';
      cSearchInput.placeholder = '搜索国家、地区或代码';
      cSearchInput.setAttribute('aria-label', '搜索国家、地区或代码');
      cSearchInput.autocomplete = 'off';
      cSearchInput.spellcheck = false;
      cSearchWrap.append(makeIconSlot('search'), cSearchInput);
      const cGrid = element('div', null, 'country-picker-grid');
      cGrid.id = 'an-country-picker-grid';
      const cFoot = element('div', null, 'country-picker-foot');
      const cSummary = element('span', '当前显示全部地区', 'muted');
      cSummary.id = 'an-country-picker-summary';
      const cDone = makeBtn({ id: 'an-country-picker-done', cls: 'primary compact-btn', text: '完成' });
      cFoot.append(cSummary, cDone);
      cPanel.append(cHead, cSearchWrap, cGrid, cFoot);
      cPicker.append(cBtn, cPanel);

      // Provider Picker DOM
      const pPicker = element('div', null, 'provider-picker');
      pPicker.id = 'an-provider-picker';
      const pBtn = document.createElement('button');
      pBtn.type = 'button';
      pBtn.id = 'an-provider-picker-btn';
      pBtn.className = 'custom-select-trigger provider-trigger';
      pBtn.setAttribute('aria-haspopup', 'listbox');
      pBtn.setAttribute('aria-expanded', 'false');
      const pLbl = element('span', '提供者：全部');
      pLbl.id = 'an-provider-picker-label';
      pBtn.append(pLbl, makeIconSlot('chevronDown'));
      const pMenu = element('div', null, 'provider-menu');
      pMenu.id = 'an-provider-picker-menu';
      pMenu.hidden = true;
      const pSearchWrap = element('div', null, 'provider-menu-search');
      const pSearchInput = document.createElement('input');
      pSearchInput.type = 'text';
      pSearchInput.id = 'an-provider-search-input';
      pSearchInput.placeholder = '搜索提供者…';
      pSearchInput.setAttribute('aria-label', '搜索提供者');
      pSearchInput.autocomplete = 'off';
      pSearchInput.spellcheck = false;
      pSearchWrap.append(makeIconSlot('search'), pSearchInput);
      const pList = element('div', null, 'provider-menu-list');
      pList.id = 'an-provider-picker-list';
      pList.setAttribute('role', 'listbox');
      pMenu.append(pSearchWrap, pList);
      pPicker.append(pBtn, pMenu);

      // Protocol Custom Select
      protocolSelect = createAnSelect({
        id: 'an-protocol',
        options: [
          ['', '协议：全部'], ['vless', 'VLESS'], ['vmess', 'VMess'], ['trojan', 'Trojan'],
          ['ss', 'Shadowsocks'], ['hysteria2', 'Hysteria2'], ['socks5', 'Socks5'],
          ['http', 'HTTP'], ['tuic', 'TUIC'], ['ssr', 'SSR'], ['wireguard', 'WireGuard'], ['anytls', 'AnyTLS']
        ],
        value: '',
        onChange: val => {
          ext.filters.protocol = val;
          ext.page = 1;
          void loadAllNodesQuery();
        }
      });

      const favBtn = makeBtn({
        id: 'an-favorites-btn', cls: 'quiet compact-btn toggle-chip', icon: 'star', text: '只看收藏',
        tip: '仅查看已收藏提供者的节点', attrs: { 'aria-pressed': 'false' }
      });
      const exclBtn = makeBtn({
        id: 'an-exclusive-btn', cls: 'quiet compact-btn toggle-chip', icon: 'lock', text: '专属',
        tip: '仅查看自己发布或好友私密共享的节点', attrs: { 'aria-pressed': 'false' }
      });

      fgLeft.append(cPicker, pPicker, protocolSelect.wrap, favBtn, exclBtn);

      const fgRight = element('div', null, 'filter-group filter-group-right');
      const searchBox = element('div', null, 'search-box compact an-search-box');
      const searchIcon = makeIconSlot('search');
      searchIcon.className = 'search-icon';
      const searchInput = document.createElement('input');
      searchInput.type = 'text';
      searchInput.id = 'an-search';
      searchInput.placeholder = '搜索节点名、来源、服务器或实测出口 IP…';
      searchInput.setAttribute('aria-label', '搜索节点');
      searchInput.autocomplete = 'off';
      searchInput.spellcheck = false;
      searchBox.append(searchIcon, searchInput);

      sortSelect = createAnSelect({
        id: 'an-sort',
        options: [
          ['delay_asc', '本机延迟最低'],
          ['quality_desc', '出口质量优先'],
          ['source_rank', '来源评分优先'],
          ['name_asc', '名称排序']
        ],
        value: 'delay_asc',
        onChange: val => {
          ext.filters.sort = val || 'delay_asc';
          ext.page = 1;
          void loadAllNodesQuery();
        }
      });
      fgRight.append(searchBox, sortSelect.wrap);
      row1.append(fgLeft, fgRight);

      // Row 2: Dedup + 4-State Segmented + Testing + Split Pick Available
      const row2 = element('div', null, 'an-toolbar-row an-toolbar-row-ops');
      const opsLeft = element('div', null, 'an-ops-left');
      const dedupGrp = element('div', null, 'an-dedup-group');
      dedupGrp.setAttribute('role', 'group');
      dedupGrp.setAttribute('aria-label', '节点去重选项');

      const prelimBtn = makeBtn({
        id: 'an-prelim-dedup-btn', cls: 'quiet compact-btn toggle-chip', icon: 'layers', text: '初步去重',
        tip: '按连接参数指纹去重（与工作台默认去重一致）', attrs: { 'aria-pressed': 'true' }
      });
      const prelimBadge = element('span', '', 'an-dedup-badge');
      prelimBadge.id = 'an-prelim-dedup-badge';
      prelimBadge.hidden = true;
      prelimBtn.append(prelimBadge);

      const exitIpGroup = element('div', null, 'an-dedup-group');
      const exitIpRule = '每个出口 IP 按「入口网段或主域名 + 协议」去重，优先保留延迟低的节点';
      const exitIpBtn = makeBtn({
        id: 'an-exitip-dedup-btn', cls: 'quiet compact-btn toggle-chip an-exitip-chip', icon: 'target', text: '出口 IP 去重',
        tip: '仅对本机实测可用且出口 IP 有效的节点去重', tipSub: exitIpRule, attrs: { 'aria-pressed': 'false' }
      });
      const exitIpBadge = element('span', '', 'an-dedup-badge');
      exitIpBadge.id = 'an-exitip-dedup-badge';
      exitIpBadge.hidden = true;
      exitIpBtn.append(exitIpBadge);
      exitIpKeepSelect = createAnSelect({
        id: 'an-exitip-keep',
        ariaLabel: '每个出口 IP 保留的入口数',
        options: EXIT_IP_KEEP_OPTIONS,
        value: ext.filters.exitIpKeep,
        onChange: val => {
          ext.filters.exitIpKeep = val;
          ext.page = 1;
          void loadAllNodesQuery();
        }
      });
      exitIpKeepSelect.wrap.hidden = !ext.filters.exitIpDedup;
      exitIpKeepSelect.trigger.dataset.tip = exitIpRule;
      exitIpKeepSelect.trigger.dataset.tipSub = '网段取 IPv4 /24 或 IPv6 /48，域名取可注册域名';
      exitIpGroup.append(exitIpBtn, exitIpKeepSelect.wrap);
      dedupGrp.append(prelimBtn, exitIpGroup);

      const statusSeg = element('div', null, 'segmented an-status-seg');
      statusSeg.id = 'an-status-seg';
      statusSeg.setAttribute('role', 'radiogroup');
      statusSeg.setAttribute('aria-label', '本机测速状态筛选');
      for (const [val, lbl] of [
        ['all', '显示全部'],
        ['hide_failed', '隐藏测速失败'],
        ['only_available', '仅看本机可用'],
        ['only_untested', '本机未测']
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `seg-btn${val === 'all' ? ' is-active' : ''}`;
        b.dataset.anStatus = val;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-checked', String(val === 'all'));
        b.textContent = lbl;
        statusSeg.append(b);
      }
      opsLeft.append(dedupGrp, statusSeg);

      const opsRight = element('div', null, 'an-ops-right');
      opsRight.append(
        makeBtn({ id: 'an-test-page-btn', cls: 'quiet compact-btn', icon: 'bolt', text: '测当前页', tip: '使用本机 Mihomo 测速当前页可见节点并提取真实出口 IP' }),
        makeBtn({ id: 'an-test-all-btn', cls: 'quiet compact-btn', icon: 'activity', text: '测筛选全部', tip: '测试当前筛选结果下的全部节点（随时可停止）' }),
        makeBtn({ id: 'an-test-cancel-btn', cls: 'danger-btn compact-btn', icon: 'stop', text: '取消测速', hidden: true })
      );

      // Split [✓ 选可用 ▾]
      const pickSplit = element('div', null, 'an-pick-split');
      pickSplit.id = 'an-pick-avail-wrap';
      const pickMain = makeBtn({
        id: 'an-pick-avail-btn', cls: 'quiet compact-btn an-pick-main', icon: 'added', text: '选可用',
        tip: '一键选中当前页本机实测可用节点', tipSub: '严格以本机实测为准（未测速视为不可用）'
      });
      const pickCaret = makeBtn({
        id: 'an-pick-avail-more', cls: 'quiet compact-btn an-pick-caret', icon: 'chevronDown',
        tip: '选择当前页或筛选全部可用', ariaLabel: '更多选可用范围',
        attrs: { 'aria-haspopup': 'menu', 'aria-expanded': 'false' }
      });
      const pickMenu = element('div', null, 'an-pick-menu');
      pickMenu.id = 'an-pick-avail-menu';
      pickMenu.setAttribute('role', 'menu');
      pickMenu.hidden = true;
      pickMenu.append(
        makeBtn({ id: 'an-pick-avail-page', cls: '', icon: 'added', text: '选当前页可用', attrs: { role: 'menuitem' } }),
        makeBtn({ id: 'an-pick-avail-all', cls: '', icon: 'check', text: '选筛选全部可用', attrs: { role: 'menuitem' } })
      );
      pickSplit.append(pickMain, pickCaret, pickMenu);
      opsRight.append(pickSplit);

      row2.append(opsLeft, opsRight);
      toolbar.append(row1, row2);

      // Test Progress Bar
      const testProg = element('div', null, 'custom-progress-wrap an-progress-bar');
      testProg.id = 'an-test-progress';
      testProg.hidden = true;
      const testTrack = element('div', null, 'custom-progress-track');
      const testFill = element('div', null, 'custom-progress-fill');
      testFill.id = 'an-test-progress-fill';
      testTrack.append(testFill);
      const testText = element('span', '0 / 0', 'custom-progress-label');
      testText.id = 'an-test-progress-text';
      testProg.append(testTrack, testText);

      // Grid + Footer Pagination
      const grid = element('div', null, 'node-grid an-node-grid');
      grid.id = 'all-nodes-grid';
      grid.setAttribute('role', 'list');
      grid.setAttribute('aria-label', '全部节点列表');

      const footer = element('div', null, 'footer');
      const pager = element('div', null, 'pagination-wrap');
      pager.id = 'all-nodes-pagination';
      footer.append(pager);

      // Floating Batch Dock
      const batch = element('div', null, 'discover-batch an-batch-dock');
      batch.id = 'all-nodes-batch';
      batch.setAttribute('role', 'toolbar');
      batch.setAttribute('aria-label', '全部节点批量操作');
      batch.hidden = true;
      const batchCompose = makeBtn({ id: 'an-batch-compose', cls: 'primary compact-btn an-batch-compose-btn', icon: 'compose', text: '加入工作台', disabled: true });
      const batchComposeLbl = batchCompose.querySelector('span:last-child');
      if (batchComposeLbl) batchComposeLbl.id = 'an-batch-compose-label';
      const batchCount = element('span', '', 'an-batch-count');
      batchCount.id = 'an-batch-count';
      batch.append(
        makeBtn({ id: 'an-batch-all', cls: 'icon-btn', icon: 'check', tip: '全选本页', ariaLabel: '全选本页' }),
        makeBtn({ id: 'an-batch-invert', cls: 'icon-btn', icon: 'rotateCcw', tip: '反选本页', ariaLabel: '反选本页' }),
        makeBtn({ id: 'an-batch-pick-page', cls: 'icon-btn', icon: 'added', tip: '选当前页可用', tipSub: '仅选中本机实测可用节点', ariaLabel: '选当前页可用' }),
        makeBtn({ id: 'an-batch-pick-all', cls: 'icon-btn', icon: 'target', tip: '选筛选全部可用', tipSub: '跨全部分页选中本机实测可用节点', ariaLabel: '选筛选全部可用' }),
        makeBtn({ id: 'an-batch-test', cls: 'icon-btn', icon: 'bolt', tip: '测速已选节点', ariaLabel: '测速已选节点' }),
        makeBtn({ id: 'an-batch-cancel-test', cls: 'icon-btn', icon: 'stop', tip: '取消测速', ariaLabel: '取消测速', hidden: true }),
        batchCompose,
        batchCount,
        makeBtn({ id: 'an-batch-clear', cls: 'icon-btn batch-close', icon: 'close', tip: '清空选择', ariaLabel: '清空选择' })
      );

      section.append(head, syncProg, guide, kpiStrip, toolbar, testProg, grid, footer, batch);
      discoverView.insertAdjacentElement('afterend', section);
    }

    // 3. Compose Overflow Banner + Exit-IP Dedup Button
    const composeStatus = $('compose-status-banner');
    if (composeStatus && !$('compose-overflow-banner')) {
      const ov = element('div', null, 'compose-info-banner');
      ov.id = 'compose-overflow-banner';
      ov.hidden = true;
      composeStatus.insertAdjacentElement('afterend', ov);
    }
    const rmFailed = $('remove-failed');
    if (rmFailed && !$('dedup-compose-exitip')) {
      const dedupBtn = makeBtn({
        id: 'dedup-compose-exitip', cls: 'quiet compact-btn', text: '按出口 IP 去重',
        tip: '手动去重后，每个实测出口 IP 仅保留 1 个延迟最低的节点', hidden: true
      });
      rmFailed.insertAdjacentElement('beforebegin', dedupBtn);
    }

    // 4. Settings General Pane: Local Node Storage Card + API Origin Card (Desktop only)
    const generalPane = document.querySelector('[data-settings-pane="general"]');
    if (generalPane && !$('settings-nodes-storage-block')) {
      const storageCard = element('div', null, 'settings-section-card');
      storageCard.id = 'settings-nodes-storage-block';
      storageCard.hidden = Boolean(api.isWeb);

      const sHead = element('div', null, 'settings-card-head-inline');
      const sCopy = document.createElement('div');
      const sDesc = element('p', '缓存全站节点源文件与本机实测出口 IP 记录。', 'muted');
      sDesc.id = 'settings-storage-desc';
      sCopy.append(element('h3', '本地节点保存位置'), sDesc);
      const sPill = element('span', '默认位置', 'status-pill is-ok');
      sPill.id = 'settings-storage-pill';
      sHead.append(sCopy, sPill);

      const curRow = element('div', null, 'an-storage-current-row');
      const pathBox = element('div', null, 'an-storage-path-box');
      const pathCode = element('code', '正在读取目录…', 'an-storage-path-code');
      pathCode.id = 'settings-storage-current-path';
      pathBox.append(pathCode);
      const quickBtns = element('div', null, 'an-storage-quick-btns');
      quickBtns.append(
        makeBtn({ id: 'settings-storage-open-btn', cls: 'quiet compact-btn', icon: 'externalLink', text: '打开文件夹', tip: '在 Windows 资源管理器中打开当前节点缓存目录' }),
        makeBtn({ id: 'settings-storage-copy-btn', cls: 'quiet compact-btn', icon: 'copy', text: '复制路径', tip: '复制当前节点保存根目录路径' })
      );
      curRow.append(pathBox, quickBtns);

      const editRow = element('div', null, 'an-storage-edit-row');
      const sInput = document.createElement('input');
      sInput.type = 'text';
      sInput.id = 'settings-storage-input';
      sInput.maxLength = 320;
      sInput.placeholder = '选择或输入自定义保存文件夹绝对路径…';
      sInput.autocomplete = 'off';
      sInput.spellcheck = false;
      sInput.setAttribute('aria-label', '自定义本地节点保存目录');
      const editBtns = element('div', null, 'an-storage-edit-btns');
      editBtns.append(
        makeBtn({ id: 'settings-storage-pick-btn', cls: 'quiet compact-btn', text: '浏览…', tip: '打开系统文件夹选择器' }),
        makeBtn({ id: 'settings-storage-apply-btn', cls: 'primary compact-btn', text: '保存并迁移', tip: '切换到指定目录并自动复制迁移现有缓存文件' }),
        makeBtn({ id: 'settings-storage-reset-btn', cls: 'quiet compact-btn', text: '恢复默认', tip: '恢复默认应用数据目录并迁移缓存', hidden: true })
      );
      editRow.append(sInput, editBtns);

      storageCard.append(sHead, curRow, editRow);
      const cacheBlock = $('settings-cache-block');
      if (cacheBlock && cacheBlock.parentNode === generalPane) {
        cacheBlock.insertAdjacentElement('afterend', storageCard);
      } else {
        generalPane.append(storageCard);
      }
    }
    if (generalPane && !$('settings-mirror-sync-block')) {
      const mirrorCard = element('div', null, 'settings-section-card');
      mirrorCard.id = 'settings-mirror-sync-block';
      mirrorCard.hidden = Boolean(api.isWeb);

      const mHead = element('div', null, 'settings-card-head-inline');
      const mCopy = document.createElement('div');
      mCopy.append(
        element('h3', '联动同步到自建服务器'),
        element('p', '在「全部节点」点击增量同步或全量重拉时，自动向你的自建服务器发送同步指令（后台异步拉取并推送企微通知）。', 'muted')
      );
      const mPill = element('span', '未开启', 'status-pill');
      mPill.id = 'settings-mirror-pill';
      mHead.append(mCopy, mPill);

      const makeCompactSwitchRow = ({ id, title, desc, checked, ariaLabel }) => {
        const row = element('div', null, 'an-mirror-switch-row');
        const copy = element('div', null, 'an-mirror-switch-copy');
        copy.append(element('strong', title), element('small', desc));
        const sw = document.createElement('button');
        sw.type = 'button';
        sw.id = id;
        sw.className = 'switch-card compact-switch';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', String(Boolean(checked)));
        sw.setAttribute('aria-label', ariaLabel);
        const stateLbl = element('span', checked ? '已开启' : '未开启', 'switch-state-label');
        const track = element('span', null, 'switch-track');
        track.setAttribute('aria-hidden', 'true');
        track.append(element('span', null, 'switch-thumb'));
        sw.append(stateLbl, track);
        row.append(copy, sw);
        return row;
      };

      const switchesWrap = element('div', null, 'an-mirror-switches');
      switchesWrap.append(
        makeCompactSwitchRow({
          id: 'settings-mirror-enabled',
          title: '联动触发自建服同步',
          desc: '点击「增量同步 / 全量重拉」时并发触发自建服源站同步',
          checked: false,
          ariaLabel: '联动触发自建服同步'
        }),
        makeCompactSwitchRow({
          id: 'settings-mirror-sync-token',
          title: '同时将本机官方源站 Token 刷新至自建服',
          desc: '自动同步当前官方源站有效登录凭证，防止自建服定时任务过期',
          checked: true,
          ariaLabel: '同时将本机官方源站 Token 刷新至自建服'
        })
      );

      const originLbl = element('label', '自建服地址（HTTPS）');
      const originInput = document.createElement('input');
      originInput.type = 'url';
      originInput.id = 'settings-mirror-origin';
      originInput.maxLength = 200;
      originInput.placeholder = 'https://hub.example.com';
      originInput.autocomplete = 'off';
      originInput.spellcheck = false;
      originLbl.append(originInput);

      const credGrid = element('div', null, 'an-mirror-form-grid');
      const userLbl = element('label', '自建服管理员账号 / 邮箱');
      const userInput = document.createElement('input');
      userInput.type = 'text';
      userInput.id = 'settings-mirror-username';
      userInput.maxLength = 128;
      userInput.placeholder = '管理员账号或邮箱';
      userInput.autocomplete = 'off';
      userInput.spellcheck = false;
      userLbl.append(userInput);

      const pwdLbl = element('label', '管理员密码');
      const pwdInput = document.createElement('input');
      pwdInput.type = 'password';
      pwdInput.id = 'settings-mirror-password';
      pwdInput.maxLength = 256;
      pwdInput.placeholder = '填写密码登录并 DPAPI 加密保存会话';
      pwdInput.autocomplete = 'new-password';
      pwdLbl.append(pwdInput);
      credGrid.append(userLbl, pwdLbl);

      const sessRow = element('div', null, 'an-mirror-session-row');
      const sessPill = element('span', '已加密保存管理员会话（留空则沿用现有会话）', 'status-pill is-ok');
      sessPill.id = 'settings-mirror-session-pill';
      sessPill.hidden = true;
      sessRow.append(sessPill);

      const actionsRow = element('div', null, 'an-mirror-actions');
      actionsRow.append(
        makeBtn({ id: 'settings-mirror-save-btn', cls: 'primary compact-btn', icon: 'check', text: '连接并保存联动' }),
        makeBtn({ id: 'settings-mirror-test-btn', cls: 'quiet compact-btn', icon: 'refresh', text: '立即触发一次自建服同步' }),
        makeBtn({ id: 'settings-mirror-clear-btn', cls: 'danger-btn compact-btn an-mirror-clear-btn', text: '解除联动', hidden: true })
      );

      mirrorCard.append(mHead, switchesWrap, originLbl, credGrid, sessRow, actionsRow);
      const storageBlock = $('settings-nodes-storage-block');
      if (storageBlock && storageBlock.parentNode === generalPane) {
        storageBlock.insertAdjacentElement('afterend', mirrorCard);
      } else {
        generalPane.append(mirrorCard);
      }
    }
    if (generalPane && !$('settings-api-origin-block')) {
      const card = element('div', null, 'settings-section-card');
      card.id = 'settings-api-origin-block';
      card.hidden = Boolean(api.isWeb);

      const head = element('div', null, 'settings-card-head-inline');
      const headCopy = document.createElement('div');
      const desc = element('p', '默认直连官方源站，也可切换至自建服务端；不同地址的登录会话互相独立保存。', 'muted');
      desc.id = 'settings-api-origin-desc';
      headCopy.append(element('h3', '服务端 API 地址'), desc);
      const pill = element('span', '官方源站', 'status-pill is-ok');
      pill.id = 'settings-api-origin-pill';
      head.append(headCopy, pill);

      const seg = element('div', null, 'segmented');
      seg.id = 'settings-api-origin-seg';
      seg.setAttribute('role', 'radiogroup');
      seg.setAttribute('aria-label', '服务端 API 模式');
      const offBtn = document.createElement('button');
      offBtn.type = 'button';
      offBtn.className = 'seg-btn is-active';
      offBtn.setAttribute('role', 'radio');
      offBtn.setAttribute('aria-checked', 'true');
      offBtn.dataset.apiOriginMode = 'official';
      offBtn.textContent = '官方源站 (proxy.mcii.cc)';
      const cusBtn = document.createElement('button');
      cusBtn.type = 'button';
      cusBtn.className = 'seg-btn';
      cusBtn.setAttribute('role', 'radio');
      cusBtn.setAttribute('aria-checked', 'false');
      cusBtn.dataset.apiOriginMode = 'custom';
      cusBtn.textContent = '自定义服务端';
      seg.append(offBtn, cusBtn);

      const customRow = element('div', null, 'settings-api-origin-row');
      customRow.id = 'settings-api-origin-custom-row';
      customRow.hidden = true;
      const input = document.createElement('input');
      input.type = 'url';
      input.id = 'settings-api-origin-input';
      input.maxLength = 200;
      input.placeholder = 'https://your-domain.example.com';
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.setAttribute('aria-label', '自定义服务端地址');
      const applyBtn = makeBtn({ id: 'settings-api-origin-apply', cls: 'primary compact-btn', text: '切换并重连' });
      customRow.append(input, applyBtn);

      const lockHint = element('p', '', 'muted');
      lockHint.id = 'settings-api-origin-lock-hint';
      lockHint.hidden = true;

      card.append(head, seg, customRow, lockHint);
      generalPane.append(card);
    }

    // 5. Login Form API Origin Switcher Row (Desktop only)
    const authLinks = document.querySelector('#login-form .auth-links-row');
    if (authLinks && !$('login-api-origin-row')) {
      const row = element('div', null, 'login-api-origin-row');
      row.id = 'login-api-origin-row';
      row.hidden = Boolean(api.isWeb);
      const lbl = element('span', '服务端：官方源站 (proxy.mcii.cc)', 'muted');
      lbl.id = 'login-api-origin-label';
      const btn = makeBtn({ id: 'login-api-origin-btn', cls: 'link compact-btn', text: '切换服务端' });
      row.append(lbl, btn);
      authLinks.insertAdjacentElement('afterend', row);
    }
  }

  mountAllDom();

  /* ---------------- Country & Provider Pickers ---------------- */

  const PINNED_TOP_COUNTRIES = ['US', 'JP', 'SG', 'HK', 'KR', 'TW', 'CN'];
  let openSnapshotSelected = new Set();
  $('an-country-picker-btn')?.addEventListener('pointerdown', () => {
    const panel = $('an-country-picker-panel');
    if (panel && panel.hidden) {
      openSnapshotSelected = new Set((ext.filters.countries || []).map(c => String(c || '').toUpperCase()));
    }
  });

  const allNodesCountryPicker = bindCountryPicker({
    rootId: 'an-country-picker',
    btnId: 'an-country-picker-btn',
    labelId: 'an-country-picker-label',
    panelId: 'an-country-picker-panel',
    searchId: 'an-country-picker-search',
    gridId: 'an-country-picker-grid',
    clearId: 'an-country-picker-clear',
    doneId: 'an-country-picker-done',
    summaryId: 'an-country-picker-summary',
    getSelected: () => ext.filters.countries,
    setSelected: list => { ext.filters.countries = list; },
    getCountries: selectedSet => {
      const counts = new Map();
      for (const item of ext.countries || []) {
        if (item?.code && Number.isFinite(Number(item.count)) && Number(item.count) > 0) {
          counts.set(String(item.code).toUpperCase(), Number(item.count));
        }
      }

      const seen = new Set();
      const ordered = [];
      const pushCountry = (rawCode, fallbackName = '') => {
        const code = String(rawCode || '').toUpperCase();
        if (!code || !/^[A-Z]{2}$/.test(code) || seen.has(code)) return;
        seen.add(code);
        ordered.push({
          code,
          name: flags.countryLabel(code) || fallbackName || code,
          count: counts.get(code) || 0
        });
      };

      // 1. 固定置顶常用 7 个国家/地区：美国、日本、新加坡、中国香港、韩国、中国台湾、中国大陆
      for (const code of PINNED_TOP_COUNTRIES) pushCountry(code);

      // 2. 其他已选中的国家/地区紧随其后（按打开面板时快照固定位置，点击勾选时不跳动）
      for (const code of openSnapshotSelected) pushCountry(code);

      // 3. 其余有节点的国家按节点数量倒序排列
      const activeCodes = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([code]) => code);
      for (const code of activeCodes) pushCountry(code);

      // 4. 其余暂无节点的字典国家完整兜底展示
      for (const item of state.catalogCountries || []) pushCountry(item?.code);
      for (const [rawCode, name] of ALL_FILTER_COUNTRIES) pushCountry(rawCode, name);
      for (const rawCode of selectedSet) pushCountry(rawCode);

      return ordered;
    },
    onApply: () => {
      ext.page = 1;
      void loadAllNodesQuery();
    }
  });

  const anProviderPicker = $('an-provider-picker');
  const anProviderMenu = $('an-provider-picker-menu');
  const anProviderSearch = $('an-provider-search-input');

  async function loadAllNodesProviders(query = '') {
    const gen = ext.contextGen;
    try {
      const { items } = await api.providers({ query, favorites: false });
      if (gen !== ext.contextGen || !state.user) return;
      ext.providersCache = items || [];
      renderAllNodesProviderMenu();
    } catch (error) {
      if (gen !== ext.contextGen || !state.user) return;
      message(errorMessage(error, '加载提供者列表失败'), true);
    }
  }

  function renderAllNodesProviderMenu() {
    const list = $('an-provider-picker-list');
    if (!list) return;
    list.replaceChildren();

    const allRow = element('div', null, 'provider-row');
    const allBtn = element('button', null, 'provider-pick-btn');
    allBtn.type = 'button';
    allBtn.setAttribute('role', 'option');
    allBtn.setAttribute('aria-selected', String(!ext.filters.provider));
    allBtn.append(element('span', '提供者：全部'));
    allBtn.onclick = () => {
      ext.filters.provider = '';
      ext.filters.providerLabel = '';
      $('an-provider-picker-label').textContent = '提供者：全部';
      anProviderMenu.hidden = true;
      $('an-provider-picker-btn').setAttribute('aria-expanded', 'false');
      ext.page = 1;
      void loadAllNodesQuery();
    };
    allRow.append(allBtn);
    list.append(allRow);

    if (!ext.providersCache.length) {
      list.append(element('p', '无匹配提供者', 'muted'));
      return;
    }

    for (const p of ext.providersCache) {
      const row = element('div', null, 'provider-row');
      const pick = element('button', null, 'provider-pick-btn');
      pick.type = 'button';
      pick.setAttribute('role', 'option');
      pick.setAttribute('aria-selected', String(String(ext.filters.provider) === String(p.id)));
      pick.append(element('span', p.display_name));
      pick.onclick = () => {
        ext.filters.provider = String(p.id);
        ext.filters.providerLabel = p.display_name;
        $('an-provider-picker-label').textContent = `提供者：${p.display_name}`;
        anProviderMenu.hidden = true;
        $('an-provider-picker-btn').setAttribute('aria-expanded', 'false');
        ext.page = 1;
        void loadAllNodesQuery();
      };
      row.append(pick);
      list.append(row);
    }
  }

  if ($('an-provider-picker-btn')) {
    $('an-provider-picker-btn').onclick = () => {
      const opening = anProviderMenu.hidden;
      anProviderMenu.hidden = !opening;
      $('an-provider-picker-btn').setAttribute('aria-expanded', String(opening));
      if (opening) {
        void loadAllNodesProviders(anProviderSearch.value.trim());
        anProviderSearch.focus();
      }
    };
  }
  if (anProviderSearch) {
    anProviderSearch.oninput = () => void loadAllNodesProviders(anProviderSearch.value.trim());
  }

  function toggleAllNodesPickMenu(open) {
    const menu = $('an-pick-avail-menu');
    const caret = $('an-pick-avail-more');
    if (!menu || !caret) return;
    menu.hidden = !open;
    caret.setAttribute('aria-expanded', String(open));
  }

  document.addEventListener('pointerdown', event => {
    if (anProviderPicker && !anProviderPicker.contains(event.target) && anProviderMenu && !anProviderMenu.hidden) {
      anProviderMenu.hidden = true;
      $('an-provider-picker-btn')?.setAttribute('aria-expanded', 'false');
    }
    const pickWrap = $('an-pick-avail-wrap');
    if (pickWrap && !pickWrap.contains(event.target)) toggleAllNodesPickMenu(false);
    for (const inst of anSelectRegistry.values()) {
      if (!inst.wrap.contains(event.target)) {
        inst.menu.hidden = true;
        inst.trigger.setAttribute('aria-expanded', 'false');
      }
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    if (anProviderMenu && !anProviderMenu.hidden) {
      anProviderMenu.hidden = true;
      $('an-provider-picker-btn')?.setAttribute('aria-expanded', 'false');
      return;
    }
    const pickMenu = $('an-pick-avail-menu');
    if (pickMenu && !pickMenu.hidden) {
      toggleAllNodesPickMenu(false);
      return;
    }
    for (const inst of anSelectRegistry.values()) {
      if (!inst.menu.hidden) {
        inst.menu.hidden = true;
        inst.trigger.setAttribute('aria-expanded', 'false');
        return;
      }
    }
    if (state.tab === 'all-nodes' && ext.picked.size) {
      ext.picked.clear();
      renderAllNodesGrid();
      updateAllNodesBatchDock();
    }
  });

  /* ---------------- Self-Contained Marquee Selection for #all-nodes ---------------- */

  const workspaceEl = $('workspace');
  const anMarqueeBox = element('div', null, 'marquee-selection');
  anMarqueeBox.hidden = true;
  document.body.append(anMarqueeBox);
  let anDrag = null;

  function anSelectionControls() {
    const grid = $('all-nodes-grid');
    if (!grid) return [];
    return [...grid.querySelectorAll('[data-row-key]')]
      .map(card => ({
        card,
        id: card.dataset.rowKey,
        sourceId: card.dataset.sourceId || '',
        button: card.querySelector('.check-toggle-btn')
      }))
      .filter(item => item.button && !item.button.disabled);
  }

  function paintAnSelection(controls, selected) {
    for (const { card, id, button: chk } of controls) {
      const checked = selected.has(id);
      card.classList.toggle('is-picked', checked);
      chk.setAttribute('aria-checked', String(checked));
    }
    updateAllNodesBatchDock();
  }

  function paintAnMarquee() {
    if (!anDrag || state.tab !== 'all-nodes') return stopAnMarquee(true);
    const { x, y, scrollTop, baseline, currentX, currentY } = anDrag;
    const clip = workspaceEl.getBoundingClientRect();
    const left = Math.max(clip.left, Math.min(x, currentX));
    const right = Math.min(clip.right, Math.max(x, currentX));
    const anchorY = y + scrollTop - workspaceEl.scrollTop;
    const pointerY = Math.min(clip.bottom, Math.max(clip.top, currentY));
    const top = Math.min(anchorY, pointerY);
    const bottom = Math.max(anchorY, pointerY);
    const shownTop = Math.max(top, clip.top);
    const shownBottom = Math.min(bottom, clip.bottom);
    Object.assign(anMarqueeBox.style, {
      left: `${left}px`,
      top: `${shownTop}px`,
      width: `${Math.max(0, right - left)}px`,
      height: `${Math.max(0, shownBottom - shownTop)}px`
    });
    anMarqueeBox.hidden = false;
    const controls = anSelectionControls();
    const hit = controls.filter(({ card }) => {
      const rect = card.getBoundingClientRect();
      return Math.max(left, rect.left) < Math.min(right, rect.right) &&
        Math.max(top, rect.top) < Math.min(bottom, rect.bottom);
    });
    ext.picked = new Map(baseline);
    for (const { id, sourceId } of hit) {
      if (baseline.has(id)) ext.picked.delete(id);
      else ext.picked.set(id, sourceId || String(id).split(':')[0] || '');
    }
    paintAnSelection(controls, ext.picked);
  }

  function stopAnMarquee(cancel = false) {
    if (!anDrag) return;
    const { active, baseline } = anDrag;
    anDrag = null;
    anMarqueeBox.hidden = true;
    if (!active) return;
    if (cancel) {
      ext.picked = baseline;
      paintAnSelection(anSelectionControls(), baseline);
    }
  }

  document.addEventListener('pointerdown', event => {
    if (state.tab !== 'all-nodes' || event.pointerType !== 'mouse' || event.button !== 0) return;
    if (event.target.closest('button,input,textarea,select,a,[role=dialog],.app-modal-backdrop,.discover-batch,.page-head,.an-toolbar,.an-kpi-strip,#all-nodes-pagination,[role=menu]')) return;
    if (!workspaceEl?.contains(event.target)) return;
    const bounds = workspaceEl.getBoundingClientRect();
    if (event.clientX >= bounds.left + workspaceEl.clientWidth || event.clientY >= bounds.top + workspaceEl.clientHeight) return;
    anDrag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      scrollTop: workspaceEl.scrollTop,
      active: false,
      baseline: new Map(ext.picked)
    };
  });
  document.addEventListener('pointermove', event => {
    if (!anDrag || event.pointerId !== anDrag.pointerId) return;
    if (!(event.buttons & 1) || state.tab !== 'all-nodes') return stopAnMarquee(true);
    if (!anDrag.active && Math.hypot(event.clientX - anDrag.x, event.clientY - anDrag.y) < 7) return;
    anDrag.active = true;
    anDrag.currentX = event.clientX;
    anDrag.currentY = event.clientY;
    paintAnMarquee();
  });
  document.addEventListener('pointerup', event => { if (event.pointerId === anDrag?.pointerId) stopAnMarquee(); });
  document.addEventListener('pointercancel', event => { if (event.pointerId === anDrag?.pointerId) stopAnMarquee(true); });
  window.addEventListener('blur', () => stopAnMarquee(true));

  /* ---------------- All-Nodes Query, Render, Sync, Test & Pick ---------------- */

  function exitIpKeepValue() {
    const keep = ext.filters.exitIpKeep;
    return EXIT_IP_KEEP_OPTIONS.some(([value]) => value === keep) ? keep : '1';
  }

  function allNodesQueryPayload(overrides = {}) {
    const f = ext.filters;
    return {
      countries: [...f.countries],
      provider: f.provider || '',
      favorites: Boolean(f.favorites),
      exclusive: Boolean(f.exclusive),
      protocol: f.protocol || '',
      q: f.q.trim(),
      preliminaryDedup: Boolean(f.preliminaryDedup),
      exitIpDedup: Boolean(f.exitIpDedup),
      exitIpKeep: exitIpKeepValue(),
      statusFilter: f.statusFilter || 'all',
      sort: f.sort || 'delay_asc',
      page: ext.page || 1,
      pageSize: ext.pageSize || 50,
      ...overrides
    };
  }

  function syncAllNodesActionButtons() {
    const syncing = Boolean(ext.syncing);
    const testing = Boolean(ext.testing);
    const hasCache = Boolean(ext.hasCache);
    const hasItems = ext.items.length > 0;
    const hasFiltered = ext.filteredCount > 0;

    if ($('an-sync-btn')) $('an-sync-btn').disabled = syncing;
    if ($('an-sync-force-btn')) $('an-sync-force-btn').disabled = syncing;
    if ($('an-sync-cancel-btn')) $('an-sync-cancel-btn').hidden = !syncing;
    if ($('an-guide-sync-btn')) $('an-guide-sync-btn').disabled = syncing;

    if ($('an-test-page-btn')) $('an-test-page-btn').disabled = syncing || testing || !hasItems;
    if ($('an-test-all-btn')) $('an-test-all-btn').disabled = syncing || testing || !hasFiltered;
    if ($('an-test-cancel-btn')) $('an-test-cancel-btn').hidden = !testing;

    if ($('an-pick-avail-btn')) $('an-pick-avail-btn').disabled = !hasCache || !hasItems;
    if ($('an-pick-avail-more')) $('an-pick-avail-more').disabled = !hasCache || !hasFiltered;
    if ($('an-batch-test')) $('an-batch-test').hidden = testing || !ext.picked.size;
    if ($('an-batch-cancel-test')) $('an-batch-cancel-test').hidden = !testing;
  }

  function syncAllNodesFilterUi() {
    const f = ext.filters;
    const st = ext.stats;

    if ($('an-prelim-dedup-btn')) $('an-prelim-dedup-btn').setAttribute('aria-pressed', String(Boolean(f.preliminaryDedup)));
    const prelimBadge = $('an-prelim-dedup-badge');
    if (prelimBadge) {
      const rm = Number(st.preliminaryDedupRemoved || 0);
      prelimBadge.hidden = !(f.preliminaryDedup && rm > 0);
      prelimBadge.textContent = `-${rm}`;
    }

    if ($('an-exitip-dedup-btn')) $('an-exitip-dedup-btn').setAttribute('aria-pressed', String(Boolean(f.exitIpDedup)));
    if (exitIpKeepSelect) {
      const keep = exitIpKeepValue();
      exitIpKeepSelect.wrap.hidden = !f.exitIpDedup;
      if (exitIpKeepSelect.getValue() !== keep) exitIpKeepSelect.setValue(keep);
      if (!f.exitIpDedup) {
        exitIpKeepSelect.menu.hidden = true;
        exitIpKeepSelect.trigger.setAttribute('aria-expanded', 'false');
      }
    }
    const ipBadge = $('an-exitip-dedup-badge');
    if (ipBadge) {
      const rm = Number(st.exitIpDedupRemoved || 0);
      ipBadge.hidden = !(f.exitIpDedup && rm > 0);
      ipBadge.textContent = `-${rm}`;
    }

    if ($('an-favorites-btn')) $('an-favorites-btn').setAttribute('aria-pressed', String(Boolean(f.favorites)));
    if ($('an-exclusive-btn')) $('an-exclusive-btn').setAttribute('aria-pressed', String(Boolean(f.exclusive)));

    for (const btn of document.querySelectorAll('#an-status-seg [data-an-status]')) {
      const active = btn.dataset.anStatus === f.statusFilter;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
    }
    for (const card of document.querySelectorAll('#an-kpi-strip [data-an-kpi-filter]')) {
      const active = card.dataset.anKpiFilter === f.statusFilter;
      card.classList.toggle('is-active', active);
      card.setAttribute('aria-pressed', String(active));
    }
  }

  function renderAllNodesHeaderAndStats() {
    const st = ext.stats || {};
    const cachePill = $('an-cache-pill');
    const subtitle = $('an-subtitle');
    const guide = $('an-empty-guide');
    const kpiStrip = $('an-kpi-strip');
    const toolbar = $('an-toolbar');

    if (cachePill) {
      cachePill.hidden = false;
      cachePill.className = `status-pill ${ext.syncing ? 'is-warn' : (ext.hasCache ? 'is-ok' : '')}`.trim();
      cachePill.textContent = ext.syncing ? '同步中' : (ext.hasCache ? `已缓存 ${ext.sourcesCount} 源` : '尚未同步');
    }
    if (subtitle) {
      subtitle.textContent = ext.hasCache && ext.lastSyncedAt
        ? `已缓存 ${ext.sourcesCount} 个来源 · 最近更新 ${time(ext.lastSyncedAt)} · 本机可用以实测为准（未测视为不可用）`
        : '全站节点本地增量缓存，支持本机测速、真实出口 IP 择优去重与一键跨源组合。';
    }
    if (guide) guide.hidden = ext.hasCache;
    if (kpiStrip) kpiStrip.hidden = !ext.hasCache;
    if (toolbar) toolbar.hidden = !ext.hasCache;

    const total = Number(st.totalCount || 0);
    const avail = Number(st.availableCount || 0);
    const unavail = Number(st.unavailableCount || 0);
    const untested = Number(st.untestedCount || 0);
    const prelimRm = Number(st.preliminaryDedupRemoved || 0);
    const ipRm = Number(st.exitIpDedupRemoved || 0);
    const uniqIps = Number(st.uniqueExitIpsCount || 0);

    if ($('an-stat-total')) $('an-stat-total').textContent = total.toLocaleString('zh-CN');
    if ($('an-stat-available')) $('an-stat-available').textContent = avail.toLocaleString('zh-CN');
    if ($('an-stat-unavailable')) $('an-stat-unavailable').textContent = unavail.toLocaleString('zh-CN');
    if ($('an-stat-untested')) $('an-stat-untested').textContent = untested.toLocaleString('zh-CN');

    if ($('an-stat-total-sub')) {
      const parts = [];
      if (ext.filters.preliminaryDedup && prelimRm > 0) parts.push(`初步去重 -${prelimRm.toLocaleString('zh-CN')}`);
      if (ext.filters.exitIpDedup && ipRm > 0) parts.push(`出口IP去重 -${ipRm.toLocaleString('zh-CN')}`);
      $('an-stat-total-sub').textContent = parts.length ? parts.join(' · ') : `当前视图显示 ${Number(ext.filteredCount || 0).toLocaleString('zh-CN')} 条`;
    }
    if ($('an-stat-available-sub')) {
      $('an-stat-available-sub').textContent = uniqIps > 0
        ? `独立出口 IP ${uniqIps.toLocaleString('zh-CN')} 个`
        : '仅统计本机实测通过节点';
    }
    if ($('an-stat-unavailable-sub')) {
      $('an-stat-unavailable-sub').textContent = ext.filters.statusFilter === 'hide_failed' ? '当前已隐藏失败节点' : '点击可隐藏测速失败项';
    }
    if ($('an-stat-untested-sub')) {
      $('an-stat-untested-sub').textContent = '本机未测 = 不可用（可点击筛选）';
    }

    syncAllNodesFilterUi();
    syncAllNodesActionButtons();
  }

  function isRowInCompose(sourceId, nodeId) {
    const src = state.compose.sources.get(sourceId);
    return Boolean(src && src.selectedEntries.some(e => e.id === nodeId));
  }

  function updateAllNodesBatchDock() {
    const dock = $('all-nodes-batch');
    if (!dock) return;
    const count = ext.picked.size;
    const testing = Boolean(ext.testing);
    dock.hidden = count === 0 && !testing;

    const uniqueSources = new Set();
    for (const [rowKey, sid] of ext.picked.entries()) {
      const cleanSid = sid || String(rowKey).split(':')[0];
      if (cleanSid) uniqueSources.add(cleanSid);
    }
    if ($('an-batch-count')) {
      $('an-batch-count').textContent = count > 0
        ? `已选 ${count} 个（跨 ${uniqueSources.size} 源）`
        : (testing ? '本机测速进行中…' : '');
    }
    if ($('an-batch-compose')) $('an-batch-compose').disabled = count === 0;
    if ($('an-batch-compose-label')) {
      $('an-batch-compose-label').textContent = count > 0 ? `加入工作台 (${count})` : '加入工作台';
    }
    syncAllNodesActionButtons();
  }

  function renderAllNodesGrid() {
    const grid = $('all-nodes-grid');
    const pager = $('all-nodes-pagination');
    if (!grid) return;
    grid.replaceChildren();

    if (!ext.hasCache) {
      if (pager) pager.replaceChildren();
      updateAllNodesBatchDock();
      return;
    }

    if (!ext.items.length) {
      const emptyBox = element('div', null, 'empty details-filtered-empty');
      const hint = ext.filters.statusFilter === 'only_available'
        ? '当前筛选下暂无本机实测可用节点（本机未测速视为不可用），可切换「显示全部」或点击「测当前页 / 测筛选全部」。'
        : '当前筛选条件下没有匹配的节点。';
      emptyBox.append(element('p', hint));
      if (ext.filters.statusFilter !== 'all' || ext.filters.q || ext.filters.countries.length || ext.filters.protocol || ext.filters.provider || ext.filters.favorites || ext.filters.exclusive) {
        const resetBtn = button('重置筛选条件', () => {
          ext.filters.countries = [];
          ext.filters.provider = '';
          ext.filters.providerLabel = '';
          ext.filters.favorites = false;
          ext.filters.exclusive = false;
          ext.filters.protocol = '';
          ext.filters.q = '';
          ext.filters.exitIpKeep = '1';
          ext.filters.statusFilter = 'all';
          ext.page = 1;
          if ($('an-search')) $('an-search').value = '';
          if ($('an-provider-picker-label')) $('an-provider-picker-label').textContent = '提供者：全部';
          protocolSelect?.setValue('');
          syncAllNodesFilterUi();
          allNodesCountryPicker.updateLabel();
          allNodesCountryPicker.renderGrid();
          void loadAllNodesQuery();
        });
        resetBtn.classList.add('compact-btn');
        emptyBox.append(resetBtn);
      }
      grid.append(emptyBox);
      if (pager) pager.replaceChildren();
      updateAllNodesBatchDock();
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of ext.items) {
      const local = item.local || state.results.get(item.nodeId) || null;
      const testing = state.testingNodes.has(item.nodeId);
      const picked = ext.picked.has(item.rowKey);
      const inWorkspace = isRowInCompose(item.sourceId, item.nodeId);
      const exitInfo = local?.exitCountry
        ? { exitCountry: local.exitCountry, method: 'desktop-egress' }
        : (item.catalogCountry ? { country: item.catalogCountry, verified: true } : null);

      const endpointsNode = element('div', null, 'an-node-endpoints');
      // Row 1: Permanent Exit IP Display
      const exitRow = element('div', null, 'an-ep-row is-exit');
      exitRow.append(element('span', '出口 IP', 'an-ep-label'));
      const exitValWrap = element('div', null, 'an-ep-val-wrap');
      if (testing) {
        exitValWrap.append(element('span', '探测中…', 'an-ep-status is-testing'));
      } else if (local?.outcome === 'pass' && local?.exitIp) {
        const ipBtn = document.createElement('button');
        ipBtn.type = 'button';
        ipBtn.className = 'an-ep-ip-btn';
        ipBtn.textContent = local.exitIp;
        ipBtn.dataset.tip = `实测真实出口 IP：${local.exitIp}（点击复制）`;
        ipBtn.onclick = ev => {
          ev.stopPropagation();
          void api.copy(local.exitIp).then(() => message(`已复制出口 IP：${local.exitIp}`)).catch(() => {});
        };
        exitValWrap.append(ipBtn);
        const total = Number(item.sameExitIpCount);
        if (total > 1) {
          const kept = Number(item.sameExitIpKeptCount) || 1;
          const sameIpChip = element('span', `同出口保留 ${kept}/${total}`, 'an-sameip-pill');
          sameIpChip.dataset.tip = `此出口 IP 共有 ${total} 个本机实测可用节点，已保留 ${kept} 个不同入口`;
          exitValWrap.append(sameIpChip);
        }
      } else if (local?.outcome === 'pass' && !local?.exitIp) {
        const retestBtn = document.createElement('button');
        retestBtn.type = 'button';
        retestBtn.className = 'an-ep-action-btn is-retest';
        retestBtn.textContent = '待重测获取 ↻';
        retestBtn.disabled = ext.syncing;
        retestBtn.dataset.tip = '历史缓存未含出口 IP，点击立即重测以补齐真实出口 IP';
        retestBtn.onclick = ev => {
          ev.stopPropagation();
          void runAllNodesTest({ scope: 'selected', rowKeys: [item.rowKey], nodeIds: [item.nodeId] });
        };
        exitValWrap.append(retestBtn);
      } else if (local && local.outcome !== 'pass') {
        exitValWrap.append(element('span', '测速不可用', 'an-ep-status is-fail'));
      } else {
        const probeBtn = document.createElement('button');
        probeBtn.type = 'button';
        probeBtn.className = 'an-ep-action-btn is-untested';
        probeBtn.textContent = '未测速 · 点击测取';
        probeBtn.disabled = ext.syncing;
        probeBtn.dataset.tip = '点击立即使用本机 Mihomo 测速并提取真实出口 IP';
        probeBtn.onclick = ev => {
          ev.stopPropagation();
          void runAllNodesTest({ scope: 'selected', rowKeys: [item.rowKey], nodeIds: [item.nodeId] });
        };
        exitValWrap.append(probeBtn);
      }
      exitRow.append(exitValWrap);

      // Row 2: Entry Server:Port Contrast
      const entryRow = element('div', null, 'an-ep-row is-entry');
      const entryAddr = item.server ? `${item.server}${item.port ? ':' + item.port : ''}` : '—';
      const entryVal = element('span', entryAddr, 'an-ep-entry');
      if (item.server) entryVal.dataset.tip = `入口地址：${entryAddr}`;
      entryRow.append(element('span', '入口', 'an-ep-label'), entryVal);
      endpointsNode.append(exitRow, entryRow);

      const metaPills = [];
      const srcChip = document.createElement('button');
      srcChip.type = 'button';
      srcChip.className = 'an-source-chip';
      srcChip.dataset.tip = `来源：${item.sourceTitle}${item.provider ? ' · 提供者：' + item.provider : ''}（点击筛选该来源）`;
      if (item.isPrivate) srcChip.append(icons.createIcon('lock'));
      srcChip.append(element('span', item.sourceTitle || '未命名来源'));
      srcChip.onclick = ev => {
        ev.stopPropagation();
        if ($('an-search')) $('an-search').value = item.sourceTitle || '';
        ext.filters.q = item.sourceTitle || '';
        ext.page = 1;
        void loadAllNodesQuery();
      };
      metaPills.push(srcChip);

      if (item.isFull) metaPills.push(element('span', '已满员', 'an-full-pill'));
      if (Number(item.duplicateSourceCount) > 1) {
        const dupChip = element('span', `同参 ${item.duplicateSourceCount} 源`, 'an-dup-pill');
        dupChip.dataset.tip = `共有 ${item.duplicateSourceCount} 个来源包含相同连接参数，已按评分择优保留当前代表项`;
        metaPills.push(dupChip);
      }

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = `node-action-btn${testing ? ' is-testing' : ''}`;
      testBtn.disabled = testing || ext.syncing;
      testBtn.dataset.tip = testing ? '正在测速…' : '本机测速并提取出口 IP';
      testBtn.setAttribute('aria-label', `测试此节点：${item.name}`);
      testBtn.append(icons.createIcon(testing ? 'spinner' : 'bolt'));
      testBtn.onclick = ev => {
        ev.stopPropagation();
        void runAllNodesTest({ scope: 'selected', rowKeys: [item.rowKey], nodeIds: [item.nodeId] });
      };

      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = `node-action-btn${inWorkspace ? ' is-active' : ''}`;
      addBtn.disabled = Boolean(item.isFull && !inWorkspace);
      const addTip = item.isFull && !inWorkspace
        ? '该来源已满员，无法加入工作台'
        : (inWorkspace ? '已加入工作台（点击移出）' : '加入工作台');
      addBtn.dataset.tip = addTip;
      addBtn.setAttribute('aria-label', `${addTip}：${item.name}`);
      addBtn.append(icons.createIcon(inWorkspace ? 'added' : 'plus'));
      addBtn.onclick = ev => {
        ev.stopPropagation();
        if (inWorkspace) {
          const cur = state.compose.sources.get(item.sourceId);
          if (cur) {
            cur.selectedEntries = cur.selectedEntries.filter(e => e.id !== item.nodeId);
            if (!cur.selectedEntries.length) state.compose.sources.delete(item.sourceId);
          }
          drawBasket();
          renderAllNodesGrid();
          message(`已从工作台移出「${item.name}」`);
        } else {
          void addAllNodesRowsToCompose([item.rowKey]);
        }
      };

      const infoBtn = document.createElement('button');
      infoBtn.type = 'button';
      infoBtn.className = 'node-action-btn';
      infoBtn.dataset.tip = '查看节点详情';
      infoBtn.setAttribute('aria-label', `查看节点详情：${item.name}`);
      infoBtn.append(icons.createIcon('eye'));
      infoBtn.onclick = ev => {
        ev.stopPropagation();
        const syntheticNode = {
          id: item.nodeId,
          config: item.config || { name: item.name, type: item.protocol, server: item.server, port: item.port },
          exit: item.catalogCountry ? { country: item.catalogCountry, verified: true } : null
        };
        openNodeDetailModal(
          syntheticNode,
          item.catalogQuality ? { exitRegion: { country: item.catalogCountry, ...item.catalogQuality } } : null,
          local,
          null
        );
      };

      const card = ui.renderNodeCard({
        nodeId: item.nodeId,
        name: item.name,
        protocol: item.protocol,
        exitInfo,
        formatTime: time,
        picked,
        inWorkspace,
        onTogglePick: checked => {
          if (item.isFull && checked) {
            message('该来源已满员，无法勾选加入工作台', true);
            renderAllNodesGrid();
            return;
          }
          if (checked) ext.picked.set(item.rowKey, item.sourceId);
          else ext.picked.delete(item.rowKey);
          updateAllNodesBatchDock();
        },
        renderCheckBtn: (isChecked, ariaLabel, onChange) => {
          const chk = createCheckBtn(isChecked, ariaLabel, onChange);
          if (item.isFull) chk.disabled = true;
          return chk;
        },
        metricsNode: endpointsNode,
        metaPills,
        qualityNode: renderQualityBadges(local?.ipQuality || item.catalogQuality || null),
        latencyNode: ui.renderLatencyPill(local, { testing, placeholder: '本机未测' }),
        actions: [testBtn, addBtn, infoBtn]
      });
      card.dataset.rowKey = item.rowKey;
      card.dataset.sourceId = item.sourceId;
      frag.append(card);
    }
    grid.append(frag);

    if (pager) {
      pagination.renderPagination(pager, {
        current: ext.page,
        total: Math.max(1, ext.totalPages || 1),
        ariaLabel: '全部节点分页',
        onPageChange: targetPage => {
          ext.page = targetPage;
          void loadAllNodesQuery();
          if (workspaceEl) workspaceEl.scrollTop = 0;
        }
      });
    }
    updateAllNodesBatchDock();
  }

  function mergeLocalNodeResult(id, entry, persist = false) {
    if (!id || !entry || typeof entry.outcome !== 'string') return false;
    const prev = state.results.get(id) || null;
    const prevTs = Number(prev?.testedAt || 0);
    const nextTs = Number(entry.testedAt || 0);
    if (prev && prevTs > 0 && nextTs > 0 && nextTs < prevTs) return false;
    let normalized;
    if (entry.outcome !== 'pass') {
      normalized = {
        id,
        outcome: entry.outcome,
        delay: null,
        exitIp: null,
        exitCountry: null,
        ipQuality: null,
        testedAt: nextTs || Date.now()
      };
    } else {
      const samePass = prev && prev.outcome === 'pass' && (nextTs === prevTs || (nextTs === 0 && prevTs > 0));
      normalized = {
        id,
        outcome: 'pass',
        delay: entry.delay ?? (samePass ? prev.delay ?? null : null),
        exitIp: entry.exitIp ?? (samePass ? prev.exitIp ?? null : null),
        exitCountry: entry.exitCountry ?? (samePass ? prev.exitCountry ?? null : null),
        ipQuality: entry.ipQuality ?? (samePass ? prev.ipQuality ?? null : null),
        testedAt: nextTs || prevTs || Date.now()
      };
    }
    if (persist) saveNodeTestResult(id, normalized);
    else state.results.set(id, normalized);
    return true;
  }

  let liveRefreshTimer = null;
  function scheduleAllNodesLiveRefresh() {
    if (liveRefreshTimer) return;
    const gen = ext.contextGen;
    liveRefreshTimer = setTimeout(() => {
      liveRefreshTimer = null;
      if (gen === ext.contextGen && state.user && state.tab === 'all-nodes') {
        void loadAllNodesQuery({ silent: true });
      }
    }, 260);
  }

  async function loadAllNodesQuery({ silent = false } = {}) {
    if (api.isWeb || typeof api.allNodesQuery !== 'function' || !state.user) return;
    const gen = ext.contextGen;
    const seq = ++ext.querySeq;
    try {
      const data = await api.allNodesQuery(allNodesQueryPayload());
      if (gen !== ext.contextGen || seq !== ext.querySeq || !state.user) return;
      ext.hasCache = Boolean(data?.hasCache);
      ext.syncing = Boolean(data?.syncing);
      ext.lastSyncedAt = data?.lastSyncedAt || null;
      ext.sourcesCount = Number(data?.sourcesCount || 0);
      ext.stats = {
        totalCount: Number(data?.stats?.totalCount || 0),
        availableCount: Number(data?.stats?.availableCount || 0),
        unavailableCount: Number(data?.stats?.unavailableCount || 0),
        untestedCount: Number(data?.stats?.untestedCount || 0),
        preliminaryDedupRemoved: Number(data?.stats?.preliminaryDedupRemoved || 0),
        exitIpDedupRemoved: Number(data?.stats?.exitIpDedupRemoved || 0),
        uniqueExitIpsCount: Number(data?.stats?.uniqueExitIpsCount || 0)
      };
      ext.filteredCount = Number(data?.filteredCount || 0);
      ext.page = Number(data?.page || 1);
      ext.pageSize = Number(data?.pageSize || 50);
      ext.totalPages = Math.max(1, Number(data?.totalPages || 1));
      ext.items = Array.isArray(data?.items) ? data.items : [];
      if (Array.isArray(data?.countries)) {
        ext.countries = data.countries;
        allNodesCountryPicker.renderGrid();
      }
      if (Array.isArray(data?.protocols) && data.protocols.length && protocolSelect) {
        ext.protocols = data.protocols;
        const cur = ext.filters.protocol || '';
        const opts = [['', '协议：全部'], ...data.protocols.map(p => [String(p).toLowerCase(), ui.formatProtocolText(p)])];
        if (cur && !opts.some(([v]) => v === cur)) opts.push([cur, ui.formatProtocolText(cur)]);
        protocolSelect.setOptions(opts, cur);
      }
      for (const item of ext.items) {
        if (item?.local && item.nodeId) {
          mergeLocalNodeResult(item.nodeId, item.local, false);
        }
      }
      renderAllNodesHeaderAndStats();
      renderAllNodesGrid();
    } catch (error) {
      if (gen !== ext.contextGen || !state.user) return;
      if (!silent) message(errorMessage(error, '读取全部节点失败'), true);
    }
  }

  function setAllNodesStatusFilter(nextStatus) {
    const valid = ['all', 'hide_failed', 'only_available', 'only_untested'];
    const target = valid.includes(nextStatus) ? nextStatus : 'all';
    if (ext.filters.statusFilter === target) return;
    ext.filters.statusFilter = target;
    ext.page = 1;
    syncAllNodesFilterUi();
    void loadAllNodesQuery();
  }

  async function startAllNodesSync(force = false) {
    if (api.isWeb || typeof api.allNodesSync !== 'function' || ext.syncing || !state.user) return;
    const gen = ext.contextGen;
    ext.syncing = true;
    syncAllNodesActionButtons();
    renderAllNodesHeaderAndStats();
    const prog = $('an-sync-progress');
    const fill = $('an-sync-progress-fill');
    const text = $('an-sync-progress-text');
    if (prog) prog.hidden = false;
    if (fill) { fill.classList.add('is-indeterminate'); fill.style.width = ''; }
    if (text) text.textContent = force ? '正在全量扫描目录…' : '正在增量对比全站目录…';

    // Concurrently trigger linked self-hosted server upstream sync without blocking local sync progress
    if (!api.isWeb && typeof api.mirrorSyncTrigger === 'function') {
      void api.mirrorSyncTrigger({ force: Boolean(force) })
        .catch(err => ({ triggered: false, error: errorMessage(err, '联动触发自建服失败') }))
        .then(mRes => {
          if (gen !== ext.contextGen || !state.user || !mRes) return;
          if (mRes.triggered) {
            if (mRes.alreadyRunning) {
              message('自建服源站同步已在运行中');
            } else {
              message(force ? '已同步触发自建服全量对账同步' : '已同步触发自建服增量同步');
            }
          } else if (mRes.error) {
            if (mRes.authExpired) {
              ext.mirrorSync.hasSession = false;
              renderMirrorSyncUi(false);
            }
            message(mRes.error, true, {
              label: '去配置',
              onClick: () => openMirrorSettingsCard()
            });
          }
        });
    }

    try {
      const res = await api.allNodesSync(Boolean(force));
      if (gen !== ext.contextGen || !state.user) return;
      ext.syncing = false;
      if (prog) prog.hidden = true;
      await loadAllNodesQuery();
      if (gen !== ext.contextGen || !state.user) return;
      void refreshStorageLocationUi(false);
      if (res?.cancelled) {
        message('已停止全站同步');
      } else {
        message(`同步完成：${res?.sourcesAvailable ?? 0} 源 / ${(res?.uniqueNodesCount ?? 0).toLocaleString('zh-CN')} 唯一节点（缓存命中 ${res?.cachedHits ?? 0}，拉取更新 ${res?.pulled ?? 0}）`);
      }
    } catch (error) {
      if (gen !== ext.contextGen || !state.user) return;
      ext.syncing = false;
      if (prog) prog.hidden = true;
      syncAllNodesActionButtons();
      renderAllNodesHeaderAndStats();
      message(errorMessage(error, '同步全站节点失败'), true);
    }
  }

  async function runAllNodesTest({ scope = 'page', rowKeys = null, nodeIds = [] } = {}) {
    if (api.isWeb || typeof api.allNodesTest !== 'function' || !state.user) return;
    if (ext.testing || ext.testLaunching) {
      message('已有测速任务正在执行，可先取消后再启动新测速', true);
      return;
    }
    const gen = ext.contextGen;
    ext.testLaunching = true;
    let ownsTesting = false;
    try {
      const engine = await api.engineStatus().catch(() => ({ installed: false }));
      if (gen !== ext.contextGen || !state.user) return;
      if (!engine?.installed) {
        handleEngineError(new Error('ENGINE_NOT_INSTALLED'));
        return;
      }

      if (scope === 'filtered_all') {
        const targetCount = Number(ext.filteredCount || 0);
        if (targetCount <= 0) {
          message('当前筛选结果为空，没有可测试的节点', true);
          return;
        }
        if (targetCount > 500) {
          const ok = await openModal({
            title: '确认批量测速筛选结果',
            bodyNodes: [
              element('p', `当前筛选条件共匹配 ${targetCount.toLocaleString('zh-CN')} 个节点，即将使用本机并发 Mihomo 逐批测速并提取真实出口 IP。`),
              element('p', '测速结果将实时保存至本机磁盘缓存（不会向官方站批量上报以免触发限流），期间可随时点击「取消测速」停止。', 'muted')
            ],
            buttons: [
              { label: '取消', cls: 'quiet', value: false },
              { label: `开始测速 (${targetCount.toLocaleString('zh-CN')} 个)`, cls: 'primary', value: true }
            ]
          });
          if (gen !== ext.contextGen || !state.user || !ok) return;
        }
      }

      const keys = Array.isArray(rowKeys) ? rowKeys : null;
      if ((scope === 'page' || scope === 'selected') && (!keys || !keys.length)) {
        message('没有可测速的节点', true);
        return;
      }

      ownsTesting = true;
      ext.testing = true;
      ext.testLaunching = false;
      for (const nid of nodeIds) if (nid) state.testingNodes.add(nid);
      const estTotal = scope === 'filtered_all' ? ext.filteredCount : (keys ? keys.length : 0);
      if (estTotal > 1) setProgressUI('an-test-progress', 0, estTotal);
      syncAllNodesActionButtons();
      renderAllNodesGrid();

      const res = await api.allNodesTest({ query: allNodesQueryPayload(), scope, rowKeys: keys });
      if (gen !== ext.contextGen || !state.user) return;
      const list = Array.isArray(res?.results) ? res.results : [];
      for (const r of list) if (r?.id) mergeLocalNodeResult(r.id, r, true);
      ext.testing = false;
      ownsTesting = false;
      for (const nid of nodeIds) if (nid) state.testingNodes.delete(nid);
      if ($('an-test-progress')) $('an-test-progress').hidden = true;
      await loadAllNodesQuery({ silent: true });
      if (gen !== ext.contextGen || !state.user) return;
      if (res?.cancelled) {
        message(`已取消测速 · 已完成 ${list.length} 个节点`);
      } else if (list.length === 1) {
        const r0 = list[0];
        const ipNote = r0.exitIp ? ` · 出口 ${r0.exitIp}` : '';
        message(`测速完成 · ${latencyLabel(r0)}${ipNote}`);
      } else {
        const passed = list.filter(r => r.outcome === 'pass').length;
        message(`本机测速完成：共测 ${list.length} 个，可用 ${passed} 个`);
      }
    } catch (error) {
      if (gen !== ext.contextGen || !state.user) return;
      if (!handleEngineError(error)) message(errorMessage(error, '测速失败'), true);
    } finally {
      if (gen === ext.contextGen) {
        ext.testLaunching = false;
        if (ownsTesting) {
          ext.testing = false;
          for (const nid of nodeIds) if (nid) state.testingNodes.delete(nid);
          if ($('an-test-progress')) $('an-test-progress').hidden = true;
          syncAllNodesActionButtons();
          if (state.user) renderAllNodesGrid();
        }
      }
    }
  }

  async function pickAllNodesAvailable(scope = 'page') {
    if (api.isWeb || typeof api.allNodesPickAvailable !== 'function' || !state.user) return;
    toggleAllNodesPickMenu(false);
    const gen = ext.contextGen;
    try {
      const pageRowKeys = scope === 'page' ? ext.items.map(i => i.rowKey) : null;
      const res = await api.allNodesPickAvailable(allNodesQueryPayload(), scope, pageRowKeys);
      if (gen !== ext.contextGen || !state.user) return;
      const keys = Array.isArray(res?.rowKeys) ? res.rowKeys : [];
      for (const rk of keys) {
        ext.picked.set(rk, String(rk).split(':')[0] || '');
      }
      renderAllNodesGrid();
      updateAllNodesBatchDock();
      if (!keys.length) {
        message('当前范围暂无本机实测可用节点（未测速视为不可用，请先测速）', true);
      } else {
        const skipped = Number(res?.skippedFullCount || 0);
        const scopeLabel = scope === 'page' ? '当前页' : '筛选全部';
        message(`已选中${scopeLabel} ${keys.length} 个本机实测可用节点${skipped ? `（跳过 ${skipped} 个满员来源）` : ''}`);
      }
    } catch (error) {
      if (gen !== ext.contextGen || !state.user) return;
      message(errorMessage(error, '选可用操作失败'), true);
    }
  }

  async function addAllNodesRowsToCompose(rowKeys) {
    if (api.isWeb || typeof api.allNodesResolveRows !== 'function' || !state.user) return;
    const cleanKeys = [...new Set((rowKeys || []).filter(Boolean))];
    if (!cleanKeys.length) return;
    const gen = ext.contextGen;
    try {
      const res = await api.allNodesResolveRows(cleanKeys);
      if (gen !== ext.contextGen || !state.user) return;
      const grouped = Array.isArray(res?.sources) ? res.sources : [];
      if (!grouped.length) {
        message('所选节点均来自已满员或不可用来源，未加入工作台', true);
        return;
      }
      for (const src of grouped) {
        const existing = state.compose.sources.get(src.id);
        const availById = new Map((existing?.availableNodes || []).map(n => [n.id, n]));
        for (const n of src.nodes || []) {
          if (!availById.has(n.id)) availById.set(n.id, { id: n.id, config: n.config, exitCountry: n.country || null });
        }
        const mergedSelected = existing ? [...existing.selectedEntries] : [];
        const seenIds = new Set(mergedSelected.map(e => e.id).filter(Boolean));
        for (const n of src.nodes || []) {
          if (!n?.id || seenIds.has(n.id)) continue;
          seenIds.add(n.id);
          mergedSelected.push({
            originalId: n.id,
            id: n.id,
            name: n.name || n.config?.name || '未命名节点',
            protocol: n.protocol || n.config?.type || '',
            country: n.country || null,
            status: 'available',
            via: 'id',
            config: n.config
          });
        }
        state.compose.sources.set(src.id, {
          id: src.id,
          title: src.title || existing?.title || '社区来源',
          provider: src.provider || existing?.provider || '',
          providerId: src.providerId ?? existing?.providerId ?? null,
          version: Number(src.version || existing?.version || 1),
          follow: false,
          status: 'current',
          kind: src.kind || existing?.kind || 'url',
          fetchedAt: src.fetchedAt || existing?.fetchedAt || null,
          availableNodes: [...availById.values()],
          selectedEntries: mergedSelected
        });
      }
      drawBasket();
      renderAllNodesGrid();
      const skipped = Number(res?.skippedFull || 0);
      message(`已加入 ${res?.totalNodes ?? cleanKeys.length} 个节点（来自 ${grouped.length} 个来源）至组合工作台${skipped ? `，已跳过 ${skipped} 个满员来源节点` : ''}`, false, {
        label: '查看工作台',
        onClick: () => void perform(() => showTab('compose'))
      });
    } catch (error) {
      if (gen !== ext.contextGen || !state.user) return;
      message(errorMessage(error, '加入工作台失败'), true);
    }
  }

  /* ---------------- Compose >30 Sources & Exit-IP Dedup Helpers ---------------- */

  function computeComposeDuplicateExitIpCount() {
    const seenIp = new Set();
    const seenId = new Set();
    let dup = 0;
    for (const src of state.compose.sources.values()) {
      if (src.status === 'source_unavailable') continue;
      for (const entry of src.selectedEntries) {
        if (entry.status !== 'available' || !entry.id || seenId.has(entry.id)) continue;
        seenId.add(entry.id);
        const r = state.results.get(entry.id);
        const ip = String(r?.exitIp || '').trim();
        if (r?.outcome === 'pass' && ip) {
          if (seenIp.has(ip)) dup += 1;
          else seenIp.add(ip);
        }
      }
    }
    return dup;
  }

  function refreshComposeEnhancements() {
    const overflowBanner = $('compose-overflow-banner');
    const exportSources = composeExportablePayloadSources();
    const payloadSources = composePayloadSources();
    const testable = composeUniqueTestableNodes();
    const overCount = Math.max(exportSources.length, payloadSources.length);
    if (overflowBanner) {
      if (!api.isWeb && overCount > ext.maxCompositionSources) {
        overflowBanner.hidden = false;
        overflowBanner.replaceChildren();
        const head = element('div', null, 'compose-info-head');
        head.append(icons.createIcon('info'), element('span', `跨 ${overCount} 个来源精选（当前服务端单订阅上限 ${ext.maxCompositionSources} 个来源）`));
        overflowBanner.append(
          head,
          element('p', `当前已跨 ${overCount} 个来源精选 ${testable.length} 个节点：「启用代理」与「下载 YAML」将在本机直接合成；点击「保存订阅」可一键聚合为 1 个私密来源生成云端订阅链接。`)
        );
      } else {
        overflowBanner.hidden = true;
        overflowBanner.replaceChildren();
      }
    }
    const dedupBtn = $('dedup-compose-exitip');
    if (dedupBtn) {
      const dup = computeComposeDuplicateExitIpCount();
      dedupBtn.hidden = api.isWeb || dup <= 0;
      if (dup > 0) dedupBtn.textContent = `按出口 IP 去重 (-${dup})`;
    }
    if (!api.isWeb) {
      for (const card of document.querySelectorAll('#nodes .node-card[data-node-id], #compose-sources .node-card[data-node-id]')) {
        const nodeId = card.dataset.nodeId;
        const r = nodeId ? state.results.get(nodeId) : null;
        const ip = r?.outcome === 'pass' ? String(r.exitIp || '').trim() : '';
        let chip = card.querySelector('.an-compose-exitip-chip');
        if (!ip) {
          if (chip) chip.remove();
          continue;
        }
        let metaRow = card.querySelector('.node-meta-row');
        if (!metaRow) {
          metaRow = element('div', null, 'node-meta-row');
          const top = card.querySelector('.node-card-top');
          if (top) top.insertAdjacentElement('afterend', metaRow);
          else card.append(metaRow);
        }
        if (!chip) {
          chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'an-compose-exitip-chip';
          metaRow.append(chip);
        }
        chip.textContent = `出口 ${ip}`;
        chip.dataset.tip = `实测真实出口 IP：${ip}（点击复制）`;
        chip.onclick = ev => {
          ev.stopPropagation();
          void api.copy(ip).then(() => message(`已复制出口 IP：${ip}`)).catch(() => {});
        };
      }
    }
  }

  if ($('dedup-compose-exitip')) {
    $('dedup-compose-exitip').onclick = () => {
      const groups = new Map();
      const seenIds = new Set();
      for (const src of state.compose.sources.values()) {
        if (src.status === 'source_unavailable') continue;
        for (const entry of src.selectedEntries) {
          if (entry.status !== 'available' || !entry.id || seenIds.has(entry.id)) continue;
          seenIds.add(entry.id);
          const r = state.results.get(entry.id);
          const ip = String(r?.exitIp || '').trim();
          if (r?.outcome === 'pass' && ip) {
            if (!groups.has(ip)) groups.set(ip, []);
            groups.get(ip).push({
              id: entry.id,
              delay: Number.isFinite(r.delay) ? r.delay : Number.MAX_SAFE_INTEGER,
              quality: Number(r.ipQuality?.qualityScore ?? -1)
            });
          }
        }
      }
      const dropIds = new Set();
      for (const items of groups.values()) {
        if (items.length <= 1) continue;
        items.sort((a, b) => a.delay - b.delay || b.quality - a.quality || String(a.id).localeCompare(String(b.id)));
        for (let i = 1; i < items.length; i++) dropIds.add(items[i].id);
      }
      if (!dropIds.size) {
        message('当前工作台无重复出口 IP 节点');
        return;
      }
      let removed = 0;
      for (const [sid, src] of state.compose.sources) {
        const kept = src.selectedEntries.filter(entry => {
          if (entry.status === 'available' && dropIds.has(entry.id)) { removed += 1; return false; }
          return true;
        });
        if (!kept.length) {
          state.compose.sources.delete(sid);
        } else {
          if (kept.length < src.selectedEntries.length) {
            src.follow = false;
            for (const entry of kept) {
              if (entry.via === 'follow') entry.via = 'id';
            }
          }
          src.selectedEntries = kept;
        }
      }
      drawWorkspace();
      message(`已按出口 IP 去重，保留最低延迟最优节点并移出 ${removed} 条重复出口节点`);
    };
  }

  function normalizedOriginKey() {
    return String(ext.apiOriginInfo.origin || DEFAULT_API_ORIGIN).trim().replace(/\/+$/, '').toLowerCase();
  }
  function scopeCachePrefix() {
    if (api.isWeb) return '';
    const norm = normalizedOriginKey();
    const def = String(ext.apiOriginInfo.defaultOrigin || DEFAULT_API_ORIGIN).trim().replace(/\/+$/, '').toLowerCase();
    return (!norm || norm === def) ? '' : `${norm}:`;
  }
  function loadPackedSubMap() {
    return loadJsonStorage(`${PACKED_SUB_MAP_PREFIX}${normalizedOriginKey()}:${state.user?.id || 'anon'}`, {});
  }
  function savePackedSubMapping(subId, packedSourceId) {
    if (!subId || !packedSourceId) return;
    const key = `${PACKED_SUB_MAP_PREFIX}${normalizedOriginKey()}:${state.user?.id || 'anon'}`;
    const map = loadJsonStorage(key, {});
    map[String(subId)] = String(packedSourceId);
    saveJsonStorage(key, map);
  }
  function composeNodesForLocalRender() {
    return composeUniqueTestableNodes().map(n => {
      const r = state.results.get(n.id);
      return { id: n.id, config: n.config, exitCountry: r?.exitCountry || n.exitCountry || null };
    });
  }

  async function openPackPrivateSubModal({ title, profileId, existingSubId, sourceCount }) {
    const nodes = composeNodesForLocalRender();
    if (!nodes.length) throw new Error('当前没有可打包的可用节点');
    if (nodes.length > ext.maxCompositionNodes) {
      throw new Error(`单条订阅最多导出 ${ext.maxCompositionNodes} 个节点（当前去重后 ${nodes.length} 个），请先精简节点`);
    }
    const wrap = element('div', null, 'api-origin-modal-body');
    wrap.append(
      element('p', `当前组合跨 ${sourceCount} 个来源（共 ${nodes.length} 个去重节点），超出当前服务端单条云端订阅最多引用 ${ext.maxCompositionSources} 个来源的限制。`),
      element('p', '可将当前已选节点一键聚合打包为你账号下的 1 个私密来源（仅自己可见），再自动生成并保存云端订阅链接；若含未测速节点，打包前将自动补齐本机测速。', 'muted')
    );
    const confirmed = await openModal({
      title: '一键聚合为私密来源并保存订阅',
      bodyNodes: [wrap],
      buttons: [
        { label: '取消', cls: 'quiet', value: false },
        { label: '一键打包为私密来源并保存订阅', cls: 'primary', value: true }
      ]
    });
    if (!confirmed) return;
    if (typeof api.packPrivateSubscription !== 'function') {
      throw new Error('当前环境不支持私密来源聚合打包，请使用桌面客户端');
    }

    const packedMap = loadPackedSubMap();
    const existingPackedSourceId = existingSubId ? (packedMap[String(existingSubId)] || null) : null;
    ext.packingPrivate = true;
    message('正在打包私密来源并生成云端订阅，请稍候…');
    try {
      const packed = await api.packPrivateSubscription({
        title,
        profileId,
        existingSubId: existingSubId || null,
        existingPackedSourceId,
        nodes
      });
      const sub = packed?.subscription || packed;
      if (sub?.id) {
        if (packed?.packedSourceId) {
          savePackedSubMapping(sub.id, packed.packedSourceId);
          state.pullCache?.delete?.(packed.packedSourceId);
        }
        state.catalogCache?.clear?.();
        state.detailsCache?.clear?.();
        state.tabFetchedAt.discover = 0;
        state.tabFetchedAt.publish = 0;
        state.tabFetchedAt.subscriptions = 0;
        state.subSelectionCache.delete(sub.id);
        state.subYamlCache.delete(sub.id);
        const savedSub = {
          ...sub,
          source_ids: Array.isArray(sub?.source_ids) ? sub.source_ids : (packed?.packedSourceId ? [packed.packedSourceId] : []),
          profile_id: sub?.profile_id ?? profileId,
          updated_at: sub?.updated_at || new Date().toISOString()
        };
        state.subscriptions = [savedSub, ...(state.subscriptions || []).filter(s => s.id !== savedSub.id && !s.isTourDemo)];
        state.activeSubscriptionId = savedSub.id;
      }
      if (existingSubId) {
        state.subSelectionCache.delete(existingSubId);
        state.subYamlCache.delete(existingSubId);
      }
      const copyTarget = sub?.url || sub?.publicUrl || sub?.localUrl || '';
      if (copyTarget) await api.copy(copyTarget).catch(() => {});
      if (sub?.id) {
        state.compose.editingSubId = sub.id;
        state.compose.editingSubTitle = sub.title || title;
      }
      state.compose.profileId = String(profileId);
      state.compose.legacy = false;
      await showTab('subscriptions');
      message(`已打包 ${packed?.nodeCount ?? nodes.length} 个节点为私密来源并保存订阅，链接已复制`);
    } finally {
      ext.packingPrivate = false;
      if ($('composition-progress')) $('composition-progress').hidden = true;
    }
  }

  /* ---------------- Local Node Storage Location Management ---------------- */

  function formatStorageBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function renderStorageLocationUi(hydrateInput = false, { forceHydrate = false } = {}) {
    const info = ext.storageInfo;
    const busy = Boolean(ext.storageBusy);
    const pill = $('settings-storage-pill');
    const desc = $('settings-storage-desc');
    const pathEl = $('settings-storage-current-path');
    const input = $('settings-storage-input');
    const openBtn = $('settings-storage-open-btn');
    const copyBtn = $('settings-storage-copy-btn');
    const pickBtn = $('settings-storage-pick-btn');
    const applyBtn = $('settings-storage-apply-btn');
    const resetBtn = $('settings-storage-reset-btn');

    if (pill) {
      pill.textContent = info.isCustom ? '自定义位置' : '默认位置';
      pill.className = `status-pill ${info.isCustom ? 'is-warn' : 'is-ok'}`;
    }
    if (desc) {
      const cnt = Number(info.fileCount || 0);
      if (cnt > 0) {
        desc.textContent = `${info.isCustom ? '自定义目录' : '默认目录'} · 已缓存 ${cnt.toLocaleString('zh-CN')} 个文件（约 ${formatStorageBytes(info.totalBytes)}）`;
      } else {
        desc.textContent = '缓存全站节点源文件与本机实测出口 IP 记录。';
      }
    }
    const displayDir = info.activeDir || info.baseDir || '尚未初始化';
    if (pathEl) {
      pathEl.textContent = displayDir;
      pathEl.dataset.tip = info.activeDir && info.baseDir && info.activeDir !== info.baseDir
        ? `当前账号缓存：${info.activeDir}\n根目录：${info.baseDir}`
        : displayDir;
    }
    if (input) {
      input.disabled = busy;
      if (hydrateInput && (forceHydrate || (!ext.storageInputDirty && !input.matches(':focus')))) {
        input.value = info.isCustom ? info.baseDir : '';
      }
    }
    if (openBtn) openBtn.disabled = busy;
    if (copyBtn) copyBtn.disabled = busy || !info.baseDir;
    if (pickBtn) pickBtn.disabled = busy;
    if (applyBtn) {
      applyBtn.disabled = busy;
      const lbl = applyBtn.querySelector('span');
      if (lbl) lbl.textContent = busy ? '迁移中…' : '保存并迁移';
      else applyBtn.textContent = busy ? '迁移中…' : '保存并迁移';
    }
    if (resetBtn) {
      resetBtn.hidden = !info.isCustom;
      resetBtn.disabled = busy;
    }
  }

  async function refreshStorageLocationUi(hydrateInput = false) {
    if (api.isWeb || typeof api.allNodesStorageInfo !== 'function') return;
    const gen = ext.contextGen;
    try {
      const info = await api.allNodesStorageInfo();
      if (!info || gen !== ext.contextGen) return;
      ext.storageInfo = {
        baseDir: String(info.baseDir || ''),
        defaultBaseDir: String(info.defaultBaseDir || ''),
        activeDir: String(info.activeDir || info.baseDir || ''),
        isCustom: Boolean(info.isCustom),
        fileCount: Number(info.fileCount || 0),
        totalBytes: Number(info.totalBytes || 0)
      };
      renderStorageLocationUi(hydrateInput);
    } catch {}
  }

  async function openStorageFolder(scope = 'active') {
    if (api.isWeb || typeof api.allNodesStorageOpen !== 'function') return;
    try {
      await api.allNodesStorageOpen(scope);
      message('已在资源管理器中打开节点保存位置');
    } catch (error) {
      message(errorMessage(error, '打开保存目录失败'), true);
    }
  }

  async function applyStorageLocation(customDir) {
    if (api.isWeb || typeof api.allNodesStorageSet !== 'function' || ext.storageBusy) return;
    const trimmed = String(customDir || '').trim();
    ext.storageBusy = true;
    renderStorageLocationUi(false);
    let saved = false;
    try {
      const res = await api.allNodesStorageSet({ customDir: trimmed || null, migrate: true });
      if (res) {
        ext.storageInfo = {
          baseDir: String(res.baseDir || ''),
          defaultBaseDir: String(res.defaultBaseDir || ''),
          activeDir: String(res.activeDir || res.baseDir || ''),
          isCustom: Boolean(res.isCustom),
          fileCount: Number(res.fileCount || 0),
          totalBytes: Number(res.totalBytes || 0)
        };
      }
      ext.storageInputDirty = false;
      saved = true;
      const migrated = Number(res?.migratedFiles || 0);
      const actionText = trimmed ? '已切换节点保存位置' : '已恢复默认节点保存位置';
      message(migrated > 0 ? `${actionText}（自动迁移 ${migrated} 个缓存文件）` : actionText);
      if (state.tab === 'all-nodes') void loadAllNodesQuery({ silent: true });
    } catch (error) {
      message(errorMessage(error, '更新节点保存位置失败'), true);
    } finally {
      ext.storageBusy = false;
      renderStorageLocationUi(saved, { forceHydrate: saved });
    }
  }

  if ($('settings-storage-input')) {
    $('settings-storage-input').oninput = () => {
      ext.storageInputDirty = true;
    };
  }
  if ($('an-open-storage-btn')) $('an-open-storage-btn').onclick = () => void openStorageFolder('active');
  if ($('settings-storage-open-btn')) $('settings-storage-open-btn').onclick = () => void openStorageFolder('active');
  if ($('settings-storage-copy-btn')) {
    $('settings-storage-copy-btn').onclick = () => {
      const target = ext.storageInfo.baseDir || ext.storageInfo.activeDir;
      if (!target) return;
      void api.copy(target).then(() => message('已复制节点保存路径')).catch(() => {});
    };
  }
  if ($('settings-storage-pick-btn')) {
    $('settings-storage-pick-btn').onclick = async () => {
      if (typeof api.allNodesStoragePick !== 'function') return;
      try {
        const res = await api.allNodesStoragePick();
        if (res?.pickedDir && $('settings-storage-input')) {
          $('settings-storage-input').value = res.pickedDir;
          ext.storageInputDirty = true;
        }
      } catch (error) {
        message(errorMessage(error, '打开文件夹选择器失败'), true);
      }
    };
  }
  if ($('settings-storage-apply-btn')) {
    $('settings-storage-apply-btn').onclick = () => {
      const val = ($('settings-storage-input')?.value || '').trim();
      if (!val) {
        message('请先浏览选择或输入自定义保存文件夹的绝对路径', true);
        $('settings-storage-input')?.focus();
        return;
      }
      void applyStorageLocation(val);
    };
  }
  if ($('settings-storage-reset-btn')) {
    $('settings-storage-reset-btn').onclick = () => void applyStorageLocation('');
  }

  /* ---------------- Self-Hosted Server Mirror Sync Linkage ---------------- */

  function setCompactSwitchChecked(btn, checked) {
    if (!btn) return;
    const val = Boolean(checked);
    btn.setAttribute('aria-checked', String(val));
    const lbl = btn.querySelector('.switch-state-label');
    if (lbl) lbl.textContent = val ? '已开启' : '未开启';
  }
  function getCompactSwitchChecked(btn) {
    return btn?.getAttribute('aria-checked') === 'true';
  }

  function renderMirrorSyncUi(hydrateInputs = false) {
    const ms = ext.mirrorSync;
    const busy = Boolean(ext.mirrorBusy);

    // Header pill button in #all-nodes
    const hdrBtn = $('an-mirror-sync-btn');
    const hdrLbl = $('an-mirror-sync-label');
    if (hdrBtn && hdrLbl) {
      hdrBtn.classList.remove('is-linked', 'is-warn');
      if (ms.enabled && ms.hasSession && ms.origin) {
        hdrBtn.classList.add('is-linked');
        hdrLbl.textContent = '自建服联动：已开启';
        hdrBtn.dataset.tip = `已联动自建服：${ms.origin}（点击增量同步/全量重拉时自动触发服务端同步）`;
      } else if (ms.enabled && !ms.hasSession) {
        hdrBtn.classList.add('is-warn');
        hdrLbl.textContent = '自建服联动：需重新绑定';
        hdrBtn.dataset.tip = '自建服管理员会话已失效或缺失，点击前往设置重新登录绑定';
      } else {
        hdrLbl.textContent = '自建服联动：未开启';
        hdrBtn.dataset.tip = '配置后，点击「增量同步 / 全量重拉」将自动联动触发自建服务器源站同步';
      }
    }

    // Settings card
    const pill = $('settings-mirror-pill');
    if (pill) {
      if (ms.enabled && ms.hasSession && ms.origin) {
        pill.textContent = '已连接';
        pill.className = 'status-pill is-ok';
      } else if (ms.enabled && !ms.hasSession) {
        pill.textContent = '会话待验证';
        pill.className = 'status-pill is-warn';
      } else {
        pill.textContent = '未开启';
        pill.className = 'status-pill';
      }
    }
    if (hydrateInputs) {
      setCompactSwitchChecked($('settings-mirror-enabled'), ms.enabled);
      setCompactSwitchChecked($('settings-mirror-sync-token'), ms.syncUpstreamToken !== false);
      if ($('settings-mirror-origin')) $('settings-mirror-origin').value = ms.origin || '';
      if ($('settings-mirror-username')) $('settings-mirror-username').value = ms.adminUsername || '';
      if ($('settings-mirror-password')) $('settings-mirror-password').value = '';
    }
    const pwdInput = $('settings-mirror-password');
    if (pwdInput) {
      pwdInput.placeholder = ms.hasSession
        ? '留空沿用已保存管理员会话（填写新密码则重新登录）'
        : '填写密码登录并 DPAPI 加密保存会话';
    }
    const sessPill = $('settings-mirror-session-pill');
    if (sessPill) sessPill.hidden = !ms.hasSession;

    const saveBtn = $('settings-mirror-save-btn');
    const testBtn = $('settings-mirror-test-btn');
    const clearBtn = $('settings-mirror-clear-btn');
    if (saveBtn) {
      saveBtn.disabled = busy;
      const lbl = saveBtn.querySelector('span:last-child');
      if (lbl) lbl.textContent = busy ? '连接验证中…' : '连接并保存联动';
    }
    if (testBtn) testBtn.disabled = busy || !ms.enabled || !ms.origin;
    if (clearBtn) {
      clearBtn.hidden = !(ms.enabled || ms.origin || ms.hasSession);
      clearBtn.disabled = busy;
    }
  }

  async function refreshMirrorSyncUi(hydrateInputs = false) {
    if (api.isWeb || typeof api.mirrorSyncInfo !== 'function') return;
    const gen = ext.contextGen;
    try {
      const info = await api.mirrorSyncInfo();
      if (!info || gen !== ext.contextGen) return;
      ext.mirrorSync = {
        enabled: Boolean(info.enabled),
        origin: String(info.origin || '').replace(/\/+$/, ''),
        syncUpstreamToken: info.syncUpstreamToken !== false,
        adminUsername: String(info.adminUsername || ''),
        hasSession: Boolean(info.hasSession)
      };
      renderMirrorSyncUi(Boolean(hydrateInputs) && !ext.mirrorInputDirty);
    } catch {}
  }

  function focusMirrorSettingsCard() {
    const genTab = document.querySelector('#settings-nav [data-settings-tab="general"]');
    if (genTab) genTab.click();
    const scrollAndFocus = () => {
      const modal = $('settings-modal');
      if (!modal || modal.hidden) return;
      const block = $('settings-mirror-sync-block');
      if (block) {
        const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        block.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'center' });
      }
      $('settings-mirror-origin')?.focus();
    };
    requestAnimationFrame(() => requestAnimationFrame(scrollAndFocus));
  }

  function openMirrorSettingsCard() {
    if (api.isWeb) return;
    const modal = $('settings-modal');
    if (modal && !modal.hidden) {
      ext.pendingSettingsFocus = null;
      focusMirrorSettingsCard();
      return;
    }
    ext.pendingSettingsFocus = 'mirror-sync';
    const accSettingsBtn = $('account-settings');
    if (accSettingsBtn) accSettingsBtn.click();
  }

  if ($('an-mirror-sync-btn')) $('an-mirror-sync-btn').onclick = () => openMirrorSettingsCard();

  for (const swId of ['settings-mirror-enabled', 'settings-mirror-sync-token']) {
    const sw = $(swId);
    if (sw) {
      sw.onclick = () => {
        ext.mirrorInputDirty = true;
        setCompactSwitchChecked(sw, !getCompactSwitchChecked(sw));
      };
    }
  }
  for (const inpId of ['settings-mirror-origin', 'settings-mirror-username', 'settings-mirror-password']) {
    const el = $(inpId);
    if (el) {
      el.oninput = () => {
        ext.mirrorInputDirty = true;
      };
    }
  }

  if ($('settings-mirror-save-btn')) {
    $('settings-mirror-save-btn').onclick = async () => {
      if (api.isWeb || typeof api.mirrorSyncSave !== 'function' || ext.mirrorBusy) return;
      const enabled = getCompactSwitchChecked($('settings-mirror-enabled'));
      const syncUpstreamToken = getCompactSwitchChecked($('settings-mirror-sync-token'));
      const origin = ($('settings-mirror-origin')?.value || '').trim();
      const username = ($('settings-mirror-username')?.value || '').trim();
      const password = $('settings-mirror-password')?.value || '';

      if (enabled && !origin) {
        message('启用自建服联动前，请先填写自建服 HTTPS 地址', true);
        $('settings-mirror-origin')?.focus();
        return;
      }
      ext.mirrorBusy = true;
      renderMirrorSyncUi(false);
      try {
        const res = await api.mirrorSyncSave({
          enabled,
          origin,
          syncUpstreamToken,
          username: username || null,
          password: password || null,
          clear: false
        });
        if (res) {
          ext.mirrorSync = {
            enabled: Boolean(res.enabled),
            origin: String(res.origin || '').replace(/\/+$/, ''),
            syncUpstreamToken: res.syncUpstreamToken !== false,
            adminUsername: String(res.adminUsername || ''),
            hasSession: Boolean(res.hasSession)
          };
        }
        ext.mirrorInputDirty = false;
        renderMirrorSyncUi(true);
        message(ext.mirrorSync.enabled ? '自建服联动同步已连接并保存' : '自建服联动配置已保存');
      } catch (error) {
        message(errorMessage(error, '保存自建服联动配置失败'), true);
      } finally {
        ext.mirrorBusy = false;
        renderMirrorSyncUi(false);
      }
    };
  }

  if ($('settings-mirror-test-btn')) {
    $('settings-mirror-test-btn').onclick = async () => {
      if (api.isWeb || typeof api.mirrorSyncTrigger !== 'function' || ext.mirrorBusy) return;
      ext.mirrorBusy = true;
      renderMirrorSyncUi(false);
      try {
        const res = await api.mirrorSyncTrigger({ force: false });
        if (res?.triggered) {
          message(res.alreadyRunning ? '自建服源站同步已在运行中' : (res.message || '已同步触发自建服源站同步'));
        } else if (res?.error) {
          if (res.authExpired) ext.mirrorSync.hasSession = false;
          message(res.error, true);
        } else {
          message('当前未启用自建服联动，请先保存开启', true);
        }
      } catch (error) {
        message(errorMessage(error, '触发自建服同步失败'), true);
      } finally {
        ext.mirrorBusy = false;
        renderMirrorSyncUi(false);
      }
    };
  }

  if ($('settings-mirror-clear-btn')) {
    $('settings-mirror-clear-btn').onclick = async () => {
      if (api.isWeb || typeof api.mirrorSyncSave !== 'function' || ext.mirrorBusy) return;
      ext.mirrorBusy = true;
      renderMirrorSyncUi(false);
      try {
        const res = await api.mirrorSyncSave({ clear: true, enabled: false, origin: '' });
        ext.mirrorSync = {
          enabled: Boolean(res?.enabled),
          origin: String(res?.origin || ''),
          syncUpstreamToken: res?.syncUpstreamToken !== false,
          adminUsername: String(res?.adminUsername || ''),
          hasSession: Boolean(res?.hasSession)
        };
        ext.mirrorInputDirty = false;
        renderMirrorSyncUi(true);
        message('已解除自建服联动并清除已存管理员会话');
      } catch (error) {
        message(errorMessage(error, '解除自建服联动失败'), true);
      } finally {
        ext.mirrorBusy = false;
        renderMirrorSyncUi(false);
      }
    };
  }

  /* ---------------- API Origin Switcher (Settings & Login) ---------------- */

  function syncSettingsApiOriginControls(mode) {
    const info = ext.apiOriginInfo;
    const locked = Boolean(info.envLocked);
    const effectiveMode = mode || (info.isCustom ? 'custom' : 'official');
    for (const btn of document.querySelectorAll('#settings-api-origin-seg [data-api-origin-mode]')) {
      const active = btn.dataset.apiOriginMode === effectiveMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-checked', String(active));
      btn.disabled = locked;
    }
    const customRow = $('settings-api-origin-custom-row');
    const input = $('settings-api-origin-input');
    const applyBtn = $('settings-api-origin-apply');
    const pill = $('settings-api-origin-pill');
    const lockHint = $('settings-api-origin-lock-hint');

    if (customRow) customRow.hidden = effectiveMode !== 'custom' && !locked;
    if (input) {
      input.disabled = locked;
      if (effectiveMode === 'custom' && !input.value.trim()) {
        input.value = info.isCustom ? info.origin : (ext.mirrorSync.origin || '');
      } else if (locked) {
        input.value = info.origin;
      }
    }
    if (applyBtn) applyBtn.hidden = locked;
    if (pill) {
      pill.textContent = info.isCustom ? '自定义服务端' : '官方源站';
      pill.className = `status-pill ${info.isCustom ? 'is-warn' : 'is-ok'}`;
    }
    if (lockHint) {
      lockHint.hidden = !locked;
      lockHint.textContent = locked ? `当前服务端地址已由环境变量 MCII_API_URL 锁定为 ${info.origin}，界面无法修改。` : '';
    }

    const loginRow = $('login-api-origin-row');
    const loginLabel = $('login-api-origin-label');
    const loginBtn = $('login-api-origin-btn');
    if (loginRow) loginRow.hidden = Boolean(api.isWeb);
    if (loginLabel) {
      loginLabel.textContent = info.isCustom
        ? `服务端：自定义 (${info.origin.replace(/^https?:\/\//i, '')})`
        : '服务端：官方源站 (proxy.mcii.cc)';
    }
    if (loginBtn) loginBtn.hidden = locked;
  }

  async function refreshApiOriginUi() {
    if (api.isWeb || typeof api.apiOriginInfo !== 'function') return;
    try {
      const info = await api.apiOriginInfo();
      if (info && info.origin) {
        ext.apiOriginInfo = {
          origin: String(info.origin).replace(/\/+$/, ''),
          defaultOrigin: String(info.defaultOrigin || DEFAULT_API_ORIGIN).replace(/\/+$/, ''),
          isCustom: Boolean(info.isCustom),
          envLocked: Boolean(info.envLocked)
        };
        setApiOriginGlobal(ext.apiOriginInfo.origin);
        const input = $('settings-api-origin-input');
        if (input) input.value = ext.apiOriginInfo.isCustom ? ext.apiOriginInfo.origin : '';
        syncSettingsApiOriginControls(ext.apiOriginInfo.isCustom ? 'custom' : 'official');
      }
    } catch {}
  }

  function validateClientApiOrigin(raw) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    let parsed;
    try { parsed = new URL(trimmed); } catch { throw new Error('请输入有效的服务端地址（例如 https://your-domain.example.com）'); }
    const isLocal = parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (parsed.protocol !== 'https:' && !isLocal) {
      throw new Error('自定义服务端地址必须使用 https://（仅本机调试允许 http://127.0.0.1）');
    }
    return parsed.origin;
  }

  async function applyApiOriginSwitch(rawOrigin) {
    if (api.isWeb || typeof api.setApiOrigin !== 'function') return;
    const normalized = validateClientApiOrigin(rawOrigin);
    if (state.user) bridge.flushUserTestCache(state.user.id);
    const res = await api.setApiOrigin(normalized);
    ext.apiOriginInfo = {
      origin: String(res?.origin || DEFAULT_API_ORIGIN).replace(/\/+$/, ''),
      defaultOrigin: String(res?.defaultOrigin || DEFAULT_API_ORIGIN).replace(/\/+$/, ''),
      isCustom: Boolean(res?.isCustom),
      envLocked: Boolean(res?.envLocked)
    };
    setApiOriginGlobal(ext.apiOriginInfo.origin);
    syncSettingsApiOriginControls(ext.apiOriginInfo.isCustom ? 'custom' : 'official');
    closeSettingsModal();

    state.pullCache.clear();
    state.catalogCache?.clear?.();
    state.detailsCache?.clear?.();
    state.subSelectionCache.clear();
    state.subYamlCache.clear();
    state.tabFetchedAt = {};
    state.cards = [];
    state.compose.sources.clear();
    state.results.clear();
    state.proxyOfflineDelays.clear();
    resetExtState();
    const switchGen = ext.contextGen;

    try {
      const user = await api.me();
      if (switchGen !== ext.contextGen) return;
      if (user) {
        await setUser(user);
        message(`已切换至${ext.apiOriginInfo.isCustom ? '自定义服务端' : '官方源站'}并恢复会话`);
        return;
      }
    } catch {}
    if (switchGen !== ext.contextGen) return;
    await setUser(null);
    if ($('login-error')) $('login-error').textContent = '';
    void refreshAuthOptions();
    void refreshAvailableOAuth();
    message(`已切换至${ext.apiOriginInfo.isCustom ? '自定义服务端' : '官方源站'}，请登录对应账号`);
  }

  async function openLoginApiOriginModal() {
    if (api.isWeb) return;
    await refreshApiOriginUi();
    const info = ext.apiOriginInfo;
    let draftMode = info.isCustom ? 'custom' : 'official';

    const body = element('div', null, 'api-origin-modal-body');
    body.append(element('p', '默认连接官方源站 https://proxy.mcii.cc，也可切换至自建服务端；每个服务端地址的登录会话独立保存。', 'muted'));

    const seg = element('div', null, 'segmented');
    seg.setAttribute('role', 'radiogroup');
    const offBtn = document.createElement('button');
    offBtn.type = 'button';
    offBtn.className = 'seg-btn';
    offBtn.textContent = '官方源站 (proxy.mcii.cc)';
    const cusBtn = document.createElement('button');
    cusBtn.type = 'button';
    cusBtn.className = 'seg-btn';
    cusBtn.textContent = '自定义服务端';
    seg.append(offBtn, cusBtn);

    const inputWrap = element('label', '自定义服务端地址（HTTPS）');
    const input = document.createElement('input');
    input.type = 'url';
    input.maxLength = 200;
    input.placeholder = 'https://your-domain.example.com';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = info.isCustom ? info.origin : (ext.mirrorSync.origin || '');
    inputWrap.append(input);

    const syncMode = () => {
      offBtn.classList.toggle('is-active', draftMode === 'official');
      cusBtn.classList.toggle('is-active', draftMode === 'custom');
      inputWrap.hidden = draftMode !== 'custom';
    };
    offBtn.onclick = () => { draftMode = 'official'; syncMode(); };
    cusBtn.onclick = () => { draftMode = 'custom'; syncMode(); input.focus(); };
    syncMode();

    body.append(seg, inputWrap);

    const ok = await openModal({
      title: '切换服务端 API 地址',
      bodyNodes: [body],
      buttons: [
        { label: '取消', cls: 'quiet', value: false },
        { label: '切换并重连', cls: 'primary', value: true }
      ]
    });
    if (!ok) return;
    try {
      await applyApiOriginSwitch(draftMode === 'official' ? '' : input.value);
    } catch (error) {
      message(errorMessage(error, '切换服务端失败'), true);
    }
  }

  /* ---------------- Wire All Controls & Events ---------------- */

  if (!api.isWeb && typeof api.onAllNodesSyncProgress === 'function') {
    api.onAllNodesSyncProgress(payload => {
      const prog = $('an-sync-progress');
      const fill = $('an-sync-progress-fill');
      const text = $('an-sync-progress-text');
      if (!prog || !fill || !text) return;
      if (payload?.phase === 'complete') { prog.hidden = true; return; }
      prog.hidden = false;
      const completed = Number(payload?.completed || 0);
      const total = Number(payload?.total || 0);
      if (total > 0) {
        const pct = Math.min(100, Math.round((completed / total) * 100));
        fill.classList.remove('is-indeterminate');
        fill.style.width = `${pct}%`;
        const phaseLabel = payload.phase === 'catalog' ? '扫描目录页' : '拉取来源节点';
        text.textContent = `${phaseLabel} ${completed} / ${total} (${pct}%) · 缓存命中 ${payload.cachedHits ?? 0} · 更新 ${payload.pulled ?? 0}`;
      } else {
        fill.classList.add('is-indeterminate');
        text.textContent = '正在扫描全站目录…';
      }
    });
  }

  if ($('an-sync-btn')) $('an-sync-btn').onclick = () => void startAllNodesSync(false);
  if ($('an-sync-force-btn')) $('an-sync-force-btn').onclick = () => void startAllNodesSync(true);
  if ($('an-guide-sync-btn')) $('an-guide-sync-btn').onclick = () => void startAllNodesSync(false);
  if ($('an-sync-cancel-btn')) $('an-sync-cancel-btn').onclick = () => { if (typeof api.allNodesSyncCancel === 'function') void api.allNodesSyncCancel().catch(() => {}); };

  let anSearchTimer = null;
  if ($('an-search')) {
    $('an-search').oninput = event => {
      ext.filters.q = event.target.value;
      clearTimeout(anSearchTimer);
      anSearchTimer = setTimeout(() => { ext.page = 1; void loadAllNodesQuery(); }, 180);
    };
  }
  if ($('an-favorites-btn')) $('an-favorites-btn').onclick = () => { ext.filters.favorites = !ext.filters.favorites; ext.page = 1; syncAllNodesFilterUi(); void loadAllNodesQuery(); };
  if ($('an-exclusive-btn')) $('an-exclusive-btn').onclick = () => { ext.filters.exclusive = !ext.filters.exclusive; ext.page = 1; syncAllNodesFilterUi(); void loadAllNodesQuery(); };
  if ($('an-prelim-dedup-btn')) $('an-prelim-dedup-btn').onclick = () => { ext.filters.preliminaryDedup = !ext.filters.preliminaryDedup; ext.page = 1; syncAllNodesFilterUi(); void loadAllNodesQuery(); };
  if ($('an-exitip-dedup-btn')) $('an-exitip-dedup-btn').onclick = () => { ext.filters.exitIpDedup = !ext.filters.exitIpDedup; ext.page = 1; syncAllNodesFilterUi(); void loadAllNodesQuery(); };

  for (const btn of document.querySelectorAll('#an-status-seg [data-an-status]')) {
    btn.onclick = () => setAllNodesStatusFilter(btn.dataset.anStatus);
  }
  for (const card of document.querySelectorAll('#an-kpi-strip [data-an-kpi-filter]')) {
    card.onclick = () => {
      const target = card.dataset.anKpiFilter;
      setAllNodesStatusFilter(target === 'hide_failed' && ext.filters.statusFilter === 'hide_failed' ? 'all' : target);
    };
  }

  if ($('an-test-page-btn')) {
    $('an-test-page-btn').onclick = () => void runAllNodesTest({
      scope: 'page',
      rowKeys: ext.items.map(i => i.rowKey),
      nodeIds: ext.items.map(i => i.nodeId)
    });
  }
  if ($('an-test-all-btn')) $('an-test-all-btn').onclick = () => void runAllNodesTest({ scope: 'filtered_all', rowKeys: null });
  const cancelTestFn = () => { if (typeof api.cancelTest === 'function') void api.cancelTest().catch(() => {}); };
  if ($('an-test-cancel-btn')) $('an-test-cancel-btn').onclick = cancelTestFn;
  if ($('an-batch-cancel-test')) $('an-batch-cancel-test').onclick = cancelTestFn;

  if ($('an-pick-avail-btn')) $('an-pick-avail-btn').onclick = () => void pickAllNodesAvailable('page');
  if ($('an-pick-avail-more')) {
    $('an-pick-avail-more').onclick = ev => {
      ev.stopPropagation();
      const menu = $('an-pick-avail-menu');
      toggleAllNodesPickMenu(menu ? menu.hidden : false);
    };
  }
  if ($('an-pick-avail-page')) $('an-pick-avail-page').onclick = () => void pickAllNodesAvailable('page');
  if ($('an-pick-avail-all')) $('an-pick-avail-all').onclick = () => void pickAllNodesAvailable('filtered_all');
  if ($('an-batch-pick-page')) $('an-batch-pick-page').onclick = () => void pickAllNodesAvailable('page');
  if ($('an-batch-pick-all')) $('an-batch-pick-all').onclick = () => void pickAllNodesAvailable('filtered_all');

  if ($('an-batch-all')) {
    $('an-batch-all').onclick = () => {
      for (const item of ext.items) if (!item.isFull) ext.picked.set(item.rowKey, item.sourceId);
      renderAllNodesGrid();
    };
  }
  if ($('an-batch-invert')) {
    $('an-batch-invert').onclick = () => {
      for (const item of ext.items) {
        if (item.isFull) continue;
        if (ext.picked.has(item.rowKey)) ext.picked.delete(item.rowKey);
        else ext.picked.set(item.rowKey, item.sourceId);
      }
      renderAllNodesGrid();
    };
  }
  if ($('an-batch-test')) {
    $('an-batch-test').onclick = () => {
      const keys = [...ext.picked.keys()];
      const nids = keys.map(k => String(k).split(':')[1]).filter(Boolean);
      void runAllNodesTest({ scope: 'selected', rowKeys: keys, nodeIds: nids });
    };
  }
  if ($('an-batch-compose')) $('an-batch-compose').onclick = () => void addAllNodesRowsToCompose([...ext.picked.keys()]);
  if ($('an-batch-clear')) $('an-batch-clear').onclick = () => { ext.picked.clear(); renderAllNodesGrid(); };

  for (const btn of document.querySelectorAll('#settings-api-origin-seg [data-api-origin-mode]')) {
    btn.onclick = () => {
      const mode = btn.dataset.apiOriginMode;
      syncSettingsApiOriginControls(mode);
      if (mode === 'official' && ext.apiOriginInfo.isCustom) {
        void perform(() => applyApiOriginSwitch(''));
      } else if (mode === 'custom') {
        $('settings-api-origin-input')?.focus();
      }
    };
  }
  if ($('settings-api-origin-apply')) {
    $('settings-api-origin-apply').onclick = () => void perform(() => applyApiOriginSwitch($('settings-api-origin-input')?.value || ''));
  }
  if ($('login-api-origin-btn')) $('login-api-origin-btn').onclick = () => void openLoginApiOriginModal();

  function resetExtState() {
    ext.contextGen += 1;
    ext.querySeq += 1;
    clearTimeout(liveRefreshTimer);
    liveRefreshTimer = null;
    clearTimeout(anSearchTimer);
    anSearchTimer = null;
    ext.maxCompositionSources = 30;
    ext.maxCompositionNodes = 2000;
    ext.packingPrivate = false;
    ext.hasCache = false;
    ext.syncing = false;
    ext.testing = false;
    ext.testLaunching = false;
    ext.storageInputDirty = false;
    ext.mirrorInputDirty = false;
    ext.pendingSettingsFocus = null;
    ext.lastSyncedAt = null;
    ext.sourcesCount = 0;
    ext.items = [];
    ext.countries = [];
    ext.protocols = [];
    ext.filteredCount = 0;
    ext.page = 1;
    ext.totalPages = 1;
    ext.picked.clear();
    ext.filters = {
      countries: [],
      provider: '',
      providerLabel: '',
      favorites: false,
      exclusive: false,
      protocol: '',
      q: '',
      preliminaryDedup: true,
      exitIpDedup: false,
      exitIpKeep: '1',
      statusFilter: 'all',
      sort: 'delay_asc'
    };
    if ($('an-search')) $('an-search').value = '';
    if ($('an-provider-picker-label')) $('an-provider-picker-label').textContent = '提供者：全部';
    protocolSelect?.setValue('');
    sortSelect?.setValue('delay_asc');
    if ($('an-sync-progress')) $('an-sync-progress').hidden = true;
    if ($('an-test-progress')) $('an-test-progress').hidden = true;
    allNodesCountryPicker.renderGrid();
    allNodesCountryPicker.updateLabel();
    syncAllNodesFilterUi();
  }

  function syncUserResultsWithRust() {
    if (api.isWeb || typeof api.allNodesSyncLocalResults !== 'function' || !state.user) return;
    const gen = ext.contextGen;
    const uid = state.user.id;
    void api.allNodesSyncLocalResults([...state.results.values()]).then(async () => {
      if (gen !== ext.contextGen || state.user?.id !== uid) return;
      if (typeof api.allNodesGetResults !== 'function') return;
      const diskMap = await api.allNodesGetResults(null).catch(() => null);
      if (gen !== ext.contextGen || state.user?.id !== uid) return;
      if (!diskMap || typeof diskMap !== 'object') return;
      let changed = false;
      for (const [id, entry] of Object.entries(diskMap)) {
        if (mergeLocalNodeResult(id, entry, false)) changed = true;
      }
      if (changed) scheduleSaveUserTestCache();
    }).catch(() => {});
  }

  /* ---------------- Enhanced Node Detail Modal (JSON & Protocol Share URI Copy) ---------------- */

  const ndCopyTimers = new WeakMap();

  function setCopyButtonVisual(btn, iconName, text, copied = false) {
    if (!btn) return;
    btn.classList.toggle('is-copied', copied);
    const nodes = [];
    if (icons) nodes.push(icons.createIcon(iconName));
    if (text) nodes.push(element('span', text));
    btn.replaceChildren(...nodes);
  }

  function resetCopyButtonVisual(btn) {
    if (!btn) return;
    const prev = ndCopyTimers.get(btn);
    if (prev) {
      clearTimeout(prev);
      ndCopyTimers.delete(btn);
    }
    const origLabel = btn.dataset.copyOrigLabel ?? '';
    const origIcon = btn.dataset.copyOrigIcon || 'copy';
    setCopyButtonVisual(btn, origIcon, origLabel, false);
  }

  function flashCopyButton(btn, copiedText = '已复制') {
    if (!btn) return;
    const prev = ndCopyTimers.get(btn);
    if (prev) clearTimeout(prev);
    const origLabel = btn.dataset.copyOrigLabel ?? '';
    const origIcon = btn.dataset.copyOrigIcon || 'copy';
    setCopyButtonVisual(btn, 'check', origLabel ? copiedText : '', true);
    const timer = setTimeout(() => {
      ndCopyTimers.delete(btn);
      setCopyButtonVisual(btn, origIcon, origLabel, false);
    }, 1400);
    ndCopyTimers.set(btn, timer);
  }

  async function copyNodeText(value, label = '', triggerBtn = null) {
    const text = String(value ?? '');
    let ok = false;
    if (typeof api.copy === 'function') {
      try {
        await api.copy(text);
        ok = true;
      } catch {}
    }
    if (!ok && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {}
    }
    if (!ok) {
      message(`复制失败，请手动选中复制${label ? ' ' + label : ''}`, true);
      return false;
    }
    message(`已复制${label ? ' ' + label : ''}`);
    if (triggerBtn) flashCopyButton(triggerBtn);
    return true;
  }

  function isPlainRecord(val) {
    return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
  }

  function formatNodeHost(server) {
    const host = String(server || '').trim();
    return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  }

  function isPlaceholderNodeConfig(config) {
    if (!isPlainRecord(config)) return true;
    const server = String(config.server ?? '').trim();
    if (!server || server === '来源已隐藏/下架') return true;
    const rawPort = String(config.port ?? '').trim();
    const portNum = Number(rawPort);
    if (!rawPort || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return true;
    return false;
  }

  function truthyNodeFlag(value) {
    return value === true || value === 1 || value === '1' || String(value).toLowerCase() === 'true';
  }

  function firstNodeStr(value) {
    if (Array.isArray(value)) return value.map(v => String(v || '').trim()).find(Boolean) || '';
    return value === undefined || value === null ? '' : String(value).trim();
  }

  function nodeStringList(value) {
    if (Array.isArray(value)) return value.map(v => String(v || '').trim()).filter(Boolean).join(',');
    return typeof value === 'string' ? value.trim() : '';
  }

  function nodeHeaderHost(headers) {
    if (!isPlainRecord(headers)) return '';
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'host') return firstNodeStr(v);
    }
    return '';
  }

  function toWellFormedStr(value) {
    const raw = String(value ?? '');
    return typeof raw.toWellFormed === 'function'
      ? raw.toWellFormed()
      : raw.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  }

  function safeEncodeURIComponent(value) {
    return encodeURIComponent(toWellFormedStr(value));
  }

  function qSet(q, key, value) {
    q.set(key, toWellFormedStr(value));
  }

  function utf8ToBase64(text) {
    const bytes = new TextEncoder().encode(toWellFormedStr(text));
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function utf8ToBase64Url(text) {
    return utf8ToBase64(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function normalizeBandwidthMbps(value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value === 'number') {
      return Number.isFinite(value) && value > 0 ? String(Math.max(1, Math.round(value))) : '';
    }
    const raw = String(value).trim();
    if (!raw) return '';
    const m = raw.match(/^(\d+(?:\.\d+)?)\s*([kmgt]?b(?:ps|it\/s)?|[kmgt])?$/i);
    if (!m) return '';
    const num = Number(m[1]);
    if (!Number.isFinite(num) || num <= 0) return '';
    const unit = (m[2] || 'm').toLowerCase();
    let mbps = num;
    if (unit.startsWith('k')) mbps = num / 1000;
    else if (unit.startsWith('g')) mbps = num * 1000;
    else if (unit.startsWith('t')) mbps = num * 1000000;
    else if (unit === 'b' || unit === 'bps' || unit === 'bit/s') mbps = num / 1000000;
    return String(Math.max(1, Math.round(mbps)));
  }

  function formatNodeProtocolLabel(type, tls = false) {
    const raw = String(type || '').trim().toLowerCase();
    const map = {
      vless: 'VLESS',
      vmess: 'VMess',
      trojan: 'Trojan',
      ss: 'SS',
      shadowsocks: 'SS',
      ssr: 'SSR',
      shadowsocksr: 'SSR',
      hysteria2: 'HY2',
      hy2: 'HY2',
      hysteria: 'Hysteria',
      tuic: 'TUIC',
      anytls: 'AnyTLS',
      socks5: 'SOCKS5',
      http: truthyNodeFlag(tls) ? 'HTTPS' : 'HTTP',
      https: 'HTTPS',
      wireguard: 'WireGuard',
      snell: 'Snell'
    };
    return map[raw] || (raw ? raw.toUpperCase() : '协议');
  }

  function escapeSip002PluginOpt(value) {
    return toWellFormedStr(value).replace(/([\\;=:])/g, '\\$1');
  }

  function buildSsSip002Plugin(pluginName, pluginOpts) {
    const raw = String(pluginName || '').trim().toLowerCase();
    if (!raw) return '';
    const opts = isPlainRecord(pluginOpts) ? pluginOpts : {};
    if (raw === 'obfs' || raw === 'obfs-local' || raw === 'simple-obfs') {
      const parts = ['obfs-local'];
      if (opts.mode) parts.push(`obfs=${escapeSip002PluginOpt(opts.mode)}`);
      if (opts.host) parts.push(`obfs-host=${escapeSip002PluginOpt(opts.host)}`);
      if (opts.path) parts.push(`obfs-uri=${escapeSip002PluginOpt(opts.path)}`);
      return parts.join(';');
    }
    if (raw === 'v2ray-plugin') {
      const parts = ['v2ray-plugin'];
      if (opts.mode) parts.push(`mode=${escapeSip002PluginOpt(opts.mode)}`);
      if (opts.host) parts.push(`host=${escapeSip002PluginOpt(opts.host)}`);
      if (opts.path) parts.push(`path=${escapeSip002PluginOpt(opts.path)}`);
      if (truthyNodeFlag(opts.tls)) parts.push('tls');
      if (opts.mux === false) parts.push('mux=0');
      return parts.join(';');
    }
    return null;
  }

  function appendCommonTransportParams(q, config) {
    if (!config.network) return;
    const net = String(config.network).trim().toLowerCase();
    if (!net) return;
    qSet(q, 'type', net);
    if (net === 'ws') {
      const ws = isPlainRecord(config['ws-opts']) ? config['ws-opts'] : {};
      if (ws.path) qSet(q, 'path', ws.path);
      const h = nodeHeaderHost(ws.headers);
      if (h) qSet(q, 'host', h);
    } else if (net === 'grpc') {
      const sn = config['grpc-opts']?.['grpc-service-name'];
      if (sn) qSet(q, 'serviceName', sn);
    } else if (net === 'h2') {
      const h2 = isPlainRecord(config['h2-opts']) ? config['h2-opts'] : {};
      const p = firstNodeStr(h2.path);
      const h = firstNodeStr(h2.host);
      if (p) qSet(q, 'path', p);
      if (h) qSet(q, 'host', h);
    } else if (net === 'http') {
      const ho = isPlainRecord(config['http-opts']) ? config['http-opts'] : {};
      const p = firstNodeStr(ho.path);
      const h = nodeHeaderHost(ho.headers);
      if (p) qSet(q, 'path', p);
      if (h) qSet(q, 'host', h);
    } else if (net === 'xhttp' || net === 'splithttp') {
      const xo = isPlainRecord(config['xhttp-opts'])
        ? config['xhttp-opts']
        : (isPlainRecord(config['splithttp-opts']) ? config['splithttp-opts'] : {});
      const p = firstNodeStr(xo.path);
      const h = firstNodeStr(xo.host) || nodeHeaderHost(xo.headers);
      const m = firstNodeStr(xo.mode);
      if (p) qSet(q, 'path', p);
      if (h) qSet(q, 'host', h);
      if (m) qSet(q, 'mode', m);
      if (xo.extra !== undefined && xo.extra !== null && xo.extra !== '') {
        qSet(q, 'extra', typeof xo.extra === 'string' ? xo.extra : JSON.stringify(xo.extra));
      }
    }
  }

  function buildNodeShareUriInner(config) {
    if (!isPlainRecord(config) || config['dialer-proxy']) return null;
    const rawType = String(config.type || '').trim().toLowerCase();
    const type = rawType === 'hy2'
      ? 'hysteria2'
      : rawType === 'shadowsocks'
        ? 'ss'
        : rawType === 'shadowsocksr'
          ? 'ssr'
          : rawType;
    const server = toWellFormedStr(config.server || '').trim();
    const port = Number(config.port);
    const name = toWellFormedStr(config.name || server || 'MCII').trim();
    if (!server || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    const hostPort = `${formatNodeHost(server)}:${port}`;
    const hash = `#${safeEncodeURIComponent(name)}`;

    if (type === 'ss') {
      if (!config.cipher || !config.password) return null;
      const cipherStr = toWellFormedStr(config.cipher).trim();
      const passStr = toWellFormedStr(config.password);
      const cred = cipherStr.toLowerCase().startsWith('2022-')
        ? `${safeEncodeURIComponent(cipherStr)}:${safeEncodeURIComponent(passStr)}`
        : utf8ToBase64Url(`${cipherStr}:${passStr}`);
      if (config.plugin) {
        const pluginSpec = buildSsSip002Plugin(config.plugin, config['plugin-opts']);
        if (!pluginSpec) return null;
        const q = new URLSearchParams();
        qSet(q, 'plugin', pluginSpec);
        return `ss://${cred}@${hostPort}/?${q.toString()}${hash}`;
      }
      return `ss://${cred}@${hostPort}${hash}`;
    }

    if (type === 'ssr') {
      if (!config.cipher || !config.password || !config.protocol || !config.obfs) return null;
      const q = new URLSearchParams();
      if (config['obfs-param']) qSet(q, 'obfsparam', utf8ToBase64Url(config['obfs-param']));
      if (config['protocol-param']) qSet(q, 'protoparam', utf8ToBase64Url(config['protocol-param']));
      qSet(q, 'remarks', utf8ToBase64Url(name));
      const core = `${formatNodeHost(server)}:${port}:${toWellFormedStr(config.protocol)}:${toWellFormedStr(config.cipher)}:${toWellFormedStr(config.obfs)}:${utf8ToBase64Url(config.password)}/?${q.toString()}`;
      return `ssr://${utf8ToBase64Url(core)}`;
    }

    if (type === 'vmess') {
      if (!config.uuid) return null;
      const net = String(config.network || 'tcp').toLowerCase();
      if (!['tcp', 'ws', 'grpc', 'h2', 'http'].includes(net)) return null;
      const payload = {
        v: '2',
        ps: name,
        add: server,
        port: String(port),
        id: String(config.uuid),
        aid: String(Number(config.alterId || 0)),
        scy: String(config.cipher || 'auto'),
        net,
        type: 'none',
        tls: truthyNodeFlag(config.tls) ? 'tls' : ''
      };
      const sni = config.servername || config.sni;
      if (sni) payload.sni = String(sni);
      const alpn = nodeStringList(config.alpn);
      if (alpn) payload.alpn = alpn;
      if (config['client-fingerprint']) payload.fp = String(config['client-fingerprint']);
      if (net === 'ws') {
        const ws = isPlainRecord(config['ws-opts']) ? config['ws-opts'] : {};
        payload.path = String(ws.path || '/');
        const h = nodeHeaderHost(ws.headers);
        if (h) payload.host = h;
      } else if (net === 'grpc') {
        payload.path = String(config['grpc-opts']?.['grpc-service-name'] || '');
      } else if (net === 'h2') {
        const h2 = isPlainRecord(config['h2-opts']) ? config['h2-opts'] : {};
        const p = firstNodeStr(h2.path);
        const h = firstNodeStr(h2.host);
        if (p) payload.path = p;
        if (h) payload.host = h;
      } else if (net === 'http') {
        const ho = isPlainRecord(config['http-opts']) ? config['http-opts'] : {};
        const p = firstNodeStr(ho.path);
        const h = nodeHeaderHost(ho.headers);
        if (p) payload.path = p;
        if (h) payload.host = h;
      }
      return `vmess://${utf8ToBase64(JSON.stringify(payload))}`;
    }

    if (type === 'hysteria') {
      const q = new URLSearchParams();
      if (config.protocol) qSet(q, 'protocol', config.protocol);
      const rawAuth = config['auth-str'] ?? config.auth_str ?? config.auth;
      const auth = rawAuth !== undefined && rawAuth !== null ? toWellFormedStr(rawAuth) : '';
      if (auth !== '') qSet(q, 'auth', auth);
      const peer = firstNodeStr(config.sni || config.servername);
      if (peer) qSet(q, 'peer', peer);
      if (truthyNodeFlag(config['skip-cert-verify'])) qSet(q, 'insecure', '1');
      const upMbps = normalizeBandwidthMbps(config.up ?? config['up-speed']);
      const downMbps = normalizeBandwidthMbps(config.down ?? config['down-speed']);
      if (upMbps) qSet(q, 'upmbps', upMbps);
      if (downMbps) qSet(q, 'downmbps', downMbps);
      const alpn = nodeStringList(config.alpn);
      if (alpn) qSet(q, 'alpn', alpn);
      const obfsRaw = config.obfs !== undefined && config.obfs !== null ? toWellFormedStr(config.obfs) : '';
      const obfsPwd = config['obfs-password'] !== undefined && config['obfs-password'] !== null
        ? toWellFormedStr(config['obfs-password'])
        : '';
      if (obfsPwd !== '') {
        qSet(q, 'obfs', firstNodeStr(config.obfs) || 'xplus');
        qSet(q, 'obfsParam', obfsPwd);
      } else if (obfsRaw !== '') {
        qSet(q, 'obfs', 'xplus');
        qSet(q, 'obfsParam', obfsRaw);
      }
      const qs = q.toString();
      return `hysteria://${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    if (type === 'vless' || type === 'trojan' || type === 'hysteria2' || type === 'tuic' || type === 'anytls') {
      const q = new URLSearchParams();
      let userInfo = '';
      if (type === 'vless') {
        if (!config.uuid) return null;
        userInfo = safeEncodeURIComponent(config.uuid);
        const enc = firstNodeStr(config.encryption);
        if (enc && enc.toLowerCase() !== 'none') qSet(q, 'encryption', enc);
        if (config.flow) qSet(q, 'flow', config.flow);
        if (config['reality-opts']?.['public-key']) {
          qSet(q, 'security', 'reality');
          qSet(q, 'pbk', config['reality-opts']['public-key']);
          if (config['reality-opts']['short-id']) qSet(q, 'sid', config['reality-opts']['short-id']);
          if (config['reality-opts']['spider-x']) qSet(q, 'spx', config['reality-opts']['spider-x']);
        } else if (truthyNodeFlag(config.tls)) {
          qSet(q, 'security', 'tls');
        } else {
          qSet(q, 'security', 'none');
        }
      } else if (type === 'tuic') {
        if (!config.uuid) return null;
        userInfo = config.password
          ? `${safeEncodeURIComponent(config.uuid)}:${safeEncodeURIComponent(config.password)}`
          : safeEncodeURIComponent(config.uuid);
        if (config['congestion-controller']) qSet(q, 'congestion_control', config['congestion-controller']);
        if (config['udp-relay-mode']) qSet(q, 'udp_relay_mode', config['udp-relay-mode']);
        if (truthyNodeFlag(config['disable-sni'])) qSet(q, 'disable_sni', '1');
      } else {
        if (!config.password) return null;
        userInfo = safeEncodeURIComponent(config.password);
        if (type === 'hysteria2') {
          if (config.obfs) qSet(q, 'obfs', config.obfs);
          if (config['obfs-password']) qSet(q, 'obfs-password', config['obfs-password']);
          if (config.fingerprint) qSet(q, 'pinSHA256', config.fingerprint);
        }
      }

      const sni = config.servername || config.sni;
      if (sni) qSet(q, 'sni', sni);
      const alpn = nodeStringList(config.alpn);
      if (alpn) qSet(q, 'alpn', alpn);
      if (config['client-fingerprint']) qSet(q, 'fp', config['client-fingerprint']);
      if (truthyNodeFlag(config['skip-cert-verify'])) {
        qSet(q, type === 'hysteria2' || type === 'tuic' || type === 'anytls' ? 'insecure' : 'allowInsecure', '1');
      }
      appendCommonTransportParams(q, config);
      const scheme = type === 'hysteria2' ? 'hy2' : type;
      const qs = q.toString();
      return `${scheme}://${userInfo}@${hostPort}${qs ? `?${qs}` : ''}${hash}`;
    }

    if (type === 'http' || type === 'https' || type === 'socks5') {
      const scheme = type === 'http' && truthyNodeFlag(config.tls) ? 'https' : type;
      const user = config.username ? safeEncodeURIComponent(config.username) : '';
      const pass = config.password ? safeEncodeURIComponent(config.password) : '';
      const auth = user || pass ? `${user}:${pass}@` : '';
      return `${scheme}://${auth}${hostPort}${hash}`;
    }

    return null;
  }

  function buildNodeShareUri(config) {
    try {
      return buildNodeShareUriInner(config);
    } catch {
      return null;
    }
  }

  function makeCompactCopyBtn(text = '复制', ariaLabel = '复制') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'quiet an-nd-copy-btn';
    btn.dataset.copyOrigLabel = text;
    btn.dataset.copyOrigIcon = 'copy';
    btn.setAttribute('aria-label', ariaLabel);
    setCopyButtonVisual(btn, 'copy', text, false);
    return btn;
  }

  function openEnhancedNodeDetailModal(node, sample, local, snapshot, helpers = {}) {
    const config = isPlainRecord(node?.config) ? node.config : {};
    const isPlaceholder = isPlaceholderNodeConfig(config);
    const root = element('div', null, 'an-nd-root');

    /* --- Top Half: Compact Original Summary (dl.kv-grid) --- */
    const exitVerified = flags.resolveVerifiedExit(local?.exitCountry
      ? { exitCountry: local.exitCountry, method: 'desktop-egress' }
      : sample?.exitRegion || sample?.exit || node?.exit);

    const serverDisplay = isPlaceholder
      ? `${config.server || '—'}${config.port !== undefined && config.port !== '' ? ':' + config.port : ''}`
      : `${formatNodeHost(config.server)}:${config.port}`;

    const dl = document.createElement('dl');
    dl.className = 'kv-grid an-nd-summary';
    const appendKv = (key, valNodeOrText) => {
      dl.append(element('dt', key));
      const dd = element('dd');
      if (typeof valNodeOrText === 'string') dd.textContent = valNodeOrText;
      else if (valNodeOrText) dd.append(valNodeOrText);
      dl.append(dd);
    };

    appendKv('节点名称', String(config.name || '—'));
    appendKv('传输协议', `${String(config.type || '').toUpperCase() || '—'}${config.network ? ' / ' + config.network : ''}`);
    appendKv('服务器地址', serverDisplay);
    appendKv(
      '实测出口',
      exitVerified
        ? `${exitVerified.name} (${exitVerified.code})${exitVerified.verifiedAt ? ' · ' + time(exitVerified.verifiedAt) : ''}`
        : '出口地区未知'
    );

    if (!api.isWeb && local?.exitIp) {
      const ipWrap = element('div', null, 'an-nd-ip-copy-wrap');
      const ipCode = element('code', local.exitIp, 'an-nd-mono-pill');
      const ipCopyBtn = makeCompactCopyBtn('复制', `复制实测出口 IP ${local.exitIp}`);
      ipCopyBtn.classList.add('an-nd-copy-xs');
      const doCopyIp = () => void copyNodeText(local.exitIp, '实测出口 IP', ipCopyBtn);
      ipCopyBtn.onclick = doCopyIp;
      ipCode.onclick = () => {
        if (window.getSelection()?.toString()) return;
        doCopyIp();
      };
      ipCode.dataset.tip = '点击复制实测出口 IP';
      ipWrap.append(ipCode, ipCopyBtn);
      appendKv('实测出口 IP', ipWrap);
    }

    appendKv('提供者自测', sample?.provider ? latencyLabel(sample.provider) : '未测');
    if (sample?.providerRetest) {
      appendKv('提供者复测', latencyLabel(sample.providerRetest));
    }
    appendKv(
      '用户均值',
      sample?.usage
        ? `${sample.usage.delay === null ? '无延迟记录' : sample.usage.delay + ' ms'} · ${sample.usage.passed} / ${sample.usage.total} 可用`
        : '暂无'
    );
    if (!api.isWeb) {
      appendKv('我的测速', latencyLabel(local));
    }

    const qualityCell = element('dd');
    if (api.isWeb) {
      if (typeof helpers.renderWebQualityGate === 'function') {
        qualityCell.append(helpers.renderWebQualityGate());
      } else {
        qualityCell.textContent = '桌面客户端可查看';
      }
    } else {
      const qualityData = typeof helpers.nodeIpQuality === 'function'
        ? helpers.nodeIpQuality(local, sample?.exitRegion)
        : (local?.ipQuality ?? sample?.exitRegion?.quality);
      qualityCell.append(renderQualityBadges(qualityData));
    }
    dl.append(element('dt', '出口质量'), qualityCell);
    root.append(dl);

    /* --- Bottom Half: JSON & Protocol Share URI Panel --- */
    const configPanel = element('section', null, 'an-nd-config-panel');
    let buttons;

    if (isPlaceholder) {
      const notice = element('div', null, 'an-nd-placeholder-note');
      if (icons) notice.append(icons.createIcon('info'));
      notice.append(element('span', '该来源已隐藏或下架，暂无完整节点配置'));
      configPanel.append(notice);
      buttons = [{ label: '关闭', cls: 'primary', value: true }];
    } else {
      const jsonText = JSON.stringify(config, null, 2);
      const shareUri = buildNodeShareUri(config);
      const protoLabel = formatNodeProtocolLabel(config.type, config.tls);
      const uriTabLabel = `${protoLabel} 链接`;

      const formats = {
        json: { key: 'json', label: 'JSON 格式', text: jsonText, isUri: false },
        uri: { key: 'uri', label: uriTabLabel, text: shareUri || '', isUri: true }
      };

      let activeFormat = 'json';

      const head = element('div', null, 'an-nd-config-head');
      const seg = element('div', null, 'segmented an-nd-format-seg');
      seg.setAttribute('role', 'tablist');
      seg.setAttribute('aria-label', '节点配置格式');

      const copyPreviewBtn = makeCompactCopyBtn('复制当前预览', '复制当前预览内容');
      copyPreviewBtn.classList.add('an-nd-copy-preview-btn');

      const pre = element('pre', null, 'an-nd-codebox');
      const codeEl = element('code', '');
      pre.append(codeEl);

      const tabButtons = new Map();
      const applyFormat = (fmtKey, { resetCopyBtn = true } = {}) => {
        if (fmtKey === 'uri' && !shareUri) return;
        activeFormat = fmtKey;
        const spec = formats[fmtKey];
        for (const [k, btn] of tabButtons.entries()) {
          const active = k === fmtKey;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-selected', String(active));
        }
        codeEl.textContent = spec.text;
        pre.classList.toggle('is-uri', Boolean(spec.isUri));
        pre.scrollTop = 0;
        pre.scrollLeft = 0;
        if (resetCopyBtn) resetCopyButtonVisual(copyPreviewBtn);
      };

      for (const fmtKey of ['json', 'uri']) {
        const spec = formats[fmtKey];
        const tabBtn = document.createElement('button');
        tabBtn.type = 'button';
        tabBtn.className = 'seg-btn';
        tabBtn.dataset.ndFormat = fmtKey;
        tabBtn.setAttribute('role', 'tab');
        tabBtn.setAttribute('aria-selected', String(fmtKey === activeFormat));
        tabBtn.textContent = spec.label;
        if (fmtKey === 'uri' && !shareUri) {
          const disabledTip = '该协议暂不支持单条链接格式，请复制 JSON 格式';
          tabBtn.disabled = true;
          tabBtn.dataset.tip = disabledTip;
          const tipWrap = element('span', null, 'an-nd-seg-tip-wrap');
          tipWrap.dataset.tip = disabledTip;
          tipWrap.append(tabBtn);
          seg.append(tipWrap);
        } else {
          tabBtn.onclick = () => applyFormat(fmtKey);
          seg.append(tabBtn);
        }
        tabButtons.set(fmtKey, tabBtn);
      }

      copyPreviewBtn.onclick = () => {
        const spec = formats[activeFormat];
        void copyNodeText(spec.text, spec.label, copyPreviewBtn);
      };

      head.append(seg, copyPreviewBtn);
      configPanel.append(head, pre);
      applyFormat('json');

      buttons = [
        ...(shareUri
          ? [{
              label: `复制 ${protoLabel} 链接`,
              cls: 'quiet',
              onClick: () => {
                applyFormat('uri', { resetCopyBtn: false });
                void copyNodeText(shareUri, uriTabLabel, copyPreviewBtn);
                return false;
              }
            }]
          : []),
        {
          label: '复制 JSON',
          cls: 'primary',
          onClick: () => {
            applyFormat('json', { resetCopyBtn: false });
            void copyNodeText(jsonText, 'JSON 格式', copyPreviewBtn);
            return false;
          }
        },
        { label: '关闭', cls: 'quiet', value: true }
      ];
    }

    root.append(configPanel);

    void openModal({
      title: '节点详情',
      wide: true,
      bodyNodes: [root],
      buttons
    });
    return true;
  }

  /* ---------------- Public Plugin Hooks for ui/app.js ---------------- */

  window.mciiAllNodes = {
    scopeCachePrefix,
    openNodeDetailModal: openEnhancedNodeDetailModal,
    buildNodeShareUri,
    onReset: resetExtState,

    beforeUserInit: async () => {
      if (api.isWeb) return;
      await refreshApiOriginUi();
    },

    onBootData: boot => {
      if (boot?.limits) {
        const ms = Number(boot.limits.maxCompositionSources);
        const mn = Number(boot.limits.maxCompositionNodes);
        if (Number.isFinite(ms) && ms >= 1) ext.maxCompositionSources = ms;
        if (Number.isFinite(mn) && mn >= 1) ext.maxCompositionNodes = mn;
      }
    },

    onUserChanged: user => {
      if (!user || api.isWeb) return;
      syncUserResultsWithRust();
      void refreshApiOriginUi();
      void refreshStorageLocationUi(false);
      void refreshMirrorSyncUi(false);
    },

    onShowTab: async () => {
      if (api.isWeb) {
        await showTab('discover');
        return;
      }
      await loadAllNodesQuery();
    },

    onDrawWorkspace: refreshComposeEnhancements,

    handleComposeSave: async (form, sources, profileId) => {
      if (api.isWeb) return false;
      const maxSources = ext.maxCompositionSources || 30;
      const maxNodes = ext.maxCompositionNodes || 2000;
      if (sources.length > maxSources && typeof api.packPrivateSubscription === 'function') {
        await openPackPrivateSubModal({
          title: String(form.title || '').trim() || '我的聚合订阅',
          profileId,
          existingSubId: form.existing || null,
          sourceCount: sources.length
        });
        return true;
      }
      // If custom self-hosted server raised maxCompositionSources > 30, bypass app.js hardcoded 30 cap
      if (sources.length > 30 && sources.length <= maxSources) {
        const approxNodes = [...state.compose.sources.values()].reduce((sum, s) => sum + (s.follow ? Number(s.nodeCount || s.total || 0) : (s.selectedEntries?.length || 0)), 0);
        if (approxNodes > maxNodes) throw new Error(`单条订阅最多导出 ${maxNodes} 个节点（当前约 ${approxNodes} 个），请精简节点以避免客户端卡顿`);
        try {
          const result = await api.save(form.existing || null, { title: form.title, profileId, sources });
          if (result?.id) {
            state.subSelectionCache.delete(result.id);
            state.subYamlCache.delete(result.id);
            const savedSub = {
              ...result,
              source_ids: Array.isArray(result?.source_ids) ? result.source_ids : sources.map(s => s.id),
              source_versions: Array.isArray(result?.source_versions) ? result.source_versions : sources.map(s => s.version),
              profile_id: result?.profile_id ?? profileId,
              updated_at: result?.updated_at || new Date().toISOString()
            };
            state.subscriptions = [savedSub, ...(state.subscriptions || []).filter(s => s.id !== savedSub.id && !s.isTourDemo)];
            state.activeSubscriptionId = savedSub.id;
            state.tabFetchedAt.subscriptions = Date.now();
          }
          if (form.existing) {
            state.subSelectionCache.delete(form.existing);
            state.subYamlCache.delete(form.existing);
          }
          await api.copy(result.url);
          state.compose.editingSubId = result.id;
          state.compose.editingSubTitle = result.title;
          state.compose.profileId = String(profileId);
          state.compose.legacy = false;
          await showTab('subscriptions');
          message('订阅已保存，链接已复制');
        } catch (err) {
          const msg = errorMessage(err, '');
          if (typeof api.packPrivateSubscription === 'function' && /最多.*来源|来源.*上限|30\s*个来源/.test(msg)) {
            await openPackPrivateSubModal({
              title: String(form.title || '').trim() || '我的聚合订阅',
              profileId,
              existingSubId: form.existing || null,
              sourceCount: sources.length
            });
          } else {
            throw err;
          }
        }
        return true;
      }
      return false;
    },

    handleComposeExport: async (sources, title, profileId) => {
      if (api.isWeb) return false;
      const maxSources = ext.maxCompositionSources || 30;
      if (sources.length <= maxSources || typeof api.localCompositionYaml !== 'function') return false;
      const yaml = await api.localCompositionYaml({ profileId, nodes: composeNodesForLocalRender() });
      const saved = await api.downloadYaml(yaml, `${title}.yaml`);
      if (saved) message('已通过本机合成并保存 YAML 配置文件');
      return true;
    },

    handleComposeStartProxy: async (exportSources, title, profileId) => {
      if (api.isWeb) return false;
      const maxSources = ext.maxCompositionSources || 30;
      if (exportSources.length <= maxSources || typeof api.localCompositionYaml !== 'function') return false;
      const yaml = await api.localCompositionYaml({ profileId, nodes: composeNodesForLocalRender() });
      const activeSources = [];
      for (const src of state.compose.sources.values()) {
        if (src.status === 'source_unavailable') continue;
        const nodes = src.selectedEntries
          .filter(e => e.status === 'available' && e.id)
          .map(e => ({ id: e.id, name: e.name }));
        if (nodes.length) {
          activeSources.push({ id: src.id, version: Number(src.version), providerId: src.providerId == null ? null : Number(src.providerId), nodes });
        }
      }
      const st = await api.proxyStart({
        yaml,
        title,
        sources: activeSources.slice(0, maxSources),
        mode: state.settings.outboundMode || 'rule',
        systemProxy: true,
        tun: state.proxy?.tunEnabled || false
      });
      state.proxyTestSources = activeSources;
      indexProxyNodeMetaFromSources(sourcesForMeta(activeSources));
      await applyOfflineGroupSelectionsToLive(st);
      renderProxyStatus(st, true);
      await showTab('proxy');
      message(`已本机合成并启动代理：${title}`);
      return true;
    },

    onOpenSettings: () => {
      if ($('settings-nodes-storage-block')) $('settings-nodes-storage-block').hidden = Boolean(api.isWeb);
      if ($('settings-mirror-sync-block')) $('settings-mirror-sync-block').hidden = Boolean(api.isWeb);
      if ($('settings-api-origin-block')) $('settings-api-origin-block').hidden = Boolean(api.isWeb);
      if (!api.isWeb) {
        ext.storageInputDirty = false;
        ext.mirrorInputDirty = false;
        renderStorageLocationUi(true, { forceHydrate: true });
        renderMirrorSyncUi(true);
        void refreshStorageLocationUi(true);
        void refreshMirrorSyncUi(true);
        void refreshApiOriginUi();
        if (ext.pendingSettingsFocus === 'mirror-sync') {
          ext.pendingSettingsFocus = null;
          focusMirrorSettingsCard();
        }
      }
    },

    onClearCache: async () => {
      if (!api.isWeb && typeof api.allNodesClearResults === 'function') {
        await api.allNodesClearResults().catch(() => {});
      }
      if (state.tab === 'compose') refreshComposeEnhancements();
      if (state.tab === 'all-nodes') void loadAllNodesQuery({ silent: true });
      void refreshStorageLocationUi(false);
    },

    onTestNodeResult: result => {
      if (!state.user) return;
      if (result?.id) mergeLocalNodeResult(result.id, result, false);
      if (state.tab === 'all-nodes') scheduleAllNodesLiveRefresh();
      if (state.tab === 'compose') refreshComposeEnhancements();
    },

    onProgress: ({ mode, completed, total }) => {
      if (mode === 'all-nodes') {
        if (state.user && ext.testing) setProgressUI('an-test-progress', completed, total);
        return true;
      }
      if (mode === 'pack-private') {
        if (state.user && ext.packingPrivate) {
          setProgressUI('composition-progress', completed, total);
          const lbl = $('composition-progress-text');
          if (lbl) lbl.textContent = `私密打包补测 ${completed} / ${total}`;
        }
        return true;
      }
      return false;
    }
  };

  hydrateIconSlots($('all-nodes'));
  if (!api.isWeb) {
    void refreshApiOriginUi();
    void refreshMirrorSyncUi(false);
    if (state.user) syncUserResultsWithRust();
  }
})();
