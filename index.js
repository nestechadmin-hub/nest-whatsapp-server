import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason
} from '@whiskeysockets/baileys';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET || 'nest_secret_2026';
const LOVABLE_WEBHOOK_URL = process.env.LOVABLE_WEBHOOK_URL;

// Store active sessions and their settings in memory
const sessions = new Map();

// Authentication middleware
const auth = (req, res, next) => {
  const secret = req.headers['x-api-secret'];
  if (secret !== API_SECRET) {
    return res.status(401).json({ error: 'Unauthorized secret' });
  }
  next();
};

// 1. Start session (supports both QR code and Phone Pairing Code)
app.post('/session/start', auth, async (req, res) => {
  const { userId, phoneNumber, autoViewStatus, autoLikeStatus, statusLikeEmoji, autoCommentStatus, statusComments } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId is required' });

  // Store user settings
  let sessionData = sessions.get(userId) || {};
  sessionData.settings = { autoViewStatus, autoLikeStatus, statusLikeEmoji, autoCommentStatus, statusComments };
  sessionData.connected = false;
  sessionData.qrCode = null;
  sessionData.pairingCode = null;
  sessions.set(userId, sessionData);

  try {
    const { state, saveCreds } = await useMultiFileAuthState(`./sessions/${userId}`);
    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false
    });

    sessionData.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    // If linking with phone number instead of QR code
    if (phoneNumber && !sock.authState.creds.registered) {
      setTimeout(async () => {
        try {
          const cleanPhone = phoneNumber.replace(/[^0-9]/g, '');
          const pairingCode = await sock.requestPairingCode(cleanPhone);
          sessionData.pairingCode = pairingCode;
        } catch (err) {
          console.error('Pairing code error:', err);
        }
      }, 3000);
    }

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        sessionData.qrCode = await QRCode.toDataURL(qr);
      }

      if (connection === 'close') {
        const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
        sessionData.connected = false;
        if (shouldReconnect) {
          // Reconnect logic
        }
      } else if (connection === 'open') {
        sessionData.connected = true;
        sessionData.qrCode = null;
        sessionData.pairingCode = null;
        console.log(`WhatsApp connected for user: ${userId}`);
      }
    });

    // Inbound messages & Status handling
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        const chatId = msg.key.remoteJid;

        // Auto Status handler
        if (chatId === 'status@broadcast') {
          const s = sessionData.settings || {};
          if (s.autoViewStatus) {
            await sock.readMessages([msg.key]);
          }
          if (s.autoLikeStatus) {
            await sock.sendMessage('status@broadcast', {
              react: { text: s.statusLikeEmoji || '❤️', key: msg.key }
            });
          }
          continue;
        }

        // Forward chat messages to your Lovable app's AI webhook
        if (!msg.key.fromMe && LOVABLE_WEBHOOK_URL) {
          const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text;
          if (text) {
            fetch(LOVABLE_WEBHOOK_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-secret': API_SECRET
              },
              body: JSON.stringify({
                userId,
                chatId,
                senderPhone: chatId.split('@')[0],
                message: text
              })
            }).catch(console.error);
          }
        }
      }
    });

    res.json({ success: true, message: 'Session starting' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Poll session status
app.get('/session/status/:userId', auth, (req, res) => {
  const session = sessions.get(req.params.userId);
  if (!session) return res.json({ connected: false });
  res.json({
    connected: !!session.connected,
    qrCode: session.qrCode,
    pairingCode: session.pairingCode
  });
});

// 3. Update automation settings
app.post('/session/settings', auth, (req, res) => {
  const { userId, ...settings } = req.body;
  const session = sessions.get(userId);
  if (session) session.settings = { ...session.settings, ...settings };
  res.json({ success: true });
});

// 4. Send outgoing WhatsApp message from Lovable AI
app.post('/message/send', auth, async (req, res) => {
  const { userId, chatId, text } = req.body;
  const session = sessions.get(userId);
  if (!session || !session.sock || !session.connected) {
    return res.status(400).json({ error: 'WhatsApp not connected' });
  }
  await session.sock.sendMessage(chatId, { text });
  res.json({ success: true });
});

app.listen(PORT, () => console.log(`Baileys server running on port ${PORT}`));
