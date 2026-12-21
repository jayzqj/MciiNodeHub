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
