import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedReturn } from "../../lib/v2return.ts";

test("Four Minds checkout returns only to the canonical HTTPS root", () => {
  for (const url of ["https://fourminds.ai", "https://fourminds.ai/"]) {
    assert.equal(allowedReturn(url), "https://fourminds.ai/");
  }
  for (const url of ["http://fourminds.ai/", "https://fourminds.ai.example/", "https://fourminds.ai:444/",
    "https://fourminds.ai/?paid=other", "https://fourminds.ai/#wallet=x", "https://fourminds.ai/api/",
    "https://name@fourminds.ai/", "https://fourminds.ai@example.org/"]) assert.equal(allowedReturn(url), null);
});
test("legacy checkout and auth returns continue to work", () => {
  const legacy = "https://www.iliasr.nyc/four-minds";
  assert.equal(allowedReturn(legacy), legacy);
});
