(function() {
  'use strict';

  const DEFAULT_API_URL = 'https://script.google.com/macros/s/AKfycbyK5oW0gVebU8b0DE3jqJaknrg7_sMOAYpQpFgmrEPYpStwyVtkFza6W4R8oQKn_lkQ/exec';

  const LS_EMAIL = 'inpatient_pharm_email';
  const LS_NAME = 'inpatient_pharm_name';

  const state = {
    apiUrl: DEFAULT_API_URL,
    email: localStorage.getItem(LS_EMAIL) || '',
    userName: localStorage.getItem(LS_NAME) || '',
    departments: [],
    meds: [],
    activeDept: 'ALL',
    activeFilter: 'all',
    search: '',
    scannedDate: null,
    currentMed: null,
    editingOldDate: null,
    scanTarget: 'main',
    prevDateVal: '',
    prevNewMedDateVal: '',
    html5Qr: null
  };

  const $ = id => document.getElementById(id);

  // Register Service Worker for PWA
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  function showToast(msg, duration = 2800) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.add('hidden'), duration);
  }

  function setBusy(visible, text) {
    if (text) $('ocrBusyText').textContent = text;
    $('ocrBusyOverlay').classList.toggle('hidden', !visible);
  }

  async function apiCall(payload) {
    const body = Object.assign({ email: state.email }, payload);
    const res = await fetch(state.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow'
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error('استجابة غير متوقعة من الخادم. تأكد من الاتصال بالإنترنت.');
    }
    if (!data.ok) {
      if (data.unauthorized) logout();
      throw new Error(data.error || 'حدث خطأ أثناء الاتصال بالخادم.');
    }
    return data;
  }

  // ===== PWA CAMERA SCANNER (html5-qrcode) =====
  async function openCameraScanner(target) {
    state.scanTarget = target;
    if (typeof Html5Qrcode === 'undefined') {
      showToast('جاري تحميل مكتبة الكاميرا... حاول بعد ثانية.');
      return;
    }

    $('pwaScannerOverlay').classList.remove('hidden');
    try {
      const formats = (typeof Html5QrcodeSupportedFormats !== 'undefined') ? [
        Html5QrcodeSupportedFormats.DATA_MATRIX,
        Html5QrcodeSupportedFormats.CODE_128,
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.CODE_39,
        Html5QrcodeSupportedFormats.ITF,
        Html5QrcodeSupportedFormats.QR_CODE,
        Html5QrcodeSupportedFormats.PDF_417,
        Html5QrcodeSupportedFormats.AZTEC
      ] : undefined;

      state.html5Qr = new Html5Qrcode('pwaQrReader', formats ? { formatsToSupport: formats, verbose: false } : false);
      await state.html5Qr.start(
        { facingMode: 'environment' },
        { fps: 12, qrbox: { width: 250, height: 250 } },
        decodedText => {
          closeCameraScanner();
          handleScanResult(decodedText);
        },
        () => {}
      );
    } catch (e) {
      closeCameraScanner();
      showToast('تعذر فتح الكاميرا — تأكد من السماح بصلاحية الكاميرا في سفاري، أو استخدم "صورة من الاستديو".', 3600);
    }
  }

  async function closeCameraScanner() {
    $('pwaScannerOverlay').classList.add('hidden');
    if (state.html5Qr) {
      try {
        await state.html5Qr.stop();
        state.html5Qr.clear();
      } catch (_) {}
      state.html5Qr = null;
    }
  }

  // ===== PWA GALLERY IMAGE UPLOAD (Barcode + Tesseract.js OCR) =====
  function openGalleryPicker(target) {
    state.scanTarget = target;
    const input = $('galleryFileInput');
    input.value = '';
    input.click();
  }

  async function preprocessImageForOCR(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        URL.revokeObjectURL(url);
        const maxSide = 1400;
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        if (w > maxSide || h > maxSide) {
          const scale = maxSide / Math.max(w, h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas);
      };
      img.onerror = err => {
        URL.revokeObjectURL(url);
        reject(err);
      };
      img.src = url;
    });
  }

  async function handleGalleryFileSelected(file) {
    if (!file) return;
    setBusy(true, 'جاري فحص الباركود في الصورة...');

    try {
      // 1. Try Barcode detection on image file first
      if (typeof Html5Qrcode !== 'undefined') {
        try {
          const scanner = new Html5Qrcode('fileQrHelper');
          const decoded = await scanner.scanFile(file, false);
          scanner.clear();
          if (decoded) {
            const gs1 = window.ExpiryParser.parseGS1Expiry(decoded);
            if (gs1) {
              setBusy(false);
              applyDetectedExpiry(gs1, 'باركود الصورة');
              return;
            }
          }
        } catch (_) {
          // No barcode found in photo — fall through to OCR
        }
      }

      // 2. Run Tesseract.js OCR on downscaled canvas
      if (typeof Tesseract === 'undefined') {
        setBusy(false);
        showToast('تعذر تحميل محرك قراءة النصوص. تأكد من الاتصال بالإنترنت وحاول مجدداً.');
        return;
      }

      setBusy(true, 'جاري قراءة تاريخ الانتهاء من الصورة (OCR)...');
      const canvas = await preprocessImageForOCR(file);
      const result = await Tesseract.recognize(canvas, 'eng', {
        logger: m => {
          if (m.status === 'recognizing text' && typeof m.progress === 'number') {
            $('ocrBusyText').textContent = `جاري قراءة النص... ${Math.round(m.progress * 100)}%`;
          }
        }
      });

      const ocrText = (result && result.data && result.data.text) ? result.data.text : '';
      setBusy(false);

      const parsed = window.ExpiryParser.parseOCRExpiry(ocrText);
      if (parsed) {
        applyDetectedExpiry(parsed, 'قراءة الصورة');
        return;
      }

      showToast('لم يتم العثور على تاريخ انتهاء واضح في الصورة. جرّب صورة أقرب أو أدخله بالأرقام.', 3600);
    } catch (e) {
      setBusy(false);
      showToast('تعذر تحليل الصورة. جرّب صورة أخرى.');
    }
  }

  function applyDetectedExpiry(parsed, sourceLabel) {
    if (!parsed || !parsed.valid) return false;
    state.scannedDate = parsed;
    updateScannedBanner();

    if (state.scanTarget === 'modal' && state.currentMed) {
      $('manualDateInput').value = parsed.dateStr;
      state.prevDateVal = parsed.dateStr;
      updateDatePreview('manualDateInput', 'manualDatePreview');
      showToast(`✅ تم استخراج تاريخ الانتهاء (${sourceLabel}): ${parsed.dateStr}`);
    } else if (state.scanTarget === 'newMed') {
      $('newMedDate').value = parsed.dateStr;
      state.prevNewMedDateVal = parsed.dateStr;
      updateDatePreview('newMedDate', 'newMedDatePreview');
      showToast(`✅ تم استخراج تاريخ الانتهاء (${sourceLabel}): ${parsed.dateStr}`);
    } else {
      showToast(`📅 تم التقاط التاريخ (${parsed.dateStr}) — افتح الدواء لإضافته بضغطة واحدة`, 3500);
    }
    return true;
  }

  function handleScanResult(rawValue) {
    if (!rawValue) return;
    const gs1 = window.ExpiryParser.parseGS1Expiry(rawValue);
    if (gs1) {
      applyDetectedExpiry(gs1, 'باركود GS1');
      return;
    }
    const ocrFallback = window.ExpiryParser.parseOCRExpiry(rawValue);
    if (ocrFallback) {
      applyDetectedExpiry(ocrFallback, 'باركود');
      return;
    }
    if (state.scanTarget === 'main') {
      $('searchInput').value = rawValue;
      state.search = rawValue;
      $('btnClearSearch').classList.remove('hidden');
      renderMedList();
      showToast('تمت قراءة الباركود (لا يحتوي على تاريخ انتهاء) — جاري البحث...');
    } else {
      showToast('الباركود الممسوح لا يحتوي على تاريخ انتهاء — استخدم "صورة من الاستديو" أو الإدخال السريع.', 3600);
    }
  }

  function updateScannedBanner() {
    if (state.scannedDate) {
      $('scannedBannerDate').textContent = state.scannedDate.dateStr;
      $('scannedBanner').classList.remove('hidden');
    } else {
      $('scannedBanner').classList.add('hidden');
    }
  }

  // ===== AUTH & INIT =====
  function showLoginScreen() {
    $('appScreen').classList.add('hidden');
    $('loginScreen').classList.remove('hidden');
    $('emailInput').value = state.email || '';
  }

  function showAppScreen() {
    $('loginScreen').classList.add('hidden');
    $('appScreen').classList.remove('hidden');
    $('userSubtitle').textContent = state.userName || state.email;
    loadMedications();
  }

  function logout() {
    localStorage.removeItem(LS_EMAIL);
    localStorage.removeItem(LS_NAME);
    state.email = '';
    state.userName = '';
    closeAllModals();
    showLoginScreen();
  }

  async function handleLogin() {
    const email = $('emailInput').value.trim().toLowerCase();
    const errBox = $('loginError');
    errBox.classList.add('hidden');

    if (!email || !email.includes('@')) {
      errBox.textContent = 'يرجى إدخال بريد إلكتروني صحيح.';
      errBox.classList.remove('hidden');
      return;
    }

    state.email = email;
    const btn = $('btnLogin');
    btn.disabled = true;
    btn.textContent = 'جاري التحقق...';

    try {
      const res = await apiCall({ action: 'login' });
      state.userName = (res.user && res.user.name) || email;
      localStorage.setItem(LS_EMAIL, state.email);
      localStorage.setItem(LS_NAME, state.userName);
      showAppScreen();
    } catch (e) {
      errBox.textContent = e.message;
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'تسجيل الدخول';
    }
  }

  // ===== DATA LOADING & RENDERING =====
  async function loadMedications(silent = false) {
    if (!silent) {
      $('medList').innerHTML = '<div class="loading-empty">جاري تحميل بيانات الصيدلية الداخلية...</div>';
    }
    try {
      const res = await apiCall({ action: 'getAll' });
      state.departments = res.departments || [];
      state.meds = res.medications || [];
      renderKPIs();
      renderDeptChips();
      renderMedList();
      if (state.currentMed) {
        const updated = state.meds.find(m => m.id === state.currentMed.id);
        if (updated) {
          state.currentMed = updated;
          renderMedModalDates();
        }
      }
    } catch (e) {
      $('medList').innerHTML = `<div class="loading-empty" style="color:#DC2626;">${e.message}</div>`;
    }
  }

  function renderKPIs() {
    const total = state.meds.length;
    const avail = state.meds.filter(m => m.available).length;
    const unavail = total - avail;
    const critical = state.meds.filter(m => m.nearestDays !== null && m.nearestDays <= 30).length;
    const warning = state.meds.filter(m => m.nearestDays !== null && m.nearestDays > 30 && m.nearestDays <= 90).length;

    $('kpiTotal').textContent = total;
    $('kpiAvail').textContent = avail;
    $('kpiUnavail').textContent = unavail;
    $('kpiCritical').textContent = critical;
    $('kpiWarn').textContent = warning;
  }

  function renderDeptChips() {
    const wrap = $('deptChips');
    const counts = {};
    state.meds.forEach(m => { counts[m.dept] = (counts[m.dept] || 0) + 1; });

    let html = `<button type="button" class="chip ${state.activeDept === 'ALL' ? 'active' : ''}" data-dept="ALL">الكل (${state.meds.length})</button>`;
    state.departments.forEach(d => {
      const c = counts[d.name] || 0;
      const act = state.activeDept === d.name ? 'active' : '';
      html += `<button type="button" class="chip ${act}" data-dept="${d.name}">${d.icon} ${d.label} (${c})</button>`;
    });
    wrap.innerHTML = html;

    wrap.querySelectorAll('.chip').forEach(btn => {
      btn.addEventListener('click', () => {
        state.activeDept = btn.dataset.dept;
        renderDeptChips();
        renderMedList();
      });
    });
  }

  function getFilteredMeds() {
    const q = state.search.trim().toLowerCase();
    return state.meds.filter(m => {
      if (state.activeDept !== 'ALL' && m.dept !== state.activeDept) return false;
      if (state.activeFilter === 'available' && !m.available) return false;
      if (state.activeFilter === 'unavailable' && m.available) return false;
      if (state.activeFilter === 'critical' && !(m.nearestDays !== null && m.nearestDays <= 30)) return false;
      if (state.activeFilter === 'warning' && !(m.nearestDays !== null && m.nearestDays > 30 && m.nearestDays <= 90)) return false;
      if (q && !m.name.toLowerCase().includes(q) && !m.dept.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  function pillClass(daysLeft) {
    if (daysLeft <= 30) return 'dp-red';
    if (daysLeft <= 90) return 'dp-amber';
    return 'dp-blue';
  }

  function formatDaysBadge(daysLeft) {
    if (daysLeft < 0) return `منتهي (${Math.abs(daysLeft)}ي)`;
    if (daysLeft === 0) return 'اليوم';
    return `${daysLeft}ي`;
  }

  function renderMedList() {
    const list = getFilteredMeds();
    const wrap = $('medList');

    if (!list.length) {
      wrap.innerHTML = '<div class="loading-empty">لا توجد أدوية مطابقة للبحث أو التصفية.</div>';
      return;
    }

    const frag = document.createDocumentFragment();
    list.forEach(med => {
      const card = document.createElement('div');
      let stCls = '';
      if (med.nearestDays === null) stCls = 'st-none';
      else if (med.nearestDays <= 30) stCls = 'st-red';
      else if (med.nearestDays <= 90) stCls = 'st-amber';

      card.className = `med-card ${stCls}`;
      const datesHtml = med.dates.length
        ? med.dates.map(d => `<span class="date-pill ${pillClass(d.daysLeft)}">${d.dateStr} <small>(${formatDaysBadge(d.daysLeft)})</small></span>`).join('')
        : '<span class="dp-empty">لا توجد تواريخ مسجلة — اضغط للإضافة</span>';

      card.innerHTML = `
        <div class="med-head">
          <div class="med-name">${escapeHtml(med.name)}</div>
        </div>
        <div class="med-badges">
          <span class="dept-badge">${med.deptIcon} ${escapeHtml(med.deptLabel)}</span>
          <span class="avail-badge ${med.available ? 'avail-yes' : 'avail-no'}">${med.status}</span>
        </div>
        <div class="dates-wrap">${datesHtml}</div>
      `;
      card.addEventListener('click', () => openMedModal(med));
      frag.appendChild(card);
    });

    wrap.innerHTML = '';
    wrap.appendChild(frag);
  }

  // ===== MODALS =====
  function openMedModal(med) {
    state.currentMed = med;
    state.editingOldDate = null;
    $('medModalName').textContent = med.name;
    $('medModalDept').textContent = `${med.deptIcon} ${med.deptLabel} (${med.dept})`;

    resetDateForm();
    renderMedModalDates();

    const quickBtn = $('btnQuickAttachScanned');
    if (state.scannedDate) {
      quickBtn.textContent = `⚡ إضافة التاريخ الممسوح مباشرة (${state.scannedDate.dateStr})`;
      quickBtn.classList.remove('hidden');
    } else {
      quickBtn.classList.add('hidden');
    }

    $('medModal').classList.remove('hidden');
  }

  function renderMedModalDates() {
    const med = state.currentMed;
    const wrap = $('medDatesContainer');
    if (!med.dates.length) {
      wrap.innerHTML = '<div style="text-align:center;color:#94A3B8;font-size:13px;padding:10px 0;">لا توجد تواريخ صلاحية مسجلة حالياً</div>';
      return;
    }

    wrap.innerHTML = med.dates.map(d => `
      <div class="date-row-item">
        <div>
          <span class="date-pill ${pillClass(d.daysLeft)}">${d.dateStr}</span>
          <span style="font-size:12px;color:#475569;margin-right:6px;">${formatDaysBadge(d.daysLeft)}</span>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn btn-sm btn-outline" data-edit="${d.dateStr}">✏️</button>
          <button type="button" class="btn btn-sm btn-danger" data-del="${d.dateStr}">🗑️</button>
        </div>
      </div>
    `).join('');

    wrap.querySelectorAll('[data-edit]').forEach(b => b.addEventListener('click', () => startEditDate(b.dataset.edit)));
    wrap.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => confirmDeleteDate(b.dataset.del)));
  }

  function startEditDate(oldDateStr) {
    state.editingOldDate = oldDateStr;
    $('dateFormLabel').textContent = `تعديل التاريخ (${oldDateStr}) إلى:`;
    $('manualDateInput').value = oldDateStr;
    state.prevDateVal = oldDateStr;
    $('btnSaveDate').textContent = 'حفظ التعديل';
    $('btnCancelEdit').classList.remove('hidden');
    updateDatePreview('manualDateInput', 'manualDatePreview');
    $('manualDateInput').focus();
  }

  function resetDateForm() {
    state.editingOldDate = null;
    $('dateFormLabel').textContent = 'إضافة تاريخ صلاحية جديد (لوحة الأرقام)';
    $('manualDateInput').value = '';
    state.prevDateVal = '';
    $('manualDatePreview').classList.add('hidden');
    $('btnSaveDate').textContent = 'حفظ التاريخ';
    $('btnCancelEdit').classList.add('hidden');
  }

  function updateDatePreview(inputId, previewId) {
    const val = $(inputId).value.trim();
    const box = $(previewId);
    if (!val) {
      box.classList.add('hidden');
      return null;
    }
    const parsed = window.ExpiryParser.parseManualDate(val);
    box.classList.remove('hidden');
    if (parsed && parsed.valid) {
      box.className = 'date-preview dp-valid';
      const note = parsed.autoEndOfMonth ? ' (آخر يوم في الشهر تلقائياً)' : '';
      box.textContent = `✅ التاريخ المعتمد: ${parsed.dateStr} — ${formatDaysBadge(parsed.daysLeft)}${note}`;
      return parsed;
    } else {
      box.className = 'date-preview dp-invalid';
      box.textContent = 'أكمل التاريخ بصيغة يوم/شهر/سنة (30/06/2027) أو شهر/سنة (06/2027)';
      return null;
    }
  }

  async function saveExpiryDate(explicitDateStr) {
    if (!state.currentMed) return;
    let dateStr = explicitDateStr;
    if (!dateStr) {
      const parsed = window.ExpiryParser.parseManualDate($('manualDateInput').value);
      if (!parsed || !parsed.valid) {
        showToast('يرجى إدخال تاريخ صحيح مثل 30/06/2027 أو 06/2027');
        return;
      }
      dateStr = parsed.dateStr;
    }

    const btn = $('btnSaveDate');
    btn.disabled = true;
    try {
      if (state.editingOldDate && !explicitDateStr) {
        await apiCall({
          action: 'editExpiry',
          dept: state.currentMed.dept,
          row: state.currentMed.row,
          oldDateStr: state.editingOldDate,
          newDateStr: dateStr
        });
        showToast(`✅ تم تعديل التاريخ إلى ${dateStr}`);
      } else {
        await apiCall({
          action: 'addExpiry',
          dept: state.currentMed.dept,
          row: state.currentMed.row,
          dateStr
        });
        showToast(`✅ تمت إضافة التاريخ ${dateStr}`);
      }
      resetDateForm();
      await loadMedications(true);
    } catch (e) {
      showToast('❌ ' + e.message, 3400);
    } finally {
      btn.disabled = false;
    }
  }

  async function confirmDeleteDate(dateStr) {
    if (!state.currentMed) return;
    if (!confirm(`هل تريد حذف تاريخ الصلاحية (${dateStr}) من ${state.currentMed.name}؟`)) return;
    try {
      await apiCall({
        action: 'deleteExpiry',
        dept: state.currentMed.dept,
        row: state.currentMed.row,
        dateStr
      });
      showToast('🗑️ تم حذف التاريخ بنجاح');
      await loadMedications(true);
    } catch (e) {
      showToast('❌ ' + e.message, 3400);
    }
  }

  function openAddMedModal() {
    const sel = $('newMedDept');
    sel.innerHTML = state.departments.map(d => `<option value="${d.name}">${d.icon} ${d.label} (${d.name})</option>`).join('');
    if (state.activeDept !== 'ALL') sel.value = state.activeDept;
    $('newMedName').value = '';
    $('newMedDate').value = state.scannedDate ? state.scannedDate.dateStr : '';
    state.prevNewMedDateVal = $('newMedDate').value;
    updateDatePreview('newMedDate', 'newMedDatePreview');
    $('addMedModal').classList.remove('hidden');
  }

  async function handleConfirmAddMed() {
    const dept = $('newMedDept').value;
    const name = $('newMedName').value.trim();
    const rawDate = $('newMedDate').value.trim();

    if (!name) {
      showToast('يرجى إدخال اسم الدواء');
      return;
    }

    let dateStr = '';
    if (rawDate) {
      const parsed = window.ExpiryParser.parseManualDate(rawDate);
      if (!parsed || !parsed.valid) {
        showToast('صيغة التاريخ غير صحيحة (مثال: 30/06/2027 أو 06/2027)');
        return;
      }
      dateStr = parsed.dateStr;
    }

    const btn = $('btnConfirmAddMed');
    btn.disabled = true;
    btn.textContent = 'جاري الحفظ...';
    try {
      await apiCall({ action: 'addMedication', dept, name, dateStr });
      showToast('✅ تمت إضافة الدواء بنجاح');
      $('addMedModal').classList.add('hidden');
      await loadMedications(true);
    } catch (e) {
      showToast('❌ ' + e.message, 3400);
    } finally {
      btn.disabled = false;
      btn.textContent = 'حفظ الدواء الجديد';
    }
  }

  function closeAllModals() {
    $('medModal').classList.add('hidden');
    $('addMedModal').classList.add('hidden');
    $('settingsModal').classList.add('hidden');
    state.currentMed = null;
  }

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // ===== WIRE EVENTS =====
  document.addEventListener('DOMContentLoaded', () => {
    $('btnLogin').addEventListener('click', handleLogin);
    $('emailInput').addEventListener('keydown', e => { if (e.key === 'Enter') handleLogin(); });

    $('btnRefresh').addEventListener('click', () => {
      showToast('جاري التحديث...');
      loadMedications(true);
    });

    $('btnSettings').addEventListener('click', () => {
      $('setUserName').textContent = state.userName || '-';
      $('setUserEmail').textContent = state.email || '-';
      $('settingsModal').classList.remove('hidden');
    });
    $('btnCloseSettings').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
    $('btnLogout').addEventListener('click', logout);

    $('btnClearScanned').addEventListener('click', () => {
      state.scannedDate = null;
      updateScannedBanner();
    });

    $('searchInput').addEventListener('input', e => {
      state.search = e.target.value;
      $('btnClearSearch').classList.toggle('hidden', !state.search);
      renderMedList();
    });
    $('btnClearSearch').addEventListener('click', () => {
      $('searchInput').value = '';
      state.search = '';
      $('btnClearSearch').classList.add('hidden');
      renderMedList();
    });

    document.querySelectorAll('.kpi-card').forEach(card => {
      card.addEventListener('click', () => {
        document.querySelectorAll('.kpi-card').forEach(c => c.classList.remove('active'));
        card.classList.add('active');
        state.activeFilter = card.dataset.filter;
        renderMedList();
      });
    });

    // Camera & Gallery buttons
    $('btnMainScan').addEventListener('click', () => openCameraScanner('main'));
    $('btnMainGallery').addEventListener('click', () => openGalleryPicker('main'));
    $('btnModalScan').addEventListener('click', () => openCameraScanner('modal'));
    $('btnModalGallery').addEventListener('click', () => openGalleryPicker('modal'));
    $('btnNewMedScan').addEventListener('click', () => openCameraScanner('newMed'));
    $('btnNewMedGallery').addEventListener('click', () => openGalleryPicker('newMed'));
    $('btnClosePwaScanner').addEventListener('click', closeCameraScanner);

    $('galleryFileInput').addEventListener('change', e => {
      const f = e.target.files && e.target.files[0];
      if (f) handleGalleryFileSelected(f);
    });

    // Med Modal
    $('btnCloseMedModal').addEventListener('click', () => {
      $('medModal').classList.add('hidden');
      state.currentMed = null;
    });
    $('btnQuickAttachScanned').addEventListener('click', () => {
      if (state.scannedDate) saveExpiryDate(state.scannedDate.dateStr);
    });
    $('manualDateInput').addEventListener('input', e => {
      const formatted = window.ExpiryParser.autoFormatDateInput(e.target.value, state.prevDateVal);
      e.target.value = formatted;
      state.prevDateVal = formatted;
      updateDatePreview('manualDateInput', 'manualDatePreview');
    });
    $('btnSaveDate').addEventListener('click', () => saveExpiryDate());
    $('btnCancelEdit').addEventListener('click', resetDateForm);

    // Add Med Modal
    $('btnOpenAddMed').addEventListener('click', openAddMedModal);
    $('btnCloseAddMed').addEventListener('click', () => $('addMedModal').classList.add('hidden'));
    $('newMedDate').addEventListener('input', e => {
      const formatted = window.ExpiryParser.autoFormatDateInput(e.target.value, state.prevNewMedDateVal);
      e.target.value = formatted;
      state.prevNewMedDateVal = formatted;
      updateDatePreview('newMedDate', 'newMedDatePreview');
    });
    $('btnConfirmAddMed').addEventListener('click', handleConfirmAddMed);

    ['medModal', 'addMedModal', 'settingsModal'].forEach(id => {
      $(id).addEventListener('click', e => {
        if (e.target === $(id)) $(id).classList.add('hidden');
      });
    });

    if (state.email) {
      showAppScreen();
    } else {
      showLoginScreen();
    }
  });
})();
