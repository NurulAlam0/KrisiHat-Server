# KrishiHaat API Server

The backend API for KrishiHaat. It is a TypeScript and Express service backed
by MongoDB/Mongoose, with role-protected APIs, Stripe payment processing, and
the Gemini-powered assistant.

For the complete full-stack project overview, see the [project README](../README.md).

## Requirements

- Node.js 20.9 or later
- npm
- MongoDB for database-backed features

## Local setup

From the `server/` directory:

```powershell
npm ci
Copy-Item .env.example .env
```

Set the required connection and integration values in `.env`, then start the
development server:

```powershell
npm run dev
```

The API listens on `http://localhost:5000` by default. Configure the matching
frontend origin in `CLIENT_URL`. The server loads `server/.env` automatically;
do not commit it or share its secrets.

## Environment

`server/.env.example` documents the supported variables. Defaults are provided
for local development where possible.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port; defaults to `5000`. |
| `NODE_ENV` | `development`, `test`, or `production`; defaults to `development`. |
| `CLIENT_URL` | Allowed browser origin for CORS; defaults to `http://localhost:3000`. |
| `MONGODB_URI` | MongoDB connection URI with the database name in its path (for example, `/krishihat_dev`). Without it, the process can start, but database readiness and data-backed features are unavailable. |
| `BETTER_AUTH_URL` | Client's BetterAuth base URL; defaults to `http://localhost:3000`. |
| `BETTER_AUTH_JWKS_URL` | JWT signing-key endpoint; defaults to `${BETTER_AUTH_URL}/api/auth/jwks`. |
| `BETTER_AUTH_ISSUER`, `BETTER_AUTH_AUDIENCE` | JWT verification values; default to `BETTER_AUTH_URL`. |
| `BETTER_AUTH_SECRET`, `JWT_SECRET` | Optional server-only secrets. |
| `STRIPE_SECRET_KEY` | Optional Stripe test-mode secret key (`sk_test_...`). |
| `STRIPE_WEBHOOK_SECRET` | Optional Stripe webhook signing secret. |
| `STRIPE_CURRENCY` | Optional three-letter currency code. |
| `STRIPE_TEST_ACCOUNT_ID` | Optional Stripe test account ID. |
| `GEMINI_API_KEY` | Optional Gemini API key for AI responses. |
| `GEMINI_MODEL` | Gemini model name; defaults to `gemini-2.5-flash`. |
| `CROP_IMAGE_ALLOWED_ORIGINS` | Optional comma-separated HTTPS origins allowed for crop images. |
| `BATCH_IMAGE_ALLOWED_ORIGINS` | Optional comma-separated HTTPS origins allowed for batch images. |

Keep all secret values server-side. Never add secret values to source control or
prefix server secrets with `NEXT_PUBLIC_`.

## Health checks

- `GET /health` reports whether the HTTP process is running.
- `GET /health/ready` returns `200` when MongoDB is connected and `503` otherwise.

## API groups

All API routes use the `/api` prefix:

| Prefix | Purpose |
| --- | --- |
| `/api/crops` | Crop catalog and admin crop management |
| `/api/batches` | Public harvest discovery and batch management |
| `/api/operator`, `/api/operator/batches` | Operator dashboard and batches |
| `/api/orders` | Buyer orders |
| `/api/payments` | Checkout and payment history |
| `/api/payments/stripe/webhook` | Stripe webhook |
| `/api/admin` | Admin dashboards and reports |
| `/api/admin/users` | User administration and operator verification |
| `/api/ai` | AI assistant |
| `/api/uploads` and `/uploads` | Image upload API and uploaded images |

Authentication routes are served by the Next.js client application's
BetterAuth endpoints. This API validates access tokens using the configured
BetterAuth JWKS, issuer, and audience.

## Tests and checks

```powershell
npm run typecheck
npm run lint
npm test
```

`npm test` runs unit tests and does not require a database. Integration tests
are optional and require a disposable MongoDB test deployment:

```powershell
$env:MONGODB_TEST_URI = "mongodb://localhost:27017/krishihaat_test"
npm run test:db
```

The database name in the test URI must end in `_test`. Never point integration
tests at a development or production database.

## Build and run

```powershell
npm run build
npm start
```

`npm start` runs the compiled server from `dist/`. In deployment, provide the
environment variables through the hosting platform, set `CLIENT_URL` and the
BetterAuth verification values for the deployed client, and use a persistent
storage volume if uploaded files must survive server restarts.

## Database scripts

Available scripts include `npm run db:indexes`, `npm run db:migrate:payments`,
`npm run db:backfill-batch-refs`, `npm run db:backfill-order-refs`,
`npm run db:seed`, and `npm run db:provision:dev`. Review each script and verify
the configured database before running any data-changing command.
