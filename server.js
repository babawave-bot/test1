require('dotenv').config();
const express = require('express');
const path = require('path');
const { google } = require('googleapis');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 3000;

// --- Database setup (stores OAuth tokens so they survive server restarts) ---
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS oauth_tokens (
      id INTEGER PRIMARY KEY DEFAULT 1,
      tokens JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT now()
    );
  `);
}

async function saveTokens(tokens) {
  const existing = await getTokens();
  const merged = { ...(existing || {}), ...tokens };
  await pool.query(
    `INSERT INTO oauth_tokens (id, tokens, updated_at)
     VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET tokens = $1, updated_at = now();`,
    [merged]
  );
  return merged;
}

async function getTokens() {
  const result = await pool.query('SELECT tokens FROM oauth_tokens WHERE id = 1;');
  return result.rows[0]?.tokens || null;
}

// --- Google OAuth setup ---
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

// Persist fresh tokens whenever the library refreshes them
oauth2Client.on('tokens', (tokens) => {
  saveTokens(tokens).catch((err) => console.error('Failed to save refreshed tokens:', err));
});

const SCOPES = ['https://www.googleapis.com/auth/calendar.readonly'];

// Load saved tokens on startup, if present
async function loadTokensOnStartup() {
  try {
    const tokens = await getTokens();
    if (tokens) {
      oauth2Client.setCredentials(tokens);
      console.log('Loaded saved Google Calendar tokens from database.');
    } else {
      console.log('No saved tokens yet — visit /auth/google to connect.');
    }
  } catch (err) {
    console.error('Error loading tokens on startup:', err);
  }
}

// Step 1: kick off Google sign-in
app.get('/auth/google', (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline', // needed to get a refresh_token
    prompt: 'consent',
    scope: SCOPES,
  });
  res.redirect(url);
});

// Step 2: Google redirects back here with a code
app.get('/auth/google/callback', async (req, res) => {
  try {
    const { code } = req.query;
    const { tokens } = await oauth2Client.getToken(code);
    oauth2Client.setCredentials(tokens);
    await saveTokens(tokens);
    res.redirect('/');
  } catch (err) {
    console.error('OAuth callback error:', err);
    res.status(500).send('Sign-in failed. Check server logs.');
  }
});

// Returns whether we currently have a connected calendar
app.get('/api/status', async (req, res) => {
  const tokens = await getTokens();
  res.json({ connected: !!tokens });
});

// The live data endpoint the frontend polls
app.get('/api/events', async (req, res) => {
  const tokens = await getTokens();
  if (!tokens) {
    return res.status(401).json({ error: 'not_connected' });
  }
  oauth2Client.setCredentials(tokens);

  try {
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const now = new Date();
    const weekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const result = await calendar.events.list({
      calendarId: 'primary',
      timeMin: now.toISOString(),
      timeMax: weekLater.toISOString(),
      singleEvents: true, // expands recurring events into individual instances
      orderBy: 'startTime',
      maxResults: 100,
    });

    const events = (result.data.items || []).map((e) => {
      const start = e.start?.dateTime || e.start?.date;
      const end = e.end?.dateTime || e.end?.date;
      return {
        summary: e.summary || '(untitled)',
        start,
        end,
        allDay: !e.start?.dateTime,
      };
    });

    res.json({ events });
  } catch (err) {
    console.error('Calendar fetch error:', err);
    res.status(500).json({ error: 'fetch_failed' });
  }
});

app.use(express.static(path.join(__dirname, 'public')));

initDb()
  .then(loadTokensOnStartup)
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Weekly Rhythm running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
