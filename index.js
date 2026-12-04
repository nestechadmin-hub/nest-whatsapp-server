const express = require('express');
const cors = require('cors');
const qrcode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET;
const LOVABLE_WEBHOOK_URL = process.env.LOVABLE_WEBHOOK_URL;

const sessions = new Map();

function verifySecret(req, res, next) {
  const incoming = req.headers['x-api-secret'];
  if (API_SECRET && incoming !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid x-api-secret' });
  }
  next();
}

const SESSIONS_DIR = path.join(__dirname, 'sessions');
if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'NEST WhatsApp Baileys Server',
    webhookConfigured: Boolean(LOVABLE_WEBHOOK_URL),
    activeSessions: sessions.size,
  });
});

async function initSession(userId, settings = {}, phoneNumber = null, forceClean = false) {
  const userSessionDir = path.join(SESSIONS_DIR, userId);

  // If forceClean is requested, clear any previous socket and stale auth files
  const existing = sessions.get(userId);
  if (existing?.presenceTimer) {
    clearInterval(existing.presenceTimer);
  }
  if (forceClean) {
    if (existing?.sock) {
      try { existing.sock.end(); } catch (_) {}
    }
    sessions.delete(userId);
    if (fs.existsSync(userSessionDir)) {
      try { fs.rmSync(userSessionDir, { recursive: true, force: true }); } catch (_) {}
    }
  }

  const { state, saveCreds } = await useMultiFileAuthState(userSessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000,
  });

  const sessionObj = {
    sock,
    status: 'starting',
    qrCode: null,
    pairingCode: null,
    phoneNumber: null,
    presenceTimer: null,
    settings: {
      userId,
      isActive: true,
      autoViewStatus: Boolean(settings.autoViewStatus),
      autoLikeStatus: Boolean(settings.autoLikeStatus),
      statusLikeEmoji: settings.statusLikeEmoji || '💚',
      autoCommentStatus: Boolean(settings.autoCommentStatus),
      statusComments: settings.statusComments || '',
      alwaysOnline: true,
      ...settings,
    },
  };
  sessions.set(userId, sessionObj);

  sock.ev.on('creds.update', saveCreds);

  // Phone pairing code support
  if (phoneNumber && !sock.authState.creds.registered) {
    setTimeout(async () => {
      try {
        const cleanPhone = String(phoneNumber).replace(/[^0-9]/g, '');
        const code = await sock.requestPairingCode(cleanPhone);
        sessionObj.pairingCode = code;
        sessionObj.status = 'pairing';
      } catch (err) {
        console.error('Pairing code error:', err.message);
      }
    }, 2500);
  }

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !phoneNumber) {
      try {
        const qrDataUrl = await qrcode.toDataURL(qr);
        sessionObj.qrCode = qrDataUrl;
        sessionObj.status = 'qr';
      } catch (err) {
        console.error('QR generation error:', err);
      }
    }

    if (connection === 'close') {
      if (sessionObj.presenceTimer) {
        clearInterval(sessionObj.presenceTimer);
        sessionObj.presenceTimer = null;
      }

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`[${userId}] Connection closed. StatusCode:`, statusCode, 'shouldReconnect:', shouldReconnect);

      if (shouldReconnect) {
        sessionObj.status = 'connecting';
        // Auto-reconnect to complete WhatsApp handshake (status 515 restartRequired)
        setTimeout(() => {
          initSession(userId, sessionObj.settings, null, false).catch(err => {
            console.error('Auto-reconnect error:', err.message);
          });
        }, 1500);
      } else {
        sessionObj.status = 'disconnected';
        sessionObj.qrCode = null;
        sessionObj.pairingCode = null;
        sessions.delete(userId);
        if (fs.existsSync(userSessionDir)) {
          try { fs.rmSync(userSessionDir, { recursive: true, force: true }); } catch (_) {}
        }
      }
    } else if (connection === 'open') {
      sessionObj.status = 'connected';
      sessionObj.qrCode = null;
      sessionObj.pairingCode = null;
      const jid = sock.user?.id || '';
      sessionObj.phoneNumber = jid.split(':')[0] || jid.split('@')[0];
      console.log(`[${userId}] WhatsApp connected! Phone:`, sessionObj.phoneNumber);

      // 🟢 ALWAYS SHOW ONLINE: set immediately and keep active every 25s
      try {
        await sock.sendPresenceUpdate('available');
      } catch (_) {}

      if (sessionObj.presenceTimer) clearInterval(sessionObj.presenceTimer);
      sessionObj.presenceTimer = setInterval(async () => {
        if (sessionObj.status === 'connected' && sessionObj.sock) {
          try {
            await sessionObj.sock.sendPresenceUpdate('available');
          } catch (_) {}
        }
      }, 25000);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages: upsertMessages, type }) => {
    if (type !== 'notify') return;

    for (const m of upsertMessages) {
      if (!m.message) continue;
      const remoteJid = m.key.remoteJid || '';
      const isFromMe = m.key.fromMe;

      // Status handling
      if (remoteJid === 'status@broadcast') {
        const s = sessionObj.settings;
        try {
          if (s.autoViewStatus) {
            await sock.readMessages([
              { remoteJid: 'status@broadcast', id: m.key.id, participant: m.key.participant },
            ]);
          }
          if (s.autoLikeStatus) {
            await sock.sendMessage(
              remoteJid,
              { react: { text: s.statusLikeEmoji || '💚', key: m.key } },
              { statusJidList: [m.key.participant] }
            );
          }
          if (s.autoCommentStatus && s.statusComments) {
            const comments = s.statusComments.split(',').map((c) => c.trim()).filter(Boolean);
            if (comments.length > 0) {
              const comment = comments[Math.floor(Math.random() * comments.length)];
              await sock.sendMessage(m.key.participant || remoteJid, { text: comment }, { quoted: m });
            }
          }
        } catch (e) {
          console.error('Status error:', e.message);
        }
        continue;
      }

      if (isFromMe || remoteJid.endsWith('@g.us')) continue;

      const text =
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        m.message.imageMessage?.caption ||
        '';

      if (!text.trim()) continue;

      const senderPhone = remoteJid.replace(/[^0-9]/g, '');

      if (LOVABLE_WEBHOOK_URL) {
        try {
          const headers = { 'Content-Type': 'application/json' };
          if (API_SECRET) headers['x-api-secret'] = API_SECRET;

          await fetch(LOVABLE_WEBHOOK_URL, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              userId,
              chatId: remoteJid,
              senderPhone,
              message: text,
            }),
          });
        } catch (err) {
          console.error('Webhook send error:', err.message);
        }
      }
    }
  });

  return sessionObj;
}

// Start WhatsApp session (supports QR code & Phone Pairing Code)
app.post('/session/start', verifySecret, async (req, res) => {
  const { userId, phoneNumber, force } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  let session = sessions.get(userId);
  if (!force && session && session.status === 'connected') {
    return res.json({ status: 'connected', phoneNumber: session.phoneNumber });
  }

  try {
    const sessionObj = await initSession(userId, req.body, phoneNumber, Boolean(force));

    // Wait up to 5 seconds for QR or Pairing Code to be ready
    let waited = 0;
    while (waited < 5000 && !sessionObj.qrCode && !sessionObj.pairingCode && sessionObj.status !== 'connected') {
      await new Promise(r => setTimeout(r, 250));
      waited += 250;
    }

    res.json({
      status: sessionObj.status,
      qrCode: sessionObj.qrCode,
      pairingCode: sessionObj.pairingCode,
      connected: sessionObj.status === 'connected',
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Check session status (polls QR, pairing code, or connected state)
app.get('/session/status/:userId', verifySecret, (req, res) => {
  const session = sessions.get(req.params.userId);
  if (!session) return res.json({ connected: false, status: 'disconnected' });
  res.json({
    connected: session.status === 'connected',
    status: session.status,
    phoneNumber: session.phoneNumber,
    qrCode: session.qrCode,
    pairingCode: session.pairingCode,
  });
});

// Update status automation settings
app.post('/session/settings', verifySecret, (req, res) => {
  const session = sessions.get(req.body.userId);
  if (session) {
    session.settings = { ...session.settings, ...req.body };
  }
  res.json({ ok: true });
});

// Send message to WhatsApp contact (supports text, audio file, or video file)
app.post('/message/send', verifySecret, async (req, res) => {
  const { userId, chatId, text, mediaUrl, mediaType, fileName } = req.body;
  const session = sessions.get(userId);

  if (!session || session.status !== 'connected' || !session.sock) {
    return res.status(400).json({ error: 'WhatsApp session not connected' });
  }

  try {
    if (mediaUrl && mediaType === 'audio') {
      await session.sock.sendMessage(chatId, {
        audio: { url: mediaUrl },
        mimetype: 'audio/mp4',
        fileName: fileName || 'song.mp3',
        ptt: false,
      });
    } else if (mediaUrl && mediaType === 'video') {
      await session.sock.sendMessage(chatId, {
        video: { url: mediaUrl },
        mimetype: 'video/mp4',
        caption: fileName || text || '',
      });
    } else {
      await session.sock.sendMessage(chatId, { text: text || '' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NEST WhatsApp Baileys server running on port ${PORT}`);
});
