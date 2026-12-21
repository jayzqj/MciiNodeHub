import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { startServer } from '../src/server.js';
import { normalizeNodes } from '../src/nodes.js';
import { startLocalStack } from './local-stack.js';

function findBrowserExecutable() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const pwRoot = join(localAppData, 'ms-playwright');
  if (existsSync(pwRoot)) {
    for (const dir of readdirSync(pwRoot)) {
      if (dir.startsWith('chromium-')) {
        const candidate = join(pwRoot, dir, 'chrome-win64', 'chrome.exe');
        if (existsSync(candidate)) return { executablePath: candidate };
      }
      if (dir.startsWith('chromium_headless_shell-')) {
        const candidate = join(pwRoot, dir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
        if (existsSync(candidate)) return { executablePath: candidate };
      }
    }
  }
  return { channel: 'msedge' };
}

test('Server Portal serves product overview, live stats, downloads & interactive non-functional client showcase', { timeout: 90000 }, async t => {
  const cleanup = [];
  t.after(async () => {
    for (const fn of cleanup.toReversed()) {
      try { await fn(); } catch (err) { t.diagnostic(err.message); }
    }
  });

  const stack = await startLocalStack();
  cleanup.push(() => stack.close());
  const adminPassword = 'portal-admin-password-123';
  const app = await startServer({ ...stack, host: '127.0.0.1', port: 0, testCountry: 'CN', serveWeb: true, adminPassword });
  cleanup.push(() => app.close());

  // Seed one published source so /api/public/stats reflects live counts & exit country flags
  const regRes = await fetch(`${app.url}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'portal_seed', displayName: '种子提供者', password: 'test-password-123' })
  });
  assert.equal(regRes.status, 200);
  const { token } = await regRes.json();

  const configs = Array.from({ length: 6 }, (_, i) => ({
    name: `JP 节点-${i + 1}`,
    type: 'vless',
    server: `jp-${i + 1}.example`,
    port: 443 + i,
    uuid: '5fac9665-9db4-46dd-953a-d72fb7bedf6c'
  }));
  const parsed = normalizeNodes(JSON.stringify(configs));
  const signature = createHash('sha256').update(JSON.stringify(parsed.nodes)).digest('hex');
  const tkRes = await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'publish', draft: { signature, upstream: null } })
  });
  const { ticket } = await tkRes.json();
  const pubRes = await fetch(`${app.url}/api/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '日本专线示例',
      configs,
      ticket,
      results: parsed.nodes.map((n, idx) => ({
        id: n.id,
        outcome: 'pass',
        delay: 40 + idx,
        exitCountry: idx % 2 === 0 ? 'JP' : 'SG'
      }))
    })
  });
  assert.equal(pubRes.status, 201);

  const browser = await chromium.launch(findBrowserExecutable());
  cleanup.push(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);

  const previews = process.env.MCII_UI_PREVIEWS ? resolve(process.env.MCII_UI_PREVIEWS) : null;
  if (previews) await mkdir(previews, { recursive: true });
  const capture = async name => {
    if (previews) await page.screenshot({ path: join(previews, `${name}.png`), animations: 'disabled' });
  };

  await page.goto(app.url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('stat-nodes')?.textContent === '6');
  assert.equal(await page.locator('#stat-sources').textContent(), '1');
  assert.equal(await page.locator('#stat-passed').textContent(), '6');
  assert.equal(await page.locator('#stat-countries').textContent(), '2');
  assert.ok((await page.locator('#portal-top-countries .portal-country-pill .flag-svg').count()) >= 2);

  // Verify no native checkboxes/selects/progress
  const nativeVisible = await page.evaluate(() => {
    return [...document.querySelectorAll('input[type=checkbox], select, progress')].filter(el => {
      const st = getComputedStyle(el);
      return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0' && el.getBoundingClientRect().width > 2;
    }).length;
  });
  assert.equal(nativeVisible, 0);

  // Verify Windows installer endpoint exists (HEAD/GET headers) and Android upcoming state is displayed
  const winHead = await fetch(`${app.url}/downloads/mcii-desktop-windows-x64.exe`);
  assert.equal(winHead.status, 200);
  await winHead.body?.cancel();
  assert.match(await page.locator('#downloads').textContent(), /Android 客户端/);
  assert.match(await page.locator('#downloads').textContent(), /即将发布/);

  // Verify no login or subscription creation forms on public homepage
  assert.equal(await page.locator('#login-form, #save-form').count(), 0);

  // Verify theme toggle icon is pixel-centered inside button
  const themeCenterDelta = await page.evaluate(() => {
    const btn = document.getElementById('theme-toggle');
    const svg = btn.querySelector('svg');
    const br = btn.getBoundingClientRect();
    const sr = svg.getBoundingClientRect();
    return {
      dx: Math.abs((sr.left + sr.width / 2) - (br.left + br.width / 2)),
      dy: Math.abs((sr.top + sr.height / 2) - (br.top + br.height / 2))
    };
  });
  assert.ok(themeCenterDelta.dx <= 1.2 && themeCenterDelta.dy <= 1.2, `theme icon not centered: ${JSON.stringify(themeCenterDelta)}`);

  // Seed a newer lower-availability source (1/2 passed) and a full source (maxUsers=1)
  const partialConfigs = [
    { name: 'US-OK', type: 'vless', server: 'us-ok.example', port: 443, uuid: '5fac9665-9db4-46dd-953a-d72fb7bedf6c' },
    { name: 'US-FAIL', type: 'vless', server: 'us-fail.example', port: 444, uuid: '5fac9665-9db4-46dd-953a-d72fb7bedf6c' }
  ];
  const partialParsed = normalizeNodes(JSON.stringify(partialConfigs));
  const partialSig = createHash('sha256').update(JSON.stringify(partialParsed.nodes)).digest('hex');
  const partialTk = await (await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'publish', draft: { signature: partialSig, upstream: null } })
  })).json();
  const partialPub = await fetch(`${app.url}/api/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '部分可用示例',
      configs: partialConfigs,
      ticket: partialTk.ticket,
      results: partialParsed.nodes.map((n, idx) => ({ id: n.id, outcome: idx === 0 ? 'pass' : 'fail', delay: idx === 0 ? 120 : undefined, exitCountry: idx === 0 ? 'US' : undefined }))
    })
  });
  assert.equal(partialPub.status, 201);

  const fullConfigs = [{ name: 'HK-FULL', type: 'vless', server: 'hk-full.example', port: 443, uuid: '5fac9665-9db4-46dd-953a-d72fb7bedf6c' }];
  const fullParsed = normalizeNodes(JSON.stringify(fullConfigs));
  const fullSig = createHash('sha256').update(JSON.stringify(fullParsed.nodes)).digest('hex');
  const fullTk = await (await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'publish', draft: { signature: fullSig, upstream: null } })
  })).json();
  const fullPubRes = await fetch(`${app.url}/api/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '已满来源示例',
      configs: fullConfigs,
      maxUsers: 1,
      ticket: fullTk.ticket,
      results: fullParsed.nodes.map(n => ({ id: n.id, outcome: 'pass', delay: 30, exitCountry: 'HK' }))
    })
  });
  assert.equal(fullPubRes.status, 201);
  const fullPubJson = await fullPubRes.json();

  const subUser = await (await fetch(`${app.url}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'portal_sub', displayName: '订阅者', password: 'test-password-123' })
  })).json();
  const subCreateRes = await fetch(`${app.url}/api/subscriptions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${subUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '占满名额',
      sources: [{ id: fullPubJson.id, version: fullPubJson.version, follow: true }],
      profileId: 0
    })
  });
  assert.equal(subCreateRes.status, 201);

  // Security check: unauthorized 3rd user cannot fetch full or private source nodes/details/edit/ticket
  const privConfigs = [{ name: 'PRIV-SECRET', type: 'vless', server: 'priv.example', port: 443, uuid: '88888888-9db4-46dd-953a-d72fb7bedf6c' }];
  const privParsed = normalizeNodes(JSON.stringify(privConfigs));
  const privSig = createHash('sha256').update(JSON.stringify(privParsed.nodes)).digest('hex');
  const privTk = await (await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'publish', draft: { signature: privSig, upstream: null } })
  })).json();
  const privPub = await (await fetch(`${app.url}/api/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '私密专属来源',
      configs: privConfigs,
      isPrivate: true,
      ticket: privTk.ticket,
      results: [{ id: privParsed.nodes[0].id, outcome: 'pass', delay: 25, exitCountry: 'JP' }]
    })
  })).json();
  const unauthUser = await (await fetch(`${app.url}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'portal_unauth', displayName: '无权用户', password: 'test-password-123' })
  })).json();
  // Full source blocked for unauth user, allowed for already-subscribed subUser
  assert.equal((await fetch(`${app.url}/api/sources/${fullPubJson.id}/nodes`, { headers: { Authorization: `Bearer ${unauthUser.token}` } })).status, 403);
  assert.equal((await fetch(`${app.url}/api/sources/${fullPubJson.id}/details?version=1&page=0`, { headers: { Authorization: `Bearer ${unauthUser.token}` } })).status, 403);
  assert.equal((await fetch(`${app.url}/api/sources/${fullPubJson.id}/edit`, { headers: { Authorization: `Bearer ${unauthUser.token}` } })).status, 403);
  assert.equal((await fetch(`${app.url}/api/public/sources/${fullPubJson.id}/nodes`)).status, 404);
  assert.equal((await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${unauthUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'usage', sources: [{ id: fullPubJson.id, version: 1 }] })
  })).status, 403);
  assert.equal((await fetch(`${app.url}/api/compositions/yaml`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${unauthUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [{ id: fullPubJson.id, version: 1, follow: true }], profileId: 0 })
  })).status, 409);
  assert.equal((await fetch(`${app.url}/api/sources/${fullPubJson.id}/nodes`, { headers: { Authorization: `Bearer ${subUser.token}` } })).status, 200);
  // Private source blocked for unauth user on every endpoint
  assert.equal((await fetch(`${app.url}/api/sources/${privPub.id}/nodes`, { headers: { Authorization: `Bearer ${unauthUser.token}` } })).status, 404);
  assert.equal((await fetch(`${app.url}/api/sources/${privPub.id}/details?version=1&page=0`, { headers: { Authorization: `Bearer ${unauthUser.token}` } })).status, 404);
  assert.equal((await fetch(`${app.url}/api/sources/${privPub.id}/edit`, { headers: { Authorization: `Bearer ${unauthUser.token}` } })).status, 403);
  assert.equal((await fetch(`${app.url}/api/public/sources/${privPub.id}/nodes`)).status, 404);
  assert.equal((await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${unauthUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'usage', sources: [{ id: privPub.id, version: 1 }] })
  })).status, 404);
  assert.equal((await fetch(`${app.url}/api/compositions/yaml`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${unauthUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sources: [{ id: privPub.id, version: 1, follow: true }], profileId: 0 })
  })).status, 409);

  // Verify /api/public/sources default sort is availability-first & excludes full sources
  const pubListJson = await (await fetch(`${app.url}/api/public/sources`)).json();
  assert.equal(pubListJson.items.some(i => i.title === '已满来源示例'), false);
  assert.equal(pubListJson.items[0].title, '日本专线示例');
  assert.equal(pubListJson.items[1].title, '部分可用示例');

  // Verify /api/catalog?sort=popular & /api/catalog/countries count-desc ordering
  const catCountries = await (await fetch(`${app.url}/api/catalog/countries`, {
    headers: { Authorization: `Bearer ${token}` }
  })).json();
  assert.ok(Array.isArray(catCountries.items) && catCountries.items.length >= 2);
  for (let i = 1; i < catCountries.items.length; i++) {
    assert.ok(catCountries.items[i - 1].count >= catCountries.items[i].count);
  }
  const popCat = await (await fetch(`${app.url}/api/catalog?mine=0&sort=popular`, {
    headers: { Authorization: `Bearer ${token}` }
  })).json();
  assert.equal(popCat.items[0].title, '已满来源示例');
  const newestCat = await (await fetch(`${app.url}/api/catalog?mine=0&sort=newest&page=1`, {
    headers: { Authorization: `Bearer ${token}` }
  })).json();
  assert.ok(newestCat.items.length >= 3);
  for (let i = 1; i < newestCat.items.length; i++) {
    assert.ok(Date.parse(newestCat.items[i - 1].created_at) >= Date.parse(newestCat.items[i].created_at));
  }

  // Verify community user exit overwrite & cross-source identical node sharing via node_reports
  const dupConfigs = [partialConfigs[0]];
  const dupParsed = normalizeNodes(JSON.stringify(dupConfigs));
  const dupSig = createHash('sha256').update(JSON.stringify(dupParsed.nodes)).digest('hex');
  const dupTk = await (await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'publish', draft: { signature: dupSig, upstream: null } })
  })).json();
  const dupPub = await (await fetch(`${app.url}/api/sources`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: '同节点复用示例',
      configs: dupConfigs,
      ticket: dupTk.ticket,
      results: [{ id: dupParsed.nodes[0].id, outcome: 'pass', delay: 90 }]
    })
  })).json();

  const partialId = pubListJson.items.find(i => i.title === '部分可用示例').id;
  const usageTk = await (await fetch(`${app.url}/api/test-ticket`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${subUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'usage', sources: [{ id: partialId, version: 1 }] })
  })).json();
  const repRes = await fetch(`${app.url}/api/sources/${partialId}/reports`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${subUser.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ticket: usageTk.ticket,
      results: [{
        id: partialParsed.nodes[0].id,
        outcome: 'pass',
        delay: 77,
        exitCountry: 'SG',
        ipQuality: { network: 'residential', qualityScore: 95, riskScore: 5 }
      }]
    })
  });
  assert.equal(repRes.status, 200);
  const partialDet = await (await fetch(`${app.url}/api/sources/${partialId}/details?version=1&page=0`, {
    headers: { Authorization: `Bearer ${subUser.token}` }
  })).json();
  assert.equal(partialDet.nodes[0].exitRegion.country, 'SG');
  assert.equal(partialDet.nodes[0].exitRegion.quality.network, 'residential');

  const dupDet = await (await fetch(`${app.url}/api/sources/${dupPub.id}/details?version=1&page=0`, {
    headers: { Authorization: `Bearer ${subUser.token}` }
  })).json();
  assert.equal(dupDet.nodes[0].usage.passed, 1);
  assert.equal(dupDet.nodes[0].usage.delay, 77);
  assert.equal(dupDet.nodes[0].exitRegion.country, 'SG');

  const dupPubNodes = await (await fetch(`${app.url}/api/public/sources/${dupPub.id}/nodes`)).json();
  assert.equal(dupPubNodes.nodes[0].userSamples, 1);
  assert.equal(dupPubNodes.nodes[0].userAvgDelay, 77);
  assert.equal(dupPubNodes.nodes[0].exitCountry, 'SG');

  // Verify official rule profile ETag/304 & source-options Cache-Control headers
  const optRes = await fetch(`${app.url}/api/source-options`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(optRes.status, 200);
  assert.match(optRes.headers.get('cache-control') || '', /max-age=300/);
  const profRes = await fetch(`${app.url}/api/rule-profiles/0`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(profRes.status, 200);
  const profEtag = profRes.headers.get('etag');
  assert.ok(profEtag);
  assert.match(profRes.headers.get('cache-control') || '', /max-age=300/);
  const prof304 = await fetch(`${app.url}/api/rule-profiles/0`, {
    headers: { Authorization: `Bearer ${token}`, 'If-None-Match': profEtag }
  });
  assert.equal(prof304.status, 304);

  // Verify live read-only public sources list & node preview modal (no sensitive config leaked)
  const pubCard = page.locator('#portal-sources-grid .pub-source-card', { hasText: '日本专线示例' });
  await pubCard.waitFor({ state: 'visible' });
  const seededId = pubListJson.items[0].id;
  const pubNodesJson = await (await fetch(`${app.url}/api/public/sources/${seededId}/nodes`)).json();
  const pubNodesCached = await (await fetch(`${app.url}/api/public/sources/${seededId}/nodes`)).json();
  assert.equal(pubNodesCached.totalNodes, pubNodesJson.totalNodes);
  assert.equal(pubNodesJson.totalNodes, 6);
  for (const field of ['server', 'port', 'uuid', 'password', 'upstreamUrl', 'upstream_url']) {
    assert.equal(Object.hasOwn(pubNodesJson.source, field), false);
    assert.equal(Object.hasOwn(pubNodesJson.nodes[0], field), false);
  }
  await pubCard.click();
  await page.locator('#portal-source-modal').waitFor({ state: 'visible' });
  await page.locator('#portal-nodes-grid .portal-node-card').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#portal-nodes-grid .portal-node-card').count(), 6);
  assert.match(await page.locator('#portal-nodes-grid').textContent(), /JP 节点-1/);
  assert.match(await page.locator('#portal-nodes-grid').textContent(), /ms/);
  await capture('portal-nodes-modal-dark');
  await page.locator('#portal-node-countries .country-chip-btn', { hasText: '日本' }).click();
  await page.waitForFunction(() => document.querySelectorAll('#portal-nodes-grid .portal-node-card').length === 3);
  await page.locator('#portal-modal-close').click();
  await page.locator('#portal-source-modal').waitFor({ state: 'hidden' });

  // Light & Dark theme screenshots
  await page.locator('#theme-toggle').click();
  await page.getByRole('menuitemradio', { name: '浅色' }).click();
  await capture('portal-light');
  await page.locator('#theme-toggle').click();
  await page.getByRole('menuitemradio', { name: '深色' }).click();
  await page.locator('html[data-theme="dark"]').waitFor();
  await capture('portal-dark');

  // Narrow viewport zero horizontal overflow
  await page.setViewportSize({ width: 760, height: 570 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  // Verify redesigned /admin console (zero native select/checkbox, SVG charts, dual-pane settings, backdrop close)
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(`${app.url}/admin`, { waitUntil: 'networkidle' });
  await page.locator('#admin-form [name="username"]').fill('admin');
  await page.locator('#admin-form [name="password"]').fill(adminPassword);
  await page.locator('#admin-login-btn').click();
  await page.locator('#admin-shell').waitFor({ state: 'visible' });
  await page.locator('#chart-pulls-wrap svg').waitFor({ state: 'visible' });
  await page.locator('#chart-activity-wrap svg').waitFor({ state: 'visible' });
  await page.locator('#ranking-subs-list').waitFor({ state: 'visible' });
  assert.equal(await page.locator('select, input[type="checkbox"]').count(), 0);
  await page.locator('#analytics-range [data-range="7d"]').click();
  await page.locator('#chart-pulls-wrap path.adm-chart-line').first().waitFor({ state: 'attached' });
  assert.ok((await page.locator('#chart-pulls-wrap path.adm-chart-line').count()) >= 1);
  await page.locator('#chart-activity-wrap rect.adm-chart-bar').first().waitFor({ state: 'visible' });
  await capture('admin-overview-dark');

  // Switch to Users tab, verify resource/sort custom selects & backdrop close
  await page.locator('[data-admin-tab="users"]').click();
  await page.locator('#users-sort').waitFor({ state: 'visible' });
  await page.locator('#users-create-btn').click();
  await page.locator('#admin-user-modal').waitFor({ state: 'visible' });
  await page.mouse.click(20, 20);
  await page.locator('#admin-user-modal').waitFor({ state: 'hidden' });

  // Verify Sources & Subscriptions custom sort/filter dropdowns
  await page.locator('[data-admin-tab="sources"]').click();
  await page.locator('#sources-sort').waitFor({ state: 'visible' });
  await page.locator('[data-admin-tab="subscriptions"]').click();
  await page.locator('#subs-profile').waitFor({ state: 'visible' });
  await page.locator('#subs-sort').waitFor({ state: 'visible' });

  // Switch to System Settings dual-pane -> Mail preview iframe
  await page.locator('[data-admin-tab="settings"]').click();
  await page.locator('[data-settings-cat="mail"]').click();
  await page.locator('#mail-preview-frame').waitFor({ state: 'visible' });
  await page.waitForFunction(() => {
    const f = document.getElementById('mail-preview-frame');
    return f && f.srcdoc && f.srcdoc.includes('482916');
  });
  await capture('admin-settings-mail-dark');

  // Verify configurable portal corner promo (enabled via admin settings, never hardcoded) + static cache headers
  await page.locator('[data-settings-cat="site"]').click();
  await page.locator('[data-switch="cornerPromoEnabled"]').click();
  await page.locator('#admin-site-form [name="cornerPromoLabel"]').fill('关联站点');
  await page.locator('#admin-site-form [name="cornerPromoSublabel"]').fill('支持本站服务器运行');
  await page.locator('#admin-site-form [name="cornerPromoUrl"]').fill('https://example.com');
  await page.locator('#admin-site-form button[type="submit"]').click();
  await page.waitForFunction(() => document.body.textContent.includes('通用与站点设置已保存'));

  const assetRes = await fetch(`${app.url}/portal.css`);
  assert.match(assetRes.headers.get('cache-control') || '', /must-revalidate/);
  assert.ok(assetRes.headers.get('etag'));
  const iconRes = await fetch(`${app.url}/favicon.svg`);
  assert.match(iconRes.headers.get('cache-control') || '', /max-age=3600/);
  const pubStatsRes = await fetch(`${app.url}/api/public/stats`);
  assert.match(pubStatsRes.headers.get('cache-control') || '', /must-revalidate/);
  const pubStatsEtag = pubStatsRes.headers.get('etag');
  assert.ok(pubStatsEtag);
  const pubStats304 = await fetch(`${app.url}/api/public/stats`, { headers: { 'If-None-Match': pubStatsEtag } });
  assert.equal(pubStats304.status, 304);
  const pubSourcesRes = await fetch(`${app.url}/api/public/sources`);
  assert.match(pubSourcesRes.headers.get('cache-control') || '', /stale-while-revalidate=60/);
  const pubStatsJson = await pubStatsRes.json();
  assert.equal(pubStatsJson.cornerPromo?.label, '关联站点');
  assert.equal(pubStatsJson.cornerPromo?.url, 'https://example.com/');

  await page.goto(`${app.url}/`, { waitUntil: 'networkidle' });
  await page.locator('#portal-corner-promo').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#portal-corner-promo-label').textContent(), '关联站点');
  assert.match(await page.locator('#portal-corner-promo').getAttribute('href'), /^\/go\/promo/);
  await capture('portal-corner-promo-dark');
  await page.locator('#theme-toggle').click();
  await page.getByRole('menuitemradio', { name: '浅色' }).click();
  await capture('portal-corner-promo-light');

  // Verify /go/promo redirects cleanly & separates human vs bot/crawler clicks
  const humanPromoRes = await fetch(`${app.url}/go/promo?h=1`, {
    redirect: 'manual',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9'
    }
  });
  assert.equal(humanPromoRes.status, 302);
  assert.equal(humanPromoRes.headers.get('location'), 'https://example.com/');
  const botPromoRes = await fetch(`${app.url}/go/promo`, {
    redirect: 'manual',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }
  });
  assert.equal(botPromoRes.status, 302);
  const adminToken = await page.evaluate(() => localStorage.getItem('mcii-admin-session'));
  const promoAnalytics = await (await fetch(`${app.url}/api/admin/analytics?range=24h`, {
    headers: { Authorization: `Bearer ${adminToken}` }
  })).json();
  assert.ok(promoAnalytics.promo?.humanClicks >= 1);
  assert.ok(promoAnalytics.promo?.botClicks >= 1);

  // Verify promo chart in /admin Overview & capture fresh screenshot
  await page.goto(`${app.url}/admin`, { waitUntil: 'networkidle' });
  await page.locator('#chart-promo-wrap svg').waitFor({ state: 'visible' });
  await page.locator('#chart-promo-wrap rect.adm-chart-bar').first().waitFor({ state: 'visible' });
  assert.match(await page.locator('#chart-promo-summary').textContent(), /真人\s*1\s*次/);
  assert.match(await page.locator('#chart-promo-summary').textContent(), /爬虫\s*1\s*次/);
  await capture('admin-overview-dark');

  // Client release upload & Cloudflare R2 pane
  await page.locator('[data-admin-tab="settings"]').click();
  await page.locator('[data-settings-cat="release"]').click();
  await page.locator('#rel-mode-seg [data-dist-mode="cloudflare"]').click();
  await page.locator('#rel-upload-dropzone').waitFor({ state: 'visible' });
  await page.locator('#rel-r2-section').waitFor({ state: 'visible' });
  await capture('admin-settings-release-dark');

  // --- Full Web Edition (/app) API policies & Desktop/Mobile E2E ---
  const webHeaders = { Authorization: `Bearer ${token}`, 'X-MCII-Client': 'web', 'Content-Type': 'application/json' };
  const desktopHeaders = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  // 1. Datacenter / IP quality stripped on web, retained on desktop; withNodes=1 embeds configs cleanly
  const detDesktop = await (await fetch(`${app.url}/api/sources/${partialId}/details?version=1&page=0`, { headers: desktopHeaders })).json();
  const detWeb = await (await fetch(`${app.url}/api/sources/${partialId}/details?version=1&page=0`, { headers: webHeaders })).json();
  const detWithNodes = await (await fetch(`${app.url}/api/sources/${partialId}/details?version=1&page=0&withNodes=1`, { headers: webHeaders })).json();
  assert.ok(detDesktop.nodes.some(n => n.exitRegion?.quality), 'desktop should see exit quality');
  assert.equal(detWeb.nodes.some(n => n.exitRegion?.quality), false, 'web must strip exit quality');
  assert.equal(detWeb.nodes.some(n => n.config), false, 'legacy details without withNodes=1 must omit config');
  assert.ok(detWithNodes.nodes.every(n => n.config && n.config.name), 'details?withNodes=1 must embed node config');
  assert.ok(detWeb.nodes.some(n => n.usage), 'web should keep community usage stats');
  const relPayload = await (await fetch(`${app.url}/api/client/release`)).json();
  assert.equal(typeof relPayload.mihomoBaseUrl, 'string', 'release payload must expose mihomoBaseUrl');

  // 2. Source publish / patch / delete blocked on web (403)
  assert.equal((await fetch(`${app.url}/api/sources`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ title: 'x' }) })).status, 403);
  assert.equal((await fetch(`${app.url}/api/sources/${partialId}`, { method: 'PATCH', headers: webHeaders, body: JSON.stringify({ title: 'x' }) })).status, 403);
  assert.equal((await fetch(`${app.url}/api/sources/${partialId}`, { method: 'DELETE', headers: webHeaders })).status, 403);

  // 3. Subscription cap: max 3 creations on web, edits allowed, desktop unlimited
  const webUser = await (await fetch(`${app.url}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'web_cap_user', displayName: '网页用户', password: 'test-password-123' })
  })).json();
  const wuWeb = { Authorization: `Bearer ${webUser.token}`, 'X-MCII-Client': 'web', 'Content-Type': 'application/json' };
  const wuDesk = { Authorization: `Bearer ${webUser.token}`, 'Content-Type': 'application/json' };
  const subIds = [];
  for (let i = 1; i <= 3; i++) {
    const r = await fetch(`${app.url}/api/subscriptions`, {
      method: 'POST',
      headers: wuWeb,
      body: JSON.stringify({ title: `网页订阅 ${i}`, profileId: 0, sources: [{ id: partialId, version: 1, follow: true }] })
    });
    assert.equal(r.status, 201, `web sub ${i} should succeed`);
    subIds.push((await r.json()).id);
  }
  const web4th = await fetch(`${app.url}/api/subscriptions`, {
    method: 'POST',
    headers: wuWeb,
    body: JSON.stringify({ title: '网页订阅 4', profileId: 0, sources: [{ id: partialId, version: 1, follow: true }] })
  });
  assert.equal(web4th.status, 403, 'web 4th subscription must be rejected');
  // Editing existing subscription still allowed on web
  const webEdit = await fetch(`${app.url}/api/subscriptions/${subIds[0]}`, {
    method: 'PUT',
    headers: wuWeb,
    body: JSON.stringify({ title: '网页订阅 1-已改', profileId: 0, sources: [{ id: partialId, version: 1, follow: true }] })
  });
  assert.equal(webEdit.status, 200);
  // Desktop can create 4th subscription cleanly
  const desk4th = await fetch(`${app.url}/api/subscriptions`, {
    method: 'POST',
    headers: wuDesk,
    body: JSON.stringify({ title: '桌面订阅 4', profileId: 0, sources: [{ id: partialId, version: 1, follow: true }] })
  });
  assert.equal(desk4th.status, 201);

  // 4. Strategy groups preview endpoint
  const pgPreview = await fetch(`${app.url}/api/proxy-groups/preview`, {
    method: 'POST',
    headers: wuWeb,
    body: JSON.stringify({ subscriptionId: subIds[0] })
  });
  assert.equal(pgPreview.status, 200);
  const pgJson = await pgPreview.json();
  assert.ok(Array.isArray(pgJson.groups) && pgJson.groups.length > 0, 'proxy groups preview should return groups');

  // 5. Playwright /app desktop (1280x820) flow
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.goto(`${app.url}/app`, { waitUntil: 'networkidle' });
  await page.evaluate(t => {
    localStorage.setItem('mcii-local-web-session', t);
    localStorage.removeItem('mcii:webClientNoticeDone');
  }, webUser.token);
  await page.reload({ waitUntil: 'networkidle' });
  // First-visit client reminder modal
  await page.locator('#app-modal').waitFor({ state: 'visible' });
  assert.match(await page.locator('#modal-title').textContent(), /建议使用桌面客户端/);
  await page.getByRole('button', { name: '继续使用网页版' }).click();
  await page.locator('#app-modal').waitFor({ state: 'hidden' });
  // Titlebar download button opens download modal
  await page.locator('#web-download-btn').click();
  await page.locator('#app-modal').waitFor({ state: 'visible' });
  assert.match(await page.locator('#modal-title').textContent(), /下载桌面客户端/);
  await page.getByRole('button', { name: '关闭', exact: true }).click();
  await page.locator('#app-modal').waitFor({ state: 'hidden' });
  // Open source details -> verify quality gate, no test button, and zero /nodes download on open
  const detailReqs = [];
  const onDetailReq = req => {
    const u = req.url();
    if (/\/api\/sources\/[^/]+\/(nodes|details)/.test(u)) detailReqs.push(u);
  };
  page.on('request', onDetailReq);
  await page.locator('.card-title').first().click();
  await page.locator('.web-quality-gate').first().waitFor({ state: 'visible' });
  page.off('request', onDetailReq);
  assert.equal(detailReqs.some(u => /\/nodes(\?|$)/.test(u)), false, 'openDetails must not download full /nodes');
  assert.equal(detailReqs.some(u => /\/details\?.*withNodes=1/.test(u)), true, 'openDetails must request details?withNodes=1');
  assert.equal(await page.locator('#details-test').isVisible(), false);
  await capture('web-app-desktop-dark');
  // Save from compose workbench -> new subscription card appears immediately in #subscriptions-list
  // Free one slot so webUser is at 2/3 (within the 3-subscription web limit; note desk4th was created too, so delete 2)
  const existingSubs = (await (await fetch(`${app.url}/api/subscriptions`, { headers: wuWeb })).json()).items;
  for (const s of existingSubs.slice(2)) {
    await fetch(`${app.url}/api/subscriptions/${s.id}`, { method: 'DELETE', headers: wuWeb });
  }
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('.card-title').first().click();
  await page.locator('#details-nodes .node-card .check-toggle-btn').first().click();
  await page.locator('#details-import').click();
  await page.locator('[data-tab="compose"]').click();
  await page.locator('#save-form input[name="title"]').fill('即时保存验证订阅');
  await page.locator('#save-form button[type="submit"]').click();
  await page.locator('#subscriptions-list .subscription-config h2', { hasText: '即时保存验证订阅' }).waitFor({ state: 'visible', timeout: 5000 });
  // Strategy groups tab (read-only, no test bolt button)
  await page.locator('[data-tab="proxy-groups"]').click();
  await page.locator('.proxy-group-card').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-group-test-btn]').count(), 0);
  // Publish tab shows desktop-only gate
  await page.locator('[data-tab="publish"]').click();
  await page.locator('#web-publish-gate').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#open-publish-modal').isVisible(), false);
  // Check zero native title tooltips & no horizontal overflow on desktop
  const desktopAudit = await page.evaluate(() => ({
    nativeTitles: document.querySelectorAll('[title]').length,
    overflow: document.documentElement.scrollWidth > window.innerWidth
  }));
  assert.equal(desktopAudit.nativeTitles, 0, 'no native title attributes on /app');
  assert.equal(desktopAudit.overflow, false, 'no horizontal overflow on desktop /app');

  // 6. Playwright /app mobile (390x844) flow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('[data-mobile-tab="discover"]').click();
  await page.locator('#discover').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#mobile-bottom-bar').isVisible(), true);
  assert.equal(await page.locator('#mobile-nav-toggle').isVisible(), true);
  const mobileAudit = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth
  }));
  assert.equal(mobileAudit.overflow, false, 'no horizontal overflow on mobile /app');
  await capture('web-app-mobile-dark');
  await page.locator('#mobile-nav-toggle').click();
  await page.locator('#main-sidebar.is-open').waitFor({ state: 'visible' });
  await capture('web-app-mobile-drawer-dark');
  await page.locator('#mobile-drawer-backdrop').click({ position: { x: 350, y: 200 } });

  // 7. Homepage must NOT expose /admin link; foreground admin session opens /admin seamlessly on mobile
  const portalHtml = await (await fetch(`${app.url}/`)).text();
  assert.equal(/href=["']\/admin["']/.test(portalHtml), false, 'portal homepage must not expose /admin link');
  assert.equal(await page.locator('#sidebar-admin-link').isVisible(), false, 'regular user must not see admin link');

  const admRes = await (await fetch(`${app.url}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword })
  })).json();
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.evaluate(t => {
    localStorage.setItem('mcii-local-web-session', t);
    localStorage.removeItem('mcii-admin-session');
    localStorage.setItem('mcii:webClientNoticeDone', '1');
  }, admRes.token);
  await page.goto(`${app.url}/app`, { waitUntil: 'networkidle' });
  await page.locator('#sidebar-admin-link').waitFor({ state: 'visible' });

  // Navigate directly to /admin using ONLY mcii-local-web-session (no mcii-admin-session!)
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${app.url}/admin`, { waitUntil: 'networkidle' });
  await page.locator('#admin-shell').waitFor({ state: 'visible' });
  const admMobileAudit = await page.evaluate(() => ({
    nativeTitles: document.querySelectorAll('[title]:not(iframe)').length,
    overflow: document.documentElement.scrollWidth > window.innerWidth
  }));
  assert.equal(admMobileAudit.nativeTitles, 0, 'no native title on mobile /admin');
  assert.equal(admMobileAudit.overflow, false, 'no page-level horizontal overflow on mobile /admin');
  await capture('admin-mobile-dark');
  await page.locator('#adm-collapse-btn').click();
  await page.locator('#adm-sidebar.is-mobile-open').waitFor({ state: 'visible' });
  await capture('admin-mobile-drawer-dark');
  await page.locator('#adm-drawer-backdrop').click({ position: { x: 350, y: 200 } });
});
