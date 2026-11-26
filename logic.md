# FFlinks — Architecture and Behaviour

This document describes how FFlinks works so that a developer (or an AI coding agent) can change it safely without reading every source file. Keep it in sync with the code. Paths are relative to the repository root.

Contents

1. [System overview](#1-system-overview)
2. [Frontend architecture](#2-frontend-architecture)
3. [Backend architecture](#3-backend-architecture)
4. [Database design](#4-database-design)
5. [Authentication and authorization](#5-authentication-and-authorization)
6. [File permissions and visibility](#6-file-permissions-and-visibility)
7. [Anonymous upload rules](#7-anonymous-upload-rules)
8. [Encryption architecture and key management](#8-encryption-architecture-and-key-management)
9. [Upload lifecycle](#9-upload-lifecycle)
10. [Storage quota and reservations](#10-storage-quota-and-reservations)
11. [Sharing links and access codes](#11-sharing-links-and-access-codes)
12. [Download guessing protection and rate limiting](#12-download-guessing-protection-and-rate-limiting)
13. [Downloads](#13-downloads)
14. [Expiration, deletion and background workers](#14-expiration-deletion-and-background-workers)
15. [Administration](#15-administration)
16. [File replacement](#16-file-replacement)
17. [Security implementation (OWASP mapping)](#17-security-implementation-owasp-mapping)
18. [Configuration reference](#18-configuration-reference)
19. [API reference](#19-api-reference)
20. [Docker architecture](#20-docker-architecture)
21. [Testing](#21-testing)
22. [Design decisions and trade-offs](#22-design-decisions-and-trade-offs)

---

## 1. System overview

```
 browser ──HTTP(S)──► frontend container (nginx :8080)
                        ├─ /            static React SPA (strict CSP)
                        └─ /api/*  ───► backend container (NestJS :3000)
                                          ├─ PostgreSQL  (metadata, sessions, rate limits, audit)
                                          └─ /data/storage (encrypted blobs, temp chunks)
```

- The **frontend** is a static single-page application. nginx serves it and proxies `/api/` to the backend on the internal Docker network. Browser and API are therefore **same-origin**: no CORS is configured at all.
- The **backend** is the only component that touches the database and the file storage. It enforces every rule (limits, permissions, retention, rate limits); the frontend only mirrors them for usability.
- **PostgreSQL** holds metadata only. File contents never enter the database.
- **Storage** is a directory (Docker volume locally, host bind mount in production) containing encrypted blobs and encrypted temporary chunks. It is never served statically.

## 2. Frontend architecture

Location: `frontend/src`.

| Piece | Purpose |
|---|---|
| `main.tsx`, `App.tsx` | React Query client, router (React Router 7 declarative mode), toast provider. Routes: `/`, `/login`, `/register`, `/f/:publicId`, `/s` (share link), `/dashboard?tab=…`, `/admin?tab=…` |
| `api/client.ts` | `fetch` wrapper. Same-origin cookies, CSRF header on non-GET requests (token from `GET /api/auth/csrf`, refreshed once automatically on `CSRF_FAILED`), errors normalised to `ApiError(status, code, message, details)` |
| `api/hooks.ts` | TanStack Query hooks (`useMe`, `useConfig`, `usePublicFiles`, `useFile`, `useMyFiles`, `useShares`, …). Login/logout/registration clear all cached queries |
| `lib/uploader.ts` | Upload engine (see §9): queue, chunking, XHR progress, parallel chunks (3), retries with backoff, `Retry-After`, SHA-256 per chunk (when WebCrypto exists), resume records in `localStorage` |
| `components/ui.tsx` | Design system: Button, Panel, Segmented (radio group), Toggle (switch), Badge, Meter (storage bar with used/in-transit/free), ProgressBar, KeyValue, Stat, Pagination, PresetPicker (byte/count limits chosen from presets + −/+ steps) |
| `components/overlay.tsx` | Accessible Modal (focus trap, Esc), ConfirmDialog, toasts, CopyField (copy with fallback for non-secure contexts), AnonymousNote |
| `components/UploadPanel.tsx` | Drop zone, file picker, visibility/retention selectors, optional description, anonymous note, queue, interrupted-upload resume |
| `components/FileTable.tsx` | Filesystem-style listing; secondary columns collapse on small screens |
| `components/SharesManager.tsx` | Create links/codes (shown once), list shares and recipients, revoke, sharing on/off |
| `components/CodeRetrieval.tsx` | "Retrieve with access code" panel on the home page: code-only retrieval of anonymous uploads, starts the download immediately; shared `CodeField` input |
| `pages/*` | Home, auth, file page (download, manage, sharing, locked view with code entry), share redemption, dashboard tabs, admin tabs |

UI rules from the specification: every function is operated with clickable controls; free text exists only for file selection, descriptions, authentication/registration/passwords and access-code entry. Numeric limits (sizes, counts) use `PresetPicker`. Theme tokens live in `frontend/src/index.css` (`@theme`), monospace font is self-hosted (no external requests, compatible with the CSP).

Route guards in the SPA are cosmetic. Every endpoint is authorised server-side.

## 3. Backend architecture

Location: `backend/src`. NestJS 11 on Express 5, compiled to CommonJS.

**Request pipeline** (`app.factory.ts`, identical in production and tests):

1. `helmet` (CSP `default-src 'none'`, frame-ancestors none, no-referrer, HSTS when cookies are secure), `Cache-Control: no-store`, `cookie-parser`.
2. `RequestThrottleMiddleware` — resolves the client IP (Express `trust proxy`, IPv4-mapped addresses normalised) and applies a coarse per-instance requests-per-minute limit.
3. `express.json({ limit: '64kb' })` — only `application/json` bodies are parsed; upload chunks stay raw streams.
4. `SessionMiddleware` — resolves the session cookie to an active, non-banned user (optional at this point).
5. `CsrfMiddleware` — Origin/Referer allow-list + double-submit token on every state-changing request.
6. Controllers → guards (`AuthGuard`, `AdminGuard`) → zod validation (`ZodPipe`) → services.
7. `ApiExceptionFilter` — uniform `{ "error": { "code", "message", … } }`; unknown errors become a generic 500 without internals; streaming responses are aborted instead.

**Module layout:** a single Nest module (`app.module.ts`) wires all providers; code is organised by domain folders:

| Folder | Responsibilities |
|---|---|
| `config/` | `loadConfig()` validates all environment variables with zod; `*_FILE` variants for secrets |
| `prisma/` | `PrismaService` (Prisma 7 client over `@prisma/adapter-pg`), `isUniqueViolation` |
| `crypto/` | `stream-cipher.ts` (segment format), `KeyringService` (envelope encryption), `PasswordHasher` (Argon2id) |
| `security/` | `RateLimitService` (PostgreSQL), `SecurityEventsService`, CSRF and throttle middleware |
| `auth/` | `SessionService`, `AuthService`, controller, guards, `BootstrapAdminService` |
| `uploads/` | `UploadsService` (protocol), `UploadFinalizerService` (assemble/verify/commit), `UploadCleanupService` (abandon), `upload-policy.ts` (filenames, extensions, retention), `signature-detector.ts` (magic bytes) |
| `storage/` | `BlobStorageService` (paths, disk), `BlobReaderService` (decrypting range streams), `QuotaService`, `ReconciliationService` |
| `files/` | `FileAccessService` (all permission decisions), `FilesService`, `DownloadService`, `FileLifecycleService`, presenter, controller |
| `shares/` | `SharesService` (links, codes, grants, revocation) |
| `admin/` | `AdminUsersService`, `AdminFilesService`, `AdminController` |
| `worker/` | `MaintenanceService` (background loop) |
| `scanning/` | `ScannerService` (ClamAV INSTREAM) |
| `audit/`, `settings/`, `health/` | audit log writer, settings singleton, liveness/readiness |

CLI scripts (`backend/scripts`, compiled to `dist/scripts`): `create-admin.js` and `rewrap-keys.js` (thin wrapper around `src/crypto/rewrap.ts`, which the key-rotation e2e test exercises).

## 4. Database design

Schema: `backend/prisma/schema.prisma`; migration with hand-written constraints: `backend/prisma/migrations/*_init/migration.sql`. All timestamps are `timestamptz` (UTC). Primary keys are random UUIDv4 and are never used as public identifiers.

| Table | Purpose | Key points |
|---|---|---|
| `User` | accounts | lowercase unique `username` (public display) and `email` (never public); `role` USER/ADMIN; `status` ACTIVE/BANNED |
| `Session` | server sessions | `tokenHash` = SHA-256 of cookie token; absolute `expiresAt`; `lastSeenAt` for idle timeout |
| `UserLimit` | per-user overrides | NULL = inherit `ApplicationSettings` defaults; `allowedRetentions` enum array |
| `File` | file metadata | `publicId` (22 base62 chars, ~131 bits) used in URLs; `blobId` → current `EncryptedBlob`; `originalFilename` (sanitised), `mimeType` (detected at original upload), `sizeBytes` (current binary), `sha256`, `visibility`, `ownership` USER/ANONYMOUS/ADMIN, `uploaderId` (nullable), `uploaderDisplay` snapshot, `retention`, `expiresAt`, `status`, `sharingEnabled`, `downloadCount`, `uploadedAt` (completion), `deletedAt`, `purgedAt`, replacement counters |
| `EncryptedBlob` | key material per stored binary | `id` = storage id (32 hex); `wrappedDek` (nonce‖ciphertext‖tag, 60 bytes), `kekVersion`, `algorithm`, `segmentSize`, plaintext/encrypted sizes, `sha256`, `committedAt`, `retiredAt` |
| `UploadSession` | in-progress uploads | `secretHash`, `kind` NEW_FILE/REPLACEMENT, `status`, initiator `userId`, `targetFileId`, declared size, chunking, chosen options, `detectedMime`, finalisation lease fields, pre-hashed anonymous share credentials (incl. `anonAccessCodeLookup`) |
| `UploadChunk` | received chunks | PK (sessionId, index): duplicate detection; `plainSize`, `sha256` |
| `StorageReservation` | capacity held by uploads | `bytes`, `status` ACTIVE/COMMITTED/RELEASED, `userId` (charged account), `isAnonymous` (pool) |
| `FileShare` | sharing credentials | LINK: `tokenHash` (SHA-256) + `tokenHint`; PASSWORD: peppered Argon2id `passwordHash`; `guestAccess` (created by an anonymous upload, usable without an account); `codeLookup` (unique HMAC of a guest code for code-only retrieval, cleared on purge); `revokedAt`, usage counters |
| `ShareGrant` | redeemed access | unique (shareId, userId); `revokedAt` |
| `FileReplacement` | replacement history | previous/new blob, size, hash, detected MIME, admin |
| `AdminAuditLog` | administrative audit | append-only (trigger) |
| `SecurityEvent` | security log | type, severity, IP, user id, redacted subject, JSON detail |
| `ApplicationSettings` | singleton (id = 1) | registration/anonymous uploads/public listing switches, anonymous limits, default user limits |
| `DownloadEvent` | download log | bytes, ranged, completed |
| `RateLimitBucket` | rate-limit state | key, hits, window start, `blockedUntil`, `strikes` |

**Relationships:** User 1─n Session, File (uploader, SET NULL), UploadSession, StorageReservation, ShareGrant; User 1─1 UserLimit. File 1─1 EncryptedBlob (current; SET NULL when purged), 1─n FileShare, ShareGrant, FileReplacement, DownloadEvent. UploadSession 1─1 EncryptedBlob (SET NULL), 1─n UploadChunk, 1─1 StorageReservation (CASCADE). FileShare 1─n ShareGrant.

**Deletion policies:** deleting a user cascades sessions, limits, grants (as recipient), upload sessions and reservations; files are first re-owned or deleted explicitly by the admin service (§15). Audit and security logs store ids as plain values (no foreign keys) so they survive deletions.

**Database-level integrity** (in the migration, independent of application code):
- non-negative sizes/counters; `receivedBytes ≤ declaredSize`;
- `File_ownership_consistent`: USER ⇔ `uploaderId` set; ANONYMOUS/ADMIN ⇒ `uploaderId` NULL;
- `File_anonymous_retention`: anonymous files must have `retention` ∈ {HOUR_1, DAY_1} and an `expiresAt`;
- `FileShare_credential_matches_type`; `FileShare_codeLookup_password_only`;
- at most one ACTIVE reservation per session (partial unique index);
- `ApplicationSettings` singleton;
- `AdminAuditLog` rejects UPDATE/DELETE/TRUNCATE via trigger.

Missing uploader ids never grant anything: permission checks use the explicit `ownership` column.

## 5. Authentication and authorization

- **Passwords:** Argon2id (19 MiB memory, 2 iterations, 1 lane — OWASP baseline). Minimum 10 characters, may not contain the username. Unknown accounts still cost one Argon2 verification (timing equalisation).
- **Sessions:** random 256-bit token in an `HttpOnly`, `SameSite=Strict` cookie (`__Host-` prefixed and `Secure` when `COOKIE_SECURE=true`); only its SHA-256 is stored. Absolute lifetime `SESSION_TTL_HOURS` (default 7 days), idle timeout `SESSION_IDLE_HOURS` (48 h). Sessions are deleted on logout, "sign out everywhere", password change (other sessions) and ban. `lastSeenAt` is updated at most every 5 minutes.
- **Login** accepts username or email. Failures return a generic `INVALID_CREDENTIALS`; banned accounts get `ACCOUNT_BANNED` only after a correct password.
- **CSRF:** state-changing requests need `X-CSRF-Token` equal to the `fflinks_csrf` cookie (HttpOnly, SameSite=Strict); the SPA reads the value from `GET /api/auth/csrf`, which other origins cannot read (no CORS). In addition the `Origin`/`Referer` header, when present, must be in `APP_ORIGIN`.
- **Roles:** USER and ADMIN. `AuthGuard` requires a session; `AdminGuard` additionally requires ADMIN and logs denials as `ADMIN_ACCESS_DENIED`. Ownership checks happen in services via `FileAccessService`.
- **First administrator:** created at start-up from `BOOTSTRAP_ADMIN_*` only when no administrator exists; alternatively `node dist/scripts/create-admin.js <user> <email>` (or `--promote <user>`). The web UI cannot create or promote administrators.

## 6. File permissions and visibility

All decisions are made in `files/file-access.service.ts`:

| Viewer | PUBLIC + live | PRIVATE + live | not live (expired, deleted, pending scan, quarantined) |
|---|---|---|---|
| anyone (anonymous) | view + download | nothing | nothing |
| signed-in user with active grant while `sharingEnabled` | view + download | view + download | nothing |
| any visitor (signed in or not) who redeemed a **guest credential** (link/code generated by an anonymous upload) while `sharingEnabled` | view + download | view + download | nothing |
| owner (`ownership = USER` and `uploaderId` = viewer) | manage + download | manage + download | metadata only (no download) |
| administrator | manage + download | manage + download | metadata only (no download) |

"Live" = `status = AVAILABLE`, not purged, blob present and `expiresAt` in the future (checked on every request, independently of the worker).

Responses for a private file the viewer may not see are **byte-identical** to responses for a non-existent id (`404 NOT_FOUND`, generic message) and are counted as probing (§12). Public representations never include database ids, blob ids, paths, keys or emails (`files/file.presenter.ts`).

## 7. Anonymous upload rules

- Allowed when `ApplicationSettings.anonymousUploadsEnabled` is true.
- Retention choices are only `HOUR_1` and `DAY_1`, default `DAY_1` (24 h from completion). `FOREVER`/`WEEK_1` requests are rejected with `422 RETENTION_NOT_ALLOWED` — never silently changed. This applies to anonymous **public and private** uploads (the specification mandates it for private ones; extending it to public anonymous uploads is a deliberate secure default).
- The rule is enforced three times: `resolveRetention()` at init, a re-check at finalisation and the `File_anonymous_retention` database constraint.
- Per-file size limit and a total **anonymous pool** (`anonymousMaxFileSizeBytes`, `anonymousTotalStorageBytes`) stop anonymous visitors from filling the global quota; concurrent anonymous sessions are limited per IP.
- Anonymous uploaders receive **no owner privileges**. For a private anonymous upload the init response contains a one-time **direct link** (share link token) and a six-character **access code** (hashes stored on the session, turned into guest `FileShare` rows at completion). **Anyone holding either credential can view and download the file without an account**, including the uploader. The code alone is enough: it can be entered in the *retrieve with access code* box on the main page. Nobody but administrators can change or delete the file.
- The informational note (`AnonymousNote`) is rendered only for unauthenticated visitors: on the upload panel, the locked file page and the share-link page. It never reveals file metadata.

## 8. Encryption architecture and key management

**Envelope encryption** (`crypto/keyring.service.ts`):
1. Each blob gets a fresh 256-bit **DEK** from `crypto.randomBytes`.
2. The DEK is wrapped with AES-256-GCM under the **KEK** of the active version; AAD = `fflinks:dek:v1:<blobId>:<kekVersion>` binds the wrapped key to its blob.
3. Only the wrapped DEK (60 bytes) is stored, in `EncryptedBlob.wrappedDek`. KEKs come exclusively from configuration (`ENCRYPTION_KEYS` or `ENCRYPTION_KEYS_FILE`), never from the database or the storage directory. Plaintext DEKs exist only in memory during a request and are zeroed afterwards.

**Stream format "FFLK v1"** (`crypto/stream-cipher.ts`), used for chunks and final blobs:

```
header (12 B): "FFLK" | version=1 | 3 reserved zero bytes | segmentSize u32 BE (65536)
segment i:     nonce (12 random bytes) | AES-256-GCM ciphertext | tag (16 B)
AAD(i) = header || u32 BE i || u8 final      (final=1 only for the last segment)
```

- Every 64 KiB segment is authenticated before any of its plaintext is released.
- The index in the AAD prevents reordering/duplication; the `final` flag detects truncation; trailing data is rejected; the header is authenticated through the AAD.
- Nonces are random per segment, so re-uploading a chunk never reuses a nonce under the same key (≈50 000 segments per 3 GB file, far below GCM random-nonce limits).
- Encrypted size = 12 + plaintext + 28 × ⌈plaintext / 65536⌉ (0.04 % overhead).

**Key rotation:**
1. Add a new key: `ENCRYPTION_KEYS=1:<old>,2:<new>` and set `ENCRYPTION_ACTIVE_KEY_VERSION=2`; restart. New blobs use v2; old blobs remain readable with v1.
2. Run `node dist/scripts/rewrap-keys.js` (optionally `--dry-run`) inside the backend container: every wrapped DEK under an old version is unwrapped and re-wrapped with the active KEK (file contents are not re-encrypted).
3. When it reports `remaining 0`, the old key can be removed from configuration — keep an offline copy until backups that reference it have expired.

If a KEK is lost, every file wrapped with it is unrecoverable by design.

## 9. Upload lifecycle

Protocol (all endpoints under `/api/uploads`, see §19):

1. **Init** `POST /uploads` `{filename, size, visibility, retention?, description?}`
   - checks: uploads allowed (account/anonymous setting), per-IP init budget, filename policy (§17), `size ≤ min(global 3 GB, user/anonymous per-file limit)`, retention rules, concurrent-session limit, physical free disk ≥ 2 × size + `MIN_FREE_DISK_BYTES`;
   - one transaction: quota lock + capacity check (§10) → create `EncryptedBlob` (wrapped DEK) → `UploadSession` (status UPLOADING) → `StorageReservation` (ACTIVE);
   - response: `uploadId`, one-time `uploadSecret` (stored as SHA-256), `chunkSize` (8 MiB, multiple of the segment size), `totalChunks`, and for anonymous private uploads the one-time share credentials.
2. **Chunks** `PUT /uploads/:id/chunks/:index` (raw `application/octet-stream`, header `X-Upload-Secret`, optional `X-Chunk-Sha256`)
   - the session must be UPLOADING, the secret must match and, if the session belongs to an account, the caller must be that account;
   - `Content-Length` must equal the expected chunk size; the stream passes a byte meter (aborts on excess), is hashed and **encrypted on the fly** into `tmp/<session>/<index>.<rand>.part` (plaintext never touches the disk), fsynced, checksum-verified, renamed to `<index>.chunk`, then recorded in `UploadChunk` (unique key → duplicates are acknowledged, not re-stored);
   - chunk 0 is sniffed for its real type; executable content is rejected immediately (`422 EXECUTABLE_REJECTED`, session REJECTED, reservation released).
3. **Status** `GET /uploads/:id` returns received chunk indexes (used for resume) and, when complete, the file.
4. **Complete** `POST /uploads/:id/complete` verifies all chunks are present and sum to the declared size, atomically moves the session to FINALIZING and starts the finaliser asynchronously (`202`). Clients poll the status.
5. **Finalise** (`UploadFinalizerService`):
   - assemble `header + chunk files` into `tmp/<session>/assembled.enc`, **decrypting and authenticating every segment** and comparing each chunk's plaintext SHA-256 with the recorded value; fsync; check exact encrypted size; atomic `rename` into `files/<aa>/<bb>/<blobId>.enc`;
   - one transaction: FINALIZING → COMPLETED (guard), create the `File` (status AVAILABLE, or PENDING_SCAN with ClamAV), set `uploadedAt` = now and `expiresAt` = now + retention, commit the reservation, create anonymous shares;
   - remove the temp directory.
   The file is invisible until that transaction commits.
6. **Cancel** `DELETE /uploads/:id` → CANCELLED, reservation released, uncommitted blob and temp data removed.

**Failure handling**

| Situation | Behaviour |
|---|---|
| Browser closes / network drops | Session stays UPLOADING; the client keeps `{uploadId, secret}` in `localStorage` and resumes the missing chunks when the same file (name, size, mtime) is selected again |
| Backend restarts during chunk upload | Partial `.part` file is discarded; the client retries the chunk (backoff) |
| Backend restarts during finalisation | Session stays FINALIZING; the worker restarts finalisation after the 2-minute lease (heartbeat every 30 s); if the blob was already moved into place it is re-verified, not rebuilt |
| Database unavailable | Requests fail; nothing becomes visible; finalisation is retried; nothing is deleted |
| Disk full | `507 STORAGE_FULL` (pre-checked at init; ENOSPC mapped during chunks) |
| Integrity/checksum failure while assembling | Session FAILED, reservation released, blob and temp data removed |
| Upload abandoned | Worker expires UPLOADING sessions after `UPLOAD_SESSION_TTL_MINUTES` of inactivity and releases their reservations |
| Repeated finalisation failure | After 5 attempts the session is FAILED |

## 10. Storage quota and reservations

- **Logical quota** (`GLOBAL_QUOTA_BYTES`, default 10 GiB) counts plaintext file sizes. Physical disk space is checked separately.
- **Used** = Σ `File.sizeBytes` where `purgedAt IS NULL` (the binary still exists). **Reserved** = Σ ACTIVE reservations. **Available** = quota − used − reserved.
- Values are computed from these rows every time instead of being stored as counters, so they cannot drift.
- Every check-then-reserve runs in a transaction that first takes `pg_advisory_xact_lock(4604244315)`: concurrent reservations are serialised, so the quota cannot be oversubscribed (tested with 8 concurrent 3-unit uploads against a 10-unit quota: exactly 3 succeed).
- Checks performed: global quota; per-user `maxStorageBytes` (files + the user's active reservations) and `maxFileCount` (live files + pending uploads); anonymous pool for anonymous uploads.
- **Effective upload limit** shown to clients (`GET /api/config`) = min(global per-file limit, remaining global capacity, user/anonymous per-file limit, remaining user/pool storage).
- Reservation transitions: ACTIVE → COMMITTED (file created / replacement committed) or → RELEASED (cancel, failure, rejection, expiry, ban/deletion of the uploader).
- Capacity is released on deletion and expiration when the binary is purged (`purgedAt` set).

Specification examples (verified by tests with 1 GB scaled to 1 unit): 0+3 allowed, 7+3 allowed, 9+1.2 rejected (`507 QUOTA_GLOBAL_EXCEEDED`), 9+0.5 allowed.

## 11. Sharing links and access codes

- Shares exist only for **private** files and require the file to be live. At most 10 active shares per file.
- **Link share:** token = 32 random bytes (base64url, 43 chars). Stored as SHA-256 plus a 4-character hint for the owner. Link format: `https://host/s#<token>` — the token is in the URL **fragment**, so it never appears in request lines, proxy logs or Referer headers. The SPA posts it to `POST /api/shares/redeem`.
- **Access code:** 6 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (31 symbols, no ambiguous characters, ≈29.7 bits) generated with `crypto.randomInt`; stored as Argon2id with `APP_SECRET` as pepper (a leaked database alone does not allow offline brute force). Entered on the file page `/f/<publicId>` → `POST /api/files/:publicId/unlock`. Input is normalised (case, spaces, dashes).
- **Owner credentials** (created by a registered owner or an admin): redeeming requires an authenticated session and creates a `ShareGrant(share, user)`. Without a session a valid owner link answers `401 SIGN_IN_REQUIRED`; an owner code answers the generic `403 ACCESS_DENIED`.
- **Guest credentials** (`guestAccess = true`, generated only by anonymous private uploads): work for anyone, signed in or not. Redeeming adds the share to the visitor's **guest-access cookie** (`fflinks_guest`, or `__Host-fflinks_guest` with secure cookies): an HttpOnly, SameSite=Strict, HMAC-signed list of at most 16 `(shareId, fileId, expiry)` entries, each expiring with its file (max 24 h). The cookie is only a pointer: every request re-checks in the database that the share is a non-revoked guest share of that file and the file is live with sharing enabled. No grants are created for guest shares.
- **Code-only retrieval** (`POST /api/access/code`, the *retrieve with access code* box): guest codes also get `codeLookup` = HMAC-SHA256(APP_SECRET, code), a unique indexed key, so the code alone locates its file. New guest codes are generated so they never collide with a code that still resolves; the key is cleared when the file is purged. Codes created by registered owners have no lookup key and never work there.
- **Revocation** is immediate because access is evaluated on every request:
  - revoke a share → all its grants (and guest cookies pointing to it) stop working;
  - revoke a single grant → that recipient loses access and re-using the same credential does **not** restore it;
  - `sharingEnabled = false` suspends every grant without deleting anything;
  - administrators can revoke all sharing of a file at once (audited).
- Owners and administrators never need a credential for their files.
- Credentials are displayed once (UI modal) and cannot be retrieved later; a new one can be created at any time.

## 12. Download guessing protection and rate limiting

**Identifiers:** public file ids are 22 random base62 characters (~131 bits); link tokens 256 bits; upload session ids are random UUIDs **plus** a 256-bit secret; database ids are never exposed. Nothing is sequential, time-based or derived from user data.

**Persistent limiter** (`security/rate-limit.service.ts`): `RateLimitBucket` rows in PostgreSQL, so limits are shared by all backend instances and survive restarts. Recording a failure runs in one transaction with `SELECT … FOR UPDATE` per key (sorted to avoid deadlocks). When `hits ≥ max` within `windowSeconds`, the key is blocked for `base × 2^strikes` seconds (capped at `RL_BLOCK_MAX_SECONDS`); strikes decay after `RL_STRIKE_DECAY_SECONDS` of inactivity. Blocks are always temporary.

| Scope | Keys (dimensions) | Counts | Default limit |
|---|---|---|---|
| Probing: unknown/malformed file ids, unauthorised private files, invalid link tokens, invalid upload secrets | `probe:ip:<ip>`, `probe:acct:<userId>` | failures | 30 per 10 min (IP and account) |
| Login | `login:ip:<ip>`, `login:acct:<HMAC(identifier)>` | failures | 10/IP, 5/account per 15 min |
| Registration | `register:ip:<ip>` | all attempts | 5 per hour |
| Access codes (file page) | `code:ip`, `code:acct` (when signed in), `code:res:<HMAC(publicId)>` | failures | 5/IP, 5/account, 20/file per 15 min |
| Code-only retrieval | `code:ip`, `code:acct` (when signed in), `code:global` | failures | 5/IP, 5/account, **200 across all clients** per 15 min |
| Upload init | `upload:ip:<ip>` | all attempts | 30 per hour |

- Blocked requests get `429 RATE_LIMITED` with `Retry-After`.
- **Why a global limit for code-only retrieval:** a six-character code (~29.7 bits) is the only secret there, so a botnet spread over many IPs could otherwise test codes in parallel. The global failure bucket caps the guessing rate of all clients together (about 800 guesses per hour, i.e. on the order of a million years per live code). Under a deliberate flood it can temporarily block the *code box* for everyone; direct links and per-file code entry keep working, and the block lifts automatically.
- Successful logins reset the account counter (not the IP counter).
- The per-file access-code limit protects against distributed guessing across many IPs; owners and administrators are never affected, and recipients who already hold a grant don't need the code again — so an attacker can't lock legitimate users out of their own files.
- Keys contain only IPs, user ids or truncated HMAC fingerprints (`APP_SECRET`), never credentials.
- `RequestThrottleMiddleware` adds a coarse in-memory per-instance limit (`RL_GLOBAL_REQUESTS_PER_MINUTE`).

**Client IP:** Express `trust proxy` = `TRUST_PROXY` (Docker: `1`). The frontend nginx *overwrites* `X-Forwarded-For` with the peer address, so a client-supplied header is never trusted. Upstream proxies allowed to report the client IP are listed in `frontend/nginx/real-ip.conf`.

**Security events** (`SecurityEvent`): LOGIN_FAILED/SUCCEEDED, LOGIN_BANNED_ACCOUNT, REGISTERED, PASSWORD_CHANGED, RATE_LIMITED, RESOURCE_PROBE, PRIVATE_ACCESS_DENIED, SHARE_LINK_INVALID/REDEEMED, ACCESS_CODE_FAILED/SUCCEEDED, CSRF_REJECTED, ORIGIN_REJECTED, UPLOAD_REJECTED, UPLOAD_SECRET_INVALID, INTEGRITY_FAILURE, MALWARE_DETECTED, ADMIN_ACCESS_DENIED. Subjects are HMAC fingerprints; passwords, cookies and full tokens are never logged. Events are pruned after 180 days.

## 13. Downloads

`GET /api/files/:publicId/download` (and HEAD):

1. Lookup with probe protection, then `FileAccessService` (§6); a non-downloadable file returns 404 (or 409 for managers).
2. Single byte ranges (`Range: bytes=a-b`, `bytes=a-`, `bytes=-n`) are supported; `If-Range` with the ETag (first 32 hex chars of the SHA-256) is honoured; invalid ranges → 416. Only the segments covering the range are read and decrypted (`BlobReaderService`).
3. Headers: `Content-Disposition: attachment` (RFC 6266/5987, injection-safe), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: private, no-store`, `Accept-Ranges`, `ETag`. `Content-Type` is the detected type only for an allow-list of inert types; everything else (HTML, SVG, XML, scripts, unknown) is `application/octet-stream`.
4. The decrypted stream is piped to the response; each segment is authenticated before release. An authentication failure aborts the transfer (never a "complete" corrupted file), sets the file to QUARANTINED (`scanResult = INTEGRITY_FAILURE`) and logs `INTEGRITY_FAILURE`.
5. `DownloadEvent` rows record every attempt; `downloadCount` increments only for complete transfers.

Downloads that are in progress when a file expires or is replaced finish with the content they started with (open file handle on Linux); new requests see the new state.

## 14. Expiration, deletion and background workers

`MaintenanceService` runs every `WORKER_INTERVAL_SECONDS` (default 60 s; first run 5 s after start). A session-level advisory lock (`pg_try_advisory_lock`) on a dedicated connection ensures only one instance runs a pass. Steps run independently (one failing step doesn't stop the rest):

| Step | Action |
|---|---|
| expire files | `AVAILABLE/PENDING_SCAN/QUARANTINED` with `expiresAt ≤ now` → EXPIRED |
| purge files | for EXPIRED/DELETED files: delete the blob file (missing = already deleted), then in a transaction set `purgedAt`, clear `blobId`, delete the `EncryptedBlob` row (key material) → storage released |
| purge retired blobs | delete blobs superseded by replacements |
| expire uploads | UPLOADING sessions past `expiresAt` → EXPIRED, reservation released, temp data deleted |
| recover finalisations | FINALIZING sessions whose lease expired → restart (max 5 attempts) |
| clean temp | temp directories with no active session, older than 1 hour |
| sessions, rate limits | delete expired sessions and idle unblocked buckets |
| scanning | process PENDING_SCAN files (if ClamAV is enabled) |
| prune logs | security and download events older than 180 days |

**Safety:** binaries are only deleted for rows the database already marks EXPIRED or DELETED; a filesystem or database error leaves the row for the next pass (storage stays accounted, nothing valid is touched). Downloads check `expiresAt` themselves, so an expired file is unavailable immediately even before the worker runs. Because every step derives its work from the database, missed passes (downtime) are caught up automatically.

User deletion (`DELETE /api/files/:id`) marks the file DELETED and purges it immediately (falling back to the worker). FOREVER files never expire.

## 15. Administration

All admin endpoints use `AdminGuard`; every mutating action writes `AdminAuditLog` (admin id/username, action, target, before/after JSON, result).

- **Users:** list (filter by status/role; sort by date/name/usage), detail (email, sessions, usage, effective limits, upload history), ban/unban (ban deletes sessions and cancels running uploads), delete with `files=retain` (files become `ownership=ADMIN`, uploader display kept) or `files=delete` (files deleted and purged). Admins can't ban or delete themselves or other admins.
- **Per-user limits:** `maxFileSizeBytes`, `maxStorageBytes`, `maxFileCount`, `uploadsAllowed`, `allowedRetentions`. NULL inherits the defaults from settings. Values above the global hard limits are rejected (`422 LIMIT_ABOVE_GLOBAL`); the global quota always applies on top.
- **Files:** list with filters (status, visibility, ownership, expiration, uploader) and sorting; detail with current binary size, encryption info, replacement history, shares and recent downloads; delete; revoke all sharing; replace binary (§16).
- **Settings:** registration on/off, anonymous uploads on/off, public listing on/off, anonymous per-file limit and pool size, default user limits. Hard limits (`GLOBAL_QUOTA_BYTES`, `MAX_FILE_SIZE_BYTES`) come from configuration and can't be raised from the UI.
- **Storage reconciliation:** `POST /api/admin/storage/reconcile` produces a read-only report (missing binaries, size mismatches, files without key material, orphan binaries, dangling key rows, orphan temp directories, stale reservations, quarantined orphans). Fixes are separate, audited actions that re-check state first:

  | Action | Effect |
  |---|---|
  | QUARANTINE_ORPHAN_BINARIES | moves orphans to `orphaned/` (never deletes) |
  | MARK_MISSING_UNAVAILABLE | quarantines records whose binary is missing |
  | RELEASE_STALE_RESERVATIONS | releases reservations of inactive sessions |
  | REMOVE_ORPHAN_TEMP | deletes temp chunk directories without a session |
  | DELETE_DANGLING_KEYS | deletes key rows that have no file, no session and no binary |
  | PURGE_ORPHANED_DIRECTORY | explicit, confirmed permanent deletion of quarantined orphans |

- **Maintenance:** `POST /api/admin/maintenance/run` runs a worker pass immediately.
- **Logs:** audit log (filter by action, before/after view) and security events (filter by type/severity, 24-hour summary on the overview).

## 16. File replacement

`POST /api/admin/files/:publicId/replacement {filename, size}` starts a normal chunked upload session of kind REPLACEMENT (the admin uploads through the same chunk/complete endpoints).

- The replacement content is validated independently: filename/extension policy, size against the global limit and the **owner's** per-file limit, magic-byte executable check.
- Only the growth is reserved: `max(0, newSize − currentSize)`, charged to the owner (or the anonymous pool).
- On commit (one transaction): quota lock + `SELECT … FOR UPDATE` on the file; the target must still be live; capacity is re-checked with the real delta; the `File` gets the new `blobId`, `sizeBytes`, `sha256`, `replacementCount+1`, `lastReplacedAt`; the old blob is marked retired; a `FileReplacement` row and an audit entry are written.
- **Preserved:** id, `publicId` (URLs keep working), original filename, displayed MIME type, original upload timestamp, uploader, description, visibility, retention/`expiresAt`, sharing settings and grants. No new file record is created.
- **Updated:** actual binary size (so storage accounting is exact: replacing 500 MB with 2 GB adds 1.5 GB), SHA-256, storage id/key, status (re-scanned if ClamAV is on).
- Atomicity: the previous blob stays the live one until the commit; failed or cancelled replacements leave the file untouched (failures are audited with result FAILURE). The superseded blob is deleted after commit (or by the worker).

## 17. Security implementation (OWASP mapping)

| OWASP category | Controls |
|---|---|
| Broken access control | Central `FileAccessService`; ownership via explicit `ownership`; guards on every protected route; IDOR-resistant random ids; identical 404s for hidden/non-existent resources; upload sessions bound to secret + account |
| Cryptographic failures | AES-256-GCM envelope encryption, KEKs only in configuration, Argon2id passwords, peppered Argon2id access codes, SHA-256 for high-entropy tokens, `crypto` RNG everywhere, HSTS/Secure cookies behind HTTPS |
| Injection | Prisma parameterised queries (raw SQL only with tagged templates or constants); zod validation of every body/query; filenames never used as paths |
| Insecure design | Reservations + advisory lock; files invisible until verified commit; fail-closed scanning; temporary-only lockouts; report-before-act reconciliation |
| Security misconfiguration | Validated configuration (fails fast); no CORS; helmet + strict CSPs; production cookie defaults; read-only containers, `cap_drop: ALL`, `no-new-privileges`, non-root users; backend not published on the host |
| Vulnerable components | Pinned versions with lockfiles; `npm audit --omit=dev` clean for production dependencies; patched transitive dependency via `overrides` (`effect`); update procedure in server.md |
| Identification & authentication | Throttled login (IP + account), timing equalisation, session expiry (absolute + idle), invalidation on logout/password change/ban |
| Software & data integrity | Per-segment authentication, per-chunk and whole-file SHA-256, atomic rename, append-only audit log (DB trigger), replacement history |
| Logging & monitoring | Security events, audit log, download events; no secrets in logs |
| SSRF | The server never fetches user-supplied URLs (no URL import feature). Any future import must resolve and validate destination IPs (deny private/link-local/metadata ranges) before connecting |

**Upload content policy** (`uploads/upload-policy.ts`, `uploads/signature-detector.ts`):
- **Filenames:** NFC normalisation; rejects null bytes (raw or `%00`); keeps the last path component only (`../../etc/passwd` → `passwd`); removes control, bidi-override (RTLO spoofing) and zero-width characters; replaces `<>:"|?*`; strips trailing dots/spaces; prefixes Windows device names; truncates to 255 UTF-8 bytes while keeping the extension.
- **Extensions:** configurable `BLOCKED_EXTENSIONS` (Windows executables/scripts, installers, `.jar`, `.lnk`, …); a blocked final extension behind a decoy (`invoice.pdf.exe`) is reported as `DOUBLE_EXTENSION_REJECTED`.
- **Content:** browser MIME types and extensions are ignored. The first 64 KiB are matched against magic-byte signatures (images, audio/video, PDF, Office/OpenDocument, archives, text/JSON/XML/HTML/SVG detection) including executables (PE/MZ, ELF, Mach-O, Java class, DEX, WebAssembly, APK, JAR). With `BLOCK_EXECUTABLES=true` executable content is rejected regardless of its name.
- **No inline rendering:** no previews are generated; every download is an attachment with a sandbox CSP (see §13), so uploaded HTML/SVG can never run in the application origin.
- **Resource exhaustion:** fixed 8 MiB chunk bodies with byte metering, 64 KB JSON limit, concurrent-session limits, upload-init rate limit, disk-space pre-check, stale-session expiry.
- **Optional ClamAV:** with `CLAMAV_ENABLED=true` new or replaced files are PENDING_SCAN (not downloadable by anyone) until clamd reports clean → AVAILABLE, infected → QUARANTINED + `MALWARE_DETECTED`; scanner outages keep files pending (fail closed).

## 18. Configuration reference

All variables are validated at start-up (`backend/src/config/app-config.ts`); invalid values stop the process with a clear message. Secrets can also be supplied as files: `DATABASE_URL_FILE`, `ENCRYPTION_KEYS_FILE`, `APP_SECRET_FILE`, `BOOTSTRAP_ADMIN_PASSWORD_FILE`.

| Variable | Default | Meaning |
|---|---|---|
| `NODE_ENV` | development | `production` enables secure-cookie default |
| `PORT` | 3000 | API port |
| `LOG_LEVEL` | info | error / warn / info / debug |
| `DATABASE_URL` | — (required) | PostgreSQL connection URL |
| `STORAGE_ROOT` | ./storage | blob storage directory (`/data/storage` in Docker) |
| `ENCRYPTION_KEYS` | — (required) | `<version>:<base64 32 bytes>[,…]` |
| `ENCRYPTION_ACTIVE_KEY_VERSION` | 1 | KEK used for new blobs |
| `APP_SECRET` | — (required) | ≥ 32 random bytes (base64); access-code pepper, HMAC fingerprints |
| `APP_ORIGIN` | http://localhost:8080 | allowed browser origins (comma separated) |
| `COOKIE_SECURE` | true in production | `Secure` + `__Host-` cookies; requires HTTPS |
| `TRUST_PROXY` | false | Express trust proxy (`1` in Docker) |
| `SESSION_TTL_HOURS` / `SESSION_IDLE_HOURS` | 168 / 48 | session lifetimes |
| `GLOBAL_QUOTA_BYTES` | 10737418240 | logical quota (10 GiB) |
| `MAX_FILE_SIZE_BYTES` | 3221225472 | per-file hard limit (3 GiB) |
| `UPLOAD_CHUNK_SIZE_BYTES` | 8388608 | multiple of 65536, ≤ 64 MiB (keep nginx/Caddy body limits above it) |
| `UPLOAD_SESSION_TTL_MINUTES` | 1440 | inactivity before an upload is abandoned |
| `UPLOAD_MAX_ACTIVE_SESSIONS_PER_USER` / `_PER_IP` | 4 / 4 | concurrent uploads (IP limit for anonymous) |
| `MIN_FREE_DISK_BYTES` | 1073741824 | physical free-space safety margin |
| `DEFAULT_ANON_MAX_FILE_SIZE_BYTES` / `DEFAULT_ANON_TOTAL_STORAGE_BYTES` | 3 GiB / 5 GiB | initial anonymous limits (then editable in the admin panel) |
| `BLOCK_EXECUTABLES` | true | reject executable content |
| `BLOCKED_EXTENSIONS` | see `.env.example` | dangerous extensions |
| `WORKER_ENABLED` / `WORKER_INTERVAL_SECONDS` | true / 60 | background maintenance |
| `CLAMAV_ENABLED`, `CLAMAV_HOST`, `CLAMAV_PORT`, `CLAMAV_TIMEOUT_MS` | false, clamav, 3310, 600000 | scanning |
| `BOOTSTRAP_ADMIN_USERNAME` / `_EMAIL` / `_PASSWORD` | — | first administrator (only if none exists; password ≥ 12 chars) |
| `RL_GUEST_CODE_GLOBAL_MAX` | 200 | failed code-only retrievals across all clients per `RL_ACCESS_CODE_WINDOW_SECONDS` |
| `RL_*` | see §12 and `.env.example` | rate limits, block base/max, strike decay, global requests/minute |

## 19. API reference

Base path `/api`. JSON unless noted. All non-GET requests need `X-CSRF-Token` (+ cookie). Errors: `{ "error": { "code": "...", "message": "...", ...details } }`.

### Public / authentication

| Method & path | Auth | Description |
|---|---|---|
| GET `/health`, GET `/health/ready` | — | liveness; readiness (database + writable storage) |
| GET `/auth/csrf` | — | `{csrfToken}` and CSRF cookie |
| GET `/auth/me` | — | `{user}` or `{user: null}` |
| POST `/auth/register` | — | `{username, email, password}` → 201, session cookie |
| POST `/auth/login` | — | `{identifier, password}` → session cookie |
| POST `/auth/logout` | — | 204 |
| POST `/auth/logout-all` | user | 204, deletes all sessions |
| POST `/auth/password` | user | `{currentPassword, newPassword}` → 204, other sessions ended |
| GET `/config` | — | upload limits, effective max upload, retention options, settings flags, global storage, own usage |

### Uploads

| Method & path | Auth | Description |
|---|---|---|
| POST `/uploads` | optional | init (§9) → 201 `{uploadId, uploadSecret, chunkSize, totalChunks, expiresAt, visibility, retention, anonymousShare}` |
| GET `/uploads/:id` | `X-Upload-Secret` | status incl. `receivedChunks`, `file` when COMPLETED |
| PUT `/uploads/:id/chunks/:index` | `X-Upload-Secret` | raw `application/octet-stream`, exact size; optional `X-Chunk-Sha256` → `{index, duplicate, receivedBytes, receivedChunks}` |
| POST `/uploads/:id/complete` | `X-Upload-Secret` | 202 → FINALIZING (poll status) |
| DELETE `/uploads/:id` | `X-Upload-Secret` | cancel → 204 |

### Files and sharing

| Method & path | Auth | Description |
|---|---|---|
| GET `/files?sort=&type=&page=` | — | public listing (sort: newest/oldest/largest/smallest/name/expiring; type: all/image/video/audio/document/archive/other) |
| GET `/files/:publicId` | per §6 | metadata (+ management fields for owner/admin) |
| GET/HEAD `/files/:publicId/download` | per §6 | decrypted stream, Range support |
| PATCH `/files/:publicId` | owner/admin | `{description?, visibility?, retention?, sharingEnabled?}` (retention restarts from now; not for anonymous/admin-owned files) |
| DELETE `/files/:publicId` | owner/admin | delete + purge |
| GET `/files/:publicId/shares` | owner/admin | shares with recipients |
| POST `/files/:publicId/shares` | owner/admin | `{type: LINK\|PASSWORD}` → `{share, linkToken, accessCode}` (once) |
| POST `/files/:publicId/unlock` | optional | `{code}` → file metadata (+ guest cookie for guest codes); without an account only guest codes are accepted; 403 `ACCESS_DENIED` (generic) otherwise |
| POST `/access/code` | optional | `{code}` → file metadata + guest cookie (code-only retrieval of guest codes); 403 `ACCESS_DENIED` otherwise |
| POST `/shares/redeem` | optional | `{token}` → `{publicId}` (+ guest cookie for guest links); owner links need sign-in (`401 SIGN_IN_REQUIRED`); 404 for invalid/revoked links |
| DELETE `/shares/:shareId` | owner/admin | revoke credential |
| DELETE `/grants/:grantId` | owner/admin | revoke one recipient |
| GET `/me/files?scope=active\|history&sort=&visibility=&page=` | user | own files / upload history |
| GET `/me/shared` | user | files shared with me |

### Administration (ADMIN only)

| Method & path | Description |
|---|---|
| GET `/admin/overview` | storage (quota, used, reserved, anonymous, disk), file/user counts, active uploads, 24 h security summary |
| GET `/admin/users?status=&role=&sort=&page=` | list with usage |
| GET `/admin/users/:id` | detail, limits (override + effective), usage, upload history |
| POST `/admin/users/:id/ban`, `/unban` | ban/unban |
| DELETE `/admin/users/:id?files=retain\|delete` | delete account |
| PUT `/admin/users/:id/limits` | `{maxFileSizeBytes, maxStorageBytes, maxFileCount, uploadsAllowed, allowedRetentions}` (nullable = inherit) |
| GET `/admin/files?status=&visibility=&ownership=&expiration=&uploaderId=&sort=&page=` | list |
| GET `/admin/files/:publicId` | detail incl. storage/encryption info, replacements, shares, downloads |
| DELETE `/admin/files/:publicId` | delete + purge |
| POST `/admin/files/:publicId/revoke-sharing` | revoke all shares and grants |
| POST `/admin/files/:publicId/replacement` | `{filename, size}` → upload init for a replacement |
| GET `/admin/audit?action=&page=` | audit log |
| GET `/admin/security-events?type=&severity=&page=` | security events + type summary |
| GET/PUT `/admin/settings` | application settings |
| POST `/admin/storage/reconcile` | read-only report |
| POST `/admin/storage/reconcile/actions` | `{action}` (§15) |
| POST `/admin/maintenance/run` | run a worker pass |

### Error codes

`VALIDATION_FAILED`, `INVALID_BODY`, `SIGN_IN_REQUIRED`, `CODE_SPACE_EXHAUSTED`, `PAYLOAD_TOO_LARGE`, `UNSUPPORTED_MEDIA_TYPE`, `UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CSRF_FAILED`, `ORIGIN_REJECTED`, `RATE_LIMITED`, `INVALID_CREDENTIALS`, `ACCOUNT_BANNED`, `ACCOUNT_EXISTS`, `USERNAME_UNAVAILABLE`, `REGISTRATION_DISABLED`, `UPLOADS_DISABLED`, `ANONYMOUS_UPLOADS_DISABLED`, `FILE_TOO_LARGE`, `QUOTA_GLOBAL_EXCEEDED`, `QUOTA_USER_EXCEEDED`, `QUOTA_ANONYMOUS_EXCEEDED`, `FILE_COUNT_EXCEEDED`, `STORAGE_FULL`, `TOO_MANY_ACTIVE_UPLOADS`, `INVALID_FILENAME`, `EXTENSION_BLOCKED`, `DOUBLE_EXTENSION_REJECTED`, `RETENTION_NOT_ALLOWED`, `EXECUTABLE_REJECTED`, `UPLOAD_NOT_ACTIVE`, `UPLOAD_INCOMPLETE`, `UPLOAD_SIZE_MISMATCH`, `UPLOAD_FINALIZING`, `CHUNK_SIZE_MISMATCH`, `CHUNK_TOO_LARGE`, `CHUNK_INCOMPLETE`, `CHUNK_CHECKSUM_MISMATCH`, `ACCESS_DENIED`, `SHARE_REQUIRES_PRIVATE`, `TOO_MANY_SHARES`, `FILE_NOT_LIVE`, `FILE_UNAVAILABLE`, `FILE_NOT_REPLACEABLE`, `RANGE_NOT_SATISFIABLE`, `INTEGRITY_FAILURE`, `CANNOT_MODIFY_SELF`, `CANNOT_MODIFY_ADMIN`, `LIMIT_ABOVE_GLOBAL`, `INTERNAL_ERROR`.

## 20. Docker architecture

| Image | Base | Runs as | Notes |
|---|---|---|---|
| `fflinks-backend` | `node:22.23.5-trixie-slim` (multi-stage) | `node` (uid 1000) | `tini` as PID 1; entrypoint applies `prisma migrate deploy` (`RUN_MIGRATIONS=true`) and supports `DATABASE_URL_FILE`; app files root-owned/read-only; storage volume `/data/storage` |
| `fflinks-frontend` | `nginxinc/nginx-unprivileged:1.29-alpine` | uid 101 | SPA + `/api` proxy, `client_max_body_size 16m`, request/response buffering off for streaming, security headers, `real-ip.conf` |

Both services: `read_only: true`, `tmpfs /tmp`, `cap_drop: [ALL]`, `no-new-privileges`, health checks, `restart: unless-stopped`. The backend is only reachable on the internal network.

- `docker-compose.yml` (local): adds `postgres:17-alpine` (published on 127.0.0.1 only, creates `fflinks_test` for the test-suite) and named volumes `pgdata` and `storage`.
- `docker-compose.prod.yml`: no database service; secrets mounted from `./secrets/*` via Compose secrets; host bind mount for storage; fixed internal subnet; optional profiles `https` (Caddy, internal CA, fixed IP 172.31.250.10 trusted by nginx) and `clamav`.

The same images run locally and in production; only configuration differs.

## 21. Testing

| Suite | Location | Runs against | Covers |
|---|---|---|---|
| Backend unit (73) | `backend/src/**/*.spec.ts` | in-process | cipher round-trips, tamper/truncation/reorder detection, ranges, keyring/rotation, filename sanitisation (traversal, null bytes, RTLO, reserved names), extension/double-extension policy, retention rules, magic-byte detection incl. spoofed types, tokens, config validation, Content-Disposition, ClamAV protocol |
| Backend API e2e (99) | `backend/test/*.e2e-spec.ts` | real NestJS app + PostgreSQL (`fflinks_test`) + temp storage | guest access for anonymous uploads (link, code-only, file page, revocation, expiry, forged cookies, per-IP and global limits), key rotation (v1 → v2, old key removed), uploads, quotas (spec table), concurrency, cancel/resume, byte verification, MIME/executables, sharing matrix, metadata leakage, rate limiting (IP, account, resource, enumeration, token guessing, progressive blocks, recovery, window reset), expiration (1h/1d/1w/forever, anonymous 24 h, purge, storage release, failure safety), auth (sessions, CSRF, origin, ban), admin (limits, deletion modes, replacement metadata/storage delta, audit immutability, reconciliation), security headers, XSS/SQLi inputs, integrity failure quarantine |
| Frontend unit | `frontend/src/**/*.test.ts` (Vitest) | — | formatting, resume keys |
| Browser e2e | `e2e/tests` (Playwright) | running Docker stack | anonymous flow + note, private upload credentials, code-only download by a stranger, direct link without account, registration, public listing & download, access-code sharing between accounts, admin panel, mobile layout |

## 22. Design decisions and trade-offs

1. **Rate limits in PostgreSQL instead of Redis.** Shared across instances and durable without another service; costs a few database writes on failures only. A per-instance in-memory limiter adds coarse flood protection.
2. **Encrypt chunks on arrival.** Plaintext never touches the disk; the trade-off is that assembly needs the chunks and the assembled blob at the same time (about 2× disk temporarily, checked at init). Assembly re-authenticates every segment, so disk corruption is caught before a file becomes visible.
3. **Random nonce per segment** (instead of a counter). Makes chunk retries safe without coordination; costs 12 bytes per 64 KiB.
4. **Usage computed from rows under an advisory lock.** No drifting counters; one global lock serialises reservations (short transactions, fine at this scale).
5. **Logical quota counts plaintext bytes.** Matches what users upload (encryption overhead 0.04 %); physical space is protected by the free-disk check.
6. **In-house magic-byte detection** instead of the ESM-only `file-type` package, which would complicate the CommonJS backend and Jest. Coverage focuses on common formats and every executable format that is blocked.
7. **Anonymous public uploads are also capped at 24 hours** (the specification only requires it for private ones). It reduces abuse of an unauthenticated upload service.
8. **Anonymous private uploads get one-time credentials.** They are the only way such files can ever be shared, since anonymous uploaders have no owner privileges.
9. **Share tokens in the URL fragment** so they never reach logs; the price is that the SPA must post them explicitly after sign-in.
10. **Revoked grants stay revoked** even if the recipient still knows the credential; to cut off everyone, revoke the share itself.
11. **Changing retention restarts the countdown from now** (owners may choose FOREVER anyway, so this grants nothing new). Anonymous/admin-owned files cannot have their retention changed.
12. **Replacement reserves only the growth** and re-checks capacity at commit; the displayed MIME type stays unchanged while size and hash reflect the new binary (the specification lists size as a recalculated value, not preserved metadata).
13. **No previews/thumbnails.** Avoids running image decoders on untrusted content and any inline rendering; every download is an attachment. A separate download origin wasn't added because attachment + `sandbox` CSP + `nosniff` already neutralise active content.
14. **Admins can't create, ban or delete administrators from the UI.** Administrator management is a CLI/bootstrap operation, which avoids privilege escalation through the web UI.
15. **Single Nest module.** Explicit wiring without import cycles; domain folders keep the code modular.
16. **Debian trixie base image.** The prebuilt `argon2` binary segfaults on Debian bookworm (glibc 2.36) but works on trixie (glibc 2.41), so the image doesn't need a compiler toolchain.
17. **Same-origin API through nginx.** No CORS; cookies can be `SameSite=Strict`; XFF overwrite gives trustworthy client IPs.
18. **Download counting** increments only when the full file was delivered; partial and range requests are logged as events.
19. **Session token and CSRF token in HttpOnly cookies**, CSRF value delivered by an endpoint other origins cannot read. Simpler than per-form tokens and safe without CORS.
20. **Guest access for anonymous uploads** (product decision). Links and codes generated by an anonymous upload work without an account, so anonymous visitors can share files with other anonymous visitors. This relaxes "private requires authentication" for those files only: their access code becomes a bearer secret of ~29.7 bits, protected by per-IP, per-account and global failure limits, the 24-hour maximum lifetime and immediate revocation. Credentials of registered owners keep requiring sign-in. Guest access is carried by a signed cookie that only points to the share, rather than by tokens in download URLs, so no secret ever appears in a URL or access log.
