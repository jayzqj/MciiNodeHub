use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::{watch, Mutex, Semaphore};
use url::{Host, Url};

use crate::api::{
    api_json, api_request_checked, default_origin_url, is_default_origin, is_drive_or_fs_root,
    is_same_dir_path, normalize_api_origin, origin_hash12, restore_mirror_admin_session,
    restore_session_for, sanitize_nodes_cache_dir, save_mirror_admin_session, update_settings,
    AppState, MirrorSyncConfig,
};
use crate::engine::{canonicalize_ip, now_ms, IpQuality, ProgressEvent, TestResult};
use crate::nodes::NormalizedNode;

const SYNC_CONCURRENCY: usize = 6;
const MAX_CATALOG_PAGES: usize = 400;
const RESULTS_GET_CAP: usize = 5000;
const RESULTS_FLUSH_BATCH: usize = 500;
const RESULTS_FLUSH_INTERVAL: Duration = Duration::from_secs(4);
static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredIpQuality {
    pub network: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality_score: Option<u8>,
}

impl From<&IpQuality> for StoredIpQuality {
    fn from(value: &IpQuality) -> Self {
        Self {
            network: value.network.to_string(),
            quality_score: value.quality_score,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredTestResult {
    pub id: String,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip_quality: Option<StoredIpQuality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tested_at: Option<u64>,
}

impl From<&TestResult> for StoredTestResult {
    fn from(value: &TestResult) -> Self {
        Self {
            id: value.id.clone(),
            outcome: value.outcome.clone(),
            delay: value.delay,
            exit_ip: value.exit_ip.as_deref().and_then(canonical_exit_ip),
            exit_country: value
                .exit_country
                .as_deref()
                .map(|c| c.trim().to_ascii_uppercase())
                .filter(|c| c.len() == 2 && !matches!(c.as_str(), "XX" | "ZZ")),
            ip_quality: value.ip_quality.as_ref().map(StoredIpQuality::from),
            tested_at: value.tested_at.or_else(|| Some(now_ms())),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalTestView {
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_ip: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ip_quality: Option<StoredIpQuality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tested_at: Option<u64>,
}

impl From<&StoredTestResult> for LocalTestView {
    fn from(value: &StoredTestResult) -> Self {
        Self {
            outcome: value.outcome.clone(),
            delay: value.delay,
            exit_ip: value.exit_ip.clone(),
            exit_country: value.exit_country.clone(),
            ip_quality: value.ip_quality.clone(),
            tested_at: value.tested_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogExitMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<StoredIpQuality>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMeta {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub version: i64,
    pub provider: String,
    pub provider_id: String,
    pub is_mine: bool,
    pub is_private: bool,
    pub shared_with_me: bool,
    pub max_users: Option<i64>,
    pub active_users: i64,
    pub is_full: bool,
    pub rank_score: i64,
    pub fetched_at: Option<String>,
    pub node_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedCatalogFile {
    sources: Vec<SourceMeta>,
    favorite_provider_ids: Vec<String>,
    last_synced_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CachedNodeEntry {
    pub id: String,
    pub config: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedSourceFile {
    id: String,
    version: i64,
    fetched_at: Option<String>,
    nodes: Vec<CachedNodeEntry>,
    #[serde(default)]
    exit_regions: HashMap<String, CatalogExitMeta>,
}

#[derive(Debug, Clone)]
pub struct IndexedRow {
    pub row_key: String,
    pub node_id: String,
    pub source_id: String,
    pub name: String,
    pub name_lower: String,
    pub protocol: String,
    pub server: String,
    pub server_lower: String,
    pub port: i64,
    pub catalog_country: Option<String>,
    pub catalog_quality: Option<StoredIpQuality>,
}

impl IndexedRow {
    fn effective_country<'a>(&'a self, local: Option<&'a StoredTestResult>) -> Option<&'a str> {
        local
            .and_then(|r| r.exit_country.as_deref())
            .or(self.catalog_country.as_deref())
    }
}

#[derive(Debug, Clone, Default)]
pub struct AllNodesIndex {
    pub origin_hash: String,
    pub user_id: String,
    pub last_synced_at: Option<String>,
    pub favorite_provider_ids: HashSet<String>,
    pub sources: HashMap<String, SourceMeta>,
    pub node_configs: HashMap<String, Arc<Value>>,
    pub rows: Vec<IndexedRow>,
    pub row_index: HashMap<String, usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct AllNodesQuery {
    pub countries: Vec<String>,
    pub provider: String,
    pub favorites: bool,
    pub exclusive: bool,
    pub protocol: String,
    pub q: String,
    pub preliminary_dedup: Option<bool>,
    pub exit_ip_dedup: bool,
    pub exit_ip_keep: String,
    pub status_filter: String,
    pub sort: String,
    pub page: usize,
    pub page_size: usize,
}

impl AllNodesQuery {
    fn normalized_preliminary(&self) -> bool {
        self.preliminary_dedup.unwrap_or(true)
    }

    fn normalized_exit_ip_keep(&self) -> usize {
        match self.exit_ip_keep.as_str() {
            "2" => 2,
            "3" => 3,
            "all" => usize::MAX,
            _ => 1,
        }
    }

    fn normalized_status_filter(&self) -> &str {
        match self.status_filter.as_str() {
            "hide_failed" | "only_available" | "only_untested" => self.status_filter.as_str(),
            _ => "all",
        }
    }

    fn normalized_sort(&self) -> &str {
        match self.sort.as_str() {
            "quality_desc" | "source_rank" | "name_asc" => self.sort.as_str(),
            _ => "delay_asc",
        }
    }

    fn normalized_page(&self) -> usize {
        self.page.max(1)
    }

    fn normalized_page_size(&self) -> usize {
        let raw = if self.page_size == 0 { 50 } else { self.page_size };
        raw.clamp(10, 200)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodesStats {
    pub total_count: usize,
    pub available_count: usize,
    pub unavailable_count: usize,
    pub untested_count: usize,
    pub preliminary_dedup_removed: usize,
    pub exit_ip_dedup_removed: usize,
    pub unique_exit_ips_count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct CountryCount {
    pub code: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodeItem {
    pub row_key: String,
    pub node_id: String,
    pub source_id: String,
    pub source_title: String,
    pub source_version: i64,
    pub provider: String,
    pub provider_id: String,
    pub is_private: bool,
    pub shared_with_me: bool,
    pub is_full: bool,
    pub name: String,
    pub protocol: String,
    pub server: String,
    pub port: i64,
    pub config: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_quality: Option<StoredIpQuality>,
    pub duplicate_source_count: usize,
    pub same_exit_ip_count: usize,
    pub same_exit_ip_kept_count: usize,
    pub local: Option<LocalTestView>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodesQueryResponse {
    pub has_cache: bool,
    pub syncing: bool,
    pub last_synced_at: Option<String>,
    pub sources_count: usize,
    pub stats: AllNodesStats,
    pub filtered_count: usize,
    pub page: usize,
    pub page_size: usize,
    pub total_pages: usize,
    pub protocols: Vec<String>,
    pub countries: Vec<CountryCount>,
    pub items: Vec<AllNodeItem>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodesSyncSummary {
    pub sources_total: usize,
    pub sources_available: usize,
    pub cached_hits: usize,
    pub pulled: usize,
    pub skipped_full: usize,
    pub failed: usize,
    pub raw_nodes_count: usize,
    pub unique_nodes_count: usize,
    pub last_synced_at: String,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodesSyncProgress {
    pub phase: &'static str,
    pub completed: usize,
    pub total: usize,
    pub cached_hits: usize,
    pub pulled: usize,
    pub skipped_full: usize,
    pub failed: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickAvailableResponse {
    pub row_keys: Vec<String>,
    pub count: usize,
    pub skipped_full_count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedNode {
    pub id: String,
    pub name: String,
    pub protocol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub country: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_ip: Option<String>,
    pub config: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSource {
    pub id: String,
    pub title: String,
    pub provider: String,
    pub provider_id: String,
    pub version: i64,
    pub kind: String,
    pub fetched_at: Option<String>,
    pub nodes: Vec<ResolvedNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveRowsResponse {
    pub sources: Vec<ResolvedSource>,
    pub total_nodes: usize,
    pub skipped_full: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodesTestResponse {
    pub results: Vec<TestResult>,
    pub tested_unique_nodes: usize,
    pub cancelled: bool,
}

struct ResultsStore {
    origin_hash: String,
    user_id: String,
    map: HashMap<String, StoredTestResult>,
    dirty_since_flush: usize,
    last_flush: Instant,
}

impl ResultsStore {
    fn new() -> Self {
        Self {
            origin_hash: String::new(),
            user_id: String::new(),
            map: HashMap::new(),
            dirty_since_flush: 0,
            last_flush: Instant::now(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct AllNodesContextSnapshot {
    pub gen: u64,
    pub origin_hash: String,
    pub user_id: String,
    pub root: PathBuf,
}

pub struct AllNodesManager {
    index: Mutex<Option<Arc<AllNodesIndex>>>,
    results: Mutex<ResultsStore>,
    results_flush_lock: Mutex<()>,
    storage_migrate_lock: tokio::sync::RwLock<()>,
    migrating: std::sync::atomic::AtomicBool,
    sync_cancel: Mutex<Option<watch::Sender<bool>>>,
    active_user: Mutex<Option<(String, String)>>, // (origin_hash, user_id)
    context_gen: AtomicU64,
}

struct MigrateFlagGuard<'a>(&'a std::sync::atomic::AtomicBool);

impl Drop for MigrateFlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl AllNodesManager {
    pub fn new() -> Self {
        Self {
            index: Mutex::new(None),
            results: Mutex::new(ResultsStore::new()),
            results_flush_lock: Mutex::new(()),
            storage_migrate_lock: tokio::sync::RwLock::new(()),
            migrating: std::sync::atomic::AtomicBool::new(false),
            sync_cancel: Mutex::new(None),
            active_user: Mutex::new(None),
            context_gen: AtomicU64::new(1),
        }
    }

    fn enter_non_migrating(&self) -> Result<tokio::sync::RwLockReadGuard<'_, ()>, String> {
        if self.migrating.load(Ordering::SeqCst) {
            return Err("正在迁移节点保存位置，请稍候重试".to_string());
        }
        let guard = self
            .storage_migrate_lock
            .try_read()
            .map_err(|_| "正在迁移节点保存位置，请稍候重试".to_string())?;
        if self.migrating.load(Ordering::SeqCst) {
            return Err("正在迁移节点保存位置，请稍候重试".to_string());
        }
        Ok(guard)
    }

    pub async fn reset_context(&self) {
        self.context_gen.fetch_add(1, Ordering::SeqCst);
        self.cancel_sync().await;
        *self.index.lock().await = None;
        *self.active_user.lock().await = None;
        let mut store = self.results.lock().await;
        store.origin_hash.clear();
        store.user_id.clear();
        store.map.clear();
        store.dirty_since_flush = 0;
    }

    pub async fn cancel_sync(&self) -> bool {
        if let Some(tx) = self.sync_cancel.lock().await.as_ref() {
            tx.send_replace(true);
            true
        } else {
            false
        }
    }

    pub async fn wait_sync_idle(&self) -> Result<(), String> {
        self.cancel_sync().await;
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.sync_cancel.lock().await.is_some() {
            if Instant::now() >= deadline {
                return Err("等待在途节点同步停止超时，请稍后再切换保存位置".to_string());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(())
    }

    async fn flush_dirty_into_base_holding_lock(&self, base_dir: &Path) -> Result<(), String> {
        let (target_path, snapshot) = {
            let store = self.results.lock().await;
            if store.dirty_since_flush == 0 || store.origin_hash.is_empty() || store.user_id.is_empty() {
                return Ok(());
            }
            let root = Self::cache_root(base_dir, &store.origin_hash);
            let path = Self::results_path(&root, &store.user_id);
            let map = store.map.clone();
            (path, map)
        };
        tokio::task::spawn_blocking(move || write_results_file(&target_path, &snapshot))
            .await
            .map_err(|e| format!("迁移前刷盘失败: {e}"))??;
        let mut store = self.results.lock().await;
        store.dirty_since_flush = 0;
        store.last_flush = Instant::now();
        Ok(())
    }

    async fn clear_memory_context_holding_flush_lock(&self) {
        *self.index.lock().await = None;
        *self.active_user.lock().await = None;
        let mut store = self.results.lock().await;
        store.origin_hash.clear();
        store.user_id.clear();
        store.map.clear();
        store.dirty_since_flush = 0;
    }

    async fn is_syncing(&self) -> bool {
        self.sync_cancel.lock().await.is_some()
    }

    fn default_base_dir(data_dir: &Path) -> PathBuf {
        data_dir.join("all-nodes-cache")
    }

    async fn effective_base_dir(state: &AppState) -> (PathBuf, PathBuf, bool) {
        let default_dir = Self::default_base_dir(&state.data_dir);
        let custom_opt = state.settings.lock().await.nodes_cache_dir.clone();
        if let Some(clean) = sanitize_nodes_cache_dir(custom_opt.as_deref()) {
            let custom_path = PathBuf::from(&clean);
            if !is_same_dir_path(&custom_path, &default_dir) {
                return (custom_path, default_dir, true);
            }
        }
        (default_dir.clone(), default_dir, false)
    }

    fn cache_root(base_dir: &Path, origin_hash: &str) -> PathBuf {
        base_dir.join(origin_hash)
    }

    fn sources_dir(root: &Path, user_id: &str) -> PathBuf {
        root.join(format!("user-{}", safe_file_token(user_id)))
            .join("sources")
    }

    fn catalog_path(root: &Path, user_id: &str) -> PathBuf {
        root.join(format!("catalog-user-{}.json", safe_file_token(user_id)))
    }

    fn results_path(root: &Path, user_id: &str) -> PathBuf {
        root.join(format!("test-results-user-{}.json", safe_file_token(user_id)))
    }

    async fn ensure_user_context(&self, state: &AppState) -> Result<(String, String, PathBuf), String> {
        let gen_before = self.context_gen.load(Ordering::SeqCst);
        let origin = {
            let session_guard = state.session.lock().await;
            if session_guard.is_none() {
                return Err("请先登录".to_string());
            }
            state.effective_origin()
        };
        let (base_dir, _, _) = Self::effective_base_dir(state).await;
        let ohash = origin_hash12(&origin);
        if let Some((cached_ohash, cached_uid)) = self.active_user.lock().await.clone() {
            if cached_ohash == ohash && self.context_gen.load(Ordering::SeqCst) == gen_before {
                let root = Self::cache_root(&base_dir, &ohash);
                return Ok((ohash, cached_uid, root));
            }
        }
        let me = api_json(state, Method::GET, "/api/me", None).await?;
        let user_id = value_id_to_string(me.get("id"))
            .ok_or_else(|| "无法获取当前账号 ID".to_string())?;
        let root = Self::cache_root(&base_dir, &ohash);
        {
            let mut active = self.active_user.lock().await;
            if self.context_gen.load(Ordering::SeqCst) != gen_before {
                return Err("登录上下文已切换，请重试".to_string());
            }
            *active = Some((ohash.clone(), user_id.clone()));
        }
        Ok((ohash, user_id, root))
    }

    async fn ensure_results_loaded(&self, root: &Path, origin_hash: &str, user_id: &str) {
        let gen_before = self.context_gen.load(Ordering::SeqCst);
        {
            let store = self.results.lock().await;
            if store.origin_hash == origin_hash && store.user_id == user_id {
                return;
            }
        }
        let path = Self::results_path(root, user_id);
        let map = tokio::task::spawn_blocking(move || read_results_file(&path))
            .await
            .unwrap_or_default();
        let mut store = self.results.lock().await;
        if self.context_gen.load(Ordering::SeqCst) != gen_before {
            return;
        }
        if store.origin_hash == origin_hash && store.user_id == user_id {
            return;
        }
        store.origin_hash = origin_hash.to_string();
        store.user_id = user_id.to_string();
        store.map = map;
        store.dirty_since_flush = 0;
        store.last_flush = Instant::now();
    }

    async fn ensure_index_loaded(
        &self,
        root: &Path,
        origin_hash: &str,
        user_id: &str,
    ) -> Option<Arc<AllNodesIndex>> {
        let gen_before = self.context_gen.load(Ordering::SeqCst);
        {
            let guard = self.index.lock().await;
            if let Some(idx) = guard.as_ref() {
                if idx.origin_hash == origin_hash && idx.user_id == user_id {
                    return Some(Arc::clone(idx));
                }
            }
        }
        let root_buf = root.to_path_buf();
        let ohash = origin_hash.to_string();
        let uid = user_id.to_string();
        let loaded = tokio::task::spawn_blocking(move || {
            load_index_from_disk(&root_buf, &ohash, &uid)
        })
        .await
        .ok()
        .flatten();
        if let Some(idx) = loaded {
            let arc = Arc::new(idx);
            let mut guard = self.index.lock().await;
            if self.context_gen.load(Ordering::SeqCst) == gen_before {
                *guard = Some(Arc::clone(&arc));
            }
            Some(arc)
        } else {
            None
        }
    }

    pub async fn capture_context(&self, state: &AppState) -> Result<AllNodesContextSnapshot, String> {
        let gen_before = self.context_gen.load(Ordering::SeqCst);
        let (ohash, uid, root) = self.ensure_user_context(state).await?;
        let gen_after = self.context_gen.load(Ordering::SeqCst);
        if gen_before != gen_after {
            return Err("登录上下文已切换，请重试".to_string());
        }
        self.ensure_results_loaded(&root, &ohash, &uid).await;
        Ok(AllNodesContextSnapshot {
            gen: gen_after,
            origin_hash: ohash,
            user_id: uid,
            root,
        })
    }

    pub async fn record_results_for_ctx(
        &self,
        ctx: &AllNodesContextSnapshot,
        incoming: &[TestResult],
        force_flush: bool,
    ) -> Result<(), String> {
        if incoming.is_empty() && !force_flush {
            return Ok(());
        }
        if self.context_gen.load(Ordering::SeqCst) != ctx.gen {
            return Ok(());
        }

        {
            let mut store = self.results.lock().await;
            if self.context_gen.load(Ordering::SeqCst) != ctx.gen
                || store.origin_hash != ctx.origin_hash
                || store.user_id != ctx.user_id
            {
                return Ok(());
            }
            for item in incoming {
                if item.id.is_empty() {
                    continue;
                }
                let next = StoredTestResult::from(item);
                merge_stored_result(&mut store.map, next);
                store.dirty_since_flush += 1;
            }
        }

        if force_flush {
            let _flush_guard = self.results_flush_lock.lock().await;
            let (flushed_dirty, snapshot_to_write) = {
                let store = self.results.lock().await;
                if self.context_gen.load(Ordering::SeqCst) != ctx.gen
                    || store.origin_hash != ctx.origin_hash
                    || store.user_id != ctx.user_id
                    || store.dirty_since_flush == 0
                {
                    (0, None)
                } else {
                    (store.dirty_since_flush, Some(store.map.clone()))
                }
            };
            if let Some(map) = snapshot_to_write {
                let path = Self::results_path(&ctx.root, &ctx.user_id);
                let write_res = tokio::task::spawn_blocking(move || write_results_file(&path, &map))
                    .await
                    .map_err(|e| format!("保存测速结果失败: {e}"))?;
                write_res?;
                let mut store = self.results.lock().await;
                if store.origin_hash == ctx.origin_hash && store.user_id == ctx.user_id {
                    store.dirty_since_flush = store.dirty_since_flush.saturating_sub(flushed_dirty);
                    store.last_flush = Instant::now();
                }
            }
            return Ok(());
        }

        let Ok(_flush_guard) = self.results_flush_lock.try_lock() else {
            return Ok(());
        };
        let (flushed_dirty, snapshot_to_write) = {
            let store = self.results.lock().await;
            if self.context_gen.load(Ordering::SeqCst) == ctx.gen
                && store.origin_hash == ctx.origin_hash
                && store.user_id == ctx.user_id
                && store.dirty_since_flush >= RESULTS_FLUSH_BATCH
                && store.last_flush.elapsed() >= RESULTS_FLUSH_INTERVAL
            {
                (store.dirty_since_flush, Some(store.map.clone()))
            } else {
                (0, None)
            }
        };
        if let Some(map) = snapshot_to_write {
            let path = Self::results_path(&ctx.root, &ctx.user_id);
            if matches!(
                tokio::task::spawn_blocking(move || write_results_file(&path, &map)).await,
                Ok(Ok(()))
            ) {
                let mut store = self.results.lock().await;
                if store.origin_hash == ctx.origin_hash && store.user_id == ctx.user_id {
                    store.dirty_since_flush = store.dirty_since_flush.saturating_sub(flushed_dirty);
                    store.last_flush = Instant::now();
                }
            }
        }
        Ok(())
    }

    pub async fn sync_incoming_results(
        &self,
        state: &AppState,
        entries: Vec<StoredTestResult>,
    ) -> Result<usize, String> {
        let _mig_guard = self.enter_non_migrating()?;
        let ctx = self.capture_context(state).await?;
        let _flush_guard = self.results_flush_lock.lock().await;
        let (count, flushed_dirty, to_write) = {
            let mut store = self.results.lock().await;
            if self.context_gen.load(Ordering::SeqCst) != ctx.gen
                || store.origin_hash != ctx.origin_hash
                || store.user_id != ctx.user_id
            {
                return Err("登录上下文已切换，请重试".to_string());
            }
            let mut merged = 0usize;
            for mut entry in entries {
                if entry.id.is_empty() || !matches!(entry.outcome.as_str(), "pass" | "fail" | "timeout") {
                    continue;
                }
                entry.exit_ip = entry.exit_ip.as_deref().and_then(canonical_exit_ip);
                entry.exit_country = entry
                    .exit_country
                    .as_deref()
                    .map(|c| c.trim().to_ascii_uppercase())
                    .filter(|c| c.len() == 2 && !matches!(c.as_str(), "XX" | "ZZ"));
                merge_stored_result(&mut store.map, entry);
                merged += 1;
            }
            store.dirty_since_flush += merged;
            let snapshot = if store.dirty_since_flush > 0 {
                Some(store.map.clone())
            } else {
                None
            };
            (merged, store.dirty_since_flush, snapshot)
        };
        if let Some(map) = to_write {
            let path = Self::results_path(&ctx.root, &ctx.user_id);
            tokio::task::spawn_blocking(move || write_results_file(&path, &map))
                .await
                .map_err(|e| format!("保存测速缓存失败: {e}"))??;
            let mut store = self.results.lock().await;
            if store.origin_hash == ctx.origin_hash && store.user_id == ctx.user_id {
                store.dirty_since_flush = store.dirty_since_flush.saturating_sub(flushed_dirty);
                store.last_flush = Instant::now();
            }
        }
        Ok(count)
    }

    pub async fn get_results(
        &self,
        state: &AppState,
        node_ids: Option<Vec<String>>,
    ) -> Result<HashMap<String, LocalTestView>, String> {
        let (ohash, uid, root) = self.ensure_user_context(state).await?;
        self.ensure_results_loaded(&root, &ohash, &uid).await;
        let store = self.results.lock().await;
        let mut out = HashMap::new();
        if let Some(ids) = node_ids {
            for id in ids {
                if let Some(item) = store.map.get(&id) {
                    out.insert(id, LocalTestView::from(item));
                }
            }
        } else {
            let mut items: Vec<&StoredTestResult> = store.map.values().collect();
            items.sort_by_key(|item| Reverse(item.tested_at.unwrap_or(0)));
            for item in items.into_iter().take(RESULTS_GET_CAP) {
                out.insert(item.id.clone(), LocalTestView::from(item));
            }
        }
        Ok(out)
    }

    pub async fn get_stored_map_for_ids(
        &self,
        state: &AppState,
        node_ids: &[String],
    ) -> Result<HashMap<String, StoredTestResult>, String> {
        let (ohash, uid, root) = self.ensure_user_context(state).await?;
        self.ensure_results_loaded(&root, &ohash, &uid).await;
        let store = self.results.lock().await;
        let mut out = HashMap::new();
        for id in node_ids {
            if let Some(item) = store.map.get(id) {
                out.insert(id.clone(), item.clone());
            }
        }
        Ok(out)
    }

    pub async fn clear_results(&self, state: &AppState) -> Result<(), String> {
        let _mig_guard = self.enter_non_migrating()?;
        let ctx = self.capture_context(state).await?;
        let _flush_guard = self.results_flush_lock.lock().await;
        let path = Self::results_path(&ctx.root, &ctx.user_id);
        {
            let mut store = self.results.lock().await;
            if self.context_gen.load(Ordering::SeqCst) != ctx.gen
                || store.origin_hash != ctx.origin_hash
                || store.user_id != ctx.user_id
            {
                return Err("登录上下文已切换，请重试".to_string());
            }
            store.map.clear();
            store.dirty_since_flush = 0;
            store.last_flush = Instant::now();
        }
        let _ = tokio::fs::remove_file(path).await;
        Ok(())
    }

    pub async fn sync(
        &self,
        app: &AppHandle,
        state: &AppState,
        force: bool,
    ) -> Result<AllNodesSyncSummary, String> {
        let _mig_guard = self.enter_non_migrating()?;
        let ctx = self.capture_context(state).await?;
        let sources_dir = Self::sources_dir(&ctx.root, &ctx.user_id);
        tokio::fs::create_dir_all(&sources_dir)
            .await
            .map_err(|e| format!("创建节点缓存目录失败: {e}"))?;

        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let mut guard = self.sync_cancel.lock().await;
            if guard.is_some() {
                return Err("全量节点同步正在进行中".to_string());
            }
            *guard = Some(cancel_tx);
        }

        let res = self
            .run_sync(
                app,
                state,
                ctx.gen,
                &ctx.origin_hash,
                &ctx.user_id,
                &ctx.root,
                &sources_dir,
                force,
                cancel_rx,
            )
            .await;
        *self.sync_cancel.lock().await = None;
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_sync(
        &self,
        app: &AppHandle,
        state: &AppState,
        sync_gen: u64,
        ohash: &str,
        uid: &str,
        root: &Path,
        sources_dir: &Path,
        force: bool,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<AllNodesSyncSummary, String> {
        let emit_progress = |phase, completed, total, cached_hits, pulled, skipped_full, failed| {
            let _ = app.emit(
                "mcii:all-nodes-sync-progress",
                AllNodesSyncProgress {
                    phase,
                    completed,
                    total,
                    cached_hits,
                    pulled,
                    skipped_full,
                    failed,
                },
            );
        };

        emit_progress("catalog", 0, 0, 0, 0, 0, 0);

        let fav_ids = fetch_favorite_provider_ids(state).await.unwrap_or_default();
        let (public_items, public_complete) =
            fetch_catalog_all(state, false, uid, &cancel_rx).await?;
        let (mine_items, mine_complete) = if *cancel_rx.borrow() {
            (Vec::new(), false)
        } else {
            fetch_catalog_all(state, true, uid, &cancel_rx).await?
        };
        let avail_scores = if *cancel_rx.borrow() {
            HashMap::new()
        } else {
            fetch_availability_scores(state, &cancel_rx).await
        };

        let mut merged: BTreeMap<String, SourceMeta> = BTreeMap::new();
        for item in public_items.into_iter().chain(mine_items.into_iter()) {
            merged
                .entry(item.id.clone())
                .and_modify(|existing| {
                    if item.is_mine {
                        existing.is_mine = true;
                        existing.is_full = false;
                    }
                    if item.version > existing.version {
                        *existing = item.clone();
                    }
                })
                .or_insert(item);
        }
        apply_availability_scores(&mut merged, &avail_scores);

        let sources_list: Vec<SourceMeta> = merged.into_values().collect();
        let total = sources_list.len();
        emit_progress("sources", 0, total, 0, 0, 0, 0);

        let sem = Arc::new(Semaphore::new(SYNC_CONCURRENCY));
        let mut join_set = tokio::task::JoinSet::new();

        for meta in sources_list.clone() {
            let permit = sem.clone();
            let state = state.clone();
            let sdir = sources_dir.to_path_buf();
            let cancel = cancel_rx.clone();
            join_set.spawn(async move {
                if *cancel.borrow() {
                    return SourcePullOutcome::Cancelled;
                }
                let Ok(_guard) = permit.acquire_owned().await else {
                    return SourcePullOutcome::Cancelled;
                };
                if *cancel.borrow() {
                    return SourcePullOutcome::Cancelled;
                }
                let file_path = sdir.join(format!("{}.json", safe_file_token(&meta.id)));
                let existing = read_cached_source_meta(&file_path);
                if !force {
                    if let Some((ver, _)) = existing.as_ref() {
                        if *ver == meta.version {
                            return SourcePullOutcome::CacheHit;
                        }
                    }
                }
                let prev_exits = existing.map(|(_, exits)| exits).unwrap_or_default();
                match fetch_source_nodes_with_retry(&state, &meta.id, &cancel).await {
                    FetchNodesResult::Ok { nodes, fetched_at } => {
                        let valid_ids: HashSet<&str> =
                            nodes.iter().map(|n| n.id.as_str()).collect();
                        let exit_regions: HashMap<String, CatalogExitMeta> = prev_exits
                            .into_iter()
                            .filter(|(k, _)| valid_ids.contains(k.as_str()))
                            .collect();
                        let payload = CachedSourceFile {
                            id: meta.id.clone(),
                            version: meta.version,
                            fetched_at: fetched_at.or_else(|| meta.fetched_at.clone()),
                            nodes,
                            exit_regions,
                        };
                        let write_res =
                            tokio::task::spawn_blocking(move || write_json_atomic(&file_path, &payload))
                                .await;
                        match write_res {
                            Ok(Ok(())) => SourcePullOutcome::Pulled,
                            _ => SourcePullOutcome::Failed,
                        }
                    }
                    FetchNodesResult::Full => SourcePullOutcome::SkippedFull,
                    FetchNodesResult::Cancelled => SourcePullOutcome::Cancelled,
                    FetchNodesResult::Failed => SourcePullOutcome::Failed,
                }
            });
        }

        let mut completed = 0usize;
        let mut cached_hits = 0usize;
        let mut pulled = 0usize;
        let mut skipped_full = 0usize;
        let mut failed = 0usize;
        let mut cancelled = *cancel_rx.borrow();

        while let Some(res) = join_set.join_next().await {
            if *cancel_rx.borrow() {
                cancelled = true;
            }
            match res {
                Ok(SourcePullOutcome::CacheHit) => {
                    completed += 1;
                    cached_hits += 1;
                }
                Ok(SourcePullOutcome::Pulled) => {
                    completed += 1;
                    pulled += 1;
                }
                Ok(SourcePullOutcome::SkippedFull) => {
                    completed += 1;
                    skipped_full += 1;
                }
                Ok(SourcePullOutcome::Failed) => {
                    completed += 1;
                    failed += 1;
                }
                Ok(SourcePullOutcome::Cancelled) | Err(_) => {
                    cancelled = true;
                }
            }
            if completed == total || completed % 4 == 0 || pulled > 0 && completed % 2 == 0 {
                emit_progress(
                    "sources",
                    completed,
                    total,
                    cached_hits,
                    pulled,
                    skipped_full,
                    failed,
                );
            }
        }

        if self.context_gen.load(Ordering::SeqCst) != sync_gen {
            cancelled = true;
        }
        let last_synced_at = iso_now_utc();
        let catalog_complete = public_complete && mine_complete;

        let active_idx: Arc<AllNodesIndex> = if !cancelled && catalog_complete {
            let cat_file = CachedCatalogFile {
                sources: sources_list.clone(),
                favorite_provider_ids: fav_ids.iter().cloned().collect(),
                last_synced_at: last_synced_at.clone(),
            };
            let cat_path = Self::catalog_path(root, uid);
            let _ = tokio::task::spawn_blocking(move || write_json_atomic(&cat_path, &cat_file))
                .await;

            let root_buf = root.to_path_buf();
            let ohash_str = ohash.to_string();
            let uid_str = uid.to_string();
            let idx = tokio::task::spawn_blocking(move || {
                build_index_from_sources(
                    &root_buf,
                    &ohash_str,
                    &uid_str,
                    sources_list,
                    fav_ids,
                    Some(last_synced_at),
                )
            })
            .await
            .map_err(|e| format!("构建节点内存索引失败: {e}"))?;
            let arc = Arc::new(idx);
            {
                let mut guard = self.index.lock().await;
                if self.context_gen.load(Ordering::SeqCst) == sync_gen {
                    *guard = Some(Arc::clone(&arc));
                }
            }
            arc
        } else {
            // Preserve existing complete index on cancel/incomplete catalog
            let existing_in_mem = {
                let guard = self.index.lock().await;
                guard
                    .as_ref()
                    .filter(|i| i.origin_hash == ohash && i.user_id == uid)
                    .cloned()
            };
            if let Some(prev) = existing_in_mem {
                prev
            } else if let Some(prev_disk) = self.ensure_index_loaded(root, ohash, uid).await {
                prev_disk
            } else {
                // No prior cache exists anywhere: expose pulled sources in memory only (do NOT persist catalog)
                let root_buf = root.to_path_buf();
                let ohash_str = ohash.to_string();
                let uid_str = uid.to_string();
                let idx = tokio::task::spawn_blocking(move || {
                    build_index_from_sources(
                        &root_buf,
                        &ohash_str,
                        &uid_str,
                        sources_list,
                        fav_ids,
                        Some(last_synced_at),
                    )
                })
                .await
                .map_err(|e| format!("构建节点内存索引失败: {e}"))?;
                let arc = Arc::new(idx);
                {
                    let mut guard = self.index.lock().await;
                    if self.context_gen.load(Ordering::SeqCst) == sync_gen {
                        *guard = Some(Arc::clone(&arc));
                    }
                }
                arc
            }
        };

        let raw_nodes_count = active_idx.rows.len();
        let unique_nodes_count = active_idx.node_configs.len();
        let sources_available = active_idx.sources.len();
        let final_synced_at = active_idx.last_synced_at.clone().unwrap_or_else(iso_now_utc);

        emit_progress(
            "complete",
            completed,
            total,
            cached_hits,
            pulled,
            skipped_full,
            failed,
        );

        Ok(AllNodesSyncSummary {
            sources_total: total,
            sources_available,
            cached_hits,
            pulled,
            skipped_full,
            failed,
            raw_nodes_count,
            unique_nodes_count,
            last_synced_at: final_synced_at,
            cancelled,
        })
    }

    pub async fn query(
        &self,
        state: &AppState,
        query: AllNodesQuery,
    ) -> Result<AllNodesQueryResponse, String> {
        let (ohash, uid, root) = self.ensure_user_context(state).await?;
        self.ensure_results_loaded(&root, &ohash, &uid).await;
        let index_opt = self.ensure_index_loaded(&root, &ohash, &uid).await;
        let syncing = self.is_syncing().await;
        let Some(index) = index_opt else {
            return Ok(empty_query_response(&query, syncing));
        };
        let results = self.results.lock().await.map.clone();
        Ok(execute_query(&index, &results, &query, true, syncing))
    }

    pub async fn pick_available(
        &self,
        state: &AppState,
        query: Option<AllNodesQuery>,
        scope: &str,
        page_row_keys: Option<Vec<String>>,
    ) -> Result<PickAvailableResponse, String> {
        let (ohash, uid, root) = self.ensure_user_context(state).await?;
        self.ensure_results_loaded(&root, &ohash, &uid).await;
        let index = self
            .ensure_index_loaded(&root, &ohash, &uid)
            .await
            .ok_or_else(|| "尚未同步全量节点，请先点击同步".to_string())?;
        let results = self.results.lock().await.map.clone();
        Ok(pick_available_rows(
            &index,
            &results,
            query.as_ref(),
            scope,
            page_row_keys.as_deref(),
        ))
    }

    pub async fn resolve_rows(
        &self,
        state: &AppState,
        row_keys: &[String],
    ) -> Result<ResolveRowsResponse, String> {
        let (ohash, uid, root) = self.ensure_user_context(state).await?;
        self.ensure_results_loaded(&root, &ohash, &uid).await;
        let index = self
            .ensure_index_loaded(&root, &ohash, &uid)
            .await
            .ok_or_else(|| "尚未同步全量节点，请先点击同步".to_string())?;
        let results = self.results.lock().await.map.clone();
        Ok(resolve_rows_from_index(&index, &results, row_keys))
    }

    pub async fn test_nodes(
        &self,
        app: &AppHandle,
        state: &AppState,
        query: Option<AllNodesQuery>,
        scope: &str,
        row_keys: Option<Vec<String>>,
    ) -> Result<AllNodesTestResponse, String> {
        let _mig_guard = self.enter_non_migrating()?;
        let ctx = self.capture_context(state).await?;
        let index = self
            .ensure_index_loaded(&ctx.root, &ctx.origin_hash, &ctx.user_id)
            .await
            .ok_or_else(|| "尚未同步全量节点，请先点击同步".to_string())?;

        let target_node_ids = select_unique_node_ids_for_test(
            &index,
            &self.results.lock().await.map,
            query.as_ref(),
            scope,
            row_keys.as_deref(),
        );
        if target_node_ids.is_empty() {
            return Ok(AllNodesTestResponse {
                results: Vec::new(),
                tested_unique_nodes: 0,
                cancelled: false,
            });
        }

        let nodes: Vec<NormalizedNode> = target_node_ids
            .iter()
            .filter_map(|id| {
                index.node_configs.get(id).map(|cfg| NormalizedNode {
                    id: id.clone(),
                    config: (**cfg).clone(),
                })
            })
            .collect();
        let expected_count = nodes.len();
        if expected_count == 0 {
            return Ok(AllNodesTestResponse {
                results: Vec::new(),
                tested_unique_nodes: 0,
                cancelled: false,
            });
        }

        let concurrency = state.settings.lock().await.test_concurrency;
        let app_progress = app.clone();
        let app_res = app.clone();
        let ctx_res = ctx.clone();
        let mgr_res = Arc::clone(&state.all_nodes);

        let tested = state
            .engine
            .test_with_callbacks(
                &nodes,
                true,
                concurrency,
                true,
                move |completed, total| {
                    let _ = app_progress.emit(
                        "mcii:progress",
                        ProgressEvent {
                            mode: "all-nodes".to_string(),
                            completed,
                            total,
                        },
                    );
                },
                move |res| {
                    let _ = app_res.emit(
                        "mcii:test-node-result",
                        json!({ "mode": "all-nodes", "result": res }),
                    );
                    let c = ctx_res.clone();
                    let m = Arc::clone(&mgr_res);
                    tokio::spawn(async move {
                        let _ = m.record_results_for_ctx(&c, std::slice::from_ref(&res), false).await;
                    });
                },
            )
            .await;

        let results = match tested {
            Ok(list) => list,
            Err(err) => {
                let _ = self.record_results_for_ctx(&ctx, &[], true).await;
                return Err(err);
            }
        };
        let cancelled = results.len() < expected_count;
        self.record_results_for_ctx(&ctx, &results, true).await?;

        Ok(AllNodesTestResponse {
            tested_unique_nodes: results.len(),
            results,
            cancelled,
        })
    }
}

enum SourcePullOutcome {
    CacheHit,
    Pulled,
    SkippedFull,
    Failed,
    Cancelled,
}

enum FetchNodesResult {
    Ok {
        nodes: Vec<CachedNodeEntry>,
        fetched_at: Option<String>,
    },
    Full,
    Failed,
    Cancelled,
}

fn safe_file_token(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .collect()
}

fn value_id_to_string(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn value_to_i64(v: Option<&Value>) -> Option<i64> {
    match v? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }
}

fn compute_fallback_rank_score(passed: i64, total: i64) -> i64 {
    if total <= 0 || passed <= 0 {
        return 0;
    }
    let ratio = (passed as f64 / total as f64).clamp(0.0, 1.0);
    let volume = ((1.0 + passed as f64).ln() / 61.0_f64.ln()).min(1.0);
    (5800.0 * ratio * (0.55 + 0.45 * volume)).round() as i64
}

async fn fetch_favorite_provider_ids(state: &AppState) -> Result<HashSet<String>, String> {
    let data = api_json(state, Method::GET, "/api/providers?favorites=1", None).await?;
    let mut set = HashSet::new();
    if let Some(items) = data.get("items").and_then(Value::as_array) {
        for item in items {
            if let Some(id) = value_id_to_string(item.get("id")) {
                set.insert(id);
            }
        }
    }
    Ok(set)
}

fn is_catalog_complete(complete_flag: bool, fetched_len: usize, expected_total: Option<usize>) -> bool {
    complete_flag && !expected_total.is_some_and(|total| fetched_len < total)
}

fn apply_availability_scores(merged: &mut BTreeMap<String, SourceMeta>, scores: &HashMap<String, i64>) {
    for (id, &score) in scores {
        if score > 0 {
            if let Some(meta) = merged.get_mut(id) {
                meta.rank_score = score;
            }
        }
    }
}

async fn fetch_availability_scores(
    state: &AppState,
    cancel_rx: &watch::Receiver<bool>,
) -> HashMap<String, i64> {
    let mut scores = HashMap::new();
    let mut seen_ids = HashSet::new();
    let mut page = 1usize;

    loop {
        if *cancel_rx.borrow() || page > MAX_CATALOG_PAGES {
            break;
        }
        let mut url = Url::parse("http://localhost/api/catalog").unwrap();
        url.query_pairs_mut()
            .append_pair("mine", "0")
            .append_pair("sort", "availability")
            .append_pair("page", &page.to_string());
        let path = format!("{}?{}", url.path(), url.query().unwrap_or(""));
        let Ok(data) = api_json(state, Method::GET, &path, None).await else {
            break;
        };
        let Some(page_items) = data.get("items").and_then(Value::as_array) else {
            break;
        };
        if page_items.is_empty() {
            break;
        }
        let mut added = 0usize;
        for raw in page_items {
            let Some(id) = raw.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            if seen_ids.insert(id.to_string()) {
                added += 1;
            }
            if let Some(score) = value_to_i64(raw.get("score")).filter(|&s| s > 0) {
                scores.insert(id.to_string(), score);
            }
        }
        let total_pages = value_to_i64(data.get("totalPages")).map(|v| v as usize);
        let has_next = data.get("next").is_some_and(|v| !v.is_null());
        if !has_next || total_pages.is_some_and(|tp| page >= tp) || added == 0 {
            break;
        }
        page += 1;
    }

    scores
}

async fn fetch_catalog_all(
    state: &AppState,
    mine: bool,
    current_user_id: &str,
    cancel_rx: &watch::Receiver<bool>,
) -> Result<(Vec<SourceMeta>, bool), String> {
    let mut items = Vec::new();
    let mut seen_ids = HashSet::new();
    let mut page = 1usize;
    let mut complete = true;
    let mut expected_total: Option<usize> = None;

    loop {
        if *cancel_rx.borrow() {
            complete = false;
            break;
        }
        if page > MAX_CATALOG_PAGES {
            complete = false;
            break;
        }
        let mut url = Url::parse("http://localhost/api/catalog").unwrap();
        url.query_pairs_mut()
            .append_pair("mine", if mine { "1" } else { "0" })
            .append_pair("sort", "updated")
            .append_pair("page", &page.to_string());
        let path = format!("{}?{}", url.path(), url.query().unwrap_or(""));
        let data = api_json(state, Method::GET, &path, None).await?;
        if let Some(t) = value_to_i64(data.get("total")) {
            expected_total = Some(t.max(0) as usize);
        }
        let Some(page_items) = data.get("items").and_then(Value::as_array) else {
            complete = false;
            break;
        };
        if page_items.is_empty() {
            break;
        }
        let mut added_this_page = 0usize;
        for raw in page_items {
            if let Some(meta) = parse_catalog_item(raw, mine, current_user_id) {
                if seen_ids.insert(meta.id.clone()) {
                    items.push(meta);
                    added_this_page += 1;
                }
            }
        }
        let total_pages = value_to_i64(data.get("totalPages")).map(|v| v as usize);
        let has_next = data.get("next").is_some_and(|v| !v.is_null());
        if !has_next || total_pages.is_some_and(|tp| page >= tp) {
            break;
        }
        if added_this_page == 0 {
            complete = false;
            break;
        }
        page += 1;
    }

    let final_complete = is_catalog_complete(complete, items.len(), expected_total);
    Ok((items, final_complete))
}

fn parse_catalog_item(raw: &Value, mine: bool, current_user_id: &str) -> Option<SourceMeta> {
    let id = raw.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let owner_id = value_id_to_string(raw.get("owner_id")).unwrap_or_default();
    let is_mine = mine || (!owner_id.is_empty() && owner_id == current_user_id);
    let max_users = value_to_i64(raw.get("max_users"));
    let active_users = value_to_i64(raw.get("active_users")).unwrap_or(0);
    let is_full = !is_mine && max_users.is_some_and(|cap| active_users >= cap);
    let provider_passed = value_to_i64(raw.get("provider_passed")).unwrap_or(0);
    let provider_total = value_to_i64(raw.get("provider_total")).unwrap_or(0);
    let raw_score = value_to_i64(raw.get("score")).unwrap_or(0);
    let rank_score = if raw_score > 0 {
        raw_score
    } else {
        compute_fallback_rank_score(provider_passed, provider_total)
    };
    Some(SourceMeta {
        id,
        title: raw
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or("未命名来源")
            .to_string(),
        kind: raw
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("list")
            .to_string(),
        version: value_to_i64(raw.get("version")).unwrap_or(1),
        provider: raw
            .get("provider")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        provider_id: owner_id,
        is_mine,
        is_private: raw.get("is_private").and_then(Value::as_bool).unwrap_or(false),
        shared_with_me: raw
            .get("shared_with_me")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        max_users,
        active_users,
        is_full,
        rank_score,
        fetched_at: raw
            .get("fetched_at")
            .and_then(Value::as_str)
            .map(ToString::to_string),
        node_count: value_to_i64(raw.get("node_count")).unwrap_or(0).max(0) as usize,
    })
}

async fn fetch_source_nodes_with_retry(
    state: &AppState,
    source_id: &str,
    cancel_rx: &watch::Receiver<bool>,
) -> FetchNodesResult {
    let path = format!("/api/sources/{source_id}/nodes");
    for attempt in 0..3 {
        if *cancel_rx.borrow() {
            return FetchNodesResult::Cancelled;
        }
        match api_request_checked(state, Method::GET, &path, None, None).await {
            Ok(resp) => {
                let fetched_at = resp
                    .headers()
                    .get("x-fetched-at")
                    .and_then(|v| v.to_str().ok())
                    .map(ToString::to_string);
                match resp.json::<Value>().await {
                    Ok(Value::Array(arr)) => {
                        let nodes = arr
                            .into_iter()
                            .filter_map(|item| {
                                let id = item.get("id")?.as_str()?.to_string();
                                let config = item.get("config")?.clone();
                                if id.is_empty() || !config.is_object() {
                                    return None;
                                }
                                Some(CachedNodeEntry { id, config })
                            })
                            .collect();
                        return FetchNodesResult::Ok { nodes, fetched_at };
                    }
                    _ => {
                        if attempt < 2 {
                            tokio::time::sleep(Duration::from_millis(500 * (1 << attempt))).await;
                            continue;
                        }
                        return FetchNodesResult::Failed;
                    }
                }
            }
            Err((Some(403), _)) => return FetchNodesResult::Full,
            Err((Some(404), _)) => return FetchNodesResult::Failed,
            Err((Some(429), _)) => {
                if attempt < 2 {
                    let wait_ms = (1000u64 << attempt).min(8000);
                    tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                    continue;
                }
                return FetchNodesResult::Failed;
            }
            Err(_) => {
                if attempt < 2 {
                    tokio::time::sleep(Duration::from_millis(600 * (1 << attempt))).await;
                    continue;
                }
                return FetchNodesResult::Failed;
            }
        }
    }
    FetchNodesResult::Failed
}

fn read_cached_source_meta(path: &Path) -> Option<(i64, HashMap<String, CatalogExitMeta>)> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed: CachedSourceFile = serde_json::from_str(&raw).ok()?;
    Some((parsed.version, parsed.exit_regions))
}

fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建缓存目录失败: {e}"))?;
    }
    let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("cache.json");
    let tmp = path.with_file_name(format!("{file_name}.{}-{seq}.tmp", std::process::id()));
    let data = serde_json::to_vec(value).map_err(|e| format!("序列化缓存失败: {e}"))?;
    if let Err(e) = std::fs::write(&tmp, data) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("写入缓存失败: {e}"));
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("提交缓存失败: {e}"));
    }
    Ok(())
}

fn read_results_file(path: &Path) -> HashMap<String, StoredTestResult> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return HashMap::new();
    };
    serde_json::from_str::<HashMap<String, StoredTestResult>>(&raw).unwrap_or_default()
}

fn write_results_file(path: &Path, map: &HashMap<String, StoredTestResult>) -> Result<(), String> {
    write_json_atomic(path, map)
}

fn merge_stored_result(map: &mut HashMap<String, StoredTestResult>, next: StoredTestResult) {
    if let Some(existing) = map.get(&next.id) {
        let existing_ts = existing.tested_at.unwrap_or(0);
        let next_ts = next.tested_at.unwrap_or(0);
        if existing_ts > 0 && next_ts > 0 && next_ts < existing_ts {
            return;
        }
        // Preserve exitIp/exitCountry/ipQuality from older pass only when same timestamp lacks them
        if next_ts == existing_ts && next.outcome == "pass" && existing.outcome == "pass" {
            let mut merged = next;
            if merged.exit_ip.is_none() {
                merged.exit_ip = existing.exit_ip.clone();
            }
            if merged.exit_country.is_none() {
                merged.exit_country = existing.exit_country.clone();
            }
            if merged.ip_quality.is_none() {
                merged.ip_quality = existing.ip_quality.clone();
            }
            if merged.delay.is_none() {
                merged.delay = existing.delay;
            }
            map.insert(merged.id.clone(), merged);
            return;
        }
    }
    map.insert(next.id.clone(), next);
}

fn config_with_name(shared: &Arc<Value>, name: &str) -> Value {
    let mut cfg = (**shared).clone();
    if let Value::Object(ref mut obj) = cfg {
        obj.insert("name".to_string(), Value::String(name.to_string()));
    }
    cfg
}

fn load_index_from_disk(root: &Path, origin_hash: &str, user_id: &str) -> Option<AllNodesIndex> {
    let cat_path = AllNodesManager::catalog_path(root, user_id);
    let raw = std::fs::read_to_string(cat_path).ok()?;
    let catalog: CachedCatalogFile = serde_json::from_str(&raw).ok()?;
    let fav_ids: HashSet<String> = catalog.favorite_provider_ids.into_iter().collect();
    Some(build_index_from_sources(
        root,
        origin_hash,
        user_id,
        catalog.sources,
        fav_ids,
        Some(catalog.last_synced_at),
    ))
}

fn infer_country_from_name(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1. Exact Regional Indicator Flag Emoji pair (e.g. 🇺🇸 -> US, 🇯🇵 -> JP, 🇬🇧 -> GB)
    let chars: Vec<char> = trimmed.chars().collect();
    for pair in chars.windows(2) {
        let a = pair[0] as u32;
        let b = pair[1] as u32;
        if (0x1F1E6..=0x1F1FF).contains(&a) && (0x1F1E6..=0x1F1FF).contains(&b) {
            let c1 = (b'A' + (a - 0x1F1E6) as u8) as char;
            let c2 = (b'A' + (b - 0x1F1E6) as u8) as char;
            let mut code = format!("{c1}{c2}");
            if code == "UK" {
                code = "GB".to_string();
            }
            if !matches!(code.as_str(), "XX" | "ZZ" | "EU" | "UN" | "AQ") {
                return Some(code);
            }
        }
    }

    // 2. Chinese country / region / major hub keywords (longer phrases first)
    const ZH_KEYWORDS: &[(&str, &str)] = &[
        ("中国香港", "HK"), ("香港", "HK"),
        ("中国台湾", "TW"), ("台湾", "TW"), ("台北", "TW"), ("新北", "TW"), ("桃园", "TW"), ("台中", "TW"), ("高雄", "TW"), ("彰化", "TW"),
        ("中国澳门", "MO"), ("澳门", "MO"),
        ("新加坡", "SG"), ("狮城", "SG"),
        ("日本", "JP"), ("东京", "JP"), ("大阪", "JP"), ("名古屋", "JP"), ("福冈", "JP"),
        ("美国", "US"), ("洛杉矶", "US"), ("圣何塞", "US"), ("硅谷", "US"), ("西雅图", "US"), ("纽约", "US"), ("芝加哥", "US"), ("达拉斯", "US"), ("凤凰城", "US"), ("亚特兰大", "US"), ("迈阿密", "US"), ("波特兰", "US"),
        ("韩国", "KR"), ("首尔", "KR"), ("春川", "KR"), ("釜山", "KR"),
        ("英国", "GB"), ("伦敦", "GB"), ("曼彻斯特", "GB"),
        ("德国", "DE"), ("法兰克福", "DE"), ("慕尼黑", "DE"), ("柏林", "DE"),
        ("法国", "FR"), ("巴黎", "FR"), ("马赛", "FR"),
        ("荷兰", "NL"), ("阿姆斯特丹", "NL"),
        ("加拿大", "CA"), ("多伦多", "CA"), ("温哥华", "CA"), ("蒙特利尔", "CA"),
        ("澳大利亚", "AU"), ("澳洲", "AU"), ("悉尼", "AU"), ("墨尔本", "AU"),
        ("俄罗斯", "RU"), ("莫斯科", "RU"), ("圣彼得堡", "RU"), ("伯力", "RU"), ("新西伯利亚", "RU"),
        ("印度尼西亚", "ID"), ("印尼", "ID"), ("雅加达", "ID"),
        ("印度", "IN"), ("孟买", "IN"), ("新德里", "IN"), ("金奈", "IN"),
        ("土耳其", "TR"), ("伊斯坦布尔", "TR"),
        ("泰国", "TH"), ("曼谷", "TH"),
        ("越南", "VN"), ("河内", "VN"), ("胡志明", "VN"),
        ("马来西亚", "MY"), ("大马", "MY"), ("吉隆坡", "MY"),
        ("菲律宾", "PH"), ("马尼拉", "PH"),
        ("巴西", "BR"), ("圣保罗", "BR"),
        ("阿根廷", "AR"), ("布宜诺斯艾利斯", "AR"),
        ("瑞士", "CH"), ("苏黎世", "CH"),
        ("瑞典", "SE"), ("斯德哥尔摩", "SE"),
        ("挪威", "NO"), ("奥斯陆", "NO"),
        ("芬兰", "FI"), ("赫尔辛基", "FI"),
        ("丹麦", "DK"), ("哥本哈根", "DK"),
        ("爱尔兰", "IE"), ("都柏林", "IE"),
        ("意大利", "IT"), ("米兰", "IT"), ("罗马尼亚", "RO"), ("罗马", "IT"),
        ("西班牙", "ES"), ("马德里", "ES"),
        ("葡萄牙", "PT"), ("里斯本", "PT"),
        ("波兰", "PL"), ("华沙", "PL"),
        ("乌克兰", "UA"), ("基辅", "UA"),
        ("保加利亚", "BG"), ("立陶宛", "LT"), ("拉脱维亚", "LV"), ("爱沙尼亚", "EE"),
        ("捷克", "CZ"), ("布拉格", "CZ"),
        ("奥地利", "AT"), ("维也纳", "AT"),
        ("比利时", "BE"), ("布鲁塞尔", "BE"),
        ("卢森堡", "LU"), ("匈牙利", "HU"), ("希腊", "GR"), ("冰岛", "IS"),
        ("塞尔维亚", "RS"), ("克罗地亚", "HR"), ("斯洛伐克", "SK"), ("斯洛文尼亚", "SI"),
        ("摩尔多瓦", "MD"), ("北马其顿", "MK"), ("阿尔巴尼亚", "AL"), ("黑山", "ME"), ("波黑", "BA"), ("塞浦路斯", "CY"),
        ("墨西哥", "MX"), ("智利", "CL"), ("哥伦比亚", "CO"), ("秘鲁", "PE"),
        ("南非", "ZA"), ("约翰内斯堡", "ZA"),
        ("阿联酋", "AE"), ("迪拜", "AE"), ("阿布扎比", "AE"),
        ("沙特阿拉伯", "SA"), ("沙特", "SA"), ("以色列", "IL"), ("埃及", "EG"),
        ("尼日利亚", "NG"), ("肯尼亚", "KE"), ("摩洛哥", "MA"), ("阿尔及利亚", "DZ"),
        ("哈萨克斯坦", "KZ"), ("乌兹别克斯坦", "UZ"), ("吉尔吉斯斯坦", "KG"), ("土库曼斯坦", "TM"), ("塔吉克斯坦", "TJ"),
        ("巴基斯坦", "PK"), ("孟加拉", "BD"), ("斯里兰卡", "LK"), ("尼泊尔", "NP"),
        ("柬埔寨", "KH"), ("缅甸", "MM"), ("老挝", "LA"), ("文莱", "BN"), ("蒙古", "MN"),
        ("新西兰", "NZ"), ("奥克兰", "NZ"),
        ("伊朗", "IR"), ("伊拉克", "IQ"), ("阿塞拜疆", "AZ"), ("亚美尼亚", "AM"), ("格鲁吉亚", "GE"), ("白俄罗斯", "BY"),
        ("卡塔尔", "QA"), ("巴林", "BH"), ("阿曼", "OM"), ("约旦", "JO"), ("黎巴嫩", "LB"),
        ("哥斯达黎加", "CR"), ("巴拿马", "PA"), ("波多黎各", "PR"), ("厄瓜多尔", "EC"), ("委内瑞拉", "VE"),
        ("中国大陆", "CN"),
    ];
    for (kw, code) in ZH_KEYWORDS {
        if trimmed.contains(kw) {
            return Some((*code).to_string());
        }
    }

    // 3. Bounded uppercase 2-letter region token (e.g. "[US]", "JP-01", "HK_IEPL", "UK 02")
    const SAFE_CODES: &[(&str, &str)] = &[
        ("HK", "HK"), ("TW", "TW"), ("MO", "MO"), ("JP", "JP"), ("SG", "SG"),
        ("US", "US"), ("UK", "GB"), ("GB", "GB"), ("DE", "DE"), ("FR", "FR"),
        ("NL", "NL"), ("CA", "CA"), ("AU", "AU"), ("KR", "KR"), ("RU", "RU"),
        ("TR", "TR"), ("TH", "TH"), ("VN", "VN"), ("MY", "MY"), ("PH", "PH"),
        ("BR", "BR"), ("AR", "AR"), ("CH", "CH"), ("SE", "SE"), ("NO", "NO"),
        ("FI", "FI"), ("DK", "DK"), ("IE", "IE"), ("ES", "ES"), ("PT", "PT"),
        ("PL", "PL"), ("UA", "UA"), ("RO", "RO"), ("BG", "BG"), ("LT", "LT"),
        ("LV", "LV"), ("EE", "EE"), ("CZ", "CZ"), ("AT", "AT"), ("BE", "BE"),
        ("LU", "LU"), ("HU", "HU"), ("GR", "GR"), ("RS", "RS"), ("MX", "MX"),
        ("CL", "CL"), ("ZA", "ZA"), ("AE", "AE"), ("SA", "SA"), ("IL", "IL"),
        ("KZ", "KZ"), ("PK", "PK"), ("NZ", "NZ"), ("AL", "AL"),
    ];
    let bytes = trimmed.as_bytes();
    for i in 0..bytes.len().saturating_sub(1) {
        let prev_alpha = i > 0 && bytes[i - 1].is_ascii_alphabetic();
        let next_alpha = i + 2 < bytes.len() && bytes[i + 2].is_ascii_alphabetic();
        if prev_alpha || next_alpha {
            continue;
        }
        let b0 = bytes[i].to_ascii_uppercase();
        let b1 = bytes[i + 1].to_ascii_uppercase();
        if !b0.is_ascii_uppercase() || !b1.is_ascii_uppercase() {
            continue;
        }
        let token = [b0, b1];
        let Ok(tok_str) = std::str::from_utf8(&token) else {
            continue;
        };
        if let Some((_, mapped)) = SAFE_CODES.iter().find(|(k, _)| *k == tok_str) {
            return Some((*mapped).to_string());
        }
    }
    None
}

fn build_index_from_sources(
    root: &Path,
    origin_hash: &str,
    user_id: &str,
    sources_list: Vec<SourceMeta>,
    favorite_provider_ids: HashSet<String>,
    last_synced_at: Option<String>,
) -> AllNodesIndex {
    let sdir = AllNodesManager::sources_dir(root, user_id);
    let mut sources = HashMap::new();
    let mut node_configs: HashMap<String, Arc<Value>> = HashMap::new();
    let mut rows = Vec::new();
    let mut row_index = HashMap::new();

    for mut meta in sources_list {
        let path = sdir.join(format!("{}.json", safe_file_token(&meta.id)));
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(cached) = serde_json::from_str::<CachedSourceFile>(&raw) else {
            continue;
        };
        if cached.version != meta.version {
            if cached.version > 0 {
                meta.version = cached.version;
            } else {
                continue;
            }
        }
        meta.node_count = cached.nodes.len();
        if meta.fetched_at.is_none() {
            meta.fetched_at = cached.fetched_at.clone();
        }
        let sid = meta.id.clone();
        for node in cached.nodes {
            let name = node
                .config
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let protocol = node
                .config
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let server = node
                .config
                .get("server")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let port = value_to_i64(node.config.get("port")).unwrap_or(0);
            if !node_configs.contains_key(&node.id) {
                node_configs.insert(node.id.clone(), Arc::new(node.config));
            }
            let exit_meta = cached.exit_regions.get(&node.id);
            let catalog_country = exit_meta
                .and_then(|e| e.country.as_deref())
                .map(|c| c.to_ascii_uppercase())
                .filter(|c| c.len() == 2 && !matches!(c.as_str(), "XX" | "ZZ"))
                .or_else(|| infer_country_from_name(&name));
            let catalog_quality = exit_meta.and_then(|e| e.quality.clone());
            let row_key = format!("{sid}:{}", node.id);
            let idx = rows.len();
            if row_index.contains_key(&row_key) {
                continue;
            }
            row_index.insert(row_key.clone(), idx);
            rows.push(IndexedRow {
                row_key,
                node_id: node.id,
                source_id: sid.clone(),
                name_lower: name.to_lowercase(),
                name,
                protocol,
                server_lower: server.to_lowercase(),
                server,
                port,
                catalog_country,
                catalog_quality,
            });
        }
        sources.insert(sid, meta);
    }

    AllNodesIndex {
        origin_hash: origin_hash.to_string(),
        user_id: user_id.to_string(),
        last_synced_at,
        favorite_provider_ids,
        sources,
        node_configs,
        rows,
        row_index,
    }
}

fn empty_query_response(query: &AllNodesQuery, syncing: bool) -> AllNodesQueryResponse {
    AllNodesQueryResponse {
        has_cache: false,
        syncing,
        last_synced_at: None,
        sources_count: 0,
        stats: AllNodesStats {
            total_count: 0,
            available_count: 0,
            unavailable_count: 0,
            untested_count: 0,
            preliminary_dedup_removed: 0,
            exit_ip_dedup_removed: 0,
            unique_exit_ips_count: 0,
        },
        filtered_count: 0,
        page: query.normalized_page(),
        page_size: query.normalized_page_size(),
        total_pages: 1,
        protocols: Vec::new(),
        countries: Vec::new(),
        items: Vec::new(),
    }
}

#[derive(Clone)]
struct WorkingCandidate {
    row_idx: usize,
    duplicate_source_count: usize,
    same_exit_ip_count: usize,
    same_exit_ip_kept_count: usize,
}

fn unbracket_ipv6(raw: &str) -> &str {
    let raw = raw.trim();
    raw.strip_prefix('[')
        .and_then(|inner| inner.strip_suffix(']'))
        .filter(|inner| inner.contains(':') && inner.trim() == *inner)
        .unwrap_or(raw)
}

fn canonical_exit_ip(raw: &str) -> Option<String> {
    canonicalize_ip(unbracket_ipv6(raw))
}

#[derive(Default)]
struct PublicSuffixRules {
    exact: HashSet<&'static str>,
    wildcard: HashSet<&'static str>,
    exceptions: HashSet<&'static str>,
}

fn registrable_domain(host: &str) -> Option<&str> {
    static RULES: LazyLock<PublicSuffixRules> = LazyLock::new(|| {
        let mut rules = PublicSuffixRules::default();
        for rule in include_str!("public_suffix_list.dat").lines().map(str::trim) {
            if rule.is_empty() || rule.starts_with("//") {
                continue;
            }
            if let Some(suffix) = rule.strip_prefix("*.") {
                rules.wildcard.insert(suffix);
            } else if let Some(exception) = rule.strip_prefix('!') {
                rules.exceptions.insert(exception);
            } else {
                rules.exact.insert(rule);
            }
        }
        rules
    });

    // Walk longest suffix first. The previous name has one extra label (eTLD+1).
    let mut suffix = host;
    let mut previous = None;
    while let Some((_, parent)) = suffix.split_once('.') {
        if RULES.exceptions.contains(suffix) {
            return Some(suffix);
        }
        if RULES.exact.contains(suffix) || RULES.wildcard.contains(parent) {
            return previous;
        }
        previous = Some(suffix);
        suffix = parent;
    }
    previous // Implicit single-label wildcard.
}

#[derive(Debug, PartialEq, Eq, Hash)]
enum EntryNetwork {
    Ipv4([u8; 3]),
    Ipv6([u16; 3]),
    Domain(String),
}

fn entry_network(server: &str) -> Option<EntryNetwork> {
    let server = unbracket_ipv6(server);
    if let Ok(ip) = server.parse::<IpAddr>() {
        return Some(match ip.to_canonical() {
            IpAddr::V4(addr) => {
                let [a, b, c, _] = addr.octets();
                EntryNetwork::Ipv4([a, b, c])
            }
            IpAddr::V6(addr) => {
                let [a, b, c, ..] = addr.segments();
                EntryNetwork::Ipv6([a, b, c])
            }
        });
    }

    // Parse a bare DNS host with IDNA, excluding URL escapes and malformed labels.
    if server.contains('%') {
        return None;
    }
    let Host::Domain(domain) = Host::parse(server).ok()? else {
        return None;
    };
    let host = domain.strip_suffix('.').unwrap_or(&domain);
    let invalid_label = |label: &str| {
        label.is_empty()
            || label.len() > 63
            || label.starts_with('-')
            || label.ends_with('-')
            || !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    if host.len() > 253 || host.split('.').any(invalid_label) {
        return None;
    }
    // A single-label host or a public suffix can still be an exact endpoint.
    let domain = registrable_domain(host).unwrap_or(host);
    Some(EntryNetwork::Domain(domain.to_owned()))
}

fn compute_filtered_deduped<'a>(
    index: &'a AllNodesIndex,
    results: &'a HashMap<String, StoredTestResult>,
    query: &AllNodesQuery,
) -> (
    Vec<WorkingCandidate>,
    AllNodesStats,
    Vec<String>,
    Vec<CountryCount>,
) {
    let provider_filter = query.provider.trim();
    let protocol_filter = query.protocol.trim().to_ascii_lowercase();
    let q_filter = query.q.trim().to_lowercase();
    let country_set: HashSet<String> = query
        .countries
        .iter()
        .map(|c| c.trim().to_ascii_uppercase())
        .filter(|c| c.len() == 2)
        .collect();
    let matches_country = |country: Option<&str>| {
        country_set.is_empty() || country.is_some_and(|c| country_set.contains(c))
    };

    let mut protocol_set: HashSet<String> = HashSet::new();
    let mut country_counts: HashMap<String, usize> = HashMap::new();

    let mut base_matches: Vec<usize> = Vec::new();
    for (idx, row) in index.rows.iter().enumerate() {
        let Some(src) = index.sources.get(&row.source_id) else {
            continue;
        };
        if !provider_filter.is_empty() && src.provider_id != provider_filter {
            continue;
        }
        if query.favorites && !index.favorite_provider_ids.contains(&src.provider_id) {
            continue;
        }
        if query.exclusive && !(src.is_mine || (src.is_private && src.shared_with_me)) {
            continue;
        }
        let local = results.get(&row.node_id);
        if !q_filter.is_empty() {
            let hit_ip = local
                .and_then(|r| r.exit_ip.as_deref())
                .is_some_and(|ip| ip.to_lowercase().contains(&q_filter));
            let hit = row.name_lower.contains(&q_filter)
                || row.protocol.contains(&q_filter)
                || row.server_lower.contains(&q_filter)
                || src.title.to_lowercase().contains(&q_filter)
                || src.provider.to_lowercase().contains(&q_filter)
                || hit_ip;
            if !hit {
                continue;
            }
        }
        if matches_country(row.effective_country(local)) {
            protocol_set.insert(row.protocol.clone());
        }
        if !protocol_filter.is_empty() && row.protocol != protocol_filter {
            continue;
        }
        base_matches.push(idx);
    }

    // Preliminary fingerprint dedup (preliminaryDedup == true by default)
    let after_prelim: Vec<WorkingCandidate>;
    let preliminary_dedup_removed;
    if query.normalized_preliminary() {
        let mut best_by_node: HashMap<&str, (usize, usize)> = HashMap::new(); // node_id -> (row_idx, count)
        for &row_idx in &base_matches {
            let row = &index.rows[row_idx];
            let src = &index.sources[&row.source_id];
            match best_by_node.get_mut(row.node_id.as_str()) {
                Some((cur_idx, count)) => {
                    *count += 1;
                    let cur_row = &index.rows[*cur_idx];
                    let cur_src = &index.sources[&cur_row.source_id];
                    let next_key = (
                        Reverse(!src.is_full),
                        Reverse(src.is_mine),
                        Reverse(src.rank_score),
                        src.id.as_str(),
                    );
                    let cur_key = (
                        Reverse(!cur_src.is_full),
                        Reverse(cur_src.is_mine),
                        Reverse(cur_src.rank_score),
                        cur_src.id.as_str(),
                    );
                    if next_key < cur_key {
                        *cur_idx = row_idx;
                    }
                }
                None => {
                    best_by_node.insert(row.node_id.as_str(), (row_idx, 1));
                }
            }
        }
        let before_len = base_matches.len();
        after_prelim = best_by_node
            .into_values()
            .map(|(row_idx, count)| WorkingCandidate {
                row_idx,
                duplicate_source_count: count,
                same_exit_ip_count: 1,
                same_exit_ip_kept_count: 1,
            })
            .collect();
        preliminary_dedup_removed = before_len.saturating_sub(after_prelim.len());
    } else {
        after_prelim = base_matches
            .into_iter()
            .map(|row_idx| WorkingCandidate {
                row_idx,
                duplicate_source_count: 1,
                same_exit_ip_count: 1,
                same_exit_ip_kept_count: 1,
            })
            .collect();
        preliminary_dedup_removed = 0;
    }

    // Exit IP dedup (Decision 2A: keep untested, failed, and pass-without-exitIp rows!)
    let mut deduped_all: Vec<WorkingCandidate> = Vec::with_capacity(after_prelim.len());
    let mut exit_ip_dedup_removed = 0usize;
    if query.exit_ip_dedup {
        let limit = query.normalized_exit_ip_keep();
        let mut by_ip: HashMap<String, Vec<WorkingCandidate>> = HashMap::new();
        for cand in after_prelim {
            let row = &index.rows[cand.row_idx];
            let maybe_ip = results
                .get(&row.node_id)
                .filter(|r| r.outcome == "pass")
                .and_then(|r| r.exit_ip.as_deref())
                .and_then(canonical_exit_ip);
            if let Some(ip) = maybe_ip {
                by_ip.entry(ip).or_default().push(cand);
            } else {
                deduped_all.push(cand);
            }
        }
        for (_ip, mut group) in by_ip {
            let group_len = group.len();
            if group_len > 1 {
                group.sort_by(|a, b| {
                    let ra = &index.rows[a.row_idx];
                    let rb = &index.rows[b.row_idx];
                    let sa = &index.sources[&ra.source_id];
                    let sb = &index.sources[&rb.source_id];
                    let la = results.get(&ra.node_id);
                    let lb = results.get(&rb.node_id);
                    let ka = (
                        la.and_then(|r| r.delay).unwrap_or(i64::MAX),
                        Reverse(
                            la.and_then(|r| r.ip_quality.as_ref())
                                .and_then(|q| q.quality_score)
                                .is_some(),
                        ),
                        Reverse(
                            la.and_then(|r| r.ip_quality.as_ref())
                                .and_then(|q| q.quality_score)
                                .unwrap_or(0),
                        ),
                        Reverse(!sa.is_full),
                        Reverse(sa.rank_score),
                        ra.row_key.as_str(),
                    );
                    let kb = (
                        lb.and_then(|r| r.delay).unwrap_or(i64::MAX),
                        Reverse(
                            lb.and_then(|r| r.ip_quality.as_ref())
                                .and_then(|q| q.quality_score)
                                .is_some(),
                        ),
                        Reverse(
                            lb.and_then(|r| r.ip_quality.as_ref())
                                .and_then(|q| q.quality_score)
                                .unwrap_or(0),
                        ),
                        Reverse(!sb.is_full),
                        Reverse(sb.rank_score),
                        rb.row_key.as_str(),
                    );
                    ka.cmp(&kb)
                });
                let mut seen = HashSet::new();
                let mut kept = 0;
                group.retain(|cand| {
                    let row = &index.rows[cand.row_idx];
                    // Unknown entries cannot safely be merged. The default limit needs no parsing.
                    let keep = kept < limit
                        && (limit == 1
                            || entry_network(&row.server)
                                .is_none_or(|entry| seen.insert((entry, row.protocol.as_str()))));
                    if keep {
                        kept += 1;
                    } else if matches_country(row.effective_country(results.get(&row.node_id))) {
                        exit_ip_dedup_removed += 1;
                    }
                    keep
                });
                for cand in &mut group {
                    cand.same_exit_ip_count = group_len;
                    cand.same_exit_ip_kept_count = kept;
                }
            }
            deduped_all.extend(group);
        }
    } else {
        deduped_all = after_prelim;
    }

    // Count countries AFTER dedup so picker numbers match actual deduplicated counts, then apply country_set filter
    let mut pool: Vec<WorkingCandidate> = Vec::with_capacity(deduped_all.len());
    let mut all_exit_ips: HashSet<String> = HashSet::new();
    for cand in deduped_all {
        let row = &index.rows[cand.row_idx];
        let local = results.get(&row.node_id);
        let effective_country = row.effective_country(local);
        if let Some(c) = effective_country {
            *country_counts.entry(c.to_string()).or_insert(0) += 1;
        }
        if !matches_country(effective_country) {
            continue;
        }
        if let Some(loc) = local {
            if loc.outcome == "pass" {
                if let Some(ip) = loc.exit_ip.as_deref().and_then(canonical_exit_ip) {
                    all_exit_ips.insert(ip);
                }
            }
        }
        pool.push(cand);
    }

    // 4-item stats BEFORE 4-state statusFilter
    let mut available_count = 0usize;
    let mut unavailable_count = 0usize;
    let mut untested_count = 0usize;
    for cand in &pool {
        let row = &index.rows[cand.row_idx];
        match results.get(&row.node_id) {
            Some(r) if r.outcome == "pass" => available_count += 1,
            Some(_) => unavailable_count += 1,
            None => untested_count += 1,
        }
    }

    let stats = AllNodesStats {
        total_count: available_count + unavailable_count + untested_count,
        available_count,
        unavailable_count,
        untested_count,
        preliminary_dedup_removed,
        exit_ip_dedup_removed,
        unique_exit_ips_count: all_exit_ips.len(),
    };

    let mut protocols: Vec<String> = protocol_set.into_iter().collect();
    protocols.sort();

    let mut countries: Vec<CountryCount> = country_counts
        .into_iter()
        .map(|(code, count)| CountryCount { code, count })
        .collect();
    countries.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.code.cmp(&b.code)));

    (pool, stats, protocols, countries)
}

fn apply_status_filter_and_sort(
    index: &AllNodesIndex,
    results: &HashMap<String, StoredTestResult>,
    pool: Vec<WorkingCandidate>,
    query: &AllNodesQuery,
) -> Vec<WorkingCandidate> {
    let status_filter = query.normalized_status_filter();
    let mut filtered: Vec<WorkingCandidate> = pool
        .into_iter()
        .filter(|cand| {
            let row = &index.rows[cand.row_idx];
            let local = results.get(&row.node_id);
            match status_filter {
                "hide_failed" => matches!(local, None) || local.is_some_and(|r| r.outcome == "pass"),
                "only_available" => local.is_some_and(|r| r.outcome == "pass"),
                "only_untested" => local.is_none(),
                _ => true,
            }
        })
        .collect();

    let outcome_rank = |local: Option<&StoredTestResult>| -> u8 {
        match local {
            Some(r) if r.outcome == "pass" => 0,
            None => 1,
            Some(_) => 2,
        }
    };

    match query.normalized_sort() {
        "quality_desc" => {
            filtered.sort_by(|a, b| {
                let ra = &index.rows[a.row_idx];
                let rb = &index.rows[b.row_idx];
                let sa = &index.sources[&ra.source_id];
                let sb = &index.sources[&rb.source_id];
                let la = results.get(&ra.node_id);
                let lb = results.get(&rb.node_id);
                let qa = la
                    .and_then(|r| r.ip_quality.as_ref())
                    .and_then(|q| q.quality_score)
                    .or_else(|| ra.catalog_quality.as_ref().and_then(|q| q.quality_score));
                let qb = lb
                    .and_then(|r| r.ip_quality.as_ref())
                    .and_then(|q| q.quality_score)
                    .or_else(|| rb.catalog_quality.as_ref().and_then(|q| q.quality_score));
                (
                    Reverse(qa.is_some()),
                    Reverse(qa.unwrap_or(0)),
                    outcome_rank(la),
                    la.and_then(|r| r.delay).unwrap_or(i64::MAX),
                    Reverse(sa.rank_score),
                    ra.row_key.as_str(),
                )
                    .cmp(&(
                        Reverse(qb.is_some()),
                        Reverse(qb.unwrap_or(0)),
                        outcome_rank(lb),
                        lb.and_then(|r| r.delay).unwrap_or(i64::MAX),
                        Reverse(sb.rank_score),
                        rb.row_key.as_str(),
                    ))
            });
        }
        "source_rank" => {
            filtered.sort_by(|a, b| {
                let ra = &index.rows[a.row_idx];
                let rb = &index.rows[b.row_idx];
                let sa = &index.sources[&ra.source_id];
                let sb = &index.sources[&rb.source_id];
                let la = results.get(&ra.node_id);
                let lb = results.get(&rb.node_id);
                (
                    Reverse(sa.rank_score),
                    outcome_rank(la),
                    la.and_then(|r| r.delay).unwrap_or(i64::MAX),
                    ra.row_key.as_str(),
                )
                    .cmp(&(
                        Reverse(sb.rank_score),
                        outcome_rank(lb),
                        lb.and_then(|r| r.delay).unwrap_or(i64::MAX),
                        rb.row_key.as_str(),
                    ))
            });
        }
        "name_asc" => {
            filtered.sort_by(|a, b| {
                let ra = &index.rows[a.row_idx];
                let rb = &index.rows[b.row_idx];
                (ra.name_lower.as_str(), ra.row_key.as_str())
                    .cmp(&(rb.name_lower.as_str(), rb.row_key.as_str()))
            });
        }
        _ => {
            // delay_asc
            filtered.sort_by(|a, b| {
                let ra = &index.rows[a.row_idx];
                let rb = &index.rows[b.row_idx];
                let sa = &index.sources[&ra.source_id];
                let sb = &index.sources[&rb.source_id];
                let la = results.get(&ra.node_id);
                let lb = results.get(&rb.node_id);
                (
                    outcome_rank(la),
                    la.and_then(|r| r.delay).unwrap_or(i64::MAX),
                    Reverse(sa.rank_score),
                    ra.name_lower.as_str(),
                    ra.row_key.as_str(),
                )
                    .cmp(&(
                        outcome_rank(lb),
                        lb.and_then(|r| r.delay).unwrap_or(i64::MAX),
                        Reverse(sb.rank_score),
                        rb.name_lower.as_str(),
                        rb.row_key.as_str(),
                    ))
            });
        }
    }
    filtered
}

pub fn execute_query(
    index: &AllNodesIndex,
    results: &HashMap<String, StoredTestResult>,
    query: &AllNodesQuery,
    has_cache: bool,
    syncing: bool,
) -> AllNodesQueryResponse {
    let (pool, stats, protocols, countries) = compute_filtered_deduped(index, results, query);
    let ordered = apply_status_filter_and_sort(index, results, pool, query);
    let filtered_count = ordered.len();
    let page_size = query.normalized_page_size();
    let total_pages = (filtered_count.max(1) + page_size - 1) / page_size;
    let page = query.normalized_page().min(total_pages);
    let start = (page - 1) * page_size;
    let items: Vec<AllNodeItem> = ordered
        .into_iter()
        .skip(start)
        .take(page_size)
        .filter_map(|cand| {
            let row = index.rows.get(cand.row_idx)?;
            let src = index.sources.get(&row.source_id)?;
            let config = index.node_configs.get(&row.node_id)?;
            let local = results.get(&row.node_id).map(LocalTestView::from);
            Some(AllNodeItem {
                row_key: row.row_key.clone(),
                node_id: row.node_id.clone(),
                source_id: row.source_id.clone(),
                source_title: src.title.clone(),
                source_version: src.version,
                provider: src.provider.clone(),
                provider_id: src.provider_id.clone(),
                is_private: src.is_private,
                shared_with_me: src.shared_with_me,
                is_full: src.is_full,
                name: row.name.clone(),
                protocol: row.protocol.clone(),
                server: row.server.clone(),
                port: row.port,
                config: config_with_name(config, &row.name),
                catalog_country: row.catalog_country.clone(),
                catalog_quality: row.catalog_quality.clone(),
                duplicate_source_count: cand.duplicate_source_count,
                same_exit_ip_count: cand.same_exit_ip_count,
                same_exit_ip_kept_count: cand.same_exit_ip_kept_count,
                local,
            })
        })
        .collect();

    AllNodesQueryResponse {
        has_cache,
        syncing,
        last_synced_at: index.last_synced_at.clone(),
        sources_count: index.sources.len(),
        stats,
        filtered_count,
        page,
        page_size,
        total_pages,
        protocols,
        countries,
        items,
    }
}

pub fn pick_available_rows(
    index: &AllNodesIndex,
    results: &HashMap<String, StoredTestResult>,
    query: Option<&AllNodesQuery>,
    scope: &str,
    page_row_keys: Option<&[String]>,
) -> PickAvailableResponse {
    let mut row_keys = Vec::new();
    let mut skipped_full_count = 0usize;

    let mut check_row = |row_idx: usize| {
        let row = &index.rows[row_idx];
        let Some(src) = index.sources.get(&row.source_id) else {
            return;
        };
        let is_local_pass = results
            .get(&row.node_id)
            .is_some_and(|r| r.outcome == "pass");
        if !is_local_pass {
            return;
        }
        if src.is_full {
            skipped_full_count += 1;
            return;
        }
        row_keys.push(row.row_key.clone());
    };

    if scope == "page" {
        if let Some(keys) = page_row_keys {
            for key in keys {
                if let Some(&idx) = index.row_index.get(key) {
                    check_row(idx);
                }
            }
        } else if let Some(q) = query {
            let (pool, _, _, _) = compute_filtered_deduped(index, results, q);
            let ordered = apply_status_filter_and_sort(index, results, pool, q);
            let page_size = q.normalized_page_size();
            let total_pages = (ordered.len().max(1) + page_size - 1) / page_size;
            let page = q.normalized_page().min(total_pages);
            let start = (page - 1) * page_size;
            for cand in ordered.into_iter().skip(start).take(page_size) {
                check_row(cand.row_idx);
            }
        }
    } else if let Some(q) = query {
        let (pool, _, _, _) = compute_filtered_deduped(index, results, q);
        let ordered = apply_status_filter_and_sort(index, results, pool, q);
        for cand in ordered {
            check_row(cand.row_idx);
        }
    }

    PickAvailableResponse {
        count: row_keys.len(),
        row_keys,
        skipped_full_count,
    }
}

fn select_unique_node_ids_for_test(
    index: &AllNodesIndex,
    results: &HashMap<String, StoredTestResult>,
    query: Option<&AllNodesQuery>,
    scope: &str,
    row_keys: Option<&[String]>,
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push_row = |row_idx: usize| {
        let nid = &index.rows[row_idx].node_id;
        if seen.insert(nid.clone()) {
            out.push(nid.clone());
        }
    };

    if matches!(scope, "selected" | "page") {
        if let Some(keys) = row_keys {
            for key in keys {
                if let Some(&idx) = index.row_index.get(key) {
                    push_row(idx);
                }
            }
            return out;
        }
    }
    if let Some(q) = query {
        let (pool, _, _, _) = compute_filtered_deduped(index, results, q);
        let ordered = apply_status_filter_and_sort(index, results, pool, q);
        if scope == "page" {
            let page_size = q.normalized_page_size();
            let total_pages = (ordered.len().max(1) + page_size - 1) / page_size;
            let page = q.normalized_page().min(total_pages);
            let start = (page - 1) * page_size;
            for cand in ordered.into_iter().skip(start).take(page_size) {
                push_row(cand.row_idx);
            }
        } else {
            for cand in ordered {
                push_row(cand.row_idx);
            }
        }
    }
    out
}

pub fn resolve_rows_from_index(
    index: &AllNodesIndex,
    results: &HashMap<String, StoredTestResult>,
    row_keys: &[String],
) -> ResolveRowsResponse {
    let mut by_source: BTreeMap<String, Vec<ResolvedNode>> = BTreeMap::new();
    let mut seen_in_source: HashMap<String, HashSet<String>> = HashMap::new();
    let mut skipped_full = 0usize;
    let mut total_nodes = 0usize;

    for key in row_keys {
        let Some(&idx) = index.row_index.get(key) else {
            continue;
        };
        let row = &index.rows[idx];
        let Some(src) = index.sources.get(&row.source_id) else {
            continue;
        };
        if src.is_full {
            skipped_full += 1;
            continue;
        }
        let set = seen_in_source.entry(src.id.clone()).or_default();
        if !set.insert(row.node_id.clone()) {
            continue;
        }
        let Some(config) = index.node_configs.get(&row.node_id) else {
            continue;
        };
        let local = results.get(&row.node_id);
        let country = local
            .and_then(|r| r.exit_country.clone())
            .or_else(|| row.catalog_country.clone());
        let exit_ip = local.and_then(|r| r.exit_ip.clone());
        by_source.entry(src.id.clone()).or_default().push(ResolvedNode {
            id: row.node_id.clone(),
            name: row.name.clone(),
            protocol: row.protocol.clone(),
            country,
            exit_ip,
            config: config_with_name(config, &row.name),
        });
        total_nodes += 1;
    }

    let sources = by_source
        .into_iter()
        .filter_map(|(sid, nodes)| {
            let src = index.sources.get(&sid)?;
            Some(ResolvedSource {
                id: src.id.clone(),
                title: src.title.clone(),
                provider: src.provider.clone(),
                provider_id: src.provider_id.clone(),
                version: src.version,
                kind: src.kind.clone(),
                fetched_at: src.fetched_at.clone(),
                nodes,
            })
        })
        .collect();

    ResolveRowsResponse {
        sources,
        total_nodes,
        skipped_full,
    }
}

fn iso_now_utc() -> String {
    let dur = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs() as i64;
    let millis = dur.subsec_millis();
    let (y, m, d, hh, mm, ss) = civil_from_unix(secs);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}.{millis:03}Z")
}

fn civil_from_unix(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hh = (rem / 3600) as u32;
    let mm = ((rem % 3600) / 60) as u32;
    let ss = (rem % 60) as u32;
    // Howard Hinnant's civil_from_days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if m <= 2 { y + 1 } else { y };
    (year, m, d, hh, mm, ss)
}

#[tauri::command]
pub async fn mcii_api_origin_info(state: State<'_, AppState>) -> Result<Value, String> {
    let current = state.effective_origin();
    let default = default_origin_url();
    Ok(json!({
        "origin": current.origin().ascii_serialization(),
        "defaultOrigin": default.origin().ascii_serialization(),
        "isCustom": !is_default_origin(&current),
        "envLocked": state.env_origin_locked,
    }))
}

#[tauri::command]
pub async fn mcii_api_origin_set(state: State<'_, AppState>, origin: String) -> Result<Value, String> {
    if state.env_origin_locked {
        return Err("当前 API 地址由环境变量 MCII_API_URL 锁定，无法在界面修改".to_string());
    }
    let next_url = normalize_api_origin(&origin)?;
    let default = default_origin_url();
    let is_custom = !is_default_origin(&next_url);
    let next_origin_str = next_url.origin().ascii_serialization();

    let _ = state.engine.cancel_test().await;
    let _ = state.all_nodes.cancel_sync().await;

    let origin_setting = if is_custom {
        Some(next_origin_str.clone())
    } else {
        None
    };
    update_settings(&state, move |current| {
        let mut next = current.clone();
        next.api_origin = origin_setting;
        next
    })
    .await?;

    let restored = restore_session_for(&state.data_dir, &next_url);
    let has_session = restored.is_some();
    {
        let mut session_guard = state.session.lock().await;
        if let Ok(mut origin_guard) = state.custom_origin.write() {
            *origin_guard = Some(next_url.clone());
        }
        *session_guard = restored;
    }
    *state.mihomo_cdn_base.lock().await = None;
    state.all_nodes.reset_context().await;

    Ok(json!({
        "origin": next_origin_str,
        "defaultOrigin": default.origin().ascii_serialization(),
        "isCustom": is_custom,
        "envLocked": false,
        "hasSession": has_session,
    }))
}

#[tauri::command]
pub async fn mcii_all_nodes_sync(
    app: AppHandle,
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<AllNodesSyncSummary, String> {
    state.all_nodes.sync(&app, &state, force.unwrap_or(false)).await
}

#[tauri::command]
pub async fn mcii_all_nodes_sync_cancel(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.all_nodes.cancel_sync().await)
}

#[tauri::command]
pub async fn mcii_all_nodes_query(
    state: State<'_, AppState>,
    query: Option<AllNodesQuery>,
) -> Result<AllNodesQueryResponse, String> {
    state.all_nodes.query(&state, query.unwrap_or_default()).await
}

#[tauri::command]
pub async fn mcii_all_nodes_pick_available(
    state: State<'_, AppState>,
    query: Option<AllNodesQuery>,
    scope: Option<String>,
    #[allow(non_snake_case)] pageRowKeys: Option<Vec<String>>,
) -> Result<PickAvailableResponse, String> {
    state
        .all_nodes
        .pick_available(
            &state,
            query,
            scope.as_deref().unwrap_or("filtered_all"),
            pageRowKeys,
        )
        .await
}

#[tauri::command]
pub async fn mcii_all_nodes_test(
    app: AppHandle,
    state: State<'_, AppState>,
    query: Option<AllNodesQuery>,
    scope: Option<String>,
    #[allow(non_snake_case)] rowKeys: Option<Vec<String>>,
) -> Result<AllNodesTestResponse, String> {
    state
        .all_nodes
        .test_nodes(
            &app,
            &state,
            query,
            scope.as_deref().unwrap_or("page"),
            rowKeys,
        )
        .await
}

#[tauri::command]
pub async fn mcii_all_nodes_resolve_rows(
    state: State<'_, AppState>,
    #[allow(non_snake_case)] rowKeys: Vec<String>,
) -> Result<ResolveRowsResponse, String> {
    state.all_nodes.resolve_rows(&state, &rowKeys).await
}

#[tauri::command]
pub async fn mcii_all_nodes_sync_results(
    state: State<'_, AppState>,
    entries: Option<Vec<StoredTestResult>>,
) -> Result<Value, String> {
    let count = state
        .all_nodes
        .sync_incoming_results(&state, entries.unwrap_or_default())
        .await?;
    Ok(json!({ "count": count }))
}

#[tauri::command]
pub async fn mcii_all_nodes_get_results(
    state: State<'_, AppState>,
    #[allow(non_snake_case)] nodeIds: Option<Vec<String>>,
) -> Result<HashMap<String, LocalTestView>, String> {
    state.all_nodes.get_results(&state, nodeIds).await
}

#[tauri::command]
pub async fn mcii_all_nodes_clear_results(state: State<'_, AppState>) -> Result<(), String> {
    state.all_nodes.clear_results(&state).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllNodesStorageInfo {
    pub base_dir: String,
    pub default_base_dir: String,
    pub active_dir: String,
    pub is_custom: bool,
    pub file_count: u64,
    pub total_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migrated_files: Option<u64>,
}

const STORAGE_WALK_MAX_DEPTH: usize = 6;

fn compute_dir_stats(base_dir: &Path, max_depth: usize) -> (u64, u64) {
    if !base_dir.exists() {
        return (0, 0);
    }
    let mut file_count = 0u64;
    let mut total_bytes = 0u64;
    let mut stack = vec![(base_dir.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if depth < max_depth {
                    stack.push((path, depth + 1));
                }
            } else if meta.is_file() {
                file_count += 1;
                total_bytes = total_bytes.saturating_add(meta.len());
            }
        }
    }
    (file_count, total_bytes)
}

fn strip_windows_verbatim_prefix(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(unc_rest) = s.strip_prefix("\\\\?\\UNC\\") {
        PathBuf::from(format!("\\\\{unc_rest}"))
    } else if let Some(stripped) = s.strip_prefix("\\\\?\\") {
        PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

fn validate_custom_storage_dir(
    raw: &str,
    engine_dir: &Path,
    default_dir: &Path,
) -> Result<Option<PathBuf>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let target = PathBuf::from(trimmed);
    if !target.is_absolute() || is_drive_or_fs_root(&target) {
        return Err("请选择有效的绝对文件夹路径（不能直接使用盘符根目录）".to_string());
    }
    let engine_canon = std::fs::canonicalize(engine_dir).unwrap_or_else(|_| engine_dir.to_path_buf());
    // Check nearest existing ancestor BEFORE creating directories
    let mut probe_ancestor = target.as_path();
    while !probe_ancestor.exists() {
        match probe_ancestor.parent() {
            Some(parent) => probe_ancestor = parent,
            None => break,
        }
    }
    if let Ok(anc_canon) = std::fs::canonicalize(probe_ancestor) {
        if is_same_dir_path(&anc_canon, &engine_canon) || anc_canon.starts_with(&engine_canon) {
            return Err("保存位置不能指向程序核心（Mihomo）目录".to_string());
        }
    }
    if target
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("保存位置路径不能包含 .. 上级跳转".to_string());
    }
    std::fs::create_dir_all(&target).map_err(|e| format!("无法创建目标目录: {e}"))?;
    let real_target =
        std::fs::canonicalize(&target).map_err(|e| format!("无法解析目标目录路径: {e}"))?;
    if is_drive_or_fs_root(&real_target) {
        return Err("请选择有效的绝对文件夹路径（不能直接使用盘符根目录）".to_string());
    }
    if is_same_dir_path(&real_target, default_dir) {
        return Ok(None);
    }
    if is_same_dir_path(&real_target, &engine_canon) || real_target.starts_with(&engine_canon) {
        return Err("保存位置不能指向程序核心（Mihomo）目录".to_string());
    }
    let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let probe = real_target.join(format!(".mcii-write-probe-{}-{seq}", std::process::id()));
    std::fs::write(&probe, b"ok").map_err(|e| format!("目标目录不可写: {e}"))?;
    let _ = std::fs::remove_file(&probe);
    Ok(Some(strip_windows_verbatim_prefix(&real_target)))
}

fn is_migratable_cache_file(rel: &Path) -> bool {
    let parts: Vec<&str> = rel
        .components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect();
    match parts.as_slice() {
        // {origin_hash}/catalog-user-*.json or test-results-user-*.json
        [_origin, file] => {
            (file.starts_with("catalog-user-") || file.starts_with("test-results-user-"))
                && file.ends_with(".json")
        }
        // {origin_hash}/user-{uid}/sources/*.json
        [_origin, user_dir, sources_dir, file] => {
            user_dir.starts_with("user-")
                && *sources_dir == "sources"
                && file.ends_with(".json")
        }
        _ => false,
    }
}

fn migrate_cache_files(old_base: &Path, new_base: &Path) -> Result<u64, String> {
    if !old_base.exists() || is_same_dir_path(old_base, new_base) {
        return Ok(0);
    }
    std::fs::create_dir_all(new_base).map_err(|e| format!("创建目标目录失败: {e}"))?;
    let mut migrated = 0u64;
    let mut stack = vec![(old_base.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let entries = std::fs::read_dir(&dir)
            .map_err(|e| format!("读取旧缓存目录失败（{}）: {e}", dir.display()))?;
        for entry_res in entries {
            let entry = entry_res.map_err(|e| format!("读取旧缓存目录项失败: {e}"))?;
            let src = entry.path();
            let meta = std::fs::symlink_metadata(&src)
                .map_err(|e| format!("读取旧缓存文件信息失败（{}）: {e}", src.display()))?;
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if depth < 4 {
                    stack.push((src, depth + 1));
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let Ok(rel) = src.strip_prefix(old_base) else {
                continue;
            };
            if !is_migratable_cache_file(rel) {
                continue;
            }
            let dst = new_base.join(rel);
            let should_copy = match std::fs::metadata(&dst) {
                Ok(dst_meta) => {
                    match (meta.modified(), dst_meta.modified()) {
                        (Ok(src_m), Ok(dst_m)) => src_m > dst_m,
                        _ => false,
                    }
                }
                Err(_) => true,
            };
            if !should_copy {
                continue;
            }
            if let Some(parent) = dst.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("创建迁移子目录失败: {e}"))?;
            }
            let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
            let file_name = dst
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("cache.json");
            let tmp = dst.with_file_name(format!("{file_name}.{}-{seq}.tmp", std::process::id()));
            if let Err(e) = std::fs::copy(&src, &tmp) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("复制缓存文件失败: {e}"));
            }
            if let Err(e) = std::fs::rename(&tmp, &dst) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("提交迁移文件失败: {e}"));
            }
            migrated += 1;
        }
    }
    Ok(migrated)
}

async fn resolve_storage_active_dir(state: &AppState, base_dir: &Path) -> PathBuf {
    let (current_origin, logged_in) = {
        let guard = state.session.lock().await;
        (state.effective_origin(), guard.is_some())
    };
    if !logged_in {
        return base_dir.to_path_buf();
    }
    let ohash = origin_hash12(&current_origin);
    if let Some((cached_ohash, cached_uid)) = state.all_nodes.active_user.lock().await.clone() {
        if cached_ohash == ohash {
            return base_dir
                .join(&ohash)
                .join(format!("user-{}", safe_file_token(&cached_uid)));
        }
    }
    base_dir.join(ohash)
}

async fn build_storage_info(
    state: &AppState,
    migrated_files: Option<u64>,
) -> AllNodesStorageInfo {
    let (base_dir, default_base_dir, is_custom) = AllNodesManager::effective_base_dir(state).await;
    let active_dir = resolve_storage_active_dir(state, &base_dir).await;
    let stats_dir = base_dir.clone();
    let (file_count, total_bytes) =
        tokio::task::spawn_blocking(move || compute_dir_stats(&stats_dir, STORAGE_WALK_MAX_DEPTH))
            .await
            .unwrap_or((0, 0));
    AllNodesStorageInfo {
        base_dir: base_dir.to_string_lossy().into_owned(),
        default_base_dir: default_base_dir.to_string_lossy().into_owned(),
        active_dir: active_dir.to_string_lossy().into_owned(),
        is_custom,
        file_count,
        total_bytes,
        migrated_files,
    }
}

#[tauri::command]
pub async fn mcii_all_nodes_storage_info(
    state: State<'_, AppState>,
) -> Result<AllNodesStorageInfo, String> {
    Ok(build_storage_info(&state, None).await)
}

#[tauri::command]
pub async fn mcii_all_nodes_storage_open(
    state: State<'_, AppState>,
    scope: Option<String>,
) -> Result<Value, String> {
    let (base_dir, _, _) = AllNodesManager::effective_base_dir(&state).await;
    let target_dir = if scope.as_deref() == Some("base") {
        base_dir
    } else {
        resolve_storage_active_dir(&state, &base_dir).await
    };
    std::fs::create_dir_all(&target_dir).map_err(|e| format!("无法创建目标文件夹: {e}"))?;
    let path_str = target_dir.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut cmd = tokio::process::Command::new("explorer.exe");
        cmd.arg(&target_dir).creation_flags(CREATE_NO_WINDOW);
        cmd.spawn()
            .map_err(|e| format!("无法打开资源管理器: {e}"))?;
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        tokio::process::Command::new(opener)
            .arg(&target_dir)
            .spawn()
            .map_err(|e| format!("无法打开文件夹: {e}"))?;
    }
    Ok(json!({ "openedDir": path_str }))
}

#[tauri::command]
pub async fn mcii_all_nodes_storage_pick(app: AppHandle) -> Result<Value, String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title("选择本地节点保存位置");
    if let Some(win) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&win);
    }
    let picked = dialog.pick_folder().await;
    Ok(json!({
        "pickedDir": picked.map(|p| p.path().to_string_lossy().into_owned())
    }))
}

#[tauri::command]
pub async fn mcii_all_nodes_storage_set(
    state: State<'_, AppState>,
    #[allow(non_snake_case)] customDir: Option<String>,
    migrate: Option<bool>,
) -> Result<AllNodesStorageInfo, String> {
    if state
        .all_nodes
        .migrating
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("正在迁移节点保存位置，请勿重复提交".to_string());
    }
    let _mig_flag_guard = MigrateFlagGuard(&state.all_nodes.migrating);

    let _ = state.engine.cancel_test().await;
    let _ = state.all_nodes.cancel_sync().await;
    state.engine.wait_test_idle().await?;
    state.all_nodes.wait_sync_idle().await?;

    // Acquire exclusive migration lock so all prior readers exited and no new sync/test/write can enter
    let _mig_write = tokio::time::timeout(
        Duration::from_secs(12),
        state.all_nodes.storage_migrate_lock.write(),
    )
    .await
    .map_err(|_| "当前仍有缓存读写任务在运行，请稍后再切换保存位置".to_string())?;

    // Hold flush lock during context bump, final dirty flush, validation, migration, and settings save
    let _flush_guard = state.all_nodes.results_flush_lock.lock().await;
    state.all_nodes.context_gen.fetch_add(1, Ordering::SeqCst);

    let (old_base, default_base, _) = AllNodesManager::effective_base_dir(&state).await;
    state
        .all_nodes
        .flush_dirty_into_base_holding_lock(&old_base)
        .await?;

    let engine_dir = state.engine.directory().to_path_buf();
    let default_for_check = default_base.clone();
    let raw = customDir.unwrap_or_default();
    let validated = tokio::task::spawn_blocking(move || {
        validate_custom_storage_dir(&raw, &engine_dir, &default_for_check)
    })
    .await
    .map_err(|e| format!("校验保存位置失败: {e}"))??;

    let (new_base, new_setting) = match validated {
        Some(dir) => (dir.clone(), Some(dir.to_string_lossy().into_owned())),
        None => (default_base.clone(), None),
    };

    let mut migrated_files = 0u64;
    if migrate.unwrap_or(true) && !is_same_dir_path(&old_base, &new_base) {
        let old_clone = old_base.clone();
        let new_clone = new_base.clone();
        migrated_files =
            tokio::task::spawn_blocking(move || migrate_cache_files(&old_clone, &new_clone))
                .await
                .map_err(|e| format!("迁移节点缓存失败: {e}"))??;
    }

    update_settings(&state, move |current| {
        let mut next = current.clone();
        next.nodes_cache_dir = new_setting;
        next
    })
    .await?;
    state.all_nodes.clear_memory_context_holding_flush_lock().await;
    drop(_flush_guard);

    Ok(build_storage_info(&state, Some(migrated_files)).await)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorSyncInfo {
    pub enabled: bool,
    pub origin: String,
    pub sync_upstream_token: bool,
    pub admin_username: String,
    pub has_session: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MirrorSyncSaveInput {
    pub enabled: bool,
    pub origin: String,
    pub sync_upstream_token: Option<bool>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub clear: bool,
}

fn build_mirror_sync_info(data_dir: &Path, cfg: Option<&MirrorSyncConfig>) -> MirrorSyncInfo {
    let Some(c) = cfg else {
        return MirrorSyncInfo {
            enabled: false,
            origin: String::new(),
            sync_upstream_token: true,
            admin_username: String::new(),
            has_session: false,
        };
    };
    let origin_str = c.origin.as_deref().unwrap_or("").trim().to_string();
    let has_session = if !origin_str.is_empty() {
        normalize_api_origin(&origin_str)
            .ok()
            .filter(|u| !is_default_origin(u))
            .map(|u| {
                restore_mirror_admin_session(data_dir, &u).is_some()
                    || (!c.admin_username.as_deref().unwrap_or("").is_empty()
                        && crate::api::restore_mirror_admin_password(data_dir, &u).is_some())
            })
            .unwrap_or(false)
    } else {
        false
    };
    MirrorSyncInfo {
        enabled: c.enabled && !origin_str.is_empty(),
        origin: origin_str,
        sync_upstream_token: c.sync_upstream_token,
        admin_username: c.admin_username.clone().unwrap_or_default(),
        has_session,
    }
}

fn classify_mirror_trigger_status(
    status: u16,
    origin: &str,
    is_explicit: bool,
    body_error: Option<&str>,
) -> Value {
    match status {
        200 | 202 => json!({
            "triggered": true,
            "alreadyRunning": false,
            "origin": origin,
            "message": "已同步触发自建服源站同步"
        }),
        409 => json!({
            "triggered": true,
            "alreadyRunning": true,
            "origin": origin,
            "message": "自建服源站同步已在运行中"
        }),
        401 | 403 => {
            if is_explicit {
                json!({
                    "triggered": false,
                    "authExpired": true,
                    "origin": origin,
                    "error": "自建服管理员会话已失效，请在设置中重新登录绑定"
                })
            } else {
                json!({ "triggered": false, "reason": "not_admin" })
            }
        }
        404 if !is_explicit => json!({ "triggered": false, "reason": "not_admin" }),
        _ => {
            let detail = body_error
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("HTTP {status}"));
            json!({
                "triggered": false,
                "origin": origin,
                "error": format!("联动触发自建服失败：{detail}")
            })
        }
    }
}

#[tauri::command]
pub async fn mcii_mirror_sync_info(state: State<'_, AppState>) -> Result<MirrorSyncInfo, String> {
    let cfg = state.settings.lock().await.mirror_sync.clone();
    Ok(build_mirror_sync_info(&state.data_dir, cfg.as_ref()))
}

#[tauri::command]
pub async fn mcii_mirror_sync_save(
    state: State<'_, AppState>,
    input: MirrorSyncSaveInput,
) -> Result<MirrorSyncInfo, String> {
    if input.clear {
        let prev_origin = state
            .settings
            .lock()
            .await
            .mirror_sync
            .as_ref()
            .and_then(|c| c.origin.clone());
        if let Some(raw) = prev_origin.or_else(|| {
            let t = input.origin.trim();
            (!t.is_empty()).then(|| t.to_string())
        }) {
            if let Ok(url) = normalize_api_origin(&raw) {
                save_mirror_admin_session(&state.data_dir, &url, None).await?;
                crate::api::save_mirror_admin_password(&state.data_dir, &url, None).await?;
            }
        }
        update_settings(&state, |current| {
            let mut next = current.clone();
            next.mirror_sync = None;
            next
        })
        .await?;
        return Ok(build_mirror_sync_info(&state.data_dir, None));
    }

    let raw_origin = input.origin.trim();
    if raw_origin.is_empty() {
        return Err("请填写自建服务器 HTTPS 地址".to_string());
    }
    let parsed_origin = normalize_api_origin(raw_origin)?;
    if is_default_origin(&parsed_origin) {
        return Err("联动目标不能为官方源站，请填写你的自建服务器 HTTPS 地址".to_string());
    }
    let origin_str = parsed_origin.origin().ascii_serialization();
    let username = input
        .username
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let password = input
        .password
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let mut token = restore_mirror_admin_session(&state.data_dir, &parsed_origin);
    if let (Some(user), Some(pass)) = (username.as_deref(), password.as_deref()) {
        let login_url = parsed_origin
            .join("/api/admin/login")
            .map_err(|_| "自建服登录地址无效".to_string())?;
        let resp = crate::api::send_http_smart(
            &state,
            Method::POST,
            &login_url,
            reqwest::header::HeaderMap::new(),
            Some(&json!({ "username": user, "password": pass })),
            Duration::from_secs(12),
            true,
        )
        .await
        .map_err(|e| format!("无法连接自建服（{origin_str}）：{e}"))?;
        let status = resp.status().as_u16();
        let body = resp.json::<Value>().await.unwrap_or(Value::Null);
        if !(200..300).contains(&status) {
            let msg = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("管理员账号或密码不正确");
            return Err(format!("自建服管理员登录失败：{msg}"));
        }
        let new_token = body
            .get("token")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "自建服未返回管理员会话凭证".to_string())?
            .to_string();
        save_mirror_admin_session(&state.data_dir, &parsed_origin, Some(&new_token)).await?;
        crate::api::save_mirror_admin_password(&state.data_dir, &parsed_origin, Some(pass)).await?;
        token = Some(new_token);
    }

    if input.enabled {
        let tok = token
            .as_deref()
            .ok_or_else(|| "请填写自建服管理员账号和密码以完成绑定".to_string())?;
        let check_url = parsed_origin
            .join("/api/admin/upstream-sync")
            .map_err(|_| "自建服同步接口地址无效".to_string())?;
        let mut hdrs = reqwest::header::HeaderMap::new();
        if let Ok(val) = reqwest::header::HeaderValue::from_str(&format!("Bearer {tok}")) {
            hdrs.insert(reqwest::header::AUTHORIZATION, val);
        }
        let resp = crate::api::send_http_smart(
            &state,
            Method::GET,
            &check_url,
            hdrs,
            None,
            Duration::from_secs(12),
            true,
        )
        .await
        .map_err(|e| format!("校验自建服源站同步接口失败：{e}"))?;
        let status = resp.status().as_u16();
        if status == 401 || status == 403 {
            return Err("自建服管理员会话无权访问源站同步接口，请重新登录管理员账号".to_string());
        }
        if status == 404 {
            return Err("自建服尚未启用 /api/admin/upstream-sync 源站同步模块".to_string());
        }
        if !(200..300).contains(&status) {
            let body = resp.json::<Value>().await.unwrap_or(Value::Null);
            let msg = body
                .get("error")
                .and_then(Value::as_str)
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("HTTP {status}"));
            return Err(format!("校验自建服源站同步接口失败：{msg}"));
        }
    }

    let sync_token_val = input.sync_upstream_token.unwrap_or(true);
    let saved = update_settings(&state, move |current| {
        let prev_user = current
            .mirror_sync
            .as_ref()
            .and_then(|c| c.admin_username.clone());
        let mut next = current.clone();
        next.mirror_sync = Some(MirrorSyncConfig {
            enabled: input.enabled,
            origin: Some(origin_str.clone()),
            sync_upstream_token: sync_token_val,
            admin_username: username.clone().or(prev_user),
        });
        next
    })
    .await?;

    Ok(build_mirror_sync_info(
        &state.data_dir,
        saved.mirror_sync.as_ref(),
    ))
}

async fn login_mirror_admin_for_reauth(
    state: &AppState,
    origin: &Url,
    username: &str,
    password: &str,
) -> Result<String, String> {
    let login_url = origin
        .join("/api/admin/login")
        .map_err(|_| "自建服登录地址无效".to_string())?;
    let resp = crate::api::send_http_smart(
        state,
        Method::POST,
        &login_url,
        reqwest::header::HeaderMap::new(),
        Some(&json!({ "username": username, "password": password })),
        Duration::from_secs(12),
        true,
    )
    .await
    .map_err(|e| format!("无法连接自建服：{e}"))?;
    let status = resp.status().as_u16();
    let body = resp.json::<Value>().await.unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        let msg = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("管理员账号或密码不正确");
        return Err(format!("自建服自动重登失败：{msg}"));
    }
    let new_token = body
        .get("token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "自建服未返回管理员会话凭证".to_string())?
        .to_string();
    save_mirror_admin_session(&state.data_dir, origin, Some(&new_token)).await?;
    Ok(new_token)
}

#[tauri::command]
pub async fn mcii_mirror_sync_trigger(
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<Value, String> {
    let force_val = force.unwrap_or(false);
    let (current_origin, current_session) = {
        let guard = state.session.lock().await;
        (state.effective_origin(), guard.clone())
    };
    let cfg_opt = state.settings.lock().await.mirror_sync.clone();

    let mut auto_reauth_creds: Option<(String, String)> = None;
    let (target_origin, mut target_token, sync_token, is_explicit) =
        if let Some(cfg) = cfg_opt.filter(|c| c.enabled && c.origin.as_deref().is_some_and(|s| !s.trim().is_empty())) {
            let raw = cfg.origin.unwrap_or_default();
            let Ok(url) = normalize_api_origin(&raw) else {
                return Ok(json!({
                    "triggered": false,
                    "origin": raw,
                    "error": "联动触发自建服失败：地址格式无效"
                }));
            };
            if is_default_origin(&url) {
                return Ok(json!({
                    "triggered": false,
                    "origin": url.origin().ascii_serialization(),
                    "error": "联动触发自建服失败：目标不能为官方源站"
                }));
            }
            if let (Some(u), Some(p)) = (
                cfg.admin_username.as_deref().filter(|s| !s.is_empty()),
                crate::api::restore_mirror_admin_password(&state.data_dir, &url),
            ) {
                auto_reauth_creds = Some((u.to_string(), p));
            }
            let tok = match restore_mirror_admin_session(&state.data_dir, &url) {
                Some(t) => t,
                None => {
                    if let Some((ref u, ref p)) = auto_reauth_creds {
                        match login_mirror_admin_for_reauth(&state, &url, u, p).await {
                            Ok(fresh) => fresh,
                            Err(err) => {
                                return Ok(json!({
                                    "triggered": false,
                                    "authExpired": true,
                                    "origin": url.origin().ascii_serialization(),
                                    "error": err
                                }));
                            }
                        }
                    } else {
                        return Ok(json!({
                            "triggered": false,
                            "authExpired": true,
                            "origin": url.origin().ascii_serialization(),
                            "error": "自建服管理员会话已失效，请在设置中重新登录绑定"
                        }));
                    }
                }
            };
            (url, tok, cfg.sync_upstream_token, true)
        } else if !is_default_origin(&current_origin) {
            if let Some(tok) = current_session.clone() {
                (current_origin.clone(), tok, false, false)
            } else {
                return Ok(json!({ "triggered": false, "reason": "disabled" }));
            }
        } else {
            return Ok(json!({ "triggered": false, "reason": "disabled" }));
        };

    let origin_str = target_origin.origin().ascii_serialization();

    let send_upstream_token_and_run = |tok: &str| {
        let state_ref = &state;
        let target_origin_ref = &target_origin;
        let current_origin_ref = &current_origin;
        let current_session_ref = &current_session;
        let tok_owned = tok.to_string();
        async move {
            let mut hdrs = reqwest::header::HeaderMap::new();
            if let Ok(val) = reqwest::header::HeaderValue::from_str(&format!("Bearer {tok_owned}")) {
                hdrs.insert(reqwest::header::AUTHORIZATION, val);
            }
            if is_explicit && sync_token && is_default_origin(current_origin_ref) {
                if let Some(official_tok) = current_session_ref.as_deref() {
                    if let Ok(put_url) = target_origin_ref.join("/api/admin/upstream-sync") {
                        let _ = crate::api::send_http_smart(
                            state_ref,
                            Method::PUT,
                            &put_url,
                            hdrs.clone(),
                            Some(&json!({ "upstreamToken": official_tok })),
                            Duration::from_secs(10),
                            true,
                        )
                        .await;
                    }
                }
            }
            let run_url = target_origin_ref
                .join("/api/admin/upstream-sync/run")
                .map_err(|_| "接口地址无效".to_string())?;
            crate::api::send_http_smart(
                state_ref,
                Method::POST,
                &run_url,
                hdrs,
                Some(&json!({ "force": force_val })),
                Duration::from_secs(15),
                true,
            )
            .await
            .map_err(|e| e.to_string())
        }
    };

    let mut resp = match send_upstream_token_and_run(&target_token).await {
        Ok(r) => r,
        Err(e) => {
            return Ok(json!({
                "triggered": false,
                "origin": origin_str,
                "error": format!("联动触发自建服失败：{e}")
            }))
        }
    };

    let mut status = resp.status().as_u16();
    if is_explicit && (status == 401 || status == 403) {
        if let Some((ref u, ref p)) = auto_reauth_creds {
            if let Ok(fresh_tok) = login_mirror_admin_for_reauth(&state, &target_origin, u, p).await {
                target_token = fresh_tok;
                if let Ok(retry_resp) = send_upstream_token_and_run(&target_token).await {
                    resp = retry_resp;
                    status = resp.status().as_u16();
                }
            }
        }
    }
    if is_explicit && (status == 401 || status == 403) {
        // Only clear standalone mirror-admin-*.enc if it still matches target_token (do not wipe newly saved session)
        crate::api::clear_mirror_admin_session_if_matches(
            &state.data_dir,
            &target_origin,
            &target_token,
        )
        .await;
    }
    let body = resp.json::<Value>().await.unwrap_or(Value::Null);
    let body_err = body.get("error").and_then(Value::as_str);
    Ok(classify_mirror_trigger_status(
        status,
        &origin_str,
        is_explicit,
        body_err,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_source(id: &str, rank_score: i64, is_mine: bool, is_full: bool) -> SourceMeta {
        SourceMeta {
            id: id.into(),
            title: format!("Source {id}"),
            kind: "list".into(),
            version: 1,
            provider: "Provider".into(),
            provider_id: if is_mine { "1" } else { "2" }.into(),
            is_mine,
            is_private: false,
            shared_with_me: false,
            max_users: if is_full { Some(10) } else { None },
            active_users: if is_full { 10 } else { 0 },
            is_full,
            rank_score,
            fetched_at: None,
            node_count: 1,
        }
    }

    fn build_test_index() -> AllNodesIndex {
        let mut sources = HashMap::new();
        sources.insert("s1".into(), sample_source("s1", 100, false, true)); // full
        sources.insert("s2".into(), sample_source("s2", 300, false, false)); // best non-full
        sources.insert("s3".into(), sample_source("s3", 500, false, false));

        let mut node_configs = HashMap::new();
        for nid in ["n1", "n2", "n3", "n4", "n5"] {
            node_configs.insert(
                nid.into(),
                Arc::new(json!({
                    "name": format!("Node-{nid}"),
                    "type": if nid == "n4" { "vmess" } else { "vless" },
                    "server": format!("{nid}.example.com"),
                    "port": 443
                })),
            );
        }

        let make_row = |sid: &str, nid: &str, proto: &str, country: Option<&str>| IndexedRow {
            row_key: format!("{sid}:{nid}"),
            node_id: nid.into(),
            source_id: sid.into(),
            name: format!("Node-{nid}"),
            name_lower: format!("node-{nid}"),
            protocol: proto.into(),
            server: format!("{nid}.example.com"),
            server_lower: format!("{nid}.example.com"),
            port: 443,
            catalog_country: country.map(ToString::to_string),
            catalog_quality: None,
        };

        let rows = vec![
            make_row("s1", "n1", "vless", Some("JP")), // dup n1 (full)
            make_row("s2", "n1", "vless", Some("JP")), // dup n1 (non-full, should win prelim)
            make_row("s2", "n2", "vless", Some("JP")), // same exitIp as n1 (slower)
            make_row("s3", "n3", "vless", Some("US")), // untested
            make_row("s3", "n4", "vmess", Some("JP")), // failed
            make_row("s1", "n5", "vless", Some("SG")), // pass from full source
        ];
        let mut row_index = HashMap::new();
        for (i, r) in rows.iter().enumerate() {
            row_index.insert(r.row_key.clone(), i);
        }

        AllNodesIndex {
            origin_hash: "abc".into(),
            user_id: "1".into(),
            last_synced_at: Some("2026-12-21T00:00:00.000Z".into()),
            favorite_provider_ids: HashSet::new(),
            sources,
            node_configs,
            rows,
            row_index,
        }
    }

    fn build_test_results() -> HashMap<String, StoredTestResult> {
        let mut m = HashMap::new();
        // n1 and n2 share exit IP 203.0.113.10 (one mapped IPv6!)
        m.insert(
            "n1".into(),
            StoredTestResult {
                id: "n1".into(),
                outcome: "pass".into(),
                delay: Some(80),
                exit_ip: Some("203.0.113.10".into()),
                exit_country: Some("JP".into()),
                ip_quality: Some(StoredIpQuality {
                    network: "hosting".into(),
                    quality_score: Some(75),
                }),
                tested_at: Some(100),
            },
        );
        m.insert(
            "n2".into(),
            StoredTestResult {
                id: "n2".into(),
                outcome: "pass".into(),
                delay: Some(120),
                exit_ip: Some("::ffff:203.0.113.10".into()),
                exit_country: Some("JP".into()),
                ip_quality: Some(StoredIpQuality {
                    network: "residential".into(),
                    quality_score: Some(95),
                }),
                tested_at: Some(100),
            },
        );
        m.insert(
            "n4".into(),
            StoredTestResult {
                id: "n4".into(),
                outcome: "fail".into(),
                delay: None,
                exit_ip: None,
                exit_country: None,
                ip_quality: None,
                tested_at: Some(100),
            },
        );
        m.insert(
            "n5".into(),
            StoredTestResult {
                id: "n5".into(),
                outcome: "pass".into(),
                delay: Some(50),
                exit_ip: None, // pass without exitIp must be kept during exitIpDedup
                exit_country: Some("SG".into()),
                ip_quality: None,
                tested_at: Some(100),
            },
        );
        m
    }

    #[test]
    fn preliminary_dedup_picks_non_full_and_counts_duplicates() {
        let index = build_test_index();
        let results = build_test_results();
        let q = AllNodesQuery {
            preliminary_dedup: Some(true),
            exit_ip_dedup: false,
            ..Default::default()
        };
        let resp = execute_query(&index, &results, &q, true, false);
        assert_eq!(resp.stats.preliminary_dedup_removed, 1);
        assert_eq!(resp.stats.total_count, 5);
        assert_eq!(
            resp.stats.total_count,
            resp.stats.available_count + resp.stats.unavailable_count + resp.stats.untested_count
        );
        let n1 = resp.items.iter().find(|it| it.node_id == "n1").unwrap();
        assert_eq!(n1.source_id, "s2");
        assert_eq!(n1.duplicate_source_count, 2);
    }

    #[test]
    fn exit_ip_dedup_picks_lowest_delay_and_keeps_untested_fail_and_missing_ip() {
        let index = build_test_index();
        let results = build_test_results();
        let q = AllNodesQuery {
            preliminary_dedup: Some(true),
            exit_ip_dedup: true,
            ..Default::default()
        };
        let resp = execute_query(&index, &results, &q, true, false);
        assert_eq!(resp.stats.exit_ip_dedup_removed, 1);
        assert_eq!(resp.stats.unique_exit_ips_count, 1);
        assert_eq!(resp.stats.total_count, 4); // n1 (wins IP), n3 (untested), n4 (fail), n5 (no exitIp)
        let n1 = resp.items.iter().find(|it| it.node_id == "n1").unwrap();
        assert_eq!(n1.same_exit_ip_count, 2);
        assert_eq!(n1.same_exit_ip_kept_count, 1);
        assert!(resp.items.iter().all(|it| it.node_id != "n2"));
        assert!(resp.items.iter().any(|it| it.node_id == "n3"));
        assert!(resp.items.iter().any(|it| it.node_id == "n4"));
        assert!(resp.items.iter().any(|it| it.node_id == "n5"));
    }

    #[test]
    fn entry_network_uses_ip_prefixes_and_registrable_domains() {
        let v4 = entry_network("192.0.2.1");
        assert_eq!(v4, Some(EntryNetwork::Ipv4([192, 0, 2])));
        assert_eq!(v4, entry_network("[::ffff:192.0.2.254]"));
        let v6 = entry_network("[2001:DB8:1:ffff::1]");
        assert_eq!(v6, Some(EntryNetwork::Ipv6([0x2001, 0xdb8, 1])));
        assert_eq!(v6, entry_network("2001:db8:1::2"));
        assert_ne!(v6, entry_network("2001:db8:2::1"));
        for (host, domain) in [
            ("Edge.Example.CO.UK.", "example.co.uk"),
            ("a.bücher.example", "xn--bcher-kva.example"),
            ("a.example.公司.cn", "example.xn--55qx5d.cn"),
            ("a.example.github.io", "example.github.io"),
            ("GitHub.IO", "github.io"),
            ("Intranet.", "intranet"),
            ("a.example.test.ck", "example.test.ck"),
            ("a.www.ck", "www.ck"),
        ] {
            assert_eq!(entry_network(host), Some(EntryNetwork::Domain(domain.into())));
        }
        for host in ["", "a..example.com", "bad host", "[example.com]", "999.0.0.1"] {
            assert_eq!(entry_network(host), None);
        }
    }

    fn same_exit_fixture() -> (AllNodesIndex, HashMap<String, StoredTestResult>) {
        let mut index = build_test_index();
        let mut results = build_test_results();
        index.sources.get_mut("s1").unwrap().is_full = false;
        // n1 and n2 share a domain and protocol. n4 uses that domain with VMess.
        results.get_mut("n2").unwrap().exit_country = Some("US".into());
        for (key, server, delay) in [
            ("s3:n3", "192.0.2.1", 130),
            ("s3:n4", "n4.example.com", 140),
            ("s1:n5", "[2001:db8::1]", 150),
        ] {
            let row = &mut index.rows[index.row_index[key]];
            row.server = server.into();
            row.server_lower = server.into();
            let config = Arc::make_mut(index.node_configs.get_mut(&row.node_id).unwrap());
            config["server"] = json!(server);
            results.insert(
                row.node_id.clone(),
                StoredTestResult {
                    id: row.node_id.clone(),
                    delay: Some(delay),
                    exit_country: None,
                    ..results["n1"].clone()
                },
            );
        }
        (index, results)
    }

    #[test]
    fn exit_ip_keep_selects_the_same_distinct_routes_for_list_pick_and_test() {
        let (index, results) = same_exit_fixture();
        let expected = ["n1", "n3", "n4", "n5"];
        for (keep, count) in [("1", 1), ("2", 2), ("3", 3), ("all", 4), ("4", 1)] {
            let q = serde_json::from_value(json!({
                "exitIpDedup": true, "exitIpKeep": keep
            })).unwrap();
            let resp = execute_query(&index, &results, &q, true, false);
            let ids: Vec<_> = resp.items.iter().map(|r| r.node_id.as_str()).collect();
            assert_eq!(ids, expected[..count], "keep={keep}");
            assert_eq!(resp.stats.preliminary_dedup_removed, 1);
            assert_eq!(resp.stats.exit_ip_dedup_removed, 5 - count);
            assert_eq!(resp.stats.unique_exit_ips_count, 1);
            assert!(resp.items.iter().all(|r| {
                r.same_exit_ip_count == 5 && r.same_exit_ip_kept_count == count
            }));
            assert_eq!(json!(resp.items[0])["sameExitIpKeptCount"], count);

            let picked = pick_available_rows(&index, &results, Some(&q), "filtered_all", None);
            let keys: Vec<_> = resp.items.iter().map(|r| r.row_key.as_str()).collect();
            assert_eq!(picked.row_keys, keys);
            let resolved = resolve_rows_from_index(&index, &results, &picked.row_keys);
            assert_eq!(resolved.total_nodes, count);
            let targets = select_unique_node_ids_for_test(&index, &results, Some(&q), "filtered_all", None);
            assert_eq!(targets, ids);
        }
    }

    #[test]
    fn exit_ip_keep_all_ignores_ports_and_sources_but_keeps_unknown_entries() {
        let (mut index, mut results) = same_exit_fixture();
        index.rows[index.row_index["s2:n2"]].port = 8443;
        results.get_mut("n2").unwrap().exit_ip = Some("[::ffff:203.0.113.10]".into());
        results.get_mut("n4").unwrap().exit_ip = Some("invalid".into());
        for key in ["s3:n3", "s1:n5"] {
            index.rows[index.row_index[key]].server.clear();
        }
        let q = AllNodesQuery {
            preliminary_dedup: Some(false),
            exit_ip_dedup: true,
            exit_ip_keep: "all".into(),
            ..Default::default()
        };
        let resp = execute_query(&index, &results, &q, true, false);
        assert_eq!(resp.stats.exit_ip_dedup_removed, 2);
        assert_eq!(resp.stats.unique_exit_ips_count, 1);
        assert_eq!(resp.items.len(), 4);
        let first = &resp.items[0];
        assert_eq!(first.row_key, "s2:n1");
        assert_eq!((first.same_exit_ip_count, first.same_exit_ip_kept_count), (5, 3));
    }

    #[test]
    fn exit_ip_removals_count_the_country_of_each_discarded_row() {
        let (index, results) = same_exit_fixture();
        for (country, visible, removed) in [("JP", 2, 0), ("US", 1, 1), ("SG", 0, 1)] {
            let q = AllNodesQuery {
                countries: vec![country.into()],
                exit_ip_dedup: true,
                exit_ip_keep: "3".into(),
                ..Default::default()
            };
            let resp = execute_query(&index, &results, &q, true, false);
            assert_eq!(resp.stats.total_count, visible);
            assert_eq!(resp.stats.exit_ip_dedup_removed, removed);
            assert_eq!(resp.countries.iter().map(|c| c.count).sum::<usize>(), 3);
            assert!(resp.items.iter().all(|r| r.same_exit_ip_kept_count == 3));
        }
    }

    #[test]
    fn four_state_status_filter_preserves_stats_identity() {
        let index = build_test_index();
        let results = build_test_results();
        for (mode, expected_filtered) in [
            ("all", 5usize),
            ("hide_failed", 4usize),
            ("only_available", 3usize),
            ("only_untested", 1usize),
        ] {
            let q = AllNodesQuery {
                preliminary_dedup: Some(true),
                status_filter: mode.into(),
                ..Default::default()
            };
            let resp = execute_query(&index, &results, &q, true, false);
            assert_eq!(resp.stats.total_count, 5);
            assert_eq!(resp.stats.available_count, 3);
            assert_eq!(resp.stats.unavailable_count, 1);
            assert_eq!(resp.stats.untested_count, 1);
            assert_eq!(resp.filtered_count, expected_filtered, "mode={mode}");
            assert_eq!(resp.items.len(), expected_filtered, "mode={mode}");
        }
    }

    #[test]
    fn pick_available_strictly_selects_local_pass_and_non_full() {
        let index = build_test_index();
        let results = build_test_results();
        let q = AllNodesQuery {
            preliminary_dedup: Some(true),
            exit_ip_dedup: true,
            ..Default::default()
        };
        let picked = pick_available_rows(&index, &results, Some(&q), "filtered_all", None);
        assert_eq!(picked.row_keys, vec!["s2:n1".to_string()]);
        assert_eq!(picked.count, 1);
        assert_eq!(picked.skipped_full_count, 1); // s1:n5 skipped because full

        let page_pick = pick_available_rows(
            &index,
            &results,
            Some(&q),
            "page",
            Some(&["s3:n3".to_string(), "s3:n4".to_string(), "s2:n1".to_string()]),
        );
        assert_eq!(page_pick.row_keys, vec!["s2:n1".to_string()]);
        assert_eq!(page_pick.count, 1);
    }

    #[test]
    fn merge_stored_result_rejects_older_timestamp_even_without_exit_ip() {
        let mut map = HashMap::new();
        map.insert(
            "n1".into(),
            StoredTestResult {
                id: "n1".into(),
                outcome: "pass".into(),
                delay: Some(80),
                exit_ip: Some("203.0.113.10".into()),
                exit_country: Some("JP".into()),
                ip_quality: None,
                tested_at: Some(200),
            },
        );
        merge_stored_result(
            &mut map,
            StoredTestResult {
                id: "n1".into(),
                outcome: "fail".into(),
                delay: None,
                exit_ip: None,
                exit_country: None,
                ip_quality: None,
                tested_at: Some(100),
            },
        );
        let cur = map.get("n1").unwrap();
        assert_eq!(cur.outcome, "pass");
        assert_eq!(cur.exit_ip.as_deref(), Some("203.0.113.10"));
        assert_eq!(cur.tested_at, Some(200));
    }

    #[test]
    fn per_account_sources_dir_and_version_mismatch_and_distinct_names() {
        let tmp = std::env::temp_dir().join(format!("mcii-allnodes-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let u1_dir = AllNodesManager::sources_dir(&tmp, "101");
        let u2_dir = AllNodesManager::sources_dir(&tmp, "202");
        assert_ne!(u1_dir, u2_dir);

        let src_u1 = CachedSourceFile {
            id: "s1".into(),
            version: 1,
            fetched_at: None,
            nodes: vec![CachedNodeEntry {
                id: "shared-node".into(),
                config: json!({"name":"Alpha Name","type":"vless","server":"a.example.com","port":443}),
            }],
            exit_regions: HashMap::new(),
        };
        let src_s2 = CachedSourceFile {
            id: "s2".into(),
            version: 1,
            fetched_at: None,
            nodes: vec![CachedNodeEntry {
                id: "shared-node".into(),
                config: json!({"name":"Beta Name","type":"vless","server":"a.example.com","port":443}),
            }],
            exit_regions: HashMap::new(),
        };
        write_json_atomic(&u1_dir.join("s1.json"), &src_u1).unwrap();
        write_json_atomic(&u1_dir.join("s2.json"), &src_s2).unwrap();

        let idx = build_index_from_sources(
            &tmp,
            "ohash",
            "101",
            vec![
                SourceMeta { version: 2, ..sample_source("s1", 100, false, false) }, // mismatch: disk is v1
                sample_source("s2", 200, false, false),
            ],
            HashSet::new(),
            None,
        );
        // Version matches disk body (v1), not stale catalog v2
        assert_eq!(idx.sources.get("s1").unwrap().version, 1);
        // Preliminary dedup off -> each row keeps its own node name in config & row
        let q = AllNodesQuery {
            preliminary_dedup: Some(false),
            ..Default::default()
        };
        let resp = execute_query(&idx, &HashMap::new(), &q, true, false);
        let alpha = resp.items.iter().find(|it| it.source_id == "s1").unwrap();
        let beta = resp.items.iter().find(|it| it.source_id == "s2").unwrap();
        assert_eq!(alpha.name, "Alpha Name");
        assert_eq!(alpha.config["name"], "Alpha Name");
        assert_eq!(beta.name, "Beta Name");
        assert_eq!(beta.config["name"], "Beta Name");
        // Resolving also preserves each source's own name
        let resolved = resolve_rows_from_index(&idx, &HashMap::new(), &["s1:shared-node".into(), "s2:shared-node".into()]);
        let r_s1 = resolved.sources.iter().find(|s| s.id == "s1").unwrap();
        let r_s2 = resolved.sources.iter().find(|s| s.id == "s2").unwrap();
        assert_eq!(r_s1.nodes[0].config["name"], "Alpha Name");
        assert_eq!(r_s2.nodes[0].config["name"], "Beta Name");

        // User 202 cannot see User 101's cached source files
        let idx_u2 = build_index_from_sources(
            &tmp,
            "ohash",
            "202",
            vec![sample_source("s1", 100, false, false)],
            HashSet::new(),
            None,
        );
        assert!(idx_u2.rows.is_empty());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn catalog_completeness_and_availability_score_merge() {
        assert!(is_catalog_complete(true, 10, Some(10)));
        assert!(!is_catalog_complete(true, 5, Some(10))); // early empty page
        assert!(!is_catalog_complete(false, 10, Some(10)));
        assert!(is_catalog_complete(true, 3, None));

        let mut merged = BTreeMap::new();
        merged.insert("s1".into(), sample_source("s1", 100, false, false));
        let mut avail = HashMap::new();
        avail.insert("s1".into(), 4321);
        apply_availability_scores(&mut merged, &avail);
        assert_eq!(merged.get("s1").unwrap().rank_score, 4321);
    }

    #[tokio::test]
    async fn stale_context_gen_drops_late_results_and_failed_flush_keeps_dirty() {
        let tmp = std::env::temp_dir().join(format!("mcii-ctx-test-{}", now_ms()));
        let mgr = AllNodesManager::new();
        mgr.ensure_results_loaded(&tmp, "oh1", "u1").await;
        let stale_ctx = AllNodesContextSnapshot {
            gen: mgr.context_gen.load(Ordering::SeqCst),
            origin_hash: "oh1".into(),
            user_id: "u1".into(),
            root: tmp.clone(),
        };
        // Simulate account switch -> reset_context bumps gen and loads u2
        mgr.reset_context().await;
        mgr.ensure_results_loaded(&tmp, "oh1", "u2").await;

        let late_sample = vec![TestResult {
            id: "node-stale".into(),
            outcome: "pass".into(),
            delay: Some(42),
            exit_ip: Some("203.0.113.99".into()),
            exit_country: Some("JP".into()),
            ip_quality: None,
            tested_at: Some(200),
        }];
        mgr.record_results_for_ctx(&stale_ctx, &late_sample, true)
            .await
            .unwrap();
        assert!(mgr.results.lock().await.map.is_empty());

        // Simulate disk write failure by occupying target file path with a directory
        let active_ctx = AllNodesContextSnapshot {
            gen: mgr.context_gen.load(Ordering::SeqCst),
            origin_hash: "oh1".into(),
            user_id: "u2".into(),
            root: tmp.clone(),
        };
        let target_file = AllNodesManager::results_path(&tmp, "u2");
        std::fs::create_dir_all(&target_file).unwrap();
        let err = mgr
            .record_results_for_ctx(&active_ctx, &late_sample, true)
            .await;
        assert!(err.is_err());
        assert_eq!(mgr.results.lock().await.dirty_since_flush, 1);

        // Remove blocking directory -> retry flush succeeds and clears dirty counter
        std::fs::remove_dir_all(&target_file).unwrap();
        mgr.record_results_for_ctx(&active_ctx, &[], true)
            .await
            .unwrap();
        assert_eq!(mgr.results.lock().await.dirty_since_flush, 0);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn infers_country_from_flag_emoji_zh_keywords_and_bounded_codes() {
        assert_eq!(infer_country_from_name("🇬🇧 伦敦 01").as_deref(), Some("GB"));
        assert_eq!(infer_country_from_name("🇺🇸 US Node").as_deref(), Some("US"));
        assert_eq!(infer_country_from_name("专线-阿尔巴尼亚-10").as_deref(), Some("AL"));
        assert_eq!(infer_country_from_name("罗马尼亚高速").as_deref(), Some("RO"));
        assert_eq!(infer_country_from_name("意大利罗马").as_deref(), Some("IT"));
        assert_eq!(infer_country_from_name("[UK]-03").as_deref(), Some("GB"));
        assert_eq!(infer_country_from_name("SS-HTTP-Relay"), None); // Does not misclassify SS/HTTP
    }

    #[test]
    fn storage_validate_stats_and_migrate_cache_files() {
        let root = std::env::temp_dir().join(format!("mcii-storage-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let default_dir = root.join("default-cache");
        let custom_dir = root.join("custom-cache");
        let engine_dir = root.join("mihomo-bin");
        std::fs::create_dir_all(&engine_dir).unwrap();

        // Reject drive root and engine dir
        assert!(validate_custom_storage_dir(
            &engine_dir.to_string_lossy(),
            &engine_dir,
            &default_dir
        )
        .is_err());
        assert!(validate_custom_storage_dir("relative/dir", &engine_dir, &default_dir).is_err());
        assert_eq!(
            validate_custom_storage_dir("", &engine_dir, &default_dir).unwrap(),
            None
        );
        assert_eq!(
            validate_custom_storage_dir(&default_dir.to_string_lossy(), &engine_dir, &default_dir)
                .unwrap(),
            None
        );
        assert_eq!(
            validate_custom_storage_dir(&custom_dir.to_string_lossy(), &engine_dir, &default_dir)
                .unwrap(),
            Some(custom_dir.clone())
        );

        // Seed cache files + unrelated file in default_dir
        let origin_dir = default_dir.join("a1b2c3d4e5f6");
        let sources_dir = origin_dir.join("user-1").join("sources");
        std::fs::create_dir_all(&sources_dir).unwrap();
        std::fs::write(origin_dir.join("catalog-user-1.json"), b"{}").unwrap();
        std::fs::write(origin_dir.join("test-results-user-1.json"), b"{\"a\":1}").unwrap();
        std::fs::write(sources_dir.join("src-1.json"), b"{\"nodes\":[]}").unwrap();
        std::fs::write(default_dir.join("unrelated.txt"), b"leave-me").unwrap();

        let (count, bytes) = compute_dir_stats(&default_dir, STORAGE_WALK_MAX_DEPTH);
        assert_eq!(count, 4);
        assert_eq!(bytes, 2 + 7 + 12 + 8);

        let migrated = migrate_cache_files(&default_dir, &custom_dir).unwrap();
        assert_eq!(migrated, 3);
        assert!(custom_dir.join("a1b2c3d4e5f6").join("catalog-user-1.json").exists());
        assert!(custom_dir
            .join("a1b2c3d4e5f6")
            .join("test-results-user-1.json")
            .exists());
        assert!(custom_dir
            .join("a1b2c3d4e5f6")
            .join("user-1")
            .join("sources")
            .join("src-1.json")
            .exists());
        assert!(!custom_dir.join("unrelated.txt").exists());
        // Original files remain untouched
        assert!(default_dir.join("unrelated.txt").exists());
        // Second run is idempotent (0 newly migrated)
        assert_eq!(migrate_cache_files(&default_dir, &custom_dir).unwrap(), 0);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn classify_mirror_trigger_status_matches_contract() {
        let ok = classify_mirror_trigger_status(202, "https://hub.example.com", true, None);
        assert_eq!(ok["triggered"], true);
        assert_eq!(ok["alreadyRunning"], false);

        let running = classify_mirror_trigger_status(409, "https://hub.example.com", true, None);
        assert_eq!(running["triggered"], true);
        assert_eq!(running["alreadyRunning"], true);

        let expired = classify_mirror_trigger_status(401, "https://hub.example.com", true, None);
        assert_eq!(expired["triggered"], false);
        assert_eq!(expired["authExpired"], true);

        let non_admin = classify_mirror_trigger_status(403, "https://hub.example.com", false, None);
        assert_eq!(non_admin["triggered"], false);
        assert_eq!(non_admin["reason"], "not_admin");

        let no_route = classify_mirror_trigger_status(404, "https://hub.example.com", false, None);
        assert_eq!(no_route["reason"], "not_admin");

        let err = classify_mirror_trigger_status(500, "https://hub.example.com", true, Some("boom"));
        assert_eq!(err["triggered"], false);
        assert!(err["error"].as_str().unwrap().contains("boom"));
    }

    #[test]
    fn validate_storage_dir_rejects_parent_dir_traversal_and_drive_root() {
        let root = std::env::temp_dir().join(format!("mcii-val-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let default_dir = root.join("default");
        let engine_dir = root.join("engine");
        std::fs::create_dir_all(&engine_dir).unwrap();

        #[cfg(windows)]
        {
            assert!(validate_custom_storage_dir(r"C:\foo\..", &engine_dir, &default_dir).is_err());
            assert!(validate_custom_storage_dir(r"C:\", &engine_dir, &default_dir).is_err());
        }
        #[cfg(not(windows))]
        {
            assert!(validate_custom_storage_dir("/tmp/..", &engine_dir, &default_dir).is_err());
            assert!(validate_custom_storage_dir("/", &engine_dir, &default_dir).is_err());
        }
        let nested_in_engine = engine_dir.join("sub");
        assert!(validate_custom_storage_dir(
            &nested_in_engine.to_string_lossy(),
            &engine_dir,
            &default_dir
        )
        .is_err());
        assert!(!nested_in_engine.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migrate_cache_files_errors_on_unreadable_source_path() {
        let root = std::env::temp_dir().join(format!("mcii-mig-err-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let old_base = root.join("old-is-file");
        let new_base = root.join("new");
        std::fs::create_dir_all(&root).unwrap();
        // Occupying old_base with a regular file forces read_dir to fail
        std::fs::write(&old_base, b"not-a-dir").unwrap();
        assert!(migrate_cache_files(&old_base, &new_base).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn strip_verbatim_preserves_windows_unc_paths() {
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\UNC\nas\share\mcii-cache")),
            PathBuf::from(r"\\nas\share\mcii-cache")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(Path::new(r"\\?\D:\MCII-Cache")),
            PathBuf::from(r"D:\MCII-Cache")
        );
    }

    #[tokio::test]
    async fn conditional_mirror_session_clear_keeps_newly_rebound_token() {
        let root = std::env::temp_dir().join(format!("mcii-mir-cond-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let origin = Url::parse("https://hub.example.com").unwrap();

        save_mirror_admin_session(&root, &origin, Some("new_fresh_token"))
            .await
            .unwrap();
        // Stale 401 from old_token must NOT wipe new_fresh_token
        crate::api::clear_mirror_admin_session_if_matches(&root, &origin, "old_expired_token").await;
        assert_eq!(
            restore_mirror_admin_session(&root, &origin).as_deref(),
            Some("new_fresh_token")
        );
        // Matching token clears cleanly
        crate::api::clear_mirror_admin_session_if_matches(&root, &origin, "new_fresh_token").await;
        assert_eq!(restore_mirror_admin_session(&root, &origin), None);

        let _ = std::fs::remove_dir_all(&root);
    }
}
