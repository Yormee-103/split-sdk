import type { Invoice } from "./types.js";

/** Result returned by {@link calculatePenalty}. */
export interface PenaltyResult {
  /** The penalty rate that applied, in basis points (0 when no penalty). */
  penaltyBps: number;
  /** Penalty amount in stroops derived from the invoice total. */
  penaltyAmount: bigint;
  /**
   * Index of the matched penalty tier (0-based), or `null` when no penalty
   * applies (payment is on time or the invoice has no penalty configuration).
   */
  tier: number | null;
}

/**
 * Compute the late-payment penalty owed for an invoice.
 *
 * Mirrors the on-chain penalty logic exactly:
 *  1. If `paymentTimestamp` is before `penalty_deadline`, return zero.
 *  2. Walk tiers in ascending `afterSeconds` order; the highest tier whose
 *     activation time (`penalty_deadline + afterSeconds`) has been reached
 *     by `paymentTimestamp` wins.
 *  3. `penaltyAmount = totalOwed * penaltyBps / 10_000`, where `totalOwed`
 *     is the sum of all recipient amounts on the invoice.
 *
 * @param invoice          - The invoice to evaluate.
 * @param paymentTimestamp - Unix timestamp (seconds) of the payment.
 */
export function calculatePenalty(
  invoice: Invoice,
  paymentTimestamp: number
): PenaltyResult {
  const { penalty_deadline, penalty_tiers } = invoice;

  if (
    penalty_deadline === undefined ||
    !penalty_tiers ||
    penalty_tiers.length === 0 ||
    paymentTimestamp < penalty_deadline
  ) {
    return { penaltyBps: 0, penaltyAmount: 0n, tier: null };
  }

  const sorted = [...penalty_tiers].sort(
    (a, b) => a.afterSeconds - b.afterSeconds
  );

  let matchedIndex: number | null = null;
  let matchedBps = 0;

  for (let i = 0; i < sorted.length; i++) {
    const activatesAt = penalty_deadline + sorted[i]!.afterSeconds;
    if (paymentTimestamp >= activatesAt) {
      matchedIndex = i;
      matchedBps = sorted[i]!.bps;
    } else {
      break;
    }
  }

  if (matchedIndex === null) {
    return { penaltyBps: 0, penaltyAmount: 0n, tier: null };
  }

  const totalOwed = invoice.recipients.reduce(
    (sum, r) => sum + r.amount,
    0n
  );
  const penaltyAmount = (totalOwed * BigInt(matchedBps)) / 10_000n;

  return { penaltyBps: matchedBps, penaltyAmount, tier: matchedIndex };
}
