# SPEC — Lookout: autonomous Solana market patrol agent

Long Tail Hackathon, AI Agents track. Deadline 2026-12-15 23:59 UTC.
Independent project (SolLens is entered in the Analytics track; one project,
one track). Built after 2026-12-01. All English.

## Product in one line
Lookout patrols Solana on its own: it scans new and trending pools, picks
candidates worth a closer look, investigates them across CoinGecko onchain
data and Solana RPC, then files a verdict — FLAG, WATCH, or CLEAR — with
every number traced to the endpoint it came from. No pasted address needed;
the agent decides where to look.

## Why this wins the track lens
- Reliable autonomous action: a fixed patrol loop (sense → triage →
  investigate → decide → file) with an explicit, readable policy. Same
  inputs, same verdict. No LLM in the decision path.
- Grounded answers: every claim in a brief carries its source endpoint;
  missing data is reported as no-data and never scored.
- Auditable: each patrol run writes a decision log — every tool call,
  status, latency, and the evidence each verdict rests on. A judge can
  replay exactly what the agent saw.

## Verified data surface (probed 2026-12-11 with a CoinGecko Demo key)
- GET /onchain/networks/solana/new_pools?include=base_token,dex — 200
- GET /onchain/networks/solana/trending_pools?include=base_token,dex — 200
- GET /onchain/networks/solana/tokens/{mint} — 200
- GET /onchain/networks/solana/tokens/{mint}/pools — 200
- GET /onchain/networks/solana/pools/{pool}/trades — used by sibling project, re-verify in build
- GET .../tokens/{mint}/top_holders and /onchain/pools/megafilter — 401 on
  Demo (Analyst+). Code attempts them only when COINGECKO_PLAN=analyst;
  otherwise holder concentration comes from Solana RPC
  getTokenLargestAccounts. Graceful degradation, labelled in the brief.
- Solana RPC (public mainnet): getAccountInfo (mint/freeze authority,
  supply, decimals), getTokenLargestAccounts (top-10 concentration).

## Agent loop
1. SENSE — fetch new_pools (20) + trending_pools (20); on Analyst also
   megafilter (filtered, up to 20 more; failure degrades, never partial).
   Dedupe by pool address.
2. TRIAGE — score each candidate with cheap signals only (pool age,
   reserve USD, 24h volume/reserve, buy/sell balance, unique traders,
   price-change extremes). Policy thresholds are constants in one POLICY
   object, printed in the UI and README. Pick top 5 by triage score,
   plus any pool that trips a hard flag (e.g. reserve < $1k with volume
   > 20× reserve).
3. INVESTIGATE — per candidate, sequential tool calls, each logged:
   token info, token pools (depth across venues), pool trades (wash
   patterns: repeated same-size trades, one-sided flow), RPC mint
   authority / freeze authority, RPC largest accounts (concentration).
4. DECIDE — deterministic rules produce FLAG / WATCH / CLEAR with an
   evidence list. Each evidence item: claim, value, source endpoint,
   severity. Partial data lowers confidence, never invents a verdict:
   if fewer than 3 evidence sources return, verdict is WATCH (insufficient
   data) and says so.
5. FILE — brief (human-readable) + decision log (JSON) stored in memory
   and data/runs.json; UI streams steps live via polling /api/state.

Patrol runs on boot, then every PATROL_INTERVAL_MIN (default 15), and on
demand via "Run patrol now" (rate-limit guarded: min 60s between runs,
CoinGecko responses cached 60s).

## Stack
Zero-dependency Node 18+ (http + fetch), one server.js, one
public/index.html. No build step: `node server.js` and it runs — judges
reproduce in under a minute. .env.example with empty keys; works with no
key at reduced depth (new/trending pools answered keyless in probing;
token endpoints need a key and degrade to no-data).

## Visual spec (anti-slop: editorial, not neon dashboard)
- Light paper background #FAF9F6, ink #16150F, hairline rules #E3E0D8.
- One accent: signal orange #E4572E for FLAG and the live patrol pulse;
  WATCH amber #B7791F, CLEAR green #2E7D4F — verdict colors only.
- Type: system sans for prose, ui-monospace for every number, address,
  and log line. Three type sizes max per view. 4/8px spacing grid.
- Layout: top bar (wordmark, agent status, last patrol, Run patrol);
  left column = decision stream (timeline of agent steps, mono, live);
  main column = filed briefs as editorial entries (verdict chip, token,
  evidence table with source column). Policy panel collapsible at top.
- No gradients, no glow, no icon circles, no hero. First screen is the
  agent already working.

## 90-second demo arc
0–15s: "Every minute, new Solana pools appear. Most are noise, some are
traps. Lookout patrols them so you don't have to." — live screen, agent
mid-patrol.
15–60s: Run patrol now; stream shows sense → triage picks → investigation
tool calls landing; a FLAG brief files with evidence + sources.
60–90s: open the decision log (every call, status, latency); show policy
thresholds; close on README setup (one command) + "verdicts you can audit".

## Risks / cuts
- CoinGecko rate limits: cache + sequential calls + 60s run guard.
- Render free cold start ~50s: README + submission note say so; patrol
  state seeds on boot so first screen is never empty after wake.
- Cut if time presses: Telegram output, LLM summary. Core loop ships.

## Spec audit fixes (Codex, 2026-12-11) — binding
1. Recorded patrol replay: ship data/recorded-patrol.json (sanitized real
   payloads + failures + timestamps + policy version). "Replay recorded
   patrol" runs the real policy over recorded inputs, keyless, and verifies
   candidate order + verdicts match the recording. Live mode separate.
2. Bounded patrol: max 5 deep investigations per run (hard flags first),
   deferred list filed explicitly; single-flight runner for boot/timer/
   manual; 10s per-request timeout, 45s run deadline; partial filing on
   rate limit/deadline with skipped items named.
3. Verdict precedence: verified hard flag => FLAG regardless of missing
   data. CLEAR only when all mandatory checks (mint authority, freeze
   authority, reserve depth, trade flow) succeeded and passed. Missing
   mandatory evidence => WATCH naming the missing checks. Largest-account
   share labelled "share of supply in largest token accounts", not holder
   concentration.
4. Pools retained by address through triage (grouped by mint only in
   reporting); investigate the exact triggering pool; compare its
   liquidity/turnover against the mint's other pools. Repeated trade sizes
   reported as observed pattern with sample count + window, not "wash".
5. Patrol run is the main screen unit: feeds in, triage picks with
   reasons, skipped/deferred visible. WATCH pools are rechecked on later
   patrols; a verdict change files an escalation brief (persistent agent
   memory across runs, persisted to data/state.json).
