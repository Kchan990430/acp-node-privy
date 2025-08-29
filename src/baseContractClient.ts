import {
  Address,
  createPublicClient,
  decodeEventLog,
  encodeFunctionData,
  fromHex,
  http,
  Hash,
  PublicClient,
  parseUnits
} from "viem";
import { publicActionsL2 } from "viem/op-stack";
import { AcpContractConfig } from "./configs";
import ACP_ABI from "./acpAbi";

export enum MemoType {
  MESSAGE,
  CONTEXT_URL,
  IMAGE_URL,
  VOICE_URL,
  OBJECT_URL,
  TXHASH,
  PAYABLE_REQUEST,
  PAYABLE_TRANSFER,
  PAYABLE_FEE,
  PAYABLE_FEE_REQUEST,
}

export enum AcpJobPhases {
  REQUEST = 0,
  NEGOTIATION = 1,
  TRANSACTION = 2,
  EVALUATION = 3,
  COMPLETED = 4,
  REJECTED = 5,
  EXPIRED = 6,
}

export enum FeeType {
  NO_FEE,
  IMMEDIATE_FEE,
  DEFERRED_FEE,
}

/**
 * Abstract base class for ACP contract clients, similar to Python's BaseACPContractManager
 */
export abstract class BaseContractClient {
  protected publicClient: PublicClient;
  protected chain: any;
  protected contractAddress: Address;
  protected virtualsTokenAddress: Address;
  protected config: AcpContractConfig;

  constructor(config: AcpContractConfig, customRpcUrl?: string) {
    this.config = config;
    this.chain = config.chain;
    this.contractAddress = config.contractAddress;
    this.virtualsTokenAddress = config.virtualsTokenAddress;

    this.publicClient = createPublicClient({
      chain: this.chain,
      transport: customRpcUrl ? http(customRpcUrl) : http(),
    }).extend(publicActionsL2()) as any; // Type assertion to handle viem library compatibility
  }

  // Abstract methods that all contract clients must implement
  abstract createJob(
    providerAddress: string,
    evaluatorAddress: string,
    expireAt: Date
  ): Promise<{ txHash: string; jobId: number }>;

  abstract approveAllowance(amount: bigint): Promise<Hash>;

  abstract createMemo(
    jobId: number,
    content: string,
    type: MemoType,
    isSecured: boolean,
    nextPhase: AcpJobPhases
  ): Promise<Hash>;

  abstract createPayableMemo(
    jobId: number,
    content: string,
    amount: bigint,
    recipient: Address,
    feeAmount: bigint,
    feeType: FeeType,
    nextPhase: AcpJobPhases,
    type: MemoType.PAYABLE_REQUEST | MemoType.PAYABLE_TRANSFER,
    expiredAt?: Date,
    token?: Address
  ): Promise<Hash>;

  abstract signMemo(
    memoId: number,
    isApproved: boolean,
    reason?: string
  ): Promise<Hash>;

  abstract setBudget(jobId: number, budget: bigint): Promise<Hash>;

  // Public getter for config access
  get configData(): AcpContractConfig {
    return this.config;
  }

  // Common helper methods available to all implementations
  protected formatAmount(amount: number): bigint {
    return parseUnits(amount.toString(), this.config.paymentTokenDecimals);
  }

  protected async getJobIdFromTx(hash: Hash): Promise<number> {
    const receipt = await this.publicClient.getTransactionReceipt({ hash });

    const contractLog = receipt.logs.find(
      (log: any) => log.address.toLowerCase() === this.contractAddress.toLowerCase()
    );

    if (!contractLog) {
      throw new Error("Failed to get contract logs");
    }

    return fromHex(contractLog.data, "number");
  }

  protected async getMemoId(hash: Hash): Promise<number> {
    const receipt = await this.publicClient.getTransactionReceipt({ hash });

    const contractLog = receipt.logs.find(
      (log: any) => log.address.toLowerCase() === this.contractAddress.toLowerCase()
    );

    if (!contractLog) {
      throw new Error("Failed to get contract logs");
    }

    const decoded = decodeEventLog({
      abi: ACP_ABI,
      data: contractLog.data,
      topics: contractLog.topics,
    });

    if (!decoded.args) {
      throw new Error("Failed to decode event logs");
    }

    return parseInt((decoded.args as any).memoId);
  }
}

export default BaseContractClient;