// Edge + replay tests. Run: node test/run-tests.js
'use strict';
const assert = require('node:assert');
const { POLICY, triagePool, decideVerdict, normalizePool, runReplay, runPatrol, state } = require('../server.js');
let pass = 0;
function t(name, fn) { try { fn(); pass++; console.log('ok -', name); } catch (e) { console.log('FAIL -', name, e.message); process.exitCode = 1; } }
async function ta(name, fn) { try { await fn(); pass++; console.log('ok -', name); } catch (e) { console.log('FAIL -', name, e.message); process.exitCode = 1; } }
function poolFixture({ address, mint, name = 'Mock Pool', reserve = '6000', volume = '200000', createdMinAgo = 30, buys = 10, sells = 40, buyers = 5, sellers = 20, h1 = 10 }) {
  return {
    attributes: {
      address,
      name,
      reserve_in_usd: reserve,
      volume_usd: { h24: volume },
      pool_created_at: new Date(Date.now() - createdMinAgo * 60000).toISOString(),
      transactions: { h1: { buys, sells, buyers, sellers } },
      price_change_percentage: { h1 }
    },
    relationships: {
      base_token: { data: { id: 'solana_' + mint } },
      dex: { data: { id: 'raydium' } }
    }
  };
}
function mockSource({ newPools = [], trendingPools = [], megafilterResponse = { ok: false, status: 401, error: 'Unauthorized' } } = {}) {
  const calls = [];
  return {
    calls,
    async cg(path) {
      calls.push(path);
      if (String(path).includes('/onchain/pools/megafilter')) return megafilterResponse;
      if (String(path).includes('/onchain/networks/solana/new_pools')) return { ok: true, status: 200, body: { data: newPools } };
      if (String(path).includes('/onchain/networks/solana/trending_pools')) return { ok: true, status: 200, body: { data: trendingPools } };
      return { ok: false, status: 500, error: 'mock cg failure' };
    },
    async rpc() { return { ok: false, error: 'mock rpc failure' }; }
  };
}

t('normalizePool malformed input', () => {
  const p = normalizePool(null, 'newPools'); assert.ok(p && typeof p === 'object');
  const q = normalizePool({ attributes: { reserve_in_usd: 'abc' }, relationships: {} }, 'newPools');
  assert.strictEqual(q.reserveUsd, null);
});
t('triage empty pool scores 0, no hard flag', () => {
  const r = triagePool({}); assert.strictEqual(r.score, 0); assert.strictEqual(r.hardFlag, false);
});
t('triage hard flag: $500 reserve, $20k volume', () => {
  const r = triagePool({ reserveUsd: 500, volume24hUsd: 20000, ageMin: 10, priceChange: { h1: 400 }, tx: { h1: { buys: 5, sells: 30, unique: 3 } } });
  assert.strictEqual(r.hardFlag, true); assert.ok(r.score > 50);
});
t('triage reserve $0 is not hard flag (bonding curve)', () => {
  const r = triagePool({ reserveUsd: 0, volume24hUsd: 5000, ageMin: 5, priceChange: {}, tx: {} });
  assert.strictEqual(r.hardFlag, false);
});
const cleanPool = { name: 'X / SOL', poolAddress: 'P', baseMint: 'M', reserveUsd: 50000, volume24hUsd: 10000, ageMin: 5000, feeds: ['trendingPools'], tx: { h1: { buys: 40, sells: 35 } } };
const cleanEv = {
  token: { ok: true, source: 'cg token', data: { attributes: { name: 'X', symbol: 'X', coingecko_coin_id: 'x' } } },
  tokenPools: { ok: true, source: 'cg pools', data: [{ attributes: { reserve_in_usd: '50000' } }] },
  trades: { ok: true, source: 'cg trades', data: [] },
  rpcMint: { ok: true, source: 'rpc', data: { mintAuthority: null, freezeAuthority: null } },
  rpcLargest: { ok: true, source: 'rpc', data: { top10Share: 0.2 } }
};
t('decide CLEAR only with all mandatory checks passing', () => {
  const d = decideVerdict(cleanPool, { score: 0 }, cleanEv);
  assert.strictEqual(d.verdict, 'CLEAR'); assert.strictEqual(d.confidence, 'high');
});
t('decide missing mint check blocks CLEAR', () => {
  const ev = JSON.parse(JSON.stringify(cleanEv)); ev.rpcMint = { ok: false, source: 'rpc', error: '429' };
  const d = decideVerdict(cleanPool, { score: 0 }, ev);
  assert.strictEqual(d.verdict, 'WATCH'); assert.ok(d.missing.includes('mintAuthority'));
});
t('decide freeze authority active is FLAG even with missing data', () => {
  const ev = JSON.parse(JSON.stringify(cleanEv));
  ev.rpcMint.data.freezeAuthority = 'SomeAuthority1111111111111111111111111111';
  ev.token = { ok: false, source: 'cg', error: 'timeout' };
  const d = decideVerdict(cleanPool, { score: 0 }, ev);
  assert.strictEqual(d.verdict, 'FLAG');
});
t('decide extreme values do not crash', () => {
  const p = { ...cleanPool, reserveUsd: 1e-9, volume24hUsd: 1e12, tx: { h1: { buys: 0, sells: 100000 } } };
  const d = decideVerdict(p, { score: 100 }, cleanEv);
  assert.strictEqual(d.verdict, 'FLAG');
});
t('decide CLEAR blocked by zero trades + concentration failure (red-team regression)', () => {
  const p = { ...cleanPool, tx: { h1: { buys: 0, sells: 0 } } };
  const ev = JSON.parse(JSON.stringify(cleanEv));
  ev.rpcLargest = { ok: false, source: 'rpc', error: '429' };
  const d = decideVerdict(p, { score: 0 }, ev);
  assert.strictEqual(d.verdict, 'WATCH');
  assert.ok(d.missing.includes('concentration'));
  assert.ok(d.missing.includes('tradeFlowSample'));
});
t('decide unlisted token is context, not a warning', () => {
  const ev = JSON.parse(JSON.stringify(cleanEv));
  ev.token.data.attributes.coingecko_coin_id = null;
  const d = decideVerdict(cleanPool, { score: 0 }, ev);
  assert.strictEqual(d.verdict, 'CLEAR');
});
(async () => {
  // Two-patrol escalation recording: replay patrol 2, assert verdicts + watchlist.
  const fs = require('node:fs'); const path = require('node:path');
  const escFile = path.join(__dirname, '..', 'data', 'recorded-escalation.json');
  if (fs.existsSync(escFile)) {
    const recorded = JSON.parse(fs.readFileSync(escFile, 'utf8'));
    const { runPatrol } = require('../server.js');
    state.watchlist = {};
    for (const w of recorded.watchlist || []) state.watchlist[w.poolAddress] = w;
    const r = await runPatrol({ mode: 'replay', recorded });
    t('escalation replay reproduces patrol-2 verdicts', () => {
      assert.strictEqual(r.ok, true);
      const actual = {};
      for (const b of state.briefs) if (b.runId === r.run.id) actual[b.pool.poolAddress] = b.verdict;
      for (const [k, v] of Object.entries(recorded.expected.verdicts)) assert.strictEqual(actual[k], v, k);
    });
    t('escalation replay rechecks used fresh snapshots (previous recorded)', () => {
      const rechecks = state.briefs.filter(b => b.runId === r.run.id && b.recheck);
      assert.ok(rechecks.length >= 1, 'expected at least one recheck brief');
      for (const b of rechecks) assert.ok(b.previous && b.previous.checkedAt, 'previous snapshot missing');
    });
  } else {
    console.log('skip - no recorded-escalation.json shipped');
  }
  const r = await runReplay();
  t('recorded patrol replay matches expected order + verdicts', () => {
    assert.strictEqual(r.ok, true, JSON.stringify(r).slice(0, 200));
    assert.strictEqual(r.match, true, JSON.stringify(r.details).slice(0, 300));
  });
  await ta('megafilter 401 degrades without partial', async () => {
    const mock = mockSource({ newPools: [poolFixture({ address: 'PoolCaseACore1111111111111111111111111111', mint: 'MintCaseACore1111111111111111111111111111' })],
      megafilterResponse: { ok: false, status: 401, error: 'Unauthorized' } });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'analyst' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.run.partial, false);
    assert.strictEqual(res.run.feeds.megafilter, 0);
    assert.deepStrictEqual(res.run.megafilter, { attempted: true, ok: false, status: 401, count: 0 });
    const briefs = state.briefs.filter(b => b.runId === res.run.id);
    assert.ok(briefs.some(b => b.pool.poolAddress === 'PoolCaseACore1111111111111111111111111111'), 'core pool still investigated');
  });
  await ta('megafilter malformed body degrades without partial', async () => {
    const mock = mockSource({ newPools: [poolFixture({ address: 'PoolCaseBCore1111111111111111111111111111', mint: 'MintCaseBCore1111111111111111111111111111' })],
      megafilterResponse: { ok: true, status: 200, body: { data: 'nope' } } });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'analyst' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.run.partial, false);
    assert.strictEqual(res.run.feeds.megafilter, 0);
    assert.strictEqual(res.run.megafilter.ok, false);
    const briefs = state.briefs.filter(b => b.runId === res.run.id);
    assert.ok(briefs.some(b => b.pool.poolAddress === 'PoolCaseBCore1111111111111111111111111111'), 'core pool still investigated');
  });
  await ta('megafilter pool enters candidates with endpoint source label', async () => {
    const addr = 'PoolCaseCMega1111111111111111111111111111';
    const mock = mockSource({ megafilterResponse: { ok: true, status: 200,
      body: { data: [poolFixture({ address: addr, mint: 'MintCaseCMega1111111111111111111111111111' })] } } });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'analyst' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.run.feeds.megafilter, 1);
    assert.strictEqual(res.run.megafilter.ok, true);
    assert.ok(res.run.candidates.some(c => c.poolAddress === addr), 'megafilter pool is a candidate');
    const brief = state.briefs.find(b => b.runId === res.run.id && b.pool.poolAddress === addr);
    assert.ok(brief, 'brief filed');
    assert.ok(brief.pool.feeds.includes('megafilter'));
    assert.ok(brief.evidence.some(e => String(e.source).includes('/onchain/pools/megafilter')), 'evidence cites megafilter endpoint');
  });
  await ta('megafilter not attempted on demo plan', async () => {
    const mock = mockSource({ newPools: [poolFixture({ address: 'PoolCaseDCore1111111111111111111111111111', mint: 'MintCaseDCore1111111111111111111111111111' })] });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'demo' });
    assert.strictEqual(res.ok, true);
    assert.ok(!mock.calls.some(c => String(c).includes('megafilter')), 'megafilter never requested');
    assert.strictEqual(res.run.megafilter.attempted, false);
    assert.strictEqual(res.run.partial, false);
  });
  await ta('megafilter junk rows degrade without partial', async () => {
    const coreAddr = 'PoolCaseECore1111111111111111111111111111';
    const mock = mockSource({ newPools: [poolFixture({ address: coreAddr, mint: 'MintCaseECore1111111111111111111111111111' })],
      megafilterResponse: { ok: true, status: 200, body: { data: [null, {}] } } });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'analyst' });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.run.megafilter.ok, false);
    assert.strictEqual(res.run.partial, false);
    assert.strictEqual(res.run.feeds.megafilter, 0);
    assert.ok(state.briefs.some(b => b.runId === res.run.id && b.pool.poolAddress === coreAddr), 'core pool still investigated');
  });
  await ta('megafilter mixed rows count valid only', async () => {
    const addr = 'PoolCaseFMega1111111111111111111111111111';
    const mock = mockSource({ megafilterResponse: { ok: true, status: 200,
      body: { data: [poolFixture({ address: addr, mint: 'MintCaseFMega1111111111111111111111111111' }), null] } } });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'analyst' });
    assert.strictEqual(res.run.megafilter.ok, true);
    assert.strictEqual(res.run.feeds.megafilter, 1);
    assert.ok(res.run.candidates.some(c => c.poolAddress === addr));
  });
  await ta('slow megafilter times out without partial', async () => {
    const coreAddr = 'PoolCaseGCore1111111111111111111111111111';
    const slowAddr = 'PoolCaseGMega1111111111111111111111111111';
    const core = poolFixture({ address: coreAddr, mint: 'MintCaseGCore1111111111111111111111111111' });
    const slow = poolFixture({ address: slowAddr, mint: 'MintCaseGMega1111111111111111111111111111' });
    const source = {
      async cg(u) {
        if (u.includes('megafilter')) return new Promise(res => setTimeout(() => res({ ok: true, status: 200, body: { data: [slow] } }), 300));
        if (u.includes('new_pools')) return { ok: true, status: 200, body: { data: [core] } };
        if (u.includes('trending_pools')) return { ok: true, status: 200, body: { data: [] } };
        return { ok: false, status: 500, error: 'mock cg failure' };
      },
      async rpc() { return { ok: false, error: 'mock rpc failure' }; }
    };
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: source, planOverride: 'analyst', megafilterTimeoutMs: 50 });
    assert.strictEqual(res.run.megafilter.ok, false);
    assert.strictEqual(res.run.partial, false);
    assert.ok(state.briefs.some(b => b.runId === res.run.id && b.pool.poolAddress === coreAddr), 'core brief filed');
    assert.ok(!res.run.candidates.some(c => c.poolAddress === slowAddr), 'timed-out pool not a candidate');
  });
  await ta('core failure still marks partial when megafilter also fails', async () => {
    const source = {
      async cg(u) {
        if (u.includes('megafilter')) return { ok: false, status: 401, error: 'Unauthorized' };
        if (u.includes('new_pools')) return { ok: false, status: 500, error: 'mock core failure' };
        if (u.includes('trending_pools')) return { ok: true, status: 200, body: { data: [] } };
        return { ok: false, status: 500, error: 'mock cg failure' };
      },
      async rpc() { return { ok: false, error: 'mock rpc failure' }; }
    };
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: source, planOverride: 'analyst' });
    assert.strictEqual(res.run.partial, true);
  });
  await ta('pool in core and megafilter keeps first-feed attribution', async () => {
    const addr = 'PoolCaseIDup11111111111111111111111111111';
    const fixture = poolFixture({ address: addr, mint: 'MintCaseIDup11111111111111111111111111111' });
    const mock = mockSource({ newPools: [fixture],
      megafilterResponse: { ok: true, status: 200, body: { data: [fixture] } } });
    const res = await runPatrol({ mode: 'replay', recorded: { watchlist: [] }, sourceOverride: mock, planOverride: 'analyst' });
    const brief = state.briefs.find(b => b.runId === res.run.id && b.pool.poolAddress === addr);
    assert.ok(brief, 'brief filed');
    assert.deepStrictEqual(brief.pool.feeds, ['newPools', 'megafilter']);
    assert.ok(brief.evidence.some(e => String(e.source).includes('new_pools')));
    assert.ok(!brief.evidence.some(e => String(e.source).includes('megafilter')), 'snapshot not cited to megafilter');
  });
  t('recheck snapshot source overrides discovery feed citation', () => {
    const src = 'CoinGecko GET /onchain/networks/solana/tokens/M/pools (fresh recheck snapshot)';
    const d = decideVerdict({ ...cleanPool, feeds: ['megafilter'], snapshotSource: src }, { score: 0 }, cleanEv);
    assert.ok(d.evidence.some(e => e.source === src));
    assert.ok(!d.evidence.some(e => String(e.source).includes('megafilter')));
  });
  console.log(`\n${pass} passed`);
})();
