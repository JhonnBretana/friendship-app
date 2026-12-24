// === ONE TAB ONLY — block multiple tabs in same browser ===
const TAB_ID = Date.now() + '-' + Math.random().toString(36).slice(2);
let isTabBlocked = false;

function blockThisTab() {
  if (isTabBlocked) return;
  isTabBlocked = true;
  document.body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:center;height:100vh;background:#0a0a12;color:#f0f0f8;font-family:Inter,system-ui,sans-serif;text-align:center;padding:20px">
      <div>
        <h1 style="font-size:28px;margin-bottom:12px">Session Active Elsewhere</h1>
        <p style="color:#8888aa;font-size:16px">MakeFriendship is already open in another tab.<br>Please close this tab and use the other one.</p>
        <button onclick="location.reload()" style="margin-top:20px;padding:10px 24px;border:1px solid rgba(255,255,255,0.2);border-radius:8px;background:rgba(255,255,255,0.05);color:#f0f0f8;font-size:14px;cursor:pointer">Retry</button>
      </div>
    </div>`;
  try {
    if (typeof socket !== 'undefined' && socket.connected) {
      socket.io.opts.reconnection = false;
      socket.disconnect();
    }
  } catch(e) {}
}

// Check if another tab is already active (with heartbeat staleness check)
(function checkExistingTab() {
  const existingTab = localStorage.getItem('mf-tab-id');
  const existingTime = parseInt(localStorage.getItem('mf-tab-time') || '0');
  const isStale = (Date.now() - existingTime) > 8000; // 8s = tab crashed/closed
  if (existingTab && !isStale) {
    blockThisTab();
  }
})();

// Claim this tab
localStorage.setItem('mf-tab-id', TAB_ID);
localStorage.setItem('mf-tab-time', Date.now().toString());

// Heartbeat: keep claim fresh + detect if another tab stole ownership
const _tabHeartbeat = setInterval(() => {
  if (isTabBlocked) { clearInterval(_tabHeartbeat); return; }
  const current = localStorage.getItem('mf-tab-id');
  if (current !== TAB_ID) {
    blockThisTab();
    clearInterval(_tabHeartbeat);
    return;
  }
  localStorage.setItem('mf-tab-time', Date.now().toString());
}, 2000);

// Listen for other tabs stealing ownership
window.addEventListener('storage', (e) => {
  if (e.key === 'mf-tab-id' && e.newValue && e.newValue !== TAB_ID) {
    blockThisTab();
  }
});

// Cleanup on tab close
window.addEventListener('beforeunload', () => {
  if (localStorage.getItem('mf-tab-id') === TAB_ID) {
    localStorage.removeItem('mf-tab-id');
    localStorage.removeItem('mf-tab-time');
  }
});

// Stop everything if blocked
if (isTabBlocked) {
  throw new Error('blocked');
}

const socket = io({ reconnection: true, reconnectionAttempts: 3, reconnectionDelay: 2000 });

// Country code -> flag + name map
const COUNTRIES = {
  AF:'Afghanistan',AL:'Albania',DZ:'Algeria',AR:'Argentina',AU:'Australia',AT:'Austria',
  BD:'Bangladesh',BE:'Belgium',BR:'Brazil',KH:'Cambodia',CA:'Canada',CL:'Chile',
  CN:'China',CO:'Colombia',HR:'Croatia',CZ:'Czech Republic',DK:'Denmark',EG:'Egypt',
  FI:'Finland',FR:'France',DE:'Germany',GH:'Ghana',GR:'Greece',HK:'Hong Kong',
  HU:'Hungary',IN:'India',ID:'Indonesia',IR:'Iran',IQ:'Iraq',IE:'Ireland',IL:'Israel',
  IT:'Italy',JP:'Japan',JO:'Jordan',KE:'Kenya',KR:'South Korea',KW:'Kuwait',
  MY:'Malaysia',MX:'Mexico',MA:'Morocco',MM:'Myanmar',NP:'Nepal',NL:'Netherlands',
  NZ:'New Zealand',NG:'Nigeria',NO:'Norway',PK:'Pakistan',PE:'Peru',PH:'Philippines',
  PL:'Poland',PT:'Portugal',QA:'Qatar',RO:'Romania',RU:'Russia',SA:'Saudi Arabia',
  SG:'Singapore',ZA:'South Africa',ES:'Spain',LK:'Sri Lanka',SE:'Sweden',CH:'Switzerland',
  TW:'Taiwan',TH:'Thailand',TR:'Turkey',UA:'Ukraine',AE:'UAE',GB:'UK',US:'USA',VN:'Vietnam'
};

function countryFlag(code) {
  if (!code) return '';
  return String.fromCodePoint(...[...code.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65));
}

// DOM
const localVideo = document.getElementById('localVideo');
const remoteVideo = document.getElementById('remoteVideo');
const statusEl = document.getElementById('status');
const statusText = document.getElementById('statusText');
const startBtn = document.getElementById('startBtn');
const skipBtn = document.getElementById('skipBtn');
const reportBtn = document.getElementById('reportBtn');
const stopBtn = document.getElementById('stopBtn');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const chatLog = document.getElementById('chatLog');
const chatBadge = document.getElementById('chatBadge');
const reportDialog = document.getElementById('reportDialog');
const confirmReport = document.getElementById('confirmReport');
const reportReason = document.getElementById('reportReason');
const onlineNum = document.getElementById('onlineNum');
const localPlaceholder = document.getElementById('localPlaceholder');
const remotePlaceholder = document.getElementById('remotePlaceholder');
const localWrap = document.getElementById('localWrap');
const remoteWrap = document.getElementById('remoteWrap');
const localLabel = document.getElementById('localLabel');
const remoteLabel = document.getElementById('remoteLabel');

// Welcome screen
const welcomeOverlay = document.getElementById('welcomeOverlay');
const enterBtn = document.getElementById('enterBtn');
const userNameInput = document.getElementById('userName');
const userCountrySelect = document.getElementById('userCountry');

let localStream = null;
let pc = null;
let inCall = false;
let msgCount = 0;
let myName = '';
let myCountry = '';

const ICE_SERVERS = {
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
};

// === WELCOME FORM LOGIC ===
function checkForm() {
  const nameOk = userNameInput.value.trim().length >= 1;
  const countryOk = userCountrySelect.value !== '';
  enterBtn.disabled = !(nameOk && countryOk);
}
userNameInput.addEventListener('input', checkForm);
userCountrySelect.addEventListener('change', checkForm);

enterBtn.addEventListener('click', () => {
  myName = userNameInput.value.trim().slice(0, 24);
  myCountry = userCountrySelect.value;
  socket.emit('set-profile', { name: myName, country: myCountry });
  localLabel.textContent = myName;
  welcomeOverlay.classList.add('hidden');
});

// === UTILS ===
function log(text, cls = 'sys') {
  const div = document.createElement('div');
  div.className = cls;
  div.textContent = text;
  chatLog.appendChild(div);
  chatLog.scrollTop = chatLog.scrollHeight;
}

function setStatus(text, state = '') {
  statusText.textContent = text;
  statusEl.className = state;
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
    remoteLabel.textContent = 'Stranger';
  }
}

function resetMsgCount() {
  msgCount = 0;
  chatBadge.textContent = '0';
  chatBadge.classList.remove('show');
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
  setStatus('Searching for someone...', 'searching');
});

socket.on('matched', async ({ initiator, partner }) => {
  setStatus('Connected', 'active');

  // Show partner info
  const pName = partner?.name || 'Stranger';
  const pCountry = partner?.country || '';
  const flag = countryFlag(pCountry);
  const countryName = COUNTRIES[pCountry] || '';
  const labelText = countryName ? `${pName} ${flag} ${countryName}` : pName;
  remoteLabel.textContent = labelText;

  log(`Connected with ${pName}${countryName ? ' from ' + countryName : ''}.`, 'sys');
  setInCallUI(true);
  resetMsgCount();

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
  chatLog.innerHTML = '';
  resetMsgCount();
  // Auto-search for a new partner
  setStatus('Finding someone new...', 'searching');
  // Small delay to prevent race conditions with server-side cleanup
  setTimeout(() => {
    if (socket.connected && localStream) {
      socket.emit('find-partner');
    }
  }, 500);
});

socket.on('banned', () => {
  socket.io.opts.reconnection = false; // stop auto-reconnect
  setStatus('Removed from service', '');
  log('You have been banned due to repeated reports from other users.', 'sys');
  cleanupPeer();
  setInCallUI(false);
  startBtn.disabled = true;
});

socket.on('kicked', () => {
  socket.io.opts.reconnection = false; // stop auto-reconnect
  setStatus('Disconnected by admin', '');
  log('You have been disconnected by an administrator.', 'sys');
  cleanupPeer();
  setInCallUI(false);
  startBtn.disabled = true; // can't start again after kick
  stopBtn.disabled = true;
});

socket.on('duplicate-session', () => {
  socket.io.opts.reconnection = false; // stop auto-reconnect
  setStatus('Session opened elsewhere', '');
  log('Your account was opened in another tab or device. This session has been closed.', 'sys');
  cleanupPeer();
  setInCallUI(false);
  startBtn.disabled = true;
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
    localVideo.srcObject = null;
  }
});

socket.on('report-received', (data) => {
  log('Report submitted successfully. Finding a new match...', 'sys');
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
  setStatus('Looking for a match...', 'searching');
  socket.emit('find-partner');
});

skipBtn.addEventListener('click', () => {
  cleanupPeer();
  setStatus('Skipping...', 'searching');
  chatLog.innerHTML = '';
  resetMsgCount();
  socket.emit('skip');
});

stopBtn.addEventListener('click', () => {
  socket.emit('leave');
  cleanupPeer();
  startBtn.disabled = false;
  stopBtn.disabled = true;
  setStatus('Ready to connect', '');
  chatLog.innerHTML = '';
  resetMsgCount();
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
    localVideo.srcObject = null;
    localPlaceholder.classList.remove('hidden');
    localWrap.classList.remove('connected');
  }
});

function captureVideoScreenshot() {
  try {
    const video = remoteVideo;
    if (!video || !video.videoWidth) return null;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0);
    return canvas.toDataURL('image/png', 0.7);
  } catch (e) {
    console.error('Screenshot capture failed:', e);
    return null;
  }
}

reportBtn.addEventListener('click', () => {
  // Capture screenshot BEFORE opening dialog (while video is still active)
  window._reportScreenshot = captureVideoScreenshot();
  reportDialog.showModal();
});

reportDialog.addEventListener('close', () => {
  if (reportDialog.returnValue === 'confirm') {
    const reportData = {
      reason: reportReason.value,
      screenshot: window._reportScreenshot || null,
    };
    socket.emit('report-partner', reportData);
    log('Report submitted with evidence. Finding a new match...', 'sys');
    cleanupPeer();
    chatLog.innerHTML = '';
    resetMsgCount();
  }
  window._reportScreenshot = null;
});

chatForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  socket.emit('chat-message', text);
  log(`${myName}: ${text}`, 'me');
  chatInput.value = '';
});

socket.on('chat-message', (text) => {
  log(`Stranger: ${text}`, 'them');
  msgCount++;
  chatBadge.textContent = msgCount;
  chatBadge.classList.add('show');
});
