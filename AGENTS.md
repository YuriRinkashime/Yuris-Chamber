# Repository guide

- Use Node.js >=20.19 (CI uses Node 24) and ESM (`type: "module"`).
- Use discord.js v14, mongodb v7 and zod v4.
- Keep embedded web dashboards (express), legacy AI and DM inbox modules,
  and Postgres/SQL stubs out of this repository.
- Never hardcode Discord IDs.
- Keep staff moderation views ephemeral and block public prefix equivalents.
- Validate Discord components before sending. Limit labels to 45 characters,
  customId to 100 and descriptions to 100.
- Distinguish storage misses from failures. Never cache DB fallbacks as real data.
- Run `npm test` after every change.
