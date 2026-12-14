import { describe, it, expect, vi } from "vitest";
import { Prisma } from "../../prisma/generated/prisma/client.js";
import {
  debitWallet,
  InsufficientFundsError,
  WalletNotFoundError,
} from "../../src/lib/wallet.js";

const D = (n: string) => new Prisma.Decimal(n);

function fakeTx(opts: { count: number; walletAfter?: { id: string; balance: Prisma.Decimal }; exists?: boolean }) {
  return {
    wallet: {
      updateMany: vi.fn().mockResolvedValue({ count: opts.count }),
      findUnique: vi.fn().mockResolvedValue(opts.exists ? { id: "w1" } : null),
      findUniqueOrThrow: vi.fn().mockResolvedValue(opts.walletAfter),
    },
  };
}

describe("debitWallet", () => {
  it("debits with ONE guarded statement: balance >= amount is in the WHERE", async () => {
    const tx = fakeTx({ count: 1, walletAfter: { id: "w1", balance: D("75.50") } });
    await debitWallet(tx as never, "u1", 24.5);

    expect(tx.wallet.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.wallet.updateMany).toHaveBeenCalledWith({
      where: { userId: "u1", balance: { gte: 24.5 } },
      data: { balance: { decrement: 24.5 } },
    });
  });

  it("returns exact Decimal balances before and after (no float drift)", async () => {
    // 0.10 + 0.20 is the classic float trap: in floats it is 0.30000000000000004
    const tx = fakeTx({ count: 1, walletAfter: { id: "w1", balance: D("0.10") } });
    const r = await debitWallet(tx as never, "u1", 0.2);

    expect(r.walletId).toBe("w1");
    expect(r.balanceAfter.toString()).toBe("0.1");
    expect(r.balanceBefore.toString()).toBe("0.3");
  });

  it("throws InsufficientFundsError when the guarded update matches nothing but the wallet exists", async () => {
    const tx = fakeTx({ count: 0, exists: true });
    await expect(debitWallet(tx as never, "u1", 50)).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(tx.wallet.findUniqueOrThrow).not.toHaveBeenCalled();
  });

  it("throws WalletNotFoundError when there is no wallet at all", async () => {
    const tx = fakeTx({ count: 0, exists: false });
    await expect(debitWallet(tx as never, "u1", 50)).rejects.toBeInstanceOf(WalletNotFoundError);
  });

  it("never reads the balance before debiting (no read-then-write)", async () => {
    const order: string[] = [];
    const tx = {
      wallet: {
        updateMany: vi.fn().mockImplementation(async () => (order.push("update"), { count: 1 })),
        findUnique: vi.fn().mockImplementation(async () => (order.push("findUnique"), { id: "w1" })),
        findUniqueOrThrow: vi.fn().mockImplementation(async () => (order.push("read-after"), { id: "w1", balance: D("1") })),
      },
    };
    await debitWallet(tx as never, "u1", 1);
    expect(order).toEqual(["update", "read-after"]);
  });
});
