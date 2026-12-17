// ==UserScript==
// @name         이가라인 카페24 주문서 상단 사업자 회원 정보
// @namespace    egaline.cafe24
// @version      1.5.1
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/business.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/business.user.js
// @description  전체주문·상품준비중 등 주문목록과 일괄 간단인쇄를 주문번호로 연결해 고객 사업자 정보와 수령자명·배송지 주소를 상단에 표시
// @match        https://art3426.cafe24.com/admin/php/shop1/s_new/*list*.php*
// @match        https://art3426.cafe24.com/admin/php/shop1/s_new/order_detail.php*
// @match        https://art3426.cafe24.com/admin/php/shop1/s_new/order_print.php*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
    'use strict';
    const prefix = 'egaline:shop1:order-biz:v2:';
    const clean = value => (value || '').replace(/\s+/g, ' ').trim();
    const compact = value => clean(value).replace(/\s/g, '');
    const orderRE = /^\d{8}-\d{7}$/;
    const maxAge = 12 * 60 * 60 * 1000;
    const isBatch = location.pathname.endsWith('/order_print.php');
    const isDetail = location.pathname.endsWith('/order_detail.php');
    const isList = !isBatch && !isDetail;

    function collect(doc = document, storage = sessionStorage, onlyOrderId = null) {
        // Header and data are separate tables; keep hidden columns in the index.
        const headers = Array.from(doc.querySelectorAll('th')).filter(
            cell => compact(cell.textContent) === '사업자회원정보'
        ).map(cell => ({
            business: cell.cellIndex,
            order: Array.from(cell.parentElement.cells).findIndex(c => compact(c.textContent) === '주문번호')
        })).filter(header => header.order >= 0);
        if (!headers.length) return;
        for (const link of doc.querySelectorAll('[id^="eOrderDetailPopup"]')) {
            const orderId = compact(link.textContent);
            if (!orderRE.test(orderId)) continue;
            if (onlyOrderId && orderId !== onlyOrderId) continue;
            const row = link.closest('tr');
            const orderCell = link.closest('td');
            if (!row || !orderCell) continue;
            const header = headers.find(h => h.order === orderCell.cellIndex);
            if (!header || !row.cells[header.business]) continue;
            const value = clean(row.cells[header.business].textContent);
            const match = value.match(/^(.*?)\s*(\d{3})-?(\d{2})-?(\d{5})$/);
            const key = prefix + orderId;
            try {
                if (!match || !clean(match[1])) { storage.removeItem(key); continue; }
                const record = { orderId, company: clean(match[1]),
                    number: match[2] + '-' + match[3] + '-' + match[4], updatedAt: Date.now() };
                const old = JSON.parse(storage.getItem(key) || 'null');
                if (!old || old.company !== record.company || old.number !== record.number ||
                    Date.now() - old.updatedAt > 300000) storage.setItem(key, JSON.stringify(record));
            } catch (error) { console.warn('[이가라인 사업자 표시] 저장 실패', error); }
        }
    }

    function sourceWindows() {
        const sources = [];
        let source = window;
        for (let depth = 0; source && depth < 4; depth++) {
            try {
                if (source.location.origin !== location.origin) break;
                sources.push(source);
                source = source.opener && !source.opener.closed ? source.opener : null;
            } catch { break; }
        }
        return sources.reverse();
    }

    function readBusiness(orderId, sources) {
        for (const source of sources) {
            try {
                const record = JSON.parse(source.sessionStorage.getItem(prefix + orderId) || 'null');
                if (record && record.orderId === orderId && record.company &&
                    /^\d{3}-\d{2}-\d{5}$/.test(record.number) &&
                    Date.now() - record.updatedAt < maxAge) return record;
            } catch { /* A detached popup may no longer allow access. */ }
        }
        return null;
    }

    // QR links have no opener, so their tab cannot read the source list's sessionStorage.
    // Use the signed-in administrator's own order search and match the complete order ID.
    const lookups = new Map();
    let listDocument = null;
    let lookupQueue = Promise.resolve();

    async function parseResponse(response) {
        if (!response.ok || new URL(response.url).origin !== location.origin) throw new Error('주문 조회 실패');
        const bytes = await response.arrayBuffer();
        const contentType = response.headers.get('content-type') || '';
        const head = new TextDecoder('ascii').decode(bytes.slice(0, 4096));
        const charset = contentType.match(/charset\s*=\s*([^;\s]+)/i)?.[1] ||
            head.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] || 'utf-8';
        return new DOMParser().parseFromString(new TextDecoder(charset).decode(bytes), 'text/html');
    }

    function ensureBusiness(orderId) {
        if (lookups.has(orderId)) return;
        lookups.set(orderId, true);
        lookupQueue = lookupQueue.then(async () => {
            if (readBusiness(orderId, sourceWindows())) return;
            const url = new URL('order_list.php', location.href);
            if (!listDocument) {
                listDocument = fetch(url.href, { credentials: 'same-origin' }).then(parseResponse);
            }
            const doc = await listDocument;
            collect(doc, sessionStorage, orderId);
            if (!readBusiness(orderId, [window])) {
                const form = Array.from(doc.forms).find(f => f.querySelector('select[name="MSK[]"]'));
                if (!form) return; // Login/permission pages are never treated as order information.
                const body = new FormData(form);
                body.delete('queryString');
                body.delete('order_id[]');
                body.set('realclick', 'T');
                body.set('tabclick', 'F');
                body.set('MSK[]', 'order_id');
                body.set('MSV[]', orderId);
                body.set('date_type', 'order_date');
                const date = orderId.slice(0, 4) + '-' + orderId.slice(4, 6) + '-' + orderId.slice(6, 8);
                body.set('start_date', date);
                body.set('end_date', date);
                for (const side of ['1', '2']) {
                    body.set('year' + side, orderId.slice(0, 4));
                    body.set('month' + side, orderId.slice(4, 6));
                    body.set('day' + side, orderId.slice(6, 8));
                }
                body.set('rows', '20');
                body.set('orderStatusPayment', '');
                body.set('orderStatus[]', 'all');
                for (const key of ['orderSearchShipStatus', 'orderSearchCancelStatus',
                    'orderSearchExchangeStatus', 'orderSearchRefundStatus']) body.set(key, 'all');
                const result = await fetch(url.href, { method: 'POST', body, credentials: 'same-origin' });
                collect(await parseResponse(result), sessionStorage, orderId);
            }
            if (readBusiness(orderId, [window])) render();
        }).catch(error => console.warn('[이가라인 사업자 표시] 주문 정보 조회 실패', error));
    }

    function addBanner(host, orderId, sources) {
        const record = readBusiness(orderId, sources);
        let banner = Array.from(host.children).find(e => e.classList.contains('egaline-order-business'));
        if (!record) {
            if (banner) banner.remove();
            ensureBusiness(orderId);
            return;
        }
        if (!banner) {
            banner = document.createElement('div');
            banner.className = 'egaline-order-business';
            host.prepend(banner);
        }
        banner.dataset.orderId = orderId;
        const text = '사업자 회원 정보 · ' + record.company + ' · ' + record.number;
        if (banner.textContent !== text) banner.textContent = text;
    }

    function addAddress(host, scope, orderId) {
        // Pair the name and address from the same recipient table in this order.
        const addresses = [];
        for (const label of scope.querySelectorAll('th')) {
            if (compact(label.textContent) !== '배송지주소') continue;
            const table = label.closest('table');
            const nameLabel = table && Array.from(table.querySelectorAll('th')).find(
                cell => compact(cell.textContent) === '수령자명'
            );
            const value = label.nextElementSibling;
            if (!nameLabel || value?.tagName !== 'TD') continue;
            const address = clean(value.innerText || value.textContent);
            if (!address) continue;
            const nameValue = nameLabel.nextElementSibling;
            let name = '';
            if (nameValue?.tagName === 'TD') {
                const copy = nameValue.cloneNode(true);
                copy.querySelectorAll('button,input,select,textarea,.cTip,.mTooltip').forEach(e => e.remove());
                copy.querySelectorAll('a').forEach(e => {
                    if (['수령자정보수정', '수정'].includes(compact(e.textContent))) e.remove();
                });
                name = clean(copy.textContent);
            }
            const line = name ? name + ' · ' + address : address;
            if (!addresses.includes(line)) addresses.push(line);
        }
        let banner = Array.from(host.children).find(e => e.classList.contains('egaline-order-address'));
        if (!addresses.length) { if (banner) banner.remove(); return; }
        if (!banner) {
            banner = document.createElement('div');
            banner.className = 'egaline-order-address';
            const business = Array.from(host.children).find(e => e.classList.contains('egaline-order-business'));
            if (business) business.after(banner); else host.prepend(banner);
        }
        banner.dataset.orderId = orderId;
        const text = addresses.join('\n');
        if (banner.textContent !== text) banner.textContent = text;
    }

    function render() {
        if (!document.documentElement) return;
        const sources = sourceWindows();
        // Read the actual source list too, including already-open preparation pages.
        for (const source of sources) {
            try { if (/list[^/]*\.php$/.test(source.location.pathname)) collect(source.document, source.sessionStorage); }
            catch { /* Only same-origin open source lists are used. */ }
        }
        if (!document.getElementById('egaline-order-business-style')) {
            const style = document.createElement('style');
            style.id = 'egaline-order-business-style';
            style.textContent = '.egaline-order-business{display:block!important;position:static!important;box-sizing:border-box;margin:8px 0 10px;padding:7px 10px;border:2px solid #c40000;background:#fff!important;color:#c40000!important;font:bold 18px/1.35 "Malgun Gothic",sans-serif;overflow-wrap:anywhere;}' +
                '@media print{.egaline-order-business{display:block!important;visibility:visible!important;color:#c40000!important;margin:0 0 3mm!important;break-inside:avoid;break-after:avoid;print-color-adjust:exact;-webkit-print-color-adjust:exact;}}';
            style.textContent += ".egaline-order-address{display:block!important;position:static!important;box-sizing:border-box;margin:0 0 10px;padding:8px 10px;border:1px solid #59636e;background:#fff!important;color:#17212b!important;font:bold 16px/1.5 \"Malgun Gothic\",sans-serif;white-space:pre-line;overflow-wrap:anywhere;}@media print{.egaline-order-address{display:block!important;visibility:visible!important;color:#17212b!important;margin:0 0 3mm!important;break-inside:avoid;break-after:avoid;print-color-adjust:exact;-webkit-print-color-adjust:exact;}}";
            (document.head || document.documentElement).append(style);
        }
        if (isBatch) {
            // Each #wrap is one order. Never use an order ID from another block.
            for (const block of document.querySelectorAll('[id="wrap"]')) {
                const summary = block.querySelector('.mBox.order');
                const match = summary?.textContent.match(/주문번호\s*:\s*(\d{8}-\d{7})(?!\d)/);
                const heading = block.querySelector('.headingArea');
                if (match && heading) {
                    addBanner(heading, match[1], sources);
                    addAddress(heading, block, match[1]);
                }
            }
        } else {
            const orderId = new URLSearchParams(location.search).get('order_id');
            const host = document.getElementById('popup');
            if (host && orderRE.test(orderId || '')) {
                addBanner(host, orderId, sources);
                addAddress(host, host, orderId);
            }
        }
    }

    const update = isList ? () => collect() : render;
    let queued = false;
    new MutationObserver(() => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => { queued = false; update(); });
    }).observe(document, { childList: true, subtree: true, characterData: true });
    document.addEventListener('DOMContentLoaded', update);
    if (isList) {
        document.addEventListener('pointerdown', () => collect(), true);
        document.addEventListener('click', () => collect(), true);
    } else {
        window.addEventListener('beforeprint', render);
        window.addEventListener('focus', render);
        window.addEventListener('load', render);
        const nativePrint = window.print;
        window.print = function (...args) { render(); return nativePrint.apply(this, args); };
    }
    update();
})();
