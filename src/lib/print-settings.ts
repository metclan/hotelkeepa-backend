import { z } from "zod";

const invoiceSettings = {
  format: z.enum(["a4", "pos"]).default("pos"),
  font: z.enum(["monospace", "sans"]).default("monospace"),
  showLogo: z.boolean().default(false),
  showAddress: z.boolean().default(true),
  showPhone: z.boolean().default(true),
  showStaff: z.boolean().default(true),
  showPaymentDetails: z.boolean().default(true),
  showFooter: z.boolean().default(true),
};

export const bookingPrintSchema = z.strictObject({
  ...invoiceSettings,
  showGuest: z.boolean().default(true),
  showGuestPhone: z.boolean().default(true),
  showStay: z.boolean().default(true),
  showRooms: z.boolean().default(true),
});

export const salesPrintSchema = z.strictObject({
  ...invoiceSettings,
  showCustomer: z.boolean().default(true),
  showDepartment: z.boolean().default(true),
  showTable: z.boolean().default(true),
  showItems: z.boolean().default(true),
});

export const reportPrintSchema = z.strictObject({
  showLogo: z.boolean().default(false),
  showAddress: z.boolean().default(false),
});

export function readPrintSettings<T>(schema: z.ZodType<T>, stored: unknown): T {
  const result = schema.safeParse(stored ?? {});
  return result.success ? result.data : schema.parse({});
}

export function printLogoUrl(logo: string | null | undefined) {
  if (!logo) return null;
  try {
    const url = new URL(logo);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}
