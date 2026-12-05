-- Rooms: one row per chat room. password_hash NULL = public room.
CREATE TABLE rooms (
    id            BIGSERIAL PRIMARY KEY,
    name          TEXT        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
    password_hash TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Case-insensitive uniqueness ("Room" and "room" are the same room).
CREATE UNIQUE INDEX rooms_name_lower_uq ON rooms (lower(name));

-- Messages: belong to exactly one room; deleted with the room.
CREATE TABLE messages (
    id         BIGSERIAL PRIMARY KEY,
    room_id    BIGINT      NOT NULL REFERENCES rooms (id) ON DELETE CASCADE,
    user_name  TEXT        NOT NULL CHECK (char_length(user_name) BETWEEN 1 AND 30),
    content    TEXT        NOT NULL CHECK (char_length(content) BETWEEN 1 AND 2000),
    kind       TEXT        NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'system')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Serves both "latest N" and keyset pagination: WHERE room_id = $1 AND id < $2 ORDER BY id DESC.
CREATE INDEX messages_room_id_id_idx ON messages (room_id, id DESC);
