use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::net::{IpAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use tokio::process::Command;
use tokio::sync::{watch, Mutex, Semaphore};
use zip::ZipArchive;

use crate::nodes::NormalizedNode;

pub const VERSION: &str = "v1.19.35";
const ORIGIN: &str = "https://github.com/MetaCubeX/mihomo/releases/download";
const DEFAULT_TEST_URL: &str = "https://www.gstatic.com/generate_204";
const MAX_ARCHIVE_BYTES: usize = 36 * 1024 * 1024;
const MAX_EXE_BYTES: u64 = 65 * 1024 * 1024;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineInfo {
    pub installed: bool,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mirror: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VersionMark {
    version: String,
    hash: String,
    mirror: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TestResult {
    pub id: String,
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delay: Option<i64>,
    #[serde(rename = "exitIp", skip_serializing_if = "Option::is_none")]
    pub exit_ip: Option<String>,
    #[serde(rename = "exitCountry", skip_serializing_if = "Option::is_none")]
    pub exit_country: Option<String>,
    #[serde(rename = "ipQuality", skip_serializing_if = "Option::is_none")]
    pub ip_quality: Option<IpQuality>,
    #[serde(rename = "testedAt", skip_serializing_if = "Option::is_none")]
    pub tested_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProgressEvent {
    pub mode: String,
    pub completed: usize,
    pub total: usize,
}

pub const ENGINE_NOT_INSTALLED: &str = "ENGINE_NOT_INSTALLED";

struct Mirror {
    id: &'static str,
    url: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorProbe {
    id: &'static str,
    first_byte_ms: Option<u64>,
    elapsed_ms: Option<u64>,
}

#[derive(Clone, Serialize)]
pub struct InstallProgress {
    mirror: &'static str,
    phase: &'static str,
    received: usize,
    total: Option<u64>,
}

pub struct Engine {
    directory: PathBuf,
    test_url: String,
    install_lock: Mutex<()>,
    test_cancel: Mutex<Option<watch::Sender<bool>>>,
    single_probe_sem: Arc<Semaphore>,
    active_pids: Mutex<HashMap<u32, PathBuf>>,
}

impl Engine {
    pub fn new(directory: PathBuf, test_url: Option<String>) -> Self {
        Self {
            directory,
            test_url: test_url.unwrap_or_else(|| DEFAULT_TEST_URL.to_string()),
            install_lock: Mutex::new(()),
            test_cancel: Mutex::new(None),
            single_probe_sem: Arc::new(Semaphore::new(12)),
            active_pids: Mutex::new(HashMap::new()),
        }
    }

    pub fn binary_path(&self) -> PathBuf {
        self.directory.join("mihomo.exe")
    }

    pub fn directory(&self) -> &Path {
        &self.directory
    }

    fn version_mark_path(&self) -> PathBuf {
        self.directory.join("version.json")
    }

    pub async fn info(&self) -> EngineInfo {
        let Ok(mark_raw) = tokio::fs::read_to_string(self.version_mark_path()).await else {
            return EngineInfo {
                installed: false,
                version: VERSION.to_string(),
                mirror: None,
            };
        };
        let Ok(mark) = serde_json::from_str::<VersionMark>(&mark_raw) else {
            return EngineInfo {
                installed: false,
                version: VERSION.to_string(),
                mirror: None,
            };
        };
        let Ok(bin) = tokio::fs::read(self.binary_path()).await else {
            return EngineInfo {
                installed: false,
                version: VERSION.to_string(),
                mirror: None,
            };
        };
        let hash = sha256_hex(&bin);
        if mark.version == VERSION && mark.hash == hash {
            EngineInfo {
                installed: true,
                version: VERSION.to_string(),
                mirror: Some(mark.mirror),
            }
        } else {
            EngineInfo {
                installed: false,
                version: VERSION.to_string(),
                mirror: None,
            }
        }
    }

    #[cfg(test)]
    fn asset() -> Result<(Vec<Mirror>, &'static str), String> {
        Self::asset_with_cdn(None)
    }

    fn asset_with_cdn(cdn_base: Option<&str>) -> Result<(Vec<Mirror>, &'static str), String> {
        let (arch, digest) = match std::env::consts::ARCH {
            "x86_64" => (
                "amd64-compatible",
                "ef7dd4dfd66a3c0f89325b6a69a946ca0962f5419c2e35df70d64647cde5dc6a",
            ),
            "aarch64" => (
                "arm64",
                "1c97ca17a867bad9a5052cb3a3e2773c7ae6da814acb662c6047549ed7c243d2",
            ),
            _ => return Err("此版本支持 Windows x64 和 ARM64".into()),
        };
        let filename = format!("mihomo-windows-{arch}-{VERSION}.zip");
        let official = format!("{ORIGIN}/{VERSION}/{filename}");
        let mut mirrors = Vec::with_capacity(7);
        if let Some(raw_base) = cdn_base {
            let trimmed = raw_base.trim().trim_end_matches('/');
            if !trimmed.is_empty()
                && (trimmed.starts_with("https://") || trimmed.starts_with("http://127.0.0.1"))
            {
                mirrors.push(Mirror {
                    id: "mcii-cdn",
                    url: format!("{trimmed}/{filename}"),
                });
            }
        }
        mirrors.extend([
            Mirror {
                id: "hk-gh-proxy",
                url: format!("https://hk.gh-proxy.org/{official}"),
            },
            Mirror {
                id: "ghfile",
                url: format!("https://ghfile.geekertao.top/{official}"),
            },
            Mirror {
                id: "wget-la",
                url: format!("https://wget.la/{official}"),
            },
            Mirror {
                id: "gh-proxy-org",
                url: format!("https://gh-proxy.org/{official}"),
            },
            Mirror {
                id: "gh-proxy",
                url: format!("https://gh-proxy.com/{official}"),
            },
            Mirror {
                id: "official",
                url: official.clone(),
            },
        ]);
        Ok((mirrors, digest))
    }

    pub async fn probe_mirrors_with_cb<F>(
        &self,
        cdn_base: Option<&str>,
        on_item: F,
    ) -> Result<Vec<MirrorProbe>, String>
    where
        F: Fn(&MirrorProbe),
    {
        let (mirrors, _) = Self::asset_with_cdn(cdn_base)?;
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| format!("无法初始化镜像测速: {e}"))?;
        let mut probes = tokio::task::JoinSet::new();
        for mirror in mirrors {
            let client = client.clone();
            probes.spawn(async move { probe_mirror(client, mirror).await });
        }
        let mut results = Vec::new();
        while let Some(item) = probes.join_next().await {
            let probe = item.map_err(|e| format!("镜像测速中断: {e}"))?;
            on_item(&probe);
            results.push(probe);
        }
        results.sort_by_key(|item| {
            (
                item.first_byte_ms.is_none(),
                item.elapsed_ms.unwrap_or(u64::MAX),
                item.id,
            )
        });
        Ok(results)
    }

    pub async fn install<F>(
        &self,
        selected: Option<&str>,
        cdn_base: Option<&str>,
        progress: F,
    ) -> Result<EngineInfo, String>
    where
        F: Fn(InstallProgress),
    {
        if !cfg!(target_os = "windows") {
            return Err("此版本支持 Windows x64 和 ARM64".into());
        }
        let (mut mirrors, digest) = Self::asset_with_cdn(cdn_base)?;
        if let Some(id) = selected {
            mirrors.retain(|mirror| mirror.id == id);
            if mirrors.is_empty() {
                return Err("未知的 Mihomo 下载源".into());
            }
        } else {
            let ranked = self.probe_mirrors_with_cb(cdn_base, |_| {}).await?;
            mirrors.sort_by_key(|mirror| {
                ranked
                    .iter()
                    .position(|item| item.id == mirror.id)
                    .unwrap_or(usize::MAX)
            });
        }
        let _guard = self.install_lock.lock().await;
        let current = self.info().await;
        if current.installed {
            return Ok(current);
        }
        tokio::fs::create_dir_all(&self.directory)
            .await
            .map_err(|e| format!("创建核心目录失败: {e}"))?;
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("初始化下载客户端失败: {e}"))?;

        let mut errors = Vec::new();
        for mirror in mirrors {
            match self.install_from(&client, &mirror, digest, &progress).await {
                Ok(info) => return Ok(info),
                Err(error) => errors.push(format!("{}：{error}", mirror.id)),
            }
        }
        Err(errors.join("；"))
    }

    async fn install_from<F>(
        &self,
        client: &reqwest::Client,
        mirror: &Mirror,
        digest: &str,
        progress: &F,
    ) -> Result<EngineInfo, String>
    where
        F: Fn(InstallProgress),
    {
        let notify = |phase, received, total| {
            progress(InstallProgress {
                mirror: mirror.id,
                phase,
                received,
                total,
            })
        };
        notify("connecting", 0, None);
        let mut response = client
            .get(&mirror.url)
            .send()
            .await
            .map_err(|_| "连接下载源失败")?;
        if !response.status().is_success() {
            return Err(format!("下载源返回 HTTP {}", response.status().as_u16()));
        }
        let total = response.content_length();
        if total.is_some_and(|length| length > MAX_ARCHIVE_BYTES as u64) {
            return Err("下载文件超出大小限制".into());
        }
        let mut archive = Vec::new();
        let mut last_update = Instant::now();
        notify("downloading", 0, total);
        while let Some(chunk) = response.chunk().await.map_err(|_| "下载中断")? {
            if archive.len() + chunk.len() > MAX_ARCHIVE_BYTES {
                return Err("下载文件超出大小限制".into());
            }
            archive.extend_from_slice(&chunk);
            if last_update.elapsed() >= Duration::from_millis(120) {
                notify("downloading", archive.len(), total);
                last_update = Instant::now();
            }
        }
        notify("verifying", archive.len(), total);
        if sha256_hex(&archive) != digest {
            return Err("发布包 SHA-256 校验失败".into());
        }
        let executable = extract_mihomo_exe(&archive).map_err(|_| "安装包内没有对应核心")?;
        let staging = self.directory.join("mihomo-install.exe");
        let mark_path = self.directory.join("version.json.tmp");
        let mark = VersionMark {
            version: VERSION.into(),
            hash: sha256_hex(&executable),
            mirror: mirror.id.into(),
        };
        let outcome = async {
            tokio::fs::write(&staging, &executable)
                .await
                .map_err(|_| "写入核心失败")?;
            if !run_version_check(&staging)
                .await
                .map_err(|_| "核心无法启动")?
                .contains(VERSION)
            {
                return Err("核心版本不符");
            }
            let value = serde_json::to_vec(&mark).map_err(|_| "无法生成版本记录")?;
            tokio::fs::write(&mark_path, value)
                .await
                .map_err(|_| "保存版本记录失败")?;
            tokio::fs::rename(&staging, self.binary_path())
                .await
                .map_err(|_| "替换核心失败")?;
            tokio::fs::rename(&mark_path, self.version_mark_path())
                .await
                .map_err(|_| "提交版本记录失败")?;
            Ok(())
        }
        .await;
        if let Err(error) = outcome {
            let _ = tokio::fs::remove_file(&staging).await;
            let _ = tokio::fs::remove_file(&mark_path).await;
            return Err(error.into());
        }
        notify("complete", archive.len(), total);
        Ok(EngineInfo {
            installed: true,
            version: VERSION.into(),
            mirror: Some(mark.mirror),
        })
    }

    #[allow(dead_code)]
    pub async fn test<F>(
        &self,
        nodes: &[NormalizedNode],
        detect_exit: bool,
        concurrency: usize,
        on_progress: F,
    ) -> Result<Vec<TestResult>, String>
    where
        F: Fn(usize, usize) + Send + Sync,
    {
        self.test_with_callbacks(nodes, detect_exit, concurrency, true, on_progress, |_| {})
            .await
    }

    pub async fn test_with_callbacks<F, R>(
        &self,
        nodes: &[NormalizedNode],
        detect_exit: bool,
        concurrency: usize,
        cancellable: bool,
        on_progress: F,
        on_result: R,
    ) -> Result<Vec<TestResult>, String>
    where
        F: Fn(usize, usize) + Send + Sync,
        R: Fn(TestResult) + Send + Sync,
    {
        if cancellable {
            let (sender, cancel) = watch::channel(false);
            {
                let mut running = self.test_cancel.lock().await;
                if running.is_some() {
                    return Err("已有测速任务在运行".into());
                }
                *running = Some(sender);
            }
            on_progress(0, nodes.len());
            let result = self
                .run_batches(
                    nodes,
                    detect_exit,
                    concurrency.clamp(4, 64),
                    cancel,
                    &on_progress,
                    &on_result,
                )
                .await;
            *self.test_cancel.lock().await = None;
            result
        } else {
            let _permit = self
                .single_probe_sem
                .acquire()
                .await
                .map_err(|_| "测速信号量异常".to_string())?;
            let (_sender, cancel) = watch::channel(false);
            on_progress(0, nodes.len());
            self.run_batches(
                nodes,
                detect_exit,
                concurrency.clamp(4, 64),
                cancel,
                &on_progress,
                &on_result,
            )
            .await
        }
    }

    pub async fn cancel_test(&self) -> bool {
        if let Some(sender) = self.test_cancel.lock().await.as_ref() {
            sender.send_replace(true);
            true
        } else {
            false
        }
    }

    pub async fn wait_test_idle(&self) -> Result<(), String> {
        self.cancel_test().await;
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.test_cancel.lock().await.is_some() {
            if Instant::now() >= deadline {
                return Err("等待在途测速任务停止超时，请稍后再切换保存位置".to_string());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(())
    }

    async fn run_batches<F, R>(
        &self,
        nodes: &[NormalizedNode],
        detect_exit: bool,
        concurrency: usize,
        cancel: watch::Receiver<bool>,
        on_progress: &F,
        on_result: &R,
    ) -> Result<Vec<TestResult>, String>
    where
        F: Fn(usize, usize) + Send + Sync,
        R: Fn(TestResult) + Send + Sync,
    {
        if nodes.is_empty() || nodes.len() > 250_000 {
            return Err("请选择要测试的节点".to_string());
        }
        if !self.info().await.installed {
            return Err(ENGINE_NOT_INSTALLED.into());
        }

        let total = nodes.len();
        let mut results: Vec<TestResult> = Vec::with_capacity(total);
        for batch in nodes.chunks(200) {
            if *cancel.borrow() {
                break;
            }
            let batch_res = self
                .test_single_batch(
                    batch,
                    results.len(),
                    total,
                    detect_exit,
                    concurrency,
                    cancel.clone(),
                    on_progress,
                    on_result,
                )
                .await?;
            results.extend(batch_res);
        }
        Ok(results)
    }

    #[allow(clippy::too_many_arguments)]
    async fn test_single_batch<F, R>(
        &self,
        batch: &[NormalizedNode],
        completed_offset: usize,
        total: usize,
        detect_exit: bool,
        concurrency: usize,
        cancel: watch::Receiver<bool>,
        on_progress: &F,
        on_result: &R,
    ) -> Result<Vec<TestResult>, String>
    where
        F: Fn(usize, usize) + Send + Sync,
        R: Fn(TestResult) + Send + Sync,
    {
        let work_dir = make_temp_dir("mcii-mihomo-")?;
        let port = available_port()?;
        let secret = random_hex(32);
        let exit_ports = if detect_exit {
            (0..batch.len())
                .map(|_| TcpListener::bind(("127.0.0.1", 0)))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| "无法分配测速端口")?
        } else {
            Vec::new()
        };
        let port_numbers = exit_ports
            .iter()
            .map(|socket| socket.local_addr().map(|address| address.port()))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|_| "无法获取出口检测端口")?;
        let base = format!("http://127.0.0.1:{port}");
        let config_path = work_dir.join("config.yaml");

        let proxies: Vec<Value> = batch
            .iter()
            .enumerate()
            .map(|(i, entry)| {
                let mut obj = entry.config.as_object().cloned().unwrap_or_default();
                obj.insert("name".into(), Value::String(format!("mcii-{i}")));
                Value::Object(obj)
            })
            .collect();

        let mut root = Map::new();
        root.insert("mixed-port".into(), Value::Number(0.into()));
        root.insert("allow-lan".into(), Value::Bool(false));
        root.insert(
            "external-controller".into(),
            Value::String(format!("127.0.0.1:{port}")),
        );
        root.insert("secret".into(), Value::String(secret.clone()));
        root.insert("mode".into(), Value::String("rule".into()));
        root.insert("log-level".into(), Value::String("silent".into()));
        root.insert("unified-delay".into(), Value::Bool(true));
        root.insert("ipv6".into(), Value::Bool(true));
        root.insert("geo-auto-update".into(), Value::Bool(false));
        let mut false_map = Map::new();
        false_map.insert("enable".into(), Value::Bool(false));
        root.insert("tun".into(), Value::Object(false_map.clone()));
        root.insert("dns".into(), Value::Object(false_map));
        root.insert("proxies".into(), Value::Array(proxies));
        if detect_exit {
            let listeners: Vec<Value> = port_numbers
                .iter()
                .enumerate()
                .map(|(index, port)| {
                    json!({
                        "name":format!("exit-{index}"),"type":"http","listen":"127.0.0.1","port":port,
                        "proxy":format!("mcii-{index}"),"users":[{"username":"mcii","password":secret}]
                    })
                })
                .collect();
            root.insert("listeners".into(), Value::Array(listeners));
        }

        let yaml = serde_yaml::to_string(&Value::Object(root))
            .map_err(|e| format!("生成测速配置失败: {e}"))?;
        tokio::fs::write(&config_path, yaml)
            .await
            .map_err(|e| format!("写入测速配置失败: {e}"))?;

        let mut cmd = Command::new(self.binary_path());
        cmd.arg("-d")
            .arg(&work_dir)
            .arg("-f")
            .arg(&config_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        drop(exit_ports);
        let child = match cmd.kill_on_drop(true).spawn() {
            Ok(c) => c,
            Err(_) => {
                let _ = tokio::fs::remove_dir_all(&work_dir).await;
                return Err("Mihomo 本机进程无法启动".to_string());
            }
        };

        let pid = child.id();
        if let Some(id) = pid {
            self.active_pids.lock().await.insert(id, work_dir.clone());
        }

        let probe_client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_millis(6500))
            .build()
            .map_err(|e| format!("初始化测速请求客户端失败: {e}"))?;

        let outcome = self
            .run_batch_probes(
                child,
                pid,
                &work_dir,
                &probe_client,
                &base,
                &secret,
                batch,
                completed_offset,
                total,
                port_numbers,
                detect_exit,
                concurrency,
                cancel,
                on_progress,
                on_result,
            )
            .await;

        if let Some(id) = pid {
            self.active_pids.lock().await.remove(&id);
        }
        let _ = tokio::fs::remove_dir_all(&work_dir).await;
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_batch_probes<F, R>(
        &self,
        mut child: tokio::process::Child,
        pid: Option<u32>,
        _work_dir: &Path,
        client: &reqwest::Client,
        base: &str,
        secret: &str,
        batch: &[NormalizedNode],
        completed_offset: usize,
        total: usize,
        exit_ports: Vec<u16>,
        detect_exit: bool,
        concurrency: usize,
        mut cancel: watch::Receiver<bool>,
        on_progress: &F,
        on_result: &R,
    ) -> Result<Vec<TestResult>, String>
    where
        F: Fn(usize, usize) + Send + Sync,
        R: Fn(TestResult) + Send + Sync,
    {
        let auth_header = format!("Bearer {secret}");
        let mut ready = false;
        for _ in 0..60 {
            if *cancel.borrow() {
                break;
            }
            if let Ok(Some(_)) = child.try_wait() {
                break;
            }
            let check = client
                .get(format!("{base}/version"))
                .header("Authorization", &auth_header)
                .timeout(Duration::from_millis(400))
                .send()
                .await;
            if matches!(check, Ok(r) if r.status().is_success()) {
                ready = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        if *cancel.borrow() {
            stop_child(&mut child).await;
            return Ok(Vec::new());
        }
        if !ready {
            stop_child(&mut child).await;
            if let Some(id) = pid {
                self.active_pids.lock().await.remove(&id);
            }
            if batch.len() > 1 {
                let mut single_results = Vec::with_capacity(batch.len());
                for node in batch {
                    if *cancel.borrow() {
                        break;
                    }
                    let one = Box::pin(self.test_single_batch(
                        std::slice::from_ref(node),
                        completed_offset + single_results.len(),
                        total,
                        detect_exit,
                        1,
                        cancel.clone(),
                        on_progress,
                        on_result,
                    ))
                    .await?;
                    single_results.extend(one);
                }
                return Ok(single_results);
            }
            let fail_res = TestResult {
                id: batch[0].id.clone(),
                outcome: "fail".to_string(),
                delay: None,
                exit_ip: None,
                exit_country: None,
                ip_quality: None,
                tested_at: Some(now_ms()),
            };
            on_result(fail_res.clone());
            on_progress(completed_offset + 1, total);
            return Ok(vec![fail_res]);
        }

        let cursor = Arc::new(AtomicUsize::new(0));
        let done_count = Arc::new(AtomicUsize::new(0));
        let slot_results: Arc<Mutex<Vec<Option<TestResult>>>> =
            Arc::new(Mutex::new(vec![None; batch.len()]));
        let workers = batch.len().min(concurrency.clamp(4, 64));
        let exit_ports = Arc::new(exit_ports);

        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(usize, TestResult)>();
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..workers {
            let cursor = Arc::clone(&cursor);
            let done_count = Arc::clone(&done_count);
            let slot_results = Arc::clone(&slot_results);
            let test_url = self.test_url.clone();
            let base = base.to_owned();
            let auth = auth_header.clone();
            let client = client.clone();
            let exit_ports = Arc::clone(&exit_ports);
            let exit_password = secret.to_owned();
            let ids: Vec<String> = batch.iter().map(|n| n.id.clone()).collect();
            let tx = tx.clone();
            let cancel = cancel.clone();

            set.spawn(async move {
                while !*cancel.borrow() {
                    let idx = cursor.fetch_add(1, Ordering::SeqCst);
                    if idx >= ids.len() {
                        break;
                    }
                    let res = if detect_exit {
                        measure_one(
                            exit_ports[idx],
                            &exit_password,
                            &ids[idx],
                            &test_url,
                            true,
                        )
                        .await
                    } else {
                        measure_mihomo_delay(&client, &base, &auth, idx, &ids[idx], &test_url).await
                    };
                    slot_results.lock().await[idx] = Some(res.clone());
                    let finished = done_count.fetch_add(1, Ordering::SeqCst) + 1;
                    let _ = tx.send((finished, res));
                }
            });
        }
        drop(tx);

        loop {
            tokio::select! {
                biased;
                _ = cancel.wait_for(|stopped| *stopped) => {
                    set.abort_all();
                    break;
                }
                item = rx.recv() => match item {
                    Some((finished, res)) => {
                        on_result(res);
                        on_progress(completed_offset + finished, total);
                    }
                    None => break,
                }
            }
        }
        while set.join_next().await.is_some() {}
        stop_child(&mut child).await;

        let guard = slot_results.lock().await;
        Ok(guard.iter().filter_map(|item| item.clone()).collect())
    }

    pub async fn stop_all(&self) {
        self.cancel_test().await;
        let mut guard = self.active_pids.lock().await;
        for (pid, work_dir) in guard.drain() {
            kill_pid(pid);
            let _ = std::fs::remove_dir_all(work_dir);
        }
    }
}

async fn probe_mirror(client: reqwest::Client, mirror: Mirror) -> MirrorProbe {
    let started = Instant::now();
    let result = async {
        let mut response = client
            .get(mirror.url)
            .header("Range", "bytes=0-32767")
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let first = response.chunk().await.ok()??;
        if !first.starts_with(b"PK") {
            return None;
        }
        let first_byte_ms = started.elapsed().as_millis() as u64;
        let mut size = first.len();
        while size < 32768 {
            match response.chunk().await.ok()? {
                Some(chunk) => size += chunk.len(),
                None => break,
            }
        }
        Some((first_byte_ms, started.elapsed().as_millis() as u64))
    }
    .await;
    MirrorProbe {
        id: mirror.id,
        first_byte_ms: result.map(|value| value.0),
        elapsed_ms: result.map(|value| value.1),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpQuality {
    pub network: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality_score: Option<u8>,
}

async fn probe_exit_json(client: &reqwest::Client, url: &str) -> Option<Value> {
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if body.len() + chunk.len() > 16384 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

fn ipquery_network(data: &Value) -> &'static str {
    if data.pointer("/risk/is_datacenter").and_then(Value::as_bool) == Some(true) {
        "hosting"
    } else if data.pointer("/risk/is_mobile").and_then(Value::as_bool) == Some(true) {
        "mobile"
    } else {
        "unknown"
    }
}

fn classify_exit(data: &Value, supplemental: Option<&Value>) -> Option<IpQuality> {
    let primary = ipquery_network(data);
    let network = if primary != "unknown" {
        primary
    } else {
        match supplemental.and_then(|v| v.pointer("/network/type")).and_then(Value::as_str) {
            Some("Hosting") => "hosting",
            Some("Business") => "business",
            Some("Residential") => "residential",
            Some("Wireless") => "mobile",
            _ => return None,
        }
    };

    let flag = |name: &str, fallback: &str| {
        let primary = data.get("risk").and_then(|v| v.get(name)).and_then(Value::as_bool);
        let secondary = supplemental.and_then(|v| v.get("detections"))
            .and_then(|v| v.get(fallback)).and_then(Value::as_bool);
        match (primary, secondary) {
            (Some(a), Some(b)) => Some(a || b),
            _ => primary.or(secondary),
        }
    };
    let quality_score = match (flag("is_vpn", "vpn"), flag("is_proxy", "proxy"), flag("is_tor", "tor")) {
        (Some(vpn), Some(proxy), Some(tor)) => {
            let network_penalty = match network { "hosting" => 25, "business" => 10, _ => 0 };
            let abuse = data.pointer("/risk/is_abuser").and_then(Value::as_bool) == Some(true)
                || supplemental.and_then(|v| v.pointer("/detections/compromised")).and_then(Value::as_bool) == Some(true);
            let penalty = network_penalty + 15 * u16::from(vpn) + 20 * u16::from(proxy)
                + 70 * u16::from(tor) + 55 * u16::from(abuse);
            Some(100u16.saturating_sub(penalty) as u8)
        }
        _ => None,
    };
    Some(IpQuality { network, quality_score })
}

pub fn canonicalize_ip(raw: &str) -> Option<String> {
    let ip: IpAddr = raw.trim().parse().ok()?;
    match ip {
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                Some(v4.to_string())
            } else {
                Some(IpAddr::V6(v6).to_string())
            }
        }
        IpAddr::V4(v4) => Some(v4.to_string()),
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn probe_ip_quality(
    client: &reqwest::Client,
) -> Option<(Option<String>, Option<String>, Option<IpQuality>)> {
    let data = probe_exit_json(client, "https://api.ipquery.io/?format=json").await?;
    let country = data
        .pointer("/location/country_code")
        .and_then(Value::as_str)
        .filter(|code| {
            code.len() == 2
                && !matches!(*code, "XX" | "ZZ")
                && code.bytes().all(|letter| letter.is_ascii_uppercase())
        })
        .map(str::to_owned);
    let raw_ip = data.get("ip").and_then(Value::as_str);
    let canonical_ip = raw_ip.and_then(canonicalize_ip);
    let supplemental = match (ipquery_network(&data), canonical_ip.as_deref()) {
        ("unknown", Some(ip)) => probe_exit_json(client, &format!("https://proxycheck.io/v3/{ip}"))
            .await
            .and_then(|mut value| {
                let target_key = if value.get(ip).is_some() {
                    Some(ip)
                } else {
                    raw_ip.filter(|r| value.get(*r).is_some())
                }?;
                value.get_mut(target_key).map(Value::take)
            }),
        _ => None,
    };
    let quality = classify_exit(&data, supplemental.as_ref());
    Some((country, canonical_ip, quality))
}

fn parse_exit_trace(trace: &str) -> (Option<String>, Option<String>) {
    let mut country = None;
    let mut ip = None;
    for line in trace.lines() {
        if country.is_none() {
            if let Some(loc) = line.strip_prefix("loc=") {
                let code = loc.trim();
                if code.len() == 2
                    && !matches!(code, "XX" | "ZZ")
                    && code.bytes().all(|letter| letter.is_ascii_uppercase())
                {
                    country = Some(code.to_owned());
                }
            }
        }
        if ip.is_none() {
            if let Some(raw_ip) = line.strip_prefix("ip=") {
                ip = canonicalize_ip(raw_ip);
            }
        }
        if country.is_some() && ip.is_some() {
            break;
        }
    }
    (country, ip)
}

#[cfg(test)]
mod quality_tests {
    use super::{canonicalize_ip, classify_exit, parse_exit_trace};
    use serde_json::json;

    #[test]
    fn network_type_changes_the_grade_independently_of_legacy_risk() {
        let mut ipquery = json!({"risk":{"risk_score":0,"is_datacenter":true,
            "is_vpn":false,"is_proxy":false,"is_tor":false}});
        let hosting = classify_exit(&ipquery, None).unwrap();
        assert_eq!((hosting.network, hosting.quality_score), ("hosting", Some(75)));
        ipquery["risk"]["is_datacenter"] = json!(false);
        assert!(classify_exit(&ipquery, None).is_none());
        let fields = json!({"network":{"type":"Business"},"detections":{"vpn":false,"proxy":false,"tor":false}});
        let business = classify_exit(&ipquery, Some(&fields)).unwrap();
        assert_eq!((business.network, business.quality_score), ("business", Some(90)));
    }

    #[test]
    fn missing_flags_keep_rating_pending() {
        let fields = json!({"network":{"type":"Residential"}});
        let residential = classify_exit(&json!({}), Some(&fields)).unwrap();
        assert_eq!((residential.network, residential.quality_score), ("residential", None));
    }

    #[test]
    fn canonicalize_ip_normalizes_v4_v6_and_mapped() {
        assert_eq!(canonicalize_ip(" 203.0.113.45 ").as_deref(), Some("203.0.113.45"));
        assert_eq!(canonicalize_ip("::ffff:203.0.113.45").as_deref(), Some("203.0.113.45"));
        assert_eq!(
            canonicalize_ip("2001:0db8:0000:0000:0000:0000:0000:0001").as_deref(),
            Some("2001:db8::1")
        );
        assert_eq!(canonicalize_ip("2001:db8::0001").as_deref(), Some("2001:db8::1"));
        assert_eq!(canonicalize_ip("not-an-ip"), None);
        assert_eq!(canonicalize_ip(""), None);
    }

    #[test]
    fn parse_exit_trace_extracts_country_and_canonical_ip() {
        let sample = "fl=1f1\nh=www.cloudflare.com\nip=::ffff:198.51.100.7\nloc=JP\n";
        let (country, ip) = parse_exit_trace(sample);
        assert_eq!(country.as_deref(), Some("JP"));
        assert_eq!(ip.as_deref(), Some("198.51.100.7"));

        let unknown = "ip=2001:0db8::0009\nloc=XX\n";
        let (country2, ip2) = parse_exit_trace(unknown);
        assert_eq!(country2, None);
        assert_eq!(ip2.as_deref(), Some("2001:db8::9"));
    }

    #[test]
    fn parse_plain_ip_response_handles_whitespace_and_invalid_body() {
        assert_eq!(
            super::parse_plain_ip_response(" 203.0.113.8\n").as_deref(),
            Some("203.0.113.8")
        );
        assert_eq!(
            super::parse_plain_ip_response("::ffff:198.51.100.12\r\n").as_deref(),
            Some("198.51.100.12")
        );
        assert_eq!(super::parse_plain_ip_response("<html>error</html>"), None);
    }
}

fn parse_plain_ip_response(body: &str) -> Option<String> {
    canonicalize_ip(body)
}

async fn fetch_trace_url(client: &reqwest::Client, url: &str, timeout: Duration) -> (Option<String>, Option<String>) {
    let response = match client.get(url).timeout(timeout).send().await {
        Ok(r) => match r.error_for_status() {
            Ok(ok) => ok,
            Err(_) => return (None, None),
        },
        Err(_) => return (None, None),
    };
    let mut response = response;
    let mut body = Vec::new();
    while let Some(chunk) = match response.chunk().await {
        Ok(c) => c,
        Err(_) => return (None, None),
    } {
        if body.len() + chunk.len() > 8192 {
            return (None, None);
        }
        body.extend_from_slice(&chunk);
    }
    let Ok(trace) = std::str::from_utf8(&body) else {
        return (None, None);
    };
    parse_exit_trace(trace)
}

async fn exit_trace(client: &reqwest::Client) -> (Option<String>, Option<String>) {
    fetch_trace_url(
        client,
        "https://www.cloudflare.com/cdn-cgi/trace",
        Duration::from_secs(5),
    )
    .await
}

async fn fallback_exit_ip(client: &reqwest::Client) -> (Option<String>, Option<String>) {
    let (mut country, mut ip) = fetch_trace_url(
        client,
        "https://1.1.1.1/cdn-cgi/trace",
        Duration::from_millis(3500),
    )
    .await;
    if ip.is_none() {
        if let Ok(resp) = client
            .get("https://api.ipify.org")
            .timeout(Duration::from_millis(3500))
            .send()
            .await
        {
            if let Ok(mut ok) = resp.error_for_status() {
                let mut body = Vec::new();
                let mut valid_size = true;
                while let Ok(Some(chunk)) = ok.chunk().await {
                    if body.len() + chunk.len() > 256 {
                        valid_size = false;
                        break;
                    }
                    body.extend_from_slice(&chunk);
                }
                if valid_size {
                    if let Ok(text) = std::str::from_utf8(&body) {
                        ip = parse_plain_ip_response(text);
                    }
                }
            }
        }
    }
    if country.as_deref().is_some_and(|c| matches!(c, "XX" | "ZZ")) {
        country = None;
    }
    (country, ip)
}

fn node_client(port: u16, password: &str) -> Option<reqwest::Client> {
    let proxy = reqwest::Proxy::all(format!("http://127.0.0.1:{port}"))
        .ok()?
        .basic_auth("mcii", password);
    reqwest::Client::builder()
        .proxy(proxy)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .build()
        .ok()
}

async fn measure_mihomo_delay(
    client: &reqwest::Client,
    base: &str,
    auth: &str,
    idx: usize,
    id: &str,
    test_url: &str,
) -> TestResult {
    let mut result = TestResult {
        id: id.into(),
        outcome: "fail".into(),
        delay: None,
        exit_ip: None,
        exit_country: None,
        ip_quality: None,
        tested_at: None,
    };
    let encoded_url = utf8_percent_encode(test_url, NON_ALPHANUMERIC).to_string();
    let url = format!("{base}/proxies/mcii-{idx}/delay?timeout=5000&url={encoded_url}");
    match client.get(&url).header("Authorization", auth).timeout(Duration::from_secs(6)).send().await {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(val) = resp.json::<Value>().await {
                if let Some(delay) = val.get("delay").and_then(|d| d.as_i64()).filter(|d| *d > 0) {
                    result.outcome = "pass".into();
                    result.delay = Some(delay);
                }
            }
        }
        Err(error) if error.is_timeout() => result.outcome = "timeout".into(),
        _ => {}
    }
    result.tested_at = Some(now_ms());
    result
}

async fn measure_one(
    port: u16,
    password: &str,
    id: &str,
    test_url: &str,
    detect_exit: bool,
) -> TestResult {
    let mut result = TestResult {
        id: id.into(),
        outcome: "fail".into(),
        delay: None,
        exit_ip: None,
        exit_country: None,
        ip_quality: None,
        tested_at: None,
    };
    let Some(client) = node_client(port, password) else {
        result.tested_at = Some(now_ms());
        return result;
    };

    // Fail fast on dead/timed-out nodes (network error/timeout), while allowing an HTTP response
    // to warm up the tunnel before measuring the second kept-alive HEAD.
    match client.head(test_url).send().await {
        Ok(_) => {}
        Err(error) if error.is_timeout() => {
            result.outcome = "timeout".into();
            result.tested_at = Some(now_ms());
            return result;
        }
        Err(_) => {
            result.tested_at = Some(now_ms());
            return result;
        }
    }
    let started = Instant::now();
    match client.head(test_url).send().await {
        Ok(response) if response.status().is_success() => {
            result.outcome = "pass".into();
            result.delay = Some(started.elapsed().as_millis().max(1) as i64);
            if detect_exit {
                let (quality_pair, (trace_country, trace_ip)) =
                    tokio::join!(probe_ip_quality(&client), exit_trace(&client));
                if let Some((country, ip, quality)) = quality_pair {
                    result.exit_country = country;
                    result.exit_ip = ip;
                    result.ip_quality = quality;
                }
                if result.exit_country.is_none() {
                    result.exit_country = trace_country;
                }
                if result.exit_ip.is_none() {
                    result.exit_ip = trace_ip;
                }
                if result.exit_ip.is_none() {
                    let (fb_country, fb_ip) = fallback_exit_ip(&client).await;
                    if result.exit_ip.is_none() {
                        result.exit_ip = fb_ip;
                    }
                    if result.exit_country.is_none() {
                        result.exit_country = fb_country;
                    }
                }
            }
        }
        Err(error) if error.is_timeout() => result.outcome = "timeout".into(),
        _ => {}
    }
    result.tested_at = Some(now_ms());
    result
}

async fn run_version_check(path: &Path) -> Result<String, ()> {
    let mut cmd = Command::new(path);
    cmd.arg("-v").stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .map_err(|_| ())?
        .map_err(|_| ())?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn extract_mihomo_exe(archive: &[u8]) -> Result<Vec<u8>, ()> {
    let reader = Cursor::new(archive);
    let mut zip = ZipArchive::new(reader).map_err(|_| ())?;
    for i in 0..zip.len() {
        let mut file = zip.by_index(i).map_err(|_| ())?;
        let name = file.name().rsplit(['/', '\\']).next().unwrap_or("");
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("mihomo") && lower.ends_with(".exe") && file.size() <= MAX_EXE_BYTES {
            let mut buf = Vec::with_capacity(file.size() as usize);
            file.read_to_end(&mut buf).map_err(|_| ())?;
            return Ok(buf);
        }
    }
    Err(())
}

pub(crate) async fn stop_child(child: &mut tokio::process::Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    let _ = child.kill().await;
    let _ = tokio::time::timeout(Duration::from_millis(1200), child.wait()).await;
}

#[cfg(windows)]
pub(crate) fn kill_pid(pid: u32) {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    unsafe {
        let handle = OpenProcess(PROCESS_TERMINATE, 0, pid);
        if !handle.is_null() {
            TerminateProcess(handle, 1);
            CloseHandle(handle);
        }
    }
}

#[cfg(not(windows))]
pub(crate) fn kill_pid(_pid: u32) {}

pub(crate) fn available_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("无法分配本机端口: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("无法读取本机端口: {e}"))?
        .port();
    Ok(port)
}

fn make_temp_dir(prefix: &str) -> Result<PathBuf, String> {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let suffix = random_hex(6);
    let dir = std::env::temp_dir().join(format!("{prefix}{ts}-{suffix}"));
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    Ok(dir)
}

pub(crate) fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

#[cfg(test)]
mod mirror_tests {
    use super::*;

    #[test]
    fn asset_lists_expected_live_mirrors_and_digest() {
        if !matches!(std::env::consts::ARCH, "x86_64" | "aarch64") {
            return;
        }
        let (mirrors, digest) = Engine::asset().expect("asset metadata");
        let ids: Vec<&str> = mirrors.iter().map(|m| m.id).collect();
        assert_eq!(
            ids,
            vec!["hk-gh-proxy", "ghfile", "wget-la", "gh-proxy-org", "gh-proxy", "official"]
        );
        assert_eq!(digest.len(), 64);
        assert!(digest.chars().all(|c| c.is_ascii_hexdigit()));
        for mirror in mirrors {
            assert!(mirror.url.starts_with("https://"), "mirror {} must use HTTPS", mirror.id);
        }
    }

    #[test]
    fn asset_with_cdn_prepends_dynamic_mirror() {
        if !matches!(std::env::consts::ARCH, "x86_64" | "aarch64") {
            return;
        }
        let (mirrors, digest) = Engine::asset_with_cdn(Some("https://cdn.example.test/mihomo/"))
            .expect("asset metadata with cdn");
        assert_eq!(mirrors[0].id, "mcii-cdn");
        assert!(
            mirrors[0]
                .url
                .starts_with("https://cdn.example.test/mihomo/mihomo-windows-")
        );
        assert!(mirrors[0].url.ends_with(&format!("-{VERSION}.zip")));
        assert_eq!(digest.len(), 64);

        let (no_cdn, _) = Engine::asset_with_cdn(None).expect("asset metadata without cdn");
        assert!(!no_cdn.iter().any(|m| m.id == "mcii-cdn"));
    }
}
