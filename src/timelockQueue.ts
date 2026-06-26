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
import type { TimelockAction, ActionStatus } from "./types.js";
import type { StellarSplitClientConfig } from "./client.js";
import { signTransaction } from "./wallet.js";

/** Encode a TimelockAction into the Soroban ScVal the contract expects. */
function encodeAction(action: TimelockAction): xdr.ScVal {
  if (action.type === "treasury_change") {
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: nativeToScVal("type", { type: "symbol" }) as xdr.ScVal,
        val: nativeToScVal("treasury_change", { type: "symbol" }) as xdr.ScVal,
      }),
      new xdr.ScMapEntry({
        key: nativeToScVal("new_treasury", { type: "symbol" }) as xdr.ScVal,
        val: nativeToScVal(action.newTreasury, { type: "address" }) as xdr.ScVal,
      }),
    ]);
  }
  return xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: nativeToScVal("type", { type: "symbol" }) as xdr.ScVal,
      val: nativeToScVal("fee_change", { type: "symbol" }) as xdr.ScVal,
    }),
    new xdr.ScMapEntry({
      key: nativeToScVal("new_fee_bps", { type: "symbol" }) as xdr.ScVal,
      val: nativeToScVal(action.newFeeBps, { type: "u32" }) as xdr.ScVal,
    }),
  ]);
}

/** Decode a raw contract map back to a TimelockAction. */
function decodeAction(raw: Record<string, unknown>): TimelockAction {
  const type = raw.type as string;
  if (type === "treasury_change") {
    return { type: "treasury_change", newTreasury: raw.new_treasury as string };
  }
  if (type === "fee_change") {
    return { type: "fee_change", newFeeBps: Number(raw.new_fee_bps) };
  }
  throw new Error(`Unknown timelock action type: ${type}`);
}

async function _simulateView(
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig,
  operation: xdr.Operation
): Promise<unknown> {
  const contractId = config.contractId;
  const account = await server.getAccount(contractId).catch(() => null);
  const sourceAccount = account ?? new Account(contractId, "0");

  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(simResult)) {
    throw new Error(`Simulation failed: ${simResult.error}`);
  }

  const returnVal = (simResult as SorobanRpc.Api.SimulateTransactionSuccessResponse).result?.retval;
  if (!returnVal) throw new Error("No return value from simulation");

  return scValToNative(returnVal);
}

async function _submitTx(
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig,
  sourceAddress: string,
  operation: xdr.Operation,
  adapter?: { signTransaction(xdr: string, network: string): Promise<string> } | null
): Promise<{ txHash: string; returnValue: xdr.ScVal }> {
  const account = await server.getAccount(sourceAddress);

  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const simResult = await server.simulateTransaction(tx);
  if (SorobanRpc.Api.isSimulationError(simResult)) {
    throw new Error(`Simulation failed: ${simResult.error}`);
  }

  const preparedTx = SorobanRpc.assembleTransaction(tx, simResult).build();
  const signedXdr = await (adapter
    ? adapter.signTransaction(preparedTx.toXDR(), config.networkPassphrase)
    : signTransaction(preparedTx.toXDR(), config.networkPassphrase));

  const sendResult = await server.sendTransaction(
    TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase)
  );

  if (sendResult.status === "ERROR") {
    throw new Error(`Transaction failed: ${JSON.stringify(sendResult.errorResult)}`);
  }

  const txHash = sendResult.hash;
  let getResult = await server.getTransaction(txHash);
  let attempts = 0;
  while (
    getResult.status === SorobanRpc.Api.GetTransactionStatus.NOT_FOUND &&
    attempts < 20
  ) {
    await new Promise((r) => setTimeout(r, 1500));
    getResult = await server.getTransaction(txHash);
    attempts++;
  }

  if (getResult.status !== SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`Transaction not confirmed: ${getResult.status}`);
  }

  const returnValue =
    (getResult as SorobanRpc.Api.GetSuccessfulTransactionResponse).returnValue ??
    xdr.ScVal.scvVoid();

  return { txHash, returnValue };
}

/**
 * Queue a treasury or fee-change action on the timelock contract.
 *
 * @returns The queued actionId and the transaction hash.
 */
export async function queueAction(
  action: TimelockAction,
  admin: string,
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig,
  adapter?: { signTransaction(xdr: string, network: string): Promise<string> } | null
): Promise<{ actionId: string; txHash: string }> {
  const contract = new Contract(config.contractId);
  const operation = contract.call("queue_action", encodeAction(action), nativeToScVal(admin, { type: "address" }));
  const result = await _submitTx(server, config, admin, operation, adapter);
  const actionId = scValToNative(result.returnValue).toString();
  return { actionId, txHash: result.txHash };
}

/**
 * Execute a queued timelock action once the lock period has elapsed.
 *
 * @returns The transaction hash.
 */
export async function executeAction(
  actionId: string,
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig,
  adapter?: { signTransaction(xdr: string, network: string): Promise<string> } | null
): Promise<{ txHash: string }> {
  const contract = new Contract(config.contractId);
  const operation = contract.call(
    "execute_action",
    nativeToScVal(BigInt(actionId), { type: "u64" })
  );
  const result = await _submitTx(server, config, config.contractId, operation, adapter);
  return { txHash: result.txHash };
}

/**
 * Cancel a queued timelock action before it executes.
 *
 * @returns The transaction hash.
 */
export async function cancelAction(
  actionId: string,
  admin: string,
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig,
  adapter?: { signTransaction(xdr: string, network: string): Promise<string> } | null
): Promise<{ txHash: string }> {
  const contract = new Contract(config.contractId);
  const operation = contract.call(
    "cancel_action",
    nativeToScVal(BigInt(actionId), { type: "u64" }),
    nativeToScVal(admin, { type: "address" })
  );
  const result = await _submitTx(server, config, admin, operation, adapter);
  return { txHash: result.txHash };
}

/**
 * Fetch the current status of a queued timelock action.
 *
 * @returns ActionStatus if the actionId exists, null otherwise.
 */
export async function getActionStatus(
  actionId: string,
  server: SorobanRpc.Server,
  config: StellarSplitClientConfig
): Promise<ActionStatus | null> {
  const contract = new Contract(config.contractId);
  const operation = contract.call(
    "get_action_status",
    nativeToScVal(BigInt(actionId), { type: "u64" })
  );

  let raw: unknown;
  try {
    raw = await _simulateView(server, config, operation);
  } catch {
    return null;
  }

  if (raw === null || raw === undefined) return null;

  const obj = raw as Record<string, unknown>;
  return {
    action: decodeAction(obj.action as Record<string, unknown>),
    queuedAt: Number(obj.queued_at),
    executed: Boolean(obj.executed),
  };
}
