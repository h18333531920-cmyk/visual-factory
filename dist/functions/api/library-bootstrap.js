// v967：素材库首屏只读聚合接口。
// 一次 accessContext（在线验证当前用户与账号权限），之后每个白名单读取都用原 dataPlan 做权限与
// 字段约束，与 /api/account-data 完全同一口径；路径与参数全部由服务端写死（只认可选的 manifest=1
// 开关，其他客户端参数一律忽略），不提供任何任意代理能力。固定白名单并行取：
// 源清单 / 选项 / 收藏 / 物料配置；热启时可附带轻量分页的预览版本清单（id/source_file_id/updated_at）。
// 响应 no-store，带后端鉴权与数据查询耗时。
import { accessContext, configFor, fail, publicAccess, reply } from '../_account-access.js';
import { dataPlan } from '../_account-data-policy.js';

const PAGE_SIZE = 1000;
const MAX_PAGES = 20;
const MANIFEST_PAGE_SIZE = 1000;
const MANIFEST_MAX_PAGES = 10;
const UPSTREAM_TIMEOUT_MS = 8000;
const UPSTREAM_DEADLINE_MS = 12000;
const now = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now());

// 与 v966 线上旧读取完全一致的源字段（含 owner_name/owner_contact/project_note/download_link）：
// 详情与编辑依赖这些字段在内存中完整，只是前端不把它们写进本地缓存。
const SOURCE_SELECT = 'id,title,country_id,activity_id,category_id,tags,visibility,source_path,source_filename,source_mime_type,source_size_bytes,source_ext,uploaded_by,owner_name,owner_contact,project_note,download_link,created_at,updated_at';

// 固定白名单：字段与稳定排序（第二排序键兜底，翻页不漏不重）与前端旧版读取保持一致
const BOOTSTRAP_QUERIES = {
  sources: {
    path: '/rest/v1/vf_source_files?select=' + SOURCE_SELECT + '&order=updated_at.desc,id.asc',
    maxPages: 5 // 与前端 LIBRARY_SOURCE_MAX_ROWS（5000）一致
  },
  options: {
    path: '/rest/v1/vf_library_options?select=id,option_type,name_en,name_zh,sort_order&active=eq.true&order=sort_order.asc,id.asc',
    maxPages: 5
  },
  favorites: {
    path: '/rest/v1/vf_asset_favorites?select=preview_id&order=preview_id.asc',
    maxPages: 20
  }
};
const CATALOG_PATH = '/rest/v1/vf_material_catalog?select=id,entries&order=updated_at.desc,id.asc&limit=1';
// 热启轻量预览版本清单：固定三列（不接受客户端选列），按主键稳定分页并限制总量
const PREVIEW_MANIFEST_PATH = '/rest/v1/vf_asset_previews?select=id,source_file_id,updated_at&order=id.asc';

function upstreamHeaders(config) {
  return { apikey: config.key, Authorization: `Bearer ${config.key}`, Accept: 'application/json' };
}

function bootstrapPlan(ctx, key, headers, config) {
  const spec = BOOTSTRAP_QUERIES[key];
  const plan = dataPlan(ctx, spec.path, 'GET', config.url, headers);
  // 「我的收藏」始终只看当前账号：普通账号与维护权限返回一致的口径，不因维护模式看到别人的收藏
  if (key === 'favorites') plan.target.searchParams.set('user_id', 'eq.' + ctx.user.id);
  return plan;
}

async function fetchRows(ctx, key, request, config, fetcher) {
  const spec = BOOTSTRAP_QUERIES[key];
  const plan = bootstrapPlan(ctx, key, request.headers, config);
  const rows = [];
  const deadline = Date.now() + UPSTREAM_DEADLINE_MS;
  for (let page = 0; page < Math.min(spec.maxPages, MAX_PAGES); page += 1) {
    if (Date.now() > deadline) throw fail('数据服务响应超时', 504);
    const target = new URL(plan.target.href);
    target.searchParams.set('limit', String(PAGE_SIZE));
    target.searchParams.set('offset', String(page * PAGE_SIZE));
    const response = await fetcher(target.href, {
      headers: upstreamHeaders(config),
      redirect: 'manual',
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
    if (!response.ok) throw fail('数据服务暂时不可用', 502);
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data)) throw fail('数据服务返回异常', 502);
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  return rows;
}

async function fetchCatalog(ctx, request, config, fetcher) {
  const plan = dataPlan(ctx, CATALOG_PATH, 'GET', config.url, request.headers);
  // 物料清单表未建 / 读不到时不让整次聚合失败：标记 catalogFailed，前端退回旧读取（与旧版降级一致）
  try {
    const response = await fetcher(plan.target.href, { headers: upstreamHeaders(config), redirect: 'manual', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
    if (!response.ok) return { rows: [], failed: true };
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data)) return { rows: [], failed: true };
    return { rows: data.slice(0, 1), failed: false };
  } catch (_error) {
    return { rows: [], failed: true };
  }
}

function manifestRow(row) {
  return { id: row && row.id, source_file_id: row && row.source_file_id, updated_at: row && row.updated_at };
}

async function fetchPreviewManifest(ctx, request, config, fetcher) {
  const plan = dataPlan(ctx, PREVIEW_MANIFEST_PATH, 'GET', config.url, request.headers);
  const rows = [];
  const deadline = Date.now() + UPSTREAM_DEADLINE_MS;
  try {
    for (let page = 0; page < MANIFEST_MAX_PAGES; page += 1) {
      if (Date.now() > deadline) return { rows: [], failed: true, truncated: false };
      const target = new URL(plan.target.href);
      target.searchParams.set('limit', String(MANIFEST_PAGE_SIZE));
      target.searchParams.set('offset', String(page * MANIFEST_PAGE_SIZE));
      const response = await fetcher(target.href, { headers: upstreamHeaders(config), redirect: 'manual', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
      if (!response.ok) return { rows: [], failed: true, truncated: false };
      const data = await response.json().catch(() => null);
      if (!Array.isArray(data)) return { rows: [], failed: true, truncated: false };
      rows.push(...data);
      if (data.length < MANIFEST_PAGE_SIZE) return { rows: rows.map(manifestRow), failed: false, truncated: false };
    }
    // 达到总量上限仍满页：视为被截断，交给前端保守做完整拉取兜底
    return { rows: [], failed: false, truncated: true };
  } catch (_error) {
    return { rows: [], failed: true, truncated: false };
  }
}

export async function handleLibraryBootstrap(request, env, fetcher = fetch) {
  if (request.method !== 'GET') return reply({ message: '请求方法不支持' }, 405);
  const startedAt = now();
  try {
    const ctx = await accessContext(request, env, fetcher);
    const authMs = Math.round(now() - startedAt);
    const config = configFor(env);
    // 只识别可选的 manifestOnly=1 开关（独立的只读清单接口，供热启后台校验）；
    // 任意路径 / 其他参数一律不读。
    const manifestOnly = new URL(request.url).searchParams.get('manifestOnly') === '1';
    const queryStartedAt = now();
    if (manifestOnly) {
      // 只查轻量三列清单（固定列 + 权限校验 + 分页 + 总量上限），不动四项列表。
      // dataPlan 的权限失败（403）不吞掉，照常按错误状态返回；上游查询失败由 fetchPreviewManifest 内标 failed。
      const manifestResult = await fetchPreviewManifest(ctx, request, config, fetcher);
      const dataMs = Math.round(now() - queryStartedAt);
      return reply({
        version: 967,
        previewManifest: manifestResult && Array.isArray(manifestResult.rows) && manifestResult.failed !== true && manifestResult.truncated !== true ? manifestResult.rows : null,
        previewManifestTruncated: !!(manifestResult && manifestResult.truncated === true),
        previewManifestFailed: !!(manifestResult && manifestResult.failed === true),
        timing: { authMs, dataMs }
      });
    }
    // 四项数据同时发起（并行），互不串行等待；默认绝不带预览清单，聚合一成功即可先用缓存出首卡
    const catalogPromise = fetchCatalog(ctx, request, config, fetcher).catch(() => ({ rows: [], failed: true }));
    const [sources, options, favorites, catalogResult] = await Promise.all([
      fetchRows(ctx, 'sources', request, config, fetcher),
      fetchRows(ctx, 'options', request, config, fetcher),
      fetchRows(ctx, 'favorites', request, config, fetcher),
      catalogPromise
    ]);
    const dataMs = Math.round(now() - queryStartedAt);
    // The browser may have started this read before /account-access finished.
    // Bind it to the same verified account and permissions without returning a token.
    const { userId, environment, revision, role, features, maintenance, status } = publicAccess(ctx);
    return reply({
      version: 967,
      accessScope: { userId, environment, revision, role, features, maintenance, status },
      sources,
      options,
      favorites: favorites.map(row => row && row.preview_id).filter(id => id !== undefined && id !== null),
      catalog: catalogResult.rows,
      catalogFailed: catalogResult.failed === true,
      timing: { authMs, dataMs }
    });
  } catch (error) {
    return reply({ message: error.status ? error.message : '数据服务暂时不可用' }, error.status || 503);
  }
}

export const onRequest = ({ request, env }) => handleLibraryBootstrap(request, env);
