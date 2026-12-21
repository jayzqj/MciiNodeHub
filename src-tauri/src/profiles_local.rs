use std::collections::{BTreeMap, HashMap, HashSet};

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, State};

use crate::api::{api_json, api_request_checked, validate_uuid, AppState};
use crate::engine::{ProgressEvent, TestResult};
use crate::nodes::{normalize_with_keywords, signature_of, NormalizedNode};

const ROOT_GROUP: &str = "MCII节点共享";
const HEALTH_URL: &str = "https://www.gstatic.com/generate_204";
const DEFAULT_RULES_RAW: &str = include_str!("../../data/default-rules.txt");
const RESERVED: &[&str] = &["DIRECT", "REJECT", "GLOBAL", "PASS", "COMPATIBLE"];
const BOOTSTRAP_DNS: &[&str] = &["223.5.5.5", "119.29.29.29"];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNodeInput {
    #[allow(dead_code)]
    #[serde(default)]
    pub id: String,
    pub config: Value,
    #[serde(default)]
    pub exit_country: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfileGroup {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub include_all: bool,
    #[serde(default)]
    pub country_groups: bool,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub countries: Vec<String>,
    #[serde(default = "default_interval")]
    pub interval: i64,
    #[serde(default = "default_tolerance")]
    pub tolerance: i64,
}

fn default_interval() -> i64 {
    300
}

fn default_tolerance() -> i64 {
    50
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProfile {
    #[serde(default = "default_true")]
    pub routing_enabled: bool,
    #[serde(default = "default_true")]
    pub dns_enabled: bool,
    #[serde(default)]
    pub dns_servers: Vec<String>,
    #[serde(default)]
    pub rules: Vec<String>,
    #[serde(default)]
    pub groups: Vec<LocalProfileGroup>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackPrivateResponse {
    pub subscription: Value,
    pub packed_source_id: String,
    pub packed_source_version: i64,
    pub node_count: usize,
}

fn official_groups() -> Vec<LocalProfileGroup> {
    vec![
        LocalProfileGroup {
            name: ROOT_GROUP.into(),
            kind: "select".into(),
            include_all: true,
            country_groups: true,
            groups: vec!["♻️ 自动选择".into(), "🚑 故障转移".into()],
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
        LocalProfileGroup {
            name: "♻️ 自动选择".into(),
            kind: "url-test".into(),
            include_all: true,
            country_groups: false,
            groups: Vec::new(),
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
        LocalProfileGroup {
            name: "🚑 故障转移".into(),
            kind: "fallback".into(),
            include_all: true,
            country_groups: false,
            groups: Vec::new(),
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
        LocalProfileGroup {
            name: "🌩️ Cloudflare".into(),
            kind: "select".into(),
            include_all: false,
            country_groups: false,
            groups: vec![ROOT_GROUP.into(), "DIRECT".into()],
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
        LocalProfileGroup {
            name: "🇨🇳 国内网站".into(),
            kind: "select".into(),
            include_all: false,
            country_groups: false,
            groups: vec!["DIRECT".into(), ROOT_GROUP.into()],
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
        LocalProfileGroup {
            name: "🛑 拦截广告".into(),
            kind: "select".into(),
            include_all: false,
            country_groups: false,
            groups: vec!["REJECT".into(), "DIRECT".into()],
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
        LocalProfileGroup {
            name: "🐟 漏网之鱼".into(),
            kind: "select".into(),
            include_all: false,
            country_groups: false,
            groups: vec![ROOT_GROUP.into(), "DIRECT".into()],
            countries: Vec::new(),
            interval: 300,
            tolerance: 50,
        },
    ]
}

fn official_profile() -> LocalProfile {
    let rules = DEFAULT_RULES_RAW
        .lines()
        .map(|l| l.trim().replace("__PROXY__", ROOT_GROUP))
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    LocalProfile {
        routing_enabled: true,
        dns_enabled: true,
        dns_servers: Vec::new(),
        rules,
        groups: official_groups(),
    }
}

fn flag_emoji(code: &str) -> String {
    code.chars()
        .filter_map(|ch| {
            if ch.is_ascii_uppercase() {
                char::from_u32(0x1F1E6 + (ch as u32) - ('A' as u32))
            } else {
                None
            }
        })
        .collect()
}

fn region_label(code: &str) -> &str {
    match code {
        "HK" => "香港",
        "TW" => "台湾",
        "MO" => "澳门",
        "JP" => "日本",
        "KR" => "韩国",
        "SG" => "新加坡",
        "US" => "美国",
        "CA" => "加拿大",
        "GB" => "英国",
        "DE" => "德国",
        "FR" => "法国",
        "NL" => "荷兰",
        "AU" => "澳大利亚",
        "NZ" => "新西兰",
        "RU" => "俄罗斯",
        "IN" => "印度",
        "MY" => "马来西亚",
        "TH" => "泰国",
        "VN" => "越南",
        "PH" => "菲律宾",
        "ID" => "印度尼西亚",
        "TR" => "土耳其",
        "BR" => "巴西",
        "AR" => "阿根廷",
        "CH" => "瑞士",
        "SE" => "瑞典",
        "NO" => "挪威",
        "FI" => "芬兰",
        "DK" => "丹麦",
        "IT" => "意大利",
        "ES" => "西班牙",
        "PT" => "葡萄牙",
        "PL" => "波兰",
        "IE" => "爱尔兰",
        "AT" => "奥地利",
        "BE" => "比利时",
        "CZ" => "捷克",
        "UA" => "乌克兰",
        "IL" => "以色列",
        "AE" => "阿联酋",
        "ZA" => "南非",
        "MX" => "墨西哥",
        "CL" => "智利",
        "CO" => "哥伦比亚",
        "CN" => "中国",
        "RO" => "罗马尼亚",
        "HU" => "匈牙利",
        "GR" => "希腊",
        "BG" => "保加利亚",
        "HR" => "克罗地亚",
        "SK" => "斯洛伐克",
        "SI" => "斯洛文尼亚",
        "EE" => "爱沙尼亚",
        "LV" => "拉脱维亚",
        "LT" => "立陶宛",
        "LU" => "卢森堡",
        "IS" => "冰岛",
        "RS" => "塞尔维亚",
        "MD" => "摩尔多瓦",
        "BY" => "白俄罗斯",
        "KZ" => "哈萨克斯坦",
        "UZ" => "乌兹别克斯坦",
        "GE" => "格鲁吉亚",
        "AM" => "亚美尼亚",
        "AZ" => "阿塞拜疆",
        "CY" => "塞浦路斯",
        "MT" => "马耳他",
        "SA" => "沙特阿拉伯",
        "QA" => "卡塔尔",
        "BH" => "巴林",
        "KW" => "科威特",
        "OM" => "阿曼",
        "EG" => "埃及",
        "MA" => "摩洛哥",
        "TN" => "突尼斯",
        "NG" => "尼日利亚",
        "KE" => "肯尼亚",
        "PK" => "巴基斯坦",
        "BD" => "孟加拉国",
        "LK" => "斯里兰卡",
        "NP" => "尼泊尔",
        "KH" => "柬埔寨",
        "LA" => "老挝",
        "MM" => "缅甸",
        "MN" => "蒙古",
        "PE" => "秘鲁",
        "EC" => "厄瓜多尔",
        "UY" => "乌拉圭",
        "PY" => "巴拉圭",
        "CR" => "哥斯达黎加",
        "PA" => "巴拿马",
        "DO" => "多米尼加",
        "PR" => "波多黎各",
        "VE" => "委内瑞拉",
        other => other,
    }
}

fn is_valid_country_code(code: &str) -> bool {
    code.len() == 2 && !matches!(code, "XX" | "ZZ") && code.bytes().all(|b| b.is_ascii_uppercase())
}

pub fn render_profile_yaml(nodes: &[LocalNodeInput], profile: &LocalProfile) -> Result<String, String> {
    if nodes.is_empty() {
        return Err("请先选择节点".to_string());
    }
    let root_only = vec![official_groups().remove(0)];
    let groups: &[LocalProfileGroup] = if profile.routing_enabled && !profile.groups.is_empty() {
        &profile.groups
    } else {
        &root_only
    };

    let mut used_names: HashSet<String> = RESERVED.iter().map(|s| (*s).to_string()).collect();
    for g in groups {
        used_names.insert(g.name.clone());
    }
    let unique_name = |base: &str, used: &mut HashSet<String>| -> String {
        let base_clean = if base.trim().is_empty() { "节点" } else { base.trim() };
        let mut candidate = base_clean.to_string();
        let mut idx = 2usize;
        while used.contains(&candidate) {
            candidate = format!("{base_clean} ({idx})");
            idx += 1;
        }
        used.insert(candidate.clone());
        candidate
    };

    let mut proxies: Vec<Value> = Vec::with_capacity(nodes.len());
    let mut all_names: Vec<String> = Vec::with_capacity(nodes.len());
    let mut country_members: BTreeMap<String, Vec<String>> = BTreeMap::new();

    for entry in nodes {
        let mut obj = entry
            .config
            .as_object()
            .cloned()
            .ok_or_else(|| "节点配置无效".to_string())?;
        let base = obj
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("节点")
            .to_string();
        let final_name = unique_name(&base, &mut used_names);
        obj.insert("name".into(), Value::String(final_name.clone()));
        proxies.push(Value::Object(obj));
        all_names.push(final_name.clone());
        if let Some(code) = entry
            .exit_country
            .as_deref()
            .map(|c| c.trim().to_ascii_uppercase())
            .filter(|c| is_valid_country_code(c))
        {
            country_members.entry(code).or_default().push(final_name);
        }
    }

    let need_country_groups = groups.iter().any(|g| g.country_groups);
    let mut auto_country_groups: Vec<Value> = Vec::new();
    let mut auto_country_names: Vec<String> = Vec::new();
    if need_country_groups {
        for (code, members) in &country_members {
            let base = format!("{} {}组", flag_emoji(code), region_label(code));
            let group_name = unique_name(&base, &mut used_names);
            auto_country_names.push(group_name.clone());
            let mut gmap = Map::new();
            gmap.insert("name".into(), Value::String(group_name));
            gmap.insert("type".into(), Value::String("url-test".into()));
            gmap.insert("url".into(), Value::String(HEALTH_URL.into()));
            gmap.insert("interval".into(), Value::from(300));
            gmap.insert("tolerance".into(), Value::from(50));
            gmap.insert(
                "proxies".into(),
                Value::Array(members.iter().cloned().map(Value::String).collect()),
            );
            auto_country_groups.push(Value::Object(gmap));
        }
    }

    let mut proxy_groups: Vec<Value> = Vec::with_capacity(groups.len() + auto_country_groups.len());
    for g in groups {
        let mut members: Vec<String> = Vec::new();
        let mut seen_member: HashSet<String> = HashSet::new();
        let mut push_unique = |name: &str| {
            if seen_member.insert(name.to_string()) {
                members.push(name.to_string());
            }
        };
        if profile.routing_enabled {
            for r in &g.groups {
                push_unique(r);
            }
            if g.country_groups {
                for name in &auto_country_names {
                    push_unique(name);
                }
            }
            if g.include_all {
                for name in &all_names {
                    push_unique(name);
                }
            } else {
                for code in &g.countries {
                    let upper = code.trim().to_ascii_uppercase();
                    if let Some(list) = country_members.get(&upper) {
                        for name in list {
                            push_unique(name);
                        }
                    }
                }
            }
        } else {
            for name in &all_names {
                push_unique(name);
            }
        }
        if members.is_empty() {
            members.push("DIRECT".to_string());
        }
        let mut gmap = Map::new();
        gmap.insert("name".into(), Value::String(g.name.clone()));
        gmap.insert("type".into(), Value::String(g.kind.clone()));
        gmap.insert(
            "proxies".into(),
            Value::Array(members.into_iter().map(Value::String).collect()),
        );
        if g.kind != "select" {
            gmap.insert("url".into(), Value::String(HEALTH_URL.into()));
            gmap.insert("interval".into(), Value::from(g.interval.clamp(60, 86400)));
            if g.kind == "url-test" {
                gmap.insert("tolerance".into(), Value::from(g.tolerance.clamp(0, 1000)));
            }
        }
        proxy_groups.push(Value::Object(gmap));
    }
    proxy_groups.extend(auto_country_groups);

    let mut rules: Vec<Value> = if profile.routing_enabled {
        profile
            .rules
            .iter()
            .filter(|r| !r.trim().is_empty())
            .map(|r| Value::String(r.trim().to_string()))
            .collect()
    } else {
        Vec::new()
    };
    let has_final_match = rules
        .last()
        .and_then(Value::as_str)
        .is_some_and(|last| last.starts_with("MATCH,"));
    if !has_final_match {
        rules.push(Value::String(format!("MATCH,{ROOT_GROUP}")));
    }

    let mut doc = Map::new();
    doc.insert("proxies".into(), Value::Array(proxies));
    doc.insert("proxy-groups".into(), Value::Array(proxy_groups));
    doc.insert("rules".into(), Value::Array(rules));
    if profile.dns_enabled {
        let mut dns = Map::new();
        dns.insert("enable".into(), Value::Bool(true));
        dns.insert("ipv6".into(), Value::Bool(false));
        let default_ns: Vec<Value> = BOOTSTRAP_DNS
            .iter()
            .map(|s| Value::String((*s).to_string()))
            .collect();
        dns.insert("default-nameserver".into(), Value::Array(default_ns.clone()));
        let ns: Vec<Value> = if profile.dns_servers.is_empty() {
            default_ns
        } else {
            profile
                .dns_servers
                .iter()
                .map(|s| Value::String(s.clone()))
                .collect()
        };
        dns.insert("nameserver".into(), Value::Array(ns));
        doc.insert("dns".into(), Value::Object(dns));
    }

    serde_yaml::to_string(&Value::Object(doc)).map_err(|e| format!("生成本地 YAML 失败: {e}"))
}

fn migrate_legacy_profile(mut value: Value) -> Value {
    let swap = |s: &str| -> String {
        if s == "NodePool" {
            ROOT_GROUP.to_string()
        } else {
            s.to_string()
        }
    };
    if let Some(obj) = value.as_object_mut() {
        if let Some(Value::Array(groups)) = obj.get_mut("groups") {
            for g in groups.iter_mut() {
                if let Some(gobj) = g.as_object_mut() {
                    if let Some(Value::String(name)) = gobj.get("name").cloned() {
                        gobj.insert("name".into(), Value::String(swap(&name)));
                    }
                    if let Some(Value::Array(refs)) = gobj.get_mut("groups") {
                        for r in refs.iter_mut() {
                            if let Value::String(ref s) = r {
                                *r = Value::String(swap(s));
                            }
                        }
                    }
                }
            }
        }
        if let Some(Value::Array(rules)) = obj.get_mut("rules") {
            for rule in rules.iter_mut() {
                if let Value::String(raw) = rule {
                    let mut parts: Vec<&str> = raw.split(',').collect();
                    if !parts.is_empty() {
                        let idx = if parts.last() == Some(&"no-resolve") && parts.len() >= 2 {
                            parts.len() - 2
                        } else {
                            parts.len() - 1
                        };
                        if parts[idx] == "NodePool" {
                            parts[idx] = ROOT_GROUP;
                            *raw = parts.join(",");
                        }
                    }
                }
            }
        }
    }
    value
}

async fn load_profile(state: &AppState, profile_id: i64) -> Result<LocalProfile, String> {
    if profile_id <= 0 {
        return Ok(official_profile());
    }
    let data = api_json(
        state,
        Method::GET,
        &format!("/api/rule-profiles/{profile_id}"),
        None,
    )
    .await?;
    let raw = data.get("settings").unwrap_or(&data).clone();
    let migrated = migrate_legacy_profile(raw);
    serde_json::from_value::<LocalProfile>(migrated)
        .map_err(|e| format!("解析自定义规则配置失败: {e}"))
}

pub async fn build_local_composition_yaml(
    state: &AppState,
    profile_id: i64,
    nodes: &[LocalNodeInput],
) -> Result<String, String> {
    let profile = load_profile(state, profile_id).await?;
    render_profile_yaml(nodes, &profile)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    text.chars().take(max_chars).collect()
}

pub async fn pack_private_subscription(
    app: &AppHandle,
    state: &AppState,
    title: String,
    profile_id: i64,
    existing_sub_id: Option<String>,
    existing_packed_source_id: Option<String>,
    nodes: Vec<LocalNodeInput>,
) -> Result<PackPrivateResponse, String> {
    if state.session.lock().await.is_none() {
        return Err("请先登录".to_string());
    }
    let clean_title = truncate_chars(title.trim(), 80);
    if clean_title.is_empty() {
        return Err("请输入订阅名称".to_string());
    }
    if nodes.is_empty() || nodes.len() > 2000 {
        return Err("单条订阅节点数量须为 1–2000 个".to_string());
    }

    let raw_configs: Vec<Value> = nodes.iter().map(|n| n.config.clone()).collect();
    let raw_json =
        serde_json::to_string(&raw_configs).map_err(|e| format!("节点序列化失败: {e}"))?;
    let parsed = normalize_with_keywords(&raw_json, &[])?;
    if parsed.nodes.is_empty() || parsed.nodes.len() > 2000 {
        return Err("有效节点数量须为 1–2000 个".to_string());
    }
    let signature = signature_of(&parsed.nodes)?;
    let node_ids: Vec<String> = parsed.nodes.iter().map(|n| n.id.clone()).collect();

    // Check cached local test results; only test missing nodes
    let cached_map = state
        .all_nodes
        .get_stored_map_for_ids(state, &node_ids)
        .await
        .unwrap_or_default();
    let missing: Vec<NormalizedNode> = parsed
        .nodes
        .iter()
        .filter(|n| !cached_map.contains_key(&n.id))
        .cloned()
        .collect();

    let mut fresh_map: HashMap<String, TestResult> = HashMap::new();
    if !missing.is_empty() {
        let captured_ctx = state.all_nodes.capture_context(state).await?;
        let concurrency = state.settings.lock().await.test_concurrency;
        let app_progress = app.clone();
        let fresh = state
            .engine
            .test_with_callbacks(
                &missing,
                true,
                concurrency,
                true,
                move |completed, total| {
                    let _ = app_progress.emit(
                        "mcii:progress",
                        ProgressEvent {
                            mode: "pack-private".to_string(),
                            completed,
                            total,
                        },
                    );
                },
                |_| {},
            )
            .await?;
        state
            .all_nodes
            .record_results_for_ctx(&captured_ctx, &fresh, true)
            .await?;
        for item in fresh {
            fresh_map.insert(item.id.clone(), item);
        }
    }

    let mut upload_results: Vec<Value> = Vec::with_capacity(node_ids.len());
    let mut passed_count = 0usize;
    for id in &node_ids {
        if let Some(fresh) = fresh_map.get(id) {
            if fresh.outcome == "pass" {
                passed_count += 1;
            }
            let mut obj = Map::new();
            obj.insert("id".into(), Value::String(id.clone()));
            obj.insert("outcome".into(), Value::String(fresh.outcome.clone()));
            if let Some(delay) = fresh.delay {
                obj.insert("delay".into(), Value::from(delay));
            }
            if let Some(country) = &fresh.exit_country {
                obj.insert("exitCountry".into(), Value::String(country.clone()));
            }
            if let Some(quality) = &fresh.ip_quality {
                let mut q = Map::new();
                q.insert("network".into(), Value::String(quality.network.to_string()));
                if let Some(score) = quality.quality_score {
                    q.insert("qualityScore".into(), Value::from(score));
                }
                obj.insert("ipQuality".into(), Value::Object(q));
            }
            upload_results.push(Value::Object(obj));
        } else if let Some(stored) = cached_map.get(id) {
            if stored.outcome == "pass" {
                passed_count += 1;
            }
            let mut obj = Map::new();
            obj.insert("id".into(), Value::String(id.clone()));
            obj.insert("outcome".into(), Value::String(stored.outcome.clone()));
            if let Some(delay) = stored.delay {
                obj.insert("delay".into(), Value::from(delay));
            }
            if let Some(country) = &stored.exit_country {
                obj.insert("exitCountry".into(), Value::String(country.clone()));
            }
            if let Some(quality) = &stored.ip_quality {
                let mut q = Map::new();
                q.insert("network".into(), Value::String(quality.network.clone()));
                if let Some(score) = quality.quality_score {
                    q.insert("qualityScore".into(), Value::from(score));
                }
                obj.insert("ipQuality".into(), Value::Object(q));
            }
            upload_results.push(Value::Object(obj));
        } else {
            return Err("部分节点缺少本机测速结果，请重试".to_string());
        }
    }

    if passed_count == 0 {
        return Err("至少需要 1 个本机测速通过的节点才能打包发布私密来源".to_string());
    }

    // Acquire publish ticket
    let ticket_resp = api_json(
        state,
        Method::POST,
        "/api/test-ticket",
        Some(&json!({
            "type": "publish",
            "draft": {
                "signature": signature,
                "upstream": null,
                "keywords": [],
                "quota": null
            }
        })),
    )
    .await?;
    let ticket = ticket_resp
        .get("ticket")
        .and_then(Value::as_str)
        .ok_or_else(|| "未返回发布凭证".to_string())?
        .to_string();

    let source_title = truncate_chars(&format!("聚合 · {clean_title}"), 80);
    let source_configs: Vec<Value> = parsed.nodes.iter().map(|n| n.config.clone()).collect();
    let publish_body = json!({
        "title": source_title,
        "ticket": ticket,
        "configs": source_configs,
        "results": upload_results,
        "isPrivate": true,
        "enabled": true,
        "maxUsers": null
    });

    let published = match existing_packed_source_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(sid) => {
            let safe_id = validate_uuid(sid)?;
            match api_request_checked(
                state,
                Method::PUT,
                &format!("/api/sources/{safe_id}"),
                Some(&publish_body),
                None,
            )
            .await
            {
                Ok(resp) => resp
                    .json::<Value>()
                    .await
                    .map_err(|e| format!("解析私密来源响应失败: {e}"))?,
                Err((Some(404), _)) => {
                    api_json(state, Method::POST, "/api/sources", Some(&publish_body)).await?
                }
                Err((_, msg)) => return Err(msg),
            }
        }
        None => api_json(state, Method::POST, "/api/sources", Some(&publish_body)).await?,
    };

    let packed_source_id = published
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "未返回私密来源 ID".to_string())?
        .to_string();
    let packed_source_version = published
        .get("version")
        .and_then(Value::as_i64)
        .unwrap_or(1);

    let sub_body = json!({
        "title": clean_title,
        "profileId": profile_id,
        "sources": [{
            "id": packed_source_id,
            "version": packed_source_version,
            "selected": node_ids
        }]
    });

    let subscription = match existing_sub_id.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(sub_id) => {
            let safe_id = validate_uuid(sub_id)?;
            api_json(
                state,
                Method::PUT,
                &format!("/api/subscriptions/{safe_id}"),
                Some(&sub_body),
            )
            .await?
        }
        None => api_json(state, Method::POST, "/api/subscriptions", Some(&sub_body)).await?,
    };

    Ok(PackPrivateResponse {
        subscription,
        packed_source_id,
        packed_source_version,
        node_count: node_ids.len(),
    })
}

#[tauri::command]
pub async fn mcii_local_composition_yaml(
    state: State<'_, AppState>,
    #[allow(non_snake_case)] profileId: Option<i64>,
    nodes: Vec<LocalNodeInput>,
) -> Result<String, String> {
    build_local_composition_yaml(&state, profileId.unwrap_or(0), &nodes).await
}

#[tauri::command]
pub async fn mcii_pack_private_subscription(
    app: AppHandle,
    state: State<'_, AppState>,
    title: String,
    #[allow(non_snake_case)] profileId: Option<i64>,
    #[allow(non_snake_case)] existingSubId: Option<String>,
    #[allow(non_snake_case)] existingPackedSourceId: Option<String>,
    nodes: Vec<LocalNodeInput>,
) -> Result<PackPrivateResponse, String> {
    pack_private_subscription(
        &app,
        &state,
        title,
        profileId.unwrap_or(0),
        existingSubId,
        existingPackedSourceId,
        nodes,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_official_profile_with_dedup_names_and_country_groups() {
        let nodes = vec![
            LocalNodeInput {
                id: "a".into(),
                config: json!({"name":"HK 01","type":"vless","server":"hk1.example.com","port":443}),
                exit_country: Some("HK".into()),
            },
            LocalNodeInput {
                id: "b".into(),
                config: json!({"name":"HK 01","type":"vless","server":"hk2.example.com","port":443}),
                exit_country: Some("HK".into()),
            },
            LocalNodeInput {
                id: "c".into(),
                config: json!({"name":"JP 01","type":"trojan","server":"jp1.example.com","port":443}),
                exit_country: Some("JP".into()),
            },
        ];
        let yaml = render_profile_yaml(&nodes, &official_profile()).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        assert_eq!(parsed["proxies"].as_sequence().unwrap().len(), 3);
        let proxy_names: Vec<&str> = parsed["proxies"]
            .as_sequence()
            .unwrap()
            .iter()
            .map(|p| p["name"].as_str().unwrap())
            .collect();
        assert_eq!(proxy_names, vec!["HK 01", "HK 01 (2)", "JP 01"]);

        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        assert!(groups.iter().any(|g| g["name"].as_str() == Some(ROOT_GROUP)));
        assert!(groups.iter().any(|g| g["name"].as_str() == Some("🇭🇰 香港组")));
        assert!(groups.iter().any(|g| g["name"].as_str() == Some("🇯🇵 日本组")));
        assert_eq!(parsed["dns"]["enable"].as_bool(), Some(true));
        let rules = parsed["rules"].as_sequence().unwrap();
        assert!(rules.last().unwrap().as_str().unwrap().starts_with("MATCH,"));
    }

    #[test]
    fn renders_custom_profile_respecting_dns_and_country_filter() {
        let nodes = vec![
            LocalNodeInput {
                id: "a".into(),
                config: json!({"name":"US Node","type":"ss","server":"us.example.com","port":443}),
                exit_country: Some("US".into()),
            },
            LocalNodeInput {
                id: "b".into(),
                config: json!({"name":"JP Node","type":"ss","server":"jp.example.com","port":443}),
                exit_country: Some("JP".into()),
            },
        ];
        let custom = LocalProfile {
            routing_enabled: true,
            dns_enabled: false,
            dns_servers: vec![],
            rules: vec!["DOMAIN-SUFFIX,example.org,US Only".into()],
            groups: vec![
                LocalProfileGroup {
                    name: ROOT_GROUP.into(),
                    kind: "select".into(),
                    include_all: false,
                    country_groups: false,
                    groups: vec!["US Only".into()],
                    countries: vec![],
                    interval: 300,
                    tolerance: 50,
                },
                LocalProfileGroup {
                    name: "US Only".into(),
                    kind: "url-test".into(),
                    include_all: false,
                    country_groups: false,
                    groups: vec![],
                    countries: vec!["US".into()],
                    interval: 180,
                    tolerance: 30,
                },
            ],
        };
        let yaml = render_profile_yaml(&nodes, &custom).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        assert!(parsed.get("dns").is_none());
        let us_group = parsed["proxy-groups"]
            .as_sequence()
            .unwrap()
            .iter()
            .find(|g| g["name"].as_str() == Some("US Only"))
            .unwrap();
        assert_eq!(us_group["proxies"].as_sequence().unwrap().len(), 1);
        assert_eq!(us_group["proxies"][0].as_str(), Some("US Node"));
        assert_eq!(
            parsed["rules"].as_sequence().unwrap().last().unwrap().as_str(),
            Some("MATCH,MCII节点共享")
        );
    }

    #[test]
    fn disabled_routing_still_generates_country_groups() {
        let nodes = vec![
            LocalNodeInput {
                id: "a".into(),
                config: json!({"name":"HK 1","type":"vless","server":"hk.example.com","port":443}),
                exit_country: Some("HK".into()),
            },
            LocalNodeInput {
                id: "b".into(),
                config: json!({"name":"RO 1","type":"vless","server":"ro.example.com","port":443}),
                exit_country: Some("RO".into()),
            },
        ];
        let profile = LocalProfile {
            routing_enabled: false,
            dns_enabled: false,
            dns_servers: vec![],
            rules: vec![],
            groups: vec![],
        };
        let yaml = render_profile_yaml(&nodes, &profile).unwrap();
        let parsed: serde_yaml::Value = serde_yaml::from_str(&yaml).unwrap();
        let groups = parsed["proxy-groups"].as_sequence().unwrap();
        assert!(groups.iter().any(|g| g["name"].as_str() == Some("🇭🇰 香港组")));
        assert!(groups.iter().any(|g| g["name"].as_str() == Some("🇷🇴 罗马尼亚组")));
    }

    #[test]
    fn migrate_legacy_profile_replaces_nodepool_target_and_group() {
        let raw = json!({
            "routingEnabled": true,
            "dnsEnabled": false,
            "groups": [
                {"name": "NodePool", "type": "select", "groups": ["Auto"]},
                {"name": "Auto", "type": "url-test", "groups": ["NodePool"]}
            ],
            "rules": [
                "DOMAIN-SUFFIX,example.com,NodePool",
                "IP-CIDR,203.0.113.0/24,NodePool,no-resolve",
                "MATCH,NodePool"
            ]
        });
        let migrated = migrate_legacy_profile(raw);
        assert_eq!(migrated["groups"][0]["name"], ROOT_GROUP);
        assert_eq!(migrated["groups"][1]["groups"][0], ROOT_GROUP);
        assert_eq!(migrated["rules"][0], format!("DOMAIN-SUFFIX,example.com,{ROOT_GROUP}"));
        assert_eq!(migrated["rules"][1], format!("IP-CIDR,203.0.113.0/24,{ROOT_GROUP},no-resolve"));
        assert_eq!(migrated["rules"][2], format!("MATCH,{ROOT_GROUP}"));
    }
}
