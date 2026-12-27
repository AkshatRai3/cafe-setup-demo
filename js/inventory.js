import { db as defaultDb } from "./firebase-config.js";
import {
  collection, doc, increment, onSnapshot, serverTimestamp, writeBatch
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const inventoryCollection = collection(defaultDb, "inventory");
let inventoryItems = [];
let stopInventoryListener = null;
const inventorySubscribers = new Set();

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function inventoryStatus(item) {
  const currentStock = Number(item.currentStock) || 0;
  const minStock = Number(item.minStock) || 0;
  if (currentStock <= 0) return { label: "Out of Stock", className: "out" };
  if (currentStock <= minStock) return { label: "Low Stock", className: "low" };
  return { label: "OK", className: "ok" };
}

function notifyInventorySubscribers() {
  inventorySubscribers.forEach(callback => callback(inventoryItems));
}

function renderInventory() {
  const body = document.getElementById("inventoryItemsBody");
  if (!body) return;
  const lowStockCount = inventoryItems.filter(item => inventoryStatus(item).label !== "OK").length;
  const countPill = document.getElementById("inventoryLowStockCount");
  countPill.textContent = String(lowStockCount);
  countPill.classList.toggle("hidden", lowStockCount === 0);

  if (!inventoryItems.length) {
    body.innerHTML = `<tr><td colspan="6" class="empty-state">No ingredients added yet.</td></tr>`;
    return;
  }
  body.innerHTML = inventoryItems.map(item => {
    const status = inventoryStatus(item);
    return `
      <tr>
        <td><strong>${escapeHtml(item.name)}</strong></td>
        <td>${escapeHtml(item.unit)}</td>
        <td>${escapeHtml(item.currentStock)}</td>
        <td>${escapeHtml(item.minStock)}</td>
        <td><span class="inventory-status ${status.className}">${status.label}</span></td>
        <td class="inventory-row-actions">
          <button class="btn btn-outline btn-sm" data-inventory-action="restock"
            data-id="${escapeHtml(item.id)}">+ Add Stock</button>
          <button class="btn btn-outline btn-sm" data-inventory-action="wastage"
            data-id="${escapeHtml(item.id)}">Log Wastage</button>
          <button class="btn btn-outline btn-sm" data-inventory-action="edit"
            data-id="${escapeHtml(item.id)}">Edit</button>
        </td>
      </tr>`;
  }).join("");
}

function showInventoryMessage(message, isError = false) {
  const element = document.getElementById("inventoryMessage");
  if (!element) return;
  element.textContent = message;
  element.classList.toggle("error-message", isError);
}

function addInventoryLog(batch, ingredient, change, reason, note = "") {
  const logRef = doc(collection(defaultDb, "inventory_logs"));
  batch.set(logRef, {
    ingredientId: ingredient.id,
    ingredientName: ingredient.name,
    change,
    unit: ingredient.unit,
    reason,
    ...(note ? { note } : {}),
    createdAt: serverTimestamp()
  });
}

function resetInventoryForm() {
  const form = document.getElementById("inventoryForm");
  if (!form) return;
  form.reset();
  document.getElementById("inventoryItemId").value = "";
  document.getElementById("ingredientMinStock").value = "0";
  document.getElementById("inventoryFormTitle").textContent = "Add Ingredient";
  document.getElementById("cancelInventoryEditBtn").classList.add("hidden");
}

function editInventoryItem(item) {
  document.getElementById("inventoryItemId").value = item.id;
  document.getElementById("ingredientName").value = item.name || "";
  document.getElementById("ingredientUnit").value = item.unit || "g";
  document.getElementById("ingredientCurrentStock").value = String(Number(item.currentStock) || 0);
  document.getElementById("ingredientMinStock").value = String(Number(item.minStock) || 0);
  document.getElementById("inventoryFormTitle").textContent = "Edit Ingredient";
  document.getElementById("cancelInventoryEditBtn").classList.remove("hidden");
  document.getElementById("ingredientName").focus();
}

async function saveInventoryItem(event) {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button[type='submit']");
  button.disabled = true;
  showInventoryMessage("");
  try {
    const id = document.getElementById("inventoryItemId").value;
    const name = document.getElementById("ingredientName").value.trim();
    const unit = document.getElementById("ingredientUnit").value;
    const currentStock = Number(document.getElementById("ingredientCurrentStock").value);
    const minStock = Number(document.getElementById("ingredientMinStock").value);
    if (!name || !Number.isFinite(currentStock) || currentStock < 0
      || !Number.isFinite(minStock) || minStock < 0) {
      throw new Error("Enter a name and valid non-negative stock quantities.");
    }

    const previous = inventoryItems.find(item => item.id === id);
    const ref = id ? doc(defaultDb, "inventory", id) : doc(inventoryCollection);
    const ingredient = { id: ref.id, name, unit, currentStock, minStock };
    const batch = writeBatch(defaultDb);
    const change = currentStock - (Number(previous?.currentStock) || 0);
    if (previous) {
      const update = { name, unit, minStock, updatedAt: serverTimestamp() };
      if (change !== 0) update.currentStock = increment(change);
      batch.update(ref, update);
    } else {
      batch.set(ref, { name, unit, currentStock, minStock, updatedAt: serverTimestamp() });
    }
    if (change !== 0) addInventoryLog(batch, ingredient, change, "Adjustment");
    await batch.commit();
    resetInventoryForm();
    showInventoryMessage(previous ? "Ingredient updated." : "Ingredient added.");
  } catch (error) {
    console.error("Could not save ingredient.", error);
    showInventoryMessage(error.message || "Could not save ingredient.", true);
  } finally {
    button.disabled = false;
  }
}

async function changeInventory(item, change, reason, note = "") {
  const batch = writeBatch(defaultDb);
  batch.update(doc(defaultDb, "inventory", item.id), {
    currentStock: increment(change),
    updatedAt: serverTimestamp()
  });
  addInventoryLog(batch, item, change, reason, note);
  await batch.commit();
}

async function promptForStockChange(item, reason) {
  const isRestock = reason === "Restock";
  const amountText = window.prompt(
    `${isRestock ? "Add" : "Subtract"} how much ${item.unit} for ${item.name}?`,
    ""
  );
  if (amountText === null) return;
  const amount = Number(amountText);
  if (!Number.isFinite(amount) || amount <= 0) {
    showInventoryMessage("Enter a quantity greater than zero.", true);
    return;
  }
  let note = "";
  if (!isRestock) {
    const noteInput = window.prompt("Add a short wastage note (spilled, expired, etc.):", "");
    if (noteInput === null) return;
    note = noteInput.trim();
    if (!note) {
      showInventoryMessage("Enter a note to log wastage.", true);
      return;
    }
  }
  try {
    await changeInventory(item, isRestock ? amount : -amount, reason, note);
    showInventoryMessage(isRestock ? "Restock recorded." : "Wastage recorded.");
  } catch (error) {
    console.error(`Could not record ${reason.toLowerCase()}.`, error);
    showInventoryMessage(`Could not record ${reason.toLowerCase()}: ${error.message}`, true);
  }
}

function csvCell(value) {
  const text = String(value ?? "");
  const safeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
}

function exportInventoryCsv() {
  if (!inventoryItems.length) {
    showInventoryMessage("There are no ingredients to export.", true);
    return;
  }
  const rows = [
    ["Ingredient", "Unit", "Current Stock", "Minimum Stock", "Status"],
    ...inventoryItems.map(item => [
      item.name, item.unit, item.currentStock, item.minStock, inventoryStatus(item).label
    ])
  ];
  const csv = rows.map(row => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  const now = new Date();
  const localDate = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")
  ].join("-");
  link.href = url;
  link.download = `rai-solutions-inventory-${localDate}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export async function deductRecipeStock(db, items) {
  const ingredientTotals = new Map();
  items.forEach(item => {
    const orderQty = Number(item.qty);
    if (!Number.isFinite(orderQty) || orderQty <= 0 || !Array.isArray(item.recipe)) return;
    item.recipe.forEach(recipe => {
      const qtyUsed = Number(recipe.qtyUsed);
      if (!recipe.ingredientId || !Number.isFinite(qtyUsed) || qtyUsed <= 0) return;
      ingredientTotals.set(
        recipe.ingredientId,
        (ingredientTotals.get(recipe.ingredientId) || 0) + qtyUsed * orderQty
      );
    });
  });
  if (!ingredientTotals.size) return true;

  const batch = writeBatch(db);
  ingredientTotals.forEach((usedQty, ingredientId) => {
    batch.update(doc(db, "inventory", ingredientId), {
      currentStock: increment(-usedQty),
      updatedAt: serverTimestamp()
    });
  });
  await batch.commit();
  return true;
}

export function subscribeInventory(callback) {
  inventorySubscribers.add(callback);
  callback(inventoryItems);
  return () => inventorySubscribers.delete(callback);
}

export function startInventoryManager() {
  stopInventoryManager();
  stopInventoryListener = onSnapshot(inventoryCollection, snapshot => {
    inventoryItems = snapshot.docs.map(inventoryDoc => ({
      id: inventoryDoc.id,
      ...inventoryDoc.data()
    })).sort((first, second) => first.name.localeCompare(second.name));
    renderInventory();
    notifyInventorySubscribers();
  }, error => {
    console.error("Inventory listener failed.", error);
    showInventoryMessage(`Could not load inventory: ${error.message}`, true);
  });
}

export function stopInventoryManager() {
  stopInventoryListener?.();
  stopInventoryListener = null;
  inventoryItems = [];
  notifyInventorySubscribers();
  inventorySubscribers.clear();
}

const inventoryForm = document.getElementById("inventoryForm");
if (inventoryForm) {
  inventoryForm.addEventListener("submit", saveInventoryItem);
  document.getElementById("cancelInventoryEditBtn").addEventListener("click", resetInventoryForm);
  document.getElementById("inventoryItemsBody").addEventListener("click", event => {
    const button = event.target.closest("[data-inventory-action]");
    if (!button) return;
    const item = inventoryItems.find(entry => entry.id === button.dataset.id);
    if (!item) return;
    if (button.dataset.inventoryAction === "edit") editInventoryItem(item);
    else if (button.dataset.inventoryAction === "restock") promptForStockChange(item, "Restock");
    else if (button.dataset.inventoryAction === "wastage") promptForStockChange(item, "Wastage");
  });
  document.getElementById("exportInventoryCsvBtn").addEventListener("click", exportInventoryCsv);
  document.addEventListener("dashboard:view", event => {
    if (event.detail === "inventoryView") renderInventory();
  });
}
