// ==UserScript==
// @name         이가라인 · 카페24 작업자 태그
// @namespace    https://yeachan0586.github.io/egaline-tools/
// @version      1.1.0
// @description  공용 카페24 계정으로 상품 등록·수정·재고변경·주문취소 시 어느 직원(PC)이 작업했는지와 입력한 재고 원값을 재고 변동이력에 자동 기록합니다.
// @author       이가라인
// @match        https://art3426.cafe24.com/disp/admin/*
// @match        https://art3426.cafe24.com/exec/admin/*
// @match        https://art3426.cafe24.com/admin/*
// @match        https://*.cafe24.com/disp/admin/*
// @match        https://*.cafe24.com/exec/admin/*
// @match        https://*.cafe24.com/admin/*
// @updateURL    https://yeachan0586.github.io/egaline-tools/worker-tag.user.js
// @downloadURL  https://yeachan0586.github.io/egaline-tools/worker-tag.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      uewalkiqsqksdzjuxanq.supabase.co
// @run-at       document-start
// ==/UserScript==

(() => {
  'use strict';

  const API_ENDPOINT = 'https://uewalkiqsqksdzjuxanq.supabase.co/functions/v1/cafe24-stock/worker-ping';
  const HISTORY_URL = 'https://yeachan0586.github.io/egaline-tools/stock.html';
  const KEY_NAME = 'egaline_worker_name';
  const KEY_PC_ID = 'egaline_worker_pc_id';
  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  if (win.__egalineWorkerTmLoaded) return;
  win.__egalineWorkerTmLoaded = true;

  function genPcId() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = 'PC-';
    for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)];
    return out;
  }

  function getPcId() {
    let id = String(GM_getValue(KEY_PC_ID, '') || '').trim();
    if (!id) {
      id = genPcId();
      GM_setValue(KEY_PC_ID, id);
    }
    return id;
  }

  function getWorkerName() {
    return String(GM_getValue(KEY_NAME, '') || '').trim();
  }

  function setWorkerName(name) {
    GM_setValue(KEY_NAME, String(name || '').trim().slice(0, 40));
  }

  function parseStockInt(v) {
    if (v === undefined || v === null || v === '') return null;
    const s = String(v).replace(/,/g, '').trim();
    if (!/^-?\d{1,9}$/.test(s)) return null;
    const n = Number(s);
    return Number.isSafeInteger(n) ? n : null;
  }

  function isStockInput(el) {
    if (!el || el.disabled || el.type === 'hidden' || el.type === 'checkbox' || el.type === 'radio') return false;
    const meta = `${el.name || ''} ${el.id || ''} ${el.className || ''}`.toLowerCase();
    if (/safety|warn|alert|min|max|unit|limit|price|mileage|point|order|day|period|weight|width|height/.test(meta)) return false;
    return /(?:stock_number|stock_qty|prd_stock|item_stock|^quantity$|\[quantity\]|\[stock_number\]|_stock$)/.test(meta);
  }

  function extractFromText(text) {
    const out = {
      product_nos: [],
      order_ids: [],
      product_code: null,
      variant_code: null,
      entered_qty: null,
      entered_items: {},
    };
    if (!text) return out;
    const s = String(text);

    for (const m of s.matchAll(/(?:product_no(?:%5B%5D|\[\])?["']?\s*[:=]\s*["']?)(\d{2,10})/gi)) {
      const n = Number(m[1]);
      if (n > 0 && !out.product_nos.includes(n)) out.product_nos.push(n);
    }
    for (const m of s.matchAll(/\b(20\d{6}-\d{6,9})\b/g)) {
      if (!out.order_ids.includes(m[1])) out.order_ids.push(m[1]);
    }
    const vc = s.match(/\b(P\d{4}[A-Z0-9]{4}\d{3}[A-Z0-9])\b/);
    if (vc) out.variant_code = vc[1];
    const pc = s.match(/\b(P\d{4}[A-Z0-9]{4})\b/);
    if (pc) out.product_code = pc[1];

    let keyedCount = 0;
    for (const m of s.matchAll(/(?:^|[&,{])["']?(?:stock_number|item_stock|stock_qty|quantity)(?:%5B|\[)([A-Z0-9_-]{2,24})(?:%5D|\])["']?\s*[:=]\s*["']?(-?\d{1,9})["']?/gi)) {
      const key = String(m[1]).trim();
      const q = parseStockInt(m[2]);
      if (key && q !== null && keyedCount < 80) {
        out.entered_items[key] = q;
        keyedCount++;
      }
    }

    const singleMatch = s.match(/(?:^|[&,{])["']?(?:stock_number|prd_stock|item_stock|stock_qty|quantity)["']?\s*[:=]\s*["']?(-?\d{1,9})["']?(?:$|[&,}])/i);
    if (singleMatch) {
      const q = parseStockInt(singleMatch[1]);
      if (q !== null) {
        out.entered_qty = q;
        if (out.product_nos.length === 1 && out.entered_items[String(out.product_nos[0])] === undefined) {
          out.entered_items[String(out.product_nos[0])] = q;
        }
      }
    }
    return out;
  }

  function bodyToText(body) {
    if (!body) return '';
    if (typeof body === 'string') return body.slice(0, 30000);
    if (body instanceof URLSearchParams) return body.toString().slice(0, 30000);
    if (body instanceof FormData) {
      const parts = [];
      let count = 0;
      for (const [k, v] of body.entries()) {
        if (typeof v === 'string') {
          parts.push(`${k}=${v.slice(0, 200)}`);
          if (++count > 250) break;
        }
      }
      return parts.join('&');
    }
    return '';
  }

  function classifyRequest(method, rawUrl, bodyText) {
    const m = String(method || 'GET').toUpperCase();
    const url = String(rawUrl || '');
    if (!url || /supabase\.co|google|analytics|kakao|naver|beacon/i.test(url)) return null;
    const isMutation = m === 'POST' || m === 'PUT' || m === 'PATCH' || /\/exec\/admin\//i.test(url);
    if (!isMutation) return null;

    const combined = `${url} ${location.pathname} ${(bodyText || '').slice(0, 1500)}`;
    if (/\/(get|search|list|check|count|log|alarm|menu|notice)/i.test(url) && !/(save|update|modify|register|copy|cancel|stock|inventory|exec)/i.test(url)) {
      return null;
    }
    if (/cancel|claim|refund|order_cancel|c_cancel|CancelExec/i.test(combined)) return 'order_cancel';
    if (/product.*copy|copy.*product|ProductCopy|CopyExec/i.test(combined)) return 'product_copy';
    if (/inventor|stock|quantity|soldout|manage.*stock|productmanage|ProductList/i.test(url) || /(?:quantity|stock_number|use_soldout)=/i.test(bodyText || '')) {
      return 'inventory_save';
    }
    if (/product.*register|ProductRegister|ProductModify|ProductUpdate|ProductAction|Shop1\/Product|\/p\/product/i.test(url)) {
      const ids = extractFromText(`${url}&${bodyText || ''}&${location.search}`);
      return ids.product_nos.length > 0 ? 'product_save' : 'product_register';
    }
    return null;
  }

  function collectDomContext() {
    const productNos = new Set();
    const orderIds = new Set();
    const enteredItems = {};
    let enteredQty = null;
    let productCode = null;
    const variantCode = null;

    const addProd = (v) => {
      const n = Number(String(v || '').trim());
      if (Number.isInteger(n) && n > 0 && n < 2000000000) productNos.add(n);
    };
    const addOrder = (v) => {
      for (const m of String(v || '').matchAll(/\b(20\d{6}-\d{6,9})\b/g)) orderIds.add(m[1]);
    };

    const sp = new URLSearchParams(location.search);
    addProd(sp.get('product_no'));
    addOrder(sp.get('order_id'));
    addOrder(location.href);

    if (document.body) {
      document.querySelectorAll('input[name="product_no"], input[name="product_no[]"]').forEach((el) => {
        if (el.type === 'checkbox' && !el.checked) return;
        addProd(el.value);
      });

      document.querySelectorAll('input[type="checkbox"]:checked').forEach((cb) => {
        const val = String(cb.value || '');
        let rowPno = null;
        if (/^\d{2,9}$/.test(val) && /product|prd|item|no/i.test(`${cb.name} ${cb.id} ${cb.className}`)) {
          addProd(val);
          rowPno = val;
        }
        addOrder(val);
        const tr = cb.closest('tr');
        if (tr) {
          const link = tr.querySelector('a[href*="product_no="]');
          if (link) {
            const m = link.getAttribute('href').match(/product_no=(\d+)/);
            if (m) {
              addProd(m[1]);
              if (!rowPno) rowPno = m[1];
            }
          }
          const vcMatch = (tr.textContent || '').match(/\b(P\d{4}[A-Z0-9]{4}\d{3}[A-Z0-9])\b/);
          const rowVc = vcMatch ? vcMatch[1] : null;
          tr.querySelectorAll('input[type="text"], input[type="number"]').forEach((inp) => {
            if (!isStockInput(inp)) return;
            const q = parseStockInt(inp.value);
            if (q !== null) {
              if (rowVc) enteredItems[rowVc] = q;
              if (rowPno) enteredItems[rowPno] = q;
            }
          });
          addOrder(tr.textContent || '');
        }
      });

      if (/productregister|productmodify|inventory|stock/i.test(location.pathname)) {
        const pList = Array.from(productNos);
        const singlePno = pList.length === 1 ? String(pList[0]) : null;
        const stockInputs = Array.from(document.querySelectorAll('input[type="text"], input[type="number"]')).filter(isStockInput);
        if (stockInputs.length === 1) {
          const q = parseStockInt(stockInputs[0].value);
          if (q !== null) {
            enteredQty = q;
            if (singlePno && enteredItems[singlePno] === undefined) enteredItems[singlePno] = q;
          }
        } else if (stockInputs.length > 1) {
          stockInputs.forEach((inp) => {
            const q = parseStockInt(inp.value);
            if (q === null) return;
            const tr = inp.closest('tr');
            const vcMatch = tr ? (tr.textContent || '').match(/\b(P\d{4}[A-Z0-9]{4}\d{3}[A-Z0-9])\b/) : null;
            if (vcMatch) enteredItems[vcMatch[1]] = q;
            else if (singlePno && enteredQty === null) enteredQty = q;
          });
        }
      }

      if (/order|cancel|claim/i.test(location.pathname)) {
        document.querySelectorAll('input[name*="order_id"]').forEach((el) => addOrder(el.value));
        if (!orderIds.size) addOrder((document.body.innerText || '').slice(0, 5000));
      }

      const pcInput = document.querySelector('input[name="product_code"]');
      if (pcInput && pcInput.value) productCode = pcInput.value.trim();
    }

    return {
      product_nos: Array.from(productNos).slice(0, 80),
      order_ids: Array.from(orderIds).slice(0, 80),
      product_code: productCode,
      variant_code: variantCode,
      entered_qty: enteredQty,
      entered_items: enteredItems,
    };
  }

  const recentKeys = new Map();
  function isDuplicate(key) {
    const now = Date.now();
    const prev = recentKeys.get(key) || 0;
    if (now - prev < 1500) return true;
    recentKeys.set(key, now);
    if (recentKeys.size > 100) {
      for (const [k, t] of recentKeys) if (now - t > 10000) recentKeys.delete(k);
    }
    return false;
  }

  function postToServer(body, onDone) {
    GM_xmlhttpRequest({
      method: 'POST',
      url: API_ENDPOINT,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(body),
      timeout: 8000,
      onload: (res) => {
        if (!onDone) return;
        try {
          const data = JSON.parse(res.responseText || '{}');
          onDone(res.status >= 200 && res.status < 300 && data.ok, data);
        } catch {
          onDone(false, { error: `HTTP ${res.status}` });
        }
      },
      onerror: () => onDone && onDone(false, { error: '네트워크 오류' }),
      ontimeout: () => onDone && onDone(false, { error: '응답 시간 초과' }),
    });
  }

  function sendPing(raw) {
    const workerName = getWorkerName();
    if (!workerName) return;
    const dom = collectDomContext();
    const productNos = Array.from(new Set([...(raw.product_nos || []), ...(raw.product_no ? [raw.product_no] : []), ...dom.product_nos])).filter(Boolean);
    const orderIds = Array.from(new Set([...(raw.order_ids || []), ...(raw.order_id ? [raw.order_id] : []), ...dom.order_ids])).filter(Boolean);
    const mergedItems = { ...(dom.entered_items || {}), ...(raw.entered_items || {}) };
    const enteredQty = raw.entered_qty !== undefined && raw.entered_qty !== null ? raw.entered_qty : dom.entered_qty;

    const payload = {
      worker_name: workerName,
      worker_pc_id: getPcId(),
      action_type: raw.action_type || 'admin_action',
      product_no: raw.product_no || productNos[0] || null,
      product_nos: productNos.slice(0, 80),
      product_code: raw.product_code || dom.product_code || null,
      variant_code: raw.variant_code || dom.variant_code || null,
      order_id: raw.order_id || orderIds[0] || null,
      order_ids: orderIds.slice(0, 80),
      entered_qty: enteredQty,
      entered_items: mergedItems,
      page_path: raw.page_path || location.pathname,
    };

    const dedupeKey = `${payload.action_type}|${payload.product_no || ''}|${payload.order_id || ''}|${payload.entered_qty ?? ''}|${payload.product_nos.length}`;
    if (isDuplicate(dedupeKey)) return;

    postToServer(payload);
  }

  function emitFromHook(actionType, url, bodyText) {
    if (!actionType) return;
    const ids = extractFromText(`${url}&${bodyText || ''}&${location.search}`);
    sendPing({
      action_type: actionType,
      product_no: ids.product_nos[0] || null,
      product_nos: ids.product_nos.slice(0, 80),
      product_code: ids.product_code,
      variant_code: ids.variant_code,
      order_id: ids.order_ids[0] || null,
      order_ids: ids.order_ids.slice(0, 80),
      entered_qty: ids.entered_qty,
      entered_items: ids.entered_items,
      page_path: location.pathname,
    });
  }

  // 1. Hook fetch / XMLHttpRequest / form.submit in page context
  try {
    const origFetch = win.fetch;
    if (typeof origFetch === 'function') {
      win.fetch = function (input, init) {
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          const method = (init && init.method) || (input && input.method) || 'GET';
          const text = bodyToText(init && init.body);
          const actionType = classifyRequest(method, url, text);
          if (actionType) emitFromHook(actionType, url, text);
        } catch {}
        return origFetch.apply(this, arguments);
      };
    }

    const origOpen = win.XMLHttpRequest.prototype.open;
    const origSend = win.XMLHttpRequest.prototype.send;
    win.XMLHttpRequest.prototype.open = function (method, url) {
      this.__egMethod = method;
      this.__egUrl = url;
      return origOpen.apply(this, arguments);
    };
    win.XMLHttpRequest.prototype.send = function (body) {
      try {
        const text = bodyToText(body);
        const actionType = classifyRequest(this.__egMethod, this.__egUrl, text);
        if (actionType) emitFromHook(actionType, this.__egUrl, text);
      } catch {}
      return origSend.apply(this, arguments);
    };

    const origSubmit = win.HTMLFormElement.prototype.submit;
    win.HTMLFormElement.prototype.submit = function () {
      try {
        const action = this.getAttribute('action') || location.href;
        const method = this.getAttribute('method') || 'POST';
        const text = bodyToText(new FormData(this));
        const actionType = classifyRequest(method, action, text);
        if (actionType) emitFromHook(actionType, action, text);
      } catch {}
      return origSubmit.apply(this, arguments);
    };
  } catch {}

  // 2. Fallback: native form submit & save/cancel/copy button click listeners
  document.addEventListener('submit', (ev) => {
    const form = ev.target;
    if (!form || form.tagName !== 'FORM') return;
    const action = (form.getAttribute('action') || location.pathname || '').toLowerCase();
    const p = location.pathname.toLowerCase();
    if (/cancel|claim|refund/.test(action) || /cancel|claim/.test(p)) {
      sendPing({ action_type: 'order_cancel' });
    } else if (/copy/.test(action)) {
      sendPing({ action_type: 'product_copy' });
    } else if (/inventory|stock|productmanage/.test(action) || /inventory|stock/.test(p)) {
      sendPing({ action_type: 'inventory_save' });
    } else if (/productregister|productmodify|product/.test(action) || /productregister/.test(p)) {
      const hasPno = new URLSearchParams(location.search).has('product_no');
      sendPing({ action_type: hasPno ? 'product_save' : 'product_register' });
    }
  }, true);

  document.addEventListener('click', (ev) => {
    const target = ev.target && ev.target.closest ? ev.target.closest('button, a, input[type="button"], input[type="submit"]') : null;
    if (!target) return;
    const txt = (target.innerText || target.value || target.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
    if (!txt || txt.length > 30) return;

    const p = location.pathname.toLowerCase();
    const onProduct = /product|inventory|stock/.test(p);
    const onOrder = /order|cancel|claim/.test(p);
    if (!onProduct && !onOrder) return;

    if (onOrder && /(취소\s*완료|취소\s*접수|취소\s*처리|주문\s*취소|입금전\s*취소|취소하기)/.test(txt)) {
      sendPing({ action_type: 'order_cancel' });
      return;
    }
    if (onProduct && /(상품\s*복사|복사\s*등록|복사하기)/.test(txt)) {
      sendPing({ action_type: 'product_copy' });
      return;
    }
    if (onProduct && /(재고\s*저장|재고\s*수정|재고\s*적용|수량\s*저장|일괄\s*수정|일괄\s*변경|변경\s*저장|저장|상품\s*수정|상품\s*등록)/.test(txt)) {
      if (/productregister/.test(p)) {
        const hasPno = new URLSearchParams(location.search).has('product_no');
        sendPing({ action_type: hasPno ? 'product_save' : 'product_register' });
      } else if (/inventory|stock/.test(p)) {
        sendPing({ action_type: 'inventory_save' });
      } else {
        sendPing({ action_type: 'product_save' });
      }
    }
  }, true);

  // 3. Tampermonkey menu commands & first-run inline setup pill (top window only)
  if (window === window.top) {
    function promptWorkerName() {
      const cur = getWorkerName();
      const input = prompt('재고 변동이력에 표시할 본인 이름(또는 PC 번호)을 입력하세요.\n(예: 홍길동 / 1번PC-김대리)', cur);
      if (input === null) return;
      const clean = input.trim();
      if (!clean) return alert('이름을 입력해 주세요.');
      setWorkerName(clean);
      const pill = document.getElementById('egaline-tm-worker-setup');
      if (pill) pill.remove();
      alert(`저장 완료! 이제 작업자가 "${clean}"(으)로 자동 기록됩니다. (PC ID: ${getPcId()})`);
    }

    function testConnection() {
      const name = getWorkerName();
      if (!name) return promptWorkerName();
      postToServer({ worker_name: name, worker_pc_id: getPcId(), test: true }, (ok, data) => {
        if (ok) alert(`✅ ${data?.message || '연결 정상!'} (PC ID: ${getPcId()})`);
        else alert(`❌ 연결 실패: ${data?.error || '응답 없음'}`);
      });
    }

    if (typeof GM_registerMenuCommand === 'function') {
      const cur = getWorkerName();
      GM_registerMenuCommand(`🏷️ 작업자 이름 설정/변경 (${cur || '미설정'})`, promptWorkerName);
      GM_registerMenuCommand('🔍 서버 연결 테스트', testConnection);
      GM_registerMenuCommand('📦 재고 변동이력 페이지 열기', () => window.open(HISTORY_URL, '_blank', 'noopener'));
    }

    function mountSetupPillIfUnset() {
      if (getWorkerName() || !document.body || document.getElementById('egaline-tm-worker-setup')) return;
      const box = document.createElement('div');
      box.id = 'egaline-tm-worker-setup';
      box.style.cssText = [
        'position:fixed', 'right:16px', 'bottom:16px', 'z-index:2147483647',
        'background:#ffffff', 'color:#16283d', 'border:2px solid #0f6b5f',
        'border-radius:12px', 'padding:12px 14px', 'font:13px/1.45 "Malgun Gothic",sans-serif',
        'box-shadow:0 10px 28px rgba(0,0,0,0.2)', 'width:310px'
      ].join(';');
      box.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">' +
        '<b>🏷️ 이가라인 작업자 이름 1회 설정</b>' +
        '<button type="button" id="egTmClose" style="border:none;background:none;font-size:16px;cursor:pointer;color:#64748b">×</button>' +
        '</div>' +
        '<div style="font-size:11px;color:#475569;margin-bottom:8px">본인 이름 또는 PC 번호를 1번만 입력해 주세요. (자동 업데이트 적용됨)</div>' +
        '<div style="display:flex;gap:6px">' +
        '<input type="text" id="egTmNameInput" maxlength="40" placeholder="예: 홍길동 / 1번PC" style="flex:1;padding:7px 9px;border:1px solid #cbd5e1;border-radius:7px;font:700 13px inherit" />' +
        '<button type="button" id="egTmSaveBtn" style="padding:7px 12px;border:none;border-radius:7px;background:#0f6b5f;color:#fff;font:700 12px inherit;cursor:pointer">저장</button>' +
        '</div>';
      document.body.appendChild(box);
      const inp = box.querySelector('#egTmNameInput');
      const save = () => {
        const val = (inp.value || '').trim();
        if (!val) { inp.focus(); return; }
        setWorkerName(val);
        box.remove();
        postToServer({ worker_name: val, worker_pc_id: getPcId(), test: true }, (ok) => {
          if (ok) console.log('[이가라인 작업자 태그] 설정 및 서버 연결 완료:', val);
        });
      };
      box.querySelector('#egTmSaveBtn').onclick = save;
      box.querySelector('#egTmClose').onclick = () => box.remove();
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', mountSetupPillIfUnset, { once: true });
    } else {
      mountSetupPillIfUnset();
    }
  }
})();
