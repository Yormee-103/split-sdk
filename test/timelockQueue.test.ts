import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  queueAction,
  executeAction,
  cancelAction,
  getActionStatus,
} from "../src/timelockQueue.js";
import type { TimelockAction, ActionStatus } from "../src/types.js";

// ---------------------------------------------------------------------------
// Stellar SDK mock
// ---------------------------------------------------------------------------

const _ops: unknown[] = [];

vi.mock("@stellar/stellar-sdk", async () => {
  const actual = await vi.importActual("@stellar/stellar-sdk");

  const addOperation = vi.fn().mockImplementation(function (
    this: unknown,
    op: unknown
  ) {
    _ops.push(op);
    return this;
  });

  const MockTransactionBuilder = vi.fn().mockImplementation(() => ({
    addOperation,
    setTimeout: vi.fn().mockReturnThis(),
    build: vi.fn().mockReturnValue({ toXDR: () => "base64xdr" }),
  }));
  (MockTransactionBuilder as unknown as Record<string, unknown>).fromXDR = vi
    .fn()
    .mockReturnValue({});

  return {
    ...(actual as Record<string, unknown>),
    Contract: vi.fn().mockImplementation(() => ({
      call: vi.fn().mockReturnValue({ _contractOp: true }),
    })),
    Account: vi.fn().mockImplementation(() => ({})),
    TransactionBuilder: MockTransactionBuilder,
    BASE_FEE: "100",
    nativeToScVal: vi.fn().mockImplementation((val: unknown) => ({ _scVal: val })),
    scValToNative: vi.fn().mockImplementation((val: unknown) => {
      if (val && typeof val === "object" && "_native" in val) {
        return (val as Record<string, unknown>)._native;
      }
      return val;
    }),
    xdr: (actual as Record<string, unknown>).xdr,
    rpc: {
      Server: vi.fn(),
      assembleTransaction: vi.fn().mockReturnValue({
        build: vi.fn().mockReturnValue({ toXDR: () => "preparedxdr" }),
      }),
      Api: {
        isSimulationError: vi.fn().mockReturnValue(false),
        GetTransactionStatus: { NOT_FOUND: "NOT_FOUND", SUCCESS: "SUCCESS" },
      },
    },
  };
});

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const PASSPHRASE = "Test SDF Network ; September 2015";
const CONTRACT_ID = "CCTEST00000000000000000000000000000000000000000000000000000";
const ADMIN = "GADMIN0000000000000000000000000000000000000000000000000000";
const ACTION_ID = "42";

const BASE_CONFIG = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  networkPassphrase: PASSPHRASE,
  contractId: CONTRACT_ID,
};

function makeServer(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    getAccount: vi.fn().mockResolvedValue({}),
    simulateTransaction: vi.fn().mockResolvedValue({
      result: { retval: { _native: ACTION_ID } },
    }),
    sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING", hash: "txhash123" }),
    getTransaction: vi.fn().mockResolvedValue({
      status: "SUCCESS",
      returnValue: { _native: ACTION_ID },
    }),
    ...overrides,
  } as unknown as import("@stellar/stellar-sdk").rpc.Server;
}

const mockAdapter = {
  getAddress: vi.fn().mockResolvedValue(ADMIN),
  signTransaction: vi.fn().mockResolvedValue("signedxdr"),
};

beforeEach(() => {
  _ops.length = 0;
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// queueAction
// ---------------------------------------------------------------------------

describe("queueAction", () => {
  it("returns actionId and txHash for treasury_change", async () => {
    const action: TimelockAction = { type: "treasury_change", newTreasury: ADMIN };
    const server = makeServer();

    const result = await queueAction(action, ADMIN, server, BASE_CONFIG, mockAdapter);

    expect(result).toHaveProperty("actionId");
    expect(result).toHaveProperty("txHash");
    expect(typeof result.actionId).toBe("string");
    expect(typeof result.txHash).toBe("string");
  });

  it("returns actionId and txHash for fee_change", async () => {
    const action: TimelockAction = { type: "fee_change", newFeeBps: 150 };
    const server = makeServer();

    const result = await queueAction(action, ADMIN, server, BASE_CONFIG, mockAdapter);

    expect(result).toHaveProperty("actionId");
    expect(result).toHaveProperty("txHash");
  });

  it("calls contract queue_action with admin address", async () => {
    const { Contract } = await import("@stellar/stellar-sdk");
    const mockCall = vi.fn().mockReturnValue({ _contractOp: true });
    (Contract as ReturnType<typeof vi.fn>).mockImplementation(() => ({ call: mockCall }));

    const action: TimelockAction = { type: "fee_change", newFeeBps: 50 };
    const server = makeServer();

    await queueAction(action, ADMIN, server, BASE_CONFIG, mockAdapter);

    expect(mockCall).toHaveBeenCalledWith(
      "queue_action",
      expect.anything(),
      expect.anything()
    );
  });

  it("throws when the server rejects the transaction", async () => {
    const server = makeServer({
      sendTransaction: vi.fn().mockResolvedValue({
        status: "ERROR",
        errorResult: "bad request",
      }),
    });

    const action: TimelockAction = { type: "fee_change", newFeeBps: 50 };

    await expect(
      queueAction(action, ADMIN, server, BASE_CONFIG, mockAdapter)
    ).rejects.toThrow(/Transaction failed/);
  });

  it("throws when simulation fails", async () => {
    const { rpc } = await import("@stellar/stellar-sdk");
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);

    const server = makeServer({
      simulateTransaction: vi.fn().mockResolvedValue({ error: "sim error" }),
    });

    const action: TimelockAction = { type: "treasury_change", newTreasury: ADMIN };

    await expect(
      queueAction(action, ADMIN, server, BASE_CONFIG, mockAdapter)
    ).rejects.toThrow(/Simulation failed/);
  });
});

// ---------------------------------------------------------------------------
// executeAction
// ---------------------------------------------------------------------------

describe("executeAction", () => {
  it("returns txHash on success", async () => {
    const server = makeServer();
    const result = await executeAction(ACTION_ID, server, BASE_CONFIG, mockAdapter);

    expect(result).toHaveProperty("txHash", "txhash123");
  });

  it("calls contract execute_action with actionId", async () => {
    const { Contract } = await import("@stellar/stellar-sdk");
    const mockCall = vi.fn().mockReturnValue({ _contractOp: true });
    (Contract as ReturnType<typeof vi.fn>).mockImplementation(() => ({ call: mockCall }));

    const server = makeServer();
    await executeAction(ACTION_ID, server, BASE_CONFIG, mockAdapter);

    expect(mockCall).toHaveBeenCalledWith("execute_action", expect.anything());
  });

  it("throws when the transaction is not confirmed", async () => {
    const server = makeServer({
      sendTransaction: vi.fn().mockResolvedValue({ status: "PENDING", hash: "txhash" }),
      getTransaction: vi.fn().mockResolvedValue({ status: "FAILED" }),
    });

    await expect(
      executeAction(ACTION_ID, server, BASE_CONFIG, mockAdapter)
    ).rejects.toThrow(/not confirmed/);
  });
});

// ---------------------------------------------------------------------------
// cancelAction
// ---------------------------------------------------------------------------

describe("cancelAction", () => {
  it("returns txHash on success", async () => {
    const server = makeServer();
    const result = await cancelAction(ACTION_ID, ADMIN, server, BASE_CONFIG, mockAdapter);

    expect(result).toHaveProperty("txHash", "txhash123");
  });

  it("calls contract cancel_action with actionId and admin", async () => {
    const { Contract } = await import("@stellar/stellar-sdk");
    const mockCall = vi.fn().mockReturnValue({ _contractOp: true });
    (Contract as ReturnType<typeof vi.fn>).mockImplementation(() => ({ call: mockCall }));

    const server = makeServer();
    await cancelAction(ACTION_ID, ADMIN, server, BASE_CONFIG, mockAdapter);

    expect(mockCall).toHaveBeenCalledWith(
      "cancel_action",
      expect.anything(),
      expect.anything()
    );
  });

  it("throws when the server rejects the transaction", async () => {
    const server = makeServer({
      sendTransaction: vi.fn().mockResolvedValue({
        status: "ERROR",
        errorResult: "unauthorized",
      }),
    });

    await expect(
      cancelAction(ACTION_ID, ADMIN, server, BASE_CONFIG, mockAdapter)
    ).rejects.toThrow(/Transaction failed/);
  });
});

// ---------------------------------------------------------------------------
// getActionStatus
// ---------------------------------------------------------------------------

describe("getActionStatus", () => {
  it("returns ActionStatus for a treasury_change action", async () => {
    const rawStatus = {
      action: { type: "treasury_change", new_treasury: ADMIN },
      queued_at: 1_700_000_000,
      executed: false,
    };

    const { scValToNative, rpc } = await import("@stellar/stellar-sdk");
    (scValToNative as ReturnType<typeof vi.fn>).mockReturnValueOnce(rawStatus);
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const server = makeServer({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: rawStatus },
      }),
    });

    const status = await getActionStatus(ACTION_ID, server, BASE_CONFIG);

    expect(status).not.toBeNull();
    expect((status as ActionStatus).action.type).toBe("treasury_change");
    expect((status as ActionStatus).queuedAt).toBe(1_700_000_000);
    expect((status as ActionStatus).executed).toBe(false);
  });

  it("returns ActionStatus for a fee_change action", async () => {
    const rawStatus = {
      action: { type: "fee_change", new_fee_bps: 200 },
      queued_at: 1_700_001_000,
      executed: true,
    };

    const { scValToNative, rpc } = await import("@stellar/stellar-sdk");
    (scValToNative as ReturnType<typeof vi.fn>).mockReturnValueOnce(rawStatus);
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const server = makeServer({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: rawStatus },
      }),
    });

    const status = await getActionStatus(ACTION_ID, server, BASE_CONFIG);

    expect(status).not.toBeNull();
    const s = status as ActionStatus;
    expect(s.action.type).toBe("fee_change");
    expect((s.action as Extract<TimelockAction, { type: "fee_change" }>).newFeeBps).toBe(200);
    expect(s.executed).toBe(true);
  });

  it("returns null when the actionId does not exist", async () => {
    const { rpc } = await import("@stellar/stellar-sdk");
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValue(true);

    const server = makeServer({
      simulateTransaction: vi.fn().mockResolvedValue({ error: "not found" }),
    });

    const status = await getActionStatus("9999", server, BASE_CONFIG);
    expect(status).toBeNull();
  });

  it("returns null when the contract returns null", async () => {
    const { scValToNative, rpc } = await import("@stellar/stellar-sdk");
    (scValToNative as ReturnType<typeof vi.fn>).mockReturnValueOnce(null);
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const server = makeServer({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: { retval: null },
      }),
    });

    const status = await getActionStatus(ACTION_ID, server, BASE_CONFIG);
    expect(status).toBeNull();
  });

  it("calls get_action_status with the correct actionId", async () => {
    const { Contract, scValToNative, rpc } = await import("@stellar/stellar-sdk");
    const mockCall = vi.fn().mockReturnValue({ _contractOp: true });
    (Contract as ReturnType<typeof vi.fn>).mockImplementation(() => ({ call: mockCall }));
    (scValToNative as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      action: { type: "fee_change", new_fee_bps: 100 },
      queued_at: 1_700_000_000,
      executed: false,
    });
    (rpc.Api.isSimulationError as unknown as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const server = makeServer({
      simulateTransaction: vi.fn().mockResolvedValue({
        result: {
          retval: {
            action: { type: "fee_change", new_fee_bps: 100 },
            queued_at: 1_700_000_000,
            executed: false,
          },
        },
      }),
    });

    await getActionStatus(ACTION_ID, server, BASE_CONFIG);

    expect(mockCall).toHaveBeenCalledWith("get_action_status", expect.anything());
  });
});
