// v967：素材库首屏只读聚合接口。
// 一次 accessContext（在线验证当前用户与账号权限），之后每个白名单读取都用原 dataPlan 做权限与
// 字段约束，与 /api/account-data 完全同一口径；路径与参数全部由服务端写死（只认可选的 manifest=1
// 开关，其他客户端参数一律忽略），不提供任何任意代理能力。固定白名单并行取：
// 源清单 / 选项 / 收藏 / 物料配置；热启时可附带轻量分页的预览版本清单（id/source_file_id/updated_at）。
// 响应 no-store，带后端鉴权与数据查询耗时。
import { accessContext, configFor, fail, publicAccess, reply } from '../_account-access.js';
import { dataPlan } from '../_account-data-policy.js';
import { restrictDataBody } from '../_account-data-policy.js';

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

// v971：冷启首屏包（仅主聚合 + X-VF-Cold-Start: 1）——最多 300 个非案例模板/图库标记源，
// 按稳定顺序分批并行取完整预览批次（固定 previewSelectFields 字段），失败/截断的批次整批不返回；
// 再从这批预览记录推导安全缩略图/显示预览路径，最多 48 条走既有 dataPlan + restrictDataBody 批量签名。
const COLD_START_HEADER = 'X-VF-Cold-Start';
const PACK_MAX_SOURCES = 300;
const PACK_SOURCE_BATCH_SIZE = 100;
const PACK_PREVIEW_PAGE_SIZE = 1000;
const PACK_PREVIEW_MAX_PAGES = 5;
const PACK_BUDGET_MS = 1200;
const PACK_MAX_SIGNATURES = 48;
const PACK_SIGN_EXPIRES_IN = 3600;
const PACK_SMALL_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const PACK_LIBRARY_BUCKET = 'vf-library';
const PACK_SIGNED_URL_PATH_PREFIX = '/storage/v1/object/sign/' + PACK_LIBRARY_BUCKET + '/';
const PACK_PREVIEW_FIELDS = ['id', 'source_file_id', 'preview_path', 'preview_filename', 'preview_mime_type', 'preview_size_bytes', 'width', 'height', 'material_type', 'language', 'sort_order', 'created_at', 'updated_at'];
const PACK_PREVIEW_SELECT = PACK_PREVIEW_FIELDS.join(',');
const PACK_PREVIEW_PATH = '/rest/v1/vf_asset_previews?select=' + PACK_PREVIEW_SELECT + '&order=sort_order.asc,id.asc';
const PACK_SIGN_PATH = '/storage/v1/object/sign/' + PACK_LIBRARY_BUCKET;
const PACK_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp'];
const PACK_GIF_TAG_PREFIX = 'vf:gif-small:v2:';
const PACK_GIF_VIDEO_TAG_PREFIX = 'vf:gif-video:v1:';

function chunkPackIds(items, size) {
  const out = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

function awaitWithin(promise, deadline) {
  const remaining = deadline - Date.now();
  if (!(remaining > 0)) return Promise.resolve({ timedOut: true });
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, remaining);
    Promise.resolve(promise).then(value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ value });
    }, error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ error });
    });
  });
}

function packPreviewRow(row, allowedSourceIds) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  if (row.id === undefined || row.id === null || row.source_file_id === undefined || row.source_file_id === null) return null;
  if (allowedSourceIds && !allowedSourceIds.has(String(row.source_file_id))) return null;
  const out = {};
  for (const field of PACK_PREVIEW_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(row, field)) out[field] = row[field];
  }
  return out;
}

function packSourceTags(source) {
  return Array.isArray(source && source.tags) ? source.tags.map(String) : [];
}

// 从本次授权源清单按固定顺序取非案例模板/图库标记源，最多 300 个
function packCandidateSourceIds(sources) {
  const ids = [];
  const seen = new Set();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source || source.id === undefined || source.id === null) continue;
    const id = String(source.id);
    if (!id || seen.has(id)) continue;
    if (!/^[A-Za-z0-9_.:-]+$/.test(id)) continue;
    const tags = packSourceTags(source);
    if (!tags.includes('vf:kind:gallery') && !tags.includes('vf:kind:template')) continue;
    if (tags.includes('vf:kind:source')) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= PACK_MAX_SOURCES) break;
  }
  return ids;
}

function isSafePackPath(path) {
  if (typeof path !== 'string' || !path || path.length > 1024) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('?') || path.includes('#')) return false;
  if (/[\u0000-\u001f\u007f]/.test(path)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path)) return false; // 外链 / scheme / 盘符
  if (/%2e|%2f|%5c/i.test(path)) return false; // 编码后的 ./.. 或斜杠直接拒绝
  const parts = path.split('/');
  if (!parts.length) return false;
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
    if (part === '__proto__' || part === 'prototype' || part === 'constructor') return false;
  }
  let decoded = path;
  for (let round = 0; round < 6; round += 1) {
    let next;
    try { next = decodeURIComponent(decoded); } catch (_error) { return false; }
    if (/%2e|%2f|%5c/i.test(decoded)) return false;
    if (next === decoded) break;
    decoded = next;
    if (!decoded || decoded.length > 1024) return false;
    if (decoded.startsWith('/') || decoded.includes('\\') || decoded.includes('?') || decoded.includes('#')) return false;
    if (/[\u0000-\u001f\u007f]/.test(decoded)) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(decoded)) return false;
    const decodedParts = decoded.split('/');
    if (decodedParts.length !== parts.length) return false; // 编码斜杠改变层级 = 越界
    for (const part of decodedParts) {
      if (!part || part === '.' || part === '..') return false;
      if (part === '__proto__' || part === 'prototype' || part === 'constructor') return false;
    }
    if (round === 5) return false; // 反复编码不收敛 = 可疑，直接拒绝
  }
  return true;
}

function packImagePath(path) {
  return typeof path === 'string' && /\.(jpe?g|png|webp|gif|avif)$/i.test(path);
}

function packSourceExtension(source, sourcePath) {
  const explicit = String((source && source.source_ext) || '').replace(/^\./, '').toLowerCase();
  if (explicit) return explicit;
  return sourcePath.includes('.') ? sourcePath.split('.').pop().toLowerCase() : '';
}

function packSmallPreviewAllowed(preview) {
  const size = Number(preview && preview.preview_size_bytes);
  return Number.isFinite(size) && size > 0 && size <= PACK_SMALL_PREVIEW_MAX_BYTES;
}

// 与前端 libraryThumbnailPathForPreview 首屏优先路径一致：优先已有 _thumb / poster / 小动图标记，
// fallback 的 preview_path 必须是小尺寸图片、安全相对且不等于任何源文件路径；绝不签源文件/模板 JSON/私有链接。
function packSignablePathForRow(preview, source, sourcePaths) {
  const tags = packSourceTags(source);
  if (tags.includes('模板书签')) return ''; // 书签快照属私有内容，不签
  const isBlockedSourcePath = path => !path || (sourcePaths && sourcePaths.has(path));
  const acceptPreferred = path => (isSafePackPath(path) && packImagePath(path) && !isBlockedSourcePath(path) ? path : '');
  const acceptFallbackPreview = path => (
    packSmallPreviewAllowed(preview)
    && isSafePackPath(path)
    && packImagePath(path)
    && !isBlockedSourcePath(path)
      ? path
      : ''
  );
  const previewPath = typeof preview.preview_path === 'string' ? preview.preview_path : '';
  const previewId = preview.id === undefined || preview.id === null ? '' : String(preview.id);
  const gif = preview.preview_mime_type === 'image/gif' || /\.gif$/i.test(previewPath) || /\.gif$/i.test(String(preview.preview_filename || ''));
  if (gif) {
    const base = previewPath.includes('/') ? previewPath.replace(/\/[^/]+$/, '/') : '';
    if (base && previewId && tags.includes(PACK_GIF_VIDEO_TAG_PREFIX + previewId)) {
      const poster = acceptPreferred(base + '_poster-' + previewId + '.jpg');
      if (poster) return poster;
    }
    if (base && previewId && tags.includes(PACK_GIF_TAG_PREFIX + previewId)) {
      const small = acceptPreferred(base + '_small-' + previewId + '.gif');
      if (small) return small;
    }
    return acceptFallbackPreview(previewPath);
  }
  const sourcePath = typeof source.source_path === 'string' ? source.source_path : '';
  const sourceExt = packSourceExtension(source, sourcePath);
  if (sourcePath && (PACK_IMAGE_EXTENSIONS.includes(sourceExt) || tags.includes('vf:has-thumb:v1'))) {
    const thumb = sourcePath.replace(/\/[^/]+$/, '/_thumb.jpg');
    if (thumb && thumb !== sourcePath) {
      const accepted = acceptPreferred(thumb);
      if (accepted) return accepted;
    }
  }
  if (previewPath && previewId && tags.includes('vf:has-preview-thumbs:v1')) {
    const base = previewPath.includes('/') ? previewPath.replace(/\/[^/]+$/, '/') : '';
    if (base) {
      const accepted = acceptPreferred(base + '_thumb-' + previewId + '.jpg');
      if (accepted) return accepted;
    }
  }
  return acceptFallbackPreview(previewPath);
}

function packSignPaths(rows, sourceById, sourcePaths) {
  const paths = [];
  const seen = new Set();
  for (const row of rows) {
    if (paths.length >= PACK_MAX_SIGNATURES) break;
    const source = sourceById.get(String(row.source_file_id));
    if (!source) continue;
    const path = packSignablePathForRow(row, source, sourcePaths);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

function packSourcePathSet(sources) {
  const paths = new Set();
  (Array.isArray(sources) ? sources : []).forEach(source => {
    const raw = source && source.source_path;
    if (typeof raw !== 'string' || !raw) return;
    paths.add(raw);
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded) paths.add(decoded);
    } catch (_error) {}
  });
  return paths;
}

// 签名 URL 严格限制为当前 Supabase 配置的 HTTPS origin + vf-library 的
// /storage/v1/object/sign/ 路径，且解码后的对象路径必须与本次请求的路径完全一致。
function packSignedUrlForPath(rawUrl, requestedPath, config) {
  if (typeof rawUrl !== 'string' || !rawUrl) return '';
  let baseUrl;
  try { baseUrl = new URL(String(config && config.url || '')); } catch (_error) { return ''; }
  if (baseUrl.protocol !== 'https:') return '';
  let parsed;
  try {
    if (/^https?:\/\//i.test(rawUrl)) {
      parsed = new URL(rawUrl);
    } else {
      let relativePath = rawUrl;
      if (relativePath.startsWith('/storage/v1/object/sign/')) relativePath = relativePath.slice('/storage/v1'.length);
      if (!relativePath.startsWith('/object/sign/' + PACK_LIBRARY_BUCKET + '/')) return '';
      parsed = new URL(baseUrl.origin + '/storage/v1' + relativePath);
    }
  } catch (_error) { return ''; }
  if (parsed.protocol !== 'https:' || parsed.origin !== baseUrl.origin) return '';
  if (parsed.username || parsed.password || parsed.hash) return '';
  if (!parsed.pathname.startsWith(PACK_SIGNED_URL_PATH_PREFIX)) return '';
  let signedObjectPath;
  try { signedObjectPath = decodeURIComponent(parsed.pathname.slice(PACK_SIGNED_URL_PATH_PREFIX.length)); } catch (_error) { return ''; }
  if (signedObjectPath !== requestedPath) return '';
  return parsed.href;
}

async function buildFirstPaintPack(ctx, request, config, fetcher, sources) {
  try {
    const startedAt = Date.now();
    const deadline = startedAt + PACK_BUDGET_MS;
    const candidateIds = packCandidateSourceIds(sources);
    if (!candidateIds.length) return { pack: null };
    const sourceById = new Map();
    (Array.isArray(sources) ? sources : []).forEach(source => {
      if (source && source.id !== undefined && source.id !== null && !sourceById.has(String(source.id))) sourceById.set(String(source.id), source);
    });
    const sourceOrder = new Map(candidateIds.map((id, index) => [id, index]));
    const batches = chunkPackIds(candidateIds, PACK_SOURCE_BATCH_SIZE);
    const plan = dataPlan(ctx, PACK_PREVIEW_PATH, 'GET', config.url, request.headers);
    const fetchBatch = async function(batchIds) {
      try {
        const allowed = new Set(batchIds);
        const rows = [];
        for (let page = 0; page < PACK_PREVIEW_MAX_PAGES; page += 1) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return null;
          const target = new URL(plan.target.href);
          target.searchParams.set('source_file_id', 'in.(' + batchIds.join(',') + ')');
          target.searchParams.set('limit', String(PACK_PREVIEW_PAGE_SIZE));
          target.searchParams.set('offset', String(page * PACK_PREVIEW_PAGE_SIZE));
          const outcome = await awaitWithin(fetcher(target.href, {
            headers: upstreamHeaders(config),
            redirect: 'manual',
            signal: AbortSignal.timeout(Math.max(1, remaining))
          }), deadline);
          if (!outcome || outcome.timedOut || outcome.error) return null;
          const response = outcome.value;
          if (!response || !response.ok) return null;
          const jsonPromise = typeof response.json === 'function' ? response.json().catch(() => null) : Promise.resolve(null);
          const jsonOutcome = await awaitWithin(jsonPromise, deadline);
          if (!jsonOutcome || jsonOutcome.timedOut || jsonOutcome.error) return null;
          const data = jsonOutcome.value;
          if (!Array.isArray(data)) return null;
          for (const raw of data) {
            const row = packPreviewRow(raw, allowed);
            if (!row) return null;
            rows.push(row);
          }
          if (data.length < PACK_PREVIEW_PAGE_SIZE) return { sourceIds: batchIds, rows };
          if (page === PACK_PREVIEW_MAX_PAGES - 1) return null;
        }
        return null;
      } catch (_error) {
        return null;
      }
    };
    const results = await Promise.all(batches.map(fetchBatch));
    const coveredIds = [];
    const rows = [];
    results.forEach(result => {
      if (!result) return;
      coveredIds.push(...result.sourceIds);
      rows.push(...result.rows);
    });
    if (!coveredIds.length) return { pack: null };
    rows.sort((a, b) => {
      const orderA = sourceOrder.has(String(a.source_file_id)) ? sourceOrder.get(String(a.source_file_id)) : 999999;
      const orderB = sourceOrder.has(String(b.source_file_id)) ? sourceOrder.get(String(b.source_file_id)) : 999999;
      if (orderA !== orderB) return orderA - orderB;
      const sortA = Number(a.sort_order) || 0;
      const sortB = Number(b.sort_order) || 0;
      if (sortA !== sortB) return sortA - sortB;
      return String(a.id).localeCompare(String(b.id));
    });
    const signedUrls = {};
    let signFailed = false;
    const sourcePaths = packSourcePathSet(sources);
    const paths = packSignPaths(rows, sourceById, sourcePaths);
    if (paths.length) {
      if (Date.now() >= deadline) {
        signFailed = true;
      } else {
        try {
          const signPlan = dataPlan(ctx, PACK_SIGN_PATH, 'POST', config.url, request.headers);
          const signBody = restrictDataBody(ctx, signPlan, { paths: paths.slice(), expiresIn: PACK_SIGN_EXPIRES_IN });
          const remaining = deadline - Date.now();
          const outcome = await awaitWithin(fetcher(signPlan.target.href, {
            method: 'POST',
            headers: { ...upstreamHeaders(config), 'Content-Type': 'application/json' },
            body: JSON.stringify(signBody),
            redirect: 'manual',
            signal: AbortSignal.timeout(Math.max(1, remaining))
          }), deadline);
          if (outcome && !outcome.timedOut && !outcome.error && outcome.value && outcome.value.ok) {
            const jsonPromise = typeof outcome.value.json === 'function' ? outcome.value.json().catch(() => null) : Promise.resolve(null);
            const jsonOutcome = await awaitWithin(jsonPromise, deadline);
            const data = jsonOutcome && !jsonOutcome.timedOut && !jsonOutcome.error ? jsonOutcome.value : null;
            if (Array.isArray(data)) {
              const requested = new Set(paths);
              for (const item of data) {
                if (!item || item.error) continue;
                const itemPath = item.path === undefined || item.path === null ? '' : String(item.path);
                if (!requested.has(itemPath)) continue;
                const rawUrl = item.signedURL || item.signedUrl || item.url || '';
                const url = packSignedUrlForPath(rawUrl, itemPath, config);
                if (!url) continue;
                signedUrls[itemPath] = url;
              }
              if (Object.keys(signedUrls).length < paths.length) signFailed = true;
            } else {
              signFailed = true;
            }
          } else {
            signFailed = true;
          }
        } catch (_error) {
          signFailed = true;
        }
      }
    }
    return { pack: { sourceIds: coveredIds, rows, signedUrls, signFailed } };
  } catch (_error) {
    return { pack: null };
  }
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
    const sourcesPromise = fetchRows(ctx, 'sources', request, config, fetcher);
    // v971：仅正常主聚合 + 冷启标头才附带首屏包；不读任何客户端路径/参数，预算 1.2s，失败不拖垮主请求
    const packRequested = request.headers.get(COLD_START_HEADER.toLowerCase()) === '1';
    let packPromise = null;
    if (packRequested) {
      packPromise = sourcesPromise.then(async function(sources) {
        const packStartedAt = now();
        const built = await buildFirstPaintPack(ctx, request, config, fetcher, sources);
        return { pack: built && built.pack, packMs: Math.round(now() - packStartedAt) };
      }).catch(function() { return { pack: null, packMs: null }; });
    }
    const [sources, options, favorites, catalogResult] = await Promise.all([
      sourcesPromise,
      fetchRows(ctx, 'options', request, config, fetcher),
      fetchRows(ctx, 'favorites', request, config, fetcher),
      catalogPromise
    ]);
    const dataMs = Math.round(now() - queryStartedAt);
    let firstPaint = null;
    let packMs = null;
    if (packPromise) {
      const packOutcome = await packPromise;
      if (packOutcome) {
        firstPaint = packOutcome.pack || null;
        packMs = Number.isFinite(Number(packOutcome.packMs)) ? Math.round(Number(packOutcome.packMs)) : null;
      }
    }
    // The browser may have started this read before /account-access finished.
    // Bind it to the same verified account and permissions without returning a token.
    const { userId, environment, revision, role, features, maintenance, status } = publicAccess(ctx);
    const payload = {
      version: 967,
      accessScope: { userId, environment, revision, role, features, maintenance, status },
      sources,
      options,
      favorites: favorites.map(row => row && row.preview_id).filter(id => id !== undefined && id !== null),
      catalog: catalogResult.rows,
      catalogFailed: catalogResult.failed === true,
      timing: { authMs, dataMs, ...(packRequested ? { packMs } : {}) }
    };
    if (packRequested) payload.firstPaint = firstPaint;
    return reply(payload);
  } catch (error) {
    return reply({ message: error.status ? error.message : '数据服务暂时不可用' }, error.status || 503);
  }
}

export const onRequest = ({ request, env }) => handleLibraryBootstrap(request, env);
