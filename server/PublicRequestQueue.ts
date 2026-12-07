import type { RequestDto } from '../shared/RequestDto';
import type { PlayoutLogItem } from './PlayItLiveApiClient';

/** Only public, privacy-safe fields. Never return requesters, notes, IPs or item GUIDs. */
export interface PublicQueueEntry {
  id: string;
  position: number;
  trackArtistTitle: string;
  status: 'pending' | 'processing' | 'scheduled';
  requestedAt: string;
  expectedPlayTime?: string;
  timingSource?: 'live-log' | 'stored' | 'matching-track';
  /** Matching a song isn't proof this particular request caused it to be queued. */
  timingNote?: string;
}

interface Candidate {
  entry: Omit<PublicQueueEntry, 'position'>;
  sortTime: number;
  scheduled: boolean;
}

const MAX_UPCOMING_MS = 3 * 60 * 60 * 1000;
const MAX_MANUAL_REQUEST_AGE_MS = 3 * 60 * 60 * 1000;
const MIN_FUTURE_MS = -20 * 1000;
// Retain a processed request's last *confirmed placement* until its scheduled start,
// even if PlayIt's limited current/next-hour read does not include that item.
// Never turn an expired recorded time back into a future ETA.
const MAX_STORED_PROCESSED_AGE_MS = 12 * 60 * 60 * 1000;

function timeOf(value: unknown): number {
  const text = value instanceof Date
    ? (Number.isFinite(value.getTime()) ? value.toISOString() : '') : value;
  if (typeof text !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(text)) {
    return NaN;
  }
  return Date.parse(text);
}

function normalizedGuid(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function upcoming(item: PlayoutLogItem, nowMs: number): boolean {
  if (!item || item.type !== 'track' || item.hasPlayed || item.isInPast || item.willSkip || item.isSoftDeleted || item.isInvalid) {
    return false;
  }
  const start = timeOf(item.startTime);
  return Number.isFinite(start) && start >= nowMs + MIN_FUTURE_MS && start <= nowMs + MAX_UPCOMING_MS;
}

/** Pick a recording only when one exact, eligible PlayIt item is available. */
export function findUniqueUpcomingRecording(
  snapshot: PlayoutLogItem[],
  trackGuid: string,
  assignedPlayoutGuids: Iterable<string>,
  nowMs: number = Date.now(),
): PlayoutLogItem | null {
  const wanted = normalizedGuid(trackGuid);
  if (!wanted) return null;
  const taken = new Set(Array.from(assignedPlayoutGuids, normalizedGuid));
  const matches = snapshot.filter(item =>
    upcoming(item, nowMs) &&
    normalizedGuid(item.trackGuid) === wanted &&
    !taken.has(normalizedGuid(item.guid))
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Compose the existing public queue from the *actual* PlayIt playout items.
 *
 * Assigned requests: resolve exact playout-item GUID AND the intended track GUID.
 * Manually queued requests: a recent Pending, Processing, or Held request can
 * display an ETA when precisely one unassigned upcoming PlayIt item matches
 * its exact recording GUID and only one eligible request targets that recording.
 * This is a display-only match. It does not mark the request processed, place
 * the request on Hold, or prevent the automatic processor running.
 *
 * Held requests remain HELD in storage. This function has no side effects and
 * does not cause PlayIt to schedule or process anything.
 */
export function buildPublicRequestQueue(
  all: RequestDto[],
  liveSnapshot: PlayoutLogItem[] | null,
  titleForTrack: (trackGuid: string) => string | undefined,
  limit: number,
  nowMs: number = Date.now(),
): { success: true; total: number; items: PublicQueueEntry[]; serverNow: string; scheduleAvailable: boolean } {
  const countLimit = Number.isFinite(limit) ? Math.max(1, Math.min(30, Math.floor(limit))) : 12;
  const eligibleItems = liveSnapshot?.filter(item => upcoming(item, nowMs)) ?? [];
  const liveById = new Map(eligibleItems.map(item => [normalizedGuid(item.guid), item]));
  // Include played, skipped, replaced and deleted items. If we actually see the
  // assigned playout ID in a terminal/changed state, we must NOT resurrect it
  // using an old estimated time merely because the eligible list excludes it.
  const allLiveById = new Map((liveSnapshot ?? []).map(item => [normalizedGuid(item.guid), item]));
  const liveByTrack = new Map<string, PlayoutLogItem[]>();
  for (const item of eligibleItems) {
    const trackId = normalizedGuid(item.trackGuid);
    if (!trackId) continue;
    const list = liveByTrack.get(trackId) ?? [];
    list.push(item);
    liveByTrack.set(trackId, list);
  }

  const title = (r: RequestDto) => r.trackArtistTitle || titleForTrack(r.trackGuid) || 'Requested song';
  const validRequestTime = (r: RequestDto): number => timeOf(r.requestedAt);
  const active = all.filter(r => r.status !== 'deleted');
  const ownedItemGuids = new Set(active
    .filter(r => r.status === 'processed' && r.assignedPlayoutItemGuid)
    .map(r => normalizedGuid(r.assignedPlayoutItemGuid)));
  // Include pending/processing in the uniqueness check, otherwise a held request
  // could claim the same queued song as another active listener's request.
  const manualCandidates = active.filter(r =>
    (r.status === 'pending' || r.status === 'processing' || r.status === 'held') &&
    Number.isFinite(validRequestTime(r)) &&
    nowMs - validRequestTime(r) >= 0 &&
    nowMs - validRequestTime(r) < MAX_MANUAL_REQUEST_AGE_MS);
  const candidateCountByTrack = new Map<string, number>();
  for (const r of manualCandidates) {
    const id = normalizedGuid(r.trackGuid);
    if (!id) continue;
    candidateCountByTrack.set(id, (candidateCountByTrack.get(id) ?? 0) + 1);
  }

  function uniqueManualMatch(r: RequestDto): PlayoutLogItem | null {
    if (liveSnapshot === null || !manualCandidates.includes(r)) return null;
    const trackId = normalizedGuid(r.trackGuid);
    if (!trackId || candidateCountByTrack.get(trackId) !== 1) return null;
    const matches = (liveByTrack.get(trackId) ?? [])
      .filter(item => !ownedItemGuids.has(normalizedGuid(item.guid)));
    return matches.length === 1 ? matches[0] : null;
  }

  const visible: Candidate[] = [];
  for (const r of active) {
    const requestedAt = validRequestTime(r);
    if (!Number.isFinite(requestedAt)) continue;
    const base = {
      id: r.id,
      trackArtistTitle: title(r),
      requestedAt: new Date(requestedAt).toISOString(),
    };

    if (r.status === 'pending' || r.status === 'processing') {
      const matched = uniqueManualMatch(r);
      if (matched) {
        const when = timeOf(matched.startTime);
        visible.push({
          entry: {
            ...base, status: 'scheduled', expectedPlayTime: new Date(when).toISOString(),
            timingSource: 'matching-track',
            timingNote: 'Matching recording is queued. Request still ' + r.status +
              '; it may still be processed automatically unless placed on Hold or linked by an admin.',
          },
          sortTime: when, scheduled: true,
        });
      } else {
        visible.push({
          entry: { ...base, status: r.status }, sortTime: requestedAt, scheduled: false,
        });
      }
      continue;
    }

    if (r.status === 'processed') {
      const assignedId = normalizedGuid(r.assignedPlayoutItemGuid);
      const matching = assignedId ? liveById.get(assignedId) : undefined;
      if (matching && normalizedGuid(matching.trackGuid) === normalizedGuid(r.trackGuid)) {
        const when = timeOf(matching.startTime);
        visible.push({
          entry: {
            ...base, status: 'scheduled', expectedPlayTime: new Date(when).toISOString(),
            timingSource: 'live-log',
          },
          sortTime: when, scheduled: true,
        });
        continue;
      }

      // PlayIt has explicitly reported that exact playout item, but it is now
      // played/past/skipped/deleted, has changed tracks or is otherwise not an
      // eligible upcoming item. Do not display a stale saved schedule over it.
      if (assignedId && allLiveById.has(assignedId)) continue;

      // A successfully placed request may momentarily disappear from the live
      // snapshot before playback: PlayIt exposes only a limited time window and
      // item GUIDs sometimes aren't present in that read. The request database
      // has an ETA captured when scheduling/auto-linking succeeded. Keep it on
      // the listener's queue until that time, without touching request status.
      const stored = timeOf(r.expectedPlayTime);
      const processedAt = timeOf(r.processedAt);
      const ageAnchor = Number.isFinite(processedAt) ? processedAt : requestedAt;
      if (Number.isFinite(stored) && stored > nowMs &&
          stored <= nowMs + MAX_UPCOMING_MS &&
          ageAnchor <= nowMs && nowMs - ageAnchor < MAX_STORED_PROCESSED_AGE_MS) {
        visible.push({
          entry: {
            ...base, status: 'scheduled', expectedPlayTime: new Date(stored).toISOString(),
            timingSource: 'stored',
            timingNote: 'Last recorded PlayIt scheduled time; live position not currently confirmed',
          },
          sortTime: stored, scheduled: true,
        });
      }
      continue;
    }

    if (r.status === 'held') {
      // Held requests only appear publicly if a unique, exact upcoming copy
      // exists. The Hold itself remains unchanged in the request database.
      const matched = uniqueManualMatch(r);
      if (!matched) continue;
      const when = timeOf(matched.startTime);
      visible.push({
        entry: {
          ...base, status: 'scheduled', expectedPlayTime: new Date(when).toISOString(),
          timingSource: 'matching-track',
          timingNote: 'Matching recording is queued in PlayIt; attribution to this request is not verified',
        },
        sortTime: when, scheduled: true,
      });
    }
  }

  // Scheduled songs first, in actual playing order. Pending queue follows.
  visible.sort((a, b) => (a.scheduled === b.scheduled)
    ? a.sortTime - b.sortTime
    : a.scheduled ? -1 : 1);
  return {
    success: true,
    total: visible.length,
    items: visible.slice(0, countLimit).map((row, position) => ({ ...row.entry, position: position + 1 })),
    serverNow: new Date(nowMs).toISOString(),
    scheduleAvailable: liveSnapshot !== null,
  };
}
