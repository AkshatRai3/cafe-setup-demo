import { auth } from "./firebase-config.js";
import {
  GoogleAuthProvider,
  getRedirectResult,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { startDashboard, stopDashboard } from "./dashboard.js";
import { startReminders, stopReminders } from "./reminders.js";
import { startMenuManager, stopMenuManager } from "./menu-manager.js";
import { startReports, stopReports } from "./reports.js";
import { startInventoryManager, stopInventoryManager } from "./inventory.js";

const ADMIN_EMAILS = new Set(["akshatrai313@gmail.com"]);
const signInScreen = document.getElementById("adminSignIn");
const dashboardPortal = document.getElementById("dashboardPortal");
const signInButton = document.getElementById("googleSignInBtn");
const emailSignInForm = document.getElementById("emailSignInForm");
const emailSignInButton = document.getElementById("emailSignInBtn");
const signOutButton = document.getElementById("signOutBtn");
const authMessage = document.getElementById("authMessage");
const googleProvider = new GoogleAuthProvider();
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
  stopMenuManager();
  stopInventoryManager();
  stopReports();
  dashboardStarted = false;
}

function showAuthError(error, method) {
  console.error(`${method} failed.`, error);
  switch (error.code) {
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      showSignIn("Incorrect email or password.");
      break;
    case "auth/too-many-requests":
      showSignIn("Too many attempts. Please wait and try again.");
      break;
    case "auth/network-request-failed":
      showSignIn("Network error. Check your connection and try again.");
      break;
    default:
      showSignIn(`${method} failed: ${error.message}`);
  }
}

signInButton.addEventListener("click", async () => {
  try {
    const popupPromise = signInWithPopup(auth, googleProvider);
    signInButton.disabled = true;
    showSignIn("Signing in with Google…");
    await popupPromise;
  } catch (error) {
    if (error.code === "auth/popup-blocked") {
      showSignIn("Popup blocked. Redirecting to Google…");
      try {
        await signInWithRedirect(auth, googleProvider);
      } catch (redirectError) {
        showAuthError(redirectError, "Google redirect sign-in");
      }
    } else {
      showAuthError(error, "Google sign-in");
    }
  } finally {
    signInButton.disabled = false;
  }
});

emailSignInForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const email = document.getElementById("loginEmail").value.trim();
  const password = document.getElementById("loginPassword").value;
  emailSignInButton.disabled = true;
  signInButton.disabled = true;
  showSignIn("Signing in…");
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    showAuthError(error, "Email sign-in");
  } finally {
    emailSignInButton.disabled = false;
    signInButton.disabled = false;
  }
});

getRedirectResult(auth).catch((error) => {
  showAuthError(error, "Google redirect sign-in");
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
    startInventoryManager();
    startMenuManager();
    startDashboard();
    startReminders();
    startReports();
    dashboardStarted = true;
  }
});
