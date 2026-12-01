import { test } from "node:test";
import assert from "node:assert/strict";
import { toDataSuffix, fromDataSuffix } from "@celo/attribution-tags";
import { TAG_CODE, ERC8004_IDENTITY_REGISTRY } from "../src/config.js";
import { appendTag, hasTag, decodeSuffixFromCalldata } from "../src/tag.js";
import { buildRegisterTx, decodeRegisterCalldata } from "../src/erc8004.js";
import { rateRayToNumber } from "../src/textile.js";
import { RiskGate } from "../src/risk.js";

test("official SDK suffix round-trips our tag code", () => {
  const suffix = toDataSuffix(TAG_CODE);
  const decoded = fromDataSuffix(suffix);
  assert.ok(decoded);
  assert.ok(decoded.codes.includes(TAG_CODE));
});

test("appendTag tags a plain transfer payload and a contract call", () => {
  const plain = appendTag("0x");
  assert.equal(hasTag(plain), true);
  const call = appendTag("0xa9059cbb" + "00".repeat(64));
  assert.equal(hasTag(call), true);
  assert.ok(call.startsWith("0xa9059cbb"));
});

test("register tx targets the Celo ERC-8004 registry and carries the tag", () => {
  const uri = "data:application/json;base64,eyJuYW1lIjoiVHVrYW5nQmF5YXIifQ==";
  const tx = buildRegisterTx(uri);
  assert.equal(tx.to, ERC8004_IDENTITY_REGISTRY);
  assert.equal(tx.value, 0n);
  const data = String(tx.data);
  assert.equal(hasTag(data), true);
  const suffix = decodeSuffixFromCalldata(data);
  assert.ok(suffix?.codes.includes(TAG_CODE));
  assert.equal(decodeRegisterCalldata(data), uri);
});

test("rateRayToNumber converts RAY-scaled rates", () => {
  assert.equal(rateRayToNumber((10n ** 27n).toString()), 1);
  assert.equal(rateRayToNumber((16500n * 10n ** 27n).toString()), 16500);
});

test("risk gate blocks below-target rates and oversized jobs", () => {
  const gate = new RiskGate({
    maxJobUsdt: 25,
    dailyCapUsdt: 100,
    targetIdrxPerUsdt: 16000,
    maxRateDeviationBps: 100,
    killSwitch: false,
  });
  assert.equal(gate.evaluate({ jobUsdt: 10, rateIdrxPerUsdt: 16500 }).allow, true);
  assert.equal(gate.evaluate({ jobUsdt: 10, rateIdrxPerUsdt: 15000 }).allow, false);
  assert.equal(gate.evaluate({ jobUsdt: 30, rateIdrxPerUsdt: 16500 }).allow, false);
});
