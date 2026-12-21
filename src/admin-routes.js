import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { HttpError } from './nodes.js';
import { cleanEmail, checkPasswordPolicy } from './auth-routes.js';
import { PURPOSES, sealAppSecrets, sealText } from './crypto.js';
import { maskSmtpSettings, normalizeSmtpSettings, previewEmailTemplate, testEmailTemplate } from './mailer.js';
import { maskClientRelease } from './release-dist.js';

const uuidRegex = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export const TAKEDOWN_REASONS = Object.freeze([
  { key: 'owner_request', label: '订阅链接所有方要求下架' },
  { key: 'invalid', label: '节点长期失效或质量过差' },
  { key: 'abuse', label: '违规内容或滥用' },
  { key: 'duplicate', label: '重复或盗用他人来源' },
  { key: 'risk', label: '存在安全风险' },
  { key: 'other', label: '其他原因' }
]);

function adminAvatarUrl(id, avatar, avatarVersion) {
  if (avatarVersion > 0 || avatar) {
    return `/api/avatars/${id}?v=${Math.max(1, Number(avatarVersion || 1))}`;
  }
  return null;
}

function parsePage(url) {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const pageSize = Math.min(100, Math.max(5, Number.parseInt(url.searchParams.get('pageSize') || '20', 10) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function createAdminHandlers({
  db,
  dataKey,
  cache,
  key,
  handleOAuth,
  oauthOrigin,
  bodyOf,
  send,
  publicStats,
  loadSmtpConfig,
  loadSiteSettings,
  loadClientRelease,
  normalizeClientRelease,
  saveClientRelease,
  buildReleasePayload,
  syncGithubReleaseNow,
  streamUploadBinary,
  uploadToR2,
  resolveDesktopBinary,
  localBinaryMeta,
  loadParsedSourceNodes,
  loadCurrentSourcesForSubscription,
  loadProfile,
  unpackSourceBody,
  invalidateSiteSettings,
  sendMail,
  passwordBytes,
  forceRefreshSource,
  invalidate,
  upstreamSync
}) {
  return async function handleAdmin(req, res, url, user) {
    const path = url.pathname;
    const method = req.method;
    if (!path.startsWith('/api/admin/')) return false;
    if (!user.is_admin) throw new HttpError(403, '仅管理员可访问');

    if (path === '/api/admin/overview' && method === 'GET') {
      const ovKey = cache && key ? key('admin-overview') : null;
      if (ovKey) {
        const cached = await cache.get(ovKey).catch(() => null);
        if (cached) {
          const parsed = JSON.parse(cached);
          parsed.user = { id: user.id, username: user.username, display_name: user.display_name };
          return send(res, 200, parsed);
        }
      }
      const [{ rows: [accounts] }, { rows: [sources] }, { rows: [subs] }, { rows: [reports] }, { rows: [pulls] }, stats, site, clientRelease] = await Promise.all([
        db.query(`SELECT count(*)::int AS total,
          count(*) FILTER (WHERE enabled)::int AS enabled,
          count(*) FILTER (WHERE password_hash='' OR password_hash LIKE '!%')::int AS "noPassword",
          count(*) FILTER (WHERE (password_hash='' OR password_hash LIKE '!%') AND EXISTS(SELECT 1 FROM account_identities i WHERE i.account_id=accounts.id))::int AS "oauthOnly"
          FROM accounts`),
        db.query(`SELECT count(*)::int AS total,
          count(*) FILTER (WHERE enabled)::int AS enabled,
          count(*) FILTER (WHERE is_private)::int AS private,
          count(*) FILTER (WHERE takedown_at IS NOT NULL)::int AS "takenDown",
          count(*) FILTER (WHERE kind='url')::int AS url,
          count(*) FILTER (WHERE kind='url' AND enabled AND takedown_at IS NULL AND EXISTS(
            SELECT 1 FROM subscriptions sub WHERE sub.source_ids @> ARRAY[sources.id] AND sub.last_pulled_at > now() - interval '7 days'
          ))::int AS "autoRefreshActive"
          FROM sources`),
        db.query(`SELECT count(*)::int AS total,
          count(*) FILTER (WHERE last_pulled_at > now() - interval '7 days')::int AS active7d
          FROM subscriptions`),
        db.query(`SELECT count(*)::int AS recent7d FROM usage_reports WHERE tested_at > now() - interval '7 days'`),
        db.query(`SELECT coalesce(sum(pulls),0)::int AS "pulls7d",
          count(DISTINCT account_id)::int AS "activePullUsers7d"
          FROM pull_stats_daily WHERE day >= CURRENT_DATE - 6`),
        publicStats(),
        loadSiteSettings(),
        loadClientRelease ? loadClientRelease().then(r => maskClientRelease(r)) : Promise.resolve(null)
      ]);
      const payload = {
        user: { id: user.id, username: user.username, display_name: user.display_name },
        accounts,
        sources,
        subscriptions: subs,
        reports,
        pulls,
        stats,
        dataEncryption: Boolean(dataKey),
        site,
        clientRelease
      };
      if (ovKey) await cache.set(ovKey, JSON.stringify(payload), { EX: 20 }).catch(() => {});
      return send(res, 200, payload);
    }

    if (path === '/api/admin/analytics' && method === 'GET') {
      const rangeParam = (url.searchParams.get('range') || '').toLowerCase();
      const daysRaw = Number.parseInt(url.searchParams.get('days') || '', 10);
      const range = ['24h', '7d', '30d'].includes(rangeParam)
        ? rangeParam
        : (daysRaw === 30 ? '30d' : daysRaw === 7 ? '7d' : daysRaw === 14 ? '7d' : '24h');
      const days = range === '30d' ? 30 : range === '7d' ? 7 : 1;
      const anKey = cache && key ? key('admin-analytics', range) : null;
      if (anKey) {
        const cached = await cache.get(anKey).catch(() => null);
        if (cached) return send(res, 200, JSON.parse(cached));
      }

      const commonQueries = [
        db.query(`SELECT c AS code, count(*)::int AS count
          FROM sources s JOIN accounts a ON a.id=s.owner_id, unnest(s.exit_countries) AS c
          WHERE s.enabled AND NOT s.is_private AND a.enabled
          GROUP BY 1 ORDER BY 2 DESC, 1 ASC LIMIT 12`),
        db.query(`SELECT
          count(*) FILTER (WHERE password_hash <> '' AND password_hash NOT LIKE '!%')::int AS password,
          count(*) FILTER (WHERE (password_hash = '' OR password_hash LIKE '!%') AND EXISTS(SELECT 1 FROM account_identities i WHERE i.account_id=accounts.id))::int AS "oauthOnly",
          count(*) FILTER (WHERE (password_hash = '' OR password_hash LIKE '!%') AND NOT EXISTS(SELECT 1 FROM account_identities i WHERE i.account_id=accounts.id))::int AS "emailOnly"
          FROM accounts`)
      ];

      if (range === '24h') {
        const [{ rows: series }, { rows: [fmtRow] }, { rows: topSubscriptions }, { rows: [promoUniqRow] }, { rows: topCountries }, { rows: [authRow] }] = await Promise.all([
          db.query(`WITH hours AS (
              SELECT generate_series(date_trunc('hour', now()) - interval '23 hours', date_trunc('hour', now()), interval '1 hour') AS hour
            ),
            p AS (
              SELECT hour, coalesce(sum(pulls),0)::int AS pulls,
                coalesce(sum(clash_pulls),0)::int AS clash_pulls,
                coalesce(sum(v2ray_pulls),0)::int AS v2ray_pulls,
                count(DISTINCT account_id)::int AS active_users,
                count(DISTINCT subscription_id)::int AS active_subs
              FROM pull_stats_hourly WHERE hour >= date_trunc('hour', now()) - interval '23 hours' GROUP BY hour
            ),
            u AS (
              SELECT date_trunc('hour', created_at) AS hour, count(*)::int AS new_users
              FROM accounts WHERE created_at >= date_trunc('hour', now()) - interval '23 hours' GROUP BY 1
            ),
            r AS (
              SELECT date_trunc('hour', tested_at) AS hour, count(*)::int AS reports
              FROM usage_reports WHERE tested_at >= date_trunc('hour', now()) - interval '23 hours' GROUP BY 1
            ),
            pc AS (
              SELECT hour, human_clicks, bot_clicks
              FROM promo_clicks_hourly WHERE hour >= date_trunc('hour', now()) - interval '23 hours'
            )
            SELECT to_char(h.hour AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD HH24:00') AS day,
              to_char(h.hour AT TIME ZONE 'Asia/Shanghai', 'HH24:00') AS label,
              coalesce(p.pulls, 0)::int AS pulls,
              coalesce(p.clash_pulls, 0)::int AS "clashPulls",
              coalesce(p.v2ray_pulls, 0)::int AS "v2rayPulls",
              coalesce(p.active_users, 0)::int AS "activeUsers",
              coalesce(p.active_subs, 0)::int AS "activeSubs",
              coalesce(u.new_users, 0)::int AS "newUsers",
              coalesce(r.reports, 0)::int AS reports,
              coalesce(pc.human_clicks, 0)::int AS "promoHuman",
              coalesce(pc.bot_clicks, 0)::int AS "promoBot"
            FROM hours h
            LEFT JOIN p ON p.hour = h.hour
            LEFT JOIN u ON u.hour = h.hour
            LEFT JOIN r ON r.hour = h.hour
            LEFT JOIN pc ON pc.hour = h.hour
            ORDER BY h.hour ASC`),
          db.query(`SELECT coalesce(sum(clash_pulls),0)::int AS clash, coalesce(sum(v2ray_pulls),0)::int AS v2ray,
            coalesce(sum(pulls),0)::int AS total, count(DISTINCT account_id)::int AS "uniqueUsers"
            FROM pull_stats_hourly WHERE hour >= date_trunc('hour', now()) - interval '23 hours'`),
          db.query(`SELECT sub.id, sub.title, cardinality(sub.source_ids)::int AS "sourceCount",
            sub.last_pulled_at AS "lastPulledAt",
            (sub.last_pulled_at > now() - interval '7 days') AS "isActive7d",
            a.display_name AS "ownerDisplayName", a.username AS "ownerUsername",
            coalesce(p.pulls, 0)::int AS pulls,
            coalesce(p.clash_pulls, 0)::int AS "clashPulls",
            coalesce(p.v2ray_pulls, 0)::int AS "v2rayPulls"
            FROM subscriptions sub
            JOIN accounts a ON a.id = sub.owner_id
            LEFT JOIN (
              SELECT subscription_id, sum(pulls)::int AS pulls, sum(clash_pulls)::int AS clash_pulls, sum(v2ray_pulls)::int AS v2ray_pulls
              FROM pull_stats_hourly WHERE hour >= date_trunc('hour', now()) - interval '23 hours'
              GROUP BY subscription_id
            ) p ON p.subscription_id = sub.id
            ORDER BY coalesce(p.pulls, 0) DESC, sub.last_pulled_at DESC LIMIT 6`),
          db.query(`SELECT
            count(*) FILTER (WHERE NOT is_bot)::int AS "uniqueHumans",
            count(*) FILTER (WHERE is_bot)::int AS "uniqueBots"
            FROM promo_click_uniques WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - 1`),
          ...commonQueries
        ]);
        const humanClicks = series.reduce((a, b) => a + (b.promoHuman || 0), 0);
        const botClicks = series.reduce((a, b) => a + (b.promoBot || 0), 0);
        const payload = {
          range: '24h',
          days: 1,
          series,
          topSubscriptions,
          totals: {
            pulls: fmtRow?.total ?? 0,
            clash: fmtRow?.clash ?? 0,
            v2ray: fmtRow?.v2ray ?? 0,
            uniquePullUsers: fmtRow?.uniqueUsers ?? 0,
            newUsers: series.reduce((a, b) => a + b.newUsers, 0),
            reports: series.reduce((a, b) => a + b.reports, 0)
          },
          promo: {
            humanClicks,
            botClicks,
            totalClicks: humanClicks + botClicks,
            uniqueHumans: promoUniqRow?.uniqueHumans ?? 0,
            uniqueBots: promoUniqRow?.uniqueBots ?? 0
          },
          topCountries,
          authBreakdown: authRow || { password: 0, oauthOnly: 0, emailOnly: 0 }
        };
        if (anKey) await cache.set(anKey, JSON.stringify(payload), { EX: 30 }).catch(() => {});
        return send(res, 200, payload);
      }

      const [{ rows: series }, { rows: [fmtRow] }, { rows: topSubscriptions }, { rows: [promoUniqRow] }, { rows: topCountries }, { rows: [authRow] }] = await Promise.all([
        db.query(`WITH days AS (
            SELECT generate_series((now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1), (now() AT TIME ZONE 'Asia/Shanghai')::date, interval '1 day')::date AS day
          ),
          p AS (
            SELECT day, coalesce(sum(pulls),0)::int AS pulls,
              coalesce(sum(clash_pulls),0)::int AS clash_pulls,
              coalesce(sum(v2ray_pulls),0)::int AS v2ray_pulls,
              count(DISTINCT account_id)::int AS active_users,
              count(DISTINCT subscription_id)::int AS active_subs
            FROM pull_stats_daily WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1) GROUP BY day
          ),
          u AS (
            SELECT (created_at AT TIME ZONE 'Asia/Shanghai')::date AS day, count(*)::int AS new_users
            FROM accounts WHERE created_at >= ((now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Asia/Shanghai' GROUP BY 1
          ),
          r AS (
            SELECT (tested_at AT TIME ZONE 'Asia/Shanghai')::date AS day, count(*)::int AS reports
            FROM usage_reports WHERE tested_at >= ((now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Asia/Shanghai' GROUP BY 1
          ),
          s AS (
            SELECT (updated_at AT TIME ZONE 'Asia/Shanghai')::date AS day, count(*)::int AS updated_sources
            FROM sources WHERE updated_at >= ((now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1))::timestamp AT TIME ZONE 'Asia/Shanghai' GROUP BY 1
          ),
          pc AS (
            SELECT day, human_clicks, bot_clicks
            FROM promo_clicks_daily WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1)
          )
          SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
            to_char(d.day, 'MM-DD') AS label,
            coalesce(p.pulls, 0)::int AS pulls,
            coalesce(p.clash_pulls, 0)::int AS "clashPulls",
            coalesce(p.v2ray_pulls, 0)::int AS "v2rayPulls",
            coalesce(p.active_users, 0)::int AS "activeUsers",
            coalesce(p.active_subs, 0)::int AS "activeSubs",
            coalesce(u.new_users, 0)::int AS "newUsers",
            coalesce(r.reports, 0)::int AS reports,
            coalesce(s.updated_sources, 0)::int AS "updatedSources",
            coalesce(pc.human_clicks, 0)::int AS "promoHuman",
            coalesce(pc.bot_clicks, 0)::int AS "promoBot"
          FROM days d
          LEFT JOIN p ON p.day = d.day
          LEFT JOIN u ON u.day = d.day
          LEFT JOIN r ON r.day = d.day
          LEFT JOIN s ON s.day = d.day
          LEFT JOIN pc ON pc.day = d.day
          ORDER BY d.day ASC`, [days]),
        db.query(`SELECT coalesce(sum(clash_pulls),0)::int AS clash, coalesce(sum(v2ray_pulls),0)::int AS v2ray,
          coalesce(sum(pulls),0)::int AS total, count(DISTINCT account_id)::int AS "uniqueUsers"
          FROM pull_stats_daily WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1)`, [days]),
        db.query(`SELECT sub.id, sub.title, cardinality(sub.source_ids)::int AS "sourceCount",
          sub.last_pulled_at AS "lastPulledAt",
          (sub.last_pulled_at > now() - interval '7 days') AS "isActive7d",
          a.display_name AS "ownerDisplayName", a.username AS "ownerUsername",
          coalesce(p.pulls, 0)::int AS pulls,
          coalesce(p.clash_pulls, 0)::int AS "clashPulls",
          coalesce(p.v2ray_pulls, 0)::int AS "v2rayPulls"
          FROM subscriptions sub
          JOIN accounts a ON a.id = sub.owner_id
          LEFT JOIN (
            SELECT subscription_id, sum(pulls)::int AS pulls, sum(clash_pulls)::int AS clash_pulls, sum(v2ray_pulls)::int AS v2ray_pulls
            FROM pull_stats_daily WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1)
            GROUP BY subscription_id
          ) p ON p.subscription_id = sub.id
          ORDER BY coalesce(p.pulls, 0) DESC, sub.last_pulled_at DESC LIMIT 6`, [days]),
        db.query(`SELECT
          count(*) FILTER (WHERE NOT is_bot)::int AS "uniqueHumans",
          count(*) FILTER (WHERE is_bot)::int AS "uniqueBots"
          FROM promo_click_uniques WHERE day >= (now() AT TIME ZONE 'Asia/Shanghai')::date - ($1::int - 1)`, [days]),
        ...commonQueries
      ]);
      const humanClicks = series.reduce((a, b) => a + (b.promoHuman || 0), 0);
      const botClicks = series.reduce((a, b) => a + (b.promoBot || 0), 0);
      const payload = {
        range,
        days,
        series,
        topSubscriptions,
        totals: {
          pulls: fmtRow?.total ?? 0,
          clash: fmtRow?.clash ?? 0,
          v2ray: fmtRow?.v2ray ?? 0,
          uniquePullUsers: fmtRow?.uniqueUsers ?? 0,
          newUsers: series.reduce((a, b) => a + b.newUsers, 0),
          reports: series.reduce((a, b) => a + b.reports, 0)
        },
        promo: {
          humanClicks,
          botClicks,
          totalClicks: humanClicks + botClicks,
          uniqueHumans: promoUniqRow?.uniqueHumans ?? 0,
          uniqueBots: promoUniqRow?.uniqueBots ?? 0
        },
        topCountries,
        authBreakdown: authRow || { password: 0, oauthOnly: 0, emailOnly: 0 }
      };
      if (anKey) await cache.set(anKey, JSON.stringify(payload), { EX: 30 }).catch(() => {});
      return send(res, 200, payload);
    }

    if (path === '/api/admin/oauth' && method === 'GET') {
      const originBase = oauthOrigin ? oauthOrigin() : '';
      const runtime = await handleOAuth.getRuntime();
      const format = provider => {
        const item = runtime[provider] || {};
        return {
          enabled: Boolean(item.enabled),
          clientId: item.id || '',
          hasSecret: Boolean(item.secret),
          callbackUrl: item.callbackUrl || (originBase ? `${originBase}/api/auth/oauth/${provider}/callback` : `/api/auth/oauth/${provider}/callback`)
        };
      };
      return send(res, 200, { origin: originBase, providers: { github: format('github'), linuxdo: format('linuxdo') } });
    }

    if (path === '/api/admin/oauth' && method === 'PUT') {
      const input = await bodyOf(req);
      const raw = input?.providers && typeof input.providers === 'object' ? input.providers : {};
      const runtime = await handleOAuth.getRuntime();
      const { rows: [prevRow] } = await db.query("SELECT value FROM app_settings WHERE key='oauth_providers'");
      const prev = (prevRow?.value && typeof prevRow.value === 'object') ? prevRow.value : {};
      const next = { ...prev };
      for (const name of ['github', 'linuxdo']) {
        if (!raw[name] || typeof raw[name] !== 'object') continue;
        const p = raw[name];
        const prevSecret = runtime[name]?.secret || '';
        const clientId = typeof p.clientId === 'string' ? p.clientId.trim().slice(0, 256) : (runtime[name]?.id || '');
        const plainSecret = typeof p.clientSecret === 'string' && p.clientSecret.trim()
          ? p.clientSecret.trim().slice(0, 256)
          : prevSecret;
        const prevCb = typeof runtime[name]?.callbackUrl === 'string' ? runtime[name].callbackUrl : '';
        const nextCb = typeof p.callbackUrl === 'string' && p.callbackUrl.trim() ? p.callbackUrl.trim().slice(0, 256) : prevCb;
        next[name] = {
          enabled: Boolean(p.enabled),
          clientId,
          clientSecret: sealText(dataKey, PURPOSES.appSecret, plainSecret),
          ...(nextCb ? { callbackUrl: nextCb } : {})
        };
      }
      await db.query(
        `INSERT INTO app_settings(key,value,updated_at) VALUES('oauth_providers',$1,now())
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
        [JSON.stringify(next)]
      );
      handleOAuth.invalidate?.();
      const originBase = oauthOrigin ? oauthOrigin() : '';
      const updatedRuntime = await handleOAuth.getRuntime();
      const format = provider => {
        const item = updatedRuntime[provider] || {};
        return {
          enabled: Boolean(item.enabled),
          clientId: item.id || '',
          hasSecret: Boolean(item.secret),
          callbackUrl: item.callbackUrl || (originBase ? `${originBase}/api/auth/oauth/${provider}/callback` : `/api/auth/oauth/${provider}/callback`)
        };
      };
      return send(res, 200, { origin: originBase, providers: { github: format('github'), linuxdo: format('linuxdo') } });
    }

    async function presentReleaseSettings() {
      if (!loadClientRelease) return null;
      const [rel, payload] = await Promise.all([
        loadClientRelease(),
        buildReleasePayload ? buildReleasePayload().catch(() => null) : Promise.resolve(null)
      ]);
      const localBin = resolveDesktopBinary ? resolveDesktopBinary(rel) : null;
      const localMeta = localBinaryMeta ? await localBinaryMeta(rel).catch(() => null) : null;
      return {
        ...maskClientRelease(rel),
        localBinaryAvailable: Boolean(localBin),
        localBinarySize: localMeta?.size || 0,
        localBinarySha256: localMeta?.sha256 || '',
        sources: payload?.sources || []
      };
    }

    if (path === '/api/admin/settings' && method === 'GET') {
      const [smtp, site, clientRelease] = await Promise.all([
        loadSmtpConfig(),
        loadSiteSettings(),
        presentReleaseSettings()
      ]);
      return send(res, 200, { smtp: maskSmtpSettings(smtp.raw), site, clientRelease, dataEncryption: Boolean(dataKey) });
    }

    if (path === '/api/admin/settings' && method === 'PUT') {
      const input = await bodyOf(req);
      if (input.site && typeof input.site === 'object') {
        const currentSite = await loadSiteSettings();
        let nextPublicOrigin = currentSite.publicOrigin || '';
        if (input.site.publicOrigin !== undefined) {
          const rawPub = String(input.site.publicOrigin ?? '').trim();
          if (!rawPub) {
            nextPublicOrigin = '';
          } else {
            let parsedPub = null;
            try {
              const u = new URL(rawPub);
              if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) {
                parsedPub = u.origin;
              }
            } catch {}
            if (!parsedPub) throw new HttpError(422, '公网访问地址需为合法的 http(s):// 域名');
            nextPublicOrigin = parsedPub;
          }
        }
        let nextCornerPromoUrl = currentSite.cornerPromoUrl || '';
        if (input.site.cornerPromoUrl !== undefined) {
          const rawPromo = String(input.site.cornerPromoUrl ?? '').trim();
          if (!rawPromo) {
            nextCornerPromoUrl = '';
          } else {
            let parsedPromo = null;
            try {
              const u = new URL(rawPromo);
              if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && rawPromo.length <= 240) {
                parsedPromo = u.toString();
              }
            } catch {}
            if (!parsedPromo) throw new HttpError(422, '广告位跳转链接需为合法的 http(s):// 地址');
            nextCornerPromoUrl = parsedPromo;
          }
        }
        const nextSite = {
          siteTitle: typeof input.site.siteTitle === 'string' && input.site.siteTitle.trim() ? input.site.siteTitle.trim().slice(0, 80) : (currentSite.siteTitle || 'MCII 节点共享'),
          siteName: typeof input.site.siteName === 'string' && input.site.siteName.trim() ? input.site.siteName.trim().slice(0, 48) : (currentSite.siteName || 'MCII 节点共享'),
          siteSubtitle: typeof input.site.siteSubtitle === 'string' ? input.site.siteSubtitle.trim().slice(0, 80) : (currentSite.siteSubtitle || ''),
          contactText: typeof input.site.contactText === 'string' ? input.site.contactText.trim().slice(0, 120) : (currentSite.contactText || ''),
          publicOrigin: nextPublicOrigin,
          registrationEnabled: input.site.registrationEnabled !== undefined ? Boolean(input.site.registrationEnabled) : currentSite.registrationEnabled,
          requireEmail: input.site.requireEmail !== undefined ? Boolean(input.site.requireEmail) : currentSite.requireEmail,
          maintenanceEnabled: input.site.maintenanceEnabled !== undefined ? Boolean(input.site.maintenanceEnabled) : currentSite.maintenanceEnabled,
          maintenanceMessage: typeof input.site.maintenanceMessage === 'string'
            ? input.site.maintenanceMessage.trim().slice(0, 200)
            : currentSite.maintenanceMessage,
          cornerPromoEnabled: input.site.cornerPromoEnabled !== undefined ? Boolean(input.site.cornerPromoEnabled) : Boolean(currentSite.cornerPromoEnabled),
          cornerPromoLabel: input.site.cornerPromoLabel !== undefined ? String(input.site.cornerPromoLabel ?? '').trim().slice(0, 20) : (currentSite.cornerPromoLabel || ''),
          cornerPromoSublabel: input.site.cornerPromoSublabel !== undefined ? String(input.site.cornerPromoSublabel ?? '').trim().slice(0, 48) : (currentSite.cornerPromoSublabel || ''),
          cornerPromoUrl: nextCornerPromoUrl
        };
        await db.query(
          `INSERT INTO app_settings(key,value,updated_at) VALUES('site_settings',$1,now())
           ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
          [JSON.stringify(nextSite)]
        );
        invalidateSiteSettings();
      }
      if (input.smtp && typeof input.smtp === 'object') {
        const currentSmtp = await loadSmtpConfig();
        const normalized = normalizeSmtpSettings(input.smtp, currentSmtp.raw);
        const sealed = sealAppSecrets(dataKey, normalized);
        await db.query(
          `INSERT INTO app_settings(key,value,updated_at) VALUES('smtp_settings',$1,now())
           ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
          [JSON.stringify(sealed)]
        );
        invalidateSiteSettings();
      }
      if (input.clientRelease && typeof input.clientRelease === 'object' && loadClientRelease && normalizeClientRelease) {
        const currentRel = await loadClientRelease();
        const nextRel = normalizeClientRelease(input.clientRelease, currentRel);
        if (saveClientRelease) {
          await saveClientRelease(nextRel);
        } else {
          await db.query(
            `INSERT INTO app_settings(key,value,updated_at) VALUES('client_release',$1,now())
             ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()`,
            [JSON.stringify(nextRel)]
          );
          invalidateSiteSettings();
        }
      }
      const [smtp, site, clientRelease] = await Promise.all([
        loadSmtpConfig(),
        loadSiteSettings(),
        presentReleaseSettings()
      ]);
      return send(res, 200, { smtp: maskSmtpSettings(smtp.raw), site, clientRelease, dataEncryption: Boolean(dataKey) });
    }

    if (path === '/api/admin/release/upload' && method === 'POST') {
      if (!streamUploadBinary || !saveClientRelease) throw new HttpError(500, '服务端未启用安装包上传');
      const rawFileName = decodeURIComponent(String(req.headers['x-file-name'] || 'MCII-Desktop-Windows-x64.exe'));
      const verHeader = typeof req.headers['x-release-version'] === 'string' ? req.headers['x-release-version'].trim() : '';
      const autoR2 = req.headers['x-auto-upload-r2'] === '1';
      const uploaded = await streamUploadBinary(req, { fileName: rawFileName });
      const currentRel = await loadClientRelease();
      let r2PublicUrl = currentRel.r2PublicUrl || '';
      let r2Error = '';
      if (autoR2 && currentRel.r2Enabled && uploadToR2) {
        try {
          const r2Res = await uploadToR2(uploaded.path, {
            fileName: uploaded.fileName,
            sha256: uploaded.sha256,
            size: uploaded.size,
            version: currentRel.version,
            config: currentRel
          });
          r2PublicUrl = r2Res.publicUrl;
        } catch (err) {
          r2Error = err.message || '推送 Cloudflare R2 失败';
        }
      }
      const nextRel = normalizeClientRelease({
        ...(verHeader ? { version: verHeader } : {}),
        uploadedFileName: uploaded.fileName,
        uploadedSha256: uploaded.sha256,
        uploadedSize: uploaded.size,
        uploadedAt: new Date().toISOString(),
        windowsFileName: uploaded.fileName,
        windowsSha256: uploaded.sha256,
        windowsSize: uploaded.size,
        ...(r2PublicUrl ? { r2PublicUrl, windowsUrl: r2PublicUrl } : {}),
        publishedAt: new Date().toISOString()
      }, currentRel);
      await saveClientRelease(nextRel);
      return send(res, 200, {
        uploaded,
        r2Uploaded: Boolean(autoR2 && r2PublicUrl && !r2Error),
        r2Error,
        clientRelease: await presentReleaseSettings()
      });
    }

    if (path === '/api/admin/release/upload-r2' && method === 'POST') {
      if (!uploadToR2 || !resolveDesktopBinary || !saveClientRelease) throw new HttpError(500, '服务端未启用 R2 上传');
      const currentRel = await loadClientRelease();
      const binPath = resolveDesktopBinary(currentRel);
      if (!binPath) throw new HttpError(404, '未找到可推送的本地客户端安装包，请先上传安装包');
      const targetName = currentRel.uploadedFileName || currentRel.windowsFileName || 'MCII-Desktop-Windows-x64.exe';
      const r2Res = await uploadToR2(binPath, {
        fileName: targetName,
        sha256: currentRel.uploadedSha256 || currentRel.windowsSha256 || '',
        size: currentRel.uploadedSize || currentRel.windowsSize || 0,
        version: currentRel.version,
        config: currentRel
      });
      const nextRel = normalizeClientRelease({
        r2PublicUrl: r2Res.publicUrl,
        windowsUrl: r2Res.publicUrl,
        windowsSha256: r2Res.sha256,
        windowsSize: r2Res.size,
        distributionMode: 'cloudflare'
      }, currentRel);
      await saveClientRelease(nextRel);
      return send(res, 200, {
        r2: r2Res,
        clientRelease: await presentReleaseSettings()
      });
    }

    if (path === '/api/admin/release/sync-github' && method === 'POST') {
      if (!syncGithubReleaseNow) throw new HttpError(500, '服务端未启用 GitHub Release 抓取');
      const input = await bodyOf(req).catch(() => ({}));
      await syncGithubReleaseNow({
        githubRepo: typeof input.githubRepo === 'string' && input.githubRepo.trim() ? input.githubRepo.trim() : undefined,
        preferGithubVersion: input.preferGithubVersion !== false
      });
      return send(res, 200, { clientRelease: await presentReleaseSettings() });
    }

    if (path === '/api/admin/settings/email-preview' && method === 'GET') {
      const purpose = url.searchParams.get('purpose') || 'register';
      const site = await loadSiteSettings();
      const preview = previewEmailTemplate(purpose, { siteName: site.siteName, contactText: site.contactText });
      return send(res, 200, preview);
    }

    if (path === '/api/admin/settings/smtp-test' && method === 'POST') {
      const input = await bodyOf(req);
      const to = cleanEmail(input.to, true);
      const [current, site] = await Promise.all([loadSmtpConfig(), loadSiteSettings()]);
      const testCfg = input.smtp && typeof input.smtp === 'object'
        ? normalizeSmtpSettings(input.smtp, current.raw)
        : current.raw;
      const mail = testEmailTemplate({ siteName: site.siteName, contactText: site.contactText });
      await sendMail(testCfg, { to, ...mail });
      return send(res, 200, { sent: true, to });
    }

    if (path === '/api/admin/users' && method === 'GET') {
      const { page, pageSize, offset } = parsePage(url);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const role = url.searchParams.get('role') || 'all';
      const status = url.searchParams.get('status') || 'all';
      const authType = url.searchParams.get('authType') || 'all';
      const oauth = url.searchParams.get('oauth') || 'all';
      const resource = url.searchParams.get('resource') || 'all';
      const sort = url.searchParams.get('sort') || 'id_desc';

      const where = ['1=1'];
      const params = [];
      const add = v => { params.push(v); return `$${params.length}`; };

      if (q) {
        const p = add(`%${q.toLowerCase()}%`);
        where.push(`(lower(a.username) LIKE ${p} OR lower(a.display_name) LIKE ${p} OR lower(coalesce(a.email,'')) LIKE ${p})`);
      }
      if (role === 'admin') where.push('a.is_admin = true');
      else if (role === 'user') where.push('a.is_admin = false');
      if (status === 'enabled') where.push('a.enabled = true');
      else if (status === 'disabled') where.push('a.enabled = false');
      if (authType === 'password') where.push("a.password_hash <> '' AND a.password_hash NOT LIKE '!%'");
      else if (authType === 'no_password') where.push("(a.password_hash = '' OR a.password_hash LIKE '!%')");
      else if (authType === 'oauth_only') {
        where.push("(a.password_hash = '' OR a.password_hash LIKE '!%') AND EXISTS(SELECT 1 FROM account_identities i WHERE i.account_id=a.id)");
      }
      if (oauth === 'github' || oauth === 'linuxdo') {
        const p = add(oauth);
        where.push(`EXISTS(SELECT 1 FROM account_identities i WHERE i.account_id=a.id AND i.provider=${p})`);
      } else if (oauth === 'none') {
        where.push('NOT EXISTS(SELECT 1 FROM account_identities i WHERE i.account_id=a.id)');
      }
      if (resource === 'has_sources') where.push('EXISTS(SELECT 1 FROM sources s WHERE s.owner_id=a.id)');
      else if (resource === 'has_subs') where.push('EXISTS(SELECT 1 FROM subscriptions sub WHERE sub.owner_id=a.id)');
      const userOrder = {
        id_asc: 'a.id ASC',
        sources_desc: '"sourceCount" DESC, a.id DESC',
        subs_desc: '"subscriptionCount" DESC, a.id DESC',
        id_desc: 'a.id DESC'
      }[sort] || 'a.id DESC';

      const whereSql = where.join(' AND ');
      const limitParam = add(pageSize);
      const offsetParam = add(offset);
      const [{ rows: [{ total }] }, { rows: rawItems }] = await Promise.all([
        db.query(`SELECT count(*)::int AS total FROM accounts a WHERE ${whereSql}`, params.slice(0, params.length - 2)),
        db.query(`SELECT a.id, a.username, a.display_name AS "displayName", a.email,
          a.avatar, a.avatar_version AS "avatarVersion",
          (a.email_verified_at IS NOT NULL) AS "emailVerified",
          a.enabled, a.is_admin AS "isAdmin", a.created_at AS "createdAt",
          (a.password_hash <> '' AND a.password_hash NOT LIKE '!%') AS "hasPassword",
          coalesce((SELECT array_agg(i.provider ORDER BY i.provider) FROM account_identities i WHERE i.account_id=a.id),'{}'::text[]) AS identities,
          (SELECT count(*)::int FROM sources s WHERE s.owner_id=a.id) AS "sourceCount",
          (SELECT count(*)::int FROM subscriptions sub WHERE sub.owner_id=a.id) AS "subscriptionCount"
          FROM accounts a WHERE ${whereSql}
          ORDER BY ${userOrder} LIMIT ${limitParam} OFFSET ${offsetParam}`, params)
      ]);
      const items = rawItems.map(({ avatar, avatarVersion, ...u }) => ({
        ...u,
        avatar: adminAvatarUrl(u.id, avatar, avatarVersion)
      }));
      return send(res, 200, { items, total, page, pageSize });
    }

    if (path === '/api/admin/users' && method === 'POST') {
      const input = await bodyOf(req);
      const username = String(input.username || '').trim().toLowerCase();
      if (!/^[a-z0-9_.-]{3,32}$/.test(username)) throw new HttpError(422, '用户名需为 3–32 位字母、数字或 ._-');
      const displayName = String(input.displayName || username).trim().slice(0, 48);
      if (!displayName) throw new HttpError(422, '显示名无效');
      const password = checkPasswordPolicy(input.password, '密码');
      const email = cleanEmail(input.email, false);
      const isAdmin = Boolean(input.isAdmin);
      const pwdHash = await bcrypt.hash(passwordBytes(password), 10);
      try {
        const { rows: [created] } = await db.query(
          `INSERT INTO accounts(username, display_name, email, email_verified_at, password_hash, is_admin)
           VALUES($1, $2, $3, CASE WHEN $3 IS NULL THEN NULL ELSE now() END, $4, $5)
           RETURNING id, username, display_name AS "displayName", email, enabled, is_admin AS "isAdmin", created_at AS "createdAt"`,
          [username, displayName, email, pwdHash, isAdmin]
        );
        return send(res, 201, created);
      } catch (error) {
        if (error.code === '23505') throw new HttpError(409, '用户名或邮箱已存在');
        throw error;
      }
    }

    const userDetailMatch = path.match(/^\/api\/admin\/users\/([1-9]\d{0,17})\/detail$/);
    if (userDetailMatch && method === 'GET') {
      const targetId = userDetailMatch[1];
      const [{ rows: [acc] }, { rows: userSources }, { rows: userSubs }] = await Promise.all([
        db.query(`SELECT a.id, a.username, a.display_name AS "displayName", a.email,
          a.avatar, a.avatar_version AS "avatarVersion",
          (a.email_verified_at IS NOT NULL) AS "emailVerified",
          a.enabled, a.is_admin AS "isAdmin", a.created_at AS "createdAt",
          (a.password_hash <> '' AND a.password_hash NOT LIKE '!%') AS "hasPassword",
          coalesce((SELECT array_agg(i.provider ORDER BY i.provider) FROM account_identities i WHERE i.account_id=a.id),'{}'::text[]) AS identities
          FROM accounts a WHERE a.id=$1`, [targetId]),
        db.query(`SELECT s.id, s.title, s.kind, s.version, s.enabled, s.is_private AS "isPrivate",
          s.node_count AS "nodeCount", s.provider_passed AS "providerPassed", s.provider_total AS "providerTotal",
          s.takedown_at AS "takedownAt", s.fetched_at AS "fetchedAt",
          (SELECT count(*)::int FROM source_shares sh WHERE sh.source_id=s.id) AS "shareCount",
          (SELECT count(DISTINCT sub.owner_id)::int FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id]) AS "subscriberCount"
          FROM sources s WHERE s.owner_id=$1 ORDER BY s.updated_at DESC LIMIT 100`, [targetId]),
        db.query(`SELECT sub.id, sub.title, sub.token, cardinality(sub.source_ids)::int AS "sourceCount",
          sub.last_pulled_at AS "lastPulledAt", sub.updated_at AS "updatedAt",
          (sub.last_pulled_at > now() - interval '7 days') AS "isActive7d",
          coalesce((SELECT sum(jsonb_array_length(elem->'nodes'))::int FROM jsonb_array_elements(coalesce(sub.selected_sources,'[]'::jsonb)) elem), 0) AS "nodeCount"
          FROM subscriptions sub WHERE sub.owner_id=$1 ORDER BY sub.last_pulled_at DESC, sub.updated_at DESC LIMIT 100`, [targetId])
      ]);
      if (!acc) throw new HttpError(404, '用户不存在');
      const { avatar: accAvatar, avatarVersion: accAvatarVer, ...accRest } = acc;
      return send(res, 200, {
        user: { ...accRest, avatar: adminAvatarUrl(accRest.id, accAvatar, accAvatarVer) },
        sources: userSources,
        subscriptions: userSubs
      });
    }

    const userUnbindMatch = path.match(/^\/api\/admin\/users\/([1-9]\d{0,17})\/identities\/(github|linuxdo)$/);
    if (userUnbindMatch && method === 'DELETE') {
      const targetId = userUnbindMatch[1];
      const provider = userUnbindMatch[2];
      const del = await db.query('DELETE FROM account_identities WHERE account_id=$1 AND provider=$2', [targetId, provider]);
      if (!del.rowCount) throw new HttpError(404, '未绑定该第三方平台');
      const { rows } = await db.query('SELECT provider FROM account_identities WHERE account_id=$1 ORDER BY provider', [targetId]);
      await invalidate();
      return send(res, 200, { identities: rows.map(r => r.provider) });
    }

    const userMatch = path.match(/^\/api\/admin\/users\/([1-9]\d{0,17})$/);
    if (userMatch && method === 'PATCH') {
      const targetId = userMatch[1];
      const input = await bodyOf(req);
      if (String(user.id) === targetId && (input.enabled === false || input.isAdmin === false)) {
        throw new HttpError(409, '不能停用或降权当前登录的管理员账号');
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const { rows: [cur] } = await client.query('SELECT * FROM accounts WHERE id=$1 FOR UPDATE', [targetId]);
        if (!cur) throw new HttpError(404, '用户不存在');
        const displayName = typeof input.displayName === 'string' && input.displayName.trim()
          ? input.displayName.trim().slice(0, 48)
          : cur.display_name;
        const enabled = input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled;
        const isAdmin = input.isAdmin !== undefined ? Boolean(input.isAdmin) : cur.is_admin;
        const email = input.email !== undefined ? cleanEmail(input.email, false) : cur.email;
        const emailVerifiedAt = input.email !== undefined
          ? (email ? (email === cur.email ? cur.email_verified_at : new Date()) : null)
          : cur.email_verified_at;
        let pwdHash = cur.password_hash;
        let bumpAuth = !enabled && cur.enabled;
        if (typeof input.password === 'string' && input.password.length > 0) {
          pwdHash = await bcrypt.hash(passwordBytes(checkPasswordPolicy(input.password, '新密码')), 10);
          bumpAuth = true;
        }
        const nextVersion = Number(cur.auth_version || 1) + (bumpAuth ? 1 : 0);
        await client.query(
          `UPDATE accounts SET display_name=$2, enabled=$3, is_admin=$4, email=$5, email_verified_at=$6, password_hash=$7, auth_version=$8
           WHERE id=$1`,
          [targetId, displayName, enabled, isAdmin, email, emailVerifiedAt, pwdHash, nextVersion]
        );
        if (bumpAuth) {
          await client.query('DELETE FROM sessions WHERE account_id=$1', [targetId]);
        }
        const { rows: [updated] } = await client.query(
          `SELECT id, username, display_name AS "displayName", email, enabled, is_admin AS "isAdmin",
           (email_verified_at IS NOT NULL) AS "emailVerified",
           (password_hash <> '' AND password_hash NOT LIKE '!%') AS "hasPassword"
           FROM accounts WHERE id=$1`,
          [targetId]
        );
        await client.query('COMMIT');
        await invalidate();
        return send(res, 200, updated);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        if (error.code === '23505') throw new HttpError(409, '该邮箱已被其他账号占用');
        throw error;
      } finally {
        client.release();
      }
    }

    if (userMatch && method === 'DELETE') {
      const targetId = userMatch[1];
      if (String(targetId) === String(user.id)) throw new HttpError(409, '不能删除当前登录的管理员账号');
      const { rows: [cur] } = await db.query('SELECT id, is_admin FROM accounts WHERE id=$1', [targetId]);
      if (!cur) throw new HttpError(404, '用户不存在');
      if (cur.is_admin) {
        const { rows: [{ cnt }] } = await db.query('SELECT count(*)::int AS cnt FROM accounts WHERE is_admin AND enabled');
        if (cnt <= 1) throw new HttpError(409, '不能删除最后一个管理员账号');
      }
      await db.query('DELETE FROM accounts WHERE id=$1', [targetId]);
      await invalidate();
      return send(res, 204);
    }

    if (path === '/api/admin/sources' && method === 'GET') {
      const { page, pageSize, offset } = parsePage(url);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const status = url.searchParams.get('status') || 'all';
      const kind = url.searchParams.get('kind') || 'all';
      const privacy = url.searchParams.get('privacy') || 'all';
      const activity = url.searchParams.get('activity') || 'all';
      const ownerId = url.searchParams.get('ownerId');
      const sort = url.searchParams.get('sort') || 'updated_desc';

      const where = ['1=1'];
      const params = [];
      const add = v => { params.push(v); return `$${params.length}`; };

      if (q) {
        const p = add(`%${q.toLowerCase()}%`);
        where.push(`(lower(s.title) LIKE ${p} OR lower(a.username) LIKE ${p} OR lower(a.display_name) LIKE ${p})`);
      }
      if (status === 'enabled') where.push('s.enabled = true AND s.takedown_at IS NULL');
      else if (status === 'disabled') where.push('s.enabled = false AND s.takedown_at IS NULL');
      else if (status === 'takedown') where.push('s.takedown_at IS NOT NULL');
      if (privacy === 'public') where.push('s.is_private = false');
      else if (privacy === 'private') where.push('s.is_private = true');
      if (kind === 'url' || kind === 'list') {
        const p = add(kind);
        where.push(`s.kind = ${p}`);
      }
      if (ownerId && /^[1-9]\d{0,17}$/.test(ownerId)) {
        const p = add(ownerId);
        where.push(`s.owner_id = ${p}`);
      }
      const activeExpr = `EXISTS(SELECT 1 FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id] AND sub.last_pulled_at > now() - interval '7 days')`;
      if (activity === 'active7d') where.push(activeExpr);
      else if (activity === 'idle') where.push(`NOT ${activeExpr}`);

      const sourceOrder = {
        subscribers_desc: '"subscriberCount" DESC, s.updated_at DESC, s.id DESC',
        active7d_desc: '"activeSubscriptions7d" DESC, s.updated_at DESC, s.id DESC',
        nodes_desc: 's.node_count DESC, s.updated_at DESC, s.id DESC',
        availability_desc: `coalesce(CASE WHEN s.rank_version=s.version AND s.rank_tested_at>now()-interval '7 days' THEN s.rank_score WHEN s.provider_version=s.version AND s.provider_total>0 THEN (7500::bigint*s.provider_passed/s.provider_total)::int ELSE 0 END, 0) DESC, s.updated_at DESC, s.id DESC`,
        updated_desc: 's.updated_at DESC, s.id DESC'
      }[sort] || 's.updated_at DESC, s.id DESC';
      const whereSql = where.join(' AND ');
      const limitParam = add(pageSize);
      const offsetParam = add(offset);
      const [{ rows: [{ total }] }, { rows: rawItems }] = await Promise.all([
        db.query(`SELECT count(*)::int AS total FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE ${whereSql}`, params.slice(0, params.length - 2)),
        db.query(`SELECT s.id, s.title, s.kind, s.version, s.enabled, s.is_private AS "isPrivate",
          s.node_count AS "nodeCount",
          (SELECT count(*)::int FROM source_shares sh WHERE sh.source_id=s.id) AS "shareCount",
          s.provider_passed AS "providerPassed", s.provider_total AS "providerTotal",
          s.max_users AS "maxUsers", s.updated_at AS "updatedAt", s.fetched_at AS "fetchedAt",
          s.next_refresh_at AS "nextRefreshAt", s.last_refresh_error AS "lastRefreshError",
          s.takedown_reason AS "takedownReason", s.takedown_detail AS "takedownDetail", s.takedown_at AS "takedownAt",
          a.id AS "ownerId", a.username AS "ownerUsername", a.display_name AS "ownerDisplayName",
          a.avatar AS "ownerAvatarRaw", a.avatar_version AS "ownerAvatarVersion",
          (SELECT count(DISTINCT sub.owner_id)::int FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id]) AS "subscriberCount",
          (SELECT count(*)::int FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id] AND sub.last_pulled_at > now() - interval '7 days') AS "activeSubscriptions7d"
          FROM sources s JOIN accounts a ON a.id=s.owner_id
          WHERE ${whereSql}
          ORDER BY ${sourceOrder} LIMIT ${limitParam} OFFSET ${offsetParam}`, params)
      ]);
      const items = rawItems.map(({ ownerAvatarRaw, ownerAvatarVersion, ...s }) => ({
        ...s,
        ownerAvatar: adminAvatarUrl(s.ownerId, ownerAvatarRaw, ownerAvatarVersion)
      }));
      return send(res, 200, { items, total, page, pageSize, reasons: TAKEDOWN_REASONS });
    }

    const sourceActionMatch = path.match(/^\/api\/admin\/sources\/([a-f0-9-]+)(?:\/(detail|takedown|restore|refresh))?$/);
    if (sourceActionMatch && uuidRegex.test(sourceActionMatch[1])) {
      const sourceId = sourceActionMatch[1];
      const action = sourceActionMatch[2];
      if (method === 'GET' && action === 'detail') {
        const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
        const pageSize = 60;
        const searchQ = (url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 80);
        const countryFilter = (url.searchParams.get('country') || '').trim().toUpperCase();
        const [{ rows: [src] }, { rows: shares }, { rows: reports }] = await Promise.all([
          db.query(`SELECT s.id, s.title, s.kind, s.version, s.enabled, s.is_private AS "isPrivate",
            s.node_count AS "nodeCount", s.body, s.provider_nodes AS "providerNodes", s.provider_version AS "providerVersion",
            s.provider_passed AS "providerPassed", s.provider_total AS "providerTotal", s.provider_tested_at AS "providerTestedAt",
            s.exit_regions AS "exitRegions", s.exit_countries AS "exitCountries", s.quota, s.max_users AS "maxUsers",
            s.updated_at AS "updatedAt", s.fetched_at AS "fetchedAt", s.next_refresh_at AS "nextRefreshAt",
            s.last_refresh_error AS "lastRefreshError", s.takedown_reason AS "takedownReason",
            s.takedown_detail AS "takedownDetail", s.takedown_at AS "takedownAt",
            a.id AS "ownerId", a.username AS "ownerUsername", a.display_name AS "ownerDisplayName",
            (SELECT count(DISTINCT sub.owner_id)::int FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id]) AS "subscriberCount",
            (SELECT count(*)::int FROM subscriptions sub WHERE sub.source_ids @> ARRAY[s.id] AND sub.last_pulled_at > now() - interval '7 days') AS "activeSubscriptions7d"
            FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE s.id=$1`, [sourceId]),
          db.query(`SELECT a.id AS "accountId", a.username, a.display_name AS "displayName"
            FROM source_shares sh JOIN accounts a ON a.id=sh.account_id WHERE sh.source_id=$1 ORDER BY sh.created_at DESC LIMIT 50`, [sourceId]),
          db.query(`SELECT account_id, passed, failed, node_results FROM usage_reports
            WHERE source_id=$1 AND source_version=(SELECT version FROM sources WHERE id=$1)
              AND tested_at > now() - interval '7 days'`, [sourceId])
        ]);
        if (!src) throw new HttpError(404, '来源不存在');
        const parsedNodes = await loadParsedSourceNodes(src.id, src.version, src.body, src.exitRegions || {});
        const nodeStats = new Map();
        let repPassed = 0, repFailed = 0;
        for (const rep of reports) {
          repPassed += Number(rep.passed || 0);
          repFailed += Number(rep.failed || 0);
          if (rep.node_results && typeof rep.node_results === 'object') {
            for (const [nid, info] of Object.entries(rep.node_results)) {
              const cur = nodeStats.get(nid) || { passed: 0, samples: 0, delaySum: 0, delayCount: 0 };
              cur.samples++;
              if (info?.outcome === 'pass') {
                cur.passed++;
                const dVal = Number.isFinite(info.delay) ? info.delay : (Number.isFinite(info.delayMs) ? info.delayMs : null);
                if (dVal !== null) { cur.delaySum += dVal; cur.delayCount++; }
              }
              nodeStats.set(nid, cur);
            }
          }
        }
        const filtered = parsedNodes.filter(n => {
          const nName = String(n.name || n.config?.name || '');
          if (countryFilter && /^[A-Z]{2}$/.test(countryFilter) && n.exitCountry !== countryFilter) return false;
          if (searchQ && !nName.toLowerCase().includes(searchQ) && !String(n.config?.type || '').toLowerCase().includes(searchQ)) return false;
          return true;
        });
        const totalNodes = filtered.length;
        const start = (page - 1) * pageSize;
        const pageItems = filtered.slice(start, start + pageSize);
        const pageNodeIds = pageItems.map(n => n.id);
        const crossMap = new Map();
        if (pageNodeIds.length) {
          const { rows: crossRows } = await db.query(`SELECT node_id AS id,
            count(*)::int AS samples,
            count(*) FILTER (WHERE outcome='pass')::int AS passed,
            round(avg(delay) FILTER (WHERE outcome='pass' AND delay IS NOT NULL))::int AS "avgDelay",
            (array_agg(exit_country ORDER BY tested_at DESC) FILTER (WHERE exit_country IS NOT NULL))[1] AS "exitCountry"
            FROM node_reports
            WHERE node_id = ANY($1::text[]) AND account_id <> $2 AND tested_at > now() - interval '7 days'
            GROUP BY node_id`, [pageNodeIds, src.ownerId]);
          for (const cr of crossRows) crossMap.set(cr.id, cr);
        }
        const nodes = pageItems.map(n => {
          const pInfo = src.providerVersion === src.version ? src.providerNodes?.[n.id] : null;
          const pDelay = pInfo?.outcome === 'pass'
            ? (Number.isFinite(pInfo.delay) ? Math.round(pInfo.delay) : (Number.isFinite(pInfo.delayMs) ? Math.round(pInfo.delayMs) : null))
            : null;
          const uInfo = crossMap.get(n.id) || nodeStats.get(n.id);
          return {
            id: n.id,
            name: n.name || n.config?.name || '未命名节点',
            type: n.config?.type || 'unknown',
            exitCountry: n.exitCountry || uInfo?.exitCountry || null,
            providerPassed: pInfo ? pInfo.outcome === 'pass' : null,
            providerDelay: pDelay,
            userAvgDelay: uInfo?.avgDelay ?? (uInfo?.delayCount ? Math.round(uInfo.delaySum / uInfo.delayCount) : null),
            userSamples: uInfo?.samples || 0,
            userPassRate: uInfo?.samples ? Math.round((uInfo.passed / uInfo.samples) * 100) : null
          };
        });
        const { body, providerNodes, exitRegions, ...summary } = src;
        return send(res, 200, {
          source: { ...summary, shares, reporters: reports.length, reportPassed: repPassed, reportFailed: repFailed },
          nodes,
          totalNodes,
          page,
          pageSize
        });
      }
      if (method === 'POST' && action === 'takedown') {
        const input = await bodyOf(req);
        const reason = String(input.reason || '').trim();
        if (!TAKEDOWN_REASONS.some(r => r.key === reason)) {
          throw new HttpError(422, '请选择有效の下架原因'.replace('の', '的'));
        }
        const detail = typeof input.detail === 'string' ? input.detail.trim().slice(0, 500) : '';
        if (reason === 'other' && !detail) {
          throw new HttpError(422, '选择“其他原因”时请填写具体说明');
        }
        const { rows: [updated] } = await db.query(
          `UPDATE sources SET enabled=false, takedown_reason=$2, takedown_detail=$3, takedown_at=now(), takedown_by=$4, updated_at=now()
           WHERE id=$1 RETURNING id, enabled, takedown_reason AS "takedownReason", takedown_at AS "takedownAt"`,
          [sourceId, reason, detail, user.id]
        );
        if (!updated) throw new HttpError(404, '来源不存在');
        await invalidate();
        return send(res, 200, updated);
      }
      if (method === 'POST' && action === 'restore') {
        const input = await bodyOf(req).catch(() => ({}));
        const enable = input?.enable !== false;
        const { rows: [updated] } = await db.query(
          `UPDATE sources SET takedown_reason=NULL, takedown_detail='', takedown_at=NULL, takedown_by=NULL, enabled=$2, updated_at=now()
           WHERE id=$1 RETURNING id, enabled, takedown_at AS "takedownAt"`,
          [sourceId, enable]
        );
        if (!updated) throw new HttpError(404, '来源不存在');
        await invalidate();
        return send(res, 200, updated);
      }
      if (method === 'POST' && action === 'refresh') {
        const result = await forceRefreshSource(sourceId);
        return send(res, 200, result);
      }
      if (method === 'DELETE' && !action) {
        const result = await db.query('DELETE FROM sources WHERE id=$1', [sourceId]);
        if (!result.rowCount) throw new HttpError(404, '来源不存在');
        await invalidate();
        return send(res, 204);
      }
    }

    if (path === '/api/admin/subscriptions' && method === 'GET') {
      const { page, pageSize, offset } = parsePage(url);
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      const activity = url.searchParams.get('activity') || 'all';
      const profileType = url.searchParams.get('profileType') || 'all';
      const sort = url.searchParams.get('sort') || 'pulled_desc';
      const ownerId = url.searchParams.get('ownerId');

      const where = ['1=1'];
      const params = [];
      const add = v => { params.push(v); return `$${params.length}`; };

      if (q) {
        const p = add(`%${q.toLowerCase()}%`);
        where.push(`(lower(sub.title) LIKE ${p} OR lower(a.username) LIKE ${p} OR lower(a.display_name) LIKE ${p} OR lower(sub.token) LIKE ${p})`);
      }
      if (activity === 'active7d') where.push("sub.last_pulled_at > now() - interval '7 days'");
      else if (activity === 'idle') where.push("sub.last_pulled_at <= now() - interval '7 days'");
      if (profileType === 'official') where.push('coalesce(sub.profile_id, 0) = 0');
      else if (profileType === 'custom') where.push('coalesce(sub.profile_id, 0) <> 0');
      if (ownerId && /^[1-9]\d{0,17}$/.test(ownerId)) {
        const p = add(ownerId);
        where.push(`sub.owner_id = ${p}`);
      }
      const subOrder = {
        updated_desc: 'sub.updated_at DESC, sub.id DESC',
        pulls7d_desc: '"pulls7d" DESC, sub.last_pulled_at DESC',
        nodes_desc: '"nodeCount" DESC, sub.last_pulled_at DESC',
        sources_desc: '"sourceCount" DESC, sub.last_pulled_at DESC',
        pulled_desc: 'sub.last_pulled_at DESC, sub.updated_at DESC'
      }[sort] || 'sub.last_pulled_at DESC, sub.updated_at DESC';

      const whereSql = where.join(' AND ');
      const limitParam = add(pageSize);
      const offsetParam = add(offset);
      const [{ rows: [{ total }] }, { rows: rawItems }] = await Promise.all([
        db.query(`SELECT count(*)::int AS total FROM subscriptions sub JOIN accounts a ON a.id=sub.owner_id WHERE ${whereSql}`, params.slice(0, params.length - 2)),
        db.query(`SELECT sub.id, sub.title, sub.token, sub.profile_id AS "profileId",
          cardinality(sub.source_ids)::int AS "sourceCount",
          sub.updated_at AS "updatedAt", sub.last_pulled_at AS "lastPulledAt",
          (sub.last_pulled_at > now() - interval '7 days') AS "isActive7d",
          a.id AS "ownerId", a.username AS "ownerUsername", a.display_name AS "ownerDisplayName",
          a.avatar AS "ownerAvatarRaw", a.avatar_version AS "ownerAvatarVersion",
          coalesce((SELECT sum(jsonb_array_length(elem->'nodes'))::int FROM jsonb_array_elements(coalesce(sub.selected_sources,'[]'::jsonb)) elem), 0) AS "nodeCount",
          coalesce((SELECT sum(p.pulls)::int FROM pull_stats_daily p WHERE p.subscription_id=sub.id AND p.day >= CURRENT_DATE - 6), 0) AS "pulls7d"
          FROM subscriptions sub JOIN accounts a ON a.id=sub.owner_id
          WHERE ${whereSql}
          ORDER BY ${subOrder} LIMIT ${limitParam} OFFSET ${offsetParam}`, params)
      ]);
      const items = rawItems.map(({ ownerAvatarRaw, ownerAvatarVersion, ...s }) => ({
        ...s,
        ownerAvatar: adminAvatarUrl(s.ownerId, ownerAvatarRaw, ownerAvatarVersion)
      }));
      return send(res, 200, { items, total, page, pageSize });
    }

    const subActionMatch = path.match(/^\/api\/admin\/subscriptions\/([a-f0-9-]+)(?:\/(detail|rotate))?$/);
    if (subActionMatch && uuidRegex.test(subActionMatch[1])) {
      const subId = subActionMatch[1];
      const action = subActionMatch[2];
      if (method === 'GET' && action === 'detail') {
        const { rows: [sub] } = await db.query(`SELECT sub.id, sub.title, sub.token, sub.owner_id AS "ownerId",
          sub.profile_id AS "profileId", sub.source_ids AS "sourceIds", sub.followed_source_ids AS "followedSourceIds",
          sub.selected_sources AS "selectedSources", sub.updated_at AS "updatedAt", sub.last_pulled_at AS "lastPulledAt",
          (sub.last_pulled_at > now() - interval '7 days') AS "isActive7d",
          a.username AS "ownerUsername", a.display_name AS "ownerDisplayName"
          FROM subscriptions sub JOIN accounts a ON a.id=sub.owner_id WHERE sub.id=$1`, [subId]);
        if (!sub) throw new HttpError(404, '订阅不存在');
        const [profile, sourceMap] = await Promise.all([
          loadProfile ? loadProfile(sub.profileId || 0, sub.ownerId).catch(() => ({ name: '官方默认规则' })) : Promise.resolve({ name: '官方默认规则' }),
          loadCurrentSourcesForSubscription ? loadCurrentSourcesForSubscription(sub.sourceIds || [], true, sub.ownerId) : Promise.resolve(new Map())
        ]);
        const followSet = new Set(sub.followedSourceIds || []);
        const selectedArr = Array.isArray(sub.selectedSources) ? sub.selectedSources : [];
        const srcMetaIds = [...new Set([...(sub.sourceIds || []), ...selectedArr.map(s => s.sourceId).filter(Boolean)])];
        const { rows: srcMetaRows } = srcMetaIds.length
          ? await db.query(`SELECT s.id, s.title, s.is_private AS "isPrivate", s.version, s.provider_version AS "providerVersion",
              s.provider_nodes AS "providerNodes", a.display_name AS provider
              FROM sources s JOIN accounts a ON a.id=s.owner_id WHERE s.id=ANY($1::uuid[])`, [srcMetaIds])
          : { rows: [] };
        const srcMetaMap = new Map(srcMetaRows.map(r => [r.id, r]));
        const sources = [];
        const nodes = [];
        const seenSource = new Set();
        for (const entry of selectedArr) {
          const sid = entry.sourceId;
          if (!sid) continue;
          seenSource.add(sid);
          const cur = sourceMap.get(sid);
          const meta = srcMetaMap.get(sid);
          const isFollow = Boolean(entry.follow || followSet.has(sid));
          const curNodes = Array.isArray(cur?.nodes) ? cur.nodes : [];
          let matched = 0, missing = 0;
          if (isFollow) {
            for (const n of curNodes) {
              matched++;
              const pInfo = meta?.providerVersion === meta?.version ? meta?.providerNodes?.[n.id] : null;
              const pDelay = pInfo?.outcome === 'pass'
                ? (Number.isFinite(pInfo.delay) ? Math.round(pInfo.delay) : (Number.isFinite(pInfo.delayMs) ? Math.round(pInfo.delayMs) : null))
                : null;
              nodes.push({
                id: n.id,
                name: n.name || n.config?.name || '未命名节点',
                type: n.config?.type || 'unknown',
                exitCountry: n.exitCountry || null,
                sourceId: sid,
                sourceTitle: meta?.title || cur?.title || entry.title || '未知来源',
                providerPassed: pInfo ? pInfo.outcome === 'pass' : null,
                providerDelay: pDelay
              });
            }
          } else {
            const byId = new Map(curNodes.map(n => [n.id, n]));
            for (const sel of Array.isArray(entry.nodes) ? entry.nodes : []) {
              const found = byId.get(sel.id) || curNodes.find(n => (n.name || n.config?.name) === sel.name);
              if (found) {
                matched++;
                const pInfo = meta?.providerVersion === meta?.version ? meta?.providerNodes?.[found.id] : null;
                const pDelay = pInfo?.outcome === 'pass'
                  ? (Number.isFinite(pInfo.delay) ? Math.round(pInfo.delay) : (Number.isFinite(pInfo.delayMs) ? Math.round(pInfo.delayMs) : null))
                  : null;
                nodes.push({
                  id: found.id,
                  name: found.name || found.config?.name || '未命名节点',
                  type: found.config?.type || 'unknown',
                  exitCountry: found.exitCountry || null,
                  sourceId: sid,
                  sourceTitle: meta?.title || cur?.title || entry.title || '未知来源',
                  providerPassed: pInfo ? pInfo.outcome === 'pass' : null,
                  providerDelay: pDelay
                });
              } else {
                missing++;
              }
            }
          }
          sources.push({
            sourceId: sid,
            title: meta?.title || cur?.title || entry.title || '已删除来源',
            provider: meta?.provider || '—',
            isPrivate: Boolean(meta?.isPrivate),
            follow: isFollow,
            available: Boolean(cur?.available),
            matchedCount: matched,
            missingCount: missing
          });
        }
        for (const sid of sub.sourceIds || []) {
          if (seenSource.has(sid)) continue;
          const cur = sourceMap.get(sid);
          const meta = srcMetaMap.get(sid);
          sources.push({
            sourceId: sid,
            title: meta?.title || cur?.title || '已删除来源',
            provider: meta?.provider || '—',
            isPrivate: Boolean(meta?.isPrivate),
            follow: followSet.has(sid),
            available: Boolean(cur?.available),
            matchedCount: cur?.nodes?.length || 0,
            missingCount: 0
          });
        }
        const originBase = oauthOrigin ? oauthOrigin() : '';
        return send(res, 200, {
          subscription: {
            id: sub.id,
            title: sub.title,
            token: sub.token,
            ownerId: sub.ownerId,
            ownerUsername: sub.ownerUsername,
            ownerDisplayName: sub.ownerDisplayName,
            profileName: profile?.name || '官方默认规则',
            isActive7d: sub.isActive7d,
            lastPulledAt: sub.lastPulledAt,
            updatedAt: sub.updatedAt,
            clashUrl: `${originBase}/sub/${sub.token}`,
            v2rayUrl: `${originBase}/sub/${sub.token}?format=v2ray`
          },
          sources,
          nodes: nodes.slice(0, 600),
          totalNodes: nodes.length
        });
      }
      if (method === 'POST' && action === 'rotate') {
        const nextToken = randomBytes(32).toString('hex');
        const { rows: [updated] } = await db.query(
          'UPDATE subscriptions SET token=$2, updated_at=now() WHERE id=$1 RETURNING id, token',
          [subId, nextToken]
        );
        if (!updated) throw new HttpError(404, '订阅不存在');
        await invalidate();
        return send(res, 200, updated);
      }
      if (method === 'DELETE' && !action) {
        const result = await db.query('DELETE FROM subscriptions WHERE id=$1', [subId]);
        if (!result.rowCount) throw new HttpError(404, '订阅不存在');
        await invalidate();
        return send(res, 204);
      }
    }

    if (path === '/api/admin/upstream-sync' && method === 'GET') {
      if (!upstreamSync) throw new HttpError(503, '源站同步服务未启用');
      return send(res, 200, await upstreamSync.getStatus());
    }
    if (path === '/api/admin/upstream-sync' && method === 'PUT') {
      if (!upstreamSync) throw new HttpError(503, '源站同步服务未启用');
      const input = await bodyOf(req);
      return send(res, 200, await upstreamSync.updateConfig(input));
    }
    if (path === '/api/admin/upstream-sync/login' && method === 'POST') {
      if (!upstreamSync) throw new HttpError(503, '源站同步服务未启用');
      const input = await bodyOf(req).catch(() => ({}));
      return send(res, 200, await upstreamSync.refreshTokenByLogin(input));
    }
    if (path === '/api/admin/upstream-sync/run' && method === 'POST') {
      if (!upstreamSync) throw new HttpError(503, '源站同步服务未启用');
      const input = await bodyOf(req).catch(() => ({}));
      const result = await upstreamSync.triggerRun({ force: Boolean(input?.force) });
      return send(res, result.status, result.payload);
    }
    if (path === '/api/admin/upstream-sync/test-notify' && method === 'POST') {
      if (!upstreamSync) throw new HttpError(503, '源站同步服务未启用');
      const input = await bodyOf(req).catch(() => ({}));
      return send(res, 200, await upstreamSync.testNotify(input?.wecom));
    }

    return false;
  };
}
