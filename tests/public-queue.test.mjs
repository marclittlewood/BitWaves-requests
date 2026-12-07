/** Run: node --experimental-strip-types --test tests/public-queue.test.mjs (Node 22+) */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPublicRequestQueue } from '../server/PublicRequestQueue.ts';

const NOW = Date.parse('2026-12-07T10:00:00Z');
const future = new Date(NOW + 18 * 60_000).toISOString();
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const expected = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
const req = (status='held', overrides={}) => ({
  id: 'req-1', trackGuid: 'ULTRAVOX-GUID', trackArtistTitle: 'Ultravox – Vienna',
  requestedBy: 'PRIVATE', message: 'HIDDEN', ipAddress: '127.0.0.1',
  status, requestedAt: new Date(ago(12)), autoProcessAt: new Date(ago(7)), ...overrides,
});
const item = (overrides={}) => ({
  guid: 'item-123', trackGuid: 'ULTRAVOX-GUID', title: 'Ultravox - Vienna', type: 'track',
  startTime: future, hasPlayed:false, isInPast:false, willSkip:false,
  isSoftDeleted:false, isInvalid:false, ...overrides,
});
const run = (requests, entries) => buildPublicRequestQueue(requests, entries,()=>undefined,12,NOW);

test('Held request with one exact upcoming recording becomes visible and has an ETA',()=>{
  const result = run([req()], [item()]);
  assert.equal(result.total,1);
  assert.equal(result.items[0].status,'scheduled');
  assert.equal(result.items[0].expectedPlayTime,future);
  assert.equal(result.items[0].timingSource,'matching-track');
  assert.match(result.items[0].timingNote,/not verified/);
});
test('Hold status and expiry are never mutated',()=>{
  const source=req('held',{holdExpiresAt:new Date(expected(80))});
  const before=JSON.stringify(source);
  run([source],[item()]);
  assert.equal(JSON.stringify(source),before);
});
test('No match means Held request stays out of public queue',()=>{
  assert.equal(run([req()],[item({trackGuid:'OTHER-GUID'})]).total,0);
});
test('Matching title but different track GUID is not sufficient',()=>{
  assert.equal(run([req()],[item({trackGuid:'OTHER-GUID',title:'Ultravox – Vienna'})]).total,0);
});
test('Two identical upcoming copies are ambiguous, no ETA shown',()=>{
  assert.equal(run([req()],[item(),item({guid:'item-789'})]).total,0);
});
test('Two Held requests for same track are ambiguous',()=>{
  assert.equal(run([req(),req('held',{id:'req-2'})],[item()]).total,0);
});
test('Processed request with assigned item GUID and matching track displays direct ETA',()=>{
  const r=req('processed',{assignedPlayoutItemGuid:'item-123',processedAt:new Date(ago(2))});
  const result=run([r],[item()]);
  assert.equal(result.items[0].timingSource,'live-log');
});
test('Assigned playout GUID with replaced song does not claim original request is scheduled',()=>{
  const r=req('processed',{assignedPlayoutItemGuid:'item-123',processedAt:new Date(ago(2))});
  assert.equal(run([r],[item({trackGuid:'DIFFERENT'})]).total,0);
});
test('Manual Held request cannot borrow an item owned by an auto-assigned request',()=>{
  const automated=req('processed',{id:'auto',assignedPlayoutItemGuid:'item-123',processedAt:new Date(ago(2))});
  assert.equal(run([automated,req('held',{id:'manual'})],[item()]).total,1);
});
test('Already played, past, skipped, soft-deleted and invalid tracks are excluded',()=>{
  for (const bad of [{hasPlayed:true},{isInPast:true},{willSkip:true},{isSoftDeleted:true},{isInvalid:true}]) {
    assert.equal(run([req()],[item(bad)]).total,0);
  }
});
test('Past start time does not create a false future ETA',()=>{
  assert.equal(run([req()],[item({startTime:ago(5)})]).total,0);
});
test('Missing timezone or malformed time does not create an ETA',()=>{
  assert.equal(run([req()],[item({startTime:'2026-12-07T10:18:00'})]).total,0);
});
test('Old held request does not reappear after several hours',()=>{
  assert.equal(run([req('held',{requestedAt:new Date(ago(360))})],[item()]).total,0);
});
test('Pending and processing requests remain visible even when PlayIt API fails',()=>{
  const result=run([req('pending'),req('processing',{id:'two'})],null);
  assert.equal(result.total,2);
  assert.equal(result.scheduleAvailable,false);
  assert.equal(result.items[0].status,'pending');
  assert.equal(result.items[1].status,'processing');
});
test('No historical processed request is presented as upcoming',()=>{
  assert.equal(run([req('processed',{requestedAt:new Date(ago(1500)),processedAt:new Date(ago(1400))})],[item()]).total,0);
});
test('Processed request remains visible until its saved playback time when live snapshot lacks the item',()=>{
  const r=req('processed',{assignedPlayoutItemGuid:'item-123',processedAt:new Date(ago(2)),expectedPlayTime:new Date(future)});
  for (const snapshot of [null, [], [item({guid:'unrelated', trackGuid:'OTHER'})]]) {
    const output=run([r],snapshot);
    assert.equal(output.total,1);
    assert.equal(output.items[0].status,'scheduled');
    assert.equal(output.items[0].expectedPlayTime,future);
    assert.equal(output.items[0].timingSource,'stored');
  }
});
test('Processed request with stored ETA but no assigned GUID remains visible',()=>{
  const r=req('processed',{processedAt:new Date(ago(2)),expectedPlayTime:new Date(future)});
  assert.equal(run([r],[]).items[0].status,'scheduled');
});
test('Processed request disappears when stored scheduled time arrives',()=>{
  const r=req('processed',{processedAt:new Date(ago(3)),expectedPlayTime:new Date(future)});
  const at=buildPublicRequestQueue([r], [], ()=>undefined, 12,Date.parse(future));
  assert.equal(at.total,0);
});
test('Played, skipped, soft-deleted, invalid, past and replaced assigned live items never show fallback ETA',()=>{
  const r=req('processed',{assignedPlayoutItemGuid:'item-123',processedAt:new Date(ago(2)),expectedPlayTime:new Date(future)});
  for(const value of [{hasPlayed:true},{isInPast:true},{willSkip:true},{isSoftDeleted:true},{isInvalid:true},{trackGuid:'REPLACED'}, {startTime:ago(4)}]) {
    assert.equal(run([r],[item(value)]).total,0,JSON.stringify(value));
  }
});
test('Live startTime overrides stored ETA when assigned item is visible',()=>{
  const r=req('processed',{assignedPlayoutItemGuid:'item-123',expectedPlayTime:new Date(expected(5))});
  const result=run([r],[item({startTime:expected(25)})]);
  assert.equal(result.items[0].timingSource,'live-log');
  assert.equal(result.items[0].expectedPlayTime,expected(25));
});
test('Expired, invalid and implausibly distant stored estimates are not exposed',()=>{
  for (const candidate of [ago(1), 'invalid', expected(185)]) {
    const r=req('processed',{processedAt:new Date(ago(2)),expectedPlayTime:candidate});
    assert.equal(run([r],[]).total,0);
  }
});
test('Very old processed request with new-looking stored ETA is not resurrected',()=>{
  const r=req('processed',{requestedAt:new Date(ago(1600)),processedAt:new Date(ago(1000)),expectedPlayTime:new Date(future)});
  assert.equal(run([r],[]).total,0);
});

test('The API emits no listener names, IPs or private notes',()=>{
  const json=JSON.stringify(run([req()], [item()]));
  for (const secret of ['PRIVATE','HIDDEN','127.0.0.1','item-123','ULTRAVOX-GUID'])
    assert.equal(json.includes(secret),false, `Leaked ${secret}`);
});
test('Scheduled requests are ordered by actual playout time before pending requests',()=>{
  const source=[req('pending',{id:'pending'}),req('held',{id:'held',trackGuid:'B'}),req('held',{id:'early',trackGuid:'C'})];
  const playout=[item({guid:'2',trackGuid:'B',startTime:expected(25)}),item({guid:'3',trackGuid:'C',startTime:expected(10)})];
  const ids=run(source,playout).items.map(x=>x.id);
  assert.deepEqual(ids,['early','held','pending']);
});

// Manual-link candidate selection uses the SAME exact-GUID rules as the public feed.
const { findUniqueUpcomingRecording } = await import('../server/PublicRequestQueue.ts');
test('Admin manual-link candidate is exact and unique',()=>{
  assert.equal(findUniqueUpcomingRecording([item()], 'ultravox-guid',[],NOW)?.guid,'item-123');
  assert.equal(findUniqueUpcomingRecording([item({trackGuid:'OTHER'})], 'ultravox-guid',[],NOW),null);
  assert.equal(findUniqueUpcomingRecording([item(),item({guid:'item2'})],'ultravox-guid',[],NOW),null);
  assert.equal(findUniqueUpcomingRecording([item()], 'ultravox-guid',['item-123'],NOW),null);
});
test('Admin cannot select a played, skipped or elapsed item',()=>{
  for (const variant of [{hasPlayed:true},{isInPast:true},{willSkip:true},{startTime:ago(10)}])
    assert.equal(findUniqueUpcomingRecording([item(variant)],'ultravox-guid',[],NOW),null);
});

// Regression: a manually queued Pending request MUST expose an ETA to the public API.
test('Recent Pending request with one exact future recording returns scheduled ETA',()=>{
  const result=run([req('pending')],[item()]);
  assert.equal(result.total,1);
  assert.equal(result.items[0].status,'scheduled');
  assert.equal(result.items[0].expectedPlayTime,future);
  assert.equal(result.items[0].timingSource,'matching-track');
  assert.match(result.items[0].timingNote,/still pending/);
});
test('Matching Pending request remains pending in source data: no processing side effect',()=>{
  const r=req('pending');
  const before=JSON.stringify(r);
  run([r],[item()]);
  assert.equal(JSON.stringify(r),before);
});
test('Processing request with a unique exact item also gets an ETA',()=>{
  const result=run([req('processing')],[item()]);
  assert.equal(result.items[0].status,'scheduled');
  assert.equal(result.items[0].expectedPlayTime,future);
});
test('Two pending requests for one recording do not both claim one song',()=>{
  const result=run([req('pending'),req('pending',{id:'req2'})],[item()]);
  assert.equal(result.total,2);
  assert.equal(result.items[0].expectedPlayTime,undefined);
  assert.equal(result.items[1].expectedPlayTime,undefined);
});
test('Pending and Held requests for same recording cannot both claim ETA',()=>{
  const result=run([req('pending'),req('held',{id:'held2'})],[item()]);
  assert.equal(result.total,1);
  assert.equal(result.items[0].status,'pending');
});
test('One Pending request with two upcoming copies is ambiguous',()=>{
  const result=run([req('pending')],[item(),item({guid:'second'})]);
  assert.equal(result.items[0].status,'pending');
  assert.equal(result.items[0].expectedPlayTime,undefined);
});
test('Pending ETA only attaches to exact recording GUID, not similar title',()=>{
  const result=run([req('pending')],[item({trackGuid:'DIFFERENT'})]);
  assert.equal(result.items[0].status,'pending');
  assert.equal(result.items[0].expectedPlayTime,undefined);
});
test('Pending ETA must not attach to a song owned by another processed request',()=>{
  const auto=req('processed',{id:'auto',assignedPlayoutItemGuid:'item-123'});
  const result=run([auto,req('pending',{id:'pending'})],[item()]);
  const pending=result.items.find(e=>e.id==='pending');
  assert.equal(pending.status,'pending');
  assert.equal(pending.expectedPlayTime,undefined);
});

test('Regression: Better of Alone stays on the public queue at 2:47 for its 2:54 Adelaide schedule',()=>{
  const now = Date.parse('2026-12-07T16:17:00Z'); // Adelaide +10:30, 8 Dec 02:47
  const eta = '2026-12-07T16:24:00.000Z'; // Adelaide 8 Dec 02:54
  const r={...req('processed',{id:'alice',trackGuid:'ALICE',trackArtistTitle:'Alice Deejay - Better of Alone',
    requestedAt:new Date('2026-12-07T16:12:00Z'),processedAt:new Date('2026-12-07T16:15:00Z'),
    assignedPlayoutItemGuid:'item-alice',expectedPlayTime:new Date(eta)})};
  const stillWaiting=buildPublicRequestQueue([r], [], ()=>undefined,12,now);
  assert.equal(stillWaiting.items.length,1);
  assert.equal(stillWaiting.items[0].status,'scheduled');
  assert.equal(stillWaiting.items[0].expectedPlayTime,eta);
  assert.equal(buildPublicRequestQueue([r],[],()=>undefined,12,Date.parse(eta)).total,0);
});
