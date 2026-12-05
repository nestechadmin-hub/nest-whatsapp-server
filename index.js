import express from 'express';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import fs from 'fs';
import path from 'path';

const app = express();
app.use(express.json({ limit: '10mb' }));

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || '';
const WEBHOOK_URL = process.env.WEBHOOK_URL || '';
const SESSIONS_DIR = process.env.SESSIONS_DIR || './sessions';

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// In-memory state per session
const sessions = new Map(); // userId -> { sock, qr, status, pairingCode, settings, presenceTimer }

function getSessionPath(userId) {
  const safe = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(SESSIONS_DIR, safe);
}

function verifySecret(req, res, next) {
  if (!API_SECRET) return next();
  const provided = req.headers['x-api-secret'] || req.query.secret;
  if (provided !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid secret' });
  }
  next();
}

async function forwardToWebhook(event, payload) {
  if (!WEBHOOK_URL) return;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-secret': API_SECRET,
      },
      body: JSON.stringify({ event, ...payload, timestamp: Date.now() }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) {
      console.warn(`[webhook] responded with status ${res.status}`);
    }
  } catch (err) {
    console.error(`[webhook] error forwarding ${event}:`, err.message);
  }
}

async function initSession(userId, options = {}) {
  const sessionDir = getSessionPath(userId);
  const existing = sessions.get(userId);

  if (options.force && fs.existsSync(sessionDir)) {
    console.log(`[session ${userId}] force reset requested, wiping auth folder...`);
    try {
      if (existing?.presenceTimer) clearInterval(existing.presenceTimer);
      if (existing?.sock) existing.sock.end(undefined);
    } catch (_) {}
    fs.rmSync(sessionDir, { recursive: true, force: true });
    sessions.delete(userId);
  }

  if (sessions.has(userId) && sessions.get(userId).status === 'connected') {
    return sessions.get(userId);
  }

  const sessionData = sessions.get(userId) || {
    sock: null,
    qr: null,
    pairingCode: null,
    status: 'starting',
    settings: {
      autoReply: true,
      autoViewStatus: false,
      autoLikeStatus: false,
      autoCommentStatus: false,
      statusCommentText: 'Nice status! 🔥',
      alwaysOnline: false,
    },
    presenceTimer: null,
  };
  sessions.set(userId, sessionData);

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();
  const logger = pino({ level: 'silent' });

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    browser: Browsers.ubuntu('Chrome'),
    generateHighQualityLinkPreview: true,
    syncFullHistory: false,
  });

  sessionData.sock = sock;

  // Pairing code flow if phone number provided and not registered
  if (options.phoneNumber && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const cleanNumber = String(options.phoneNumber).replace(/[^0-9]/g, '');
        console.log(`[session ${userId}] requesting pairing code for ${cleanNumber}`);
        const code = await sock.requestPairingCode(cleanNumber);
        sessionData.pairingCode = code;
        sessionData.status = 'awaiting_pairing_code';
        console.log(`[session ${userId}] pairing code generated: ${code}`);
      } catch (err) {
        console.error(`[session ${userId}] pairing code error:`, err.message);
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      sessionData.status = 'awaiting_qr';
      sessionData.pairingCode = null;
      try {
        sessionData.qr = await QRCode.toDataURL(qr);
        console.log(`[session ${userId}] fresh QR generated`);
      } catch (e) {
        sessionData.qr = qr;
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`[session ${userId}] closed: status ${statusCode}, shouldReconnect=${shouldReconnect}`);

      if (sessionData.presenceTimer) {
        clearInterval(sessionData.presenceTimer);
        sessionData.presenceTimer = null;
      }

      sessionData.status = 'disconnected';
      sessionData.qr = null;
      sessionData.pairingCode = null;

      forwardToWebhook('connection.update', { userId, status: 'disconnected', reason: statusCode });

      if (shouldReconnect) {
        // WhatsApp drops code 515 right after linking to finish encryption handshake — reconnect fast
        const delay = statusCode === 515 ? 1500 : 5000;
        console.log(`[session ${userId}] reconnecting in ${delay}ms...`);
        setTimeout(() => initSession(userId, { phoneNumber: options.phoneNumber }), delay);
      }
    } else if (connection === 'open') {
      console.log(`[session ${userId}] connected successfully!`);
      sessionData.status = 'connected';
      sessionData.qr = null;
      sessionData.pairingCode = null;

      // Setup 24/7 Always Online presence heartbeat
      if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
      sessionData.presenceTimer = setInterval(async () => {
        try {
          if (sessionData.settings.alwaysOnline && sessionData.sock) {
            await sessionData.sock.sendPresenceUpdate('available');
          }
        } catch (_) {}
      }, 25000);

      // Send initial presence immediately if enabled
      if (sessionData.settings.alwaysOnline) {
        try {
          await sock.sendPresenceUpdate('available');
        } catch (_) {}
      }

      forwardToWebhook('connection.update', {
        userId,
        status: 'connected',
        phone: sock.user?.id?.split(':')[0],
      });
    }
  });

  // Handle incoming messages
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const m of messages) {
      if (!m.message) continue;
      const jid = m.key.remoteJid || '';

      // Auto Status handling
      if (jid === 'status@broadcast') {
        const { autoViewStatus, autoLikeStatus, autoCommentStatus, statusCommentText } = sessionData.settings;

        if (autoViewStatus) {
          try {
            // Must pass remoteJid, id, and participant for WhatsApp Multi-Device
            await sock.readMessages([
              {
                remoteJid: 'status@broadcast',
                id: m.key.id,
                participant: m.key.participant,
              },
            ]);
          } catch (e) {
            console.error(`[status auto-view error]:`, e.message);
          }
        }

        if (autoLikeStatus) {
          try {
            await sock.sendMessage(
              'status@broadcast',
              { react: { text: '❤️', key: m.key } },
              { statusJidList: [m.key.participant] }
            );
          } catch (e) {
            console.error(`[status auto-like error]:`, e.message);
          }
        }

        if (autoCommentStatus && statusCommentText && m.key.participant) {
          try {
            await sock.sendMessage(m.key.participant, { text: statusCommentText }, { quoted: m });
          } catch (e) {
            console.error(`[status auto-comment error]:`, e.message);
          }
        }
        continue;
      }

      // Ignore group chats and self messages for private AI chat
      if (jid.endsWith('@g.us') || m.key.fromMe) continue;

      const text =
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        m.message.imageMessage?.caption ||
        m.message.videoMessage?.caption ||
        '';

      if (!text.trim()) continue;

      const sender = jid.replace('@s.whatsapp.net', '');
      const pushName = m.pushName || 'User';

      forwardToWebhook('messages.upsert', {
        userId,
        chatId: jid,
        sender,
        pushName,
        text: text.trim(),
        messageId: m.key.id,
        timestamp: m.messageTimestamp,
      });
    }
  });

  return sessionData;
}

// ------------------- API ROUTES -------------------

app.get('/', (req, res) => {
  res.json({
    name: 'Nest WhatsApp Automation Baileys Server',
    status: 'running',
    activeSessions: sessions.size,
    time: new Date().toISOString(),
  });
});

app.post('/session/start', verifySecret, async (req, res) => {
  const { userId, phoneNumber, force } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  try {
    const session = await initSession(userId, { phoneNumber, force: !!force });
    res.json({
      ok: true,
      status: session.status,
      qr: session.qr,
      pairingCode: session.pairingCode,
    });
  } catch (err) {
    console.error(`[session/start] error:`, err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/session/status', verifySecret, (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const session = sessions.get(String(userId));
  if (!session) {
    return res.json({ status: 'not_started', connected: false });
  }

  res.json({
    status: session.status,
    connected: session.status === 'connected',
    qr: session.qr,
    pairingCode: session.pairingCode,
  });
});

app.post('/session/settings', verifySecret, async (req, res) => {
  const {
    userId,
    autoReply,
    autoViewStatus,
    autoLikeStatus,
    autoCommentStatus,
    statusCommentText,
    alwaysOnline,
  } = req.body;

  if (!userId) return res.status(400).json({ error: 'userId is required' });

  let session = sessions.get(String(userId));
  if (!session) {
    session = await initSession(String(userId));
  }

  if (autoReply !== undefined) session.settings.autoReply = !!autoReply;
  if (autoViewStatus !== undefined) session.settings.autoViewStatus = !!autoViewStatus;
  if (autoLikeStatus !== undefined) session.settings.autoLikeStatus = !!autoLikeStatus;
  if (autoCommentStatus !== undefined) session.settings.autoCommentStatus = !!autoCommentStatus;
  if (statusCommentText !== undefined) session.settings.statusCommentText = String(statusCommentText);
  if (alwaysOnline !== undefined) {
    session.settings.alwaysOnline = !!alwaysOnline;
    if (session.status === 'connected' && session.sock) {
      try {
        await session.sock.sendPresenceUpdate(session.settings.alwaysOnline ? 'available' : 'unavailable');
      } catch (_) {}
    }
  }

  res.json({ ok: true, settings: session.settings });
});

// MEDIA-AWARE MESSAGE SENDER (Supports direct in-chat MP3, MP4, and Text)
app.post('/message/send', verifySecret, async (req, res) => {
  const { userId, chatId, text, mediaUrl, mediaType, fileName } = req.body;
  if (!userId || !chatId) {
    return res.status(400).json({ error: 'userId and chatId are required' });
  }

  const session = sessions.get(String(userId));
  if (!session || !session.sock || session.status !== 'connected') {
    return res.status(503).json({ error: 'WhatsApp session not connected' });
  }

  try {
    const targetJid = chatId.includes('@') ? chatId : `${chatId}@s.whatsapp.net`;

    // 1. Audio / Music (MP3) in-chat send
    if (mediaType === 'audio' && mediaUrl) {
      console.log(`[message/send] sending in-chat audio to ${targetJid}: ${fileName || 'audio'}`);
      await session.sock.sendMessage(targetJid, {
        audio: { url: mediaUrl },
        mimetype: 'audio/mp4',
        fileName: fileName ? (fileName.endsWith('.mp3') ? fileName : `${fileName}.mp3`) : 'music.mp3',
        ptt: false, // Sent as a playable music track, not a voice note
      });
      return res.json({ ok: true, mediaSent: true });
    }

    // 2. Video (MP4) in-chat send
    if (mediaType === 'video' && mediaUrl) {
      console.log(`[message/send] sending in-chat video to ${targetJid}: ${fileName || 'video'}`);
      await session.sock.sendMessage(targetJid, {
        video: { url: mediaUrl },
        mimetype: 'video/mp4',
        caption: text || undefined,
      });
      return res.json({ ok: true, mediaSent: true });
    }

    // 3. Regular text message fallback
    if (text) {
      await session.sock.sendMessage(targetJid, { text });
      return res.json({ ok: true, mediaSent: false });
    }

    return res.status(400).json({ error: 'text or mediaUrl is required' });
  } catch (err) {
    console.error(`[message/send] failed to send to ${chatId}:`, err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/session/logout', verifySecret, async (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const session = sessions.get(String(userId));
  if (session) {
    if (session.presenceTimer) clearInterval(session.presenceTimer);
    try {
      if (session.sock) await session.sock.logout();
    } catch (_) {}
    sessions.delete(String(userId));
  }

  const sessionDir = getSessionPath(userId);
  if (fs.existsSync(sessionDir)) {
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }

  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`[server] Baileys server running on port ${PORT}`);
});
