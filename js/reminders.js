import { db } from "./firebase-config.js";
import { collection, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

let customers = [];
let minDays = 0;
let stopCustomersListener = null;

function daysAgo(timestamp) {
  if (!timestamp?.toDate) return 0;
  return Math.floor((Date.now() - timestamp.toDate().getTime()) / (1000 * 60 * 60 * 24));
}

function renderReminders() {
  const tbody = document.getElementById("remindersBody");
  const template = document.getElementById("offerTemplate").value;
  const filtered = customers.filter(c => daysAgo(c.lastVisit) >= minDays);

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">No customers match this filter.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(c => {
    const days = daysAgo(c.lastVisit);
    const msg = encodeURIComponent(template.replace("{name}", c.name || "there"));
    return `
      <tr>
        <td><strong>${c.name || "Guest"}</strong></td>
        <td>${c.phone}</td>
        <td>${c.totalVisits || 1}</td>
        <td>₹${c.totalSpent || 0}</td>
        <td>${days === 0 ? "Today" : `${days} days ago`}</td>
        <td><a class="btn btn-success btn-sm" target="_blank" href="https://wa.me/91${c.phone}?text=${msg}">Send Offer</a></td>
      </tr>`;
  }).join("");
}

document.querySelectorAll(".filter-pills .pill").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelector(".filter-pills .active").classList.remove("active");
    btn.classList.add("active");
    minDays = parseInt(btn.dataset.days);
    renderReminders();
  });
});

document.getElementById("offerTemplate").addEventListener("input", renderReminders);

export function startReminders() {
  stopReminders();
  stopCustomersListener = onSnapshot(collection(db, "customers"), (snap) => {
    customers = snap.docs.map(d => d.data());
    renderReminders();
  });
}

export function stopReminders() {
  stopCustomersListener?.();
  stopCustomersListener = null;
}