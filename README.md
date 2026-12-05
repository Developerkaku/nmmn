# KaakuChat

**KaakuChat** is a real-time group chat web app that lets users create or join chat rooms and chat with others instantly. Built using Node.js and Socket.io, it supports dynamic room creation, user presence tracking, and responsive UI.

## Live Demo
[**Live KaakuChat**](https://developerkaku.github.io/kakuchat.com)

## Features
- Real-time messaging using WebSockets
- Create or join chat rooms
- Randomized loader animation (e.g., "Powering up to 73%...")
- Server sleeps after 15 mins of inactivity (free-tier hosting)
- Messages persisted in PostgreSQL; paginated history ("Load older messages") and per-room stats
- Room passwords hashed with bcrypt; signed, expiring room-access tokens for WebSocket auth
- Simple, responsive UI

## Tech Stack
- Frontend: HTML, CSS, JavaScript
- Backend: Node.js, Express.js
- Real-time: Socket.io
- Database: PostgreSQL (`pg`), SQL migrations
- Deployment: Render

## Database
Two tables (`migrations/001_init.sql`): `rooms` (case-insensitive unique name, optional bcrypt hash) and `messages` (FK to `rooms`, `ON DELETE CASCADE`, length/kind CHECK constraints). History queries use keyset pagination on the composite index `messages (room_id, id DESC)`. All queries are parameterized; room creation runs in a transaction; `/stats` uses a join + GROUP BY + window function. Migrations run automatically on startup.

## Getting Started
> **Requires** Git, Node.js 18+, and a PostgreSQL database.

```bash
git clone https://github.com/Developerkaku/kaakuchat.git
cd kaakuchat
npm install
cp .env.example .env   # then export these variables (or set them in your host's dashboard)
createdb kaakuchat
DATABASE_URL=postgresql://user:password@localhost:5432/kaakuchat npm start
```

Environment variables: `DATABASE_URL`, `DATABASE_SSL=true` (hosted Postgres), `SESSION_SECRET`, `PORT`.

Run tests (needs a reachable Postgres; **wipes the `rooms`/`messages` tables of the target DB**, so use a throwaway database):
```bash
DATABASE_URL=postgresql://user:password@localhost:5432/kaakuchat_test npm test
```
---
## Screenshots
<img src="screenshot.png" alt="Girl in a jacket" width="650" height="500">
