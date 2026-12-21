'use strict';

if (!window.mcii && window.__TAURI__?.core?.invoke) {
  const { invoke } = window.__TAURI__.core;
  const listen = window.__TAURI__.event?.listen;

  const commands = {
    appearance: 'mcii_appearance_get',
    setAppearance: 'mcii_appearance_set',
    windowState: 'mcii_window_state',
    windowAction: 'mcii_window_action',
    auth: 'mcii_auth',
    me: 'mcii_me',
    logout: 'mcii_logout',
    catalog: 'mcii_catalog',
    catalogCountries: 'mcii_catalog_countries',
    sourceOptions: 'mcii_source_options',
    providers: 'mcii_providers',
    providerFavorite: 'mcii_provider_favorite',
    ruleProfiles: 'mcii_rule_profiles',
    saveRuleProfile: 'mcii_rule_profile_save',
    deleteRuleProfile: 'mcii_rule_profile_delete',
    subscriptionSelection: 'mcii_subscription_selection',
    subscriptionYaml: 'mcii_subscription_yaml',
    compositionYaml: 'mcii_composition_yaml',
    details: 'mcii_details',
    preview: 'mcii_preview',
    ticket: 'mcii_ticket',
    publish: 'mcii_publish',
    unpublish: 'mcii_unpublish',
    pull: 'mcii_pull',
    report: 'mcii_report',
    sourceEditInfo: 'mcii_source_edit_info',
    patchSource: 'mcii_source_patch',
    settings: 'mcii_settings_get',
    setSettings: 'mcii_settings_set',
    proxyStatus: 'mcii_proxy_status',
    proxyStart: 'mcii_proxy_start',
    proxyStop: 'mcii_proxy_stop',
    proxySetMode: 'mcii_proxy_set_mode',
    proxySetSystemProxy: 'mcii_proxy_set_system_proxy',
    proxySetTun: 'mcii_proxy_set_tun',
    proxyElevate: 'mcii_proxy_elevate',
    proxyProxies: 'mcii_proxy_proxies',
    proxySelect: 'mcii_proxy_select',
    proxyTestGroup: 'mcii_proxy_test_group',
    proxyPreviewGroups: 'mcii_proxy_preview_groups',
    proxyTestOfflineGroup: 'mcii_proxy_test_offline_group',
    proxyTestNode: 'mcii_proxy_test_node',
    proxyReportNow: 'mcii_proxy_report_now',
    subscriptions: 'mcii_subscriptions',
    save: 'mcii_save',
    deleteSub: 'mcii_delete_sub',
    engineStatus: 'mcii_engine_status',
    engineMirrors: 'mcii_engine_mirrors',
    install: 'mcii_engine_install',
    test: 'mcii_test',
    export: 'mcii_export',
    saveYamlFile: 'mcii_save_yaml_file',
    copy: 'mcii_copy'
  };

  function cleanCatalogFilters(filters) {
    if (!filters || typeof filters !== 'object') return null;
    const out = {};
    if (filters.country) out.country = String(filters.country);
    if (Array.isArray(filters.countries) && filters.countries.length) {
      out.countries = filters.countries.map(c => String(c).toUpperCase());
    }
    if (filters.testRegion) out.testRegion = String(filters.testRegion);
    if (filters.provider) out.provider = String(filters.provider);
    if (filters.favorites) out.favorites = true;
    if (filters.exclusive) out.exclusive = true;
    if (filters.sort) out.sort = String(filters.sort);
    if (filters.q && String(filters.q).trim()) out.q = String(filters.q).trim();
    if (filters.page && Number(filters.page) >= 1) out.page = Number(filters.page);
    return Object.keys(out).length ? out : null;
  }

  const api = { isWeb: false };

  api.appearance = () => invoke(commands.appearance);
  api.setAppearance = theme => invoke(commands.setAppearance, { theme });
  api.windowState = () => invoke(commands.windowState);
  api.windowAction = action => invoke(commands.windowAction, { action });
  api.auth = (mode, input) => invoke(commands.auth, { mode, input });
  api.authOptions = () => invoke('mcii_auth_options');
  api.sendAuthEmailCode = input => invoke('mcii_auth_email_code', { input });
  api.loginWithEmailCode = input => invoke('mcii_auth_login_code', { input });
  api.resetPassword = input => invoke('mcii_auth_password_reset', { input });
  api.oauthProviders = () => invoke('mcii_oauth_providers');
  api.oauthStart = (provider, link) => invoke('mcii_oauth_start', { provider, link });
  api.oauthPoll = poll => invoke('mcii_oauth_poll', { poll });
  api.me = () => invoke(commands.me);
  api.logout = () => invoke(commands.logout);
  api.catalog = (mine, after, filters = null) => invoke(commands.catalog, {
    mine: Boolean(mine),
    after: after ?? null,
    filters: cleanCatalogFilters(filters)
  });
  api.catalogCountries = () => invoke(commands.catalogCountries);
  api.sourceOptions = () => invoke(commands.sourceOptions);
  api.providers = ({ query = '', favorites = false } = {}) => invoke(commands.providers, {
    query: query ? String(query) : null,
    favorites: Boolean(favorites)
  });
  api.providerFavorite = (id, favorite) => invoke(commands.providerFavorite, {
    id: String(id),
    favorite: Boolean(favorite)
  });
  api.ruleProfiles = (id = null) => invoke(commands.ruleProfiles, {
    id: id === null || id === undefined ? null : String(id)
  });
  api.saveRuleProfile = (id, input) => invoke(commands.saveRuleProfile, {
    id: id === null || id === undefined ? null : String(id),
    input
  });
  api.deleteRuleProfile = id => invoke(commands.deleteRuleProfile, { id: String(id) });
  api.subscriptionSelection = id => invoke(commands.subscriptionSelection, { id: String(id) });
  api.subscriptionYaml = id => invoke(commands.subscriptionYaml, { id: String(id) });
  api.compositionYaml = input => invoke(commands.compositionYaml, { input });
  api.details = (id, version, page, countries = null) => invoke(commands.details, {
    id,
    version: Number(version),
    page: Number(page),
    countries: Array.isArray(countries) && countries.length ? countries.map(c => String(c).toUpperCase()) : null
  });
  api.preview = input => invoke(commands.preview, { input });
  api.ticket = (type, data) => invoke(commands.ticket, { kind: type, data });
  api.publish = (id, input) => invoke(commands.publish, { id: id ?? null, input });
  api.unpublish = id => invoke(commands.unpublish, { id });
  api.pull = (id, etag, refresh) => invoke(commands.pull, { id, etag: etag ?? null, refresh: Boolean(refresh) });
  api.report = (id, input) => invoke(commands.report, { id, input });
  api.origin = () => invoke('mcii_origin');
  api.apiOriginInfo = () => invoke('mcii_api_origin_info');
  api.setApiOrigin = origin => invoke('mcii_api_origin_set', { origin: String(origin || '') });
  api.allNodesSync = (force = false) => invoke('mcii_all_nodes_sync', { force: Boolean(force) });
  api.allNodesSyncCancel = () => invoke('mcii_all_nodes_sync_cancel');
  api.allNodesQuery = query => invoke('mcii_all_nodes_query', { query: query ?? null });
  api.allNodesPickAvailable = (query, scope = 'filtered_all', pageRowKeys = null) =>
    invoke('mcii_all_nodes_pick_available', {
      query: query ?? null,
      scope: String(scope || 'filtered_all'),
      pageRowKeys: Array.isArray(pageRowKeys) ? pageRowKeys.map(String) : null
    });
  api.allNodesTest = ({ query = null, scope = 'page', rowKeys = null } = {}) =>
    invoke('mcii_all_nodes_test', {
      query: query ?? null,
      scope: String(scope || 'page'),
      rowKeys: Array.isArray(rowKeys) ? rowKeys.map(String) : null
    });
  api.allNodesResolveRows = rowKeys =>
    invoke('mcii_all_nodes_resolve_rows', {
      rowKeys: Array.isArray(rowKeys) ? rowKeys.map(String) : []
    });
  api.allNodesSyncLocalResults = (entries = []) =>
    invoke('mcii_all_nodes_sync_results', {
      entries: Array.isArray(entries) ? entries : []
    });
  api.allNodesGetResults = (nodeIds = null) =>
    invoke('mcii_all_nodes_get_results', {
      nodeIds: Array.isArray(nodeIds) ? nodeIds.map(String) : null
    });
  api.allNodesClearResults = () => invoke('mcii_all_nodes_clear_results');
  api.allNodesStorageInfo = () => invoke('mcii_all_nodes_storage_info');
  api.allNodesStorageOpen = (scope = 'active') =>
    invoke('mcii_all_nodes_storage_open', { scope: String(scope || 'active') });
  api.allNodesStoragePick = () => invoke('mcii_all_nodes_storage_pick');
  api.allNodesStorageSet = ({ customDir = null, migrate = true } = {}) =>
    invoke('mcii_all_nodes_storage_set', {
      customDir: customDir === null || customDir === undefined ? null : String(customDir),
      migrate: Boolean(migrate)
    });
  api.mirrorSyncInfo = () => invoke('mcii_mirror_sync_info');
  api.mirrorSyncSave = (input = {}) => invoke('mcii_mirror_sync_save', { input });
  api.mirrorSyncTrigger = ({ force = false } = {}) =>
    invoke('mcii_mirror_sync_trigger', { force: Boolean(force) });
  api.localCompositionYaml = ({ profileId = 0, nodes = [] } = {}) =>
    invoke('mcii_local_composition_yaml', {
      profileId: Number(profileId) || 0,
      nodes: Array.isArray(nodes) ? nodes : []
    });
  api.packPrivateSubscription = ({ title, profileId = 0, existingSubId = null, existingPackedSourceId = null, nodes = [] } = {}) =>
    invoke('mcii_pack_private_subscription', {
      title: String(title || ''),
      profileId: Number(profileId) || 0,
      existingSubId: existingSubId ? String(existingSubId) : null,
      existingPackedSourceId: existingPackedSourceId ? String(existingPackedSourceId) : null,
      nodes: Array.isArray(nodes) ? nodes : []
    });
  api.bootstrap = () => invoke('mcii_bootstrap');
  api.sourceShares = id => invoke('mcii_source_shares_list', { id: String(id) });
  api.addSourceShare = (id, target) => invoke('mcii_source_shares_add', { id: String(id), target: String(target || '') });
  api.removeSourceShare = (id, accountId) => invoke('mcii_source_shares_remove', { id: String(id), accountId: String(accountId) });
  api.sourceEditInfo = id => invoke(commands.sourceEditInfo, { id: String(id) });
  api.patchSource = (id, input) => invoke(commands.patchSource, { id: String(id), input });
  api.settings = () => invoke(commands.settings);
  api.setSettings = input => invoke(commands.setSettings, { input });
  api.proxyStatus = () => invoke(commands.proxyStatus);
  api.proxyStart = input => invoke(commands.proxyStart, { input });
  api.proxyPause = () => invoke('mcii_proxy_pause');
  api.proxyStop = () => invoke(commands.proxyStop);
  api.proxySetMode = mode => invoke(commands.proxySetMode, { mode });
  api.proxySetSystemProxy = enabled => invoke(commands.proxySetSystemProxy, { enabled: Boolean(enabled) });
  api.proxySetTun = enabled => invoke(commands.proxySetTun, { enabled: Boolean(enabled) });
  api.proxyElevate = () => invoke(commands.proxyElevate);
  api.proxyProxies = () => invoke(commands.proxyProxies);
  api.proxySelect = (group, name) => invoke(commands.proxySelect, { group, name });
  api.proxyTestGroup = group => invoke(commands.proxyTestGroup, { group });
  api.proxyPreviewGroups = yaml => invoke(commands.proxyPreviewGroups, { yaml });
  api.proxyTestOfflineGroup = ({ yaml, group, sources = [] }) => invoke(commands.proxyTestOfflineGroup, { yaml, group, sources });
  api.proxyTestNode = ({ name, yaml = null, sources = [] }) => invoke(commands.proxyTestNode, { name, yaml, sources });
  api.proxyReportNow = () => invoke(commands.proxyReportNow);
  api.subscriptions = () => invoke(commands.subscriptions);
  api.save = (id, input) => invoke(commands.save, { id: id ?? null, input });
  api.deleteSub = id => invoke(commands.deleteSub, { id });
  api.rotateSubscription = id => invoke('mcii_sub_rotate', { id: String(id) });
  api.refreshSubscription = id => invoke('mcii_sub_refresh', { id: String(id) });
  api.engineStatus = () => invoke(commands.engineStatus);
  api.engineMirrors = () => invoke(commands.engineMirrors);
  api.install = (mirror = null) => invoke(commands.install, { mirror: mirror ?? null });
  api.cancelTest = () => invoke('mcii_test_cancel');
  api.test = (nodes, mode, detectExit = false) => invoke(commands.test, {
    nodes,
    mode,
    detectExit: Boolean(detectExit)
  });
  api.export = nodes => invoke(commands.export, { nodes });
  api.paste = () => invoke('mcii_paste');
  api.setAvatar = avatar => invoke('mcii_avatar',{avatar});
  api.updateProfile = input => invoke('mcii_profile_update', { input });
  api.changePassword = input => invoke('mcii_password_change', { input });
  api.sendBindEmailCode = input => invoke('mcii_me_email_code', { input });
  api.bindEmail = input => invoke('mcii_me_email_bind', { input });
  api.unbindOAuth = provider => invoke('mcii_oauth_unbind', { provider: String(provider) });
  api.copy = value => invoke(commands.copy, { value });
  api.downloadYaml = (yamlText, filename = 'MCII-订阅.yaml') =>
    invoke(commands.saveYamlFile, { yaml: String(yamlText || ''), filename: String(filename || 'MCII-订阅.yaml') });
  api.saveTextFile = (content, filename = 'MCII-订阅.txt') =>
    invoke(commands.saveYamlFile, { yaml: String(content || ''), filename: String(filename || 'MCII-订阅.txt') });
  api.openExternalUrl = url => invoke('mcii_open_external_url', { url: String(url || '') });
  api.probeUrl = url => invoke('mcii_probe_url', { url: String(url || '') }).catch(() => false);
  api.appVersion = () => invoke('mcii_app_version');
  api.updateMirrors = () => invoke('mcii_update_mirrors');
  api.updateCheck = () => invoke('mcii_update_check');
  api.updateInstall = ({ assetUrl, assetName, mirror = null, sha256 = null, speedLimitKbps = null }) =>
    invoke('mcii_update_install', { assetUrl, assetName, mirror, sha256, speedLimitKbps });

  function subscribe(eventName, callback) {
    if (!listen) return () => {};
    let active = true;
    let unlistenFn = null;
    listen(eventName, event => {
      if (active) callback(event.payload);
    }).then(fn => {
      if (active) unlistenFn = fn;
      else fn();
    }).catch(() => {});
    return () => {
      active = false;
      if (unlistenFn) unlistenFn();
    };
  }

  api.onProgress = callback => subscribe('mcii:progress', callback);
  api.onInstallProgress = callback => subscribe('mcii:engine-install-progress', callback);
  api.onEngineMirrorProbe = callback => subscribe('mcii:engine-mirror-probe', callback);
  api.onWindowState = callback => subscribe('mcii:window-state', callback);
  api.onCloseRequested = callback => subscribe('mcii:close-requested', callback);
  api.onTrayError = callback => subscribe('mcii:tray-error', callback);
  api.onTrayStart = callback => subscribe('mcii:tray-start', callback);
  api.onProxyStats = callback => subscribe('mcii:proxy-stats', callback);
  api.onProxyNodeDelay = callback => subscribe('mcii:proxy-node-delay', callback);
  api.onTestNodeResult = callback => subscribe('mcii:test-node-result', callback);
  api.onAllNodesSyncProgress = callback => subscribe('mcii:all-nodes-sync-progress', callback);
  api.onUpdateProgress = callback => subscribe('mcii:update-progress', callback);

  window.mcii = api;
}
