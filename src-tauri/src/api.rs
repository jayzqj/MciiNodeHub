use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use reqwest::redirect::Policy;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE, IF_NONE_MATCH};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Theme, WebviewWindow};
use tokio::sync::Mutex;
use url::Url;

#[cfg(debug_assertions)]
pub const DEFAULT_ORIGIN: &str = "http://127.0.0.1:8764";
#[cfg(not(debug_assertions))]
pub const DEFAULT_ORIGIN: &str = "https://proxy.mcii.cc";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AppearanceFile {
    theme: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MirrorSyncConfig {
    pub enabled: bool,
    pub origin: Option<String>,
    pub sync_upstream_token: bool,
    pub admin_username: Option<String>,
}

impl Default for MirrorSyncConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            origin: None,
            sync_upstream_token: true,
            admin_username: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DesktopSettings {
    pub test_concurrency: usize,
    pub mixed_port: u16,
    pub outbound_mode: String,
    pub close_behavior: CloseBehavior,
    pub update_source: String,
    pub update_repo: String,
    pub auto_check_update: bool,
    #[serde(default)]
    pub api_origin: Option<String>,
    #[serde(default)]
    pub nodes_cache_dir: Option<String>,
    #[serde(default)]
    pub mirror_sync: Option<MirrorSyncConfig>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloseBehavior {
    #[default]
    Ask,
    Tray,
    Exit,
}

impl Default for DesktopSettings {
    fn default() -> Self {
        Self {
            test_concurrency: 32,
            mixed_port: 17890,
            outbound_mode: "rule".to_string(),
            close_behavior: CloseBehavior::Ask,
            update_source: "auto".to_string(),
            update_repo: crate::updater::DEFAULT_REPO.to_string(),
            auto_check_update: true,
            api_origin: None,
            nodes_cache_dir: None,
            mirror_sync: None,
        }
    }
}

fn valid_github_repo(value: &str) -> bool {
    let mut parts = value.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    !owner.is_empty()
        && !repo.is_empty()
        && owner.len() <= 64
        && repo.len() <= 100
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && repo
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
}

impl DesktopSettings {
    pub fn sanitized(mut self) -> Self {
        self.test_concurrency = self.test_concurrency.clamp(4, 64);
        if self.mixed_port > 0 && self.mixed_port < 1024 {
            self.mixed_port = 17890;
        }
        if !matches!(self.outbound_mode.as_str(), "rule" | "global" | "direct") {
            self.outbound_mode = "rule".to_string();
        }
        if !matches!(
            self.update_source.as_str(),
            "auto" | "cloudflare" | "site" | "official" | "ghfast" | "gh-proxy" | "ghproxy-net"
        ) {
            self.update_source = "auto".to_string();
        }
        let repo = self.update_repo.trim().to_string();
        self.update_repo = if valid_github_repo(&repo) {
            repo
        } else {
            crate::updater::DEFAULT_REPO.to_string()
        };
        if let Some(raw) = self.api_origin.as_deref() {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                self.api_origin = None;
            } else if let Ok(url) = normalize_api_origin(trimmed) {
                self.api_origin = if is_default_origin(&url) {
                    None
                } else {
                    Some(url.origin().ascii_serialization())
                };
            } else {
                self.api_origin = None;
            }
        }
        self.nodes_cache_dir = sanitize_nodes_cache_dir(self.nodes_cache_dir.as_deref());
        if let Some(mut ms) = self.mirror_sync.take() {
            ms.origin = ms.origin.as_deref().and_then(|raw| {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return None;
                }
                normalize_api_origin(trimmed)
                    .ok()
                    .filter(|u| !is_default_origin(u))
                    .map(|u| u.origin().ascii_serialization())
            });
            ms.admin_username = ms
                .admin_username
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|s| s.chars().take(120).collect());
            if ms.origin.is_none() {
                ms.enabled = false;
            }
            self.mirror_sync = Some(ms);
        }
        self
    }
}

pub fn is_drive_or_fs_root(path: &Path) -> bool {
    !path
        .components()
        .any(|c| matches!(c, std::path::Component::Normal(_)))
}

pub fn sanitize_nodes_cache_dir(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = Path::new(trimmed);
    if !path.is_absolute()
        || is_drive_or_fs_root(path)
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(trimmed.to_string())
}

pub fn is_same_dir_path(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| -> String {
        let resolved = std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let s = resolved.to_string_lossy().replace('/', "\\");
        let s = s.strip_prefix("\\\\?\\").unwrap_or(&s);
        let trimmed = s.trim_end_matches('\\');
        if cfg!(windows) {
            trimmed.to_ascii_lowercase()
        } else {
            trimmed.to_string()
        }
    };
    norm(a) == norm(b)
}

pub fn merge_settings_preserve_extensions(
    current: &DesktopSettings,
    mut incoming: DesktopSettings,
) -> DesktopSettings {
    if incoming.api_origin.is_none() {
        incoming.api_origin = current.api_origin.clone();
    }
    if incoming.nodes_cache_dir.is_none() {
        incoming.nodes_cache_dir = current.nodes_cache_dir.clone();
    }
    if incoming.mirror_sync.is_none() {
        incoming.mirror_sync = current.mirror_sync.clone();
    }
    incoming.sanitized()
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    #[test]
    fn sanitize_nodes_cache_dir_rejects_relative_empty_and_drive_root() {
        assert_eq!(sanitize_nodes_cache_dir(None), None);
        assert_eq!(sanitize_nodes_cache_dir(Some("   ")), None);
        assert_eq!(sanitize_nodes_cache_dir(Some("relative/path")), None);
        #[cfg(windows)]
        {
            assert_eq!(sanitize_nodes_cache_dir(Some(r"C:\")), None);
            assert_eq!(sanitize_nodes_cache_dir(Some(r"C:\foo\..")), None);
            assert_eq!(
                sanitize_nodes_cache_dir(Some(r" D:\MCII-Nodes ")),
                Some(r"D:\MCII-Nodes".to_string())
            );
        }
        #[cfg(not(windows))]
        {
            assert_eq!(sanitize_nodes_cache_dir(Some("/")), None);
            assert_eq!(sanitize_nodes_cache_dir(Some("/tmp/..")), None);
            assert_eq!(
                sanitize_nodes_cache_dir(Some(" /var/tmp/mcii-nodes ")),
                Some("/var/tmp/mcii-nodes".to_string())
            );
        }
    }

    #[test]
    fn merge_settings_preserves_extended_fields_when_omitted() {
        let current = DesktopSettings {
            test_concurrency: 32,
            api_origin: Some("https://custom.example.com".into()),
            nodes_cache_dir: Some(if cfg!(windows) {
                r"D:\MCII-Cache".into()
            } else {
                "/tmp/mcii-cache".into()
            }),
            mirror_sync: Some(MirrorSyncConfig {
                enabled: true,
                origin: Some("https://mirror.example.com".into()),
                sync_upstream_token: true,
                admin_username: Some("admin".into()),
            }),
            ..Default::default()
        };
        let incoming = DesktopSettings {
            test_concurrency: 48,
            api_origin: None,
            nodes_cache_dir: None,
            mirror_sync: None,
            ..Default::default()
        };
        let merged = merge_settings_preserve_extensions(&current, incoming);
        assert_eq!(merged.test_concurrency, 48);
        assert_eq!(merged.api_origin.as_deref(), Some("https://custom.example.com"));
        assert_eq!(merged.nodes_cache_dir, current.nodes_cache_dir);
        let ms = merged.mirror_sync.unwrap();
        assert!(ms.enabled);
        assert_eq!(ms.origin.as_deref(), Some("https://mirror.example.com"));
        assert_eq!(ms.admin_username.as_deref(), Some("admin"));
    }

    #[test]
    fn parses_windows_proxy_server_variants_correctly() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7897").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server("http://127.0.0.1:10809").as_deref(),
            Some("http://127.0.0.1:10809")
        );
        assert_eq!(
            parse_windows_proxy_server("http=127.0.0.1:7890;https=127.0.0.1:7897;socks=127.0.0.1:7898").as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:7898;http=127.0.0.1:7890").as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(parse_windows_proxy_server("   "), None);
        assert_eq!(parse_windows_proxy_server("socks=127.0.0.1:7898"), None);
    }

    #[test]
    fn save_mirror_admin_session_ignores_not_found_on_clear() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let tmp = std::env::temp_dir().join(format!("mcii-mirror-clear-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&tmp);
            std::fs::create_dir_all(&tmp).unwrap();
            let origin = Url::parse("https://hub.example.com").unwrap();
            assert!(save_mirror_admin_session(&tmp, &origin, None).await.is_ok());

            // Blocking target path with a directory causes non-NotFound error
            let blocker = mirror_admin_session_path(&tmp, &origin);
            std::fs::create_dir_all(&blocker).unwrap();
            assert!(save_mirror_admin_session(&tmp, &origin, None).await.is_err());
            let _ = std::fs::remove_dir_all(&tmp);
        });
    }
}

#[derive(Clone)]
pub struct AppState {
    pub origin: Url,
    pub custom_origin: Arc<std::sync::RwLock<Option<Url>>>,
    pub env_origin_locked: bool,
    pub data_dir: PathBuf,
    pub client: reqwest::Client,
    pub session: Arc<Mutex<Option<String>>>,
    pub theme: Arc<Mutex<String>>,
    pub theme_lock: Arc<Mutex<()>>,
    pub engine: Arc<crate::engine::Engine>,
    pub settings: Arc<Mutex<DesktopSettings>>,
    pub proxy: Arc<crate::proxy::ProxyManager>,
    pub mihomo_cdn_base: Arc<Mutex<Option<String>>>,
    pub all_nodes: Arc<crate::all_nodes::AllNodesManager>,
}

impl AppState {
    pub fn effective_origin(&self) -> Url {
        self.custom_origin
            .read()
            .ok()
            .and_then(|g| g.clone())
            .unwrap_or_else(|| self.origin.clone())
    }

    pub async fn current_origin(&self) -> Url {
        self.effective_origin()
    }
}

pub fn default_origin_url() -> Url {
    Url::parse(DEFAULT_ORIGIN).expect("default origin must be valid URL")
}

pub fn normalize_api_origin(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(default_origin_url());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "MCII API 地址无效".to_string())?;
    let host = parsed.host_str().unwrap_or_default();
    let valid_scheme = matches!(parsed.scheme(), "https" | "http");
    let valid_http = parsed.scheme() != "http" || host == "127.0.0.1";
    if !valid_scheme || !parsed.username().is_empty() || parsed.password().is_some() || !valid_http {
        return Err("MCII API 必须使用 HTTPS 或本机地址（http://127.0.0.1）".to_string());
    }
    let origin_str = parsed.origin().ascii_serialization();
    Url::parse(&origin_str).map_err(|_| "MCII API 地址无效".to_string())
}

pub fn is_default_origin(origin: &Url) -> bool {
    origin.origin().ascii_serialization() == default_origin_url().origin().ascii_serialization()
}

pub fn origin_hash12(origin: &Url) -> String {
    let mut hasher = Sha256::new();
    hasher.update(origin.origin().ascii_serialization().as_bytes());
    hex::encode(hasher.finalize())[..12].to_string()
}

pub fn session_path_for(data_dir: &Path, origin: &Url) -> PathBuf {
    if is_default_origin(origin) {
        data_dir.join("session.enc")
    } else {
        data_dir.join(format!("session-{}.enc", origin_hash12(origin)))
    }
}

pub fn env_origin_value() -> Option<String> {
    std::env::var("MCII_API_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub fn resolve_origin_from_settings(settings: &DesktopSettings) -> Result<(Url, bool), String> {
    if let Some(env_raw) = env_origin_value() {
        return normalize_api_origin(&env_raw).map(|u| (u, true));
    }
    if let Some(custom) = settings.api_origin.as_deref() {
        if let Ok(url) = normalize_api_origin(custom) {
            return Ok((url, false));
        }
    }
    Ok((default_origin_url(), false))
}

#[allow(dead_code)]
pub fn resolve_origin() -> Result<Url, String> {
    if let Some(env_raw) = env_origin_value() {
        return normalize_api_origin(&env_raw);
    }
    Ok(default_origin_url())
}

pub fn resolve_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Ok(profile) = std::env::var("MCII_DESKTOP_TEST_PROFILE") {
        if !profile.trim().is_empty() {
            let dir = PathBuf::from(profile);
            std::fs::create_dir_all(&dir).map_err(|e| format!("创建测试目录失败: {e}"))?;
            return Ok(dir);
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
    Ok(dir)
}

pub fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

pub fn parse_windows_proxy_server(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let normalize_endpoint = |ep: &str| -> Option<String> {
        let e = ep.trim().trim_end_matches('/');
        if e.is_empty() {
            return None;
        }
        let candidate = if e.starts_with("http://") || e.starts_with("https://") {
            e.to_string()
        } else if e.contains("://") {
            return None;
        } else {
            format!("http://{e}")
        }
        ;
        let parsed = Url::parse(&candidate).ok()?;
        if parsed.host_str().is_some() && parsed.port_or_known_default().is_some() {
            Some(candidate)
        } else {
            None
        }
    };

    if !trimmed.contains('=') && !trimmed.contains(';') {
        return normalize_endpoint(trimmed);
    }

    let mut https_ep = None;
    let mut http_ep = None;
    let mut bare_ep = None;
    for part in trimmed.split(';') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        if let Some((scheme, val)) = p.split_once('=') {
            match scheme.trim().to_ascii_lowercase().as_str() {
                "https" if https_ep.is_none() => https_ep = normalize_endpoint(val),
                "http" if http_ep.is_none() => http_ep = normalize_endpoint(val),
                _ => {}
            }
        } else if bare_ep.is_none() {
            bare_ep = normalize_endpoint(p);
        }
    }
    https_ep.or(http_ep).or(bare_ep)
}

#[cfg(windows)]
fn read_windows_registry_proxy() -> Option<String> {
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
        REG_DWORD, REG_SZ,
    };
    let to_wide = |s: &str| -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() };
    let subkey = to_wide("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings");
    let mut hkey: HKEY = std::ptr::null_mut();
    unsafe {
        if RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) != 0 {
            return None;
        }
        let mut val_type = 0u32;
        let mut enable = 0u32;
        let mut len = std::mem::size_of::<u32>() as u32;
        let ok_enable = RegQueryValueExW(
            hkey,
            to_wide("ProxyEnable").as_ptr(),
            std::ptr::null_mut(),
            &mut val_type,
            &mut enable as *mut _ as *mut u8,
            &mut len,
        ) == 0
            && val_type == REG_DWORD
            && enable != 0;
        if !ok_enable {
            RegCloseKey(hkey);
            return None;
        }
        let name_w = to_wide("ProxyServer");
        let mut str_type = 0u32;
        let mut byte_len = 0u32;
        if RegQueryValueExW(
            hkey,
            name_w.as_ptr(),
            std::ptr::null_mut(),
            &mut str_type,
            std::ptr::null_mut(),
            &mut byte_len,
        ) != 0
            || str_type != REG_SZ
            || byte_len < 2
            || byte_len > 4096
        {
            RegCloseKey(hkey);
            return None;
        }
        let mut buf = vec![0u16; (byte_len as usize + 1) / 2];
        let res = RegQueryValueExW(
            hkey,
            name_w.as_ptr(),
            std::ptr::null_mut(),
            &mut str_type,
            buf.as_mut_ptr() as *mut u8,
            &mut byte_len,
        );
        RegCloseKey(hkey);
        if res != 0 {
            return None;
        }
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let raw = String::from_utf16_lossy(&buf[..end]);
        parse_windows_proxy_server(&raw)
    }
}

#[cfg(not(windows))]
fn read_windows_registry_proxy() -> Option<String> {
    None
}

fn current_system_proxy_url() -> Option<String> {
    if let Some(win_proxy) = read_windows_registry_proxy() {
        return Some(win_proxy);
    }
    for var in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(val) = std::env::var(var) {
            if let Some(parsed) = parse_windows_proxy_server(&val) {
                return Some(parsed);
            }
        }
    }
    None
}

static SYS_PROXY_CLIENT_CACHE: std::sync::Mutex<Option<(String, reqwest::Client)>> =
    std::sync::Mutex::new(None);

fn get_or_build_system_proxy_client() -> Option<reqwest::Client> {
    let proxy_url = current_system_proxy_url()?;
    if let Ok(guard) = SYS_PROXY_CLIENT_CACHE.lock() {
        if let Some((cached_url, client)) = guard.as_ref() {
            if cached_url == &proxy_url {
                return Some(client.clone());
            }
        }
    }
    let proxy = reqwest::Proxy::all(&proxy_url).ok()?;
    let client = reqwest::Client::builder()
        .proxy(proxy)
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(8))
        .read_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(30))
        .build()
        .ok()?;
    if let Ok(mut guard) = SYS_PROXY_CLIENT_CACHE.lock() {
        *guard = Some((proxy_url, client.clone()));
    }
    Some(client)
}

fn is_loopback_target(url: &Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
}

pub async fn send_http_smart(
    state: &AppState,
    method: reqwest::Method,
    url: &Url,
    headers: HeaderMap,
    body: Option<&Value>,
    timeout: Duration,
    prefer_sys_proxy: bool,
) -> Result<reqwest::Response, reqwest::Error> {
    let build_req = |client: &reqwest::Client| {
        let mut r = client
            .request(method.clone(), url.clone())
            .headers(headers.clone())
            .timeout(timeout);
        if let Some(payload) = body {
            r = r.json(payload);
        }
        r
    };

    if is_loopback_target(url) {
        return build_req(&state.client).send().await;
    }

    let proxy_client_opt = get_or_build_system_proxy_client();
    if prefer_sys_proxy {
        if let Some(proxy_client) = proxy_client_opt {
            match build_req(&proxy_client).send().await {
                Ok(resp) => return Ok(resp),
                Err(_) => return build_req(&state.client).send().await,
            }
        }
        build_req(&state.client).send().await
    } else {
        match build_req(&state.client).send().await {
            Ok(resp) => Ok(resp),
            Err(primary_err) => {
                if let Some(proxy_client) = proxy_client_opt {
                    if let Ok(resp) = build_req(&proxy_client).send().await {
                        return Ok(resp);
                    }
                }
                Err(primary_err)
            }
        }
    }
}

#[cfg(windows)]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CRYPT_INTEGER_BLOB};

    unsafe {
        let mut in_blob = CRYPT_INTEGER_BLOB {
            cbData: plain.len() as u32,
            pbData: plain.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = CryptProtectData(
            &mut in_blob,
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            &mut out_blob,
        );
        if ok == 0 {
            return Err("会话加密失败".to_string());
        }
        let encrypted = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        LocalFree(out_blob.pbData as _);
        Ok(encrypted)
    }
}

#[cfg(windows)]
fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};

    unsafe {
        let mut in_blob = CRYPT_INTEGER_BLOB {
            cbData: cipher.len() as u32,
            pbData: cipher.as_ptr() as *mut u8,
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: std::ptr::null_mut(),
        };
        let ok = CryptUnprotectData(
            &mut in_blob,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            0,
            &mut out_blob,
        );
        if ok == 0 {
            return Err("会话解密失败".to_string());
        }
        let plain = std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize).to_vec();
        LocalFree(out_blob.pbData as _);
        Ok(plain)
    }
}

#[cfg(not(windows))]
fn dpapi_protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    Ok(plain.to_vec())
}

#[cfg(not(windows))]
fn dpapi_unprotect(cipher: &[u8]) -> Result<Vec<u8>, String> {
    Ok(cipher.to_vec())
}

static MIRROR_SESSION_MUTEX: Mutex<()> = Mutex::const_new(());

pub fn mirror_admin_session_path(data_dir: &Path, origin: &Url) -> PathBuf {
    data_dir.join(format!("mirror-admin-{}.enc", origin_hash12(origin)))
}

pub fn mirror_admin_password_path(data_dir: &Path, origin: &Url) -> PathBuf {
    data_dir.join(format!("mirror-admin-pass-{}.enc", origin_hash12(origin)))
}

fn read_standalone_mirror_session(data_dir: &Path, origin: &Url) -> Option<String> {
    let primary = mirror_admin_session_path(data_dir, origin);
    let bytes = std::fs::read(&primary).ok()?;
    let plain = dpapi_unprotect(&bytes).ok()?;
    let token = String::from_utf8(plain).ok()?;
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

pub fn restore_mirror_admin_password(data_dir: &Path, origin: &Url) -> Option<String> {
    let path = mirror_admin_password_path(data_dir, origin);
    let bytes = std::fs::read(&path).ok()?;
    let plain = dpapi_unprotect(&bytes).ok()?;
    let pass = String::from_utf8(plain).ok()?;
    if pass.is_empty() {
        None
    } else {
        Some(pass)
    }
}

pub async fn save_mirror_admin_password(
    data_dir: &Path,
    origin: &Url,
    password: Option<&str>,
) -> Result<(), String> {
    let _guard = MIRROR_SESSION_MUTEX.lock().await;
    let path = mirror_admin_password_path(data_dir, origin);
    match password {
        None => match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("清理自建服管理员凭据失败: {e}")),
        },
        Some(value) => {
            let encrypted = dpapi_protect(value.as_bytes())?;
            tokio::fs::write(path, encrypted)
                .await
                .map_err(|e| format!("保存自建服管理员凭据失败: {e}"))
        }
    }
}

pub fn restore_mirror_admin_session(data_dir: &Path, origin: &Url) -> Option<String> {
    if let Some(token) = read_standalone_mirror_session(data_dir, origin) {
        return Some(token);
    }
    if !is_default_origin(origin) {
        return restore_session_for(data_dir, origin);
    }
    None
}

pub async fn save_mirror_admin_session(
    data_dir: &Path,
    origin: &Url,
    token: Option<&str>,
) -> Result<(), String> {
    let _guard = MIRROR_SESSION_MUTEX.lock().await;
    let path = mirror_admin_session_path(data_dir, origin);
    match token {
        None => match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("清理自建服管理员会话失败: {e}")),
        },
        Some(value) => {
            let encrypted = dpapi_protect(value.as_bytes())?;
            tokio::fs::write(path, encrypted)
                .await
                .map_err(|e| format!("保存自建服管理员会话失败: {e}"))
        }
    }
}

pub async fn clear_mirror_admin_session_if_matches(
    data_dir: &Path,
    origin: &Url,
    expected_token: &str,
) {
    let _guard = MIRROR_SESSION_MUTEX.lock().await;
    if read_standalone_mirror_session(data_dir, origin).as_deref() == Some(expected_token) {
        let path = mirror_admin_session_path(data_dir, origin);
        let _ = tokio::fs::remove_file(&path).await;
    }
}

pub fn restore_session_for(data_dir: &Path, origin: &Url) -> Option<String> {
    let bytes = std::fs::read(session_path_for(data_dir, origin)).ok()?;
    let plain = dpapi_unprotect(&bytes).ok()?;
    let token = String::from_utf8(plain).ok()?;
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

pub async fn save_session(state: &AppState, token: Option<String>) -> Result<(), String> {
    let mut guard = state.session.lock().await;
    let origin = state.effective_origin();
    *guard = token.clone();
    let path = session_path_for(&state.data_dir, &origin);
    match token {
        None => {
            let _ = tokio::fs::remove_file(path).await;
            Ok(())
        }
        Some(value) => {
            let encrypted = dpapi_protect(value.as_bytes())?;
            tokio::fs::write(path, encrypted)
                .await
                .map_err(|e| format!("保存登录状态失败: {e}"))
        }
    }
}

pub fn restore_appearance(data_dir: &Path) -> String {
    let path = data_dir.join("appearance.json");
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(parsed) = serde_json::from_str::<AppearanceFile>(&raw) {
            if matches!(parsed.theme.as_str(), "system" | "light" | "dark") {
                return parsed.theme;
            }
        }
    }
    "system".to_string()
}

pub fn restore_settings(data_dir: &Path) -> DesktopSettings {
    let path = data_dir.join("settings.json");
    if let Ok(raw) = std::fs::read_to_string(path) {
        if let Ok(parsed) = serde_json::from_str::<DesktopSettings>(&raw) {
            return parsed.sanitized();
        }
    }
    DesktopSettings::default()
}

static SETTINGS_TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub async fn update_settings<F>(state: &AppState, mutator: F) -> Result<DesktopSettings, String>
where
    F: FnOnce(&DesktopSettings) -> DesktopSettings,
{
    let mut guard = state.settings.lock().await;
    let clean = mutator(&guard).sanitized();
    let seq = SETTINGS_TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let file = state.data_dir.join("settings.json");
    let tmp = state
        .data_dir
        .join(format!("settings.json.{}-{seq}.tmp", std::process::id()));
    let payload = serde_json::to_string_pretty(&clean)
        .map_err(|e| format!("序列化设置失败: {e}"))?;
    if let Err(e) = tokio::fs::write(&tmp, payload).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(format!("写入设置失败: {e}"));
    }
    if let Err(e) = tokio::fs::rename(&tmp, &file).await {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(format!("更新设置失败: {e}"));
    }
    *guard = clean.clone();
    Ok(clean)
}

#[allow(dead_code)]
pub async fn save_settings(state: &AppState, next: DesktopSettings) -> Result<DesktopSettings, String> {
    update_settings(state, move |_| next).await
}

pub fn apply_window_theme(window: &WebviewWindow, theme: &str) {
    let target = match theme {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    let _ = window.set_theme(target);
}

pub async fn set_appearance(
    state: &AppState,
    window: &WebviewWindow,
    theme: String,
) -> Result<String, String> {
    if !matches!(theme.as_str(), "system" | "light" | "dark") {
        return Err("未知的外观模式".to_string());
    }
    let _guard = state.theme_lock.lock().await;
    let file = state.data_dir.join("appearance.json");
    let tmp = state.data_dir.join("appearance.json.tmp");
    let payload = serde_json::to_string(&AppearanceFile { theme: theme.clone() })
        .map_err(|e| format!("序列化主题失败: {e}"))?;
    tokio::fs::write(&tmp, payload)
        .await
        .map_err(|e| format!("写入主题配置失败: {e}"))?;
    tokio::fs::rename(&tmp, &file)
        .await
        .map_err(|e| format!("更新主题配置失败: {e}"))?;
    *state.theme.lock().await = theme.clone();
    apply_window_theme(window, &theme);
    Ok(theme)
}

pub fn validate_api_path(path: &str) -> Result<(), String> {
    let valid_prefix = path.starts_with("/api/");
    let valid_chars = path.bytes().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'_' | b'/' | b'?' | b'=' | b'&' | b'%' | b'|' | b':' | b'.' | b'-')
    });
    if !valid_prefix || !valid_chars {
        return Err("无效请求".to_string());
    }
    Ok(())
}

pub fn validate_uuid(id: &str) -> Result<&str, String> {
    let bytes = id.as_bytes();
    let valid = bytes.len() == 36
        && bytes[8] == b'-'
        && bytes[13] == b'-'
        && bytes[18] == b'-'
        && bytes[23] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(i, b)| matches!(i, 8 | 13 | 18 | 23) || b.is_ascii_hexdigit());
    if !valid {
        return Err("标识无效".to_string());
    }
    Ok(id)
}

pub async fn api_request_checked(
    state: &AppState,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
    etag: Option<&str>,
) -> Result<reqwest::Response, (Option<u16>, String)> {
    validate_api_path(path).map_err(|m| (None, m))?;
    let (origin, token) = {
        let session_guard = state.session.lock().await;
        (state.effective_origin(), session_guard.clone())
    };
    let url = origin
        .join(path)
        .map_err(|_| (None, "无效请求地址".to_string()))?;

    let mut headers = HeaderMap::new();
    if let Some(tok) = token {
        let auth = HeaderValue::from_str(&format!("Bearer {tok}"))
            .map_err(|_| (None, "会话凭证无效".to_string()))?;
        headers.insert(AUTHORIZATION, auth);
    }
    if body.is_some() {
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }
    if let Some(tag) = etag {
        if let Ok(val) = HeaderValue::from_str(tag) {
            headers.insert(IF_NONE_MATCH, val);
        }
    }

    let prefer_proxy = !is_default_origin(&origin);
    let response = send_http_smart(
        state,
        method,
        &url,
        headers,
        body,
        Duration::from_secs(25),
        prefer_proxy,
    )
    .await
    .map_err(|e| {
        let msg = if e.is_connect() {
            format!("无法连接服务端（{}），请确认服务端已启动且地址可达", origin)
        } else if e.is_timeout() {
            "连接服务端超时，请检查网络或稍后重试".to_string()
        } else {
            format!("网络请求失败: {e}")
        };
        (None, msg)
    })?;

    let status = response.status();
    if !status.is_success() && status.as_u16() != 304 {
        let code = status.as_u16();
        let msg = match response.json::<Value>().await {
            Ok(data) => data
                .get("error")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("请求失败 (HTTP {code})")),
            Err(_) => format!("请求失败 (HTTP {code})"),
        };
        return Err((Some(code), msg));
    }
    Ok(response)
}

pub async fn api_request(
    state: &AppState,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
    etag: Option<&str>,
) -> Result<reqwest::Response, String> {
    api_request_checked(state, method, path, body, etag)
        .await
        .map_err(|(_, msg)| msg)
}

pub async fn api_json(
    state: &AppState,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    let response = api_request(state, method, path, body, None).await?;
    response
        .json::<Value>()
        .await
        .map_err(|e| format!("解析响应失败: {e}"))
}
