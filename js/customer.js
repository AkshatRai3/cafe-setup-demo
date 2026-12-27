import { db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import {
  arrayUnion, collection, doc, increment, onSnapshot, runTransaction, serverTimestamp, writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  decrementStockInOfflineBatch, decrementStockInTransaction, reconcileExhaustedStock
} from "./stock-utils.js";
import { deductRecipeStock } from "./inventory.js";

const params = new URLSearchParams(window.location.search);
const tableNum = parseInt(params.get("table"), 10) || 1;
const tableRef = doc(db, "tables", `table_${tableNum}`);

let activeCategory = "All";
let cart = {};
let menuItems = MENU_ITEMS.map(item => withDefaultVariant({ ...item, available: true, addons: [] }));
let liveTableData = { items: [], total: 0 };
let liveTableDataLoaded = false;
let customizingItemId = null;

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function withDefaultVariant(item) {
  const variants = Array.isArray(item.variants) && item.variants.length
    ? item.variants
    : [{ label: "Regular", extraPrice: 0 }];
  return { ...item, variants, station: item.station === "Bar" ? "Bar" : "Kitchen" };
}

function createOrderItemId() {
  return globalThis.crypto?.randomUUID?.()
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function stockIsOut(item) {
  return item.available === false || (typeof item.stockCount === "number" && item.stockCount <= 0);
}

function formatPrice(value) {
  const amount = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
}

document.getElementById("tableBadge").textContent = `Table ${tableNum}`;
document.getElementById("billTableTitle").textContent = `Table ${tableNum}`;

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  setTimeout(() => toast.classList.add("hidden"), 2500);
}

function renderCategories() {
  const tabs = document.getElementById("categoryTabs");
  const categories = [...new Set(menuItems.map(item => item.category).filter(Boolean))];
  if (activeCategory !== "All" && !categories.includes(activeCategory)) activeCategory = "All";
  tabs.innerHTML = ["All", ...categories].map(category => `
    <button class="tab ${category === activeCategory ? "active" : ""}" data-cat="${escapeHtml(category)}">
      ${escapeHtml(category)}
    </button>`).join("");
}

function renderMenu() {
  renderCategories();
  const grid = document.getElementById("menuGrid");
  const filtered = activeCategory === "All"
    ? menuItems
    : menuItems.filter(item => item.category === activeCategory);
  if (!filtered.length) {
    grid.innerHTML = `<p class="empty-state">No menu items are available right now.</p>`;
    return;
  }
  grid.innerHTML = filtered.map(item => {
    const qty = Object.values(cart).filter(entry => entry.id === item.id).reduce((sum, entry) => sum + entry.qty, 0);
    const soldOut = stockIsOut(item);
    const variants = Array.isArray(item.variants) ? item.variants : [];
    const priceDisplay = variants.length
      ? `<div class="variant-prices">${variants.map(variant => `
          <span class="variant-price-chip">${escapeHtml(variant.label)} ₹${formatPrice(
            (Number(item.price) || 0) + (Number(variant.extraPrice) || 0)
          )}</span>`).join("")}</div>`
      : `<span class="price">₹${formatPrice(Number(item.price) || 0)}</span>`;
    return `
      <article class="menu-card ${soldOut ? "sold-out" : ""}">
        <div class="menu-info">
          <h3>${escapeHtml(item.name)} ${soldOut ? `<span class="sold-out-badge">Sold Out</span>` : ""}</h3>
          ${typeof item.stockCount === "number" && !soldOut ? `<small class="stock-badge">${item.stockCount} left</small>` : ""}
          ${variants.length ? priceDisplay : ""}
          <p>${escapeHtml(item.desc || "")}</p>
          ${variants.length ? "" : priceDisplay}
        </div>
        <div class="qty-control">
          ${qty > 0 ? `<button class="qty-btn" data-remove="${encodeURIComponent(item.id)}" aria-label="Remove one ${escapeHtml(item.name)}">-</button><span>${qty}</span>` : ""}
          <button class="qty-btn" data-add="${encodeURIComponent(item.id)}" ${soldOut ? "disabled" : ""}>
            ${soldOut ? "Sold Out" : "+"}
          </button>
        </div>
      </article>`;
  }).join("");
}

function getCartCount() {
  return Object.values(cart).reduce((sum, entry) => sum + entry.qty, 0);
}

function updateCartBar() {
  const entries = Object.values(cart);
  const count = getCartCount();
  const subtotal = entries.reduce((sum, entry) => sum + entry.price * entry.qty, 0);
  document.getElementById("cartCount").textContent = `${count} item${count !== 1 ? "s" : ""}`;
  document.getElementById("cartSubtotal").textContent = `₹${subtotal}`;
  document.getElementById("cartBar").classList.toggle("hidden", count === 0);
}

function isNetworkUnavailable(error) {
  return ["unavailable", "deadline-exceeded"].includes(error?.code);
}

function decrementItem(id) {
  const key = Object.keys(cart).find(cartKey => cart[cartKey].id === id);
  if (!key) return;
  cart[key].qty -= 1;
  if (cart[key].qty <= 0) delete cart[key];
  renderMenu();
  updateCartBar();
}

function addToCart(item, variant, addons) {
  const addonNames = addons.map(addon => addon.name);
  const modifiers = [variant?.label, ...addonNames].filter(Boolean).join(", ");
  const price = (Number(item.price) || 0)
    + (Number(variant?.extraPrice) || 0)
    + addons.reduce((sum, addon) => sum + (Number(addon.price) || 0), 0);
  const name = modifiers ? `${item.name} — ${modifiers}` : item.name;
  const key = JSON.stringify([item.id, name, price]);
  if (cart[key]) cart[key].qty += 1;
  else cart[key] = {
    id: item.id, name, price, qty: 1, addedBy: "customer",
    modifiers, variant: variant?.label || "", addons: addonNames
  };
  renderMenu();
  updateCartBar();
}

function openCustomize(item) {
  customizingItemId = item.id;
  const modal = document.getElementById("customizeModal");
  const options = document.getElementById("customizeOptions");
  document.getElementById("customizeTitle").textContent = `Customize ${item.name}`;
  let html = "";
  if (item.variants?.length) {
    html += `<fieldset class="customize-options"><legend>Choose a size</legend>`;
    html += item.variants.map((variant, index) => `
      <label class="customize-option">
        <input type="radio" name="itemVariant" value="${index}" ${index === 0 ? "checked" : ""} />
        <span>${escapeHtml(variant.label)} — ₹${formatPrice(
          (Number(item.price) || 0) + (Number(variant.extraPrice) || 0)
        )}</span>
      </label>`).join("");
    html += `</fieldset>`;
  }
  if (item.addons?.length) {
    html += `<fieldset class="customize-options"><legend>Add-ons (optional)</legend>`;
    html += item.addons.map((addon, index) => `
      <label class="customize-option">
        <input type="checkbox" name="itemAddon" value="${index}" />
        <span>${escapeHtml(addon.name)} (+₹${formatPrice(Number(addon.price) || 0)})</span>
      </label>`).join("");
    html += `</fieldset>`;
  }
  options.innerHTML = html;
  updateCustomizeTotal();
  modal.classList.remove("hidden");
}

function updateCustomizeTotal() {
  const item = menuItems.find(menuItem => menuItem.id === customizingItemId);
  if (!item) return;
  const variantInput = document.querySelector("input[name='itemVariant']:checked");
  const variant = variantInput ? item.variants?.[Number(variantInput.value)] : null;
  const addons = [...document.querySelectorAll("input[name='itemAddon']:checked")]
    .map(input => item.addons?.[Number(input.value)]).filter(Boolean);
  const total = (Number(item.price) || 0)
    + (Number(variant?.extraPrice) || 0)
    + addons.reduce((sum, addon) => sum + (Number(addon.price) || 0), 0);
  document.getElementById("confirmCustomizeBtn").textContent = `Add to Cart — ₹${formatPrice(total)}`;
}

document.getElementById("customizeOptions").addEventListener("change", updateCustomizeTotal);

document.getElementById("categoryTabs").addEventListener("click", event => {
  const button = event.target.closest("[data-cat]");
  if (!button) return;
  activeCategory = button.dataset.cat;
  renderMenu();
});

document.getElementById("menuGrid").addEventListener("click", event => {
  const removeButton = event.target.closest("[data-remove]");
  if (removeButton) {
    decrementItem(decodeURIComponent(removeButton.dataset.remove));
    return;
  }
  const addButton = event.target.closest("[data-add]");
  if (!addButton || addButton.disabled) return;
  const id = decodeURIComponent(addButton.dataset.add);
  const item = menuItems.find(menuItem => menuItem.id === id);
  if (!item || stockIsOut(item)) return;
  if (item.variants?.length || item.addons?.length) openCustomize(item);
  else addToCart(item, null, []);
});

document.getElementById("confirmCustomizeBtn").addEventListener("click", () => {
  const item = menuItems.find(menuItem => menuItem.id === customizingItemId);
  if (!item || stockIsOut(item)) {
    document.getElementById("customizeModal").classList.add("hidden");
    showToast("This item is no longer available.");
    return;
  }
  const variantInput = document.querySelector("input[name='itemVariant']:checked");
  const variant = variantInput ? item.variants[Number(variantInput.value)] : null;
  const addons = [...document.querySelectorAll("input[name='itemAddon']:checked")]
    .map(input => item.addons[Number(input.value)]).filter(Boolean);
  addToCart(item, variant, addons);
  document.getElementById("customizeModal").classList.add("hidden");
});

document.getElementById("openOrderModalBtn").addEventListener("click", () => {
  const entries = Object.values(cart);
  const total = entries.reduce((sum, item) => sum + item.price * item.qty, 0);
  document.getElementById("orderReviewList").innerHTML = entries.map(item => `
    <div class="bill-row"><span>${escapeHtml(item.name)} × ${item.qty}</span><strong>₹${item.price * item.qty}</strong></div>
  `).join("");
  document.getElementById("orderModalTotal").textContent = `₹${total}`;
  document.getElementById("customerInfoBox").classList.toggle("hidden", (liveTableData.items || []).length > 0);
  document.getElementById("orderModal").classList.remove("hidden");
});

document.getElementById("placeOrderBtn").addEventListener("click", async event => {
  const button = event.currentTarget;
  if (!Object.keys(cart).length) return;
  button.disabled = true;
  try {
    const unavailableItem = Object.values(cart).find(entry => {
      const currentItem = menuItems.find(menuItem => menuItem.id === entry.id);
      return !currentItem || stockIsOut(currentItem);
    });
    if (unavailableItem) {
      showToast(`${unavailableItem.name} is sold out. Remove it before ordering.`);
      return;
    }

    const orderedAt = Date.now();
    const nameInput = document.getElementById("custName").value.trim();
    const phoneInput = document.getElementById("custPhone").value.trim();
    const orderLines = Object.values(cart).map(entry => {
      const menuItem = menuItems.find(item => item.id === entry.id);
      return {
        ...entry,
        station: menuItem?.station || "Kitchen",
        recipe: Array.isArray(menuItem?.recipe) ? menuItem.recipe : [],
        status: "pending",
        orderedAt,
        orderItemId: createOrderItemId()
      };
    });
    const commitOfflineOrder = async () => {
      if (!liveTableDataLoaded) throw new Error("Wait for this table's cached data before ordering offline.");
      const existing = liveTableData;
      const batch = writeBatch(db);
      decrementStockInOfflineBatch(batch, orderLines, menuItems);
      batch.set(tableRef, {
        tableNumber: tableNum,
        status: "occupied",
        orderStartedAt: existing.status === "occupied"
          ? existing.orderStartedAt || existing.updatedAt || serverTimestamp()
          : serverTimestamp(),
        customerName: existing.customerName || nameInput,
        customerPhone: existing.customerPhone || phoneInput,
        items: arrayUnion(...orderLines),
        total: increment(orderLines.reduce((sum, item) => sum + item.price * item.qty, 0)),
        updatedAt: serverTimestamp()
      }, { merge: true });
      await batch.commit();
      try {
        await deductRecipeStock(db, orderLines);
        return true;
      } catch (recipeError) {
        console.error("Order was queued, but ingredient stock deduction failed.", recipeError);
        return false;
      }
    };

    if (!navigator.onLine) {
      const recipeDeducted = await commitOfflineOrder();
      showToast(recipeDeducted
        ? "Order queued offline; it will sync when connection returns."
        : "Order queued; ingredient stock deduction failed. Check inventory.");
    } else {
      try {
        await runTransaction(db, async transaction => {
          const snap = await transaction.get(tableRef);
          const existing = snap.exists() ? snap.data() : { items: [], customerName: "", customerPhone: "" };
          await decrementStockInTransaction(transaction, orderLines);
          const merged = [...(existing.items || []), ...orderLines];
          transaction.set(tableRef, {
            tableNumber: tableNum, status: "occupied", updatedAt: serverTimestamp(),
            orderStartedAt: existing.status === "occupied"
              ? existing.orderStartedAt || existing.updatedAt || serverTimestamp()
              : serverTimestamp(),
            customerName: existing.customerName || nameInput,
            customerPhone: existing.customerPhone || phoneInput,
            mergedFrom: existing.mergedFrom || [],
            items: merged, total: merged.reduce((sum, item) => sum + item.price * item.qty, 0)
          });
        });
        try {
          await deductRecipeStock(db, orderLines);
          showToast("Order sent to kitchen!");
        } catch (recipeError) {
          console.error("Order was placed, but ingredient stock deduction failed.", recipeError);
          showToast("Order sent; ingredient stock deduction failed. Check inventory.");
        }
      } catch (error) {
        if (!isNetworkUnavailable(error)) throw error;
        const recipeDeducted = await commitOfflineOrder();
        showToast(recipeDeducted
          ? "Order queued offline; it will sync when connection returns."
          : "Order queued; ingredient stock deduction failed. Check inventory.");
      }
    }
    cart = {};
    updateCartBar();
    renderMenu();
    document.getElementById("orderModal").classList.add("hidden");
  } catch (error) {
    console.error("Could not place order.", error);
    showToast(`Could not place order: ${error.message}`);
  } finally {
    button.disabled = false;
  }
});

onSnapshot(collection(db, "menu"), snapshot => {
  menuItems = snapshot.empty
    ? MENU_ITEMS.map(item => withDefaultVariant({ ...item, available: true, addons: [] }))
    : snapshot.docs.map(menuDoc => withDefaultVariant({ id: menuDoc.id, ...menuDoc.data() }));
  reconcileExhaustedStock(menuItems);
  menuItems.sort((a, b) => a.name.localeCompare(b.name));
  renderMenu();
  if (!document.getElementById("customizeModal").classList.contains("hidden")) updateCustomizeTotal();
}, error => {
  console.error("Live menu listener failed.", error);
  menuItems = MENU_ITEMS.map(item => withDefaultVariant({ ...item, available: true, addons: [] }));
  renderMenu();
  showToast("Live menu unavailable; showing the starter menu.");
});

onSnapshot(tableRef, snap => {
  liveTableData = snap.exists() ? snap.data() : { items: [], total: 0 };
  liveTableDataLoaded = true;
  document.getElementById("billTotalBadge").textContent = `₹${liveTableData.total || 0}`;
  document.getElementById("liveBillTotal").textContent = `₹${liveTableData.total || 0}`;
  const list = document.getElementById("liveBillList");
  if (!liveTableData.items?.length) {
    list.innerHTML = `<p class="empty-state">No items ordered yet.</p>`;
  } else {
    list.innerHTML = liveTableData.items.map(item => `
      <div class="bill-row">
        <span>${escapeHtml(item.name)} × ${item.qty} <span class="source-tag">${escapeHtml(item.addedBy || "")}</span></span>
        <strong>₹${item.price * item.qty}</strong>
      </div>`).join("");
  }
});

document.getElementById("openBillBtn").addEventListener("click", () => {
  document.getElementById("billModal").classList.remove("hidden");
});
document.querySelectorAll("[data-close]").forEach(button => {
  button.addEventListener("click", () => document.getElementById(button.dataset.close).classList.add("hidden"));
});

renderMenu();
