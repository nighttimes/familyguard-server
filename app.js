// FamilyGuard Private - Web Dashboard Client Logic

let ws = null;
let peerConnection = null;
let localStream = null;
let remoteStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let sessionTimerInterval = null;
let sessionSeconds = 0;
let currentSessionType = null;
let isAudioMuted = false;
let isParentMicMuted = false;
let isRecordingConsented = false;
let pairingToken = null;
let rttPingInterval = null;

// DOM Elements
const networkPill = document.getElementById('networkPill');
const androidPill = document.getElementById('androidPill');
const sessionPill = document.getElementById('sessionPill');
const remoteVideo = document.getElementById('remoteVideo');
const videoPlaceholder = document.getElementById('videoPlaceholder');
const placeholderIcon = document.getElementById('placeholderIcon');
const placeholderTitle = document.getElementById('placeholderTitle');
const placeholderSubtitle = document.getElementById('placeholderSubtitle');
const liveDot = document.getElementById('liveDot');
const sessionStatusText = document.getElementById('sessionStatusText');
const sessionTimer = document.getElementById('sessionTimer');
const fullscreenBtn = document.getElementById('fullscreenBtn');
const requestControls = document.getElementById('requestControls');
const activeControls = document.getElementById('activeControls');
const requestVideoBtn = document.getElementById('requestVideoBtn');
const requestAudioBtn = document.getElementById('requestAudioBtn');
const cameraSwitchBtn = document.getElementById('cameraSwitchBtn');
const toggleMicBtn = document.getElementById('toggleMicBtn');
const toggleAudioBtn = document.getElementById('toggleAudioBtn');
const requestRecordingBtn = document.getElementById('requestRecordingBtn');
const endSessionBtn = document.getElementById('endSessionBtn');
const recordingSection = document.getElementById('recordingSection');
const recordingBadge = document.getElementById('recordingBadge');
const stopRecordingBtn = document.getElementById('stopRecordingBtn');
const downloadRecordingLink = document.getElementById('downloadRecordingLink');
const discardRecordingBtn = document.getElementById('discardRecordingBtn');

const diagPeerState = document.getElementById('diagPeerState');
const diagIceState = document.getElementById('diagIceState');
const diagBattery = document.getElementById('diagBattery');
const diagWifi = document.getElementById('diagWifi');
const hudResolution = document.getElementById('hudResolution');
const hudBitrate = document.getElementById('hudBitrate');
const hudRtt = document.getElementById('hudRtt');

const pairingPinDisplay = document.getElementById('pairingPinDisplay');
const regeneratePinBtn = document.getElementById('regeneratePinBtn');
const pairingStatusMsg = document.getElementById('pairingStatusMsg');
const localIpList = document.getElementById('localIpList');
const activityLog = document.getElementById('activityLog');
const logCountBadge = document.getElementById('logCountBadge');

// WebRTC Configuration (STUN for global NAT traversal + host candidates for LAN)
const rtcConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun.relay.metered.ca:80' }
  ]
};

// Log entry helper
function addLogEntry(source, message, category = 'system') {
  const time = new Date().toLocaleTimeString();
  const entry = document.createElement('div');
  entry.className = `log-entry log-${category}`;
  entry.innerHTML = `
    <span class="log-time">${time}</span>
    <span class="log-msg"><strong>[${source}]</strong> ${message}</span>
  `;
  activityLog.insertBefore(entry, activityLog.firstChild);
  
  const count = activityLog.children.length;
  logCountBadge.textContent = `${count} events`;
}

// Fetch initial server status and local IPs
async function initServerStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    
    pairingPinDisplay.textContent = data.pairingCode || '------';
    
    // Display local IPs
    if (data.localIps && data.localIps.length > 0) {
      localIpList.innerHTML = data.localIps
        .map(entry => `<li><strong>${entry.interface}:</strong> ${entry.ip}:${data.port}</li>`)
        .join('');
      networkPill.textContent = `LAN: ${data.localIps[0].ip}:${data.port}`;
      networkPill.className = 'badge badge-success';
    } else {
      localIpList.innerHTML = `<li>localhost:${data.port}</li>`;
      networkPill.textContent = `Localhost:${data.port}`;
    }

    if (data.connectedDevices.android > 0) {
      setAndroidOnline(true);
    } else {
      setAndroidOnline(false);
    }
  } catch (err) {
    console.error('Failed to load server status:', err);
    networkPill.textContent = 'Server Unreachable';
    networkPill.className = 'badge badge-danger';
  }
}

// Setup WebSocket Connection
function connectWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws`;

  addLogEntry('WS', `Connecting to signaling server at ${wsUrl}...`, 'system');
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    addLogEntry('WS', 'Signaling channel established', 'system');
    // Register as dashboard
    ws.send(JSON.stringify({
      type: 'register',
      payload: {
        role: 'dashboard'
      }
    }));

    startHeartbeat();
  };

  ws.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      handleSignalingMessage(msg);
    } catch (e) {
      console.error('Failed to parse WS message:', e);
    }
  };

  ws.onclose = () => {
    addLogEntry('WS', 'Signaling connection closed. Reconnecting in 3s...', 'security');
    setAndroidOnline(false);
    stopHeartbeat();
    setTimeout(connectWebSocket, 3000);
  };

  ws.onerror = (err) => {
    console.error('WebSocket error:', err);
  };
}

function startHeartbeat() {
  stopHeartbeat();
  rttPingInterval = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
    }
  }, 3000);
}

function stopHeartbeat() {
  if (rttPingInterval) {
    clearInterval(rttPingInterval);
    rttPingInterval = null;
  }
}

// Handle messages from signaling server
async function handleSignalingMessage(msg) {
  const { type, payload } = msg;

  switch (type) {
    case 'pong': {
      const rtt = Date.now() - msg.clientTimestamp;
      hudRtt.textContent = rtt;
      break;
    }

    case 'register-result': {
      if (msg.success) {
        pairingToken = msg.token;
        addLogEntry('Auth', 'Dashboard authenticated successfully', 'system');
        if (msg.androidOnline) {
          setAndroidOnline(true);
        }
      } else {
        addLogEntry('Auth', `Authentication rejected: ${msg.message}`, 'security');
      }
      break;
    }

    case 'peer-status': {
      if (msg.role === 'android') {
        const isOnline = (msg.status === 'online');
        setAndroidOnline(isOnline);
      }
      break;
    }

    case 'device-status': {
      if (payload) {
        if (payload.battery !== undefined) {
          diagBattery.textContent = `${payload.battery}% ${payload.isCharging ? '⚡' : ''}`;
        }
        if (payload.wifi) {
          diagWifi.textContent = `${payload.wifi.ssid || 'Wi-Fi'} (${payload.wifi.rssi || '-'} dBm)`;
        }
      }
      break;
    }

    case 'session-response': {
      const { accepted, reason, sessionType } = payload || {};
      if (accepted) {
        addLogEntry('Session', `Android user accepted ${sessionType} session request!`, 'session');
        placeholderTitle.textContent = 'Connecting Live Feed...';
        placeholderSubtitle.textContent = 'Authorization granted! Establishing encrypted direct Wi-Fi stream...';
        placeholderIcon.textContent = '🔄';
        await startWebRtcSession(sessionType, false); // Dashboard will create offer
      } else {
        addLogEntry('Session', `Android user rejected session request. Reason: ${reason || 'User declined'}`, 'security');
        alert(`Session Request Rejected: ${reason || 'Android device user declined the request.'}`);
        resetSessionUI();
      }
      break;
    }

    case 'webrtc-offer': {
      addLogEntry('WebRTC', 'Received remote WebRTC Offer', 'session');
      await handleRemoteOffer(payload);
      break;
    }

    case 'webrtc-answer': {
      addLogEntry('WebRTC', 'Received remote WebRTC Answer', 'session');
      if (peerConnection) {
        await peerConnection.setRemoteDescription(new RTCSessionDescription(payload));
      }
      break;
    }

    case 'ice-candidate': {
      if (peerConnection && payload) {
        try {
          await peerConnection.addIceCandidate(new RTCIceCandidate(payload));
        } catch (e) {
          console.warn('Error adding ICE candidate:', e);
        }
      }
      break;
    }

    case 'recording-consent-response': {
      const { consented } = payload || {};
      if (consented) {
        isRecordingConsented = true;
        addLogEntry('Privacy', 'Android user GRANTED recording consent', 'privacy');
        startLocalRecording();
      } else {
        isRecordingConsented = false;
        addLogEntry('Privacy', 'Android user DENIED recording consent', 'security');
        alert('Recording Denied: Android user declined permission to record this session.');
      }
      break;
    }

    case 'session-ended': {
      addLogEntry('Session', `Session terminated by ${payload?.endedBy || 'peer'}. (${payload?.reason || 'Normal exit'})`, 'session');
      endSessionLocally(false);
      break;
    }

    case 'permission-revoked': {
      addLogEntry('Security', `Android permission revoked: ${payload?.permission || 'Camera/Mic'}`, 'security');
      alert(`Safety Alert: Android user or OS revoked ${payload?.permission || 'media'} permission. Session terminated.`);
      endSessionLocally(false);
      break;
    }

    case 'audit-log': {
      if (msg.entry) {
        addLogEntry(msg.entry.source, `${msg.entry.event} ${JSON.stringify(msg.entry.details)}`, 'system');
      }
      break;
    }

    default:
      console.log('Unhandled signaling message:', msg);
  }
}

function setAndroidOnline(online) {
  if (online) {
    androidPill.textContent = 'Android Online';
    androidPill.className = 'badge badge-success';
    pairingStatusMsg.textContent = 'Android device connected and ready.';
    requestVideoBtn.disabled = false;
    requestAudioBtn.disabled = false;
    addLogEntry('Device', 'Android phone connected to signaling server', 'session');
  } else {
    androidPill.textContent = 'Android Offline';
    androidPill.className = 'badge badge-danger';
    pairingStatusMsg.textContent = 'Waiting for Android device connection...';
    requestVideoBtn.disabled = true;
    requestAudioBtn.disabled = true;
    if (peerConnection) {
      endSessionLocally(false);
    }
  }
}

// Request session from Android
function requestSession(sessionType) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    alert('Signaling server is not connected.');
    return;
  }
  currentSessionType = sessionType;
  addLogEntry('Session', `Requesting ${sessionType} session from Android user...`, 'session');
  
  placeholderTitle.textContent = 'Requesting Session...';
  placeholderSubtitle.textContent = 'Awaiting explicit authorization prompt on Android device...';
  placeholderIcon.textContent = '⏳';
  requestVideoBtn.disabled = true;
  requestAudioBtn.disabled = true;

  ws.send(JSON.stringify({
    type: 'session-request',
    payload: { sessionType }
  }));
}

// Initialize WebRTC PeerConnection
async function startWebRtcSession(sessionType, isIncomingOffer) {
  currentSessionType = sessionType;
  remoteStream = new MediaStream();
  remoteVideo.srcObject = remoteStream;

  peerConnection = new RTCPeerConnection(rtcConfig);

  // Monitor connection states
  peerConnection.onconnectionstatechange = () => {
    diagPeerState.textContent = peerConnection.connectionState;
    if (peerConnection.connectionState === 'connected') {
      onSessionConnected();
    } else if (['disconnected', 'failed', 'closed'].includes(peerConnection.connectionState)) {
      diagPeerState.textContent = peerConnection.connectionState;
    }
  };

  peerConnection.oniceconnectionstatechange = () => {
    diagIceState.textContent = peerConnection.iceConnectionState;
  };

  // ICE Candidates -> Send to Android over WebSocket
  peerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      ws.send(JSON.stringify({
        type: 'ice-candidate',
        payload: event.candidate
      }));
    }
  };

  // Handle incoming media tracks from Android
  peerConnection.ontrack = (event) => {
    addLogEntry('WebRTC', `Received track: ${event.track.kind}`, 'session');
    remoteStream.addTrack(event.track);
    if (event.track.kind === 'video') {
      videoPlaceholder.classList.add('hidden');
      remoteVideo.classList.remove('hidden');
    }
    onSessionConnected();
  };

  // Add transceivers for two-way audio and incoming video
  peerConnection.addTransceiver('audio', { direction: 'sendrecv' });
  if (sessionType === 'video') {
    peerConnection.addTransceiver('video', { direction: 'recvonly' });
  }

  // Acquire local microphone for 2-way audio if available
  try {
    const stream = await navigator.mediaDevices?.getUserMedia({ audio: true, video: false });
    if (stream) {
      localStream = stream;
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack && peerConnection && peerConnection.signalingState !== 'closed') {
        const senders = peerConnection.getSenders();
        const audioSender = senders.find(s => s.track === null || s.track?.kind === 'audio');
        if (audioSender) {
          audioSender.replaceTrack(audioTrack);
        } else {
          peerConnection.addTrack(audioTrack, stream);
        }
        addLogEntry('Media', 'Parent microphone acquired for two-way voice', 'session');
      }
    }
  } catch (err) {
    console.warn('Microphone access note:', err);
    addLogEntry('Media', 'Proceeding without parent microphone (Listen only)', 'warning');
  }

  // Create offer if dashboard initiates
  if (!isIncomingOffer) {
    const offer = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offer);
    
    ws.send(JSON.stringify({
      type: 'webrtc-offer',
      payload: offer
    }));
  }
}

async function handleRemoteOffer(offer) {
  await startWebRtcSession('video', true);
  await peerConnection.setRemoteDescription(new RTCSessionDescription(offer));
  const answer = await peerConnection.createAnswer();
  await peerConnection.setLocalDescription(answer);

  ws.send(JSON.stringify({
    type: 'webrtc-answer',
    payload: answer
  }));
}

function onSessionConnected() {
  addLogEntry('Session', 'WebRTC media channel active and streaming!', 'session');
  
  sessionPill.textContent = (currentSessionType === 'video') ? 'Live Video Active' : 'Live Audio Active';
  sessionPill.className = 'badge badge-success';
  liveDot.classList.add('active');
  sessionStatusText.textContent = (currentSessionType === 'video') ? 'Live Video Streaming' : 'Live Voice Streaming';

  requestControls.classList.add('hidden');
  activeControls.classList.remove('hidden');

  if (currentSessionType === 'audio') {
    videoPlaceholder.classList.remove('hidden');
    placeholderIcon.textContent = '🎙️';
    placeholderTitle.textContent = 'Live Audio Session Active';
    placeholderSubtitle.textContent = 'Two-way voice communication in progress.';
  } else {
    videoPlaceholder.classList.add('hidden');
  }

  // Start Session Timer
  sessionSeconds = 0;
  clearInterval(sessionTimerInterval);
  sessionTimerInterval = setInterval(() => {
    sessionSeconds++;
    const mins = String(Math.floor(sessionSeconds / 60)).padStart(2, '0');
    const secs = String(sessionSeconds % 60).padStart(2, '0');
    sessionTimer.textContent = `${mins}:${secs}`;
    
    updateVideoHud();
  }, 1000);
}

function updateVideoHud() {
  if (remoteVideo.videoWidth && remoteVideo.videoHeight) {
    hudResolution.textContent = `${remoteVideo.videoWidth}x${remoteVideo.videoHeight}`;
  } else {
    hudResolution.textContent = (currentSessionType === 'audio') ? 'Audio Only' : '--';
  }

  if (peerConnection) {
    peerConnection.getStats().then(stats => {
      stats.forEach(report => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          const bitrate = Math.round((report.bytesReceived * 8) / (sessionSeconds * 1000));
          if (!isNaN(bitrate)) hudBitrate.textContent = bitrate;
        }
      });
    });
  }
}

// Controls
cameraSwitchBtn.addEventListener('click', () => {
  addLogEntry('Control', 'Requested front/rear camera switch', 'session');
  ws.send(JSON.stringify({
    type: 'camera-switch',
    payload: { toggle: true }
  }));
});

toggleMicBtn.addEventListener('click', () => {
  if (localStream) {
    isParentMicMuted = !isParentMicMuted;
    localStream.getAudioTracks().forEach(track => {
      track.enabled = !isParentMicMuted;
    });
    toggleMicBtn.textContent = isParentMicMuted ? '🎙️ Unmute Parent Mic' : '🎙️ Mute Parent Mic';
    addLogEntry('Control', isParentMicMuted ? 'Parent microphone muted' : 'Parent microphone unmuted', 'session');
  }
});

toggleAudioBtn.addEventListener('click', () => {
  isAudioMuted = !isAudioMuted;
  remoteVideo.muted = isAudioMuted;
  toggleAudioBtn.textContent = isAudioMuted ? '🔊 Unmute Child Audio' : '🔊 Mute Child Audio';
});

fullscreenBtn.addEventListener('click', () => {
  const container = document.getElementById('videoViewport');
  if (!document.fullscreenElement) {
    container.requestFullscreen().catch(err => alert(err.message));
  } else {
    document.exitFullscreen();
  }
});

// Recording with Explicit Consent
requestRecordingBtn.addEventListener('click', () => {
  if (isRecordingConsented) {
    startLocalRecording();
  } else {
    addLogEntry('Privacy', 'Requesting explicit recording consent from Android user...', 'privacy');
    ws.send(JSON.stringify({
      type: 'recording-consent-request',
      payload: {}
    }));
  }
});

function startLocalRecording() {
  if (!remoteStream) {
    alert('No active remote media stream to record.');
    return;
  }

  try {
    recordedChunks = [];
    const options = { mimeType: 'video/webm;codecs=vp8,opus' };
    mediaRecorder = new MediaRecorder(remoteStream, MediaRecorder.isTypeSupported(options.mimeType) ? options : undefined);

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) recordedChunks.push(e.data);
    };

    mediaRecorder.onstop = () => {
      const blob = new Blob(recordedChunks, { type: 'video/webm' });
      const url = URL.createObjectURL(blob);
      downloadRecordingLink.href = url;
      downloadRecordingLink.classList.remove('hidden');
      discardRecordingBtn.classList.remove('hidden');
      stopRecordingBtn.classList.add('hidden');
      addLogEntry('Privacy', 'Recording finished. File ready for local download.', 'privacy');
    };

    mediaRecorder.start(1000); // 1-second chunks
    recordingBadge.classList.remove('hidden');
    recordingSection.classList.remove('hidden');
    stopRecordingBtn.classList.remove('hidden');
    downloadRecordingLink.classList.add('hidden');
    discardRecordingBtn.classList.add('hidden');
    addLogEntry('Privacy', 'Local recording started under explicit consent', 'privacy');
  } catch (err) {
    console.error('Failed to start MediaRecorder:', err);
    alert(`Recording failed: ${err.message}`);
  }
}

stopRecordingBtn.addEventListener('click', () => {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
    recordingBadge.classList.add('hidden');
  }
});

discardRecordingBtn.addEventListener('click', () => {
  recordedChunks = [];
  downloadRecordingLink.classList.add('hidden');
  discardRecordingBtn.classList.add('hidden');
  recordingSection.classList.add('hidden');
  addLogEntry('Privacy', 'Recorded media file discarded and wiped from memory.', 'privacy');
});

// Session Termination
endSessionBtn.addEventListener('click', () => {
  endSessionLocally(true);
});

function endSessionLocally(notifyPeer) {
  if (notifyPeer && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'session-end',
      payload: { reason: 'Ended by parent dashboard' }
    }));
  }

  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  }

  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }

  if (localStream) {
    localStream.getTracks().forEach(t => t.stop());
    localStream = null;
  }

  if (remoteStream) {
    remoteStream.getTracks().forEach(t => t.stop());
    remoteStream = null;
  }

  remoteVideo.srcObject = null;
  clearInterval(sessionTimerInterval);
  sessionSeconds = 0;
  sessionTimer.textContent = '00:00';
  isRecordingConsented = false;

  resetSessionUI();
}

function resetSessionUI() {
  sessionPill.textContent = 'No Active Session';
  sessionPill.className = 'badge badge-neutral';
  liveDot.classList.remove('active');
  sessionStatusText.textContent = 'Live Feed';
  recordingBadge.classList.add('hidden');

  videoPlaceholder.classList.remove('hidden');
  placeholderIcon.textContent = '📹';
  placeholderTitle.textContent = 'No Active Session';
  placeholderSubtitle.textContent = 'Pair your Android device and click "Request Live Video" or "Request Audio-Only".';

  requestControls.classList.remove('hidden');
  activeControls.classList.add('hidden');

  requestVideoBtn.disabled = !androidPill.classList.contains('badge-success');
  requestAudioBtn.disabled = !androidPill.classList.contains('badge-success');

  diagPeerState.textContent = 'Closed';
  diagIceState.textContent = 'Disconnected';
  hudResolution.textContent = '--';
  hudBitrate.textContent = '--';
}

// Regenerate PIN button
regeneratePinBtn.addEventListener('click', async () => {
  try {
    const res = await fetch('/api/pair/generate', { method: 'POST' });
    const data = await res.json();
    if (data.pairingCode) {
      pairingPinDisplay.textContent = data.pairingCode;
      addLogEntry('Auth', `New pairing PIN generated: ${data.pairingCode}`, 'system');
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'register',
          payload: { role: 'dashboard', code: data.pairingCode }
        }));
      }
    }
  } catch (e) {
    alert('Failed to generate new PIN: ' + e.message);
  }
});

// Event Listeners for Session Requests
requestVideoBtn.addEventListener('click', () => requestSession('video'));
requestAudioBtn.addEventListener('click', () => requestSession('audio'));

// Start-up sequence
window.addEventListener('DOMContentLoaded', async () => {
  await initServerStatus();
  connectWebSocket();
});
