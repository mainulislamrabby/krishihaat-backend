# KrishiHaat Backend

## Overview

KrishiHaat backend is a Node.js + Express + TypeScript modular API server. It follows the Module 57 feature-based pattern: each functional area (admin, ai, batch, crop, operator, order, payment) lives in its own `modules/<name>/` directory with its own route, controller, service, validation, interface, and model. The server uses MongoDB via Mongoose, BetterAuth for JWT-authenticated roles (user/operator/admin), SSLCommerz for payments, and Google Gemini (backend-only) for the AI assistant.

The API is mounted under `/api/` with role-protected routes:
- `/api/auth` — BetterAuth registration, login, Google OAuth
- `/api/crops` — public list + admin CRUD
- `/api/batches` — public open listings + operator/admin management
- `/api/orders` — buyer placement + own-order reads
- `/api/payments` — payment history (buyer)
- `/api/operator` — operator dashboard stats (verified only)
- `/api/admin` — admin dashboard endpoints
- `/api/ai` — AI assistant (Task 15, verifyToken only)

## Actual Backend Packages

Dependencies (from `krishihaat-backend/package.json`):

- `express` (^5.3.0) — web server
- `cors` (^2.8.6) — CORS middleware
- `dotenv` (^18.0.10) — environment file loading
- `mongoose` (^9.13.6) — MongoDB ODM
- `mongodb` (^7.10.1) — raw MongoDB driver
- `zod` (^4.6.7) — request validation
- `better-auth` (^1.7.31) — authentication & authorization
- `@better-auth/core` (^1.7.31) — core BetterAuth
- `@google/genai` (^3.12.0) — Google Gemini SDK (backend only)
- `sslcommerz-lts` (^1.2.0) — SSLCommerz payment integration
- `typescript` (^7.1.2) — language tooling

DevDependencies:

- `@types/cors` (^2.8.19)
- `@types/express` (^5.0.6)
- `@types/node` (^26.6.12)
- `tsx` (^4.23.16) — test runner & dev server
- `typescript` (^7.1.2)

## Setup Instructions & Prerequisites

1. Install Node.js (compatible with project engines).
2. Install MongoDB and ensure a running instance. The database name `krishihaat` is used by default (BetterAuth stores users/sessions/accounts/verifications there; no separate users model).
3. (Optional) Set up Google OAuth credentials at console.cloud.google.com if Google sign-in is needed; configure `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` in env.
4. Obtain SSLCommerz sandbox store ID, store password, and set `SSL_COMMERZ_STORE_IS_LIVE=false`.
5. Copy `.env.example` to `.env` and fill real values — **never commit `.env`** (already gitignored).

```bash
cd krishihaat-backend
npm install
cp .env.example .env
```

## Exact Scripts from `package.json`

| Script | Command |
|---|---|
| `npm run dev` | `tsx watch src/server.ts` — starts Express with live reload (default http://localhost:5000) |
| `npm run build` | `tsc -p tsconfig.build.json` — TypeScript compilation to `dist/` |
| `npm run start` | `node dist/server.js` — production Node server |
| `npm run typecheck` | `tsc --noEmit` — type-check only, no code gen |
| `npm run seed:crops` | `tsx src/scripts/seed-crops.ts` — seeds active crops into MongoDB |
| `npm test` | `tsx --test tests/payment-ipn-signature.test.ts tests/payment-ipn-status.test.ts tests/payment-callbacks-regression.test.ts tests/payment-race-conditions.test.ts tests/ai-chat.test.ts` — runs the full test suite (includes stubbed AI tests) |

## Environment Variable Reference (from `.env.example`, names and purposes only)

> **Do not read, print, copy, or modify actual `.env` secrets.** Use `.env.example` as the reference for variable names and purposes only.

| Variable | Purpose |
|---|---|
| `NODE_ENV` | Runtime environment (`development`) |
| `HOST` | Server bind address (`0.0.0.0`) |
| `PORT` | Server port (`5000`) |
| `MONGO_URL` | MongoDB connection string (must match frontend's DB) |
| `MONGO_DB_NAME` | Optional database name override; test suites set this to `krishihaat_test`; production leave unset |
| `CORS_ORIGIN` | Allowed frontend origin for CORS (e.g. `http://localhost:3000`) |
| `BETTER_AUTH_URL` | Public base URL; must match frontend `BETTER_AUTH_URL` for JWT `iss`/`aud` verification |
| `SSL_COMMERZ_STORE_ID` | SSLCommerz sandbox store ID (secret) |
| `SSL_COMMERZ_STORE_PASSWORD` | SSLCommerz sandbox store password (secret) |
| `SSL_COMMERZ_STORE_IS_LIVE` | Set to `"true"` for live mode; `"false"` for sandbox |
| `SSL_COMMERZ_CALLBACK_BASE_URL` | Backend base URL for building SSLCommerz callback URLs |
| `FRONTEND_BASE_URL` | Public base URL for post-callback browser redirects (falls back to CORS_ORIGIN, then BETTER_AUTH_URL) |
| `GEMINI_API_KEY` | **Backend only** — Google Gemini API key; used exclusively in `src/modules/ai/ai.service.ts` |
| `GEMINI_AI_MODEL` | **Backend only** — Gemini model name (e.g. `gemini-1.5-flash`); used in `src/modules/ai/ai.service.ts` |

### Gemini AI Assistant (backend-only)

- The `GEMINI_API_KEY` and `GEMINI_AI_MODEL` are configured **only on the backend**.
- These values are **never exposed to the frontend** or sent in any API request from the browser.
- If either variable is missing or empty, the backend returns a controlled 503 `AI_NOT_CONFIGURED` error (no fallback model).
- The frontend only calls `POST /api/ai/chat` via the `apiFetch` utility; it never references `GEMINI_API_KEY`, `GEMINI_AI_MODEL`, or `@google/genai`.

## API Module / Route Overview (based on actual mounted routes)

| Mounted Path | Module | Auth requirement |
|---|---|---|
| `/api/auth` | BetterAuth routes | Public (no JWT required; registers/login in) |
| `/api/crops` | `src/modules/crop/` | `verifyToken`; admin routes additionally require `verifyAdmin` |
| `/api/batches` | `src/modules/batch/` | `verifyToken`; owner/operator enforcement in services |
| `/api/orders` | `src/modules/order/` | `verifyToken` + `verifyUser` for buyer-owned reads/writes |
| `/api/payments` | `src/modules/payment/` | `verifyToken`; buyer reads own payments |
| `/api/operator` | `src/modules/operator/` | `verifyToken` + `verifyOperator` |
| `/api/admin` | `src/modules/admin/` | `verifyToken` + `verifyAdmin` |
| `/api/ai` | `src/modules/ai/` | `verifyToken` only (any authenticated role) |

## Gemini Endpoint, Authentication, Request/Response Contract

### Endpoint

- **Method:** `POST`
- **Path:** `/api/ai/chat` (mounted under `/api/ai`)
- **Auth:** `verifyToken` only — any signed-in user (role user/operator/admin) may call it. Identity never comes from the request body.

### Request (validated by Step 1 zod schema)

```json
{
  "messages": [
    { "role": "user" | "assistant", "content": "..." },
    ...
  ]
}
```

- 1–10 messages total
- Each message: `role` must be `"user"` or `"assistant"` (strict zod; `"system"` or any extra role rejected)
- Each message: `content` must be trimmed, non-empty, <=2000 characters
- Total characters across all messages <= 10000
- **Last message must be from the user** (validated; if not, 400 validation error)
- **Strict object:** no extra properties allowed beyond `messages` (no system instructions, no DB context, no identity)

### Response

- **Success:** `{ "reply": "assistant text" }` — the Gemini-generated reply string.
- **Error (controlled mapping):**
  - 429 → `AI_RATE_LIMITED` with "The assistant is receiving too many requests right now. Please try again in a moment."
  - 401 / 403 → `AI_AUTH_FAILED` with "The AI assistant is temporarily unavailable. Please try again later."
  - Other HTTP status (including 5xx) → `AI_SERVICE_ERROR` with same friendly message.
  - Missing `GEMINI_API_KEY` or `GEMINI_AI_MODEL` → 503 `AI_NOT_CONFIGURED` with "The AI assistant is not available right now. Please try again later."

### Live Catalog Context (built server-side)

- **Active crops:** fetched with `Crop.find({ isActive: true }).select("name category season description").sort({ name: 1 }).limit(100).lean()`
- **Open batches:** fetched with `Batch.find({ status: "open" }).select("title cropName category district harvestDate pricePerKg minOrderKg availableKg deliveryCharge status").sort({ createdAt: -1 }).limit(20).lean()`
- **Fields selected are public only** — no operator emails, no user order/payment data, no private account history.
- **Descriptions truncated** to 200 characters in the context.
- **Read-only:** no DB writes of any kind per request.
- **Failure degrades gracefully:** if the DB read fails, context is `null`; the model receives an explicit "unavailable" marker and must not invent availability, prices, harvest dates, or quantities.

### Configuration

- `GEMINI_API_KEY` and `GEMINI_AI_MODEL` must be set in the backend `.env`.
- Missing either → controlled 503 `AI_NOT_CONFIGURED`; no fallback model is substituted.
- The Gemini client is lazily created via an injectable factory; tests can override it with `setGeminiClientFactoryForTests()` without making real API calls.

### Limitations

- **No conversation persistence:** History is held client-side and sent statelessly per request. No Mongoose model/collection for AI conversations (KrishiHaat has exactly five application collections: users, crops, batches, orders, payments).
- **No sixth application collection:** AI conversation data is not stored in MongoDB.
- **Assistant cannot place, modify, or cancel orders:** System instruction explicitly forbids this; assistant directs users to their account dashboard.
- **No private data in context:** No user email, order history, payment details, or operator private data is included in the catalog context sent to Gemini.

## Testing Instructions & Limitations

- **Backend `npm test`:** Runs 5 test files via `tsx --test`, using an isolated `krishihaat_test` database. The AI chat test (`tests/ai-chat.test.ts`) uses real EdDSA/JWKS JWTs for auth, seeds test-crop and test-open-batch data, and stubs the Gemini client — **no real Gemini API calls are made** and no production data is touched. All 9 test assertions cover auth, validation, context, and error/key-leak cases.
- **Backend `npm run typecheck`:** `tsc --noEmit` — ensures no type errors in the source.
- **Frontend `npm run lint`:** ESLint (verified exit 0; no Gemini SDK or API key references in `src/`).
- **Frontend `npm run build`:** Next.js build with TypeScript compilation (verified exit 0; `/assistant` page compiles and prerenders cleanly).

> **Important:** The automated AI tests do not make real Gemini API calls. They verify the payload format, role mapping, error mapping, and that the controlled config error fires when `GEMINI_API_KEY`/`GEMINI_AI_MODEL` are missing. Real Gemini responses only occur when the server runs with both variables configured and an actual conversation is sent.

## Link to Frontend

- Frontend README (primary assignment documentation): `krishihaat-frontend/README.md`
- Frontend GitHub repo: `https://github.com/mainulislamrabby/krishihaat-frontend.git`
- Live frontend URL placeholder: `<ADD_DEPLOYED_FRONTEND_URL>`

---

*Generated from the KrishiHaat Assignment 10, Category 0008 codebase. Factual information only; placeholders marked `<...>` where values await deployment/configuration. No `.env` secrets were read or copied.*