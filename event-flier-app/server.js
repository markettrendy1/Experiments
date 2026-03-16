require('dotenv').config();
const express = require('express');
const multer  = require('multer');
const sharp   = require('sharp');
const Database = require('better-sqlite3');
const path    = require('path');
const fs      = require('fs');
const crypto  = require('crypto');

const app     = express();
const PORT    = process.env.PORT || 3000;
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;

// ─── Upload directories ───────────────────────────────────────────────────────
['uploads/posters', 'uploads/fliers', 'uploads/temp'].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// ─── Database ─────────────────────────────────────────────────────────────────
const db = new Database('events.db');

db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    description  TEXT,
    poster_path  TEXT NOT NULL,
    -- Photo zone (required)
    photo_x      INTEGER NOT NULL,
    photo_y      INTEGER NOT NULL,
    photo_width  INTEGER NOT NULL,
    photo_height INTEGER NOT NULL,
    -- Name text zone (optional)
    name_x       INTEGER,
    name_y       INTEGER,
    name_width   INTEGER,
    name_height  INTEGER,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS attendees (
    id             TEXT PRIMARY KEY,
    event_id       TEXT NOT NULL,
    attendee_name  TEXT,
    flier_path     TEXT,
    created_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (event_id) REFERENCES events(id)
  );
`);

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));
app.use('/uploads', express.static('uploads'));

// ─── Multer: poster uploads ───────────────────────────────────────────────────
const posterStorage = multer.diskStorage({
  destination: 'uploads/posters/',
  filename: (req, file, cb) => cb(null, `${crypto.randomBytes(8).toString('hex')}${path.extname(file.originalname).toLowerCase()}`)
});
const posterUpload = multer({
  storage: posterStorage,
  fileFilter: imgFilter,
  limits: { fileSize: 15 * 1024 * 1024 }
});

// ─── Multer: attendee photo uploads ──────────────────────────────────────────
const tempStorage = multer.diskStorage({
  destination: 'uploads/temp/',
  filename: (req, file, cb) => cb(null, `${crypto.randomBytes(8).toString('hex')}${path.extname(file.originalname).toLowerCase()}`)
});
const photoUpload = multer({
  storage: tempStorage,
  fileFilter: imgFilter,
  limits: { fileSize: 10 * 1024 * 1024 }
});

function imgFilter(req, file, cb) {
  const allowed = ['image/jpeg', 'image/png', 'image/jpg', 'image/webp'];
  if (allowed.includes(file.mimetype)) cb(null, true);
  else cb(new Error('Only JPEG, PNG and WebP images are allowed'));
}

// ─── Helper: escape SVG text ──────────────────────────────────────────────────
function svgEscape(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── POST /api/events — create event ─────────────────────────────────────────
app.post('/api/events', posterUpload.single('poster'), async (req, res) => {
  try {
    const {
      name, description,
      photo_x, photo_y, photo_width, photo_height,
      name_x, name_y, name_width, name_height
    } = req.body;

    if (!req.file) return res.status(400).json({ error: 'Poster image is required' });
    if (!name?.trim()) return res.status(400).json({ error: 'Event name is required' });

    const px = parseInt(photo_x, 10), py = parseInt(photo_y, 10);
    const pw = parseInt(photo_width, 10), ph = parseInt(photo_height, 10);

    if ([px, py, pw, ph].some(n => isNaN(n) || n < 0))
      return res.status(400).json({ error: 'Invalid photo zone coordinates' });
    if (pw < 20 || ph < 20)
      return res.status(400).json({ error: 'Photo zone must be at least 20×20 px' });

    // Name zone is optional — only save if all four values are present and valid
    let nx = null, ny = null, nw = null, nh = null;
    if (name_x !== undefined && name_x !== '') {
      nx = parseInt(name_x, 10); ny = parseInt(name_y, 10);
      nw = parseInt(name_width, 10); nh = parseInt(name_height, 10);
      if ([nx, ny, nw, nh].some(n => isNaN(n) || n < 0))
        return res.status(400).json({ error: 'Invalid name zone coordinates' });
      if (nw < 20 || nh < 10)
        return res.status(400).json({ error: 'Name zone must be at least 20×10 px' });
    }

    const id = crypto.randomBytes(8).toString('hex');

    db.prepare(`
      INSERT INTO events
        (id, name, description, poster_path, photo_x, photo_y, photo_width, photo_height, name_x, name_y, name_width, name_height)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, name.trim(), description?.trim() || '', req.file.path, px, py, pw, ph, nx, ny, nw, nh);

    res.json({ success: true, eventId: id, eventUrl: `${APP_URL}/event/${id}` });
  } catch (err) {
    console.error('Create event:', err);
    res.status(500).json({ error: 'Failed to create event' });
  }
});

// ─── GET /api/events/:id — event details ─────────────────────────────────────
app.get('/api/events/:eventId', (req, res) => {
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(req.params.eventId);
  if (!event) return res.status(404).json({ error: 'Event not found' });

  const { poster_path, ...safe } = event;
  safe.posterUrl   = `/uploads/posters/${path.basename(poster_path)}`;
  safe.hasNameZone = event.name_x !== null;
  res.json(safe);
});

// ─── GET /event/:id — serve attendee page ────────────────────────────────────
app.get('/event/:eventId', (req, res) => {
  const event = db.prepare('SELECT id FROM events WHERE id = ?').get(req.params.eventId);
  if (!event) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  res.sendFile(path.join(__dirname, 'public', 'event.html'));
});

// ─── POST /api/events/:id/attend — generate personalised flier ───────────────
app.post('/api/events/:eventId/attend', photoUpload.single('photo'), async (req, res) => {
  const { eventId } = req.params;
  const { name } = req.body;

  if (!req.file) return res.status(400).json({ error: 'Photo is required' });
  if (!name?.trim()) return res.status(400).json({ error: 'Name is required' });

  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(eventId);
  if (!event) {
    fs.unlink(req.file.path, () => {});
    return res.status(404).json({ error: 'Event not found' });
  }

  try {
    // 1 — resize/crop attendee photo to fit the photo zone
    const resizedPhoto = await sharp(req.file.path)
      .resize(event.photo_width, event.photo_height, { fit: 'cover', position: 'centre' })
      .png()
      .toBuffer();

    // 2 — build composite layers
    const layers = [{ input: resizedPhoto, left: event.photo_x, top: event.photo_y }];

    // 3 — optional name text overlay
    if (event.name_x !== null) {
      const nw = event.name_width, nh = event.name_height;
      const fontSize = Math.max(12, Math.min(64, Math.floor(nh * 0.55)));
      const safeName = svgEscape(name.trim());

      const svgBuf = Buffer.from(`
        <svg xmlns="http://www.w3.org/2000/svg" width="${nw}" height="${nh}">
          <rect width="${nw}" height="${nh}" rx="6" fill="rgba(0,0,0,0.55)"/>
          <text
            x="${nw / 2}"
            y="${nh / 2 + fontSize * 0.36}"
            font-family="Arial, Helvetica, sans-serif"
            font-size="${fontSize}"
            font-weight="bold"
            fill="white"
            text-anchor="middle"
            letter-spacing="0.5"
          >${safeName}</text>
        </svg>`);

      layers.push({ input: svgBuf, left: event.name_x, top: event.name_y });
    }

    // 4 — composite everything onto the poster
    const flierId   = crypto.randomBytes(8).toString('hex');
    const flierPath = `uploads/fliers/${flierId}.png`;

    await sharp(event.poster_path)
      .composite(layers)
      .png()
      .toFile(flierPath);

    // 5 — save record & clean up temp file
    db.prepare(`
      INSERT INTO attendees (id, event_id, attendee_name, flier_path)
      VALUES (?, ?, ?, ?)
    `).run(flierId, eventId, name.trim(), flierPath);

    fs.unlink(req.file.path, () => {});

    res.json({ success: true, flierId });
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    console.error('Generate flier:', err);
    res.status(500).json({ error: 'Failed to generate flier. Please try again.' });
  }
});

// ─── GET /flier/:id — success page ───────────────────────────────────────────
app.get('/flier/:flierId', (req, res) => {
  const attendee = db.prepare('SELECT id FROM attendees WHERE id = ?').get(req.params.flierId);
  if (!attendee) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  res.sendFile(path.join(__dirname, 'public', 'success.html'));
});

// ─── GET /api/fliers/:id — flier metadata ────────────────────────────────────
app.get('/api/fliers/:flierId', (req, res) => {
  const row = db.prepare(`
    SELECT a.*, e.name AS event_name FROM attendees a
    JOIN events e ON a.event_id = e.id
    WHERE a.id = ?
  `).get(req.params.flierId);
  if (!row) return res.status(404).json({ error: 'Flier not found' });

  res.json({
    name:      row.attendee_name,
    eventName: row.event_name,
    flierUrl:  `/uploads/fliers/${path.basename(row.flier_path)}`,
    eventId:   row.event_id
  });
});

// ─── GET /api/fliers/:id/download ────────────────────────────────────────────
app.get('/api/fliers/:flierId/download', (req, res) => {
  const row = db.prepare('SELECT * FROM attendees WHERE id = ?').get(req.params.flierId);
  if (!row || !row.flier_path || !fs.existsSync(row.flier_path))
    return res.status(404).json({ error: 'Flier file not found' });
  res.download(row.flier_path, 'event-flier.png');
});

// ─── 404 ──────────────────────────────────────────────────────────────────────
app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✅ Event Flier App running at ${APP_URL}`);
  console.log(`   Create Event → ${APP_URL}/create.html`);
  console.log(`   Attendee     → ${APP_URL}/event/<eventId>\n`);
});
