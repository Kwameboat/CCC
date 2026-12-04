# Charis Christian Center Console (CCC)

Production church management console for Charis Christian Center.

**Live:** https://ccc-neon-nu.vercel.app  
**Repo:** https://github.com/Kwameboat/CCC

## Features

| Module | Capability |
|--------|------------|
| Login | Supabase Auth + password reset (demo login local/dev only) |
| Dashboard | Live members, treasury, MTD income, today’s check-ins, attendance chart, birthdays |
| Members | Branch CRUD, photos, ID cards, CSV export |
| Finance | Ledger + CSV export |
| Attendance | Check-in, kiosk, realtime feed |
| Counseling | Confidential session notes |
| Store / Sermons / Events | Supabase CRUD |
| Communication | Audience targeting + broadcast queue (+ optional `broadcasts` table) |
| Online Service | Schedule & go live with YouTube/Facebook/Vimeo streams, chat moderation, online attendance |
| Church streaming server | Free self-hosted live video (MediaMTX on Oracle Always Free) played in the app's own player — see [`streaming-server/README.md`](streaming-server/README.md) |
| Member live page | Public `/live` page: watch live, countdown, join (counted in attendance), live chat, replays |
| Church website | Public site at `/` (Watch Live button, services, about, ministries, events, messages, give, prayer/contact form). Edited in Console → Website; staff console lives at `/console` |
| Settings | Deploy checklist, schema health, campus registration, RBAC docs |

## Production setup (required)

1. **Supabase**
   - **New project:** paste [`supabase/setup_all.sql`](supabase/setup_all.sql) into the SQL Editor and Run (it is schema + 002–010 in one file).
   - Existing project: in the SQL Editor run, in order: [`supabase/schema.sql`](supabase/schema.sql), then
     `supabase/migrations/002` → `010`. **`006_security_hardening.sql` is required** — it
     enforces role-based access in the database.
   - The first account to sign up becomes admin. Later signups get an *inactive viewer*
     profile until an admin activates them in Settings → Staff.
   - If the project is on the free tier, Supabase pauses it after inactivity; the login
     screen will then say it cannot reach the server. Restore it from the Supabase dashboard.
   - Enable Realtime on `attendance` if using the live kiosk feed.

2. **Environment variables** (local `.env.local` and Coolify, as Build Variables)

```bash
VITE_SUPABASE_URL=https://YOUR_PROJECT.supabase.co
VITE_SUPABASE_ANON_KEY=your-anon-key
# Never enable in production:
# VITE_ENABLE_DEMO_LOGIN=true
```

3. **Coolify** (hosting — builds from the [`Dockerfile`](Dockerfile), served by nginx)
   - Coolify → **Projects → + New → Resource → Public Repository** (or *Private Repository (GitHub App)*),
     repo `https://github.com/Kwameboat/CCC`, branch `main`.
   - **Build Pack:** `Dockerfile`. **Ports Exposes:** `80`.
   - **Environment Variables:** add the two `VITE_*` vars above and tick **Build Variable** on each
     (Vite bakes them into the bundle at build time; runtime-only vars are ignored).
   - **Domains:** set your domain (e.g. `https://charischristiancenter.org`) and point its DNS
     `A` record at the Coolify server's IP. Coolify issues the HTTPS certificate.
   - Turn on **Auto Deploy** (Coolify GitHub App) or add the Coolify deploy webhook in GitHub
     so pushes to `main` redeploy. The live setup uses the **kwameboat** GitHub App source for both
     `ccc-website` and `ccc-streamer` (live streaming server, see [`streaming-server/`](streaming-server/README.md)),
     so merging to `main` redeploys both automatically.
   - Routing and headers (SPA fallback for `/live` and `/console`, `sw.js` / `version.json`
     no-cache, security headers) live in [`nginx.conf`](nginx.conf).
   - Test locally: `docker build --build-arg VITE_SUPABASE_URL=... --build-arg VITE_SUPABASE_ANON_KEY=... -t ccc .`
     then `docker run -p 8080:80 ccc`.
   - `vercel.json` is kept only until the Vercel project is retired.

4. **Verify**
   - `npm run build` succeeds.
   - Login with a real Supabase user.
   - Confirm Dashboard / Members / Finance load for a branch.

## Local development

```bash
cp .env.example .env.local   # then fill values
npm install
npm run dev                  # http://localhost:3000
```

## Scripts

```bash
npm run dev
npm run build
npm run preview
```

## Security notes

- Secrets must live in env vars — the app refuses to boot without them.
- Demo login is disabled unless `import.meta.env.DEV` or `VITE_ENABLE_DEMO_LOGIN=true`.
- RLS enforces module access per `profiles.role` / `permissions` (migration 006); only admins can change roles.
- SQL files are not served from the public site; open them from the repository.
- Payment provider secret keys must only live in Edge Functions, never the browser.
- Prefer Supabase Storage for member photos instead of large base64 strings.

## Version

`4.3.0` — full production readiness pass.
