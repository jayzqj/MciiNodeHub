import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import ipaddr from 'ipaddr.js';
import { isAlreadySealedForKey, isSealedText, PURPOSES, sealText, unsealText } from './crypto.js';
import { HttpError } from './nodes.js';
import { importSnapshot } from '../scripts/import-snapshot.mjs';
import { syncOfficialNodes } from '../scripts/sync-official-nodes.mjs';
import {
  classifySyncError,
  computePendingImports,
  readImportedVersions,
  readSyncState,
  sanitizeErrorMessage,
  writeImportedVersions,
  writeSyncState
} from '../scripts/sync-daemon.mjs';

const SETTINGS_KEY = 'upstream_sync';
const STATE_KEY = 'upstream_sync_state';
const MAX_HISTORY = 20;
const DEFAULT_ORIGIN = 'https://proxy.mcii.cc';
const DEFAULT_WECOM_API_ORIGIN = 'https://qyapi.weixin.qq.com';
const VALID_DETAILS_MODES = new Set(['first', 'all', 'none']);
const VALID_NOTIFY_ON = new Set(['always', 'changes_or_error', 'error_only']);
const VALID_WECOM_MODES = new Set(['webhook', 'app']);
const TOKEN_REFRESH_ERROR_CODES = new Set([40001, 40014, 42001]);

export function maskTokenDisplay(token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  const head = clean.slice(0, Math.min(6, clean.length));
  return `${head}...（已加密保存）`;
}

export function maskSecretDisplay(secret) {
  const clean = String(secret || '').trim();
  if (!clean) return '';
  const head = clean.slice(0, Math.min(4, clean.length));
  return `${head}...（已加密保存）`;
}

export function maskWebhookUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    const key = parsed.searchParams.get('key') || '';
    if (key) {
      return `${parsed.origin}/...key=${key.slice(0, 4)}***`;
    }
    return `${parsed.origin}/...（已加密保存）`;
  } catch {
    return '已加密保存';
  }
}

export function sanitizeSecretError(err, secrets = []) {
  let msg = sanitizeErrorMessage(err);
  for (const s of secrets) {
    const val = String(s || '').trim();
    if (val && val.length >= 6) {
      msg = msg.split(val).join('[REDACTED]');
    }
  }
  return msg.slice(0, 240);
}

function isDisallowedIpAddress(host) {
  const clean = host.replace(/^\[(.*)\]$/, '$1');
  if (!isIP(clean)) return false;
  try {
    const parsed = ipaddr.process(clean);
    const range = parsed.range();
    return range !== 'unicast';
  } catch {
    return true;
  }
}

export function validateSyncTargetUrl(raw, { label = '地址', requireHttps = false, allowLocalOrigin = false } = {}) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) throw new HttpError(422, `${label}不能为空`);
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new HttpError(422, `${label}格式无效`);
  }
  if (parsed.username || parsed.password) {
    throw new HttpError(422, `${label}不能包含内嵌账号密码`);
  }
  if (requireHttps && parsed.protocol !== 'https:' && !(allowLocalOrigin && parsed.protocol === 'http:')) {
    throw new HttpError(422, `${label}必须使用 HTTPS`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HttpError(422, `${label}仅支持 HTTP(S)`);
  }
  if (!allowLocalOrigin) {
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || isDisallowedIpAddress(host)) {
      throw new HttpError(422, `${label}禁止指向本地回环、内网或元数据地址`);
    }
  }
  return parsed;
}

export function hasValidAuth(config) {
  return Boolean(config?.upstreamToken || (config?.upstreamUsername && config?.upstreamPassword));
}

export function defaultConfigFromEnv(env = process.env) {
  const token = String(env.MCII_UPSTREAM_TOKEN || '').trim();
  const upstreamUsername = String(env.MCII_UPSTREAM_USERNAME || '').trim();
  const upstreamPassword = String(env.MCII_UPSTREAM_PASSWORD || '');
  const originRaw = String(env.MCII_UPSTREAM_ORIGIN || DEFAULT_ORIGIN).trim().replace(/\/+$/, '');
  const intervalRaw = Number(env.MCII_SYNC_INTERVAL_HOURS || 6);
  const intervalHours = Number.isFinite(intervalRaw) ? Math.min(168, Math.max(0.25, intervalRaw)) : 6;
  const detailsMode = VALID_DETAILS_MODES.has(env.MCII_SYNC_DETAILS_MODE) ? env.MCII_SYNC_DETAILS_MODE : 'first';
  return {
    enabled: Boolean(token || (upstreamUsername && upstreamPassword)),
    upstreamOrigin: originRaw || DEFAULT_ORIGIN,
    upstreamUsername,
    upstreamPassword,
    upstreamToken: token,
    intervalHours,
    detailsMode,
    reconcileCatalog: true,
    wecom: {
      enabled: false,
      notifyOn: 'always',
      mode: 'webhook',
      webhookUrl: '',
      corpId: '',
      agentId: '',
      secret: '',
      toUser: '@all',
      apiOrigin: DEFAULT_WECOM_API_ORIGIN
    }
  };
}

export function emptyRuntimeState() {
  return {
    running: false,
    startedAt: null,
    nextRunAt: null,
    lastAttemptAt: null,
    lastSyncedAt: null,
    lastStatus: 'idle',
    lastError: null,
    lastTrigger: null,
    lastNotifyStatus: 'skipped',
    lastNotifyAt: null,
    lastNotifyError: null
  };
}

export function sealUpstreamSyncConfig(dataKey, config, { forcePlain = false } = {}) {
  const clone = structuredClone(config);
  const shouldSeal = val => Boolean(val) && (forcePlain || !isAlreadySealedForKey(dataKey, PURPOSES.appSecret, val));
  if (shouldSeal(clone.upstreamToken)) {
    clone.upstreamToken = sealText(dataKey, PURPOSES.appSecret, clone.upstreamToken, { forcePlain });
  }
  if (shouldSeal(clone.upstreamPassword)) {
    clone.upstreamPassword = sealText(dataKey, PURPOSES.appSecret, clone.upstreamPassword, { forcePlain });
  }
  if (shouldSeal(clone.wecom?.webhookUrl)) {
    clone.wecom.webhookUrl = sealText(dataKey, PURPOSES.appSecret, clone.wecom.webhookUrl, { forcePlain });
  }
  if (shouldSeal(clone.wecom?.secret)) {
    clone.wecom.secret = sealText(dataKey, PURPOSES.appSecret, clone.wecom.secret, { forcePlain });
  }
  return clone;
}

export function unsealUpstreamSyncConfig(dataKey, stored) {
  const base = defaultConfigFromEnv({});
  if (!stored || typeof stored !== 'object') return base;
  const safeUnseal = val => {
    if (!val) return '';
    if (!isSealedText(val)) return String(val);
    return dataKey ? String(unsealText(dataKey, PURPOSES.appSecret, val) || '') : '';
  };
  const wecom = stored.wecom && typeof stored.wecom === 'object' ? stored.wecom : {};
  return {
    enabled: Boolean(stored.enabled),
    upstreamOrigin: String(stored.upstreamOrigin || DEFAULT_ORIGIN).trim().replace(/\/+$/, ''),
    upstreamUsername: String(stored.upstreamUsername || '').trim(),
    upstreamPassword: safeUnseal(stored.upstreamPassword),
    upstreamToken: safeUnseal(stored.upstreamToken),
    intervalHours: Number.isFinite(Number(stored.intervalHours))
      ? Math.min(168, Math.max(0.25, Number(stored.intervalHours)))
      : 6,
    detailsMode: VALID_DETAILS_MODES.has(stored.detailsMode) ? stored.detailsMode : 'first',
    reconcileCatalog: stored.reconcileCatalog !== false,
    wecom: {
      enabled: Boolean(wecom.enabled),
      notifyOn: VALID_NOTIFY_ON.has(wecom.notifyOn) ? wecom.notifyOn : 'always',
      mode: VALID_WECOM_MODES.has(wecom.mode) ? wecom.mode : 'webhook',
      webhookUrl: safeUnseal(wecom.webhookUrl),
      corpId: String(wecom.corpId || '').trim(),
      agentId: String(wecom.agentId || '').trim(),
      secret: safeUnseal(wecom.secret),
      toUser: String(wecom.toUser || '@all').trim() || '@all',
      apiOrigin: String(wecom.apiOrigin || DEFAULT_WECOM_API_ORIGIN).trim().replace(/\/+$/, '')
    }
  };
}

export function toPublicUpstreamSyncConfig(config) {
  const wecom = config?.wecom || {};
  return {
    enabled: Boolean(config?.enabled),
    upstreamOrigin: String(config?.upstreamOrigin || DEFAULT_ORIGIN),
    upstreamUsername: String(config?.upstreamUsername || ''),
    hasPassword: Boolean(config?.upstreamPassword),
    passwordMasked: config?.upstreamPassword ? '已加密保存' : '',
    hasToken: Boolean(config?.upstreamToken),
    tokenMasked: maskTokenDisplay(config?.upstreamToken),
    intervalHours: Number(config?.intervalHours || 6),
    detailsMode: VALID_DETAILS_MODES.has(config?.detailsMode) ? config.detailsMode : 'first',
    reconcileCatalog: config?.reconcileCatalog !== false,
    wecom: {
      enabled: Boolean(wecom.enabled),
      notifyOn: VALID_NOTIFY_ON.has(wecom.notifyOn) ? wecom.notifyOn : 'always',
      mode: VALID_WECOM_MODES.has(wecom.mode) ? wecom.mode : 'webhook',
      hasWebhook: Boolean(wecom.webhookUrl),
      webhookMasked: maskWebhookUrl(wecom.webhookUrl),
      corpId: String(wecom.corpId || ''),
      agentId: String(wecom.agentId || ''),
      hasSecret: Boolean(wecom.secret),
      secretMasked: maskSecretDisplay(wecom.secret),
      toUser: String(wecom.toUser || '@all'),
      apiOrigin: String(wecom.apiOrigin || DEFAULT_WECOM_API_ORIGIN)
    }
  };
}

export function normalizeWecomInput(input, prevWecom = {}, { allowLocalOrigin = false, requireCompleteIfEnabled = true } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : Boolean(prevWecom.enabled);
  const notifyOn = src.notifyOn !== undefined ? String(src.notifyOn) : (prevWecom.notifyOn || 'always');
  const mode = src.mode !== undefined ? String(src.mode) : (prevWecom.mode || 'webhook');
  if (!VALID_NOTIFY_ON.has(notifyOn)) throw new HttpError(422, '企微通知策略无效');
  if (!VALID_WECOM_MODES.has(mode)) throw new HttpError(422, '企微通知模式仅支持 webhook 或 app');

  let webhookUrl = prevWecom.webhookUrl || '';
  if (src.clearWebhook === true) {
    webhookUrl = '';
  } else if (typeof src.webhookUrl === 'string' && src.webhookUrl.trim()) {
    webhookUrl = validateSyncTargetUrl(src.webhookUrl.trim(), {
      label: '企业微信 Webhook 地址',
      requireHttps: true,
      allowLocalOrigin
    }).href;
  }

  let secret = prevWecom.secret || '';
  if (src.clearSecret === true) {
    secret = '';
  } else if (typeof src.secret === 'string' && src.secret.trim()) {
    secret = src.secret.trim().slice(0, 256);
  }

  const corpId = src.corpId !== undefined ? String(src.corpId || '').trim().slice(0, 128) : String(prevWecom.corpId || '');
  const agentId = src.agentId !== undefined ? String(src.agentId || '').trim().slice(0, 32) : String(prevWecom.agentId || '');
  const toUser = src.toUser !== undefined
    ? (String(src.toUser || '').trim().slice(0, 256) || '@all')
    : (String(prevWecom.toUser || '').trim() || '@all');

  const apiOriginRaw = src.apiOrigin !== undefined ? String(src.apiOrigin || '').trim() : (prevWecom.apiOrigin || DEFAULT_WECOM_API_ORIGIN);
  const apiOrigin = validateSyncTargetUrl(apiOriginRaw || DEFAULT_WECOM_API_ORIGIN, {
    label: '企业微信 API 地址',
    requireHttps: true,
    allowLocalOrigin
  }).origin;

  if (requireCompleteIfEnabled && enabled) {
    if (mode === 'webhook') {
      if (!webhookUrl) throw new HttpError(422, '启用群机器人通知前请填写 Webhook 地址');
    } else {
      if (!corpId || !/^\d+$/.test(agentId) || !secret) {
        throw new HttpError(422, '启用自建应用通知前请填写完整的 CorpID、数字 AgentID 与 Secret');
      }
    }
  }

  return { enabled, notifyOn, mode, webhookUrl, corpId, agentId, secret, toUser, apiOrigin };
}

export function normalizeUpstreamSyncInput(input, prevConfig, { allowLocalOrigin = false } = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const enabled = src.enabled !== undefined ? Boolean(src.enabled) : Boolean(prevConfig.enabled);
  const originInput = src.upstreamOrigin !== undefined ? String(src.upstreamOrigin || '').trim() : prevConfig.upstreamOrigin;
  const upstreamOrigin = validateSyncTargetUrl(originInput || DEFAULT_ORIGIN, {
    label: '上游源站地址',
    requireHttps: false,
    allowLocalOrigin
  }).origin;

  let upstreamUsername = String(prevConfig.upstreamUsername || '').trim();
  if (src.upstreamUsername !== undefined) {
    upstreamUsername = String(src.upstreamUsername || '').trim();
    if (/[\r\n]/.test(upstreamUsername) || upstreamUsername.length > 254) {
      throw new HttpError(422, '源站登录账号格式无效');
    }
  }

  let upstreamPassword = String(prevConfig.upstreamPassword || '');
  if (src.clearPassword === true) {
    upstreamPassword = '';
  } else if (typeof src.upstreamPassword === 'string' && src.upstreamPassword.length > 0) {
    if (Buffer.byteLength(src.upstreamPassword, 'utf8') > 512) {
      throw new HttpError(422, '源站登录密码长度超出限制');
    }
    upstreamPassword = src.upstreamPassword;
  }

  let upstreamToken = prevConfig.upstreamToken || '';
  if (src.clearToken === true) {
    upstreamToken = '';
  } else if (typeof src.upstreamToken === 'string' && src.upstreamToken.trim()) {
    upstreamToken = src.upstreamToken.trim();
    if (/[\r\n]/.test(upstreamToken) || upstreamToken.length > 512) {
      throw new HttpError(422, '上游源站 Token 格式无效');
    }
  }

  const intervalRaw = src.intervalHours !== undefined ? Number(src.intervalHours) : Number(prevConfig.intervalHours || 6);
  if (!Number.isFinite(intervalRaw) || intervalRaw < 0.25 || intervalRaw > 168) {
    throw new HttpError(422, '同步周期须在 0.25–168 小时之间');
  }
  const intervalHours = Math.round(intervalRaw * 100) / 100;

  const detailsMode = src.detailsMode !== undefined ? String(src.detailsMode) : (prevConfig.detailsMode || 'first');
  if (!VALID_DETAILS_MODES.has(detailsMode)) {
    throw new HttpError(422, '详情抓取模式无效');
  }

  const reconcileCatalog = src.reconcileCatalog !== undefined
    ? Boolean(src.reconcileCatalog)
    : prevConfig.reconcileCatalog !== false;

  const wecom = normalizeWecomInput(src.wecom, prevConfig.wecom, {
    allowLocalOrigin,
    requireCompleteIfEnabled: true
  });

  if (enabled && !hasValidAuth({ upstreamToken, upstreamUsername, upstreamPassword })) {
    throw new HttpError(422, '启用定时同步前请先配置源站账号密码或登录 Token');
  }

  return {
    enabled,
    upstreamOrigin,
    upstreamUsername,
    upstreamPassword,
    upstreamToken,
    intervalHours,
    detailsMode,
    reconcileCatalog,
    wecom
  };
}

export function shouldSendWecomNotify(wecom, record) {
  if (!wecom?.enabled) return false;
  const mode = wecom.notifyOn || 'always';
  if (mode === 'always') return true;
  if (mode === 'error_only') return record.status !== 'ok';
  return (
    record.status !== 'ok' ||
    Number(record.importedCount || 0) > 0 ||
    Number(record.reconciledDisabled || 0) > 0 ||
    Number(record.reconciledRestored || 0) > 0
  );
}

const STATUS_LABELS = {
  ok: '成功',
  partial_failure: '部分失败',
  auth_expired: '凭证失效（401/403）',
  rate_limited: '触发限流（429）',
  error: '失败'
};

function truncateUtf8Bytes(str, maxBytes = 1900) {
  const clean = String(str ?? '');
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  let out = '';
  let used = 0;
  for (const ch of clean) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > maxBytes - 3) break;
    out += ch;
    used += len;
  }
  return `${out}...`;
}

export function formatBeijingTime(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  const ts = Number.isNaN(d.getTime()) ? Date.now() : d.getTime();
  // 固定东八区 (UTC+8)，输出 YYYY-MM-DD HH:mm:ss（不带时区后缀）
  const bj = new Date(ts + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${bj.getUTCFullYear()}-${pad(bj.getUTCMonth() + 1)}-${pad(bj.getUTCDate())} ${pad(bj.getUTCHours())}:${pad(bj.getUTCMinutes())}:${pad(bj.getUTCSeconds())}`;
}

export function formatWecomText({ siteName = 'MCII 节点共享', record }) {
  const triggerText = record.trigger === 'manual' ? '手动触发' : '定时任务';
  const statusText = STATUS_LABELS[record.status] || record.status || '未知';
  const durationSec = Math.max(0, Math.round(Number(record.durationMs || 0) / 1000 * 10) / 10);
  const timeText = formatBeijingTime(record.finishedAt || record.startedAt || new Date());
  const lines = [
    `【${siteName} · 源站同步结果】`,
    `状态：${statusText}`,
    `触发方式：${triggerText}`,
    `耗时：${durationSec} 秒`,
    `扫描来源：${Number(record.sourcesTotal || 0)} 个`,
    `新增/更新入库：${Number(record.importedCount || 0)} 个（检测变更 ${Number(record.sourcesChanged || 0)} 个）`,
    `目录对账：下架 ${Number(record.reconciledDisabled || 0)} 个 / 恢复 ${Number(record.reconciledRestored || 0)} 个`,
    `失败来源：${Number(record.sourcesFailed || 0)} 个`,
    `时间：${timeText}`
  ];
  if (record.tokenRefreshed) {
    lines.push('凭证状态：已自动重登续期');
  }
  if (record.error) {
    lines.push(`摘要：${String(record.error).slice(0, 180)}`);
  }
  return truncateUtf8Bytes(lines.join('\n'));
}

export const formatWecomMarkdown = formatWecomText;

export function createWecomNotifier({ fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const tokenCache = new Map();

  async function fetchJsonWithTimeout(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...options, signal: controller.signal });
      const text = await res.text().catch(() => '');
      let data = null;
      try { data = JSON.parse(text); } catch {}
      if (!res.ok) {
        throw new Error(`企微接口返回 HTTP ${res.status}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function getAppAccessToken(wecom, { forceRefresh = false } = {}) {
    const cacheKey = createHash('sha256')
      .update(`${wecom.apiOrigin}|${wecom.corpId}|${wecom.secret}`)
      .digest('hex');
    const cached = tokenCache.get(cacheKey);
    if (!forceRefresh && cached && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
      return cached.token;
    }
    const url = `${wecom.apiOrigin}/cgi-bin/gettoken?corpid=${encodeURIComponent(wecom.corpId)}&corpsecret=${encodeURIComponent(wecom.secret)}`;
    const data = await fetchJsonWithTimeout(url, { method: 'GET' });
    if (!data || Number(data.errcode) !== 0 || !data.access_token) {
      const msg = sanitizeSecretError(data?.errmsg || `errcode=${data?.errcode ?? 'unknown'}`, [wecom.secret]);
      throw new Error(`获取企业微信 access_token 失败：${msg}`);
    }
    const expiresInSec = Math.max(300, Number(data.expires_in || 7200));
    tokenCache.set(cacheKey, {
      token: String(data.access_token),
      expiresAt: Date.now() + expiresInSec * 1000
    });
    return String(data.access_token);
  }

  async function send({ wecom, text, markdown, allowLocalOrigin = false }) {
    if (!wecom || typeof wecom !== 'object') throw new HttpError(422, '缺少企业微信配置');
    const content = truncateUtf8Bytes(text ?? markdown ?? '');
    if (!content.trim()) throw new HttpError(422, '通知内容不能为空');
    if (wecom.mode === 'webhook') {
      const parsed = validateSyncTargetUrl(wecom.webhookUrl, {
        label: '企业微信 Webhook 地址',
        requireHttps: true,
        allowLocalOrigin
      });
      const data = await fetchJsonWithTimeout(parsed.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          msgtype: 'text',
          text: { content }
        })
      });
      if (!data || Number(data.errcode) !== 0) {
        const keyParam = parsed.searchParams.get('key') || '';
        const errMsg = sanitizeSecretError(data?.errmsg || `errcode=${data?.errcode ?? 'unknown'}`, [keyParam, wecom.webhookUrl]);
        throw new Error(`企业微信群机器人发送失败：${errMsg}`);
      }
      return { ok: true };
    }

    if (wecom.mode === 'app') {
      if (!wecom.corpId || !/^\d+$/.test(String(wecom.agentId || '')) || !wecom.secret) {
        throw new HttpError(422, '自建应用模式需填写 CorpID、数字 AgentID 与 Secret');
      }
      const apiOrigin = validateSyncTargetUrl(wecom.apiOrigin || DEFAULT_WECOM_API_ORIGIN, {
        label: '企业微信 API 地址',
        requireHttps: true,
        allowLocalOrigin
      }).origin;
      const appCfg = { ...wecom, apiOrigin };

      const sendWithToken = async token => {
        const sendUrl = `${apiOrigin}/cgi-bin/message/send?access_token=${encodeURIComponent(token)}`;
        return fetchJsonWithTimeout(sendUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            touser: appCfg.toUser || '@all',
            msgtype: 'text',
            agentid: Number(appCfg.agentId),
            text: { content }
          })
        });
      };

      let token = await getAppAccessToken(appCfg);
      let data = await sendWithToken(token);
      if (data && TOKEN_REFRESH_ERROR_CODES.has(Number(data.errcode))) {
        token = await getAppAccessToken(appCfg, { forceRefresh: true });
        data = await sendWithToken(token);
      }
      if (!data || Number(data.errcode) !== 0) {
        const errMsg = sanitizeSecretError(data?.errmsg || `errcode=${data?.errcode ?? 'unknown'}`, [appCfg.secret, token]);
        throw new Error(`企业微信应用消息发送失败：${errMsg}`);
      }
      return { ok: true };
    }

    throw new HttpError(422, '不支持的企业微信通知模式');
  }

  return { send, getAppAccessToken };
}

export function createUpstreamSyncService({
  db,
  dataKey = null,
  cacheDir = process.env.MCII_SYNC_CACHE_DIR || join(process.cwd(), 'data', 'sync-cache'),
  databaseUrl = process.env.MCII_DATABASE_URL || '',
  redisUrl = process.env.MCII_REDIS_URL || '',
  cachePrefix = process.env.MCII_CACHE_PREFIX || 'mcii-next:',
  loadSiteName = async () => 'MCII 节点共享',
  invalidateAll = async () => {},
  syncFn = syncOfficialNodes,
  importFn = importSnapshot,
  fetchImpl = globalThis.fetch,
  allowLocalOrigin = false,
  env = process.env,
  logger = console
}) {
  const notifier = createWecomNotifier({ fetchImpl });
  let cachedConfig = null;
  let configGen = 0;
  let configWriteChain = Promise.resolve();
  let runtime = emptyRuntimeState();

  function withConfigLock(fn) {
    const next = configWriteChain.then(fn, fn);
    configWriteChain = next.catch(() => {});
    return next;
  }
  let history = [];
  let initialized = false;
  let loadPromise = null;
  let schedulerActive = false;
  let timer = null;
  let activeRunPromise = null;
  let stopped = false;

  async function readSettingRow(key) {
    const { rows: [row] } = await db.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    return row?.value ?? null;
  }

  async function writeSettingRow(key, value) {
    await db.query(
      `INSERT INTO app_settings(key, value, updated_at) VALUES($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`,
      [key, JSON.stringify(value)]
    );
  }

  function hasSensitiveCredentials(cfg) {
    return Boolean(cfg?.upstreamToken || cfg?.upstreamPassword || cfg?.wecom?.webhookUrl || cfg?.wecom?.secret);
  }

  async function loadAll() {
    if (initialized) return;
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      // [P1] 数据库读取异常必须向上抛出，绝不能吞错后用环境变量默认值覆盖既有配置
      const storedCfg = await readSettingRow(SETTINGS_KEY);
      const storedState = await readSettingRow(STATE_KEY);

      if (storedCfg && typeof storedCfg === 'object') {
        cachedConfig = unsealUpstreamSyncConfig(dataKey, storedCfg);
      } else {
        cachedConfig = defaultConfigFromEnv(env);
        // 仅在配置了 dataKey 时才把 env 中的凭证加密落盘；无密钥时仅内存持有，绝不写明文
        if (hasSensitiveCredentials(cachedConfig) && dataKey) {
          await writeSettingRow(SETTINGS_KEY, sealUpstreamSyncConfig(dataKey, cachedConfig, { forcePlain: true }));
        }
      }

      if (storedState && typeof storedState === 'object') {
        runtime = {
          ...emptyRuntimeState(),
          ...(storedState.runtime || {}),
          running: false,
          startedAt: null
        };
        history = Array.isArray(storedState.history) ? storedState.history.slice(0, MAX_HISTORY) : [];
      }

      // 兼容已有 sync-state.json（避免容器重启或首次升级立即重复全拉）
      const fileState = readSyncState(cacheDir);
      if (!runtime.lastSyncedAt && fileState?.lastSyncedAt) {
        runtime.lastSyncedAt = fileState.lastSyncedAt;
        if (runtime.lastStatus === 'idle' && fileState.lastStatus) {
          runtime.lastStatus = fileState.lastStatus;
        }
      }
      initialized = true;
    })().finally(() => { loadPromise = null; });
    return loadPromise;
  }

  async function persistState() {
    const snapshot = {
      runtime: {
        ...runtime,
        running: false,
        startedAt: null
      },
      history: history.slice(0, MAX_HISTORY)
    };
    await writeSettingRow(STATE_KEY, snapshot).catch(err => {
      logger.warn?.(`[UPSTREAM-SYNC] 持久化状态失败: ${sanitizeErrorMessage(err)}`);
    });
  }

  function safeWriteSyncState(state) {
    try {
      writeSyncState(cacheDir, state);
    } catch (err) {
      logger.warn?.(`[UPSTREAM-SYNC] 写入 sync-state.json 失败: ${sanitizeErrorMessage(err)}`);
    }
  }

  function safeWriteImportedVersions(data) {
    try {
      writeImportedVersions(cacheDir, data);
    } catch (err) {
      logger.warn?.(`[UPSTREAM-SYNC] 写入 imported-versions.json 失败: ${sanitizeErrorMessage(err)}`);
    }
  }

  function computeNextRunAt(config) {
    if (!config?.enabled || !hasValidAuth(config)) return null;
    const intervalMs = Math.round(Math.min(168, Math.max(0.25, Number(config.intervalHours || 6))) * 3600 * 1000);
    // [P1] 以 max(lastSyncedAt, lastAttemptAt) 为基准计算下次执行时间，防止持续失败时每 60 秒高频重试告警
    const syncedMs = runtime.lastSyncedAt ? Date.parse(runtime.lastSyncedAt) : 0;
    const attemptMs = runtime.lastAttemptAt ? Date.parse(runtime.lastAttemptAt) : 0;
    const baseMs = Math.max(
      Number.isFinite(syncedMs) && syncedMs > 0 ? syncedMs : 0,
      Number.isFinite(attemptMs) && attemptMs > 0 ? attemptMs : 0
    );
    const nextMs = baseMs > 0 ? baseMs + intervalMs : Date.now() + intervalMs;
    return new Date(Math.max(Date.now() + 60000, nextMs)).toISOString();
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext() {
    clearTimer();
    // [P2] 遵守服务端 enableScheduler=false：未启动调度器时绝不挂起后台定时器
    if (stopped || !schedulerActive || !cachedConfig?.enabled || !hasValidAuth(cachedConfig)) {
      runtime.nextRunAt = null;
      return;
    }
    const nextIso = computeNextRunAt(cachedConfig);
    runtime.nextRunAt = nextIso;
    const delayMs = Math.max(60000, Date.parse(nextIso) - Date.now());
    timer = setTimeout(() => {
      timer = null;
      if (stopped || !schedulerActive) return;
      executeRun({ trigger: 'schedule', force: false }).catch(() => {});
    }, delayMs);
    timer?.unref?.();
  }

  async function getStatus() {
    await loadAll();
    return {
      config: toPublicUpstreamSyncConfig(cachedConfig),
      runtime: { ...runtime },
      history: history.slice(0, MAX_HISTORY)
    };
  }

  async function updateConfig(input) {
    await loadAll();
    return withConfigLock(async () => {
      const next = normalizeUpstreamSyncInput(input, cachedConfig, { allowLocalOrigin });
      // [P1] 未配置 MCII_DATA_KEY 时禁止明文落盘保存任何敏感凭据
      if (!dataKey && hasSensitiveCredentials(next)) {
        throw new HttpError(503, '服务端未配置 MCII_DATA_KEY，无法加密保存凭据');
      }
      const sealed = dataKey ? sealUpstreamSyncConfig(dataKey, next, { forcePlain: true }) : next;
      await writeSettingRow(SETTINGS_KEY, sealed);
      configGen += 1;
      cachedConfig = next;
      scheduleNext();
      await persistState();
      return {
        config: toPublicUpstreamSyncConfig(cachedConfig),
        runtime: { ...runtime },
        history: history.slice(0, MAX_HISTORY)
      };
    });
  }

  async function loginUpstream({ origin, username, password }) {
    const parsedOrigin = validateSyncTargetUrl(origin || DEFAULT_ORIGIN, {
      label: '上游源站地址',
      requireHttps: false,
      allowLocalOrigin
    });
    const cleanUser = String(username || '').trim();
    const cleanPass = String(password || '');
    if (!cleanUser || !cleanPass) {
      throw new HttpError(422, '请填写完整的源站登录账号与密码');
    }
    const loginUrl = `${parsedOrigin.origin}/api/auth/login`;
    const controller = new AbortController();
    const timerHandle = setTimeout(() => controller.abort(), 15000);
    let res;
    let text = '';
    try {
      res = await fetchImpl(loginUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'MCII-NodeHub-Sync/1.0'
        },
        body: JSON.stringify({ username: cleanUser, password: cleanPass }),
        redirect: 'error',
        signal: controller.signal
      });
      text = await res.text().catch(() => '');
    } catch (err) {
      const safeMsg = sanitizeSecretError(err, [cleanPass]);
      throw new Error(`源站账号登录请求失败: ${safeMsg}`);
    } finally {
      clearTimeout(timerHandle);
    }
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const detail = sanitizeSecretError(data?.error || `HTTP ${res.status}`, [cleanPass]);
      throw new Error(`源站账号登录失败 (HTTP ${res.status}): ${detail}`);
    }
    const newToken = String(data?.token || '').trim();
    if (!newToken || /[\r\n]/.test(newToken) || newToken.length > 512) {
      throw new Error('源站账号登录成功但未返回有效 Token');
    }
    return { token: newToken, origin: parsedOrigin.origin };
  }

  async function refreshTokenByLogin(input = {}) {
    await loadAll();
    if (!dataKey) {
      throw new HttpError(503, '服务端未配置 MCII_DATA_KEY，无法加密保存凭据');
    }
    const startGen = configGen;
    const baseCfg = structuredClone(cachedConfig);
    const src = input && typeof input === 'object' ? input : {};
    const targetOriginRaw = src.upstreamOrigin !== undefined
      ? String(src.upstreamOrigin || '').trim()
      : baseCfg.upstreamOrigin;
    const username = src.upstreamUsername !== undefined
      ? String(src.upstreamUsername || '').trim()
      : String(baseCfg.upstreamUsername || '').trim();
    if (/[\r\n]/.test(username) || username.length > 254) {
      throw new HttpError(422, '源站登录账号格式无效');
    }
    const hasNewPass = typeof src.upstreamPassword === 'string' && src.upstreamPassword.length > 0;
    const password = hasNewPass
      ? src.upstreamPassword
      : String(baseCfg.upstreamPassword || '');
    if (hasNewPass && Buffer.byteLength(password, 'utf8') > 512) {
      throw new HttpError(422, '源站登录密码长度超出限制');
    }
    if (!username || !password) {
      throw new HttpError(422, '请填写源站登录账号与密码后再试');
    }
    let loginResult;
    try {
      loginResult = await loginUpstream({ origin: targetOriginRaw, username, password });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, sanitizeSecretError(err, [password]));
    }
    return withConfigLock(async () => {
      if (configGen !== startGen) {
        throw new HttpError(409, '同步配置已在登录验证期间发生变更，请刷新后重试');
      }
      const next = {
        ...cachedConfig,
        upstreamOrigin: loginResult.origin,
        upstreamUsername: username,
        upstreamPassword: password,
        upstreamToken: loginResult.token
      };
      await writeSettingRow(SETTINGS_KEY, sealUpstreamSyncConfig(dataKey, next, { forcePlain: true }));
      configGen += 1;
      cachedConfig = next;
      scheduleNext();
      await persistState();
      return {
        config: toPublicUpstreamSyncConfig(cachedConfig),
        runtime: { ...runtime },
        history: history.slice(0, MAX_HISTORY)
      };
    });
  }

  async function executeRun({ trigger = 'manual', force = false } = {}) {
    await loadAll();
    if (runtime.running) {
      throw new HttpError(409, '同步任务正在执行中，请稍候查看结果');
    }
    if (!hasValidAuth(cachedConfig)) {
      throw new HttpError(422, '请先配置源站账号密码或登录 Token');
    }

    let runConfigGen = configGen;
    const cfgSnapshot = structuredClone(cachedConfig);
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const runId = `sync-${startedMs}`;
    runtime = {
      ...runtime,
      running: true,
      startedAt,
      lastAttemptAt: startedAt,
      lastStatus: 'running',
      lastTrigger: trigger,
      lastError: null
    };

    const job = (async () => {
      let activeToken = cfgSnapshot.upstreamToken || '';
      let tokenPersistError = null;
      let record = {
        id: runId,
        trigger,
        startedAt,
        finishedAt: null,
        durationMs: 0,
        status: 'error',
        sourcesTotal: 0,
        sourcesChanged: 0,
        importedCount: 0,
        reconciledDisabled: 0,
        reconciledRestored: 0,
        sourcesFailed: 0,
        tokenRefreshed: false,
        notifyStatus: 'skipped',
        notifyError: null,
        error: null
      };

      async function performReloginAndPersist() {
        const res = await loginUpstream({
          origin: cfgSnapshot.upstreamOrigin,
          username: cfgSnapshot.upstreamUsername,
          password: cfgSnapshot.upstreamPassword
        });
        activeToken = res.token;
        cfgSnapshot.upstreamToken = res.token;
        await withConfigLock(async () => {
          if (!cachedConfig || configGen !== runConfigGen) {
            // 管理员已在同步运行期间更新了配置/账号，绝不用旧快照登录结果覆盖新配置
            record.tokenRefreshed = false;
            return;
          }
          const nextCfg = {
            ...cachedConfig,
            upstreamToken: res.token
          };
          if (dataKey) {
            try {
              await writeSettingRow(SETTINGS_KEY, sealUpstreamSyncConfig(dataKey, nextCfg, { forcePlain: true }));
              configGen += 1;
              runConfigGen = configGen;
              cachedConfig = nextCfg;
              record.tokenRefreshed = true;
              tokenPersistError = null;
            } catch (err) {
              tokenPersistError = err;
              record.tokenRefreshed = false;
              logger.warn?.(`[UPSTREAM-SYNC] 持久化续期 Token 失败: ${sanitizeErrorMessage(err)}`);
            }
          } else {
            configGen += 1;
            runConfigGen = configGen;
            cachedConfig = nextCfg;
            record.tokenRefreshed = true;
          }
        });
      }

      try {
        mkdirSync(cacheDir, { recursive: true });
        if (!activeToken && cfgSnapshot.upstreamUsername && cfgSnapshot.upstreamPassword) {
          await performReloginAndPersist();
        }
        const runSyncOnce = () => syncFn({
          origin: cfgSnapshot.upstreamOrigin,
          outDir: cacheDir,
          token: activeToken,
          detailsMode: cfgSnapshot.detailsMode,
          concurrency: 2,
          intervalMs: 150,
          bundleExport: false,
          force: Boolean(force),
          fetchImpl,
          logger
        });

        let syncRes;
        try {
          syncRes = await runSyncOnce();
        } catch (syncErr) {
          if (
            classifySyncError(syncErr) === 'auth_expired' &&
            cfgSnapshot.upstreamUsername &&
            cfgSnapshot.upstreamPassword
          ) {
            await performReloginAndPersist();
            syncRes = await runSyncOnce();
          } else {
            throw syncErr;
          }
        }

        const importedBefore = readImportedVersions(cacheDir);
        const pending = computePendingImports(cacheDir, importedBefore);
        const changedFromSync = Array.isArray(syncRes?.changedSourceFiles) ? syncRes.changedSourceFiles : [];
        const mergedFiles = [...new Set([...pending.pendingFiles.map(x => x.path), ...changedFromSync])];
        // [P2] 无变更周期跳过冗余目录对账写库，仅在 force 或活跃目录变更时执行对账
        const shouldReconcile = Boolean(
          cfgSnapshot.reconcileCatalog &&
          syncRes?.catalogComplete === true &&
          syncRes?.activeCatalogPath &&
          (Boolean(force) || pending.activeCatalogChanged)
        );
        const shouldImport = mergedFiles.length > 0 || pending.userConfigsChanged || shouldReconcile;

        record.sourcesTotal = Number(syncRes?.summary?.sourcesTotal || 0);
        record.sourcesChanged = mergedFiles.length;
        record.sourcesFailed = Number(syncRes?.summary?.sourcesFailed || 0);

        if (shouldImport) {
          const importRes = await importFn({
            sourceFiles: mergedFiles,
            userConfigsPath: pending.userConfigsChanged ? (syncRes?.userConfigsPath || pending.userConfigsPath) : '',
            reconcileCatalogPath: shouldReconcile ? syncRes.activeCatalogPath : '',
            databaseUrl,
            dataKeyRaw: dataKey ? dataKey.toString('hex') : '',
            redisUrl,
            cachePrefix,
            ownerMode: 'preserve',
            preserveMaxUsers: false,
            ensureSchema: false,
            dryRun: false,
            logger
          });
          record.importedCount = Number(importRes?.importedCount || 0);
          record.reconciledDisabled = Number(importRes?.reconciledDisabled || 0);
          record.reconciledRestored = Number(importRes?.reconciledRestored || 0);
          safeWriteImportedVersions(pending.nextImportedState);
          await invalidateAll().catch(() => {});
        }

        const catalogIncomplete = syncRes?.catalogComplete === false;
        record.status = (record.sourcesFailed > 0 || catalogIncomplete || tokenPersistError) ? 'partial_failure' : 'ok';
        const errParts = [];
        if (record.sourcesFailed > 0) errParts.push(`有 ${record.sourcesFailed} 个来源拉取失败`);
        if (catalogIncomplete) errParts.push('目录分页未完整结束，已跳过下架对账');
        if (tokenPersistError) errParts.push(`续期凭证持久化失败: ${sanitizeErrorMessage(tokenPersistError)}`);
        if (errParts.length) record.error = errParts.join('；');
        if (record.status === 'ok') {
          runtime.lastSyncedAt = syncRes?.syncedAt || new Date().toISOString();
        }
        safeWriteSyncState({
          ...(readSyncState(cacheDir) || {}),
          ...(record.status === 'ok' ? { lastSyncedAt: runtime.lastSyncedAt } : {}),
          lastAttemptAt: startedAt,
          lastStatus: record.status,
          lastChangedCount: record.sourcesChanged,
          lastFailedSources: record.sourcesFailed,
          lastTotalSources: record.sourcesTotal,
          lastError: record.error
        });
      } catch (err) {
        const cls = classifySyncError(err);
        record.status = cls === 'auth_expired' ? 'auth_expired' : (cls === 'rate_limited' ? 'rate_limited' : 'error');
        record.error = sanitizeSecretError(err, [cfgSnapshot.upstreamToken, cfgSnapshot.upstreamPassword, cfgSnapshot.wecom?.webhookUrl, cfgSnapshot.wecom?.secret]);
        safeWriteSyncState({
          ...(readSyncState(cacheDir) || {}),
          lastAttemptAt: startedAt,
          lastStatus: record.status,
          lastError: record.error
        });
      } finally {
        const finishedMs = Date.now();
        record.finishedAt = new Date(finishedMs).toISOString();
        record.durationMs = Math.max(0, finishedMs - startedMs);

        // [P1] 无论同步、通知或写盘是否抛错，始终释放 running 锁、记录历史并重新调度
        if (shouldSendWecomNotify(cfgSnapshot.wecom, record)) {
          try {
            const siteName = await loadSiteName().catch(() => 'MCII 节点共享');
            const text = formatWecomText({ siteName, record });
            await notifier.send({ wecom: cfgSnapshot.wecom, text, allowLocalOrigin });
            record.notifyStatus = 'sent';
            runtime.lastNotifyStatus = 'sent';
            runtime.lastNotifyAt = new Date().toISOString();
            runtime.lastNotifyError = null;
          } catch (err) {
            const safeErr = sanitizeSecretError(err, [cfgSnapshot.wecom?.webhookUrl, cfgSnapshot.wecom?.secret]);
            record.notifyStatus = 'failed';
            record.notifyError = safeErr;
            runtime.lastNotifyStatus = 'failed';
            runtime.lastNotifyAt = new Date().toISOString();
            runtime.lastNotifyError = safeErr;
          }
        } else {
          record.notifyStatus = 'skipped';
          runtime.lastNotifyStatus = 'skipped';
          runtime.lastNotifyError = null;
        }

        runtime = {
          ...runtime,
          running: false,
          startedAt: null,
          lastStatus: record.status,
          lastError: record.error
        };
        history = [record, ...history].slice(0, MAX_HISTORY);
        scheduleNext();
        await persistState();
      }
    })();

    const settled = job.catch(err => {
      logger.warn?.(`[UPSTREAM-SYNC] 后台同步任务未预期异常: ${sanitizeErrorMessage(err)}`);
    }).finally(() => {
      if (activeRunPromise === settled) activeRunPromise = null;
    });
    activeRunPromise = settled;

    return {
      status: 202,
      payload: {
        config: toPublicUpstreamSyncConfig(cachedConfig),
        runtime: { ...runtime },
        history: history.slice(0, MAX_HISTORY)
      }
    };
  }

  async function testNotify(wecomOverride = null) {
    await loadAll();
    const mergedWecom = normalizeWecomInput(wecomOverride, cachedConfig.wecom, {
      allowLocalOrigin,
      requireCompleteIfEnabled: false
    });
    if (mergedWecom.mode === 'webhook' && !mergedWecom.webhookUrl) {
      throw new HttpError(422, '请先填写企业微信 Webhook 地址');
    }
    if (mergedWecom.mode === 'app' && (!mergedWecom.corpId || !/^\d+$/.test(mergedWecom.agentId) || !mergedWecom.secret)) {
      throw new HttpError(422, '请先填写完整的企业微信 CorpID、数字 AgentID 与 Secret');
    }
    const siteName = await loadSiteName().catch(() => 'MCII 节点共享');
    const text = [
      `【${siteName} · 企业微信通知测试】`,
      '状态：连通正常',
      `模式：${mergedWecom.mode === 'webhook' ? '群机器人 Webhook' : '企业微信自建应用'}`,
      `时间：${formatBeijingTime(new Date())}`
    ].join('\n');
    try {
      await notifier.send({ wecom: mergedWecom, text, allowLocalOrigin });
      return { ok: true, message: '企业微信测试通知已送达' };
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, sanitizeSecretError(err, [mergedWecom.webhookUrl, mergedWecom.secret]));
    }
  }

  async function startScheduler() {
    stopped = false;
    schedulerActive = true;
    await loadAll();
    scheduleNext();
  }

  function stopScheduler() {
    stopped = true;
    schedulerActive = false;
    clearTimer();
    runtime.nextRunAt = null;
  }

  async function waitForIdle() {
    if (activeRunPromise) await activeRunPromise.catch(() => {});
  }

  return {
    getStatus,
    updateConfig,
    refreshTokenByLogin,
    triggerRun: opts => executeRun({ trigger: 'manual', force: Boolean(opts?.force) }),
    testNotify,
    startScheduler,
    stopScheduler,
    waitForIdle
  };
}
