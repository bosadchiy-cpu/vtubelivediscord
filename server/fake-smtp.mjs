// A fake SMTP server on this computer, for the tests.
import crypto from 'node:crypto';
import tls from 'node:tls';
import { once } from 'node:events';

// Node can make keys but not certificates, so the DER is put together here: self-signed, for one name, good for a day.
const der = (tag, ...parts) => {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
export const certificate = (name) => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const ecdsaSha256 = der(0x30, der(0x06, [0x2a, 0x86, 0x48, 0xce, 0x3d, 4, 3, 2]));
  const who = der(0x30, der(0x31, der(0x30, der(0x06, [0x55, 4, 3]), der(0x0c, name)))); // CN=name
  const time = (hours) => der(0x17, new Date(Date.now() + hours * 3600e3).toISOString().slice(2, 19).replace(/[-:T]/g, '') + 'Z');
  const tbs = der(0x30, der(0x02, [1]), ecdsaSha256, who, der(0x30, time(-1), time(24)), who, publicKey.export({ type: 'spki', format: 'der' }));
  const cert = der(0x30, tbs, ecdsaSha256, der(0x03, [0], crypto.sign('sha256', tbs, privateKey)));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64')}\n-----END CERTIFICATE-----\n` };
};

const own = certificate('localhost');

// `say` replaces the answer to a command: text, null for silence, or a function that gets the socket.
export const fake = async (say = {}, pair = own) => {
  const got = { lines: [], mails: [], mail: '', sni: null };
  const answers = {
    connect: '220 fake ESMTP', EHLO: '250-fake at your service\r\n250-SIZE 35882577\r\n250-AUTH LOGIN PLAIN\r\n250 SMTPUTF8', AUTH: '235 2.7.0 Accepted',
    MAIL: '250 2.1.0 OK', RCPT: '250 2.1.5 OK', DATA: '354 Go ahead', text: '250 2.0.0 OK', QUIT: '221 2.0.0 bye', ...say,
  };
  const server = tls.createServer(pair, async (s) => {
    got.sni = s.servername;
    got.closed = new Promise((r) => s.on('close', r)); // not once(): it rejects on 'error'
    s.on('error', () => {});
    const answer = async (step) => {
      const a = answers[step];
      if (typeof a === 'function') return a(s);
      // Seven characters a packet: replies come in pieces.
      for (const piece of (a === null ? '' : a + '\r\n').match(/[^]{1,7}/g) ?? []) { if (s.writable) s.write(piece); await new Promise((r) => setImmediate(r)); }
    };
    answer('connect');
    let buf = '', data = false;
    s.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf(data ? '\r\n.\r\n' : '\r\n')) >= 0;) {
        const part = buf.slice(0, i);
        buf = buf.slice(i + (data ? 5 : 2));
        if (data) { got.mails.push(got.mail = part); data = false; answer('text'); continue; }
        got.lines.push(part);
        const step = part.split(' ')[0];
        data = step === 'DATA';
        answer(step);
      }
    });
  });
  server.on('tlsClientError', () => {});
  server.listen(0, 'localhost');
  await once(server, 'listening');
  got.at = { host: 'localhost', port: server.address().port, ca: pair.cert, timeout: 2000 };
  got.stop = () => server.close();
  return got;
};
