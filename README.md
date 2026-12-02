# GemChat

Real-time one-to-one messaging with a built-in Gemini assistant, **Buddy**.

- 💬 Real-time chat over WebSockets, with sent / delivered / read receipts and typing indicators
- 🤖 Chat with Buddy directly, or start any message with `@buddy` to ask it inside a conversation
- 🟢 Live presence and "last seen"
- 🔐 Google sign-in; every request and socket connection is authenticated server-side
- 📱 Responsive, accessible UI with light, dark and system themes

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design, data model and the full REST and
Socket.IO protocol.

## Repository layout

```
backend/    Node.js API + Socket.IO server (Express 5, Firebase Admin, Gemini)
frontend/   Static web client (HTML, CSS, native ES modules — no build step)
e2e/        Playwright end-to-end tests (run against the mock backend)
firebase/   Firestore & Storage security rules
docs/       Architecture and protocol documentation
```

## Quick start (no credentials needed)

The mock server runs the real backend code with in-memory Firestore, fake auth and a fake AI,
and serves the frontend on the same port.

```bash
npm install                 # root: lint, format and e2e tooling
npm install --prefix backend
npm run dev:mock            # http://localhost:3001
```

In VS Code you can instead run **GemChat demo** from Run and Debug: it installs the backend
dependencies, starts the mock server and opens the app in your browser.

Open http://localhost:3001 and click **Continue with Google**: in mock mode a picker lets you
sign in as one of the demo users (Alice, Bob or Carol) with no Google account. Each browser tab
keeps its own user, so open a second tab to chat with yourself. Buddy replies with a mock answer.
The mock server listens on `127.0.0.1` only (override with `HOST`).

## Running against real Firebase and Gemini

1. Create a Firebase project with **Authentication → Google** enabled and a Firestore database.
2. Create a service account key (Project settings → Service accounts) and a
   [Gemini API key](https://aistudio.google.com/apikey).
3. Copy `backend/.env.example` to `backend/.env` and fill it in (see the table below).
4. Put your Firebase web config in `frontend/js/config.js` (or define `window.GEMCHAT_CONFIG`
   before the app scripts load).
5. Start the backend and serve the frontend:

   ```bash
   npm start --prefix backend          # API on http://localhost:3001
   npx serve frontend -l 8080          # or any static file server
   ```

   Add `http://localhost:8080` to `CORS_ORIGINS` and to Firebase Auth's authorised domains.

### Backend environment variables

| Variable                         | Required | Description                                                               |
| -------------------------------- | -------- | ------------------------------------------------------------------------- |
| `PORT`                           | no       | HTTP port (default `3001`)                                                |
| `NODE_ENV`                       | no       | `production` in deployed environments                                     |
| `CORS_ORIGINS`                   | yes\*    | Comma-separated list of allowed frontend origins                          |
| `FIREBASE_PROJECT_ID`            | yes†     | Service account project id                                                |
| `FIREBASE_CLIENT_EMAIL`          | yes†     | Service account client email                                              |
| `FIREBASE_PRIVATE_KEY`           | yes†     | Service account private key (`\n` escapes are supported)                  |
| `GOOGLE_APPLICATION_CREDENTIALS` | †        | Path to a service account JSON file, instead of the three vars above      |
| `GEMINI_API_KEY`                 | yes      | Gemini API key                                                            |
| `GEMINI_MODEL`                   | no       | Gemini model id (default `gemini-3.5-flash-lite`)                         |
| `LOG_LEVEL`                      | no       | `fatal`, `error`, `warn`, `info` (default), `debug`, `trace`              |
| `TOKEN_REVOCATION_CHECK_MINUTES` | no       | How often open sockets re-check for revoked sessions (default 5, 0 = off) |

\* Required in production. † Provide either the three `FIREBASE_*` variables or
`GOOGLE_APPLICATION_CREDENTIALS`.

## Deployment

- **Backend** (e.g. Render): root directory `backend`, build `npm ci --omit=dev`, start
  `npm start`, health check path `/health`. Set the environment variables above, including
  **`NODE_ENV=production`** (Render does not set it; without it localhost origins are allowed and
  the proxy is not trusted for rate limiting) and `CORS_ORIGINS=https://<your-hosting-domain>`.
  The server keeps presence and rate limits in memory, so run a single instance (scaling out
  would need the Socket.IO Redis adapter).
- **Frontend** (Firebase Hosting): `firebase deploy --only hosting` from the repository root.
  `firebase.json` serves `frontend/` and adds security headers.
- **Sign-in domain**: sign-in uses a popup and falls back to a redirect only when popups are
  blocked. For the redirect fallback to work in browsers that partition third-party storage
  (Safari, recent Chrome), set `authDomain` in `frontend/js/config.js` to the domain that serves
  the app (Firebase Hosting serves `/__/auth/` itself) and add it to Auth's authorised domains.
- **Security rules**: `firebase deploy --only firestore:rules,storage`. The rules deny all direct
  client access because the browser only uses Firebase for sign-in; all data flows through the
  backend.

## Known limitations

- The contact directory lists every user who has signed in, including their email address.
  Restrict it (for example to invited contacts) before opening the app to the public.
- Presence, rate limits and Socket.IO rooms live in memory, so the backend must run as a single
  instance.
- Conversations created by the previous version appear in the sidebar once either participant
  sends or reads a message in them; their history is fully readable.

## Development

```bash
npm run lint            # ESLint (backend, frontend, e2e)
npm run format          # Prettier
npm run test:backend    # unit + integration tests (node --test)
npm run test:frontend   # frontend unit tests (node --test)
npm run test:e2e        # Playwright end-to-end tests (starts the mock server)
npm test                # everything
```

CI (`.github/workflows/ci.yml`) runs lint, formatting, unit, integration and end-to-end tests on
every pull request.
