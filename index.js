/**
 * NEST WhatsApp Baileys Automation Server
 * Supports: Multi-session QR/Pairing, Anti-Delete, View-Once Recovery,
 * Auto Status (View/Like/Comment), 24/7 Always Online, In-Chat Media Sender (.play).
 */

const express = require('express');
const cors = require('cors');
const qrcode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const baileys = require('@whiskeysockets/baileys');

const makeWASocket = baileys.default || baileys;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadContentFromMessage,
} = baileys;

const app = express();
app.use(cors());
app.use(express.json({ limit: '15mb' }));

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || '';
const LOVABLE_WEBHOOK_URL =
  process.env.LOVABLE_WEBHOOK_URL ||
  process.env.WEBHOOK_URL ||
  'https://nestwa.com/api/public/whatsapp-webhook';
const SESSIONS_DIR = process.env.SESSIONS_DIR || './sessions';

if (!fs.existsSync(SESSIONS_DIR)) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
}

// In-memory state per session
const sessions = new Map();

// Helper: Convert stream to buffer for media downloads
async function bufferFromStream(stream) {
  let buffer = Buffer.from([]);
  for await (const chunk of stream) {
    buffer = Buffer.concat([buffer, chunk]);
  }
  return buffer;
}

function getSessionPath(userId) {
  const safe = String(userId).replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(SESSIONS_DIR, safe);
}

function verifySecret(req, res, next) {
  if (!API_SECRET) return next();
  const incoming = req.headers['x-api-secret'] || req.query.secret;
  if (incoming !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid secret' });
  }
  next();
}

async function forwardToWebhook(event, payload) {
  if (!LOVABLE_WEBHOOK_URL) return;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const headers = { 'Content-Type': 'application/json' };
    if (API_SECRET) headers['x-api-secret'] = API_SECRET;

    const res = await fetch(LOVABLE_WEBHOOK_URL, {
      method: 'POST',
      headers,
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
  let sessionData = sessions.get(userId);

  // Force reset if requested
  if (options.force) {
    console.log(`[session ${userId}] force reset requested, wiping auth folder...`);
    if (sessionData) {
      if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
      if (sessionData.reconnectTimer) clearTimeout(sessionData.reconnectTimer);
      if (sessionData.sock) {
        try {
          sessionData.sock.ev.removeAllListeners();
          sessionData.sock.end(undefined);
        } catch (_) {}
      }
    }
    try {
      if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
      }
    } catch (_) {}
    sessions.delete(userId);
    sessionData = null;
  }

  // Return existing connected session
  if (sessionData && sessionData.status === 'connected' && !options.force) {
    return sessionData;
  }

  // Prevent duplicate concurrent starts
  if (sessionData && sessionData.isStarting) {
    return sessionData;
  }

  const defaultSettings = {
    autoReply: true,
    autoViewStatus: Boolean(options.autoViewStatus ?? options.auto_view_status ?? true),
    autoLikeStatus: Boolean(options.autoLikeStatus ?? options.auto_like_status ?? true),
    statusLikeEmoji: options.statusLikeEmoji || options.status_like_emoji || '❤️',
    autoCommentStatus: Boolean(options.autoCommentStatus ?? options.auto_comment_status ?? false),
    statusComments: options.statusComments || options.status_comments || 'Nice status! 🔥',
    alwaysOnline: Boolean(options.alwaysOnline ?? options.always_online ?? true),
    antiDelete: Boolean(options.antiDelete ?? options.anti_delete ?? false),
    viewOnceRecovery: Boolean(options.viewOnceRecovery ?? options.view_once_recovery ?? false),
  };

  if (!sessionData) {
    sessionData = {
      sock: null,
      qr: null,
      qrCode: null,
      pairingCode: null,
      phoneNumber: null,
      status: 'starting',
      settings: defaultSettings,
      presenceTimer: null,
      reconnectTimer: null,
      isStarting: false,
      messageCache: new Map(), // Caches recent messages for Anti-Delete (max 1000)
    };
    sessions.set(userId, sessionData);
  } else {
    sessionData.settings = { ...sessionData.settings, ...defaultSettings };
  }

  sessionData.isStarting = true;

  // Cleanly close any previous socket
  if (sessionData.sock) {
    try {
      sessionData.sock.ev.removeAllListeners();
      sessionData.sock.end(undefined);
    } catch (_) {}
    sessionData.sock = null;
  }

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();
    const logger = pino({ level: 'silent' });

    const sock = makeWASocket({
      version,
      logger,
      printQRInTerminal: false,
      auth: state,
      syncFullHistory: false,
    });

    sessionData.sock = sock;
    sessionData.isStarting = false;

    // Pairing code flow if phone number is provided
    if (options.phoneNumber && !state.creds?.registered) {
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

      if (qr) {
        try {
          const qrDataUrl = await qrcode.toDataURL(qr);
          sessionData.qr = qrDataUrl;
          sessionData.qrCode = qrDataUrl;
        } catch (_) {}
        if (!sessionData.pairingCode) {
          sessionData.status = 'awaiting_qr';
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        const isRegistered = Boolean(state.creds?.registered);

        console.log(`[session ${userId}] connection closed. code: ${statusCode}, registered: ${isRegistered}`);

        if (sessionData.presenceTimer) clearInterval(sessionData.presenceTimer);
        sessionData.presenceTimer = null;

        if (isLoggedOut) {
          console.log(`[session ${userId}] logged out, clearing session...`);
          sessionData.status = 'disconnected';
          sessionData.pairingCode = null;
          sessionData.qr = null;
          sessionData.qrCode = null;
          sessions.delete(userId);
          try {
            if (fs.existsSync(sessionDir)) {
              fs.rmSync(sessionDir, { recursive: true, force: true });
            }
          } catch (_) {}
          return;
        }

        // Auto-reconnect if registered
        if (isRegistered) {
          sessionData.status = 'reconnecting';
          if (sessionData.reconnectTimer) clearTimeout(sessionData.reconnectTimer);
          sessionData.reconnectTimer = setTimeout(() => {
            initSession(userId, { force: false }).catch((err) => {
              console.error(`[session ${userId}] reconnect error:`, err);
            });
          }, 3000);
        } else {
          sessionData.status = 'disconnected';
        }
      }

      if (connection === 'open') {
        console.log(`[session ${userId}] connected successfully!`);
        sessionData.status = 'connected';
        sessionData.qr = null;
        sessionData.qrCode = null;
        sessionData.pairingCode = null;

        const jid = sock.user?.id || '';
        sessionData.phoneNumber = jid.split(':')[0] || jid.split('@')[0];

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

    sock.ev.on('messages.upsert', async ({ messages: upsertMessages, type }) => {
      if (type !== 'notify') return;

      const myJid = sock.user?.id?.split(':')[0] + '@s.whatsapp.net';

      for (const m of upsertMessages) {
        if (!m.message) continue;
        const remoteJid = m.key.remoteJid || '';
        const isFromMe = m.key.fromMe;
        const senderJid = m.key.participant || remoteJid;
        const senderPhone = senderJid.split('@')[0].split(':')[0];

        // 1. AUTO STATUS HANDLER (View / Like / Comment)
        if (remoteJid === 'status@broadcast' && !isFromMe) {
          const s = sessionData.settings;
          try {
            if (s.autoViewStatus) {
              await sock.readMessages([m.key]);
            }
            if (s.autoLikeStatus) {
              await sock.sendMessage(
                remoteJid,
                { react: { text: s.statusLikeEmoji || '❤️', key: m.key } },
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

        // 2. ANTI-DELETE ENGINE
        // Detect revoke requests
        const protocolMsg = m.message?.protocolMessage;
        if (protocolMsg && (protocolMsg.type === 0 || protocolMsg.type === 'REVOKE')) {
          if (sessionData.settings.antiDelete) {
            const deletedId = protocolMsg.key?.id;
            const cached = sessionData.messageCache.get(deletedId);
            if (cached && myJid) {
              try {
                const timeStr = new Date(cached.timestamp).toLocaleTimeString();
                const alertHeader = `🚫 *[NEST Anti-Delete Recovery]*\n\n` +
                  `👤 *From:* +${cached.senderPhone}\n` +
                  `🕒 *Time:* ${timeStr}\n` +
                  `💬 *Chat:* ${cached.remoteJid.includes('@g.us') ? 'Group Chat' : 'Direct Chat'}`;

                if (cached.mediaBuffer) {
                  const sendOpts = {};
                  sendOpts[cached.mediaType] = cached.mediaBuffer;
                  sendOpts.caption = `${alertHeader}\n\n📄 *Caption:* ${cached.text || '(No caption)'}`;
                  await sock.sendMessage(myJid, sendOpts);
                } else if (cached.text) {
                  await sock.sendMessage(myJid, {
                    text: `${alertHeader}\n\n📝 *Deleted Message:* \n"${cached.text}"`,
                  });
                }
              } catch (err) {
                console.error('[anti-delete] failed to send alert:', err.message);
              }
            }
          }
          continue;
        }

        // 3. VIEW-ONCE RECOVERY
        const viewOnce =
          m.message?.viewOnceMessage?.message ||
          m.message?.viewOnceMessageV2?.message ||
          m.message?.viewOnceMessageV2Extension?.message;

        if (viewOnce && sessionData.settings.viewOnceRecovery && myJid && !isFromMe) {
          try {
            const mediaType = viewOnce.imageMessage
              ? 'image'
              : viewOnce.videoMessage
              ? 'video'
              : viewOnce.audioMessage
              ? 'audio'
              : null;

            if (mediaType) {
              const mediaObj = viewOnce[`${mediaType}Message`];
              const stream = await downloadContentFromMessage(mediaObj, mediaType);
              const buffer = await bufferFromStream(stream);

              const sendOpts = {};
              sendOpts[mediaType] = buffer;
              sendOpts.caption = `👁️ *[NEST View-Once Captured]*\n\n` +
                `👤 *Sender:* +${senderPhone}\n` +
                `💬 *Caption:* ${mediaObj.caption || '(None)'}`;

              await sock.sendMessage(myJid, sendOpts);
              console.log(`[view-once] recovered and forwarded ${mediaType} from +${senderPhone}`);
            }
          } catch (err) {
            console.error('[view-once] recovery failed:', err.message);
          }
        }

        // Extract text content
        const text =
          m.message?.conversation ||
          m.message?.extendedTextMessage?.text ||
          m.message?.imageMessage?.caption ||
          m.message?.videoMessage?.caption ||
          '';

        // Cache incoming messages for Anti-Delete (max 1000 items)
        if (m.key.id && !isFromMe) {
          if (sessionData.messageCache.size > 1000) {
            const oldestKey = sessionData.messageCache.keys().next().value;
            sessionData.messageCache.delete(oldestKey);
          }

          let mediaBuffer = null;
          let mediaType = null;
          try {
            if (m.message?.imageMessage) {
              mediaType = 'image';
              const s = await downloadContentFromMessage(m.message.imageMessage, 'image');
              mediaBuffer = await bufferFromStream(s);
            } else if (m.message?.videoMessage) {
              mediaType = 'video';
              const s = await downloadContentFromMessage(m.message.videoMessage, 'video');
              mediaBuffer = await bufferFromStream(s);
            }
          } catch (_) {}

          sessionData.messageCache.set(m.key.id, {
            text,
            mediaType,
            mediaBuffer,
            senderPhone,
            remoteJid,
            timestamp: Date.now(),
          });
        }

        // Skip bot's own outgoing messages and group messages from AI auto-reply
        if (isFromMe || remoteJid.endsWith('@g.us')) continue;
        if (!text) continue;

        // Forward user message to NEST AI assistant
        forwardToWebhook('message', {
          userId,
          chatId: remoteJid,
          sender: senderJid,
          senderPhone,
          text,
          message: text,
          pushName: m.pushName || senderPhone,
        });
      }
    });

    return sessionData;
  } catch (err) {
    sessionData.isStarting = false;
    throw err;
  }
}

// HEALTH CHECK
app.get('/', (req, res) => {
  res.json({
    name: 'Nest WhatsApp Automation Baileys Server',
    status: 'running',
    activeSessions: sessions.size,
    features: ['Anti-Delete', 'View-Once', 'Status-Automation', 'Always-Online', 'Media-Sender'],
    time: new Date().toISOString(),
  });
});

// START / LINK SESSION
app.post('/session/start', verifySecret, async (req, res) => {
  const { userId, phoneNumber, force, ...customSettings } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  try {
    const session = await initSession(userId, { phoneNumber, force: !!force, ...customSettings });
    res.json({
      ok: true,
      status: session.status,
      qr: session.qr,
      qrCode: session.qrCode,
      pairingCode: session.pairingCode,
    });
  } catch (err) {
    console.error(`[session/start] error:`, err);
    res.status(500).json({ error: err.message });
  }
});

function handleStatus(req, res) {
  const userId = req.query.userId || req.params.userId;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const session = sessions.get(String(userId));
  if (!session) {
    return res.json({ status: 'not_started', connected: false });
  }

  res.json({
    status: session.status,
    connected: session.status === 'connected',
    phoneNumber: session.phoneNumber,
    qr: session.qr,
    qrCode: session.qrCode,
    pairingCode: session.pairingCode,
  });
}

app.get('/session/status', verifySecret, handleStatus);
app.get('/session/status/:userId', verifySecret, handleStatus);

// UPDATE SETTINGS (Anti-delete, View-once, Always Online, Status Automation)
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
    antiDelete,
    anti_delete,
    viewOnceRecovery,
    view_once_recovery,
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
  if (antiDelete !== undefined || anti_delete !== undefined) {
    session.settings.antiDelete = Boolean(antiDelete ?? anti_delete);
  }
  if (viewOnceRecovery !== undefined || view_once_recovery !== undefined) {
    session.settings.viewOnceRecovery = Boolean(viewOnceRecovery ?? view_once_recovery);
  }

  res.json({ ok: true, settings: session.settings });
});

// MEDIA-AWARE SENDER (MP3 Audio, MP4 Video, and Text)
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

    if (mediaType === 'audio' && mediaUrl) {
      console.log(`[message/send] streaming audio to ${targetJid}: ${fileName || 'music.mp3'}`);
      
      // Download audio buffer to avoid Baileys remote streaming timeouts
      try {
        const audioFetch = await fetch(mediaUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
          signal: AbortSignal.timeout(90000),
        });
        if (audioFetch.ok) {
          const audioBuffer = Buffer.from(await audioFetch.arrayBuffer());
          await session.sock.sendMessage(targetJid, {
            audio: audioBuffer,
            mimetype: 'audio/mp4',
            fileName: fileName ? (fileName.endsWith('.mp3') ? fileName : `${fileName}.mp3`) : 'music.mp3',
            ptt: false,
          });
          return res.json({ ok: true, mediaSent: true });
        }
      } catch (e) {
        console.warn('[message/send] buffer fetch failed, falling back to direct URL:', e.message);
      }

      // Fallback to direct URL
      await session.sock.sendMessage(targetJid, {
        audio: { url: mediaUrl },
        mimetype: 'audio/mp4',
        fileName: fileName ? (fileName.endsWith('.mp3') ? fileName : `${fileName}.mp3`) : 'music.mp3',
        ptt: false,
      });
      return res.json({ ok: true, mediaSent: true });
    }

    if (mediaType === 'video' && mediaUrl) {
      console.log(`[message/send] sending video to ${targetJid}: ${fileName || 'video.mp4'}`);
      await session.sock.sendMessage(targetJid, {
        video: { url: mediaUrl },
        mimetype: 'video/mp4',
        caption: text || undefined,
      });
      return res.json({ ok: true, mediaSent: true });
    }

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

// LOGOUT
app.post('/session/logout', verifySecret, async (req, res) => {
  const { userId } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  const session = sessions.get(String(userId));
  if (session) {
    if (session.presenceTimer) clearInterval(session.presenceTimer);
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    try {
      if (session.sock) await session.sock.logout();
    } catch (_) {}
    sessions.delete(String(userId));
  }

  const sessionDir = getSessionPath(userId);
  if (fs.existsSync(sessionDir)) {
    try {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch (_) {}
  }

  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`NEST WhatsApp Baileys server running on port ${PORT}`);
});
