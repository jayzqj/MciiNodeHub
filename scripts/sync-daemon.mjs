import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importSnapshot } from './import-snapshot.mjs';
import { syncOfficialNodes } from './sync-official-nodes.mjs';

const DEFAULT_CACHE_DIR = '/app/data/sync-cache';
const DEFAULT_ORIGIN = 'https://proxy.mcii.cc';
const DEFAULT_INTERVAL_HOURS = 6;

function sleep(ms) {
  return ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();
}

function sha256File(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function hashUserConfigsContent(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    const stablePayload = {
      account: parsed?.account ?? null,
      ruleProfiles: Array.isArray(parsed?.ruleProfiles) ? parsed.ruleProfiles : [],
      subscriptions: Array.isArray(parsed?.subscriptions) ? parsed.subscriptions : []
    };
    return createHash('sha256').update(JSON.stringify(stablePayload)).digest('hex');
  } catch {
    return sha256File(filePath);
  }
}

export function hashActiveCatalogContent(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed?.catalogComplete !== true) return null;
    const stablePayload = {
      activeIds: Array.isArray(parsed?.activeIds) ? parsed.activeIds : [],
      enabledIds: Array.isArray(parsed?.enabledIds) ? parsed.enabledIds : (Array.isArray(parsed?.activeIds) ? parsed.activeIds : [])
    };
    return createHash('sha256').update(JSON.stringify(stablePayload)).digest('hex');
  } catch {
    return null;
  }
}

export function readSyncState(cacheDir) {
  const statePath = join(cacheDir, 'sync-state.json');
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

export function writeSyncState(cacheDir, state) {
  mkdirSync(cacheDir, { recursive: true });
  const statePath = join(cacheDir, 'sync-state.json');
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
  renameSync(tmpPath, statePath);
}

export function readImportedVersions(cacheDir) {
  const p = join(cacheDir, 'imported-versions.json');
  if (!existsSync(p)) return { sources: {}, userConfigsHash: null, activeCatalogHash: null };
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return {
      sources: parsed?.sources && typeof parsed.sources === 'object' ? parsed.sources : {},
      userConfigsHash: typeof parsed?.userConfigsHash === 'string' ? parsed.userConfigsHash : null,
      activeCatalogHash: typeof parsed?.activeCatalogHash === 'string' ? parsed.activeCatalogHash : null
    };
  } catch {
    return { sources: {}, userConfigsHash: null, activeCatalogHash: null };
  }
}

export function writeImportedVersions(cacheDir, data) {
  mkdirSync(cacheDir, { recursive: true });
  const p = join(cacheDir, 'imported-versions.json');
  const tmpPath = `${p}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  renameSync(tmpPath, p);
}

export function computePendingImports(cacheDir, importedState) {
  const sourcesDir = join(cacheDir, 'sources');
  const pendingFiles = [];
  const nextSourceSignatures = { ...(importedState?.sources || {}) };

  if (existsSync(sourcesDir)) {
    const latestById = new Map();
    for (const name of readdirSync(sourcesDir)) {
      const m = name.match(/^([a-f0-9-]+)-v(\d+)\.json$/i);
      if (!m) continue;
      const id = m[1].toLowerCase();
      const ver = Number(m[2]);
      const prev = latestById.get(id);
      if (!prev || ver > prev.ver) latestById.set(id, { ver, name, path: join(sourcesDir, name) });
    }
    for (const [id, info] of latestById.entries()) {
      const fileHash = sha256File(info.path);
      const sig = `${info.ver}:${fileHash}`;
      if (importedState?.sources?.[id] !== sig) {
        pendingFiles.push({ id, path: info.path, sig });
      }
      nextSourceSignatures[id] = sig;
    }
  }

  const userConfigsPath = join(cacheDir, 'user-configs.json');
  const currentUserConfigsHash = hashUserConfigsContent(userConfigsPath);
  const userConfigsChanged = Boolean(currentUserConfigsHash && currentUserConfigsHash !== importedState?.userConfigsHash);

  const activeCatalogPath = join(cacheDir, 'active-catalog.json');
  const currentActiveCatalogHash = hashActiveCatalogContent(activeCatalogPath);
  const activeCatalogChanged = Boolean(currentActiveCatalogHash && currentActiveCatalogHash !== importedState?.activeCatalogHash);

  return {
    pendingFiles,
    userConfigsPath: existsSync(userConfigsPath) ? userConfigsPath : '',
    userConfigsChanged,
    activeCatalogPath: existsSync(activeCatalogPath) ? activeCatalogPath : '',
    activeCatalogChanged,
    nextImportedState: {
      sources: nextSourceSignatures,
      userConfigsHash: currentUserConfigsHash ?? importedState?.userConfigsHash ?? null,
      activeCatalogHash: currentActiveCatalogHash ?? importedState?.activeCatalogHash ?? null
    }
  };
}

export function classifySyncError(err) {
  const status = Number(err?.status || 0);
  if (status === 401 || status === 403) return 'auth_expired';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'upstream_5xx';
  return 'network_or_runtime';
}

export function sanitizeErrorMessage(err) {
  const msg = String(err?.message || err || 'unknown error');
  return msg
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/[a-f0-9]{64}/gi, '[REDACTED_HEX]')
    .slice(0, 200);
}

export async function runDaemonOnce({
  origin = process.env.MCII_UPSTREAM_ORIGIN || DEFAULT_ORIGIN,
  token = process.env.MCII_UPSTREAM_TOKEN || '',
  cacheDir = process.env.MCII_SYNC_CACHE_DIR || DEFAULT_CACHE_DIR,
  detailsMode = process.env.MCII_SYNC_DETAILS_MODE || 'first',
  intervalMs = Number(process.env.MCII_SYNC_PACING_MS || 150),
  databaseUrl = process.env.MCII_DATABASE_URL || '',
  dataKeyRaw = process.env.MCII_DATA_KEY || '',
  redisUrl = process.env.MCII_REDIS_URL || '',
  cachePrefix = process.env.MCII_CACHE_PREFIX || 'mcii-next:',
  syncFn = syncOfficialNodes,
  importFn = importSnapshot,
  logger = console
} = {}) {
  const nowIso = new Date().toISOString();
  if (!String(token || '').trim()) {
    logger.warn?.('[SYNC-DAEMON] 未配置 MCII_UPSTREAM_TOKEN，跳过本次自动同步（请通过方式 A 推送或更新 Token）');
    writeSyncState(cacheDir, {
      ...(readSyncState(cacheDir) || {}),
      lastAttemptAt: nowIso,
      lastStatus: 'skipped_no_token',
      lastError: 'missing_upstream_token'
    });
    return { ok: false, errorType: 'missing_token' };
  }

  try {
    logger.log?.(`[SYNC-DAEMON] 开始增量同步 ${origin} -> ${cacheDir}`);
    const syncRes = await syncFn({
      origin,
      outDir: cacheDir,
      token,
      detailsMode,
      concurrency: 2,
      intervalMs,
      bundleExport: false,
      logger
    });

    // 区分“下载落盘”与“数据库已入库”：按磁盘缓存与 imported-versions.json 的差集决定待入库项
    const importedBefore = readImportedVersions(cacheDir);
    const pending = computePendingImports(cacheDir, importedBefore);
    const changedFromSync = Array.isArray(syncRes?.changedSourceFiles) ? syncRes.changedSourceFiles : [];
    const mergedFiles = [...new Set([...pending.pendingFiles.map(x => x.path), ...changedFromSync])];
    const shouldReconcile = Boolean(syncRes?.catalogComplete && syncRes?.activeCatalogPath && pending.activeCatalogChanged);
    const shouldImport = mergedFiles.length > 0 || pending.userConfigsChanged || shouldReconcile;

    let importRes = null;
    if (shouldImport) {
      logger.log?.(`[SYNC-DAEMON] 检测到待入库变更：来源 ${mergedFiles.length} 个，个人配置变更=${pending.userConfigsChanged}，下架对账=${shouldReconcile}`);
      importRes = await importFn({
        sourceFiles: mergedFiles,
        userConfigsPath: pending.userConfigsChanged ? (syncRes?.userConfigsPath || pending.userConfigsPath) : '',
        reconcileCatalogPath: shouldReconcile ? syncRes.activeCatalogPath : '',
        databaseUrl,
        dataKeyRaw,
        redisUrl,
        cachePrefix,
        ownerMode: 'preserve',
        preserveMaxUsers: false,
        ensureSchema: false,
        dryRun: false,
        logger
      });
      // 仅在入库成功后提交 imported-versions.json，失败则下轮自动补导
      writeImportedVersions(cacheDir, pending.nextImportedState);
    } else {
      logger.log?.('[SYNC-DAEMON] 来源与个人配置均无未入库变更，仅更新状态时间戳');
    }

    const failedCount = Number(syncRes?.summary?.sourcesFailed || 0);
    const lastStatus = failedCount > 0 ? 'partial_failure' : 'ok';
    const doneState = {
      ...(readSyncState(cacheDir) || {}),
      ...(lastStatus === 'ok' ? { lastSyncedAt: syncRes?.syncedAt || nowIso } : {}),
      lastAttemptAt: nowIso,
      lastStatus,
      lastChangedCount: mergedFiles.length,
      lastFailedSources: failedCount,
      lastTotalSources: syncRes?.summary?.sourcesTotal ?? null,
      lastError: failedCount > 0 ? `sources_failed:${failedCount}` : null
    };
    writeSyncState(cacheDir, doneState);
    return {
      ok: lastStatus === 'ok',
      status: lastStatus,
      changedCount: mergedFiles.length,
      userConfigsChanged: pending.userConfigsChanged,
      failedSources: failedCount,
      importRes
    };
  } catch (err) {
    const errorType = classifySyncError(err);
    const safeMsg = sanitizeErrorMessage(err);
    if (errorType === 'auth_expired') {
      logger.warn?.(`[SYNC-DAEMON] 上游登录态失效（401/403），请在本机重新登录后执行方式 A --update-remote-token 刷新 Token。详情: ${safeMsg}`);
    } else if (errorType === 'rate_limited') {
      logger.warn?.(`[SYNC-DAEMON] 触发上游限流（429），已保留缓存并等待下个周期重试。详情: ${safeMsg}`);
    } else {
      logger.warn?.(`[SYNC-DAEMON] 同步异常（${errorType}），等待下个周期重试。详情: ${safeMsg}`);
    }
    const prev = readSyncState(cacheDir) || {};
    writeSyncState(cacheDir, {
      ...prev,
      lastAttemptAt: nowIso,
      lastStatus: errorType,
      lastError: safeMsg
    });
    return { ok: false, errorType, error: safeMsg };
  }
}

async function runCli() {
  const argv = process.argv.slice(2);
  const once = argv.includes('--once');
  const force = argv.includes('--force');
  const cacheDir = resolve(process.env.MCII_SYNC_CACHE_DIR || DEFAULT_CACHE_DIR);
  const intervalHours = Math.max(0.25, Number(process.env.MCII_SYNC_INTERVAL_HOURS || DEFAULT_INTERVAL_HOURS) || DEFAULT_INTERVAL_HOURS);
  const intervalMs = Math.round(intervalHours * 3600 * 1000);

  if (once) {
    const result = await runDaemonOnce({ cacheDir });
    if (!result.ok && result.errorType !== 'skipped_no_token') process.exitCode = 1;
    return;
  }

  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      console.log(`[SYNC-DAEMON] 收到 ${sig}，正在退出...`);
      stopping = true;
    });
  }

  console.log(`[SYNC-DAEMON] 已启动，周期=${intervalHours}h，缓存目录=${cacheDir}`);
  while (!stopping) {
    const state = readSyncState(cacheDir);
    const lastOkMs = state?.lastSyncedAt ? Date.parse(state.lastSyncedAt) : 0;
    const elapsedMs = Number.isFinite(lastOkMs) && lastOkMs > 0 ? Date.now() - lastOkMs : Infinity;

    if (!force && elapsedMs < intervalMs) {
      const waitMs = Math.max(60000, intervalMs - elapsedMs);
      console.log(`[SYNC-DAEMON] 距上次成功同步仅 ${Math.round(elapsedMs / 60000)} 分钟，将在 ${Math.round(waitMs / 60000)} 分钟后执行下一次同步`);
      const step = 30000;
      let waited = 0;
      while (!stopping && waited < waitMs) {
        await sleep(Math.min(step, waitMs - waited));
        waited += step;
      }
      if (stopping) break;
    }

    await runDaemonOnce({ cacheDir });

    let waited = 0;
    const step = 30000;
    while (!stopping && waited < intervalMs) {
      await sleep(Math.min(step, intervalMs - waited));
      waited += step;
    }
  }
}

const isMain = process.argv[1] && (
  import.meta.url === pathToFileURL(process.argv[1]).href ||
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
);
if (isMain) {
  runCli().catch(err => {
    console.error('[SYNC-DAEMON] 致命错误:', sanitizeErrorMessage(err));
    process.exit(1);
  });
}
