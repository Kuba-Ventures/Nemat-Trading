import { useMemo, useState } from "react";
import { product } from "@/data/product";
import { useActiveProduct } from "@/hooks/useActiveProduct";
import HolidayShippingNotice from "@/components/HolidayShippingNotice";
import { getAttribution } from "@/lib/attribution";
import { pushEcommerceThen, toMoney } from "@/lib/analytics";

const API_URL = import.meta.env.VITE_API_URL ?? "";

function money(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

type AppliedPromo = {
  code: string;
  percentOff: number | null;
  amountOffCents: number | null;
};

type ShippingRate = {
  rateId: string;
  service: string;
  amountCents: number;
  estimatedDays: number | null;
};

export default function CheckoutPage() {
  const dbProduct = useActiveProduct();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [zip, setZip] = useState("");
  const [ratesLoading, setRatesLoading] = useState(false);
  const [rates, setRates] = useState<ShippingRate[] | null>(null);
  const [selectedRateId, setSelectedRateId] = useState<string | null>(null);

  // Promo codes are one use per customer, so the email is asked for only once
  // a code is entered, and checked by the API before payment.
  const [promoInput, setPromoInput] = useState("");
  const [promoEmail, setPromoEmail] = useState("");
  const [promoLoading, setPromoLoading] = useState(false);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [appliedPromo, setAppliedPromo] = useState<AppliedPromo | null>(null);

  const { qty, productId } = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const parsedQty = Number(params.get("qty") ?? "1");
    const parsedPid = Number(params.get("pid") ?? "1");
    return {
      qty: Number.isFinite(parsedQty) && parsedQty > 0 ? Math.min(parsedQty, 2) : 1,
      productId: Number.isFinite(parsedPid) && parsedPid > 0 ? parsedPid : 1,
    };
  }, []);

  const unitCents = dbProduct?.price ?? product.dropPrice * 100;
  const itemsCents = unitCents * qty;
  const selectedRate = rates?.find((r) => r.rateId === selectedRateId) ?? null;
  const shippingCents = selectedRate?.amountCents ?? 0;
  // Stripe applies the discount to the item, not shipping; it shows the exact
  // figure on its page.
  const discountCents = appliedPromo
    ? appliedPromo.percentOff != null
      ? Math.round((itemsCents * appliedPromo.percentOff) / 100)
      : Math.min(appliedPromo.amountOffCents ?? 0, itemsCents)
    : 0;
  const totalCents = itemsCents - discountCents + shippingCents;

  const handleApplyPromo = async () => {
    setPromoError(null);
    if (!/^\S+@\S+\.\S+$/.test(promoEmail.trim())) {
      setPromoError("Enter your email to use a code");
      return;
    }
    setPromoLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/checkout/promo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: promoInput, email: promoEmail }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "That code isn't valid");
      setAppliedPromo(data);
    } catch (err: any) {
      setPromoError(err.message ?? "That code isn't valid");
    } finally {
      setPromoLoading(false);
    }
  };

  const handleRemovePromo = () => {
    setAppliedPromo(null);
    setPromoInput("");
    setPromoEmail("");
    setPromoError(null);
  };

  const handleFetchRates = async () => {
    setError(null);
    setRates(null);
    setSelectedRateId(null);
    if (!/^\d{5}$/.test(zip)) {
      setError("Enter a valid 5-digit US ZIP code");
      return;
    }
    setRatesLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/shipping/rates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ productId, quantity: qty, destinationZip: zip }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Could not get shipping rates");
      const fetched: ShippingRate[] = data.rates ?? [];
      setRates(fetched);
      if (fetched.length > 0) setSelectedRateId(fetched[0].rateId);
    } catch (err: any) {
      setError(err.message ?? "Shipping lookup failed");
    } finally {
      setRatesLoading(false);
    }
  };

  const handlePay = async () => {
    if (!selectedRateId) {
      setError("Please choose a shipping option");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_URL}/api/checkout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          productId,
          quantity: qty,
          shippingRateId: selectedRateId,
          attribution: getAttribution(),
          ...(appliedPromo ? { promoCode: appliedPromo.code, email: promoEmail } : {}),
        }),
      });
      const text = await res.text();
      let data: any;
      try { data = JSON.parse(text); } catch { throw new Error(`Server error (${res.status}): ${text.slice(0, 200)}`); }
      if (!res.ok) throw new Error(data.error ?? "Checkout failed");
      // begin_checkout fires only once Stripe has a session for this order, and
      // the redirect waits for GTM (at most 800 ms) so the tags can fire first.
      const url: string = data.url;
      pushEcommerceThen(
        "begin_checkout",
        {
          currency: "USD",
          value: toMoney((itemsCents - discountCents) / 100),
          ...(appliedPromo ? { coupon: appliedPromo.code } : {}),
          items: [
            {
              item_id: String(productId),
              item_name: dbProduct?.title ?? product.title,
              price: toMoney(unitCents / 100),
              quantity: qty,
            },
          ],
        },
        () => {
          window.location.href = url;
        },
      );
    } catch (err: any) {
      setError(err.message ?? "Something went wrong");
      setLoading(false);
    }
  };

  return (
    <main className="min-h-screen bg-black text-white px-6 py-10">
      <div className="mx-auto max-w-2xl">
        {/* Header */}
        <div className="flex items-center justify-between mb-10">
          <a href="/" className="flex items-center gap-2 text-xs text-gray-500 hover:text-white transition-colors">
            <span>←</span><span>Back</span>
          </a>
          <div className="flex items-center gap-3">
            <img src="/logo-mark.svg" alt="Tommy Top Decker" className="w-10 h-auto block" />
            <div className="flex flex-col">
              <span className="text-[13px] font-bold tracking-[0.16em] uppercase text-[#f4f0e8] leading-none">TommyTopDecker</span>
              <span className="text-[10px] font-bold tracking-[0.3em] uppercase text-[#c85a5a] leading-none mt-[3px]">Trading Cards</span>
            </div>
          </div>
          <div className="w-12" />{/* spacer to centre logo */}
        </div>

        <div className="mb-6 text-[10px] uppercase tracking-[0.3em] text-gray-500">Secure Checkout</div>
        <h1 className="text-3xl font-semibold mb-2">Complete your order</h1>
        <p className="text-sm text-gray-400 mb-8">Protected checkout powered by Stripe. Your payment details are processed securely.</p>

        <HolidayShippingNotice className="mb-4" />

        <div className="grid grid-cols-1 gap-4 rounded border border-white/10 bg-white/[0.03] p-6">
          {/* Order summary */}
          <div className="flex items-center justify-between border-b border-white/10 pb-4">
            <div>
              <div className="text-xs uppercase tracking-[0.25em] text-gray-500">Item</div>
              <div className="text-white">{dbProduct?.title ?? product.title}</div>
              <div className="text-xs text-gray-500">Qty {qty}</div>
            </div>
            <div className="text-right">
              <div className="text-xs uppercase tracking-[0.25em] text-gray-500">Subtotal</div>
              <div className="text-xl font-semibold text-white">{money(itemsCents)}</div>
            </div>
          </div>

          {/* ZIP entry */}
          <div className="border-b border-white/10 pb-4">
            <label className="block text-xs uppercase tracking-[0.25em] text-gray-500 mb-2">
              Shipping ZIP
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                inputMode="numeric"
                maxLength={5}
                placeholder="ZIP code"
                value={zip}
                onChange={(e) => setZip(e.target.value.replace(/\D/g, "").slice(0, 5))}
                className="flex-1 min-w-0 bg-white/[0.03] border border-white/10 rounded px-4 py-3 text-sm placeholder-gray-600 focus:outline-none focus:border-cyan-500/50 transition-colors"
              />
              <button
                onClick={handleFetchRates}
                disabled={ratesLoading || zip.length !== 5}
                className="px-5 py-3 bg-white/[0.06] border border-white/10 text-xs font-bold uppercase tracking-[0.2em] rounded hover:bg-white/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {ratesLoading ? "..." : "Get rates"}
              </button>
            </div>
          </div>

          {/* Rate options */}
          {rates && rates.length > 0 && (
            <div className="border-b border-white/10 pb-4">
              <div className="text-xs uppercase tracking-[0.25em] text-gray-500 mb-3">Shipping method</div>
              <div className="flex flex-col gap-2">
                {rates.map((r) => (
                  <label
                    key={r.rateId}
                    className={`flex items-center justify-between gap-3 rounded border px-4 py-3 cursor-pointer transition-colors ${
                      selectedRateId === r.rateId
                        ? "border-cyan-400/60 bg-cyan-400/[0.05]"
                        : "border-white/10 bg-white/[0.02] hover:border-white/20"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <input
                        type="radio"
                        name="shipping-rate"
                        value={r.rateId}
                        checked={selectedRateId === r.rateId}
                        onChange={() => setSelectedRateId(r.rateId)}
                        className="accent-cyan-400"
                      />
                      <div>
                        <div className="text-sm text-white">{r.service}</div>
                        {r.estimatedDays !== null && (
                          <div className="text-xs text-gray-500">
                            ~{r.estimatedDays} day{r.estimatedDays === 1 ? "" : "s"}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="text-sm font-semibold text-white">{money(r.amountCents)}</div>
                  </label>
                ))}
              </div>
            </div>
          )}

          {/* Promo code */}
          <div className="border-b border-white/10 pb-4">
            <label className="block text-xs uppercase tracking-[0.25em] text-gray-500 mb-2">
              Promo code
            </label>
            {appliedPromo ? (
              <div className="flex items-center justify-between rounded border border-cyan-400/40 bg-cyan-400/[0.05] px-4 py-3 text-sm">
                <span className="tracking-widest">{appliedPromo.code}</span>
                <button
                  onClick={handleRemovePromo}
                  className="text-xs uppercase tracking-[0.2em] text-gray-400 hover:text-white transition-colors"
                >
                  Remove
                </button>
              </div>
            ) : (
              <>
                <div className="flex gap-2">
                  <input
                    type="text"
                    placeholder="Enter code"
                    value={promoInput}
                    onChange={(e) => setPromoInput(e.target.value.toUpperCase())}
                    className="flex-1 min-w-0 bg-white/[0.03] border border-white/10 rounded px-4 py-3 text-sm uppercase tracking-widest placeholder:normal-case placeholder:tracking-normal placeholder-gray-600 focus:outline-none focus:border-cyan-500/50 transition-colors"
                  />
                  <button
                    onClick={handleApplyPromo}
                    disabled={promoLoading || !promoInput.trim()}
                    className="px-5 py-3 bg-white/[0.06] border border-white/10 text-xs font-bold uppercase tracking-[0.2em] rounded hover:bg-white/10 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {promoLoading ? "..." : "Apply"}
                  </button>
                </div>
                {promoInput.trim() && (
                  <>
                    <input
                      type="email"
                      autoComplete="email"
                      placeholder="Email for your order"
                      value={promoEmail}
                      onChange={(e) => setPromoEmail(e.target.value)}
                      className="mt-2 w-full bg-white/[0.03] border border-white/10 rounded px-4 py-3 text-sm placeholder-gray-600 focus:outline-none focus:border-cyan-500/50 transition-colors"
                    />
                    <p className="mt-2 text-xs text-gray-500">Codes are one use per customer, tied to this email.</p>
                  </>
                )}
              </>
            )}
            {promoError && <p className="mt-2 text-xs text-red-400">{promoError}</p>}
          </div>

          {appliedPromo && (
            <div className="flex items-center justify-between text-sm text-gray-300">
              <span>
                {appliedPromo.code}
                {appliedPromo.percentOff != null && ` (${appliedPromo.percentOff}% off)`}
              </span>
              <span className="text-cyan-400">−{money(discountCents)}</span>
            </div>
          )}

          {/* Total */}
          {selectedRate && (
            <div className="flex items-center justify-between border-b border-white/10 pb-4">
              <div className="text-xs uppercase tracking-[0.25em] text-gray-500">Total</div>
              <div className="text-2xl font-bold text-cyan-400">{money(totalCents)}</div>
            </div>
          )}

          {error && (
            <p className="text-sm text-red-400 bg-red-400/10 border border-red-400/20 rounded px-4 py-3">
              {error}
            </p>
          )}

          <button
            onClick={handlePay}
            disabled={loading || !selectedRateId}
            className="rounded bg-cyan-400 px-5 py-3 text-xs font-bold uppercase tracking-[0.25em] text-black hover:bg-cyan-300 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? "Redirecting..." : "Pay securely with Stripe"}
          </button>

          <p className="text-xs text-gray-500">
            You'll be redirected to Stripe's secure payment page.
          </p>
        </div>
      </div>
    </main>
  );
}
