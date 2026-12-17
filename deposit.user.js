// ==UserScript==
// @name         카페24 입금내역 → 상호명 자동조회
// @namespace    egaline.cafe24.deposit.finder
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/deposit.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/deposit.user.js
// @description  입금내역 이미지를 붙여넣거나 올리면 이름·금액을 자동 추출해 카페24 전체주문조회(총실결제금액)로 검색 후 '이름 - 상호명' 결과만 출력합니다.
// @match        https://*.cafe24.com/admin/php/shop*/s_new/order_list.php*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @connect      generativelanguage.googleapis.com
// @noframes
// @run-at       document-end
// ==/UserScript==

(() => {
  'use strict';
  if (window.top !== window.self || document.getElementById('c24-dep-panel')) return;

  const APP_VERSION = '1.0.1';
  const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
  const STORAGE_KEY = 'c24_deposit_finder_settings_v1';

  const DEFAULT_SETTINGS = {
    geminiApiKey: '',
    geminiModel: DEFAULT_MODEL,
    searchDays: 15,
    paymentFilter: 'all', // 'all' | 'paid'
    minimized: false,
    panelTop: 64,
    panelRight: 20,
  };

  const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const compact = (v) => clean(v).replace(/\s/g, '');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function loadSettings() {
    const saved = GM_getValue(STORAGE_KEY, {}) || {};
    return Object.assign({}, DEFAULT_SETTINGS, saved);
  }

  function saveSettings(patch) {
    const next = Object.assign({}, loadSettings(), patch);
    GM_setValue(STORAGE_KEY, next);
    return next;
  }

  function gmRequest(options) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest(
        Object.assign({}, options, {
          onload: (res) => resolve(res),
          onerror: (err) => reject(new Error(err?.error || '네트워크 요청 실패')),
          ontimeout: () => reject(new Error('요청 시간 초과')),
        })
      );
    });
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
        resolve({ dataUrl, base64, mimeType: file.type || 'image/png' });
      };
      reader.onerror = () => reject(new Error('이미지 읽기 실패'));
      reader.readAsDataURL(file);
    });
  }

  function formatDateYMD(dateObj) {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function computeDateRange(depositDateStr, searchDays) {
    const today = new Date();
    const days = Math.max(1, Number(searchDays) || 15);
    let end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    let start = new Date(end.getTime() - days * 86400000);

    if (/^\d{4}-\d{2}-\d{2}$/.test(String(depositDateStr || ''))) {
      const [y, m, d] = depositDateStr.split('-').map(Number);
      const dep = new Date(y, m - 1, d);
      if (!Number.isNaN(dep.getTime())) {
        // 입금일 기준 +2일(오늘 초과 방지) ~ 입금일 - searchDays
        const plus2 = new Date(dep.getTime() + 2 * 86400000);
        end = plus2 < end ? plus2 : end;
        start = new Date(dep.getTime() - days * 86400000);
      }
    }
    return { startDate: formatDateYMD(start), endDate: formatDateYMD(end) };
  }

  // ============================================================================
  // 1. Gemini Vision OCR (입금내역 표에서 입금처 이름 + 금액 + 입금일자 추출)
  // ============================================================================
  const GeminiOCR = {
    buildPrompt() {
      return [
        '당신은 은행 입금내역 / 이카운트 계좌 입출금 표 OCR 전문가입니다.',
        '이미지 표에서 각 입금 행의 "입금처(출금처) 이름", "금액(숫자만)", "입금일자(YYYY-MM-DD, 보이면)"를 위에서 아래 순서대로 추출해 JSON으로 응답하세요.',
        '',
        '중요 규칙:',
        '1. 맨 아래 합계/총계 행(입금처 이름이 비어 있거나 굵은 합계 금액 행)은 절대 포함하지 마세요.',
        '2. "구분" 열이 있는 경우 "입금" 행만 포함하고, "출금" 행은 제외하세요.',
        '3. amount는 쉼표와 원 기호를 제거한 순수 정수 숫자(예: 108000, 21975)로 출력하세요.',
        '4. name은 이미지의 입금처(출금처) 텍스트를 정확히 그대로 적으세요.',
        '5. 날짜가 보이지 않으면 date는 빈 문자열("")로 두세요.',
        '',
        'JSON 스키마:',
        '{',
        '  "rows": [',
        '    { "name": "박유경", "amount": 21975, "date": "2026-12-10" },',
        '    { "name": "이채연", "amount": 108000, "date": "2026-12-10" }',
        '  ]',
        '}',
      ].join('\n');
    },

    async discoverModels(apiKey) {
      try {
        const res = await gmRequest({
          method: 'GET',
          url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
          timeout: 15000,
        });
        if (res.status < 200 || res.status >= 300) return [];
        const data = JSON.parse(res.responseText || '{}');
        return (data.models || [])
          .filter(
            (m) =>
              Array.isArray(m.supportedGenerationMethods) &&
              m.supportedGenerationMethods.includes('generateContent') &&
              /gemini/i.test(m.name || '') &&
              !/embedding|imagen|veo|tts|audio-only/i.test(m.name || '')
          )
          .map((m) => String(m.name).replace(/^models\//, ''))
          .sort((a, b) => {
            const sc = (n) =>
              (n.includes('3.5-flash-lite') ? 100 : 0) +
              (n.includes('3.5-flash') ? 90 : 0) +
              (n.includes('flash-lite') ? 50 : 0) +
              (n.includes('flash') ? 30 : 0) -
              (n.includes('exp') ? 10 : 0);
            return sc(b) - sc(a);
          });
      } catch (_e) {
        return [];
      }
    },

    isModelUnavailable(err) {
      const msg = String(err?.message || '').toLowerCase();
      return (
        err?.status === 404 ||
        /no longer available|not found|not supported|deprecated|invalid model|please update your code/.test(msg)
      );
    },

    async callGenerate(apiKey, model, parts, expectJson = true) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const payload = {
        contents: [{ role: 'user', parts }],
        generationConfig: expectJson ? { temperature: 0.1, responseMimeType: 'application/json' } : { temperature: 0.1 },
      };
      const res = await gmRequest({
        method: 'POST',
        url,
        timeout: 45000,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
      });
      let json = {};
      try {
        json = JSON.parse(res.responseText || '{}');
      } catch (_e) {
        throw new Error(`Gemini 응답 파싱 실패 (HTTP ${res.status})`);
      }
      if (res.status < 200 || res.status >= 300) {
        const err = new Error(json?.error?.message || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const text =
        json?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';
      if (!text) throw new Error('Gemini 응답이 비어 있습니다.');
      if (!expectJson) return text;
      const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      return JSON.parse(cleaned);
    },

    async extractDepositRows({ base64, mimeType, apiKey, model }) {
      if (!apiKey) throw new Error('설정(⚙)에서 Gemini API 키를 먼저 입력해 주세요.');
      const parts = [
        { text: this.buildPrompt() },
        { inline_data: { mime_type: mimeType || 'image/png', data: base64 } },
      ];
      const tried = new Set();
      const queue = [model || DEFAULT_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];
      let discovered = false;
      let lastErr;

      while (queue.length) {
        const m = queue.shift();
        if (!m || tried.has(m)) continue;
        tried.add(m);
        try {
          const parsed = await this.callGenerate(apiKey, m, parts, true);
          if (m !== model) saveSettings({ geminiModel: m });
          const rawRows = Array.isArray(parsed?.rows) ? parsed.rows : [];
          return rawRows
            .map((r) => {
              const name = clean(r?.name || '');
              const amount = parseInt(String(r?.amount ?? '').replace(/\D/g, ''), 10);
              const date = /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(clean(r?.date || ''))
                ? clean(r.date)
                    .replace(/[/.]/g, '-')
                    .replace(/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (_, y, mo, d) => `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`)
                : '';
              return { name, amount, date };
            })
            .filter((r) => r.name && Number.isFinite(r.amount) && r.amount > 0);
        } catch (err) {
          lastErr = err;
          if (this.isModelUnavailable(err)) {
            if (!discovered) {
              discovered = true;
              const live = await this.discoverModels(apiKey);
              live.forEach((lm) => {
                if (!tried.has(lm)) queue.push(lm);
              });
            }
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error('이미지 추출 실패');
    },

    async testApiKey(apiKey, model) {
      if (!apiKey) throw new Error('API 키를 입력해 주세요.');
      const tried = new Set();
      const queue = [model || DEFAULT_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];
      let discovered = false;
      let lastErr;
      while (queue.length) {
        const m = queue.shift();
        if (!m || tried.has(m)) continue;
        tried.add(m);
        try {
          await this.callGenerate(apiKey, m, [{ text: 'OK' }], false);
          return { ok: true, modelUsed: m };
        } catch (err) {
          lastErr = err;
          if (this.isModelUnavailable(err)) {
            if (!discovered) {
              discovered = true;
              const live = await this.discoverModels(apiKey);
              live.forEach((lm) => {
                if (!tried.has(lm)) queue.push(lm);
              });
            }
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error('API 키 테스트 실패');
    },
  };

  // ============================================================================
  // 2. Cafe24 전체 주문 조회 (총실결제금액) & 회원상세정보 상호명 조회
  // ============================================================================
  const Cafe24Lookup = {
    memberCompanyCache: new Map(),

    async parseHtmlResponse(response) {
      if (!response.ok || new URL(response.url).origin !== location.origin) {
        throw new Error(`카페24 조회 실패 (HTTP ${response.status}) - 로그인 상태를 확인하세요.`);
      }
      const bytes = await response.arrayBuffer();
      const head = new TextDecoder('ascii').decode(bytes.slice(0, 4096));
      const charset =
        (response.headers.get('content-type') || '').match(/charset\s*=\s*([^;\s]+)/i)?.[1] ||
        head.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] ||
        'utf-8';
      return new DOMParser().parseFromString(new TextDecoder(charset).decode(bytes), 'text/html');
    },

    getOrderListForm() {
      return (
        document.forms['frm'] ||
        Array.from(document.forms).find((f) => f.querySelector('select[name="paystandard"], select[name="MSK[]"]')) ||
        null
      );
    },

    parseOrderRowsFromDoc(doc) {
      const seenOrders = new Set();
      const orders = [];

      const orderLinks = doc.querySelectorAll('#searchResultList [id^="eOrderDetailPopup"], [id^="eOrderDetailPopup"]');
      for (const link of orderLinks) {
        const orderId = compact(link.textContent);
        if (!/^\d{8}-\d{7}$/.test(orderId) || seenOrders.has(orderId)) continue;
        seenOrders.add(orderId);

        const tr = link.closest('tr');
        if (!tr) continue;

        const nameLink = tr.querySelector('a[id^="eOrderNamePopup"]');
        const buyerName = clean(nameLink?.textContent || '');
        let memberId = clean(tr.querySelector('[id="sMemberId"]')?.textContent || '');
        if (!memberId && nameLink) {
          const sig = `${nameLink.getAttribute('href') || ''} ${nameLink.getAttribute('onclick') || ''}`;
          const m = sig.match(/['"]([A-Za-z0-9][A-Za-z0-9_.@+-]{1,99})['"]/);
          if (m) memberId = m[1];
        }
        orders.push({ orderId, buyerName, memberId });
      }
      return orders;
    },

    async searchOrdersByRealPay(amount, depositDateStr, settings) {
      const form = this.getOrderListForm();
      if (!form) throw new Error('전체 주문 조회 검색 폼(form[name="frm"])을 찾지 못했습니다.');

      const { startDate, endDate } = computeDateRange(depositDateStr, settings.searchDays);
      const [y1, m1, d1] = startDate.split('-');
      const [y2, m2, d2] = endDate.split('-');
      const amountStr = String(Math.round(Number(amount)));

      const buildBody = (paymentMode) => {
        const body = new URLSearchParams(new FormData(form));
        body.delete('queryString');
        body.delete('order_id[]');
        body.set('realclick', 'T');
        body.set('tabclick', 'F');
        // MSK[]가 'choice'면 검색어 선택 오류 발생하므로 기본값 order_id + 빈 검색어 유지
        body.set('MSK[]', 'order_id');
        body.set('MSV[]', '');
        body.set('date_type', 'order_date');
        body.set('start_date', startDate);
        body.set('end_date', endDate);
        body.set('year1', y1);
        body.set('month1', m1);
        body.set('day1', d1);
        body.set('year2', y2);
        body.set('month2', m2);
        body.set('day2', d2);
        body.set('rows', '100');
        body.set('searchStatusType', 'case');
        body.set('orderStatus[]', 'all');
        for (const k of ['orderSearchShipStatus', 'orderSearchCancelStatus', 'orderSearchExchangeStatus', 'orderSearchRefundStatus']) {
          body.set(k, 'all');
        }
        if (paymentMode === 'all') {
          body.set('orderStatusPayment', 'all');
        } else if (paymentMode === 'paid') {
          body.set('orderStatusPayment', 'F');
        }
        // 금액조건: 총실결제금액 = realpay
        body.set('paystandard', 'realpay');
        body.set('product_total_price1', amountStr);
        body.set('product_total_price2', amountStr);
        return body;
      };

      const url = new URL('/admin/php/shop1/s_new/order_list.php', location.origin);
      const modesToTry = settings.paymentFilter === 'paid' ? ['paid', 'all'] : ['all'];

      for (const mode of modesToTry) {
        const resp = await fetch(url, {
          method: 'POST',
          body: buildBody(mode),
          credentials: 'same-origin',
          signal: AbortSignal.timeout(10000),
        });
        const doc = await this.parseHtmlResponse(resp);
        const orders = this.parseOrderRowsFromDoc(doc);
        if (orders.length > 0 || mode === modesToTry[modesToTry.length - 1]) {
          return orders;
        }
      }
      return [];
    },

    async fetchMemberCompany(memberId) {
      const uid = clean(memberId);
      if (!uid) return '';
      const key = uid.toLowerCase();
      if (this.memberCompanyCache.has(key)) return this.memberCompanyCache.get(key);

      const url = new URL('/admin/php/shop1/c/member_admin_d_f.php', location.origin);
      url.searchParams.set('user_id', uid);
      url.searchParams.set('mode', '1');

      const resp = await fetch(url, { credentials: 'same-origin', signal: AbortSignal.timeout(8000) });
      const doc = await this.parseHtmlResponse(resp);

      const ths = Array.from(doc.querySelectorAll('th')).filter((th) => compact(th.textContent) === '상호명');
      let found = '';
      for (const th of ths) {
        const tbl = th.closest('table');
        if (!tbl) continue;
        const idTds = Array.from(tbl.querySelectorAll('th'))
          .filter((x) => compact(x.textContent) === '아이디')
          .map((x) => (x.nextElementSibling?.tagName === 'TD' ? clean(x.nextElementSibling.textContent) : ''));
        if (idTds.length === 1 && idTds[0].toLowerCase() !== key) continue;
        const val = th.nextElementSibling?.tagName === 'TD' ? clean(th.nextElementSibling.textContent) : '';
        if (val) {
          found = val;
          break;
        }
      }
      this.memberCompanyCache.set(key, found);
      return found;
    },

    async resolveDepositRow(row, settings) {
      const orders = await this.searchOrdersByRealPay(row.amount, row.date, settings);
      if (!orders.length) {
        return `${row.name} - (주문 없음 · ${row.amount.toLocaleString()}원)`;
      }

      // 동일 금액 주문이 여러 건이면 1번 이미지 이름과 주문자명이 일치하는 건을 우선 선택
      const nameExact = orders.filter((o) => compact(o.buyerName) === compact(row.name));
      const pickedOrders = nameExact.length ? nameExact : orders;

      const companies = [];
      const seenComp = new Set();
      for (const ord of pickedOrders) {
        if (!ord.memberId) continue;
        const comp = await this.fetchMemberCompany(ord.memberId);
        const label = comp || `(상호명 없음:${ord.memberId})`;
        if (!seenComp.has(label)) {
          seenComp.add(label);
          companies.push(label);
        }
      }

      if (!companies.length) {
        return `${row.name} - (비회원/회원ID 없음)`;
      }
      return `${row.name} - ${companies.join(' / ')}`;
    },
  };

  // ============================================================================
  // 3. UI 패널 (우측 상단, 최소화된 결과 전용 뷰)
  // ============================================================================
  GM_addStyle(`
    #c24-dep-panel {
      position: fixed;
      z-index: 2147483500;
      width: 310px;
      background: #ffffff;
      color: #0f172a;
      border: 2px solid #0f766e;
      border-radius: 10px;
      box-shadow: 0 8px 28px rgba(15, 23, 42, 0.2);
      font: 12.5px/1.5 "Malgun Gothic", -apple-system, sans-serif;
      overflow: hidden;
    }
    #c24-dep-panel.minimized { width: auto; }
    #c24-dep-panel.minimized .c24-dep-body { display: none; }
    #c24-dep-panel * { box-sizing: border-box; }
    .c24-dep-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 11px;
      background: linear-gradient(135deg, #0f766e, #0d9488);
      color: #ffffff;
      cursor: move;
      user-select: none;
    }
    .c24-dep-title { font-weight: 700; font-size: 13px; white-space: nowrap; }
    .c24-dep-hdr-btns { display: flex; gap: 4px; }
    .c24-dep-icon-btn {
      border: none;
      background: rgba(255,255,255,0.2);
      color: #ffffff;
      width: 22px;
      height: 22px;
      border-radius: 5px;
      cursor: pointer;
      font-weight: 700;
      line-height: 20px;
      padding: 0;
    }
    .c24-dep-icon-btn:hover { background: rgba(255,255,255,0.34); }
    .c24-dep-body { padding: 10px 11px; }
    .c24-dep-drop {
      border: 2px dashed #5eead4;
      background: #f0fdfa;
      border-radius: 8px;
      padding: 12px 8px;
      text-align: center;
      color: #115e59;
      cursor: pointer;
      font-weight: 600;
      transition: background 0.12s, border-color 0.12s;
    }
    .c24-dep-drop.dragover { background: #ccfbf1; border-color: #0f766e; }
    .c24-dep-drop small { display: block; font-weight: 400; color: #0f766e; margin-top: 2px; font-size: 11px; }
    .c24-dep-controls {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 8px;
      flex-wrap: wrap;
    }
    .c24-dep-select, .c24-dep-input {
      padding: 4px 6px;
      border: 1px solid #cbd5e1;
      border-radius: 5px;
      font: inherit;
      font-size: 12px;
      background: #fff;
      color: #0f172a;
    }
    .c24-dep-btn {
      padding: 4px 9px;
      border: 1px solid #99f6e4;
      background: #f0fdfa;
      color: #115e59;
      border-radius: 5px;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .c24-dep-btn:hover:not(:disabled) { background: #ccfbf1; }
    .c24-dep-btn:disabled { opacity: 0.5; cursor: default; }
    .c24-dep-btn-primary { background: #0f766e; border-color: #0f766e; color: #fff; }
    .c24-dep-btn-primary:hover:not(:disabled) { background: #115e59; }
    .c24-dep-status {
      margin-top: 7px;
      padding: 5px 8px;
      border-radius: 6px;
      font-size: 11.5px;
      background: #f1f5f9;
      color: #334155;
      white-space: pre-line;
    }
    .c24-dep-status[data-tone="ok"] { background: #ecfdf5; color: #065f46; }
    .c24-dep-status[data-tone="err"] { background: #fef2f2; color: #991b1b; }
    .c24-dep-output {
      width: 100%;
      min-height: 92px;
      max-height: 240px;
      margin-top: 8px;
      padding: 8px;
      border: 1px solid #cbd5e1;
      border-radius: 6px;
      font: 13px/1.6 "Malgun Gothic", Consolas, monospace;
      color: #0f172a;
      background: #f8fafc;
      resize: vertical;
    }
    .c24-dep-settings {
      margin-bottom: 8px;
      padding: 8px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 7px;
    }
    .c24-dep-settings label { display: block; font-size: 11px; font-weight: 700; margin-bottom: 3px; color: #334155; }
    @media print { #c24-dep-panel { display: none !important; } }
  `);

  const state = {
    busy: false,
    showSettings: false,
    statusText: '입금내역 이미지를 붙여넣기(Ctrl+V) 또는 드래그하세요.',
    statusTone: 'info',
    resultText: '',
  };

  const panel = document.createElement('aside');
  panel.id = 'c24-dep-panel';
  const initSet = loadSettings();
  panel.style.top = `${Math.max(8, initSet.panelTop)}px`;
  panel.style.right = `${Math.max(8, initSet.panelRight)}px`;
  document.body.appendChild(panel);

  function render() {
    const s = loadSettings();
    panel.classList.toggle('minimized', !!s.minimized);

    panel.innerHTML = `
      <div class="c24-dep-hdr">
        <span class="c24-dep-title">입금 → 상호명 조회 <small style="font-weight:400;opacity:.85">v${APP_VERSION}</small></span>
        <div class="c24-dep-hdr-btns">
          <button type="button" class="c24-dep-icon-btn" id="c24-dep-set-btn" title="API 키 설정">⚙</button>
          <button type="button" class="c24-dep-icon-btn" id="c24-dep-min-btn" title="${s.minimized ? '펼치기' : '최소화'}">${s.minimized ? '+' : '—'}</button>
        </div>
      </div>
      <div class="c24-dep-body">
        ${
          state.showSettings
            ? `
          <div class="c24-dep-settings">
            <label>Gemini API Key</label>
            <div style="display:flex;gap:4px;margin-bottom:6px;">
              <input type="password" class="c24-dep-input" id="c24-dep-apikey" style="flex:1" value="${escapeHtml(s.geminiApiKey)}" placeholder="AIza..." />
              <button type="button" class="c24-dep-btn" id="c24-dep-testkey">테스트</button>
            </div>
            <label>모델</label>
            <div style="display:flex;gap:4px;">
              <select class="c24-dep-select" id="c24-dep-model" style="flex:1">
                <option value="gemini-3.5-flash-lite" ${s.geminiModel === 'gemini-3.5-flash-lite' ? 'selected' : ''}>gemini-3.5-flash-lite (추천)</option>
                <option value="gemini-3.5-flash" ${s.geminiModel === 'gemini-3.5-flash' ? 'selected' : ''}>gemini-3.5-flash</option>
              </select>
              <button type="button" class="c24-dep-btn c24-dep-btn-primary" id="c24-dep-savekey">저장</button>
            </div>
          </div>
        `
            : ''
        }
        ${
          !s.geminiApiKey && !state.showSettings
            ? '<div class="c24-dep-status" data-tone="err" style="margin-top:0;margin-bottom:8px;">⚠ 우측 상단 ⚙에서 Gemini API 키를 먼저 입력하세요.</div>'
            : ''
        }
        <div class="c24-dep-drop" id="c24-dep-drop">
          📷 입금내역 이미지 붙여넣기 (Ctrl+V)
          <small>또는 클릭 / 드래그하여 이미지 넣기</small>
          <input type="file" id="c24-dep-file" accept="image/*" style="display:none" />
        </div>
        <div class="c24-dep-controls">
          <select class="c24-dep-select" id="c24-dep-days" title="검색 기간">
            <option value="7" ${Number(s.searchDays) === 7 ? 'selected' : ''}>최근 7일</option>
            <option value="15" ${Number(s.searchDays) === 15 ? 'selected' : ''}>최근 15일</option>
            <option value="30" ${Number(s.searchDays) === 30 ? 'selected' : ''}>최근 1개월</option>
            <option value="90" ${Number(s.searchDays) === 90 ? 'selected' : ''}>최근 3개월</option>
          </select>
          <button type="button" class="c24-dep-btn c24-dep-btn-primary" id="c24-dep-copy" ${!state.resultText ? 'disabled' : ''}>📋 결과 복사</button>
          <button type="button" class="c24-dep-btn" id="c24-dep-clear" ${!state.resultText ? 'disabled' : ''}>지우기</button>
        </div>
        <div class="c24-dep-status" data-tone="${state.statusTone}">${escapeHtml(state.statusText)}</div>
        <textarea class="c24-dep-output" id="c24-dep-output" readonly placeholder="결과가 여기에 표시됩니다.&#10;예)&#10;박유경 - 포니&#10;이채연 - 미도리 상점">${escapeHtml(state.resultText)}</textarea>
      </div>
    `;

    attachDrag();
    bindEvents();
  }

  function setStatus(text, tone = 'info') {
    state.statusText = text;
    state.statusTone = tone;
    render();
  }

  async function processImageFile(file) {
    if (state.busy || !file) return;
    const s = loadSettings();
    if (!s.geminiApiKey) {
      state.showSettings = true;
      setStatus('먼저 Gemini API 키를 입력하고 저장해 주세요.', 'err');
      return;
    }

    state.busy = true;
    state.resultText = '';
    setStatus('1/2 이미지에서 입금자명·금액 추출 중...', 'info');
    try {
      const { base64, mimeType } = await fileToBase64(file);
      const rows = await GeminiOCR.extractDepositRows({
        base64,
        mimeType,
        apiKey: s.geminiApiKey,
        model: s.geminiModel,
      });

      if (!rows.length) {
        setStatus('이미지에서 입금 내역(이름·금액)을 찾지 못했습니다.', 'err');
        return;
      }

      const lines = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        setStatus(`2/2 카페24 조회 중 (${i + 1}/${rows.length}) · ${r.name} (${r.amount.toLocaleString()}원)...`, 'info');
        try {
          const line = await Cafe24Lookup.resolveDepositRow(r, s);
          lines.push(line);
        } catch (err) {
          lines.push(`${r.name} - (오류: ${err.message})`);
        }
        state.resultText = lines.join('\n');
        render();
        await sleep(150);
      }
      setStatus(`완료 (${lines.length}건)`, 'ok');
    } catch (err) {
      setStatus(`처리 실패: ${err.message}`, 'err');
    } finally {
      state.busy = false;
      render();
    }
  }

  function attachDrag() {
    const hdr = panel.querySelector('.c24-dep-hdr');
    if (!hdr) return;
    hdr.onmousedown = (e) => {
      if (e.target.closest('button')) return;
      const rect = panel.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const initTop = rect.top;
      const initRight = window.innerWidth - rect.right;
      const onMove = (ev) => {
        panel.style.top = `${Math.max(4, Math.min(window.innerHeight - 40, initTop + (ev.clientY - startY)))}px`;
        panel.style.right = `${Math.max(4, Math.min(window.innerWidth - 100, initRight - (ev.clientX - startX)))}px`;
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        const r = panel.getBoundingClientRect();
        saveSettings({ panelTop: Math.round(r.top), panelRight: Math.round(window.innerWidth - r.right) });
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    };
  }

  function bindEvents() {
    panel.querySelector('#c24-dep-min-btn').onclick = () => {
      const cur = loadSettings();
      saveSettings({ minimized: !cur.minimized });
      render();
    };
    panel.querySelector('#c24-dep-set-btn').onclick = () => {
      state.showSettings = !state.showSettings;
      render();
    };

    const saveKeyBtn = panel.querySelector('#c24-dep-savekey');
    if (saveKeyBtn) {
      saveKeyBtn.onclick = () => {
        saveSettings({
          geminiApiKey: clean(panel.querySelector('#c24-dep-apikey').value),
          geminiModel: panel.querySelector('#c24-dep-model').value,
        });
        state.showSettings = false;
        setStatus('API 키가 저장되었습니다. 이제 이미지를 붙여넣으세요.', 'ok');
      };
    }

    const testKeyBtn = panel.querySelector('#c24-dep-testkey');
    if (testKeyBtn) {
      testKeyBtn.onclick = async () => {
        const key = clean(panel.querySelector('#c24-dep-apikey').value);
        const model = panel.querySelector('#c24-dep-model').value;
        testKeyBtn.disabled = true;
        testKeyBtn.textContent = '확인중';
        try {
          const res = await GeminiOCR.testApiKey(key, model);
          saveSettings({ geminiApiKey: key, geminiModel: res.modelUsed || model });
          setStatus(`API 키 연결 성공 (${res.modelUsed || model})`, 'ok');
        } catch (err) {
          setStatus(`API 키 오류: ${err.message}`, 'err');
        } finally {
          testKeyBtn.disabled = false;
          testKeyBtn.textContent = '테스트';
        }
      };
    }

    const drop = panel.querySelector('#c24-dep-drop');
    const fileInput = panel.querySelector('#c24-dep-file');
    if (drop && fileInput) {
      drop.onclick = () => {
        if (!state.busy) fileInput.click();
      };
      fileInput.onchange = () => {
        const f = fileInput.files?.[0];
        if (f) void processImageFile(f);
        fileInput.value = '';
      };
      drop.ondragover = (e) => {
        e.preventDefault();
        drop.classList.add('dragover');
      };
      drop.ondragleave = () => drop.classList.remove('dragover');
      drop.ondrop = (e) => {
        e.preventDefault();
        drop.classList.remove('dragover');
        const f = e.dataTransfer?.files?.[0];
        if (f && f.type.startsWith('image/')) void processImageFile(f);
      };
    }

    const daysSel = panel.querySelector('#c24-dep-days');
    if (daysSel) {
      daysSel.onchange = () => saveSettings({ searchDays: Number(daysSel.value) || 15 });
    }

    const copyBtn = panel.querySelector('#c24-dep-copy');
    if (copyBtn) {
      copyBtn.onclick = async () => {
        if (!state.resultText) return;
        try {
          await navigator.clipboard.writeText(state.resultText);
          setStatus('결과를 클립보드에 복사했습니다.', 'ok');
        } catch (_e) {
          const ta = panel.querySelector('#c24-dep-output');
          ta?.select();
          document.execCommand('copy');
          setStatus('결과를 복사했습니다.', 'ok');
        }
      };
    }

    const clearBtn = panel.querySelector('#c24-dep-clear');
    if (clearBtn) {
      clearBtn.onclick = () => {
        state.resultText = '';
        setStatus('입금내역 이미지를 붙여넣기(Ctrl+V) 또는 드래그하세요.', 'info');
      };
    }
  }

  // 전역 Ctrl+V 이미지 붙여넣기 지원 (패널이 펼쳐져 있고 텍스트 입력 중이 아닐 때)
  document.addEventListener('paste', (e) => {
    const s = loadSettings();
    if (s.minimized || state.busy) return;
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
    if (!imgItem) return;
    const file = imgItem.getAsFile();
    if (file) {
      e.preventDefault();
      void processImageFile(file);
    }
  });

  render();
})();
