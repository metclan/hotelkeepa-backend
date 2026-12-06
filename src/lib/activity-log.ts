import type { Request } from "express";
import type { Prisma } from "../generated/prisma/client.js";

export function recordActivity(
  tx: Prisma.TransactionClient,
  user: Pick<NonNullable<Request["user"]>, "id" | "name" | "locationId">,
  action: string,
  subject: string,
  subjectId: string,
  reference?: string | null,
  roomIds: string[] = [],
) {
  return tx.activityLog.create({
    data: {
      locationId: user.locationId,
      actorId: user.id,
      actorName: user.name,
      action,
      subject,
      subjectId,
      reference,
      rooms: { create: [...new Set(roomIds)].map(roomId => ({ roomId })) },
    },
  });
}
