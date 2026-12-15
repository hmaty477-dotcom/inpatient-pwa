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
    gtinMap: {},
    activeDept: 'ALL',
    activeFilter: 'all',
    search: '',
    scannedDate: null,
    currentMed: null,
    editingOldDate: null,
    scanTarget: 'main',
    prevDateVal: '',
    prevNewMedDateVal: '',
    prevGtinDateVal: '',
    html5Qr: null,
    // PDF import state
    pdfRawLines: [],
    pdfMatchResult: null,
    pdfActiveTab: 'matched',
    // GTIN modal state
    activeGtin: null,
    activeGtinMed: null,
    activeGtinExpiry: null
  };

  const $ = id => document.getElementById(id);

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').then(reg => {
        reg.update().catch(() => {});
      }).catch(() => {});
    });
  }

  function showToast(msg, duration = 2900) {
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
      throw new Error('استجابة غير متوقعة من الخادم. تأكد من تحديث نشر السكربت v2.');
    }
    if (!data.ok) {
      if (data.unauthorized) logout();
      throw new Error(data.error || 'حدث خطأ أثناء الاتصال بالخادم.');
    }
    return data;
  }

  // ===== PDF SUPPLY ORDER IMPORT (PDF.js + Smart Auto-Rotate Scanned NUPCO OCR) =====
  let pdfCancelRequested = false;

  async function renderPdfPageToCanvas(page, scale, rotationDeg) {
    const baseVp = page.getViewport({ scale });
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = Math.round(baseVp.width);
    srcCanvas.height = Math.round(baseVp.height);
    const srcCtx = srcCanvas.getContext('2d');
    srcCtx.fillStyle = '#FFFFFF';
    srcCtx.fillRect(0, 0, srcCanvas.width, srcCanvas.height);
    await page.render({ canvasContext: srcCtx, viewport: baseVp }).promise;

    let outCanvas = srcCanvas;
    if (rotationDeg && rotationDeg % 360 !== 0) {
      const rad = (rotationDeg * Math.PI) / 180;
      const swap = (rotationDeg % 180 !== 0);
      outCanvas = document.createElement('canvas');
      outCanvas.width = swap ? srcCanvas.height : srcCanvas.width;
      outCanvas.height = swap ? srcCanvas.width : srcCanvas.height;
      const ctx = outCanvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);
      ctx.translate(outCanvas.width / 2, outCanvas.height / 2);
      ctx.rotate(rad);
      ctx.drawImage(srcCanvas, -srcCanvas.width / 2, -srcCanvas.height / 2);
    }

    // Light grayscale + contrast boost for crisp OCR on faint NUPCO scans
    const ctx = outCanvas.getContext('2d');
    const imgData = ctx.getImageData(0, 0, outCanvas.width, outCanvas.height);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      let c = (gray - 128) * 1.45 + 128;
      if (c < 0) c = 0;
      else if (c > 255) c = 255;
      d[i] = d[i + 1] = d[i + 2] = c;
    }
    ctx.putImageData(imgData, 0, 0);
    return outCanvas;
  }

  function scoreOcrOrientation(text, confidence) {
    const t = String(text || '');
    let score = 0;
    if (/Expiry\s*Date|Batch|Description|Item\s*No|nupco|Goods\s*Delivery/i.test(t)) score += 120;
    if (/\b(TABLET|CAPSULE|INJ|INJECTION|VIAL|MG|ML|MCG|PEN|SYRUP|CREAM|DROPS)\b/i.test(t)) score += 60;
    if (/\b\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]20\d{2}\b/.test(t)) score += 50;
    const enWords = (t.match(/[A-Za-z]{4,}/g) || []).length;
    score += Math.min(enWords * 4, 80);
    score += Math.round((confidence || 0) * 0.5);
    return score;
  }

  async function handlePdfFileSelected(file) {
    if (!file) return;
    if (typeof pdfjsLib === 'undefined') {
      showToast('جاري تحميل محرك قراءة الـ PDF... حاول بعد ثانيتين.');
      return;
    }
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

    pdfCancelRequested = false;
    const cancelBtn = $('btnCancelBusy');
    if (cancelBtn) {
      cancelBtn.classList.remove('hidden');
      cancelBtn.onclick = () => { pdfCancelRequested = true; cancelBtn.textContent = 'جاري الإيقاف...'; };
      cancelBtn.textContent = '⏹️ إيقاف وعرض ما تمت قراءته';
    }

    setBusy(true, 'جاري قراءة ملف الطلبية PDF...');
    let ocrWorker = null;
    let detectedRotation = null;

    try {
      const arrayBuf = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: arrayBuf }).promise;
      const allLines = [];

      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        if (pdfCancelRequested) break;
        $('ocrBusyText').textContent = `جاري قراءة صفحة ${pageNum} من ${pdf.numPages}...`;
        const page = await pdf.getPage(pageNum);
        const textContent = await page.getTextContent();

        if (textContent.items && textContent.items.length > 5) {
          // Group text items by approximate Y coordinate & smart horizontal gap
          const rowsByY = [];
          textContent.items.forEach(item => {
            const rawStr = item.str || '';
            if (!rawStr.trim()) return;
            const y = item.transform ? item.transform[5] : 0;
            const x = item.transform ? item.transform[4] : 0;
            const w = item.width || 0;
            let row = rowsByY.find(r => Math.abs(r.y - y) <= 5);
            if (!row) {
              row = { y, cells: [] };
              rowsByY.push(row);
            }
            row.cells.push({ x, w, str: rawStr });
          });
          rowsByY.sort((a, b) => b.y - a.y);
          rowsByY.forEach(r => {
            r.cells.sort((a, b) => a.x - b.x);
            let lineStr = '';
            for (let ci = 0; ci < r.cells.length; ci++) {
              const cur = r.cells[ci];
              if (ci > 0) {
                const prev = r.cells[ci - 1];
                const gap = cur.x - (prev.x + prev.w);
                if (gap > 2.2) lineStr += ' ';
              }
              lineStr += cur.str;
            }
            if (lineStr.trim()) allLines.push(lineStr.trim());
          });
        } else if (typeof Tesseract !== 'undefined') {
          if (!ocrWorker) {
            $('ocrBusyText').textContent = 'جاري تجهيز محرك قراءة الملفات المصورة (OCR)...';
            ocrWorker = await Tesseract.createWorker('eng');
          }

          // Auto-detect sideways/landscape scan rotation on the first scanned page (e.g. NUPCO 90° CW)
          if (detectedRotation === null) {
            $('ocrBusyText').textContent = `فحص اتجاه الصفحة ${pageNum} تلقائياً...`;
            let bestRot = 0;
            let bestScore = -1;
            let bestText = '';
            const candidates = [90, 0, 270];
            for (const rot of candidates) {
              if (pdfCancelRequested) break;
              const probeCanvas = await renderPdfPageToCanvas(page, 1.35, rot);
              const res = await ocrWorker.recognize(probeCanvas);
              const txt = (res && res.data && res.data.text) || '';
              const conf = (res && res.data && res.data.confidence) || 0;
              const sc = scoreOcrOrientation(txt, conf);
              if (sc > bestScore) {
                bestScore = sc;
                bestRot = rot;
                bestText = txt;
              }
              if (sc >= 200) break; // Clear NUPCO / English match found immediately!
            }
            detectedRotation = bestRot;
            // Re-read page 1 at full crisp resolution if probe was low-res or use high-res pass
            if (!pdfCancelRequested) {
              $('ocrBusyText').textContent = `جاري قراءة صفحة ${pageNum} من ${pdf.numPages}${detectedRotation ? ` (تدوير ${detectedRotation}°)` : ''}...`;
              const hiCanvas = await renderPdfPageToCanvas(page, 1.85, detectedRotation);
              const hiRes = await ocrWorker.recognize(hiCanvas);
              const hiTxt = (hiRes && hiRes.data && hiRes.data.text) || bestText;
              hiTxt.split('\n').forEach(l => { if (l.trim()) allLines.push(l.trim()); });
            }
          } else {
            $('ocrBusyText').textContent = `جاري قراءة صفحة ${pageNum} من ${pdf.numPages}${detectedRotation ? ` (تدوير ${detectedRotation}°)` : ''}...`;
            const canvas = await renderPdfPageToCanvas(page, 1.85, detectedRotation);
            const ocr = await ocrWorker.recognize(canvas);
            const ocrLines = ((ocr && ocr.data && ocr.data.text) || '').split('\n');
            ocrLines.forEach(l => { if (l.trim()) allLines.push(l.trim()); });
          }
        }
      }

      if (ocrWorker) {
        try { await ocrWorker.terminate(); } catch (_) {}
        ocrWorker = null;
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
      setBusy(false);

      if (!state.meds.length || !state.departments.length) {
        setBusy(true, 'جاري تحميل قائمة أدوية الشيت للمطابقة...');
        await loadMedications(true);
        setBusy(false);
      }
      state.pdfRawLines = allLines;
      $('pdfFileName').textContent = file.name + (pdfCancelRequested ? ' (قراءة جزئية)' : '');

      const sel = $('pdfDeptFilter');
      sel.innerHTML = `<option value="INJ_ONLY">💉 الإبر والحقن فقط (يخفي الحبوب والكريمات والأكياس)</option>` +
        `<option value="Injection">💉 قسم الحقن (Injection) فقط</option>` +
        `<option value="ALL">كل أقسام الشيت الـ 6 (تلقائي حسب قسم كل دواء)</option>` +
        state.departments.filter(d => d.name !== 'Injection').map(d => `<option value="${d.name}">${d.icon} ${d.label} (${d.name}) فقط</option>`).join('');
      sel.value = (state.activeDept && state.activeDept !== 'ALL' && state.activeDept !== 'Injection') ? state.activeDept : 'INJ_ONLY';

      recomputePdfMatches();
      $('pdfModal').classList.remove('hidden');
    } catch (e) {
      if (ocrWorker) {
        try { await ocrWorker.terminate(); } catch (_) {}
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
      setBusy(false);
      showToast('تعذر قراءة ملف PDF. تأكد أنه غير محمي بكلمة مرور.', 3600);
    }
  }

  function recomputePdfMatches() {
    const deptFilter = $('pdfDeptFilter').value;
    const res = window.ExpiryParser.matchPDFRowsToSheet(state.pdfRawLines, state.meds, deptFilter, state.gtinMap);
    state.pdfMatchResult = res;

    $('pdfCountMatched').textContent = res.matched.length;
    $('pdfCountDup').textContent = res.duplicates.length;
    $('pdfCountIgnored').textContent = res.outside.length;

    // Pick initial tab that has items
    if (res.matched.length > 0) state.pdfActiveTab = 'matched';
    else if (res.outside.length > 0) state.pdfActiveTab = 'outside';
    else if (res.duplicates.length > 0) state.pdfActiveTab = 'dup';
    else state.pdfActiveTab = 'matched';

    // Wire the 3 top summary boxes as instant tabs
    const tabMap = [
      { id: 'pdfJumpMatched', tab: 'matched' },
      { id: 'pdfJumpDup', tab: 'dup' },
      { id: 'pdfJumpOutside', tab: 'outside' }
    ];
    tabMap.forEach(({ id, tab }) => {
      const el = $(id);
      if (!el) return;
      el.onclick = () => {
        state.pdfActiveTab = tab;
        renderPdfTabContent();
      };
    });

    renderPdfTabContent();
  }

  function renderPdfTabContent() {
    const res = state.pdfMatchResult;
    const wrap = $('pdfMatchedList');
    if (!res) return;

    // Highlight active top summary box
    const tabMap = [
      { id: 'pdfJumpMatched', tab: 'matched' },
      { id: 'pdfJumpDup', tab: 'dup' },
      { id: 'pdfJumpOutside', tab: 'outside' }
    ];
    tabMap.forEach(({ id, tab }) => {
      const el = $(id);
      if (el) el.classList.toggle('jump-active', state.pdfActiveTab === tab);
    });

    if (!res.matched.length && !res.outside.length && !res.duplicates.length) {
      wrap.innerHTML = '<div class="loading-empty" style="padding:22px 10px;">لم يتم العثور على تواريخ انتهاء في ملف الـ PDF.<br><small>تأكد أن الملف يحتوي على تواريخ (باركود أو EXP أو تاريخ الانتهاء) أو غير محمي بكلمة مرور.</small></div>';
      $('btnConfirmPdfImport').disabled = true;
      $('btnConfirmPdfImport').textContent = 'لا توجد أصناف للإضافة';
      return;
    }

    const sortedMeds = [...state.meds].sort((a, b) => a.name.localeCompare(b.name));
    const medOptionsHtml = sortedMeds.map(m =>
      `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)} (${m.dept})</option>`
    ).join('');

    const deptOptionsHtml = state.departments.map(d =>
      `<option value="${d.name}">${d.icon} ${d.label} (${d.name})</option>`
    ).join('');

    let html = '';

    if (state.pdfActiveTab === 'matched') {
      if (!res.matched.length) {
        html = '<div class="loading-empty" style="padding:22px 10px;">لا توجد أصناف متطابقة بتواريخ جديدة في هذا القسم.<br><small>اضغط على "متوفر بنفس التاريخ" أو "خارج الشيت" أعلاه لعرض البقية.</small></div>';
      } else {
        html += `<div class="pdf-section-title" id="pdfSecMatched"><span>✅ موجود بالشيت (تاريخ جديد — حدّد ما تريد إضافته)</span><span>${res.matched.length}</span></div>`;
        html += res.matched.map((item, idx) => `
          <div class="pdf-match-card">
            <div class="pdf-match-top">
              <input type="checkbox" class="pdf-match-check" data-pdf-idx="${idx}" ${item.selected ? 'checked' : ''} />
              <div style="flex:1;">
                <div style="font-size:14px;font-weight:800;direction:ltr;text-align:right;color:#0F172A;">${escapeHtml(item.med.name)}</div>
                <div style="margin-top:3px;">
                  <span class="dept-badge">${item.med.deptIcon} ${escapeHtml(item.med.deptLabel)}</span>
                  ${item.sourceLabel ? `<span class="pdf-source-badge">${escapeHtml(item.sourceLabel)}</span>` : ''}
                </div>
              </div>
            </div>
            <div class="pdf-date-edit">
              <span style="font-size:12px;font-weight:700;color:#475569;">تاريخ الانتهاء:</span>
              <input type="text" inputmode="tel" data-pdf-date="${idx}" value="${item.expiry.dateStr}" />
            </div>
          </div>
        `).join('');
      }
    } else if (state.pdfActiveTab === 'dup') {
      if (!res.duplicates.length) {
        html = '<div class="loading-empty" style="padding:22px 10px;">لا توجد أصناف مسجلة مسبقاً بنفس التاريخ في هذا القسم.</div>';
      } else {
        html += `<div class="pdf-section-title sec-avail" id="pdfSecDup"><span>✅ متوفر بالشيت بنفس التاريخ</span><span>${res.duplicates.length}</span></div>`;
        html += res.duplicates.map(item => `
          <div class="pdf-avail-card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <div style="font-size:14px;font-weight:800;direction:ltr;text-align:left;color:#0F172A;flex:1;">${escapeHtml(item.med.name)}</div>
              <span class="avail-badge avail-yes">متوفر</span>
            </div>
            <div style="margin-top:6px;display:flex;align-items:center;flex-wrap:wrap;gap:6px;">
              <span class="dept-badge">${item.med.deptIcon} ${escapeHtml(item.med.deptLabel)}</span>
              <span class="date-pill dp-blue">📅 ${escapeHtml(item.expiry.dateStr)}</span>
              ${item.sourceLabel ? `<span class="pdf-source-badge">${escapeHtml(item.sourceLabel)}</span>` : ''}
            </div>
            <div style="margin-top:5px;font-size:11.5px;color:#0369A1;font-weight:600;">
              موجود بالفعل في الشيت كمتوفر بنفس التاريخ (لا حاجة لتكراره)
            </div>
          </div>
        `).join('');
      }
    } else if (state.pdfActiveTab === 'outside') {
      if (!res.outside.length) {
        html = '<div class="loading-empty" style="padding:22px 10px;">لا توجد أصناف خارج الشيت في هذا القسم.</div>';
      } else {
        html += `<div class="pdf-section-title sec-warn" id="pdfSecOutside"><span>⚠️ خارج الشيت — فعّل الصح للموافقة على إضافته</span><span>${res.outside.length}</span></div>`;
        html += res.outside.map((item, idx) => `
          <div class="pdf-outside-card ${item.selected ? 'approved' : ''}" id="outCard_${idx}">
            <div class="pdf-match-top">
              <input type="checkbox" class="pdf-match-check" data-out-check="${idx}" ${item.selected ? 'checked' : ''} />
              <div style="flex:1;min-width:0;">
                <input type="text" class="pdf-name-input" data-out-name="${idx}" value="${escapeHtml(item.extractedName)}" />
                <div style="margin-top:4px;font-size:11px;color:#64748B;">
                  ${item.sourceLabel ? `<span class="pdf-source-badge">${escapeHtml(item.sourceLabel)}</span>` : ''}
                  ${item.suggestedMed ? `<span style="color:#047857;font-weight:700;">💡 أقرب دواء بالشيت: ${escapeHtml(item.suggestedMed.name)}</span>` : '<span>غير موجود بنفس الاسم في الشيت</span>'}
                </div>
              </div>
            </div>
            <div class="pdf-date-edit">
              <span style="font-size:12px;font-weight:700;color:#475569;">تاريخ الانتهاء:</span>
              <input type="text" inputmode="tel" data-out-date="${idx}" value="${item.expiry.dateStr}" />
            </div>
            <div class="pdf-outside-controls">
              <select data-out-action="${idx}">
                <option value="add" ${item.action === 'add' ? 'selected' : ''}>➕ إضافة كدواء جديد</option>
                <option value="map" ${item.action === 'map' ? 'selected' : ''}>🔗 ربط بدواء بالشيت</option>
              </select>
              <select data-out-dept="${idx}" class="${item.action === 'add' ? '' : 'hidden'}">
                ${deptOptionsHtml}
              </select>
              <select data-out-med="${idx}" class="${item.action === 'map' ? '' : 'hidden'}" style="direction:ltr;">
                <option value="">-- اختر الدواء من الشيت --</option>
                ${medOptionsHtml}
              </select>
            </div>
          </div>
        `).join('');
      }
    }

    wrap.innerHTML = html;
    wrap.scrollTop = 0;

    if (state.pdfActiveTab === 'outside') {
      res.outside.forEach((item, idx) => {
        const deptSel = wrap.querySelector(`[data-out-dept="${idx}"]`);
        if (deptSel && item.targetDept) deptSel.value = item.targetDept;
        const medSel = wrap.querySelector(`[data-out-med="${idx}"]`);
        if (medSel && item.targetMedId) medSel.value = item.targetMedId;
      });
    }

    // Matched listeners
    wrap.querySelectorAll('[data-pdf-idx]').forEach(cb => {
      cb.addEventListener('change', () => {
        const i = Number(cb.dataset.pdfIdx);
        state.pdfMatchResult.matched[i].selected = cb.checked;
        updatePdfConfirmButton();
      });
    });

    wrap.querySelectorAll('[data-pdf-date]').forEach(inp => {
      inp.addEventListener('input', () => {
        const i = Number(inp.dataset.pdfDate);
        const formatted = window.ExpiryParser.autoFormatDateInput(inp.value, inp._prev || '');
        inp.value = formatted;
        inp._prev = formatted;
        const parsed = window.ExpiryParser.parseManualDate(formatted);
        if (parsed && parsed.valid) {
          state.pdfMatchResult.matched[i].expiry = parsed;
          inp.style.borderColor = '#10B981';
        } else {
          inp.style.borderColor = '#DC2626';
        }
      });
    });

    // Outside listeners
    wrap.querySelectorAll('[data-out-check]').forEach(cb => {
      cb.addEventListener('change', () => {
        const i = Number(cb.dataset.outCheck);
        state.pdfMatchResult.outside[i].selected = cb.checked;
        const card = $(`outCard_${i}`);
        if (card) card.classList.toggle('approved', cb.checked);
        updatePdfConfirmButton();
      });
    });

    wrap.querySelectorAll('[data-out-name]').forEach(inp => {
      inp.addEventListener('input', () => {
        const i = Number(inp.dataset.outName);
        state.pdfMatchResult.outside[i].extractedName = inp.value;
      });
    });

    wrap.querySelectorAll('[data-out-date]').forEach(inp => {
      inp.addEventListener('input', () => {
        const i = Number(inp.dataset.outDate);
        const formatted = window.ExpiryParser.autoFormatDateInput(inp.value, inp._prev || '');
        inp.value = formatted;
        inp._prev = formatted;
        const parsed = window.ExpiryParser.parseManualDate(formatted);
        if (parsed && parsed.valid) {
          state.pdfMatchResult.outside[i].expiry = parsed;
          inp.style.borderColor = '#10B981';
        } else {
          inp.style.borderColor = '#DC2626';
        }
      });
    });

    wrap.querySelectorAll('[data-out-action]').forEach(sel => {
      sel.addEventListener('change', () => {
        const i = Number(sel.dataset.outAction);
        const item = state.pdfMatchResult.outside[i];
        item.action = sel.value;
        const deptSel = wrap.querySelector(`[data-out-dept="${i}"]`);
        const medSel = wrap.querySelector(`[data-out-med="${i}"]`);
        if (deptSel) deptSel.classList.toggle('hidden', item.action !== 'add');
        if (medSel) medSel.classList.toggle('hidden', item.action !== 'map');
        if (!item.selected) {
          item.selected = true;
          const cb = wrap.querySelector(`[data-out-check="${i}"]`);
          if (cb) cb.checked = true;
          const card = $(`outCard_${i}`);
          if (card) card.classList.add('approved');
        }
        updatePdfConfirmButton();
      });
    });

    wrap.querySelectorAll('[data-out-dept]').forEach(sel => {
      sel.addEventListener('change', () => {
        const i = Number(sel.dataset.outDept);
        state.pdfMatchResult.outside[i].targetDept = sel.value;
      });
    });

    wrap.querySelectorAll('[data-out-med]').forEach(sel => {
      sel.addEventListener('change', () => {
        const i = Number(sel.dataset.outMed);
        state.pdfMatchResult.outside[i].targetMedId = sel.value;
        if (sel.value && !state.pdfMatchResult.outside[i].selected) {
          state.pdfMatchResult.outside[i].selected = true;
          const cb = wrap.querySelector(`[data-out-check="${i}"]`);
          if (cb) cb.checked = true;
          const card = $(`outCard_${i}`);
          if (card) card.classList.add('approved');
          updatePdfConfirmButton();
        }
      });
    });

    updatePdfConfirmButton();
  }

  function updatePdfConfirmButton() {
    const selMatched = (state.pdfMatchResult && state.pdfMatchResult.matched || []).filter(x => x.selected);
    const selOutside = (state.pdfMatchResult && state.pdfMatchResult.outside || []).filter(x => x.selected);
    const total = selMatched.length + selOutside.length;
    const btn = $('btnConfirmPdfImport');
    btn.disabled = total === 0;
    const dupCount = (state.pdfMatchResult && state.pdfMatchResult.duplicates || []).length;
    btn.textContent = total
      ? `⚡ اعتماد وإضافة المحدد للشيت (${total} صنف)`
      : (dupCount > 0 ? `الأدوية المطابقة متوفرة بالفعل بنفس التاريخ (${dupCount}) ✅` : 'فعّل الصح بجانب دواء واحد على الأقل');
  }

  async function confirmPdfImport() {
    const selMatched = (state.pdfMatchResult && state.pdfMatchResult.matched || []).filter(x => x.selected);
    const selOutside = (state.pdfMatchResult && state.pdfMatchResult.outside || []).filter(x => x.selected);
    if (!selMatched.length && !selOutside.length) return;

    const batchExpiryItems = [];
    const newMedItems = [];

    for (const item of selMatched) {
      const parsed = window.ExpiryParser.parseManualDate(item.expiry.dateStr);
      if (!parsed || !parsed.valid) {
        showToast(`تاريخ غير صحيح للدواء ${item.med.name}`);
        return;
      }
      batchExpiryItems.push({
        dept: item.med.dept,
        row: item.med.row,
        name: item.med.name,
        dateStr: parsed.dateStr
      });
    }

    for (const item of selOutside) {
      const parsed = window.ExpiryParser.parseManualDate(item.expiry.dateStr);
      if (!parsed || !parsed.valid) {
        showToast(`تاريخ غير صحيح للصنف ${item.extractedName}`);
        return;
      }
      if (item.action === 'map') {
        const targetMed = state.meds.find(m => m.id === item.targetMedId);
        if (!targetMed) {
          showToast(`يرجى اختيار الدواء المطابق من الشيت للصنف: ${item.extractedName}`);
          return;
        }
        batchExpiryItems.push({
          dept: targetMed.dept,
          row: targetMed.row,
          name: targetMed.name,
          dateStr: parsed.dateStr
        });
      } else {
        const cleanName = (item.extractedName || '').trim();
        if (cleanName.length < 2) {
          showToast('يرجى كتابة اسم الدواء الجديد قبل الاعتماد.');
          return;
        }
        newMedItems.push({
          dept: item.targetDept || 'Injection',
          name: cleanName,
          dateStr: parsed.dateStr
        });
      }
    }

    const btn = $('btnConfirmPdfImport');
    btn.disabled = true;
    btn.textContent = 'جاري الحفظ في الشيت...';
    try {
      let addedExpiries = 0;
      let addedNewMeds = 0;

      if (batchExpiryItems.length) {
        const res = await apiCall({ action: 'batchAddExpiry', items: batchExpiryItems });
        addedExpiries = res.addedCount || batchExpiryItems.length;
      }

      for (const nm of newMedItems) {
        await apiCall({
          action: 'addMedication',
          dept: nm.dept,
          name: nm.name,
          dateStr: nm.dateStr
        });
        addedNewMeds++;
      }

      $('pdfModal').classList.add('hidden');
      const parts = [];
      if (addedExpiries) parts.push(`تمت إضافة ${addedExpiries} تاريخ`);
      if (addedNewMeds) parts.push(`إضافة ${addedNewMeds} دواء جديد`);
      showToast(`✅ ${parts.join(' و ')} للشيت بنجاح`, 3800);
      await loadMedications(true);
    } catch (e) {
      showToast('❌ ' + e.message, 3800);
    } finally {
      btn.disabled = false;
      updatePdfConfirmButton();
    }
  }

  // ===== BARCODE GTIN AUTO-RECOGNITION & CONFIRMATION =====
  function handleBarcodeWithGtin(rawValue) {
    const parsed = window.ExpiryParser.parseGS1Barcode(rawValue);
    const gtin = parsed.gtin;
    const expiry = parsed.expiry || window.ExpiryParser.parseOCRExpiry(rawValue);

    // If inside a specific medication modal or Add Med modal, just fill the date directly
    if (state.scanTarget === 'modal' || state.scanTarget === 'newMed') {
      if (expiry) {
        applyDetectedExpiry(expiry, 'باركود GS1');
      } else {
        showToast('الباركود الممسوح لا يحتوي على تاريخ انتهاء.');
      }
      return;
    }

    // Main screen scan: check GTIN dictionary first!
    if (gtin) {
      state.activeGtin = gtin;
      state.activeGtinExpiry = expiry;
      const mapped = state.gtinMap[gtin];
      if (mapped) {
        const med = state.meds.find(m => m.dept === mapped.dept && m.name.toLowerCase() === mapped.name.toLowerCase());
        if (med) {
          openGtinConfirmModal(med, expiry);
          return;
        }
      }
      // First time scanning this GTIN -> offer 1-time quick link to a sheet medication
      openGtinLinkModal(gtin, expiry);
      return;
    }

    // No GTIN found — fallback to expiry banner or search
    if (expiry) {
      applyDetectedExpiry(expiry, 'باركود');
    } else {
      $('searchInput').value = rawValue;
      state.search = rawValue;
      $('btnClearSearch').classList.remove('hidden');
      renderMedList();
      showToast('تمت قراءة الباركود — جاري البحث...');
    }
  }

  function openGtinConfirmModal(med, expiry) {
    state.activeGtinMed = med;
    $('gtinModalTitle').textContent = '✅ تأكيد الدواء قبل الحفظ';
    $('gtinConfirmView').classList.remove('hidden');
    $('gtinLinkView').classList.add('hidden');

    $('gtinMedName').textContent = med.name;
    $('gtinMedDept').textContent = `${med.deptIcon} ${med.deptLabel} (${med.dept})`;
    $('gtinDateInput').value = expiry ? expiry.dateStr : '';
    state.prevGtinDateVal = $('gtinDateInput').value;
    updateDatePreview('gtinDateInput', 'gtinDatePreview');
    $('gtinModal').classList.remove('hidden');
  }

  function openGtinLinkModal(gtin, expiry) {
    $('gtinModalTitle').textContent = '🔗 ربط باركود العلبة بدواء من الشيت';
    $('gtinConfirmView').classList.add('hidden');
    $('gtinLinkView').classList.remove('hidden');
    $('gtinCodeLabel').textContent = gtin;

    const notice = $('gtinLinkDateNotice');
    if (expiry) {
      notice.textContent = `📅 التاريخ المستخرج من العلبة: ${expiry.dateStr}`;
      notice.classList.remove('hidden');
    } else {
      notice.classList.add('hidden');
    }

    $('gtinSearchMed').value = '';
    renderGtinLinkCandidates('');
    $('gtinModal').classList.remove('hidden');
  }

  function renderGtinLinkCandidates(query) {
    const q = (query || '').trim().toLowerCase();
    const list = state.meds.filter(m => !q || m.name.toLowerCase().includes(q) || m.dept.toLowerCase().includes(q)).slice(0, 30);
    const wrap = $('gtinLinkList');
    if (!list.length) {
      wrap.innerHTML = '<div class="loading-empty" style="padding:18px;">لا توجد أدوية مطابقة في الشيت.</div>';
      return;
    }
    wrap.innerHTML = list.map(m => `
      <div class="link-med-item" data-link-id="${escapeHtml(m.id)}">
        <div style="font-size:13.5px;font-weight:800;direction:ltr;text-align:left;">${escapeHtml(m.name)}</div>
        <span class="dept-badge">${m.deptIcon} ${escapeHtml(m.deptLabel)}</span>
      </div>
    `).join('');

    wrap.querySelectorAll('[data-link-id]').forEach(el => {
      el.addEventListener('click', async () => {
        const med = state.meds.find(x => x.id === el.dataset.linkId);
        if (!med) return;
        setBusy(true, 'جاري ربط الباركود بالدواء العلمي...');
        try {
          await apiCall({ action: 'linkGtin', gtin: state.activeGtin, name: med.name, dept: med.dept });
          state.gtinMap[state.activeGtin] = { name: med.name, dept: med.dept };
          setBusy(false);
          showToast(`🔗 تم ربط الباركود بـ ${med.name}`);
          openGtinConfirmModal(med, state.activeGtinExpiry);
        } catch (e) {
          setBusy(false);
          showToast('❌ ' + e.message, 3400);
        }
      });
    });
  }

  async function confirmGtinSave() {
    if (!state.activeGtinMed) return;
    const parsed = window.ExpiryParser.parseManualDate($('gtinDateInput').value);
    if (!parsed || !parsed.valid) {
      showToast('يرجى إدخال أو التحقق من تاريخ الصلاحية (مثال: 30/06/2027)');
      return;
    }
    const btn = $('btnGtinConfirmSave');
    btn.disabled = true;
    try {
      await apiCall({
        action: 'addExpiry',
        dept: state.activeGtinMed.dept,
        row: state.activeGtinMed.row,
        dateStr: parsed.dateStr
      });
      $('gtinModal').classList.add('hidden');
      showToast(`✅ تم حفظ ${parsed.dateStr} لـ ${state.activeGtinMed.name}`);
      await loadMedications(true);
    } catch (e) {
      showToast('❌ ' + e.message, 3500);
    } finally {
      btn.disabled = false;
    }
  }

  // ===== CAMERA SCANNER (html5-qrcode) =====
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
          handleBarcodeWithGtin(decodedText);
        },
        () => {}
      );
    } catch (e) {
      closeCameraScanner();
      showToast('تعذر فتح الكاميرا — تأكد من صلاحية الكاميرا في سفاري، أو استخدم "صورة من الاستديو".', 3600);
    }
  }

  async function closeCameraScanner() {
    $('pwaScannerOverlay').classList.add('hidden');
    if (state.html5Qr) {
      try { await state.html5Qr.stop(); state.html5Qr.clear(); } catch (_) {}
      state.html5Qr = null;
    }
  }

  // ===== GALLERY IMAGE UPLOAD (Barcode + Tesseract.js OCR) =====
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
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas);
      };
      img.onerror = err => { URL.revokeObjectURL(url); reject(err); };
      img.src = url;
    });
  }

  async function handleGalleryFileSelected(file) {
    if (!file) return;
    setBusy(true, 'جاري فحص الباركود في الصورة...');
    try {
      if (typeof Html5Qrcode !== 'undefined') {
        try {
          const scanner = new Html5Qrcode('fileQrHelper');
          const decoded = await scanner.scanFile(file, false);
          scanner.clear();
          if (decoded) {
            setBusy(false);
            handleBarcodeWithGtin(decoded);
            return;
          }
        } catch (_) {}
      }

      if (typeof Tesseract === 'undefined') {
        setBusy(false);
        showToast('تعذر تحميل محرك قراءة النصوص. تأكد من الاتصال بالإنترنت.');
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
      showToast('لم يتم العثور على تاريخ انتهاء واضح في الصورة.', 3600);
    } catch (e) {
      setBusy(false);
      showToast('تعذر تحليل الصورة.');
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
      state.gtinMap = res.gtinMap || {};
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

  // ===== MEDICATION DETAILS & DELETE =====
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

  async function confirmDeleteMedication() {
    if (!state.currentMed) return;
    const med = state.currentMed;
    if (!confirm(`⚠️ هل أنت متأكد من حذف الدواء "${med.name}" نهائياً من قسم ${med.deptLabel}؟`)) return;
    if (!confirm(`تأكيد أخير: سيتم حذف الدواء "${med.name}" وجميع تواريخه من الشيت. متابعة؟`)) return;

    const btn = $('btnDeleteMedication');
    btn.disabled = true;
    try {
      await apiCall({
        action: 'deleteMedication',
        dept: med.dept,
        row: med.row,
        name: med.name
      });
      $('medModal').classList.add('hidden');
      state.currentMed = null;
      showToast(`🗑️ تم حذف الدواء (${med.name}) بنجاح`);
      await loadMedications(true);
    } catch (e) {
      showToast('❌ ' + e.message, 3600);
    } finally {
      btn.disabled = false;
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

    if (!name) { showToast('يرجى إدخال اسم الدواء'); return; }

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
    ['medModal', 'addMedModal', 'settingsModal', 'pdfModal', 'gtinModal'].forEach(id => $(id).classList.add('hidden'));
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

    $('btnRefresh').addEventListener('click', () => { showToast('جاري التحديث...'); loadMedications(true); });
    $('btnSettings').addEventListener('click', () => {
      $('setUserName').textContent = state.userName || '-';
      $('setUserEmail').textContent = state.email || '-';
      $('settingsModal').classList.remove('hidden');
    });
    $('btnCloseSettings').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
    $('btnLogout').addEventListener('click', logout);

    $('btnClearScanned').addEventListener('click', () => { state.scannedDate = null; updateScannedBanner(); });

    $('searchInput').addEventListener('input', e => {
      state.search = e.target.value;
      $('btnClearSearch').classList.toggle('hidden', !state.search);
      renderMedList();
    });
    $('btnClearSearch').addEventListener('click', () => {
      $('searchInput').value = ''; state.search = '';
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

    // PDF Import
    $('btnImportPDF').addEventListener('click', () => {
      const inp = $('pdfFileInput');
      inp.value = '';
      inp.click();
    });
    $('pdfFileInput').addEventListener('change', e => {
      const f = e.target.files && e.target.files[0];
      if (f) handlePdfFileSelected(f);
    });
    $('pdfDeptFilter').addEventListener('change', recomputePdfMatches);
    $('btnClosePdfModal').addEventListener('click', () => $('pdfModal').classList.add('hidden'));
    $('btnConfirmPdfImport').addEventListener('click', confirmPdfImport);

    // GTIN Modal
    $('btnCloseGtinModal').addEventListener('click', () => $('gtinModal').classList.add('hidden'));
    $('gtinDateInput').addEventListener('input', e => {
      const formatted = window.ExpiryParser.autoFormatDateInput(e.target.value, state.prevGtinDateVal);
      e.target.value = formatted;
      state.prevGtinDateVal = formatted;
      updateDatePreview('gtinDateInput', 'gtinDatePreview');
    });
    $('btnGtinConfirmSave').addEventListener('click', confirmGtinSave);
    $('btnGtinSwitchLink').addEventListener('click', () => openGtinLinkModal(state.activeGtin, state.activeGtinExpiry));
    $('gtinSearchMed').addEventListener('input', e => renderGtinLinkCandidates(e.target.value));

    // Camera & Gallery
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
    $('btnCloseMedModal').addEventListener('click', () => { $('medModal').classList.add('hidden'); state.currentMed = null; });
    $('btnQuickAttachScanned').addEventListener('click', () => { if (state.scannedDate) saveExpiryDate(state.scannedDate.dateStr); });
    $('manualDateInput').addEventListener('input', e => {
      const formatted = window.ExpiryParser.autoFormatDateInput(e.target.value, state.prevDateVal);
      e.target.value = formatted;
      state.prevDateVal = formatted;
      updateDatePreview('manualDateInput', 'manualDatePreview');
    });
    $('btnSaveDate').addEventListener('click', () => saveExpiryDate());
    $('btnCancelEdit').addEventListener('click', resetDateForm);
    $('btnDeleteMedication').addEventListener('click', confirmDeleteMedication);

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

    ['medModal', 'addMedModal', 'settingsModal', 'pdfModal', 'gtinModal'].forEach(id => {
      $(id).addEventListener('click', e => { if (e.target === $(id)) $(id).classList.add('hidden'); });
    });

    if (state.email) showAppScreen();
    else showLoginScreen();
  });
})();
