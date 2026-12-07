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
   * Parses GS1 DataMatrix / GS1-128 / Rasad (SFDA) barcodes in any AI order.
   */
  function parseGS1Expiry(raw) {
    if (!raw) return null;
    let s = toEnDigits(String(raw)).trim();

    // Strip AIM symbology identifiers like ]d2, ]C1, ]Q3, ]e0
    s = s.replace(/^\][A-Za-z][0-9]/, '');

    // Normalize <GS> or ASCII 29 / FNC1 representations to \x1d
    s = s.replace(/<GS>|\[GS\]|\\u001d/gi, '\x1d');

    // Case 1: Parenthesized human-readable GS1 e.g. (01)...(17)270630(10)...
    const parenMatch = s.match(/\(17\)(\d{6})/);
    if (parenMatch) {
      const yymmdd = parenMatch[1];
      const res = buildResult(
        parseInt(yymmdd.slice(0, 2), 10),
        parseInt(yymmdd.slice(2, 4), 10),
        parseInt(yymmdd.slice(4, 6), 10),
        'GS1'
      );
      if (res) return res;
    }

    // Case 2: Standard binary/raw GS1 AI walker
    // Fixed-length AI table (most common pharma AIs)
    const fixedAIs = {
      '00': 18, '01': 14, '02': 14,
      '11': 6,  '12': 6,  '13': 6, '15': 6, '16': 6, '17': 6,
      '20': 2
    };
    const varAIs = ['10', '21', '22', '30', '37', '240', '241', '250', '710', '711', '712', '713', '714'];

    let i = 0;
    let guard = 0;
    while (i < s.length && guard < 40) {
      guard++;
      if (s[i] === '\x1d') { i++; continue; }

      const ai2 = s.slice(i, i + 2);
      const ai3 = s.slice(i, i + 3);

      if (fixedAIs[ai2] !== undefined) {
        const len = fixedAIs[ai2];
        const val = s.slice(i + 2, i + 2 + len);
        if (ai2 === '17' && /^\d{6}$/.test(val)) {
          const res = buildResult(
            parseInt(val.slice(0, 2), 10),
            parseInt(val.slice(2, 4), 10),
            parseInt(val.slice(4, 6), 10),
            'GS1'
          );
          if (res) return res;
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
        // Fallback when GS separator was stripped by a scanner between variable AI and AI 17:
        const rest = s.slice(i + 2);
        const embedded = rest.match(/17(\d{2})(0[1-9]|1[0-2])(00|0[1-9]|[12]\d|3[01])(?=10|21|$)/);
        if (embedded) {
          const res = buildResult(
            parseInt(embedded[1], 10),
            parseInt(embedded[2], 10),
            parseInt(embedded[3], 10),
            'GS1'
          );
          if (res) return res;
        }
        break;
      }

      // Unknown AI: advance past next GS if present
      const nextGs = s.indexOf('\x1d', i + 1);
      if (nextGs !== -1) {
        i = nextGs + 1;
      } else {
        break;
      }
    }

    // Case 3: Fallback scan after \x1d or GTIN
    const fb = s.match(/(?:^|\x1d|01\d{14})17(\d{2})(0[1-9]|1[0-2])(00|0[1-9]|[12]\d|3[01])/);
    if (fb) {
      const res = buildResult(
        parseInt(fb[1], 10),
        parseInt(fb[2], 10),
        parseInt(fb[3], 10),
        'GS1'
      );
      if (res) return res;
    }

    return null;
  }

  /**
   * Parses printed expiry dates from OCR text (distinguishing EXP from MFG, always preferring latest/expiry date).
   */
  function parseOCRExpiry(rawText) {
    if (!rawText) return null;
    const text = toEnDigits(String(rawText)).replace(/\r/g, '\n');

    const monthMap = {
      JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
      JUL: 7, AUG: 8, SEP: 9, SEPT: 9, OCT: 10, NOV: 11, DEC: 12
    };

    const candidates = [];
    const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

    const EXP_RE = /(?:^|[^A-Z])(EXP|EXPIRY|EXPIRATION|EXPIRE|EX\.?|E\.D\.?|USE\s*BY|VALID|BB|BBE|END)\b|انتهاء|صلاحية|ينتهي|تاريخ الانتهاء/i;
    const MFG_RE = /(?:^|[^A-Z])(MFG|MFD|M\.F\.G|M\.D\.?|PROD|PRODUCTION|FAB|MANUF|DOM|PD)\b|إنتاج|انتاج|تصنيع|تاريخ الإنتاج/i;

    function scoreLocalContext(line, matchIndex, prevLine) {
      // Look closely at the 24 characters immediately preceding the date on the same line
      const before = line.slice(Math.max(0, matchIndex - 24), matchIndex);
      const hasExpBefore = EXP_RE.test(before);
      const hasMfgBefore = MFG_RE.test(before);

      if (hasExpBefore && !hasMfgBefore) return 100;
      if (hasMfgBefore && !hasExpBefore) return -100;

      // If both appear before (e.g. "MFG 01/2024 EXP 01/2027"), check which keyword is CLOSER to the date
      if (hasExpBefore && hasMfgBefore) {
        const lastExp = before.search(/EXP|USE\s*BY|VALID|BB|انتهاء|صلاحية/i);
        const lastMfg = before.search(/MFG|MFD|PROD|FAB|MANUF|إنتاج|انتاج/i);
        return lastExp > lastMfg ? 100 : -100;
      }

      // If nothing right before on the same line, check the previous line ONLY if it's a pure label line (no dates on prevLine)
      if (prevLine && !/\d{2}[\/\-\.\s]\d{2,4}/.test(prevLine)) {
        if (EXP_RE.test(prevLine) && !MFG_RE.test(prevLine)) return 80;
        if (MFG_RE.test(prevLine) && !EXP_RE.test(prevLine)) return -80;
      }
      return 0;
    }

    function addCandidate(res, localScore) {
      if (!res) return;
      // Strong future/recent preference: manufacturing dates are in the past (>180 days ago)
      let score = localScore;
      if (res.daysLeft >= -90) {
        score += 40;
      } else if (res.daysLeft < -180) {
        score -= 40;
      }
      // Deduplicate by ISO date, keeping the highest score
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

      // Pattern A: DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
      const reDMY = /(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(20\d{2}|\d{2})(?!\d)/g;
      while ((m = reDMY.exec(line)) !== null) {
        const d = parseInt(m[1], 10), mo = parseInt(m[2], 10), y = parseInt(m[3], 10);
        addCandidate(buildResult(y, mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Pattern B: YYYY-MM-DD or YYYY/MM/DD
      const reYMD = /(20\d{2})\s*[\/\-\.]\s*(\d{1,2})\s*[\/\-\.]\s*(\d{1,2})(?!\d)/g;
      while ((m = reYMD.exec(line)) !== null) {
        const y = parseInt(m[1], 10), mo = parseInt(m[2], 10), d = parseInt(m[3], 10);
        addCandidate(buildResult(y, mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Pattern C: DD MMM YYYY or MMM YYYY or MMM-YY
      const reTextMon = /(?:(\d{1,2})\s*[\-\/\.\s]\s*)?\b(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*\s*[\-\/\.\s]?\s*(20\d{2}|\d{2})\b/gi;
      while ((m = reTextMon.exec(line)) !== null) {
        const d = m[1] ? parseInt(m[1], 10) : 0;
        const mo = monthMap[m[2].toUpperCase().slice(0, 4)] || monthMap[m[2].toUpperCase().slice(0, 3)];
        const y = parseInt(m[3], 10);
        addCandidate(buildResult(y, mo, d, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Pattern D: MM/YYYY or MM-YYYY or MM.YYYY or MM/YY (and space-separated MM 20YY)
      const reMY = /(?<![\/\-\.\d])(0?[1-9]|1[0-2])\s*(?:[\/\-\.]|\s+)\s*(20\d{2})(?![\/\-\.\d])/g;
      while ((m = reMY.exec(line)) !== null) {
        const mo = parseInt(m[1], 10), y = parseInt(m[2], 10);
        addCandidate(buildResult(y, mo, 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }
      const reMYShort = /(?<![\/\-\.\d])(0?[1-9]|1[0-2])\s*[\/\-\.]\s*(\d{2})(?![\/\-\.\d])/g;
      while ((m = reMYShort.exec(line)) !== null) {
        const mo = parseInt(m[1], 10), y = parseInt(m[2], 10);
        addCandidate(buildResult(y, mo, 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }

      // Pattern E: YYYY/MM or YYYY-MM
      const reYM = /(?<![\/\-\.\d])(20\d{2})\s*[\/\-\.]\s*(0?[1-9]|1[0-2])(?![\/\-\.\d])/g;
      while ((m = reYM.exec(line)) !== null) {
        const y = parseInt(m[1], 10), mo = parseInt(m[2], 10);
        addCandidate(buildResult(y, mo, 0, 'OCR'), scoreLocalContext(line, m.index, prevLine));
      }
    });

    if (!candidates.length) return null;

    // Sort by: highest score first, then ALWAYS the LATEST date (expiry is always after manufacturing)
    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.res.iso.localeCompare(a.res.iso);
    });

    return candidates[0].res;
  }

  /**
   * Fast manual date parser (DD/MM/YYYY, MM/YYYY, DDMMYYYY, MMYYYY, supports / or - and Arabic digits).
   */
  function parseManualDate(input) {
    const clean = toEnDigits(String(input || '')).trim();
    if (!clean) return null;

    // 1. DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY
    let m = clean.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
    if (m) {
      return buildResult(parseInt(m[3], 10), parseInt(m[2], 10), parseInt(m[1], 10), 'manual');
    }

    // 2. MM/YYYY or MM-YYYY or MM/YY -> auto last day of month
    m = clean.match(/^(\d{1,2})[\/\-\.](\d{2,4})$/);
    if (m) {
      const mo = parseInt(m[1], 10);
      const yr = parseInt(m[2], 10);
      const res = buildResult(yr, mo, 0, 'manual_my');
      if (res) res.autoEndOfMonth = true;
      return res;
    }

    // 3. Digits-only shortcuts: 8 digits DDMMYYYY, 6 digits MMYYYY
    const digits = clean.replace(/\D/g, '');
    if (digits.length === 8) {
      return buildResult(
        parseInt(digits.slice(4, 8), 10),
        parseInt(digits.slice(2, 4), 10),
        parseInt(digits.slice(0, 2), 10),
        'manual'
      );
    }
    if (digits.length === 6) {
      const mo = parseInt(digits.slice(0, 2), 10);
      const yr = parseInt(digits.slice(2, 6), 10);
      const res = buildResult(yr, mo, 0, 'manual_my');
      if (res) res.autoEndOfMonth = true;
      return res;
    }

    return null;
  }

  /**
   * Auto-formats typing into DD/MM/YYYY or MM/YYYY smoothly.
   */
  function autoFormatDateInput(value, prevValue) {
    const en = toEnDigits(value).replace(/[^\d\/\-]/g, '');
    // Allow user to backspace freely
    if (prevValue && en.length < prevValue.length) return en;
    // If user typed their own separator, respect it
    if (en.includes('/') || en.includes('-')) return en.slice(0, 10);

    const d = en.replace(/\D/g, '').slice(0, 8);
    if (d.length <= 2) return d;
    if (d.length <= 4) {
      // Could be MMYYYY (e.g. 0620 -> 06/20) or DDMM (e.g. 3006 -> 30/06)
      return d.slice(0, 2) + '/' + d.slice(2);
    }
    if (d.length === 6 && (d.slice(2, 4) === '20')) {
      // MMYYYY e.g. 062027 -> 06/2027
      return d.slice(0, 2) + '/' + d.slice(2, 6);
    }
    return d.slice(0, 2) + '/' + d.slice(2, 4) + '/' + d.slice(4);
  }

  global.ExpiryParser = {
    toEnDigits,
    parseGS1Expiry,
    parseOCRExpiry,
    parseManualDate,
    autoFormatDateInput
  };
})(typeof window !== 'undefined' ? window : globalThis);
