require('dotenv').config();
const express = require('express');
const multer = require('multer');
const sharp = require('sharp');
const Database = require('better-sqlite3');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const session = require('express-session');

const app = express();
const PORT = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

// Ensure upload directories exist
['uploads/posters', 'uploads/fliers'].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// ─── Database ────────────────────────────────────────────────────────────────
const db = new Database('events.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT,
    poster_path TEXT NOT NULL,
    photo_x     INTEGER NOT NULL,
    photo_y     INTEGER NOT NULL,
    photo_width  INTEGER NOT NULL,
    photo_height INTEGER NOT NULL,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS attendees (
    id              TEXT PRIMARY KEY,
    event_id        TEXT NOT NULL,
    linkedin_name   TEXT,
    linkedin_picture TEXT,
    flier_path      TEXT,
    created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (event_id) REFERENCES events(id)
  );
`);

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

app.use(session({
  secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
  resave: false,
  saveUninitialized: true,
  cookie: { secure: false, maxAge: 30 * 60 * 1000 } // 30 min
}));

// ─── File Upload ──────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: 'uploads/posters/',
  filename: (req, file, cb) => {
    const id = crypto.randomBytes(8).toString('hex');
    cb(null, `${id}${path.extname(file.originalname).toLowerCase()}`);
  }
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/jpg', 'image/webp'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only JPEG, PNG and WebP images are allowed'));
  },
  limits: { fileSize: 15 * 1024 * 1024 } // 15 MB
});

// ─── API: Create Event ────────────────────────────────────────────────────────
app.post('/api/events', upload.single('poster'), async (req, res) => {
  try {
    const { name, description, photo_x, photo_y, photo_width, photo_height } = req.body;

    if (!req.file) return res.status(400).json({ error: 'Poster image is required' });
    if (!name)     return res.status(400).json({ error: 'Event name is required' });

    const x = parseInt(photo_x, 10);
    const y = parseInt(photo_y, 10);
    const w = parseInt(photo_width, 10);
    const h = parseInt(photo_height, 10);

    if ([x, y, w, h].some(n => isNaN(n) || n < 0)) {
      return res.status(400).json({ error: 'Invalid photo placement coordinates' });
    }
    if (w < 20 || h < 20) {
      return res.status(400).json({ error: 'Photo area must be at least 20×20 pixels' });
    }

    const id = crypto.randomBytes(8).toString('hex');

    db.prepare(`
      INSERT INTO events (id, name, description, poster_path, photo_x, photo_y, photo_width, photo_height)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, name, description || '', req.file.path, x, y, w, h);

    res.json({ success: true, eventId: id, eventUrl: `${APP_URL}/event/${id}` });
  } catch (err) {
    console.error('Create event error:', err);
    res.status(500).json({ error: 'Failed to create event' });
  }
});

// ─── API: Get Event Details ───────────────────────────────────────────────────
app.get('/api/events/:eventId', (req, res) => {
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.eventId);
  if (!event) return res.status(404).json({ error: 'Event not found' });

  const { poster_path, ...safe } = event;
  safe.posterUrl = `/uploads/posters/${path.basename(poster_path)}`;
  res.json(safe);
});

// ─── Attendee Page Route ──────────────────────────────────────────────────────
app.get('/event/:eventId', (req, res) => {
  const event = db.prepare('SELECT id FROM events WHERE id = ?').get(req.params.eventId);
  if (!event) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  res.sendFile(path.join(__dirname, 'public', 'event.html'));
});

// ─── LinkedIn OAuth: Start ────────────────────────────────────────────────────
app.get('/auth/linkedin', (req, res) => {
  const { eventId } = req.query;
  if (!eventId) return res.status(400).send('Event ID required');

  const event = db.prepare('SELECT id FROM events WHERE id = ?').get(eventId);
  if (!event) return res.status(404).send('Event not found');

  const state = crypto.randomBytes(16).toString('hex');
  req.session.eventId    = eventId;
  req.session.oauthState = state;

  const params = new URLSearchParams({
    response_type: 'code',
    client_id:     process.env.LINKEDIN_CLIENT_ID,
    redirect_uri:  `${APP_URL}/auth/linkedin/callback`,
    state,
    scope: 'openid profile email'
  });

  res.redirect(`https://www.linkedin.com/oauth/v2/authorization?${params}`);
});

// ─── LinkedIn OAuth: Callback ─────────────────────────────────────────────────
app.get('/auth/linkedin/callback', async (req, res) => {
  const { code, state, error } = req.query;
  const eventId = req.session.eventId;

  if (error || !code) {
    return res.redirect(`/event/${eventId}?error=linkedin_denied`);
  }
  if (state !== req.session.oauthState) {
    return res.redirect(`/event/${eventId}?error=invalid_state`);
  }

  try {
    // Exchange code for access token
    const tokenRes = await axios.post(
      'https://www.linkedin.com/oauth/v2/accessToken',
      new URLSearchParams({
        grant_type:    'authorization_code',
        code,
        redirect_uri:  `${APP_URL}/auth/linkedin/callback`,
        client_id:     process.env.LINKEDIN_CLIENT_ID,
        client_secret: process.env.LINKEDIN_CLIENT_SECRET
      }),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    const { access_token } = tokenRes.data;

    // Get user profile via OpenID Connect userinfo endpoint
    const userRes = await axios.get('https://api.linkedin.com/v2/userinfo', {
      headers: { Authorization: `Bearer ${access_token}` }
    });

    const { name, picture } = userRes.data;

    if (!picture) {
      return res.redirect(`/event/${eventId}?error=no_picture`);
    }

    // Fetch the event
    const event = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
    if (!event) return res.redirect('/?error=event_not_found');

    // Download profile picture
    const picRes = await axios.get(picture, { responseType: 'arraybuffer' });
    const photoBuffer = Buffer.from(picRes.data);

    // Resize/crop photo to fit the designated placement area (cover mode)
    const resizedPhoto = await sharp(photoBuffer)
      .resize(event.photo_width, event.photo_height, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer();

    // Composite the photo onto the poster
    const flierId   = crypto.randomBytes(8).toString('hex');
    const flierPath = `uploads/fliers/${flierId}.png`;

    await sharp(event.poster_path)
      .composite([{ input: resizedPhoto, left: event.photo_x, top: event.photo_y }])
      .png()
      .toFile(flierPath);

    // Save attendee record
    db.prepare(`
      INSERT INTO attendees (id, event_id, linkedin_name, linkedin_picture, flier_path)
      VALUES (?, ?, ?, ?, ?)
    `).run(flierId, eventId, name || 'Attendee', picture, flierPath);

    // Clear OAuth session data
    delete req.session.oauthState;

    res.redirect(`/flier/${flierId}`);
  } catch (err) {
    console.error('LinkedIn OAuth error:', err.response?.data || err.message);
    res.redirect(`/event/${eventId}?error=oauth_failed`);
  }
});

// ─── Flier Success Page ───────────────────────────────────────────────────────
app.get('/flier/:flierId', (req, res) => {
  const attendee = db.prepare('SELECT id FROM attendees WHERE id = ?').get(req.params.flierId);
  if (!attendee) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  res.sendFile(path.join(__dirname, 'public', 'success.html'));
});

app.get('/api/fliers/:flierId', (req, res) => {
  const attendee = db.prepare(`
    SELECT a.*, e.name as event_name FROM attendees a
    JOIN events e ON a.event_id = e.id
    WHERE a.id = ?
  `).get(req.params.flierId);

  if (!attendee) return res.status(404).json({ error: 'Flier not found' });

  res.json({
    name:       attendee.linkedin_name,
    eventName:  attendee.event_name,
    flierUrl:   `/uploads/fliers/${path.basename(attendee.flier_path)}`,
    eventId:    attendee.event_id
  });
});

app.get('/api/fliers/:flierId/download', (req, res) => {
  const attendee = db.prepare('SELECT * FROM attendees WHERE id = ?').get(req.params.flierId);
  if (!attendee || !attendee.flier_path || !fs.existsSync(attendee.flier_path)) {
    return res.status(404).json({ error: 'Flier file not found' });
  }
  res.download(attendee.flier_path, `event-flier.png`);
});

// ─── 404 fallback ─────────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✅ Event Flier App running at ${APP_URL}\n`);
  console.log('  Organizer: Create Event  →', `${APP_URL}/`);
  console.log('  Attendee:  Join Event    →', `${APP_URL}/event/<eventId>\n`);
});
