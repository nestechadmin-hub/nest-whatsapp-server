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
const WEBHOOK_URL =
  process.env.WEBHOOK_URL ||
  process.env.LOVABLE_WEBHOOK_URL ||
  'https://nest-multilingual-chat-assistant.lovable.app/api/public/whatsapp-webhook';
const SESSIONS_DIR = process.env.SESSIONS_DIR || './sessions';

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// In-memory state per session
const sessions = new Map();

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

  // Preserve existing settings or merge with incoming options
  const defaultSettings = {
    autoReply: true,
    autoViewStatus: Boolean(options.autoViewStatus ?? options.auto_view_status ?? true),
    autoLikeStatus: Boolean(options.autoLikeStatus ?? options.auto_like_status ?? true),
    statusLikeEmoji: options.statusLikeEmoji || options.status_like_emoji || '❤️',
    autoCommentStatus: Boolean(options.autoCommentStatus ?? options.auto_comment_status ?? false),
    statusComments: options.statusComments || options.status_comments || 'Nice status! 🔥',
    alwaysOnline: Boolean(options.alwaysOnline ?? options.always_online ?? true),
  };

  const sessionData = sessions.get(userId) || {
    sock: null,
    qr: null,
    pairingCode: null,
    status: 'starting',
    settings: defaultSettings,
    presenceTimer: null,
  };

  // Update settings with incoming options
  sessionData.settings = { ...sessionData.settings, ...defaultSettings };
  sessions.set(userId, sessionData);

  // Cleanly close previous socket if any before reconnecting
  if (sessionData.sock) {
    try {
      sessionData.sock.end(undefined);
    } catch (_) {}
  }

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
        console.log(`[session ${userId}] pairing code ready: ${code}`);
      } catch (err) {
        console.error(`[session ${userId}] pairing code error:`, err.message);
      }
    }, 2000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // IMPORTANT FIX: Keep pairing code active, never erase it when QR arrives
    if (qr) {
      try {
        sessionData.qr = await QRCode.toDataURL(qr);
      } catch (_) {}
      if (!sessionData.pairingCode) {
        sessionData.status = 'awaiting_qr';
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`[session ${userId}] closed. code: ${statusCode}, shouldReconnect: ${shouldReconnect}`);

      if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
      sessionData.presenceTimer = null;

      if (shouldReconnect) {
        sessionData.status = 'reconnecting';
        setTimeout(() => {
          initSession(userId, { force: false }).catch((err) => {
            console.error(`[session ${userId}] reconnect failed:`, err);
          });
        }, 1500);
      } else {
        sessionData.status = 'disconnected';
        sessionData.pairingCode = null;
        sessionData.qr = null;
        sessions.delete(userId);
        if (fs.existsSync(sessionDir)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
      }
    }

    if (connection === 'open') {
      console.log(`[session ${userId}] connected successfully!`);
      sessionData.status = 'connected';
      sessionData.qr = null;
      sessionData.pairingCode = null;

      // 24/7 Always Online Presence heartbeat
      try {
        if (sessionData.settings.alwaysOnline) {
          sock.sendPresenceUpdate('available').catch(() => {});
          if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
          sessionData.presenceTimer = setInterval(() => {
            if (sessionData.status === 'connected' && sessionData.settings.alwaysOnline) {
              sock.sendPresenceUpdate('available').catch(() => {});
            }
          }, 25000);
        }
      } catch (_) {}
    }
  });

  // Handle incoming messages & Statuses
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const m of messages) {
      if (!m.message) continue;
      const jid = m.key.remoteJid || '';

      // Auto Status: View, Like, and Comment
      if (jid === 'status@broadcast' && !m.key.fromMe) {
        const s = sessionData.settings;
        try {
          // 1. Auto-View status
          if (s.autoViewStatus) {
            await sock.readMessages([
              { remoteJid: 'status@broadcast', id: m.key.id, participant: m.key.participant },
            ]);
          }

          // 2. Auto-Like status (react with emoji)
          if (s.autoLikeStatus) {
            await sock.sendMessage(
              'status@broadcast',
              { react: { text: s.statusLikeEmoji || '❤️', key: m.key } },
              { statusJidList: [m.key.participant] }
            );
          }

          // 3. Auto-Comment on status
          if (s.autoCommentStatus && s.statusComments) {
            const comments = s.statusComments.split(',').map((c) => c.trim()).filter(Boolean);
            if (comments.length > 0 && m.key.participant) {
              const comment = comments[Math.floor(Math.random() * comments.length)];
              await sock.sendMessage(m.key.participant, { text: comment }, { quoted: m });
            }
          }
        } catch (err) {
          console.error(`[status] error handling status:`, err.message);
        }
        continue;
      }

      if (jid.endsWith('@g.us')) continue; // Ignore groups
      if (m.key.fromMe) continue; // Anti-loop: ignore own messages

      const text =
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        m.message.imageMessage?.caption ||
        m.message.videoMessage?.caption ||
        '';

      if (!text.trim()) continue;

      const sender = jid.replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
      const pushName = m.pushName || 'User';

      // Forward with BOTH field formats so the webhook always accepts it
      forwardToWebhook('messages.upsert', {
        userId,
        chatId: jid,
        sender,
        senderPhone: sender,
        pushName,
        text: text.trim(),
        message: text.trim(),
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
  const { userId, phoneNumber, force, ...customSettings } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  try {
    const session = await initSession(userId, { phoneNumber, force: !!force, ...customSettings });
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
    auto_view_status,
    autoLikeStatus,
    auto_like_status,
    statusLikeEmoji,
    status_like_emoji,
    autoCommentStatus,
    auto_comment_status,
    statusComments,
    status_comments,
    alwaysOnline,
    always_online,
  } = req.body;

  if (!userId) return res.status(400).json({ error: 'userId is required' });

  let session = sessions.get(String(userId));
  if (!session) {
    session = await initSession(String(userId), req.body);
  }

  if (autoReply !== undefined) session.settings.autoReply = !!autoReply;
  if (autoViewStatus !== undefined || auto_view_status !== undefined) {
    session.settings.autoViewStatus = Boolean(autoViewStatus ?? auto_view_status);
  }
  if (autoLikeStatus !== undefined || auto_like_status !== undefined) {
    session.settings.autoLikeStatus = Boolean(autoLikeStatus ?? auto_like_status);
  }
  if (statusLikeEmoji || status_like_emoji) {
    session.settings.statusLikeEmoji = statusLikeEmoji || status_like_emoji;
  }
  if (autoCommentStatus !== undefined || auto_comment_status !== undefined) {
    session.settings.autoCommentStatus = Boolean(autoCommentStatus ?? auto_comment_status);
  }
  if (statusComments || status_comments) {
    session.settings.statusComments = statusComments || status_comments;
  }
  if (alwaysOnline !== undefined || always_online !== undefined) {
    session.settings.alwaysOnline = Boolean(alwaysOnline ?? always_online);
    if (session.status === 'connected' && session.sock) {
      try {
        await session.sock.sendPresenceUpdate(session.settings.alwaysOnline ? 'available' : 'unavailable');
      } catch (_) {}
    }
  }

  res.json({ ok: true, settings: session.settings });
});

// MEDIA-AWARE MESSAGE SENDER (Supports in-chat MP3 Audio, MP4 Video, and Text)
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

    // 1. Audio / Music (MP3) in-chat delivery
    if (mediaType === 'audio' && mediaUrl) {
      console.log(`[message/send] sending audio to ${targetJid}: ${fileName || 'music.mp3'}`);
      await session.sock.sendMessage(targetJid, {
        audio: { url: mediaUrl },
        mimetype: 'audio/mp4',
        fileName: fileName ? (fileName.endsWith('.mp3') ? fileName : `${fileName}.mp3`) : 'music.mp3',
        ptt: false,
      });
      return res.json({ ok: true, mediaSent: true });
    }

    // 2. Video (MP4) in-chat delivery
    if (mediaType === 'video' && mediaUrl) {
      console.log(`[message/send] sending video to ${targetJid}: ${fileName || 'video.mp4'}`);
      await session.sock.sendMessage(targetJid, {
        video: { url: mediaUrl },
        mimetype: 'video/mp4',
        caption: text || undefined,
      });
      return res.json({ ok: true, mediaSent: true });
    }

    // 3. Regular text fallback
    if (text) {
      await session.sock.sendMessage(targetJid, { text });
      return res.json({ ok: true, mediaSent: false });
    }

    return res.status(400).json({ error: 'text or mediaUrl is required' });
  } catch (err) {
    console.error(`[message/send] error sending to ${chatId}:`, err);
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
const WEBHOOK_URL =
  process.env.WEBHOOK_URL ||
  process.env.LOVABLE_WEBHOOK_URL ||
  'https://nest-multilingual-chat-assistant.lovable.app/api/public/whatsapp-webhook';
const SESSIONS_DIR = process.env.SESSIONS_DIR || './sessions';

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// In-memory state per session
const sessions = new Map();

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

  // Preserve existing settings or merge with incoming options
  const defaultSettings = {
    autoReply: true,
    autoViewStatus: Boolean(options.autoViewStatus ?? options.auto_view_status ?? true),
    autoLikeStatus: Boolean(options.autoLikeStatus ?? options.auto_like_status ?? true),
    statusLikeEmoji: options.statusLikeEmoji || options.status_like_emoji || '❤️',
    autoCommentStatus: Boolean(options.autoCommentStatus ?? options.auto_comment_status ?? false),
    statusComments: options.statusComments || options.status_comments || 'Nice status! 🔥',
    alwaysOnline: Boolean(options.alwaysOnline ?? options.always_online ?? true),
  };

  const sessionData = sessions.get(userId) || {
    sock: null,
    qr: null,
    pairingCode: null,
    status: 'starting',
    settings: defaultSettings,
    presenceTimer: null,
  };

  // Update settings with incoming options
  sessionData.settings = { ...sessionData.settings, ...defaultSettings };
  sessions.set(userId, sessionData);

  // Cleanly close previous socket if any before reconnecting
  if (sessionData.sock) {
    try {
      sessionData.sock.end(undefined);
    } catch (_) {}
  }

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
        console.log(`[session ${userId}] pairing code ready: ${code}`);
      } catch (err) {
        console.error(`[session ${userId}] pairing code error:`, err.message);
      }
    }, 2000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // IMPORTANT FIX: Keep pairing code active, never erase it when QR arrives
    if (qr) {
      try {
        sessionData.qr = await QRCode.toDataURL(qr);
      } catch (_) {}
      if (!sessionData.pairingCode) {
        sessionData.status = 'awaiting_qr';
      }
    }

    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`[session ${userId}] closed. code: ${statusCode}, shouldReconnect: ${shouldReconnect}`);

      if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
      sessionData.presenceTimer = null;

      if (shouldReconnect) {
        sessionData.status = 'reconnecting';
        setTimeout(() => {
          initSession(userId, { force: false }).catch((err) => {
            console.error(`[session ${userId}] reconnect failed:`, err);
          });
        }, 1500);
      } else {
        sessionData.status = 'disconnected';
        sessionData.pairingCode = null;
        sessionData.qr = null;
        sessions.delete(userId);
        if (fs.existsSync(sessionDir)) {
          fs.rmSync(sessionDir, { recursive: true, force: true });
        }
      }
    }

    if (connection === 'open') {
      console.log(`[session ${userId}] connected successfully!`);
      sessionData.status = 'connected';
      sessionData.qr = null;
      sessionData.pairingCode = null;

      // 24/7 Always Online Presence heartbeat
      try {
        if (sessionData.settings.alwaysOnline) {
          sock.sendPresenceUpdate('available').catch(() => {});
          if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
          sessionData.presenceTimer = setInterval(() => {
            if (sessionData.status === 'connected' && sessionData.settings.alwaysOnline) {
              sock.sendPresenceUpdate('available').catch(() => {});
            }
          }, 25000);
        }
      } catch (_) {}
    }
  });

  // Handle incoming messages & Statuses
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const m of messages) {
      if (!m.message) continue;
      const jid = m.key.remoteJid || '';

      // Auto Status: View, Like, and Comment
      if (jid === 'status@broadcast' && !m.key.fromMe) {
        const s = sessionData.settings;
        try {
          // 1. Auto-View status
          if (s.autoViewStatus) {
            await sock.readMessages([
              { remoteJid: 'status@broadcast', id: m.key.id, participant: m.key.participant },
            ]);
          }

          // 2. Auto-Like status (react with emoji)
          if (s.autoLikeStatus) {
            await sock.sendMessage(
              'status@broadcast',
              { react: { text: s.statusLikeEmoji || '❤️', key: m.key } },
              { statusJidList: [m.key.participant] }
            );
          }

          // 3. Auto-Comment on status
          if (s.autoCommentStatus && s.statusComments) {
            const comments = s.statusComments.split(',').map((c) => c.trim()).filter(Boolean);
            if (comments.length > 0 && m.key.participant) {
              const comment = comments[Math.floor(Math.random() * comments.length)];
              await sock.sendMessage(m.key.participant, { text: comment }, { quoted: m });
            }
          }
        } catch (err) {
          console.error(`[status] error handling status:`, err.message);
        }
        continue;
      }

      if (jid.endsWith('@g.us')) continue; // Ignore groups
      if (m.key.fromMe) continue; // Anti-loop: ignore own messages

      const text =
        m.message.conversation ||
        m.message.extendedTextMessage?.text ||
        m.message.imageMessage?.caption ||
        m.message.videoMessage?.caption ||
        '';

      if (!text.trim()) continue;

      const sender = jid.replace('@s.whatsapp.net', '').replace(/[^0-9]/g, '');
      const pushName = m.pushName || 'User';

      // Forward with BOTH field formats so the webhook always accepts it
      forwardToWebhook('messages.upsert', {
        userId,
        chatId: jid,
        sender,
        senderPhone: sender,
        pushName,
        text: text.trim(),
        message: text.trim(),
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
  const { userId, phoneNumber, force, ...customSettings } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  try {
    const session = await initSession(userId, { phoneNumber, force: !!force, ...customSettings });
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
    auto_view_status,
    autoLikeStatus,
    auto_like_status,
    statusLikeEmoji,
    status_like_emoji,
    autoCommentStatus,
    auto_comment_status,
    statusComments,
    status_comments,
    alwaysOnline,
    always_online,
  } = req.body;

  if (!userId) return res.status(400).json({ error: 'userId is required' });

  let session = sessions.get(String(userId));
  if (!session) {
    session = await initSession(String(userId), req.body);
  }

  if (autoReply !== undefined) session.settings.autoReply = !!autoReply;
  if (autoViewStatus !== undefined || auto_view_status !== undefined) {
    session.settings.autoViewStatus = Boolean(autoViewStatus ?? auto_view_status);
  }
  if (autoLikeStatus !== undefined || auto_like_status !== undefined) {
    session.settings.autoLikeStatus = Boolean(autoLikeStatus ?? auto_like_status);
  }
  if (statusLikeEmoji || status_like_emoji) {
    session.settings.statusLikeEmoji = statusLikeEmoji || status_like_emoji;
  }
  if (autoCommentStatus !== undefined || auto_comment_status !== undefined) {
    session.settings.autoCommentStatus = Boolean(autoCommentStatus ?? auto_comment_status);
  }
  if (statusComments || status_comments) {
    session.settings.statusComments = statusComments || status_comments;
  }
  if (alwaysOnline !== undefined || always_online !== undefined) {
    session.settings.alwaysOnline = Boolean(alwaysOnline ?? always_online);
    if (session.status === 'connected' && session.sock) {
      try {
        await session.sock.sendPresenceUpdate(session.settings.alwaysOnline ? 'available' : 'unavailable');
      } catch (_) {}
    }
  }

  res.json({ ok: true, settings: session.settings });
});

// MEDIA-AWARE MESSAGE SENDER (Supports in-chat MP3 Audio, MP4 Video, and Text)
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

    // 1. Audio / Music (MP3) in-chat delivery
    if (mediaType === 'audio' && mediaUrl) {
      console.log(`[message/send] sending audio to ${targetJid}: ${fileName || 'music.mp3'}`);
      await session.sock.sendMessage(targetJid, {
        audio: { url: mediaUrl },
        mimetype: 'audio/mp4',
        fileName: fileName ? (fileName.endsWith('.mp3') ? fileName : `${fileName}.mp3`) : 'music.mp3',
        ptt: false,
      });
      return res.json({ ok: true, mediaSent: true });
    }

    // 2. Video (MP4) in-chat delivery
    if (mediaType === 'video' && mediaUrl) {
      console.log(`[message/send] sending video to ${targetJid}: ${fileName || 'video.mp4'}`);
      await session.sock.sendMessage(targetJid, {
        video: { url: mediaUrl },
        mimetype: 'video/mp4',
        caption: text || undefined,
      });
      return res.json({ ok: true, mediaSent: true });
    }

    // 3. Regular text fallback
    if (text) {
      await session.sock.sendMessage(targetJid, { text });
      return res.json({ ok: true, mediaSent: false });
    }

    return res.status(400).json({ error: 'text or mediaUrl is required' });
  } catch (err) {
    console.error(`[message/send] error sending to ${chatId}:`, err);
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
