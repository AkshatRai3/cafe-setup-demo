import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// Your web app's Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyDnRChYmoq9oJZg8ZJbYbpruiLz7GOD82s",
  authDomain: "cafe-qr-pos-demo.firebaseapp.com",
  projectId: "cafe-qr-pos-demo",
  storageBucket: "cafe-qr-pos-demo.firebasestorage.app",
  messagingSenderId: "704639444920",
  appId: "1:704639444920:web:3ce9c1dfc1d304e5d6114d"
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);