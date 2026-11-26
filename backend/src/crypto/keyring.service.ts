import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppConfig } from '../config/app-config';
import { IntegrityError } from './stream-cipher';

const WRAP_NONCE = 12;
const WRAP_TAG = 16;
const DEK_LENGTH = 32;

/**
 * Envelope encryption key management.
 *
 * - Each blob gets a fresh random 256-bit Data Encryption Key (DEK).
 * - The DEK is wrapped with a Key Encryption Key (KEK) using AES-256-GCM.
 *   The AAD binds the wrapped key to its blob id and KEK version, so a wrapped
 *   key copied onto another blob row fails to unwrap.
 * - KEKs come only from configuration (env / secret file), never from the
 *   database or the storage directory. Several versions can be loaded at once
 *   to support rotation; new blobs always use the active version.
 */
@Injectable()
export class KeyringService {
  constructor(private readonly config: AppConfig) {}

  get activeVersion(): number {
    return this.config.activeKeyVersion;
  }

  hasVersion(version: number): boolean {
    return this.config.encryptionKeys.has(version);
  }

  generateDek(): Buffer {
    return randomBytes(DEK_LENGTH);
  }

  wrapDek(dek: Buffer, blobId: string, version = this.activeVersion): { kekVersion: number; wrapped: Buffer } {
    const kek = this.kek(version);
    const nonce = randomBytes(WRAP_NONCE);
    const cipher = createCipheriv('aes-256-gcm', kek, nonce, { authTagLength: WRAP_TAG });
    cipher.setAAD(this.aad(blobId, version));
    const body = Buffer.concat([cipher.update(dek), cipher.final()]);
    return { kekVersion: version, wrapped: Buffer.concat([nonce, body, cipher.getAuthTag()]) };
  }

  unwrapDek(wrapped: Uint8Array, blobId: string, version: number): Buffer {
    const buf = Buffer.from(wrapped);
    if (buf.length !== WRAP_NONCE + DEK_LENGTH + WRAP_TAG) {
      throw new IntegrityError('Wrapped key has an invalid length');
    }
    const kek = this.kek(version);
    const decipher = createDecipheriv('aes-256-gcm', kek, buf.subarray(0, WRAP_NONCE), {
      authTagLength: WRAP_TAG,
    });
    decipher.setAAD(this.aad(blobId, version));
    decipher.setAuthTag(buf.subarray(buf.length - WRAP_TAG));
    try {
      return Buffer.concat([decipher.update(buf.subarray(WRAP_NONCE, buf.length - WRAP_TAG)), decipher.final()]);
    } catch {
      throw new IntegrityError('Wrapped data key failed authentication');
    }
  }

  /** Re-wraps a DEK under the active KEK (key rotation). */
  rewrap(wrapped: Uint8Array, blobId: string, fromVersion: number): { kekVersion: number; wrapped: Buffer } {
    const dek = this.unwrapDek(wrapped, blobId, fromVersion);
    try {
      return this.wrapDek(dek, blobId, this.activeVersion);
    } finally {
      dek.fill(0);
    }
  }

  private kek(version: number): Buffer {
    const key = this.config.encryptionKeys.get(version);
    if (!key) {
      throw new IntegrityError(`Key encryption key version ${version} is not configured`);
    }
    return key;
  }

  private aad(blobId: string, version: number): Buffer {
    return Buffer.from(`fflinks:dek:v1:${blobId}:${version}`, 'utf8');
  }
}
