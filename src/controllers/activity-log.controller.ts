import { markExpiredBookings } from "../lib/booking-no-show.js";
import type { Request, Response } from "express";
import { z } from "zod";
import { PrismaClient, type Prisma } from "../generated/prisma/client.js";

const db = new PrismaClient();
const filters = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  action: z.string().max(191).optional(),
  sort: z.enum(["newest", "oldest", "action"]).default("newest"),
});

export async function fetchActivityLog(req: Request, res: Response) {
  const locationId = req.user?.locationId;
  if (!locationId) { res.sendStatus(403); return; }
  const query = filters.safeParse(req.query);
  if (!query.success) { res.status(400).json({ message: "Invalid activity filters." }); return; }

  const { page, action, sort } = query.data;
  const roomId = req.params.roomId;
  await markExpiredBookings(db, locationId, new Date(), { roomId: typeof roomId === "string" ? roomId : undefined });
  const scope: Prisma.ActivityLogWhereInput = {
    locationId,
    ...(typeof roomId === "string" ? { rooms: { some: { roomId } } } : {}),
  };
  const where = { ...scope, action };
  const orderBy: Prisma.ActivityLogOrderByWithRelationInput[] = sort === "action" ? [{ action: "asc" }] : [];
  const direction = sort === "oldest" ? "asc" : "desc";
  orderBy.push({ occurredAt: direction }, { id: direction });
  const pageSize = 25;
  const [entries, total, actions] = await db.$transaction([
    db.activityLog.findMany({ where, orderBy, skip: (page - 1) * pageSize, take: pageSize }),
    db.activityLog.count({ where }),
    db.activityLog.groupBy({ by: ["action"], where: scope, orderBy: { action: "asc" } }),
  ]);
  res.json({ entries, total, pageSize, actions: actions.map(row => row.action) });
}
