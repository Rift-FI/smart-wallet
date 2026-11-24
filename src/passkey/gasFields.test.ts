/**
 * Realised gas is additive on SubmitResult: present when the chain reported
 * it, absent otherwise. No existing caller may be forced to change, so the
 * fields must simply not appear rather than arrive as null/NaN.
 */
import { describe, it, expect } from "vitest";
import { gasFieldsFrom } from "./relay";

describe("gasFieldsFrom", () => {
  it("reads a bundler UserOperationReceipt", () => {
    expect(gasFieldsFrom({ actualGasCost: 123456789n, actualGasUsed: 54321n })).toEqual({
      actualGasCostWei: "123456789",
      actualGasUsed: "54321",
    });
  });

  it("reads EntryPoint UserOperationEvent args the same way", () => {
    expect(gasFieldsFrom({ userOpHash: "0xabc", actualGasCost: 1n, actualGasUsed: 2n })).toEqual({
      actualGasCostWei: "1",
      actualGasUsed: "2",
    });
  });

  it("keeps full precision — no float rounding on large wei values", () => {
    const big = 99999999999999999999n;
    expect(gasFieldsFrom({ actualGasCost: big }).actualGasCostWei).toBe("99999999999999999999");
  });

  it("accepts zero as a real value", () => {
    expect(gasFieldsFrom({ actualGasCost: 0n, actualGasUsed: 0n })).toEqual({
      actualGasCostWei: "0",
      actualGasUsed: "0",
    });
  });

  it("omits the fields entirely when the source has no gas (pending submit)", () => {
    expect(gasFieldsFrom({ userOpHash: "0xabc" })).toEqual({});
    expect(gasFieldsFrom(null)).toEqual({});
    expect(gasFieldsFrom(undefined)).toEqual({});
    expect(gasFieldsFrom("nonsense")).toEqual({});
  });

  it("omits null / empty rather than emitting a bogus string", () => {
    expect(gasFieldsFrom({ actualGasCost: null, actualGasUsed: "" })).toEqual({});
  });

  it("carries one field through when only one is reported", () => {
    expect(gasFieldsFrom({ actualGasUsed: 7n })).toEqual({ actualGasUsed: "7" });
  });
});
