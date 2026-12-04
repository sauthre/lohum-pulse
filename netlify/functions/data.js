'use strict';
/* Lohum Pulse — data function (GET /.netlify/functions/data).
 *
 * Public read of the stored fetch state: mentions fetched since the
 * 15 Nov 2026 base snapshot, the live quota balances, and the last
 * fetch time. No password needed — this is the same data the page
 * already shows publicly. It spends no credits (pure read).
 */
const { getState } = require('./store');
const SEED = require('./seed.json');

function resp(status, obj) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  };
}

exports.handler = async (event) => {
  let state;
  let degraded = false;
  let storeError = '';
  try {
    state = await getState(event);
  } catch (e) {
    // Store unreachable (e.g. Blobs misconfigured): serve the seed so the
    // page still shows the fetched-since-snapshot mentions instead of
    // breaking. Writes (the fetch function) still fail closed — no
    // fallback there.
    state = JSON.parse(JSON.stringify(SEED));
    degraded = true;
    storeError = e && e.message ? String(e.message) : String(e);
  }
  return resp(200, {
    mentions: state.mentions || [],
    quota: state.quota || {},
    lastFetch: state.lastFetch || '',
    lastFetchISO: state.lastFetchISO || '',
    baseTotal: state.baseTotal || 218,
    fetchedTotal: (state.mentions || []).length,
    degraded,
    storeError,
  });
};
