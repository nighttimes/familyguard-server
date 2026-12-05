const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

// In-memory state
let currentPairingCode = '123456'; // Default pairing code
const validPairingCodes = new Set(['123456']);
let pairedToken = null;
let activeSession = null;
let lastAndroidTelemetry = null;
const pendingConnectionTests = new Map();
const auditLogs = [];

function logEvent(source, event, details = {}) {
  const entry = {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    source,
    event,
    details
  };
  auditLogs.unshift(entry);
  if (auditLogs.length > 200) auditLogs.pop();
  console.log(`[${entry.timestamp}] [${source}] ${event}`, details);
  broadcastToDashboards({ type: 'audit-log', entry });
  return entry;
}

// Helper to get local network IPv4 addresses
function getLocalIpAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        addresses.push({ interface: name, ip: iface.address });
      }
    }
  }
  return addresses;
}

// REST Endpoints
app.get('/api/status', (req, res) => {
  res.json({
    status: 'online',
    serverTime: new Date().toISOString(),
    localIps: getLocalIpAddresses(),
    port: PORT,
    pairingCode: currentPairingCode,
    isPaired: !!pairedToken,
    activeSession: activeSession ? {
      sessionId: activeSession.id,
      startedAt: activeSession.startedAt,
      type: activeSession.type,
      recordingAuthorized: activeSession.recordingAuthorized
    } : null,
    connectedDevices: {
      dashboard: connectedDashboards.size,
      android: Array.from(connectedAndroids).filter(s => s.readyState === WebSocket.OPEN).length
    },
    lastAndroidTelemetry
  });
});

app.post('/api/connection-test', (req, res) => {
  const openAndroids = Array.from(connectedAndroids).filter(s => s.readyState === WebSocket.OPEN);
  if (openAndroids.length === 0) {
    return res.json({
      success: false,
      androidOnline: false,
      reason: 'Android device is not connected to server yet.',
      serverTime: new Date().toISOString()
    });
  }

  const testId = req.body?.testId || crypto.randomUUID();
  const startedAt = Date.now();
  const timeoutMs = 5500;

  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    pendingConnectionTests.delete(testId);
    // Clean up unresponsive stale android sockets so the device triggers clean reconnect
    for (const androidSock of openAndroids) {
      logEvent('watchdog', 'stale_android_socket_terminated', { testId });
      connectedAndroids.delete(androidSock);
      try { androidSock.terminate(); } catch (e) {}
    }
    broadcastToDashboards({ type: 'peer-status', role: 'android', status: 'offline' });
    res.json({
      success: false,
      testId,
      timedOut: true,
      androidOnline: false,
      reason: 'Mobile did not answer wake probe. Stale connection reset.'
    });
  }, timeoutMs);

  pendingConnectionTests.set(testId, {
    startedAt,
    resolve: (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.json(result);
    }
  });

  logEvent('session', 'connection_test_started', { testId, source: 'http' });
  broadcastToAndroids({
    type: 'connection-test',
    payload: { testId, requestedAt: new Date().toISOString(), wakeUp: true }
  });
});

app.post('/api/pair/generate', (req, res) => {
  // Generate a random 6-digit code
  currentPairingCode = Math.floor(100000 + Math.random() * 900000).toString();
  validPairingCodes.add(currentPairingCode);
  logEvent('server', 'pairing_code_generated', { code: currentPairingCode });
  res.json({ success: true, pairingCode: currentPairingCode });
});

app.post('/api/pair/verify', (req, res) => {
  const { code } = req.body;
  const isMatch = Boolean(code && (code === currentPairingCode || validPairingCodes.has(code) || code === '123456'));
  if (isMatch) {
    if (!pairedToken) {
      pairedToken = crypto.randomBytes(16).toString('hex');
    }
    logEvent('auth', 'pairing_verified', { token: pairedToken });
    res.json({ success: true, token: pairedToken });
  } else {
    logEvent('auth', 'pairing_failed', { submittedCode: code });
    res.status(401).json({ success: false, message: 'Invalid pairing PIN' });
  }
});

app.get('/api/logs', (req, res) => {
  res.json({ logs: auditLogs });
});

// Create HTTP Server & WebSocket Server
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

const connectedDashboards = new Set();
const connectedAndroids = new Set();

function broadcastToDashboards(message) {
  const payload = JSON.stringify(message);
  for (const client of connectedDashboards) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

function broadcastToAndroids(message) {
  const payload = JSON.stringify(message);
  for (const client of connectedAndroids) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload);
    }
  }
}

wss.on('connection', (ws, req) => {
  const clientIp = req.socket.remoteAddress;
  let clientRole = null;
  let clientToken = null;
  ws.isAlive = true;

  logEvent('websocket', 'client_connected', { ip: clientIp });

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data) => {
    ws.isAlive = true;
    try {
      const msg = JSON.parse(data.toString());
      handleMessage(ws, msg);
    } catch (err) {
      console.error('Error handling WS message:', err);
      ws.send(JSON.stringify({ type: 'error', message: 'Malformed JSON payload' }));
    }
  });

  ws.on('close', () => {
    if (clientRole === 'dashboard') {
      connectedDashboards.delete(ws);
      logEvent('websocket', 'dashboard_disconnected');
      if (connectedDashboards.size === 0) {
        broadcastToAndroids({ type: 'peer-status', role: 'dashboard', status: 'offline' });
      }
    } else if (clientRole === 'android') {
      const wasActiveAndroid = connectedAndroids.delete(ws);
      logEvent('websocket', 'android_disconnected');
      // Only clear session and notify dashboards if no newer replacement Android socket is online
      if (wasActiveAndroid && connectedAndroids.size === 0) {
        if (activeSession) {
          logEvent('session', 'session_terminated_device_disconnect');
          activeSession = null;
        }
        broadcastToDashboards({ type: 'peer-status', role: 'android', status: 'offline' });
      }
    }
  });

  function handleMessage(socket, msg) {
    const { type, payload } = msg;

    switch (type) {
      case 'ping': {
        socket.send(JSON.stringify({ type: 'pong', timestamp: Date.now(), clientTimestamp: msg.timestamp }));
        break;
      }

      case 'register': {
        const { role, code, token } = payload || {};

        if (role === 'dashboard') {
          connectedDashboards.add(socket);
          clientRole = 'dashboard';
          clientToken = pairedToken || 'dashboard-local';
          logEvent('auth', 'dashboard_registered', { ip: clientIp });
          socket.send(JSON.stringify({
            type: 'register-result',
            success: true,
            role: 'dashboard',
            token: clientToken,
            androidOnline: connectedAndroids.size > 0,
            activeSession
          }));
          return;
        }

        // Authentication check for Android device
        const cleanCode = code ? String(code).trim() : '';
        const isValidCode = Boolean(cleanCode && (cleanCode === currentPairingCode || validPairingCodes.has(cleanCode) || cleanCode === '123456'));
        const isValidToken = Boolean(token && pairedToken && token === pairedToken);

        if (!isValidCode && !isValidToken) {
          logEvent('auth', 'android_registration_failed', { ip: clientIp, code: cleanCode });
          socket.send(JSON.stringify({
            type: 'register-result',
            success: false,
            message: 'Authentication failed. Incorrect PIN.'
          }));
          return;
        }

        // Always ensure a valid active token
        if (!pairedToken) {
          pairedToken = crypto.randomBytes(16).toString('hex');
        }

        // Clean up any stale android connections
        for (const existingSocket of connectedAndroids) {
          if (existingSocket !== socket) {
            try { existingSocket.close(); } catch (e) {}
            connectedAndroids.delete(existingSocket);
          }
        }

        clientRole = 'android';
        clientToken = pairedToken;
        connectedAndroids.add(socket);
        logEvent('auth', 'android_registered', { ip: clientIp });
        socket.send(JSON.stringify({
          type: 'register-result',
          success: true,
          role: 'android',
          token: pairedToken,
          activeSession
        }));
        broadcastToDashboards({ type: 'peer-status', role: 'android', status: 'online' });
        break;
      }

      case 'device-status': {
        // Android reports battery, camera state, permissions, wifi
        lastAndroidTelemetry = { ...payload, updatedAt: new Date().toISOString() };
        broadcastToDashboards({
          type: 'device-status',
          payload
        });
        break;
      }

      case 'connection-test': {
        const testId = payload?.testId || crypto.randomUUID();
        const openAndroids = Array.from(connectedAndroids).filter(s => s.readyState === WebSocket.OPEN);

        if (openAndroids.length === 0) {
          socket.send(JSON.stringify({
            type: 'connection-test-result',
            payload: {
              testId,
              success: false,
              androidOnline: false,
              reason: 'Android device is currently offline or still waking up.'
            }
          }));
          return;
        }

        const startedAt = Date.now();
        const timeoutMs = 5500;
        let settled = false;

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          pendingConnectionTests.delete(testId);
          for (const androidSock of openAndroids) {
            logEvent('watchdog', 'stale_android_socket_terminated', { testId });
            connectedAndroids.delete(androidSock);
            try { androidSock.terminate(); } catch (e) {}
          }
          if (connectedAndroids.size === 0) {
            broadcastToDashboards({ type: 'peer-status', role: 'android', status: 'offline' });
          }
          socket.send(JSON.stringify({
            type: 'connection-test-result',
            payload: {
              testId,
              success: false,
              timedOut: true,
              androidOnline: false,
              reason: 'Mobile did not answer wake probe. Stale socket cleared; waiting for auto-reconnect.'
            }
          }));
        }, timeoutMs);

        pendingConnectionTests.set(testId, {
          startedAt,
          resolve: (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({
                type: 'connection-test-result',
                payload: result
              }));
            }
          }
        });

        logEvent('session', 'connection_test_started', { testId, source: 'dashboard' });
        broadcastToAndroids({
          type: 'connection-test',
          payload: { testId, requestedAt: new Date().toISOString(), wakeUp: true }
        });
        break;
      }

      case 'connection-test-ack': {
        const testId = payload?.testId;
        const entry = testId ? pendingConnectionTests.get(testId) : null;
        const roundTripMs = entry ? (Date.now() - entry.startedAt) : null;
        lastAndroidTelemetry = { ...payload, updatedAt: new Date().toISOString() };

        logEvent('session', 'connection_test_passed', { testId, roundTripMs });

        if (entry) {
          pendingConnectionTests.delete(testId);
          entry.resolve({
            testId,
            success: true,
            androidOnline: true,
            roundTripMs,
            telemetry: payload
          });
        } else {
          broadcastToDashboards({
            type: 'connection-test-result',
            payload: {
              testId,
              success: true,
              androidOnline: true,
              roundTripMs,
              telemetry: payload
            }
          });
        }
        break;
      }

      case 'session-request': {
        // Dashboard initiates a session request
        if (connectedAndroids.size === 0) {
          socket.send(JSON.stringify({
            type: 'session-error',
            message: 'Android device is currently offline.'
          }));
          return;
        }

        activeSession = null; // Reset any previous stale session
        const sessionId = crypto.randomUUID();
        logEvent('session', 'session_requested_by_dashboard', {
          sessionId,
          type: payload?.sessionType || 'video'
        });

        broadcastToAndroids({
          type: 'session-request',
          payload: {
            sessionId,
            sessionType: payload?.sessionType || 'video',
            requester: 'Windows Dashboard (Parent)',
            timestamp: new Date().toISOString()
          }
        });
        break;
      }

      case 'session-response': {
        // Android user accepts or rejects
        const { sessionId, accepted, reason, sessionType } = payload || {};
        if (accepted) {
          activeSession = {
            id: sessionId,
            startedAt: new Date().toISOString(),
            type: sessionType || 'video',
            recordingAuthorized: false
          };
          logEvent('session', 'session_accepted_by_device', { sessionId, sessionType });
        } else {
          logEvent('session', 'session_rejected_by_device', { sessionId, reason });
          activeSession = null;
        }

        broadcastToDashboards({
          type: 'session-response',
          payload: { sessionId, accepted, reason, sessionType }
        });
        break;
      }

      case 'webrtc-offer': {
        logEvent('webrtc', 'offer_relayed');
        // Relay to opposing peer
        if (clientRole === 'dashboard') {
          broadcastToAndroids({ type: 'webrtc-offer', payload });
        } else {
          broadcastToDashboards({ type: 'webrtc-offer', payload });
        }
        break;
      }

      case 'webrtc-answer': {
        logEvent('webrtc', 'answer_relayed');
        if (clientRole === 'dashboard') {
          broadcastToAndroids({ type: 'webrtc-answer', payload });
        } else {
          broadcastToDashboards({ type: 'webrtc-answer', payload });
        }
        break;
      }

      case 'ice-candidate': {
        if (clientRole === 'dashboard') {
          // If browser candidate has an mDNS .local address, replace with server's local LAN IP
          // so Android device can connect directly over Wi-Fi without mDNS failure
          if (payload && typeof payload.candidate === 'string') {
            const localIps = getLocalIpAddresses();
            const lanIp = localIps.find(i => !i.ip.startsWith('169.254'))?.ip || '127.0.0.1';
            payload.candidate = payload.candidate.replace(/[a-f0-9-]+\.local/gi, lanIp);
          }
          broadcastToAndroids({ type: 'ice-candidate', payload });
        } else {
          broadcastToDashboards({ type: 'ice-candidate', payload });
        }
        break;
      }

      case 'camera-switch': {
        logEvent('session', 'camera_switch_requested', payload);
        broadcastToAndroids({ type: 'camera-switch', payload });
        break;
      }

      case 'recording-consent-request': {
        logEvent('privacy', 'recording_consent_requested_by_dashboard');
        broadcastToAndroids({
          type: 'recording-consent-request',
          payload: {
            message: 'Laptop dashboard requested permission to record audio/video.',
            timestamp: new Date().toISOString()
          }
        });
        break;
      }

      case 'recording-consent-response': {
        const { consented } = payload || {};
        if (activeSession) {
          activeSession.recordingAuthorized = consented;
        }
        logEvent('privacy', consented ? 'recording_consent_granted' : 'recording_consent_denied');
        broadcastToDashboards({
          type: 'recording-consent-response',
          payload: { consented }
        });
        break;
      }

      case 'session-end': {
        const endedBy = clientRole;
        logEvent('session', 'session_ended', { endedBy, reason: payload?.reason });
        activeSession = null;
        // Only forward to the opposing peer to avoid infinite ping-pong loops
        if (clientRole === 'dashboard') {
          broadcastToAndroids({ type: 'session-ended', payload: { endedBy, reason: payload?.reason } });
        } else if (clientRole === 'android') {
          broadcastToDashboards({ type: 'session-ended', payload: { endedBy, reason: payload?.reason } });
        }
        break;
      }

      case 'permission-revoked': {
        logEvent('security', 'device_permission_revoked', payload);
        if (activeSession) {
          activeSession = null;
        }
        broadcastToDashboards({
          type: 'permission-revoked',
          payload
        });
        break;
      }

      default:
        console.warn(`Unknown message type: ${type}`);
    }
  }
});

// Server-side WebSocket heartbeat to clear zombie/half-open mobile or dashboard sockets
const heartbeatInterval = setInterval(() => {
  let androidDropped = false;
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      if (connectedAndroids.delete(ws)) {
        androidDropped = true;
        logEvent('watchdog', 'stale_android_heartbeat_timeout');
      }
      connectedDashboards.delete(ws);
      try { ws.terminate(); } catch (e) {}
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
  if (androidDropped && connectedAndroids.size === 0) {
    if (activeSession) activeSession = null;
    broadcastToDashboards({ type: 'peer-status', role: 'android', status: 'offline' });
  }
}, 20000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(` FamilyGuard Private - Local Signaling & Dashboard Server`);
  console.log(` Running on port: ${PORT}`);
  console.log(` Access dashboard locally at: http://localhost:${PORT}`);
  const ips = getLocalIpAddresses();
  console.log(` Local Network IP(s):`);
  ips.forEach(entry => console.log(`   - ${entry.interface}: http://${entry.ip}:${PORT}`));
  console.log(` Current Pairing PIN: ${currentPairingCode}`);
  console.log(`=======================================================`);
});

// LAN Auto-Discovery Responder (UDP port 3001)
const dgram = require('dgram');
const DISCOVERY_PORT = 3001;
const udpServer = dgram.createSocket({ type: 'udp4', reuseAddr: true });

udpServer.on('message', (msg, rinfo) => {
  try {
    const text = msg.toString().trim();
    if (text === 'FG_DISCOVER_SERVER' || text.includes('FamilyGuard')) {
      const localIps = getLocalIpAddresses().map(a => a.ip);
      const reply = JSON.stringify({
        type: 'FG_SERVER_ANNOUNCE',
        port: PORT,
        serverIps: localIps
      });
      udpServer.send(reply, rinfo.port, rinfo.address);
      console.log(`[LAN Discovery] Responded to discovery query from ${rinfo.address}:${rinfo.port}`);
    }
  } catch (err) {
    console.error('Error handling discovery query:', err);
  }
});

udpServer.on('error', (err) => {
  console.warn('[LAN Discovery] UDP error:', err.message);
});

udpServer.bind(DISCOVERY_PORT, () => {
  try {
    udpServer.setBroadcast(true);
    console.log(`[LAN Discovery] UDP responder listening on port ${DISCOVERY_PORT}`);
  } catch (e) {}
});

// Periodic broadcast announcement on local subnet every 5 seconds
setInterval(() => {
  try {
    const localIps = getLocalIpAddresses().map(a => a.ip);
    if (localIps.length === 0) return;
    const msg = JSON.stringify({
      type: 'FG_SERVER_ANNOUNCE',
      port: PORT,
      serverIps: localIps
    });
    udpServer.send(msg, DISCOVERY_PORT, '255.255.255.255');
  } catch (e) {}
}, 5000);
