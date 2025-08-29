import * as crypto from "crypto";

// JSON Canonicalization (RFC 8785) - matches Privy's canonicalize library
function canonicalize(obj: any): string {
  if (obj === null) return 'null';
  if (typeof obj === 'boolean') return obj.toString();
  if (typeof obj === 'number') return obj.toString();
  if (typeof obj === 'string') return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return '[' + obj.map(canonicalize).join(',') + ']';
  }
  if (typeof obj === 'object') {
    const keys = Object.keys(obj).sort();
    const pairs = keys.map(key => JSON.stringify(key) + ':' + canonicalize(obj[key]));
    return '{' + pairs.join(',') + '}';
  }
  throw new Error('Cannot canonicalize value: ' + typeof obj);
}
import { 
  Address, 
  encodeFunctionData,
  erc20Abi,
  Hash
} from "viem";
import { AcpContractConfig, baseAcpConfig } from "./configs";
import ACP_ABI from "./acpAbi";
import { SessionSigner } from "./interfaces";
import { GasSponsorshipManager } from "./gasSponsorship";
import { BaseContractClient, MemoType, AcpJobPhases, FeeType } from "./baseContractClient";

class AcpContractClientV2 extends BaseContractClient {
  private walletId: string;
  private privateKeyBase64: string;
  private gasSponsorshipManager?: GasSponsorshipManager;
  private sessionSigner?: SessionSigner; // Keep for fallback

  constructor(
    walletId: string,
    privateKeyBase64: string,
    walletAddress: Address,
    config: AcpContractConfig = baseAcpConfig,
    customRpcUrl?: string
  ) {
    super(config, customRpcUrl);
    
    if (!privateKeyBase64) {
      throw new Error("privateKeyBase64 is REQUIRED for V2 contract manager");
    }
    if (!walletId) {
      throw new Error("walletId is REQUIRED for V2 contract manager");
    }
    if (!walletAddress) {
      throw new Error("walletAddress is REQUIRED for V2 contract manager");
    }
    
    this.walletId = walletId;
    this.privateKeyBase64 = privateKeyBase64;
    this._walletAddress = walletAddress;
  }

  async init() {
    console.log('Initializing AcpContractClientV2...');
    console.log(`📍 Wallet: ${this.walletId} at ${this._walletAddress}`);
    
    // Set up gas sponsorship as primary transaction method if configured
    if (this.config.paymasterUrl && this.config.bundlerUrl) {
      await this.setupGasSponsorship();
    } else {
      console.log('⚠️ Gas sponsorship not configured - using sponsored relay transactions');
    }
    
    console.log('✅ AcpContractClientV2 initialized');
  }
  
  private _walletAddress: Address;

  // EXACTLY LIKE PYTHON: Prepare transaction data
  private prepareTransaction(
    methodName: string,
    args: any[],
    contractAddress?: Address
  ): { to: string; data: string; value: string } {
    const data = encodeFunctionData({
      abi: contractAddress ? erc20Abi : ACP_ABI,
      functionName: methodName,
      args
    });
    
    return {
      to: contractAddress || this.contractAddress,
      data,
      value: "0x0"
    };
  }

  // EXACTLY LIKE PYTHON: Generate authorization signature for relay
  private generateAuthorizationSignature(
    transactionData: { to: string; data: string; value: string },
    sponsor: boolean = false
  ): string {
    // Match Python's _generate_authorization_signature exactly
    const body = {
      method: "eth_sendTransaction",
      caip2: `eip155:${this.config.chain.id}`,
      chain_type: "ethereum",
      sponsor: sponsor,
      params: {
        transaction: transactionData
      }
    };
    
    if (!this.config.privyAppId) {
      throw new Error("privyAppId is required in config for V2 contract manager");
    }
    
    const signatureHeaders = {
      "privy-app-id": this.config.privyAppId
    };
    
    const payload = {
      version: 1,
      method: "POST",
      url: `https://api.privy.io/v1/wallets/${this.walletId}/rpc`,
      body: body,
      headers: signatureHeaders
    };
    
    // EXACTLY LIKE PRIVY DOCS: canonicalize(payload)
    const serializedPayload = canonicalize(payload);
    const cleanKey = this.privateKeyBase64.replace('wallet-auth:', '');
    
    try {
      // EXACTLY LIKE PRIVY DOCS: Buffer + crypto.createPrivateKey + crypto.sign
      const serializedPayloadBuffer = Buffer.from(serializedPayload);
      
      // Debug: Show what we're trying to sign
      console.log('🔐 Signing payload:', serializedPayload.substring(0, 100) + '...');
      console.log('🔑 Key format:', cleanKey.substring(0, 20) + '...');
      
      // Convert private key to PEM format and create KeyObject
      const privateKeyAsPem = `-----BEGIN PRIVATE KEY-----\n${cleanKey}\n-----END PRIVATE KEY-----`;
      const privateKey = crypto.createPrivateKey({
        key: privateKeyAsPem,
        format: 'pem'
      });
      
      // Sign the payload buffer with the private key (convert Buffer to Uint8Array for TS compatibility)
      const payloadUint8Array = new Uint8Array(serializedPayloadBuffer);
      const signatureBuffer = crypto.sign('sha256', payloadUint8Array, privateKey);
      const signature = signatureBuffer.toString('base64');
      
      console.log('✅ Signature generated successfully');
      return signature;
    } catch (error) {
      console.error('❌ Signature generation failed:', {
        error: (error as Error).toString(),
        keyLength: cleanKey.length,
        keyStart: cleanKey.substring(0, 50),
        payloadStart: serializedPayload.substring(0, 100)
      });
      throw new Error(`Failed to generate authorization signature: ${error}`);
    }
  }

  // EXACTLY LIKE PYTHON: Send relay transaction
  private async sendRelayTransaction(
    transactionData: { to: string; data: string; value?: string },
    authorizationSignature: string
  ): Promise<Hash> {
    // Match Python's _send_transaction exactly
    if (!this.config.privyRelayUrl) {
      throw new Error("privyRelayUrl is required for relay transactions");
    }
    
    const headers = {
      "Content-Type": "application/json",
      "privy-authorization-signature": authorizationSignature,
      "privy-app-id": this.config.privyAppId!
    };
    
    const body = {
      walletId: this.walletId,
      chainId: this.config.chain.id,
      sponsor: false,
      transactionData: {
        to: transactionData.to,
        data: transactionData.data,
        value: transactionData.value || "0x0",
      }
    };
    
    const response = await fetch(this.config.privyRelayUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error(`❌ ACP Relay Error ${response.status}: ${errorText}`);
      console.error(`❌ Request body: ${JSON.stringify(body)}`);
      console.error(`❌ Request headers: ${JSON.stringify(headers)}`);
      throw new Error(`Relay transaction failed: ${errorText}`);
    }
    
    const result = await response.json();
    if (result.hash) {
      return result.hash as Hash;
    }
    throw new Error(`No transaction hash in response: ${JSON.stringify(result)}`);
  }

  private async setupGasSponsorship() {
    try {
      console.log('🚀 Setting up gas sponsorship as primary transaction method...');
      
      if (!this.config.paymasterUrl || !this.config.bundlerUrl) {
        console.log('Paymaster/bundler URLs not configured, skipping gas sponsorship');
        return;
      }


      if (!process.env.PRIVY_APP_SECRET) {
        console.log('PRIVY_APP_SECRET not available, cannot setup gas sponsorship');
        return;
      }

      const gasSponsorshipConfig = {
        paymasterUrl: this.config.paymasterUrl,
        bundlerUrl: this.config.bundlerUrl,
        privyAppId: this.config.privyAppId!,
        privyAppSecret: this.config.privyAppSecret!,
        walletId: this.walletId,
        walletAddress: this._walletAddress,
        privateKeyBase64: this.privateKeyBase64,
        chain: this.config.chain,
        publicClient: this.publicClient,
        authorizationSignatureGenerator: this.generateAuthorizationSignature.bind(this)
      };

      this.gasSponsorshipManager = new GasSponsorshipManager(gasSponsorshipConfig);
      const initialized = await this.gasSponsorshipManager.initialize();
      
      if (initialized) {
        console.log('✅ Gas sponsorship initialized successfully');
      } else {
        console.warn('⚠️ Gas sponsorship initialization failed');
        this.gasSponsorshipManager = undefined;
      }
      
    } catch (error) {
      console.warn('Failed to setup gas sponsorship:', error);
      this.gasSponsorshipManager = undefined;
    }
  }

  get walletAddress() {
    // Return the wallet address passed in constructor
    return this._walletAddress;
  }

  get smartAccountAddress() {
    return this.gasSponsorshipManager?.getSmartAccountAddress();
  }
  
  async getSmartAccountBalance() {
    return this.gasSponsorshipManager?.getSmartAccountBalance() || null;
  }

  // Primary transaction method - gas sponsorship first, relay as fallback
  private async sendTransaction(
    to: Address,
    data: `0x${string}`,
    value?: bigint
  ): Promise<Hash> {
    // Primary: Try gas sponsorship first if available
    if (this.gasSponsorshipManager?.isInitialized()) {
      try {
        console.log('📤 Sending gas-sponsored transaction...');
        const sponsoredHash = await this.gasSponsorshipManager.sendSponsoredTransaction({
          to, data, value
        });
        if (sponsoredHash) {
          const receipt = await this.publicClient.waitForTransactionReceipt({
            hash: sponsoredHash
          });
          if (receipt.status === 'success') {
            console.log('✅ Gas-sponsored transaction successful:', sponsoredHash);
            return sponsoredHash;
          }
        }
      } catch (error) {
        console.warn('Gas sponsorship failed, trying relay:', error);
      }
    }

    // Fallback: Relay transaction
    if (this.privateKeyBase64.startsWith('wallet-auth:') && this.config.privyRelayUrl) {
      console.log('📤 Trying relay transaction as fallback...');
      const txData = {
        to,
        data,
        value: value ? `0x${value.toString(16)}` : "0x0"
      };
      
      const authSignature = this.generateAuthorizationSignature(txData);
      return await this.sendRelayTransaction(txData, authSignature);
    }
    
    throw new Error("No transaction method available - both gas sponsorship and relay failed");
  }



  // Create job with gas sponsorship (primary) or relay (fallback)
  async createJob(
    providerAddress: string,
    evaluatorAddress: string,
    expireAt: Date
  ): Promise<{ txHash: string; jobId: number }> {
    const data = encodeFunctionData({
      abi: ACP_ABI,
      functionName: "createJob",
      args: [providerAddress, evaluatorAddress, Math.floor(expireAt.getTime() / 1000)]
    }) as `0x${string}`;
    
    const hash = await this.sendTransaction(this.contractAddress, data);
    
    // Get job ID from transaction using base class method
    const jobId = await this.getJobIdFromTx(hash);
    
    return { txHash: hash, jobId };
  }

  // Approve allowance with gas sponsorship (primary) or relay (fallback)
  async approveAllowance(amount: bigint): Promise<Hash> {
    const data = encodeFunctionData({
      abi: erc20Abi,
      functionName: "approve",
      args: [this.contractAddress, amount]
    }) as `0x${string}`;
    
    return await this.sendTransaction(this.virtualsTokenAddress, data);
  }

  // Create payable memo with gas sponsorship (primary) or relay (fallback)
  async createPayableMemo(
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
  ): Promise<Hash> {
    const data = encodeFunctionData({
      abi: ACP_ABI,
      functionName: "createPayableMemo",
      args: [
        jobId,
        content,
        token || this.virtualsTokenAddress,
        amount,
        recipient,
        feeAmount,
        feeType,
        type,
        nextPhase,
        expiredAt ? Math.floor(expiredAt.getTime() / 1000) : 0,
      ]
    }) as `0x${string}`;
    
    return await this.sendTransaction(this.contractAddress, data);
  }

  // Create memo with gas sponsorship (primary) or relay (fallback)
  async createMemo(
    jobId: number,
    content: string,
    type: MemoType,
    isSecured: boolean,
    nextPhase: AcpJobPhases
  ): Promise<Hash> {
    const data = encodeFunctionData({
      abi: ACP_ABI,
      functionName: "createMemo",
      args: [jobId, content, type, isSecured, nextPhase]
    }) as `0x${string}`;
    
    return await this.sendTransaction(this.contractAddress, data);
  }

  // Sign memo with gas sponsorship (primary) or relay (fallback)
  async signMemo(
    memoId: number,
    isApproved: boolean,
    reason?: string
  ): Promise<Hash> {
    const data = encodeFunctionData({
      abi: ACP_ABI,
      functionName: "signMemo",
      args: [memoId, isApproved, reason || ""]
    }) as `0x${string}`;
    
    return await this.sendTransaction(this.contractAddress, data);
  }

  // Set budget with gas sponsorship (primary) or relay (fallback)
  async setBudget(jobId: number, budget: bigint): Promise<Hash> {
    const data = encodeFunctionData({
      abi: ACP_ABI,
      functionName: "setBudget",
      args: [jobId, budget]
    }) as `0x${string}`;
    
    return await this.sendTransaction(this.contractAddress, data);
  }
}

export default AcpContractClientV2;