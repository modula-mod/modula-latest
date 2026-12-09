/**
 * Generated extension background service worker: com.example.modula-extension.
 *
 * MV3, no remote fetches, no eval. Forge codegen output.
 */
'use strict';

const STORAGE_KEY = "modula-notes";

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({[STORAGE_KEY]: {}});
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === 'ping') sendResponse({ok: true});
  return false;
});