const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://kaaku:kaaku@localhost:5432/kaakuchat',
    ssl: process.env.DATABASE_SSL === 'true' ? true : undefined,
    max: Number(process.env.DB_POOL_MAX) || 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => console.error('Idle pg client error:', err.message));

// Applies migrations/*.sql in filename order, each in its own transaction, exactly once.
async function migrate() {
    const client = await pool.connect();
    try {
        await client.query('SELECT pg_advisory_lock(727274)'); // one migrator at a time
        await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
            filename   TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
        const dir = path.join(__dirname, 'migrations');
        const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
        for (const file of files) {
            const done = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [file]);
            if (done.rowCount) continue;
            await client.query('BEGIN');
            try {
                await client.query(fs.readFileSync(path.join(dir, file), 'utf8'));
                await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
                await client.query('COMMIT');
                console.log('Applied migration', file);
            } catch (e) {
                await client.query('ROLLBACK');
                throw e;
            }
        }
    } finally {
        await client.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
        client.release();
    }
}

// Transaction: room + its "created" system message succeed or fail together.
// Throws pg error 23505 if the name is taken (case-insensitive).
async function createRoom(name, passwordHash) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const { rows } = await client.query(
            'INSERT INTO rooms (name, password_hash) VALUES ($1, $2) RETURNING id, name',
            [name, passwordHash]
        );
        await client.query(
            `INSERT INTO messages (room_id, user_name, content, kind) VALUES ($1, 'system', $2, 'system')`,
            [rows[0].id, `Room "${name}" created`]
        );
        await client.query('COMMIT');
        return rows[0];
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
}

async function findRoom(name) {
    const { rows } = await pool.query(
        'SELECT id, name, password_hash FROM rooms WHERE lower(name) = lower($1)',
        [name]
    );
    return rows[0] || null;
}

async function insertMessage(roomId, userName, content) {
    const { rows } = await pool.query(
        `INSERT INTO messages (room_id, user_name, content) VALUES ($1, $2, $3)
         RETURNING id, user_name AS "user", content, kind, created_at AS ts`,
        [roomId, userName, content]
    );
    return rows[0];
}

// Keyset pagination. Returns up to `limit` messages in ascending order.
//   afterId  -> messages newer than afterId (catch-up on reconnect; latest `limit` if the gap is bigger)
//   beforeId -> messages older than beforeId ("load older")
//   neither  -> latest `limit`
async function fetchMessages(roomId, { afterId = 0, beforeId = null, limit = 50 } = {}) {
    const { rows } = await pool.query(
        `SELECT id, user_name AS "user", content, kind, created_at AS ts
           FROM messages
          WHERE room_id = $1 AND id > $2 AND ($3::bigint IS NULL OR id < $3)
          ORDER BY id DESC
          LIMIT $4`,
        [roomId, afterId, beforeId, limit + 1]
    );
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return { messages: rows.reverse(), hasMore };
}

// Join + aggregate + window function: per-user counts and the room total in one query.
async function roomStats(roomId) {
    const { rows } = await pool.query(
        `SELECT r.name,
                r.created_at                    AS "createdAt",
                m.user_name                     AS "user",
                count(*)::int                   AS messages,
                (sum(count(*)) OVER ())::int    AS total
           FROM rooms r
           JOIN messages m ON m.room_id = r.id AND m.kind = 'user'
          WHERE r.id = $1
          GROUP BY r.id, m.user_name
          ORDER BY messages DESC, m.user_name
          LIMIT 5`,
        [roomId]
    );
    return rows;
}

module.exports = { pool, migrate, createRoom, findRoom, insertMessage, fetchMessages, roomStats };
