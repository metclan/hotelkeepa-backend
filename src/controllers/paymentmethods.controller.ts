import { PrismaClient } from "../generated/prisma/client.js";
import { sendTelegramError } from "../utils/telegram.js";
import { Request, Response } from "express";
import z from "zod";

const prisma = new PrismaClient();
const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  status: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
});

const paymentLabel = z.string().trim().min(1, "Enter a payment method name").max(255);
const createPaymentMethodSchema = z.object({ label: paymentLabel }).strict();
const updatePaymentMethodSchema = z.object({
  label: paymentLabel.optional(),
  isActive: z.boolean().optional(),
}).strict().refine((input) => input.label !== undefined || input.isActive !== undefined, "Enter a name or status");
const paymentMethodSelect = { id: true, label: true, isActive: true, createdAt: true, updatedAt: true } as const;

export const fetchPaymentMethods = async (req: Request, res: Response) => {
  try {
    const result = paginationSchema.safeParse(req.query);
    if (!result.success) {
      res.status(400).json({
        errors: result.error.issues.map((err) => ({
          field: err.path.join("."),
          message: err.message,
        })),
        message: "Invalid pagination parameters",
      });
      return;
    }

    const { limit, page, status = "active" } = result.data;
    const skip = (page - 1) * limit;
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }

    const where: any = {
      locationId: user.locationId,
      type: "payment",
      ...(status === "all"
        ? {}
        : status === "inactive"
          ? { isActive: false }
          : { isActive: true }),
    };

    const [paymentMethods, total] = await Promise.all([
      prisma.customLabels.findMany({
        orderBy: {
          label: "asc",
        },
        select: {
          id: true,
          isActive: true,
          label: true,
        },
        skip,
        take: limit,
        where,
      }),
      prisma.customLabels.count({
        where,
      }),
    ]);

    res.status(200).json({
      data: paymentMethods,
      pagination: {
        currentPage: page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error: unknown) {
    res.status(500).json({
      message: "Internal server error",
    });

    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: "/api/v1/payment-methods",
        method: "GET",
      },
    );
  }
};

export const fetchPaymentMethodById = async (req: Request, res: Response) => {
  try {
    const paymentMethodId = req.params.id.toString();
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }

    const paymentMethod = await prisma.customLabels.findFirst({
      select: {
        id: true,
        isActive: true,
        label: true,
      },
      where: {
        locationId: user.locationId,
        id: paymentMethodId,
        type: "payment",
      },
    });

    if (!paymentMethod) {
      res.status(404).json({
        message: "Payment method not found",
      });
      return;
    }

    res.status(200).json({
      data: paymentMethod,
    });
  } catch (error: unknown) {
    res.status(500).json({
      message: "Internal server error",
    });

    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: "/api/v1/payment-methods/:id",
        method: "GET",
        params: req.params,
      },
    );
  }
};

function savePaymentMethod(create: boolean) {
  return async (req: Request, res: Response) => {
    const user = req.user;
    if (!user?.locationId || (!user.isOwner && !req.locationAdmin)) {
      res.status(403).json({ message: "Hotel admin access is required" });
      return;
    }

    const schema = create ? createPaymentMethodSchema : updatePaymentMethodSchema;
    const input = schema.safeParse(req.body);
    if (!input.success) {
      res.status(400).json({ message: input.error.issues[0]?.message ?? "Invalid payment method" });
      return;
    }

    const id = create ? undefined : String(req.params.id);
    const where = { locationId: user.locationId, type: "payment" as const };
    try {
      const result = await prisma.$transaction(async (tx) => {
        // Serialize label changes within this hotel to prevent duplicate names.
        const hotel = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM Location
          WHERE id = ${user.locationId} AND businessId = ${user.businessId}
            AND isActive = true AND isDeleted = false
          FOR UPDATE
        `;
        if (!hotel.length) return { status: 404, message: "Hotel not found" };
        if (id && !await tx.customLabels.findFirst({ where: { ...where, id }, select: { id: true } })) {
          return { status: 404, message: "Payment method not found" };
        }
        if (input.data.label && await tx.customLabels.findFirst({
          where: { ...where, label: input.data.label, ...(id ? { id: { not: id } } : {}) },
          select: { id: true },
        })) {
          return { status: 409, message: "A payment method with this name already exists" };
        }
        if (id) {
          const data = await tx.customLabels.update({ where: { ...where, id }, data: input.data, select: paymentMethodSelect });
          return { status: 200, data };
        }
        const data = await tx.customLabels.create({
          data: { ...where, ...createPaymentMethodSchema.parse(input.data) }, select: paymentMethodSelect,
        });
        return { status: 201, data };
      });

      res.status(result.status).json("data" in result ? { data: result.data } : { message: result.message });
    } catch (error) {
      res.status(500).json({ message: "Could not save the payment method" });
      sendTelegramError(error instanceof Error ? error : new Error(String(error)), {
        endpoint: "/api/v1/payment-methods",
        method: req.method,
      });
    }
  };
}

export const createPaymentMethod = savePaymentMethod(true);
export const updatePaymentMethod = savePaymentMethod(false);
