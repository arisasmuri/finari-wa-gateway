const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} = require('@whiskeysockets/baileys');
const express = require('express');
const session = require('express-session');
const QRCode = require('qrcode');
const qrcode = require('qrcode-terminal');
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(session({
  secret: 'finari-wa-gateway-v2',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

const PORT = process.env.PORT || 3001;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const APIKEYS_FILE = path.join(DATA_DIR, 'apikeys.json');

fs.ensureDirSync(DATA_DIR);

// =================== HELPERS ===================

function generateToken() {
  return 'wag-' + crypto.randomBytes(16).toString('hex');
}

function getConfig() {
  try { return fs.readJsonSync(CONFIG_FILE); } catch {
    const def = { dashboard_password: 'FinAri2026', base_url: 'https://wa-bot.arisasmuri.my.id' };
    fs.writeJsonSync(CONFIG_FILE, def, { spaces: 2 });
    return def;
  }
}

function saveConfig(data) { fs.writeJsonSync(CONFIG_FILE, data, { spaces: 2 }); }

function getDevices() {
  try { return fs.readJsonSync(DEVICES_FILE); } catch { return []; }
}

function saveDevices(devices) { fs.writeJsonSync(DEVICES_FILE, devices, { spaces: 2 }); }

function getLogs() {
  try { return fs.readJsonSync(LOGS_FILE); } catch { return []; }
}

function saveLogs(logs) { fs.writeJsonSync(LOGS_FILE, logs, { spaces: 2 }); }

function getApiKeys() {
  try { return fs.readJsonSync(APIKEYS_FILE); } catch { return []; }
}

function saveApiKeys(keys) { fs.writeJsonSync(APIKEYS_FILE, keys, { spaces: 2 }); }

function addLog(deviceId, type, from, message) {
  const logs = getLogs();
  logs.unshift({
    deviceId, type, from,
    message: String(message).substring(0, 300),
    time: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
    timestamp: Date.now()
  });
  if (logs.length > 500) logs.splice(500);
  saveLogs(logs);
}

// =================== BOT MANAGER ===================

const bots = {};

async function startBot(device) {
  const deviceId = device.id;
  const authDir = path.join(DATA_DIR, 'auth', deviceId);
  fs.ensureDirSync(authDir);

  if (bots[deviceId]?.sock) {
    try { bots[deviceId].sock.ev.removeAllListeners(); } catch {}
  }

  bots[deviceId] = { sock: null, isConnected: false, qrCode: null };

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version, auth: state, printQRInTerminal: false,
    browser: ['FinAri Gateway', 'Chrome', '120.0.0'],
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 10000,
    retryRequestDelayMs: 2000,
  });

  bots[deviceId].sock = sock;
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    const dev = getDevices().find(d => d.id === deviceId) || device;

    if (qr) {
      bots[deviceId].qrCode = qr;
      qrcode.generate(qr, { small: true });
      console.log(`[${deviceId}] QR Code generated`);
    }

    if (connection === 'close') {
      bots[deviceId].isConnected = false;
      bots[deviceId].qrCode = null;
      const errCode = (lastDisconnect?.error)?.output?.statusCode;
      const shouldReconnect = errCode !== DisconnectReason.loggedOut;
      console.log(`[${deviceId}] Disconnected (code: ${errCode}). Reconnect: ${shouldReconnect}`);

      // Notify webhook_connect semua API key yang subscribe device ini
      notifyConnectWebhooks(deviceId, 'disconnected');

      if (shouldReconnect) {
        const delay = errCode === 405 ? 30000 : 3000;
        console.log(`[${deviceId}] Reconnecting in ${delay/1000}s...`);
        setTimeout(() => startBot(getDevices().find(d => d.id === deviceId) || device), delay);
      }

    } else if (connection === 'open') {
      bots[deviceId].isConnected = true;
      bots[deviceId].qrCode = null;
      console.log(`✅ [${deviceId}] Connected!`);
      notifyConnectWebhooks(deviceId, 'connected');
    }
  });

  sock.ev.on('messages.upsert', async (m) => {
    try {
      if (m.type !== 'notify') return;
      const dev = getDevices().find(d => d.id === deviceId) || device;

      for (const msg of m.messages) {
        if (msg.key.fromMe && !dev.quick_reply) continue;
        const remoteJid = msg.key.remoteJid;
        if (!remoteJid) continue;
        const isGroup = remoteJid.endsWith('@g.us');
        if (isGroup && !dev.autoreply_group) continue;
        if (!isGroup && !dev.autoreply_personal && !msg.key.fromMe) continue;

        const sender = remoteJid;

        if (dev.auto_read && !dev.silent_read) {
          await sock.readMessages([msg.key]);
        }

        let textMessage = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
        let fileUrl = '';

        const imageMessage = msg.message?.imageMessage;
        if (imageMessage) {
          try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
              logger: console, reuploadRequest: sock.updateMediaMessage
            });
            const mimeType = imageMessage.mimetype || 'image/jpeg';
            fileUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
            if (!textMessage) textMessage = imageMessage.caption || '';
          } catch (err) { console.error(`[${deviceId}] Media error:`, err); }
        }

        let senderPn = msg.key.senderPn || msg.key.participantPn || '';
        if (!senderPn && sender?.endsWith('@lid') && sock.signalRepository?.lidMapping?.getPNForLID) {
          try { senderPn = await sock.signalRepository.lidMapping.getPNForLID(sender); } catch {}
        }

        const pushName = msg.pushName || '';
        const messageId = msg.key.id || '';

        addLog(deviceId, 'inbound', senderPn || sender, textMessage || '[gambar]');

        // Kirim ke semua webhook API key yang subscribe device ini
        const apiKeys = getApiKeys();
        const subscribers = apiKeys.filter(k => k.active && k.devices.includes(deviceId) && k.webhook_url);

        for (const key of subscribers) {
          fetch(key.webhook_url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ device: deviceId, sender, senderPn, pushName, messageId, message: textMessage, url: fileUrl })
          }).catch(err => console.error(`[${deviceId}] Webhook error (${key.name}):`, err.message));
        }
      }
    } catch (err) { console.error(`[${deviceId}] Upsert error:`, err); }
  });

  sock.ev.on('message-receipt.update', async (updates) => {
    const apiKeys = getApiKeys();
    const subscribers = apiKeys.filter(k => k.active && k.devices.includes(deviceId) && k.webhook_message_status);
    for (const update of updates) {
      for (const key of subscribers) {
        fetch(key.webhook_message_status, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device: deviceId, id: update.key.id, to: update.key.remoteJid, status: update.receipt.type, time: new Date().toISOString() })
        }).catch(() => {});
      }
    }
  });
}

function notifyConnectWebhooks(deviceId, status) {
  const apiKeys = getApiKeys();
  const subscribers = apiKeys.filter(k => k.active && k.devices.includes(deviceId) && k.webhook_connect);
  for (const key of subscribers) {
    fetch(key.webhook_connect, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: deviceId, status, time: new Date().toISOString() })
    }).catch(() => {});
  }
}

function stopBot(deviceId) {
  if (bots[deviceId]?.sock) {
    try { bots[deviceId].sock.ev.removeAllListeners(); bots[deviceId].sock.ws?.close(); } catch {}
  }
  delete bots[deviceId];
}

async function startAllBots() {
  const devices = getDevices();
  for (const device of devices) {
    if (device.active !== false) {
      console.log(`Starting bot: ${device.id} (${device.name})`);
      await startBot(device);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

// =================== MIDDLEWARE ===================

function requireLogin(req, res, next) {
  if (req.session.loggedIn) return next();
  res.redirect('/login');
}

function getStats() {
  const logs = getLogs();
  const devices = getDevices();
  const today = new Date(); today.setHours(0, 0, 0, 0);

  const chartData = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i); d.setHours(0, 0, 0, 0);
    const next = new Date(d); next.setDate(next.getDate() + 1);
    const label = d.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric' });
    const inbound = logs.filter(l => l.type === 'inbound' && l.timestamp >= d.getTime() && l.timestamp < next.getTime()).length;
    const outbound = logs.filter(l => l.type === 'outbound' && l.timestamp >= d.getTime() && l.timestamp < next.getTime()).length;
    chartData.push({ label, inbound, outbound });
  }

  return {
    totalDevices: devices.length,
    activeDevices: devices.filter(d => bots[d.id]?.isConnected).length,
    totalMessages: logs.length,
    todayMessages: logs.filter(l => l.timestamp >= today.getTime()).length,
    chartData
  };
}

// =================== LAYOUT ===================

function getLayout(title, content, activePage = '') {
  const stats = getStats();
  const apiKeys = getApiKeys();

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} — WA Gateway</title>
  <style>
    :root{--bg:#0a0c10;--surface:#13151a;--surface2:#1a1d24;--border:#252830;--border-hover:#353840;--text:#e2e4ea;--text-muted:#5c6070;--text-dim:#8b909e;--green:#22c55e;--green-dim:#16a34a;--green-bg:rgba(34,197,94,0.07);--red:#ef4444;--red-bg:rgba(239,68,68,0.07);--blue:#3b82f6;--blue-bg:rgba(59,130,246,0.07);--yellow:#f59e0b;--yellow-bg:rgba(245,158,11,0.07);--purple:#a855f7;--purple-bg:rgba(168,85,247,0.07);--radius:10px;--radius-sm:6px;--radius-lg:14px}
    *{box-sizing:border-box;margin:0;padding:0}
    body{background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',sans-serif;font-size:14px;line-height:1.5}
    a{text-decoration:none;color:inherit}
    ::-webkit-scrollbar{width:4px;height:4px}
    ::-webkit-scrollbar-thumb{background:var(--border-hover);border-radius:2px}
    .sidebar{position:fixed;top:0;left:0;width:230px;height:100vh;background:var(--surface);border-right:1px solid var(--border);display:flex;flex-direction:column;z-index:100}
    .sidebar-brand{padding:18px 16px;border-bottom:1px solid var(--border)}
    .brand-logo{display:flex;align-items:center;gap:10px}
    .brand-icon{width:34px;height:34px;background:var(--green-bg);border:1px solid rgba(34,197,94,0.3);border-radius:9px;display:flex;align-items:center;justify-content:center;font-size:17px}
    .brand-text{font-size:14px;font-weight:700;letter-spacing:-.3px}
    .brand-sub{font-size:11px;color:var(--text-muted);margin-top:1px}
    .sidebar-stats{padding:12px 16px;border-bottom:1px solid var(--border);display:grid;grid-template-columns:1fr 1fr;gap:8px}
    .ss{background:var(--surface2);border-radius:var(--radius-sm);padding:8px 10px}
    .ss-val{font-size:16px;font-weight:700}
    .ss-val.green{color:var(--green)}
    .ss-label{font-size:10px;color:var(--text-muted);margin-top:1px}
    .sidebar-nav{flex:1;padding:10px 8px;overflow-y:auto}
    .nav-label{font-size:10px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.8px;padding:6px 8px 4px}
    .nav-item{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:var(--radius-sm);color:var(--text-dim);font-size:13px;transition:all .15s;margin-bottom:1px}
    .nav-item:hover{background:var(--surface2);color:var(--text)}
    .nav-item.active{background:var(--green-bg);color:var(--green)}
    .nav-icon{font-size:14px;width:16px;text-align:center;flex-shrink:0}
    .nav-badge{margin-left:auto;background:var(--green);color:#000;font-size:10px;font-weight:700;padding:1px 6px;border-radius:999px}
    .sidebar-footer{padding:10px 8px;border-top:1px solid var(--border)}
    .sidebar-footer a{display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:var(--radius-sm);color:var(--text-muted);font-size:13px;transition:all .15s}
    .sidebar-footer a:hover{background:var(--red-bg);color:var(--red)}
    .main{margin-left:230px;min-height:100vh}
    .topbar{padding:14px 24px;border-bottom:1px solid var(--border);display:flex;align-items:center;justify-content:space-between;background:var(--surface);position:sticky;top:0;z-index:50}
    .topbar-title{font-size:15px;font-weight:600}
    .pill{display:inline-flex;align-items:center;gap:5px;padding:4px 10px;border-radius:999px;font-size:11px;font-weight:500}
    .pill-green{background:var(--green-bg);color:var(--green);border:1px solid rgba(34,197,94,0.25)}
    .pill-red{background:var(--red-bg);color:var(--red);border:1px solid rgba(239,68,68,0.25)}
    .pill-yellow{background:var(--yellow-bg);color:var(--yellow);border:1px solid rgba(245,158,11,0.25)}
    .pill-blue{background:var(--blue-bg);color:var(--blue);border:1px solid rgba(59,130,246,0.25)}
    .pill-dot{width:6px;height:6px;border-radius:50%;background:currentColor}
    .pill-dot.pulse{animation:pulse 1.5s infinite}
    @keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
    .content{padding:24px}
    .card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px}
    .card-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:16px}
    .card-title{font-size:11px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.6px}
    .gap-16{display:flex;flex-direction:column;gap:16px}
    .gap-12{display:flex;flex-direction:column;gap:12px}
    .grid-2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
    .grid-3{display:grid;grid-template-columns:1fr 1fr 1fr;gap:14px}
    .grid-4{display:grid;grid-template-columns:repeat(4,1fr);gap:14px}
    .stat-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px 18px}
    .stat-label{font-size:11px;color:var(--text-muted);margin-bottom:6px}
    .stat-value{font-size:24px;font-weight:800;letter-spacing:-.5px}
    .stat-value.green{color:var(--green)}
    .stat-value.red{color:var(--red)}
    .stat-value.blue{color:var(--blue)}
    .stat-value.yellow{color:var(--yellow)}
    .stat-value.purple{color:var(--purple)}
    .stat-sub{font-size:11px;color:var(--text-muted);margin-top:4px}
    .device-card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:16px;transition:border-color .2s}
    .device-card:hover{border-color:var(--border-hover)}
    .device-card.connected{border-color:rgba(34,197,94,0.25)}
    .device-header{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:12px}
    .device-name{font-size:14px;font-weight:600}
    .device-id{font-size:11px;color:var(--text-muted);font-family:monospace;margin-top:2px}
    .device-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--border)}
    .form-group{margin-bottom:14px}
    .form-group:last-child{margin-bottom:0}
    .field-label{display:block;font-size:11px;font-weight:500;color:var(--text-dim);margin-bottom:5px;letter-spacing:.2px}
    .field-hint{font-size:11px;color:var(--text-muted);margin-top:4px}
    input[type=text],input[type=password],input[type=url],input[type=tel],input[type=email],select,textarea{width:100%;padding:8px 11px;border-radius:var(--radius-sm);border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:13px;transition:border-color .15s;font-family:inherit}
    input:focus,select:focus,textarea:focus{outline:none;border-color:var(--green)}
    input::placeholder,textarea::placeholder{color:var(--text-muted)}
    input[readonly]{opacity:.6;cursor:default}
    select option{background:var(--surface2)}
    textarea{resize:vertical;min-height:80px}
    .btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:7px 14px;border-radius:var(--radius-sm);border:none;font-size:12px;font-weight:500;cursor:pointer;transition:all .15s;white-space:nowrap;font-family:inherit}
    .btn-primary{background:var(--green);color:#000}
    .btn-primary:hover{background:var(--green-dim)}
    .btn-danger{background:var(--red-bg);color:var(--red);border:1px solid rgba(239,68,68,0.25)}
    .btn-danger:hover{background:var(--red);color:#fff}
    .btn-secondary{background:var(--surface2);color:var(--text-dim);border:1px solid var(--border)}
    .btn-secondary:hover{border-color:var(--border-hover);color:var(--text)}
    .btn-blue{background:var(--blue-bg);color:var(--blue);border:1px solid rgba(59,130,246,0.25)}
    .btn-blue:hover{background:var(--blue);color:#fff}
    .btn-yellow{background:var(--yellow-bg);color:var(--yellow);border:1px solid rgba(245,158,11,0.25)}
    .btn-yellow:hover{background:var(--yellow);color:#000}
    .btn-purple{background:var(--purple-bg);color:var(--purple);border:1px solid rgba(168,85,247,0.25)}
    .btn-purple:hover{background:var(--purple);color:#fff}
    .btn-full{width:100%;padding:9px}
    .btn-sm{padding:5px 10px;font-size:11px}
    .toggle-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:12px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-sm);transition:all .15s}
    .toggle-row:hover{border-color:var(--border-hover)}
    .toggle-row.on{border-color:rgba(34,197,94,0.25);background:var(--green-bg)}
    .toggle-info .toggle-name{font-size:13px;font-weight:500}
    .toggle-info .toggle-desc{font-size:11px;color:var(--text-muted);margin-top:2px}
    .switch{position:relative;display:inline-block;width:40px;height:22px;flex-shrink:0}
    .switch input{opacity:0;width:0;height:0}
    .slider{position:absolute;cursor:pointer;inset:0;background:var(--border-hover);border-radius:22px;transition:.2s}
    .slider:before{content:"";position:absolute;width:16px;height:16px;left:3px;bottom:3px;background:#fff;border-radius:50%;transition:.2s}
    input:checked+.slider{background:var(--green)}
    input:checked+.slider:before{transform:translateX(18px)}
    .qr-wrap{display:flex;flex-direction:column;align-items:center;gap:14px;padding:20px}
    .qr-box{background:#fff;padding:10px;border-radius:10px}
    .qr-box img{display:block;width:180px;height:180px}
    .step-badge{display:inline-flex;align-items:center;padding:3px 10px;background:var(--surface2);border-radius:999px;font-size:11px;color:var(--text-muted);margin:3px}
    .table-wrap{overflow-x:auto}
    table{width:100%;border-collapse:collapse}
    th{text-align:left;padding:9px 12px;font-size:10px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;border-bottom:1px solid var(--border)}
    td{padding:10px 12px;border-bottom:1px solid var(--border);font-size:13px;vertical-align:middle}
    tr:last-child td{border-bottom:none}
    tr:hover td{background:var(--surface2)}
    .badge{display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:500}
    .badge-in{background:var(--blue-bg);color:var(--blue)}
    .badge-out{background:var(--green-bg);color:var(--green)}
    .alert{padding:10px 14px;border-radius:var(--radius-sm);font-size:13px;margin-bottom:16px}
    .alert-success{background:var(--green-bg);color:var(--green);border:1px solid rgba(34,197,94,0.25)}
    .alert-error{background:var(--red-bg);color:var(--red);border:1px solid rgba(239,68,68,0.25)}
    .chart-wrap{position:relative;height:160px;display:flex;align-items:flex-end;gap:6px;padding:0 4px}
    .chart-col{flex:1;display:flex;flex-direction:column;align-items:center;gap:3px;height:100%;justify-content:flex-end}
    .chart-bars{display:flex;gap:2px;align-items:flex-end;width:100%;justify-content:center}
    .chart-bar{border-radius:3px 3px 0 0;min-height:2px;transition:height .3s;width:10px}
    .chart-bar.inbound{background:var(--blue);opacity:.8}
    .chart-bar.outbound{background:var(--green);opacity:.8}
    .chart-label{font-size:10px;color:var(--text-muted);margin-top:4px}
    .chart-legend{display:flex;gap:12px;margin-top:10px}
    .legend-item{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--text-muted)}
    .legend-dot{width:8px;height:8px;border-radius:2px}
    .modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.6);z-index:200;display:none;align-items:center;justify-content:center;backdrop-filter:blur(2px)}
    .modal-overlay.show{display:flex}
    .modal{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-lg);padding:24px;width:100%;max-width:520px;max-height:90vh;overflow-y:auto}
    .modal-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:20px}
    .modal-title{font-size:15px;font-weight:600}
    .modal-close{background:none;border:none;color:var(--text-muted);cursor:pointer;font-size:18px;padding:2px 6px;border-radius:4px}
    .modal-close:hover{background:var(--surface2);color:var(--text)}
    .empty{text-align:center;padding:48px 24px;color:var(--text-muted)}
    .empty-icon{font-size:36px;margin-bottom:10px;opacity:.5}
    .empty-title{font-size:14px;font-weight:500;color:var(--text-dim);margin-bottom:4px}
    .connected-banner{display:flex;align-items:center;gap:12px;padding:14px 16px;background:var(--green-bg);border:1px solid rgba(34,197,94,0.2);border-radius:var(--radius)}
    .connected-banner h4{font-size:13px;font-weight:600;color:var(--green)}
    .connected-banner p{font-size:11px;color:var(--text-muted);margin-top:1px}
    .api-info-box{background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-sm);padding:14px;margin-bottom:12px}
    .api-info-label{font-size:10px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px}
    .api-info-value{display:flex;align-items:center;gap:8px}
    .api-info-value input{flex:1;font-family:monospace;font-size:12px;background:var(--surface2);border-color:var(--border)}
    .copy-btn{flex-shrink:0;padding:5px 10px;font-size:11px}
    .checkbox-group{display:flex;flex-direction:column;gap:8px}
    .checkbox-item{display:flex;align-items:center;gap:8px;padding:8px 10px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-sm);cursor:pointer;transition:all .15s}
    .checkbox-item:hover{border-color:var(--border-hover)}
    .checkbox-item input[type=checkbox]{width:14px;height:14px;cursor:pointer;accent-color:var(--green)}
    .checkbox-item.checked{border-color:rgba(34,197,94,0.25);background:var(--green-bg)}
    .checkbox-label{font-size:13px}
    .checkbox-sub{font-size:11px;color:var(--text-muted)}
    @media(max-width:768px){.sidebar{transform:translateX(-100%)}.main{margin-left:0}.grid-2,.grid-3,.grid-4{grid-template-columns:1fr}}
  </style>
  <script>
    function copyText(id) {
      const el = document.getElementById(id);
      navigator.clipboard.writeText(el.value).then(() => {
        const btn = el.nextElementSibling;
        const orig = btn.textContent;
        btn.textContent = '✓ Copied';
        setTimeout(() => btn.textContent = orig, 1500);
      });
    }
    function toggleCheck(el) {
      el.closest('.checkbox-item').classList.toggle('checked', el.checked);
    }
  </script>
</head>
<body>
  <div class="sidebar">
    <div class="sidebar-brand">
      <div class="brand-logo">
        <div class="brand-icon">📱</div>
        <div>
          <div class="brand-text">WA Gateway</div>
          <div class="brand-sub">FinAri AI System v2</div>
        </div>
      </div>
    </div>
    <div class="sidebar-stats">
      <div class="ss"><div class="ss-val green">${stats.activeDevices}/${stats.totalDevices}</div><div class="ss-label">Device Online</div></div>
      <div class="ss"><div class="ss-val">${stats.todayMessages}</div><div class="ss-label">Pesan Hari Ini</div></div>
    </div>
    <nav class="sidebar-nav">
      <div class="nav-label">Menu</div>
      <a href="/" class="nav-item ${activePage==='dashboard'?'active':''}"><span class="nav-icon">⊞</span> Dashboard</a>
      <a href="/devices" class="nav-item ${activePage==='devices'?'active':''}">
        <span class="nav-icon">📱</span> Devices
        ${stats.totalDevices>0?`<span class="nav-badge">${stats.totalDevices}</span>`:''}
      </a>
      <a href="/apikeys" class="nav-item ${activePage==='apikeys'?'active':''}">
        <span class="nav-icon">🔑</span> API Keys
        ${apiKeys.length>0?`<span class="nav-badge">${apiKeys.length}</span>`:''}
      </a>
      <a href="/logs" class="nav-item ${activePage==='logs'?'active':''}"><span class="nav-icon">≡</span> Log Pesan</a>
      <a href="/send" class="nav-item ${activePage==='send'?'active':''}"><span class="nav-icon">↗</span> Kirim Pesan</a>
      <a href="/settings" class="nav-item ${activePage==='settings'?'active':''}"><span class="nav-icon">⚙</span> Pengaturan</a>
    </nav>
    <div class="sidebar-footer">
      <a href="/logout"><span>⎋</span> Logout</a>
    </div>
  </div>
  <div class="main">
    <div class="topbar">
      <span class="topbar-title">${title}</span>
      <span class="pill ${stats.activeDevices>0?'pill-green':'pill-red'}">
        <span class="pill-dot ${stats.activeDevices>0?'pulse':''}"></span>
        ${stats.activeDevices>0?`${stats.activeDevices} Online`:'Semua Offline'}
      </span>
    </div>
    <div class="content">${content}</div>
  </div>
</body>
</html>`;
}

// =================== ROUTES ===================

app.get('/login', (req, res) => {
  if (req.session.loggedIn) return res.redirect('/');
  res.send(`<!DOCTYPE html>
<html lang="id"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Login — WA Gateway</title>
<style>*{box-sizing:border-box;margin:0;padding:0}body{background:#0a0c10;display:flex;justify-content:center;align-items:center;min-height:100vh;font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',sans-serif}.wrap{width:100%;max-width:340px;padding:20px}.brand{text-align:center;margin-bottom:28px}.brand-icon{width:50px;height:50px;background:rgba(34,197,94,0.08);border:1px solid rgba(34,197,94,0.25);border-radius:14px;display:flex;align-items:center;justify-content:center;font-size:22px;margin:0 auto 12px}.brand h1{font-size:19px;font-weight:700;color:#e2e4ea;letter-spacing:-.3px}.brand p{font-size:12px;color:#5c6070;margin-top:4px}.card{background:#13151a;border:1px solid #252830;border-radius:12px;padding:22px}.error{background:rgba(239,68,68,0.07);border:1px solid rgba(239,68,68,0.25);color:#ef4444;padding:9px 12px;border-radius:6px;font-size:12px;margin-bottom:14px}label{display:block;font-size:11px;font-weight:500;color:#8b909e;margin-bottom:5px}input{width:100%;padding:9px 11px;background:#0a0c10;border:1px solid #252830;border-radius:6px;color:#e2e4ea;font-size:13px;transition:border-color .15s;margin-bottom:14px;font-family:inherit}input:focus{outline:none;border-color:#22c55e}button{width:100%;padding:9px;background:#22c55e;color:#000;border:none;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit}button:hover{background:#16a34a}</style>
</head><body><div class="wrap">
  <div class="brand"><div class="brand-icon">📱</div><h1>WA Gateway</h1><p>FinAri AI System v2</p></div>
  <div class="card">
    ${req.query.error?'<div class="error">Password salah, silakan coba lagi.</div>':''}
    <form method="POST" action="/login">
      <label>Password</label>
      <input type="password" name="password" placeholder="Masukkan password" autofocus />
      <button type="submit">Masuk</button>
    </form>
  </div>
</div></body></html>`);
});

app.post('/login', (req, res) => {
  const config = getConfig();
  if (req.body.password === config.dashboard_password) { req.session.loggedIn = true; res.redirect('/'); }
  else res.redirect('/login?error=1');
});

app.get('/logout', (req, res) => { req.session.destroy(); res.redirect('/login'); });

// DASHBOARD
app.get('/', requireLogin, (req, res) => {
  const stats = getStats();
  const logs = getLogs();
  const devices = getDevices();
  const apiKeys = getApiKeys();
  const maxVal = Math.max(...stats.chartData.map(d => Math.max(d.inbound, d.outbound)), 1);

  const content = `
    <div class="gap-16">
      <div class="grid-4">
        <div class="stat-card"><div class="stat-label">Total Device</div><div class="stat-value purple">${stats.totalDevices}</div><div class="stat-sub">Terdaftar</div></div>
        <div class="stat-card"><div class="stat-label">Device Online</div><div class="stat-value green">${stats.activeDevices}</div><div class="stat-sub">Terhubung</div></div>
        <div class="stat-card"><div class="stat-label">Pesan Hari Ini</div><div class="stat-value blue">${stats.todayMessages}</div><div class="stat-sub">Masuk + Keluar</div></div>
        <div class="stat-card"><div class="stat-label">Total Pesan</div><div class="stat-value yellow">${stats.totalMessages}</div><div class="stat-sub">Semua waktu</div></div>
      </div>
      <div class="grid-2">
        <div class="card">
          <div class="card-header"><span class="card-title">Statistik 7 Hari Terakhir</span></div>
          <div class="chart-wrap">
            ${stats.chartData.map(d=>`
              <div class="chart-col">
                <div class="chart-bars">
                  <div class="chart-bar inbound" style="height:${Math.round((d.inbound/maxVal)*140)}px" title="Masuk: ${d.inbound}"></div>
                  <div class="chart-bar outbound" style="height:${Math.round((d.outbound/maxVal)*140)}px" title="Keluar: ${d.outbound}"></div>
                </div>
                <div class="chart-label">${d.label}</div>
              </div>`).join('')}
          </div>
          <div class="chart-legend">
            <div class="legend-item"><div class="legend-dot" style="background:var(--blue)"></div> Masuk</div>
            <div class="legend-item"><div class="legend-dot" style="background:var(--green)"></div> Keluar</div>
          </div>
        </div>
        <div class="card">
          <div class="card-header"><span class="card-title">Status Device</span><a href="/devices"><button class="btn btn-secondary btn-sm">Kelola</button></a></div>
          ${devices.length===0?`<div class="empty"><div class="empty-icon">📱</div><div class="empty-title">Belum ada device</div></div>`:`
          <div class="gap-12">
            ${devices.map(d=>{const bot=bots[d.id];const connected=bot?.isConnected;
              return `<div style="display:flex;align-items:center;justify-content:space-between;padding:10px 12px;background:var(--surface2);border-radius:var(--radius-sm);border:1px solid ${connected?'rgba(34,197,94,0.2)':'var(--border)'}">
                <div><div style="font-size:13px;font-weight:500">${d.name}</div><div style="font-size:11px;color:var(--text-muted);font-family:monospace">${d.id}</div></div>
                <span class="pill ${connected?'pill-green':'pill-red'}"><span class="pill-dot ${connected?'pulse':''}"></span>${connected?'Online':'Offline'}</span>
              </div>`;}).join('')}
          </div>`}
        </div>
      </div>
      <div class="card">
        <div class="card-header"><span class="card-title">Log Terbaru</span><a href="/logs"><button class="btn btn-secondary btn-sm">Lihat Semua</button></a></div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Device</th><th>Tipe</th><th>Nomor</th><th>Pesan</th><th>Waktu</th></tr></thead>
            <tbody>
              ${logs.slice(0,8).map(l=>`
                <tr>
                  <td style="font-family:monospace;font-size:11px;color:var(--text-muted)">${l.deviceId}</td>
                  <td><span class="badge ${l.type==='inbound'?'badge-in':'badge-out'}">${l.type==='inbound'?'↙ Masuk':'↗ Keluar'}</span></td>
                  <td style="color:var(--text-muted);font-family:monospace;font-size:12px">${l.from}</td>
                  <td style="max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${l.message}</td>
                  <td style="color:var(--text-muted);font-size:11px;white-space:nowrap">${l.time}</td>
                </tr>`).join('')||'<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:24px">Belum ada log</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;
  res.send(getLayout('Dashboard', content, 'dashboard'));
});

// DEVICES
app.get('/devices', requireLogin, async (req, res) => {
  const devices = getDevices();
  const config = getConfig();
  const baseUrl = config.base_url || 'https://wa-bot.arisasmuri.my.id';

  const deviceCards = await Promise.all(devices.map(async d => {
    const bot = bots[d.id];
    const connected = bot?.isConnected;
    const hasQR = bot?.qrCode;
    let qrImage = '';
    if (hasQR) { try { qrImage = await QRCode.toDataURL(bot.qrCode); } catch {} }

    return `
      <div class="device-card ${connected?'connected':''}">
        <div class="device-header">
          <div>
            <div class="device-name">${d.name}</div>
            <div class="device-id">${d.id}</div>
          </div>
          <span class="pill ${connected?'pill-green':hasQR?'pill-yellow':'pill-red'}">
            <span class="pill-dot ${connected?'pulse':''}"></span>
            ${connected?'Online':hasQR?'Scan QR':'Offline'}
          </span>
        </div>

        ${connected?`
          <div class="connected-banner">
            <span style="font-size:20px">✓</span>
            <div><h4>WhatsApp Terhubung</h4><p>Bot aktif dan siap menerima pesan</p></div>
          </div>
        `:hasQR&&qrImage?`
          <div class="qr-wrap">
            <div class="qr-box"><img src="${qrImage}" /></div>
            <div style="text-align:center">
              <p style="font-size:12px;font-weight:600;margin-bottom:6px">Scan QR Code dengan WhatsApp</p>
              <div>
                <span class="step-badge">1. Buka WA</span>
                <span class="step-badge">2. Perangkat Tertaut</span>
                <span class="step-badge">3. Scan QR</span>
              </div>
              <p style="font-size:11px;color:var(--yellow);margin-top:8px">QR expired ~60 detik</p>
            </div>
          </div>
          <script>setTimeout(()=>location.reload(),30000)</script>
        `:`
          <div style="text-align:center;padding:20px;color:var(--text-muted);font-size:12px">
            Memuat... <a href="/devices" style="color:var(--green)">Refresh</a>
            <script>setTimeout(()=>location.reload(),5000)</script>
          </div>
        `}

        <div class="device-actions">
          <a href="/devices/${d.id}/settings"><button class="btn btn-secondary btn-sm">⚙ Pengaturan</button></a>
          ${connected
            ?`<a href="/devices/${d.id}/disconnect"><button class="btn btn-yellow btn-sm">↺ Disconnect</button></a>`
            :`<a href="/devices/${d.id}/reconnect"><button class="btn btn-blue btn-sm">↻ Reconnect</button></a>`}
          <a href="/devices/${d.id}/delete" onclick="return confirm('Hapus device ${d.name}?')"><button class="btn btn-danger btn-sm">✕ Hapus</button></a>
        </div>
      </div>`;
  }));

  const content = `
    ${req.query.added?'<div class="alert alert-success">✓ Device berhasil ditambahkan.</div>':''}
    ${req.query.deleted?'<div class="alert alert-success">✓ Device berhasil dihapus.</div>':''}
    <div class="gap-16">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <div style="font-size:13px;color:var(--text-muted)">${devices.length} device terdaftar</div>
        <button class="btn btn-primary" onclick="document.getElementById('modal-add').classList.add('show')">+ Tambah Device</button>
      </div>
      ${devices.length===0?`<div class="card"><div class="empty"><div class="empty-icon">📱</div><div class="empty-title">Belum ada device</div><p style="font-size:12px">Klik tombol Tambah Device untuk mendaftarkan nomor WA</p></div></div>`:`<div class="grid-2">${deviceCards.join('')}</div>`}
    </div>

    <div class="modal-overlay" id="modal-add">
      <div class="modal">
        <div class="modal-header">
          <span class="modal-title">Tambah Device Baru</span>
          <button class="modal-close" onclick="document.getElementById('modal-add').classList.remove('show')">✕</button>
        </div>
        <form method="POST" action="/devices/add">
          <div class="form-group">
            <label class="field-label">Nama Device</label>
            <input type="text" name="name" placeholder="Contoh: FinAri Utama" required />
          </div>
          <div class="form-group">
            <label class="field-label">ID Device</label>
            <input type="text" name="id" placeholder="Contoh: bot-utama" required pattern="[a-z0-9-]+" />
            <p class="field-hint">Huruf kecil, angka, strip saja</p>
          </div>
          <button type="submit" class="btn btn-primary btn-full" style="margin-top:4px">Tambah Device</button>
        </form>
      </div>
    </div>`;

  res.send(getLayout('Devices', content, 'devices'));
});

app.post('/devices/add', requireLogin, (req, res) => {
  const devices = getDevices();
  const id = req.body.id.toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (devices.find(d => d.id === id)) return res.redirect('/devices?error=exists');
  const newDevice = {
    id, name: req.body.name, active: true,
    auto_read: false, silent_read: false,
    autoreply_personal: true, autoreply_group: false,
    quick_reply: false, autodelete_message: false,
    createdAt: new Date().toISOString()
  };
  devices.push(newDevice);
  saveDevices(devices);
  startBot(newDevice);
  res.redirect('/devices?added=1');
});

app.get('/devices/:id/settings', requireLogin, (req, res) => {
  const devices = getDevices();
  const device = devices.find(d => d.id === req.params.id);
  if (!device) return res.redirect('/devices');
  const config = getConfig();
  const baseUrl = config.base_url || 'https://wa-bot.arisasmuri.my.id';

  const toggle = (name, label, desc) => `
    <label style="display:block;cursor:pointer">
      <div class="toggle-row ${device[name]?'on':''}" id="row-${name}">
        <div class="toggle-info"><div class="toggle-name">${label}</div><div class="toggle-desc">${desc}</div></div>
        <label class="switch">
          <input type="checkbox" name="${name}" ${device[name]?'checked':''} onchange="document.getElementById('row-'+this.name).classList.toggle('on',this.checked)">
          <span class="slider"></span>
        </label>
      </div>
    </label>`;

  const content = `
    ${req.query.saved?'<div class="alert alert-success">✓ Pengaturan device berhasil disimpan.</div>':''}
    <div style="margin-bottom:16px"><a href="/devices" style="color:var(--text-muted);font-size:13px">← Kembali ke Devices</a></div>
    <div class="gap-16">

      <div class="card">
        <div class="card-header"><span class="card-title">Informasi Integrasi</span></div>
        <p style="font-size:12px;color:var(--text-muted);margin-bottom:14px">Gunakan URL dan token ini untuk menghubungkan sistem eksternal ke device <strong>${device.name}</strong>.</p>

        <div class="api-info-box">
          <div class="api-info-label">Endpoint Kirim Pesan</div>
          <div class="api-info-value">
            <input type="text" id="url-${device.id}" value="${baseUrl}/send" readonly />
            <button class="btn btn-secondary copy-btn" onclick="copyText('url-${device.id}')">Copy</button>
          </div>
          <p style="font-size:11px;color:var(--text-muted);margin-top:6px">Method: POST · Content-Type: application/json</p>
        </div>

        <div style="background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-sm);padding:14px;margin-bottom:12px">
          <div style="font-size:10px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px">Contoh Request Body</div>
          <pre style="font-size:12px;color:var(--text-dim);font-family:monospace;white-space:pre-wrap">{
  "device": "${device.id}",
  "number": "628123456789",
  "message": "Halo dari sistem kamu!",
  "Authorization": "Bearer &lt;API_KEY&gt;"
}</pre>
        </div>

        <div style="font-size:12px;color:var(--text-muted)">
          💡 Untuk mengatur API Key dan webhook, pergi ke halaman <a href="/apikeys" style="color:var(--green)">API Keys</a>.
        </div>
      </div>

      <form method="POST" action="/devices/${device.id}/settings">
        <div class="card">
          <div class="card-header"><span class="card-title">Informasi Device</span></div>
          <div class="form-group">
            <label class="field-label">Nama Device</label>
            <input type="text" name="name" value="${device.name}" required />
          </div>
        </div>

        <div class="card" style="margin-top:14px">
          <div class="card-header"><span class="card-title">Perilaku Bot</span></div>
          <div class="grid-2">
            ${toggle('auto_read','Auto Read','Otomatis tandai pesan sebagai sudah dibaca')}
            ${toggle('silent_read','Silent Read','Baca pesan tanpa menandai sudah dibaca')}
            ${toggle('autoreply_personal','Autoreply Personal','Aktifkan autoreply untuk chat personal')}
            ${toggle('autoreply_group','Autoreply Group','Aktifkan autoreply untuk grup')}
            ${toggle('quick_reply','Quick Reply','Balas pesan dari nomor sendiri')}
            ${toggle('autodelete_message','Autodelete Message','Hapus riwayat pesan setelah diproses')}
          </div>
        </div>

        <button type="submit" class="btn btn-primary btn-full" style="margin-top:14px">Simpan Pengaturan</button>
      </form>
    </div>`;

  res.send(getLayout(`Pengaturan — ${device.name}`, content, 'devices'));
});

app.post('/devices/:id/settings', requireLogin, (req, res) => {
  const devices = getDevices();
  const idx = devices.findIndex(d => d.id === req.params.id);
  if (idx === -1) return res.redirect('/devices');
  devices[idx] = {
    ...devices[idx],
    name: req.body.name || devices[idx].name,
    auto_read: req.body.auto_read === 'on',
    silent_read: req.body.silent_read === 'on',
    autoreply_personal: req.body.autoreply_personal === 'on',
    autoreply_group: req.body.autoreply_group === 'on',
    quick_reply: req.body.quick_reply === 'on',
    autodelete_message: req.body.autodelete_message === 'on',
  };
  saveDevices(devices);
  res.redirect(`/devices/${req.params.id}/settings?saved=1`);
});

app.get('/devices/:id/disconnect', requireLogin, async (req, res) => {
  const deviceId = req.params.id;
  if (bots[deviceId]?.sock) { try { await bots[deviceId].sock.logout(); } catch {} }
  if (bots[deviceId]) { bots[deviceId].isConnected = false; bots[deviceId].qrCode = null; }
  await fs.remove(path.join(DATA_DIR, 'auth', deviceId));
  const device = getDevices().find(d => d.id === deviceId);
  if (device) setTimeout(() => startBot(device), 2000);
  res.redirect('/devices');
});

app.get('/devices/:id/reconnect', requireLogin, async (req, res) => {
  const device = getDevices().find(d => d.id === req.params.id);
  if (device) { stopBot(req.params.id); setTimeout(() => startBot(device), 1000); }
  res.redirect('/devices');
});

app.get('/devices/:id/delete', requireLogin, async (req, res) => {
  const deviceId = req.params.id;
  stopBot(deviceId);
  await fs.remove(path.join(DATA_DIR, 'auth', deviceId));
  saveDevices(getDevices().filter(d => d.id !== deviceId));
  res.redirect('/devices?deleted=1');
});

// API KEYS
app.get('/apikeys', requireLogin, (req, res) => {
  const apiKeys = getApiKeys();
  const devices = getDevices();

  const keyCards = apiKeys.map(k => {
    const deviceNames = k.devices.map(id => {
      const d = devices.find(dev => dev.id === id);
      return d ? `<span class="pill pill-blue" style="font-size:10px;padding:2px 7px">${d.name}</span>` : '';
    }).join(' ');

    return `
      <div class="card" style="border-left:3px solid ${k.active?'var(--green)':'var(--border)'}">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px">
          <div>
            <div style="font-size:14px;font-weight:600">${k.name}</div>
            <div style="font-size:11px;color:var(--text-muted);margin-top:2px">Dibuat: ${new Date(k.createdAt).toLocaleDateString('id-ID')}</div>
          </div>
          <span class="pill ${k.active?'pill-green':'pill-red'}">${k.active?'Aktif':'Nonaktif'}</span>
        </div>

        <div class="api-info-box">
          <div class="api-info-label">API Token</div>
          <div class="api-info-value">
            <input type="text" id="token-${k.id}" value="${k.token}" readonly />
            <button class="btn btn-secondary copy-btn" onclick="copyText('token-${k.id}')">Copy</button>
          </div>
        </div>

        ${k.webhook_url?`
          <div style="font-size:11px;color:var(--text-muted);margin-bottom:8px">
            🔗 Webhook: <span style="font-family:monospace">${k.webhook_url}</span>
          </div>`:''}

        <div style="margin-bottom:12px">
          <div style="font-size:10px;font-weight:600;color:var(--text-muted);text-transform:uppercase;letter-spacing:.5px;margin-bottom:6px">Device yang bisa diakses</div>
          <div>${deviceNames || '<span style="font-size:12px;color:var(--text-muted)">Belum ada device</span>'}</div>
        </div>

        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <a href="/apikeys/${k.id}/settings"><button class="btn btn-secondary btn-sm">⚙ Edit</button></a>
          <a href="/apikeys/${k.id}/regenerate" onclick="return confirm('Generate token baru? Token lama tidak bisa dipakai lagi.')"><button class="btn btn-purple btn-sm">↻ Generate Token Baru</button></a>
          <a href="/apikeys/${k.id}/toggle"><button class="btn ${k.active?'btn-yellow':'btn-blue'} btn-sm">${k.active?'⏸ Nonaktifkan':'▶ Aktifkan'}</button></a>
          <a href="/apikeys/${k.id}/delete" onclick="return confirm('Hapus API Key ${k.name}?')"><button class="btn btn-danger btn-sm">✕ Hapus</button></a>
        </div>
      </div>`;
  });

  const content = `
    ${req.query.added?'<div class="alert alert-success">✓ API Key berhasil dibuat.</div>':''}
    ${req.query.saved?'<div class="alert alert-success">✓ API Key berhasil diupdate.</div>':''}
    ${req.query.deleted?'<div class="alert alert-success">✓ API Key berhasil dihapus.</div>':''}
    ${req.query.regenerated?'<div class="alert alert-success">✓ Token baru berhasil digenerate.</div>':''}
    <div class="gap-16">
      <div style="display:flex;align-items:center;justify-content:space-between">
        <div style="font-size:13px;color:var(--text-muted)">${apiKeys.length} API Key terdaftar</div>
        <button class="btn btn-primary" onclick="document.getElementById('modal-add').classList.add('show')">+ Buat API Key</button>
      </div>
      ${apiKeys.length===0?`
        <div class="card">
          <div class="empty">
            <div class="empty-icon">🔑</div>
            <div class="empty-title">Belum ada API Key</div>
            <p style="font-size:12px">Buat API Key untuk menghubungkan sistem eksternal ke WA Gateway</p>
          </div>
        </div>`:`<div class="gap-16">${keyCards.join('')}</div>`}
    </div>

    <div class="modal-overlay" id="modal-add">
      <div class="modal">
        <div class="modal-header">
          <span class="modal-title">Buat API Key Baru</span>
          <button class="modal-close" onclick="document.getElementById('modal-add').classList.remove('show')">✕</button>
        </div>
        <form method="POST" action="/apikeys/add">
          <div class="form-group">
            <label class="field-label">Nama Sistem</label>
            <input type="text" name="name" placeholder="Contoh: FinAri, Collector System" required />
            <p class="field-hint">Nama untuk identifikasi sistem yang menggunakan key ini</p>
          </div>
          <div class="form-group">
            <label class="field-label">Webhook URL — Pesan Masuk</label>
            <input type="url" name="webhook_url" placeholder="https://domain.com/api/whatsapp/webhook" />
            <p class="field-hint">Pesan masuk dari device yang dipilih akan dikirim ke sini</p>
          </div>
          <div class="form-group">
            <label class="field-label">Webhook Connect</label>
            <input type="url" name="webhook_connect" placeholder="https://domain.com/api/whatsapp/connect" />
          </div>
          <div class="form-group">
            <label class="field-label">Webhook Message Status</label>
            <input type="url" name="webhook_message_status" placeholder="https://domain.com/api/whatsapp/status" />
          </div>
          <div class="form-group">
            <label class="field-label">Device yang Bisa Diakses</label>
            <div class="checkbox-group">
              ${devices.length===0?'<p style="font-size:12px;color:var(--text-muted)">Belum ada device. Tambah device dulu.</p>':
                devices.map(d=>`
                  <label class="checkbox-item">
                    <input type="checkbox" name="devices" value="${d.id}" onchange="toggleCheck(this)" />
                    <div>
                      <div class="checkbox-label">${d.name}</div>
                      <div class="checkbox-sub">${d.id}</div>
                    </div>
                  </label>`).join('')}
            </div>
          </div>
          <button type="submit" class="btn btn-primary btn-full" style="margin-top:4px">Buat API Key</button>
        </form>
      </div>
    </div>`;

  res.send(getLayout('API Keys', content, 'apikeys'));
});

app.post('/apikeys/add', requireLogin, (req, res) => {
  const apiKeys = getApiKeys();
  const devices = Array.isArray(req.body.devices) ? req.body.devices : req.body.devices ? [req.body.devices] : [];
  const newKey = {
    id: crypto.randomBytes(8).toString('hex'),
    name: req.body.name,
    token: generateToken(),
    webhook_url: req.body.webhook_url || '',
    webhook_connect: req.body.webhook_connect || '',
    webhook_message_status: req.body.webhook_message_status || '',
    devices,
    active: true,
    createdAt: new Date().toISOString()
  };
  apiKeys.push(newKey);
  saveApiKeys(apiKeys);
  res.redirect('/apikeys?added=1');
});

app.get('/apikeys/:id/settings', requireLogin, (req, res) => {
  const apiKeys = getApiKeys();
  const key = apiKeys.find(k => k.id === req.params.id);
  if (!key) return res.redirect('/apikeys');
  const devices = getDevices();

  const content = `
    ${req.query.saved?'<div class="alert alert-success">✓ API Key berhasil diupdate.</div>':''}
    <div style="margin-bottom:16px"><a href="/apikeys" style="color:var(--text-muted);font-size:13px">← Kembali ke API Keys</a></div>
    <div class="card" style="max-width:580px">
      <div class="card-header"><span class="card-title">Edit API Key — ${key.name}</span></div>
      <form method="POST" action="/apikeys/${key.id}/settings">
        <div class="form-group">
          <label class="field-label">Nama Sistem</label>
          <input type="text" name="name" value="${key.name}" required />
        </div>
        <div class="form-group">
          <label class="field-label">Webhook URL — Pesan Masuk</label>
          <input type="url" name="webhook_url" value="${key.webhook_url||''}" placeholder="https://domain.com/api/whatsapp/webhook" />
        </div>
        <div class="form-group">
          <label class="field-label">Webhook Connect</label>
          <input type="url" name="webhook_connect" value="${key.webhook_connect||''}" placeholder="https://domain.com/api/whatsapp/connect" />
        </div>
        <div class="form-group">
          <label class="field-label">Webhook Message Status</label>
          <input type="url" name="webhook_message_status" value="${key.webhook_message_status||''}" placeholder="https://domain.com/api/whatsapp/status" />
        </div>
        <div class="form-group">
          <label class="field-label">Device yang Bisa Diakses</label>
          <div class="checkbox-group">
            ${devices.map(d=>`
              <label class="checkbox-item ${key.devices.includes(d.id)?'checked':''}">
                <input type="checkbox" name="devices" value="${d.id}" ${key.devices.includes(d.id)?'checked':''} onchange="toggleCheck(this)" />
                <div>
                  <div class="checkbox-label">${d.name}</div>
                  <div class="checkbox-sub">${d.id}</div>
                </div>
              </label>`).join('')}
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-full">Simpan</button>
      </form>
    </div>`;

  res.send(getLayout(`Edit API Key`, content, 'apikeys'));
});

app.post('/apikeys/:id/settings', requireLogin, (req, res) => {
  const apiKeys = getApiKeys();
  const idx = apiKeys.findIndex(k => k.id === req.params.id);
  if (idx === -1) return res.redirect('/apikeys');
  const devices = Array.isArray(req.body.devices) ? req.body.devices : req.body.devices ? [req.body.devices] : [];
  apiKeys[idx] = { ...apiKeys[idx], name: req.body.name, webhook_url: req.body.webhook_url||'', webhook_connect: req.body.webhook_connect||'', webhook_message_status: req.body.webhook_message_status||'', devices };
  saveApiKeys(apiKeys);
  res.redirect('/apikeys?saved=1');
});

app.get('/apikeys/:id/regenerate', requireLogin, (req, res) => {
  const apiKeys = getApiKeys();
  const idx = apiKeys.findIndex(k => k.id === req.params.id);
  if (idx !== -1) { apiKeys[idx].token = generateToken(); saveApiKeys(apiKeys); }
  res.redirect('/apikeys?regenerated=1');
});

app.get('/apikeys/:id/toggle', requireLogin, (req, res) => {
  const apiKeys = getApiKeys();
  const idx = apiKeys.findIndex(k => k.id === req.params.id);
  if (idx !== -1) { apiKeys[idx].active = !apiKeys[idx].active; saveApiKeys(apiKeys); }
  res.redirect('/apikeys');
});

app.get('/apikeys/:id/delete', requireLogin, (req, res) => {
  saveApiKeys(getApiKeys().filter(k => k.id !== req.params.id));
  res.redirect('/apikeys?deleted=1');
});

// LOGS
app.get('/logs', requireLogin, (req, res) => {
  const logs = getLogs();
  const devices = getDevices();
  const filterDevice = req.query.device || '';
  const filterType = req.query.type || '';
  let filtered = logs;
  if (filterDevice) filtered = filtered.filter(l => l.deviceId === filterDevice);
  if (filterType) filtered = filtered.filter(l => l.type === filterType);

  const content = `
    <div class="card">
      <div class="card-header">
        <span class="card-title">Log Pesan (${filtered.length} entri)</span>
        <a href="/clear-logs" onclick="return confirm('Hapus semua log?')"><button class="btn btn-danger btn-sm">Hapus Semua</button></a>
      </div>
      <div style="display:flex;gap:10px;margin-bottom:16px">
        <select onchange="location.href='/logs?device='+this.value+'&type=${filterType}'" style="max-width:200px">
          <option value="">Semua Device</option>
          ${devices.map(d=>`<option value="${d.id}" ${filterDevice===d.id?'selected':''}>${d.name}</option>`).join('')}
        </select>
        <select onchange="location.href='/logs?device=${filterDevice}&type='+this.value" style="max-width:150px">
          <option value="">Semua Tipe</option>
          <option value="inbound" ${filterType==='inbound'?'selected':''}>Masuk</option>
          <option value="outbound" ${filterType==='outbound'?'selected':''}>Keluar</option>
        </select>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Device</th><th>Tipe</th><th>Nomor</th><th>Pesan</th><th>Waktu</th></tr></thead>
          <tbody>
            ${filtered.slice(0,100).map(l=>`
              <tr>
                <td style="font-family:monospace;font-size:11px;color:var(--text-muted)">${l.deviceId}</td>
                <td><span class="badge ${l.type==='inbound'?'badge-in':'badge-out'}">${l.type==='inbound'?'↙ Masuk':'↗ Keluar'}</span></td>
                <td style="color:var(--text-muted);font-family:monospace;font-size:12px">${l.from}</td>
                <td style="max-width:360px">${l.message}</td>
                <td style="color:var(--text-muted);font-size:11px;white-space:nowrap">${l.time}</td>
              </tr>`).join('')||'<tr><td colspan="5" style="text-align:center;color:var(--text-muted);padding:32px">Belum ada log</td></tr>'}
          </tbody>
        </table>
      </div>
    </div>`;
  res.send(getLayout('Log Pesan', content, 'logs'));
});

app.get('/clear-logs', requireLogin, (req, res) => { saveLogs([]); res.redirect('/logs'); });

// SEND
app.get('/send', requireLogin, (req, res) => {
  const devices = getDevices();
  const content = `
    ${req.query.sent?'<div class="alert alert-success">✓ Pesan berhasil dikirim.</div>':''}
    ${req.query.error?'<div class="alert alert-error">✗ Gagal kirim. Pastikan device terhubung.</div>':''}
    <div class="card" style="max-width:520px">
      <div class="card-header"><span class="card-title">Kirim Pesan Manual</span></div>
      <form method="POST" action="/send-manual">
        <div class="form-group">
          <label class="field-label">Pilih Device Pengirim</label>
          <select name="device" required>
            <option value="">-- Pilih Device --</option>
            ${devices.map(d=>{const connected=bots[d.id]?.isConnected;return`<option value="${d.id}" ${!connected?'disabled':''}>${d.name} ${connected?'(Online)':'(Offline)'}</option>`;}).join('')}
          </select>
        </div>
        <div class="form-group">
          <label class="field-label">Nomor Tujuan</label>
          <input type="tel" name="number" placeholder="628123456789" required />
          <p class="field-hint">Format: 628xxx (awali dengan 62)</p>
        </div>
        <div class="form-group">
          <label class="field-label">Pesan</label>
          <textarea name="message" placeholder="Ketik pesan..." required></textarea>
        </div>
        <button type="submit" class="btn btn-primary btn-full">Kirim Pesan</button>
      </form>
    </div>`;
  res.send(getLayout('Kirim Pesan', content, 'send'));
});

app.post('/send-manual', requireLogin, async (req, res) => {
  const bot = bots[req.body.device];
  if (!bot?.isConnected) return res.redirect('/send?error=1');
  try {
    let num = req.body.number.replace(/[^0-9]/g, '');
    if (num.startsWith('0')) num = '62' + num.slice(1);
    await bot.sock.sendMessage(`${num}@s.whatsapp.net`, { text: req.body.message });
    addLog(req.body.device, 'outbound', num, req.body.message);
    res.redirect('/send?sent=1');
  } catch { res.redirect('/send?error=1'); }
});

// SETTINGS
app.get('/settings', requireLogin, (req, res) => {
  const config = getConfig();
  const content = `
    ${req.query.saved?'<div class="alert alert-success">✓ Pengaturan berhasil disimpan.</div>':''}
    <div class="card" style="max-width:520px">
      <div class="card-header"><span class="card-title">Pengaturan Umum</span></div>
      <form method="POST" action="/save-settings">
        <div class="form-group">
          <label class="field-label">Base URL Gateway</label>
          <input type="url" name="base_url" value="${config.base_url||''}" placeholder="https://wa-bot.arisasmuri.my.id" />
          <p class="field-hint">URL publik gateway ini — tampil di halaman pengaturan device</p>
        </div>
        <div class="form-group">
          <label class="field-label">Password Dashboard Baru</label>
          <input type="password" name="dashboard_password" placeholder="Kosongkan jika tidak ingin mengubah" />
        </div>
        <button type="submit" class="btn btn-primary btn-full">Simpan</button>
      </form>
    </div>`;
  res.send(getLayout('Pengaturan', content, 'settings'));
});

app.post('/save-settings', requireLogin, (req, res) => {
  const config = getConfig();
  if (req.body.base_url) config.base_url = req.body.base_url;
  if (req.body.dashboard_password) config.dashboard_password = req.body.dashboard_password;
  saveConfig(config);
  res.redirect('/settings?saved=1');
});

// =================== API ===================

function validateApiKey(req) {
  const token = req.headers.authorization?.replace('Bearer ', '') || req.headers.authorization;
  if (!token) return null;
  const apiKeys = getApiKeys();
  return apiKeys.find(k => k.active && k.token === token) || null;
}

app.post('/send', async (req, res) => {
  try {
    const key = validateApiKey(req);
    if (!key) return res.status(401).json({ status: false, reason: 'Invalid atau tidak ada API Key' });

    const target = req.body.target || req.body.number || req.body.to;
    const message = req.body.message || req.body.text;
    if (!target || !message) return res.status(400).json({ status: false, reason: 'Target dan message wajib diisi' });

    // Pilih device
    let deviceId = req.body.device || req.body.deviceId;
    if (deviceId && !key.devices.includes(deviceId)) {
      return res.status(403).json({ status: false, reason: `API Key tidak punya akses ke device ${deviceId}` });
    }
    if (!deviceId) {
      // Auto-select device online yang bisa diakses
      deviceId = key.devices.find(id => bots[id]?.isConnected);
    }
    if (!deviceId) return res.status(503).json({ status: false, reason: 'Tidak ada device online yang bisa diakses' });

    const bot = bots[deviceId];
    if (!bot?.isConnected) return res.status(503).json({ status: false, reason: `Device ${deviceId} offline` });

    let jid = target;
    if (!jid.includes('@')) {
      let cleanNum = jid.replace(/[^0-9]/g, '');
      if (cleanNum.startsWith('0')) cleanNum = '62' + cleanNum.slice(1);
      jid = `${cleanNum}@s.whatsapp.net`;
    }

    await bot.sock.sendMessage(jid, { text: message });
    addLog(deviceId, 'outbound', jid.split('@')[0], message);

    let lid = null;
    if (!jid.endsWith('@lid') && bot.sock.signalRepository?.lidMapping?.getLIDForPN) {
      try { lid = await bot.sock.signalRepository.lidMapping.getLIDForPN(jid); } catch {}
    }

    return res.json({ status: true, device: deviceId, jid, lid });
  } catch (err) {
    return res.status(500).json({ status: false, reason: err.message });
  }
});

app.get('/status', (req, res) => {
  const key = validateApiKey(req);
  const devices = getDevices();
  const result = key
    ? devices.filter(d => key.devices.includes(d.id)).map(d => ({ id: d.id, name: d.name, connected: bots[d.id]?.isConnected || false }))
    : devices.map(d => ({ id: d.id, name: d.name, connected: bots[d.id]?.isConnected || false }));
  res.json({ status: true, devices: result });
});

app.listen(PORT, async () => {
  console.log(`🚀 WA Gateway v2 running on port ${PORT}`);
  await startAllBots();
});