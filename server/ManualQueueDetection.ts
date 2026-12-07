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

export type ManualQueueReason =
  | 'eligible'
  | 'eligible-baseline-only'
  | 'provenance-unknown-outside-safety-window'
  | 'missing-track-id'
  | 'duplicate-active-requests'
  | 'missing-baseline'
  | 'invalid-baseline'
  | 'baseline-out-of-range'
  | 'request-too-old'
  | 'no-matching-upcoming-track'
  | 'multiple-upcoming-copies'
  | 'already-present-when-requested'
  | 'already-assigned-to-another-request'
  | 'scheduled-by-clock'
  | 'missing-playit-provenance';

export interface ManualQueueDiagnostic {
  requestId: string;
  reason: ManualQueueReason;
  /** Included only when the match is safe enough to process. */
  match?: ManualQueueMatch;
}

/**
 * Diagnoses why manual queue detection accepts or rejects each active request.
 * The core auto-processor and the diagnostic logs use the SAME decisions.
 * PlayIt can omit `sourceClockGuid` entirely. When it does, only a unique
 * NEW exact-recording playout item absent from the captured baseline may
 * be linked, and only during the initial five minutes of the request.
 * This is inference from queue change, NOT proof of the user who inserted it.
 */
export function diagnoseManualQueueMatches(
  requests: RequestDto[], snapshot: PlayoutLogItem[], nowMs = Date.now(),
): ManualQueueDiagnostic[] {
  const active = requests.filter(r => ['pending','held','processing'].includes(r.status));
  const countByTrack = new Map<string, number>();
  for (const req of active) {
    const key = id(req.trackGuid);
    if (key) countByTrack.set(key, (countByTrack.get(key) || 0) + 1);
  }
  const owned = new Set(requests
    .filter(r => r.status === 'processed')
    .map(r => id(r.assignedPlayoutItemGuid)).filter(Boolean));
  const decisions: ManualQueueDiagnostic[] = [];

  for (const req of active) {
    if (req.status !== 'pending' && req.status !== 'held') continue;
    const reject = (reason: ManualQueueReason) => { decisions.push({requestId:req.id,reason}); };
    const key = id(req.trackGuid);
    if (!key) { reject('missing-track-id'); continue; }
    if (countByTrack.get(key) !== 1) { reject('duplicate-active-requests'); continue; }
    if (!Array.isArray(req.manualQueueBaselineItemGuids) ||
        !(req.manualQueueBaselineCapturedAt instanceof Date) ||
        !(req.manualQueueBaselineWindowEnd instanceof Date)) {
      reject('missing-baseline'); continue;
    }
    const requested = new Date(req.requestedAt).getTime();
    const captured = req.manualQueueBaselineCapturedAt.getTime();
    const coveredThrough = req.manualQueueBaselineWindowEnd.getTime();
    if (![requested,captured,coveredThrough].every(Number.isFinite) ||
        requested > nowMs || captured > nowMs || Math.abs(captured-requested) > 30_000) {
      reject('invalid-baseline'); continue;
    }
    if (requested < nowMs - MAX_REQUEST_AGE_MS) {
      reject('request-too-old'); continue;
    }
    if (coveredThrough < captured + 3 * 60 * 60 * 1000) {
      reject('baseline-out-of-range'); continue;
    }
    const before = new Set(req.manualQueueBaselineItemGuids.map(id));
    const upcoming = snapshot.filter(item => {
      if (!item || item.type !== 'track' || id(item.trackGuid) !== key || !id(item.guid) ||
          item.hasPlayed || item.isInPast || item.willSkip || item.isSoftDeleted || item.isInvalid) return false;
      const starts = time(item.startTime);
      return Number.isFinite(starts) && starts > nowMs + 5_000 &&
             starts < nowMs + MAX_UPCOMING_MS &&
             starts < requested + MAX_UPCOMING_MS &&
             starts < coveredThrough;
    });
    if (!upcoming.length) { reject('no-matching-upcoming-track'); continue; }
    if (upcoming.length !== 1) { reject('multiple-upcoming-copies'); continue; }
    const item = upcoming[0];
    const itemGuid = id(item.guid);
    if (before.has(itemGuid)) { reject('already-present-when-requested'); continue; }
    if (owned.has(itemGuid)) { reject('already-assigned-to-another-request'); continue; }
    // When PlayIt explicitly identifies a clock, NEVER auto-link.
    if (typeof item.sourceClockGuid === 'string' && item.sourceClockGuid.trim() !== '') {
      reject('scheduled-by-clock'); continue;
    }
    // The live PlayIt playout-log API can omit this optional field altogether.
    // A missing/null field is NOT evidence of manual insertion. Our secondary
    // evidence is the exact, unique, newly introduced playout item GUID plus
    // the pre-request baseline. To limit false positives from ordinary clock
    // regeneration, only use that weaker evidence during the request's initial
    // five-minute auto-processing window. Do not reclassify old requests.
    const missingProvenance = item.sourceClockGuid == null;
    if (missingProvenance && (nowMs - requested > 5 * 60_000)) {
      reject('provenance-unknown-outside-safety-window'); continue;
    }
    decisions.push({
      requestId:req.id, reason:missingProvenance ? 'eligible-baseline-only' : 'eligible',
      match: {requestId:req.id, itemGuid:item.guid,
              scheduledStartTime:new Date(time(item.startTime))},
    });
  }
  return decisions;
}

export function findNewManualQueueMatches(
  requests: RequestDto[], snapshot: PlayoutLogItem[], nowMs = Date.now(),
): ManualQueueMatch[] {
  return diagnoseManualQueueMatches(requests,snapshot,nowMs)
    .flatMap(decision => decision.match ? [decision.match] : []);
}
