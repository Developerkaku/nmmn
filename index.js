const express = require('express');
const { createServer } = require('node:http');
const { join } = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const db = require('./db');

const MSG_PAGE = fs.readFileSync(join(__dirname, 'msg.html'), 'utf8'); // read once, not per request
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const PAGE_SIZE = 50;
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
    console.warn('SESSION_SECRET not set: using a random one. Sessions will not survive a restart.');
}

// ---- signed, expiring room-access token (HMAC-SHA256) ----
function sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function verify(token) {
    if (typeof token !== 'string') return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const expected = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
        return payload.exp > Date.now() ? payload : null;
    } catch {
        return null;
    }
}

// ---- input validation ----
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
function cleanName(v, max) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    return s.length >= 1 && s.length <= max && !CONTROL_CHARS.test(s) ? s : null;
}

// ---- tiny fixed-window rate limiter (bcrypt is expensive; stop brute force) ----
function rateLimit({ windowMs, max }) {
    const hits = new Map();
    setInterval(() => hits.clear(), windowMs).unref();
    return (req, res, next) => {
        const n = (hits.get(req.ip) || 0) + 1;
        hits.set(req.ip, n);
        if (n > max) return res.status(429).send('Too many attempts. Try again in a minute.');
        next();
    };
}

function renderChatPage(token) {
    return MSG_PAGE.replace('__CHAT_TOKEN__', token);
}

function createApp() {
    const app = express();
    app.set('trust proxy', 1); // behind Render's proxy: real client IP for rate limiting
    app.disable('x-powered-by');
    app.use(express.urlencoded({ extended: false, limit: '10kb' }));

    const roomLimiter = rateLimit({ windowMs: 60_000, max: 20 });

    app.get('/', (req, res) => res.sendFile(join(__dirname, 'index.html')));

    app.get('/healthz', async (req, res) => {
        try {
            await db.pool.query('SELECT 1');
            res.json({ ok: true });
        } catch {
            res.status(503).json({ ok: false });
        }
    });

    app.post('/create', roomLimiter, async (req, res, next) => {
        const name = cleanName(req.body.roomName, 40);
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        if (!name || password.length > 72) return res.redirect('/?form=create&error=invalid');
        try {
            const hash = password ? await bcrypt.hash(password, 10) : null;
            const room = await db.createRoom(name, hash);
            res.send(renderChatPage(sign({ r: room.id, exp: Date.now() + TOKEN_TTL_MS })));
        } catch (e) {
            if (e.code === '23505') return res.redirect('/?form=create&error=exists');
            next(e);
        }
    });

    app.post('/join', roomLimiter, async (req, res, next) => {
        const name = cleanName(req.body.roomName, 40);
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        if (!name) return res.redirect('/?form=join&error=room');
        try {
            const room = await db.findRoom(name);
            if (!room) return res.redirect('/?form=join&error=room');
            if (room.password_hash && !(await bcrypt.compare(password, room.password_hash))) {
                return res.redirect('/?form=join&error=password');
            }
            res.send(renderChatPage(sign({ r: room.id, exp: Date.now() + TOKEN_TTL_MS })));
        } catch (e) {
            next(e);
        }
    });

    app.get('/music', (req, res) => res.redirect('https://developerkaku.github.io/spotify-look-alike/'));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        console.error(err);
        res.status(500).send('Something went wrong on the server. Please try again shortly.');
    });

    return app;
}

function attachSockets(server) {
    const io = new Server(server, { connectionStateRecovery: {} });

    // Reject the handshake unless the token is valid and the username is sane.
    io.use((socket, next) => {
        const claims = verify(socket.handshake.auth.token);
        const userName = cleanName(socket.handshake.auth.userName, 30);
        if (!claims || !userName) return next(new Error('unauthorized'));
        socket.data.roomId = claims.r;
        socket.data.userName = userName;
        next();
    });

    io.on('connection', async (socket) => {
        const { roomId, userName } = socket.data;
        const channel = `room:${roomId}`;
        socket.join(channel);
        io.to(channel).emit('connectionMsg', 'joined', userName);

        if (!socket.recovered) {
            try {
                const afterId = Number(socket.handshake.auth.serverOffset) || 0;
                const { messages, hasMore } = await db.fetchMessages(roomId, { afterId, limit: PAGE_SIZE });
                socket.emit('history', { messages, hasMore, older: false });
            } catch (e) {
                console.error('history failed:', e.message);
            }
        }

        // simple per-socket flood control: 5 messages/second
        let tokens = 5;
        const refill = setInterval(() => { tokens = 5; }, 1000);

        socket.on('chat message', async (text) => {
            if (typeof text !== 'string' || tokens <= 0) return;
            const content = text.trim();
            if (!content || content.length > 2000) return;
            tokens--;
            try {
                const msg = await db.insertMessage(roomId, userName, content);
                io.to(channel).emit('chat message', msg);
            } catch (e) {
                console.error('insert failed:', e.message);
                socket.emit('server error', 'Message could not be saved.');
            }
        });

        socket.on('load older', async (beforeId) => {
            const id = Number(beforeId);
            if (!Number.isInteger(id) || id < 1) return;
            try {
                const { messages, hasMore } = await db.fetchMessages(roomId, { beforeId: id, limit: PAGE_SIZE });
                socket.emit('history', { messages, hasMore, older: true });
            } catch (e) {
                console.error('load older failed:', e.message);
            }
        });

        socket.on('stats', async (ack) => {
            if (typeof ack !== 'function') return;
            try {
                ack(await db.roomStats(roomId));
            } catch (e) {
                console.error('stats failed:', e.message);
                ack([]);
            }
        });

        socket.on('typingEvent', (event) => {
            if (event !== 'typing' && event !== 'stopped') return;
            socket.broadcast.to(channel).emit('typingEvent', event, userName);
        });

        socket.on('disconnect', () => {
            clearInterval(refill);
            io.to(channel).emit('connectionMsg', 'disconnected', userName);
        });
    });

    return io;
}

async function start(port = process.env.PORT || 3000) {
    await db.migrate();
    const app = createApp();
    const server = createServer(app);
    const io = attachSockets(server);
    await new Promise((resolve) => server.listen(port, resolve));
    console.log(`KaakuChat listening on ${server.address().port}`);

    const stop = async () => {
        io.close();
        await db.pool.end();
    };
    return { server, io, stop };
}

if (require.main === module) {
    start().then(({ stop }) => {
        for (const sig of ['SIGTERM', 'SIGINT']) {
            process.once(sig, () => stop().finally(() => process.exit(0)));
        }
    }).catch((e) => {
        console.error('Failed to start:', e);
        process.exit(1);
    });
}

module.exports = { start };
