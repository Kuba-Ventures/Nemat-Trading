// Hunter Email Verifier for waitlist sign-ups. Off until HUNTER_API_KEY is set
// on Railway. Runs after the free bot filters (signupFilter.ts) and only for
// addresses not already on the list, because every check costs a Hunter credit.
//
// Rejects only what Hunter is sure about: an invalid address (typo, no such
// mailbox or domain) or a disposable inbox. Anything else, including Hunter
// being slow, out of credits or down, lets the sign-up through.

const hunterTimeoutMilliseconds = 6_000;

export type HunterVerdict = "ok" | "invalid" | "disposable";

export type HunterVerifierBody = {
  data?: { status?: string; result?: string; disposable?: boolean };
};

export function classifyHunterResponse(httpStatus: number, body: HunterVerifierBody | null): HunterVerdict {
  if (httpStatus !== 200 || !body?.data) return "ok";
  const { status, disposable } = body.data;
  if (status === "disposable" || disposable === true) return "disposable";
  if (status === "invalid") return "invalid";
  return "ok";
}

export async function verifyWithHunter(email: string): Promise<HunterVerdict> {
  const apiKey = process.env.HUNTER_API_KEY;
  if (!apiKey) return "ok";
  try {
    const response = await fetch(`https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(email)}`, {
      headers: { "X-API-KEY": apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(hunterTimeoutMilliseconds),
    });
    const body = (await response.json().catch(() => null)) as HunterVerifierBody | null;
    if (response.status !== 200 && response.status !== 202) {
      console.warn(`[subscribe] Hunter check skipped (${response.status})`);
    }
    return classifyHunterResponse(response.status, body);
  } catch (error) {
    console.warn(`[subscribe] Hunter check skipped (${error instanceof Error ? error.message : "request failed"})`);
    return "ok";
  }
}
