#!/usr/bin/env node
// Chrome Native Messaging host "com.helmian.browser" for Helmian Guard browser
// control. Chrome starts this process when Guard (browser control turned on)
// calls connectNative('com.helmian.browser'); it relays between Chrome
// (stdin/stdout, 4-byte little-endian length + JSON) and the Helmian hands
// spoke's local pipe (src/hands/browser-bridge.mjs). No TCP, no ports.
//
// Only helmian:browser-* messages are relayed in either direction.
// Register it once per user:  node bin/hands-spoke.mjs browser-host install --extension-id <id>

import { pathToFileURL } from 'node:url';
import { connectToSpoke } from '../src/hands/browser-bridge.mjs';

const MAX_FROM_CHROME = 64 * 1024 * 1024;

export function encodeNativeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function nativeMessageDecoder(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len > MAX_FROM_CHROME) throw new Error('native message too large');
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len).toString('utf8');
      buf = buf.subarray(4 + len);
      try { onMessage(JSON.parse(body)); } catch { /* ignore a malformed frame */ }
    }
  };
}

export const isBrowserMessage = (m) => Boolean(m && typeof m === 'object' && typeof m.type === 'string' && m.type.startsWith('helmian:browser-'));

export async function runBrowserHost({ input = process.stdin, output = process.stdout, connect = connectToSpoke, onExit = (code) => process.exit(code) } = {}) {
  const spoke = await connect();
  spoke.onMessage((msg) => { if (isBrowserMessage(msg)) output.write(encodeNativeMessage(msg)); });
  input.on('data', nativeMessageDecoder((msg) => { if (isBrowserMessage(msg)) spoke.send(msg); }));
  input.on('end', () => { try { spoke.sock.end(); } catch {} onExit(0); });
  spoke.sock.on('close', () => onExit(0));
  return spoke;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  runBrowserHost().catch((err) => {
    process.stderr.write(`helmian browser host: ${err.message}\n`);
    process.exit(1);
  });
}
