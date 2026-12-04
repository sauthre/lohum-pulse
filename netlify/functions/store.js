'use strict';
/* Lohum Pulse — shared state store.
 *
 * State shape (see seed.json):
 *   { version, baseTotal, quota: {sorsa, envoapi, searchapi}, lastFetch,
 *     lastFetchISO, mentions: [ {s,a,d,likes,reposts,url,t,k,fetched_at} ] }
 *
 * Production: Netlify Blobs (key-value store, no extra service).
 * Local tests: set LOHUM_STORE_FILE to a JSON file path and the store
 * reads/writes that file instead. No secrets are ever stored here —
 * API keys and the fetch password live only in Netlify env vars.
 */
const fs = require('fs');
const SEED = require('./seed.json');

let blobsApi = null;
try {
  // Available on Netlify at deploy time (declared in package.json).
  // Absent when running the handler locally under plain Node.
  blobsApi = require('@netlify/blobs');
} catch (e) {
  blobsApi = null;
}

const FILE_STORE = process.env.LOHUM_STORE_FILE || '';

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

async function getState() {
  if (FILE_STORE) {
    try {
      return JSON.parse(fs.readFileSync(FILE_STORE, 'utf8'));
    } catch (e) {
      const s = clone(SEED);
      fs.writeFileSync(FILE_STORE, JSON.stringify(s));
      return s;
    }
  }
  if (!blobsApi) {
    throw new Error('No blob store available (not on Netlify, no LOHUM_STORE_FILE).');
  }
  const store = blobsApi.getStore('lohum-pulse');
  const raw = await store.get('state.json', { type: 'json' });
  if (!raw) {
    const s = clone(SEED);
    await store.setJSON('state.json', s);
    return s;
  }
  return raw;
}

async function saveState(state) {
  if (FILE_STORE) {
    fs.writeFileSync(FILE_STORE, JSON.stringify(state));
    return;
  }
  if (!blobsApi) {
    throw new Error('No blob store available (not on Netlify, no LOHUM_STORE_FILE).');
  }
  const store = blobsApi.getStore('lohum-pulse');
  await store.setJSON('state.json', state);
}

module.exports = { getState, saveState };
