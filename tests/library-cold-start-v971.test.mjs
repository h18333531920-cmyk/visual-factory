// v971：冷启动首屏包（服务端 + 客户端行为测试）
// 覆盖：冷启主聚合按标头附带打包（候选源筛选/分批并行/固定字段/完整性/预算/签名安全）、
// 热启不带标头、manifestOnly 忽略标头；客户端 online 权限与 accessScope 核对后复用完整批次、
// 非法/缺失包与超时回退旧查询、翻页与字体卡不漏、签名不覆盖更新源/不写 localStorage、
// 权限隔离/切号、?vfCold=1 仅本次绕过缓存读写、?vfNoPack=1 关包对照、性能面板展示。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { handleLibraryBootstrap } from '../functions/api/library-bootstrap.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const accountAccessSource = readFileSync(new URL('../public/account-access.js', import.meta.url), 'utf8');
const uid = '12345678-1234-4123-9123-123456789123';
const ORIGIN = 'https://asset-gallery-test.visual-factory.pages.dev';
const SUPABASE_URL = 'https://owned-test.supabase.co';
const PREVIEW_SELECT = 'id,source_file_id,preview_path,preview_filename,preview_mime_type,preview_size_bytes,width,height,material_type,language,sort_order,created_at,updated_at';

function slice(startMarker, endMarker) {
  const start = app.indexOf(startMarker);
  assert.ok(start >= 0, '找不到 ' + startMarker);
  const end = app.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到 ' + endMarker);
  return app.slice(start, end);
}

function makeDashboardDb(accounts) {
  return {
    prepare(sql) {
      const bind = (...params) => ({
        first: async () => {
          if (sql.includes('FROM vf_accounts')) return accounts[params[0]] || null;
          if (sql.includes('FROM vf_access_config')) return { configured: true };
          if (sql.includes('vf_maintenance_sessions')) return null;
          return null;
        },
        run: async () => ({}),
        all: async () => ({ results: [] })
      });
      return { bind, first: async () => null };
    }
  };
}

const libraryAccount = {
  user_id: uid, email: 'user@example.invalid', display_name: 'User', product: 'diy',
  status: 'active', role: 'user', revision: 'rev1', features_json: '["library"]'
};

function makeEnv(account = libraryAccount) {
  return {
    VF_ACCESS_DB: makeDashboardDb({ [uid]: account }),
    SUPABASE_SERVICE_ROLE_KEY: 'FAKE_SERVICE_KEY',
    SUPABASE_URL
  };
}

function makeRequest({ cold = false, token = 'good-token', path = '/api/library-bootstrap', headers = {} } = {}) {
  const all = { ...headers };
  if (token) all.Authorization = 'Bearer ' + token;
  if (cold) all['X-VF-Cold-Start'] = '1';
  return new Request(ORIGIN + path, { method: 'GET', headers: all });
}

function makeSource(id, overrides = {}) {
  return {
    id,
    title: '项目 ' + id,
    country_id: null,
    activity_id: null,
    category_id: null,
    tags: ['vf:kind:gallery'],
    visibility: 'public',
    source_path: 'gallery/' + id + '/source.png',
    source_filename: id + '.png',
    source_mime_type: 'image/png',
    source_size_bytes: 1000,
    source_ext: 'png',
    uploaded_by: uid,
    owner_name: 'owner',
    owner_contact: 'contact',
    project_note: 'note',
    download_link: 'https://download.invalid/private',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

function makePreviewRow(id, sourceId, overrides = {}) {
  return {
    id,
    source_file_id: sourceId,
    preview_path: 'previews/' + id + '.jpg',
    preview_filename: id + '.jpg',
    preview_mime_type: 'image/jpeg',
    preview_size_bytes: 120000,
    width: 800,
    height: 800,
    material_type: '',
    language: '',
    sort_order: 10,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides
  };
}

function inIds(parsed) {
  const raw = parsed.searchParams.get('source_file_id') || '';
  const match = /^in\.\((.*)\)$/.exec(raw);
  return match ? match[1].split(',').filter(Boolean) : [];
}

function makeServer(opts = {}) {
  const sources = opts.sources || [];
  const previewRequests = [];
  const signRequests = [];
  const manifestRequests = [];
  const fetcher = async (url, init = {}) => {
    const parsed = new URL(String(url));
    const path = parsed.pathname;
    if (path === '/auth/v1/user') {
      const auth = new Headers(init.headers || {}).get('Authorization') || '';
      if (auth === 'Bearer bad-token') return Response.json({}, { status: 401 });
      return Response.json({ id: uid, email: 'user@example.invalid' });
    }
    if (path === '/rest/v1/vf_source_files') return Response.json(sources);
    if (path === '/rest/v1/vf_library_options') return Response.json(opts.options || []);
    if (path === '/rest/v1/vf_asset_favorites') return Response.json(opts.favorites || []);
    if (path === '/rest/v1/vf_material_catalog') return Response.json(opts.catalog || [{ id: 'cat-1', entries: [] }]);
    if (path === '/rest/v1/vf_asset_previews') {
      const select = parsed.searchParams.get('select') || '';
      if (select === 'id,source_file_id,updated_at') {
        manifestRequests.push({ parsed, select });
        return Response.json(opts.manifestRows || []);
      }
      const request = {
        parsed, url: parsed.href, ids: inIds(parsed), select,
        offset: Number(parsed.searchParams.get('offset') || 0),
        limit: Number(parsed.searchParams.get('limit') || 0),
        order: parsed.searchParams.get('order') || ''
      };
      previewRequests.push(request);
      if (typeof opts.previewFetcher === 'function') return opts.previewFetcher(request);
      return Response.json([]);
    }
    if (path === '/storage/v1/object/sign/vf-library') {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      signRequests.push({ parsed, body, init });
      if (typeof opts.signFetcher === 'function') return opts.signFetcher(body, parsed, init);
      return Response.json((body && body.paths || []).map(p => ({
        path: p,
        signedURL: '/object/sign/vf-library/' + p.split('/').map(encodeURIComponent).join('/') + '?token=fixture'
      })));
    }
    throw new Error('unexpected upstream ' + parsed.href);
  };
  return { fetcher, previewRequests, signRequests, manifestRequests };
}

// ── 服务端：标头、候选、完整性、签名安全、超时 ─────────────────────────────────

test('v971 服务端：无冷启标头不附带包（不查预览不签名）；manifestOnly 同样忽略标头；响应 no-store', async () => {
  const sources = [
    makeSource('g1', { tags: ['vf:kind:gallery'] }),
    makeSource('t1', { tags: ['vf:kind:template'], source_path: 'templates/t1.json', source_ext: 'json' }),
    makeSource('c1', { tags: ['vf:kind:source'], source_path: 'cases/c1.png' })
  ];
  const hot = makeServer({ sources });
  const hotRes = await handleLibraryBootstrap(makeRequest(), makeEnv(), hot.fetcher);
  assert.equal(hotRes.status, 200);
  assert.equal(hotRes.headers.get('Cache-Control'), 'no-store');
  const hotData = await hotRes.json();
  assert.equal(hotData.version, 967);
  assert.equal(hotData.firstPaint, undefined, '无冷启标头不返回首屏包');
  assert.equal(hotData.timing.packMs, undefined);
  assert.equal(hot.previewRequests.length, 0, '热启不查询预览');
  assert.equal(hot.signRequests.length, 0, '热启不调用签名');

  const manifest = makeServer({ sources, manifestRows: [] });
  const manifestRes = await handleLibraryBootstrap(makeRequest({ cold: true, path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(), manifest.fetcher);
  assert.equal(manifestRes.status, 200);
  const manifestData = await manifestRes.json();
  assert.equal(manifestData.firstPaint, undefined, 'manifestOnly 不附带首屏包');
  assert.equal(manifest.previewRequests.length, 0, 'manifestOnly 不查询打包预览');
  assert.equal(manifest.signRequests.length, 0, 'manifestOnly 不签名');
  assert.equal(manifest.manifestRequests.length, 1);

  const cold = makeServer({ sources });
  const coldRes = await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), cold.fetcher);
  assert.equal(coldRes.status, 200);
  assert.equal(coldRes.headers.get('Cache-Control'), 'no-store');
  const coldData = await coldRes.json();
  assert.deepEqual(coldData.firstPaint.sourceIds, ['g1', 't1'], '只覆盖非案例的模板/图库标记源');
  assert.equal(cold.previewRequests.length, 1);
  assert.ok(Number.isFinite(coldData.timing.packMs));
});

test('v971 服务端：最多 300 个标记源、稳定顺序分批并行、固定 previewSelectFields 字段（拒绝额外字段）', async () => {
  const sources = [];
  // 320 个候选标记源（gallery/template），穿插案例与无标记源，验证只选前 300 个非案例标记源
  for (let i = 0; i < 320; i += 1) {
    if (i % 50 === 10) sources.push(makeSource('case-' + i, { tags: ['vf:kind:source'] }));
    if (i % 50 === 20) sources.push(makeSource('plain-' + i, { tags: [] }));
    sources.push(makeSource('src-' + i, { tags: [i % 2 ? 'vf:kind:template' : 'vf:kind:gallery'] }));
  }
  const expectedCandidates = sources
    .filter(s => (s.tags.includes('vf:kind:gallery') || s.tags.includes('vf:kind:template')) && !s.tags.includes('vf:kind:source'))
    .map(s => s.id)
    .slice(0, 300);
  let releaseBatches;
  const batchesGate = new Promise(resolve => { releaseBatches = resolve; });
  let started = 0;
  const startedIds = [];
  const server = makeServer({
    sources,
    previewFetcher: async request => {
      started += 1;
      startedIds.push(request.ids.slice());
      if (started === 3) releaseBatches();
      await Promise.race([batchesGate, new Promise((_, reject) => setTimeout(() => reject(new Error('分批没有并行发出')), 800))]);
      const firstId = request.ids[0];
      return Response.json([makePreviewRow('pv-' + firstId, firstId, { extra: 'must-not-return' })]);
    }
  });
  const response = await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), server.fetcher);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(server.previewRequests.length, 3, '300 个源按稳定顺序分成 3 批并行');
  assert.equal(startedIds.length, 3);
  const allRequestedIds = startedIds.flat();
  assert.equal(allRequestedIds.length, 300, '最多取 300 个源');
  assert.deepEqual(allRequestedIds, expectedCandidates, '按本次授权源清单顺序稳定选出 300 个，跳过案例与无标记源');
  assert.ok(!allRequestedIds.some(id => id.startsWith('case-') || id.startsWith('plain-')));
  for (const request of server.previewRequests) {
    assert.equal(request.select, PREVIEW_SELECT, '固定字段与前端 previewSelectFields 一致');
    assert.equal(request.order, 'sort_order.asc,id.asc');
    assert.equal(request.limit, 1000);
    assert.equal(request.offset, 0);
    assert.ok(request.ids.length <= 100);
  }
  assert.equal(data.firstPaint.sourceIds.length, 300);
  assert.equal(data.firstPaint.rows.length, 3);
  for (const row of data.firstPaint.rows) {
    assert.deepEqual(Object.keys(row).sort(), PREVIEW_SELECT.split(',').sort(), '只透出固定字段，不带额外列');
    assert.equal(row.extra, undefined);
  }
});

test('v971 服务端：批次失败/截断整批不返回，成功空批次保留 sourceIds（不能误当空）', async () => {
  const sources = [];
  for (let i = 0; i < 250; i += 1) sources.push(makeSource('s-' + i, { tags: ['vf:kind:gallery'] }));
  const batch1 = sources.slice(0, 100).map(s => s.id);
  const batch2 = sources.slice(100, 200).map(s => s.id);
  const batch3 = sources.slice(200, 250).map(s => s.id);
  const server = makeServer({
    sources,
    previewFetcher: async request => {
      if (request.ids[0] === batch1[0]) return Response.json({ message: 'boom' }, { status: 500 });
      if (request.ids[0] === batch2[0]) return Response.json([makePreviewRow('pv-b2', batch2[0])]);
      if (request.ids[0] === batch3[0]) return Response.json([]); // 成功空批次：完整覆盖，只是没有预览
      throw new Error('unexpected batch');
    }
  });
  const response = await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), server.fetcher);
  assert.equal(response.status, 200, '单批失败不影响主聚合');
  const data = await response.json();
  const coveredIds = data.firstPaint.sourceIds.map(String);
  assert.equal(coveredIds.length, 150, '失败批次整批不返回，空成功批次仍覆盖');
  assert.ok(coveredIds.every(id => !batch1.includes(id)), '失败批次不能出现在 sourceIds 中');
  assert.ok(batch2.concat(batch3).every(id => coveredIds.includes(id)));
  assert.deepEqual(data.firstPaint.rows.map(r => r.id), ['pv-b2'], '失败批次不返回半截行，空成功批次不伪造行');
});

test('v971 服务端：预览分页拉全（1000+2 两页完整）；满页到上限视为截断整批丢弃', async () => {
  const pageRows = [];
  const sources = [makeSource('g1', { tags: ['vf:kind:gallery'] }), makeSource('g2', { tags: ['vf:kind:gallery'] })];
  for (let i = 0; i < 1000; i += 1) pageRows.push(makePreviewRow('p-' + i, 'g1', { sort_order: i }));
  const secondPage = [makePreviewRow('p-1000', 'g1', { sort_order: 1000 }), makePreviewRow('p-1001', 'g2', { sort_order: 1 })];
  const complete = makeServer({
    sources,
    previewFetcher: async request => {
      if (request.offset === 0) return Response.json(pageRows);
      if (request.offset === 1000) return Response.json(secondPage);
      return Response.json([]);
    }
  });
  const completeData = await (await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), complete.fetcher)).json();
  assert.equal(complete.previewRequests.length, 2, '满 1000 行后继续翻页，短页结束');
  assert.deepEqual(complete.previewRequests.map(r => r.offset), [0, 1000]);
  assert.equal(completeData.firstPaint.rows.length, 1002);
  assert.equal(completeData.firstPaint.sourceIds.length, 2);

  // 三批中第一批始终满页 → 达到 5 页上限仍满页，判定截断并整批丢弃
  const truncatedSources = [];
  for (let i = 0; i < 300; i += 1) truncatedSources.push(makeSource('t-' + i, { tags: ['vf:kind:gallery'] }));
  const truncatedBatch1 = truncatedSources.slice(0, 100).map(s => s.id);
  const truncated = makeServer({
    sources: truncatedSources,
    previewFetcher: async request => {
      if (request.ids[0] === truncatedBatch1[0]) {
        return Response.json(Array.from({ length: 1000 }, (_, i) => makePreviewRow('tp-' + request.offset + '-' + i, request.ids[0], { sort_order: i })));
      }
      return Response.json([]);
    }
  });
  const truncatedData = await (await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), truncated.fetcher)).json();
  const batch1Requests = truncated.previewRequests.filter(r => r.ids[0] === truncatedBatch1[0]);
  assert.equal(batch1Requests.length, 5, '最多 5 页');
  assert.deepEqual(batch1Requests.map(r => r.offset), [0, 1000, 2000, 3000, 4000]);
  assert.equal(truncatedData.firstPaint.sourceIds.length, 200, '截断批次整批不返回，其余完整批次保留');
  assert.ok(!truncatedData.firstPaint.sourceIds.some(id => truncatedBatch1.includes(id)));
});

test('v971 服务端：签名路径安全（优先 _thumb/poster、fallback 小型预览、不等于任意源文件、拒绝外链/编码越界）且 URL 严格匹配', async () => {
  const sources = [
    makeSource('s-main', {
      tags: ['vf:kind:gallery', 'vf:has-preview-thumbs:v1'],
      source_path: 'gallery/main/raw.psd', source_ext: 'psd'
    }),
    makeSource('s-thumb', {
      tags: ['vf:kind:gallery'],
      source_path: 'gallery/campaign/hero.png', source_ext: 'png'
    }),
    makeSource('s-small', {
      tags: ['vf:kind:template'],
      source_path: 'templates/json/t.json', source_ext: 'json', source_filename: 't.json', source_mime_type: 'application/json'
    }),
    makeSource('s-big', {
      tags: ['vf:kind:template'],
      source_path: 'templates/big/t.json', source_ext: 'json', source_filename: 't.json', source_mime_type: 'application/json'
    }),
    makeSource('s-gif-eq', {
      tags: ['vf:kind:gallery'],
      source_path: 'gallery/gif/anim.gif', source_ext: 'gif', source_filename: 'anim.gif', source_mime_type: 'image/gif'
    }),
    makeSource('s-gif-poster', {
      tags: ['vf:kind:gallery', 'vf:gif-video:v1:pv-gif-p'],
      source_path: 'gallery/gifp/src.gif', source_ext: 'gif', source_filename: 'src.gif', source_mime_type: 'image/gif'
    }),
    makeSource('s-bookmark', {
      tags: ['vf:kind:template', '模板书签'],
      source_path: 'bookmarks/secret/snapshot.json', source_ext: 'json', source_filename: 'snapshot.json'
    }),
    makeSource('s-enc', {
      tags: ['vf:kind:template'],
      source_path: 'templates/enc/t.json', source_ext: 'json', source_filename: 't.json'
    }),
    makeSource('s-eq-source', {
      tags: ['vf:kind:gallery'],
      source_path: 'gallery/eq/source.png', source_ext: 'psd', source_filename: 'raw.psd'
    }),
    makeSource('s-cap', {
      tags: ['vf:kind:gallery', 'vf:has-preview-thumbs:v1'],
      source_path: 'gallery/cap/raw.psd', source_ext: 'psd', source_filename: 'raw.psd'
    }),
    makeSource('s-case', { tags: ['vf:kind:source'], source_path: 'cases/case.png' })
  ];
  const rowsBySource = {
    's-main': [makePreviewRow('pv-main', 's-main', { preview_path: 'gallery/main/small.jpg', preview_size_bytes: 90000, sort_order: 1 })],
    's-thumb': [makePreviewRow('pv-hero', 's-thumb', { preview_path: 'gallery/campaign/hero.png', preview_size_bytes: 90000, sort_order: 1 })],
    's-small': [makePreviewRow('pv-small', 's-small', { preview_path: 'templates/json/preview.png', preview_size_bytes: 300000, sort_order: 1 })],
    's-big': [makePreviewRow('pv-big', 's-big', { preview_path: 'templates/big/original.png', preview_size_bytes: 8 * 1024 * 1024, sort_order: 1 })],
    's-gif-eq': [makePreviewRow('pv-gif-eq', 's-gif-eq', {
      preview_path: 'gallery/gif/anim.gif', preview_size_bytes: 100000, preview_mime_type: 'image/gif', preview_filename: 'anim.gif', sort_order: 1
    })],
    's-gif-poster': [makePreviewRow('pv-gif-p', 's-gif-poster', {
      preview_path: 'gallery/gifp/anim.gif', preview_size_bytes: 8 * 1024 * 1024, preview_mime_type: 'image/gif', preview_filename: 'anim.gif', sort_order: 1
    })],
    's-bookmark': [makePreviewRow('pv-bm', 's-bookmark', { preview_path: 'bookmarks/secret/cover.png', preview_size_bytes: 1000, sort_order: 1 })],
    's-enc': [
      makePreviewRow('pv-enc-eq', 's-enc', { preview_path: 'templates/enc/t.json', preview_size_bytes: 1000, sort_order: 1 }),
      makePreviewRow('pv-enc1', 's-enc', { preview_path: 'templates/enc/%2e%2e/evil.jpg', preview_size_bytes: 1000, sort_order: 2 }),
      makePreviewRow('pv-enc2', 's-enc', { preview_path: 'templates/enc/a/%252e%252e/b.jpg', preview_size_bytes: 1000, sort_order: 3 }),
      makePreviewRow('pv-enc3', 's-enc', { preview_path: 'https://evil.example/x.jpg', preview_size_bytes: 1000, sort_order: 4 }),
      makePreviewRow('pv-enc4', 's-enc', { preview_path: '//evil.example/x.jpg', preview_size_bytes: 1000, sort_order: 5 }),
      makePreviewRow('pv-enc5', 's-enc', { preview_path: '../secret.jpg', preview_size_bytes: 1000, sort_order: 6 }),
      makePreviewRow('pv-enc6', 's-enc', { preview_path: 'templates/enc/safe-small.png', preview_size_bytes: 1000, sort_order: 7 })
    ],
    's-eq-source': [makePreviewRow('pv-eq', 's-eq-source', { preview_path: 'gallery/eq/source.png', preview_size_bytes: 1000, sort_order: 1 })],
    's-cap': Array.from({ length: 60 }, (_, i) => makePreviewRow('pv-cap-' + i, 's-cap', {
      preview_path: 'gallery/cap/p-' + i + '.jpg', preview_size_bytes: 50000, sort_order: i
    })),
    's-case': [makePreviewRow('pv-case', 's-case', { preview_path: 'cases/case.png', preview_size_bytes: 1000, sort_order: 1 })]
  };
  let signBody = null;
  const server = makeServer({
    sources,
    previewFetcher: async request => Response.json(request.ids.flatMap(id => rowsBySource[id] || [])),
    signFetcher: async body => {
      signBody = body;
      const paths = body.paths;
      return Response.json(paths.map((path, index) => {
        const encoded = path.split('/').map(encodeURIComponent).join('/');
        if (index === 0) return { path, signedURL: 'https://evil.example/storage/v1/object/sign/vf-library/' + encoded + '?token=x' };
        if (index === 1) return { path, signedURL: 'http://owned-test.supabase.co/storage/v1/object/sign/vf-library/' + encoded + '?token=x' };
        if (index === 2) return { path, signedURL: '/object/sign/vf-library/' + encodeURIComponent('other/path.jpg') + '?token=x' };
        if (index === 3) return { path, signedURL: '/object/sign/vf-projects/' + encoded + '?token=x' };
        if (index === 4) return { path, error: 'denied' };
        return { path, signedURL: '/object/sign/vf-library/' + encoded + '?token=ok' + index };
      }));
    }
  });
  // 客户端传入任意 path/ID 参数必须被忽略
  const response = await handleLibraryBootstrap(
    makeRequest({ cold: true, path: '/api/library-bootstrap?path=/rest/v1/vf_profiles&signPath=evil.jpg&id=s-case' }),
    makeEnv(), server.fetcher
  );
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(server.signRequests.length, 1, '批量签名只调用一次');
  assert.ok(signBody);
  assert.equal(signBody.expiresIn, 3600, '沿用现有 1h 时效');
  assert.ok(signBody.paths.length <= 48 && signBody.paths.length > 0, '签名最多 48 条');
  assert.equal(signBody.paths.length, 48, '超过 48 条时截断');
  const paths = signBody.paths;
  const forbidden = [
    'gallery/campaign/hero.png', 'templates/big/original.png',
    'gallery/if/anim.gif', 'gallery/gif/anim.gif', 'bookmarks/secret/cover.png',
    'templates/json/t.json', 'templates/enc/t.json', 'gallery/eq/source.png',
    'templates/enc/%2e%2e/evil.jpg', 'templates/enc/a/%252e%252e/b.jpg',
    'templates/enc/safe-small.png' === 'never' ? 'x' : 'cases/case.png'
  ];
  for (const path of forbidden) assert.ok(!paths.includes(path), '不应签：' + path);
  assert.ok(paths.includes('gallery/main/_thumb-pv-main.jpg'), '优先已有 preview _thumb');
  assert.ok(paths.includes('gallery/campaign/_thumb.jpg'), '优先已有源 _thumb');
  assert.ok(paths.includes('templates/json/preview.png'), '无缩略图时 fallback 仅小型预览');
  assert.ok(paths.includes('gallery/gifp/_poster-pv-gif-p.jpg'), 'GIF 优先 poster');
  assert.ok(paths.includes('templates/enc/safe-small.png'), '安全的小型显示预览仍可签');
  for (const path of paths) {
    assert.ok(!path.startsWith('/') && !path.includes('\\') && !path.includes('..'));
    assert.ok(!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path), '不能是外链/绝对 URL');
    assert.ok(!/\.json$/i.test(path), '不签模板 JSON');
  }
  // 返回的签名 URL 严格限制在配置的 HTTPS origin + vf-library /storage/v1/object/sign/ 且对应请求路径
  const signed = data.firstPaint.signedUrls;
  for (const [path, url] of Object.entries(signed)) {
    assert.ok(paths.includes(path));
    const parsed = new URL(url);
    assert.equal(parsed.protocol, 'https:');
    assert.equal(parsed.origin, SUPABASE_URL);
    assert.ok(parsed.pathname.startsWith('/storage/v1/object/sign/vf-library/'));
    assert.equal(decodeURIComponent(parsed.pathname.slice('/storage/v1/object/sign/vf-library/'.length)), path);
  }
  assert.ok(!Object.values(signed).some(url => url.includes('evil.example')), '恶意 origin 被拒绝');
  assert.ok(!Object.values(signed).some(url => url.startsWith('http://')), '非 HTTPS 被拒绝');
  assert.ok(!('other/path.jpg' in signed), '签名 URL 必须对应具体请求路径');
  assert.equal(data.firstPaint.signFailed, true, '有未成功签名/被拒绝项时标记签名回退');
});

test('v971 服务端：超时预算 1.2s 不拖垮主请求 —— 慢预览保留已得预览；慢签名保留预览并回退签名', async () => {
  const sources = [makeSource('g1', { tags: ['vf:kind:gallery'] })];
  const slowPreview = makeServer({
    sources,
    previewFetcher: () => new Promise(() => {}) // 永不返回
  });
  let began = Date.now();
  const previewResponse = await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), slowPreview.fetcher);
  let elapsed = Date.now() - began;
  assert.equal(previewResponse.status, 200);
  const previewData = await previewResponse.json();
  assert.ok(elapsed < 2500, '慢预览受 1.2s 预算约束，不拖垮主请求：' + elapsed + 'ms');
  assert.equal(previewData.firstPaint, null);
  assert.equal(slowPreview.signRequests.length, 0);
  assert.ok(Number.isFinite(previewData.timing.packMs));

  const slowSign = makeServer({
    sources,
    previewFetcher: async () => Response.json([makePreviewRow('pv-g1', 'g1', { preview_path: 'previews/g1.jpg', preview_size_bytes: 1000 })]),
    signFetcher: () => new Promise(() => {})
  });
  began = Date.now();
  const signResponse = await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), slowSign.fetcher);
  elapsed = Date.now() - began;
  assert.equal(signResponse.status, 200);
  const signData = await signResponse.json();
  assert.ok(elapsed < 2500, '慢签名受预算约束：' + elapsed + 'ms');
  assert.ok(signData.firstPaint, '超时保留已得到的预览');
  assert.equal(signData.firstPaint.rows.length, 1);
  assert.deepEqual(signData.firstPaint.signedUrls, {}, '签名超时不返回半截 URL，客户端正常签名回退');
  assert.equal(signData.firstPaint.signFailed, true);
  assert.ok(Number.isFinite(signData.timing.packMs));
});

// ── 客户端 harness（真实 app.js 聚合/打包/预览加载片段）────────────────────────

const AGGREGATE_BLOCK = slice('  // ── v967：首屏只读聚合接口', '  async function loadLibraryData() {');
const PREVIEWS_BLOCK = slice('  async function loadLibraryPreviews(options) {', '  // v935：物料行的排序口径');
const CACHE_BLOCK = slice('  // ── v967：本地持久化缓存', '  // ── v967：首屏只读聚合接口');
const SIGNED_CACHE_BLOCK = slice('  // 签名地址跨刷新复用：', '  async function signLibraryPreviewUrls(paths) {');
const PERF_BLOCK = slice('  // ── v967：性能监测（仅 ?vfPerf=1 时启用）', '  const els = {};');

function makeKeyStorage(initialKeys) {
  const map = new Map();
  (initialKeys || []).forEach(key => map.set(key, '{"version":967,"fixture":"should-not-read"}'));
  const calls = { getItem: [], setItem: [], removeItem: [], key: [] };
  const storage = {
    getItem(key) {
      calls.getItem.push(key);
      if (String(key).indexOf('vf:library-cache:') === 0) throw new Error('冷启提示不得读取缓存内容');
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) { calls.setItem.push([key, String(value)]); map.set(key, String(value)); },
    removeItem(key) { calls.removeItem.push(key); map.delete(key); },
    key(index) { calls.key.push(index); return Array.from(map.keys())[index] ?? null; },
    get length() { return map.size; },
    _map: map,
    _calls: calls
  };
  return storage;
}

function makeClientHarness(options = {}) {
  const opts = options || {};
  const flags = Object.assign({ cold: false, noPack: false, baseline: false, legacy: false }, opts.flags || {});
  const sessionUser = opts.sessionUser === undefined ? 'user-a' : opts.sessionUser;
  const state = Object.assign({
    localPreview: false,
    emergencyMode: false,
    session: { user: { id: sessionUser }, access_token: 'token-a', expires_at: Math.floor(Date.now() / 1000) + 3600 },
    librarySources: [],
    libraryOptions: [],
    libraryFavorites: new Set(),
    libraryFilters: { country: 'all', activity: 'all', category: 'all' },
    libraryPreviews: [],
    libraryItems: [],
    libraryPreviewUrls: {},
    libraryPreviewUrlSignedAt: {}
  }, opts.state || {});
  if (opts.sources) state.librarySources = opts.sources;
  let snapshot = opts.snapshot === undefined
    ? { userId: sessionUser, status: 'active', environment: 'test', revision: 'rev1', role: 'user', features: ['library'], maintenance: false }
    : opts.snapshot;
  const token = opts.token || 'token-a';
  const localStorage = opts.localStorage || makeKeyStorage(opts.storageKeys || []);
  const sessionStorage = opts.sessionStorage || makeKeyStorage([]);
  const location = {
    hostname: opts.hostname || 'asset-gallery-test.visual-factory.pages.dev',
    search: opts.search || '',
    hash: '#library'
  };
  const perf = { packUpdates: [], packReuse: { previews: 0, signatures: 0 }, counts: {}, backend: {} };
  const fetchCalls = [];
  const payload = opts.payload || {
    version: 967,
    accessScope: {
      userId: sessionUser, environment: 'test', revision: 'rev1', role: 'user',
      features: ['library'], maintenance: false, status: 'active'
    },
    sources: [],
    options: [],
    favorites: [],
    catalog: [{ id: 'cat-1', entries: [] }],
    catalogFailed: false,
    timing: { authMs: 1, dataMs: 2 }
  };
  const previewPages = opts.previewPages || (() => ({ data: [], error: null }));
  const queries = [];
  function makeBuilder() {
    const builder = {
      _ids: [], _from: 0, _to: 0,
      select() { return this; },
      in(_field, values) { this._ids = Array.from(values); return this; },
      order() { return this; },
      range(from, to) { this._from = from; this._to = to; return this; },
      then(resolve, reject) {
        const snapshotQuery = { ids: this._ids.slice(), from: this._from, to: this._to };
        queries.push(snapshotQuery);
        Promise.resolve()
          .then(() => previewPages(snapshotQuery))
          .then(result => {
            const value = result && result.data !== undefined ? result : { data: result || [], error: null };
            resolve(value);
          }, reject);
      }
    };
    return builder;
  }
  const window = {
    VF_CONFIG: { supabaseUrl: opts.supabaseUrl || SUPABASE_URL },
    VFAccountAccess: {
      enabled: true,
      getToken: () => token,
      headers: () => ({ Authorization: 'Bearer ' + token }),
      snapshot: () => snapshot
    },
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
      if (opts.fetchImpl) return opts.fetchImpl(url, init);
      return { ok: true, status: 200, json: async () => structuredClone(payload) };
    },
    addEventListener: () => {}
  };
  const ctx = {
    state,
    window,
    document: { getElementById: () => null },
    localStorage,
    sessionStorage,
    location,
    config: { supabaseUrl: opts.supabaseUrl || SUPABASE_URL },
    LIBRARY_LOCAL_CACHE_PREFIX: 'vf:library-cache:v967:',
    chunkArray: (items, size) => {
      const out = [];
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
      return out;
    },
    SUPABASE_IN_BATCH_SIZE: 200,
    LIBRARY_PREVIEW_PAGE_SIZE: 1000,
    previewAwareQuery: async run => run(true),
    previewSelectFields: () => PREVIEW_SELECT,
    translateCaseSchemaError: error => error,
    visibleLibraryTags: source => (source && Array.isArray(source.tags) ? source.tags.filter(t => !String(t).startsWith('vf:')) : []),
    IMAGE_EXTENSIONS: ['jpg', 'jpeg', 'png', 'webp'],
    fileExt: name => String(name || '').split('.').pop().toLowerCase(),
    sortLibraryPreviewsBySourceOrder: rows => rows.slice(),
    librarySessionUserId: () => String((state.session && state.session.user && state.session.user.id) || ''),
    libraryLegacyModeActive: () => flags.legacy === true,
    libraryPerfLegacyMode: () => flags.legacy === true,
    libraryPerfBaselineMode: () => flags.baseline === true,
    libraryPerfColdMode: () => flags.cold === true,
    libraryPerfNoPackMode: () => flags.noPack === true,
    libraryPerfCount: (key, delta) => { perf.counts[key] = (perf.counts[key] || 0) + (delta === undefined ? 1 : delta); },
    libraryPerfBackend: (field, ms) => { perf.backend[field] = ms; },
    libraryPerfPackUpdate: info => perf.packUpdates.push({ ...info }),
    libraryPerfPackReuse: (kind, amount) => { perf.packReuse[kind] = (perf.packReuse[kind] || 0) + Number(amount || 0); },
    ensureCaseActivityOptions: async () => false,
    loadLibraryOptions: async () => {},
    loadLibraryFavorites: async () => {},
    loadLibrarySources: async () => {},
    refreshMaterialCatalogForCases: async () => {},
    applyMaterialCatalogBootstrapRow: () => {},
    AbortSignal,
    Date,
    JSON,
    URL,
    URLSearchParams,
    console,
    ...(opts.extraCtx || {})
  };
  ctx.state.supabase = {
    from: () => makeBuilder()
  };
  const code = [
    'let libraryLoadGeneration = ' + (opts.generation || 1) + ';',
    AGGREGATE_BLOCK,
    PREVIEWS_BLOCK,
    `;({
      loadLibraryBootstrapLists, loadLibraryBootstrapAggregate, loadLibraryPreviewManifest,
      libraryFirstPaintPackEligible, libraryAdoptFirstPaintPack, libraryActiveFirstPaintPackForCurrentLoad,
      libraryApplyFirstPaintPackSignedUrls, clearLibraryFirstPaintPack, loadLibraryPreviews,
      libraryPackSignablePathForRow, libraryPackSignedUrlForPath,
      getGeneration: () => libraryLoadGeneration,
      setGeneration: value => { libraryLoadGeneration = value; }
    })`
  ].join('\n');
  const api = vm.runInNewContext(code, ctx);
  return {
    api, state, window, flags, perf, queries, fetchCalls, localStorage, sessionStorage,
    getSnapshot: () => snapshot,
    setSnapshot: value => { snapshot = value; },
    setUser: id => {
      state.session = id ? { user: { id }, access_token: 'token-' + id, expires_at: Math.floor(Date.now() / 1000) + 3600 } : null;
      snapshot = snapshot ? Object.assign({}, snapshot, { userId: id }) : null;
    }
  };
}

function makeAccessScope(overrides) {
  return Object.assign({
    userId: 'user-a', environment: 'test', revision: 'rev1', role: 'user',
    features: ['library'], maintenance: false, status: 'active'
  }, overrides || {});
}

function validSignedUrl(path) {
  return SUPABASE_URL + '/storage/v1/object/sign/vf-library/' + path.split('/').map(encodeURIComponent).join('/') + '?token=fixture';
}

// ── 客户端：冷启标头判定 & early fetch 尊重开关 ───────────────────────────────

test('v971 客户端：冷启判定只看 localStorage key 提示（不读缓存内容）；热启/关闭包/不确定时不带标头；无预取也带', async () => {
  const cold = makeClientHarness({ storageKeys: [] });
  assert.equal(cold.api.libraryFirstPaintPackEligible(), true);
  const coldResult = await cold.api.loadLibraryBootstrapLists(() => true);
  assert.equal(coldResult.aggregated, true);
  assert.equal(cold.fetchCalls.length, 1, '无预取时正常主聚合');
  assert.equal(cold.fetchCalls[0].init.headers['X-VF-Cold-Start'], '1', '冷启主请求带标头');
  assert.equal(cold.localStorage._calls.getItem.filter(k => String(k).startsWith('vf:library-cache')).length, 0, '鉴权前不读取缓存内容');

  const hot = makeClientHarness({ storageKeys: ['vf:library-cache:v967:test|user-a|user|rev1|library,static|100|m0'] });
  assert.equal(hot.api.libraryFirstPaintPackEligible(), false);
  await hot.api.loadLibraryBootstrapLists(() => true);
  assert.equal(hot.fetchCalls[0].init.headers['X-VF-Cold-Start'], undefined, '热启不带标头');
  assert.equal(hot.localStorage._calls.getItem.filter(k => String(k).startsWith('vf:library-cache')).length, 0, '只用 key 判断，不读内容');

  const otherEnv = makeClientHarness({ storageKeys: ['vf:library-cache:v967:production|user-a|user|rev1|library|100|m0'] });
  assert.equal(otherEnv.api.libraryFirstPaintPackEligible(), true, '不同环境缓存 key 不影响当前环境冷启判断');

  const forcedCold = makeClientHarness({ flags: { cold: true }, storageKeys: ['vf:library-cache:v967:test|user-a|user|rev1|library|100|m0'] });
  assert.equal(forcedCold.api.libraryFirstPaintPackEligible(), true, '?vfCold=1 强制按冷启测量');
  await forcedCold.api.loadLibraryBootstrapLists(() => true);
  assert.equal(forcedCold.fetchCalls[0].init.headers['X-VF-Cold-Start'], '1');

  const noPack = makeClientHarness({ flags: { cold: true, noPack: true }, storageKeys: [] });
  assert.equal(noPack.api.libraryFirstPaintPackEligible(), false, '?vfNoPack=1 关闭包（即使冷启）');
  await noPack.api.loadLibraryBootstrapLists(() => true);
  assert.equal(noPack.fetchCalls[0].init.headers['X-VF-Cold-Start'], undefined);

  const baseline = makeClientHarness({ flags: { baseline: true }, storageKeys: [] });
  assert.equal(baseline.api.libraryFirstPaintPackEligible(), false, '旧对照模式不启用新包');

  const uncertain = makeClientHarness({ localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } });
  assert.equal(uncertain.api.libraryFirstPaintPackEligible(), false, '判断不准跳过加速，不带标头');

  // manifestOnly 请求不携带冷启标头
  const manifest = makeClientHarness({ storageKeys: [] });
  await manifest.api.loadLibraryPreviewManifest(() => true);
  assert.equal(manifest.fetchCalls[0].url, '/api/library-bootstrap?manifestOnly=1');
  assert.equal(manifest.fetchCalls[0].init.headers['X-VF-Cold-Start'], undefined);
});

function accessClient(options = {}) {
  const keys = new Map([['vf_access_token', options.token || 'one']]);
  (options.cacheKeys || []).forEach((key, index) => keys.set(key, 'cache-content-' + index));
  const getItemCalls = [];
  const storage = {
    get length() { return keys.size; },
    key(index) { return Array.from(keys.keys())[index] ?? null; },
    getItem(key) {
      getItemCalls.push(key);
      if (options.throwOnCacheRead && String(key).startsWith('vf:library-cache:')) throw new Error('不得在鉴权前读取缓存内容');
      return keys.has(key) ? keys.get(key) : null;
    },
    setItem(key, value) { keys.set(key, value); },
    removeItem(key) { keys.delete(key); }
  };
  const seen = [];
  const lists = [];
  const accessCalls = [];
  const window = {
    addEventListener: () => {},
    fetch: async (url, init) => {
      if (url === '/api/library-bootstrap') {
        lists.push(init);
        return Response.json({ version: 967 }, { status: 200 });
      }
      assert.equal(url, '/api/account-access');
      accessCalls.push(init);
      return Response.json({ userId: uid, status: 'active', maintenance: false }, { status: 200 });
    }
  };
  vm.runInNewContext(accountAccessSource, {
    window,
    document: { addEventListener: () => {} },
    setInterval: () => 0,
    sessionStorage: makeKeyStorage([]),
    localStorage: options.omittedKeyApi ? { getItem: () => 'one', setItem: () => {}, removeItem: () => {} } : storage,
    AbortSignal,
    URLSearchParams,
    location: {
      hostname: 'asset-gallery-test.visual-factory.pages.dev',
      hash: options.hash === undefined ? '#library' : options.hash,
      search: options.search || ''
    }
  });
  return { access: window.VFAccountAccess, lists, accessCalls, getItemCalls };
}

test('v971 早取路径（account-access）：冷启带标头；有缓存 key/热启不带；vfCold 强制、vfNoPack 关闭；只读 key 不读内容', () => {
  const cold = accessClient({ throwOnCacheRead: true });
  assert.equal(cold.lists.length, 1);
  assert.equal(cold.lists[0].headers['X-VF-Cold-Start'], '1', '无本库缓存 key → 冷启带标头');
  assert.equal(cold.getItemCalls.filter(k => String(k).startsWith('vf:library-cache')).length, 0, '不读缓存内容');
  assert.equal(cold.accessCalls[0].headers['X-VF-Cold-Start'], undefined, '账号权限接口不带该标头');

  const hot = accessClient({ cacheKeys: ['vf:library-cache:v967:test|user-a|user|rev1|library|100|m0'], throwOnCacheRead: true });
  assert.equal(hot.lists.length, 1);
  assert.equal(hot.lists[0].headers['X-VF-Cold-Start'], undefined, '已有本库缓存 key → 热启不带标头');
  assert.equal(hot.getItemCalls.filter(k => String(k).startsWith('vf:library-cache')).length, 0);

  const otherEnv = accessClient({ cacheKeys: ['vf:library-cache:v967:production|user-a|user|rev1|library|100|m0'] });
  assert.equal(otherEnv.lists[0].headers['X-VF-Cold-Start'], '1');

  const forcedCold = accessClient({ search: '?vfPerf=1&vfCold=1', cacheKeys: ['vf:library-cache:v967:test|user-a|user|rev1|library|100|m0'] });
  assert.equal(forcedCold.lists[0].headers['X-VF-Cold-Start'], '1', '?vfCold=1 尊重并强制冷启');

  const noPack = accessClient({ search: '?vfPerf=1&vfCold=1&vfNoPack=1' });
  assert.equal(noPack.lists[0].headers['X-VF-Cold-Start'], undefined, '?vfNoPack=1 关闭冷启包');

  const noPackOnly = accessClient({ search: '?vfNoPack=1' });
  assert.equal(noPackOnly.lists[0].headers['X-VF-Cold-Start'], undefined);

  const uncertain = accessClient({ omittedKeyApi: true });
  assert.equal(uncertain.lists[0].headers['X-VF-Cold-Start'], undefined, '拿不到 key 列表时跳过加速');

  for (const search of ['?vfLegacy=1', '?vfBaseline=1']) {
    assert.equal(accessClient({ search }).lists.length, 0, '旧对照参数保持不早取');
  }
});

// ── 客户端：命中（真实服务端响应）与复用 ──────────────────────────────────────

test('v971 端到端：真实服务端冷启包 → 客户端核对权限后复用完整批次并应用签名；余下项目分页/字体卡不漏、不写 localStorage', async () => {
  const sources = [
    makeSource('tpl-1', { tags: ['vf:kind:template'], source_path: 'tpl/t1.png', source_ext: 'png', source_filename: 't1.png' }),
    makeSource('gal-1', { tags: ['vf:kind:gallery'], source_path: 'gal/g1/raw.psd', source_ext: 'psd', source_filename: 'raw.psd' }),
    makeSource('font-1', { tags: ['vf:kind:template', '组件', '字体'], source_path: 'font/f1.json', source_ext: 'json', source_filename: 'f1.json' }),
    makeSource('case-1', { tags: ['vf:kind:source'], source_path: 'case/c1/raw.zip', source_ext: 'zip', source_filename: 'c1.zip' })
  ];
  const rowsBySource = {
    'tpl-1': [makePreviewRow('p-tpl', 'tpl-1', { preview_path: 'tpl/p1.jpg', preview_size_bytes: 90000, sort_order: 1 })]
  };
  const server = makeServer({
    sources,
    previewFetcher: async request => Response.json(request.ids.flatMap(id => rowsBySource[id] || []))
  });
  const serverResponse = await handleLibraryBootstrap(makeRequest({ cold: true }), makeEnv(), server.fetcher);
  const payload = await serverResponse.json();
  assert.equal(payload.firstPaint.sourceIds.length, 3, '模板/图库/字体都覆盖；案例不打包');
  assert.ok(payload.firstPaint.signedUrls['tpl/_thumb.jpg'], '服务端签了首屏缩略图');

  const client = makeClientHarness({
    sources,
    payload,
    snapshot: { ...payload.accessScope },
    sessionUser: uid,
    previewPages: query => {
      assert.deepEqual(Array.from(query.ids), ['case-1'], '只对未覆盖的案例项目走旧分页查询');
      return { data: [makePreviewRow('p-case', 'case-1', { preview_path: 'case/c1/cover.jpg', sort_order: 1 })] };
    }
  });
  const result = await client.api.loadLibraryBootstrapLists(() => true);
  assert.equal(result.aggregated, true);
  assert.equal(client.fetchCalls[0].init.headers['X-VF-Cold-Start'], '1');
  assert.ok(client.api.libraryActiveFirstPaintPackForCurrentLoad(), '权限与 accessScope 核对一致后采纳包');
  const previews = await client.api.loadLibraryPreviews({
    sourceIds: ['tpl-1', 'gal-1', 'font-1', 'case-1'],
    reset: true,
    isCurrent: () => true
  });
  const ids = client.state.libraryPreviews.map(item => item.id).sort();
  assert.ok(ids.includes('p-tpl'), '覆盖来源的完整预览来自包');
  assert.ok(ids.includes('p-case'), '未覆盖案例项目走正常分页');
  assert.ok(ids.includes('font-preview-font-1'), '无预览的字体仍合成字体卡（不能漏）');
  assert.equal(client.queries.length, 1, '覆盖来源不再重复查询预览表');
  assert.equal(client.state.libraryPreviewUrls['tpl/_thumb.jpg'], payload.firstPaint.signedUrls['tpl/_thumb.jpg'], '新签名按隔离会话应用到内存');
  assert.equal(client.perf.packReuse.previews, 1, '面板统计实际复用预览条数');
  assert.equal(client.perf.packReuse.signatures, 1, '面板统计实际复用签名数量');
  assert.equal(client.localStorage._calls.setItem.length, 0, '首屏包与签名不写 localStorage');
  assert.equal(client.sessionStorage._calls.setItem.length, 0);
});

// ── 客户端：缺失/超时/非法包回退旧查询；部分包分页完整性 ───────────────────────

test('v971 客户端：缺失/超时/非法或不完整包 → 整包回退旧查询，不信任任意 URL；不完整覆盖仍正常分页补齐', async () => {
  const sources = [
    { id: 'tpl-1', tags: ['vf:kind:template'], source_path: 'tpl/raw.psd', source_ext: 'psd', source_filename: 'raw.psd' },
    { id: 'case-1', tags: ['vf:kind:source'], source_path: 'case/raw.zip', source_ext: 'zip' },
    { id: 'case-2', tags: ['vf:kind:source'], source_path: 'case2/raw.zip', source_ext: 'zip' }
  ];
  const scope = makeAccessScope();
  const baseAggregate = (firstPaint) => ({ accessScope: scope, timing: { authMs: 1, dataMs: 2, packMs: 1200 }, firstPaint });
  const validRow = makePreviewRow('p-tpl', 'tpl-1', { preview_path: 'tpl/preview.jpg', preview_size_bytes: 50000, sort_order: 1 });

  const cases = [
    { name: '超时缺失', pack: null },
    { name: '缺 rows', pack: { sourceIds: ['tpl-1'] } },
    { name: '覆盖来源未知', pack: { sourceIds: ['tpl-1', 'unknown-src'], rows: [validRow] } },
    { name: '预览行不属于覆盖来源', pack: { sourceIds: ['tpl-1'], rows: [makePreviewRow('p-x', 'case-1')] } },
    { name: '重复预览 id', pack: { sourceIds: ['tpl-1'], rows: [validRow, validRow] } },
    { name: '签名路径不属于覆盖来源', pack: { sourceIds: ['tpl-1'], rows: [validRow], signedUrls: { 'case/cover.jpg': validSignedUrl('case/cover.jpg') } } },
    { name: '签名 URL 任意外链', pack: { sourceIds: ['tpl-1'], rows: [validRow], signedUrls: { 'tpl/preview.jpg': 'https://evil.example/x.jpg' } } },
    { name: '签名 URL 路径不匹配', pack: { sourceIds: ['tpl-1'], rows: [validRow], signedUrls: { 'tpl/preview.jpg': validSignedUrl('tpl/other.jpg') } } },
    { name: '签名 URL 非 vf-library sign 路径', pack: { sourceIds: ['tpl-1'], rows: [validRow], signedUrls: { 'tpl/preview.jpg': SUPABASE_URL + '/storage/v1/object/public/vf-library/tpl/preview.jpg' } } },
    { name: '签名 URL 非 HTTPS', pack: { sourceIds: ['tpl-1'], rows: [validRow], signedUrls: { 'tpl/preview.jpg': validSignedUrl('tpl/preview.jpg').replace('https://', 'http://') } } },
    { name: 'signUrls 非对象', pack: { sourceIds: ['tpl-1'], rows: [validRow], signedUrls: [] } }
  ];
  for (const item of cases) {
    const client = makeClientHarness({
      sources: sources.map(s => ({ ...s })),
      flags: { cold: true },
      previewPages: () => ({ data: [makePreviewRow('p-fallback-' + item.name, 'tpl-1')] })
    });
    client.api.libraryAdoptFirstPaintPack(baseAggregate(item.pack));
    assert.equal(client.api.libraryActiveFirstPaintPackForCurrentLoad(), null, item.name + ' 应拒绝采纳');
    await client.api.loadLibraryPreviews({ sourceIds: ['tpl-1'], reset: true, isCurrent: () => true });
    assert.equal(client.queries.length, 1, item.name + ' 回退旧查询');
    assert.deepEqual(Array.from(client.queries[0].ids), ['tpl-1']);
    assert.equal(client.state.libraryPreviewUrls['tpl/preview.jpg'], undefined, item.name + ' 不应用非法/缺失签名');
    assert.ok(client.perf.packUpdates.some(u => u.state === 'fallback'), item.name + ' 面板记录回退');
  }

  // 合法部分覆盖：只复用覆盖来源；其余来源照旧分页拉全（1000 + 3 两页），不漏行
  const partialPack = {
    sourceIds: ['tpl-1'],
    rows: [makePreviewRow('p-tpl', 'tpl-1', { preview_path: 'tpl/preview.jpg', preview_size_bytes: 50000, sort_order: 1 })],
    signedUrls: { 'tpl/preview.jpg': validSignedUrl('tpl/preview.jpg') }
  };
  const partial = makeClientHarness({
    sources: sources.map(s => ({ ...s })),
    flags: { cold: true },
    previewPages: query => {
      if (query.from === 0) {
        return { data: Array.from({ length: 1000 }, (_, i) => makePreviewRow('p-case-' + i, 'case-1', { sort_order: i })) };
      }
      return {
        data: [
          makePreviewRow('p-case-1000', 'case-1', { sort_order: 1000 }),
          makePreviewRow('p-case-1001', 'case-1', { sort_order: 1001 }),
          makePreviewRow('p-case2-0', 'case-2', { sort_order: 1 })
        ]
      };
    }
  });
  partial.api.libraryAdoptFirstPaintPack(baseAggregate(partialPack));
  assert.ok(partial.api.libraryActiveFirstPaintPackForCurrentLoad());
  await partial.api.loadLibraryPreviews({ sourceIds: ['tpl-1', 'case-1', 'case-2'], reset: true, isCurrent: () => true });
  assert.equal(partial.queries.length, 2, '未覆盖来源按页拉全，覆盖来源不查询');
  assert.deepEqual(Array.from(partial.queries[0].ids), ['case-1', 'case-2']);
  assert.deepEqual(partial.queries.map(q => q.from), [0, 1000]);
  const partialIds = partial.state.libraryPreviews.map(item => item.id);
  assert.ok(partialIds.includes('p-tpl'));
  assert.equal(partialIds.filter(id => String(id).startsWith('p-case-')).length, 1002, '分页两页全部合并');
  assert.ok(partialIds.includes('p-case2-0'));
  assert.equal(partial.perf.counts.previewRowsRefetched, 1003, '只统计真正从服务端重读的行');
  assert.equal(partial.perf.packReuse.previews, 1);
  assert.equal(partial.perf.packReuse.signatures, 1);
  assert.equal(partial.state.libraryPreviewUrls['tpl/preview.jpg'], validSignedUrl('tpl/preview.jpg'));
});

// ── 客户端：权限隔离、退出/切号、更新源不覆盖、签名不覆盖新上传 ─────────────────

test('v971 客户端：无权限/停用/权限修订变化/换号时不能使用包与签名；退出后旧包作废', async () => {
  const source = { id: 'g1', tags: ['vf:kind:gallery'], source_path: 'gal/g1/raw.psd', source_ext: 'psd', source_filename: 'raw.psd' };
  const row = makePreviewRow('p1', 'g1', { preview_path: 'gal/g1/small.jpg', preview_size_bytes: 100000, sort_order: 1 });
  const pack = {
    sourceIds: ['g1'], rows: [row],
    signedUrls: { 'gal/g1/small.jpg': validSignedUrl('gal/g1/small.jpg') }
  };
  const aggregate = { accessScope: makeAccessScope(), timing: { packMs: 10 }, firstPaint: pack };

  for (const scenario of [
    { name: 'scope 用户不一致', snapshot: makeAccessScope({ userId: 'user-b' }), scope: makeAccessScope() },
    { name: '账号停用', snapshot: makeAccessScope({ status: 'disabled' }), scope: makeAccessScope({ status: 'disabled' }) },
    { name: '权限修订不一致', snapshot: makeAccessScope({ revision: 'rev2' }), scope: makeAccessScope() },
    { name: '维护态不一致', snapshot: makeAccessScope({ maintenance: true }), scope: makeAccessScope() }
  ]) {
    const client = makeClientHarness({
      sources: [{ ...source }],
      snapshot: scenario.snapshot,
      flags: { cold: true },
      previewPages: () => ({ data: [makePreviewRow('p-net', 'g1')] })
    });
    client.api.libraryAdoptFirstPaintPack({ ...aggregate, accessScope: scenario.scope });
    assert.equal(client.api.libraryActiveFirstPaintPackForCurrentLoad(), null, scenario.name + ' 不应采纳');
    await client.api.loadLibraryPreviews({ sourceIds: ['g1'], reset: true, isCurrent: () => true });
    assert.equal(client.queries.length, 1, scenario.name + ' 回退旧查询');
    assert.equal(client.state.libraryPreviewUrls['gal/g1/small.jpg'], undefined, scenario.name + ' 不应用签名');
  }

  // 采纳后权限修订变化 / 换号 / 退出：都无法继续使用包
  const changed = makeClientHarness({ sources: [{ ...source }], previewPages: () => ({ data: [makePreviewRow('p-net', 'g1')] }) });
  changed.api.libraryAdoptFirstPaintPack(aggregate);
  assert.ok(changed.api.libraryActiveFirstPaintPackForCurrentLoad());
  changed.setSnapshot(makeAccessScope({ revision: 'rev2' }));
  assert.equal(changed.api.libraryActiveFirstPaintPackForCurrentLoad(), null, '权限修订变化后包失效');
  await changed.api.loadLibraryPreviews({ sourceIds: ['g1'], reset: true, isCurrent: () => true });
  assert.equal(changed.queries.length, 1, '失效后走旧查询');
  assert.equal(changed.state.libraryPreviewUrls['gal/g1/small.jpg'], undefined);

  const switched = makeClientHarness({ sources: [{ ...source }], previewPages: () => ({ data: [makePreviewRow('p-net', 'g1')] }) });
  switched.api.libraryAdoptFirstPaintPack(aggregate);
  switched.setUser('user-b');
  assert.equal(switched.api.libraryActiveFirstPaintPackForCurrentLoad(), null, '切号后旧包失效');
  switched.api.clearLibraryFirstPaintPack();
  assert.equal(switched.api.libraryActiveFirstPaintPackForCurrentLoad(), null);
});

test('v971 客户端：首屏签名只应用到未更新的覆盖来源且不覆盖已有新鲜 URL；并发的本地上传/更新不被旧包覆盖', async () => {
  const sourceA = { id: 'a', tags: ['vf:kind:gallery'], source_path: 'gal/a/raw.psd', source_ext: 'psd', source_filename: 'raw.psd' };
  const sourceB = { id: 'b', tags: ['vf:kind:gallery'], source_path: 'gal/b/raw.psd', source_ext: 'psd', source_filename: 'raw.psd' };
  const sourceC = { id: 'c', tags: ['vf:kind:source'], source_path: 'case/c/raw.zip' };
  const rowA = makePreviewRow('pa', 'a', { preview_path: 'gal/a/small.jpg', preview_size_bytes: 100000, sort_order: 1 });
  const rowB = makePreviewRow('pb', 'b', { preview_path: 'gal/b/small.jpg', preview_size_bytes: 100000, sort_order: 1 });
  const pack = {
    sourceIds: ['a', 'b'], rows: [rowA, rowB],
    signedUrls: {
      'gal/a/small.jpg': validSignedUrl('gal/a/small.jpg'),
      'gal/b/small.jpg': validSignedUrl('gal/b/small.jpg')
    }
  };
  const aggregate = { accessScope: makeAccessScope(), timing: { packMs: 5 }, firstPaint: pack };

  // 1) A 已更新为新 source 引用 → 不应用 A 的旧签名；B 仍可应用；已有新鲜 URL 不被覆盖
  const h = makeClientHarness({
    sources: [{ ...sourceA }, { ...sourceB }],
    previewPages: () => ({ data: [] })
  });
  h.api.libraryAdoptFirstPaintPack(aggregate);
  const active = h.api.libraryActiveFirstPaintPackForCurrentLoad();
  assert.ok(active);
  const updatedA = { ...sourceA, title: 'updated' };
  h.state.librarySources = [updatedA, sourceB];
  h.state.libraryPreviewUrls['gal/b/small.jpg'] = 'https://existing.invalid/fresh.jpg';
  h.state.libraryPreviewUrlSignedAt['gal/b/small.jpg'] = Date.now();
  const applied = h.api.libraryApplyFirstPaintPackSignedUrls(active, ['a', 'b']);
  assert.equal(applied, 0, '更新源与新上传已有 URL 都不覆盖');
  assert.equal(h.state.libraryPreviewUrls['gal/a/small.jpg'], undefined, '更新源不写旧签名');
  assert.equal(h.state.libraryPreviewUrls['gal/b/small.jpg'], 'https://existing.invalid/fresh.jpg', '已有新鲜签名不覆盖');
  assert.equal(h.perf.packReuse.signatures, 0);

  // 2) 加载中本地上传更新：A 被替换引用并追加本地预览；旧包行不得盖回，本地新行保留
  let releaseC;
  const gateC = new Promise(resolve => { releaseC = resolve; });
  const concurrent = makeClientHarness({
    sources: [{ ...sourceA }, { ...sourceB }, { ...sourceC }],
    previewPages: async () => {
      await gateC;
      return { data: [makePreviewRow('pc', 'c', { preview_path: 'case/c/pc.jpg' })] };
    }
  });
  concurrent.api.libraryAdoptFirstPaintPack(aggregate);
  const running = concurrent.api.loadLibraryPreviews({ sourceIds: ['a', 'b', 'c'], reset: true, isCurrent: () => true });
  await new Promise(resolve => setTimeout(resolve, 5));
  const loadSources = concurrent.state.librarySources;
  const updatedA2 = { ...loadSources[0], title: 'updated during load' };
  concurrent.state.librarySources = [updatedA2, loadSources[1], loadSources[2]];
  concurrent.state.libraryPreviews = concurrent.state.libraryPreviews.concat([makePreviewRow('pa-local', 'a', { preview_path: 'gal/a/local-new.jpg', sort_order: 99 })]);
  releaseC();
  await running;
  const ids = concurrent.state.libraryPreviews.map(item => item.id).sort();
  assert.ok(ids.includes('pa-local'), '并发本地上传的新预览保留');
  assert.ok(!ids.includes('pa'), '已更新来源的旧包预览不回写');
  assert.ok(ids.includes('pb'), '未更新覆盖来源的包预览仍复用');
  assert.ok(ids.includes('pc'), '未覆盖来源正常分页返回');
  assert.equal(concurrent.state.libraryPreviewUrls['gal/a/small.jpg'], undefined, '已更新来源不应用旧签名');
  assert.equal(concurrent.state.libraryPreviewUrls['gal/b/small.jpg'], validSignedUrl('gal/b/small.jpg'), '未更新来源应用签名');
  assert.equal(concurrent.queries.length, 1, '只查未覆盖的 C');
  assert.equal(concurrent.state.libraryPreviewUrls['gal/a/local-new.jpg'], undefined);
  assert.equal(concurrent.localStorage._calls.setItem.length, 0);
});

// ── 客户端：?vfCold=1 仅本次绕过缓存读写（不清空）；面板展示 ───────────────────

test('v971 客户端：?vfCold=1 仅本次绕过列表/会话签名缓存读取与写回，不清空任何缓存；正常模式照旧', () => {
  let cold = true;
  const listStorage = makeKeyStorage(['vf:library-cache:v967:test|user-a|user|rev1|library,static|100|m0']);
  const signedStorage = makeKeyStorage([
    'vf:library-signed-urls:v1',
    'vf:library-signed-urls:v2:test:user-a'
  ]);
  const state = {
    session: { user: { id: 'user-a' } },
    librarySources: [],
    libraryPreviews: [],
    libraryOptions: [],
    libraryPreviewUrls: {},
    libraryPreviewUrlSignedAt: {}
  };
  const access = {
    enabled: true, userId: 'user-a', status: 'active', environment: 'test', revision: 'rev1',
    role: 'user', features: ['library', 'static'], permissions: { diy: true, icons: false, manage: false }, maintenance: false
  };
  const ctx = {
    state,
    window: { VFAccountAccess: { enabled: true, snapshot: () => ({ ...access }) } },
    localStorage: listStorage,
    sessionStorage: signedStorage,
    location: { hostname: 'asset-gallery-test.visual-factory.pages.dev' },
    libraryPerfLegacyMode: () => false,
    libraryPerfColdMode: () => cold,
    sortLibraryPreviewsBySourceOrder: rows => rows.slice(),
    Date, JSON, console
  };
  const api = vm.runInNewContext(CACHE_BLOCK + '\n' + SIGNED_CACHE_BLOCK + `
    ;({
      libraryCacheIdentity, readLibraryLocalCache, writeLibraryLocalCache,
      hydrateLibraryPreviewUrlCache, persistLibraryPreviewUrlCache, librarySignedUrlCacheOwner
    })`, ctx);

  assert.equal(api.libraryCacheIdentity(), null, 'vfCold 仅本次不启用列表缓存身份');
  const beforeList = new Map(listStorage._map);
  const beforeSigned = new Map(signedStorage._map);
  const identityBefore = { key: 'vf:library-cache:v967:test|user-a|user|rev1|library,static|100|m0', env: 'test', userId: 'user-a', revision: 'rev1' };
  assert.equal(api.writeLibraryLocalCache(identityBefore, { sources: [{ id: 's' }], previews: [], options: [] }, () => true), false, '不写列表缓存');
  assert.deepEqual(Array.from(listStorage._map.entries()), Array.from(beforeList.entries()), '既有列表缓存原样保留');
  assert.equal(listStorage._calls.removeItem.length, 0);
  api.hydrateLibraryPreviewUrlCache();
  assert.equal(signedStorage._map.get('vf:library-signed-urls:v1'), beforeSigned.get('vf:library-signed-urls:v1'), '不清空旧会话签名缓存');
  assert.equal(signedStorage._map.get('vf:library-signed-urls:v2:test:user-a'), beforeSigned.get('vf:library-signed-urls:v2:test:user-a'), '不清空当前用户会话签名缓存');
  assert.deepEqual(Object.keys(state.libraryPreviewUrls), [], '仅本次不读取签名缓存');
  api.persistLibraryPreviewUrlCache();
  assert.deepEqual(Array.from(signedStorage._map.entries()), Array.from(beforeSigned.entries()), '仅本次不回写签名缓存');
  assert.equal(listStorage._calls.setItem.length, 0);
  assert.equal(signedStorage._calls.setItem.length, 0);
  assert.equal(signedStorage._calls.removeItem.length, 0);

  cold = false;
  assert.ok(api.libraryCacheIdentity(), '非冷启测量仍按原规则启用缓存身份');
  const identity = api.libraryCacheIdentity();
  assert.equal(api.writeLibraryLocalCache(identity, { sources: [{ id: 's' }], previews: [], options: [] }, () => true), true);
});

test('v971 性能面板：?vfPerf=1&vfCold=1 / vfNoPack=1 开关解析、复用预览/签名数量、包耗时或回退，保留旧指标', () => {
  function loadPerf(search) {
    const nodes = new Map();
    const make = tag => ({
      tagName: String(tag).toUpperCase(), id: '', open: false, textContent: '', style: { cssText: '' }, children: [],
      appendChild(child) { this.children.push(child); if (child.id) nodes.set(child.id, child); return child; },
      querySelector(sel) { if (sel === '#vf-perf-panel-body') return nodes.get('vf-perf-panel-body') || null; return null; }
    });
    const body = make('body');
    const document = { body, createElement: make, getElementById: id => nodes.get(id) || null };
    const window = {};
    const api = vm.runInNewContext(PERF_BLOCK + `
      ;({ libraryPerfInit, libraryPerfMark, libraryPerfCount, libraryPerfCache, libraryPerfBackend,
        libraryPerfPackUpdate, libraryPerfPackReuse, libraryPerfSnapshot, libraryPerfPanelText,
        libraryPerfEnabled, libraryPerfLegacyMode, libraryPerfBaselineMode, libraryPerfColdMode, libraryPerfNoPackMode })`, {
      location: { search },
      performance: { now: () => Date.now() },
      document, window, console, Date, JSON
    });
    return { api, document, window };
  }

  const cold = loadPerf('?vfPerf=1&vfCold=1');
  assert.equal(cold.api.libraryPerfEnabled(), true);
  assert.equal(cold.api.libraryPerfColdMode(), true);
  assert.equal(cold.api.libraryPerfNoPackMode(), false);
  assert.equal(cold.api.libraryPerfLegacyMode(), false);
  assert.equal(cold.api.libraryPerfBaselineMode(), false);
  cold.api.libraryPerfInit();
  cold.api.libraryPerfCount('aggregateRequests', 1);
  cold.api.libraryPerfCount('previewRowsRefetched', 9);
  cold.api.libraryPerfPackUpdate({ state: 'used', ms: 37 });
  cold.api.libraryPerfPackReuse('previews', 4);
  cold.api.libraryPerfPackReuse('signatures', 2);
  const snap = cold.api.libraryPerfSnapshot();
  assert.equal(snap.pack.status, 'used');
  assert.equal(snap.pack.previews, 4);
  assert.equal(snap.pack.signatures, 2);
  assert.equal(snap.pack.ms, 37);
  let text = cold.document.getElementById('vf-perf-panel-body').textContent;
  assert.ok(text.includes('首屏包'));
  assert.ok(text.includes('复用预览 4 条') && text.includes('复用签名 2 个'), text);
  assert.ok(text.includes('37 ms'));
  for (const label of ['导航→登录就绪', '真实出卡', '首张卡图加载', '全库就绪', '缓存命中', '合并请求', '完整预览重读', '在线权限等待']) {
    assert.ok(text.includes(label), '保留旧指标：' + label);
  }

  const fallback = loadPerf('?vfPerf=1&vfCold=1');
  fallback.api.libraryPerfInit();
  fallback.api.libraryPerfPackUpdate({ state: 'fallback', reason: '无可用包', ms: 1200 });
  text = fallback.document.getElementById('vf-perf-panel-body').textContent;
  assert.ok(text.includes('回退（无可用包）'), text);
  assert.ok(text.includes('1200 ms'));

  const off = loadPerf('?vfPerf=1&vfCold=1&vfNoPack=1');
  off.api.libraryPerfInit();
  assert.equal(off.api.libraryPerfColdMode(), true);
  assert.equal(off.api.libraryPerfNoPackMode(), true);
  text = off.document.getElementById('vf-perf-panel-body').textContent;
  assert.ok(text.includes('已关闭（vfNoPack=1）'), text);
});
