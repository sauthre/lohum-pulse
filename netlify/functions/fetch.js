'use strict';
/* Lohum Pulse — fetch function (POST /.netlify/functions/fetch).
 *
 * What it does, in order, on every call:
 *   1. Verifies the fetch password SERVER-SIDE against the FETCH_PASSWORD
 *      env var (timing-safe compare). The password never appears in the
 *      frontend, the repo, or any log. Wrong password -> 401, nothing
 *      runs, no credits spent. Missing env var -> 500 (fail closed).
 *   2. Checks the remaining quota for the requested source BEFORE
 *      spending anything. A group whose cost exceeds the known remaining
 *      quota is refused (402) with the numbers shown.
 *   3. Runs ONE source group (news | search | x | linkedin). Groups are
 *      separate calls so each stays well inside the sync-function time
 *      limit; the page calls them one after another on a single click.
 *   4. Dedupes new records against the 218 base URLs (base-urls.json)
 *      and against everything already stored, skips empty-text records,
 *      stores the rest, decrements quota by the ACTUAL spend reported by
 *      the provider, and returns a per-source summary.
 *
 * Manual only: nothing here runs on a timer, and the page never calls
 * this endpoint except on a button click. No auto-polling anywhere.
 *
 * API keys come from Netlify env vars (SORSA_API_KEY, ENVOAPI_API_KEY,
 * SEARCHAPI_API_KEY). They are never logged or returned.
 */
const crypto = require('crypto');
const { getState, saveState } = require('./store');
const BASE_URLS = new Set(require('./base-urls.json'));

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const KEYWORDS = ['Lohum', 'Lohum Cleantech', 'Rajat Verma', 'NEETM', '@lohum'];
const COSTS = { news: 0, search: 5, x: 2, linkedin: 2 };
const SOURCES = ['news', 'search', 'x', 'linkedin'];
const NEWS_QUERIES = ['Lohum', 'Lohum Cleantech', 'Rajat Verma Lohum', 'NEETM'];
const SEARCH_QUERIES = [
  'Lohum',
  'Lohum Cleantech',
  'Rajat Verma Lohum',
  'site:x.com Lohum',
  'site:linkedin.com Lohum',
];
const MAX_STORED_MENTIONS = 1000;
const REQ_TIMEOUT_MS = 5000;

function resp(status, obj) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj),
  };
}

/* ---------- password (server-side only) ---------- */
function checkPassword(given) {
  const expected = process.env.FETCH_PASSWORD || '';
  if (!expected) return 'unconfigured';
  if (typeof given !== 'string' || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* ---------- small helpers ---------- */
function canonUrl(u) {
  const s = (u || '').trim();
  if (!s) return '';
  try {
    const p = new URL(s);
    return p.origin + p.pathname;
  } catch (e) {
    return s.split('?', 1)[0];
  }
}

function matchKeyword(text) {
  const t = (text || '').toLowerCase();
  for (const k of KEYWORDS) {
    if (t.includes(k.toLowerCase())) return k;
  }
  return 'Lohum';
}

function dedupeKey(r) {
  const u = canonUrl(r.url);
  if (u) return 'u:' + u;
  return 't:' + r.source + '|' + (r.author || '') + '|' + (r.text || '').slice(0, 80);
}

function istNow() {
  return new Date().toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }) + ' IST';
}

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || REQ_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, opts, ms) {
  const r = await fetchWithTimeout(url, opts, ms);
  const text = await r.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch (e) {
    data = {};
  }
  if (!r.ok) {
    const msg =
      (data && (data.message || data.error)) || text.slice(0, 200) || ('HTTP ' + r.status);
    const err = new Error('HTTP ' + r.status + ': ' + msg);
    err.status = r.status;
    err.body = data;
    throw err;
  }
  return data;
}

function escXml(s) {
  return (s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

/* ---------- providers ---------- */
async function fetchNews() {
  // Google News RSS — no key, no quota. Same 4 queries as run.py.
  const jobs = NEWS_QUERIES.map(async (q) => {
    const url =
      'https://news.google.com/rss/search?q=' +
      encodeURIComponent(q) +
      '&hl=en-IN&gl=IN&ceid=IN:en';
    try {
      const r = await fetchWithTimeout(url, { headers: { 'User-Agent': UA } });
      if (!r.ok) return { records: [], note: q + ': HTTP ' + r.status };
      const xml = await r.text();
      const records = [];
      const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
      for (const item of items) {
        const title =
          escXml((item.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '').trim();
        const link = ((item.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '').trim();
        const pub = ((item.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '').trim();
        if (!title) continue;
        let text = title;
        let author = '';
        const dash = title.lastIndexOf(' - ');
        if (dash > 0) {
          text = title.slice(0, dash).trim();
          author = title.slice(dash + 3).trim();
        }
        let iso = '';
        if (pub) {
          const d = new Date(pub);
          if (!isNaN(d)) iso = d.toISOString();
        }
        records.push({
          source: 'news',
          author,
          text,
          url: link,
          published_at: iso,
          likes: null,
          reposts: null,
          matched_keyword: matchKeyword(title),
        });
      }
      return { records, note: q + ': ' + records.length + ' items' };
    } catch (e) {
      return { records: [], note: q + ': ' + (e.name || 'error') };
    }
  });
  const parts = await Promise.all(jobs);
  const records = parts.flatMap((p) => p.records);
  return {
    records,
    spent: 0,
    status: records.length ? 'ok' : 'partial',
    detail: 'Google News RSS: ' + parts.map((p) => p.note).join('; '),
  };
}

async function resolveGoto(url, budget) {
  // Google serves most SearchAPI links as google.com/goto redirects.
  // Resolve by reading the Location header (redirects disabled); if a
  // 200 interstitial carries a meta refresh, follow it once. Mirrors
  // the Python collector; unresolvable links return null (never stored).
  if (!budget || budget.left <= 0) return null;
  budget.left -= 1;
  try {
    let r = await fetchWithTimeout(
      url,
      { redirect: 'manual', headers: { 'User-Agent': UA } },
      3000
    );
    const loc = r.headers.get('location');
    if (loc) return loc;
    if (r.status === 200) {
      const html = (await r.text()).slice(0, 20000);
      const m = html.match(
        /<meta[^>]*http-equiv=["']?refresh["']?[^>]*content=["']?\d+;\s*url=([^"'>\s]+)/i
      );
      if (m && m[1] && budget.left > 0) {
        budget.left -= 1;
        const next = m[1].startsWith('http')
          ? m[1]
          : 'https://www.google.com' + m[1];
        const r2 = await fetchWithTimeout(
          next,
          { redirect: 'manual', headers: { 'User-Agent': UA } },
          3000
        );
        return r2.headers.get('location') || null;
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}

async function fetchSearch() {
  const key = process.env.SEARCHAPI_API_KEY || '';
  if (!key) throw new Error('SEARCHAPI_API_KEY is not configured on the server.');
  const auth = { Authorization: 'Bearer ' + key };
  // Authoritative remaining balance (free call, no credit spent).
  let remaining = null;
  try {
    const me = await fetchJson('https://www.searchapi.io/api/v1/me', { headers: auth });
    if (me && me.account && typeof me.account.remaining_searches === 'number') {
      remaining = me.account.remaining_searches;
    }
  } catch (e) {
    remaining = null; // fall back to the stored count
  }
  const jobs = SEARCH_QUERIES.map(async (q) => {
    const url =
      'https://www.searchapi.io/api/v1/search?engine=google&q=' +
      encodeURIComponent(q) +
      '&num=10';
    const data = await fetchJson(url, { headers: auth });
    return { q, organic: Array.isArray(data.organic_results) ? data.organic_results : [] };
  });
  const parts = await Promise.allSettled(jobs);
  // Re-read the balance AFTER spending (free call, authoritative).
  // Falls back to pre-fetch balance minus 5 when the re-read fails.
  try {
    const meAfter = await fetchJson('https://www.searchapi.io/api/v1/me', { headers: auth });
    if (meAfter && meAfter.account && typeof meAfter.account.remaining_searches === 'number') {
      remaining = meAfter.account.remaining_searches;
    } else if (typeof remaining === 'number') {
      remaining = remaining - 5;
    }
  } catch (e) {
    if (typeof remaining === 'number') remaining = remaining - 5;
  }
  const budget = { left: 30 };
  const records = [];
  let unresolved = 0;
  let resolved = 0;
  const notes = [];
  for (const p of parts) {
    if (p.status !== 'fulfilled') {
      notes.push('query failed: ' + (p.reason && p.reason.message ? p.reason.message : 'error'));
      continue;
    }
    for (const item of p.value.organic) {
      let link = (item.link || '').trim();
      const title = (item.title || '').trim();
      if (!title) continue;
      if (link.includes('google.com/goto')) {
        const dest = await resolveGoto(link, budget);
        if (!dest) {
          unresolved += 1;
          continue;
        }
        link = dest;
        resolved += 1;
      }
      if (!link) continue;
      let domain = '';
      try {
        domain = new URL(link).hostname.replace(/^www\./, '');
      } catch (e) {
        domain = item.domain || item.displayed_link || '';
      }
      records.push({
        source: 'search',
        author: domain,
        text: title,
        url: link,
        published_at: item.date || '',
        likes: null,
        reposts: null,
        matched_keyword: matchKeyword(title),
      });
    }
  }
  let detail =
    'SearchAPI.io: 5 queries, ' + records.length + ' kept' +
    (resolved ? '; goto resolved: ' + resolved : '') +
    (unresolved ? '; ' + unresolved + ' goto links unresolvable, skipped' : '');
  if (notes.length) detail += '; ' + notes.join('; ');
  return { records, spent: 5, status: records.length ? 'ok' : 'partial', detail, remaining };
}

async function fetchX() {
  const key = process.env.SORSA_API_KEY || '';
  if (!key) throw new Error('SORSA_API_KEY is not configured on the server.');
  const headers = { ApiKey: key, 'Content-Type': 'application/json' };
  const toRecord = (t) => {
    const user = t.user || {};
    const username = user.username || '';
    const text = (t.full_text || '').trim();
    const tid = t.id || '';
    let iso = '';
    if (t.created_at) {
      const d = new Date(t.created_at);
      if (!isNaN(d)) iso = d.toISOString();
      else iso = t.created_at;
    }
    return {
      source: 'x',
      author: username,
      text,
      url: username && tid ? 'https://x.com/' + username + '/status/' + tid : 'https://x.com/lohum',
      published_at: iso,
      likes: typeof t.likes_count === 'number' ? t.likes_count : null,
      reposts: typeof t.retweet_count === 'number' ? t.retweet_count : null,
      matched_keyword: matchKeyword(text),
    };
  };
  const pick = (data) => {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      for (const k of ['tweets', 'data', 'results', 'items']) {
        if (Array.isArray(data[k])) return data[k];
      }
    }
    return [];
  };
  let timeline, search;
  try {
    [timeline, search] = await Promise.all([
      fetchJson('https://api.sorsa.io/v3/user-tweets', {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: 'lohum' }),
      }),
      fetchJson('https://api.sorsa.io/v3/search-tweets', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: 'Lohum' }),
      }),
    ]);
  } catch (e) {
    if (
      (e.status === 403 || e.status === 429) &&
      /limit exceeded/i.test(e.message || '')
    ) {
      const err = new Error('Sorsa quota exhausted (0/100 requests left).');
      err.quotaExhausted = true;
      throw err;
    }
    throw e;
  }
  const tweets = pick(timeline).concat(pick(search));
  return {
    records: tweets.map(toRecord),
    spent: 2,
    status: tweets.length ? 'ok' : 'partial',
    detail:
      'Sorsa: timeline ' + pick(timeline).length + ' tweets; search \'Lohum\' ' +
      pick(search).length + ' tweets | sorsa requests used: 2',
  };
}

async function fetchLinkedIn() {
  const key = process.env.ENVOAPI_API_KEY || '';
  if (!key) throw new Error('ENVOAPI_API_KEY is not configured on the server.');
  const headers = {
    Authorization: 'Bearer ' + key,
    Accept: 'application/json',
    'User-Agent': UA,
  };
  const pick = (data) => {
    if (Array.isArray(data)) return { posts: data, cost: 0 };
    if (data && typeof data === 'object') {
      const inner = data.data || {};
      const posts =
        (Array.isArray(inner.posts) && inner.posts) ||
        (Array.isArray(inner.results) && inner.results) ||
        (Array.isArray(inner.items) && inner.items) ||
        (Array.isArray(data.results) && data.results) ||
        (Array.isArray(data.items) && data.items) ||
        [];
      const meta = data.meta || {};
      const cost = parseInt(meta.creditCost || meta.credit_cost || 0, 10) || 0;
      return { posts, cost };
    }
    return { posts: [], cost: 0 };
  };
  const [company, search] = await Promise.all([
    fetchJson(
      'https://api.envoapi.com/v1/companies/posts?slug=lohum&filter=ALL&start=0',
      { headers }
    ),
    fetchJson(
      'https://api.envoapi.com/v1/search/posts?keywords=Lohum&offset=0',
      { headers }
    ),
  ]);
  const c = pick(company);
  const s = pick(search);
  const toRecord = (p) => {
    const author = (p.author && p.author.name) || '';
    const text = (p.text || '').trim();
    return {
      source: 'linkedin',
      author,
      text,
      url: canonUrl(p.url || ''),
      published_at: '',
      likes: typeof p.reactionCount === 'number' ? p.reactionCount : null,
      reposts: typeof p.repostCount === 'number' ? p.repostCount : null,
      matched_keyword: matchKeyword(text) || 'Lohum',
    };
  };
  const posts = c.posts.concat(s.posts);
  const spent = c.cost + s.cost > 0 ? c.cost + s.cost : 2;
  return {
    records: posts.map(toRecord),
    spent,
    status: posts.length ? 'ok' : 'partial',
    detail:
      'EnvoAPI: company posts ' + c.posts.length + '; search \'Lohum\' ' +
      s.posts.length + ' | envoapi credits used: ' + spent,
  };
}

const FETCHERS = { news: fetchNews, search: fetchSearch, x: fetchX, linkedin: fetchLinkedIn };

/* ---------- handler ---------- */
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return resp(405, { error: 'POST only.' });
  }
  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return resp(400, { error: 'Invalid request body.' });
  }

  // (a) Password FIRST — before any quota check or provider call.
  const pw = checkPassword(body.password);
  if (pw === 'unconfigured') {
    return resp(500, {
      error: 'Fetch is not configured yet on the server (fetch password missing).',
    });
  }
  if (!pw) {
    return resp(401, {
      error: 'Galat password — fetch nahi hua, koi credit kharch nahi hua.',
    });
  }

  const source = body.source;
  if (!SOURCES.includes(source)) {
    return resp(400, { error: 'Unknown source: ' + String(source) });
  }

  let state;
  try {
    state = await getState(event);
  } catch (e) {
    return resp(500, { error: 'Could not load stored state: ' + e.message });
  }

  // (b) Quota check BEFORE spending. Blocks only when the known
  // remaining balance is positive but smaller than the cost. When the
  // stored balance is 0 we still attempt the call: a 403 from the
  // provider costs nothing and is the only way to know a top-up
  // happened (Sorsa/EnvoAPI expose no free balance endpoint).
  const cost = COSTS[source];
  const qkey = { x: 'sorsa', linkedin: 'envoapi', search: 'searchapi', news: null }[source];
  if (qkey) {
    const rem = state.quota[qkey] && state.quota[qkey].remaining;
    if (typeof rem === 'number' && rem > 0 && rem < cost) {
      return resp(402, {
        error:
          'Quota kam hai — ' + qkey + ' mein sirf ' + rem + ' left, ' + cost +
          ' chahiye. Fetch nahi hua, koi credit kharch nahi hua.',
        quota: state.quota,
      });
    }
  }

  let out;
  try {
    out = await FETCHERS[source]();
  } catch (e) {
    if (e.quotaExhausted) {
      if (state.quota.sorsa) state.quota.sorsa.remaining = 0;
      try { await saveState(state, event); } catch (ignored) {}
      return resp(200, {
        ok: false,
        source,
        status: 'quota_exhausted',
        found: 0,
        stored: 0,
        spent: 0,
        detail: e.message + ' X fetch tab tak band rahega jab tak plan top-up na ho.',
        quota: state.quota,
      });
    }
    return resp(502, {
      error: 'Fetch failed (' + source + '): ' + e.message + ' Koi credit is source ke liye kharch nahi hua.',
    });
  }

  // Dedupe + store. Skip empty-text records (undisplayable).
  const seen = new Set(state.mentions.map(dedupeKey));
  let stored = 0;
  let skippedDupes = 0;
  let skippedEmpty = 0;
  const fresh = [];
  const nowIso = new Date().toISOString();
  for (const r of out.records) {
    if (!r.text || !r.text.trim()) {
      skippedEmpty += 1;
      continue;
    }
    const key = dedupeKey(r);
    if (BASE_URLS.has(canonUrl(r.url)) || seen.has(key)) {
      skippedDupes += 1;
      continue;
    }
    seen.add(key);
    fresh.push({
      s: r.source,
      a: r.author || '',
      d: r.published_at || '',
      likes: r.likes != null ? r.likes : null,
      reposts: r.reposts != null ? r.reposts : null,
      url: canonUrl(r.url),
      t: r.text,
      k: r.matched_keyword || 'Lohum',
      fetched_at: nowIso,
    });
    stored += 1;
  }

  // Newest first (published date, undated last), cap the store.
  fresh.sort((a, b) => {
    const ta = Date.parse(a.d);
    const tb = Date.parse(b.d);
    if (isNaN(ta) && isNaN(tb)) return 0;
    if (isNaN(ta)) return 1;
    if (isNaN(tb)) return -1;
    return tb - ta;
  });
  state.mentions = fresh.concat(state.mentions).slice(0, MAX_STORED_MENTIONS);

  // Quota: decrement by ACTUAL spend. SearchAPI is re-read from /me
  // (authoritative, free) when the provider returned a fresh balance.
  if (qkey && out.spent > 0) {
    if (source === 'search' && typeof out.remaining === 'number') {
      state.quota.searchapi.remaining = out.remaining;
    } else if (state.quota[qkey] && typeof state.quota[qkey].remaining === 'number') {
      state.quota[qkey].remaining = Math.max(0, state.quota[qkey].remaining - out.spent);
    }
  }
  state.lastFetch = istNow();
  state.lastFetchISO = nowIso;
  try {
    await saveState(state, event);
  } catch (e) {
    return resp(500, { error: 'Fetched, but could not save results: ' + e.message });
  }

  return resp(200, {
    ok: true,
    source,
    status: out.status,
    found: out.records.length,
    stored,
    skippedDupes,
    skippedEmpty,
    spent: out.spent,
    detail: out.detail,
    quota: state.quota,
    lastFetch: state.lastFetch,
    fetchedTotal: state.mentions.length,
  });
};
