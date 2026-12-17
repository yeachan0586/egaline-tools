// ==UserScript==
// @name         카페24 → 이카운트 거래처 자동등록
// @namespace    https://art3426.cafe24.com/
// @version      1.3.2
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/customer.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/customer.user.js
// @description  카페24 도매회원 승인요청(미답변 + 댓글없음 + 사업자등록증 첨부)을 수집하고 업태·종목 OCR, 상호/대표자/담당자 공백제거, 이카운트 자동등록 및 사업자등록증 첨부 회원 B등급 일괄 변경을 지원합니다.
// @author       Antigravity
// @match        https://*.cafe24.com/admin/php/shop*/b/board_admin_bulletin*
// @match        https://*.cafe24.com/shop*/front/php/b/board_read.php*
// @match        https://*.cafe24.com/front/php/b/board_read.php*
// @match        https://*.cafe24.com/article/*
// @match        https://*.ecount.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      generativelanguage.googleapis.com
// @connect      cafe24.com
// @connect      cafe24img.com
// @connect      *
// @noframes
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  // ============================================================================
  // 0. Ecount v3 Closed Shadow DOM Hook (MUST run at @run-at document-start)
  // ============================================================================
  const SHADOW_MAP = new WeakMap();
  const SHADOW_HOSTS = new Set();
  let SHADOW_HOOK_ACTIVE = false;

  (function installShadowDomHook() {
    if (!location.hostname.toLowerCase().includes('ecount.com')) return;
    try {
      const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
      const hookProto = (proto) => {
        if (!proto || typeof proto.attachShadow !== 'function' || proto.__c2eShadowHooked) return false;
        const orig = proto.attachShadow;
        proto.attachShadow = function (init) {
          const sr = orig.call(this, init);
          try {
            SHADOW_MAP.set(this, sr);
            SHADOW_HOSTS.add(this);
          } catch (_e) {}
          return sr;
        };
        try {
          Object.defineProperty(proto, '__c2eShadowHooked', { value: true, configurable: false });
        } catch (_e) {
          proto.__c2eShadowHooked = true;
        }
        return true;
      };
      const hookedPage = hookProto(pageWin.Element && pageWin.Element.prototype);
      if (window !== pageWin) {
        hookProto(window.Element && window.Element.prototype);
      }
      SHADOW_HOOK_ACTIVE = Boolean(hookedPage || pageWin.Element?.prototype?.__c2eShadowHooked);
    } catch (err) {
      console.warn('[C2E] attachShadow hook error:', err);
    }
  })();

  function getShadowRootFor(el) {
    if (!el) return null;
    return el.shadowRoot || SHADOW_MAP.get(el) || null;
  }

  // ============================================================================
  // 1. Constants & Persistent Storage
  // ============================================================================
  const APP_VERSION = '1.3.2';
  const FIXED_HIERARCHY_GROUP = '온라인';
  const FIXED_PRICE_GROUP = 'B등급';
  const TARGET_CAFE24_GRADE_LABEL = 'B 회원';
  const TARGET_CAFE24_GRADE_VALUE = '9';
  const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

  const STORAGE_KEYS = {
    SETTINGS: 'c2e_vendor_settings_v1',
    QUEUE: 'c2e_vendor_queue_v1',
    DONE_LOG: 'c2e_vendor_done_log_v1',
  };

  const DEFAULT_SETTINGS = {
    geminiApiKey: '',
    geminiModel: DEFAULT_GEMINI_MODEL,
    autoSave: true,
    fillAccountHolder: false,
    skipIfReplied: true, // 문제1: 답변이 달린 게시글은 이미 처리된 건으로 기본 제외
    panelTop: 56,
    panelRight: 16,
    panelCollapsed: false,
    migratedV12: false,
    migratedV121: false,
  };

  const Store = {
    getSettings() {
      const saved = GM_getValue(STORAGE_KEYS.SETTINGS, {}) || {};
      const merged = Object.assign({}, DEFAULT_SETTINGS, saved);
      let changed = false;
      if (!merged.migratedV12) {
        merged.skipIfReplied = true;
        merged.migratedV12 = true;
        changed = true;
      }
      if (!merged.migratedV121) {
        if (!merged.geminiModel || merged.geminiModel === 'gemini-2.5-flash' || merged.geminiModel === 'gemini-2.0-flash') {
          merged.geminiModel = DEFAULT_GEMINI_MODEL;
        }
        merged.migratedV121 = true;
        changed = true;
      }
      if (changed) {
        GM_setValue(STORAGE_KEYS.SETTINGS, merged);
      }
      return merged;
    },
    saveSettings(patch) {
      const next = Object.assign({}, this.getSettings(), patch, { migratedV12: true, migratedV121: true });
      GM_setValue(STORAGE_KEYS.SETTINGS, next);
      return next;
    },
    getQueue() {
      const q = GM_getValue(STORAGE_KEYS.QUEUE, []);
      return Array.isArray(q) ? q : [];
    },
    saveQueue(queue) {
      let previewKept = 0;
      const trimmed = queue.map((item) => {
        if (item.status === 'pending' || item.status === 'error') return item;
        previewKept += 1;
        if (previewKept > 12 && item.imagePreviewDataUrl) {
          return Object.assign({}, item, { imagePreviewDataUrl: '' });
        }
        return item;
      });
      GM_setValue(STORAGE_KEYS.QUEUE, trimmed);
      return trimmed;
    },
    upsertQueueItem(item) {
      const q = this.getQueue();
      const idx = q.findIndex((x) => x.id === item.id);
      if (idx >= 0) {
        q[idx] = Object.assign({}, q[idx], item);
      } else {
        q.unshift(item);
      }
      return this.saveQueue(q);
    },
    updateQueueItem(id, patch) {
      const q = this.getQueue();
      const idx = q.findIndex((x) => x.id === id);
      if (idx >= 0) {
        q[idx] = Object.assign({}, q[idx], patch);
        return this.saveQueue(q);
      }
      return q;
    },
    removeQueueItem(id) {
      const q = this.getQueue().filter((x) => x.id !== id);
      return this.saveQueue(q);
    },
    getDoneLog() {
      const log = GM_getValue(STORAGE_KEYS.DONE_LOG, {});
      return log && typeof log === 'object' ? log : {};
    },
    markDone(item) {
      const log = this.getDoneLog();
      const now = Date.now();
      log[`post:${item.id}`] = {
        id: item.id,
        bizNo: normalizeBizNo(item.bizNo || ''),
        companyName: item.companyName || '',
        registeredAt: now,
      };
      if (item.bizNo) {
        log[`biz:${normalizeBizNo(item.bizNo)}`] = {
          id: item.id,
          bizNo: normalizeBizNo(item.bizNo),
          companyName: item.companyName || '',
          registeredAt: now,
        };
      }
      GM_setValue(STORAGE_KEYS.DONE_LOG, log);
    },
    isDonePost(postId) {
      const log = this.getDoneLog();
      return Boolean(log[`post:${postId}`]);
    },
    isDoneBizNo(bizNo) {
      if (!bizNo) return false;
      const log = this.getDoneLog();
      return Boolean(log[`biz:${normalizeBizNo(bizNo)}`]);
    },
    clearDoneLog() {
      GM_setValue(STORAGE_KEYS.DONE_LOG, {});
    },
  };

  // ============================================================================
  // 2. General Utilities & Normalization
  // ============================================================================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function detectPageType() {
    const host = location.hostname.toLowerCase();
    const path = location.pathname.toLowerCase();
    if (host.includes('cafe24.com')) {
      if (path.includes('board_admin_bulletin')) return 'cafe24_list';
      if (path.includes('board_read.php') || path.includes('/article/')) return 'cafe24_read';
      return 'cafe24_other';
    }
    if (host.includes('ecount.com')) {
      return 'ecount';
    }
    return 'other';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeLabel(str) {
    return String(str ?? '')
      .replace(/[\s\u00a0*:：?？()（）\[\]⊖×✕]+/g, '')
      .trim()
      .toLowerCase();
  }

  // 문제4: 사업자번호는 항상 000-00-00000 형식
  function normalizeBizNo(raw) {
    const digits = String(raw ?? '').replace(/\D/g, '');
    if (digits.length >= 10) {
      const d = digits.slice(0, 10);
      return `${d.slice(0, 3)}-${d.slice(3, 5)}-${d.slice(5)}`;
    }
    return String(raw ?? '').trim();
  }

  function normalizePhone(raw) {
    const s = String(raw ?? '').trim();
    if (!s) return '';
    const digits = s.replace(/\D/g, '');
    if (digits.length === 11 && digits.startsWith('01')) {
      return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`;
    }
    if (digits.length === 10 && digits.startsWith('02')) {
      return `${digits.slice(0, 2)}-${digits.slice(2, 6)}-${digits.slice(6)}`;
    }
    if (digits.length === 9 && digits.startsWith('02')) {
      return `${digits.slice(0, 2)}-${digits.slice(2, 5)}-${digits.slice(5)}`;
    }
    if (digits.length === 10 && digits.startsWith('0')) {
      return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
    }
    if (digits.length === 8 && /^(15|16|18)/.test(digits)) {
      return `${digits.slice(0, 4)}-${digits.slice(4)}`;
    }
    return s.replace(/\s+/g, '');
  }

  function normalizeEmail(raw) {
    const m = String(raw ?? '').match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
    return m ? m[0] : '';
  }

  // 상호명·대표자명·담당자명 내부 띄어쓰기 전부 제거
  function stripAllSpaces(raw) {
    return String(raw ?? '').replace(/\s+/g, '').trim();
  }

  function cleanFieldValue(raw) {
    const v = String(raw ?? '')
      .replace(/^[\s:：\-–—•·]+/, '')
      .replace(/[\s]+$/g, '')
      .replace(/\s{2,}/g, ' ');
    if (/^(없음|해당없음|미기재|첨부참조|첨부\s*참조|사업자등록증\s*참조|사진\s*참조|-|\.+)$/i.test(v)) {
      return '';
    }
    return v;
  }

  // 업태·종목은 맨 첫 번째 1개만 사용 (단, 한국표준산업분류상 자체에 쉼표가 들어간 업태명 예외 유지)
  function firstBizItemOnly(str, isBizType = false) {
    const raw = String(str ?? '').trim();
    if (!raw) return '';
    if (isBizType && /^사업시설\s*관리\s*,\s*사업지원\s*및\s*임대\s*서비스업/i.test(raw)) {
      return '사업시설 관리, 사업지원 및 임대 서비스업';
    }
    const first = raw
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)[0];
    return first || raw;
  }

  function dedupeCommaList(str) {
    if (!str) return '';
    const parts = String(str)
      .split(/[,/\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const p of parts) {
      const key = p.replace(/\s+/g, '');
      if (!seen.has(key)) {
        seen.add(key);
        out.push(p);
      }
    }
    return out.join(', ');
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

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Blob 변환 실패'));
      reader.readAsDataURL(blob);
    });
  }

  async function fetchMediaAsDataUrl(url) {
    const res = await gmRequest({
      method: 'GET',
      url,
      responseType: 'blob',
      timeout: 30000,
      headers: {
        Referer: location.href,
      },
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`파일 다운로드 실패 (HTTP ${res.status})`);
    }
    const blob = res.response;
    if (!blob || blob.size < 200) {
      throw new Error('첨부 파일 데이터가 비어 있거나 너무 작습니다.');
    }
    let mimeType = blob.type || '';
    if (!mimeType || mimeType === 'application/octet-stream') {
      const lower = decodeURIComponent(url).toLowerCase();
      if (lower.includes('.png')) mimeType = 'image/png';
      else if (lower.includes('.webp')) mimeType = 'image/webp';
      else if (lower.includes('.gif')) mimeType = 'image/gif';
      else if (lower.includes('.pdf')) mimeType = 'application/pdf';
      else mimeType = 'image/jpeg';
    }
    const rawDataUrl = await blobToDataUrl(blob);
    const base64 = rawDataUrl.includes(',') ? rawDataUrl.split(',')[1] : rawDataUrl;
    const dataUrl = `data:${mimeType};base64,${base64}`;
    return { dataUrl, base64, mimeType, size: blob.size };
  }

  function transformImageDataUrl(dataUrl, rotateDeg = 0, maxDim = 960, quality = 0.78) {
    return new Promise((resolve) => {
      if (!dataUrl || !dataUrl.startsWith('data:image/')) {
        resolve(dataUrl || '');
        return;
      }
      const img = new Image();
      img.onload = () => {
        try {
          const deg = ((rotateDeg % 360) + 360) % 360;
          const swap = deg === 90 || deg === 270;
          const srcW = img.naturalWidth || img.width;
          const srcH = img.naturalHeight || img.height;
          let scale = 1;
          const maxSide = Math.max(srcW, srcH);
          if (maxSide > maxDim) {
            scale = maxDim / maxSide;
          }
          const drawW = Math.max(1, Math.round(srcW * scale));
          const drawH = Math.max(1, Math.round(srcH * scale));
          const canvas = document.createElement('canvas');
          canvas.width = swap ? drawH : drawW;
          canvas.height = swap ? drawW : drawH;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.translate(canvas.width / 2, canvas.height / 2);
          ctx.rotate((deg * Math.PI) / 180);
          ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
          resolve(canvas.toDataURL('image/jpeg', quality));
        } catch (_e) {
          resolve(dataUrl);
        }
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  // ============================================================================
  // 3. Gemini Vision OCR Module (문제5: 사업자등록증에서는 업태·종목만 추출)
  // ============================================================================
  const GeminiModule = {
    buildPrompt() {
      return [
        '당신은 대한민국 사업자등록증 OCR 전문가입니다.',
        '첨부된 이미지(또는 PDF)에서 오직 "업태"와 "종목"만 정확히 추출하여 JSON으로 응답하세요.',
        '',
        '규칙:',
        '1. 이미지가 90도/180도/270도 회전되어 있어도 정확히 읽고, 정방향으로 돌리기 위한 시계 방향 회전 각도(0, 90, 180, 270)를 rotation_cw_deg에 적어주세요.',
        '2. 첨부 파일이 사업자등록증(또는 고유번호증)이면 is_biz_license를 true, 아니면 false로 설정하세요.',
        '3. "사업의 종류" 칸의 업태(biz_type)와 종목(biz_item)은 여러 개가 있더라도 맨 첫 번째 항목 1개씩만 정확히 읽으세요.',
        '   - 예시: 업태 "도매 및 소매업", 종목 "전자상거래 소매업" (여러 개를 쉼표로 나열하지 말고 맨 첫 번째 1개만 출력).',
        '4. 읽을 수 없는 항목은 빈 문자열("")로 두고, 특이사항이 있으면 note에 짧게 한국어로 적어주세요.',
        '',
        'JSON 스키마:',
        '{',
        '  "is_biz_license": true,',
        '  "rotation_cw_deg": 0,',
        '  "biz_type": "",',
        '  "biz_item": "",',
        '  "note": ""',
        '}',
      ].join('\n');
    },

    async callGenerateContent({ apiKey, model, parts }) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const payload = {
        contents: [{ role: 'user', parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
        },
      };
      const res = await gmRequest({
        method: 'POST',
        url,
        timeout: 45000,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
      });
      let json;
      try {
        json = JSON.parse(res.responseText || '{}');
      } catch (_e) {
        throw new Error(`Gemini 응답 파싱 실패 (HTTP ${res.status})`);
      }
      if (res.status < 200 || res.status >= 300) {
        const msg = json?.error?.message || `HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        throw err;
      }
      const text =
        json?.candidates?.[0]?.content?.parts
          ?.map((p) => p.text || '')
          .join('')
          .trim() || '';
      if (!text) {
        throw new Error('Gemini 응답에 텍스트가 비어 있습니다.');
      }
      const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      return JSON.parse(cleaned);
    },

    async discoverAvailableModels(apiKey) {
      try {
        const res = await gmRequest({
          method: 'GET',
          url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
          timeout: 15000,
        });
        if (res.status < 200 || res.status >= 300) return [];
        const data = JSON.parse(res.responseText || '{}');
        const models = (data.models || [])
          .filter(
            (m) =>
              Array.isArray(m.supportedGenerationMethods) &&
              m.supportedGenerationMethods.includes('generateContent') &&
              /gemini/i.test(m.name || '') &&
              !/embedding|imagen|veo|tts|audio-only/i.test(m.name || '')
          )
          .map((m) => String(m.name).replace(/^models\//, ''));
        // Prefer latest flash-lite / flash models
        models.sort((a, b) => {
          const score = (n) =>
            (n.includes('3.5-flash-lite') ? 100 : 0) +
            (n.includes('3.5-flash') ? 90 : 0) +
            (n.includes('flash-lite') ? 50 : 0) +
            (n.includes('flash') ? 30 : 0) -
            (n.includes('exp') ? 10 : 0);
          return score(b) - score(a);
        });
        return models;
      } catch (_e) {
        return [];
      }
    },

    isModelUnavailableError(err) {
      const msg = String(err?.message || '').toLowerCase();
      return (
        err?.status === 404 ||
        /no longer available|not found|not supported|deprecated|invalid model|please update your code/.test(msg)
      );
    },

    async analyzeBizLicense({ base64, mimeType, apiKey, model }) {
      if (!apiKey) {
        throw new Error('Gemini API 키가 설정되지 않았습니다.');
      }
      const parts = [
        { text: this.buildPrompt() },
        { inline_data: { mime_type: mimeType || 'image/jpeg', data: base64 } },
      ];
      const tried = new Set();
      const queue = [model || DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash'];
      let discovered = false;

      let lastErr;
      while (queue.length) {
        const m = queue.shift();
        if (!m || tried.has(m)) continue;
        tried.add(m);
        try {
          const parsed = await this.callGenerateContent({ apiKey, model: m, parts });
          if (m !== model) {
            Store.saveSettings({ geminiModel: m });
          }
          return {
            is_biz_license: parsed.is_biz_license !== false,
            rotation_cw_deg: [0, 90, 180, 270].includes(Number(parsed.rotation_cw_deg))
              ? Number(parsed.rotation_cw_deg)
              : 0,
            biz_type: firstBizItemOnly(parsed.biz_type || '', true),
            biz_item: firstBizItemOnly(parsed.biz_item || '', false),
            note: String(parsed.note || '').trim(),
            modelUsed: m,
          };
        } catch (err) {
          lastErr = err;
          if (this.isModelUnavailableError(err)) {
            if (!discovered) {
              discovered = true;
              const liveModels = await this.discoverAvailableModels(apiKey);
              liveModels.forEach((lm) => {
                if (!tried.has(lm)) queue.push(lm);
              });
            }
            continue;
          }
          throw err;
        }
      }
      throw lastErr || new Error('Gemini OCR 호출 실패');
    },

    async testApiKey(apiKey, model) {
      if (!apiKey) throw new Error('API 키를 입력해 주세요.');
      const tried = new Set();
      const queue = [model || DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash'];
      let discovered = false;
      let lastErr;

      while (queue.length) {
        const m = queue.shift();
        if (!m || tried.has(m)) continue;
        tried.add(m);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          m
        )}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await gmRequest({
          method: 'POST',
          url,
          timeout: 15000,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: 'OK라고만 답하세요.' }] }],
          }),
        });
        if (res.status >= 200 && res.status < 300) {
          return { ok: true, modelUsed: m };
        }
        let msg = `HTTP ${res.status}`;
        try {
          msg = JSON.parse(res.responseText)?.error?.message || msg;
        } catch (_e) {}
        const err = new Error(msg);
        err.status = res.status;
        lastErr = err;
        if (this.isModelUnavailableError(err)) {
          if (!discovered) {
            discovered = true;
            const liveModels = await this.discoverAvailableModels(apiKey);
            liveModels.forEach((lm) => {
              if (!tried.has(lm)) queue.push(lm);
            });
          }
          continue;
        }
        throw err;
      }
      throw lastErr || new Error('Gemini API 키 테스트 실패');
    },
  };

  // ============================================================================
  // 4. Cafe24 Parsing & Scanning Module
  // ============================================================================
  const Cafe24Module = {
    extractTextWithLineBreaks(rootEl) {
      if (!rootEl) return '';
      const clone = rootEl.cloneNode(true);
      clone.querySelectorAll('script, style, noscript, iframe').forEach((el) => el.remove());
      clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      clone.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6').forEach((blk) => {
        blk.appendChild(document.createTextNode('\n'));
      });
      return (clone.textContent || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\r/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    },

    // 문제2: 기본 양식 정확 파싱 (안내 문구 차단 + 줄바꿈 없이 붙어 쓴 항목 자동 분리)
    parsePostText(rawText) {
      const boilerplateRe =
        /이가라인을\s*찾아주셔서|먼저\s*회원가입|담당자\s*확인\s*후|승인해\s*드리겠습니다|필수\s*가입\s*정보|누락되거나|지연되거나|반드시\s*필수|효과\s*끄기/i;


      const preSplit = String(rawText ?? '').replace(
        /([^\n])\s*([1-8]\s*[.)]\s*(?:사업자\s*\(?업체\)?\s*명|사업자\s*명|업체\s*명|상호|사업자\s*등록\s*번호|사업자\s*번호|대표자|담당자|연락처|전화|이메일|e-?mail|사업장\s*소재지|사업장\s*주소|소재지|주소|네이버\s*밴드))/gi,
        '$1\n$2'
      );

      const lines = preSplit
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^[-=_*]{4,}$/.test(l) && !boilerplateRe.test(l));

      const result = {
        companyName: '',
        bizNo: '',
        ceoName: '',
        managerName: '',
        phone: '',
        email: '',
        address: '',
      };

      // Pass 1 (Strict): Require either leading number (1.~7.) OR explicit colon (: / ：)
      const strictMatchers = [
        {
          key: 'companyName',
          re: /^(?:1\s*[.)]\s*(?:사업자\s*\(?업체\)?\s*명|사업자\s*명|업체\s*명|상호\s*\(?이름\)?|상호\s*명|상호)\s*[:：\-]?\s*|(?:사업자\s*\(?업체\)?\s*명|사업자\s*명|업체\s*명|상호\s*\(?이름\)?|상호\s*명|상호|회사\s*명)\s*[:：]\s*)(.*)$/i,
        },
        {
          key: 'bizNo',
          re: /^(?:2\s*[.)]\s*(?:사업자\s*등록\s*번호|사업자\s*번호)\s*[:：\-]?\s*|(?:사업자\s*등록\s*번호|사업자\s*번호)\s*[:：]\s*)(.*)$/i,
        },
        {
          key: 'ceoName',
          re: /^(?:3\s*[.)]\s*(?:대표자\s*명|대표자\s*성함|대표자)\s*[:：\-]?\s*|(?:대표자\s*명|대표자\s*성함|대표자)\s*[:：]\s*)(.*)$/i,
        },
        {
          key: 'managerName',
          re: /^(?:4\s*[.)]\s*(?:업체\s*담당자\s*명|업체\s*담당자|담당자\s*명|담당자\s*성함|담당자)\s*[:：\-]?\s*|(?:업체\s*담당자\s*명|업체\s*담당자|담당자\s*명|담당자\s*성함|담당자)\s*[:：]\s*)(.*)$/i,
        },
        {
          key: 'phone',
          re: /^(?:5\s*[.)]\s*(?:연락처|전화\s*번호|휴대폰|핸드폰)\s*[:：\-]?\s*|(?:연락처|전화\s*번호|휴대폰\s*번호|휴대폰|핸드폰\s*번호|핸드폰|h\.?p)\s*[:：]\s*)(.*)$/i,
        },
        {
          key: 'email',
          re: /^(?:6\s*[.)]\s*(?:이메일\s*주소|이메일|e-?mail)\s*[:：\-]?\s*|(?:이메일\s*주소|이메일|e-?mail|메일\s*주소)\s*[:：]\s*)(.*)$/i,
        },
        {
          key: 'address',
          re: /^(?:7\s*[.)]\s*(?:사업장\s*소재지\s*\(?주소\)?|사업장\s*주소|소재지\s*\(?주소\)?|사업장\s*소재지|주소)\s*[:：\-]?\s*|(?:사업장\s*소재지\s*\(?주소\)?|사업장\s*주소|소재지\s*\(?주소\)?|사업장\s*소재지|주소)\s*[:：]\s*)(.*)$/i,
        },
      ];

      const isAnyFieldStart = (line) =>
        strictMatchers.some((m) => m.re.test(line)) ||
        /^(?:\d+\s*[.)]\s*|네이버\s*밴드|가입\s*유무)/i.test(line);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const { key, re } of strictMatchers) {
          const match = line.match(re);
          if (match) {
            let val = cleanFieldValue(match[1]);
            if (!val && i + 1 < lines.length && !isAnyFieldStart(lines[i + 1])) {
              val = cleanFieldValue(lines[i + 1]);
            }
            if (val && !result[key]) {
              result[key] = val;
            }
            break;
          }
        }
      }

      // Pass 2 (Fallback for unstructured posts, still excluding boilerplate)
      const full = lines.join('\n');
      if (!result.bizNo) {
        const m = full.match(/\b(\d{3}[-\s]?\d{2}[-\s]?\d{5})\b/);
        if (m) result.bizNo = m[1];
      }
      if (!result.email) {
        const m = full.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
        if (m) result.email = m[0];
      }
      if (!result.phone) {
        const m = full.match(/\b(01[016789][-\s.]?\d{3,4}[-\s.]?\d{4}|0\d{1,2}[-\s.]?\d{3,4}[-\s.]?\d{4})\b/);
        if (m) result.phone = m[1];
      }

      result.bizNo = normalizeBizNo(result.bizNo);
      result.companyName = stripAllSpaces(result.companyName);
      result.ceoName = stripAllSpaces(result.ceoName);
      result.managerName = stripAllSpaces(result.managerName);
      result.phone = normalizePhone(result.phone);
      result.email = normalizeEmail(result.email);
      // 주소 뒤에 '8. 네이버밴드...'가 붙어 있으면 제거
      if (result.address) {
        result.address = result.address.replace(/\s*8\s*[.)]\s*네이버\s*밴드.*$/i, '').trim();
      }
      if (!result.managerName && result.ceoName) {
        result.managerName = result.ceoName;
      }
      return result;
    },

    detectCommentsInReadDoc(doc) {
      if (!doc) return { hasComment: false, count: 0 };

      const commentItems = Array.from(
        doc.querySelectorAll('.xans-board-commentlist ul.boardComment > li, .xans-board-commentlist li')
      ).filter((el) => {
        if (el.closest('form#commentWriteForm, .xans-board-commentwrite')) return false;
        if (el.classList.contains('empty') || el.classList.contains('displaynone')) return false;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt || /등록된\s*댓글이\s*없습니다/.test(txt)) return false;
        return true;
      });
      if (commentItems.length > 0) {
        return { hasComment: true, count: commentItems.length };
      }

      const listTitle = doc.querySelector('.xans-board-commentlist .commentTitle h3');
      if (listTitle) {
        const m = (listTitle.textContent || '').match(/'(\d+)'|(\d+)/);
        const cnt = parseInt(m?.[1] || m?.[2] || '0', 10);
        if (cnt > 0) return { hasComment: true, count: cnt };
      }

      return { hasComment: false, count: 0 };
    },

    detectReplyStatusInReadDoc(doc) {
      if (!doc) return false;
      const statusEl = doc.querySelector('#eReplyStatusText, .adminAnswer');
      if (statusEl) {
        const txt = (statusEl.textContent || '').trim();
        const imgAlt = (statusEl.querySelector('img')?.getAttribute('alt') || '').trim();
        const imgSrc = (statusEl.querySelector('img')?.getAttribute('src') || '').toLowerCase();
        if (/답변완료/.test(txt) || /답변완료/.test(imgAlt) || imgSrc.includes('answer_complete') || imgSrc.includes('answer_after')) {
          return true;
        }
      }
      return false;
    },

    isLikelyTemplateOrIconImage(src, imgEl) {
      const lower = String(src || '').toLowerCase();
      if (!lower || lower.startsWith('data:image/svg') || lower.endsWith('.svg')) return true;
      const blockedPatterns = [
        '/skin/',
        '/design/skin/',
        '/img/btn',
        '/images/btn',
        '/common/btn',
        '/ico_',
        'icon_',
        '/icon/',
        'btn_',
        'spacer',
        'blank.gif',
        'loading.gif',
        'kakao',
        'naver_talk',
        'emoticon',
        'emoji',
        'logo',
        'banner',
        'favicon',
        'echosting.cafe24.com/skin',
        'echosting.cafe24.com/design',
      ];
      if (blockedPatterns.some((p) => lower.includes(p))) return true;
      if (imgEl) {
        const w = Number(imgEl.getAttribute('width') || imgEl.naturalWidth || 0);
        const h = Number(imgEl.getAttribute('height') || imgEl.naturalHeight || 0);
        if ((w > 0 && w < 100) || (h > 0 && h < 100)) return true;
      }
      return false;
    },

    extractAttachmentsFromReadDoc(doc, baseUrl) {
      const candidates = [];
      const seen = new Set();
      const addCandidate = (rawUrl, source, priority, filename = '') => {
        if (!rawUrl || rawUrl.startsWith('javascript:') || rawUrl === '#none' || rawUrl === '#') return;
        let abs;
        try {
          abs = new URL(rawUrl, baseUrl).href;
        } catch (_e) {
          return;
        }
        if (seen.has(abs)) return;
        seen.add(abs);
        candidates.push({ url: abs, source, priority, filename });
      };

      doc.querySelectorAll('.boardView .detail div.content_image img').forEach((img) => {
        const src =
          img.getAttribute('ec-data-src') ||
          img.getAttribute('data-src') ||
          img.getAttribute('src') ||
          '';
        if (!this.isLikelyTemplateOrIconImage(src, img)) {
          addCandidate(src, 'content_image', 100);
        }
      });

      doc.querySelectorAll('.boardView .detail p.attach a, .xans-board-read p.attach a').forEach((a) => {
        const href = a.getAttribute('href') || '';
        const onclick = a.getAttribute('onclick') || '';
        const filename = (a.textContent || '').trim();
        if (href && !href.startsWith('javascript:') && !href.startsWith('#')) {
          addCandidate(href, 'attach_href', 95, filename);
        }
        const m = onclick.match(/['"]([^'"]*(?:download|file_data|upload)[^'"]*)['"]/i);
        if (m) {
          addCandidate(m[1], 'attach_onclick', 95, filename);
        }
      });

      doc.querySelectorAll('.boardView .detail .fr-view img').forEach((img) => {
        const src =
          img.getAttribute('ec-data-src') ||
          img.getAttribute('data-src') ||
          img.getAttribute('src') ||
          '';
        if (!this.isLikelyTemplateOrIconImage(src, img)) {
          const isUploaded = /\/file_data\/|\/web\/upload\/|board_data|editor|cafe24img\.com/i.test(src);
          addCandidate(src, 'fr_view_img', isUploaded ? 90 : 65);
        }
      });

      candidates.sort((a, b) => b.priority - a.priority);
      return candidates;
    },

    getPostContentRoot(doc) {
      return (
        doc.querySelector('.boardView .detail .fr-view.fr-view-article') ||
        doc.querySelector('.boardView .detail .fr-view') ||
        doc.querySelector('.boardView .detail') ||
        doc.querySelector('.xans-board-read .detail') ||
        doc.body
      );
    },

    getBoardNoFromUrl(urlStr = location.href) {
      try {
        const u = new URL(urlStr);
        return u.searchParams.get('sel_board_no') || u.searchParams.get('board_no') || '5';
      } catch (_e) {
        return '5';
      }
    },

    getPostNoFromUrl(urlStr = location.href) {
      try {
        const u = new URL(urlStr);
        const qNo = u.searchParams.get('no') || u.searchParams.get('article_no');
        if (qNo) return qNo;
        const m = u.pathname.match(/\/article\/[^/]+\/\d+\/(\d+)/);
        if (m) return m[1];
      } catch (_e) {}
      return '';
    },

    findAdminBoardTable() {
      const exact = document.querySelector('div.mBoard table.eChkTr, table.eChkTr');
      if (exact) return exact;
      const tables = Array.from(document.querySelectorAll('table'));
      for (const tbl of tables) {
        const headerText = Array.from(tbl.querySelectorAll('thead th, tr:first-child th'))
          .map((th) => th.textContent.trim())
          .join('|');
        if (headerText.includes('제목') && (headerText.includes('번호') || headerText.includes('분류'))) {
          return tbl;
        }
      }
      return null;
    },

    getColumnIndexMap(table) {
      const map = {};
      const headerRow = table.querySelector('thead tr') || table.querySelector('tr');
      if (!headerRow) return map;
      const ths = Array.from(headerRow.querySelectorAll('th, td'));
      ths.forEach((th, idx) => {
        const t = th.textContent.replace(/\s+/g, '').trim();
        if (t.includes('번호')) map.num = idx;
        if (t.includes('분류') || t.includes('게시판')) map.board = idx;
        if (t.includes('제목')) map.subject = idx;
        if (t.includes('답변상태')) map.replyStatus = idx;
        if (t.includes('작성자')) map.author = idx;
        if (t.includes('작성일')) map.date = idx;
      });
      return map;
    },

    parseAdminListRow(tr, colMap, defaultBoardNo) {
      const tds = Array.from(tr.querySelectorAll('td'));
      if (tds.length < 6) return null;

      const subjectTd =
        (colMap.subject != null ? tds[colMap.subject] : null) ||
        tr.querySelector('td.left') ||
        tds.find((td) => td.querySelector('a.txtLink'));
      if (!subjectTd) return null;

      const titleLink = subjectTd.querySelector('a.txtLink') || subjectTd.querySelector('a');
      const subjectFullText = (titleLink?.textContent || subjectTd.textContent || '').replace(/\s+/g, ' ').trim();
      if (!subjectFullText) return null;

      const isReplyRow =
        Boolean(subjectTd.querySelector('.icoDepth')) ||
        /^\s*(?:ㄴ\s*)?\[답변\]/.test(subjectFullText) ||
        subjectFullText.includes('[답변]');

      let boardNo = defaultBoardNo || '5';
      let postNo = '';

      const previewBtn = tr.querySelector('a.layerPreviewPopup');
      if (previewBtn) {
        if (previewBtn.dataset.boardNo) boardNo = previewBtn.dataset.boardNo;
        if (previewBtn.dataset.no) postNo = previewBtn.dataset.no;
      }

      if (!postNo && titleLink) {
        const href = titleLink.getAttribute('href') || '';
        const m = href.match(/open_detail_view\(\s*'(\d+)'\s*,\s*'(\d+)'/);
        if (m) {
          boardNo = m[1];
          postNo = m[2];
        }
      }

      if (!postNo) {
        const hiddenNo = tr.querySelector('input[type="hidden"][name="no[]"]');
        if (hiddenNo && /^\d+$/.test(hiddenNo.value.trim())) {
          postNo = hiddenNo.value.trim();
        }
      }

      if (!postNo) {
        const ansBtn = tr.querySelector('a.btn_answer');
        if (ansBtn?.dataset?.no) postNo = ansBtn.dataset.no;
      }

      if (!postNo) return null;

      const postUrl = `${location.origin}/shop1/front/php/b/board_read.php?board_no=${encodeURIComponent(
        boardNo
      )}&no=${encodeURIComponent(postNo)}&is_pcver=T`;

      // Comment count format: <a class="txtLink"><span>제목</span>(1)</a>
      let commentCountInRow = 0;
      if (titleLink) {
        const linkClone = titleLink.cloneNode(true);
        linkClone.querySelectorAll('span').forEach((sp) => sp.remove());
        const trailing = (linkClone.textContent || '').trim();
        const mTrailing = trailing.match(/\((\d+)\)|\[(\d+)\]/);
        if (mTrailing) {
          commentCountInRow = parseInt(mTrailing[1] || mTrailing[2], 10) || 0;
        }
      }
      if (!commentCountInRow) {
        const mEnd = subjectFullText.match(/\((\d+)\)\s*$|\[(\d+)\]\s*$/);
        if (mEnd) {
          commentCountInRow = parseInt(mEnd[1] || mEnd[2], 10) || 0;
        }
      }

      const replyStatusEl =
        tr.querySelector(`#reply_status_msg_${postNo}`) || (colMap.replyStatus != null ? tds[colMap.replyStatus] : null);
      const replyStatusText = (replyStatusEl?.textContent || '').trim();
      const hasReplyCol = /답변완료/.test(replyStatusText);

      const authorTd = colMap.author != null && tds[colMap.author] ? tds[colMap.author] : null;
      const author = authorTd ? authorTd.textContent.replace(/\s+/g, ' ').trim() : '';
      let memberId = '';
      let memberGrade = '';
      if (authorTd) {
        const memberLink = authorTd.querySelector('a[href*="open_member_info"], a.txtLink');
        if (memberLink) {
          const mId = (memberLink.getAttribute('href') || '').match(/open_member_info\(\s*['"]([^'"]+)['"]\s*\)/);
          if (mId) memberId = mId[1].trim();
        }
        const mGrade = author.match(/\(([^)]+)\)\s*$/);
        if (mGrade) memberGrade = mGrade[1].trim();
      }
      const date = colMap.date != null && tds[colMap.date] ? tds[colMap.date].textContent.trim() : '';

      return {
        tr,
        subjectTd,
        authorTd,
        id: `${boardNo}_${postNo}`,
        boardNo,
        postNo,
        postUrl,
        title: subjectFullText,
        author,
        memberId,
        memberGrade,
        date,
        isReplyRow,
        commentCountInRow,
        hasReplyCol,
      };
    },

    injectRowBadge(subjectTd, text, tone = 'info') {
      if (!subjectTd) return;
      let badge = subjectTd.querySelector('.c2e-row-badge');
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'c2e-row-badge';
        subjectTd.appendChild(badge);
      }
      badge.dataset.tone = tone;
      badge.textContent = text;
    },

    extractMemberIdFromReadDoc(doc) {
      if (!doc) return '';
      const writerLink = doc.querySelector('span.writer a, .boardView .writer a, a[onclick*="member_info"]');
      if (writerLink) {
        const onclick = writerLink.getAttribute('onclick') || '';
        const mOnclick = onclick.match(/member_info\(\s*['"][^'"]*['"]\s*,\s*['"]([^'"]+)['"]\s*\)/);
        if (mOnclick) return mOnclick[1].trim();
        const mParen = (writerLink.textContent || '').match(/\(([A-Za-z0-9][A-Za-z0-9_.@+-]{0,99})\)\s*$/);
        if (mParen) return mParen[1].trim();
      }
      return '';
    },

    isAlreadyBGrade(gradeText) {
      return /^b\s*회원$/i.test(String(gradeText || '').trim());
    },

    isNonPromotableGrade(gradeText) {
      const g = String(gradeText || '').trim();
      if (!g) return false;
      if (this.isAlreadyBGrade(g)) return false;
      // 기존 도매/특수 등급(A, C, D, E, 특수회원, 운영자 등)은 실수로 B로 강등하지 않도록 보호
      return /^(?:[acde]\s*회원|특수회원|대표\s*운영자|운영자|관리자)$/i.test(g);
    },

    async changeMemberGradeToB(memberId) {
      const uid = String(memberId || '').trim();
      if (!uid) throw new Error('회원 ID가 비어 있습니다.');

      const targetUrl = `${location.origin}/admin/php/shop1/c/member_admin_d_f.php?mode=101&user_id=${encodeURIComponent(
        uid
      )}`;

      const readCurrentGrade = async () => {
        const resp = await fetch(targetUrl, { credentials: 'include' });
        if (!resp.ok) throw new Error(`회원상세 조회 실패 (HTTP ${resp.status})`);
        const html = await resp.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const sel = doc.querySelector('#group_no_b, select[name="group_no_b"]');
        if (!sel) throw new Error('회원등급 선택창(#group_no_b)을 찾지 못했습니다.');
        const selectedOpt = sel.options[sel.selectedIndex] || sel.querySelector('option[selected]');
        return {
          value: selectedOpt?.value || sel.value || '',
          label: (selectedOpt?.textContent || '').trim(),
        };
      };

      const iframe = document.createElement('iframe');
      iframe.style.cssText =
        'position:fixed;left:-9999px;top:-9999px;width:960px;height:700px;opacity:0;pointer-events:none;border:0;';
      document.body.appendChild(iframe);

      const waitForIframeLoad = (timeoutMs = 10000) =>
        new Promise((resolve, reject) => {
          let done = false;
          const timer = setTimeout(() => {
            if (!done) {
              done = true;
              reject(new Error('회원상세 페이지 로딩 시간 초과'));
            }
          }, timeoutMs);
          iframe.onload = () => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              resolve();
            }
          };
          iframe.onerror = () => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              reject(new Error('회원상세 페이지 로드 오류'));
            }
          };
        });

      try {
        const loadPromise = waitForIframeLoad(10000);
        iframe.src = targetUrl;
        await loadPromise;
        await sleep(250);

        const win = iframe.contentWindow;
        const doc = iframe.contentDocument || win?.document;
        if (!doc) throw new Error('회원상세 iframe 문서에 접근할 수 없습니다.');

        const sel = doc.querySelector('#group_no_b, select[name="group_no_b"]');
        if (!sel) throw new Error('회원등급 선택창(#group_no_b)을 찾지 못했습니다. 로그인 상태를 확인하세요.');

        const curOpt = sel.options[sel.selectedIndex];
        const prevGrade = (curOpt?.textContent || '').trim();
        if (this.isAlreadyBGrade(prevGrade)) {
          return { ok: true, status: 'already_b', prevGrade, newGrade: prevGrade };
        }
        if (this.isNonPromotableGrade(prevGrade)) {
          return { ok: false, status: 'protected_grade', prevGrade, newGrade: prevGrade, message: `기존 등급 보호(${prevGrade})` };
        }

        const bOpt =
          Array.from(sel.options).find((o) => this.isAlreadyBGrade(o.textContent)) ||
          Array.from(sel.options).find((o) => o.value === TARGET_CAFE24_GRADE_VALUE);
        if (!bOpt) throw new Error(`"${TARGET_CAFE24_GRADE_LABEL}" 옵션을 찾지 못했습니다.`);

        // 자동 확인 처리 (confirm -> true, alert 메시지 수집)
        const alertMsgs = [];
        try {
          win.confirm = () => true;
          win.alert = (m) => {
            alertMsgs.push(String(m ?? ''));
          };
        } catch (_e) {}

        sel.value = bOpt.value;
        sel.dispatchEvent(new win.Event('change', { bubbles: true }));
        await sleep(100);

        const fixBtn =
          doc.querySelector('a[onclick*="req_group_fix"]') ||
          Array.from(sel.parentElement?.querySelectorAll('a, button') || []).find((el) =>
            /수정/.test(el.textContent || '')
          );
        if (!fixBtn) throw new Error('회원등급 [수정] 버튼을 찾지 못했습니다.');

        // form1.submit()을 가로채어 req_group_fix()가 채운 모든 hidden/CSRF 필드를 그대로 fetch POST 전송
        // -> 브라우저 alert() 팝업 차단 없이 일괄 처리 가능! (req_group_fix가 AJAX를 쓰는 경우에도 그대로 호환)
        const form = doc.querySelector('form#form1, form[name="form1"]');
        let interceptedSubmit = null;
        if (form) {
          form.submit = function () {
            interceptedSubmit = {
              action: form.getAttribute('action') || 'member_admin_de_02.php',
              method: (form.getAttribute('method') || 'POST').toUpperCase(),
              enctype: (form.getAttribute('enctype') || '').toLowerCase(),
              formData: new win.FormData(form),
            };
          };
        }

        let reloaded = false;
        iframe.onload = () => {
          reloaded = true;
        };

        fixBtn.click();
        await sleep(250);

        if (interceptedSubmit) {
          const postUrl = new URL(interceptedSubmit.action, targetUrl).href;
          const fetchBody = interceptedSubmit.enctype.includes('multipart/form-data')
            ? interceptedSubmit.formData
            : new URLSearchParams(interceptedSubmit.formData);
          const postResp = await fetch(postUrl, {
            method: interceptedSubmit.method,
            body: fetchBody,
            credentials: 'include',
          });
          if (!postResp.ok) {
            throw new Error(`회원등급 저장 요청 실패 (HTTP ${postResp.status})`);
          }
        }

        // 제출/응답 완료 대기 후 실제 서버 상태 재조회 검증
        const deadline = Date.now() + 7000;
        let verified = null;
        await sleep(300);
        while (Date.now() < deadline) {
          if (reloaded) {
            await sleep(200);
          }
          try {
            const nowGrade = await readCurrentGrade();
            if (this.isAlreadyBGrade(nowGrade.label) || nowGrade.value === bOpt.value) {
              verified = nowGrade;
              break;
            }
          } catch (_e) {}
          await sleep(450);
        }

        if (!verified) {
          const alertInfo = alertMsgs.length ? ` (${alertMsgs.join(' / ')})` : '';
          throw new Error(`B 회원 변경 반영이 확인되지 않았습니다${alertInfo}`);
        }

        return {
          ok: true,
          status: 'changed',
          prevGrade,
          newGrade: verified.label || TARGET_CAFE24_GRADE_LABEL,
          alerts: alertMsgs,
        };
      } finally {
        iframe.remove();
      }
    },

    async batchChangeGradeToB(onStatus) {
      const settings = Store.getSettings();
      const table = this.findAdminBoardTable();
      if (!table) {
        throw new Error('카페24 게시물 목록 테이블(table.eChkTr)을 찾지 못했습니다.');
      }
      const colMap = this.getColumnIndexMap(table);
      const defaultBoardNo = this.getBoardNoFromUrl();
      const rows = Array.from(table.querySelectorAll('tbody tr'));
      const parsedRows = rows.map((tr) => this.parseAdminListRow(tr, colMap, defaultBoardNo)).filter(Boolean);
      if (!parsedRows.length) {
        throw new Error('현재 페이지에서 확인할 게시물 행을 찾지 못했습니다.');
      }

      const parentHasChildReply = new Set();
      for (let i = 0; i < parsedRows.length; i++) {
        if (parsedRows[i].isReplyRow) {
          for (let j = i - 1; j >= 0; j--) {
            if (!parsedRows[j].isReplyRow) {
              parentHasChildReply.add(parsedRows[j].id);
              break;
            }
          }
        }
      }

      const stats = {
        changed: 0,
        alreadyB: 0,
        skippedNoAttach: 0,
        skippedProtected: 0,
        skippedProcessed: 0,
        errors: 0,
      };
      const processedMembers = new Set();
      const queueMap = new Map(Store.getQueue().map((q) => [q.id, q]));

      for (let i = 0; i < parsedRows.length; i++) {
        const row = parsedRows[i];
        onStatus?.(`[B회원 ${i + 1}/${parsedRows.length}] 확인 중: ${row.author || row.postNo}`);

        if (row.isReplyRow) continue;
        if (settings.skipIfReplied && (row.hasReplyCol || parentHasChildReply.has(row.id))) {
          stats.skippedProcessed += 1;
          continue;
        }
        if (row.commentCountInRow > 0) {
          stats.skippedProcessed += 1;
          continue;
        }

        if (row.memberGrade && this.isAlreadyBGrade(row.memberGrade)) {
          stats.alreadyB += 1;
          this.injectRowBadge(row.subjectTd, '👑 이미 B회원', 'done');
          continue;
        }
        if (row.memberGrade && this.isNonPromotableGrade(row.memberGrade)) {
          stats.skippedProtected += 1;
          this.injectRowBadge(row.subjectTd, `🛡 등급유지(${row.memberGrade})`, 'muted');
          continue;
        }

        // 핵심 안전 규칙: 사업자등록증 미첨부 게시글은 절대 회원등급 변경 금지!
        try {
          const resp = await fetch(row.postUrl, { credentials: 'include' });
          if (!resp.ok) throw new Error(`게시글 조회 HTTP ${resp.status}`);
          const html = await resp.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');

          if (this.detectCommentsInReadDoc(doc).hasComment) {
            stats.skippedProcessed += 1;
            continue;
          }
          if (settings.skipIfReplied && this.detectReplyStatusInReadDoc(doc)) {
            stats.skippedProcessed += 1;
            continue;
          }

          const attachments = this.extractAttachmentsFromReadDoc(doc, row.postUrl);
          const qItem = queueMap.get(row.id);
          const rejectedByOcr = qItem && qItem.skipReason && qItem.skipReason.includes('사업자등록증 아님');
          if (!attachments.length || rejectedByOcr) {
            stats.skippedNoAttach += 1;
            this.injectRowBadge(row.subjectTd, '🚫 미첨부(등급유지)', 'warn');
            continue;
          }

          const memberId = row.memberId || this.extractMemberIdFromReadDoc(doc);
          if (!memberId) {
            stats.errors += 1;
            this.injectRowBadge(row.subjectTd, '⚠ 회원ID 없음', 'err');
            continue;
          }

          if (processedMembers.has(memberId)) {
            stats.alreadyB += 1;
            continue;
          }

          onStatus?.(`[B회원 ${i + 1}/${parsedRows.length}] 등급 변경 중: ${memberId} (첨부 ${attachments.length}건 확인)`);
          const res = await this.changeMemberGradeToB(memberId);
          processedMembers.add(memberId);

          if (res.status === 'changed') {
            stats.changed += 1;
            this.injectRowBadge(row.subjectTd, `👑 B회원 완료 (${memberId})`, 'ok');
            if (row.authorTd) {
              const link = row.authorTd.querySelector('a.txtLink');
              if (link) {
                link.textContent = link.textContent.replace(/\([^)]+\)\s*$/, `(${TARGET_CAFE24_GRADE_LABEL})`);
              }
            }
            if (qItem) {
              Store.updateQueueItem(row.id, {
                memberId,
                memberGrade: TARGET_CAFE24_GRADE_LABEL,
                hasBizLicenseAttachment: true,
                gradeChangedAt: Date.now(),
              });
            }
          } else if (res.status === 'already_b') {
            stats.alreadyB += 1;
            this.injectRowBadge(row.subjectTd, '👑 이미 B회원', 'done');
          } else if (res.status === 'protected_grade') {
            stats.skippedProtected += 1;
            this.injectRowBadge(row.subjectTd, `🛡 ${res.message}`, 'muted');
          }
        } catch (err) {
          stats.errors += 1;
          this.injectRowBadge(row.subjectTd, '⚠ 등급변경 오류', 'err');
          console.error('[C2E] B회원 변경 오류:', row.postNo, err);
        }

        await sleep(300);
      }

      return stats;
    },

    async processReadDoc({ doc, postUrl, boardNo, postNo, title, author, memberId = '', memberGrade = '', date, settings, onProgress, ignoreProcessed = false }) {
      const id = `${boardNo}_${postNo}`;
      const resolvedMemberId = memberId || this.extractMemberIdFromReadDoc(doc);

      // 1. 댓글 여부 확인
      const commentInfo = this.detectCommentsInReadDoc(doc);
      if (!ignoreProcessed && commentInfo.hasComment) {
        return {
          outcome: 'skipped',
          reason: `댓글 있음 (${commentInfo.count}개)`,
          item: {
            id,
            boardNo,
            postNo,
            postUrl,
            title,
            author,
            createdAt: date,
            status: 'skipped',
            skipReason: `댓글 있음 (${commentInfo.count}개)`,
            scannedAt: Date.now(),
          },
        };
      }

      // 2. 문제1: 답변완료 여부 확인
      if (!ignoreProcessed && settings.skipIfReplied && this.detectReplyStatusInReadDoc(doc)) {
        return {
          outcome: 'skipped',
          reason: '답변완료 (처리됨)',
          item: {
            id,
            boardNo,
            postNo,
            postUrl,
            title,
            author,
            createdAt: date,
            status: 'skipped',
            skipReason: '답변완료 (처리됨)',
            scannedAt: Date.now(),
          },
        };
      }

      // 3. 사업자등록증 첨부 여부 확인
      const attachments = this.extractAttachmentsFromReadDoc(doc, postUrl);
      if (!attachments.length) {
        return {
          outcome: 'skipped',
          reason: '사업자등록증 미첨부',
          item: {
            id,
            boardNo,
            postNo,
            postUrl,
            title,
            author,
            createdAt: date,
            status: 'skipped',
            skipReason: '사업자등록증 미첨부',
            scannedAt: Date.now(),
          },
        };
      }

      // 4. 문제2 & 문제5: 기본 양식 텍스트에서 사업자번호/상호/대표자/담당자/연락처/이메일/주소 추출
      const contentRoot = this.getPostContentRoot(doc);
      const rawText = this.extractTextWithLineBreaks(contentRoot);
      const parsed = this.parsePostText(rawText);

      // 상호명과 사업자번호가 둘 다 없으면 승인요청 기본양식이 아닌 일반 글로 판단해 제외
      if (!parsed.companyName && !parsed.bizNo) {
        return {
          outcome: 'skipped',
          reason: '기본 양식 없음 (상호·사업자번호 미기재)',
          item: {
            id,
            boardNo,
            postNo,
            postUrl,
            title,
            author,
            createdAt: date,
            status: 'skipped',
            skipReason: '기본 양식 없음 (상호·사업자번호 미기재)',
            scannedAt: Date.now(),
          },
        };
      }

      // 5. 문제5: 사업자등록증에서는 오직 업태·종목만 Gemini로 추출
      let chosenMedia = null;
      let chosenUrl = attachments[0].url;
      let ocrResult = null;
      let ocrStatus = settings.geminiApiKey ? 'running' : 'no_key';
      let ocrNote = settings.geminiApiKey ? '' : 'Gemini API 키 미설정 (업태·종목 직접 입력 또는 ⚙에서 키 등록)';
      let imageRotation = 0;
      let previewDataUrl = '';

      const candidatesToTry = attachments.slice(0, 3);
      for (let idx = 0; idx < candidatesToTry.length; idx++) {
        const cand = candidatesToTry[idx];
        try {
          if (onProgress) onProgress(`증빙 불러오는 중 (${idx + 1}/${candidatesToTry.length})...`);
          const media = await fetchMediaAsDataUrl(cand.url);
          if (!chosenMedia) {
            chosenMedia = media;
            chosenUrl = cand.url;
          }
          if (settings.geminiApiKey) {
            if (onProgress) onProgress('Gemini 업태·종목 분석 중...');
            const ocr = await GeminiModule.analyzeBizLicense({
              base64: media.base64,
              mimeType: media.mimeType,
              apiKey: settings.geminiApiKey,
              model: settings.geminiModel,
            });
            if (ocr.is_biz_license || idx === candidatesToTry.length - 1) {
              chosenMedia = media;
              chosenUrl = cand.url;
              ocrResult = ocr;
              ocrStatus = 'done';
              ocrNote = ocr.note || '';
              imageRotation = ocr.rotation_cw_deg || 0;
              break;
            }
          } else {
            break;
          }
        } catch (err) {
          ocrStatus = 'error';
          ocrNote = err.message || '이미지/OCR 처리 오류';
        }
      }

      if (ocrResult && ocrResult.is_biz_license === false) {
        return {
          outcome: 'skipped',
          reason: '첨부파일이 사업자등록증 아님',
          item: {
            id,
            boardNo,
            postNo,
            postUrl,
            title,
            author,
            createdAt: date,
            status: 'skipped',
            skipReason: '첨부파일이 사업자등록증 아님',
            scannedAt: Date.now(),
          },
        };
      }

      if (chosenMedia && chosenMedia.mimeType.startsWith('image/')) {
        previewDataUrl = await transformImageDataUrl(chosenMedia.dataUrl, imageRotation, 960, 0.76);
      }

      // 문제3, 4, 5:
      // - 사업자번호는 항상 000-00-00000 형식
      // - 상호/대표자/담당자/연락처/이메일/주소는 기본입력양식 값 그대로 사용
      // - 업태/종목만 사업자등록증 OCR 사용
      // - 계층그룹='온라인', 영업단가그룹='B등급' 고정
      const bizNo = normalizeBizNo(parsed.bizNo || '');
      const item = {
        id,
        boardNo,
        postNo,
        postUrl,
        title,
        author,
        memberId: resolvedMemberId,
        memberGrade: memberGrade || '',
        hasBizLicenseAttachment: true,
        createdAt: date,
        status: Store.isDonePost(id) || Store.isDoneBizNo(bizNo) ? 'done' : 'pending',
        skipReason: '',
        errorMsg: '',
        bizNo,
        companyName: stripAllSpaces(parsed.companyName || ''),
        ceoName: stripAllSpaces(parsed.ceoName || ''),
        managerName: stripAllSpaces(parsed.managerName || parsed.ceoName || ''),
        phone: parsed.phone || '',
        email: parsed.email || '',
        address: parsed.address || '',
        bizType: ocrResult?.biz_type || '',
        bizItem: ocrResult?.biz_item || '',
        hierarchyGroup: FIXED_HIERARCHY_GROUP,
        priceGroup: FIXED_PRICE_GROUP,
        ocrStatus,
        ocrNote,
        imageUrl: chosenUrl,
        imageMime: chosenMedia?.mimeType || 'image/jpeg',
        imagePreviewDataUrl: previewDataUrl,
        imageRotation,
        scannedAt: Date.now(),
        registeredAt: null,
      };

      if (item.status === 'done') {
        return { outcome: 'already_done', reason: '이미 등록 완료', item };
      }
      return { outcome: 'added', reason: '대기열 추가', item };
    },

    async scanCurrentListPage(onStatus) {
      const settings = Store.getSettings();
      // Remove any broken/stale pending items left over from earlier versions (no companyName & no bizNo)
      const cleanedQueue = Store.getQueue().filter(
        (x) => !((x.status === 'pending' || x.status === 'error') && !x.companyName && !x.bizNo)
      );
      Store.saveQueue(cleanedQueue);

      const table = this.findAdminBoardTable();
      if (!table) {
        throw new Error('카페24 게시물 목록 테이블(table.eChkTr)을 찾지 못했습니다.');
      }
      const colMap = this.getColumnIndexMap(table);
      const defaultBoardNo = this.getBoardNoFromUrl();
      const rows = Array.from(table.querySelectorAll('tbody tr'));
      const parsedRows = rows.map((tr) => this.parseAdminListRow(tr, colMap, defaultBoardNo)).filter(Boolean);

      if (!parsedRows.length) {
        throw new Error('현재 페이지에서 스캔할 게시물 행을 찾지 못했습니다.');
      }

      // 문제1: 카페24 게시판 목록에서 바로 아래 행이 [답변](.icoDepth)이면 원글은 이미 답변 달린 처리완료 건!
      const parentHasChildReply = new Set();
      for (let i = 0; i < parsedRows.length; i++) {
        if (parsedRows[i].isReplyRow) {
          // Walk upward to the nearest non-reply parent row
          for (let j = i - 1; j >= 0; j--) {
            if (!parsedRows[j].isReplyRow) {
              parentHasChildReply.add(parsedRows[j].id);
              break;
            }
          }
        }
      }

      const stats = {
        total: parsedRows.length,
        added: 0,
        skippedComment: 0,
        skippedNoAttach: 0,
        skippedReply: 0,
        alreadyDone: 0,
        errors: 0,
      };

      for (let i = 0; i < parsedRows.length; i++) {
        const row = parsedRows[i];
        onStatus?.(`[${i + 1}/${parsedRows.length}] 확인 중: ${row.title.slice(0, 22)}...`);

        if (row.isReplyRow) {
          stats.skippedReply += 1;
          Store.removeQueueItem(row.id);
          this.injectRowBadge(row.subjectTd, '답변글 제외', 'muted');
          continue;
        }

        if (settings.skipIfReplied && (row.hasReplyCol || parentHasChildReply.has(row.id))) {
          stats.skippedReply += 1;
          Store.updateQueueItem(row.id, { status: 'skipped', skipReason: '답변 달림 (처리됨)' });
          this.injectRowBadge(row.subjectTd, '✔ 답변달림 제외', 'muted');
          continue;
        }

        if (row.commentCountInRow > 0) {
          stats.skippedComment += 1;
          Store.updateQueueItem(row.id, {
            status: 'skipped',
            skipReason: `댓글 있음 (${row.commentCountInRow}개)`,
          });
          this.injectRowBadge(row.subjectTd, `💬 댓글(${row.commentCountInRow}) 제외`, 'muted');
          continue;
        }

        if (Store.isDonePost(row.id)) {
          stats.alreadyDone += 1;
          this.injectRowBadge(row.subjectTd, '✔ 등록완료', 'done');
          continue;
        }

        try {
          const resp = await fetch(row.postUrl, { credentials: 'include' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const html = await resp.text();
          const doc = new DOMParser().parseFromString(html, 'text/html');

          const res = await this.processReadDoc({
            doc,
            postUrl: row.postUrl,
            boardNo: row.boardNo,
            postNo: row.postNo,
            title: row.title,
            author: row.author,
            memberId: row.memberId,
            memberGrade: row.memberGrade,
            date: row.date,
            settings,
            onProgress: (msg) => onStatus?.(`[${i + 1}/${parsedRows.length}] ${row.postNo}: ${msg}`),
          });

          if (res.outcome === 'added') {
            Store.upsertQueueItem(res.item);
            stats.added += 1;
            const ocrTag = res.item.bizType ? 'OCR완료' : '업태확인필요';
            this.injectRowBadge(row.subjectTd, `✅ 대기열(${ocrTag})`, 'ok');
          } else if (res.outcome === 'already_done') {
            stats.alreadyDone += 1;
            this.injectRowBadge(row.subjectTd, '✔ 등록완료', 'done');
          } else {
            Store.upsertQueueItem(res.item);
            if (res.reason.includes('댓글')) {
              stats.skippedComment += 1;
              this.injectRowBadge(row.subjectTd, `💬 ${res.reason}`, 'muted');
            } else if (res.reason.includes('답변')) {
              stats.skippedReply += 1;
              this.injectRowBadge(row.subjectTd, `✔ ${res.reason}`, 'muted');
            } else {
              stats.skippedNoAttach += 1;
              this.injectRowBadge(row.subjectTd, `📎 ${res.reason}`, 'warn');
            }
          }
        } catch (err) {
          stats.errors += 1;
          this.injectRowBadge(row.subjectTd, '⚠ 오류', 'err');
          console.error('[C2E] 스캔 오류:', row.postNo, err);
        }

        await sleep(250);
      }

      return stats;
    },

    async scanCurrentReadPage(onStatus, forceIgnoreProcessed = false) {
      const settings = Store.getSettings();
      const boardNo = this.getBoardNoFromUrl();
      const postNo = this.getPostNoFromUrl() || String(Date.now());
      const titleEl = document.querySelector('.boardView .subject h3, .xans-board-read .subject') || null;
      const title = (titleEl?.textContent || document.title || '도매회원 승인 요청').trim();

      const res = await this.processReadDoc({
        doc: document,
        postUrl: location.href,
        boardNo,
        postNo,
        title,
        author: '',
        date: '',
        settings,
        onProgress: onStatus,
        ignoreProcessed: forceIgnoreProcessed,
      });

      if (res.outcome === 'added' || res.outcome === 'skipped') {
        Store.upsertQueueItem(res.item);
      }
      return res;
    },
  };

  // ============================================================================
  // 5. Ecount ERP Automation Engine (Shadow DOM + Placeholder-First + Direct Text)
  // ============================================================================
  const EcountModule = {
    FIELD_SPECS: [
      {
        key: 'bizNo',
        label: '거래처코드',
        labels: ['거래처코드'],
        placeholders: ['거래처코드'],
        cids: ['business_no', 'cust_cd', 'custcode'],
        required: true,
        type: 'text',
      },
      {
        key: 'hierarchyGroup',
        label: '거래처계층그룹',
        labels: ['거래처계층그룹', '계층그룹'],
        placeholders: ['거래처계층그룹', '계층그룹'],
        cids: ['cust_group', 'tree_group', 'hierarchy', 'cust_level_group'],
        required: true,
        type: 'text_enter', // 문제3: 고정값 '온라인' 텍스트 입력 + Enter
      },
      {
        key: 'companyName',
        label: '상호(이름)',
        labels: ['상호(이름)', '상호이름', '상호'],
        placeholders: ['상호(이름)', '상호'],
        cids: ['cust_name', 'cust_des', 'business_name'],
        required: true,
        type: 'text',
      },
      {
        key: 'ceoName',
        label: '대표자명',
        labels: ['대표자명', '대표자'],
        placeholders: ['대표자명', '대표자'],
        cids: ['boss_name', 'ceo_name'],
        required: true,
        type: 'text',
      },
      {
        key: 'bizType',
        label: '업태',
        labels: ['업태'],
        placeholders: ['업태'],
        cids: ['uptae', 'biz_type'],
        required: true,
        type: 'text',
      },
      {
        key: 'bizItem',
        label: '종목',
        labels: ['종목'],
        placeholders: ['종목'],
        cids: ['jongmok', 'biz_item'],
        required: true,
        type: 'text',
      },
      {
        key: 'phone',
        label: '전화번호',
        labels: ['전화번호', '전화'],
        placeholders: ['전화번호'],
        excludeLabels: ['담당자', '휴대폰', '모바일', 'fax', '팩스'],
        cids: ['tel', 'tel_no'],
        required: true,
        type: 'text',
      },
      {
        key: 'managerName',
        label: '업체담당자',
        labels: ['업체담당자', '담당자'],
        placeholders: ['업체담당자'],
        excludeLabels: ['번호', '전화', '연락처', '이메일', 'email'],
        cids: ['dm_post', 'manager', 'charge'],
        required: false,
        type: 'text',
      },
      {
        key: 'email',
        label: 'Email',
        labels: ['email', '이메일', 'e-mail'],
        placeholders: ['email', '이메일'],
        cids: ['email', 'mail'],
        required: false,
        type: 'text',
      },
      {
        key: 'address',
        label: '주소1',
        labels: ['주소1', '주소'],
        placeholders: ['주소1', '주소'],
        excludeLabels: ['우편번호', '주소2', '상세', '주소검색'],
        cids: ['addr', 'addr1', 'address1'],
        required: true,
        type: 'text',
      },
      {
        key: 'accountHolder',
        label: '예금주',
        labels: ['예금주'],
        placeholders: ['예금주'],
        cids: ['depositor', 'acct_owner'],
        required: false,
        type: 'text',
        optionalSetting: 'fillAccountHolder',
      },
      {
        key: 'priceGroup',
        label: '영업단가그룹',
        labels: ['영업단가그룹', '단가그룹'],
        placeholders: ['영업단가그룹', '단가그룹'],
        cids: ['sale_price_group', 'price_group', 'out_price_group'],
        required: true,
        type: 'text_enter', // 문제3: 고정값 'B등급' 텍스트 입력 + Enter (팝업 강제 X)
      },
    ],

    collectDeepRoots(startNode = document, visited = new Set()) {
      const roots = [];
      if (!startNode || visited.has(startNode)) return roots;
      visited.add(startNode);
      roots.push(startNode);

      const walkChildren = (container) => {
        if (!container || typeof container.querySelectorAll !== 'function') return;
        const all = container.querySelectorAll('*');
        for (const el of all) {
          const sr = getShadowRootFor(el);
          if (sr && !visited.has(sr)) {
            roots.push(...this.collectDeepRoots(sr, visited));
          }
          if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
            try {
              const childDoc = el.contentDocument || el.contentWindow?.document;
              if (childDoc && !visited.has(childDoc)) {
                roots.push(...this.collectDeepRoots(childDoc, visited));
              }
            } catch (_e) {}
          }
        }
      };

      const selfSr = getShadowRootFor(startNode);
      if (selfSr && !visited.has(selfSr)) {
        roots.push(...this.collectDeepRoots(selfSr, visited));
      }
      walkChildren(startNode);

      // When scanning from top document, also include any connected ShadowRoot hosts directly
      if (startNode === document) {
        for (const host of SHADOW_HOSTS) {
          if (!host || !host.isConnected) continue;
          const sr = getShadowRootFor(host);
          if (sr && !visited.has(sr)) {
            roots.push(...this.collectDeepRoots(sr, visited));
          }
        }
      }
      return roots;
    },

    queryAllDeep(startNode, selector) {
      const roots = this.collectDeepRoots(startNode);
      const out = [];
      const seen = new Set();
      for (const r of roots) {
        if (typeof r.querySelectorAll !== 'function') continue;
        let nodes;
        try {
          nodes = r.querySelectorAll(selector);
        } catch (_e) {
          continue;
        }
        for (const n of nodes) {
          if (!seen.has(n)) {
            seen.add(n);
            out.push(n);
          }
        }
      }
      return out;
    },

    isVisible(el) {
      if (!el || !el.ownerDocument) return false;
      const win = el.ownerDocument.defaultView || window;
      try {
        const style = win.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      } catch (_e) {
        return false;
      }
    },

    isTextLikeControl(el) {
      if (!el) return false;
      if (el.tagName === 'TEXTAREA') {
        return !el.disabled && !el.readOnly && this.isVisible(el);
      }
      if (el.tagName !== 'INPUT') return false;
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (['hidden', 'checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image'].includes(type)) {
        return false;
      }
      if (el.disabled || el.readOnly) return false;
      return this.isVisible(el);
    },

    findViewerHostByPrefix(prefix) {
      const hosts = Array.from(document.querySelectorAll(`[data-viewer-id^="${prefix}"]`)).filter((el) =>
        this.isVisible(el)
      );
      if (!hosts.length) return null;
      return hosts[hosts.length - 1];
    },

    findDialogByTitle(titleKeyword) {
      const dialogs = Array.from(document.querySelectorAll('.ui-dialog.panel-modal, .ui-dialog')).filter((el) =>
        this.isVisible(el)
      );
      for (let i = dialogs.length - 1; i >= 0; i--) {
        const titleEl = dialogs[i].querySelector('.ui-dialog-title');
        if (titleEl && (titleEl.textContent || '').includes(titleKeyword)) {
          return dialogs[i];
        }
      }
      return null;
    },

    findVendorFormContext() {
      const bizSpec = this.FIELD_SPECS[0]; // 거래처코드
      const nameSpec = this.FIELD_SPECS[2]; // 상호(이름)

      // Priority 1: Visible ESA002M viewer (queryAllDeep traverses both light DOM and ANY nested ShadowRoots inside it!)
      const esa002Host = this.findViewerHostByPrefix('ESA002M');
      if (esa002Host) {
        const dialog = esa002Host.closest('.ui-dialog.panel-modal, .ui-dialog') || esa002Host;
        if (this.findFieldInRoot(esa002Host, bizSpec) && this.findFieldInRoot(esa002Host, nameSpec)) {
          return { host: esa002Host, root: esa002Host, dialog, doc: document, mode: 'esa002m_deep' };
        }
      }

      // Priority 2: Visible dialog titled '거래처등록'
      const dlg = this.findDialogByTitle('거래처등록');
      if (dlg && this.findFieldInRoot(dlg, bizSpec) && this.findFieldInRoot(dlg, nameSpec)) {
        return { host: dlg, root: dlg, dialog: dlg, doc: document, mode: 'dialog_deep' };
      }

      // Priority 3: Deep scan all captured ShadowRoots & document (newest first)
      const roots = this.collectDeepRoots(document);
      for (let i = roots.length - 1; i >= 0; i--) {
        const r = roots[i];
        if (this.findFieldInRoot(r, bizSpec) && this.findFieldInRoot(r, nameSpec)) {
          const hostEl = r.host || null;
          const dialog = hostEl ? hostEl.closest?.('.ui-dialog.panel-modal, .ui-dialog') : this.findDialogByTitle('거래처등록');
          return { host: hostEl, root: r, dialog: dialog || null, doc: document, mode: 'shadow_deep_fallback' };
        }
      }
      return null;
    },

    // Placeholder-first + Same-row geometric Y-band label matching (prevents cross-row mismatch!)
    findFieldInRoot(root, spec) {
      const allCtrls = this.queryAllDeep(root, 'input, textarea').filter((c) => this.isTextLikeControl(c));
      const targetNorms = spec.labels.map(normalizeLabel);
      const phNorms = (spec.placeholders || spec.labels).map(normalizeLabel);
      const excludeNorms = (spec.excludeLabels || []).map(normalizeLabel);

      // Strategy 1 (Highest accuracy): Exact placeholder / title / aria-label match
      for (const ctrl of allCtrls) {
        const ph = normalizeLabel(
          ctrl.getAttribute('placeholder') || ctrl.getAttribute('title') || ctrl.getAttribute('aria-label') || ''
        );
        if (!ph) continue;
        if (excludeNorms.some((ex) => ph.includes(ex))) continue;
        if (phNorms.includes(ph)) {
          return {
            input: ctrl,
            container: ctrl.parentElement?.parentElement || ctrl.parentElement,
            via: 'placeholder_exact',
          };
        }
      }

      // Strategy 2: Exact label text on the SAME horizontal row (centerY diff < 24px, input to the right of label)
      const labelCandidates = this.queryAllDeep(
        root,
        'th, label, dt, span, div, td, p, [class*="label"], [class*="title"]'
      );
      for (const el of labelCandidates) {
        if (!this.isVisible(el)) continue;
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'BUTTON') continue;
        if (el.children.length > 3) continue;
        const rawText = (el.textContent || '').trim();
        if (!rawText || rawText.length > 22) continue;
        const norm = normalizeLabel(rawText);
        if (!norm || excludeNorms.some((ex) => norm.includes(ex))) continue;
        if (!targetNorms.includes(norm)) continue;

        const lr = el.getBoundingClientRect();
        const labelMidY = lr.top + lr.height / 2;

        // Find the closest visible control on the EXACT SAME horizontal row to the right of this label
        const sameRowCtrls = allCtrls
          .map((ctrl) => {
            const cr = ctrl.getBoundingClientRect();
            const ctrlMidY = cr.top + cr.height / 2;
            return {
              ctrl,
              dy: Math.abs(ctrlMidY - labelMidY),
              dx: cr.left - lr.right,
            };
          })
          .filter((c) => {
            if (c.dy > 24 || c.dx < -12) return false;
            const ph = normalizeLabel(c.ctrl.getAttribute('placeholder') || '');
            if (ph && excludeNorms.some((ex) => ph.includes(ex))) return false;
            return true;
          })
          .sort((a, b) => a.dy - b.dy || a.dx - b.dx);

        if (sameRowCtrls.length) {
          const best = sameRowCtrls[0].ctrl;
          return {
            input: best,
            container: best.parentElement?.parentElement || best.parentElement,
            via: 'label_same_row',
          };
        }
      }

      // Strategy 3: data-cid / name / id heuristic
      const cids = (spec.cids || []).map((c) => c.toLowerCase());
      for (const ctrl of allCtrls) {
        const sig = [
          ctrl.getAttribute('data-cid'),
          ctrl.getAttribute('data-id'),
          ctrl.getAttribute('name'),
          ctrl.getAttribute('id'),
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!sig) continue;
        if (excludeNorms.some((ex) => sig.includes(ex))) continue;
        if (cids.some((c) => sig.includes(c))) {
          return {
            input: ctrl,
            container: ctrl.parentElement?.parentElement || ctrl.parentElement,
            via: 'attr_cid',
          };
        }
      }

      return null;
    },

    findSaveButton(ctx) {
      const targetRoot = ctx?.root || document;
      const btns = this.queryAllDeep(
        targetRoot,
        'button, a, input[type="button"], input[type="submit"], [role="button"]'
      ).filter((el) => this.isVisible(el));

      for (const btn of btns) {
        const txt = (btn.textContent || btn.value || '').replace(/\s+/g, '').trim();
        if (/^저장\(F8\)$/i.test(txt)) return btn;
      }
      for (const btn of btns) {
        const txt = (btn.textContent || btn.value || '').replace(/\s+/g, '').trim();
        if (txt.includes('저장') && txt.includes('F8') && !txt.includes('/')) return btn;
      }
      for (const btn of btns) {
        const txt = (btn.textContent || btn.value || '').replace(/\s+/g, '').trim();
        if (txt === '저장') return btn;
      }
      return null;
    },

    findNewButton() {
      const esa001Host = this.findViewerHostByPrefix('ESA001M_');
      const searchRoot = (esa001Host && getShadowRootFor(esa001Host)) || document;
      const btns = this.queryAllDeep(
        searchRoot,
        'button, a, input[type="button"], [role="button"]'
      ).filter((el) => this.isVisible(el));

      for (const btn of btns) {
        const txt = (btn.textContent || btn.value || '').replace(/\s+/g, '').trim();
        if (/^신규(\(F2\))?$/i.test(txt)) return btn;
      }
      return null;
    },

    // React / Ecount v3 Shadow DOM-safe text entry:
    // 1) Try native browser execCommand('insertText') after focus + select-all
    // 2) Fallback to native prototype setter + React _valueTracker sync + InputEvent + change
    typeIntoControl(ctrl, value) {
      const win = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : null) || ctrl.ownerDocument?.defaultView || window;
      const strVal = String(value ?? '');
      const prevVal = ctrl.value;

      try {
        ctrl.scrollIntoView({ block: 'nearest' });
      } catch (_e) {}
      ctrl.focus();
      ctrl.click();
      try {
        if (typeof ctrl.setSelectionRange === 'function') {
          ctrl.setSelectionRange(0, (ctrl.value || '').length);
        } else {
          ctrl.select();
        }
      } catch (_e) {}

      let appliedViaExec = false;
      try {
        appliedViaExec = document.execCommand('insertText', false, strVal) && ctrl.value === strVal;
      } catch (_e) {
        appliedViaExec = false;
      }

      if (!appliedViaExec || ctrl.value !== strVal) {
        const isTextarea = ctrl.tagName === 'TEXTAREA';
        const proto = isTextarea ? win.HTMLTextAreaElement?.prototype : win.HTMLInputElement?.prototype;
        const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
        if (setter) {
          setter.call(ctrl, strVal);
        } else {
          ctrl.value = strVal;
        }
        // Reset React's internal _valueTracker so React sees a genuine value transition (critical for pre-filled '00050'!)
        try {
          if (ctrl._valueTracker && typeof ctrl._valueTracker.setValue === 'function') {
            ctrl._valueTracker.setValue(prevVal);
          }
        } catch (_e) {}

        const evInit = { bubbles: true, composed: true, cancelable: true };
        try {
          ctrl.dispatchEvent(
            new win.InputEvent('input', Object.assign({ data: strVal, inputType: 'insertText' }, evInit))
          );
        } catch (_e) {
          ctrl.dispatchEvent(new win.Event('input', evInit));
        }
        ctrl.dispatchEvent(new win.Event('change', evInit));
      }
    },

    async fillTextField(ctrl, value) {
      const win = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : null) || ctrl.ownerDocument?.defaultView || window;
      const expectedFull = String(value ?? '').trim();
      const maxLen = Number(ctrl.maxLength);
      const toEnter = maxLen > 0 && expectedFull.length > maxLen ? expectedFull.slice(0, maxLen) : expectedFull;
      this.typeIntoControl(ctrl, toEnter);
      await sleep(80);
      ctrl.dispatchEvent(new win.Event('blur', { bubbles: true, composed: true }));
      await sleep(60);
      const actual = (ctrl.value || '').trim();
      if (!actual) return false;
      return actual === toEnter || (actual.length >= 2 && expectedFull.startsWith(actual));
    },

    hasTagChipInContainer(container, input, targetText) {
      if (!container) return false;
      const targetNorm = normalizeLabel(targetText);
      const nodes = this.queryAllDeep(container, 'li, span, div, a, button');
      for (const el of nodes) {
        if (el === input || el.contains(input)) continue;
        if (!this.isVisible(el)) continue;
        if (el.children.length > 3) continue;
        const raw = (el.textContent || '').trim();
        if (!raw || raw.length > 35) continue;
        const norm = normalizeLabel(raw);
        if (norm && (norm === targetNorm || norm.includes(targetNorm))) {
          return true;
        }
      }
      return false;
    },

    // 문제3: '온라인' / 'B등급' 고정 텍스트 입력 + Enter (팝업이 자동으로 열리면 자동 클릭만 보조, 팝업 강제 실패 없음)
    async fillFixedTextEnterField(fieldMatch, targetText) {
      const { input, container } = fieldMatch;
      const win = (typeof unsafeWindow !== 'undefined' ? unsafeWindow : null) || window;
      const targetNorm = normalizeLabel(targetText);

      // Already filled or chip exists
      if (
        this.hasTagChipInContainer(container, input, targetText) ||
        normalizeLabel(input.value || '') === targetNorm
      ) {
        return { ok: true, method: 'already_set' };
      }

      this.typeIntoControl(input, targetText);
      await sleep(140);

      // Press Enter so Ecount resolves '온라인' -> chip or 'B등급' -> group
      input.focus();
      const enterInit = {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        composed: true,
        cancelable: true,
      };
      input.dispatchEvent(new win.KeyboardEvent('keydown', enterInit));
      input.dispatchEvent(new win.KeyboardEvent('keypress', enterInit));
      input.dispatchEvent(new win.KeyboardEvent('keyup', enterInit));
      await sleep(450);

      // If Enter happened to open CM020P or a lookup dialog, auto-click targetText silently
      const cmHost = this.findViewerHostByPrefix('CM020P_');
      const cmSr = cmHost ? getShadowRootFor(cmHost) : null;
      if (cmSr) {
        const links = this.queryAllDeep(cmSr, 'a, td, span').filter((el) => this.isVisible(el));
        const matchEl = links.find((el) => el.tagName === 'A' && normalizeLabel(el.textContent) === targetNorm) ||
          links.find((el) => el.children.length <= 2 && normalizeLabel(el.textContent) === targetNorm);
        if (matchEl) {
          matchEl.click();
          await sleep(300);
        }
      }

      // Check chip OR text value present
      const chipOk = this.hasTagChipInContainer(container, input, targetText);
      const valOk = normalizeLabel(input.value || '').includes(targetNorm);
      if (chipOk || valOk) {
        return { ok: true, method: chipOk ? 'enter_chip' : 'text_entered' };
      }

      // If Enter cleared the input (e.g. 영업단가그룹 cleared on Enter), re-type plain text and finish
      this.typeIntoControl(input, targetText);
      await sleep(100);
      const finalOk =
        this.hasTagChipInContainer(container, input, targetText) ||
        normalizeLabel(input.value || '').includes(targetNorm);
      return { ok: finalOk, method: finalOk ? 'direct_text' : 'failed' };
    },

    async fillVendorForm(item, settings) {
      const ctx = this.findVendorFormContext();
      if (!ctx) {
        if (!SHADOW_HOOK_ACTIVE) {
          throw new Error('Shadow DOM 훅이 활성화되지 않았습니다. 이카운트 페이지를 새로고침(F5)한 뒤 다시 시도해 주세요.');
        }
        throw new Error('이카운트 "거래처등록" 화면을 찾지 못했습니다. 거래처등록 팝업을 열어주세요.');
      }

      // 혹시 기존 대기열에 이메일+주소가 붙어 저장된 항목이 있으면 입력 시 자동 분리 복구
      let rawEmail = item.email || '';
      let rawAddress = item.address || '';
      if (rawEmail && !rawAddress && /(?:7\s*[.)]|사업장\s*소재지|주소\s*[:：])/.test(rawEmail)) {
        const recovered = Cafe24Module.parsePostText(`6. 이메일 : ${rawEmail}`);
        if (recovered.email) rawEmail = recovered.email;
        if (recovered.address) rawAddress = recovered.address;
      }

      const cleanCompany = stripAllSpaces(item.companyName || '');
      const cleanCeo = stripAllSpaces(item.ceoName || '');
      const cleanManager = stripAllSpaces(item.managerName || item.ceoName || '');

      const values = {
        bizNo: normalizeBizNo(item.bizNo || ''),
        hierarchyGroup: FIXED_HIERARCHY_GROUP,
        companyName: cleanCompany,
        ceoName: cleanCeo,
        bizType: firstBizItemOnly(item.bizType || '', true),
        bizItem: firstBizItemOnly(item.bizItem || '', false),
        phone: normalizePhone(item.phone || ''),
        managerName: cleanManager,
        email: normalizeEmail(rawEmail),
        address: rawAddress,
        accountHolder: settings.fillAccountHolder ? cleanCeo : '',
        priceGroup: FIXED_PRICE_GROUP,
      };

      const report = [];
      const missingRequired = [];
      const filledChecks = [];

      for (const spec of this.FIELD_SPECS) {
        if (spec.optionalSetting && !settings[spec.optionalSetting]) {
          continue;
        }
        const val = values[spec.key];
        if (!val) {
          if (spec.required) missingRequired.push(`${spec.label}(값 없음)`);
          report.push({ key: spec.key, label: spec.label, ok: !spec.required, detail: '값 비어있음' });
          continue;
        }

        const found = this.findFieldInRoot(ctx.root, spec);
        if (!found) {
          if (spec.required) missingRequired.push(`${spec.label}(입력칸 못찾음)`);
          report.push({ key: spec.key, label: spec.label, ok: false, detail: '입력칸 못찾음' });
          continue;
        }

        if (spec.type === 'text_enter') {
          const res = await this.fillFixedTextEnterField(found, val);
          if (!res.ok && spec.required) missingRequired.push(`${spec.label}(입력 미확인)`);
          report.push({ key: spec.key, label: spec.label, ok: res.ok, detail: `${val} [${res.method}]` });
        } else {
          const ok = await this.fillTextField(found.input, val);
          if (!ok && spec.required) missingRequired.push(`${spec.label}(입력 미확인)`);
          report.push({ key: spec.key, label: spec.label, ok, detail: val });
          filledChecks.push({ spec, input: found.input, expected: val });
        }
        await sleep(80);
      }

      // Final verification pass: ensure no earlier field was wiped by a later re-render
      await sleep(150);
      for (const chk of filledChecks) {
        const cur = (chk.input.value || '').trim();
        const exp = chk.expected.trim();
        const isMatch = cur && (cur === exp || (cur.length >= 2 && exp.startsWith(cur)));
        if (!isMatch) {
          await this.fillTextField(chk.input, chk.expected);
          const curAfter = (chk.input.value || '').trim();
          const isMatchAfter = curAfter && (curAfter === exp || (curAfter.length >= 2 && exp.startsWith(curAfter)));
          if (!isMatchAfter && chk.spec.required) {
            if (!missingRequired.some((m) => m.startsWith(chk.spec.label))) {
              missingRequired.push(`${chk.spec.label}(재확인 실패)`);
            }
          }
        }
      }

      return {
        ctx,
        allRequiredOk: missingRequired.length === 0,
        missingRequired,
        report,
      };
    },

    detectAlertOrDialog(excludeDialog) {
      const dialogs = Array.from(
        document.querySelectorAll('.ui-dialog.panel-modal, .ui-dialog, .ec-alert, [role="alertdialog"]')
      ).filter((el) => el !== excludeDialog && this.isVisible(el));

      for (let i = dialogs.length - 1; i >= 0; i--) {
        const dlg = dialogs[i];
        const title = (dlg.querySelector('.ui-dialog-title')?.textContent || '').trim();
        if (title.includes('거래처등록') || title.includes('영업단가그룹')) continue;

        const roots = this.collectDeepRoots(dlg);
        const text = roots
          .map((r) => (r.textContent || '').replace(/\s+/g, ' ').trim())
          .join(' ')
          .trim();
        if (!text) continue;

        const btns = this.queryAllDeep(dlg, 'button, a, input[type="button"], [role="button"]').filter((b) =>
          this.isVisible(b)
        );
        const okBtn = btns.find((b) =>
          /^(확인|예|닫기|OK|YES)$/i.test((b.textContent || b.value || '').replace(/\s+/g, ''))
        );
        return { el: dlg, text, okBtn };
      }
      return null;
    },

    async clickSaveAndWait(ctx) {
      const saveBtn = this.findSaveButton(ctx);
      if (!saveBtn) {
        return { saved: false, status: 'no_save_btn', message: '저장(F8) 버튼을 찾지 못했습니다.' };
      }

      const bizSpec = this.FIELD_SPECS[0];
      const bizFieldBefore = this.findFieldInRoot(ctx.root, bizSpec);
      const bizValBefore = bizFieldBefore?.input?.value || '';

      saveBtn.click();

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        await sleep(300);

        const dlg = this.detectAlertOrDialog(ctx.dialog);
        if (dlg) {
          if (/중복|이미\s*등록|이미\s*존재|사용\s*중인\s*거래처/.test(dlg.text)) {
            if (dlg.okBtn) dlg.okBtn.click();
            await sleep(250);
            const closeBtn = ctx.dialog?.querySelector('.ui-dialog-titlebar-close');
            if (closeBtn) closeBtn.click();
            await sleep(300);
            return { saved: false, status: 'duplicate', message: `이미 등록된 거래처: ${dlg.text.slice(0, 80)}` };
          }
          if (/저장\s*하시겠습니까|계속\s*하시겠습니까/.test(dlg.text)) {
            if (dlg.okBtn) dlg.okBtn.click();
            await sleep(350);
            continue;
          }
          if (/저장되었습니다|저장\s*완료/.test(dlg.text)) {
            if (dlg.okBtn) dlg.okBtn.click();
            await sleep(250);
            return { saved: true, status: 'saved', message: '저장 완료' };
          }
          if (/필수|입력해|오류|실패|잘못/.test(dlg.text)) {
            return { saved: false, status: 'error', message: `이카운트 알림: ${dlg.text.slice(0, 100)}` };
          }
        }

        const formNow = this.findVendorFormContext();
        if (!formNow) {
          return { saved: true, status: 'saved_closed', message: '저장 후 창 닫힘 확인' };
        }
        const bizFieldNow = this.findFieldInRoot(formNow.root, bizSpec);
        const nowVal = bizFieldNow?.input?.value?.trim() || '';
        if (bizValBefore && nowVal !== bizValBefore) {
          return { saved: true, status: 'saved_reset', message: '저장 후 신규 초기화 확인' };
        }
      }

      return { saved: true, status: 'clicked_unconfirmed', message: '저장(F8) 클릭 완료 (결과 확인 필요)' };
    },

    runDiagnostics() {
      const lines = [
        `Shadow DOM 훅: ${SHADOW_HOOK_ACTIVE ? '✅ 활성' : '❌ 비활성 (F5 새로고침 필요)'} · 캡처: ${SHADOW_HOSTS.size}개`,
      ];
      const ctx = this.findVendorFormContext();
      if (!ctx) {
        const hasNew = Boolean(this.findNewButton());
        lines.push('❌ "거래처등록(ESA002M)" 입력 창을 찾지 못했습니다.');
        lines.push(
          hasNew
            ? '✅ 거래처리스트(ESA001M)의 "신규(F2)" 버튼 감지됨'
            : 'ℹ 거래처등록 팝업을 연 뒤 다시 진단해 주세요.'
        );
        return { foundForm: false, hasNewButton: hasNew, lines };
      }

      lines.push(`✅ "거래처등록" 감지 성공 (${ctx.mode})`);
      for (const spec of this.FIELD_SPECS) {
        const m = this.findFieldInRoot(ctx.root, spec);
        if (m) {
          const tag = m.input.tagName.toLowerCase();
          const ph = m.input.getAttribute('placeholder') || '';
          const val = (m.input.value || '').slice(0, 15);
          lines.push(`  ✅ ${spec.label}: <${tag}> ${m.via} ph="${ph}" val="${val}"`);
        } else {
          lines.push(`  ❌ ${spec.label}: 찾지 못함`);
        }
      }
      const saveBtn = this.findSaveButton(ctx);
      lines.push(saveBtn ? '  ✅ 저장(F8) 버튼 감지됨' : '  ❌ 저장(F8) 버튼 찾지 못함');
      return { foundForm: true, lines };
    },
  };

  // ============================================================================
  // 6. Floating UI & License Preview/Edit Modal
  // ============================================================================
  const UIState = {
    pageType: detectPageType(),
    activeTab: 'pending',
    selectedId: null,
    showSettings: false,
    busy: false,
    batchRunning: false,
    batchStopRequested: false,
    statusText: '',
    statusTone: 'info',
  };

  function injectStyles() {
    GM_addStyle(`
      #c2e-panel {
        position: fixed;
        z-index: 2147483600;
        width: 340px;
        max-height: 82vh;
        display: flex;
        flex-direction: column;
        background: #ffffff;
        color: #1f2937;
        border: 1px solid #cbd5e1;
        border-radius: 12px;
        box-shadow: 0 12px 32px rgba(15, 23, 42, 0.18);
        font-family: 'Malgun Gothic', 'Apple SD Gothic Neo', -apple-system, BlinkMacSystemFont, sans-serif;
        font-size: 12px;
        line-height: 1.45;
        overflow: hidden;
      }
      #c2e-panel.c2e-collapsed { width: auto; max-height: none; }
      #c2e-panel * { box-sizing: border-box; }
      .c2e-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 9px 12px;
        background: linear-gradient(135deg, #1d4ed8, #2563eb);
        color: #ffffff;
        cursor: move;
        user-select: none;
      }
      .c2e-title { font-weight: 700; font-size: 12.5px; display: flex; align-items: center; gap: 6px; white-space: nowrap; }
      .c2e-pill { background: rgba(255,255,255,0.22); color: #fff; padding: 1px 7px; border-radius: 999px; font-size: 11px; font-weight: 700; }
      .c2e-hdr-btns { display: flex; gap: 4px; }
      .c2e-icon-btn {
        border: none;
        background: rgba(255,255,255,0.18);
        color: #fff;
        width: 24px;
        height: 24px;
        border-radius: 6px;
        cursor: pointer;
        font-size: 13px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .c2e-icon-btn:hover { background: rgba(255,255,255,0.3); }
      .c2e-body { display: flex; flex-direction: column; overflow: hidden; max-height: calc(82vh - 42px); }
      .c2e-section { padding: 9px 11px; border-bottom: 1px solid #e5e7eb; }
      .c2e-btn-row { display: flex; flex-wrap: wrap; gap: 6px; }
      .c2e-btn {
        border: 1px solid #cbd5e1;
        background: #f8fafc;
        color: #1e293b;
        padding: 6px 10px;
        border-radius: 7px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: all 0.12s;
      }
      .c2e-btn:hover:not(:disabled) { background: #e2e8f0; }
      .c2e-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .c2e-btn-primary { background: #2563eb; border-color: #2563eb; color: #ffffff; }
      .c2e-btn-primary:hover:not(:disabled) { background: #1d4ed8; }
      .c2e-btn-success { background: #059669; border-color: #059669; color: #ffffff; }
      .c2e-btn-success:hover:not(:disabled) { background: #047857; }
      .c2e-btn-danger { background: #dc2626; border-color: #dc2626; color: #ffffff; }
      .c2e-btn-sm { padding: 3px 7px; font-size: 11px; border-radius: 5px; }
      .c2e-status {
        margin-top: 7px;
        padding: 6px 8px;
        border-radius: 6px;
        font-size: 11.5px;
        background: #eff6ff;
        color: #1e40af;
        word-break: break-word;
      }
      .c2e-status[data-tone="ok"] { background: #ecfdf5; color: #065f46; }
      .c2e-status[data-tone="warn"] { background: #fffbeb; color: #92400e; }
      .c2e-status[data-tone="err"] { background: #fef2f2; color: #991b1b; }
      .c2e-check-row { display: flex; align-items: center; gap: 6px; margin-top: 7px; font-size: 11.5px; color: #334155; cursor: pointer; }
      .c2e-tabs { display: flex; background: #f1f5f9; padding: 4px; gap: 4px; border-bottom: 1px solid #e5e7eb; }
      .c2e-tab { flex: 1; border: none; background: transparent; padding: 5px 4px; border-radius: 6px; font-size: 11.5px; font-weight: 600; color: #475569; cursor: pointer; }
      .c2e-tab.active { background: #ffffff; color: #1d4ed8; box-shadow: 0 1px 3px rgba(0,0,0,0.08); }
      .c2e-list { overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 7px; min-height: 90px; max-height: 360px; }
      .c2e-empty { text-align: center; color: #94a3b8; padding: 22px 10px; font-size: 12px; }
      .c2e-card { border: 1px solid #e2e8f0; border-radius: 8px; padding: 8px 9px; background: #ffffff; cursor: pointer; transition: border-color 0.12s, background 0.12s; }
      .c2e-card:hover { border-color: #93c5fd; }
      .c2e-card.selected { border-color: #2563eb; background: #f0f7ff; }
      .c2e-card-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 3px; }
      .c2e-card-name { font-weight: 700; font-size: 12.5px; color: #0f172a; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .c2e-card-meta { font-size: 11px; color: #475569; margin-bottom: 3px; }
      .c2e-tag { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10.5px; font-weight: 600; background: #e2e8f0; color: #334155; }
      .c2e-tag-ok { background: #d1fae5; color: #065f46; }
      .c2e-tag-warn { background: #fef3c7; color: #92400e; }
      .c2e-tag-err { background: #fee2e2; color: #991b1b; }
      .c2e-card-actions { display: flex; gap: 5px; margin-top: 6px; }
      .c2e-settings { padding: 10px 12px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; overflow-y: auto; max-height: 400px; }
      .c2e-field { margin-bottom: 8px; }
      .c2e-field label { display: block; font-size: 11px; font-weight: 700; color: #334155; margin-bottom: 3px; }
      .c2e-input, .c2e-select { width: 100%; padding: 5px 8px; border: 1px solid #cbd5e1; border-radius: 6px; font-size: 12px; background: #ffffff; color: #0f172a; }
      .c2e-diag-box {
        margin-top: 8px;
        padding: 7px 8px;
        background: #0f172a;
        color: #e2e8f0;
        border-radius: 6px;
        font-family: Consolas, monospace;
        font-size: 11px;
        white-space: pre-wrap;
        max-height: 200px;
        overflow-y: auto;
      }
      .c2e-row-badge {
        display: inline-block;
        margin-left: 6px;
        padding: 1px 6px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 700;
        vertical-align: middle;
        background: #dbeafe;
        color: #1e40af;
      }
      .c2e-row-badge[data-tone="ok"] { background: #d1fae5; color: #065f46; }
      .c2e-row-badge[data-tone="done"] { background: #e0e7ff; color: #3730a3; }
      .c2e-row-badge[data-tone="warn"] { background: #fef3c7; color: #92400e; }
      .c2e-row-badge[data-tone="err"] { background: #fee2e2; color: #991b1b; }
      .c2e-row-badge[data-tone="muted"] { background: #f1f5f9; color: #64748b; }

      #c2e-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483640;
        background: rgba(15, 23, 42, 0.58);
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 18px;
      }
      .c2e-modal {
        background: #ffffff;
        width: min(1040px, 95vw);
        max-height: 90vh;
        border-radius: 12px;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        box-shadow: 0 20px 50px rgba(0,0,0,0.35);
        font-family: 'Malgun Gothic', -apple-system, sans-serif;
        font-size: 12px;
      }
      .c2e-modal-hdr { display: flex; align-items: center; justify-content: space-between; padding: 11px 16px; background: #1e293b; color: #ffffff; font-weight: 700; font-size: 13.5px; }
      .c2e-modal-body { display: grid; grid-template-columns: 1.15fr 1fr; gap: 0; overflow: hidden; flex: 1; }
      .c2e-modal-left { background: #0f172a; display: flex; flex-direction: column; overflow: hidden; border-right: 1px solid #334155; }
      .c2e-img-toolbar { display: flex; gap: 6px; padding: 8px 10px; background: #1e293b; align-items: center; flex-wrap: wrap; }
      .c2e-img-stage { flex: 1; overflow: auto; display: flex; align-items: center; justify-content: center; padding: 14px; min-height: 360px; }
      .c2e-img-stage img { max-width: 100%; transition: transform 0.15s ease; transform-origin: center center; box-shadow: 0 4px 16px rgba(0,0,0,0.4); background: #fff; }
      .c2e-modal-right { padding: 14px 16px; overflow-y: auto; max-height: calc(90vh - 96px); }
      .c2e-form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 9px; }
      .c2e-form-grid .c2e-full { grid-column: 1 / -1; }
      .c2e-modal-ftr { display: flex; justify-content: space-between; align-items: center; padding: 10px 16px; background: #f8fafc; border-top: 1px solid #e2e8f0; }
    `);
  }

  function setStatus(text, tone = 'info') {
    UIState.statusText = text;
    UIState.statusTone = tone;
    renderPanel();
  }

  function createPanelRoot() {
    if (document.getElementById('c2e-panel')) return document.getElementById('c2e-panel');
    const settings = Store.getSettings();
    const panel = document.createElement('div');
    panel.id = 'c2e-panel';
    panel.style.top = `${Math.max(8, settings.panelTop ?? 56)}px`;
    panel.style.right = `${Math.max(8, settings.panelRight ?? 16)}px`;
    document.body.appendChild(panel);
    return panel;
  }

  function attachDrag(panel) {
    const hdr = panel.querySelector('.c2e-header');
    if (!hdr) return;
    hdr.onmousedown = (e) => {
      if (e.target.closest('button')) return;
      const rect = panel.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      const initTop = rect.top;
      const initRight = window.innerWidth - rect.right;

      const onMove = (ev) => {
        const nextTop = Math.max(4, Math.min(window.innerHeight - 50, initTop + (ev.clientY - startY)));
        const nextRight = Math.max(4, Math.min(window.innerWidth - 100, initRight - (ev.clientX - startX)));
        panel.style.top = `${nextTop}px`;
        panel.style.right = `${nextRight}px`;
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        const r = panel.getBoundingClientRect();
        Store.saveSettings({
          panelTop: Math.round(r.top),
          panelRight: Math.round(window.innerWidth - r.right),
        });
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    };
  }

  function renderPanel() {
    if (!document.body) return;
    const panel = createPanelRoot();
    const settings = Store.getSettings();
    const queue = Store.getQueue();

    const pendingItems = queue.filter((x) => x.status === 'pending' || x.status === 'error');
    const doneItems = queue.filter((x) => x.status === 'done');
    const skippedItems = queue.filter((x) => x.status === 'skipped');

    if (!UIState.selectedId && pendingItems.length) {
      UIState.selectedId = pendingItems[0].id;
    }

    if (settings.panelCollapsed) {
      panel.classList.add('c2e-collapsed');
      panel.innerHTML = `
        <div class="c2e-header">
          <div class="c2e-title">
            <span>거래처 자동등록</span>
            <span class="c2e-pill">대기 ${pendingItems.length}</span>
          </div>
          <div class="c2e-hdr-btns">
            <button class="c2e-icon-btn" id="c2e-btn-expand" title="펼치기">+</button>
          </div>
        </div>
      `;
      attachDrag(panel);
      panel.querySelector('#c2e-btn-expand').onclick = () => {
        Store.saveSettings({ panelCollapsed: false });
        renderPanel();
      };
      return;
    }

    panel.classList.remove('c2e-collapsed');

    const visibleItems =
      UIState.activeTab === 'pending'
        ? pendingItems
        : UIState.activeTab === 'done'
        ? doneItems
        : skippedItems;

    let actionHtml = '';
    if (UIState.pageType === 'cafe24_list') {
      actionHtml = `
        <div class="c2e-btn-row">
          <button class="c2e-btn c2e-btn-primary" id="c2e-scan-list" ${UIState.busy ? 'disabled' : ''}>
            ${UIState.busy ? '처리 중...' : '📋 미처리 승인요청 일괄 스캔'}
          </button>
          <button class="c2e-btn c2e-btn-success" id="c2e-batch-grade-b" ${UIState.busy ? 'disabled' : ''} title="사업자등록증 첨부가 확인된 미처리 작성자만 B 회원으로 일괄 변경">
            👑 B회원 일괄 변경
          </button>
          <button class="c2e-btn" id="c2e-clear-pending" title="대기열 비우기">대기 비우기</button>
          <button class="c2e-btn" id="c2e-clear-skipped" title="제외 목록 비우기">제외 정리</button>
        </div>
        <div style="font-size:11px;color:#64748b;margin-top:5px;">
          기준: 미답변 + 댓글 없음 + 사업자등록증 첨부 글만 수집/등급변경 (미첨부 제외)
        </div>
      `;
    } else if (UIState.pageType === 'cafe24_read') {
      const commentInfo = Cafe24Module.detectCommentsInReadDoc(document);
      const isReplied = Cafe24Module.detectReplyStatusInReadDoc(document);
      const attachCount = Cafe24Module.extractAttachmentsFromReadDoc(document, location.href).length;
      const readMemberId = Cafe24Module.extractMemberIdFromReadDoc(document);
      actionHtml = `
        <div style="margin-bottom:6px;font-size:11.5px;display:flex;gap:4px;flex-wrap:wrap;">
          ${
            commentInfo.hasComment
              ? `<span class="c2e-tag c2e-tag-warn">💬 댓글 있음 (${commentInfo.count}개)</span>`
              : '<span class="c2e-tag c2e-tag-ok">💬 댓글 없음</span>'
          }
          ${
            isReplied
              ? '<span class="c2e-tag c2e-tag-warn">✔ 답변완료</span>'
              : '<span class="c2e-tag c2e-tag-ok">미답변</span>'
          }
          ${
            attachCount > 0
              ? `<span class="c2e-tag c2e-tag-ok">📎 첨부 ${attachCount}건</span>`
              : '<span class="c2e-tag c2e-tag-err">📎 미첨부</span>'
          }
        </div>
        <div class="c2e-btn-row">
          <button class="c2e-btn c2e-btn-primary" id="c2e-scan-read" ${UIState.busy ? 'disabled' : ''}>
            ${UIState.busy ? '분석 중...' : '➕ 이 게시글 대기열 추가 (OCR)'}
          </button>
          <button class="c2e-btn c2e-btn-success" id="c2e-read-grade-b" ${
            UIState.busy || attachCount === 0 || !readMemberId ? 'disabled' : ''
          } title="${
            attachCount === 0 ? '사업자등록증 미첨부 글은 등급 변경 불가' : `작성자(${readMemberId || '-'})를 B 회원으로 변경`
          }">
            👑 B회원 변경
          </button>
        </div>
      `;
    } else if (UIState.pageType === 'ecount') {
      const formFound = Boolean(EcountModule.findVendorFormContext());
      const newBtnFound = Boolean(EcountModule.findNewButton());
      actionHtml = `
        <div style="margin-bottom:6px;font-size:11px;display:flex;gap:4px;flex-wrap:wrap;">
          ${
            formFound
              ? '<span class="c2e-tag c2e-tag-ok">🟢 거래처등록 창 감지됨</span>'
              : newBtnFound
              ? '<span class="c2e-tag c2e-tag-warn">🟡 거래처리스트 감지</span>'
              : '<span class="c2e-tag">⚪ 거래처등록 화면 대기 중</span>'
          }
          <span class="c2e-tag ${SHADOW_HOOK_ACTIVE ? 'c2e-tag-ok' : 'c2e-tag-err'}">
            ${SHADOW_HOOK_ACTIVE ? 'Shadow 연결됨' : 'F5 새로고침 필요'}
          </span>
        </div>
        <div class="c2e-btn-row">
          <button class="c2e-btn c2e-btn-primary" id="c2e-fill-one" ${UIState.busy || !pendingItems.length ? 'disabled' : ''}>
            ▶ 선택 1건 입력
          </button>
          ${
            UIState.batchRunning
              ? '<button class="c2e-btn c2e-btn-danger" id="c2e-stop-batch">⏹ 중지</button>'
              : `<button class="c2e-btn c2e-btn-success" id="c2e-run-batch" ${
                  UIState.busy || !pendingItems.length ? 'disabled' : ''
                }>⚡ 연속 자동등록 (${pendingItems.length})</button>`
          }
        </div>
        <label class="c2e-check-row">
          <input type="checkbox" id="c2e-toggle-autosave" ${settings.autoSave ? 'checked' : ''} />
          <span>입력 검증 완료 시 <b>저장(F8)</b> 자동 클릭</span>
        </label>
        <div style="font-size:10.5px;color:#64748b;margin-top:4px;">
          고정입력: 계층그룹(<b>${FIXED_HIERARCHY_GROUP}</b>) · 영업단가그룹(<b>${FIXED_PRICE_GROUP}</b>)
        </div>
      `;
    }

    const apiKeyNotice = !settings.geminiApiKey
      ? '<div class="c2e-status" data-tone="warn">⚠ Gemini API 키 미설정: 우측 상단 ⚙에서 키를 입력하면 사업자등록증 업태·종목이 자동 추출됩니다.</div>'
      : '';

    const settingsHtml = UIState.showSettings
      ? `
        <div class="c2e-settings">
          <div class="c2e-field">
            <label>Gemini API Key (<a href="https://aistudio.google.com/apikey" target="_blank" style="color:#2563eb;">무료 발급</a>)</label>
            <div style="display:flex;gap:5px;">
              <input class="c2e-input" type="password" id="c2e-set-apikey" value="${escapeHtml(settings.geminiApiKey)}" placeholder="AIza..." />
              <button class="c2e-btn c2e-btn-sm" id="c2e-test-apikey">테스트</button>
            </div>
          </div>
          <div class="c2e-field">
            <label>Gemini 모델</label>
            <select class="c2e-select" id="c2e-set-model">
              <option value="gemini-3.5-flash-lite" ${settings.geminiModel === 'gemini-3.5-flash-lite' ? 'selected' : ''}>gemini-3.5-flash-lite (추천 · 최신)</option>
              <option value="gemini-3.5-flash" ${settings.geminiModel === 'gemini-3.5-flash' ? 'selected' : ''}>gemini-3.5-flash (고정밀)</option>
              <option value="gemini-2.5-flash" ${settings.geminiModel === 'gemini-2.5-flash' ? 'selected' : ''}>gemini-2.5-flash (구계정용)</option>
            </select>
          </div>
          <label class="c2e-check-row">
            <input type="checkbox" id="c2e-set-skipreply" ${settings.skipIfReplied ? 'checked' : ''} />
            <span>답변이 달린 게시글 자동 제외 (기본 켜짐)</span>
          </label>
          <label class="c2e-check-row">
            <input type="checkbox" id="c2e-set-holder" ${settings.fillAccountHolder ? 'checked' : ''} />
            <span>예금주에 대표자명 자동 입력</span>
          </label>
          <div class="c2e-btn-row" style="margin-top:9px;">
            <button class="c2e-btn c2e-btn-primary c2e-btn-sm" id="c2e-save-settings">설정 저장</button>
            ${
              UIState.pageType === 'ecount'
                ? '<button class="c2e-btn c2e-btn-sm" id="c2e-run-diag">🔧 이카운트 DOM 진단</button>'
                : ''
            }
            <button class="c2e-btn c2e-btn-sm" id="c2e-reset-all" style="color:#dc2626;">대기열 초기화</button>
          </div>
          <div id="c2e-diag-output"></div>
        </div>
      `
      : '';

    const listHtml = visibleItems.length
      ? visibleItems
          .map((item) => {
            const isSel = item.id === UIState.selectedId;
            const missingBizType = !item.bizType || !item.bizItem;
            return `
              <div class="c2e-card ${isSel ? 'selected' : ''}" data-id="${escapeHtml(item.id)}">
                <div class="c2e-card-top">
                  <div class="c2e-card-name">${escapeHtml(item.companyName || '(상호 미확인)')}</div>
                  <span class="c2e-tag ${
                    item.status === 'done'
                      ? 'c2e-tag-ok'
                      : item.status === 'error'
                      ? 'c2e-tag-err'
                      : item.status === 'skipped'
                      ? ''
                      : missingBizType
                      ? 'c2e-tag-warn'
                      : 'c2e-tag-ok'
                  }">
                    ${
                      item.status === 'done'
                        ? '완료'
                        : item.status === 'error'
                        ? '오류'
                        : item.status === 'skipped'
                        ? '제외'
                        : missingBizType
                        ? '업태/종목 확인'
                        : '준비완료'
                    }
                  </span>
                </div>
                ${
                  item.status === 'skipped'
                    ? `<div class="c2e-card-meta">사유: ${escapeHtml(item.skipReason || '-')} (#${escapeHtml(
                        item.postNo
                      )})</div>`
                    : `
                      <div class="c2e-card-meta">
                        <b>${escapeHtml(normalizeBizNo(item.bizNo || '') || '사업자번호 없음')}</b> · 대표 ${escapeHtml(
                        item.ceoName || '-'
                      )} · 담당 ${escapeHtml(item.managerName || '-')}
                      </div>
                      <div class="c2e-card-meta">
                        업태: <b>${escapeHtml(item.bizType || '미입력')}</b> / 종목: <b>${escapeHtml(
                        item.bizItem || '미입력'
                      )}</b>
                      </div>
                      ${
                        item.errorMsg
                          ? `<div class="c2e-card-meta" style="color:#b91c1c;">⚠ ${escapeHtml(item.errorMsg)}</div>`
                          : ''
                      }
                    `
                }
                <div class="c2e-card-actions">
                  ${
                    item.status !== 'skipped'
                      ? `<button class="c2e-btn c2e-btn-sm c2e-act-edit" data-id="${escapeHtml(item.id)}">🔍 증빙/편집</button>`
                      : ''
                  }
                  ${
                    UIState.pageType.startsWith('cafe24_') &&
                    item.status !== 'skipped' &&
                    item.memberId &&
                    (item.hasBizLicenseAttachment !== false) &&
                    !Cafe24Module.isAlreadyBGrade(item.memberGrade)
                      ? `<button class="c2e-btn c2e-btn-success c2e-btn-sm c2e-act-gradeb" data-id="${escapeHtml(
                          item.id
                        )}" ${UIState.busy ? 'disabled' : ''}>👑 B회원</button>`
                      : item.memberGrade && Cafe24Module.isAlreadyBGrade(item.memberGrade)
                      ? '<span class="c2e-tag c2e-tag-ok" style="align-self:center;">B회원</span>'
                      : ''
                  }
                  ${
                    UIState.pageType === 'ecount' && (item.status === 'pending' || item.status === 'error')
                      ? `<button class="c2e-btn c2e-btn-primary c2e-btn-sm c2e-act-fill" data-id="${escapeHtml(
                          item.id
                        )}">▶ 입력</button>`
                      : ''
                  }
                  ${
                    item.status === 'skipped' || item.status === 'done'
                      ? `<button class="c2e-btn c2e-btn-sm c2e-act-restore" data-id="${escapeHtml(item.id)}">대기열로</button>`
                      : ''
                  }
                  <button class="c2e-btn c2e-btn-sm c2e-act-del" data-id="${escapeHtml(item.id)}" style="margin-left:auto;color:#64748b;">삭제</button>
                </div>
              </div>
            `;
          })
          .join('')
      : `<div class="c2e-empty">${
          UIState.activeTab === 'pending'
            ? '대기 중인 거래처가 없습니다.<br>카페24 게시판에서 스캔해 주세요.'
            : UIState.activeTab === 'done'
            ? '등록 완료된 내역이 없습니다.'
            : '제외된 게시글이 없습니다.'
        }</div>`;

    panel.innerHTML = `
      <div class="c2e-header">
        <div class="c2e-title">
          <span>거래처 자동등록</span>
          <span class="c2e-pill">v${APP_VERSION}</span>
        </div>
        <div class="c2e-hdr-btns">
          <button class="c2e-icon-btn" id="c2e-btn-settings" title="설정">⚙</button>
          <button class="c2e-icon-btn" id="c2e-btn-collapse" title="접기">—</button>
        </div>
      </div>
      <div class="c2e-body">
        ${settingsHtml}
        <div class="c2e-section">
          ${actionHtml}
          ${apiKeyNotice}
          ${
            UIState.statusText
              ? `<div class="c2e-status" data-tone="${UIState.statusTone}">${escapeHtml(UIState.statusText)}</div>`
              : ''
          }
        </div>
        <div class="c2e-tabs">
          <button class="c2e-tab ${UIState.activeTab === 'pending' ? 'active' : ''}" data-tab="pending">대기 (${pendingItems.length})</button>
          <button class="c2e-tab ${UIState.activeTab === 'done' ? 'active' : ''}" data-tab="done">완료 (${doneItems.length})</button>
          <button class="c2e-tab ${UIState.activeTab === 'skipped' ? 'active' : ''}" data-tab="skipped">제외 (${skippedItems.length})</button>
        </div>
        <div class="c2e-list">${listHtml}</div>
      </div>
    `;

    attachDrag(panel);
    bindPanelEvents(panel);
  }

  function bindPanelEvents(panel) {
    panel.querySelector('#c2e-btn-collapse').onclick = () => {
      Store.saveSettings({ panelCollapsed: true });
      renderPanel();
    };
    panel.querySelector('#c2e-btn-settings').onclick = () => {
      UIState.showSettings = !UIState.showSettings;
      renderPanel();
    };

    panel.querySelectorAll('.c2e-tab').forEach((btn) => {
      btn.onclick = () => {
        UIState.activeTab = btn.dataset.tab;
        renderPanel();
      };
    });

    const saveSettingsBtn = panel.querySelector('#c2e-save-settings');
    if (saveSettingsBtn) {
      saveSettingsBtn.onclick = () => {
        Store.saveSettings({
          geminiApiKey: panel.querySelector('#c2e-set-apikey').value.trim(),
          geminiModel: panel.querySelector('#c2e-set-model').value,
          fillAccountHolder: panel.querySelector('#c2e-set-holder').checked,
          skipIfReplied: panel.querySelector('#c2e-set-skipreply').checked,
        });
        UIState.showSettings = false;
        setStatus('설정이 저장되었습니다.', 'ok');
      };
    }

    const testKeyBtn = panel.querySelector('#c2e-test-apikey');
    if (testKeyBtn) {
      testKeyBtn.onclick = async () => {
        const key = panel.querySelector('#c2e-set-apikey').value.trim();
        const model = panel.querySelector('#c2e-set-model').value;
        testKeyBtn.disabled = true;
        testKeyBtn.textContent = '확인중...';
        try {
          const res = await GeminiModule.testApiKey(key, model);
          const usedModel = res?.modelUsed || model;
          Store.saveSettings({ geminiApiKey: key, geminiModel: usedModel });
          setStatus(`Gemini API 키 연결 성공! (사용 모델: ${usedModel})`, 'ok');
        } catch (err) {
          setStatus(`API 키 오류: ${err.message}`, 'err');
        } finally {
          testKeyBtn.disabled = false;
          testKeyBtn.textContent = '테스트';
        }
      };
    }

    const diagBtn = panel.querySelector('#c2e-run-diag');
    if (diagBtn) {
      diagBtn.onclick = () => {
        const res = EcountModule.runDiagnostics();
        const out = panel.querySelector('#c2e-diag-output');
        if (out) {
          out.innerHTML = `<div class="c2e-diag-box">${escapeHtml(res.lines.join('\n'))}</div>`;
        }
      };
    }

    const resetBtn = panel.querySelector('#c2e-reset-all');
    if (resetBtn) {
      resetBtn.onclick = () => {
        if (!confirm('대기열과 등록 완료 기록을 모두 초기화할까요? (API 키 등 설정은 유지됩니다)')) return;
        Store.saveQueue([]);
        Store.clearDoneLog();
        UIState.selectedId = null;
        setStatus('대기열 및 완료 기록을 초기화했습니다.', 'info');
      };
    }

    const scanListBtn = panel.querySelector('#c2e-scan-list');
    if (scanListBtn) {
      scanListBtn.onclick = async () => {
        UIState.busy = true;
        setStatus('게시물 목록 스캔 시작...', 'info');
        try {
          const s = await Cafe24Module.scanCurrentListPage((msg) => setStatus(msg, 'info'));
          setStatus(
            `스캔 완료: 신규 ${s.added}건 (답변제외 ${s.skippedReply}, 댓글제외 ${s.skippedComment}, 미첨부 ${s.skippedNoAttach}, 완료 ${s.alreadyDone})`,
            s.added > 0 ? 'ok' : 'info'
          );
        } catch (err) {
          setStatus(`스캔 실패: ${err.message}`, 'err');
        } finally {
          UIState.busy = false;
          renderPanel();
        }
      };
    }

    const batchGradeBtn = panel.querySelector('#c2e-batch-grade-b');
    if (batchGradeBtn) {
      batchGradeBtn.onclick = async () => {
        if (!confirm('현재 페이지의 미처리 게시글 중 "사업자등록증이 첨부된 일반회원"만 B 회원으로 변경합니다.\n(사업자등록증 미첨부 글은 절대 변경하지 않습니다)\n\n진행할까요?')) {
          return;
        }
        UIState.busy = true;
        setStatus('사업자등록증 첨부 확인 및 B 회원 변경 시작...', 'info');
        try {
          const s = await Cafe24Module.batchChangeGradeToB((msg) => setStatus(msg, 'info'));
          setStatus(
            `B회원 변경 완료: 변경 ${s.changed}건 (이미B회원 ${s.alreadyB}, 미첨부제외 ${s.skippedNoAttach}, 등급보호 ${s.skippedProtected}, 처리글제외 ${s.skippedProcessed}, 오류 ${s.errors})`,
            s.errors > 0 ? 'warn' : s.changed > 0 ? 'ok' : 'info'
          );
        } catch (err) {
          setStatus(`B회원 변경 실패: ${err.message}`, 'err');
        } finally {
          UIState.busy = false;
          renderPanel();
        }
      };
    }

    const readGradeBtn = panel.querySelector('#c2e-read-grade-b');
    if (readGradeBtn) {
      readGradeBtn.onclick = async () => {
        const attachments = Cafe24Module.extractAttachmentsFromReadDoc(document, location.href);
        if (!attachments.length) {
          setStatus('사업자등록증 미첨부 게시글이므로 회원등급을 변경하지 않습니다.', 'warn');
          return;
        }
        const memberId = Cafe24Module.extractMemberIdFromReadDoc(document);
        if (!memberId) {
          setStatus('작성자 회원 ID를 찾지 못했습니다.', 'err');
          return;
        }
        if (!confirm(`작성자(${memberId})의 회원등급을 "${TARGET_CAFE24_GRADE_LABEL}"으로 변경할까요?`)) return;
        UIState.busy = true;
        setStatus(`회원등급 변경 중 (${memberId})...`, 'info');
        try {
          const res = await Cafe24Module.changeMemberGradeToB(memberId);
          if (res.status === 'changed') {
            setStatus(`✅ B 회원 변경 완료: ${memberId} (${res.prevGrade} → ${res.newGrade})`, 'ok');
          } else if (res.status === 'already_b') {
            setStatus(`이미 B 회원입니다: ${memberId}`, 'info');
          } else {
            setStatus(`등급 변경 보류: ${memberId} (${res.message || res.prevGrade})`, 'warn');
          }
        } catch (err) {
          setStatus(`등급 변경 실패: ${err.message}`, 'err');
        } finally {
          UIState.busy = false;
          renderPanel();
        }
      };
    }

    const clearPendingBtn = panel.querySelector('#c2e-clear-pending');
    if (clearPendingBtn) {
      clearPendingBtn.onclick = () => {
        const kept = Store.getQueue().filter((x) => x.status !== 'pending' && x.status !== 'error');
        Store.saveQueue(kept);
        UIState.selectedId = null;
        setStatus('대기 목록을 비웠습니다.', 'info');
      };
    }

    const clearSkippedBtn = panel.querySelector('#c2e-clear-skipped');
    if (clearSkippedBtn) {
      clearSkippedBtn.onclick = () => {
        const kept = Store.getQueue().filter((x) => x.status !== 'skipped');
        Store.saveQueue(kept);
        setStatus('제외 목록을 비웠습니다.', 'info');
      };
    }

    const scanReadBtn = panel.querySelector('#c2e-scan-read');
    if (scanReadBtn) {
      scanReadBtn.onclick = async () => {
        const commentInfo = Cafe24Module.detectCommentsInReadDoc(document);
        const isReplied = Cafe24Module.detectReplyStatusInReadDoc(document);
        let forceIgnore = false;
        if (commentInfo.hasComment || isReplied) {
          const reason = [
            isReplied ? '답변완료' : '',
            commentInfo.hasComment ? `댓글 ${commentInfo.count}개` : '',
          ]
            .filter(Boolean)
            .join(', ');
          forceIgnore = confirm(`이 게시글은 이미 처리된 글(${reason})로 보입니다.\n그래도 대기열에 강제 추가할까요?`);
          if (!forceIgnore) return;
        }
        UIState.busy = true;
        setStatus('현재 게시글 분석 중...', 'info');
        try {
          const res = await Cafe24Module.scanCurrentReadPage((msg) => setStatus(msg, 'info'), forceIgnore);
          if (res.outcome === 'added') {
            UIState.selectedId = res.item.id;
            setStatus(`대기열 추가 완료: ${res.item.companyName || res.item.bizNo}`, 'ok');
          } else if (res.outcome === 'already_done') {
            setStatus('이미 등록 완료된 거래처입니다.', 'warn');
          } else {
            setStatus(`제외됨: ${res.reason}`, 'warn');
          }
        } catch (err) {
          setStatus(`분석 실패: ${err.message}`, 'err');
        } finally {
          UIState.busy = false;
          renderPanel();
        }
      };
    }

    const autoSaveToggle = panel.querySelector('#c2e-toggle-autosave');
    if (autoSaveToggle) {
      autoSaveToggle.onchange = () => {
        Store.saveSettings({ autoSave: autoSaveToggle.checked });
      };
    }

    const fillOneBtn = panel.querySelector('#c2e-fill-one');
    if (fillOneBtn) {
      fillOneBtn.onclick = () => {
        const q = Store.getQueue();
        const item =
          q.find((x) => x.id === UIState.selectedId && (x.status === 'pending' || x.status === 'error')) ||
          q.find((x) => x.status === 'pending' || x.status === 'error');
        if (item) runSingleEcountEntry(item);
      };
    }

    const batchBtn = panel.querySelector('#c2e-run-batch');
    if (batchBtn) {
      batchBtn.onclick = () => runBatchEcountEntries();
    }

    const stopBtn = panel.querySelector('#c2e-stop-batch');
    if (stopBtn) {
      stopBtn.onclick = () => {
        UIState.batchStopRequested = true;
        setStatus('현재 건 완료 후 중지합니다...', 'warn');
      };
    }

    panel.querySelectorAll('.c2e-card').forEach((card) => {
      card.onclick = (e) => {
        if (e.target.closest('button')) return;
        UIState.selectedId = card.dataset.id;
        renderPanel();
      };
    });

    panel.querySelectorAll('.c2e-act-edit').forEach((btn) => {
      btn.onclick = () => {
        const item = Store.getQueue().find((x) => x.id === btn.dataset.id);
        if (item) openEditModal(item);
      };
    });

    panel.querySelectorAll('.c2e-act-gradeb').forEach((btn) => {
      btn.onclick = async () => {
        const item = Store.getQueue().find((x) => x.id === btn.dataset.id);
        if (!item || !item.memberId) return;
        if (item.hasBizLicenseAttachment === false || !item.imageUrl) {
          setStatus('사업자등록증 첨부가 확인되지 않은 항목은 회원등급을 변경할 수 없습니다.', 'warn');
          return;
        }
        if (!confirm(`${item.companyName || item.memberId} (${item.memberId}) 회원을 "${TARGET_CAFE24_GRADE_LABEL}"으로 변경할까요?`)) return;
        UIState.busy = true;
        setStatus(`회원등급 변경 중 (${item.memberId})...`, 'info');
        try {
          const res = await Cafe24Module.changeMemberGradeToB(item.memberId);
          if (res.status === 'changed' || res.status === 'already_b') {
            Store.updateQueueItem(item.id, { memberGrade: TARGET_CAFE24_GRADE_LABEL, gradeChangedAt: Date.now() });
            setStatus(
              res.status === 'changed'
                ? `✅ B 회원 변경 완료: ${item.memberId} (${res.prevGrade} → ${res.newGrade})`
                : `이미 B 회원입니다: ${item.memberId}`,
              'ok'
            );
          } else {
            setStatus(`등급 변경 보류: ${item.memberId} (${res.message || res.prevGrade})`, 'warn');
          }
        } catch (err) {
          setStatus(`등급 변경 실패: ${err.message}`, 'err');
        } finally {
          UIState.busy = false;
          renderPanel();
        }
      };
    });

    panel.querySelectorAll('.c2e-act-fill').forEach((btn) => {
      btn.onclick = () => {
        const item = Store.getQueue().find((x) => x.id === btn.dataset.id);
        if (item) {
          UIState.selectedId = item.id;
          runSingleEcountEntry(item);
        }
      };
    });

    panel.querySelectorAll('.c2e-act-restore').forEach((btn) => {
      btn.onclick = () => {
        Store.updateQueueItem(btn.dataset.id, { status: 'pending', errorMsg: '', skipReason: '' });
        UIState.activeTab = 'pending';
        UIState.selectedId = btn.dataset.id;
        renderPanel();
      };
    });

    panel.querySelectorAll('.c2e-act-del').forEach((btn) => {
      btn.onclick = () => {
        Store.removeQueueItem(btn.dataset.id);
        if (UIState.selectedId === btn.dataset.id) UIState.selectedId = null;
        renderPanel();
      };
    });
  }

  async function ensureVendorFormOpen() {
    if (EcountModule.findVendorFormContext()) return true;
    const newBtn = EcountModule.findNewButton();
    if (!newBtn) return false;
    newBtn.click();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await sleep(250);
      if (EcountModule.findVendorFormContext()) {
        await sleep(350);
        return true;
      }
    }
    return false;
  }

  async function runSingleEcountEntry(item) {
    const settings = Store.getSettings();
    UIState.busy = true;
    setStatus(`이카운트 입력 중: ${item.companyName || item.bizNo}...`, 'info');
    try {
      const opened = await ensureVendorFormOpen();
      if (!opened) {
        throw new Error('거래처등록 창을 열 수 없습니다. 이카운트 거래처리스트 또는 거래처등록 화면에서 실행해 주세요.');
      }

      const res = await EcountModule.fillVendorForm(item, settings);

      if (!res.allRequiredOk) {
        const msg = `필수 항목 미확인: ${res.missingRequired.join(', ')} (자동저장 보류)`;
        Store.updateQueueItem(item.id, { status: 'error', errorMsg: msg });
        setStatus(msg, 'warn');
        return { ok: false, pauseBatch: true };
      }

      if (settings.autoSave) {
        setStatus(`검증 완료! 저장(F8) 클릭 중: ${item.companyName}...`, 'info');
        const saveRes = await EcountModule.clickSaveAndWait(res.ctx);
        if (saveRes.saved) {
          Store.markDone(item);
          Store.updateQueueItem(item.id, { status: 'done', errorMsg: '', registeredAt: Date.now() });
          setStatus(`✅ 등록 완료: ${item.companyName} (${normalizeBizNo(item.bizNo)})`, 'ok');
          return { ok: true };
        }
        if (saveRes.status === 'duplicate') {
          Store.markDone(item);
          Store.updateQueueItem(item.id, { status: 'done', errorMsg: saveRes.message, registeredAt: Date.now() });
          setStatus(`⚠ ${saveRes.message}`, 'warn');
          return { ok: true };
        }
        Store.updateQueueItem(item.id, { status: 'error', errorMsg: saveRes.message });
        setStatus(`⚠ ${saveRes.message}`, 'err');
        return { ok: false, pauseBatch: true };
      } else {
        setStatus(`✅ 폼 입력 완료: ${item.companyName} — 확인 후 저장(F8)을 눌러주세요.`, 'ok');
        return { ok: true, manualSave: true };
      }
    } catch (err) {
      Store.updateQueueItem(item.id, { status: 'error', errorMsg: err.message });
      setStatus(`입력 실패: ${err.message}`, 'err');
      return { ok: false, pauseBatch: true };
    } finally {
      UIState.busy = false;
      renderPanel();
    }
  }

  async function runBatchEcountEntries() {
    const settings = Store.getSettings();
    if (!settings.autoSave) {
      setStatus('연속 자동등록을 하려면 "저장(F8) 자동 클릭"을 켜주세요.', 'warn');
      return;
    }

    UIState.batchRunning = true;
    UIState.batchStopRequested = false;
    renderPanel();

    let successCount = 0;
    try {
      while (!UIState.batchStopRequested) {
        const nextItem = Store.getQueue().find((x) => x.status === 'pending');
        if (!nextItem) break;
        UIState.selectedId = nextItem.id;
        renderPanel();

        const res = await runSingleEcountEntry(nextItem);
        if (res.ok) {
          successCount += 1;
        } else if (res.pauseBatch) {
          break;
        }
        await sleep(750);
      }
      if (UIState.batchStopRequested) {
        setStatus(`연속 등록 중지됨 (완료: ${successCount}건)`, 'warn');
      } else if (successCount > 0) {
        setStatus(`🎉 연속 자동등록 종료 (총 ${successCount}건 처리)`, 'ok');
      }
    } finally {
      UIState.batchRunning = false;
      UIState.batchStopRequested = false;
      renderPanel();
    }
  }

  function openEditModal(item) {
    document.getElementById('c2e-modal-backdrop')?.remove();

    let viewDeg = 0;
    let zoom = 1;

    const backdrop = document.createElement('div');
    backdrop.id = 'c2e-modal-backdrop';

    const hasPreviewImg = Boolean(item.imagePreviewDataUrl);
    const isPdf = (item.imageMime || '').includes('pdf') || /\.pdf(\?|$)/i.test(item.imageUrl || '');

    backdrop.innerHTML = `
      <div class="c2e-modal">
        <div class="c2e-modal-hdr">
          <span>사업자등록증(업태·종목) 확인 & 거래처 정보 편집 (#${escapeHtml(item.postNo)})</span>
          <button class="c2e-icon-btn" id="c2e-m-close">✕</button>
        </div>
        <div class="c2e-modal-body">
          <div class="c2e-modal-left">
            <div class="c2e-img-toolbar">
              <button class="c2e-btn c2e-btn-sm" id="c2e-m-rotl">↺ -90°</button>
              <button class="c2e-btn c2e-btn-sm" id="c2e-m-rotr">↻ +90°</button>
              <button class="c2e-btn c2e-btn-sm" id="c2e-m-zin">🔍+</button>
              <button class="c2e-btn c2e-btn-sm" id="c2e-m-zout">🔍-</button>
              <button class="c2e-btn c2e-btn-sm" id="c2e-m-reocr">✨ 업태·종목 재인식</button>
              ${
                item.imageUrl
                  ? `<a class="c2e-btn c2e-btn-sm" href="${escapeHtml(
                      item.imageUrl
                    )}" target="_blank" style="text-decoration:none;margin-left:auto;">원본 열기</a>`
                  : ''
              }
            </div>
            <div class="c2e-img-stage">
              ${
                hasPreviewImg
                  ? `<img id="c2e-m-img" src="${item.imagePreviewDataUrl}" alt="사업자등록증" />`
                  : isPdf
                  ? '<div style="color:#cbd5e1;text-align:center;padding:24px;">📄 PDF 사업자등록증입니다.<br><br>우측 상단 "원본 열기"로 확인하거나 업태·종목 재인식을 눌러주세요.</div>'
                  : item.imageUrl
                  ? `<img id="c2e-m-img" src="${escapeHtml(item.imageUrl)}" alt="사업자등록증" />`
                  : '<div style="color:#94a3b8;">미리보기 이미지가 없습니다.</div>'
              }
            </div>
          </div>
          <div class="c2e-modal-right">
            ${
              item.ocrNote
                ? `<div class="c2e-status" data-tone="info" style="margin-top:0;margin-bottom:10px;">ℹ OCR 메모: ${escapeHtml(
                    item.ocrNote
                  )}</div>`
                : ''
            }
            <div class="c2e-form-grid">
              <div class="c2e-field">
                <label>거래처코드 (000-00-00000) *</label>
                <input class="c2e-input" id="c2e-f-bizNo" value="${escapeHtml(normalizeBizNo(item.bizNo || ''))}" />
              </div>
              <div class="c2e-field">
                <label>거래처계층그룹 (고정)</label>
                <input class="c2e-input" value="${FIXED_HIERARCHY_GROUP}" disabled style="background:#f1f5f9;" />
              </div>
              <div class="c2e-field">
                <label>상호(이름) *</label>
                <input class="c2e-input" id="c2e-f-company" value="${escapeHtml(item.companyName || '')}" />
              </div>
              <div class="c2e-field">
                <label>대표자명 *</label>
                <input class="c2e-input" id="c2e-f-ceo" value="${escapeHtml(item.ceoName || '')}" />
              </div>
              <div class="c2e-field">
                <label>업태 (사업자등록증 확인) *</label>
                <input class="c2e-input" id="c2e-f-bizType" value="${escapeHtml(item.bizType || '')}" placeholder="예: 도매 및 소매업" />
              </div>
              <div class="c2e-field">
                <label>종목 (사업자등록증 확인) *</label>
                <input class="c2e-input" id="c2e-f-bizItem" value="${escapeHtml(item.bizItem || '')}" placeholder="예: 전자상거래 소매업" />
              </div>
              <div class="c2e-field">
                <label>전화번호 *</label>
                <input class="c2e-input" id="c2e-f-phone" value="${escapeHtml(item.phone || '')}" />
              </div>
              <div class="c2e-field">
                <label>업체담당자</label>
                <input class="c2e-input" id="c2e-f-manager" value="${escapeHtml(item.managerName || '')}" />
              </div>
              <div class="c2e-field">
                <label>Email</label>
                <input class="c2e-input" id="c2e-f-email" value="${escapeHtml(item.email || '')}" />
              </div>
              <div class="c2e-field">
                <label>영업단가그룹 (고정)</label>
                <input class="c2e-input" value="${FIXED_PRICE_GROUP}" disabled style="background:#f1f5f9;" />
              </div>
              <div class="c2e-field c2e-full">
                <label>주소1 *</label>
                <input class="c2e-input" id="c2e-f-addr" value="${escapeHtml(item.address || '')}" />
              </div>
            </div>
            <div id="c2e-m-msg" style="margin-top:8px;"></div>
          </div>
        </div>
        <div class="c2e-modal-ftr">
          <a href="${escapeHtml(item.postUrl || '#')}" target="_blank" style="color:#2563eb;font-size:11.5px;">카페24 원글 열기 ↗</a>
          <div style="display:flex;gap:8px;">
            <button class="c2e-btn" id="c2e-m-cancel">닫기</button>
            <button class="c2e-btn c2e-btn-primary" id="c2e-m-save">수정 저장</button>
            ${
              UIState.pageType === 'ecount'
                ? '<button class="c2e-btn c2e-btn-success" id="c2e-m-save-fill">저장 후 이카운트 입력</button>'
                : ''
            }
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const imgEl = backdrop.querySelector('#c2e-m-img');
    const applyTransform = () => {
      if (imgEl) {
        imgEl.style.transform = `rotate(${viewDeg}deg) scale(${zoom})`;
      }
    };

    backdrop.querySelector('#c2e-m-rotl').onclick = () => {
      viewDeg = (viewDeg - 90 + 360) % 360;
      applyTransform();
    };
    backdrop.querySelector('#c2e-m-rotr').onclick = () => {
      viewDeg = (viewDeg + 90) % 360;
      applyTransform();
    };
    backdrop.querySelector('#c2e-m-zin').onclick = () => {
      zoom = Math.min(3, +(zoom + 0.25).toFixed(2));
      applyTransform();
    };
    backdrop.querySelector('#c2e-m-zout').onclick = () => {
      zoom = Math.max(0.5, +(zoom - 0.25).toFixed(2));
      applyTransform();
    };

    const closeModal = () => backdrop.remove();
    backdrop.querySelector('#c2e-m-close').onclick = closeModal;
    backdrop.querySelector('#c2e-m-cancel').onclick = closeModal;
    backdrop.onclick = (e) => {
      if (e.target === backdrop) closeModal();
    };

    const collectEdits = () => ({
      bizNo: normalizeBizNo(backdrop.querySelector('#c2e-f-bizNo').value),
      hierarchyGroup: FIXED_HIERARCHY_GROUP,
      companyName: stripAllSpaces(backdrop.querySelector('#c2e-f-company').value),
      ceoName: stripAllSpaces(backdrop.querySelector('#c2e-f-ceo').value),
      bizType: backdrop.querySelector('#c2e-f-bizType').value.trim(),
      bizItem: backdrop.querySelector('#c2e-f-bizItem').value.trim(),
      phone: normalizePhone(backdrop.querySelector('#c2e-f-phone').value),
      managerName: stripAllSpaces(backdrop.querySelector('#c2e-f-manager').value),
      email: backdrop.querySelector('#c2e-f-email').value.trim(),
      priceGroup: FIXED_PRICE_GROUP,
      address: backdrop.querySelector('#c2e-f-addr').value.trim(),
      errorMsg: '',
      status: item.status === 'error' ? 'pending' : item.status,
    });

    backdrop.querySelector('#c2e-m-save').onclick = () => {
      Store.updateQueueItem(item.id, collectEdits());
      closeModal();
      renderPanel();
    };

    const saveFillBtn = backdrop.querySelector('#c2e-m-save-fill');
    if (saveFillBtn) {
      saveFillBtn.onclick = () => {
        const patch = collectEdits();
        Store.updateQueueItem(item.id, patch);
        const updated = Object.assign({}, item, patch);
        closeModal();
        renderPanel();
        runSingleEcountEntry(updated);
      };
    }

    backdrop.querySelector('#c2e-m-reocr').onclick = async () => {
      const s = Store.getSettings();
      const msgBox = backdrop.querySelector('#c2e-m-msg');
      if (!s.geminiApiKey) {
        msgBox.innerHTML = '<div class="c2e-status" data-tone="err">먼저 설정(⚙)에서 Gemini API 키를 입력해 주세요.</div>';
        return;
      }
      msgBox.innerHTML = '<div class="c2e-status">Gemini로 사업자등록증 업태·종목 분석 중...</div>';
      try {
        let base64 = '';
        let mimeType = item.imageMime || 'image/jpeg';
        if (item.imagePreviewDataUrl && item.imagePreviewDataUrl.includes(',')) {
          base64 = item.imagePreviewDataUrl.split(',')[1];
          mimeType = 'image/jpeg';
        } else if (item.imageUrl) {
          const m = await fetchMediaAsDataUrl(item.imageUrl);
          base64 = m.base64;
          mimeType = m.mimeType;
        } else {
          throw new Error('분석할 이미지 URL이 없습니다.');
        }

        const ocr = await GeminiModule.analyzeBizLicense({
          base64,
          mimeType,
          apiKey: s.geminiApiKey,
          model: s.geminiModel,
        });

        if (ocr.biz_type) backdrop.querySelector('#c2e-f-bizType').value = ocr.biz_type;
        if (ocr.biz_item) backdrop.querySelector('#c2e-f-bizItem').value = ocr.biz_item;
        msgBox.innerHTML = `<div class="c2e-status" data-tone="ok">✅ 업태·종목 추출 완료 (업태: ${escapeHtml(
          ocr.biz_type || '-'
        )} / 종목: ${escapeHtml(ocr.biz_item || '-')})</div>`;
      } catch (err) {
        msgBox.innerHTML = `<div class="c2e-status" data-tone="err">분석 실패: ${escapeHtml(err.message)}</div>`;
      }
    };
  }

  // ============================================================================
  // 7. Bootstrap
  // ============================================================================
  function initUI() {
    if (UIState.pageType === 'other' || UIState.pageType === 'cafe24_other') return;
    if (!document.body) {
      setTimeout(initUI, 150);
      return;
    }

    injectStyles();
    renderPanel();

    if (typeof GM_addValueChangeListener === 'function') {
      GM_addValueChangeListener(STORAGE_KEYS.QUEUE, () => renderPanel());
      GM_addValueChangeListener(STORAGE_KEYS.SETTINGS, () => renderPanel());
    }

    if (UIState.pageType === 'ecount') {
      let lastFormState = false;
      let lastNewState = false;
      setInterval(() => {
        if (UIState.busy || UIState.showSettings) return;
        const nowFound = Boolean(EcountModule.findVendorFormContext());
        const nowNew = Boolean(EcountModule.findNewButton());
        if (nowFound !== lastFormState || nowNew !== lastNewState) {
          lastFormState = nowFound;
          lastNewState = nowNew;
          renderPanel();
        }
      }, 1500);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initUI);
  } else {
    initUI();
  }
})();
