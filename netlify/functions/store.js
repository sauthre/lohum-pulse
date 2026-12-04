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
let blobsRequireError = '';
try {
  // Available on Netlify at deploy time (declared in the ROOT package.json
  // — Netlify installs base-directory deps during the build; a package.json
  // inside netlify/functions alone is NOT auto-installed, per Netlify docs).
  // Absent when running the handler locally under plain Node.
  blobsApi = require('@netlify/blobs');
} catch (e) {
  blobsApi = null;
  blobsRequireError = e && e.message ? String(e.message) : String(e);
}

// Read per call (not at module load) so tests can switch stores mid-run.
function fileStore() {
  return process.env.LOHUM_STORE_FILE || '';
}

function clone(o) {
  return JSON.parse(JSON.stringify(o));
}

async function getState(event) {
  const FILE_STORE = fileStore();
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
    throw new Error('No blob store available (not on Netlify, no LOHUM_STORE_FILE). @netlify/blobs could not be loaded: ' + (blobsRequireError || 'unknown'));
  }
  // Lambda compatibility mode (exports.handler): the Blobs environment is
  // NOT configured automatically — connectLambda(event) must run first,
  // immediately before getStore (per @netlify/blobs README). Without it,
  // getStore throws "environment has not been configured".
  if (event && typeof blobsApi.connectLambda === 'function') {
    blobsApi.connectLambda(event);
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

async function saveState(state, event) {
  const FILE_STORE = fileStore();
  if (FILE_STORE) {
    fs.writeFileSync(FILE_STORE, JSON.stringify(state));
    return;
  }
  if (!blobsApi) {
    throw new Error('No blob store available (not on Netlify, no LOHUM_STORE_FILE). @netlify/blobs could not be loaded: ' + (blobsRequireError || 'unknown'));
  }
  if (event && typeof blobsApi.connectLambda === 'function') {
    blobsApi.connectLambda(event);
  }
  const store = blobsApi.getStore('lohum-pulse');
  await store.setJSON('state.json', state);
}

module.exports = { getState, saveState };
