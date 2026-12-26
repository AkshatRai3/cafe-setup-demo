import { auth } from "./firebase-config.js";
import {
  GoogleAuthProvider,
  getRedirectResult,
  onAuthStateChanged,
  signInWithRedirect,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { startDashboard, stopDashboard } from "./dashboard.js";
import { startReminders, stopReminders } from "./reminders.js";

const ADMIN_EMAILS = new Set(["akshatrai313@gmail.com"]);
const signInScreen = document.getElementById("adminSignIn");
const dashboardPortal = document.getElementById("dashboardPortal");
const signInButton = document.getElementById("googleSignInBtn");
const signOutButton = document.getElementById("signOutBtn");
const authMessage = document.getElementById("authMessage");
const redirectPendingKey = "dashboardGoogleRedirectPending";
let dashboardStarted = false;

function showSignIn(message = "") {
  signInScreen.classList.remove("hidden");
  dashboardPortal.classList.add("hidden");
  authMessage.textContent = message;
}

function stopDashboardData() {
  if (!dashboardStarted) return;
  stopDashboard();
  stopReminders();
  dashboardStarted = false;
}

signInButton.addEventListener("click", () => {
  signInButton.disabled = true;
  sessionStorage.setItem(redirectPendingKey, "true");
  showSignIn("Redirecting to Google sign-in…");
  signInWithRedirect(auth, new GoogleAuthProvider()).catch((error) => {
    sessionStorage.removeItem(redirectPendingKey);
    console.error("Google sign-in failed.", error);
    showSignIn(`Sign-in failed: ${error.message}`);
    signInButton.disabled = false;
  });
});

getRedirectResult(auth)
  .then((result) => {
    const redirectWasPending = sessionStorage.getItem(redirectPendingKey) === "true";
    sessionStorage.removeItem(redirectPendingKey);
    if (redirectWasPending && !result?.user && !auth.currentUser) {
      showSignIn("Google sign-in returned without an account. Please try again.");
    }
  })
  .catch((error) => {
    sessionStorage.removeItem(redirectPendingKey);
    console.error("Google redirect sign-in failed.", error);
    showSignIn(`Sign-in failed: ${error.message}`);
  });

signOutButton.addEventListener("click", async () => {
  signOutButton.disabled = true;
  try {
    await signOut(auth);
  } catch (error) {
    console.error("Sign-out failed.", error);
    authMessage.textContent = `Sign-out failed: ${error.message}`;
  } finally {
    signOutButton.disabled = false;
  }
});

onAuthStateChanged(auth, async (user) => {
  const email = user?.email?.trim().toLowerCase();
  if (!user) {
    stopDashboardData();
    signInScreen.classList.remove("hidden");
    dashboardPortal.classList.add("hidden");
    return;
  }

  if (!ADMIN_EMAILS.has(email)) {
    stopDashboardData();
    showSignIn("This Google account is not authorized to access the dashboard.");
    try {
      await signOut(auth);
    } catch (error) {
      console.error("Could not sign out the unauthorized account.", error);
      authMessage.textContent += ` Sign-out failed: ${error.message}`;
    }
    return;
  }

  signInScreen.classList.add("hidden");
  dashboardPortal.classList.remove("hidden");
  document.getElementById("adminEmail").textContent = email;
  authMessage.textContent = "";

  if (!dashboardStarted) {
    startDashboard();
    startReminders();
    dashboardStarted = true;
  }
});
