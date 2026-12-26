import { db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import {
  addDoc, collection, deleteDoc, doc, onSnapshot, serverTimestamp, setDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const menuCollection = collection(db, "menu");
let menuItems = [];
let menuIsEmpty = false;
let stopMenuListener = null;
let itemToDelete = null;
const menuSubscribers = new Set();

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function notifyMenuSubscribers() {
  menuSubscribers.forEach(callback => callback(menuItems));
}

function renderMenuItems() {
  const body = document.getElementById("menuItemsBody");
  if (!body) return;
  document.getElementById("seedMenuBtn").classList.toggle(
    "hidden",
    !menuIsEmpty || document.getElementById("menuView").classList.contains("hidden")
  );
  if (!menuItems.length) {
    body.innerHTML = `<tr><td colspan="5" class="empty-state">No menu items yet.</td></tr>`;
    return;
  }
  body.innerHTML = menuItems.map(item => `
    <tr>
      <td><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.desc || "")}</small></td>
      <td>${escapeHtml(item.category)}</td>
      <td>₹${Number(item.price) || 0}</td>
      <td>
        <button class="availability-toggle ${item.available === false ? "unavailable" : ""}"
          data-menu-action="toggle" data-id="${encodeURIComponent(item.id)}"
          aria-label="${item.available === false ? "Mark available" : "Mark sold out"}: ${escapeHtml(item.name)}">
          ${item.available === false ? "Sold Out" : "Available"}
        </button>
      </td>
      <td class="menu-row-actions">
        <button class="btn btn-outline btn-sm" data-menu-action="edit" data-id="${encodeURIComponent(item.id)}">Edit</button>
        <button class="btn btn-danger btn-sm" data-menu-action="delete" data-id="${encodeURIComponent(item.id)}">Delete</button>
      </td>
    </tr>`).join("");
}

function parseOptions(text, kind) {
  return text.split("\n").map(line => line.trim()).filter(Boolean).map(line => {
    const match = line.match(/^(.+?)\s*(?:\(\s*\+?\s*₹?\s*(\d+(?:\.\d+)?)\s*\)|:\s*(\d+(?:\.\d+)?))$/);
    if (!match) throw new Error(`Use “Name (+₹price)” for each ${kind}, one per line.`);
    const name = match[1].trim();
    const price = Number(match[2] || match[3]);
    if (!name || !Number.isFinite(price) || price < 0) {
      throw new Error(`Each ${kind} needs a name and a valid non-negative price.`);
    }
    return kind === "variant" ? { label: name, extraPrice: price } : { name, price };
  });
}

function formatOptions(options, labelKey, priceKey) {
  return (options || []).map(option => `${option[labelKey]} (+₹${option[priceKey]})`).join("\n");
}

function resetForm() {
  document.getElementById("menuItemForm").reset();
  document.getElementById("menuItemId").value = "";
  document.getElementById("menuFormTitle").textContent = "Add Menu Item";
  document.getElementById("cancelMenuEditBtn").classList.add("hidden");
}

function editItem(item) {
  document.getElementById("menuItemId").value = item.id;
  document.getElementById("menuName").value = item.name || "";
  const categorySelect = document.getElementById("menuCategory");
  if (![...categorySelect.options].some(option => option.value === item.category)) {
    categorySelect.add(new Option(item.category, item.category));
  }
  categorySelect.value = item.category;
  document.getElementById("menuPrice").value = item.price ?? "";
  document.getElementById("menuDescription").value = item.desc || "";
  document.getElementById("menuVariants").value = formatOptions(item.variants, "label", "extraPrice");
  document.getElementById("menuAddons").value = formatOptions(item.addons, "name", "price");
  document.getElementById("menuFormTitle").textContent = "Edit Menu Item";
  document.getElementById("cancelMenuEditBtn").classList.remove("hidden");
  document.getElementById("menuName").focus();
}

document.getElementById("menuItemForm").addEventListener("submit", async event => {
  event.preventDefault();
  const message = document.getElementById("menuMessage");
  const saveButton = event.currentTarget.querySelector("button[type=submit]");
  saveButton.disabled = true;
  message.textContent = "";
  try {
    const id = document.getElementById("menuItemId").value;
    const existing = menuItems.find(item => item.id === id);
    const price = Number(document.getElementById("menuPrice").value);
    if (!Number.isFinite(price) || price < 0) throw new Error("Enter a valid non-negative base price.");
    const item = {
      name: document.getElementById("menuName").value.trim(),
      category: document.getElementById("menuCategory").value,
      price,
      desc: document.getElementById("menuDescription").value.trim(),
      available: existing ? existing.available !== false : true,
      variants: parseOptions(document.getElementById("menuVariants").value, "variants"),
      addons: parseOptions(document.getElementById("menuAddons").value, "add-ons"),
      updatedAt: serverTimestamp()
    };
    if (!item.name) throw new Error("Enter a menu item name.");
    if (id) await setDoc(doc(db, "menu", id), item);
    else await addDoc(menuCollection, item);
    resetForm();
    message.textContent = "Menu item saved.";
  } catch (error) {
    console.error("Could not save menu item.", error);
    message.textContent = error.message || "Could not save menu item.";
  } finally {
    saveButton.disabled = false;
  }
});

document.getElementById("cancelMenuEditBtn").addEventListener("click", resetForm);
document.getElementById("menuItemsBody").addEventListener("click", async event => {
  const button = event.target.closest("[data-menu-action]");
  if (!button) return;
  const id = decodeURIComponent(button.dataset.id);
  const item = menuItems.find(entry => entry.id === id);
  if (!item) return;
  if (button.dataset.menuAction === "edit") {
    editItem(item);
    return;
  }
  if (button.dataset.menuAction === "delete") {
    itemToDelete = id;
    document.getElementById("deleteMenuPrompt").textContent = `Delete “${item.name}” from the menu?`;
    document.getElementById("deleteMenuModal").classList.remove("hidden");
    return;
  }
  if (button.dataset.menuAction === "toggle") {
    button.disabled = true;
    try {
      await setDoc(doc(db, "menu", id), {
        available: item.available === false,
        updatedAt: serverTimestamp()
      }, { merge: true });
    } catch (error) {
      console.error("Could not update menu availability.", error);
      document.getElementById("menuMessage").textContent = `Availability update failed: ${error.message}`;
    } finally {
      button.disabled = false;
    }
  }
});

document.getElementById("confirmDeleteMenuBtn").addEventListener("click", async event => {
  if (!itemToDelete) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await deleteDoc(doc(db, "menu", itemToDelete));
    document.getElementById("deleteMenuModal").classList.add("hidden");
    document.getElementById("menuMessage").textContent = "Menu item deleted.";
    itemToDelete = null;
  } catch (error) {
    console.error("Could not delete menu item.", error);
    document.getElementById("menuMessage").textContent = `Delete failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
});

document.getElementById("seedMenuBtn").addEventListener("click", async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await Promise.all(MENU_ITEMS.map(item => setDoc(doc(db, "menu", item.id), {
      name: item.name, category: item.category, price: item.price, desc: item.desc,
      available: true, variants: [], addons: [], updatedAt: serverTimestamp()
    })));
    document.getElementById("menuMessage").textContent = "Starter menu imported.";
  } catch (error) {
    console.error("Could not import starter menu.", error);
    document.getElementById("menuMessage").textContent = `Import failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
});

document.addEventListener("dashboard:view", event => {
  if (event.detail === "menuView") renderMenuItems();
});

export function subscribeMenu(callback) {
  menuSubscribers.add(callback);
  callback(menuItems);
  return () => menuSubscribers.delete(callback);
}

export function startMenuManager() {
  stopMenuManager();
  stopMenuListener = onSnapshot(menuCollection, snapshot => {
    menuIsEmpty = snapshot.empty;
    menuItems = snapshot.docs.map(menuDoc => ({ id: menuDoc.id, ...menuDoc.data() }));
    menuItems.sort((a, b) => a.name.localeCompare(b.name));
    notifyMenuSubscribers();
    if (!document.getElementById("menuView").classList.contains("hidden")) renderMenuItems();
  }, error => {
    console.error("Menu listener failed.", error);
    document.getElementById("menuMessage").textContent = `Could not load menu: ${error.message}`;
  });
}

export function stopMenuManager() {
  stopMenuListener?.();
  stopMenuListener = null;
  menuSubscribers.clear();
}
