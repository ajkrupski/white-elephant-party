// Exercise an actual HTTP deployment with synthetic data. Credentials arrive on
// stdin, stay in memory, and are never included in output or command arguments.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

const terminal = process.stdin.isTTY;
const input = await new Promise((resolve, reject) => {
  let text = '';
  if (terminal) process.stdin.setRawMode(true);
  process.stderr.write('Ready for smoke-test JSON on stdin (input is hidden).\n');
  process.stdin.setEncoding('utf8');
  const listener = chunk => {
    text += chunk;
    if (text.includes('\n') || text.includes('\r')) {
      process.stdin.off('data', listener);
      if (terminal) process.stdin.setRawMode(false);
      process.stdin.pause();
      try { resolve(JSON.parse(text)); } catch { reject(new Error('Invalid smoke-test configuration')); }
    }
  };
  process.stdin.on('data', listener);
});
const { base = 'http://127.0.0.1:4173', hostKey = 'local-party-host', origin, mode = 'classic' } = input;
assert.ok(['classic', 'chaos'].includes(mode));
const phrase = 'synthetic party ' + randomUUID();
const q = value => '"' + String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n').replaceAll('\r', '\\r') + '"';
async function request(method, pathname, body, token, expected = 200) {
  let status, text;
  const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(origin ? { Origin: origin } : {}) };
  if (base.startsWith('https://') && process.platform === 'win32') {
    const config = ['silent','show-error','max-time = 45','url = '+q(base+pathname),'request = '+q(method),...Object.entries(headers).map(([name,value])=>'header = '+q(name+': '+value)), 'write-out = "\\n%{http_code}"', ...(body ? ['data = '+q(JSON.stringify(body))] : [])].join('\n');
    const result = spawnSync('curl.exe',['--config','-'],{input:config,encoding:'utf8',windowsHide:true,maxBuffer:2*1024*1024});
    if(result.status!==0) throw new Error('HTTPS smoke request failed: '+result.stderr);
    const pos=result.stdout.lastIndexOf('\n'); status=Number(result.stdout.slice(pos+1));text=result.stdout.slice(0,pos);
  } else {
    const response=await fetch(base+pathname,{method,headers,body:body?JSON.stringify(body):undefined});
    status=response.status; text=await response.text();
  }
  let data;try { data=JSON.parse(text); } catch { data=text; }
  assert.equal(status,expected,`${method} ${pathname}: ${status}, ${typeof data === 'object' ? data.error?.message || 'unexpected response' : text.slice(0,160)}`);
  return data;
}
const host = await request('POST','/api/rooms',{hostKey,name:'Smoke host',title:'Verification party (synthetic)',passphrase:phrase,rules:{maxSteals:3,finalSwap:mode === 'classic',finishMode:mode}},null,201);
const path = '/api/rooms/'+host.roomId;
const sessions=[host];
for (const name of ['Smoke guest A','Smoke guest B']) sessions.push(await request('POST',path+'/join',{name,passphrase:phrase},null,201));
await request('GET',path,null,null,401);
await request('POST',path+'/join',{name:'Uninvited',passphrase:'incorrect phrase'},null,401);
async function state(session) {
  const deadline = performance.now() + 20000;
  let board = (await request('GET',path,null,session.token)).state;
  while (board.presentation && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 500));
    board = (await request('GET',path,null,session.token)).state;
  }
  assert.equal(board.presentation, null, 'The shared presentation must release the next turn without acknowledgements.');
  return board;
}
async function act(session,type,payload={},options={}) {
  const current=await state(session);
  return request('POST',path+'/actions',{type,...payload,requestId:options.id||randomUUID(),expectedVersion:options.version??current.version},session.token,options.status||200);
}
for(const [i,session] of sessions.entries()) await act(session,'gift',{title:`Synthetic gift ${i}`,description:`Hidden note ${i}`});
assert.ok(!JSON.stringify(await state(host)).includes('Hidden note 1'));
await act(sessions[1],'start',{}, {status:403});
await act(host,'start');
let board=await state(host);
const byId=Object.fromEntries(sessions.map(s=>[s.playerId,s]));
const first=byId[board.activePlayerId];
const gift=board.gifts[0];
const requestId=randomUUID();
const expectedVersion=board.version;
await request('POST',path+'/actions',{type:'open',giftId:gift.id,requestId,expectedVersion},first.token);
const duplicate=await request('POST',path+'/actions',{type:'open',giftId:gift.id,requestId,expectedVersion},first.token);
assert.equal(duplicate.state.version,expectedVersion+1);
assert.ok(duplicate.state.presentation, 'The opening has a persisted shared schedule.');
const shared = (await request('GET',path,null,sessions.find(s=>s!==first).token)).state;
assert.deepEqual(shared.presentation,duplicate.state.presentation);
await request('POST',path+'/actions',{type:'open',giftId:board.gifts[1].id,asPlayerId:board.turnOrder[1],requestId:randomUUID(),expectedVersion:duplicate.state.version},host.token,409);
await act(host,'pause',{}, {version:expectedVersion,status:409});
board=await state(host);
const second=byId[board.activePlayerId];
await act(second,'steal',{giftId:gift.id});
board=await state(host);assert.equal(board.activePlayerId,first.playerId);
// Simulate losing the organizer's browser in the middle of a steal chain.
const beforeRecovery = board;
const oldHostToken = host.token;
const hostRecoveryRequest = {hostKey,passphrase:phrase,requestId:randomUUID()};
await request('POST',path+'/recover-host',{...hostRecoveryRequest,hostKey:'incorrect organizer key'},null,403);
const restoredHost = await request('POST',path+'/recover-host',hostRecoveryRequest);
assert.equal(restoredHost.playerId,host.playerId);
assert.equal(restoredHost.state.activePlayerId,beforeRecovery.activePlayerId);
assert.deepEqual(restoredHost.state.gifts,beforeRecovery.gifts);
assert.deepEqual(restoredHost.state.turnOrder,beforeRecovery.turnOrder);
const recoveryRetry = await request('POST',path+'/recover-host',hostRecoveryRequest);
assert.equal(recoveryRetry.token,restoredHost.token);
assert.equal(recoveryRetry.state.version,restoredHost.state.version);
await request('GET',path,null,oldHostToken,401);
Object.assign(host,restoredHost);
for (const guest of sessions.slice(1)) assert.equal((await state(guest)).myId,guest.playerId);
await act(first,'steal',{giftId:gift.id},{status:409});
await act(host,'pause');
await act(first,'open',{giftId:board.gifts.find(g=>!g.opened).id},{status:409});
await act(host,'resume');
await act(first,'open',{giftId:board.gifts.find(g=>!g.opened).id});
board=await state(host);
await act(byId[board.activePlayerId],'open',{giftId:board.gifts.find(g=>!g.opened).id});
board=await state(host);
let chaosMoves = 0;
if (mode === 'chaos') {
  assert.equal(board.phase,'chaos');
  // Recovery works during Chaos too, without resetting counters or turns.
  const restored = await request('POST',path+'/recover-host',{hostKey,passphrase:phrase,requestId:randomUUID()});
  assert.deepEqual(restored.state.gifts,board.gifts);
  Object.assign(host,restored);
  await act(byId[board.activePlayerId],'pass',{}, {status:409});
  let lastMove;
  while (board.phase === 'chaos') {
    assert.ok(chaosMoves++ < 20, 'Chaos must make finite progress');
    const target = board.gifts.find(g => !g.locked && g.ownerId !== board.activePlayerId);
    assert.ok(target);
    const previous = board;
    lastMove = { player: byId[board.activePlayerId], giftId: target.id };
    await act(lastMove.player,'steal',{giftId:target.id});
    board = await state(host);
    assert.equal(board.gifts.reduce((sum,g)=>sum+g.stealCount,0),previous.gifts.reduce((sum,g)=>sum+g.stealCount,0)+2);
    assert.equal(new Set(board.gifts.map(g=>g.ownerId)).size,3);
    // Giver identities intentionally become visible in the final results.
    // Locked gifts must retain ownership and counters across that transition.
    for (const locked of previous.gifts.filter(g=>g.locked)) {
      const current = board.gifts.find(g=>g.id===locked.id);
      assert.equal(current.ownerId,locked.ownerId);
      assert.equal(current.stealCount,locked.stealCount);
      assert.equal(current.locked,true);
    }
  }
  assert.ok(board.gifts.filter(g=>!g.locked).length < 2);
  await act(host,'undo');
  assert.equal((await state(host)).phase,'chaos');
  await act(lastMove.player,'steal',{giftId:lastMove.giftId});
} else {
  assert.equal(board.phase,'final');
  await act(byId[board.activePlayerId],'pass');
  await act(host,'undo');
  board=await state(host);assert.equal(board.phase,'final');
  await act(byId[board.activePlayerId],'pass');
}
board=await state(host);assert.equal(board.phase,'finished');assert.equal(new Set(board.results.map(r=>r.winnerId)).size,3);
const recovered=await act(host,'recover',{playerId:sessions[1].playerId});
await request('GET',path,null,sessions[1].token,401);
await request('GET',path,null,recovered.recoveryToken);
const csv=await request('GET',path+'/export',null,host.token);
assert.ok(csv.includes('Synthetic gift 2'));
console.log(JSON.stringify({ok:true,roomId:host.roomId,mode,chaosMoves,checks:['create and join','passphrase and session access','concealed gifts','host authorization','atomic revisions','duplicate retry','steal chain','host recovery during play','host recovery retry','guest sessions preserved','pause and resume',mode === 'chaos' ? 'Chaos swaps, locks and termination' : 'final round','undo','session rotation','CSV results'],players:3,phase:'finished'}));
