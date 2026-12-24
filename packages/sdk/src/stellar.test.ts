import { Contract, rpc } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { simulate, XLM } from "./stellar";

afterEach(() => vi.unstubAllGlobals());

describe("simulate", () => {
  it("runs where there is no Buffer global, as in a browser", async () => {
    const server = new rpc.Server("https://soroban-testnet.stellar.org");
    const simulation = vi.spyOn(server, "simulateTransaction").mockRejectedValue(new Error("reached RPC"));
    vi.stubGlobal("Buffer", undefined);
    const result = simulate(server, new Contract(XLM).call("name"));
    await expect(result).rejects.toThrow("reached RPC");
    expect(simulation).toHaveBeenCalledOnce();
  });
});
