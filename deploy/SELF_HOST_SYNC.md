# 官方站节点同步与企业微信通知运维

## 1. 服务端内置定时同步（推荐，统一单调度器）

自建服务 `mcii-hub` 已内置源站定时增量同步调度器与企业微信通知（群机器人 Webhook / 自建应用），直接在后台 **`/admin` →「源站同步」** 可视化配置、启停、手动触发及测试通知。

- **单调度器原则**：部署时**不再运行独立的常驻 `mcii-sync` 容器**，避免双进程并发拉取或与后台开关冲突。
- **凭据安全**：`upstreamToken`、企业微信 `webhookUrl` 与 `secret` 均使用 `MCII_DATA_KEY`（`AES-256-GCM`）加密落盘于 `app_settings`（未配置 `MCII_DATA_KEY` 时拒绝明文保存）。
- **缓存隔离**：默认同步缓存目录为 `data/sync-cache`（容器内建议通过 `MCII_SYNC_CACHE_DIR=/app/data/sync-cache` 挂载持久化卷），已加入 `.gitignore` 与 `.dockerignore`。
- **环境变量平滑初始化**（仅在数据库尚无 `upstream_sync` 配置时生效）：
  - `MCII_UPSTREAM_ORIGIN=https://example.com`
  - `MCII_UPSTREAM_TOKEN=<Bearer Token>`
  - `MCII_SYNC_INTERVAL_HOURS=6`
  - `MCII_SYNC_CACHE_DIR=/app/data/sync-cache`

## 2. 本机按需一键增量推云（可选方式 A）

本机只读解密桌面端会话文件，增量拉取后仅打包变更来源上传至服务器并触发 `mcii-hub` 增量导入：

```bash
node scripts/push-sync-remote.mjs --ssh-host root@<your-server>
```

常用参数：

- `--update-remote-token`：通过 SSH stdin 将本机最新有效 Token 安全更新至远端 `.env.prod`（不回显明文；若后台已保存库内配置，请在 `/admin` 同步更新）。
- `--with-bundle`：同时生成本机 `snapshot.json`、`all-nodes-clash.yaml` 与 `all-nodes-v2ray.txt`。
- `--details-mode <all|first|none>`：默认 `first`。
- `--skip-pull`：跳过拉取，仅推送本机已有变更。
- `--dry-run`：仅检查待上传文件数量，不执行上传。

## 3. 命令行单次执行（可选）

仅在需要离线排查或手动批处理时使用（不要与 `mcii-hub` 内置调度器同时常驻）：

```bash
node scripts/sync-daemon.mjs --once
```

手动导入脚本：

```bash
node scripts/import-snapshot.mjs --sources-dir /app/data/sync-cache/sources --user-configs /app/data/sync-cache/user-configs.json --ensure-schema
```

关键特性：

- **分批事务**：默认每 `25` 个来源提交一次事务（`--batch-size`），降低对共享 PostgreSQL 的锁与 WAL 压力。
- **优选汇总订阅**：自动按真实可用度评分挑选 `≤ 30` 个公开来源且累计 `≤ 2000` 个节点维护 `默认高分优选汇总`（不超组合上限、不爆内存）；全部公开来源保留在目录表供自由组合。
- **管理员强下架保护**：`takedown_at IS NOT NULL` 的来源不会被后续同步重新上架。
- **个人配置完整性保护**：读取并保留 `ruleProfilesComplete` / `subscriptionsComplete`，拉取不全时不覆盖已有规则或订阅。
- **默认置空 `max_users`**：避免自建私有服被官方人数锁误拦（如需保留传 `--preserve-max-users`）。
