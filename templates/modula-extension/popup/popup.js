/**
 * Generated extension popup: com.example.modula-extension.
 *
 * Local storage only, no remote fetches. Forge codegen output.
 */
'use strict';

const STORAGE_KEY = "modula-notes";

document.addEventListener('DOMContentLoaded', () => {
  const list = document.querySelector('#popup-list');
  const form = document.querySelector('#popup-form');
  const input = document.querySelector('#popup-input');
  const render = (notes) => {
    if (!list) return;
    list.innerHTML = '';
    for (const note of notes) {
      const li = document.createElement('li');
      li.textContent = String(note);
      list.appendChild(li);
    }
  };
  chrome.storage.local.get([STORAGE_KEY], (stored) => { render(Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : []); });
  if (form) form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input ? input.value.trim() : '';
    if (!value) return;
    chrome.storage.local.get([STORAGE_KEY], (stored) => {
      const notes = Array.isArray(stored[STORAGE_KEY]) ? stored[STORAGE_KEY] : [];
      notes.push(value);
      chrome.storage.local.set({[STORAGE_KEY]: notes}, () => { render(notes); if (input) input.value = ''; });
    });
  });
});