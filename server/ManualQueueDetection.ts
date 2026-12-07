import type { PlayoutLogItem } from './PlayItLiveApiClient';
import type { RequestDto } from '../shared/RequestDto';

/**
 * High-confidence auto-link detector. This is intentionally NOT title matching.
 * A successful result is a recently NEW playout-item GUID for the exact recording,
 * in an item not sourced from a clock and not owned by another request.
 * It does not prove who inserted the item, but protects against ordinary
 * pre-existing music rotations, track-name collisions and duplicate requests.
 */
export interface ManualQueueMatch {
  requestId: string;
  itemGuid: string;
  scheduledStartTime: Date;
}

const MAX_REQUEST_AGE_MS = 3 * 60 * 60 * 1000;
const MAX_UPCOMING_MS = 3 * 60 * 60 * 1000;

const id = (value: unknown): string => typeof value === 'string' ? value.trim().toLowerCase() : '';
const time = (value: unknown): number => {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return NaN;
  return Date.parse(value);
};

/** Capture BEFORE accepting a new request. `undefined` means API unavailable. */
export function captureManualQueueBaseline(snapshot: PlayoutLogItem[], trackGuid: string): string[] {
  const wanted = id(trackGuid);
  return Array.from(new Set(snapshot
    .filter(item => item?.type === 'track' && id(item.trackGuid) === wanted && !!id(item.guid))
    .map(item => id(item.guid))));
}

export function findNewManualQueueMatches(
  requests: RequestDto[],
  snapshot: PlayoutLogItem[],
  nowMs = Date.now(),
): ManualQueueMatch[] {
  // Pending, processing and held are all competitors, even where a baseline
  // could not be recorded. Never assign one item to two listener requests.
  const active = requests.filter(r => ['pending','held','processing'].includes(r.status));
  const countByTrack = new Map<string, number>();
  for (const r of active) {
    const key = id(r.trackGuid);
    if (key) countByTrack.set(key, (countByTrack.get(key) || 0) + 1);
  }
  const owned = new Set(requests
    .filter(r => r.status === 'processed')
    .map(r => id(r.assignedPlayoutItemGuid)).filter(Boolean));
  const candidates: ManualQueueMatch[] = [];

  for (const req of active) {
    if (req.status !== 'pending' && req.status !== 'held') continue;
    const key = id(req.trackGuid);
    if (!key || countByTrack.get(key) !== 1) continue;
    // Existing requests created before deployment (or during an API outage)
    // must NOT be auto-processed retroactively.
    if (!Array.isArray(req.manualQueueBaselineItemGuids) ||
        !(req.manualQueueBaselineCapturedAt instanceof Date) ||
        !Number.isFinite(req.manualQueueBaselineCapturedAt.getTime()) ||
        !(req.manualQueueBaselineWindowEnd instanceof Date) ||
        !Number.isFinite(req.manualQueueBaselineWindowEnd.getTime())) continue;
    const requested = new Date(req.requestedAt).getTime();
    const captured = req.manualQueueBaselineCapturedAt.getTime();
    const coveredThrough = req.manualQueueBaselineWindowEnd.getTime();
    if (!Number.isFinite(requested) || requested > nowMs ||
        requested < nowMs - MAX_REQUEST_AGE_MS ||
        captured > nowMs || Math.abs(captured - requested) > 30_000 ||
        coveredThrough < captured + 3 * 60 * 60 * 1000) continue;

    const before = new Set(req.manualQueueBaselineItemGuids.map(id));
    // Exclude ambiguity: if two valid future copies of this exact recording
    // exist (including normal clock tracks), do not guess which was added.
    const allUpcoming = snapshot.filter(item => {
      if (!item || item.type !== 'track' || id(item.trackGuid) !== key || !id(item.guid) ||
          item.hasPlayed || item.isInPast || item.willSkip || item.isSoftDeleted || item.isInvalid) return false;
      const starts = time(item.startTime);
      return Number.isFinite(starts) && starts > nowMs + 5_000 &&
             starts < nowMs + MAX_UPCOMING_MS &&
             starts < requested + MAX_UPCOMING_MS &&
             // Never claim a track outside what was originally scanned.
             starts < coveredThrough;
    });
    if (allUpcoming.length !== 1) continue;
    const item = allUpcoming[0];
    const itemGuid = id(item.guid);
    if (before.has(itemGuid) || owned.has(itemGuid)) continue;
    // An existing clock-generated recording is NOT evidence of an announcer
    // adding a request. Fail closed if sourceClockGuid is missing altogether.
    if (typeof item.sourceClockGuid !== 'string' || item.sourceClockGuid.trim() !== '') continue;
    candidates.push({requestId:req.id,itemGuid:item.guid,scheduledStartTime:new Date(time(item.startTime))});
  }
  return candidates;
}
