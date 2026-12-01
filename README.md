# TukangBayar

Autonomous payment agent for the **Loops × Celo — Agents Open for Business** hackathon, **Stablecoin Corridors** track.

TukangBayar is registered on-chain as an **ERC-8004 agent (Agent ID 10188)** on Celo. It executes IDRX payments through **Textile** stablecoin corridors: it previews a USD₮ → IDRX quote, enforces a hard risk gate (per-job cap 25 USD₮, daily cap 100 USD₮, minimum target rate, kill switch), requests a firm quote, and only then settles — every step fail-closed.

- Agent wallet: `0xc43b6b35AEca50B1FAa3b5ad0aE5a48133211Aa2`
- Agent card: `agent-card.json`
- Tests: `npm test` (risk gate, tags, receipts)

> Demo status: the live demo is gated on the Textile RFQ minimum of 1.00 USD₮; the agent wallet is funded from the hackathon faucet (one-claim limit 0.10 USD₮) and a top-up request is with the faucet operator.
