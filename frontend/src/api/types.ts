export type Visibility = 'PUBLIC' | 'PRIVATE';
export type Retention = 'FOREVER' | 'HOUR_1' | 'DAY_1' | 'WEEK_1';
export type FileStatus = 'PENDING_SCAN' | 'AVAILABLE' | 'QUARANTINED' | 'EXPIRED' | 'DELETED';
export type Category = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'text' | 'executable' | 'other';
export type Role = 'USER' | 'ADMIN';

export interface User {
  id: string;
  username: string;
  email: string;
  role: Role;
}

export interface StorageSnapshot {
  quotaBytes: number;
  usedBytes: number;
  reservedBytes: number;
  availableBytes: number;
}

export interface ClientConfig {
  isAnonymous: boolean;
  uploadsAllowed: boolean;
  maxFileSizeBytes: number;
  effectiveMaxUploadBytes: number;
  chunkSizeBytes: number;
  retentionOptions: Retention[];
  defaultRetention: Retention | null;
  registrationEnabled: boolean;
  anonymousUploadsEnabled: boolean;
  publicListingEnabled: boolean;
  storage: StorageSnapshot;
  account: {
    usedBytes: number;
    reservedBytes: number;
    fileCount: number;
    maxStorageBytes: number | null;
    maxFileCount: number | null;
  } | null;
}

export interface FileItem {
  publicId: string;
  filename: string;
  mimeType: string;
  category: Category;
  sizeBytes: number;
  uploadedAt: string;
  uploader: string;
  description: string | null;
  visibility: Visibility;
  retention: Retention;
  expiresAt: string | null;
  status: FileStatus;
  downloadCount: number;
  canDownload: boolean;
  canManage: boolean;
  ownership?: 'USER' | 'ANONYMOUS' | 'ADMIN';
  sharingEnabled?: boolean;
  deletedAt?: string | null;
  replacementCount?: number;
  lastReplacedAt?: string | null;
  scanResult?: string | null;
  activeShares?: number;
  activeGrants?: number;
  grantedAt?: string;
  uploaderId?: string | null;
  purgedAt?: string | null;
}

export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
}

export interface PublicListing extends Page<FileItem> {
  enabled: boolean;
}

export interface AnonymousShare {
  linkToken: string;
  accessCode: string;
}

export interface UploadInit {
  uploadId: string;
  uploadSecret: string;
  chunkSize: number;
  totalChunks: number;
  expiresAt: string;
  visibility: Visibility | null;
  retention: Retention | null;
  anonymousShare: AnonymousShare | null;
}

export interface UploadStatus {
  uploadId: string;
  kind: 'NEW_FILE' | 'REPLACEMENT';
  status: 'UPLOADING' | 'FINALIZING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'EXPIRED' | 'REJECTED';
  declaredSize: number;
  chunkSize: number;
  totalChunks: number;
  receivedBytes: number;
  receivedChunks: number[];
  failureReason: string | null;
  expiresAt: string;
  file: {
    publicId: string;
    filename: string;
    sizeBytes: number;
    mimeType: string;
    visibility: Visibility;
    retention: Retention;
    expiresAt: string | null;
    status: FileStatus;
  } | null;
}

export interface Grant {
  id: string;
  username: string;
  createdAt: string;
  revokedAt: string | null;
}

export interface Share {
  id: string;
  type: 'LINK' | 'PASSWORD';
  tokenHint: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  useCount: number;
  grants: Grant[];
}

export interface SharesResponse {
  sharingEnabled: boolean;
  visibility: Visibility;
  shares: Share[];
}

export interface CreatedShare {
  share: Omit<Share, 'grants'>;
  linkToken: string | null;
  accessCode: string | null;
}

// --- Admin -----------------------------------------------------------------

export interface AdminOverview {
  storage: StorageSnapshot & {
    maxFileSizeBytes: number;
    anonymousUsedBytes: number;
    anonymousReservedBytes: number;
    disk: { freeBytes: number; totalBytes: number };
  };
  files: { total: number; public: number; private: number; byStatus: Partial<Record<FileStatus, number>> };
  users: { total: number; banned: number; admins: number };
  uploads: { active: number };
  security: { last24h: { type: string; severity: string; count: number }[] };
}

export interface AdminUser {
  id: string;
  username: string;
  email: string;
  role: Role;
  status: 'ACTIVE' | 'BANNED';
  createdAt: string;
  lastLoginAt: string | null;
  bannedAt: string | null;
  usedBytes: number;
  fileCount: number;
}

export interface EffectiveLimits {
  isAnonymous: boolean;
  uploadsAllowed: boolean;
  maxFileSizeBytes: number;
  maxStorageBytes: number | null;
  maxFileCount: number | null;
  allowedRetentions: Retention[];
}

export interface LimitOverride {
  maxFileSizeBytes: number | null;
  maxStorageBytes: number | null;
  maxFileCount: number | null;
  uploadsAllowed: boolean;
  allowedRetentions: Retention[];
}

export interface AdminUserDetail {
  user: Omit<AdminUser, 'usedBytes' | 'fileCount'> & { activeSessions: number };
  limits: { override: LimitOverride | null; effective: EffectiveLimits };
  usage: { usedBytes: number; reservedBytes: number; fileCount: number; pendingUploads: number };
  uploadHistory: FileItem[];
}

export interface AdminFileDetail {
  file: FileItem & { sha256: string; scannedAt: string | null };
  storage: {
    algorithm: string;
    keyVersion: number;
    segmentSize: number;
    currentBinarySizeBytes: number;
    encryptedSizeBytes: number;
    storedAt: string | null;
  } | null;
  replacements: {
    id: string;
    admin: string;
    previousSizeBytes: number;
    newSizeBytes: number;
    previousSha256: string;
    newSha256: string;
    newDetectedMime: string;
    createdAt: string;
  }[];
  shares: { id: string; type: 'LINK' | 'PASSWORD'; tokenHint: string | null; createdAt: string; revokedAt: string | null; useCount: number; activeGrants: number }[];
  downloads: { total: number; recent: { at: string; bytes: number; completed: boolean; ranged: boolean; ip: string | null }[] };
}

export interface AuditEntry {
  id: string;
  adminId: string | null;
  adminUsername: string;
  action: string;
  targetType: string;
  targetId: string | null;
  before: unknown;
  after: unknown;
  result: 'SUCCESS' | 'FAILURE';
  detail: string | null;
  createdAt: string;
}

export interface SecurityEvent {
  id: string;
  type: string;
  severity: 'INFO' | 'WARN' | 'HIGH';
  ip: string | null;
  userId: string | null;
  subject: string | null;
  detail: unknown;
  createdAt: string;
}

export interface AdminSettings {
  registrationEnabled: boolean;
  anonymousUploadsEnabled: boolean;
  publicListingEnabled: boolean;
  anonymousMaxFileSizeBytes: number;
  anonymousTotalStorageBytes: number;
  defaultUserMaxFileSizeBytes: number | null;
  defaultUserMaxStorageBytes: number | null;
  defaultUserMaxFileCount: number | null;
  limits: { maxFileSizeBytes: number; globalQuotaBytes: number };
  updatedAt: string;
}

export interface ReconcileReport {
  generatedAt: string;
  summary: Record<string, number>;
  issues: Record<string, Record<string, unknown>[]>;
}
