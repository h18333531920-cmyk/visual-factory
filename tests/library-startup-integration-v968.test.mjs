import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { handleLibraryBootstrap } from '../functions/api/library-bootstrap.js';

const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const uid = '12345678-1234-4123-9123-123456789123';
const profile = { userId:uid, status:'active', role:'admin', environment:'test', maintenance:true, revision:1, features:['library','static'] };
const session = {user:{id:uid},access_token:'test-session',expires_at:Math.floor(Date.now()/1000)+600};
const noop = () => {};
const storage = {getItem:()=>null, setItem:noop, removeItem:noop};
function gate() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return {promise, release};
}

// Start without an access snapshot, just as on a browser reload. Exercise the
// real API handler, including its policy checks, against an in-memory account.
function harness() {
  const auth = gate(), network = gate(), calls = [], painted = new Set();
  let access = null, token = '';
  const env = {
    VF_ACCESS_DB: { prepare:()=>({first: async()=>({configured:true}),bind:()=>({first:async()=>({
      user_id:uid, role:'admin', status:'active', revision:1, features_json:JSON.stringify(profile.features)
    })})}) },
    SUPABASE_SERVICE_ROLE_KEY:'dummy', SUPABASE_ANON_KEY:'dummy', SUPABASE_URL:'https://db.invalid'
  };
  const fetcher = async url => {
    const path = new URL(url).pathname;
    if (path === '/auth/v1/user') return Response.json({id:uid});
    if (path.endsWith('/vf_source_files')) return Response.json([{id:'s',owner_name:'example',owner_contact:null,download_link:null,project_note:null}]);
    return Response.json([]);
  };
  const api = {auth:{getSession:async()=>({data:{session:structuredClone(session)}})}};
  const client = async (url,opts) => {
    calls.push('lists');
    await network.promise;
    return handleLibraryBootstrap(new Request('https://asset-gallery-test.visual-factory.pages.dev'+url,opts),env,fetcher);
  };
  const vf = {enabled:true,getToken:()=>token,saveToken:s=>{token=s;},headers:()=>({Authorization:'Bearer '+token}),
    refresh:async()=>{calls.push('auth');await auth.promise;access={...profile};return access;},
    maintenance:()=>!!access?.maintenance, can:()=>!!access, snapshot:()=>access};
  const document = {addEventListener:noop,querySelectorAll:()=>[],querySelector:()=>null,getElementById:()=>null,createElement:()=>({}),head:{append:noop}};
  const window = {innerWidth:1200,innerHeight:799,VFAccountAccess:vf,fetch:client,addEventListener:noop,setTimeout};
  const ctx = {window,document,console,localStorage:storage,sessionStorage:storage,api,calls,painted,
    location:{hash:'#library',hostname:'asset-gallery-test.visual-factory.pages.dev',search:''},
    noop, setTimeout,clearTimeout,AbortSignal,AbortController,URL,URLSearchParams,performance};
  vm.runInNewContext(app.slice(0,app.lastIndexOf('})();'))+`
    state.supabase = api;
    state.localPreview = false;
    logAssetEvent = setDeveloperBallVisibility = syncInterfaceModeControl = setInterfaceMode = noop;
    ensureCaseActivityOptions = async () => false;
    applyMaterialCatalogBootstrapRow = refreshMaterialCatalogForCases = noop;
    showApp = () => { state.route = 'library'; calls.push('app'); };
    updateLibraryCardImages = items => items.forEach(i=>painted.add(i.preview.id));
    scheduleAutoplayVideoSweep = noop;
    window.audit = { state, restoreSession, loadLibraryBootstrapLists, signVisibleLibraryUrls };
  })();`, ctx);
  return { ...window.audit, api, auth, network, calls, painted, document, vf };
}

for (const early of [true,false]) {
  test('v968 startup uses exactly one verified list read when permissions arrive '+(early?'last':'first'), async () => {
    const h = harness();
    const start = h.restoreSession();
    if (early) h.network.release();
    await new Promise(resolve=>setImmediate(resolve));
    assert.ok(h.calls.includes('lists') && h.calls.includes('auth'));
    assert.equal(h.calls.includes('app'),false);
    assert.equal(h.state.librarySources.length,0);
    h.auth.release();
    await start;
    const read = h.loadLibraryBootstrapLists(()=>true);
    h.network.release();
    await read;
    assert.equal(h.calls.filter(c=>c==='lists').length,1);
    assert.equal(h.state.librarySources[0].id,'s');
  });
}

test('v968 discards the initial request on a permission revision change', async () => {
  const h = harness();
  const start = h.restoreSession();
  h.auth.release();
  await start;
  h.vf.snapshot().revision=2;
  h.network.release();
  await h.loadLibraryBootstrapLists(()=>true);
  assert.equal(h.calls.filter(c=>c==='lists').length,2);
  assert.equal(h.state.librarySources.length,0);
});

function accessClient({token = 'one', search = '', hash = '#library', status = 200} = {}) {
  const records = new Map([['vf_access_token',token]]);
  const seen = [];
  const lists = [];
  const accessStorage = {
    getItem:key=>records.get(key) || null, setItem:(key,value)=>records.set(key,value),
    removeItem:key=>records.delete(key)
  };
  const window = {
    addEventListener:noop,
    fetch:async (url,init)=>{
      if (url === '/api/library-bootstrap') {
        lists.push(init);
        return Response.json({version:967}, {status});
      }
      assert.equal(url, '/api/account-access');
      assert.equal(init.cache,'no-store');
      seen.push(init.headers.Authorization);
      return Response.json({userId: uid,status:'active',maintenance:false}, {status});
    }
  };
  vm.runInNewContext(readFileSync(new URL('../public/account-access.js',import.meta.url),'utf8'), {
    window, document:{addEventListener:noop}, setInterval:noop, sessionStorage:storage,
    localStorage:accessStorage, AbortSignal, URLSearchParams, location:{hostname:'asset-gallery-test.visual-factory.pages.dev',hash,search}
  });
  return {access:window.VFAccountAccess, seen, lists};
}

test('only explicit library visits can consume an early list read, once and under the same token', async () => {
  const h=accessClient();
  assert.equal(h.lists.length,1);
  assert.equal(h.lists[0].cache,'no-store');
  assert.equal(h.lists[0].headers.Authorization,'Bearer one');
  assert.equal((await h.access.takeInitialLibraryRead()).status,200);
  assert.equal(h.access.takeInitialLibraryRead(),null);
  assert.equal(h.access.snapshot(),null);
  const changed=accessClient();
  changed.access.saveToken('two');
  assert.equal(changed.access.takeInitialLibraryRead(),null);
  for(const options of [{token:''},{hash:'#home'},{hash:'#static'},{search:'?vfLegacy=1'},{search:'?vfBaseline=1'}]){
    assert.equal(accessClient(options).lists.length,0);
  }
});

test('initial access waits for session restoration before applying a live result, and is never reused on refresh', async () => {
  const {access,seen} = accessClient();
  assert.equal(seen.length,1);
  assert.equal(access.snapshot(),null);
  await Promise.all([access.refresh(), access.refresh()]);
  assert.equal(access.snapshot().userId,uid);
  assert.equal(seen.length,1);
  await access.refresh();
  assert.equal(seen.length,2);
});

test('changed token invalidates startup verification and a denied check cannot unlock the page', async () => {
  const {access,seen} = accessClient();
  access.saveToken('two');
  await access.refresh();
  assert.deepEqual(seen,['Bearer one','Bearer two']);
  const rejected=accessClient({status:401});
  await assert.rejects(rejected.access.refresh(),{status:401});
  assert.equal(rejected.access.snapshot(),null);
  const interrupted=accessClient();
  const pending=interrupted.access.refresh();
  interrupted.access.saveToken('');
  await assert.rejects(pending,/账号已切换/);
  assert.equal(interrupted.access.snapshot(),null);
});

test('login form, other tools and comparison modes do not trigger early access', () => {
  for (const options of [{token:''},{hash:'#static'},{search:'?vfBaseline=1'},{search:'?vfLegacy=1'}]) {
    assert.equal(accessClient(options).seen.length,0);
  }
});

function imageGrid() {
  const h = harness();
  const items = Array.from({length:30},(_,i)=>({source:{id:String(i),tags:['vf:kind:source']},preview:{source_file_id:String(i),id:String(i),preview_path:i+'.jpg'}}));
  h.state.session=structuredClone(session);
  h.state.librarySources=items.map(i=>i.source);
  const cards=items.map(({preview},i)=>({dataset:{previewId:preview.id},getBoundingClientRect:()=>({width:130,height:390,top:i*400,bottom:i*400+390,left:0,right:130})}));
  h.document.getElementById=id=>id==='library-grid'?{querySelectorAll:()=>cards}:null;
  h.api.storage={from:()=>({createSignedUrls:async paths=>{
    await h.network.promise;
    return {data:paths.map(path=>({path,signedUrl:'mock://'+path}))};
  }})};
  return {...h,items};
}

test('v968 signs the next rows even if the viewport is fully cached', async () => {
  const h = imageGrid();
  for (const path of ['0.jpg','1.jpg']) {
    h.state.libraryPreviewUrls[path]='mock://'+path;
    h.state.libraryPreviewUrlSignedAt[path]=Date.now();
  }
  h.network.release();
  await h.signVisibleLibraryUrls(h.items,{grid:true});
  assert.equal(Object.keys(h.state.libraryPreviewUrls).length,30);
  assert.equal(h.painted.size,30);
});

test('v968 opening a project during a grid request does not cancel the grid', async () => {
  const h = imageGrid();
  const grid = h.signVisibleLibraryUrls(h.items,{grid:true});
  const popup = h.signVisibleLibraryUrls([h.items[16]]);
  h.network.release();
  await Promise.all([grid,popup]);
  assert.equal(h.painted.size,30);
  assert.equal(Object.keys(h.state.libraryPreviewUrls).length,30);
});
