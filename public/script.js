const socket = io();

const localVideo = document.getElementById('localVideo');
const remoteVideo = document.getElementById('remoteVideo');
const statusEl = document.getElementById('status');
const startBtn = document.getElementById('startBtn');
const skipBtn = document.getElementById('skipBtn');
const reportBtn = document.getElementById('reportBtn');
const stopBtn = document.getElementById('stopBtn');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const chatLog = document.getElementById('chatLog');
const reportDialog = document.getElementById('reportDialog');
const confirmReport = document.getElementById('confirmReport');
const reportReason = document.getElementById('reportReason');
const onlineNum = document.getElementById('onlineNum');
const localPlaceholder = document.getElementById('localPlaceholder');
const remotePlaceholder = document.getElementById('remotePlaceholder');
const localWrap = document.getElementById('localWrap');
const remoteWrap = document.getElementById('remoteWrap');

let localStream = null;
let pc = null;
let inCall = false;

const ICE_SERVERS = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

function log(text, cls = 'sys') {
  const div = document.createElement('div');
  div.className = cls;
  div.textContent = text;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function setStatus(text) {
  statusEl.textContent = text;
}

function setInCallUI(active) {
  inCall = active;
  skipBtn.disabled = !active;
  reportBtn.disabled = !active;
  chatInput.disabled = !active;
  sendBtn.disabled = !active;

  if (active) {
    remotePlaceholder.classList.add('hidden');
    remoteWrap.classList.add('connected');
  } else {
    remotePlaceholder.classList.remove('hidden');
    remoteWrap.classList.remove('connected');
  }
}

async function getLocalMedia() {
  if (localStream) return localStream;
  localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
  localVideo.srcObject = localStream;
  localPlaceholder.classList.add('hidden');
  localWrap.classList.add('connected');
  return localStream;
}

function createPeerConnection() {
  const connection = new RTCPeerConnection(ICE_SERVERS);

  localStream.getTracks().forEach((track) => connection.addTrack(track, localStream));

  connection.ontrack = (event) => {
    remoteVideo.srcObject = event.streams[0];
  };

  connection.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit('signal', { type: 'candidate', candidate: event.candidate });
    }
  };

  connection.onconnectionstatechange = () => {
    if (['disconnected', 'failed', 'closed'].includes(connection.connectionState)) {
      remoteVideo.srcObject = null;
    }
  };

  return connection;
}

async function startAsInitiator() {
  pc = createPeerConnection();
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit('signal', { type: 'offer', sdp: offer });
}

function startAsReceiver() {
  pc = createPeerConnection();
}

// Online count
socket.on('online-count', (count) => {
  onlineNum.textContent = count;
});

socket.on('waiting', () => {
  setStatus('Waiting for a stranger...');
});

socket.on('matched', async ({ initiator }) => {
  setStatus('Connected to a stranger');
  log('You are now chatting with a stranger.', 'sys');
  setInCallUI(true);
  if (initiator) {
    await startAsInitiator();
  } else {
    startAsReceiver();
  }
});

socket.on('signal', async (data) => {
  if (!pc) return;
  if (data.type === 'offer') {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    socket.emit('signal', { type: 'answer', sdp: answer });
  } else if (data.type === 'answer') {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
  } else if (data.type === 'candidate') {
    try {
      await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch (err) {
      console.error('ICE candidate error', err);
    }
  }
});

socket.on('partner-left', () => {
  log('The stranger disconnected.', 'sys');
  cleanupPeer();
  setStatus('Partner left. Finding a new match...');
  socket.emit('find-partner');
});

socket.on('banned', () => {
  setStatus('You have been removed from this service due to multiple reports.');
  log('You have been banned due to repeated reports from other users.', 'sys');
  cleanupPeer();
  setInCallUI(false);
  startBtn.disabled = true;
});

function cleanupPeer() {
  if (pc) {
    pc.close();
    pc = null;
  }
  remoteVideo.srcObject = null;
  setInCallUI(false);
}

startBtn.addEventListener('click', async () => {
  try {
    await getLocalMedia();
  } catch (err) {
    alert('Camera/microphone access is required to use this app.');
    return;
  }
  startBtn.disabled = true;
  stopBtn.disabled = false;
  setStatus('Looking for a match...');
  socket.emit('find-partner');
});

skipBtn.addEventListener('click', () => {
  cleanupPeer();
  setStatus('Skipping...');
  chatLog.innerHTML = '';
  socket.emit('skip');
});

stopBtn.addEventListener('click', () => {
  socket.emit('leave');
  cleanupPeer();
  startBtn.disabled = false;
  stopBtn.disabled = true;
  setStatus('Idle');
  chatLog.innerHTML = '';
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
    localVideo.srcObject = null;
    localPlaceholder.classList.remove('hidden');
    localWrap.classList.remove('connected');
  }
});

reportBtn.addEventListener('click', () => {
  reportDialog.showModal();
});

reportDialog.addEventListener('close', () => {
  if (reportDialog.returnValue === 'confirm') {
    socket.emit('report-partner', reportReason.value);
    log('Report submitted. Finding a new match...', 'sys');
    cleanupPeer();
    chatLog.innerHTML = '';
  }
});

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  socket.emit('chat-message', text);
  log(`You: ${text}`, 'me');
  chatInput.value = '';
});

socket.on('chat-message', (text) => {
  log(`Stranger: ${text}`, 'them');
});
