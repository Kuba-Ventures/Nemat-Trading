import { Router } from "express";
import { checkAdminPassword, isAllowedAdminEmail, signAdminToken } from "../lib/adminAuth";
import { createRateLimiter } from "../lib/rate-limit";

const router = Router();

// Slow down password guessing: 10 tries per 15 minutes per client.
const loginLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

router.post("/admin/login", loginLimiter, (req, res) => {
  const { email, password } = (req.body ?? {}) as { email?: unknown; password?: unknown };
  // Check both every time, and answer the same way, so a guess can't learn which was wrong.
  const emailAllowed = isAllowedAdminEmail(email);
  const passwordCorrect = checkAdminPassword(password);
  if (!emailAllowed || !passwordCorrect) {
    res.status(401).json({ error: "Wrong email or password" });
    return;
  }
  const signed = signAdminToken();
  if (!signed) {
    res.status(500).json({ error: "Admin login not configured" });
    return;
  }
  res.json(signed);
});

export default router;
