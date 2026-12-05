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
let activeConnectionTest = null;
let sessionRequestTimeout = null;
let currentSessionId = null;
let selectedDeviceId = '';
let knownAndroidDevices = [];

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
const testWakeBtn = document.getElementById('testWakeBtn');
const requestVideoBtn = document.getElementById('requestVideoBtn');
const requestAudioBtn = document.getElementById('requestAudioBtn');
const deviceSelect = document.getElementById('deviceSelect');
const testBannerIcon = document.getElementById('testBannerIcon');
const testBannerTitle = document.getElementById('testBannerTitle');
const testBannerRtt = document.getElementById('testBannerRtt');
const stepServer = document.getElementById('stepServer');
const stepMobileWake = document.getElementById('stepMobileWake');
const stepMediaReady = document.getElementById('stepMediaReady');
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
    
    // Display server address / local IPs
    const isCloud = !['localhost', '127.0.0.1'].includes(window.location.hostname) &&
                    !/^\d+\.\d+\.\d+\.\d+$/.test(window.location.hostname);
    if (isCloud) {
      localIpList.innerHTML = `<li><strong>Cloud:</strong> ${window.location.origin}</li>`;
      networkPill.textContent = `Cloud: ${window.location.hostname}`;
      networkPill.className = 'badge badge-success';
    } else if (data.localIps && data.localIps.length > 0) {
      localIpList.innerHTML = data.localIps
        .map(entry => `<li><strong>${entry.interface}:</strong> ${entry.ip}:${data.port}</li>`)
        .join('');
      networkPill.textContent = `LAN: ${data.localIps[0].ip}:${data.port}`;
      networkPill.className = 'badge badge-success';
    } else {
      localIpList.innerHTML = `<li>localhost:${data.port}</li>`;
      networkPill.textContent = `Localhost:${data.port}`;
    }

    if (data.lastAndroidTelemetry) {
      applyTelemetryToUi(data.lastAndroidTelemetry, null);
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
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws`;

  addLogEntry('WS', `Connecting to signaling server at ${wsUrl}...`, 'system');
  const socket = new WebSocket(wsUrl);
  ws = socket;

  socket.onopen = () => {
    if (socket !== ws) return;
    addLogEntry('WS', 'Signaling channel established', 'system');
    // Register as dashboard
    socket.send(JSON.stringify({
      type: 'register',
      payload: {
        role: 'dashboard'
      }
    }));

    startHeartbeat();
  };

  socket.onmessage = (event) => {
    if (socket !== ws) return;
    try {
      const msg = JSON.parse(event.data);
      handleSignalingMessage(msg);
    } catch (e) {
      console.error('Failed to parse WS message:', e);
    }
  };

  socket.onclose = () => {
    if (socket !== ws) return;
    ws = null;
    addLogEntry('WS', 'Signaling connection closed. Reconnecting in 3s...', 'security');
    setAndroidOnline(false);
    stopHeartbeat();
    setTimeout(connectWebSocket, 3000);
  };

  socket.onerror = (err) => {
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
        if (Array.isArray(msg.androidDevices)) {
          updateAndroidDevicesList(msg.androidDevices);
        }
        setAndroidOnline(Boolean(msg.androidOnline));
      } else {
        addLogEntry('Auth', `Authentication rejected: ${msg.message}`, 'security');
      }
      break;
    }

    case 'peer-status': {
      if (msg.role === 'android') {
        if (Array.isArray(msg.androidDevices)) {
          updateAndroidDevicesList(msg.androidDevices);
        }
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
        if (payload.network || payload.wifi) {
          diagWifi.textContent = payload.network || `${payload.wifi.ssid || 'Wi-Fi'} (${payload.wifi.rssi || '-'} dBm)`;
        }
      }
      break;
    }

    case 'session-response': {
      clearSessionRequestTimeout();
      const { sessionId, accepted, reason, sessionType } = payload || {};
      if (accepted) {
        currentSessionId = sessionId || currentSessionId;
        addLogEntry('Session', `Android device accepted ${sessionType} session (${currentSessionId?.slice(0, 8) || 'live'})`, 'session');
        placeholderTitle.textContent = 'Connecting Live Feed...';
        placeholderSubtitle.textContent = 'Authorization granted! Establishing encrypted stream...';
        placeholderIcon.textContent = '🔄';
        await startWebRtcSession(sessionType, false); // Dashboard will create offer
      } else {
        currentSessionId = null;
        addLogEntry('Session', `Android user rejected session request. Reason: ${reason || 'User declined'}`, 'security');
        alert(`Session Request Rejected: ${reason || 'Android device user declined the request.'}`);
        resetSessionUI();
      }
      break;
    }

    case 'session-error': {
      clearSessionRequestTimeout();
      const errMsg = msg.message || 'Android device could not start session.';
      addLogEntry('Session', `Session error: ${errMsg}`, 'security');
      placeholderIcon.textContent = '⚠️';
      placeholderTitle.textContent = 'Device Not Responding';
      placeholderSubtitle.textContent = `${errMsg} Click "Test & Wake Mobile" to wake it from sleep.`;
      requestVideoBtn.disabled = false;
      requestAudioBtn.disabled = false;
      if (testWakeBtn) testWakeBtn.disabled = false;
      break;
    }

    case 'connection-test-result': {
      const resPayload = payload || {};
      if (Array.isArray(resPayload.androidDevices)) {
        updateAndroidDevicesList(resPayload.androidDevices);
      }
      if (activeConnectionTest && (!resPayload.testId || resPayload.testId === activeConnectionTest.testId)) {
        const resolver = activeConnectionTest.resolve;
        activeConnectionTest = null;
        resolver(resPayload);
      } else if (resPayload.success) {
        applyTelemetryToUi(resPayload.telemetry, resPayload.roundTripMs);
      }
      break;
    }

    case 'webrtc-offer': {
      addLogEntry('WebRTC', 'Received remote WebRTC Offer', 'session');
      await handleRemoteOffer(payload);
      break;
    }

    case 'webrtc-answer': {
      if (!peerConnection) break;
      if (peerConnection.signalingState !== 'have-local-offer') {
        console.warn('Ignoring duplicate/out-of-state WebRTC answer; signalingState =', peerConnection.signalingState);
        break;
      }
      addLogEntry('WebRTC', 'Received remote WebRTC Answer', 'session');
      await peerConnection.setRemoteDescription(new RTCSessionDescription({ type: payload.type || 'answer', sdp: payload.sdp }));
      break;
    }

    case 'ice-candidate': {
      if (peerConnection && payload) {
        try {
          await peerConnection.addIceCandidate(new RTCIceCandidate({
            candidate: payload.candidate,
            sdpMid: payload.sdpMid,
            sdpMLineIndex: payload.sdpMLineIndex
          }));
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

function setTestStep(el, state, text) {
  if (!el) return;
  el.className = `test-step ${state || ''}`.trim();
  el.textContent = text;
}

function applyTelemetryToUi(telemetry, roundTripMs) {
  if (!telemetry) return;
  if (telemetry.battery !== undefined) {
    diagBattery.textContent = `${telemetry.battery}% ${telemetry.isCharging ? '⚡' : ''}`;
  }
  if (telemetry.network || telemetry.wifiSsid) {
    diagWifi.textContent = telemetry.network || telemetry.wifiSsid || '--';
  }
  if (telemetry.hasCameraPermission !== undefined && telemetry.hasMicPermission !== undefined) {
    const camOk = telemetry.hasCameraPermission ? '✓' : '✗';
    const micOk = telemetry.hasMicPermission ? '✓' : '✗';
    const overlayOk = telemetry.hasOverlayPermission !== false ? '✓' : '✗';
    setTestStep(
      stepMediaReady,
      (telemetry.hasCameraPermission && telemetry.hasMicPermission) ? 'ok' : 'fail',
      `3. Media: Cam ${camOk} | Mic ${micOk} | Bg ${overlayOk}`
    );
  }
  if (roundTripMs !== null && roundTripMs !== undefined && testBannerRtt) {
    testBannerRtt.textContent = `${roundTripMs} ms`;
    testBannerRtt.className = 'badge badge-success';
  }
}

function clearSessionRequestTimeout() {
  if (sessionRequestTimeout) {
    clearTimeout(sessionRequestTimeout);
    sessionRequestTimeout = null;
  }
}

function updateAndroidDevicesList(devices) {
  knownAndroidDevices = Array.isArray(devices) ? devices : [];
  if (!deviceSelect) return;

  const prevValue = selectedDeviceId || deviceSelect.value;
  deviceSelect.innerHTML = '';

  if (knownAndroidDevices.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No Phone Online';
    deviceSelect.appendChild(opt);
    selectedDeviceId = '';
    return;
  }

  knownAndroidDevices.forEach((dev) => {
    const opt = document.createElement('option');
    opt.value = dev.deviceId;
    const netTag = dev.telemetry?.network ? ` • ${dev.telemetry.network}` : '';
    opt.textContent = `${dev.deviceName || 'Android Phone'}${netTag}`;
    deviceSelect.appendChild(opt);
  });

  const stillExists = knownAndroidDevices.some(d => d.deviceId === prevValue);
  selectedDeviceId = stillExists ? prevValue : knownAndroidDevices[knownAndroidDevices.length - 1].deviceId;
  deviceSelect.value = selectedDeviceId;
}

if (deviceSelect) {
  deviceSelect.addEventListener('change', () => {
    selectedDeviceId = deviceSelect.value;
  });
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
    pairingStatusMsg.textContent = 'Phone asleep or offline — click "Test & Wake Mobile" or request a stream to wake.';
    // Keep buttons clickable when WS is open so clicking triggers Connection Test & Wake first
    const wsOpen = ws && ws.readyState === WebSocket.OPEN;
    requestVideoBtn.disabled = !wsOpen;
    requestAudioBtn.disabled = !wsOpen;
    if (peerConnection) {
      endSessionLocally(false);
    }
  }
}

function sendConnectionTestProbe(timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      resolve({ success: false, androidOnline: false, reason: 'Dashboard WebSocket not connected' });
      return;
    }

    const testId = (crypto.randomUUID ? crypto.randomUUID() : `test-${Date.now()}-${Math.random()}`);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (activeConnectionTest && activeConnectionTest.testId === testId) {
        activeConnectionTest = null;
      }
      resolve({ success: false, timedOut: true, reason: 'Wake probe timed out' });
    }, timeoutMs);

    activeConnectionTest = {
      testId,
      resolve: (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(payload);
      }
    };

    ws.send(JSON.stringify({
      type: 'connection-test',
      payload: {
        testId,
        wakeUp: true,
        targetDeviceId: selectedDeviceId || null
      }
    }));
  });
}

async function ensureServerAndWsReady() {
  setTestStep(stepServer, 'running', '1. Server: Checking...');
  const res = await fetch('/api/status', { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await res.json();
  setTestStep(stepServer, 'ok', '1. Server: Awake ✓');

  if (!ws || ws.readyState !== WebSocket.OPEN) {
    connectWebSocket();
    await new Promise((resolve, reject) => {
      const start = Date.now();
      const poll = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() - start > 8000) {
          clearInterval(poll);
          reject(new Error('WebSocket did not open in time'));
        }
      }, 150);
    });
  }
}

async function runConnectionTestAndWake({ autoStartType = null } = {}) {
  if (testWakeBtn) testWakeBtn.disabled = true;
  requestVideoBtn.disabled = true;
  requestAudioBtn.disabled = true;

  testBannerIcon.textContent = '🔍';
  testBannerTitle.textContent = autoStartType
    ? `Testing & Waking Mobile before ${autoStartType} stream...`
    : 'Running Mobile Connection & Wake Test...';
  testBannerRtt.textContent = 'Testing...';
  testBannerRtt.className = 'badge badge-warning';
  setTestStep(stepMobileWake, 'running', '2. Mobile Wake: Sending probe...');
  setTestStep(stepMediaReady, '', '3. Camera/Mic: Checking...');

  if (autoStartType) {
    placeholderIcon.textContent = '📡';
    placeholderTitle.textContent = 'Testing Mobile Connection...';
    placeholderSubtitle.textContent = 'Waking phone app from sleep mode and verifying live channel...';
  }

  addLogEntry('ConnectionTest', 'Starting server & mobile wake-up probe...', 'system');

  try {
    await ensureServerAndWsReady();
  } catch (err) {
    testBannerIcon.textContent = '❌';
    testBannerTitle.textContent = 'Cloud Server Unreachable / Waking Up';
    testBannerRtt.textContent = 'Failed';
    testBannerRtt.className = 'badge badge-danger';
    setTestStep(stepServer, 'fail', '1. Server: Error');
    setTestStep(stepMobileWake, 'fail', '2. Mobile Wake: Skipped');
    addLogEntry('ConnectionTest', `Server check failed: ${err.message}`, 'security');
    if (testWakeBtn) testWakeBtn.disabled = false;
    requestVideoBtn.disabled = false;
    requestAudioBtn.disabled = false;
    if (autoStartType) resetSessionUI();
    return false;
  }

  // Up to 3 wake probes (handles phone reconnecting after server cold start or Doze sleep)
  let lastResult = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    setTestStep(stepMobileWake, 'running', `2. Mobile Wake: Probe ${attempt}/3...`);
    if (autoStartType) {
      placeholderSubtitle.textContent = `Sending wake signal to phone (attempt ${attempt}/3)...`;
    }

    lastResult = await sendConnectionTestProbe(5500);
    if (lastResult && lastResult.success) {
      setAndroidOnline(true);
      applyTelemetryToUi(lastResult.telemetry, lastResult.roundTripMs);
      testBannerIcon.textContent = '✅';
      testBannerTitle.textContent = 'Mobile Awake, Active & Verified Ready!';
      setTestStep(stepMobileWake, 'ok', `2. Mobile Wake: Active (${lastResult.roundTripMs ?? 0}ms) ✓`);
      addLogEntry(
        'ConnectionTest',
        `Mobile awake & verified in ${lastResult.roundTripMs ?? 0}ms (Attempt ${attempt})`,
        'session'
      );

      if (testWakeBtn) testWakeBtn.disabled = false;
      if (autoStartType) {
        sendSessionRequest(autoStartType);
      } else {
        requestVideoBtn.disabled = false;
        requestAudioBtn.disabled = false;
      }
      return true;
    }

    if (attempt < 3) {
      addLogEntry('ConnectionTest', `Attempt ${attempt} did not answer yet (${lastResult?.reason || 'sleeping'}), waiting for wake/reconnect...`, 'system');
      await new Promise(r => setTimeout(r, 2500));
    }
  }

  testBannerIcon.textContent = '⚠️';
  testBannerTitle.textContent = 'Mobile Did Not Answer Wake Probe';
  testBannerRtt.textContent = 'Offline';
  testBannerRtt.className = 'badge badge-danger';
  setTestStep(stepMobileWake, 'fail', '2. Mobile Wake: Offline / Asleep ✗');
  setTestStep(stepMediaReady, 'fail', '3. Camera/Mic: Unverified');
  addLogEntry('ConnectionTest', `Connection test failed after 3 attempts: ${lastResult?.reason || 'Offline'}`, 'security');

  if (testWakeBtn) testWakeBtn.disabled = false;
  requestVideoBtn.disabled = false;
  requestAudioBtn.disabled = false;

  if (autoStartType) {
    placeholderIcon.textContent = '😴';
    placeholderTitle.textContent = 'Mobile Asleep / Offline';
    placeholderSubtitle.textContent = 'Phone did not respond to wake probes. Ensure mobile internet is on, then click "Test & Wake Mobile".';
  }
  return false;
}

// Request session from Android (runs pre-flight Connection Test & Wake first!)
function requestSession(sessionType) {
  runConnectionTestAndWake({ autoStartType: sessionType });
}

function sendSessionRequest(sessionType) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    alert('Signaling server is not connected.');
    resetSessionUI();
    return;
  }
  currentSessionType = sessionType;
  addLogEntry('Session', `Requesting ${sessionType} session from awakened Android device...`, 'session');

  placeholderTitle.textContent = 'Starting Live Stream...';
  placeholderSubtitle.textContent = 'Connection verified! Initializing camera/microphone on phone...';
  placeholderIcon.textContent = '⏳';
  requestVideoBtn.disabled = true;
  requestAudioBtn.disabled = true;

  clearSessionRequestTimeout();
  sessionRequestTimeout = setTimeout(() => {
    addLogEntry('Session', 'Timed out waiting for Android stream start. Resetting controls.', 'security');
    placeholderIcon.textContent = '⚠️';
    placeholderTitle.textContent = 'Stream Start Timed Out';
    placeholderSubtitle.textContent = 'Phone took too long to open camera/mic. Click "Test & Wake Mobile" and try again.';
    requestVideoBtn.disabled = false;
    requestAudioBtn.disabled = false;
    if (testWakeBtn) testWakeBtn.disabled = false;
  }, 15000);

  ws.send(JSON.stringify({
    type: 'session-request',
    payload: {
      sessionType,
      targetDeviceId: selectedDeviceId || null
    }
  }));
}

// Initialize WebRTC PeerConnection
async function startWebRtcSession(sessionType, isIncomingOffer) {
  if (peerConnection) {
    try { peerConnection.close(); } catch (e) {}
    peerConnection = null;
  }
  currentSessionType = sessionType;
  remoteStream = new MediaStream();
  remoteVideo.srcObject = remoteStream;
  remoteVideo.muted = isAudioMuted;

  peerConnection = new RTCPeerConnection(rtcConfig);
  const activePc = peerConnection;

  // Monitor connection states
  activePc.onconnectionstatechange = () => {
    if (activePc !== peerConnection) return;
    diagPeerState.textContent = activePc.connectionState;
    if (activePc.connectionState === 'connected') {
      onSessionConnected();
    } else if (['disconnected', 'failed', 'closed'].includes(activePc.connectionState)) {
      diagPeerState.textContent = activePc.connectionState;
    }
  };

  activePc.oniceconnectionstatechange = () => {
    if (activePc !== peerConnection) return;
    diagIceState.textContent = activePc.iceConnectionState;
  };

  // ICE Candidates -> Send to Android over WebSocket
  activePc.onicecandidate = (event) => {
    if (activePc !== peerConnection) return;
    if (event.candidate) {
      const c = event.candidate.toJSON ? event.candidate.toJSON() : {
        candidate: event.candidate.candidate,
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex
      };
      ws.send(JSON.stringify({
        type: 'ice-candidate',
        payload: { ...c, sessionId: currentSessionId }
      }));
    }
  };

  // Handle incoming media tracks from Android
  activePc.ontrack = (event) => {
    if (activePc !== peerConnection) return;
    addLogEntry('WebRTC', `Received track: ${event.track.kind}`, 'session');
    remoteStream.addTrack(event.track);
    if (event.track.kind === 'video') {
      videoPlaceholder.classList.add('hidden');
      remoteVideo.classList.remove('hidden');
    }
    remoteVideo.play().catch(() => {
      // Browser autoplay with sound blocked until user gesture -> start muted cleanly so video plays!
      remoteVideo.muted = true;
      isAudioMuted = true;
      if (toggleAudioBtn) toggleAudioBtn.textContent = '🔊 Unmute Child Audio';
      remoteVideo.play().catch(() => {});
    });
    onSessionConnected();
  };

  // Add transceivers for two-way audio and incoming video
  activePc.addTransceiver('audio', { direction: 'sendrecv' });
  if (sessionType === 'video') {
    activePc.addTransceiver('video', { direction: 'recvonly' });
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
  if (!isIncomingOffer && activePc === peerConnection) {
    const offer = await activePc.createOffer();
    await activePc.setLocalDescription(offer);

    ws.send(JSON.stringify({
      type: 'webrtc-offer',
      payload: { type: offer.type, sdp: offer.sdp, sessionId: currentSessionId }
    }));
  }
}

async function handleRemoteOffer(offer) {
  await startWebRtcSession('video', true);
  await peerConnection.setRemoteDescription(new RTCSessionDescription({ type: offer.type || 'offer', sdp: offer.sdp }));
  const answer = await peerConnection.createAnswer();
  await peerConnection.setLocalDescription(answer);

  ws.send(JSON.stringify({
    type: 'webrtc-answer',
    payload: { type: answer.type, sdp: answer.sdp, sessionId: currentSessionId }
  }));
}

function onSessionConnected() {
  if (!sessionTimerInterval) {
    addLogEntry('Session', 'WebRTC media channel active and streaming!', 'session');
    sessionSeconds = 0;
    sessionTimerInterval = setInterval(() => {
      sessionSeconds++;
      const mins = String(Math.floor(sessionSeconds / 60)).padStart(2, '0');
      const secs = String(sessionSeconds % 60).padStart(2, '0');
      sessionTimer.textContent = `${mins}:${secs}`;
      updateVideoHud();
    }, 1000);
  }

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
  clearSessionRequestTimeout();
  if (notifyPeer && ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({
      type: 'session-end',
      payload: { sessionId: currentSessionId, reason: 'Ended by parent dashboard' }
    }));
  }

  currentSessionId = null;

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
  if (sessionTimerInterval) {
    clearInterval(sessionTimerInterval);
    sessionTimerInterval = null;
  }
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

  const wsOpen = ws && ws.readyState === WebSocket.OPEN;
  requestVideoBtn.disabled = !wsOpen;
  requestAudioBtn.disabled = !wsOpen;
  if (testWakeBtn) testWakeBtn.disabled = false;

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

// Event Listeners for Connection Test & Session Requests
if (testWakeBtn) {
  testWakeBtn.addEventListener('click', () => runConnectionTestAndWake({ autoStartType: null }));
}
requestVideoBtn.addEventListener('click', () => requestSession('video'));
requestAudioBtn.addEventListener('click', () => requestSession('audio'));

// Start-up sequence
window.addEventListener('DOMContentLoaded', async () => {
  await initServerStatus();
  connectWebSocket();
});
