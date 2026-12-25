import { streamCross, type Emit } from "@/lib/v2stream";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { logUsage, requireWallet } from "@/lib/v2";
import { fingerprint, requestBody, reviewPrice } from "@/lib/v2followup";
import { analyze, type Usage } from "@/lib/v2actions";
import { v2error } from "@/lib/v2http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const wallet = await requireWallet(request);
    const body = await request.json().catch(() => null);
    const parsed = requestBody.safeParse(body);
    if (!parsed.success) return Response.json({ error: "This comparison is incomplete." }, { status: 400 });
    const { action, receipt, prompt, answers } = parsed.data;
    const key = fingerprint(receipt, { prompt, answers });
    const review = action === "judge" || action === "synthesize";
    const cost = review ? reviewPrice() : action === "differences" ? 0 : 1;
    if (cost === null || (review && parsed.data.expectedPrice !== cost)) {
      return Response.json({ error: "Review pricing unavailable or changed. No tokens spent." }, { status: 409 });
    }
    const path = sql`array['0', ${action}::text]`;
    const match = sql`wallet_id = ${wallet.id} and detail->0->>'round' = ${key}`;
    // Claim once, atomically with payment. Concurrent clicks cannot spend twice.
    const reservation = await getDb().transaction(async tx => {
      const balance = await tx.execute(sql`select tokens from v2_wallets where id = ${wallet.id} for update`);
      const tokens = Number(balance.rows[0].tokens);
      if (tokens < cost) return { status: 402, tokens, error: "You need one token for this action." };
      const claim = await tx.execute(sql`update v2_usage set detail = jsonb_set(detail, ${path}, 'true'::jsonb)
        where ${match} and detail #> ${path} is null returning id`);
      if (!claim.rows.length) return { status: 409, tokens, error: "This action has already run or the original answers are unavailable." };
      if (cost) await tx.execute(sql`update v2_wallets set tokens = tokens - 1, updated_at = now() where id = ${wallet.id}`);
      return { status: 200, tokens: tokens - cost };
    });
    if (reservation.status !== 200) return Response.json(reservation, { status: reservation.status });

    const settle = async (emit?: Emit) => {
      const usage: Usage[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        analyze(action, { prompt, answers }, usage, emit, parsed.data.reviewer, parsed.data.truncated),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 225_000); }),
      ]).catch(() => null).finally(() => clearTimeout(timer));

      let tokens = reservation.tokens;
      if (!result) {
        tokens = await getDb().transaction(async tx => {
          await tx.execute(sql`select id from v2_wallets where id = ${wallet.id} for update`);
          const released = await tx.execute(sql`update v2_usage set detail = detail #- ${path}
            where ${match} and detail #> ${path} = 'true'::jsonb returning id`);
          if (!cost || !released.rows.length) return tokens;
          const refund = await tx.execute(sql`update v2_wallets set tokens = tokens + 1, updated_at = now()
            where id = ${wallet.id} returning tokens`);
          return Number(refund.rows[0].tokens);
        });
      }
      if (!usage.length) usage.push({ id: "provider", stage: action, error: true, costUsd: 0, ms: 0 });
      await logUsage(wallet.id, usage.reduce((sum, call) => sum + call.costUsd, 0), usage).catch(() => {});
      if (!result) {
        const reason = action === "verify" ? "No usable web citations were returned." : "The analysis could not finish.";
        return { tokens, error: reason + (cost ? " Your token was refunded." : " Try again.") };
      }
      return { tokens, result };
    };

    if (action === "cross" && body.stream === true) return streamCross(reservation.tokens, settle);
    const data = await settle();
    return Response.json(data, { status: data.error ? 502 : 200, headers: { "cache-control": "no-store" } });
  } catch (error) { return v2error(error); }
}
