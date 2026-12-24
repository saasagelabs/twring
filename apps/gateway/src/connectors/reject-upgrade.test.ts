import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { REJECT_LINGER_MS, rejectUpgrade } from './routes';

const servers: Server[] = [];
const clients: Socket[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done()))),
  );
});

/** A real HTTP server whose upgrades are all refused; resolves each server-side socket's close. */
async function refusingServer(): Promise<{ port: number; closed: Promise<void>[] }> {
  const closed: Promise<void>[] = [];
  const server = createServer();
  server.on('upgrade', (_request, socket: Duplex) => {
    closed.push(new Promise((done) => socket.once('close', () => done())));
    rejectUpgrade(socket, 401, 'Unauthorized', { 'X-Test': 'yes' });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  return { port: (server.address() as AddressInfo).port, closed };
}

const UPGRADE =
  'GET /v1/connectors/socket HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
  'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

function open(
  port: number,
): Promise<{ client: Socket; received: () => string; ended: Promise<void> }> {
  return new Promise((resolve) => {
    let data = '';
    const client = connect(port, '127.0.0.1', () =>
      resolve({ client, received: () => data, ended }),
    );
    const ended = new Promise<void>((done) => client.once('end', () => done()));
    client.setEncoding('utf8');
    client.on('data', (chunk: string) => (data += chunk));
    client.on('error', () => undefined);
    clients.push(client);
  });
}

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms)),
  ]);

describe('rejectUpgrade', () => {
  it('sends the whole response and frees the socket when the client sends more later', async () => {
    const { port, closed } = await refusingServer();
    const { client, received, ended } = await open(port);
    client.write(UPGRADE + 'extra');
    await new Promise((done) => setTimeout(done, 50));
    client.write('more bytes in a later packet');
    await within(ended, REJECT_LINGER_MS + 2_000);
    expect(received()).toMatch(/^HTTP\/1\.1 401 Unauthorized\r\n/);
    expect(received()).toContain('X-Test: yes\r\n');
    expect(received()).toMatch(/Content-Length: 0\r\n\r\n$/);
    await within(closed[0]!, REJECT_LINGER_MS + 2_000);
  });

  it('destroys the socket of a client that never closes its side', async () => {
    const { port, closed } = await refusingServer();
    const client = connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    clients.push(client);
    client.on('error', () => undefined);
    client.resume();
    client.write(UPGRADE);
    await within(
      new Promise<void>((done) => {
        const wait = () => (closed[0] === undefined ? setTimeout(wait, 5) : done());
        wait();
      }),
      2_000,
    );
    await within(closed[0]!, REJECT_LINGER_MS + 2_000);
  });
});
