# invite-tracker

Discord invite-tracking bot (v2 TypeScript rewrite): tracks invites, validates joins after a retention period, rewards top inviters with roles.

## Stack
- Bun + TypeScript strict, discord.js 14, zod, bun:sqlite, Biome linter

## Commands
- install: bun install
- dev: bun --watch src/dev.ts
- start: bun src/index.ts
- deploy:commands: bun src/deploy-commands.ts
- test: bun test
- lint: biome check src tests
- typecheck: tsc --noEmit
- verify: bun run lint && bun run typecheck && bun run test

## Notes
- Requires .env from .env.example (also .env.test); SQLite DB at invites.db
- deploy/ contains Dockerfile + docker-compose.yml
- i18n strings in src/i18n/custom-lang.yaml (English + Polish); CI via .github/workflows
