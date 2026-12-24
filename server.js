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

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  message: { error: 'Too many admin attempts. Try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

const reportLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 10,
  message: { error: 'Too many reports. Please wait before reporting again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Skip rate limiting for authenticated admin requests
app.use('/api/', (req, res, next) => {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (key === (process.env.ADMIN_KEY || 'makefriendship-admin-2024')) {
    return next(); // admin bypasses API rate limit
  }
  apiLimiter(req, res, next);
});

app.disable('x-powered-by');
app.set('trust proxy', 1);

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['*'];

const io = new Server(server, {
  cors: {
    origin: ALLOWED_ORIGINS.includes('*') ? '*' : ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
  }
});

function sanitize(str) {
  if (typeof str !== 'string') return '';
  return str
    .replace(/[<>]/g, '')
    .replace(/javascript:/gi, '')
    .replace(/on\w+\s*=/gi, '')
    .trim()
    .slice(0, 500);
}

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ================================================================
// SUPABASE CONFIG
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
// LOCAL FALLBACK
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
  async addReport(entry) {
    if (useSupabase) {
      try {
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
        if (error) {
          console.error('[DB] addReport error:', error.message);
          return false;
        }
        console.log('[DB] Report saved to Supabase successfully');
        return true;
      } catch (e) {
        console.error('[DB] addReport exception:', e.message);
        return false;
      }
    } else {
      localData.reports.push(entry);
      saveLocalData();
      return true;
    }
  },

  async getReports(limit = 200) {
    if (useSupabase) {
      try {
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
          reported: { name: r.reported_name, country: r.reported_country, ip: r.reported_ip || '', fingerprint: (r.reported_fingerprint || '').slice(0, 12) + '...', fullFingerprint: r.reported_fingerprint },
          reason: r.reason,
          totalReportsOnUser: r.total_reports_on_user,
          autoBanned: r.auto_banned,
          screenshotUrl: r.screenshot_url,
        }));
      } catch (e) {
        console.error('[DB] getReports exception:', e.message);
        return [];
      }
    } else {
      return [...localData.reports].reverse().slice(0, limit);
    }
  },

  async getReportCount() {
    if (useSupabase) {
      try {
        const { count, error } = await supabase.from('reports').select('*', { count: 'exact', head: true });
        if (error) return 0;
        return count || 0;
      } catch (e) { return 0; }
    }
    return localData.reports.length;
  },

  async getReportCountForFingerprint(fingerprint) {
    if (useSupabase) {
      try {
        const { count, error } = await supabase
          .from('reports')
          .select('*', { count: 'exact', head: true })
          .eq('reported_fingerprint', fingerprint);
        if (error) return 0;
        return count || 0;
      } catch (e) { return 0; }
    }
    return localData.reports.filter(r => r.reported?.fullFingerprint === fingerprint).length;
  },

  async addBan(entry) {
    // ALWAYS add to in-memory set first (immediate effect)
    blockedFingerprints.add(entry.fullFingerprint);

    if (useSupabase) {
      try {
        const { error } = await supabase.from('banned_users').upsert({
          fingerprint: entry.fullFingerprint,
          name: entry.name || 'Unknown',
          country: entry.country || '',
          ip: entry.ip || '',
          reason: entry.reason,
        }, { onConflict: 'fingerprint' });
        if (error) {
          console.error('[DB] addBan error:', error.message);
          return false;
        }
        console.log('[DB] Ban saved to Supabase:', entry.name);
        return true;
      } catch (e) {
        console.error('[DB] addBan exception:', e.message);
        return false;
      }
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
      return true;
    }
  },

  async removeBan(fingerprint) {
    if (useSupabase) {
      try {
        const { error } = await supabase.from('banned_users').delete().eq('fingerprint', fingerprint);
        if (error) console.error('[DB] removeBan error:', error.message);
      } catch (e) {
        console.error('[DB] removeBan exception:', e.message);
      }
    } else {
      localData.bannedFingerprints = localData.bannedFingerprints.filter(f => f !== fingerprint);
      localData.bannedProfiles = (localData.bannedProfiles || []).filter(b => b.fullFingerprint !== fingerprint);
      saveLocalData();
    }
    blockedFingerprints.delete(fingerprint);
  },

  async getBanned() {
    if (useSupabase) {
      try {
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
      } catch (e) {
        console.error('[DB] getBanned exception:', e.message);
        return [];
      }
    }
    return localData.bannedProfiles || [];
  },

  async loadBannedFingerprints() {
    if (useSupabase) {
      try {
        const { data, error } = await supabase.from('banned_users').select('fingerprint');
        if (error) { console.error('[DB] loadBanned error:', error.message); return []; }
        return data.map(b => b.fingerprint);
      } catch (e) { return []; }
    }
    return localData.bannedFingerprints || [];
  },

  async uploadScreenshot(buffer, filename) {
    if (!useSupabase) return null;
    try {
      const { data, error } = await supabase.storage
        .from('screenshots')
        .upload(filename, buffer, { contentType: 'image/png', upsert: false });
      if (error) { console.error('[DB] uploadScreenshot error:', error.message); return null; }
      const { data: urlData } = supabase.storage.from('screenshots').getPublicUrl(filename);
      return urlData?.publicUrl || null;
    } catch (e) {
      console.error('[DB] uploadScreenshot exception:', e.message);
      return null;
    }
  },
};

// ================================================================
// IN-MEMORY STATE
// ================================================================
let waitingQueue = [];           // socket IDs of users waiting to match
const partners = new Map();      // socketId -> partnerId (bidirectional)
const blockedFingerprints = new Set(localData.bannedFingerprints || []);
const socketFingerprint = new Map();  // socketId -> full fingerprint hash
const socketProfile = new Map();      // socketId -> { name, country }
const socketIp = new Map();           // socketId -> raw IP string
const socketStatus = new Map();       // socketId -> 'idle' | 'searching' | 'busy'
const fingerprintToSocket = new Map(); // fingerprint -> socketId (enforce one device)
const reportCountByFingerprint = new Map(); // fingerprint -> cumulative report count

const REPORT_BAN_THRESHOLD = 3;

// Load banned fingerprints from Supabase on startup + test connectivity
(async () => {
  if (useSupabase) {
    // Test DB connectivity
    try {
      const { data, error } = await supabase.from('reports').select('id', { count: 'exact', head: true });
      if (error) {
        console.error('[DB] ⚠️  Supabase reports table error:', error.message);
        console.error('[DB] ⚠️  Make sure you ran supabase-setup.sql in Supabase SQL Editor!');
        console.error('[DB] ⚠️  RLS policies must be set for anon key access.');
      } else {
        console.log('[DB] ✅ Supabase reports table accessible');
      }
    } catch (e) {
      console.error('[DB] ⚠️  Cannot connect to Supabase:', e.message);
    }

    try {
      const { data, error } = await supabase.from('banned_users').select('id', { count: 'exact', head: true });
      if (error) {
        console.error('[DB] ⚠️  Supabase banned_users table error:', error.message);
      } else {
        console.log('[DB] ✅ Supabase banned_users table accessible');
      }
    } catch (e) {
      console.error('[DB] ⚠️  Cannot reach banned_users:', e.message);
    }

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

function disconnectPair(id, opts = {}) {
  const partnerId = partners.get(id);
  if (partnerId) {
    // Only notify partner if not silently disconnecting (e.g. ban/kick)
    if (!opts.silent) {
      io.to(partnerId).emit('partner-left');
    }
    partners.delete(partnerId);
    partners.delete(id);
    // Set partner back to idle (they can search again)
    socketStatus.set(partnerId, 'idle');
    // Only set initiator to idle if not being removed (kicked/banned)
    if (!opts.removing) {
      socketStatus.set(id, 'idle');
    }
  }
}

function cleanQueue() {
  // Remove stale entries: disconnected sockets, busy users, banned, kicked, duplicates
  const seen = new Set();
  waitingQueue = waitingQueue.filter(id => {
    if (seen.has(id)) return false;
    seen.add(id);
    const s = io.sockets.sockets.get(id);
    if (!s) return false; // disconnected
    if (partners.has(id)) return false; // already matched
    const status = socketStatus.get(id);
    if (status === 'busy' || status === 'banned' || status === 'kicked') return false;
    // Also check if fingerprint is banned
    const fp = socketFingerprint.get(id);
    if (fp && blockedFingerprints.has(fp)) return false;
    return true;
  });
}

function tryMatch(socket) {
  // Remove self from queue first
  removeFromQueue(socket.id);

  // GUARD: If banned or kicked, don't match
  const myStatus = socketStatus.get(socket.id);
  if (myStatus === 'banned' || myStatus === 'kicked') {
    console.log(`[match] ${socket.id} is ${myStatus}, skip matching`);
    return;
  }

  // GUARD: Check fingerprint ban
  const myFpCheck = socketFingerprint.get(socket.id);
  if (myFpCheck && blockedFingerprints.has(myFpCheck)) {
    console.log(`[match] ${socket.id} fingerprint is banned, skip matching`);
    socket.emit('banned');
    socket.disconnect(true);
    return;
  }

  // GUARD: If already has a partner, don't match again
  if (partners.has(socket.id)) {
    console.log(`[match] ${socket.id} already has partner, skip matching`);
    return;
  }

  // GUARD: If already busy, don't match
  if (myStatus === 'busy') {
    console.log(`[match] ${socket.id} is busy, skip matching`);
    return;
  }

  socketStatus.set(socket.id, 'searching');

  // Clean stale entries before matching
  cleanQueue();

  while (waitingQueue.length > 0) {
    const candidateId = waitingQueue.shift();
    if (candidateId === socket.id) continue;

    const candidateSocket = io.sockets.sockets.get(candidateId);
    if (!candidateSocket) continue;

    // GUARD: candidate already has a partner (race condition protection)
    if (partners.has(candidateId)) continue;

    // GUARD: candidate is busy
    if (socketStatus.get(candidateId) === 'busy') continue;

    // GUARD: candidate is same fingerprint as requester (same person)
    const myFp = socketFingerprint.get(socket.id);
    const theirFp = socketFingerprint.get(candidateId);
    if (myFp && theirFp && myFp === theirFp) continue;

    // === MATCH FOUND ===
    // Set both to busy BEFORE emitting (prevent race)
    socketStatus.set(socket.id, 'busy');
    socketStatus.set(candidateId, 'busy');

    partners.set(socket.id, candidateId);
    partners.set(candidateId, socket.id);

    // Remove both from queue (safety)
    removeFromQueue(socket.id);
    removeFromQueue(candidateId);

    const myProfile = socketProfile.get(socket.id) || { name: 'Stranger', country: '' };
    const theirProfile = socketProfile.get(candidateId) || { name: 'Stranger', country: '' };
    io.to(candidateId).emit('matched', { initiator: false, partner: myProfile });
    socket.emit('matched', { initiator: true, partner: theirProfile });
    console.log(`[match] Paired ${socket.id} <-> ${candidateId}`);
    return;
  }

  // No match found — add to queue (only if not already there)
  if (!waitingQueue.includes(socket.id)) {
    waitingQueue.push(socket.id);
  }
  socketStatus.set(socket.id, 'searching');
  socket.emit('waiting');
}

function broadcastOnlineCount() {
  io.emit('online-count', io.engine.clientsCount);
}

// ================================================================
// ADMIN API ROUTES
// ================================================================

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
  try {
    const onlineCount = io.engine.clientsCount || 0;
    const activeChats = Math.floor(partners.size / 2);
    const inQueue = waitingQueue.length;
    const totalReports = await db.getReportCount();
    const totalBanned = blockedFingerprints.size;
    res.json({ onlineCount, activeChats, inQueue, totalReports, totalBanned, dbMode: useSupabase ? 'supabase' : 'local' });
  } catch (e) {
    console.error('[admin] stats error:', e.message);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

// Online users list
app.get('/api/admin/online', requireAdmin, (req, res) => {
  try {
    const users = [];
    for (const [id, socket] of io.sockets.sockets) {
      const profile = socketProfile.get(id) || { name: 'Unknown', country: '' };
      const fp = socketFingerprint.get(id) || '';
      const ip = socketIp.get(id) || '';
      const partnerId = partners.get(id);
      const partnerProfile = partnerId ? (socketProfile.get(partnerId) || { name: 'Unknown', country: '' }) : null;
      const status = socketStatus.get(id) || 'idle';

      users.push({
        socketId: id,
        name: profile.name,
        country: profile.country,
        ip,
        fingerprint: getShortFingerprint(fp),
        fullFingerprint: fp,
        status: status,
        partner: partnerProfile ? partnerProfile.name : null,
        reports: reportCountByFingerprint.get(fp) || 0,
      });
    }
    res.json(users);
  } catch (e) {
    console.error('[admin] online error:', e.message);
    res.status(500).json({ error: 'Failed to load online users' });
  }
});

// All reports log
app.get('/api/admin/reports', requireAdmin, async (req, res) => {
  try {
    const reports = await db.getReports();
    res.json(reports);
  } catch (e) {
    console.error('[admin] reports error:', e.message);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

// Banned list
app.get('/api/admin/banned', requireAdmin, async (req, res) => {
  try {
    const banned = await db.getBanned();
    res.json(banned);
  } catch (e) {
    console.error('[admin] banned error:', e.message);
    res.status(500).json({ error: 'Failed to load banned users' });
  }
});

// Manual ban by fingerprint
app.post('/api/admin/ban', requireAdmin, async (req, res) => {
  try {
    const { fingerprint, reason, name, country, ip } = req.body;
    if (!fingerprint) return res.status(400).json({ error: 'fingerprint required' });

    // 1. Add to blocked set FIRST (immediate effect — prevents re-matching)
    blockedFingerprints.add(fingerprint);

    // 2. Persist to DB
    await db.addBan({
      fullFingerprint: fingerprint,
      name: name || 'Unknown',
      country: country || '',
      ip: ip || '',
      reason: reason || 'Manual ban by admin',
    });

    // 3. Force-disconnect all sockets with this fingerprint
    let kicked = false;
    for (const [id, fp] of socketFingerprint) {
      if (fp === fingerprint) {
        const s = io.sockets.sockets.get(id);
        if (s) {
          // Mark as removing so disconnectPair doesn't set them idle
          socketStatus.set(id, 'banned');
          disconnectPair(id, { removing: true });
          removeFromQueue(id);
          s.emit('banned');
          s.disconnect(true);
          kicked = true;
        }
      }
    }

    console.log(`[admin] Banned ${name || 'Unknown'} (${fingerprint.slice(0,12)}...) ${kicked ? 'and kicked' : ''}`);
    res.json({ success: true, message: `User banned${kicked ? ' and disconnected' : ''}.` });
  } catch (e) {
    console.error('[admin] ban error:', e.message);
    res.status(500).json({ error: 'Ban failed: ' + e.message });
  }
});

// Unban
app.post('/api/admin/unban', requireAdmin, async (req, res) => {
  try {
    const { fingerprint } = req.body;
    if (!fingerprint) return res.status(400).json({ error: 'fingerprint required' });
    await db.removeBan(fingerprint);
    console.log(`[admin] Unbanned ${fingerprint.slice(0,12)}...`);
    res.json({ success: true, message: 'User unbanned.' });
  } catch (e) {
    console.error('[admin] unban error:', e.message);
    res.status(500).json({ error: 'Unban failed: ' + e.message });
  }
});

// Kick user (by socketId or fingerprint)
app.post('/api/admin/kick', requireAdmin, (req, res) => {
  try {
    const { socketId, fingerprint } = req.body;

    // Support kick by fingerprint too (more reliable than socketId which changes)
    let targetIds = [];
    if (fingerprint) {
      for (const [id, fp] of socketFingerprint) {
        if (fp === fingerprint) targetIds.push(id);
      }
    } else if (socketId) {
      targetIds = [socketId];
    } else {
      return res.status(400).json({ error: 'socketId or fingerprint required' });
    }

    let kicked = 0;
    for (const id of targetIds) {
      const s = io.sockets.sockets.get(id);
      if (s) {
        socketStatus.set(id, 'kicked');
        disconnectPair(id, { removing: true });
        removeFromQueue(id);
        s.emit('kicked');
        s.disconnect(true);
        kicked++;
      }
    }

    if (kicked > 0) {
      console.log(`[admin] Kicked ${kicked} socket(s)`);
      res.json({ success: true, message: `Kicked ${kicked} user(s).` });
    } else {
      res.status(404).json({ error: 'Socket not found (user may have disconnected).' });
    }
  } catch (e) {
    console.error('[admin] kick error:', e.message);
    res.status(500).json({ error: 'Kick failed: ' + e.message });
  }
});

// DB health check endpoint
app.get('/api/admin/db-status', requireAdmin, async (req, res) => {
  if (!useSupabase) {
    return res.json({ mode: 'local', status: 'ok', message: 'Using local data.json fallback' });
  }
  try {
    const rResult = await supabase.from('reports').select('*', { count: 'exact', head: true });
    const bResult = await supabase.from('banned_users').select('*', { count: 'exact', head: true });
    const rErr = rResult.error;
    const bErr = bResult.error;
    if (rErr && rErr.message) {
      return res.json({ mode: 'supabase', status: 'error',
        reportsError: rErr.message,
        bannedError: bErr?.message || null,
        message: 'DB tables may not exist or RLS policies missing. Run supabase-setup.sql!' });
    }
    if (bErr && bErr.message) {
      return res.json({ mode: 'supabase', status: 'error',
        reportsError: null,
        bannedError: bErr.message,
        message: 'DB tables may not exist or RLS policies missing. Run supabase-setup.sql!' });
    }
    res.json({ mode: 'supabase', status: 'ok', reportCount: rResult.count ?? 0, banCount: bResult.count ?? 0 });
  } catch (e) {
    res.json({ mode: 'supabase', status: 'error', message: e.message });
  }
});

// Server state debug endpoint (admin only)
app.get('/api/admin/state', requireAdmin, (req, res) => {
  const state = {
    queueLength: waitingQueue.length,
    queueIds: waitingQueue,
    partnersCount: partners.size / 2,
    partners: Object.fromEntries(partners),
    blockedCount: blockedFingerprints.size,
    connectedSockets: io.engine.clientsCount,
    statuses: Object.fromEntries(socketStatus),
    fingerprints: Object.fromEntries(
      [...socketFingerprint].map(([id, fp]) => [id, fp.slice(0, 12) + '...'])
    ),
  };
  res.json(state);
});

// Screenshot upload endpoint
app.post('/api/admin/upload-screenshot', requireAdmin, async (req, res) => {
  const { image } = req.body;
  if (!image) return res.status(400).json({ error: 'image required' });
  if (!useSupabase) {
    return res.status(400).json({ error: 'Screenshot upload requires Supabase.' });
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

  // ---- CHECK IF BANNED ----
  if (blockedFingerprints.has(fp)) {
    socket.emit('banned');
    socket.disconnect(true);
    return;
  }

  // ---- ONE DEVICE PER SESSION ----
  // If this fingerprint already has an active socket, disconnect the OLD one
  const existingSocketId = fingerprintToSocket.get(fp);
  if (existingSocketId && existingSocketId !== socket.id) {
    const existingSocket = io.sockets.sockets.get(existingSocketId);
    if (existingSocket) {
      console.log(`[session] Duplicate session for IP ${rawIp}, disconnecting old socket ${existingSocketId}`);
      disconnectPair(existingSocketId);
      removeFromQueue(existingSocketId);
      existingSocket.emit('duplicate-session');
      existingSocket.disconnect(true);
    }
  }

  // Register this socket
  socketFingerprint.set(socket.id, fp);
  socketIp.set(socket.id, rawIp);
  socketStatus.set(socket.id, 'idle');
  fingerprintToSocket.set(fp, socket.id);
  broadcastOnlineCount();

  console.log(`[connect] ${socket.id} from ${rawIp} (fp: ${fp.slice(0,12)}...)`);

  // Rate limit all socket events
  socket.use((packet, next) => {
    if (!checkSocketRate(socket.id)) {
      console.log(`[SECURITY] Rate limited socket ${socket.id} (${rawIp})`);
      return next(new Error('Rate limited'));
    }
    next();
  });

  socket.on('set-profile', (data) => {
    // GUARD: Only allow setting profile once (before chatting)
    if (socketProfile.has(socket.id)) {
      console.log(`[profile] ${socket.id} tried to change profile, denied`);
      return;
    }
    if (data && typeof data.name === 'string' && typeof data.country === 'string') {
      const name = sanitize(data.name).slice(0, 24) || 'Stranger';
      const country = sanitize(data.country).slice(0, 4);
      if (name.length < 1) return; // must have a name
      socketProfile.set(socket.id, { name, country });
      console.log(`[profile] ${socket.id} set profile: ${name} (${country})`);
    }
  });

  socket.on('find-partner', () => {
    // Re-check ban status
    const fp2 = socketFingerprint.get(socket.id);
    if (blockedFingerprints.has(fp2)) {
      socket.emit('banned');
      socket.disconnect(true);
      return;
    }

    const status = socketStatus.get(socket.id);

    // GUARD: Don't match if kicked or banned status
    if (status === 'kicked' || status === 'banned') {
      console.log(`[match] ${socket.id} is ${status}, ignoring find-partner`);
      return;
    }

    // GUARD: Don't match if already has a partner
    if (partners.has(socket.id)) {
      console.log(`[match] ${socket.id} already has partner, ignoring find-partner`);
      return;
    }

    // GUARD: Don't match if already busy
    if (status === 'busy') {
      console.log(`[match] ${socket.id} is busy, ignoring find-partner`);
      return;
    }

    // GUARD: Must have a profile set (went through welcome screen)
    if (!socketProfile.has(socket.id)) {
      console.log(`[match] ${socket.id} has no profile, ignoring find-partner`);
      return;
    }

    tryMatch(socket);
  });

  socket.on('signal', (data) => {
    const partnerId = partners.get(socket.id);
    if (partnerId && data && typeof data === 'object') {
      // Only allow valid signal types
      if (['offer', 'answer', 'candidate'].includes(data.type)) {
        io.to(partnerId).emit('signal', data);
      }
    }
  });

  socket.on('chat-message', (text) => {
    // GUARD: Only send if actually in a chat
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;
    if (socketStatus.get(socket.id) !== 'busy') return;
    if (typeof text !== 'string') return;
    io.to(partnerId).emit('chat-message', sanitize(text).slice(0, 1000));
  });

  socket.on('skip', () => {
    // GUARD: Can only skip if has a partner, searching, or idle
    const status = socketStatus.get(socket.id);
    if (!partners.has(socket.id) && status !== 'searching' && status !== 'idle') {
      return;
    }
    disconnectPair(socket.id);
    removeFromQueue(socket.id);
    socketStatus.set(socket.id, 'idle');
    tryMatch(socket);
  });

  socket.on('report-partner', async (data) => {
    const partnerId = partners.get(socket.id);
    if (!partnerId) {
      console.log('[report] No partner to report');
      return;
    }

    // GUARD: Can't report yourself
    if (partnerId === socket.id) return;

    // GUARD: Must be in busy/chat state
    if (socketStatus.get(socket.id) !== 'busy') return;

    const reason = sanitize(typeof data === 'string' ? data : (data?.reason || 'other'));
    const screenshot = typeof data === 'object' ? data.screenshot : null;

    const reporterProfile = socketProfile.get(socket.id) || { name: 'Unknown', country: '' };
    const reportedProfile = socketProfile.get(partnerId) || { name: 'Unknown', country: '' };
    const reportedFp = socketFingerprint.get(partnerId) || '';
    const reportedIp = socketIp.get(partnerId) || '';

    // Get cumulative report count for this fingerprint
    const prevCount = reportCountByFingerprint.get(reportedFp) || 0;
    const newCount = prevCount + 1;
    reportCountByFingerprint.set(reportedFp, newCount);

    // Upload screenshot if provided
    let screenshotUrl = null;
    if (screenshot && useSupabase) {
      try {
        const base64Data = screenshot.replace(/^data:image\/\w+;base64,/, '');
        const buffer = Buffer.from(base64Data, 'base64');
        const filename = `report_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.png`;
        screenshotUrl = await db.uploadScreenshot(buffer, filename);
        console.log(`[report] Screenshot uploaded: ${screenshotUrl ? 'success' : 'failed'}`);
      } catch (e) {
        console.error('[screenshot] Upload failed:', e.message);
      }
    }

    const autoBanned = newCount >= REPORT_BAN_THRESHOLD;

    const reportEntry = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      timestamp: new Date().toISOString(),
      reporter: { name: reporterProfile.name, country: reporterProfile.country },
      reported: {
        name: reportedProfile.name,
        country: reportedProfile.country,
        ip: reportedIp,
        fingerprint: getShortFingerprint(reportedFp),
        fullFingerprint: reportedFp,
      },
      reason,
      totalReportsOnUser: newCount,
      autoBanned,
      screenshotUrl,
    };

    const saved = await db.addReport(reportEntry);
    console.log(`[report] ${reportedProfile.name} reported by ${reporterProfile.name} (reason: ${reason}). Total: ${newCount}. Saved: ${saved}${screenshotUrl ? ' [with screenshot]' : ''}`);

    // Notify reporter
    socket.emit('report-received', { totalReports: newCount, autoBanned });

    if (autoBanned && reportedFp) {
      // Block immediately
      blockedFingerprints.add(reportedFp);

      await db.addBan({
        fullFingerprint: reportedFp,
        name: reportedProfile.name,
        country: reportedProfile.country,
        ip: reportedIp,
        reason: `Auto-banned: ${newCount} reports`,
      });

      // Disconnect the banned user
      const partnerSocket = io.sockets.sockets.get(partnerId);
      if (partnerSocket) {
        socketStatus.set(partnerId, 'banned');
        // Break the pair silently — reporter will be handled below
        partners.delete(partnerId);
        partners.delete(socket.id);
        partnerSocket.emit('banned');
        partnerSocket.disconnect(true);
      } else {
        // Partner already gone, just clean up our side
        partners.delete(socket.id);
      }
    } else {
      // Not auto-banned — just break the pair normally
      disconnectPair(socket.id);
    }

    // Reporter goes back to searching
    socketStatus.set(socket.id, 'idle');
    tryMatch(socket);
  });

  socket.on('leave', () => {
    disconnectPair(socket.id);
    removeFromQueue(socket.id);
    socketStatus.set(socket.id, 'idle');
  });

  socket.on('disconnect', () => {
    console.log(`[disconnect] ${socket.id}`);
    disconnectPair(socket.id);
    removeFromQueue(socket.id);

    // Clean up fingerprint->socket mapping
    const myFp = socketFingerprint.get(socket.id);
    if (myFp && fingerprintToSocket.get(myFp) === socket.id) {
      fingerprintToSocket.delete(myFp);
    }

    socketFingerprint.delete(socket.id);
    socketProfile.delete(socket.id);
    socketIp.delete(socket.id);
    socketStatus.delete(socket.id);
    socketEventCounts.delete(socket.id);
    broadcastOnlineCount();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
// Trigger redeploy 2026-12-24T19:30:55Z
