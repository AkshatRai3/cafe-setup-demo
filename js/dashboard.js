import { auth, db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import { subscribeMenu } from "./menu-manager.js";
import {
  arrayUnion, collection, doc, getDoc, setDoc, addDoc, onSnapshot, serverTimestamp,
  increment, runTransaction, writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  decrementStockInOfflineBatch, decrementStockInTransaction
} from "./stock-utils.js";
import { deductRecipeStock } from "./inventory.js";

const TOTAL_TABLES = 12;
let tablesState = {};
let selectedTable = null;
let soundOn = true;
let initialLoad = true;
let tablesLoaded = false;
let stopTableListener = null;
let stopMenuSubscription = null;
let lastSettledBill = null;
let settlementInProgress = false;
let dashboardToastTimer = null;
let menuItems = MENU_ITEMS.map(item => ({ ...item, available: true }));

const GST_SETTINGS_KEY = "cafeTaxSettings";
const defaultTaxSettings = {
  cafeName: "",
  cafeAddress: "",
  gstin: "",
  gstRate: 0,
  priceMode: "exclusive"
};
function loadTaxSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(GST_SETTINGS_KEY) || "{}");
    const gstRate = Number(saved.gstRate);
    return {
      cafeName: typeof saved.cafeName === "string" ? saved.cafeName : defaultTaxSettings.cafeName,
      cafeAddress: typeof saved.cafeAddress === "string" ? saved.cafeAddress : defaultTaxSettings.cafeAddress,
      gstin: typeof saved.gstin === "string" ? saved.gstin : defaultTaxSettings.gstin,
      gstRate: [0, 5, 18].includes(gstRate) ? gstRate : defaultTaxSettings.gstRate,
      priceMode: saved.priceMode === "inclusive" ? "inclusive" : "exclusive"
    };
  } catch (error) {
    console.warn("Could not load the saved GST settings.", error);
    return { ...defaultTaxSettings };
  }
}
const taxSettings = loadTaxSettings();
const reviewUrlInput = document.getElementById("googleReviewUrl");
document.getElementById("cafeName").value = taxSettings.cafeName;
document.getElementById("cafeAddress").value = taxSettings.cafeAddress;
document.getElementById("cafeGstin").value = taxSettings.gstin;
document.getElementById("gstRate").value = String(taxSettings.gstRate);
document.querySelector(`input[name="taxPriceMode"][value="${taxSettings.priceMode}"]`).checked = true;
try {
  reviewUrlInput.value = localStorage.getItem("cafeGoogleReviewUrl") || "";
} catch (error) {
  console.warn("Could not load the saved Google Review URL.", error);
}
reviewUrlInput.addEventListener("input", () => {
  try {
    localStorage.setItem("cafeGoogleReviewUrl", reviewUrlInput.value.trim());
  } catch (error) {
    console.error("Could not save the Google Review URL.", error);
    showDashboardToast("Could not save the review URL in this browser.");
  }
});

function showDashboardToast(message) {
  const toast = document.getElementById("dashboardToast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(dashboardToastTimer);
  dashboardToastTimer = setTimeout(() => toast.classList.add("hidden"), 3500);
}

function saveTaxSettings() {
  taxSettings.cafeName = document.getElementById("cafeName").value.trim();
  taxSettings.cafeAddress = document.getElementById("cafeAddress").value.trim();
  taxSettings.gstin = document.getElementById("cafeGstin").value.trim();
  taxSettings.gstRate = Number(document.getElementById("gstRate").value);
  taxSettings.priceMode = document.querySelector("input[name='taxPriceMode']:checked").value;
  try {
    localStorage.setItem(GST_SETTINGS_KEY, JSON.stringify(taxSettings));
  } catch (error) {
    console.error("Could not save GST settings.", error);
    showDashboardToast("Could not save GST settings in this browser.");
  }
  refreshTaxViews();
}

["cafeName", "cafeAddress", "cafeGstin", "gstRate"].forEach(id => {
  document.getElementById(id).addEventListener(id === "gstRate" ? "change" : "input", saveTaxSettings);
});
document.querySelectorAll("input[name='taxPriceMode']").forEach(input => {
  input.addEventListener("change", saveTaxSettings);
});

function updateNetworkStatus() {
  const status = document.getElementById("networkStatus");
  if (!status) return;
  const online = navigator.onLine;
  status.textContent = online ? "Online" : "Offline · queued locally";
  status.classList.toggle("offline", !online);
  status.setAttribute("aria-label", online ? "Online" : "Offline; writes will sync when connected");
}
window.addEventListener("online", updateNetworkStatus);
window.addEventListener("offline", updateNetworkStatus);
updateNetworkStatus();

async function sendBillWhatsApp(details) {
  try {
    const user = auth.currentUser;
    if (!user) throw new Error("Dashboard sign-in is required to send WhatsApp messages.");
    const idToken = await user.getIdToken();
    const response = await fetch("/api/send-whatsapp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify(details)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.ok) throw new Error(result.error || `HTTP ${response.status}`);
    showDashboardToast(result.simulated
      ? "Simulated send (add API keys in Vercel)."
      : "Bill & Google Review sent on WhatsApp!");
  } catch (error) {
    console.error("WhatsApp bill send failed.", error);
    showDashboardToast("Bill settled, but the WhatsApp send failed.");
  }
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function createOrderItemId() {
  return globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function kitchenItemStatus(item) {
  return ["pending", "preparing", "ready"].includes(item.status) ? item.status : "pending";
}

function orderItemIdentity(item) {
  return item.orderItemId
    ? `id:${item.orderItemId}`
    : `legacy:${JSON.stringify([
      item.id || "", item.name || "", item.addedBy || "",
      Number(item.price) || 0, item.orderedAt || null
    ])}`;
}

function getOrderItemKeys(data) {
  const occurrences = new Map();
  return new Set((data?.items || []).map(item => {
    const identity = orderItemIdentity(item);
    const occurrence = occurrences.get(identity) || 0;
    occurrences.set(identity, occurrence + 1);
    return `${identity}:${occurrence}`;
  }));
}

function hasNewPendingItems(previousData, nextData) {
  const previousKeys = getOrderItemKeys(previousData);
  const occurrences = new Map();
  for (const item of nextData.items || []) {
    const identity = orderItemIdentity(item);
    const occurrence = occurrences.get(identity) || 0;
    occurrences.set(identity, occurrence + 1);
    if (kitchenItemStatus(item) === "pending" && !previousKeys.has(`${identity}:${occurrence}`)) return true;
  }
  return false;
}

function printSlip(kind, data) {
  const timestamp = data.settledAt?.toDate
    ? data.settledAt.toDate().toLocaleString()
    : data.settledAt
      ? new Date(data.settledAt).toLocaleString()
      : new Date().toLocaleString();
  const taxAmounts = getOrderTaxAmounts(data);
  const cafeName = taxSettings.cafeName || "Brew & Bite Cafe";
  const invoiceId = data.invoiceId || data.id || Date.now().toString();
  const lines = (data.items || []).map(item => `
    <div class="print-item">
      <span>${escapeHtml(item.name)} × ${item.qty}</span>
      ${kind === "bill" ? `<strong>₹${formatAmount(Number(item.price) * Number(item.qty))}</strong>` : ""}
    </div>`).join("");
  const mergedFrom = (data.mergedFrom || []).map(tableNumber => `Table ${tableNumber}`).join(", ");
  const paymentDetails = data.paymentMode === "Split"
    ? `<p>Payment: Split</p><p>Cash: ₹${Number(data.cashAmount) || 0}</p><p>UPI: ₹${Number(data.upiAmount) || 0}</p>`
    : data.paymentMode
      ? `<p>Payment: ${escapeHtml(data.paymentMode)} — PAID</p>`
      : "<p>Payment: UNPAID — Awaiting settlement</p>";
  const invoiceTotals = kind === "bill" ? `
    <div class="print-divider"></div>
    <div class="print-item"><span>${taxAmounts.inclusive ? "Taxable Subtotal" : "Subtotal"}</span><strong>₹${formatAmount(taxAmounts.subtotal)}</strong></div>
    ${taxAmounts.gstRate > 0 ? `
      <div class="print-item"><span>CGST (${taxAmounts.gstRate / 2}%)</span><strong>₹${formatAmount(taxAmounts.cgst)}</strong></div>
      <div class="print-item"><span>SGST (${taxAmounts.gstRate / 2}%)</span><strong>₹${formatAmount(taxAmounts.sgst)}</strong></div>
      <div class="print-item"><span>GST Total</span><strong>₹${formatAmount(taxAmounts.taxTotal)}</strong></div>
      ${taxAmounts.inclusive ? "<p>GST included in menu prices</p>" : ""}` : ""}
    <div class="print-divider"></div>
    <div class="print-item print-total"><strong>Grand Total</strong><strong>₹${formatAmount(taxAmounts.grandTotal)}</strong></div>
    ${paymentDetails}` : "";
  document.getElementById("printSlip").innerHTML = `
    <article class="thermal-slip">
      <h1>${escapeHtml(cafeName)}</h1>
      ${taxSettings.cafeAddress ? `<p class="invoice-address">${escapeHtml(taxSettings.cafeAddress)}</p>` : ""}
      ${kind === "bill" && taxAmounts.gstRate > 0 && taxSettings.gstin
        ? `<p>GSTIN: ${escapeHtml(taxSettings.gstin)}</p>` : ""}
      <p>${kind === "kot" ? "KITCHEN ORDER TICKET" : taxAmounts.gstRate > 0 ? "TAX INVOICE" : "CUSTOMER BILL"}</p>
      <div class="print-divider"></div>
      <p>Table: ${selectedTable}</p>
      <p>${escapeHtml(timestamp)}</p>
      ${kind === "bill" ? `<p>Invoice #: ${escapeHtml(String(invoiceId).slice(0, 10).toUpperCase())}</p>` : ""}
      ${kind === "bill" && mergedFrom ? `<p>Merged from: ${escapeHtml(mergedFrom)}</p>` : ""}
      <div class="print-divider"></div>
      ${lines || "<p>No items</p>"}
      ${invoiceTotals}
      <div class="print-divider"></div>
      <p>Thank you!</p>
    </article>`;
  window.print();
}

function playChime() {
  if (!soundOn) return;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const osc = ctx.createOscillator();
  osc.frequency.setValueAtTime(660, ctx.currentTime);
  osc.connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.15);
}

// Tab switching
document.querySelectorAll(".dash-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelector(".dash-tab.active").classList.remove("active");
    tab.classList.add("active");
    document.querySelectorAll(".dash-view").forEach(v => v.classList.add("hidden"));
    document.getElementById(tab.dataset.view).classList.remove("hidden");
    document.dispatchEvent(new CustomEvent("dashboard:view", { detail: tab.dataset.view }));
  });
});

document.getElementById("muteToggleBtn").addEventListener("click", (e) => {
  soundOn = !soundOn;
  e.target.textContent = `Sound: ${soundOn ? "ON" : "OFF"}`;
});

function renderTables(pulsedId = null) {
  const grid = document.getElementById("tablesGrid");
  let html = "";
  for (let i = 1; i <= TOTAL_TABLES; i++) {
    const id = `table_${i}`;
    const data = tablesState[id] || { status: "free", total: 0, items: [] };
    const amounts = calculateTaxAmounts(data.items || []);
    const isOcc = data.status === "occupied";
    html += `
      <div class="table-card ${isOcc ? "occupied" : ""} ${selectedTable === i ? "selected" : ""} ${pulsedId === id ? "pulse" : ""}"
           onclick="selectTable(${i})">
        <h3>Table ${i}</h3>
        <span class="status-label">${isOcc ? "Occupied" : "Free"}</span>
        <div class="table-amount">₹${formatAmount(amounts.grandTotal)}</div>
      </div>`;
  }
  grid.innerHTML = html;
  renderOrderQueue();
}

function timestampMillis(timestamp) {
  if (timestamp?.toMillis) return timestamp.toMillis();
  if (timestamp?.toDate) return timestamp.toDate().getTime();
  const parsed = timestamp ? new Date(timestamp).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function earliestOrderTimestamp(firstTable, secondTable) {
  const firstTimestamp = firstTable.orderStartedAt || firstTable.updatedAt;
  const secondTimestamp = secondTable.orderStartedAt || secondTable.updatedAt;
  const firstMillis = timestampMillis(firstTimestamp);
  const secondMillis = timestampMillis(secondTimestamp);
  if (firstMillis === null) return secondMillis === null ? serverTimestamp() : secondTimestamp;
  if (secondMillis === null || firstMillis <= secondMillis) return firstTimestamp;
  return secondTimestamp;
}

function renderOrderQueue() {
  const activeOrders = Object.entries(tablesState)
    .filter(([, data]) => data.status === "occupied" && data.items?.length)
    .map(([id, data]) => ({
      number: Number(id.replace("table_", "")),
      data,
      placedAt: timestampMillis(data.orderStartedAt) ?? timestampMillis(data.updatedAt) ?? 0
    }))
    .sort((a, b) => a.placedAt - b.placedAt || a.number - b.number);
  const list = document.getElementById("orderQueueList");
  document.getElementById("orderQueueCount").textContent =
    `${activeOrders.length} ${activeOrders.length === 1 ? "order" : "orders"}`;
  list.innerHTML = activeOrders.map(({ number, data, placedAt }, index) => {
    const items = data.items.map(item => `${item.name} × ${item.qty}`).join(", ");
    const time = placedAt ? new Date(placedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "Time unavailable";
    const grandTotal = calculateTaxAmounts(data.items).grandTotal;
    return `
      <li>
        <button class="queue-item" type="button" onclick="selectTable(${number})" aria-label="Select Table ${number}, queue position ${index + 1}">
          <span class="queue-position">${index + 1}</span>
          <span class="queue-order-details">
            <strong>Table ${number}</strong>
            <small>${escapeHtml(items)}</small>
          </span>
          <span class="queue-order-meta">
            <strong>₹${formatAmount(grandTotal)}</strong>
            <small>${escapeHtml(time)}</small>
          </span>
        </button>
      </li>`;
  }).join("");
}

window.selectTable = (num) => {
  selectedTable = num;
  renderTables();
  renderOrderPanel();
};

function renderOrderPanel() {
  const panel = document.getElementById("orderPanel");
  if (!selectedTable) return;
  const data = tablesState[`table_${selectedTable}`] || { items: [], total: 0, customerName: "", customerPhone: "" };
  const billAmounts = calculateTaxAmounts(data.items || []);
  const availableMenu = menuItems.filter(item =>
    item.available !== false && !(typeof item.stockCount === "number" && item.stockCount <= 0)
  );
  const menuOptions = availableMenu.map(item =>
    `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} (₹${item.price})</option>`
  ).join("");
  const occupiedTables = Object.entries(tablesState)
    .filter(([tableId, table]) => table.status === "occupied" && Number(tableId.replace("table_", "")) !== selectedTable)
    .map(([tableId, table]) => ({
      number: Number(tableId.replace("table_", "")),
      total: calculateTaxAmounts(table.items || []).grandTotal
    }))
    .sort((a, b) => a.number - b.number);
  const hasItems = Boolean(data.items?.length);
  const printableLastBill = !hasItems && lastSettledBill?.tableNumber === selectedTable;
  const mergedFrom = (data.mergedFrom || []).map(tableNumber => `Table ${tableNumber}`).join(", ");

  panel.innerHTML = `
    <div class="panel-header">
      <h2>Table ${selectedTable}</h2>
      <span class="status-label">${escapeHtml(data.customerName || "Walk-in")}</span>
    </div>
    ${mergedFrom ? `<p class="merge-note">Merged from ${escapeHtml(mergedFrom)}</p>` : ""}
    <div class="panel-items">
      ${data.items && data.items.length
        ? data.items.map((i, idx) => `
          <div class="panel-item">
            <span>${escapeHtml(i.name)} × ${i.qty} <span class="source-tag">${escapeHtml(i.addedBy || "")}</span>
              <span class="kitchen-status status-${kitchenItemStatus(i)}">${
                kitchenItemStatus(i) === "ready" ? "Ready ✓" : kitchenItemStatus(i) === "preparing" ? "Preparing" : "Pending"
              }</span>
            </span>
            <span>
              <strong>₹${i.price * i.qty}</strong>
              <button class="btn btn-outline btn-sm" onclick="removeItem(${idx})">&times;</button>
            </span>
          </div>`).join("")
        : `<p class="empty-state">No items yet.</p>`}
    </div>
    <div class="manual-add">
      <select id="manualItemSelect" ${!availableMenu.length ? "disabled" : ""}>${menuOptions}</select>
      <button class="btn btn-primary btn-sm" ${!availableMenu.length ? "disabled" : ""} onclick="addManualItem()">+ Add</button>
    </div>
    <div class="tax-breakdown">${taxBreakdownMarkup(billAmounts)}</div>
    <div class="panel-total"><span>Grand Total</span><span>₹${formatAmount(billAmounts.grandTotal)}</span></div>
    <button class="btn btn-success" style="width:100%" ${!data.items?.length ? "disabled" : ""} onclick="openSettleModal()">
      Settle & Clear Table
    </button>
    ${data.status === "occupied" ? `
      <div class="merge-controls">
        <select id="mergeSourceSelect" ${!occupiedTables.length ? "disabled" : ""}>
          ${occupiedTables.length
            ? `<option value="">Select occupied table</option>${occupiedTables.map(table =>
              `<option value="${table.number}">Table ${table.number} (₹${formatAmount(table.total)})</option>`
            ).join("")}`
            : `<option value="">No other occupied tables</option>`}
        </select>
        <button class="btn btn-outline btn-sm" ${!occupiedTables.length ? "disabled" : ""} onclick="mergeSelectedTable()">Merge Here</button>
      </div>` : ""}`;
  panel.insertAdjacentHTML("beforeend", `
    <div class="print-actions">
      <button class="btn btn-outline" ${!hasItems ? "disabled" : ""} onclick="printTableKOT()">Print KOT</button>
      <button class="btn btn-outline" ${!hasItems && !printableLastBill ? "disabled" : ""}
        onclick="printTableBill()">${printableLastBill ? "Print Last Bill" : "Print Bill"}</button>
    </div>`);
}

window.addManualItem = async () => {
  const tableNumber = selectedTable;
  if (!tableNumber) return;
  const select = document.getElementById("manualItemSelect");
  const id = select.value;
  const menuItem = menuItems.find(m => m.id === id) || MENU_ITEMS.find(m => m.id === id);
  if (!menuItem || menuItem.available === false
    || (typeof menuItem.stockCount === "number" && menuItem.stockCount <= 0)) return;
  const ref = doc(db, "tables", `table_${tableNumber}`);
  const orderLine = {
    id, name: menuItem.name, price: menuItem.price, qty: 1, addedBy: "manager",
    recipe: Array.isArray(menuItem.recipe) ? menuItem.recipe : [],
    station: menuItem.station || "Kitchen", status: "pending", orderedAt: Date.now(),
    orderItemId: createOrderItemId()
  };
  const appendOfflineOrder = async () => {
    if (!tablesLoaded) throw new Error("Wait for the table list to load before ordering offline.");
    const data = tablesState[`table_${tableNumber}`] || { status: "free" };
    const batch = writeBatch(db);
    decrementStockInOfflineBatch(batch, [orderLine], menuItems);
    batch.set(ref, {
      tableNumber,
      status: "occupied",
      orderStartedAt: data.status === "occupied"
        ? data.orderStartedAt || data.updatedAt || serverTimestamp()
        : serverTimestamp(),
      customerName: data.customerName || "",
      customerPhone: data.customerPhone || "",
      items: arrayUnion(orderLine),
      total: increment(orderLine.price * orderLine.qty),
      updatedAt: serverTimestamp()
    }, { merge: true });
    await batch.commit();
    try {
      await deductRecipeStock(db, [orderLine]);
      return true;
    } catch (recipeError) {
      console.error("Order was queued, but ingredient stock deduction failed.", recipeError);
      return false;
    }
  };

  try {
    if (!navigator.onLine) {
      const recipeDeducted = await appendOfflineOrder();
      showDashboardToast(recipeDeducted
        ? "Order queued offline; it will sync when connection returns."
        : "Order queued; ingredient stock deduction failed. Check inventory.");
      return;
    }
    try {
      await runTransaction(db, async transaction => {
        const snapshot = await transaction.get(ref);
        const data = snapshot.exists() ? snapshot.data() : { items: [], status: "free" };
        await decrementStockInTransaction(transaction, [orderLine]);
        const items = [...(data.items || []), orderLine];
        transaction.set(ref, {
          tableNumber,
          status: "occupied",
          updatedAt: serverTimestamp(),
          orderStartedAt: data.status === "occupied"
            ? data.orderStartedAt || data.updatedAt || serverTimestamp()
            : serverTimestamp(),
          customerName: data.customerName || "",
          customerPhone: data.customerPhone || "",
          mergedFrom: data.mergedFrom || [],
          items,
          total: items.reduce((sum, item) => sum + item.price * item.qty, 0)
        });
      });
      try {
        await deductRecipeStock(db, [orderLine]);
        showDashboardToast("Item added; recipe ingredients deducted.");
      } catch (recipeError) {
        console.error("Order was added, but ingredient stock deduction failed.", recipeError);
        showDashboardToast("Item added; ingredient stock deduction failed. Check inventory.");
      }
    } catch (error) {
      if (!["unavailable", "deadline-exceeded"].includes(error?.code)) throw error;
      const recipeDeducted = await appendOfflineOrder();
      showDashboardToast(recipeDeducted
        ? "Order queued offline; it will sync when connection returns."
        : "Order queued; ingredient stock deduction failed. Check inventory.");
    }
  } catch (error) {
    console.error("Could not add the manual order.", error);
    showDashboardToast(`Could not add item: ${error.message}`);
  }
};

window.printTableKOT = () => {
  const data = tablesState[`table_${selectedTable}`];
  if (data?.items?.length) printSlip("kot", data);
};

window.printTableBill = () => {
  const data = tablesState[`table_${selectedTable}`];
  if (data?.items?.length) printSlip("bill", data);
  else if (lastSettledBill?.tableNumber === selectedTable) printSlip("bill", lastSettledBill);
};

window.mergeSelectedTable = async () => {
  const targetNumber = selectedTable;
  const sourceNumber = Number(document.getElementById("mergeSourceSelect")?.value);
  if (!targetNumber || !sourceNumber || sourceNumber === targetNumber) return;
  if (!window.confirm(`Merge Table ${sourceNumber} into Table ${targetNumber}? Table ${sourceNumber} will be cleared.`)) return;

  const targetRef = doc(db, "tables", `table_${targetNumber}`);
  const sourceRef = doc(db, "tables", `table_${sourceNumber}`);
  try {
    await runTransaction(db, async transaction => {
      const [targetSnapshot, sourceSnapshot] = await Promise.all([
        transaction.get(targetRef), transaction.get(sourceRef)
      ]);
      const target = targetSnapshot.exists() ? targetSnapshot.data() : {};
      const source = sourceSnapshot.exists() ? sourceSnapshot.data() : {};
      if (target.status !== "occupied" || source.status !== "occupied") {
        throw new Error("Both tables must still be occupied to merge.");
      }

      const items = (target.items || []).map(item => ({ ...item }));
      (source.items || []).forEach(sourceItem => {
        const matchingItem = items.find(item =>
          item.id === sourceItem.id && item.name === sourceItem.name && item.addedBy === sourceItem.addedBy
            && (item.station || "Kitchen") === (sourceItem.station || "Kitchen")
            && kitchenItemStatus(item) === kitchenItemStatus(sourceItem)
        );
        if (matchingItem) {
          matchingItem.qty = (Number(matchingItem.qty) || 0) + (Number(sourceItem.qty) || 0);
          const currentTime = timestampMillis(matchingItem.orderedAt);
          const sourceTime = timestampMillis(sourceItem.orderedAt);
          if (sourceTime !== null && (currentTime === null || sourceTime < currentTime)) {
            matchingItem.orderedAt = sourceItem.orderedAt;
          }
        } else items.push({ ...sourceItem });
      });
      const total = items.reduce((sum, item) => sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0);
      const mergedFrom = [...new Set([
        ...(target.mergedFrom || []), ...(source.mergedFrom || []), sourceNumber
      ])];

      transaction.set(targetRef, {
        ...target,
        tableNumber: targetNumber,
        status: "occupied",
        items,
        total,
        customerName: target.customerName || source.customerName || "",
        customerPhone: target.customerPhone || source.customerPhone || "",
        mergedFrom,
        orderStartedAt: earliestOrderTimestamp(target, source),
        updatedAt: serverTimestamp()
      });
      transaction.set(sourceRef, {
        tableNumber: sourceNumber, status: "free", items: [], total: 0,
        customerName: "", customerPhone: "", orderStartedAt: null, updatedAt: serverTimestamp()
      });
    });
  } catch (error) {
    console.error("Could not merge tables.", error);
    window.alert(`Could not merge tables: ${error.message}`);
  }
};

window.removeItem = async (idx) => {
  const ref = doc(db, "tables", `table_${selectedTable}`);
  const data = tablesState[`table_${selectedTable}`];
  const items = [...data.items];
  items.splice(idx, 1);
  const total = items.reduce((s, i) => s + i.price * i.qty, 0);
  await setDoc(ref, {
    ...data, items, total, status: items.length ? "occupied" : "free",
    orderStartedAt: items.length ? data.orderStartedAt || data.updatedAt || serverTimestamp() : null,
    updatedAt: serverTimestamp()
  });
};

window.openSettleModal = () => {
  const data = tablesState[`table_${selectedTable}`];
  const billAmounts = calculateTaxAmounts(data.items || []);
  document.getElementById("settleTitle").textContent = `Settle Table ${selectedTable}`;
  document.getElementById("settleAmount").textContent = `₹${formatAmount(billAmounts.grandTotal)}`;
  document.getElementById("settleTaxBreakdown").innerHTML = taxBreakdownMarkup(billAmounts);
  document.getElementById("settleCustName").value = data.customerName || "";
  document.getElementById("settleCustPhone").value = data.customerPhone || "";
  document.getElementById("sendBillWhatsApp").checked = true;
  updateWhatsAppBillOption();
  document.querySelector("input[name='payMode'][value='UPI']").checked = true;
  document.getElementById("cashAmountInput").value = "0";
  document.getElementById("upiAmountInput").value = formatAmount(billAmounts.grandTotal);
  document.getElementById("settleError").textContent = "";
  document.getElementById("splitPaymentError").textContent = "";
  updateSplitPayment();
  document.getElementById("settleModal").classList.remove("hidden");
};

function updateWhatsAppBillOption() {
  const phone = document.getElementById("settleCustPhone").value.trim();
  document.getElementById("sendBillWhatsApp").disabled = !/^[6-9]\d{9}$/.test(phone);
}

document.getElementById("settleCustPhone").addEventListener("input", updateWhatsAppBillOption);

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function calculateTaxAmounts(items, settings = taxSettings) {
  const itemAmount = roundMoney((items || []).reduce((sum, item) =>
    sum + (Number(item.price) || 0) * (Number(item.qty) || 0), 0));
  const gstRate = Number(settings.gstRate) || 0;
  const inclusive = settings.priceMode === "inclusive" && gstRate > 0;
  const subtotal = inclusive
    ? roundMoney(itemAmount / (1 + gstRate / 100))
    : itemAmount;
  const grandTotal = inclusive
    ? itemAmount
    : roundMoney(subtotal * (1 + gstRate / 100));
  const taxTotal = roundMoney(grandTotal - subtotal);
  const cgst = roundMoney(taxTotal / 2);
  const sgst = roundMoney(taxTotal - cgst);
  return { subtotal, gstRate, cgst, sgst, taxTotal, grandTotal, inclusive };
}

function formatAmount(value) {
  return roundMoney(value).toFixed(2);
}

function taxBreakdownMarkup(amounts) {
  const taxRows = amounts.gstRate > 0 ? `
    <div><span>CGST (${amounts.gstRate / 2}%)</span><span>₹${formatAmount(amounts.cgst)}</span></div>
    <div><span>SGST (${amounts.gstRate / 2}%)</span><span>₹${formatAmount(amounts.sgst)}</span></div>
    <div class="tax-total-row"><span>GST Total</span><span>₹${formatAmount(amounts.taxTotal)}</span></div>
    ${amounts.inclusive ? `<small>GST included in menu prices</small>` : ""}` : "";
  return `
    <div><span>${amounts.inclusive ? "Taxable Subtotal" : "Subtotal"}</span><span>₹${formatAmount(amounts.subtotal)}</span></div>
    ${taxRows}`;
}

function getOrderTaxAmounts(order) {
  if (order.gstRate !== undefined && order.subtotal !== undefined
    && order.cgst !== undefined && order.sgst !== undefined && order.taxTotal !== undefined) {
    return {
      subtotal: Number(order.subtotal) || 0,
      gstRate: Number(order.gstRate) || 0,
      cgst: Number(order.cgst) || 0,
      sgst: Number(order.sgst) || 0,
      taxTotal: Number(order.taxTotal) || 0,
      grandTotal: Number(order.total) || 0,
      inclusive: order.taxPriceMode === "inclusive"
    };
  }
  if (order.paymentMode || order.settledAt) {
    const amounts = calculateTaxAmounts(order.items, { gstRate: 0, priceMode: "exclusive" });
    amounts.subtotal = Number(order.subtotal ?? order.total) || amounts.subtotal;
    amounts.grandTotal = Number(order.total) || amounts.grandTotal;
    return amounts;
  }
  return calculateTaxAmounts(order.items);
}

function refreshTaxViews() {
  renderTables();
  if (selectedTable) renderOrderPanel();
  const modal = document.getElementById("settleModal");
  if (!modal.classList.contains("hidden") && selectedTable) {
    const data = tablesState[`table_${selectedTable}`] || { items: [] };
    const amounts = calculateTaxAmounts(data.items);
    document.getElementById("settleAmount").textContent = `₹${formatAmount(amounts.grandTotal)}`;
    document.getElementById("settleTaxBreakdown").innerHTML = taxBreakdownMarkup(amounts);
    updateSplitPayment();
  }
}

function updateSplitPayment(changedInput = null) {
  const isSplit = document.querySelector("input[name='payMode']:checked").value === "Split";
  const splitFields = document.getElementById("splitPaymentFields");
  const cashInput = document.getElementById("cashAmountInput");
  const upiInput = document.getElementById("upiAmountInput");
  const error = document.getElementById("splitPaymentError");
  const confirmButton = document.getElementById("confirmSettleBtn");
  splitFields.classList.toggle("hidden", !isSplit);
  if (!isSplit) {
    error.textContent = "";
    confirmButton.disabled = settlementInProgress;
    return true;
  }

  const due = calculateTaxAmounts(tablesState[`table_${selectedTable}`]?.items || []).grandTotal;
  if (changedInput === cashInput) {
    upiInput.value = String(Math.max(0, roundMoney(due - (Number(cashInput.value) || 0))));
  } else if (changedInput === upiInput) {
    cashInput.value = String(Math.max(0, roundMoney(due - (Number(upiInput.value) || 0))));
  }

  const cash = Number(cashInput.value);
  const upi = Number(upiInput.value);
  const valid = Number.isFinite(cash) && Number.isFinite(upi)
    && cash >= 0 && upi >= 0 && roundMoney(cash + upi) === due;
  error.textContent = valid ? "" : `Cash and UPI amounts must add up to ₹${due.toFixed(2)}.`;
  confirmButton.disabled = settlementInProgress || !valid;
  return valid;
}

document.querySelectorAll("input[name='payMode']").forEach(input => {
  input.addEventListener("change", () => {
    if (input.value === "Split") {
      const due = calculateTaxAmounts(tablesState[`table_${selectedTable}`]?.items || []).grandTotal;
      document.getElementById("cashAmountInput").value = "0";
      document.getElementById("upiAmountInput").value = formatAmount(due);
    }
    updateSplitPayment();
  });
});
document.getElementById("cashAmountInput").addEventListener("input", event => updateSplitPayment(event.currentTarget));
document.getElementById("upiAmountInput").addEventListener("input", event => updateSplitPayment(event.currentTarget));

document.getElementById("confirmSettleBtn").addEventListener("click", async event => {
  const button = event.currentTarget;
  const tableNumber = selectedTable;
  const data = tablesState[`table_${tableNumber}`];
  if (!data?.items?.length) return;
  const payMode = document.querySelector("input[name='payMode']:checked").value;
  if (payMode === "Split" && !updateSplitPayment()) return;

  const billAmounts = calculateTaxAmounts(data.items);
  const total = billAmounts.grandTotal;
  const cashAmount = payMode === "Cash" ? total
    : payMode === "UPI" ? 0
      : roundMoney(document.getElementById("cashAmountInput").value);
  const upiAmount = payMode === "UPI" ? total
    : payMode === "Cash" ? 0
      : roundMoney(document.getElementById("upiAmountInput").value);
  const name = document.getElementById("settleCustName").value.trim() || "Guest";
  const phone = document.getElementById("settleCustPhone").value.trim();
  const sendBill = document.getElementById("sendBillWhatsApp").checked && /^[6-9]\d{9}$/.test(phone);
  const error = document.getElementById("settleError");

  settlementInProgress = true;
  button.disabled = true;
  error.textContent = "";
  try {
    const settledOrder = {
      tableNumber, items: data.items,
      subtotal: billAmounts.subtotal,
      gstRate: billAmounts.gstRate,
      cgst: billAmounts.cgst,
      sgst: billAmounts.sgst,
      taxTotal: billAmounts.taxTotal,
      taxPriceMode: billAmounts.inclusive ? "inclusive" : "exclusive",
      total,
      paymentMode: payMode, cashAmount, upiAmount,
      customerName: name, customerPhone: phone,
      mergedFrom: data.mergedFrom || []
    };
    const invoiceDocument = await addDoc(collection(db, "orders_history"), {
      ...settledOrder, settledAt: serverTimestamp()
    });
    settledOrder.invoiceId = invoiceDocument.id;

    if (phone.length === 10) {
      const custRef = doc(db, "customers", phone);
      const custSnap = await getDoc(custRef);
      await setDoc(custRef, {
        name, phone, lastVisit: serverTimestamp(),
        totalVisits: custSnap.exists() ? increment(1) : 1,
        totalSpent: custSnap.exists() ? increment(total) : total
      }, { merge: true });
    }

    await setDoc(doc(db, "tables", `table_${tableNumber}`), {
      tableNumber, status: "free", items: [], total: 0,
      customerName: "", customerPhone: "", orderStartedAt: null, updatedAt: serverTimestamp()
    });
    lastSettledBill = { ...settledOrder, settledAt: new Date() };
    if (sendBill) {
      void sendBillWhatsApp({
        phone, type: "bill_and_review", customerName: name,
        billTotal: total, tableNumber, reviewUrl: reviewUrlInput.value.trim()
      });
    }
    document.getElementById("settleModal").classList.add("hidden");
    renderOrderPanel();
  } catch (settleError) {
    console.error("Could not settle table.", settleError);
    error.textContent = `Could not complete settlement: ${settleError.message}`;
  } finally {
    settlementInProgress = false;
    button.disabled = false;
    updateSplitPayment();
  }
});

document.querySelectorAll("[data-close]").forEach(btn => {
  btn.addEventListener("click", () => document.getElementById(btn.dataset.close).classList.add("hidden"));
});

export function startDashboard() {
  stopDashboard();
  stopMenuSubscription = subscribeMenu(items => {
    menuItems = items.length ? items : MENU_ITEMS.map(item => ({ ...item, available: true }));
    if (selectedTable) renderOrderPanel();
  });
  stopTableListener = onSnapshot(collection(db, "tables"), (snapshot) => {
    let pulsedId = null;
    snapshot.docChanges().forEach(change => {
      if (change.type === "removed") {
        delete tablesState[change.doc.id];
        return;
      }
      const tableData = change.doc.data();
      const previousTableData = tablesState[change.doc.id];
      tablesState[change.doc.id] = tableData;
      if (lastSettledBill && change.doc.id === `table_${lastSettledBill.tableNumber}`
        && tableData.status === "occupied" && tableData.items?.length) {
        lastSettledBill = null;
      }
      if (!initialLoad && change.type === "modified" && tableData.status === "occupied"
        && hasNewPendingItems(previousTableData, tableData)) {
        pulsedId = change.doc.id;
        playChime();
      }
    });
    initialLoad = false;
    tablesLoaded = true;
    renderTables(pulsedId);
    if (selectedTable) renderOrderPanel();
  });
}

export function stopDashboard() {
  stopTableListener?.();
  stopTableListener = null;
  tablesLoaded = false;
  stopMenuSubscription?.();
  stopMenuSubscription = null;
}