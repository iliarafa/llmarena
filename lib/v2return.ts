export const FOUR_MINDS = "https://fourminds.ai";
const ALLOWED = (process.env.V2_ALLOWED_ORIGINS || "https://www.iliasr.nyc,https://iliasr.nyc").split(",").map((s) => s.trim());
export function allowedReturn(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.username || u.password) return null;
    // The standalone site has a single entry point. Never reflect arbitrary
    // paths or query strings into sign-in and Stripe success URLs.
    if (u.origin === FOUR_MINDS) return u.href === FOUR_MINDS + "/" ? u.href : null;
    if (ALLOWED.includes(u.origin)) return u.toString();
    if (/^https:\/\/iliasr-[a-z0-9-]+-rafa1l\.vercel\.app$/.test(u.origin)) return u.toString();
    if (u.origin === "http://localhost:5000") return u.toString();
  } catch {}
  return null;
}
