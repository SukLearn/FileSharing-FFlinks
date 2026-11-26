import type { PrismaClient } from '../generated/prisma/client';
import { KeyringService } from './keyring.service';

export interface RewrapResult {
  rewrapped: number;
  failed: { blob: string; error: string }[];
  remaining: number;
}

/**
 * Key rotation: re-wraps every data key protected by a non-active KEK with
 * the active KEK. File contents are not touched; only the 60-byte wrapped keys
 * change. Safe to run repeatedly and concurrently with normal traffic
 * (optimistic update on the previous version).
 */
export async function rewrapAll(prisma: PrismaClient, keyring: KeyringService, batchSize = 200): Promise<RewrapResult> {
  const active = keyring.activeVersion;
  const failed: RewrapResult['failed'] = [];
  let rewrapped = 0;
  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.encryptedBlob.findMany({
      where: { kekVersion: { not: active } },
      orderBy: { id: 'asc' },
      take: batchSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;
    for (const blob of batch) {
      try {
        const { kekVersion, wrapped } = keyring.rewrap(blob.wrappedDek, blob.id, blob.kekVersion);
        const res = await prisma.encryptedBlob.updateMany({
          where: { id: blob.id, kekVersion: blob.kekVersion },
          data: { kekVersion, wrappedDek: new Uint8Array(wrapped) },
        });
        rewrapped += res.count;
      } catch (err) {
        failed.push({ blob: blob.id.slice(0, 8), error: (err as Error).message });
      }
    }
    cursor = batch[batch.length - 1].id;
  }
  const remaining = await prisma.encryptedBlob.count({ where: { kekVersion: { not: active } } });
  return { rewrapped, failed, remaining };
}
