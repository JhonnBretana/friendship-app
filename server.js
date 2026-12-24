const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---- Persistent data file ----
const DATA_FILE = path.join(__dirname, 'data.json');

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    }
  } catch (e) {
    console.error('Failed to load data.json, starting fresh:', e.message);
  }
  return { reports: [], bannedFingerprints: [], bannedProfiles: [] };
}

function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(persistentData, null, 2));
  } catch (e) {
    console.error('Failed to save data.json:', e.message);
  }
}

const persistentData = loadData();

// ---- In-memory state ----
let waitingQueue = [];
const partners = new Map();
const reportsBySocket = new Map();
const blockedFingerprints = new Set(persistentData.bannedFingerprints || []);
const socketFingerprint = new Map();
const socketProfile = new Map();

const REPORT_BAN_THRESHOLD = 3;

// ---- Admin auth ----
const ADMIN_KEY = process.env.ADMIN_KEY || 'makefriendship-admin-2024';

function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.key;
  if (key !== ADMIN_KEY) {
    return res.status(401).json({ error: 'Unauthorized. Provide ?key= or x-admin-key header.' });
  }
  next();
}

// ---- Helper ----
function fingerprintFor(socket) {
  const ip = socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || 'unknown';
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
app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const onlineCount = io.engine.clientsCount || 0;
  const activeChats = Math.floor(partners.size / 2);
  const inQueue = waitingQueue.length;
  const totalReports = persistentData.reports.length;
  const totalBanned = blockedFingerprints.size;

  res.json({ onlineCount, activeChats, inQueue, totalReports, totalBanned });
});

// Online users list
app.get('/api/admin/online', requireAdmin, (req, res) => {
  const users = [];
  for (const [id, socket] of io.sockets.sockets) {
    const profile = socketProfile.get(id) || { name: 'Unknown', country: '' };
    const fp = socketFingerprint.get(id) || '';
    const partnerId = partners.get(id);
    const partnerProfile = partnerId ? (socketProfile.get(partnerId) || { name: 'Unknown', country: '' }) : null;

    users.push({
      socketId: id,
      name: profile.name,
      country: profile.country,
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
app.get('/api/admin/reports', requireAdmin, (req, res) => {
  const reports = [...persistentData.reports].reverse().slice(0, 200);
  res.json(reports);
});

// Banned list
app.get('/api/admin/banned', requireAdmin, (req, res) => {
  res.json(persistentData.bannedProfiles || []);
});

// Manual ban by fingerprint
app.post('/api/admin/ban', requireAdmin, (req, res) => {
  const { fingerprint, reason, name, country } = req.body;
  if (!fingerprint) return res.status(400).json({ error: 'fingerprint required' });

  blockedFingerprints.add(fingerprint);

  if (!persistentData.bannedFingerprints.includes(fingerprint)) {
    persistentData.bannedFingerprints.push(fingerprint);
  }
  persistentData.bannedProfiles = persistentData.bannedProfiles || [];
  persistentData.bannedProfiles.push({
    fingerprint: getShortFingerprint(fingerprint),
    fullFingerprint: fingerprint,
    name: name || 'Unknown',
    country: country || '',
    reason: reason || 'Manual ban by admin',
    bannedAt: new Date().toISOString(),
  });
  saveData();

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
app.post('/api/admin/unban', requireAdmin, (req, res) => {
  const { fingerprint } = req.body;
  if (!fingerprint) return res.status(400).json({ error: 'fingerprint required' });

  blockedFingerprints.delete(fingerprint);
  persistentData.bannedFingerprints = persistentData.bannedFingerprints.filter(f => f !== fingerprint);
  persistentData.bannedProfiles = (persistentData.bannedProfiles || []).filter(b => b.fullFingerprint !== fingerprint);
  saveData();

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

// ================================================================
// SOCKET.IO
// ================================================================

io.on('connection', (socket) => {
  const fp = fingerprintFor(socket);
  socketFingerprint.set(socket.id, fp);
  broadcastOnlineCount();

  if (blockedFingerprints.has(fp)) {
    socket.emit('banned');
    socket.disconnect(true);
    return;
  }

  socket.on('set-profile', (data) => {
    if (data && typeof data.name === 'string' && typeof data.country === 'string') {
      socketProfile.set(socket.id, {
        name: data.name.slice(0, 24) || 'Stranger',
        country: data.country.slice(0, 4),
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
      io.to(partnerId).emit('chat-message', text.slice(0, 1000));
    }
  });

  socket.on('skip', () => {
    disconnectPair(socket.id);
    tryMatch(socket);
  });

  socket.on('report-partner', (reason) => {
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;

    const count = (reportsBySocket.get(partnerId) || 0) + 1;
    reportsBySocket.set(partnerId, count);

    const reporterProfile = socketProfile.get(socket.id) || { name: 'Unknown', country: '' };
    const reportedProfile = socketProfile.get(partnerId) || { name: 'Unknown', country: '' };
    const reportedFp = socketFingerprint.get(partnerId) || '';

    // Save report to persistent log
    const reportEntry = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      timestamp: new Date().toISOString(),
      reporter: { name: reporterProfile.name, country: reporterProfile.country },
      reported: { name: reportedProfile.name, country: reportedProfile.country, fingerprint: getShortFingerprint(reportedFp), fullFingerprint: reportedFp },
      reason: String(reason).slice(0, 200),
      totalReportsOnUser: count,
      autoBanned: count >= REPORT_BAN_THRESHOLD,
    };
    persistentData.reports.push(reportEntry);

    console.log(`[report] ${reportedProfile.name} reported by ${reporterProfile.name} (reason: ${reportEntry.reason}). Total: ${count}`);

    if (count >= REPORT_BAN_THRESHOLD) {
      if (reportedFp) {
        blockedFingerprints.add(reportedFp);
        if (!persistentData.bannedFingerprints.includes(reportedFp)) {
          persistentData.bannedFingerprints.push(reportedFp);
        }
        persistentData.bannedProfiles = persistentData.bannedProfiles || [];
        persistentData.bannedProfiles.push({
          fingerprint: getShortFingerprint(reportedFp),
          fullFingerprint: reportedFp,
          name: reportedProfile.name,
          country: reportedProfile.country,
          reason: `Auto-banned: ${count} reports`,
          bannedAt: new Date().toISOString(),
        });
      }
      const partnerSocket = io.sockets.sockets.get(partnerId);
      if (partnerSocket) {
        partnerSocket.emit('banned');
        partnerSocket.disconnect(true);
      }
    }

    saveData();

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
    broadcastOnlineCount();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));
