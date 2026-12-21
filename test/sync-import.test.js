import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { parse } from 'yaml';
import { PURPOSES, unsealBuffer, unsealText } from '../src/crypto.js';
import { fingerprint } from '../src/nodes.js';
import {
  buildExportArtifacts,
  buildSyncSummary,
  detectCatalogMetaDrift,
  fetchAllCatalogPages,
  mergeAvailabilityScores,
  parseRetryAfterMs,
  writeSnapshotStreaming
} from '../scripts/sync-official-nodes.mjs';
import {
  buildSourceRecord,
  buildSummarySubscription,
  buildUserSubscriptionRecord,
  computeFallbackRankScore,
  deterministicUuid,
  extractValidCountries,
  maskToken,
  MAX_SUMMARY_NODES,
  MAX_SUMMARY_SOURCES,
  normalizeProviderUsername,
  normalizeUserProfile,
  reconcileActiveCatalog,
  upsertSourceRecord
} from '../scripts/import-snapshot.mjs';
import {
  classifySyncError,
  computePendingImports,
  hashUserConfigsContent,
  readImportedVersions,
  readSyncState,
  runDaemonOnce,
  sanitizeErrorMessage
} from '../scripts/sync-daemon.mjs';
import {
  buildRemoteImportCommand,
  buildRemoteTokenUpdateCommand
} from '../scripts/push-sync-remote.mjs';

const sampleNodeA = {
  name: 'JP Node 1',
  type: 'ss',
  server: 'jp1.example',
  port: 443,
  cipher: 'aes-128-gcm',
  password: 'fixture-password-a'
};

const sampleNodeB = {
  name: 'US Node 1',
  type: 'vless',
  server: 'us1.example',
  port: 443,
  uuid: '5fac9665-9db4-46dd-953a-d72fb7bedf6c',
  tls: true,
  network: 'ws',
  'ws-opts': { path: '/ws', headers: { Host: 'us1.example' } }
};

test('buildExportArtifacts deduplicates nodes, computes sanitized summary stats, and renders Clash & V2Ray', () => {
  const fpA = fingerprint(sampleNodeA);
  const fpB = fingerprint(sampleNodeB);
  const sources = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      title: 'Source 1',
      isPrivate: false,
      isMine: false,
      syncStatus: 'synced',
      exitRegions: {
        [fpA]: { country: 'JP', quality: { qualityScore: 88 } }
      },
      nodes: [{ id: fpA, config: sampleNodeA }, { id: fpB, config: sampleNodeB }]
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Source 2 (dup)',
      isPrivate: true,
      isMine: true,
      syncStatus: 'synced',
      exitRegions: {
        [fpB]: { country: 'US' }
      },
      nodes: [{ id: fpA, config: { ...sampleNodeA, name: 'JP Node Renamed' } }, { id: fpB, config: sampleNodeB }]
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      title: 'Source 3 (full)',
      isPrivate: false,
      isMine: false,
      syncStatus: 'skipped_full',
      syncNote: 'max_users_reached',
      nodes: []
    }
  ];

  const exp = buildExportArtifacts(sources);
  assert.equal(exp.stats.nodesTotal, 4);
  assert.equal(exp.stats.nodesUnique, 2);
  assert.equal(exp.stats.nodesWithExitCountry, 2);
  assert.equal(exp.stats.nodesWithIpQuality, 1);
  assert.deepEqual(exp.stats.countries, { JP: 1, US: 1 });
  assert.deepEqual(exp.stats.protocols, { ss: 1, vless: 1 });

  const clashDoc = parse(exp.clashYaml);
  assert.equal(clashDoc.proxies.length, 2);
  assert.ok(clashDoc['proxy-groups'].some(g => g.name.includes('日本组')));
  assert.ok(clashDoc['proxy-groups'].some(g => g.name.includes('美国组')));

  const v2rayLines = Buffer.from(exp.v2rayBody.toString('utf8'), 'base64').toString('utf8').trim().split('\n');
  assert.equal(v2rayLines.length, 2);
  assert.ok(v2rayLines[0].startsWith('ss://'));
  assert.ok(v2rayLines[1].startsWith('vless://'));

  const summary = buildSyncSummary({
    origin: 'https://proxy.mcii.cc',
    syncedAt: '2026-12-21T00:00:00.000Z',
    sources,
    exportResult: exp,
    ruleProfilesCount: 1,
    subscriptionsCount: 2
  });
  assert.equal(summary.sourcesTotal, 3);
  assert.equal(summary.sourcesSynced, 2);
  assert.equal(summary.sourcesSkippedFull, 1);
  assert.equal(summary.sourcesPrivate, 1);
  assert.equal(summary.sourcesMine, 1);
  const serializedSummary = JSON.stringify(summary);
  assert.ok(!serializedSummary.includes('fixture-password-a'));
  assert.ok(!serializedSummary.includes('5fac9665-9db4-46dd-953a-d72fb7bedf6c'));
  assert.ok(!serializedSummary.includes('jp1.example'));
});

test('buildSourceRecord seals body & url with MCII_DATA_KEY and satisfies schema CHECK constraints', async () => {
  const key = randomBytes(32);
  const fpA = fingerprint(sampleNodeA);
  const fpB = fingerprint(sampleNodeB);

  const listRec = await buildSourceRecord({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    title: '他人来源',
    kind: 'list',
    upstreamUrl: null,
    version: 3,
    enabled: true,
    isPrivate: false,
    detailsComplete: true,
    syncStatus: 'synced',
    providerNodes: {
      [fpA]: { outcome: 'pass', delay: 120, exitCountry: 'JP' },
      stale_fp: { outcome: 'fail' }
    },
    exitRegions: {
      [fpA]: { country: 'JP', quality: { qualityScore: 90 } },
      [fpB]: { country: 'XX' }
    },
    nodes: [{ id: fpA, config: sampleNodeA }, { id: fpB, config: sampleNodeB }]
  }, { targetKey: key, ownerId: 42 });

  assert.equal(listRec.kind, 'list');
  assert.equal(listRec.upstream_url, null);
  assert.equal(listRec.provider_country, 'CN');
  assert.equal(listRec.node_count, 2);
  assert.equal(listRec.provider_passed, 1);
  assert.equal(listRec.provider_total, 2);
  assert.deepEqual(listRec.exit_countries, ['JP']);
  assert.ok(!('stale_fp' in listRec.provider_nodes));
  assert.equal(listRec.nodeReports.length, 1);
  assert.equal(listRec.nodeReports[0].delay, 120);

  const decryptedList = JSON.parse(gunzipSync(unsealBuffer(key, PURPOSES.sourceBody, listRec.body)).toString('utf8'));
  assert.equal(decryptedList.length, 2);
  assert.equal(decryptedList[0].id, fpA);

  const urlRec = await buildSourceRecord({
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    title: '我的订阅源',
    kind: 'url',
    upstreamUrl: 'https://sub.example/feed',
    version: 1,
    syncStatus: 'synced',
    nodes: [{ id: fpA, config: sampleNodeA }]
  }, { targetKey: key, ownerId: 1 });

  assert.equal(urlRec.kind, 'url');
  assert.ok(urlRec.upstream_url.startsWith('enc1:'));
  assert.equal(unsealText(key, PURPOSES.sourceUrl, urlRec.upstream_url), 'https://sub.example/feed');
});

test('buildSummarySubscription enforces Top 30 sources / 2000 nodes cap and skips oversized sources', async () => {
  const sources = [];
  // 1 个超大源（2500 节点，高分）必须跳过
  sources.push({
    id: '00000000-0000-4000-8000-000000000000',
    title: 'Giant',
    owner_id: 1,
    version: 1,
    node_count: 2500,
    rank_score: 9999,
    provider_passed: 500,
    enabled: true,
    is_private: false
  });
  // 40 个普通源（每个 100 节点）
  for (let i = 1; i <= 40; i++) {
    const hex = String(i).padStart(12, '0');
    sources.push({
      id: `11111111-1111-4111-8111-${hex}`,
      title: `S${i}`,
      owner_id: i,
      version: 1,
      node_count: 100,
      rank_score: 9000 - i * 10,
      provider_passed: 100 - i,
      enabled: true,
      is_private: i === 2 // 含 1 个私密源须排除
    });
  }

  const sub = await buildSummarySubscription(sources, { ownerId: 1 });
  assert.ok(sub);
  assert.equal(sub.id, deterministicUuid('mcii-sync-summary-sub:1'));
  assert.ok(sub.source_ids.length <= MAX_SUMMARY_SOURCES);
  assert.ok(sub.total_nodes <= MAX_SUMMARY_NODES);
  assert.equal(sub.total_nodes, 2000);
  assert.equal(sub.source_ids.length, 20);
  assert.ok(!sub.source_ids.includes('00000000-0000-4000-8000-000000000000'));
  assert.ok(!sub.source_ids.includes('11111111-1111-4111-8111-000000000002'));
  assert.ok(sub.selected_sources.every(s => s.follow === true));
  assert.ok(/^[a-f0-9]{64}$/.test(sub.token));

  // 小源数量超过 30 时也必须卡在 30 个
  const tinySources = Array.from({ length: 45 }, (_, idx) => ({
    id: `22222222-2222-4222-8222-${String(idx + 1).padStart(12, '0')}`,
    title: `T${idx + 1}`,
    owner_id: 2,
    version: 1,
    node_count: 10,
    rank_score: 5000 - idx,
    provider_passed: 10,
    enabled: true,
    is_private: false
  }));
  const tinySub = await buildSummarySubscription(tinySources, { ownerId: 1 });
  assert.equal(tinySub.source_ids.length, MAX_SUMMARY_SOURCES);
  assert.equal(tinySub.total_nodes, 300);

  assert.equal(normalizeProviderUsername(123, '中文昵称'), 'sync_p_123');
  assert.ok(/^sync_p_[a-f0-9]{12}$/.test(normalizeProviderUsername(null, '未知提供者')));
  assert.deepEqual(extractValidCountries({ a: { country: 'jp' }, b: { country: 'XX' }, c: { country: 'US' } }), ['JP', 'US']);
  assert.equal(maskToken('abcdef1234567890'), 'abcdef12...');
  assert.equal(parseRetryAfterMs('3', 1000), 3000);
});

test('buildSourceRecord clears max_users by default and preserves when opted in', async () => {
  const key = randomBytes(32);
  const fpA = fingerprint(sampleNodeA);
  const baseSrc = {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    title: 'Limited Source',
    kind: 'list',
    version: 1,
    maxUsers: 5,
    syncStatus: 'synced',
    nodes: [{ id: fpA, config: sampleNodeA }]
  };
  const defRec = await buildSourceRecord(baseSrc, { targetKey: key, ownerId: 1 });
  assert.equal(defRec.max_users, null);
  const keptRec = await buildSourceRecord(baseSrc, { targetKey: key, ownerId: 1, preserveMaxUsers: true });
  assert.equal(keptRec.max_users, 5);
});

test('normalizeUserProfile and buildUserSubscriptionRecord map rule profile IDs and valid sources', async () => {
  const prof = normalizeUserProfile({
    id: '92',
    name: '自定义规则',
    routingEnabled: false,
    dnsEnabled: false,
    dnsServers: [],
    rules: ['MATCH,MCII节点共享'],
    groups: [{ name: 'MCII节点共享', type: 'select', includeAll: true, countryGroups: false, groups: [], countries: [], interval: 300, tolerance: 50 }]
  });
  assert.ok(prof);
  assert.equal(prof.sourceProfileId, '92');

  const fpA = fingerprint(sampleNodeA);
  const sid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const available = new Map([[sid, { id: sid, title: 'S', owner_id: 2, version: 3 }]]);
  const sub = await buildUserSubscriptionRecord({
    id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    title: '我的自动订阅',
    profileId: '92',
    selection: {
      sources: [{
        id: sid,
        follow: false,
        nodes: [{ id: fpA, name: 'JP1', protocol: 'ss', status: 'available' }, { id: 'bad', status: 'pruned' }]
      }]
    }
  }, { ownerId: 1, availableSourcesById: available, profileIdMap: new Map([['92', 7]]) });

  assert.ok(sub);
  assert.equal(sub.profile_id, 7);
  assert.deepEqual(sub.source_ids, [sid]);
  assert.equal(sub.selected_sources[0].nodes.length, 1);
  assert.equal(sub.selected_sources[0].nodes[0].id, fpA);
});

test('sync-daemon handles 401/429 errors without crashing and redacts secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcii-daemon-test-'));
  try {
    const authErr = Object.assign(new Error('HTTP 401 with Bearer secret123456'), { status: 401 });
    assert.equal(classifySyncError(authErr), 'auth_expired');
    assert.ok(!sanitizeErrorMessage(authErr).includes('secret123456'));

    const res401 = await runDaemonOnce({
      token: 'a'.repeat(64),
      cacheDir: dir,
      syncFn: async () => { throw authErr; },
      importFn: async () => { throw new Error('should not import'); },
      logger: { log() {}, warn() {} }
    });
    assert.equal(res401.ok, false);
    assert.equal(res401.errorType, 'auth_expired');
    assert.equal(readSyncState(dir).lastStatus, 'auth_expired');

    const rateErr = Object.assign(new Error('HTTP 429 too many requests'), { status: 429 });
    const res429 = await runDaemonOnce({
      token: 'a'.repeat(64),
      cacheDir: dir,
      syncFn: async () => { throw rateErr; },
      logger: { log() {}, warn() {} }
    });
    assert.equal(res429.ok, false);
    assert.equal(res429.errorType, 'rate_limited');
    assert.equal(readSyncState(dir).lastStatus, 'rate_limited');

    const resOk = await runDaemonOnce({
      token: 'a'.repeat(64),
      cacheDir: dir,
      syncFn: async () => ({
        syncedAt: '2026-12-21T07:00:00.000Z',
        changedSourceFiles: [],
        userConfigsPath: join(dir, 'user-configs.json'),
        summary: { sourcesTotal: 10 }
      }),
      importFn: async () => { throw new Error('no changes should skip import'); },
      logger: { log() {}, warn() {} }
    });
    assert.equal(resOk.ok, true);
    assert.equal(resOk.changedCount, 0);
    assert.equal(readSyncState(dir).lastStatus, 'ok');
    assert.ok(readFileSync(join(dir, 'sync-state.json'), 'utf8').includes('"lastTotalSources": 10'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildExportArtifacts handles unpaired UTF-16 surrogates in node names safely', () => {
  const truncatedEmojiNode = { ...sampleNodeB, name: 'EmojiNode' + '\uD83C' };
  const fp = fingerprint(truncatedEmojiNode);
  const exp = buildExportArtifacts([{
    id: '44444444-4444-4444-8444-444444444444',
    title: 'Surrogate Test',
    isPrivate: false,
    isMine: false,
    syncStatus: 'synced',
    exitRegions: {},
    nodes: [{ id: fp, config: truncatedEmojiNode }]
  }]);
  assert.equal(exp.stats.nodesUnique, 1);
  const decoded = Buffer.from(exp.v2rayBody.toString('utf8'), 'base64').toString('utf8').trim();
  assert.ok(decoded.startsWith('vless://'));
});

test('review regressions: push commands, real availability score, meta drift, partial details, and daemon pending diff', async () => {
  // 1) push-sync-remote: token 更新命令单行无换行，导入命令无裸分号
  const tokCmd = buildRemoteTokenUpdateCommand('/opt/mcii-node-hub');
  assert.ok(!tokCmd.includes('\n'));
  assert.ok(tokCmd.includes('base64.b64decode'));
  const impCmd = buildRemoteImportCommand('/opt/mcii-node-hub', { changedCount: 3, hasActiveCatalog: true, catalogComplete: true });
  assert.ok(!impCmd.includes(';'));
  assert.ok(impCmd.includes('set -e &&'));
  assert.ok(impCmd.includes('--sources-list'));
  assert.ok(impCmd.includes('--reconcile-catalog'));

  // 2) mergeAvailabilityScores + detectCatalogMetaDrift
  const sid = '11111111-1111-4111-8111-111111111111';
  const map = new Map([[sid, { id: sid, title: 'Old', provider: 'P1', enabled: true, is_private: false, max_users: null, provider_passed: 50, provider_total: 100, score: 0 }]]);
  assert.equal(mergeAvailabilityScores(map, [{ id: sid, score: 7420 }]), 1);
  const card = map.get(sid);
  assert.equal(card.score, 7420);
  assert.equal(card.hasRealScore, true);
  assert.equal(detectCatalogMetaDrift({ title: 'Old', provider: 'P1', enabled: true, isPrivate: false, maxUsers: null, providerPassed: 50, providerTotal: 100, rankScore: 0 }, card), true);
  assert.equal(detectCatalogMetaDrift({ title: 'Old', provider: 'P1', enabled: true, isPrivate: false, maxUsers: null, providerPassed: 50, providerTotal: 100, rankScore: 7420 }, card), false);

  // 3) 非完整详情（detailsComplete=false）保留目录 providerPassed，不被首屏 50 节点样本覆盖，且 score=0 时回退公式评分
  const key = randomBytes(32);
  const fpA = fingerprint(sampleNodeA);
  const fpB = fingerprint(sampleNodeB);
  const partialRec = await buildSourceRecord({
    id: '55555555-5555-4555-8555-555555555555',
    title: 'Big Source',
    kind: 'list',
    version: 2,
    detailsComplete: false,
    providerPassed: 2,
    providerTotal: 2,
    rankScore: 0,
    providerNodes: { [fpA]: { outcome: 'fail' } },
    syncStatus: 'synced',
    nodes: [{ id: fpA, config: sampleNodeA }, { id: fpB, config: sampleNodeB }]
  }, { targetKey: key, ownerId: 2 });
  assert.equal(partialRec.provider_passed, 2);
  assert.equal(partialRec.rank_score, computeFallbackRankScore({ passed: 2, total: 2, nodeCount: 2, avgDelay: null }));
  assert.ok(partialRec.rank_score > 0);

  // 4) sync-daemon: 区分下载落盘与入库成功 + 独立检测 user-configs.json 变更 + partial_failure
  const dir = mkdtempSync(join(tmpdir(), 'mcii-daemon-reg-'));
  try {
    mkdirSync(join(dir, 'sources'), { recursive: true });
    const srcFile = join(dir, 'sources', `${sid}-v1.json`);
    writeFileSync(srcFile, JSON.stringify({ id: sid, version: 1, title: 'S1' }), 'utf8');
    writeFileSync(join(dir, 'user-configs.json'), JSON.stringify({ ruleProfiles: [{ id: '1' }] }), 'utf8');

    // 模拟 DB 临时失败：不得推进 imported-versions.json
    const failRes = await runDaemonOnce({
      token: 'b'.repeat(64),
      cacheDir: dir,
      syncFn: async () => ({ syncedAt: '2026-12-21T08:00:00Z', changedSourceFiles: [], userConfigsPath: join(dir, 'user-configs.json'), summary: { sourcesTotal: 1, sourcesFailed: 0 } }),
      importFn: async () => { throw new Error('db down'); },
      logger: { log() {}, warn() {} }
    });
    assert.equal(failRes.ok, false);
    assert.deepEqual(readImportedVersions(dir).sources, {});

    // 下一轮即使 changedSourceFiles 为空，仍能自动补导未入库来源与 user-configs.json
    let capturedArgs = null;
    const retryRes = await runDaemonOnce({
      token: 'b'.repeat(64),
      cacheDir: dir,
      syncFn: async () => ({ syncedAt: '2026-12-21T08:05:00Z', changedSourceFiles: [], userConfigsPath: join(dir, 'user-configs.json'), summary: { sourcesTotal: 1, sourcesFailed: 0 } }),
      importFn: async args => { capturedArgs = args; return { importedCount: 1 }; },
      logger: { log() {}, warn() {} }
    });
    assert.equal(retryRes.ok, true);
    assert.equal(capturedArgs.sourceFiles.length, 1);
    assert.ok(capturedArgs.userConfigsPath.endsWith('user-configs.json'));

    // 仅修改 user-configs.json，来源不变 -> 仍触发导入
    writeFileSync(join(dir, 'user-configs.json'), JSON.stringify({ ruleProfiles: [{ id: '1' }, { id: '2' }] }), 'utf8');
    const pendingUc = computePendingImports(dir, readImportedVersions(dir));
    assert.equal(pendingUc.pendingFiles.length, 0);
    assert.equal(pendingUc.userConfigsChanged, true);

    // 来源级失败 -> partial_failure
    const partialRes = await runDaemonOnce({
      token: 'b'.repeat(64),
      cacheDir: dir,
      syncFn: async () => ({ syncedAt: '2026-12-21T08:10:00Z', changedSourceFiles: [], userConfigsPath: join(dir, 'user-configs.json'), summary: { sourcesTotal: 5, sourcesFailed: 2 } }),
      importFn: async () => ({ importedCount: 0 }),
      logger: { log() {}, warn() {} }
    });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.status, 'partial_failure');
    assert.equal(readSyncState(dir).lastStatus, 'partial_failure');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incremental review regressions: catalog completeness, bidirectional escaped reconcile, syncedAt-invariant hash, and stale report guard', async () => {
  // 1) fetchAllCatalogPages: 游标循环或数量少于 totalReported 时 complete=false
  const incompleteLoop = await fetchAllCatalogPages({
    async getJson() {
      return { data: { total: 3, items: [{ id: '11111111-1111-4111-8111-111111111111' }], next: 'cur1' } };
    }
  }, { mine: '0' });
  assert.equal(incompleteLoop.complete, false);

  const completeAll = await fetchAllCatalogPages({
    async getJson(url) {
      if (!url.includes('after=')) {
        return { data: { total: 2, items: [{ id: '11111111-1111-4111-8111-111111111111' }], next: 'cur1' } };
      }
      return { data: { total: 2, items: [{ id: '22222222-2222-4222-8222-222222222222' }], next: null } };
    }
  }, { mine: '0' });
  assert.equal(completeAll.complete, true);

  // 2) reconcileActiveCatalog: 严格转义 sync\_p\_% + !oauth，且支持恢复重新上架来源
  const sqlCalls = [];
  const mockClient = {
    async query(sql, params) {
      sqlCalls.push({ sql, params });
      return { rowCount: 1 };
    }
  };
  const recRes = await reconcileActiveCatalog(mockClient, {
    catalogComplete: true,
    activeIds: ['11111111-1111-4111-8111-111111111111'],
    enabledIds: ['11111111-1111-4111-8111-111111111111']
  });
  assert.equal(recRes.disabled, 1);
  assert.equal(recRes.restored, 1);
  assert.equal(sqlCalls.length, 2);
  assert.ok(sqlCalls[0].sql.includes("LIKE 'sync\\_p\\_%' ESCAPE '\\'"));
  assert.ok(sqlCalls[0].sql.includes("a.password_hash = '!oauth'"));
  assert.ok(sqlCalls[1].sql.includes('s.enabled = false'));
  assert.ok(sqlCalls[1].sql.includes('s.takedown_at IS NULL'));

  // 3) hashUserConfigsContent: syncedAt 变化不影响哈希
  const dir = mkdtempSync(join(tmpdir(), 'mcii-uc-hash-'));
  try {
    const ucPath = join(dir, 'user-configs.json');
    writeFileSync(ucPath, JSON.stringify({ syncedAt: '2026-12-21T08:00:00Z', account: { id: 1 }, ruleProfiles: [{ id: '92' }], subscriptions: [] }), 'utf8');
    const h1 = hashUserConfigsContent(ucPath);
    writeFileSync(ucPath, JSON.stringify({ syncedAt: '2026-12-21T14:00:00Z', account: { id: 1 }, ruleProfiles: [{ id: '92' }], subscriptions: [] }), 'utf8');
    const h2 = hashUserConfigsContent(ucPath);
    assert.equal(h1, h2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4) upsertSourceRecord: 旧快照被版本条件拒绝（rowCount=0）时跳过写入 node_reports
  const key = randomBytes(32);
  const fpA = fingerprint(sampleNodeA);
  const rec = await buildSourceRecord({
    id: '66666666-6666-4666-8666-666666666666',
    title: 'Old Snapshot',
    kind: 'list',
    version: 1,
    providerNodes: { [fpA]: { outcome: 'pass', delay: 80 } },
    syncStatus: 'synced',
    nodes: [{ id: fpA, config: sampleNodeA }]
  }, { targetKey: key, ownerId: 2 });
  assert.equal(rec.nodeReports.length, 1);

  const staleQueries = [];
  const skippedCount = await upsertSourceRecord({
    async query(sql) {
      staleQueries.push(sql);
      return { rowCount: 0 };
    }
  }, rec, 2);
  assert.equal(skippedCount, 0);
  assert.equal(staleQueries.length, 1);

  // 5) takedown_at 防重开 & userConfigs 完整性标志保留
  const importSrcText = readFileSync(new URL('../scripts/import-snapshot.mjs', import.meta.url), 'utf8');
  assert.ok(staleQueries[0].includes('WHEN sources.takedown_at IS NOT NULL THEN false ELSE excluded.enabled END'));
  assert.ok(importSrcText.includes('ruleProfilesComplete: parsed?.ruleProfilesComplete !== false'));
  assert.ok(importSrcText.includes('subscriptionsComplete: parsed?.subscriptionsComplete !== false'));
  assert.ok(importSrcText.includes('ruleProfilesComplete: snapshot?.ruleProfilesComplete !== false'));
  assert.ok(importSrcText.includes('subscriptionsComplete: snapshot?.subscriptionsComplete !== false'));

  // 6) writeSnapshotStreaming 保留 ruleProfilesComplete / subscriptionsComplete
  const snapDir = mkdtempSync(join(tmpdir(), 'mcii-snap-test-'));
  try {
    const snapPath = join(snapDir, 'snapshot.json');
    writeSnapshotStreaming(snapPath, {
      schemaVersion: 1,
      origin: 'https://source.example',
      syncedAt: '2026-12-21T08:00:00Z',
      account: { id: 1 },
      ruleProfilesComplete: false,
      subscriptionsComplete: true,
      ruleProfiles: [],
      subscriptions: []
    }, []);
    const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
    assert.equal(snap.ruleProfilesComplete, false);
    assert.equal(snap.subscriptionsComplete, true);
  } finally {
    rmSync(snapDir, { recursive: true, force: true });
  }
});
