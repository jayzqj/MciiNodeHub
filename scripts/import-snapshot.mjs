import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { createClient } from 'redis';
import { parseDataKey, PURPOSES, sealBuffer, sealText } from '../src/crypto.js';
import { cleanQuota, fingerprint } from '../src/nodes.js';
import { migrateLegacyProfile, validateProfile } from '../src/profiles.js';

const SUPPORTED_PROTOCOLS = new Set(['ss', 'ssr', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'wireguard', 'socks5', 'http', 'snell', 'ssh', 'mieru', 'anytls', 'masque', 'openvpn']);
const PROHIBITED_KEY_RE = /(^|[-_])(?:path|file|script|provider|providers|command)(?:$|[-_])/i;

function isSafeNodeValue(value, depth = 0) {
  if (depth > 12) return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (!isSafeNodeValue(item, depth + 1)) return false;
    }
    return true;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if ((PROHIBITED_KEY_RE.test(key) && !(key === 'path' && depth <= 2)) || key === '__proto__' || key === 'constructor' || key === 'prototype' || key === 'interface-name' || key === 'routing-mark') {
        return false;
      }
      if (!isSafeNodeValue(item, depth + 1)) return false;
    }
  }
  return true;
}

function normalizeConfigArrayFast(rawConfigs) {
  const unique = new Map();
  for (const entry of rawConfigs) {
    if (!entry || !SUPPORTED_PROTOCOLS.has(entry.type) || typeof entry.server !== 'string' || !entry.server.trim() || entry['dialer-proxy']) continue;
    const port = Number(entry.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!isSafeNodeValue(entry)) continue;
    const server = entry.server.trim().replace(/^\[(.*)\]$/, '$1');
    const rawName = String(entry.name || server).trim().slice(0, 200) || server;
    const safeName = typeof rawName.toWellFormed === 'function' ? rawName.toWellFormed() : rawName;
    const config = { ...entry, server, port, name: safeName };
    const id = fingerprint(config);
    if (!unique.has(id)) unique.set(id, { id, config });
  }
  return [...unique.values()];
}

const zip = promisify(gzip);
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const VALID_OUTCOMES = new Set(['pass', 'fail', 'timeout']);

export const MAX_SUMMARY_SOURCES = 30;
export const MAX_SUMMARY_NODES = 2000;
export const DEFAULT_BATCH_SIZE = 25;
export const DEFAULT_SUMMARY_TITLE = '默认高分优选汇总';

export function parseEnvFile(path) {
  if (!path || !existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function deterministicUuid(seed) {
  const hex = createHash('sha256').update(String(seed)).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    '4' + hex.slice(13, 16),
    ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0') + hex.slice(18, 20),
    hex.slice(20, 32)
  ].join('-');
}

export function normalizeProviderUsername(ownerId, displayName, usedSet = null) {
  const hasId = ownerId !== null && ownerId !== undefined && Number.isFinite(Number(ownerId)) && Number(ownerId) > 0;
  const base = hasId
    ? `sync_p_${Math.floor(Number(ownerId))}`
    : `sync_p_${createHash('sha256').update(String(displayName || 'provider')).digest('hex').slice(0, 12)}`;
  let candidate = base.slice(0, 32);
  if (usedSet) {
    let i = 2;
    while (usedSet.has(candidate)) {
      const suffix = `_${i++}`;
      candidate = base.slice(0, Math.max(1, 32 - suffix.length)) + suffix;
    }
    usedSet.add(candidate);
  }
  return candidate;
}

export function extractValidCountries(exitRegions) {
  if (!exitRegions || typeof exitRegions !== 'object') return [];
  const set = new Set();
  for (const val of Object.values(exitRegions)) {
    const code = typeof val?.country === 'string' ? val.country.trim().toUpperCase() : '';
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'ZZ') set.add(code);
  }
  return [...set].sort();
}

export function maskToken(token) {
  const str = String(token || '');
  if (str.length <= 8) return str.slice(0, 4) + '***';
  return `${str.slice(0, 8)}...`;
}

function toSafeDate(value, fallback = new Date()) {
  if (!value) return fallback;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.href;
  } catch {}
  return null;
}

export function computeFallbackRankScore({ passed, total, nodeCount, avgDelay = null }) {
  if (!total || passed <= 0 || nodeCount <= 0) return 0;
  const rPass = Math.max(0, Math.min(1, passed / total));
  const estUsable = Math.min(passed, Math.round(nodeCount * rPass));
  if (estUsable < 1) return 0;
  const sLatency = avgDelay !== null && Number.isFinite(avgDelay)
    ? Math.min(1, Math.max(0.1, 1 / (1 + Math.max(0, avgDelay - 100) / 550)))
    : 0.5;
  const gate = rPass < 0.15 ? rPass / 0.15 : 1;
  const raw = 10000 * gate * (
    0.38 * rPass +
    0.22 * Math.min(1, Math.log1p(Math.max(0, estUsable)) / Math.log1p(60)) +
    0.16 * sLatency +
    0.10 * 0.55
  );
  return Math.min(10000, Math.max(0, Math.round(raw)));
}

export async function buildSourceRecord(src, { targetKey, ownerId, preserveMaxUsers = false, now = new Date() }) {
  if (!src || src.syncStatus === 'skipped_full' || src.syncStatus === 'skipped_gone' || src.syncStatus === 'failed') {
    return null;
  }
  const rawConfigs = [];
  for (const item of Array.isArray(src.nodes) ? src.nodes : []) {
    const cfg = item?.config ?? item;
    if (cfg && typeof cfg === 'object') rawConfigs.push(cfg);
  }
  if (!rawConfigs.length) return null;

  const normalizedNodes = normalizeConfigArrayFast(rawConfigs);
  if (!normalizedNodes.length) return null;

  const fpSet = new Set(normalizedNodes.map(n => n.id));
  const rawProviderNodes = (src.providerNodes && typeof src.providerNodes === 'object') ? src.providerNodes : {};
  const rawExitRegions = (src.exitRegions && typeof src.exitRegions === 'object') ? src.exitRegions : {};
  const rawUsage = (src.nodeUsage && typeof src.nodeUsage === 'object') ? src.nodeUsage : {};

  const providerNodes = {};
  const exitRegions = {};
  const nodeReports = [];
  let passedFromMap = 0;
  let delaySum = 0;
  let delayCount = 0;

  for (const node of normalizedNodes) {
    const fp = node.id;
    const p = rawProviderNodes[fp];
    if (p && typeof p === 'object' && VALID_OUTCOMES.has(p.outcome)) {
      const delay = p.outcome === 'pass' && Number.isInteger(Number(p.delay)) && Number(p.delay) >= 0 && Number(p.delay) <= 60000
        ? Math.round(Number(p.delay))
        : null;
      const entry = { outcome: p.outcome };
      if (delay !== null) {
        entry.delay = delay;
        delaySum += delay;
        delayCount++;
      }
      const pCountry = typeof p.exitCountry === 'string' ? p.exitCountry.trim().toUpperCase() : null;
      if (pCountry && /^[A-Z]{2}$/.test(pCountry) && pCountry !== 'XX' && pCountry !== 'ZZ') {
        entry.exitCountry = pCountry;
      }
      providerNodes[fp] = entry;
      if (p.outcome === 'pass') passedFromMap++;
    }

    const ex = rawExitRegions[fp];
    let exitCountry = null;
    let ipQuality = null;
    if (ex && typeof ex === 'object') {
      const cc = typeof ex.country === 'string' ? ex.country.trim().toUpperCase() : null;
      if (cc && /^[A-Z]{2}$/.test(cc) && cc !== 'XX' && cc !== 'ZZ') exitCountry = cc;
      if (ex.quality && typeof ex.quality === 'object') ipQuality = ex.quality;
      if (exitCountry || ipQuality) {
        exitRegions[fp] = {
          ...ex,
          ...(exitCountry ? { country: exitCountry } : {}),
          ...(ipQuality ? { quality: ipQuality } : {}),
          verifiedAt: ex.verifiedAt || now.toISOString(),
          method: ex.method || 'desktop-egress'
        };
      }
    }

    const pEntry = providerNodes[fp];
    const usage = rawUsage[fp];
    const reportOutcome = pEntry?.outcome
      || (usage && Number(usage.passed) > 0 ? 'pass' : (usage && Number(usage.total) > 0 ? 'fail' : null));
    if (reportOutcome && VALID_OUTCOMES.has(reportOutcome)) {
      const usageDelay = usage && Number.isInteger(Number(usage.delay)) && Number(usage.delay) >= 0 && Number(usage.delay) <= 60000
        ? Math.round(Number(usage.delay))
        : null;
      nodeReports.push({
        node_id: fp,
        account_id: ownerId,
        outcome: reportOutcome,
        delay: reportOutcome === 'pass' ? (pEntry?.delay ?? usageDelay) : null,
        exit_country: exitCountry ?? pEntry?.exitCountry ?? null,
        ip_quality: ipQuality,
        tested_at: toSafeDate(ex?.verifiedAt || src.providerTestedAt, now)
      });
    }
  }

  for (const key of Object.keys(providerNodes)) {
    if (!fpSet.has(key)) delete providerNodes[key];
  }
  for (const key of Object.keys(exitRegions)) {
    if (!fpSet.has(key)) delete exitRegions[key];
  }

  const nodeCount = normalizedNodes.length;
  const rawPassed = Number(src.providerPassed);
  const providerTotal = nodeCount;
  // 仅当拉齐全部详情页时才用样本汇总计数，避免首屏 50 节点低估大源真实通过数
  const useDetailPassed = src.detailsComplete === true && Object.keys(providerNodes).length > 0;
  const providerPassed = useDetailPassed
    ? Math.min(nodeCount, passedFromMap)
    : Math.min(nodeCount, Math.max(0, Number.isFinite(rawPassed) ? Math.floor(rawPassed) : 0));

  const plainUrl = normalizeHttpUrl(src.upstreamUrl);
  const isUrl = src.kind === 'url' && Boolean(plainUrl);
  const sealedUrl = isUrl ? sealText(targetKey, PURPOSES.sourceUrl, plainUrl) : null;
  const zipped = await zip(JSON.stringify(normalizedNodes));
  const sealedBody = sealBuffer(targetKey, PURPOSES.sourceBody, zipped);

  const version = Math.max(1, Number.isInteger(Number(src.version)) ? Number(src.version) : 1);
  const exitCountries = extractValidCountries(exitRegions);
  const filterKeywords = Array.isArray(src.filterKeywords) && src.filterKeywords.length
    ? src.filterKeywords.map(k => String(k).trim().toLowerCase()).filter(Boolean).slice(0, 64)
    : null;
  const quota = src.quota ? cleanQuota(src.quota) : null;
  // 自建私有服默认移除官方站 max_users 锁，避免多账号使用时被误拦
  const maxUsers = preserveMaxUsers && Number.isInteger(Number(src.maxUsers)) && Number(src.maxUsers) > 0 && Number(src.maxUsers) <= 100000
    ? Number(src.maxUsers)
    : null;
  const avgDelay = delayCount > 0 ? delaySum / delayCount : null;
  const hasUsableRank = Number.isInteger(src.rankScore) && src.rankScore >= 0 && src.rankScore <= 10000 && !(src.rankScore === 0 && providerPassed > 0);
  const rankScore = hasUsableRank
    ? src.rankScore
    : computeFallbackRankScore({ passed: providerPassed, total: providerTotal, nodeCount, avgDelay });

  const id = UUID_RE.test(String(src.id || ''))
    ? String(src.id).toLowerCase()
    : deterministicUuid(`mcii-sync-source:${src.id || src.title}`);

  const createdAt = toSafeDate(src.createdAt, now);
  const updatedAt = toSafeDate(src.updatedAt, createdAt);
  const fetchedAt = toSafeDate(src.fetchedAt, updatedAt);
  const providerTestedAt = toSafeDate(src.providerTestedAt, fetchedAt);

  return {
    id,
    owner_id: ownerId,
    title: String(src.title || '未命名来源').trim().slice(0, 80) || '未命名来源',
    kind: isUrl ? 'url' : 'list',
    upstream_url: sealedUrl,
    body: sealedBody,
    fingerprints: normalizedNodes.map(n => n.id),
    node_count: nodeCount,
    version,
    created_at: createdAt,
    updated_at: updatedAt,
    fetched_at: fetchedAt,
    next_refresh_at: isUrl ? new Date(now.getTime() + 8 * 3600 * 1000) : null,
    last_refresh_error: '',
    enabled: src.enabled !== false,
    is_private: Boolean(src.isPrivate),
    filter_keywords: filterKeywords,
    provider_passed: providerPassed,
    provider_total: providerTotal,
    provider_tested_at: providerTestedAt,
    provider_country: 'CN',
    provider_version: version,
    provider_nodes: providerNodes,
    max_users: maxUsers,
    quota,
    exit_regions: exitRegions,
    exit_countries: exitCountries,
    rank_score: rankScore,
    rank_version: version,
    rank_tested_at: now,
    nodeReports
  };
}

export async function buildSummarySubscription(importedSources, {
  ownerId,
  title = DEFAULT_SUMMARY_TITLE,
  token = null,
  maxSources = MAX_SUMMARY_SOURCES,
  maxNodes = MAX_SUMMARY_NODES,
  now = new Date()
}) {
  const candidates = importedSources
    .filter(s => s && s.enabled && !s.is_private && Number(s.node_count ?? 0) > 0)
    .sort((a, b) => {
      const scoreA = Number.isFinite(Number(a.rank_score)) ? Number(a.rank_score) : -1;
      const scoreB = Number.isFinite(Number(b.rank_score)) ? Number(b.rank_score) : -1;
      if (scoreB !== scoreA) return scoreB - scoreA;
      const passedA = Number(a.provider_passed || 0);
      const passedB = Number(b.provider_passed || 0);
      if (passedB !== passedA) return passedB - passedA;
      return String(a.id).localeCompare(String(b.id));
    });

  const picked = [];
  let totalNodes = 0;
  for (const src of candidates) {
    if (picked.length >= maxSources) break;
    const count = Math.max(0, Number(src.node_count || 0));
    if (count <= 0 || count > maxNodes) continue;
    if (totalNodes + count > maxNodes) continue;
    picked.push(src);
    totalNodes += count;
  }

  if (!picked.length) return null;

  const subId = deterministicUuid(`mcii-sync-summary-sub:${ownerId}`);
  const finalToken = (typeof token === 'string' && /^[a-f0-9]{32}([a-f0-9]{32})?$/.test(token))
    ? token
    : randomBytes(32).toString('hex');

  const sourceIds = picked.map(s => s.id);
  const sourceVersions = picked.map(s => s.version);
  const selectedSources = picked.map(s => ({
    id: s.id,
    title: s.title,
    providerId: s.owner_id,
    version: s.version,
    follow: true,
    nodes: []
  }));

  return {
    id: subId,
    owner_id: ownerId,
    token: finalToken,
    title: String(title || DEFAULT_SUMMARY_TITLE).trim().slice(0, 80) || DEFAULT_SUMMARY_TITLE,
    body: await zip(''),
    source_ids: sourceIds,
    followed_source_ids: sourceIds,
    source_versions: sourceVersions,
    selected_sources: selectedSources,
    profile_id: 0,
    total_nodes: totalNodes,
    updated_at: now,
    last_pulled_at: now
  };
}

export function normalizeUserProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const validated = validateProfile(migrateLegacyProfile(raw));
    return {
      sourceProfileId: raw.id != null ? String(raw.id) : null,
      name: validated.name,
      settings: validated,
      updatedAt: toSafeDate(raw.updatedAt, new Date())
    };
  } catch {
    return null;
  }
}

export async function buildUserSubscriptionRecord(rawSub, {
  ownerId,
  availableSourcesById,
  profileIdMap = new Map(),
  token = null,
  now = new Date()
}) {
  if (!rawSub || typeof rawSub !== 'object' || !rawSub.id) return null;
  const selSources = Array.isArray(rawSub.selection?.sources) ? rawSub.selection.sources : [];
  const selectedSources = [];
  const sourceIds = [];
  const followedSourceIds = [];
  const sourceVersions = [];

  for (const src of selSources) {
    const sid = String(src?.id || '').toLowerCase();
    const meta = availableSourcesById.get(sid);
    if (!meta) continue;
    if (src.follow === true) {
      sourceIds.push(meta.id);
      followedSourceIds.push(meta.id);
      sourceVersions.push(meta.version);
      selectedSources.push({
        id: meta.id,
        title: meta.title,
        providerId: meta.owner_id,
        version: meta.version,
        follow: true,
        nodes: []
      });
    } else {
      const nodes = [];
      const seen = new Set();
      for (const n of Array.isArray(src.nodes) ? src.nodes : []) {
        if (n?.status && n.status !== 'available') continue;
        const nid = String(n?.id || '');
        if (!/^[a-f0-9]{64}$/.test(nid) || seen.has(nid)) continue;
        seen.add(nid);
        nodes.push({
          id: nid,
          name: String(n.name || n.previousName || nid.slice(0, 8)).trim().slice(0, 200),
          protocol: String(n.protocol || 'unknown'),
          credentials: null
        });
      }
      if (!nodes.length) continue;
      sourceIds.push(meta.id);
      sourceVersions.push(meta.version);
      selectedSources.push({
        id: meta.id,
        title: meta.title,
        providerId: meta.owner_id,
        version: meta.version,
        follow: false,
        nodes
      });
    }
  }

  if (!selectedSources.length) return null;
  const oldPid = rawSub.profileId != null ? String(rawSub.profileId) : '0';
  const mappedProfileId = oldPid !== '0' && profileIdMap.has(oldPid) ? profileIdMap.get(oldPid) : 0;
  const finalToken = (typeof token === 'string' && /^[a-f0-9]{32}([a-f0-9]{32})?$/.test(token))
    ? token
    : randomBytes(32).toString('hex');

  return {
    id: deterministicUuid(`mcii-sync-user-sub:${ownerId}:${rawSub.id}`),
    owner_id: ownerId,
    token: finalToken,
    title: String(rawSub.title || '同步个人订阅').trim().slice(0, 80) || '同步个人订阅',
    body: await zip(''),
    source_ids: sourceIds,
    followed_source_ids: [...new Set(followedSourceIds)],
    source_versions: sourceVersions,
    selected_sources: selectedSources,
    profile_id: mappedProfileId,
    updated_at: toSafeDate(rawSub.updatedAt, now),
    last_pulled_at: toSafeDate(rawSub.lastPulledAt, now)
  };
}

function parseCliArgs(argv) {
  const opts = {
    snapshotPath: '',
    sourcesDir: '',
    sourcesListPath: '',
    reconcileCatalogPath: '',
    sourceFiles: [],
    userConfigsPath: '',
    envFile: '',
    ownerMode: 'preserve',
    preserveMaxUsers: false,
    batchSize: DEFAULT_BATCH_SIZE,
    ensureSchema: false,
    dryRun: false,
    subTitle: DEFAULT_SUMMARY_TITLE,
    subTokenOut: '',
    cachePrefix: process.env.MCII_CACHE_PREFIX || 'mcii-next:'
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ensure-schema') opts.ensureSchema = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--preserve-max-users') opts.preserveMaxUsers = true;
    else if (arg === '--snapshot' && argv[i + 1]) opts.snapshotPath = resolve(argv[++i]);
    else if (arg.startsWith('--snapshot=')) opts.snapshotPath = resolve(arg.slice('--snapshot='.length));
    else if (arg === '--sources-dir' && argv[i + 1]) opts.sourcesDir = resolve(argv[++i]);
    else if (arg.startsWith('--sources-dir=')) opts.sourcesDir = resolve(arg.slice('--sources-dir='.length));
    else if (arg === '--sources-list' && argv[i + 1]) opts.sourcesListPath = resolve(argv[++i]);
    else if (arg.startsWith('--sources-list=')) opts.sourcesListPath = resolve(arg.slice('--sources-list='.length));
    else if (arg === '--reconcile-catalog' && argv[i + 1]) opts.reconcileCatalogPath = resolve(argv[++i]);
    else if (arg.startsWith('--reconcile-catalog=')) opts.reconcileCatalogPath = resolve(arg.slice('--reconcile-catalog='.length));
    else if (arg === '--user-configs' && argv[i + 1]) opts.userConfigsPath = resolve(argv[++i]);
    else if (arg.startsWith('--user-configs=')) opts.userConfigsPath = resolve(arg.slice('--user-configs='.length));
    else if (arg === '--env-file' && argv[i + 1]) opts.envFile = resolve(argv[++i]);
    else if (arg.startsWith('--env-file=')) opts.envFile = resolve(arg.slice('--env-file='.length));
    else if (arg === '--owner' && argv[i + 1]) opts.ownerMode = argv[++i];
    else if (arg.startsWith('--owner=')) opts.ownerMode = arg.slice('--owner='.length);
    else if (arg === '--batch-size' && argv[i + 1]) opts.batchSize = Number(argv[++i]);
    else if (arg.startsWith('--batch-size=')) opts.batchSize = Number(arg.slice('--batch-size='.length));
    else if (arg === '--sub-title' && argv[i + 1]) opts.subTitle = argv[++i];
    else if (arg.startsWith('--sub-title=')) opts.subTitle = arg.slice('--sub-title='.length);
    else if (arg === '--sub-token-out' && argv[i + 1]) opts.subTokenOut = resolve(argv[++i]);
    else if (arg.startsWith('--sub-token-out=')) opts.subTokenOut = resolve(arg.slice('--sub-token-out='.length));
    else if (arg === '--cache-prefix' && argv[i + 1]) opts.cachePrefix = argv[++i];
    else if (arg.startsWith('--cache-prefix=')) opts.cachePrefix = arg.slice('--cache-prefix='.length);
  }
  if (!['preserve', 'admin'].includes(opts.ownerMode)) {
    throw new Error('--owner 仅支持 preserve 或 admin');
  }
  opts.batchSize = Math.max(1, Math.min(200, Number.isFinite(opts.batchSize) ? Math.floor(opts.batchSize) : DEFAULT_BATCH_SIZE));
  return opts;
}

function resolveEnvConfig(envFile) {
  const fileEnv = envFile
    ? parseEnvFile(envFile)
    : (existsSync('.env') ? parseEnvFile('.env') : (existsSync('.env.prod') ? parseEnvFile('.env.prod') : {}));
  return {
    databaseUrl: process.env.MCII_DATABASE_URL || fileEnv.MCII_DATABASE_URL || '',
    dataKeyRaw: process.env.MCII_DATA_KEY || fileEnv.MCII_DATA_KEY || '',
    redisUrl: process.env.MCII_REDIS_URL || fileEnv.MCII_REDIS_URL || ''
  };
}

export async function upsertSourceRecord(client, rec, ownerId) {
  const sourceWrite = await client.query(
    `INSERT INTO sources(
       id, owner_id, title, kind, upstream_url, body, fingerprints, node_count, version,
       created_at, updated_at, fetched_at, next_refresh_at, last_refresh_error,
       enabled, is_private, filter_keywords,
       provider_passed, provider_total, provider_tested_at, provider_country, provider_version, provider_nodes,
       max_users, quota, exit_regions, exit_countries, rank_score, rank_version, rank_tested_at
     ) VALUES(
       $1,$2,$3,$4,$5,$6,$7::text[],$8,$9,
       $10,$11,$12,$13,$14,
       $15,$16,$17::jsonb,
       $18,$19,$20,$21,$22,$23::jsonb,
       $24,$25::jsonb,$26::jsonb,$27::text[],$28,$29,$30
     )
     ON CONFLICT (id) DO UPDATE SET
       owner_id = excluded.owner_id,
       title = excluded.title,
       kind = excluded.kind,
       upstream_url = excluded.upstream_url,
       body = CASE WHEN excluded.version >= sources.version THEN excluded.body ELSE sources.body END,
       fingerprints = CASE WHEN excluded.version >= sources.version THEN excluded.fingerprints ELSE sources.fingerprints END,
       node_count = CASE WHEN excluded.version >= sources.version THEN excluded.node_count ELSE sources.node_count END,
       version = GREATEST(sources.version, excluded.version),
       updated_at = excluded.updated_at,
       fetched_at = CASE WHEN excluded.version >= sources.version THEN excluded.fetched_at ELSE sources.fetched_at END,
       next_refresh_at = excluded.next_refresh_at,
       enabled = CASE WHEN sources.takedown_at IS NOT NULL THEN false ELSE excluded.enabled END,
       is_private = excluded.is_private,
       filter_keywords = excluded.filter_keywords,
       provider_passed = CASE WHEN excluded.version >= sources.version THEN excluded.provider_passed ELSE sources.provider_passed END,
       provider_total = CASE WHEN excluded.version >= sources.version THEN excluded.provider_total ELSE sources.provider_total END,
       provider_tested_at = CASE WHEN excluded.version >= sources.version THEN excluded.provider_tested_at ELSE sources.provider_tested_at END,
       provider_country = excluded.provider_country,
       provider_version = GREATEST(sources.version, excluded.version),
       provider_nodes = CASE WHEN excluded.version >= sources.version THEN excluded.provider_nodes ELSE sources.provider_nodes END,
       max_users = excluded.max_users,
       quota = excluded.quota,
       exit_regions = CASE WHEN excluded.version >= sources.version THEN excluded.exit_regions ELSE sources.exit_regions END,
       exit_countries = CASE WHEN excluded.version >= sources.version THEN excluded.exit_countries ELSE sources.exit_countries END,
       rank_score = excluded.rank_score,
       rank_version = GREATEST(sources.version, excluded.version),
       rank_tested_at = excluded.rank_tested_at
     WHERE excluded.version >= sources.version
     RETURNING id`,
    [
      rec.id, rec.owner_id, rec.title, rec.kind, rec.upstream_url, rec.body, rec.fingerprints, rec.node_count, rec.version,
      rec.created_at, rec.updated_at, rec.fetched_at, rec.next_refresh_at, rec.last_refresh_error,
      rec.enabled, rec.is_private, rec.filter_keywords ? JSON.stringify(rec.filter_keywords) : null,
      rec.provider_passed, rec.provider_total, rec.provider_tested_at, rec.provider_country, rec.provider_version, JSON.stringify(rec.provider_nodes),
      rec.max_users, rec.quota ? JSON.stringify(rec.quota) : null, JSON.stringify(rec.exit_regions), rec.exit_countries,
      rec.rank_score, rec.rank_version, rec.rank_tested_at
    ]
  );

  // 若旧快照版本低于数据库现有版本（未命中 WHERE excluded.version >= sources.version），跳过旧测速记录写入
  if (!sourceWrite?.rowCount) return 0;

  let insertedReports = 0;
  if (rec.nodeReports.length) {
    const chunkSize = 500;
    for (let offset = 0; offset < rec.nodeReports.length; offset += chunkSize) {
      const slice = rec.nodeReports.slice(offset, offset + chunkSize);
      const repWrite = await client.query(
        `INSERT INTO node_reports(node_id, account_id, outcome, delay, exit_country, ip_quality, tested_at)
         SELECT t.node_id, $1::bigint, t.outcome, t.delay, t.exit_country, t.ip_quality::jsonb, t.tested_at
         FROM unnest($2::text[], $3::text[], $4::int[], $5::text[], $6::text[], $7::timestamptz[])
           AS t(node_id, outcome, delay, exit_country, ip_quality, tested_at)
         ON CONFLICT (node_id, account_id) DO UPDATE SET
           outcome = excluded.outcome,
           delay = excluded.delay,
           exit_country = COALESCE(excluded.exit_country, node_reports.exit_country),
           ip_quality = COALESCE(excluded.ip_quality, node_reports.ip_quality),
           tested_at = excluded.tested_at
         WHERE excluded.tested_at >= node_reports.tested_at`,
        [
          ownerId,
          slice.map(r => r.node_id),
          slice.map(r => r.outcome),
          slice.map(r => r.delay),
          slice.map(r => r.exit_country),
          slice.map(r => (r.ip_quality ? JSON.stringify(r.ip_quality) : null)),
          slice.map(r => r.tested_at)
        ]
      );
      insertedReports += repWrite.rowCount || 0;
    }
  }
  return insertedReports;
}

export async function reconcileActiveCatalog(client, cat) {
  if (!cat || cat.catalogComplete !== true || !Array.isArray(cat.activeIds)) {
    return { disabled: 0, restored: 0 };
  }
  const validIds = cat.activeIds.filter(id => UUID_RE.test(String(id || ''))).map(id => String(id).toLowerCase());
  const rawEnabledIds = Array.isArray(cat.enabledIds) ? cat.enabledIds : cat.activeIds;
  const validEnabledIds = rawEnabledIds.filter(id => UUID_RE.test(String(id || ''))).map(id => String(id).toLowerCase());

  const disableRes = await client.query(
    `UPDATE sources s SET enabled = false, updated_at = now()
     FROM accounts a
     WHERE s.owner_id = a.id
       AND a.username LIKE 'sync\\_p\\_%' ESCAPE '\\'
       AND a.password_hash = '!oauth'
       AND s.enabled = true
       AND NOT (s.id = ANY($1::uuid[]))`,
    [validIds]
  );
  let restored = 0;
  if (validEnabledIds.length > 0) {
    const restoreRes = await client.query(
      `UPDATE sources s SET enabled = true, updated_at = now()
       FROM accounts a
       WHERE s.owner_id = a.id
         AND a.username LIKE 'sync\\_p\\_%' ESCAPE '\\'
         AND a.password_hash = '!oauth'
         AND s.enabled = false
         AND s.takedown_at IS NULL
         AND s.id = ANY($1::uuid[])`,
      [validEnabledIds]
    );
    restored = restoreRes?.rowCount || 0;
  }
  return { disabled: disableRes?.rowCount || 0, restored };
}

export async function importSnapshot({
  snapshotPath = '',
  sourcesDir = '',
  sourcesListPath = '',
  reconcileCatalogPath = '',
  sourceFiles = [],
  userConfigsPath = '',
  databaseUrl = '',
  dataKeyRaw = '',
  redisUrl = '',
  ownerMode = 'preserve',
  preserveMaxUsers = false,
  batchSize = DEFAULT_BATCH_SIZE,
  ensureSchema = false,
  dryRun = false,
  subTitle = DEFAULT_SUMMARY_TITLE,
  subTokenOut = '',
  cachePrefix = 'mcii-next:',
  logger = console
} = {}) {
  if (!databaseUrl) throw new Error('缺少 MCII_DATABASE_URL');
  const targetKey = parseDataKey(dataKeyRaw);
  if (!targetKey) throw new Error('缺少 MCII_DATA_KEY（为确保节点密文安全存储，导入工具要求配置 32 字节密钥）');

  let sourceEntries = [];
  let userConfigs = null;

  if (sourcesListPath) {
    if (!existsSync(sourcesListPath)) throw new Error(`未找到来源清单文件：${sourcesListPath}`);
    const listLines = readFileSync(sourcesListPath, 'utf8')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    sourceEntries = listLines.filter(p => existsSync(p)).map(p => ({ type: 'file', path: p }));
  } else if (Array.isArray(sourceFiles) && sourceFiles.length > 0) {
    sourceEntries = sourceFiles.map(p => ({ type: 'file', path: p }));
  } else if (sourcesDir) {
    if (!existsSync(sourcesDir)) throw new Error(`未找到来源缓存目录：${sourcesDir}`);
    const latestById = new Map();
    for (const name of readdirSync(sourcesDir)) {
      const m = name.match(/^([a-f0-9-]+)-v(\d+)\.json$/i);
      if (!m) continue;
      const id = m[1].toLowerCase();
      const ver = Number(m[2]);
      const prev = latestById.get(id);
      if (!prev || ver > prev.ver) latestById.set(id, { ver, path: join(sourcesDir, name) });
    }
    sourceEntries = [...latestById.values()].map(v => ({ type: 'file', path: v.path }));
  } else if (snapshotPath && existsSync(snapshotPath)) {
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    const rawSources = Array.isArray(snapshot?.sources) ? snapshot.sources : [];
    sourceEntries = rawSources.map(data => ({ type: 'inline', data }));
    userConfigs = {
      ruleProfiles: Array.isArray(snapshot?.ruleProfiles) ? snapshot.ruleProfiles : [],
      subscriptions: Array.isArray(snapshot?.subscriptions) ? snapshot.subscriptions : [],
      ruleProfilesComplete: snapshot?.ruleProfilesComplete !== false,
      subscriptionsComplete: snapshot?.subscriptionsComplete !== false
    };
  } else if (!userConfigsPath && !reconcileCatalogPath) {
    throw new Error('请通过 --snapshot <path>、--sources-dir <dir>、--user-configs <path> 或 --reconcile-catalog <path> 指定有效数据');
  }

  const effectiveUserConfigsPath = userConfigsPath
    || (sourcesDir ? join(dirname(sourcesDir), 'user-configs.json') : '');
  if (!userConfigs && effectiveUserConfigsPath && existsSync(effectiveUserConfigsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(effectiveUserConfigsPath, 'utf8'));
      userConfigs = {
        ruleProfiles: Array.isArray(parsed?.ruleProfiles) ? parsed.ruleProfiles : [],
        subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : [],
        ruleProfilesComplete: parsed?.ruleProfilesComplete !== false,
        subscriptionsComplete: parsed?.subscriptionsComplete !== false
      };
    } catch (err) {
      logger.warn?.(`[WARN] 读取 user-configs.json 失败: ${err?.message || err}`);
    }
  }

  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  let redis = null;
  try {
    if (ensureSchema) {
      const schemaSql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
      await pool.query(schemaSql);
    } else {
      const { rows: [check] } = await pool.query(
        `SELECT to_regclass('public.accounts') AS acc, to_regclass('public.sources') AS src,
                to_regclass('public.subscriptions') AS sub, to_regclass('public.node_reports') AS nr,
                to_regclass('public.rule_profiles') AS rp`
      );
      if (!check?.acc || !check?.src || !check?.sub || !check?.nr || !check?.rp) {
        throw new Error('目标数据库尚未初始化完整表结构，请先启动一次服务或加上 --ensure-schema');
      }
    }

    const { rows: adminRows } = await pool.query(
      `SELECT id, username, display_name, is_admin FROM accounts
       WHERE enabled = true ORDER BY is_admin DESC, id ASC LIMIT 1`
    );
    if (!adminRows.length) {
      throw new Error('目标数据库没有任何可用账号，请先初始化管理员账号后再导入');
    }
    const adminId = Number(adminRows[0].id);
    if (!adminRows[0].is_admin) {
      logger.warn?.(`[WARN] 未找到管理员账号，暂将汇总订阅与个人配置归属到首个可用账号 #${adminId}`);
    }

    const providerIdCache = new Map();
    let createdProviders = 0;
    async function resolveOwnerId(client, src) {
      if (ownerMode === 'admin' || src.isMine) return adminId;
      const username = normalizeProviderUsername(src.ownerId, src.provider);
      if (providerIdCache.has(username)) return providerIdCache.get(username);
      const displayName = String(src.provider || '社区提供者').trim().slice(0, 48) || username;
      const { rows: [existing] } = await client.query('SELECT id FROM accounts WHERE username = $1', [username]);
      if (existing) {
        await client.query('UPDATE accounts SET display_name = $2, enabled = true WHERE id = $1', [existing.id, displayName]);
        const id = Number(existing.id);
        providerIdCache.set(username, id);
        return id;
      }
      const { rows: [inserted] } = await client.query(
        `INSERT INTO accounts(username, display_name, password_hash, enabled, is_admin)
         VALUES($1, $2, '!oauth', true, false)
         ON CONFLICT (username) DO UPDATE SET display_name = excluded.display_name, enabled = true
         RETURNING id`,
        [username, displayName]
      );
      createdProviders++;
      const id = Number(inserted.id);
      providerIdCache.set(username, id);
      return id;
    }

    let importedCount = 0;
    let skippedCount = 0;
    let reportsCount = 0;
    let importedProfiles = 0;
    let importedUserSubs = 0;
    let reconciledDisabled = 0;
    let reconciledRestored = 0;
    let summarySub = null;
    const importedUserSubResults = [];
    const now = new Date();

    if (dryRun) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        for (const entry of sourceEntries) {
          const raw = entry.type === 'file' ? JSON.parse(readFileSync(entry.path, 'utf8')) : entry.data;
          const ownerId = await resolveOwnerId(client, raw);
          const rec = await buildSourceRecord(raw, { targetKey, ownerId, preserveMaxUsers, now });
          if (!rec) { skippedCount++; continue; }
          reportsCount += await upsertSourceRecord(client, rec, ownerId);
          importedCount++;
        }
        await client.query('ROLLBACK');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } else {
      // [P1] 分批事务提交（默认每 25 源一事务），避免在共享 PG 上长事务膨胀 WAL
      for (let offset = 0; offset < sourceEntries.length; offset += batchSize) {
        const batch = sourceEntries.slice(offset, offset + batchSize);
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          for (const entry of batch) {
            const raw = entry.type === 'file' ? JSON.parse(readFileSync(entry.path, 'utf8')) : entry.data;
            const ownerId = await resolveOwnerId(client, raw);
            const rec = await buildSourceRecord(raw, { targetKey, ownerId, preserveMaxUsers, now });
            if (!rec) { skippedCount++; continue; }
            reportsCount += await upsertSourceRecord(client, rec, ownerId);
            importedCount++;
          }
          await client.query('COMMIT');
          if ((offset + batch.length) % 100 === 0 || offset + batch.length === sourceEntries.length) {
            logger.log?.(`  入库进度: ${Math.min(offset + batch.length, sourceEntries.length)}/${sourceEntries.length}（已写入 ${importedCount}）`);
          }
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        } finally {
          client.release();
        }
      }

      // 独立事务：导入个人规则 + 个人订阅 + 重建全库高分优选汇总订阅（≤30 源 / ≤2000 节点）
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // [P2] 私人规则按上游稳定 ID 映射（存于 app_settings.sync_profile_id_map），改名不重复、同名不互覆；预载持久化映射避免规则未重拉时订阅降级为 0
        const { rows: [mapRow] } = await client.query(
          `SELECT value FROM app_settings WHERE key = 'sync_profile_id_map'`
        );
        const persistedProfileMap = (mapRow?.value && typeof mapRow.value === 'object') ? { ...mapRow.value } : {};
        const profileIdMap = new Map(
          Object.entries(persistedProfileMap)
            .filter(([, v]) => Number.isInteger(Number(v)) && Number(v) > 0)
            .map(([k, v]) => [String(k), Number(v)])
        );
        if (userConfigs?.ruleProfilesComplete !== false && userConfigs?.ruleProfiles?.length) {
          for (const rawProf of userConfigs.ruleProfiles) {
            const normalized = normalizeUserProfile(rawProf);
            if (!normalized) continue;
            const upstreamId = normalized.sourceProfileId;
            let newId = null;
            if (upstreamId && Number.isInteger(Number(persistedProfileMap[upstreamId]))) {
              const mappedId = Number(persistedProfileMap[upstreamId]);
              const upd = await client.query(
                `UPDATE rule_profiles SET settings = $2::jsonb, updated_at = $3 WHERE id = $1 AND owner_id = $4`,
                [mappedId, JSON.stringify(normalized.settings), normalized.updatedAt, adminId]
              );
              if (upd.rowCount > 0) newId = mappedId;
            }
            if (newId === null) {
              const { rows: [existingByName] } = await client.query(
                `SELECT id FROM rule_profiles WHERE owner_id = $1 AND settings->>'name' = $2 ORDER BY id ASC LIMIT 1`,
                [adminId, normalized.name]
              );
              if (existingByName && !Object.values(persistedProfileMap).includes(Number(existingByName.id))) {
                await client.query(
                  `UPDATE rule_profiles SET settings = $2::jsonb, updated_at = $3 WHERE id = $1`,
                  [existingByName.id, JSON.stringify(normalized.settings), normalized.updatedAt]
                );
                newId = Number(existingByName.id);
              } else {
                const { rows: [ins] } = await client.query(
                  `INSERT INTO rule_profiles(owner_id, settings, updated_at) VALUES($1, $2::jsonb, $3) RETURNING id`,
                  [adminId, JSON.stringify(normalized.settings), normalized.updatedAt]
                );
                newId = Number(ins.id);
              }
            }
            if (upstreamId) {
              profileIdMap.set(upstreamId, newId);
              persistedProfileMap[upstreamId] = newId;
            }
            importedProfiles++;
          }
          await client.query(
            `INSERT INTO app_settings(key, value, updated_at) VALUES('sync_profile_id_map', $1::jsonb, now())
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
            [JSON.stringify(persistedProfileMap)]
          );
        }

        // [P1] 若提供完整 active-catalog.json，对外部同步账号（严格匹配转义下划线 + !oauth）执行下架与重新上架双向对账
        if (reconcileCatalogPath && existsSync(reconcileCatalogPath)) {
          try {
            const cat = JSON.parse(readFileSync(reconcileCatalogPath, 'utf8'));
            const recRes = await reconcileActiveCatalog(client, cat);
            reconciledDisabled = recRes.disabled;
            reconciledRestored = recRes.restored;
            if (reconciledDisabled > 0 || reconciledRestored > 0) {
              logger.log?.(`[RECONCILE] 目录对账完成：下架 ${reconciledDisabled} 个，恢复上架 ${reconciledRestored} 个`);
            }
          } catch (err) {
            logger.warn?.(`[WARN] 对账 active-catalog.json 失败: ${err?.message || err}`);
          }
        }

        // [P2] 个人订阅可用源包含自有/管理员名下私密来源；公开优选汇总仍严格排除私密来源
        const { rows: allVisibleRows } = await client.query(
          `SELECT id, title, owner_id, version, node_count, rank_score, provider_passed, enabled, is_private
           FROM sources
           WHERE enabled AND node_count > 0 AND (NOT is_private OR owner_id = $1)`,
          [adminId]
        );
        const availableSourcesById = new Map(allVisibleRows.map(r => [String(r.id).toLowerCase(), {
          id: r.id,
          title: r.title,
          owner_id: Number(r.owner_id),
          version: Number(r.version),
          node_count: Number(r.node_count),
          rank_score: r.rank_score != null ? Number(r.rank_score) : null,
          provider_passed: Number(r.provider_passed || 0),
          enabled: Boolean(r.enabled),
          is_private: Boolean(r.is_private)
        }]));
        const publicOnlySources = [...availableSourcesById.values()].filter(s => !s.is_private);

        if (userConfigs?.subscriptionsComplete !== false && userConfigs?.subscriptions?.length) {
          for (const rawSub of userConfigs.subscriptions) {
            const subRec = await buildUserSubscriptionRecord(rawSub, {
              ownerId: adminId,
              availableSourcesById,
              profileIdMap,
              now
            });
            if (!subRec) continue;
            const { rows: [subRow] } = await client.query(
              `INSERT INTO subscriptions(
                 id, owner_id, token, title, body, source_ids, followed_source_ids, source_versions, selected_sources, profile_id, updated_at, last_pulled_at
               ) VALUES($1,$2,$3,$4,$5,$6::uuid[],$7::uuid[],$8::int[],$9::jsonb,$10,$11,$12)
               ON CONFLICT (id) DO UPDATE SET
                 title = excluded.title,
                 source_ids = excluded.source_ids,
                 followed_source_ids = excluded.followed_source_ids,
                 source_versions = excluded.source_versions,
                 selected_sources = excluded.selected_sources,
                 profile_id = excluded.profile_id,
                 updated_at = excluded.updated_at
               RETURNING token`,
              [
                subRec.id, subRec.owner_id, subRec.token, subRec.title, subRec.body,
                subRec.source_ids, subRec.followed_source_ids, subRec.source_versions,
                JSON.stringify(subRec.selected_sources), subRec.profile_id, subRec.updated_at, subRec.last_pulled_at
              ]
            );
            subRec.token = subRow?.token || subRec.token;
            importedUserSubs++;
            importedUserSubResults.push({ title: subRec.title, token: subRec.token, sourceCount: subRec.source_ids.length });
          }
        }

        summarySub = await buildSummarySubscription(publicOnlySources, {
          ownerId: adminId,
          title: subTitle,
          now
        });
        if (summarySub) {
          const { rows: [subRow] } = await client.query(
            `INSERT INTO subscriptions(
               id, owner_id, token, title, body, source_ids, followed_source_ids, source_versions, selected_sources, profile_id, updated_at, last_pulled_at
             ) VALUES($1,$2,$3,$4,$5,$6::uuid[],$7::uuid[],$8::int[],$9::jsonb,$10,$11,$12)
             ON CONFLICT (id) DO UPDATE SET
               title = excluded.title,
               source_ids = excluded.source_ids,
               followed_source_ids = excluded.followed_source_ids,
               source_versions = excluded.source_versions,
               selected_sources = excluded.selected_sources,
               updated_at = excluded.updated_at
             RETURNING token`,
            [
              summarySub.id, summarySub.owner_id, summarySub.token, summarySub.title, summarySub.body,
              summarySub.source_ids, summarySub.followed_source_ids, summarySub.source_versions,
              JSON.stringify(summarySub.selected_sources), summarySub.profile_id, summarySub.updated_at, summarySub.last_pulled_at
            ]
          );
          summarySub.token = subRow?.token || summarySub.token;
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    if (!dryRun && redisUrl) {
      try {
        redis = createClient({ url: redisUrl });
        await redis.connect();
        await redis.incr(`${cachePrefix}catalog-revision`);
      } catch (err) {
        logger.warn?.(`[WARN] Redis 缓存刷新失败（不影响数据库写入）: ${err?.message || err}`);
      } finally {
        if (redis?.isOpen) await redis.close().catch(() => {});
      }
    }

    const modeTag = dryRun ? '[DRY-RUN]' : '[DONE]';
    logger.log?.(`${modeTag} 导入完成：来源 ${importedCount}，跳过 ${skippedCount}，节点测速记录 ${reportsCount}，新建提供者展示账号 ${createdProviders}，个人规则 ${importedProfiles}，个人订阅 ${importedUserSubs}`);
    if (summarySub) {
      logger.log?.(`[SUB] 优选汇总「${summarySub.title}」覆盖 ${summarySub.source_ids.length} 个高分来源（约 ${summarySub.total_nodes} 节点）：/sub/${maskToken(summarySub.token)}`);
      if (!dryRun && subTokenOut) {
        const outObj = {
          summary: {
            title: summarySub.title,
            path: `/sub/${summarySub.token}`,
            sourceCount: summarySub.source_ids.length,
            totalNodes: summarySub.total_nodes
          },
          userSubscriptions: importedUserSubResults.map(s => ({
            title: s.title,
            path: `/sub/${s.token}`,
            sourceCount: s.sourceCount
          }))
        };
        writeFileSync(subTokenOut, JSON.stringify(outObj, null, 2), 'utf8');
        logger.log?.(`[SUB] 订阅完整路径清单已写入: ${subTokenOut}`);
      }
    }
    return {
      importedCount,
      skippedCount,
      reportsCount,
      createdProviders,
      importedProfiles,
      importedUserSubs,
      reconciledDisabled,
      reconciledRestored,
      summarySub: summarySub ? {
        title: summarySub.title,
        tokenPrefix: maskToken(summarySub.token),
        sourceCount: summarySub.source_ids.length,
        totalNodes: summarySub.total_nodes
      } : null
    };
  } finally {
    await pool.end().catch(() => {});
  }
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { databaseUrl, dataKeyRaw, redisUrl } = resolveEnvConfig(opts.envFile);
  await importSnapshot({
    ...opts,
    databaseUrl,
    dataKeyRaw,
    redisUrl
  });
}

const isMain = process.argv[1] && (
  import.meta.url === pathToFileURL(process.argv[1]).href ||
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
);
if (isMain) {
  runCli().catch(err => {
    console.error('导入失败:', err?.message || err);
    process.exit(1);
  });
}
