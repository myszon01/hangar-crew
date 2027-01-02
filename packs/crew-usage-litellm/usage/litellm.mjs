#!/usr/bin/env node
// crew-usage-litellm: a usage-provider/1 extension for Agent Hangar. Hangar runs it (only once you turn it on in
// Account usage) and reads one JSON answer from stdout: your LiteLLM virtual key's spend, budget and rate limits,
// from the proxy's GET /key/info. Read-only: it never changes anything on the proxy.
//
// Where things come from:
//   - the proxy: LITELLM_PROXY_URL, or "proxyUrl" in <config>/crew-usage-litellm/config.json (<config> is
//     $XDG_CONFIG_HOME or ~/.config, %APPDATA% on Windows). https, or http only to this computer; no user:pass@.
//   - the key: your OS keychain, service "crew-usage-litellm", account = the proxy URL (see README.md); or, less
//     safe, LITELLM_API_KEY. Use a virtual key, never the master key.
//
// The key is sent only to the proxy URL, never after a redirect, and never written to stdout, stderr or a file.
// No dependencies; Node >= 24.

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SERVICE = 'crew-usage-litellm';
export const PROTOCOL = 'usage-provider/1';
const FETCH_TIMEOUT_MS = 7000; // Hangar ends a run at 10 s.
const KEYCHAIN_TIMEOUT_MS = 4000;
const MAX_BODY_BYTES = 256 * 1024;

/** The config file: $XDG_CONFIG_HOME or ~/.config (macOS and Linux), %APPDATA% (Windows). */
export function configPath(env = process.env, platform = process.platform) {
  if (platform === 'win32') return path.join(env.APPDATA || path.join(env.USERPROFILE || homedir(), 'AppData', 'Roaming'), SERVICE, 'config.json');
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || homedir(), '.config'), SERVICE, 'config.json');
}

/**
 * The proxy's base URL, checked: https, or http to a loopback address (127.0.0.0/8, ::1, localhost) only; no user
 * name or password, query or fragment. Returns { ok, base } (origin plus path, without a trailing slash) or
 * { ok: false, error }.
 */
export function checkProxyUrl(raw) {
  let url;
  try {
    url = new URL(String(raw).trim());
  } catch {
    return { ok: false, error: 'the proxy URL is not a URL' };
  }
  if (url.username !== '' || url.password !== '') return { ok: false, error: 'the proxy URL carries a user name or password; put the key in the keychain instead' };
  if (url.search !== '' || url.hash !== '') return { ok: false, error: 'the proxy URL has a query or fragment' };
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return { ok: false, error: 'the proxy URL must be https, or http to this computer (localhost, 127.0.0.1, ::1)' };
  return { ok: true, base: `${url.origin}${url.pathname.replace(/\/+$/, '')}` };
}

/** Where the proxy URL comes from: LITELLM_PROXY_URL, else the config file. */
export function proxyUrl(env = process.env, platform = process.platform) {
  if (env.LITELLM_PROXY_URL) return { url: env.LITELLM_PROXY_URL, from: 'LITELLM_PROXY_URL' };
  const file = configPath(env, platform);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { error: `no proxy set: put {"proxyUrl": "https://…"} in ${file}, or set LITELLM_PROXY_URL` };
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    return { error: `${file} is not JSON` };
  }
  if (typeof config?.proxyUrl !== 'string') return { error: `${file} has no "proxyUrl"` };
  return { url: config.proxyUrl, from: file };
}

// Windows PowerShell 5.1 (PasswordVault is a WinRT type, which PowerShell 7 can't load this way). The account
// comes only from the environment, never from the command text, so no quoting can break it.
const WINDOWS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[void][Windows.Security.Credentials.PasswordVault, Windows.Security.Credentials, ContentType = WindowsRuntime]',
  `$c = (New-Object Windows.Security.Credentials.PasswordVault).Retrieve('${SERVICE}', $env:CREW_USAGE_LITELLM_ACCOUNT)`,
  '$c.RetrievePassword()',
  '[Console]::Out.Write($c.Password)',
].join('; ');

/**
 * The keychain lookup for `account` on `platform`: { file, args, env? }, run with an argument array and no shell.
 * `account` is only ever an argument of its own (macOS, Linux) or an environment variable (Windows).
 */
export function keychainCommand(platform, account, env = process.env) {
  if (platform === 'darwin') return { file: '/usr/bin/security', args: ['find-generic-password', '-s', SERVICE, '-a', account, '-w'] };
  if (platform === 'win32') {
    const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    return {
      file: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCRIPT],
      env: { CREW_USAGE_LITELLM_ACCOUNT: account },
    };
  }
  return { file: 'secret-tool', args: ['lookup', 'service', SERVICE, 'account', account] };
}

/** The key from the keychain, or undefined if there is none (or no keychain tool). Never logs it. */
export function keychainKey(account, { platform = process.platform, env = process.env } = {}) {
  const cmd = keychainCommand(platform, account, env);
  return new Promise((resolve) => {
    execFile(cmd.file, cmd.args, { env: { ...env, ...cmd.env }, timeout: KEYCHAIN_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024, shell: false }, (error, stdout) => {
      const key = String(stdout ?? '').trim();
      resolve(error || key === '' ? undefined : key);
    });
  });
}

/** The key: the keychain's, else LITELLM_API_KEY (less safe). { key, from } or { error }. */
export async function findKey(base, { env = process.env, platform = process.platform, lookup = keychainKey } = {}) {
  const fromKeychain = await lookup(base, { platform, env });
  if (fromKeychain !== undefined) return { key: fromKeychain, from: 'keychain' };
  if (env.LITELLM_API_KEY) return { key: env.LITELLM_API_KEY, from: 'LITELLM_API_KEY' };
  return { error: `no key: store a LiteLLM virtual key in your keychain (service ${SERVICE}, account ${base}; see the pack's README), or set LITELLM_API_KEY` };
}

/** Text from the proxy, for a label: one short plain line. */
function plain(value, max) {
  if (typeof value !== 'string') return undefined;
  // Control characters, zero-width and format characters, and bidirectional marks and overrides (Hangar strips them too).
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (text === '') return undefined;
  return [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text;
}

function money(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function rate(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** `/key/info`'s answer as a usage-provider/1 answer (see docs: spend, max_budget, budget_reset_at, rpm/tpm_limit). */
export function toAnswer(body, { base, keyFrom, now = Date.now() }) {
  const info = body && typeof body === 'object' ? body.info : undefined;
  if (!info || typeof info !== 'object') return { protocol: PROTOCOL, error: "the proxy's answer isn't /key/info's" };
  const account = { id: 'key', label: plain(info.key_alias, 60) ?? 'virtual key' };
  const usd = money(info.spend);
  if (usd !== undefined) {
    const spend = { usd };
    const budget = money(info.max_budget);
    if (budget !== undefined && budget > 0) spend.budgetUsd = budget;
    const resets = typeof info.budget_reset_at === 'string' ? Date.parse(info.budget_reset_at) : NaN;
    if (Number.isFinite(resets) && resets > now) spend.resetsAt = Math.floor(resets / 1000);
    account.spend = spend;
  }
  const rpm = rate(info.rpm_limit);
  const tpm = rate(info.tpm_limit);
  if (rpm !== undefined || tpm !== undefined) account.limits = { ...(rpm !== undefined && { rpm }), ...(tpm !== undefined && { tpm }) };
  const host = new URL(base).host;
  const note = keyFrom === 'LITELLM_API_KEY' ? `Proxy ${host}. Key from LITELLM_API_KEY, which is less safe than the keychain.` : `Proxy ${host}, key from the keychain.`;
  return { protocol: PROTOCOL, note, accounts: [account] };
}

async function readCapped(response) {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error('too big');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One report: the answer Hangar reads (an object). Never throws; never includes the key. */
export async function report({ env = process.env, platform = process.platform, lookup = keychainKey, fetchImpl = fetch, now = Date.now } = {}) {
  const where = proxyUrl(env, platform);
  if (where.error !== undefined) return { protocol: PROTOCOL, error: where.error };
  const checked = checkProxyUrl(where.url);
  if (!checked.ok) return { protocol: PROTOCOL, error: `${checked.error} (from ${where.from})` };
  const found = await findKey(checked.base, { env, platform, lookup });
  if (found.error !== undefined) return { protocol: PROTOCOL, error: found.error };
  let response;
  try {
    response = await fetchImpl(`${checked.base}/key/info`, {
      headers: { Authorization: `Bearer ${found.key}`, Accept: 'application/json' },
      // The key goes to this URL only: a redirect is an error, never followed.
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') return { protocol: PROTOCOL, error: `the proxy didn't answer within ${FETCH_TIMEOUT_MS / 1000} s` };
    const code = typeof error?.cause?.code === 'string' ? ` (${error.cause.code})` : '';
    if (/redirect/i.test(String(error?.cause?.message ?? error?.message))) return { protocol: PROTOCOL, error: 'the proxy answered with a redirect, which this extension never follows' };
    return { protocol: PROTOCOL, error: `couldn't reach the proxy${code}` };
  }
  if (response.status >= 300 && response.status < 400) return { protocol: PROTOCOL, error: 'the proxy answered with a redirect, which this extension never follows' };
  if (response.status === 401 || response.status === 403) return { protocol: PROTOCOL, error: `the proxy refused the key (HTTP ${response.status}): check it is a virtual key for this proxy` };
  if (!response.ok) return { protocol: PROTOCOL, error: `the proxy answered HTTP ${response.status}` };
  let body;
  try {
    body = JSON.parse(await readCapped(response));
  } catch {
    return { protocol: PROTOCOL, error: "the proxy's answer isn't JSON, or is too big" };
  }
  return toAnswer(body, { base: checked.base, keyFrom: found.from, now: now() });
}

async function main() {
  // Hangar sends the protocol version on stdin; when run by hand in a terminal there is nothing to read.
  if (!process.stdin.isTTY) {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 1024) break;
    }
    const version = input.split('\n')[0].trim();
    if (version !== '' && version !== PROTOCOL) {
      process.stdout.write(JSON.stringify({ protocol: PROTOCOL, error: `Hangar asked for ${version.slice(0, 40)}, and this extension speaks ${PROTOCOL}` }));
      return;
    }
  }
  process.stdout.write(JSON.stringify(await report()));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
