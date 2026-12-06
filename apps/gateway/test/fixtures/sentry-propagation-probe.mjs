// Runs in a child process for sentry.test.ts: inits the real Sentry SDK with the options given as
// JSON (argv[2]), makes one node:http request and one fetch to a local echo server, and prints the
// trace headers the echo server saw. Sentry's own ingest is a local fake, so nothing leaves.
import { createServer } from 'node:http';

const options = JSON.parse(process.argv[2]);
const sentryPath = process.argv[3];
const TRACE_HEADERS = ['sentry-trace', 'baggage', 'traceparent'];

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

const ingest = createServer((req, res) => {
  req.resume();
  req.on('end', () => res.end('{}'));
});
const seen = [];
const echo = createServer((req, res) => {
  seen.push(TRACE_HEADERS.filter((name) => req.headers[name] !== undefined));
  res.end('ok');
});
const ingestPort = await listen(ingest);
const echoPort = await listen(echo);

const Sentry = await import(sentryPath);
Sentry.init({ ...options, dsn: `http://publickey@127.0.0.1:${ingestPort}/1` });

const http = await import('node:http');
await new Promise((resolve, reject) => {
  http
    .get(`http://127.0.0.1:${echoPort}/hook/SECRET`, (res) => {
      res.resume();
      res.on('end', resolve);
    })
    .on('error', reject);
});
await (await fetch(`http://127.0.0.1:${echoPort}/hook/SECRET`)).text();

await Sentry.close(1000);
echo.close();
ingest.close();
process.stdout.write(JSON.stringify({ requests: seen.length, headers: seen.flat() }));
