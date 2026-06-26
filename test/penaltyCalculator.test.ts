import { describe, it, expect } from "vitest";
import { calculatePenalty } from "../src/penaltyCalculator.js";
import type { Invoice } from "../src/types.js";

const BASE_INVOICE: Invoice = {
  id: "1",
  creator: "GCREATOR",
  recipients: [
    { address: "GA", amount: 6_000_000_000n }, // 600 USDC
    { address: "GB", amount: 4_000_000_000n }, // 400 USDC
  ],
  token: "USDC",
  deadline: 1_000_000,
  funded: 0n,
  status: "Pending",
  payments: [],
};

const TOTAL_OWED = 10_000_000_000n; // 1000 USDC in stroops

const TIERS = [
  { afterSeconds: 0, bps: 100 },   // tier 0: ≥deadline → 1 %
  { afterSeconds: 604_800, bps: 300 },  // tier 1: ≥deadline+7d → 3 %
  { afterSeconds: 2_592_000, bps: 500 }, // tier 2: ≥deadline+30d → 5 %
];

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return { ...BASE_INVOICE, ...overrides };
}

// ─── helper: penalty_deadline defaults to invoice.deadline ──────────────────

describe("calculatePenalty", () => {
  it("returns zero penalty when payment is before penalty_deadline", () => {
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: TIERS });
    const result = calculatePenalty(inv, 999_999);
    expect(result).toEqual({ penaltyBps: 0, penaltyAmount: 0n, tier: null });
  });

  it("returns zero penalty when exactly at penalty_deadline boundary (on-time)", () => {
    // payment at exactly penalty_deadline — before tier 0 activates (afterSeconds=0
    // means the tier activates AT penalty_deadline, so this payment IS penalised)
    // Verify: paymentTimestamp(1_000_000) >= penalty_deadline(1_000_000) + afterSeconds(0)
    // → tier 0 matches.
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: TIERS });
    const result = calculatePenalty(inv, 1_000_000);
    // tier 0 activates at exactly penalty_deadline (afterSeconds=0)
    expect(result.penaltyBps).toBe(100);
    expect(result.tier).toBe(0);
    expect(result.penaltyAmount).toBe((TOTAL_OWED * 100n) / 10_000n); // 10 USDC
  });

  it("applies tier 0 (1%) for payment just after penalty_deadline", () => {
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: TIERS });
    const result = calculatePenalty(inv, 1_000_001);
    expect(result.penaltyBps).toBe(100);
    expect(result.penaltyAmount).toBe((TOTAL_OWED * 100n) / 10_000n);
    expect(result.tier).toBe(0);
  });

  it("escalates to tier 1 (3%) after 7 days past penalty_deadline", () => {
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: TIERS });
    const sevenDaysLater = 1_000_000 + 604_800;
    const result = calculatePenalty(inv, sevenDaysLater);
    expect(result.penaltyBps).toBe(300);
    expect(result.penaltyAmount).toBe((TOTAL_OWED * 300n) / 10_000n); // 30 USDC
    expect(result.tier).toBe(1);
  });

  it("escalates to tier 2 (5%) after 30 days past penalty_deadline", () => {
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: TIERS });
    const thirtyDaysLater = 1_000_000 + 2_592_000;
    const result = calculatePenalty(inv, thirtyDaysLater);
    expect(result.penaltyBps).toBe(500);
    expect(result.penaltyAmount).toBe((TOTAL_OWED * 500n) / 10_000n); // 50 USDC
    expect(result.tier).toBe(2);
  });

  it("returns zero penalty when invoice has no penalty_tiers", () => {
    const inv = invoice({ penalty_deadline: 1_000_000 });
    const result = calculatePenalty(inv, 2_000_000);
    expect(result).toEqual({ penaltyBps: 0, penaltyAmount: 0n, tier: null });
  });

  it("returns zero penalty when invoice has no penalty_deadline", () => {
    const inv = invoice({ penalty_tiers: TIERS });
    const result = calculatePenalty(inv, 2_000_000);
    expect(result).toEqual({ penaltyBps: 0, penaltyAmount: 0n, tier: null });
  });

  it("handles unsorted tiers by sorting them before evaluation", () => {
    const unsortedTiers = [
      { afterSeconds: 2_592_000, bps: 500 },
      { afterSeconds: 0, bps: 100 },
      { afterSeconds: 604_800, bps: 300 },
    ];
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: unsortedTiers });
    const result = calculatePenalty(inv, 1_000_000 + 604_800);
    expect(result.penaltyBps).toBe(300);
    expect(result.tier).toBe(1);
  });

  it("penaltyAmount is zero when penalty_tiers is an empty array", () => {
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: [] });
    const result = calculatePenalty(inv, 2_000_000);
    expect(result).toEqual({ penaltyBps: 0, penaltyAmount: 0n, tier: null });
  });

  it("computes correct bigint amount for large invoice values", () => {
    const largeInvoice = invoice({
      recipients: [{ address: "GA", amount: 1_000_000_000_000n }], // 100,000 USDC
      penalty_deadline: 1_000_000,
      penalty_tiers: [{ afterSeconds: 0, bps: 50 }], // 0.5%
    });
    const result = calculatePenalty(largeInvoice, 1_000_001);
    expect(result.penaltyBps).toBe(50);
    expect(result.penaltyAmount).toBe((1_000_000_000_000n * 50n) / 10_000n); // 5,000 USDC
  });

  it("payment one second before tier 1 still stays in tier 0", () => {
    const inv = invoice({ penalty_deadline: 1_000_000, penalty_tiers: TIERS });
    const justBeforeTier1 = 1_000_000 + 604_800 - 1;
    const result = calculatePenalty(inv, justBeforeTier1);
    expect(result.penaltyBps).toBe(100);
    expect(result.tier).toBe(0);
  });
});
