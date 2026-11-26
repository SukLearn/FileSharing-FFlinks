-- AlterTable
ALTER TABLE "FileShare" ADD COLUMN     "codeLookup" VARCHAR(64),
ADD COLUMN     "guestAccess" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "UploadSession" ADD COLUMN     "anonAccessCodeLookup" VARCHAR(64);

-- CreateIndex
CREATE UNIQUE INDEX "FileShare_codeLookup_key" ON "FileShare"("codeLookup");


-- Only guest PASSWORD shares carry a code lookup key.
ALTER TABLE "FileShare" ADD CONSTRAINT "FileShare_codeLookup_password_only" CHECK ("codeLookup" IS NULL OR "type" = 'PASSWORD');

-- Shares created by earlier anonymous uploads become guest shares (their
-- links work without an account; their codes work on the file page).
UPDATE "FileShare" s
   SET "guestAccess" = true
  FROM "File" f
 WHERE s."fileId" = f."id"
   AND f."ownership" = 'ANONYMOUS'
   AND s."createdById" IS NULL;
