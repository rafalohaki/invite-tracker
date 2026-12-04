# Invite Tracker Admin — Full Roadmap (20 faz)

Cel: panel Bun + TypeScript + SQLite, zero frameworków, bezpieczny, z testami, gotowy na Calagopus ov3.

Zasady każdej fazy: audyt → fix → `bun run verify` (typecheck + lint + testy) → live check na http://158.101.175.18:19132.

## Faza 1 — Auth: login cookie
- Audyt: `getCookie` decode guard, `safeEqual` sha256, flagi cookie, logout, GET /login, puste tokeny.
- Fix: sesje, `HttpOnly; SameSite=Strict`, `Secure` na https, redirecty.
- Verify: testy login/logout/cookie, live: `/`→302, zły login 401, dobry 302+cookie.
- Status: DONE (częściowo).

## Faza 2 — Rate limiting
- Audyt: per-IP login bucket, bearer 20/min, brak czyszczenia po sukcesie, cookie brute-force, kontrakt 429.
- Fix: mapy per-IP, czyszczenie po sukcesie, 429 JSON vs HTML, `retry-after`.
- Verify: testy 10x bad login → 429, izolacja IP, bearer 429.
- Status: TODO.

## Faza 3 — Autoryzacja API
- Audyt: `checkAuth` na każdej trasie, 401 na protectedApp dla labels/rewards/bonus/export/config/overview.
- Fix: brak bypassów, health wymaga auth gdy token ustawiony.
- Verify: testy 401 dla każdego endpointu, live bez auth → 401.
- Status: CZĘŚCIOWO (dodane dla 4 tras).

## Faza 4 — Walidacja labeli
- Audyt: PUT odrzuca `a/b`, `?#`, spacje; DELETE waliduje regex; `autoRoleId` format/null/omit.
- Fix: DONE (strict strip check + regex na DELETE).
- Verify: testy slash-code 400, bad delete 400.
- Status: DONE.

## Faza 5 — Walidacja rewards
- Audyt: threshold strict `/^\d+$/` + zakres 1–1000000, roleId snowflake, 409 tylko na UNIQUE.
- Fix: DONE (strict + selektywny 409).
- Verify: testy 5.0 → 400, dup → 409.
- Status: DONE.

## Faza 6 — Bonus: limity i total
- Decyzja: brak górnego capa totalu; delta ±10000 ≠0; ujemny total dozwolony i ukrywany na leaderboardzie ≤0; UI preview naprawiony.
- Status: DONE.

## Faza 7 — CSV export + formula injection
- Audyt: `csvEscape` neutralizuje `=,+,-,@`, nagłówki, filename, limity.
- Fix: DONE (prefix `'`).
- Verify: testy header leaderboard, zły type 400; TODO: joins header, clamp limitów.
- Status: CZĘŚCIOWO.

## Faza 8 — Guild config: null vs default
- Audyt: puste pola liczbowe resetują do defaultów, `locale` nullable, strict odrzuca typo.
- Fix: DONE (union null, strict).
- Verify: testy reset numeric → 7.
- Status: DONE.

## Faza 9 — Settings: allowlista + walidacja
- Audyt: `KNOWN_SETTING_KEYS`, `validateEnvSetting`, odrzut `DATABASE_PATH`/`ADMIN_*`.
- Fix: DONE.
- Verify: testy unknown key 400, bad value 400.
- Status: DONE.

## Faza 10 — Bootstrap DB → env
- Audyt: `loadSettingsIntoEnv`, DB nadpisuje env dla kluczy bota, ENV_ONLY pomijane.
- Fix: DONE (`settings.ts`, `bootstrap.ts`).
- Verify: testy override + skip env-only.
- Status: DONE.

## Faza 11 — Migracje + repozytoria
- Audyt: 008 AppSettings idempotentna, `INSERT OR IGNORE`, repozytoria prepared statements.
- Fix: DONE.
- Verify: testy migracji, 154 pass.
- Status: DONE.

## Faza 12 — UI: tabele zamiast JSON
- Audyt: stat cards, top inviters, joins, labels, rewards, raw JSON w details.
- Fix: DONE (częściowo).
- Verify: live DOM ma overviewStats/guildList/guildData/settingsList.
- Status: DONE (częściowo).

## Faza 13 — UI: formularze manage
- Audyt: nav #manage, labele, loading states, confirm delete, export href/cookie, mobile wrap.
- Fix: DONE (częściowo — nav+labels+wrap).
- Verify: TODO — loading states na zapisach, export limit note, bonus preview.
- Status: CZĘŚCIOWO.

## Faza 14 — UI: błędy i stany
- Audyt: `api()` non-JSON, `issuesText`, 401 → /login, per-sekcja retry, aria-live.
- Fix: DONE (częściowo).
- Verify: TODO — testy klienta, 429 HTML handling.
- Status: CZĘŚCIOWO.

## Faza 15 — Security headers + DB perms
- Audyt: CSP, nosniff, no-store, chmod 0600 + sidecary WAL/SHM.
- Fix: DONE (częściowo).
- Verify: TODO — test nagłówków, permy plików.
- Status: CZĘŚCIOWO.

## Faza 16 — Testy: pokrycie
- Braki: 401 per trasa, flagi cookie, logout, login GET, bearer 429, granice label/reward/bonus, export joins, zły guild id per trasa, 413, invalid JSON.
- Fix: TODO — dopisać wg audytu ses_dbe167b72ffdUwn2NujluUis0F.
- Verify: `bun run verify` zielone.
- Status: TODO.

## Faza 17 — Calagopus deploy
- Audyt: egg Discord Bot (Bun), install script tmpdir fix, vars MAIN_FILE/RUN_DEPLOY/AUTO_UPDATE/GIT_ADDRESS/BRANCH, alokacja 19132, ADMIN_TOKEN.
- Fix: DONE (egg vars + install fix + push MAIN).
- Verify: restart → panel wstaje, logi bez crash loop.
- Status: DONE.

## Faza 18 — Live smoke (10 kroków)
- Kroki z planu ses_dbe167b0bffepHKMEQWoDr7jaw: preflight, auth-, login+cookie, bearer, settings RO, guilds/overview, config RO, labels CRUD+cleanup, rewards+bonus+revert, export CSV, restart persistence.
- Status: TODO (ostatni restart OK: `/`→302, API 200).

## Faza 19 — Obserwowalność
- TODO: `/api/health` z checkiem DB, logi startu, wersja commita w UI, licznik uptime.
- Verify: health 200 z DB, UI pokazuje wersję.

## Faza 20 — Docs + sekret rotacja
- TODO: README: ADMIN_TOKEN rotacja, `ADMIN_HOST=0.0.0.0` tylko za reverse proxy, backup `invites.db`, zmiana Pakiet12.
- Verify: docs zgodne z kodem, sekret zmieniony po testach live.

## Event engine (poza 20 fazami)

- [x] Schema, typy, repozytorium eventów.
- [x] Ranking contest/milestone/custom.
- [x] Nagrody role/bonus + idempotencja.
- [x] Scheduler, cykl miesięczny, revoke ról.
- [x] Admin API eventów.
- [x] Panel: lista, create/edit/duplicate, akcje, ranking, awards.
- [x] Integracja ready/shutdown/guild-delete.
- [ ] Live deploy i smoke na Calagopus.
