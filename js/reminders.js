import { auth, db } from "./firebase-config.js";
import { collection, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

let customers = [];
let minDays = 0;
let stopCustomersListener = null;
let bulkSending = false;
const sendingPhones = new Set();
const sendStatuses = new Map();

function daysAgo(timestamp) {
  if (!timestamp?.toDate) return 0;
  return Math.floor((Date.now() - timestamp.toDate().getTime()) / (1000 * 60 * 60 * 24));
}

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function normalizeIndianPhone(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("0091") && digits.length === 14) digits = digits.slice(4);
  else if (digits.startsWith("91") && digits.length === 12) digits = digits.slice(2);
  else if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

function getFilteredCustomers() {
  return customers.filter(customer => daysAgo(customer.lastVisit) >= minDays);
}

function getOfferText(customerName) {
  return document.getElementById("offerTemplate").value.trim()
    .replace(/\{name\}/gi, customerName || "there");
}

function setSendStatus(phone, status, kind = "") {
  sendStatuses.set(phone, { status, kind });
  const element = [...document.querySelectorAll("[data-auto-status]")]
    .find(candidate => candidate.dataset.autoStatus === encodeURIComponent(phone));
  if (!element) return;
  element.textContent = status;
  element.className = `auto-send-result ${kind}`;
}

async function sendOffer(customer) {
  const phone = normalizeIndianPhone(customer.phone);
  if (!phone) throw new Error("Customer phone number is invalid.");
  const customerName = customer.name || "Guest";
  const user = auth.currentUser;
  if (!user) throw new Error("Dashboard sign-in is required to send WhatsApp messages.");
  const idToken = await user.getIdToken();
  const response = await fetch("/api/send-whatsapp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${idToken}`
    },
    body: JSON.stringify({
      phone,
      type: "offer",
      customerName,
      offerText: getOfferText(customerName)
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    throw new Error(result.error || `WhatsApp send failed (HTTP ${response.status}).`);
  }
  return result;
}

function renderReminders() {
  const tbody = document.getElementById("remindersBody");
  const filtered = getFilteredCustomers();
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No customers match this filter.</td></tr>`;
    document.getElementById("sendFilteredOffersBtn").disabled = true;
    return;
  }

  tbody.innerHTML = filtered.map(customer => {
    const days = daysAgo(customer.lastVisit);
    const customerName = customer.name || "Guest";
    const phone = normalizeIndianPhone(customer.phone);
    const manualText = getOfferText(customerName);
    const msg = encodeURIComponent(
      /\{name\}/i.test(document.getElementById("offerTemplate").value)
        ? manualText
        : `Hey ${customerName}! ${manualText}`
    );
    const status = phone ? sendStatuses.get(phone) : null;
    return `
      <tr>
        <td><strong>${escapeHtml(customerName)}</strong></td>
        <td>${escapeHtml(customer.phone || "—")}</td>
        <td>${Number(customer.totalVisits) || 1}</td>
        <td>₹${Number(customer.totalSpent) || 0}</td>
        <td>${days === 0 ? "Today" : `${days} days ago`}</td>
        <td>
          <div class="reminder-actions">
            ${phone
              ? `<a class="btn btn-success btn-sm" target="_blank" rel="noopener"
                  href="https://wa.me/91${phone}?text=${msg}">Open in WhatsApp</a>
                <button class="btn btn-primary btn-sm" data-auto-send="${encodeURIComponent(phone)}"
                  ${bulkSending || sendingPhones.has(phone) ? "disabled" : ""}>Auto-Send Offer</button>`
              : `<span class="hint">No valid phone</span>`}
            <span class="auto-send-result ${escapeHtml(status?.kind || "")}" data-auto-status="${phone ? encodeURIComponent(phone) : ""}">
              ${escapeHtml(status?.status || "")}
            </span>
          </div>
        </td>
      </tr>`;
  }).join("");
  document.getElementById("sendFilteredOffersBtn").disabled = bulkSending || !filtered.some(c => normalizeIndianPhone(c.phone));
}

document.querySelectorAll(".filter-pills .pill").forEach(button => {
  button.addEventListener("click", () => {
    document.querySelector(".filter-pills .active").classList.remove("active");
    button.classList.add("active");
    minDays = parseInt(button.dataset.days, 10);
    renderReminders();
  });
});

document.getElementById("offerTemplate").addEventListener("input", renderReminders);

document.getElementById("remindersBody").addEventListener("click", async event => {
  const button = event.target.closest("[data-auto-send]");
  if (!button || bulkSending) return;
  const phone = decodeURIComponent(button.dataset.autoSend);
  const customer = customers.find(entry => normalizeIndianPhone(entry.phone) === phone);
  if (!customer || sendingPhones.has(phone)) return;

  sendingPhones.add(phone);
  setSendStatus(phone, "Sending…");
  renderReminders();
  try {
    const result = await sendOffer(customer);
    setSendStatus(phone, result.simulated ? "Simulated" : "Sent ✓", result.simulated ? "" : "");
  } catch (error) {
    console.error("Could not auto-send customer offer.", error);
    setSendStatus(phone, "Failed", "failed");
  } finally {
    sendingPhones.delete(phone);
    renderReminders();
  }
});

document.getElementById("sendFilteredOffersBtn").addEventListener("click", async event => {
  if (bulkSending) return;
  const targets = getFilteredCustomers()
    .map(customer => ({ customer, phone: normalizeIndianPhone(customer.phone) }))
    .filter(entry => entry.phone);
  const progress = document.getElementById("bulkSendProgress");
  if (!targets.length) {
    progress.textContent = "No filtered customers have a valid mobile number.";
    return;
  }
  const confirmed = window.confirm(
    `Send WhatsApp offers to ${targets.length} filtered customers sequentially? Proceed only for customers who opted in.`
  );
  if (!confirmed) return;

  bulkSending = true;
  event.currentTarget.disabled = true;
  renderReminders();
  let sent = 0;
  let simulated = 0;
  let failed = 0;
  progress.textContent = `Sending 0/${targets.length}…`;
  for (let index = 0; index < targets.length; index += 1) {
    const { customer, phone } = targets[index];
    setSendStatus(phone, "Sending…");
    try {
      const result = await sendOffer(customer);
      if (result.simulated) {
        simulated += 1;
        setSendStatus(phone, "Simulated");
      } else {
        sent += 1;
        setSendStatus(phone, "Sent ✓");
      }
    } catch (error) {
      failed += 1;
      console.error(`Could not auto-send offer to ${phone}.`, error);
      setSendStatus(phone, "Failed", "failed");
    }
    progress.textContent = `Sending ${index + 1}/${targets.length}…`;
    renderReminders();
    if (index < targets.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
  bulkSending = false;
  renderReminders();
  progress.textContent = `Complete · ${sent} sent · ${simulated} simulated · ${failed} failed`;
});

export function startReminders() {
  stopReminders();
  stopCustomersListener = onSnapshot(collection(db, "customers"), snapshot => {
    customers = snapshot.docs.map(customerDoc => ({ id: customerDoc.id, ...customerDoc.data() }));
    renderReminders();
  }, error => {
    console.error("Customer reminders listener failed.", error);
    document.getElementById("bulkSendProgress").textContent = `Could not load customers: ${error.message}`;
  });
}

export function stopReminders() {
  stopCustomersListener?.();
  stopCustomersListener = null;
}
