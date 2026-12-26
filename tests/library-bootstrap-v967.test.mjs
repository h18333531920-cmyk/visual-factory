// v967：同源首屏只读聚合接口 /api/library-bootstrap
//   - 一次 accessContext 在线验证用户与账号权限；之后每个白名单读取复用原 dataPlan 权限与字段约束
//   - 固定白名单并行取 源清单 / 选项 / 收藏 / 物料配置（含完整线上源字段 owner_name 等，稳定排序、分页拉全）
//   - 热启用独立只读 manifestOnly=1 接口查轻量预览版本清单三列（同 accessContext + dataPlan，分页 + 总量上限）
//   - 不接受客户端任意路径/参数（无任意代理能力）；普通账号与维护权限一致；响应 no-store；失败让前端退回旧版
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleLibraryBootstrap } from '../functions/api/library-bootstrap.js';

const uid = '11111111-1111-4111-8111-111111111111';
const origin = 'https://asset-gallery-test.visual-factory.pages.dev';
const SOURCE_SELECT = 'id,title,country_id,activity_id,category_id,tags,visibility,source_path,source_filename,source_mime_type,source_size_bytes,source_ext,uploaded_by,owner_name,owner_contact,project_note,download_link,created_at,updated_at';

function makeDb(accounts) {
  return {
    prepare(sql) {
      const bind = params => ({
        first: async () => {
          if (sql.includes('FROM vf_accounts')) return accounts[params[0]] || null;
          if (sql.includes('FROM vf_access_config')) return { configured: true };
          if (sql.includes('vf_maintenance_sessions')) return null;
          return null;
        },
        run: async () => ({}),
        all: async () => ({ results: [] })
      });
      return { bind: (...params) => bind(params), first: async () => null };
    }
  };
}

function makeEnv(account) {
  return {
    VF_ACCESS_DB: makeDb(account ? { [uid]: account } : {}),
    SUPABASE_SERVICE_ROLE_KEY: 'FAKE_SERVICE_KEY',
    SUPABASE_URL: 'https://owned-test.supabase.co'
  };
}

function makeFetcher(options) {
  const opts = options || {};
  const requests = [];
  const fetcher = async (url, init = {}) => {
    const text = String(url);
    const headers = new Headers(init.headers || {});
    requests.push({ url: text, method: init.method || 'GET', headers });
    const parsed = new URL(text);
    if (parsed.pathname === '/auth/v1/user') {
      const auth = headers.get('Authorization') || '';
      if (auth === 'Bearer bad-token') return Response.json({}, { status: 401 });
      return Response.json({ id: uid, email: 'user@example.invalid' });
    }
    if (opts.fail && opts.fail(parsed)) return Response.json({ message: 'boom' }, { status: 500 });
    const table = parsed.pathname.split('/').pop();
    if (table === 'vf_source_files') {
      const offset = Number(parsed.searchParams.get('offset') || 0);
      const limit = Number(parsed.searchParams.get('limit') || 1000);
      const total = opts.sourceTotal === undefined ? 1500 : opts.sourceTotal;
      const rows = [];
      for (let i = offset; i < Math.min(offset + limit, total); i += 1) {
        rows.push({
          id: 'src-' + i, title: '项目 ' + i, updated_at: '2026-01-01T00:00:00Z',
          owner_name: '负责人', owner_contact: 'contact', project_note: 'note', download_link: 'fixture-link'
        });
      }
      return Response.json(rows);
    }
    if (table === 'vf_library_options') {
      return Response.json([
        { id: 'o1', option_type: 'country', name_zh: '沙特', name_en: 'Saudi', sort_order: 10 },
        { id: 'o2', option_type: 'activity', name_zh: '斋月', name_en: 'Ramadan', sort_order: 20 }
      ]);
    }
    if (table === 'vf_asset_favorites') return Response.json([{ preview_id: 'p1' }, { preview_id: 'p2' }]);
    if (table === 'vf_material_catalog') return Response.json([{ id: 'cat-1', entries: [] }]);
    if (table === 'vf_asset_previews') {
      const offset = Number(parsed.searchParams.get('offset') || 0);
      const limit = Number(parsed.searchParams.get('limit') || 1000);
      if (opts.manifestAlwaysFull) {
        const rows = Array.from({ length: limit }, (_, i) => ({ id: 'pv-' + i, source_file_id: 'src-1', updated_at: '2026-01-01T00:00:00Z' }));
        return Response.json(rows);
      }
      const total = opts.manifestTotal === undefined ? 1200 : opts.manifestTotal;
      const rows = [];
      for (let i = offset; i < Math.min(offset + limit, total); i += 1) {
        rows.push({ id: 'pv-' + i, source_file_id: 'src-' + (i % 2), updated_at: '2026-01-01T00:00:00Z', extra: 'must-not-return' });
      }
      return Response.json(rows);
    }
    throw new Error('unexpected upstream ' + text);
  };
  return {
    fetcher,
    requests,
    dataRequests: () => requests.filter(item => new URL(item.url).pathname !== '/auth/v1/user')
  };
}

function makeRequest({ token = 'good-token', method = 'GET', path = '/api/library-bootstrap', maintenance = '', headers = {} } = {}) {
  const all = { ...headers };
  if (token) all.Authorization = 'Bearer ' + token;
  if (maintenance) all['X-VF-Maintenance'] = maintenance;
  return new Request(origin + path, { method, headers: all });
}

const libraryAccount = { user_id: uid, email: 'user@example.invalid', display_name: 'User', product: 'diy', status: 'active', role: 'user', revision: 'rev1', features_json: '["library"]' };

test('聚合接口：一次请求取回固定白名单数据，源清单分页拉全且带完整线上字段，响应 no-store 并返回后端耗时', async () => {
  const { fetcher, requests, dataRequests } = makeFetcher();
  const response = await handleLibraryBootstrap(makeRequest(), makeEnv(libraryAccount), fetcher);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const data = await response.json();
  assert.equal(data.version, 967);
  assert.equal(data.sources.length, 1500, '源清单跨两页（1000 + 500）全部拉回');
  assert.deepEqual(data.options.map(o => o.id), ['o1', 'o2']);
  assert.deepEqual(data.favorites, ['p1', 'p2']);
  assert.equal(data.catalog.length, 1);
  assert.equal(data.catalog[0].id, 'cat-1');
  assert.equal(data.catalogFailed, false);
  assert.ok(Number.isFinite(data.timing.authMs) && data.timing.authMs >= 0, '后端鉴权耗时');
  assert.ok(Number.isFinite(data.timing.dataMs) && data.timing.dataMs >= 0, '后端数据查询耗时');
  // 默认聚合不查预览、不带清单
  assert.equal(dataRequests().filter(item => new URL(item.url).pathname === '/rest/v1/vf_asset_previews').length, 0, '默认聚合不查预览清单');

  assert.equal(requests.filter(item => new URL(item.url).pathname === '/auth/v1/user').length, 1);

  const dataReqs = dataRequests();
  const sourceReqs = dataReqs.filter(item => new URL(item.url).pathname === '/rest/v1/vf_source_files');
  assert.equal(sourceReqs.length, 2, '1500 行分 2 页拉取');
  assert.deepEqual(sourceReqs.map(item => new URL(item.url).searchParams.get('offset')), ['0', '1000']);
  sourceReqs.forEach(item => {
    const params = new URL(item.url).searchParams;
    assert.equal(params.get('limit'), '1000');
    assert.equal(params.get('select'), SOURCE_SELECT, '固定字段白名单（含 owner_name 等完整源字段），不随客户端改写');
    assert.equal(params.get('order'), 'updated_at.desc,id.asc', '稳定排序（第二排序键兜底）');
    assert.equal(item.headers.get('Authorization'), 'Bearer FAKE_SERVICE_KEY', '服务端用自己的 key 访问白名单上游');
  });
  const optionsReq = dataReqs.find(item => new URL(item.url).pathname === '/rest/v1/vf_library_options');
  assert.equal(new URL(optionsReq.url).searchParams.get('order'), 'sort_order.asc,id.asc', '选项稳定排序');
  const catalogReq = dataReqs.find(item => new URL(item.url).pathname === '/rest/v1/vf_material_catalog');
  assert.equal(new URL(catalogReq.url).searchParams.get('order'), 'updated_at.desc,id.asc', '物料清单稳定排序');
  const favReq = dataReqs.find(item => new URL(item.url).pathname === '/rest/v1/vf_asset_favorites');
  assert.equal(new URL(favReq.url).searchParams.get('select'), 'preview_id');
  assert.equal(new URL(favReq.url).searchParams.get('user_id'), 'eq.' + uid, '收藏只读当前账号');
});

test('聚合接口：源清单 / 选项 / 收藏 / 物料清单四项同时发起（并行，不串行等待）', async () => {
  const started = new Set();
  const tables = ['vf_source_files', 'vf_library_options', 'vf_asset_favorites', 'vf_material_catalog'];
  let releaseGate;
  const gate = new Promise(resolve => { releaseGate = resolve; });
  const fetcher = async (url, init = {}) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === '/auth/v1/user') return Response.json({ id: uid, email: 'user@example.invalid' });
    const table = parsed.pathname.split('/').pop();
    if (started.has(table)) return Response.json([]);
    started.add(table);
    if (started.size === tables.length) releaseGate();
    await Promise.race([gate, new Promise((_, reject) => setTimeout(() => reject(new Error('串行等待：其他项还没发起')), 500))]);
    if (table === 'vf_source_files') return Response.json([{ id: 's1', owner_name: 'x', owner_contact: 'x', project_note: 'x', download_link: 'x' }]);
    if (table === 'vf_library_options') return Response.json([{ id: 'o1' }]);
    if (table === 'vf_asset_favorites') return Response.json([{ preview_id: 'p1' }]);
    return Response.json([{ id: 'cat-1', entries: [] }]);
  };
  const response = await handleLibraryBootstrap(makeRequest(), makeEnv(libraryAccount), fetcher);
  assert.equal(response.status, 200, '四项必须并行发起，不能等前一项返回才发下一项');
  const data = await response.json();
  assert.equal(data.sources.length, 1);
});

test('聚合接口：忽略客户端传入的任意路径/参数，不存在任意代理能力', async () => {
  const { fetcher, dataRequests } = makeFetcher();
  const response = await handleLibraryBootstrap(
    makeRequest({ path: '/api/library-bootstrap?path=/rest/v1/vf_profiles&table=vf_accounts&select=*&user_id=eq.someone' }),
    makeEnv(libraryAccount),
    fetcher
  );
  assert.equal(response.status, 200);
  const paths = dataRequests().map(item => new URL(item.url).pathname);
  for (const path of paths) {
    assert.ok(['/rest/v1/vf_source_files', '/rest/v1/vf_library_options', '/rest/v1/vf_asset_favorites', '/rest/v1/vf_material_catalog'].includes(path), '只访问固定白名单：' + path);
  }
  assert.ok(!paths.some(path => path.includes('vf_profiles') || path.includes('vf_accounts')), '不会代理客户端指定路径');
});

test('聚合接口：manifestOnly=1 只查轻量三列预览版本清单（分页拉全、固定列/排序、不动四项列表）', async () => {
  const { fetcher, requests, dataRequests } = makeFetcher({ manifestTotal: 1200 });
  const response = await handleLibraryBootstrap(makeRequest({ path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(libraryAccount), fetcher);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const data = await response.json();
  assert.equal(data.version, 967);
  assert.equal(data.previewManifestFailed, false);
  assert.equal(data.previewManifestTruncated, false);
  assert.equal(data.previewManifest.length, 1200, '清单分两页拉全');
  for (const row of data.previewManifest.slice(0, 3)) {
    assert.deepEqual(Object.keys(row).sort(), ['id', 'source_file_id', 'updated_at'], '只透出固定三列');
  }
  // 只访问 /auth/v1/user + vf_asset_previews，不查其他表
  const dataReqs = dataRequests();
  assert.equal(dataReqs.length, 2, '1200 行分 2 页');
  assert.ok(dataReqs.every(item => new URL(item.url).pathname === '/rest/v1/vf_asset_previews'));
  assert.deepEqual(dataReqs.map(item => new URL(item.url).searchParams.get('offset')), ['0', '1000']);
  dataReqs.forEach(item => {
    const params = new URL(item.url).searchParams;
    assert.equal(params.get('select'), 'id,source_file_id,updated_at');
    assert.equal(params.get('order'), 'id.asc', '稳定主键排序');
    assert.equal(params.get('limit'), '1000');
  });
  assert.equal(requests.filter(item => new URL(item.url).pathname === '/auth/v1/user').length, 1, '一次 accessContext');
  assert.equal(data.sources, undefined, 'manifestOnly 不返回列表数据');
  assert.ok(Number.isFinite(data.timing.authMs) && Number.isFinite(data.timing.dataMs));
});

test('聚合接口：预览清单失败/截断返回标记（前端后台退回完整拉取），不影响聚合其他接口', async () => {
  const failed = makeFetcher({ fail: parsed => parsed.pathname.endsWith('/vf_asset_previews') });
  const failedResponse = await handleLibraryBootstrap(makeRequest({ path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(libraryAccount), failed.fetcher);
  assert.equal(failedResponse.status, 200);
  const failedData = await failedResponse.json();
  assert.equal(failedData.previewManifest, null);
  assert.equal(failedData.previewManifestFailed, true);
  assert.equal(failedData.previewManifestTruncated, false);

  const truncated = makeFetcher({ manifestAlwaysFull: true });
  const truncatedResponse = await handleLibraryBootstrap(makeRequest({ path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(libraryAccount), truncated.fetcher);
  assert.equal(truncatedResponse.status, 200);
  const truncatedData = await truncatedResponse.json();
  assert.equal(truncatedData.previewManifest, null, '超过总量上限不返回半截清单');
  assert.equal(truncatedData.previewManifestTruncated, true);
  assert.equal(truncated.dataRequests().length, 10, '总量上限内最多 10 页');
});

test('聚合接口：manifestOnly 同样需要登录与权限（图标账号 403、坏 token 401、POST 405）', async () => {
  const iconsOnly = { ...libraryAccount, product: 'icons', features_json: '["icons"]' };
  const denied = makeFetcher();
  const deniedResponse = await handleLibraryBootstrap(makeRequest({ path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(iconsOnly), denied.fetcher);
  assert.equal(deniedResponse.status, 403, '无素材库权限不能读预览清单');
  assert.equal(denied.dataRequests().length, 0, '权限不足时不查任何数据');
  const bad = await handleLibraryBootstrap(makeRequest({ token: 'bad-token', path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(libraryAccount), makeFetcher().fetcher);
  assert.equal(bad.status, 401);
  const post = await handleLibraryBootstrap(makeRequest({ method: 'POST', path: '/api/library-bootstrap?manifestOnly=1' }), makeEnv(libraryAccount), makeFetcher().fetcher);
  assert.equal(post.status, 405);
});

test('聚合接口：维护权限（管理员）与普通账号口径一致 —— 收藏同样限当前用户、字段白名单一致', async () => {
  const adminAccount = { ...libraryAccount, role: 'admin', features_json: '["library","static"]' };
  const normal = makeFetcher();
  const normalResponse = await handleLibraryBootstrap(makeRequest(), makeEnv(libraryAccount), normal.fetcher);
  assert.equal(normalResponse.status, 200);
  const normalData = await normalResponse.json();

  const admin = makeFetcher();
  const adminResponse = await handleLibraryBootstrap(makeRequest(), makeEnv(adminAccount), admin.fetcher);
  assert.equal(adminResponse.status, 200);
  const adminData = await adminResponse.json();

  assert.deepEqual(adminData.favorites, normalData.favorites, '管理员看到的收藏同样是自己的，不会看到别人的');
  assert.equal(adminData.sources.length, normalData.sources.length);
  const normalSourceSelect = new URL(normal.dataRequests().find(item => item.url.includes('vf_source_files')).url).searchParams.get('select');
  const adminSourceSelect = new URL(admin.dataRequests().find(item => item.url.includes('vf_source_files')).url).searchParams.get('select');
  assert.equal(adminSourceSelect, normalSourceSelect, '字段约束一致');
  const adminFav = admin.dataRequests().find(item => item.url.includes('vf_asset_favorites'));
  assert.equal(new URL(adminFav.url).searchParams.get('user_id'), 'eq.' + uid, '维护权限同样限当前用户');
});

test('聚合接口：没有素材库权限的账号 / 停用账号被拒绝，且不发起任何上游数据查询', async () => {
  const iconsOnly = { ...libraryAccount, product: 'icons', features_json: '["icons"]' };
  const denied = makeFetcher();
  const deniedResponse = await handleLibraryBootstrap(makeRequest(), makeEnv(iconsOnly), denied.fetcher);
  assert.equal(deniedResponse.status, 403);
  assert.equal(denied.dataRequests().length, 0, '权限不足时不查任何数据');

  const disabled = makeFetcher();
  const disabledResponse = await handleLibraryBootstrap(makeRequest(), makeEnv({ ...libraryAccount, status: 'disabled' }), disabled.fetcher);
  assert.equal(disabledResponse.status, 403);
  assert.equal(disabled.dataRequests().length, 0);
});

test('聚合接口：未登录/坏 token 返回 401，非 GET 返回 405', async () => {
  const { fetcher } = makeFetcher();
  const badToken = await handleLibraryBootstrap(makeRequest({ token: 'bad-token' }), makeEnv(libraryAccount), fetcher);
  assert.equal(badToken.status, 401);
  const noToken = await handleLibraryBootstrap(makeRequest({ token: '' }), makeEnv(libraryAccount), fetcher);
  assert.equal(noToken.status, 401);
  const post = await handleLibraryBootstrap(makeRequest({ method: 'POST' }), makeEnv(libraryAccount), fetcher);
  assert.equal(post.status, 405);
});

test('聚合接口：物料清单表读不到时不拖垮整次聚合（catalogFailed），其余列表照常返回', async () => {
  const { fetcher } = makeFetcher({ fail: parsed => parsed.pathname.endsWith('/vf_material_catalog') });
  const response = await handleLibraryBootstrap(makeRequest(), makeEnv(libraryAccount), fetcher);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.catalogFailed, true);
  assert.deepEqual(data.catalog, []);
  assert.equal(data.sources.length, 1500, '其他列表照常返回，前端退回旧读取物料清单');
  assert.deepEqual(data.favorites, ['p1', 'p2']);
});

test('聚合接口：上游数据查询失败返回非 2xx 错误（前端据此退回旧版读取）', async () => {
  const { fetcher } = makeFetcher({ fail: parsed => parsed.pathname.endsWith('/vf_source_files') });
  const response = await handleLibraryBootstrap(makeRequest(), makeEnv(libraryAccount), fetcher);
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const data = await response.json();
  assert.equal(typeof data.message, 'string');
  assert.equal(data.sources, undefined);
});

test('聚合接口源码约束：固定白名单路径、单次 accessContext、复用 dataPlan、只认 manifestOnly 参数', () => {
  const source = readFileSync(new URL('../functions/api/library-bootstrap.js', import.meta.url), 'utf8');
  assert.equal((source.match(/await accessContext\(/g) || []).length, 1);
  assert.match(source, /import \{ dataPlan \} from '\.\.\/_account-data-policy\.js';/);
  assert.match(source, /const plan = dataPlan\(ctx, spec\.path, 'GET', config\.url, headers\);/);
  assert.match(source, /const plan = dataPlan\(ctx, PREVIEW_MANIFEST_PATH, 'GET', config\.url, request\.headers\);/);
  assert.match(source, /plan\.target\.searchParams\.set\('user_id', 'eq\.' \+ ctx\.user\.id\)/);
  assert.match(source, /if \(request\.method !== 'GET'\) return reply\(\{ message: '请求方法不支持' \}, 405\);/);
  const paramReads = Array.from(source.matchAll(/searchParams\.get\(([^)]+)\)/g)).map(match => match[1]);
  assert.deepEqual(paramReads, ["'manifestOnly'"], '只读可选的 manifestOnly=1 开关');
  assert.doesNotMatch(source, /request\.json\(/);
  for (const table of ['vf_source_files', 'vf_library_options', 'vf_asset_favorites', 'vf_material_catalog', 'vf_asset_previews']) {
    assert.ok(source.includes('/rest/v1/' + table), '包含固定白名单 ' + table);
  }
  assert.match(source, /PREVIEW_MANIFEST_PATH = '\/rest\/v1\/vf_asset_previews\?select=id,source_file_id,updated_at&order=id\.asc'/);
  assert.match(source, /UPSTREAM_TIMEOUT_MS = 8000/);
  assert.match(source, /UPSTREAM_DEADLINE_MS = 12000/);
});
