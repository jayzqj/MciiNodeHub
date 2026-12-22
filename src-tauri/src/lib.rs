mod api;

#[cfg(windows)]
fn disable_browser_chrome(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Settings3, ICoreWebView2Settings4,
    };
    use windows_core::Interface;
    let _ = window.with_webview(|webview| unsafe {
        if let Ok(core) = webview.controller().CoreWebView2() {
            if let Ok(settings) = core.Settings() {
                let _ = settings.SetAreDefaultContextMenusEnabled(false);
                let _ = settings.SetAreDevToolsEnabled(false);
                if let Ok(settings3) = settings.cast::<ICoreWebView2Settings3>() {
                    let _ = settings3.SetAreBrowserAcceleratorKeysEnabled(false);
                }
                if let Ok(settings4) = settings.cast::<ICoreWebView2Settings4>() {
                    let _ = settings4.SetIsGeneralAutofillEnabled(false);
                    let _ = settings4.SetIsPasswordAutosaveEnabled(false);
                }
            }
        }
    });
}

mod all_nodes;
mod engine;
mod nodes;
mod profiles_local;
mod proxy;
mod tray;
mod updater;

use std::sync::Arc;

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tokio::sync::Mutex;
use url::Url;

use api::{
    api_json, api_request, api_request_checked, apply_window_theme, build_http_client,
    resolve_data_dir, resolve_origin_from_settings, restore_appearance, restore_session_for,
    restore_settings, save_session, set_appearance, validate_uuid, AppState,
    DesktopSettings,
};
use all_nodes::AllNodesManager;
use engine::{Engine, EngineInfo, MirrorProbe, ProgressEvent, TestResult};
use nodes::{
    export_yaml, fetch_upstream, normalize_nodes, normalize_with_keywords, signature_of,
    validated_upstream, NormalizedNode, DEFAULT_FILTER_KEYWORDS,
};
use proxy::{
    preview_groups_from_yaml, relaunch_elevated, ActiveProxySource, ProxiesSnapshot, ProxyManager,
    ProxyStatus, StartProxyInput,
};

#[derive(Debug, Deserialize)]
struct PreviewInput {
    kind: Option<String>,
    url: Option<String>,
    body: Option<String>,
    keywords: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
struct PreviewDraft {
    signature: String,
    upstream: Option<String>,
    keywords: Vec<String>,
    quota: Option<Value>,
}

#[derive(Debug, Serialize)]
struct PreviewResponse {
    nodes: Vec<NormalizedNode>,
    skipped: usize,
    filtered: usize,
    duplicates: usize,
    draft: PreviewDraft,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PullResponse {
    etag: Option<String>,
    version: i64,
    fetched_at: Option<String>,
    nodes: Option<Value>,
}

#[tauri::command]
async fn mcii_appearance_get(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.theme.lock().await.clone())
}

#[tauri::command]
async fn mcii_appearance_set(
    app: AppHandle,
    state: State<'_, AppState>,
    theme: String,
) -> Result<String, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "窗口不存在".to_string())?;
    set_appearance(&state, &window, theme).await
}

#[tauri::command]
async fn mcii_window_state(app: AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "窗口不存在".to_string())?;
    window
        .is_maximized()
        .map_err(|e| format!("读取窗口状态失败: {e}"))
}

#[tauri::command]
async fn mcii_window_action(app: AppHandle, action: String) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "窗口不存在".to_string())?;
    match action.as_str() {
        "minimize" => window.minimize().map_err(|e| format!("最小化失败: {e}")),
        "toggle-maximize" => {
            let max = window
                .is_maximized()
                .map_err(|e| format!("读取窗口状态失败: {e}"))?;
            if max {
                window
                    .unmaximize()
                    .map_err(|e| format!("还原窗口失败: {e}"))
            } else {
                window
                    .maximize()
                    .map_err(|e| format!("最大化窗口失败: {e}"))
            }
        }
        "tray" => window.hide().map_err(|e| format!("最小化到托盘失败: {e}")),
        "exit" => { app.exit(0); Ok(()) }
        _ => Err("未知的窗口操作".to_string()),
    }
}

#[tauri::command]
async fn mcii_auth(
    state: State<'_, AppState>,
    mode: String,
    input: Value,
) -> Result<Value, String> {
    if !matches!(mode.as_str(), "register" | "login") {
        return Err("无效登录类型".to_string());
    }
    let data = api_json(
        &state,
        Method::POST,
        &format!("/api/auth/{mode}"),
        Some(&input),
    )
    .await?;
    store_sign_in(&state, data).await
}

async fn store_sign_in(state: &AppState, data: Value) -> Result<Value, String> {
    let token = data
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "未返回会话凭证".to_string())?
        .to_string();
    let user = data.get("user").cloned().unwrap_or(Value::Null);
    state.all_nodes.reset_context().await;
    save_session(state, Some(token)).await?;
    state.all_nodes.reset_context().await;
    Ok(user)
}

#[tauri::command]
async fn mcii_auth_options(state: State<'_, AppState>) -> Result<Value, String> {
    api_json(&state, Method::GET, "/api/auth/options", None).await
}

#[tauri::command]
async fn mcii_auth_email_code(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    api_json(&state, Method::POST, "/api/auth/email/code", Some(&input)).await
}

#[tauri::command]
async fn mcii_auth_login_code(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    let data = api_json(&state, Method::POST, "/api/auth/login/code", Some(&input)).await?;
    store_sign_in(&state, data).await
}

#[tauri::command]
async fn mcii_auth_password_reset(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    api_json(&state, Method::POST, "/api/auth/password/reset", Some(&input)).await
}

#[tauri::command]
async fn mcii_oauth_providers(state: State<'_, AppState>) -> Result<Value, String> {
    api_json(&state, Method::GET, "/api/auth/oauth/providers", None).await
}

#[tauri::command]
async fn mcii_oauth_start(state: State<'_, AppState>, provider: String, link: bool) -> Result<Value, String> {
    if !matches!(provider.as_str(), "github" | "linuxdo") {
        return Err("无效登录方式".to_string());
    }
    let data = api_json(&state, Method::POST, "/api/auth/oauth/start", Some(&json!({
        "provider": provider, "link": link
    }))).await?;
    let url = data.get("url").and_then(Value::as_str).and_then(|value| Url::parse(value).ok())
        .ok_or_else(|| "未返回授权地址".to_string())?;
    if url.origin() != state.effective_origin().origin()
        || !url.path().starts_with("/api/auth/oauth/browser/")
        || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some() {
        return Err("授权地址与当前服务端不一致".to_string());
    }
    open_authorization_browser(&url)?;
    Ok(json!({
        "poll":data.get("poll"), "code":data.get("code"), "expiresIn":data.get("expiresIn")
    }))
}

#[cfg(windows)]
fn open_authorization_browser(url: &Url) -> Result<(), String> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let verb: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let target: Vec<u16> = url.as_str().encode_utf16().chain(Some(0)).collect();
    let result = unsafe { ShellExecuteW(
        std::ptr::null_mut(), verb.as_ptr(), target.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL
    ) };
    if (result as isize) <= 32 {
        return Err("无法打开系统默认浏览器".to_string());
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_authorization_browser(url: &Url) -> Result<(), String> {
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    std::process::Command::new(opener).arg(url.as_str()).spawn()
        .map(|_| ()).map_err(|e| format!("无法打开系统默认浏览器: {e}"))
}

#[tauri::command]
async fn mcii_oauth_poll(state: State<'_, AppState>, poll: String) -> Result<Value, String> {
    let data = api_json(&state, Method::POST, "/api/auth/oauth/poll", Some(&json!({"poll":poll}))).await?;
    if data.get("pending")==Some(&Value::Bool(true)) || data.get("linked")==Some(&Value::Bool(true)) {
        return Ok(data);
    }
    Ok(json!({"user":store_sign_in(&state,data).await?}))
}

#[tauri::command]
async fn mcii_me(state: State<'_, AppState>) -> Result<Value, String> {
    if state.session.lock().await.is_none() {
        return Ok(Value::Null);
    }
    match api_request_checked(&state, Method::GET, "/api/me", None, None).await {
        Ok(resp) => resp
            .json::<Value>()
            .await
            .map_err(|e| format!("解析响应失败: {e}")),
        Err((Some(401), _)) => {
            let _ = save_session(&state, None).await;
            state.all_nodes.reset_context().await;
            Ok(Value::Null)
        }
        Err((_, msg)) => Err(msg),
    }
}

#[tauri::command]
async fn mcii_avatar(state: State<'_, AppState>, avatar: Option<String>) -> Result<Value, String> {
    api_json(
        &state,
        Method::PUT,
        "/api/me/avatar",
        Some(&json!({"avatar":avatar})),
    )
    .await
}

#[tauri::command]
async fn mcii_profile_update(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    api_json(&state, Method::PUT, "/api/me/profile", Some(&input)).await
}

#[tauri::command]
async fn mcii_password_change(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    api_json(&state, Method::PUT, "/api/me/password", Some(&input)).await
}

#[tauri::command]
async fn mcii_me_email_code(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    api_json(&state, Method::POST, "/api/me/email/code", Some(&input)).await
}

#[tauri::command]
async fn mcii_me_email_bind(state: State<'_, AppState>, input: Value) -> Result<Value, String> {
    api_json(&state, Method::PUT, "/api/me/email", Some(&input)).await
}

#[tauri::command]
async fn mcii_oauth_unbind(state: State<'_, AppState>, provider: String) -> Result<Value, String> {
    if !matches!(provider.as_str(), "github" | "linuxdo") {
        return Err("无效第三方平台".to_string());
    }
    api_json(
        &state,
        Method::DELETE,
        &format!("/api/me/identities/{provider}"),
        None,
    )
    .await
}

#[tauri::command]
async fn mcii_logout(state: State<'_, AppState>) -> Result<(), String> {
    if state.session.lock().await.is_some() {
        let _ = api_request(&state, Method::POST, "/api/auth/logout", None, None).await;
    }
    state.all_nodes.reset_context().await;
    save_session(&state, None).await
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogFilters {
    country: Option<String>,
    countries: Option<Vec<String>>,
    test_region: Option<String>,
    provider: Option<String>,
    favorites: Option<bool>,
    exclusive: Option<bool>,
    sort: Option<String>,
    q: Option<String>,
    page: Option<u32>,
}

fn decimal_id(id: &str, allow_zero: bool) -> Result<&str, String> {
    if id == "0" && allow_zero {
        return Ok(id);
    }
    if id.is_empty()
        || id.len() > 18
        || id.starts_with('0')
        || !id.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err("标识无效".into());
    }
    Ok(id)
}

#[tauri::command]
async fn mcii_source_options(state: State<'_, AppState>) -> Result<Value, String> {
    api_json(&state, Method::GET, "/api/source-options", None).await
}

#[tauri::command]
async fn mcii_catalog_countries(state: State<'_, AppState>) -> Result<Value, String> {
    api_json(&state, Method::GET, "/api/catalog/countries", None).await
}

#[tauri::command]
async fn mcii_providers(
    state: State<'_, AppState>,
    query: Option<String>,
    favorites: bool,
) -> Result<Value, String> {
    let mut url = Url::parse("http://localhost/api/providers").unwrap();
    url.query_pairs_mut()
        .append_pair("q", query.as_deref().unwrap_or(""))
        .append_pair("favorites", if favorites { "1" } else { "0" });
    let query = url.query().unwrap_or("").replace('+', "%20");
    api_json(
        &state,
        Method::GET,
        &format!("/api/providers?{query}"),
        None,
    )
    .await
}

#[tauri::command]
async fn mcii_provider_favorite(
    state: State<'_, AppState>,
    id: String,
    favorite: bool,
) -> Result<Value, String> {
    let id = decimal_id(&id, false)?;
    let method = if favorite {
        Method::PUT
    } else {
        Method::DELETE
    };
    api_json(
        &state,
        method,
        &format!("/api/providers/{id}/favorite"),
        None,
    )
    .await
}

#[tauri::command]
async fn mcii_rule_profiles(
    state: State<'_, AppState>,
    id: Option<String>,
) -> Result<Value, String> {
    let path = if let Some(id) = id {
        format!("/api/rule-profiles/{}", decimal_id(&id, true)?)
    } else {
        "/api/rule-profiles".into()
    };
    api_json(&state, Method::GET, &path, None).await
}

#[tauri::command]
async fn mcii_rule_profile_save(
    state: State<'_, AppState>,
    id: Option<String>,
    input: Value,
) -> Result<Value, String> {
    let (method, path) = if let Some(id) = id {
        (
            Method::PUT,
            format!("/api/rule-profiles/{}", decimal_id(&id, true)?),
        )
    } else {
        (Method::POST, "/api/rule-profiles".into())
    };
    api_json(&state, method, &path, Some(&input)).await
}

#[tauri::command]
async fn mcii_rule_profile_delete(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let id = decimal_id(&id, true)?;
    api_request(
        &state,
        Method::DELETE,
        &format!("/api/rule-profiles/{id}"),
        None,
        None,
    )
    .await?;
    Ok(())
}

#[tauri::command]
async fn mcii_subscription_selection(
    state: State<'_, AppState>,
    id: String,
) -> Result<Value, String> {
    let id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::GET,
        &format!("/api/subscriptions/{id}/selection"),
        None,
    )
    .await
}

#[tauri::command]
async fn mcii_composition_yaml(state: State<'_, AppState>, input: Value) -> Result<String, String> {
    api_request(
        &state,
        Method::POST,
        "/api/compositions/yaml",
        Some(&input),
        None,
    )
    .await?
    .text()
    .await
    .map_err(|e| format!("读取组合失败: {e}"))
}

#[tauri::command]
async fn mcii_subscription_yaml(state: State<'_, AppState>, id: String) -> Result<String, String> {
    let id = validate_uuid(&id)?;
    let path = format!("/api/subscriptions/{id}/yaml");
    let mut last_err = String::new();
    for attempt in 0..2 {
        match api_request(&state, Method::GET, &path, None, None).await {
            Ok(resp) => match resp.text().await {
                Ok(text) => return Ok(text),
                Err(e) => last_err = format!("读取组合失败: {e}"),
            },
            Err(e) => {
                last_err = e;
                if attempt == 0 && (last_err.contains("超时") || last_err.contains("连接") || last_err.contains("502") || last_err.contains("503")) {
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    continue;
                }
                return Err(last_err);
            }
        }
        if attempt == 0 {
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
    }
    Err(last_err)
}

#[tauri::command]
async fn mcii_catalog(
    state: State<'_, AppState>,
    mine: bool,
    after: Option<String>,
    filters: Option<CatalogFilters>,
) -> Result<Value, String> {
    let mut url = Url::parse("http://localhost/api/catalog").unwrap();
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("mine", if mine { "1" } else { "0" });
        if let Some(cursor) = after.filter(|s| !s.is_empty()) {
            q.append_pair("after", &cursor);
        }
        let filters = filters.unwrap_or_default();
        for (key, value) in [
            ("country", filters.country),
            ("testRegion", filters.test_region),
            ("provider", filters.provider),
            ("sort", filters.sort),
            ("q", filters.q.filter(|s| !s.trim().is_empty())),
        ] {
            if let Some(value) = value {
                q.append_pair(key, &value);
            }
        }
        if let Some(list) = filters.countries.filter(|v| !v.is_empty()) {
            q.append_pair("countries", &list.join(","));
        }
        if filters.favorites == Some(true) {
            q.append_pair("favorites", "1");
        }
        if filters.exclusive == Some(true) {
            q.append_pair("exclusive", "1");
        }
        if let Some(p) = filters.page.filter(|v| *v >= 1) {
            q.append_pair("page", &p.to_string());
        }
    }
    let path = format!("{}?{}", url.path(), url.query().unwrap_or(""));
    api_json(&state, Method::GET, &path, None).await
}

#[tauri::command]
async fn mcii_details(
    state: State<'_, AppState>,
    id: String,
    version: i64,
    page: i64,
    countries: Option<Vec<String>>,
) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    let mut url = Url::parse(&format!("http://localhost/api/sources/{safe_id}/details")).unwrap();
    url.query_pairs_mut()
        .append_pair("version", &version.to_string())
        .append_pair("page", &page.to_string())
        .append_pair("withNodes", "1");
    if let Some(list) = countries.filter(|v| !v.is_empty()) {
        url.query_pairs_mut().append_pair("countries", &list.join(","));
    }
    let path = format!("{}?{}", url.path(), url.query().unwrap_or(""));
    api_json(&state, Method::GET, &path, None).await
}

#[tauri::command]
async fn mcii_preview(
    state: State<'_, AppState>,
    input: PreviewInput,
) -> Result<PreviewResponse, String> {
    if state.session.lock().await.is_none() {
        return Err("请先登录".to_string());
    }
    let kind = input.kind.as_deref().unwrap_or("");
    let (raw_body, upstream, quota) = match kind {
        "url" => {
            let valid = validated_upstream(input.url.as_deref().unwrap_or(""))?;
            let (fetched, quota) = fetch_upstream(valid.as_str()).await?;
            (fetched, Some(valid.to_string()), quota)
        }
        "list" => (input.body.unwrap_or_default(), None, None),
        _ => return Err("请选择来源类型".to_string()),
    };

    let keywords: Vec<String> = input.keywords.unwrap_or_else(|| {
        DEFAULT_FILTER_KEYWORDS
            .iter()
            .map(|value| (*value).into())
            .collect()
    });
    if keywords.len() > 64
        || keywords
            .iter()
            .any(|word| word.trim().is_empty() || word.trim().chars().count() > 80)
    {
        return Err("过滤关键词需为最多 64 条非空文字，每条不超过 80 字".into());
    }
    let keywords: Vec<String> = keywords
        .into_iter()
        .map(|value| value.trim().to_lowercase())
        .collect();
    let parsed = normalize_with_keywords(&raw_body, &keywords)?;
    let signature = signature_of(&parsed.nodes)?;
    Ok(PreviewResponse {
        nodes: parsed.nodes,
        skipped: parsed.skipped,
        filtered: parsed.filtered,
        duplicates: parsed.duplicates,
        draft: PreviewDraft {
            signature,
            upstream,
            quota,
            keywords,
        },
    })
}

#[tauri::command]
async fn mcii_ticket(
    state: State<'_, AppState>,
    kind: String,
    data: Value,
) -> Result<Value, String> {
    let payload = if kind == "publish" {
        json!({ "type": kind, "draft": data })
    } else {
        json!({ "type": kind, "sources": data })
    };
    api_json(&state, Method::POST, "/api/test-ticket", Some(&payload)).await
}

#[tauri::command]
async fn mcii_publish(
    state: State<'_, AppState>,
    id: Option<String>,
    input: Value,
) -> Result<Value, String> {
    match id {
        Some(sid) if !sid.is_empty() => {
            let safe_id = validate_uuid(&sid)?;
            api_json(
                &state,
                Method::PUT,
                &format!("/api/sources/{safe_id}"),
                Some(&input),
            )
            .await
        }
        _ => api_json(&state, Method::POST, "/api/sources", Some(&input)).await,
    }
}

#[tauri::command]
async fn mcii_source_edit_info(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::GET,
        &format!("/api/sources/{safe_id}/edit"),
        None,
    )
    .await
}

#[tauri::command]
fn mcii_origin(state: State<'_, AppState>) -> String {
    state.effective_origin().as_str().trim_end_matches('/').to_string()
}

#[tauri::command]
async fn mcii_bootstrap(state: State<'_, AppState>) -> Result<Value, String> {
    api_json(&state, Method::GET, "/api/bootstrap", None).await
}

#[tauri::command]
async fn mcii_source_shares_list(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::GET,
        &format!("/api/sources/{safe_id}/shares"),
        None,
    )
    .await
}

#[tauri::command]
async fn mcii_source_shares_add(
    state: State<'_, AppState>,
    id: String,
    target: String,
) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::POST,
        &format!("/api/sources/{safe_id}/shares"),
        Some(&json!({ "target": target })),
    )
    .await
}

#[tauri::command]
async fn mcii_source_shares_remove(
    state: State<'_, AppState>,
    id: String,
    account_id: String,
) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    if !account_id.bytes().all(|b| b.is_ascii_digit()) || account_id.is_empty() {
        return Err("无效的用户 ID".to_string());
    }
    let _ = api_request(
        &state,
        Method::DELETE,
        &format!("/api/sources/{safe_id}/shares/{account_id}"),
        None,
        None,
    )
    .await?;
    Ok(Value::Null)
}

#[tauri::command]
async fn mcii_source_patch(
    state: State<'_, AppState>,
    id: String,
    input: Value,
) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::PATCH,
        &format!("/api/sources/{safe_id}"),
        Some(&input),
    )
    .await
}

#[tauri::command]
async fn mcii_settings_get(state: State<'_, AppState>) -> Result<DesktopSettings, String> {
    Ok(state.settings.lock().await.clone())
}

#[tauri::command]
async fn mcii_settings_set(
    state: State<'_, AppState>,
    input: DesktopSettings,
) -> Result<DesktopSettings, String> {
    crate::api::update_settings(&state, move |current| {
        crate::api::merge_settings_preserve_extensions(current, input)
    })
    .await
}

#[tauri::command]
async fn mcii_proxy_status(state: State<'_, AppState>) -> Result<ProxyStatus, String> {
    Ok(state.proxy.status(&state).await)
}

#[tauri::command]
async fn mcii_proxy_start(
    app: AppHandle,
    state: State<'_, AppState>,
    input: StartProxyInput,
) -> Result<ProxyStatus, String> {
    let status = state.proxy.start(&app, &state, input).await?;
    tray::publish_status(&app,status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_stop(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, String> {
    let status = state.proxy.stop(&state).await;
    tray::publish_status(&app,status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_pause(app: AppHandle, state: State<'_, AppState>) -> Result<ProxyStatus, String> {
    let status=state.proxy.toggle_pause(&app,&state).await?;
    tray::publish_status(&app,status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_set_mode(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
) -> Result<ProxyStatus, String> {
    let status = state.proxy.set_mode(&state, mode).await?;
    tray::publish_status(&app,status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_set_system_proxy(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<ProxyStatus, String> {
    let status = state.proxy.set_system_proxy(&state, enabled).await?;
    tray::publish_status(&app,status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_set_tun(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<ProxyStatus, String> {
    let status = state.proxy.set_tun(&app, &state, enabled).await?;
    tray::publish_status(&app,status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_elevate(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let _ = state.proxy.stop(&state).await;
    relaunch_elevated()?;
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        app.exit(0);
    });
    Ok(())
}

#[tauri::command]
async fn mcii_proxy_proxies(state: State<'_, AppState>) -> Result<ProxiesSnapshot, String> {
    state.proxy.proxies().await
}

#[tauri::command]
async fn mcii_proxy_select(
    app: AppHandle,
    state: State<'_, AppState>,
    group: String,
    name: String,
) -> Result<ProxyStatus, String> {
    let status = state.proxy.select_proxy(&state, group, name).await?;
    let _ = app.emit("mcii:proxy-stats", status.clone());
    Ok(status)
}

#[tauri::command]
async fn mcii_proxy_test_group(
    app: AppHandle,
    state: State<'_, AppState>,
    group: String,
) -> Result<Value, String> {
    state.proxy.test_group_delay(&app, &state, group).await
}

#[tauri::command]
async fn mcii_proxy_preview_groups(yaml: String) -> Result<ProxiesSnapshot, String> {
    preview_groups_from_yaml(&yaml)
}

#[tauri::command]
async fn mcii_proxy_test_offline_group(
    app: AppHandle,
    state: State<'_, AppState>,
    yaml: String,
    group: String,
    sources: Vec<ActiveProxySource>,
) -> Result<Value, String> {
    state
        .proxy
        .test_offline_group(&app, &state, yaml, group, sources)
        .await
}

#[tauri::command]
async fn mcii_proxy_test_node(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    yaml: Option<String>,
    sources: Option<Vec<ActiveProxySource>>,
) -> Result<Value, String> {
    state
        .proxy
        .test_single_node(&app, &state, name, yaml, sources.unwrap_or_default())
        .await
}

#[tauri::command]
async fn mcii_proxy_report_now(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<usize, String> {
    let count = state.proxy.flush_telemetry_now(&state).await?;
    let status = state.proxy.status(&state).await;
    let _ = app.emit("mcii:proxy-stats", status);
    Ok(count)
}

#[tauri::command]
async fn mcii_unpublish(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    let _ = api_request(
        &state,
        Method::DELETE,
        &format!("/api/sources/{safe_id}"),
        None,
        None,
    )
    .await?;
    Ok(Value::Null)
}

#[tauri::command]
async fn mcii_pull(
    state: State<'_, AppState>,
    id: String,
    etag: Option<String>,
    refresh: bool,
) -> Result<PullResponse, String> {
    let safe_id = validate_uuid(&id)?;
    let base_path = format!("/api/sources/{safe_id}");
    if refresh {
        let _ = api_json(
            &state,
            Method::POST,
            &format!("{base_path}/refresh"),
            Some(&json!({})),
        )
        .await?;
    }
    let resp = api_request(
        &state,
        Method::GET,
        &format!("{base_path}/nodes"),
        None,
        etag.as_deref(),
    )
    .await?;
    let status = resp.status().as_u16();
    let res_etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let version = resp
        .headers()
        .get("x-source-version")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(1);
    let fetched_at = resp
        .headers()
        .get("x-fetched-at")
        .and_then(|v| v.to_str().ok())
        .map(ToString::to_string);
    let nodes = if status == 304 {
        None
    } else {
        Some(
            resp.json::<Value>()
                .await
                .map_err(|e| format!("解析节点列表失败: {e}"))?,
        )
    };
    Ok(PullResponse {
        etag: res_etag,
        version,
        fetched_at,
        nodes,
    })
}

#[tauri::command]
async fn mcii_report(
    state: State<'_, AppState>,
    id: String,
    input: Value,
) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::POST,
        &format!("/api/sources/{safe_id}/reports"),
        Some(&input),
    )
    .await
}

#[tauri::command]
async fn mcii_subscriptions(state: State<'_, AppState>) -> Result<Value, String> {
    api_json(&state, Method::GET, "/api/subscriptions", None).await
}

#[tauri::command]
async fn mcii_save(
    state: State<'_, AppState>,
    id: Option<String>,
    input: Value,
) -> Result<Value, String> {
    match id {
        Some(sid) if !sid.is_empty() => {
            let safe_id = validate_uuid(&sid)?;
            api_json(
                &state,
                Method::PUT,
                &format!("/api/subscriptions/{safe_id}"),
                Some(&input),
            )
            .await
        }
        _ => api_json(&state, Method::POST, "/api/subscriptions", Some(&input)).await,
    }
}

#[tauri::command]
async fn mcii_delete_sub(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    let _ = api_request(
        &state,
        Method::DELETE,
        &format!("/api/subscriptions/{safe_id}"),
        None,
        None,
    )
    .await?;
    Ok(Value::Null)
}

#[tauri::command]
async fn mcii_sub_rotate(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::POST,
        &format!("/api/subscriptions/{safe_id}/rotate"),
        Some(&json!({})),
    )
    .await
}

#[tauri::command]
async fn mcii_sub_refresh(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let safe_id = validate_uuid(&id)?;
    api_json(
        &state,
        Method::POST,
        &format!("/api/subscriptions/{safe_id}/refresh"),
        Some(&json!({})),
    )
    .await
}

#[tauri::command]
async fn mcii_engine_status(state: State<'_, AppState>) -> Result<EngineInfo, String> {
    Ok(state.engine.info().await)
}

async fn resolve_mihomo_cdn_base(state: &AppState) -> Option<String> {
    if let Some(cached) = state.mihomo_cdn_base.lock().await.clone() {
        return Some(cached);
    }
    let eff = state.effective_origin();
    let endpoint = eff.join("/api/client/release").ok()?;
    let resp = crate::api::send_http_smart(
        state,
        Method::GET,
        &endpoint,
        reqwest::header::HeaderMap::new(),
        None,
        std::time::Duration::from_secs(3),
        !crate::api::is_default_origin(&eff),
    )
    .await
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let payload = resp.json::<Value>().await.ok()?;
    let raw = payload.get("mihomoBaseUrl").and_then(Value::as_str)?.trim();
    let parsed = Url::parse(raw).ok()?;
    let host = parsed.host_str().unwrap_or_default();
    let allowed = (parsed.scheme() == "https"
        || (parsed.scheme() == "http" && host == "127.0.0.1"))
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.query().is_none()
        && parsed.fragment().is_none();
    if !allowed {
        return None;
    }
    let normalized = parsed.as_str().trim_end_matches('/').to_string();
    *state.mihomo_cdn_base.lock().await = Some(normalized.clone());
    Some(normalized)
}

#[tauri::command]
async fn mcii_engine_install(
    app: AppHandle,
    state: State<'_, AppState>,
    mirror: Option<String>,
) -> Result<EngineInfo, String> {
    let cdn_base = resolve_mihomo_cdn_base(&state).await;
    state
        .engine
        .install(mirror.as_deref(), cdn_base.as_deref(), |event| {
            let _ = app.emit("mcii:engine-install-progress", event);
        })
        .await
}

#[tauri::command]
async fn mcii_engine_mirrors(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<MirrorProbe>, String> {
    let cdn_base = resolve_mihomo_cdn_base(&state).await;
    state
        .engine
        .probe_mirrors_with_cb(cdn_base.as_deref(), |probe| {
            let _ = app.emit("mcii:engine-mirror-probe", probe);
        })
        .await
}

#[tauri::command]
async fn mcii_test_cancel(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.engine.cancel_test().await)
}

#[tauri::command]
async fn mcii_test(
    app: AppHandle,
    state: State<'_, AppState>,
    nodes: Vec<NormalizedNode>,
    mode: String,
    detect_exit: Option<bool>,
) -> Result<Vec<TestResult>, String> {
    if state.session.lock().await.is_none() {
        return Err("请先登录".to_string());
    }
    if !matches!(mode.as_str(), "publish" | "usage") {
        return Err("无效测试".to_string());
    }
    let configs: Vec<Value> = nodes.iter().map(|n| n.config.clone()).collect();
    let normalized =
        normalize_nodes(&serde_json::to_string(&configs).map_err(|_| "节点序列化失败")?)?;
    if normalized.nodes.len() != nodes.len()
        || normalized
            .nodes
            .iter()
            .zip(nodes.iter())
            .any(|(a, b)| a.id != b.id)
    {
        return Err("待测节点已变化".to_string());
    }

    let concurrency = state.settings.lock().await.test_concurrency;
    let captured_ctx = state.all_nodes.capture_context(&state).await.ok();
    let ctx_res = captured_ctx.clone();
    let app_clone = app.clone();
    let app_res = app.clone();
    let mode_clone = mode.clone();
    let mode_res = mode.clone();
    let all_nodes_res = Arc::clone(&state.all_nodes);
    let cancellable = normalized.nodes.len() > 1 || mode == "publish";
    let test_results = state
        .engine
        .test_with_callbacks(
            &normalized.nodes,
            mode == "publish" || detect_exit.unwrap_or(false),
            concurrency,
            cancellable,
            move |completed, total| {
                let _ = app_clone.emit(
                    "mcii:progress",
                    ProgressEvent {
                        mode: mode_clone.clone(),
                        completed,
                        total,
                    },
                );
            },
            move |res| {
                let _ = app_res.emit(
                    "mcii:test-node-result",
                    json!({ "mode": mode_res, "result": res }),
                );
                if let Some(c) = ctx_res.clone() {
                    let m = Arc::clone(&all_nodes_res);
                    tokio::spawn(async move {
                        let _ = m.record_results_for_ctx(&c, std::slice::from_ref(&res), false).await;
                    });
                }
            },
        )
        .await?;
    if let Some(ctx) = captured_ctx.as_ref() {
        let _ = state.all_nodes.record_results_for_ctx(ctx, &test_results, true).await;
    }
    Ok(test_results)
}

#[tauri::command]
async fn mcii_export(app: AppHandle, nodes: Vec<NormalizedNode>) -> Result<bool, String> {
    if nodes.is_empty() {
        return Err("请先选择节点".to_string());
    }
    let configs: Vec<Value> = nodes.iter().map(|n| n.config.clone()).collect();
    let parsed = normalize_nodes(&serde_json::to_string(&configs).map_err(|_| "节点序列化失败")?)?;
    let yaml = export_yaml(
        &parsed
            .nodes
            .into_iter()
            .map(|n| n.config)
            .collect::<Vec<_>>(),
    )?;

    if std::env::var("MCII_DESKTOP_TEST_PROFILE").is_ok() {
        if let Ok(test_target) = std::env::var("MCII_DESKTOP_TEST_EXPORT_PATH") {
            if !test_target.trim().is_empty() {
                tokio::fs::write(&test_target, yaml)
                    .await
                    .map_err(|e| format!("导出文件写入失败: {e}"))?;
                return Ok(true);
            }
        }
    }

    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("导出 Mihomo 配置")
        .set_file_name("MCII-订阅.yaml")
        .add_filter("Mihomo YAML", &["yaml", "yml"]);
    if let Some(win) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&win);
    }
    let picked = dialog.save_file().await;

    let Some(file) = picked else {
        return Ok(false);
    };
    tokio::fs::write(file.path(), yaml.as_bytes())
        .await
        .map_err(|e| format!("写入导出文件失败: {e}"))?;
    Ok(true)
}

#[tauri::command]
async fn mcii_save_yaml_file(
    app: AppHandle,
    yaml: String,
    filename: String,
) -> Result<bool, String> {
    if yaml.trim().is_empty() || yaml.len() > 16 * 1024 * 1024 {
        return Err("YAML 内容无效或过大".to_string());
    }
    let clean_name: String = filename
        .trim()
        .chars()
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() { '_' } else { c })
        .collect();
    let mut safe_name = if clean_name.is_empty() { "MCII-订阅.yaml".to_string() } else { clean_name };
    let lower = safe_name.to_ascii_lowercase();
    let is_txt = lower.ends_with(".txt");
    if !is_txt && !lower.ends_with(".yaml") && !lower.ends_with(".yml") {
        safe_name.push_str(".yaml");
    }

    if std::env::var("MCII_DESKTOP_TEST_PROFILE").is_ok() {
        if let Ok(test_target) = std::env::var("MCII_DESKTOP_TEST_EXPORT_PATH") {
            if !test_target.trim().is_empty() {
                tokio::fs::write(&test_target, yaml.as_bytes())
                    .await
                    .map_err(|e| format!("保存导出文件失败: {e}"))?;
                return Ok(true);
            }
        }
        return Ok(true);
    }

    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title(if is_txt { "保存 V2Ray 订阅文本" } else { "保存 Clash / Mihomo 配置" })
        .set_file_name(&safe_name);
    dialog = if is_txt {
        dialog.add_filter("V2Ray 订阅文本", &["txt"])
    } else {
        dialog.add_filter("YAML 配置文件", &["yaml", "yml"])
    };
    if let Some(win) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&win);
    }
    let picked = dialog.save_file().await;

    let Some(file) = picked else {
        return Ok(false);
    };
    tokio::fs::write(file.path(), yaml.as_bytes())
        .await
        .map_err(|e| format!("保存导出文件失败: {e}"))?;
    Ok(true)
}

#[tauri::command]
fn mcii_open_external_url(url: String) -> Result<(), String> {
    let parsed = Url::parse(url.trim()).map_err(|_| "无效的外部链接".to_string())?;
    if !matches!(
        parsed.scheme(),
        "clash" | "clash-verge" | "flclash" | "mihomo"
    ) {
        return Err("不支持的导入协议".to_string());
    }
    open_authorization_browser(&parsed)
}

#[tauri::command]
async fn mcii_probe_url(url: String) -> bool {
    let Ok(parsed) = Url::parse(url.trim()) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Ok(client) = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(4))
        .redirect(reqwest::redirect::Policy::limited(3))
        .build()
    else {
        return false;
    };
    match client.head(parsed).send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            (200..400).contains(&status)
        }
        Err(_) => false,
    }
}

#[tauri::command]
fn mcii_paste() -> Result<String, String> {
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.get_text())
        .map_err(|_| "无法读取剪贴板文字".into())
}

#[tauri::command]
async fn mcii_copy(value: String) -> Result<(), String> {
    if value.len() > 2 * 1024 * 1024 {
        return Err("内容过大或无效".to_string());
    }
    let mut clipboard = arboard::Clipboard::new().map_err(|e| format!("打开剪贴板失败: {e}"))?;
    clipboard
        .set_text(value)
        .map_err(|e| format!("复制失败: {e}"))
}

fn resolve_test_url(origin: &Url) -> Result<Option<String>, String> {
    let profile = std::env::var("MCII_DESKTOP_TEST_PROFILE")
        .ok()
        .filter(|s| !s.is_empty());
    let test_url = std::env::var("MCII_DESKTOP_TEST_URL")
        .ok()
        .filter(|s| !s.is_empty());
    match (profile, test_url) {
        (Some(_), Some(raw)) => {
            let parsed = Url::parse(&raw).map_err(|_| "测试地址无效".to_string())?;
            if origin.host_str() != Some("127.0.0.1")
                || parsed.scheme() != "http"
                || parsed.host_str() != Some("127.0.0.1")
            {
                return Err("测试地址必须使用本机回环网络".to_string());
            }
            Ok(Some(parsed.to_string()))
        }
        _ => Ok(None),
    }
}

#[cfg(windows)]
fn acquire_single_instance_guard() -> Option<()> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;

    let suffix = std::env::var("MCII_DESKTOP_TEST_PROFILE")
        .ok()
        .filter(|s| !s.is_empty())
        .map(|s| {
            use sha2::{Digest, Sha256};
            let mut h = Sha256::new();
            h.update(s.as_bytes());
            hex::encode(h.finalize())[..12].to_string()
        })
        .unwrap_or_else(|| "default".to_string());

    let name = format!("Local\\MCII-NodeHub-Desktop-{suffix}\0");
    let wide: Vec<u16> = name.encode_utf16().collect();
    unsafe {
        for attempt in 0..10 {
            let handle = CreateMutexW(std::ptr::null(), 0, wide.as_ptr());
            if handle.is_null() {
                return Some(());
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                windows_sys::Win32::Foundation::CloseHandle(handle);
                if attempt < 9 {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    continue;
                }
                return None;
            }
            let _ = handle;
            return Some(());
        }
        None
    }
}

#[cfg(not(windows))]
fn acquire_single_instance_guard() -> Option<()> {
    Some(())
}

#[tauri::command]
fn mcii_app_version() -> &'static str {
    updater::CURRENT_VERSION
}

#[tauri::command]
async fn mcii_update_mirrors(
    state: State<'_, AppState>,
) -> Result<Vec<updater::UpdateMirrorProbe>, String> {
    updater::probe_mirrors(&state).await
}

#[tauri::command]
async fn mcii_update_check(
    state: State<'_, AppState>,
) -> Result<updater::UpdateCheckResult, String> {
    updater::check_update(&state).await
}

#[tauri::command]
async fn mcii_update_install(
    app: AppHandle,
    state: State<'_, AppState>,
    asset_url: String,
    asset_name: String,
    mirror: Option<String>,
    sha256: Option<String>,
    speed_limit_kbps: Option<u64>,
) -> Result<updater::UpdateInstallResult, String> {
    let target_mirror = mirror.or_else(|| {
        state
            .settings
            .try_lock()
            .map(|s| s.update_source.clone())
            .ok()
    });
    updater::install_update(&app, &state, asset_url, asset_name, target_mirror, sha256, speed_limit_kbps).await
}

pub fn run() {
    if acquire_single_instance_guard().is_none() {
        return;
    }

    let client = match build_http_client() {
        Ok(c) => c,
        Err(err) => {
            eprintln!("MCII 启动失败: {err}");
            return;
        }
    };

    let app = tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle();
            let data_dir = resolve_data_dir(handle).map_err(std::io::Error::other)?;
            let initial_settings = restore_settings(&data_dir);
            let (origin, env_origin_locked) =
                resolve_origin_from_settings(&initial_settings).map_err(std::io::Error::other)?;
            let test_url = resolve_test_url(&origin).map_err(std::io::Error::other)?;
            let initial_session = restore_session_for(&data_dir, &origin);
            let initial_theme = restore_appearance(&data_dir);
            tray::install(handle, &initial_settings.outbound_mode)?;
            let engine = Arc::new(Engine::new(data_dir.join("mihomo"), test_url.clone()));
            let proxy = Arc::new(ProxyManager::new(test_url.clone()));
            let all_nodes = Arc::new(AllNodesManager::new());

            let app_state = AppState {
                origin,
                custom_origin: Arc::new(std::sync::RwLock::new(None)),
                env_origin_locked,
                data_dir,
                client: client.clone(),
                session: Arc::new(Mutex::new(initial_session)),
                theme: Arc::new(Mutex::new(initial_theme.clone())),
                theme_lock: Arc::new(Mutex::new(())),
                engine: Arc::clone(&engine),
                settings: Arc::new(Mutex::new(initial_settings)),
                proxy: Arc::clone(&proxy),
                mihomo_cdn_base: Arc::new(Mutex::new(None)),
                all_nodes,
            };
            app.manage(app_state);

            let telemetry_app = handle.clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
                    if let Some(state) = telemetry_app.try_state::<AppState>() {
                        if let Ok(sent) = state.proxy.flush_telemetry_if_due(state.inner(), false).await {
                            if sent > 0 {
                                let st = state.proxy.status(state.inner()).await;
                                let _ = telemetry_app.emit("mcii:proxy-stats", st);
                            }
                        }
                    }
                }
            });

            if let Some(window) = app.get_webview_window("main") {
                #[cfg(windows)]
                disable_browser_chrome(&window);
                apply_window_theme(&window, &initial_theme);
                let win_clone = window.clone();
                let last_maximized =
                    std::sync::atomic::AtomicBool::new(window.is_maximized().unwrap_or(false));
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win_clone.emit("mcii:close-requested", ());
                    }
                    if let WindowEvent::Resized(_) = event {
                        if let Ok(maximized) = win_clone.is_maximized() {
                            if maximized
                                != last_maximized
                                    .swap(maximized, std::sync::atomic::Ordering::SeqCst)
                            {
                                let _ = win_clone.emit("mcii:window-state", maximized);
                            }
                        }
                    }
                });
                let _ = window.show();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mcii_appearance_get,
            mcii_appearance_set,
            mcii_window_state,
            mcii_window_action,
            mcii_auth,
            mcii_auth_options,
            mcii_auth_email_code,
            mcii_auth_login_code,
            mcii_auth_password_reset,
            mcii_oauth_providers,
            mcii_oauth_start,
            mcii_oauth_poll,
            mcii_me,
            mcii_avatar,
            mcii_profile_update,
            mcii_password_change,
            mcii_me_email_code,
            mcii_me_email_bind,
            mcii_oauth_unbind,
            mcii_logout,
            mcii_catalog,
            mcii_source_options,
            mcii_catalog_countries,
            mcii_providers,
            mcii_provider_favorite,
            mcii_rule_profiles,
            mcii_rule_profile_save,
            mcii_rule_profile_delete,
            mcii_subscription_selection,
            mcii_subscription_yaml,
            mcii_composition_yaml,
            mcii_details,
            mcii_preview,
            mcii_ticket,
            mcii_publish,
            mcii_source_edit_info,
            mcii_origin,
            mcii_bootstrap,
            mcii_source_shares_list,
            mcii_source_shares_add,
            mcii_source_shares_remove,
            mcii_source_patch,
            mcii_settings_get,
            mcii_settings_set,
            mcii_proxy_status,
            mcii_proxy_start,
            mcii_proxy_stop,
            mcii_proxy_pause,
            mcii_proxy_set_mode,
            mcii_proxy_set_system_proxy,
            mcii_proxy_set_tun,
            mcii_proxy_elevate,
            mcii_proxy_proxies,
            mcii_proxy_select,
            mcii_proxy_test_group,
            mcii_proxy_preview_groups,
            mcii_proxy_test_offline_group,
            mcii_proxy_test_node,
            mcii_proxy_report_now,
            mcii_unpublish,
            mcii_pull,
            mcii_report,
            mcii_subscriptions,
            mcii_save,
            mcii_delete_sub,
            mcii_sub_rotate,
            mcii_sub_refresh,
            mcii_engine_status,
            mcii_engine_mirrors,
            mcii_engine_install,
            mcii_test,
            mcii_test_cancel,
            mcii_export,
            mcii_save_yaml_file,
            mcii_open_external_url,
            mcii_probe_url,
            mcii_paste,
            mcii_copy,
            mcii_app_version,
            mcii_update_mirrors,
            mcii_update_check,
            mcii_update_install,
            all_nodes::mcii_api_origin_info,
            all_nodes::mcii_api_origin_set,
            all_nodes::mcii_all_nodes_sync,
            all_nodes::mcii_all_nodes_sync_cancel,
            all_nodes::mcii_all_nodes_query,
            all_nodes::mcii_all_nodes_pick_available,
            all_nodes::mcii_all_nodes_test,
            all_nodes::mcii_all_nodes_resolve_rows,
            all_nodes::mcii_all_nodes_sync_results,
            all_nodes::mcii_all_nodes_get_results,
            all_nodes::mcii_all_nodes_clear_results,
            profiles_local::mcii_local_composition_yaml,
            profiles_local::mcii_pack_private_subscription,
            all_nodes::mcii_all_nodes_storage_info,
            all_nodes::mcii_all_nodes_storage_open,
            all_nodes::mcii_all_nodes_storage_pick,
            all_nodes::mcii_all_nodes_storage_set,
            all_nodes::mcii_mirror_sync_info,
            all_nodes::mcii_mirror_sync_save,
            all_nodes::mcii_mirror_sync_trigger
        ])
        .build(tauri::generate_context!())
        .expect("构建 Tauri 应用失败");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<AppState>() {
                tauri::async_runtime::block_on(async {
                    state.proxy.stop(state.inner()).await;
                    state.engine.stop_all().await;
                });
            }
        }
    });
}
