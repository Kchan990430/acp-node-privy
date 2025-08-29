import { Address, http, Hash, createWalletClient } from "viem";
import { createSmartAccountClient } from "permissionless";
import { toSimpleSmartAccount } from "permissionless/accounts";
import { createPimlicoClient } from "permissionless/clients/pimlico";
import { entryPoint08Address } from "viem/account-abstraction";
import { PrivyClient } from "@privy-io/server-auth";
const { createViemAccount } = require('@privy-io/server-auth/viem');

export interface GasSponsorshipConfig {
  paymasterUrl: string;
  bundlerUrl: string;
  privyAppId: string;
  privyAppSecret: string;
  walletId: string;
  walletAddress: Address;
  privateKeyBase64: string;
  chain: any;
  publicClient: any;
  authorizationSignatureGenerator?: (txData: any) => string;
}

export class GasSponsorshipManager {
  private smartAccountClient: any;
  private smartAccountAddress?: Address;
  private config: GasSponsorshipConfig;
  private privy: PrivyClient;
  private embeddedWalletAccount: any; // Store embedded wallet for EIP-7702
  private walletClient: any; // Store wallet client (like Privy docs)
  private pendingNonce: number = 0;
  private nonceQueue: Promise<any> = Promise.resolve();

  constructor(config: GasSponsorshipConfig) {
    this.config = config;
    this.privy = new PrivyClient(config.privyAppId, config.privyAppSecret, {
      walletApi: {authorizationPrivateKey: config.privateKeyBase64}
    });
  }

  async initialize() {
    try {
      console.log('🚀 Initializing EIP-7702 gas sponsorship with embedded wallets...');

      // Authorization key should now be configured via constructor
      console.log('✅ Privy configured with authorization key for EIP-7702');
      
      // Create viem account from Privy wallet
      this.embeddedWalletAccount = await createViemAccount({
        walletId: this.config.walletId,
        address: this.config.walletAddress,
        privy: this.privy
      });
      
      console.log('✅ Created viem account:', {
        address: this.embeddedWalletAccount.address,
        type: this.embeddedWalletAccount.type,
        hasSignMessage: !!this.embeddedWalletAccount.signMessage,
        hasSignTransaction: !!this.embeddedWalletAccount.signTransaction,
        hasSignUserOperation: !!this.embeddedWalletAccount.signUserOperation
      });
      
      this.walletClient = createWalletClient({
        account: this.embeddedWalletAccount,
        chain: this.config.chain,
        transport: http()
      });
      
      console.log('✅ Created wallet client for smart account owner');
      
      // EIP-7702: Use embedded wallet address directly (no separate smart account)
      console.log('✅ EIP-7702: Using embedded wallet address directly:', this.embeddedWalletAccount.address);
      
      const balance = await this.config.publicClient.getBalance({
        address: this.embeddedWalletAccount.address
      });
      
      console.log(`💰 Embedded wallet balance: ${balance} wei (${Number(balance) / 1e18} ETH)`);
      
      // Detect existing EIP-7702 delegation state
      const existingDelegation = await this.detectEIP7702Delegation();
      if (existingDelegation) {
        console.log('🎯 Existing EIP-7702 delegation detected:', existingDelegation);
      } else {
        console.log('⚠️ No existing EIP-7702 delegation found');
      }
      
      if (balance === BigInt(0)) {
        console.warn('⚠️ Embedded wallet has no funds! Please send ETH to:', this.embeddedWalletAccount.address);
        console.warn('⚠️ Without funds or a working paymaster, transactions will fail');
      }
      
      // Create bundler client  
      const pimlicoBundlerClient = createPimlicoClient({
        transport: http(this.config.bundlerUrl),
        entryPoint: {
          address: entryPoint08Address,
          version: '0.8'
        }
      });
      
      // Try to create paymaster client for sponsorship
      let paymasterClient;
      try {
        paymasterClient = createPimlicoClient({
          transport: http(this.config.paymasterUrl),
          entryPoint: {
            address: entryPoint08Address,
            version: '0.8'
          }
        });
        console.log('✅ Paymaster client created');
      } catch (error) {
        console.warn('⚠️ Paymaster client creation failed, transactions will require ETH in smart account');
      }
      
      // EIP-7702: Make embedded wallet address act as smart account
      console.log('🎯 Creating EIP-7702 Smart Account with address preservation...');
      
      // EIP-7702: Force embedded wallet address to act as smart account (address preservation)
      const simpleAccount = await toSimpleSmartAccount({
        client: this.config.publicClient,
        entryPoint: {
          address: entryPoint08Address,
          version: '0.8'
        },
        owner: this.embeddedWalletAccount, // Use embedded wallet account as owner
        address: this.embeddedWalletAccount.address // EIP-7702: Force same address
      });
      
      console.log('🔍 Simple account created:', {
        address: simpleAccount?.address,
        type: typeof simpleAccount,
        hasAddress: !!simpleAccount?.address,
        hasSign: !!simpleAccount?.sign,
        hasSignUserOperation: !!simpleAccount?.signUserOperation,
        owner: {
          address: (simpleAccount as any)?.owner?.address,
          type: (simpleAccount as any)?.owner?.type
        }
      });
      
      // Verify EIP-7702 address preservation
      if (simpleAccount.address === this.embeddedWalletAccount.address) {
        console.log('🎯 EIP-7702 SUCCESS: Embedded wallet acts as smart account:', simpleAccount.address);
        // Update smart account address to be the embedded wallet address
        this.smartAccountAddress = this.embeddedWalletAccount.address;
      } else {
        console.log('⚠️ EIP-7702 FAILED: Address changed:', this.embeddedWalletAccount.address, '→', simpleAccount.address);
        this.smartAccountAddress = simpleAccount.address;
      }
      
      console.log('🔧 Creating smart account client with:', {
        accountAddress: simpleAccount?.address,
        paymasterAvailable: !!paymasterClient,
        bundlerUrl: this.config.bundlerUrl
      });

      this.smartAccountClient = createSmartAccountClient({
        account: simpleAccount,
        chain: this.config.chain,
        bundlerTransport: http(this.config.bundlerUrl),
        ...(paymasterClient && {
          paymaster: paymasterClient,
        }),
        userOperation: {
          estimateFeesPerGas: async () => {
            try {
              const fees = await pimlicoBundlerClient.getUserOperationGasPrice();
              return fees.fast || fees;
            } catch (error) {
              console.warn('Failed to get gas price from Pimlico, using defaults');
              return {
                maxFeePerGas: BigInt(1500000000),
                maxPriorityFeePerGas: BigInt(1500000000),
              };
            }
          }
        }
      });
      
      console.log('✅ EIP-7702 Smart Account Client created');
      
      console.log('🎯 EIP-7702 Final verification:', {
        embeddedWallet: this.embeddedWalletAccount.address,
        smartAccount: this.smartAccountAddress,
        addressMatch: this.smartAccountAddress === this.embeddedWalletAccount.address
      });
      
      console.log('✅ EIP-7702 gas sponsorship initialized successfully');
      return true;
    } catch (error) {
      console.error('❌ Failed to initialize gas sponsorship:', error);
      return false;
    }
  }

  async sendSponsoredTransaction(params: {
    to: Address;
    data: `0x${string}`;
    value?: bigint;
  }): Promise<Hash | null> {
    if (!this.embeddedWalletAccount) {
      console.log('EIP-7702 embedded wallet not initialized');
      return null;
    }

    // Use UserOperations with gas sponsorship and proper embedded wallet signatures
    if (!this.smartAccountClient) {
      console.log('❌ Smart account client not available');
      return null;
    }

    try {
      console.log('📤 Sending gas-sponsored UserOperation with embedded wallet signatures...');
      
      // Use UserOperations with paymaster for gas sponsorship
      // The embedded wallet will properly sign the UserOperation
      const hash = await this.smartAccountClient.sendTransaction({
        calls: [
          {
            to: params.to,
            data: params.data,
            value: params.value || BigInt(0)
          }
        ]
        // Let smart account client handle proper signing with embedded wallet
        // Paymaster will sponsor gas fees
      });
      
      console.log('✅ Gas-sponsored UserOperation successful:', hash);
      return hash;
      
    } catch (error: any) {
      console.error('❌ Gas-sponsored UserOperation failed:', error);
      return null;
    }
  }

  isInitialized(): boolean {
    return !!this.smartAccountClient && !!this.embeddedWalletAccount;
  }

  getSmartAccountAddress(): Address | undefined {
    return this.smartAccountAddress;
  }
  
  async getSmartAccountBalance(): Promise<bigint | null> {
    if (!this.smartAccountAddress) {
      return null;
    }
    
    try {
      const balance = await this.config.publicClient.getBalance({
        address: this.smartAccountAddress
      });
      return balance;
    } catch (error) {
      console.error('Failed to get embedded wallet balance:', error);
      return null;
    }
  }

  // EIP-7702 specific: Sign authorization using REST API approach
  async signAuthorization(): Promise<any> {
    try {
      if (!this.config.walletId) {
        throw new Error('Wallet ID not available for EIP-7702 authorization');
      }

      // Get current nonce for authorization
      const nonce = await this.config.publicClient.getTransactionCount({
        address: this.embeddedWalletAccount.address
      });

      // Simple account implementation address (standard for EIP-7702)
      const simpleAccountImplementation = '0xe6Cae83BdE06E4c305530e199D7217f42808555B'; // From Privy docs
      
      console.log('🔗 Attempting Privy RPC call for EIP-7702 authorization...');
      
      // Generate authorization signature using EXACT same crypto logic as acpContractClientV2
      let authSignature = '';
      let cleanKey = '';
      let serializedPayload = '';
      
      try {
        // Import crypto and canonicalize function (same as acpContractClientV2)
        const crypto = require('crypto');
        
        // JSON Canonicalization (same function as acpContractClientV2)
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
        
        // Create EIP-7702 body (different from eth_sendTransaction)
        const body = {
          method: 'eth_sign7702Authorization',
          params: {
            contract: simpleAccountImplementation,
            chain_id: this.config.chain.id,
            nonce: nonce
          }
        };
        
        // Create payload using EXACT same structure as acpContractClientV2
        const payload = {
          version: 1,
          method: 'POST',
          url: `https://api.privy.io/v1/wallets/${this.config.walletId}/rpc`,
          body: body,
          headers: {
            'privy-app-id': this.config.privyAppId
          }
        };
        
        serializedPayload = canonicalize(payload);
        cleanKey = this.config.privateKeyBase64.replace('wallet-auth:', '');

        console.log('🔐 Signing EIP-7702 payload:', serializedPayload.substring(0, 100) + '...');
        console.log('🔑 Key format:', cleanKey.substring(0, 20) + '...');
        
        const serializedPayloadBuffer = Buffer.from(serializedPayload);
        const privateKeyAsPem = `-----BEGIN PRIVATE KEY-----\n${cleanKey}\n-----END PRIVATE KEY-----`;
        const privateKey = crypto.createPrivateKey({
          key: privateKeyAsPem,
          format: 'pem'
        });
        
        const payloadUint8Array = new Uint8Array(serializedPayloadBuffer);
        const signatureBuffer = crypto.sign('sha256', payloadUint8Array, privateKey);
        authSignature = signatureBuffer.toString('base64');
        
        console.log('✅ EIP-7702 authorization signature generated successfully');
      } catch (sigError) {
        console.error('❌ EIP-7702 signature generation failed:', {
          error: (sigError as Error).toString(),
          keyLength: cleanKey.length,
          keyStart: cleanKey.substring(0, 50),
          payloadStart: serializedPayload.substring(0, 100)
        });
      }
      
      const basicAuth = Buffer.from(`${this.config.privyAppId}:${this.config.privyAppSecret}`).toString('base64');
      
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Authorization': `Basic ${basicAuth}`,
        'privy-app-id': this.config.privyAppId,
        'privy-authorization-signature': authSignature
      };
      
      const response = await fetch(`https://api.privy.io/v1/wallets/${this.config.walletId}/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          method: 'eth_sign7702Authorization',
          params: {
            contract: simpleAccountImplementation,
            chain_id: this.config.chain.id,
            nonce: nonce
          }
        })
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('🔗 Privy RPC error response:', errorText);
        throw new Error(`Privy RPC failed: ${response.status} ${response.statusText} - ${errorText}`);
      }

      const result = await response.json();
      console.log('🔗 Privy RPC response:', result);
      
      // Handle JSON-RPC response format
      if (result.error) {
        throw new Error(`Privy RPC error: ${result.error.message}`);
      }
      
      const rawAuth = result.data?.authorization || result.result;
      
      if (!rawAuth) {
        throw new Error('No authorization data in Privy RPC response');
      }

      console.log('🔍 Raw authorization from Privy:', rawAuth);
      console.log('🔍 Embedded wallet address:', this.embeddedWalletAccount?.address);
      
      const authorization = {
        contractAddress: rawAuth.contract,
        chainId: rawAuth.chain_id,
        nonce: BigInt(rawAuth.nonce),
        yParity: rawAuth.y_parity,
        r: rawAuth.r,
        s: rawAuth.s,
        address: this.embeddedWalletAccount?.address
      };
      
      console.log('✅ EIP-7702 authorization received:', {
        address: authorization.address,
        chainId: authorization.chainId,
        nonce: authorization.nonce.toString(),
        yParity: authorization.yParity
      });
      
      return authorization;
      
    } catch (error) {
      console.error('❌ Failed to sign EIP-7702 authorization via REST API:', error);
      throw error;
    }
  }

  // Detect existing EIP-7702 delegation state
  async detectEIP7702Delegation(): Promise<{ implementationAddress: Address } | null> {
    try {
      const code = (await this.config.publicClient.getCode({ 
        address: this.embeddedWalletAccount.address 
      }))?.toLowerCase() ?? '0x';
      
      const prefixIndex = code.indexOf('0xef0100');
      const authorizedImplementationAddress = 
        prefixIndex === -1 
          ? null
          : ('0x' + code.slice(prefixIndex + 8, prefixIndex + 48)) as Address;
      
      if (authorizedImplementationAddress && authorizedImplementationAddress !== '0x') {
        return { implementationAddress: authorizedImplementationAddress };
      }
      
      return null;
    } catch (error) {
      console.error('Failed to detect EIP-7702 delegation:', error);
      return null;
    }
  }

  // Get the embedded wallet address (same as original user address)
  getEmbeddedWalletAddress(): Address | undefined {
    return this.embeddedWalletAccount?.address || this.config.walletAddress;
  }
}