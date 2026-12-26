import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

/** Two fake listeners share a loopback port in sequence. The health connection remains open during the handoff. */
export async function switchingPeer(t: TestContext) {
  const replacement = spawn(process.execPath, ['--eval', `
    const http = require('node:http');
    process.once('message', (port) => {
      const server = http.createServer((request, response) => {
        process.send({ path: request.url, authorized: request.headers.authorization !== undefined });
        response.writeHead(401).end();
      });
      server.on('error', (error) => process.send({ error: error.code }));
      server.listen(port, '127.0.0.1', () => process.send({ listening: true }));
    });
  `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { replacement.kill(); });
  const requests: { path: string; authorized: boolean }[] = [];
  replacement.on('message', (event) => {
    const record = event as Partial<(typeof requests)[number]>;
    if (typeof record.path === 'string') requests.push({ path: record.path, authorized: record.authorized === true });
  });
  const switched = Promise.withResolvers<void>();
  const healthy: boolean[] = [];
  const server = createServer((request, response) => {
    healthy.push(request.headers.authorization !== undefined);
    server.close();
    const ready = once(replacement, 'message');
    replacement.send(port);
    void ready.then(([event]) => {
      if (!event.listening) {
        switched.reject(new Error('Fake listener did not bind: ' + String(event.error)));
        response.writeHead(500).end();
        return;
      }
      switched.resolve();
      response.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ status: 'ok', identity: 'Switching fixture', apiVersion: 7 }));
    });
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { port, requests, healthy, switched: switched.promise };
}
