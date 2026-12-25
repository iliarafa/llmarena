/**
 * Compare v2: the paywalled "1 token = 1 comparison" product used by iliasr.nyc/compare.
 * Separate unit (`v2_wallets.tokens`) so existing llmarena credits and packs are untouched.
 */
import { sql } from "drizzle-orm";
import { randomBytes } from "crypto";
import { getDb } from "./db";
import { getBearerToken } from "./session";

export const V2_PACKS: Record<number, { amount: number; name: string }> = {
  1: { amount: 200, name: "Four Minds · 1 token" },
  5: { amount: 500, name: "Four Minds · 5 tokens" },
  20: { amount: 1500, name: "Four Minds · 20 tokens" },
};

export const V2_MAX_PROMPT_CHARS = 32_000; // ~8k tokens
export const V2_MAX_OUTPUT_TOKENS = 8192; // per model, reasoning included; flagship thinking can exhaust 4096

export type Wallet = { id: string; token: string; user_id: string | null; tokens: number };

async function q<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  const res: any = await getDb().execute(query);
  return (res.rows ?? res) as T[];
}

export async function createWallet(userId: string | null = null, ip: string | null = null): Promise<Wallet> {
  const token = "w_" + randomBytes(24).toString("hex");
  const [w] = await q<Wallet>(sql`insert into v2_wallets (token, user_id, created_ip) values (${token}, ${userId}, ${ip}) returning id, token, user_id, tokens`);
  return w;
}

/** Client IP: the iliasr.nyc proxy passes the visitor's IP; direct calls use Vercel's header. */
export function clientIp(request: Request): string | null {
  const h = request.headers;
  const raw = h.get("x-four-minds-ip") || h.get("x-real-ip") || h.get("x-forwarded-for") || "";
  return raw.split(",")[0].trim().slice(0, 64) || null;
}

export const V2_WALLETS_PER_IP_HOUR = 10;
export const V2_WALLETS_ALL_HOUR = 300;
/** Simple guard on new guest wallets: per IP and overall, per rolling hour. */
export async function walletRateLimited(ip: string | null): Promise<boolean> {
  const [all] = await q<{ n: number }>(sql`select count(*)::int as n from v2_wallets where created_at > now() - interval '1 hour'`);
  if (all && all.n >= V2_WALLETS_ALL_HOUR) return true;
  if (!ip) return false;
  const [mine] = await q<{ n: number }>(sql`select count(*)::int as n from v2_wallets where created_ip = ${ip} and created_at > now() - interval '1 hour'`);
  return !!mine && mine.n >= V2_WALLETS_PER_IP_HOUR;
}

export async function walletByToken(token: string): Promise<Wallet | null> {
  const [w] = await q<Wallet>(sql`select id, token, user_id, tokens from v2_wallets where token = ${token}`);
  return w ?? null;
}

export async function walletByUser(userId: string): Promise<Wallet | null> {
  const [w] = await q<Wallet>(sql`select id, token, user_id, tokens from v2_wallets where user_id = ${userId}`);
  return w ?? null;
}

export async function requireWallet(request: Request): Promise<Wallet> {
  const t = getBearerToken(request);
  const w = t ? await walletByToken(t) : null;
  if (!w) throw Object.assign(new Error("wallet"), { status: 401 });
  return w;
}

/** Atomically spend the price of one run. Returns null for insufficient funds. */
export async function spendToken(walletId: string, price: 1 | 2 = 1): Promise<number | null> {
  const [r] = await q<{ tokens: number }>(sql`update v2_wallets set tokens = tokens - ${price}, updated_at = now() where id = ${walletId} and tokens >= ${price} returning tokens`);
  return r ? r.tokens : null;
}

export async function addTokens(walletId: string, n: number): Promise<number> {
  const [r] = await q<{ tokens: number }>(sql`update v2_wallets set tokens = tokens + ${n}, updated_at = now() where id = ${walletId} returning tokens`);
  return r.tokens;
}

/** Idempotent fulfilment keyed by Stripe Checkout Session id. */
export async function recordPurchase(sessionId: string, walletId: string, tokens: number, amount: number): Promise<boolean> {
  const rows = await q(sql`insert into v2_purchases (stripe_session_id, wallet_id, tokens, amount_cents) values (${sessionId}, ${walletId}, ${tokens}, ${amount}) on conflict do nothing returning stripe_session_id`);
  return rows.length > 0;
}

export async function logUsage(walletId: string, costUsd: number, detail: unknown) {
  await q(sql`insert into v2_usage (wallet_id, cost_usd, detail) values (${walletId}, ${costUsd.toFixed(5)}, ${JSON.stringify(detail)}::jsonb)`);
}

/** Merge a guest wallet into the user's wallet (or adopt it). Returns the user's wallet. */
export async function linkWallet(guestToken: string | null, userId: string): Promise<Wallet> {
  const mine = await walletByUser(userId);
  const guest = guestToken ? await walletByToken(guestToken) : null;
  if (!mine) {
    if (guest && !guest.user_id) {
      const [w] = await q<Wallet>(sql`update v2_wallets set user_id = ${userId}, updated_at = now() where id = ${guest.id} and user_id is null returning id, token, user_id, tokens`);
      if (w) return w;
      const linked = await walletByUser(userId);
      if (linked) return linked;
    }
    return createWallet(userId);
  }
  if (guest && !guest.user_id && guest.id !== mine.id && guest.tokens > 0) {
    // Move the locked balance once, even if two browser tabs finish signing in together.
    const [merged] = await q<Wallet>(sql`
      with source as (
        select id, tokens from v2_wallets where id = ${guest.id} and user_id is null and tokens > 0 for update
      ), moved as (
        update v2_wallets w set tokens = 0, updated_at = now()
        from source where w.id = source.id returning source.tokens
      )
      update v2_wallets w set tokens = w.tokens + moved.tokens, updated_at = now()
      from moved where w.id = ${mine.id} returning w.id, w.token, w.user_id, w.tokens
    `);
    if (merged) return merged;
  }
  return mine;
}

export { allowedReturn } from "./v2return";

/**
 * Four Minds Stripe setup. Production with STRIPE_LIVE_SECRET_KEY set -> live
 * account and live price ids (STRIPE_LIVE_PRICE_1/_5/_20). Everything else
 * (previews, or production before the key exists) -> the existing test key
 * with inline price_data. Regular llmarena credit purchases never use this.
 */
import Stripe from "stripe";
import { getStripe } from "./stripe";
let liveClient: Stripe | null = null;
export function v2Stripe(): { stripe: Stripe; live: boolean; priceId: (n: number) => string | undefined } {
  const key = process.env.STRIPE_LIVE_SECRET_KEY;
  if (process.env.VERCEL_ENV === "production" && key) {
    liveClient ??= new Stripe(key, { apiVersion: "2025-10-29.clover" });
    return { stripe: liveClient, live: true, priceId: (n) => process.env[`STRIPE_LIVE_PRICE_${n}`] };
  }
  return { stripe: getStripe(), live: false, priceId: () => undefined };
}
