import { db } from "./firebase-config.js";
import {
  collection, getDocs, query, Timestamp, where
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

let reportsActive = false;
let loading = false;
let filteredOrders = [];

function startOfDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date, days) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function getPeriods(range) {
  const today = startOfDay(new Date());
  const end = addDays(today, 1);
  if (range === "7days") {
    const start = addDays(today, -6);
    return { start, end, compareStart: addDays(start, -7), compareEnd: start, label: "Last 7 Days" };
  }
  if (range === "month") {
    const start = new Date(today.getFullYear(), today.getMonth(), 1);
    const compareStart = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    return { start, end, compareStart, compareEnd: start, label: "This Month" };
  }
  const start = today;
  const compareStart = addDays(today, -7);
  return { start, end, compareStart, compareEnd: addDays(compareStart, 1), label: "Today" };
}

function toDate(value) {
  return value?.toDate ? value.toDate() : null;
}

function inRange(date, start, end) {
  return date && date >= start && date < end;
}

function summarize(orders) {
  const summary = {
    revenue: 0, count: 0,
    cash: { revenue: 0, count: 0 },
    upi: { revenue: 0, count: 0 },
    bestsellers: new Map()
  };
  orders.forEach(order => {
    const total = Number(order.total) || 0;
    summary.revenue += total;
    summary.count += 1;
    const mode = String(order.paymentMode || "").toLowerCase();
    if (typeof order.cashAmount === "number" && typeof order.upiAmount === "number") {
      if (order.cashAmount > 0) {
        summary.cash.revenue += order.cashAmount;
        summary.cash.count += 1;
      }
      if (order.upiAmount > 0) {
        summary.upi.revenue += order.upiAmount;
        summary.upi.count += 1;
      }
    } else if (mode === "cash") {
      summary.cash.revenue += total;
      summary.cash.count += 1;
    } else if (mode === "upi") {
      summary.upi.revenue += total;
      summary.upi.count += 1;
    }
    (order.items || []).forEach(item => {
      const name = item.name || "Menu item";
      const qty = Number(item.qty) || 0;
      const revenue = (Number(item.price) || 0) * qty;
      const current = summary.bestsellers.get(name) || { name, qty: 0, revenue: 0 };
      current.qty += qty;
      current.revenue += revenue;
      summary.bestsellers.set(name, current);
    });
  });
  return summary;
}

function formatCurrency(value) {
  return `₹${Math.round(value * 100) / 100}`;
}

function percentChange(current, previous, comparisonLabel) {
  if (previous === 0) return current === 0 ? `0% vs. ${comparisonLabel}` : `New sales vs. ${comparisonLabel}`;
  const change = ((current - previous) / previous) * 100;
  const direction = change > 0 ? "up" : change < 0 ? "down" : "unchanged";
  return `${Math.abs(change).toFixed(1)}% ${direction} vs. ${comparisonLabel}`;
}

function renderReports(current, previous, label, comparisonLabel) {
  const comparison = percentChange(current.revenue, previous.revenue, comparisonLabel);
  const revenueLabel = label === "Today" ? "Today's" : label;
  document.getElementById("reportCards").innerHTML = `
    <article class="report-card">
      <span>${revenueLabel} Revenue</span>
      <strong>${formatCurrency(current.revenue)}</strong>
      <small>${comparison}</small>
    </article>
    <article class="report-card">
      <span>Cash</span>
      <strong>${formatCurrency(current.cash.revenue)}</strong>
      <small>${current.cash.count} settled bill${current.cash.count !== 1 ? "s" : ""}</small>
    </article>
    <article class="report-card">
      <span>UPI</span>
      <strong>${formatCurrency(current.upi.revenue)}</strong>
      <small>${current.upi.count} settled bill${current.upi.count !== 1 ? "s" : ""}</small>
    </article>
    <article class="report-card">
      <span>Total Settled Bills</span>
      <strong>${current.count}</strong>
      <small>${label}</small>
    </article>`;
  const rows = [...current.bestsellers.values()].sort((a, b) => b.qty - a.qty || b.revenue - a.revenue).slice(0, 5);
  document.getElementById("bestsellersBody").innerHTML = rows.length
    ? rows.map(item => `<tr><td>${escapeHtml(item.name)}</td><td>${item.qty}</td><td>${formatCurrency(item.revenue)}</td></tr>`).join("")
    : `<tr><td colspan="3" class="empty-state">No settled item sales for this range.</td></tr>`;
}

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function localDateStamp(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function exportCsv() {
  const message = document.getElementById("reportsMessage");
  if (!filteredOrders.length) {
    message.textContent = "No settled orders in the selected date range to export.";
    return;
  }

  const headers = [
    "Date", "Invoice ID", "Table", "Customer Name", "Phone", "Subtotal", "GST Rate %",
    "CGST", "SGST", "Grand Total", "Payment Mode", "Cash Amount", "UPI Amount"
  ];
  const rows = filteredOrders.map(order => {
    const settledAt = toDate(order.settledAt);
    const invoiceId = order.id || order.invoiceId
      || `table-${order.tableNumber}-${settledAt?.getTime() || ""}`;
    return [
      settledAt?.toLocaleString() || "",
      invoiceId,
      order.tableNumber ?? "",
      order.customerName || "",
      order.customerPhone || "",
      Number(order.subtotal ?? order.total) || 0,
      Number(order.gstRate) || 0,
      Number(order.cgst) || 0,
      Number(order.sgst) || 0,
      Number(order.total) || 0,
      order.paymentMode || "",
      Number(order.cashAmount) || 0,
      Number(order.upiAmount) || 0
    ];
  });
  const csv = `\uFEFF${[headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n")}`;
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const range = document.getElementById("reportRange").value;
  link.href = objectUrl;
  link.download = `rai-solutions-sales-${range}-${localDateStamp(new Date())}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  message.textContent = `Exported ${filteredOrders.length} settled bill${filteredOrders.length === 1 ? "" : "s"}.`;
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

async function loadReports() {
  if (!reportsActive || loading) return;
  loading = true;
  const message = document.getElementById("reportsMessage");
  const refreshButton = document.getElementById("refreshReportsBtn");
  const exportButton = document.getElementById("exportReportsCsvBtn");
  const rangeSelect = document.getElementById("reportRange");
  refreshButton.disabled = true;
  exportButton.disabled = true;
  rangeSelect.disabled = true;
  filteredOrders = [];
  message.textContent = "Loading report…";
  const { start, end, compareStart, compareEnd, label } = getPeriods(
    rangeSelect.value
  );
  const queryStart = compareStart < start ? compareStart : start;
  try {
    const ordersQuery = query(
      collection(db, "orders_history"),
      where("settledAt", ">=", Timestamp.fromDate(queryStart)),
      where("settledAt", "<", Timestamp.fromDate(end))
    );
    const snapshot = await getDocs(ordersQuery);
    const orders = snapshot.docs.map(orderDoc => ({ ...orderDoc.data(), id: orderDoc.id }));
    const currentOrders = orders.filter(order => inRange(toDate(order.settledAt), start, end));
    const previousOrders = orders.filter(order => inRange(toDate(order.settledAt), compareStart, compareEnd));
    filteredOrders = currentOrders;
    renderReports(
      summarize(currentOrders), summarize(previousOrders), label,
      label === "Today" ? "same day last week" : "previous period"
    );
    message.textContent = `${currentOrders.length} settled bill${currentOrders.length !== 1 ? "s" : ""} loaded.`;
  } catch (error) {
    console.error("Could not load sales reports.", error);
    message.textContent = `Could not load reports: ${error.message}`;
  } finally {
    loading = false;
    refreshButton.disabled = false;
    exportButton.disabled = false;
    rangeSelect.disabled = false;
  }
}

document.addEventListener("dashboard:view", event => {
  if (reportsActive && event.detail === "reportsView") loadReports();
});
document.getElementById("refreshReportsBtn").addEventListener("click", loadReports);
document.getElementById("reportRange").addEventListener("change", loadReports);
document.getElementById("exportReportsCsvBtn").addEventListener("click", exportCsv);

export function startReports() {
  reportsActive = true;
}

export function stopReports() {
  reportsActive = false;
}
