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

// Start WhatsApp session (supports QR code & Phone Pairing Code)
app.post('/session/start', verifySecret, async (req, res) => {
  const { userId, phoneNumber, autoViewStatus, autoLikeStatus, statusLikeEmoji, autoCommentStatus, statusComments } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  let session = sessions.get(userId);
  if (session && session.status === 'connected') {
    return res.json({ status: 'connected', phoneNumber: session.phoneNumber });
  }

  const userSettings = {
    userId,
    isActive: true,
    autoViewStatus: Boolean(autoViewStatus),
    autoLikeStatus: Boolean(autoLikeStatus),
    statusLikeEmoji: statusLikeEmoji || '💚',
    autoCommentStatus: Boolean(autoCommentStatus),
    statusComments: statusComments || '',
  };

  try {
    const userSessionDir = path.join(SESSIONS_DIR, userId);
    const { state, saveCreds } = await useMultiFileAuthState(userSessionDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      auth: state,
      printQRInTerminal: false,
    });

    session = {
      sock,
      status: 'starting',
      qrCode: null,
      pairingCode: null,
      phoneNumber: null,
      settings: userSettings,
    };
    sessions.set(userId, session);

    sock.ev.on('creds.update', saveCreds);

    let responded = false;

    // Handle pairing code if phone number was supplied
    if (phoneNumber && !sock.authState.creds.registered) {
      setTimeout(async () => {
        try {
          const cleanPhone = String(phoneNumber).replace(/[^0-9]/g, '');
          const code = await sock.requestPairingCode(cleanPhone);
          session.pairingCode = code;
          session.status = 'pairing';
          if (!responded) {
            responded = true;
            return res.json({ pairingCode: code, status: 'pairing' });
          }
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
          session.qrCode = qrDataUrl;
          session.status = 'qr';

          if (!responded) {
            responded = true;
            return res.json({ qrCode: qrDataUrl, status: 'qr' });
          }
        } catch (err) {
          console.error('QR generation error:', err);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        session.status = 'disconnected';

        if (!shouldReconnect) {
          sessions.delete(userId);
          if (fs.existsSync(userSessionDir)) {
            fs.rmSync(userSessionDir, { recursive: true, force: true });
          }
        }
      } else if (connection === 'open') {
        session.status = 'connected';
        session.qrCode = null;
        session.pairingCode = null;
        const jid = sock.user?.id || '';
        session.phoneNumber = jid.split(':')[0] || jid.split('@')[0];

        if (!responded) {
          responded = true;
          return res.json({ status: 'connected', phoneNumber: session.phoneNumber });
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages: upsertMessages, type }) => {
      if (type !== 'notify') return;

      for (const m of upsertMessages) {
        if (!m.message) continue;
        const remoteJid = m.key.remoteJid || '';
        const isFromMe = m.key.fromMe;

        // Auto Status handler (includes participant so Multi-Device views register)
        if (remoteJid === 'status@broadcast' && !isFromMe) {
          const s = session.settings;
          try {
            if (s.autoViewStatus) {
              await sock.readMessages([
                {
                  remoteJid: 'status@broadcast',
                  id: m.key.id,
                  participant: m.key.participant,
                },
              ]);
            }
            if (s.autoLikeStatus) {
              await sock.sendMessage(remoteJid, {
                react: { text: s.statusLikeEmoji || '💚', key: m.key },
              });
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

    // Fallback response if connection events take more than 10 seconds
    setTimeout(() => {
      if (!responded) {
        responded = true;
        res.json({
          status: session.status || 'starting',
          qrCode: session.qrCode,
          pairingCode: session.pairingCode,
        });
      }
    }, 10000);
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

// Send message to WhatsApp contact (supports Text, Audio Songs & Videos)
app.post('/message/send', verifySecret, async (req, res) => {
  const { userId, chatId, text, mediaUrl, mediaType, fileName } = req.body;
  const session = sessions.get(userId);

  if (!session || session.status !== 'connected' || !session.sock) {
    return res.status(400).json({ error: 'WhatsApp session not connected' });
  }

  try {
    // 1. Direct playable audio song (.mp3) in WhatsApp chat
    if (mediaUrl && mediaType === 'audio') {
      await session.sock.sendMessage(chatId, {
        audio: { url: mediaUrl },
        mimetype: 'audio/mp4',
        fileName: fileName || 'song.mp3',
        ptt: false, // plays as music track
      });
      return res.json({ ok: true, type: 'audio' });
    }

    // 2. Direct playable video (.mp4) in WhatsApp chat
    if (mediaUrl && mediaType === 'video') {
      await session.sock.sendMessage(chatId, {
        video: { url: mediaUrl },
        mimetype: 'video/mp4',
        caption: fileName || text || '',
      });
      return res.json({ ok: true, type: 'video' });
    }

    // 3. Regular text (AI chat, menus, etc.)
    await session.sock.sendMessage(chatId, { text });
    res.json({ ok: true, type: 'text' });
  } catch (err) {
    console.error('Send error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`NEST WhatsApp Baileys server running on port ${PORT}`);
});
