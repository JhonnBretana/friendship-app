const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));

// ---- In-memory state ----
let waitingQueue = [];               // socket ids waiting for a partner
const partners = new Map();          // socket.id -> partner socket.id
const reportsBySocket = new Map();   // socket.id -> count of reports received
const blockedFingerprints = new Set(); // simple IP-based ban list (persists for server lifetime)
const socketFingerprint = new Map(); // socket.id -> fingerprint (hashed IP)
const socketProfile = new Map();     // socket.id -> { name, country }

const REPORT_BAN_THRESHOLD = 3; // auto-ban after this many distinct reports

function fingerprintFor(socket) {
  const ip = socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || 'unknown';
  return crypto.createHash('sha256').update(String(ip)).digest('hex');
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

  // find a waiting peer who isn't this socket and isn't banned
  while (waitingQueue.length > 0) {
    const candidateId = waitingQueue.shift();
    if (candidateId === socket.id) continue;
    const candidateSocket = io.sockets.sockets.get(candidateId);
    if (!candidateSocket) continue; // stale entry, skip

    // Pair them up
    partners.set(socket.id, candidateId);
    partners.set(candidateId, socket.id);

    const myProfile = socketProfile.get(socket.id) || { name: 'Stranger', country: '' };
    const theirProfile = socketProfile.get(candidateId) || { name: 'Stranger', country: '' };
    io.to(candidateId).emit('matched', { initiator: false, partner: myProfile });
    socket.emit('matched', { initiator: true, partner: theirProfile });
    return;
  }

  // no one available, queue up
  waitingQueue.push(socket.id);
  socket.emit('waiting');
}

function broadcastOnlineCount() {
  io.emit('online-count', io.engine.clientsCount);
}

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

  // Relay WebRTC signaling data to the matched partner only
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

  // Safety: report current partner. After enough distinct reports,
  // the reported user's connection fingerprint gets banned.
  socket.on('report-partner', (reason) => {
    const partnerId = partners.get(socket.id);
    if (!partnerId) return;

    const count = (reportsBySocket.get(partnerId) || 0) + 1;
    reportsBySocket.set(partnerId, count);
    console.log(`[report] ${partnerId} reported (reason: ${String(reason).slice(0, 200)}). Total reports: ${count}`);

    if (count >= REPORT_BAN_THRESHOLD) {
      const partnerFp = socketFingerprint.get(partnerId);
      if (partnerFp) blockedFingerprints.add(partnerFp);
      const partnerSocket = io.sockets.sockets.get(partnerId);
      if (partnerSocket) {
        partnerSocket.emit('banned');
        partnerSocket.disconnect(true);
      }
    }

    // Reporter immediately disconnects from the reported partner and requeues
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
