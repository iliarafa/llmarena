import { test } from "node:test";
import assert from "node:assert/strict";
import { streamCross } from "../../lib/v2stream.ts";

test("events arrive while another model is still running", async () => {
  const slow = Promise.withResolvers();
  const response = streamCross(1, async emit => {
    emit({ type: "delta", id: "gpt", text: "Fast" });
    emit({ type: "complete", id: "gpt", ms: 10 });
    await slow.promise;
    emit({ type: "delta", id: "grok", text: "Slow" });
    return { tokens: 1 };
  });
  const reader = response.body.getReader();
  const next = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value));
  assert.equal((await next()).tokens, 1);
  assert.equal((await next()).text, "Fast");
  assert.equal((await next()).type, "complete");
  slow.resolve();
  assert.equal((await next()).text, "Slow");
  assert.equal((await next()).type, "done");
  assert.ok((await reader.read()).done);
});

test("a disconnected reader does not interrupt settlement", async () => {
  const resume = Promise.withResolvers(), settled = Promise.withResolvers();
  const r = streamCross(0, async emit => {
    await resume.promise;
    emit({ type: "failed", id: "gemini", ms: 1 });
    settled.resolve(true);
    return { tokens: 1, error: "Refunded" };
  });
  await r.body.cancel();
  resume.resolve();
  assert.equal(await settled.promise, true);
});

test("failed runs carry the refunded balance in the final event", async () => {
  const r = streamCross(0, async emit => {
    emit({type:"failed", id:"claude", ms:2});
    return {tokens:1,error:"Refunded"};
  });
  const lines = (await r.text()).trim().split("\n").map(JSON.parse);
  assert.deepEqual(lines.map(l => l.type), ["start","failed","done"]);
  assert.equal(lines.at(-1).data.tokens,1);
});
