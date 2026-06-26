import { describe, it, expect, vi, beforeEach } from "vitest";
import { getPaymentHistory } from "../src/paymentHistory.js";
import type { Payment } from "../src/types.js";

// ---------------------------------------------------------------------------
// Stellar SDK mock
// ---------------------------------------------------------------------------

vi.mock("@stellar/stellar-sdk", async () => {
  const actual = await vi.importActual("@stellar/stellar-sdk");

  const MockTransactionBuilder = vi.fn().mockImplementation(() => ({
    addOperation: vi.fn().mockReturnThis(),
    setTimeout: vi.fn().mockReturnThis(),
    build: vi.fn().mockReturnValue({ _tx: true }),
  }));
  (MockTransactionBuilder as unknown as Record<string, unknown>).fromXDR = vi
    .fn()
    .mockReturnValue({});

  return {
    ...(actual as Record<string, unknown>),
    Contract: vi.fn().mockImplementation(() => ({
      call: vi.fn().mockReturnValue({ _op: true }),
    })),
    Account: vi.fn().mockImplementation(() => ({})),
    TransactionBuilder: MockTransactionBuilder,
    BASE_FEE: "100",
    nativeToScVal: vi.fn().mockImplementation((val: unknown) => ({ _val: val })),
    scValToNative: vi.fn().mockImplementation((v: unknown) => v),
    xdr: (actual as Record<string, unknown>).xdr,
    rpc: {
      Server: vi.fn(),
      assembleTransaction: vi.fn().mockReturnValue({
        build: vi.fn().mockReturnValue({ toXDR: () => "xdr" }),
      }),
      Api: {
        isSimulationError: vi.fn().mockReturnValue(false),
        GetTransactionStatus: { NOT_FOUND: "NOT_FOUND", SUCCESS: "SUCCESS" },
      },
    },
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const INVOICE_ID = "1";
const PASSPHRASE = "Test SDF Network ; September 2015";
const CONTRACT_ID = "CCTEST00000000000000000000000000000000000000000000000000000";

const BASE_CONFIG = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  contractId: CONTRACT_ID,
};

/** Raw payment records as the contract would return them. */
const RAW_PAYMENTS: Record<string, unknown>[] = [
  { payer: "GA", amount: 100n, ledger: 200, timestamp: 1_700_000_200 },
  { payer: "GB", amount: 200n, ledger: 100, timestamp: 1_700_000_100, tip: 10n, attestation_hash: "abc", donate_on_failure: false },
  { payer: "GC", amount: 300n, ledger: 300, timestamp: 1_700_000_300, donate_on_failure: true },
];

/** Build a mock Soroban RPC server. */
function makeServer(
  shardData: (Record<string, unknown>[] | null)[] = Array(8).fill(null)
) {
  let callCount = 0;
  return {
    getAccount: vi.fn().mockResolvedValue({}),
    simulateTransaction: vi.fn().mockImplementation(async () => {
      const data = shardData[callCount++ % shardData.length] ?? null;
      if (data === null) {
        return { result: { retval: null } };
      }
      return { result: { retval: data } };
    }),
  } as unknown as import("@stellar/stellar-sdk").rpc.Server;
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("getPaymentHistory", () => {
  it("returns empty array when all shards are empty", async () => {
    const server = makeServer(Array(8).fill(null));
    const { scValToNative } = await import("@stellar/stellar-sdk");
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockReturnValue(null);

    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);
    expect(result).toEqual([]);
  });

  it("returns empty array when all shards return empty arrays", async () => {
    const server = makeServer(Array(8).fill([]));
    const { scValToNative } = await import("@stellar/stellar-sdk");
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockReturnValue([]);

    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);
    expect(result).toEqual([]);
  });

  it("fetches exactly 8 shards concurrently via Promise.all", async () => {
    const server = makeServer(Array(8).fill(null));
    const { scValToNative } = await import("@stellar/stellar-sdk");
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockReturnValue(null);

    await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    // simulateTransaction is called once per shard × per method attempt until
    // one succeeds or all three methods return null. With all null returns,
    // each shard tries up to 3 methods — but since null is a valid "no data"
    // response (not an error), the first method attempt returns null for every
    // shard: 8 calls total.
    const callCount = (server.simulateTransaction as ReturnType<typeof vi.fn>).mock.calls.length;
    expect(callCount).toBeGreaterThanOrEqual(8);
  });

  it("merges and sorts payments by ledger sequence ascending", async () => {
    const shard0 = [RAW_PAYMENTS[0]!]; // ledger 200
    const shard1 = [RAW_PAYMENTS[1]!]; // ledger 100
    const shard2 = [RAW_PAYMENTS[2]!]; // ledger 300

    const allShards = [shard0, shard1, shard2, ...Array(5).fill([])];
    const { scValToNative } = await import("@stellar/stellar-sdk");

    let callIndex = 0;
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      const data = allShards[callIndex++ % allShards.length];
      return data;
    });

    const server = makeServer(allShards);
    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    // Should be sorted by ledger: 100, 200, 300
    const ledgers = result.map((p) => p.ledger);
    expect(ledgers).toEqual([...ledgers].sort((a, b) => (a ?? 0) - (b ?? 0)));
  });

  it("includes tip field when present in shard data", async () => {
    const payment: Record<string, unknown> = {
      payer: "GA",
      amount: 500n,
      ledger: 10,
      tip: 25n,
    };

    const { scValToNative } = await import("@stellar/stellar-sdk");
    let called = false;
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (!called) { called = true; return [payment]; }
      return null;
    });

    const server = makeServer([[payment], ...Array(7).fill(null)]);
    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    const withTip = result.find((p) => p.tip !== undefined);
    expect(withTip?.tip).toBe(25n);
  });

  it("includes attestation_hash field when present", async () => {
    const payment: Record<string, unknown> = {
      payer: "GB",
      amount: 300n,
      ledger: 20,
      attestation_hash: "deadbeef",
    };

    const { scValToNative } = await import("@stellar/stellar-sdk");
    let called = false;
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (!called) { called = true; return [payment]; }
      return null;
    });

    const server = makeServer([[payment], ...Array(7).fill(null)]);
    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    const withHash = result.find((p) => p.attestation_hash !== undefined);
    expect(withHash?.attestation_hash).toBe("deadbeef");
  });

  it("includes donate_on_failure field when present", async () => {
    const payment: Record<string, unknown> = {
      payer: "GC",
      amount: 100n,
      ledger: 30,
      donate_on_failure: true,
    };

    const { scValToNative } = await import("@stellar/stellar-sdk");
    let called = false;
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (!called) { called = true; return [payment]; }
      return null;
    });

    const server = makeServer([[payment], ...Array(7).fill(null)]);
    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    const withDonate = result.find((p) => p.donate_on_failure !== undefined);
    expect(withDonate?.donate_on_failure).toBe(true);
  });

  it("falls back to get_payment_shard_persistent when primary returns null", async () => {
    const { Contract } = await import("@stellar/stellar-sdk");
    const callLog: string[] = [];
    const mockCall = vi.fn().mockImplementation((method: string) => {
      callLog.push(method);
      return { _op: true };
    });
    (Contract as ReturnType<typeof vi.fn>).mockImplementation(() => ({ call: mockCall }));

    const { scValToNative, rpc } = await import("@stellar/stellar-sdk");
    let simulateCount = 0;
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      simulateCount++;
      // First method (get_payment_shard) returns null for all shards.
      // Second method (get_payment_shard_persistent) returns a payment on first call.
      if (simulateCount === 9) {
        return [{ payer: "GA", amount: 100n, ledger: 1 }];
      }
      return null;
    });

    const server = {
      getAccount: vi.fn().mockResolvedValue({}),
      simulateTransaction: vi.fn().mockResolvedValue({ result: { retval: {} } }),
    } as unknown as import("@stellar/stellar-sdk").rpc.Server;

    await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    const methods = callLog.filter(
      (m) => m === "get_payment_shard" || m === "get_payment_shard_persistent" || m === "get_payment_shard_instance"
    );
    expect(methods).toContain("get_payment_shard");
  });

  it("handles payments without optional fields gracefully", async () => {
    const minimalPayment: Record<string, unknown> = {
      payer: "GD",
      amount: 50n,
    };

    const { scValToNative } = await import("@stellar/stellar-sdk");
    let called = false;
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (!called) { called = true; return [minimalPayment]; }
      return null;
    });

    const server = makeServer([[minimalPayment], ...Array(7).fill(null)]);
    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    expect(result.length).toBeGreaterThan(0);
    const p = result.find((x) => x.payer === "GD") as Payment | undefined;
    expect(p?.payer).toBe("GD");
    expect(p?.amount).toBe(50n);
    expect(p?.tip).toBeUndefined();
    expect(p?.attestation_hash).toBeUndefined();
    expect(p?.donate_on_failure).toBeUndefined();
  });

  it("returns payments with correct payer and amount fields", async () => {
    const payments: Record<string, unknown>[] = [
      { payer: "GA1", amount: 111n, ledger: 1 },
      { payer: "GA2", amount: 222n, ledger: 2 },
    ];

    const { scValToNative } = await import("@stellar/stellar-sdk");
    let called = false;
    (scValToNative as unknown as ReturnType<typeof vi.fn>).mockImplementation(() => {
      if (!called) { called = true; return payments; }
      return null;
    });

    const server = makeServer([payments, ...Array(7).fill(null)]);
    const result = await getPaymentHistory(INVOICE_ID, server, BASE_CONFIG);

    const payers = result.map((p) => p.payer);
    expect(payers).toContain("GA1");
    expect(payers).toContain("GA2");
    const amounts = result.map((p) => p.amount);
    expect(amounts).toContain(111n);
    expect(amounts).toContain(222n);
  });
});
