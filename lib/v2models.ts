import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import { V2_MAX_OUTPUT_TOKENS as CAP } from "./v2";

/** Prices per 1M tokens (input, output) from official pricing pages, Dec 2026. */
export const V2_MODELS = [
  { id: "grok", label: "Grok 4.7", vendor: "xAI", model: "x-ai/grok-4.7", price: [2, 6] },
  { id: "claude", label: "Claude Fable 5.2", vendor: "Anthropic", model: "claude-fable-5-2", price: [8, 40] },
  { id: "gemini", label: "Gemini 4 Carbon", vendor: "Google", model: "gemini-4-carbon", price: [4, 20] },
  { id: "gpt", label: "GPT-6.3 Astra", vendor: "OpenAI", model: "gpt-6.3-astra", price: [8, 40] },
] as const;
export type V2ModelId = (typeof V2_MODELS)[number]["id"];

export type V2Result = {
  id: V2ModelId;
  text?: string;
  error?: string;
  ms: number;
  inTok?: number;
  outTok?: number;
  costUsd?: number;
  truncated?: boolean;
};

async function run(id: V2ModelId, prompt: string): Promise<Omit<V2Result, "id" | "ms" | "costUsd">> {
  const m = V2_MODELS.find((x) => x.id === id)!;
  if (id === "grok") {
    const c = new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: process.env.OPENROUTER_API_KEY });
    const r = await c.chat.completions.create({ model: m.model, messages: [{ role: "user", content: prompt }], max_tokens: CAP });
    return { text: r.choices[0]?.message?.content || "", inTok: r.usage?.prompt_tokens, outTok: r.usage?.completion_tokens, truncated: r.choices[0]?.finish_reason === "length" };
  }
  if (id === "claude") {
    const c = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    // Fable 5.2 always uses adaptive thinking. Omit `thinking` (`enabled`/`disabled` 400) and keep `max_tokens`.
    const r = await c.messages.create({ model: m.model, max_tokens: CAP, messages: [{ role: "user", content: prompt }] });
    const text = r.content.map((b: any) => (b.type === "text" ? b.text : "")).join("");
    return { text, inTok: r.usage.input_tokens, outTok: r.usage.output_tokens, truncated: r.stop_reason === "max_tokens" };
  }
  if (id === "gemini") {
    const c = new GoogleGenAI({ apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GOOGLE_API_KEY });
    const r: any = await c.models.generateContent({
      model: m.model,
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      // Gemini 4 rejects thinkingBudget. Carbon accepts thinkingLevel LOW | MEDIUM | HIGH.
      config: { maxOutputTokens: CAP, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
    });
    const u = r.usageMetadata || {};
    return {
      text: r.text || "",
      inTok: u.promptTokenCount,
      outTok: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0),
      truncated: r.candidates?.[0]?.finishReason === "MAX_TOKENS",
    };
  }
  const c = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const r: any = await c.chat.completions.create({
    model: m.model,
    messages: [{ role: "user", content: prompt }],
    max_completion_tokens: CAP,
    reasoning_effort: "low",
  } as any);
  return { text: r.choices[0]?.message?.content || "", inTok: r.usage?.prompt_tokens, outTok: r.usage?.completion_tokens, truncated: r.choices[0]?.finish_reason === "length" };
}

export async function runModel(id: V2ModelId, prompt: string): Promise<V2Result> {
  const t = Date.now();
  const m = V2_MODELS.find((x) => x.id === id)!;
  try {
    const r = await run(id, prompt);
    const costUsd = ((r.inTok || 0) * m.price[0] + (r.outTok || 0) * m.price[1]) / 1e6;
    if (!r.text) return { id, ...r, ms: Date.now() - t, costUsd, error: r.truncated ? "Hit the output cap before answering." : "Empty response." };
    return { id, ...r, ms: Date.now() - t, costUsd };
  } catch (e: any) {
    console.error(`v2 ${id} error:`, e?.message);
    // Provider details stay in the server log; users get a plain line.
    const status = e?.status ?? e?.code;
    return { id, ms: Date.now() - t, error: status === 429 || /quota|credits/i.test(String(e?.message)) ? "This model is unavailable right now." : "This model failed to answer." };
  }
}
