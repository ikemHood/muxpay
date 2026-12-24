import { BaseError, createPublicClient, createWalletClient, custom, erc20Abi, http, parseAbi, UserRejectedRequestError } from "viem";
import type { EIP1193Provider } from "viem";
import { arcTestnet } from "viem/chains";
import {
  ARC_TOKEN_MESSENGER, ARC_USDC, bytesToHex, forwarderBytes32, invoiceHook, STELLAR_DOMAIN, toCctpUnits,
} from "@muxpay/sdk/cctp";

export interface EvmWallet { name: string; provider: EIP1193Provider }

export async function findWallets(): Promise<EvmWallet[]> {
  const found = new Map<string, EvmWallet>();
  const announce = (event: Event) => {
    const { info, provider } = (event as CustomEvent<{ info: { uuid: string; name: string }; provider: EIP1193Provider }>).detail;
    found.set(info.uuid, { name: info.name, provider });
  };
  window.addEventListener("eip6963:announceProvider", announce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  await new Promise((done) => setTimeout(done, 300));
  window.removeEventListener("eip6963:announceProvider", announce);
  const { ethereum } = window as { ethereum?: EIP1193Provider };
  return found.size || !ethereum ? [...found.values()] : [{ name: "Browser wallet", provider: ethereum }];
}

const messenger = parseAbi([
  "function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)",
]);

/** Burns USDC on Arc for one invoice. onBurn runs as soon as the wallet returns a hash, before confirmation. */
export async function payFromArc(
  { provider }: EvmWallet, payment: { vault: string; invoiceId: string; amount: string },
  onStep: (step: string) => void, onBurn: (hash: string) => void,
) {
  const reader = createPublicClient({ chain: arcTestnet, transport: http() });
  const wallet = createWalletClient({ chain: arcTestnet, transport: custom(provider) });
  const amount = toCctpUnits(BigInt(payment.amount));
  try {
    onStep("Connect your wallet…");
    const [account] = await wallet.requestAddresses();
    if (await wallet.getChainId() !== arcTestnet.id) {
      onStep("Switch to Arc testnet in your wallet…");
      await wallet.switchChain({ id: arcTestnet.id }).catch(async (error) => {
        if (error instanceof UserRejectedRequestError) throw error;
        await wallet.addChain({ chain: arcTestnet });
        await wallet.switchChain({ id: arcTestnet.id });
      });
    }
    const usdc = { address: ARC_USDC, abi: erc20Abi } as const;
    if (await reader.readContract({ ...usdc, functionName: "balanceOf", args: [account] }) <= amount) {
      throw new Error("Not enough USDC on Arc testnet for this payment and its network fee.");
    }
    if (await reader.readContract({ ...usdc, functionName: "allowance", args: [account, ARC_TOKEN_MESSENGER] }) < amount) {
      onStep("Step 1 of 2: approve the USDC amount in your wallet…");
      const hash = await wallet.writeContract({ ...usdc, account, functionName: "approve", args: [ARC_TOKEN_MESSENGER, amount] });
      if ((await reader.waitForTransactionReceipt({ hash })).status !== "success") throw new Error("The approval failed. Try again.");
    }
    const { request } = await reader.simulateContract({
      account, address: ARC_TOKEN_MESSENGER, abi: messenger, functionName: "depositForBurnWithHook",
      args: [amount, STELLAR_DOMAIN, forwarderBytes32, ARC_USDC, forwarderBytes32, 0n, 2000,
        bytesToHex(invoiceHook(payment.vault, BigInt(payment.invoiceId)))],
    });
    onStep("Step 2 of 2: confirm the payment in your wallet…");
    const hash = await wallet.writeContract(request);
    onBurn(hash);
    return hash;
  } catch (error) {
    if (error instanceof BaseError) {
      throw new Error(error.walk((cause) => cause instanceof UserRejectedRequestError)
        ? "You declined the request in your wallet. Nothing was paid."
        : `Your wallet could not send the payment: ${error.shortMessage}`);
    }
    throw error;
  }
}
