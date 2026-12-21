import { createServer } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { gzip, gzipSync, gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { createClient } from 'redis';
import bcrypt from 'bcryptjs';
import ipaddr from 'ipaddr.js';
import { parse as parseYaml } from 'yaml';
import { countryOf, fetchUpstream, validatedUpstream } from './net.js';
import { cleanQuota, defaultFilterKeywords, filterKeywords, HttpError, maxBody, normalizeNodes } from './nodes.js';
import { migrateLegacyProfile, officialProfile, renderProfile, validateProfile } from './profiles.js';
import { rememberNodes, resolveSelections, rebaseSelections } from './compositions.js';
import { oauthRoutes } from './oauth.js';
import { ensureEncryption, parseDataKey, PURPOSES, sealBuffer, sealText, unsealAppSecrets, unsealBuffer, unsealText } from './crypto.js';
import { isSmtpReady, normalizeSmtpSettings, sendSmtpMail } from './mailer.js';
import { detectExportFormat, renderV2raySubscription } from './export-v2ray.js';
import { cleanEmail, checkPasswordPolicy, createAuthHandlers, verifyEmailCode } from './auth-routes.js';
import { createAdminHandlers } from './admin-routes.js';
import { createUpstreamSyncService } from './upstream-sync.js';
import {
  buildDownloadSources,
  downloadReleaseAssetToLocal,
  normalizeClientRelease,
  resolveUploadedBinary,
  sealReleaseSecrets,
  streamUploadBinary,
  syncGithubRelease,
  unsealReleaseSecrets,
  uploadToR2
} from './release-dist.js';

const zip = promisify(gzip);
const unzip = promisify(gunzip);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const tokenFormat = /^[a-f0-9]{32}([a-f0-9]{32})?$/;
const hash = value => createHash('sha256').update(value).digest();
const tempToken = () => randomBytes(32).toString('hex');
const passwordBytes = password => hash(password).toString('base64').replace(/=+$/,'');
const twoHours = 2 * 60 * 60 * 1000;
const defaultMaxCompositionSources = 30;
const maxCompositionNodes = 2000;
const refreshBatchTimeoutMs = 60000;
const testTicketSeconds = 12 * 60 * 60;
const cutoff = testTicketSeconds * 1000;
const testWindow = 7;
const detailPageSize = 50;
const detailReporterLimit = 40;
const webFiles={
  '/':['portal.html','text/html; charset=utf-8'],
  '/app':['index.html','text/html; charset=utf-8'],
  '/style.css':['style.css','text/css; charset=utf-8'],
  '/tauri.js':['tauri.js','text/javascript; charset=utf-8'],
  '/web.js':['web.js','text/javascript; charset=utf-8'],
  '/components.js':['components.js','text/javascript; charset=utf-8'],
  '/app.js':['app.js','text/javascript; charset=utf-8'],
  '/admin':['admin.html','text/html; charset=utf-8'],
  '/admin.css':['admin.css','text/css; charset=utf-8'],
  '/admin.js':['admin.js','text/javascript; charset=utf-8'],
  '/portal.css':['portal.css','text/css; charset=utf-8'],
  '/portal.js':['portal.js','text/javascript; charset=utf-8'],
  '/icons.js':['icons.js','text/javascript; charset=utf-8'],
  '/flags.js':['flags.js','text/javascript; charset=utf-8'],
  '/qr.js':['qr.js','text/javascript; charset=utf-8'],
  '/pagination.js':['pagination.js','text/javascript; charset=utf-8'],
  '/favicon.svg':['favicon.svg','image/svg+xml; charset=utf-8'],
  '/favicon.ico':['favicon.ico','image/x-icon'],
  '/assets/mcii-logo-mark.svg':['assets/mcii-logo-mark.svg','image/svg+xml; charset=utf-8'],
  '/assets/mcii-logo-lockup.svg':['assets/mcii-logo-lockup.svg','image/svg+xml; charset=utf-8'],
  '/all-nodes.css':['all-nodes.css','text/css; charset=utf-8'],
  '/all-nodes.js':['all-nodes.js','text/javascript; charset=utf-8']
};
const isWebClient=req=>String(req.headers['x-mcii-client'] || '').trim().toLowerCase()==='web';
const stripExitQualityFromDetails=payload=>({
  ...payload,
  nodes:(payload.nodes || []).map(node=>{
    if (!node?.exitRegion || typeof node.exitRegion!=='object') return node;
    const {quality,...rest}=node.exitRegion;
    return {...node,exitRegion:Object.keys(rest).length ? rest : null};
  })
});
function parseProxyGroupsFromYaml(rawYaml) {
  let doc;
  try {
    doc=parseYaml(rawYaml);
  } catch {
    throw new HttpError(422,'解析策略组配置失败');
  }
  const kinds={
    DIRECT:'Direct',
    REJECT:'Reject',
    'REJECT-DROP':'Reject',
    PASS:'Direct',
    COMPATIBLE:'Direct'
  };
  if (Array.isArray(doc?.proxies)) {
    for (const p of doc.proxies) {
      if (p && typeof p.name==='string' && p.name) {
        kinds[p.name]=typeof p.type==='string' && p.type ? p.type : 'Proxy';
      }
    }
  }
  const kindMap={
    select:'Selector',
    'url-test':'URLTest',
    fallback:'Fallback',
    'load-balance':'LoadBalance',
    relay:'Relay'
  };
  const groups=[];
  if (Array.isArray(doc?.['proxy-groups'])) {
    for (const g of doc['proxy-groups']) {
      if (!g || typeof g.name!=='string' || !g.name) continue;
      const rawType=String(g.type || 'select').toLowerCase();
      const kind=kindMap[rawType] || 'Selector';
      const all=Array.isArray(g.proxies)
        ? g.proxies.filter(v=>typeof v==='string' && v)
        : [];
      kinds[g.name]=kind;
      groups.push({name:g.name,kind,now:all[0] || null,all});
    }
  }
  return {groups,delays:{},kinds};
}

function resolveDesktopBinary(release = null) {
  const uploaded = resolveUploadedBinary(release);
  if (uploaded) return uploaded;
  for (const rel of ['../src-tauri/target/release/mcii-desktop.exe', '../src-tauri/target/debug/mcii-desktop.exe']) {
    const file = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(file)) return file;
  }
  return null;
}

function createRateLimitTransform(bytesPerSecond) {
  if (!bytesPerSecond || bytesPerSecond <= 0) return null;
  let startedAt = Date.now();
  let sentBytes = 0;
  let timer = null;
  return new Transform({
    transform(chunk, _encoding, callback) {
      sentBytes += chunk.length;
      const expectedMs = (sentBytes / bytesPerSecond) * 1000;
      const elapsedMs = Date.now() - startedAt;
      const waitMs = Math.ceil(expectedMs - elapsedMs);
      if (waitMs > 5) {
        timer = setTimeout(() => {
          timer = null;
          callback(null, chunk);
        }, Math.min(waitMs, 2000));
      } else {
        callback(null, chunk);
      }
    },
    destroy(err, callback) {
      if (timer) { clearTimeout(timer); timer = null; }
      callback(err);
    }
  });
}


const syncProviderRetest=`
  WITH retest AS (
    SELECT s.id,s.version,r.tested_at,r.country,
      CASE WHEN s.provider_version=s.version THEN s.provider_nodes || r.node_results
           ELSE r.node_results END AS samples
    FROM sources s JOIN usage_reports r ON r.source_id=s.id AND r.account_id=s.owner_id
    WHERE ($1::uuid IS NULL OR s.id=$1) AND s.enabled AND r.source_version=s.version
      AND r.node_results<>'{}'
      AND (s.provider_version=s.version OR r.passed+r.failed=cardinality(s.fingerprints))
      AND r.tested_at>s.provider_tested_at
  )
  UPDATE sources s SET provider_nodes=r.samples,provider_passed=(
      SELECT count(*)::int FROM jsonb_each(r.samples) AS n WHERE n.value->>'outcome'='pass'
    ),provider_total=cardinality(s.fingerprints),provider_tested_at=r.tested_at,
    provider_country=r.country,provider_version=s.version
  FROM retest r WHERE s.id=r.id AND s.version=r.version AND r.tested_at>s.provider_tested_at
`;

const recomputeSourceRank=`
  WITH recent_users AS (
    SELECT u.passed, u.failed,
      CASE
        WHEN u.tested_at > now() - interval '24 hours' THEN 1.0::double precision
        WHEN u.tested_at > now() - interval '3 days' THEN 0.80::double precision
        ELSE 0.55::double precision
      END AS w_age
    FROM usage_reports u
    JOIN sources s0 ON s0.id=u.source_id
    WHERE u.source_id=$1 AND u.source_version=$2 AND u.account_id<>s0.owner_id
      AND u.tested_at>now()-interval '${testWindow} days'
    ORDER BY u.tested_at DESC LIMIT ${detailReporterLimit}
  ),
  user_agg AS (
    SELECT count(*)::double precision AS reporters,
      coalesce(sum(passed * w_age), 0)::double precision AS w_passed,
      coalesce(sum((passed + failed) * w_age), 0)::double precision AS w_total
    FROM recent_users
  ),
  provider_retest AS (
    SELECT r.passed, r.failed, r.tested_at
    FROM usage_reports r
    JOIN sources s0 ON s0.id=r.source_id
    WHERE r.source_id=$1 AND r.source_version=$2 AND r.account_id=s0.owner_id
      AND r.tested_at>now()-interval '${testWindow} days'
    LIMIT 1
  ),
  src_ctx AS (
    SELECT s.*,
      (SELECT count(DISTINCT sub.owner_id)::double precision FROM subscriptions sub
       WHERE sub.source_ids @> ARRAY[s.id] AND sub.owner_id <> s.owner_id) AS active_users,
      (SELECT avg(nr.delay)::double precision FROM node_reports nr
       WHERE nr.node_id = ANY(s.fingerprints) AND nr.account_id <> s.owner_id
         AND nr.outcome='pass' AND nr.delay IS NOT NULL
         AND nr.tested_at > now() - interval '${testWindow} days') AS user_avg_delay,
      (SELECT avg((e.value->>'delay')::double precision) FROM jsonb_each(coalesce(s.provider_nodes,'{}'::jsonb)) e
       WHERE s.provider_version=s.version AND e.value->>'outcome'='pass' AND (e.value->>'delay') ~ '^\\d+$') AS prov_avg_delay,
      (SELECT avg(LEAST(100.0, GREATEST(0.0, (e.value->'quality'->>'qualityScore')::double precision))) / 100.0
       FROM jsonb_each(coalesce(s.exit_regions,'{}'::jsonb)) e
       WHERE (e.value->'quality'->>'qualityScore') ~ '^\\d+(\\.\\d+)?$') AS avg_quality
    FROM sources s
    WHERE s.id=$1 AND s.version=$2
  ),
  calc AS (
    SELECT s.id, s.version, s.node_count, s.provider_version, s.provider_passed,
      s.active_users, ua.reporters, ua.w_total,
      COALESCE(s.user_avg_delay, s.prov_avg_delay) AS avg_delay,
      s.avg_quality,
      CASE WHEN ua.w_total > 0 THEN (ua.w_passed + 0.75) / (ua.w_total + 1.0) ELSE NULL END AS u_rate,
      (ua.reporters / (ua.reporters + 0.6)) AS confidence,
      CASE WHEN s.provider_version=s.version AND s.provider_total>0 THEN
        (s.provider_passed::double precision / s.provider_total::double precision) *
        CASE
          WHEN s.provider_tested_at > now() - interval '24 hours' THEN 1.0
          WHEN s.provider_tested_at > now() - interval '3 days' THEN 0.92
          WHEN s.provider_tested_at > now() - interval '7 days' THEN 0.82
          ELSE 0.70
        END
      ELSE NULL END AS pub_rate,
      CASE WHEN pr.tested_at IS NOT NULL AND (pr.passed + pr.failed) > 0 THEN
        (pr.passed::double precision / (pr.passed + pr.failed)::double precision) *
        CASE
          WHEN pr.tested_at > now() - interval '24 hours' THEN 1.0
          WHEN pr.tested_at > now() - interval '3 days' THEN 0.90
          ELSE 0.78
        END
      ELSE NULL END AS retest_rate
    FROM src_ctx s
    CROSS JOIN user_agg ua
    LEFT JOIN provider_retest pr ON true
  ),
  combined AS (
    SELECT id, version, node_count, provider_version, provider_passed, active_users, reporters,
      avg_delay, avg_quality,
      CASE
        WHEN retest_rate IS NOT NULL AND pub_rate IS NOT NULL THEN (0.65 * retest_rate + 0.35 * pub_rate)
        ELSE coalesce(retest_rate, pub_rate)
      END AS p_rate,
      u_rate, confidence, w_total
    FROM calc
  ),
  scored AS (
    SELECT id, version, node_count, provider_version, provider_passed, active_users, reporters, avg_delay, avg_quality,
      u_rate, w_total, p_rate,
      CASE
        WHEN u_rate IS NOT NULL AND w_total > 0 AND p_rate IS NOT NULL THEN
          ((0.85 * confidence) / (0.85 * confidence + 0.15)) * u_rate +
          (1.0 - ((0.85 * confidence) / (0.85 * confidence + 0.15))) * p_rate
        WHEN u_rate IS NOT NULL AND w_total > 0 THEN (0.75 + 0.25 * confidence) * u_rate
        WHEN p_rate IS NOT NULL THEN 0.72 * p_rate
        ELSE 0.0
      END AS r_pass
    FROM combined
  ),
  factors AS (
    SELECT id, version, r_pass,
      CASE
        WHEN u_rate IS NOT NULL AND w_total > 0 THEN round(node_count::double precision * r_pass)
        WHEN provider_version=version THEN LEAST(provider_passed::double precision, round(node_count::double precision * COALESCE(p_rate, 0.0)))
        ELSE 0.0
      END AS est_usable,
      CASE WHEN avg_delay IS NOT NULL THEN
        LEAST(1.0, GREATEST(0.10, 1.0 / (1.0 + GREATEST(0.0, avg_delay - 100.0) / 550.0)))
      ELSE 0.50 END AS s_latency,
      COALESCE(avg_quality, 0.55) AS s_quality,
      (0.55 * (active_users / (active_users + 8.0)) + 0.45 * (reporters / (reporters + 3.0))) AS s_community
    FROM scored
  )
  UPDATE sources s SET rank_version=$2, rank_tested_at=now(),
    rank_score=LEAST(10000, GREATEST(0, round(10000 *
      (CASE WHEN f.est_usable < 1 OR f.r_pass <= 0 THEN 0.0
            WHEN f.r_pass < 0.15 THEN f.r_pass / 0.15
            ELSE 1.0 END) *
      (0.38 * f.r_pass
       + 0.22 * LEAST(1.0, ln(1.0 + GREATEST(0.0, f.est_usable)) / ln(61.0))
       + 0.16 * f.s_latency
       + 0.10 * f.s_quality
       + 0.14 * f.s_community)
    )::int))
  FROM factors f WHERE s.id=f.id AND s.version=f.version
`;

function extractExitCountries(exitRegions) {
  if (!exitRegions || typeof exitRegions !== 'object') return [];
  const set = new Set();
  for (const val of Object.values(exitRegions)) {
    const code = typeof val?.country === 'string' ? val.country.trim().toUpperCase() : '';
    if (/^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'ZZ') set.add(code);
  }
  return [...set].sort();
}

const reqContext = new AsyncLocalStorage();
const cardColumns = `s.id,s.title,s.kind,s.version,s.enabled,s.is_private,s.created_at,s.updated_at,s.fetched_at,
  s.takedown_at AS "takedownAt",s.takedown_reason AS "takedownReason",s.last_refresh_error AS "lastRefreshError",
  s.node_count,
  a.display_name AS provider,
  CASE WHEN a.avatar_version>0 OR a.avatar IS NOT NULL THEN '/api/avatars/' || a.id || '?v=' || GREATEST(1,a.avatar_version) ELSE NULL END AS provider_avatar,
  s.owner_id,
  s.provider_passed,s.provider_total,s.provider_tested_at,s.provider_country,s.provider_version,
  s.max_users,s.quota,
  (SELECT count(*)::int FROM source_shares sh WHERE sh.source_id=s.id) AS share_count,
  (SELECT count(DISTINCT sub.owner_id)::int FROM subscriptions sub
   WHERE sub.source_ids @> ARRAY[s.id] AND sub.owner_id <> s.owner_id) AS active_users`;

function parseMaxUsers(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 100000) {
    throw new HttpError(422, '使用人数上限须为 1–100000 的整数');
  }
  return num;
}

function text(value, max, label) {
  if (typeof value!=='string' || !value.trim() || value.trim().length>max) throw new HttpError(422,`${label}无效`);
  return value.trim();
}

async function bodyOf(req) {
  const chunks=[];
  let size=0;
  for await (const chunk of req) {
    size+=chunk.length;
    if (size > 2 * maxBody + 6 * 1024 * 1024) throw new HttpError(413,'请求内容过大');
    chunks.push(chunk);
  }
  try {
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!body || Array.isArray(body) || typeof body!=='object') throw new Error();
    return body;
  } catch { throw new HttpError(400,'请求格式有误'); }
}

function send(res, status, payload, headers={}) {
  if (status===204 || status===304) {
    res.writeHead(status,{ 'Cache-Control':'no-store', ...headers });
    return res.end();
  }
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const req = reqContext.getStore();
  if (req && jsonBuf.length >= 1024 && acceptsGzip(req) && !headers['Content-Encoding']) {
    const gz = gzipSync(jsonBuf);
    res.writeHead(status,{
      'Content-Type':'application/json; charset=utf-8',
      'Cache-Control':'no-store',
      'Content-Encoding':'gzip',
      'Vary':'Accept-Encoding',
      'Content-Length':gz.length,
      ...headers
    });
    return res.end(gz);
  }
  res.writeHead(status,{ 'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store', ...headers });
  res.end(jsonBuf);
}

function normalizeSafeHttpUrl(raw, maxLen = 240) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen) return '';
  try {
    const u = new URL(trimmed);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) {
      return u.toString();
    }
  } catch {}
  return '';
}

const PROMO_BOT_RE = /bot|crawl|spider|slurp|mediapartners|facebookexternalhit|whatsapp|telegram|discord|twitterbot|linkedinbot|bingpreview|duckduckbot|baiduspider|yandex|sogou|bytespider|petalbot|semrush|ahrefs|mj12bot|dotbot|gptbot|claudebot|oai-searchbot|google-inspectiontool|lighthouse|pagespeed|headlesschrome|phantomjs|playwright|puppeteer|selenium|webdriver|curl|wget|python-requests|python-urllib|httpx|aiohttp|go-http-client|okhttp|axios|node-fetch|undici|java\/|libwww|scrapy|httpclient|postman|insomnia|uptimerobot|statuscake|pingdom|monitor/i;

function classifyPromoVisitor(req, url) {
  if (req.method === 'HEAD') return { isBot: true, reason: 'head' };
  const ua = String(req.headers['user-agent'] || '').trim();
  if (!ua || ua.length < 12) return { isBot: true, reason: 'empty_ua' };
  if (PROMO_BOT_RE.test(ua)) return { isBot: true, reason: 'ua_bot' };
  const purpose = String(req.headers['sec-purpose'] || req.headers['purpose'] || '').toLowerCase();
  if (purpose.includes('prefetch') || purpose.includes('preview')) return { isBot: true, reason: 'prefetch' };
  if (url.searchParams.get('h') !== '1' && !req.headers['accept-language']) return { isBot: true, reason: 'no_lang' };
  return { isBot: false, reason: 'human' };
}

function avatarUrlFor(row) {
  if (row?.avatar_version > 0 || row?.avatar) {
    return `/api/avatars/${row.id}?v=${Math.max(1, Number(row.avatar_version || 1))}`;
  }
  return null;
}

function decodeLegacyDataAvatar(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^data:(image\/(?:webp|png|jpeg|gif));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) return null;
  return { mime: m[1], bytes: Buffer.from(m[2], 'base64') };
}

function acceptsGzip(req) {
  return (req.headers['accept-encoding'] ?? '').split(',').some(entry=>{
    const [coding,quality]=entry.toLowerCase().split(';').map(part=>part.trim());
    return coding==='gzip' && (quality===undefined || /^q=/.test(quality) && Number(quality.slice(2))>0);
  });
}

function parseTrustedProxies(raw) {
  const entries = [];
  for (const part of String(raw || '').split(',').map(v => v.trim()).filter(Boolean)) {
    try {
      if (part.includes('/')) {
        entries.push(ipaddr.parseCIDR(part));
      } else if (ipaddr.isValid(part)) {
        const addr = ipaddr.process(part);
        entries.push([addr, addr.kind() === 'ipv4' ? 32 : 128]);
      }
    } catch {}
  }
  return entries;
}

export function isLocalHostName(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local')) return true;
  const ipv4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

export function normalizeOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function isTrustedProxyPeer(req, trustedCidrs) {
  const peer = req?.socket?.remoteAddress || '';
  if (!peer || !ipaddr.isValid(peer)) return false;
  const parsedPeer = ipaddr.process(peer);
  return Array.isArray(trustedCidrs) && trustedCidrs.some(([net, prefix]) => {
    if (parsedPeer.kind() !== net.kind()) return false;
    return parsedPeer.match(net, prefix);
  });
}

export function buildSubOrigins({ req, siteSettings, configuredOrigin, localPort, trustedCidrs } = {}) {
  let publicBase = null;
  const tryPublic = candidate => {
    if (publicBase) return;
    const origin = normalizeOrigin(candidate);
    if (!origin) return;
    try {
      if (!isLocalHostName(new URL(origin).hostname)) publicBase = origin;
    } catch {}
  };
  tryPublic(siteSettings?.publicOrigin);
  if (configuredOrigin) tryPublic(typeof configuredOrigin === 'string' ? configuredOrigin : configuredOrigin.origin);

  const trusted = isTrustedProxyPeer(req, trustedCidrs);
  const fwdProtoRaw = trusted ? String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() : '';
  const proto = fwdProtoRaw === 'http' || fwdProtoRaw === 'https' ? fwdProtoRaw : 'https';
  if (trusted) {
    const fwdHost = String(req?.headers?.['x-forwarded-host'] || '').split(',')[0].trim();
    if (/^[a-z0-9.-]+(:\d+)?$/i.test(fwdHost)) tryPublic(`${proto}://${fwdHost}`);
  }
  const hostHeader = String(req?.headers?.host || '').trim();
  if (/^[a-z0-9.-]+(:\d+)?$/i.test(hostHeader)) tryPublic(`${proto}://${hostHeader}`);

  let localBase = `http://127.0.0.1:${localPort ?? 8764}`;
  if (configuredOrigin) {
    const origin = normalizeOrigin(typeof configuredOrigin === 'string' ? configuredOrigin : configuredOrigin.origin);
    if (origin) {
      try {
        if (isLocalHostName(new URL(origin).hostname)) localBase = origin;
      } catch {}
    }
  }
  return { publicBase, localBase };
}

export function serializeSubscription(row, origins) {
  const token = row?.token || '';
  const publicBase = origins?.publicBase || null;
  const localBase = origins?.localBase || '';
  const publicUrl = publicBase && token ? `${publicBase}/sub/${token}` : null;
  const localUrl = localBase && token ? `${localBase}/sub/${token}` : null;
  return {
    ...row,
    url: publicUrl || localUrl || '',
    publicUrl,
    localUrl,
    isPublicUrl: Boolean(publicUrl)
  };
}

function ipFor(req, trustedCidrs) {
  const peer = req.socket.remoteAddress || '';
  if (!ipaddr.isValid(peer)) return peer;
  const parsedPeer = ipaddr.process(peer);
  const trusted = Array.isArray(trustedCidrs) && trustedCidrs.some(([net, prefix]) => {
    if (parsedPeer.kind() !== net.kind()) return false;
    return parsedPeer.match(net, prefix);
  });
  if (!trusted) return parsedPeer.toString();
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0].trim();
    if (ipaddr.isValid(first)) return ipaddr.process(first).toString();
  }
  return parsedPeer.toString();
}

function exitObservation(entry, community=false) {
  if (entry.outcome!=='pass') return null;
  const country=typeof entry.exitCountry==='string' && /^[A-Z]{2}$/.test(entry.exitCountry) &&
    !['XX','ZZ'].includes(entry.exitCountry) ? entry.exitCountry : null;
  const quality=entry.ipQuality;
  const network=['hosting','mobile','business','residential'].includes(quality?.network) ? quality.network : 'unknown';
  const qualityScore=network!=='unknown' && Number.isInteger(quality?.qualityScore) && quality.qualityScore>=0 && quality.qualityScore<=100 ? quality.qualityScore : null;
  const riskScore=Number.isInteger(quality?.riskScore) && quality.riskScore>=0 && quality.riskScore<=100 ? quality.riskScore : null;
  if (!country && network==='unknown' && riskScore===null) return null;
  const classification=qualityScore!==null ? {network,qualityScore}
    : riskScore!==null ? {network,riskScore,source:'IPQuery'} : {network};
  return {...(country && {country}),...((network!=='unknown'||riskScore!==null) && {quality:classification}),
    verifiedAt:new Date().toISOString(),method:community?'community-egress':'desktop-egress'};
}

function checkedResults(value, ids, full) {
  if (!Array.isArray(value) || !value.length || value.length>ids.length) throw new HttpError(422,'缺少有效测试结果');
  const allowed=new Set(ids);
  const seen=new Set();
  let passed=0;
  const samples={};
  const exits={};
  for (const entry of value) {
    if (!entry || !allowed.has(entry.id) || seen.has(entry.id) || !['pass','fail','timeout'].includes(entry.outcome)) {
      throw new HttpError(422,'测试结果与当前节点列表不一致');
    }
    seen.add(entry.id);
    if (entry.outcome==='pass') passed++;
    const delay=entry.outcome==='pass' && Number.isInteger(entry.delay) && entry.delay>=0 && entry.delay<=60000 ? entry.delay : undefined;
    const observation=exitObservation(entry);
    samples[entry.id]={
      outcome:entry.outcome,
      ...(delay!==undefined && {delay}),
      ...(observation?.country && {exitCountry:observation.country}),
      ...(observation?.quality && {ipQuality:observation.quality})
    };
    if (observation) exits[entry.id]=observation;
  }
  if (full && seen.size!==allowed.size) throw new HttpError(422,'发布前请完成全部节点的自测');
  return { passed, total:seen.size, failed:seen.size-passed, samples, exits };
}

function checkedIncrementalResults(value, ids, prevNodes={}, prevExits={}) {
  if (!Array.isArray(value) || value.length>ids.length) throw new HttpError(422,'缺少有效测试结果');
  const allowed=new Set(ids);
  const incoming=new Map();
  for (const entry of value) {
    if (!entry || !allowed.has(entry.id) || incoming.has(entry.id) || !['pass','fail','timeout'].includes(entry.outcome)) {
      throw new HttpError(422,'测试结果与当前节点列表不一致');
    }
    const delay=entry.outcome==='pass' && Number.isInteger(entry.delay) && entry.delay>=0 && entry.delay<=60000 ? entry.delay : undefined;
    incoming.set(entry.id,{
      sample:{outcome:entry.outcome,...(delay!==undefined && {delay})},
      exit:exitObservation(entry)
    });
  }
  let passed=0;
  const samples={};
  const exits={};
  for (const id of ids) {
    const fresh=incoming.get(id);
    if (fresh) {
      samples[id]=fresh.sample;
      if (fresh.sample.outcome==='pass') passed++;
      if (fresh.exit) exits[id]=fresh.exit;
      else if (fresh.sample.outcome==='pass' && prevExits?.[id]) exits[id]=prevExits[id];
    } else if (prevNodes?.[id] && ['pass','fail','timeout'].includes(prevNodes[id].outcome)) {
      samples[id]=prevNodes[id];
      if (prevNodes[id].outcome==='pass') passed++;
      if (prevExits?.[id]) exits[id]=prevExits[id];
    } else {
      throw new HttpError(422,'存在未测速的新增或变更节点，请完成增量自测');
    }
  }
  return { passed, total:ids.length, failed:ids.length-passed, samples, exits };
}

export async function startServer(options={}) {
  const host=options.host ?? process.env.MCII_LISTEN_HOST ?? process.env.HOST ?? '127.0.0.1';
  const port=options.port ?? Number(process.env.MCII_PORT || process.env.PORT || 8764);
  const countryOverride=options.testCountry ?? process.env.MCII_LOCAL_TEST_COUNTRY;
  if (countryOverride && (host!=='127.0.0.1' || countryOverride!=='CN')) throw new Error('测试地区覆盖只可用于 IPv4 本机监听');
  const publicOrigin=options.publicOrigin ?? process.env.MCII_PUBLIC_ORIGIN ?? null;
  const adminName=(options.adminName ?? process.env.MCII_ADMIN_USERNAME ?? 'admin').trim().toLowerCase();
  const adminPassword=options.adminPassword ?? process.env.MCII_ADMIN_PASSWORD;
  const configuredOrigin=publicOrigin ? new URL(publicOrigin) : null;
  if (configuredOrigin && ((configuredOrigin.protocol!=='https:' && !(configuredOrigin.protocol==='http:' && configuredOrigin.hostname==='127.0.0.1')) ||
    configuredOrigin.username || configuredOrigin.password || configuredOrigin.pathname!=='/' || configuredOrigin.search || configuredOrigin.hash)) {
    throw new Error('MCII_PUBLIC_ORIGIN 需为 HTTPS 站点根地址或本机 HTTP 地址');
  }
  if (!/^[a-z0-9_.-]{3,32}$/.test(adminName)) throw new Error('MCII_ADMIN_USERNAME 格式无效');
  if (adminPassword && (Buffer.byteLength(adminPassword)<12 || Buffer.byteLength(adminPassword)>1024)) throw new Error('MCII_ADMIN_PASSWORD 需为 12–1024 字节');
  const fetchSource=options.fetchSource ?? fetchUpstream;
  const refreshCooldownMs=Math.max(0,Number(options.refreshCooldownMs ?? twoHours));
  const refreshBatchDeadlineMs=Math.max(100,Number(options.refreshBatchTimeoutMs ?? refreshBatchTimeoutMs));
  const inFlightDetails=new Map();
  const inFlightCatalog=new Map();
  const privAccessCache=new Map(); // `${epoch}:${userId}` -> boolean
  let privAccessEpoch=null;
  const sendMail=options.sendMail ?? sendSmtpMail;
  const dataKey=parseDataKey(options.dataKey ?? process.env.MCII_DATA_KEY ?? process.env.NODEPOOL_DATA_KEY);
  const trustedCidrs=parseTrustedProxies(options.trustedProxies ?? process.env.MCII_TRUSTED_PROXIES ?? process.env.MCII_TRUSTED_PROXY);
  const serveWeb=options.serveWeb===true || process.env.MCII_SERVE_WEB==='1';
  const enableScheduler=options.enableScheduler!==false;
  const maxCompositionSources=Math.max(1,Number(options.maxCompositionSources ?? process.env.MCII_MAX_COMPOSITION_SOURCES) || defaultMaxCompositionSources);
  const db=new Pool({
    connectionString:options.databaseUrl ?? process.env.MCII_DATABASE_URL ?? 'postgresql://mcii:mcii-local-db-password@127.0.0.1:55432/mcii',
    max:Math.max(4,Number(process.env.MCII_PG_POOL_MAX || 20) || 20),
    idleTimeoutMillis:30000,
    connectionTimeoutMillis:5000,
    statement_timeout:10000
  });
  db.on('error',()=>console.error('PostgreSQL idle connection failed'));
  const cache=createClient({ url:options.redisUrl ?? process.env.MCII_REDIS_URL ?? 'redis://127.0.0.1:56379',
    disableOfflineQueue:true, socket:{ connectTimeout:3000, reconnectStrategy:false } });
  cache.on('error',()=>console.error('Redis connection failed'));
  try {
    await db.query(await readFile(new URL('./schema.sql',import.meta.url),'utf8'));
    // 可选 pg_trgm 三元组索引加速包含模糊搜索；权限不足时自动回退到 text_pattern_ops B-tree 索引
    await db.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm;
      CREATE INDEX IF NOT EXISTS sources_title_trgm ON sources USING gin(lower(title) gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS accounts_username_trgm ON accounts USING gin(lower(username) gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS accounts_display_trgm ON accounts USING gin(lower(display_name) gin_trgm_ops);`).catch(()=>{});
    await db.query(`CREATE INDEX IF NOT EXISTS idx_node_reports_node_tested ON node_reports(node_id, tested_at DESC)`).catch(()=>{});
    await db.query(`UPDATE sources SET node_count=cardinality(fingerprints) WHERE node_count<>cardinality(fingerprints)`);
    await db.query(`UPDATE sources SET exit_countries=coalesce((
      SELECT array_agg(DISTINCT upper(e.value->>'country') ORDER BY upper(e.value->>'country'))
      FROM jsonb_each(exit_regions) e WHERE (e.value->>'country') ~ '^[A-Za-z]{2}$' AND upper(e.value->>'country') NOT IN ('XX','ZZ')
    ),'{}'::text[]) WHERE exit_countries='{}'::text[] AND exit_regions<>'{}'::jsonb`);
    await db.query(`UPDATE sources SET created_at = LEAST(updated_at, fetched_at, provider_tested_at) WHERE created_at > updated_at + interval '1 second'`).catch(()=>{});
    await db.query(`INSERT INTO node_reports(node_id,account_id,outcome,delay,exit_country,ip_quality,tested_at)
      SELECT e.key,u.account_id,e.value->>'outcome',
        CASE WHEN (e.value->>'delay') ~ '^\\d+$' THEN (e.value->>'delay')::int ELSE NULL END,
        CASE WHEN (e.value->>'exitCountry') ~ '^[A-Za-z]{2}$' THEN upper(e.value->>'exitCountry') ELSE NULL END,
        e.value->'ipQuality',u.tested_at
      FROM usage_reports u, jsonb_each(u.node_results) e
      WHERE u.tested_at > now() - interval '${testWindow} days'
        AND e.value->>'outcome' IN ('pass','fail','timeout')
        AND NOT EXISTS (SELECT 1 FROM node_reports LIMIT 1)
      ON CONFLICT (node_id,account_id) DO NOTHING`).catch(()=>{});
    await ensureEncryption(db,dataKey);
    if (adminPassword) {
      const prepared=passwordBytes(adminPassword);
      await db.query(`INSERT INTO accounts(username,display_name,password_hash,is_admin)
        VALUES($1,'管理员',$2,true) ON CONFLICT (username) DO NOTHING`,[adminName,await bcrypt.hash(prepared,10)]);
      const {rows:[admin]}=await db.query('SELECT id,enabled,is_admin,password_hash FROM accounts WHERE username=$1',[adminName]);
      if (!admin?.enabled) throw new Error('管理员账号已停用，请在数据库确认账号状态');
      if (!admin.is_admin) {
        if (!await bcrypt.compare(prepared,admin.password_hash).catch(()=>false)) throw new Error('管理员用户名已被占用，且现有账号密码与配置不符');
        const result=await db.query(`UPDATE accounts SET is_admin=true WHERE id=$1 AND password_hash=$2 AND enabled
          AND NOT EXISTS (SELECT 1 FROM account_identities WHERE account_id=$1)`,[admin.id,admin.password_hash]);
        if (!result.rowCount) throw new Error('管理员账号不能使用已绑定第三方身份的账号');
      }
    }
    const adminEmailList=String(options.adminEmail ?? process.env.MCII_ADMIN_EMAIL ?? '').split(',').map(s=>s.trim().toLowerCase()).filter(Boolean);
    if (adminEmailList.length) {
      await db.query('UPDATE accounts SET is_admin=true WHERE lower(email)=ANY($1::text[])',[adminEmailList]);
    }
    const {rowCount:updatedProviders}=await db.query(syncProviderRetest,[null]);
    await cache.connect();
    if (updatedProviders) await cache.incr((options.cachePrefix ?? 'mcii-next:')+'catalog-revision');
  } catch (error) { await db.end(); if (cache.isOpen) await cache.close(); throw error; }
  const prefix=options.cachePrefix ?? 'mcii-next:';
  const key=(...parts)=>prefix+parts.join(':');
  const get=(...parts)=>cache.get(key(...parts));
  const invalidate=()=>cache.incr(key('catalog-revision'));
  const officialProfileJson=Buffer.from(JSON.stringify(officialProfile),'utf8');
  const officialProfileEtag=`"${hash(officialProfileJson).toString('hex').slice(0,20)}"`;
  let officialProfileGzip=null;
  const dummyHash=await bcrypt.hash(passwordBytes(tempToken()),10);
  let refreshing=0;

  const packSourceUrl=value=>value ? sealText(dataKey,PURPOSES.sourceUrl,value) : value;
  const unpackSourceUrl=value=>value ? unsealText(dataKey,PURPOSES.sourceUrl,value) : value;
  const packSourceBody=buf=>sealBuffer(dataKey,PURPOSES.sourceBody,buf);
  const unpackSourceBody=buf=>unsealBuffer(dataKey,PURPOSES.sourceBody,buf);

  // 有界 LRU 节点解析缓存（最多 64 份热点来源、32 MB 预算；允许单份 28k 节点超大源入缓存）+ Singleflight 并发合并
  const maxCachedSources = 64;
  const maxCachedBytes = 32 * 1024 * 1024;
  const maxSingleSourceBytes = 12 * 1024 * 1024;
  const sourceNodeCache = new Map(); // cacheKey -> { nodes, byId, bytes }
  let sourceNodeCacheBytes = 0;
  const inFlightSourceLoads = new Map();
  const inFlightExports = new Map();
  const inFlightSelections = new Map();

  // 有界内存缓存：静态资源（免磁盘读与重复 gzip）与热点头像 LRU（最多 256 项 / 8 MB）
  const webFileCache = new Map();
  const maxCachedAvatars = 256;
  const maxCachedAvatarBytes = 8 * 1024 * 1024;
  const avatarCache = new Map();
  let avatarCacheBytes = 0;
  function putAvatarCache(accountId, entry) {
    if (!entry?.bytes?.length || entry.bytes.length > 256 * 1024) return;
    const idKey = String(accountId);
    if (avatarCache.has(idKey)) {
      avatarCacheBytes -= avatarCache.get(idKey).bytes.length;
      avatarCache.delete(idKey);
    }
    while (avatarCache.size >= maxCachedAvatars || avatarCacheBytes + entry.bytes.length > maxCachedAvatarBytes) {
      const oldest = avatarCache.keys().next().value;
      if (oldest === undefined) break;
      avatarCacheBytes -= avatarCache.get(oldest).bytes.length;
      avatarCache.delete(oldest);
    }
    avatarCache.set(idKey, entry);
    avatarCacheBytes += entry.bytes.length;
  }

  async function upsertNodeReports(client, accountId, samples = {}, exits = {}) {
    const entries = Object.entries(samples || {});
    if (!entries.length) return;
    const nodeIds = [];
    const outcomes = [];
    const delays = [];
    const countries = [];
    const qualities = [];
    for (const [nodeId, sample] of entries) {
      if (!sample || !['pass', 'fail', 'timeout'].includes(sample.outcome)) continue;
      nodeIds.push(nodeId);
      outcomes.push(sample.outcome);
      delays.push(sample.outcome === 'pass' && Number.isInteger(sample.delay) ? sample.delay : null);
      const ex = exits?.[nodeId] || null;
      const cc = ex?.country || sample.exitCountry || null;
      countries.push(typeof cc === 'string' && /^[A-Z]{2}$/.test(cc) && !['XX', 'ZZ'].includes(cc) ? cc : null);
      const q = ex?.quality || sample.ipQuality || null;
      qualities.push(q ? JSON.stringify(q) : null);
    }
    if (!nodeIds.length) return;
    await client.query(`INSERT INTO node_reports(node_id,account_id,outcome,delay,exit_country,ip_quality,tested_at)
      SELECT t.node_id,$1::bigint,t.outcome,t.delay,t.exit_country,t.ip_quality::jsonb,now()
      FROM unnest($2::text[],$3::text[],$4::int[],$5::text[],$6::text[])
        AS t(node_id,outcome,delay,exit_country,ip_quality)
      ON CONFLICT (node_id,account_id) DO UPDATE SET
        outcome=excluded.outcome,
        delay=excluded.delay,
        exit_country=COALESCE(excluded.exit_country,node_reports.exit_country),
        ip_quality=COALESCE(excluded.ip_quality,node_reports.ip_quality),
        tested_at=excluded.tested_at`,
      [accountId, nodeIds, outcomes, delays, countries, qualities]);
  }

  function putSourceNodeCache(cacheKey, nodes, byId, approxBytes) {
    if (approxBytes > maxSingleSourceBytes) return;
    if (sourceNodeCache.has(cacheKey)) {
      sourceNodeCacheBytes -= sourceNodeCache.get(cacheKey).bytes;
      sourceNodeCache.delete(cacheKey);
    }
    while (sourceNodeCache.size >= maxCachedSources || sourceNodeCacheBytes + approxBytes > maxCachedBytes) {
      const oldestKey = sourceNodeCache.keys().next().value;
      if (oldestKey === undefined) break;
      sourceNodeCacheBytes -= sourceNodeCache.get(oldestKey).bytes;
      sourceNodeCache.delete(oldestKey);
    }
    sourceNodeCache.set(cacheKey, { nodes, byId, bytes: approxBytes });
    sourceNodeCacheBytes += approxBytes;
  }

  function evictSourceNodeCache(sourceId) {
    const prefixKey = `${sourceId}:`;
    for (const k of [...sourceNodeCache.keys()]) {
      if (k.startsWith(prefixKey)) {
        sourceNodeCacheBytes -= sourceNodeCache.get(k).bytes;
        sourceNodeCache.delete(k);
      }
    }
  }

  function clearSourceNodeCache() {
    sourceNodeCache.clear();
    sourceNodeCacheBytes = 0;
    privAccessCache.clear();
  }

  async function loadParsedSourceNodesRaw(sourceId, version, rawBody = null) {
    const cacheKey = `${sourceId}:${version}`;
    const hit = sourceNodeCache.get(cacheKey);
    if (hit) {
      sourceNodeCache.delete(cacheKey);
      sourceNodeCache.set(cacheKey, hit);
      return hit;
    }
    const existing = inFlightSourceLoads.get(cacheKey);
    if (existing) return existing;
    const task = (async () => {
      let bodyBuf = rawBody;
      if (!bodyBuf) {
        const { rows: [row] } = await db.query('SELECT body FROM sources WHERE id=$1 AND version=$2', [sourceId, version]);
        if (!row?.body) return { nodes: [], byId: new Map(), bytes: 0 };
        bodyBuf = row.body;
      }
      const plainBuf = await unzip(unpackSourceBody(bodyBuf));
      const nodes = JSON.parse(plainBuf.toString('utf8'));
      const byId = new Map(nodes.map(node => [node.id, node]));
      const entry = { nodes, byId, bytes: plainBuf.length * 2 };
      putSourceNodeCache(cacheKey, nodes, byId, entry.bytes);
      return entry;
    })();
    inFlightSourceLoads.set(cacheKey, task);
    try {
      return await task;
    } finally {
      inFlightSourceLoads.delete(cacheKey);
    }
  }

  async function loadParsedSourceNodes(sourceId, version, rawBody, exitRegions) {
    const { nodes } = await loadParsedSourceNodesRaw(sourceId, version, rawBody);
    return nodes.map(node => ({ ...node, exitCountry: exitRegions?.[node.id]?.country ?? null }));
  }

  async function loadParsedSourceNodesById(sourceId, version) {
    const { nodes, byId } = await loadParsedSourceNodesRaw(sourceId, version, null);
    return { nodes, byId };
  }

  let settingsCache=null;
  let settingsCacheAt=0;
  let activeDownloads=0;
  let binMetaCache={path:'',mtimeMs:0,size:0,sha256:''};
  async function localBinaryMeta(release = null) {
    const binPath=resolveDesktopBinary(release);
    if (!binPath) return null;
    try {
      const info=await stat(binPath);
      if (binMetaCache.path===binPath && binMetaCache.mtimeMs===info.mtimeMs && binMetaCache.size===info.size) {
        return binMetaCache;
      }
      const digest=createHash('sha256');
      await new Promise((resolve,reject)=>{
        const s=createReadStream(binPath);
        s.on('data',c=>digest.update(c));
        s.on('end',resolve);
        s.on('error',reject);
      });
      binMetaCache={path:binPath,mtimeMs:info.mtimeMs,size:info.size,sha256:digest.digest('hex')};
      return binMetaCache;
    } catch { return null; }
  }
  function invalidateSiteSettings() {
    settingsCache=null;
    settingsCacheAt=0;
  }
  async function loadDynamicSettings() {
    if (settingsCache && Date.now()-settingsCacheAt<5000) return settingsCache;
    const {rows}=await db.query("SELECT key,value FROM app_settings WHERE key IN ('site_settings','smtp_settings','client_release')");
    const map=new Map(rows.map(r=>[r.key,r.value]));
    const rawSmtp=map.get('smtp_settings') ? unsealAppSecrets(dataKey,map.get('smtp_settings')) : {};
    const smtpNormalized=normalizeSmtpSettings({},rawSmtp);
    const smtpReady=isSmtpReady(smtpNormalized);
    const rawSite=map.get('site_settings') || {};
    const site={
      siteTitle:typeof rawSite.siteTitle==='string' && rawSite.siteTitle.trim() ? rawSite.siteTitle.trim() : 'MCII 节点共享',
      siteName:typeof rawSite.siteName==='string' && rawSite.siteName.trim() ? rawSite.siteName.trim() : 'MCII 节点共享',
      siteSubtitle:typeof rawSite.siteSubtitle==='string' ? rawSite.siteSubtitle.trim() : '社区共建 · 实测透明',
      contactText:typeof rawSite.contactText==='string' ? rawSite.contactText.trim() : '',
      publicOrigin:normalizeOrigin(rawSite.publicOrigin) || '',
      registrationEnabled:rawSite.registrationEnabled!==false,
      requireEmail:rawSite.requireEmail!==undefined ? rawSite.requireEmail===true : smtpReady,
      maintenanceEnabled:rawSite.maintenanceEnabled===true,
      maintenanceMessage:typeof rawSite.maintenanceMessage==='string' ? rawSite.maintenanceMessage : '',
      cornerPromoEnabled:rawSite.cornerPromoEnabled===true,
      cornerPromoLabel:typeof rawSite.cornerPromoLabel==='string' ? rawSite.cornerPromoLabel.trim().slice(0,20) : '',
      cornerPromoSublabel:typeof rawSite.cornerPromoSublabel==='string' ? rawSite.cornerPromoSublabel.trim().slice(0,48) : '',
      cornerPromoUrl:normalizeSafeHttpUrl(rawSite.cornerPromoUrl)
    };
    const rawRel=map.get('client_release') ? unsealReleaseSecrets(dataKey,map.get('client_release')) : {};
    const clientRelease=normalizeClientRelease(rawRel);
    settingsCache={site,smtp:{raw:smtpNormalized,ready:smtpReady},clientRelease};
    settingsCacheAt=Date.now();
    return settingsCache;
  }
  const loadSiteSettings=async ()=>(await loadDynamicSettings()).site;
  const loadSmtpConfig=async ()=>(await loadDynamicSettings()).smtp;
  const loadClientRelease=async ()=>(await loadDynamicSettings()).clientRelease;
  const resolveSubOrigins=(req,siteSettings)=>buildSubOrigins({
    req,
    siteSettings,
    configuredOrigin,
    localPort:http.address()?.port ?? port,
    trustedCidrs
  });

  async function throttle(parts, limit, seconds) {
    const bucket=key(...parts);
    const count=await cache.eval("local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
      {keys:[bucket],arguments:[String(seconds)]});
    if (count>limit) throw new HttpError(429,'操作太频繁，请稍后重试');
  }

  function reqTokenHash(req) {
    const match=req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/);
    return match ? hash(match[1]) : null;
  }

  async function accountFor(req) {
    const tokenHash=reqTokenHash(req);
    if (!tokenHash) throw new HttpError(401,'请先登录');
    const result=await db.query(`SELECT a.id,a.username,a.display_name,a.email,a.avatar,a.avatar_version,a.is_admin,
      (a.email_verified_at IS NOT NULL) AS "emailVerified",
      (a.password_hash<>'' AND a.password_hash NOT LIKE '!%') AS "hasPassword",
      coalesce((SELECT array_agg(i.provider ORDER BY i.provider) FROM account_identities i WHERE i.account_id=a.id),'{}'::text[]) AS identities
      FROM sessions t JOIN accounts a ON a.id=t.account_id
      WHERE t.token_hash=$1 AND t.expires_at>now() AND a.enabled AND t.auth_version=a.auth_version`,[tokenHash]);
    if (!result.rowCount) throw new HttpError(401,'登录已过期');
    const row=result.rows[0];
    return {...row,avatar:avatarUrlFor(row)};
  }

  async function issueSession(account) {
    await db.query('DELETE FROM sessions WHERE expires_at<=now() AND account_id=$1',[account.id]);
    const {rows:[ver]}=await db.query('SELECT auth_version FROM accounts WHERE id=$1',[account.id]);
    const session=tempToken();
    await db.query(`INSERT INTO sessions(token_hash,account_id,auth_version,expires_at) VALUES($1,$2,$3,now()+interval '100 years')`,[hash(session),account.id,ver?.auth_version ?? 1]);
    return {token:session,user:account};
  }

  const oauthOrigin=configuredOrigin ? ()=>configuredOrigin.origin : host==='127.0.0.1' ? ()=>`http://127.0.0.1:${http.address().port}` : null;
  const handleOAuth=oauthRoutes({
    db,cache,key,throttle,accountFor,issueSession,origin:oauthOrigin,bodyOf,send,
    config:options.oauth,fetcher:options.oauthFetch,dataKey
  });
  const authHandlers=createAuthHandlers({
    db,throttle,bodyOf,send,ipKey:req=>ipFor(req,trustedCidrs),loadSmtpConfig,loadSiteSettings,
    sendMail,passwordBytes,issueSession,invalidate
  });

  async function acquireTicket(user, req, type, input) {
    const country=countryOverride ?? countryOf(ipFor(req,trustedCidrs));
    if (country!=='CN') throw new HttpError(403,'公共测试回报需要从中国大陆网络提交');
    await throttle(['ticket', user.id],30,600);
    const value={ user:user.id, country, type, issued:Date.now() };
    if (type==='usage') {
      if (!Array.isArray(input.sources) || !input.sources.length || input.sources.length>30) throw new HttpError(422,'请选择要测试的来源');
      for (const source of input.sources) {
        if (!uuid.test(source?.id ?? '') || !Number.isSafeInteger(source.version) || source.version<1) throw new HttpError(422,'来源版本有误');
      }
      const uniqueIds=[...new Set(input.sources.map(s=>s.id))];
      const {rows:allowedRows}=await db.query(
        `SELECT s.id,s.owner_id,s.max_users FROM sources s JOIN accounts a ON a.id=s.owner_id
         WHERE s.id=ANY($1::uuid[]) AND s.enabled AND a.enabled
           AND (NOT s.is_private OR s.owner_id=$2::bigint OR EXISTS(
             SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$2::bigint))`,
        [uniqueIds,user.id]
      );
      if (allowedRows.length!==uniqueIds.length) throw new HttpError(404,'来源已下架、私密未授权或不存在');
      for (const row of allowedRows) await assertSourceCapacity(row,user.id);
      value.sources=Object.fromEntries(input.sources.map(s=>[s.id,s.version]));
    }
    const ticket=tempToken();
    if (type==='publish') {
      if (!/^[a-f0-9]{64}$/.test(input.draft?.signature ?? '')) throw new HttpError(422,'请先读取要发布的节点');
      value.signature=input.draft.signature;
      value.upstream=input.draft.upstream==null ? null : validatedUpstream(input.draft.upstream).href;
      value.keywords=filterKeywords(input.draft.keywords);
      value.quota=value.upstream ? cleanQuota(input.draft.quota) : null;
    }
    await cache.set(key('ticket',ticket),JSON.stringify(value),{EX:testTicketSeconds});
    return {ticket,country};
  }

  async function readTicket(user, type, ticket) {
    if (!/^[a-f0-9]{64}$/.test(ticket ?? '')) throw new HttpError(422,'请先在本机测试');
    const raw=await get('ticket',ticket);
    if (!raw) throw new HttpError(422,'测试凭证已过期，请重新测试');
    const record=JSON.parse(raw);
    if (record.user!==user.id || record.type!==type || Date.now()-record.issued>cutoff) throw new HttpError(422,'测试凭证无效');
    if (record.country!=='CN') throw new HttpError(403,'公共测试回报需要从中国大陆网络提交');
    return record;
  }

  async function saveClientRelease(nextRel) {
    const sealed=sealReleaseSecrets(dataKey,nextRel);
    await db.query(
      `INSERT INTO app_settings(key,value,updated_at) VALUES('client_release',$1,now())
       ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
      [JSON.stringify(sealed)]
    );
    invalidateSiteSettings();
    return nextRel;
  }

  async function buildReleasePayload(originBaseOverride=null) {
    const release=await loadClientRelease();
    const originBase=originBaseOverride || (oauthOrigin ? oauthOrigin() : `http://127.0.0.1:${http.address().port}`);
    const binMeta=await localBinaryMeta(release);
    const sources=buildDownloadSources(release,originBase,binMeta);
    const primaryCdn=release.r2PublicUrl || release.windowsUrl || '';
    const useCf=Boolean(primaryCdn) && release.distributionMode==='cloudflare';
    const primaryUrl=useCf
      ? primaryCdn
      : (sources[0]?.url || (binMeta ? `${originBase}/api/client/download/windows` : ''));
    const effectiveSha=release.windowsSha256 || release.uploadedSha256 || release.githubSha256 || binMeta?.sha256 || '';
    const effectiveSize=release.windowsSize || release.uploadedSize || release.githubAssetSize || binMeta?.size || 0;
    const effectiveFileName=release.uploadedFileName || release.windowsFileName || release.githubAssetName || 'MCII-Desktop-Windows-x64.exe';
    const mihomoBaseUrl=(release.r2Enabled && release.r2PublicBaseUrl)
      ? `${release.r2PublicBaseUrl.replace(/\/+$/,'')}/mihomo`
      : '';
    return {
      version:release.version,
      releaseName:release.releaseName,
      notes:release.notes,
      publishedAt:release.publishedAt,
      mandatory:release.mandatory,
      distributionMode:release.distributionMode,
      downloadLimitKbps:release.downloadLimitKbps,
      githubRepo:release.githubRepo,
      mihomoBaseUrl,
      fileName:effectiveFileName,
      sha256:effectiveSha,
      size:effectiveSize,
      sources,
      windows:{
        url:primaryUrl,
        fileName:effectiveFileName,
        sha256:effectiveSha,
        size:effectiveSize,
        available:sources.length>0
      }
    };
  }

  async function syncGithubReleaseNow(override={}) {
    const current=await loadClientRelease();
    const cfg={
      githubRepo:override.githubRepo || current.githubRepo,
      githubToken:override.githubToken || current.githubToken
    };
    try {
      const fetched=await syncGithubRelease(cfg);
      let next=normalizeClientRelease({
        ...fetched,
        version:override.preferGithubVersion!==false ? fetched.version : current.version
      },current);
      const needsMirror=Boolean(fetched.githubAssetUrl) && (
        !resolveUploadedBinary(current) ||
        (fetched.githubSha256 && current.uploadedSha256!==fetched.githubSha256) ||
        current.githubVersion!==fetched.githubVersion
      );
      if (needsMirror) {
        try {
          const downloaded=await downloadReleaseAssetToLocal(fetched.githubAssetUrl,{
            fileName:fetched.githubAssetName || 'MCII-Desktop-Windows-x64.exe',
            expectedSha256:fetched.githubSha256
          });
          next=normalizeClientRelease({
            uploadedFileName:downloaded.fileName,
            uploadedSha256:downloaded.sha256,
            uploadedSize:downloaded.size,
            uploadedAt:new Date().toISOString(),
            windowsFileName:downloaded.fileName
          },next);
          if (next.r2Enabled && (next.r2AccountId || next.r2Endpoint) && next.r2Bucket &&
              next.r2AccessKeyId && next.r2SecretAccessKey && next.r2PublicBaseUrl) {
            try {
              const r2=await uploadToR2(downloaded.path,{
                fileName:downloaded.fileName,
                sha256:downloaded.sha256,
                size:downloaded.size,
                version:next.version,
                config:next
              });
              next=normalizeClientRelease({ r2PublicUrl:r2.publicUrl },next);
            } catch (err) {
              console.error('Auto upload release to R2 failed:',String(err?.message || err).slice(0,200));
            }
          }
        } catch (err) {
          console.error('Auto mirror release asset failed:',String(err?.message || err).slice(0,200));
        }
      }
      await saveClientRelease(next);
      return next;
    } catch (err) {
      const errMsg=String(err?.message || 'GitHub 同步失败').slice(0,240);
      await saveClientRelease(normalizeClientRelease({
        githubSyncedAt:new Date().toISOString(),
        githubSyncError:errMsg
      },current)).catch(()=>{});
      throw err;
    }
  }

  async function publicStats() {
    const epoch=await get('catalog-revision') || '0';
    const cacheKey=key('public-stats',epoch);
    const [cached,release,site]=await Promise.all([
      cache.get(cacheKey).catch(()=>null),
      loadClientRelease().catch(()=>normalizeClientRelease()),
      loadSiteSettings().catch(()=>({}))
    ]);
    const cornerPromo=(site.cornerPromoEnabled && site.cornerPromoLabel && site.cornerPromoUrl)
      ? { label:site.cornerPromoLabel, sublabel:site.cornerPromoSublabel || '', url:site.cornerPromoUrl }
      : null;
    const binPath=resolveDesktopBinary(release);
    const rawCdnUrl=release.r2PublicUrl || release.windowsUrl || '';
    let cdnHost='';
    if (rawCdnUrl) {
      try { cdnHost=new URL(rawCdnUrl).host.toLowerCase(); } catch {}
    }
    const cdnIsGithub=Boolean(cdnHost && (cdnHost==='github.com' || cdnHost.endsWith('.github.com') || cdnHost==='objects.githubusercontent.com'));
    const cdnUrl=cdnIsGithub ? '' : rawCdnUrl;
    const useCf=Boolean(cdnUrl) && (release.distributionMode==='cloudflare' || !binPath);
    const downloads={
      windows:{
        version:release.version,
        filename:release.uploadedFileName || release.windowsFileName || release.githubAssetName || 'MCII-Desktop-Windows-x64.exe',
        url:useCf ? cdnUrl : (binPath ? '/api/client/download/windows' : (release.githubAssetUrl || '')),
        distributionMode:release.distributionMode,
        notes:release.notes,
        available:Boolean(cdnUrl || binPath || release.githubAssetUrl)
      },
      android:{
        status:'coming_soon',
        note:'统一服务端 API 已就绪，Android 客户端敬请期待'
      }
    };
    if (cached) return {...JSON.parse(cached),downloads,cornerPromo};
    const [{rows:[totals]},{rows:topCountries}]=await Promise.all([
      db.query(`SELECT count(*)::int AS "sourcesCount",
        coalesce(sum(s.node_count),0)::int AS "nodesCount",
        coalesce(sum(CASE WHEN s.provider_version=s.version THEN s.provider_passed ELSE 0 END),0)::int AS "passedNodesCount"
        FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE s.enabled AND NOT s.is_private AND a.enabled`),
      db.query(`SELECT c AS code, count(*)::int AS count
        FROM sources s JOIN accounts a ON a.id=s.owner_id, unnest(s.exit_countries) AS c
        WHERE s.enabled AND NOT s.is_private AND a.enabled
        GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 24`)
    ]);
    const stats={
      sourcesCount:totals?.sourcesCount ?? 0,
      nodesCount:totals?.nodesCount ?? 0,
      passedNodesCount:totals?.passedNodesCount ?? 0,
      exitCountriesCount:topCountries.length,
      topCountries
    };
    await cache.set(cacheKey,JSON.stringify(stats),{EX:60}).catch(()=>{});
    return {...stats,downloads,cornerPromo};
  }

  async function listSources(url, user) {
    const q=url.searchParams;
    const mine=q.get('mine')==='1';
    const provider=q.get('provider');
    const country=q.get('country');
    const countriesRaw=q.get('countries');
    const testRegion=q.get('testRegion');
    const favorites=q.get('favorites')==='1';
    const exclusive=q.get('exclusive')==='1';
    const search=(q.get('q') || '').trim().toLowerCase().slice(0,80);
    const sort=q.get('sort') ?? (mine ? 'updated':'availability');
    const after=q.get('after');
    if ((after && after.length>300) || !['availability','popular','newest','updated','nodes'].includes(sort) ||
      [country,testRegion].some(value=>value!==null && !/^[A-Z]{2}$/.test(value)) ||
      (provider!==null && !/^[1-9]\d{0,17}$/.test(provider))) throw new HttpError(422,'目录筛选无效');
    const countrySet=new Set();
    if (country) countrySet.add(country);
    if (countriesRaw) {
      const parts=countriesRaw.split(',').map(v=>v.trim().toUpperCase()).filter(Boolean);
      if (parts.length>32 || parts.some(v=>!/^[A-Z]{2}$/.test(v))) throw new HttpError(422,'目录筛选无效');
      for (const code of parts) countrySet.add(code);
    }
    const countries=[...countrySet].sort();
    const epoch=await get('catalog-revision') || '0';
    if (privAccessEpoch!==epoch) {
      privAccessCache.clear();
      privAccessEpoch=epoch;
    }
    let viewerCacheScope='public';
    if (!mine) {
      if (exclusive) {
        viewerCacheScope=String(user.id);
      } else {
        const privKey=`${epoch}:${user.id}`;
        let hasPriv=privAccessCache.get(privKey);
        if (hasPriv===undefined) {
          const {rows:[privAccess]}=await db.query(
            `SELECT (EXISTS(SELECT 1 FROM sources WHERE owner_id=$1 AND is_private AND enabled)
               OR EXISTS(SELECT 1 FROM source_shares WHERE account_id=$1)) AS ok`,[user.id]
          );
          hasPriv=Boolean(privAccess?.ok);
          if (privAccessCache.size>=2000) privAccessCache.delete(privAccessCache.keys().next().value);
          privAccessCache.set(privKey,hasPriv);
        }
        if (hasPriv) viewerCacheScope=String(user.id);
      }
    }
    const pageParam=q.get('page');
    const pageSize=24;
    const usePage=!after && pageParam!==null;
    const pageNum=usePage ? Math.max(1,Math.min(5000,Number.parseInt(pageParam || '1',10) || 1)) : 1;
    const excludeFull=!mine && sort==='availability';
    const queryKey=JSON.stringify([mine ? user.id:null,viewerCacheScope,provider,countries,testRegion,favorites ? user.id:null,exclusive,excludeFull,sort,search || null]);
    const sortKey=hash(queryKey).toString('hex').slice(0,16);
    let cursor=[null,null,null];
    if (after) {
      try { cursor=JSON.parse(Buffer.from(after,'base64url').toString('utf8')); }
      catch { throw new HttpError(422,'目录游标无效'); }
      const [score,date,id,key]=Array.isArray(cursor) ? cursor : [];
      if (key!==sortKey || !Number.isInteger(score) || score<0 || score>50000 || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(date) ||
          isNaN(Date.parse(date)) || !uuid.test(id)) throw new HttpError(422,'目录游标无效');
    }
    const path=key('catalog',epoch,sortKey,after ? after : ('p:' + pageNum));
    const cached=await cache.get(path);
    if (cached) return JSON.parse(cached);
    if (inFlightCatalog.has(path)) return inFlightCatalog.get(path);
    const computeCatalog=(async()=>{
      const useSubUsage=excludeFull || sort==='popular';
      const subUsageCte=useSubUsage ? `sub_usage AS MATERIALIZED (
        SELECT sid AS source_id, count(DISTINCT sub.owner_id)::int AS used_users
        FROM subscriptions sub
        CROSS JOIN LATERAL unnest(sub.source_ids) AS sid
        JOIN sources s0 ON s0.id=sid
        WHERE sub.owner_id<>s0.owner_id
        GROUP BY sid
      ), ` : '';
      const score={
        availability:`CASE
          WHEN s.rank_version=s.version AND s.rank_tested_at>now()-interval '${testWindow} days' THEN s.rank_score
          WHEN s.provider_version=s.version AND s.provider_total>0 THEN
            round(5800.0 * (s.provider_passed::double precision / s.provider_total::double precision)
              * (0.55 + 0.45 * LEAST(1.0, ln(1.0 + GREATEST(0.0, s.provider_passed::double precision)) / ln(61.0))))::int
          ELSE 0 END`,
        popular:`coalesce(su.used_users,0)`,
        newest:'0',
        nodes:'s.node_count',updated:'0'
      }[sort];
      const searchPattern=search ? `%${search}%` : null;
      const offset=usePage ? (pageNum - 1) * pageSize : 0;
      const subJoin=useSubUsage ? 'LEFT JOIN sub_usage su ON su.source_id=s.id' : '';
      const fullFilter=useSubUsage
        ? `AND ($12::boolean=false OR s.max_users IS NULL OR coalesce(su.used_users,0) < s.max_users)`
        : `AND ($12::boolean=false OR true)`;
      const baseFilter=`FROM sources s JOIN accounts a ON a.id=s.owner_id ${subJoin}
        WHERE ($1::bigint IS NOT NULL OR s.enabled) AND a.enabled
          AND ($1::bigint IS NULL OR s.owner_id=$1)
          AND ($1::bigint IS NOT NULL OR NOT s.is_private OR s.owner_id=$10::bigint OR EXISTS (
            SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$10::bigint))
          AND ($2::bigint IS NULL OR s.owner_id=$2)
          AND ($3::text[] IS NULL OR s.exit_countries && $3::text[])
          AND ($4::text IS NULL OR (s.provider_version=s.version AND s.provider_country=$4) OR EXISTS (
            SELECT 1 FROM usage_reports u WHERE u.source_id=s.id AND u.source_version=s.version AND u.country=$4 AND u.tested_at>now()-interval '${testWindow} days'))
          AND ($5::bigint IS NULL OR EXISTS (SELECT 1 FROM provider_favorites f WHERE f.owner_id=$5 AND f.provider_id=s.owner_id))
          AND ($11::boolean=false OR s.owner_id=$10::bigint OR (s.is_private AND EXISTS (
            SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$10::bigint)))
          AND ($9::text IS NULL OR lower(s.title) LIKE $9 OR lower(a.display_name) LIKE $9)
          ${fullFilter}`;
      const filterArgs=[mine ? user.id:null,provider,countries.length ? countries : null,testRegion,favorites ? user.id:null,...cursor.slice(0,3),searchPattern,user.id,exclusive,excludeFull];
      const timeCol=sort==='newest' ? 's.created_at' : 's.updated_at';
      const totalCte=!after ? `, total_cte AS (SELECT count(*)::int AS total FROM filtered)` : '';
      const totalJoin=!after ? 'CROSS JOIN total_cte' : '';
      const totalSelect=!after ? ', total_cte.total AS total_count' : '';
      const {rows}=await db.query(`WITH ${subUsageCte}filtered AS ${!after ? 'MATERIALIZED' : 'NOT MATERIALIZED'} (
          SELECT s.id,${timeCol} AS sort_time,${score} AS score ${baseFilter}
        )${totalCte}, page AS MATERIALIZED (
          SELECT id,sort_time,score FROM filtered
          WHERE $6::int IS NULL OR (score,sort_time,id)<($6,$7::timestamptz,$8::uuid)
          ORDER BY score DESC,sort_time DESC,id DESC LIMIT 25 OFFSET $13::int
        )
        SELECT ${cardColumns},
          (s.is_private AND s.owner_id<>$10::bigint) AS shared_with_me,
          p.score${totalSelect},
          to_char(p.sort_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time,r.reporters,r.passed,r.failed
        FROM page p JOIN sources s ON s.id=p.id JOIN accounts a ON a.id=s.owner_id ${totalJoin} LEFT JOIN LATERAL (
          SELECT count(*)::int AS reporters,coalesce(sum(q.passed),0)::int AS passed,coalesce(sum(q.failed),0)::int AS failed
          FROM usage_reports q WHERE q.source_id=s.id AND q.account_id<>s.owner_id AND q.source_version=s.version AND q.tested_at>now()-interval '${testWindow} days'
        ) r ON true ORDER BY p.score DESC,p.sort_time DESC,p.id DESC`,
        [...filterArgs,offset]);
      const items=rows.slice(0,pageSize);
      const last=items.at(-1);
      let total=null;
      if (!after) {
        if (rows.length) {
          total=rows[0].total_count ?? 0;
        } else if (offset===0) {
          total=0;
        } else {
          const {rows:[cntRow]}=await db.query(
            `WITH ${subUsageCte}filtered AS (SELECT s.id ${baseFilter} AND ($6::int IS NULL OR true) AND ($7::timestamptz IS NULL OR true) AND ($8::uuid IS NULL OR true)) SELECT count(*)::int AS total FROM filtered`,
            filterArgs
          );
          total=cntRow?.total ?? 0;
        }
      }
      const totalPages=total!==null ? Math.max(1,Math.ceil(total/pageSize)) : null;
      const result={
        items:items.map(({total_count,...rest})=>rest),
        next:rows.length>pageSize ? Buffer.from(JSON.stringify([last.score,last.cursor_time,last.id,sortKey])).toString('base64url') : null,
        ...(total!==null ? { total, page:pageNum, pageSize, totalPages } : {})
      };
      await cache.set(path,JSON.stringify(result),{EX:180});
      return result;
    })();
    inFlightCatalog.set(path,computeCatalog);
    try {
      return await computeCatalog;
    } finally {
      inFlightCatalog.delete(path);
    }
  }

  async function sourceRow(id, includeNodes=false, allowDisabled=false, viewerId=null) {
    const cols=includeNodes ? ',s.provider_nodes,s.provider_version,s.exit_regions' : '';
    const {rows}=await db.query(`SELECT s.id,s.owner_id,s.version,s.enabled,s.is_private,s.kind,s.upstream_url,s.fetched_at,s.filter_keywords,s.takedown_at${cols}
      FROM sources s JOIN accounts a ON a.id=s.owner_id
      WHERE s.id=$1 AND ($2::boolean OR s.enabled) AND a.enabled
        AND ($3::bigint IS NULL OR NOT s.is_private OR s.owner_id=$3 OR EXISTS(
          SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$3))`,[id,allowDisabled,viewerId]);
    if (!rows.length) throw new HttpError(404,'来源已下架或不存在');
    return rows[0];
  }

  async function assertSourceCapacity(source, viewerId) {
    if (!source || source.max_users===null || source.max_users===undefined) return;
    if (viewerId!==null && viewerId!==undefined && String(source.owner_id)===String(viewerId)) return;
    const {rows:[cap]}=await db.query(
      `SELECT count(DISTINCT owner_id)::int AS used,
        coalesce(bool_or($3::bigint IS NOT NULL AND owner_id=$3::bigint),false) AS mine
       FROM subscriptions WHERE source_ids @> ARRAY[$1::uuid] AND owner_id<>$2`,
      [source.id,source.owner_id,viewerId ?? null]
    );
    if (!cap?.mine && (cap?.used ?? 0)>=source.max_users) {
      throw new HttpError(403,'该来源使用人数已满，无权查看或获取节点信息');
    }
  }

  async function sourceDetails(id,url,viewerId=null) {
    const page=Number(url.searchParams.get('page') ?? 0);
    const version=Number(url.searchParams.get('version'));
    const countriesRaw=url.searchParams.get('countries');
    const withNodes=url.searchParams.get('withNodes')==='1';
    if (!Number.isInteger(page) || page<0 || page>=1000 || !Number.isInteger(version) || version<1) {
      throw new HttpError(422,'来源版本或页码无效');
    }
    const countries=countriesRaw
      ? [...new Set(countriesRaw.split(',').map(v=>v.trim().toUpperCase()).filter(Boolean))].sort()
      : [];
    if (countries.length>32 || countries.some(v=>!/^[A-Z]{2}$/.test(v))) {
      throw new HttpError(422,'目录筛选无效');
    }
    const {rows:[meta]}=await db.query(`SELECT s.id,s.owner_id,s.version,s.is_private,s.max_users
      FROM sources s JOIN accounts a ON a.id=s.owner_id
      WHERE s.id=$1 AND (s.enabled OR ($2::bigint IS NOT NULL AND s.owner_id=$2)) AND a.enabled
        AND (NOT s.is_private OR ($2::bigint IS NOT NULL AND (s.owner_id=$2 OR EXISTS(
          SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$2))))`,[id,viewerId]);
    if (!meta) throw new HttpError(404,'来源已下架或不存在');
    await assertSourceCapacity(meta,viewerId);
    if (meta.version!==version) throw new HttpError(409,'来源已更新，请重新打开详情');
    const formatOut=payload=>withNodes ? payload : {
      ...payload,
      nodes:(payload.nodes || []).map(({config,...rest})=>rest)
    };
    const scope=meta.owner_id===viewerId ? 'owner' : (meta.is_private ? 'priv' : 'pub');
    const epoch=await get('catalog-revision') || '0';
    const cacheKey=key('src-details','v2',epoch,id,version,page,countries.join(',') || 'all',scope);
    const cached=await cache.get(cacheKey).catch(()=>null);
    if (cached) return formatOut(JSON.parse(cached));
    if (inFlightDetails.has(cacheKey)) return formatOut(await inFlightDetails.get(cacheKey));
    const computePromise=(async()=>{
      const start=page*detailPageSize+1;
      const end=start+detailPageSize-1;
      const {rows:[cardRow]}=await db.query(`SELECT ${cardColumns},
          (s.is_private AND ($2::bigint IS NULL OR s.owner_id<>$2)) AS shared_with_me
        FROM sources s JOIN accounts a ON a.id=s.owner_id
        WHERE s.id=$1 AND (s.enabled OR ($2::bigint IS NOT NULL AND s.owner_id=$2)) AND a.enabled
          AND (NOT s.is_private OR ($2::bigint IS NOT NULL AND (s.owner_id=$2 OR EXISTS(
            SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$2))))`,
        [id,viewerId]);
      if (!cardRow) throw new HttpError(404,'来源已下架或不存在');
      if (cardRow.version!==version) throw new HttpError(409,'来源已更新，请重新打开详情');

      let safeNodes=[];
      let filtered_node_count=cardRow.node_count;
      let provider_nodes=null;
      let exit_regions=null;
      if (!countries.length) {
        const {rows:[sliceRow]}=await db.query(
          `SELECT cardinality(fingerprints)::int AS total, fingerprints[$2:$3] AS nodes
           FROM sources WHERE id=$1 AND version=$4`,
          [id,start,end,version]
        );
        if (!sliceRow) throw new HttpError(409,'来源已更新，请重新打开详情');
        filtered_node_count=sliceRow.total;
        safeNodes=Array.isArray(sliceRow.nodes) ? sliceRow.nodes : [];
        if (safeNodes.length) {
          const {rows:[metaJson]}=await db.query(
            `SELECT
              CASE WHEN provider_version=version THEN
                (SELECT jsonb_object_agg(k,provider_nodes->k) FROM unnest($2::text[]) AS keys(k) WHERE provider_nodes ? k)
              END AS provider_nodes,
              (SELECT jsonb_object_agg(k,exit_regions->k) FROM unnest($2::text[]) AS keys(k) WHERE exit_regions ? k) AS exit_regions
             FROM sources WHERE id=$1`,
            [id,safeNodes]
          );
          provider_nodes=metaJson?.provider_nodes ?? null;
          exit_regions=metaJson?.exit_regions ?? null;
        }
      } else {
        const {rows:[fpRow]}=await db.query(
          `SELECT fingerprints, exit_regions FROM sources WHERE id=$1 AND version=$2`,
          [id,version]
        );
        if (!fpRow) throw new HttpError(409,'来源已更新，请重新打开详情');
        const allFps=Array.isArray(fpRow.fingerprints) ? fpRow.fingerprints : [];
        const allExits=(fpRow.exit_regions && typeof fpRow.exit_regions==='object') ? fpRow.exit_regions : {};
        const allowedSet=new Set(countries);
        const matched=allFps.filter(k=>{
          const c=allExits[k]?.country;
          return typeof c==='string' && allowedSet.has(c.toUpperCase());
        });
        filtered_node_count=matched.length;
        safeNodes=matched.slice(start-1,end);
        if (safeNodes.length) {
          exit_regions={};
          for (const k of safeNodes) {
            if (Object.hasOwn(allExits,k)) exit_regions[k]=allExits[k];
          }
          const {rows:[metaJson]}=await db.query(
            `SELECT CASE WHEN provider_version=version THEN
               (SELECT jsonb_object_agg(k,provider_nodes->k) FROM unnest($2::text[]) AS keys(k) WHERE provider_nodes ? k)
             END AS provider_nodes FROM sources WHERE id=$1`,
            [id,safeNodes]
          );
          provider_nodes=metaJson?.provider_nodes ?? null;
        }
      }
      const card=cardRow;
      const reports=db.query(`SELECT country,count(*)::int AS reporters,
          coalesce(sum(passed),0)::int AS passed,coalesce(sum(failed),0)::int AS failed,
          date_trunc('day',max(tested_at) AT TIME ZONE 'UTC')::date::text AS last_day
        FROM usage_reports WHERE source_id=$1 AND source_version=$2 AND account_id<>$3 AND tested_at>now()-interval '${testWindow} days'
        GROUP BY country ORDER BY reporters DESC`,[id,version,card.owner_id]);
      const metrics=safeNodes.length ? db.query(`SELECT
          nr.node_id AS id,
          count(*)::int AS total,
          count(*) FILTER (WHERE nr.outcome='pass')::int AS passed,
          round(avg(nr.delay) FILTER (WHERE nr.outcome='pass' AND nr.delay IS NOT NULL))::int AS delay,
          (array_agg(nr.exit_country ORDER BY nr.tested_at DESC) FILTER (WHERE nr.exit_country IS NOT NULL))[1] AS "exitCountry",
          (array_agg(nr.ip_quality ORDER BY nr.tested_at DESC) FILTER (WHERE nr.ip_quality IS NOT NULL))[1] AS "ipQuality",
          (array_agg(nr.tested_at ORDER BY nr.tested_at DESC) FILTER (WHERE nr.exit_country IS NOT NULL OR nr.ip_quality IS NOT NULL))[1] AS "exitAt"
        FROM node_reports nr
        WHERE nr.node_id = ANY($1::text[]) AND nr.account_id <> $2 AND nr.tested_at > now() - interval '${testWindow} days'
        GROUP BY nr.node_id`,[safeNodes,card.owner_id]) : Promise.resolve({rows:[]});
      const latest=db.query(`SELECT passed,failed,tested_at,
          (SELECT round(avg((elem.value->>'delay')::int))::int FROM jsonb_each(node_results) elem
           WHERE elem.value->>'outcome'='pass' AND elem.value->>'delay' ~ '^\\d+$') AS "avgDelay"
        FROM usage_reports WHERE source_id=$1 AND source_version=$2 AND account_id<>$3 AND tested_at>now()-interval '${testWindow} days'
        ORDER BY tested_at DESC LIMIT 1`,[id,version,card.owner_id]);
      const retest=db.query(`SELECT passed,failed,tested_at,country,
        (SELECT round(avg((elem.value->>'delay')::int))::int FROM jsonb_each(node_results) elem
         WHERE elem.value->>'outcome'='pass' AND elem.value->>'delay' ~ '^\\d+$') AS "avgDelay",
        ${safeNodes.length ? `(SELECT jsonb_object_agg(k,node_results->k) FROM unnest($4::text[]) AS keys(k) WHERE node_results ? k)` : `'{}'::jsonb`} AS nodes
        FROM usage_reports WHERE source_id=$1 AND source_version=$2 AND account_id=$3
          AND tested_at>now()-interval '${testWindow} days'`,safeNodes.length ? [id,version,card.owner_id,safeNodes] : [id,version,card.owner_id]);
      const parsedNodesTask=safeNodes.length ? loadParsedSourceNodesById(id,version).catch(()=>({byId:new Map()})) : Promise.resolve({byId:new Map()});
      const [{rows:regions},{rows:observations},{rows:latestRows},{rows:[providerRetest]},parsedPack]=await Promise.all([reports,metrics,latest,retest,parsedNodesTask]);
      const byId=parsedPack?.byId ?? new Map();
      const {nodes:retestedNodes,...retestSummary}=providerRetest ?? {};
      const usersByNode=new Map(observations.map(item=>[item.id,item]));
      const mergedExitFor=(nodeId)=>{
        const saved=exit_regions?.[nodeId] ?? null;
        const obs=usersByNode.get(nodeId);
        if (!obs || (!obs.exitCountry && !obs.ipQuality)) return saved;
        if (!saved) {
          return {
            ...(obs.exitCountry ? {country:obs.exitCountry} : {}),
            ...(obs.ipQuality ? {quality:obs.ipQuality} : {}),
            ...(obs.exitAt ? {verifiedAt:new Date(obs.exitAt).toISOString()} : {}),
            method:'community-egress'
          };
        }
        const savedTime=saved.verifiedAt ? Date.parse(saved.verifiedAt) : 0;
        const obsTime=obs.exitAt ? new Date(obs.exitAt).getTime() : 0;
        const fresher=obsTime>savedTime;
        const nextCountry=(fresher && obs.exitCountry) ? obs.exitCountry : (saved.country || obs.exitCountry || null);
        const nextQuality=(fresher && obs.ipQuality) ? obs.ipQuality : (saved.quality || obs.ipQuality || null);
        return {
          ...saved,
          ...(nextCountry ? {country:nextCountry} : {}),
          ...(nextQuality ? {quality:nextQuality} : {}),
          ...(fresher && obs.exitAt ? {verifiedAt:new Date(obs.exitAt).toISOString()} : {})
        };
      };
      const payload={...card,filteredNodeCount:filtered_node_count ?? card.node_count,regions,latestReport:latestRows[0] ?? null,providerRetest:providerRetest ? retestSummary : null,sampleLimit:detailReporterLimit,nodes:safeNodes.map(nodeId=>{
        const obs=usersByNode.get(nodeId);
        const fullNode=byId.get(nodeId);
        return {
          id:nodeId,
          ...(fullNode?.config ? {config:fullNode.config} : {}),
          provider:provider_nodes?.[nodeId] ?? null,providerRetest:retestedNodes?.[nodeId] ?? null,
          usage:obs ? {id:obs.id,total:obs.total,passed:obs.passed,delay:obs.delay} : null,
          exitRegion:mergedExitFor(nodeId)
        };
      })};
      await cache.set(cacheKey,JSON.stringify(payload),{EX:120}).catch(()=>{});
      return payload;
    })();
    inFlightDetails.set(cacheKey,computePromise);
    try {
      return formatOut(await computePromise);
    } finally {
      inFlightDetails.delete(cacheKey);
    }
  }

  async function refreshSource(source, user, { force=false, background=false, timeoutMs=20000 }={}) {
    if (source.kind==='list') throw new HttpError(409,'此来源为上传的节点列表，由提供者发布新版');
    if (!force && Date.now()-new Date(source.fetched_at).getTime() < refreshCooldownMs) {
      throw new HttpError(429,'距离上次拉取未满 2 小时，已保留上次节点');
    }
    if (!force && source.last_refresh_error && source.next_refresh_at && Date.now() < new Date(source.next_refresh_at).getTime()) {
      throw new HttpError(429,'该来源近期拉取异常，暂处于冷却期，已保留上次节点');
    }
    if (refreshing>=8 || (!background && refreshing>=4)) throw new HttpError(429,'服务器拉取任务繁忙，请稍后再试');
    if (user && !force) await throttle(['refresh',user.id],10,600);
    const refreshId=randomUUID();
    const claim=force
      ? await db.query(`UPDATE sources SET refresh_started_at=now(),refresh_id=$2
         WHERE id=$1 AND (refresh_started_at IS NULL OR refresh_started_at<=now()-interval '60 seconds')
         AND version=$3 AND enabled AND takedown_at IS NULL`,[source.id,refreshId,source.version])
      : await db.query(`UPDATE sources SET refresh_started_at=now(),refresh_id=$2
         WHERE id=$1 AND fetched_at<=now()-($4::bigint * interval '1 millisecond')
          AND (coalesce(last_refresh_error,'')='' OR next_refresh_at IS NULL OR next_refresh_at<=now())
          AND (refresh_started_at IS NULL OR refresh_started_at<=now()-interval '60 seconds')
          AND version=$3 AND enabled AND takedown_at IS NULL`,[source.id,refreshId,source.version,refreshCooldownMs]);
    if (!claim.rowCount) throw new HttpError(429,'这个来源 2 小时内已拉取过或正在拉取');
    refreshing++;
    try {
      const upstreamUrl=unpackSourceUrl(source.upstream_url);
      const fetched=await fetchSource(upstreamUrl,{timeoutMs});
      const {nodes}=normalizeNodes(typeof fetched==='string' ? fetched : fetched.body,{keywords:source.filter_keywords,allowEmpty:true});
      const canonical=JSON.stringify(nodes);
      const plainPacked=await zip(canonical);
      const {rows:[curRow]}=await db.query('SELECT body FROM sources WHERE id=$1',[source.id]);
      const prevCanonical=curRow?.body ? (await unzip(unpackSourceBody(curRow.body))).toString('utf8') : '';
      const changed=prevCanonical!==canonical;
      const packed=packSourceBody(plainPacked);
      const {rows}=await db.query(`UPDATE sources SET body=$3,fingerprints=$4::text[],node_count=cardinality($4::text[]),
        version=version+CASE WHEN $7::boolean THEN 1 ELSE 0 END,
        updated_at=CASE WHEN $7::boolean THEN now() ELSE updated_at END,
        fetched_at=now(),refresh_id=NULL,refresh_started_at=NULL,quota=$6,
        last_refresh_error='',next_refresh_at=now()+interval '8 hours',
        exit_regions=CASE WHEN $7::boolean THEN
          coalesce((SELECT jsonb_object_agg(e.key,e.value) FROM jsonb_each(exit_regions) e WHERE e.key=ANY($4::text[])), '{}'::jsonb)
          ELSE exit_regions END,
        exit_countries=CASE WHEN $7::boolean THEN
          coalesce((SELECT array_agg(DISTINCT upper(e.value->>'country') ORDER BY upper(e.value->>'country'))
            FROM jsonb_each(exit_regions) e WHERE e.key=ANY($4::text[]) AND (e.value->>'country') ~ '^[A-Za-z]{2}$' AND upper(e.value->>'country') NOT IN ('XX','ZZ')),'{}'::text[])
          ELSE exit_countries END
        WHERE id=$1 AND refresh_id=$2 AND version=$5 AND enabled
        RETURNING id,version,fetched_at`,[source.id,refreshId,packed,nodes.map(n=>n.id),source.version,cleanQuota(fetched.quota),changed]);
      if (!rows.length) throw new HttpError(409,'来源已变更，请重新打开');
      evictSourceNodeCache(source.id);
      await invalidate();
      return rows[0];
    } catch (error) {
      // The last good body stays available. Apply stronger backoff for permanent upstream errors.
      const errMsg=String(error?.message || '拉取失败').slice(0,200);
      const isPermanent=/HTTP (403|404|410|422)|超过 16 MiB|无法解析|公网 HTTPS|跳转次数过多/i.test(errMsg);
      const backoffHours=isPermanent ? 8 : 2;
      await db.query(`UPDATE sources SET refresh_id=NULL,refresh_started_at=NULL,last_refresh_error=$3,
        next_refresh_at=CASE WHEN kind='url' THEN now()+($4::int * interval '1 hour') ELSE next_refresh_at END
        WHERE id=$1 AND refresh_id=$2`,[source.id,refreshId,errMsg,backoffHours]);
      throw error;
    } finally { refreshing--; }
  }

  async function forceRefreshSource(sourceId) {
    const {rows:[src]}=await db.query('SELECT id,owner_id,version,enabled,kind,upstream_url,fetched_at,filter_keywords,takedown_at FROM sources WHERE id=$1',[sourceId]);
    if (!src) throw new HttpError(404,'来源不存在');
    if (src.kind!=='url') throw new HttpError(409,'只有订阅链接来源支持服务端拉取');
    if (!src.enabled || src.takedown_at) throw new HttpError(409,'来源未上架，无法拉取');
    return refreshSource(src,null,{force:true});
  }

  let schedulerRunning=false;
  let lastCleanupAt=0;
  let lastGithubSyncAt=0;
  async function runSchedulerTick() {
    if (schedulerRunning) return { refreshed: 0, failed: 0, cleanedReports: 0 };
    schedulerRunning=true;
    let refreshed=0, failed=0, cleanedReports=0;
    try {
      // 仅拉取 7 天内仍被任意订阅使用的活跃 URL 来源；超过 7 天无人更新/拉取的来源自动休眠
      const {rows:due}=await db.query(`SELECT s.id,s.owner_id,s.version,s.enabled,s.kind,s.upstream_url,s.fetched_at,s.filter_keywords,s.last_refresh_error,s.next_refresh_at
        FROM sources s JOIN accounts a ON a.id=s.owner_id
        WHERE s.kind='url' AND s.enabled AND a.enabled AND s.takedown_at IS NULL
          AND (s.next_refresh_at IS NULL OR s.next_refresh_at<=now())
          AND s.fetched_at<=now()-($1::bigint * interval '1 millisecond')
          AND EXISTS (SELECT 1 FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id] AND sub.last_pulled_at > now() - interval '7 days')
        ORDER BY coalesce(s.next_refresh_at, s.fetched_at) ASC LIMIT 3`,[refreshCooldownMs]);
      for (const src of due) {
        try {
          await refreshSource(src,null,{force:false,background:true});
          refreshed++;
        } catch {
          failed++;
        }
      }
      if (Date.now()-lastCleanupAt>=3600000) {
        const rep=await db.query("DELETE FROM usage_reports WHERE tested_at < now() - interval '7 days'");
        cleanedReports=rep.rowCount || 0;
        await db.query("DELETE FROM node_reports WHERE tested_at < now() - interval '7 days'");
        await db.query('DELETE FROM email_codes WHERE expires_at < now()');
        await db.query('DELETE FROM sessions WHERE expires_at < now()');
        await db.query("DELETE FROM pull_stats_hourly WHERE hour < now() - interval '72 hours'");
        await db.query("DELETE FROM promo_clicks_hourly WHERE hour < now() - interval '14 days'").catch(()=>{});
        await db.query("DELETE FROM promo_clicks_daily WHERE day < (now() AT TIME ZONE 'Asia/Shanghai')::date - 90").catch(()=>{});
        await db.query("DELETE FROM promo_click_uniques WHERE day < (now() AT TIME ZONE 'Asia/Shanghai')::date - 60").catch(()=>{});
        lastCleanupAt=Date.now();
      }
      if (enableScheduler && Date.now()-lastGithubSyncAt>=1800000) {
        lastGithubSyncAt=Date.now();
        const rel=await loadClientRelease().catch(()=>null);
        if (rel?.githubAutoSync && rel.githubRepo) {
          void syncGithubReleaseNow({preferGithubVersion:true}).catch(()=>{});
        }
      }
      return { refreshed, failed, cleanedReports };
    } finally {
      schedulerRunning=false;
    }
  }

  async function loadProfile(id,ownerId,client=db) {
    if (id===0 || id==='0') return officialProfile;
    if (!/^[1-9]\d{0,17}$/.test(String(id))) throw new HttpError(422,'规则配置无效');
    const {rows:[row]}=await client.query('SELECT id,settings,updated_at FROM rule_profiles WHERE id=$1 AND owner_id=$2',[id,ownerId]);
    if (!row) throw new HttpError(404,'规则配置不存在');
    return {id:row.id,updatedAt:row.updated_at,...migrateLegacyProfile(row.settings)};
  }

  async function loadCurrentSourcesForSubscription(sourceIds, withNodes=true, viewerId=null) {
    if (!sourceIds?.length) return new Map();
    const {rows}=await db.query(`SELECT s.id,s.version,s.title,s.owner_id AS "providerId",s.is_private AS "isPrivate",
      (s.enabled AND a.enabled AND (NOT s.is_private OR ($2::bigint IS NOT NULL AND (s.owner_id=$2 OR EXISTS(
        SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$2))))) AS available
      FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE s.id=ANY($1::uuid[])`,[sourceIds,viewerId]);
    const current=new Map(rows.map(row=>[row.id,row]));
    if (!withNodes) return current;
    const active=rows.filter(row=>row.available);
    if (active.length) {
      const {rows:contents}=await db.query(`SELECT s.id,s.version,s.body,s.exit_regions FROM sources s JOIN accounts a ON a.id=s.owner_id
        WHERE s.id=ANY($1::uuid[]) AND s.enabled AND a.enabled`,[active.map(row=>row.id)]);
      await Promise.all(active.map(async row=>{
        const payload=contents.find(item=>item.id===row.id);
        if (!payload || payload.version!==row.version) throw new HttpError(409,'来源刚刚更新，请稍后重试');
        row.nodes=await loadParsedSourceNodes(payload.id,payload.version,payload.body,payload.exit_regions);
      }));
    }
    return current;
  }

  async function rebaseAndPersistSubscription(subscription, currentMap) {
    const selections=subscription.selected_sources;
    if (!selections) return {prunedCount:0,updatedCount:0,changed:false};
    const rebased=rebaseSelections(selections,currentMap);
    if (!rebased.changed) return rebased;
    await db.query(
      `UPDATE subscriptions SET selected_sources=$2,source_ids=$3,followed_source_ids=$4,source_versions=$5,updated_at=clock_timestamp()
       WHERE id=$1 AND date_trunc('milliseconds',updated_at)=date_trunc('milliseconds',$6::timestamptz)`,
      [subscription.id,JSON.stringify(rebased.selections),rebased.sourceIds,rebased.followedSourceIds,rebased.sourceVersions,subscription.updated_at]
    ).catch(()=>{});
    return rebased;
  }

  async function compositionState(subscription, forExport=false, exportFormat='clash') {
    const selections=subscription.selected_sources;
    const meta=await loadCurrentSourcesForSubscription(subscription.source_ids,false,subscription.owner_id);
    const rows=[...meta.values()];
    if (!selections) {
      if (forExport && (rows.length!==subscription.source_ids.length || rows.some(row=>!row.available))) {
        throw new HttpError(404,'历史组合引用的来源已下架，请重新保存组合');
      }
      return {legacy:true,body:subscription.body,skipped:0,sources:rows.map(({id,title,providerId,version,available})=>({
        id,title,providerId,version,status:available ? 'legacy' : 'source_unavailable',nodes:[]
      }))};
    }

    const profile=await loadProfile(subscription.profile_id,subscription.owner_id);
    const fmt=exportFormat==='v2ray' ? 'v2ray' : 'clash';
    const cacheKey=key(forExport ? 'export-v3' : 'sel-v1',forExport ? fmt : 'json',hash(JSON.stringify([subscription.id,subscription.updated_at,profile.id,profile.updatedAt,
      rows.map(row=>[row.id,row.version,row.available]).sort()
    ])).toString('hex'));
    if (forExport) {
      const cached=await cache.get(cacheKey).catch(()=>null);
      if (cached) return JSON.parse(cached);
      const flight=inFlightExports.get(cacheKey);
      if (flight) return flight;
    } else {
      const cached=await cache.get(cacheKey).catch(()=>null);
      if (cached) return JSON.parse(cached);
      const flight=inFlightSelections.get(cacheKey);
      if (flight) return flight;
    }

    const compute=async()=>{
      const current=await loadCurrentSourcesForSubscription(subscription.source_ids,true,subscription.owner_id);
      const resolved=resolveSelections(selections,current);
      if (resolved.needsRebase) {
        const lockKey=key('rebase-lock',subscription.id);
        cache.set(lockKey,'1',{NX:true,EX:10}).then(ok=>{
          if (ok) return rebaseAndPersistSubscription(subscription,current);
        }).catch(()=>{});
      }
      if (!forExport) {
        const out={
          sources:resolved.sources,
          profileId:profile.id,
          available:resolved.nodes.length,
          prunedCount:resolved.prunedCount,
          updatedCount:resolved.updatedCount
        };
        const serialized=JSON.stringify(out);
        if (serialized.length<2*1024*1024) await cache.set(cacheKey,serialized,{EX:60}).catch(()=>{});
        return out;
      }
      let rawPlain;
      let skipped=0;
      if (fmt==='v2ray') {
        const rendered=renderV2raySubscription(resolved.nodes);
        rawPlain=rendered.body;
        skipped=rendered.skipped;
      } else {
        rawPlain=Buffer.from(renderProfile(resolved.nodes,profile),'utf8');
      }
      const body=await zip(rawPlain);
      const etag=`"${hash(rawPlain).toString('hex').slice(0,32)}"`;
      const out={body:body.toString('base64'),etag,skipped,format:fmt};
      if (body.length<4*1024*1024) await cache.set(cacheKey,JSON.stringify(out),{EX:300}).catch(()=>{});
      return out;
    };

    const task=compute();
    const map=forExport ? inFlightExports : inFlightSelections;
    map.set(cacheKey,task);
    try { return await task; }
    finally { map.delete(cacheKey); }
  }

  async function listCatalogCountries(user) {
    const {rows:[privAccess]}=await db.query(
      `SELECT (EXISTS(SELECT 1 FROM sources WHERE owner_id=$1 AND is_private AND enabled)
         OR EXISTS(SELECT 1 FROM source_shares WHERE account_id=$1)) AS ok`,[user.id]
    );
    const scope=privAccess?.ok ? String(user.id) : 'public';
    const epoch=await get('catalog-revision') || '0';
    const ck=key('catalog-countries',epoch,scope);
    const cached=await cache.get(ck).catch(()=>null);
    if (cached) return JSON.parse(cached);
    const {rows}=await db.query(`SELECT c AS code,count(*)::int AS count
      FROM sources s JOIN accounts a ON a.id=s.owner_id, unnest(s.exit_countries) AS c
      WHERE s.enabled AND a.enabled
        AND (NOT s.is_private OR s.owner_id=$1::bigint OR EXISTS(
          SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$1::bigint))
      GROUP BY 1 ORDER BY 2 DESC, 1 ASC`,[user.id]);
    await cache.set(ck,JSON.stringify(rows),{EX:30}).catch(()=>{});
    return rows;
  }

  const effectiveDbUrl=options.databaseUrl ?? process.env.MCII_DATABASE_URL ?? 'postgresql://mcii:mcii-local-db-password@127.0.0.1:55432/mcii';
  const effectiveRedisUrl=options.redisUrl ?? process.env.MCII_REDIS_URL ?? 'redis://127.0.0.1:56379';
  const upstreamSync=createUpstreamSyncService({
    db,
    dataKey,
    databaseUrl:effectiveDbUrl,
    redisUrl:effectiveRedisUrl,
    cachePrefix:prefix,
    loadSiteName:async()=>(await loadSiteSettings()).siteName || 'MCII 节点共享',
    invalidateAll:async()=>{
      clearSourceNodeCache();
      await invalidate();
    },
    allowLocalOrigin:Boolean(options.allowLocalUpstreamSync)
  });

  const adminHandler=createAdminHandlers({
    db,dataKey,cache,key,handleOAuth,oauthOrigin,bodyOf,send,publicStats,loadSmtpConfig,loadSiteSettings,
    loadClientRelease,normalizeClientRelease,saveClientRelease,buildReleasePayload,
    syncGithubReleaseNow,streamUploadBinary,uploadToR2,resolveDesktopBinary,localBinaryMeta,
    loadParsedSourceNodes,loadCurrentSourcesForSubscription,loadProfile,unpackSourceBody,
    invalidateSiteSettings,sendMail,passwordBytes,forceRefreshSource,invalidate,upstreamSync
  });

  async function handle(req,res) {

    const url=new URL(req.url,'http://localhost');
    const method=req.method;
    const path=url.pathname;
    if (serveWeb && method==='GET' && ['/app/','/web','/web/'].includes(path)) {
      res.writeHead(302,{Location:'/app','Cache-Control':'no-store'});
      return res.end();
    }
    if ((serveWeb || path==='/portal.css') && method==='GET' && Object.hasOwn(webFiles,path)) {
      const [file,contentType]=webFiles[path];
      const fileUrl=new URL('../ui/'+file,import.meta.url);
      const info=await stat(fileUrl);
      let entry=webFileCache.get(path);
      if (!entry || entry.mtimeMs!==info.mtimeMs || entry.size!==info.size) {
        const raw=await readFile(fileUrl);
        const etag=`"${hash(raw).toString('hex').slice(0,20)}"`;
        const canGzip=raw.length>=1024 && /^(text\/|image\/svg)/.test(contentType);
        const gz=canGzip ? await zip(raw) : null;
        entry={mtimeMs:info.mtimeMs,size:info.size,raw,gz,etag};
        webFileCache.set(path,entry);
      }
      const isMedia=/^(image\/|font\/)/.test(contentType);
      const cacheControl=isMedia ? 'public, max-age=3600, stale-while-revalidate=86400' : 'public, max-age=0, must-revalidate';
      const baseHeaders={'Content-Type':contentType,'Cache-Control':cacheControl,'X-Content-Type-Options':'nosniff','ETag':entry.etag,'Vary':'Accept-Encoding'};
      if (req.headers['if-none-match']===entry.etag) {
        res.writeHead(304,baseHeaders);
        return res.end();
      }
      if (entry.gz && acceptsGzip(req)) {
        res.writeHead(200,{...baseHeaders,'Content-Encoding':'gzip','Content-Length':entry.gz.length});
        return res.end(entry.gz);
      }
      res.writeHead(200,{...baseHeaders,'Content-Length':entry.raw.length});
      return res.end(entry.raw);
    }
    const avatarMatch=path.match(/^\/api\/avatars\/([1-9]\d{0,17})$/);
    if (avatarMatch && ['GET','HEAD'].includes(method)) {
      const accountId=avatarMatch[1];
      let cachedAv=avatarCache.get(accountId);
      if (cachedAv) {
        avatarCache.delete(accountId);
        avatarCache.set(accountId,cachedAv);
      } else {
        const {rows:[row]}=await db.query('SELECT avatar_bytes,avatar_mime,avatar_version,avatar FROM accounts WHERE id=$1 AND enabled',[accountId]);
        if (!row) throw new HttpError(404,'头像不存在');
        let bytes=row.avatar_bytes;
        let mime=row.avatar_mime || 'image/png';
        if (!bytes && row.avatar) {
          const legacy=decodeLegacyDataAvatar(row.avatar);
          if (legacy) { bytes=legacy.bytes; mime=legacy.mime; }
        }
        if (!bytes?.length) throw new HttpError(404,'头像不存在');
        const etag=`"av-${accountId}-${Math.max(1,Number(row.avatar_version || 1))}"`;
        cachedAv={bytes,mime,etag};
        putAvatarCache(accountId,cachedAv);
      }
      const isVersioned=url.searchParams.has('v');
      const headers={
        'Content-Type':cachedAv.mime,
        'ETag':cachedAv.etag,
        'Cache-Control':isVersioned ? 'public, max-age=604800, immutable' : 'public, max-age=86400',
        'X-Content-Type-Options':'nosniff',
        'Cross-Origin-Resource-Policy':'cross-origin',
        'Access-Control-Allow-Origin':'*',
        'Content-Length':cachedAv.bytes.length
      };
      if (req.headers['if-none-match']===cachedAv.etag) {
        res.writeHead(304,headers);
        return res.end();
      }
      res.writeHead(200,headers);
      if (method==='HEAD') return res.end();
      return res.end(cachedAv.bytes);
    }
    if (path==='/healthz' && method==='GET') {
      await db.query('SELECT 1'); await cache.ping();
      return send(res,200,{ok:true});
    }
    if (path==='/api/public/stats' && method==='GET') {
      const data=await publicStats();
      const etag=`"${hash(JSON.stringify(data)).toString('hex').slice(0,20)}"`;
      const headers={'Cache-Control':'public, max-age=0, must-revalidate','ETag':etag};
      if (req.headers['if-none-match']===etag) return send(res,304,null,headers);
      return send(res,200,data,headers);
    }
    if (path==='/go/promo' && ['GET','HEAD'].includes(method)) {
      const site=await loadSiteSettings();
      if (!site.cornerPromoEnabled || !site.cornerPromoUrl) {
        throw new HttpError(404,'推广入口未启用');
      }
      const {isBot}=classifyPromoVisitor(req,url);
      const humanInc=isBot ? 0 : 1;
      const botInc=isBot ? 1 : 0;
      const visitorHash=hash(ipFor(req,trustedCidrs)+'|'+String(req.headers['user-agent'] || '').slice(0,120)).toString('hex').slice(0,16);
      try {
        await Promise.all([
          db.query(`INSERT INTO promo_clicks_hourly(hour,human_clicks,bot_clicks)
            VALUES(date_trunc('hour',now()),$1,$2)
            ON CONFLICT(hour) DO UPDATE SET
              human_clicks=promo_clicks_hourly.human_clicks+excluded.human_clicks,
              bot_clicks=promo_clicks_hourly.bot_clicks+excluded.bot_clicks`,[humanInc,botInc]),
          db.query(`INSERT INTO promo_clicks_daily(day,human_clicks,bot_clicks)
            VALUES((now() AT TIME ZONE 'Asia/Shanghai')::date,$1,$2)
            ON CONFLICT(day) DO UPDATE SET
              human_clicks=promo_clicks_daily.human_clicks+excluded.human_clicks,
              bot_clicks=promo_clicks_daily.bot_clicks+excluded.bot_clicks`,[humanInc,botInc]),
          db.query(`INSERT INTO promo_click_uniques(day,visitor_hash,is_bot)
            VALUES((now() AT TIME ZONE 'Asia/Shanghai')::date,$1,$2)
            ON CONFLICT(day,visitor_hash) DO NOTHING`,[visitorHash,isBot])
        ]);
        await Promise.all([
          cache.del(key('admin-analytics','24h')),
          cache.del(key('admin-analytics','7d')),
          cache.del(key('admin-analytics','30d'))
        ]).catch(()=>{});
      } catch {}
      res.writeHead(302,{
        'Location':site.cornerPromoUrl,
        'Cache-Control':'no-store',
        'Referrer-Policy':'no-referrer',
        'X-Robots-Tag':'noindex, nofollow'
      });
      return res.end();
    }
    if (path==='/api/public/sources' && method==='GET') {
      const page=Math.max(1,Number.parseInt(url.searchParams.get('page') || '1',10) || 1);
      const pageSize=Math.min(24,Math.max(1,Number.parseInt(url.searchParams.get('pageSize') || '12',10) || 12));
      const offset=(page-1)*pageSize;
      const searchQ=(url.searchParams.get('q') || '').trim().toLowerCase().slice(0,80);
      const countryRaw=(url.searchParams.get('country') || '').trim().toUpperCase();
      const country=/^[A-Z]{2}$/.test(countryRaw) ? countryRaw : '';
      const epoch=await get('catalog-revision') || '0';
      const cacheKey=key('public-sources-v2',epoch,page,pageSize,country || 'all',hash(searchQ).toString('hex').slice(0,12));
      const cached=await cache.get(cacheKey).catch(()=>null);
      if (cached) return send(res,200,JSON.parse(cached),{'Cache-Control':'public, max-age=15, stale-while-revalidate=60'});

      const where=[
        's.enabled',
        'NOT s.is_private',
        's.takedown_at IS NULL',
        'a.enabled',
        `(s.max_users IS NULL OR (
          SELECT count(DISTINCT sub.owner_id)::int FROM subscriptions sub
          WHERE sub.source_ids @> ARRAY[s.id] AND sub.owner_id <> s.owner_id
        ) < s.max_users)`
      ];
      const availabilityScoreSql=`CASE
        WHEN s.rank_version=s.version AND s.rank_tested_at>now()-interval '${testWindow} days' THEN s.rank_score
        WHEN s.provider_version=s.version AND s.provider_total>0 THEN
          round(5800.0 * (s.provider_passed::double precision / s.provider_total::double precision)
            * (0.55 + 0.45 * LEAST(1.0, ln(1.0 + GREATEST(0.0, s.provider_passed::double precision)) / ln(61.0))))::int
        ELSE 0 END`;
      const params=[];
      const add=v=>{ params.push(v); return `$${params.length}`; };
      if (country) {
        const p=add(country);
        where.push(`s.exit_countries @> ARRAY[${p}]::text[]`);
      }
      if (searchQ) {
        const p=add(`%${searchQ}%`);
        where.push(`(lower(s.title) LIKE ${p} OR lower(a.display_name) LIKE ${p})`);
      }
      const whereSql=where.join(' AND ');
      const countParams=params.slice();
      const limitP=add(pageSize);
      const offsetP=add(offset);
      const [{rows:[{total}]},{rows}]=await Promise.all([
        db.query(`SELECT count(*)::int AS total FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE ${whereSql}`,countParams),
        db.query(`SELECT s.id,s.title,s.kind,s.node_count AS "nodeCount",
          a.id AS "ownerId",a.display_name AS provider,a.avatar,a.avatar_version,
          s.provider_passed AS "providerPassed",s.provider_total AS "providerTotal",
          s.provider_version AS "providerVersion",s.version,
          s.exit_countries AS "exitCountries",s.quota,
          s.updated_at AS "updatedAt",s.fetched_at AS "fetchedAt",
          r.reporters,r.passed,r.failed
          FROM sources s JOIN accounts a ON a.id=s.owner_id
          LEFT JOIN LATERAL (
            SELECT count(*)::int AS reporters,coalesce(sum(q.passed),0)::int AS passed,coalesce(sum(q.failed),0)::int AS failed
            FROM usage_reports q WHERE q.source_id=s.id AND q.account_id<>s.owner_id AND q.source_version=s.version AND q.tested_at>now()-interval '${testWindow} days'
          ) r ON true
          WHERE ${whereSql}
          ORDER BY (${availabilityScoreSql}) DESC,s.updated_at DESC,s.id DESC
          LIMIT ${limitP} OFFSET ${offsetP}`,params)
      ]);
      const items=rows.map(({ownerId,avatar,avatar_version,providerVersion,version,...row})=>({
        ...row,
        providerAvatar:avatarUrlFor({id:ownerId,avatar,avatar_version}),
        providerPassed:providerVersion===version ? row.providerPassed : 0,
        providerTotal:providerVersion===version ? row.providerTotal : 0,
        exitCountries:Array.isArray(row.exitCountries) ? row.exitCountries : []
      }));
      const payload={items,total,page,pageSize};
      await cache.set(cacheKey,JSON.stringify(payload),{EX:30}).catch(()=>{});
      return send(res,200,payload,{'Cache-Control':'public, max-age=15, stale-while-revalidate=60'});
    }
    const pubSourceNodesMatch=path.match(/^\/api\/public\/sources\/([a-f0-9-]+)\/nodes$/);
    if (pubSourceNodesMatch && uuid.test(pubSourceNodesMatch[1]) && method==='GET') {
      const sourceId=pubSourceNodesMatch[1];
      const page=Math.max(1,Number.parseInt(url.searchParams.get('page') || '1',10) || 1);
      const pageSize=Math.min(60,Math.max(1,Number.parseInt(url.searchParams.get('pageSize') || '48',10) || 48));
      const searchQ=(url.searchParams.get('q') || '').trim().toLowerCase().slice(0,80);
      const countryRaw=(url.searchParams.get('country') || '').trim().toUpperCase();
      const country=/^[A-Z]{2}$/.test(countryRaw) ? countryRaw : '';
      const epoch=await get('catalog-revision') || '0';
      const cacheKey=key('pub-src-nodes',epoch,sourceId,page,pageSize,country || 'all',hash(searchQ).toString('hex').slice(0,12));
      const cached=await cache.get(cacheKey).catch(()=>null);
      if (cached) return send(res,200,JSON.parse(cached),{'Cache-Control':'public, max-age=15, stale-while-revalidate=60'});

      const [{rows:[src]},{rows:reports}]=await Promise.all([
        db.query(`SELECT s.id,s.title,s.kind,s.version,s.node_count AS "nodeCount",
          s.body,s.provider_nodes AS "providerNodes",s.provider_version AS "providerVersion",
          s.provider_passed AS "providerPassed",s.provider_total AS "providerTotal",
          s.exit_regions AS "exitRegions",s.exit_countries AS "exitCountries",
          s.quota,s.fetched_at AS "fetchedAt",
          a.id AS "ownerId",a.display_name AS provider,a.avatar,a.avatar_version
          FROM sources s JOIN accounts a ON a.id=s.owner_id
          WHERE s.id=$1 AND s.enabled AND NOT s.is_private AND s.takedown_at IS NULL AND a.enabled
            AND (s.max_users IS NULL OR (
              SELECT count(DISTINCT sub.owner_id)::int FROM subscriptions sub
              WHERE sub.source_ids @> ARRAY[s.id] AND sub.owner_id <> s.owner_id
            ) < s.max_users)`,[sourceId]),
        db.query(`SELECT passed,failed,node_results FROM usage_reports
          WHERE source_id=$1 AND source_version=(SELECT version FROM sources WHERE id=$1)
            AND tested_at > now() - interval '${testWindow} days'`,[sourceId])
      ]);
      if (!src) throw new HttpError(404,'公开来源不存在');
      const parsedNodes=await loadParsedSourceNodes(src.id,src.version,src.body,src.exitRegions || {});
      const nodeStats=new Map();
      let repPassed=0,repFailed=0;
      for (const rep of reports) {
        repPassed+=Number(rep.passed || 0);
        repFailed+=Number(rep.failed || 0);
        if (rep.node_results && typeof rep.node_results==='object') {
          for (const [nid,info] of Object.entries(rep.node_results)) {
            const cur=nodeStats.get(nid) || {passed:0,samples:0,delaySum:0,delayCount:0};
            cur.samples++;
            if (info?.outcome==='pass') {
              cur.passed++;
              const dVal=Number.isFinite(info.delay) ? info.delay : (Number.isFinite(info.delayMs) ? info.delayMs : null);
              if (dVal!==null) { cur.delaySum+=dVal; cur.delayCount++; }
            }
            nodeStats.set(nid,cur);
          }
        }
      }
      const filtered=parsedNodes.filter(n=>{
        const nName=String(n.name || n.config?.name || '');
        if (country && n.exitCountry!==country) return false;
        if (searchQ && !nName.toLowerCase().includes(searchQ) && !String(n.config?.type || '').toLowerCase().includes(searchQ)) return false;
        return true;
      });
      const totalNodes=filtered.length;
      const start=(page-1)*pageSize;
      const pageItems=filtered.slice(start,start+pageSize);
      const pageNodeIds=pageItems.map(n=>n.id);
      const crossMap=new Map();
      if (pageNodeIds.length) {
        const {rows:crossRows}=await db.query(`SELECT node_id AS id,
          count(*)::int AS samples,
          count(*) FILTER (WHERE outcome='pass')::int AS passed,
          round(avg(delay) FILTER (WHERE outcome='pass' AND delay IS NOT NULL))::int AS "avgDelay",
          (array_agg(exit_country ORDER BY tested_at DESC) FILTER (WHERE exit_country IS NOT NULL))[1] AS "exitCountry"
          FROM node_reports
          WHERE node_id = ANY($1::text[]) AND account_id <> $2 AND tested_at > now() - interval '${testWindow} days'
          GROUP BY node_id`,[pageNodeIds,src.ownerId]);
        for (const cr of crossRows) crossMap.set(cr.id,cr);
      }
      const nodes=pageItems.map(n=>{
        const pInfo=src.providerVersion===src.version ? src.providerNodes?.[n.id] : null;
        const pDelay=pInfo?.outcome==='pass'
          ? (Number.isFinite(pInfo.delay) ? Math.round(pInfo.delay) : (Number.isFinite(pInfo.delayMs) ? Math.round(pInfo.delayMs) : null))
          : null;
        const uInfo=crossMap.get(n.id) || nodeStats.get(n.id);
        return {
          id:n.id,
          name:n.name || n.config?.name || '未命名节点',
          type:n.config?.type || 'unknown',
          exitCountry:n.exitCountry || uInfo?.exitCountry || null,
          providerPassed:pInfo ? pInfo.outcome==='pass' : null,
          providerDelay:pDelay,
          userAvgDelay:uInfo?.avgDelay ?? (uInfo?.delayCount ? Math.round(uInfo.delaySum/uInfo.delayCount) : null),
          userSamples:uInfo?.samples || 0,
          userPassRate:uInfo?.samples ? Math.round((uInfo.passed/uInfo.samples)*100) : null
        };
      });
      const payload={
        source:{
          id:src.id,
          title:src.title,
          kind:src.kind,
          provider:src.provider,
          providerAvatar:avatarUrlFor({id:src.ownerId,avatar:src.avatar,avatar_version:src.avatar_version}),
          nodeCount:src.nodeCount,
          providerPassed:src.providerVersion===src.version ? src.providerPassed : 0,
          providerTotal:src.providerVersion===src.version ? src.providerTotal : 0,
          exitCountries:Array.isArray(src.exitCountries) ? src.exitCountries : [],
          quota:src.quota || null,
          fetchedAt:src.fetchedAt,
          reporters:reports.length,
          reportPassed:repPassed,
          reportFailed:repFailed
        },
        nodes,
        totalNodes,
        page,
        pageSize
      };
      await cache.set(cacheKey,JSON.stringify(payload),{EX:30}).catch(()=>{});
      return send(res,200,payload,{'Cache-Control':'public, max-age=15, stale-while-revalidate=60'});
    }
    if (path==='/api/auth/options' && method==='GET') {
      const [site,smtp,providers]=await Promise.all([loadSiteSettings(),loadSmtpConfig(),handleOAuth.getRuntime().then(r=>Object.keys(r).filter(k=>r[k]?.enabled && r[k]?.id && r[k]?.secret))]);
      return send(res,200,{
        registrationEnabled:site.registrationEnabled,
        requireEmail:site.requireEmail,
        emailEnabled:smtp.ready,
        directRegisterAllowed:site.registrationEnabled && (!site.requireEmail || smtp.ready),
        providers:oauthOrigin ? providers : [],
        maintenance:{enabled:site.maintenanceEnabled,message:site.maintenanceMessage}
      });
    }
    if (path==='/api/client/release' && method==='GET') {
      return send(res,200,await buildReleasePayload());
    }
    if ((path==='/downloads/mcii-desktop-windows-x64.exe' || path==='/api/client/download/windows') && ['GET','HEAD'].includes(method)) {
      const release=await loadClientRelease();
      const forceDirect=url.searchParams.get('direct')==='1';
      const cdnUrl=release.r2PublicUrl || release.windowsUrl || '';
      if (!forceDirect && cdnUrl && release.distributionMode==='cloudflare') {
        res.writeHead(302,{Location:cdnUrl,'Cache-Control':'no-store','X-MCII-Distribution':'cloudflare'});
        return res.end();
      }
      const binPath=resolveDesktopBinary(release);
      if (!binPath) throw new HttpError(404,'桌面客户端安装包尚未构建');
      if (activeDownloads >= release.maxConcurrentDownloads) {
        throw new HttpError(429,'当前下载人数较多，请稍后再试或切换 Cloudflare CDN 渠道');
      }
      const info=await stat(binPath);
      const totalSize=info.size;
      const limitBps=release.downloadLimitKbps>0 ? release.downloadLimitKbps*1024 : 0;
      const safeName=release.windowsFileName || 'MCII-Desktop-Windows-x64.exe';
      const baseHeaders={
        'Content-Type':'application/octet-stream',
        'Accept-Ranges':'bytes',
        'Content-Disposition':`attachment; filename="${safeName.replace(/"/g,'')}"`,
        'Cache-Control':'no-store',
        'X-MCII-Distribution':'server',
        ...(limitBps>0 && {'X-RateLimit-Bytes-Per-Second':String(limitBps)})
      };
      let start=0;
      let end=totalSize-1;
      let statusCode=200;
      const rangeHeader=req.headers.range;
      if (typeof rangeHeader==='string') {
        const m=rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
        if (m) {
          start=m[1] ? Number(m[1]) : 0;
          end=m[2] ? Math.min(totalSize-1,Number(m[2])) : totalSize-1;
          if (start<0 || start>=totalSize || end<start) {
            res.writeHead(416,{'Content-Range':`bytes */${totalSize}`});
            return res.end();
          }
          statusCode=206;
          baseHeaders['Content-Range']=`bytes ${start}-${end}/${totalSize}`;
        }
      }
      baseHeaders['Content-Length']=end-start+1;
      res.writeHead(statusCode,baseHeaders);
      if (method==='HEAD') return res.end();
      activeDownloads++;
      let released=false;
      const releaseSlot=()=>{ if (!released) { released=true; activeDownloads=Math.max(0,activeDownloads-1); } };
      const fileStream=createReadStream(binPath,{start,end});
      const limiter=createRateLimitTransform(limitBps);
      fileStream.on('error',()=>{ releaseSlot(); res.destroy(); });
      res.on('close',()=>{ releaseSlot(); fileStream.destroy(); limiter?.destroy(); });
      res.on('finish',releaseSlot);
      if (limiter) fileStream.pipe(limiter).pipe(res);
      else fileStream.pipe(res);
      return;
    }
    if (path.startsWith('/sub/') && ['GET','HEAD'].includes(method)) {
      const token=path.slice(5);
      if (!tokenFormat.test(token)) throw new HttpError(404,'订阅链接无效');
      const format=detectExportFormat(url.searchParams.get('format') || '', req.headers['user-agent'] || '');
      const {rows:[subscription]}=await db.query(`SELECT s.id,s.title,s.body,s.owner_id,s.source_ids,s.selected_sources,s.profile_id,s.updated_at,s.last_pulled_at
        FROM subscriptions s JOIN accounts a ON a.id=s.owner_id WHERE s.token=$1 AND a.enabled`,[token]);
      if (!subscription) throw new HttpError(404,'订阅不存在');
      const state=await compositionState(subscription,true,format);
      const bodyBuf=typeof state.body==='string' ? Buffer.from(state.body,'base64') : state.body;
      if (!subscription.last_pulled_at || Date.now()-new Date(subscription.last_pulled_at).getTime()>300000) {
        db.query('UPDATE subscriptions SET last_pulled_at=now() WHERE id=$1',[subscription.id]).catch(()=>{});
      }
      if (method==='GET') {
        db.query(
          `INSERT INTO pull_stats_daily(day,subscription_id,account_id,pulls,clash_pulls,v2ray_pulls)
           VALUES((now() AT TIME ZONE 'Asia/Shanghai')::date,$1,$2,1,$3,$4)
           ON CONFLICT(day,subscription_id) DO UPDATE SET
             pulls=pull_stats_daily.pulls+1,
             clash_pulls=pull_stats_daily.clash_pulls+excluded.clash_pulls,
             v2ray_pulls=pull_stats_daily.v2ray_pulls+excluded.v2ray_pulls`,
          [subscription.id,subscription.owner_id,format==='clash'?1:0,format==='v2ray'?1:0]
        ).catch(()=>{});
        db.query(
          `INSERT INTO pull_stats_hourly(hour,subscription_id,account_id,pulls,clash_pulls,v2ray_pulls)
           VALUES(date_trunc('hour', now()),$1,$2,1,$3,$4)
           ON CONFLICT(hour,subscription_id) DO UPDATE SET
             pulls=pull_stats_hourly.pulls+1,
             clash_pulls=pull_stats_hourly.clash_pulls+excluded.clash_pulls,
             v2ray_pulls=pull_stats_hourly.v2ray_pulls+excluded.v2ray_pulls`,
          [subscription.id,subscription.owner_id,format==='clash'?1:0,format==='v2ray'?1:0]
        ).catch(()=>{});
      }
      const siteCfg=await loadSiteSettings();
      const subOrigins=resolveSubOrigins(req,siteCfg);
      const originBase=subOrigins.publicBase || subOrigins.localBase;
      const titleB64=Buffer.from(subscription.title || 'MCII节点共享','utf8').toString('base64');
      const headers={
        'Content-Type':format==='v2ray' ? 'text/plain; charset=utf-8' : 'application/yaml; charset=utf-8',
        'Cache-Control':'private, no-store',
        'Vary':'Accept-Encoding, User-Agent',
        'Referrer-Policy':'no-referrer',
        'profile-title':`base64:${titleB64}`,
        'Profile-Web-Page-Url':originBase,
        'X-Subscription-Format':format,
        'X-Subscription-Skipped':String(state.skipped ?? 0),
        ...(state.etag && {'ETag':state.etag}),
        'Content-Disposition':`attachment; filename*=UTF-8''${encodeURIComponent((subscription.title || 'mcii') + (format==='v2ray' ? '.txt' : '.yaml'))}`
      };
      if (state.etag && req.headers['if-none-match']===state.etag) {
        res.writeHead(304,headers);
        return res.end();
      }
      const compressed=acceptsGzip(req);
      res.writeHead(200,{...headers,...(compressed && {'Content-Encoding':'gzip'})});
      if (method==='HEAD') return res.end();
      return res.end(compressed ? bodyBuf : await unzip(bodyBuf));
    }
    if (path.startsWith('/api/auth/oauth/') || path.startsWith('/api/v1/auth/oauth/')) return handleOAuth(req,res,url);
    if (path==='/api/auth/email/code' && method==='POST') return authHandlers.sendPublicEmailCode(req,res);
    if (path==='/api/auth/login/code' && method==='POST') return authHandlers.loginWithEmailCode(req,res);
    if (path==='/api/auth/password/reset' && method==='POST') return authHandlers.resetPasswordByEmail(req,res);
    if (method==='POST' && ['/api/auth/register','/api/auth/login','/api/admin/login'].includes(path)) {
      const input=await bodyOf(req);
      const name=text(input.username,254,'账号').toLowerCase();
      const clientIp=ipFor(req,trustedCidrs);
      await throttle(['auth-ip',clientIp],30,600);
      await throttle(['auth-account',clientIp,hash(name).toString('hex')],10,900);
      if (typeof input.password!=='string' || Buffer.byteLength(input.password)>1024 || !input.password) throw new HttpError(422,'密码无效');
      let account;
      if (path.endsWith('/register')) {
        const [site,smtp]=await Promise.all([loadSiteSettings(),loadSmtpConfig()]);
        if (!site.registrationEnabled) throw new HttpError(403,'当前已关闭新用户注册');
        if (site.requireEmail && !smtp.ready) {
          throw new HttpError(403,'当前仅支持邮箱验证注册或第三方账号登录，请使用 GitHub / LINUX DO 登录');
        }
        if (!/^[a-z0-9_.-]{3,32}$/.test(name) || Buffer.byteLength(input.password)<8) throw new HttpError(422,'账号需为 3–32 个字母、数字或 ._-，密码至少 8 字节');
        if (name==='admin' || name===adminName) throw new HttpError(409,'该账号名称已保留');
        const display=text(input.displayName || name,48,'显示名');
        const email=cleanEmail(input.email, site.requireEmail);
        const pwdHash=await bcrypt.hash(passwordBytes(input.password),10);
        const client=await db.connect();
        try {
          await client.query('BEGIN');
          let verifiedAt=null;
          if (site.requireEmail || (email && smtp.ready)) {
            await verifyEmailCode(client,'register',email,input.code);
            verifiedAt=new Date();
          }
          const {rows}=await client.query(`INSERT INTO accounts (username,display_name,email,email_verified_at,password_hash) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT DO NOTHING RETURNING id,username,display_name,email,avatar,is_admin,(email_verified_at IS NOT NULL) AS "emailVerified"`,
            [name,display,email,verifiedAt,pwdHash]);
          if (!rows.length) throw new HttpError(409,'账号或邮箱已存在');
          await client.query('COMMIT');
          account={...rows[0],hasPassword:true,identities:[]};
        } catch (error) {
          await client.query('ROLLBACK').catch(()=>{});
          if (error.code==='23505') throw new HttpError(409,'账号或邮箱已存在');
          throw error;
        } finally { client.release(); }
      } else {
        const {rows}=await db.query(`SELECT id,username,display_name,email,avatar,avatar_version,enabled,password_hash,is_admin,email_verified_at
          FROM accounts WHERE lower(username)=$1 OR lower(email)=$1 ORDER BY (lower(username)=$1) DESC LIMIT 1`,[name]);
        const stored=rows[0];
        const noPassword=stored && (!stored.password_hash || stored.password_hash.startsWith('!'));
        if (noPassword && stored.enabled && path!=='/api/admin/login') {
          await bcrypt.compare(passwordBytes(input.password),dummyHash).catch(()=>{});
          const msg=stored.password_hash==='!email-reset'
            ? '该账号未设置密码，请使用邮箱验证码登录或点击「忘记密码」重置密码'
            : '该账号未设置密码，请使用第三方账号或邮箱验证码登录后再设置密码';
          throw new HttpError(409,msg);
        }
        const ok=await bcrypt.compare(passwordBytes(input.password),stored?.password_hash || dummyHash).catch(()=>false);
        if (!ok || !stored?.enabled || noPassword || (path==='/api/admin/login' && !stored.is_admin)) throw new HttpError(401,'账号或密码不正确');
        const {id,username,display_name,email,avatar,avatar_version,is_admin,email_verified_at}=stored;
        const idRows=await db.query('SELECT provider FROM account_identities WHERE account_id=$1 ORDER BY provider',[id]);
        account={id,username,display_name,email,avatar:avatarUrlFor({id,avatar,avatar_version}),is_admin,emailVerified:Boolean(email_verified_at),hasPassword:true,identities:idRows.rows.map(r=>r.provider)};
      }
      return send(res,200,await issueSession(account));
    }
    const user=await accountFor(req);
    const siteSettings=await loadSiteSettings();
    if (siteSettings.maintenanceEnabled && !user.is_admin && !['GET','HEAD','OPTIONS'].includes(method) && path!=='/api/auth/logout') {
      const msg=siteSettings.maintenanceMessage ? `系统维护中：${siteSettings.maintenanceMessage}` : '系统维护中，暂时只能查看与拉取订阅';
      return send(res,503,{error:msg,maintenance:true});
    }
    if (await adminHandler(req,res,url,user)) return;
    if (path==='/api/me/password' && method==='PUT') return authHandlers.changeMyPassword(req,res,user,reqTokenHash(req));
    if (path==='/api/me/email/code' && method==='POST') return authHandlers.sendBindEmailCode(req,res,user);
    if (path==='/api/me/email' && method==='PUT') return authHandlers.bindMyEmail(req,res,user);
    const unbindMatch=path.match(/^\/api\/me\/identities\/(github|linuxdo)$/);
    if (unbindMatch && method==='DELETE') return authHandlers.unbindOAuth(req,res,user,unbindMatch[1]);
    if (path==='/api/me/profile' && method==='PUT') {
      await throttle(['profile',user.id],15,600);
      const input=await bodyOf(req);
      const displayName=text(input.displayName,48,'显示名');
      const smtpCfg=await loadSmtpConfig();
      if ((smtpCfg.ready || siteSettings.requireEmail) && input.email!==undefined && (input.email || null)!==(user.email || null)) {
        throw new HttpError(400,'请使用邮箱验证码绑定或更换邮箱');
      }
      let email=user.email ?? null;
      if (!smtpCfg.ready && input.email!==undefined) {
        email=cleanEmail(input.email,false);
      }
      try {
        const {rows:[updated]}=await db.query(`UPDATE accounts SET display_name=$2,email=$3,
          email_verified_at=CASE WHEN $3 IS DISTINCT FROM email THEN NULL ELSE email_verified_at END
          WHERE id=$1
          RETURNING id,username,display_name,email,avatar,avatar_version,is_admin,(email_verified_at IS NOT NULL) AS "emailVerified",(password_hash<>'' AND password_hash NOT LIKE '!%') AS "hasPassword"`,[user.id,displayName,email]);
        await invalidate();
        return send(res,200,{...updated,avatar:avatarUrlFor(updated),identities:user.identities ?? []});
      } catch (error) {
        if (error.code==='23505') throw new HttpError(409,'该邮箱已被其他账号绑定');
        throw error;
      }
    }
    if (path==='/api/me/avatar' && method==='PUT') {
      await throttle(['avatar',user.id],10,600);
      const {avatar}=await bodyOf(req);
      if (avatar!==null && (typeof avatar!=='string' || avatar.length>32768 || !/^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/.test(avatar))) throw new HttpError(422,'头像格式无效');
      let nextUrl=null;
      if (avatar!==null) {
        const image=Buffer.from(avatar.split(',')[1],'base64');
        if (image.subarray(0,4).toString()!=='RIFF' || image.subarray(8,12).toString()!=='WEBP' || image.includes(Buffer.from('ANIM'))) throw new HttpError(422,'请上传静态 WebP 头像');
        const {rows:[row]}=await db.query(`UPDATE accounts SET avatar=NULL,avatar_bytes=$2,avatar_mime='image/webp',avatar_version=GREATEST(avatar_version,0)+1
          WHERE id=$1 RETURNING id,avatar_version`,[user.id,image]);
        nextUrl=avatarUrlFor(row);
      } else {
        await db.query('UPDATE accounts SET avatar=NULL,avatar_bytes=NULL,avatar_mime=NULL,avatar_version=0 WHERE id=$1',[user.id]);
      }
      if (avatarCache.has(String(user.id))) {
        avatarCacheBytes -= avatarCache.get(String(user.id)).bytes.length;
        avatarCache.delete(String(user.id));
      }
      await invalidate();
      return send(res,200,{avatar:nextUrl});
    }
    if (path==='/api/me' && method==='GET') return send(res,200,user);
    if (path==='/api/bootstrap' && method==='GET') {
      const [siteCfg,catalog,catalogCountries,subsRes,profilesRes,favsRes]=await Promise.all([
        loadSiteSettings(),
        listSources(new URL('http://localhost/api/catalog?mine=0'),user),
        listCatalogCountries(user),
        db.query('SELECT id,title,token,updated_at,last_pulled_at,source_ids,followed_source_ids,source_versions,profile_id FROM subscriptions WHERE owner_id=$1 ORDER BY updated_at DESC LIMIT 200',[user.id]),
        db.query(`SELECT id,settings->>'name' AS name,updated_at AS "updatedAt" FROM rule_profiles WHERE owner_id=$1 ORDER BY updated_at DESC`,[user.id]),
        db.query('SELECT provider_id FROM provider_favorites WHERE owner_id=$1',[user.id])
      ]);
      const subOrigins=resolveSubOrigins(req,siteCfg);
      return send(res,200,{
        user,
        catalog,
        catalogCountries,
        subscriptions:{items:subsRes.rows.map(row=>serializeSubscription(row,subOrigins))},
        ruleProfiles:{items:[{id:0,name:officialProfile.name,readonly:true},...profilesRes.rows]},
        favoriteProviderIds:favsRes.rows.map(r=>String(r.provider_id)),
        defaultFilterKeywords,
        limits:{maxCompositionSources,maxCompositionNodes}
      });
    }
    if (path==='/api/auth/logout' && method==='POST') {
      await db.query('DELETE FROM sessions WHERE token_hash=$1',[hash(req.headers.authorization.slice(7))]);
      return send(res,204);
    }
    if (path==='/api/catalog/countries' && method==='GET') return send(res,200,{items:await listCatalogCountries(user)});
    if (path==='/api/catalog' && method==='GET') return send(res,200,await listSources(url,user));
    if (path==='/api/test-ticket' && method==='POST') {
      const input=await bodyOf(req);
      if (!['publish','usage'].includes(input.type)) throw new HttpError(422,'测试用途无效');
      return send(res,200,await acquireTicket(user,req,input.type,input));
    }
    const sourceMatch=path.match(/^\/api\/sources\/([a-f0-9-]+)(?:\/(nodes|details|refresh|reports|edit|shares)(?:\/([1-9]\d{0,17}))?)?$/);
    if ((path==='/api/sources' && method==='POST') || (sourceMatch && uuid.test(sourceMatch[1]) && !sourceMatch[2] && method==='PUT')) {
      if (isWebClient(req)) throw new HttpError(403,'发布或编辑来源请使用桌面客户端完成本机实测后上传');
      await throttle(['publish',user.id],15,600);
      const existing=sourceMatch ? await sourceRow(sourceMatch[1],true,true) : null;
      if (existing && existing.owner_id!==user.id) throw new HttpError(403,'只有提供者可以更新来源');
      const input=await bodyOf(req);
      const ticket=await readTicket(user,'publish',input.ticket);
      const title=text(input.title,80,'来源名称');
      if (!Array.isArray(input.configs)) throw new HttpError(422,'缺少节点内容');
      const {nodes}=normalizeNodes(JSON.stringify(input.configs),{keywords:ticket.keywords});
      const serialized=JSON.stringify(nodes);
      if (ticket.signature!==hash(serialized).toString('hex')) throw new HttpError(422,'节点列表已变化，请重新测试');
      const results=existing && input.incremental===true
        ? checkedIncrementalResults(input.results,nodes.map(n=>n.id),existing.provider_nodes,existing.exit_regions)
        : checkedResults(input.results,nodes.map(n=>n.id),true);
      if (!results.passed) throw new HttpError(422,'至少有一个节点在自测中通过才能发布');
      if (!await cache.del(key('ticket',input.ticket))) throw new HttpError(409,'测试凭证已经使用');
      const maxUsers=parseMaxUsers(input.maxUsers);
      const isPrivate=typeof input.isPrivate==='boolean' ? input.isPrivate : (existing ? Boolean(existing.is_private) : false);
      let nextEnabled=typeof input.enabled==='boolean' ? input.enabled : (existing ? existing.enabled : true);
      if (existing?.takedown_at && nextEnabled) throw new HttpError(403,'该来源已被管理员下架，无法自行上架');
      if (existing?.takedown_at) nextEnabled=false;
      const packed=packSourceBody(await zip(serialized));
      const sealedUrl=packSourceUrl(ticket.upstream);
      const args=[existing?.id ?? randomUUID(),user.id,title,ticket.upstream ? 'url':'list',sealedUrl,packed,nodes.map(n=>n.id),results.passed,results.total,ticket.country,JSON.stringify(results.samples),maxUsers,JSON.stringify(ticket.keywords),ticket.quota,JSON.stringify(results.exits)];
      const write=existing
        ? await db.query(`UPDATE sources SET title=$3,kind=$4,upstream_url=$5,body=$6,fingerprints=$7::text[],node_count=cardinality($7::text[]),
          version=version+1,updated_at=now(),fetched_at=now(),provider_passed=$8,provider_total=$9,
          provider_country=$10,provider_nodes=$11,provider_tested_at=now(),provider_version=version+1,max_users=$12,filter_keywords=$13,quota=$14,refresh_id=NULL,refresh_started_at=NULL,
          last_refresh_error='',next_refresh_at=CASE WHEN $4='url' THEN now()+interval '8 hours' ELSE NULL END,
          rank_version=version+1,rank_tested_at=now(),rank_score=round(5800.0*$8::integer/GREATEST(1,$9::integer))::int,
          exit_regions=coalesce((SELECT jsonb_object_agg(e.key,e.value) FROM jsonb_each(exit_regions) e WHERE e.key=ANY($7::text[])), '{}'::jsonb) || $15::jsonb,
          exit_countries=coalesce((SELECT array_agg(DISTINCT upper(e.value->>'country') ORDER BY upper(e.value->>'country'))
            FROM jsonb_each(coalesce((SELECT jsonb_object_agg(e2.key,e2.value) FROM jsonb_each(exit_regions) e2 WHERE e2.key=ANY($7::text[])), '{}'::jsonb) || $15::jsonb) e
            WHERE (e.value->>'country') ~ '^[A-Za-z]{2}$' AND upper(e.value->>'country') NOT IN ('XX','ZZ')),'{}'::text[]),
          enabled=$17,is_private=$18
          WHERE id=$1 AND owner_id=$2 AND version=$16 RETURNING id,version,enabled,is_private AS "isPrivate"`,[...args,existing.version,nextEnabled,isPrivate])
        : await db.query(`INSERT INTO sources(id,owner_id,title,kind,upstream_url,body,fingerprints,node_count,provider_passed,provider_total,provider_country,provider_nodes,max_users,filter_keywords,quota,exit_regions,exit_countries,is_private,provider_tested_at,next_refresh_at,rank_score,rank_version,rank_tested_at)
          VALUES($1,$2,$3,$4,$5,$6,$7::text[],cardinality($7::text[]),$8,$9,$10,$11,$12,$13,$14,$15,$16::text[],$17::boolean,now(),CASE WHEN $4='url' THEN now()+interval '8 hours' ELSE NULL END,round(5800.0*$8::integer/GREATEST(1,$9::integer))::int,1,now()) RETURNING id,version,enabled,is_private AS "isPrivate"`,[...args,extractExitCountries(results.exits),isPrivate]);
      if (!write.rowCount) throw new HttpError(409,'来源已变更，请重试');
      await upsertNodeReports(db,user.id,results.samples,results.exits).catch(()=>{});
      await db.query(recomputeSourceRank,[write.rows[0].id,write.rows[0].version]).catch(()=>{});
      evictSourceNodeCache(write.rows[0].id);
      await invalidate();
      return send(res,existing ? 200:201,write.rows[0]);
    }
    if (sourceMatch && uuid.test(sourceMatch[1])) {
      const id=sourceMatch[1];
      const action=sourceMatch[2];
      const shareAccountId=sourceMatch[3];
      if (action==='shares') {
        const {rows:[srcOwner]}=await db.query('SELECT id,owner_id FROM sources WHERE id=$1',[id]);
        if (!srcOwner) throw new HttpError(404,'来源不存在');
        if (srcOwner.owner_id!==user.id && !user.is_admin) throw new HttpError(403,'仅来源提供者可管理私密共享');
        if (method==='GET' && !shareAccountId) {
          const {rows}=await db.query(
            `SELECT a.id AS "accountId",a.username,a.display_name AS "displayName",a.avatar,a.avatar_version,a.enabled,sh.created_at AS "createdAt"
             FROM source_shares sh JOIN accounts a ON a.id=sh.account_id
             WHERE sh.source_id=$1 ORDER BY sh.created_at DESC,a.id`,[id]
          );
          return send(res,200,{limit:200,items:rows.map(({avatar,avatar_version,...r})=>({...r,avatar:avatarUrlFor({id:r.accountId,avatar,avatar_version})}))});
        }
        if (method==='POST' && !shareAccountId) {
          await throttle(['source-share',user.id],20,600);
          const input=await bodyOf(req);
          const ref=String(input.target || '').trim().replace(/^@/,'');
          if (!ref || ref.length>80) throw new HttpError(422,'请输入用户 ID 或用户名');
          const {rows:[cntRow]}=await db.query('SELECT count(*)::int AS cnt FROM source_shares WHERE source_id=$1',[id]);
          if ((cntRow?.cnt ?? 0)>=200) throw new HttpError(422,'每个来源最多共享给 200 位用户');
          const uidMatch=ref.match(/^#?([1-9]\d{0,17})$/);
          const {rows:[target]}=uidMatch
            ? await db.query('SELECT id,username,display_name,avatar,avatar_version,enabled FROM accounts WHERE id=$1 OR lower(username)=lower($2) ORDER BY (id=$1) DESC LIMIT 1',[uidMatch[1],ref])
            : await db.query('SELECT id,username,display_name,avatar,avatar_version,enabled FROM accounts WHERE lower(username)=lower($1) LIMIT 1',[ref]);
          if (!target || !target.enabled) throw new HttpError(404,'找不到该用户或该用户不可用，请核对用户 ID 或用户名');
          if (String(target.id)===String(srcOwner.owner_id)) throw new HttpError(422,'来源提供者本人无需添加共享');
          const {rows:[ins]}=await db.query(
            `INSERT INTO source_shares(source_id,account_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING created_at`,[id,target.id]
          );
          if (!ins) throw new HttpError(409,'已共享给该用户');
          await invalidate();
          return send(res,201,{
            accountId:target.id,username:target.username,displayName:target.display_name,
            avatar:avatarUrlFor(target),enabled:target.enabled,createdAt:ins.created_at
          });
        }
        if (method==='DELETE' && shareAccountId) {
          const del=await db.query('DELETE FROM source_shares WHERE source_id=$1 AND account_id=$2',[id,shareAccountId]);
          if (!del.rowCount) throw new HttpError(404,'共享记录不存在');
          await invalidate();
          return send(res,204);
        }
      }
      if (method==='GET' && action==='edit') {
        const {rows:[row]}=await db.query(`SELECT s.id,s.owner_id,s.title,s.kind,s.enabled,s.is_private AS "isPrivate",s.upstream_url AS "upstreamUrl",
          s.max_users AS "maxUsers",s.filter_keywords AS "filterKeywords",s.version,s.body,s.provider_nodes,s.provider_version,s.exit_regions,
          s.takedown_at AS "takedownAt",s.takedown_reason AS "takedownReason",s.takedown_detail AS "takedownDetail"
          FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE s.id=$1 AND a.enabled`,[id]);
        if (!row) throw new HttpError(404,'来源不存在');
        if (row.owner_id!==user.id) throw new HttpError(403,'只有提供者可以编辑来源');
        const nodes=JSON.parse(await unzip(unpackSourceBody(row.body)));
        return send(res,200,{
          id:row.id,
          title:row.title,
          kind:row.kind,
          enabled:Boolean(row.enabled),
          isPrivate:Boolean(row.isPrivate),
          upstreamUrl:unpackSourceUrl(row.upstreamUrl),
          maxUsers:row.maxUsers,
          filterKeywords:row.filterKeywords ?? defaultFilterKeywords,
          version:row.version,
          takedownAt:row.takedownAt,
          takedownReason:row.takedownReason,
          takedownDetail:row.takedownDetail,
          nodes,
          providerNodes:row.provider_nodes ?? {},
          exitRegions:row.exit_regions ?? {}
        });
      }
      if (method==='PATCH' && !action) {
        if (isWebClient(req)) throw new HttpError(403,'管理已发布来源请使用桌面客户端');
        const input=await bodyOf(req);
        const {rows:[existing]}=await db.query(`SELECT id,owner_id,version,title,max_users,enabled,is_private,takedown_at
          FROM sources WHERE id=$1`,[id]);
        if (!existing) throw new HttpError(404,'来源不存在');
        if (existing.owner_id!==user.id) throw new HttpError(403,'只有提供者可以编辑来源');
        const title=Object.hasOwn(input,'title') ? text(input.title,80,'来源名称') : existing.title;
        const maxUsers=Object.hasOwn(input,'maxUsers') ? parseMaxUsers(input.maxUsers) : existing.max_users;
        const enabled=typeof input.enabled==='boolean' ? input.enabled : existing.enabled;
        const isPrivate=typeof input.isPrivate==='boolean' ? input.isPrivate : existing.is_private;
        if (existing.takedown_at && enabled) throw new HttpError(403,'该来源已被管理员下架，无法自行上架');
        const {rows:[updated]}=await db.query(`UPDATE sources SET title=$3,max_users=$4,enabled=$5,is_private=$6,updated_at=now()
          WHERE id=$1 AND owner_id=$2 RETURNING id,version,title,max_users AS "maxUsers",enabled,is_private AS "isPrivate"`,[id,user.id,title,maxUsers,enabled,isPrivate]);
        if (!updated) throw new HttpError(404,'来源不存在或不属于你');
        await invalidate();
        return send(res,200,updated);
      }
      if (method==='DELETE' && !action) {
        if (isWebClient(req)) throw new HttpError(403,'管理已发布来源请使用桌面客户端');
        const result=await db.query('DELETE FROM sources WHERE id=$1 AND owner_id=$2',[id,user.id]);
        if (!result.rowCount) throw new HttpError(404,'来源不存在或不属于你');
        await invalidate();
        return send(res,204);
      }
      if (method==='GET' && action==='details') {
        const detailsPayload=await sourceDetails(id,url,user.id);
        return send(res,200,isWebClient(req) ? stripExitQualityFromDetails(detailsPayload) : detailsPayload);
      }
      if (method==='GET' && action==='nodes') {
        const previous=(req.headers['if-none-match'] ?? '').match(/^"([a-f0-9-]+)-(\d{1,10})"$/);
        const knownVersion=previous?.[1]===id ? Number(previous[2]) : null;
        const {rows:[source]}=await db.query(`SELECT s.id,s.owner_id,s.max_users,s.version,s.fetched_at,
          CASE WHEN s.version=$2::bigint THEN NULL ELSE s.body END AS body
          FROM sources s JOIN accounts a ON a.id=s.owner_id
          WHERE s.id=$1 AND (s.enabled OR s.owner_id=$3) AND a.enabled
            AND (NOT s.is_private OR s.owner_id=$3 OR EXISTS(
              SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$3))`,[id,knownVersion,user.id]);
        if (!source) throw new HttpError(404,'来源已下架或不存在');
        await assertSourceCapacity(source,user.id);
        const etag=`"${source.id}-${source.version}"`;
        const headers={ETag:etag,'X-Fetched-At':source.fetched_at.toISOString(),'X-Source-Version':String(source.version),Vary:'Accept-Encoding'};
        if (source.body===null) return send(res,304,null,headers);
        const gzipBody=unpackSourceBody(source.body);
        const compressed=acceptsGzip(req);
        res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'private, no-cache',...headers,...(compressed ? {'Content-Encoding':'gzip'} : {})});
        return res.end(compressed ? gzipBody : await unzip(gzipBody));
      }
      if (method==='POST' && action==='refresh') return send(res,200,await refreshSource(await sourceRow(id,false,false,user.id),user));
      if (method==='POST' && action==='reports') {
        const source=await sourceRow(id,false,false,user.id);
        const input=await bodyOf(req);
        const ticket=await readTicket(user,'usage',input.ticket);
        if (ticket.sources[id]!==source.version) throw new HttpError(409,'来源已更新，请拉取新版再测');
        const {rows:[current]}=await db.query('SELECT fingerprints FROM sources WHERE id=$1 AND version=$2 AND enabled',[id,source.version]);
        if (!current) throw new HttpError(409,'来源已更新，请拉取新版再测');
        const {samples,exits,...results}=checkedResults(input.results,current.fingerprints,false);
        const claim=await cache.set(key('reported',input.ticket,id),'1',{NX:true,EX:testTicketSeconds});
        if (!claim) throw new HttpError(409,'这份测试已经回报');
        const own=source.owner_id===user.id;
        let providerUpdated=false;
        let exitUpdated=false;
        let client;
        try {
          client=await db.connect();
          await client.query('BEGIN');
          if (!(await client.query('SELECT id FROM sources WHERE id=$1 AND version=$2 AND enabled FOR UPDATE',[id,source.version])).rowCount) {
            throw new HttpError(409,'来源已更新，请拉取新版再测');
          }
          const observed=Object.fromEntries(Object.entries(exits).map(([key,value])=>[key,{...value,method:own?'desktop-egress':'community-egress'}]));
          if (Object.keys(observed).length) exitUpdated=(await client.query(`WITH next_exits AS (
            SELECT coalesce(exit_regions,'{}'::jsonb) || coalesce((
              SELECT jsonb_object_agg(k,
                CASE WHEN old IS NULL THEN v
                  ELSE (old || v)
                    || CASE
                        WHEN v->'quality' IS NOT NULL AND (
                          old->'quality' IS NULL
                          OR (v->'quality'->>'network') IS DISTINCT FROM (old->'quality'->>'network')
                          OR (v->'quality'->>'qualityScore') IS DISTINCT FROM (old->'quality'->>'qualityScore')
                          OR (v->'quality'->>'riskScore') IS DISTINCT FROM (old->'quality'->>'riskScore')
                        ) THEN jsonb_build_object('quality',v->'quality','verifiedAt',coalesce(v->>'verifiedAt',old->>'verifiedAt'))
                        WHEN old->'quality' IS NOT NULL THEN jsonb_build_object('quality',old->'quality')
                        ELSE '{}'::jsonb
                       END
                END
              ) FROM jsonb_each($2::jsonb) AS t(k,v)
              CROSS JOIN LATERAL (SELECT exit_regions->k AS old) AS saved
            ),'{}'::jsonb) AS regions
            FROM sources WHERE id=$1
          )
          UPDATE sources s SET
            exit_regions=nx.regions,
            exit_countries=coalesce((
              SELECT array_agg(DISTINCT upper(e.value->>'country') ORDER BY upper(e.value->>'country'))
              FROM jsonb_each(nx.regions) e
              WHERE (e.value->>'country') ~ '^[A-Za-z]{2}$' AND upper(e.value->>'country') NOT IN ('XX','ZZ')
            ),'{}'::text[])
          FROM next_exits nx WHERE s.id=$1`,[id,JSON.stringify(observed)])).rowCount>0;
          await client.query(`INSERT INTO usage_reports AS previous(source_id,account_id,source_version,passed,failed,tested_at,country,node_results)
           VALUES($1,$2,$3,$4,$5,now(),$6,$7) ON CONFLICT(source_id,account_id) DO UPDATE SET
           source_version=excluded.source_version,tested_at=excluded.tested_at,country=excluded.country,
           passed=excluded.passed+CASE WHEN previous.source_version=excluded.source_version AND previous.node_results<>'{}' THEN
             previous.passed-(SELECT count(*) FROM jsonb_object_keys(excluded.node_results) AS updated(id) WHERE previous.node_results->id->>'outcome'='pass') ELSE 0 END,
           failed=excluded.failed+CASE WHEN previous.source_version=excluded.source_version AND previous.node_results<>'{}' THEN
             previous.failed-(SELECT count(*) FROM jsonb_object_keys(excluded.node_results) AS updated(id) WHERE previous.node_results->id->>'outcome' IN ('fail','timeout')) ELSE 0 END,
           node_results=CASE WHEN previous.source_version=excluded.source_version THEN previous.node_results || excluded.node_results ELSE excluded.node_results END
           WHERE previous.source_version<=excluded.source_version`,
           [id,user.id,source.version,results.passed,results.failed,ticket.country,JSON.stringify(samples)]);
          await upsertNodeReports(client,user.id,samples,exits);
          if (own) providerUpdated=(await client.query(syncProviderRetest,[id])).rowCount>0;
          await client.query(recomputeSourceRank,[id,source.version]);
          await client.query('COMMIT');
        } catch (error) {
          await client?.query('ROLLBACK').catch(()=>{});
          await cache.del(key('reported',input.ticket,id)); throw error;
        } finally { client?.release(); }
        if (providerUpdated || exitUpdated || !own) await invalidate().catch(()=>{});
        return send(res,200,{...results,country:ticket.country});
      }
    }
    if (path==='/api/source-options' && method==='GET') return send(res,200,{defaultFilterKeywords},{'Cache-Control':'public, max-age=300'});
    if (path==='/api/providers' && method==='GET') {
      const search=url.searchParams.get('q')?.trim() ?? '';
      if (search.length>80) throw new HttpError(422,'搜索词太长');
      const favOnly=url.searchParams.get('favorites')==='1';
      const epoch=await get('catalog-revision') || '0';
      const cacheKey=key('providers',epoch,user.id,favOnly ? '1' : '0',hash(search).toString('hex').slice(0,12));
      const cached=await cache.get(cacheKey).catch(()=>null);
      if (cached) return send(res,200,JSON.parse(cached));
      const {rows}=await db.query(`SELECT a.id,a.display_name,(fav.provider_id IS NOT NULL) AS favorite
        FROM accounts a LEFT JOIN provider_favorites fav ON fav.provider_id=a.id AND fav.owner_id=$1
        WHERE a.enabled AND strpos(lower(a.display_name),lower($2))>0
          AND (fav.provider_id IS NOT NULL OR EXISTS(SELECT 1 FROM sources s WHERE s.owner_id=a.id AND s.enabled AND NOT s.is_private))
          AND ($3::boolean=false OR fav.provider_id IS NOT NULL)
        ORDER BY favorite DESC,lower(a.display_name),a.id LIMIT 100`,[user.id,search,favOnly]);
      const payload={items:rows};
      await cache.set(cacheKey,JSON.stringify(payload),{EX:30}).catch(()=>{});
      return send(res,200,payload);
    }
    const favoriteMatch=path.match(/^\/api\/providers\/([1-9]\d{0,17})\/favorite$/);
    if (favoriteMatch && ['PUT','DELETE'].includes(method)) {
      const id=favoriteMatch[1];
      if (method==='PUT') {
        const {rowCount}=await db.query(`INSERT INTO provider_favorites(owner_id,provider_id)
          SELECT $1,id FROM accounts WHERE id=$2 AND enabled
          ON CONFLICT(owner_id,provider_id) DO UPDATE SET provider_id=excluded.provider_id`,[user.id,id]);
        if (!rowCount) throw new HttpError(404,'提供者不存在');
      } else await db.query('DELETE FROM provider_favorites WHERE owner_id=$1 AND provider_id=$2',[user.id,id]);
      await invalidate();
      return send(res,200,{favorite:method==='PUT'});
    }
    const ruleMatch=path.match(/^\/api\/rule-profiles(?:\/(0|[1-9]\d{0,17}))?$/);
    if (ruleMatch) {
      const id=ruleMatch[1];
      if (method==='GET' && id==='0') {
        const headers={'Content-Type':'application/json','Cache-Control':'public, max-age=300','ETag':officialProfileEtag,'Vary':'Accept-Encoding'};
        if (req.headers['if-none-match']===officialProfileEtag) {
          res.writeHead(304,headers);
          return res.end();
        }
        if (acceptsGzip(req)) {
          if (!officialProfileGzip) officialProfileGzip=await zip(officialProfileJson);
          res.writeHead(200,{...headers,'Content-Encoding':'gzip','Content-Length':officialProfileGzip.length});
          return res.end(officialProfileGzip);
        }
        res.writeHead(200,{...headers,'Content-Length':officialProfileJson.length});
        return res.end(officialProfileJson);
      }
      if (method==='GET' && id) return send(res,200,await loadProfile(id,user.id));
      if (method==='GET') {
        const {rows}=await db.query(`SELECT id,settings->>'name' AS name,updated_at AS "updatedAt"
          FROM rule_profiles WHERE owner_id=$1 ORDER BY updated_at DESC`,[user.id]);
        return send(res,200,{items:[{id:0,name:officialProfile.name,readonly:true},...rows]});
      }
      if (id==='0' && ['PUT','DELETE'].includes(method)) throw new HttpError(403,'官方规则只读，请复制为私人规则');
      if (method==='DELETE' && id) {
        const client=await db.connect();
        try {
          await client.query('BEGIN');
          if (!(await client.query('SELECT id FROM rule_profiles WHERE id=$1 AND owner_id=$2 FOR UPDATE',[id,user.id])).rowCount) throw new HttpError(404,'规则配置不存在');
          if ((await client.query('SELECT 1 FROM subscriptions WHERE owner_id=$1 AND profile_id=$2 LIMIT 1',[user.id,id])).rowCount) throw new HttpError(409,'规则配置仍被组合引用');
          await client.query('DELETE FROM rule_profiles WHERE id=$1 AND owner_id=$2',[id,user.id]);
          await client.query('COMMIT');
        } catch(error) { await client.query('ROLLBACK').catch(()=>{}); throw error; } finally { client.release(); }
        return send(res,204);
      }
      if ((method==='POST' && !id) || (method==='PUT' && id)) {
        const profile=validateProfile(await bodyOf(req));
        const {rows:[row]}=id
          ? await db.query('UPDATE rule_profiles SET settings=$3,updated_at=now() WHERE id=$1 AND owner_id=$2 RETURNING id,updated_at AS "updatedAt"',[id,user.id,profile])
          : await db.query('INSERT INTO rule_profiles(owner_id,settings) VALUES($1,$2) RETURNING id,updated_at AS "updatedAt"',[user.id,profile]);
        if (!row) throw new HttpError(404,'规则配置不存在');
        return send(res,id ? 200:201,{...row,...profile});
      }
    }
    if (path==='/api/proxy-groups/preview' && method==='POST') {
      await throttle(['preview-groups',user.id],30,60);
      const input=await bodyOf(req);
      let rawYaml='';
      if (typeof input.subscriptionId==='string' && uuid.test(input.subscriptionId)) {
        const {rows:[record]}=await db.query('SELECT * FROM subscriptions WHERE id=$1 AND owner_id=$2',[input.subscriptionId,user.id]);
        if (!record) throw new HttpError(404,'订阅不存在');
        const state=await compositionState(record,true,'clash');
        const bodyBuf=typeof state.body==='string' ? Buffer.from(state.body,'base64') : state.body;
        rawYaml=(await unzip(bodyBuf)).toString('utf8');
      } else if (typeof input.yaml==='string' && input.yaml.trim()) {
        rawYaml=input.yaml;
      } else {
        throw new HttpError(422,'缺少可预览的策略组配置');
      }
      return send(res,200,parseProxyGroupsFromYaml(rawYaml));
    }
    const previewYaml=path==='/api/compositions/yaml' && method==='POST';
    const subMatch=path.match(/^\/api\/subscriptions(?:\/([a-f0-9-]+)(?:\/(selection|yaml|rotate|refresh))?)?$/);
    if (previewYaml) await throttle(['preview-yaml',user.id],20,60);
    if (previewYaml || subMatch && (!subMatch[1] || uuid.test(subMatch[1]))) {
      const id=subMatch?.[1];
      const action=subMatch?.[2];
      const subOrigins=resolveSubOrigins(req,await loadSiteSettings());
      if (id && action==='rotate' && method==='POST') {
        const nextToken=tempToken();
        const {rows:[updated]}=await db.query(
          `UPDATE subscriptions SET token=$3,updated_at=clock_timestamp()
           WHERE id=$1 AND owner_id=$2 RETURNING id,title,token,updated_at`,
          [id,user.id,nextToken]
        );
        if (!updated) throw new HttpError(404,'订阅不存在');
        await invalidate();
        return send(res,200,serializeSubscription(updated,subOrigins));
      }
      if (id && action==='refresh' && method==='POST') {
        const {rows:[record]}=await db.query('SELECT * FROM subscriptions WHERE id=$1 AND owner_id=$2',[id,user.id]);
        if (!record) throw new HttpError(404,'订阅不存在');
        await db.query('UPDATE subscriptions SET last_pulled_at=now() WHERE id=$1',[id]);
        const {rows:urlSources}=await db.query(
          `SELECT s.id,s.owner_id,s.version,s.enabled,s.kind,s.upstream_url,s.fetched_at,s.filter_keywords,s.last_refresh_error,s.next_refresh_at
           FROM sources s JOIN accounts a ON a.id=s.owner_id
           WHERE s.id=ANY($1::uuid[]) AND s.kind='url' AND s.enabled AND a.enabled AND s.takedown_at IS NULL`,
          [record.source_ids]
        );
        let refreshed=0, skipped=0, failed=0, timedOut=false, completedCount=0;
        const errors=[];
        const nowMs=Date.now();
        const eligible=[];
        for (const src of urlSources) {
          const coolHit=nowMs-new Date(src.fetched_at).getTime() < refreshCooldownMs;
          const errBackoff=Boolean(src.last_refresh_error && src.next_refresh_at && nowMs < new Date(src.next_refresh_at).getTime());
          if (coolHit || errBackoff) {
            skipped++;
            continue;
          }
          eligible.push(src);
        }
        if (eligible.length) {
          const deadline=Date.now()+refreshBatchDeadlineMs;
          let cursor=0;
          const workerCount=Math.min(4,eligible.length);
          const poolTask=(async()=>{
            await Promise.all(Array.from({length:workerCount},async()=>{
              while (true) {
                const idx=cursor++;
                if (idx>=eligible.length || timedOut) return;
                const remaining=deadline-Date.now();
                if (remaining<=50) {
                  timedOut=true;
                  return;
                }
                const src=eligible[idx];
                try {
                  await refreshSource(src,user,{background:true,timeoutMs:Math.min(20000,remaining)});
                  if (!timedOut) refreshed++;
                } catch (error) {
                  if (!timedOut) {
                    if (error?.status===429) skipped++;
                    else {
                      failed++;
                      errors.push(error?.message || '拉取失败');
                    }
                  }
                } finally {
                  completedCount++;
                }
              }
            }));
          })();
          let timer;
          const timeoutTask=new Promise(resolve=>{
            timer=setTimeout(()=>resolve('timeout'),refreshBatchDeadlineMs);
          });
          const outcome=await Promise.race([poolTask.then(()=>'done'),timeoutTask]);
          clearTimeout(timer);
          if (outcome==='timeout') {
            timedOut=true;
            skipped+=Math.max(0,eligible.length-completedCount);
            poolTask.catch(()=>{});
          }
        }
        const {rows:[latestSub]}=await db.query('SELECT * FROM subscriptions WHERE id=$1 AND owner_id=$2',[id,user.id]);
        const currentMap=await loadCurrentSourcesForSubscription(latestSub.source_ids,true,user.id);
        const rebased=await rebaseAndPersistSubscription(latestSub,currentMap);
        const {rows:[freshSub]}=await db.query('SELECT * FROM subscriptions WHERE id=$1 AND owner_id=$2',[id,user.id]);
        const selection=await compositionState(freshSub);
        return send(res,200,{
          refreshed,skipped,failed,timedOut,errors:errors.slice(0,3),
          prunedCount:rebased.prunedCount || 0,
          updatedCount:rebased.updatedCount || 0,
          selection,
          lastPulledAt:freshSub.last_pulled_at
        });
      }
      if (id && action && method==='GET') {
        const {rows:[record]}=await db.query('SELECT * FROM subscriptions WHERE id=$1 AND owner_id=$2',[id,user.id]);
        if (!record) throw new HttpError(404,'订阅不存在');
        if (action==='selection') {
          const {body,...selection}=await compositionState(record);
          return send(res,200,selection);
        }
        const fmt=url.searchParams.get('format')==='v2ray' ? 'v2ray' : 'clash';
        const state=await compositionState(record,true,fmt);
        const bodyBuf=typeof state.body==='string' ? Buffer.from(state.body,'base64') : state.body;
        const yamlHeaders={
          'Content-Type':fmt==='v2ray' ? 'text/plain; charset=utf-8' : 'text/yaml; charset=utf-8',
          'Cache-Control':'private, no-cache',
          'Vary':'Accept-Encoding',
          ...(state.etag && {'ETag':state.etag})
        };
        if (state.etag && req.headers['if-none-match']===state.etag) {
          res.writeHead(304,yamlHeaders);
          return res.end();
        }
        const compressed=acceptsGzip(req);
        res.writeHead(200,{...yamlHeaders,...(compressed && {'Content-Encoding':'gzip','Content-Length':bodyBuf.length})});
        return res.end(compressed ? bodyBuf : await unzip(bodyBuf));
      }
      if (action) throw new HttpError(404,'接口不存在');
      if (method==='GET' && !id) {
        const {rows}=await db.query('SELECT id,title,token,updated_at,last_pulled_at,source_ids,followed_source_ids,source_versions,profile_id FROM subscriptions WHERE owner_id=$1 ORDER BY updated_at DESC LIMIT 200',[user.id]);
        return send(res,200,{items:rows.map(row=>serializeSubscription(row,subOrigins))});
      }
      if (method==='DELETE' && id) {
        const {rows:[deleted]}=await db.query('DELETE FROM subscriptions WHERE id=$1 AND owner_id=$2 RETURNING source_ids,source_versions',[id,user.id]);
        if (!deleted) throw new HttpError(404,'订阅不存在');
        if (Array.isArray(deleted.source_ids)) {
          for (let i=0;i<deleted.source_ids.length;i++) {
            const sid=deleted.source_ids[i], sver=deleted.source_versions?.[i];
            if (sid && sver) void db.query(recomputeSourceRank,[sid,sver]).catch(()=>{});
          }
        }
        await invalidate();
        return send(res,204);
      }
      if ((method==='POST' && !id) || (method==='PUT' && id)) {
        if (!previewYaml && method==='POST' && !id && isWebClient(req)) {
          const {rows:[cnt]}=await db.query('SELECT count(*)::int AS total FROM subscriptions WHERE owner_id=$1',[user.id]);
          if (Number(cnt?.total || 0)>=3) {
            throw new HttpError(403,'网页版最多支持创建 3 条订阅，请删除旧订阅或下载桌面客户端解除限制');
          }
        }
        const input=await bodyOf(req);
        const title=previewYaml ? null : text(input.title,80,'组合名称');
        if (!Array.isArray(input.sources) || !input.sources.length) throw new HttpError(422,'请选择来源和需要导出的节点');
        if (input.sources.length > maxCompositionSources) throw new HttpError(422,`单条订阅最多组合 ${maxCompositionSources} 个来源，请精简来源数量`);
        const validId=key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key);
        const validateIds=ids=>{
          if (!Array.isArray(ids) || !ids.every(validId) || new Set(ids).size!==ids.length) throw new HttpError(422,'节点选择无效');
          return ids;
        };
        const wanted=new Map();
        for (const source of input.sources) {
          if (!uuid.test(source?.id ?? '') || !Number.isInteger(source.version) || source.version<1 || wanted.has(source.id)) {
            throw new HttpError(422,'来源版本有误');
          }
          const follow=source.follow===true;
          wanted.set(source.id,{
            version:source.version,
            follow,
            selected:follow ? [] : (source.selected===undefined ? null : validateIds(source.selected))
          });
        }
        const scoped=[...wanted.values()].every(source=>source.follow || source.selected!==null);
        if (!scoped && [...wanted.values()].some(source=>!source.follow && source.selected!==null)) throw new HttpError(422,'请统一提交按来源或全局节点选择');
        const global=new Set(scoped ? [] : validateIds(input.selected));
        if (!scoped && !global.size) {
          throw new HttpError(422,'请选择节点');
        }
        const client=await db.connect();
        try {
          await client.query('BEGIN');
          const old=id ? (await client.query('SELECT selected_sources,profile_id FROM subscriptions WHERE id=$1 AND owner_id=$2 FOR UPDATE',[id,user.id])).rows[0] : null;
          if (id && !old) throw new HttpError(404,'订阅不存在');
          const profileId=input.profileId ?? old?.profile_id ?? 0;
          const profile=await loadProfile(profileId,user.id,client);
          if (profileId!==0 && profileId!=='0') {
            if (!(await client.query('SELECT id FROM rule_profiles WHERE id=$1 AND owner_id=$2 FOR KEY SHARE',[profileId,user.id])).rowCount) throw new HttpError(404,'规则配置不存在');
          }
          const preserved=new Map((old?.selected_sources ?? []).map(source=>[source.id,source]));
          const ids=[...wanted.keys()].sort();
          const {rows}=await client.query(`SELECT s.id,s.title,s.owner_id,s.version,s.body,s.max_users,s.exit_regions,s.is_private,
            (s.enabled AND a.enabled AND (NOT s.is_private OR s.owner_id=$2::bigint OR EXISTS(
              SELECT 1 FROM source_shares sh WHERE sh.source_id=s.id AND sh.account_id=$2::bigint))) AS available
            FROM sources AS s JOIN accounts a ON a.id=s.owner_id
            WHERE s.id=ANY($1::uuid[]) ORDER BY s.id`,[ids,user.id]);
          const incoming=new Map(rows.map(row=>[row.id,row]));
          const parsedBySource=new Map();
          await Promise.all(ids.map(async sourceId=>{
            const target=wanted.get(sourceId);
            const current=incoming.get(sourceId);
            if (!current?.available || current.version!==target.version) return;
            parsedBySource.set(sourceId,await loadParsedSourceNodes(current.id,current.version,current.body,current.exit_regions));
          }));
          const currentForRebase=new Map();
          const selections=[];
          const followedSourceIds=[];
          for (const sourceId of ids) {
            const target=wanted.get(sourceId);
            const current=incoming.get(sourceId);
            const prior=preserved.get(sourceId);
            const previousNodes=new Map((prior?.nodes ?? []).map(node=>[node.id,node]));
            if (!current?.available) {
              if (target.follow && prior?.follow) {
                selections.push({id:sourceId,title:prior.title,providerId:prior.providerId,version:prior.version,follow:true,nodes:[]});
                followedSourceIds.push(sourceId);
                continue;
              }
              if (scoped && prior && target.selected.every(nodeId=>previousNodes.has(nodeId))) {
                if (target.selected.length) selections.push({...prior,follow:false,nodes:target.selected.map(nodeId=>previousNodes.get(nodeId))});
                continue;
              }
              throw new HttpError(409,'来源已下架，请查看组合变更');
            }
            if (current.version!==target.version) throw new HttpError(409,'来源已更新，请查看组合变更后再保存');
            if (current.max_users!==null && current.owner_id!==user.id) {
              const {rows:[count]}=await client.query(`SELECT count(DISTINCT owner_id)::int AS used,
                coalesce(bool_or(owner_id=$3),false) AS mine FROM subscriptions
                WHERE source_ids @> ARRAY[$1::uuid] AND owner_id<>$2`,[sourceId,current.owner_id,user.id]);
              if (!count.mine && count.used>=current.max_users) throw new HttpError(409,'来源「'+current.title+'」使用人数已满');
            }
            const nodes=parsedBySource.get(sourceId) ?? await loadParsedSourceNodes(current.id,current.version,current.body,current.exit_regions);
            const byId=new Map(nodes.map(node=>[node.id,node]));
            currentForRebase.set(sourceId,{available:true,title:current.title,providerId:current.owner_id,version:current.version,nodes});
            if (target.follow) {
              selections.push({id:sourceId,title:current.title,providerId:current.owner_id,version:current.version,follow:true,nodes:[]});
              followedSourceIds.push(sourceId);
              continue;
            }
            const selected=scoped ? target.selected : [...global].filter(nodeId=>byId.has(nodeId));
            if (!selected.length) continue;
            const history=rememberNodes(nodes);
            const snapshot=[];
            for (const nodeId of selected) {
              const node=history.get(nodeId);
              // 已从来源删除的旧节点直接清理丢弃，不再保留失效记录
              if (node) snapshot.push(node);
            }
            for (const nodeId of selected) global.delete(nodeId);
            if (snapshot.length) {
              selections.push({id:sourceId,title:current.title,providerId:current.owner_id,version:current.version,follow:false,nodes:snapshot});
            }
          }
          if (global.size) throw new HttpError(422,'请选择有效来源中的节点');
          if (!selections.length) throw new HttpError(422,'请选择有效来源中的节点');
          const resolvedForLimit=resolveSelections(selections,currentForRebase).nodes;
          if (resolvedForLimit.length > maxCompositionNodes) {
            throw new HttpError(422,`单条订阅最多导出 ${maxCompositionNodes} 个节点（当前已选 ${resolvedForLimit.length} 个），请精简节点以避免客户端卡顿`);
          }
          if (previewYaml) {
            const yaml=renderProfile(resolvedForLimit,profile);
            await client.query('COMMIT');
            const raw=Buffer.from(yaml,'utf8');
            if (raw.length>=1024 && acceptsGzip(req)) {
              const gz=await zip(raw);
              res.writeHead(200,{'Content-Type':'text/yaml; charset=utf-8','Cache-Control':'private, no-store','Content-Encoding':'gzip','Vary':'Accept-Encoding','Content-Length':gz.length});
              return res.end(gz);
            }
            res.writeHead(200,{'Content-Type':'text/yaml; charset=utf-8','Cache-Control':'private, no-store','Content-Length':raw.length});
            return res.end(raw);
          }
          const packed=await zip('');
          const params=[id ?? randomUUID(),user.id,title,packed,selections.map(s=>s.id),selections.map(s=>s.version),JSON.stringify(selections),profileId,[...new Set(followedSourceIds)]];
          const result=id
            ? await client.query(`UPDATE subscriptions SET title=$3,body=$4,source_ids=$5,source_versions=$6,selected_sources=$7,profile_id=$8,followed_source_ids=$9,updated_at=clock_timestamp(),last_pulled_at=now()
                 WHERE id=$1 AND owner_id=$2 RETURNING id,title,token,updated_at,last_pulled_at,source_ids,followed_source_ids,source_versions,profile_id`,params)
            : await client.query(`INSERT INTO subscriptions(id,owner_id,title,body,source_ids,source_versions,selected_sources,profile_id,followed_source_ids,token,last_pulled_at)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()) RETURNING id,title,token,updated_at,last_pulled_at,source_ids,followed_source_ids,source_versions,profile_id`,[...params,tempToken()]);
          await client.query('COMMIT');
          for (const sel of selections) {
            void db.query(recomputeSourceRank,[sel.id,sel.version]).catch(()=>{});
          }
          await invalidate();
          const row=result.rows[0];
          return send(res,id ? 200:201,serializeSubscription(row,subOrigins));
        } catch (error) {
          await client.query('ROLLBACK').catch(()=>{});
          throw error;
        } finally { client.release(); }
      }
    }
    throw new HttpError(404,'接口不存在');
  }

  const http=createServer((req,res)=>reqContext.run(req,()=>handle(req,res).catch(error=>{
    if (res.headersSent) { res.destroy(); return; }
    if (error instanceof HttpError) return send(res,error.status,{error:error.message});
    console.error('Request failed',error.code ?? error.name);
    send(res,503,{error:'服务暂时不可用'});
  })));
  http.requestTimeout=35000;
  try {
    await new Promise((resolve,reject)=>{ http.once('error',reject); http.listen(port,host,resolve); });
  } catch (error) { await Promise.allSettled([db.end(),cache.close()]); throw error; }
  const schedulerTimer=enableScheduler ? setInterval(()=>{
    runSchedulerTick().catch(err=>console.error('Scheduler tick failed:',err?.message || err));
  },60000) : null;
  schedulerTimer?.unref?.();
  if (enableScheduler) {
    await upstreamSync.startScheduler().catch(err=>console.error('Upstream sync scheduler failed:',err?.message || err));
  }
  return { url:`http://${host}:${http.address().port}`, db, upstreamSync, runSchedulerTick, async close() {
    upstreamSync.stopScheduler();
    if (schedulerTimer) clearInterval(schedulerTimer);
    await new Promise(resolve=>http.close(resolve));
    await Promise.allSettled([cache.close(),db.end()]);
  }};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const server=await startServer();
  console.log(`MCII API listening on ${server.url}`);
  for (const sig of ['SIGINT','SIGTERM']) process.once(sig,()=>server.close().then(()=>process.exit(0)));
}
