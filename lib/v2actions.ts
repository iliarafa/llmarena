import type { Emit } from "./v2stream";
import { readReview, reviewPrompt } from "./v2review";
import OpenAI from "openai";
import { runModel, type V2Result } from "./v2models";
import {
  citedParts, crossPrompt, differencesPrompt, ids, verificationInstructions,
  type Action, type Material, type Id,
} from "./v2followup";

export type Usage = {
  id: string; stage: Action; ms: number; error: boolean;
  inTok?: number; outTok?: number; costUsd: number; searches?: number;
};

async function verify(answers: Material["answers"], usage: Usage[]) {
  const start = Date.now();
  const client = new OpenAI({ timeout: 150_000, maxRetries: 0 });
  // Do not send the original file or prompt to the search tool.
  const response = await client.responses.create({
    model: "gpt-5.4-mini", store: false, tools: [{ type: "web_search" }],
    tool_choice: "required", max_output_tokens: 3500,
    instructions: verificationInstructions, input: JSON.stringify({ answers }),
    ...{ max_tool_calls: 5 }, // Responses API field missing from the pinned SDK types.
  });
  const searches = response.output.filter(x => x.type === "web_search_call" && x.status === "completed").length;
  const inTok = response.usage?.input_tokens ?? 0;
  const outTok = response.usage?.output_tokens ?? 0;
  const parts = response.output.flatMap(item => item.type === "message"
    ? item.content.flatMap(c => c.type === "output_text"
      ? citedParts(c.text, c.annotations.filter(a => a.type === "url_citation")) : [])
    : []);
  const error = !searches || response.status !== "completed" ||
    !parts.some(p => "url" in p) || !parts.some(p => "text" in p && p.text.trim());
  usage.push({
    id: response.model, stage: "verify", ms: Date.now() - start, inTok, outTok, searches, error,
    costUsd: searches * 0.01 + (inTok * 0.75 + outTok * 4.50) / 1e6,
  });
  return error ? null : { action: "verify", parts };
}

export async function analyze(action: Action, input: Material, usage: Usage[], emit?: Emit, reviewer: Id = "gemini", truncated: Id[] = []) {
  function record(r: V2Result) {
    const error = !!(r.error || r.truncated || !r.text?.trim());
    usage.push({ id: r.id, stage: action, inTok: r.inTok, outTok: r.outTok, costUsd: r.costUsd ?? 0, ms: r.ms, error });
    return error ? null : r.text;
  }
  if (action === "judge" || action === "synthesize") {
    const originals = ids.map(id => ({ id, text: input.answers[id], ms: 0, truncated: truncated.includes(id) }));
    const prompt = reviewPrompt(action, input.prompt, originals);
    for (const engine of ["gemini", "grok", "gpt"] as const) {
      const response = await runModel(engine, prompt);
      const review = readReview(action, response, originals);
      record(response);
      if (review) return { action, review: { ...review, engine } };
      usage[usage.length - 1].error = true;
    }
    return null;
  }
  if (action === "verify") return verify(input.answers, usage);
  if (action === "differences") {
    const text = record(await runModel(reviewer, differencesPrompt(input)));
    return text ? { action, text, reviewer } : null;
  }
  const revisions = await Promise.all(ids.map(async id => {
    const response = await runModel(id, crossPrompt(input, id),
      emit ? text => emit({ type: "delta", id, text }) : undefined);
    const text = record(response);
    emit?.({ type: text ? "complete" : "failed", id, ms: response.ms });
    return { id, text };
  }));
  return revisions.every(r => r.text) ? { action, revisions } : null;
}
