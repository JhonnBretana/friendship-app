require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');

const app = express();
const server = http.createServer(app);

// ================================================================
// SECURITY CONFIGURATION
// ================================================================

// Secure HTTP headers (XSS protection, content-type sniffing, etc.)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "blob:", "https://*.supabase.co"],
      connectSrc: ["'self'", "wss:", "ws:", "https://*.supabase.co"],
      mediaSrc: ["'self'", "blob:"],
    }
  },
  crossOriginEmbedderPolicy: false,
}));

// Rate limiting — general API (100 requests per 15 min per IP)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Stricter rate limit for admin login attempts (20 per 15 min)
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { error: 'Too many admin attempts. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Stricter rate limit for report submissions (10 per 5 min per IP)
const reportLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  message: { error: 'Too many reports. Please wait before reporting again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Apply rate limiters
app.use('/api/', apiLimiter);
app.use('/admin', adminLimiter);

// Hide Express server identity
app.disable('x-powered-by');

// Trust first proxy (for accurate IP behind reverse proxies like Railway/Render)
app.set('trust proxy', 1);

// CORS — allow your domain (update ALLOWED_ORIGINS for production)
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['*'];

const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGINS.includes('*') ? '*' : ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
  }
});

// Input sanitization helper — strip HTML/script tags from user input
function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/[<>]/g, '')         // remove angle brackets
    .replace(/javascript:/gi, '') // remove javascript: protocol
    .replace(/on\w+\s*=/gi, '')   // remove inline event handlers
    .trim()
    .slice(0, 500);               // limit length
}

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ================================================================
// SUPABASE CONFIG (falls back to data.json if not configured)
// ================================================================
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_KEY || '';
const useSupabase = !!(SUPABASE_URL && SUPABASE_KEY);
let supabase = null;

if (useSupabase) {
  supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
  console.log('[DB] Using Supabase');
} else {
  console.log('[DB] Supabase not configured, using local data.json fallback');
}

// ================================================================
// LOCAL FALLBACK (data.json) — used when Supabase is not set up
// ================================================================
const DATA_FILE = path.join(__dirname, 'data.json');

function loadLocalData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load data.json:', e.message);
  }
  return { reports: [], bannedFingerprints: [], bannedProfiles: [] };
}

function saveLocalData() {
  if (useSupabase) return;
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(localData, null, 2));
  } catch (e) {
    console.error('Failed to save data.json:', e.message);
  }
}

const localData = loadLocalData();

// ================================================================
// DATABASE ABSTRACTION LAYER
// ================================================================
const db = {
  // --- Reports ---
  async addReport(entry) {
    if (useSupabase) {
      const { error } = await supabase.from('reports').insert({
        reporter_name: entry.reporter.name,
        reporter_country: entry.reporter.country,
        reported_name: entry.reported.name,
        reported_country: entry.reported.country,
        reported_ip: entry.reported.ip || '',
        reported_fingerprint: entry.reported.fullFingerprint,
        reason: entry.reason,
        total_reports_on_user: entry.totalReportsOnUser,
        auto_banned: entry.autoBanned,
        screenshot_url: entry.screenshotUrl || null,
      });
      if (error) console.error('[DB] addReport error:', error.message);
    } else {
      localData.reports.push(entry);
      saveLocalData();
    }
  },

  async getReports(limit = 200) {
    if (useSupabase) {
      const { data, error } = await supabase
        .from('reports')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(limit);
      if (error) { console.error('[DB] getReports error:', error.message); return []; }
      return data.map(r => ({
        id: r.id,
        timestamp: r.created_at,
        reporter: { name: r.reporter_name, country: r.reporter_country },
        reported: { name: r.reported_name, country: r.reported_country, ip: r.reported_ip || '', fingerprint: r.reported_fingerprint?.slice(0, 12) + '...', fullFingerprint: r.reported_fingerprint },
        reason: r.reason,
        totalReportsOnUser: r.total_reports_on_user,
        autoBanned: r.auto_banned,
        screenshotUrl: r.screenshot_url,
      }));
    } else {
      return [...localData.reports].reverse().slice(0, limit);
    }
  },

  async getReportCount() {
    if (useSupabase) {
      const { count, error } = await supabase.from('reports').select('*', { count: 'exact', head: true });
      if (error) return 0;
      return count || 0;
    }
    return localData.reports.length;
  },

  // --- Bans ---
  async addBan(entry) {
    if (useSupabase) {
      const { error } = await supabase.from('banned_users').upsert({
        fingerprint: entry.fullFingerprint,
        name: entry.name || 'Unknown',
        country: entry.country || '',
        ip: entry.ip || '',
        reason: entry.reason,
      }, { onConflict: 'fingerprint' });
      if (error) console.error('[DB] addBan error:', error.message);
    } else {
      if (!localData.bannedFingerprints.includes(entry.fullFingerprint)) {
        localData.bannedFingerprints.push(entry.fullFingerprint);
      }
      localData.bannedProfiles = localData.bannedProfiles || [];
      localData.bannedProfiles.push({
        fingerprint: (entry.fullFingerprint || '').slice(0, 12) + '...',
        fullFingerprint: entry.fullFingerprint,
        name: entry.name || 'Unknown',
        country: entry.country || '',
        ip: entry.ip || '',
        reason: entry.reason,
        bannedAt: new Date().toISOString(),
      });
      saveLocalData();
    }
    blockedFingerprints.add(entry.fullFingerprint);
  },

  async removeBan(fingerprint) {
    if (useSupabase) {
      const { error } = await supabase.from('banned_users').delete().eq('fingerprint', fingerprint);
      if (error) console.error('[DB] removeBan error:', error.message);
    } else {
      localData.bannedFingerprints = localData.bannedFingerprints.filter(f => f !== fingerprint);
      localData.bannedProfiles = (localData.bannedProfiles || []).filter(b => b.fullFingerprint !== fingerprint);
      saveLocalData();
    }
    blockedFingerprints.delete(fingerprint);
  },

  async getBanned() {
    if (useSupabase) {
      const { data, error } = await supabase.from('banned_users').select('*').order('created_at', { ascending: false });
      if (error) { console.error('[DB] getBanned error:', error.message); return []; }
      return data.map(b => ({
        fingerprint: b.fingerprint.slice(0, 12) + '...',
        fullFingerprint: b.fingerprint,
        name: b.name,
        country: b.country,
        ip: b.ip || '',
        reason: b.reason,
        bannedAt: b.created_at,
      }));
    }
    return localData.bannedProfiles || [];
  },

  async loadBannedFingerprints() {
    if (useSupabase) {
      const { data, error } = await supabase.from('banned_users').select('fingerprint');
      if (error) { console.error('[DB] loadBanned error:', error.message); return []; }
      return data.map(b => b.fingerprint);
    }
    return localData.bannedFingerprints || [];
  },

  // --- Screenshots ---
  async uploadScreenshot(buffer, filename) {
    if (!useSupabase) return null;
    const { data, error } = await supabase.storage
      .from('screenshots')
      .upload(filename, buffer, { contentType: 'image/png', upsert: false });
    if (error) { console.error('[DB] uploadScreenshot error:', error.message); return null; }
    const { data: urlData } = supabase.storage.from('screenshots').getPublicUrl(filename);
    return urlData?.publicUrl || null;
  },
};

// ---- In-memory state ----
let waitingQueue = [];
const partners = new Map();
const reportsBySocket = new Map();
const blockedFingerprints = new Set(localData.bannedFingerprints || []);
const socketFingerprint = new Map();
const socketProfile = new Map();
const socketIp = new Map(); // Store raw IP for admin panel

const REPORT_BAN_THRESHOLD = 3;

// Load banned fingerprints from Supabase on startup
(async () => {
  if (useSupabase) {
    const fps = await db.loadBannedFingerprints();
    fps.forEach(fp => blockedFingerprints.add(fp));
    console.log(`[DB] Loaded ${fps.length} banned fingerprints from Supabase`);
  }
})();

// ---- Admin auth ----
const ADMIN_KEY = process.env.ADMIN_KEY || 'makefriendship-admin-2024';

function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized. Provide ?key= or x-admin-key header.' });
  }
  next();
}

// ---- Helpers ----
function getRawIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return socket.handshake.address || 'unknown';
}

function fingerprintFor(socket) {
  const ip = getRawIp(socket);
  return crypto.createHash('sha256').update(String(ip)).digest('hex');
}

function getShortFingerprint(fp) {
  return fp ? fp.slice(0, 12) + '...' : 'unknown';
}

function removeFromQueue(id) {
  waitingQueue = waitingQueue.filter((sid) => sid !== id);
}

function disconnectPair(id) {
  const partnerId = partners.get(id);
  if (partnerId) {
    io.to(partnerId).emit('partner-left');
    partners.delete(partnerId);
    partners.delete(id);
  }
}

function tryMatch(socket) {
  removeFromQueue(socket.id);

  while (waitingQueue.length > 0) {
    const candidateId = waitingQueue.shift();
    if (candidateId === socket.id) continue;
    const candidateSocket = io.sockets.sockets.get(candidateId);
    if (!candidateSocket) continue;

    partners.set(socket.id, candidateId);
    partners.set(candidateId, socket.id);

    const myProfile = socketProfile.get(socket.id) || { name: 'Stranger', country: '' };
    const theirProfile = socketProfile.get(candidateId) || { name: 'Stranger', country: '' };
    io.to(candidateId).emit('matched', { initiator: false, partner: myProfile });
    socket.emit('matched', { initiator: true, partner: theirProfile });
    return;
  }

  waitingQueue.push(socket.id);
  socket.emit('waiting');
}

function broadcastOnlineCount() {
  io.emit('online-count', io.engine.clientsCount);
}

// ================================================================
// ADMIN API ROUTES
// ================================================================

// Admin panel page
app.get('/admin', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'admin', 'index.html'));
});
app.use('/admin/assets', (req, res, next) => {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (key !== ADMIN_KEY) return res.status(401).send('Unauthorized');
  next();
}, express.static(path.join(__dirname, 'admin', 'assets')));

// Dashboard stats
app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  const onlineCount = io.engine.clientsCount || 0;
  const activeChats = Math.floor(partners.size / 2);
  const inQueue = waitingQueue.length;
  const totalReports = await db.getReportCount();
  const totalBanned = blockedFingerprints.size;

  res.json({ onlineCount, activeChats, inQueue, totalReports, totalBanned, dbMode: useSupabase ? 'supabase' : 'local' });
});

// Online users list
app.get('/api/admin/online', requireAdmin, (req, res) => {
  const users = [];
  for (const [id, socket] of io.sockets.sockets) {
    const profile = socketProfile.get(id) || { name: 'Unknown', country: '' };
    const fp = socketFingerprint.get(id) || '';
    const ip = socketIp.get(id) || '';
    const partnerId = partners.get(id);
    const partnerProfile = partnerId ? (socketProfile.get(partnerId) || { name: 'Unknown', country: '' }) : null;

    users.push({
      socketId: id,
      name: profile.name,
      country: profile.country,
      ip,
      fingerprint: getShortFingerprint(fp),
      fullFingerprint: fp,
      status: partnerId ? 'chatting' : (waitingQueue.includes(id) ? 'waiting' : 'idle'),
      partner: partnerProfile ? partnerProfile.name : null,
      reports: reportsBySocket.get(id) || 0,
    });
  }
  res.json(users);
});

// All reports log
app.get('/api/admin/reports', requireAdmin, async (req, res) => {
  const reports = await db.getReports();
  res.json(reports);
});

// Banned list
app.get('/api/admin/banned', requireAdmin, async (req, res) => {
  const banned = await db.getBanned();
  res.json(banned);
});

// Manual ban by fingerprint
app.post('/api/admin/ban', requireAdmin, async (req, res) => {
  const { fingerprint, reason, name, country } = req.body;
  if (!fingerprint) return res.status(400).json({ error: 'fingerprint required' });

  await db.addBan({
    fullFingerprint: fingerprint,
    name: name || 'Unknown',
    country: country || '',
    reason: reason || 'Manual ban by admin',
  });

  // Kick them if online
  for (const [id, fp] of socketFingerprint) {
    if (fp === fingerprint) {
      const s = io.sockets.sockets.get(id);
      if (s) {
        s.emit('banned');
        s.disconnect(true);
      }
    }
  }

  res.json({ success: true, message: 'User banned and disconnected.' });
});

// Unban
app.post('/api/admin/unban', requireAdmin, async (req, res) => {
  const { fingerprint } = req.body;
  if (!fingerprint) return res.status(400).json({ error: 'fingerprint required' });

  await db.removeBan(fingerprint);
  res.json({ success: true, message: 'User unbanned.' });
});

// Kick user (disconnect without banning)
app.post('/api/admin/kick', requireAdmin, (req, res) => {
  const { socketId } = req.body;
  if (!socketId) return res.status(400).json({ error: 'socketId required' });
  const s = io.sockets.sockets.get(socketId);
  if (s) {
    disconnectPair(socketId);
    s.emit('partner-left');
    s.disconnect(true);
    res.json({ success: true, message: 'User kicked.' });
  } else {
    res.status(404).json({ error: 'Socket not found.' });
  }
});

// Screenshot upload endpoint
app.post('/api/admin/upload-screenshot', requireAdmin, async (req, res) => {
  const { image } = req.body; // base64 data URL
  if (!image) return res.status(400).json({ error: 'image required' });

  if (!useSupabase) {
    return res.status(400).json({ error: 'Screenshot upload requires Supabase. Set SUPABASE_URL and SUPABASE_KEY.' });
  }

  try {
    const base64Data = image.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');
    const filename = `report_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`;

    const url = await db.uploadScreenshot(buffer, filename);
    if (url) {
      res.json({ success: true, url });
    } else {
      res.status(500).json({ error: 'Upload failed' });
    }
  } catch (e) {
    console.error('[upload] Error:', e.message);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// ================================================================
// SOCKET.IO
// ================================================================

// Socket-level rate limiting
const socketEventCounts = new Map();

function checkSocketRate(socketId, maxEvents = 60, windowSec = 10) {
  const now = Date.now();
  let record = socketEventCounts.get(socketId);
  if (!record) {
    record = { count: 0, start: now };
    socketEventCounts.set(socketId, record);
  }
  if (now - record.start > windowSec * 1000) {
    record.count = 0;
    record.start = now;
  }
  record.count++;
  return record.count <= maxEvents;
}

io.on('connection', (socket) => {
  const fp = fingerprintFor(socket);
  const rawIp = getRawIp(socket);
  socketFingerprint.set(socket.id, fp);
  socketIp.set(socket.id, rawIp);
  broadcastOnlineCount();

  // Rate limit all socket events
  socket.use((packet, next) => {
    if (!checkSocketRate(socket.id)) {
      console.log(`[SECURITY] Rate limited socket ${socket.id} (${rawIp})`);
      return next(new Error('Rate limited'));
    }
    next();
  });

  if (blockedFingerprints.has(fp)) {
    socket.emit('banned');
    socket.disconnect(true);
    return;
  }

  socket.on('set-profile', (data) => {
    if (data && typeof data.name === 'string' && typeof data.country === 'string') {
      socketProfile.set(socket.id, {
        name: sanitize(data.name).slice(0, 24) || 'Stranger',
        country: sanitize(data.country).slice(0, 4),
      });
    }
  });

  socket.on('find-partner', () => {
    const fp2 = socketFingerprint.get(socket.id);
    if (blockedFingerprints.has(fp2)) {
      socket.emit('banned');
      socket.disconnect(true);
      return;
    }
    tryMatch(socket);
  });

  socket.on('signal', (data) => {
    const partnerId = partners.get(socket.id);
    if (partnerId) {
      io.to(partnerId).emit('signal', data);
    }
  });

  socket.on('chat-message', (text) => {
    const partnerId = partners.get(socket.id);
    if (partnerId && typeof text === 'string') {
      io.to(partnerId).emit('chat-message', sanitize(text).slice(0, 1000));
    }
  });

  socket.on('skip', () => {
    disconnectPair(socket.id);
    tryMatch(socket);
  });

  socket.on('report-partner', async (data) => {
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;

    const reason = sanitize(typeof data === 'string' ? data : (data?.reason || 'other'));
    const screenshot = typeof data === 'object' ? data.screenshot : null;

    const count = (reportsBySocket.get(partnerId) || 0) + 1;
    reportsBySocket.set(partnerId, count);

    const reporterProfile = socketProfile.get(socket.id) || { name: 'Unknown', country: '' };
    const reportedProfile = socketProfile.get(partnerId) || { name: 'Unknown', country: '' };
    const reportedFp = socketFingerprint.get(partnerId) || '';
    const reportedIp = socketIp.get(partnerId) || '';

    // Upload screenshot if provided
    let screenshotUrl = null;
    if (screenshot && useSupabase) {
      try {
        const base64Data = screenshot.replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        const filename = `report_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`;
        screenshotUrl = await db.uploadScreenshot(buffer, filename);
      } catch (e) {
        console.error('[screenshot] Upload failed:', e.message);
      }
    }

    const autoBanned = count >= REPORT_BAN_THRESHOLD;

    const reportEntry = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      timestamp: new Date().toISOString(),
      reporter: { name: reporterProfile.name, country: reporterProfile.country },
      reported: { name: reportedProfile.name, country: reportedProfile.country, ip: reportedIp, fingerprint: getShortFingerprint(reportedFp), fullFingerprint: reportedFp },
      reason,
      totalReportsOnUser: count,
      autoBanned,
      screenshotUrl,
    };

    await db.addReport(reportEntry);

    console.log(`[report] ${reportedProfile.name} reported by ${reporterProfile.name} (reason: ${reason}). Total: ${count}${screenshotUrl ? ' [with screenshot]' : ''}`);

    if (autoBanned && reportedFp) {
      await db.addBan({
        fullFingerprint: reportedFp,
        name: reportedProfile.name,
        country: reportedProfile.country,
        ip: reportedIp,
        reason: `Auto-banned: ${count} reports`,
      });

      const partnerSocket = io.sockets.sockets.get(partnerId);
      if (partnerSocket) {
        partnerSocket.emit('banned');
        partnerSocket.disconnect(true);
      }
    }

    disconnectPair(socket.id);
    tryMatch(socket);
  });

  socket.on('leave', () => {
    disconnectPair(socket.id);
    removeFromQueue(socket.id);
  });

  socket.on('disconnect', () => {
    disconnectPair(socket.id);
    removeFromQueue(socket.id);
    socketFingerprint.delete(socket.id);
    socketProfile.delete(socket.id);
    socketIp.delete(socket.id);
    socketEventCounts.delete(socket.id);
    broadcastOnlineCount();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
