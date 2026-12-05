const test = require('node:test');
const assert = require('node:assert/strict');
const { io } = require('socket.io-client');
const db = require('../db');
const { start } = require('../index');

let app, base;

test.before(async () => {
    await db.migrate();
    await db.pool.query('TRUNCATE rooms RESTART IDENTITY CASCADE');
    app = await start(0);
    base = `http://localhost:${app.server.address().port}`;
});

test.after(async () => {
    await app.stop();
});

const form = (o) => new URLSearchParams(o);
const post = (path, body) => fetch(base + path, { method: 'POST', body: form(body), redirect: 'manual' });
const tokenOf = async (res) => (await res.text()).match(/token: "([^"]+)"/)?.[1];
const connect = (token, userName, serverOffset = 0) =>
    new Promise((resolve, reject) => {
        const s = io(base, { auth: { token, userName, serverOffset }, reconnection: false, forceNew: true });
        s.firstHistory = new Promise((r) => s.once('history', r)); // registered before connect: avoids a race
        s.once('connect', () => resolve(s));
        s.once('connect_error', reject);
    });
const once = (s, ev) => new Promise((r) => s.once(ev, r));

let token;

test('create room: public, duplicate (case-insensitive) rejected', async () => {
    const res = await post('/create', { roomName: 'Lobby', password: '' });
    assert.equal(res.status, 200);
    token = await tokenOf(res);
    assert.ok(token);
    const dup = await post('/create', { roomName: 'lobby', password: '' });
    assert.equal(dup.status, 302);
    assert.match(dup.headers.get('location'), /error=exists/);
});

test('password rooms: hash stored, wrong password rejected', async () => {
    assert.equal((await post('/create', { roomName: 'secret', password: 'pw123' })).status, 200);
    const { rows } = await db.pool.query(`SELECT password_hash FROM rooms WHERE name = 'secret'`);
    assert.match(rows[0].password_hash, /^\$2[aby]\$/);
    assert.match((await post('/join', { roomName: 'secret', password: 'nope' })).headers.get('location'), /error=password/);
    assert.equal((await post('/join', { roomName: 'secret', password: 'pw123' })).status, 200);
    assert.match((await post('/join', { roomName: 'ghost', password: '' })).headers.get('location'), /error=room/);
});

test('SQL injection payload in room name is stored as plain text', async () => {
    const evil = `x"; DROP TABLE messages; --`;
    assert.equal((await post('/create', { roomName: evil, password: '' })).status, 200);
    const { rows } = await db.pool.query('SELECT name FROM rooms WHERE name = $1', [evil]);
    assert.equal(rows.length, 1);
    await db.pool.query('SELECT 1 FROM messages LIMIT 1'); // table still exists
});

test('socket rejects missing/forged tokens', async () => {
    await assert.rejects(connect('bad.token', 'a'), /unauthorized/);
    await assert.rejects(connect(token + 'x', 'a'), /unauthorized/);
    await assert.rejects(connect(token, '   '), /unauthorized/);
});

test('messages persist, broadcast, and replay as history', async () => {
    const a = await connect(token, 'alice');
    const h = await a.firstHistory;
    assert.equal(h.messages[0].kind, 'system'); // "room created" from the creation transaction
    const got = once(a, 'chat message');
    a.emit('chat message', '  <img src=x onerror=alert(1)>  ');
    const m = await got;
    assert.equal(m.content, '<img src=x onerror=alert(1)>'); // stored raw; client renders via textContent
    assert.equal(m.user, 'alice');
    a.disconnect();

    const b = await connect(token, 'bob');
    const h2 = await b.firstHistory;
    assert.deepEqual(h2.messages.map((x) => x.content).slice(-1), [m.content]);
    b.disconnect();
});

test('keyset pagination + stats aggregate', async () => {
    const { rows } = await db.pool.query(`SELECT id FROM rooms WHERE name = 'Lobby'`);
    const roomId = rows[0].id;
    await db.pool.query(
        `INSERT INTO messages (room_id, user_name, content)
         SELECT $1, CASE WHEN g % 3 = 0 THEN 'bob' ELSE 'alice' END, 'm' || g FROM generate_series(1, 120) g`,
        [roomId]
    );
    const latest = await db.fetchMessages(roomId, { limit: 50 });
    assert.equal(latest.messages.length, 50);
    assert.equal(latest.hasMore, true);
    assert.equal(latest.messages.at(-1).content, 'm120');
    const older = await db.fetchMessages(roomId, { beforeId: latest.messages[0].id, limit: 50 });
    assert.equal(older.messages.length, 50);
    assert.ok(older.messages.at(-1).id < latest.messages[0].id);

    const s = await connect(token, 'carol');
    const stats = await new Promise((r) => s.emit('stats', r));
    assert.equal(stats[0].user, 'alice');
    assert.equal(stats[0].total, 121); // 120 seeded + 1 earlier user message
    s.disconnect();
});

test('index is used for message history (no seq scan)', async () => {
    const { rows } = await db.pool.query(`SELECT id FROM rooms WHERE name = 'Lobby'`);
    await db.pool.query('SET enable_seqscan = off');
    const plan = await db.pool.query(
        `EXPLAIN SELECT id FROM messages WHERE room_id = $1 ORDER BY id DESC LIMIT 50`, [rows[0].id]);
    assert.match(plan.rows.map((r) => r['QUERY PLAN']).join('\n'), /messages_room_id_id_idx/);
});
