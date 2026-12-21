import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isSealedText } from '../src/crypto.js';
import {
  createUpstreamSyncService,
  createWecomNotifier,
  formatBeijingTime,
  formatWecomText,
  maskTokenDisplay,
  maskWebhookUrl,
  sealUpstreamSyncConfig,
  shouldSendWecomNotify,
  unsealUpstreamSyncConfig,
  validateSyncTargetUrl
} from '../src/upstream-sync.js';

function createMemoryDb() {
  const settings = new Map();
  return {
    settings,
    async query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('SELECT value FROM app_settings WHERE key = $1')) {
        return settings.has(params[0]) ? { rows: [{ value: settings.get(params[0]) }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('INSERT INTO app_settings(key, value, updated_at) VALUES($1, $2::jsonb, now())')) {
        settings.set(params[0], JSON.parse(params[1]));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  };
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'mcii-upstream-sync-test-'));
}

test('config sealing, masking, blank-secret retention, clear flags, and SSRF guard', async () => {
  const key = randomBytes(32);
  const db = createMemoryDb();
  const cacheDir = makeTempDir();
  try {
    const svc = createUpstreamSyncService({
      db,
      dataKey: key,
      cacheDir,
      env: {},
      logger: { log() {}, warn() {} }
    });

    const initial = await svc.getStatus();
    assert.equal(initial.config.enabled, false);
    assert.equal(initial.config.hasToken, false);
    assert.equal(initial.runtime.lastStatus, 'idle');

    // SSRF 防护：禁止指向本地回环和内网地址
    assert.throws(() => validateSyncTargetUrl('http://127.0.0.1:8080', { label: '上游地址' }), { status: 422 });
    assert.throws(() => validateSyncTargetUrl('https://169.254.169.254/latest/meta-data', { label: 'Webhook', requireHttps: true }), { status: 422 });

    const saved = await svc.updateConfig({
      enabled: true,
      upstreamOrigin: 'https://source.example',
      upstreamToken: 'tok_secret_value_123456',
      intervalHours: 4,
      detailsMode: 'first',
      reconcileCatalog: true,
      wecom: {
        enabled: true,
        notifyOn: 'changes_or_error',
        mode: 'webhook',
        webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd1234-test-key'
      }
    });

    // 验证数据库中确实以密文存储，无明文泄漏
    const rawStored = db.settings.get('upstream_sync');
    assert.ok(isSealedText(rawStored.upstreamToken));
    assert.ok(isSealedText(rawStored.wecom.webhookUrl));
    assert.ok(!JSON.stringify(rawStored).includes('tok_secret_value_123456'));
    assert.ok(!JSON.stringify(rawStored).includes('abcd1234-test-key'));

    // 验证对外返回脱敏字段
    assert.equal(saved.config.hasToken, true);
    assert.equal(saved.config.tokenMasked, maskTokenDisplay('tok_secret_value_123456'));
    assert.equal(saved.config.wecom.hasWebhook, true);
    assert.equal(saved.config.wecom.webhookMasked, maskWebhookUrl('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd1234-test-key'));
    assert.ok(!JSON.stringify(saved).includes('tok_secret_value_123456'));
    assert.ok(!JSON.stringify(saved).includes('abcd1234-test-key'));

    // 空字符串不传 clear* 时保留原密文
    const retained = await svc.updateConfig({
      upstreamToken: '',
      intervalHours: 8,
      wecom: { webhookUrl: '' }
    });
    assert.equal(retained.config.intervalHours, 8);
    assert.equal(retained.config.hasToken, true);
    assert.equal(retained.config.wecom.hasWebhook, true);
    const unsealed = unsealUpstreamSyncConfig(key, db.settings.get('upstream_sync'));
    assert.equal(unsealed.upstreamToken, 'tok_secret_value_123456');
    assert.equal(unsealed.wecom.webhookUrl, 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abcd1234-test-key');

    // seal/unseal roundtrip 验证 secret 字段
    const sealedApp = sealUpstreamSyncConfig(key, {
      ...unsealed,
      wecom: { ...unsealed.wecom, mode: 'app', secret: 'corp_secret_xyz' }
    });
    assert.ok(isSealedText(sealedApp.wecom.secret));
    assert.equal(unsealUpstreamSyncConfig(key, sealedApp).wecom.secret, 'corp_secret_xyz');

    // clear* 标志显式清除密钥
    const cleared = await svc.updateConfig({
      enabled: false,
      clearToken: true,
      wecom: { enabled: false, clearWebhook: true }
    });
    assert.equal(cleared.config.hasToken, false);
    assert.equal(cleared.config.wecom.hasWebhook, false);
    svc.stopScheduler();
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('wecom webhook and app modes handle token cache, 42001 retry, errors, and notifyOn policies', async () => {
  // 1) notifyOn 三种策略
  const okNoChange = { status: 'ok', importedCount: 0, reconciledDisabled: 0, reconciledRestored: 0 };
  const okChanged = { status: 'ok', importedCount: 2, reconciledDisabled: 0, reconciledRestored: 0 };
  const errRun = { status: 'error', importedCount: 0, reconciledDisabled: 0, reconciledRestored: 0 };
  assert.equal(shouldSendWecomNotify({ enabled: false, notifyOn: 'always' }, errRun), false);
  assert.equal(shouldSendWecomNotify({ enabled: true, notifyOn: 'always' }, okNoChange), true);
  assert.equal(shouldSendWecomNotify({ enabled: true, notifyOn: 'changes_or_error' }, okNoChange), false);
  assert.equal(shouldSendWecomNotify({ enabled: true, notifyOn: 'changes_or_error' }, okChanged), true);
  assert.equal(shouldSendWecomNotify({ enabled: true, notifyOn: 'changes_or_error' }, errRun), true);
  assert.equal(shouldSendWecomNotify({ enabled: true, notifyOn: 'error_only' }, okChanged), false);
  assert.equal(shouldSendWecomNotify({ enabled: true, notifyOn: 'error_only' }, errRun), true);

  assert.equal(formatBeijingTime('2026-12-21T08:28:21.456Z'), '2026-12-21 16:28:21');
  const txt = formatWecomText({ siteName: 'DemoHub', record: { ...okChanged, trigger: 'manual', durationMs: 3200, sourcesTotal: 100, sourcesChanged: 2, sourcesFailed: 0, finishedAt: '2026-12-21T08:28:21.000Z' } });
  assert.ok(txt.includes('DemoHub'));
  assert.ok(txt.includes('手动触发'));
  assert.ok(txt.includes('新增/更新入库：2 个'));
  assert.ok(txt.includes('时间：2026-12-21 16:28:21'));
  assert.equal(/[#>]|<font/i.test(txt), false);

  // 2) webhook 成功与 errcode !== 0 失败脱敏
  const calls = [];
  const notifierWebhook = createWecomNotifier({
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init.method, body: init.body });
      if (String(url).includes('fail-key')) {
        return new Response(JSON.stringify({ errcode: 93000, errmsg: 'invalid webhook key fail-key-secret' }), { status: 200 });
      }
      return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
    }
  });
  await notifierWebhook.send({
    wecom: { mode: 'webhook', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=good-key-1234' },
    text: txt
  });
  assert.equal(calls.length, 1);
  const webhookPayload = JSON.parse(calls[0].body);
  assert.equal(webhookPayload.msgtype, 'text');
  assert.equal(webhookPayload.text.content, txt);
  await assert.rejects(
    notifierWebhook.send({
      wecom: { mode: 'webhook', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fail-key-secret' },
      text: txt
    }),
    err => /invalid webhook key/.test(err.message) && !err.message.includes('fail-key-secret')
  );

  // 3) app 模式：access_token 缓存 + 42001 自动刷新重试（同样使用纯文本 msgtype='text' 兼容个人微信查看）
  let getTokenCount = 0;
  let sendCount = 0;
  let lastAppPayload = null;
  const notifierApp = createWecomNotifier({
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.includes('/cgi-bin/gettoken')) {
        getTokenCount++;
        return new Response(JSON.stringify({ errcode: 0, access_token: `tok_${getTokenCount}`, expires_in: 7200 }), { status: 200 });
      }
      if (u.includes('/cgi-bin/message/send')) {
        sendCount++;
        lastAppPayload = JSON.parse(init.body);
        if (sendCount === 2) {
          // 模拟 token 提前失效，触发刷新重发
          return new Response(JSON.stringify({ errcode: 42001, errmsg: 'access_token expired' }), { status: 200 });
        }
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
      }
      throw new Error('unexpected url');
    }
  });
  const appCfg = { mode: 'app', apiOrigin: 'https://qyapi.weixin.qq.com', corpId: 'ww123', agentId: '1000002', secret: 'sec123', toUser: '@all' };
  await notifierApp.send({ wecom: appCfg, text: txt });
  assert.equal(getTokenCount, 1);
  assert.equal(sendCount, 1);
  assert.equal(lastAppPayload.msgtype, 'text');
  assert.equal(lastAppPayload.text.content, txt);
  // 第二次发送遇到 42001，应自动刷新 token 重试一次（总共 2 次 gettoken，3 次 send）
  await notifierApp.send({ wecom: appCfg, text: txt });
  assert.equal(getTokenCount, 2);
  assert.equal(sendCount, 3);
});

test('single-flight mutex returns 409 while running, 422 without token, migrates env, and stops cleanly', async () => {
  const key = randomBytes(32);
  const db = createMemoryDb();
  const cacheDir = makeTempDir();
  try {
    // 预置旧 sync-state.json 验证重启不重复全拉
    writeFileSync(join(cacheDir, 'sync-state.json'), JSON.stringify({
      lastSyncedAt: '2026-12-21T06:00:00.000Z',
      lastStatus: 'ok'
    }), 'utf8');

    let releaseRun;
    const gate = new Promise(resolve => { releaseRun = resolve; });
    let notified = 0;

    const svc = createUpstreamSyncService({
      db,
      dataKey: key,
      cacheDir,
      env: { MCII_UPSTREAM_TOKEN: 'env_tok_abcdef123456', MCII_UPSTREAM_ORIGIN: 'https://upstream.example', MCII_SYNC_INTERVAL_HOURS: '6' },
      syncFn: async () => {
        await gate;
        return {
          syncedAt: '2026-12-21T07:00:00.000Z',
          changedSourceFiles: [],
          userConfigsPath: '',
          catalogComplete: true,
          summary: { sourcesTotal: 12, sourcesFailed: 0 }
        };
      },
      importFn: async () => ({ importedCount: 0, reconciledDisabled: 0, reconciledRestored: 0 }),
      fetchImpl: async () => {
        notified++;
        return new Response(JSON.stringify({ errcode: 0, errmsg: 'ok' }), { status: 200 });
      },
      logger: { log() {}, warn() {} }
    });

    await svc.startScheduler();
    const st = await svc.getStatus();
    assert.equal(st.config.enabled, true);
    assert.equal(st.config.hasToken, true);
    assert.equal(st.runtime.lastSyncedAt, '2026-12-21T06:00:00.000Z');
    assert.ok(st.runtime.nextRunAt);

    // 启用企微 webhook
    await svc.updateConfig({
      wecom: { enabled: true, notifyOn: 'always', mode: 'webhook', webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=hook1234' }
    });

    const first = await svc.triggerRun({ force: false });
    assert.equal(first.status, 202);
    assert.equal(first.payload.runtime.running, true);

    // 运行中再次触发 -> 409
    await assert.rejects(() => svc.triggerRun({ force: false }), { status: 409 });

    releaseRun();
    await svc.waitForIdle();
    const after = await svc.getStatus();
    assert.equal(after.runtime.running, false);
    assert.equal(after.runtime.lastStatus, 'ok');
    assert.equal(after.runtime.lastNotifyStatus, 'sent');
    assert.equal(notified, 1);
    assert.equal(after.history.length, 1);
    assert.equal(after.history[0].trigger, 'manual');

    // 清除 Token 后触发 -> 422
    await svc.updateConfig({ enabled: false, clearToken: true });
    await assert.rejects(() => svc.triggerRun({ force: false }), { status: 422 });

    // stopScheduler() 清理定时器
    svc.stopScheduler();
    const stoppedStatus = await svc.getStatus();
    assert.equal(stoppedStatus.runtime.nextRunAt, null);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('review regressions: failure backoff, dataKey enforcement, DB error propagation, unwritable cache lock release, inactive scheduler, and incomplete catalog', async () => {
  const key = randomBytes(32);

  // 1) 未配置 dataKey 时禁止明文保存任何凭据，且 loadAll 不将 env token 明文写库
  const dbNoKey = createMemoryDb();
  const dirNoKey = makeTempDir();
  try {
    const svcNoKey = createUpstreamSyncService({
      db: dbNoKey,
      dataKey: null,
      cacheDir: dirNoKey,
      env: { MCII_UPSTREAM_TOKEN: 'plain_env_token_should_not_persist' },
      logger: { log() {}, warn() {} }
    });
    await svcNoKey.getStatus();
    assert.equal(dbNoKey.settings.has('upstream_sync'), false);
    await assert.rejects(
      () => svcNoKey.updateConfig({ upstreamToken: 'new_secret_token' }),
      { status: 503 }
    );
    await assert.rejects(
      () => svcNoKey.updateConfig({ enabled: false, clearToken: true, wecom: { webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc12345' } }),
      { status: 503 }
    );
  } finally {
    rmSync(dirNoKey, { recursive: true, force: true });
  }

  // 2) DB 读取报错必须向上抛出，绝不吞错并覆盖原有配置
  let failDbRead = true;
  const dbFlaky = {
    settings: new Map([['upstream_sync', { enabled: true, upstreamOrigin: 'https://keep.example', intervalHours: 6 }]]),
    async query(sql, params = []) {
      if (sql.includes('SELECT value FROM app_settings')) {
        if (failDbRead) throw new Error('connection reset');
        const val = this.settings.get(params[0]);
        return val ? { rows: [{ value: val }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO app_settings')) {
        this.settings.set(params[0], JSON.parse(params[1]));
      }
      return { rows: [], rowCount: 1 };
    }
  };
  const dirFlaky = makeTempDir();
  try {
    const svcFlaky = createUpstreamSyncService({
      db: dbFlaky,
      dataKey: key,
      cacheDir: dirFlaky,
      env: { MCII_UPSTREAM_TOKEN: 'should_not_overwrite' },
      logger: { log() {}, warn() {} }
    });
    await assert.rejects(() => svcFlaky.getStatus(), /connection reset/);
    assert.equal(dbFlaky.settings.get('upstream_sync').upstreamOrigin, 'https://keep.example');
    failDbRead = false;
    const recovered = await svcFlaky.getStatus();
    assert.equal(recovered.config.upstreamOrigin, 'https://keep.example');
  } finally {
    rmSync(dirFlaky, { recursive: true, force: true });
  }

  // 3) 未调用 startScheduler() 时，updateConfig/executeRun 不启动定时器；
  //    catalogComplete=false 判 partial_failure；失败后按完整周期计算 nextRunAt
  const dbSched = createMemoryDb();
  const dirSched = makeTempDir();
  try {
    const svcInactive = createUpstreamSyncService({
      db: dbSched,
      dataKey: key,
      cacheDir: dirSched,
      env: {},
      syncFn: async () => ({
        syncedAt: '2026-12-21T08:00:00.000Z',
        changedSourceFiles: [],
        userConfigsPath: '',
        activeCatalogPath: '',
        catalogComplete: false,
        summary: { sourcesTotal: 50, sourcesFailed: 0 }
      }),
      importFn: async () => { throw new Error('should not import'); },
      logger: { log() {}, warn() {} }
    });
    const afterSave = await svcInactive.updateConfig({
      enabled: true,
      upstreamOrigin: 'https://source.example',
      upstreamToken: 'tok_sched_test_123',
      intervalHours: 2
    });
    assert.equal(afterSave.runtime.nextRunAt, null);

    await svcInactive.triggerRun({ force: false });
    await svcInactive.waitForIdle();
    const afterIncomplete = await svcInactive.getStatus();
    assert.equal(afterIncomplete.runtime.lastStatus, 'partial_failure');
    assert.equal(afterIncomplete.runtime.nextRunAt, null);

    // 启动调度器后模拟很久以前成功过 + 刚刚失败，nextRunAt 应基于 lastAttemptAt + 2h 而非 60 秒后
    const oldSuccess = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    dbSched.settings.set('upstream_sync_state', {
      runtime: { lastSyncedAt: oldSuccess, lastAttemptAt: oldSuccess, lastStatus: 'ok' },
      history: []
    });
    const svcRetry = createUpstreamSyncService({
      db: dbSched,
      dataKey: key,
      cacheDir: dirSched,
      env: {},
      syncFn: async () => { throw new Error('upstream timeout'); },
      logger: { log() {}, warn() {} }
    });
    await svcRetry.startScheduler();
    const beforeFail = Date.now();
    await svcRetry.triggerRun({ force: false });
    await svcRetry.waitForIdle();
    const afterFail = await svcRetry.getStatus();
    assert.equal(afterFail.runtime.lastStatus, 'error');
    const nextMs = Date.parse(afterFail.runtime.nextRunAt);
    assert.ok(nextMs - beforeFail > 1.5 * 3600 * 1000, `expected nextRunAt ~2h later, got ${(nextMs - beforeFail) / 60000}m`);
    svcRetry.stopScheduler();
  } finally {
    rmSync(dirSched, { recursive: true, force: true });
  }

  // 4) 缓存目录不可写（指向普通文件）时，必须仍释放 running 锁并写入失败历史
  const tmpParent = makeTempDir();
  const blockerFile = join(tmpParent, 'not-a-dir');
  writeFileSync(blockerFile, 'readonly-blocker', 'utf8');
  const dbDisk = createMemoryDb();
  try {
    const svcDisk = createUpstreamSyncService({
      db: dbDisk,
      dataKey: key,
      cacheDir: blockerFile,
      env: { MCII_UPSTREAM_TOKEN: 'tok_disk_fail_1234' },
      syncFn: async () => { throw new Error('EEXIST'); },
      logger: { log() {}, warn() {} }
    });
    await svcDisk.triggerRun({ force: false });
    await svcDisk.waitForIdle();
    const st = await svcDisk.getStatus();
    assert.equal(st.runtime.running, false);
    assert.equal(st.history.length, 1);
    assert.equal(st.history[0].status, 'error');
    svcDisk.stopScheduler();
  } finally {
    rmSync(tmpParent, { recursive: true, force: true });
  }
});
