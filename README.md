# Lookout — autonomous Solana market patrol agent

Every minute, new Solana pools appear. Most are noise; some are traps.
Lookout patrols them so you don't have to: it scans new and trending
pools on its own, optionally adds a filtered megafilter feed on Analyst,
decides which ones deserve a closer look, investigates
them across CoinGecko onchain data and Solana RPC, and files a verdict —
**FLAG**, **WATCH**, or **CLEAR** — with every number traced to the
endpoint it came from.

No pasted address. The agent chooses where to look, shows why, and keeps
an audit log of every call it made. WATCH pools stay on a watchlist and
get rechecked on later patrols; if the evidence changes the verdict,
Lookout files an escalation brief.

Built in December 2026 for the Long Tail Hackathon (AI Agents track).

![Patrol view](docs/images/desktop-patrol.png)

## Run it

Requires Node.js 18+. No dependencies, no build step.

```bash
cp .env.example .env   # optional: add a CoinGecko Demo key
node server.js
# open http://localhost:3100
```

The first patrol runs on boot, then every 15 minutes
(`PATROL_INTERVAL_MIN`). "Run patrol now" triggers one manually
(60-second guard). Without any API key the agent still patrols the
discovery feeds; token-level endpoints degrade to no-data and verdicts
say so instead of guessing. Setting `COINGECKO_PLAN=analyst` enables the
megafilter and `top_holders` attempts.

Verify the decision logic without a key or network:

```bash
node test/run-tests.js
```

This replays a recorded real patrol (`data/recorded-patrol.json`,
captured 2026-12-11) through the actual policy and checks that candidate
order and verdicts reproduce exactly. The same replay is available in
the UI ("Replay recorded patrol").

## How the agent works

1. **Sense** — `new_pools` + `trending_pools` for Solana (20 + 20 core
   pools), deduped by pool address across feeds, feeds recorded per pool.
   On Analyst, also `megafilter` (reserve >= $5k, 24h volume >= $1k,
   age <= 72h; up to 20 more). Megafilter is not attempted on Demo/no key;
   below Analyst it returns 401, and any failure or malformed response
   degrades to zero pools, is named in the decision stream, and never
   marks the patrol partial; core feeds are unaffected. The megafilter
   wait is capped at 4s so the optional feed cannot eat the patrol's
   45s deadline.
2. **Triage** — a fixed policy scores every pool on age, reserve depth,
   volume/reserve turnover, price-move extremes, sell pressure, and
   unique traders. Hard flags (e.g. reserve under $1k with 24h volume
   over 20× reserve) jump the queue. Top 5 get investigated; the next
   10 are filed as deferred with reasons; the rest are counted as
   skipped. Nothing disappears silently.
3. **Investigate** — per candidate, sequential tool calls, each logged
   with status and latency: CoinGecko token info, the token's pools
   across venues, recent trades on the triggering pool, Solana RPC mint
   and freeze authority, and largest token accounts.
4. **Decide** — deterministic rules, no LLM in the decision path. A
   verified hard flag (active freeze authority, mint authority active
   on a pool under 24h old, turnover over 25× reserve, largest-10
   accounts over 80% of supply, sell ratio over 85%) means FLAG even if
   other data is missing. CLEAR requires every mandatory check —
   mint authority, freeze authority, reserve depth, trade flow — to
   have succeeded and passed. Missing evidence means WATCH, with the
   missing checks named. Missing data is never scored.
5. **File** — a brief per pool (verdict, confidence, evidence table with
   source column) plus the run's decision log. State persists to
   `data/state.json`; the watchlist carries across restarts.

A patrol is bounded: max 5 deep investigations, 10s per request, 45s
run deadline, single-flight across boot/timer/manual triggers. On rate
limits or deadline expiry it files partial results and names what was
skipped. A typical live patrol takes 7–11 seconds and ~27 API/RPC calls.

## How CoinGecko API is used

CoinGecko's onchain API is the agent's eyes. Endpoints used:

| Endpoint | Used for |
| --- | --- |
| `GET /onchain/networks/solana/new_pools?include=base_token,dex` | Sense: freshest pools |
| `GET /onchain/networks/solana/trending_pools?include=base_token,dex` | Sense: pools gaining attention |
| `GET /onchain/pools/megafilter?page=1&networks=solana&reserve_in_usd_min=5000&h24_volume_usd_min=1000&pool_created_hour_max=72&sort=h24_volume_usd_desc&include=base_token,dex` | Analyst plan only: filtered Solana pools (reserve >= $5k, 24h volume >= $1k, age <= 72h; up to 20 more) |
| `GET /onchain/networks/solana/tokens/{mint}` | Token identity, CoinGecko listing status, FDV, total reserve |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | Depth across venues; is the triggering pool an outlier vs its siblings? |
| `GET /onchain/networks/solana/pools/{pool}/trades` | Recent trade pattern (repeated identical sizes reported as an observed pattern with sample count, not an accusation) |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | Analyst plan only; attempted when `COINGECKO_PLAN=analyst`, otherwise concentration comes from Solana RPC |

Responses are cached 60s server-side to respect rate limits. Every
number in the UI cites its endpoint; the header attributes market data
to the CoinGecko API. With an Analyst key (applied for during the
hackathon), `top_holders` feeds the same concentration rule as the RPC
check — the code attempts it when `COINGECKO_PLAN=analyst`, applies the
same 50%/80% thresholds, and labels the source. `megafilter` is attempted
only when `COINGECKO_PLAN=analyst`; if the key is below Analyst it returns
401, and any failure or malformed response degrades to zero pools, is
named in the decision stream, never marks the patrol partial, and cites
the megafilter endpoint with the filter summary when a pool first appears
there.

## How Solana is used

Solana RPC (public mainnet by default, `SOLANA_RPC_URL` to override) is
the ground truth the market data can't provide:

- `getAccountInfo` (jsonParsed) on the mint: is mint authority revoked?
  Is freeze authority revoked? Supply and decimals. An active freeze
  authority on a brand-new pool is the oldest trap in the book, and only
  the chain can tell you.
- `getTokenLargestAccounts`: share of supply sitting in the largest 10
  token accounts (labelled exactly that — token accounts, not holders,
  since ownership isn't resolved).
- Every brief links the mint and pool to Solscan for one-click
  verification.

## Screenshots

| Patrol + decision stream | Filed briefs with evidence |
| --- | --- |
| ![Patrol](docs/images/desktop-patrol.png) | ![Briefs](docs/images/desktop-briefs.png) |

| Recorded-patrol replay | Mobile |
| --- | --- |
| ![Replay](docs/images/desktop-replay.png) | ![Mobile](docs/images/mobile.png) |

## Limitations, plainly

- Public Solana RPC throttles `getTokenLargestAccounts` (HTTP 429 is
  common); those briefs show the check as no-data rather than inventing
  a concentration figure. A private RPC endpoint fixes it.
- Bonding-curve venues (pump.fun, Meteora DBC) report $0 reserve;
  Lookout treats that as no-data for depth instead of flagging every
  launch.
- Triage thresholds are judgement calls, printed in the UI policy panel
  and in one `POLICY` object in `server.js`. They are tuned for
  catching traps early, not for calling tops.
- The hosted demo runs on a free tier that cold-starts (~50s). The
  first patrol runs on boot, so give it a moment after waking.

## Layout

```
server.js                  agent engine + HTTP API (zero dependencies)
public/index.html          single-file UI
data/recorded-patrol.json  recorded real patrol for keyless replay
test/run-tests.js          edge cases + replay verification
docs/images/               screenshots
```
