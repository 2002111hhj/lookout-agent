# Superteam submission draft — Lookout (AI Agents track)

**Project name:** Lookout — autonomous Solana market patrol agent

**One-liner:** An agent that patrols Solana on its own: scans new and
trending pools via CoinGecko onchain data, optionally adds an Analyst
megafilter feed (reserve >= $5k, 24h volume >= $1k, age <= 72h; up to 20
more pools; degrades to zero pools, never partial), triages the deduped
pool set (40 core feed rows, up to 60 rows with megafilter) against a
fixed policy, investigates the top 5 across CoinGecko + Solana RPC, and files FLAG / WATCH / CLEAR briefs where
every number cites its source.

**Description (form body):**
Most token tools wait for you to paste an address. Lookout doesn't wait.
Every 15 minutes it senses the newest and trending Solana pools
(CoinGecko `new_pools` + `trending_pools`; 40 core feed rows). On Analyst it
also tries `megafilter` (reserve >= $5k, 24h volume >= $1k, age <= 72h;
up to 20 more pools); failures or malformed responses degrade to zero
pools, are named in the decision stream, and never mark the patrol
partial. It scores the deduped set (up to 60 feed rows with megafilter)
against an explicit policy (age, reserve depth, volume/reserve turnover, sell
pressure, unique traders), and investigates the five that matter:
CoinGecko token info, cross-venue pool depth, recent trades, plus
Solana RPC mint/freeze authority and largest token accounts. Verdicts
are deterministic — no LLM in the decision path. A verified hard flag
(active freeze authority, mint authority live on a <24h pool, turnover
>25× reserve, >80% in largest-10 accounts, >85% sell ratio) files FLAG
even with partial data; CLEAR requires every mandatory check to pass;
anything unverified is named, never scored. WATCH pools stay on a
watchlist and are rechecked against fresh snapshots on later patrols —
verdict changes file escalation briefs. Every run writes a decision log
(each API/RPC call, status, latency), and the repo ships a recorded
real patrol that replays keyless through the actual policy, so judges
can verify candidate order and verdicts reproduce exactly
(`node test/run-tests.js`, 23 tests). Zero dependencies: `node
server.js` and it patrols.

Built after Dec 1, 2026 for this hackathon. Independent project (the
Analytics-track entry from this team is a separate paste-an-address
checker; Lookout shares no code or product surface with it — the agent
chooses where to look).

**Links:** live demo (Render, cold start ~50s) · GitHub repo · demo
video ≤3 min. [fill after deploy/repo/video]

**CoinGecko usage:** onchain new/trending pools, token, token pools,
pool trades; megafilter attempted on Analyst plan (reserve >= $5k, 24h
volume >= $1k, age <= 72h; up to 20 more pools; degrades to zero pools on
failure, never partial); top_holders attempted on Analyst plan with same
concentration thresholds. Attribution in UI header; every figure cites
its endpoint.
**Solana usage:** RPC getAccountInfo (mint/freeze authority, supply),
getTokenLargestAccounts (concentration), Solscan links per brief.
