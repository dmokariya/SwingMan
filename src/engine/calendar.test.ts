import { test } from "node:test";
import assert from "node:assert/strict";
import { todayBarIsComplete } from "./calendar.js";

test("today's bar is incomplete while the market is open", () => {
  assert.equal(
    todayBarIsComplete(
      { isOpen: true, nextOpen: "2026-10-20T20:00:00Z" },
      "2026-10-20"
    ),
    false
  );
});

test("today's bar is incomplete before the open", () => {
  assert.equal(
    todayBarIsComplete(
      { isOpen: false, nextOpen: "2026-10-20T13:30:00Z" },
      "2026-10-20"
    ),
    false
  );
});

test("today's bar is complete after the close", () => {
  assert.equal(
    todayBarIsComplete(
      { isOpen: false, nextOpen: "2026-10-21T13:30:00Z" },
      "2026-10-20"
    ),
    true
  );
});

test("the clock's next open handles a weekend close", () => {
  // Friday after the close; next open is Monday.
  assert.equal(
    todayBarIsComplete(
      { isOpen: false, nextOpen: "2026-10-26T13:30:00Z" },
      "2026-10-23"
    ),
    true
  );
});

test("without a clock, fall back to the regular close in ET", () => {
  // 21:00Z is 17:00 ET during EDT.
  assert.equal(todayBarIsComplete(null, "2026-10-20", new Date("2026-10-20T21:00:00Z")), true);
  // 12:00Z is 08:00 ET, before the open.
  assert.equal(todayBarIsComplete(null, "2026-10-20", new Date("2026-10-20T12:00:00Z")), false);
});
