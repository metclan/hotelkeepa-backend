import type { Request, Response } from "express";
import { z } from "zod";
import { PrismaClient, type Prisma } from "../generated/prisma/client.js";
import { canAccessLocation, canManageDepartments } from "../lib/workspace-policy.js";
import { updateLocationSchema, locationSchema, departmentSchema, updateDepartmentSchema, departmentMembersSchema, locationMemberSchema } from "../lib/workspace-schema.js";
import { getLogoStorage, type StoredLogo } from "../lib/logo-storage.js";
import { DEFAULT_ROLES } from "../lib/defaultRoles.js";

import { bachsConfigured } from "../lib/bachs.js";
import { subscriptionFeatures, subscriptionPlans } from "../lib/subscription-plans.js";
import { bookingPrintSchema, printLogoUrl, readPrintSettings, reportPrintSchema, salesPrintSchema } from "../lib/print-settings.js";

const locationCardSelect = {
  id: true, name: true, address: true, city: true, state: true, timezone: true, phone: true, email: true,
  hotelDayStart: true, defaultCheckinTime: true, defaultCheckoutTime: true, logo: true, isActive: true,
  _count: { select: { departments: true } },
} satisfies Prisma.LocationSelect;

const businessDetailsSelect = { name: true, countryId: true, currencyId: true } as const;
const receiptSettingsSelect = { receiptTitle: true, receiptFooter: true } as const;
const businessDetailsSchema = z.object({
  name: z.string().trim().min(1, "Enter the business name").max(191),
  countryId: z.string().min(1, "Select a country"),
  currencyId: z.string().min(1, "Select a currency"),
}).strict();
const receiptSettingsSchema = z.object({
  receiptTitle: z.string().trim().max(100),
  receiptFooter: z.string().trim().max(255),
}).strict();
const printDocument = z.enum(["booking", "sales", "reports"]);
const printSettingsSelect = {
  ...receiptSettingsSelect, bookingPrintSettings: true, salesPrintSettings: true, reportPrintSettings: true,
} as const;

function printSettingsFor(document: z.infer<typeof printDocument>, location: Prisma.LocationGetPayload<{ select: typeof printSettingsSelect }>) {
  if (document === "booking") return {
    receiptTitle: location.receiptTitle, receiptFooter: location.receiptFooter,
    preferences: readPrintSettings(bookingPrintSchema, location.bookingPrintSettings),
  };
  if (document === "sales") return { preferences: readPrintSettings(salesPrintSchema, location.salesPrintSettings) };
  return { preferences: readPrintSettings(reportPrintSchema, location.reportPrintSettings) };
}

async function removeLocationLogo(key: string) {
  try {
    await getLogoStorage().remove(key);
  } catch (error) {
    console.error("Could not remove hotel logo", error instanceof Error ? error.name : "Unknown error");
  }
}

export class WorkspaceError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
function assert(condition: unknown, status: number, message: string): asserts condition {
  if (!condition) throw new WorkspaceError(status, message);
}
const pageSchema = z.object({ page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20), search: z.string().max(191).optional() });

// Dependency injection lets access-boundary tests run without a live database.
export function workspaceHandlers(db: PrismaClient) {
  const scoped = (req: Request) => {
    assert(req.user?.businessId && req.user.locationId, 403, "No accessible hotel is selected");
    return { businessId: req.user.businessId, locationId: req.user.locationId, userId: req.user.id };
  };
  const manage = (req: Request) => {
    assert(canManageDepartments(!!req.user?.isOwner, !!req.locationAdmin, req.permissions ?? []), 403, "You do not have permission to manage departments");
  };
  const owner = (req: Request) => assert(req.user?.isOwner, 403, "Only the business owner can manage hotel access");
  const wrap = (action: (req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    try { await action(req, res); }
    catch (error) {
      if (error instanceof z.ZodError) { res.status(400).json({ message: error.issues[0]?.message ?? "Invalid input", errors: error.issues }); return; }
      if (error instanceof WorkspaceError) { res.status(error.status).json({ message: error.message }); return; }
      const code = (error as { code?: string })?.code;
      if (code === "P2002") { res.status(409).json({ message: "That name is already used in this hotel or business" }); return; }
      if (code === "P2003") { res.status(409).json({ message: "This record is in use. Disable it instead of deleting it." }); return; }
      console.error("Hotel management request failed", error instanceof Error ? error.name : "Unknown error");
      res.status(500).json({ message: "Could not save hotel settings. Please try again." });
    }
  };
  const findDepartment = async (req: Request) => {
    const scope = scoped(req);
    const department = await db.department.findFirst({ where: { id: String(req.params.id), locationId: scope.locationId } });
    assert(department, 404, "Department not found in this hotel");
    return department;
  };
  return {
    getBusinessDetails: wrap(async (req, res) => {
      const { businessId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin, 403, "Hotel admin access is required");
      const data = await db.business.findUnique({ where: { id: businessId }, select: businessDetailsSelect });
      assert(data, 404, "Business not found");
      res.json({ data });
    }),
    updateBusinessDetails: wrap(async (req, res) => {
      const { businessId } = scoped(req);
      assert(req.user?.isOwner, 403, "Only the business owner can edit business details");
      const input = businessDetailsSchema.parse(req.body);
      const [country, currency] = await Promise.all([
        db.country.findUnique({ where: { id: input.countryId }, select: { id: true } }),
        db.currency.findUnique({ where: { id: input.currencyId }, select: { id: true } }),
      ]);
      assert(country && currency, 400, "Select a valid country and currency");
      const data = await db.business.update({ where: { id: businessId }, data: input, select: businessDetailsSelect });
      res.json({ data });
    }),
    getReceiptSettings: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin, 403, "Hotel admin access is required");
      const data = await db.location.findFirst({
        where: { id: locationId, businessId, isDeleted: false, isActive: true }, select: receiptSettingsSelect,
      });
      assert(data, 404, "Hotel not found");
      res.json({ data });
    }),
    updateReceiptSettings: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin, 403, "Hotel admin access is required");
      const { receiptTitle, receiptFooter } = receiptSettingsSchema.parse(req.body);
      const data = await db.location.update({
        where: { id: locationId, businessId, isDeleted: false, isActive: true },
        data: { receiptTitle: receiptTitle || null, receiptFooter: receiptFooter || null },
        select: receiptSettingsSelect,
      });
      res.json({ data });
    }),
    getPrintSettings: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin, 403, "Hotel admin access is required");
      const expectedLocation = req.get("X-Location-Id");
      assert(!expectedLocation || expectedLocation === locationId, 409, "The selected hotel changed. Reload to view its settings.");
      const document = printDocument.parse(req.params.document);
      const location = await db.location.findFirst({
        where: { id: locationId, businessId, isDeleted: false, isActive: true }, select: printSettingsSelect,
      });
      assert(location, 404, "Hotel not found");
      res.json({ data: printSettingsFor(document, location) });
    }),
    updatePrintSettings: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin, 403, "Hotel admin access is required");
      const document = printDocument.parse(req.params.document);
      let data: Prisma.LocationUpdateInput;
      if (document === "booking") {
        const input = receiptSettingsSchema.extend({ preferences: bookingPrintSchema }).parse(req.body);
        data = { receiptTitle: input.receiptTitle || null, receiptFooter: input.receiptFooter || null, bookingPrintSettings: input.preferences };
      } else if (document === "sales") {
        const { preferences } = z.strictObject({ preferences: salesPrintSchema }).parse(req.body);
        data = { salesPrintSettings: preferences };
      } else {
        const { preferences } = z.strictObject({ preferences: reportPrintSchema }).parse(req.body);
        data = { reportPrintSettings: preferences };
      }
      const location = await db.location.update({
        where: { id: locationId, businessId, isDeleted: false, isActive: true }, data, select: printSettingsSelect,
      });
      res.json({ data: printSettingsFor(document, location) });
    }),
    getReportBranding: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      const reportPermissions = ["reports:view:bookings", "reports:view:payments", "reports:view:occupancy", "sales:pos"];
      assert(req.user?.isOwner || req.locationAdmin || reportPermissions.some((permission) => req.permissions?.includes(permission)), 403, "Report access is required");
      const expectedLocation = req.get("X-Location-Id");
      assert(!expectedLocation || expectedLocation === locationId, 409, "The selected hotel changed. Reload the report before printing.");
      const location = await db.location.findFirst({
        where: { id: locationId, businessId, isDeleted: false, isActive: true },
        select: { name: true, address: true, city: true, state: true, logo: true, reportPrintSettings: true },
      });
      assert(location, 404, "Hotel not found");
      const preferences = readPrintSettings(reportPrintSchema, location.reportPrintSettings);
      res.json({
        name: location.name,
        logo: preferences.showLogo ? printLogoUrl(location.logo) : null,
        address: preferences.showAddress ? [location.address, location.city, location.state].filter(Boolean).join(", ") : null,
      });
    }),
    listLocations: wrap(async (req, res) => {
      assert(req.user?.businessId, 403, "Business access is required");
      const { page, limit, search } = pageSchema.parse(req.query);
      const where = { businessId: req.user.businessId, isDeleted: false, isActive: true,
        ...(search ? { name: { contains: search } } : {}),
        ...(req.user.isOwner ? {} : { userAccess: { some: { userId: req.user.id, isActive: true } } }) };
      const [data, total] = await Promise.all([
        db.location.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * limit, take: limit,
          select: locationCardSelect }),
        db.location.count({ where }),
      ]);
      res.json({ data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });
    }),
    locationSubscription: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin, 403, "Only hotel admins can view subscription pricing");
      const now = new Date();
      const [hotel, subscription] = await db.$transaction([
        db.location.findFirst({
          where: { id: locationId, businessId, isActive: true, isDeleted: false },
          select: {
            id: true, name: true, timezone: true, trialEndsAt: true,
            subscriptions: {
              where: { businessId, startDate: { gt: now } }, take: 1, orderBy: { startDate: "asc" },
              select: { startDate: true, endDate: true, plan: { select: { name: true } } },
            },
            subscriptionPayments: {
              where: { businessId }, take: 50, orderBy: { paidAt: "desc" },
              select: { id: true, amount: true, currency: true, paidAt: true, status: true, provider: true,
                subscription: { select: { plan: { select: { name: true } } } } },
            },
            subscriptionCheckouts: { where: { closedAt: null }, orderBy: { createdAt: "desc" }, take: 1, select: { id: true, amount: true, currency: true } },
            _count: { select: {
              rooms: true,
              userAccess: { where: { isActive: true, user: { isOwner: false, isActive: true } } },
              departments: { where: { isActive: true } },
              products: { where: { disabledAt: null } },
            } },
            business: { select: { _count: { select: { users: { where: { isOwner: true, isActive: true } } } } } },
          },
        }),
        db.subscription.findFirst({
          where: { businessId, locationId, startDate: { lte: now } },
          orderBy: [{ startDate: "desc" }, { createdAt: "desc" }],
          select: { startDate: true, endDate: true, plan: { select: { name: true } } },
        }),
      ]);
      assert(hotel, 404, "Hotel not found");
      const usage = {
        rooms: hotel._count.rooms,
        users: hotel._count.userAccess + hotel.business._count.users,
        departments: hotel._count.departments,
        products: hotel._count.products,
      };
      res.json({
        location: { id: hotel.id, name: hotel.name, timezone: hotel.timezone },
        usage,
        plans: subscriptionPlans,
        features: subscriptionFeatures,
        roomPlanId: subscriptionPlans.find((plan) => usage.rooms <= plan.maxRooms)?.id ?? null,
        subscription,
        trialEndsAt: hotel.trialEndsAt ?? null,
        nextSubscription: hotel.subscriptions?.[0] ?? null,
        payments: hotel.subscriptionPayments?.map((payment) => ({ ...payment, amount: Number(payment.amount) })) ?? [],
        checkoutAvailable: bachsConfigured(),
        pendingCheckout: hotel.subscriptionCheckouts?.[0] ?? null,
      });
    }),
    createLocation: wrap(async (req, res) => {
      const { businessId, userId } = scoped(req);
      assert(req.user?.isOwner || req.locationAdmin || req.permissions?.includes("locations:create"), 403, "You do not have permission to create hotels");
      const input = locationSchema.parse(req.body);
      const data = await db.$transaction(async (tx) => {
        // Serialize creations for this business so concurrent requests cannot bypass a plan cap.
        await tx.business.update({ where: { id: businessId }, data: { updatedAt: new Date() } });
        const subscription = await tx.subscription.findFirst({
          where: { businessId, locationId: null, startDate: { lte: new Date() }, OR: [{ endDate: null }, { endDate: { gt: new Date() } }] },
          orderBy: { createdAt: "desc" }, include: { plan: true },
        });
        if (subscription?.plan.maxLocations != null) {
          const count = await tx.location.count({ where: { businessId, isDeleted: false } });
          assert(count < subscription.plan.maxLocations, 409, "Your subscription has reached its hotel location limit");
        }
        const location = await tx.location.create({ data: { ...input, businessId } });
        const permissions = await tx.permission.findMany({ select: { id: true, code: true } });
        let adminRoleId = "";
        for (const definition of DEFAULT_ROLES) {
          const role = await tx.role.create({ data: { locationId: location.id, name: definition.name, isAdmin: definition.isAdmin,
            rolePermissions: { create: permissions.filter((p) => definition.permissions.includes(p.code)).map((p) => ({ permissionId: p.id })) } } });
          if (role.isAdmin) adminRoleId = role.id;
        }
        await tx.userLocation.create({ data: { userId, locationId: location.id, roleId: adminRoleId, allDepartments: true } });
        await tx.customer.create({ data: { businessId, locationId: location.id, firstName: "Walking Customer", phone: "001", isWalking: true } });
        await tx.customLabels.createMany({ data: ["Cash", "Bank Transfer", "Card", "Mobile Money", "Other"].map((label, index) => ({ label, type: "payment" as const, isActive: index < 3, locationId: location.id })) });
        const departments = input.setupPreset === "full_service" ? ["Main Store", "Bar", "Restaurant"] : input.setupPreset === "reservations_bar" ? ["Bar"] : [];
        if (departments.length) await tx.department.createMany({ data: departments.map((name) => ({ name, locationId: location.id, holdsInventory: true, canSell: name !== "Main Store", managesTables: name !== "Main Store", kitchenOrders: name === "Restaurant", invoiceHeading: `${location.name} — ${name}`.slice(0, 191) })) });
        return location;
      });
      res.status(201).json({ data, message: "Hotel location created" });
    }),
    updateLocation: wrap(async (req, res) => {
      const { businessId, locationId } = scoped(req);
      const id = String(req.params.id);
      assert(req.user?.isOwner || (req.locationAdmin && id === locationId), 403, "Only the owner or this hotel's admin can edit its details");
      const { logo, ...details } = updateLocationSchema.parse(req.body);
      const where = { id, businessId, isActive: true, isDeleted: false };
      const hotel = await db.location.findFirst({ where, select: { logoKey: true } });
      assert(hotel, 404, "Hotel not found");

      let uploaded: StoredLogo | undefined;
      if (logo) uploaded = await getLogoStorage().upload(businessId, details.name, logo);
      let data;
      try {
        data = await db.location.update({
          where: { ...where, ...(logo === undefined ? {} : { logoKey: hotel.logoKey }) },
          data: {
            ...details,
            ...(logo === undefined ? {} : { logo: uploaded?.url ?? null, logoKey: uploaded?.key ?? null }),
          },
          select: locationCardSelect,
        });
      } catch (error) {
        if (uploaded) await removeLocationLogo(uploaded.key);
        if ((error as { code?: string })?.code === "P2025") {
          throw new WorkspaceError(409, "This hotel changed while you were editing it. Reload and try again.");
        }
        throw error;
      }
      if (logo !== undefined && hotel.logoKey) await removeLocationLogo(hotel.logoKey);
      res.json({ data });
    }),
    switchLocation: wrap(async (req, res) => {
      assert(req.user?.businessId && req.session?.id, 401, "Sign in to switch hotels");
      const locationId = String(req.params.id);
      const [location, membership] = await Promise.all([
        db.location.findUnique({ where: { id: locationId } }),
        db.userLocation.findUnique({ where: { userId_locationId: { userId: req.user.id, locationId } } }),
      ]);
      assert(canAccessLocation({ id: req.user.id, businessId: req.user.businessId, isOwner: req.user.isOwner }, location, membership), 403, "You do not have access to this hotel");
      await db.session.update({ where: { id: req.session.id }, data: { activeLocationId: locationId } });
      res.json({ message: "Hotel switched", locationId });
    }),
    listDepartments: wrap(async (req, res) => {
      const { locationId, userId } = scoped(req);
      const canManage = canManageDepartments(!!req.user?.isOwner, !!req.locationAdmin, req.permissions ?? []);
      const data = await db.department.findMany({
        where: { locationId, ...(!canManage ? { isActive: true, ...(!req.allDepartments ? { users: { some: { userId, isActive: true } } } : {}) } : {}) },
        orderBy: { name: "asc" }, include: { _count: { select: { users: true } } },
      });
      res.json({ data, canManage });
    }),
    createDepartment: wrap(async (req, res) => {
      manage(req); const { locationId } = scoped(req);
      const input = departmentSchema.strict().parse(req.body);
      const data = await db.department.create({ data: { ...input, locationId } });
      res.status(201).json({ data, message: "Department created" });
    }),
    updateDepartment: wrap(async (req, res) => {
      manage(req); const department = await findDepartment(req);
      const input = updateDepartmentSchema.parse(req.body);
      const data = await db.department.update({ where: { id: department.id }, data: { ...input,
        ...(input.isActive === undefined ? {} : { disabledAt: input.isActive ? null : new Date() }) } });
      res.json({ data, message: "Department updated" });
    }),
    deleteDepartment: wrap(async (req, res) => {
      manage(req); const department = await findDepartment(req);
      await db.$transaction(async (tx) => {
        const [memberCount, tableCount] = await Promise.all([
          tx.userDepartment.count({ where: { departmentId: department.id } }),
          tx.diningTable.count({ where: { departmentId: department.id } }),
        ]);
        assert(memberCount === 0 && tableCount === 0, 409, "This department has staff or tables attached. Disable it instead.");
        // Future stock/sales tables must also RESTRICT deletion via foreign keys.
        await tx.department.delete({ where: { id: department.id } });
      });
      res.json({ message: "Unused department deleted" });
    }),
    departmentMembers: wrap(async (req, res) => {
      manage(req); const department = await findDepartment(req);
      const data = await db.userLocation.findMany({ where: { locationId: department.locationId, isActive: true, user: { businessId: req.user!.businessId, isActive: true } },
        select: { userId: true, allDepartments: true, role: { select: { isAdmin: true } }, user: { select: { id: true, name: true, email: true, isOwner: true } },
          departments: { where: { departmentId: department.id, isActive: true }, select: { role: true } } } });
      res.json({ data: data.map((member) => ({ ...member.user, allDepartments: member.allDepartments || member.user.isOwner || !!member.role?.isAdmin, assignment: member.departments[0]?.role ?? null })) });
    }),
    saveDepartmentMembers: wrap(async (req, res) => {
      manage(req); const department = await findDepartment(req);
      const { members } = departmentMembersSchema.parse(req.body);
      assert(department.isActive, 409, "Reactivate this department before assigning staff");
      await db.$transaction(async (tx) => {
        const eligible = await tx.userLocation.count({ where: { locationId: department.locationId, userId: { in: members.map((member) => member.userId) }, isActive: true, user: { businessId: req.user!.businessId, isActive: true } } });
        assert(eligible === members.length, 400, "Each staff member must have active access to this hotel");
        await tx.userDepartment.updateMany({ where: { departmentId: department.id, userId: { notIn: members.map((member) => member.userId) } }, data: { isActive: false } });
        for (const member of members) await tx.userDepartment.upsert({ where: { userId_departmentId: { userId: member.userId, departmentId: department.id } },
          create: { ...member, locationId: department.locationId, departmentId: department.id }, update: { role: member.role, isActive: true } });
      });
      res.json({ message: "Department staff updated" });
    }),
    locationMembers: wrap(async (req, res) => {
      owner(req); const { businessId } = scoped(req);
      const locationId = String(req.params.id);
      assert(await db.location.findFirst({ where: { id: locationId, businessId, isDeleted: false } }), 404, "Hotel not found");
      const [users, roles] = await Promise.all([
        db.user.findMany({ where: { businessId, isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true, email: true, isOwner: true, locationAccess: { where: { locationId }, select: { roleId: true, isActive: true, allDepartments: true } } } }),
        db.role.findMany({ where: { locationId }, select: { id: true, name: true, isAdmin: true } }),
      ]);
      res.json({ users, roles });
    }),
    saveLocationMember: wrap(async (req, res) => {
      owner(req); const { businessId } = scoped(req);
      const locationId = String(req.params.id), userId = String(req.params.userId);
      const input = locationMemberSchema.parse(req.body);
      const [location, user, role] = await Promise.all([
        db.location.findFirst({ where: { id: locationId, businessId, isActive: true, isDeleted: false } }),
        db.user.findFirst({ where: { id: userId, businessId, isActive: true } }),
        db.role.findFirst({ where: { id: input.roleId, locationId } }),
      ]);
      assert(location && user && role, 400, "Choose a user and role belonging to this business and hotel");
      assert(!user.isOwner, 400, "The business owner already has access to all hotels");
      await db.$transaction(async (tx) => {
        await tx.userLocation.upsert({ where: { userId_locationId: { userId, locationId } }, create: { ...input, userId, locationId }, update: input });
        if (user.locationId === locationId) await tx.user.update({ where: { id: userId }, data: { roleId: input.roleId } });
      });
      res.json({ message: "Hotel access updated" });
    }),
  };
}
export const workspace = workspaceHandlers(new PrismaClient());
