-- CreateEnum
CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN');

-- CreateEnum
CREATE TYPE "UserStatus" AS ENUM ('ACTIVE', 'BANNED');

-- CreateEnum
CREATE TYPE "Visibility" AS ENUM ('PUBLIC', 'PRIVATE');

-- CreateEnum
CREATE TYPE "RetentionPolicy" AS ENUM ('FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1');

-- CreateEnum
CREATE TYPE "Ownership" AS ENUM ('USER', 'ANONYMOUS', 'ADMIN');

-- CreateEnum
CREATE TYPE "FileStatus" AS ENUM ('PENDING_SCAN', 'AVAILABLE', 'QUARANTINED', 'EXPIRED', 'DELETED');

-- CreateEnum
CREATE TYPE "UploadKind" AS ENUM ('NEW_FILE', 'REPLACEMENT');

-- CreateEnum
CREATE TYPE "UploadStatus" AS ENUM ('UPLOADING', 'FINALIZING', 'COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ReservationStatus" AS ENUM ('ACTIVE', 'COMMITTED', 'RELEASED');

-- CreateEnum
CREATE TYPE "ShareType" AS ENUM ('LINK', 'PASSWORD');

-- CreateEnum
CREATE TYPE "AuditResult" AS ENUM ('SUCCESS', 'FAILURE');

-- CreateTable
CREATE TABLE "User" (
    "id" UUID NOT NULL,
    "username" VARCHAR(32) NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'USER',
    "status" "UserStatus" NOT NULL DEFAULT 'ACTIVE',
    "bannedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "lastLoginAt" TIMESTAMPTZ(3),
    "passwordChangedAt" TIMESTAMPTZ(3),

    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Session" (
    "id" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "ip" VARCHAR(64),
    "userAgent" VARCHAR(256),

    CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserLimit" (
    "userId" UUID NOT NULL,
    "maxFileSizeBytes" BIGINT,
    "maxStorageBytes" BIGINT,
    "maxFileCount" INTEGER,
    "uploadsAllowed" BOOLEAN NOT NULL DEFAULT true,
    "allowedRetentions" "RetentionPolicy"[] DEFAULT ARRAY['FOREVER', 'HOUR_1', 'DAY_1', 'WEEK_1']::"RetentionPolicy"[],
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "UserLimit_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "File" (
    "id" UUID NOT NULL,
    "publicId" VARCHAR(32) NOT NULL,
    "blobId" VARCHAR(64),
    "originalFilename" VARCHAR(255) NOT NULL,
    "mimeType" VARCHAR(127) NOT NULL,
    "extension" VARCHAR(32),
    "sizeBytes" BIGINT NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "description" VARCHAR(500),
    "visibility" "Visibility" NOT NULL,
    "ownership" "Ownership" NOT NULL,
    "uploaderId" UUID,
    "uploaderDisplay" VARCHAR(32) NOT NULL,
    "retention" "RetentionPolicy" NOT NULL,
    "expiresAt" TIMESTAMPTZ(3),
    "status" "FileStatus" NOT NULL,
    "scanResult" VARCHAR(255),
    "scannedAt" TIMESTAMPTZ(3),
    "sharingEnabled" BOOLEAN NOT NULL DEFAULT false,
    "downloadCount" INTEGER NOT NULL DEFAULT 0,
    "uploadedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "deletedAt" TIMESTAMPTZ(3),
    "purgedAt" TIMESTAMPTZ(3),
    "replacementCount" INTEGER NOT NULL DEFAULT 0,
    "lastReplacedAt" TIMESTAMPTZ(3),

    CONSTRAINT "File_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EncryptedBlob" (
    "id" VARCHAR(64) NOT NULL,
    "algorithm" VARCHAR(64) NOT NULL,
    "kekVersion" INTEGER NOT NULL,
    "wrappedDek" BYTEA NOT NULL,
    "segmentSize" INTEGER NOT NULL,
    "plaintextSize" BIGINT NOT NULL,
    "encryptedSize" BIGINT NOT NULL,
    "sha256" VARCHAR(64),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committedAt" TIMESTAMPTZ(3),
    "retiredAt" TIMESTAMPTZ(3),

    CONSTRAINT "EncryptedBlob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UploadSession" (
    "id" UUID NOT NULL,
    "secretHash" VARCHAR(64) NOT NULL,
    "kind" "UploadKind" NOT NULL,
    "status" "UploadStatus" NOT NULL,
    "userId" UUID,
    "isAnonymous" BOOLEAN NOT NULL,
    "targetFileId" UUID,
    "blobId" VARCHAR(64),
    "originalFilename" VARCHAR(255) NOT NULL,
    "extension" VARCHAR(32),
    "declaredSize" BIGINT NOT NULL,
    "chunkSize" INTEGER NOT NULL,
    "totalChunks" INTEGER NOT NULL,
    "receivedBytes" BIGINT NOT NULL DEFAULT 0,
    "detectedMime" VARCHAR(127),
    "visibility" "Visibility",
    "retention" "RetentionPolicy",
    "description" VARCHAR(500),
    "anonLinkTokenHash" VARCHAR(64),
    "anonAccessCodeHash" TEXT,
    "clientIp" VARCHAR(64),
    "failureReason" VARCHAR(255),
    "resultFileId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastActivityAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "finalizeStartedAt" TIMESTAMPTZ(3),
    "finalizeAttempts" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "UploadSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UploadChunk" (
    "sessionId" UUID NOT NULL,
    "index" INTEGER NOT NULL,
    "plainSize" INTEGER NOT NULL,
    "sha256" VARCHAR(64) NOT NULL,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UploadChunk_pkey" PRIMARY KEY ("sessionId","index")
);

-- CreateTable
CREATE TABLE "StorageReservation" (
    "id" UUID NOT NULL,
    "sessionId" UUID,
    "userId" UUID,
    "isAnonymous" BOOLEAN NOT NULL,
    "bytes" BIGINT NOT NULL,
    "status" "ReservationStatus" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "releasedAt" TIMESTAMPTZ(3),

    CONSTRAINT "StorageReservation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FileShare" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "type" "ShareType" NOT NULL,
    "tokenHash" VARCHAR(64),
    "tokenHint" VARCHAR(8),
    "passwordHash" TEXT,
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedById" UUID,
    "lastUsedAt" TIMESTAMPTZ(3),
    "useCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "FileShare_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShareGrant" (
    "id" UUID NOT NULL,
    "shareId" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ShareGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FileReplacement" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "adminId" UUID,
    "adminUsername" VARCHAR(32) NOT NULL,
    "previousBlobId" VARCHAR(64) NOT NULL,
    "newBlobId" VARCHAR(64) NOT NULL,
    "previousSizeBytes" BIGINT NOT NULL,
    "newSizeBytes" BIGINT NOT NULL,
    "previousSha256" VARCHAR(64) NOT NULL,
    "newSha256" VARCHAR(64) NOT NULL,
    "newDetectedMime" VARCHAR(127) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileReplacement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminAuditLog" (
    "id" UUID NOT NULL,
    "adminId" UUID,
    "adminUsername" VARCHAR(32) NOT NULL,
    "action" VARCHAR(64) NOT NULL,
    "targetType" VARCHAR(32) NOT NULL,
    "targetId" VARCHAR(64),
    "before" JSONB,
    "after" JSONB,
    "result" "AuditResult" NOT NULL,
    "detail" VARCHAR(500),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SecurityEvent" (
    "id" UUID NOT NULL,
    "type" VARCHAR(64) NOT NULL,
    "severity" VARCHAR(16) NOT NULL,
    "ip" VARCHAR(64),
    "userId" UUID,
    "subject" VARCHAR(128),
    "detail" JSONB,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecurityEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApplicationSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "registrationEnabled" BOOLEAN NOT NULL DEFAULT true,
    "anonymousUploadsEnabled" BOOLEAN NOT NULL DEFAULT true,
    "publicListingEnabled" BOOLEAN NOT NULL DEFAULT true,
    "anonymousMaxFileSizeBytes" BIGINT NOT NULL,
    "anonymousTotalStorageBytes" BIGINT NOT NULL,
    "defaultUserMaxFileSizeBytes" BIGINT,
    "defaultUserMaxStorageBytes" BIGINT,
    "defaultUserMaxFileCount" INTEGER,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    "updatedById" UUID,

    CONSTRAINT "ApplicationSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DownloadEvent" (
    "id" UUID NOT NULL,
    "fileId" UUID NOT NULL,
    "userId" UUID,
    "ip" VARCHAR(64),
    "bytesSent" BIGINT NOT NULL,
    "ranged" BOOLEAN NOT NULL DEFAULT false,
    "completed" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DownloadEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RateLimitBucket" (
    "key" VARCHAR(160) NOT NULL,
    "hits" INTEGER NOT NULL,
    "windowStart" TIMESTAMPTZ(3) NOT NULL,
    "blockedUntil" TIMESTAMPTZ(3),
    "strikes" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "RateLimitBucket_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "User_username_key" ON "User"("username");

-- CreateIndex
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");

-- CreateIndex
CREATE INDEX "User_status_idx" ON "User"("status");

-- CreateIndex
CREATE INDEX "User_role_idx" ON "User"("role");

-- CreateIndex
CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");

-- CreateIndex
CREATE INDEX "Session_userId_idx" ON "Session"("userId");

-- CreateIndex
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "File_publicId_key" ON "File"("publicId");

-- CreateIndex
CREATE UNIQUE INDEX "File_blobId_key" ON "File"("blobId");

-- CreateIndex
CREATE INDEX "File_status_visibility_uploadedAt_idx" ON "File"("status", "visibility", "uploadedAt");

-- CreateIndex
CREATE INDEX "File_uploaderId_status_idx" ON "File"("uploaderId", "status");

-- CreateIndex
CREATE INDEX "File_expiresAt_idx" ON "File"("expiresAt");

-- CreateIndex
CREATE INDEX "File_purgedAt_idx" ON "File"("purgedAt");

-- CreateIndex
CREATE INDEX "EncryptedBlob_retiredAt_idx" ON "EncryptedBlob"("retiredAt");

-- CreateIndex
CREATE UNIQUE INDEX "UploadSession_blobId_key" ON "UploadSession"("blobId");

-- CreateIndex
CREATE INDEX "UploadSession_status_lastActivityAt_idx" ON "UploadSession"("status", "lastActivityAt");

-- CreateIndex
CREATE INDEX "UploadSession_userId_status_idx" ON "UploadSession"("userId", "status");

-- CreateIndex
CREATE INDEX "UploadSession_clientIp_status_idx" ON "UploadSession"("clientIp", "status");

-- CreateIndex
CREATE UNIQUE INDEX "StorageReservation_sessionId_key" ON "StorageReservation"("sessionId");

-- CreateIndex
CREATE INDEX "StorageReservation_status_idx" ON "StorageReservation"("status");

-- CreateIndex
CREATE INDEX "StorageReservation_userId_status_idx" ON "StorageReservation"("userId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "FileShare_tokenHash_key" ON "FileShare"("tokenHash");

-- CreateIndex
CREATE INDEX "FileShare_fileId_idx" ON "FileShare"("fileId");

-- CreateIndex
CREATE INDEX "ShareGrant_userId_idx" ON "ShareGrant"("userId");

-- CreateIndex
CREATE INDEX "ShareGrant_fileId_userId_idx" ON "ShareGrant"("fileId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX "ShareGrant_shareId_userId_key" ON "ShareGrant"("shareId", "userId");

-- CreateIndex
CREATE INDEX "FileReplacement_fileId_createdAt_idx" ON "FileReplacement"("fileId", "createdAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_createdAt_idx" ON "AdminAuditLog"("createdAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_action_createdAt_idx" ON "AdminAuditLog"("action", "createdAt");

-- CreateIndex
CREATE INDEX "SecurityEvent_createdAt_idx" ON "SecurityEvent"("createdAt");

-- CreateIndex
CREATE INDEX "SecurityEvent_type_createdAt_idx" ON "SecurityEvent"("type", "createdAt");

-- CreateIndex
CREATE INDEX "DownloadEvent_fileId_createdAt_idx" ON "DownloadEvent"("fileId", "createdAt");

-- CreateIndex
CREATE INDEX "DownloadEvent_createdAt_idx" ON "DownloadEvent"("createdAt");

-- CreateIndex
CREATE INDEX "RateLimitBucket_updatedAt_idx" ON "RateLimitBucket"("updatedAt");

-- AddForeignKey
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserLimit" ADD CONSTRAINT "UserLimit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_blobId_fkey" FOREIGN KEY ("blobId") REFERENCES "EncryptedBlob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "File" ADD CONSTRAINT "File_uploaderId_fkey" FOREIGN KEY ("uploaderId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_targetFileId_fkey" FOREIGN KEY ("targetFileId") REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_blobId_fkey" FOREIGN KEY ("blobId") REFERENCES "EncryptedBlob"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UploadChunk" ADD CONSTRAINT "UploadChunk_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "UploadSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageReservation" ADD CONSTRAINT "StorageReservation_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "UploadSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "StorageReservation" ADD CONSTRAINT "StorageReservation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileShare" ADD CONSTRAINT "FileShare_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileShare" ADD CONSTRAINT "FileShare_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareGrant" ADD CONSTRAINT "ShareGrant_shareId_fkey" FOREIGN KEY ("shareId") REFERENCES "FileShare"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareGrant" ADD CONSTRAINT "ShareGrant_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ShareGrant" ADD CONSTRAINT "ShareGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileReplacement" ADD CONSTRAINT "FileReplacement_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DownloadEvent" ADD CONSTRAINT "DownloadEvent_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "File"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- FFlinks integrity constraints (hand-written, not generated by Prisma)
-- ---------------------------------------------------------------------------

-- Sizes and counters can never be negative.
ALTER TABLE "File" ADD CONSTRAINT "File_sizeBytes_nonneg" CHECK ("sizeBytes" >= 0);
ALTER TABLE "File" ADD CONSTRAINT "File_downloadCount_nonneg" CHECK ("downloadCount" >= 0);
ALTER TABLE "StorageReservation" ADD CONSTRAINT "StorageReservation_bytes_nonneg" CHECK ("bytes" >= 0);
ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_size_positive" CHECK ("declaredSize" > 0 AND "totalChunks" > 0 AND "chunkSize" > 0);
ALTER TABLE "UploadSession" ADD CONSTRAINT "UploadSession_received_bounds" CHECK ("receivedBytes" >= 0 AND "receivedBytes" <= "declaredSize");
ALTER TABLE "UploadChunk" ADD CONSTRAINT "UploadChunk_index_nonneg" CHECK ("index" >= 0 AND "plainSize" >= 0);
ALTER TABLE "EncryptedBlob" ADD CONSTRAINT "EncryptedBlob_sizes_nonneg" CHECK ("plaintextSize" >= 0 AND "encryptedSize" >= 0);

-- Ownership must be explicit and consistent: only USER-owned files carry an
-- uploader id; anonymous files never do.
ALTER TABLE "File" ADD CONSTRAINT "File_ownership_consistent" CHECK (
  ("ownership" = 'USER' AND "uploaderId" IS NOT NULL)
  OR ("ownership" = 'ANONYMOUS' AND "uploaderId" IS NULL)
  OR ("ownership" = 'ADMIN' AND "uploaderId" IS NULL)
);

-- Anonymous uploads may never be retained longer than one day.
ALTER TABLE "File" ADD CONSTRAINT "File_anonymous_retention" CHECK (
  "ownership" <> 'ANONYMOUS' OR ("retention" IN ('HOUR_1', 'DAY_1') AND "expiresAt" IS NOT NULL)
);

-- Share rows carry exactly the credential that matches their type.
ALTER TABLE "FileShare" ADD CONSTRAINT "FileShare_credential_matches_type" CHECK (
  ("type" = 'LINK' AND "tokenHash" IS NOT NULL AND "passwordHash" IS NULL)
  OR ("type" = 'PASSWORD' AND "passwordHash" IS NOT NULL AND "tokenHash" IS NULL)
);

-- Settings is a singleton.
ALTER TABLE "ApplicationSettings" ADD CONSTRAINT "ApplicationSettings_singleton" CHECK ("id" = 1);

-- At most one ACTIVE reservation per upload session.
CREATE UNIQUE INDEX "StorageReservation_one_active_per_session"
  ON "StorageReservation" ("sessionId") WHERE "status" = 'ACTIVE';

-- Administrative audit log is append-only: UPDATE and DELETE are rejected at
-- the database level, independent of application code.
CREATE OR REPLACE FUNCTION fflinks_audit_log_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'AdminAuditLog is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "AdminAuditLog_no_update"
  BEFORE UPDATE OR DELETE ON "AdminAuditLog"
  FOR EACH ROW EXECUTE FUNCTION fflinks_audit_log_immutable();

CREATE TRIGGER "AdminAuditLog_no_truncate"
  BEFORE TRUNCATE ON "AdminAuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION fflinks_audit_log_immutable();
