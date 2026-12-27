import { db } from "./firebase-config.js";
import { MENU_ITEMS } from "./menu-data.js";
import {
  addDoc, collection, deleteDoc, doc, onSnapshot, serverTimestamp, setDoc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { reconcileExhaustedStock } from "./stock-utils.js";
import { subscribeInventory } from "./inventory.js";

const menuCollection = collection(db, "menu");
let menuItems = [];
let menuIsEmpty = false;
let stopMenuListener = null;
let itemToDelete = null;
let draftVariants = [];
let draftAddons = [];
let draftRecipe = [];
let ingredients = [];
let stopInventorySubscription = null;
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
      <td><strong>${escapeHtml(item.name)}</strong>
        <span class="station-badge ${item.station === "Bar" ? "bar-station" : ""}">${item.station === "Bar" ? "Bar" : "Kitchen"}</span>
        ${typeof item.stockCount === "number" ? `<span class="stock-badge">${Math.max(0, item.stockCount)} left</span>` : ""}
        <small>${escapeHtml(item.desc || "")}</small>
      </td>
      <td>${escapeHtml(item.category)}</td>
      <td>₹${Number(item.price) || 0}</td>
      <td>
        <button class="availability-toggle ${item.available === false || (typeof item.stockCount === "number" && item.stockCount <= 0) ? "unavailable" : ""}"
          ${typeof item.stockCount === "number" && item.stockCount <= 0 ? "disabled" : ""}
          data-menu-action="toggle" data-id="${encodeURIComponent(item.id)}"
          aria-label="${typeof item.stockCount === "number" && item.stockCount <= 0 ? "Out of stock" : item.available === false ? "Mark available" : "Mark sold out"}: ${escapeHtml(item.name)}">
          ${typeof item.stockCount === "number" && item.stockCount <= 0 ? "Out of Stock" : item.available === false ? "Sold Out" : "Available"}
        </button>
      </td>
      <td class="menu-row-actions">
        <button class="btn btn-outline btn-sm" data-menu-action="edit" data-id="${encodeURIComponent(item.id)}">Edit</button>
        <button class="btn btn-danger btn-sm" data-menu-action="delete" data-id="${encodeURIComponent(item.id)}">Delete</button>
      </td>
    </tr>`).join("");
}

function renderOptionList(kind) {
  const isVariant = kind === "variant";
  const options = isVariant ? draftVariants : draftAddons;
  const list = document.getElementById(isVariant ? "variantList" : "addonList");
  list.innerHTML = options.map((option, index) => {
    const name = isVariant ? option.label : option.name;
    const price = option.price;
    const priceLabel = isVariant ? `₹${price}` : `+₹${price}`;
    return `<li><span>${escapeHtml(name)} ${priceLabel}</span>
      <button class="btn btn-outline btn-sm" type="button" data-option-kind="${kind}"
        data-option-index="${index}" aria-label="Remove ${escapeHtml(name)}">Remove</button></li>`;
  }).join("");
}

function renderRecipeBuilder() {
  const select = document.getElementById("recipeIngredientSelect");
  if (!select) return;
  select.innerHTML = `<option value="">Select ingredient</option>${ingredients.map(ingredient => `
    <option value="${escapeHtml(ingredient.id)}">${escapeHtml(ingredient.name)} (${escapeHtml(ingredient.unit)})</option>
  `).join("")}`;
  document.getElementById("recipeList").innerHTML = draftRecipe.map((recipe, index) => `
    <li>
      <span>${escapeHtml(recipe.ingredientName)} — ${escapeHtml(recipe.qtyUsed)} ${escapeHtml(recipe.unit)}</span>
      <button class="btn btn-outline btn-sm" type="button" data-recipe-index="${index}"
        aria-label="Remove ${escapeHtml(recipe.ingredientName)}">Remove</button>
    </li>`).join("");
}

function addRecipeIngredient() {
  const select = document.getElementById("recipeIngredientSelect");
  const qtyInput = document.getElementById("recipeQtyUsed");
  const ingredient = ingredients.find(entry => entry.id === select.value);
  const qtyUsed = Number(qtyInput.value);
  const message = document.getElementById("menuMessage");
  if (!ingredient || qtyInput.value === "" || !Number.isFinite(qtyUsed) || qtyUsed <= 0) {
    message.textContent = "Choose an ingredient and enter a quantity greater than zero.";
    return;
  }
  if (draftRecipe.some(recipe => recipe.ingredientId === ingredient.id)) {
    message.textContent = "That ingredient is already in this recipe.";
    return;
  }
  draftRecipe.push({
    ingredientId: ingredient.id,
    ingredientName: ingredient.name,
    unit: ingredient.unit,
    qtyUsed
  });
  select.value = "";
  qtyInput.value = "";
  message.textContent = "";
  renderRecipeBuilder();
}

function addOption(kind) {
  const isVariant = kind === "variant";
  const nameInput = document.getElementById(isVariant ? "variantLabel" : "addonName");
  const priceInput = document.getElementById(isVariant ? "variantPrice" : "addonPrice");
  const name = nameInput.value.trim();
  const price = Number(priceInput.value);
  const message = document.getElementById("menuMessage");
  if (!name || priceInput.value === "" || !Number.isFinite(price) || price < 0) {
    message.textContent = `Enter a name and a valid non-negative ${isVariant ? "variant" : "add-on"} price.`;
    return;
  }
  if (isVariant) draftVariants.push({ label: name, price });
  else draftAddons.push({ name, price });
  nameInput.value = "";
  priceInput.value = "";
  message.textContent = "";
  renderOptionList(kind);
  nameInput.focus();
}

function resetForm() {
  document.getElementById("menuItemForm").reset();
  document.getElementById("menuItemId").value = "";
  document.getElementById("menuFormTitle").textContent = "Add Menu Item";
  document.getElementById("cancelMenuEditBtn").classList.add("hidden");
  draftVariants = [];
  draftAddons = [];
  draftRecipe = [];
  renderOptionList("variant");
  renderOptionList("addon");
  renderRecipeBuilder();
}

function editItem(item) {
  document.getElementById("menuItemId").value = item.id;
  document.getElementById("menuName").value = item.name || "";
  const categorySelect = document.getElementById("menuCategory");
  if (![...categorySelect.options].some(option => option.value === item.category)) {
    categorySelect.add(new Option(item.category, item.category));
  }
  categorySelect.value = item.category;
  document.getElementById("menuStation").value = item.station === "Bar" ? "Bar" : "Kitchen";
  document.getElementById("menuDescription").value = item.desc || "";
  document.getElementById("menuStockCount").value =
    typeof item.stockCount === "number" ? String(Math.max(0, item.stockCount)) : "";
  const savedVariants = Array.isArray(item.variants) ? item.variants : [];
  draftVariants = savedVariants.length ? savedVariants.map(variant => ({
    label: variant.label,
    price: (Number(item.price) || 0) + (Number(variant.extraPrice) || 0)
  })) : [{ label: "Regular", price: Number(item.price) || 0 }];
  draftAddons = Array.isArray(item.addons) ? item.addons.map(addon => ({ ...addon })) : [];
  draftRecipe = Array.isArray(item.recipe)
    ? item.recipe.filter(recipe => recipe.ingredientId && Number(recipe.qtyUsed) > 0).map(recipe => ({ ...recipe }))
    : [];
  renderOptionList("variant");
  renderOptionList("addon");
  renderRecipeBuilder();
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
    const stockValue = document.getElementById("menuStockCount").value;
    const stockCount = stockValue === "" ? null : Number(stockValue);
    if (stockCount !== null && (!Number.isInteger(stockCount) || stockCount < 0)) {
      throw new Error("Stock quantity must be a non-negative whole number, or blank for unlimited.");
    }
    if (!draftVariants.length) throw new Error("Add at least one variant with its exact selling price.");
    if (draftVariants.some(variant =>
      !variant.label.trim() || !Number.isFinite(Number(variant.price)) || Number(variant.price) < 0
    )) {
      throw new Error("Every variant needs a name and a valid non-negative exact price.");
    }
    const price = Number(draftVariants[0].price);
    const item = {
      name: document.getElementById("menuName").value.trim(),
      category: document.getElementById("menuCategory").value,
      station: document.getElementById("menuStation").value || "Kitchen",
      stockCount,
      price,
      desc: document.getElementById("menuDescription").value.trim(),
      available: stockCount === 0
        ? false
        : existing
          ? typeof existing.stockCount === "number" && existing.stockCount <= 0
            ? true
            : existing.available !== false
          : true,
      variants: draftVariants.map(variant => ({
        label: variant.label,
        extraPrice: Math.round((variant.price - price + Number.EPSILON) * 100) / 100
      })),
      addons: draftAddons,
      recipe: draftRecipe.map(recipe => ({ ...recipe })),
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

document.getElementById("addVariantBtn").addEventListener("click", () => addOption("variant"));
document.getElementById("addAddonBtn").addEventListener("click", () => addOption("addon"));
document.getElementById("addRecipeIngredientBtn").addEventListener("click", addRecipeIngredient);
document.getElementById("recipeList").addEventListener("click", event => {
  const button = event.target.closest("[data-recipe-index]");
  if (!button) return;
  draftRecipe.splice(Number(button.dataset.recipeIndex), 1);
  renderRecipeBuilder();
});
[
  ["variantLabel", "variant"], ["variantPrice", "variant"],
  ["addonName", "addon"], ["addonPrice", "addon"]
].forEach(([inputId, kind]) => {
  document.getElementById(inputId).addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      addOption(kind);
    }
  });
});
document.querySelectorAll(".option-list").forEach(list => {
  list.addEventListener("click", event => {
    const button = event.target.closest("[data-option-index]");
    if (!button) return;
    const options = button.dataset.optionKind === "variant" ? draftVariants : draftAddons;
    options.splice(Number(button.dataset.optionIndex), 1);
    renderOptionList(button.dataset.optionKind);
  });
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
    if (typeof item.stockCount === "number" && item.stockCount <= 0) {
      document.getElementById("menuMessage").textContent = "Restock this item before marking it available.";
      return;
    }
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
      station: "Kitchen", stockCount: null, available: true, variants: [{ label: "Regular", extraPrice: 0 }],
      addons: [], updatedAt: serverTimestamp()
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
  stopInventorySubscription = subscribeInventory(items => {
    ingredients = items;
    renderRecipeBuilder();
  });
  stopMenuListener = onSnapshot(menuCollection, snapshot => {
    menuIsEmpty = snapshot.empty;
    menuItems = snapshot.docs.map(menuDoc => ({ id: menuDoc.id, ...menuDoc.data() }));
    reconcileExhaustedStock(menuItems);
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
  stopInventorySubscription?.();
  stopInventorySubscription = null;
  menuSubscribers.clear();
}
