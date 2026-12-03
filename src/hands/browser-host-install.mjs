// Register the Guard browser-control native messaging host
// ("com.helmian.browser") for the current Windows user, so Chrome may launch
// bin/helmian-browser-host.mjs for the Helmian Guard extension.
//
// Per-user only (HKCU), no admin. Writes, under %LOCALAPPDATA%\Helmian\browser-host:
//   com.helmian.browser.json   the host manifest (allowed_origins = Guard's id)
//   helmian-browser-host.cmd   launches node on the host script
// and points HKCU\Software\Google\Chrome\NativeMessagingHosts\com.helmian.browser
// at the manifest. Separate from AutoNudge's com.helmian.spoke registration.

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BROWSER_HOST_NAME = 'com.helmian.browser';
export const CHROME_REG_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${BROWSER_HOST_NAME}`;
export const EDGE_REG_KEY = `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${BROWSER_HOST_NAME}`;

export function isExtensionId(id) {
  return typeof id === 'string' && /^[a-p]{32}$/.test(id);
}

export function buildHostManifest({ hostPath, extensionIds }) {
  const ids = [...new Set((extensionIds || []).map(String))];
  if (!ids.length || !ids.every(isExtensionId)) throw new Error('extension id must be 32 letters a-p (chrome://extensions shows it under Helmian Guard)');
  return {
    name: BROWSER_HOST_NAME,
    description: 'Helmian Hands browser control (Helmian Guard <-> Helmian spoke)',
    path: hostPath,
    type: 'stdio',
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
}

export function buildLauncher({ nodePath, hostScript }) {
  return `@echo off\r\n"${nodePath}" "${hostScript}" %*\r\n`;
}

export function defaultHostDir() {
  const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  return join(base, 'Helmian', 'browser-host');
}

function runReg(args, spawnImpl) {
  return new Promise((done) => {
    const child = spawnImpl('reg.exe', args, { windowsHide: true, shell: false });
    let err = '';
    child.stderr?.on('data', (d) => { err += d; });
    child.on('error', (e) => done({ ok: false, error: e.message }));
    child.on('close', (code) => done(code === 0 ? { ok: true } : { ok: false, error: err.trim() || `reg.exe exited ${code}` }));
  });
}

export async function installBrowserHost({
  extensionIds,
  dir = defaultHostDir(),
  nodePath = process.execPath,
  hostScript = resolve(fileURLToPath(new URL('../../bin/helmian-browser-host.mjs', import.meta.url))),
  edge = false,
  spawnImpl = spawn,
  writeFileImpl = writeFile,
  mkdirImpl = mkdir,
  plat = process.platform,
} = {}) {
  if (plat !== 'win32') throw new Error('the browser host installer is Windows-only');
  await mkdirImpl(dir, { recursive: true });
  const launcher = join(dir, 'helmian-browser-host.cmd');
  const manifestPath = join(dir, `${BROWSER_HOST_NAME}.json`);
  const manifest = buildHostManifest({ hostPath: launcher, extensionIds });
  await writeFileImpl(launcher, buildLauncher({ nodePath, hostScript }));
  await writeFileImpl(manifestPath, JSON.stringify(manifest, null, 2));
  const keys = [CHROME_REG_KEY, ...(edge ? [EDGE_REG_KEY] : [])];
  for (const key of keys) {
    const r = await runReg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], spawnImpl);
    if (!r.ok) throw new Error(`could not register ${key}: ${r.error}`);
  }
  return { manifestPath, launcher, registered: keys, allowedOrigins: manifest.allowed_origins };
}
