'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const icons = window.mciiIcons;
  const flags = window.mciiFlags;
  const STORAGE_TOKEN = 'mcii-admin-session';
  const WEB_STORAGE_TOKEN = 'mcii-local-web-session';
  const STORAGE_THEME = 'mcii-admin-theme';
  const getActiveToken = () => localStorage.getItem(STORAGE_TOKEN) || localStorage.getItem(WEB_STORAGE_TOKEN) || '';

  const TAB_TITLES = {
    overview: '数据总览',
    users: '用户管理',
    sources: '来源管理',
    subscriptions: '订阅管理',
    settings: '系统设置',
    sync: '源站同步'
  };

  const state = {
    tab: 'overview',
    settingsCat: 'site',
    analyticsRange: '24h',
    analyticsData: null,
    seriesVisible: { pulls: true, activeUsers: true },
    usersPage: 1,
    sourcesPage: 1,
    subsPage: 1,
    sourcePrivacy: 'all',
    subActivity: 'all',
    distMode: 'server',
    wecomMode: 'webhook',
    syncData: null,
    syncPollTimer: null,
    syncWasRunning: false,
    syncReqSeq: 0,
    syncPollFailures: 0,
    syncClearFlags: { token: false, password: false, webhook: false, secret: false },
    mailPreviewPurpose: 'register',
    reasons: [],
    switches: {},
    detailSource: { id: null, page: 1, country: '', q: '', data: null },
    detailSub: { id: null, filterSourceId: '', q: '', data: null },
    detailUser: null
  };

  function hydrateIcons(root = document) {
    for (const slot of root.querySelectorAll('[data-icon-slot]')) {
      slot.replaceChildren(icons.createIcon(slot.dataset.iconSlot));
    }
  }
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
  hydrateIcons();
  disableFormAutofill();

  function esc(val) {
    return String(val ?? '').replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function fmtDate(val) {
    if (!val) return '—';
    const d = new Date(val);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function toast(text, isErr = false) {
    const wrap = $('adm-toasts');
    const node = document.createElement('div');
    node.className = `adm-toast${isErr ? ' is-err' : ''}`;
    node.append(icons.createIcon(isErr ? 'alert' : 'check'), document.createTextNode(text));
    wrap.append(node);
    setTimeout(() => node.remove(), isErr ? 4200 : 2800);
  }

  // Theme switcher (dark / light / system)
  const themeOrder = ['dark', 'light'];
  function applyTheme(next) {
    const val = themeOrder.includes(next) ? next : 'dark';
    document.documentElement.dataset.theme = val;
    localStorage.setItem(STORAGE_THEME, val);
    const iconName = val === 'dark' ? 'themeDark' : 'themeLight';
    const tIcon = $('adm-theme-icon');
    if (tIcon) tIcon.replaceChildren(icons.createIcon(iconName));
    const lIcon = $('login-theme-btn')?.querySelector('[data-icon-slot]');
    if (lIcon) lIcon.replaceChildren(icons.createIcon(iconName));
  }
  applyTheme(localStorage.getItem(STORAGE_THEME) || 'dark');
  const cycleTheme = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  $('adm-theme-btn').onclick = cycleTheme;
  $('login-theme-btn').onclick = cycleTheme;

  // Floating tooltip
  const tooltipEl = $('adm-tooltip');
  function showTooltip(text, x, y) {
    if (!text) return;
    tooltipEl.textContent = text;
    tooltipEl.hidden = false;
    const rect = tooltipEl.getBoundingClientRect();
    const left = Math.min(window.innerWidth - rect.width - 10, Math.max(10, x + 12));
    const top = Math.min(window.innerHeight - rect.height - 10, Math.max(10, y + 14));
    tooltipEl.style.left = `${left}px`;
    tooltipEl.style.top = `${top}px`;
  }
  function hideTooltip() { tooltipEl.hidden = true; }
  document.addEventListener('pointerover', event => {
    const target = event.target.closest('[data-tip]');
    if (!target) { hideTooltip(); return; }
    showTooltip(target.dataset.tip, event.clientX, event.clientY);
  });
  document.addEventListener('pointermove', event => {
    if (tooltipEl.hidden) return;
    const target = event.target.closest('[data-tip]');
    if (!target) hideTooltip();
    else showTooltip(target.dataset.tip, event.clientX, event.clientY);
  });
  document.addEventListener('pointerout', event => {
    if (!event.relatedTarget || !event.relatedTarget.closest?.('[data-tip]')) hideTooltip();
  });

  // Custom switch helper (zero native checkbox)
  function getSwitch(name) {
    return Boolean(state.switches[name]);
  }
  function setSwitch(name, checked) {
    const val = Boolean(checked);
    state.switches[name] = val;
    const btn = document.querySelector(`[data-switch="${name}"]`);
    if (btn) btn.setAttribute('aria-checked', String(val));
  }
  document.addEventListener('click', event => {
    const sw = event.target.closest('.adm-switch[data-switch]');
    if (!sw || sw.disabled) return;
    const name = sw.dataset.switch;
    setSwitch(name, !getSwitch(name));
  });

  // Custom Select component (zero native <select>)
  const selectInstances = new Map();
  function closeAllSelects(except = null) {
    for (const [id, inst] of selectInstances.entries()) {
      if (id === except) continue;
      inst.root.classList.remove('is-open');
      inst.menu.hidden = true;
      inst.trigger.setAttribute('aria-expanded', 'false');
    }
  }
  document.addEventListener('pointerdown', event => {
    if (!event.target.closest('.adm-select')) closeAllSelects();
  });

  function mountSelect(id, options, initialValue, onChange) {
    const root = $(id);
    if (!root) return null;
    root.replaceChildren();
    let value = String(initialValue ?? options[0]?.[0] ?? '');
    root.dataset.value = value;

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'adm-select-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const labelSpan = document.createElement('span');
    const caret = icons.createIcon('chevronDown');
    trigger.append(labelSpan, caret);

    const menu = document.createElement('div');
    menu.className = 'adm-select-menu';
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;

    function sync() {
      const found = options.find(([v]) => String(v) === value) || options[0];
      labelSpan.textContent = found ? found[1] : '';
      root.dataset.value = value;
      menu.querySelectorAll('.adm-select-opt').forEach(btn => {
        const selected = btn.dataset.optValue === value;
        btn.classList.toggle('is-selected', selected);
        btn.querySelector('.sel-chk')?.replaceChildren(selected ? icons.createIcon('check') : '');
      });
    }

    for (const [optVal, optLabel] of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'adm-select-opt';
      btn.dataset.optValue = String(optVal);
      const chk = document.createElement('span');
      chk.className = 'sel-chk';
      btn.append(document.createTextNode(optLabel), chk);
      btn.onclick = () => {
        value = String(optVal);
        sync();
        closeAllSelects();
        onChange?.(value);
      };
      menu.append(btn);
    }

    trigger.onclick = () => {
      const opening = menu.hidden;
      closeAllSelects(opening ? id : null);
      menu.hidden = !opening;
      root.classList.toggle('is-open', opening);
      trigger.setAttribute('aria-expanded', String(opening));
    };

    root.append(trigger, menu);
    sync();
    const inst = {
      root, trigger, menu,
      getValue: () => value,
      setValue: next => { value = String(next); sync(); },
      setOptions: (nextOpts, nextVal) => {
        mountSelect(id, nextOpts, nextVal ?? value, onChange);
      }
    };
    selectInstances.set(id, inst);
    return inst;
  }

  function getSelectValue(id, fallback = '') {
    return selectInstances.get(id)?.getValue() ?? $(id)?.dataset.value ?? fallback;
  }

  // Two-step inline confirm delete button (clean copy without parenthetical hint)
  function makeConfirmDeleteBtn(label, tip, onConfirm) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'adm-icon-btn is-danger';
    btn.dataset.tip = tip || '删除';
    btn.setAttribute('aria-label', label || '删除');
    btn.append(icons.createIcon('trash'));
    let armed = false;
    let timer = null;
    const reset = () => {
      armed = false;
      if (timer) { clearTimeout(timer); timer = null; }
      btn.classList.remove('is-confirming');
      btn.dataset.tip = tip || '删除';
      btn.replaceChildren(icons.createIcon('trash'));
    };
    btn.onclick = async () => {
      if (!armed) {
        armed = true;
        btn.classList.add('is-confirming');
        btn.dataset.tip = '确认删除';
        btn.replaceChildren(icons.createIcon('alert'), document.createTextNode('确认删除'));
        timer = setTimeout(reset, 4000);
        return;
      }
      reset();
      await onConfirm();
    };
    return btn;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function delayClass(ms) {
    if (ms === null || ms === undefined) return '';
    if (ms <= 250) return 'adm-delay-good';
    if (ms <= 600) return 'adm-delay-warn';
    return 'adm-delay-bad';
  }

  function smoothLinePath(points) {
    if (!points.length) return '';
    if (points.length === 1) return `M ${points[0][0]},${points[0][1]}`;
    let d = `M ${points[0][0].toFixed(1)},${points[0][1].toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[i - 1] || points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[i + 2] || p2;
      const cp1x = p1[0] + (p2[0] - p0[0]) / 6;
      const cp1y = p1[1] + (p2[1] - p0[1]) / 6;
      const cp2x = p2[0] - (p3[0] - p1[0]) / 6;
      const cp2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += ` C ${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
    }
    return d;
  }

  function makeIconBtn(iconName, tip, onClick, extraClass = '') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `adm-icon-btn ${extraClass}`.trim();
    btn.dataset.tip = tip;
    btn.setAttribute('aria-label', tip);
    btn.append(icons.createIcon(iconName));
    btn.onclick = onClick;
    return btn;
  }

  function makeInlineSwitch(checked, onLabel, offLabel, tip, onToggle) {
    const wrap = document.createElement('div');
    wrap.className = 'adm-switch-cell';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'adm-switch';
    btn.setAttribute('role', 'switch');
    btn.setAttribute('aria-checked', String(Boolean(checked)));
    btn.dataset.tip = tip;
    btn.innerHTML = '<span class="adm-switch-track"><span class="adm-switch-thumb"></span></span>';
    const lbl = document.createElement('span');
    lbl.className = `adm-switch-label-pill adm-switch-state${checked ? ' is-on' : ''}`;
    lbl.textContent = checked ? onLabel : offLabel;
    btn.onclick = () => onToggle(!checked, btn, lbl);
    wrap.append(btn, lbl);
    return wrap;
  }

  // API client
  async function request(path, body, method = body !== undefined ? 'POST' : 'GET') {
    const token = getActiveToken();
    const res = await fetch(path, {
      method,
      headers: {
        ...(token && { Authorization: 'Bearer ' + token }),
        ...(body !== undefined && { 'Content-Type': 'application/json' })
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error || `请求失败 · HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  // Numbered pager
  function renderPager(el, total, page, pageSize, onChange) {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    el.replaceChildren();
    const info = document.createElement('span');
    info.textContent = `共 ${total} 条 · 第 ${page} / ${pages} 页`;
    const btns = document.createElement('div');
    btns.className = 'adm-pager-btns';

    const addBtn = (text, target, disabled, active = false) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `adm-page-btn${active ? ' is-active' : ''}`;
      b.textContent = text;
      b.disabled = disabled;
      b.onclick = () => onChange(target);
      btns.append(b);
    };

    addBtn('‹', page - 1, page <= 1);
    const nums = new Set([1, pages]);
    for (let i = Math.max(1, page - 2); i <= Math.min(pages, page + 2); i++) nums.add(i);
    const sorted = [...nums].sort((a, b) => a - b);
    sorted.forEach((n, idx) => {
      if (idx > 0 && n - sorted[idx - 1] > 1) {
        const dot = document.createElement('span');
        dot.textContent = '…';
        btns.append(dot);
      }
      addBtn(String(n), n, false, n === page);
    });
    addBtn('›', page + 1, page >= pages);
    el.append(info, btns);
  }

  // Custom frosted glass chart hover card (zero native tooltips)
  const chartPopoverEl = $('adm-chart-popover');
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function dayBadge(dayStr) {
    if (!dayStr) return '';
    const d = new Date(`${dayStr}T00:00:00`);
    return Number.isNaN(d.getTime()) ? '' : WEEKDAYS[d.getDay()];
  }
  function positionChartPopover(x, y) {
    if (!chartPopoverEl || chartPopoverEl.hidden) return;
    const rect = chartPopoverEl.getBoundingClientRect();
    const gap = 14;
    let left = x + gap;
    let top = y - rect.height / 2;
    if (left + rect.width > window.innerWidth - 12) left = x - rect.width - gap;
    if (left < 12) left = 12;
    if (top + rect.height > window.innerHeight - 12) top = window.innerHeight - rect.height - 12;
    if (top < 12) top = 12;
    chartPopoverEl.style.left = `${Math.round(left)}px`;
    chartPopoverEl.style.top = `${Math.round(top)}px`;
  }
  function showChartPopover({ title, badge, rows = [], foot = null }, clientX, clientY) {
    if (!chartPopoverEl) return;
    chartPopoverEl.replaceChildren();
    const head = document.createElement('div');
    head.className = 'adm-cp-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'adm-cp-title';
    titleEl.textContent = title || '';
    head.append(titleEl);
    if (badge) {
      const badgeEl = document.createElement('span');
      badgeEl.className = 'adm-cp-badge';
      badgeEl.textContent = badge;
      head.append(badgeEl);
    }
    const divider = document.createElement('div');
    divider.className = 'adm-cp-divider';
    const rowsWrap = document.createElement('div');
    rowsWrap.className = 'adm-cp-rows';
    for (const r of rows) {
      const rowEl = document.createElement('div');
      rowEl.className = 'adm-cp-row';
      const labelWrap = document.createElement('span');
      labelWrap.className = 'adm-cp-label-wrap';
      if (r.color) {
        const dot = document.createElement('span');
        dot.className = 'adm-cp-dot';
        dot.style.background = r.color;
        labelWrap.append(dot);
      }
      const lbl = document.createElement('span');
      lbl.textContent = r.label;
      labelWrap.append(lbl);
      const val = document.createElement('span');
      val.className = 'adm-cp-val';
      val.textContent = r.value;
      rowEl.append(labelWrap, val);
      rowsWrap.append(rowEl);
    }
    chartPopoverEl.append(head, divider, rowsWrap);
    if (foot) {
      const footEl = document.createElement('div');
      footEl.className = 'adm-cp-foot';
      const fLbl = document.createElement('span');
      fLbl.textContent = foot.label;
      const fVal = document.createElement('strong');
      fVal.textContent = foot.value;
      footEl.append(fLbl, fVal);
      chartPopoverEl.append(footEl);
    }
    chartPopoverEl.hidden = false;
    positionChartPopover(clientX, clientY);
  }
  function hideChartPopover() {
    if (chartPopoverEl) chartPopoverEl.hidden = true;
  }

  // Interactive SVG Charts
  function renderPullsTrendChart(data) {
    const wrap = $('chart-pulls-wrap');
    wrap.replaceChildren();
    const series = data?.series || [];
    if (!series.length) {
      wrap.innerHTML = '<div class="adm-chart-empty">暂无趋势数据</div>';
      return;
    }

    const W = 860, H = 250;
    const padL = 46, padR = 44, padT = 20, padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxPulls = Math.max(4, ...series.map(d => d.pulls));
    const maxUsers = Math.max(2, ...series.map(d => d.activeUsers));
    const xAt = i => padL + (series.length === 1 ? plotW / 2 : (i / (series.length - 1)) * plotW);
    const yPull = v => padT + plotH - (v / maxPulls) * plotH;
    const yUser = v => padT + plotH - (v / maxUsers) * plotH;

    const svgNS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs = {}) => {
      const node = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };

    const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '订阅拉取与活跃用户趋势图' });
    const defs = mk('defs');
    const grad = mk('linearGradient', { id: 'adm-pull-grad', x1: '0', y1: '0', x2: '0', y2: '1' });
    grad.append(
      mk('stop', { offset: '0%', 'stop-color': '#10b981', 'stop-opacity': '0.32' }),
      mk('stop', { offset: '100%', 'stop-color': '#10b981', 'stop-opacity': '0.02' })
    );
    defs.append(grad);
    svg.append(defs);

    // Horizontal grid + Y labels
    for (let s = 0; s <= 4; s++) {
      const y = padT + (s / 4) * plotH;
      svg.append(mk('line', { x1: padL, y1: y, x2: W - padR, y2: y, stroke: 'var(--border)', 'stroke-dasharray': s === 4 ? '' : '3 4' }));
      const lp = mk('text', { x: padL - 8, y: y + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': '11' });
      lp.textContent = String(Math.round(maxPulls * (1 - s / 4)));
      svg.append(lp);
      const lu = mk('text', { x: W - padR + 8, y: y + 4, 'text-anchor': 'start', fill: 'var(--info)', 'font-size': '11' });
      lu.textContent = String(Math.round(maxUsers * (1 - s / 4)));
      svg.append(lu);
    }

    // X axis labels
    const step = Math.max(1, Math.ceil(series.length / 10));
    series.forEach((d, i) => {
      if (i % step !== 0 && i !== series.length - 1) return;
      const txt = mk('text', { x: xAt(i), y: H - 10, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': '11' });
      txt.textContent = d.label || d.day.slice(5);
      svg.append(txt);
    });

    const animatedLines = [];
    if (state.seriesVisible.pulls) {
      const coords = series.map((d, i) => [xAt(i), yPull(d.pulls)]);
      const lineD = smoothLinePath(coords);
      const areaD = `${lineD} L ${coords.at(-1)[0].toFixed(1)},${(padT + plotH).toFixed(1)} L ${coords[0][0].toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      svg.append(mk('path', { d: areaD, fill: 'url(#adm-pull-grad)', class: 'adm-chart-area' }));
      const pLine = mk('path', { d: lineD, fill: 'none', stroke: '#10b981', 'stroke-width': '2.4', 'stroke-linecap': 'round', class: 'adm-chart-line' });
      svg.append(pLine);
      animatedLines.push(pLine);
    }

    if (state.seriesVisible.activeUsers) {
      const coords = series.map((d, i) => [xAt(i), yUser(d.activeUsers)]);
      const uLine = mk('path', { d: smoothLinePath(coords), fill: 'none', stroke: '#38bdf8', 'stroke-width': '2.1', 'stroke-linecap': 'round', class: 'adm-chart-line' });
      svg.append(uLine);
      animatedLines.push(uLine);
    }

    // Hover crosshair, glowing active rings & hit zones
    const hoverLine = mk('line', { y1: padT, y2: padT + plotH, stroke: 'var(--accent)', 'stroke-width': '1.2', 'stroke-dasharray': '3 3', opacity: '0.75', visibility: 'hidden' });
    const pullHalo = mk('circle', { r: '9', fill: '#10b981', opacity: '0.22', visibility: 'hidden' });
    const pullDot = mk('circle', { r: '5', fill: '#10b981', stroke: 'var(--surface)', 'stroke-width': '2', visibility: 'hidden' });
    const userHalo = mk('circle', { r: '9', fill: '#38bdf8', opacity: '0.22', visibility: 'hidden' });
    const userDot = mk('circle', { r: '5', fill: '#38bdf8', stroke: 'var(--surface)', 'stroke-width': '2', visibility: 'hidden' });
    svg.append(hoverLine, pullHalo, pullDot, userHalo, userDot);

    const hideHover = () => {
      [hoverLine, pullHalo, pullDot, userHalo, userDot].forEach(el => el.setAttribute('visibility', 'hidden'));
      hideChartPopover();
    };
    const isHourly = data?.range === '24h';
    const colW = plotW / Math.max(1, series.length);
    series.forEach((d, i) => {
      const cx = xAt(i);
      const hit = mk('rect', { x: cx - colW / 2, y: padT, width: colW, height: plotH, fill: 'transparent', cursor: 'crosshair' });
      const popoverSpec = () => ({
        title: d.day,
        badge: isHourly ? '北京时间' : dayBadge(d.day),
        rows: [
          { label: '拉取总数', value: `${d.pulls} 次`, color: '#10b981' },
          { label: 'Clash 格式', value: `${d.clashPulls}`, color: '#34d399' },
          { label: 'V2Ray 格式', value: `${d.v2rayPulls}`, color: '#6ee7b7' },
          { label: '活跃用户', value: `${d.activeUsers} 人`, color: '#38bdf8' }
        ],
        foot: { label: isHourly ? '该小时活跃订阅' : '当日活跃订阅', value: `${d.activeSubs} 份` }
      });
      hit.addEventListener('pointerenter', ev => {
        hoverLine.setAttribute('x1', String(cx));
        hoverLine.setAttribute('x2', String(cx));
        hoverLine.setAttribute('visibility', 'visible');
        if (state.seriesVisible.pulls) {
          const py = String(yPull(d.pulls));
          pullHalo.setAttribute('cx', String(cx)); pullHalo.setAttribute('cy', py); pullHalo.setAttribute('visibility', 'visible');
          pullDot.setAttribute('cx', String(cx)); pullDot.setAttribute('cy', py); pullDot.setAttribute('visibility', 'visible');
        }
        if (state.seriesVisible.activeUsers) {
          const uy = String(yUser(d.activeUsers));
          userHalo.setAttribute('cx', String(cx)); userHalo.setAttribute('cy', uy); userHalo.setAttribute('visibility', 'visible');
          userDot.setAttribute('cx', String(cx)); userDot.setAttribute('cy', uy); userDot.setAttribute('visibility', 'visible');
        }
        showChartPopover(popoverSpec(), ev.clientX, ev.clientY);
      });
      hit.addEventListener('pointermove', ev => {
        positionChartPopover(ev.clientX, ev.clientY);
      });
      hit.addEventListener('pointerleave', hideHover);
      svg.append(hit);
    });

    wrap.append(svg);
    for (const p of animatedLines) {
      try {
        const len = Math.ceil(p.getTotalLength());
        p.style.setProperty('--path-len', String(len));
      } catch {}
    }
  }

  function renderActivityBarChart(data) {
    const wrap = $('chart-activity-wrap');
    wrap.replaceChildren();
    const series = data?.series || [];
    if (!series.length) {
      wrap.innerHTML = '<div class="adm-chart-empty">暂无活动数据</div>';
      return;
    }
    const W = 600, H = 220;
    const padL = 36, padR = 14, padT = 16, padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxVal = Math.max(4, ...series.flatMap(d => [d.newUsers, d.reports]));
    const slotW = plotW / series.length;
    const barW = Math.max(4, Math.min(14, slotW * 0.36));

    const svgNS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs = {}) => {
      const node = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };
    const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '每日新增用户与测速回报柱状图' });

    for (let s = 0; s <= 4; s++) {
      const y = padT + (s / 4) * plotH;
      svg.append(mk('line', { x1: padL, y1: y, x2: W - padR, y2: y, stroke: 'var(--border)', 'stroke-dasharray': s === 4 ? '' : '3 4' }));
      const lbl = mk('text', { x: padL - 6, y: y + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': '10.5' });
      lbl.textContent = String(Math.round(maxVal * (1 - s / 4)));
      svg.append(lbl);
    }

    const step = Math.max(1, Math.ceil(series.length / 7));
    series.forEach((d, i) => {
      const slotX = padL + i * slotW;
      const cx = slotX + slotW / 2;
      const hUser = (d.newUsers / maxVal) * plotH;
      const hRep = (d.reports / maxVal) * plotH;
      const band = mk('rect', { x: slotX + 1, y: padT, width: Math.max(2, slotW - 2), height: plotH, rx: 4, fill: 'var(--accent-soft)', opacity: '0.45', visibility: 'hidden' });
      const r1 = mk('rect', { x: cx - barW - 1, y: padT + plotH - hUser, width: barW, height: Math.max(hUser, 1), rx: 3, fill: '#a78bfa', class: 'adm-chart-bar' });
      const r2 = mk('rect', { x: cx + 1, y: padT + plotH - hRep, width: barW, height: Math.max(hRep, 1), rx: 3, fill: '#f59e0b', class: 'adm-chart-bar' });
      r1.style.setProperty('--bar-delay', `${Math.min(i * 14, 240)}ms`);
      r2.style.setProperty('--bar-delay', `${Math.min(i * 14 + 35, 280)}ms`);
      const hit = mk('rect', { x: slotX, y: padT, width: slotW, height: plotH, fill: 'transparent', cursor: 'crosshair' });
      const spec = () => ({
        title: d.day,
        badge: data?.range === '24h' ? '北京时间' : dayBadge(d.day),
        rows: [
          { label: '新增注册用户', value: `${d.newUsers} 人`, color: '#a78bfa' },
          { label: '实测回报条数', value: `${d.reports} 条`, color: '#f59e0b' }
        ],
        foot: { label: data?.range === '24h' ? '该小时合计事件' : '当日合计事件', value: `${d.newUsers + d.reports} 项` }
      });
      hit.addEventListener('pointerenter', ev => {
        band.setAttribute('visibility', 'visible');
        showChartPopover(spec(), ev.clientX, ev.clientY);
      });
      hit.addEventListener('pointermove', ev => {
        positionChartPopover(ev.clientX, ev.clientY);
      });
      hit.addEventListener('pointerleave', () => {
        band.setAttribute('visibility', 'hidden');
        hideChartPopover();
      });
      svg.append(band, r1, r2, hit);
      if (i % step === 0 || i === series.length - 1) {
        const xTxt = mk('text', { x: cx, y: H - 8, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': '10.5' });
        xTxt.textContent = d.label || d.day.slice(5);
        svg.append(xTxt);
      }
    });

    wrap.append(svg);
  }

  function renderDistributionCards(data) {
    const donutBox = $('chart-format-donut');
    const authBox = $('chart-auth-bars');
    const countryBox = $('chart-country-bars');
    const clash = data?.totals?.clash ?? 0;
    const v2ray = data?.totals?.v2ray ?? 0;
    const totalPulls = clash + v2ray;
    const clashRatio = totalPulls ? clash / totalPulls : 0.5;
    const R = 48, C = 2 * Math.PI * R;
    const dashClash = totalPulls ? clashRatio * C : 0;
    const dashV2ray = totalPulls ? (1 - clashRatio) * C : 0;

    const svgNS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs = {}) => {
      const node = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };
    const svg = mk('svg', { viewBox: '0 0 120 120', width: '118', height: '118', 'aria-label': '客户端格式占比' });
    svg.append(mk('circle', { cx: '60', cy: '60', r: R, fill: 'none', stroke: 'var(--inset)', 'stroke-width': '14' }));
    if (totalPulls > 0) {
      const v2Seg = mk('circle', {
        class: 'adm-donut-seg', cx: '60', cy: '60', r: R, fill: 'none', stroke: '#38bdf8', 'stroke-width': '14',
        'stroke-dasharray': `${dashV2ray} ${C}`,
        'stroke-dashoffset': `${-dashClash}`,
        transform: 'rotate(-90 60 60)'
      });
      const clashSeg = mk('circle', {
        class: 'adm-donut-seg', cx: '60', cy: '60', r: R, fill: 'none', stroke: '#10b981', 'stroke-width': '14',
        'stroke-dasharray': `${dashClash} ${C}`,
        transform: 'rotate(-90 60 60)'
      });
      const bindDonut = (seg, label, count, color, pct) => {
        seg.addEventListener('pointerenter', ev => {
          seg.classList.add('is-hovered');
          showChartPopover({
            title: `${label} 订阅请求`,
            badge: `${pct}%`,
            rows: [
              { label: `${label} 拉取`, value: `${count} 次`, color },
              { label: '周期总拉取', value: `${totalPulls} 次`, color: 'var(--muted)' }
            ]
          }, ev.clientX, ev.clientY);
        });
        seg.addEventListener('pointermove', ev => positionChartPopover(ev.clientX, ev.clientY));
        seg.addEventListener('pointerleave', () => { seg.classList.remove('is-hovered'); hideChartPopover(); });
      };
      bindDonut(v2Seg, 'V2Ray', v2ray, '#38bdf8', Math.round((v2ray / totalPulls) * 100));
      bindDonut(clashSeg, 'Clash', clash, '#10b981', Math.round((clash / totalPulls) * 100));
      svg.append(v2Seg, clashSeg);
    }
    const centerVal = mk('text', { x: '60', y: '57', 'text-anchor': 'middle', fill: 'var(--text)', 'font-size': '16', 'font-weight': '700' });
    centerVal.textContent = totalPulls ? `${Math.round(clashRatio * 100)}%` : '—';
    const centerSub = mk('text', { x: '60', y: '74', 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': '10.5' });
    centerSub.textContent = totalPulls ? 'Clash 占比' : '暂无拉取';
    svg.append(centerVal, centerSub);
    const caption = document.createElement('small');
    caption.className = 'adm-muted';
    caption.textContent = `Clash ${clash} · V2Ray ${v2ray}`;
    donutBox.replaceChildren(svg, caption);

    const auth = data?.authBreakdown || { password: 0, oauthOnly: 0, emailOnly: 0 };
    const authSum = auth.password + auth.oauthOnly + auth.emailOnly;
    const authTotal = Math.max(1, authSum);
    authBox.replaceChildren(...[
      ['已设密码账号', auth.password, '#10b981'],
      ['仅 OAuth 三方', auth.oauthOnly, '#38bdf8'],
      ['无密码/仅邮箱', auth.emailOnly, '#f59e0b']
    ].map(([label, cnt, color]) => {
      const pct = Math.round((cnt / authTotal) * 100);
      const row = document.createElement('div');
      row.className = 'adm-hbar-row';
      const top = document.createElement('div');
      top.className = 'adm-hbar-top';
      const lbl = document.createElement('span'); lbl.textContent = label;
      const num = document.createElement('strong'); num.textContent = String(cnt);
      top.append(lbl, num);
      const track = document.createElement('div'); track.className = 'adm-hbar-track';
      const fill = document.createElement('div'); fill.className = 'adm-hbar-fill';
      fill.style.width = `${pct}%`; fill.style.background = color;
      track.append(fill);
      row.append(top, track);
      row.addEventListener('pointerenter', ev => showChartPopover({
        title: label,
        badge: `${authSum ? Math.round((cnt / authSum) * 100) : 0}%`,
        rows: [
          { label: '账号数量', value: `${cnt} 个`, color },
          { label: '全部账号', value: `${authSum} 个`, color: 'var(--muted)' }
        ]
      }, ev.clientX, ev.clientY));
      row.addEventListener('pointermove', ev => positionChartPopover(ev.clientX, ev.clientY));
      row.addEventListener('pointerleave', hideChartPopover);
      return row;
    }));

    const countries = data?.topCountries || [];
    countryBox.replaceChildren();
    if (!countries.length) {
      countryBox.innerHTML = '<span class="adm-muted">暂无实测出口国家分布数据</span>';
      return;
    }
    const maxC = Math.max(1, countries[0].count);
    const totalCountrySources = countries.reduce((acc, item) => acc + item.count, 0) || 1;
    for (const c of countries.slice(0, 8)) {
      const row = document.createElement('div');
      row.className = 'adm-hbar-row';
      const top = document.createElement('div');
      top.className = 'adm-hbar-top';
      const left = document.createElement('span');
      left.className = 'flag-wrap';
      const cName = flags.countryLabel(c.code);
      left.append(flags.createFlagSvg(c.code), document.createTextNode(cName));
      const right = document.createElement('strong');
      right.textContent = String(c.count);
      top.append(left, right);
      const track = document.createElement('div');
      track.className = 'adm-hbar-track';
      const fill = document.createElement('div');
      fill.className = 'adm-hbar-fill';
      fill.style.width = `${Math.round((c.count / maxC) * 100)}%`;
      track.append(fill);
      row.append(top, track);
      const sharePct = Math.round((c.count / totalCountrySources) * 100);
      row.addEventListener('pointerenter', ev => showChartPopover({
        title: `${cName} (${c.code})`,
        badge: `占比 ${sharePct}%`,
        rows: [
          { label: '包含此出口来源', value: `${c.count} 个`, color: '#10b981' },
          { label: '覆盖排名权重', value: `${Math.round((c.count / maxC) * 100)}%`, color: '#38bdf8' }
        ]
      }, ev.clientX, ev.clientY));
      row.addEventListener('pointermove', ev => positionChartPopover(ev.clientX, ev.clientY));
      row.addEventListener('pointerleave', hideChartPopover);
      countryBox.append(row);
    }
  }

  function renderRankingSubscriptions(data) {
    const list = $('ranking-subs-list');
    if (!list) return;
    const items = data?.topSubscriptions || [];
    list.replaceChildren();
    if (!items.length) {
      list.innerHTML = '<div class="adm-chart-empty">暂无订阅记录</div>';
      return;
    }
    const totalPulls = Math.max(1, items.reduce((a, b) => a + Number(b.pulls || 0), 0));
    for (const s of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'adm-rank-item';
      const pct = s.pulls > 0 ? Math.round((s.pulls / totalPulls) * 100) : null;
      const top = document.createElement('div');
      top.className = 'adm-rank-top';
      const title = document.createElement('span');
      title.className = 'adm-rank-title';
      title.textContent = s.title;
      const pill = document.createElement('span');
      pill.className = `adm-rank-pill${s.pulls > 0 || s.isActive7d ? '' : ' is-idle'}`;
      pill.textContent = pct !== null ? `${pct}%` : (s.isActive7d ? '活跃' : '休眠');
      top.append(title, pill);
      const bottom = document.createElement('div');
      bottom.className = 'adm-rank-bottom';
      const left = document.createElement('span');
      left.textContent = `${s.ownerDisplayName} · ${s.sourceCount} 来源`;
      const right = document.createElement('span');
      right.textContent = s.pulls > 0 ? `${s.pulls} 次 (C ${s.clashPulls} / V ${s.v2rayPulls})` : `拉取 0 次`;
      bottom.append(left, right);
      btn.append(top, bottom);
      btn.onclick = () => void openSubDetailModal(s.id);
      list.append(btn);
    }
  }

  // Load Overview + Analytics
  async function loadOverview() {
    const [ov, an] = await Promise.all([
      request('/api/admin/overview'),
      request(`/api/admin/analytics?range=${state.analyticsRange}`)
    ]);
    state.analyticsData = an;
    $('admin-account').textContent = ov.user.display_name;
    $('adm-avatar').textContent = (ov.user.display_name || 'A').slice(0, 1).toUpperCase();
    if (ov.clientRelease?.version) $('adm-brand-ver').textContent = `v${ov.clientRelease.version}`;

    const envPill = $('adm-env-pill');
    envPill.textContent = ov.site.maintenanceEnabled ? '维护模式' : '运行正常';
    envPill.classList.toggle('is-warn', Boolean(ov.site.maintenanceEnabled));

    const rangeLabel = state.analyticsRange === '24h' ? '近 24 小时' : (state.analyticsRange === '7d' ? '近 7 天' : '近 30 天');
    $('chart-pulls-sub').textContent = state.analyticsRange === '24h' ? '按小时统计 · 北京时间' : '按日统计 · 北京时间';
    $('chart-activity-title').textContent = state.analyticsRange === '24h' ? '每小时新增用户与实测回报' : '每日新增用户与实测回报';
    $('ov-meta-text').textContent = `统计口径：北京时间 · ${rangeLabel}实时聚合`;

    $('kpi-pulls-label').textContent = `${rangeLabel}订阅拉取`;
    $('kpi-pulls').textContent = String(an.totals.pulls);
    $('kpi-pulls-sub').textContent = `去重活跃用户 ${an.totals.uniquePullUsers} · 实测回报 ${an.totals.reports}`;
    $('kpi-accounts').textContent = `${ov.accounts.enabled} / ${ov.accounts.total}`;
    $('kpi-accounts-sub').textContent = `无密码 ${ov.accounts.noPassword}（仅 OAuth ${ov.accounts.oauthOnly}）`;
    $('kpi-nodes').textContent = `${ov.stats.nodesCount} / ${ov.stats.passedNodesCount}`;
    $('kpi-sources-sub').textContent = `在线来源 ${ov.sources.enabled}/${ov.sources.total} · 私密 ${ov.sources.private || 0} · 覆盖 ${ov.stats.exitCountriesCount} 地区`;
    $('kpi-subs').textContent = `${ov.subscriptions.active7d} / ${ov.subscriptions.total}`;
    $('kpi-security-sub').textContent = `${ov.dataEncryption ? 'AES-256-GCM 已加密' : '未配置密钥'} · ${ov.site.maintenanceEnabled ? '维护中' : '全站正常'}`;
    $('ranking-foot-users').textContent = `启用账号 ${ov.accounts.enabled} 位`;

    renderPullsTrendChart(an);
    renderRankingSubscriptions(an);
    renderActivityBarChart(an);
    renderDistributionCards(an);
    renderPromoClickChart(an);
  }

  function renderPromoClickChart(data) {
    const wrap = $('chart-promo-wrap');
    const summary = $('chart-promo-summary');
    const sub = $('chart-promo-sub');
    if (!wrap) return;
    wrap.replaceChildren();
    const promo = data?.promo || { humanClicks: 0, botClicks: 0, totalClicks: 0, uniqueHumans: 0, uniqueBots: 0 };
    const total = Number(promo.totalClicks || 0);
    const humanPct = total > 0 ? Math.round((promo.humanClicks / total) * 100) : 0;
    if (sub) {
      sub.textContent = data?.range === '24h'
        ? '按小时统计 · 区分真人交互点击与爬虫 / 机器人抓取'
        : `近 ${data?.days || 7} 天按日统计 · 区分真人交互点击与爬虫 / 机器人抓取`;
    }
    if (summary) {
      const mkPill = (cls, label, val) => {
        const span = document.createElement('span');
        span.className = `adm-promo-pill${cls ? ' ' + cls : ''}`;
        span.append(document.createTextNode(`${label} `));
        const b = document.createElement('strong');
        b.textContent = val;
        span.append(b);
        return span;
      };
      summary.replaceChildren(
        mkPill('is-human', '真人', `${promo.humanClicks} 次（去重 ${promo.uniqueHumans}）`),
        mkPill('is-bot', '爬虫', `${promo.botClicks} 次（去重 ${promo.uniqueBots}）`),
        mkPill('', '真人占比', total > 0 ? `${humanPct}%` : '—')
      );
    }

    const series = data?.series || [];
    if (!series.length) {
      wrap.innerHTML = '<div class="adm-chart-empty">暂无广告位点击数据</div>';
      return;
    }
    const W = 980, H = 210;
    const padL = 38, padR = 16, padT = 16, padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const maxVal = Math.max(4, ...series.flatMap(d => [Number(d.promoHuman || 0), Number(d.promoBot || 0)]));
    const slotW = plotW / series.length;
    const barW = Math.max(5, Math.min(16, slotW * 0.36));

    const svgNS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs = {}) => {
      const node = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    };
    const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '首页广告位真人与爬虫点击柱状图' });

    for (let s = 0; s <= 4; s++) {
      const y = padT + (s / 4) * plotH;
      svg.append(mk('line', { x1: padL, y1: y, x2: W - padR, y2: y, stroke: 'var(--border)', 'stroke-dasharray': s === 4 ? '' : '3 4' }));
      const lbl = mk('text', { x: padL - 6, y: y + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': '10.5' });
      lbl.textContent = String(Math.round(maxVal * (1 - s / 4)));
      svg.append(lbl);
    }

    const step = Math.max(1, Math.ceil(series.length / 10));
    series.forEach((d, i) => {
      const hv = Number(d.promoHuman || 0);
      const bv = Number(d.promoBot || 0);
      const slotX = padL + i * slotW;
      const cx = slotX + slotW / 2;
      const hHuman = (hv / maxVal) * plotH;
      const hBot = (bv / maxVal) * plotH;
      const band = mk('rect', { x: slotX + 1, y: padT, width: Math.max(2, slotW - 2), height: plotH, rx: 4, fill: 'var(--accent-soft)', opacity: '0.45', visibility: 'hidden' });
      const r1 = mk('rect', { x: cx - barW - 1, y: padT + plotH - hHuman, width: barW, height: Math.max(hHuman, 1), rx: 3, fill: '#10b981', class: 'adm-chart-bar' });
      const r2 = mk('rect', { x: cx + 1, y: padT + plotH - hBot, width: barW, height: Math.max(hBot, 1), rx: 3, fill: '#f43f5e', class: 'adm-chart-bar' });
      r1.style.setProperty('--bar-delay', `${Math.min(i * 12, 220)}ms`);
      r2.style.setProperty('--bar-delay', `${Math.min(i * 12 + 30, 260)}ms`);
      const hit = mk('rect', { x: slotX, y: padT, width: slotW, height: plotH, fill: 'transparent', cursor: 'crosshair' });
      const sum = hv + bv;
      hit.addEventListener('pointerenter', ev => {
        band.setAttribute('visibility', 'visible');
        showChartPopover({
          title: d.day,
          badge: data?.range === '24h' ? '北京时间' : dayBadge(d.day),
          rows: [
            { label: '真人交互点击', value: `${hv} 次`, color: '#10b981' },
            { label: '爬虫 / 机器人', value: `${bv} 次`, color: '#f43f5e' }
          ],
          foot: { label: '合计跳转', value: sum > 0 ? `${sum} 次（真人 ${Math.round((hv / sum) * 100)}%）` : '0 次' }
        }, ev.clientX, ev.clientY);
      });
      hit.addEventListener('pointermove', ev => positionChartPopover(ev.clientX, ev.clientY));
      hit.addEventListener('pointerleave', () => {
        band.setAttribute('visibility', 'hidden');
        hideChartPopover();
      });
      svg.append(band, r1, r2, hit);

      if (i % step === 0 || i === series.length - 1) {
        const tl = mk('text', { x: cx, y: H - 10, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': '10.5' });
        tl.textContent = d.label || d.day;
        svg.append(tl);
      }
    });
    wrap.append(svg);
  }

  function makeAvatarEl(name, url, small = false) {
    const span = document.createElement('span');
    span.className = `adm-avatar${small ? ' adm-avatar-xs' : ''}`;
    const letter = String(name || 'M').trim().slice(0, 1).toUpperCase() || 'M';
    if (url && /^\/api\/avatars\/[1-9]\d*(?:\?v=\d+)?$/.test(url)) {
      const img = document.createElement('img');
      img.src = url;
      img.alt = '';
      img.decoding = 'async';
      img.onerror = () => { span.textContent = letter; };
      span.append(img);
    } else {
      span.textContent = letter;
    }
    return span;
  }

  // Load Users
  async function loadUsers() {
    const params = new URLSearchParams({
      page: String(state.usersPage),
      pageSize: '15',
      q: $('users-q').value.trim(),
      role: getSelectValue('users-role', 'all'),
      status: getSelectValue('users-status', 'all'),
      authType: getSelectValue('users-auth-type', 'all'),
      oauth: getSelectValue('users-oauth', 'all'),
      resource: getSelectValue('users-resource', 'all'),
      sort: getSelectValue('users-sort', 'id_desc')
    });
    const data = await request(`/api/admin/users?${params}`);
    const tbody = $('users-tbody');
    tbody.replaceChildren();
    if (!data.items.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:26px">暂无符合条件的账号</td></tr>';
    } else {
      for (const u of data.items) {
        const tr = document.createElement('tr');
        const emailHtml = u.email
          ? `<span class="adm-tag ${u.emailVerified ? 'is-ok' : 'is-warn'}">${esc(u.email)} ${u.emailVerified ? '已验证' : '未验证'}</span>`
          : '<span class="adm-tag">未绑定</span>';
        const credsHtml = [
          u.hasPassword ? '<span class="adm-tag is-ok">密码</span>' : '<span class="adm-tag is-warn">无密码</span>',
          ...(u.identities || []).map(p => `<span class="adm-tag is-info">${esc(p)}</span>`)
        ].join(' ');
        tr.innerHTML = `
          <td class="adm-mono">#${u.id}</td>
          <td><div class="adm-user-cell"><span class="slot-avatar"></span><div class="adm-cell-main"><button type="button" class="adm-row-link slot-open-user">${esc(u.displayName)}</button><span class="adm-mono">@${esc(u.username)}</span></div></div></td>
          <td>${emailHtml}</td>
          <td><div class="adm-cell-tags">${credsHtml} ${u.isAdmin ? '<span class="adm-tag is-ok">管理员</span>' : ''}</div></td>
          <td>${u.sourceCount} 来源 · ${u.subscriptionCount} 订阅</td>
          <td class="slot-switch"></td>
          <td class="is-right"><div class="adm-actions-cell slot-actions"></div></td>`;

        tr.querySelector('.slot-avatar').replaceWith(makeAvatarEl(u.displayName || u.username, u.avatar));
        tr.querySelector('.slot-open-user').onclick = () => void openUserDetailModal(u.id);
        tr.querySelector('.slot-switch').append(
          makeInlineSwitch(u.enabled, '正常', '停用', u.enabled ? '点击停用此账号' : '点击启用此账号', async next => {
            try {
              await request(`/api/admin/users/${u.id}`, { enabled: next }, 'PATCH');
              toast(next ? '账号已启用' : '账号已停用');
              await loadUsers();
            } catch (err) { toast(err.message, true); }
          })
        );
        const actions = tr.querySelector('.slot-actions');
        actions.append(makeIconBtn('eye', '查看详情与订阅', () => void openUserDetailModal(u.id)));
        actions.append(makeIconBtn('edit', '编辑 / 改密', () => openUserModal(u)));
        actions.append(makeConfirmDeleteBtn(`删除 ${u.username}`, '删除账号', async () => {
          try {
            await request(`/api/admin/users/${u.id}`, undefined, 'DELETE');
            toast('账号已删除');
            await loadUsers();
          } catch (err) { toast(err.message, true); }
        }));
        tbody.append(tr);
      }
    }
    renderPager($('users-pager'), data.total, data.page, data.pageSize, p => { state.usersPage = p; void loadUsers(); });
  }

  // Load Sources
  async function loadSources() {
    const params = new URLSearchParams({
      page: String(state.sourcesPage),
      pageSize: '15',
      q: $('sources-q').value.trim(),
      status: getSelectValue('sources-status', 'all'),
      kind: getSelectValue('sources-kind', 'all'),
      privacy: state.sourcePrivacy,
      activity: getSelectValue('sources-activity', 'all'),
      sort: getSelectValue('sources-sort', 'updated_desc')
    });
    const data = await request(`/api/admin/sources?${params}`);
    if (Array.isArray(data.reasons) && data.reasons.length) {
      state.reasons = data.reasons;
      mountSelect('takedown-reason-select', state.reasons.map(r => [r.key, r.label]), state.reasons[0].key);
    }
    const tbody = $('sources-tbody');
    tbody.replaceChildren();
    if (!data.items.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:26px">暂无符合条件的来源</td></tr>';
    } else {
      for (const s of data.items) {
        const tr = document.createElement('tr');
        const privTag = s.isPrivate
          ? `<span class="adm-tag is-info">私密 · ${s.shareCount || 0}共享</span>`
          : '<span class="adm-tag">公开</span>';
        const kindTag = s.kind === 'url' ? '<span class="adm-tag is-ok">订阅链接</span>' : '<span class="adm-tag">节点列表</span>';
        const stateTag = s.takedownAt
          ? `<span class="adm-tag is-danger">强下架</span>`
          : (s.enabled ? '<span class="adm-tag is-ok">已上架</span>' : '<span class="adm-tag is-warn">已下架</span>');
        tr.innerHTML = `
          <td><div class="adm-cell-main"><button type="button" class="adm-row-link slot-open-src">${esc(s.title)}</button><div class="adm-cell-tags">${kindTag} ${privTag} <span class="adm-mono">v${s.version}</span></div></div></td>
          <td><div class="adm-user-cell"><span class="slot-avatar"></span><div class="adm-cell-main"><strong>${esc(s.ownerDisplayName)}</strong><span class="adm-mono">@${esc(s.ownerUsername)}</span></div></div></td>
          <td><strong>${s.nodeCount}</strong> 节点<br><small class="adm-muted">自测 ${s.providerPassed}/${s.providerTotal}</small></td>
          <td>${s.subscriberCount} 人 · ${s.activeSubscriptions7d} 活跃</td>
          <td><span class="adm-mono">${fmtDate(s.fetchedAt)}</span>${s.lastRefreshError ? `<br><small style="color:var(--danger)">${esc(s.lastRefreshError.slice(0, 32))}</small>` : ''}</td>
          <td>${stateTag}</td>
          <td class="is-right"><div class="adm-actions-cell slot-actions"></div></td>`;

        tr.querySelector('.slot-avatar').replaceWith(makeAvatarEl(s.ownerDisplayName || s.ownerUsername, s.ownerAvatar, true));
        tr.querySelector('.slot-open-src').onclick = () => void openSourceDetailModal(s.id);
        const actions = tr.querySelector('.slot-actions');
        actions.append(makeIconBtn('eye', '查看节点详情', () => void openSourceDetailModal(s.id)));
        if (s.kind === 'url' && !s.takedownAt) {
          actions.append(makeIconBtn('refresh', '强制立即刷新上游', async () => {
            try {
              await request(`/api/admin/sources/${s.id}/refresh`, {});
              toast('来源已刷新');
              await loadSources();
            } catch (err) { toast(err.message, true); }
          }));
        }
        if (s.takedownAt) {
          actions.append(makeIconBtn('check', '恢复并允许上架', async () => {
            try {
              await request(`/api/admin/sources/${s.id}/restore`, { enable: true });
              toast('来源已恢复');
              await loadSources();
            } catch (err) { toast(err.message, true); }
          }));
        } else {
          actions.append(makeIconBtn('alert', '管理员强下架', () => openTakedownModal(s)));
        }
        actions.append(makeConfirmDeleteBtn(`删除 ${s.title}`, '删除来源', async () => {
          try {
            await request(`/api/admin/sources/${s.id}`, undefined, 'DELETE');
            toast('来源已永久删除');
            await loadSources();
          } catch (err) { toast(err.message, true); }
        }));
        tbody.append(tr);
      }
    }
    renderPager($('sources-pager'), data.total, data.page, data.pageSize, p => { state.sourcesPage = p; void loadSources(); });
  }

  // Load Subscriptions
  async function loadSubs() {
    const params = new URLSearchParams({
      page: String(state.subsPage),
      pageSize: '15',
      q: $('subs-q').value.trim(),
      activity: state.subActivity,
      profileType: getSelectValue('subs-profile', 'all'),
      sort: getSelectValue('subs-sort', 'pulled_desc')
    });
    const data = await request(`/api/admin/subscriptions?${params}`);
    const tbody = $('subs-tbody');
    tbody.replaceChildren();
    if (!data.items.length) {
      tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted);padding:26px">暂无符合条件的订阅</td></tr>';
    } else {
      for (const s of data.items) {
        const tr = document.createElement('tr');
        const activeTag = s.isActive7d ? '<span class="adm-tag is-ok">活跃</span>' : '<span class="adm-tag is-warn">休眠</span>';
        const profTag = s.profileId && Number(s.profileId) !== 0 ? '<span class="adm-tag is-info">私人规则</span>' : '';
        tr.innerHTML = `
          <td><div class="adm-cell-main"><button type="button" class="adm-row-link slot-open-sub">${esc(s.title)}</button>${profTag ? `<div class="adm-cell-tags">${profTag}</div>` : ''}</div></td>
          <td><div class="adm-user-cell"><span class="slot-avatar"></span><div class="adm-cell-main"><strong>${esc(s.ownerDisplayName)}</strong><span class="adm-mono">@${esc(s.ownerUsername)}</span></div></div></td>
          <td class="adm-mono">${esc(String(s.token || '').slice(0, 12))}…</td>
          <td>${s.sourceCount} 来源 · ${s.nodeCount || 0} 节点</td>
          <td class="adm-mono">${s.pulls7d || 0} 次</td>
          <td>${activeTag} <span class="adm-mono">${fmtDate(s.lastPulledAt)}</span></td>
          <td class="is-right"><div class="adm-actions-cell slot-actions"></div></td>`;
        tr.querySelector('.slot-avatar').replaceWith(makeAvatarEl(s.ownerDisplayName || s.ownerUsername, s.ownerAvatar, true));
        tr.querySelector('.slot-open-sub').onclick = () => void openSubDetailModal(s.id);
        const actions = tr.querySelector('.slot-actions');
        actions.append(makeIconBtn('eye', '查看订阅详情', () => void openSubDetailModal(s.id)));
        actions.append(makeIconBtn('refresh', '重置订阅 Token 链接', async () => {
          try {
            await request(`/api/admin/subscriptions/${s.id}/rotate`, {});
            toast('已重置订阅 Token');
            await loadSubs();
          } catch (err) { toast(err.message, true); }
        }));
        actions.append(makeConfirmDeleteBtn(`删除 ${s.title}`, '删除订阅', async () => {
          try {
            await request(`/api/admin/subscriptions/${s.id}`, undefined, 'DELETE');
            toast('订阅已删除');
            await loadSubs();
          } catch (err) { toast(err.message, true); }
        }));
        tbody.append(tr);
      }
    }
    renderPager($('subs-pager'), data.total, data.page, data.pageSize, p => { state.subsPage = p; void loadSubs(); });
  }

  // Settings (Dual-Pane)
  function syncDistModeUi() {
    document.querySelectorAll('#rel-mode-seg [data-dist-mode]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.distMode === state.distMode);
    });
  }

  function applyReleaseSettingsUI(rel = {}) {
    const rf = $('admin-release-form');
    if (!rf) return;
    state.distMode = ['server', 'cloudflare', 'github'].includes(rel.distributionMode) ? rel.distributionMode : 'server';
    rf.elements.relVersion.value = rel.version || '0.1.0';
    rf.elements.relName.value = rel.releaseName || '';
    rf.elements.relFileName.value = rel.windowsFileName || 'MCII-Desktop-Windows-x64.exe';
    rf.elements.relSha256.value = rel.windowsSha256 || rel.uploadedSha256 || rel.githubSha256 || '';
    rf.elements.relWindowsUrl.value = rel.r2PublicUrl || rel.windowsUrl || '';
    rf.elements.relWindowsSize.value = rel.windowsSize ? String(rel.windowsSize) : '';
    rf.elements.relLimitKbps.value = String(rel.downloadLimitKbps ?? 1024);
    rf.elements.relMaxConc.value = String(rel.maxConcurrentDownloads ?? 8);
    rf.elements.relGithubRepo.value = rel.githubRepo || 'MCII-Official/MciiNodeHub';
    rf.elements.relNotes.value = rel.notes || '';
    setSwitch('r2Enabled', Boolean(rel.r2Enabled));
    rf.elements.r2AccountId.value = rel.r2AccountId || '';
    rf.elements.r2Bucket.value = rel.r2Bucket || '';
    rf.elements.r2AccessKeyId.value = rel.r2AccessKeyId || '';
    rf.elements.r2SecretAccessKey.value = '';
    rf.elements.r2SecretAccessKey.placeholder = rel.hasR2Secret ? '已加密保存（留空保持不变）' : '填写 R2 Secret Access Key';
    rf.elements.r2PublicBaseUrl.value = rel.r2PublicBaseUrl || '';
    rf.elements.r2ObjectPrefix.value = rel.r2ObjectPrefix || 'releases';
    setSwitch('githubAutoSync', rel.githubAutoSync !== false);
    rf.elements.relGithubToken.value = '';
    rf.elements.relGithubToken.placeholder = rel.hasGithubToken ? '已加密保存（留空保持不变）' : '可选，提高 GitHub API 限额';
    const metaEl = $('rel-gh-sync-meta');
    if (metaEl) {
      if (rel.githubSyncError) metaEl.textContent = `上次抓取失败：${rel.githubSyncError}`;
      else if (rel.githubSyncedAt) metaEl.textContent = `上次抓取：${fmtDate(rel.githubSyncedAt)} · 版本 v${rel.githubVersion || rel.version}`;
      else metaEl.textContent = '尚未抓取 GitHub Release';
    }
    const statusEl = $('rel-upload-status');
    if (statusEl) {
      if (rel.uploadedFileName) statusEl.textContent = `已托管：${rel.uploadedFileName}（${fmtBytes(rel.uploadedSize)}）`;
      else if (rel.localBinaryAvailable) statusEl.textContent = `检测到本机构建包（${fmtBytes(rel.localBinarySize)}），可直接上传替换或推送 R2`;
      else statusEl.textContent = '当前尚未上传客户端安装包';
    }
    const channelsEl = $('rel-channels-preview');
    if (channelsEl) {
      const list = Array.isArray(rel.sources) ? rel.sources : [];
      channelsEl.replaceChildren(...(list.length ? list.map(src => {
        const chip = document.createElement('span');
        chip.className = 'adm-channel-chip';
        chip.dataset.tip = src.url || src.domain;
        const dot = document.createElement('i');
        chip.append(dot, document.createTextNode(`${src.name} · ${src.domain}`));
        return chip;
      }) : [Object.assign(document.createElement('span'), { className: 'adm-muted', textContent: '暂未检测到可用分发通道，请上传安装包或抓取 GitHub Release。' })]));
    }
    if (rel.version) $('adm-brand-ver').textContent = `v${rel.version}`;
    syncDistModeUi();
  }

  async function loadEmailPreview(purpose = state.mailPreviewPurpose) {
    state.mailPreviewPurpose = purpose;
    document.querySelectorAll('#mail-preview-tabs [data-purpose]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.purpose === purpose);
    });
    try {
      const data = await request(`/api/admin/settings/email-preview?purpose=${encodeURIComponent(purpose)}`);
      $('mail-preview-subject').textContent = `主题：${data.subject}`;
      $('mail-preview-frame').srcdoc = data.html;
    } catch (err) {
      $('mail-preview-subject').textContent = `预览失败：${err.message}`;
    }
  }

  async function loadSettings() {
    const [settings, oauth] = await Promise.all([
      request('/api/admin/settings'),
      request('/api/admin/oauth')
    ]);
    const site = settings.site || {};
    const sf = $('admin-site-form');
    sf.elements.siteTitle.value = site.siteTitle || 'MCII 节点共享';
    sf.elements.siteName.value = site.siteName || 'MCII 节点共享';
    sf.elements.siteSubtitle.value = site.siteSubtitle || '';
    sf.elements.contactText.value = site.contactText || '';
    sf.elements.publicOrigin.value = site.publicOrigin || '';
    sf.elements.maintenanceMessage.value = site.maintenanceMessage || '';
    sf.elements.cornerPromoLabel.value = site.cornerPromoLabel || '';
    sf.elements.cornerPromoSublabel.value = site.cornerPromoSublabel || '';
    sf.elements.cornerPromoUrl.value = site.cornerPromoUrl || '';
    setSwitch('registrationEnabled', site.registrationEnabled !== false);
    setSwitch('requireEmail', Boolean(site.requireEmail));
    setSwitch('maintenanceEnabled', Boolean(site.maintenanceEnabled));
    setSwitch('cornerPromoEnabled', Boolean(site.cornerPromoEnabled));

    const smtp = settings.smtp || {};
    const mf = $('admin-smtp-form');
    setSwitch('smtpEnabled', Boolean(smtp.enabled));
    mf.elements.smtpHost.value = smtp.host || '';
    mf.elements.smtpPort.value = String(smtp.port || 465);
    selectInstances.get('smtp-security-select')?.setValue(smtp.security || 'ssl');
    mf.elements.smtpUsername.value = smtp.username || '';
    mf.elements.smtpPassword.value = '';
    mf.elements.smtpPassword.placeholder = smtp.hasPassword ? '已配置密码（留空保持不变）' : '填写 SMTP 密码或授权码';
    mf.elements.smtpFrom.value = smtp.from || '';
    mf.elements.smtpFromName.value = smtp.fromName || 'MCII 节点共享';

    const op = oauth.providers || {};
    const of = $('admin-oauth-form');
    for (const name of ['github', 'linuxdo']) {
      const cfg = op[name] || {};
      setSwitch(`${name}Enabled`, Boolean(cfg.enabled));
      of.elements[`${name}ClientId`].value = cfg.clientId || '';
      of.elements[`${name}ClientSecret`].value = '';
      of.elements[`${name}ClientSecret`].placeholder = cfg.hasSecret ? '已配置密钥（留空保持不变）' : '填写 Client Secret';
      of.elements[`${name}Callback`].value = cfg.callbackUrl || '';
    }

    applyReleaseSettingsUI(settings.clientRelease || {});
    void loadEmailPreview();
  }

  // Settings form saves
  $('admin-site-form').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    try {
      await request('/api/admin/settings', {
        site: {
          siteTitle: f.siteTitle.value.trim(),
          siteName: f.siteName.value.trim(),
          siteSubtitle: f.siteSubtitle.value.trim(),
          contactText: f.contactText.value.trim(),
          publicOrigin: f.publicOrigin.value.trim(),
          registrationEnabled: getSwitch('registrationEnabled'),
          requireEmail: getSwitch('requireEmail'),
          maintenanceEnabled: getSwitch('maintenanceEnabled'),
          maintenanceMessage: f.maintenanceMessage.value.trim(),
          cornerPromoEnabled: getSwitch('cornerPromoEnabled'),
          cornerPromoLabel: f.cornerPromoLabel.value.trim(),
          cornerPromoSublabel: f.cornerPromoSublabel.value.trim(),
          cornerPromoUrl: f.cornerPromoUrl.value.trim()
        }
      }, 'PUT');
      toast('通用与站点设置已保存');
      void loadEmailPreview();
      void loadOverview();
    } catch (err) { toast(err.message, true); }
  };

  $('admin-smtp-form').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    try {
      await request('/api/admin/settings', {
        smtp: {
          enabled: getSwitch('smtpEnabled'),
          host: f.smtpHost.value.trim(),
          port: Number(f.smtpPort.value) || 465,
          security: getSelectValue('smtp-security-select', 'ssl'),
          username: f.smtpUsername.value.trim(),
          password: f.smtpPassword.value,
          from: f.smtpFrom.value.trim(),
          fromName: f.smtpFromName.value.trim()
        }
      }, 'PUT');
      f.smtpPassword.value = '';
      toast('SMTP 配置已加密保存');
    } catch (err) { toast(err.message, true); }
  };

  $('smtp-test-btn').onclick = async () => {
    const to = $('smtp-test-to').value.trim();
    if (!to) { toast('请先输入测试收件邮箱', true); return; }
    const f = $('admin-smtp-form').elements;
    $('smtp-test-btn').disabled = true;
    try {
      await request('/api/admin/settings/smtp-test', {
        to,
        smtp: {
          enabled: getSwitch('smtpEnabled'),
          host: f.smtpHost.value.trim(),
          port: Number(f.smtpPort.value) || 465,
          security: getSelectValue('smtp-security-select', 'ssl'),
          username: f.smtpUsername.value.trim(),
          password: f.smtpPassword.value,
          from: f.smtpFrom.value.trim(),
          fromName: f.smtpFromName.value.trim()
        }
      });
      toast(`HTML 测试邮件已发送至 ${to}`);
    } catch (err) { toast(err.message, true); }
    finally { $('smtp-test-btn').disabled = false; }
  };

  $('admin-oauth-form').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    try {
      const data = await request('/api/admin/oauth', {
        providers: {
          github: { enabled: getSwitch('githubEnabled'), clientId: f.githubClientId.value.trim(), clientSecret: f.githubClientSecret.value },
          linuxdo: { enabled: getSwitch('linuxdoEnabled'), clientId: f.linuxdoClientId.value.trim(), clientSecret: f.linuxdoClientSecret.value }
        }
      }, 'PUT');
      f.githubClientSecret.value = '';
      f.linuxdoClientSecret.value = '';
      f.githubCallback.value = data.providers?.github?.callbackUrl || '';
      f.linuxdoCallback.value = data.providers?.linuxdo?.callbackUrl || '';
      toast('OAuth 凭据已加密保存');
    } catch (err) { toast(err.message, true); }
  };

  $('admin-release-form').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    try {
      const data = await request('/api/admin/settings', {
        clientRelease: {
          version: f.relVersion.value.trim(),
          releaseName: f.relName.value.trim(),
          windowsFileName: f.relFileName.value.trim(),
          windowsSha256: f.relSha256.value.trim(),
          distributionMode: state.distMode,
          windowsUrl: f.relWindowsUrl.value.trim(),
          windowsSize: Number(f.relWindowsSize.value) || 0,
          downloadLimitKbps: Number(f.relLimitKbps.value) || 0,
          maxConcurrentDownloads: Number(f.relMaxConc.value) || 8,
          r2Enabled: getSwitch('r2Enabled'),
          r2AccountId: f.r2AccountId.value.trim(),
          r2Bucket: f.r2Bucket.value.trim(),
          r2AccessKeyId: f.r2AccessKeyId.value.trim(),
          ...(f.r2SecretAccessKey.value.trim() ? { r2SecretAccessKey: f.r2SecretAccessKey.value.trim() } : {}),
          r2PublicBaseUrl: f.r2PublicBaseUrl.value.trim(),
          r2ObjectPrefix: f.r2ObjectPrefix.value.trim(),
          githubAutoSync: getSwitch('githubAutoSync'),
          githubRepo: f.relGithubRepo.value.trim(),
          ...(f.relGithubToken.value.trim() ? { githubToken: f.relGithubToken.value.trim() } : {}),
          notes: f.relNotes.value.trim(),
          publishedAt: new Date().toISOString()
        }
      }, 'PUT');
      applyReleaseSettingsUI(data.clientRelease || {});
      toast('客户端版本与分发配置已保存');
    } catch (err) { toast(err.message, true); }
  };

  // Client release streaming upload, R2 push & GitHub sync
  function uploadReleaseFile(file) {
    if (!file) return;
    if (!/\.(exe|msi|zip)$/i.test(file.name)) {
      toast('仅支持上传 .exe / .msi / .zip 格式安装包', true);
      return;
    }
    const statusEl = $('rel-upload-status');
    const progWrap = $('rel-upload-progress');
    const progFill = $('rel-upload-progress-fill');
    const version = $('admin-release-form').elements.relVersion.value.trim();
    const token = getActiveToken();
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/release/upload');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
    if (version) xhr.setRequestHeader('X-Release-Version', version);
    xhr.setRequestHeader('X-Auto-Upload-R2', getSwitch('r2Enabled') ? '1' : '0');
    progWrap.hidden = false;
    progFill.style.width = '0%';
    statusEl.textContent = `正在上传 ${file.name}（0%）…`;
    xhr.upload.onprogress = ev => {
      if (ev.lengthComputable) {
        const pct = Math.round((ev.loaded / ev.total) * 100);
        progFill.style.width = `${pct}%`;
        statusEl.textContent = `正在上传 ${file.name}（${pct}% · ${fmtBytes(ev.loaded)} / ${fmtBytes(ev.total)}）…`;
      }
    };
    xhr.onload = () => {
      const data = (() => { try { return JSON.parse(xhr.responseText || '{}'); } catch { return {}; } })();
      if (xhr.status >= 200 && xhr.status < 300) {
        progFill.style.width = '100%';
        applyReleaseSettingsUI(data.clientRelease || {});
        if (data.r2Error) toast(`已上传至本站，但推送 R2 失败：${data.r2Error}`, true);
        else if (data.r2Uploaded) toast('安装包已上传并同步推送至 Cloudflare R2');
        else toast('安装包已上传至服务端并生成校验值');
      } else {
        statusEl.textContent = data?.error || `上传失败 · HTTP ${xhr.status}`;
        toast(data?.error || '上传失败', true);
      }
    };
    xhr.onerror = () => {
      statusEl.textContent = '网络中断，上传失败';
      toast('网络中断，上传失败', true);
    };
    xhr.send(file);
  }

  const dropzone = $('rel-upload-dropzone');
  const uploadInput = $('rel-upload-input');
  if (dropzone && uploadInput) {
    dropzone.onclick = () => uploadInput.click();
    dropzone.onkeydown = ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); uploadInput.click(); } };
    uploadInput.onchange = () => {
      const file = uploadInput.files?.[0];
      uploadInput.value = '';
      if (file) uploadReleaseFile(file);
    };
    dropzone.ondragover = ev => { ev.preventDefault(); dropzone.classList.add('is-dragover'); };
    dropzone.ondragleave = () => dropzone.classList.remove('is-dragover');
    dropzone.ondrop = ev => {
      ev.preventDefault();
      dropzone.classList.remove('is-dragover');
      const file = ev.dataTransfer?.files?.[0];
      if (file) uploadReleaseFile(file);
    };
  }
  const pushR2Btn = $('rel-push-r2-btn');
  if (pushR2Btn) {
    pushR2Btn.onclick = async () => {
      pushR2Btn.disabled = true;
      try {
        const data = await request('/api/admin/release/upload-r2', {});
        applyReleaseSettingsUI(data.clientRelease || {});
        toast('已成功推送至 Cloudflare R2');
      } catch (err) { toast(err.message, true); }
      finally { pushR2Btn.disabled = false; }
    };
  }
  const syncGhBtn = $('rel-sync-gh-btn');
  if (syncGhBtn) {
    syncGhBtn.onclick = async () => {
      syncGhBtn.disabled = true;
      try {
        const repo = $('admin-release-form').elements.relGithubRepo.value.trim();
        const data = await request('/api/admin/release/sync-github', { githubRepo: repo });
        applyReleaseSettingsUI(data.clientRelease || {});
        toast('已抓取最新 GitHub Release');
      } catch (err) { toast(err.message, true); }
      finally { syncGhBtn.disabled = false; }
    };
  }

  // Upstream Sync & WeCom Notification Panel
  const SYNC_STATUS_META = {
    idle: { label: '尚未执行', cls: '' },
    running: { label: '同步中', cls: 'is-info' },
    ok: { label: '成功', cls: 'is-ok' },
    partial_failure: { label: '部分失败', cls: 'is-warn' },
    auth_expired: { label: '凭证失效', cls: 'is-danger' },
    rate_limited: { label: '触发限流', cls: 'is-warn' },
    error: { label: '执行异常', cls: 'is-danger' }
  };

  const NOTIFY_STATUS_META = {
    sent: { label: '已送达', cls: 'is-ok' },
    failed: { label: '推送失败', cls: 'is-danger' },
    skipped: { label: '已跳过', cls: '' }
  };

  function fmtDurationMs(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1000) return `${Math.round(n)} ms`;
    const sec = n / 1000;
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const mins = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    return `${mins}m ${rem}s`;
  }

  function fmtHoursInterval(hours) {
    const n = Number(hours);
    if (!Number.isFinite(n) || n <= 0) return '未设置';
    const clean = Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
    return `每 ${clean} 小时`;
  }

  const SYNC_POLL_INTERVAL_MS = 2500;
  const SYNC_POLL_MAX_RETRIES = 4;
  const SYNC_POLL_BACKOFF_MS = [4000, 6000, 8000, 10000];

  function isSyncPanelActive() {
    return state.tab === 'sync' && !$('admin-shell').hidden;
  }

  function stopSyncPolling() {
    if (state.syncPollTimer) {
      clearTimeout(state.syncPollTimer);
      state.syncPollTimer = null;
    }
  }

  function scheduleSyncPolling(delayMs = SYNC_POLL_INTERVAL_MS) {
    stopSyncPolling();
    if (!isSyncPanelActive()) return;
    const scheduledSeq = state.syncReqSeq;
    state.syncPollTimer = setTimeout(async () => {
      state.syncPollTimer = null;
      if (!isSyncPanelActive() || scheduledSeq !== state.syncReqSeq) return;
      try {
        await loadUpstreamSync(false);
      } catch (err) {
        if (!isSyncPanelActive()) return;
        const isAuthErr = err?.status === 401 || err?.status === 403;
        if (!isAuthErr && state.syncWasRunning && state.syncPollFailures < SYNC_POLL_MAX_RETRIES) {
          const retryIdx = state.syncPollFailures;
          state.syncPollFailures += 1;
          const nextDelay = SYNC_POLL_BACKOFF_MS[retryIdx] || 10000;
          if (retryIdx === 0) {
            toast(`同步状态轮询暂时异常，${Math.round(nextDelay / 1000)} 秒后自动重试…`, true);
          }
          scheduleSyncPolling(nextDelay);
          return;
        }
        stopSyncPolling();
        state.syncWasRunning = false;
        state.syncPollFailures = 0;
        const incBtn = $('sync-run-inc-btn');
        const fullBtn = $('sync-run-full-btn');
        const incIcon = $('sync-run-inc-icon');
        const incLabel = $('sync-run-inc-label');
        const heroSummary = $('sync-hero-summary');
        const heroBadge = $('sync-hero-badge');
        const dot = $('sync-status-dot');
        if (incBtn) { incBtn.disabled = false; incBtn.classList.remove('is-loading'); }
        if (fullBtn) fullBtn.disabled = false;
        if (incIcon) incIcon.replaceChildren(icons.createIcon('play'));
        if (incLabel) incLabel.textContent = '立即增量同步';
        if (dot) dot.className = 'adm-sync-dot is-warn';
        if (heroBadge) {
          heroBadge.className = 'adm-tag is-warn';
          heroBadge.textContent = '状态轮询中断';
        }
        if (heroSummary) {
          heroSummary.textContent = '同步状态连续轮询失败，请点击右上角刷新按钮重新获取最新状态。';
        }
        toast(err?.message || '同步状态轮询失败，请手动刷新查看结果', true);
      }
    }, delayMs);
  }

  function syncWecomModeUi() {
    const mode = state.wecomMode === 'app' ? 'app' : 'webhook';
    document.querySelectorAll('#wecom-mode-seg [data-wecom-mode]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.wecomMode === mode);
    });
    const whBox = $('wecom-webhook-fields');
    const appBox = $('wecom-app-fields');
    if (whBox) whBox.hidden = mode !== 'webhook';
    if (appBox) appBox.hidden = mode !== 'app';
  }

  function renderSecretFieldMeta({ badgeId, clearBtnId, inputEl, hasSecret, masked, flagKey, emptyPlaceholder, savedPlaceholder, clearLabel }) {
    const badge = $(badgeId);
    const clearBtn = $(clearBtnId);
    const armed = Boolean(state.syncClearFlags[flagKey]);
    if (badge) {
      badge.className = 'adm-tag';
      badge.replaceChildren();
      if (armed && hasSecret) {
        badge.classList.add('is-danger');
        badge.textContent = '保存后将清空';
      } else if (hasSecret) {
        badge.classList.add('is-ok');
        const labelText = !masked || masked === '已加密保存' ? '已加密保存' : `已保存：${masked}`;
        badge.append(icons.createIcon('lock'), document.createTextNode(labelText));
      } else {
        badge.textContent = '未配置';
      }
    }
    if (clearBtn) {
      clearBtn.hidden = !hasSecret;
      clearBtn.classList.toggle('is-armed', armed);
      clearBtn.textContent = armed ? '撤销清空' : clearLabel;
    }
    if (inputEl) {
      inputEl.placeholder = hasSecret && !armed ? savedPlaceholder : emptyPlaceholder;
    }
  }

  function hydrateSyncForm(cfg = {}) {
    const form = $('admin-sync-form');
    if (!form) return;
    const f = form.elements;
    const wecom = cfg.wecom || {};
    state.syncClearFlags = { token: false, password: false, webhook: false, secret: false };

    setSwitch('syncEnabled', Boolean(cfg.enabled));
    f.upstreamOrigin.value = cfg.upstreamOrigin || 'https://proxy.mcii.cc';
    f.upstreamUsername.value = cfg.upstreamUsername || '';
    f.upstreamPassword.value = '';
    f.upstreamToken.value = '';
    f.intervalHours.value = cfg.intervalHours !== undefined && cfg.intervalHours !== null ? String(cfg.intervalHours) : '6';
    selectInstances.get('sync-details-mode')?.setValue(cfg.detailsMode || 'first');
    setSwitch('syncReconcile', cfg.reconcileCatalog !== false);

    setSwitch('wecomEnabled', Boolean(wecom.enabled));
    selectInstances.get('wecom-notify-on')?.setValue(wecom.notifyOn || 'always');
    state.wecomMode = wecom.mode === 'app' ? 'app' : 'webhook';
    f.wecomWebhookUrl.value = '';
    f.wecomCorpId.value = wecom.corpId || '';
    f.wecomAgentId.value = wecom.agentId !== undefined && wecom.agentId !== null ? String(wecom.agentId) : '';
    f.wecomSecret.value = '';
    f.wecomToUser.value = wecom.toUser || '@all';
    f.wecomApiOrigin.value = wecom.apiOrigin || 'https://qyapi.weixin.qq.com';

    renderSecretFieldMeta({
      badgeId: 'sync-password-badge',
      clearBtnId: 'sync-password-clear-btn',
      inputEl: f.upstreamPassword,
      hasSecret: Boolean(cfg.hasPassword),
      masked: cfg.passwordMasked || '已加密保存',
      flagKey: 'password',
      emptyPlaceholder: '源站登录密码（AES-256-GCM 加密存储）',
      savedPlaceholder: '留空保持现有密码不变',
      clearLabel: '清空已存密码'
    });
    renderSecretFieldMeta({
      badgeId: 'sync-token-badge',
      clearBtnId: 'sync-token-clear-btn',
      inputEl: f.upstreamToken,
      hasSecret: Boolean(cfg.hasToken),
      masked: cfg.tokenMasked,
      flagKey: 'token',
      emptyPlaceholder: '粘贴上游站点 Bearer Token',
      savedPlaceholder: '留空保持现有凭证不变',
      clearLabel: '清空已存凭证'
    });
    renderSecretFieldMeta({
      badgeId: 'wecom-webhook-badge',
      clearBtnId: 'wecom-webhook-clear-btn',
      inputEl: f.wecomWebhookUrl,
      hasSecret: Boolean(wecom.hasWebhook),
      masked: wecom.webhookMasked,
      flagKey: 'webhook',
      emptyPlaceholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...',
      savedPlaceholder: '留空保持现有 Webhook 不变',
      clearLabel: '清空已存地址'
    });
    renderSecretFieldMeta({
      badgeId: 'wecom-secret-badge',
      clearBtnId: 'wecom-secret-clear-btn',
      inputEl: f.wecomSecret,
      hasSecret: Boolean(wecom.hasSecret),
      masked: wecom.secretMasked,
      flagKey: 'secret',
      emptyPlaceholder: '填写自建应用 Secret',
      savedPlaceholder: '留空保持现有 Secret 不变',
      clearLabel: '清空已存密钥'
    });
    syncWecomModeUi();
  }

  function buildMetricChip(label, value, extraCls = '') {
    const chip = document.createElement('span');
    chip.className = `adm-sync-metric-chip${extraCls ? ` ${extraCls}` : ''}`;
    chip.append(document.createTextNode(`${label} `));
    const strong = document.createElement('strong');
    strong.textContent = String(value);
    chip.append(strong);
    return chip;
  }

  function renderSyncHistory(history = []) {
    const tbody = $('sync-history-tbody');
    const countEl = $('sync-history-count');
    if (!tbody) return;
    const rows = Array.isArray(history) ? history : [];
    if (countEl) countEl.textContent = `${rows.length} 条记录`;
    tbody.replaceChildren();

    if (!rows.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      const empty = document.createElement('div');
      empty.className = 'adm-sync-empty-state';
      const title = document.createElement('strong');
      title.textContent = '暂无同步执行记录';
      const desc = document.createElement('p');
      desc.className = 'adm-muted';
      desc.textContent = '配置上游源站账号密码或 Token 并保存后，可点击右上角「立即增量同步」运行首次同步。';
      empty.append(title, desc);
      td.append(empty);
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const item of rows) {
      const tr = document.createElement('tr');

      // 1. 执行时间
      const tdTime = document.createElement('td');
      const timeWrap = document.createElement('div');
      timeWrap.className = 'adm-cell-main';
      const startText = fmtDate(item.startedAt || item.finishedAt);
      const endText = item.finishedAt ? fmtDate(item.finishedAt) : '';
      const startEl = document.createElement('span');
      startEl.className = 'adm-mono';
      startEl.textContent = startText;
      timeWrap.append(startEl);
      if (endText && endText !== startText) {
        const endEl = document.createElement('small');
        endEl.className = 'adm-muted';
        endEl.textContent = `完成于 ${endText}`;
        timeWrap.append(endEl);
      }
      tdTime.append(timeWrap);

      // 2. 触发方式
      const tdTrig = document.createElement('td');
      const trigTag = document.createElement('span');
      trigTag.className = `adm-tag${item.trigger === 'manual' ? ' is-info' : ''}`;
      trigTag.textContent = item.trigger === 'manual' ? '手动触发' : (item.trigger === 'schedule' ? '定时调度' : '—');
      tdTrig.append(trigTag);

      // 3. 同步结果
      const tdStatus = document.createElement('td');
      const stMeta = SYNC_STATUS_META[item.status] || { label: String(item.status || '未知'), cls: '' };
      const stTag = document.createElement('span');
      stTag.className = `adm-tag${stMeta.cls ? ` ${stMeta.cls}` : ''}`;
      stTag.textContent = stMeta.label;
      tdStatus.append(stTag);

      // 4. 来源扫描与变更
      const tdMetrics = document.createElement('td');
      const mWrap = document.createElement('div');
      mWrap.className = 'adm-sync-metrics';
      const total = Number(item.sourcesTotal ?? 0);
      const changed = Number(item.sourcesChanged ?? 0);
      const imported = Number(item.importedCount ?? 0);
      const disabled = Number(item.reconciledDisabled ?? 0);
      const restored = Number(item.reconciledRestored ?? 0);
      const failed = Number(item.sourcesFailed ?? 0);
      mWrap.append(
        buildMetricChip('扫描', total),
        buildMetricChip('入库', imported, imported > 0 ? 'is-ok' : '')
      );
      if (changed > 0 && changed !== imported) mWrap.append(buildMetricChip('变更', changed));
      if (restored > 0) mWrap.append(buildMetricChip('恢复', `+${restored}`, 'is-ok'));
      if (disabled > 0) mWrap.append(buildMetricChip('下架', `-${disabled}`, 'is-warn'));
      if (failed > 0) mWrap.append(buildMetricChip('失败', failed, 'is-danger'));
      if (item.tokenRefreshed) mWrap.append(buildMetricChip('续期', '已重登', 'is-ok'));
      tdMetrics.append(mWrap);

      // 5. 耗时
      const tdDur = document.createElement('td');
      tdDur.className = 'adm-mono';
      tdDur.textContent = item.status === 'running' ? '执行中…' : fmtDurationMs(item.durationMs);

      // 6. 企业微信通知
      const tdNotify = document.createElement('td');
      const nMeta = NOTIFY_STATUS_META[item.notifyStatus];
      const nTag = document.createElement('span');
      nTag.className = `adm-tag${nMeta?.cls ? ` ${nMeta.cls}` : ''}`;
      nTag.textContent = nMeta ? nMeta.label : '—';
      if (item.notifyError) nTag.dataset.tip = `推送异常：${item.notifyError}`;
      tdNotify.append(nTag);

      // 7. 备注 / 异常摘要
      const tdNote = document.createElement('td');
      const noteEl = document.createElement('div');
      const errText = item.error || item.notifyError || '';
      noteEl.className = `adm-sync-note${errText ? ' is-err' : ''}`;
      if (errText) {
        noteEl.textContent = errText;
        noteEl.dataset.tip = errText;
      } else {
        noteEl.textContent = item.status === 'running' ? '任务正在后台执行' : '正常完成';
      }
      tdNote.append(noteEl);

      tr.append(tdTime, tdTrig, tdStatus, tdMetrics, tdDur, tdNotify, tdNote);
      tbody.append(tr);
    }
  }

  function renderSyncRuntimeAndKpis(data) {
    const cfg = data?.config || {};
    const rt = data?.runtime || {};
    const history = Array.isArray(data?.history) ? data.history : [];
    const latest = history[0] || null;
    const running = Boolean(rt.running);
    const wecom = cfg.wecom || {};

    // Hero status dot, badge & summary
    const dot = $('sync-status-dot');
    const heroBadge = $('sync-hero-badge');
    const heroSummary = $('sync-hero-summary');
    const lastMeta = SYNC_STATUS_META[rt.lastStatus] || SYNC_STATUS_META.idle;

    if (dot) {
      dot.className = 'adm-sync-dot';
      if (running) dot.classList.add('is-running');
      else if (['auth_expired', 'error'].includes(rt.lastStatus)) dot.classList.add('is-danger');
      else if (['partial_failure', 'rate_limited'].includes(rt.lastStatus)) dot.classList.add('is-warn');
      else if (cfg.enabled) dot.classList.add('is-active');
    }
    if (heroBadge) {
      heroBadge.className = 'adm-tag';
      if (running) {
        heroBadge.classList.add('is-info');
        heroBadge.textContent = '同步执行中';
      } else if (cfg.enabled) {
        heroBadge.classList.add('is-ok');
        heroBadge.textContent = `定时调度已开启 · ${fmtHoursInterval(cfg.intervalHours)}`;
      } else {
        heroBadge.textContent = '定时调度已暂停';
      }
    }
    if (heroSummary) {
      if (running) {
        const trigText = rt.lastTrigger === 'manual' ? '手动同步' : '定时同步';
        heroSummary.textContent = `正在后台执行${trigText}（开始于 ${fmtDate(rt.startedAt)}），页面每 2.5 秒自动刷新进度…`;
      } else if (rt.lastError) {
        heroSummary.textContent = `最近尝试于 ${fmtDate(rt.lastAttemptAt)} 出现异常：${rt.lastError}`;
      } else if (rt.lastSyncedAt) {
        const nextText = cfg.enabled && rt.nextRunAt ? ` · 下次定时执行 ${fmtDate(rt.nextRunAt)}` : '';
        heroSummary.textContent = `最近同步完成于 ${fmtDate(rt.lastSyncedAt)}（${lastMeta.label}）${nextText}`;
      } else {
        const hasAuth = Boolean(cfg.hasToken || (cfg.upstreamUsername && cfg.hasPassword));
        heroSummary.textContent = hasAuth
          ? '尚未执行过源站同步，可点击右侧按钮手动触发或开启定时调度。'
          : '请先在下方配置上游源站账号密码或登录 Token 并保存，再触发首次同步。';
      }
    }

    // Action buttons running state
    const incBtn = $('sync-run-inc-btn');
    const fullBtn = $('sync-run-full-btn');
    const incIcon = $('sync-run-inc-icon');
    const incLabel = $('sync-run-inc-label');
    if (incBtn) {
      incBtn.disabled = running;
      incBtn.classList.toggle('is-loading', running);
    }
    if (fullBtn) fullBtn.disabled = running;
    if (incIcon) incIcon.replaceChildren(icons.createIcon(running ? 'refresh' : 'play'));
    if (incLabel) incLabel.textContent = running ? '同步执行中…' : '立即增量同步';

    // KPI 1: 定时调度状态
    const kpiSchedCard = $('sync-kpi-schedule-card');
    if (kpiSchedCard) kpiSchedCard.classList.toggle('is-accent', Boolean(cfg.enabled || running));
    $('sync-kpi-schedule').textContent = cfg.enabled ? `已开启 · ${fmtHoursInterval(cfg.intervalHours)}` : '已暂停';
    $('sync-kpi-schedule-sub').textContent = cfg.enabled
      ? (rt.nextRunAt ? `下次预计执行：${fmtDate(rt.nextRunAt)}` : '等待排期中')
      : '仅响应手动同步请求';

    // KPI 2: 最近同步结果
    const resStatusKey = running ? 'running' : (rt.lastStatus || 'idle');
    const resMeta = SYNC_STATUS_META[resStatusKey] || SYNC_STATUS_META.idle;
    $('sync-kpi-result').textContent = resMeta.label;
    const resBadge = $('sync-kpi-result-badge');
    if (resBadge) {
      if (rt.lastTrigger) {
        resBadge.hidden = false;
        resBadge.className = `adm-tag${resMeta.cls ? ` ${resMeta.cls}` : ''}`;
        resBadge.textContent = rt.lastTrigger === 'manual' ? '手动' : '定时';
      } else {
        resBadge.hidden = true;
      }
    }
    if (running) {
      $('sync-kpi-result-sub').textContent = `已于 ${fmtDate(rt.startedAt)} 启动`;
    } else if (latest) {
      $('sync-kpi-result-sub').textContent = `${fmtDate(latest.finishedAt || rt.lastAttemptAt)} · 耗时 ${fmtDurationMs(latest.durationMs)}`;
    } else if (rt.lastAttemptAt) {
      $('sync-kpi-result-sub').textContent = `尝试于 ${fmtDate(rt.lastAttemptAt)}`;
    } else {
      $('sync-kpi-result-sub').textContent = '暂无历史执行记录';
    }

    // KPI 3: 来源变更概览
    if (latest) {
      const scanned = Number(latest.sourcesTotal ?? 0);
      const imported = Number(latest.importedCount ?? 0);
      const disabled = Number(latest.reconciledDisabled ?? 0);
      const restored = Number(latest.reconciledRestored ?? 0);
      const failed = Number(latest.sourcesFailed ?? 0);
      $('sync-kpi-changes').textContent = `${scanned} 源 / 入库 ${imported}`;
      const subParts = [`变更 ${Number(latest.sourcesChanged ?? 0)}`];
      if (disabled || restored) subParts.push(`下架 ${disabled} / 恢复 ${restored}`);
      if (failed) subParts.push(`失败 ${failed}`);
      $('sync-kpi-changes-sub').textContent = subParts.join(' · ');
    } else {
      $('sync-kpi-changes').textContent = '—';
      $('sync-kpi-changes-sub').textContent = '首次同步完成后展示来源变更统计';
    }

    // KPI 4: 企业微信通知
    const modeLabel = wecom.mode === 'app' ? '自建应用' : '群机器人';
    $('sync-kpi-wecom').textContent = wecom.enabled ? `已启用 · ${modeLabel}` : '未启用';
    const nMeta = NOTIFY_STATUS_META[rt.lastNotifyStatus];
    const neverRan = !history.length && (!rt.lastStatus || rt.lastStatus === 'idle');
    if (rt.lastNotifyError) {
      $('sync-kpi-wecom-sub').textContent = `最近推送失败：${rt.lastNotifyError}`;
    } else if (neverRan) {
      $('sync-kpi-wecom-sub').textContent = wecom.enabled ? '等待下次同步结果触发' : '开启后同步完成自动推送消息';
    } else if ((rt.lastNotifyStatus === 'sent' || rt.lastNotifyStatus === 'failed') && rt.lastNotifyAt) {
      $('sync-kpi-wecom-sub').textContent = `最近${nMeta.label} · ${fmtDate(rt.lastNotifyAt)}`;
    } else if (rt.lastNotifyStatus === 'skipped') {
      $('sync-kpi-wecom-sub').textContent = '最近同步未触发推送（已跳过）';
    } else if (nMeta) {
      $('sync-kpi-wecom-sub').textContent = `最近推送状态：${nMeta.label}`;
    } else {
      $('sync-kpi-wecom-sub').textContent = wecom.enabled ? '等待下次同步结果触发' : '开启后同步完成自动推送消息';
    }

    renderSyncHistory(history);
  }

  function buildWecomDraftPayload() {
    const f = $('admin-sync-form').elements;
    return {
      enabled: getSwitch('wecomEnabled'),
      notifyOn: getSelectValue('wecom-notify-on', 'always'),
      mode: state.wecomMode === 'app' ? 'app' : 'webhook',
      webhookUrl: f.wecomWebhookUrl.value.trim(),
      clearWebhook: Boolean(state.syncClearFlags.webhook),
      corpId: f.wecomCorpId.value.trim(),
      agentId: f.wecomAgentId.value.trim(),
      secret: f.wecomSecret.value.trim(),
      clearSecret: Boolean(state.syncClearFlags.secret),
      toUser: f.wecomToUser.value.trim() || '@all',
      apiOrigin: f.wecomApiOrigin.value.trim() || 'https://qyapi.weixin.qq.com'
    };
  }

  async function loadUpstreamSync(hydrateForm = true) {
    const reqSeq = ++state.syncReqSeq;
    let data;
    try {
      data = await request('/api/admin/upstream-sync');
    } catch (err) {
      if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return false;
      throw err;
    }
    if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return false;

    state.syncPollFailures = 0;
    const prevRunning = state.syncWasRunning;
    state.syncData = data;
    if (hydrateForm) hydrateSyncForm(data.config || {});
    renderSyncRuntimeAndKpis(data);

    const nowRunning = Boolean(data?.runtime?.running);
    state.syncWasRunning = nowRunning;
    if (nowRunning && isSyncPanelActive()) {
      scheduleSyncPolling();
    } else {
      stopSyncPolling();
      if (prevRunning && !nowRunning && isSyncPanelActive()) {
        const st = data?.runtime?.lastStatus;
        const latest = data?.history?.[0];
        if (st === 'ok') {
          const suffix = latest ? `（扫描 ${latest.sourcesTotal} 源，入库 ${latest.importedCount} 源）` : '';
          toast(`源站同步已完成${suffix}`);
        } else if (st === 'partial_failure') {
          toast('源站同步已完成，但部分来源拉取失败', true);
        } else if (st === 'auth_expired') {
          toast('上游源站登录凭证已失效，请更新 Token', true);
        } else if (st === 'rate_limited') {
          toast('上游接口触发限流，请稍后再试', true);
        } else if (data?.runtime?.lastError) {
          toast(`源站同步失败：${data.runtime.lastError}`, true);
        } else {
          toast('源站同步执行结束', true);
        }
      }
    }
    return true;
  }

  async function triggerUpstreamSync(force) {
    const incBtn = $('sync-run-inc-btn');
    const fullBtn = $('sync-run-full-btn');
    if (incBtn) incBtn.disabled = true;
    if (fullBtn) fullBtn.disabled = true;
    const reqSeq = ++state.syncReqSeq;
    stopSyncPolling();
    try {
      const data = await request('/api/admin/upstream-sync/run', { force: Boolean(force) });
      if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return;
      state.syncPollFailures = 0;
      state.syncData = data;
      state.syncWasRunning = Boolean(data?.runtime?.running ?? true);
      renderSyncRuntimeAndKpis(data);
      toast(force ? '已启动全量对账同步任务' : '已启动增量同步任务');
      if (data?.runtime?.running && isSyncPanelActive()) scheduleSyncPolling();
    } catch (err) {
      if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return;
      toast(err.message, true);
      if (err?.status === 409) {
        void loadUpstreamSync(false).catch(() => {});
      } else {
        renderSyncRuntimeAndKpis(state.syncData || {});
      }
    }
  }

  const syncFormEl = $('admin-sync-form');
  if (syncFormEl) {
    const bindClearBtn = (btnId, flagKey, inputName, badgeId, hasGetter, maskedGetter, emptyPh, savedPh, clearLbl, trimInput = true) => {
      const btn = $(btnId);
      const inputEl = syncFormEl.elements[inputName];
      if (btn) {
        btn.onclick = () => {
          state.syncClearFlags[flagKey] = !state.syncClearFlags[flagKey];
          if (state.syncClearFlags[flagKey] && inputEl) inputEl.value = '';
          renderSecretFieldMeta({
            badgeId,
            clearBtnId: btnId,
            inputEl,
            hasSecret: hasGetter(),
            masked: maskedGetter(),
            flagKey,
            emptyPlaceholder: emptyPh,
            savedPlaceholder: savedPh,
            clearLabel: clearLbl
          });
        };
      }
      if (inputEl) {
        inputEl.addEventListener('input', () => {
          const hasTyped = trimInput ? Boolean(inputEl.value.trim()) : inputEl.value.length > 0;
          if (hasTyped && state.syncClearFlags[flagKey]) {
            state.syncClearFlags[flagKey] = false;
            renderSecretFieldMeta({
              badgeId,
              clearBtnId: btnId,
              inputEl,
              hasSecret: hasGetter(),
              masked: maskedGetter(),
              flagKey,
              emptyPlaceholder: emptyPh,
              savedPlaceholder: savedPh,
              clearLabel: clearLbl
            });
          }
        });
      }
    };

    bindClearBtn(
      'sync-password-clear-btn', 'password', 'upstreamPassword', 'sync-password-badge',
      () => Boolean(state.syncData?.config?.hasPassword),
      () => state.syncData?.config?.passwordMasked || '已加密保存',
      '源站登录密码（AES-256-GCM 加密存储）', '留空保持现有密码不变', '清空已存密码', false
    );
    bindClearBtn(
      'sync-token-clear-btn', 'token', 'upstreamToken', 'sync-token-badge',
      () => Boolean(state.syncData?.config?.hasToken),
      () => state.syncData?.config?.tokenMasked,
      '粘贴上游站点 Bearer Token', '留空保持现有凭证不变', '清空已存凭证'
    );
    bindClearBtn(
      'wecom-webhook-clear-btn', 'webhook', 'wecomWebhookUrl', 'wecom-webhook-badge',
      () => Boolean(state.syncData?.config?.wecom?.hasWebhook),
      () => state.syncData?.config?.wecom?.webhookMasked,
      'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...', '留空保持现有 Webhook 不变', '清空已存地址'
    );
    bindClearBtn(
      'wecom-secret-clear-btn', 'secret', 'wecomSecret', 'wecom-secret-badge',
      () => Boolean(state.syncData?.config?.wecom?.hasSecret),
      () => state.syncData?.config?.wecom?.secretMasked,
      '填写自建应用 Secret', '留空保持现有 Secret 不变', '清空已存密钥'
    );

    syncFormEl.onsubmit = async ev => {
      ev.preventDefault();
      const f = syncFormEl.elements;
      const intervalHours = Number(f.intervalHours.value.trim());
      if (!Number.isFinite(intervalHours) || intervalHours < 0.25 || intervalHours > 168) {
        toast('定时同步周期需在 0.25 至 168 小时之间', true);
        f.intervalHours.focus();
        return;
      }
      const enabled = getSwitch('syncEnabled');
      const upstreamOrigin = f.upstreamOrigin.value.trim() || 'https://proxy.mcii.cc';
      const upstreamUsername = f.upstreamUsername.value.trim();
      const upstreamPassword = f.upstreamPassword.value;
      const clearPassword = Boolean(state.syncClearFlags.password);
      const upstreamToken = f.upstreamToken.value.trim();
      const clearToken = Boolean(state.syncClearFlags.token);

      const prevCfg = state.syncData?.config || {};
      const effectiveHasToken = Boolean(upstreamToken || (!clearToken && prevCfg.hasToken));
      const effectiveHasPassword = Boolean(upstreamPassword.length > 0 || (!clearPassword && prevCfg.hasPassword));
      const effectiveHasAccountAuth = Boolean(upstreamUsername && effectiveHasPassword);

      if (enabled && !effectiveHasToken && !effectiveHasAccountAuth) {
        toast('启用定时同步前，请先配置源站账号密码或登录 Token', true);
        if (!upstreamUsername) f.upstreamUsername.focus();
        else if (!effectiveHasPassword) f.upstreamPassword.focus();
        else f.upstreamToken.focus();
        return;
      }

      const saveBtn = $('admin-sync-save');
      if (saveBtn) saveBtn.disabled = true;
      const reqSeq = ++state.syncReqSeq;
      stopSyncPolling();
      try {
        const data = await request('/api/admin/upstream-sync', {
          enabled,
          upstreamOrigin,
          upstreamUsername,
          upstreamPassword,
          clearPassword,
          upstreamToken,
          clearToken,
          intervalHours,
          detailsMode: getSelectValue('sync-details-mode', 'first'),
          reconcileCatalog: getSwitch('syncReconcile'),
          wecom: buildWecomDraftPayload()
        }, 'PUT');
        if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return;
        state.syncPollFailures = 0;
        state.syncData = data;
        hydrateSyncForm(data.config || {});
        renderSyncRuntimeAndKpis(data);
        state.syncWasRunning = Boolean(data?.runtime?.running);
        if (state.syncWasRunning && isSyncPanelActive()) scheduleSyncPolling();
        toast('源站同步与企业微信通知配置已保存');
      } catch (err) {
        if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return;
        toast(err.message, true);
        if (state.syncWasRunning && isSyncPanelActive()) scheduleSyncPolling();
      } finally {
        if (saveBtn) saveBtn.disabled = false;
      }
    };
  }

  const syncLoginRefreshBtn = $('sync-login-refresh-btn');
  if (syncLoginRefreshBtn && syncFormEl) {
    syncLoginRefreshBtn.onclick = async () => {
      if (syncLoginRefreshBtn.disabled) return;
      const f = syncFormEl.elements;
      const upstreamOrigin = f.upstreamOrigin.value.trim() || 'https://proxy.mcii.cc';
      const upstreamUsername = f.upstreamUsername.value.trim();
      const upstreamPassword = f.upstreamPassword.value;
      const prevCfg = state.syncData?.config || {};
      const hasEffectivePassword = Boolean(upstreamPassword.length > 0 || (!state.syncClearFlags.password && prevCfg.hasPassword));

      if (!upstreamUsername) {
        toast('请先填写源站登录账号', true);
        f.upstreamUsername.focus();
        return;
      }
      if (!hasEffectivePassword) {
        toast('请先填写源站登录密码', true);
        f.upstreamPassword.focus();
        return;
      }

      const body = { upstreamOrigin, upstreamUsername };
      if (upstreamPassword.length > 0) body.upstreamPassword = upstreamPassword;

      const label = $('sync-login-refresh-label');
      syncLoginRefreshBtn.disabled = true;
      syncLoginRefreshBtn.classList.add('is-loading');
      if (label) label.textContent = '登录获取中…';
      const reqSeq = ++state.syncReqSeq;
      stopSyncPolling();
      try {
        const data = await request('/api/admin/upstream-sync/login', body, 'POST');
        if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return;
        state.syncPollFailures = 0;
        state.syncData = data;
        const cfg = data?.config || {};
        state.syncClearFlags.password = false;
        state.syncClearFlags.token = false;
        f.upstreamOrigin.value = cfg.upstreamOrigin || upstreamOrigin;
        f.upstreamUsername.value = cfg.upstreamUsername || upstreamUsername;
        f.upstreamPassword.value = '';
        f.upstreamToken.value = '';
        renderSecretFieldMeta({
          badgeId: 'sync-password-badge',
          clearBtnId: 'sync-password-clear-btn',
          inputEl: f.upstreamPassword,
          hasSecret: Boolean(cfg.hasPassword),
          masked: cfg.passwordMasked || '已加密保存',
          flagKey: 'password',
          emptyPlaceholder: '源站登录密码（AES-256-GCM 加密存储）',
          savedPlaceholder: '留空保持现有密码不变',
          clearLabel: '清空已存密码'
        });
        renderSecretFieldMeta({
          badgeId: 'sync-token-badge',
          clearBtnId: 'sync-token-clear-btn',
          inputEl: f.upstreamToken,
          hasSecret: Boolean(cfg.hasToken),
          masked: cfg.tokenMasked,
          flagKey: 'token',
          emptyPlaceholder: '粘贴上游站点 Bearer Token',
          savedPlaceholder: '留空保持现有凭证不变',
          clearLabel: '清空已存凭证'
        });
        renderSyncRuntimeAndKpis(data);
        state.syncWasRunning = Boolean(data?.runtime?.running);
        if (state.syncWasRunning && isSyncPanelActive()) scheduleSyncPolling();
        toast('已登录源站并加密保存最新 Token');
      } catch (err) {
        if (reqSeq !== state.syncReqSeq || $('admin-shell').hidden) return;
        toast(err.message, true);
        if (state.syncWasRunning && isSyncPanelActive()) scheduleSyncPolling();
      } finally {
        syncLoginRefreshBtn.disabled = false;
        syncLoginRefreshBtn.classList.remove('is-loading');
        if (label) label.textContent = '用账号登录获取 Token';
      }
    };
  }

  const syncIncBtn = $('sync-run-inc-btn');
  if (syncIncBtn) syncIncBtn.onclick = () => void triggerUpstreamSync(false);
  const syncFullBtn = $('sync-run-full-btn');
  if (syncFullBtn) syncFullBtn.onclick = () => void triggerUpstreamSync(true);

  const syncTestBtn = $('sync-test-notify-btn');
  if (syncTestBtn) {
    syncTestBtn.onclick = async () => {
      const label = $('sync-test-notify-label');
      syncTestBtn.disabled = true;
      syncTestBtn.classList.add('is-loading');
      if (label) label.textContent = '发送中…';
      try {
        const res = await request('/api/admin/upstream-sync/test-notify', {
          wecom: buildWecomDraftPayload()
        });
        toast(res?.message || '企业微信测试通知已送达');
      } catch (err) {
        toast(err.message, true);
      } finally {
        syncTestBtn.disabled = false;
        syncTestBtn.classList.remove('is-loading');
        if (label) label.textContent = '发送测试通知';
      }
    };
  }

  document.querySelectorAll('#wecom-mode-seg [data-wecom-mode]').forEach(btn => {
    btn.onclick = () => {
      state.wecomMode = btn.dataset.wecomMode === 'app' ? 'app' : 'webhook';
      syncWecomModeUi();
    };
  });

  // Modals (backdrop click & Escape close)
  const userModal = $('admin-user-modal');
  const takedownModal = $('admin-takedown-modal');
  const userDetailModal = $('admin-user-detail-modal');
  const sourceDetailModal = $('admin-source-detail-modal');
  const subDetailModal = $('admin-sub-detail-modal');
  function closeUserModal() { userModal.hidden = true; }
  function closeTakedownModal() { takedownModal.hidden = true; }
  function closeUserDetailModal() { userDetailModal.hidden = true; state.detailUser = null; }
  function closeSourceDetailModal() { sourceDetailModal.hidden = true; state.detailSource.id = null; }
  function closeSubDetailModal() { subDetailModal.hidden = true; state.detailSub.id = null; }

  function renderOAuthChipList(container, userId, identities, onChanged) {
    container.replaceChildren();
    if (!identities?.length) {
      container.append(Object.assign(document.createElement('span'), { className: 'adm-muted', textContent: '未绑定第三方登录' }));
      return;
    }
    for (const provider of identities) {
      const chip = document.createElement('span');
      chip.className = 'adm-oauth-chip';
      const label = provider === 'github' ? 'GitHub' : 'LINUX DO';
      chip.append(document.createTextNode(label));
      const unbindBtn = document.createElement('button');
      unbindBtn.type = 'button';
      unbindBtn.className = 'adm-btn adm-btn-ghost adm-btn-xs';
      unbindBtn.textContent = '解绑';
      let armed = false, timer = null;
      const reset = () => { armed = false; if (timer) clearTimeout(timer); unbindBtn.textContent = '解绑'; unbindBtn.classList.remove('adm-btn-danger'); };
      unbindBtn.onclick = async () => {
        if (!armed) {
          armed = true;
          unbindBtn.textContent = '确认解绑';
          unbindBtn.classList.add('adm-btn-danger');
          timer = setTimeout(reset, 4000);
          return;
        }
        reset();
        try {
          const res = await request(`/api/admin/users/${userId}/identities/${provider}`, undefined, 'DELETE');
          toast(`已解绑 ${label}`);
          onChanged(res.identities || []);
        } catch (err) { toast(err.message, true); }
      };
      chip.append(unbindBtn);
      container.append(chip);
    }
  }

  function makeAdminNodeCard(node) {
    const card = document.createElement('div');
    card.className = 'adm-node-card';
    const head = document.createElement('div');
    head.className = 'adm-node-head';
    if (node.exitCountry) {
      head.append(flags.createFlagSvg(node.exitCountry));
    } else {
      head.append(icons.createIcon('globeUnknown'));
    }
    const name = document.createElement('span');
    name.className = 'adm-node-name';
    name.textContent = node.name || '未命名节点';
    name.dataset.tip = node.sourceTitle ? `${node.name} · 来自 ${node.sourceTitle}` : node.name;
    head.append(name);

    const meta = document.createElement('div');
    meta.className = 'adm-node-meta';
    const proto = document.createElement('span');
    proto.textContent = String(node.type || '').toUpperCase();
    const delay = document.createElement('span');
    if (node.providerDelay !== null && node.providerDelay !== undefined) {
      delay.className = delayClass(node.providerDelay);
      delay.textContent = `${node.providerDelay} ms`;
    } else if (node.providerPassed === false) {
      delay.className = 'adm-delay-bad';
      delay.textContent = '失败';
    } else {
      delay.textContent = '未测';
    }
    meta.append(proto, delay);
    card.append(head, meta);

    if (node.userSamples > 0) {
      const userLine = document.createElement('div');
      userLine.className = 'adm-node-meta';
      userLine.textContent = `用户回报：${node.userAvgDelay !== null ? node.userAvgDelay + ' ms' : '超时'} · ${node.userSamples} 样本 (${node.userPassRate}%)`;
      card.append(userLine);
    }
    return card;
  }

  async function openUserDetailModal(userId) {
    const body = $('user-detail-body');
    body.replaceChildren(Object.assign(document.createElement('p'), { className: 'adm-muted', textContent: '正在读取用户详情…' }));
    userDetailModal.hidden = false;
    try {
      const data = await request(`/api/admin/users/${userId}/detail`);
      const u = data.user;
      state.detailUser = u;
      $('user-detail-title').replaceChildren(
        makeAvatarEl(u.displayName || u.username, u.avatar),
        document.createTextNode(`${u.displayName} (@${u.username})`)
      );
      $('user-detail-title').style.display = 'inline-flex';
      $('user-detail-title').style.alignItems = 'center';
      $('user-detail-title').style.gap = '8px';
      $('user-detail-subtitle').textContent = `ID #${u.id} · 注册于 ${fmtDate(u.createdAt)} · ${u.email || '未绑定邮箱'}`;
      body.replaceChildren();

      const summary = document.createElement('div');
      summary.className = 'adm-detail-summary';
      [
        ['状态', u.enabled ? '已启用' : '已停用'],
        ['角色', u.isAdmin ? '管理员' : '普通用户'],
        ['密码', u.hasPassword ? '已设置' : '未设置'],
        ['提供来源', `${data.sources.length} 个`],
        ['创建订阅', `${data.subscriptions.length} 份`]
      ].forEach(([k, v]) => {
        const pill = document.createElement('span');
        pill.className = 'adm-detail-stat';
        pill.append(document.createTextNode(`${k} `), Object.assign(document.createElement('strong'), { textContent: v }));
        summary.append(pill);
      });
      body.append(summary);

      const oauthSec = document.createElement('div');
      oauthSec.className = 'adm-detail-section';
      oauthSec.innerHTML = '<h4>第三方登录绑定</h4>';
      const oauthChips = document.createElement('div');
      oauthChips.className = 'adm-oauth-chips';
      renderOAuthChipList(oauthChips, u.id, u.identities || [], nextIds => {
        u.identities = nextIds;
        renderOAuthChipList(oauthChips, u.id, nextIds, () => {});
        void loadUsers();
      });
      oauthSec.append(oauthChips);
      body.append(oauthSec);

      const srcSec = document.createElement('div');
      srcSec.className = 'adm-detail-section';
      srcSec.innerHTML = `<h4>提供的来源 (${data.sources.length})</h4>`;
      const srcList = document.createElement('div');
      srcList.className = 'adm-mini-list';
      if (!data.sources.length) {
        srcList.append(Object.assign(document.createElement('span'), { className: 'adm-muted', textContent: '暂未发布来源' }));
      } else {
        for (const s of data.sources) {
          const row = document.createElement('div');
          row.className = 'adm-mini-row is-clickable';
          const main = document.createElement('div');
          main.className = 'adm-mini-main';
          main.append(
            Object.assign(document.createElement('strong'), { textContent: s.title }),
            Object.assign(document.createElement('span'), { textContent: `${s.nodeCount} 节点 · 自测 ${s.providerPassed}/${s.providerTotal} · ${s.subscriberCount} 位订阅者${s.isPrivate ? ' · 私密' : ''}` })
          );
          const tag = document.createElement('span');
          tag.className = `adm-tag ${s.takedownAt ? 'is-danger' : (s.enabled ? 'is-ok' : 'is-warn')}`;
          tag.textContent = s.takedownAt ? '强下架' : (s.enabled ? '已上架' : '已下架');
          row.append(main, tag);
          row.onclick = () => { closeUserDetailModal(); void openSourceDetailModal(s.id); };
          srcList.append(row);
        }
      }
      srcSec.append(srcList);
      body.append(srcSec);

      const subSec = document.createElement('div');
      subSec.className = 'adm-detail-section';
      subSec.innerHTML = `<h4>创建的订阅 (${data.subscriptions.length})</h4>`;
      const subList = document.createElement('div');
      subList.className = 'adm-mini-list';
      if (!data.subscriptions.length) {
        subList.append(Object.assign(document.createElement('span'), { className: 'adm-muted', textContent: '暂未创建订阅' }));
      } else {
        for (const sub of data.subscriptions) {
          const row = document.createElement('div');
          row.className = 'adm-mini-row is-clickable';
          const main = document.createElement('div');
          main.className = 'adm-mini-main';
          main.append(
            Object.assign(document.createElement('strong'), { textContent: sub.title }),
            Object.assign(document.createElement('span'), { textContent: `${sub.sourceCount} 个来源 · 最近拉取 ${fmtDate(sub.lastPulledAt)}` })
          );
          const tag = document.createElement('span');
          tag.className = `adm-tag ${sub.isActive7d ? 'is-ok' : 'is-warn'}`;
          tag.textContent = sub.isActive7d ? '活跃' : '休眠';
          row.append(main, tag);
          row.onclick = () => { closeUserDetailModal(); void openSubDetailModal(sub.id); };
          subList.append(row);
        }
      }
      subSec.append(subList);
      body.append(subSec);
    } catch (err) {
      body.replaceChildren(Object.assign(document.createElement('p'), { className: 'adm-error', textContent: err.message }));
    }
  }

  async function loadSourceDetailData() {
    const { id, page, country, q } = state.detailSource;
    if (!id) return;
    const params = new URLSearchParams({ page: String(page), country, q });
    const data = await request(`/api/admin/sources/${id}/detail?${params}`);
    state.detailSource.data = data;
    const s = data.source;
    $('source-detail-title').textContent = s.title;
    $('source-detail-subtitle').textContent = `提供者：${s.ownerDisplayName} (@${s.ownerUsername}) · 版本 v${s.version} · 更新于 ${fmtDate(s.fetchedAt)}`;
    const badges = $('source-detail-badges');
    badges.replaceChildren();
    const addBadge = (text, cls = '') => {
      const b = document.createElement('span');
      b.className = `adm-tag ${cls}`.trim();
      b.textContent = text;
      badges.append(b);
    };
    addBadge(s.kind === 'url' ? '订阅链接' : '节点列表', s.kind === 'url' ? 'is-ok' : '');
    if (s.isPrivate) addBadge(`私密 · ${s.shares?.length || 0}共享`, 'is-info');
    addBadge(s.takedownAt ? '强下架' : (s.enabled ? '已上架' : '已下架'), s.takedownAt ? 'is-danger' : (s.enabled ? 'is-ok' : 'is-warn'));

    const summary = $('source-detail-summary');
    summary.replaceChildren();
    const statItems = [
      ['节点总数', `${s.nodeCount}`],
      ['提供者自测', `${s.providerPassed}/${s.providerTotal}`],
      ['近 7 日回报', `${s.reporters} 人 (${s.reportPassed}/${s.reportPassed + s.reportFailed})`],
      ['订阅者', `${s.subscriberCount} 人 · ${s.activeSubscriptions7d} 活跃`]
    ];
    if (s.quota?.remainingBytes != null) {
      statItems.push(['剩余流量', `${fmtBytes(s.quota.remainingBytes)} / ${fmtBytes(s.quota.totalBytes)}`]);
    }
    if (s.quota?.expireAt) statItems.push(['到期时间', fmtDate(s.quota.expireAt)]);
    for (const [k, v] of statItems) {
      const pill = document.createElement('span');
      pill.className = 'adm-detail-stat';
      pill.append(document.createTextNode(`${k} `), Object.assign(document.createElement('strong'), { textContent: v }));
      summary.append(pill);
    }

    const countryBox = $('source-detail-countries');
    countryBox.replaceChildren();
    const allChip = document.createElement('button');
    allChip.type = 'button';
    allChip.className = `adm-country-chip${!country ? ' is-active' : ''}`;
    allChip.textContent = '全部地区';
    allChip.onclick = () => { state.detailSource.country = ''; state.detailSource.page = 1; void loadSourceDetailData(); };
    countryBox.append(allChip);
    for (const code of s.exitCountries || []) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `adm-country-chip${country === code ? ' is-active' : ''}`;
      chip.append(flags.createFlagSvg(code), document.createTextNode(flags.countryLabel(code)));
      chip.onclick = () => { state.detailSource.country = country === code ? '' : code; state.detailSource.page = 1; void loadSourceDetailData(); };
      countryBox.append(chip);
    }

    const grid = $('source-detail-nodes');
    grid.replaceChildren(...(data.nodes.length
      ? data.nodes.map(makeAdminNodeCard)
      : [Object.assign(document.createElement('p'), { className: 'adm-muted', textContent: '当前筛选下无匹配节点' })]));
    renderPager($('source-detail-pager'), data.totalNodes, data.page, data.pageSize, p => {
      state.detailSource.page = p;
      void loadSourceDetailData();
    });

    const actions = $('source-detail-actions');
    actions.replaceChildren();
    if (s.kind === 'url' && !s.takedownAt) {
      const rBtn = document.createElement('button');
      rBtn.type = 'button'; rBtn.className = 'adm-btn adm-btn-ghost'; rBtn.textContent = '立即刷新上游';
      rBtn.onclick = async () => {
        try { await request(`/api/admin/sources/${s.id}/refresh`, {}); toast('来源已刷新'); await loadSourceDetailData(); void loadSources(); }
        catch (err) { toast(err.message, true); }
      };
      actions.append(rBtn);
    }
    if (s.takedownAt) {
      const resBtn = document.createElement('button');
      resBtn.type = 'button'; resBtn.className = 'adm-btn adm-btn-ghost'; resBtn.textContent = '恢复上架';
      resBtn.onclick = async () => {
        try { await request(`/api/admin/sources/${s.id}/restore`, { enable: true }); toast('来源已恢复'); await loadSourceDetailData(); void loadSources(); }
        catch (err) { toast(err.message, true); }
      };
      actions.append(resBtn);
    } else {
      const tdBtn = document.createElement('button');
      tdBtn.type = 'button'; tdBtn.className = 'adm-btn adm-btn-danger'; tdBtn.textContent = '管理员强下架';
      tdBtn.onclick = () => { closeSourceDetailModal(); openTakedownModal(s); };
      actions.append(tdBtn);
    }
  }

  async function openSourceDetailModal(sourceId) {
    state.detailSource = { id: sourceId, page: 1, country: '', q: '', data: null };
    $('source-detail-q').value = '';
    $('source-detail-nodes').replaceChildren(Object.assign(document.createElement('p'), { className: 'adm-muted', textContent: '加载节点中…' }));
    sourceDetailModal.hidden = false;
    try { await loadSourceDetailData(); }
    catch (err) { toast(err.message, true); closeSourceDetailModal(); }
  }

  function renderSubDetailNodes() {
    const data = state.detailSub.data;
    if (!data) return;
    const q = state.detailSub.q.trim().toLowerCase();
    const sid = state.detailSub.filterSourceId;
    const list = data.nodes.filter(n => {
      if (sid && n.sourceId !== sid) return false;
      if (q && !String(n.name || '').toLowerCase().includes(q) && !String(n.type || '').toLowerCase().includes(q) && !String(n.sourceTitle || '').toLowerCase().includes(q)) return false;
      return true;
    });
    $('sub-detail-node-count').textContent = `显示 ${list.length} / ${data.totalNodes} 个节点`;
    $('sub-detail-nodes').replaceChildren(...(list.length
      ? list.map(makeAdminNodeCard)
      : [Object.assign(document.createElement('p'), { className: 'adm-muted', textContent: '当前筛选下无匹配节点' })]));
  }

  async function openSubDetailModal(subId) {
    state.detailSub = { id: subId, filterSourceId: '', q: '', data: null };
    $('sub-detail-q').value = '';
    $('sub-detail-nodes').replaceChildren(Object.assign(document.createElement('p'), { className: 'adm-muted', textContent: '加载订阅详情中…' }));
    subDetailModal.hidden = false;
    try {
      const data = await request(`/api/admin/subscriptions/${subId}/detail`);
      state.detailSub.data = data;
      const sub = data.subscription;
      $('sub-detail-title').textContent = sub.title;
      $('sub-detail-subtitle').textContent = `所属用户：${sub.ownerDisplayName} (@${sub.ownerUsername}) · 规则：${sub.profileName} · 最近拉取 ${fmtDate(sub.lastPulledAt)}`;
      const badges = $('sub-detail-badges');
      badges.replaceChildren();
      const actTag = document.createElement('span');
      actTag.className = `adm-tag ${sub.isActive7d ? 'is-ok' : 'is-warn'}`;
      actTag.textContent = sub.isActive7d ? '7日活跃' : '已休眠';
      badges.append(actTag);

      const linksBox = $('sub-detail-links');
      linksBox.replaceChildren();
      for (const [label, urlVal] of [['Clash 订阅', sub.clashUrl], ['V2Ray 订阅', sub.v2rayUrl]]) {
        const row = document.createElement('div');
        row.className = 'adm-sub-link-row';
        const lbl = Object.assign(document.createElement('span'), { className: 'adm-tag', textContent: label });
        const code = Object.assign(document.createElement('code'), { textContent: urlVal });
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button'; copyBtn.className = 'adm-btn adm-btn-ghost adm-btn-xs'; copyBtn.textContent = '复制';
        copyBtn.onclick = async () => {
          await navigator.clipboard.writeText(urlVal).catch(() => {});
          toast(`已复制 ${label} 链接`);
        };
        row.append(lbl, code, copyBtn);
        linksBox.append(row);
      }

      const srcBox = $('sub-detail-sources');
      srcBox.replaceChildren();
      const allBtn = document.createElement('button');
      allBtn.type = 'button'; allBtn.className = 'adm-country-chip is-active';
      allBtn.textContent = `全部来源 (${data.sources.length})`;
      allBtn.onclick = () => {
        state.detailSub.filterSourceId = '';
        srcBox.querySelectorAll('.adm-country-chip').forEach(b => b.classList.toggle('is-active', b === allBtn));
        renderSubDetailNodes();
      };
      srcBox.append(allBtn);
      for (const src of data.sources) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'adm-country-chip';
        chip.textContent = `${src.title} · ${src.follow ? '整源跟随' : `自选 ${src.matchedCount}`}${src.missingCount ? ` / 缺 ${src.missingCount}` : ''}`;
        chip.onclick = () => {
          state.detailSub.filterSourceId = src.sourceId;
          srcBox.querySelectorAll('.adm-country-chip').forEach(b => b.classList.toggle('is-active', b === chip));
          renderSubDetailNodes();
        };
        srcBox.append(chip);
      }
      renderSubDetailNodes();
    } catch (err) {
      toast(err.message, true);
      closeSubDetailModal();
    }
  }

  function openUserModal(user = null) {
    const f = $('user-modal-form').elements;
    $('user-modal-title').textContent = user ? `编辑用户 · @${user.username}` : '新建用户';
    f.userId.value = user ? String(user.id) : '';
    f.username.value = user ? user.username : '';
    f.username.disabled = Boolean(user);
    $('user-modal-username-wrap').hidden = Boolean(user);
    f.displayName.value = user ? user.displayName : '';
    f.email.value = user?.email || '';
    f.password.value = '';
    f.password.required = !user;
    setSwitch('modalUserEnabled', user ? user.enabled : true);
    setSwitch('modalUserAdmin', user ? user.isAdmin : false);
    const oauthWrap = $('user-modal-oauth-wrap');
    const oauthChips = $('user-modal-oauth-chips');
    if (user && Array.isArray(user.identities) && user.identities.length) {
      oauthWrap.hidden = false;
      renderOAuthChipList(oauthChips, user.id, [...user.identities], nextIds => {
        user.identities = nextIds;
        renderOAuthChipList(oauthChips, user.id, nextIds, () => {});
        void loadUsers();
      });
    } else {
      oauthWrap.hidden = true;
    }
    userModal.hidden = false;
  }
  function openTakedownModal(src) {
    const f = $('takedown-modal-form').elements;
    f.sourceId.value = src.id;
    f.detail.value = '';
    $('takedown-target-name').textContent = `即将强下架来源「${src.title}」，下架后提供者无法自行重新上架。`;
    takedownModal.hidden = false;
  }

  $('users-create-btn').onclick = () => openUserModal(null);
  $('user-modal-close').onclick = closeUserModal;
  $('user-modal-cancel').onclick = closeUserModal;
  userModal.addEventListener('pointerdown', ev => { if (ev.target === userModal) closeUserModal(); });

  $('user-detail-close').onclick = closeUserDetailModal;
  $('user-detail-done').onclick = closeUserDetailModal;
  $('user-detail-edit-btn').onclick = () => {
    const u = state.detailUser;
    closeUserDetailModal();
    if (u) openUserModal(u);
  };
  userDetailModal.addEventListener('pointerdown', ev => { if (ev.target === userDetailModal) closeUserDetailModal(); });

  $('source-detail-close').onclick = closeSourceDetailModal;
  $('source-detail-done').onclick = closeSourceDetailModal;
  $('source-detail-q').oninput = ev => { state.detailSource.q = ev.target.value; state.detailSource.page = 1; void loadSourceDetailData(); };
  sourceDetailModal.addEventListener('pointerdown', ev => { if (ev.target === sourceDetailModal) closeSourceDetailModal(); });

  $('sub-detail-close').onclick = closeSubDetailModal;
  $('sub-detail-done').onclick = closeSubDetailModal;
  $('sub-detail-q').oninput = ev => { state.detailSub.q = ev.target.value; renderSubDetailNodes(); };
  $('sub-detail-rotate-btn').onclick = async () => {
    if (!state.detailSub.id) return;
    try {
      await request(`/api/admin/subscriptions/${state.detailSub.id}/rotate`, {});
      toast('已重置订阅 Token');
      await openSubDetailModal(state.detailSub.id);
      void loadSubs();
    } catch (err) { toast(err.message, true); }
  };
  subDetailModal.addEventListener('pointerdown', ev => { if (ev.target === subDetailModal) closeSubDetailModal(); });

  $('takedown-modal-close').onclick = closeTakedownModal;
  $('takedown-modal-cancel').onclick = closeTakedownModal;
  takedownModal.addEventListener('pointerdown', ev => { if (ev.target === takedownModal) closeTakedownModal(); });

  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape') {
      closeAllSelects();
      if (!userModal.hidden) closeUserModal();
      if (!userDetailModal.hidden) closeUserDetailModal();
      if (!sourceDetailModal.hidden) closeSourceDetailModal();
      if (!subDetailModal.hidden) closeSubDetailModal();
      if (!takedownModal.hidden) closeTakedownModal();
    }
  });

  $('user-modal-form').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    const isEdit = Boolean(f.userId.value);
    const payload = {
      displayName: f.displayName.value.trim(),
      email: f.email.value.trim() || null,
      enabled: getSwitch('modalUserEnabled'),
      isAdmin: getSwitch('modalUserAdmin'),
      ...(f.password.value ? { password: f.password.value } : {})
    };
    if (!isEdit) payload.username = f.username.value.trim().toLowerCase();
    try {
      await request(isEdit ? `/api/admin/users/${f.userId.value}` : '/api/admin/users', payload, isEdit ? 'PATCH' : 'POST');
      closeUserModal();
      toast(isEdit ? '用户信息已更新' : '新用户已创建');
      await loadUsers();
    } catch (err) { toast(err.message, true); }
  };

  $('takedown-modal-form').onsubmit = async ev => {
    ev.preventDefault();
    const f = ev.target.elements;
    try {
      await request(`/api/admin/sources/${f.sourceId.value}/takedown`, {
        reason: getSelectValue('takedown-reason-select', 'invalid'),
        detail: f.detail.value.trim()
      });
      closeTakedownModal();
      toast('来源已强下架');
      await loadSources();
    } catch (err) { toast(err.message, true); }
  };

  // Navigation & Filters
  function setMobileDrawer(open) {
    const sb = $('adm-sidebar');
    const bd = $('adm-drawer-backdrop');
    if (!sb || !bd) return;
    hideTooltip();
    const next = Boolean(open);
    sb.classList.toggle('is-mobile-open', next);
    bd.hidden = !next;
  }

  async function switchTab(tab) {
    const prevTab = state.tab;
    state.tab = TAB_TITLES[tab] ? tab : 'overview';
    if (prevTab === 'sync' && state.tab !== 'sync') {
      state.syncReqSeq += 1;
      stopSyncPolling();
      state.syncPollFailures = 0;
    } else if (state.tab !== 'sync') {
      stopSyncPolling();
    }
    setMobileDrawer(false);
    $('adm-page-title').textContent = TAB_TITLES[state.tab];
    document.querySelectorAll('[data-admin-tab]').forEach(btn => {
      btn.classList.toggle('is-active', btn.dataset.adminTab === state.tab);
    });
    document.querySelectorAll('[data-admin-panel]').forEach(panel => {
      panel.hidden = panel.dataset.adminPanel !== state.tab;
    });
    closeAllSelects();
    try {
      if (state.tab === 'overview') await loadOverview();
      else if (state.tab === 'users') await loadUsers();
      else if (state.tab === 'sources') await loadSources();
      else if (state.tab === 'subscriptions') await loadSubs();
      else if (state.tab === 'settings') await loadSettings();
      else if (state.tab === 'sync') await loadUpstreamSync(true);
    } catch (err) {
      toast(err.message, true);
    }
  }

  document.querySelectorAll('[data-admin-tab]').forEach(btn => {
    btn.onclick = () => void switchTab(btn.dataset.adminTab);
  });
  document.querySelectorAll('[data-settings-cat]').forEach(btn => {
    btn.onclick = () => {
      state.settingsCat = btn.dataset.settingsCat;
      document.querySelectorAll('[data-settings-cat]').forEach(b => b.classList.toggle('is-active', b === btn));
      document.querySelectorAll('[data-settings-pane]').forEach(p => { p.hidden = p.dataset.settingsPane !== state.settingsCat; });
      if (state.settingsCat === 'mail') void loadEmailPreview();
    };
  });
  $('adm-collapse-btn').onclick = () => {
    if (window.innerWidth <= 768) {
      setMobileDrawer(!$('adm-sidebar')?.classList.contains('is-mobile-open'));
    } else {
      $('admin-shell').classList.toggle('is-collapsed');
    }
  };
  const admBackdrop = $('adm-drawer-backdrop');
  if (admBackdrop) admBackdrop.onclick = () => setMobileDrawer(false);
  $('adm-refresh-btn').onclick = async () => {
    const btn = $('adm-refresh-btn');
    btn.classList.add('is-spinning');
    try { await switchTab(state.tab); } finally { btn.classList.remove('is-spinning'); }
  };
  $('adm-menu-search').oninput = ev => {
    const q = ev.target.value.trim().toLowerCase();
    document.querySelectorAll('[data-admin-tab]').forEach(btn => {
      btn.hidden = Boolean(q) && !btn.textContent.toLowerCase().includes(q);
    });
  };

  // Segmented controls
  document.querySelectorAll('#analytics-range [data-range]').forEach(btn => {
    btn.onclick = () => {
      state.analyticsRange = btn.dataset.range || '24h';
      document.querySelectorAll('#analytics-range [data-range]').forEach(b => b.classList.toggle('is-active', b === btn));
      void loadOverview();
    };
  });
  const ovGoSubs = $('ov-go-subs');
  if (ovGoSubs) ovGoSubs.onclick = () => void switchTab('subscriptions');
  const ovRankAll = $('ov-ranking-all');
  if (ovRankAll) ovRankAll.onclick = () => void switchTab('subscriptions');
  const ovGoUsers = $('ov-go-users');
  if (ovGoUsers) ovGoUsers.onclick = () => void switchTab('users');
  document.querySelectorAll('#chart-pulls-legend [data-series]').forEach(btn => {
    btn.onclick = () => {
      const k = btn.dataset.series;
      state.seriesVisible[k] = !state.seriesVisible[k];
      btn.classList.toggle('is-on', state.seriesVisible[k]);
      renderPullsTrendChart(state.analyticsData);
    };
  });
  document.querySelectorAll('#sources-privacy [data-privacy]').forEach(btn => {
    btn.onclick = () => {
      state.sourcePrivacy = btn.dataset.privacy;
      state.sourcesPage = 1;
      document.querySelectorAll('#sources-privacy [data-privacy]').forEach(b => b.classList.toggle('is-active', b === btn));
      void loadSources();
    };
  });
  document.querySelectorAll('#subs-activity [data-activity]').forEach(btn => {
    btn.onclick = () => {
      state.subActivity = btn.dataset.activity;
      state.subsPage = 1;
      document.querySelectorAll('#subs-activity [data-activity]').forEach(b => b.classList.toggle('is-active', b === btn));
      void loadSubs();
    };
  });
  document.querySelectorAll('#rel-mode-seg [data-dist-mode]').forEach(btn => {
    btn.onclick = () => {
      state.distMode = btn.dataset.distMode;
      syncDistModeUi();
    };
  });
  document.querySelectorAll('#mail-preview-tabs [data-purpose]').forEach(btn => {
    btn.onclick = () => void loadEmailPreview(btn.dataset.purpose);
  });

  // Search inputs
  $('users-search-btn').onclick = () => { state.usersPage = 1; void loadUsers(); };
  $('users-q').onkeydown = ev => { if (ev.key === 'Enter') { state.usersPage = 1; void loadUsers(); } };
  $('sources-search-btn').onclick = () => { state.sourcesPage = 1; void loadSources(); };
  $('sources-q').onkeydown = ev => { if (ev.key === 'Enter') { state.sourcesPage = 1; void loadSources(); } };
  $('subs-search-btn').onclick = () => { state.subsPage = 1; void loadSubs(); };
  $('subs-q').onkeydown = ev => { if (ev.key === 'Enter') { state.subsPage = 1; void loadSubs(); } };

  // Two-step inline logout
  let logoutArmed = false;
  let logoutTimer = null;
  function resetLogout() {
    logoutArmed = false;
    if (logoutTimer) { clearTimeout(logoutTimer); logoutTimer = null; }
    $('admin-logout').classList.remove('is-confirming');
    $('adm-logout-label').textContent = '退出';
  }
  $('admin-logout').onclick = async () => {
    if (!logoutArmed) {
      logoutArmed = true;
      $('admin-logout').classList.add('is-confirming');
      $('adm-logout-label').textContent = '确认退出';
      logoutTimer = setTimeout(resetLogout, 4000);
      return;
    }
    resetLogout();
    state.syncReqSeq += 1;
    stopSyncPolling();
    state.syncWasRunning = false;
    state.syncPollFailures = 0;
    state.tab = 'overview';
    await request('/api/auth/logout', {}, 'POST').catch(() => {});
    const hadAdminToken = Boolean(localStorage.getItem(STORAGE_TOKEN));
    localStorage.removeItem(STORAGE_TOKEN);
    if (!hadAdminToken) localStorage.removeItem(WEB_STORAGE_TOKEN);
    setMobileDrawer(false);
    $('admin-shell').hidden = true;
    $('admin-login-screen').hidden = false;
  };

  // Mount all custom selects (zero native <select>)
  mountSelect('users-role', [['all', '全部角色'], ['user', '普通用户'], ['admin', '管理员']], 'all', () => { state.usersPage = 1; void loadUsers(); });
  mountSelect('users-status', [['all', '全部状态'], ['enabled', '已启用'], ['disabled', '已停用']], 'all', () => { state.usersPage = 1; void loadUsers(); });
  mountSelect('users-auth-type', [['all', '全部凭据'], ['password', '已设密码'], ['oauth_only', '仅 OAuth'], ['no_password', '全部无密码']], 'all', () => { state.usersPage = 1; void loadUsers(); });
  mountSelect('users-oauth', [['all', '全部三方'], ['github', '已绑 GitHub'], ['linuxdo', '已绑 LINUX DO'], ['none', '未绑三方']], 'all', () => { state.usersPage = 1; void loadUsers(); });
  mountSelect('users-resource', [['all', '全部资源'], ['has_sources', '有发布来源'], ['has_subs', '有创建订阅']], 'all', () => { state.usersPage = 1; void loadUsers(); });
  mountSelect('users-sort', [['id_desc', '最新注册'], ['id_asc', '最早注册'], ['sources_desc', '发布来源最多'], ['subs_desc', '创建订阅最多']], 'id_desc', () => { state.usersPage = 1; void loadUsers(); });
  mountSelect('sources-status', [['all', '全部状态'], ['enabled', '正常上架'], ['disabled', '提供者下架'], ['takedown', '强下架']], 'all', () => { state.sourcesPage = 1; void loadSources(); });
  mountSelect('sources-kind', [['all', '全部类型'], ['url', '订阅链接'], ['list', '节点列表']], 'all', () => { state.sourcesPage = 1; void loadSources(); });
  mountSelect('sources-activity', [['all', '全部活跃度'], ['active7d', '7日活跃'], ['idle', '7日休眠']], 'all', () => { state.sourcesPage = 1; void loadSources(); });
  mountSelect('sources-sort', [['updated_desc', '最新更新'], ['subscribers_desc', '最多人使用'], ['active7d_desc', '7日最活跃'], ['nodes_desc', '节点最多'], ['availability_desc', '可用度最高']], 'updated_desc', () => { state.sourcesPage = 1; void loadSources(); });
  mountSelect('subs-profile', [['all', '全部规则'], ['official', '官方默认规则'], ['custom', '私人规则']], 'all', () => { state.subsPage = 1; void loadSubs(); });
  mountSelect('subs-sort', [['pulled_desc', '最近拉取'], ['updated_desc', '最新更新'], ['pulls7d_desc', '7日拉取最多'], ['nodes_desc', '节点最多'], ['sources_desc', '引用来源最多']], 'pulled_desc', () => { state.subsPage = 1; void loadSubs(); });
  mountSelect('smtp-security-select', [['ssl', 'SSL / TLS (465)'], ['starttls', 'STARTTLS (587)'], ['none', '不加密 (25)']], 'ssl');
  mountSelect('takedown-reason-select', [['invalid', '节点长期失效'], ['owner_request', '提供方要求下架'], ['abuse', '违规内容'], ['other', '其他原因']], 'invalid');
  mountSelect('sync-details-mode', [
    ['first', '首屏快速采样（推荐，低内存）'],
    ['all', '全量分页明细'],
    ['none', '仅拉取节点配置']
  ], 'first');
  mountSelect('wecom-notify-on', [
    ['always', '每次同步完成均通知'],
    ['changes_or_error', '仅节点变更或异常时通知'],
    ['error_only', '仅同步异常时通知']
  ], 'always');

  // Login flow
  async function enterShell() {
    $('admin-login-screen').hidden = true;
    $('admin-shell').hidden = false;
    await switchTab('overview');
  }

  $('admin-form').onsubmit = async ev => {
    ev.preventDefault();
    $('admin-error').textContent = '';
    const f = ev.target.elements;
    const btn = $('admin-login-btn');
    btn.disabled = true;
    try {
      const data = await request('/api/admin/login', { username: f.username.value.trim(), password: f.password.value });
      localStorage.setItem(STORAGE_TOKEN, data.token);
      ev.target.reset();
      await enterShell();
    } catch (err) {
      $('admin-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };

  if (getActiveToken()) {
    enterShell().catch(err => {
      if (err?.status === 401 || err?.status === 403) {
        if (localStorage.getItem(STORAGE_TOKEN)) {
          localStorage.removeItem(STORAGE_TOKEN);
        } else if (err?.status === 403) {
          $('admin-error').textContent = '当前前台登录账号无管理员权限，请使用管理员账号登录';
        }
        $('admin-shell').hidden = true;
        $('admin-login-screen').hidden = false;
      } else {
        $('admin-error').textContent = err?.message || '连接管理接口失败，请稍后重试';
        toast(err?.message || '连接管理接口失败', true);
      }
    });
  }
})();
