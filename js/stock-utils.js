import { db } from "./firebase-config.js";
import {
  doc, increment, runTransaction
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

function requestedQuantities(items) {
  const quantities = new Map();
  items.forEach(item => {
    if (!item.id) return;
    quantities.set(item.id, (quantities.get(item.id) || 0) + Math.max(0, Number(item.qty) || 0));
  });
  return quantities;
}

export async function decrementStockInTransaction(transaction, items) {
  const quantities = requestedQuantities(items);
  const entries = [...quantities.entries()];
  const refs = entries.map(([id]) => doc(db, "menu", id));
  const snapshots = await Promise.all(refs.map(ref => transaction.get(ref)));
  const updates = [];

  snapshots.forEach((snapshot, index) => {
    if (!snapshot.exists()) return;
    const data = snapshot.data();
    const [id, quantity] = entries[index];
    if (data.available === false) throw new Error(`${data.name || "This item"} is sold out.`);
    if (typeof data.stockCount !== "number" || !Number.isFinite(data.stockCount)) return;
    if (data.stockCount < quantity) {
      throw new Error(`Only ${Math.max(0, data.stockCount)} ${data.name || "item"}${data.stockCount === 1 ? "" : "s"} left.`);
    }
    const remaining = data.stockCount - quantity;
    updates.push({
      ref: refs[index],
      data: remaining <= 0
        ? { stockCount: 0, available: false }
        : { stockCount: increment(-quantity) }
    });
  });

  updates.forEach(({ ref, data }) => transaction.update(ref, data));
}

export function decrementStockInOfflineBatch(batch, items, menuItems) {
  const quantities = requestedQuantities(items);
  quantities.forEach((quantity, id) => {
    const cachedItem = menuItems.find(item => item.id === id);
    if (!cachedItem) return;
    if (cachedItem.available === false) throw new Error(`${cachedItem.name || "This item"} is sold out.`);
    if (typeof cachedItem.stockCount !== "number" || !Number.isFinite(cachedItem.stockCount)) return;
    if (cachedItem.stockCount < quantity) {
      throw new Error(`Only ${Math.max(0, cachedItem.stockCount)} ${cachedItem.name || "item"}${cachedItem.stockCount === 1 ? "" : "s"} left.`);
    }
    const remaining = cachedItem.stockCount - quantity;
    batch.update(doc(db, "menu", id), remaining <= 0
      ? { stockCount: 0, available: false }
      : { stockCount: increment(-quantity) });
  });
}

export function reconcileExhaustedStock(menuItems) {
  menuItems.forEach(item => {
    if (typeof item.stockCount !== "number" || item.stockCount > 0
      || (item.stockCount === 0 && item.available === false)) return;
    const ref = doc(db, "menu", item.id);
    runTransaction(db, async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) return;
      const current = snapshot.data();
      if (typeof current.stockCount === "number" && current.stockCount <= 0
        && (current.stockCount !== 0 || current.available !== false)) {
        transaction.update(ref, { stockCount: 0, available: false });
      }
    }).catch(error => console.error(`Could not mark ${item.name || "menu item"} sold out.`, error));
  });
}
