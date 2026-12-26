import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const slice=(a,b)=>app.slice(app.indexOf(a),app.indexOf(b,app.indexOf(a)));
function createModal() {
  const requests=[], pending=new Map(), images=[];
  const state={session:{user:{id:'dev'}},lang:'zh',supabase:{},libraryPreviewUrls:{},libraryPreviewUrlSignedAt:{}};
  const host={isConnected:true,classList:{add(){},remove(){}},replaceChildren(node){this.node=node;}};
  const doc={
    getElementById:()=>null,
    createElement(tag){const node={tag,style:{}};if(tag==='img')images.push(node);return node;}
  };
  const context={
    state,document:doc,isBookmarkSource:()=>false,syncPageScrollLock:()=>{},
    signLibraryPreviewUrls([path]){
      requests.push(path);
      return new Promise(resolve=>pending.set(path,()=>{
        state.libraryPreviewUrls[path]='https://assets.invalid/'+path;
        resolve();
      }));
    }
  };
  const handlers=vm.runInNewContext(
    slice('  let libraryDetailRead = 0;', '  function openLibraryDetailModal(')+
    slice('  function closeLibraryDetailModal() {', '  /* ── 模板快捷书签')+
    '\n;({loadLibraryDetailPreview,closeLibraryDetailModal})',context);
  const open=path=>handlers.loadLibraryDetailPreview(host,{source:{title:path},preview:{preview_path:path},thumbUrl:'small.jpg',url:''});
  return {open,close:handlers.closeLibraryDetailModal,state,requests,pending,images,host};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('图库封面先到：详情等完整图签名与实际加载，不能把小图放大当成大图',async()=>{
  const h=createModal();
  const first=h.open('full.jpg');
  assert.deepEqual(h.requests,['full.jpg']);
  assert.equal(h.images.length,0);
  h.pending.get('full.jpg')();
  await tick();
  assert.equal(h.images[0].src,'https://assets.invalid/full.jpg');
  assert.equal(h.host.node,undefined);
  h.images[0].onload();
  await first;
  assert.equal(h.host.node,h.images[0]);
});

test('图库详情：关闭、切换账号或打开另一张，迟到的图片都不能覆盖当前内容',async()=>{
  for (const action of ['close','switch','next']) {
    const h=createModal();
    const first=h.open('first.jpg');
    h.pending.get('first.jpg')();
    await tick();
    if(action==='close')h.close();
    if(action==='switch')h.state.session.user.id='other';
    if(action==='next'){
      const second=h.open('second.jpg');
      h.pending.get('second.jpg')();
      await tick();
      h.images[1].onload();
      await second;
    }
    h.images[0].onload();
    await first;
    assert.equal(h.host.node,action==='next'?h.images[1]:undefined);
  }
});
test('图库详情：原图失败后有重试入口；不误用旧签名',async()=>{
  const h=createModal();
  const first=h.open('detail.jpg');
  h.pending.get('detail.jpg')(); await tick();
  h.images[0].onerror();
  await first;
  assert.equal(h.host.node.tag,'button');
  assert.equal(h.state.libraryPreviewUrlSignedAt['detail.jpg'],0);
  h.host.node.onclick();
  assert.deepEqual(h.requests,['detail.jpg','detail.jpg']);
  h.pending.get('detail.jpg')(); await tick();
  h.images[1].onload(); await tick();
  assert.equal(h.host.node,h.images[1]);
});
