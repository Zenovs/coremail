// Lokale Test-Server für die E2E-Szenarien: ein minimaler SMTP-Server, der
// alles annimmt und mitschreibt, und ein IMAP-Server (hoodiecrow, im Speicher).
const net = require('node:net');
const os = require('node:os');
const hoodiecrow = require('hoodiecrow-imap');

// Erste nicht-interne IPv4-Adresse — um «nicht localhost» zu prüfen.
function lanAddress() {
  return Object.values(os.networkInterfaces()).flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address || null;
}

// options.starttls: 'refuse' antwortet auf STARTTLS mit 502
function startSmtp({ host = '127.0.0.1', starttls = 'refuse' } = {}) {
  const state = { data: '', auth: '', commands: [] };
  return new Promise((resolve) => {
    const server = net.createServer((sock) => {
      let inData = false;
      let buf = '';
      sock.write('220 test ESMTP\r\n');
      sock.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        let idx;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (inData) {
            if (line === '.') { inData = false; sock.write('250 OK queued\r\n'); } else state.data += line + '\n';
            continue;
          }
          const cmd = line.split(' ')[0].toUpperCase();
          state.commands.push(cmd);
          if (cmd === 'EHLO') sock.write('250-test\r\n250 AUTH PLAIN LOGIN\r\n');
          else if (cmd === 'HELO') sock.write('250 test\r\n');
          else if (cmd === 'STARTTLS' && starttls === 'refuse') sock.write('502 5.5.1 STARTTLS not supported\r\n');
          else if (cmd === 'AUTH') { state.auth += line + '\n'; sock.write('235 OK\r\n'); }
          else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
          else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
          else sock.write('250 OK\r\n');
        }
      });
      sock.on('error', () => {});
    });
    server.listen(0, host, () => resolve({
      server,
      port: server.address().port,
      state,
      // AUTH PLAIN mit Benutzer «u» und diesem Passwort gesehen?
      authUsed: (password) => state.auth.includes(Buffer.from(`\0u\0${password}`).toString('base64')),
      reset() { state.data = ''; state.auth = ''; state.commands.length = 0; },
      close: () => new Promise((r) => server.close(r))
    }));
  });
}

// Rohmail als «binary string» der UTF-8-Bytes — so erwartet hoodiecrow sie.
function rawMail({ subject, id, body = 'Hallo', from = 'Anna Muster <anna@example.org>' }) {
  return Buffer.from(
    `From: ${from}\r\nTo: ich@example.org\r\nSubject: ${subject}\r\nMessage-ID: <${id}@example.org>\r\n` +
    'Date: Tue, 15 Dec 2026 10:00:00 +0100\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\n\r\n' +
    `<p>${body}</p>\r\n`, 'utf8').toString('binary');
}

function startImap({ host = '127.0.0.1', plugins, storage }) {
  const traffic = [];
  let connections = 0;
  return new Promise((resolve) => {
    const imap = hoodiecrow({ plugins, storage });
    imap.server.on('connection', (sock) => {
      connections++;
      sock.on('data', (c) => traffic.push(c.toString('latin1')));
    });
    imap.listen(0, host, () => resolve({
      port: imap.server.address().port,
      traffic,
      connections: () => connections,
      close: () => new Promise((r) => imap.close(r))
    }));
  });
}

module.exports = { lanAddress, startSmtp, startImap, rawMail };
