/** Run: node --experimental-strip-types --test tests/manual-queue-detection.test.mjs */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import { captureManualQueueBaseline, findNewManualQueueMatches, diagnoseManualQueueMatches } from '../server/ManualQueueDetection.ts';

const NOW = Date.parse('2026-12-07T11:00:00Z');
const when = (mins) => new Date(NOW + mins * 60_000).toISOString();
const ago = (mins) => new Date(NOW - mins * 60_000);
const recording='CALVIN-HARRIS-REAL-PLAYIT-GUID';
const request = (patch = {}) => ({
 id:'listener-1',trackGuid:recording,status:'pending',requestedAt:ago(3),
 manualQueueBaselineCapturedAt:ago(3),
 manualQueueBaselineWindowEnd: new Date(NOW + 3 * 60 * 60_000 + 30 * 60_000),
 manualQueueBaselineItemGuids:[],
 autoProcessAt:ago(-2), ...patch,
});
const item=(patch={})=>({
 guid:'manual-slot-1',trackGuid:recording,type:'track',startTime:when(20),
 sourceClockGuid:'', hasPlayed:false,isInPast:false,willSkip:false,
 isSoftDeleted:false,isInvalid:false,...patch,
});
const match=(rs=[request()],items=[item()])=>findNewManualQueueMatches(rs,items,NOW);

test('new manual song after request links to the right request and slot',()=>{
 assert.deepEqual(match().map(x=>[x.requestId,x.itemGuid,x.scheduledStartTime.toISOString()]),
 [['listener-1','manual-slot-1',when(20)]]);
});
test('held request also links, and its held status is not mutated by detector',()=>{
 const r=request({status:'held',holdExpiresAt:ago(-160)});
 assert.equal(match([r]).length,1);assert.equal(r.status,'held');
});
test('baseline records all original exact recording item IDs',()=>{
 assert.deepEqual(captureManualQueueBaseline([item({guid:'old-slot'}),item({guid:'another'}),item({trackGuid:'other'}),item({guid:'old-slot'})],recording),['old-slot','another']);
});
test('old pre-existing queue item is never automatically claimed',()=>{
 assert.equal(match([request({manualQueueBaselineItemGuids:['manual-slot-1']})]).length,0);
});
test('regular clock-generated rotation song is never claimed',()=>{
 assert.equal(match(undefined,[item({sourceClockGuid:'clock-guid'})]).length,0);
});
test('missing provenance can link only a unique NEW exact item during initial 5 minutes',()=>{
 const i=item();delete i.sourceClockGuid;
 assert.equal(match(undefined,[i]).length,1);
 assert.equal(match([request({manualQueueBaselineItemGuids:['manual-slot-1']})],[i]).length,0);
 assert.equal(match([request({requestedAt:ago(6),manualQueueBaselineCapturedAt:ago(6)})],[i]).length,0);
});
test('missing coverage metadata from old two-hour deployment fails closed',()=>{
 assert.equal(match([request({manualQueueBaselineWindowEnd:undefined})]).length,0);
});
test('song outside ORIGINAL baseline coverage is not claimed even if newly visible',()=>{
 const r=request({manualQueueBaselineWindowEnd:new Date(NOW+10*60_000)});
 assert.equal(match([r]).length,0);
});
test('pre-existing track two hours away is remembered by the widened baseline',()=>{
 const before=[item({guid:'pre-existing-midnight',startTime:when(115)})];
 const ids=captureManualQueueBaseline(before,recording);
 assert.equal(match([request({manualQueueBaselineItemGuids:ids})], before).length,0);
});
test('manual item almost two hours ahead can be confidently linked',()=>{
 assert.equal(match(undefined,[item({startTime:when(115)})]).length,1);
});
test('a track scheduled after three hours from submission is not auto-claimed',()=>{
 const r=request({requestedAt:ago(179),manualQueueBaselineCapturedAt:ago(179),
 manualQueueBaselineWindowEnd:new Date(NOW+3*60*60_000)});
 assert.equal(match([r],[item({startTime:when(20)})]).length,0);
});
test('no baseline (pre-deployment or API unavailable) fails closed',()=>{
 assert.equal(match([request({manualQueueBaselineItemGuids:undefined})]).length,0);
 assert.equal(match([request({manualQueueBaselineCapturedAt:undefined})]).length,0);
});
test('exact GUID required; matching title alone is insufficient',()=>{
 assert.equal(match(undefined,[item({trackGuid:'THE-STROKES',title:'Under Control'})]).length,0);
});
test('multiple requests for same exact recording are ambiguous',()=>{
 assert.equal(match([request(),request({id:'listener-2'})]).length,0);
});
test('multiple upcoming copies of the same recording are ambiguous',()=>{
 assert.equal(match(undefined,[item(),item({guid:'manual-slot-2'})]).length,0);
});
test('item belonging to a processed request cannot be claimed again',()=>{
 assert.equal(match([request(),request({id:'old',status:'processed',assignedPlayoutItemGuid:'manual-slot-1'})]).length,0);
});
test('matches case-insensitive PlayIt track GUID and excludes reused ID',()=>{
 assert.equal(match([request({trackGuid:recording.toLowerCase()})]).length,1);
 assert.equal(match([request({manualQueueBaselineItemGuids:['MANUAL-SLOT-1']})]).length,0);
});
test('skipped, played, deleted, invalid, past items are not claimed',()=>{
 for(const patch of [{hasPlayed:true},{isInPast:true},{willSkip:true},{isSoftDeleted:true},{isInvalid:true}]){
  assert.equal(match(undefined,[item(patch)]).length,0);
 }
});
test('timing must include UTC offset and be upcoming',()=>{
 assert.equal(match(undefined,[item({startTime:'2026-12-07T11:20:00'})]).length,0);
 assert.equal(match(undefined,[item({startTime:when(-2)})]).length,0);
 assert.equal(match(undefined,[item({startTime:when(200)})]).length,0);
});
test('old requests and bad baseline timestamps do not auto-link',()=>{
 assert.equal(match([request({requestedAt:ago(250),manualQueueBaselineCapturedAt:ago(250)})]).length,0);
 assert.equal(match([request({manualQueueBaselineCapturedAt:ago(2)})]).length,0);
});
test('processing request cannot be claimed mid-insertion',()=>{
 assert.equal(match([request({status:'processing'})]).length,0);
});
test('unrelated song does not affect correct track matching',()=>{
 assert.equal(match(undefined,[item({guid:'else',trackGuid:'OTHER'}),item()]).length,1);
});
test('does not mutate request or original PlayIt snapshot',()=>{
 const rs=[request()];const is=[item()];const before=JSON.stringify([rs,is]);match(rs,is);
 assert.equal(JSON.stringify([rs,is]),before);
});

// Live data may explicitly serialise the absence of a source clock as null.
test('null clock source on a genuinely new exact PlayIt item is accepted',()=>{
 assert.equal(match(undefined,[item({sourceClockGuid:null})]).length,1);
});
test('null source does NOT override a baseline item already present',()=>{
 assert.equal(match([request({manualQueueBaselineItemGuids:['manual-slot-1']})],
                    [item({sourceClockGuid:null})]).length,0);
});
test('null source does NOT override competing or duplicate recordings',()=>{
 assert.equal(match([request(),request({id:'another',sourceClockGuid:null})],
                    [item({sourceClockGuid:null})]).length,0);
 assert.equal(match(undefined,[item({sourceClockGuid:null}),item({guid:'second',sourceClockGuid:null})]).length,0);
});
test('diagnostic makes a rejected source clock explicit',()=>{
 const d=diagnoseManualQueueMatches([request()],[item({sourceClockGuid:'rotation-clock'})],NOW);
 assert.deepEqual(d.map(x=>x.reason),['scheduled-by-clock']);
});
test('diagnostic reports weaker baseline-only evidence for omitted PlayIt provenance',()=>{
 const i=item();delete i.sourceClockGuid;
 const d=diagnoseManualQueueMatches([request()],[i],NOW);
 assert.deepEqual(d.map(x=>x.reason),['eligible-baseline-only']);
 assert.equal(d[0].match?.itemGuid,'manual-slot-1');
});
test('diagnostic distinguishes missing baseline from pre-existing song',()=>{
 assert.equal(diagnoseManualQueueMatches([request({manualQueueBaselineItemGuids:undefined})],[item()],NOW)[0].reason,
              'missing-baseline');
 assert.equal(diagnoseManualQueueMatches([request({manualQueueBaselineItemGuids:['manual-slot-1']})],[item()],NOW)[0].reason,
              'already-present-when-requested');
});
test('diagnostic reports a valid, new manually queued recording',()=>{
 const d=diagnoseManualQueueMatches([request()],[item({sourceClockGuid:null})],NOW);
 assert.equal(d[0].reason,'eligible-baseline-only');
 assert.equal(d[0].match.itemGuid,'manual-slot-1');
});

test('unknown provenance after 5 minute window remains unlinked',()=>{
 const r=request({requestedAt:ago(6),manualQueueBaselineCapturedAt:ago(6)});
 const i=item(); delete i.sourceClockGuid;
 const d=diagnoseManualQueueMatches([r],[i],NOW);
 assert.equal(d[0].reason,'provenance-unknown-outside-safety-window');
 assert.equal(d[0].match,undefined);
});
test('known clock provenance is never overridden by the baseline-only fallback',()=>{
 const i=item({sourceClockGuid:'a-real-clock-guid'});
 assert.equal(match(undefined,[i]).length,0);
});
test('missing provenance still rejects ambiguous multiple queue copies',()=>{
 const a=item();delete a.sourceClockGuid;
 const b=item({guid:'second-copy'});delete b.sourceClockGuid;
 assert.equal(match(undefined,[a,b]).length,0);
});
test('missing provenance still rejects duplicate active listener requests',()=>{
 const i=item();delete i.sourceClockGuid;
 assert.equal(match([request(),request({id:'other'})],[i]).length,0);
});
