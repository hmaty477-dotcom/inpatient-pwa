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

    // Strip AIM symbology identifiers like ]d2, ]C1, ]Q3, ]e0
    s = s.replace(/^\][A-Za-z][0-9]/, '');
    s = s.replace(/<GS>|\[GS\]|\\u001d/gi, '\x1d');

    let gtin = null;
    let expiry = null;

    // Plain EAN-13 / GTIN-14 / UPC-A / EAN-8
    if (/^\d{8}$|^\d{12,14}$/.test(s)) {
      gtin = s.padStart(14, '0');
      return { gtin, expiry: null, raw: original };
    }

    // Parenthesized GS1 anywhere in text: (01) 06281086001234 (17) 270630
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

    // Embedded unparenthesized GS1 anywhere in a PDF line: 01 + 14 digits + 17 + YYMMDD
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

    // Standard raw GS1 AI walker (when string starts with GS1 data)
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

  /**
   * Parses written expiry dates in ANY common format:
   * - Arabic labels (تاريخ الانتهاء، تاريخ الصلاحية، انتهاء، صلاحية، ينتهي، صالح حتى)
   * - English labels (EXP, EXPIRY, ED, USE BY, VALID, BB, BBE)
   * - Numeric formats (DD/MM/YYYY, YYYY-MM-DD, MM/YYYY, MM/YY, YYYY/MM, DD.MM.YY)
   * - English & Arabic month names (JAN 2027, 15-MAR-2028, يونيو 2027)
   * - Also detects embedded GS1 barcode dates ((17)YYMMDD / 01...17YYMMDD)
   */
  function parseOCRExpiry(rawText) {
    if (!rawText) return null;
    const text = toEnDigits(String(rawText)).replace(/\r/g, '\n');

    // First check embedded GS1 barcode date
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

    const EXP_RE = /(?:^|[^A-Z])(EXP|EXPIRY|EXPIRATION|EXPIRE|EX\.?|E\.D\.?|ED|USE\s*BY|VALID|BB|BBE|END)\b|انتهاء|إنتهاء|صلاحية|صلاحيه|ينتهي|تاريخ\s*الانتهاء|تاريخ\s*الإنتهاء|تاريخ\s*الصلاحية|تاريخ\s*الصلاحيه|صالح\s*حتى|نهاية\s*الصلاحية/i;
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

      // RTL Arabic label can appear immediately AFTER the date in PDF extracted text!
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

      // DD/MM/YYYY or DD-MM-YYYY or DD.MM.YY
      const reDMY = /(?<!\d)(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(20\d{2}|\d{2})(?!\d)/g;
      while ((m = reDMY.exec(line)) !== null) {
        const p1 = parseInt(m[1], 10);
        const p2 = parseInt(m[2], 10);
        const yr = parseInt(m[3], 10);
        // Handle MM/DD/YYYY gracefully if middle > 12 and first <= 12
        const res = (p2 > 12 && p1 <= 12)
          ? buildResult(yr, p1, p2, 'OCR')
          : buildResult(yr, p2, p1, 'OCR');
        addCandidate(res, scoreLocalContext(line, m.index, prevLine));
      }

      // YYYY-MM-DD or YYYY/MM/DD
      const reYMD = /(?<!\d)(20\d{2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})(?!\d)/g;
      while ((m = reYMD.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // English text month: 15 MAR 2027, MAR 2027, MAR-27
      const reTextMon = /(?:(\d{1,2})\s*[\-\/\.\s]\s*)?\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*\s*[\-\/\.\s]?\s*(20\d{2}|\d{2})\b/gi;
      while ((m = reTextMon.exec(line)) !== null) {
        const d = m[1] ? parseInt(m[1], 10) : 0;
        const mo = monthMap[m[2].toUpperCase().slice(0, 4)] || monthMap[m[2].toUpperCase().slice(0, 3)];
        addCandidate(buildResult(parseInt(m[3], 10), mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Year then English month: 2027 MAR or 2027-MAR-15
      const reYearMon = /\b(20\d{2})\s*[\-\/\.\s]\s*(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*(?:\s*[\-\/\.\s]\s*(\d{1,2}))?\b/gi;
      while ((m = reYearMon.exec(line)) !== null) {
        const mo = monthMap[m[2].toUpperCase().slice(0, 4)] || monthMap[m[2].toUpperCase().slice(0, 3)];
        const d = m[3] ? parseInt(m[3], 10) : 0;
        addCandidate(buildResult(parseInt(m[1], 10), mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Arabic text month: 15 يونيو 2027 أو يونيو 2027
      const reArMon = /(?:(\d{1,2})\s*[\-\/\.\s]\s*)?(يناير|فبراير|مارس|أبريل|ابريل|مايو|يونيو|يوليو|أغسطس|اغسطس|سبتمبر|أكتوبر|اكتوبر|نوفمبر|ديسمبر)\s*[\-\/\.\s]?\s*(20\d{2}|\d{2})/g;
      while ((m = reArMon.exec(line)) !== null) {
        const d = m[1] ? parseInt(m[1], 10) : 0;
        const mo = monthMap[m[2]];
        addCandidate(buildResult(parseInt(m[3], 10), mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // MM/YYYY or MM-YYYY or MM YYYY
      const reMY = /(?<![\/\-\.\d])(0?[1-9]|1[0-2])\s*(?:[\/\-\.]|\s+)\s*(20\d{2})(?![\/\-\.\d])/g;
      while ((m = reMY.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[2], 10), parseInt(m[1], 10), 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // MM/YY or MM-YY
      const reMYShort = /(?<![\/\-\.\d])(0?[1-9]|1[0-2])\s*[\/\-\.]\s*(\d{2})(?![\/\-\.\d])/g;
      while ((m = reMYShort.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[2], 10), parseInt(m[1], 10), 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // YYYY/MM or YYYY-MM
      const reYM = /(?<![\/\-\.\d])(20\d{2})\s*[\/\-\.]\s*(0?[1-9]|1[0-2])(?![\/\-\.\d])/g;
      while ((m = reYM.exec(line)) !== null) {
        addCandidate(buildResult(parseInt(m[1], 10), parseInt(m[2], 10), 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Compact YYMMDD right after EXP / تاريخ الانتهاء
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

  /**
   * Unified helper: extracts BOTH GTIN (if barcode) and Expiry (GS1 barcode OR written EXP/تاريخ الانتهاء).
   */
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

  // ===== PDF SUPPLY ORDER MATCHER (STRICT MATCH + REVIEWABLE OUTSIDE LIST + MULTI-LINE & GS1 SUPPORT) =====
  function normalizeDrugText(str) {
    return toEnDigits(String(str || ''))
      .toLowerCase()
      .replace(/\b(tablets?|tabs?)\b/g, 'tab')
      .replace(/\b(capsules?|caps?)\b/g, 'cap')
      .replace(/\b(ampoules?|amps?)\b/g, 'amp')
      .replace(/\b(injections?|inj)\b/g, 'inj')
      .replace(/\b(syringes?|syr)\b/g, 'syr')
      .replace(/\b(vials?)\b/g, 'vial')
      .replace(/\b(gm|grams?)\b/g, 'g')
      .replace(/(\d)\s+(mg|mcg|g|ml|iu|%)\b/g, '$1$2')
      .replace(/[^a-z0-9\u0600-\u06FF\.\/%]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function stripDatesAndBarcodes(line) {
    return toEnDigits(String(line || ''))
      .replace(/\(01\)\s*\d{14}/g, ' ')
      .replace(/\(17\)\s*\d{6}/g, ' ')
      .replace(/\(10\)\s*[A-Za-z0-9\-]+/g, ' ')
      .replace(/\(21\)\s*[A-Za-z0-9\-]+/g, ' ')
      .replace(/(?:^|\s)01\d{14}(?:17\d{6})?[A-Za-z0-9]*/g, ' ')
      .replace(/\b\d{12,18}\b/g, ' ')
      .replace(/\b\d{1,2}\s*[\/\-\.]\s*\d{1,2}\s*[\/\-\.]\s*(?:20\d{2}|\d{2})\b/g, ' ')
      .replace(/\b20\d{2}\s*[\/\-\.]\s*\d{1,2}\s*[\/\-\.]\s*\d{1,2}\b/g, ' ')
      .replace(/\b(?:0?[1-9]|1[0-2])\s*[\/\-\.]\s*(?:20\d{2}|\d{2})\b/g, ' ')
      .replace(/\b20\d{2}\s*[\/\-\.]\s*(?:0?[1-9]|1[0-2])\b/g, ' ')
      .replace(/(?:^|\s)(?:EXP|EXPIRY|EXPIRATION|EXPIRE|MFG|MFD|PROD|LOT|BATCH|QTY|GTIN|S\/N|SN|E\.D\.?|ED)\s*[:#\-]?/gi, ' ')
      .replace(/تاريخ\s*الانتهاء|تاريخ\s*الإنتهاء|تاريخ\s*الصلاحية|تاريخ\s*الصلاحيه|تاريخ\s*الإنتاج|تاريخ\s*الانتاج|صالح\s*حتى|انتهاء|إنتهاء|صلاحية|صلاحيه|باركود/g, ' ')
      .replace(/[:\|•—–]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function hasMeaningfulDrugName(cleanName) {
    if (!cleanName) return false;
    const letters = cleanName.replace(/[^A-Za-z\u0600-\u06FF]/g, '');
    return letters.length >= 3;
  }

  function extractStrengthTokens(norm) {
    const matches = norm.match(/\b\d+(?:\.\d+)?(?:mg|mcg|g|ml|iu|%)(?:\/\d*(?:\.\d+)?(?:ml|g))?|\b\d+(?:\.\d+)?\b/g) || [];
    return matches.filter(t => !/^20[2-4]\d$/.test(t) && !/^\d{5,}$/.test(t));
  }

  function extractDrugWordTokens(norm) {
    const stop = new Set(['tab', 'cap', 'amp', 'inj', 'syr', 'vial', 'sol', 'solution', 'iv', 'im', 'sc', 'po', 'hcl', 'sodium', 'sulphate', 'sulfate', 'pre', 'filled', 'for', 'with', 'in', 'of', 'the', 'and', 'mg', 'ml', 'g', 'mcg', 'exp', 'mfg', 'lot', 'batch', 'qty', 'date', 'expiry', 'barcode', 'code']);
    return norm
      .split(' ')
      .filter(w => w.length >= 3 && !/^\d/.test(w) && !stop.has(w));
  }

  /**
   * Matches PDF text lines against existing medications in the Google Sheet.
   * - Supports GS1 barcodes AND written dates (EXP / تاريخ الانتهاء / any format)
   * - Pairs multi-line records (e.g. drug name on line i-1, barcode/EXP on line i)
   * - Returns BOTH `matched` (strict sheet matches, checked by default) AND `outside`
   *   (unmatched items with extracted name, date, and optional closest sheet suggestion,
   *    unchecked by default so the user can review and approve adding or linking them).
   */
  function matchPDFRowsToSheet(pdfLines, sheetMeds, deptFilter, gtinMap) {
    const pool = (sheetMeds || []).filter(m => !deptFilter || deptFilter === 'ALL' || m.dept === deptFilter);
    const preparedPool = pool.map(m => {
      const norm = normalizeDrugText(m.name);
      return {
        med: m,
        norm,
        words: extractDrugWordTokens(norm),
        strengths: extractStrengthTokens(norm)
      };
    });

    const allPrepared = (sheetMeds || []).map(m => {
      const norm = normalizeDrugText(m.name);
      return {
        med: m,
        norm,
        words: extractDrugWordTokens(norm),
        strengths: extractStrengthTokens(norm)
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
      let best = null;
      let bestScore = 0;

      for (let i = 0; i < searchPool.length; i++) {
        const entry = searchPool[i];
        if (!entry.words.length) continue;

        let score = 0;
        if (normLine.includes(entry.norm)) {
          score = 120 + entry.norm.length;
        } else {
          const primaryWord = entry.words[0];
          const primaryFound = normLine.includes(primaryWord) ||
            (primaryWord.length >= 6 && normLine.includes(primaryWord.slice(0, -1)));
          if (!primaryFound) continue;

          let matchedWords = 0;
          entry.words.forEach(w => {
            if (normLine.includes(w) || (w.length >= 6 && normLine.includes(w.slice(0, -1)))) {
              matchedWords++;
            }
          });
          const wordRatio = matchedWords / entry.words.length;
          if (wordRatio < 0.55) continue;

          if (entry.strengths.length > 0 && lineStrengths.length > 0) {
            const matchedStrengths = entry.strengths.filter(st =>
              normLine.includes(st) || lineStrengths.includes(st)
            );
            if (matchedStrengths.length === 0) {
              continue; // Reject conflicting strength (e.g. 500mg vs 100mg)
            }
            score += matchedStrengths.length * 35;
          }

          score += Math.round(wordRatio * 60) + matchedWords * 10;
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
      if (line.length < 4) continue;

      const parsed = extractAnyExpiry(line);
      if (!parsed.expiry) continue;

      const exp = parsed.expiry;
      let candidateName = stripDatesAndBarcodes(line);
      let combinedSource = line;

      // Multi-line PDF pairing: if the date/barcode line has no drug name on it,
      // check the line right above (idx - 1), then two lines above (idx - 2), then right below (idx + 1)
      if (!hasMeaningfulDrugName(candidateName)) {
        const neighbors = [idx - 1, idx - 2, idx + 1];
        for (const nIdx of neighbors) {
          if (nIdx < 0 || nIdx >= lines.length) continue;
          const nLine = lines[nIdx];
          // Don't steal a line that itself has its own different expiry date
          const nParsed = extractAnyExpiry(nLine);
          if (nParsed.expiry) continue;
          const cleanedN = stripDatesAndBarcodes(nLine);
          if (hasMeaningfulDrugName(cleanedN)) {
            candidateName = cleanedN;
            combinedSource = `${cleanedN} | ${line}`;
            break;
          }
        }
      }

      // 1. Check GTIN map first if barcode GTIN was present on this line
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

      // 2. Name matching against filtered pool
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
          matched.push({ med: best, expiry: exp, sourceLine: combinedSource, sourceLabel: parsed.sourceLabel, selected: true });
        }
        continue;
      }

      // 3. Outside Sheet / Unmatched -> keep it for user review & approval!
      const displayName = hasMeaningfulDrugName(candidateName)
        ? candidateName
        : (parsed.gtin ? `باركود ${parsed.gtin}` : `سطر #${idx + 1}: ${line.slice(0, 45)}`);

      const outKey = `${displayName.toLowerCase()}::${exp.dateStr}`;
      if (seenOutsideKeys.has(outKey)) continue;
      seenOutsideKeys.add(outKey);

      // Find closest soft suggestion from all meds (to make linking 1 tap if it's a slight spelling difference)
      let suggestedMed = null;
      if (normLine.length >= 3) {
        const soft = findBestInPool(normLine, allPrepared);
        if (soft.med && soft.score >= 40) suggestedMed = soft.med;
      }

      outside.push({
        extractedName: displayName,
        sourceLine: combinedSource,
        expiry: exp,
        sourceLabel: parsed.sourceLabel,
        gtin: parsed.gtin || null,
        suggestedMed,
        selected: false, // Unchecked by default — user explicitly approves!
        action: suggestedMed ? 'map' : 'add',
        targetMedId: suggestedMed ? suggestedMed.id : '',
        targetDept: (deptFilter && deptFilter !== 'ALL') ? deptFilter : 'Injection'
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
