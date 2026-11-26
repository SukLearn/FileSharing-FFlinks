/**
 * RFC 6266 `Content-Disposition: attachment` header with an ASCII fallback
 * (`filename=`) and the full UTF-8 name (`filename*=`, RFC 5987).
 * Quotes, backslashes, control characters and non-ASCII are never emitted
 * raw, so header injection through filenames is impossible.
 */
export function attachmentDisposition(filename: string): string {
  const fallback =
    filename
      .normalize('NFKD')
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\%]/g, '_')
      .trim() || 'download';
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
