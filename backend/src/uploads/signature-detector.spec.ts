import { categoryOfMime, detectFileType, downloadContentType } from './signature-detector';

const bytes = (...b: number[]) => Buffer.from(b);
const text = (s: string) => Buffer.from(s, 'utf8');

function pe(): Buffer {
  const buf = Buffer.alloc(256);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'latin1');
  return buf;
}

describe('detectFileType', () => {
  it.each([
    ['PNG', bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0), 'image/png'],
    ['JPEG', bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10), 'image/jpeg'],
    ['GIF', text('GIF89a......'), 'image/gif'],
    ['PDF', text('%PDF-1.7\n%...'), 'application/pdf'],
    ['GZIP', bytes(0x1f, 0x8b, 8, 0), 'application/gzip'],
    ['7z', bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4), 'application/x-7z-compressed'],
    ['MP4', Buffer.concat([bytes(0, 0, 0, 0x20), text('ftypisom'), Buffer.alloc(8)]), 'video/mp4'],
    ['plain text', text('hello world\nsecond line'), 'text/plain'],
    ['JSON', text('{"a": [1, 2, 3]}'), 'application/json'],
  ])('detects %s', (_name, data, mime) => {
    expect(detectFileType(data).mime).toBe(mime);
  });

  it('detects OOXML (docx) inside ZIP', () => {
    const zip = Buffer.concat([bytes(0x50, 0x4b, 0x03, 0x04), Buffer.alloc(26), text('[Content_Types].xml...word/document.xml')]);
    expect(detectFileType(zip).mime).toContain('wordprocessingml');
  });

  it.each([
    ['Windows PE', pe()],
    ['ELF', Buffer.concat([bytes(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1), Buffer.alloc(32)])],
    ['Mach-O', Buffer.concat([bytes(0xcf, 0xfa, 0xed, 0xfe), Buffer.alloc(32)])],
    ['Java class', Buffer.concat([bytes(0xca, 0xfe, 0xba, 0xbe), Buffer.alloc(8)])],
    ['WebAssembly', Buffer.concat([bytes(0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0)])],
    ['Android DEX', Buffer.concat([text('dex\n035\0'), Buffer.alloc(16)])],
  ])('flags %s as executable', (_name, data) => {
    expect(detectFileType(data).executable).toBe(true);
  });

  it('flags executables regardless of a harmless-looking name (spoofed extension)', () => {
    // The detector never sees the name: content decides.
    expect(detectFileType(pe()).category).toBe('executable');
  });

  it('does not flag text that merely starts with "MZ"', () => {
    expect(detectFileType(text('MZ is the start of this sentence.')).executable).toBe(false);
  });

  it('recognises active content (HTML, SVG) and never echoes it as such for downloads', () => {
    const html = detectFileType(text('<!DOCTYPE html><html><script>alert(1)</script>'));
    const svg = detectFileType(text('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'));
    expect(html.mime).toBe('text/html');
    expect(svg.mime).toBe('image/svg+xml');
    expect(downloadContentType(html.mime)).toBe('application/octet-stream');
    expect(downloadContentType(svg.mime)).toBe('application/octet-stream');
    expect(downloadContentType('image/png')).toBe('image/png');
  });

  it('treats random binary as octet-stream', () => {
    expect(detectFileType(bytes(0x00, 0x01, 0x02, 0xfe, 0x00, 0x99)).mime).toBe('application/octet-stream');
  });

  it('maps categories for listing filters', () => {
    expect(categoryOfMime('image/png')).toBe('image');
    expect(categoryOfMime('application/zip')).toBe('archive');
    expect(categoryOfMime('application/pdf')).toBe('document');
    expect(categoryOfMime('application/octet-stream')).toBe('other');
  });
});
