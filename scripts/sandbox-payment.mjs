// Local Node 20+ sandbox smoke test. No production URL or key path overrides.
import { createHash, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

const root = 'https://api-sandbox.starlingbank.com/api/v2/';
const uid = s => {
  if (typeof s !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s))
    throw Error('Expected a UUID');
  return s;
};
const hash = (algorithm, data, encoding) => createHash(algorithm).update(data).digest(encoding);
const base = homedir() + '/.doorly-banking/';
let hidden = false;
const output = new Writable({ write(data, _, done) {
  if (!hidden) process.stdout.write(data);
  done();
}});
const cli = createInterface({ input: process.stdin, output, terminal: true });
try {
  if (!process.stdin.isTTY) throw Error('Use an interactive terminal');
  const key = readFileSync(base + 'sandbox-private.pem');
  const keyId = uid((await cli.question('Sandbox API Key UID (upper box): ')).trim());
  process.stdout.write('Sandbox customer access token (hidden): ');
  hidden = true;
  const token = (await cli.question('')).trim();
  hidden = false;
  console.log();
  if (!/^[A-Za-z0-9_.~-]+$/.test(token)) throw Error('Invalid token format');
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json',
    'User-Agent': 'Doorly-Sandbox/1.0' };
  const options = () => ({ redirect: 'error', signal: AbortSignal.timeout(10000) });
  async function get(path) {
    const response = await fetch(root + path, { ...options(), headers });
    if (!response.ok) throw Error(path + ' HTTP ' + response.status);
    return response.json();
  }
  const accounts = (await get('accounts')).accounts.filter(a =>
    a.accountType === 'PRIMARY' && a.currency === 'GBP');
  if (accounts.length !== 1) throw Error('Expected one primary GBP sandbox account');
  const source = uid(accounts[0].accountUid);
  const category = uid(accounts[0].defaultCategory);
  const recipient = uid((await cli.question('Mickey Mouse payeeAccountUid: ')).trim());
  const matches = (await get('payees')).payees.flatMap(p => p.accounts
    .filter(a => a.payeeAccountUid === recipient)
    .map(a => ({ ...a, name: p.payeeName })));
  if (matches.length !== 1 || matches[0].name !== 'Mickey Mouse' ||
      matches[0].payeeChannelType !== 'BANK_ACCOUNT' || matches[0].countryCode !== 'GB')
    throw Error('Expected one matching UK Mickey Mouse sandbox payee');
  const path = 'payments/local/account/' + source + '/category/' + category;
  // Stable for this single test, even after a timeout or restart.
  const externalIdentifier = hash('sha256', source + recipient + 'DOORLY TEST GBP 100', 'hex').slice(0,32);
  const body = JSON.stringify({ externalIdentifier, destinationPayeeAccountUid: recipient,
    reference: 'DOORLY TEST', amount: { currency: 'GBP', minorUnits: 100 } });
  console.log('SANDBOX ONLY | GBP 1.00 | DOORLY TEST | Mickey Mouse |', recipient);
  if (await cli.question('Type SEND TEST to submit, or press Return to cancel: ') !== 'SEND TEST')
    throw Error('Cancelled');
  const DateHeader = new Date().toISOString();
  const Digest = hash('sha512', body, 'base64');
  const message = '(request-target): put /api/v2/' + path + '\nDate: ' + DateHeader + '\nDigest: ' + Digest;
  const signature = sign('RSA-SHA256', Buffer.from(message), key).toString('base64');
  const Authorization = headers.Authorization + ';Signature keyid="' + keyId +
    '",algorithm="rsa-sha256",headers="(request-target) Date Digest",signature="' + signature + '"';
  console.log('Test identifier', externalIdentifier);
  const response = await fetch(root + path, { ...options(), method: 'PUT', body,
    headers: { ...headers, Authorization, Date: DateHeader, Digest, 'Content-Type': 'application/json' } });
  console.log('Submission HTTP', response.status);
  const result = await response.json().catch(() => ({}));
  if (typeof result.success === 'boolean') console.log('success', result.success);
  if (result.paymentOrderUid) console.log('Sandbox order', uid(result.paymentOrderUid));
  console.log('Check the sandbox feed before any retry. Submission does not establish settlement or live consent.');
} catch (error) {
  console.error('Stopped:', error.message);
  process.exitCode = 1;
} finally {
  cli.close();
}
