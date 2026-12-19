// Dismissed destructive-command warnings stay dismissed.
//
// Before this fix, Dismiss on the corner toast only removed the toast element.
// Nothing recorded it, so the next forced re-check (every time a reply
// finishes), a re-render that replaced the code block, a tab refresh or an
// extension reload scanned the same old block and drew the red toast and the
// mask over the code again.

import test from 'node:test';
import assert from 'node:assert/strict';

import { loadContentScripts } from '../test-support/load-content-script.mjs';
import { element, createDocument } from '../test-support/mini-dom.mjs';
import { chrome, fake, installWorker } from '../test-support/fake-chrome.mjs';

await installWorker();

const CONTENT_SCRIPTS = [
  'content/prompt-risk.js',
  'content/sanitize.js',
  'generated/helmion-injection.content.js',
  'content/flags.js',
  'content/extract.js',
  'content/stream-watch.js',
  'content/ui.js',
  'content/nudge.js',
  'content/guard.js',
];

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const codeBlock = (code) => element('pre', {}, [element('code', {}, [code])]);
const panels = (doc) => doc.querySelectorAll('.helmion-guard-panel');
const toasts = (doc) => doc.querySelectorAll('.helmion-guard-toast');

function fakeLocalStorage(seed = {}) {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => { data.set(k, String(v)); },
    removeItem: (k) => { data.delete(k); },
  };
}

async function runExtension(children, storage) {
  fake.reset();
  const doc = createDocument(children);
  const observers = [];
  const windowListeners = new Map();
  const fakeWindow = {
    location: { hostname: 'gemini.google.com' },
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(handler);
    },
  };
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() {}
    fire(records) { this.callback(records); }
  }
  await loadContentScripts(CONTENT_SCRIPTS, {
    document: doc,
    chrome,
    localStorage: storage,
    MutationObserver: FakeMutationObserver,
    window: fakeWindow,
    setInterval() { return 1; },
  });
  return { doc, observers };
}

function pressDismiss(doc) {
  const close = doc.querySelectorAll('.helmion-guard-toast-close')[0];
  assert.ok(close, 'the toast has no Dismiss button');
  close.dispatch('click', {});
}

// The site swaps the block for an identical copy, as chat pages do on re-render.
async function rerender(doc, observers, oldPre, code) {
  const copy = codeBlock(code);
  doc.body.removeChild(oldPre);
  doc.body.appendChild(copy);
  observers[0].fire([{ type: 'childList', target: doc.body, addedNodes: [copy], removedNodes: [oldPre] }]);
  // Long enough for the debounced pass (300 ms), short enough to finish before
  // the idle pass (700 ms): the mini-DOM has no isConnected, so an idle prune
  // would treat every block as gone.
  await wait(450);
  return copy;
}

const OLD = 'Remove-Item -Recurse -Force C:\\build\\out';

test('DISMISS IS REMEMBERED: a re-render does not bring the dismissed red warning back', async () => {
  const storage = fakeLocalStorage();
  const pre = codeBlock(OLD);
  const { doc, observers } = await runExtension([pre], storage);
  await wait(60);
  assert.equal(toasts(doc).length, 1, 'no corner warning was drawn');
  assert.equal(panels(doc).length, 1);

  pressDismiss(doc);
  assert.equal(toasts(doc).length, 0, 'Dismiss did not hide the toast');
  assert.equal(panels(doc).length, 0, 'Dismiss left the red panel over the code');
  assert.ok(!pre.classList.contains('helmion-guard-masked'), 'Dismiss left the code hidden');

  const copy = await rerender(doc, observers, pre, OLD);
  assert.equal(toasts(doc).length, 0, 'the dismissed toast came back after a re-render');
  assert.equal(panels(doc).length, 0, 'the dismissed red panel came back after a re-render');
  assert.ok(!copy.classList.contains('helmion-guard-masked'), 'the dismissed block was hidden again');
});

test('DISMISS SURVIVES A REFRESH OR EXTENSION RELOAD', async () => {
  const storage = fakeLocalStorage();
  const { doc } = await runExtension([codeBlock(OLD)], storage);
  await wait(60);
  pressDismiss(doc);
  assert.ok(storage.data.has('helmion.dismissedDestructiveBlocks'), 'the dismissal was not saved');
  assert.ok(![...storage.data.values()].join('').includes('Remove-Item'), 'the command text was saved');

  // A fresh page load with the same saved dismissals.
  const again = codeBlock(OLD);
  const second = await runExtension([again], storage);
  await wait(60);
  assert.equal(toasts(second.doc).length, 0, 'the dismissed toast came back after a reload');
  assert.equal(panels(second.doc).length, 0, 'the dismissed red panel came back after a reload');
  assert.ok(!again.classList.contains('helmion-guard-masked'), 'the dismissed block was hidden after a reload');
});

test('A DIFFERENT DESTRUCTIVE BLOCK IS STILL WARNED ABOUT AFTER A DISMISSAL', async () => {
  const storage = fakeLocalStorage();
  const pre = codeBlock(OLD);
  const { doc, observers } = await runExtension([pre], storage);
  await wait(60);
  pressDismiss(doc);

  const fresh = codeBlock('rm -rf /srv/data');
  doc.body.appendChild(fresh);
  observers[0].fire([{ type: 'childList', target: doc.body, addedNodes: [fresh], removedNodes: [] }]);
  await wait(450);
  assert.equal(panels(doc).length, 1, 'a new destructive block was not warned about');
  assert.equal(toasts(doc).length, 1, 'a new destructive block raised no corner warning');
  assert.ok(fresh.classList.contains('helmion-guard-masked'), 'a new destructive block was not hidden');
  assert.ok(!pre.classList.contains('helmion-guard-masked'), 'the dismissed block was hidden again');
});

test('WITHOUT A DISMISSAL the warning still comes back on a reload, as before', async () => {
  const storage = fakeLocalStorage();
  const { doc } = await runExtension([codeBlock(OLD)], storage);
  await wait(60);
  assert.equal(toasts(doc).length, 1);
  const second = await runExtension([codeBlock(OLD)], storage);
  await wait(60);
  assert.equal(toasts(second.doc).length, 1, 'an undismissed warning disappeared after a reload');
  assert.equal(panels(second.doc).length, 1);
});
