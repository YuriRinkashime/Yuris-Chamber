# Yuri's Chamber

Discord bot for **BANORANT CAFE🎮** (Filipino Valorant community).

## Core features
- Verification (age / gender / rank)
- Welcome & goodbye
- Leveling + `/rankupdate`
- Birthday roles
- Owner controls via `/owner` for maintenance, guild command access and graceful shutdown
- Channel locks, moderation, giveaways (optional)

## Run
1. Use Node.js 24 and run `npm ci`.
2. Run `npm test` offline.
3. Copy `.env.example` to `.env`. Set `DISCORD_TOKEN`, `CLIENT_ID`, `OWNER_IDS` and `MONGODB_URI`.
4. Run `npm start` to log in and register commands globally.

## Notes
Originally adapted from an open-source modular bot codebase; branding and features are customized for BANORANT CAFE🎮.
