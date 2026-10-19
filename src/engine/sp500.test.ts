import { test } from "node:test";
import assert from "node:assert/strict";
import { SP500, SP500_COUNT } from "./sp500.js";

test("the universe is unique and fully populated", () => {
  assert.equal(SP500.length, SP500_COUNT);
  assert.equal(SP500_COUNT, 503);
  const symbols = new Set(SP500.map((c) => c.symbol));
  assert.equal(symbols.size, SP500.length, "duplicate symbols would shrink the scan");
  for (const c of SP500) {
    assert.match(c.symbol, /^[A-Z][A-Z.]*$/, `bad symbol: ${c.symbol}`);
    assert.ok(c.name.trim().length > 0, `empty name for ${c.symbol}`);
    assert.ok(c.sector.trim().length > 0, `empty sector for ${c.symbol}`);
  }
});

test("share classes use Alpaca dot notation, not the index dash form", () => {
  for (const c of SP500) {
    assert.ok(!c.symbol.includes("-"), `${c.symbol} uses a dash`);
  }
});

test("generated names carry no upstream punctuation noise", () => {
  for (const c of SP500) {
    assert.ok(!c.name.endsWith("|"), `${c.symbol} name ends with a pipe`);
  }
});
