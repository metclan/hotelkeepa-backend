import { escapeHtml } from "./email.service.js";
import { printLogoUrl } from "./print-settings.js";

type Field = readonly [label: string, value: string | number | null | undefined];
type InvoiceCell = string | number | { label: string; detail: string };
type Invoice = {
  title: string;
  number: string;
  hotel: { name: string | null; address: string; phone?: string | null; logo?: string | null };
  details: Field[][];
  columns: string[];
  lines: InvoiceCell[][];
  total: string;
  totals: Field[];
  notice?: string;
  footer?: string;
};

const styles = `
  * { box-sizing: border-box; }
  body { margin: 0 auto; background: #fff; color: #111; overflow-wrap: anywhere; }
  body.sans { font-family: Arial, Helvetica, sans-serif; }
  body.monospace { font-family: "Courier New", monospace; }
  .brand img { display: block; object-fit: contain; max-inline-size: 100%; }
  h1, h2, p, dl { margin: 0; }
  dl > div { display: flex; justify-content: space-between; gap: 8px; }
  dd { margin: 0; text-align: right; }
  table { width: 100%; border-collapse: collapse; }
  thead { display: table-header-group; }
  tr, dl > div, .totals, .brand { break-inside: avoid; }
  th, td { vertical-align: top; text-align: right; font-variant-numeric: tabular-nums; }
  th:first-child, td:first-child { text-align: left; }
  td small { display: block; font-size: .9em; font-weight: 400; }
  .notice { font-weight: 700; }
  .print-button { border: 0; border-radius: 4px; background: #1f2937; color: #fff; cursor: pointer; font: 600 14px Arial, sans-serif; padding: 9px 14px; }
  @media print { .print-button { display: none; } }
`;

const posStyles = `
  @page { size: auto; margin: 0; }
  body { width: 80mm; font-size: 12px; line-height: 1.35; font-weight: 600; }
  main { padding: 4mm; }
  .heading { text-align: center; }
  .brand img { max-width: 38mm; max-height: 18mm; margin: 0 auto 6px; }
  h1 { margin-top: 6px; font-size: 15px; }
  h2 { font-size: 16px; }
  .details, .lines, .totals, footer { border-top: 1px dashed #111; padding-top: 7px; margin-top: 7px; }
  .details dl + dl { margin-top: 4px; }
  dl > div { padding: 2px 0; }
  th, td { padding: 3px 2px; }
  th:not(:first-child), td:not(:first-child) { white-space: nowrap; }
  th { border-bottom: 1px solid #111; }
  .total { font-size: 14px; font-weight: 800; }
  .notice, footer { text-align: center; margin-top: 8px; }
  .print-button { margin-top: 10px; }
`;

const a4Styles = `
  @page { size: A4; margin: 14mm; }
  body { max-width: 210mm; padding: 14mm; font-size: 11pt; line-height: 1.5; color: #172033; }
  .heading { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding-bottom: 16px; border-bottom: 2px solid #263c56; break-after: avoid; }
  .brand img { max-width: 45mm; max-height: 23mm; margin-bottom: 8px; }
  .brand p { color: #475569; }
  h2 { font-size: 15pt; }
  h1 { font-size: 21pt; line-height: 1.15; margin-bottom: 5px; }
  .reference { text-align: right; }
  .details { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 24px; margin: 16px 0; }
  .details dl { border-bottom: 1px solid #ced6df; padding-bottom: 6px; }
  .details dt { color: #475569; }
  .lines { margin-top: 16px; }
  th, td { padding: 8px 6px; border-bottom: 1px solid #ced6df; }
  th { background: #edf2f7; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  .totals { width: min(100%, 84mm); margin: 16px 0 0 auto; }
  .totals dl > div { padding: 3px 0; }
  .totals .total { font-weight: 800; font-size: 14pt; border-bottom: 2px solid #263c56; margin-bottom: 5px; }
  .notice, footer { margin-top: 18px; padding-top: 7px; border-top: 1px solid #ced6df; }
  .print-button { margin-top: 18px; }
  @media print { body { padding: 0; } }
`;

function renderFields(fields: Field[]) {
  return fields.filter(([, value]) => value != null && value !== "").map(([label, value]) =>
    `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(String(value))}</dd></div>`).join("");
}

function renderCell(cell: InvoiceCell) {
  const content = typeof cell === "object"
    ? `${escapeHtml(cell.label)}<small>${escapeHtml(cell.detail)}</small>`
    : escapeHtml(String(cell));
  return `<td>${content}</td>`;
}

export function renderPrintInvoice(invoice: Invoice, settings: { format: "a4" | "pos"; font: "sans" | "monospace" }) {
  const pos = settings.format === "pos";
  const logo = printLogoUrl(invoice.hotel.logo);
  const details = invoice.details.map(renderFields).filter(Boolean).map((group) => `<dl>${group}</dl>`).join("");
  const table = invoice.columns.length ? `<div class="lines"><table>
    <thead><tr>${invoice.columns.map((column) => `<th scope="col">${escapeHtml(column)}</th>`).join("")}</tr></thead>
    <tbody>${invoice.lines.map((line) => `<tr>${line.map(renderCell).join("")}</tr>`).join("")}</tbody>
  </table></div>` : "";

  const receiptHtml = `<!doctype html>
<html lang="en">
<head><meta charset="UTF-8"><title>${escapeHtml(invoice.title)} · ${escapeHtml(invoice.number)}</title>
<style>${styles}${pos ? posStyles : a4Styles}</style></head>
<body class="${settings.font === "monospace" ? "monospace" : "sans"}">
  <main>
    <header class="heading">
      <div class="brand">
        ${logo ? `<img src="${escapeHtml(logo)}" alt="Hotel logo">` : ""}
        <h2>${escapeHtml(invoice.hotel.name ?? "")}</h2>
        ${invoice.hotel.address ? `<p>${escapeHtml(invoice.hotel.address)}</p>` : ""}
        ${invoice.hotel.phone ? `<p>${escapeHtml(invoice.hotel.phone)}</p>` : ""}
      </div>
      <div class="reference"><h1>${escapeHtml(invoice.title)}</h1><p>${escapeHtml(invoice.number)}</p></div>
    </header>
    ${details ? `<section class="details" aria-label="Details">${details}</section>` : ""}
    ${table}
    <section class="totals" aria-label="Totals"><dl>
      <div class="total"><dt>Total</dt><dd>${escapeHtml(invoice.total)}</dd></div>
      ${renderFields(invoice.totals)}
    </dl></section>
    ${invoice.notice ? `<p class="notice">${escapeHtml(invoice.notice)}</p>` : ""}
    ${invoice.footer ? `<footer>${escapeHtml(invoice.footer)}</footer>` : ""}
    <button class="print-button" type="button" onclick="window.print()">Print</button>
  </main>
</body></html>`;
  return { receiptHtml, printerType: pos ? "pos80mm" : "a4" };
}
