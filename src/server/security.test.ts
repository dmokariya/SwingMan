import { test } from "node:test";
import assert from "node:assert/strict";
import { hostName, isAllowedMutation, isAllowedOrigin, isLoopbackHost } from "./security.js";

test("host names are parsed without mangling IPv6", () => {
  assert.equal(hostName("127.0.0.1:8080"), "127.0.0.1");
  assert.equal(hostName("localhost:8080"), "localhost");
  assert.equal(hostName("[::1]:8080"), "[::1]");
  assert.equal(hostName("::1"), "::1");
});

test("loopback hosts are recognised", () => {
  for (const host of ["127.0.0.1:8080", "localhost:8080", "[::1]:8080", "::1"]) {
    assert.ok(isLoopbackHost(host), host);
  }
  assert.equal(isLoopbackHost("192.168.1.10:8080"), false);
  assert.equal(isLoopbackHost("evil.example:8080"), false);
});

test("only same-host browser origins are allowed", () => {
  assert.equal(isAllowedOrigin(undefined, "127.0.0.1:8080"), true);
  assert.equal(isAllowedOrigin("http://127.0.0.1:8080", "127.0.0.1:8080"), true);
  assert.equal(isAllowedOrigin("http://evil.example", "127.0.0.1:8080"), false);
  assert.equal(isAllowedOrigin("not a url", "127.0.0.1:8080"), false);
});

test("mutations require loopback unless remote access is explicit", () => {
  assert.equal(isAllowedMutation("127.0.0.1:8080", undefined, false), true);
  assert.equal(isAllowedMutation("192.168.1.10:8080", undefined, false), false);
  assert.equal(isAllowedMutation("192.168.1.10:8080", undefined, true), true);
  // Same-origin is still required even for explicit remote access.
  assert.equal(
    isAllowedMutation("192.168.1.10:8080", "http://evil.example", true),
    false
  );
  assert.equal(
    isAllowedMutation("192.168.1.10:8080", "http://192.168.1.10:8080", true),
    true
  );
});
