# Yuri's Chamber (`v4.2.0`)

Modular Discord bot built for **VALORANT** communities (originally tailored for **BANORANT PH**), combining live Riot/VALORANT tooling, resilient Lavalink v4 music playback, temporary squad voice rooms, moderation with private audit views, leveling, verification, and server administration.

## Tech Stack

- **Runtime:** Node.js `>=20.19.0` (CI & recommended production runtime: **Node.js 24**, ESM `"type": "module"`)
- **Discord:** `discord.js` v14 with **Discord Components V2** (`MessageFlags.IsComponentsV2`)
- **Database:** `mongodb` v7 (with optional local-only in-memory storage for offline development/testing)
- **Validation:** `zod` v4
- **Music:** `lavalink-client` v2 supporting **Lavalink v4.2+ (Discord DAVE E2EE voice)**
- **Logging & Scheduling:** `winston`, `winston-daily-rotate-file`, `node-cron`

---

## Features & Commands (64 Slash Commands)

### Music & 24/7 Lavalink v4 (17)
Multi-node Lavalink failover with DAVE E2EE readiness diagnostics, YouTube → SoundCloud search fallback, Components V2 live control panel & queue views, DJ permission guard, LRCLIB lyrics with YouTube live/session title normalization, personal saved playlists (up to 10 playlists × 100 tracks), audio filter presets, and persistent 24/7 voice restore.

- `/play`, `/pause`, `/resume`, `/skip`, `/stop`, `/queue`, `/nowplaying`, `/seek`, `/volume`, `/loop`, `/shuffle`, `/autoplay`, `/filter`, `/lyrics`, `/247`, `/dj`, `/playlist`

### VALORANT Live Stats, Rank Link, Crosshairs, LFG, Scrim & Roster (7)
- `/valostats` — Live account level, current & peak rank, RR, and last-5 compact `stored-matches` summary (W/L, map, agent, K/D/A) via HenrikDev API in a Components V2 card.
- `/ranklink` (`link`, `sync`, `view`, `unlink`, `panel`, `autosync`) — Link a Riot ID per server, post a one-click Components V2 **Rank Hub** panel (link + sync modal, manual refresh, private stats), and run scheduled 15-minute background rank auto-sync (up to 4 stale members per tick, 6-hour freshness window, 429-safe).
- `/crosshair` — Save, browse (autocomplete), share, and delete personal (up to 15) and server (up to 40) crosshair codes with optional HenrikDev PNG previews.
- `/lfg` — Components V2 squad finder cards with channel-aware mode defaults (`#lfg-ranked`, `#lfg-unrated`, `#lfg-swiftplay`, `#lfg-custom`, `#lfg-other-games`), clean `Other Games` support, live join/leave slots, roster-only pings, close controls, and 30-minute auto-expiry.
- `/scrim` — Random or rank-weighted team splitting (from mentions or voice channel), competitive/full map pool selector with exclusions, and side/ban coinflip.
- `/valorant` — Updated **December 2026 (V26 Act 6 · Patch 13.11)** reference: 30 agents (including Hush, Miks, Veto), 13 maps (active & benched pools including Corrode & Summit), 20 weapons + knife (including Bandit & Warden), and random team comps.
- `/language` — Bisaya / Tagalog / English community language role selector.

### Temporary Squad VCs & Utility (5)
- `/channelrules` (`set-command`, `clear-command`, `set-category`, `clear-category`, `voice-music`, `view`, `reset`) — Per-channel slash command & category routing with command-over-category precedence, automatic voice-chat music allowance, admin/owner/role bypass, ephemeral `<#channelId>` redirect replies, and a Components V2 summary view.
- `/tempvc` — Join-to-create temporary voice rooms that coexist safely with active music playback, featuring owner lock/unlock, user limit, rename, and claim controls plus automatic empty-room cleanup.
- `/poll` — Timed interactive button polls with modal creation and live vote tracking.
- `/nickname` — Self-service server nickname updates with a 3-day cooldown.
- `/serveraudit` (`check`, `scaffold`) — Private administrator/owner audit of bot permissions, role hierarchy, channel permissions, logging destinations, and AutoMod rules, plus a preview-and-confirm channel scaffold.

### Moderation & Private Audit Views (17)
Staff moderation views stay ephemeral and block public prefix equivalents, backed by atomic MongoDB case counters and strict role-hierarchy/permission checks.

- `/ban`, `/unban`, `/kick`, `/timeout`, `/untimeout`, `/warn`, `/warnings`, `/cases`, `/usernotes`, `/purge`, `/clear`, `/lock`, `/unlock`, `/slowmode`, `/channellock`, `/dm`, `/say`

### Leveling, Leaderboard, Birthdays & Core (11)
- `/leaderboard` — Paginated Components V2 server XP rankings with your personal standing.
- `/levelchannel`, `/setlevel`, `/checklevel`, `/synclevels` — Level-up announcements, level management, and MongoDB-to-Discord role syncing.
- `/birthday` — Local-date birthday registration with automated birthday & age role management.
- `/help` — Components V2 interactive help menu with category filtering and paginated command index.
- `/ping` — Bot and gateway latency check.
- `/owner`, `/botstatus`, `/status` — Owner-only controls for maintenance mode, per-guild command access toggles, Lavalink node diagnostics/reconnects, persistent bot status, Components V2 telemetry, and graceful shutdown.

### Roles, Giveaways, Verification & Welcome (7)
- `/setroles`, `/deleterole`, `/rankupdate`, `/roleinfo` — VALORANT rank role setup, self-rank updates (24-hour cooldown), and role/user inspection.
- `/giveaway` — Modal-created timed giveaways with atomic winner claims and rerolls.
- `/verify` — Components V2 multi-step verification panel (age, gender, and rank selection with role assignment, plus a one-click `Link Riot ID` button on completion).
- `/welcomesetup` — Customizable welcome and goodbye message configuration.

---

## Configuration (`.env`)

Copy `.env.example` to `.env` and configure the variables below:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DISCORD_TOKEN` | Yes | — | Discord bot token. |
| `CLIENT_ID` | Yes | — | Discord application/client ID for global slash command registration. |
| `OWNER_IDS` | Recommended | *(blank)* | Comma-separated Discord user IDs granted `/owner` and `/botstatus` access. Leave blank for no owner access. |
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
   The bot validates configuration, connects to MongoDB, initializes configured Lavalink nodes, logs into Discord, and registers all 64 slash commands globally.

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
