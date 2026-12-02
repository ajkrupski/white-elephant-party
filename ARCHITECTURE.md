# White Elephant implementation contract

Build a public, original White Elephant app for a remote team. Public shell; rooms protected by server-checked passphrases and opaque per-player tokens. No accounts needed for guests. Site ownership uses a server-configured HOST_KEY (master code); delegated organizers use separately revocable host codes. No shipping addresses collected.

## Ownership and delivery
- Frontend agent: `public/index.html`, `public/app.js`, `public/styles.css`, any `public/` assets. Accessible, responsive and polished.
- Engine agent: `shared/game.mjs`, `tests/game.test.mjs`. Pure rules and viewer-safe state.
- Backend agent: `server/` modules, `migrations/`, `tests/api.test.mjs`. D1 production adapter, file persistence locally, authentication and HTTP API.
- Root: package/build/deployment configuration, integration, browser verification, GitHub repository, documentation.

## Runtime
Vanilla ES modules in the browser. Node 18+ local dev server. A bundled Cloudflare Worker exports `fetch(request, env, ctx)`. Production persistence uses D1 binding `DB` and private R2 binding `BUCKET`. Small complete room state saved with optimistic revision comparison in one atomic row update. Poll once per second while playing, every 3 seconds in lobby; refetch on focus/reconnect. The first release uses HTTP polling rather than WebSockets. No automatic link scraping.

## HTTP API (JSON, no sensitive values in URLs)
- `GET /api/health` -> `{ok:true}`.
- `POST /api/organizers/list` body `{masterCode}` -> `{organizers:[{id,label,createdAt,revokedAt}]}`. Master-only management; list never contains raw codes or their hashes.
- `POST /api/organizers/create` body `{masterCode,label,requestId}` -> `{organizer,code}` (201). Named organizer codes are generated securely, stored as hashes, and returned on creation or an identical idempotent retry. No credentials in URLs. The browser preserves the request ID after an uncertain response so a retry cannot silently create a second code.
- `POST /api/organizers/:id/revoke` body `{masterCode}` -> `{organizer}`. Idempotently blocks new hosting and recovery with that organizer code; existing party tokens remain valid. Organizer records persist independently of room expiry.
- `POST /api/organizers/swaps` body `{masterCode,organizerId?,cursor?}` -> `{swaps,nextCursor}`. Master-only metadata listing, newest first, with 50 swaps per page. Omit `organizerId` for all swaps, use null for master/legacy swaps, or an organizer ID to filter. Includes revoked organizers' swaps; excludes expired rooms. Metadata contains title, organizer ID, phase/status, participant and gift counts, creation/expiry, and export availability, without sessions or concealed gift details.
- `POST /api/organizers/swaps/:id/export` body `{masterCode}` -> downloadable CSV. Master-only export for a completed, unexpired swap after the final presentation ends. Uses the same CSV escaping and columns as host export, without taking over the host seat or changing the room.
- `POST /api/rooms` body `{hostKey,title,name,passphrase,rules:{maxSteals,finalSwap,finishMode?}}` -> `{roomId,token,playerId,state}`. `finishMode` is `classic` (default, including legacy rooms) or `chaos`. Chaos overrides the classic final swap and normalizes `finalSwap:false`. Host is also a player. Title 1..80; names 1..32; passphrase 8..128. Accepts the master or an active organizer code; saves organizerId privately on the room. Fail closed when the master is not configured.
- `POST /api/rooms/:id/join` body `{name,passphrase}` -> same session response. Joining allowed only in lobby; reject duplicate names rather than allowing impersonation.
- `POST /api/rooms/:id/recover-host` body `{hostKey,passphrase,requestId}` -> same session response, no bearer token needed. Requires the master or the active organizer code that created this room, plus the room codeword. Organizer revocation is rechecked atomically at commit; master recovery also supports legacy rooms. Atomically rotates only the original host's credential, increments the revision, and preserves gameplay, guest sessions, and expiration. Works in every phase and on existing rooms. CAS retries retain simultaneous guest moves. A bounded request history makes retries idempotent and rejects superseded recovery requests. Rate limit per IP; never store raw credentials.
- `GET /api/rooms/:id` with `Authorization: Bearer TOKEN` -> `{state}`.
- `POST /api/rooms/:id/actions` with Bearer token body `{requestId,expectedVersion,type,...payload}` -> `{state}`. Actions: `gift` with `{title,description,url,imageUrl}`; `start`; `open` with `{giftId,asPlayerId?}`; `steal` with `{giftId,asPlayerId?}`; `pass` (final swap declined, `{asPlayerId?}`); `pause`; `resume`; `undo`; `recover` with `{playerId}` -> `{state,recoveryToken,playerId}` (host rotates guest token; never host); `remove` with `{playerId}` (lobby only, never host); `end` (host ends early with explicit UI confirmation). Normal host acting on behalf of the active player allowed, marked in history.
- `GET /api/rooms/:id/export` authorized host only -> downloadable CSV. Results only after finished.
- `POST /api/rooms/:id/photos` with Bearer token and raw JPEG/PNG/WebP body up to 1 MiB -> `{imageUrl,state}` (201). Lobby only; validates signatures and dimensions, rate limits uploads, then stores an immutable object and commits private metadata with a room revision check. The subsequent `gift` action attaches that URL only for its uploader. Each player may retain one attached and one pending photo; replacement, removal and start prune unused files.
- `GET /api/rooms/:id/photos/:photoId` with Bearer token -> image bytes. Requires unexpired room membership, and either ownership of the upload or a revealed linked gift. Accepted openings allow preload during the shared lead-in. No tokens in URLs; no public bucket access. Client fetches into revocable blob URLs, never forwards credentials to external image hosts, and updates mounted animation images without restarting them. Reads use no-store. Room expiry revokes access immediately; a bounded opportunistic sweep deletes expired objects.
- Errors `{error:{code,message}}` with appropriate 400/401/403/404/409/429. Version mismatch is 409, refetch state; preserve form text.
- Set no-store for API responses. Production CORS allows configured `ALLOWED_ORIGINS` (comma separated), same origin, and localhost only in dev. CORS is not authorization.

## Shared presentation timing
The service atomically saves an opening or steal with `room.presentation`: a unique move ID, a public event, `startsAt`, `revealsAt`, `endsAt` (server epoch milliseconds), and the minimal public board fields from before that move. A two-second lead-in accommodates the one-second polls. Opening lasts 3 seconds; a single steal lasts 3.2 seconds. Swaps last 5 seconds: the chosen gift arrives first, then the initiator's gift returns at `secondTransferAt` (1.8 seconds after the start). Both transfers finish before the next-turn caption at 3.2 seconds. All viewers receive the same schedule. The public board, roster, history and results hold their prior values until `endsAt`; the presentation carries only the selected gift or the two already opened gifts involved in a swap. No unrelated unopened gift is exposed.

`open`, `steal` and `pass` return `409 presentation_in_progress` with `Retry-After` before that deadline, including host proxies. Repeated request IDs return the original schedule. Undo and early finish cancel it; pause and credential recovery preserve it. Export waits for the final presentation. The deadline expires without a write or participant acknowledgements, so no absent client or host process can stall the game. The API's `presentation` field becomes `null` at expiry even when the revision stays unchanged; clients detect that and reject late snapshots that would reintroduce the old hold.

`X-Server-Received` and `X-Server-Time` are exposed over CORS for clock calibration. Clients use the lowest-delay recent sample and a monotonic clock, schedule phases at absolute deadlines, and seek CSS animations using negative delays on late arrival. Returning clients join in progress and expired events do not replay. Reduced-motion views use the same reveal and finish deadlines. This is best-effort synchronization over HTTP, not a guarantee against arbitrarily late delivery or suspended browsers.

## Shared engine module exports
- `createGame({id,title,hostId,hostName,rules})` returns game with host participant, `phase:'lobby'`, `paused:false`.
- `applyAction(game, actorId, action, context = {})` returns a NEW game, throws `GameError` with `.code`, `.status`. Actor is server-authenticated. Context can supply `shuffle` for deterministic tests; default random shuffle at start.
- `getPublicState(game, viewerId)` returns the shape below. Must not leak other unopened gifts' details, submitters, descriptions, links, or images, including history/undo.
- `GameError` export.
- `WRAPPING_OPTIONS` lists allowed paper colors, patterns, bow styles, and bow colors. `resolveWrapping(value,index)` safely resolves a complete style for rendering old or current gifts. Gift submissions may include a complete `wrapping:{paperColor,pattern,bowStyle,bowColor}` from those enums; malformed styles are rejected, and omission preserves an existing selection. Wrapping is public decoration, while gift contents and submitter identity retain their existing visibility rules.

Engine stores game fields and `history` (human-readable event objects `{id,text,at}`; avoid unrevealed secrets), plus bounded internal undo snapshots if convenient. Service adds `version` to returned public state; version starts at 0 and increments on every mutation. Backend handles join by engine action `join` with `{playerId,name}` from trusted server. Engine need not handle token recovery; backend appends generic event/version if desired.

Public state:
```
{
 id,title,phase:'lobby'|'playing'|'final'|'chaos'|'finished',paused,
 hostId,myId,isHost,version,
 rules:{maxSteals:3,finalSwap:true,finishMode:'classic'},
 players:[{id,name,giftSubmitted,heldGiftId:null,turnNumber:null}],
 gifts:[{id,opened,ownerId:null,stealCount:0,locked:false,title:null,description:null,url:null,imageUrl:null,submittedBy:null,wrapping}],
 myGift:null|{id,title,description,url,imageUrl,wrapping},
 turnOrder:[],activePlayerId:null,blockedGiftId:null,
 history:[{id,text,at}],
 canUndo:false,
 results:[] // finished: {giftId,title,url,imageUrl,giverId,giverName,winnerId,winnerName}; unclaimed gifts have null winner
}
```

## Rules and correctness
2..50 players; one gift each to start. Host starts and freezes roster/submissions. Shuffle once. First player opens. A player can open an unopened gift or steal an opened, unlocked gift they do not own; cannot steal back the immediately stolen gift. Displaced player acts next. Opening ends the steal chain and advances the regular turn. Track regular turn index independently of active player. Max steals configurable 1..5 (default 3), gift locks on reaching limit. Optional final phase lets first player decline or directly swap their owned gift for an unlocked other gift; honor lock on their own gift too; no new steal chain; then finish. If final swap cannot happen, finish. Host pause prevents player actions. Host may act for active player with asPlayerId; guest may not. Undo last gameplay action restores previous state without decrementing server revision; revealed gifts must never become secret again (remember revealed IDs so previously seen details stay visible). Lobby edits/joins not undoable. Finished early supports unclaimed results. Disallow any arbitrary state writes.

Chaos finish: after the regular round, enter `chaos` only if at least two opened, owned, unlocked gifts remain. Select the first eligible holder in original turn order. `steal` swaps two unlocked gifts and increments BOTH steal counts; advance circularly after the active player, skipping locked holders. Earlier regular steals count toward the cap. Clear the regular `blockedGiftId` restriction in Chaos so later reverse swaps remain legal and finite. No `pass` or `open` in Chaos. Finish with fewer than two unlocked gifts. Host proxies, pause/resume/end, undo, API revision checks and recovery apply unchanged. Persist the Chaos cursor using `turnIndex`, which existing undo snapshots include. Legacy games without `finishMode` remain classic. No database migration is needed for the JSON room payload.

## Security and persistence
Passphrases salted and hashed with WebCrypto PBKDF2. High-entropy tokens generated server-side, only hashes stored. Persist room state, version, auth and bounded deduplication request IDs in one CAS record. Validate version inside write; reject stale updates. Rate limit join/create attempts with persistent counters (global and room/IP as suitable) and bounded request sizes. Avoid logging secrets. Gift text rendered as text; only http(s) URLs permitted (no embedded user credentials). Never send internal room/auth record to browser. Expire sessions/rooms with documented retention, e.g. 90 days. Host key stored only in env/config ignored locally.

## Practice mode
Browser-only sandbox labelled Practice, using the shared engine imported at `./game.mjs`. Seed 5 named players and example gifts locally; host can act on each turn. Classic uses `#practice`; Chaos uses `#practice-chaos`, with separate saved progress. Reset retains the selected mode. Does not call backend or use host key; clear Reset practice control. Real rooms always use API.

## Acceptance
Tests for turn chains, final swap, limits, host authorization, hidden gifts, stale/repeated actions, session recovery, persistence restart. Browser check lobby, submission, board and mobile layout. New public GitHub repository with full source and deployment guide; frontend published via GitHub Pages if available, backend deployed through available Cloudflare hosting. No credentials in source or commits.
