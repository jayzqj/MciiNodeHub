import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveSyncToken, syncOfficialNodes } from './sync-official-nodes.mjs';

const DEFAULT_OUT_DIR = resolve(fileURLToPath(new URL('../../sync-data', import.meta.url)));
const DEFAULT_REMOTE_DIR = '/opt/mcii-node-hub';

function parseCliArgs(argv) {
  const opts = {
    sshHost: process.env.MCII_SSH_HOST || '',
    remoteDir: process.env.MCII_REMOTE_DIR || DEFAULT_REMOTE_DIR,
    outDir: process.env.MCII_SYNC_OUT_DIR || DEFAULT_OUT_DIR,
    detailsMode: 'first',
    withBundle: false,
    updateRemoteToken: false,
    skipPull: false,
    dryRun: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--with-bundle') opts.withBundle = true;
    else if (arg === '--update-remote-token') opts.updateRemoteToken = true;
    else if (arg === '--skip-pull') opts.skipPull = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--ssh-host' && argv[i + 1]) opts.sshHost = argv[++i];
    else if (arg.startsWith('--ssh-host=')) opts.sshHost = arg.slice('--ssh-host='.length);
    else if (arg === '--remote-dir' && argv[i + 1]) opts.remoteDir = argv[++i];
    else if (arg.startsWith('--remote-dir=')) opts.remoteDir = arg.slice('--remote-dir='.length);
    else if (arg === '--out-dir' && argv[i + 1]) opts.outDir = resolve(argv[++i]);
    else if (arg.startsWith('--out-dir=')) opts.outDir = resolve(arg.slice('--out-dir='.length));
    else if (arg === '--details-mode' && argv[i + 1]) opts.detailsMode = argv[++i];
    else if (arg.startsWith('--details-mode=')) opts.detailsMode = arg.slice('--details-mode='.length);
  }
  return opts;
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function buildRemoteTokenUpdateCommand(remoteDir) {
  const remotePy = [
    'import os, sys, pathlib',
    'tok = sys.stdin.read().strip()',
    'assert tok, "empty token"',
    `p = pathlib.Path(${JSON.stringify(remoteDir)}) / ".env.prod"`,
    'lines = p.read_text(encoding="utf-8").splitlines() if p.exists() else []',
    'out = [l for l in lines if not l.startswith("MCII_UPSTREAM_TOKEN=")]',
    'out.append("MCII_UPSTREAM_TOKEN=" + tok)',
    'p.write_text("\\n".join(out) + "\\n", encoding="utf-8")',
    'os.chmod(p, 0o600)',
    'print("Token updated safely")'
  ].join('\n');
  const b64 = Buffer.from(remotePy, 'utf8').toString('base64');
  return `python3 -c "import base64; exec(base64.b64decode('${b64}').decode('utf-8'))"`;
}

export function buildRemoteImportCommand(remoteDir, { changedCount, hasActiveCatalog, catalogComplete }) {
  const qDir = shellQuote(remoteDir);
  const reconcileArg = hasActiveCatalog && catalogComplete
    ? ' --reconcile-catalog /app/data/sync-cache/active-catalog.json'
    : '';
  return [
    'set -e',
    `tar -xzf ${qDir}/sync-cache/delta-sync.tar.gz -C ${qDir}/sync-cache/`,
    `rm -f ${qDir}/sync-cache/delta-sync.tar.gz`,
    `cd ${qDir}`,
    `docker compose exec -T mcii-hub node scripts/import-snapshot.mjs --sources-list /app/data/sync-cache/delta-sources-list.txt --user-configs /app/data/sync-cache/user-configs.json${reconcileArg}`,
    `node_ts=$(date -u +%Y-%m-%dT%H:%M:%SZ)`,
    `printf '{"lastSyncedAt":"%s","lastAttemptAt":"%s","lastStatus":"ok","lastChangedCount":%d,"lastError":null}\\n' "$node_ts" "$node_ts" ${Math.max(0, Number(changedCount) || 0)} > ${qDir}/sync-cache/sync-state.json`,
    `rm -f ${qDir}/sync-cache/delta-sources-list.txt`
  ].join(' && ');
}

function runCmd(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    stdio: opts.stdio || 'inherit',
    input: opts.input,
    encoding: opts.encoding
  });
}

function collectChangedSources(sourcesDir, sinceMs) {
  if (!existsSync(sourcesDir)) return [];
  const files = [];
  for (const name of readdirSync(sourcesDir)) {
    if (!/^[a-f0-9-]+-v\d+\.json$/i.test(name)) continue;
    const full = join(sourcesDir, name);
    const st = statSync(full);
    if (st.mtimeMs > sinceMs) files.push(name);
  }
  return files;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.sshHost) {
    throw new Error('请通过 --ssh-host <user@host> 或环境变量 MCII_SSH_HOST 指定目标服务器');
  }
  const sourcesDir = join(opts.outDir, 'sources');
  const markerPath = join(opts.outDir, '.last-push-at');
  const lastPushMs = existsSync(markerPath) ? Number(Date.parse(readFileSync(markerPath, 'utf8').trim())) || 0 : 0;

  let changedNames = [];
  let catalogComplete = false;
  if (!opts.skipPull) {
    const syncRes = await syncOfficialNodes({
      outDir: opts.outDir,
      detailsMode: opts.detailsMode,
      bundleExport: opts.withBundle
    });
    changedNames = (syncRes.changedSourceFiles || []).map(p => p.split(/[\\/]/).pop());
    catalogComplete = Boolean(syncRes.catalogComplete);
  }
  const mtimeChanged = collectChangedSources(sourcesDir, lastPushMs);
  const filesToPack = [...new Set([...changedNames, ...mtimeChanged])].filter(f => /^[a-f0-9-]+-v\d+\.json$/i.test(f));
  const userConfigsPath = join(opts.outDir, 'user-configs.json');
  const hasUserConfigs = existsSync(userConfigsPath);
  const activeCatalogPath = join(opts.outDir, 'active-catalog.json');
  const hasActiveCatalog = existsSync(activeCatalogPath);
  if (opts.skipPull && hasActiveCatalog) {
    try {
      catalogComplete = Boolean(JSON.parse(readFileSync(activeCatalogPath, 'utf8'))?.catalogComplete);
    } catch {}
  }

  console.log(`[PUSH] 待上传变更来源: ${filesToPack.length} 个，user-configs.json: ${hasUserConfigs ? '有' : '无'}，active-catalog: ${catalogComplete ? '完整' : '跳过对账'}`);

  if (opts.updateRemoteToken) {
    const token = await resolveSyncToken();
    if (opts.dryRun) {
      console.log(`[DRY-RUN] 将通过 stdin 安全更新远端 ${opts.remoteDir}/.env.prod 的 MCII_UPSTREAM_TOKEN（提示：请在 /admin → 源站同步 保存以立即生效）`);
    } else {
      runCmd('ssh', [opts.sshHost, buildRemoteTokenUpdateCommand(opts.remoteDir)], {
        input: token + '\n',
        stdio: ['pipe', 'inherit', 'inherit']
      });
      console.log('[PUSH] 远端 .env.prod 的 MCII_UPSTREAM_TOKEN 已更新（现已统一由 mcii-hub /admin 调度；若库内已配置请直接在后台保存新 Token）');
    }
  }

  if (!filesToPack.length && !hasUserConfigs && !catalogComplete) {
    console.log('[PUSH] 无需上传数据文件');
    return;
  }

  if (opts.dryRun) {
    console.log(`[DRY-RUN] 将打包并上传至 ${opts.sshHost}:${opts.remoteDir}/sync-cache/`);
    return;
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'mcii-push-'));
  const tarPath = join(stageDir, 'delta-sync.tar.gz');
  try {
    // 增量清单写入本机 sync-data 临时打包后随 tar 上传，确保远端仅导入本批变更
    const deltaListLocal = join(opts.outDir, 'delta-sources-list.txt');
    writeFileSync(
      deltaListLocal,
      filesToPack.map(f => `/app/data/sync-cache/sources/${f}`).join('\n') + (filesToPack.length ? '\n' : ''),
      'utf8'
    );
    const fileListPath = join(stageDir, 'files.txt');
    const relEntries = [...filesToPack.map(f => `sources/${f}`), 'delta-sources-list.txt'];
    if (hasUserConfigs) relEntries.push('user-configs.json');
    if (hasActiveCatalog) relEntries.push('active-catalog.json');
    writeFileSync(fileListPath, relEntries.join('\n') + '\n', 'utf8');

    try {
      runCmd('tar', ['-czf', tarPath, '-C', opts.outDir, '-T', fileListPath]);
    } finally {
      rmSync(deltaListLocal, { force: true });
    }
    runCmd('ssh', [opts.sshHost, `mkdir -p ${shellQuote(opts.remoteDir + '/sync-cache/sources')}`]);
    runCmd('scp', [tarPath, `${opts.sshHost}:${opts.remoteDir}/sync-cache/delta-sync.tar.gz`]);
    runCmd('ssh', [
      opts.sshHost,
      buildRemoteImportCommand(opts.remoteDir, {
        changedCount: filesToPack.length,
        hasActiveCatalog,
        catalogComplete
      })
    ]);
    writeFileSync(markerPath, new Date().toISOString() + '\n', 'utf8');
    console.log('[PUSH] 增量推送并导入完成');
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && (
  import.meta.url === pathToFileURL(process.argv[1]).href ||
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
);
if (isMain) {
  runCli().catch(err => {
    console.error('[PUSH] 失败:', err?.message || err);
    process.exit(1);
  });
}
