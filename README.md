# White Elephant

A small, original gift exchange for remote teams. Join a private room, bring a wrapped gift, and take turns opening and stealing while you chat on your usual video call.

**Play:** https://ajkrupski.github.io/white-elephant-party/

**Alternate app and API host:** https://white-elephant-party-ajk.alexander-j-krupski.chatgpt.site

## Try it

Choose a classic or Chaos practice round to play a five-person example on your own. Each practice mode saves separately in your browser and does not create a shared room.

For a real party, the organizer chooses **Host a party**, enters their private host code, and chooses a separate party passphrase. Share the invitation URL and party passphrase with guests. The host code must stay private. Guests need no account.

Each participant submits a gift title and can add a description, shopping link, and a photo from their phone or computer (or a direct image URL). Preview, replace, or remove the photo before saving. The host starts when everyone has brought a gift. The website tracks turns, steals and gift ownership; shipping and video calls happen outside the app.

Players can also choose their wrapping paper color and pattern, bow style, and bow color, with a live preview and a **Surprise me** option. Wrapping saves with the gift and can be changed until the party starts. Everyone sees the chosen wrapping on the gift table and during its opening; the contents, photo, and giver remain concealed as before.

## Master and organizer codes

The site owner's existing host key (`HOST_KEY` on the server) is now the **master code**. Use **Manage host codes** in the footer to unlock the owner screen, give a new organizer code a recognizable name, and generate it. Copy the new code and share it privately with that organizer; it is not shown in the list later. Lock the screen when finished. The master code stays in memory only while that screen is unlocked and is never saved to browser storage.

An organizer code can create multiple parties and recover its own parties with their codewords. It cannot generate other codes, manage the site, or recover another organizer's parties. The master code can still create parties and recover any party with its codeword, including parties created before organizer codes existed.

Revoking a code blocks new parties and host recovery with that code. Existing host and guest sessions keep working, so revocation does not interrupt a live exchange. The owner can still recover those parties with the master code. Lost codes cannot be retrieved from the organizer list: revoke the lost code and generate a replacement for future parties; use master recovery for existing ones.

The private organizer tools also list swaps, including those created with the master code and with revoked organizer codes. Filter by organizer or choose **View swaps** beside a code to see its parties and their progress. Use **Refresh swaps** for the latest status. Completed swaps have a **Download CSV** button with each gift, giver, recipient, and gift link. This does not recover or replace the host's session. Swaps remain available for the normal 90-day room lifetime; download results before expiry if you need to keep them longer.

## Included

- 2–50 participants per room; browser session remembered across refreshes.
- Server-checked room passphrases, separate host credentials, and host/guest recovery.
- Concealed gifts: other gifts' details are withheld by the API until revealed.
- Random turn order, 1–5 steals per gift, no immediate steal-back during regular play, and a choice of endings: classic final swap, Chaos finish, or no final swap.
- Automatic board updates, pause/resume, host play on behalf of an absent player, undo, and early finish.
- A brief animated unwrapping and confetti reveal for everyone watching, with a simple message for reduced-motion preferences. Refreshing or rejoining does not replay old openings.
- Steals show the gift moving between named players and hand the turn back to the displaced player. Chaos and final swaps show the chosen gift arriving first, then the other gift going back, with “1 of 2” and “2 of 2” captions. The next turn or results wait for both transfers. Reduced-motion users receive the same sequence without animation.
- Openings and steals share a persisted server timeline: a two-second lead-in, then the animation and handoff. The server blocks the next move until it ends. Reconnecting viewers join in progress, and absent viewers never stall the party. Reduced-motion users reveal the text on the same schedule. Exact frame alignment still depends on network and browser scheduling.
- Persistent room state and CSV results export.
- Responsive keyboard-accessible interface and a local practice mode.

## Rules

Every player submits one gift. Opening an unclaimed gift ends the current regular turn. Stealing gives the displaced player the next action; the regular turn advances only when someone opens a gift. A gift locks when its configured steal limit is reached. You cannot immediately steal back the gift just taken from you.

With the classic final swap enabled, the first player gets one final direct swap for another unlocked gift. Their current gift must also be unlocked. The swap ends the game without starting another stealing chain. If no legal swap is available, the game finishes automatically. Selecting no final swap ends the game after the last gift is opened.

**Chaos finish** replaces the classic final swap. After all gifts are opened, players continue around the original turn order, starting with the first person holding an unlocked gift. Each active player must swap their unlocked gift with another unlocked gift. Both gifts use one remaining steal; any gift reaching the limit locks, and its holder is skipped on future turns. Earlier steals still count. Swapping back on a later Chaos turn is allowed because both counters advance. There is no pass in Chaos. The game ends automatically when fewer than two unlocked gifts remain; the last unlocked gift may have unused steals. Every swap preserves one gift per player and uses two remaining steals, so the round cannot run forever. The host can pause, play for an absent participant, undo, recover their session, or end early throughout Chaos.

Choose the ending when creating the party. Existing parties retain their original rules; this update does not turn them into Chaos games. Results and CSV export show the final gift owners after the selected ending.

Undo restores ownership and turns, but previously revealed gift details remain visible. Ending early reveals all gifts and lists unclaimed ones. The roster and submissions freeze when the host starts.

## Local development

Requires Node 18.18 or newer (Node 22 recommended) and npm.

```sh
npm ci
npm run dev
```

Open the URL printed by the server, normally `http://127.0.0.1:4173`. The local-only host access key is `local-party-host`. To change it, set `HOST_KEY` in an ignored `.dev.vars` file. Never use that local default in production.

Local rooms are saved to `.local/rooms.json` and photos to `.local/photos/`. These contain private game data and are ignored by Git. Do not run multiple local server processes against the same files.

```sh
npm test
npm run build
```

The build emits the GitHub Pages frontend into `docs/` and a Cloudflare Worker into `dist/server/index.js`. The same frontend is embedded in the Worker, providing an alternate app URL. No frontend framework or runtime dependency is required.

## Architecture

The browser sends commands to an authenticated HTTP API. The server owns the game rules, assigns opaque player credentials, and filters state for the requesting player. Room state, authorization data, revision and recent request IDs live in one database record. Compare-and-swap writes prevent concurrent actions from overwriting one another. Request IDs make action retries safe.

The first release polls automatically while a room is open. This is simpler to operate than persistent sockets, but frequent polling should be included in usage estimates if you move to an independent Cloudflare Free account. Local practice does not use the backend. The transport can later change to WebSockets without changing the game engine.

Production uses Cloudflare D1 for rooms and R2 for uploaded photos through Sites. Local development uses an atomic JSON file store and local photo files. See [ARCHITECTURE.md](ARCHITECTURE.md) for the API contract and module boundaries.

## Deploying updates

The current GitHub Pages configuration serves `main:/docs`. After frontend or engine changes, run tests and `npm run build`, then commit the updated source and `docs/` files. GitHub republishes the frontend. The checks workflow also verifies that generated frontend output matches source.

Backend changes require a separate Worker deployment. The existing Sites project is identified by `.openai/hosting.json`; publish through the Sites source and deployment workflow. The `DB` binding and checked-in Drizzle migrations provision persistent room storage; `BUCKET` provisions R2 photo storage. Keep applied migrations immutable and append new migrations for schema changes.

To deploy independently to your own Cloudflare account:

1. Create a D1 database and put its ID into `wrangler.jsonc`.
2. Create a private R2 bucket, set its name in `wrangler.jsonc` under the `BUCKET` binding, and set `ALLOWED_ORIGINS` to your frontend's origin.
3. Set `HOST_KEY` as a Worker secret using Cloudflare's dashboard or Wrangler.
4. Apply the `migrations/` SQL with Wrangler D1 migrations.
5. Build with `API_BASE=https://your-worker-origin` and deploy `dist/server/index.js`.
6. Commit the rebuilt `docs/` output and publish it with GitHub Pages.

`API_BASE` is a public service address. No host key, room passphrase, bearer token or database credential belongs in build variables, source, or `docs/`.

## Data and recovery

Rooms and sessions expire after 90 days by default. Expired rooms become inaccessible immediately and old records are purged opportunistically when a new room is created. Download the results after the party if you want a longer-lived record.

A participant's browser holds their room token. Refreshing or briefly losing internet reconnects automatically when that token is still available. Guests who clear browser data or change devices need a new recovery key from the host. Guest recovery invalidates the previous guest token.

If the host loses their browser session or switches devices, choose **Recover host access** on the home screen. Enter the existing party code/invitation link, the private host access key used to organize parties, and that party's codeword. This restores the original host seat and controls in any game phase, including paused or finished games, and works with parties created before this feature. The previous host login stops working; guest logins, turn order, gifts, steal chains, and undo history remain unchanged. Keep the party invitation and organizer key somewhere you can reach from another device. Anyone with both the organizer key and a party's codeword can reclaim that party's host seat, so keep the organizer key private.

The host's browser is not the game server. Closing it or losing internet never ends the room or disconnects guests. Guests can continue their own turns; a turn assigned to the absent host waits until they reconnect. Recovery does not unpause a deliberately paused game or extend the room's expiration. Repeated recovery attempts are rate limited, and network retries of the same recovery request return the same login while it remains current.

The app stores display names, gift details, uploaded photos and gameplay records. It does not collect shipping addresses or payment information. A party passphrase controls who can join; it does not verify employer identity. External gift images load from the URLs participants provide.

Photo uploads accept JPEG, PNG, WebP and GIF files up to 20 MiB. The browser makes a still JPEG, strips source metadata, and resizes it to at most 1600 pixels and 1 MiB before upload. HEIC works where the browser can decode it; otherwise the form explains how to use a JPEG. The saved photo appears in openings, steals and results. Uploaded photos require a current room session: only the uploader can preview an unopened gift, and other participants gain access when its opening is accepted. Photos expire with the room; unused replacements are removed after saving, and expired files are swept opportunistically when new rooms are created.

The code and deployment configuration are kept in this repository so the app can be moved to another host. Service availability and free-tier limits depend on the hosting provider.
