import { db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import { subscribeMenu } from "./menu-manager.js";
import {
  collection, doc, getDoc, setDoc, addDoc, onSnapshot, serverTimestamp, increment
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const TOTAL_TABLES = 12;
let tablesState = {};
let selectedTable = null;
let soundOn = true;
let initialLoad = true;
let stopTableListener = null;
let stopMenuSubscription = null;
let menuItems = MENU_ITEMS.map(item => ({ ...item, available: true }));

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function printSlip(kind, data) {
  const timestamp = new Date().toLocaleString();
  const lines = (data.items || []).map(item => `
    <div class="print-item">
      <span>${escapeHtml(item.name)} × ${item.qty}</span>
      ${kind === "bill" ? `<strong>₹${Number(item.price) * Number(item.qty)}</strong>` : ""}
    </div>`).join("");
  const total = Number(data.total) || 0;
  document.getElementById("printSlip").innerHTML = `
    <article class="thermal-slip">
      <h1>Brew &amp; Bite Cafe</h1>
      <p>${kind === "kot" ? "KITCHEN ORDER TICKET" : "CUSTOMER BILL"}</p>
      <div class="print-divider"></div>
      <p>Table: ${selectedTable}</p>
      <p>${escapeHtml(timestamp)}</p>
      <div class="print-divider"></div>
      ${lines || "<p>No items</p>"}
      ${kind === "bill" ? `
        <div class="print-divider"></div>
        <div class="print-item print-total"><strong>Grand Total</strong><strong>₹${total}</strong></div>
        <p>Payment: UNPAID — Awaiting settlement</p>` : ""}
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
    const isOcc = data.status === "occupied";
    html += `
      <div class="table-card ${isOcc ? "occupied" : ""} ${selectedTable === i ? "selected" : ""} ${pulsedId === id ? "pulse" : ""}"
           onclick="selectTable(${i})">
        <h3>Table ${i}</h3>
        <span class="status-label">${isOcc ? "Occupied" : "Free"}</span>
        <div class="table-amount">₹${data.total || 0}</div>
      </div>`;
  }
  grid.innerHTML = html;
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
  const availableMenu = menuItems.filter(item => item.available !== false);
  const menuOptions = availableMenu.map(item =>
    `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} (₹${item.price})</option>`
  ).join("");

  panel.innerHTML = `
    <div class="panel-header">
      <h2>Table ${selectedTable}</h2>
      <span class="status-label">${escapeHtml(data.customerName || "Walk-in")}</span>
    </div>
    <div class="panel-items">
      ${data.items && data.items.length
        ? data.items.map((i, idx) => `
          <div class="panel-item">
            <span>${escapeHtml(i.name)} × ${i.qty} <span class="source-tag">${escapeHtml(i.addedBy || "")}</span></span>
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
    <div class="panel-total"><span>Total</span><span>₹${data.total || 0}</span></div>
    <button class="btn btn-success" style="width:100%" ${!data.items?.length ? "disabled" : ""} onclick="openSettleModal()">
      Settle & Clear Table
    </button>`;
  panel.insertAdjacentHTML("beforeend", `
    <div class="print-actions">
      <button class="btn btn-outline" ${!data.items?.length ? "disabled" : ""} onclick="printTableKOT()">Print KOT</button>
      <button class="btn btn-outline" ${!data.items?.length ? "disabled" : ""} onclick="printTableBill()">Print Bill</button>
    </div>`);
}

window.addManualItem = async () => {
  const select = document.getElementById("manualItemSelect");
  const id = select.value;
  const menuItem = menuItems.find(m => m.id === id) || MENU_ITEMS.find(m => m.id === id);
  if (!menuItem || menuItem.available === false) return;
  const ref = doc(db, "tables", `table_${selectedTable}`);
  const data = tablesState[`table_${selectedTable}`] || { items: [], customerName: "", customerPhone: "" };
  const items = [...(data.items || [])];
  const idx = items.findIndex(i => i.id === id && i.addedBy === "manager");
  if (idx > -1) items[idx].qty += 1;
  else items.push({ id, name: menuItem.name, price: menuItem.price, qty: 1, addedBy: "manager" });

  await setDoc(ref, {
    tableNumber: selectedTable, status: "occupied", updatedAt: serverTimestamp(),
    customerName: data.customerName || "", customerPhone: data.customerPhone || "",
    items, total: items.reduce((s, i) => s + i.price * i.qty, 0)
  });
};

window.printTableKOT = () => {
  const data = tablesState[`table_${selectedTable}`];
  if (data?.items?.length) printSlip("kot", data);
};

window.printTableBill = () => {
  const data = tablesState[`table_${selectedTable}`];
  if (data?.items?.length) printSlip("bill", data);
};

window.removeItem = async (idx) => {
  const ref = doc(db, "tables", `table_${selectedTable}`);
  const data = tablesState[`table_${selectedTable}`];
  const items = [...data.items];
  items.splice(idx, 1);
  const total = items.reduce((s, i) => s + i.price * i.qty, 0);
  await setDoc(ref, { ...data, items, total, status: items.length ? "occupied" : "free", updatedAt: serverTimestamp() });
};

window.openSettleModal = () => {
  const data = tablesState[`table_${selectedTable}`];
  document.getElementById("settleTitle").textContent = `Settle Table ${selectedTable}`;
  document.getElementById("settleAmount").textContent = `₹${data.total}`;
  document.getElementById("settleCustName").value = data.customerName || "";
  document.getElementById("settleCustPhone").value = data.customerPhone || "";
  document.getElementById("settleModal").classList.remove("hidden");
};

document.getElementById("confirmSettleBtn").addEventListener("click", async () => {
  const data = tablesState[`table_${selectedTable}`];
  const payMode = document.querySelector("input[name='payMode']:checked").value;
  const name = document.getElementById("settleCustName").value.trim() || "Guest";
  const phone = document.getElementById("settleCustPhone").value.trim();

  await addDoc(collection(db, "orders_history"), {
    tableNumber: selectedTable, items: data.items, total: data.total,
    paymentMode: payMode, customerName: name, customerPhone: phone, settledAt: serverTimestamp()
  });

  if (phone.length === 10) {
    const custRef = doc(db, "customers", phone);
    const custSnap = await getDoc(custRef);
    await setDoc(custRef, {
      name, phone, lastVisit: serverTimestamp(),
      totalVisits: custSnap.exists() ? increment(1) : 1,
      totalSpent: custSnap.exists() ? increment(data.total) : data.total
    }, { merge: true });
  }

  await setDoc(doc(db, "tables", `table_${selectedTable}`), {
    tableNumber: selectedTable, status: "free", items: [], total: 0,
    customerName: "", customerPhone: "", updatedAt: serverTimestamp()
  });

  document.getElementById("settleModal").classList.add("hidden");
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
      tablesState[change.doc.id] = change.doc.data();
      if (!initialLoad && change.type === "modified" && change.doc.data().status === "occupied") {
        pulsedId = change.doc.id;
        playChime();
      }
    });
    initialLoad = false;
    renderTables(pulsedId);
    if (selectedTable) renderOrderPanel();
  });
}

export function stopDashboard() {
  stopTableListener?.();
  stopTableListener = null;
  stopMenuSubscription?.();
  stopMenuSubscription = null;
}