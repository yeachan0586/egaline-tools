// ==UserScript==
// @name         카페24 재고관리 판매량 조회 (금일/전일/이번주/한달)
// @namespace    https://cafe24.com/
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/inventory.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/inventory.user.js
// @description  카페24 상품 재고 관리 페이지에서 상품별 금일, 전일, 이번주, 한달 판매량을 조회하여 테이블에 표시합니다.
// @author       Antigravity
// @match        *://*.cafe24.com/disp/admin/shop*/product/ManageStockManage*
// @match        *://*.cafe24.com/disp/admin/shop*/product/managestockmanage*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // 중복 실행 방지
  if (window.__C24_STOCK_SALES_INIT__) return;
  window.__C24_STOCK_SALES_INIT__ = true;

  const STORAGE_KEY = 'c24_stock_sales_prefs_v1';
  const CONCURRENCY = 4;
  const ROWS_PER_PAGE = 100;
  const MAX_PAGES_PER_PRODUCT = 20; // 상품당 최대 2,000건까지 페이지네이션 조회

  // 상태 저장소
  const state = {
    running: false,
    abortController: null,
    cache: new Map(), // productCode -> { items: [...], totalRows, truncated, fetchedAt, error }
    prefs: loadPrefs(),
    products: [], // [{ productCode, productNo, productName, firstTr, rows: [{ tr, itemCode, optionName }], cells: { today, yesterday, week, month } }]
  };

  function loadPrefs() {
    const defaults = {
      excludeCancelled: true, // 취소/반품/환불 제외
      includeUnpaid: false,   // 입금전(미결제) 포함 여부
      weekMode: 'this_week',  // 'this_week' (월~오늘) | 'last_7_days' (최근 7일)
      monthMode: 'last_1_month', // 'last_1_month' (최근 1개월) | 'this_month' (이번달 1일~오늘)
    };
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return { ...defaults, ...saved };
    } catch {
      return defaults;
    }
  }

  function savePrefs() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.prefs));
    } catch {
      // ignore storage errors
    }
  }

  // 날짜 유틸리티 (로컬 브라우저 시간 기준 YYYY-MM-DD)
  function formatDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function getDateRanges() {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    // 이번 주 월요일 (일요일=0 -> 6일 전, 월요일=1 -> 0일 전)
    const dayOfWeek = today.getDay();
    const diffToMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const thisWeekStart = new Date(today);
    thisWeekStart.setDate(thisWeekStart.getDate() - diffToMonday);

    // 최근 7일 (오늘 포함 7일: today - 6일 ~ today)
    const last7Start = new Date(today);
    last7Start.setDate(last7Start.getDate() - 6);

    // 최근 1개월 (카페24 '1개월' 버튼과 동일: 1달 전 같은 일자, 말일 보정)
    const last1MonthStart = new Date(today.getFullYear(), today.getMonth() - 1, today.getDate());
    if (last1MonthStart.getMonth() === today.getMonth()) {
      // 예: 3월 31일 -> 2월 28/29일
      last1MonthStart.setDate(0);
    }

    // 이번 달 1일
    const thisMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

    // 조회 시작일: 모든 기준을 포괄하는 가장 이른 날짜
    const earliest = new Date(
      Math.min(
        thisWeekStart.getTime(),
        last7Start.getTime(),
        last1MonthStart.getTime(),
        thisMonthStart.getTime()
      )
    );

    return {
      today: formatDate(today),
      yesterday: formatDate(yesterday),
      thisWeekStart: formatDate(thisWeekStart),
      last7Start: formatDate(last7Start),
      last1MonthStart: formatDate(last1MonthStart),
      thisMonthStart: formatDate(thisMonthStart),
      fetchStart: formatDate(earliest),
      fetchEnd: formatDate(today),
    };
  }

  function getShopNo() {
    const match = location.pathname.match(/\/disp\/admin\/shop(\d+)\//i);
    return match ? match[1] : '1';
  }

  // 스타일 주입
  function injectStyles() {
    if (document.getElementById('c24-sales-style')) return;
    const style = document.createElement('style');
    style.id = 'c24-sales-style';
    style.textContent = `
      .c24-sales-bar {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
        margin: 0;
        padding: 7px 12px;
        background: #f4f7ff;
        border: 1px solid #d5e0ff;
        border-bottom: none;
        font-size: 12px;
        line-height: 1.4;
      }
      .c24-sales-summary {
        margin-left: auto;
        font-size: 12px;
        color: #1e293b;
        background: #ffffff;
        border: 1px solid #cbd5e1;
        border-radius: 3px;
        padding: 3px 8px;
        font-variant-numeric: tabular-nums;
      }
      .c24-sales-summary strong { color: #1d4ed8; }
      .c24-sales-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 4px 10px;
        background: #2c62f6;
        color: #fff !important;
        border: 1px solid #1e50d8;
        border-radius: 3px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        text-decoration: none !important;
        transition: background 0.15s;
      }
      .c24-sales-btn:hover { background: #1d4ed8; }
      .c24-sales-btn:disabled { background: #94a3b8; border-color: #94a3b8; cursor: not-allowed; }
      .c24-sales-btn-stop {
        padding: 4px 8px;
        background: #ef4444;
        color: #fff !important;
        border: 1px solid #dc2626;
        border-radius: 3px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .c24-sales-btn-stop:hover { background: #dc2626; }
      .c24-sales-opt {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        color: #334155;
        cursor: pointer;
        user-select: none;
        margin: 0 2px;
      }
      .c24-sales-opt input[type="checkbox"] {
        margin: 0;
        cursor: pointer;
      }
      .c24-sales-select {
        height: 24px;
        padding: 0 4px;
        font-size: 11px;
        border: 1px solid #cbd5e1;
        border-radius: 3px;
        background: #fff;
        color: #1e293b;
      }
      .c24-sales-status {
        font-size: 11px;
        color: #1e40af;
        font-weight: 600;
        margin-left: 2px;
      }
      th.c24-sales-th {
        background: #eef3ff !important;
        color: #1e3a8a !important;
        font-weight: 700 !important;
        text-align: center !important;
        white-space: nowrap;
      }
      th.c24-sales-th small {
        display: block;
        font-weight: 400;
        font-size: 10px;
        color: #64748b;
        margin-top: 1px;
      }
      td.c24-sales-td {
        text-align: right !important;
        vertical-align: middle !important;
        background: #fafcff;
        font-variant-numeric: tabular-nums;
        padding: 6px 6px !important;
        white-space: nowrap;
      }
      td.c24-sales-td .c24-val {
        display: inline-block;
        font-weight: 700;
        font-size: 12px;
        color: #0f172a;
        cursor: pointer;
        text-decoration: none;
      }
      td.c24-sales-td .c24-val:hover {
        text-decoration: underline;
        color: #2563eb;
      }
      td.c24-sales-td .c24-val.is-zero {
        color: #94a3b8;
        font-weight: 400;
      }
      td.c24-sales-td .c24-val.is-hot {
        color: #dc2626;
      }
      td.c24-sales-td .c24-val.is-today {
        color: #2563eb;
      }
      td.c24-sales-td .c24-loading {
        color: #64748b;
        font-size: 11px;
      }
      td.c24-sales-td .c24-err {
        color: #dc2626;
        font-size: 11px;
        cursor: pointer;
      }
      .c24-row-query-btn {
        display: inline-block;
        margin-top: 3px;
        padding: 1px 6px;
        font-size: 11px;
        color: #1d4ed8;
        background: #eff6ff;
        border: 1px solid #bfdbfe;
        border-radius: 3px;
        cursor: pointer;
      }
      .c24-row-query-btn:hover {
        background: #dbeafe;
      }
      .c24-opt-badge {
        display: block;
        margin-top: 3px;
        padding: 2px 5px;
        font-size: 10px;
        line-height: 1.3;
        color: #1e40af;
        background: #eff6ff;
        border: 1px solid #dbeafe;
        border-radius: 3px;
        white-space: nowrap;
      }
      .c24-opt-badge span.zero { color: #94a3b8; }
    `;
    document.head.appendChild(style);
  }

  // 재고 테이블 탐색
  function findStockTable() {
    const chk = document.querySelector('table input.rowChk.eItemValueList');
    if (chk) return chk.closest('table');
    return document.querySelector('div.mBoard.gCell.gScroll > table.eChkTr') || document.querySelector('table.eChkTr');
  }

  // 삽입 위치 (총 재고량 뒤, 없으면 상품명 뒤, 없으면 맨 뒤) 계산
  function findInsertColIndex(table) {
    const ths = Array.from(table.querySelectorAll('thead tr:first-child th'));
    for (let i = 0; i < ths.length; i++) {
      const txt = ths[i].textContent.replace(/\s+/g, '');
      if (txt.includes('총재고량')) return i + 1;
    }
    for (let i = 0; i < ths.length; i++) {
      const txt = ths[i].textContent.replace(/\s+/g, '');
      if (txt.includes('상품명')) return i + 1;
    }
    return ths.length;
  }

  // 옵션명 텍스트 정규화 (매칭용)
  function normalizeOptionText(text) {
    return (text || '')
      .replace(/\s+/g, '')
      .replace(/[\/|,]+/g, '/')
      .toLowerCase()
      .trim();
  }

  // ManageStockManage 품목명 셀에서 순수 옵션명 추출
  function extractRowOptionName(tr, itemCode) {
    const chk = tr.querySelector('input.rowChk.eItemValueList');
    if (!chk) return '';
    const chkTd = chk.closest('td');
    const nameTd = chkTd ? chkTd.nextElementSibling : null;
    if (!nameTd) return '';

    // 클론해서 우리가 삽입한 배지나 input 제거 후 텍스트 추출
    const clone = nameTd.cloneNode(true);
    clone.querySelectorAll('.c24-opt-badge, input, script, style').forEach((el) => el.remove());
    let text = clone.textContent.trim();
    if (itemCode) {
      text = text.replace(new RegExp(`\\(${itemCode}\\)`, 'gi'), '').trim();
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (text === '-' || text === '') return '';
    return text;
  }

  // 테이블 파싱 및 4개 판매량 컬럼 주입
  function setupTableColumns(table) {
    const theadTr = table.querySelector('thead tr:first-child');
    const tbody = table.querySelector('tbody');
    if (!theadTr || !tbody) return false;

    const insertIdx = findInsertColIndex(table);
    const colgroup = table.querySelector('colgroup');

    // colgroup 업데이트
    if (colgroup) {
      const cols = Array.from(colgroup.children);
      const refCol = cols[insertIdx] || null;
      const widths = ['62px', '62px', '66px', '68px'];
      widths.forEach((w) => {
        const col = document.createElement('col');
        col.style.width = w;
        col.className = 'c24-sales-col';
        colgroup.insertBefore(col, refCol);
      });
    }

    // thead에 4개 헤더 삽입
    const ths = Array.from(theadTr.children);
    const refTh = ths[insertIdx] || null;
    const headerDefs = [
      { key: 'today', label: '금일', sub: '' },
      { key: 'yesterday', label: '전일', sub: '' },
      { key: 'week', label: '이번주', sub: '' },
      { key: 'month', label: '한달', sub: '' },
    ];
    headerDefs.forEach((def) => {
      const th = document.createElement('th');
      th.scope = 'col';
      th.className = 'c24-sales-th';
      th.dataset.salesCol = def.key;
      th.innerHTML = `${def.label}<small data-sales-sub="${def.key}"></small>`;
      theadTr.insertBefore(th, refTh);
    });
    updateHeaderSubLabels();

    // tbody 행들을 상품별로 그룹화 (rowspan 지원)
    const trs = Array.from(tbody.querySelectorAll('tr'));
    const productMap = new Map();
    const productList = [];

    trs.forEach((tr) => {
      const chk = tr.querySelector('input.rowChk.eItemValueList');
      if (!chk) return;
      const productCode = (chk.id || '').trim();
      const productNo = (chk.getAttribute('product_no') || '').trim();
      const itemCode = (chk.getAttribute('item_code') || '').trim();
      if (!productCode) return;

      const optionName = extractRowOptionName(tr, itemCode);
      const chkTd = chk.closest('td');
      const optionNameTd = chkTd ? chkTd.nextElementSibling : null;

      let group = productMap.get(productCode);
      if (!group) {
        const link = tr.querySelector('a.eProductDetail');
        const productName = link ? link.textContent.trim() : productCode;
        group = {
          productCode,
          productNo,
          productName,
          firstTr: tr,
          rows: [],
          cells: {},
        };
        productMap.set(productCode, group);
        productList.push(group);
      }

      group.rows.push({
        tr,
        itemCode,
        optionName,
        optionNameNorm: normalizeOptionText(optionName),
        optionNameTd,
      });
    });

    // 각 상품의 첫 번째 tr에 rowspan 적용된 4개 td 삽입 + 개별 조회 버튼 추가
    productList.forEach((group) => {
      const rowspan = group.rows.length;
      const firstTds = Array.from(group.firstTr.children);
      const refTd = firstTds[insertIdx] || null;

      ['today', 'yesterday', 'week', 'month'].forEach((key) => {
        const td = document.createElement('td');
        td.className = 'c24-sales-td';
        td.rowSpan = rowspan;
        td.dataset.productCode = group.productCode;
        td.dataset.salesKey = key;
        td.innerHTML = '<span class="c24-val is-zero">-</span>';
        group.firstTr.insertBefore(td, refTd);
        group.cells[key] = td;
      });

      // 상품명 아래에 개별 조회 미니 버튼 추가
      const goodsDiv = group.firstTr.querySelector('div.gGoods');
      if (goodsDiv) {
        const btnWrap = document.createElement('div');
        const miniBtn = document.createElement('button');
        miniBtn.type = 'button';
        miniBtn.className = 'c24-row-query-btn';
        miniBtn.textContent = '판매량 조회';
        miniBtn.title = `${group.productCode} 금일/전일/이번주/한달 판매량 조회`;
        miniBtn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          queryProducts([group], true);
        });
        btnWrap.appendChild(miniBtn);
        goodsDiv.appendChild(btnWrap);
      }
    });

    state.products = productList;
    return true;
  }

  function updateHeaderSubLabels() {
    const r = getDateRanges();
    const short = (s) => s.slice(5).replace('-', '/'); // MM/DD
    const map = {
      today: short(r.today),
      yesterday: short(r.yesterday),
      week:
        state.prefs.weekMode === 'this_week'
          ? `${short(r.thisWeekStart)}~`
          : `7일(${short(r.last7Start)}~)`,
      month:
        state.prefs.monthMode === 'last_1_month'
          ? `1개월(${short(r.last1MonthStart)}~)`
          : `이번달(${short(r.thisMonthStart)}~)`,
    };
    Object.entries(map).forEach(([k, txt]) => {
      const el = document.querySelector(`small[data-sales-sub="${k}"]`);
      if (el) el.textContent = txt;
    });
  }

  // 테이블 상단에 전용 판매량 조회 컨트롤 바 주입 (좁은 화면에서도 .gLeft/.gRight와 겹치지 않음)
  function setupToolbar(table) {
    if (document.getElementById('c24-sales-bar')) return;
    const board = table.closest('div.mBoard') || table;
    const parent = board.parentElement;
    if (!parent) return;

    const bar = document.createElement('div');
    bar.id = 'c24-sales-bar';
    bar.className = 'c24-sales-bar';

    // 조회 버튼
    const queryBtn = document.createElement('button');
    queryBtn.type = 'button';
    queryBtn.id = 'c24-sales-query-btn';
    queryBtn.className = 'c24-sales-btn';
    queryBtn.addEventListener('click', () => {
      const targets = getTargetProducts();
      queryProducts(targets, false);
    });

    // 중지 버튼
    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.id = 'c24-sales-stop-btn';
    stopBtn.className = 'c24-sales-btn-stop';
    stopBtn.textContent = '중지';
    stopBtn.style.display = 'none';
    stopBtn.addEventListener('click', () => {
      if (state.abortController) {
        state.abortController.abort();
      }
    });

    // 취소/반품 제외 체크박스
    const cancelLabel = document.createElement('label');
    cancelLabel.className = 'c24-sales-opt';
    cancelLabel.title = '취소완료/반품완료/환불/입금전취소 주문 수량을 제외합니다.';
    const cancelChk = document.createElement('input');
    cancelChk.type = 'checkbox';
    cancelChk.checked = state.prefs.excludeCancelled;
    cancelChk.addEventListener('change', () => {
      state.prefs.excludeCancelled = cancelChk.checked;
      savePrefs();
      rerenderAllCached();
    });
    cancelLabel.append(cancelChk, '취소/반품 제외');

    // 입금전 포함 체크박스
    const unpaidLabel = document.createElement('label');
    unpaidLabel.className = 'c24-sales-opt';
    unpaidLabel.title = '미결제(입금전) 주문을 판매량에 포함할지 선택합니다.';
    const unpaidChk = document.createElement('input');
    unpaidChk.type = 'checkbox';
    unpaidChk.checked = state.prefs.includeUnpaid;
    unpaidChk.addEventListener('change', () => {
      state.prefs.includeUnpaid = unpaidChk.checked;
      savePrefs();
      rerenderAllCached();
    });
    unpaidLabel.append(unpaidChk, '입금전 포함');

    // 이번주 기준 선택
    const weekSelect = document.createElement('select');
    weekSelect.className = 'c24-sales-select';
    weekSelect.title = '이번주 컬럼 집계 기준';
    weekSelect.innerHTML = `
      <option value="this_week">이번주(월~오늘)</option>
      <option value="last_7_days">최근 7일</option>
    `;
    weekSelect.value = state.prefs.weekMode;
    weekSelect.addEventListener('change', () => {
      state.prefs.weekMode = weekSelect.value;
      savePrefs();
      updateHeaderSubLabels();
      rerenderAllCached();
    });

    // 한달 기준 선택
    const monthSelect = document.createElement('select');
    monthSelect.className = 'c24-sales-select';
    monthSelect.title = '한달 컬럼 집계 기준';
    monthSelect.innerHTML = `
      <option value="last_1_month">최근 1개월</option>
      <option value="this_month">이번달(1일~오늘)</option>
    `;
    monthSelect.value = state.prefs.monthMode;
    monthSelect.addEventListener('change', () => {
      state.prefs.monthMode = monthSelect.value;
      savePrefs();
      updateHeaderSubLabels();
      rerenderAllCached();
    });

    // 진행 상태 텍스트
    const statusSpan = document.createElement('span');
    statusSpan.id = 'c24-sales-status';
    statusSpan.className = 'c24-sales-status';

    // 조회된 상품 합계 요약
    const summarySpan = document.createElement('span');
    summarySpan.id = 'c24-sales-summary';
    summarySpan.className = 'c24-sales-summary';
    summarySpan.style.display = 'none';

    bar.append(queryBtn, stopBtn, cancelLabel, unpaidLabel, weekSelect, monthSelect, statusSpan, summarySpan);
    parent.insertBefore(bar, board);

    updateQueryButtonLabel();

    // 체크박스 변경 감지 -> 버튼 라벨 실시간 갱신
    document.addEventListener('change', (e) => {
      if (e.target && (e.target.classList.contains('rowChk') || e.target.classList.contains('allChk'))) {
        setTimeout(updateQueryButtonLabel, 0);
      }
    });
    document.addEventListener('click', (e) => {
      if (e.target && e.target.closest('.eBindChk')) {
        setTimeout(updateQueryButtonLabel, 0);
      }
    });
  }

  function getCheckedProductCodes() {
    const set = new Set();
    document.querySelectorAll('input.rowChk.eItemValueList:checked').forEach((chk) => {
      if (chk.id) set.add(chk.id.trim());
    });
    return set;
  }

  function getTargetProducts() {
    const checked = getCheckedProductCodes();
    if (checked.size > 0) {
      return state.products.filter((p) => checked.has(p.productCode));
    }
    return state.products;
  }

  function updateQueryButtonLabel() {
    const btn = document.getElementById('c24-sales-query-btn');
    if (!btn) return;
    const checked = getCheckedProductCodes();
    if (checked.size > 0) {
      btn.textContent = `📊 선택 판매량 조회 (${checked.size}개)`;
    } else {
      btn.textContent = `📊 판매량 조회 (전체 ${state.products.length}개)`;
    }
  }

  function setStatus(text) {
    const el = document.getElementById('c24-sales-status');
    if (el) el.textContent = text;
  }

  // 주문 조회 URL 생성 (order_list_item.php)
  function buildOrderListUrl(productCode, startDate, endDate, page = 1, forPopup = false) {
    const shopNo = getShopNo();
    const [y1, m1, d1] = startDate.split('-');
    const [y2, m2, d2] = endDate.split('-');
    const params = new URLSearchParams();
    params.set('navi_hide', 'T');
    params.set('brefprd', 'T');
    params.set('realclick', 'T');
    params.set('searchStatusType', 'case');
    params.set('orderStatusPayment', forPopup && !state.prefs.includeUnpaid ? 'P' : 'all');
    params.set('orderSearchShipStatus', 'all');
    params.set('orderSearchCancelStatus', 'all');
    params.set('orderSearchExchangeStatus', 'all');
    params.set('orderSearchRefundStatus', 'all');
    params.append('orderStatus[]', 'all');
    params.set('orderStatusNotPayCancel', 'N');
    params.set('orderStatusCancel', 'N');
    params.set('orderStatusExchange', 'N');
    params.set('orderStatusReturn', 'N');
    params.set('orderStatusRefund', 'N');
    params.append('shop_no_order[]', shopNo);
    params.set('date_type', 'order_date');
    params.set('start_date', startDate);
    params.set('end_date', endDate);
    params.set('year1', y1);
    params.set('month1', m1);
    params.set('day1', d1);
    params.set('start_time', '00:00:00');
    params.set('year2', y2);
    params.set('month2', m2);
    params.set('day2', d2);
    params.set('end_time', '23:59:59');
    params.append('MSK[]', 'product_code');
    params.append('MSV[]', productCode);
    params.set('searchSorting', 'order_desc');
    params.set('rows', String(ROWS_PER_PAGE));
    params.set('page', String(page));
    return `${location.origin}/admin/php/shop${shopNo}/s_new/order_list_item.php?${params.toString()}`;
  }

  // order_list_item.php HTML 파싱 (rowspan 및 숨겨진 컬럼 완벽 대응)
  function parseOrderListHtml(html, expectedProductCode) {
    const doc = new DOMParser().parseFromString(html, 'text/html');

    // 총 건수 추출
    let totalCount = 0;
    const totalEl = doc.querySelector('div.mState .gLeft .total strong');
    if (totalEl) {
      totalCount = parseInt(totalEl.textContent.replace(/[^0-9]/g, ''), 10) || 0;
    }

    const table = doc.querySelector('table#searchResultList');
    if (!table) {
      return { totalCount, items: [] };
    }

    // thead 헤더 매핑 (숨겨진 th 포함 전체 인덱스 기준)
    const headerCells = Array.from(table.querySelectorAll('thead tr:first-child th'));
    const colIdx = {
      orderDate: -1,
      itemOrderNo: -1,
      productOpt: -1,
      qty: -1,
      payStatus: -1,
      orderStatus: -1,
    };

    headerCells.forEach((th, idx) => {
      const text = th.textContent.replace(/\s+/g, '');
      if (colIdx.orderDate === -1 && text.includes('주문일')) colIdx.orderDate = idx;
      if (colIdx.itemOrderNo === -1 && text.includes('품목별주문번호')) colIdx.itemOrderNo = idx;
      if (colIdx.productOpt === -1 && text.includes('상품명/옵션') && !text.includes('기본')) {
        colIdx.productOpt = idx;
      }
      if (colIdx.qty === -1 && text === '수량') colIdx.qty = idx;
      if (colIdx.payStatus === -1 && text.includes('결제상태')) colIdx.payStatus = idx;
      if (colIdx.orderStatus === -1 && text.includes('주문상태')) colIdx.orderStatus = idx;
    });

    const totalCols = headerCells.length;
    const activeSpans = new Array(totalCols).fill(null); // { remaining, cell }
    const items = [];

    const rows = Array.from(table.querySelectorAll('tbody tr'));
    for (const tr of rows) {
      // "검색된 주문내역이 없습니다." 등 빈 결과 행 건너뛰기
      if (tr.querySelector('td.empty') || tr.textContent.includes('검색된 주문내역이 없습니다')) {
        continue;
      }

      const rowCells = new Array(totalCols).fill(null);
      const tds = Array.from(tr.children).filter((el) => el.tagName === 'TD' || el.tagName === 'TH');
      let tdPtr = 0;

      for (let c = 0; c < totalCols; c++) {
        if (activeSpans[c] && activeSpans[c].remaining > 0) {
          rowCells[c] = activeSpans[c].cell;
          activeSpans[c].remaining -= 1;
          if (activeSpans[c].remaining <= 0) activeSpans[c] = null;
        } else if (tdPtr < tds.length) {
          const td = tds[tdPtr++];
          const cs = parseInt(td.getAttribute('colspan') || '1', 10) || 1;
          const rs = parseInt(td.getAttribute('rowspan') || '1', 10) || 1;
          for (let k = 0; k < cs && c + k < totalCols; k++) {
            rowCells[c + k] = td;
            if (rs > 1) {
              activeSpans[c + k] = { remaining: rs - 1, cell: td };
            }
          }
          c += cs - 1;
        }
      }

      // 주문일 추출 (첫 번째 YYYY-MM-DD = 주문일)
      const dateTd = colIdx.orderDate >= 0 ? rowCells[colIdx.orderDate] : null;
      const dateMatch = dateTd ? dateTd.textContent.match(/\d{4}-\d{2}-\d{2}/) : null;
      if (!dateMatch) continue;
      const orderDate = dateMatch[0];

      // 수량 추출
      const qtyTd = colIdx.qty >= 0 ? rowCells[colIdx.qty] : null;
      const qtyText = qtyTd ? qtyTd.textContent.replace(/[^0-9-]/g, '') : '';
      const qty = parseInt(qtyText, 10);
      if (Number.isNaN(qty)) continue;

      // 상품코드 검증 및 옵션명 추출
      const prodTd = colIdx.productOpt >= 0 ? rowCells[colIdx.productOpt] : null;
      let optionValues = [];
      if (prodTd) {
        const titleLink = prodTd.querySelector('a[href*="ProductRegister"], a[onclick*="ProductRegister"]');
        const titleText = (titleLink ? titleLink.textContent : prodTd.textContent) || '';
        if (expectedProductCode) {
          const upperTitle = titleText.toUpperCase();
          const upperExpected = expectedProductCode.toUpperCase();
          if (!upperTitle.includes(`(${upperExpected})`)) {
            const otherCodeMatch = upperTitle.match(/\((P[0-9A-Z]{7,})\)/);
            if (otherCodeMatch && otherCodeMatch[1] !== upperExpected) {
              continue;
            }
          }
        }
        const optLis = Array.from(prodTd.querySelectorAll('ul.etc li'));
        optionValues = optLis
          .map((li) => {
            const raw = li.textContent.trim();

            const colonIdx = raw.indexOf(':');
            if (colonIdx >= 0) return raw.slice(colonIdx + 1).trim();
            const eqIdx = raw.indexOf('=');
            if (eqIdx >= 0) return raw.slice(eqIdx + 1).trim();
            return raw;
          })
          .filter(Boolean);
      }

      const payStatus = colIdx.payStatus >= 0 && rowCells[colIdx.payStatus]
        ? rowCells[colIdx.payStatus].textContent.replace(/\s+/g, ' ').trim()
        : '';
      const orderStatus = colIdx.orderStatus >= 0 && rowCells[colIdx.orderStatus]
        ? rowCells[colIdx.orderStatus].textContent.replace(/\s+/g, ' ').trim()
        : '';

      items.push({
        orderDate,
        qty,
        payStatus,
        orderStatus,
        optionRaw: optionValues.join('/'),
        optionNorm: normalizeOptionText(optionValues.join('/')),
      });
    }

    return { totalCount, items };
  }

  // 단일 상품의 전체 기간 주문 데이터 조회 (페이지네이션 포함)
  async function fetchProductOrders(productCode, ranges, signal) {
    const allItems = [];
    let totalCount = 0;
    let truncated = false;

    const firstUrl = buildOrderListUrl(productCode, ranges.fetchStart, ranges.fetchEnd, 1);
    const firstHtml = await fetchWithRetry(firstUrl, signal);
    const firstParsed = parseOrderListHtml(firstHtml, productCode);
    totalCount = firstParsed.totalCount;
    allItems.push(...firstParsed.items);

    const totalPages = Math.ceil(totalCount / ROWS_PER_PAGE);
    const maxPages = Math.min(totalPages, MAX_PAGES_PER_PRODUCT);
    if (totalPages > MAX_PAGES_PER_PRODUCT) truncated = true;

    for (let page = 2; page <= maxPages; page++) {
      if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
      await new Promise((r) => setTimeout(r, 60));
      const url = buildOrderListUrl(productCode, ranges.fetchStart, ranges.fetchEnd, page);
      const html = await fetchWithRetry(url, signal);
      const parsed = parseOrderListHtml(html, productCode);
      allItems.push(...parsed.items);
    }

    return {
      items: allItems,
      totalCount,
      truncated,
      fetchedAt: Date.now(),
    };
  }

  async function fetchWithRetry(url, signal, retries = 1) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'GET',
          credentials: 'same-origin',
          signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (attempt >= retries) throw err;
        await new Promise((r) => setTimeout(r, 400));
      }
    }
    throw new Error('Fetch failed');
  }

  // 취소/반품/환불 여부 판별
  function isCancelledItem(item) {
    const s = `${item.orderStatus} ${item.payStatus}`;
    return /취소|반품|환불/.test(s);
  }

  // 미결제(입금전) 여부 판별
  function isUnpaidItem(item) {
    const p = item.payStatus || '';
    const o = item.orderStatus || '';
    return p.includes('미결제') || o.includes('입금전');
  }

  // 캐시된 주문 목록에서 금일/전일/이번주/한달 집계
  function aggregateProduct(group, data) {
    const r = getDateRanges();
    const weekStart = state.prefs.weekMode === 'this_week' ? r.thisWeekStart : r.last7Start;
    const monthStart = state.prefs.monthMode === 'last_1_month' ? r.last1MonthStart : r.thisMonthStart;

    const total = { today: 0, yesterday: 0, week: 0, month: 0 };
    const orderLines = { today: 0, yesterday: 0, week: 0, month: 0 };
    let excludedCancelQty = 0;
    let excludedUnpaidQty = 0;

    // 옵션별 집계 맵 (멀티 옵션 상품용)
    const optionAgg = new Map(); // optionNorm -> { label, today, yesterday, week, month }

    for (const item of data.items) {
      const cancelled = isCancelledItem(item);
      const unpaid = isUnpaidItem(item);

      if (state.prefs.excludeCancelled && cancelled) {
        if (item.orderDate >= monthStart && item.orderDate <= r.today) {
          excludedCancelQty += item.qty;
        }
        continue;
      }
      if (!state.prefs.includeUnpaid && unpaid) {
        if (item.orderDate >= monthStart && item.orderDate <= r.today) {
          excludedUnpaidQty += item.qty;
        }
        continue;
      }

      const d = item.orderDate;
      const inToday = d === r.today;
      const inYesterday = d === r.yesterday;
      const inWeek = d >= weekStart && d <= r.today;
      const inMonth = d >= monthStart && d <= r.today;

      if (inToday) { total.today += item.qty; orderLines.today += 1; }
      if (inYesterday) { total.yesterday += item.qty; orderLines.yesterday += 1; }
      if (inWeek) { total.week += item.qty; orderLines.week += 1; }
      if (inMonth) { total.month += item.qty; orderLines.month += 1; }

      if (item.optionNorm) {
        let entry = optionAgg.get(item.optionNorm);
        if (!entry) {
          entry = { label: item.optionRaw, today: 0, yesterday: 0, week: 0, month: 0 };
          optionAgg.set(item.optionNorm, entry);
        }
        if (inToday) entry.today += item.qty;
        if (inYesterday) entry.yesterday += item.qty;
        if (inWeek) entry.week += item.qty;
        if (inMonth) entry.month += item.qty;
      }
    }

    return {
      total,
      orderLines,
      excludedCancelQty,
      excludedUnpaidQty,
      optionAgg,
      ranges: {
        today: r.today,
        yesterday: r.yesterday,
        weekStart,
        monthStart,
        end: r.today,
      },
    };
  }

  // 테이블 셀 렌더링
  function renderProductResult(group) {
    const data = state.cache.get(group.productCode);
    if (!data) return;

    if (data.error) {
      ['today', 'yesterday', 'week', 'month'].forEach((k) => {
        const td = group.cells[k];
        if (!td) return;
        td.innerHTML = '';
        const span = document.createElement('span');
        span.className = 'c24-err';
        span.title = `${data.error} (클릭하여 재시도)`;
        span.textContent = '오류';
        span.addEventListener('click', () => queryProducts([group], true));
        td.appendChild(span);
      });
      return;
    }

    const agg = aggregateProduct(group, data);
    const suffix = data.truncated ? '+' : '';

    const tooltipLines = [
      `[${group.productCode}] ${group.productName}`,
      `• 금일 (${agg.ranges.today}): ${agg.total.today.toLocaleString()}개 (${agg.orderLines.today}건)`,
      `• 전일 (${agg.ranges.yesterday}): ${agg.total.yesterday.toLocaleString()}개 (${agg.orderLines.yesterday}건)`,
      `• 이번주 (${agg.ranges.weekStart} ~ ${agg.ranges.end}): ${agg.total.week.toLocaleString()}개 (${agg.orderLines.week}건)`,
      `• 한달 (${agg.ranges.monthStart} ~ ${agg.ranges.end}): ${agg.total.month.toLocaleString()}개${suffix} (${agg.orderLines.month}건)`,
    ];
    if (agg.excludedCancelQty > 0) {
      tooltipLines.push(`• 제외된 취소/반품 수량(한달): ${agg.excludedCancelQty.toLocaleString()}개`);
    }
    if (agg.excludedUnpaidQty > 0) {
      tooltipLines.push(`• 제외된 입금전 수량(한달): ${agg.excludedUnpaidQty.toLocaleString()}개`);
    }
    if (data.truncated) {
      tooltipLines.push(`※ 최대 ${MAX_PAGES_PER_PRODUCT * ROWS_PER_PAGE}건까지만 집계되었습니다.`);
    }
    tooltipLines.push('(클릭하면 전체 주문 조회 팝업 열기)');
    const tooltip = tooltipLines.join('\n');

    const popupRanges = {
      today: [agg.ranges.today, agg.ranges.today],
      yesterday: [agg.ranges.yesterday, agg.ranges.yesterday],
      week: [agg.ranges.weekStart, agg.ranges.end],
      month: [agg.ranges.monthStart, agg.ranges.end],
    };

    ['today', 'yesterday', 'week', 'month'].forEach((key) => {
      const td = group.cells[key];
      if (!td) return;
      const val = agg.total[key];
      const cls = ['c24-val'];
      if (val === 0) cls.push('is-zero');
      else if (key === 'today') cls.push('is-today');
      else if (key === 'month' && val >= 50) cls.push('is-hot');

      const [pStart, pEnd] = popupRanges[key];
      const popupUrl = buildOrderListUrl(group.productCode, pStart, pEnd, 1, true);

      td.innerHTML = '';
      const a = document.createElement('a');
      a.href = popupUrl;
      a.target = '_blank';
      a.rel = 'noopener';
      a.className = cls.join(' ');
      a.title = tooltip;
      a.textContent = `${val.toLocaleString()}${key === 'month' ? suffix : ''}`;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        window.open(popupUrl, `c24_order_${group.productCode}`, 'width=1200,height=820,scrollbars=yes,resizable=yes');
      });
      td.appendChild(a);
    });

    // 멀티 옵션 상품인 경우 각 품목명 아래에 옵션별 판매량 배지 표시
    if (group.rows.length > 1) {
      group.rows.forEach((row) => {
        if (!row.optionNameTd) return;
        const oldBadge = row.optionNameTd.querySelector('.c24-opt-badge');
        if (oldBadge) oldBadge.remove();

        if (!row.optionNameNorm) return;
        let matched = agg.optionAgg.get(row.optionNameNorm);
        // 정확히 일치하지 않을 경우, 짧은 사이즈 코드(S/M/L 등) 오매칭 방지를 위해 길이 3 이상일 때만 포함 매칭
        if (!matched && row.optionNameNorm.length >= 3) {
          for (const [k, v] of agg.optionAgg.entries()) {
            if (k.length >= 3 && (k.includes(row.optionNameNorm) || row.optionNameNorm.includes(k))) {
              matched = v;
              break;
            }
          }
        }
        const o = matched || { today: 0, yesterday: 0, week: 0, month: 0 };
        const badge = document.createElement('span');
        badge.className = 'c24-opt-badge';
        const fmt = (n) => (n === 0 ? `<span class="zero">0</span>` : `<strong>${n.toLocaleString()}</strong>`);
        badge.innerHTML = `금 ${fmt(o.today)} · 전 ${fmt(o.yesterday)} · 주 ${fmt(o.week)} · 월 ${fmt(o.month)}`;
        badge.title = `${row.optionName}\n금일 ${o.today} / 전일 ${o.yesterday} / 이번주 ${o.week} / 한달 ${o.month}`;
        row.optionNameTd.appendChild(badge);
      });
    }
  }

  function renderProductLoading(group) {
    ['today', 'yesterday', 'week', 'month'].forEach((key) => {
      const td = group.cells[key];
      if (td) td.innerHTML = '<span class="c24-loading">...</span>';
    });
  }

  function updateSummaryBar() {
    const el = document.getElementById('c24-sales-summary');
    if (!el) return;
    let counted = 0;
    const sum = { today: 0, yesterday: 0, week: 0, month: 0 };
    state.products.forEach((group) => {
      const data = state.cache.get(group.productCode);
      if (!data || data.error) return;
      const agg = aggregateProduct(group, data);
      sum.today += agg.total.today;
      sum.yesterday += agg.total.yesterday;
      sum.week += agg.total.week;
      sum.month += agg.total.month;
      counted++;
    });
    if (counted === 0) {
      el.style.display = 'none';
      return;
    }
    el.style.display = 'inline-block';
    el.innerHTML = `조회 합계(${counted}개): 금일 <strong>${sum.today.toLocaleString()}</strong> · 전일 <strong>${sum.yesterday.toLocaleString()}</strong> · 이번주 <strong>${sum.week.toLocaleString()}</strong> · 한달 <strong>${sum.month.toLocaleString()}</strong>`;
  }

  function rerenderAllCached() {
    state.products.forEach((group) => {
      if (state.cache.has(group.productCode)) {
        renderProductResult(group);
      }
    });
    updateSummaryBar();
  }

  // 배치 조회 실행 (워커 풀 병렬 처리)
  async function queryProducts(targetGroups, forceRefresh = false) {
    if (!targetGroups || targetGroups.length === 0) {
      setStatus('조회할 상품이 없습니다.');
      return;
    }
    if (state.running) {
      // 개별 버튼 클릭 시 실행 중이면 무시하지 않고 안내
      setStatus('이미 조회가 진행 중입니다.');
      return;
    }

    state.running = true;
    state.abortController = new AbortController();
    const signal = state.abortController.signal;

    const queryBtn = document.getElementById('c24-sales-query-btn');
    const stopBtn = document.getElementById('c24-sales-stop-btn');
    if (queryBtn) queryBtn.disabled = true;
    if (stopBtn) stopBtn.style.display = 'inline-block';

    const ranges = getDateRanges();
    const startTime = performance.now();
    let doneCount = 0;
    let errCount = 0;
    const total = targetGroups.length;

    // 조회 대상 로딩 표시 (모두 이미 캐시된 상태에서 다시 클릭하면 최신 데이터로 새로고침)
    const allAlreadyCached =
      !forceRefresh &&
      targetGroups.every((g) => state.cache.has(g.productCode) && !state.cache.get(g.productCode).error);
    const shouldForce = forceRefresh || allAlreadyCached;

    const queue = [];
    for (const group of targetGroups) {
      if (!shouldForce && state.cache.has(group.productCode) && !state.cache.get(group.productCode).error) {
        renderProductResult(group);
        doneCount++;
      } else {
        renderProductLoading(group);
        queue.push(group);
      }
    }

    setStatus(`조회 중... (${doneCount}/${total})`);

    let cursor = 0;
    async function worker() {
      while (cursor < queue.length) {
        if (signal.aborted) return;
        const group = queue[cursor++];
        try {
          const result = await fetchProductOrders(group.productCode, ranges, signal);
          state.cache.set(group.productCode, result);
          renderProductResult(group);
          updateSummaryBar();
        } catch (err) {
          if (err && err.name === 'AbortError') {
            ['today', 'yesterday', 'week', 'month'].forEach((k) => {
              const td = group.cells[k];
              if (td && td.querySelector('.c24-loading')) {
                td.innerHTML = '<span class="c24-val is-zero">-</span>';
              }
            });
            return;
          }
          errCount++;
          state.cache.set(group.productCode, { error: err ? err.message : '요청 실패' });
          renderProductResult(group);
        } finally {
          if (!signal.aborted) {
            doneCount++;
            setStatus(`조회 중... (${doneCount}/${total})`);
          }
        }
      }
    }

    const workerCount = Math.min(CONCURRENCY, Math.max(1, queue.length));
    const workers = Array.from({ length: workerCount }, () => worker());
    await Promise.all(workers);

    const elapsed = ((performance.now() - startTime) / 1000).toFixed(1);
    if (signal.aborted) {
      // 아직 시작하지 못해 로딩(...) 상태로 남은 셀 정리
      queue.forEach((group) => {
        ['today', 'yesterday', 'week', 'month'].forEach((k) => {
          const td = group.cells[k];
          if (td && td.querySelector('.c24-loading')) {
            td.innerHTML = '<span class="c24-val is-zero">-</span>';
          }
        });
      });
      setStatus(`중지됨 (${doneCount}/${total} 완료)`);
    } else if (errCount > 0) {
      setStatus(`완료 (${doneCount - errCount}/${total} 성공, ${errCount} 실패, ${elapsed}초)`);
    } else {
      setStatus(`완료 (${total}개 상품, ${elapsed}초)`);
    }

    state.running = false;
    state.abortController = null;
    if (queryBtn) queryBtn.disabled = false;
    if (stopBtn) stopBtn.style.display = 'none';
  }

  // 초기화
  function init() {
    const table = findStockTable();
    if (!table) return;
    injectStyles();
    if (!setupTableColumns(table)) return;
    setupToolbar(table);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
