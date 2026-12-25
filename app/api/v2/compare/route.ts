import { debate, debateOptions } from "@/lib/v2debate";
import { randomUUID } from "node:crypto";
import { fingerprint, ids, reviewPrice } from "@/lib/v2followup";
import { z } from "zod";
import { V2_MAX_PROMPT_CHARS, addTokens, logUsage, requireWallet, spendToken } from "@/lib/v2";
import { V2_MODELS, runModel, type V2Result } from "@/lib/v2models";
import { reviewPrompt, readReview } from "@/lib/v2review";
import { v2error } from "@/lib/v2http";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

const promptField = z.string().trim().min(1).max(V2_MAX_PROMPT_CHARS);
const body = z.union([z.object({
  mode: z.enum(["compare", "judge", "synthesize"]).default("compare"),
  prompt: promptField,
}), z.object({mode:z.literal("debate"), prompt:promptField, debate:debateOptions})]);

/**
 * Spend the confirmed price, fan out to 4 models, stream NDJSON: one line per model as it
 * finishes, then a final {done} line. Debate additionally requires every exchange and both independent reviews.
 * Privacy: prompt and answers are never stored, only cost totals.
 */
export async function POST(request: Request) {
  try {
    const w = await requireWallet(request);
    const parsed = body.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return Response.json({ error: "Check the question, mode, participants and price." }, { status: 400 });
    const price = parsed.data.mode === "debate" ? 2 : 1;
    const left = await spendToken(w.id, price);
    if (left === null) return Response.json({ error: "Insufficient tokens", tokens: w.tokens }, { status: 402 });
    const { prompt, mode } = parsed.data;
    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(ctrl) {
        // A disconnected client must not interrupt refunds or usage accounting.
        let connected = true;
        const send = (o: unknown) => {
          if (!connected) return;
          try { ctrl.enqueue(enc.encode(JSON.stringify(o) + "\n")); }
          catch { connected = false; }
        };
        send({ type: "start", tokens: left });
        const results: V2Result[] = [];
        const signal = mode === "debate" ? AbortSignal.timeout(260_000) : undefined;
        await Promise.all(V2_MODELS.map(async (m) => {
          const r = await runModel(m.id, prompt, undefined, signal);
          results.push(r);
          send({ type: "result", ...r, text: r.text });
        }));
        const usage = results.map(({ id, inTok, outTok, costUsd, ms, error }) =>
          ({ id, inTok, outTok, costUsd, ms, error: !!error, stage: "answer" }));
        let refunded = results.some(r => r.error || (mode === "debate" && (r.truncated || !r.text?.trim())));
        if (!refunded && parsed.data.mode === "debate" && signal) {
          try {
            await debate(prompt, results, parsed.data.debate.pair, signal, send,
              ({id,inTok,outTok,costUsd,ms,error,truncated,text},stage) => {
                usage.push({id,inTok,outTok,costUsd,ms,error:!!error || !!truncated || !text?.trim(),stage});
              });
          } catch {
            refunded = true;
          }
        }
        const tokens = refunded ? await addTokens(w.id, price) : left;
        if (!refunded && (mode === "judge" || mode === "synthesize")) {
          send({ type: "reviewing", mode });
          const input = reviewPrompt(mode, prompt, results);
          // Use current Four Minds models and keep failed attempts in cost totals.
          for (const engine of ["gemini", "grok", "gpt"] as const) {
            const result = await runModel(engine, input);
            const review = readReview(mode, result, results);
            const { id, inTok, outTok, costUsd, ms } = result;
            usage.push({ id, inTok, outTok, costUsd, ms, error: !review, stage: mode });
            if (review) {
              send({ type: "review", ...review, engine });
              break;
            }
            if (engine === "gpt") send({ type: "reviewError", mode });
          }
        }
        const cost = usage.reduce((s, r) => s + (r.costUsd || 0), 0);
        const receipt = refunded ? undefined : randomUUID();
        if (receipt) {
          const answers = Object.fromEntries(ids.map(id => [id, results.find(r => r.id === id)!.text!])) as Record<typeof ids[number], string>;
          Object.assign(usage[0], { round: fingerprint(receipt, { prompt, answers }),
            ...(usage.some(call => call.stage === mode && !call.error) ? { [mode]: true } : {}) });
        }
        const logged = await logUsage(w.id, cost, usage).then(() => true, () => false);
        send({ type: "done", reviewPrice: reviewPrice(), tokens, refunded, costUsd: cost, receipt: logged ? receipt : undefined });
        if (connected) ctrl.close();
      },
    });
    return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
  } catch (e) { return v2error(e); }
}
