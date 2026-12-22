import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function loadTauriBridge() {
  const calls = [];
  const listeners = [];
  const sandbox = {
    window: {
      __TAURI__: {
        core: {
          invoke: (cmd, args) => {
            calls.push({ cmd, args });
            return Promise.resolve({ ok: true });
          }
        },
        event: {
          listen: (event, handler) => {
            listeners.push({ event, handler });
            return Promise.resolve(() => {});
          }
        }
      }
    },
    console
  };
  const code = fs.readFileSync(new URL('../ui/tauri.js', import.meta.url), 'utf8');
  vm.runInNewContext(code, sandbox);
  return { api: sandbox.window.mcii, calls, listeners };
}

function loadWebBridge() {
  const store = new Map();
  const sandbox = {
    location: { protocol: 'https:', origin: 'https://example.com' },
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: k => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '', headers: { get: () => null } }),
    URL,
    URLSearchParams,
    Blob,
    AbortSignal,
    setTimeout,
    document: { createElement: () => ({ click() {}, href: '', download: '' }) },
    console
  };
  sandbox.window = sandbox;
  const code = fs.readFileSync(new URL('../ui/web.js', import.meta.url), 'utf8');
  vm.runInNewContext(code, sandbox);
  return sandbox.window.mcii;
}

test('tauri bridge exposes all contracted all-nodes, local yaml, pack, and origin commands', async () => {
  const { api, calls, listeners } = loadTauriBridge();

  await api.apiOriginInfo();
  await api.setApiOrigin('https://custom.example.com');
  await api.allNodesSync(true);
  await api.allNodesSyncCancel();
  await api.allNodesQuery({ q: 'jp', statusFilter: 'hide_failed', exitIpDedup: true });
  await api.allNodesPickAvailable({ q: '' }, 'page', ['s1:n1']);
  await api.allNodesTest({ scope: 'selected', rowKeys: ['s1:n1'] });
  await api.allNodesResolveRows(['s1:n1']);
  await api.allNodesSyncLocalResults([{ id: 'abc', outcome: 'pass' }]);
  await api.allNodesGetResults(['abc']);
  await api.allNodesClearResults();
  await api.allNodesStorageInfo();
  await api.allNodesStorageOpen('base');
  await api.allNodesStoragePick();
  await api.allNodesStorageSet({ customDir: 'D:\\ExampleCache', migrate: true });
  await api.mirrorSyncInfo();
  await api.mirrorSyncSave({ enabled: true, origin: 'https://hub.example.com', syncUpstreamToken: true });
  await api.mirrorSyncTrigger({ force: true });
  await api.localCompositionYaml({ profileId: 3, nodes: [{ id: 'a', config: {} }] });
  await api.packPrivateSubscription({ title: 'My Sub', profileId: 2, existingSubId: 'sub-1', existingPackedSourceId: 'src-1', nodes: [] });
  const unsub = api.onAllNodesSyncProgress(() => {});
  unsub();

  const names = calls.map(c => c.cmd);
  assert.deepEqual(names, [
    'mcii_api_origin_info',
    'mcii_api_origin_set',
    'mcii_all_nodes_sync',
    'mcii_all_nodes_sync_cancel',
    'mcii_all_nodes_query',
    'mcii_all_nodes_pick_available',
    'mcii_all_nodes_test',
    'mcii_all_nodes_resolve_rows',
    'mcii_all_nodes_sync_results',
    'mcii_all_nodes_get_results',
    'mcii_all_nodes_clear_results',
    'mcii_all_nodes_storage_info',
    'mcii_all_nodes_storage_open',
    'mcii_all_nodes_storage_pick',
    'mcii_all_nodes_storage_set',
    'mcii_mirror_sync_info',
    'mcii_mirror_sync_save',
    'mcii_mirror_sync_trigger',
    'mcii_local_composition_yaml',
    'mcii_pack_private_subscription'
  ]);
  assert.equal(calls[2].args.force, true);
  assert.equal(calls[5].args.scope, 'page');
  assert.deepEqual(calls[5].args.pageRowKeys, ['s1:n1']);
  assert.equal(calls[12].args.scope, 'base');
  assert.equal(calls[14].args.customDir, 'D:\\ExampleCache');
  assert.equal(calls[14].args.migrate, true);
  assert.equal(calls[17].args.force, true);
  assert.equal(calls[18].args.profileId, 3);
  assert.equal(calls[19].args.existingPackedSourceId, 'src-1');
  assert.ok(listeners.some(l => l.event === 'mcii:all-nodes-sync-progress'));
});

test('web bridge stubs all-nodes and origin methods safely', async () => {
  const api = loadWebBridge();
  assert.equal(api.isWeb, true);
  const info = await api.apiOriginInfo();
  assert.equal(info.envLocked, true);
  assert.equal(await api.allNodesSyncCancel(), false);
  assert.deepEqual({ ...(await api.allNodesGetResults()) }, {});
  assert.deepEqual({ ...(await api.allNodesSyncLocalResults([])) }, { count: 0 });
  await api.allNodesClearResults();
  const unsub = api.onAllNodesSyncProgress(() => {});
  assert.equal(typeof unsub, 'function');
  unsub();

  await assert.rejects(() => api.setApiOrigin('https://custom.example.com'), /桌面版/);
  await assert.rejects(() => api.allNodesSync(), /桌面版/);
  await assert.rejects(() => api.allNodesQuery({}), /桌面版/);
  await assert.rejects(() => api.allNodesPickAvailable({}), /桌面版/);
  await assert.rejects(() => api.allNodesTest({}), /桌面版/);
  await assert.rejects(() => api.allNodesResolveRows([]), /桌面版/);
  await assert.rejects(() => api.localCompositionYaml({ nodes: [] }), /桌面版/);
  await assert.rejects(() => api.packPrivateSubscription({ title: 'x', nodes: [] }), /桌面版/);
  await assert.rejects(() => api.allNodesStorageInfo(), /桌面版/);
  await assert.rejects(() => api.allNodesStorageOpen(), /桌面版/);
  await assert.rejects(() => api.allNodesStoragePick(), /桌面版/);
  await assert.rejects(() => api.allNodesStorageSet({}), /桌面版/);
  assert.equal((await api.mirrorSyncInfo()).enabled, false);
  await assert.rejects(() => api.mirrorSyncSave({}), /桌面版/);
  assert.deepEqual({ ...(await api.mirrorSyncTrigger()) }, { triggered: false, reason: 'disabled' });
});

test('server.js configures maxCompositionSources with default 30 and exposes bootstrap limits', () => {
  const source = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(source, /const defaultMaxCompositionSources = 30;/);
  assert.match(
    source,
    /const maxCompositionSources=Math\.max\(1,Number\(options\.maxCompositionSources \?\? process\.env\.MCII_MAX_COMPOSITION_SOURCES\) \|\| defaultMaxCompositionSources\);/
  );
  assert.match(source, /limits:\{maxCompositionSources,maxCompositionNodes\}/);
  assert.match(source, /'\/all-nodes\.css':\['all-nodes\.css','text\/css; charset=utf-8'\]/);
  assert.match(source, /'\/all-nodes\.js':\['all-nodes\.js','text\/javascript; charset=utf-8'\]/);
  assert.match(source, /if \(input\.sources\.length > maxCompositionSources\) throw new HttpError\(422,/);
});

test('server maxCompositionSources resolution honors default, env, and option overrides', () => {
  const resolveLimit = (options, env) =>
    Math.max(1, Number(options.maxCompositionSources ?? env.MCII_MAX_COMPOSITION_SOURCES) || 30);

  // Default 30 -> 31 sources exceeds limit (422)
  assert.equal(resolveLimit({}, {}), 30);
  assert.ok(31 > resolveLimit({}, {}));
  // Env override -> 500
  assert.equal(resolveLimit({}, { MCII_MAX_COMPOSITION_SOURCES: '500' }), 500);
  assert.ok(31 <= resolveLimit({}, { MCII_MAX_COMPOSITION_SOURCES: '500' }));
  // Option overrides env
  assert.equal(resolveLimit({ maxCompositionSources: 120 }, { MCII_MAX_COMPOSITION_SOURCES: '500' }), 120);
  // Invalid values safely fall back to 30
  assert.equal(resolveLimit({}, { MCII_MAX_COMPOSITION_SOURCES: 'abc' }), 30);
  assert.equal(resolveLimit({}, { MCII_MAX_COMPOSITION_SOURCES: '0' }), 30);
});

test('node detail share URI builder covers VLESS Reality/WS/XHTTP, SS-2022/SIP002, Hysteria v1, AnyTLS, and lone surrogates', () => {
  const src = fs.readFileSync(new URL('../ui/all-nodes.js', import.meta.url), 'utf8');
  const match = src.match(/function isPlainRecord[\s\S]*?function buildNodeShareUri\(config\)\s*\{[\s\S]*?\r?\n  \}/);
  assert.ok(match, 'buildNodeShareUri block should exist in ui/all-nodes.js');
  const ctx = {
    TextEncoder,
    btoa,
    URLSearchParams,
    encodeURIComponent,
    JSON,
    String,
    Number,
    Math,
    Object,
    Array,
    Boolean
  };
  vm.createContext(ctx);
  vm.runInContext(`${match[0]}; globalThis.buildNodeShareUri = buildNodeShareUri;`, ctx);

  // IPv6 VLESS + Reality
  const vlessReality = ctx.buildNodeShareUri({
    name: 'vl-reality-example',
    type: 'vless',
    server: '2001:db8::1',
    port: 21591,
    udp: true,
    uuid: '00000000-0000-4000-8000-000000000001',
    flow: 'xtls-rprx-vision',
    tls: true,
    'reality-opts': { 'public-key': 'pubKeyExample123', 'short-id': 'ac8c219e' },
    'client-fingerprint': 'chrome',
    servername: 'apple.com'
  });
  assert.match(vlessReality, /^vless:\/\/00000000-0000-4000-8000-000000000001@\[2001:db8::1\]:21591\?/);
  assert.match(vlessReality, /security=reality/);
  assert.match(vlessReality, /pbk=pubKeyExample123/);
  assert.match(vlessReality, /sid=ac8c219e/);
  assert.match(vlessReality, /sni=apple\.com/);
  assert.match(vlessReality, /fp=chrome/);

  // VLESS encryption + XHTTP + truncated UTF-16 lone surrogate resilience
  const vlessXhttp = ctx.buildNodeShareUri({
    name: `${'汉'.repeat(199)}\uD83D`,
    type: 'vless',
    server: '198.51.100.10',
    port: 443,
    uuid: '00000000-0000-4000-8000-000000000002',
    encryption: 'mlkem768',
    tls: true,
    network: 'xhttp',
    'xhttp-opts': { path: '/xhttp-path', host: 'cdn.example.com', mode: 'packet-up' }
  });
  assert.ok(vlessXhttp.startsWith('vless://00000000-0000-4000-8000-000000000002@198.51.100.10:443?'));
  assert.match(vlessXhttp, /encryption=mlkem768/);
  assert.match(vlessXhttp, /type=xhttp/);
  assert.match(vlessXhttp, /path=%2Fxhttp-path/);
  assert.match(vlessXhttp, /host=cdn\.example\.com/);
  assert.match(vlessXhttp, /mode=packet-up/);

  // SS-2022 percent-encoded userinfo & SIP002 colon escaping
  const ss2022 = ctx.buildNodeShareUri({
    name: 'ss-2022',
    type: 'ss',
    server: '198.51.100.11',
    port: 8388,
    cipher: '2022-blake3-aes-256-gcm',
    password: 'k1+k2/k3=',
    plugin: 'obfs',
    'plugin-opts': { mode: 'http', host: 'cdn.example.com:8080' }
  });
  assert.ok(ss2022.startsWith('ss://2022-blake3-aes-256-gcm:k1%2Bk2%2Fk3%3D@198.51.100.11:8388/?'));
  assert.ok(decodeURIComponent(ss2022).includes('obfs-host=cdn.example.com\\:8080'));

  // Hysteria v1 obfs -> xplus + obfsParam & bandwidth unit normalization
  const hy1 = ctx.buildNodeShareUri({
    name: 'hy1-node',
    type: 'hysteria',
    server: '198.51.100.12',
    port: 443,
    auth_str: 'token123',
    up: '30 Mbps',
    'down-speed': '1.5 Gbps',
    obfs: 'secretObfsKey',
    'skip-cert-verify': true
  });
  assert.match(hy1, /auth=token123/);
  assert.match(hy1, /upmbps=30/);
  assert.match(hy1, /downmbps=1500/);
  assert.match(hy1, /obfs=xplus/);
  assert.match(hy1, /obfsParam=secretObfsKey/);
  assert.match(hy1, /insecure=1/);

  // Hysteria v1 literal "xplus" obfs password & whitespace-padded credentials preserved verbatim
  const hy1Edge = ctx.buildNodeShareUri({
    name: 'hy1-edge',
    type: 'hysteria',
    server: '198.51.100.12',
    port: 443,
    'auth-str': ' paddedAuth ',
    obfs: 'XPlus'
  });
  const hy1EdgeParams = new URL(hy1Edge).searchParams;
  assert.equal(hy1EdgeParams.get('auth'), ' paddedAuth ');
  assert.equal(hy1EdgeParams.get('obfs'), 'xplus');
  assert.equal(hy1EdgeParams.get('obfsParam'), 'XPlus');

  const hy1SpaceObfs = ctx.buildNodeShareUri({
    name: 'hy1-space',
    type: 'hysteria',
    server: '198.51.100.12',
    port: 443,
    obfs: ' secret with spaces '
  });
  assert.equal(new URL(hy1SpaceObfs).searchParams.get('obfsParam'), ' secret with spaces ');

  // AnyTLS skip-cert-verify -> insecure=1
  const anytls = ctx.buildNodeShareUri({
    name: 'anytls-node',
    type: 'anytls',
    server: '198.51.100.13',
    port: 443,
    password: 'pw',
    'skip-cert-verify': true
  });
  assert.match(anytls, /insecure=1/);
  assert.doesNotMatch(anytls, /allowInsecure/);
});
