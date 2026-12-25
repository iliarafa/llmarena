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

type Delta = (text: string) => void;

async function run(id: V2ModelId, prompt: string, onText?: Delta, signal?: AbortSignal): Promise<Omit<V2Result, "id" | "ms" | "costUsd">> {
  const m = V2_MODELS.find((x) => x.id === id)!;
  let text = "", inTok = 0, outTok = 0, truncated = false, finished = false;
  function append(piece?: string | null) {
    if (!piece) return;
    text += piece;
    onText?.(piece);
  }
  if (id === "claude") {
    const c = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    // Leave adaptive thinking at the provider default.
    const params = { model: m.model, max_tokens: CAP, messages: [{ role: "user" as const, content: prompt }] };
    if (!onText) {
      const r = await c.messages.create(params, { signal });
      return { text: r.content.map(b => b.type === "text" ? b.text : "").join(""),
        inTok: r.usage.input_tokens, outTok: r.usage.output_tokens, truncated: r.stop_reason === "max_tokens" };
    }
    for await (const event of await c.messages.create({ ...params, stream: true })) {
      if (event.type === "message_start") inTok = event.message.usage.input_tokens;
      if (event.type === "content_block_start" && event.content_block.type === "text") append(event.content_block.text);
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") append(event.delta.text);
      if (event.type === "message_delta") {
        outTok = event.usage.output_tokens;
        truncated = event.delta.stop_reason === "max_tokens";
      }
      if (event.type === "message_stop") finished = true;
    }
  } else if (id === "gemini") {
    const c = new GoogleGenAI({ apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GOOGLE_API_KEY });
    const params = {
      model: m.model, contents: [{ role: "user", parts: [{ text: prompt }] }],
      config: { abortSignal:signal, maxOutputTokens: CAP, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
    };
    const responses = onText ? await c.models.generateContentStream(params) : [await c.models.generateContent(params)];
    for await (const chunk of responses) {
      const candidate = chunk.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) if (!part.thought) append(part.text);
      const u = chunk.usageMetadata;
      if (u) {
        inTok = u.promptTokenCount ?? inTok;
        outTok = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
      }
      if (candidate?.finishReason) {
        finished = candidate.finishReason === "STOP" || candidate.finishReason === "MAX_TOKENS";
        truncated = candidate.finishReason === "MAX_TOKENS";
      }
    }
  } else {
    const c = id === "grok"
      ? new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey: process.env.OPENROUTER_API_KEY })
      : new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const params = {
      model: m.model, messages: [{ role: "user" as const, content: prompt }],
      ...(id === "grok" ? { max_tokens: CAP } : { max_completion_tokens: CAP, reasoning_effort: "low" as const }),
    };
    if (!onText) {
      const r = await c.chat.completions.create(params, { signal });
      return { text: r.choices[0]?.message?.content || "", inTok: r.usage?.prompt_tokens,
        outTok: r.usage?.completion_tokens, truncated: r.choices[0]?.finish_reason === "length" };
    }
    for await (const chunk of await c.chat.completions.create({ ...params, stream: true, stream_options: { include_usage: true } })) {
      const choice = chunk.choices[0];
      append(choice?.delta?.content);
      if (choice?.finish_reason) {
        finished = choice.finish_reason === "stop" || choice.finish_reason === "length";
        truncated = choice.finish_reason === "length";
      }
      if (chunk.usage) {
        inTok = chunk.usage.prompt_tokens;
        outTok = chunk.usage.completion_tokens;
      }
    }
  }
  if (onText && !finished) return { error: "Incomplete response.", inTok, outTok };
  return { text, inTok, outTok, truncated };
}

export async function runModel(id: V2ModelId, prompt: string, onText?: Delta, signal?: AbortSignal): Promise<V2Result> {
  const t = Date.now();
  const m = V2_MODELS.find((x) => x.id === id)!;
  try {
    const r = await run(id, prompt, onText, signal);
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
