import express, { Request, Response } from 'express';
import path from 'path';
import dotenv from 'dotenv';
import { Tracks } from './Tracks';
import { Requests } from './Requests';
import { PlayItLiveApiClient } from './PlayItLiveApiClient';
import { RequestProcessor } from './RequestProcessor';
import { RequestAgent } from './RequestAgent';
import { authenticateJWT, login } from './auth';
import { SettingsDto } from '../shared/SettingsDto';
import { buildPublicRequestQueue, findUniqueUpcomingRecording } from './PublicRequestQueue';
import { captureManualQueueBaseline } from './ManualQueueDetection';

if (process.env.NODE_ENV !== 'production') {
 dotenv.config();
}

const app = express();
app.set('trust proxy', true);
app.use(express.json());
app.use(express.static(path.join(__dirname, '../client/dist')));

const PORT = Number(process.env.PORT || 3000);
const MAX_REQUESTS_PER_HOUR = Number(process.env.MAX_REQUESTS_PER_HOUR || 4);
const MAX_REQUESTS_PER_DAY = Number(process.env.MAX_REQUESTS_PER_DAY || 20);
const MAX_MESSAGE_LENGTH = 150;

const requiredEnvVars = ['PLAYIT_LIVE_BASE_URL', 'PLAYIT_LIVE_API_KEY'];
requiredEnvVars.forEach((varName) => {
 if (!process.env[varName]) {
  console.error(`Error: ${varName} is required but not set`);
 }
});

const playItLiveBaseUrl = process.env.PLAYIT_LIVE_BASE_URL!;
const playItLiveApiKey = process.env.PLAYIT_LIVE_API_KEY!;
const requestableTrackGroupName = process.env.REQUESTABLE_TRACK_GROUP_NAME;
const requestSweeperTrackGroupName = process.env.REQUEST_SWEEPER_TRACK_GROUP_NAME;
const requestSweeperPlaceholderTrackName = process.env.REQUEST_SWEEPER_PLACEHOLDER_TRACK_NAME || 'Request Sweeper Placeholder';
const normalSweeperTrackGroupNames = (
 process.env.NORMAL_SWEEPER_TRACK_GROUP_NAMES ||
 process.env.NORMAL_IMAGING_TRACK_GROUP_NAMES ||
 ''
)
 .split(/[,;\n]/)
 .map(name => name.trim())
 .filter(Boolean);

const playItLiveApiClient = new PlayItLiveApiClient(playItLiveBaseUrl, playItLiveApiKey);
const tracks = new Tracks(
 playItLiveApiClient,
 requestableTrackGroupName,
 requestSweeperTrackGroupName,
 normalSweeperTrackGroupNames
);
tracks.init();

const requests = new Requests();
requests.init();

const requestAgent = new RequestAgent(playItLiveApiClient, tracks, requestSweeperPlaceholderTrackName);
const requestProcessor = new RequestProcessor(requests, requestAgent);

function getClientIp(req: Request): string {
 const xff = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
 const raw = xff ?? req.socket.remoteAddress ?? (req as any).ip ?? '';
 const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
 return ip || 'unknown';
}

// Routes
app.get('/api/tracks', (req, res) => {
 res.json(tracks.getRequestableTracks());
});

app.get('/api/settings', (req, res) => {
 const settings: SettingsDto = { maxMessageLength: MAX_MESSAGE_LENGTH };
 res.json(settings);
});

// Public, privacy-safe request feed for the BitWaves website.
// Matches auto-assigned PlayIt items by exact playout-item GUID. For a manually
// queued HELD request, show an ETA only when a unique upcoming recording GUID
// matches. No listener names, messages, IPs or PlayIt item IDs leave this API.
app.get('/api/public/queue', async (req: Request, res: Response) => {
 try {
  const requestedLimit = Number(req.query.limit || 12);
  const limit = Number.isFinite(requestedLimit)
   ? Math.max(1, Math.min(30, Math.floor(requestedLimit)))
   : 12;
  const all = await requests.getRequests('all', 500);
  let liveSnapshot = null;
  try {
   liveSnapshot = await requestAgent.getLiveScheduleSnapshot();
  } catch (error) {
   // Do not fail the public request page if PlayIt's remote server is offline.
   // Pending requests remain visible; no new ETA is invented.
   console.warn('Unable to refresh public request times from PlayIt:', error);
  }
  const queue = buildPublicRequestQueue(
   all, liveSnapshot, guid => tracks.getTrackByGuid(guid)?.artistTitle, limit
  );
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.json(queue);
 } catch (error) {
  console.error('Error fetching public request queue:', error);
  res.status(500).json({ success: false, message: 'Request queue unavailable' });
 }
});

app.post('/api/requestTrack', async (req: Request, res: Response) => {
 try {
  const { trackGuid, requestedBy, message } = req.body || {};

  // Per-track cooldown (default 6 hours; override with env REQUEST_TRACK_COOLDOWN_HOURS)
  try {
   const hours = Number(process.env.REQUEST_TRACK_COOLDOWN_HOURS || 6);
   const cooldownMs = hours * 60 * 60 * 1000;
   if (trackGuid) {
    const cd = requests.isWithinCooldown(trackGuid, cooldownMs);
    if (cd.blocked) {
     res.status(429).json({
      success: false,
      error: 'COOLDOWN_ACTIVE',
      cooldownHours: hours,
      nextAllowedAt: cd.nextAllowedAt,
     });
     return;
    }
   }
  } catch (e) {
   console.error('Cooldown check error', e);
  }

  const clientIp = getClientIp(req);
  const messageString = (message ?? '').toString();
  const trimmedMessage = messageString.slice(0, MAX_MESSAGE_LENGTH);

  if (!trackGuid || !requestedBy) {
   res.status(400).json({ success: false, message: 'Track GUID and requester name are required' });
   return;
  }

  const { perHour, perDay } = await requests.getCountsByIp(clientIp);
  if (perHour >= MAX_REQUESTS_PER_HOUR) {
   res.status(429).json({
    success: false,
    message: `Per-IP limit reached: max ${MAX_REQUESTS_PER_HOUR} requests per hour.`,
   });
   return;
  }

  if (perDay >= MAX_REQUESTS_PER_DAY) {
   res.status(429).json({
    success: false,
    message: `Per-IP limit reached: max ${MAX_REQUESTS_PER_DAY} requests per 24 hours.`,
   });
   return;
  }

  const foundTrack = tracks.getTrackByGuid(trackGuid);
  const trackArtistTitle = foundTrack?.artistTitle;
  // Snapshot the EXISTING queue before accepting the listener request.
  // If PlayIt is offline, the request still works normally but cannot be
  // automatically linked to a manually inserted song without staff review.
  let manualBaseline: {capturedAt: Date; itemGuids: string[]; windowEnd: Date} | undefined;
  try {
   const snapshot = await requestAgent.getManualScheduleSnapshot(true);
   manualBaseline = {
    capturedAt: new Date(),
    windowEnd: snapshot.windowEnd,
    itemGuids: captureManualQueueBaseline(snapshot.items, trackGuid),
   };
  } catch (error) {
   console.warn('Manual queue baseline unavailable for new request; normal request processing retained.');
  }
  const addedRequest = await requests.addRequest(
   trackGuid,
   requestedBy,
   trimmedMessage,
   clientIp,
   trackArtistTitle,
   manualBaseline
  );

  // Returning the ID allows the BitWaves website to highlight this listener's
  // request in the public pending queue on that device.
  res.json({ success: true, requestId: addedRequest.id });
 } catch (error) {
  console.error('Error processing request:', error);
  res.status(500).json({ success: false, message: 'Internal server error' });
 }
});

app.post('/api/login', login);

app.get('/api/requests', authenticateJWT, async (req, res) => {
 try {
  const status = (req.query.status as string) || 'unprocessed'; // 'unprocessed' | 'processed' | 'all'
  const limit = Number(req.query.limit || 200);
  const all = await requests.getRequests();
  let list = all;

  if (status === 'unprocessed') {
   list = all.filter(r => !r.processedAt);
  } else if (status === 'processed') {
   list = all.filter(r => !!r.processedAt);
  } // 'all' => no filtering

  // newest first, by requestedAt (fallback to processedAt if needed)
  list.sort((a, b) => {
   const aTs = new Date((a as any).requestedAt ?? (a as any).processedAt ?? 0).getTime();
   const bTs = new Date((b as any).requestedAt ?? (b as any).processedAt ?? 0).getTime();
   return bTs - aTs;
  });

  res.json(limit ? list.slice(0, limit) : list);
 } catch (e) {
  console.error('Error fetching requests:', e);
  res.status(500).json({ success: false, message: 'Internal server error' });
 }
});

app.delete('/api/requests/:id', authenticateJWT, async (req, res) => {
 const ok = await requests.deleteRequest(req.params.id);
 if (ok) {
  res.json({ success: true });
 } else {
  res.status(404).json({ success: false, message: 'Request not found' });
 }
});

// Link a manually queued song to a held request WITHOUT editing PlayIt.
// Requires a deliberate admin action to avoid attributing an ordinary
// rotation play to a listener request by coincidence.
app.post('/api/requests/:id/link-manual', authenticateJWT, async (req: Request, res: Response) => {
 try {
  const all = await requests.getRequests('all', 500);
  const selected = all.find(r => r.id === req.params.id);
  if (!selected) {
   res.status(404).json({ success: false, message: 'Request not found.' }); return;
  }
  if (selected.status !== 'held') {
   res.status(409).json({ success: false, message: 'Place the request on Hold before linking a song manually.' }); return;
  }
  const snapshot = await requestAgent.getLiveScheduleSnapshot();
  const ownedItems = all.filter(r => r.status === 'processed' && !!r.assignedPlayoutItemGuid)
   .map(r => r.assignedPlayoutItemGuid!);
  const matched = findUniqueUpcomingRecording(snapshot, selected.trackGuid, ownedItems);
  if (!matched) {
   res.status(409).json({
    success: false,
    message: 'No unique upcoming copy of this exact recording was found in PlayIt. Check the track and queue, then retry.',
   }); return;
  }
  const start = new Date(matched.startTime);
  const linked = await requests.linkHeldRequestToExistingPlayoutItem(selected.id, matched.guid, start);
  if (!linked) {
   res.status(409).json({ success: false, message: 'Request changed or song slot is already linked. Refresh and retry.' }); return;
  }
  res.json({ success: true, status: 'processed', expectedPlayTime: start.toISOString() });
 } catch (error) {
  console.error('Manual PlayIt link failed:', error);
  res.status(503).json({ success: false, message: 'Unable to check PlayIt right now. The request remains on Hold.' });
 }
});

// --- Admin request workflow endpoints (Hold / Unhold / Process Now) ---
app.post('/api/requests/:id/hold', authenticateJWT, async (req: Request, res: Response) => {
 const ok = await requests.holdRequest(req.params.id);
 if (!ok) {
  res.status(404).json({ success: false, message: 'Request not found' });
  return;
 }
 res.json({ success: true });
});

app.post('/api/requests/:id/unhold', authenticateJWT, async (req: Request, res: Response) => {
 const ok = await requests.unholdRequest(req.params.id);
 if (!ok) {
  res.status(404).json({ success: false, message: 'Request not found' });
  return;
 }
 res.json({ success: true });
});

app.post('/api/requests/:id/process', authenticateJWT, async (req: Request, res: Response) => {
 try {
  const id = req.params.id;

  // An announcer may have placed this song manually moments before clicking
  // Process Now. Check fresh schedule evidence BEFORE claiming a second slot.
  const checked = await requestProcessor.checkManuallyQueuedNow();
  if (!checked) {
   res.status(409).json({ success: false, message: 'Request processor busy; refresh and retry.' }); return;
  }
  const currentList = await requests.getRequests('all', Number.MAX_SAFE_INTEGER);
  const currentRequest = currentList.find(r => r.id === id);
  if (currentRequest?.status === 'processed' &&
      currentRequest.assignmentSource === 'announcer-manual-detected') {
   res.json({ success: true, status: 'processed', detectedManual: true }); return;
  }

  // Load first so we can handle 'held'
  const allBefore = await requests.getRequests('all');
  const existing = allBefore.find(r => r.id === id);
  if (!existing) {
   res.status(404).json({ success: false, message: 'Request not found' });
   return;
  }

  // If held, unhold so we can claim
  if (existing.status === 'held') {
   const unheld = await requests.unholdRequest(id);
   if (!unheld) {
    res.status(409).json({ success: false, message: 'Unable to unhold request' });
    return;
   }
  }

  // Claim for immediate processing
  const claimed = await requests.setProcessing(id, true);
  if (!claimed) {
   res.status(409).json({ success: false, message: 'Unable to claim request for processing' });
   return;
  }

  // Re-fetch for TS narrowing
  const all = await requests.getRequests('all');
  const found = all.find(r => r.id === id);
  if (!found) {
   await requests.setProcessing(id, false);
   res.status(404).json({ success: false, message: 'Request not found' });
   return;
  } else {
   const note = `${found.requestedBy ?? ''}${found.message ? ' - ' + found.message : ''}`;
   const pairs = await requestAgent.getAvailableItems();
   if (!pairs || pairs.length === 0) {
    await requests.setProcessing(id, false);
    res.status(409).json({ success: false, message: 'No available request slots in playout log.' });
    return;
   }

   let processed = false;
   for (const pair of pairs) {
    try {
     const ok = await requestAgent.requestTrack(
      found.trackGuid,
      pair,
      note
     );
     if (ok.success) {
      await requests.markProcessed(id, {
       requestItemGuid: ok.requestItemGuid,
       expectedPlayTime: ok.scheduledStartTime,
      });
      processed = true;
      break;
     }
    } catch {
     // try next slot
    }
   }

   if (!processed) {
    await requests.setProcessing(id, false);
    res.status(502).json({ success: false, message: 'Failed to process request via PlayIt Live.' });
    return;
   }

   res.json({ success: true });
  }
 } catch (err) {
  console.error('Immediate process error:', err);
  res.status(500).json({ success: false, message: 'Internal server error' });
 }
});

app.get('*', (req, res) => {
 res.sendFile(path.join(__dirname, '../client/dist', 'index.html'));
});

app.listen(PORT, () => {
 console.log(`Server is running on port ${PORT}`);
});
