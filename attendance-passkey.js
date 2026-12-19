// SHAYEGAN ATTENDANCE v3 — Passkey (WebAuthn) QR check-in
// ---------------------------------------------------------------------------
// The professor's browser is the entire relying party. There is NO backend:
//   * Students create a passkey on their own phone. The private key never
//     leaves the phone (iCloud Keychain / Google Password Manager); the
//     biometric unlock (Face ID / fingerprint / PIN) happens on-device and
//     is never seen by this page.
//   * Only the credential ID + public key (SPKI) travel back to the professor
//     as a QR code / pasted text, and are stored in the professor browser's
//     localStorage. No image, no biometric template, nothing secret is stored.
//   * Check-in: the professor page issues a random challenge as a QR code.
//     The student's phone signs it with the passkey (user verification
//     required). The signed assertion returns as a QR code and is verified
//     here with WebCrypto: challenge freshness, origin, rpIdHash, UP/UV
//     flags and the ECDSA P-256 signature.
//
// The pure verification core below is importable in Node (tests/test-passkey.js)
// and has no DOM dependencies. Browser UI code is guarded at the bottom.

'use strict';

(function (global) {

  // ============================ PURE CORE ============================

  var subtle = (global.crypto && global.crypto.subtle) || null;

  // ---- base64url ----
  function b64uEncode(bytes) {
    var bin = '';
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (var i = 0; i < u8.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64uDecode(str) {
    var s = String(str).trim().replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function utf8(str) { return new TextEncoder().encode(str); }
  function fromUtf8(bytes) { return new TextDecoder().decode(bytes); }

  function bytesEqual(a, b) {
    if (a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  function sha256(bytes) {
    return subtle.digest('SHA-256', bytes).then(function (buf) { return new Uint8Array(buf); });
  }
  function sha256Hex(bytes) {
    return sha256(bytes).then(function (h) {
      return Array.from(h, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }

  // ---- ECDSA DER signature -> raw r||s (WebCrypto wants raw) ----
  // DER: SEQUENCE { INTEGER r, INTEGER s }. Integers may carry a leading 0x00
  // (sign padding) or be shorter than the curve size (leading zeros omitted).
  function derToRaw(der, size) {
    size = size || 32;
    var u8 = der instanceof Uint8Array ? der : new Uint8Array(der);
    var pos = 0;
    function readLen() {
      var len = u8[pos++];
      if (len & 0x80) {
        var n = len & 0x7f, v = 0;
        for (var i = 0; i < n; i++) v = (v << 8) | u8[pos++];
        return v;
      }
      return len;
    }
    function readInt() {
      if (u8[pos++] !== 0x02) throw new Error('DER: expected INTEGER');
      var len = readLen();
      var bytes = u8.subarray(pos, pos + len);
      pos += len;
      // strip sign-padding zeros, then left-pad to curve size
      var start = 0;
      while (start < bytes.length - 1 && bytes[start] === 0x00) start++;
      bytes = bytes.subarray(start);
      if (bytes.length > size) throw new Error('DER: integer longer than curve size');
      var out = new Uint8Array(size);
      out.set(bytes, size - bytes.length);
      return out;
    }
    if (u8[pos++] !== 0x30) throw new Error('DER: expected SEQUENCE');
    readLen(); // sequence length (not needed further)
    var r = readInt(), s = readInt();
    var raw = new Uint8Array(size * 2);
    raw.set(r, 0); raw.set(s, size);
    return raw;
  }

  // ---- authenticatorData parsing ----
  // Layout: rpIdHash(32) || flags(1) || signCount(4, big-endian) || [attested cred data / extensions]
  function parseAuthData(bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (u8.length < 37) throw new Error('authenticatorData too short (' + u8.length + ' bytes)');
    var flags = u8[32];
    return {
      rpIdHash: u8.subarray(0, 32),
      flags: flags,
      up: !!(flags & 0x01),   // user present
      uv: !!(flags & 0x04),   // user verified (biometric / PIN)
      be: !!(flags & 0x08),   // backup eligible (synced passkey)
      bs: !!(flags & 0x10),   // backed up
      signCount: ((u8[33] << 24) | (u8[34] << 16) | (u8[35] << 8) | u8[36]) >>> 0
    };
  }

  // ---- assertion verification (the heart of the system) ----
  // opts: {
  //   publicKeySpki: Uint8Array,        // enrolled SPKI public key
  //   authenticatorData: Uint8Array,
  //   clientDataJSON: Uint8Array,
  //   signatureDer: Uint8Array,         // WebAuthn ES256 signatures are DER
  //   expectedChallenges: [base64url],  // accepted window (current + previous)
  //   expectedOrigin: 'https://kirtooshayegan.com',
  //   rpId: 'kirtooshayegan.com',
  //   requireUV: true (default)
  // }
  // Returns { ok, reason, uv, signCount, assertionHash } — never throws for
  // a merely-invalid assertion; reason explains every rejection.
  function verifyAssertion(opts) {
    var fail = function (reason, extra) {
      var r = { ok: false, reason: reason, uv: false, signCount: 0, assertionHash: null };
      if (extra) for (var k in extra) r[k] = extra[k];
      return r;
    };
    return Promise.resolve().then(function () {
      // 1. clientDataJSON structure
      var clientData;
      try { clientData = JSON.parse(fromUtf8(opts.clientDataJSON)); }
      catch (e) { return fail('clientDataJSON is not valid JSON'); }
      if (clientData.type !== 'webauthn.get') return fail('clientData type is "' + clientData.type + '", expected webauthn.get');
      if (opts.expectedChallenges.indexOf(clientData.challenge) === -1)
        return fail('challenge not in the accepted window (stale or replayed QR)');
      if (clientData.origin !== opts.expectedOrigin)
        return fail('origin mismatch: assertion was made for ' + clientData.origin);
      if (clientData.crossOrigin) return fail('cross-origin assertion rejected');

      // 2. authenticatorData: rpIdHash + flags
      var auth;
      try { auth = parseAuthData(opts.authenticatorData); }
      catch (e) { return fail(e.message); }
      if (!auth.up) return fail('user-presence (UP) flag not set', { uv: auth.uv });
      if (opts.requireUV !== false && !auth.uv)
        return fail('user-verification (UV) flag not set — biometric/PIN unlock did not happen', { uv: false, signCount: auth.signCount });

      return sha256(utf8(opts.rpId)).then(function (expectedHash) {
        if (!bytesEqual(auth.rpIdHash, expectedHash))
          return fail('rpIdHash mismatch — credential was created for a different domain', { uv: auth.uv, signCount: auth.signCount });

        // 3. signature: ECDSA P-256 over authenticatorData || SHA-256(clientDataJSON)
        return sha256(opts.clientDataJSON).then(function (clientHash) {
          var signed = new Uint8Array(opts.authenticatorData.length + clientHash.length);
          signed.set(opts.authenticatorData, 0);
          signed.set(clientHash, opts.authenticatorData.length);
          var rawSig;
          try { rawSig = derToRaw(opts.signatureDer, 32); }
          catch (e) { return fail('signature is not valid DER: ' + e.message, { uv: auth.uv, signCount: auth.signCount }); }
          return subtle.importKey('spki', opts.publicKeySpki,
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']
          ).then(function (key) {
            return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, rawSig, signed);
          }).then(function (valid) {
            if (!valid) return fail('ECDSA signature does not verify against the enrolled public key',
              { uv: auth.uv, signCount: auth.signCount });
            return sha256Hex(opts.signatureDer).then(function (hash) {
              return { ok: true, reason: 'verified', uv: auth.uv, signCount: auth.signCount, assertionHash: hash };
            });
          }).catch(function (e) {
            return fail('public key import / verification error: ' + (e && e.message || e),
              { uv: auth.uv, signCount: auth.signCount });
          });
        });
      });
    });
  }

  // ---- QR / paste payload envelope ----
  // "PK1." + base64url(utf8 JSON). Compact enough for one QR code, and the
  // prefix makes pasted text unambiguous. decodePayload also accepts a full
  // URL containing the payload in a #p= fragment or ?p= parameter.
  function encodePayload(obj) {
    return 'PK1.' + b64uEncode(utf8(JSON.stringify(obj)));
  }
  function decodePayload(text) {
    var s = String(text || '').trim();
    var m = s.match(/PK1\.[A-Za-z0-9_-]+/);
    if (!m) throw new Error('No PK1 payload found in the scanned/pasted text.');
    var obj = JSON.parse(fromUtf8(b64uDecode(m[0].slice(4))));
    if (!obj || typeof obj !== 'object' || !obj.t) throw new Error('Payload is missing its type field.');
    return obj;
  }

  // ---- roster (copied from attendance.js; 84 people) ----
    var ROSTER = [
    { name: "Fatemeh Ashtarian", nameFa: "فاطمه اشتریان", role: "student" },
    { name: "Ilya Afzali", nameFa: "ایلیا افضلی", role: "student" },
    { name: "Mohammad Mahdi Eqlimi", nameFa: "محمدمهدی اقلیمی", role: "student" },
    { name: "Parham Amiri", nameFa: "پرهام امیری", role: "student" },
    { name: "Mahdis Amiri", nameFa: "مهدیس امیری", role: "student" },
    { name: "Kian Amini", nameFa: "کیان امینی", role: "student" },
    { name: "Ali Olya", nameFa: "علی اولیا", role: "student" },
    { name: "Mohammad Mahdi Baqeri", nameFa: "محمدمهدی باقری", role: "student" },
    { name: "Hossein Balazadeh Qazijahani", nameFa: "حسین بالازاده قاضیجهانی", role: "student" },
    { name: "Bahareh Bakhtiari", nameFa: "بهاره بختیاری", role: "student" },
    { name: "Amir Mohammad Barari", nameFa: "امیرمحمد براری", role: "student" },
    { name: "Pedram Barakat Mal Amir", nameFa: "پدرام برکت مال امیر", role: "student" },
    { name: "Reyhaneh Barhakht", nameFa: "ریحانه برهخت", role: "student" },
    { name: "Shayan Bashartloo", nameFa: "شایان بشارتلو", role: "student" },
    { name: "Alireza Bahramvand", nameFa: "علیرضا بهرام وند", role: "student" },
    { name: "Meraj Pourhosseini", nameFa: "معراج پورحسینی", role: "student" },
    { name: "Mohammad Reza Pirhadi", nameFa: "محمدرضا پیرهادی", role: "student" },
    { name: "Sina Piroozmandan", nameFa: "سینا پیروزمندان", role: "student" },
    { name: "Mohammad Taqi Zadeh Beyrami", nameFa: "محمد تقی زاده بیرامی", role: "student" },
    { name: "Teta Sabeti", nameFa: "تتا ثابتی", role: "student" },
    { name: "Narges Jafari", nameFa: "نرگس جعفری", role: "student" },
    { name: "Mohammad Amin Jangi", nameFa: "محمدامین جنگی", role: "student" },
    { name: "Ghazal Haji Ahmadi Barforoush", nameFa: "غزل حاجی احمدی بارفروش", role: "student" },
    { name: "Shayan Khademi", nameFa: "شایان خادمی", role: "student" },
    { name: "Parsa Khodayari", nameFa: "پارسا خدایاری", role: "student" },
    { name: "Paria Khalili", nameFa: "پریا خلیلی", role: "student" },
    { name: "Arman Khorshidi", nameFa: "ارمان خورشیدی", role: "student" },
    { name: "Ahmad Reza Dehqan", nameFa: "احمدرضا دهقان", role: "student" },
    { name: "Amir Ali Dehqani", nameFa: "امیرعلی دهقانی", role: "student" },
    { name: "Maryam Zolqadr", nameFa: "مریم ذوالقدر", role: "student" },
    { name: "Bardiya Raeisian", nameFa: "بردیا رئیسیان", role: "student" },
    { name: "Fatemeh Raeisi Hasani", nameFa: "فاطمه رئیسی حسنی", role: "student" },
    { name: "Zahra Rajabi", nameFa: "زهرا رجبی", role: "student" },
    { name: "Mohammad Hossein Rostami", nameFa: "محمدحسین رستمی", role: "student" },
    { name: "Ali Rezaei", nameFa: "علی رضائی", role: "student" },
    { name: "Ali Rouhi", nameFa: "علی روحی", role: "student" },
    { name: "Mostafa Zarei", nameFa: "مصطفی زارعی", role: "student" },
    { name: "Mohammad Zangeneh", nameFa: "محمد زنگنه", role: "student" },
    { name: "Parsa Saeednia", nameFa: "پارسا سعیدنیا", role: "student" },
    { name: "Farid Soltani", nameFa: "فرید سلطانی", role: "guest" },
    { name: "Mohammad Souri", nameFa: "محمد سوری", role: "student" },
    { name: "Mozhan Seyed Ali Lavasani", nameFa: "موژان سیدعلی لواسانی", role: "student" },
    { name: "Mehdi Seifi Pour", nameFa: "مهدی سیفی پور", role: "professor" },
    { name: "Fatemeh Shaeri", nameFa: "فاطمه شاعری", role: "student" },
    { name: "Seyed Mohammad Javad Sharifi", nameFa: "سیدمحمدجواد شریفی", role: "student" },
    { name: "Helia Sadeqi", nameFa: "هلیا صادقی", role: "student" },
    { name: "Bardiya Safari", nameFa: "بردیا صفری", role: "student" },
    { name: "Amir Hossein Safari", nameFa: "امیرحسین صفری", role: "student" },
    { name: "Shahla Zia", nameFa: "شهلا ضیاء", role: "student" },
    { name: "Teta Talebi", nameFa: "تتا طالبی", role: "student" },
    { name: "Arash Taheri Fard", nameFa: "ارش طاهری فرد", role: "student" },
    { name: "Amir Hossein Aref", nameFa: "امیرحسین عارف", role: "student" },
    { name: "Mohammad Sadra Abbasi", nameFa: "محمدصدرا عباسی", role: "student" },
    { name: "Paniz Alam ol-Hoda", nameFa: "پانیذ علم الهدی", role: "student" },
    { name: "Reyhaneh Ali Mohammadi", nameFa: "ریحانه علی محمدی", role: "student" },
    { name: "Bahareh Einollahi", nameFa: "بهاره عین اللهی", role: "student" },
    { name: "Kian Fotovat", nameFa: "کیان فتوت", role: "student" },
    { name: "Alireza Farahi Qahi", nameFa: "علیرضا فرهی قهی", role: "student" },
    { name: "Arian Feiz Abadi", nameFa: "آرین فیض آبادی", role: "student" },
    { name: "Mohammad Hossein Kordbacheh Mafi", nameFa: "محمدحسین کردبچه‌ای مافی", role: "student" },
    { name: "Zanko Karimi", nameFa: "زانکو کریمی", role: "student" },
    { name: "Parsa Kafshdouzi Boukani", nameFa: "پارسا کفش دوزی بوکانی", role: "student" },
    { name: "Mohaddeseh Mojahed", nameFa: "محدثه مجاهد", role: "student" },
    { name: "Parisa Mohammadi", nameFa: "پریسا محمدی", role: "student" },
    { name: "Ali Mohammadi", nameFa: "علی محمدی", role: "student" },
    { name: "Seyed Hamid Mahmoudi", nameFa: "سیدحمید محمودی", role: "student" },
    { name: "Najmeh Madadi", nameFa: "نجمه مددی", role: "student" },
    { name: "Mohammad Moshiri Belasour", nameFa: "محمد مشیری بلاسور", role: "guest" },
    { name: "Shayan Maleki", nameFa: "شایان ملکی", role: "student" },
    { name: "Mohammad Sadeq Mahdavi Pour", nameFa: "محمدصادق مهدوی پور", role: "student" },
    { name: "Ali Mahdian", nameFa: "علی مهدیان", role: "student" },
    { name: "Seyed Mani Mirshabani", nameFa: "سیدمانی میرشعبانی", role: "student" },
    { name: "Seyed Alireza Mirshafiei", nameFa: "سیدعلیرضا میرشفیعی", role: "student" },
    { name: "Hooman Mirnouri", nameFa: "هومن میرنوری", role: "student" },
    { name: "Atousa Naeij Nouri", nameFa: "اتوسا نائیج نوری", role: "student" },
    { name: "Asal Naderi", nameFa: "عسل نادری", role: "student" },
    { name: "Zahra Najmi", nameFa: "زهرا نجمی", role: "student" },
    { name: "Samina Nemati", nameFa: "ثمینا نعمتی", role: "student" },
    { name: "Kasra Nahavandi", nameFa: "کسری نهاوندی", role: "student" },
    { name: "Amir Hossein Nourani", nameFa: "امیرحسین نورانی", role: "student" },
    { name: "Melina Norouztajari", nameFa: "ملینا نوروزطجری", role: "student" },
    { name: "Aydin Niazmand", nameFa: "ایدین نیازمند", role: "guest" },
    { name: "Mohammad Niazi", nameFa: "محمد نیازی", role: "student" },
    { name: "Mohammad Vaziri", nameFa: "محمد وزیری", role: "student" }
  ];

  var PK = {
    b64uEncode: b64uEncode, b64uDecode: b64uDecode,
    derToRaw: derToRaw, parseAuthData: parseAuthData,
    verifyAssertion: verifyAssertion,
    encodePayload: encodePayload, decodePayload: decodePayload,
    sha256Hex: sha256Hex, ROSTER: ROSTER
  };
  global.PK = PK;
  if (typeof module !== 'undefined' && module.exports) module.exports = PK;

  // ============================ BROWSER UI ============================
  if (typeof document === 'undefined') return;

  var LS_PROF = 'shayegan_passkey_prof_v1';
  var LS_STUDENT = 'shayegan_passkey_student_v1';
  var CHALLENGE_ROTATE_MS = 40000; // rotate every 40 s, accept current + previous

  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function randBytes(n) { return crypto.getRandomValues(new Uint8Array(n)); }
  function nowIso() { return new Date().toISOString(); }

  // ---------- professor store ----------
  function loadProf() {
    try {
      var raw = localStorage.getItem(LS_PROF);
      if (raw) { var d = JSON.parse(raw); if (d && d.creds && d.log) return d; }
    } catch (e) { /* fall through */ }
    return { creds: {}, log: [] }; // creds: { rosterIndex: {cred, spki, enrolledAt} }
  }
  function saveProf() { localStorage.setItem(LS_PROF, JSON.stringify(prof)); }
  var prof = loadProf();

  function loadStudent() {
    try { return JSON.parse(localStorage.getItem(LS_STUDENT)) || null; } catch (e) { return null; }
  }
  function saveStudent(v) { localStorage.setItem(LS_STUDENT, JSON.stringify(v)); }

  // ---------- session state (professor, in-memory) ----------
  var session = null; // { id, startedAt, challenges: [currentB64u, previousB64u], timer, countdownTimer, nextRotateAt }

  // ---------- QR rendering (qrcode-generator CDN, text fallback) ----------
  function renderQR(el, text) {
    el.innerHTML = '';
    if (typeof qrcode === 'undefined') {
      el.innerHTML = '<p class="warn">QR library did not load (offline?). Use the copy/paste text below instead.</p>';
      return;
    }
    try {
      var qr = qrcode(0, 'M'); // 0 = auto version
      qr.addData(text);
      qr.make();
      el.innerHTML = qr.createSvgTag({ cellSize: 6, margin: 16, scalable: true });
      var svg = el.querySelector('svg');
      if (svg) { svg.setAttribute('class', 'qr-svg'); svg.removeAttribute('width'); svg.removeAttribute('height'); }
    } catch (e) {
      el.innerHTML = '<p class="warn">Could not render QR (' + esc(e.message) + '). Use the copy/paste text below.</p>';
    }
  }

  function showPayload(qrEl, textEl, text) {
    renderQR(qrEl, text);
    textEl.value = text;
  }

  function copyText(textEl, btn) {
    textEl.select();
    var done = function () { var old = btn.textContent; btn.textContent = 'Copied ✓'; setTimeout(function () { btn.textContent = old; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(textEl.value).then(done, done);
    else { try { document.execCommand('copy'); } catch (e) {} done(); }
  }

  // ---------- camera scanning (jsQR CDN, paste fallback) ----------
  var scanState = null; // { stream, raf, onResult }
  function stopScan() {
    if (!scanState) return;
    cancelAnimationFrame(scanState.raf);
    scanState.stream.getTracks().forEach(function (t) { t.stop(); });
    scanState = null;
    $('scanVideo').style.display = 'none';
    $('scanStartBtn').disabled = false;
    $('scanStopBtn').disabled = true;
  }
  function startScan(onResult) {
    var status = $('scanStatus');
    if (typeof jsQR === 'undefined') { status.textContent = 'QR decoder library did not load — paste the payload text instead.'; return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      status.textContent = 'Camera API unavailable in this browser — paste the payload text instead.'; return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } }).then(function (stream) {
      var video = $('scanVideo');
      video.srcObject = stream; video.style.display = 'block';
      video.setAttribute('playsinline', ''); video.play();
      $('scanStartBtn').disabled = true; $('scanStopBtn').disabled = false;
      status.textContent = 'Camera on — point it at the student\u2019s QR code.';
      var canvas = document.createElement('canvas');
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      scanState = { stream: stream, raf: 0, onResult: onResult };
      var tick = function () {
        if (!scanState) return;
        if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth) {
          canvas.width = video.videoWidth; canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0);
          var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          var code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
          if (code && code.data) {
            var cb = scanState.onResult;
            stopScan();
            status.textContent = 'QR scanned ✓';
            cb(code.data);
            return;
          }
        }
        scanState.raf = requestAnimationFrame(tick);
      };
      tick();
    }).catch(function (e) {
      status.textContent = 'Camera denied or unavailable (' + e.name + ') — paste the payload text instead.';
    });
  }

  // ---------- result banner ----------
  function showResult(el, ok, html) {
    el.className = 'result ' + (ok ? 'ok' : 'err');
    el.innerHTML = html;
    el.style.display = 'block';
  }

  // ---------- roster selects ----------
  function fillRosterSelect(sel, includeProfessor) {
    sel.innerHTML = '';
    ROSTER.forEach(function (p, i) {
      if (p.role === 'professor' && !includeProfessor) return;
      var opt = document.createElement('option');
      opt.value = i;
      opt.textContent = (i + 1) + '. ' + p.name + (p.role !== 'student' ? ' (' + p.role + ')' : '');
      sel.appendChild(opt);
    });
  }

  function renderRosterStatus() {
    var tb = $('rosterBody');
    var enrolled = 0;
    tb.innerHTML = ROSTER.map(function (p, i) {
      var c = prof.creds[i];
      if (c) enrolled++;
      var inSession = session && prof.log.some(function (e) { return e.sid === session.id && e.i === i; });
      return '<tr><td>' + (i + 1) + '</td><td>' + esc(p.name) + '<br><span class="fa" dir="rtl">' + esc(p.nameFa) + '</span></td>' +
        '<td>' + esc(p.role) + '</td>' +
        '<td>' + (c ? '<span class="badge ok-badge">passkey enrolled</span>' : '<span class="badge">not enrolled</span>') + '</td>' +
        '<td>' + (inSession ? '<span class="badge ok-badge">present ✓</span>' : '') + '</td>' +
        '<td>' + (c ? '<button class="mini danger" data-revoke="' + i + '">Revoke</button>' : '') + '</td></tr>';
    }).join('');
    $('enrolledCount').textContent = enrolled + ' / ' + ROSTER.length + ' enrolled';
    tb.querySelectorAll('[data-revoke]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var i = btn.getAttribute('data-revoke');
        if (confirm('Revoke the passkey for ' + ROSTER[i].name + '? They will need to re-enroll.')) {
          delete prof.creds[i]; saveProf(); renderRosterStatus();
        }
      });
    });
  }

  function renderLog() {
    var tb = $('logBody');
    var rows = prof.log.slice().reverse().map(function (e) {
      return '<tr><td>' + esc(e.name) + '</td><td>' + esc(e.sid) + '</td><td>' + esc(e.ts) + '</td>' +
        '<td>' + (e.uv ? 'UV ✓' : '—') + '</td><td>' + esc(e.method) + '</td>' +
        '<td class="mono">' + esc((e.hash || '').slice(0, 16)) + (e.hash ? '…' : '') + '</td></tr>';
    }).join('');
    tb.innerHTML = rows || '<tr><td colspan="6" class="muted">No check-ins logged yet.</td></tr>';
    var present = session ? prof.log.filter(function (e) { return e.sid === session.id; }).length : 0;
    $('sessionSummary').textContent = session
      ? 'Session ' + session.id + ' — ' + present + ' checked in'
      : 'No active session';
  }

  // ---------- enrollment (professor side) ----------
  var pendingEnroll = null; // { i, code } — one-time code awaiting the result QR
  function startEnrollment() {
    var i = parseInt($('enrollSelect').value, 10);
    var code = b64uEncode(randBytes(16));
    pendingEnroll = { i: i, code: code };
    var url = location.origin + location.pathname +
      '?mode=student&act=enroll&i=' + i + '&code=' + code;
    showPayload($('enrollQr'), $('enrollUrlText'), url);
    $('enrollHint').innerHTML = 'Ask <strong>' + esc(ROSTER[i].name) + '</strong> to scan this with their phone camera. ' +
      'They create the passkey (Face ID / fingerprint / PIN), then show you the result QR their phone displays — scan or paste it below. ' +
      'Do this in person: supervised enrollment is the trust root of the whole system.';
    $('enrollResultBox').style.display = 'block';
  }

  function acceptEnrollment(text) {
    var el = $('enrollResult');
    var payload;
    try { payload = decodePayload(text); }
    catch (e) { showResult(el, false, '✗ ' + esc(e.message)); return; }
    if (payload.t !== 'enroll') { showResult(el, false, '✗ That is a "' + esc(payload.t) + '" payload, not an enrollment result.'); return; }
    var i = payload.i;
    if (!ROSTER[i]) { showResult(el, false, '✗ Roster index ' + esc(i) + ' does not exist.'); return; }
    if (!pendingEnroll || pendingEnroll.i !== i || pendingEnroll.code !== payload.code) {
      showResult(el, false, '✗ One-time code mismatch for ' + esc(ROSTER[i].name) +
        ' — this result does not belong to the enrollment you just started. Start enrollment again and use the fresh QR.');
      return;
    }
    // duplicate checks
    if (prof.creds[i]) {
      showResult(el, false, '⚠ ' + esc(ROSTER[i].name) + ' already has an enrolled passkey. ' +
        'Revoke it in the roster table first if this is a legitimate re-enrollment (new phone). Nothing was overwritten.');
      return;
    }
    var dup = Object.keys(prof.creds).find(function (k) { return prof.creds[k].cred === payload.cred; });
    if (dup !== undefined) {
      showResult(el, false, '⚠ This exact credential is already enrolled for ' + esc(ROSTER[dup].name) +
        '. One passkey cannot cover two roster slots. Nothing was stored.');
      return;
    }
    // sanity: SPKI must import as an EC P-256 public key
    subtle.importKey('spki', b64uDecode(payload.spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
      .then(function () {
        prof.creds[i] = { cred: payload.cred, spki: payload.spki, enrolledAt: nowIso() };
        saveProf();
        pendingEnroll = null;
        showResult(el, true, '✓ Passkey enrolled for <strong>' + esc(ROSTER[i].name) + '</strong>. ' +
          'Only the public key was stored — the private key never left their phone.');
        renderRosterStatus();
      })
      .catch(function (e) { showResult(el, false, '✗ Public key in payload is not a valid EC P-256 SPKI key: ' + esc(e.message)); });
  }

  // ---------- session / check-in (professor side) ----------
  function rotateChallenge() {
    if (!session) return;
    session.challenges = [b64uEncode(randBytes(32)), session.challenges[0]].filter(Boolean);
    session.nextRotateAt = Date.now() + CHALLENGE_ROTATE_MS;
    var url = location.origin + location.pathname +
      '?mode=student&act=checkin&sid=' + encodeURIComponent(session.id) + '&ch=' + session.challenges[0];
    showPayload($('sessionQr'), $('sessionUrlText'), url);
  }
  function startSession() {
    var label = $('sessionLabel').value.trim();
    session = {
      id: label || ('S-' + new Date().toISOString().slice(0, 10) + '-' + b64uEncode(randBytes(3))),
      startedAt: nowIso(), challenges: [], timer: null, countdownTimer: null, nextRotateAt: 0
    };
    rotateChallenge();
    session.timer = setInterval(rotateChallenge, CHALLENGE_ROTATE_MS);
    session.countdownTimer = setInterval(function () {
      if (!session) return;
      var left = Math.max(0, Math.round((session.nextRotateAt - Date.now()) / 1000));
      $('challengeCountdown').textContent = 'Challenge rotates in ' + left + ' s (previous window still accepted).';
    }, 500);
    $('sessionBox').style.display = 'block';
    $('startSessionBtn').disabled = true;
    $('endSessionBtn').disabled = false;
    renderLog(); renderRosterStatus();
  }
  function endSession() {
    if (!session) return;
    clearInterval(session.timer); clearInterval(session.countdownTimer);
    session = null;
    $('sessionBox').style.display = 'none';
    $('startSessionBtn').disabled = false;
    $('endSessionBtn').disabled = true;
    renderLog(); renderRosterStatus();
  }

  function acceptAssertion(text) {
    var el = $('verifyResult');
    if (!session) { showResult(el, false, '✗ No active session — start a session first.'); return; }
    var payload;
    try { payload = decodePayload(text); }
    catch (e) { showResult(el, false, '✗ ' + esc(e.message)); return; }
    if (payload.t !== 'assert') { showResult(el, false, '✗ That is a "' + esc(payload.t) + '" payload, not a check-in assertion.'); return; }
    var i = payload.i, person = ROSTER[i];
    if (!person) { showResult(el, false, '✗ Roster index ' + esc(i) + ' does not exist.'); return; }
    var enrolled = prof.creds[i];
    if (!enrolled) { showResult(el, false, '✗ ' + esc(person.name) + ' has no enrolled passkey. Enroll them first (in person).'); return; }
    if (enrolled.cred !== payload.cred) {
      showResult(el, false, '✗ Credential does not belong to ' + esc(person.name) + '\u2019s roster slot.');
      return;
    }
    if (prof.log.some(function (e) { return e.sid === session.id && e.i === i; })) {
      showResult(el, false, '⚠ ' + esc(person.name) + ' is already checked in for this session. Duplicate ignored.');
      return;
    }
    verifyAssertion({
      publicKeySpki: b64uDecode(enrolled.spki),
      authenticatorData: b64uDecode(payload.ad),
      clientDataJSON: b64uDecode(payload.cd),
      signatureDer: b64uDecode(payload.sig),
      expectedChallenges: session.challenges,
      expectedOrigin: location.origin,
      rpId: location.hostname,
      requireUV: true
    }).then(function (res) {
      if (!res.ok) {
        showResult(el, false, '✗ <strong>' + esc(person.name) + '</strong> — rejected: ' + esc(res.reason));
        return;
      }
      prof.log.push({
        i: i, name: person.name, sid: session.id, ts: nowIso(),
        uv: res.uv, method: 'passkey', hash: res.assertionHash, signCount: res.signCount
      });
      saveProf();
      showResult(el, true, '✓ <strong>' + esc(person.name) + '</strong> checked in — signature verified, ' +
        'user verification ' + (res.uv ? 'confirmed (biometric/PIN)' : 'not reported') + '.');
      renderLog(); renderRosterStatus();
    });
  }

  function manualOverride() {
    var el = $('verifyResult');
    if (!session) { showResult(el, false, '✗ No active session — start a session first.'); return; }
    var i = parseInt($('overrideSelect').value, 10);
    if (prof.log.some(function (e) { return e.sid === session.id && e.i === i; })) {
      showResult(el, false, '⚠ ' + esc(ROSTER[i].name) + ' is already checked in for this session.');
      return;
    }
    prof.log.push({ i: i, name: ROSTER[i].name, sid: session.id, ts: nowIso(), uv: false, method: 'override', hash: null });
    saveProf();
    showResult(el, true, '✓ <strong>' + esc(ROSTER[i].name) + '</strong> marked present by professor override (logged as override — no passkey proof).');
    renderLog(); renderRosterStatus();
  }

  // ---------- export / import ----------
  function download(filename, text, type) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: type || 'application/json' }));
    a.download = filename;
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
  }
  function exportLogCsv() {
    var lines = ['roster_index,name,session,timestamp,uv,method,assertion_hash'];
    prof.log.forEach(function (e) {
      lines.push([e.i, '"' + e.name.replace(/"/g, '""') + '"', e.sid, e.ts, e.uv ? 'yes' : 'no', e.method, e.hash || ''].join(','));
    });
    download('passkey-attendance-log.csv', lines.join('\n'), 'text/csv');
  }
  function exportBackup() {
    download('passkey-roster-backup.json', JSON.stringify({
      kind: 'shayegan-passkey-backup', version: 1, exportedAt: nowIso(),
      rpId: location.hostname, creds: prof.creds, log: prof.log
    }, null, 2));
  }
  function importBackup(file) {
    var el = $('backupResult');
    file.text().then(function (text) {
      var data = JSON.parse(text);
      if (data.kind !== 'shayegan-passkey-backup' || !data.creds) throw new Error('not a passkey roster backup file');
      if (data.rpId && data.rpId !== location.hostname)
        throw new Error('backup was made for domain "' + data.rpId + '" — passkeys are domain-bound and will not verify on ' + location.hostname);
      prof.creds = data.creds;
      if (Array.isArray(data.log)) prof.log = data.log;
      saveProf(); renderRosterStatus(); renderLog();
      showResult(el, true, '✓ Backup imported: ' + Object.keys(prof.creds).length + ' enrolled passkeys, ' + prof.log.length + ' log entries.');
    }).catch(function (e) { showResult(el, false, '✗ Import failed: ' + esc(e.message)); });
  }

  // ---------- student side ----------
  function webauthnProblem() {
    if (!window.isSecureContext) return 'This page is not in a secure context. Passkeys require HTTPS (or localhost). Open the page over https:// and try again.';
    if (!window.PublicKeyCredential || !navigator.credentials || !navigator.credentials.create)
      return 'WebAuthn is not available in this browser. Use a current Safari / Chrome / Edge on a phone with a screen lock (Face ID, fingerprint or PIN) set up.';
    return null;
  }

  function studentEnroll(i, code) {
    var el = $('studentResult');
    var problem = webauthnProblem();
    if (problem) { showResult(el, false, '✗ ' + esc(problem) + '<br>Ask the professor for a manual override mark instead.'); return; }
    var person = ROSTER[i];
    navigator.credentials.create({
      publicKey: {
        challenge: b64uDecode(code),
        rp: { id: location.hostname, name: 'Shayegan Attendance' },
        user: {
          id: utf8('shayegan-roster-' + i),
          name: person ? person.name : ('roster-' + i),
          displayName: person ? person.name : ('Roster #' + (i + 1))
        },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }], // ES256 only
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        attestation: 'none',
        timeout: 120000
      }
    }).then(function (cred) {
      var spki = cred.response.getPublicKey ? cred.response.getPublicKey() : null;
      if (!spki) {
        showResult(el, false, '✗ Your browser created the passkey but did not expose the public key (getPublicKey unavailable). ' +
          'Try current Safari or Chrome. The professor cannot enroll you without the public key — ask for a manual override today.');
        return;
      }
      if (cred.response.getPublicKeyAlgorithm && cred.response.getPublicKeyAlgorithm() !== -7) {
        showResult(el, false, '✗ Passkey was created with an unexpected algorithm. ES256 (-7) is required.');
        return;
      }
      var payload = encodePayload({
        t: 'enroll', v: 1, i: i, code: code,
        cred: b64uEncode(new Uint8Array(cred.rawId)),
        spki: b64uEncode(new Uint8Array(spki))
      });
      saveStudent({ i: i, cred: b64uEncode(new Uint8Array(cred.rawId)) });
      $('studentPayloadBox').style.display = 'block';
      showPayload($('studentQr'), $('studentPayloadText'), payload);
      showResult(el, true, '✓ Passkey created for <strong>' + esc(person ? person.name : '#' + (i + 1)) + '</strong>. ' +
        'Show this QR code to the professor now to finish enrollment. The private key stays on your phone — this QR contains only your public key.');
    }).catch(function (e) {
      showResult(el, false, '✗ Passkey creation failed (' + esc(e.name) + '): ' + esc(e.message) +
        '<br>Common causes: no screen lock set up, cancelled prompt, or an unsupported browser. Ask the professor for a manual override mark.');
    });
  }

  function studentCheckin(sid, challengeB64u) {
    var el = $('studentResult');
    var problem = webauthnProblem();
    if (problem) { showResult(el, false, '✗ ' + esc(problem) + '<br>Ask the professor for a manual override mark instead.'); return; }
    var me = loadStudent();
    var i = me && typeof me.i === 'number' ? me.i : parseInt($('studentSelect').value, 10);
    var options = {
      challenge: b64uDecode(challengeB64u),
      rpId: location.hostname,
      userVerification: 'required',
      timeout: 120000
    };
    if (me && me.cred && me.i === i) options.allowCredentials = [{ type: 'public-key', id: b64uDecode(me.cred) }];
    navigator.credentials.get({ publicKey: options }).then(function (assertion) {
      var payload = encodePayload({
        t: 'assert', v: 1, i: i,
        cred: b64uEncode(new Uint8Array(assertion.rawId)),
        ad: b64uEncode(new Uint8Array(assertion.response.authenticatorData)),
        cd: b64uEncode(new Uint8Array(assertion.response.clientDataJSON)),
        sig: b64uEncode(new Uint8Array(assertion.response.signature))
      });
      saveStudent({ i: i, cred: b64uEncode(new Uint8Array(assertion.rawId)) });
      $('studentPayloadBox').style.display = 'block';
      showPayload($('studentQr'), $('studentPayloadText'), payload);
      showResult(el, true, '✓ Signed as <strong>' + esc(ROSTER[i] ? ROSTER[i].name : '#' + (i + 1)) + '</strong>. ' +
        'Show this QR code to the professor within the challenge window (it expires in about a minute).');
    }).catch(function (e) {
      showResult(el, false, '✗ Passkey sign-in failed (' + esc(e.name) + '): ' + esc(e.message) +
        '<br>Common causes: no passkey enrolled on this phone for this site, cancelled biometric prompt, or no screen lock. Ask the professor for a manual override mark.');
    });
  }

  // ---------- mode switching / init ----------
  function setMode(mode) {
    $('professorSection').style.display = mode === 'professor' ? 'block' : 'none';
    $('studentSection').style.display = mode === 'student' ? 'block' : 'none';
    $('modeProfessorBtn').classList.toggle('active', mode === 'professor');
    $('modeStudentBtn').classList.toggle('active', mode === 'student');
  }

  function init() {
    $('rpInfo').innerHTML = 'Relying-party ID (domain passkeys are bound to): <code>' + esc(location.hostname) + '</code> · Origin: <code>' + esc(location.origin) + '</code>';
    fillRosterSelect($('enrollSelect'), false);
    fillRosterSelect($('overrideSelect'), false);
    fillRosterSelect($('studentSelect'), false);
    var me = loadStudent();
    if (me && typeof me.i === 'number' && ROSTER[me.i]) {
      $('studentSelect').value = me.i;
      $('studentKnown').textContent = 'This device is enrolled as ' + ROSTER[me.i].name + ' (roster #' + (me.i + 1) + ').';
    }
    renderRosterStatus(); renderLog();

    $('modeProfessorBtn').addEventListener('click', function () { setMode('professor'); });
    $('modeStudentBtn').addEventListener('click', function () { setMode('student'); });

    $('startEnrollBtn').addEventListener('click', startEnrollment);
    $('copyEnrollUrlBtn').addEventListener('click', function () { copyText($('enrollUrlText'), this); });
    $('acceptEnrollBtn').addEventListener('click', function () { acceptEnrollment($('enrollPaste').value); });

    $('startSessionBtn').addEventListener('click', startSession);
    $('endSessionBtn').addEventListener('click', endSession);
    $('copySessionUrlBtn').addEventListener('click', function () { copyText($('sessionUrlText'), this); });
    $('acceptAssertionBtn').addEventListener('click', function () { acceptAssertion($('assertPaste').value); });
    $('overrideBtn').addEventListener('click', manualOverride);

    // one scanner, routed by the last-used target
    var scanTarget = 'assert';
    $('scanEnrollBtn').addEventListener('click', function () { scanTarget = 'enroll'; startScan(function (t) { $('enrollPaste').value = t; acceptEnrollment(t); }); });
    $('scanStartBtn').addEventListener('click', function () { scanTarget = 'assert'; startScan(function (t) { $('assertPaste').value = t; acceptAssertion(t); }); });
    $('scanStopBtn').addEventListener('click', stopScan);

    $('exportCsvBtn').addEventListener('click', exportLogCsv);
    $('exportJsonBtn').addEventListener('click', function () { download('passkey-attendance-log.json', JSON.stringify(prof.log, null, 2)); });
    $('exportBackupBtn').addEventListener('click', exportBackup);
    $('importBackupInput').addEventListener('change', function () { if (this.files[0]) importBackup(this.files[0]); this.value = ''; });
    $('clearLogBtn').addEventListener('click', function () {
      if (confirm('Clear the whole check-in log on this device? Enrolled passkeys are kept.')) {
        prof.log = []; saveProf(); renderLog(); renderRosterStatus();
      }
    });

    $('copyStudentPayloadBtn').addEventListener('click', function () { copyText($('studentPayloadText'), this); });
    $('studentManualCheckinBtn').addEventListener('click', function () {
      var sid = $('manualSid').value.trim(), ch = $('manualChallenge').value.trim();
      if (!sid || !ch) { showResult($('studentResult'), false, '✗ Enter the session ID and challenge text from the professor\u2019s screen first.'); return; }
      studentCheckin(sid, ch);
    });

    // URL parameters from a scanned QR
    var params = new URLSearchParams(location.search);
    if (params.get('mode') === 'student') {
      setMode('student');
      var act = params.get('act');
      if (act === 'enroll') {
        var i = parseInt(params.get('i'), 10), code = params.get('code');
        if (ROSTER[i] && code) {
          $('studentIntro').innerHTML = 'Enrollment for <strong>' + esc(ROSTER[i].name) + '</strong> (roster #' + (i + 1) + '). ' +
            'Tap the button and confirm with Face ID / fingerprint / PIN. A passkey is created on this phone; only its public key is shown back to the professor.';
          var btn = $('studentActionBtn');
          btn.style.display = 'inline-block';
          btn.textContent = 'Create my passkey';
          btn.addEventListener('click', function () { studentEnroll(i, code); });
        }
      } else if (act === 'checkin') {
        var sid = params.get('sid'), ch = params.get('ch');
        if (sid && ch) {
          $('studentIntro').innerHTML = 'Check-in for session <strong>' + esc(sid) + '</strong>. ' +
            'Confirm your name below, then tap the button and unlock with Face ID / fingerprint / PIN. ' +
            'Be quick — the challenge rotates every ' + (CHALLENGE_ROTATE_MS / 1000) + ' seconds.';
          $('manualSid').value = sid; $('manualChallenge').value = ch;
          var btn2 = $('studentActionBtn');
          btn2.style.display = 'inline-block';
          btn2.textContent = 'Sign check-in with my passkey';
          btn2.addEventListener('click', function () { studentCheckin(sid, ch); });
        }
      }
    } else {
      setMode('professor');
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

})(typeof window !== 'undefined' ? window : globalThis);
