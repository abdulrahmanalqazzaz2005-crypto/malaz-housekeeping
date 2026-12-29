// ===== إعدادات Firebase لتطبيق ملاذ =====
// انسخ القيم من Firebase Console ← Project Settings ← General ← Your apps (Web app)
// ثم استبدل القيم اللي بتبدأ بـ PASTE_ بالأسفل، أو ابعتها لي وأنا أحدثها لك على GitHub مباشرة.
// ملاحظة أمنية: القيم دي عامة للمتصفح، والحماية الحقيقية بتيجي من Firebase Auth + Firestore Rules.

window.MALAZ_FIREBASE_CONFIG = {
  apiKey: "PASTE_API_KEY",
  authDomain: "PASTE_PROJECT_ID.firebaseapp.com",
  projectId: "PASTE_PROJECT_ID",
  storageBucket: "PASTE_PROJECT_ID.firebasestorage.app",
  messagingSenderId: "PASTE_MESSAGING_SENDER_ID",
  appId: "PASTE_APP_ID"
};

// اسم المجموعة في Firestore (متوافق مع ملفك الأصلي)
window.MALAZ_FIRESTORE_COLLECTION = "malaz_housekeeping";
