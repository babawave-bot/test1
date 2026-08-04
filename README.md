# Weekly Rhythm — Live Google Calendar Schedule

A small self-hosted app that shows your weekly schedule and stays in sync
with your Google Calendar automatically, with no dependence on Claude or
this chat.

## How it works
- A tiny Express server signs in to *your* Google account (one time) using
  OAuth, and stores a refresh token on the server (`tokens.json`).
- `/api/events` calls the Google Calendar API live, every time the page
  loads or you hit Refresh.
- The frontend (`public/index.html`) just displays whatever comes back —
  no baked-in data, no manual edits needed.

## One-time setup

### 1. Create a Google Cloud project + OAuth credentials
1. Go to https://console.cloud.google.com/ and create a new project (or use
   an existing one).
2. Go to **APIs & Services → Library**, search for **Google Calendar API**,
   and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen**. Choose **External**,
   fill in the basic app info (name, your email). You can leave it in
   "Testing" mode and just add your own Google account under **Test users**
   — that's enough for personal use.
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth
   client ID**. Choose **Web application**.
   - Under **Authorized redirect URIs**, add:
     `https://YOUR-APP-NAME.onrender.com/auth/google/callback`
     (you'll get the real domain in step 2 below — you can come back and
     edit this after deploying).
5. Save the **Client ID** and **Client Secret** — you'll need them next.

### 2. Deploy to Render (free tier works)
1. Push this folder to a new GitHub repo (or use Render's "deploy from
   local" option if available).
2. Go to https://render.com → **New → Web Service** → connect your repo.
3. Settings:
   - **Build command:** `npm install`
   - **Start command:** `npm start`
4. Add environment variables (Render dashboard → Environment):
   - `GOOGLE_CLIENT_ID` — from step 1
   - `GOOGLE_CLIENT_SECRET` — from step 1
   - `GOOGLE_REDIRECT_URI` — `https://YOUR-RENDER-URL.onrender.com/auth/google/callback`
5. Deploy. Once it's live, copy the actual Render URL it gives you and make
   sure it matches exactly what you put in `GOOGLE_REDIRECT_URI` (both here
   and back in the Google Cloud Console redirect URI list).

**Important:** Render's free tier has an ephemeral filesystem on some
plans, meaning `tokens.json` could be wiped on redeploy/restart. If that
happens, just visit `/auth/google` again to reconnect. If you want it to
never require reconnecting, upgrade to a paid Render instance with a
persistent disk, or swap the token storage for a small database (e.g.
Render's free Postgres tier) — ask me if you'd like that version instead.

### 3. Connect your calendar
1. Visit your deployed URL (e.g. `https://your-app.onrender.com`).
2. It'll show "Not connected" — click **Connect Google Calendar**.
3. Sign in with the Google account whose calendar you want to show, and
   approve access.
4. You'll be redirected back and the schedule will load — live, from your
   actual calendar, from then on.

## Running locally (optional, for testing before deploying)
```bash
npm install
cp .env.example .env
# fill in .env with your credentials, use http://localhost:3000/auth/google/callback as the redirect URI
npm start
```
Then open http://localhost:3000
