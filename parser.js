(function(global) {
  'use strict';

  function toEnDigits(str) {
    return String(str || '')
      .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
      .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
  }

  function lastDayOfMonth(year, month) {
    return new Date(year, month, 0).getDate();
  }

  function pad2(n) {
    return (n < 10 ? '0' : '') + n;
  }

  function buildResult(year, month, day, source) {
    if (year < 100) year += 2000;
    if (year < 2020 || year > 2055) return null;
    if (month < 1 || month > 12) return null;
    const maxD = lastDayOfMonth(year, month);
    if (day === 0) day = maxD;
    if (day < 1 || day > maxD) return null;

    const d = new Date(year, month - 1, day);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const daysLeft = Math.floor((d.getTime() - today.getTime()) / 86400000);

    return {
      valid: true,
      year,
      month,
      day,
      dateStr: `${pad2(day)}/${pad2(month)}/${year}`,
      iso: `${year}-${pad2(month)}-${pad2(day)}`,
      daysLeft,
      source: source || 'unknown'
    };
  }

  /**
   * Extracts BOTH GTIN (01 / EAN-13 / UPC) and Expiry (17) from a medicine barcode
   * or from any text line containing an embedded GS1 barcode string.
   */
  function parseGS1Barcode(raw) {
    if (!raw) return { gtin: null, expiry: null, raw: '' };
    let s = toEnDigits(String(raw)).trim();
    const original = s;

    s = s.replace(/^\][A-Za-z][0-9]/, '');
    s = s.replace(/<GS>|\[GS\]|\\u001d/gi, '\x1d');

    let gtin = null;
    let expiry = null;

    if (/^\d{8}$|^\d{12,14}$/.test(s)) {
      gtin = s.padStart(14, '0');
      return { gtin, expiry: null, raw: original };
    }

    const pGtin = s.match(/\(01\)\s*(\d{14})/);
    if (pGtin) gtin = pGtin[1];
    const pExp = s.match(/\(17\)\s*(\d{6})/);
    if (pExp) {
      expiry = buildResult(
        parseInt(pExp[1].slice(0, 2), 10),
        parseInt(pExp[1].slice(2, 4), 10),
        parseInt(pExp[1].slice(4, 6), 10),
        'GS1'
      );
    }

    if (!gtin || !expiry) {
      const embFull = s.match(/(?:^|[^\d])01(\d{14})(?:\x1d|\s)*17(\d{2})(0[1-9]|1[0-2])(00|0[1-9]|[12]\d|3[01])(?=$|[^\d]|10|21)/);
      if (embFull) {
        if (!gtin) gtin = embFull[1];
        if (!expiry) {
          expiry = buildResult(
            parseInt(embFull[2], 10),
            parseInt(embFull[3], 10),
            parseInt(embFull[4], 10),
            'GS1'
          );
        }
      }
    }

    const fixedAIs = {
      '00': 18, '01': 14, '02': 14,
      '11': 6,  '12': 6,  '13': 6, '15': 6, '16': 6, '17': 6,
      '20': 2
    };
    const varAIs = ['10', '21', '22', '30', '37', '240', '241', '250', '710', '711', '712', '713', '714'];

    let i = 0;
    let guard = 0;
    while (i < s.length && guard < 40 && (!gtin || !expiry)) {
      guard++;
      if (s[i] === '\x1d') { i++; continue; }

      const ai2 = s.slice(i, i + 2);
      const ai3 = s.slice(i, i + 3);

      if (fixedAIs[ai2] !== undefined) {
        const len = fixedAIs[ai2];
        const val = s.slice(i + 2, i + 2 + len);
        if ((ai2 === '01' || ai2 === '02') && /^\d{14}$/.test(val) && !gtin) {
          gtin = val;
        } else if (ai2 === '17' && /^\d{6}$/.test(val) && !expiry) {
          expiry = buildResult(
            parseInt(val.slice(0, 2), 10),
            parseInt(val.slice(2, 4), 10),
            parseInt(val.slice(4, 6), 10),
            'GS1'
          );
        }
        i += 2 + len;
        continue;
      }

      if (varAIs.includes(ai3)) {
        const nextGs = s.indexOf('\x1d', i + 3);
        i = nextGs === -1 ? s.length : nextGs + 1;
        continue;
      }

      if (varAIs.includes(ai2)) {
        const nextGs = s.indexOf('\x1d', i + 2);
        if (nextGs !== -1) {
          i = nextGs + 1;
          continue;
        }
        if (!expiry) {
          const rest = s.slice(i + 2);
          const embedded = rest.match(/17(\d{2})(0[1-9]|1[0-2])(00|0[1-9]|[12]\d|3[01])(?=10|21|$)/);
          if (embedded) {
            expiry = buildResult(
              parseInt(embedded[1], 10),
              parseInt(embedded[2], 10),
              parseInt(embedded[3], 10),
              'GS1'
            );
          }
        }
        break;
      }

      const nextGs = s.indexOf('\x1d', i + 1);
      if (nextGs !== -1) i = nextGs + 1;
      else break;
    }

    if (!gtin) {
      const mGtin = s.match(/(?:^|\x1d|\s)01(\d{14})(?=$|[^\d])/);
      if (mGtin) gtin = mGtin[1];
    }
    if (!expiry) {
      const fb = s.match(/(?:^|\x1d|01\d{14}|\s)17(\d{2})(0[1-9]|1[0-2])(00|0[1-9]|[12]\d|3[01])(?=$|[^\d]|10|21)/);
      if (fb) {
        expiry = buildResult(
          parseInt(fb[1], 10),
          parseInt(fb[2], 10),
          parseInt(fb[3], 10),
          'GS1'
        );
      }
    }

    return { gtin, expiry, raw: original };
  }

  function parseGS1Expiry(raw) {
    return parseGS1Barcode(raw).expiry;
  }

  function parseOCRExpiry(rawText) {
    if (!rawText) return null;
    const text = toEnDigits(String(rawText)).replace(/\r/g, '\n');

    const gs1 = parseGS1Barcode(text);
    if (gs1.expiry) return gs1.expiry;

    const monthMap = {
      JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
      JUL: 7, AUG: 8, SEP: 9, SEPT: 9, OCT: 10, NOV: 11, DEC: 12,
      'يناير': 1, 'فبراير': 2, 'مارس': 3, 'أبريل': 4, 'ابريل': 4, 'مايو': 5,
      'يونيو': 6, 'يوليو': 7, 'أغسطس': 8, 'اغسطس': 8, 'سبتمبر': 9,
      'أكتوبر': 10, 'اكتوبر': 10, 'نوفمبر': 11, 'ديسمبر': 12
    };

    const candidates = [];
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    const EXP_RE = /(?:^|[^A-Z])(E\s*XP|EXP|EXPIRY|EXPIRATION|EXPIRE|EX\.?|E\.D\.?|ED|USE\s*BY|VALID|BB|BBE|END)\b|انتهاء|إنتهاء|صلاحية|صلاحيه|ينتهي|تاريخ\s*الانتهاء|تاريخ\s*الإنتهاء|تاريخ\s*الصلاحية|تاريخ\s*الصلاحيه|صالح\s*حتى|نهاية\s*الصلاحية/i;
    const MFG_RE = /(?:^|[^A-Z])(MFG|MFD|M\.F\.G|M\.D\.?|PROD|PRODUCTION|FAB|MANUF|DOM|PD)\b|إنتاج|انتاج|تصنيع|تاريخ\s*الإنتاج|تاريخ\s*الانتاج/i;

    function scoreLocalContext(line, matchIndex, prevLine) {
      const before = line.slice(Math.max(0, matchIndex - 32), matchIndex);
      const after = line.slice(matchIndex, Math.min(line.length, matchIndex + 32));
      const hasExpBefore = EXP_RE.test(before);
      const hasMfgBefore = MFG_RE.test(before);

      if (hasExpBefore && !hasMfgBefore) return 100;
      if (hasMfgBefore && !hasExpBefore) return -100;

      if (hasExpBefore && hasMfgBefore) {
        const lastExp = before.search(/EXP|USE\s*BY|VALID|BB|انتهاء|إنتهاء|صلاحية|صلاحيه/i);
        const lastMfg = before.search(/MFG|MFD|PROD|FAB|MANUF|إنتاج|انتاج/i);
        return lastExp > lastMfg ? 100 : -100;
      }

      if (EXP_RE.test(after) && !MFG_RE.test(after)) return 90;
      if (MFG_RE.test(after) && !EXP_RE.test(after)) return -90;

      if (prevLine && !/\d{2}[\/\-\.\s]\d{2,4}/.test(prevLine)) {
        if (EXP_RE.test(prevLine) && !MFG_RE.test(prevLine)) return 80;
        if (MFG_RE.test(prevLine) && !EXP_RE.test(prevLine)) return -80;
      }
      return 0;
    }

    function addCandidate(res, localScore) {
      if (!res) return;
      let score = localScore;
      if (res.daysLeft >= -90) score += 40;
      else if (res.daysLeft < -180) score -= 40;

      const existing = candidates.find(c => c.res.iso === res.iso);
      if (existing) {
        if (score > existing.score) existing.score = score;
      } else {
        candidates.push({ res, score });
      }
    }

    lines.forEach((line, idx) => {
      const prevLine = idx > 0 ? lines[idx - 1] : '';
      let m;

      const reDMY = /(?<!\d)(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(20\d{2}|\d{2})(?!\d)/g;
      while ((m = reDMY.exec(line)) !== null) {
        const p1 = parseInt(m[1], 10);
        const p2 = parseInt(m[2], 10);
        const yr = parseInt(m[3], 10);
        const res = (p2 > 12 && p1 <= 12)
          ? buildResult(yr, p1, p2, 'OCR')
          : buildResult(yr, p2, p1, 'OCR');
        addCandidate(res, scoreLocalContext(line, m.index, prevLine));
      }

      const reYMD = /(?<!\d)(20\d{2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})(?!\d)/g;
      while ((m = reYMD.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reTextMon = /(?:(\d{1,2})\s*[\-\/\.\s]\s*)?\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*\s*[\-\/\.\s]?\s*(20\d{2}|\d{2})\b/gi;
      while ((m = reTextMon.exec(line)) !== null) {
        const d = m[1] ? parseInt(m[1], 10) : 0;
        const mo = monthMap[m[2].toUpperCase().slice(0, 4)] || monthMap[m[2].toUpperCase().slice(0, 3)];
        addCandidate(buildResult(parseInt(m[3], 10), mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reYearMon = /\b(20\d{2})\s*[\-\/\.\s]\s*(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*(?:\s*[\-\/\.\s]\s*(\d{1,2}))?\b/gi;
      while ((m = reYearMon.exec(line)) !== null) {
        const mo = monthMap[m[2].toUpperCase().slice(0, 4)] || monthMap[m[2].toUpperCase().slice(0, 3)];
        const d = m[3] ? parseInt(m[3], 10) : 0;
        addCandidate(buildResult(parseInt(m[1], 10), mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reArMon = /(?:(\d{1,2})\s*[\-\/\.\s]\s*)?(يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)\s*[\-\/\.\s]?\s*(20\d{2}|\d{2})/g;
      while ((m = reArMon.exec(line)) !== null) {
        const d = m[1] ? parseInt(m[1], 10) : 0;
        const mo = monthMap[m[2]];
        addCandidate(buildResult(parseInt(m[3], 10), mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reMY = /(?<![\/\-\.\d])(0?[1-9]|1[0-2])\s*(?:[\/\-\.]|\s+)\s*(20\d{2})(?![\/\-\.\d])/g;
      while ((m = reMY.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[2], 10), parseInt(m[1], 10), 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reMYShort = /(?<![\/\-\.\d])(0?[1-9]|1[0-2])\s*[\/\-\.]\s*(\d{2})(?![\/\-\.\d])/g;
      while ((m = reMYShort.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[2], 10), parseInt(m[1], 10), 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reYM = /(?<![\/\-\.\d])(20\d{2})\s*[\/\-\.]\s*(0?[1-9]|1[0-2])(?![\/\-\.\d])/g;
      while ((m = reYM.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[1], 10), parseInt(m[2], 10), 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      const reCompact = /(?:EXP|EXPIRY|ED|انتهاء|إنتهاء|صلاحية)\s*[:#\-]?\s*(\d{2})(0[1-9]|1[0-2])(00|0[1-9]|[12]\d|3[01])(?!\d)/gi;
      while ((m = reCompact.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), 'OCR'), 100);
      }
    });

    if (!candidates.length) return null;

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.res.iso.localeCompare(a.res.iso);
    });

    return candidates[0].res;
  }

  function extractAnyExpiry(rawText) {
    const gs1 = parseGS1Barcode(rawText);
    const expiry = gs1.expiry || parseOCRExpiry(rawText);
    return {
      gtin: gs1.gtin,
      expiry,
      sourceLabel: gs1.expiry ? 'باركود GS1' : (expiry ? 'تاريخ مكتوب' : '')
    };
  }

  function parseManualDate(input) {
    const clean = toEnDigits(String(input || '')).trim();
    if (!clean) return null;

    let m = clean.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
    if (m) return buildResult(parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10), 'manual');

    m = clean.match(/^(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})$/);
    if (m) return buildResult(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), 'manual');

    m = clean.match(/^(\d{1,2})[\/\-\.](\d{2,4})$/);
    if (m) {
      const res = buildResult(parseInt(m[2], 10), parseInt(m[1], 10), 0, 'manual_my');
      if (res) res.autoEndOfMonth = true;
      return res;
    }

    const digits = clean.replace(/\D/g, '');
    if (digits.length === 8) {
      return buildResult(parseInt(digits.slice(4, 8), 10), parseInt(digits.slice(2, 4), 10), parseInt(digits.slice(0, 2), 10), 'manual');
    }
    if (digits.length === 6) {
      const res = buildResult(parseInt(digits.slice(2, 6), 10), parseInt(digits.slice(0, 2), 10), 0, 'manual_my');
      if (res) res.autoEndOfMonth = true;
      return res;
    }
    return null;
  }

  function autoFormatDateInput(value, prevValue) {
    const en = toEnDigits(value).replace(/[^\d\/\-]/g, '');
    if (prevValue && en.length < prevValue.length) return en;
    if (en.includes('/') || en.includes('-')) return en.slice(0, 10);

    const d = en.replace(/\D/g, '').slice(0, 8);
    if (d.length <= 2) return d;
    if (d.length <= 4) return d.slice(0, 2) + '/' + d.slice(2);
    if (d.length === 6 && d.slice(2, 4) === '20') return d.slice(0, 2) + '/' + d.slice(2, 6);
    return d.slice(0, 2) + '/' + d.slice(2, 4) + '/' + d.slice(4);
  }

  // ===== PDF SUPPLY ORDER & NUPCO DELIVERY NOTE PARSER =====
  function isHeaderOrFooterLine(line) {
    const l = String(line || '').trim();
    return /\b(Order\s*Create\s*Date|Dispatch\s*Date|Shipment\s*Number|Order\s*Number|Cust\s*Order\s*Number|Dispatched\s*User|Goods\s*Delivery\s*Note|Total\s*Quantity|Truck\s*Number|Pallets\s*Count|Confirmation\s*of\s*receipt|Delivery\s*Time|Receiver\s*Name|Consignee|NUPCO\s*Qassim|D2D\s*WHSE|Al\s*Rass\s*General\s*Hospital|Pharmacy\s*RKH|Page\s*:\s*\d)\b/i.test(l) ||
      /قائمة\s*الإبر|صفحة\s*\d+\s*من|ةحفص\s*\d|باركود\s*الصلاحية|اسم\s*الدواء\s*والتفاصيل/.test(l);
  }

  function cleanNupcoAndMetadataLine(line) {
    let s = toEnDigits(String(line || ''));

    // Strip GS1 barcodes & dates
    s = s
      .replace(/\(01\)\s*\d{14}/g, ' ')
      .replace(/\(17\)\s*\d{6}/g, ' ')
      .replace(/\(10\)\s*[A-Za-z0-9\-]+/g, ' ')
      .replace(/\(21\)\s*[A-Za-z0-9\-]+/g, ' ')
      .replace(/(?:^|\s)01\d{14}(?:17\d{6})?[A-Za-z0-9]*/g, ' ')
      .replace(/\b\d{10,18}\b/g, ' ') // NUPCO 13-digit Item No (e.g. 5113162100011) & long codes
      .replace(/\b\d{3}-\d{3}-\d{3}\b/g, ' ') // Order code like 006-043-135
      .replace(/\b\d{1,2}\s*[\/\-\.]\s*\d{1,2}\s*[\/\-\.]\s*(?:20\d{2}|\d{2})\b/g, ' ')
      .replace(/\b20\d{2}\s*[\/\-\.]\s*\d{1,2}\s*[\/\-\.]\s*\d{1,2}\b/g, ' ')
      .replace(/\b(?:0?[1-9]|1[0-2])\s*[\/\-\.]\s*(?:20\d{2}|\d{2})\b/g, ' ')
      .replace(/\b20\d{2}\s*[\/\-\.]\s*(?:0?[1-9]|1[0-2])\b/g, ' ');

    // Strip Arabic metadata (normal, reversed, AND spaced PDF letters!)
    s = s
      .replace(/تاريخ\s*الانتهاء|تاريخ\s*الإنتهاء|تاريخ\s*الصلاحية|تاريخ\s*الصلاحيه|تاريخ\s*الإنتاج|تاريخ\s*الانتاج|صالح\s*حتى|انتهاء|إنتهاء|صلاحية|صلاحيه|باركود/g, ' ')
      .replace(/الطلب|ب\s*ل\s*ط\s*ل\s*ا|التشغيلة|ة\s*ل\s*ي\s*غ\s*ش\s*ت\s*ل\s*ا|الكمية|ة\s*ي\s*م\s*ك\s*ل\s*ا/g, ' ');

    // Strip NUPCO table right-side columns (Item Family, Client ID, Cust Item Code, QU, Quantity)
    s = s.replace(/\b(TBCAP|HOSPD|HOSPB|COLDM|TOLDM|SOLU|MMIX|SYRP|ANTBI|Unknown|MOH-QASSIM|MOHD2D-RASS|MOMD2D|MOH\s*QASSIM)\b.*$/i, ' ');

    // Strip Batch ... / Expiry Date ... / EXP ... tokens & batch alphanumeric codes on metadata lines
    if (/\b(Batch|Expiry\s*Date|E\s*XP|EXP)\b/i.test(s) || /:\s*[A-Z0-9\-]{4,}/.test(s)) {
      s = s
        .replace(/\b(Batch|Expiry\s*Date|E\s*XP|EXP|EXPIRY|EXPIRATION|EXPIRE|MFG|MFD|PROD|LOT|QTY|GTIN|E\.D\.?|ED)\b[\s:\.\-#]*/gi, ' ')
        .replace(/\b(?=[A-Z0-9\-]*\d)[A-Z0-9\-]{4,12}\b/g, ' '); // Batch IDs like 26G04, VT6MG31S1, 2012002, PR4704
    }

    // Strip leading line numbers (e.g. "10 ", "20 ", "1 ", "2 ") and trailing standalone unit/qty tokens
    s = s
      .replace(/^\s*\d{1,3}\s+/, ' ')
      .replace(/\b(VL|PS|EA|BT|TB|CP|TU|BG|IJ|AP|AMP)\b(?=\s*\d*\s*$)/gi, ' ')
      .replace(/\s+\d{1,5}\s*$/g, ' ')
      .replace(/[:\|•—–_\.]{2,}/g, ' ')
      .replace(/[:\|•—–]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    return s;
  }

  function hasMeaningfulDrugName(cleanName) {
    if (!cleanName) return false;
    // Must contain at least one English drug word of 4+ letters (or Arabic 4+ letters not in metadata)
    const words = cleanName.match(/[A-Za-z]{4,}|[\u0600-\u06FF]{4,}/g) || [];
    const ignoreWords = new Set(['batch', 'expiry', 'date', 'line', 'item', 'description', 'family', 'client', 'code', 'quantity', 'total', 'page', 'order', 'sender', 'consignee', 'moh', 'qassim', 'rass', 'nupco', 'unknown', 'amp', 'tbcap', 'solu', 'coldm', 'mmix', 'syrp', 'antbi', 'hospd', 'hospb']);
    const validWords = words.filter(w => !ignoreWords.has(w.toLowerCase()));
    return validWords.length >= 1;
  }

  function normalizeDrugText(str) {
    let s = toEnDigits(String(str || ''))
      .toLowerCase()
      .replace(/amoxic(?:illin)?\s*500\s*mg\s*[\+\/]\s*clav(?:ulanic|ulanate)?(?:\s*acid)?\s*100\s*mg/g, 'amoxicillin clavulanic 600mg')
      .replace(/\bamoxic\b/g, 'amoxicillin')
      .replace(/\bclav\b/g, 'clavulanic')
      .replace(/\b(sodium|sod\.?)\b/g, 'na')
      .replace(/\b(tablets?|tabs?)\b/g, 'tab')
      .replace(/\b(capsules?|caps?)\b/g, 'cap')
      .replace(/\b(ampoules?|amps?)\b/g, 'amp')
      .replace(/\b(injections?|inj\.?)\b/g, 'inj')
      .replace(/\b(syringes?|syr)\b/g, 'syr')
      .replace(/\b(vials?|via)\b/g, 'vial')
      .replace(/\b(powdr|powder)\b/g, 'powder')
      .replace(/\b(gm|grams?)\b/g, 'g')
      .replace(/(\d)\s+(mg|mcg|g|ml|iu|meq|%)\b/g, '$1$2')
      .replace(/[^a-z0-9\u0600-\u06FF\.\/%]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // Enoxaparin clinical equivalence: 20mg = 2000iu, 40mg = 4000iu, 60mg = 6000iu, 80mg = 8000iu
    if (s.includes('enoxaparin')) {
      s = s
        .replace(/\b20mg\b/g, '20mg 2000iu')
        .replace(/\b40mg\b/g, '40mg 4000iu')
        .replace(/\b60mg\b/g, '60mg 6000iu')
        .replace(/\b80mg\b/g, '80mg 8000iu');
    }
    return s;
  }

  function extractStrengthTokens(norm) {
    const matches = norm.match(/\b\d+(?:\.\d+)?(?:mg|mcg|g|ml|iu|meq|%)(?:\/\d*(?:\.\d+)?(?:ml|g))?|\b\d+(?:\.\d+)?\b/g) || [];
    return matches.filter(t => !/^20[2-4]\d$/.test(t) && !/^\d{5,}$/.test(t));
  }

  function extractNumericStrengths(strengthTokens) {
    return strengthTokens.map(t => {
      const m = t.match(/^(\d+(?:\.\d+)?)/);
      return m ? m[1] : t;
    });
  }

  function extractDrugWordTokens(norm) {
    const stop = new Set(['tab', 'cap', 'amp', 'inj', 'syr', 'vial', 'sol', 'solution', 'iv', 'im', 'sc', 'po', 'hcl', 'na', 'sodium', 'sulphate', 'sulfate', 'phosphate', 'succinate', 'acetate', 'maleate', 'gluconate', 'hydrochloride', 'arginine', 'propionate', 'valerate', 'powder', 'for', 'with', 'in', 'of', 'the', 'and', 'mg', 'ml', 'g', 'mcg', 'iu', 'exp', 'mfg', 'lot', 'batch', 'qty', 'date', 'expiry', 'barcode', 'code', 'scored', 'oral', 'liquid', 'modified', 'release', 'chewable', 'pen', 'bottle', 'bt', 'mr']);
    return norm
      .split(' ')
      .filter(w => w.length >= 3 && !/^\d/.test(w) && !stop.has(w));
  }

  function detectDosageForm(norm) {
    if (/\b(tab|cap|chewable|scored|lozenge)\b/.test(norm)) return 'oral_solid';
    if (/\b(syrup|oral liquid|suspension|drops|spray|inhaler|cream|ointment|gel|lotion|bag|swab|container|needle|needles|powder oral|pwdr orl)\b/.test(norm)) return 'other_form';
    if (/\b(inj|vial|amp|iv|im|sc|pen|prefilled|autoinjector|infusion|d5w|normal saline|water for inj|meq\/ml|mg\/\d*\.?\d*ml|g\/\d+ml|iu\/ml|iu pen)\b/.test(norm)) return 'inj';
    return 'unknown';
  }

  function isInjectableRecord(rawName, med) {
    const norm = normalizeDrugText(rawName || '');
    const form = detectDosageForm(norm);
    if (form === 'oral_solid' || form === 'other_form') return false;
    if (form === 'inj') return true;
    if (med) {
      if (med.dept === 'Injection') return true;
      if (med.dept === 'Tablet' || med.dept === 'Nebulizer') return false;
      const mNorm = normalizeDrugText(med.name || '');
      if (detectDosageForm(mNorm) === 'oral_solid' || detectDosageForm(mNorm) === 'other_form') return false;
      // Include all non-tablet/non-oral HA-Hazard and Fridge medications (e.g. Phenytoin 250mg, Enoxaparin, Insulin, Magnesium, etc.)
      if (med.dept === 'HA-Hazard' || med.dept === 'Fridge') return true;
    }
    return false;
  }

  function levenshtein(a, b) {
    if (a === b) return 0;
    const al = a.length, bl = b.length;
    if (!al) return bl;
    if (!bl) return al;
    if (Math.abs(al - bl) > 2) return 3;
    const prev = new Array(bl + 1);
    const curr = new Array(bl + 1);
    for (let j = 0; j <= bl; j++) prev[j] = j;
    for (let i = 1; i <= al; i++) {
      curr[0] = i;
      for (let j = 1; j <= bl; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      for (let j = 0; j <= bl; j++) prev[j] = curr[j];
    }
    return prev[bl];
  }

  function fuzzyWordInLine(word, lineWords, normLine) {
    if (normLine.includes(word)) return true;
    if (word.length >= 6 && normLine.includes(word.slice(0, -1))) return true;
    const maxDist = word.length >= 8 ? 2 : (word.length >= 5 ? 1 : 0);
    if (maxDist === 0) return false;
    for (let i = 0; i < lineWords.length; i++) {
      const lw = lineWords[i];
      if (lw.length < 4) continue;
      if (levenshtein(word, lw) <= maxDist) return true;
    }
    return false;
  }

  function matchPDFRowsToSheet(pdfLines, sheetMeds, deptFilter, gtinMap) {
    const injOnlyMode = (deptFilter === 'INJ_ONLY' || deptFilter === 'Injection');
    const pool = (sheetMeds || []).filter(m => {
      if (!deptFilter || deptFilter === 'ALL') return true;
      if (deptFilter === 'INJ_ONLY') return m.dept === 'Injection' || isInjectableRecord(m.name, m);
      return m.dept === deptFilter;
    });
    const preparedPool = pool.map(m => {
      const norm = normalizeDrugText(m.name);
      return {
        med: m,
        norm,
        words: extractDrugWordTokens(norm),
        strengths: extractStrengthTokens(norm),
        form: detectDosageForm(norm)
      };
    });

    const allPrepared = (sheetMeds || []).map(m => {
      const norm = normalizeDrugText(m.name);
      return {
        med: m,
        norm,
        words: extractDrugWordTokens(norm),
        strengths: extractStrengthTokens(norm),
        form: detectDosageForm(norm)
      };
    });

    const lines = (pdfLines || []).map(l => String(l || '').trim()).filter(Boolean);
    const matched = [];
    const duplicates = [];
    const outside = [];
    const seenMatchedPairs = new Set();
    const seenOutsideKeys = new Set();

    function findBestInPool(normLine, searchPool) {
      const lineStrengths = extractStrengthTokens(normLine);
      const lineNums = extractNumericStrengths(lineStrengths);
      const lineWords = extractDrugWordTokens(normLine);
      const lineForm = detectDosageForm(normLine);
      const compactLine = normLine.replace(/[^a-z0-9\u0600-\u06FF%]/g, '');
      let best = null;
      let bestScore = 0;

      const lineIsInsulin = /\binsulin\b/.test(normLine);
      for (let i = 0; i < searchPool.length; i++) {
        const entry = searchPool[i];
        if (!entry.words.length) continue;

        // 1) Never match an Insulin product to a non-insulin drug (e.g. Protamine Sulfate)
        if (lineIsInsulin && !entry.norm.includes('insulin')) continue;
        // 2) Prevent oral tablets/capsules matching Injection-only sheet entries & vice versa
        if (lineForm === 'oral_solid' && entry.med.dept === 'Injection') continue;
        if (lineForm === 'inj' && entry.med.dept === 'Tablet') continue;
        if (lineForm === 'inj' && entry.form === 'oral_solid') continue;
        if (lineForm === 'oral_solid' && entry.form === 'inj') continue;

        let score = 0;
        const compactEntry = entry.norm.replace(/[^a-z0-9\u0600-\u06FF%]/g, '');
        if (normLine.includes(entry.norm) || (compactEntry.length >= 6 && compactLine.includes(compactEntry))) {
          score = 130 + entry.norm.length;
        } else {
          const primaryWord = entry.words[0];
          const primaryFound = fuzzyWordInLine(primaryWord, lineWords, normLine);
          if (!primaryFound) continue;

          let matchedWords = 0;
          entry.words.forEach(w => {
            if (fuzzyWordInLine(w, lineWords, normLine)) {
              matchedWords++;
            }
          });
          const wordRatio = matchedWords / entry.words.length;
          if (wordRatio < 0.5) continue;

          // Concentration / Strength is the #1 check:
          // Match exact strength (e.g. 250mg, 20%, 1g, 750mg) OR matching numeric concentration (e.g. 250 in 250mg/5ml, or 8 in Dexamethasone 8)
          if (entry.strengths.length > 0 && lineStrengths.length > 0) {
            const entryNums = extractNumericStrengths(entry.strengths);
            const exactStrengths = entry.strengths.filter(st =>
              normLine.includes(st) ||
              lineStrengths.includes(st) ||
              lineStrengths.some(ls => ls.startsWith(st + '/'))
            );
            const numStrengths = entryNums.filter(n => lineNums.includes(n));
            if (exactStrengths.length > 0) {
              score += exactStrengths.length * 45;
            } else if (numStrengths.length > 0) {
              // Ensure we don't confuse units like 20% vs 20mg
              const entryHasPct = entry.strengths.some(st => st.includes('%'));
              const lineHasPct = lineStrengths.some(st => st.includes('%'));
              if (entryHasPct !== lineHasPct) continue;
              score += numStrengths.length * 32;
            } else {
              continue; // Reject conflicting concentration (e.g. 500mg vs 100mg, 5% vs 20%)
            }
          }

          if (lineForm === 'inj' && (entry.med.dept === 'Injection' || entry.med.dept === 'HA-Hazard')) score += 15;
          if (lineForm === 'oral_solid' && entry.med.dept === 'Tablet') score += 15;

          score += Math.round(wordRatio * 60) + matchedWords * 14;
        }

        if (score > bestScore) {
          bestScore = score;
          best = entry.med;
        }
      }
      return { med: best, score: bestScore };
    }

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (line.length < 4 || isHeaderOrFooterLine(line)) continue;

      const parsed = extractAnyExpiry(line);
      if (!parsed.expiry) continue;

      const exp = parsed.expiry;
      let candidateName = cleanNupcoAndMetadataLine(line);
      let combinedSource = line;

      // Multi-line pairing: look above (idx-1, idx-2, idx-3) for the drug Description line!
      if (!hasMeaningfulDrugName(candidateName)) {
        const neighbors = [idx - 1, idx - 2, idx - 3, idx + 1];
        for (const nIdx of neighbors) {
          if (nIdx < 0 || nIdx >= lines.length) continue;
          const nLine = lines[nIdx];
          if (isHeaderOrFooterLine(nLine)) continue;
          const nParsed = extractAnyExpiry(nLine);
          if (nParsed.expiry) continue;
          const cleanedN = cleanNupcoAndMetadataLine(nLine);
          if (hasMeaningfulDrugName(cleanedN)) {
            candidateName = cleanedN;
            combinedSource = `${cleanedN} | ${line}`;
            break;
          }
        }
      }

      // Skip if still no meaningful drug name and no GTIN (e.g. stray header/stamp date)
      if (!hasMeaningfulDrugName(candidateName) && !parsed.gtin) continue;

      let best = null;
      let bestScore = 0;
      if (parsed.gtin && gtinMap && gtinMap[parsed.gtin]) {
        const mapped = gtinMap[parsed.gtin];
        const found = pool.find(m => m.dept === mapped.dept && m.name.toLowerCase() === mapped.name.toLowerCase());
        if (found) {
          best = found;
          bestScore = 200;
        }
      }

      const normLine = normalizeDrugText(candidateName);
      if (!best && normLine.length >= 3) {
        const res = findBestInPool(normLine, preparedPool);
        best = res.med;
        bestScore = res.score;
      }

      if (best && bestScore >= 65) {
        const pairKey = `${best.id}::${exp.dateStr}`;
        if (seenMatchedPairs.has(pairKey)) continue;
        seenMatchedPairs.add(pairKey);

        const alreadyInSheet = (best.dates || []).some(d => d.dateStr === exp.dateStr);
        if (alreadyInSheet) {
          duplicates.push({ med: best, expiry: exp, sourceLine: combinedSource, sourceLabel: parsed.sourceLabel });
        } else {
          matched.push({ med: best, expiry: exp, sourceLine: combinedSource, sourceLabel: parsed.sourceLabel, selected: false });
        }
        continue;
      }

      // If user selected Injections Only or Injection dept, hide tablets/capsules/creams/bags/swabs from outside list too!
      if (injOnlyMode && !isInjectableRecord(candidateName + ' ' + combinedSource, null)) {
        continue;
      }

      const displayName = hasMeaningfulDrugName(candidateName)
        ? candidateName
        : `باركود ${parsed.gtin}`;

      const outKey = `${displayName.toLowerCase()}::${exp.dateStr}`;
      if (seenOutsideKeys.has(outKey)) continue;
      seenOutsideKeys.add(outKey);

      let suggestedMed = null;
      if (normLine.length >= 3) {
        const soft = findBestInPool(normLine, allPrepared);
        if (soft.med && soft.score >= 45) suggestedMed = soft.med;
      }

      // Auto-guess department for new drug based on dosage form
      const form = detectDosageForm(normLine);
      let defaultDept = (deptFilter && deptFilter !== 'ALL' && deptFilter !== 'INJ_ONLY') ? deptFilter : 'Injection';
      if (deptFilter === 'ALL' || !deptFilter) {
        if (form === 'oral_solid') defaultDept = 'Tablet';
        else if (normLine.includes('insulin')) defaultDept = 'Fridge';
        else if (form === 'inj') defaultDept = 'Injection';
        else defaultDept = 'Other';
      }

      outside.push({
        extractedName: displayName,
        sourceLine: combinedSource,
        expiry: exp,
        sourceLabel: parsed.sourceLabel,
        gtin: parsed.gtin || null,
        suggestedMed,
        selected: false,
        action: suggestedMed ? 'map' : 'add',
        targetMedId: suggestedMed ? suggestedMed.id : '',
        targetDept: defaultDept
      });
    }

    return {
      matched,
      duplicates,
      outside,
      ignoredOutside: outside.length
    };
  }

  global.ExpiryParser = {
    toEnDigits,
    parseGS1Barcode,
    parseGS1Expiry,
    parseOCRExpiry,
    extractAnyExpiry,
    parseManualDate,
    autoFormatDateInput,
    matchPDFRowsToSheet
  };
})(typeof window !== 'undefined' ? window : globalThis);
