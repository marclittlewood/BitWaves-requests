import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeConsecutivePlayoutHours } from '../server/PlayItHourWindow.ts';

test('uses PlayIt station clock hour rather than UTC 00 minute', () => {
 const first=new Date('2026-12-07T09:30:00Z');
 assert.deepEqual(makeConsecutivePlayoutHours(first,4).map(d=>d.toISOString()), [
  '2026-12-07T09:30:00.000Z','2026-12-07T10:30:00.000Z',
  '2026-12-07T11:30:00.000Z','2026-12-07T12:30:00.000Z',
 ]);
});
test('crosses UTC day and daylight-hour boundaries by adding exact elapsed hours', () => {
 const hours=makeConsecutivePlayoutHours(new Date('2026-12-07T22:30:00Z'),4);
 assert.deepEqual(hours.map(d=>d.toISOString()),[
  '2026-12-07T22:30:00.000Z','2026-12-07T23:30:00.000Z',
  '2026-12-08T00:30:00.000Z','2026-12-08T01:30:00.000Z',
 ]);
});
test('rejects invalid date and unreasonable number of hours',()=>{
 assert.throws(()=>makeConsecutivePlayoutHours(new Date('bad'),4));
 assert.throws(()=>makeConsecutivePlayoutHours(new Date(),0));
 assert.throws(()=>makeConsecutivePlayoutHours(new Date(),999));
});
