# Before → After Fix Log (Stage 4, 2026-12-11)

Spec audit (Codex, Stage 1): 3 Blockers + 1 upgrade, all adopted before build
(recorded-patrol replay, bounded single-flight patrol, verdict precedence,
pool-address retention, WATCH recheck/escalation, patrol-run-first UI).

Red-team audit (Codex, Stage 3): 4 Blockers + 1 upgrade. Fixes:
1. [Blocker] Watchlist recheck recycled stale market data → recheck now
   fetches a fresh CoinGecko pool snapshot; on failure it keeps the previous
   verdict and files nothing. Briefs carry previous reserve/volume/timestamp.
   Proof: two-patrol recording captured a real WATCH→FLAG escalation
   (data/recorded-escalation.json); replay tests assert it.
2. [Blocker] CLEAR could pass with zero trades + failed concentration check
   → both now enter missing[] (tradeFlowSample, concentration) and block
   CLEAR. Regression test added.
3. [Blocker] WATCH collapsed distinct outcomes; no decisive recorded example
   → CoinGecko listing status is context, not a warning; shipped the
   two-patrol escalation recording above with keyless replay assertions.
4. [Blocker] README claimed megafilter use; top_holders unconsumed → claim
   removed; top_holders now feeds the same 50%/80% concentration rule when
   Analyst data is present, source-labelled.
5. [Upgrade] First screen buried the decision → "Latest decision" strip
   above the patrol report (verdict, trigger, missing checks, next action,
   escalation badge, reserve before/after); mobile shows it first.

Self-caught during build: confidence coerced to 0 (fixed to string),
reserve $0 bonding-curve semantics (no-data, not FLAG), evidence source
cited an unfetched endpoint (now cites discovery snapshot), mobile
horizontal overflow (fixed, verified false), $0.18 reserve displayed as $0
(fixed formatting).

Verification after fixes: 13/13 tests pass incl. keyless clean-copy replay;
live patrol 40 pools in ~7.4s, 27 logged calls; desktop+mobile screenshots
re-shot; demo video 70s real operation with burned English subtitles + VO.

## Megafilter increment (2026-12-11, after Stage 4)

Before: SENSE had two core feeds (new_pools + trending_pools); README
megafilter claim had been removed in the Stage 3 audit because the code
did not call it. Analyst endpoint then live-verified (20 pools, filters
reserve>=$5k / 24h volume>=$1k / age<=72h effective; 401 below Analyst).

After: optional third feed attempted only on Analyst plan (or when a
replay recording contains it); failure/malformed/timeout degrades to
zero pools, named in the decision stream, never marks the patrol
partial; dedupe keeps first-seen attribution and megafilter-first pools
cite the megafilter endpoint with its filter summary; UI counter shows
megafilter only when >0. README/SUBMISSION/SPEC synced to verified
claims only.

Red-team incremental audit (Codex, diff only): 3 Blockers + 2 upgrades,
all fixed:
1. [Blocker] Optional-feed timeout could eat the 45s deadline and make
   a core patrol partial → megafilter wait capped at 4s (Promise.race),
   skipped when <20s of deadline remains; slow-feed regression test.
2. [Blocker] Watchlist recheck cited the historical discovery feed
   (incl. megafilter's $5K-minimum query) for fresh token-pools figures
   → recheck carries snapshotSource citing the fresh snapshot endpoint;
   unit test asserts no megafilter citation.
3. [Blocker] Junk rows counted as a successful feed → feed counts are
   valid rows only (all feeds), all-junk megafilter array degrades as
   malformed, mixed arrays note skipped rows; doc pool counts reworded
   to deduped feed rows.
4. [Upgrade] Replay followed host plan; planOverride could change live
   discovery → replay attempts megafilter iff the recording contains
   it; plan/timeout overrides honored only with an injected source.
5. [Upgrade] Tests missed the strongest claims → 6 regression cases
   added (junk rows, mixed rows, slow timeout, core+optional failure
   still partial, duplicate attribution, recheck citation).

Verification after fixes: 23/23 tests pass (also with
COINGECKO_PLAN=analyst, replay graceful-skip); live Demo-key patrol
20+20+0 pools, megafilter not attempted (stream-named), partial=false,
5 briefs, 27 logged calls. UI change is conditional (count shown only
when megafilter >0), so Demo-plan screenshots remain accurate and were
not re-shot.
