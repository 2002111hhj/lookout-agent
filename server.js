// Lookout autonomous Solana market patrol agent.
// Built Dec 2026, zero external dependencies, Node.js 18+ CommonJS.
// API keys are optional and read from env; missing market data is treated as no-data and never scored.
// No fabricated data: absent or failed sources are reported as missing/nodata.

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

// Minimal .env loader, same directory as server.js, only sets unset vars.
(function loadDotEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    const text = fs.readFileSync(envPath, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const eq = s.indexOf('=');
      if (eq <= 0) continue;
      const key = s.slice(0, eq).trim();
      if (!key || process.env[key] !== undefined) continue;
      let val = s.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      process.env[key] = val;
    }
  } catch {
    // .env is optional.
  }
})();

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) ? n : fallback;
}

// Optional Analyst-plan discovery feed: server-side filtered pools
// (reserve >= $5k, 24h volume >= $1k, pool age <= 72h, Solana only).
// Below Analyst this endpoint returns HTTP 401; failure degrades gracefully
// and never marks a patrol partial (see SENSE in runPatrol).
const MEGAFILTER_PATH = '/onchain/pools/megafilter?page=1&networks=solana&reserve_in_usd_min=5000&h24_volume_usd_min=1000&pool_created_hour_max=72&sort=h24_volume_usd_desc&include=base_token,dex';

const config = {
  PORT: envNum('PORT', 3100),
  CG_BASE: process.env.COINGECKO_API_BASE || ((process.env.COINGECKO_PLAN || 'demo').toLowerCase() === 'analyst' ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3'),
  CG_KEY: process.env.COINGECKO_DEMO_API_KEY || process.env.COINGECKO_API_KEY || '',
  CG_PLAN: (process.env.COINGECKO_PLAN || 'demo').toLowerCase(),
  RPC_URL: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
  PATROL_INTERVAL_MIN: envNum('PATROL_INTERVAL_MIN', 15),
  RUN_DEADLINE_MS: 45000,
  REQ_TIMEOUT_MS: 10000,
  MAX_INVESTIGATE: 5
};
const { PORT, CG_BASE, CG_KEY, CG_PLAN, RPC_URL, PATROL_INTERVAL_MIN, RUN_DEADLINE_MS, REQ_TIMEOUT_MS, MAX_INVESTIGATE } = config;

const POLICY = Object.freeze({
  version: '1.0.0',
  triage: Object.freeze({
    minReserveUsd: 500,
    hardFlagReserveUsd: 1000,
    hardFlagVolumeMultiple: 20,
    youngPoolMinutes: 60,
    extremeMovePct: 300
  }),
  decide: Object.freeze({
    minReserveClearUsd: 5000,
    volumeReserveWarn: 8,
    volumeReserveFlag: 25,
    top10ShareWarn: 0.5,
    top10ShareFlag: 0.8,
    sellRatioFlag: 0.85,
    repeatedTradeShareWarn: 0.4
  })
});

function makeLiveSource(log) {
  if (!Array.isArray(log)) log = [];
  const cache = new Map();
  const CACHE_MS = 60000;

  async function cg(p) {
    const t0 = Date.now();
    const target = String(p || '');
    try {
      const cached = cache.get(target);
      if (cached && (Date.now() - cached.at) < CACHE_MS) {
        const ms = Date.now() - t0;
        log.push({
          t: new Date().toISOString(),
          kind: 'coingecko',
          target,
          status: cached.status,
          ms,
          ok: cached.ok
        });
        return { ...cached.value, ms };
      }

      const root = config.CG_BASE.replace(/\/+$/, '');
      const url = new URL(target.startsWith('http') ? target : root + (target.startsWith('/') ? target : '/' + target));
      const headers = { accept: 'application/json' };
      if (config.CG_KEY) {
        if (config.CG_PLAN === 'analyst') headers['x-cg-pro-api-key'] = config.CG_KEY;
        else headers['x-cg-demo-api-key'] = config.CG_KEY;
      }

      const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(config.REQ_TIMEOUT_MS)
      });
      const text = await res.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = text;
      }

      const value = {
        ok: res.ok,
        status: res.status,
        body,
        error: res.ok ? undefined : `HTTP ${res.status}`
      };
      const ms = Date.now() - t0;
      cache.set(target, { at: Date.now(), status: res.status, ok: res.ok, value });
      log.push({
        t: new Date().toISOString(),
        kind: 'coingecko',
        target,
        status: res.status,
        ms,
        ok: res.ok
      });
      return { ...value, ms };
    } catch (err) {
      const ms = Date.now() - t0;
      const out = {
        ok: false,
        status: 0,
        body: null,
        ms,
        error: err && err.message ? err.message : String(err)
      };
      log.push({
        t: new Date().toISOString(),
        kind: 'coingecko',
        target,
        status: 0,
        ms,
        ok: false
      });
      return out;
    }
  }

  async function rpc(method, params) {
    const t0 = Date.now();
    const target = String(method || '');
    try {
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(8).toString('hex');
      const payload = {
        jsonrpc: '2.0',
        id,
        method,
        params: Array.isArray(params) ? params : []
      };
      const res = await fetch(config.RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(config.REQ_TIMEOUT_MS)
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }

      const ok = !!(res.ok && json && !json.error);
      const result = json ? json.result : null;
      const error = json?.error?.message || (!res.ok ? `HTTP ${res.status}` : (!json ? 'invalid json' : undefined));
      const slot = result?.context?.slot ?? result?.slot ?? null;
      const ms = Date.now() - t0;
      log.push({
        t: new Date().toISOString(),
        kind: 'solana-rpc',
        target,
        status: res.status,
        ms,
        ok
      });
      return { ok, status: res.status, result, ms, error, slot };
    } catch (err) {
      const ms = Date.now() - t0;
      const out = {
        ok: false,
        status: 0,
        result: null,
        ms,
        error: err && err.message ? err.message : String(err),
        slot: null
      };
      log.push({
        t: new Date().toISOString(),
        kind: 'solana-rpc',
        target,
        status: 0,
        ms,
        ok: false
      });
      return out;
    }
  }

  return { cg, rpc };
}

function makeRecordedSource(recorded, log) {
  if (!Array.isArray(log)) log = [];
  const responses = recorded && typeof recorded === 'object' ? (recorded.responses || recorded) : {};

  function recordedCg(pathKey) {
    const val = responses[pathKey] ?? responses.cg?.[pathKey] ?? responses.coingecko?.[pathKey];
    if (val === undefined) {
      return { ok: false, status: 0, body: null, ms: 0, error: 'not in recording' };
    }
    if (val && typeof val === 'object' && ('ok' in val || 'status' in val || 'body' in val)) {
      return {
        ok: val.ok !== false,
        status: typeof val.status === 'number' ? val.status : (val.ok === false ? 0 : 200),
        body: val.body ?? null,
        ms: typeof val.ms === 'number' ? val.ms : 0,
        error: val.error
      };
    }
    return { ok: true, status: 200, body: val, ms: 0 };
  }

  function recordedRpc(method, params) {
    const sig = JSON.stringify(Array.isArray(params) ? params : []);
    const keys = [
      `${method}\0${sig}`,
      `${method}:${sig}`,
      `${method} ${sig}`
    ];
    let val;
    for (const key of keys) {
      if (responses[key] !== undefined) {
        val = responses[key];
        break;
      }
      if (responses.rpc?.[key] !== undefined) {
        val = responses.rpc[key];
        break;
      }
    }
    if (val === undefined && responses.rpc?.[method] !== undefined) {
      val = responses.rpc[method];
    }
    if (val === undefined) {
      return { ok: false, status: 0, result: null, ms: 0, error: 'not in recording', slot: null };
    }
    if (val && typeof val === 'object' && ('ok' in val || 'result' in val || 'status' in val)) {
      const result = val.result ?? null;
      return {
        ok: val.ok !== false,
        status: typeof val.status === 'number' ? val.status : (val.ok === false ? 0 : 200),
        result,
        ms: typeof val.ms === 'number' ? val.ms : 0,
        error: val.error,
        slot: val.slot ?? result?.context?.slot ?? null
      };
    }
    return {
      ok: true,
      status: 200,
      result: val,
      ms: 0,
      slot: val?.context?.slot ?? null
    };
  }

  async function cg(p) {
    const t0 = Date.now();
    const target = String(p || '');
    const base = recordedCg(target);
    const ms = base.ms || (Date.now() - t0);
    log.push({
      t: new Date().toISOString(),
      kind: 'coingecko (recorded)',
      target,
      status: base.status,
      ms,
      ok: base.ok
    });
    return { ...base, ms };
  }

  async function rpc(method, params) {
    const t0 = Date.now();
    const target = String(method || '');
    const base = recordedRpc(target, params);
    const ms = base.ms || (Date.now() - t0);
    log.push({
      t: new Date().toISOString(),
      kind: 'solana-rpc (recorded)',
      target,
      status: base.status,
      ms,
      ok: base.ok
    });
    return { ...base, ms };
  }

  return { cg, rpc };
}

function num(x) {
  if (x === null || x === undefined || x === '') return null;
  if (typeof x === 'number') return Number.isFinite(x) ? x : null;
  const n = Number.parseFloat(String(x).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function fmtUsd(n) {
  const v = num(n);
  if (v === null) return 'n/a';
  if (Math.abs(v) >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (Math.abs(v) >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return Math.abs(v) < 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(0)}`;
}

function fmtPct(n) {
  const v = num(n);
  if (v === null) return 'n/a';
  return `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
}

function shortAddr(a) {
  if (typeof a !== 'string' || !a) return 'n/a';
  if (a.length <= 8) return a;
  return `${a.slice(0, 4)}…${a.slice(-4)}`;
}

let clockOverrideMs = null;
function ageMinutes(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return ((clockOverrideMs || Date.now()) - t) / 60000;
}

function stripSolanaPrefix(id) {
  if (typeof id !== 'string') return null;
  return id.startsWith('solana_') ? id.slice('solana_'.length) : id;
}

function normalizePool(raw, feed) {
  const attrs = raw?.attributes || {};
  const rel = raw?.relationships || {};
  const created = attrs.pool_created_at || attrs.created_at || null;

  function txBlock(key) {
    const t = attrs?.transactions?.[key] || {};
    const buys = num(t.buys);
    const sells = num(t.sells);
    const buyers = num(t.buyers);
    const sellers = num(t.sellers);
    const unique = num(t.unique) ?? (buyers !== null && sellers !== null ? buyers + sellers : null);
    return { buys, sells, buyers, sellers, unique };
  }

  return {
    poolAddress: attrs.address || (typeof raw?.id === 'string' && raw.id.startsWith('solana_') ? raw.id.slice('solana_'.length) : raw?.id) || null,
    name: attrs.name || rel?.base_token?.data?.symbol || rel?.base_token?.data?.name || null,
    dexId: rel?.dex?.data?.id || attrs.dex_id || null,
    baseMint: stripSolanaPrefix(rel?.base_token?.data?.id),
    quoteMint: stripSolanaPrefix(rel?.quote_token?.data?.id),
    reserveUsd: num(attrs.reserve_in_usd),
    fdvUsd: num(attrs.fdv_usd),
    volume24hUsd: num(attrs?.volume_usd?.h24),
    priceChange: {
      m5: num(attrs?.price_change_percentage?.m5),
      h1: num(attrs?.price_change_percentage?.h1),
      h24: num(attrs?.price_change_percentage?.h24)
    },
    tx: {
      h1: txBlock('h1'),
      h24: txBlock('h24')
    },
    createdAt: created,
    ageMin: ageMinutes(created),
    feed: feed || null
  };
}

function triagePool(p) {
  let score = 0;
  const reasons = [];

  const age = num(p?.ageMin);
  if (age !== null && age < POLICY.triage.youngPoolMinutes) {
    score += 25;
    reasons.push(`Pool is young: ${age.toFixed(1)} minutes old (<${POLICY.triage.youngPoolMinutes}m).`);
  }

  const reserve = num(p?.reserveUsd);
  if (reserve !== null && reserve < 5000) {
    score += 20;
    reasons.push(`Reserve depth is low: ${fmtUsd(reserve)} (<$5K).`);
  }

  const vol = num(p?.volume24hUsd);
  const volRatio = (reserve !== null && reserve > 0 && vol !== null) ? vol / reserve : null;
  if (volRatio !== null) {
    if (volRatio > 25) {
      score += 35;
      reasons.push(`24h volume is ${volRatio.toFixed(1)}x reserve (>25x).`);
    } else if (volRatio > 8) {
      score += 25;
      reasons.push(`24h volume is ${volRatio.toFixed(1)}x reserve (>8x).`);
    }
  }

  const h1Change = num(p?.priceChange?.h1);
  if (h1Change !== null) {
    const abs = Math.abs(h1Change);
    if (abs > POLICY.triage.extremeMovePct) {
      score += 25;
      reasons.push(`H1 price move is extreme: ${fmtPct(h1Change)} (>${POLICY.triage.extremeMovePct}%).`);
    } else if (abs > 100) {
      score += 15;
      reasons.push(`H1 price move is large: ${fmtPct(h1Change)} (>100%).`);
    }
  }

  const h1tx = p?.tx?.h1 || {};
  const buys = num(h1tx.buys);
  const sells = num(h1tx.sells);
  const txCount = (buys !== null && sells !== null) ? buys + sells : null;
  if (txCount !== null && txCount >= 20) {
    const sellRatio = sells / txCount;
    if (sellRatio > 0.7) {
      score += 15;
      reasons.push(`H1 sell ratio is ${(sellRatio * 100).toFixed(1)}% with ${txCount} tx (>70%).`);
    }
    const unique = num(h1tx.unique);
    if (unique !== null && unique < 10) {
      score += 10;
      reasons.push(`H1 unique traders are low: ${unique} with ${txCount} tx (<10).`);
    }
  }

  const hardFlag =
    reserve !== null &&
    reserve < POLICY.triage.hardFlagReserveUsd &&
    vol !== null &&
    reserve > 0 && vol > POLICY.triage.hardFlagVolumeMultiple * reserve;

  if (hardFlag) {
    reasons.push(`Hard flag: reserve ${fmtUsd(reserve)} < $1K and 24h volume ${fmtUsd(vol)} > ${POLICY.triage.hardFlagVolumeMultiple}x reserve.`);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  return { score, reasons, hardFlag };
}

async function investigate(source, pool, deadline) {
  const ev = {};
  const baseMint = pool?.baseMint;
  const poolAddress = pool?.poolAddress;
  const expired = () => Date.now() >= deadline;
  const cgSource = (p) => `CoinGecko GET ${p}`;
  const rpcSource = (m) => `Solana RPC ${m}`;

  {
    const p = `/onchain/networks/solana/tokens/${encodeURIComponent(baseMint || '')}`;
    const src = cgSource(p);
    if (!baseMint) {
      ev.token = { ok: false, status: 0, data: null, error: 'missing baseMint', source: src };
    } else if (expired()) {
      ev.token = { ok: false, status: 0, data: null, error: 'deadline exceeded', source: src };
    } else {
      try {
        const r = await source.cg(p);
        ev.token = {
          ok: !!r?.ok,
          status: r?.status ?? 0,
          data: r?.body?.data ?? r?.body ?? null,
          error: r?.error,
          source: src
        };
      } catch (err) {
        ev.token = { ok: false, status: 0, data: null, error: err?.message || String(err), source: src };
      }
    }
  }

  {
    const p = `/onchain/networks/solana/tokens/${encodeURIComponent(baseMint || '')}/pools`;
    const src = cgSource(p);
    if (!baseMint) {
      ev.tokenPools = { ok: false, status: 0, data: null, error: 'missing baseMint', source: src };
    } else if (expired()) {
      ev.tokenPools = { ok: false, status: 0, data: null, error: 'deadline exceeded', source: src };
    } else {
      try {
        const r = await source.cg(p);
        ev.tokenPools = {
          ok: !!r?.ok,
          status: r?.status ?? 0,
          data: r?.body?.data ?? r?.body ?? null,
          error: r?.error,
          source: src
        };
      } catch (err) {
        ev.tokenPools = { ok: false, status: 0, data: null, error: err?.message || String(err), source: src };
      }
    }
  }

  {
    const p = `/onchain/networks/solana/pools/${encodeURIComponent(poolAddress || '')}/trades`;
    const src = cgSource(p);
    if (!poolAddress) {
      ev.trades = { ok: false, status: 0, data: null, error: 'missing poolAddress', source: src };
    } else if (expired()) {
      ev.trades = { ok: false, status: 0, data: null, error: 'deadline exceeded', source: src };
    } else {
      try {
        const r = await source.cg(p);
        ev.trades = {
          ok: !!r?.ok,
          status: r?.status ?? 0,
          data: r?.body?.data ?? r?.body ?? null,
          error: r?.error,
          source: src
        };
      } catch (err) {
        ev.trades = { ok: false, status: 0, data: null, error: err?.message || String(err), source: src };
      }
    }
  }

  {
    const method = 'getAccountInfo';
    const params = [baseMint, { encoding: 'jsonParsed' }];
    const src = rpcSource(method);
    if (!baseMint) {
      ev.rpcMint = { ok: false, status: 0, data: null, error: 'missing baseMint', source: src };
    } else if (expired()) {
      ev.rpcMint = { ok: false, status: 0, data: null, error: 'deadline exceeded', source: src };
    } else {
      try {
        const r = await source.rpc(method, params);
        const info = r?.result?.value?.data?.parsed?.info;
        let data = null;
        let ok = false;
        let error = r?.error;
        if (r?.ok && info) {
          data = {
            mintAuthority: info.mintAuthority ?? null,
            freezeAuthority: info.freezeAuthority ?? null,
            supply: num(info.supply),
            decimals: num(info.decimals),
            slot: r?.result?.context?.slot ?? r?.slot ?? null
          };
          ok = true;
          error = undefined;
        } else if (r?.ok) {
          error = 'malformed mint payload';
        }
        ev.rpcMint = { ok, status: r?.status ?? 0, data, error, source: src };
      } catch (err) {
        ev.rpcMint = { ok: false, status: 0, data: null, error: err?.message || String(err), source: src };
      }
    }
  }

  {
    const method = 'getTokenLargestAccounts';
    const params = [baseMint];
    const src = rpcSource(method);
    if (!baseMint) {
      ev.rpcLargest = { ok: false, status: 0, data: null, error: 'missing baseMint', source: src };
    } else if (expired()) {
      ev.rpcLargest = { ok: false, status: 0, data: null, error: 'deadline exceeded', source: src };
    } else {
      try {
        const r = await source.rpc(method, params);
        const arr = r?.result?.value;
        let data = null;
        let ok = false;
        let error = r?.error;
        if (r?.ok && Array.isArray(arr)) {
          const decimals = ev.rpcMint?.data?.decimals ?? null;
          const supply = ev.rpcMint?.data?.supply ?? null;
          let sum = 0;
          for (const v of arr.slice(0, 10)) {
            const ui = num(v?.uiAmount);
            if (ui !== null) {
              sum += ui;
            } else {
              const amt = num(v?.amount);
              if (amt !== null && decimals !== null) sum += amt / Math.pow(10, decimals);
            }
          }
          let top10Share = null;
          if (supply !== null && decimals !== null && supply > 0) {
            const total = supply / Math.pow(10, decimals);
            if (total > 0) top10Share = sum / total;
          }
          data = {
            top10Share,
            accounts: arr.slice(0, 10).map((v) => ({
              address: v?.address ?? null,
              uiAmount: num(v?.uiAmount),
              amount: v?.amount ?? null
            })),
            supply,
            decimals,
            slot: r?.result?.context?.slot ?? r?.slot ?? null
          };
          ok = true;
          error = top10Share === null ? 'top10 share unavailable (supply/decimals missing)' : undefined;
        } else if (r?.ok) {
          error = 'malformed largest accounts payload';
        }
        ev.rpcLargest = { ok, status: r?.status ?? 0, data, error, source: src };
      } catch (err) {
        ev.rpcLargest = { ok: false, status: 0, data: null, error: err?.message || String(err), source: src };
      }
    }
  }

  if (config.CG_PLAN === 'analyst' && baseMint) {
    const p = `/onchain/networks/solana/tokens/${encodeURIComponent(baseMint)}/top_holders`;
    const src = cgSource(p);
    if (expired()) {
      ev.topHolders = { ok: false, status: 0, data: null, error: 'deadline exceeded', source: src };
    } else {
      try {
        const r = await source.cg(p);
        ev.topHolders = {
          ok: !!r?.ok,
          status: r?.status ?? 0,
          data: r?.body?.data ?? r?.body ?? null,
          error: r?.error,
          source: src
        };
      } catch (err) {
        ev.topHolders = { ok: false, status: 0, data: null, error: err?.message || String(err), source: src };
      }
    }
  }

  return ev;
}

function briefText(pool, triage, decision) {
  const verdict = decision?.verdict || 'WATCH';
  const name = pool?.name || shortAddr(pool?.poolAddress) || 'Pool';
  const flags = (decision?.evidence || []).filter((e) => e.severity === 'flag');
  const warns = (decision?.evidence || []).filter((e) => e.severity === 'warn');
  const missing = decision?.missing || [];

  let first;
  if (flags.length) {
    first = `Lookout marked ${name} FLAG because ${flags[0].claim}`;
  } else if (warns.length) {
    first = `Lookout marked ${name} WATCH because ${warns[0].claim}`;
  } else if (missing.length) {
    first = `Lookout marked ${name} WATCH because ${missing.join(', ')} could not be verified`;
  } else {
    first = `Lookout marked ${name} CLEAR because no hard flags or warnings were found`;
  }
  if (!/[.!?]$/.test(first)) first += '.';

  const parts = [first];
  if (pool?.reserveUsd && !/reserve/i.test(first)) {
    parts.push(`Reserve is ${fmtUsd(pool.reserveUsd)} with 24h volume ${fmtUsd(pool.volume24hUsd)}.`);
  }
  if (pool?.priceChange?.h1 !== null && pool?.priceChange?.h1 !== undefined) {
    parts.push(
      `H1 price change is ${fmtPct(pool.priceChange.h1)} and H1 trade flow is ` +
      `${pool?.tx?.h1?.buys ?? 'n/a'} buys / ${pool?.tx?.h1?.sells ?? 'n/a'} sells.`
    );
  }
  if (triage?.score !== null && triage?.score !== undefined) {
    parts.push(`Triage score is ${triage.score}/100.`);
  }
  return parts.slice(0, 4).join(' ');
}



function decideVerdict(pool, triage, ev) {
  const evidence = [];
  const missing = [];
  let hardFlag = false;
  let warnings = false;

  function add(claim, value, source, severity) {
    evidence.push({
      claim,
      value: value === undefined ? null : value,
      source: source || 'unknown',
      severity
    });
  }

  const feedName = (pool?.feeds && pool.feeds[0]) || pool?.feed || 'newPools';
  // Rechecks carry snapshotSource: figures come from the fresh token-pools
  // snapshot, not the historical discovery feed in feeds[].
  const poolSource = pool?.snapshotSource || (feedName === 'megafilter'
    ? 'CoinGecko GET /onchain/pools/megafilter (Analyst filtered discovery snapshot: reserve>=$5k, 24h volume>=$1k, pool age<=72h)'
    : `CoinGecko GET /onchain/networks/solana/${feedName === 'trendingPools' ? 'trending_pools' : 'new_pools'} (discovery snapshot)`);
  const rpcMintSource = ev?.rpcMint?.source || 'Solana RPC getAccountInfo';
  const rpcLargestSource = ev?.rpcLargest?.source || 'Solana RPC getTokenLargestAccounts';
  const tradesSource = ev?.trades?.source || `CoinGecko GET /onchain/networks/solana/pools/${pool?.poolAddress || ''}/trades`;
  const tokenPoolsSource = ev?.tokenPools?.source || `CoinGecko GET /onchain/networks/solana/tokens/${pool?.baseMint || ''}/pools`;

  const mintData = ev?.rpcMint?.ok ? ev.rpcMint.data : null;
  const mintAvailable = !!(mintData && Object.prototype.hasOwnProperty.call(mintData, 'mintAuthority'));
  if (!mintAvailable) {
    missing.push('mintAuthority');
    add('Mint authority could not be read.', ev?.rpcMint?.error || 'missing RPC result', rpcMintSource, 'nodata');
  } else {
    const active = mintData.mintAuthority !== null && mintData.mintAuthority !== undefined;
    if (active) {
      const age = num(pool?.ageMin);
      if (age !== null && age < 1440) {
        hardFlag = true;
        add(`Mint authority is still active on a pool aged ${age.toFixed(1)} minutes (<24h).`, shortAddr(mintData.mintAuthority), rpcMintSource, 'flag');
      } else {
        warnings = true;
        add(
          `Mint authority is still active${age !== null ? ` on a pool aged ${age.toFixed(1)} minutes` : ''}.`,
          shortAddr(mintData.mintAuthority),
          rpcMintSource,
          'warn'
        );
      }
    } else {
      add('Mint authority is revoked.', 'none', rpcMintSource, 'ok');
    }
  }

  const freezeAvailable = !!(mintData && Object.prototype.hasOwnProperty.call(mintData, 'freezeAuthority'));
  if (!freezeAvailable) {
    missing.push('freezeAuthority');
    add('Freeze authority could not be read.', ev?.rpcMint?.error || 'missing RPC result', rpcMintSource, 'nodata');
  } else {
    const active = mintData.freezeAuthority !== null && mintData.freezeAuthority !== undefined;
    if (active) {
      hardFlag = true;
      add('Freeze authority is still active.', shortAddr(mintData.freezeAuthority), rpcMintSource, 'flag');
    } else {
      add('Freeze authority is revoked.', 'none', rpcMintSource, 'ok');
    }
  }

  const reserve = num(pool?.reserveUsd);
  const vol = num(pool?.volume24hUsd);
  let reserveHard = false;
  if (reserve === null || reserve === 0) {
    missing.push('reserveDepth');
    add('Pool reserve is reported as $0 or missing (bonding-curve venues report $0); depth not scored.', 'no reserve data', poolSource, 'nodata');
  } else {
    const ratio = (vol !== null && reserve > 0) ? vol / reserve : null;
    reserveHard =
      reserve < POLICY.triage.hardFlagReserveUsd &&
      vol !== null &&
      reserve > 0 && vol > POLICY.triage.hardFlagVolumeMultiple * reserve;

    if (reserveHard) {
      hardFlag = true;
      add(
        `Reserve is ${fmtUsd(reserve)} with 24h volume ${fmtUsd(vol)} (${ratio !== null ? `${ratio.toFixed(1)}x` : 'n/a'} reserve).`,
        fmtUsd(reserve),
        poolSource,
        'flag'
      );
    } else if (reserve < POLICY.decide.minReserveClearUsd) {
      warnings = true;
      add(`Reserve depth is below $5K: ${fmtUsd(reserve)}.`, fmtUsd(reserve), poolSource, 'warn');
    } else {
      add(`Reserve depth is ${fmtUsd(reserve)}.`, fmtUsd(reserve), poolSource, 'ok');
    }
  }

  const volRatio = (reserve !== null && reserve > 0 && vol !== null) ? vol / reserve : null;
  if (!reserveHard && volRatio !== null && volRatio > POLICY.decide.volumeReserveFlag) {
    hardFlag = true;
    add(`24h volume is ${volRatio.toFixed(1)}x pool reserve (>25x): turnover far beyond depth.`, `${volRatio.toFixed(1)}x`, poolSource, 'flag');
  } else if (!reserveHard && volRatio !== null && volRatio > POLICY.decide.volumeReserveWarn) {
    warnings = true;
    add(`24h volume is ${volRatio.toFixed(1)}x pool reserve (>8x).`, `${volRatio.toFixed(1)}x`, poolSource, 'warn');
  }

  const h1 = pool?.tx?.h1 || {};
  const buys = num(h1.buys);
  const sells = num(h1.sells);
  const tradeFlowAvailable = buys !== null && sells !== null;
  if (!tradeFlowAvailable) {
    missing.push('tradeFlow');
    add('H1 buy/sell counts are missing.', 'no h1 tx counts', poolSource, 'nodata');
  } else {
    const txCount = buys + sells;
    if (txCount > 0 && txCount >= 20) {
      const sellRatio = sells / txCount;
      if (sellRatio > POLICY.decide.sellRatioFlag) {
        hardFlag = true;
        add(
          `H1 sell ratio is ${(sellRatio * 100).toFixed(1)}% with ${txCount} tx (>85%).`,
          `${(sellRatio * 100).toFixed(1)}%`,
          poolSource,
          'flag'
        );
      } else {
        add(
          `H1 trade flow is ${buys} buys / ${sells} sells; sell ratio ${(sellRatio * 100).toFixed(1)}%.`,
          `${buys}/${sells}`,
          poolSource,
          'ok'
        );
      }
    } else {
      missing.push('tradeFlowSample');
      add(
        `H1 trade flow is ${buys} buys / ${sells} sells (${txCount} tx; ratio checks need 20+, sample too thin to clear).`,
        `${buys}/${sells}`,
        poolSource,
        'nodata'
      );
    }
  }

  const top10 = ev?.rpcLargest?.ok ? num(ev.rpcLargest?.data?.top10Share) : null;
  if (top10 === null) {
    missing.push('concentration');
    add('Largest-10 token-account share could not be computed.', ev?.rpcLargest?.error || 'missing supply/decimals', rpcLargestSource, 'nodata');
  } else if (top10 > POLICY.decide.top10ShareFlag) {
    hardFlag = true;
    add(`Largest 10 token accounts hold ${(top10 * 100).toFixed(1)}% of supply (>80%).`, `${(top10 * 100).toFixed(1)}%`, rpcLargestSource, 'flag');
  } else if (top10 > POLICY.decide.top10ShareWarn) {
    warnings = true;
    add(`Largest 10 token accounts hold ${(top10 * 100).toFixed(1)}% of supply (>50%).`, `${(top10 * 100).toFixed(1)}%`, rpcLargestSource, 'warn');
  } else {
    add(`Largest 10 token accounts hold ${(top10 * 100).toFixed(1)}% of supply.`, `${(top10 * 100).toFixed(1)}%`, rpcLargestSource, 'ok');
  }

  const tradeData = Array.isArray(ev?.trades?.data)
    ? ev.trades.data
    : (Array.isArray(ev?.trades?.body?.data) ? ev.trades.body.data : null);
  if (tradeData && tradeData.length) {
    const sample = tradeData.slice(0, 30);
    const counts = new Map();
    let maxCount = 0;
    let maxKey = null;

    for (const t of sample) {
      const a = t?.attributes || t;
      let size = num(a?.volume_in_usd);
      if (size === null) size = num(a?.from_token_amount);
      if (size === null) size = num(a?.to_token_amount);
      if (size === null) continue;
      const key = size.toFixed(6);
      const c = (counts.get(key) || 0) + 1;
      counts.set(key, c);
      if (c > maxCount) {
        maxCount = c;
        maxKey = key;
      }
    }

    const sampled = sample.length;
    if (sampled >= 5 && maxCount / sampled >= POLICY.decide.repeatedTradeShareWarn) {
      warnings = true;
      add(
        `Repeated identical trade sizes observed: ${maxCount} of ${sampled} sampled trades used size ${maxKey}.`,
        `${maxCount}/${sampled}`,
        tradesSource,
        'warn'
      );
    }
  }

  if (
    volRatio !== null &&
    volRatio > POLICY.decide.volumeReserveWarn &&
    Array.isArray(ev?.tokenPools?.data) &&
    pool?.reserveUsd !== null &&
    pool?.reserveUsd !== undefined
  ) {
    let totalReserve = 0;
    for (const p of ev.tokenPools.data) {
      const r = num(p?.attributes?.reserve_in_usd);
      if (r !== null) totalReserve += r;
    }
    if (totalReserve > 0) {
      const share = pool.reserveUsd / totalReserve;
      if (share < 0.10) {
        warnings = true;
        add(
          `Pool holds ${(share * 100).toFixed(1)}% of the token's total pool reserve while volume/reserve is ${volRatio.toFixed(1)}x.`,
          `${(share * 100).toFixed(1)}%`,
          tokenPoolsSource,
          'warn'
        );
      }
    }
  }

  const tokAttr = ev?.token?.ok ? (ev.token.data?.attributes || null) : null;
  if (tokAttr) {
    add(
      tokAttr.coingecko_coin_id
        ? `Token is listed on CoinGecko as ${tokAttr.name} (${tokAttr.symbol}), coin id ${tokAttr.coingecko_coin_id}.`
        : `Token ${tokAttr.name} (${tokAttr.symbol}) has no CoinGecko coin listing.`,
      tokAttr.symbol || 'unknown',
      ev.token.source,
      'ok'
    );
  } else {
    add('Token identity could not be read from CoinGecko.', ev?.token?.error || 'no token data', ev?.token?.source || 'CoinGecko token endpoint', 'nodata');
  }
  if (Array.isArray(ev?.tokenPools?.data) && ev.tokenPools.data.length) {
    let totalReserve = 0;
    for (const p of ev.tokenPools.data) { const r = num(p?.attributes?.reserve_in_usd); if (r !== null) totalReserve += r; }
    add(
      `Token trades in ${ev.tokenPools.data.length} pools on CoinGecko; combined reserve ${fmtUsd(totalReserve)}.`,
      `${ev.tokenPools.data.length} pools`,
      tokenPoolsSource,
      'ok'
    );
  }

  if (ev?.topHolders?.ok && ev.topHolders.data) {
    const holders = Array.isArray(ev.topHolders.data) ? ev.topHolders.data : (ev.topHolders.data.holders || []);
    let share = null;
    if (Array.isArray(holders) && holders.length) {
      share = holders.slice(0, 10).reduce((acc, h) => {
        const v = num(h?.attributes?.percentage ?? h?.percentage ?? h?.share);
        return v === null ? acc : acc + (v > 1 ? v / 100 : v);
      }, 0);
      if (share === 0) share = null;
    }
    if (share !== null) {
      if (share > POLICY.decide.top10ShareFlag) hardFlag = true;
      else if (share > POLICY.decide.top10ShareWarn) warnings = true;
      add(
        `CoinGecko top holders: largest 10 hold ${(share * 100).toFixed(1)}% (Analyst endpoint).`,
        `${(share * 100).toFixed(1)}%`,
        ev.topHolders.source,
        share > POLICY.decide.top10ShareFlag ? 'flag' : (share > POLICY.decide.top10ShareWarn ? 'warn' : 'ok')
      );
      const mi = missing.indexOf('concentration');
      if (mi !== -1) missing.splice(mi, 1);
    } else {
      add('CoinGecko top_holders returned data in an unrecognised shape; not scored.', 'unparsed', ev.topHolders.source, 'nodata');
    }
  }

  const sources = [ev?.token, ev?.tokenPools, ev?.trades, ev?.rpcMint, ev?.rpcLargest];
  const okCount = sources.filter((s) => s && s.ok).length;
  let confidence = okCount === 5 ? 'high' : (okCount >= 3 ? 'medium' : 'low');
  if (hardFlag && confidence === 'low') confidence = 'medium';

  let verdict;
  if (hardFlag) verdict = 'FLAG';
  else if (warnings || missing.length > 0) verdict = 'WATCH';
  else verdict = 'CLEAR';

  return { verdict, confidence, evidence, missing };
}

// ============================================================================
// Lookout — Part 2: state, persistence, patrol engine, HTTP server, boot
// Zero-dependency Node.js (CommonJS). Appended after Part 1.
// ============================================================================

// ---------------------------------------------------------------------------
// 1. State + stream helper
// ---------------------------------------------------------------------------
const state = {
  startedAt: new Date().toISOString(),
  status: 'idle', // 'idle' | 'patrolling'
  lastRunAt: null,
  runs: [],
  briefs: [],
  watchlist: {},
  stream: []
};

function pushStream(runId, phase, text) {
  try {
    state.stream.push({
      t: new Date().toISOString(),
      runId: runId || null,
      phase: phase || 'system',
      text: String(text == null ? '' : text)
    });
    while (state.stream.length > 300) state.stream.shift();
  } catch (e) { /* never throw from logging */ }
}

// ---------------------------------------------------------------------------
// 2. Persistence (tolerant, atomic-ish, never throws)
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(__dirname, 'data');

function loadState() {
  try {
    const file = path.join(DATA_DIR, 'state.json');
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    if (Array.isArray(parsed.briefs)) state.briefs = parsed.briefs.slice(0, 100);
    if (parsed.watchlist && typeof parsed.watchlist === 'object' && !Array.isArray(parsed.watchlist)) {
      state.watchlist = parsed.watchlist;
    }
    if (Array.isArray(parsed.runs)) state.runs = parsed.runs.slice(0, 20);
    if (typeof parsed.lastRunAt === 'string') state.lastRunAt = parsed.lastRunAt;
  } catch (e) { /* tolerant to corruption */ }
}

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = {
      briefs: (state.briefs || []).slice(0, 100),
      watchlist: state.watchlist || {},
      runs: (state.runs || []).slice(0, 20).map(r => {
        if (!r || typeof r !== 'object') return r;
        const { log, ...rest } = r; // strip heavy audit log from persisted summaries
        return rest;
      })
    };
    const tmp = path.join(DATA_DIR, 'state.json.tmp');
    const dst = path.join(DATA_DIR, 'state.json');
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, dst);
  } catch (e) { /* never throw */ }
}

// ---------------------------------------------------------------------------
// 3. Patrol engine
// ---------------------------------------------------------------------------
let patrolInFlight = false;

async function runPatrol(opts = {}) {
  const mode = opts.mode === 'replay' ? 'replay' : 'live';
  const recorded = opts.recorded;

  if (mode === 'replay' && !recorded) return { ok: false, error: 'no recorded patrol' };
  if (patrolInFlight) return { ok: false, error: 'patrol already running' };

  patrolInFlight = true;
  state.status = 'patrolling';
  if (mode === 'replay' && recorded && recorded.recordedAt) {
    const rt = Date.parse(recorded.recordedAt);
    if (Number.isFinite(rt)) clockOverrideMs = rt;
  }

  const runId = 'run-' + Date.now().toString(36);
  const runBase = runId.replace(/^run-/, '');
  const startedAtIso = new Date().toISOString();
  const startedAtMs = Date.now();
  const deadline = startedAtMs + (Number(RUN_DEADLINE_MS) || 60000);
  const log = Array.isArray(opts.logOverride) ? opts.logOverride : [];
  const source = opts.sourceOverride
    ? opts.sourceOverride
    : (mode === 'replay' ? makeRecordedSource(recorded, log) : makeLiveSource(log));

  let partial = false;
  const briefsForRun = [];

  try {
    pushStream(runId, 'system', `patrol start (${mode})`);

    // ---- SENSE ----
    const feeds = { newPools: 0, trendingPools: 0, megafilter: 0 };
    const megafilter = { attempted: false, ok: false, status: null, count: 0 };
    const poolMap = new Map();
    const paths = [
      ['newPools', '/onchain/networks/solana/new_pools?include=base_token,dex'],
      ['trendingPools', '/onchain/networks/solana/trending_pools?include=base_token,dex']
    ];
    let senseFailed = false;

    function ingest(arr, feedName) {
      let valid = 0;
      for (const raw of arr) {
        let p = null;
        try { p = normalizePool(raw, feedName); } catch (e) { p = null; }
        if (!p || !p.poolAddress || !p.baseMint) continue;
        valid++;
        const existing = poolMap.get(p.poolAddress);
        if (existing) {
          if (!Array.isArray(existing.feeds)) existing.feeds = [];
          if (!existing.feeds.includes(feedName)) existing.feeds.push(feedName);
        } else {
          p.feeds = [feedName];
          poolMap.set(p.poolAddress, p);
        }
      }
      return valid;
    }

    for (const [feedName, pth] of paths) {
      let r = null;
      try { r = await source.cg(pth); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
      const arr = (r && r.ok && r.body && Array.isArray(r.body.data)) ? r.body.data : [];
      const raw = arr.length;
      const valid = ingest(arr, feedName);
      feeds[feedName] = valid;
      const failed = !r || !r.ok;
      if (failed) senseFailed = true;
      pushStream(runId, 'sense', `${feedName}: ${valid} pools${failed ? ' (failed)' : ''}${raw > valid ? ` (${raw - valid} malformed rows skipped)` : ''}`);
    }

    // Optional third feed: Analyst plan, explicit source+plan override, or a
    // replay recording that contains megafilter. Runs after core feeds so a
    // pool already seen keeps its first (truthful) discovery attribution;
    // megafilter-only pools are labelled with the megafilter endpoint. Any
    // failure here (plan, timeout, malformed body, network) degrades to zero
    // pools and never marks the patrol partial.
    const overridePlan = (opts.sourceOverride && opts.planOverride) ? String(opts.planOverride).toLowerCase() : null;
    const recordedHasMega = mode === 'replay' && !opts.sourceOverride && recorded && recorded.responses && Object.keys(recorded.responses).some(k => k.includes('/onchain/pools/megafilter'));
    const attemptMega = overridePlan ? overridePlan === 'analyst' : (mode === 'replay' ? !!recordedHasMega : config.CG_PLAN === 'analyst');
    if (!attemptMega) {
      const msg = (mode === 'replay' && !opts.sourceOverride)
        ? 'megafilter not attempted (not in recording; GET /onchain/pools/megafilter)'
        : 'megafilter not attempted (Analyst plan only; GET /onchain/pools/megafilter)';
      pushStream(runId, 'sense', msg);
    } else if ((deadline - Date.now()) < 20000) {
      pushStream(runId, 'sense', 'megafilter skipped (patrol deadline budget; GET /onchain/pools/megafilter)');
    } else {
      megafilter.attempted = true;
      // Cap the optional megafilter so it cannot consume the 45s patrol
      // deadline. The underlying request may finish and log late; acceptable
      // audit trail.
      const megaTimeoutMs = (opts.sourceOverride && Number(opts.megafilterTimeoutMs) > 0) ? Number(opts.megafilterTimeoutMs) : 4000;
      let r = null;
      let megaTimer = null;
      try {
        r = await Promise.race([
          source.cg(MEGAFILTER_PATH).catch(e => ({ ok: false, status: null, error: String(e && e.message || e) })),
          new Promise(resolve => {
            megaTimer = setTimeout(() => resolve({ ok: false, status: null, error: 'timeout', timedOut: true }), megaTimeoutMs);
          })
        ]);
      } catch (e) {
        r = { ok: false, status: null, error: String(e && e.message || e) };
      } finally {
        if (megaTimer) clearTimeout(megaTimer);
      }
      megafilter.status = typeof r?.status === 'number' ? r.status : (r?.ok ? 200 : null);
      if (r && r.ok && Array.isArray(r.body?.data)) {
        const data = r.body.data;
        const valid = ingest(data, 'megafilter');
        if (data.length > 0 && valid === 0) {
          megafilter.ok = false;
          megafilter.count = 0;
          feeds.megafilter = 0;
          pushStream(runId, 'sense', 'megafilter: 0 pools (optional Analyst feed skipped, GET /onchain/pools/megafilter malformed rows; core feeds unaffected)');
        } else {
          megafilter.ok = true;
          megafilter.count = valid;
          feeds.megafilter = valid;
          const junk = data.length > valid ? ` (${data.length - valid} malformed rows skipped)` : '';
          pushStream(runId, 'sense', `megafilter: ${valid} pools (GET /onchain/pools/megafilter; reserve>=$5k, 24h volume>=$1k, age<=72h)${junk}`);
        }
      } else {
        megafilter.ok = false;
        megafilter.count = 0;
        feeds.megafilter = 0;
        const detail = r?.timedOut ? `timed out after ${megaTimeoutMs}ms` : (!r || !r.ok ? `HTTP ${megafilter.status == null ? 'n/a' : megafilter.status}` : 'malformed body');
        pushStream(runId, 'sense', `megafilter: 0 pools (optional Analyst feed skipped, GET /onchain/pools/megafilter ${detail}; core feeds unaffected)`);
      }
    }

    if (senseFailed) partial = true;
    const pools = Array.from(poolMap.values());
    pushStream(runId, 'sense', `unique pools: ${pools.length}`);

    // ---- TRIAGE ----
    const triaged = pools.map(p => {
      let t = null;
      try { t = triagePool(p); } catch (e) { t = { score: 0, reasons: ['triage error'], hardFlag: false }; }
      return { pool: p, triage: t || { score: 0, reasons: [], hardFlag: false } };
    });
    triaged.sort((a, b) => {
      const ah = a.triage && a.triage.hardFlag ? 1 : 0;
      const bh = b.triage && b.triage.hardFlag ? 1 : 0;
      if (ah !== bh) return bh - ah;
      return (Number(b.triage && b.triage.score) || 0) - (Number(a.triage && a.triage.score) || 0);
    });
    const qualified = triaged.filter(t =>
      t.triage && (t.triage.hardFlag || (typeof t.triage.score === 'number' && t.triage.score > 0))
    );
    const maxInv = Math.max(1, Number(MAX_INVESTIGATE) || 5);
    const candidates = qualified.slice(0, maxInv);
    const deferred = qualified.slice(maxInv, maxInv + 10);
    const skippedCount = Math.max(0, pools.length - candidates.length - deferred.length);
    pushStream(runId, 'triage', `${candidates.length} candidates, ${deferred.length} deferred, ${skippedCount} skipped`);

    // ---- WATCHLIST RECHECK ----
    const candidateSet = new Set(candidates.map(c => c.pool.poolAddress));
    let recheckRaw = [];
    try {
      if (mode === 'live') {
        const cutoff = opts.recheckNow ? Date.now() + 1000 : Date.now() - 10 * 60 * 1000;
        for (const w of Object.values(state.watchlist || {})) {
          if (recheckRaw.length >= 2) break;
          if (!w || !w.poolAddress) continue;
          if (candidateSet.has(w.poolAddress)) continue;
          const last = w.lastChecked ? Date.parse(w.lastChecked) : 0;
          if (!last || last > cutoff) continue;
          recheckRaw.push(w);
        }
      } else if (recorded && Array.isArray(recorded.watchlist)) {
        recheckRaw = recorded.watchlist
          .filter(w => w && w.poolAddress && !candidateSet.has(w.poolAddress))
          .slice(0, 2);
      }
    } catch (e) { recheckRaw = []; }

    const recheckPools = [];
    for (const w of recheckRaw) {
      // Fresh snapshot or no recheck: never re-decide on stale market data.
      let fresh = null;
      try {
        const p = `/onchain/networks/solana/tokens/${encodeURIComponent(w.baseMint || '')}/pools`;
        const r = await source.cg(p);
        const arr = (r && r.ok && r.body && Array.isArray(r.body.data)) ? r.body.data : [];
        const raw = arr.find(x => (x?.attributes?.address || '') === w.poolAddress);
        if (raw) fresh = normalizePool(raw, 'recheck');
      } catch (e) { fresh = null; }
      if (!fresh || !fresh.baseMint) {
        pushStream(runId, 'triage', `recheck of ${w.name || w.poolAddress} skipped: fresh snapshot unavailable, previous verdict ${w.verdict || 'WATCH'} kept`);
        continue;
      }
      fresh.feeds = Array.isArray(w.feeds) ? w.feeds : [];
      fresh.snapshotSource = `CoinGecko GET /onchain/networks/solana/tokens/${w.baseMint}/pools (fresh recheck snapshot)`;
      let t = null;
      try { t = triagePool(fresh); } catch (e) { t = { score: 0, reasons: [], hardFlag: false }; }
      recheckPools.push({
        pool: fresh, triage: t, recheck: true, previousVerdict: w.verdict || null,
        previous: {
          verdict: w.verdict || null,
          reserveUsd: Number(w.reserveUsd) || null,
          volume24hUsd: Number(w.volume24hUsd) || null,
          checkedAt: w.lastChecked || null
        }
      });
    }

    const remainingBudget = Math.max(0, maxInv - recheckPools.length);
    const selectedNew = candidates.slice(0, remainingBudget).map(c => ({
      pool: c.pool, triage: c.triage, recheck: false, previousVerdict: null
    }));
    const selected = [...recheckPools, ...selectedNew];
    pushStream(runId, 'triage', `selected ${selected.length} for investigation (${recheckPools.length} recheck)`);

    // ---- INVESTIGATE + DECIDE ----
    let briefIndex = 0;
    const nowIso = () => new Date().toISOString();

    for (const item of selected) {
      if (Date.now() >= deadline) {
        partial = true;
        pushStream(runId, 'system', 'deadline hit, stopping investigation');
        break;
      }
      const { pool, triage, recheck, previousVerdict } = item;

      pushStream(runId, 'investigate', `investigating ${pool.name || pool.poolAddress}`);
      let ev = null;
      try { ev = await investigate(source, pool, deadline); }
      catch (e) { ev = { error: String(e && e.message || e) }; }
      if (Date.now() > deadline) partial = true;

      let decision;
      try { decision = decideVerdict(pool, triage, ev); }
      catch (e) {
        decision = { verdict: 'WATCH', confidence: 'low', evidence: [], missing: ['decide failed'] };
      }
      const verdict = decision.verdict || 'CLEAR';
      pushStream(runId, 'decide', `${pool.name || pool.poolAddress} -> ${verdict} (confidence ${decision.confidence})`);

      let text = '';
      try { text = briefText(pool, triage, decision); }
      catch (e) { text = `${pool.poolAddress}: ${verdict}`; }

      const escalated = !!(recheck && previousVerdict && previousVerdict !== verdict);

      const brief = {
        id: `brief-${runBase}-${String(briefIndex++).padStart(2, '0')}`,
        runId,
        filedAt: nowIso(),
        mode,
        pool: {
          poolAddress: pool.poolAddress,
          name: pool.name,
          dexId: pool.dexId,
          baseMint: pool.baseMint,
          reserveUsd: pool.reserveUsd,
          volume24hUsd: pool.volume24hUsd,
          ageMin: pool.ageMin,
          feeds: Array.isArray(pool.feeds) ? pool.feeds : []
        },
        triage: {
          score: triage.score,
          reasons: Array.isArray(triage.reasons) ? triage.reasons : [],
          hardFlag: !!triage.hardFlag
        },
        verdict,
        confidence: decision.confidence || 'low',
        evidence: Array.isArray(decision.evidence) ? decision.evidence : [],
        missing: Array.isArray(decision.missing) ? decision.missing : [],
        text,
        recheck: !!recheck,
        previousVerdict: previousVerdict || null,
        previous: item.previous || null,
        escalated
      };
      briefsForRun.push(brief);

      // ---- WATCHLIST UPDATE (live only; replay must not mutate persistence) ----
      if (mode === 'live') {
        try {
          if (verdict === 'WATCH') {
            const prev = state.watchlist[pool.poolAddress] || {};
            state.watchlist[pool.poolAddress] = {
              poolAddress: pool.poolAddress,
              name: pool.name,
              dexId: pool.dexId,
              baseMint: pool.baseMint,
              quoteMint: pool.quoteMint,
              reserveUsd: pool.reserveUsd,
              fdvUsd: pool.fdvUsd,
              volume24hUsd: pool.volume24hUsd,
              priceChange: pool.priceChange,
              tx: pool.tx,
              createdAt: pool.createdAt,
              ageMin: pool.ageMin,
              feeds: pool.feeds,
              verdict,
              lastChecked: nowIso(),
              firstSeen: prev.firstSeen || nowIso()
            };
          } else if (verdict === 'FLAG' || verdict === 'CLEAR') {
            delete state.watchlist[pool.poolAddress];
          }
        } catch (e) { /* never break patrol over watchlist */ }
      }
    }

    // ---- FILE ----
    if (briefsForRun.length) {
      state.briefs = [...briefsForRun, ...state.briefs].slice(0, 100);
    }
    const finishedAt = nowIso();
    const durationMs = Date.now() - startedAtMs;
    const summary = {
      id: runId,
      mode,
      startedAt: startedAtIso,
      finishedAt,
      durationMs,
      feeds,
      megafilter,
      candidates: candidates.map(c => ({
        poolAddress: c.pool.poolAddress,
        name: c.pool.name,
        score: c.triage.score,
        hardFlag: !!c.triage.hardFlag,
        reasons: Array.isArray(c.triage.reasons) ? c.triage.reasons : []
      })),
      deferred: deferred.map(c => ({
        poolAddress: c.pool.poolAddress,
        name: c.pool.name,
        score: c.triage.score,
        reasons: Array.isArray(c.triage.reasons) ? c.triage.reasons : []
      })),
      skippedCount,
      briefIds: briefsForRun.map(b => b.id),
      log,
      policyVersion: POLICY.version,
      partial
    };

    state.runs = [summary, ...state.runs].slice(0, 20);
    if (mode === 'live') {
      state.lastRunAt = finishedAt;
      saveState();
    }
    state.status = 'idle';
    pushStream(runId, 'file', `run complete: ${briefsForRun.length} briefs`);
    return { ok: true, run: summary };
  } catch (e) {
    const msg = String(e && e.message || e);
    pushStream(runId, 'system', `run failed: ${msg}`);
    state.status = 'idle';
    return { ok: false, error: msg };
  } finally {
    patrolInFlight = false;
    clockOverrideMs = null;
    if (state.status !== 'idle') state.status = 'idle';
  }
}

// ---------------------------------------------------------------------------
// 4. Replay verification
// ---------------------------------------------------------------------------
async function runReplay() {
  let recorded = null;
  try {
    const file = path.join(DATA_DIR, 'recorded-patrol.json');
    const raw = fs.readFileSync(file, 'utf8');
    recorded = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: 'no recorded patrol shipped' };
  }

  const result = await runPatrol({ mode: 'replay', recorded });
  if (!result || !result.ok) {
    return result || { ok: false, error: 'replay patrol failed' };
  }
  const run = result.run;
  const actualOrder = (run.candidates || []).map(c => c.poolAddress);
  const expectedOrder = (recorded.expected && Array.isArray(recorded.expected.candidateOrder))
    ? recorded.expected.candidateOrder
    : [];
  const expectedVerdicts = (recorded.expected && recorded.expected.verdicts) || {};

  const actualVerdicts = {};
  for (const b of state.briefs) {
    if (b && b.runId === run.id && b.pool && b.pool.poolAddress) {
      actualVerdicts[b.pool.poolAddress] = b.verdict;
    }
  }

  const orderMatch = JSON.stringify(actualOrder) === JSON.stringify(expectedOrder);
  let verdictsMatch = true;
  for (const k of Object.keys(expectedVerdicts)) {
    if (actualVerdicts[k] !== expectedVerdicts[k]) { verdictsMatch = false; break; }
  }

  return {
    ok: true,
    match: !!(orderMatch && verdictsMatch),
    details: { expectedOrder, actualOrder, expectedVerdicts, actualVerdicts },
    runId: run.id
  };
}

// ---------------------------------------------------------------------------
// 5. Recording capture helper
// ---------------------------------------------------------------------------
// Key format MUST match makeRecordedSource:
//   cg  -> keyed by path string (e.g. '/onchain/networks/solana/new_pools?...')
//   rpc -> keyed by method + ' ' + JSON.stringify(params)
async function captureRecording() {
  const responses = {};
  const log = [];
  const base = makeLiveSource(log);

  const wrapped = {
    cg: async (p) => {
      const r = await base.cg(p);
      try { responses[p] = { ok: !!r.ok, status: r.status, body: r.body }; } catch (e) {}
      return r;
    },
    rpc: async (m, params) => {
      const r = await base.rpc(m, params);
      try { responses[m + ' ' + JSON.stringify(params)] = { ok: !!r.ok, result: r.result, slot: r.slot }; } catch (e) {}
      return r;
    }
  };

  const savedWatchlist = state.watchlist;
  state.watchlist = {};
  let result;
  try {
    result = await runPatrol({ mode: 'live', sourceOverride: wrapped, logOverride: log });
  } finally {
    state.watchlist = savedWatchlist;
  }
  if (!result || !result.ok) throw new Error((result && result.error) || 'capture patrol failed');

  const run = result.run;
  const candidateOrder = (run.candidates || []).map(c => c.poolAddress);
  const verdicts = {};
  for (const b of state.briefs) {
    if (b && b.runId === run.id && b.pool && b.pool.poolAddress) {
      verdicts[b.pool.poolAddress] = b.verdict;
    }
  }

  const payload = {
    policyVersion: POLICY.version,
    recordedAt: new Date().toISOString(),
    responses,
    expected: { candidateOrder, verdicts }
  };

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = path.join(DATA_DIR, 'recorded-patrol.json.tmp');
    const dst = path.join(DATA_DIR, 'recorded-patrol.json');
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
    fs.renameSync(tmp, dst);
    return { ok: true, path: dst, expected: payload.expected };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// Two-patrol recording: patrol 1 files WATCH briefs, patrol 2 (after a gap)
// rechecks them with fresh snapshots. Replay must reproduce patrol 2,
// including any verdict change and watchlist exit.
async function captureEscalation(gapSec) {
  const responses = {};
  const wrap = () => {
    const log = [];
    const base = makeLiveSource(log);
    return {
      log,
      source: {
        cg: async (p) => { const r = await base.cg(p); try { responses[p] = { ok: !!r.ok, status: r.status, body: r.body }; } catch (e) {} return r; },
        rpc: async (m, params) => { const r = await base.rpc(m, params); try { responses[m + ' ' + JSON.stringify(params)] = { ok: !!r.ok, result: r.result, slot: r.slot }; } catch (e) {} return r; }
      }
    };
  };
  const savedWatchlist = state.watchlist;
  state.watchlist = {};
  try {
    const w1 = wrap();
    const r1 = await runPatrol({ mode: 'live', sourceOverride: w1.source, logOverride: w1.log });
    if (!r1 || !r1.ok) throw new Error('patrol 1 failed');
    const watchlistAfter1 = JSON.parse(JSON.stringify(state.watchlist));
    console.log(`patrol 1 done, watchlist ${Object.keys(watchlistAfter1).length}, waiting ${gapSec}s`);
    await new Promise(r => setTimeout(r, gapSec * 1000));
    const recordedAt = new Date().toISOString();
    const w2 = wrap();
    const r2 = await runPatrol({ mode: 'live', sourceOverride: w2.source, logOverride: w2.log, recheckNow: true });
    if (!r2 || !r2.ok) throw new Error('patrol 2 failed');
    const verdicts = {};
    const escalations = {};
    for (const b of state.briefs) {
      if (b && b.runId === r2.run.id && b.pool) {
        verdicts[b.pool.poolAddress] = b.verdict;
        if (b.recheck) escalations[b.pool.poolAddress] = { from: b.previousVerdict, to: b.verdict, escalated: b.escalated };
      }
    }
    const payload = {
      policyVersion: POLICY.version,
      recordedAt,
      watchlist: Object.values(watchlistAfter1),
      responses,
      expected: {
        candidateOrder: (r2.run.candidates || []).map(c => c.poolAddress),
        verdicts,
        escalations,
        watchlistAfter: Object.keys(state.watchlist).sort()
      }
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const dst = path.join(DATA_DIR, 'recorded-escalation.json');
    fs.writeFileSync(dst + '.tmp', JSON.stringify(payload, null, 2));
    fs.renameSync(dst + '.tmp', dst);
    return { ok: true, path: dst, expected: payload.expected };
  } finally {
    state.watchlist = savedWatchlist;
  }
}

// ---------------------------------------------------------------------------
// 6. HTTP server
// ---------------------------------------------------------------------------
function sendJson(res, code, obj) {
  try {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
  } catch (e) {
    try { res.writeHead(500); res.end(); } catch (_) {}
  }
}

function sendText(res, code, text, type) {
  try {
    res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8' });
    res.end(text);
  } catch (e) { /* ignore */ }
}

let lastManualPatrol = 0;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const p = url.pathname;

    if (req.method === 'GET' && p === '/') {
      try {
        const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
        sendText(res, 200, html, 'text/html; charset=utf-8');
      } catch (e) {
        sendText(res, 404, 'index.html not found');
      }
      return;
    }

    if (req.method === 'GET' && p === '/api/state') {
      const runs = state.runs.slice(0, 5).map((r, i) => {
        if (i === 0 || !r || typeof r !== 'object') return r;
        const { log, ...rest } = r;
        return rest;
      });
      return sendJson(res, 200, {
        status: state.status,
        lastRunAt: state.lastRunAt,
        startedAt: state.startedAt,
        policy: POLICY,
        plan: CG_PLAN,
        hasKey: !!CG_KEY,
        briefs: state.briefs.slice(0, 30),
        runs,
        watchlist: Object.values(state.watchlist || {}),
        stream: state.stream.slice(-80)
      });
    }

    if (req.method === 'POST' && p === '/api/patrol') {
      const now = Date.now();
      if (now - lastManualPatrol < 60000) {
        const retryAfterSec = Math.max(1, Math.ceil((60000 - (now - lastManualPatrol)) / 1000));
        return sendJson(res, 429, { ok: false, error: 'manual patrol rate limited', retryAfterSec });
      }
      lastManualPatrol = now;
      const result = await runPatrol({ mode: 'live' });
      return sendJson(res, result.ok ? 200 : 409, result);
    }

    if (req.method === 'POST' && p === '/api/replay') {
      const result = await runReplay();
      return sendJson(res, 200, result);
    }

    if (req.method === 'GET' && p === '/api/health') {
      const startedMs = Date.parse(state.startedAt);
      const baseMs = Number.isFinite(startedMs) ? startedMs : Date.now();
      const uptimeSec = Math.max(0, Math.floor((Date.now() - baseMs) / 1000));
      return sendJson(res, 200, { ok: true, uptimeSec });
    }

    return sendJson(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    try { sendJson(res, 500, { ok: false, error: String(e && e.message || e) }); } catch (_) {}
  }
});

// ---------------------------------------------------------------------------
// 7. Boot
// ---------------------------------------------------------------------------
if (require.main === module) {
  loadState();

  server.listen(PORT, () => {
    console.log(`Lookout listening on http://localhost:${PORT}`);
  });

  const intervalMin = Math.max(1, Number(PATROL_INTERVAL_MIN) || 15);
  const schedule = setInterval(() => {
    runPatrol({ mode: 'live' }).catch(() => {});
  }, intervalMin * 60 * 1000);
  if (schedule.unref) schedule.unref();

  if (process.argv.includes('--record-escalation')) {
    setTimeout(async () => {
      try {
        const gap = Math.max(0, Number(process.env.RECORD_GAP_SEC) || 120);
        const cap = await captureEscalation(gap);
        console.log('escalation recording captured', JSON.stringify(cap.expected));
      } catch (e) { console.error('escalation capture failed:', e); }
      process.exit(0);
    }, 1500);
  } else if (process.argv.includes('--record')) {
    setTimeout(async () => {
      try {
        const cap = await captureRecording();
        if (cap && cap.ok) console.log('recording captured at', cap.path);
        else console.error('recording capture failed:', cap && cap.error);
      } catch (e) {
        console.error('record mode failed:', e);
      }
      process.exit(0);
    }, 1500);
  } else {
    setTimeout(() => {
      runPatrol({ mode: 'live' }).catch(() => {});
    }, 1500);
  }
}

// ---------------------------------------------------------------------------
// 8. Exports
// ---------------------------------------------------------------------------
module.exports = { POLICY, triagePool, decideVerdict, normalizePool, runPatrol, runReplay, state };
