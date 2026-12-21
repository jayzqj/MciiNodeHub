import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { renderV2raySubscription } from '../src/export-v2ray.js';
import { fingerprint } from '../src/nodes.js';
import { officialProfile, renderProfile } from '../src/profiles.js';

const execFileAsync = promisify(execFile);

const DEFAULT_ORIGIN = 'https://proxy.mcii.cc';
const DEFAULT_OUT_DIR = resolve(fileURLToPath(new URL('../../sync-data', import.meta.url)));
const DEFAULT_SESSION_FILE = join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'com.mcii.nodehub', 'session.enc');
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const DETAIL_PAGE_SIZE = 50;
const MAX_DETAIL_PAGES = 1000;

function sleep(ms) {
  return ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();
}

export function normalizeOriginUrl(raw) {
  const value = String(raw || DEFAULT_ORIGIN).trim().replace(/\/+$/, '');
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('同步源站地址仅支持 http:// 或 https://');
  }
  return parsed.origin;
}

export function parseRetryAfterMs(header, fallbackMs) {
  if (!header) return fallbackMs;
  const trimmed = String(header).trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.min(30000, Math.max(500, Math.ceil(Number(trimmed) * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.min(30000, Math.max(500, dateMs - Date.now()));
  }
  return fallbackMs;
}

export function isValidCountryCode(code) {
  return typeof code === 'string' && /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'ZZ';
}

export async function decryptSessionEncWindows(sessionPath = DEFAULT_SESSION_FILE) {
  if (process.platform !== 'win32') {
    throw new Error('自动解密 session.enc 仅支持 Windows，请通过 --token 或 MCII_SYNC_TOKEN 传入凭证');
  }
  if (!existsSync(sessionPath)) {
    throw new Error(`未找到桌面端会话文件：${sessionPath}`);
  }
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$b = [System.IO.File]::ReadAllBytes($env:MCII_SESSION_PATH);',
    '$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    '[Console]::Write([System.Text.Encoding]::UTF8.GetString($p));'
  ].join(' ');
  const env = { ...process.env, MCII_SESSION_PATH: sessionPath };
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env,
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024
    }));
  } catch {
    ({ stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env,
      windowsHide: true,
      timeout: 15000,
      maxBuffer: 1024 * 1024
    }));
  }
  const token = String(stdout || '').trim();
  if (!token || /[\r\n]/.test(token)) {
    throw new Error('桌面端会话文件解密结果为空或格式异常');
  }
  return token;
}

export async function resolveSyncToken({ token = '', sessionFile = DEFAULT_SESSION_FILE } = {}) {
  const explicit = String(token || process.env.MCII_SYNC_TOKEN || '').trim();
  if (explicit) return explicit;
  return decryptSessionEncWindows(sessionFile);
}

export function createRateLimitedClient({
  baseUrl,
  token,
  minIntervalMs = 150,
  maxRetries = 4,
  timeoutMs = 30000,
  fetchImpl = globalThis.fetch
}) {
  const origin = normalizeOriginUrl(baseUrl);
  let nextSlotAt = 0;

  async function pace() {
    const now = Date.now();
    const wait = Math.max(0, nextSlotAt - now);
    nextSlotAt = Math.max(now, nextSlotAt) + minIntervalMs;
    if (wait > 0) await sleep(wait);
  }

  async function request(path, { accept = 'application/json' } = {}) {
    const targetUrl = path.startsWith('http://') || path.startsWith('https://') ? path : `${origin}${path}`;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await pace();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(targetUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: accept,
            'Accept-Encoding': 'gzip'
          },
          signal: controller.signal
        });
      } catch (err) {
        clearTimeout(timer);
        if (attempt >= maxRetries) throw err;
        await sleep(Math.min(15000, 800 * (2 ** attempt)));
        continue;
      }
      clearTimeout(timer);

      if (res.status === 429 || (res.status >= 500 && res.status <= 504)) {
        if (attempt >= maxRetries) {
          const text = await res.text().catch(() => '');
          const err = new Error(`HTTP ${res.status}: ${path}${text ? ` (${text.slice(0, 120)})` : ''}`);
          err.status = res.status;
          throw err;
        }
        const fallbackMs = Math.min(20000, 1000 * (2 ** attempt));
        const waitMs = res.status === 429
          ? parseRetryAfterMs(res.headers.get('retry-after'), fallbackMs)
          : fallbackMs;
        // 避免丢弃响应体造成连接泄漏
        await res.arrayBuffer().catch(() => {});
        await sleep(waitMs);
        continue;
      }

      return res;
    }
    throw new Error(`请求重试耗尽: ${path}`);
  }

  async function getJson(path, { allowStatuses = [] } = {}) {
    const res = await request(path);
    if (allowStatuses.includes(res.status)) {
      await res.arrayBuffer().catch(() => {});
      return { ok: false, status: res.status, headers: res.headers, data: null };
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      let message = `HTTP ${res.status}: ${path}`;
      try {
        const parsed = JSON.parse(errBody);
        if (parsed?.error) message = `HTTP ${res.status}: ${parsed.error}`;
      } catch {}
      const err = new Error(message);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    return { ok: true, status: res.status, headers: res.headers, data };
  }

  return { origin, getJson };
}

export async function runWithConcurrency(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(3, Number(concurrency) || 3));
  const results = new Array(items.length);
  let cursor = 0;
  let aborted = false;
  async function runner() {
    while (!aborted) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index], index);
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runner()));
  return results;
}

export async function fetchAllCatalogPages(client, queryParams, sort = 'updated') {
  const items = [];
  const uniqueIds = new Set();
  const seenCursors = new Set();
  let after = null;
  let totalReported = null;
  let endedCleanly = false;

  for (let page = 0; page < 5000; page++) {
    const params = new URLSearchParams({ ...queryParams, sort });
    if (after) params.set('after', after);
    const { data } = await client.getJson(`/api/catalog?${params.toString()}`);
    if (page === 0 && typeof data?.total === 'number') totalReported = data.total;
    const batch = Array.isArray(data?.items) ? data.items : [];
    if (after && batch.length === 0) {
      // 游标非空但提前返回空页，视为分页不完整
      endedCleanly = false;
      break;
    }
    for (const item of batch) {
      items.push(item);
      if (item?.id && UUID_RE.test(String(item.id))) uniqueIds.add(String(item.id).toLowerCase());
    }
    const next = data?.next || null;
    if (!next) {
      endedCleanly = true;
      break;
    }
    if (!batch.length || seenCursors.has(next)) {
      endedCleanly = false;
      break;
    }
    seenCursors.add(next);
    after = next;
  }

  const countComplete = totalReported === null || uniqueIds.size >= totalReported;
  return { items, totalReported, complete: Boolean(endedCleanly && countComplete) };
}

export function detectCatalogMetaDrift(cached, card) {
  if (!cached || !card) return false;
  const nextTitle = String(card.title || '未命名来源').trim().slice(0, 80) || '未命名来源';
  const nextProvider = String(card.provider || '').trim() || '社区提供者';
  const nextEnabled = card.enabled !== false;
  const nextPrivate = Boolean(card.is_private);
  const nextMaxUsers = Number.isInteger(Number(card.max_users)) && Number(card.max_users) > 0 ? Number(card.max_users) : null;
  const nextPassed = Number(card.provider_passed || 0);
  const nextTotal = Number(card.provider_total || 0);
  const hasAvailScore = card.hasRealScore === true && Number.isInteger(card.score);
  const nextScore = hasAvailScore ? card.score : (cached.rankScore ?? null);

  return (
    cached.title !== nextTitle ||
    cached.provider !== nextProvider ||
    Boolean(cached.enabled) !== nextEnabled ||
    Boolean(cached.isPrivate) !== nextPrivate ||
    (cached.maxUsers ?? null) !== nextMaxUsers ||
    Number(cached.providerPassed || 0) !== nextPassed ||
    Number(cached.providerTotal || 0) !== nextTotal ||
    (cached.rankScore ?? null) !== nextScore
  );
}

export function mergeAvailabilityScores(catalogMap, availItems) {
  let merged = 0;
  for (const item of Array.isArray(availItems) ? availItems : []) {
    if (!item?.id || !catalogMap.has(item.id)) continue;
    if (!Number.isInteger(item.score)) continue;
    const current = catalogMap.get(item.id);
    current.score = item.score;
    current.hasRealScore = true;
    merged++;
  }
  return merged;
}

function mergeCatalogSource(map, card, flag) {
  if (!card?.id || !UUID_RE.test(card.id)) return;
  const existing = map.get(card.id);
  const next = {
    ...(existing || {}),
    ...card,
    isMine: Boolean(existing?.isMine || flag === 'mine'),
    sharedWithMe: Boolean(existing?.sharedWithMe || card.shared_with_me || flag === 'exclusive'),
    inPublicCatalog: Boolean(existing?.inPublicCatalog || flag === 'public')
  };
  if (existing && Number(existing.version || 0) > Number(card.version || 0)) {
    next.version = existing.version;
  }
  map.set(card.id, next);
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  renameSync(tmpPath, filePath);
}

function sanitizeSourceCachePath(sourcesDir, id, version) {
  if (!UUID_RE.test(String(id || ''))) throw new Error('无效来源 UUID');
  const ver = Number(version);
  if (!Number.isInteger(ver) || ver < 1) throw new Error('无效来源版本');
  return join(sourcesDir, `${id.toLowerCase()}-v${ver}.json`);
}

function mergeDetailsIntoSource(target, detailData) {
  if (!detailData || typeof detailData !== 'object') return;
  if (Array.isArray(detailData.nodes)) {
    for (const entry of detailData.nodes) {
      if (!entry?.id) continue;
      if (entry.provider && typeof entry.provider === 'object') {
        target.providerNodes[entry.id] = entry.provider;
      }
      if (entry.exitRegion && typeof entry.exitRegion === 'object') {
        target.exitRegions[entry.id] = entry.exitRegion;
      }
      if (entry.usage && typeof entry.usage === 'object') {
        target.nodeUsage[entry.id] = entry.usage;
      }
    }
  }
  if (Array.isArray(detailData.regions) && detailData.regions.length) {
    target.regions = detailData.regions;
  }
  if (detailData.latestReport) target.latestReport = detailData.latestReport;
  if (detailData.providerRetest) target.providerRetest = detailData.providerRetest;
}

const SUPPORTED_PROTOCOLS = new Set(['ss', 'ssr', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'wireguard', 'socks5', 'http', 'snell', 'ssh', 'mieru', 'anytls', 'masque', 'openvpn']);
const PROHIBITED_KEY_RE = /(^|[-_])(?:path|file|script|provider|providers|command)(?:$|[-_])/i;

function isSafeConfigFast(cfg, depth = 0) {
  if (depth > 12) return false;
  if (Array.isArray(cfg)) {
    for (const item of cfg) {
      if (!isSafeConfigFast(item, depth + 1)) return false;
    }
    return true;
  }
  if (cfg && typeof cfg === 'object') {
    for (const [k, v] of Object.entries(cfg)) {
      if ((PROHIBITED_KEY_RE.test(k) && !(k === 'path' && depth <= 2)) || k === '__proto__' || k === 'constructor' || k === 'prototype' || k === 'interface-name' || k === 'routing-mark') {
        return false;
      }
      if (!isSafeConfigFast(v, depth + 1)) return false;
    }
  }
  return true;
}

function sanitizeWellFormed(value) {
  const str = String(value ?? '');
  return typeof str.toWellFormed === 'function' ? str.toWellFormed() : str;
}

function normalizeNodeConfigFast(item) {
  const cfg = item?.config ?? item;
  if (!cfg || typeof cfg !== 'object') return null;
  if (!SUPPORTED_PROTOCOLS.has(cfg.type) || typeof cfg.server !== 'string' || !cfg.server.trim() || cfg['dialer-proxy']) {
    return null;
  }
  const port = Number(cfg.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (!isSafeConfigFast(cfg)) return null;
  const server = cfg.server.trim().replace(/^\[(.*)\]$/, '$1');
  const rawName = String(cfg.name || server).trim().slice(0, 200) || server;
  const safeName = sanitizeWellFormed(rawName);
  const cleanCfg = (server === cfg.server && port === cfg.port && safeName === cfg.name)
    ? cfg
    : { ...cfg, server, port, name: safeName };
  const id = (typeof item?.id === 'string' && /^[a-f0-9]{64}$/.test(item.id) && server === cfg.server && port === cfg.port)
    ? item.id
    : fingerprint(cleanCfg);
  return { id, config: cleanCfg };
}

export function writeSnapshotStreaming(filePath, headerObj, sources) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const fd = openSync(tmpPath, 'w');
  try {
    writeSync(fd, `{"schemaVersion":${JSON.stringify(headerObj.schemaVersion)},"origin":${JSON.stringify(headerObj.origin)},"syncedAt":${JSON.stringify(headerObj.syncedAt)},"account":${JSON.stringify(headerObj.account)},"sources":[`);
    for (let i = 0; i < sources.length; i++) {
      if (i > 0) writeSync(fd, ',');
      writeSync(fd, JSON.stringify(sources[i]));
    }
    writeSync(fd, `],"ruleProfilesComplete":${JSON.stringify(headerObj.ruleProfilesComplete !== false)},"subscriptionsComplete":${JSON.stringify(headerObj.subscriptionsComplete !== false)},"ruleProfiles":${JSON.stringify(headerObj.ruleProfiles)},"subscriptions":${JSON.stringify(headerObj.subscriptions)}}`);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

export function buildExportArtifacts(sources) {
  const uniqueMap = new Map();
  const protocolCounts = new Map();
  const countryCounts = new Map();
  let nodesTotal = 0;
  let nodesWithExitCountry = 0;
  let nodesWithIpQuality = 0;

  for (const src of sources) {
    if (src.syncStatus !== 'synced' || !Array.isArray(src.nodes)) continue;
    const exitRegions = src.exitRegions || {};
    for (const item of src.nodes) {
      const cfg = item?.config ?? item;
      if (!cfg || typeof cfg !== 'object') continue;
      nodesTotal++;
      const normalized = normalizeNodeConfigFast(item);
      if (!normalized) continue;
      const { id, config: cleanCfg } = normalized;
      const exitInfo = exitRegions[id] || exitRegions[item?.id] || null;
      const rawCountry = typeof exitInfo?.country === 'string' ? exitInfo.country.trim().toUpperCase() : null;
      const exitCountry = isValidCountryCode(rawCountry) ? rawCountry : null;
      const hasQuality = Boolean(exitInfo?.quality && typeof exitInfo.quality === 'object');

      const prev = uniqueMap.get(id);
      if (!prev) {
        uniqueMap.set(id, { id, config: cleanCfg, exitCountry, hasQuality });
      } else {
        if (!prev.exitCountry && exitCountry) prev.exitCountry = exitCountry;
        if (!prev.hasQuality && hasQuality) prev.hasQuality = true;
      }
    }
  }

  const uniqueNodes = [];
  for (const entry of uniqueMap.values()) {
    uniqueNodes.push({ id: entry.id, config: entry.config, exitCountry: entry.exitCountry });
    const proto = String(entry.config?.type || 'unknown').toLowerCase();
    protocolCounts.set(proto, (protocolCounts.get(proto) || 0) + 1);
    if (entry.exitCountry) {
      nodesWithExitCountry++;
      countryCounts.set(entry.exitCountry, (countryCounts.get(entry.exitCountry) || 0) + 1);
    }
    if (entry.hasQuality) nodesWithIpQuality++;
  }

  const clashYaml = uniqueNodes.length
    ? renderProfile(uniqueNodes, officialProfile)
    : 'proxies: []\nproxy-groups: []\nrules:\n  - MATCH,DIRECT\n';
  const v2ray = renderV2raySubscription(uniqueNodes);

  const sortMapDesc = map => Object.fromEntries([...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));

  return {
    uniqueNodes,
    clashYaml,
    v2rayBody: v2ray.body,
    v2raySkipped: v2ray.skipped,
    stats: {
      nodesTotal,
      nodesUnique: uniqueNodes.length,
      nodesWithExitCountry,
      nodesWithIpQuality,
      countryCount: countryCounts.size,
      protocols: sortMapDesc(protocolCounts),
      countries: sortMapDesc(countryCounts)
    }
  };
}

export function buildSyncSummary({ origin, syncedAt, sources, exportResult, ruleProfilesCount, subscriptionsCount }) {
  const skippedSources = [];
  const failedSources = [];
  let sourcesSynced = 0;
  let sourcesSkippedFull = 0;
  let sourcesSkippedGone = 0;
  let sourcesFailed = 0;
  let sourcesPublic = 0;
  let sourcesPrivate = 0;
  let sourcesMine = 0;

  for (const src of sources) {
    if (src.isPrivate) sourcesPrivate++;
    else sourcesPublic++;
    if (src.isMine) sourcesMine++;

    if (src.syncStatus === 'synced') sourcesSynced++;
    else if (src.syncStatus === 'skipped_full') {
      sourcesSkippedFull++;
      skippedSources.push({ id: src.id, title: src.title, status: src.syncStatus, note: src.syncNote || 'max_users_reached' });
    } else if (src.syncStatus === 'skipped_gone') {
      sourcesSkippedGone++;
      skippedSources.push({ id: src.id, title: src.title, status: src.syncStatus, note: src.syncNote || 'not_found' });
    } else {
      sourcesFailed++;
      failedSources.push({ id: src.id, title: src.title, status: src.syncStatus, note: src.syncNote || 'error' });
    }
  }

  return {
    schemaVersion: 1,
    origin,
    syncedAt,
    sourcesTotal: sources.length,
    sourcesSynced,
    sourcesSkippedFull,
    sourcesSkippedGone,
    sourcesFailed,
    sourcesPublic,
    sourcesPrivate,
    sourcesMine,
    nodesTotal: exportResult.stats.nodesTotal,
    nodesUnique: exportResult.stats.nodesUnique,
    nodesWithExitCountry: exportResult.stats.nodesWithExitCountry,
    nodesWithIpQuality: exportResult.stats.nodesWithIpQuality,
    v2raySkipped: exportResult.v2raySkipped,
    countryCount: exportResult.stats.countryCount,
    protocols: exportResult.stats.protocols,
    countries: exportResult.stats.countries,
    ruleProfilesCount,
    subscriptionsCount,
    skippedSources,
    failedSources
  };
}

function parseCliArgs(argv) {
  const opts = {
    origin: process.env.MCII_SYNC_ORIGIN || DEFAULT_ORIGIN,
    outDir: process.env.MCII_SYNC_OUT_DIR || DEFAULT_OUT_DIR,
    token: '',
    sessionFile: DEFAULT_SESSION_FILE,
    concurrency: 3,
    intervalMs: 100,
    detailsMode: 'first',
    maxDetailPages: MAX_DETAIL_PAGES,
    bundleExport: true,
    force: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') opts.force = true;
    else if (arg === '--no-bundle-export') opts.bundleExport = false;
    else if (arg === '--skip-details') opts.detailsMode = 'none';
    else if (arg === '--details-mode' && argv[i + 1]) opts.detailsMode = argv[++i];
    else if (arg.startsWith('--details-mode=')) opts.detailsMode = arg.slice('--details-mode='.length);
    else if (arg === '--origin' && argv[i + 1]) opts.origin = argv[++i];
    else if (arg.startsWith('--origin=')) opts.origin = arg.slice('--origin='.length);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else if (arg.startsWith('--out-dir=')) opts.outDir = resolve(arg.slice('--out-dir='.length));
    else if (arg === '--token' && argv[i + 1]) opts.token = argv[++i];
    else if (arg.startsWith('--token=')) opts.token = arg.slice('--token='.length);
    else if (arg === '--session-file' && argv[i + 1]) opts.sessionFile = resolve(argv[++i]);
    else if (arg.startsWith('--session-file=')) opts.sessionFile = resolve(arg.slice('--session-file='.length));
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Number(argv[++i]);
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.slice('--concurrency='.length));
    else if (arg === '--interval-ms' && argv[i + 1]) opts.intervalMs = Number(argv[++i]);
    else if (arg.startsWith('--interval-ms=')) opts.intervalMs = Number(arg.slice('--interval-ms='.length));
    else if (arg === '--max-detail-pages' && argv[i + 1]) opts.maxDetailPages = Number(argv[++i]);
    else if (arg.startsWith('--max-detail-pages=')) opts.maxDetailPages = Number(arg.slice('--max-detail-pages='.length));
  }
  if (!['all', 'first', 'none'].includes(opts.detailsMode)) {
    throw new Error('--details-mode 仅支持 all、first 或 none');
  }
  opts.concurrency = Math.max(1, Math.min(3, Number.isFinite(opts.concurrency) ? Math.floor(opts.concurrency) : 3));
  opts.intervalMs = Math.max(0, Math.min(5000, Number.isFinite(opts.intervalMs) ? Math.floor(opts.intervalMs) : 100));
  opts.maxDetailPages = Math.max(1, Math.min(MAX_DETAIL_PAGES, Number.isFinite(opts.maxDetailPages) ? Math.floor(opts.maxDetailPages) : MAX_DETAIL_PAGES));
  return opts;
}

export async function syncOfficialNodes({
  origin = DEFAULT_ORIGIN,
  outDir = DEFAULT_OUT_DIR,
  token = '',
  sessionFile = DEFAULT_SESSION_FILE,
  concurrency = 3,
  intervalMs = 100,
  detailsMode = 'first',
  maxDetailPages = MAX_DETAIL_PAGES,
  bundleExport = true,
  force = false,
  fetchImpl = globalThis.fetch,
  logger = console
} = {}) {
  const sourcesDir = join(outDir, 'sources');
  mkdirSync(sourcesDir, { recursive: true });

  const resolvedToken = await resolveSyncToken({ token, sessionFile });
  const client = createRateLimitedClient({
    baseUrl: origin,
    token: resolvedToken,
    minIntervalMs: intervalMs,
    fetchImpl
  });

  const meRes = await client.getJson('/api/me');
  const me = meRes.data;
  logger.log?.(`[AUTH] 登录态有效（账号 ID: ${me?.id ?? 'unknown'}，站点: ${client.origin}）`);

  const [pubCatalog, exclCatalog, mineCatalog] = await Promise.all([
    fetchAllCatalogPages(client, { mine: '0' }),
    fetchAllCatalogPages(client, { exclusive: '1' }),
    fetchAllCatalogPages(client, { mine: '1' })
  ]);

  const catalogMap = new Map();
  for (const item of pubCatalog.items) mergeCatalogSource(catalogMap, item, 'public');
  for (const item of exclCatalog.items) mergeCatalogSource(catalogMap, item, 'exclusive');
  for (const item of mineCatalog.items) mergeCatalogSource(catalogMap, item, 'mine');

  // sort=updated 下服务端固定返回 score=0；补拉一次 sort=availability 合并真实可用性评分
  try {
    const availCatalog = await fetchAllCatalogPages(client, { mine: '0' }, 'availability');
    const mergedScores = mergeAvailabilityScores(catalogMap, availCatalog.items);
    logger.log?.(`[CATALOG] 已合并可用性真实评分 ${mergedScores}/${catalogMap.size} 个来源`);
  } catch (err) {
    logger.warn?.(`[WARN] 拉取 availability 评分失败（将回退公式评分）: ${err?.message || err}`);
  }

  const catalogList = [...catalogMap.values()];
  logger.log?.(`[CATALOG] 公开=${pubCatalog.items.length}，私密/本人=${exclCatalog.items.length}，我的=${mineCatalog.items.length}，去重后共 ${catalogList.length} 个来源`);

  let cachedHits = 0;
  let processed = 0;
  let sourcesSynced = 0;
  let sourcesSkippedFull = 0;
  let sourcesSkippedGone = 0;
  let sourcesFailed = 0;
  const changedSourceFiles = [];
  const keepFullInMemory = Boolean(bundleExport);
  const syncedSources = keepFullInMemory ? [] : null;

  await runWithConcurrency(catalogList, concurrency, async card => {
    const cacheFile = sanitizeSourceCachePath(sourcesDir, card.id, card.version);
    if (!force && existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
        const detailsSatisfied = detailsMode !== 'all' || cached.detailsComplete !== false;
        if (cached && cached.id === card.id && Number(cached.version) === Number(card.version) && cached.syncStatus === 'synced' && detailsSatisfied) {
          const drifted = detectCatalogMetaDrift(cached, card);
          const mergedCached = drifted ? {
            ...cached,
            title: String(card.title || '未命名来源').trim().slice(0, 80) || '未命名来源',
            provider: String(card.provider || '').trim() || '社区提供者',
            enabled: card.enabled !== false,
            isPrivate: Boolean(card.is_private),
            maxUsers: Number.isInteger(Number(card.max_users)) && Number(card.max_users) > 0 ? Number(card.max_users) : null,
            providerPassed: Number(card.provider_passed || 0),
            providerTotal: Number(card.provider_total || 0),
            updatedAt: card.updated_at || cached.updatedAt,
            rankScore: (card.hasRealScore === true && Number.isInteger(card.score)) ? card.score : (cached.rankScore ?? null),
            rankVersion: (card.hasRealScore === true && Number.isInteger(card.score)) ? Number(card.version) : (cached.rankVersion ?? null),
            isMine: Boolean(card.isMine || cached.isMine),
            sharedWithMe: Boolean(card.sharedWithMe || cached.sharedWithMe),
            inPublicCatalog: Boolean(card.inPublicCatalog || cached.inPublicCatalog),
            activeUsers: Number(card.active_users ?? cached.activeUsers ?? 0)
          } : cached;
          if (drifted) {
            writeJsonAtomic(cacheFile, mergedCached);
            changedSourceFiles.push(cacheFile);
          } else {
            cachedHits++;
          }
          sourcesSynced++;
          processed++;
          if (processed % 50 === 0 || processed === catalogList.length) {
            logger.log?.(`  来源进度: ${processed}/${catalogList.length}（缓存命中 ${cachedHits}）`);
          }
          if (keepFullInMemory) {
            syncedSources.push({
              ...mergedCached,
              isMine: Boolean(card.isMine || mergedCached.isMine),
              sharedWithMe: Boolean(card.sharedWithMe || mergedCached.sharedWithMe),
              inPublicCatalog: Boolean(card.inPublicCatalog || mergedCached.inPublicCatalog),
              activeUsers: Number(card.active_users ?? mergedCached.activeUsers ?? 0)
            });
          }
          return;
        }
      } catch {}
    }

    const record = {
      id: card.id,
      ownerId: card.owner_id != null ? Number(card.owner_id) : null,
      provider: String(card.provider || '').trim() || '社区提供者',
      title: String(card.title || '未命名来源').trim().slice(0, 80) || '未命名来源',
      kind: card.kind === 'url' ? 'url' : 'list',
      upstreamUrl: null,
      version: Math.max(1, Number(card.version || 1)),
      enabled: card.enabled !== false,
      isPrivate: Boolean(card.is_private),
      sharedWithMe: Boolean(card.sharedWithMe),
      isMine: Boolean(card.isMine),
      inPublicCatalog: Boolean(card.inPublicCatalog),
      maxUsers: Number.isInteger(Number(card.max_users)) && Number(card.max_users) > 0 ? Number(card.max_users) : null,
      quota: card.quota ?? null,
      filterKeywords: null,
      createdAt: card.created_at || card.updated_at || new Date().toISOString(),
      updatedAt: card.updated_at || new Date().toISOString(),
      fetchedAt: card.fetched_at || card.updated_at || new Date().toISOString(),
      providerPassed: Number(card.provider_passed || 0),
      providerTotal: Number(card.provider_total || 0),
      providerTestedAt: card.provider_tested_at || card.updated_at || new Date().toISOString(),
      providerCountry: 'CN',
      providerVersion: Number(card.provider_version || card.version || 1),
      providerNodes: {},
      exitRegions: {},
      nodeUsage: {},
      exitCountries: [],
      regions: [],
      latestReport: null,
      providerRetest: null,
      activeUsers: Number(card.active_users || 0),
      rankScore: (card.hasRealScore === true && Number.isInteger(card.score)) ? card.score : null,
      rankVersion: (card.hasRealScore === true && Number.isInteger(card.score)) ? Number(card.version || 1) : null,
      nodes: [],
      syncStatus: 'failed',
      syncNote: null
    };

    try {
      if (record.isMine) {
        const editRes = await client.getJson(`/api/sources/${card.id}/edit`, { allowStatuses: [403, 404] });
        if (editRes.ok && editRes.data) {
          record.upstreamUrl = editRes.data.upstreamUrl || null;
          record.filterKeywords = Array.isArray(editRes.data.filterKeywords) ? editRes.data.filterKeywords : null;
          if (editRes.data.providerNodes && typeof editRes.data.providerNodes === 'object') {
            record.providerNodes = editRes.data.providerNodes;
          }
          if (editRes.data.exitRegions && typeof editRes.data.exitRegions === 'object') {
            record.exitRegions = editRes.data.exitRegions;
          }
          if (editRes.data.kind === 'url' && record.upstreamUrl) record.kind = 'url';
          else record.kind = 'list';
        }
      }

      const nodesRes = await client.getJson(`/api/sources/${card.id}/nodes`, { allowStatuses: [403, 404] });
      if (!nodesRes.ok) {
        if (nodesRes.status === 403) {
          record.syncStatus = 'skipped_full';
          record.syncNote = 'max_users_reached';
          sourcesSkippedFull++;
        } else {
          record.syncStatus = 'skipped_gone';
          record.syncNote = `http_${nodesRes.status}`;
          sourcesSkippedGone++;
        }
        if (keepFullInMemory) syncedSources.push(record);
        processed++;
        if (processed % 50 === 0 || processed === catalogList.length) {
          logger.log?.(`  来源进度: ${processed}/${catalogList.length}（缓存命中 ${cachedHits}）`);
        }
        return;
      }

      const fetchedAtHeader = nodesRes.headers.get('x-fetched-at');
      if (fetchedAtHeader) record.fetchedAt = fetchedAtHeader;
      const versionHeader = Number(nodesRes.headers.get('x-source-version'));
      if (Number.isInteger(versionHeader) && versionHeader >= 1) record.version = versionHeader;
      record.nodes = Array.isArray(nodesRes.data) ? nodesRes.data : [];

      if (detailsMode !== 'none' && record.nodes.length > 0) {
        const expectedTotal = Math.max(record.nodes.length, Number(card.node_count || 0));
        const neededPages = Math.max(1, Math.ceil(expectedTotal / DETAIL_PAGE_SIZE));
        const totalPages = detailsMode === 'first'
          ? 1
          : Math.min(maxDetailPages, neededPages);
        let versionChanged = false;
        let fetchedPages = 0;
        for (let page = 0; page < totalPages; page++) {
          const detRes = await client.getJson(`/api/sources/${card.id}/details?version=${record.version}&page=${page}`, {
            allowStatuses: [403, 404, 409]
          });
          if (!detRes.ok) {
            if (detRes.status === 409) versionChanged = true;
            break;
          }
          fetchedPages++;
          mergeDetailsIntoSource(record, detRes.data);
          const countNow = Number(detRes.data?.filteredNodeCount ?? detRes.data?.node_count ?? expectedTotal);
          if ((page + 1) * DETAIL_PAGE_SIZE >= countNow) break;
        }
        record.detailsComplete = !versionChanged && (fetchedPages >= neededPages);
        if (versionChanged) record.syncNote = 'details_version_changed';
      } else {
        record.detailsComplete = record.nodes.length === 0;
      }

      const exitSet = new Set();
      for (const val of Object.values(record.exitRegions)) {
        const cc = typeof val?.country === 'string' ? val.country.trim().toUpperCase() : '';
        if (isValidCountryCode(cc)) exitSet.add(cc);
      }
      record.exitCountries = [...exitSet].sort();
      record.syncStatus = 'synced';
      const finalCacheFile = sanitizeSourceCachePath(sourcesDir, card.id, record.version);
      writeJsonAtomic(finalCacheFile, record);
      changedSourceFiles.push(finalCacheFile);
      sourcesSynced++;
    } catch (err) {
      if (Number(err?.status) === 401 || /\bHTTP\s+401\b/i.test(String(err?.message || ''))) {
        throw err;
      }
      record.syncStatus = 'failed';
      record.syncNote = String(err?.status ? `http_${err.status}` : (err?.message || 'error')).slice(0, 160);
      sourcesFailed++;
    }

    if (keepFullInMemory) syncedSources.push(record);
    processed++;
    if (processed % 50 === 0 || processed === catalogList.length) {
      logger.log?.(`  来源进度: ${processed}/${catalogList.length}（缓存命中 ${cachedHits}）`);
    }
  });

  // 拉取个人规则与订阅（剔除官方站订阅 token/URL 等敏感字段；若单条详情失败则保留既有配置避免降级）
  const userConfigsPath = join(outDir, 'user-configs.json');
  let prevUserConfigs = null;
  if (existsSync(userConfigsPath)) {
    try {
      prevUserConfigs = JSON.parse(readFileSync(userConfigsPath, 'utf8'));
    } catch {}
  }

  let ruleProfiles = [];
  let ruleProfilesComplete = true;
  try {
    const rpList = await client.getJson('/api/rule-profiles');
    for (const item of Array.isArray(rpList.data?.items) ? rpList.data.items : []) {
      if (!item || Number(item.id) === 0) continue;
      const detail = await client.getJson(`/api/rule-profiles/${item.id}`);
      if (detail.data) ruleProfiles.push(detail.data);
      else ruleProfilesComplete = false;
    }
  } catch (err) {
    if (Number(err?.status) === 401 || /\bHTTP\s+401\b/i.test(String(err?.message || ''))) {
      throw err;
    }
    ruleProfilesComplete = false;
    logger.warn?.(`[WARN] 拉取规则配置失败: ${err?.message || err}`);
  }
  if (!ruleProfilesComplete && Array.isArray(prevUserConfigs?.ruleProfiles)) {
    ruleProfiles = prevUserConfigs.ruleProfiles;
  }

  let subscriptions = [];
  let subscriptionsComplete = true;
  try {
    const subList = await client.getJson('/api/subscriptions');
    for (const item of Array.isArray(subList.data?.items) ? subList.data.items : []) {
      if (!item?.id || !UUID_RE.test(item.id)) continue;
      let selection = null;
      const selRes = await client.getJson(`/api/subscriptions/${item.id}/selection`, { allowStatuses: [404] });
      if (selRes.ok) selection = selRes.data;
      subscriptions.push({
        id: item.id,
        title: item.title,
        updatedAt: item.updatedAt || item.updated_at || null,
        lastPulledAt: item.lastPulledAt || item.last_pulled_at || null,
        profileId: item.profileId ?? item.profile_id ?? 0,
        sourceIds: item.sourceIds || item.source_ids || [],
        followedSourceIds: item.followedSourceIds || item.followed_source_ids || [],
        selection
      });
    }
  } catch (err) {
    if (Number(err?.status) === 401 || /\bHTTP\s+401\b/i.test(String(err?.message || ''))) {
      throw err;
    }
    subscriptionsComplete = false;
    logger.warn?.(`[WARN] 拉取订阅列表失败: ${err?.message || err}`);
  }
  if (!subscriptionsComplete && Array.isArray(prevUserConfigs?.subscriptions)) {
    subscriptions = prevUserConfigs.subscriptions;
  }

  const syncedAt = new Date().toISOString();
  const userConfigs = {
    schemaVersion: 1,
    origin: client.origin,
    syncedAt,
    account: {
      id: me?.id ?? null,
      username: me?.username ?? null,
      displayName: me?.display_name ?? null,
      isAdmin: Boolean(me?.is_admin)
    },
    ruleProfilesComplete,
    subscriptionsComplete,
    ruleProfiles,
    subscriptions
  };
  writeJsonAtomic(userConfigsPath, userConfigs);

  const catalogComplete = Boolean(
    sourcesFailed === 0 &&
    pubCatalog.complete &&
    exclCatalog.complete &&
    mineCatalog.complete
  );
  const activeCatalogPath = join(outDir, 'active-catalog.json');
  writeJsonAtomic(activeCatalogPath, {
    schemaVersion: 1,
    origin: client.origin,
    syncedAt,
    catalogComplete,
    activeIds: catalogList.map(c => String(c.id).toLowerCase()).sort(),
    enabledIds: catalogList.filter(c => c.enabled !== false).map(c => String(c.id).toLowerCase()).sort()
  });

  if (!bundleExport) {
    const lightSummary = {
      schemaVersion: 1,
      origin: client.origin,
      syncedAt,
      sourcesTotal: catalogList.length,
      sourcesSynced,
      sourcesChanged: changedSourceFiles.length,
      sourcesCached: cachedHits,
      sourcesSkippedFull,
      sourcesSkippedGone,
      sourcesFailed,
      catalogComplete,
      ruleProfilesCount: ruleProfiles.length,
      subscriptionsCount: subscriptions.length
    };
    writeJsonAtomic(join(outDir, 'sync-summary.json'), lightSummary);
    logger.log?.(`[DONE] 增量同步完成（--no-bundle-export）：总计 ${catalogList.length}，成功 ${sourcesSynced}，新增/变更 ${changedSourceFiles.length}，缓存命中 ${cachedHits}，满员跳过 ${sourcesSkippedFull}，失效跳过 ${sourcesSkippedGone}，失败 ${sourcesFailed}`);
    return {
      origin: client.origin,
      syncedAt,
      outDir,
      sourcesDir,
      userConfigsPath,
      activeCatalogPath,
      catalogComplete,
      changedSourceFiles,
      summary: lightSummary
    };
  }

  logger.log?.(`[EXPORT] 正在去重并生成导出文件...`);
  const exportResult = buildExportArtifacts(syncedSources);
  const summary = buildSyncSummary({
    origin: client.origin,
    syncedAt,
    sources: syncedSources,
    exportResult,
    ruleProfilesCount: ruleProfiles.length,
    subscriptionsCount: subscriptions.length
  });

  const snapshotPath = join(outDir, 'snapshot.json');
  const clashPath = join(outDir, 'all-nodes-clash.yaml');
  const v2rayPath = join(outDir, 'all-nodes-v2ray.txt');
  const summaryPath = join(outDir, 'sync-summary.json');

  writeSnapshotStreaming(snapshotPath, userConfigs, syncedSources);
  writeFileSync(`${clashPath}.${process.pid}.tmp`, exportResult.clashYaml, 'utf8');
  renameSync(`${clashPath}.${process.pid}.tmp`, clashPath);
  writeFileSync(`${v2rayPath}.${process.pid}.tmp`, exportResult.v2rayBody);
  renameSync(`${v2rayPath}.${process.pid}.tmp`, v2rayPath);
  writeJsonAtomic(summaryPath, summary);

  logger.log?.(`[DONE] 同步完成 -> ${outDir}`);
  logger.log?.(`  来源: 总计 ${summary.sourcesTotal}，成功 ${summary.sourcesSynced}（新增/变更 ${changedSourceFiles.length}），满员跳过 ${summary.sourcesSkippedFull}，失效跳过 ${summary.sourcesSkippedGone}，失败 ${summary.sourcesFailed}`);
  logger.log?.(`  节点: 原始累计 ${summary.nodesTotal}，去重唯一 ${summary.nodesUnique}，含出口地区 ${summary.nodesWithExitCountry}，国家数 ${summary.countryCount}`);
  logger.log?.(`  规则: ${summary.ruleProfilesCount}，订阅组合: ${summary.subscriptionsCount}`);
  return {
    origin: client.origin,
    syncedAt,
    outDir,
    sourcesDir,
    userConfigsPath,
    activeCatalogPath,
    catalogComplete,
    changedSourceFiles,
    summary
  };
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  await syncOfficialNodes(opts);
}

const isMain = process.argv[1] && (
  import.meta.url === pathToFileURL(process.argv[1]).href ||
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
);
if (isMain) {
  runCli().catch(err => {
    console.error('同步失败:', err?.message || err);
    process.exit(1);
  });
}
