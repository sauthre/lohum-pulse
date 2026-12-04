'use strict';
/* Lohum Pulse — data function (GET /.netlify/functions/data).
 *
 * Public read of the stored fetch state: mentions fetched since the
 * 15 Nov 2026 base snapshot, the live quota balances, and the last
 * fetch time. No password needed — this is the same data the page
 * already shows publicly. It spends no credits (pure read).
 */
const { getState } = require('./store');

function resp(status, obj) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  };
}

exports.handler = async () => {
  let state;
  try {
    state = await getState();
  } catch (e) {
    return resp(500, { error: 'Could not load stored state: ' + e.message });
  }
  return resp(200, {
    mentions: state.mentions || [],
    quota: state.quota || {},
    lastFetch: state.lastFetch || '',
    lastFetchISO: state.lastFetchISO || '',
    baseTotal: state.baseTotal || 218,
    fetchedTotal: (state.mentions || []).length,
  });
};
