import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";

// Real-Postgres concurrency tests for the wallet debit race.
//
// These need a REAL database, so they only run when TEST_DATABASE_URL is set,
// and only against a database whose name ends in "_test" (they wipe tables).
//
//   createdb dingobet_race_test
//   DATABASE_URL=<that url> pnpm --filter dingobet-api exec prisma migrate deploy
//   TEST_DATABASE_URL=<that url> pnpm --filter dingobet-api test
const TEST_URL = process.env.TEST_DATABASE_URL;
const enabled = !!TEST_URL && new URL(TEST_URL).pathname.endsWith("_test");

const JWT_SECRET = "integration-test-secret-at-least-32-chars!!";

vi.mock("../../src/config/env.js", () => ({
  env: {
    NODE_ENV: "test",
    PORT: 4000,
    FRONTEND_URL: "http://localhost:3000",
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
    REDIS_URL: "redis://localhost:6379",
    JWT_SECRET: "integration-test-secret-at-least-32-chars!!",
    ACCESS_TOKEN_EXPIRY: "15m",
    ODDS_API_KEY: "test-key",
    ODDS_API_BASE_URL: "https://api.the-odds-api.com/v4",
  },
}));

// The withdraw route pushes a socket event after commit; no socket server here.
vi.mock("../../src/lib/socket.js", () => ({
  getIO: () => ({ to: () => ({ emit: () => undefined }) }),
}));

describe.skipIf(!enabled)("wallet debit under real concurrency (Postgres)", () => {
  let prisma: typeof import("../../src/lib/prisma.js").prisma;
  let debitWallet: typeof import("../../src/lib/wallet.js").debitWallet;
  let InsufficientFundsError: typeof import("../../src/lib/wallet.js").InsufficientFundsError;
  let app: express.Express;
  let token: string;
  let userId: string;
  let walletId: string;
  let eventId: string;

  async function wipe() {
    await prisma.transaction.deleteMany();
    await prisma.betLeg.deleteMany();
    await prisma.bet.deleteMany();
    await prisma.oddsSnapshot.deleteMany();
    await prisma.event.deleteMany();
    await prisma.team.deleteMany();
    await prisma.sport.deleteMany();
    await prisma.wallet.deleteMany();
    await prisma.user.deleteMany();
  }

  async function seed(balance: string) {
    const user = await prisma.user.create({
      data: { email: "race@test.dev", username: "race", passwordHash: "x" },
    });
    userId = user.id;
    const wallet = await prisma.wallet.create({ data: { userId, balance } });
    walletId = wallet.id;
    await prisma.sport.create({ data: { id: "test_sport", title: "Test" } });
    const [home, away] = await Promise.all([
      prisma.team.create({ data: { name: "Home FC" } }),
      prisma.team.create({ data: { name: "Away FC" } }),
    ]);
    const event = await prisma.event.create({
      data: {
        externalId: "ext-1",
        sportId: "test_sport",
        homeTeamId: home.id,
        awayTeamId: away.id,
        commenceTime: new Date(Date.now() + 3_600_000),
        status: "UPCOMING",
      },
    });
    eventId = event.id;
    await prisma.oddsSnapshot.create({
      data: {
        eventId,
        bookmaker: "tab",
        market: "h2h",
        outcomes: [{ name: "Home FC", price: 2 }],
      },
    });
    token = jwt.sign({ sub: userId, email: "race@test.dev", role: "USER" }, JWT_SECRET);
  }

  beforeAll(async () => {
    ({ prisma } = await import("../../src/lib/prisma.js"));
    ({ debitWallet, InsufficientFundsError } = await import("../../src/lib/wallet.js"));
    const { default: betsRouter } = await import("../../src/routes/bets.routes.js");
    app = express();
    app.use(express.json());
    const { default: walletRouter } = await import("../../src/routes/wallet.routes.js");
    app.use("/bets", betsRouter);
    app.use("/wallet", walletRouter);
  });

  beforeEach(async () => {
    await wipe();
    await seed("10.00");
  });

  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  const balance = async () =>
    (await prisma.wallet.findUniqueOrThrow({ where: { id: walletId } })).balance;

  it("CONTROL: the old read-then-write pattern DOES overdraw (proves this test can catch the bug)", async () => {
    // Exactly what the pre-fix code did: read, check in JS, write in a separate statement.
    // A short pause between check and write stands in for real-world latency.
    const oldWay = () =>
      prisma.$transaction(async (tx) => {
        const w = await tx.wallet.findUniqueOrThrow({ where: { userId } });
        if (w.balance.lt(10)) throw new Error("Insufficient funds");
        await new Promise((r) => setTimeout(r, 100));
        await tx.wallet.update({ where: { userId }, data: { balance: { decrement: 10 } } });
      });

    const results = await Promise.allSettled([oldWay(), oldWay()]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2); // both passed the check
    expect((await balance()).toString()).toBe("-10"); // overdrawn
  });

  it("debitWallet: 10 simultaneous $10 debits on a $10 wallet -> exactly one wins", async () => {
    const attempt = () =>
      prisma.$transaction(async (tx) => {
        await new Promise((r) => setTimeout(r, 50)); // widen the window
        return debitWallet(tx, userId, 10);
      });

    const results = await Promise.allSettled(Array.from({ length: 10 }, attempt));

    const ok = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(rejected).toHaveLength(9);
    expect(rejected.every((r) => r.reason instanceof InsufficientFundsError)).toBe(true);
    expect((await balance()).toString()).toBe("0");
  });

  it("debitWallet: concurrent debits that DO fit all succeed and the balance is exact", async () => {
    await prisma.wallet.update({ where: { id: walletId }, data: { balance: "1.00" } });
    // 10 x 0.10 = 1.00 exactly. Floats would drift; Decimal must not.
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => prisma.$transaction((tx) => debitWallet(tx, userId, 0.1))),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect((await balance()).toString()).toBe("0");
  });

  it("POST /bets: two simultaneous $10 bets on a $10 wallet -> one 201, one 400, one bet, one ledger row", async () => {
    const body = {
      legs: [{ eventId, bookmaker: "tab", market: "h2h", selection: "Home FC" }],
      stake: 10,
    };
    const place = () =>
      request(app).post("/bets").set("Authorization", `Bearer ${token}`).send(body);

    const [a, b] = await Promise.all([place(), place()]);

    expect([a.status, b.status].sort()).toEqual([201, 400]);
    const loser = a.status === 400 ? a : b;
    expect(loser.body.message).toBe("Insufficient funds");

    expect((await balance()).toString()).toBe("0");
    expect(await prisma.bet.count()).toBe(1);
    const ledger = await prisma.transaction.findMany();
    expect(ledger).toHaveLength(1);
    expect(ledger[0].balanceBefore.toString()).toBe("10");
    expect(ledger[0].balanceAfter.toString()).toBe("0");
  });

  it("POST /bets: 20 simultaneous $1 bets on a $10 wallet -> exactly 10 succeed, balance 0, ledger consistent", async () => {
    const body = {
      legs: [{ eventId, bookmaker: "tab", market: "h2h", selection: "Home FC" }],
      stake: 1,
    };
    const place = () =>
      request(app).post("/bets").set("Authorization", `Bearer ${token}`).send(body);

    const responses = await Promise.all(Array.from({ length: 20 }, place));

    expect(responses.filter((r) => r.status === 201)).toHaveLength(10);
    expect(responses.filter((r) => r.status === 400)).toHaveLength(10);
    expect(responses.some((r) => r.status === 500)).toBe(false);
    expect((await balance()).toString()).toBe("0");
    expect(await prisma.bet.count()).toBe(10);
    expect(await prisma.transaction.count()).toBe(10);
  });
  it("POST /wallet/withdraw: two simultaneous $10 withdrawals on a $10 wallet -> one 200, one 400", async () => {
    const withdraw = () =>
      request(app).post("/wallet/withdraw").set("Authorization", `Bearer ${token}`).send({ amount: 10 });

    const [a, b] = await Promise.all([withdraw(), withdraw()]);

    expect([a.status, b.status].sort()).toEqual([200, 400]);
    expect((await balance()).toString()).toBe("0");
    const ledger = await prisma.transaction.findMany({ where: { type: "WITHDRAWAL" } });
    expect(ledger).toHaveLength(1);
    expect(ledger[0].balanceBefore.toString()).toBe("10");
    expect(ledger[0].balanceAfter.toString()).toBe("0");
  });

  it("a $10 bet and a $10 withdrawal at the same moment share one wallet -> exactly one wins", async () => {
    const auth = { Authorization: `Bearer ${token}` };
    const [bet, wd] = await Promise.all([
      request(app).post("/bets").set(auth).send({
        legs: [{ eventId, bookmaker: "tab", market: "h2h", selection: "Home FC" }],
        stake: 10,
      }),
      request(app).post("/wallet/withdraw").set(auth).send({ amount: 10 }),
    ]);

    expect([bet.status === 201, wd.status === 200].filter(Boolean)).toHaveLength(1);
    expect([bet.status, wd.status].filter((s) => s === 400)).toHaveLength(1);
    expect((await balance()).toString()).toBe("0");
    expect(await prisma.transaction.count()).toBe(1);
  });
});
