import type { Request, Response } from "express";
import { z } from "zod";
import { PrismaClient } from "../generated/prisma/client.js";
import { bachsConfigured, complimentaryCheckoutEvent, createBachsCheckout, getBachsCheckout, verifyBachsSignature } from "../lib/bachs.js";
import { escapeHtml, sendEmail } from "../lib/email.service.js";
import { subscriptionInvoice } from "../lib/subscription-invoice.js";
import { subscriptionPlans } from "../lib/subscription-plans.js";

const db = new PrismaClient();
const checkoutInput = z.object({ currency: z.enum(["NGN", "USD"]), planId: z.string().optional() });
const checkoutEvent = z.object({
  data: z.object({
    reference: z.uuid(),
    checkout_id: z.string(),
    status: z.string(),
  }),
});

export async function startSubscriptionCheckout(req: Request, res: Response) {
  if (!req.user?.businessId || !req.user.locationId || !(req.user.isOwner || req.locationAdmin)) {
    res.status(403).json({ message: "Only hotel admins can pay for subscriptions" });
    return;
  }
  const input = checkoutInput.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ message: "Choose NGN or USD" });
    return;
  }
  if (!bachsConfigured()) {
    res.status(503).json({ message: "Bachs payments are unavailable" });
    return;
  }
  const { businessId, locationId, email } = req.user;
  try {
    const order = await db.$transaction(async (tx) => {
      // Serialize checkout eligibility with payment reconciliation for this hotel.
      const locked = await tx.location.updateMany({
        where: { id: locationId, businessId, isActive: true, isDeleted: false },
        data: { updatedAt: new Date() },
      });
      if (!locked.count) return { message: "The selected hotel is unavailable" };
      const rooms = await tx.room.count({ where: { locationId } });
      const plan = subscriptionPlans.find((candidate) =>
        rooms <= candidate.maxRooms && (!input.data.planId || candidate.id === input.data.planId));
      if (!plan) return { message: "No listed plan covers this hotel's room count" };

      const now = new Date();
      const term = await tx.subscription.findFirst({
        where: { locationId, businessId, OR: [{ endDate: null }, { endDate: { gt: now } }] },
        orderBy: { startDate: "desc" },
        include: { plan: { select: { name: true } } },
      });
      if (term && term.startDate > now) {
        return { message: "This hotel's next annual term is already scheduled" };
      }
      if (term && !term.endDate) return { message: "This hotel's current term has no expiry date" };
      const currentPlan = subscriptionPlans.find((candidate) => candidate.name === term?.plan.name);
      const upgrade = currentPlan && plan.maxRooms > currentPlan.maxRooms;
      if (term?.endDate && !upgrade && term.endDate.getTime() - now.getTime() > 30 * 86_400_000) {
        return { message: "Annual renewal opens 30 days before the current term ends" };
      }
      const { currency } = input.data;
      return tx.subscriptionCheckout.create({
        data: { locationId, planKey: plan.id, currency, email, amount: currency === "NGN" ? plan.ngn : plan.usd },
      });
    });
    if ("message" in order) {
      res.status(409).json({ message: order.message });
      return;
    }
    const checkout = await createBachsCheckout(order).catch(async (error: unknown) => {
      await db.subscriptionCheckout.updateMany({
        where: { id: order.id, checkoutId: null }, data: { closedAt: new Date() },
      });
      throw error;
    });
    await db.subscriptionCheckout.updateMany({
      where: { id: order.id, closedAt: null },
      data: { checkoutId: checkout.checkout_id, checkoutUrl: checkout.checkout_url },
    });
    res.json({ url: checkout.checkout_url });
  } catch (error) {
    console.error("Bachs checkout failed", error instanceof Error ? error.name : "Unknown error");
    res.status(502).json({ message: "Could not open Bachs checkout. Please try again." });
  }
}

export async function bachsWebhook(req: Request, res: Response) {
  const raw: unknown = req.body;
  const secret = process.env.BACHS_WEBHOOK_SECRET;
  if (!secret || !Buffer.isBuffer(raw) || !verifyBachsSignature(raw, req.get("X-Bachs-Signature-V2") ?? "", secret)) {
    res.sendStatus(401);
    return;
  }
  let event;
  try {
    event = JSON.parse(raw.toString("utf8"));
  } catch {
    res.sendStatus(400);
    return;
  }
  const parsed = checkoutEvent.safeParse(event);
  if (!parsed.success) {
    res.sendStatus(204);
    return;
  }
  const { reference, checkout_id, status } = parsed.data.data;
  const expired = event.type === "checkout.expired" && status === "expired";
  const completed = event.type === "checkout.completed" && status === "completed";
  const collected = event.type === "collection.succeeded" && status === "SUCCEEDED";
  if (!expired && !completed && !collected) {
    res.sendStatus(204);
    return;
  }
  try {
    const order = await findCheckoutOrder(reference);
    if (!order || (order.checkoutId && order.checkoutId !== checkout_id)) {
      res.sendStatus(204);
      return;
    }
    if (expired) {
      await db.subscriptionCheckout.updateMany({
        where: { id: reference, closedAt: null, OR: [{ checkoutId: null }, { checkoutId: checkout_id }] },
        data: { checkoutId: checkout_id, closedAt: new Date() },
      });
      res.sendStatus(204);
      return;
    }
    // The signed completion event can confirm a free checkout even when the charge lookup is empty.
    const freeEvent = completed ? complimentaryCheckoutEvent.safeParse(event.data) : undefined;
    const result = await reconcileCheckout(order, freeEvent?.success ? freeEvent.data : await getBachsCheckout(checkout_id));
    res.sendStatus(result === "confirmed" || result === "complimentary" || result === "review" ? 204 : result === "mismatch" ? 400 : 503);
  } catch (error) {
    console.error("Bachs payment reconciliation failed", error instanceof Error ? error.name : "Unknown error");
    res.sendStatus(503);
  }
}

type CheckoutOrder = NonNullable<Awaited<ReturnType<typeof findCheckoutOrder>>>;

function findCheckoutOrder(id: string) {
  return db.subscriptionCheckout.findUnique({
    where: { id },
    include: { location: { select: { businessId: true } } },
  });
}

async function reconcileCheckout(order: CheckoutOrder, checkout: Awaited<ReturnType<typeof getBachsCheckout>>) {
  const { checkout_id } = checkout;
  if ((order.checkoutId && order.checkoutId !== checkout_id) || checkout.reference !== order.id || checkout.currency !== order.currency) return "mismatch";
  const fullPrice = order.amount * 100;
  const total = Math.round(Number(checkout.amount) * 100);
  const subtotal = checkout.subtotal != null ? Math.round(Number(checkout.subtotal) * 100) : fullPrice;
  const discount = checkout.discount ? Math.round(Number(checkout.discount.amount_off) * 100) : 0;
  if (subtotal !== fullPrice || total !== subtotal - discount
    || (checkout.discount && (checkout.subtotal == null || discount <= 0))) return "mismatch";
  if (["expired", "cancelled"].includes(checkout.status) && checkout.payment_status !== "processing") {
    await db.subscriptionCheckout.updateMany({
      where: { id: order.id, closedAt: null }, data: { closedAt: new Date() },
    });
    return "ended";
  }
  if (checkout.status !== "completed") return "pending";
  const complimentary = total === 0 && discount === fullPrice && discount > 0
    && (checkout.payment_status === "no_payment_required" || (checkout.payment_status === null && checkout.charge === null));
  const paid = total > 0 && (checkout.payment_status === "succeeded" || checkout.payment_status === "paid");
  if (!paid && !complimentary) return "pending";

  const plan = subscriptionPlans.find((candidate) => candidate.id === order.planKey);
  if (!plan) throw new Error("Missing subscription plan");
  const { locationId } = order;
  const { businessId } = order.location;
  const outcome = await db.$transaction(async (tx) => {
    await tx.location.update({ where: { id: locationId }, data: { lastActivityAt: new Date(), deletionNoticeAt: null } });
    const paidAt = new Date();
    const recorded = await tx.subscriptionPayment.findFirst({
      where: { locationId, businessId, providerReference: checkout_id, provider: { in: ["bachs", "bachs-review"] } },
      select: { provider: true },
    });
    if (recorded) return recorded.provider === "bachs-review" ? "recorded-review" : undefined;
    await tx.subscriptionCheckout.update({
      where: { id: order.id }, data: { closedAt: paidAt, checkoutId: checkout_id },
    });
    const payment = {
      locationId, businessId, amount: checkout.amount, currency: order.currency,
      providerReference: checkout_id, paidAt,
    };
    const newerPayment = await tx.subscriptionPayment.findFirst({
      where: { locationId, businessId, status: "SUCCESS", paidAt: { gte: order.createdAt } },
      select: { subscriptionId: true },
    });
    if (newerPayment) {
      if (complimentary) return;
      // Old hosted links can still collect payment. Keep the receipt for billing review.
      await tx.subscriptionPayment.create({
        data: { ...payment, subscriptionId: newerPayment.subscriptionId, provider: "bachs-review", status: "PENDING" },
      });
      return "review";
    }
    const planId = `hotelkeepa-annual-${plan.id}-${order.currency.toLowerCase()}`;
    await tx.plan.upsert({
      where: { id: planId }, update: {},
      create: { id: planId, name: plan.name, price: order.amount, maxUsers: plan.users },
    });
    const current = await tx.subscription.findFirst({
      where: { locationId, businessId, endDate: { gt: paidAt } },
      orderBy: { startDate: "desc" },
      select: { id: true, startDate: true, endDate: true, plan: { select: { name: true } } },
    });
    const currentPlan = subscriptionPlans.find((candidate) => candidate.name === current?.plan.name);
    const upgrade = current && current.startDate <= paidAt && currentPlan && plan.maxRooms > currentPlan.maxRooms;
    const startDate = upgrade ? paidAt : current?.endDate ?? paidAt;
    const endDate = new Date(current?.endDate ?? paidAt);
    endDate.setUTCFullYear(endDate.getUTCFullYear() + 1);
    if (upgrade) {
      await tx.subscription.update({ where: { id: current.id }, data: { renewalReminderAt: paidAt } });
    }
    await tx.subscription.create({
      data: {
        locationId, businessId, planId, startDate, endDate,
        subcriptionPayments: { create: {
          ...payment, provider: "bachs", status: "SUCCESS",
        } },
      },
    });
    return "confirmed";
  });

  if (outcome === "confirmed" || outcome === "review") {
    const billingUrl = new URL("/settings/subscription", process.env.FRONTEND_URL);
    await sendEmail({
      to: order.email,
      subject: outcome === "review" ? "Hotelkeepa subscription payment needs review" : "Hotelkeepa subscription payment confirmed",
      html: outcome === "review"
        ? `<p>We received a payment from an earlier checkout after another payment updated your subscription. This payment is recorded for billing review. Contact support with checkout reference ${escapeHtml(checkout_id)}.</p>`
        : `<p>Your ${escapeHtml(plan.name)} annual subscription checkout was confirmed. Amount paid: ${escapeHtml(order.currency)} ${Number(checkout.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}.</p><p><a href="${escapeHtml(billingUrl.href)}">View your invoice and term dates</a></p>`,
    }).catch(() => console.error("Hotelkeepa subscription confirmation email failed"));
  }
  if (outcome === "recorded-review") return "review";
  return complimentary && outcome !== "review" ? "complimentary" : outcome ?? "confirmed";
}

export async function confirmSubscriptionCheckout(req: Request, res: Response) {
  const { user } = req;
  if (!user?.businessId || !user.locationId || !(user.isOwner || req.locationAdmin)) {
    res.status(403).json({ message: "Only hotel admins can check subscription payments" });
    return;
  }
  try {
    const scope = { locationId: user.locationId, location: { businessId: user.businessId } };
    const reference = req.body?.reference;
    if (reference != null && !z.uuid().safeParse(reference).success) {
      res.status(400).json({ message: "Invalid checkout reference" });
      return;
    }
    const attempt = await db.subscriptionCheckout.findFirst({
      where: { ...scope, ...(reference ? { id: reference } : { closedAt: null }) },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (reference && !attempt) {
      res.status(404).json({ message: "This checkout was not found for the selected hotel" });
      return;
    }
    const order = attempt && await findCheckoutOrder(attempt.id);
    const recorded = order?.checkoutId && order.closedAt && await db.subscriptionPayment.findFirst({
      where: {
        locationId: user.locationId, businessId: user.businessId, providerReference: order.checkoutId,
        provider: { in: ["bachs", "bachs-review"] },
      },
      select: { amount: true, provider: true },
    });
    const status = recorded
      ? recorded.provider === "bachs-review" ? "review" : Number(recorded.amount) === 0 ? "complimentary" : "confirmed"
      : order?.checkoutId ? await reconcileCheckout(order, await getBachsCheckout(order.checkoutId)) : "pending";
    if (status === "mismatch") {
      res.status(409).json({ message: "Bachs returned a different amount or currency for this checkout" });
      return;
    }
    res.json({ status });
  } catch (error) {
    console.error("Bachs payment status check failed", error instanceof Error ? error.name : "Unknown error");
    res.status(502).json({ message: "Could not check Bachs payment status. Please try again." });
  }
}

export async function downloadSubscriptionInvoice(req: Request, res: Response) {
  if (!req.user?.businessId || !req.user.locationId || !(req.user.isOwner || req.locationAdmin)) {
    res.status(403).json({ message: "Only hotel admins can download subscription invoices" });
    return;
  }
  const payment = await db.subscriptionPayment.findFirst({
    where: {
      id: String(req.params.id), businessId: req.user.businessId,
      locationId: req.user.locationId, status: "SUCCESS", currency: { in: ["NGN", "USD"] },
    },
    include: { location: true, subscription: { include: { plan: true } } },
  });
  if (!payment) {
    res.status(404).json({ message: "Invoice not found for this hotel" });
    return;
  }
  const dates = new Intl.DateTimeFormat("en-NG", {
    dateStyle: "medium", timeZone: payment.location?.timezone ?? "UTC",
  });
  const reference = `HK-${payment.id}`;
  const invoice = subscriptionInvoice([
    "Subscription invoice",
    `Invoice number: ${reference}`,
    `Hotel: ${payment.location?.name || "Hotel location"}`,
    `Plan: ${payment.subscription.plan.name} (annual)`,
    `Term starts: ${dates.format(payment.subscription.startDate)}`,
    ...(payment.subscription.endDate ? [`Term ends: ${dates.format(payment.subscription.endDate)}`] : []),
    `Paid on: ${dates.format(payment.paidAt)}`,
    `Amount paid: ${payment.currency} ${Number(payment.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
  ]);
  res.type("application/pdf").attachment(`${reference}.pdf`).set("Cache-Control", "private, no-store").send(invoice);
}
