import { prisma } from "../lib/prisma.js";
import { authenticate } from "../middleware/auth.middleware.js";
import { Router, Request, Response } from "express";
import { validate } from "../middleware/validate.middleware.js";
import { amountSchema } from "../schemas/wallet.schemas.js";
import { paginationSchema } from "../schemas/pagination.schemas.js";
import { getIO } from "../lib/socket.js";
import {
  debitWallet,
  InsufficientFundsError,
  WalletNotFoundError,
} from "../lib/wallet.js";
import logger from "../lib/logger.js";

const router: Router = Router();
//  For the wallet, it's two endpoints:
// - GET /api/wallet — return balance + currency
// - GET /api/wallet/transactions — recent transactions for the logged-in user

//  Both are protected, both are simple Prisma reads. You could build these yourself in 15 minutes with what you know now.

router.use(authenticate);
router.get("/", async (req: Request, res: Response) => {
  try {
    const id = req.user!.id;
    const wallet = await prisma.wallet.findUnique({
      where: { userId: id },
      select: { balance: true, currency: true },
    });

    if (!wallet) return res.status(404).json({ message: "Wallet not found." });
    res.json(wallet);
  } catch (error) {
    logger.error({ err: error }, "Request failed");
    return res.status(500).json({ message: "Server error" });
  }
});

router.get("/transactions", async (req: Request, res: Response) => {
  try {
    const id = req.user!.id;
    const parsed = paginationSchema.safeParse(req.query);
    if (!parsed.success)
      return res.status(400).json({ errors: parsed.error.flatten().fieldErrors });
    const { limit, offset } = parsed.data;

    const where = { userId: id };
    const [transactions, total] = await Promise.all([
      prisma.transaction.findMany({
        where,
        select: {
          id: true, type: true, amount: true,
          balanceBefore: true, balanceAfter: true,
          status: true, createdAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: limit,
        skip: offset,
      }),
      prisma.transaction.count({ where }),
    ]);

    res.json({ data: transactions, total, hasMore: offset + transactions.length < total });
  } catch (error) {
    logger.error({ err: error }, "Request failed");
    return res.status(500).json({ message: "Server Error" });
  }
});

router.post(
  "/deposit",
  validate(amountSchema),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      const { amount } = req.body;

      const wallet = await prisma.wallet.findUnique({
        where: { userId },
      });
      if (!wallet) return res.status(404).json({ message: "Wallet not found" });

      const updated = await prisma.$transaction(async (tx) => {
        const w = await tx.wallet.update({
          where: { userId },
          data: { balance: { increment: amount } },
        });
        await tx.transaction.create({
          data: {
            userId,
            walletId: wallet.id,
            type: "DEPOSIT",
            amount,
            balanceBefore: wallet.balance,
            balanceAfter: Number(wallet.balance) + amount,
            status: "COMPLETED",
          },
        });

        return w;
      });

      // Notify the user their wallet has been updated — outside transaction so it only fires on success
      getIO().to(`user:${userId}`).emit("wallet:updated", {
        type: "deposit",
        amount,
        balance: updated.balance,
      });

      await prisma.notification.create({
        data: {
          userId,
          type: "DEPOSIT_COMPLETE",
          title: "Deposit successful",
          message: `$${amount} has been added to your wallet`,
        },
      });

      res.json({ balance: updated.balance, currency: updated.currency });
    } catch (error) {
      logger.error({ err: error }, "Request failed");
      res.status(500).json({ message: "Server error" });
    }
  },
);

router.post(
  "/withdraw",
  validate(amountSchema),
  async (req: Request, res: Response) => {
    try {
      const userId = req.user!.id;
      const { amount } = req.body;

      // Check + debit in one guarded statement inside the transaction (src/lib/wallet.ts).
      const updated = await prisma.$transaction(async (tx) => {
        const { walletId, balanceBefore, balanceAfter } = await debitWallet(
          tx,
          userId,
          amount,
        );
        await tx.transaction.create({
          data: {
            userId,
            walletId,
            type: "WITHDRAWAL",
            amount,
            balanceBefore,
            balanceAfter,
            status: "COMPLETED",
          },
        });

        return tx.wallet.findUniqueOrThrow({ where: { userId } });
      });

      // Notify the user their wallet has been updated — outside transaction so it only fires on success
      getIO().to(`user:${userId}`).emit("wallet:updated", {
        type: "withdrawal",
        amount,
        balance: updated.balance,
      });
      await prisma.notification.create({
        data: {
          userId,
          type: "WITHDRAWAL_COMPLETE",
          title: "Withdrawal successful",
          message: `$${amount} has been withdrawn from your wallet`,
        },
      });

      res.json({ balance: updated.balance, currency: updated.currency });
    } catch (error) {
      if (error instanceof InsufficientFundsError)
        return res.status(400).json({ message: "Insufficient funds" });
      if (error instanceof WalletNotFoundError)
        return res.status(404).json({ message: "Wallet not found" });
      res.status(500).json({ message: "Server error" });
    }
  },
);

export default router;
