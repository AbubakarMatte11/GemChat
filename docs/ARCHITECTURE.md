# GemChat architecture

GemChat is a real-time 1:1 messaging app with a built-in Gemini assistant ("Buddy").

```
┌────────────────────────┐   HTTPS (REST, Bearer ID token)   ┌──────────────────────────┐
│ frontend/ (static)     │ ────────────────────────────────▶ │ backend/ (Node, Express) │
│ Firebase Hosting       │   WebSocket (Socket.IO, token in   │ Render / any Node host   │
│ Vanilla ES modules     │ ◀──────────────────────────────── │                          │
│ Firebase Auth (Google) │          handshake auth)          │  ├─ Firebase Admin       │
└────────────────────────┘                                    │  │   (Auth + Firestore)  │
                                                              │  └─ Gemini (@google/genai)│
                                                              └──────────────────────────┘
```

- The browser only talks to Firebase for **sign-in**. All data access goes through the backend,
  which verifies the Firebase ID token on every REST request and on every socket handshake.
  Firestore and Storage security rules therefore deny all direct client access.
- The backend never trusts identity fields sent by the client. The author of a message is
  always taken from the verified token.

## Identity and IDs

| Concept         | Value                                                             |
| --------------- | ----------------------------------------------------------------- |
| User ID         | Firebase Auth `uid`                                               |
| Buddy (AI) ID   | the constant `buddy-ai`                                           |
| Conversation ID | the two participant IDs, sorted, joined with `_` (e.g. `abc_xyz`) |

Clients address conversations by **`peerId`** (the other participant). The server derives the
conversation ID itself, so a client cannot read or write a conversation it is not part of.
A `peerId` is valid only if it is `buddy-ai` or an existing Firebase Auth user other than the caller.

## Data model (Firestore)

```
users/{uid}
  name, email, picture, lastSeen (number, ms), updatedAt (number, ms)

chats/{conversationId}
  participants: [uidA, uidB]          // sorted
  lastMessage:  { id, authorId, authorName, text, type, createdAt } | null
  updatedAt:    number (ms)
  unread:       { [uid]: number }     // unread counter per participant
  readAt:       { [uid]: number }     // read watermark (ms)
  deliveredAt:  { [uid]: number }     // delivery watermark (ms)

chats/{conversationId}/messages/{messageId}
  authorId, authorName, text, type ('text' | 'ai'), clientId?, timestamp (Firestore Timestamp)
```

`timestamp` is kept as the ordering field because existing (legacy) messages use it.
Legacy message documents look like
`{ message, author: {uid, name, email} | 'Buddy AI', roomId, time, status, timestamp }`
and are normalised on read (`message`→`text`, `author.uid`→`authorId`, `'Buddy AI'`→`buddy-ai`/`ai`).
Legacy conversations have no `chats/{id}` document; they still open and show history.

### Message status (watermarks)

Per-message status writes are replaced with per-conversation watermarks, the approach used by
production messengers. For a message authored by me in a conversation with peer P:

- `read` if `message.createdAt <= readAt[P]`
- `delivered` if `message.createdAt <= deliveredAt[P]`
- `sent` otherwise (and `pending` / `failed` client-side before the server acknowledges)

The server stamps `readAt` / `deliveredAt` with its own clock when it receives
`conversation:read` / `conversation:delivered`. Clients debounce these events (250 ms) but send a
pending read receipt immediately when the user leaves the chat, so messages arriving after that
are not marked read.

When a chat with unread messages is opened, the client shows an "N unread messages" divider
before the first of them (counted back from the newest message at that moment, loading older
pages if needed) and scrolls to it; it goes away when the user replies or leaves the chat.

## REST API

Base URL: `API_BASE_URL`. Every `/api/*` route requires `Authorization: Bearer <Firebase ID token>`.
Errors always have the shape `{ "error": { "code": string, "message": string } }`.

| Method & path                                                                   | Response                                                                                                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /health`                                                                   | `200 { status: "ok", uptime: number }` (no auth)                                                                                                       |
| `GET /api/me`                                                                   | `{ user: User }`                                                                                                                                       |
| `GET /api/contacts`                                                             | `{ contacts: Contact[] }` — Buddy first, then users by name, excluding the caller                                                                      |
| `GET /api/conversations`                                                        | `{ conversations: Conversation[] }` sorted by `updatedAt` desc                                                                                         |
| `GET /api/conversations/:peerId/messages?before=<ms>&limit=<1-100, default 50>` | `{ messages: Message[] (ascending), hasMore: boolean, peerReadAt: number, peerDeliveredAt: number }` — the newest `limit` messages older than `before` |

Error codes: `unauthorized` (401), `forbidden` (403), `not_found` (404), `bad_request` (400),
`rate_limited` (429), `internal` (500), `unavailable` (503 — transient, e.g. token keys could not be
fetched; retry, do not sign the user out).

```ts
type User = { uid: string; name: string; email: string | null; picture: string | null };
type Contact = User & { online: boolean; lastSeen: number | null; isBot: boolean };
type Message = {
  id: string;
  conversationId: string;
  authorId: string;
  authorName: string;
  text: string;
  type: 'text' | 'ai';
  createdAt: number /* ms */;
  clientId: string | null;
};
type Conversation = {
  id: string;
  peerId: string;
  lastMessage: Message | null;
  updatedAt: number;
  unreadCount: number;
  peerReadAt: number;
  peerDeliveredAt: number;
};
```

## Socket.IO protocol

Connect with `io(API_BASE_URL, { auth: (cb) => getIdToken().then((token) => cb({ token })) })`.
The function form means every reconnect sends a fresh token. A missing or invalid token fails the
handshake with `connect_error` whose `message` is `"unauthorized"`.
Other handshake failures are `"unavailable"` (Google's token-signing keys could not be fetched —
transient, retry) and `"rate_limited"` (more than 60 handshakes per minute per IP, 10 connects per
10 s per user, or 10 concurrent sockets per user). Clients retry both with backoff and never sign
the user out for them. A socket is disconnected by the server when its ID token expires; the client
reconnects with a fresh token.

Revoked sessions (`revokeRefreshTokens`) and disabled users are checked with
`verifyIdToken(token, checkRevoked)` on every handshake and then every
`TOKEN_REVOCATION_CHECK_MINUTES` (default 5) on each open socket; a socket that fails the check is
disconnected, and its reconnect is refused as `unauthorized`, so the client signs out. If the
check cannot reach Firebase Auth the socket stays connected and is checked again next time. REST
requests skip this check (it costs an Auth API call), so a revoked session keeps REST access until
its ID token expires (at most 1 h).

On connect the server joins the socket to the private room `user:{uid}`. All events for a user are
delivered to that room, so every open tab receives them, including events for conversations that
are not open.

Every client→server event that takes an acknowledgement callback answers with
`{ ok: true, data }` or `{ ok: false, error: { code, message } }`.

### Client → server

| Event                    | Payload                         | Ack `data`    |
| ------------------------ | ------------------------------- | ------------- |
| `message:send`           | `{ peerId, text, clientId }`    | `{ message }` |
| `conversation:read`      | `{ peerId }`                    | `{ at }`      |
| `conversation:delivered` | `{ peerId }`                    | `{ at }`      |
| `typing`                 | `{ peerId, isTyping: boolean }` | (no ack)      |

- `text` is trimmed; 1–4000 characters after trimming.
- `clientId` is a client-generated id (≤ 64 chars) echoed back on the stored message so the
  sender can reconcile its optimistic bubble.
- Rate limits: 30 `message:send` per 10 s per user; 10 Buddy requests per minute per user.

### Server → client

| Event             | Payload                                                       | Sent to                      |
| ----------------- | ------------------------------------------------------------- | ---------------------------- |
| `message:new`     | `{ message: Message }`                                        | both participants (all tabs) |
| `receipt:update`  | `{ conversationId, userId, type: 'delivered' \| 'read', at }` | both participants            |
| `typing`          | `{ conversationId, userId, isTyping }`                        | the other participant        |
| `presence:update` | `{ userId, online: boolean, lastSeen: number \| null }`       | everyone                     |
| `notice`          | `{ conversationId, level: 'info' \| 'error', text }`          | the requesting user          |

### Buddy (AI)

- In the conversation with `buddy-ai`, every message gets a reply.
- In a conversation between two people, a message starting with `@buddy` (case-insensitive, word
  boundary) gets a reply visible to both participants. The prompt is the text after `@buddy`.
- While generating, the server emits `typing` with `userId: "buddy-ai"`.
- The last 20 messages of the conversation are sent as context. Buddy messages map to the
  `model` role; everything else maps to `user`, prefixed with the author's name.
- Failures, timeouts (20 s) and rate limiting produce a `notice` to the requester instead of a
  stored message.
- In the Buddy conversation the server sets Buddy's `deliveredAt` and `readAt` watermarks when it
  receives a message.

## Presence

The server counts sockets per user. A user is online while at least one socket is connected;
when the last one disconnects the server writes `users/{uid}.lastSeen` and broadcasts
`presence:update` with `online: false`. On connect it upserts the user's profile from the token
and marks pending messages in all their conversations as delivered (emitting `receipt:update`).
Buddy is always online.
