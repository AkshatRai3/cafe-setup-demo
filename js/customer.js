import { db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import { doc, getDoc, setDoc, onSnapshot, serverTimestamp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const params = new URLSearchParams(window.location.search);
const tableNum = parseInt(params.get("table")) || 1;
const tableRef = doc(db, "tables", `table_${tableNum}`);

let activeCategory = "All";
let cart = {};
let liveTableData = { items: [], total: 0 };

document.getElementById("tableBadge").textContent = `Table ${tableNum}`;
document.getElementById("billTableTitle").textContent = `Table ${tableNum}`;

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  setTimeout(() => t.classList.add("hidden"), 2500);
}
console.log("customer.js loaded");
function renderMenu() {
  const grid = document.getElementById("menuGrid");
  const filtered = activeCategory === "All" ? MENU_ITEMS : MENU_ITEMS.filter(i => i.category === activeCategory);
  grid.innerHTML = filtered.map(item => {
    const qty = cart[item.id] || 0;
    return `
      <div class="menu-card">
        <div class="menu-info">
          <h3>${item.name}</h3>
          <p>${item.desc}</p>
          <span class="price">₹${item.price}</span>
        </div>
        <div class="qty-control">
          ${qty > 0 ? `<button class="qty-btn" onclick="updateCart('${item.id}', -1)">-</button><span>${qty}</span>` : ""}
          <button class="qty-btn" onclick="updateCart('${item.id}', 1)">+</button>
        </div>
      </div>`;
  }).join("");
}

window.updateCart = (id, delta) => {
  cart[id] = (cart[id] || 0) + delta;
  if (cart[id] <= 0) delete cart[id];
  renderMenu();
  updateCartBar();
};

function updateCartBar() {
  const entries = Object.entries(cart);
  const count = entries.reduce((s, [, q]) => s + q, 0);
  const subtotal = entries.reduce((s, [id, q]) => s + MENU_ITEMS.find(m => m.id === id).price * q, 0);
  document.getElementById("cartCount").textContent = `${count} item${count !== 1 ? "s" : ""}`;
  document.getElementById("cartSubtotal").textContent = `₹${subtotal}`;
  document.getElementById("cartBar").classList.toggle("hidden", count === 0);
}

document.querySelectorAll("#categoryTabs .tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelector("#categoryTabs .active").classList.remove("active");
    btn.classList.add("active");
    activeCategory = btn.dataset.cat;
    renderMenu();
  });
});

document.getElementById("openOrderModalBtn").addEventListener("click", () => {
  const list = document.getElementById("orderReviewList");
  let total = 0;
  list.innerHTML = Object.entries(cart).map(([id, qty]) => {
    const item = MENU_ITEMS.find(m => m.id === id);
    const sub = item.price * qty;
    total += sub;
    return `<div class="bill-row"><span>${item.name} × ${qty}</span><strong>₹${sub}</strong></div>`;
  }).join("");
  document.getElementById("orderModalTotal").textContent = `₹${total}`;
  document.getElementById("customerInfoBox").classList.toggle("hidden", liveTableData.items.length > 0);
  document.getElementById("orderModal").classList.remove("hidden");
});

document.getElementById("placeOrderBtn").addEventListener("click", async () => {
  const snap = await getDoc(tableRef);
  const existing = snap.exists() ? snap.data() : { items: [], customerName: "", customerPhone: "" };
  const merged = [...(existing.items || [])];

  Object.entries(cart).forEach(([id, qty]) => {
    const menuItem = MENU_ITEMS.find(m => m.id === id);
    const idx = merged.findIndex(i => i.id === id && i.addedBy === "customer");
    if (idx > -1) merged[idx].qty += qty;
    else merged.push({ id, name: menuItem.name, price: menuItem.price, qty, addedBy: "customer" });
  });

  const total = merged.reduce((s, i) => s + i.price * i.qty, 0);
  const nameInput = document.getElementById("custName").value.trim();
  const phoneInput = document.getElementById("custPhone").value.trim();

  await setDoc(tableRef, {
    tableNumber: tableNum,
    status: "occupied",
    updatedAt: serverTimestamp(),
    customerName: existing.customerName || nameInput,
    customerPhone: existing.customerPhone || phoneInput,
    items: merged,
    total
  });

  cart = {};
  updateCartBar();
  renderMenu();
  document.getElementById("orderModal").classList.add("hidden");
  showToast("Order sent to kitchen!");
});

// Live Bill Sync
onSnapshot(tableRef, (snap) => {
  liveTableData = snap.exists() ? snap.data() : { items: [], total: 0 };
  document.getElementById("billTotalBadge").textContent = `₹${liveTableData.total || 0}`;
  document.getElementById("liveBillTotal").textContent = `₹${liveTableData.total || 0}`;
  const list = document.getElementById("liveBillList");
  if (!liveTableData.items || liveTableData.items.length === 0) {
    list.innerHTML = `<p class="empty-state">No items ordered yet.</p>`;
  } else {
    list.innerHTML = liveTableData.items.map(i => `
      <div class="bill-row">
        <span>${i.name} × ${i.qty} <span class="source-tag">${i.addedBy}</span></span>
        <strong>₹${i.price * i.qty}</strong>
      </div>`).join("");
  }
});

document.getElementById("openBillBtn").addEventListener("click", () => {
  document.getElementById("billModal").classList.remove("hidden");
});
document.querySelectorAll("[data-close]").forEach(btn => {
  btn.addEventListener("click", () => document.getElementById(btn.dataset.close).classList.add("hidden"));
});

renderMenu();