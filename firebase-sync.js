/* ===== ملاذ — تسجيل الدخول والتخزين السحابي والمزامنة الفورية عبر Firebase (Auth + Firestore) ===== */
(function () {
  'use strict';

  var KEYS = [
    'malaz_housekeeping_v1',
    'malaz_notes_v1',
    'malaz_reservations_v1',
    'malaz_trash_v1',
    'malaz_clients_v1',
    'malaz_workers_v1',
    'malaz_fixed_message_v1',
  ];

  var KEY_LABELS = {
    malaz_housekeeping_v1: 'البروكرات وحجوزاتهم',
    malaz_notes_v1: 'الملاحظات',
    malaz_reservations_v1: 'حجوزات العملاء',
    malaz_trash_v1: 'المحذوف مؤخراً',
    malaz_clients_v1: 'دليل العملاء',
    malaz_workers_v1: 'العمال والمرتبات',
    malaz_fixed_message_v1: 'رسالة الواتساب الجاهزة',
  };

  var FB_CFG_STORAGE_KEY = 'malaz_fb_config_v1';
  var BASE = 'https://www.gstatic.com/firebasejs/10.14.1/';
  var COL = (window.MALAZ_FIRESTORE_COLLECTION || 'malaz_housekeeping').trim() || 'malaz_housekeeping';
  var CLIENT_ID = 'fb_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);

  var ls = window.localStorage;
  var rawSet = Storage.prototype.setItem;
  var rawGet = Storage.prototype.getItem;
  var rawRem = Storage.prototype.removeItem;

  var fbApp = null;
  var fs = null;       // firebase-firestore module
  var fdb = null;      // Firestore instance
  var A = null;        // firebase-auth module
  var auth = null;     // Auth instance
  var unsubSnap = null;
  var currentUser = null;
  var activeConfig = null;
  var configSource = null; // 'file' | 'local'
  var ready = false;
  var timers = {};
  var dirtyKeys = new Set();
  var deferredRefresh = new Set();
  var lastSyncTime = null;
  var lastUpdatedBy = null;
  var serverHadData = false;
  var pendingLocalImport = null;

  function lget(k) { try { return rawGet.call(ls, k); } catch (e) { return null; } }
  function lset(k, v) { try { rawSet.call(ls, k, v); } catch (e) {} }
  function ldel(k) { try { rawRem.call(ls, k); } catch (e) {} }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function safeJsonParse(raw, fallback) {
    try {
      var parsed = JSON.parse(raw);
      return parsed == null ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function toast(msg, ms) {
    if (window.gToast) window.gToast(msg, ms || 2400);
    else console.log('[Malaz]', msg);
  }

  function fmtDateTime(ts) {
    if (!ts) return '—';
    try {
      var d = ts && typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts);
      if (isNaN(d.getTime())) return '—';
      return d.toLocaleDateString('ar-EG', { year: 'numeric', month: '2-digit', day: '2-digit' }) +
        ' · ' + d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '—';
    }
  }

  function tmo(p, ms) {
    return Promise.race([
      p,
      new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, ms); }),
    ]);
  }

  // ===== Firebase Config Resolution =====
  function isValidConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return false;
    var apiKey = String(cfg.apiKey || '').trim();
    var projectId = String(cfg.projectId || '').trim();
    var appId = String(cfg.appId || '').trim();
    if (!apiKey || !projectId || !appId) return false;
    if (/^PASTE_/i.test(apiKey) || /^PASTE_/i.test(projectId) || /^PASTE_/i.test(appId)) return false;
    return true;
  }

  function normalizeConfig(cfg) {
    var projectId = String(cfg.projectId || '').trim();
    return {
      apiKey: String(cfg.apiKey || '').trim(),
      authDomain: String(cfg.authDomain || (projectId ? projectId + '.firebaseapp.com' : '')).trim(),
      projectId: projectId,
      storageBucket: String(cfg.storageBucket || (projectId ? projectId + '.firebasestorage.app' : '')).trim(),
      messagingSenderId: String(cfg.messagingSenderId || '').trim(),
      appId: String(cfg.appId || '').trim(),
    };
  }

  function resolveConfig() {
    var fileCfg = window.MALAZ_FIREBASE_CONFIG;
    if (isValidConfig(fileCfg)) {
      configSource = 'file';
      return normalizeConfig(fileCfg);
    }
    var saved = safeJsonParse(lget(FB_CFG_STORAGE_KEY), null);
    if (isValidConfig(saved)) {
      configSource = 'local';
      return normalizeConfig(saved);
    }
    configSource = null;
    return null;
  }

  function parseFirebaseSnippet(text) {
    var src = String(text || '').trim();
    if (!src) return null;
    // Try direct JSON first
    try {
      var direct = JSON.parse(src);
      if (isValidConfig(direct)) return normalizeConfig(direct);
    } catch (e) {}
    // Parse JS object literal copied straight from Firebase Console
    var fields = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId'];
    var out = {};
    fields.forEach(function (k) {
      var re = new RegExp('["\']?' + k + '["\']?\\s*:\\s*["\']([^"\']+)["\']');
      var m = src.match(re);
      if (m) out[k] = m[1].trim();
    });
    return isValidConfig(out) ? normalizeConfig(out) : null;
  }

  function buildConfigFileText(cfg) {
    return (
      'window.MALAZ_FIREBASE_CONFIG = {\n' +
      '  apiKey: "' + cfg.apiKey + '",\n' +
      '  authDomain: "' + cfg.authDomain + '",\n' +
      '  projectId: "' + cfg.projectId + '",\n' +
      (cfg.storageBucket ? '  storageBucket: "' + cfg.storageBucket + '",\n' : '') +
      (cfg.messagingSenderId ? '  messagingSenderId: "' + cfg.messagingSenderId + '",\n' : '') +
      '  appId: "' + cfg.appId + '"\n' +
      '};\n' +
      'window.MALAZ_FIRESTORE_COLLECTION = "' + COL + '";\n'
    );
  }

  // ===== Sync Status Pill =====
  var SYNC_MSG = {
    local: ['local', 'إعداد Firebase', 'محتاج تربط مشروع Firebase عشان تبدأ المزامنة'],
    ok: ['ok', 'متزامن', 'كل الشغل محفوظ على Firebase ومتزامن فورياً بين الأجهزة'],
    pend: ['pend', 'جاري الحفظ…', 'جاري رفع آخر تعديلات على Firebase'],
    err: ['err', 'أوفلاين', 'تعذر الاتصال بـ Firebase — الشغل محفوظ مؤقتاً وهيتزامن أول ما النت يرجع'],
  };

  function setBadge(state) {
    var pill = document.getElementById('syncPill');
    if (!pill) return;
    var info = SYNC_MSG[state] || SYNC_MSG.local;
    pill.className = 'sync-pill ' + info[0];
    pill.title = info[2];
    var txt = pill.querySelector('.txt');
    if (txt) txt.textContent = info[1];
  }

  function initDirtyFromStorage() {
    dirtyKeys.clear();
    KEYS.forEach(function (k) {
      if (lget('mzd:' + k)) dirtyKeys.add(k);
    });
  }

  function getLocalSnapshot() {
    var out = {};
    KEYS.forEach(function (k) {
      var v = lget(k);
      if (v !== null && v !== '') out[k] = v;
    });
    return out;
  }

  function hasMeaningfulData(obj) {
    return Object.keys(obj || {}).some(function (k) {
      var v = obj[k];
      if (!v) return false;
      if (k === 'malaz_fixed_message_v1') return String(v).trim().length > 0;
      var parsed = safeJsonParse(v, null);
      if (Array.isArray(parsed)) return parsed.length > 0;
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.clients)) return parsed.clients.length > 0;
        if (Array.isArray(parsed.workers)) return parsed.workers.length > 0 || (parsed.adv && parsed.adv.length > 0);
      }
      return false;
    });
  }

  function isEditingFormHash() {
    var h = location.hash;
    return h === '#f' || h === '#rsf' || h === '#ntf';
  }

  function applyRemoteKey(k) {
    if (isEditingFormHash()) {
      deferredRefresh.add(k);
      return;
    }
    if (typeof window.__malazReloadKey === 'function') {
      window.__malazReloadKey(k);
    }
  }

  window.addEventListener('hashchange', function () {
    if (!isEditingFormHash() && deferredRefresh.size > 0) {
      deferredRefresh.forEach(function (k) {
        if (typeof window.__malazReloadKey === 'function') window.__malazReloadKey(k);
      });
      deferredRefresh.clear();
    }
  });

  // ===== Firestore Push / Pull / Real-time =====
  async function pushKey(k) {
    if (!fdb || !fs || !currentUser) return;
    var v = lget(k);
    if (v === null) {
      ldel('mzd:' + k);
      dirtyKeys.delete(k);
      return;
    }
    await tmo(
      fs.setDoc(fs.doc(fdb, COL, k), {
        v: v,
        t: fs.serverTimestamp(),
        by: currentUser.email || '',
        cid: CLIENT_ID,
      }),
      12000
    );
    if (lget(k) === v) {
      ldel('mzd:' + k);
      dirtyKeys.delete(k);
    }
    lastSyncTime = Date.now();
    lastUpdatedBy = currentUser.email || null;
    setBadge(dirtyKeys.size > 0 ? 'pend' : 'ok');
  }

  function schedulePush(k) {
    if (!ready) return;
    clearTimeout(timers[k]);
    setBadge('pend');
    timers[k] = setTimeout(function () {
      pushKey(k).catch(function (err) {
        console.warn('Firestore push failed:', err);
        setBadge('err');
      });
    }, 300);
  }

  window.__fbPush = function (k) {
    if (KEYS.indexOf(k) < 0) return;
    if (!ready) return;
    lset('mzd:' + k, '1');
    dirtyKeys.add(k);
    schedulePush(k);
  };

  // Override localStorage.setItem to automatically sync writes
  Storage.prototype.setItem = function (k, v) {
    rawSet.call(this, k, v);
    if (this === ls) window.__fbPush(k);
  };

  // Bridge for embedded iframes (Clients & Workers)
  var IFR = '(function(){var o=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){o.call(this,k,v);try{if(this===window.localStorage&&parent.__fbPush)parent.__fbPush(k)}catch(e){}};document.addEventListener("touchstart",function(e){try{if(e.touches.length===1&&parent.__malazPtr)parent.__malazPtr.start(e.touches[0].clientX,e.touches[0].clientY)}catch(x){}},{passive:true});document.addEventListener("touchmove",function(e){try{if(e.touches.length===1&&parent.__malazPtr)parent.__malazPtr.move(e.touches[0].clientX,e.touches[0].clientY)}catch(x){}},{passive:true});document.addEventListener("touchend",function(){try{if(parent.__malazPtr)parent.__malazPtr.end()}catch(x){}},{passive:true});document.addEventListener("touchcancel",function(){try{if(parent.__malazPtr)parent.__malazPtr.end()}catch(x){}},{passive:true});})();';
  var IFX = "<style>*,*::before,*::after{-webkit-tap-highlight-color:rgba(0,0,0,0)!important;-webkit-touch-callout:none!important}\nhtml,body{-webkit-tap-highlight-color:rgba(0,0,0,0)!important}\n*:not(input):not(textarea):not(select):not(.phone):not(.phone *):not(.num):not(.num *){-webkit-user-select:none!important;user-select:none!important}\n*::selection{background:transparent!important;color:inherit!important}\n.phone::selection,.num::selection,.phone *::selection,.num *::selection,input::selection,textarea::selection{background:rgba(201,160,80,.35)!important}\nbutton,a,[onclick],[role=button],label{outline:none!important;-webkit-tap-highlight-color:rgba(0,0,0,0)!important;touch-action:manipulation}\nbutton,.btn,.tab,.dpb,.tpb{animation:none!important}\n</style><script>(function(){\nvar KEEP='.phone,.num,input,textarea,[contenteditable=true]';\nfunction inKeep(n){if(n&&n.nodeType===3)n=n.parentNode;return !!(n&&n.closest&&n.closest(KEEP))}\nfunction collapseInputs(ex){var l=document.querySelectorAll('input,textarea');for(var i=0;i<l.length;i++){var x=l[i];if(x===ex)continue;try{if(x.selectionStart!==x.selectionEnd)x.setSelectionRange(x.selectionEnd,x.selectionEnd)}catch(e){}}\nvar a=document.activeElement;if(a&&a!==ex&&a.readOnly){try{a.blur()}catch(e){}}}\nfunction clearAll(t){var s=window.getSelection&&window.getSelection();if(s&&s.rangeCount&&!inKeep(t))s.removeAllRanges();collapseInputs(t&&t.closest?t.closest('input,textarea'):null)}\nfunction clr(e){var t=e.target;if(t&&t.nodeType===3)t=t.parentNode;if(t&&t.closest&&t.closest('.phone,.num,input,textarea'))return;clearAll(t);setTimeout(function(){clearAll(t)},0);setTimeout(function(){clearAll(t)},120)}\n['touchstart','touchend','pointerdown','mousedown','click'].forEach(function(n){document.addEventListener(n,clr,{capture:true,passive:true})});\ndocument.addEventListener('selectionchange',function(){var s=window.getSelection();if(!s||!s.rangeCount||s.isCollapsed)return;if(!inKeep(s.anchorNode)||!inKeep(s.focusNode))s.removeAllRanges()});\n['contextmenu','selectstart','dragstart'].forEach(function(n){document.addEventListener(n,function(e){if(!inKeep(e.target))e.preventDefault()},true)});\n})();<\/script>";
  window.fbInj = function (h) {
    var i = h.indexOf('<head>');
    return i < 0 ? h : h.slice(0, i + 6) + '<script>' + IFR + '<\/script>' + IFX + h.slice(i + 6);
  };

  async function pullAll(silent) {
    if (!fdb || !fs || !currentUser) return;
    try {
      var snap = await tmo(fs.getDocs(fs.collection(fdb, COL)), 12000);
      var remoteMap = {};
      snap.forEach(function (docSnap) {
        if (KEYS.indexOf(docSnap.id) >= 0) {
          remoteMap[docSnap.id] = docSnap.data() || {};
        }
      });

      serverHadData = Object.keys(remoteMap).length > 0;
      if (!serverHadData) {
        var localSnap = getLocalSnapshot();
        if (hasMeaningfulData(localSnap)) pendingLocalImport = localSnap;
      }

      KEYS.forEach(function (k) {
        if (dirtyKeys.has(k)) return;
        var data = remoteMap[k];
        if (data && typeof data.v === 'string') {
          lset(k, data.v);
          var ts = data.t && typeof data.t.toMillis === 'function' ? data.t.toMillis() : null;
          if (ts && (!lastSyncTime || ts > lastSyncTime)) {
            lastSyncTime = ts;
            lastUpdatedBy = data.by || null;
          }
        }
      });

      if (!lastSyncTime) lastSyncTime = Date.now();
      if (window.__appStarted && typeof window.__malazReloadAll === 'function' && !isEditingFormHash()) {
        window.__malazReloadAll();
      }
      setBadge(dirtyKeys.size > 0 ? 'pend' : 'ok');
      if (!silent) toast('تم التحديث من Firebase بنجاح');
    } catch (err) {
      console.error('pullAll error:', err);
      setBadge('err');
      if (!silent) {
        var code = (err && err.code) || '';
        if (code === 'permission-denied') {
          toast('مفيش صلاحية لقراءة Firestore — راجع قواعد الأمان (firestore.rules)', 4500);
        } else {
          toast('تعذر الاتصال بـ Firebase — تأكد من الإنترنت', 3000);
        }
      }
    }
  }

  function disconnectRealtime() {
    if (unsubSnap) {
      try { unsubSnap(); } catch (e) {}
      unsubSnap = null;
    }
  }

  function connectRealtime() {
    disconnectRealtime();
    if (!fdb || !fs || !currentUser) return;
    var first = true;
    try {
      unsubSnap = fs.onSnapshot(
        fs.collection(fdb, COL),
        function (snapshot) {
          if (first) { first = false; return; }
          var changed = false;
          snapshot.docChanges().forEach(function (ch) {
            if (ch.type !== 'added' && ch.type !== 'modified') return;
            var k = ch.doc.id;
            if (KEYS.indexOf(k) < 0) return;
            var data = ch.doc.data() || {};
            if (data.cid === CLIENT_ID) return; // local echo
            if (dirtyKeys.has(k)) return;
            if (typeof data.v === 'string' && lget(k) !== data.v) {
              lset(k, data.v);
              applyRemoteKey(k);
              changed = true;
              var ts = data.t && typeof data.t.toMillis === 'function' ? data.t.toMillis() : Date.now();
              lastSyncTime = ts;
              lastUpdatedBy = data.by || null;
              toast('تحديث فوري: ' + (KEY_LABELS[k] || 'البيانات'), 1800);
            }
          });
          setBadge(dirtyKeys.size > 0 ? 'pend' : 'ok');
          if (changed && location.hash === '#acc') window.renderAccount();
        },
        function (err) {
          console.warn('onSnapshot error:', err);
          if (navigator.onLine === false) setBadge('err');
        }
      );
    } catch (e) {}
  }

  async function flushDirty() {
    if (!ready) return;
    var list = Array.from(dirtyKeys);
    for (var i = 0; i < list.length; i++) {
      try {
        await pushKey(list[i]);
      } catch (err) {
        setBadge('err');
        return;
      }
    }
  }

  window.addEventListener('online', function () {
    if (!ready) return;
    flushDirty().then(function () { pullAll(true); });
  });
  window.addEventListener('offline', function () {
    if (ready) setBadge('err');
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && ready) {
      flushDirty().then(function () { pullAll(true); });
    }
  });
  setInterval(function () {
    if (ready && dirtyKeys.size > 0) flushDirty();
  }, 20000);

  // ===== Start Main App =====
  function startApp() {
    if (window.__appStarted) return;
    window.__appStarted = 1;
    var s = document.createElement('script');
    s.text = document.getElementById('appSrc').textContent;
    document.body.appendChild(s);
    if (pendingLocalImport) {
      setTimeout(function () {
        toast('لقينا بيانات محفوظة على الجهاز — افتح "الحساب والمزامنة" لرفعها على Firebase', 4500);
      }, 900);
    }
  }

  function clearCachedData() {
    KEYS.forEach(function (k) {
      ldel(k);
      ldel('mzd:' + k);
    });
    dirtyKeys.clear();
    pendingLocalImport = null;
  }

  // ===== Overlay Helpers =====
  function ensureOverlay() {
    var el = document.getElementById('authOverlay');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'authOverlay';
    el.dir = 'rtl';
    el.className = 'hide';
    document.body.appendChild(el);
    return el;
  }

  function hideOverlay() {
    var el = document.getElementById('authOverlay');
    if (el) el.classList.add('hide');
  }

  function showFirebaseSetup(initialErr) {
    var el = ensureOverlay();
    el.classList.remove('hide');
    el.innerHTML =
      '<div class="auth-card wide">' +
        '<div class="auth-brand">' +
          '<img class="auth-logo" src="./assets/logo.webp" alt="ملاذ">' +
          '<img class="auth-wm" src="./assets/wordmark.webp" alt="Malaz Cleaning">' +
        '</div>' +
        '<h2>ربط التطبيق بـ Firebase</h2>' +
        '<p class="auth-sub">التطبيق شغال على GitHub Pages! فاضل خطوة واحدة: اربطه بمشروع Firebase بتاعك لحفظ الشغل وتسجيل الدخول من أي جهاز.</p>' +
        '<ol class="auth-steps">' +
          '<li>افتح <b>console.firebase.google.com</b> واعمل مشروع جديد (مجاني).</li>' +
          '<li>فعّل <b>Authentication ← Email/Password</b> وضيف إيميلك وباسوردك من <b>Users</b>.</li>' +
          '<li>فعّل <b>Firestore Database</b> والصق قواعد الأمان من ملف <code>firestore.rules</code>.</li>' +
          '<li>من <b>Project Settings ← Your apps (Web)</b> انسخ كود <code>firebaseConfig</code> والصقه تحت.</li>' +
        '</ol>' +
        '<div class="auth-field">' +
          '<label for="fbPaste">الصق كود firebaseConfig هنا</label>' +
          '<textarea id="fbPaste" placeholder=\'{\n  apiKey: "...",\n  authDomain: "...",\n  projectId: "...",\n  appId: "..."\n}\'></textarea>' +
        '</div>' +
        '<button class="auth-submit" id="fbSaveBtn" type="button">حفظ الاتصال وفتح تسجيل الدخول</button>' +
        '<div class="auth-err" id="fbSetupErr">' + esc(initialErr || '') + '</div>' +
      '</div>';

    var btn = el.querySelector('#fbSaveBtn');
    var ta = el.querySelector('#fbPaste');
    var errEl = el.querySelector('#fbSetupErr');
    btn.onclick = function () {
      var parsed = parseFirebaseSnippet(ta.value);
      if (!parsed) {
        errEl.textContent = 'الكود غير مكتمل — اتأكد إنه يحتوي على apiKey و projectId و appId.';
        return;
      }
      lset(FB_CFG_STORAGE_KEY, JSON.stringify(parsed));
      errEl.textContent = '';
      btn.disabled = true;
      btn.textContent = 'جاري الاتصال بـ Firebase…';
      activeConfig = parsed;
      configSource = 'local';
      initFirebaseAndBoot();
    };
  }

  function showLogin(initialErr) {
    var el = ensureOverlay();
    el.classList.remove('hide');
    el.innerHTML =
      '<div class="auth-card">' +
        '<div class="auth-brand">' +
          '<img class="auth-logo" src="./assets/logo.webp" alt="ملاذ">' +
          '<img class="auth-wm" src="./assets/wordmark.webp" alt="Malaz Cleaning">' +
        '</div>' +
        '<h2>تسجيل الدخول</h2>' +
        '<p class="auth-sub">ادخل بالإيميل والباسورد عشان تفتح شغلك وتتزامن بياناتك على كل أجهزتك</p>' +
        '<form id="authForm" autocomplete="on">' +
          '<div class="auth-field"><label for="auEmail">الإيميل</label><input id="auEmail" type="email" dir="ltr" placeholder="name@gmail.com" required autocomplete="username" style="text-align:left"></div>' +
          '<div class="auth-field"><label for="auPass">الباسورد</label>' +
            '<div class="auth-pw-wrap">' +
              '<input id="auPass" type="password" dir="ltr" placeholder="••••••" required autocomplete="current-password" style="text-align:left">' +
              '<button type="button" class="auth-pw-toggle" id="auToggle" aria-label="إظهار الباسورد"><i class="fas fa-eye"></i></button>' +
            '</div>' +
          '</div>' +
          '<label class="auth-remember"><input type="checkbox" id="auRemember" checked> تذكرني على الجهاز ده</label>' +
          '<button class="auth-submit" id="auBtn" type="submit">دخول</button>' +
          '<div class="auth-err" id="auErr">' + esc(initialErr || '') + '</div>' +
          '<button type="button" class="auth-link" id="auForgot">نسيت الباسورد؟</button>' +
        '</form>' +
        (configSource === 'local'
          ? '<div style="margin-top:8px"><button type="button" class="auth-link" id="auResetCfg" style="color:#64748b;font-size:.78rem">تعديل إعدادات Firebase</button></div>'
          : '') +
      '</div>';

    var toggle = el.querySelector('#auToggle');
    var pass = el.querySelector('#auPass');
    var emailEl = el.querySelector('#auEmail');
    var errEl = el.querySelector('#auErr');
    var btn = el.querySelector('#auBtn');

    toggle.onclick = function () {
      var isPwd = pass.type === 'password';
      pass.type = isPwd ? 'text' : 'password';
      toggle.innerHTML = isPwd ? '<i class="fas fa-eye-slash"></i>' : '<i class="fas fa-eye"></i>';
    };

    el.querySelector('#auForgot').onclick = async function () {
      var em = emailEl.value.trim();
      if (!em) {
        errEl.style.color = '#c62828';
        errEl.textContent = 'اكتب الإيميل الأول وبعدين اضغط نسيت الباسورد';
        emailEl.focus();
        return;
      }
      try {
        await A.sendPasswordResetEmail(auth, em);
        errEl.style.color = '#15803d';
        errEl.textContent = 'تم إرسال رابط تغيير الباسورد على إيميلك.';
      } catch (e) {
        errEl.style.color = '#c62828';
        errEl.textContent = 'تعذر إرسال الرابط — تأكد من صحة الإيميل.';
      }
    };

    var resetBtn = el.querySelector('#auResetCfg');
    if (resetBtn) {
      resetBtn.onclick = function () {
        showFirebaseSetup();
      };
    }

    el.querySelector('#authForm').onsubmit = async function (ev) {
      ev.preventDefault();
      errEl.style.color = '#c62828';
      errEl.textContent = '';
      var em = emailEl.value.trim();
      var pw = pass.value;
      var remember = el.querySelector('#auRemember').checked;
      if (!em || !pw) { errEl.textContent = 'اكتب الإيميل والباسورد'; return; }
      btn.disabled = true;
      btn.textContent = 'جاري الدخول…';
      try {
        await A.setPersistence(auth, remember ? A.browserLocalPersistence : A.browserSessionPersistence);
        var cred = await A.signInWithEmailAndPassword(auth, em, pw);
        await onAuthSuccess(cred.user);
      } catch (er) {
        btn.disabled = false;
        btn.textContent = 'دخول';
        var c = (er && er.code) || '';
        if (/invalid-credential|wrong-password|user-not-found|invalid-email/.test(c)) {
          errEl.textContent = 'الإيميل أو الباسورد غلط';
        } else if (/too-many-requests/.test(c)) {
          errEl.textContent = 'محاولات كثيرة جداً — استنى شوية وجرب تاني';
        } else if (/network-request-failed/.test(c)) {
          errEl.textContent = 'مفيش اتصال بالإنترنت';
        } else if (/operation-not-allowed/.test(c)) {
          errEl.textContent = 'لازم تفعّل تسجيل الدخول بـ Email/Password من Firebase Console';
        } else {
          errEl.textContent = 'تعذر الدخول (' + c + ')';
        }
      }
    };

    setTimeout(function () { try { emailEl.focus(); } catch (e) {} }, 120);
  }

  async function onAuthSuccess(user) {
    currentUser = user;
    hideOverlay();
    initDirtyFromStorage();
    await pullAll(true);
    ready = true;
    setBadge(dirtyKeys.size > 0 ? 'pend' : 'ok');
    startApp();
    if (window.__malazReloadAll) window.__malazReloadAll();
    flushDirty();
    connectRealtime();
    if (location.hash === '#acc') window.renderAccount();
  }

  // ===== Sync button click handler =====
  window.malazSyncClick = async function () {
    if (!activeConfig) {
      showFirebaseSetup();
      return;
    }
    if (!ready) return;
    setBadge('pend');
    await flushDirty();
    await pullAll(false);
    if (location.hash === '#acc') window.renderAccount();
  };

  // ===== Account, Stats, Backup & Firebase Settings Page =====
  function computeLocalStats() {
    var brokers = safeJsonParse(lget('malaz_housekeeping_v1'), { clients: [] });
    var bList = Array.isArray(brokers.clients) ? brokers.clients : [];
    var bBooks = bList.reduce(function (sum, c) {
      return sum + (Array.isArray(c.bookings) ? c.bookings.length : 0);
    }, 0);
    var res = safeJsonParse(lget('malaz_reservations_v1'), []);
    var cl = safeJsonParse(lget('malaz_clients_v1'), []);
    var wk = safeJsonParse(lget('malaz_workers_v1'), { workers: [] });
    var activeWk = Array.isArray(wk.workers) ? wk.workers.filter(function (w) { return !w.deleted; }).length : 0;
    var nt = safeJsonParse(lget('malaz_notes_v1'), []);
    var tr = safeJsonParse(lget('malaz_trash_v1'), []);
    return {
      reservations: Array.isArray(res) ? res.length : 0,
      brokers: bList.length,
      brokerBookings: bBooks,
      clients: Array.isArray(cl) ? cl.length : 0,
      workers: activeWk,
      notes: Array.isArray(nt) ? nt.length : 0,
      trash: Array.isArray(tr) ? tr.length : 0,
    };
  }

  window.renderAccount = function () {
    var box = document.getElementById('accpage');
    if (!box) return;
    if (!currentUser) {
      box.innerHTML = '<div class="card"><div class="empty">يرجى تسجيل الدخول أولاً</div></div>';
      return;
    }

    var s = computeLocalStats();
    var email = currentUser.email || 'user';
    var initials = email.trim().charAt(0).toUpperCase();
    var proj = activeConfig ? activeConfig.projectId : '—';

    box.innerHTML =
      '<div id="accImportSlot"></div>' +
      '<div class="card">' +
        '<div class="acc-head">' +
          '<div class="acc-avatar">' + esc(initials) + '</div>' +
          '<div class="acc-info">' +
            '<h3>حساب ملاذ</h3>' +
            '<div class="acc-email">' + esc(email) + '</div>' +
            '<div class="tags" style="margin-top:6px">' +
              '<span class="tag">Firebase: ' + esc(proj) + '</span>' +
              '<span class="tag g">مزامنة فورية</span>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="acc-actions">' +
          '<button class="btn sm" onclick="window.malazSyncClick()"><i class="fas fa-rotate"></i> مزامنة الآن</button>' +
          '<button class="btn gray sm" onclick="window.malazTogglePwBox()"><i class="fas fa-key"></i> تغيير الباسورد</button>' +
          '<button class="btn red sm" onclick="window.malazLogout()"><i class="fas fa-right-from-bracket"></i> تسجيل خروج</button>' +
          (window.MalazNative && window.MalazNative.openServerSetup
            ? '<button class="btn gray sm" onclick="window.MalazNative.openServerSetup()"><i class="fas fa-server"></i> تغيير رابط السيرفر</button>'
            : '') +
        '</div>' +
        '<div id="accPwBox" class="hide">' +
          '<hr class="acc-divider">' +
          '<div class="row">' +
            '<div class="f"><label>الباسورد الحالي</label><input id="pwCur" type="password" dir="ltr" autocomplete="current-password" style="text-align:left"></div>' +
            '<div class="f"><label>الباسورد الجديد</label><input id="pwNew" type="password" dir="ltr" autocomplete="new-password" minlength="6" style="text-align:left"></div>' +
          '</div>' +
          '<div class="row" style="margin-top:10px">' +
            '<button class="btn sm" onclick="window.malazChangePw()">حفظ الباسورد الجديد</button>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="card">' +
        '<h2><i class="fas fa-database" style="color:var(--gold-dark);margin-left:6px"></i> حالة التخزين السحابي (Firestore)</h2>' +
        '<div class="stats">' +
          '<div class="stat"><div>حجوزات العملاء</div><b>' + s.reservations + '</b></div>' +
          '<div class="stat"><div>البروكرات</div><b>' + s.brokers + '</b></div>' +
          '<div class="stat"><div>حجوزات البروكرات</div><b>' + s.brokerBookings + '</b></div>' +
          '<div class="stat"><div>العملاء</div><b>' + s.clients + '</b></div>' +
          '<div class="stat"><div>العمال</div><b>' + s.workers + '</b></div>' +
          '<div class="stat"><div>الملاحظات</div><b>' + s.notes + '</b></div>' +
        '</div>' +
        '<div class="sub" style="font-size:.82rem">' +
          'آخر مزامنة: <b>' + fmtDateTime(lastSyncTime) + '</b>' +
          (lastUpdatedBy ? ' بواسطة <span dir="ltr">' + esc(lastUpdatedBy) + '</span>' : '') +
        '</div>' +
      '</div>' +

      '<div class="card">' +
        '<h2><i class="fas fa-cloud-arrow-down" style="color:var(--gold-dark);margin-left:6px"></i> النسخ الاحتياطي ونقل البيانات</h2>' +
        '<div class="acc-section-grid">' +
          '<button class="btn" onclick="window.malazExportBackup()"><i class="fas fa-download"></i> تحميل نسخة احتياطية (JSON)</button>' +
          '<button class="btn gray" onclick="document.getElementById(\'accRestoreFile\').click()"><i class="fas fa-upload"></i> استعادة نسخة احتياطية</button>' +
          '<input type="file" id="accRestoreFile" class="acc-file-input" accept="application/json,.json" onchange="window.malazImportBackupFile(this)">' +
          '<button class="btn gray" onclick="window.malazImportLocalBrowser()"><i class="fas fa-mobile-screen"></i> رفع بيانات المتصفح إلى Firebase</button>' +
        '</div>' +
      '</div>' +

      '<div class="card">' +
        '<h2><i class="fas fa-users" style="color:var(--gold-dark);margin-left:6px"></i> إضافة إيميلات الفريق</h2>' +
        '<p class="sub" style="margin:0 0 10px;line-height:1.7">' +
          'لأمان أعلى، إضافة المستخدمين الجدد بتتم من <b>Firebase Console ← Authentication ← Users ← Add user</b>.<br>' +
          'أي إيميل تضيفه هناك هيقدر يسجّل دخول من جهازه ويشتغل على نفس البيانات المشتركة فوراً.' +
        '</p>' +
        (configSource === 'local'
          ? '<hr class="acc-divider">' +
            '<div class="fb-badge-row" style="margin-bottom:8px">' +
              '<b style="font-size:.9rem">كود ملف <code>firebase-config.js</code> (للنشر على كل الأجهزة):</b>' +
              '<button class="btn gray sm" onclick="window.malazCopyConfig()">نسخ الكود</button>' +
            '</div>' +
            '<div class="auth-codebox" id="fbCfgSnippet">' + esc(buildConfigFileText(activeConfig)) + '</div>' +
            '<div style="margin-top:10px"><button class="btn red sm" onclick="window.malazResetFbConfig()">إزالة إعدادات Firebase من الجهاز ده</button></div>'
          : '') +
      '</div>';

    var impSlot = document.getElementById('accImportSlot');
    if (impSlot && pendingLocalImport) {
      impSlot.innerHTML =
        '<div class="acc-banner">' +
          '<div><b>لقينا بيانات شغل محفوظة من قبل على المتصفح ده!</b><small>اضغط "رفع الآن" عشان تتحفظ على Firebase وتظهر على كل أجهزتك.</small></div>' +
          '<button class="btn sm" onclick="window.malazImportPending()">رفع الآن</button>' +
        '</div>';
    }
  };

  window.malazTogglePwBox = function () {
    var box = document.getElementById('accPwBox');
    if (box) box.classList.toggle('hide');
  };

  window.malazChangePw = async function () {
    var cur = document.getElementById('pwCur').value;
    var nw = document.getElementById('pwNew').value;
    if (!cur || nw.length < 6) {
      alert('اكتب الباسورد الحالي والجديد (6 حروف على الأقل)');
      return;
    }
    try {
      var cred = A.EmailAuthProvider.credential(currentUser.email, cur);
      await A.reauthenticateWithCredential(currentUser, cred);
      await A.updatePassword(currentUser, nw);
      document.getElementById('pwCur').value = '';
      document.getElementById('pwNew').value = '';
      document.getElementById('accPwBox').classList.add('hide');
      toast('تم تغيير الباسورد بنجاح');
    } catch (err) {
      var c = (err && err.code) || '';
      alert(/wrong-password|invalid-credential/.test(c) ? 'الباسورد الحالي غلط' : 'تعذر تغيير الباسورد (' + c + ')');
    }
  };

  window.malazLogout = async function () {
    if (!confirm('هل تريد تسجيل الخروج من الجهاز ده؟')) return;
    await flushDirty();
    disconnectRealtime();
    try { await A.signOut(auth); } catch (e) {}
    ready = false;
    currentUser = null;
    clearCachedData();
    location.hash = '';
    location.reload();
  };

  window.malazExportBackup = async function () {
    await flushDirty();
    var data = getLocalSnapshot();
    var backup = {
      app: 'malaz-housekeeping',
      formatVersion: 1,
      storage: 'firebase-firestore',
      exportedAt: new Date().toISOString(),
      data: data,
    };
    var d = new Date();
    var stamp = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    var fname = 'malaz-backup-' + stamp + '.json';
    var jsonStr = JSON.stringify(backup, null, 2);
    if (window.MalazNative && window.MalazNative.saveBase64File) {
      var b64 = btoa(unescape(encodeURIComponent(jsonStr)));
      window.MalazNative.saveBase64File(fname, 'application/json', b64);
      toast('تم حفظ النسخة الاحتياطية في التنزيلات');
      return;
    }
    var blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    toast('تم تحميل النسخة الاحتياطية');
  };

  async function uploadBulkMap(entries) {
    var keys = Object.keys(entries).filter(function (k) { return KEYS.indexOf(k) >= 0; });
    if (keys.length === 0) throw new Error('EMPTY_BACKUP');
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var val = typeof entries[k] === 'string' ? entries[k] : JSON.stringify(entries[k]);
      lset(k, val);
      dirtyKeys.add(k);
      await pushKey(k);
    }
    if (window.__malazReloadAll) window.__malazReloadAll();
  }

  window.malazImportBackupFile = function (input) {
    var file = input && input.files && input.files[0];
    if (!file) return;
    if (!confirm('استعادة النسخة الاحتياطية هيستبدل البيانات الموجودة حالياً على Firebase. متابعة؟')) {
      input.value = '';
      return;
    }
    var reader = new FileReader();
    reader.onload = async function () {
      try {
        var json = JSON.parse(String(reader.result || '{}'));
        var source = json && json.data && typeof json.data === 'object' ? json.data : json;
        await uploadBulkMap(source);
        pendingLocalImport = null;
        toast('تم استعادة النسخة الاحتياطية ورفعها على Firebase');
        window.renderAccount();
      } catch (err) {
        alert('ملف النسخة الاحتياطية غير صالح أو تعذر الرفع');
      } finally {
        input.value = '';
      }
    };
    reader.readAsText(file, 'utf-8');
  };

  window.malazImportPending = async function () {
    if (!pendingLocalImport) return;
    try {
      await uploadBulkMap(pendingLocalImport);
      pendingLocalImport = null;
      toast('تم رفع البيانات إلى Firebase بنجاح');
      window.renderAccount();
    } catch (err) {
      alert('تعذر رفع البيانات — تأكد من الإنترنت وقواعد Firestore');
    }
  };

  window.malazImportLocalBrowser = async function () {
    var snap = getLocalSnapshot();
    if (!hasMeaningfulData(snap)) {
      alert('لا توجد بيانات محفوظة محلياً في المتصفح ده.');
      return;
    }
    if (!confirm('رفع كل البيانات الحالية في المتصفح إلى Firebase ومزامنتها مع كل الأجهزة؟')) return;
    try {
      await uploadBulkMap(snap);
      pendingLocalImport = null;
      toast('تم رفع البيانات إلى Firebase بنجاح');
      window.renderAccount();
    } catch (err) {
      alert('تعذر رفع البيانات — تأكد من الإنترنت وقواعد Firestore');
    }
  };

  window.malazCopyConfig = function () {
    if (!activeConfig) return;
    var text = buildConfigFileText(activeConfig);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('تم نسخ كود firebase-config.js'); }).catch(function () {});
    } else {
      alert(text);
    }
  };

  window.malazResetFbConfig = function () {
    if (!confirm('إزالة إعدادات Firebase المحفوظة على الجهاز ده؟')) return;
    ldel(FB_CFG_STORAGE_KEY);
    location.reload();
  };

  // ===== Boot Firebase =====
  async function initFirebaseAndBoot() {
    try {
      var modules = await tmo(
        Promise.all([
          import(BASE + 'firebase-app.js'),
          import(BASE + 'firebase-firestore.js'),
          import(BASE + 'firebase-auth.js'),
        ]),
        15000
      );
      var appMod = modules[0];
      fs = modules[1];
      A = modules[2];

      fbApp = appMod.getApps().length ? appMod.getApps()[0] : appMod.initializeApp(activeConfig);
      fdb = fs.getFirestore(fbApp);
      auth = A.getAuth(fbApp);

      var user = await tmo(
        new Promise(function (resolve) {
          var un = A.onAuthStateChanged(auth, function (u) {
            un();
            resolve(u);
          });
        }),
        8000
      ).catch(function () { return null; });

      if (!user) {
        setBadge('local');
        showLogin();
        return;
      }
      await onAuthSuccess(user);
    } catch (err) {
      console.error('Firebase init error:', err);
      setBadge('err');
      if (configSource === 'local') {
        showFirebaseSetup('تعذر الاتصال بـ Firebase — راجع الكود اللي لصقته أو الاتصال بالإنترنت.');
      } else {
        showLogin('تعذر الاتصال بـ Firebase — تأكد من الإنترنت وجرب تاني.');
      }
    }
  }

  // ===== Pull-to-Refresh (سحب الشاشة من فوق لتحت للتحديث والمزامنة) =====
  var ptrInitialized = false;
  function initPullToRefresh() {
    if (ptrInitialized) return;
    ptrInitialized = true;
    var box = document.getElementById('ptrBox');
    var ico = document.getElementById('ptrIco');
    var txt = document.getElementById('ptrTxt');
    if (!box || !ico || !txt) return;

    var THRESHOLD = 68;
    var MAX_PULL = 140;
    var HOLD_Y = 72;
    var startY = 0;
    var startX = 0;
    var pullDist = 0;
    var tracking = false;
    var locked = null; // null | 'ptr' | 'no'
    var refreshing = false;

    function isBlocked(target) {
      var authOv = document.getElementById('authOverlay');
      if (authOv && !authOv.classList.contains('hide')) return true;
      var drawer = document.getElementById('drawer');
      if (drawer && drawer.classList.contains('on')) return true;
      var cal = document.getElementById('calbox');
      if (cal && cal.classList.contains('on')) return true;
      if (document.querySelector('dialog[open]')) return true;
      if (target && target.closest && target.closest('.drawer,.ov,.calbox,dialog,#authOverlay,input,textarea,select')) {
        return true;
      }
      return false;
    }

    function scrollTopNow() {
      return window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    }

    function setVisual(y, anim, opacityDist) {
      box.classList.toggle('anim', Boolean(anim));
      box.style.transform = 'translateY(' + Math.round(y) + 'px)';
      var op = opacityDist !== undefined ? opacityDist : (y > -50 ? 1 : 0);
      box.style.opacity = String(op);
    }

    function updatePull(dist) {
      var readyPull = dist >= THRESHOLD;
      var ty = -64 + Math.min(160, (dist / THRESHOLD) * 136);
      setVisual(ty, false, dist > 6 ? Math.min(1, dist / 34) : 0);
      box.classList.toggle('ready', readyPull);
      txt.textContent = readyPull ? 'اترك للتحديث' : 'اسحب للتحديث';
      ico.style.transform = 'rotate(' + Math.round(Math.min(180, (dist / THRESHOLD) * 180)) + 'deg)';
    }

    function resetBox() {
      box.classList.remove('ready', 'loading');
      ico.style.transform = '';
      setVisual(-64, true, 0);
    }

    function finishRefresh() {
      var startedAt = Date.now();
      refreshing = true;
      box.classList.remove('ready');
      box.classList.add('loading');
      txt.textContent = 'جاري التحديث…';
      ico.style.transform = '';
      setVisual(HOLD_Y, true, 1);

      Promise.resolve()
        .then(function () { return window.malazSyncClick ? window.malazSyncClick() : null; })
        .catch(function () {})
        .finally(function () {
          var wait = Math.max(0, 500 - (Date.now() - startedAt));
          setTimeout(function () {
            refreshing = false;
            resetBox();
          }, wait);
        });
    }

    function handleStart(clientX, clientY, target) {
      if (refreshing || !ready) return;
      if (scrollTopNow() > 2 || isBlocked(target)) {
        tracking = false;
        return;
      }
      startX = clientX;
      startY = clientY;
      pullDist = 0;
      locked = null;
      tracking = true;
      box.classList.remove('anim');
    }

    function handleMove(clientX, clientY, preventFn) {
      if (!tracking || refreshing) return;
      var dx = clientX - startX;
      var dy = clientY - startY;
      if (locked === null) {
        if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
        if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15 && scrollTopNow() <= 2) {
          locked = 'ptr';
        } else {
          locked = 'no';
          tracking = false;
          return;
        }
      }
      if (locked !== 'ptr') return;
      if (dy <= 0) {
        pullDist = 0;
        updatePull(0);
        return;
      }
      if (preventFn) preventFn();
      // Gentle rubber-band resistance
      pullDist = Math.min(MAX_PULL, dy * 0.55);
      updatePull(pullDist);
    }

    function handleEnd() {
      if (!tracking) return;
      var shouldRefresh = locked === 'ptr' && pullDist >= THRESHOLD;
      tracking = false;
      locked = null;
      if (shouldRefresh) {
        finishRefresh();
      } else {
        resetBox();
      }
    }

    document.addEventListener('touchstart', function (e) {
      if (!e.touches || e.touches.length !== 1) return;
      handleStart(e.touches[0].clientX, e.touches[0].clientY, e.target);
    }, { passive: true });

    document.addEventListener('touchmove', function (e) {
      if (!tracking || !e.touches || e.touches.length !== 1) return;
      handleMove(e.touches[0].clientX, e.touches[0].clientY, function () {
        if (e.cancelable) e.preventDefault();
      });
    }, { passive: false });

    document.addEventListener('touchend', handleEnd, { passive: true });
    document.addEventListener('touchcancel', handleEnd, { passive: true });

    // Expose hook so embedded Workers & Clients iframes trigger the exact same PTR
    window.__malazPtr = {
      start: function (x, y) { handleStart(x, y, null); },
      move: function (x, y) { handleMove(x, y, null); },
      end: handleEnd,
    };
  }

  function boot() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js').catch(function () {});
    }
    initPullToRefresh();
    activeConfig = resolveConfig();
    if (!activeConfig) {
      setBadge('local');
      showFirebaseSetup();
      return;
    }
    initFirebaseAndBoot();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
