# TukangBayar

Autonomous payment agent for the **Loops × Celo — Agents Open for Business** hackathon, **Stablecoin Corridors** track.

TukangBayar is registered on-chain as an **ERC-8004 agent (Agent ID 10188)** on Celo. It executes IDRX payments through **Textile** stablecoin corridors: it previews a USD₮ → IDRX quote, enforces a hard risk gate (per-job cap 25 USD₮, daily cap 100 USD₮, minimum target rate, kill switch), requests a firm quote, and only then settles — every step fail-closed.

- Agent wallet: `0xc43b6b35AEca50B1FAa3b5ad0aE5a48133211Aa2`
- Agent card: `agent-card.json`
- Tests: `npm test` (risk gate, tags, receipts)
- Demo video: https://youtu.be/Etdpxd1eCIg

> **Live demo executed on Celo mainnet (5 Dec 2026):** the agent settled a real job end-to-end — 1.05 USD₮ → 19,531.72 IDRX via a Textile firm quote, then paid the contributor in IDRX.
> - Swap (USD₮ → IDRX, Textile reactor): https://celoscan.io/tx/0x02b1ab4505e5f25cb4d71ffa724c8cd242387e2e793e4913a9fb93b6d8749487
> - Payment (19,531.72 IDRX → contributor `0xD32d9367abc05743738B6efa07e0AA62581D9fEa`): https://celoscan.io/tx/0x406d0656844ba10d00f3a86e2094d276e614e18c2751c68a7997b5e822c05cf0
