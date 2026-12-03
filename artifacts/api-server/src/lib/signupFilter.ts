// Drops bot sign-ups to the waitlist before they reach the database or the sheet.
//
// 1. Hidden field: both signup forms carry an input people never see. Form bots
//    fill every field, so a value there means a bot.
// 2. Gmail dot trick: Gmail ignores dots, so bots sign real inboxes up with
//    dots scattered through the name (like q.w.e.r.ty.ui.o.42@gmail.com). Three or
//    more dots before the @ caught 19 of the 21 bots on the list and no real sign-up
//    (checked against all 50 rows on 2026-12-03).
//
// Bots are told the sign-up worked, so they don't learn what gets them through.

export const signupHoneypotField = "nt_hp_field";

const gmailDomains = new Set(["gmail.com", "googlemail.com"]);
const maxGmailDots = 2;

export type BotSignupReason = "hidden_field" | "gmail_dot_trick";

export function botSignupReason(email: string, honeypotValue: unknown): BotSignupReason | null {
  if (typeof honeypotValue === "string" && honeypotValue.trim() !== "") return "hidden_field";
  const [localPart, domain] = email.trim().toLowerCase().split("@");
  if (domain && gmailDomains.has(domain)) {
    const dots = (localPart.match(/\./g) ?? []).length;
    if (dots > maxGmailDots) return "gmail_dot_trick";
  }
  return null;
}
