// ==UserScript==
// @name         이가라인 카페24 주문번호로 이카운트 거래처 연결
// @namespace    egaline.cafe24.ecount
// @version      2.1.1
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/order-customer.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/order-customer.user.js
// @description  [안정화 v2.1] 카페24 사업자(띄어쓰기 보존 상호+사업자번호 우선→거래처코드 하이픈/무하이픈) + 담당자/지점/4글자+ 수령인 + 추가문자1 + 대표자명 유일 1건.
// @match        https://art3426.cafe24.com/admin/php/shop1/s_new/*list*.php*
// @match        https://art3426.cafe24.com/admin/php/shop1/s_new/order_detail.php*
// @match        https://art3426.cafe24.com/admin/php/shop1/s_new/order_print.php*
// @match        https://*.ecount.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @run-at       document-end
// @noframes
// ==/UserScript==

(() => {
    'use strict';
    if (window.top !== window.self || document.getElementById('egaline-customer-bridge')) return;
    class SkipOrderError extends Error {}
    class StopBatchError extends Error {}

    const VERSION = '2.1.1';
    const WORKER_VERSION = '2.1.1';
    const STEP_TIMEOUT = 6000;
    const LOOKUP_TIMEOUT = 12000;
    const P = 'egaline:customer-bridge:v1:';
    const MALL = 'art3426:shop1';
    const ORDER = /^\d{8}-\d{7}$/;

    const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim();
    const compact = v => clean(v).replace(/\s/g, '');
    const coreName = v => compact(v)
        .replace(/\(주\)|㈜|주식회사|\(유\)|유한책임회사|유한회사|\(합\)|합자회사|\(사\)|사단법인|\(재\)|재단법인/g, '');

    const searchCompanyTerm = v => clean(
        clean(v).replace(/\(주\)|㈜|주식회사|\(유\)|유한책임회사|유한회사|\(합\)|합자회사|\(사\)|사단법인|\(재\)|재단법인/g, '')
    ) || clean(v);

    const stripLeadingTag = v => clean(v)
        .replace(/^(?:\([^)]{1,12}\)|\[[^\]]{1,12}\]|도매\s*[-_/]?\s*)+/, '')
        .trim();

    const stripNonBranchTrailingParen = v => {
        const s = clean(v);
        const m = s.match(/^(.*?)\s*[\(\[]([^)\]]{1,16})[\)\]]?\s*$/);
        if (!m) return s;
        const inner = compact(m[2]);
        if (/(?:점|지점|호점|직영점|본점|직영|센터)$/.test(inner)) return s;
        return clean(m[1]) || s;
    };

    const normBranchKey = v => coreName(stripLeadingTag(v)).replace(/[\(\)\[\]]/g, '');

    const hasBranchSuffix = v => /(?:점|지점|호점|직영점|본점)[\)\]]?\s*$/.test(clean(v));

    const extractBranchToken = v => {
        const m = clean(v).match(/[\(\[\s]([가-힣A-Za-z0-9]{1,10}(?:점|지점|호점|직영점|본점))[\)\]]?\s*$/);
        return m ? m[1] : '';
    };

    const configKey = P + 'internalRules.v1';
    const validEntry = v => typeof v === 'string' && v.trim().length > 0 && v.length < 4096;
    const readyRules = r => r && r.schema === 'order-rules-1' && Array.isArray(r.staff) &&
        r.staff.length > 0 && r.staff.every(x => Array.isArray(x) && x.length === 2 && x.every(validEntry)) &&
        validEntry(r.proxy) && validEntry(r.prefix) && Array.isArray(r.excluded) && r.excluded.length &&
        r.excluded.every(x => typeof x === 'string' && /^\d{10}$/.test(x)) && validEntry(r.defaultCode);
    const rules = GM_getValue(configKey, null);
    function loadTeamRules() {
        const input = document.createElement('input');
        input.type = 'file'; input.accept = '.json';
        input.onchange = async () => {
            const f = input.files[0]; if (!f) return;
            try {
                if (f.size > 100000) throw Error();
                const r = JSON.parse((await f.text()).replace(/^\uFEFF/, ''));
                if (!readyRules(r)) throw Error();
                GM_setValue(configKey, r);
                if (!readyRules(GM_getValue(configKey, null))) throw Error();
                alert('사내 설정 저장 완료. 진행 중인 업무를 마친 뒤 카페24와 이카운트 탭을 새로고침하세요.');
            } catch { alert('설정 파일을 확인하세요. 관리자가 제공한 거래처 연결용 JSON이 필요합니다.'); }
        };
        input.click();
    }
    GM_registerMenuCommand('거래처 연결 · 사내 설정 불러오기',loadTeamRules);
    if (!readyRules(rules)) {
        const b=document.createElement('button');
        b.type='button';b.textContent='거래처 연결 · 사내 설정 필요';
        b.style.cssText='position:fixed;bottom:12px;left:12px;z-index:2147483645;background:#163855;color:white;border:0;padding:9px 15px;border-radius:6px;cursor:pointer;font:13px Malgun Gothic,sans-serif';
        b.addEventListener('click',e=>{if(e.isTrusted)loadTeamRules();});
        document.body.append(b);
        return;
    }
    const STAFF_LIST = rules.staff;

    const STAFF_CODE_MAP = new Map(STAFF_LIST.map(([code, name]) => [code, name]));
    const STAFF_NAME_SET = new Set(STAFF_LIST.map(([, name]) => compact(name)));

    function isStaffVendor(code, name) {
        const c = clean(code), n = compact(name);
        if (!c && !n) return false;
        if (STAFF_CODE_MAP.has(c)) return true;
        if (n && STAFF_NAME_SET.has(n) && !/^\d{3}-?\d{2}-?\d{5}$/.test(c)) return true;
        return false;
    }

    const DEFAULT_PROXY_LIST = rules.proxy;

    function isDummyBizNo(num) {
        const d = String(num ?? '').replace(/\D/g, '');
        if (d.length !== 10) return true;
        if (/^(\d)\1{9}$/.test(d)) return true; // 0000000000, 1111111111 ...
        if (rules.excluded.includes(d)) return true;
        return false;
    }

    function isValidBizChecksum(num) {
        const d = String(num ?? '').replace(/\D/g, '');
        if (d.length !== 10 || isDummyBizNo(d)) return false;
        const w = [1, 3, 7, 1, 3, 7, 1, 3, 5];
        let sum = 0;
        for (let i = 0; i < 9; i++) sum += Number(d[i]) * w[i];
        sum += Math.floor((Number(d[8]) * 5) / 10);
        return ((10 - (sum % 10)) % 10) === Number(d[9]);
    }

    function isProxyRecord(rec) {
        if (!rec) return false;
        if (isDummyBizNo(rec.number) && !rec.companyOnly) return true;
        const compRaw = compact(rec.company || '');
        const buyerRaw = compact(rec.buyerName || '');
        const midRaw = compact(rec.memberId || '').toLowerCase();

        if (compRaw.startsWith('영업관리') || compRaw.startsWith('이가라인') || midRaw.startsWith(rules.prefix)) return true;

        if (compRaw && STAFF_NAME_SET.has(compRaw)) return true;

        if (buyerRaw && STAFF_NAME_SET.has(buyerRaw)) {
            if (rec.companyOnly || !isValidBizChecksum(rec.number) || compRaw.includes(buyerRaw) || compRaw.includes('이가라인')) {
                return true;
            }
        }
        const tokens = String(get('proxyKeywords', DEFAULT_PROXY_LIST) || '')
            .split(/[,\n]+/)
            .map(s => compact(s).toLowerCase())
            .filter(Boolean);
        const comp = compRaw.toLowerCase();
        const mid = midRaw;
        const numDigits = String(rec.number || '').replace(/\D/g, '');
        for (const t of tokens) {
            const tDigits = t.replace(/\D/g, '');
            if (tDigits.length === 10 && numDigits === tDigits) return true;
            if (mid && mid === t) return true;
            if (comp && (comp === t || (t.length >= 3 && comp.includes(t)))) return true;
        }
        return false;
    }

    function isStaffNameToken(text) {
        const c = compact(stripLeadingTag(text || ''));
        if (!c) return false;
        return STAFF_NAME_SET.has(c) || c.startsWith('영업관리') || c.startsWith('이가라인');
    }

    function isStaffOrderContext(rec, extraMemo1) {
        if (isProxyRecord(rec)) return { isStaff: true, strictProxy: true, who: rec?.company || rec?.buyerName || '대리주문' };
        const buyer = compact(rec?.buyerName || '');
        if (buyer && STAFF_NAME_SET.has(buyer)) {
            return { isStaff: true, strictProxy: false, who: '담당자:' + buyer };
        }
        const memo = compact(stripLeadingTag(extraMemo1 || ''));
        if (memo && isStaffNameToken(memo)) {
            return { isStaff: true, strictProxy: !rec || memo.startsWith('영업관리') || memo.startsWith('이가라인'), who: '담당자:' + memo };
        }
        return { isStaff: false, strictProxy: false, who: '' };
    }

    const looksLikeKoreanPersonName = v => {
        const c = compact(stripLeadingTag(v));
        return /^[가-힣]{2,3}$/.test(c) &&
            !/(?:유통|상사|마트|문구|완구|마켓|상회|기업|산업|무역|물산|물류|팩|샵|몰|숍|팬시|기프트|스토어|랜드|월드|토이)$/.test(c);
    };

    const visible = e => !!e?.isConnected && !!e.getClientRects().length;
    const cafe = location.hostname === 'art3426.cafe24.com';

    if (!cafe && !/\/view\/erp/i.test(location.pathname) && !location.hash.includes('menuType=')) return;
    const tabId = crypto.randomUUID();
    const tabStartedAt = Date.now();
    const get = (key, fallback = null) => GM_getValue(P + key, fallback);
    const put = (key, value) => GM_setValue(P + key, value);
    const validText = v => typeof v === 'string' && v.length > 0 && v.length <= 200;
    const validRecord = r => r && r.mall === MALL && ORDER.test(r.orderId) && validText(r.company) &&
        /^\d{3}-\d{2}-\d{5}$/.test(r.number) && Number.isFinite(r.updatedAt);
    const freshRecord = r => validRecord(r) && Date.now() >= r.updatedAt && Date.now() - r.updatedAt < 12 * 3600000;
    const validTarget = t => t && validText(t.code) && validText(t.name);

    const sameCode = (a, b) => {
        const left = clean(a), right = clean(b);
        if (/^\d{3}-?\d{2}-?\d{5}$/.test(left) && /^\d{3}-?\d{2}-?\d{5}$/.test(right)) {
            return left.replace(/-/g, '') === right.replace(/-/g, '');
        }
        return left === right;
    };
    const sameName = (a, b) => {
        const ca = compact(a), cb = compact(b);
        if (ca === cb) return true;
        const na = coreName(a), nb = coreName(b);
        return !!na && na === nb;
    };
    const sameTarget = (a, b) => a && b && sameCode(a.code, b.code) && sameName(a.name, b.name);
    const validMapping = m => m && validTarget(m) && validText(m.sourceCompany);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    if (!get('migratedV200', false)) {
        put('mappings', {});
        for (const key of GM_listValues()) {
            if (key.startsWith(P + 'order:')) GM_deleteValue(key);
        }
        put('migratedV200', true);
    }

    if (!get('proxyMergedV202', false)) {
        const curList = String(get('proxyKeywords', DEFAULT_PROXY_LIST) || '')
            .split(/[,\n]+/).map(s => clean(s)).filter(Boolean);
        const curSet = new Set(curList.map(s => compact(s).toLowerCase()));
        for (const item of DEFAULT_PROXY_LIST.split(',').map(s => clean(s))) {
            if (!curSet.has(compact(item).toLowerCase())) curList.push(item);
        }
        put('proxyKeywords', curList.join(', '));
        put('proxyMergedV202', true);
    }

    const maps = () => get('mappings', {}) || {};
    const journal = () => get('journal', []);
    const appendLog = row => put('journal', [...journal(), row].slice(-500));

    function readBatch(id) {
        const base = get('batch:' + id);
        if (!base) return null;
        return {
            ...base,
            ...get('batch-state:' + id, {}),
            entries: base.entries.map(e => get('batch-entry:' + id + ':' + e.key, e))
        };
    }

    let busy = false, active = null, record = null, lastContext = '', lastAttempt = '', batch = null;
    const failedOrders = new Map();
    const NEGATIVE_TTL = 10 * 60000;

    const panel = document.createElement('aside');
    panel.id = 'egaline-customer-bridge';
    panel.innerHTML =
        '<div class="bridge-header">' +
            '<strong>주문번호 → 거래처 연결 <small style="font-weight:normal;color:#2356b8">v' + VERSION + '</small></strong>' +
            '<button type="button" class="bridge-min-btn" title="최소화/펼치기">—</button>' +
        '</div>' +
        '<div class="bridge-body">' +
            '<div class="bridge-top-slot"></div>' +
            (cafe
                ? '<div class="bridge-message"></div><div class="bridge-actions"></div>'
                : '<details class="bridge-single-box"><summary>개별 주문 연결 · 옵션</summary><div class="bridge-message"></div><div class="bridge-actions"></div></details>') +
            '<details class="bridge-backup-box"><summary>백업·복원</summary><div class="bridge-backup"></div></details>' +
        '</div>';
    const style = document.createElement('style');
    style.textContent =
        '#egaline-customer-bridge{position:fixed;right:20px;bottom:20px;z-index:2147483000;width:305px;padding:12px 14px;background:#fff;color:#182536;border:2px solid #2356b8;border-radius:10px;box-shadow:0 4px 20px #0003;font:13px/1.6 "Malgun Gothic",sans-serif;text-align:left}' +
        '#egaline-customer-bridge.minimized{width:auto;padding:8px 12px}' +
        '#egaline-customer-bridge.minimized .bridge-body{display:none}' +
        '#egaline-customer-bridge .bridge-header{display:flex;align-items:center;justify-content:space-between;gap:10px}' +
        '#egaline-customer-bridge strong{font-size:14.5px;white-space:nowrap}' +
        '#egaline-customer-bridge .bridge-min-btn{margin:0;padding:1px 7px;min-width:24px;height:24px;line-height:20px;font-weight:700;background:#edf3ff;border:1px solid #96acd2;border-radius:5px;color:#162e55;cursor:pointer}' +
        '#egaline-customer-bridge .bridge-min-btn:hover{background:#dce8ff}' +
        '#egaline-customer-bridge .bridge-message{white-space:pre-line;overflow-wrap:anywhere;margin:8px 0}' +
        '#egaline-customer-bridge button{font:inherit;padding:5px 8px;margin:3px 4px 3px 0;background:#edf3ff;border:1px solid #96acd2;border-radius:4px;color:#162e55;cursor:pointer}' +
        '#egaline-customer-bridge button:disabled{opacity:.5;cursor:default}' +
        '#egaline-customer-bridge summary{cursor:pointer;margin-top:8px;font-weight:700}' +
        '#egaline-customer-bridge .bridge-top-slot summary{margin-top:6px}' +
        '#egaline-customer-bridge label{display:block;margin-top:6px}' +
        '@media print{#egaline-customer-bridge{display:none!important}}';

    function mountPanel() {
        if (!style.isConnected && document.head) document.head.append(style);
        if (!panel.isConnected && document.body) document.body.append(panel);
    }
    mountPanel();

    const minBtn = panel.querySelector('.bridge-min-btn');
    function applyMinimized(min) {
        panel.classList.toggle('minimized', !!min);
        minBtn.textContent = min ? '+' : '—';
        minBtn.title = min ? '펼치기' : '최소화';
    }
    applyMinimized(get('minimized', false));
    minBtn.addEventListener('click', () => {
        const next = !panel.classList.contains('minimized');
        put('minimized', next);
        applyMinimized(next);
    });

    const message = panel.querySelector('.bridge-message');
    function status(text) { if (message.textContent !== text) message.textContent = text; }
    function button(label, fn, container = '.bridge-actions') {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = label;
        b.addEventListener('click', () => Promise.resolve().then(fn).catch(e => status(e.message)));
        panel.querySelector(container).append(b); return b;
    }
    function download(name, data) {
        const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
        const a = document.createElement('a'); a.href = url; a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
    function backup() {
        const orders = GM_listValues().filter(k => k.startsWith(P + 'order:')).map(k => GM_getValue(k)).filter(validRecord);
        download('이가라인-거래처연결-데이터백업-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json', {
            format: 'egaline-customer-bridge', version: 1, mall: MALL,
            exportedAt: new Date().toISOString(), mappings: maps(), journal: journal(), orders,
            autoSelect: get('autoSelect', false),
            batches: GM_listValues().filter(k => k.startsWith(P + 'batch:')).map(k => readBatch(k.slice((P + 'batch:').length)))
        });
    }
    function validBatch(b) {
        return b && b.format === 'egaline-business-batch' && b.version === 1 && b.mall === MALL &&
            typeof b.id === 'string' && /^\d{4}-\d{2}-\d{2}T[\dTZ-]+$/.test(b.id) &&
            ['checked', 'page', 'all'].includes(b.scope) && Number.isFinite(b.startedAt) &&
            ['running', 'complete', 'stopped'].includes(b.state) && Array.isArray(b.entries) && b.entries.length <= 100000 &&
            b.entries.every(e => e && typeof e.key === 'string' && /^\d{8}-\d+$/.test(e.key) &&
                ['waiting', 'selecting', 'save-pending', 'saved', 'skipped', 'review'].includes(e.state) &&
                (e.orderId === undefined || ORDER.test(e.orderId)) &&
                (e.before === undefined || validTarget(e.before)) && (e.after === undefined || validTarget(e.after)));
    }
    function validateBackup(data) {
        if (!data || data.format !== 'egaline-customer-bridge' || data.version !== 1 || data.mall !== MALL ||
            !data.mappings || typeof data.mappings !== 'object' || Array.isArray(data.mappings) ||
            !Array.isArray(data.orders) || data.orders.length > 10000 ||
            !Array.isArray(data.journal) || data.journal.length > 500 || typeof data.autoSelect !== 'boolean') {
            throw new Error('이 쇼핑몰의 거래처 연결 백업 파일이 아닙니다.');
        }
        for (const [number, m] of Object.entries(data.mappings)) {
            if (!/^\d{3}-\d{2}-\d{5}$/.test(number) || !validMapping(m)) throw new Error('거래처 연결 정보 형식이 올바르지 않습니다.');
        }
        if (!data.orders.every(validRecord) || !data.journal.every(j => j && ORDER.test(j.orderId) &&
            validTarget(j.before) && validTarget(j.after) && Number.isFinite(j.at))) throw new Error('백업 내용 검증에 실패했습니다.');
        if (data.batches !== undefined && (!Array.isArray(data.batches) || data.batches.length > 1000 ||
            !data.batches.every(validBatch))) throw new Error('일괄 변경 기록 형식이 올바르지 않습니다.');
        return data;
    }
    function restore() {
        if (busy) throw new Error('현재 조회/선택이 끝난 뒤 복원하세요.');
        const input = document.createElement('input'); input.type = 'file'; input.accept = '.json,application/json';
        input.addEventListener('change', async () => {
            try {
                const file = input.files[0]; if (!file) return;
                if (file.size > 10 * 1024 * 1024) throw new Error('백업 파일이 너무 큽니다.');
                const data = validateBackup(JSON.parse(await file.text()));

                const safeMappings = {};
                for (const [num, m] of Object.entries(data.mappings || {})) {
                    if (!isDummyBizNo(num) && validMapping(m) && sameCode(m.code, num)) safeMappings[num] = m;
                }
                put('mappings', Object.assign({}, maps(), safeMappings));
                put('journal', [...journal(), ...data.journal].filter((j, i, all) =>
                    all.findIndex(x => x.at === j.at && x.orderId === j.orderId) === i).slice(-500));
                for (const r of data.orders) {
                    const old = get('order:' + r.orderId);
                    if (!validRecord(old) || r.updatedAt > old.updatedAt) put('order:' + r.orderId, r);
                }
                for (const b of data.batches || []) if (!get('batch:' + b.id)) put('batch:' + b.id, b);
                const latest = (data.batches || []).toSorted((a, b) => b.startedAt - a.startedAt)[0];
                if (latest) put('lastBatchId', latest.id);
                put('autoSelect', false);
                status('데이터 복원 완료. 자동 선택은 꺼 두었습니다.');
            } catch (e) { status('복원 실패: ' + e.message); }
        });
        input.click();
    }
    button('데이터 백업', backup, '.bridge-backup');
    button('데이터 복원', restore, '.bridge-backup');
    GM_registerMenuCommand('거래처 연결 데이터 백업', backup);
    GM_registerMenuCommand('거래처 연결 데이터 복원', restore);

    setTimeout(() => {
        const now = Date.now();
        for (const key of GM_listValues()) {
            if (!key.startsWith(P)) continue;
            const short = key.slice(P.length);
            if (!short.startsWith('order:') && !short.startsWith('worker:')) continue;
            const value = GM_getValue(key);
            if ((short.startsWith('order:') && (!validRecord(value) || now - value.updatedAt > 7 * 86400000)) ||
                (short.startsWith('worker:') && now - (value?.at || 0) > 60000)) GM_deleteValue(key);
        }
    }, 1500);

    function collect(doc, onlyId = null) {
        const records = new Map();
        const headers = Array.from(doc.querySelectorAll('th')).filter(e => compact(e.textContent) === '사업자회원정보')
            .map(e => ({
                business: e.cellIndex,
                order: Array.from(e.parentElement.cells).findIndex(c => compact(c.textContent) === '주문번호')
            })).filter(h => h.order >= 0);
        for (const link of doc.querySelectorAll('[id^="eOrderDetailPopup"]')) {
            const orderId = compact(link.textContent);
            if (!ORDER.test(orderId) || (onlyId && orderId !== onlyId)) continue;
            const row = link.closest('tr'), cell = link.closest('td');
            const header = headers.find(h => h.order === cell?.cellIndex);
            const value = header && row?.cells[header.business];
            const match = clean(value?.textContent).match(/^(.*?)\s*(\d{3})-?(\d{2})-?(\d{5})$/);
            if (!match || !clean(match[1])) continue;
            const mid = clean(row?.querySelector('[id="sMemberId"]')?.textContent);
            const buyerName = clean(row?.querySelector('a[id^="eOrderNamePopup"]')?.textContent);
            const r = {
                mall: MALL,
                orderId,
                memberId: /^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,99}$/.test(mid) ? mid : '',
                buyerName,
                company: clean(match[1]),
                number: match[2] + '-' + match[3] + '-' + match[4],
                updatedAt: Date.now()
            };
            const prev = records.get(orderId);
            if (prev && (prev.company !== r.company || prev.number !== r.number)) {
                throw new Error('동일 주문번호에 서로 다른 사업자 정보가 있습니다.');
            }
            records.set(orderId, r);
        }
        return records;
    }

    function memberForOrder(doc, orderId) {
        const ids = new Set();
        for (const link of doc.querySelectorAll('[id^="eOrderDetailPopup"]')) {
            if (compact(link.textContent) !== orderId) continue;
            const id = clean(link.closest('tr')?.querySelector('[id="sMemberId"]')?.textContent);
            if (/^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,99}$/.test(id)) ids.add(id);
        }
        if (ids.size !== 1) throw new Error('이 주문에 연결된 회원 ID를 하나로 확인하지 못했습니다.');
        return [...ids][0];
    }

    function memberFromOrderDetailDoc(doc) {
        if (!doc) return '';
        const ths = [...doc.querySelectorAll('th')].filter(th => {
            const t = compact(th.textContent);
            return t.includes('주문자명') || t === '주문자id' || t === '아이디';
        });
        for (const th of ths) {
            const td = th.nextElementSibling;
            if (!td || td.tagName !== 'TD') continue;

            const notranslates = [...td.querySelectorAll('.notranslate')];
            for (let i = notranslates.length - 1; i >= 0; i--) {
                const matches = [...clean(notranslates[i].textContent).matchAll(/\(\s*([A-Za-z0-9][A-Za-z0-9_.@+-]{0,99})\s*\)/g)];
                for (let j = matches.length - 1; j >= 0; j--) {
                    if (!/^(비회원|guest)$/i.test(matches[j][1])) return matches[j][1];
                }
            }
            for (const el of td.querySelectorAll('a, button, input[type="button"]')) {
                const sig = (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '');
                const mParam = sig.match(/(?:user_id|member_id)\s*=\s*([A-Za-z0-9][A-Za-z0-9_.@+-]{0,99})/i);
                if (mParam) return mParam[1];
            }

            const beforeBtn = clean(td.textContent).split('회원상세정보')[0];
            const allParens = [...beforeBtn.matchAll(/\(\s*([A-Za-z0-9][A-Za-z0-9_.@+-]{0,99})\s*\)/g)];
            for (let j = allParens.length - 1; j >= 0; j--) {
                if (!/^(비회원|guest)$/i.test(allParens[j][1])) return allParens[j][1];
            }
        }
        for (const el of doc.querySelectorAll('a, button')) {
            const sig = (el.getAttribute('href') || '') + ' ' + (el.getAttribute('onclick') || '');
            const m = sig.match(/member_admin_d_f\.php[^'"]*?[?&]user_id=([A-Za-z0-9][A-Za-z0-9_.@+-]{0,99})/i);
            if (m) return m[1];
        }
        const directId = clean(doc.querySelector('#sMemberId, [name="member_id"]')?.textContent || doc.querySelector('[name="member_id"]')?.value);
        if (/^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,99}$/.test(directId)) return directId;
        return '';
    }

    function businessFromMember(doc, memberId, orderId) {
        const companies = [...doc.querySelectorAll('th')].filter(th => compact(th.textContent) === '상호명');
        const fullResults = [];
        const nameOnlyResults = [];
        for (const companyLabel of companies) {
            const table = companyLabel.closest('table');
            if (!table) continue;
            const field = label => [...table.querySelectorAll('th')].filter(th => compact(th.textContent) === label)
                .map(th => th.nextElementSibling?.tagName === 'TD' ? clean(th.nextElementSibling.textContent) : '');
            const ids = field('아이디'), numbers = field('사업자번호'), names = field('이름');
            if (ids.length !== 1 || ids[0].toLowerCase() !== String(memberId).toLowerCase()) continue;
            const company = companyLabel.nextElementSibling?.tagName === 'TD' ? clean(companyLabel.nextElementSibling.textContent) : '';
            if (!company) continue;
            const buyerName = clean(names[0] || '');
            const raw = (numbers[0] || '').replace(/\D/g, '');
            if (/^\d{10}$/.test(raw)) {
                fullResults.push({
                    mall: MALL, orderId, memberId, buyerName, company,
                    number: raw.slice(0, 3) + '-' + raw.slice(3, 5) + '-' + raw.slice(5),
                    updatedAt: Date.now(), source: 'member-profile'
                });
            } else {
                nameOnlyResults.push({
                    mall: MALL, orderId, memberId, buyerName, company,
                    number: '000-00-00000', companyOnly: true,
                    updatedAt: Date.now(), source: 'member-profile-name'
                });
            }
        }
        if (fullResults.length === 1 && validRecord(fullResults[0])) return fullResults[0];
        if (nameOnlyResults.length === 1 && validRecord(nameOnlyResults[0])) return nameOnlyResults[0];
        throw new Error('해당 회원의 사업자 상호·번호를 확인하지 못했습니다.');
    }

    if (cafe) {
        status('카페24 연결 준비 완료 (v' + VERSION + ')\n이 창을 열어두고 이카운트에서 주문을 여세요.');
        const heartbeat = () => put('worker:' + tabId, { at: Date.now(), startedAt: tabStartedAt, tabId, version: WORKER_VERSION });
        heartbeat(); setInterval(heartbeat, 4000);
        const dropWorker = () => GM_deleteValue(P + 'worker:' + tabId);
        window.addEventListener('pagehide', dropWorker);
        window.addEventListener('beforeunload', dropWorker);

        let queue = Promise.resolve(), handling = '';
        let listFormPromise = null;
        const profilePromises = new Map();
        const failedMembers = new Map();

        async function parseResponse(response) {
            if (!response.ok || new URL(response.url).origin !== location.origin) {
                throw new Error('카페24 주문 조회 실패. 로그인 상태를 확인하세요.');
            }
            const bytes = await response.arrayBuffer();
            const head = new TextDecoder('ascii').decode(bytes.slice(0, 4096));
            const charset = (response.headers.get('content-type') || '').match(/charset\s*=\s*([^;\s]+)/i)?.[1] ||
                head.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] || 'utf-8';
            return new DOMParser().parseFromString(new TextDecoder(charset).decode(bytes), 'text/html');
        }
        function getListFormDoc() {
            if (!listFormPromise) {
                const url = new URL('/admin/php/shop1/s_new/order_list.php', location.origin);
                const hasLocalForm = document.forms.length && [...document.forms].some(f => f.querySelector('select[name="MSK[]"]'));
                listFormPromise = hasLocalForm
                    ? Promise.resolve(document)
                    : fetch(url, { credentials: 'same-origin', signal: AbortSignal.timeout(4500) }).then(parseResponse);
                listFormPromise.catch(() => { listFormPromise = null; });
            }
            return listFormPromise;
        }
        try {
            let cachedCount = 0;
            for (const r of collect(document).values()) {
                if (!freshRecord(get('order:' + r.orderId))) { put('order:' + r.orderId, r); cachedCount++; }
            }
            if (cachedCount) status('카페24 연결 준비 완료 (v' + VERSION + ' · 화면 주문 ' + cachedCount + '건 캐시)\n이카운트에서 주문을 여세요.');
        } catch { /* ignore */ }
        setTimeout(() => { void getListFormDoc().catch(() => {}); }, 200);

        async function memberFromOrderDetail(orderId) {
            const detailUrl = new URL('/admin/php/shop1/s_new/order_detail.php', location.origin);
            detailUrl.searchParams.set('order_id', orderId);
            const detailDoc = await fetch(detailUrl, { credentials: 'same-origin', signal: AbortSignal.timeout(6000) }).then(parseResponse);
            const id = memberFromOrderDetailDoc(detailDoc);
            if (!id) throw new Error('주문상세정보에서 회원 ID를 찾지 못했습니다.');
            return id;
        }

        async function profileRecord(memberId, orderId) {
            const mMiss = failedMembers.get(memberId);
            if (mMiss && Date.now() - mMiss.at < NEGATIVE_TTL) throw new Error(mMiss.error);
            if (!profilePromises.has(memberId)) {
                const url = new URL('/admin/php/shop1/c/member_admin_d_f.php', location.origin);
                url.searchParams.set('user_id', memberId); url.searchParams.set('mode', '1');
                const promise = fetch(url, { credentials: 'same-origin', signal: AbortSignal.timeout(6000) }).then(parseResponse);
                profilePromises.set(memberId, promise);
                promise.catch(() => profilePromises.delete(memberId));
            }
            try {
                const r = businessFromMember(await profilePromises.get(memberId), memberId, orderId);
                put('order:' + orderId, r); return r;
            } catch (e) {
                if (!/실패|로그인|abort|timeout/i.test(e.message)) failedMembers.set(memberId, { error: e.message, at: Date.now() });
                throw e;
            }
        }

        async function lookup(orderId) {
            const miss = failedOrders.get(orderId);
            if (miss && Date.now() - miss.at < NEGATIVE_TTL) throw new Error(miss.error);
            const cached = get('order:' + orderId);
            if (freshRecord(cached)) return cached;
            const local = collect(document, orderId).get(orderId);
            if (local) { put('order:' + orderId, local); return local; }
            let memberId;
            try { memberId = memberForOrder(document, orderId); } catch { /* next */ }
            if (!memberId && location.pathname.includes('order_detail.php') && location.search.includes(orderId)) {
                memberId = memberFromOrderDetailDoc(document);
            }
            if (memberId) return profileRecord(memberId, orderId);

            try {
                const detailMemberId = await memberFromOrderDetail(orderId);
                if (detailMemberId) return await profileRecord(detailMemberId, orderId);
            } catch { /* fallback to order_list.php POST */ }

            const url = new URL('/admin/php/shop1/s_new/order_list.php', location.origin);
            const doc = await getListFormDoc();
            const form = Array.from(doc.forms).find(f => f.querySelector('select[name="MSK[]"]'));
            if (!form) throw new Error('카페24 전체주문 조회 양식을 찾지 못했습니다.');
            const body = new URLSearchParams(new FormData(form));
            body.delete('queryString'); body.delete('order_id[]');
            body.set('realclick', 'T'); body.set('tabclick', 'F');
            body.set('MSK[]', 'order_id'); body.set('MSV[]', orderId); body.set('date_type', 'order_date');
            const date = orderId.slice(0, 4) + '-' + orderId.slice(4, 6) + '-' + orderId.slice(6, 8);
            body.set('start_date', date); body.set('end_date', date);
            for (const side of ['1', '2']) {
                body.set('year' + side, orderId.slice(0, 4));
                body.set('month' + side, orderId.slice(4, 6));
                body.set('day' + side, orderId.slice(6, 8));
            }
            body.set('rows', '20'); body.set('searchStatusType', 'case');
            body.set('orderStatusPayment', 'all'); body.set('orderStatus[]', 'all');
            for (const key of ['orderSearchShipStatus', 'orderSearchCancelStatus', 'orderSearchExchangeStatus', 'orderSearchRefundStatus']) {
                body.set(key, 'all');
            }
            const result = await fetch(url, { method: 'POST', body, credentials: 'same-origin', signal: AbortSignal.timeout(4500) }).then(parseResponse);
            try {
                let r = collect(result, orderId).get(orderId);
                if (!r) r = await profileRecord(memberForOrder(result, orderId), orderId);
                if (!validRecord(r)) throw new Error('해당 주문의 사업자 상호·번호를 찾지 못했습니다.');
                put('order:' + orderId, r); return r;
            } catch (e) {
                if (!/실패|로그인|abort|timeout/i.test(e.message)) failedOrders.set(orderId, { error: e.message, at: Date.now() });
                throw e;
            }
        }

        let preparing = false;
        button('현재 주문목록 미리 준비', async () => {
            if (preparing) return;
            preparing = true;
            try {
                const ids = [...new Set([...document.querySelectorAll('[id^="eOrderDetailPopup"]')]
                    .map(e => compact(e.textContent)).filter(id => ORDER.test(id)))];
                if (!ids.length) throw new Error('주문목록 화면에서 실행하세요.');
                let index = 0, done = 0, failed = 0;
                await Promise.all(Array.from({ length: Math.min(5, ids.length) }, async () => {
                    while (index < ids.length) {
                        const id = ids[index++];
                        try { await lookup(id); } catch { failed++; }
                        done++;
                        status('미리 준비 ' + done + '/' + ids.length + '건 · 확인 필요 ' + failed + '건');
                    }
                }));
                status('미리 준비 완료 · ' + (done - failed) + '건\n확인 필요 ' + failed + '건');
            } finally { preparing = false; }
        });

        function receive() {
            const req = get('request');
            if (!req || !ORDER.test(req.orderId) || typeof req.nonce !== 'string' ||
                Date.now() - req.at > 60000 || handling === req.nonce || get('response')?.nonce === req.nonce) return;
            heartbeat();
            const workers = GM_listValues().filter(k => k.startsWith(P + 'worker:')).map(k => GM_getValue(k))
                .filter(w => w && Date.now() - w.at < 20000)
                .sort((a, b) => (b.version === WORKER_VERSION ? 1 : 0) - (a.version === WORKER_VERSION ? 1 : 0) ||
                    (b.startedAt || 0) - (a.startedAt || 0) || b.at - a.at || a.tabId.localeCompare(b.tabId));
            if (workers.length > 1 && workers[0]?.tabId !== tabId && Date.now() - req.at < 1500) {
                setTimeout(receive, 1500);
                return;
            }
            handling = req.nonce;
            queue = queue.then(async () => {
                status('조회 중 · ' + req.orderId);
                try {
                    const r = await lookup(req.orderId);
                    put('response', { nonce: req.nonce, orderId: req.orderId, record: r, workerVersion: WORKER_VERSION, at: Date.now() });
                    status('연결 완료 · ' + r.orderId + '\n' + r.company + ' · ' + r.number + (r.memberId ? ' (' + r.memberId + ')' : ''));
                } catch (e) {
                    put('response', { nonce: req.nonce, orderId: req.orderId, error: e.message, workerVersion: WORKER_VERSION, at: Date.now() });
                    status(e.message);
                }
            }).catch(e => status(e.message));
        }
        GM_addValueChangeListener(P + 'request', receive);
        setInterval(receive, 1000); receive();
        return;
    }

    let pendingResponse = null;
    GM_addValueChangeListener(P + 'response', (_name, _oldVal, val) => {
        if (pendingResponse && val?.nonce === pendingResponse.nonce && val.orderId === pendingResponse.orderId) {
            const cb = pendingResponse.resolve;
            pendingResponse = null;
            cb(val);
        }
    });

    function readHeaderField(root, matchAttr, matchLabel) {
        if (!root) return '';
        const isInItemGrid = el => !!el.closest('tbody tr [data-item-key], .wrapper-grid, [id*="grid-"], table[id*="grid"]') ||
            !!el.closest('tr')?.querySelector('[data-item-key*="prod"], [data-cid="prod_cd"]');
        const textInputs = [...root.querySelectorAll('input[type="text"], input:not([type]), textarea')]
            .filter(el => visible(el) && !isInItemGrid(el));

        for (const el of textInputs) {
            const ph = compact(el.getAttribute('placeholder') || '');
            const ti = compact(el.getAttribute('title') || '');
            if (matchAttr(ph, ti) && clean(el.value)) return clean(el.value);
        }
        const labelEls = [...root.querySelectorAll('th, label, dt, span, div, td')].filter(el => {
            if (!visible(el) || el.children.length > 4 || isInItemGrid(el) || el.closest('thead')) return false;
            return matchLabel(compact(el.textContent));
        });
        for (const lbl of labelEls) {
            const cell = lbl.closest('th, td');
            if (cell && cell.nextElementSibling) {
                const paired = [...cell.nextElementSibling.querySelectorAll('input, textarea')].find(
                    e => visible(e) && !isInItemGrid(e) && !['hidden', 'checkbox', 'radio', 'button'].includes((e.type || '').toLowerCase())
                );
                if (paired && clean(paired.value)) return clean(paired.value);
            }
            const lr = lbl.getBoundingClientRect();
            const lMidY = lr.top + lr.height / 2;
            const nearest = textInputs
                .map(el => {
                    const r = el.getBoundingClientRect();
                    return { el, dy: Math.abs(r.top + r.height / 2 - lMidY), dx: r.left - lr.right };
                })
                .filter(c => c.dy <= 26 && c.dx >= -10)
                .sort((a, b) => a.dx - b.dx || a.dy - b.dy)[0];
            if (nearest && clean(nearest.el.value)) return clean(nearest.el.value);
        }
        return '';
    }
    const readRecipient = root => readHeaderField(root, (ph, ti) => ph === '수령인' || ti === '수령인', t => t === '수령인');
    const readExtraMemo1 = root => readHeaderField(root, (ph, ti) => (ph + ' ' + ti).includes('추가문자형식1'), t => t.startsWith('추가문자형식1') && t.length <= 24);

    function context() {
        const inputs = [...document.querySelectorAll('input[data-cid="u_memo3"]')].filter(visible);
        if (inputs.length !== 1 || !ORDER.test(clean(inputs[0].value))) return null;
        const input = inputs[0], root = input.closest('.page-modal');
        if (!root || !root.classList.contains('page-loadComplete') || !root.querySelector('[id="group3slipSave"]')) return null;
        const code = root.querySelector('input[data-cid="cust"][data-index="0"]');
        const name = root.querySelector('input[data-cid="cust"][data-index="1"]');
        if (!visible(code) || !visible(name)) return null;
        return {
            input,
            root,
            code,
            name,
            orderId: clean(input.value),
            recipient: readRecipient(root),
            extraMemo1: readExtraMemo1(root),
            before: { code: clean(code.value), name: clean(name.value) }
        };
    }

    function assertContext(ctx, expected) {
        const now = context();
        if (!now || now.input !== ctx.input || now.orderId !== ctx.orderId || !sameTarget(now.before, expected)) {
            throw new Error('주문이나 거래처가 바뀌어 건너뜁니다.');
        }
        return now;
    }

    function isDefault(t) { return t.code === rules.defaultCode && compact(t.name) === '카페24주식회사'; }

    async function waitFor(fn, timeout = STEP_TIMEOUT, interval = 25) {
        const end = Date.now() + timeout;
        while (Date.now() < end) {
            const result = fn();
            if (result) return result;
            await sleep(interval);
        }
        throw new SkipOrderError('5초 응답 지연으로 건너뜀');
    }

    async function requestRecord(ctx, timeout = STEP_TIMEOUT) {
        const miss = failedOrders.get(ctx.orderId);
        if (miss && Date.now() - miss.at < NEGATIVE_TTL) throw new SkipOrderError(miss.error);
        const cached = get('order:' + ctx.orderId);
        if (freshRecord(cached)) return cached;
        const nonce = crypto.randomUUID();
        const response = await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, val) => {
                if (settled) return;
                settled = true;
                clearInterval(timer);
                if (pendingResponse?.nonce === nonce) pendingResponse = null;
                fn(val);
            };
            pendingResponse = { nonce, orderId: ctx.orderId, resolve: val => finish(resolve, val) };
            const end = Date.now() + timeout;
            const timer = setInterval(() => {
                try {
                    assertContext(ctx, ctx.before);
                    const r = get('response');
                    if (r?.nonce === nonce && r.orderId === ctx.orderId) return finish(resolve, r);
                    if (Date.now() >= end) return finish(reject, new SkipOrderError('카페24 조회 시간 초과'));
                } catch (e) { finish(reject, e); }
            }, 35);
            put('request', { nonce, orderId: ctx.orderId, at: Date.now() });
        });
        assertContext(ctx, ctx.before);
        if (response.error) {
            if (response.workerVersion !== WORKER_VERSION) {
                throw new SkipOrderError('카페24 탭이 구버전입니다. 카페24 탭을 새로고침(F5)하세요! (' + response.error + ')');
            }
            if (!/초과|실패|로그인|abort|timeout/i.test(response.error)) {
                failedOrders.set(ctx.orderId, { error: response.error, at: Date.now() });
            }
            throw new SkipOrderError(response.error);
        }
        if (!validRecord(response.record) || response.record.orderId !== ctx.orderId || !freshRecord(response.record)) {
            throw new SkipOrderError('주문 대조 결과가 올바르지 않습니다.');
        }
        return response.record;
    }

    function popup() {
        const matches = [...document.querySelectorAll('.page-modal')].filter(visible)
            .filter(e => e.classList.contains('page-loadComplete') &&
                e.querySelector('[id="outputClose"]') && e.querySelector('.header')?.textContent.includes('거래처검색'));
        return matches.length === 1 ? matches[0] : null;
    }

    function setInput(input, value) {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.blur();
    }

    async function selectClick(element, isGridAnchor = false) {
        const path = element.getAttribute('data-ecpath');
        const tag = element.tagName.toLowerCase();
        const resolve = () => path ? document.querySelector(tag + '[data-ecpath="' + CSS.escape(path) + '"]') : element;
        element = resolve();
        element?.focus();
        await sleep(0);
        for (const type of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            element = resolve();
            if (!element?.isConnected) return;
            const rect = element.getBoundingClientRect();
            const event = new MouseEvent(type, {
                bubbles: true, cancelable: true,
                detail: 1, button: 0, buttons: type.endsWith('down') ? 1 : 0,
                clientX: rect.x + Math.min(5, rect.width / 2),
                clientY: rect.y + Math.min(5, rect.height / 2)
            });
            Object.defineProperty(event, 'which', { value: 1 });
            element.dispatchEvent(event);
            if (type === 'mouseover') await sleep(isGridAnchor ? 50 : 20);
            if (type === 'mousedown') await sleep(isGridAnchor ? 15 : 10);
        }
    }

    async function closePopup(searchRoot) {
        if (!searchRoot || !visible(searchRoot)) return;
        for (let attempt = 0; attempt < 3; attempt++) {
            if (!visible(searchRoot)) return;
            const closeBtn = searchRoot.querySelector('[id="outputClose"]') ||
                [...searchRoot.querySelectorAll('button, a')].find(b => visible(b) && clean(b.textContent) === '닫기');
            if (!closeBtn) return;
            await selectClick(closeBtn, false);
            try { await waitFor(() => !visible(searchRoot), 1500); return; } catch { /* retry */ }
        }
    }

    function findMatchingRows(rows, target) {
        const validRows = rows.filter(r =>
            r.cells.length >= 2 &&
            clean(r.cells[0]) &&
            clean(r.cells[1]) &&
            (target.allowStaff || !isStaffVendor(r.cells[0], r.cells[1])) &&

            !(target.rejectOtherBranchOf && hasBranchSuffix(r.cells[1]) && normBranchKey(r.cells[1]) !== normBranchKey(target.rejectOtherBranchOf)) &&

            !(target.excludePersonalVendor && looksLikeKoreanPersonName(r.cells[1]) && r.cells.slice(2).some(c => compact(c) === compact(r.cells[1])))
        );

        if (target.byCodeOnly) {
            return validRows.filter(r => sameCode(r.cells[0], target.code));
        }

        if (target.byCeoOnly) {
            const exactCeo = validRows.filter(r => r.cells.some(c => compact(c) === compact(target.name)));
            return exactCeo.length === 1 ? exactCeo : [];
        }

        if (target.byNameOnly) {
            const exactName = validRows.filter(r => compact(r.cells[1]) === compact(target.name));
            if (exactName.length) return exactName;
            const normalizedName = validRows.filter(r => sameName(r.cells[1], target.name));
            if (normalizedName.length) return normalizedName;
            const strippedTarget = stripLeadingTag(target.name);
            const strippedMatches = validRows.filter(r =>
                sameName(stripLeadingTag(r.cells[1]), strippedTarget || target.name)
            );
            if (strippedMatches.length) return strippedMatches;
            const branchTarget = normBranchKey(target.name);
            if (branchTarget.length >= 2) {
                const branchMatches = validRows.filter(r => normBranchKey(r.cells[1]) === branchTarget);
                if (branchMatches.length) return branchMatches;
            }

            if (!hasBranchSuffix(target.name)) {
                const baseTarget = stripNonBranchTrailingParen(strippedTarget || target.name);
                const slashOrNoteMatches = validRows.filter(r => {
                    const rowName = stripLeadingTag(r.cells[1]);
                    const slashParts = rowName.split('/').map(p => clean(p)).filter(Boolean);
                    if (slashParts.some(p => sameName(p, baseTarget))) return true;
                    const noNote = stripNonBranchTrailingParen(rowName);
                    if (noNote !== rowName && sameName(noNote, baseTarget)) return true;
                    return false;
                });
                if (slashOrNoteMatches.length === 1) return slashOrNoteMatches;

                const baseCore = coreName(baseTarget);
                if (validRows.length === 1 && baseCore.length >= 4 && !hasBranchSuffix(validRows[0].cells[1])) {
                    const rowCore = coreName(stripLeadingTag(validRows[0].cells[1]));
                    if (rowCore && (rowCore.startsWith(baseCore) || (rowCore.length >= 4 && baseCore.startsWith(rowCore)))) {
                        return validRows;
                    }
                }
            }
            return [];
        }

        const byCode = validRows.filter(r => sameCode(r.cells[0], target.code));
        if (!byCode.length) return [];
        const exact = byCode.filter(r => compact(r.cells[1]) === compact(target.name));
        if (exact.length) return exact;
        const normalized = byCode.filter(r => sameName(r.cells[1], target.name));
        if (normalized.length) return normalized;

        const targetCore = coreName(target.name);
        if (isValidBizChecksum(target.code) && byCode.length === 1 && targetCore.length >= 2) {
            const rowCore = coreName(byCode[0].cells[1]);
            if (rowCore && (rowCore.includes(targetCore) || targetCore.includes(rowCore))) return byCode;
        }
        return [];
    }

    async function choose(ctx, target, restoring = false, autoCloseOnSkip = false, allowReusePopup = false) {
        assertContext(ctx, ctx.before);
        let searchRoot = popup();
        const wasReused = !!searchRoot;
        if (searchRoot) {
            if (!allowReusePopup) throw new SkipOrderError('열려 있는 거래처 검색창이 있어 건너뜀');
        } else {
            const open = ctx.code.parentElement.querySelector('button[data-function-id="code.openpopup"][data-cid="cust"]');
            if (!open) throw new SkipOrderError('거래처 검색 버튼을 찾지 못했습니다.');
            status(ctx.orderId + '\n거래처 검색창 여는 중…');
            await selectClick(open, false);
            searchRoot = await waitFor(() => { assertContext(ctx, ctx.before); return popup(); }, STEP_TIMEOUT);
        }
        try {
            const searchPlaceholder = target.byCodeOnly ? '거래처코드' : target.byCeoOnly ? '대표자명' : '상호(이름)';
            const searchTerm = target.byCodeOnly || target.byCeoOnly
                ? clean(target.searchTerm || target.code || target.name)
                : clean(target.searchTerm || searchCompanyTerm(target.name));
            if (!searchTerm) throw new SkipOrderError('검색어가 비어 있습니다.');

            status(ctx.orderId + '\n' + (target.byCodeOnly ? '사업자번호 검색 중 · ' : target.byCeoOnly ? '대표자명 검색 중 · ' : target.byNameOnly ? '상호명 검색 중 · ' : '거래처 검색 중 · ') + searchTerm);

            let searchInput = searchRoot.querySelector('input[placeholder="' + searchPlaceholder + '"]');
            if (!visible(searchInput)) {
                const showSearch = searchRoot.querySelector('[id="tgHeaderSearch"]');
                if (!showSearch) throw new SkipOrderError('거래처 검색 양식을 찾지 못했습니다.');
                await selectClick(showSearch, false);
                searchInput = await waitFor(() => {
                    assertContext(ctx, ctx.before);
                    const e = searchRoot.querySelector('input[placeholder="' + searchPlaceholder + '"]');
                    return visible(e) ? e : null;
                }, 3500);
            }

            const prevSameFieldVal = clean(searchInput.value);
            const basicFields = new Set(['거래처코드', '상호(이름)', '대표자명', '업태', '종목', '전화', 'Fax', 'Email', '검색창내용', '모바일', '주소1']);
            const hadOtherFilter = [...searchRoot.querySelectorAll('input[type="text"]')].some(
                inp => visible(inp) && inp !== searchInput && basicFields.has(inp.placeholder) && !inp.disabled && !inp.readOnly && clean(inp.value)
            );
            const queryChangedInReused = wasReused && (prevSameFieldVal !== searchTerm || hadOtherFilter);

            for (const input of searchRoot.querySelectorAll('input[type="text"]')) {
                if (visible(input) && basicFields.has(input.placeholder) && !input.disabled && !input.readOnly && input.value) {
                    setInput(input, '');
                }
            }
            setInput(searchInput, searchTerm);
            await sleep(20);
            assertContext(ctx, ctx.before);

            const search = searchRoot.querySelector('[id="searchGroup"]');
            if (!search) throw new SkipOrderError('거래처 검색 실행 버튼을 찾지 못했습니다.');

            const readRows = () => [...searchRoot.querySelectorAll('tbody tr')].filter(visible)
                .map(row => ({ row, cells: [...row.cells].map(c => clean(c.textContent)) }));
            const rowSig = rows => rows.map(r => r.cells.slice(0, 2).join('\t')).join('\n');
            const beforeRows = readRows();
            const beforeFirstRow = beforeRows[0]?.row || null;
            const beforeSig = rowSig(beforeRows);

            await selectClick(search, false);
            const clickedAt = Date.now();
            let sawLoading = false, loadingEndedAt = 0, changedAt = 0;

            const chosen = await waitFor(() => {
                assertContext(ctx, ctx.before);
                if (!visible(searchRoot)) throw new SkipOrderError('거래처 검색창이 닫혔습니다.');
                if (searchInput.value !== searchTerm) throw new SkipOrderError('검색 조건이 바뀌었습니다.');

                const loading = !![...searchRoot.querySelectorAll('.progressbar, .loading, .ui-loading')].some(visible);
                if (loading) { sawLoading = true; loadingEndedAt = 0; return null; }
                if (sawLoading && !loadingEndedAt) loadingEndedAt = Date.now();

                const rows = readRows();
                const domChanged = (beforeFirstRow && !beforeFirstRow.isConnected) || rowSig(rows) !== beforeSig;
                if (domChanged && !changedAt) changedAt = Date.now();

                const elapsed = Date.now() - clickedAt;

                const readyToMatch = queryChangedInReused ? (sawLoading || domChanged) : (sawLoading || domChanged || elapsed >= 200);
                const matchTarget = restoring ? { ...target, allowStaff: true } : target;
                const matches = readyToMatch ? findMatchingRows(rows, matchTarget) : [];

                if (matches.length > 1 && readyToMatch) {
                    throw new SkipOrderError('일치하는 거래처가 여러 개여서 건너뛰었습니다.');
                }
                if (matches.length === 1 && readyToMatch) {
                    return matches[0];
                }

                const emptyState = rows.length === 0 || (rows.length === 1 && rows[0].cells.length <= 1);
                if (sawLoading) {
                    if (!emptyState && Date.now() - loadingEndedAt >= 80) throw new SkipOrderError('이카운트 미일치: ' + target.name);
                    if (emptyState && Date.now() - loadingEndedAt >= 250) throw new SkipOrderError('이카운트 미등록: ' + target.name);
                } else if (domChanged) {
                    if (!emptyState && Date.now() - changedAt >= 150) throw new SkipOrderError('이카운트 미일치: ' + target.name);
                    if (emptyState && Date.now() - changedAt >= 600) throw new SkipOrderError('이카운트 미등록: ' + target.name);
                } else if (elapsed >= 1400) {
                    throw new SkipOrderError('이카운트 검색 결과 없음: ' + target.name);
                }
                return null;
            }, 3500);

            const selectedTarget = { code: chosen.cells[0], name: chosen.cells[1] };
            const link = [...chosen.row.querySelectorAll('a')].find(a => clean(a.textContent) === selectedTarget.code);
            if (!link) throw new SkipOrderError('실제 거래처 선택 링크를 찾지 못했습니다.');
            assertContext(ctx, ctx.before);
            await sleep(50);
            assertContext(ctx, ctx.before);
            appendLog({ orderId: ctx.orderId, at: Date.now(), before: ctx.before, after: selectedTarget, kind: restoring ? 'restore-attempt' : target.byNameOnly ? 'recipient-attempt' : 'select-attempt' });
            for (let attempt = 0; attempt < 4; attempt++) {
                const now = context();
                if (now && sameTarget(now.before, selectedTarget) && !visible(searchRoot)) break;
                assertContext(ctx, ctx.before);
                await selectClick(link, true);
                await sleep(100);
            }
            await waitFor(() => {
                const now = context();
                if (!now || now.input !== ctx.input || now.orderId !== ctx.orderId) throw new SkipOrderError('거래처 선택 중 주문이 바뀌었습니다.');
                return sameTarget(now.before, selectedTarget) && !visible(searchRoot);
            }, 4000);
            appendLog({ orderId: ctx.orderId, at: Date.now(), before: ctx.before, after: selectedTarget, kind: restoring ? 'restored' : target.byNameOnly ? 'recipient-selected' : 'selected' });
            return selectedTarget;
        } catch (e) {
            if (autoCloseOnSkip && !(e instanceof StopBatchError)) await closePopup(searchRoot);
            throw e;
        }
    }

    async function chooseByBizCode(ctx, bizNumber, autoCloseOnSkip = false, rejectOtherBranchOf = '') {
        const digits = String(bizNumber ?? '').replace(/\D/g, '');
        if (!isValidBizChecksum(digits)) throw new SkipOrderError('유효한 사업자번호가 아닙니다.');
        const hyph = digits.slice(0, 3) + '-' + digits.slice(3, 5) + '-' + digits.slice(5);
        const terms = [hyph, digits];
        let lastErr = null;
        for (let i = 0; i < terms.length; i++) {
            const isLast = i === terms.length - 1;
            try {
                return await choose(ctx, { code: hyph, name: hyph, searchTerm: terms[i], byCodeOnly: true, rejectOtherBranchOf }, false, isLast ? autoCloseOnSkip : false, true);
            } catch (err) {
                if (err instanceof StopBatchError) throw err;
                lastErr = err;
                if (!/미등록|미일치|결과 없음/.test(err.message)) {
                    if (autoCloseOnSkip && popup()) await closePopup(popup());
                    throw err;
                }
                if (!isLast) await sleep(80);
            }
        }
        if (autoCloseOnSkip && popup()) await closePopup(popup());
        throw lastErr || new SkipOrderError('사업자번호 검색 실패: ' + hyph);
    }

    async function chooseByStrictName(ctx, rawName, autoCloseOnSkip = true, rejectOtherBranchOf = '', excludePersonalVendor = false) {
        const raw = clean(rawName);
        if (!raw) throw new SkipOrderError('검색할 이름이 비어 있습니다.');

        const attempts = [];
        const seen = new Set();
        const add = (matchName, searchTerm) => {
            const mn = clean(matchName), st = clean(searchTerm);
            if (!mn || !st) return;
            const k = compact(mn) + '|' + compact(st);
            if (seen.has(k)) return;
            seen.add(k);
            attempts.push({ code: '', name: mn, searchTerm: st, byNameOnly: true, rejectOtherBranchOf, excludePersonalVendor });
        };

        const stripped = stripLeadingTag(raw);
        const searchClean = searchCompanyTerm(stripped || raw);
        const core = coreName(stripped || raw);
        const noNonBranch = stripNonBranchTrailingParen(stripped || raw);

        if (searchClean) add(raw, searchClean);
        add(raw, raw);
        if (core && core !== searchClean && core !== raw) add(raw, core);

        if (stripped && stripped !== raw) {
            add(stripped, searchCompanyTerm(stripped));
            add(stripped, stripped);
        }

        if (noNonBranch && noNonBranch !== raw && noNonBranch !== stripped) {
            add(noNonBranch, noNonBranch);
        }

        const branchTok = extractBranchToken(raw);
        if (branchTok) {
            add(raw, branchTok);
            const brandPart = clean(raw.slice(0, raw.lastIndexOf(branchTok)).replace(/[\(\[\s]+$/, ''));
            if (brandPart.length >= 2) add(raw, brandPart);
        } else if (hasBranchSuffix(raw)) {

            const compactStr = compact(stripped || raw);
            if (compactStr.length >= 5) {
                add(raw, compactStr.slice(0, Math.min(4, compactStr.length - 2)));
            }
        }

        if (raw.includes('/')) {
            const firstPart = clean(stripLeadingTag(raw.split('/')[0]));
            if (firstPart.length >= 2) add(firstPart, firstPart);
        }

        let lastErr = null;
        for (let i = 0; i < attempts.length; i++) {
            const isLast = i === attempts.length - 1;
            try {
                return await choose(ctx, attempts[i], false, isLast ? autoCloseOnSkip : false, true);
            } catch (err) {
                if (err instanceof StopBatchError) throw err;
                lastErr = err;
                if (!/미등록|미일치|결과 없음|여러 개/.test(err.message)) {
                    if (autoCloseOnSkip && popup()) await closePopup(popup());
                    throw err;
                }
                if (!isLast) await sleep(80);
            }
        }
        if (autoCloseOnSkip && popup()) await closePopup(popup());
        throw lastErr || new SkipOrderError('이카운트 미등록: ' + raw);
    }

    async function resolveVendorForOrder(ctx, r, lookupErr, onStep = () => {}) {
        const recipient = ctx.recipient || readRecipient(ctx.root);
        const extraMemo1 = ctx.extraMemo1 || readExtraMemo1(ctx.root);
        const staffInfo = isStaffOrderContext(!lookupErr ? r : null, extraMemo1);

        if (staffInfo.isStaff) {
            if (recipient && !isStaffNameToken(recipient)) {
                onStep('담당자주문(' + staffInfo.who + ') → 수령인(' + recipient + ') 검색 중');
                try {

                    const selected = await chooseByStrictName(ctx, recipient, staffInfo.strictProxy);
                    return { selected, via: '담당자주문→수령인(' + recipient + ')' };
                } catch (staffErr) {
                    if (staffErr instanceof StopBatchError) throw staffErr;
                    if (staffInfo.strictProxy) {
                        if (popup()) await closePopup(popup());
                        throw new SkipOrderError('담당자주문(' + staffInfo.who + ') 수령인(' + recipient + ') 미등록: ' + staffErr.message);
                    }

                }
            } else if (staffInfo.strictProxy) {
                throw new SkipOrderError('담당자주문(' + staffInfo.who + ')이나 수령인이 비어 있거나 담당자명입니다.');
            }
        }

        let triedRecipientBeforeStep1 = false;
        if (
            !lookupErr &&
            r &&
            recipient &&
            hasBranchSuffix(recipient) &&
            !looksLikeKoreanPersonName(recipient) &&
            normBranchKey(recipient) !== normBranchKey(r.company)
        ) {
            triedRecipientBeforeStep1 = true;
            onStep('지점명 감지 → 수령인(' + recipient + ') 우선 검색 중');
            try {
                const selected = await chooseByStrictName(ctx, recipient, false);
                return { selected, via: '지점우선→수령인(' + recipient + ')' };
            } catch (branchErr) {
                if (branchErr instanceof StopBatchError) throw branchErr;

                if (hasBranchSuffix(r.company)) {
                    if (popup()) await closePopup(popup());
                    throw new SkipOrderError('지점 미등록(' + recipient + ') — 타지점(' + r.company + ') 오매칭 방지로 건너뜀');
                }

            }
        }

        const recCleanLen = compact(stripLeadingTag(recipient)).length;
        if (
            !triedRecipientBeforeStep1 &&
            !lookupErr &&
            r &&
            recipient &&
            recCleanLen >= 4 &&
            !isStaffNameToken(recipient) &&
            normBranchKey(recipient) !== normBranchKey(r.company)
        ) {
            triedRecipientBeforeStep1 = true;
            onStep('수령인 4글자+ 검수 → 수령인(' + recipient + ') 우선 검색 중');
            try {
                const selected = await chooseByStrictName(ctx, recipient, false);
                return { selected, via: '수령인(4글자+)→' + selected.name };
            } catch (rec4Err) {
                if (rec4Err instanceof StopBatchError) throw rec4Err;

            }
        }

        const rejectOtherBranchOf = recipient && hasBranchSuffix(recipient) ? recipient : '';
        let cafeErr = lookupErr;
        if (!lookupErr && r) {

            const manual = !r.companyOnly && !isDummyBizNo(r.number) ? maps()[r.number] : null;
            if (validMapping(manual) && sameName(manual.sourceCompany, r.company)) {
                try {
                    onStep('수동 연결 기억 검색 중 · ' + manual.name);
                    const selected = await choose(ctx, { code: manual.code, name: manual.name, rejectOtherBranchOf }, false, false, true);
                    return { selected, via: '수동연결기억' };
                } catch (e) {
                    if (e instanceof StopBatchError) throw e;
                    cafeErr = e;
                }
            }

            if (!r.companyOnly && !isDummyBizNo(r.number)) {
                try {
                    onStep('카페24 사업자 검색 중 · ' + searchCompanyTerm(r.company));
                    const selected = await choose(ctx, { code: r.number.replace(/-/g, ''), name: r.company, searchTerm: searchCompanyTerm(r.company), rejectOtherBranchOf }, false, false, true);
                    return { selected, via: '카페24(상호+사업자번호)' };
                } catch (e) {
                    if (e instanceof StopBatchError) throw e;
                    cafeErr = e;
                }
            }

            if (!r.companyOnly && isValidBizChecksum(r.number)) {
                try {
                    onStep('사업자번호 코드 검색 중 · ' + r.number);
                    const selected = await chooseByBizCode(ctx, r.number, false, rejectOtherBranchOf);
                    return { selected, via: '카페24(사업자번호)' };
                } catch (e) {
                    if (e instanceof StopBatchError) throw e;
                    cafeErr = e;
                }
            }

            if (r.company && !looksLikeKoreanPersonName(r.company)) {
                try {
                    onStep('카페24 회원상호 검색 중 · ' + r.company);
                    const selected = await chooseByStrictName(ctx, r.company, false, rejectOtherBranchOf);
                    return { selected, via: '카페24(회원상호)' };
                } catch (e) {
                    if (e instanceof StopBatchError) throw e;
                    cafeErr = e;
                }
            }
        }

        let lastFallbackErr = null;
        const allowPerson = !!get('allowPersonRecipient', false);

        if (recipient && !triedRecipientBeforeStep1 && !isStaffNameToken(recipient)) {
            onStep('카페24 매칭 실패 → 수령인(' + recipient + ') 검색 중');
            try {
                const excludePersonalVendor = !allowPerson && looksLikeKoreanPersonName(recipient);
                const selected = await chooseByStrictName(ctx, recipient, false, '', excludePersonalVendor);
                return { selected, via: (lookupErr ? '조회실패→수령인(' : '매칭실패→수령인(') + recipient + ')' };
            } catch (e) {
                if (e instanceof StopBatchError) throw e;
                lastFallbackErr = e;
            }
        }

        const cleanExtra = stripLeadingTag(extraMemo1);
        if (cleanExtra && !isStaffNameToken(extraMemo1) && compact(cleanExtra) !== compact(stripLeadingTag(recipient))) {
            onStep('추가문자형식1(' + cleanExtra + ') 상호 검색 중');
            try {
                const excludePersonalVendor = !allowPerson && looksLikeKoreanPersonName(cleanExtra);
                const selected = await chooseByStrictName(ctx, extraMemo1, false, rejectOtherBranchOf, excludePersonalVendor);
                return { selected, via: '추가문자1→' + selected.name };
            } catch (e) {
                if (e instanceof StopBatchError) throw e;
                lastFallbackErr = e;
            }
        }

        const ceoCand = clean(stripLeadingTag(recipient || extraMemo1));
        if (ceoCand && ceoCand.length >= 2 && ceoCand.length <= 5 && !isStaffNameToken(ceoCand) && !hasBranchSuffix(ceoCand)) {
            onStep('대표자명 유일일치 검색 중 · ' + ceoCand);
            try {
                const selected = await choose(
                    ctx,
                    { code: '', name: ceoCand, searchTerm: ceoCand, byCeoOnly: true, rejectOtherBranchOf },
                    false,
                    true,
                    true
                );
                return { selected, via: '대표자명(' + ceoCand + ')→' + selected.name };
            } catch (e) {
                if (e instanceof StopBatchError) throw e;
                lastFallbackErr = e;
            }
        }

        if (popup()) await closePopup(popup());
        const cafeTag = !lookupErr && r
            ? '[카페24:' + r.company + '/' + r.number + '] '
            : lookupErr ? '[카페24실패:' + lookupErr.message + '] ' : '';
        const errDetail = lastFallbackErr ? lastFallbackErr.message : (cafeErr ? cafeErr.message : '이카운트 미등록');
        throw new SkipOrderError(cafeTag + errDetail);
    }

    async function run(apply = false) {
        if (busy) return;
        const ctx = context();
        if (!ctx) throw new Error('문자형식3에 카페24 주문번호가 있는 주문수정 창을 여세요.');
        busy = true; active = ctx; record = null;
        const startedAt = performance.now();
        try {
            status(ctx.orderId + '\n카페24에서 사업자 정보를 조회하고 있습니다…');
            let lookupErr = null;
            try {
                record = await requestRecord(ctx, LOOKUP_TIMEOUT);
                assertContext(ctx, ctx.before);
            } catch (e) {
                lookupErr = e;
            }

            if (!apply) {
                const staffInfo = isStaffOrderContext(!lookupErr ? record : null, ctx.extraMemo1);
                if (staffInfo.isStaff) {
                    status(ctx.orderId + '\n[0단계] 담당자/대리주문 감지 (' + staffInfo.who + ')\n→ 수령인(' + (ctx.recipient || '없음') + ')으로 바로 연결합니다.');
                } else if (lookupErr) {
                    status(ctx.orderId + '\n카페24 조회 실패 (' + lookupErr.message + ')\n→ [2단계] 수령인: ' + (ctx.recipient || '(없음)'));
                } else if (ctx.recipient && hasBranchSuffix(ctx.recipient) && normBranchKey(ctx.recipient) !== normBranchKey(record.company)) {
                    status(ctx.orderId + '\n[지점 우선] 수령인(' + ctx.recipient + ') 먼저 매칭 시도\n(카페24: ' + record.company + ' · ' + record.number + ')');
                } else {
                    status(ctx.orderId + '\n[1단계] 카페24 사업자: ' + record.company + (record.companyOnly ? ' (상호만)' : ' · ' + record.number) +
                        (ctx.recipient ? '\n[2단계 대기] 수령인: ' + ctx.recipient : ''));
                }
                return;
            }

            const allowManualOverwrite = scope.value === 'checked' && overwriteChecked.checked;
            if (!isDefault(ctx.before) && !allowManualOverwrite) {
                throw new Error('현재 거래처가 카페24 기본값일 때만 자동 변경합니다.\n덮어쓰려면 [체크한 주문 덮어쓰기]를 켜세요.');
            }

            const { selected, via } = await resolveVendorForOrder(ctx, record, lookupErr, msg => {
                status(ctx.orderId + '\n' + msg);
            });
            const elapsedMs = Math.round(performance.now() - startedAt);
            status('거래처 선택 완료 [' + via + ']\n' + ctx.orderId + '\n' + selected.code + ' · ' + selected.name +
                '\n처리시간 ' + (elapsedMs / 1000).toFixed(1) + '초 · 확인 후 저장(F8)');
            put('lastTiming', { orderId: ctx.orderId, elapsedMs, at: Date.now() });
        } catch (e) {
            status(e.message + '\n카페24 주문목록 창이 열려 있는지도 확인하세요.');
        } finally {
            busy = false;
        }
    }

    function slipKey(text) {
        const m = clean(text).match(/^(\d{4})\/(\d{2})\/(\d{2})\s*-\s*(\d+)$/);
        return m ? m[1] + m[2] + m[3] + '-' + Number(m[4]) : null;
    }

    function listState() {
        const links = [...document.querySelectorAll('a[data-item-key="data_dt_no_sales_orderXlist"]')]
            .filter(e => visible(e) && !e.closest('.page-modal'));
        const root = document.querySelector('#mainPage.page');
        if (!root || !visible(root) || !root.querySelector('table#grid-main') || links.some(e => !root.contains(e))) {
            throw new Error('주문서조회 목록 화면에서 실행하세요.');
        }
        const rows = links.map(link => {
            const tr = link.closest('tr');
            return {
                key: slipKey(link.textContent),
                label: clean(link.textContent),
                link,
                customer: clean(tr?.querySelector('[data-item-key="cust_nm_sales_orderXlist"]')?.textContent),
                checked: !!tr?.querySelector('input[name="chkItem"]')?.checked
            };
        });
        if (rows.some(r => !r.key || !r.customer) || new Set(rows.map(r => r.key)).size !== rows.length) {
            throw new Error('주문 일자·번호와 거래처를 명확히 읽지 못했습니다.');
        }
        const paging = [...root.querySelectorAll('.wrapper-pagination')].find(e =>
            visible(e) && e.querySelector(':scope > input') && e.querySelector(':scope > button[data-role="move"]'));
        let page = 1, total = 1;
        if (paging) {
            page = Number(paging.querySelector('li.active a')?.getAttribute('data-role'));
            total = Number(clean(paging.textContent).match(/\/\s*(\d+)\s*$/)?.[1]);
            if (!Number.isInteger(page) || page < 1 || !Number.isInteger(total) || total < page || total > 1000) {
                throw new Error('현재 페이지와 전체 페이지 수를 확인하지 못했습니다.');
            }
        }
        return { root, rows, page, total, paging, signature: listSignature(root) };
    }

    function listSignature(root = document.querySelector('#mainPage.page')) {
        if (!root || !visible(root)) throw new StopBatchError('주문서조회 화면이 바뀌었습니다.');
        const header = root.querySelector(':scope > .header');
        return JSON.stringify({
            route: location.pathname + location.search + location.hash,
            header: clean(header?.textContent),
            fields: [...(header?.querySelectorAll('input,select') || [])]
                .map(e => [e.getAttribute('data-cid') || e.name || e.placeholder, e.value, e.checked])
        });
    }

    function hasModal() { return [...document.querySelectorAll('.page-modal')].some(visible); }

    function batchGuard(job, allowModal = false) {
        if (batch !== job || job.stop) {
            throw new StopBatchError(job.interrupted ? '화면 조작이 감지되어 중지했습니다.' : '중지 요청을 반영했습니다.');
        }
        if (!allowModal && hasModal()) throw new SkipOrderError('열려 있는 팝업 정리 후 재시도');
        if (listSignature() !== job.signature) throw new StopBatchError('조회 조건이 바뀌어 중지했습니다. 대상을 다시 확인하세요.');
    }

    async function recoverToList(job) {
        for (let round = 0; round < 8; round++) {
            if (batch !== job || job.stop) throw new StopBatchError(job.interrupted ? '화면 조작이 감지되어 중지했습니다.' : '중지 요청을 반영했습니다.');
            if (!hasModal()) return;
            const modals = [...document.querySelectorAll('.page-modal')].filter(visible);
            const top = modals[modals.length - 1];
            if (!top) return;
            const closeBtn = top.querySelector('[id="outputClose"]') ||
                top.querySelector('[id="slipClose"]') ||
                [...top.querySelectorAll('button, a')].find(b => visible(b) && /^(아니오|취소|닫기)$/.test(clean(b.textContent))) ||
                [...top.querySelectorAll('button, a')].find(b => visible(b) && clean(b.textContent) === '확인');
            if (closeBtn) {
                await selectClick(closeBtn, false);
                await sleep(250);
            } else {
                await sleep(200);
            }
        }
        if (hasModal()) throw new StopBatchError('열려 있는 팝업을 자동으로 닫지 못해 중지했습니다.');
    }

    async function goPage(page, job) {
        batchGuard(job);
        const before = listState();
        if (before.page === page) return before;
        if (!before.paging || page > before.total) throw new StopBatchError('요청한 조회 페이지가 없습니다.');
        const input = before.paging.querySelector(':scope > input');
        const move = before.paging.querySelector(':scope > button[data-role="move"]');
        const oldLinks = before.rows.map(r => r.link);
        setInput(input, String(page));
        batchGuard(job);
        await selectClick(move, false);
        await waitFor(() => {
            batchGuard(job);
            let now;
            try { now = listState(); } catch { return null; }
            return now.page === page && oldLinks.every(e => !e.isConnected) ? now : null;
        }, STEP_TIMEOUT);
        await sleep(50);
        batchGuard(job);
        return listState();
    }

    const batchBox = document.createElement('details');
    batchBox.open = true; // 디폴트로 맨 위에 펼쳐진 상태 유지
    batchBox.innerHTML =
        '<summary>사업자 거래처 일괄 변경</summary>' +
        '<label>처리 범위 <select class="bridge-scope">' +
            '<option value="checked">체크한 주문 (현재 페이지)</option>' +
            '<option value="page">현재 페이지 전체</option>' +
            '<option value="all">현재 조회한 주문 전체 페이지</option>' +
        '</select></label>' +
        '<label class="bridge-overwrite-wrap"><input type="checkbox" class="bridge-overwrite"> 체크한 주문은 이미 변경된 거래처도 덮어쓰기</label>' +
        '<div class="bridge-batch-actions"></div>' +
        '<div class="bridge-batch-progress" style="white-space:pre-line;margin-top:6px"></div>';
    panel.querySelector('.bridge-top-slot').append(batchBox);

    const scope = batchBox.querySelector('select');
    scope.style.cssText = 'max-width:100%;font:inherit';
    const overwriteChecked = batchBox.querySelector('.bridge-overwrite');
    const overwriteWrap = batchBox.querySelector('.bridge-overwrite-wrap');
    overwriteChecked.checked = get('overwriteChecked', true);
    function syncOverwriteUi() {
        const isCheckedScope = scope.value === 'checked';
        overwriteChecked.disabled = !isCheckedScope;
        overwriteWrap.style.opacity = isCheckedScope ? '1' : '0.45';
    }
    syncOverwriteUi();
    overwriteChecked.addEventListener('change', () => {
        put('overwriteChecked', overwriteChecked.checked);
        plan = null; startButton.disabled = true;
    });

    const progress = batchBox.querySelector('.bridge-batch-progress');
    let plan = null;
    const scopeNames = { checked: '체크한 주문 (현재 페이지)', page: '현재 페이지 전체', all: '현재 조회 전체 페이지' };

    function batchProgress(job, text = '') {
        const counts = job.entries?.reduce((a, e) => { a[e.state] = (a[e.state] || 0) + 1; return a; }, {}) || {};
        progress.textContent = scopeNames[job.scope] + '\n' + text +
            (job.entries ? '\n저장 확인 ' + (counts.saved || 0) + ' / 건너뜀 ' + (counts.skipped || 0) +
                ' / 확인 필요 ' + ((counts.review || 0) + (counts['save-pending'] || 0)) + ' / 대상 ' + job.entries.length : '');
    }

    function persistBatch(job, entry = null) {
        if (!job.persisted) {
            put('batch:' + job.id, {
                format: 'egaline-business-batch', version: 1, id: job.id, mall: MALL,
                scope: job.scope, startedAt: job.startedAt, entries: job.entries
            });
            put('lastBatchId', job.id);
            put('batch-state:' + job.id, { state: job.state, finishedAt: job.finishedAt || null, error: job.error || '' });
            job.persisted = true;
        }
        if (entry) {
            put('batch-entry:' + job.id + ':' + entry.key, entry);
            return;
        }
        put('batch-state:' + job.id, { state: job.state, finishedAt: job.finishedAt || null, error: job.error || '' });
        for (const row of job.entries.filter(e => e.state !== 'waiting')) {
            put('batch-entry:' + job.id + ':' + row.key, row);
        }
    }

    async function setGridRowChecked(tr, cb, shouldCheck) {
        if (cb.checked === shouldCheck) return true;
        const cell = cb.closest('td') || tr.cells?.[0];
        const candidates = [];
        const addCand = el => { if (el && !candidates.includes(el)) candidates.push(el); };
        if (cb.id && cell) addCand(cell.querySelector('label[for="' + CSS.escape(cb.id) + '"]'));
        if (cell) {
            addCand(cell.querySelector('label'));
            addCand(cell.querySelector('span, div, a, button'));
            addCand(cell);
        }
        addCand(cb);

        for (const el of candidates) {
            if (!visible(el) && el !== cb) continue;
            el.click();
            if (cb.checked === shouldCheck) return true;
        }
        for (const el of candidates) {
            if (!visible(el)) continue;
            await selectClick(el, false);
            if (cb.checked === shouldCheck) return true;
        }
        cb.checked = shouldCheck;
        cb.dispatchEvent(new Event('input', { bubbles: true }));
        cb.dispatchEvent(new Event('change', { bubbles: true }));
        return cb.checked === shouldCheck;
    }

    async function checkCafe24OnlyRows() {
        if (busy || batch) throw new Error('현재 작업이 끝난 뒤 실행하세요.');
        if (hasModal()) throw new Error('현재 열려 있는 창을 먼저 닫아주세요.');
        const state = listState();
        busy = true;
        try {
            let checkedCount = 0;
            for (const row of state.rows) {
                const tr = row.link.closest('tr');
                const cb = tr?.querySelector('input[name="chkItem"]');
                if (!cb) continue;
                const isCafe24 = compact(row.customer) === '카페24주식회사';
                if (cb.checked !== isCafe24) await setGridRowChecked(tr, cb, isCafe24);
                if (cb.checked) checkedCount++;
            }
            scope.value = 'checked';
            syncOverwriteUi();
            plan = null;
            startButton.disabled = true;
            progress.textContent = '카페24 주식회사 주문만 체크 완료: ' + checkedCount + '건 (현재 페이지 ' + state.rows.length + '건 중)\n[대상 확인]을 눌러 바로 진행할 수 있습니다.';
        } finally {
            busy = false;
        }
    }

    async function inspectBatch() {
        if (busy || batch) throw new Error('현재 작업이 끝난 뒤 대상을 확인하세요.');
        if (hasModal()) throw new Error('현재 주문수정/검색 창을 먼저 저장하거나 닫아주세요.');
        const start = listState();
        const allowOverwriteChecked = scope.value === 'checked' && overwriteChecked.checked;
        const job = { scope: scope.value, allowOverwriteChecked, signature: start.signature, startPage: start.page, stop: false };
        batch = job; busy = true; plan = null; startButton.disabled = true;
        const entries = new Map();
        try {
            const pages = job.scope === 'all' ? Array.from({ length: start.total }, (_, i) => i + 1) : [start.page];
            for (const page of pages) {
                const now = await goPage(page, job);
                batchProgress(job, '대상 확인 중 · ' + page + ' / ' + start.total + ' 페이지');
                for (const row of now.rows) {
                    if (job.scope === 'checked' && !row.checked) continue;
                    if (!allowOverwriteChecked && compact(row.customer) !== '카페24주식회사') continue;
                    if (entries.has(row.key)) throw new Error('조회 중 주문이 중복되어 중지했습니다. 다시 확인하세요.');
                    entries.set(row.key, { key: row.key, label: row.label, page, customer: row.customer, state: 'waiting' });
                }
            }
            await goPage(start.page, job);
            plan = { ...job, entries: [...entries.values()], checkedKeys: start.rows.filter(r => r.checked).map(r => r.key).sort().join('|') };
            progress.textContent = scopeNames[job.scope] + '\n변경·저장 대상: ' + entries.size + '건 (' +
                (allowOverwriteChecked ? '체크한 주문 덮어쓰기 포함' : '카페24 거래처') +
                ')\n[1순위] 카페24 사업자 매칭 → 실패/대리주문 시 [2순위] 수령인 정확 매칭';
            startButton.textContent = entries.size + '건 변경·저장 시작';
            startButton.disabled = !entries.size;
        } catch (e) { progress.textContent = '대상 확인 중지: ' + e.message; }
        finally { batch = null; busy = false; }
    }

    button('카페24만 체크', checkCafe24OnlyRows, '.bridge-batch-actions');
    const inspectButton = button('대상 확인', inspectBatch, '.bridge-batch-actions');
    const startButton = button('변경·저장 시작', startBatch, '.bridge-batch-actions');
    startButton.disabled = true;
    button('중지', () => {
        if (batch) { batch.stop = true; progress.textContent += '\n중지 요청됨 · 진행 중인 건 처리 후 멈춥니다.'; }
    }, '.bridge-batch-actions');

    scope.addEventListener('change', () => { plan = null; startButton.disabled = true; syncOverwriteUi(); });
    for (const type of ['pointerdown', 'keydown']) {
        document.addEventListener(type, event => {
            if (batch && event.isTrusted && !panel.contains(event.target)) {
                batch.stop = true; batch.interrupted = true;
            }
        }, true);
    }

    async function closeUnchanged(ctx, job) {
        batchGuard(job, true);
        const close = ctx.root.querySelector('[id="slipClose"]');
        if (close && !popup()) {
            await selectClick(close, false);
            try { await waitFor(() => { batchGuard(job, true); return !visible(ctx.root) && !hasModal(); }, 3000); return; }
            catch (e) { if (e instanceof StopBatchError) throw e; }
        }
        await recoverToList(job);
    }

    async function saveBatchEntry(ctx, selected, entry, job, via) {
        batchGuard(job, true); assertContext(ctx, selected);
        if (popup()) throw new SkipOrderError('검색 창이 남아 있어 저장하지 않고 건너뜀');
        const save = ctx.root.querySelector('button[id="group3slipSave"]');
        if (!save || save.disabled) throw new SkipOrderError('주문 저장 버튼을 찾지 못해 건너뜀');
        entry.state = 'save-pending'; entry.saveAttemptAt = Date.now(); entry.via = via; persistBatch(job, entry);
        await selectClick(save, false);
        await waitFor(() => {
            if (listSignature() !== job.signature) throw new StopBatchError('저장 중 조회 조건이 바뀌었습니다.');
            let now;
            try { now = listState(); } catch { return null; }
            const row = now.rows.find(r => r.key === entry.key);
            return !visible(ctx.root) && !hasModal() && row && compact(row.customer) === compact(selected.name);
        }, STEP_TIMEOUT);
        entry.state = 'saved'; entry.savedAt = Date.now(); persistBatch(job, entry);
        appendLog({ orderId: ctx.orderId, slipKey: entry.key, batchId: job.id, at: Date.now(), before: entry.before, after: selected, via, kind: 'batch-saved' });
    }

    async function processBatchEntry(entry, job) {
        if (hasModal()) await recoverToList(job);
        batchGuard(job);
        const now = listState();
        const row = now.rows.find(r => r.key === entry.key);
        if (!row) {
            entry.state = 'skipped'; entry.reason = '목록에서 이동됨'; persistBatch(job, entry); return;
        }
        const allowOverwrite = job.scope === 'checked' && !!job.allowOverwriteChecked;
        if (!allowOverwrite && compact(row.customer) !== '카페24주식회사') {
            entry.state = 'skipped'; entry.reason = '이미 다른 거래처로 변경됨'; persistBatch(job, entry); return;
        }
        await selectClick(row.link, true);
        const ctx = await waitFor(() => { batchGuard(job, true); return context(); }, STEP_TIMEOUT);
        entry.orderId = ctx.orderId; entry.before = ctx.before;
        if (!allowOverwrite && !isDefault(ctx.before)) {
            entry.state = 'skipped'; entry.reason = '수정창의 거래처가 카페24 기본값이 아님';
            await closeUnchanged(ctx, job); persistBatch(job, entry); return;
        }

        let r = null, lookupErr = null;
        try {
            r = await requestRecord(ctx, LOOKUP_TIMEOUT);
            batchGuard(job, true); assertContext(ctx, ctx.before);
            if (!freshRecord(r) || r.orderId !== ctx.orderId) throw new SkipOrderError('주문번호와 일치하는 최신 사업자 정보가 아닙니다.');
            entry.businessNumber = r.number; entry.company = r.company;
        } catch (e) {
            if (e instanceof StopBatchError) throw e;
            lookupErr = e;
        }

        entry.state = 'selecting';
        let result;
        try {
            result = await resolveVendorForOrder(ctx, r, lookupErr, msg => {
                batchProgress(job, entry.label + ' · ' + msg);
            });
        } catch (err) {
            if (err instanceof StopBatchError) throw err;
            entry.state = 'review'; entry.reason = err.message;
            batchProgress(job, entry.label + ' · 확인 필요: ' + err.message);
            await recoverToList(job);
            persistBatch(job, entry);
            return;
        }

        const { selected, via } = result;
        entry.after = selected; entry.via = via;
        batchGuard(job, true); assertContext(ctx, selected);
        if (sameTarget(ctx.before, selected)) {
            entry.state = 'skipped'; entry.reason = '이미 동일한 거래처(' + selected.name + ')';
            await closeUnchanged(ctx, job); persistBatch(job, entry); return;
        }
        await saveBatchEntry(ctx, selected, entry, job, via);
    }

    async function startBatch() {
        if (busy || batch) throw new Error('현재 작업이 진행 중입니다.');
        if (!plan?.entries.length || plan.scope !== scope.value) throw new Error('먼저 대상을 확인하세요.');
        if (hasModal()) throw new Error('현재 수정/검색 창을 먼저 저장하거나 닫아주세요.');
        const now = listState();
        if (now.signature !== plan.signature || now.page !== plan.startPage) throw new Error('화면이 바뀌었습니다. 대상을 다시 확인하세요.');
        if (plan.scope === 'checked' && now.rows.filter(r => r.checked).map(r => r.key).sort().join('|') !== plan.checkedKeys) {
            throw new Error('체크한 주문이 바뀌었습니다. 대상을 다시 확인하세요.');
        }
        const job = {
            ...plan,
            id: new Date().toISOString().replace(/[:.]/g, '-'),
            startedAt: Date.now(),
            state: 'running',
            stop: false,
            entries: plan.entries.map(e => ({ ...e }))
        };
        batch = job; busy = true; startButton.disabled = true; inspectButton.disabled = true; scope.disabled = true;
        try {
            persistBatch(job);
            const pending = new Map(job.entries.map(e => [e.key, e]));
            let page = job.scope === 'all' ? 1 : job.startPage;
            while (pending.size) {
                if (hasModal()) await recoverToList(job);
                batchGuard(job);
                let state;
                try { state = await goPage(page, job); }
                catch (e) {
                    if (e instanceof StopBatchError) throw e;
                    await recoverToList(job);
                    state = await goPage(page, job);
                }
                const row = state.rows.find(r => pending.has(r.key));
                if (!row) {
                    if (job.scope !== 'all' || page >= state.total) break;
                    page++; continue;
                }
                const entry = pending.get(row.key);
                batchProgress(job, entry.label + ' · 주문번호 대조 및 변경 중');
                try {
                    await processBatchEntry(entry, job);
                } catch (e) {
                    if (e instanceof StopBatchError) {
                        if (entry.state !== 'save-pending') entry.state = 'review';
                        entry.reason = e.message; persistBatch(job, entry); throw e;
                    }
                    if (entry.state !== 'save-pending') entry.state = 'review';
                    entry.reason = e.message; persistBatch(job, entry);
                    batchProgress(job, entry.label + ' · 오류 건너뜀: ' + e.message);
                    await recoverToList(job);
                }
                pending.delete(entry.key);
                const doneNote = entry.state === 'saved'
                    ? '저장 확인 (' + (entry.after?.name || '') + ' · ' + (entry.via || '') + ')'
                    : entry.state === 'review' ? '확인 필요(건너뜀)' : '건너뜀';
                batchProgress(job, entry.label + ' · ' + doneNote);
            }
            for (const entry of pending.values()) { entry.state = 'skipped'; entry.reason = '확인한 대상이 현재 목록에 없음'; }
            job.state = 'complete';
        } catch (e) { job.state = 'stopped'; job.error = e.message; }
        finally {
            job.finishedAt = Date.now(); persistBatch(job);
            const reviewLines = job.entries
                .filter(e => (e.state === 'review' || e.state === 'skipped') && e.reason)
                .slice(-4)
                .map(e => '· ' + e.label + ': ' + e.reason);
            batchProgress(job, (job.state === 'complete' ? '처리 완료' : '처리 중지 · ' + job.error) +
                (reviewLines.length ? '\n' + reviewLines.join('\n') : ''));
            batch = null; busy = false; plan = null; inspectButton.disabled = false; scope.disabled = false;
            const ctx = context();
            if (ctx) lastAttempt = ctx.orderId + ':' + ctx.input.getAttribute('data-ecpath');
            status('일괄 처리 결과는 위에서 확인하세요.');
        }
    }

    button('사업자 조회', () => run(false));
    button('거래처 자동 선택', () => run(true));
    button('현재 거래처 연결 기억', () => {
        const ctx = context();
        if (busy || !record || !ctx || ctx.orderId !== record.orderId || active?.input !== ctx.input) {
            throw new Error('먼저 이 주문의 사업자 정보를 조회하세요.');
        }
        if (isProxyRecord(record)) {
            throw new Error('대리주문 계정은 거래처 기억 대상이 아닙니다. (수령인으로 자동 연결됩니다)');
        }
        if (isDefault(ctx.before) || !validTarget(ctx.before)) {
            throw new Error('이카운트에서 실제 거래처를 먼저 선택하세요.');
        }
        put('mappings', Object.assign({}, maps(), { [record.number]: { ...ctx.before, sourceCompany: record.company } }));
        status(record.company + ' → ' + ctx.before.name + '\n수동 연결을 기억했습니다.');
    });
    button('변경 전 거래처로', async () => {
        if (busy) return;
        const ctx = context();
        const last = journal().findLast(j => j.orderId === ctx?.orderId && (j.kind === 'selected' || j.kind === 'recipient-selected'));
        if (!last || !sameTarget(ctx.before, last.after)) throw new Error('이 주문의 현재 거래처와 일치하는 변경 기록이 없습니다.');
        busy = true;
        try { await choose(ctx, last.before, true, false); } finally { busy = false; }
    });
    button('연결 기억 초기화', () => {
        if (!confirm('저장된 수동 연결 기억(mappings)을 모두 초기화할까요?')) return;
        put('mappings', {});
        status('수동 연결 기억을 초기화했습니다.');
    });

    const proxyLabel = document.createElement('label');
    proxyLabel.textContent = '대리주문 제외 계정(쉼표 구분) ';
    const proxyInput = document.createElement('input');
    proxyInput.type = 'text';
    proxyInput.style.cssText = 'width:100%;box-sizing:border-box;font:inherit;margin-top:2px;padding:3px 6px';
    proxyInput.value = get('proxyKeywords', DEFAULT_PROXY_LIST);
    proxyInput.addEventListener('change', () => {
        put('proxyKeywords', proxyInput.value);
        status('대리주문 계정 목록을 저장했습니다.');
    });
    proxyLabel.append(proxyInput);
    panel.querySelector('.bridge-actions').append(proxyLabel);

    const autoLabel = document.createElement('label'), auto = document.createElement('input');
    auto.type = 'checkbox'; auto.checked = get('autoSelect', false);
    auto.addEventListener('change', () => { put('autoSelect', auto.checked); lastAttempt = ''; });
    autoLabel.append(auto, ' 주문 열면 자동 선택 (저장은 직접)');
    panel.querySelector('.bridge-actions').append(autoLabel);

    const personLabel = document.createElement('label'), allowPersonCb = document.createElement('input');
    allowPersonCb.type = 'checkbox'; allowPersonCb.checked = !!get('allowPersonRecipient', false);
    allowPersonCb.addEventListener('change', () => { put('allowPersonRecipient', allowPersonCb.checked); });
    personLabel.append(allowPersonCb, ' 수령인이 개인이름(2~3글자)이어도 허용 (주의)');
    panel.querySelector('.bridge-actions').append(personLabel);

    status('카페24 주문목록을 열어두세요.\n이카운트 주문수정 창에서 연결할 수 있습니다.');

    setInterval(() => {
        mountPanel();
        const ctx = context();
        if (!ctx) { lastContext = ''; lastAttempt = ''; return; }
        const key = ctx.orderId + ':' + ctx.input.getAttribute('data-ecpath');
        if (lastContext !== key && !busy) {
            lastContext = key; record = null; active = null;
            status(ctx.orderId + (ctx.recipient ? '\n수령인: ' + ctx.recipient : '') + '\n사업자 조회 또는 거래처 자동 선택을 누르세요.');
        }
        auto.checked = get('autoSelect', false);
        if (auto.checked && !busy && lastAttempt !== key && isDefault(ctx.before) && !popup()) {
            lastAttempt = key; void run(true);
        }
    }, 150);
})();
