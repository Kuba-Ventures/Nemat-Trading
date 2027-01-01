// The owner's first passkey, or a way back in if every device is lost. Usage:
//   node artifacts/api-server/scripts/owner-setup-link.mjs https://tommytopdecker.com owner@example.com
// Prints a one-time link (keep it private) and the SQL that switches it on. The
// SQL holds only the link's hash, so it is safe in the Supabase SQL editor.
import { createHash, randomBytes } from "node:crypto";

const [origin, input] = process.argv.slice(2);
const email = input?.trim().toLowerCase();
if (!URL.canParse(origin ?? "") || new URL(origin).origin !== origin || !/^[\w.+-]+@[\w.-]+$/.test(email ?? "")) {
  console.error("Usage: owner-setup-link.mjs <ADMIN_ORIGIN> <owner email>");
  process.exit(1);
}
const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
console.log(`1. Run this in the Supabase SQL editor:

insert into public.admin_setup_links (token_hash, email, created_by)
values ('${tokenHash}', '${email}', 'setup script')
on conflict (email) do update
set token_hash = excluded.token_hash, created_by = excluded.created_by,
    created_at = clock_timestamp(), expires_at = clock_timestamp() + interval '24 hours';

2. Open this on your own device within 24 hours. It works once:

${origin}/admin/setup#${token}`);
