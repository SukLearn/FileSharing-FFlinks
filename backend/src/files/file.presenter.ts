import { num } from '../common/request';
import type { File } from '../generated/prisma/client';
import { categoryOfMime } from '../uploads/signature-detector';
import type { AccessDecision } from './file-access.service';

/**
 * Public representation of a file. Never includes internal ids, storage ids,
 * filesystem paths, key material or uploader email addresses.
 */
export function presentFile(file: File, access: AccessDecision) {
  const base = {
    publicId: file.publicId,
    filename: file.originalFilename,
    mimeType: file.mimeType,
    category: categoryOfMime(file.mimeType),
    sizeBytes: num(file.sizeBytes),
    uploadedAt: file.uploadedAt.toISOString(),
    uploader: file.uploaderDisplay,
    description: file.description,
    visibility: file.visibility,
    retention: file.retention,
    expiresAt: file.expiresAt?.toISOString() ?? null,
    status: file.status,
    downloadCount: file.downloadCount,
    canDownload: access.canDownload,
    canManage: access.canManage,
  };
  if (!access.canManage) return base;
  return {
    ...base,
    ownership: file.ownership,
    sharingEnabled: file.sharingEnabled,
    deletedAt: file.deletedAt?.toISOString() ?? null,
    replacementCount: file.replacementCount,
    lastReplacedAt: file.lastReplacedAt?.toISOString() ?? null,
    scanResult: file.scanResult,
  };
}

export type PresentedFile = ReturnType<typeof presentFile>;
