import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const noop = () => {};
function createLibrary() {
  const el = { hidden: true, classList: {remove:noop,add:noop,toggle:noop}, dataset:{},
    querySelector:()=>null,querySelectorAll:()=>[],innerHTML:'',style:{} };
  const grid = { ...el }, status = { ...el };
  const stored = new Map();
  const storage = {getItem:k=>stored.get(k), setItem:(k,v)=>stored.set(k,v),removeItem:k=>stored.delete(k)};
  const window = {addEventListener:noop};
  const document = {addEventListener:noop, querySelector:()=>null, querySelectorAll:()=>[], head:{append:noop},
    createElement:()=>({}), getElementById:id=>({'recognize-progress':el,'library-grid':grid,'library-status':status})[id]||null};
  const context = {window,document,localStorage:storage,sessionStorage:storage,noop,console,
    location:{hostname:'localhost'},requestAnimationFrame:noop,setTimeout,clearTimeout,URL};
  runInNewContext(source.slice(0,source.lastIndexOf('})();'))+`
    Object.assign(state,{localPreview:true,lang:'zh',route:'library',libraryDataLoaded:true,
      session:{user:{id:'tester'},access_token:'mock'}});
    // Exercise the real matching, loading, grouping and status functions. Skip DOM bindings.
    renderLibraryExpansionChips=wireLibraryCards=bindLibraryInfiniteScroll=renderLibraryInspector=
      scheduleAutoplayVideoSweep=renderLibraryPendingUploadCards=rememberRenderedLibraryPreviewImages=
      restoreRememberedLibraryPreviewImages=hydrateLibraryTemplateDimension=noop;
    renderLibraryCard=item=>'<article>'+item.preview.id+'</article>';
    materialCatalogTypeNames=()=>['开机海报','弹窗'];
    materialCatalogSubNameTypes=term=>term==='弹层'?['弹窗']:[];
    window.qa={state,renderRecognizeProgress,loadAllPreviewAiTags,recognizeProgressInfo,refreshRecognizeProgress,
      loadPreviewAiTagsForSource, applyLibraryQueryExpansion,resetLibraryStateForAccountSwitch,
      setVocabulary:rows=>{fillTagVocabularyIndex(rows);tagVocabularyReady=true},
      search:(query, terms=[], origin=query)=>{
        state.libraryFilters.query=query;
        libraryExpansionTerms=terms;
        libraryExpansionLastQuery=origin;
        renderLibraryGrid();
        return state.libraryItems.map(it=>it.preview.id);
      }};
  })();`,context);
  const qa=window.qa;
  const {state}=qa;
  const project = (id,extra={})=>({id,title:'Project '+id,tags:['vf:kind:source','C端'],source_path:'',...extra});
  const preview = (id,source_file_id,extra={})=>({id,source_file_id,preview_path:id+'.jpg',preview_filename:id+'.jpg',
    material_type:'开机海报',width:1000,height:2168,sort_order:1,...extra});
  const row = (id,extra={})=>({preview_id:id,source_file_id:'a',status:'success',ai_tags:[],...extra});
  state.librarySources=[project('a')];
  return {...qa,bar:el,status,stored,project,preview,row,ids:(...args)=>[...qa.search(...args)]};
}
function table(respond) {
  return {from(name){
    assert.equal(name,'vf_preview_ai_tags');
    let offset=0;
    return {select(){return this},order(){return this},eq(){return this},range(start){offset=start;return this},
      then(done,fail){return Promise.resolve().then(()=>respond(offset)).then(done,fail)}};
  }};
}

test('预览已命中缓存，标签的两页分别到达，1942 和 942 都不能被显示为待识别',async()=>{
  const h=createLibrary();
  const previews=Array.from({length:1942},(_,i)=>h.preview(String(i),'a'));
  h.state.libraryPreviews=previews;
  const rows=previews.map(p=>h.row(p.id));
  const calls=[];
  h.state.supabase=table(from=>{
    calls.push(from);
    h.renderRecognizeProgress();
    assert.equal(h.bar.hidden,true);
    assert.equal(h.state.previewAiTagsByPreviewId.size,0);
    return {data:rows.slice(from,from+1000)};
  });
  await h.loadAllPreviewAiTags();
  h.renderRecognizeProgress();
  assert.deepEqual(calls,[0,1000]);
  assert.equal(h.state.previewAiTagsByPreviewId.size,1942);
  assert.equal(h.state.libraryTagSnapshotReady,true);
  assert.equal(h.bar.hidden,true);
  assert.equal(h.bar.innerHTML,'');
});

test('部分失败、无权限、加载中不推算待识别量；确实少一条时给出短提示',async()=>{
  const h=createLibrary();
  h.state.libraryPreviews=[h.preview('missing','a',{preview_filename:'example-file.png'})];
  h.state.supabase=table(from=>from?{error:new Error('timeout')}:{data:Array.from({length:1000},(_,i)=>h.row(i))});
  await assert.rejects(h.loadAllPreviewAiTags(),/timeout/);
  assert.equal(h.state.previewAiTagsByPreviewId.size,0);
  assert.equal(h.recognizeProgressInfo().visible,false);
  h.state.supabase=table(()=>({error:new Error('vf_preview_ai_tags unavailable')}));
  await h.loadAllPreviewAiTags();
  assert.equal(h.recognizeProgressInfo().visible,false);
  h.state.supabase=table(()=>({data:[]}));
  await h.loadAllPreviewAiTags();
  h.state.libraryHydrationFailed=['previews'];
  assert.equal(h.recognizeProgressInfo().visible,false);
  h.state.libraryHydrationFailed=[];
  h.state.libraryHydrationPromise=Promise.resolve();
  assert.equal(h.recognizeProgressInfo().visible,false);
  h.state.libraryHydrationPromise=null;
  h.renderRecognizeProgress();
  assert.match(h.bar.innerHTML,/AI 标签 · 1 张待识别/);
  assert.doesNotMatch(h.bar.innerHTML,/example-file|Project a|排队/);
});

test('轮询不覆盖并发手改的标签，也不保留已被删除的旧行',async()=>{
  const h=createLibrary(), map=h.state.previewAiTagsByPreviewId;
  map.set('gone',h.row('gone'));
  map.set('editable',h.row('editable'));
  h.state.supabase=table(()=>{
    map.set('editable',h.row('editable',{manual_tags:['人工补充']}));
    return {data:[h.row('editable')]};
  });
  await h.loadAllPreviewAiTags();
  assert.equal(h.state.previewAiTagsByPreviewId.has('gone'),false);
  assert.deepEqual(h.state.previewAiTagsByPreviewId.get('editable').manual_tags,['人工补充']);
});

test('内容替换后不沿用旧图的成功状态，旧三段内容标识仍可兼容',async()=>{
  const h=createLibrary();
  h.state.libraryPreviews=[h.preview('x','a')];
  h.state.libraryTagSnapshotReady=true;
  h.state.previewAiTagsByPreviewId.set('x',h.row('x',{content_key:'x.jpg|0|old'}));
  assert.equal(h.recognizeProgressInfo().visible,false);
  h.state.libraryPreviews[0].preview_size_bytes=18;
  assert.equal(h.recognizeProgressInfo().remaining,1);
});

test('逐图动效、人工动效、英文词表、子类别能直接定位命中的非封面图',()=>{
  const h=createLibrary();
  const {state}=h;
  Object.assign(state.libraryFilters,{kind:'source',tag1:'C端',tag2:'弹窗'});
  state.libraryPreviews=[h.preview('cover','a'),h.preview('second','a',{material_type:'弹窗'}),h.preview('third','a',{material_type:'弹窗'})];
  state.previewAiTagsByPreviewId.set('second',h.row('second',{effect_tags:['闪烁'],ai_tags:['咖啡']}));
  state.previewAiTagsByPreviewId.set('third',h.row('third',{manual_effect_tags:['光晕'],manual_tags:['kiki']}));
  h.setVocabulary([{name_zh:'咖啡',name_en:'coffee',related:['黑咖']}]);
  assert.deepEqual(h.ids('闪烁'),['second']);
  assert.deepEqual(h.ids('光晕'),['third']);
  assert.deepEqual(h.ids('coffee'),['second']);
  assert.deepEqual(h.ids('黑咖'),['second']);
  assert.deepEqual(h.ids('弹层'),['second','third']);
  assert.deepEqual(h.ids('kiki 闪烁'),[]);
  state.libraryFilters.tag2='开机海报';
  assert.deepEqual(h.ids('闪烁'),[]);
});

test('AI 关联词和近似匹配不能绕开平台、国家、收藏或隐藏成员',()=>{
  const h=createLibrary();
  const {state}=h;
  state.libraryOptions=[{id:'kw',name_zh:'科威特'},{id:'sa',name_zh:'沙特'}];
  const add=(id,country,platform='C端')=>h.project(id,{country_id:country,tags:['vf:kind:source',platform]});
  state.librarySources=[add('a','kw'),add('b','sa'),add('c','kw','B端'),add('d','kw'),add('e','kw')];
  state.libraryPreviews=state.librarySources.map(s=>h.preview(s.id,s.id));
  for (const p of state.libraryPreviews) state.previewAiTagsByPreviewId.set(p.id,h.row(p.id,{ai_tags:['餐桌']}));
  state.libraryFavorites=new Set(['a','b','c','e']);
  state.libraryBookmarkMemberIds=new Set(['e']);
  Object.assign(state.libraryFilters,{kind:'source',tag1:'C端',tag2:'开机海报',favorites:true,selectedCountries:['科威特']});
  assert.deepEqual(h.ids('餐桌'),['a']);
  assert.deepEqual(h.ids('家具',['餐桌']),['a']);
  assert.deepEqual(h.ids('桌子'),['a']);
  assert.deepEqual(h.ids('家具',['餐桌'],'过时的词'),[]);
  h.stored.set('vf_library_search_exact_only_v1','1');
  assert.deepEqual(h.ids('家具',['餐桌']),[]);
  assert.deepEqual(h.ids('餐桌'),['a']);
});

test('仅看收藏时项目封面必须取自收藏，不能回到未收藏的默认封面',()=>{
  const h=createLibrary();
  h.state.libraryPreviews=[h.preview('cover','a'),h.preview('fav','a')];
  h.state.libraryFavorites=new Set(['fav']);
  h.state.libraryFilters.favorites=true;
  assert.deepEqual(h.ids(''),['fav']);
  assert.deepEqual(h.ids('Project'),['fav']);
});
