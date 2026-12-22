export const MAX_I128 = (1n << 127n) - 1n;

export function toUnits(value: string, decimals = 7): string {
  if (!/^\d{1,39}(\.\d+)?$/.test(value)) throw new Error("Enter a positive decimal amount");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw new Error(`Amount supports up to ${decimals} decimal places`);
  const units = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (units <= 0n) throw new Error("Enter an amount greater than zero");
  if (units > MAX_I128) throw new Error("Amount is outside the supported range");
  return units.toString();
}

export function fromUnits(input: string | bigint, decimals = 7): string {
  const value = BigInt(input);
  const scale = 10n ** BigInt(decimals);
  const absolute = value < 0n ? -value : value;
  const fraction = (absolute % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${value < 0n ? "-" : ""}${absolute / scale}${fraction ? "." + fraction : ""}`;
}
