import app from "./app";
import { pool } from "@workspace/db";
import { startWeeklySnapshotScheduler } from "./lib/weeklySnapshotJob";
import { startMetaAdsCheckScheduler } from "./lib/metaAdsCheckJob";
import { startDependencyHealthScheduler } from "./lib/dependencyHealthJob";
import { startTrackingScheduler } from "./lib/trackingJob";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL DEFAULT '',
      price INTEGER NOT NULL,
      image_url TEXT NOT NULL DEFAULT '',
      stock INTEGER NOT NULL DEFAULT 0,
      active BOOLEAN NOT NULL DEFAULT true,
      specs TEXT NOT NULL DEFAULT '[]',
      contents TEXT NOT NULL DEFAULT '[]',
      expires_at TIMESTAMP,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    ALTER TABLE products ADD COLUMN IF NOT EXISTS short_title TEXT NOT NULL DEFAULT '';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
    ALTER TABLE products ADD COLUMN IF NOT EXISTS scryfall_id TEXT DEFAULT '';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS discount_percent INTEGER DEFAULT 15;
    ALTER TABLE products ADD COLUMN IF NOT EXISTS tcgplayer_url TEXT DEFAULT '';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS tcg_market_price_cents INTEGER;
    ALTER TABLE products ADD COLUMN IF NOT EXISTS pull_probabilities TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS possible_pulls TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS intel_report TEXT NOT NULL DEFAULT '';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS confirm_headline TEXT NOT NULL DEFAULT '';
    ALTER TABLE products ADD COLUMN IF NOT EXISTS accent_color TEXT NOT NULL DEFAULT '';

    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      stripe_session_id TEXT NOT NULL UNIQUE,
      customer_email TEXT NOT NULL,
      customer_name TEXT,
      product_id INTEGER,
      quantity INTEGER NOT NULL,
      subtotal_cents INTEGER NOT NULL,
      shipping_cents INTEGER NOT NULL,
      shipping_method TEXT,
      tax_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL,
      shipping_address TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
    -- tax_cents was added to the schema/webhook in f6e8009 but never to this
    -- bootstrap, so existing DBs lack the column — the webhook INSERT and the
    -- account-orders SELECT both reference it and 500. Backfill it idempotently.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tax_cents INTEGER NOT NULL DEFAULT 0;
    -- Ad attribution (Meta click id, pixel cookies, UTM tags), all nullable so
    -- existing rows and untagged visitors are unaffected.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS fbclid TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS fbc TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS fbp TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_source TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_medium TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_content TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_term TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS landed_at TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS shippo_transaction_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_url TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS label_url TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS label_cost_cents INTEGER;
    -- Fulfillment timeline for the admin shipping view (label printed, carrier
    -- scans, delivery), refreshed from Shippo's tracking API.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS label_created_at TIMESTAMP;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMP;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMP;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_status TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_status_detail TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_location TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_checked_at TIMESTAMP;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_emailed_at TIMESTAMP;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_emailed_at TIMESTAMP;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_emailed_at TIMESTAMP;
    -- Placed during the holiday shipping window (src/lib/holidayShipping.ts).
    -- Null on older rows; true means it ships once the window ends.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS holiday_delay BOOLEAN;

    CREATE TABLE IF NOT EXISTS subscribers (
      id SERIAL PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      subscribed_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    -- One row per scheduled email (week = the Friday a scorecard went out, or
    -- "meta-check-YYYY-MM-DD" for a Meta ads check, business time). The row is
    -- claimed before sending so nothing is ever sent twice.
    CREATE TABLE IF NOT EXISTS weekly_snapshots (
      week TEXT PRIMARY KEY,
      recipients TEXT,
      sent_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    -- One row per dependency per 10 minute health check (src/lib/dependencyHealthJob.ts),
    -- the outside watcher's "api" rows, and one "sheets_webhook_call" row per real
    -- Sheets webhook call. alert_sent marks the rows covered by that day's email.
    CREATE TABLE IF NOT EXISTS ai_service_checks (
      id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      service TEXT NOT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      status TEXT NOT NULL,
      failure_kind TEXT,
      failure_detail TEXT,
      latency_ms INTEGER,
      alert_sent TEXT
    );
    ALTER TABLE ai_service_checks ADD COLUMN IF NOT EXISTS limit_remaining NUMERIC;
    ALTER TABLE ai_service_checks ADD COLUMN IF NOT EXISTS limit_unit TEXT;
    ALTER TABLE ai_service_checks ADD COLUMN IF NOT EXISTS note TEXT;
    ALTER TABLE ai_service_checks DROP CONSTRAINT IF EXISTS ai_service_checks_status_check;
    ALTER TABLE ai_service_checks ADD CONSTRAINT ai_service_checks_status_check
      CHECK (status IN ('working', 'warning', 'down', 'unknown'));
    ALTER TABLE ai_service_checks DROP CONSTRAINT IF EXISTS ai_service_checks_alert_sent_check;
    ALTER TABLE ai_service_checks ADD CONSTRAINT ai_service_checks_alert_sent_check
      CHECK (alert_sent IN ('down', 'recovered', 'running_low'));
    CREATE INDEX IF NOT EXISTS ai_service_checks_service_checked_at_idx
      ON ai_service_checks (service, checked_at DESC);

    -- Lock these tables down from Supabase's public Data API (anon key).
    -- We connect as the postgres role, which bypasses RLS, so the app is
    -- unaffected. With RLS on and no policies, the Data API returns nothing.
    ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
    ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
    ALTER TABLE subscribers ENABLE ROW LEVEL SECURITY;
    ALTER TABLE weekly_snapshots ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ai_service_checks ENABLE ROW LEVEL SECURITY;
  `);

  // Seed the default product if the table is empty
  const { rows } = await pool.query("SELECT COUNT(*) FROM products");
  if (Number(rows[0].count) === 0) {
    await pool.query(`
      INSERT INTO products (title, subtitle, price, image_url, stock, active, specs, contents)
      VALUES (
        'Teenage Mutant Ninja Turtles',
        'Collector Booster Pack',
        3200,
        '/tmnt-booster-nobg.png',
        50,
        true,
        '[{"label":"SET","value":"Teenage Mutant Ninja Turtles"},{"label":"RELEASE","value":"2025"},{"label":"PACKS / BOX","value":"1"},{"label":"CARDS / PACK","value":"15"}]',
        '["15 Magic: The Gathering cards","0–3 surge foil cards","9–12 traditional foil cards","5 cards of rarity rare or higher","3–4 uncommon cards","5–6 common cards","1 land card"]'
      )
    `);
    console.log("Default product seeded");
  }

  console.log("Database ready");
}

migrate()
  .then(() => {
    app.listen(port, () => {
      console.log(`Server listening on port ${port}`);
      startWeeklySnapshotScheduler();
      startMetaAdsCheckScheduler();
      startDependencyHealthScheduler();
      startTrackingScheduler();
    });
  })
  .catch((err) => {
    console.error("Database migration failed:", err);
    process.exit(1);
  });
