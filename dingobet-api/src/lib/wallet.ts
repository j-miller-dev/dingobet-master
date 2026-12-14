import type { PrismaClient } from "../../prisma/generated/prisma/client.js";

/** The slice of a Prisma transaction client that debitWallet needs. */
type WalletTx = Pick<PrismaClient, "wallet">;

export class InsufficientFundsError extends Error {
  constructor() {
    super("Insufficient funds");
    this.name = "InsufficientFundsError";
  }
}

export class WalletNotFoundError extends Error {
  constructor() {
    super("wallet not found");
    this.name = "WalletNotFoundError";
  }
}

/**
 * Take `amount` out of a user's wallet. Call this INSIDE a prisma.$transaction.
 *
 * The balance check and the debit are ONE statement:
 *   UPDATE wallet SET balance = balance - $amount
 *   WHERE userId = $userId AND balance >= $amount
 * so two simultaneous debits can't both pass the check (the second one waits
 * for the row lock, then re-evaluates `balance >= amount` against the new
 * balance and matches nothing). A separate read-then-write cannot guarantee
 * that under Postgres's default READ COMMITTED isolation.
 *
 * Returns the wallet id and the exact balances before and after (as Decimals,
 * never floats), for the audit-trail Transaction row.
 */
export async function debitWallet(tx: WalletTx, userId: string, amount: number) {
  const result = await tx.wallet.updateMany({
    where: { userId, balance: { gte: amount } },
    data: { balance: { decrement: amount } },
  });

  if (result.count === 0) {
    // Either there is no wallet, or the balance was too low.
    const exists = await tx.wallet.findUnique({
      where: { userId },
      select: { id: true },
    });
    throw exists ? new InsufficientFundsError() : new WalletNotFoundError();
  }

  // We hold the row lock from the update, so this read sees our own result.
  const wallet = await tx.wallet.findUniqueOrThrow({ where: { userId } });
  return {
    walletId: wallet.id,
    balanceAfter: wallet.balance,
    balanceBefore: wallet.balance.plus(amount),
  };
}
