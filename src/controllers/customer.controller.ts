import { recordActivity } from "../lib/activity-log.js";
import { guestDetailsSelect } from "./guest-profile.controller.js";
import { z } from "zod";
import { Request, Response } from "express";
import { PrismaClient } from "../generated/prisma/client.js";
import { sendTelegramError } from "../utils/telegram.js";

export const GENDERS = ["male", "female", "other"] as const;
const optionalTrimmedString = z
  .string()
  .trim()
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const optionalDateString = z
  .string()
  .trim()
  .refine(
    (value) => value === "" || !Number.isNaN(new Date(value).getTime()),
    "Enter a valid date",
  )
  .transform((value) => (value === "" ? undefined : value))
  .optional();

const prisma = new PrismaClient();

export const customerSchema = z.object({
  firstName: z.string().trim().min(1, "First name is required"),
  lastName: optionalTrimmedString,
  phone: z.string().trim().min(1, "Phone number is required"),
  isWalking: z.boolean().optional(),
  email: z
    .string()
    .trim()
    .refine(
      (value) => value === "" || z.email().safeParse(value).success,
      "Enter a valid email address",
    )
    .transform((value) => (value === "" ? undefined : value))
    .optional(),
  dateOfBirth: optionalDateString,
  address: optionalTrimmedString,
  gender: z.enum(GENDERS).optional(),
  idType: optionalTrimmedString,
  idNumber: optionalTrimmedString,
  nationality: optionalTrimmedString,
  occupation: optionalTrimmedString,
});

const editCustomerSchema = customerSchema.extend({
  gender: z.enum(GENDERS).nullable().optional(),
  updatedAt: z.iso.datetime().optional(),
});

export const updateCustomerHandler = (db: PrismaClient) => async (req: Request, res: Response) => {
  const user = req.user;
  if (!user?.locationId) { res.sendStatus(403); return; }
  const parsed = editCustomerSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ message: parsed.error.issues[0]?.message ?? "Check the guest details." });
    return;
  }
  const id = String(req.params.id);
  const { locationId, businessId } = user;
  const { firstName, lastName, phone, isWalking, email, dateOfBirth, address, gender, idType, idNumber, nationality, occupation, updatedAt } = parsed.data;
  const scope = { locationId, businessId };
  try {
    const result = await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Location WHERE id = ${locationId} FOR UPDATE`;
      const existing = await tx.customer.findFirst({ where: { ...scope, id, isDeleted: false }, select: { id: true, phone: true, updatedAt: true } });
      if (!existing) return { status: 404, body: { message: "Guest not found." } };
      if (updatedAt && existing.updatedAt.toISOString() !== updatedAt) return { status: 409, body: { message: "This guest was edited. Reload the profile before saving." } };
      if (phone !== existing.phone && await tx.customer.findFirst({ where: { ...scope, phone, id: { not: id } } })) {
        return { status: 409, body: { message: "Another guest already uses this phone number." } };
      }
      const customer = await tx.customer.update({
        where: { id, ...scope, isDeleted: false },
        data: {
          firstName, lastName: lastName ?? null, phone, isWalking, email: email ?? null,
          dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null, address: address ?? null,
          gender: gender ?? null, idType: idType ?? null, idNumber: idNumber ?? null,
          nationality: nationality ?? null, occupation: occupation ?? null,
        },
        select: guestDetailsSelect,
      });
      await recordActivity(tx, user, "Guest details edited", "Guest", customer.id);
      return { status: 200, body: { customer } };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    console.error("Could not update guest", error instanceof Error ? error.name : "Unknown error");
    res.status(500).json({ message: "Could not update guest details." });
  }
};

export const updateCustomer = updateCustomerHandler(prisma);

export const deleteCustomer = async (req: Request, res: Response) => {
  const user = req.user;
  if (!user?.locationId) { res.sendStatus(403); return; }
  try {
    const customer = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Location WHERE id = ${user.locationId} FOR UPDATE`;
      const existing = await tx.customer.findFirst({ where: { id: String(req.params.id), locationId: user.locationId, businessId: user.businessId, isDeleted: false }, select: { id: true } });
      if (!existing) return false;
      await tx.customer.update({ where: { id: existing.id }, data: { isDeleted: true } });
      await recordActivity(tx, user, "Guest soft deleted", "Guest", existing.id);
      return true;
    });
    if (!customer) { res.status(404).json({ message: "Guest not found." }); return; }
    res.sendStatus(204);
  } catch (error) {
    console.error("Could not delete guest", error instanceof Error ? error.name : "Unknown error");
    res.status(500).json({ message: "Could not delete guest." });
  }
};

const customerPaginationSchema = z.object({
  limit: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val) : 10)),
  page: z
    .string()
    .optional()
    .transform((val) => (val ? parseInt(val) : 1)),
  search: z.string().optional(),
  isWalking: z.enum(["true", "false"]).optional(),
});

export const createCustomer = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    const result = customerSchema.safeParse(req.body);
    if (!result.success) {
      res.status(400).json({
        message: "Validation failed",
        errors: result.error.issues.map((issue) => ({
          field: issue.path.join("."),
          message: issue.message,
        })),
      });
      return;
    }
    const {
      firstName,
      lastName,
      phone,
      email,
      dateOfBirth,
      address,
      gender,
      idType,
      idNumber,
      nationality,
      occupation,
      isWalking,
    } = result.data;
    const customer = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM Location WHERE id = ${user.locationId} FOR UPDATE`;
      const alreadyExists = await tx.customer.findFirst({
        where: { phone, businessId: user.businessId, locationId: user.locationId },
      });
      if (alreadyExists) return null;
      const saved = await tx.customer.create({
        data: {
          locationId: user.locationId, businessId: user.businessId, firstName, lastName, phone,
          isWalking, email, dateOfBirth, address, gender, idType, idNumber, nationality, occupation,
        },
        select: guestDetailsSelect,
      });
      await recordActivity(tx, user, "Guest created", "Guest", saved.id);
      return saved;
    });
    if (!customer) {
      res.status(409).json({ message: "A guest already uses this phone number." });
      return;
    }
    res.status(201).json({ customer });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: "/api/v1/customers",
        method: "POST",
        requestBody: req.body,
      },
    );
    res.status(500).json({
      message: "Failed to create customer",
    });
  }
};

export const fetchCustomers = async (req: Request, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      res.status(401).json({ messgae: "Unauthorized" });
      return;
    }
    const {
      search,
      limit = 10,
      page,
      isWalking,
    } = customerPaginationSchema.parse(req.query);
    const skip = (page - 1) * limit;
    // Fetch the room
    const where: any = {
      locationId: user.locationId,
      businessId: user.businessId,
      isDeleted: false,
      ...(isWalking ? { isWalking: isWalking === "true" } : {}),
    };
    if (search) {
      where.OR = [
        { phone: { contains: search } },
        { firstName: { contains: search } },
        { lastName: { contains: search } },
      ];
    }
    const [customers, total] = await Promise.all([
      prisma.customer.findMany({
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          phone: true,
          isWalking: true,
          businessId: true,
          email: true,
          address: true,
          dateOfBirth: true,
          gender: true, idType: true, idNumber: true, nationality: true, occupation: true,
        },
        skip,
        take: limit,
        where,
      }),
      prisma.customer.count({ where }),
    ]);
    res.status(200).json({
      data: customers,
      pagination: {
        limit,
        page,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    sendTelegramError(
      error instanceof Error ? error : new Error(String(error)),
      {
        endpoint: "/api/v1/customers",
        method: "GET",
        requestQuery: req.query,
      },
    );
    res.status(500).json({
      message: "Failed to fetch customers",
    });
  }
};
