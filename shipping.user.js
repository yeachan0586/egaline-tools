// ==UserScript==
// @name         카페24 배송완료·배송보류 상품명 빨간 취소선 (인쇄 포함)
// @namespace    local.cafe24.order-tools
// @version      1.2.1
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/shipping.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/shipping.user.js
// @description  주문상세와 인쇄용 주문상세에서 배송완료·배송보류 상품명에 빨간 취소선을 표시합니다.
// @match        https://art3426.cafe24.com/admin/php/shop*/s_new/order_detail.php*
// @match        https://art3426.cafe24.com/admin/php/shop*/s_new/order_print.php*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const marker = 'c24-delivered-product-title';
    const styleId = 'c24-delivered-product-title-style';
    const compact = value => (value || '').replace(/\s+/g, '');
    const strikeStatuses = new Set(['배송완료', '배송보류']);
    const isProductHeading = cell => cell && /^상품(?:명)?(?:\/옵션)?$/.test(compact(cell.textContent));
    let pending = false;
    let scanning = false;

    function addStyle() {
        if (document.getElementById(styleId) || !document.documentElement) return;
        const style = document.createElement('style');
        style.id = styleId;
        // Text decoration prints without enabling background graphics.
        // Keep the original text color; only the strike-through is red.
        style.textContent = `
            .${marker} {
                text-decoration-line: line-through !important;
                text-decoration-style: solid !important;
                text-decoration-color: #e00000 !important;
                text-decoration-thickness: 1.5px !important;
                -webkit-print-color-adjust: exact !important;
                print-color-adjust: exact !important;
            }
            @media print {
                .${marker} {
                    text-decoration-line: line-through !important;
                    text-decoration-color: #e00000 !important;
                    -webkit-print-color-adjust: exact !important;
                    print-color-adjust: exact !important;
                }
            }
        `;
        (document.head || document.documentElement).appendChild(style);
    }

    // Resolve real column positions, including shared rowspan cells.
    function rowsWithColumns(table) {
        let section = null;
        let spans = [];
        return Array.from(table.rows, row => {
            if (section !== row.parentElement) {
                section = row.parentElement;
                spans = [];
            }
            const columns = [];
            spans.forEach((span, index) => {
                if (span && span.remaining > 0) {
                    columns[index] = span.cell;
                    span.remaining -= 1;
                }
            });
            let index = 0;
            Array.from(row.cells).forEach(cell => {
                while (columns[index]) index += 1;
                for (let offset = 0; offset < cell.colSpan; offset += 1) {
                    columns[index + offset] = cell;
                    if (cell.rowSpan > 1) {
                        spans[index + offset] = { cell, remaining: cell.rowSpan - 1 };
                    }
                }
                index += cell.colSpan;
            });
            return { row, columns };
        });
    }

    function shouldStrike(cell) {
        const historyLink = Array.from(cell.querySelectorAll('a')).find(link =>
            (link.getAttribute('href') || '').endsWith('#ordHistory')
        );
        if (historyLink) return strikeStatuses.has(compact(historyLink.textContent));

        // The print template uses plain text rather than a status link.
        const copy = cell.cloneNode(true);
        copy.querySelectorAll('select, input, button, script, style, [hidden], .displaynone, [aria-hidden="true"]')
            .forEach(node => node.remove());
        copy.querySelectorAll('a').forEach(link => {
            if (compact(link.textContent) === '상태변경') link.remove();
        });
        return strikeStatuses.has(compact(copy.textContent));
    }

    function markTitle(cell) {
        if (cell.querySelector('.' + marker)) return;
        // In the administrator screen the product title is a text link.
        // In the print template it is the first text before options/codes.
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT, {
            acceptNode(node) {
                if (!compact(node.nodeValue)) return NodeFilter.FILTER_REJECT;
                if (node.parentElement.closest('ul, ol, script, style, select, button, [hidden], .displaynone')) {
                    return NodeFilter.FILTER_REJECT;
                }
                return NodeFilter.FILTER_ACCEPT;
            }
        });
        const firstText = walker.nextNode();
        if (!firstText) return;
        const titleLink = firstText.parentElement.closest('a');
        if (titleLink && cell.contains(titleLink)) {
            // Wrap text only, preserving the product link and thumbnail.
            const titleWalker = document.createTreeWalker(titleLink, NodeFilter.SHOW_TEXT);
            const titleNodes = [];
            while (titleWalker.nextNode()) {
                if (compact(titleWalker.currentNode.nodeValue)) titleNodes.push(titleWalker.currentNode);
            }
            titleNodes.forEach(wrapText);
        } else {
            wrapText(firstText);
        }
    }

    function wrapText(node) {
        const span = document.createElement('span');
        span.className = marker;
        node.replaceWith(span);
        span.appendChild(node);
    }

    function unmarkTitle(cell) {
        cell.querySelectorAll('.' + marker).forEach(span => {
            span.replaceWith(...span.childNodes);
        });
    }

    function apply() {
        if (scanning || !document.documentElement) return;
        scanning = true;
        observer.disconnect();
        try {
            addStyle();
            document.querySelectorAll('table').forEach(table => {
                const rows = rowsWithColumns(table);
                const header = rows.find(({ columns }) =>
                    columns.some(cell => cell && cell.tagName === 'TH' && isProductHeading(cell)) &&
                    columns.some(cell => cell && compact(cell.textContent) === '주문상태')
                );
                if (!header) return;
                const nameIndex = header.columns.findIndex(isProductHeading);
                const statusIndex = header.columns.findIndex(cell => cell && compact(cell.textContent) === '주문상태');
                rows.forEach(({ row, columns }) => {
                    // Some print layouts omit per-item order numbers. Identify product
                    // rows by their own name/status cells instead of requiring an ID.
                    if (row === header.row) return;
                    const titleCell = columns[nameIndex];
                    const statusCell = columns[statusIndex];
                    if (!titleCell || !statusCell || titleCell === statusCell ||
                        titleCell.tagName !== 'TD' || statusCell.tagName !== 'TD' ||
                        titleCell.colSpan !== 1 || statusCell.colSpan !== 1 ||
                        !compact(titleCell.textContent)) return;
                    if (shouldStrike(statusCell)) markTitle(titleCell);
                    else unmarkTitle(titleCell);
                });
            });
        } finally {
            scanning = false;
            observer.observe(document.documentElement, { childList: true, characterData: true, subtree: true });
        }
    }

    // Microtask scheduling also works while a popup is in the background.
    const observer = new MutationObserver(() => {
        if (pending) return;
        pending = true;
        queueMicrotask(() => {
            pending = false;
            apply();
        });
    });

    window.addEventListener('beforeprint', apply, true);
    window.addEventListener('pageshow', apply);
    document.addEventListener('DOMContentLoaded', apply, { once: true });
    const printMedia = window.matchMedia('print');
    printMedia.addEventListener('change', event => {
        if (event.matches) apply();
    });
    if (document.documentElement) apply();
    else observer.observe(document, { childList: true, subtree: true });
}());
