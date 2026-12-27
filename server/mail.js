// Short plain-text mails through Gmail: one TLS connection per mail, closed whatever happens.
import crypto from 'node:crypto';
import tls from 'node:tls';

// `timeout` is for connecting (up to the greeting) and for every answer after it.
// Exported for the tests, which point it at a fake server.
export const GMAIL = { host: 'smtp.gmail.com', port: 465, timeout: 10_000 };
const ADDRESS = /^[\w!#$%&'*+/=?^`{|}~-]+(\.[\w!#$%&'*+/=?^`{|}~-]+)*@([a-z\d]([a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{0,61}[a-z\d]$/i;
const REPLY = /^(?:\d{3}-.*\r?\n)*(\d{3})(?: (\d\.\d+\.\d+)?.*)?\r?\n/;

// code: 'blocked' (no connection, cut off or timed out), 'auth' (login refused or not set up), 'recipient', 'limit' (Google's sending or sign-in limit), 'other'.
// The message holds the step and the numbers of the reply, never its text: a server may repeat what it was sent.
export class MailError extends Error {
  constructor(code, detail) {
    super(`mail ${code}: ${detail}`);
    this.name = 'MailError';
    this.code = code;
  }
}

// Google shows app passwords as "abcd efgh ijkl mnop".
const login = () => ({ user: (process.env.SMTP_USER ?? '').trim(), pass: (process.env.SMTP_PASS ?? '').replace(/\s/g, '') });
export const isAddress = (s) => typeof s === 'string' && s.length <= 254 && s.indexOf('@') <= 64 && ADDRESS.test(s);
const base64 = (s) => Buffer.from(s).toString('base64');

export const mailConfigured = () => { const { user, pass } = login(); return !!(user && pass); };

// Signs in, lets `talk` do the rest and says goodbye.
async function session(server, talk) {
  const { user, pass } = login();
  if (!pass || !isAddress(user)) throw new MailError('auth', 'SMTP_USER must be a full address and SMTP_PASS must be set');
  const { host, port, timeout, ca } = { ...GMAIL, ...server };
  // servername: without it Google answers with a certificate that does not verify.
  // The attempt timeout: Node gives up on an address after a fraction of a second, which looks like a blocked port on a slow line.
  const socket = tls.connect({ host, port, ca, servername: host, rejectUnauthorized: true, autoSelectFamilyAttemptTimeout: Math.ceil(timeout / 3) });
  socket.setEncoding('latin1');
  socket.on('error', () => {}); // reported through `packets`; one after the goodbye concerns nobody
  const packets = socket[Symbol.asyncIterator]();
  let seen = '';
  const ask = async (step, line, want = '2') => {
    const timer = setTimeout(() => socket.destroy(new MailError('blocked', `${step}: timeout`)), timeout);
    try {
      if (line) socket.write(line + '\r\n');
      let m;
      while (!(m = REPLY.exec(seen))) {
        const { value, done } = await packets.next();
        if (done) throw new MailError('blocked', `${step}: connection closed`);
        seen += value;
        if (seen.length > 65_536) throw new MailError('other', `${step}: reply too long`);
      }
      seen = seen.slice(m[0].length);
      const [, status, extended = ''] = m;
      if (status[0] === want) return;
      const code = /^(5\.4\.5|5\.7\.28|4\.7\.\d+)$/.test(extended) ? 'limit'
        : status[0] !== '5' ? 'other' : { AUTH: 'auth', RCPT: 'recipient' }[step] ?? 'other';
      throw new MailError(code, `${step}: ${status} ${extended}`.trim());
    } catch (e) {
      if (e instanceof MailError) throw e;
      // System errors are the network; anything else here is TLS, for example a certificate that does not verify.
      throw new MailError(/^(E[A-Z]+|EAI_AGAIN|ERR_STREAM_\w+)$/.test(e.code) ? 'blocked' : 'other', `${step}: ${e.code}`);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    await ask('connect');
    await ask('EHLO', 'EHLO [127.0.0.1]');
    await ask('AUTH', 'AUTH PLAIN ' + base64(`\0${user}\0${pass}`));
    await talk?.(ask, user);
    socket.end('QUIT\r\n', () => socket.destroy()); // not waited for: the mail is already accepted
  } catch (e) {
    socket.destroy();
    throw e;
  }
}

// Signs in without sending: tells a blocked port ('blocked') from a wrong password ('auth').
// `server` ({ host, port, timeout, ca }) is for the tests only.
export const checkMail = (server) => session(server);

export async function sendMail({ to, subject, text }, server) {
  if (!isAddress(to)) throw new MailError('recipient', 'not an address');
  if (typeof subject !== 'string' || !subject || /[\x00-\x1f\x7f]/.test(subject)) throw new MailError('other', 'bad subject');
  if (typeof text !== 'string') throw new MailError('other', 'bad text');
  await session(server, async (ask, from) => {
    await ask('MAIL', `MAIL FROM:<${from}>`);
    await ask('RCPT', `RCPT TO:<${to}>`);
    await ask('DATA', 'DATA', '3');
    await ask('text', [
      `From: ${from}`,
      `To: ${to}`,
      // RFC 2047: a word is at most 75 characters and never cuts a letter; 9 letters are at most 36 bytes.
      'Subject: ' + subject.match(/.{1,9}/gsu).map((s) => `=?UTF-8?B?${base64(s)}?=`).join('\r\n '),
      `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64(text.replace(/\r?\n/g, '\r\n')).replace(/.{76}(?=.)/g, '$&\r\n'),
      '.',
    ].join('\r\n'));
  });
}
