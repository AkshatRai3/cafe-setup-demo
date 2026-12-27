import { auth, db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import {
  GoogleAuthProvider, onAuthStateChanged, signInWithEmailAndPassword,
  signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  arrayUnion, collection, doc, increment, onSnapshot, runTransaction, serverTimestamp, writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import {
  decrementStockInOfflineBatch, decrementStockInTransaction, reconcileExhaustedStock
} from "./stock-utils.js";
import { deductRecipeStock } from "./inventory.js";

const ADMIN_EMAILS = new Set(["akshatrai313@gmail.com"]);
const TABLE_COUNT = 12;
const googleProvider = new GoogleAuthProvider();
let stopTablesListener = null;
let stopMenuListener = null;
let tablesState = {};
let menuItems = MENU_ITEMS.map(item => withDefaults({ ...item, available: true }));
let selectedTable = null;
let activeCategory = "All";
let cart = {};
let customizingItemId = null;
let tablesLoaded = false;
let toastTimer = null;

function withDefaults(item) {
  return {
    ...item,
    station: item.station === "Bar" ? "Bar" : "Kitchen",
    variants: Array.isArray(item.variants) && item.variants.length
      ? item.variants
      : [{ label: "Regular", extraPrice: 0 }],
    addons: Array.isArray(item.addons) ? item.addons : []
  };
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

function formatPrice(value) {
  const amount = Math.round((Number(value) + Number.EPSILON) * 100) / 100;
  return Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
}

function isNetworkUnavailable(error) {
  return ["unavailable", "deadline-exceeded"].includes(error?.code);
}

function updateNetworkStatus() {
  const status = document.getElementById("networkStatus");
  const online = navigator.onLine;
  status.textContent = online ? "Online" : "Offline · queued locally";
  status.classList.toggle("offline", !online);
  status.setAttribute("aria-label", online ? "Online" : "Offline; writes will sync when connected");
}
window.addEventListener("online", updateNetworkStatus);
window.addEventListener("offline", updateNetworkStatus);
updateNetworkStatus();

function showToast(message) {
  const toast = document.getElementById("waiterToast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3000);
}

function stockIsOut(item) {
  return item.available === false || (typeof item.stockCount === "number" && item.stockCount <= 0);
}

function renderTables() {
  const grid = document.getElementById("waiterTableGrid");
  grid.innerHTML = Array.from({ length: TABLE_COUNT }, (_, index) => {
    const number = index + 1;
    const data = tablesState[`table_${number}`] || { status: "free", total: 0 };
    const occupied = data.status === "occupied";
    return `
      <button type="button" class="waiter-table-card ${occupied ? "occupied" : ""}" data-table="${number}">
        <strong>Table ${number}</strong>
        <span class="table-state">${occupied ? "Occupied" : "Free"}</span>
        <span class="waiter-table-total">${occupied ? `₹${formatPrice(Number(data.total) || 0)}` : "Ready"}</span>
      </button>`;
  }).join("");
  document.getElementById("tablePickerStatus").textContent =
    `${Object.values(tablesState).filter(table => table.status === "occupied").length} occupied`;
}

function selectTable(number) {
  selectedTable = number;
  activeCategory = "All";
  cart = {};
  document.getElementById("waiterMenuSearch").value = "";
  document.getElementById("selectedTableTitle").textContent = `Table ${number}`;
  document.getElementById("tablePickerScreen").classList.add("hidden");
  document.getElementById("quickMenuScreen").classList.remove("hidden");
  renderMenu();
  renderCart();
}

function renderCategories() {
  const categories = [...new Set(menuItems.map(item => item.category).filter(Boolean))];
  if (activeCategory !== "All" && !categories.includes(activeCategory)) activeCategory = "All";
  document.getElementById("waiterCategories").innerHTML = ["All", ...categories].map(category => `
    <button type="button" class="category-pill ${category === activeCategory ? "active" : ""}"
      data-category="${escapeHtml(category)}">${escapeHtml(category)}</button>`).join("");
}

function renderMenu() {
  renderCategories();
  const search = document.getElementById("waiterMenuSearch").value.trim().toLowerCase();
  const items = menuItems.filter(item => {
    if (stockIsOut(item)) return false;
    if (activeCategory !== "All" && item.category !== activeCategory) return false;
    return !search || `${item.name} ${item.desc || ""}`.toLowerCase().includes(search);
  });
  const grid = document.getElementById("waiterMenuGrid");
  if (!items.length) {
    grid.innerHTML = `<p class="waiter-message">No available menu items match.</p>`;
    return;
  }
  grid.innerHTML = items.map(item => {
    const variants = item.variants || [];
    const prices = variants.length
      ? `<div class="waiter-variant-prices">${variants.map(variant => `
          <span class="waiter-variant-price">${escapeHtml(variant.label)} — ₹${formatPrice(
            (Number(item.price) || 0) + (Number(variant.extraPrice) || 0)
          )}</span>`).join("")}</div>`
      : `<div class="waiter-variant-prices"><span class="waiter-variant-price">₹${formatPrice(item.price)}</span></div>`;
    return `
      <article class="waiter-menu-card">
        <div>
          <h3>${escapeHtml(item.name)}</h3>
          ${prices}
          ${item.desc ? `<p>${escapeHtml(item.desc)}</p>` : ""}
          ${typeof item.stockCount === "number" ? `<span class="stock-badge">${item.stockCount} left</span>` : ""}
        </div>
        <button type="button" class="add-item-button" data-add-menu-item="${encodeURIComponent(item.id)}"
          aria-label="Customize ${escapeHtml(item.name)}">+</button>
      </article>`;
  }).join("");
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
    id: item.id, name, price, qty: 1, modifiers,
    variant: variant?.label || "", addons: addonNames
  };
  renderCart();
}

function renderCart() {
  const entries = Object.values(cart);
  const quantity = entries.reduce((sum, item) => sum + item.qty, 0);
  const total = entries.reduce((sum, item) => sum + item.price * item.qty, 0);
  document.getElementById("waiterCartBar").classList.toggle("hidden", quantity === 0);
  document.getElementById("waiterCartCount").textContent = `${quantity} item${quantity === 1 ? "" : "s"}`;
  document.getElementById("waiterCartTotal").textContent = `₹${formatPrice(total)}`;
}

function openCustomize(item) {
  customizingItemId = item.id;
  document.getElementById("waiterCustomizeTitle").textContent = `Customize ${item.name}`;
  let html = "";
  if (item.variants.length) {
    html += `<fieldset class="customize-options"><legend>Choose a size</legend>`;
    html += item.variants.map((variant, index) => `
      <label class="customize-option">
        <input type="radio" name="waiterVariant" value="${index}" ${index === 0 ? "checked" : ""} />
        <span>${escapeHtml(variant.label)} — ₹${formatPrice(
          (Number(item.price) || 0) + (Number(variant.extraPrice) || 0)
        )}</span>
      </label>`).join("");
    html += `</fieldset>`;
  }
  if (item.addons.length) {
    html += `<fieldset class="customize-options"><legend>Add-ons (optional)</legend>`;
    html += item.addons.map((addon, index) => `
      <label class="customize-option">
        <input type="checkbox" name="waiterAddon" value="${index}" />
        <span>${escapeHtml(addon.name)} (+₹${formatPrice(addon.price)})</span>
      </label>`).join("");
    html += `</fieldset>`;
  }
  document.getElementById("waiterCustomizeOptions").innerHTML = html;
  updateCustomizeTotal();
  document.getElementById("waiterCustomizeModal").classList.remove("hidden");
}

function updateCustomizeTotal() {
  const item = menuItems.find(entry => entry.id === customizingItemId);
  if (!item) return;
  const variantInput = document.querySelector("input[name='waiterVariant']:checked");
  const variant = variantInput ? item.variants[Number(variantInput.value)] : null;
  const addons = [...document.querySelectorAll("input[name='waiterAddon']:checked")]
    .map(input => item.addons[Number(input.value)]).filter(Boolean);
  const total = (Number(item.price) || 0)
    + (Number(variant?.extraPrice) || 0)
    + addons.reduce((sum, addon) => sum + (Number(addon.price) || 0), 0);
  document.getElementById("waiterAddCustomItemBtn").textContent = `Add to Cart — ₹${formatPrice(total)}`;
}

async function appendOfflineOrder(tableNumber, orderLines) {
  if (!tablesLoaded) throw new Error("Wait for the table list to load before ordering offline.");
  const existing = tablesState[`table_${tableNumber}`] || { items: [], status: "free" };
  const batch = writeBatch(db);
  decrementStockInOfflineBatch(batch, orderLines, menuItems);
  batch.set(doc(db, "tables", `table_${tableNumber}`), {
    tableNumber,
    status: "occupied",
    orderStartedAt: existing.status === "occupied"
      ? existing.orderStartedAt || existing.updatedAt || serverTimestamp()
      : serverTimestamp(),
    customerName: existing.customerName || "",
    customerPhone: existing.customerPhone || "",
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
}

async function sendOrder() {
  const button = document.getElementById("sendWaiterOrderBtn");
  const tableNumber = selectedTable;
  const entries = Object.values(cart);
  if (!tableNumber || !entries.length) return;
  button.disabled = true;
  try {
    const orderedAt = Date.now();
    const orderLines = entries.map(entry => {
      const menuItem = menuItems.find(item => item.id === entry.id);
      if (!menuItem || stockIsOut(menuItem)) throw new Error(`${entry.name} is sold out.`);
      return {
        ...entry,
        addedBy: "Waiter",
        station: menuItem.station || "Kitchen",
        recipe: Array.isArray(menuItem.recipe) ? menuItem.recipe : [],
        status: "pending",
        orderedAt,
        orderItemId: createOrderItemId()
      };
    });

    if (!navigator.onLine) {
      const recipeDeducted = await appendOfflineOrder(tableNumber, orderLines);
      showToast(recipeDeducted
        ? "Order queued offline; it will sync when connection returns."
        : "Order queued; ingredient stock deduction failed. Check inventory.");
    } else {
      try {
        const tableRef = doc(db, "tables", `table_${tableNumber}`);
        await runTransaction(db, async transaction => {
          const snapshot = await transaction.get(tableRef);
          const existing = snapshot.exists() ? snapshot.data() : { items: [], status: "free" };
          await decrementStockInTransaction(transaction, orderLines);
          const items = [...(existing.items || []), ...orderLines];
          transaction.set(tableRef, {
            tableNumber,
            status: "occupied",
            orderStartedAt: existing.status === "occupied"
              ? existing.orderStartedAt || existing.updatedAt || serverTimestamp()
              : serverTimestamp(),
            customerName: existing.customerName || "",
            customerPhone: existing.customerPhone || "",
            mergedFrom: existing.mergedFrom || [],
            items,
            total: items.reduce((sum, item) => sum + item.price * item.qty, 0),
            updatedAt: serverTimestamp()
          });
        });
        try {
          await deductRecipeStock(db, orderLines);
          showToast("Order sent to Table & Kitchen.");
        } catch (recipeError) {
          console.error("Order was placed, but ingredient stock deduction failed.", recipeError);
          showToast("Order sent; ingredient stock deduction failed. Check inventory.");
        }
      } catch (error) {
        if (!isNetworkUnavailable(error)) throw error;
        const recipeDeducted = await appendOfflineOrder(tableNumber, orderLines);
        showToast(recipeDeducted
          ? "Order queued offline; it will sync when connection returns."
          : "Order queued; ingredient stock deduction failed. Check inventory.");
      }
    }

    cart = {};
    renderCart();
    document.getElementById("waiterMenuSearch").value = "";
    renderMenu();
    document.getElementById("quickMenuScreen").classList.add("hidden");
    document.getElementById("tablePickerScreen").classList.remove("hidden");
  } catch (error) {
    console.error("Could not send waiter order.", error);
    showToast(`Could not send order: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

function stopWaiterListeners() {
  stopTablesListener?.();
  stopMenuListener?.();
  stopTablesListener = null;
  stopMenuListener = null;
  tablesState = {};
  tablesLoaded = false;
}

function startWaiterListeners() {
  stopWaiterListeners();
  stopTablesListener = onSnapshot(collection(db, "tables"), snapshot => {
    tablesState = {};
    snapshot.docs.forEach(tableDoc => { tablesState[tableDoc.id] = tableDoc.data(); });
    tablesLoaded = true;
    renderTables();
  }, error => {
    console.error("Waiter table listener failed.", error);
    showToast(`Could not load tables: ${error.message}`);
  });
  stopMenuListener = onSnapshot(collection(db, "menu"), snapshot => {
    menuItems = snapshot.empty
      ? MENU_ITEMS.map(item => withDefaults({ ...item, available: true }))
      : snapshot.docs.map(menuDoc => withDefaults({ id: menuDoc.id, ...menuDoc.data() }));
    reconcileExhaustedStock(menuItems);
    menuItems.sort((first, second) => first.name.localeCompare(second.name));
    renderMenu();
  }, error => {
    console.error("Waiter menu listener failed.", error);
    menuItems = MENU_ITEMS.map(item => withDefaults({ ...item, available: true }));
    renderMenu();
    showToast("Live menu unavailable; showing the starter menu.");
  });
}

document.getElementById("waiterTableGrid").addEventListener("click", event => {
  const button = event.target.closest("[data-table]");
  if (button) selectTable(Number(button.dataset.table));
});
document.getElementById("backToTablesBtn").addEventListener("click", () => {
  document.getElementById("quickMenuScreen").classList.add("hidden");
  document.getElementById("tablePickerScreen").classList.remove("hidden");
  cart = {};
  renderCart();
});
document.getElementById("waiterCategories").addEventListener("click", event => {
  const button = event.target.closest("[data-category]");
  if (!button) return;
  activeCategory = button.dataset.category;
  renderMenu();
});
document.getElementById("waiterMenuSearch").addEventListener("input", renderMenu);
document.getElementById("waiterMenuGrid").addEventListener("click", event => {
  const button = event.target.closest("[data-add-menu-item]");
  if (!button) return;
  const item = menuItems.find(entry => entry.id === decodeURIComponent(button.dataset.addMenuItem));
  if (!item || stockIsOut(item)) return;
  openCustomize(item);
});
document.getElementById("waiterCustomizeOptions").addEventListener("change", updateCustomizeTotal);
document.getElementById("waiterAddCustomItemBtn").addEventListener("click", () => {
  const item = menuItems.find(entry => entry.id === customizingItemId);
  if (!item || stockIsOut(item)) {
    document.getElementById("waiterCustomizeModal").classList.add("hidden");
    showToast("This item is no longer available.");
    return;
  }
  const variantInput = document.querySelector("input[name='waiterVariant']:checked");
  const variant = variantInput ? item.variants[Number(variantInput.value)] : null;
  const addons = [...document.querySelectorAll("input[name='waiterAddon']:checked")]
    .map(input => item.addons[Number(input.value)]).filter(Boolean);
  addToCart(item, variant, addons);
  document.getElementById("waiterCustomizeModal").classList.add("hidden");
});
document.querySelectorAll("[data-close-waiter-modal]").forEach(button => {
  button.addEventListener("click", () => document.getElementById("waiterCustomizeModal").classList.add("hidden"));
});
document.getElementById("waiterCustomizeModal").addEventListener("click", event => {
  if (event.target.id === "waiterCustomizeModal") event.currentTarget.classList.add("hidden");
});
document.getElementById("sendWaiterOrderBtn").addEventListener("click", sendOrder);

document.getElementById("waiterGoogleSignInBtn").addEventListener("click", async event => {
  event.currentTarget.disabled = true;
  document.getElementById("waiterAuthMessage").textContent = "Signing in…";
  try {
    await signInWithPopup(auth, googleProvider);
  } catch (error) {
    console.error("Waiter Google sign-in failed.", error);
    document.getElementById("waiterAuthMessage").textContent = `Google sign-in failed: ${error.message}`;
  } finally {
    event.currentTarget.disabled = false;
  }
});
document.getElementById("waiterEmailSignInForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = document.getElementById("waiterEmailSignInBtn");
  button.disabled = true;
  document.getElementById("waiterAuthMessage").textContent = "Signing in…";
  try {
    await signInWithEmailAndPassword(
      auth,
      document.getElementById("waiterLoginEmail").value.trim(),
      document.getElementById("waiterLoginPassword").value
    );
  } catch (error) {
    console.error("Waiter email sign-in failed.", error);
    document.getElementById("waiterAuthMessage").textContent = `Sign-in failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
});
document.getElementById("waiterSignOutBtn").addEventListener("click", async () => {
  try {
    await signOut(auth);
  } catch (error) {
    console.error("Waiter sign-out failed.", error);
    showToast(`Sign-out failed: ${error.message}`);
  }
});

onAuthStateChanged(auth, async user => {
  const email = user?.email?.trim().toLowerCase();
  const signInScreen = document.getElementById("waiterSignIn");
  const app = document.getElementById("waiterApp");
  if (!user) {
    stopWaiterListeners();
    signInScreen.classList.remove("hidden");
    app.classList.add("hidden");
    return;
  }
  if (!ADMIN_EMAILS.has(email)) {
    stopWaiterListeners();
    document.getElementById("waiterAuthMessage").textContent =
      "This account is not authorized to access Waiter Mode.";
    signInScreen.classList.remove("hidden");
    app.classList.add("hidden");
    try {
      await signOut(auth);
    } catch (error) {
      console.error("Could not sign out the unauthorized waiter account.", error);
      document.getElementById("waiterAuthMessage").textContent += ` Sign-out failed: ${error.message}`;
    }
    return;
  }
  document.getElementById("waiterAuthMessage").textContent = "";
  signInScreen.classList.add("hidden");
  app.classList.remove("hidden");
  if (!stopTablesListener) startWaiterListeners();
});
