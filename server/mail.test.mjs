// Self-check of mail.js against a fake SMTP server on this computer; never talks to a real one.
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { inspect } from 'node:util';
import { MailError, checkMail, mailConfigured, sendMail } from './mail.js';
import { certificate, fake } from './fake-smtp.mjs';

const USER = 'robot@example.test', PASS = 'abcdefghijklmnop';
const PLAIN = Buffer.from(`\0${USER}\0${PASS}`).toString('base64');

const logged = [];
for (const k of ['log', 'info', 'warn', 'error', 'debug']) { const f = console[k]; console[k] = (...a) => { logged.push(inspect(a)); f(...a); }; }
const secrets = [USER, PASS, 'abcd efgh', PLAIN, ...[USER, PASS].map((s) => Buffer.from(s).toString('base64'))];
const clean = (s) => { for (const x of secrets) assert.ok(!s.includes(x), 'a secret got out'); };
const fails = async (promise, code, detail) => {
  const e = await promise.then(() => assert.fail(`expected ${code}`), (e) => e);
  assert.ok(e instanceof MailError, inspect(e));
  assert.equal(e.code, code, e.message);
  if (detail) assert.match(e.message, detail);
  clean(inspect(e, { showHidden: true, depth: 9 }) + e.stack);
};
const mail = { to: 'vasya+1@mail.example.test', subject: 'Код', text: '123456' };

// Set up only with both variables.
delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
assert.equal(mailConfigured(), false);
process.env.SMTP_USER = USER;
assert.equal(mailConfigured(), false);
process.env.SMTP_PASS = ' ';
assert.equal(mailConfigured(), false);
{ const s = await fake(); await fails(sendMail(mail, s.at), 'auth'); assert.equal(s.sni, null, 'no connection without a password'); s.stop(); }
process.env.SMTP_PASS = 'abcd efgh ijkl mnop\n';
assert.equal(mailConfigured(), true);

// A mail in Russian, long enough to fold, arrives whole.
{
  const s = await fake();
  const subject = 'Vtubster: код для подтверждения адреса электронной почты 🎭 и ещё немного слов';
  const text = 'Здравствуйте!\nВаш код: 123456\r\n.\r\nЕсли вы его не просили, ничего не делайте. '.repeat(5);
  await sendMail({ to: mail.to, subject, text }, s.at);
  await s.closed;
  assert.equal(s.sni, 'localhost');
  assert.deepEqual(s.lines, ['EHLO [127.0.0.1]', `AUTH PLAIN ${PLAIN}`, `MAIL FROM:<${USER}>`, `RCPT TO:<${mail.to}>`, 'DATA', 'QUIT']);
  assert.match(s.mail, /^[\x20-\x7e\r\n]+$/);
  assert.ok(!/[^\r]\n|\r[^\n]/.test(s.mail));
  for (const l of s.mail.split('\r\n')) assert.ok(l.length <= 76, l);
  const cut = s.mail.indexOf('\r\n\r\n');
  const head = Object.fromEntries(s.mail.slice(0, cut).replace(/\r\n /g, ' ').split('\r\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 2)]));
  assert.deepEqual(Object.keys(head), ['From', 'To', 'Subject', 'Date', 'Message-ID', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding']);
  assert.deepEqual([head.From, head.To], [USER, mail.to]);
  const words = head.Subject.split(' ').map((w) => Buffer.from(/^=\?UTF-8\?B\?([\w+/=]+)\?=$/.exec(w)[1], 'base64').toString());
  assert.equal(words.join(''), subject);
  assert.ok(!words.some((w) => w.includes('\ufffd')), 'no letter cut in two');
  assert.match(head.Date, /^\w{3}, \d\d \w{3} \d{4} \d\d:\d\d:\d\d \+0000$/);
  assert.ok(Math.abs(Date.parse(head.Date) - Date.now()) < 10_000);
  assert.match(head['Message-ID'], /^<[\w-]+@example\.test>$/);
  assert.equal(Buffer.from(s.mail.slice(cut + 4), 'base64').toString(), text.replace(/\r?\n/g, '\r\n'));
  s.stop();
}

// The check signs in and sends nothing.
{ const s = await fake(); await checkMail(s.at); await s.closed; assert.deepEqual(s.lines.map((l) => l.split(' ')[0]), ['EHLO', 'AUTH', 'QUIT']); s.stop(); }

// Nothing can be slipped in, and nobody is called for it.
{
  const s = await fake();
  for (const to of ['', undefined, ['a@b.ru'], 'a', 'a@b', 'a@b.ru\r\nRCPT TO:<c@d.ru>', 'a@b.ru\n', 'a@b.ru\r', 'a@b.ru,c@d.ru', 'a@b.ru c@d.ru', '<a@b.ru>', 'a>@b.ru', '"a b"@c.ru', '.a@b.ru', 'a..b@c.ru',
    'a@-b.ru', 'a@b..ru', 'a@@b.ru', 'вася@b.ru', 'a@[127.0.0.1]', 'a\0@b.ru', `${'a'.repeat(65)}@b.ru`, `a@${'b.'.repeat(130)}ru`]) await fails(sendMail({ ...mail, to }, s.at), 'recipient');
  for (const subject of ['', undefined, 'a\r\nBcc: c@d.ru', 'a\nb', 'a\rb', 'a\0']) await fails(sendMail({ ...mail, subject }, s.at), 'other');
  await fails(sendMail({ ...mail, text: undefined }, s.at), 'other');
  assert.equal(s.sni, null);
  for (const to of ["o'neil@b.ru", 'A.b_c-d@sub.b-c.xn--p1ai']) await sendMail({ ...mail, to }, s.at);
  s.stop();
}

// Refusals. The fake server repeats the login and the password: they must not come through.
const echo = `${USER} ${PASS} ${PLAIN}`;
for (const [step, answer, code, detail] of [
  ['AUTH', `535-5.7.8 Username and Password not accepted. ${echo}\r\n535 5.7.8 ${echo}`, 'auth', /AUTH: 535 5\.7\.8$/],
  ['AUTH', '534 5.7.9 Application-specific password required', 'auth'],
  ['AUTH', '454 4.7.0 Too many login attempts', 'limit'],
  ['AUTH', '334 ', 'other'],
  ['MAIL', `550 5.4.5 Daily user sending limit exceeded ${echo}`, 'limit'],
  ['RCPT', `550-5.1.1 The email account does not exist ${echo}\r\n550 5.1.1 bye`, 'recipient', /RCPT: 550 5\.1\.1$/],
  ['RCPT', '550 5.4.5 Daily user sending limit exceeded', 'limit'],
  ['RCPT', '550 5.7.28 Unusual rate of unsolicited mail', 'limit'],
  ['RCPT', '451 4.3.0 Try later', 'other'],
  ['DATA', '550 5.4.5 Daily user sending limit exceeded', 'limit'],
  ['DATA', '250 OK', 'other'],
  ['text', '550 5.7.1 Looks like spam', 'other'],
  ['text', '421 4.7.28 Unusual rate', 'limit'],
  ['connect', '554 No', 'other'],
]) {
  const s = await fake({ [step]: answer });
  await fails(sendMail(mail, s.at), code, detail);
  await s.closed;
  s.stop();
}
{ const s = await fake({ AUTH: '535 5.7.8 no' }); await fails(checkMail(s.at), 'auth'); await s.closed; s.stop(); }

// Silence, an answer that never ends, a cut connection: at any step the call ends and the socket is closed.
const drip = (s) => { const t = setInterval(() => s.write('250-x\r\n'), 20); s.on('close', () => clearInterval(t)); };
for (const step of ['connect', 'EHLO', 'AUTH', 'MAIL', 'RCPT', 'DATA', 'text']) {
  for (const [how, detail] of [[null, /timeout/], [drip, /timeout/], [(s) => s.end(), /closed|: E/], [(s) => s.destroy(), /closed|: E/]]) {
    const s = await fake({ [step]: how });
    await fails(sendMail(mail, { ...s.at, timeout: 200 }), 'blocked', detail);
    await s.closed;
    s.stop();
  }
}
// A flood is cut off at once instead of filling the memory until the time is up.
for (const chunk of ['x'.repeat(16_000), '250-x\r\n'.repeat(2000)]) {
  const s = await fake({ EHLO: (s) => { const pour = () => { while (!s.destroyed && s.write(chunk)); }; s.on('drain', pour); pour(); } });
  await fails(sendMail(mail, s.at), 'other', /EHLO: reply too long/);
  await s.closed;
  s.stop();
}
// An accepted mail is a success whatever happens to the goodbye.
for (const how of [null, (s) => s.destroy()]) { const s = await fake({ QUIT: how }); await sendMail(mail, s.at); await s.closed; s.stop(); }

// The port swallows everything, or is shut.
{
  const conns = [];
  const mute = net.createServer((s) => { s.on('error', () => {}); s.resume(); conns.push(new Promise((r) => s.on('close', r))); }).listen(0, 'localhost');
  await once(mute, 'listening');
  const at = { host: 'localhost', port: mute.address().port, timeout: 200 };
  await fails(checkMail(at), 'blocked', /connect: timeout/);
  await Promise.all(conns);
  mute.close();
  await once(mute, 'close');
  await fails(checkMail({ ...at, timeout: 5000 }), 'blocked', /ECONNREFUSED/);
}

// Someone else's certificate: the password is not given away, even with checks switched off by the environment.
{
  const warn = process.emitWarning; process.emitWarning = () => {};
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const s = await fake();
  await fails(checkMail({ ...s.at, ca: undefined }), 'other', /SELF_SIGNED/);
  const other = await fake({}, certificate('other.test'));
  await fails(checkMail(other.at), 'other', /ALTNAME/);
  assert.deepEqual([...s.lines, ...other.lines], []);
  s.stop(); other.stop();
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED; process.emitWarning = warn;
}

assert.deepEqual(logged, [], 'mail.js logs nothing');
console.log('mail ok');
