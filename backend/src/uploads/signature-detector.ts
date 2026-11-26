/**
 * Server-side file type detection from content ("magic bytes").
 *
 * Browser-provided MIME types and extensions are never trusted. The detected
 * type is stored as metadata, decides whether executable content is rejected,
 * and is only echoed in download headers for an allow-list of inert types.
 *
 * Implemented in-house (instead of the ESM-only `file-type` package) to keep
 * the CommonJS backend and its test runner simple; the table covers common
 * formats and, more importantly, every executable format we block.
 */

export type FileCategory = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'text' | 'executable' | 'other';

export interface DetectedType {
  mime: string;
  category: FileCategory;
  executable: boolean;
  description: string;
}

/** Number of leading bytes the detector wants to see. */
export const SNIFF_BYTES = 64 * 1024;

const t = (mime: string, category: FileCategory, description: string, executable = false): DetectedType => ({
  mime,
  category,
  executable,
  description,
});

function startsWith(buf: Buffer, bytes: number[] | string, offset = 0): boolean {
  const sig = typeof bytes === 'string' ? Buffer.from(bytes, 'latin1') : Buffer.from(bytes);
  if (buf.length < offset + sig.length) return false;
  return buf.subarray(offset, offset + sig.length).equals(sig);
}

function ascii(buf: Buffer, start: number, end: number): string {
  return buf.subarray(start, Math.min(end, buf.length)).toString('latin1');
}

export function detectFileType(buf: Buffer): DetectedType {
  // --- Executables ---------------------------------------------------------
  if (startsWith(buf, 'MZ')) {
    if (buf.length >= 0x40) {
      const peOffset = buf.readUInt32LE(0x3c);
      if (peOffset > 0 && peOffset + 4 <= buf.length && startsWith(buf, [0x50, 0x45, 0, 0], peOffset)) {
        return t('application/vnd.microsoft.portable-executable', 'executable', 'Windows PE executable', true);
      }
    }
    if (buf.length >= 0x1c && buf.subarray(0, 0x1c).some((b) => b === 0)) {
      return t('application/x-msdownload', 'executable', 'DOS/Windows executable', true);
    }
  }
  if (startsWith(buf, [0x7f, 0x45, 0x4c, 0x46])) return t('application/x-elf', 'executable', 'ELF executable', true);
  for (const magic of [
    [0xfe, 0xed, 0xfa, 0xce],
    [0xfe, 0xed, 0xfa, 0xcf],
    [0xce, 0xfa, 0xed, 0xfe],
    [0xcf, 0xfa, 0xed, 0xfe],
  ]) {
    if (startsWith(buf, magic)) return t('application/x-mach-binary', 'executable', 'Mach-O executable', true);
  }
  if (startsWith(buf, [0xca, 0xfe, 0xba, 0xbe])) {
    // Java class files and Mach-O universal binaries share this magic.
    return t('application/java-vm', 'executable', 'Java class / Mach-O universal binary', true);
  }
  if (startsWith(buf, 'dex\n')) return t('application/vnd.android.dex', 'executable', 'Android DEX bytecode', true);
  if (startsWith(buf, [0x00, 0x61, 0x73, 0x6d])) return t('application/wasm', 'executable', 'WebAssembly module', true);

  // --- Images --------------------------------------------------------------
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return t('image/png', 'image', 'PNG image');
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return t('image/jpeg', 'image', 'JPEG image');
  if (startsWith(buf, 'GIF87a') || startsWith(buf, 'GIF89a')) return t('image/gif', 'image', 'GIF image');
  if (startsWith(buf, 'RIFF') && startsWith(buf, 'WEBP', 8)) return t('image/webp', 'image', 'WebP image');
  if (startsWith(buf, [0x49, 0x49, 0x2a, 0x00]) || startsWith(buf, [0x4d, 0x4d, 0x00, 0x2a])) {
    return t('image/tiff', 'image', 'TIFF image');
  }
  if (startsWith(buf, '8BPS')) return t('image/vnd.adobe.photoshop', 'image', 'Photoshop document');
  if (startsWith(buf, [0x00, 0x00, 0x01, 0x00]) && buf.length > 6) return t('image/x-icon', 'image', 'Icon');
  if (startsWith(buf, 'BM') && buf.length >= 26 && buf.readUInt32LE(2) > 26 && buf.readUInt16LE(6) === 0) {
    return t('image/bmp', 'image', 'Bitmap image');
  }

  // --- ISO-BMFF (MP4 / MOV / HEIC / AVIF / 3GP) -----------------------------
  if (startsWith(buf, 'ftyp', 4)) {
    const brand = ascii(buf, 8, 12);
    if (/^(heic|heix|hevc|hevx|heim|heis)$/.test(brand)) return t('image/heic', 'image', 'HEIC image');
    if (brand === 'mif1' || brand === 'msf1') return t('image/heif', 'image', 'HEIF image');
    if (brand === 'avif' || brand === 'avis') return t('image/avif', 'image', 'AVIF image');
    if (brand === 'qt  ') return t('video/quicktime', 'video', 'QuickTime video');
    if (brand.startsWith('3g')) return t('video/3gpp', 'video', '3GPP video');
    if (brand === 'M4A ' || brand === 'M4B ') return t('audio/mp4', 'audio', 'MPEG-4 audio');
    return t('video/mp4', 'video', 'MPEG-4 video');
  }

  // --- Audio / video -------------------------------------------------------
  if (startsWith(buf, [0x1a, 0x45, 0xdf, 0xa3])) {
    return ascii(buf, 0, 64).includes('webm')
      ? t('video/webm', 'video', 'WebM video')
      : t('video/x-matroska', 'video', 'Matroska video');
  }
  if (startsWith(buf, 'RIFF') && startsWith(buf, 'AVI ', 8)) return t('video/x-msvideo', 'video', 'AVI video');
  if (startsWith(buf, 'RIFF') && startsWith(buf, 'WAVE', 8)) return t('audio/wav', 'audio', 'WAV audio');
  if (startsWith(buf, 'ID3') || (buf.length > 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0)) {
    return t('audio/mpeg', 'audio', 'MPEG audio');
  }
  if (startsWith(buf, 'OggS')) return t('audio/ogg', 'audio', 'Ogg media');
  if (startsWith(buf, 'fLaC')) return t('audio/flac', 'audio', 'FLAC audio');
  if (startsWith(buf, 'MThd')) return t('audio/midi', 'audio', 'MIDI');
  if (startsWith(buf, [0x00, 0x00, 0x01, 0xba]) || startsWith(buf, [0x00, 0x00, 0x01, 0xb3])) {
    return t('video/mpeg', 'video', 'MPEG video');
  }

  // --- Documents -----------------------------------------------------------
  if (startsWith(buf, '%PDF-')) return t('application/pdf', 'document', 'PDF document');
  if (startsWith(buf, '{\\rtf')) return t('application/rtf', 'document', 'Rich Text document');
  if (startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return t('application/x-ole-storage', 'document', 'Microsoft Office (legacy) / OLE container');
  }
  if (startsWith(buf, 'SQLite format 3\0')) return t('application/vnd.sqlite3', 'other', 'SQLite database');

  // --- ZIP family ----------------------------------------------------------
  if (startsWith(buf, [0x50, 0x4b, 0x03, 0x04]) || startsWith(buf, [0x50, 0x4b, 0x05, 0x06])) {
    return detectZipFlavour(buf);
  }

  // --- Archives ------------------------------------------------------------
  if (startsWith(buf, [0x1f, 0x8b])) return t('application/gzip', 'archive', 'GZIP archive');
  if (startsWith(buf, 'BZh')) return t('application/x-bzip2', 'archive', 'BZIP2 archive');
  if (startsWith(buf, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return t('application/x-xz', 'archive', 'XZ archive');
  if (startsWith(buf, [0x28, 0xb5, 0x2f, 0xfd])) return t('application/zstd', 'archive', 'Zstandard archive');
  if (startsWith(buf, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    return t('application/x-7z-compressed', 'archive', '7-Zip archive');
  }
  if (startsWith(buf, 'Rar!\x1a\x07')) return t('application/vnd.rar', 'archive', 'RAR archive');
  if (startsWith(buf, 'ustar', 257)) return t('application/x-tar', 'archive', 'TAR archive');
  if (startsWith(buf, 'CD001', 0x8001)) return t('application/x-iso9660-image', 'archive', 'ISO 9660 disk image');

  // --- Text-based formats -------------------------------------------------
  return detectText(buf);
}

function detectZipFlavour(buf: Buffer): DetectedType {
  const head = ascii(buf, 0, buf.length);
  if (head.startsWith('PK\x03\x04') && head.includes('mimetypeapplication/epub+zip')) {
    return t('application/epub+zip', 'document', 'EPUB e-book');
  }
  const odf = /mimetypeapplication\/vnd\.oasis\.opendocument\.(text|spreadsheet|presentation)/.exec(head);
  if (odf) return t(`application/vnd.oasis.opendocument.${odf[1]}`, 'document', 'OpenDocument file');
  if (head.includes('AndroidManifest.xml') || head.includes('classes.dex')) {
    return t('application/vnd.android.package-archive', 'executable', 'Android application package', true);
  }
  if (head.includes('META-INF/MANIFEST.MF') && head.includes('.class')) {
    return t('application/java-archive', 'executable', 'Java archive', true);
  }
  if (head.includes('[Content_Types].xml') || head.includes('_rels/.rels')) {
    if (head.includes('word/')) {
      return t('application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'document', 'Word document');
    }
    if (head.includes('xl/')) {
      return t('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'document', 'Excel workbook');
    }
    if (head.includes('ppt/')) {
      return t('application/vnd.openxmlformats-officedocument.presentationml.presentation', 'document', 'PowerPoint deck');
    }
  }
  return t('application/zip', 'archive', 'ZIP archive');
}

function detectText(buf: Buffer): DetectedType {
  if (buf.length === 0) return t('application/octet-stream', 'other', 'Empty');

  let text: string | null = null;
  if (startsWith(buf, [0xff, 0xfe]) || startsWith(buf, [0xfe, 0xff])) {
    const le = buf[0] === 0xff;
    const body = buf.subarray(2, buf.length - ((buf.length - 2) % 2));
    text = le ? body.toString('utf16le') : Buffer.from(body).swap16().toString('utf16le');
  } else if (!buf.includes(0)) {
    // Allow a code point cut at the sniff boundary.
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (let trim = 0; trim <= 3 && text === null; trim++) {
      try {
        text = decoder.decode(buf.subarray(0, buf.length - trim));
      } catch {
        text = null;
      }
    }
  }
  if (text === null) return t('application/octet-stream', 'other', 'Binary data');

  // eslint-disable-next-line no-control-regex
  const controls = (text.match(/[\u0000-\u0008\u000e-\u001f]/g) ?? []).length;
  if (controls > text.length * 0.01) return t('application/octet-stream', 'other', 'Binary data');

  const lead = text.replace(/^﻿/, '').trimStart().slice(0, 1024).toLowerCase();
  if (lead.startsWith('<?xml')) {
    return lead.includes('<svg') || text.slice(0, 4096).toLowerCase().includes('<svg')
      ? t('image/svg+xml', 'image', 'SVG image (active content)')
      : t('application/xml', 'text', 'XML document');
  }
  if (lead.startsWith('<svg')) return t('image/svg+xml', 'image', 'SVG image (active content)');
  if (/^(<!doctype html|<html|<head|<body|<script|<iframe)/.test(lead)) {
    return t('text/html', 'text', 'HTML document (active content)');
  }
  if (lead.startsWith('%!ps')) return t('application/postscript', 'document', 'PostScript document');
  if (lead.startsWith('#!')) return t('text/x-script', 'text', 'Script with interpreter line');
  if (/^[[{]/.test(lead)) {
    try {
      JSON.parse(text);
      return t('application/json', 'text', 'JSON document');
    } catch {
      /* not (complete) JSON */
    }
  }
  return t('text/plain', 'text', 'Plain text');
}

/**
 * Content types that are safe to echo in download responses. Everything else
 * (HTML, SVG, XML, scripts, unknown) is served as application/octet-stream.
 * Downloads are always `Content-Disposition: attachment` regardless.
 */
const INERT_DOWNLOAD_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'image/heif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/flac',
  'audio/mp4',
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-tar',
  'text/plain',
]);

export function downloadContentType(mime: string): string {
  return INERT_DOWNLOAD_TYPES.has(mime) ? mime : 'application/octet-stream';
}

/** Category for listing filters, derived from a stored MIME type. */
export function categoryOfMime(mime: string): FileCategory {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (ARCHIVE_MIMES.includes(mime)) return 'archive';
  if (DOCUMENT_MIMES.includes(mime)) return 'document';
  if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml') return 'text';
  return 'other';
}

export const ARCHIVE_MIMES = [
  'application/zip',
  'application/gzip',
  'application/x-bzip2',
  'application/x-xz',
  'application/zstd',
  'application/x-7z-compressed',
  'application/vnd.rar',
  'application/x-tar',
  'application/x-iso9660-image',
];

export const DOCUMENT_MIMES = [
  'application/pdf',
  'application/rtf',
  'application/x-ole-storage',
  'application/epub+zip',
  'application/postscript',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
];
