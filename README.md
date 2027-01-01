# Yuri's Chamber (`v4.3.3`)

Modular Discord bot built for **VALORANT** communities (originally tailored for **BANORANT PH**), combining live Riot/VALORANT tooling, resilient Lavalink v4 music playback, temporary squad voice rooms, moderation with private audit views, leveling, verification, and server administration.

## Tech Stack

- **Runtime:** Node.js `>=20.19.0` (CI & recommended production runtime: **Node.js 24**, ESM `"type": "module"`)
- **Discord:** `discord.js` v14 with **Discord Components V2** (`MessageFlags.IsComponentsV2`)
- **Database:** `mongodb` v7, with 8s server selection, 20s socket timeout and 60s idle connection expiry (with optional local-only in-memory storage for offline development/testing)
- **Validation:** `zod` v4
- **Music:** `lavalink-client` v2 supporting **Lavalink v4.2+ (Discord DAVE E2EE voice)**
- **Logging & Scheduling:** `winston`, `winston-daily-rotate-file`, `node-cron`

---

## Features & Commands (69 Slash Commands)

### Who can use each command

Discord hides restricted commands from regular members by default. The bot checks permissions again when a command runs, including after a Discord permission override. The private `/help` menu filters categories and pages for each viewer.

- **Members** can queue music, check levels, update their rank, manage personal crosshairs and control their own squad room.
- **Manage Server** also unlocks lobby configuration, server crosshair edits, nickname administration and Rank Hub management.
- **Administrators and bot owners** see the full help catalog and can use moderation, configuration, polls, giveaways, `/dj` and `/247`.
- **Only users listed in `OWNER_IDS`** can run `/owner`, `/status`, `/botstatus` and `/synclevels`. Discord may show these commands to other administrators, who receive a private denial.

### Music & 24/7 Lavalink v4 (19)
Multi-node Lavalink failover with DAVE E2EE readiness diagnostics, multi-source search (`auto`, YouTube, YouTube Music, SoundCloud, Spotify, Apple Music, Deezer) and direct link playback with bounded Spotify `oEmbed` fallback, sticky single-message Components V2 Now Playing panel with inline `Vol -` / `Vol +` controls and a 15-second live progress bar auto-tick, DJ permission guard, LRCLIB lyrics with YouTube live/session title normalization, personal saved playlists (up to 10 playlists × 100 tracks), audio filter presets, interactive `/search` track picker, `/play` autocomplete, and persistent 24/7 voice restore.

- `/play`, `/search`, `/pause`, `/resume`, `/skip`, `/stop`, `/queue`, `/nowplaying`, `/seek`, `/volume`, `/loop`, `/shuffle`, `/autoplay`, `/filter`, `/lyrics`, `/247`, `/dj`, `/playlist`, `/reconnect`

Join the bot’s voice channel to use `/play`, `/volume`, or inline `Vol -` / `Vol +` (capped `0–100`) without DJ privileges, even when other listeners are present. `/play` acknowledges ephemerally so the sticky Now Playing V2 panel remains the only public music card in the channel. By default, Music commands work in voice and stage text chats regardless of the command or category routes in `/channelrules`. Playback controls keep their DJ and requester checks.

After a node restart, 24/7 players request fresh Discord voice credentials. Idle players also refresh stale sessions before playback. In the same voice channel, anyone can use `/reconnect` while idle. During playback, a DJ or server manager can reconnect and preserve the queue, playback position for seekable tracks, pause state and 24/7 setting.

### VALORANT Live Stats, Rank Link, Crosshairs, LFG, Scrim & Roster (7)
- `/valostats` — Live account level, current & peak rank, RR, and last-5 compact `stored-matches` summary (W/L, map, agent, K/D/A) via HenrikDev API in a Components V2 card.
- `/ranklink` (`link`, `sync`, `view`, `unlink`, `panel`, `autosync`, `setrole`, `roles`) — Link a Riot ID and apply the live rank immediately, post a one-click Components V2 **Rank Hub** panel (link + sync modal, manual refresh, private stats), and run scheduled 15-minute background rank auto-sync (up to 4 stale members per tick, 6-hour freshness window, 429-safe).
- `/crosshair` — Components V2 personal (up to 15) and server (up to 40) crosshair manager with autocomplete and optional HenrikDev PNG previews.
- `/lfg` — Components V2 squad finder cards with channel-aware mode defaults (`#lfg-ranked`, `#lfg-unrated`, `#lfg-swiftplay`, `#lfg-custom`, `#lfg-other-games`), clean `Other Games` support, a link to the leader’s voice channel when present, live join/leave slots, roster-only pings, close controls, and 30-minute auto-expiry.
- `/scrim` — Components V2 interactive draft card with random or rank-weighted team splitting, map pool selection, and side/ban coinflip.
- `/valorant` — Components V2 **December 2026 (V26 Act 6 · Patch 13.11)** reference: 30 agents (including Hush, Miks, Veto), 13 maps (active & benched pools including Corrode & Summit), 20 weapons + knife (including Bandit & Warden), and random team comps.
- `/language` — Bisaya / Tagalog / English community language role selector.

### Temporary Squad VCs & Utility (5)
- `/channelrules` (`set-command`, `clear-command`, `set-category`, `clear-category`, `voice-music`, `view`, `reset`) — Per-channel slash command & category routing with command-over-category precedence, automatic voice-chat music allowance, admin/owner/role bypass, ephemeral `<#channelId>` redirect replies, and a Components V2 summary view.
- `/tempvc` — Join-to-create temporary voice rooms that coexist safely with active music playback, featuring owner lock/unlock, user limit, rename, and claim controls plus automatic empty-room cleanup.
- `/poll` — Components V2 timed interactive button polls with modal creation, live Unicode vote bars, edit/end controls, and safe legacy-message fallback.
- `/nickname` — Self-service server nickname updates with a 3-day cooldown.
- `/serveraudit` (`check`, `scaffold`) — Private administrator/owner audit of bot permissions, role hierarchy, channel permissions, logging destinations, and AutoMod rules, plus a preview-and-confirm channel scaffold.

### Moderation & Private Audit Views (18)
Staff moderation views stay ephemeral and block public prefix equivalents, backed by atomic MongoDB case counters and strict role-hierarchy/permission checks.

- `/ban`, `/unban`, `/kick`, `/timeout`, `/untimeout`, `/warn`, `/warnings`, `/cases`, `/usernotes`, `/purge`, `/clear`, `/lock`, `/unlock`, `/slowmode`, `/channellock`, `/dm`, `/say`, `/logging` (`enable`, `set`, `disable`, `status`)

### Leveling, Leaderboard, Birthdays & Core (13)
- `/profile` — Unified Components V2 member profile combining XP progress, birthday, and saved VALORANT rank with quick stats/sync/leaderboard actions.
- `/leaderboard` — Paginated Components V2 server XP rankings with your personal standing.
- `/levelchannel`, `/levelrewards` (`set`, `remove`, `list`), `/setlevel`, `/checklevel`, `/synclevels` — Components V2 level-up cards, XP progress inspection, milestone role rewards, and MongoDB-to-Discord role syncing.
- `/birthday` (`set`, `view`, `remove`, admin `role` / `clear-role`) — Local-date birthday registration, Components V2 birthday view card, and automated birthday & age role management.
- `/help` — Components V2 interactive help menu with category filtering and paginated command index.
- `/ping` — Bot and gateway latency check.
- `/owner`, `/botstatus`, `/status` — Owner-only controls for maintenance mode, per-guild command access toggles, Lavalink node diagnostics/reconnects, persistent bot status, Components V2 telemetry, and graceful shutdown.

### Roles, Giveaways, Verification & Welcome (7)

Run `/setroles create-ranks` to create missing roles and save their IDs. Use `/ranklink setrole tier role` for a custom mapping and `/ranklink roles` to review all ten tiers in a Components V2 summary. Give the bot **Manage Roles** and position its role above every rank it assigns or removes.

Verification, `/rankupdate`, Riot linking, Rank Hub and background sync use the same mappings. Without a configured role, the bot ignores decoration and punctuation, tries the exact division (such as **Gold 1**), then the base tier (**Gold**). Ambiguous or unsafe matches leave existing roles in place. A successful update removes outdated ranks. Linking reports the live rank, RR and role changes privately.

- `/setroles`, `/deleterole`, `/rankupdate`, `/roleinfo` — VALORANT rank role setup, self-rank updates (24-hour cooldown), and role/user inspection.
- `/giveaway` — Components V2 modal-created timed giveaways with live entry counts, atomic winner claims, V2 winner announcements, and legacy fallback.
- `/verify` — Components V2 multi-step verification panel (age, gender, and rank selection with role assignment, plus a one-click `Link Riot ID` button on completion).
- `/welcomesetup` — Customizable Components V2 welcome and goodbye cards with avatar thumbnails, member counts, and quick-start channel hints.

---

## Configuration (`.env`)

Copy `.env.example` to `.env` and configure the variables below:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_TOKEN` | Yes | — | Discord bot token. |
| `CLIENT_ID` | Yes | — | Discord application/client ID for global slash command registration. |
| `OWNER_IDS` | Recommended | *(blank)* | Comma-separated Discord user IDs granted owner command access. Leave blank for no owner access. |
| `TEST_GUILD_ID` | No | — | Optional test server metadata (slash command deployment remains global). |
| `MONGODB_URI` | Yes (prod) | — | MongoDB connection string for persistent storage. Required when `NODE_ENV=production`. |
| `MONGODB_DB` | No | `yuris_chamber` | MongoDB database name. |
| `ALLOW_MEMORY_DB` | No | `0` | Accepts `true`/`false` or `1`/`0`. Set to `1` for local development without MongoDB (data is lost on restart; ignored in production). |
| `PREFIX` | No | `!` | Legacy prefix for non-restricted public commands. |
| `LOG_LEVEL` | No | `info` | Winston log level (`error`, `warn`, `info`, `debug`). |
| `LOG_TO_FILE` | No | `false` | Accepts `true`/`false` or `1`/`0`. Enables daily rotating log files when enabled. |
| `LOG_TIMEZONE` | No | `Asia/Manila` | IANA timezone for console log timestamps (falls back to ISO UTC if invalid). |
| `MAINTENANCE_MODE` | No | `false` | Initial maintenance state until saved via `/owner maintenance`. |
| `MAINTENANCE_MESSAGE` | No | `The bot is under maintenance...` | Message shown to non-owners while maintenance mode is active. |
| `LAVALINK_NODES` | No | — | JSON array of Lavalink v4 nodes (`id`, `host`, `port`, `authorization`, `secure`). Takes priority over single-node fallback. |
| `LAVALINK_NODES_BASE64` | No | — | Base64-encoded UTF-8 JSON array of Lavalink nodes. Takes priority over `LAVALINK_NODES` (ideal for hosting panels that escape quotes). |
| `LAVALINK_DYNAMIC_API` | No | — | Optional trusted HTTPS URL returning a Lavalink node JSON array (up to 16 nodes; startup & failover only, 5s timeout, 64 KiB cap, no redirects). |
| `LAVALINK_ID` / `LAVALINK_HOST` / `LAVALINK_PORT` / `LAVALINK_PASSWORD` / `LAVALINK_SECURE` | No | `main` / — / `2333` / — / `false` | Single-node Lavalink fallback used only when `LAVALINK_NODES` and `LAVALINK_NODES_BASE64` are empty. |
| `HENRIK_API_KEY` | No | — | Optional HenrikDev API key enabling `/valostats`, `/ranklink`, and `/crosshair` PNG previews. |
| `VALO_DEFAULT_REGION` | No | `ap` | Default VALORANT matchmaking affinity (`ap`, `na`, `eu`, `kr`, `br`, `latam`). |

---

## Local Setup & Testing

1. **Install dependencies** (Node.js `>=20.19.0`, Node.js `24` recommended):
   ```bash
   npm ci
   ```
2. **Run the offline test suite** (never connects to Discord, MongoDB, or live APIs):
   ```bash
   npm test
   ```
3. **Configure environment variables:**
   ```bash
   cp .env.example .env
   ```
   Fill in `DISCORD_TOKEN`, `CLIENT_ID`, `OWNER_IDS`, and `MONGODB_URI` (or set `ALLOW_MEMORY_DB=1` for local-only testing).
4. **Start the bot:**
   ```bash
   npm start
   ```
   The bot validates configuration, connects to MongoDB, initializes configured Lavalink nodes, logs into Discord, and registers all 69 slash commands globally.

---

## Deployment (Wispbyte / Containers)

1. **Runtime:** Select a **Node.js 24** (or `>=20.19`) image/egg with startup command `npm start` and install command `npm ci --omit=dev`.
2. **Production Environment Variables:**
   - Set `NODE_ENV=production` and provide a persistent `MONGODB_URI` (memory storage is disabled in production).
   - Set `DISCORD_TOKEN`, `CLIENT_ID`, `OWNER_IDS`, and optionally `HENRIK_API_KEY` and `VALO_DEFAULT_REGION`.
   - Set `LOG_TO_FILE=false` on ephemeral container filesystems so logs stream cleanly to stdout.
3. **Lavalink Configuration in Panel Editors:**
   - Use **Lavalink `>=4.2.0`** for Discord DAVE E2EE voice compatibility.
   - To avoid panel quote-escaping issues with JSON arrays, encode your node list as Base64 and set `LAVALINK_NODES_BASE64`:
     ```bash
     node -e "console.log(Buffer.from(JSON.stringify([{id:'primary',host:'lava.example.com',port:443,authorization:'password',secure:true}])).toString('base64'))"
     ```
   - Inspect live node health, DAVE readiness, or force reconnects in Discord with `/owner nodes`.
4. **Graceful Shutdown:** The process handles `SIGINT` and `SIGTERM`, stopping scheduled jobs, disconnecting Lavalink players cleanly, destroying the Discord client, and closing MongoDB before exiting.
