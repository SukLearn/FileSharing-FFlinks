import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:net';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { AppConfig, loadConfig } from '../config/app-config';
import { ScannerService } from './scanner.service';

/** Minimal fake clamd speaking the INSTREAM protocol. */
function fakeClamd(verdict: (data: Buffer) => string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      let buf = Buffer.alloc(0);
      const received: Buffer[] = [];
      let headerDone = false;
      socket.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (!headerDone) {
          const nul = buf.indexOf(0);
          if (nul === -1) return;
          expect(buf.subarray(0, nul).toString()).toBe('zINSTREAM');
          buf = buf.subarray(nul + 1);
          headerDone = true;
        }
        while (buf.length >= 4) {
          const len = buf.readUInt32BE(0);
          if (len === 0) {
            socket.end(`stream: ${verdict(Buffer.concat(received))}\0`);
            return;
          }
          if (buf.length < 4 + len) return;
          received.push(buf.subarray(4, 4 + len));
          buf = buf.subarray(4 + len);
        }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

function scanner(port: number): ScannerService {
  const config = new AppConfig(
    loadConfig({
      DATABASE_URL: 'postgresql://x@localhost/x',
      ENCRYPTION_KEYS: `1:${randomBytes(32).toString('base64')}`,
      APP_SECRET: randomBytes(32).toString('base64'),
      CLAMAV_ENABLED: 'true',
      CLAMAV_HOST: '127.0.0.1',
      CLAMAV_PORT: String(port),
      CLAMAV_TIMEOUT_MS: '5000',
    }),
  );
  return new ScannerService({} as never, config, {} as never, {} as never);
}

describe('ScannerService (clamd INSTREAM)', () => {
  it('streams the whole content and reports clean files', async () => {
    const content = randomBytes(300_000);
    let seen: Buffer = Buffer.alloc(0);
    const { server, port } = await fakeClamd((data) => {
      seen = data;
      return 'OK';
    });
    try {
      const verdict = await scanner(port).scanStream(Readable.from([content.subarray(0, 100_000), content.subarray(100_000)]));
      expect(verdict).toEqual({ clean: true, signature: null });
      expect(seen.equals(content)).toBe(true);
    } finally {
      server.close();
    }
  });

  it('reports infected files with their signature', async () => {
    const { server, port } = await fakeClamd(() => 'Eicar-Test-Signature FOUND');
    try {
      const verdict = await scanner(port).scanStream(Readable.from([Buffer.from('X5O!P%@AP')]));
      expect(verdict).toEqual({ clean: false, signature: 'Eicar-Test-Signature' });
    } finally {
      server.close();
    }
  });

  it('fails closed on scanner errors', async () => {
    const { server, port } = await fakeClamd(() => 'INSTREAM size limit exceeded. ERROR');
    try {
      await expect(scanner(port).scanStream(Readable.from([Buffer.from('data')]))).rejects.toThrow(/clamd error/);
    } finally {
      server.close();
    }
    await expect(scanner(1).scanStream(Readable.from([Buffer.from('data')]))).rejects.toThrow();
  });
});
