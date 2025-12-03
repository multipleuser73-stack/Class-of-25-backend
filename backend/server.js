const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const crypto = require('crypto');

const app = express();
const PORT = 4000;

// ---- CONFIG ----
const MAX_FILE_SIZE_MB = 5; // maximum per upload
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

// ---------- MIDDLEWARE ----------
app.use(cors());
app.use(express.json());

// ---------- UPLOADS FOLDER ----------
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir);
}
app.use('/uploads', express.static(uploadsDir));

// ---------- MULTER SETUP ----------
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname || '');
    cb(null, uniqueSuffix + ext);
  }
});

function fileFilter(req, file, cb) {
  // Allow only images (you can add video/* later if you want)
  if (!file.mimetype.startsWith('image/')) {
    return cb(new Error('Only image uploads are allowed'), false);
  }
  cb(null, true);
}

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE_BYTES }
});

// ---------- JSON FILE HELPERS ----------
const messagesFile = path.join(__dirname, 'messages.json');
const photosFile   = path.join(__dirname, 'photos.json');
const thanksFile   = path.join(__dirname, 'thanks.json');

function safeReadJSON(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    return data ?? fallback;
  } catch (err) {
    console.error('Error reading', filePath, err);
    return fallback;
  }
}

function safeWriteJSON(filePath, data) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (err) {
    console.error('Error writing', filePath, err);
  }
}

// ---------- HEALTH CHECK ----------
app.get('/api/health', (req, res) => {
  res.json({ ok: true, message: 'Class of 25 API running' });
});

// ============= MESSAGES (MEMORY WALL) =============

app.get('/api/messages', (req, res) => {
  const messages = safeReadJSON(messagesFile, []);
  res.json(messages);
});

app.post('/api/messages', (req, res) => {
  const { name, text } = req.body || {};
  if (!text || typeof text !== 'string' || !text.trim()) {
    return res.status(400).json({ error: 'Message text is required' });
  }

  const messages = safeReadJSON(messagesFile, []);
  const msg = {
    id: Date.now(),
    name: (name && name.trim()) || 'Anonymous',
    text: text.trim(),
    time: new Date().toISOString()
  };
  messages.push(msg);
  safeWriteJSON(messagesFile, messages);
  res.status(201).json(msg);
});

// ============= PHOTOS (WITH DEDUPLICATION) =============
//
// Stored as:
// {
//   "food":  [{ url, hash, uploadedAt }],
//   "dance": [{ ... }],
//   ...
// }

function normalizePhotos(data) {
  const result = {};
  for (const [cat, arr] of Object.entries(data || {})) {
    result[cat] = (arr || []).map(item => {
      if (typeof item === 'string') {
        // for older/simple format
        return { url: item, hash: null, uploadedAt: null };
      }
      return {
        url: item.url,
        hash: item.hash || null,
        uploadedAt: item.uploadedAt || null
      };
    });
  }
  return result;
}

function loadPhotos() {
  const raw = safeReadJSON(photosFile, {});
  return normalizePhotos(raw);
}

function savePhotos(data) {
  safeWriteJSON(photosFile, data);
}

function computeFileHash(filePath) {
  const buffer = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  return hash;
}

// GET /api/photos?category=food
app.get('/api/photos', (req, res) => {
  const { category } = req.query;
  const all = loadPhotos();
  if (!category) {
    return res.json(all);
  }
  return res.json(all[category] || []);
});

// POST /api/photos  (form-data: photo, category)
app.post('/api/photos', upload.single('photo'), (req, res) => {
  const { category } = req.body || {};

  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  if (!category) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: 'Category is required' });
  }

  // Compute hash of uploaded file
  let hash;
  try {
    hash = computeFileHash(req.file.path);
  } catch (err) {
    console.error('Error hashing file', err);
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({ error: 'Could not process file' });
  }

  const allPhotos = loadPhotos();

  // Check if hash already exists anywhere
  let existingUrl = null;
  for (const items of Object.values(allPhotos)) {
    for (const item of items) {
      if (item.hash && item.hash === hash) {
        existingUrl = item.url;
        break;
      }
    }
    if (existingUrl) break;
  }

  if (existingUrl) {
    // Duplicate: remove new file, return existing URL
    fs.unlink(req.file.path, () => {});
    return res.status(200).json({
      url: existingUrl,
      category,
      duplicate: true,
      message: 'Duplicate detected; using existing file.'
    });
  }

  // Not duplicate → keep file
  const fileUrl = `/uploads/${req.file.filename}`;
  if (!allPhotos[category]) allPhotos[category] = [];
  allPhotos[category].push({
    url: fileUrl,
    hash,
    uploadedAt: new Date().toISOString()
  });
  savePhotos(allPhotos);

  res.status(201).json({
    url: fileUrl,
    category,
    duplicate: false
  });
});

// Backwards-compatible endpoint if some code uses /api/upload-photo
app.post('/api/upload-photo', upload.single('photo'), (req, res) => {
  req.body = req.body || {};
  if (!req.body.category && req.query.category) {
    req.body.category = req.query.category;
  }

  const { category } = req.body || {};

  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }
  if (!category) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: 'Category is required' });
  }

  let hash;
  try {
    hash = computeFileHash(req.file.path);
  } catch (err) {
    console.error('Error hashing file', err);
    fs.unlink(req.file.path, () => {});
    return res.status(500).json({ error: 'Could not process file' });
  }

  const allPhotos = loadPhotos();
  let existingUrl = null;
  for (const items of Object.values(allPhotos)) {
    for (const item of items) {
      if (item.hash && item.hash === hash) {
        existingUrl = item.url;
        break;
      }
    }
    if (existingUrl) break;
  }

  if (existingUrl) {
    fs.unlink(req.file.path, () => {});
    return res.status(200).json({
      url: existingUrl,
      category,
      duplicate: true,
      message: 'Duplicate detected; using existing file.'
    });
  }

  const fileUrl = `/uploads/${req.file.filename}`;
  if (!allPhotos[category]) allPhotos[category] = [];
  allPhotos[category].push({
    url: fileUrl,
    hash,
    uploadedAt: new Date().toISOString()
  });
  savePhotos(allPhotos);

  res.status(201).json({
    url: fileUrl,
    category,
    duplicate: false
  });
});

// ============= GLOBAL THANK-YOU COUNTER =============

function loadThanks() {
  const data = safeReadJSON(thanksFile, { count: 0 });
  if (typeof data.count !== 'number') data.count = 0;
  return data;
}

function saveThanks(obj) {
  safeWriteJSON(thanksFile, obj);
}

app.get('/api/thanks', (req, res) => {
  const data = loadThanks();
  res.json({ count: data.count });
});

app.post('/api/thanks', (req, res) => {
  const data = loadThanks();
  data.count += 1;
  saveThanks(data);
  res.json({ count: data.count });
});

// ---------- START SERVER ----------
app.listen(PORT, () => {
  console.log(`Backend running on http://localhost:${PORT}`);
});
