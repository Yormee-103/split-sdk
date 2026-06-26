import {
  Contract,
  Account,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  scValToNative,
  xdr,
  rpc as SorobanRpc,
} from "@stellar/stellar-sdk";
import type { Payment } from "./types.js";
import type { StellarSplitClientConfig } from "./client.js";

const SHARD_COUNT = 8;

/** Decode a raw contract map into a Payment record. */
function decodePayment(raw: Record<string, unknown>): Payment {
  const payment: Payment = {
    payer: raw.payer as string,
    amount: BigInt((raw.amount as string | number | bigint) ?? 0),
  };

  if (raw.ledger !== undefined && raw.ledger !== null) {
    payment.ledger = Number(raw.ledger);
  }
  if (raw.timestamp !== undefined && raw.timestamp !== null) {
    payment.timestamp = Number(raw.timestamp);
  }
  if (raw.tip !== undefined && raw.tip !== null) {
    payment.tip = BigInt(raw.tip as string | number | bigint);
  }
  if (raw.attestation_hash !== undefined && raw.attestation_hash !== null) {
    payment.attestation_hash = raw.attestation_hash as string;
  }
  if (raw.donate_on_failure !== undefined && raw.donate_on_failure !== null) {
    payment.donate_on_failure = Boolean(raw.donate_on_failure);
  }

  return payment;
}

/**
 * Simulate a single read-only contract call and return the native-decoded result.
 * Returns null when the contract returns no value (empty Option / missing shard).
 */
async function simulateShard(
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig,
  operation: xdr.Operation
): Promise<unknown> {
  const account = await server.getAccount(config.contractId).catch(() => null);
  const sourceAccount = account ?? new Account(config.contractId, "0");

  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(simResult)) {
    return null;
  }

  const retval = (simResult as SorobanRpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  if (!retval) return null;

  return scValToNative(retval);
}

/**
 * Fetch payments from a single shard index for an invoice.
 *
 * Tries the primary contract method first (`get_payment_shard`), then falls
 * back to `get_payment_shard_persistent` and `get_payment_shard_instance` to
 * support both Soroban persistent and instance storage layouts.
 */
async function fetchShard(
  invoiceId: string,
  shardIndex: number,
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig
): Promise<Payment[]> {
  const contract = new Contract(config.contractId);
  const invoiceArg = nativeToScVal(BigInt(invoiceId), { type: "u64" });
  const shardArg = nativeToScVal(shardIndex, { type: "u32" });

  // Try primary method first, then persistent/instance variants.
  const methods = [
    "get_payment_shard",
    "get_payment_shard_persistent",
    "get_payment_shard_instance",
  ];

  for (const method of methods) {
    const operation = contract.call(method, invoiceArg, shardArg);
    let raw: unknown;
    try {
      raw = await simulateShard(server, config, operation);
    } catch {
      continue;
    }

    if (raw === null || raw === undefined) continue;

    const items = Array.isArray(raw) ? raw : [];
    return items.map((item) => decodePayment(item as Record<string, unknown>));
  }

  return [];
}

/**
 * Fetch the full payment history for an invoice by loading all 8 payment
 * shards concurrently and merging the results into a single chronologically
 * sorted list.
 *
 * @param invoiceId - The invoice ID whose payment history to load.
 * @param server    - Soroban RPC server instance.
 * @param config    - SDK client configuration.
 * @returns Merged payment list sorted by ledger sequence (oldest first).
 *          Returns an empty array when no payments have been recorded.
 */
export async function getPaymentHistory(
  invoiceId: string,
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig
): Promise<Payment[]> {
  const shardResults = await Promise.all(
    Array.from({ length: SHARD_COUNT }, (_, i) =>
      fetchShard(invoiceId, i, server, config)
    )
  );

  const merged = shardResults.flat();

  merged.sort((a, b) => {
    const la = a.ledger ?? 0;
    const lb = b.ledger ?? 0;
    return la - lb;
  });

  return merged;
}
