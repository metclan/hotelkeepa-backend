import { test } from "node:test";
import assert from "node:assert/strict";
import { renderPrintInvoice } from "../src/lib/print-invoice.js";

test("booking and sales printouts render on A4 or 80 mm with either typeface", () => {
  for (const title of ["Booking invoice", "Sales invoice"]) {
    for (const format of ["a4", "pos"] as const) {
      for (const font of ["monospace", "sans"] as const) {
        const { receiptHtml, printerType } = renderPrintInvoice({
          title, number: "INV-101",
          hotel: { name: "Lake & Garden", address: "1 Main Road", logo: "https://assets.example.test/logo.png?width=200&height=80" },
          details: [[['Date', 'Dec 4, 2026']]],
          columns: ["Description", "Amount"], lines: [["<script>unsafe</script>", "₦1,200.00"]],
          total: "₦1,200.00", totals: [["Balance due", "₦0.00"]], footer: "Thank you",
        }, { format, font });
        assert.equal(printerType, format === "pos" ? "pos80mm" : "a4");
        assert.match(receiptHtml, format === "pos" ? /width: 80mm/ : /@page \{ size: A4/);
        assert.ok(receiptHtml.includes(`<body class="${font}">`));
        assert.ok(receiptHtml.includes(title));
        assert.match(receiptHtml, /Lake &amp; Garden/);
        assert.match(receiptHtml, /logo\.png\?width=200&amp;height=80/);
        assert.match(receiptHtml, /&lt;script&gt;unsafe&lt;\/script&gt;/);
        assert.doesNotMatch(receiptHtml, /<script>/);
      }
    }
  }
});

test("hidden sections leave no labels or empty tables and held order notices stay visible", () => {
  const { receiptHtml } = renderPrintInvoice({
    title: "Held receipt", number: "HELD-101",
    hotel: { name: "Lake Hotel", address: "", logo: "javascript:alert(1)" },
    details: [[['Customer', null], ['Table', null]]],
    columns: [], lines: [["Private item", 1]],
    total: "₦1,200.00", totals: [], notice: "HELD ORDER · NOT PAID",
  }, { format: "pos", font: "sans" });
  assert.doesNotMatch(receiptHtml, /<img|<table|<footer|Customer|Private item/);
  assert.match(receiptHtml, /HELD ORDER · NOT PAID/);
  assert.match(receiptHtml, /₦1,200\.00/);
});
