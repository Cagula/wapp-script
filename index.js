const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } = require('baileys');
const { Boom } = require('@hapi/boom');
const { HttpsProxyAgent } = require('https-proxy-agent');
const QRCode = require('qrcode');
const http = require('http');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execSync } = require('child_process');

// ===================== PROXY CONFIG =====================
const PROXY_URL = process.env.PROXY_URL || '';
const proxyAgent = PROXY_URL ? new HttpsProxyAgent(PROXY_URL) : undefined;

// ===================== AUTO-UPDATE (MANUAL PRIN .update) =====================
function autoUpdate() {
    try {
        console.log('🔄 Verificare actualizari...');
        execSync('npm update baileys @hapi/boom https-proxy-agent pino pino-pretty qrcode', { stdio: 'inherit' });
        console.log('✅ Dependinte actualizate!');
    } catch (e) {
        console.log('⚠️ Nu s-au putut actualiza dependintele:', e.message);
    }
}

// ===================== CONFIG =====================
const OWNER_NUMBERS = [
    '40786112559@s.whatsapp.net',
];

const MIN_INTERVAL = 0.25;
const MAX_INTERVAL = 360;

function isValidInterval(sec) {
    return Number.isFinite(sec) && sec >= MIN_INTERVAL && sec <= MAX_INTERVAL;
}

// ===================== NU DERANJA (DND) =====================
const REJECT_CALLS = true;
const DND_MESSAGE = '🩶OCUPAT ZÂNA MEA 🩶';

const TEXT_FILE = process.env.TEXT_FILE || './text.txt';
const STICKER_FILE = process.env.STICKER_FILE || './spam.txt';
const GROUP_NAMES_FILE = process.env.GROUP_NAMES_FILE || './namegroup.txt';
const STICKERS_DIR = './stickers';
const PHOTOS_DIR = './photos';
const AUTH_DIR = './auth_info';
const QR_FILE = './qr.png';
const PORT = parseInt(process.env.PORT, 10) || 3000;

// ===================== LOGGER =====================
const pino = require('pino');
const usePrettyLog = process.env.PRETTY_LOG === 'true';
const logger = pino({
    level: process.env.LOG_LEVEL || 'info',
    transport: usePrettyLog
        ? { target: 'pino-pretty', options: { colorize: true } }
        : undefined
});

// ===================== STATE =====================
const activeSpams = new Map();
let spamTexts = [];
let spamTextsSets = new Map();
let spamStickers = [];
let spamPhotos = [];
let groupNames = [];
let chatStickers = new Map();
let chatPhotos = new Map();
let spamIndices = new Map();
let groupNameIndices = new Map();
let sock = null;
let httpServer = null;
let reconnectTimer = null;
let reconnectAttempts = 0;
let qrGenerated = false;
let isShuttingDown = false;
let isConnecting = false;
let isConnected = false;
let CONNECTED_USER_ID = null;
const rejectedCalls = new Set();

// ===================== HTTP SERVER (RENDER KEEP-ALIVE + /qr) =====================
function startHttpServer() {
    if (httpServer) return;

    httpServer = http.createServer((req, res) => {
        const cleanUrl = (req.url || '/').split('?')[0];

        if (cleanUrl === '/qr') {
            if (fs.existsSync(QR_FILE)) {
                res.writeHead(200, {
                    'Content-Type': 'image/png',
                    'Cache-Control': 'no-store, no-cache, must-revalidate'
                });
                fs.createReadStream(QR_FILE).pipe(res);
                return;
            }

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`
                <!doctype html>
                <html lang="ro">
                <head>
                    <meta charset="utf-8" />
                    <meta name="viewport" content="width=device-width, initial-scale=1" />
                    <meta http-equiv="refresh" content="5" />
                    <title>Cagula-orgBOTwa - QR</title>
                    <style>
                        body { font-family: Arial, sans-serif; background: #111; color: #eee; text-align: center; padding: 40px 16px; }
                        .box { max-width: 420px; margin: 0 auto; background: #1b1b1b; padding: 24px; border-radius: 12px; }
                    </style>
                </head>
                <body>
                    <div class="box">
                        <h2>Cagula-orgBOTwa</h2>
                        <p>${isConnected ? 'Botul este deja conectat pe WhatsApp!' : 'QR-ul se genereaza in consola Render. Pagina se reimprospateaza automat la 5s.'}</p>
                    </div>
                </body>
                </html>
            `);
            return;
        }

        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('OK - Cagula-orgBOTwa is running');
    });

    httpServer.listen(PORT, '0.0.0.0', () => {
        logger.info(`🌐 Server HTTP pornit pe portul ${PORT}`);
    });
}

// ===================== UTILS =====================
function ask(q) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return new Promise(r => rl.question(q, a => { rl.close(); r(a); }));
}

function delay(ms) { return new Promise(r => setTimeout(r, ms)); }

function formatTime(ms) {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (d > 0) return `${d}z ${h % 24}h ${m % 60}m`;
    if (h > 0) return `${h}h ${m % 60}m ${s % 60}s`;
    if (m > 0) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

async function parseMentions(args, jid) {
    const mentions = [];
    const cleanArgs = [];

    let participantIds = [];
    if (jid && jid.endsWith('@g.us') && sock) {
        try {
            const meta = await sock.groupMetadata(jid);
            participantIds = meta.participants.map(p => p.id);
        } catch (e) {}
    }

    let i = 0;
    while (i < args.length) {
        const arg = args[i];
        if (arg.startsWith('@')) {
            let num = arg.slice(1);
            while (i + 1 < args.length && /^[\d\-()]+$/.test(args[i + 1]) && num.replace(/\D/g, '').length < 15) {
                i++;
                num += args[i];
            }
            let digits = num.replace(/\D/g, '');
            if (digits.startsWith('00')) digits = digits.slice(2);
            if (digits.length >= 8 && digits.length <= 15) {
                const match = participantIds.find(id => id.split('@')[0].split(':')[0] === digits);
                mentions.push(match || digits + '@s.whatsapp.net');
            } else if (digits) {
                logger.warn(`⚠️ Număr invalid pentru tag: @${digits}`);
            }
        } else {
            cleanArgs.push(arg);
        }
        i++;
    }
    return { mentions, cleanArgs };
}

function formatMentions(mentions) {
    if (!mentions || mentions.length === 0) return '';
    return mentions.map(m => {
        const num = m.split('@')[0].split(':')[0];
        return '@' + num;
    }).join(' ');
}

function loadTexts(fp) {
    try {
        if (!fs.existsSync(fp)) { logger.error(`❌ text.txt negasit: ${fp}`); return []; }
        const lines = fs.readFileSync(fp, 'utf8').split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
        logger.info(`📝 ${lines.length} texte din ${fp}`);
        return lines;
    } catch (e) { logger.error('Eroare texte:', e.message); return []; }
}

// ===================== INCARCARE SETURI DE TEXTE =====================
function loadTextSets() {
    const sets = new Map();
    sets.set('default', spamTexts);

    const files = fs.readdirSync('.').filter(f => f.match(/^zeu\d*\.txt$/i));

    for (const file of files) {
        const setName = file.replace('.txt', '').toLowerCase();
        const texts = loadTexts(`./${file}`);
        if (texts.length > 0) {
            sets.set(setName, texts);
            logger.info(`📁 Set '${setName}': ${texts.length} texte`);
        }
    }

    return sets;
}

function getTextSet(setName) {
    if (!setName || setName === 'default') return spamTexts;
    return spamTextsSets.get(setName.toLowerCase()) || spamTexts;
}

function listTextSets() {
    const sets = [];
    sets.push(`default (${spamTexts.length} texte)`);
    for (const [name, texts] of spamTextsSets) {
        if (name !== 'default') {
            sets.push(`${name} (${texts.length} texte)`);
        }
    }
    return sets;
}

// ===================== INCARCARE NUME GRUPURI =====================
function loadGroupNames(fp) {
    try {
        if (!fs.existsSync(fp)) {
            logger.warn(`⚠️ namegroup.txt negasit: ${fp}`);
            return [];
        }
        const lines = fs.readFileSync(fp, 'utf8').split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
        logger.info(`👥 ${lines.length} nume de grupuri din ${fp}`);
        return lines;
    } catch (e) {
        logger.error('Eroare nume grupuri:', e.message);
        return [];
    }
}

function getNextGroupName(jid) {
    if (groupNames.length === 0) return null;
    let idx = groupNameIndices.get(jid) || 0;
    groupNameIndices.set(jid, (idx + 1) % groupNames.length);
    return groupNames[idx];
}

function loadStickers(fp) {
    try {
        if (!fs.existsSync(fp)) { logger.error(`❌ spam.txt negasit: ${fp}`); return []; }
        const lines = fs.readFileSync(fp, 'utf8').split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
        const valid = [];
        for (const line of lines) {
            const full = path.resolve(line);
            if (fs.existsSync(full)) valid.push(full);
            else logger.warn(`⚠️ Sticker negasit: ${line}`);
        }
        logger.info(`🎨 ${valid.length} stickere din ${fp}`);
        return valid;
    } catch (e) { logger.error('Eroare stickere:', e.message); return []; }
}

function loadPhotos(fp) {
    try {
        if (!fs.existsSync(fp)) { logger.error(`❌ photos.txt negasit: ${fp}`); return []; }
        const lines = fs.readFileSync(fp, 'utf8').split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
        const valid = [];
        for (const line of lines) {
            const full = path.resolve(line);
            if (fs.existsSync(full)) valid.push(full);
            else logger.warn(`⚠️ Foto negasita: ${line}`);
        }
        logger.info(`📷 ${valid.length} poze din ${fp}`);
        return valid;
    } catch (e) { logger.error('Eroare poze:', e.message); return []; }
}

function getKey(jid, type) { return `${jid}:${type}`; }

function isOwner(sender, fromMe) {
    if (fromMe === true) return true;
    const normalized = sender.split(':')[0];
    const checks = [
        sender,
        normalized + '@s.whatsapp.net',
        normalized + '@lid',
        normalized,
    ];
    for (const check of checks) {
        if (OWNER_NUMBERS.includes(check)) return true;
    }
    return false;
}

// ===================== STICKER SAVE =====================
async function saveSticker(msg, jid, sender) {
    try {
        if (!msg.message) return false;
        const stickerMsg = msg.message?.stickerMessage;
        if (!stickerMsg) return false;
        const buffer = await downloadMediaMessage(msg, 'buffer', {});
        if (!buffer) {
            console.log('[STICKER] Nu s-a putut descarca stickerul');
            return false;
        }
        if (!fs.existsSync(STICKERS_DIR)) fs.mkdirSync(STICKERS_DIR, { recursive: true });
        const filename = `sticker_${Date.now()}_${Math.floor(Math.random()*10000)}.webp`;
        const filepath = path.join(STICKERS_DIR, filename);
        fs.writeFileSync(filepath, buffer);
        if (!chatStickers.has(jid)) chatStickers.set(jid, []);
        chatStickers.get(jid).push(filepath);
        console.log(`[STICKER] Salvat: ${filename} in ${jid}`);
        return true;
    } catch (e) {
        console.error('[STICKER] Eroare salvare:', e.message);
        return false;
    }
}

// ===================== PHOTO SAVE =====================
async function savePhoto(msg, jid, sender) {
    try {
        if (!msg.message) return false;
        const imgMsg = msg.message?.imageMessage;
        if (!imgMsg) return false;
        const buffer = await downloadMediaMessage(msg, 'buffer', {});
        if (!buffer) {
            console.log('[PHOTO] Nu s-a putut descarca poza');
            return false;
        }
        if (!fs.existsSync(PHOTOS_DIR)) fs.mkdirSync(PHOTOS_DIR, { recursive: true });
        const filename = `photo_${Date.now()}_${Math.floor(Math.random()*10000)}.jpg`;
        const filepath = path.join(PHOTOS_DIR, filename);
        fs.writeFileSync(filepath, buffer);
        if (!chatPhotos.has(jid)) chatPhotos.set(jid, []);
        chatPhotos.get(jid).push(filepath);
        console.log(`[PHOTO] Salvata: ${filename} in ${jid}`);
        return true;
    } catch (e) {
        console.error('[PHOTO] Eroare salvare:', e.message);
        return false;
    }
}

// ===================== VIEW-VIEW (VV) =====================
async function vvReply(msg, jid, sender) {
    try {
        const quotedMsg = msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
        if (!quotedMsg) return false;
        const imgMsg = quotedMsg?.imageMessage;
        if (!imgMsg) return false;
        const quotedKey = msg.message.extendedTextMessage.contextInfo.stanzaId;
        const quotedParticipant = msg.message.extendedTextMessage.contextInfo.participant;
        const fakeMsg = {
            key: {
                remoteJid: jid,
                fromMe: false,
                id: quotedKey,
                participant: quotedParticipant
            },
            message: quotedMsg
        };
        const buffer = await downloadMediaMessage(fakeMsg, 'buffer', {});
        if (!buffer) return false;
        await sock.sendMessage(jid, { image: buffer });
        console.log(`[VV] Poza retrimisa in ${jid}`);
        return true;
    } catch (e) {
        console.error('[VV] Eroare:', e.message);
        return false;
    }
}

// ===================== SCHIMBARE NUME GRUP =====================
async function changeGroupName(jid, name = null) {
    try {
        if (!jid.endsWith('@g.us')) {
            logger.warn('Nu esti intr-un grup!');
            return false;
        }

        let newName = name;
        if (!newName) {
            newName = getNextGroupName(jid);
        }

        if (!newName) {
            logger.warn('Nu exista nume de grupuri in namegroup.txt!');
            return false;
        }

        await sock.groupUpdateSubject(jid, newName);
        logger.info(`👥 Numele grupului schimbat in: ${newName}`);
        return true;
    } catch (e) {
        logger.error('Eroare schimbare nume grup:', e.message);
        return false;
    }
}

// ===================== SPAM ENGINE =====================
function getNextIndex(key, length) {
    if (length === 0) return { index: 0, next: 0 };
    let idx = spamIndices.get(key) || 0;
    spamIndices.set(key, (idx + 1) % length);
    return { index: idx, next: (idx + 1) % length };
}

async function sendItem(jid, type, mentions = [], textSet = 'default') {
    try {
        if (!jid.endsWith('@g.us')) mentions = [];
        const key = getKey(jid, type);
        if (type === 'text') {
            const texts = getTextSet(textSet);
            if (!texts.length) return false;
            const { index } = getNextIndex(key, texts.length);
            const t = texts[index];
            const mentionText = mentions.length > 0 ? formatMentions(mentions) + '\n' + t : t;
            await sock.sendMessage(jid, { text: mentionText, mentions: mentions.length > 0 ? mentions : undefined });
        } else if (type === 'sticker') {
            const chatStks = chatStickers.get(jid) || [];
            const allStickers = [...chatStks, ...spamStickers];
            if (!allStickers.length) return false;
            const { index } = getNextIndex(key, allStickers.length);
            const sp = allStickers[index];
            const buffer = fs.readFileSync(sp);
            await sock.sendMessage(jid, { sticker: buffer });
        } else if (type === 'photo') {
            const chatPhts = chatPhotos.get(jid) || [];
            const allPhotos = [...chatPhts, ...spamPhotos];
            if (!allPhotos.length) return false;
            const { index } = getNextIndex(key, allPhotos.length);
            const ph = allPhotos[index];
            const buffer = fs.readFileSync(ph);
            await sock.sendMessage(jid, { image: buffer });
        }
        return true;
    } catch (e) { logger.error(`Eroare ${type}:`, e.message); return false; }
}

function startSpam(jid, type, sec, mentions = [], textSet = 'default') {
    const key = getKey(jid, type);
    if (activeSpams.has(key)) clearInterval(activeSpams.get(key).intervalId);
    const ms = sec * 1000;
    sendItem(jid, type, mentions, textSet);
    const id = setInterval(() => { sendItem(jid, type, mentions, textSet); const s = activeSpams.get(key); if (s) s.nextSend = Date.now() + ms; }, ms);
    activeSpams.set(key, { type, intervalId: id, intervalSec: sec, startTime: Date.now(), nextSend: Date.now() + ms, mentions, textSet });
    logger.info(`▶️ ${type.toUpperCase()} spam in ${jid} la ${sec}sec${textSet !== 'default' ? ` [set: ${textSet}]` : ''}`);
}

function stopSpam(jid, type) {
    const key = getKey(jid, type);
    const s = activeSpams.get(key);
    if (s) { clearInterval(s.intervalId); activeSpams.delete(key); return true; }
    return false;
}

function stopAll(jid) { let c = 0; for (const t of ['text', 'sticker', 'photo']) if (stopSpam(jid, t)) c++; return c; }
function stopAllGlobal() { for (const s of activeSpams.values()) clearInterval(s.intervalId); activeSpams.clear(); }

// ===================== COMMANDS =====================
const cmds = {
    cgl: {
        h: 'Porneste spam TEXT (ex: .cgl 5 @user sau .cgl zeu 5 @user)',
        run: async (jid, a) => {
            const { mentions, cleanArgs } = await parseMentions(a, jid);

            let textSet = 'default';
            let secArg = cleanArgs[0];

            if (cleanArgs[0] && isNaN(parseFloat(cleanArgs[0]))) {
                textSet = cleanArgs[0].toLowerCase();
                secArg = cleanArgs[1];

                if (!spamTextsSets.has(textSet)) {
                    logger.warn(`Setul '${textSet}' nu exista!`);
                    return;
                }
            }

            const sec = parseFloat(secArg);
            if (!isValidInterval(sec)) {
                logger.warn('Interval invalid');
                return;
            }

            const texts = getTextSet(textSet);
            if (!texts.length) {
                logger.warn(`Setul '${textSet}' nu are texte!`);
                return;
            }

            startSpam(jid, 'text', sec, mentions, textSet);
        }
    },
    spamsticker: {
        h: 'Porneste spam STICKERE',
        run: async (jid, a, msg) => {
            const { mentions, cleanArgs } = await parseMentions(a, jid);
            const sec = parseFloat(cleanArgs[0]);
            if (!isValidInterval(sec)) return;
            const quotedMsg = msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            if (quotedMsg?.stickerMessage) {
                const fakeMsg = {
                    key: {
                        remoteJid: jid,
                        fromMe: false,
                        id: msg.message.extendedTextMessage.contextInfo.stanzaId,
                        participant: msg.message.extendedTextMessage.contextInfo.participant
                    },
                    message: quotedMsg
                };
                await saveSticker(fakeMsg, jid, msg.message.extendedTextMessage.contextInfo.participant || jid);
            }
            const chatStks = chatStickers.get(jid) || [];
            if (!chatStks.length) return;
            startSpam(jid, 'sticker', sec, mentions);
        }
    },
    spamphoto: {
        h: 'Porneste spam POZE',
        run: async (jid, a, msg) => {
            const { mentions, cleanArgs } = await parseMentions(a, jid);
            const sec = parseFloat(cleanArgs[0]);
            if (!isValidInterval(sec)) return;
            const quotedMsg = msg?.message?.extendedTextMessage?.contextInfo?.quotedMessage;
            if (quotedMsg?.imageMessage) {
                const fakeMsg = {
                    key: {
                        remoteJid: jid,
                        fromMe: false,
                        id: msg.message.extendedTextMessage.contextInfo.stanzaId,
                        participant: msg.message.extendedTextMessage.contextInfo.participant
                    },
                    message: quotedMsg
                };
                await savePhoto(fakeMsg, jid, msg.message.extendedTextMessage.contextInfo.participant || jid);
            }
            const chatPhts = chatPhotos.get(jid) || [];
            if (!chatPhts.length) return;
            startSpam(jid, 'photo', sec, mentions);
        }
    },
    stop: { h: 'Opreste tot spam-ul', run: async (jid, a) => { stopAll(jid); } },
    stoptext: { h: 'Opreste spam text', run: async (jid, a) => { stopSpam(jid, 'text'); } },
    stopsticker: { h: 'Opreste spam stickere', run: async (jid, a) => { stopSpam(jid, 'sticker'); } },
    stopphoto: { h: 'Opreste spam poze', run: async (jid, a) => { stopSpam(jid, 'photo'); } },
    sets: {
        h: 'Listeaza seturile de texte disponibile',
        run: async (jid, a) => {
            const sets = listTextSets();
            let t = '*📁 Seturi de texte disponibile:*\n\n';
            sets.forEach(s => {
                t += `• ${s}\n`;
            });
            t += '\n💡 Foloseste: .cgl [set] <secunde>\n';
            t += 'Exemple:\n.cgl 5 (set default)\n.cgl zeu 5\n.cgl zeu1 10';
            await sock.sendMessage(jid, { text: t });
        }
    },
    groupname: {
        h: 'Schimba numele grupului (.groupname sau .groupname <nume>)',
        run: async (jid, a) => {
            if (!jid.endsWith('@g.us')) {
                logger.warn('Comanda functioneaza doar in grupuri!');
                return;
            }

            if (a.length > 0) {
                const customName = a.join(' ');
                await changeGroupName(jid, customName);
            } else {
                await changeGroupName(jid);
            }
        }
    },
    gn: {
        h: 'Schimba numele grupului (scurt)',
        run: async (jid, a) => {
            if (!jid.endsWith('@g.us')) {
                logger.warn('Comanda functioneaza doar in grupuri!');
                return;
            }

            if (a.length > 0) {
                const customName = a.join(' ');
                await changeGroupName(jid, customName);
            } else {
                await changeGroupName(jid);
            }
        }
    },
    help: { h: 'Lista comenzi', run: async (jid, a) => {
        const line = (cmd, desc) => '  ' + cmd.padEnd(24) + '› ' + desc;
        const menu = [
            '╔════════════════════════════╗',
            '║   C A G U L A - O R G      ║',
            '║      BOT  ·  v4.3          ║',
            '╚════════════════════════════╝',
            '',
            '── SPAM CONTINUU ' + '─'.repeat(12),
            line('.cgl <sec> [@nr]', 'spam texte (default)'),
            line('.cgl <set> <sec>', 'spam din set (zeu/zeu1)'),
            line('.spamsticker <sec>', 'spam stickere'),
            line('.spamphoto <sec>', 'spam poze'),
            '',
            '── OPRIRE ' + '─'.repeat(19),
            line('.stop', 'opreste tot spam-ul'),
            line('.stoptext', 'opreste spam text'),
            line('.stopsticker', 'opreste spam stickere'),
            line('.stopphoto', 'opreste spam poze'),
            '',
            '── TRIMITERE RAPIDA ' + '─'.repeat(10),
            line('.tag [@nr]', 'toate textele default, o data'),
            line('.tag <set> [@nr]', 'toate textele din set, o data'),
            line('.spam', 'toate stickerele, o data'),
            line('.photo', 'toate pozele, o data'),
            '',
            '── GRUP ' + '─'.repeat(21),
            line('.groupname', 'schimba numele grupului (din fisier)'),
            line('.groupname <nume>', 'schimba numele grupului (custom)'),
            line('.gn', 'schimba numele grupului (scurt)'),
            '',
            '── GESTIONARE ' + '─'.repeat(15),
            line('.clearstickers', 'sterge stickerele din chat'),
            line('.clearphotos', 'sterge pozele din chat'),
            line('.sets', 'listeaza seturile de texte'),
            '',
            '── INFORMATII ' + '─'.repeat(15),
            line('.status', 'spam activ in chat'),
            line('.info', 'statistici bot'),
            line('.vv', 'versiune & status complet'),
            line('.vv (reply poza)', 'retrimite poza'),
            '',
            '── SISTEM ' + '─'.repeat(18),
            line('.update', 'actualizeaza dependintele'),
            '',
            '── SETURI DE TEXTE ' + '─'.repeat(10),
            ...listTextSets().map(s => '  ' + s),
            '',
            '── NUME GRUPURI ' + '─'.repeat(12),
            '  ' + groupNames.length + ' nume din namegroup.txt'
        ].join('\n');
        const t = [
            '*『 🤖 CAGULA-ORG BOT 』*',
            '_Premium Edition_ ✦',
            '',
            '```' + menu + '```',
            '',
            '*💡 TIPS*',
            '• Interval: *0.25 – 360 secunde*',
            '• Seturi: `.cgl zeu 5` sau `.cgl zeu1 10`',
            '• Tag: `.cgl zeu 5 @+40721234567` — merge cu *+* si spatii',
            '• Tag-urile functioneaza *doar in grupuri*',
            '• *Reply* la un sticker cu `.spamsticker` ca sa-l folosesti',
            '• *Reply* la o poza cu `.spamphoto` ca sa o folosesti',
            '• `.groupname` — schimba numele grupului din fisier',
            '',
            '_Trimite *.help* oricand pentru acest meniu_'
        ].join('\n');
        await sock.sendMessage(jid, { text: t });
    } },
    status: { h: 'Status spam', run: async (jid, a) => {
        const ts = activeSpams.get(getKey(jid, 'text')), ss = activeSpams.get(getKey(jid, 'sticker')), ps = activeSpams.get(getKey(jid, 'photo'));
        const chatStks = chatStickers.get(jid) || [];
        const chatPhts = chatPhotos.get(jid) || [];
        let t = '*Status*\n\n';
        t += ts ? `📝 TEXT: ${ts.intervalSec}sec | ⏳ ${formatTime(Date.now() - ts.startTime)}${ts.textSet && ts.textSet !== 'default' ? ` | 📁 ${ts.textSet}` : ''}${ts.mentions && ts.mentions.length > 0 ? ' | 👥 ' + formatMentions(ts.mentions) : ''}\n` : `📝 TEXT: oprit\n`;
        t += ss ? `🎨 STICKER: ${ss.intervalSec}sec | ⏳ ${formatTime(Date.now() - ss.startTime)}${ss.mentions && ss.mentions.length > 0 ? ' | 👥 ' + formatMentions(ss.mentions) : ''}\n` : `🎨 STICKER: oprit\n`;
        t += ps ? `📷 PHOTO: ${ps.intervalSec}sec | ⏳ ${formatTime(Date.now() - ps.startTime)}${ps.mentions && ps.mentions.length > 0 ? ' | 👥 ' + formatMentions(ps.mentions) : ''}\n` : `📷 PHOTO: oprit\n`;
        t += `\n📝 ${spamTexts.length} texte (default)\n📁 Seturi: ${listTextSets().length}\n👥 ${groupNames.length} nume grupuri\n🎨 ${chatStks.length} stickere in acest chat\n📷 ${chatPhts.length} poze in acest chat`;
        await sock.sendMessage(jid, { text: t });
    } },
    info: { h: 'Info bot', run: async (jid, a) => {
        const c = new Set([...activeSpams.keys()].map(k => k.split(':')[0])).size;
        const totalSavedStickers = [...chatStickers.values()].reduce((a, b) => a + b.length, 0);
        const totalSavedPhotos = [...chatPhotos.values()].reduce((a, b) => a + b.length, 0);
        await sock.sendMessage(jid, { text: `*🤖 Cagula-orgBOTwa* v4.3\n📅 ${new Date().toLocaleString('ro-RO')}\n💬 Chats: ${c}\n📝 ${spamTexts.length} texte (default)\n📁 ${listTextSets().length} seturi de texte\n👥 ${groupNames.length} nume grupuri\n🎨 ${totalSavedStickers} stickere salvate total\n📷 ${totalSavedPhotos} poze salvate total\n⏱️ Uptime: ${formatTime(process.uptime() * 1000)}` });
    } },
    tag: { h: 'Trimite toate textele', run: async (jid, a) => {
        const { mentions, cleanArgs } = await parseMentions(a, jid);

        let textSet = 'default';
        if (cleanArgs[0] && isNaN(parseFloat(cleanArgs[0]))) {
            textSet = cleanArgs[0].toLowerCase();
            if (!spamTextsSets.has(textSet)) {
                logger.warn(`Setul '${textSet}' nu exista!`);
                return;
            }
        }

        const texts = getTextSet(textSet);
        if (!texts.length) return;

        for (const t of texts) {
            const mentionText = mentions.length > 0 ? formatMentions(mentions) + '\n' + t : t;
            await sock.sendMessage(jid, { text: mentionText, mentions: mentions.length > 0 ? mentions : undefined });
            await delay(400);
        }
    } },
    spam: { h: 'Trimite toate stickerele salvate', run: async (jid, a) => {
        const chatStks = chatStickers.get(jid) || [];
        const all = [...chatStks, ...spamStickers];
        if (!all.length) return;
        for (const s of all) {
            await sock.sendMessage(jid, { sticker: fs.readFileSync(s) });
            await delay(600);
        }
    } },
    photo: { h: 'Trimite toate pozele salvate', run: async (jid, a) => {
        const chatPhts = chatPhotos.get(jid) || [];
        const all = [...chatPhts, ...spamPhotos];
        if (!all.length) return;
        for (const p of all) {
            await sock.sendMessage(jid, { image: fs.readFileSync(p) });
            await delay(600);
        }
    } },
    clearstickers: {
        h: 'Sterge stickerele salvate din acest chat',
        run: async (jid, a) => {
            const chatStks = chatStickers.get(jid) || [];
            for (const s of chatStks) { try { fs.unlinkSync(s); } catch(e) {} }
            chatStickers.delete(jid);
            spamIndices.delete(getKey(jid, 'sticker'));
        }
    },
    clearphotos: {
        h: 'Sterge pozele salvate din acest chat',
        run: async (jid, a) => {
            const chatPhts = chatPhotos.get(jid) || [];
            for (const p of chatPhts) { try { fs.unlinkSync(p); } catch(e) {} }
            chatPhotos.delete(jid);
            spamIndices.delete(getKey(jid, 'photo'));
        }
    },
    update: {
        h: 'Actualizeaza manual dependintele',
        run: async (jid, a) => {
            autoUpdate();
        }
    },
    vv: { h: 'Versiune & status complet', run: async (jid, a) => {
        const chatStks = chatStickers.get(jid) || [];
        const chatPhts = chatPhotos.get(jid) || [];
        const totalSavedStickers = [...chatStickers.values()].reduce((a, b) => a + b.length, 0);
        const totalSavedPhotos = [...chatPhotos.values()].reduce((a, b) => a + b.length, 0);
        const c = new Set([...activeSpams.keys()].map(k => k.split(':')[0])).size;
        const ts = activeSpams.get(getKey(jid, 'text')), ss = activeSpams.get(getKey(jid, 'sticker')), ps = activeSpams.get(getKey(jid, 'photo'));
        let t = `*🤖 Cagula-orgBOTwa* v4.3\n`;
        t += `⏱️ Uptime: ${formatTime(process.uptime() * 1000)}\n`;
        t += `📦 Node: ${process.version}\n`;
        t += `💬 Chats active: ${c}\n\n`;
        t += `*📁 In acest chat:*\n`;
        t += `📝 ${spamTexts.length} texte (default)\n`;
        t += `📁 Seturi: ${listTextSets().length}\n`;
        t += `👥 ${groupNames.length} nume grupuri\n`;
        t += `🎨 ${chatStks.length} stickere\n`;
        t += `📷 ${chatPhts.length} poze\n\n`;
        t += `*📁 Total salvate:*\n`;
        t += `🎨 ${totalSavedStickers} stickere\n`;
        t += `📷 ${totalSavedPhotos} poze\n\n`;
        t += `*▶️ Spam activ:*\n`;
        t += ts ? `📝 TEXT: ${ts.intervalSec}sec | ⏳ ${formatTime(Date.now() - ts.startTime)}${ts.textSet && ts.textSet !== 'default' ? ` | 📁 ${ts.textSet}` : ''}${ts.mentions && ts.mentions.length > 0 ? '\n👥 Tag: ' + formatMentions(ts.mentions) : ''}\n` : `📝 TEXT: oprit\n`;
        t += ss ? `🎨 STICKER: ${ss.intervalSec}sec | ⏳ ${formatTime(Date.now() - ss.startTime)}${ss.mentions && ss.mentions.length > 0 ? '\n👥 Tag: ' + formatMentions(ss.mentions) : ''}\n` : `🎨 STICKER: oprit\n`;
        t += ps ? `📷 PHOTO: ${ps.intervalSec}sec | ⏳ ${formatTime(Date.now() - ps.startTime)}${ps.mentions && ps.mentions.length > 0 ? '\n👥 Tag: ' + formatMentions(ps.mentions) : ''}\n` : `📷 PHOTO: oprit\n`;
        await sock.sendMessage(jid, { text: t });
    } }
};

// ===================== MESSAGE HANDLER =====================
async function handleMsg(msg) {
    try {
        if (!msg.message) return;
        const jid = msg.key.remoteJid;
        const sender = msg.key.participant || msg.key.remoteJid;
        const fromMe = msg.key.fromMe === true;
        if (!isOwner(sender, fromMe)) return;

        const text = msg.message?.conversation
            || msg.message?.extendedTextMessage?.text
            || msg.message?.imageMessage?.caption
            || msg.message?.videoMessage?.caption
            || '';
        const t = text.trim();

        let isCommand = false;
        let keepMessage = false;

        if (t === '.vv') {
            const resentPhoto = await vvReply(msg, jid, sender);
            if (!resentPhoto) {
                await cmds.vv.run(jid, []);
            }
            isCommand = true;
            keepMessage = true;
        } else if (t.startsWith('.')) {
            const parts = t.slice(1).split(/\s+/);
            const name = parts[0].toLowerCase();
            const args = parts.slice(1);
            const cmd = cmds[name];
            if (cmd) {
                logger.info(`[CMD] .${name}`);
                await cmd.run(jid, args, msg);
                isCommand = true;
                if (name === 'vv') keepMessage = true;
            }
        }

        if (isCommand && !keepMessage && msg.key) {
            try {
                await sock.sendMessage(jid, { delete: msg.key });
            } catch (e) {}
        }
    } catch (e) {
        logger.error('Eroare msg:', e.message);
    }
}

// ===================== BANNER =====================
function printBanner() {
    const art = [
        ' ████████████   ████████████',
        ' ██        ██   ██        ██',
        ' ██        ██   ██        ██',
        ' ██        ██   ████████████',
        ' ██        ██           ██',
        ' ██        ██           ██',
        ' ██        ██   ██     ██',
        '  ████████      ████████',
        '',
        ' ██████████      ██████      ███',
        ' ██             ██    ██     ██',
        ' ██             ██           ██',
        ' ██             ██           ██',
        ' ██      ████   ██           ██',
        ' ██        ██   ██           ██',
        ' ██        ██   ██    ██     ██████',
        '  ███████ ██     ██████      ██████',
    ];

    const start = [0, 255, 100];
    const end   = [0, 120, 255];
    const lines = art.length;

    art.forEach((line, i) => {
        const t = lines > 1 ? i / (lines - 1) : 0;
        const r = Math.round(start[0] + (end[0] - start[0]) * t);
        const g = Math.round(start[1] + (end[1] - start[1]) * t);
        const b = Math.round(start[2] + (end[2] - start[2]) * t);
        console.log(`\x1b[38;2;${r};${g};${b}m${line}\x1b[0m`);
    });

    console.log();
    console.log('\x1b[32mSTARTING 99 CGL.....\x1b[0m');
    console.log('\x1b[32mAll scripts have been successfully started.\x1b[0m\n');
}

// ===================== RECONECTARE CURATA =====================
function scheduleReconnect(delayMs, reasonLabel) {
    if (isShuttingDown) return;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    logger.info(`${reasonLabel} in ${Math.round(delayMs / 1000)}s... (incercarea ${reconnectAttempts})`);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectBot();
    }, delayMs);
}

// ===================== STARTUP =====================
async function startup() {
    startHttpServer();
    printBanner();
    await delay(1000);
    spamTexts = loadTexts(TEXT_FILE);
    spamTextsSets = loadTextSets();
    groupNames = loadGroupNames(GROUP_NAMES_FILE);
    spamStickers = [];
    spamPhotos = [];
    if (PROXY_URL) {
        logger.info('🌐 Proxy activat din PROXY_URL');
    }
    console.log('\n🚀 Conectare...');
    console.log('📱 Codul QR va fi afisat direct in consola Render cand este generat!\n');
    await connectBot();
}

// ===================== BAILEYS =====================
async function connectBot() {
    if (isConnecting || isShuttingDown) return;
    isConnecting = true;

    try {
        if (sock) {
            try {
                sock.ev.removeAllListeners();
                sock.ws?.close();
            } catch (e) {}
            sock = null;
        }

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version } = await fetchLatestBaileysVersion();
        logger.info(`WA Version v${version.join('.')}`);

        sock = makeWASocket({
            version,
            auth: state,
            agent: proxyAgent,
            fetchAgent: proxyAgent,
            printQRInTerminal: true,
            logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' }),
            browser: ['Ubuntu', 'Chrome', '22.04.4'],
            defaultQueryTimeoutMs: 60000,
            markOnlineOnConnect: true,
            keepAliveIntervalMs: 30000,
            syncFullHistory: false
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr && !qrGenerated) {
                qrGenerated = true;
                isConnected = false;
                try {
                    await QRCode.toFile(QR_FILE, qr, { width: 500, margin: 2 });
                    QRCode.toString(qr, { type: 'terminal', small: true }, (err, qrTerminal) => {
                        if (!err && qrTerminal) {
                            console.log('\n📱 COD QR IN CONSOLA RENDER (daca arata aliniat stramb, fa zoom out in browser):\n');
                            console.log(qrTerminal);
                            console.log('(WhatsApp → Setari → Dispozitive → Conecteaza)\n');
                        }
                    });
                } catch (e) {
                    console.error('Eroare generare QR:', e.message);
                }
            }

            if (connection === 'close') {
                isConnecting = false;
                isConnected = false;
                qrGenerated = false;

                const err = lastDisconnect?.error;
                const sc = (err instanceof Boom) ? err.output?.statusCode : err?.output?.statusCode;
                const errMsg = err?.message || 'necunoscut';
                const loggedOut = sc === DisconnectReason.loggedOut;

                logger.warn(`Conexiune inchisa. Status: ${sc ?? 'N/A'} | Motiv: ${errMsg}`);

                if (sc === 405) {
                    logger.error('⚠️ Status 405: WhatsApp a respins conexiunea (sesiune invalida / versiune / IP sau proxy blocat de WhatsApp).');
                }

                if (loggedOut) {
                    logger.error('Sesiune delogata (401). Se sterge auth_info pentru o reconectare curata...');
                    try {
                        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                    } catch (e) {}
                    reconnectAttempts = 0;
                    scheduleReconnect(5000, 'Reconectare');
                } else if (!isShuttingDown) {
                    reconnectAttempts++;
                    const d = Math.min(1000 * Math.pow(2, Math.min(reconnectAttempts, 10)), 60000);
                    scheduleReconnect(d, 'Reconectare');
                }
            } else if (connection === 'open') {
                isConnecting = false;
                isConnected = true;
                reconnectAttempts = 0;
                qrGenerated = false;

                if (fs.existsSync(QR_FILE)) {
                    try { fs.unlinkSync(QR_FILE); } catch (e) {}
                }

                if (sock && sock.user && sock.user.id) {
                    CONNECTED_USER_ID = sock.user.id;
                }

                console.log('\n✅ BOT ONLINE!');
                console.log('💬 .cgl [set] [sec]  .spamsticker [sec]  .spamphoto [sec]  .stop  .status  .help  .tag  .spam  .photo  .vv  .sets  .groupname');
                console.log('🎨 Reply la un sticker cu .spamsticker pentru a-l folosi!');
                console.log('📷 Reply la o poza cu .spamphoto pentru a o folosi!');
                console.log('👥 .groupname — schimba numele grupului');
                console.log(`📝 ${spamTexts.length} texte (default)`);
                console.log(`📁 Seturi: ${listTextSets().join(', ')}`);
                console.log(`👥 ${groupNames.length} nume grupuri din namegroup.txt\n`);
            }
        });

        sock.ev.on('messages.upsert', async ({ messages }) => {
            for (const msg of messages) await handleMsg(msg);
        });

        if (REJECT_CALLS) {
            sock.ev.on('call', async (calls) => {
                for (const call of calls) {
                    try {
                        if (rejectedCalls.has(call.id)) continue;

                        await sock.rejectCall(call.id, call.from);
                        logger.info(`📵 Apel respins de la: ${call.from}`);

                        try {
                            await sock.sendMessage(call.from, { text: DND_MESSAGE });
                            logger.info(`💬 Mesaj trimis catre: ${call.from}`);
                        } catch (e) {
                            logger.error('Eroare trimitere mesaj:', e.message);
                        }

                        rejectedCalls.add(call.id);
                        setTimeout(() => {
                            rejectedCalls.delete(call.id);
                        }, 5 * 60 * 1000);
                    } catch (e) {
                        logger.error('Eroare respingere apel:', e.message);
                    }
                }
            });
        }

        sock.ev.on('error', (e) => logger.error('Socket:', e.message));
    } catch (e) {
        isConnecting = false;
        isConnected = false;
        logger.error('Eroare start:', e.message);
        reconnectAttempts++;
        const d = Math.min(1000 * Math.pow(2, Math.min(reconnectAttempts, 10)), 60000);
        scheduleReconnect(d, 'Reincercare');
    }
}

// ===================== SHUTDOWN =====================
async function shutdown() {
    isShuttingDown = true;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    console.log('\n🛑 Oprire...');
    stopAllGlobal();
    try {
        if (sock) await sock.logout();
    } catch (e) {}
    try {
        if (httpServer) httpServer.close();
    } catch (e) {}
    process.exit(0);
}

process.on('exit', (code) => {
    console.log(`🛑 Procesul Node a iesit cu codul: ${code}`);
});
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ===================== CRASH PROTECTION =====================
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err.message);
    isConnecting = false;
    reconnectAttempts++;
    scheduleReconnect(10000, 'Se reincearca');
});
process.on('unhandledRejection', (err) => {
    console.error('Unhandled Rejection:', err?.message || err);
    isConnecting = false;
    reconnectAttempts++;
    scheduleReconnect(10000, 'Se reincearca');
});

// ===================== RUN =====================
startup();
