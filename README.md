# Discount Me backend

## Project

Backend for "Discount Me", a multi-role marketplace with delivery: customers, vendors, riders, brokers and admins. Built with Express 4, TypeScript, Mongoose 8 (MongoDB Atlas), Stripe (Checkout, Subscriptions and Connect payouts), S3 uploads and Socket.IO chat. CommonJS output.

## Commands

```bash
npm run dev        # ts-node-dev with --respawn --poll --transpile-only (no type checking)
npx tsc --noEmit   # type-check; dev mode skips this, so run it before committing
npm run build      # tsc -> dist/
npm run start:prod # node dist/server.js
npm run seed       # run DB seeders standalone (seed:prod uses dist/)
```

- **Tests:** there are none. `npm test` is a placeholder that exits 1. Verify changes with `npx tsc --noEmit` plus targeted scripts run through `node -r ts-node/register/transpile-only <file>`.
- **Lint:** `npm run lint` currently fails because there is no ESLint flat config in the repo.
- **Package manager:** npm only, using `package-lock.json`. Don't add other lockfiles.
- **Docker:** the multi-stage `Dockerfile` has targets `dev` (hot reload) and `prod` (the default: compiled `dist/`, prod deps only, non-root `node` user, healthcheck).
  - Dev: `docker compose up --build` (source mounted; add `--profile local-db` for an optional local Mongo).
  - Prod: `docker compose -f docker-compose.prod.yml up -d --build`.
  - `.env` is excluded from the image and passed at runtime via `env_file`. Compose forces `IP_ADDRESS=0.0.0.0` inside the container.
  - The prod image must include `src/app/emailTemplates/`, because services read the templates from `./src/app/emailTemplates/*.html` relative to the working directory.

## Architecture

**Startup:** `src/server.ts` connects Mongo, starts HTTP and Socket.IO, then calls `runSeeders()`. If the port is busy it exits with an `EADDRINUSE` message. Seeders live in `src/app/seeders/` and are registered in `seeders/index.ts`. They are idempotent and also run standalone via `npm run seed` (entry point `src/seed.ts`). The admin seeder creates `admin@gmail.com` only when it's missing, with the password from `ADMIN_PASSWORD` (minimum 12 characters; seeding is skipped if that's unset).

**Module pattern:** each feature in `src/app/modules/<name>/` has the same files: `*.routes.ts`, `*.controller.ts`, `*.service.ts`, `*.model.ts`, `*.validation.ts` (Zod v4) and `*.interface.ts`. All routers mount under `/api/v1` in `src/app/routes/index.ts`.
- **Controllers** are wrapped in `utils/handleAsyncRequest` and respond via `utils/successResponse`.
- **Services** hold all business logic and export a default object of functions.
- **Errors:** throw `classes/appError.AppError(status, msg)`. `middlewares/globalErrorHandler.ts` formats Zod, Mongoose, duplicate-key and JWT errors.

**Route middleware order:** `authVerify([...roles])`, then `requireActiveSubscription([...roles])`, then `uploadWithMulter` (`utils/awss3.ts`, multer-s3), then `validate(schema, { formData })`.
- `validate` with `formData: true` reads the JSON string in the multipart `data` field, or the plain body when `data` is missing. Either way the body is validated and `req.body` is replaced with the parsed result, so unknown keys never reach a service.
- Without `formData`, `validate` checks the body but leaves `req.body` unchanged.

**Identity model:** there are two layers.
- `AuthModel` (`modules/auth/auth.model.ts`) is the single credential record: email, password hash, `role` (`user | vendor | rider | broker | admin`), approval, block and delete flags, OTP state and `free_trial_end_date`.
- Each role also has its own profile collection (`UserModel`, `VendorModel`, `RiderModel`, `BrokerModel`, `AdminModel`). The two layers are linked by **email**, not ObjectId.
- `authVerify` decodes the JWT, re-loads `AuthModel` by email and puts `{ email, role, ... }` on `req.user`. Services then look up the role profile by `req.user.email`.
- Vendors own a `Store`. Products and orders are scoped by `store`.

**Paid features:** vendors, riders and brokers need an active Stripe subscription or a free trial to use gated routes (`requireActiveSubscription`).

**Money flow:**
1. **Pricing:** `modules/order/order.checkout.ts` is the only place an order is priced. `priceCheckout` reads prices, discounts and the store from the database, works out shipping ($2 per mile from the store, delivery only) and the customer discount (the larger of first-responder and reward tier). Amounts sent by the client are ignored.
2. **Cash orders:** `POST /orders` creates the orders (`payment_method: cash`, `unpaid`) and runs `finalizePlacedOrders` (empties the cart, dine-in voucher, delivery request, reward points).
3. **Card orders:** `POST /payments/create-payment-session` creates `pending` orders and a Stripe Checkout session and returns `{ url, orderIds }`. Nothing is consumed yet. `GET /payments/handle-payment-success?session_id=` or the `checkout.session.completed` webhook marks them paid, runs `finalizePlacedOrders` and `settlementServices.createSettlementsForOrders`; both paths are safe to repeat. `checkout.session.expired` cancels the pending orders. Unpaid card orders are hidden from order lists (`PLACED_ORDER_FILTER`).
4. **Stock:** adding to the cart reserves stock atomically (`quantity >= n` is part of the update); removing gives it back.
5. **Vendor payout:** Stripe Connect transfer (`transferVendorSettlements`).
6. **Rider payout:** transferred when the assigned rider marks the delivery `delivered` (`transferRiderSettlementByOrder`).
7. **Transfer status:** `transfer.*` and `account.updated` webhook events sync transfer and Connect status.
8. **Subscriptions:** `subscription.service` has its own webhook for subscriptions and invoices.

Both webhooks are mounted in `src/app.ts` with `express.raw` **before** `express.json()`. They require `STRIPE_WEBHOOK_SECRET` and reject unsigned events.

**Other details:**
- **Transactions:** many multi-document writes use `mongoose.startSession()` transactions, which require a replica set (Atlas works; a standalone local Mongo does not).
- **Listing endpoints:** these use `classes/queryBuilder.ts` (`.search().filter().sort().paginate().selectFields()`). `filter()` drops `$`-prefixed keys and object values from query params on purpose, as protection against NoSQL injection. Fields of the base filter passed to the builder (owner, `is_deleted`, ...) are locked: query params cannot override them.
- **Ownership:** services take the caller's email from `req.user` and scope by it: cart rows, orders (`getSingleOrder`), products (vendor's own store), pickup requests (assigned rider), profile `get-single` routes (owner or admin).
- **Login rules:** customers can log in once their email is verified; only vendors, riders and brokers wait for admin approval. OTP: 60 s resend cooldown, 5 attempts. `POST /auth/change-password` needs a Bearer token.
- **Pickup requests:** opened by the server when a delivery order is placed. Riders see open requests (near `lat`/`lng`), and only their own ongoing/delivered ones. Accepting is atomic (409 when already taken).
- **Uploads:** `utils/awss3.ts` targets an S3-compatible provider (currently `S3_ENDPOINT=https://s3.zenex.cloud`) with `forcePathStyle`. The env vars are `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION` (defaults to `us-east-1`) and `S3_BUCKET_NAME`. Public file URLs are `S3_BASE_URL` if it's set, otherwise `<S3_ENDPOINT>/<S3_BUCKET_NAME>/<key>`. `deleteFromS3` ignores URLs that don't start with that prefix.
  - **Temporary placeholder (2026-11-30):** the bucket has no public read access, so `uploadToS3` skips the upload and always returns `PLACEHOLDER_UPLOAD_URL` (a DigitalOcean Spaces image). Set `USE_PLACEHOLDER_UPLOAD = false` in `utils/awss3.ts` once public access works. `deleteFromS3` leaves the placeholder alone because it doesn't match the bucket prefix.
- **Realtime:** Socket.IO chat lives in `src/app/socket/chat.socket.ts`; connections are JWT-authenticated. Socket CORS is set separately from the Express CORS in `app.ts`.
- **Email:** `utils/sendEmail.ts` fills `{{placeholders}}` in the HTML templates in `src/app/emailTemplates/`, then POSTs to the external `SEND_EMAIL_URL` service via `axios`. `sendEmail` never throws; it returns `false` when the mail service fails.
- **Config:** all env access goes through `src/app/config/index.ts`, except for `GOOGLE_MAPS_API_KEY` and `ADMIN_PASSWORD`. Those two are read from `process.env` at call time, because `app` is imported before dotenv loads in `server.ts`.
- **Stale build output:** `dist/` may contain stale modules that no longer exist in `src`, e.g. `delivery-chat`; `src/app/modules/delivery-chat/` is an empty folder.

## Security notes (incident 2026-11-23)

`origin/main` was once force-pushed with a forged malware commit. It added a hidden loader in an `init` file, prefixed npm scripts with `node init`, and hid a blockchain-fetched `new Function(...)` payload behind whitespace padding on one line of `src/server.ts`. The repo has since been restored. Local tag `malware-evidence-2940f65` keeps the bad commit for reference.

**Reinfection (found 2026-11-30):** the old repo (`CodeXdevs26/abe-server`) was infected again by normal, non-forced commits whose messages claimed to remove malware. Commit messages can lie: always diff the tree. On 2026-11-30 the code moved to `emonhassan83/discount-me-backend` with a rewritten history. The tainted commits were dropped and replaced with clean equivalents, and no commit here tracks `init` or `.env`. Local tags `malware-evidence-2940f65` and `malware-evidence-cd681e8` keep the bad commits for reference. `.env` was public in the old repo's history, so its secrets (including `AUTH_API_KEY`) must be rotated. Branches from the old repo (e.g. `fix/audit-fixes-and-ui`) still sit on that tainted history, so bring them in with `git merge --squash` after scanning the diff, never with a plain merge.

**Before pulling or merging remote changes:**
1. Check the `git fetch` output for `(forced update)`.
2. Diff the incoming changes.
3. Look for: very long or whitespace-padded lines; new npm script prefixes; `eval`, `new Function`, `atob`, `child_process`; base64-encoded URLs; changes that remove `.env` from `.gitignore`.

## Status (2026-11-30)

The audit issues listed here before (client-trusted checkout amounts, product ownership, unvalidated formData, cart/read IDORs) are fixed, together with: webhook and email failures crashing the process, OTP brute force, order/review data leaks, non-atomic pickup accept and voucher use, true pagination totals for users/stores/earnings.

Still open:
- `STRIPE_WEBHOOK_SECRET` must be set in every environment; without it both webhooks answer 400 and card orders are only confirmed through `handle-payment-success`.
- No refunds, and no retry for failed vendor/rider transfers.
- `PAYMENT_SUCCESS_URL*` must point at a page that calls `handle-payment-success` with the `session_id` (website: `/payment-success`). The mobile app rewrites the intercepted URL itself.
- Product images in the production database point at an old bucket (`junayed-noman.s3.eu-north-1.amazonaws.com`) that now answers 403; the files have to be re-uploaded or the bucket made readable.
- `verify-otp` returns a token to vendors/riders/brokers that are not approved yet (login itself is blocked). Decide whether that is wanted.
- `order_id` is random without a uniqueness check.
- `npm run lint` has no ESLint config; there are no unit tests. End-to-end tests live outside the repo in `../.local-dev` (see its README).
