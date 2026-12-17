// ==UserScript==
// @name         Flow 할 일 엑셀 일괄 붙여넣기 (Flow Todo Bulk Paste)
// @namespace    https://flow.team/
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/flow.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/flow.user.js
// @description  플로우(flow.team) 할 일 작성 시 엑셀에서 복사한 여러 행을 한 번에 할 일 리스트로 자동 입력합니다.
// @author       Antigravity
// @match        https://flow.team/*
// @match        https://*.flow.team/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const ROOT_ID = 'flow-bulk-todo-root';
  const MAX_LEN_DEFAULT = 60;

  // 사용자 설정 (Tampermonkey 저장소 또는 localStorage)
  const DEFAULT_SETTINGS = {
    colJoiner: ' ',      // 엑셀 여러 열 복사 시 연결 문자: ' ', '/', ' - ', ''
    skipEmpty: true,     // 빈 줄 자동 제외
    dedupe: false,       // 중복 항목 제거
    autoTruncate: true,  // 60자 초과 시 자동 자르기
    delayMs: 40,         // 항목 간 입력 지연 (ms)
    autoPasteEnabled: true, // 할 일 입력칸에서 Ctrl+V 시 자동 일괄 입력
  };

  function loadSettings() {
    try {
      const raw = typeof GM_getValue === 'function'
        ? GM_getValue('settings', null)
        : localStorage.getItem('flow_bulk_todo_settings');
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return { ...DEFAULT_SETTINGS, ...parsed };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(settings) {
    try {
      const serialized = JSON.stringify(settings);
      if (typeof GM_setValue === 'function') {
        GM_setValue('settings', serialized);
      } else {
        localStorage.setItem('flow_bulk_todo_settings', serialized);
      }
    } catch {
      // ignore storage errors
    }
  }

  let settings = loadSettings();
  let isRunning = false;
  let cancelRequested = false;
  let lastFocusedTodoInput = null;
  let modalOpen = false;

  // -----------------------------
  // 1. 엑셀 TSV / 멀티라인 텍스트 파서
  // -----------------------------
  function parseTSVRaw(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    let atFieldStart = true;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (atFieldStart && ch === '"') {
          inQuotes = true;
          atFieldStart = false;
        } else if (ch === '\t') {
          row.push(field);
          field = '';
          atFieldStart = true;
        } else if (ch === '\r' && next === '\n') {
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
          atFieldStart = true;
          i++;
        } else if (ch === '\n' || ch === '\r') {
          row.push(field);
          rows.push(row);
          row = [];
          field = '';
          atFieldStart = true;
        } else {
          field += ch;
          atFieldStart = false;
        }
      }
    }

    // 따옴표가 닫히지 않은 일반 텍스트인 경우 단순 줄바꿈 파싱으로 폴백
    if (inQuotes) {
      return text.split(/\r?\n/).map((line) => line.split('\t'));
    }

    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  function parseExcelLines(rawText, opts = settings) {
    if (!rawText) return [];
    const matrix = parseTSVRaw(rawText);
    const seen = new Set();
    const result = [];

    for (const cells of matrix) {
      const cleanedCells = cells
        .map((c) => c.replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').trim())
        .filter((c) => c.length > 0);

      const line = cleanedCells.join(opts.colJoiner).trim();
      if (opts.skipEmpty && !line) continue;
      if (opts.dedupe) {
        if (seen.has(line)) continue;
        seen.add(line);
      }
      result.push(line);
    }
    return result;
  }

  // -----------------------------
  // 2. Flow 할 일 입력칸 탐색 & 판별
  // -----------------------------
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isEditableTextElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest(`#${ROOT_ID}`)) return false;
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const type = (el.type || 'text').toLowerCase();
      return (type === 'text' || type === 'search' || type === '') && !el.disabled && !el.readOnly;
    }
    if (tag === 'TEXTAREA') {
      return !el.disabled && !el.readOnly;
    }
    if (el.isContentEditable) return true;
    return false;
  }

  function getPlaceholder(el) {
    return (
      el.getAttribute('placeholder') ||
      el.getAttribute('data-placeholder') ||
      el.getAttribute('aria-label') ||
      ''
    ).trim();
  }

  function isExcludedPlaceholder(ph) {
    return /제목|검색|댓글|줄바꿈|내용을|담당자|프로젝트|비밀번호|이메일|아이디|날짜|마감|기간|YYYY/i.test(ph);
  }

  function isTodoInput(el) {
    if (!isEditableTextElement(el)) return false;
    const ph = getPlaceholder(el);
    if (isExcludedPlaceholder(ph)) return false;

    // Flow 할 일 입력창 대표 placeholder: "할 일 추가 (Enter 또는 Tab) / 최대 60자"
    if (/할\s*일|to-?do/i.test(ph)) return true;

    // placeholder가 비어있거나 다를 때, 주변 todo 컨테이너 확인
    const todoContainer = el.closest(
      '[class*="todo" i], [id*="todo" i], [data-type*="todo" i], [class*="checkList" i]'
    );
    if (todoContainer && el.tagName === 'INPUT') {
      return true;
    }
    return false;
  }

  function findAllVisibleTodoInputs(scope = document) {
    const candidates = scope.querySelectorAll(
      'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), textarea, [contenteditable="true"]'
    );
    const list = [];
    for (const el of candidates) {
      if (isTodoInput(el) && isVisible(el)) {
        list.push(el);
      }
    }
    return list;
  }

  function findTodoContainer(el) {
    return (
      el.closest(
        '[role="dialog"], [class*="modal" i], [class*="layer" i], [class*="popup" i], [class*="write" i], form'
      ) || document
    );
  }

  function getSiblingTodoInputs(container, refEl) {
    const baseList = findAllVisibleTodoInputs(container);
    if (baseList.length > 0) return baseList;

    // fallback: refEl과 같은 태그/클래스를 가진 visible 입력칸
    const selector = refEl.tagName.toLowerCase();
    const all = Array.from(container.querySelectorAll(selector)).filter(
      (el) => isEditableTextElement(el) && isVisible(el) && !isExcludedPlaceholder(getPlaceholder(el))
    );
    if (refEl.className) {
      const sameClass = all.filter((el) => el.className === refEl.className);
      if (sameClass.length > 0) return sameClass;
    }
    return all;
  }

  function getElementValue(el) {
    if (!el) return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      return el.value || '';
    }
    return (el.innerText || el.textContent || '').replace(/\u200B/g, '');
  }

  function setElementValue(el, value) {
    el.focus();
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const proto = el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      const prevValue = el.value;

      if (setter) {
        setter.call(el, value);
      } else {
        el.value = value;
      }

      if (el._valueTracker) {
        el._valueTracker.setValue(prevValue);
      }

      try {
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          data: value,
          inputType: 'insertText',
        }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.textContent = value;
      try {
        el.dispatchEvent(new InputEvent('input', {
          bubbles: true,
          cancelable: true,
          data: value,
          inputType: 'insertText',
        }));
      } catch {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  }

  function createKeyEvent(type, key, code, keyCode) {
    const ev = new KeyboardEvent(type, {
      key,
      code,
      keyCode,
      which: keyCode,
      charCode: type === 'keypress' ? keyCode : 0,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
    if (ev.keyCode !== keyCode) {
      Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
    }
    if (ev.which !== keyCode) {
      Object.defineProperty(ev, 'which', { get: () => keyCode });
    }
    return ev;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // -----------------------------
  // 3. 핵심 엔진: 할 일 한 줄씩 자동 입력 + Enter 반복
  // -----------------------------
  function detectNextInput(currentEl, container, prevInputs, refEl) {
    const active = document.activeElement;

    // 1) 포커스가 새로운 빈 입력칸으로 자동 이동된 경우 (행 추가 방식)
    if (
      active &&
      active !== currentEl &&
      isEditableTextElement(active) &&
      !isExcludedPlaceholder(getPlaceholder(active)) &&
      getElementValue(active).trim() === ''
    ) {
      const stayedFilled = currentEl.isConnected && getElementValue(currentEl).trim() !== '';
      return {
        nextEl: active,
        needsEnterOnLast: !stayedFilled,
      };
    }

    // 2) 같은 입력칸이 비워진 경우 (단일 입력창 제출 방식)
    if (currentEl.isConnected && getElementValue(currentEl).trim() === '') {
      return {
        nextEl: currentEl,
        needsEnterOnLast: true,
      };
    }

    // 3) DOM에 새로운 빈 할 일 입력칸이 추가된 경우 (포커스 이동이 지연/누락된 경우 포함)
    const currInputs = getSiblingTodoInputs(container, refEl);
    const addedEmpty = currInputs.find(
      (inp) => !prevInputs.includes(inp) && getElementValue(inp).trim() === ''
    );
    if (addedEmpty) {
      const stayedFilled = currentEl.isConnected && getElementValue(currentEl).trim() !== '';
      addedEmpty.focus();
      return {
        nextEl: addedEmpty,
        needsEnterOnLast: !stayedFilled,
      };
    }

    // 4) 기존 입력칸이 DOM에서 제거/교체된 경우
    if (!currentEl.isConnected) {
      const lastEmpty = [...currInputs].reverse().find((inp) => getElementValue(inp).trim() === '');
      if (lastEmpty) {
        lastEmpty.focus();
        return {
          nextEl: lastEmpty,
          needsEnterOnLast: true,
        };
      }
    }

    return null;
  }

  async function triggerAdvance(currentEl, container, refEl, preferredKey = 'Enter') {
    const prevInputs = getSiblingTodoInputs(container, refEl);

    const runKeySequence = async (keyName) => {
      const isTab = keyName === 'Tab';
      const key = isTab ? 'Tab' : 'Enter';
      const code = isTab ? 'Tab' : 'Enter';
      const keyCode = isTab ? 9 : 13;

      currentEl.focus();
      currentEl.dispatchEvent(createKeyEvent('keydown', key, code, keyCode));
      await sleep(20);

      let found = detectNextInput(currentEl, container, prevInputs, refEl);
      if (found) return { ...found, usedKey: keyName };

      if (!isTab) {
        currentEl.dispatchEvent(createKeyEvent('keypress', key, code, keyCode));
      }
      currentEl.dispatchEvent(createKeyEvent('keyup', key, code, keyCode));

      const deadline = Date.now() + 700;
      while (Date.now() < deadline) {
        if (cancelRequested) return null;
        found = detectNextInput(currentEl, container, prevInputs, refEl);
        if (found) return { ...found, usedKey: keyName };
        await sleep(25);
      }
      return null;
    };

    let result = await runKeySequence(preferredKey);
    if (!result && !cancelRequested) {
      // Enter로 반응하지 않으면 Flow가 지원하는 Tab 키로 재시도
      const fallbackKey = preferredKey === 'Enter' ? 'Tab' : 'Enter';
      result = await runKeySequence(fallbackKey);
    }
    return result;
  }

  async function runBulkInsert(rawLines, targetInput) {
    if (isRunning) {
      showToast('이미 할 일 일괄 입력이 진행 중입니다.', 'warn');
      return;
    }
    if (!rawLines || rawLines.length === 0) {
      showToast('입력할 항목이 없습니다.', 'warn');
      return;
    }

    let currentEl = targetInput;
    if (!currentEl || !currentEl.isConnected) {
      const inputs = findAllVisibleTodoInputs();
      currentEl = inputs.find((inp) => getElementValue(inp).trim() === '') || inputs[inputs.length - 1];
    }
    if (!currentEl) {
      showToast('할 일 입력칸을 찾을 수 없습니다. "게시물 작성 > 할 일" 탭을 열어주세요.', 'error');
      return;
    }

    const container = findTodoContainer(currentEl);
    const maxLenAttr = currentEl.maxLength > 0 ? currentEl.maxLength : MAX_LEN_DEFAULT;
    const maxLen = Math.min(maxLenAttr, MAX_LEN_DEFAULT);

    // 60자 초과 처리
    let truncatedCount = 0;
    const lines = rawLines.map((line) => {
      if (settings.autoTruncate && line.length > maxLen) {
        truncatedCount++;
        return line.slice(0, maxLen);
      }
      return line;
    });

    isRunning = true;
    cancelRequested = false;

    const total = lines.length;
    let inserted = 0;
    let preferredKey = 'Enter';
    let needsEnterOnLast = null;

    showProgressHUD(0, total, lines[0]);

    try {
      // 시작 입력칸에 이미 텍스트가 있다면 Enter 한 번 쳐서 새 빈 줄 확보 (모달에서 실행한 경우 등)
      if (getElementValue(currentEl).trim() !== '' && currentEl !== document.activeElement) {
        const prep = await triggerAdvance(currentEl, container, currentEl, preferredKey);
        if (prep && prep.nextEl) {
          currentEl = prep.nextEl;
          preferredKey = prep.usedKey;
          needsEnterOnLast = prep.needsEnterOnLast;
        }
      }

      for (let i = 0; i < total; i++) {
        if (cancelRequested) break;

        const text = lines[i];
        updateProgressHUD(i + 1, total, text);

        try {
          currentEl.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        } catch {
          // ignore
        }

        setElementValue(currentEl, text);
        inserted++;

        await sleep(Math.max(15, Number(settings.delayMs) || 40));

        const isLast = i === total - 1;
        if (!isLast) {
          const advanced = await triggerAdvance(currentEl, container, currentEl, preferredKey);
          if (cancelRequested) break;

          if (!advanced || !advanced.nextEl) {
            showToast(
              `⚠️ ${inserted}번째 항목 이후 다음 할 일 칸을 찾지 못해 중단했습니다.`,
              'warn'
            );
            break;
          }

          currentEl = advanced.nextEl;
          preferredKey = advanced.usedKey;
          if (needsEnterOnLast === null) {
            needsEnterOnLast = advanced.needsEnterOnLast;
          }
        } else if (needsEnterOnLast === true) {
          // 단일 입력창 방식인 경우 마지막 항목도 Enter로 확정
          await triggerAdvance(currentEl, container, currentEl, preferredKey);
        }
      }

      if (cancelRequested) {
        showToast(`⏹ 중지됨 (${inserted} / ${total}개 입력 완료)`, 'warn');
      } else if (inserted === total) {
        const extra = truncatedCount > 0 ? ` (60자 초과 ${truncatedCount}건 자동 자름)` : '';
        showToast(`✅ ${inserted}개 할 일 입력 완료!${extra}`, 'success');
      }
    } catch (err) {
      console.error('[Flow Todo Bulk Paste] Error:', err);
      showToast(`❌ 오류 발생: ${err.message || err}`, 'error');
    } finally {
      isRunning = false;
      cancelRequested = false;
      hideProgressHUD();
    }
  }

  // -----------------------------
  // 4. 직접 붙여넣기 (Ctrl+V) 가로채기
  // -----------------------------
  document.addEventListener('focusin', (e) => {
    if (isTodoInput(e.target)) {
      lastFocusedTodoInput = e.target;
    }
  }, true);

  document.addEventListener('paste', (e) => {
    if (!settings.autoPasteEnabled || isRunning || modalOpen) return;

    const target = e.target;
    if (!isTodoInput(target)) return;

    const clipboardText = (e.clipboardData || window.clipboardData)?.getData('text/plain');
    if (!clipboardText) return;

    // 줄바꿈이 없는 단일 줄이면 Flow 기본 붙여넣기 유지
    if (!/[\r\n]/.test(clipboardText)) return;

    const lines = parseExcelLines(clipboardText, settings);
    if (lines.length <= 1) return;

    // 여러 행인 경우 기본 붙여넣기 차단 후 일괄 입력 실행
    e.preventDefault();
    e.stopImmediatePropagation();

    // 기존 입력값이 있고 전체 선택이 아닌 경우, 첫 줄을 기존 텍스트와 자연스럽게 병합
    const existing = getElementValue(target);
    let finalLines = lines;
    if (existing.trim() !== '' && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
      const start = target.selectionStart ?? existing.length;
      const end = target.selectionEnd ?? existing.length;
      const isAllSelected = start === 0 && end === existing.length;
      if (!isAllSelected) {
        const before = existing.slice(0, start);
        const after = existing.slice(end);
        finalLines = [...lines];
        finalLines[0] = before + finalLines[0];
        if (after) {
          finalLines[finalLines.length - 1] += after;
        }
      }
    }

    runBulkInsert(finalLines, target);
  }, true);

  // ESC로 실행 중 즉시 중지 / Alt+Shift+V로 도우미 창 열기
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (isRunning) {
        cancelRequested = true;
      } else if (modalOpen) {
        closeBulkModal();
      }
    } else if (e.altKey && e.shiftKey && (e.key === 'V' || e.key === 'v')) {
      e.preventDefault();
      openBulkModal();
    }
  }, true);

  // -----------------------------
  // 5. UI (플로팅 버튼, 미리보기 모달, 진행률 HUD, 토스트)
  // -----------------------------
  let rootEl = null;
  let fabBtn = null;
  let hudEl = null;
  let toastContainer = null;
  let modalOverlay = null;

  function ensureRoot() {
    if (rootEl && rootEl.isConnected) return rootEl;

    if (!document.getElementById(`${ROOT_ID}-style`)) {
      const style = document.createElement('style');
      style.id = `${ROOT_ID}-style`;
      style.textContent = `
      #${ROOT_ID} {
        font-family: -apple-system, BlinkMacSystemFont, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif;
        font-size: 13px;
        color: #1f2329;
      }
      #${ROOT_ID} * {
        box-sizing: border-box;
      }
      .fbt-fab {
        position: fixed;
        right: 92px;
        bottom: 24px;
        z-index: 2147483000;
        display: none;
        align-items: center;
        gap: 6px;
        padding: 10px 16px;
        background: #5b40f5;
        color: #fff;
        border: none;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: 0 6px 18px rgba(91, 64, 245, 0.35);
        transition: transform 0.15s ease, background 0.15s ease;
      }
      .fbt-fab:hover {
        background: #4a2fe0;
        transform: translateY(-1px);
      }
      .fbt-fab.visible {
        display: inline-flex;
      }
      .fbt-hud {
        position: fixed;
        top: 18px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483002;
        min-width: 340px;
        max-width: 480px;
        background: #1d2129;
        color: #fff;
        border-radius: 12px;
        padding: 14px 16px;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.28);
        display: none;
      }
      .fbt-hud.visible {
        display: block;
      }
      .fbt-hud-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-bottom: 8px;
      }
      .fbt-hud-title {
        font-weight: 700;
        font-size: 13px;
      }
      .fbt-hud-stop {
        background: #ef4444;
        color: #fff;
        border: none;
        border-radius: 6px;
        padding: 4px 10px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .fbt-hud-stop:hover {
        background: #dc2626;
      }
      .fbt-hud-item {
        font-size: 12px;
        color: #cbd5e1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        margin-bottom: 8px;
      }
      .fbt-hud-bar-bg {
        width: 100%;
        height: 6px;
        background: rgba(255, 255, 255, 0.16);
        border-radius: 999px;
        overflow: hidden;
      }
      .fbt-hud-bar-fill {
        height: 100%;
        width: 0%;
        background: #818cf8;
        transition: width 0.1s linear;
      }
      .fbt-toast-wrap {
        position: fixed;
        top: 20px;
        right: 20px;
        z-index: 2147483003;
        display: flex;
        flex-direction: column;
        gap: 8px;
        pointer-events: none;
      }
      .fbt-toast {
        padding: 11px 16px;
        border-radius: 10px;
        color: #fff;
        font-weight: 600;
        font-size: 13px;
        box-shadow: 0 8px 20px rgba(0, 0, 0, 0.2);
        pointer-events: auto;
        animation: fbt-fade-in 0.18s ease;
      }
      .fbt-toast.success { background: #16a34a; }
      .fbt-toast.warn { background: #d97706; }
      .fbt-toast.error { background: #dc2626; }
      @keyframes fbt-fade-in {
        from { opacity: 0; transform: translateY(-6px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .fbt-overlay {
        position: fixed;
        inset: 0;
        z-index: 2147483001;
        background: rgba(15, 23, 42, 0.48);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
      }
      .fbt-overlay.visible {
        display: flex;
      }
      .fbt-modal {
        width: 100%;
        max-width: 600px;
        max-height: 88vh;
        background: #fff;
        border-radius: 14px;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      .fbt-modal-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 15px 20px;
        border-bottom: 1px solid #e5e7eb;
      }
      .fbt-modal-title {
        font-size: 15px;
        font-weight: 700;
        color: #111827;
      }
      .fbt-modal-close {
        background: transparent;
        border: none;
        font-size: 20px;
        line-height: 1;
        color: #6b7280;
        cursor: pointer;
        padding: 2px 6px;
      }
      .fbt-modal-close:hover {
        color: #111827;
      }
      .fbt-modal-body {
        padding: 16px 20px;
        overflow-y: auto;
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .fbt-tip {
        background: #f5f3ff;
        border: 1px solid #ddd6fe;
        color: #4c1d95;
        border-radius: 8px;
        padding: 9px 12px;
        font-size: 12px;
        line-height: 1.5;
      }
      .fbt-textarea {
        width: 100%;
        min-height: 160px;
        resize: vertical;
        border: 1px solid #d1d5db;
        border-radius: 8px;
        padding: 10px 12px;
        font-family: inherit;
        font-size: 13px;
        line-height: 1.5;
        outline: none;
      }
      .fbt-textarea:focus {
        border-color: #5b40f5;
        box-shadow: 0 0 0 3px rgba(91, 64, 245, 0.14);
      }
      .fbt-options {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 12px 16px;
        padding: 10px 12px;
        background: #f9fafb;
        border: 1px solid #e5e7eb;
        border-radius: 8px;
        font-size: 12px;
      }
      .fbt-opt-group {
        display: inline-flex;
        align-items: center;
        gap: 6px;
      }
      .fbt-options select,
      .fbt-options input[type="number"] {
        border: 1px solid #d1d5db;
        border-radius: 6px;
        padding: 3px 7px;
        font-size: 12px;
        background: #fff;
      }
      .fbt-options label {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        cursor: pointer;
        user-select: none;
      }
      .fbt-stats {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 12px;
        color: #4b5563;
      }
      .fbt-badge-warn {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 999px;
        background: #fef3c7;
        color: #b45309;
        font-weight: 600;
      }
      .fbt-preview {
        max-height: 140px;
        overflow-y: auto;
        border: 1px solid #e5e7eb;
        border-radius: 8px;
        background: #fff;
      }
      .fbt-preview-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 10px;
        border-bottom: 1px solid #f3f4f6;
        font-size: 12px;
      }
      .fbt-preview-row:last-child {
        border-bottom: none;
      }
      .fbt-preview-text {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        color: #1f2937;
      }
      .fbt-preview-len {
        flex-shrink: 0;
        font-size: 11px;
        color: #6b7280;
      }
      .fbt-preview-len.over {
        color: #d97706;
        font-weight: 700;
      }
      .fbt-modal-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 13px 20px;
        border-top: 1px solid #e5e7eb;
        background: #f9fafb;
      }
      .fbt-btn-group {
        display: flex;
        gap: 8px;
      }
      .fbt-btn {
        border: 1px solid #d1d5db;
        background: #fff;
        color: #374151;
        border-radius: 8px;
        padding: 8px 14px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
      }
      .fbt-btn:hover {
        background: #f3f4f6;
      }
      .fbt-btn-primary {
        border-color: #5b40f5;
        background: #5b40f5;
        color: #fff;
      }
      .fbt-btn-primary:hover {
        background: #4a2fe0;
      }
      .fbt-btn-primary:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
    `;
      document.head.appendChild(style);
    }

    rootEl = document.createElement('div');
    rootEl.id = ROOT_ID;

    // 플로팅 버튼
    fabBtn = document.createElement('button');
    fabBtn.type = 'button';
    fabBtn.className = 'fbt-fab';
    fabBtn.textContent = '📋 엑셀 일괄 입력';
    fabBtn.title = '엑셀에서 복사한 여러 행을 할 일로 한 번에 입력 (Alt+Shift+V)';
    fabBtn.addEventListener('click', openBulkModal);
    rootEl.appendChild(fabBtn);

    // 진행 상태 HUD
    hudEl = document.createElement('div');
    hudEl.className = 'fbt-hud';
    hudEl.innerHTML = `
      <div class="fbt-hud-top">
        <span class="fbt-hud-title">할 일 입력 중...</span>
        <button type="button" class="fbt-hud-stop">중지 (ESC)</button>
      </div>
      <div class="fbt-hud-item"></div>
      <div class="fbt-hud-bar-bg"><div class="fbt-hud-bar-fill"></div></div>
    `;
    hudEl.querySelector('.fbt-hud-stop').addEventListener('click', () => {
      cancelRequested = true;
    });
    rootEl.appendChild(hudEl);

    // 토스트 컨테이너
    toastContainer = document.createElement('div');
    toastContainer.className = 'fbt-toast-wrap';
    rootEl.appendChild(toastContainer);

    // 일괄 입력 모달
    modalOverlay = document.createElement('div');
    modalOverlay.className = 'fbt-overlay';
    modalOverlay.innerHTML = `
      <div class="fbt-modal" role="dialog" aria-modal="true">
        <div class="fbt-modal-head">
          <span class="fbt-modal-title">📋 플로우 할 일 엑셀 일괄 입력</span>
          <button type="button" class="fbt-modal-close" aria-label="닫기">&times;</button>
        </div>
        <div class="fbt-modal-body">
          <div class="fbt-tip">
            💡 <b>꿀팁:</b> 이 창을 열지 않고도 <b>"할 일 추가" 입력칸에 바로 Ctrl+V</b> 하면 여러 행이 자동으로 입력됩니다!
            (여러 열 연결 문자 변경·미리보기·중복 제거가 필요할 때 이 창을 사용하세요.)
          </div>
          <textarea class="fbt-textarea" placeholder="엑셀에서 행을 복사(Ctrl+C)한 뒤 여기에 붙여넣기(Ctrl+V) 하세요..."></textarea>
          <div class="fbt-options">
            <span class="fbt-opt-group">
              <span>열 구분자:</span>
              <select class="fbt-opt-joiner">
                <option value=" ">공백 ( )</option>
                <option value="/">슬래시 (/)</option>
                <option value=" - ">하이픈 ( - )</option>
                <option value="">붙여쓰기</option>
              </select>
            </span>
            <label><input type="checkbox" class="fbt-opt-skip-empty" /> 빈 줄 제외</label>
            <label><input type="checkbox" class="fbt-opt-dedupe" /> 중복 제거</label>
            <label><input type="checkbox" class="fbt-opt-truncate" /> 60자 자동 자름</label>
            <label><input type="checkbox" class="fbt-opt-autopaste" /> 바로 Ctrl+V 자동입력</label>
            <span class="fbt-opt-group">
              <span>속도(ms):</span>
              <input type="number" class="fbt-opt-delay" min="15" max="500" step="5" style="width:64px;" />
            </span>
          </div>
          <div class="fbt-stats">
            <span class="fbt-count">인식된 항목: <b>0</b>개</span>
            <span class="fbt-over-warn fbt-badge-warn" style="display:none;"></span>
          </div>
          <div class="fbt-preview" style="display:none;"></div>
        </div>
        <div class="fbt-modal-foot">
          <button type="button" class="fbt-btn fbt-btn-clear">초기화</button>
          <div class="fbt-btn-group">
            <button type="button" class="fbt-btn fbt-btn-cancel">취소</button>
            <button type="button" class="fbt-btn fbt-btn-primary fbt-btn-start" disabled>일괄 입력 시작</button>
          </div>
        </div>
      </div>
    `;
    rootEl.appendChild(modalOverlay);
    document.body.appendChild(rootEl);

    bindModalEvents();
    return rootEl;
  }

  function escapeHtml(str) {
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function bindModalEvents() {
    const textarea = modalOverlay.querySelector('.fbt-textarea');
    const joinerSel = modalOverlay.querySelector('.fbt-opt-joiner');
    const skipEmptyChk = modalOverlay.querySelector('.fbt-opt-skip-empty');
    const dedupeChk = modalOverlay.querySelector('.fbt-opt-dedupe');
    const truncateChk = modalOverlay.querySelector('.fbt-opt-truncate');
    const autopasteChk = modalOverlay.querySelector('.fbt-opt-autopaste');
    const delayInput = modalOverlay.querySelector('.fbt-opt-delay');
    const countEl = modalOverlay.querySelector('.fbt-count');
    const overWarnEl = modalOverlay.querySelector('.fbt-over-warn');
    const previewEl = modalOverlay.querySelector('.fbt-preview');
    const startBtn = modalOverlay.querySelector('.fbt-btn-start');

    const syncControlsFromSettings = () => {
      joinerSel.value = settings.colJoiner;
      skipEmptyChk.checked = settings.skipEmpty;
      dedupeChk.checked = settings.dedupe;
      truncateChk.checked = settings.autoTruncate;
      autopasteChk.checked = settings.autoPasteEnabled;
      delayInput.value = settings.delayMs;
    };

    const refreshPreview = () => {
      settings.colJoiner = joinerSel.value;
      settings.skipEmpty = skipEmptyChk.checked;
      settings.dedupe = dedupeChk.checked;
      settings.autoTruncate = truncateChk.checked;
      settings.autoPasteEnabled = autopasteChk.checked;
      settings.delayMs = Math.max(15, Math.min(500, Number(delayInput.value) || 40));
      saveSettings(settings);

      const lines = parseExcelLines(textarea.value, settings);
      countEl.innerHTML = `인식된 항목: <b>${lines.length}</b>개`;
      startBtn.disabled = lines.length === 0;
      startBtn.textContent = lines.length > 0 ? `🚀 ${lines.length}개 일괄 입력 시작` : '일괄 입력 시작';

      const overCount = lines.filter((l) => l.length > MAX_LEN_DEFAULT).length;
      if (overCount > 0) {
        overWarnEl.style.display = 'inline-block';
        overWarnEl.textContent = `⚠️ 60자 초과 ${overCount}건`;
      } else {
        overWarnEl.style.display = 'none';
      }

      if (lines.length === 0) {
        previewEl.style.display = 'none';
        previewEl.innerHTML = '';
        return;
      }

      previewEl.style.display = 'block';
      const maxPreview = 50;
      const slice = lines.slice(0, maxPreview);
      const html = slice
        .map((line, idx) => {
          const isOver = line.length > MAX_LEN_DEFAULT;
          const display = settings.autoTruncate && isOver ? line.slice(0, MAX_LEN_DEFAULT) + '…' : line;
          return `
            <div class="fbt-preview-row">
              <span class="fbt-preview-text">${idx + 1}. ${escapeHtml(display)}</span>
              <span class="fbt-preview-len ${isOver ? 'over' : ''}">${line.length}/60</span>
            </div>
          `;
        })
        .join('');
      const moreHtml = lines.length > maxPreview
        ? `<div class="fbt-preview-row" style="justify-content:center;color:#6b7280;">... 외 ${lines.length - maxPreview}건 더 있음</div>`
        : '';
      previewEl.innerHTML = html + moreHtml;
    };

    syncControlsFromSettings();

    textarea.addEventListener('input', refreshPreview);
    joinerSel.addEventListener('change', refreshPreview);
    skipEmptyChk.addEventListener('change', refreshPreview);
    dedupeChk.addEventListener('change', refreshPreview);
    truncateChk.addEventListener('change', refreshPreview);
    autopasteChk.addEventListener('change', refreshPreview);
    delayInput.addEventListener('change', refreshPreview);

    modalOverlay.querySelector('.fbt-modal-close').addEventListener('click', closeBulkModal);
    modalOverlay.querySelector('.fbt-btn-cancel').addEventListener('click', closeBulkModal);
    modalOverlay.querySelector('.fbt-btn-clear').addEventListener('click', () => {
      textarea.value = '';
      refreshPreview();
      textarea.focus();
    });
    modalOverlay.addEventListener('click', (e) => {
      if (e.target === modalOverlay) closeBulkModal();
    });

    startBtn.addEventListener('click', () => {
      const lines = parseExcelLines(textarea.value, settings);
      if (lines.length === 0) return;
      const allInputs = findAllVisibleTodoInputs();
      const emptyInput = allInputs.find((inp) => getElementValue(inp).trim() === '');
      const target =
        emptyInput ||
        (lastFocusedTodoInput && lastFocusedTodoInput.isConnected && isVisible(lastFocusedTodoInput)
          ? lastFocusedTodoInput
          : null);
      closeBulkModal();
      runBulkInsert(lines, target);
    });

    modalOverlay._syncAndRefresh = () => {
      syncControlsFromSettings();
      refreshPreview();
    };
  }

  function openBulkModal() {
    ensureRoot();
    modalOpen = true;
    modalOverlay.classList.add('visible');
    modalOverlay._syncAndRefresh?.();
    const textarea = modalOverlay.querySelector('.fbt-textarea');
    setTimeout(() => textarea.focus(), 30);
  }

  function closeBulkModal() {
    if (!modalOverlay) return;
    modalOpen = false;
    modalOverlay.classList.remove('visible');
  }

  function showProgressHUD(current, total, itemText) {
    ensureRoot();
    hudEl.classList.add('visible');
    updateProgressHUD(current, total, itemText);
  }

  function updateProgressHUD(current, total, itemText) {
    if (!hudEl) return;
    const pct = total > 0 ? Math.round((current / total) * 100) : 0;
    hudEl.querySelector('.fbt-hud-title').textContent = `할 일 일괄 입력 중... ${current} / ${total} (${pct}%)`;
    hudEl.querySelector('.fbt-hud-item').textContent = itemText || '';
    hudEl.querySelector('.fbt-hud-bar-fill').style.width = `${pct}%`;
  }

  function hideProgressHUD() {
    if (!hudEl) return;
    hudEl.classList.remove('visible');
  }

  function showToast(message, type = 'success') {
    ensureRoot();
    const toast = document.createElement('div');
    toast.className = `fbt-toast ${type}`;
    toast.textContent = message;
    toastContainer.appendChild(toast);
    setTimeout(() => {
      toast.style.transition = 'opacity 0.25s ease';
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 260);
    }, 4000);
  }

  // -----------------------------
  // 6. 할 일 입력창 감지 시 플로팅 버튼 자동 표시
  // -----------------------------
  let checkTimer = null;
  function scheduleFabVisibilityCheck() {
    if (checkTimer) return;
    checkTimer = setTimeout(() => {
      checkTimer = null;
      ensureRoot();
      const hasTodoInput = findAllVisibleTodoInputs().length > 0;
      fabBtn.classList.toggle('visible', hasTodoInput);
    }, 200);
  }

  const observer = new MutationObserver(scheduleFabVisibilityCheck);
  observer.observe(document.body, { childList: true, subtree: true });
  scheduleFabVisibilityCheck();

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('📋 엑셀 할 일 일괄 입력 열기', openBulkModal);
  }
})();
