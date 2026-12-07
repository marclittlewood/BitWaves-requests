# BitWaves Requests — Proper PlayIt ETA Integration

Built against the `BitWaves-requests-main 2(1).zip` source supplied on 7 Dec 2026.
This modifies the existing DigitalOcean request-service application. It does NOT
add an iframe, replace the BitWaves website, or change your Windows ETA task.

## What's fixed

- GET `/api/public/queue` still emits the established fields `status`,
  `expectedPlayTime`, `timingSource`, `position`, `trackArtistTitle`, etc.
- Automatically processed requests are matched to their actual PlayIt playout
  item GUID AND track GUID. Replaced, skipped and already-played items are not
  shown as upcoming.
- A recently HELD request with one unambiguous exact recording already queued
  in PlayIt can appear in the public queue with an estimated time. It stays
  HELD in the database until an admin explicitly links it.
- A HELD request can be safely finalized in the DigitalOcean request admin
  using **Already queued in PlayIt**, which links the request to that PlayIt
  item WITHOUT editing PlayIt or adding another copy of the track.
- Linking changes only the request record to Processed, preventing a 6-hour
  hold timeout from releasing the manually scheduled request later.
- Pending/Processing requests remain visible if PlayIt's API is unavailable.
- Live log is cached for up to 20 seconds to avoid hammering PlayIt.
- No requester names, IPs, notes, track GUIDs or playout item GUIDs are
  included in the public API response.

## Deploy steps — source-based, NOT via VentraIP

1. Back up your actual latest GitHub repository and DigitalOcean app settings.
2. Compare the uploaded source to the current GitHub `main`: the supplied
   archive's file timestamps are September 2026. Merge if the live branch has
   more recent changes — do not blindly overwrite them.
3. Replace/add the files under `server/` and `client/src/` preserving paths.
4. Commit and push to your existing GitHub repository connected to DigitalOcean.
5. Confirm DigitalOcean builds and deploys successfully. No new environment
   variables or database migrations are required for this version.
6. Test the existing public BitWaves Request queue. It consumes the existing
   `/api/public/queue` endpoint. There is no separate iframe.

Local validation if Node + npm dependencies are available:

    npm ci --prefix server
    npm ci --prefix client
    npm run build --prefix server
    npx --prefix server tsc -p server/tsconfig.json --noEmit
    node --experimental-strip-types --test tests/public-queue.test.mjs

CI caveat: in this sandbox, npm packages could not be downloaded because network
access to npm was unavailable. All 6 modified/added TypeScript/TSX files passed
syntax-transpilation checks, and all 20 unit tests passed; full npm/Parcel
build and live DigitalOcean/PlayIt integration have NOT been run here.

## Manual song test (safest)

1. Submit request for the correct library recording.
2. Put it On Hold so the five-minute auto-processor cannot add a duplicate.
3. Manually insert the exact recording into PlayIt Live at a future position.
4. The public queue should now show a tentative 'Scheduled' ETA from PlayIt
   (only if the GUID match is unique). A tentative match is not proof the
   listener request caused that playout item.
5. In the DigitalOcean request app admin, click **Already queued in PlayIt**
   on that Held request. Confirm the action. This LINKS the exact upcoming
   playout item and marks the request Processed without touching PlayIt.
6. Verify the public queue displays the real estimated time, which follows
   PlayIt's live log. Once it has aired it drops out of the upcoming queue.

If the song has already played, the admin link deliberately refuses. For
old manually played held test requests, remove/resolve them separately so
hold expiry cannot insert a duplicate later.

## Security warning

The uploaded repository's `do-app.yaml` contains plaintext, credential-like
values. Do NOT copy/upload that file to GitHub. This patch intentionally
EXCLUDES `do-app.yaml` entirely. Rotate any live PlayIt API keys, admin
passwords and other secrets that were committed or shared in plaintext;
configure secrets in DigitalOcean's protected environment variables instead.
Never share the API key with ChatGPT.

## Rollback

Use the companion rollback ZIP to restore the six modified source files.
The new `server/PublicRequestQueue.ts` should be deleted when rolling back.
Restore your previous GitHub commit and redeploy for a complete rollback.
The admin route makes no PlayIt queue edits or database schema changes.
