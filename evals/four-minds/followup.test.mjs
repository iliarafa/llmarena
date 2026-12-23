import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { citedParts, crossPrompt, differencesPrompt, fingerprint, ids, requestBody } from "../../lib/v2followup.ts";

const receipt = randomUUID();
const input = { prompt: "Which city?", answers: { grok: "One", claude: "Two", gemini: "Three", gpt: "Four" } };

test("receipt binds all answers and the original prompt independently of JSON key order", () => {
  const key = fingerprint(receipt, input);
  const reversed = Object.fromEntries(Object.entries(input.answers).reverse());
  assert.equal(key, fingerprint(receipt, { ...input, answers: reversed }));
  assert.notEqual(key, fingerprint(randomUUID(), input));
  assert.notEqual(key, fingerprint(receipt, { ...input, prompt: "Edited" }));
  for (const id of ids) assert.notEqual(key, fingerprint(receipt, { ...input, answers: { ...input.answers, [id]: "Edited" } }));
});

test("a request requires the four original answers and a recognized action", () => {
  const valid = { ...input, action: "verify", receipt };
  assert.ok(requestBody.safeParse(valid).success);
  assert.ok(!requestBody.safeParse({ ...valid, action: "other" }).success);
  assert.ok(!requestBody.safeParse({ ...valid, answers: { grok: "One" } }).success);
});

test("each model sees its answer and all three anonymous peers", () => {
  for (const id of ids) {
    const payload = JSON.parse(crossPrompt(input, id).split("\n").at(-1));
    assert.equal(payload.original, input.answers[id]);
    assert.deepEqual(payload.alternatives.sort(), ids.filter(i => i !== id).map(i => input.answers[i]).sort());
    assert.ok(!ids.some(i => JSON.stringify(payload).includes(i)));
  }
  assert.match(differencesPrompt(input), /no substantive disagreement/);
});

test("only valid source annotations become inline links, in reading order", () => {
  const link = { type: "url_citation", title: "Source", url: "https://example.org/", start_index: 1, end_index: 4 };
  assert.deepEqual(citedParts("a[1]b[2]c", [{ ...link, start_index: 5, end_index: 8 }, link]), [
    { text: "a" }, { title: link.title, url: link.url }, { text: "b" }, { title: link.title, url: link.url }, { text: "c" },
  ]);
  for (const url of ["javascript:alert(1)", "data:,text", "https://user@example.org/", "bad"])
    assert.deepEqual(citedParts("a[1]", [{ ...link, url }]), [{ text: "a[1]" }]);
  assert.deepEqual(citedParts("a", [link]), [{ text: "a" }]);
});
