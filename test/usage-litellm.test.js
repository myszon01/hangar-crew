// crew-usage-litellm's usage-provider/1 extension, against a mock LiteLLM proxy on 127.0.0.1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVICE, checkProxyUrl, configPath, findKey, keychainCommand, keychainKey, report, toAnswer } from '../packs/crew-usage-litellm/usage/litellm.mjs';

const script = fileURLToPath(new URL('../packs/crew-usage-litellm/usage/litellm.mjs', import.meta.url));
const KEY = 'sk-test-virtual-key-not-a-secret';
const HOSTILE = `https://p.example/'";$(touch pwned)\`x\` & echo`;

/** A mock proxy: `routes` by path; records each request's path and whether it carried the key. */
async function mockProxy(routes) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url, auth: req.headers.authorization });
    const route = routes[req.url ?? ''] ?? ((r) => r.writeHead(404).end());
    route(res, req);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise((r) => server.close(r)) };
}

const json = (body, status = 200) => (res) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
const noKeychain = async () => undefined;
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString();

test('proxy URLs: https, or http to loopback only; no credentials, query or fragment', () => {
  for (const ok of ['https://litellm.example.com', 'https://litellm.example.com/', 'https://x.example/litellm/', 'http://localhost:4000', 'http://127.0.0.1:4000', 'http://127.1.2.3', 'http://[::1]:4000']) {
    assert.ok(checkProxyUrl(ok).ok, ok);
  }
  assert.equal(checkProxyUrl('https://x.example/litellm/').base, 'https://x.example/litellm');
  for (const bad of ['http://litellm.example.com', 'http://10.0.0.5:4000', 'http://localhost.evil.example', 'http://127.0.0.1.evil.example', 'https://user:pass@x.example', 'https://key@x.example', 'https://x.example/?k=1', 'https://x.example/#a', 'file:///etc/passwd', 'ftp://x.example', 'not a url', 'http://[::ffff:7f00:1]']) {
    assert.equal(checkProxyUrl(bad).ok, false, bad);
  }
});

test('the key: the keychain first, then LITELLM_API_KEY; the config file by platform', async () => {
  assert.deepEqual(await findKey('https://p.example', { env: { LITELLM_API_KEY: 'e' }, lookup: async () => 'k' }), { key: 'k', from: 'keychain' });
  assert.deepEqual(await findKey('https://p.example', { env: { LITELLM_API_KEY: 'e' }, lookup: noKeychain }), { key: 'e', from: 'LITELLM_API_KEY' });
  assert.match((await findKey('https://p.example', { env: {}, lookup: noKeychain })).error, /no key: .*service crew-usage-litellm, account https:\/\/p\.example/);
  assert.equal(configPath({ XDG_CONFIG_HOME: '/x' }, 'linux'), path.join('/x', SERVICE, 'config.json'));
  assert.equal(configPath({ HOME: '/h' }, 'darwin'), path.join('/h', '.config', SERVICE, 'config.json'));
  assert.equal(configPath({ APPDATA: 'C:\\A' }, 'win32'), path.join('C:\\A', SERVICE, 'config.json'));
});

test('keychain lookups: argument arrays, and on Windows the account only in the environment', () => {
  assert.deepEqual(keychainCommand('darwin', HOSTILE), { file: '/usr/bin/security', args: ['find-generic-password', '-s', SERVICE, '-a', HOSTILE, '-w'] });
  assert.deepEqual(keychainCommand('linux', HOSTILE), { file: 'secret-tool', args: ['lookup', 'service', SERVICE, 'account', HOSTILE] });
  const win = keychainCommand('win32', HOSTILE, { SystemRoot: 'C:\\Windows' });
  assert.equal(win.file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(win.env, { CREW_USAGE_LITELLM_ACCOUNT: HOSTILE });
  assert.ok(win.args.every((a) => !a.includes('p.example')), 'the account is never in the command text');
  assert.match(win.args.at(-1), /\$env:CREW_USAGE_LITELLM_ACCOUNT/);
});

test('a real lookup gets the account as one argument, however it is written', { skip: process.platform !== 'linux' }, async () => {
  // A stand-in secret-tool on PATH that records its arguments and answers with a key.
  const dir = mkdtempSync(path.join(tmpdir(), 'crew-litellm-keychain-'));
  try {
    const record = path.join(dir, 'args.json');
    writeFileSync(path.join(dir, 'secret-tool'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('k-from-keychain\\n');\n`);
    chmodSync(path.join(dir, 'secret-tool'), 0o755);
    const key = await keychainKey(HOSTILE, { platform: 'linux', env: { PATH: dir } });
    assert.equal(key, 'k-from-keychain');
    assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), ['lookup', 'service', SERVICE, 'account', HOSTILE]);
    assert.equal(existsSync(path.join(process.cwd(), 'pwned')), false);
    assert.equal(await keychainKey('https://p.example', { platform: 'linux', env: { PATH: path.join(dir, 'none') } }), undefined, 'no keychain tool: no key');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows PowerShell never runs an account as code', { skip: process.platform !== 'win32' }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crew-litellm-ps-'));
  try {
    const marker = path.join(dir, 'pwned');
    for (const account of [`'; New-Item -ItemType File -Path '${marker}'; '`, `$(New-Item -ItemType File -Path '${marker}')`, `"; New-Item -ItemType File -Path "${marker}"; "`]) {
      assert.equal(await keychainKey(account, { platform: 'win32', env: process.env }), undefined);
    }
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/key/info becomes one account: spend, budget and its reset, rate limits; never the key', async () => {
  const proxy = await mockProxy({ '/key/info': json({ key: 'hashed', info: { key_alias: 'te\u200bam-a\u202e\ufeff', key_name: 'sk-...wxyz', spend: 45.5, max_budget: 50, budget_reset_at: inHours(24), rpm_limit: 60, tpm_limit: 100000, models: [] } }) });
  try {
    const answer = await report({ env: { LITELLM_PROXY_URL: proxy.url, LITELLM_API_KEY: KEY }, lookup: noKeychain });
    assert.equal(answer.protocol, 'usage-provider/1');
    assert.equal(answer.accounts.length, 1);
    const [a] = answer.accounts;
    assert.equal(a.label, 'te am-a', 'control, format and bidi characters stripped');
    assert.equal(a.spend.usd, 45.5);
    assert.equal(a.spend.budgetUsd, 50);
    assert.ok(a.spend.resetsAt > Date.now() / 1000 + 23 * 3600);
    assert.deepEqual(a.limits, { rpm: 60, tpm: 100000 });
    assert.match(answer.note, /Key from LITELLM_API_KEY, which is less safe than the keychain/);
    assert.equal(JSON.stringify(answer).includes(KEY), false);
    assert.equal(JSON.stringify(answer).includes('wxyz'), false, 'not even the masked key');
    assert.deepEqual(proxy.seen, [{ path: '/key/info', auth: `Bearer ${KEY}` }]);
  } finally {
    await proxy.close();
  }
  const bare = toAnswer({ info: { spend: 3, max_budget: null, budget_reset_at: null } }, { base: 'https://p.example', keyFrom: 'keychain' });
  assert.deepEqual(bare.accounts, [{ id: 'key', label: 'virtual key', spend: { usd: 3 } }]);
  assert.equal(bare.note, 'Proxy p.example, key from the keychain.');
});

test('a redirect is never followed, so the key goes nowhere else', async () => {
  const elsewhere = await mockProxy({ '/key/info': json({ info: { spend: 1 } }) });
  const proxy = await mockProxy({ '/key/info': (res) => res.writeHead(302, { Location: `${elsewhere.url}/key/info` }).end() });
  try {
    const answer = await report({ env: { LITELLM_PROXY_URL: proxy.url, LITELLM_API_KEY: KEY }, lookup: noKeychain });
    assert.match(answer.error, /redirect, which this extension never follows/);
    assert.equal(elsewhere.seen.length, 0);
  } finally {
    await proxy.close();
    await elsewhere.close();
  }
});

test('what goes wrong is said, without the key', async () => {
  const proxy = await mockProxy({
    '/refused/key/info': json({ error: `bad key ${KEY}` }, 401),
    '/broken/key/info': (res) => res.writeHead(200).end('<html>'),
    '/other/key/info': json({ data: [] }),
    '/huge/key/info': (res) => res.writeHead(200).end('"'.padEnd(400 * 1024, 'x')),
  });
  try {
    const run = (url, env = {}) => report({ env: { LITELLM_PROXY_URL: url, LITELLM_API_KEY: KEY, ...env }, lookup: noKeychain });
    assert.match((await run(`${proxy.url}/refused`)).error, /refused the key \(HTTP 401\)/);
    assert.match((await run(`${proxy.url}/broken`)).error, /isn't JSON/);
    assert.match((await run(`${proxy.url}/other`)).error, /isn't \/key\/info's/);
    assert.match((await run(`${proxy.url}/huge`)).error, /too big/);
    assert.match((await run('http://127.0.0.1:1')).error, /couldn't reach the proxy/);
    assert.match((await run('http://litellm.example.com')).error, /must be https.*\(from LITELLM_PROXY_URL\)/);
    assert.match((await run('https://u:p@litellm.example.com')).error, /user name or password/);
    for (const r of [await run(`${proxy.url}/refused`), await run('https://u:p@litellm.example.com')]) assert.equal(JSON.stringify(r).includes(KEY), false);
    assert.match((await report({ env: { XDG_CONFIG_HOME: path.join(tmpdir(), 'crew-none') }, platform: 'linux', lookup: noKeychain })).error, /no proxy set: put \{"proxyUrl"/);
  } finally {
    await proxy.close();
  }
});

test('as Hangar runs it: the version line on stdin, the config file, one JSON answer on stdout, nothing on stderr', async () => {
  const proxy = await mockProxy({ '/key/info': json({ info: { key_alias: 'mine', spend: 12.5, max_budget: 50, budget_reset_at: inHours(2) } }) });
  const config = mkdtempSync(path.join(tmpdir(), 'crew-litellm-config-'));
  try {
    mkdirSync(path.join(config, SERVICE));
    writeFileSync(path.join(config, SERVICE, 'config.json'), JSON.stringify({ proxyUrl: proxy.url }));
    const env = { PATH: process.env.PATH, HOME: config, XDG_CONFIG_HOME: config, APPDATA: config, SystemRoot: process.env.SystemRoot, LITELLM_API_KEY: KEY };
    const run = (input) => new Promise((resolve) => {
      const child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end(input);
    });
    const ok = await run('usage-provider/1\n');
    assert.equal(ok.code, 0);
    assert.equal(ok.stderr, '');
    const answer = JSON.parse(ok.stdout);
    assert.equal(answer.accounts[0].label, 'mine');
    assert.equal(answer.accounts[0].spend.usd, 12.5);
    assert.equal(ok.stdout.includes(KEY), false);
    const other = JSON.parse((await run('usage-provider/2\n')).stdout);
    assert.match(other.error, /asked for usage-provider\/2/);
  } finally {
    await proxy.close();
    rmSync(config, { recursive: true, force: true });
  }
});

test('the pack: only its usage provider, declared as Hangar reads it', () => {
  const bundle = JSON.parse(readFileSync(new URL('../packs/crew-usage-litellm/bundle.json', import.meta.url), 'utf8'));
  assert.ok(bundle.keywords.includes('hangar-pack'));
  assert.deepEqual(bundle.hangar.requires, []);
  assert.deepEqual(bundle.hangar.usageProviders, [{ id: 'litellm', label: 'LiteLLM', command: ['usage/litellm.mjs'], intervalSeconds: 300, env: ['LITELLM_PROXY_URL', 'LITELLM_API_KEY'] }]);
  for (const d of ['agents', 'commands', 'skills', 'hooks']) assert.equal(existsSync(new URL(`../packs/crew-usage-litellm/${d}`, import.meta.url)), false, d);
});
