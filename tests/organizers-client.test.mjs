import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createOrganizerManager } from '../public/organizers.mjs';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t, fetcher) {
  const previous = { document: globalThis.document, fetch: globalThis.fetch, createObjectURL:URL.createObjectURL, revokeObjectURL:URL.revokeObjectURL };
  const downloads = [];
  const objectUrls = [];
  const revokedUrls = [];
  globalThis.document = {
    activeElement: null,
    body:{ appendChild(anchor) { anchor.appended = true; } },
    createElement(tag) {
      assert.equal(tag,'a');
      return {
        href:'', download:'', appended:false,
        click() { downloads.push({href:this.href,filename:this.download,appended:this.appended}); },
        remove() {},
      };
    },
  };
  URL.createObjectURL = blob => { const url = `blob:organizer-test-${objectUrls.length + 1}`; objectUrls.push({url,blob}); return url; };
  URL.revokeObjectURL = url => revokedUrls.push(url);
  globalThis.fetch = fetcher;
  const listeners = new Map();
  const root = {
    html: '', contains: value => !!value,
    querySelector: () => null, querySelectorAll: () => [],
    addEventListener: (name, listener) => listeners.set(name, listener),
    removeEventListener: name => listeners.delete(name),
    get innerHTML() { return this.html; }, set innerHTML(value) { this.html = value; },
    set textContent(value) { this.html = value; },
  };
  const manager = createOrganizerManager({ root, apiBase: 'https://game.example' });
  t.after(() => {
    manager.unmount();
    globalThis.document = previous.document;
    globalThis.fetch = previous.fetch;
    URL.createObjectURL = previous.createObjectURL;
    URL.revokeObjectURL = previous.revokeObjectURL;
  });
  manager.mount();
  function submit(kind, values) {
    const form = { dataset: { organizerForm: kind }, elements: { namedItem: name => ({ value: values[name] }) } };
    form.closest = () => form;
    listeners.get('submit')({ target: form, preventDefault() {}, stopPropagation() {} });
  }
  function click(action, data = {}) {
    const button = { dataset:{organizerAction:action,...data}, disabled:false };
    button.closest = () => button;
    listeners.get('click')({target:button,preventDefault(){},stopPropagation(){}});
  }
  function changeFilter(value) {
    listeners.get('change')({target:{dataset:{organizerFilter:'swaps'},value},stopPropagation(){}});
  }
  return { root, manager, submit, click, changeFilter, downloads, objectUrls, revokedUrls };
}

const organizerA = { id:'a'.repeat(24), label:'North team', createdAt:Date.now(), revokedAt:null };
const organizerB = { id:'b'.repeat(24), label:'Former host', createdAt:Date.now(), revokedAt:Date.now() };
const swap = (id, title, overrides = {}) => ({
  id, title, organizerId:organizerA.id, createdAt:Date.now(), expiresAt:Date.now()+90*86400_000,
  phase:'lobby', paused:false, playerCount:5, giftCount:4, status:'waiting', canExport:false, ...overrides,
});
const emptySwaps = () => Response.json({swaps:[],nextCursor:null});

test('an uncertain server failure retries the same code request and keeps the master out of markup', async t => {
  const requests = [];
  let creates = 0;
  const { root, manager, submit } = setup(t, async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    if (url.endsWith('/list')) return Response.json({ organizers: [] });
    if (url.endsWith('/swaps')) return emptySwaps();
    if (++creates === 1) return Response.json({ error: { message: 'Temporary service error' } }, { status: 500 });
    return Response.json({ organizer: { id: 'a'.repeat(24), label: 'Team host', createdAt: Date.now(), revokedAt: null }, code: 'weo_' + 'b'.repeat(64) }, { status: 201 });
  });
  submit('unlock', { masterCode: 'private-test-master' });
  await tick();
  assert.match(root.html, /Generate host code/);
  assert.ok(!root.html.includes('private-test-master'));
  submit('create', { label: 'Team host' });
  await tick();
  assert.match(root.html, /Retry code generation/);
  submit('create', { label: 'Team host' });
  await tick();
  const attempts = requests.filter(item => item.url.endsWith('/create'));
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].body.requestId, attempts[1].body.requestId);
  assert.match(root.html, /weo_b{64}/);
  for (const { options } of requests) {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
  }
  manager.unmount();
  assert.equal(root.html, '');
});

test('leaving the owner screen aborts requests and ignores a late credential-bearing response', async t => {
  let finishCreate;
  let signal;
  const { root, manager, submit } = setup(t, async (url, options) => {
    if (url.endsWith('/list')) return Response.json({ organizers: [] });
    if (url.endsWith('/swaps')) return emptySwaps();
    signal = options.signal;
    return new Promise(resolve => { finishCreate = resolve; });
  });
  submit('unlock', { masterCode: 'private-test-master' });
  await tick();
  submit('create', { label: 'Team host' });
  await tick();
  manager.unmount();
  assert.equal(signal.aborted, true);
  finishCreate(Response.json({ organizer: { id: 'a'.repeat(24), label: 'Team host', createdAt: Date.now(), revokedAt: null }, code: 'weo_' + 'c'.repeat(64) }, { status: 201 }));
  await tick();
  assert.equal(root.html, '');
  manager.mount();
  assert.match(root.html, /Unlock organizer tools/);
  assert.ok(!root.html.includes('weo_'));
  manager.unmount();
});

test('unlock loads all swaps and filters send omitted, null, or exact organizer IDs in POST bodies', async t => {
  const requests=[];
  const {root,submit,click,changeFilter}=setup(t,async(url,options)=>{
    const body=JSON.parse(options.body);requests.push({url,options,body});
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA,organizerB]});
    if(!Object.hasOwn(body,'organizerId'))return Response.json({swaps:[swap('all-room','Team <winter> swap')],nextCursor:null});
    if(body.organizerId===null)return Response.json({swaps:[swap('my-room','My own exchange',{organizerId:null})],nextCursor:null});
    return Response.json({swaps:[swap('code-room',body.organizerId===organizerB.id?'Former host exchange':'North exchange',{organizerId:body.organizerId})],nextCursor:null});
  });
  submit('unlock',{masterCode:' private-master-with-spaces '});await tick();
  const first=requests.find(item=>item.url.endsWith('/swaps'));
  assert.equal(Object.hasOwn(first.body,'organizerId'),false);
  assert.equal(first.body.masterCode,' private-master-with-spaces ');
  assert.match(root.html,/Team &lt;winter&gt; swap/);
  assert.match(root.html,/Former host \(revoked\)/);
  assert.match(root.html,/Waiting for gifts/);
  assert.match(root.html,/5 people · 4 gifts/);
  click('view-swaps',{organizerId:organizerA.id});await tick();
  assert.equal(requests.at(-1).body.organizerId,organizerA.id);
  assert.match(root.html,/North exchange/);
  changeFilter('master');await tick();
  assert.equal(requests.at(-1).body.organizerId,null);
  assert.match(root.html,/My own exchange/);
  changeFilter(`organizer:${organizerB.id}`);await tick();
  assert.equal(requests.at(-1).body.organizerId,organizerB.id);
  assert.match(root.html,/Former host · code revoked/);
  changeFilter('all');await tick();
  assert.equal(Object.hasOwn(requests.at(-1).body,'organizerId'),false);
  assert.ok(!root.html.includes('private-master-with-spaces'));
  for(const request of requests){
    assert.equal(request.options.method,'POST');assert.equal(request.options.credentials,'omit');assert.equal(request.options.redirect,'error');assert.equal(request.options.cache,'no-store');
    assert.ok(!request.url.includes('private-master'));
  }
});

test('pagination retains the filter, merges repeated swap IDs, and refresh resets to current first-page statuses', async t=>{
  const requests=[];let refreshed=false;
  const {root,submit,click,changeFilter}=setup(t,async(url,options)=>{
    const body=JSON.parse(options.body);requests.push({url,body});
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA]});
    if(body.cursor==='page-two')return Response.json({swaps:[swap('two','Second updated',{status:'paused',paused:true}),swap('three','Third swap',{status:'chaos',phase:'chaos'})],nextCursor:null});
    return Response.json({swaps:[swap('one','First swap',{status:refreshed?'complete':'playing',phase:refreshed?'finished':'playing',canExport:refreshed}),swap('two','Second swap')],nextCursor:'page-two'});
  });
  submit('unlock',{masterCode:'test-master'});await tick();
  changeFilter(`organizer:${organizerA.id}`);await tick();
  click('more-swaps');await tick();
  assert.equal(requests.at(-1).body.cursor,'page-two');
  assert.equal(requests.at(-1).body.organizerId,organizerA.id);
  assert.match(root.html,/Showing 3 swaps/);
  assert.match(root.html,/Second updated/);assert.ok(!root.html.includes('<h3>Second swap</h3>'));
  assert.match(root.html,/Paused/);assert.match(root.html,/Chaos finish/);
  assert.ok(!root.html.includes('Load more swaps'));
  refreshed=true;click('refresh-swaps');await tick();
  assert.equal(Object.hasOwn(requests.at(-1).body,'cursor'),false);
  assert.equal(requests.at(-1).body.organizerId,organizerA.id);
  assert.match(root.html,/Complete/);assert.match(root.html,/Download CSV/);
  assert.ok(!root.html.includes('Third swap'));
});

test('changing filters aborts the earlier list and discards its late response',async t=>{
  let firstSignal;let finishFirst;
  const {root,submit,changeFilter}=setup(t,async(url,options)=>{
    const body=JSON.parse(options.body);
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA,organizerB]});
    if(body.organizerId===organizerA.id){firstSignal=options.signal;return new Promise(resolve=>{finishFirst=resolve;});}
    if(body.organizerId===organizerB.id)return Response.json({swaps:[swap('new','Current filter result',{organizerId:organizerB.id})],nextCursor:null});
    return emptySwaps();
  });
  submit('unlock',{masterCode:'test-master'});await tick();
  changeFilter(`organizer:${organizerA.id}`);await tick();
  changeFilter(`organizer:${organizerB.id}`);await tick();
  assert.equal(firstSignal.aborted,true);
  assert.match(root.html,/Current filter result/);
  finishFirst(Response.json({swaps:[swap('old','Stale filter result')],nextCursor:null}));await tick();
  assert.ok(!root.html.includes('Stale filter result'));
  assert.match(root.html,/Current filter result/);
});

test('CSV downloads use protected POST, prevent duplicate clicks, and revoke the temporary URL',async t=>{
  const requests=[];let finishDownload;
  const complete=swap('complete-room','Winter / team party',{phase:'finished',status:'complete',canExport:true});
  const {root,submit,click,downloads,objectUrls,revokedUrls}=setup(t,async(url,options)=>{
    requests.push({url,options,body:JSON.parse(options.body)});
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA]});
    if(url.endsWith('/swaps'))return Response.json({swaps:[complete,swap('waiting-room','Not ready')],nextCursor:null});
    return new Promise(resolve=>{finishDownload=resolve;});
  });
  submit('unlock',{masterCode:'never-in-url'});await tick();
  click('export-swap',{organizerSwapId:'waiting-room'});
  assert.equal(requests.filter(item=>item.url.endsWith('/export')).length,0);
  click('export-swap',{organizerSwapId:complete.id});click('export-swap',{organizerSwapId:complete.id});await tick();
  const exports=requests.filter(item=>item.url.endsWith('/export'));
  assert.equal(exports.length,1);
  assert.equal(exports[0].url,'https://game.example/api/organizers/swaps/complete-room/export');
  assert.deepEqual(exports[0].body,{masterCode:'never-in-url'});
  assert.equal(exports[0].options.credentials,'omit');assert.equal(exports[0].options.redirect,'error');
  assert.equal(exports[0].options.headers.Accept,'text/csv');
  finishDownload(new Response('Gift,From,To\r\nMug,Maya,Alex\r\n',{headers:{'Content-Type':'text/csv; charset=utf-8'}}));await tick();
  assert.equal(downloads.length,1);assert.equal(downloads[0].appended,true);
  assert.equal(downloads[0].filename,'white-elephant-Winter-team-party.csv');
  assert.match(objectUrls[0].blob.type,/^text\/csv(?:;|$)/);
  assert.ok(!root.html.includes('never-in-url'));
  await new Promise(resolve=>setTimeout(resolve,2100));
  assert.deepEqual(revokedUrls,[objectUrls[0].url]);
});

test('locking aborts a pending CSV request and ignores the late download body',async t=>{
  let signal;let finishDownload;
  const {root,submit,click,downloads,objectUrls}=setup(t,async(url,options)=>{
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA]});
    if(url.endsWith('/swaps'))return Response.json({swaps:[swap('done','Finished',{status:'complete',canExport:true})],nextCursor:null});
    signal=options.signal;return new Promise(resolve=>{finishDownload=resolve;});
  });
  submit('unlock',{masterCode:'private-master'});await tick();
  click('export-swap',{organizerSwapId:'done'});await tick();
  click('lock');
  assert.equal(signal.aborted,true);
  finishDownload(new Response('Gift,From,To\r\n',{headers:{'Content-Type':'text/csv'}}));await tick();
  assert.equal(downloads.length,0);assert.equal(objectUrls.length,0);
  assert.match(root.html,/Unlock organizer tools/);assert.ok(!root.html.includes('Finished'));
});

test('an invalid export response is not downloaded and leaves a visible retry error',async t=>{
  const {root,submit,click,downloads,objectUrls}=setup(t,async(url)=>{
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA]});
    if(url.endsWith('/swaps'))return Response.json({swaps:[swap('done','Finished',{status:'complete',canExport:true})],nextCursor:null});
    return new Response('<html>Service unavailable</html>',{headers:{'Content-Type':'text/html'}});
  });
  submit('unlock',{masterCode:'test-master'});await tick();
  click('export-swap',{organizerSwapId:'done'});await tick();
  assert.equal(downloads.length,0);assert.equal(objectUrls.length,0);
  assert.match(root.html,/CSV download couldn’t be confirmed/);
  assert.match(root.html,/Download CSV/);
});

test('unmount aborts pending swap loading and remount starts locked without stale room metadata',async t=>{
  let signal;let finishList;
  const {root,manager,submit}=setup(t,async(url,options)=>{
    if(url.endsWith('/list'))return Response.json({organizers:[organizerA]});
    signal=options.signal;return new Promise(resolve=>{finishList=resolve;});
  });
  submit('unlock',{masterCode:'test-master'});await tick();
  manager.unmount();assert.equal(signal.aborted,true);
  finishList(Response.json({swaps:[swap('late','Late room details')],nextCursor:null}));await tick();
  assert.equal(root.html,'');
  manager.mount();assert.match(root.html,/Unlock organizer tools/);assert.ok(!root.html.includes('Late room details'));
});
