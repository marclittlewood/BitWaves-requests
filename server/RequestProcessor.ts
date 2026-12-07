import { RequestAgent } from './RequestAgent';
import { Requests } from './Requests';
import { diagnoseManualQueueMatches } from './ManualQueueDetection';

export class RequestProcessor {
  private isRunning = false;
  private lastDiagnosis = new Map<string, {reason: string; at: number}>();
  private disabledLogged = false;

  constructor(private requests: Requests, private requestAgent: RequestAgent) {
    const g: any = global as any;
    if (g.__bwProcessorStarted) return;
    g.__bwProcessorStarted = true;

    setInterval(() => {
      this.processRequests().catch(err => console.error('Processor error:', err));
    }, 10000);
    this.processRequests().catch(() => {});
  }

  /**
   * Read-only PlayIt check. Only associates a request when an exact recording
   * appears as one NEW unclocked playout item after the baseline captured at
   * submission. The 5-minute automatic processor remains a separate path.
   */
  private async linkNewManualQueueItems(forceFresh: boolean): Promise<void> {
    if (process.env.AUTO_LINK_MANUAL_REQUESTS === 'false') {
      if (!this.disabledLogged) {
        console.warn('[manual-queue-detection] disabled by AUTO_LINK_MANUAL_REQUESTS=false');
        this.disabledLogged = true;
      }
      return;
    }
    const all = await this.requests.getRequests('all', Number.MAX_SAFE_INTEGER);
    const active = all.filter(r => r.status === 'pending' || r.status === 'held');
    if (!active.length) return;
    if (!active.some(r => Array.isArray(r.manualQueueBaselineItemGuids))) {
      const now = Date.now();
      for (const req of active) {
        if (now - new Date(req.requestedAt).getTime() > 10 * 60_000) continue;
        const prior = this.lastDiagnosis.get(req.id);
        if (!prior || now - prior.at > 300_000) {
          console.info('[manual-queue-detection]', req.id.slice(0,8), 'missing-baseline');
          this.lastDiagnosis.set(req.id, {reason:'missing-baseline', at:now});
        }
      }
      return;
    }
    let snapshot;
    try {
      snapshot = (await this.requestAgent.getManualScheduleSnapshot(forceFresh)).items;
    } catch (error) {
      console.warn('Manual queue check unavailable; no request automatically linked:', error);
      return;
    }
    const diagnoses = diagnoseManualQueueMatches(all, snapshot);
    // Limit diagnostics to recent requests and emit only on change / every
    // five minutes. No listener names, IP addresses or credentials are logged.
    const now = Date.now();
    for (const d of diagnoses) {
      const req = all.find(r => r.id === d.requestId);
      if (!req || now - new Date(req.requestedAt).getTime() > 10 * 60_000) continue;
      const prior = this.lastDiagnosis.get(d.requestId);
      if (!prior || prior.reason !== d.reason || now - prior.at > 300_000) {
        console.info('[manual-queue-detection]', d.requestId.slice(0, 8), d.reason);
        this.lastDiagnosis.set(d.requestId, {reason:d.reason, at:now});
      }
    }
    if (this.lastDiagnosis.size > 500) this.lastDiagnosis.clear();
    for (const decision of diagnoses) {
      if (!decision.match) continue;
      const match = decision.match;
      const success = await this.requests.autoLinkManuallyQueuedRequest(
        match.requestId, match.itemGuid, match.scheduledStartTime
      );
      if (success) {
        console.log('Matched newly queued manual PlayIt item (no playlist edit):', match.requestId);
      }
    }
  }

  /** For the authenticated 'Process Now' action, recheck the manual queue first. */
  async checkManuallyQueuedNow(): Promise<boolean> {
    // Fail closed rather than running Process Now concurrently with the timer.
    if (this.isRunning) return false;
    this.isRunning = true;
    try { await this.linkNewManualQueueItems(true); return true; }
    finally { this.isRunning = false; }
  }

  async processRequests() {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      // Detect before hold expiry and before ANY automatic insertion.
      const due = await this.requests.getAutoProcessEligible();
      await this.linkNewManualQueueItems(due.length > 0);
      await this.requests.releaseExpiredHolds();
      const queue = await this.requests.getAutoProcessEligible();
      if (!queue.length) return;

      const availableItems = await this.requestAgent.getAvailableItems();
      if (!availableItems.length) return;

      for (const request of queue) {
        // Narrow the final race window: rescan fresh immediately before
        // claiming an eligible request and editing a PlayIt request slot.
        await this.linkNewManualQueueItems(true);
        const claimed = await this.requests.setProcessing(request.id, true);
        if (!claimed) continue; // already linked or Held during the check

        let processed = false;
        for (const item of [...availableItems]) {
          try {
            const result = await this.requestAgent.requestTrack(
              request.trackGuid,
              item,
              request.requestedBy + (request.message ? ` — ${request.message}` : '')
            );
            if (result.success) {
              await this.requests.markProcessed(request.id, {
                requestItemGuid: result.requestItemGuid,
                expectedPlayTime: result.scheduledStartTime,
              });
              const idx = availableItems.indexOf(item);
              if (idx >= 0) availableItems.splice(idx, 1);
              processed = true;
              console.log('Processed request:', request.id,
                result.sweeperTrackGuid ? `(sweeper ${result.sweeperTrackGuid})` : '(no sweeper)');
              break;
            }
          } catch (e) {
            console.error('Failed processing request', request.id, e);
          }
        }
        if (!processed) {
          await this.requests.setProcessing(request.id, false);
          break;
        }
      }
    } finally {
      this.isRunning = false;
    }
  }
}
