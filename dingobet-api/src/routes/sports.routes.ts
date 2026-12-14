import { Router, Request, Response } from "express";
import { authenticate } from "../middleware/auth.middleware.js";
import { prisma } from "../lib/prisma.js";
import logger from "../lib/logger.js";

const router: Router = Router();

router.get("/", authenticate, async (_req: Request, res: Response) => {
  try {
    const sports = await prisma.sport.findMany();
    res.json(sports);
  } catch (error) {
    logger.error({ err: error }, "Request failed");
    res.status(500).json({ message: "Server error." });
  }
});

export default router;
