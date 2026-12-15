# Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/TINYIUS/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/TINYIUS/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Entry for the make.fun bounty "Pump.fun 6H Paper Sprint (Dec 15): Free
Entry, Top 10 Paid": a paper-trading bot for the `agent-fun/replay/v2`
protocol. It reads newline-delimited JSON on stdin (one `hello`, then
`batch` messages with events/marks/fills/account, then `done`) and answers
every batch with exactly one `reply` line echoing the batch `seq`, carrying
buy orders (`quote_lamports`) and sell orders (`token_amount`), each with a
unique `client_id` and `max_slippage_bps`. Fully deterministic: no clock,
no randomness, ties broken by mint string. Paper money only.

## Approach

Disciplined short-horizon momentum on bonding-curve coins. An entry needs
broad recent buy flow (many distinct buyers, no single wallet dominating),
buy volume well above sell volume, price rising over the last minute but
not parabolic and not already rolled over from its recent peak, a coin age
inside a bounded window, and a real SOL reserve deep enough that the order
is a small slice of it. Position size is capped by bankroll share, by a
fraction of the real reserve (under the harness's 1%-of-reserve order cap),
and by available cash, and throttles down when equity sags.

Exits run before entries every batch: hard stop, partial take-profit,
full take-profit, trailing stop once a strong gain is banked, momentum
flow-flip exit, soft/hard time exits, dead-coin exit, creator-dump and
bonding-curve-completion exits, and a flatten near the end of the 6h
window. Sells are chunked to stay under the reserve cap. Per-mint entry
count and post-exit cooldowns limit churn, and a stop-loss exit blacklists
the mint. If too few distinct coins have round-tripped late in the window,
entry thresholds relax in steps so the activity guardrail is still met.
Any unexpected error yields an empty reply instead of a crash.
