import { auth, db } from "./firebase-config.js";
import {
  GoogleAuthProvider, onAuthStateChanged, signInWithEmailAndPassword,
  signInWithPopup, signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  collection, doc, onSnapshot, runTransaction, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

const ADMIN_EMAILS = new Set(["akshatrai313@gmail.com"]);
const signInScreen = document.getElementById("kdsSignIn");
const kdsApp = document.getElementById("kdsApp");
const authMessage = document.getElementById("kdsAuthMessage");
const liveMessage = document.getElementById("kdsLiveMessage");
const ordersElement = document.getElementById("kdsOrders");
const stationFilters = [...document.querySelectorAll(".station-filter")];
const googleProvider = new GoogleAuthProvider();
let activeStation = loadStation();
let tablesState = {};
let stopTablesListener = null;
let clockTimer = null;
let renderTimer = null;
let initialLoadComplete = false;
let knownItemKeys = new Set();
let soundEnabled = true;
let audioContext = null;
let toastTimer = null;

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

function loadStation() {
  try {
    const savedStation = localStorage.getItem("kdsStation");
    return ["All", "Kitchen", "Bar"].includes(savedStation) ? savedStation : "All";
  } catch (error) {
    console.warn("Could not load the saved KDS station.", error);
    return "All";
  }
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function timestampMillis(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value?.toMillis) return value.toMillis();
  if (value?.toDate) return value.toDate().getTime();
  const parsed = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function itemStation(item) {
  return item.station === "Bar" ? "Bar" : "Kitchen";
}

function itemStatus(item) {
  return ["pending", "preparing", "ready"].includes(item.status) ? item.status : "pending";
}

function itemIdentity(item) {
  return JSON.stringify([
    item.id || "", item.name || "", item.addedBy || "",
    Number(item.price) || 0, timestampMillis(item.orderedAt), item.modifiers || ""
  ]);
}

function setStation(station) {
  activeStation = station;
  stationFilters.forEach(button => button.classList.toggle("active", button.dataset.station === station));
  try {
    localStorage.setItem("kdsStation", station);
  } catch (error) {
    console.warn("Could not save the selected KDS station.", error);
  }
  renderOrders();
}

function matchesStation(item) {
  return activeStation === "All" || itemStation(item) === activeStation;
}

function showToast(message) {
  const toast = document.getElementById("kdsToast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3500);
}

function unlockChimeAudio() {
  try {
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) return;
    audioContext ||= new AudioContextConstructor();
    audioContext.resume().catch(error => console.warn("Could not enable the kitchen chime.", error));
  } catch (error) {
    console.warn("Could not initialize the kitchen chime.", error);
  }
}

function playChime() {
  if (!soundEnabled) return;
  try {
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextConstructor) return;
    audioContext ||= new AudioContextConstructor();
    audioContext.resume().then(() => {
      const startAt = audioContext.currentTime;
      [660, 880].forEach((frequency, index) => {
        const oscillator = audioContext.createOscillator();
        const gain = audioContext.createGain();
        const start = startAt + index * 0.1;
        oscillator.frequency.setValueAtTime(frequency, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.12, start + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.32);
        oscillator.connect(gain);
        gain.connect(audioContext.destination);
        oscillator.start(start);
        oscillator.stop(start + 0.34);
      });
    }).catch(error => console.warn("Could not play the kitchen chime.", error));
  } catch (error) {
    console.warn("Could not initialize the kitchen chime.", error);
  }
}

function renderClock() {
  document.getElementById("liveClock").textContent = new Date().toLocaleTimeString([], {
    hour: "numeric", minute: "2-digit", second: "2-digit"
  });
}

function getElapsedMinutes(items, tableData) {
  const itemTimes = items.map(({ item }) => timestampMillis(item.orderedAt)).filter(Number.isFinite);
  const oldestTime = itemTimes.length
    ? Math.min(...itemTimes)
    : timestampMillis(tableData.updatedAt);
  return oldestTime === null ? 0 : Math.max(0, Math.floor((Date.now() - oldestTime) / 60000));
}

function elapsedLabel(minutes) {
  return minutes < 1 ? "Just now" : `${minutes}m ago`;
}

function itemDetails(item) {
  const details = [];
  const modifiers = item.modifiers
    || [item.variant, ...(Array.isArray(item.addons) ? item.addons : [])].filter(Boolean).join(", ");
  if (modifiers && !String(item.name || "").includes(modifiers)) details.push(modifiers);
  if (Array.isArray(item.notes)) details.push(...item.notes.filter(Boolean));
  else if (item.notes) details.push(item.notes);
  return details.map(escapeHtml).join(" · ");
}

function renderOrders() {
  renderClock();
  const orders = [];
  let pendingQuantity = 0;

  Object.entries(tablesState).forEach(([tableId, tableData]) => {
    if (tableData.status !== "occupied" || !Array.isArray(tableData.items)) return;
    const occurrences = new Map();
    const items = tableData.items.map((item, index) => {
      const identity = item.orderItemId ? `id:${item.orderItemId}` : `legacy:${itemIdentity(item)}`;
      const occurrence = occurrences.get(identity) || 0;
      occurrences.set(identity, occurrence + 1);
      return { item, index, occurrence, identity };
    }).filter(({ item }) => matchesStation(item) && itemStatus(item) !== "ready");
    if (!items.length) return;

    items.forEach(({ item }) => {
      if (itemStatus(item) === "pending") pendingQuantity += Math.max(1, Number(item.qty) || 1);
    });
    const elapsed = getElapsedMinutes(items, tableData);
    const tableNumber = Number(tableId.replace("table_", "")) || tableData.tableNumber;
    orders.push({ tableId, tableNumber, tableData, items, elapsed });
  });

  orders.sort((first, second) =>
    second.elapsed - first.elapsed || Number(first.tableNumber) - Number(second.tableNumber)
  );
  document.getElementById("pendingCount").textContent =
    `${pendingQuantity} pending ${pendingQuantity === 1 ? "item" : "items"}`;
  if (!orders.length) {
    ordersElement.innerHTML = `<p class="kds-empty">No active orders for ${activeStation === "Bar" ? "Bar / Beverages" : activeStation}.</p>`;
    return;
  }
  ordersElement.innerHTML = orders.map(order => {
    const ageClass = order.elapsed >= 15 ? "wait-critical" : order.elapsed >= 10 ? "wait-warning" : "";
    const rows = order.items.map(({ item, index, occurrence, identity }) => {
      const status = itemStatus(item);
      const nextStatus = status === "pending" ? "preparing" : "ready";
      const actionLabel = status === "pending" ? "Start" : "Mark Ready";
      const details = itemDetails(item);
      const signature = encodeURIComponent(itemIdentity(item));
      return `
        <li class="kds-item">
          <div class="kds-item-main">
            <div class="kds-item-title">
              <span class="kds-quantity">${Math.max(1, Number(item.qty) || 1)}×</span>
              <strong>${escapeHtml(item.name || "Menu item")}</strong>
            </div>
            ${details ? `<p class="kds-item-detail">${details}</p>` : ""}
            <div class="kds-item-meta">
              <span class="kds-station-tag">${itemStation(item) === "Bar" ? "Bar / Beverages" : "Kitchen"}</span>
              <span class="kds-status ${status}">${status === "preparing" ? "Preparing" : "Pending"}</span>
            </div>
          </div>
          <button type="button" class="kds-item-action ${status === "pending" ? "start" : ""}"
            data-kds-action="advance" data-table-id="${escapeHtml(order.tableId)}"
            data-index="${index}" data-occurrence="${occurrence}"
            data-order-item-id="${escapeHtml(item.orderItemId || "")}"
            data-identity="${signature}" data-next-status="${nextStatus}">
            ${actionLabel}
          </button>
        </li>`;
    }).join("");
    return `
      <article class="kds-card ${ageClass}">
        <header class="kds-card-header">
          <div>
            <h2>Table ${escapeHtml(order.tableNumber)}</h2>
            <p>${order.items.length} active ${order.items.length === 1 ? "item" : "items"}</p>
          </div>
          <span class="kds-elapsed">${elapsedLabel(order.elapsed)}</span>
        </header>
        <ul class="kds-item-list">${rows}</ul>
        <div class="kds-card-footer">
          <button type="button" class="mark-all-ready" data-kds-action="ready-all"
            data-table-id="${escapeHtml(order.tableId)}">Mark All Ready</button>
        </div>
      </article>`;
  }).join("");
}

function makeKnownItemKeys(snapshot) {
  const keys = new Set();
  snapshot.docs.forEach(tableDoc => {
    const occurrences = new Map();
    (tableDoc.data().items || []).forEach(item => {
      const identity = item.orderItemId ? `id:${item.orderItemId}` : `legacy:${itemIdentity(item)}`;
      const occurrence = occurrences.get(identity) || 0;
      occurrences.set(identity, occurrence + 1);
      keys.add(`${tableDoc.id}:${identity}:${occurrence}`);
    });
  });
  return keys;
}

function onTablesSnapshot(snapshot) {
  const nextTables = {};
  snapshot.docs.forEach(tableDoc => {
    nextTables[tableDoc.id] = tableDoc.data();
  });
  const nextKeys = makeKnownItemKeys(snapshot);
  let hasNewPendingItem = false;
  if (initialLoadComplete && !snapshot.metadata.fromCache) {
    snapshot.docs.forEach(tableDoc => {
      const occurrences = new Map();
      (tableDoc.data().items || []).forEach(item => {
        const identity = item.orderItemId ? `id:${item.orderItemId}` : `legacy:${itemIdentity(item)}`;
        const occurrence = occurrences.get(identity) || 0;
        occurrences.set(identity, occurrence + 1);
        const key = `${tableDoc.id}:${identity}:${occurrence}`;
        if (itemStatus(item) === "pending" && !knownItemKeys.has(key)) hasNewPendingItem = true;
      });
    });
  }
  tablesState = nextTables;
  knownItemKeys = nextKeys;
  if (!snapshot.metadata.fromCache) initialLoadComplete = true;
  liveMessage.textContent = "";
  liveMessage.classList.remove("error");
  renderOrders();
  if (hasNewPendingItem) playChime();
}

function startKitchenDisplay() {
  stopKitchenDisplay();
  initialLoadComplete = false;
  knownItemKeys = new Set();
  stopTablesListener = onSnapshot(
    collection(db, "tables"),
    { includeMetadataChanges: true },
    onTablesSnapshot,
    error => {
      console.error("Kitchen order listener failed.", error);
      liveMessage.textContent = `Live orders unavailable: ${error.message}`;
      liveMessage.classList.add("error");
    }
  );
  renderTimer = setInterval(renderOrders, 30000);
}

function stopKitchenDisplay() {
  stopTablesListener?.();
  stopTablesListener = null;
  clearInterval(renderTimer);
  renderTimer = null;
  tablesState = {};
}

function findOrderItemIndex(items, orderItemId, identity, occurrence, originalIndex) {
  if (orderItemId) return items.findIndex(item => item.orderItemId === orderItemId);
  if (items[originalIndex] && itemIdentity(items[originalIndex]) === identity) return originalIndex;
  let seen = 0;
  for (let index = 0; index < items.length; index += 1) {
    if (itemIdentity(items[index]) !== identity) continue;
    if (seen === occurrence) return index;
    seen += 1;
  }
  return -1;
}

async function updateOrderItem(button) {
  const tableId = button.dataset.tableId;
  const ref = doc(db, "tables", tableId);
  const orderItemId = button.dataset.orderItemId;
  const identity = decodeURIComponent(button.dataset.identity);
  const occurrence = Number(button.dataset.occurrence);
  const originalIndex = Number(button.dataset.index);
  const nextStatus = button.dataset.nextStatus;
  button.disabled = true;
  try {
    await runTransaction(db, async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error("This table no longer has an active order.");
      const table = snapshot.data();
      const items = [...(table.items || [])];
      const index = findOrderItemIndex(items, orderItemId, identity, occurrence, originalIndex);
      if (index < 0) throw new Error("This order item changed. Refresh the display and try again.");
      const currentStatus = itemStatus(items[index]);
      if (currentStatus === "ready") return;
      if ((nextStatus === "preparing" && currentStatus !== "pending")
        || (nextStatus === "ready" && currentStatus !== "preparing")) return;
      items[index] = { ...items[index], status: nextStatus };
      transaction.update(ref, { items, updatedAt: serverTimestamp() });
    });
  } catch (error) {
    console.error("Could not update kitchen item status.", error);
    showToast(`Could not update item: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

async function markTableReady(button) {
  const tableId = button.dataset.tableId;
  const ref = doc(db, "tables", tableId);
  button.disabled = true;
  try {
    await runTransaction(db, async transaction => {
      const snapshot = await transaction.get(ref);
      if (!snapshot.exists()) throw new Error("This table no longer has an active order.");
      const table = snapshot.data();
      const items = (table.items || []).map(item =>
        matchesStation(item) && itemStatus(item) !== "ready"
          ? { ...item, status: "ready" }
          : item
      );
      transaction.update(ref, { items, updatedAt: serverTimestamp() });
    });
  } catch (error) {
    console.error("Could not mark kitchen items ready.", error);
    showToast(`Could not update table: ${error.message}`);
  } finally {
    button.disabled = false;
  }
}

stationFilters.forEach(button => {
  button.addEventListener("click", () => setStation(button.dataset.station));
});
document.getElementById("kdsOrders").addEventListener("click", event => {
  const button = event.target.closest("[data-kds-action]");
  if (!button || button.disabled) return;
  if (button.dataset.kdsAction === "advance") void updateOrderItem(button);
  else if (button.dataset.kdsAction === "ready-all") void markTableReady(button);
});
document.getElementById("soundToggleBtn").addEventListener("click", event => {
  soundEnabled = !soundEnabled;
  event.currentTarget.textContent = `Sound: ${soundEnabled ? "On" : "Off"}`;
  if (soundEnabled) unlockChimeAudio();
});
document.addEventListener("pointerdown", () => {
  if (soundEnabled) unlockChimeAudio();
}, { once: true });
document.getElementById("kdsSignOutBtn").addEventListener("click", async () => {
  try {
    await signOut(auth);
  } catch (error) {
    console.error("Kitchen sign-out failed.", error);
    showToast(`Sign-out failed: ${error.message}`);
  }
});
document.getElementById("kdsGoogleSignInBtn").addEventListener("click", async event => {
  event.currentTarget.disabled = true;
  authMessage.textContent = "Signing in…";
  try {
    await signInWithPopup(auth, googleProvider);
  } catch (error) {
    console.error("Kitchen Google sign-in failed.", error);
    authMessage.textContent = `Google sign-in failed: ${error.message}`;
  } finally {
    event.currentTarget.disabled = false;
  }
});
document.getElementById("kdsEmailSignInForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = document.getElementById("kdsEmailSignInBtn");
  button.disabled = true;
  authMessage.textContent = "Signing in…";
  try {
    await signInWithEmailAndPassword(
      auth,
      document.getElementById("kdsLoginEmail").value.trim(),
      document.getElementById("kdsLoginPassword").value
    );
  } catch (error) {
    console.error("Kitchen email sign-in failed.", error);
    authMessage.textContent = `Sign-in failed: ${error.message}`;
  } finally {
    button.disabled = false;
  }
});

onAuthStateChanged(auth, async user => {
  const email = user?.email?.trim().toLowerCase();
  if (!user) {
    stopKitchenDisplay();
    clearInterval(clockTimer);
    clockTimer = null;
    signInScreen.classList.remove("hidden");
    kdsApp.classList.add("hidden");
    return;
  }
  if (!ADMIN_EMAILS.has(email)) {
    stopKitchenDisplay();
    authMessage.textContent = "This account is not authorized to access the kitchen display.";
    signInScreen.classList.remove("hidden");
    kdsApp.classList.add("hidden");
    try {
      await signOut(auth);
    } catch (error) {
      console.error("Could not sign out the unauthorized kitchen account.", error);
      authMessage.textContent += ` Sign-out failed: ${error.message}`;
    }
    return;
  }

  authMessage.textContent = "";
  signInScreen.classList.add("hidden");
  kdsApp.classList.remove("hidden");
  setStation(activeStation);
  if (!stopTablesListener) startKitchenDisplay();
  if (!clockTimer) clockTimer = setInterval(renderClock, 1000);
});
