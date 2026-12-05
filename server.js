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
const activeSessions = new Map();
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
    androidDevices: getAndroidDevicesList(),
    lastAndroidTelemetry
  });
});

app.post('/api/connection-test', (req, res) => {
  const targetDeviceId = req.body?.deviceId || null;
  const openAndroids = Array.from(connectedAndroids).filter(s => s.readyState === WebSocket.OPEN);
  const targets = targetDeviceId
    ? openAndroids.filter(s => s.deviceId === targetDeviceId)
    : openAndroids;

  if (targets.length === 0) {
    return res.json({
      success: false,
      androidOnline: openAndroids.length > 0,
      androidDevices: getAndroidDevicesList(),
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
    // Clean up unresponsive stale target android sockets so the device triggers clean reconnect
    for (const androidSock of targets) {
      logEvent('watchdog', 'stale_android_socket_terminated', { testId, deviceId: androidSock.deviceId });
      connectedAndroids.delete(androidSock);
      try { androidSock.terminate(); } catch (e) {}
    }
    broadcastDeviceList();
    res.json({
      success: false,
      testId,
      timedOut: true,
      androidOnline: Array.from(connectedAndroids).some(s => s.readyState === WebSocket.OPEN),
      androidDevices: getAndroidDevicesList(),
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

  logEvent('session', 'connection_test_started', { testId, source: 'http', targetDeviceId });
  const probeMsg = JSON.stringify({
    type: 'connection-test',
    payload: { testId, requestedAt: new Date().toISOString(), wakeUp: true }
  });
  for (const sock of targets) {
    if (sock.readyState === WebSocket.OPEN) sock.send(probeMsg);
  }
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

function getAndroidDevicesList() {
  const list = [];
  for (const sock of connectedAndroids) {
    if (sock.readyState === WebSocket.OPEN) {
      list.push({
        deviceId: sock.deviceId || 'default',
        deviceName: sock.deviceName || 'Android Device',
        connectedAt: sock.connectedAt,
        telemetry: sock.lastTelemetry || null
      });
    }
  }
  return list;
}

function pickTargetAndroid(targetDeviceId) {
  const open = Array.from(connectedAndroids).filter(s => s.readyState === WebSocket.OPEN);
  if (open.length === 0) return null;
  if (targetDeviceId) {
    const match = open.find(s => s.deviceId === targetDeviceId);
    if (match) return match;
  }
  // Most recently connected/registered Android device
  return open[open.length - 1];
}

function broadcastDeviceList() {
  const list = getAndroidDevicesList();
  broadcastToDashboards({
    type: 'peer-status',
    role: 'android',
    status: list.length > 0 ? 'online' : 'offline',
    androidDevices: list
  });
}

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
      // End any session owned exclusively by this dashboard tab
      if (ws.activeSessionId && activeSessions.has(ws.activeSessionId)) {
        const s = activeSessions.get(ws.activeSessionId);
        activeSessions.delete(ws.activeSessionId);
        if (activeSession?.id === s.id) activeSession = null;
        if (s.androidWs && s.androidWs.readyState === WebSocket.OPEN) {
          s.androidWs.activeSessionId = null;
          s.androidWs.send(JSON.stringify({
            type: 'session-ended',
            payload: { sessionId: s.id, endedBy: 'dashboard', reason: 'Dashboard tab closed' }
          }));
        }
      }
      if (connectedDashboards.size === 0) {
        broadcastToAndroids({ type: 'peer-status', role: 'dashboard', status: 'offline' });
      }
    } else if (clientRole === 'android') {
      const wasActiveAndroid = connectedAndroids.delete(ws);
      logEvent('websocket', 'android_disconnected', { deviceId: ws.deviceId, deviceName: ws.deviceName });
      if (ws.activeSessionId && activeSessions.has(ws.activeSessionId)) {
        const s = activeSessions.get(ws.activeSessionId);
        activeSessions.delete(ws.activeSessionId);
        if (activeSession?.id === s.id) activeSession = null;
        if (s.dashboardWs && s.dashboardWs.readyState === WebSocket.OPEN) {
          s.dashboardWs.activeSessionId = null;
          s.dashboardWs.send(JSON.stringify({
            type: 'session-ended',
            payload: { sessionId: s.id, endedBy: 'android', reason: 'Device disconnected' }
          }));
        }
      }
      if (wasActiveAndroid) {
        if (connectedAndroids.size === 0 && activeSession) {
          logEvent('session', 'session_terminated_device_disconnect');
          activeSession = null;
        }
        broadcastDeviceList();
      }
    }
  });

  function resolveSessionFor(socket, payload) {
    const sId = payload?.sessionId || socket.activeSessionId || activeSession?.id;
    if (sId && activeSessions.has(sId)) {
      return activeSessions.get(sId);
    }
    return null;
  }

  function handleMessage(socket, msg) {
    const { type, payload } = msg;

    switch (type) {
      case 'ping': {
        socket.send(JSON.stringify({ type: 'pong', timestamp: Date.now(), clientTimestamp: msg.timestamp }));
        break;
      }

      case 'register': {
        const { role, code, token, deviceId, deviceName } = payload || {};

        if (role === 'dashboard') {
          socket.clientId = crypto.randomUUID();
          connectedDashboards.add(socket);
          clientRole = 'dashboard';
          clientToken = pairedToken || 'dashboard-local';
          const devices = getAndroidDevicesList();
          logEvent('auth', 'dashboard_registered', { ip: clientIp, clientId: socket.clientId });
          socket.send(JSON.stringify({
            type: 'register-result',
            success: true,
            role: 'dashboard',
            clientId: socket.clientId,
            token: clientToken,
            androidOnline: devices.length > 0,
            androidDevices: devices,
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

        const resolvedDeviceId = (deviceId && String(deviceId).trim()) || 'default-android';
        const resolvedDeviceName = (deviceName && String(deviceName).trim()) || 'Android Device';

        // Only close stale sockets belonging to the SAME deviceId (multi-phone friendly!)
        for (const existingSocket of connectedAndroids) {
          if (existingSocket !== socket && existingSocket.deviceId === resolvedDeviceId) {
            try { existingSocket.close(); } catch (e) {}
            connectedAndroids.delete(existingSocket);
          }
        }

        clientRole = 'android';
        clientToken = pairedToken;
        socket.deviceId = resolvedDeviceId;
        socket.deviceName = resolvedDeviceName;
        socket.connectedAt = new Date().toISOString();
        connectedAndroids.add(socket);
        logEvent('auth', 'android_registered', { ip: clientIp, deviceId: resolvedDeviceId, deviceName: resolvedDeviceName });
        socket.send(JSON.stringify({
          type: 'register-result',
          success: true,
          role: 'android',
          deviceId: resolvedDeviceId,
          token: pairedToken,
          activeSession
        }));
        broadcastDeviceList();
        break;
      }

      case 'device-status': {
        // Android reports battery, camera state, permissions, wifi
        socket.lastTelemetry = { ...payload, deviceId: socket.deviceId, deviceName: socket.deviceName, updatedAt: new Date().toISOString() };
        lastAndroidTelemetry = socket.lastTelemetry;
        broadcastToDashboards({
          type: 'device-status',
          payload: socket.lastTelemetry
        });
        break;
      }

      case 'connection-test': {
        const testId = payload?.testId || crypto.randomUUID();
        const targetDeviceId = payload?.targetDeviceId || null;
        const openAndroids = Array.from(connectedAndroids).filter(s => s.readyState === WebSocket.OPEN);
        const targets = targetDeviceId
          ? openAndroids.filter(s => s.deviceId === targetDeviceId)
          : openAndroids;

        if (targets.length === 0) {
          socket.send(JSON.stringify({
            type: 'connection-test-result',
            payload: {
              testId,
              success: false,
              androidOnline: openAndroids.length > 0,
              androidDevices: getAndroidDevicesList(),
              reason: 'Target Android device is currently offline or still waking up.'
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
          for (const androidSock of targets) {
            logEvent('watchdog', 'stale_android_socket_terminated', { testId, deviceId: androidSock.deviceId });
            connectedAndroids.delete(androidSock);
            try { androidSock.terminate(); } catch (e) {}
          }
          broadcastDeviceList();
          socket.send(JSON.stringify({
            type: 'connection-test-result',
            payload: {
              testId,
              success: false,
              timedOut: true,
              androidOnline: Array.from(connectedAndroids).some(s => s.readyState === WebSocket.OPEN),
              androidDevices: getAndroidDevicesList(),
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

        logEvent('session', 'connection_test_started', { testId, source: 'dashboard', targetDeviceId });
        const probePayload = JSON.stringify({
          type: 'connection-test',
          payload: { testId, requestedAt: new Date().toISOString(), wakeUp: true }
        });
        for (const sock of targets) {
          if (sock.readyState === WebSocket.OPEN) sock.send(probePayload);
        }
        break;
      }

      case 'connection-test-ack': {
        const testId = payload?.testId;
        const entry = testId ? pendingConnectionTests.get(testId) : null;
        const roundTripMs = entry ? (Date.now() - entry.startedAt) : null;
        const enriched = {
          ...payload,
          deviceId: socket.deviceId || payload?.deviceId,
          deviceName: socket.deviceName || payload?.deviceName,
          updatedAt: new Date().toISOString()
        };
        socket.lastTelemetry = enriched;
        lastAndroidTelemetry = enriched;

        logEvent('session', 'connection_test_passed', { testId, roundTripMs, deviceId: socket.deviceId, deviceName: socket.deviceName });

        const resultObj = {
          testId,
          success: true,
          androidOnline: true,
          androidDevices: getAndroidDevicesList(),
          roundTripMs,
          telemetry: enriched
        };

        if (entry) {
          pendingConnectionTests.delete(testId);
          entry.resolve(resultObj);
        } else {
          broadcastToDashboards({
            type: 'connection-test-result',
            payload: resultObj
          });
        }
        break;
      }

      case 'session-request': {
        // Dashboard initiates a targeted 1-to-1 session request
        const targetDeviceId = payload?.targetDeviceId || null;
        const targetAndroid = pickTargetAndroid(targetDeviceId);
        if (!targetAndroid) {
          socket.send(JSON.stringify({
            type: 'session-error',
            message: 'Target Android device is currently offline.'
          }));
          return;
        }

        // End any prior session held by this specific dashboard tab cleanly
        if (socket.activeSessionId && activeSessions.has(socket.activeSessionId)) {
          activeSessions.delete(socket.activeSessionId);
        }

        const sessionId = crypto.randomUUID();
        const sessionObj = {
          id: sessionId,
          dashboardWs: socket,
          androidWs: targetAndroid,
          startedAt: new Date().toISOString(),
          type: payload?.sessionType || 'video',
          recordingAuthorized: false
        };
        activeSessions.set(sessionId, sessionObj);
        socket.activeSessionId = sessionId;
        targetAndroid.activeSessionId = sessionId;
        activeSession = {
          id: sessionId,
          startedAt: sessionObj.startedAt,
          type: sessionObj.type,
          recordingAuthorized: false
        };

        logEvent('session', 'session_requested_by_dashboard', {
          sessionId,
          type: sessionObj.type,
          targetDeviceId: targetAndroid.deviceId,
          targetDeviceName: targetAndroid.deviceName
        });

        targetAndroid.send(JSON.stringify({
          type: 'session-request',
          payload: {
            sessionId,
            sessionType: sessionObj.type,
            requester: 'Windows Dashboard (Parent)',
            timestamp: new Date().toISOString()
          }
        }));
        break;
      }

      case 'session-response': {
        // Route strictly back to the requesting dashboard tab ONLY
        const { sessionId, accepted, reason, sessionType } = payload || {};
        const session = resolveSessionFor(socket, payload);
        if (accepted) {
          if (session) {
            session.startedAt = new Date().toISOString();
          }
          activeSession = {
            id: sessionId,
            startedAt: new Date().toISOString(),
            type: sessionType || 'video',
            recordingAuthorized: false
          };
          logEvent('session', 'session_accepted_by_device', { sessionId, sessionType, deviceName: socket.deviceName });
        } else {
          logEvent('session', 'session_rejected_by_device', { sessionId, reason });
          if (session) activeSessions.delete(session.id);
          activeSession = null;
        }

        const respMsg = JSON.stringify({
          type: 'session-response',
          payload: { sessionId, accepted, reason, sessionType }
        });
        if (session?.dashboardWs && session.dashboardWs.readyState === WebSocket.OPEN) {
          session.dashboardWs.send(respMsg);
        } else {
          broadcastToDashboards(JSON.parse(respMsg));
        }
        break;
      }

      case 'webrtc-offer': {
        logEvent('webrtc', 'offer_relayed');
        const session = resolveSessionFor(socket, payload);
        const target = (clientRole === 'dashboard') ? session?.androidWs : session?.dashboardWs;
        if (target && target.readyState === WebSocket.OPEN) {
          target.send(JSON.stringify({ type: 'webrtc-offer', payload }));
        } else if (clientRole === 'dashboard') {
          broadcastToAndroids({ type: 'webrtc-offer', payload });
        } else {
          broadcastToDashboards({ type: 'webrtc-offer', payload });
        }
        break;
      }

      case 'webrtc-answer': {
        logEvent('webrtc', 'answer_relayed');
        const session = resolveSessionFor(socket, payload);
        const target = (clientRole === 'dashboard') ? session?.androidWs : session?.dashboardWs;
        if (target && target.readyState === WebSocket.OPEN) {
          target.send(JSON.stringify({ type: 'webrtc-answer', payload }));
        } else if (clientRole === 'dashboard') {
          broadcastToAndroids({ type: 'webrtc-answer', payload });
        } else {
          broadcastToDashboards({ type: 'webrtc-answer', payload });
        }
        break;
      }

      case 'ice-candidate': {
        const session = resolveSessionFor(socket, payload);
        if (clientRole === 'dashboard') {
          // Only replace mDNS .local when server itself is on a local LAN IP (not cloud internal IP)
          if (payload && typeof payload.candidate === 'string' && payload.candidate.includes('.local')) {
            const isLocalServer = clientIp === '127.0.0.1' || clientIp === '::1' || clientIp?.startsWith('::ffff:192.168.') || clientIp?.startsWith('192.168.');
            if (isLocalServer) {
              const localIps = getLocalIpAddresses();
              const lanIp = localIps.find(i => !i.ip.startsWith('169.254'))?.ip;
              if (lanIp) {
                payload.candidate = payload.candidate.replace(/[a-f0-9-]+\.local/gi, lanIp);
              }
            }
          }
          const target = session?.androidWs;
          if (target && target.readyState === WebSocket.OPEN) {
            target.send(JSON.stringify({ type: 'ice-candidate', payload }));
          } else {
            broadcastToAndroids({ type: 'ice-candidate', payload });
          }
        } else {
          const target = session?.dashboardWs;
          if (target && target.readyState === WebSocket.OPEN) {
            target.send(JSON.stringify({ type: 'ice-candidate', payload }));
          } else {
            broadcastToDashboards({ type: 'ice-candidate', payload });
          }
        }
        break;
      }

      case 'camera-switch': {
        logEvent('session', 'camera_switch_requested', payload);
        const session = resolveSessionFor(socket, payload);
        if (session?.androidWs && session.androidWs.readyState === WebSocket.OPEN) {
          session.androidWs.send(JSON.stringify({ type: 'camera-switch', payload }));
        } else {
          broadcastToAndroids({ type: 'camera-switch', payload });
        }
        break;
      }

      case 'recording-consent-request': {
        logEvent('privacy', 'recording_consent_requested_by_dashboard');
        const session = resolveSessionFor(socket, payload);
        const recReq = {
          type: 'recording-consent-request',
          payload: {
            message: 'Laptop dashboard requested permission to record audio/video.',
            timestamp: new Date().toISOString()
          }
        };
        if (session?.androidWs && session.androidWs.readyState === WebSocket.OPEN) {
          session.androidWs.send(JSON.stringify(recReq));
        } else {
          broadcastToAndroids(recReq);
        }
        break;
      }

      case 'recording-consent-response': {
        const { consented } = payload || {};
        const session = resolveSessionFor(socket, payload);
        if (session) session.recordingAuthorized = consented;
        if (activeSession) activeSession.recordingAuthorized = consented;
        logEvent('privacy', consented ? 'recording_consent_granted' : 'recording_consent_denied');
        const resp = { type: 'recording-consent-response', payload: { consented } };
        if (session?.dashboardWs && session.dashboardWs.readyState === WebSocket.OPEN) {
          session.dashboardWs.send(JSON.stringify(resp));
        } else {
          broadcastToDashboards(resp);
        }
        break;
      }

      case 'session-end': {
        const endedBy = clientRole;
        const session = resolveSessionFor(socket, payload);
        logEvent('session', 'session_ended', { endedBy, reason: payload?.reason });
        if (session) {
          activeSessions.delete(session.id);
          if (session.dashboardWs) session.dashboardWs.activeSessionId = null;
          if (session.androidWs) session.androidWs.activeSessionId = null;
        }
        activeSession = null;
        const endMsg = { type: 'session-ended', payload: { sessionId: session?.id, endedBy, reason: payload?.reason } };
        if (clientRole === 'dashboard') {
          if (session?.androidWs && session.androidWs.readyState === WebSocket.OPEN) {
            session.androidWs.send(JSON.stringify(endMsg));
          } else {
            broadcastToAndroids(endMsg);
          }
        } else if (clientRole === 'android') {
          if (session?.dashboardWs && session.dashboardWs.readyState === WebSocket.OPEN) {
            session.dashboardWs.send(JSON.stringify(endMsg));
          } else {
            broadcastToDashboards(endMsg);
          }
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
  if (androidDropped) {
    if (connectedAndroids.size === 0 && activeSession) activeSession = null;
    broadcastDeviceList();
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
