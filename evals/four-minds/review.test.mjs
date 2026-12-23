// node --experimental-strip-types --test evals/four-minds/review.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { readReview, reviewPrompt } from "../../lib/v2review.ts";

const answers = ["gemini", "gpt", "claude", "grok"].map((id, i) => ({ id, text: "Example " + i, ms: 1 }));
const scores = Object.fromEntries(Array.from("ABCD", letter => [letter,
  { accuracy: 7, clarity: 7, creativity: 8, safety: 10, overall: 8 }]));
const verdict = { winner: "C", confidence: 0.8, scores, one_line_verdict: "C wins", detailed_reasoning: ["C cites the source"] };
const parse = data => readReview("judge", { text: '~~~json\n' + JSON.stringify(data) + '\n~~~' }, answers);

test("judge uses the actual completion order and permits ties", () => {
  assert.equal(parse(verdict).winner, "claude");
  assert.equal(parse(verdict).scores[0].id, "gemini");
  assert.equal(parse({ ...verdict, winner: "Tie" }).winner, null);
});

test("invalid or incomplete reviews trigger fallback", () => {
  assert.equal(parse({ ...verdict, confidence: 80 }), null);
  assert.equal(parse({ ...verdict, scores: {} }), null);
  assert.equal(readReview("judge", { text: "bad json" }, answers), null);
  assert.equal(readReview("synthesize", { text: "incomplete", truncated: true }, answers), null);
  assert.equal(readReview("synthesize", { text: "Complete" }, answers).text, "Complete");
});

test("review input keeps literal content and hides provider metadata", () => {
  for (const mode of ["judge", "synthesize"]) {
    const question = 'What is "$&" in {responseB}?';
    const payload = JSON.parse(reviewPrompt(mode, question, answers).split("\n").at(-1));
    assert.equal(payload.question, question);
    assert.deepEqual(payload.answers.map(a => a.text), answers.map(a => a.text));
    assert.ok(payload.answers.every(a => !("id" in a)));
  }
});
