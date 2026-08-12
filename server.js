require('dotenv').config();
const express = require('express');
const path = require('path');
const { google } = require('googleapis');
const { Pool } = require('pg');

const app = express();
app.use(express.json());
const PORT = process.env.PORT || 3000;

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
    CREATE TABLE IF NOT EXISTS habits (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS habit_logs (
      habit_id INTEGER REFERENCES habits(id) ON DELETE CASCADE,
      log_date DATE NOT NULL,
      done BOOLEAN NOT NULL DEFAULT true,
      PRIMARY KEY (habit_id, log_date)
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      done BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS finance_entries (
      id SERIAL PRIMARY KEY,
      entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
      amount NUMERIC NOT NULL,
      note TEXT,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS nutrition_entries (
      id SERIAL PRIMARY KEY,
      entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
      meal TEXT NOT NULL,
      kcal INTEGER DEFAULT 0,
      protein INTEGER DEFAULT 0,
      carbs INTEGER DEFAULT 0,
      fat INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS goals (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      goal_type TEXT NOT NULL DEFAULT 'weekly',
      done BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);

  const { rows } = await pool.query('SELECT COUNT(*)::int AS c FROM habits;');
  if (rows[0].c === 0) {
    const defaults = ['Vocal riyaz', 'Gym', 'Breakfast', 'Lunch', 'Dinner'];
    for (let i = 0; i < defaults.length; i++) {
      await pool.query('INSERT INTO habits (name, sort_order) VALUES ($1, $2);', [defaults[i], i]);
    }
  }
}

// --- Google OAuth (unchanged from before) ---
const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

async function saveTokens(tokens) {
  const existing = await getTokens();
  const merged = { ...(existing || {}), ...tokens };
  await pool.query(
    `INSERT INTO oauth_tokens (id, tokens, updated_at) VALUES (1, $1, now())
     ON CONFLICT (id) DO UPDATE SET tokens = $1, updated_at = now();`,
    [merged]
  );
  return merged;
}
async function getTokens() {
  const result = await pool.query('SELECT tokens FROM oauth_tokens WHERE id = 1;');
  return result.rows[0]?.tokens || null;
}
oauth2Client.on('tokens', (tokens) => {
  saveTokens(tokens).catch((err) => console.error('Failed to save refreshed tokens:', err));
});
const SCOPES = ['https://www.googleapis.com/auth/calendar.readonly'];

async function loadTokensOnStartup() {
  const tokens = await getTokens();
  if (tokens) {
    oauth2Client.setCredentials(tokens);
    console.log('Loaded saved Google Calendar tokens from database.');
  } else {
    console.log('No saved tokens yet — visit /auth/google to connect.');
  }
}

app.get('/auth/google', (req, res) => {
  const url = oauth2Client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES });
  res.redirect(url);
});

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

app.get('/api/status', async (req, res) => {
  const tokens = await getTokens();
  res.json({ connected: !!tokens });
});

app.get('/api/events', async (req, res) => {
  const tokens = await getTokens();
  if (!tokens) return res.status(401).json({ error: 'not_connected' });
  oauth2Client.setCredentials(tokens);
  try {
    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const now = new Date();
    const weekLater = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const result = await calendar.events.list({
      calendarId: 'primary',
      timeMin: now.toISOString(),
      timeMax: weekLater.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 100,
    });
    const events = (result.data.items || []).map((e) => ({
      summary: e.summary || '(untitled)',
      start: e.start?.dateTime || e.start?.date,
      end: e.end?.dateTime || e.end?.date,
      allDay: !e.start?.dateTime,
    }));
    res.json({ events });
  } catch (err) {
    console.error('Calendar fetch error:', err);
    res.status(500).json({ error: 'fetch_failed' });
  }
});

// --- Habits ---
app.get('/api/habits', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const habits = await pool.query('SELECT id, name FROM habits ORDER BY sort_order ASC, id ASC;');
  const logs = await pool.query('SELECT habit_id FROM habit_logs WHERE log_date = $1 AND done = true;', [today]);
  const doneIds = new Set(logs.rows.map((r) => r.habit_id));
  res.json({
    date: today,
    habits: habits.rows.map((h) => ({ id: h.id, name: h.name, done: doneIds.has(h.id) })),
  });
});

app.post('/api/habits/:id/toggle', async (req, res) => {
  const habitId = parseInt(req.params.id, 10);
  const today = new Date().toISOString().slice(0, 10);
  const existing = await pool.query(
    'SELECT done FROM habit_logs WHERE habit_id = $1 AND log_date = $2;',
    [habitId, today]
  );
  if (existing.rows.length === 0) {
    await pool.query('INSERT INTO habit_logs (habit_id, log_date, done) VALUES ($1, $2, true);', [habitId, today]);
    return res.json({ done: true });
  }
  const newDone = !existing.rows[0].done;
  await pool.query('UPDATE habit_logs SET done = $1 WHERE habit_id = $2 AND log_date = $3;', [newDone, habitId, today]);
  res.json({ done: newDone });
});

// --- Tasks ---
app.get('/api/tasks', async (req, res) => {
  const result = await pool.query('SELECT id, title, done FROM tasks ORDER BY created_at DESC LIMIT 50;');
  res.json({ tasks: result.rows });
});

app.post('/api/tasks', async (req, res) => {
  const { title } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'title_required' });
  const result = await pool.query('INSERT INTO tasks (title) VALUES ($1) RETURNING id, title, done;', [title.trim()]);
  res.json({ task: result.rows[0] });
});

app.post('/api/tasks/:id/toggle', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = await pool.query('UPDATE tasks SET done = NOT done WHERE id = $1 RETURNING id, title, done;', [id]);
  res.json({ task: result.rows[0] });
});

app.delete('/api/tasks/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  await pool.query('DELETE FROM tasks WHERE id = $1;', [id]);
  res.json({ ok: true });
});

// --- Finance ---
app.get('/api/finance', async (req, res) => {
  const total = await pool.query('SELECT COALESCE(SUM(amount), 0)::float AS total FROM finance_entries;');
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 8) + '01';
  const daily = await pool.query('SELECT COALESCE(SUM(amount), 0)::float AS s FROM finance_entries WHERE entry_date = $1;', [today]);
  const monthly = await pool.query('SELECT COALESCE(SUM(amount), 0)::float AS s FROM finance_entries WHERE entry_date >= $1;', [monthStart]);
  const recent = await pool.query('SELECT id, entry_date, amount, note FROM finance_entries ORDER BY entry_date DESC, id DESC LIMIT 10;');
  res.json({
    total: total.rows[0].total,
    daily: daily.rows[0].s,
    monthly: monthly.rows[0].s,
    recent: recent.rows,
  });
});

app.post('/api/finance', async (req, res) => {
  const { amount, note, date } = req.body;
  if (amount === undefined || isNaN(parseFloat(amount))) return res.status(400).json({ error: 'amount_required' });
  const entryDate = date || new Date().toISOString().slice(0, 10);
  const result = await pool.query(
    'INSERT INTO finance_entries (entry_date, amount, note) VALUES ($1, $2, $3) RETURNING id, entry_date, amount, note;',
    [entryDate, parseFloat(amount), note || null]
  );
  res.json({ entry: result.rows[0] });
});

// --- Nutrition ---
app.get('/api/nutrition', async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const totals = await pool.query(
    `SELECT COALESCE(SUM(kcal),0)::int AS kcal, COALESCE(SUM(protein),0)::int AS protein,
            COALESCE(SUM(carbs),0)::int AS carbs, COALESCE(SUM(fat),0)::int AS fat
     FROM nutrition_entries WHERE entry_date = $1;`,
    [today]
  );
  const meals = await pool.query(
    'SELECT id, meal, kcal, protein, carbs, fat FROM nutrition_entries WHERE entry_date = $1 ORDER BY created_at DESC;',
    [today]
  );
  res.json({ date: today, totals: totals.rows[0], meals: meals.rows });
});

app.post('/api/nutrition', async (req, res) => {
  const { meal, kcal, protein, carbs, fat } = req.body;
  if (!meal || !meal.trim()) return res.status(400).json({ error: 'meal_required' });
  const result = await pool.query(
    `INSERT INTO nutrition_entries (meal, kcal, protein, carbs, fat)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, meal, kcal, protein, carbs, fat;`,
    [meal.trim(), parseInt(kcal) || 0, parseInt(protein) || 0, parseInt(carbs) || 0, parseInt(fat) || 0]
  );
  res.json({ entry: result.rows[0] });
});

// --- Goals ---
app.get('/api/goals', async (req, res) => {
  const result = await pool.query('SELECT id, title, goal_type, done FROM goals ORDER BY created_at DESC;');
  res.json({
    weekly: result.rows.filter((g) => g.goal_type === 'weekly'),
    monthly: result.rows.filter((g) => g.goal_type === 'monthly'),
  });
});

app.post('/api/goals', async (req, res) => {
  const { title, goal_type } = req.body;
  if (!title || !title.trim()) return res.status(400).json({ error: 'title_required' });
  const type = goal_type === 'monthly' ? 'monthly' : 'weekly';
  const result = await pool.query(
    'INSERT INTO goals (title, goal_type) VALUES ($1, $2) RETURNING id, title, goal_type, done;',
    [title.trim(), type]
  );
  res.json({ goal: result.rows[0] });
});

app.post('/api/goals/:id/toggle', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const result = await pool.query('UPDATE goals SET done = NOT done WHERE id = $1 RETURNING id, title, goal_type, done;', [id]);
  res.json({ goal: result.rows[0] });
});

app.delete('/api/goals/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  await pool.query('DELETE FROM goals WHERE id = $1;', [id]);
  res.json({ ok: true });
});

// --- Weekly report ---
app.get('/api/report', async (req, res) => {
  const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const habitStats = await pool.query(
    `SELECT h.name, COUNT(l.*) FILTER (WHERE l.done) AS done_count
     FROM habits h LEFT JOIN habit_logs l ON l.habit_id = h.id AND l.log_date >= $1
     GROUP BY h.name ORDER BY h.name;`,
    [weekAgo]
  );
  const taskStats = await pool.query(
    `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE done)::int AS done
     FROM tasks WHERE created_at >= $1;`,
    [weekAgo]
  );
  const financeStats = await pool.query(
    'SELECT COALESCE(SUM(amount),0)::float AS net FROM finance_entries WHERE entry_date >= $1;',
    [weekAgo]
  );
  const nutritionStats = await pool.query(
    `SELECT COALESCE(AVG(daily_kcal),0)::int AS avg_kcal FROM (
       SELECT entry_date, SUM(kcal) AS daily_kcal FROM nutrition_entries
       WHERE entry_date >= $1 GROUP BY entry_date
     ) t;`,
    [weekAgo]
  );

  res.json({
    since: weekAgo,
    habits: habitStats.rows,
    tasks: taskStats.rows[0],
    financeNet: financeStats.rows[0].net,
    avgDailyKcal: nutritionStats.rows[0].avg_kcal,
  });
});

app.use(express.static(path.join(__dirname, 'public')));

initDb()
  .then(loadTokensOnStartup)
  .then(() => {
    app.listen(PORT, () => console.log(`Weekly Rhythm running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to initialize database:', err);
    process.exit(1);
  });
