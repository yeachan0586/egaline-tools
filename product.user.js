// ==UserScript==
// @name         이가라인 | 이카운트 → 카페24 상품등록
// @namespace    local.egaline.ecount.cafe24
// @version      2.7.4
// @updateURL    https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/product.user.js
// @downloadURL  https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/product.user.js
// @description  거래처별 미오픈 자동 일괄등록, 수동 등록, 상품 검토·선택 항목 일괄 수정, 카테고리 확인·복사
// @match        https://*.ecount.com/ec56/view/erp*
// @match        https://art3426.cafe24.com/disp/admin/shop1/product/*
// @match        https://art3426.cafe24.com/disp/admin/shop1/promotion/benefitlist*
// @grant        unsafeWindow
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_xmlhttpRequest
// @connect      art3426.cafe24.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
  'use strict';
  const KEY = 'egaline.product.v25', TTL = 30 * 60 * 1000;
  const shop = 'https://art3426.cafe24.com/disp/admin/shop1/product/';
  const grades = [...'ABCDE'];
  const qs = (s, root = document) => root.querySelector(s);
  const all = (s, root = document) => Array.from(root.querySelectorAll(s));
  const shown = e => !!e && !!e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const clean = x => String(x ?? '').replace(/\s+/g, ' ').trim();
  const raw = e => clean(e?.innerText ?? e?.textContent);
  const norm = x => clean(x).replace(/\s/g,'');
  const fmt = n => n.toLocaleString('ko-KR');
  function ensure(ok, msg) { if (!ok) throw new Error(msg); }
  function num(x, label) {
    const v = clean(x);
    ensure(/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.0+)?$/.test(v), label+' 숫자를 확인하세요.');
    const n = Number(v.replaceAll(',',''));
    ensure(Number.isSafeInteger(n) && n>0 && n<=9999999999, label+' 범위를 확인하세요.');
    return n;
  }
  // 검토와 등록에서 공통으로 쓰는 상품 정보만 해석한다.
  function purchaseFields(row) {
    const full = clean(row['품목명(규격)']);
    const m = full.match(/^(\[([\d,]+)\]\s*.+?)\s*\[\s*(\d+)\s*(?:[*x×]\s*(\d+)\s*=\s*(\d+))?\s*(EA)?\s*\]$/i);
    ensure(m, '품목명에서 [소비자가]상품명 [24*4=96EA] 또는 [80] 형식을 확인하세요.');
    const [ , title, price, a, b, total ] = m;
    const inner = num(a,'인박스');
    if (b) ensure(inner*num(b,'박스 수')===num(total,'아웃박스'),'박스 곱셈과 합계가 다릅니다.');
    const code = clean(row.품목코드), box = clean(row.박스바코드);
    ensure(/^[\w.-]{1,40}$/.test(code),'품목코드를 확인하세요.');
    const pos = clean(row.제품위치).replace(/^#+\s*/,'');
    const vendor = clean(row.거래처명);
    ensure(vendor,'거래처명이 비어 있습니다.');
    const hints = {};
    for (const g of grades) {
      const v = clean(row['단가'+g]);
      if (v && v!=='-') hints[g]=num(v, '단가'+g+' ['+v+']');
    }
    return {code,baseTitle:clean(title),price:num(price,'소비자가'),box,pos,vendor,hints,
      supplyName:box+(pos?'#'+pos:''),inner:b?inner+'EA':'1EA',
      outer:b ? a+'*'+b+'='+total+(m[6]?'EA':'') : '1*'+inner+'='+inner+'EA'};
  }
  function parsePurchase(row) {
    const fields=purchaseFields(row);
    ensure(Object.hasOwn(row,'적요'),'적요 열을 확인하세요.');
    const {baseTitle}=fields,memo=!!clean(row.적요);
    return {...fields,memo,title:baseTitle+(memo && !baseTitle.endsWith('적요확인요망')?' 적요확인요망':''),
      stock:num(row.수량,'수량(재고) ['+clean(row.수량)+']'),doc:clean(row['일자-No.'])};
  }
  function specialRates(item, rows) {
    const rates = {};
    for (const r of rows) {
      if (clean(r.품목코드)!==item.code) continue;
      const g = norm(r.특별단가그룹명).match(/^([A-E])등급$/)?.[1];
      if (!g) continue;
      ensure(!rates[g],g+'등급이 중복되었습니다.');
      ensure(clean(r.Vat포함여부)==='포함',g+'등급의 VAT 포함 여부를 확인하세요.');
      const p = num(r.적용단가,g+' 특별단가');
      ensure(p<=item.price,g+' 단가가 소비자가보다 큽니다.');
      ensure(!item.hints[g] || item.hints[g]===p,g+' 단가가 구매현황과 다릅니다. 두 화면을 다시 조회하세요.');
      rates[g]={p, supply:100*p/item.price, discount:100*(item.price-p)/item.price};
    }
    const absent = grades.filter(g=>!rates[g]);
    ensure(!absent.length,'품목 '+item.code+'의 '+absent.join(', ')+'등급을 찾지 못했습니다. 전체 결과를 확인하세요.');
    return rates;
  }
  // 혜택명 끝에 관리용 문자가 붙어도 공급률, 할인율, 회원 구분은 모두 일치해야 한다.
  function rateMatch(label, item) {
    const m=norm(label).match(/^([A-E])등급(\d+(?:\.\d+)?)%공급\((\d+(?:\.\d+)?)%할인\)/);
    if (!m) return null;
    const r=item.rates?.[m[1]];
    if (!r || Math.abs(+m[2]-r.supply)>1e-8 || Math.abs(+m[3]-r.discount)>1e-8) return null;
    return m[1];
  }
  function readJob() {
    const j=GM_getValue(KEY,null);
    if (!j) return null;
    if (!j.until || j.until<=Date.now()) { GM_deleteValue(KEY); return null; }
    return j;
  }
  function same(j) {
    const now = readJob();
    ensure(now && now.id===j.id && now.step===j.step && now.scan?.token===j.scan?.token,'선택 품목 또는 진행 단계가 변경되었습니다. 패널을 다시 확인하세요.');
    permit(now);return now;
  }
  function update(j, changes) {
    const next={...same(j),...changes};
    GM_setValue(KEY,next);
    return next;
  }
  function erpGrid(forReview=false) {
    for (const table of all('table.table-list').filter(shown)) {
      const headers=Array.from(table.tHead?.rows[0]?.cells || [],c=>norm(c.textContent).replace(/[^\w가-힣()[\].-]/g,''));
      const buyFields=['품목명(규격)','품목코드','박스바코드','제품위치','거래처명'];
      const purchase=buyFields.every(h=>headers.includes(h))&&(forReview||headers.includes('수량'));
      if(forReview)for(const [i,h] of headers.entries())if(/^vat포함여부$/i.test(h))headers[i]='Vat포함여부';
      const price=['품목코드','특별단가그룹명','적용단가','Vat포함여부'].every(h=>headers.includes(h));
      if (!purchase && !price) continue;
      const trs=all('tbody > tr',table).filter(r=>shown(r)&&r.cells.length===headers.length);
      const cols=headers.map((h,i)=>[h,i]).filter(([h])=>!forReview||!purchase||buyFields.includes(h)||/^단가[A-E]$/.test(h));
      const rows=trs.map(r=>Object.fromEntries(cols.map(([h,i])=>[h,clean(r.cells[i].textContent)])));
      return {type:purchase?'buy':'rate',rows,headers,cells:trs.map(r=>r.cells[headers.indexOf('품목명(규격)')])};
    }
    return null;
  }
  const path=location.pathname.toLowerCase(), url=new URL(location.href);
  const isERP=location.hostname.endsWith('.ecount.com');
  const page = isERP ? 'erp' : path.endsWith('/productmanage') ? 'list' :
    path.endsWith('/productregister') && !url.search && !url.searchParams.has('product_no') ? 'new' :
    path.endsWith('/promotion/benefitlist') && url.searchParams.get('type')==='popup' ? 'popup' : '';

  function queryURL(item, mode) {
    const u=new URL('productmanage',shop);
    u.search=new URLSearchParams({'eField[]':mode,'eValue[]':mode==='ma_product_code'?item.code:(item.baseTitle||item.title),
      date_type:'-1',display:'A',selling:'A',product_type:'all',category:'0',bIsSearchClickAction:'T'});
    return u.href;
  }
  function result(item,mode) {
    const filters=new URL(queryURL(item,mode)).searchParams;
    if ([...filters].some(([k,v])=>url.searchParams.get(k)!==v) ||
        [...url.searchParams.keys()].some(k=>!filters.has(k)||url.searchParams.getAll(k).length!==1)) return 'other';
    const table=all('table.eChkColor').find(t=>shown(t)&&raw(t).includes('상품코드')&&raw(t).includes('상품명'));
    if (!table || qs('select.eSearch')?.value!==mode || qs('input.eSearchText')?.value!==filters.get('eValue[]') ||
        !qs('a.btnDate.selected[period="-1"]')) return 'unknown';
    if(qs('a.eProductDetail._product_code',table)) return 'found';
    return raw(table).includes('검색된 상품 내역이 없습니다.') ? 'empty' : 'unknown';
  }
  function setField(e,value) {
    ensure(e && !e.disabled && !e.readOnly,'입력할 수 없는 항목입니다.');
    const proto=e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    e.focus();
    Object.getOwnPropertyDescriptor(proto,'value').set.call(e,String(value));
    for (const type of ['input','change']) e.dispatchEvent(new Event(type,{bubbles:true}));
    e.blur();
  }
  function inputCode(e,code){
    ensure(e&&!e.readOnly&&!e.disabled,'품목 검색창을 사용할 수 없습니다.');
    e.click();e.focus();
    let inserted=false;
    if(document.activeElement===e && typeof document.execCommand==='function'){
      try{e.select();if(document.activeElement===e)inserted=document.execCommand('insertText',false,code);}catch{}
    }
    if(!inserted){
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,code);
      e.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:code}));
    }
    ensure(e.value===code,'검색창 코드 입력을 확인하세요.');
    const k=code.slice(-1);
    e.dispatchEvent(new KeyboardEvent('keyup',{key:k,code:/\d/.test(k)?'Digit'+k:'',keyCode:k.charCodeAt(0),which:k.charCodeAt(0),bubbles:true}));
  }
  function quickCodeSearch(e,code){
    inputCode(e,code);
    for(const type of ['keydown','keypress','keyup']) e.dispatchEvent(new KeyboardEvent(type,
      {key:'Enter',code:'Enter',which:13,keyCode:13,bubbles:true,cancelable:true}));
  }
  function runSearch(item) {
    same(item);
    const e=all('input.title-simple-search').find(shown);
    ensure(e,'특별단가 품목별 화면의 빠른 검색창을 확인하세요.');
    quickCodeSearch(e,item.rateCode||item.code);
    return '조회 후 A~E 대조를 누르세요. 화면이 바뀌지 않으면 검색창에서 Enter를 누르세요.';
  }

  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

  const NEW='신제품', OLD='재입고', REVIEW='확인 필요', DONE='등록 확인', SKIP='건너뜀';
  const codeOK=c=>/^[\w.-]{1,40}$/.test(c);
  const vendorRows=(grid,vendor)=>grid?.rows.filter(r=>r.거래처명===vendor) || [];
  const sourceFields=['일자-No.','품목코드','거래처명','품목명(규격)','수량','적요','박스바코드','제품위치',...grades.map(g=>'단가'+g)];
  // 수량과 단가의 정상적인 표시 형식만 통일한다. 바코드의 앞자리 0은 그대로 유지한다.
  function sourceValue(r,field){
    const value=r[field];
    if(field==='적요')return !!clean(value);
    if(field==='수량'||/^단가[A-E]$/.test(field)){
      const v=clean(value);
      if(/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.0+)?$/.test(v))return v.replaceAll(',','').replace(/\.0+$/,'');
    }
    return value;
  }
  const keyFor=r=>JSON.stringify(sourceFields.map(field=>sourceValue(r,field)));
  const sortedKeys=rows=>JSON.stringify(rows.map(keyFor).sort());
  function checkFirstProduct(batch,options){
    // 미리보기에서 사용자가 확인한 코드가 기준이다. 행 순서 외에 값이 바뀌면 진행하지 않는다.
    const index=batch.batch.findIndex(x=>x.code===options.first);
    const first=batch.batch[index], label=batch.vendor+' 첫 번째 상품 '+options.first;
    ensure(first,label+' · 이 거래처의 구매현황에서 사라졌습니다. 거래처를 다시 선택하세요.');
    ensure(first.keys.length===1,label+' · 같은 거래처에서 바코드가 '+first.keys.length+'행에 중복됩니다.');
    ensure(first.item,label+' · '+(first.reason||'구매현황 입력값을 확인하세요.'));
    if(first.keys[0]!==options.firstKey){
      const before=JSON.parse(options.firstKey),now=JSON.parse(first.keys[0]);
      const changed=sourceFields.filter((_,i)=>before[i]!==now[i]);
      throw new Error(label+' · '+changed.join(', ')+' 값이 변경됐습니다. 거래처를 다시 선택하세요.');
    }
    ensure(JSON.stringify(batch.batch.flatMap(x=>x.keys).sort())===options.sourceKeys,
      label+' · 거래처의 상품 목록 또는 입력값이 변경됐습니다. 거래처를 다시 선택하세요.');
    if(index>0){batch.batch.splice(index,1);batch.batch.unshift(first);}
    delete options.firstKey;delete options.sourceKeys;
  }
  const active=j=>j?.batch?.find(x=>x.code===j.code);
  function onlyNew(j) {
    const now=same(j), a=active(now);
    ensure(a && a.status===NEW && a.item && !now.scan && now.vendor===a.item.vendor &&
      j.code===now.code && j.title===a.item.title,'등록 대상 신제품이 아닙니다. 구매현황을 다시 확인하세요.');
    return now;
  }
  function makeBatch(grid,vendor) {
    const map=new Map();
    for(const r of vendorRows(grid,vendor)) {
      const c=r.품목코드;
      if(map.has(c)) {
        const x=map.get(c); x.keys.push(keyFor(r)); x.reason='거래처 안에 같은 바코드가 여러 행입니다.';x.item=null;
        continue;
      }
      const x={code:c,keys:[keyFor(r)],label:r['품목명(규격)'],status:'대기'};
      if(!codeOK(c)) {x.reason='품목코드를 확인하세요.';x.status=REVIEW;}
      else try { x.item=parsePurchase(r); } catch(e){x.reason=e.message;}
      map.set(c,x);
    }
    const batch=[...map.values()];
    ensure(vendor && batch.length,'거래처를 선택하세요.');
    return {batch,vendor,until:Date.now()+TTL,id:crypto.randomUUID(),step:'ready'};
  }
  const counts=j=>[NEW,OLD,REVIEW,DONE,SKIP].map(flag=>[flag,j.batch.filter(x=>x.status===flag).length])
    .filter(([flag,n])=>n||flag===NEW||flag===OLD).map(([flag,n])=>flag+' '+n).join('  ·  ');
  // 기준은 이번 거래처 작업의 품목명 앞 소비자가다. 참조로 받은 단가는 새 원본으로 승격하지 않는다.
  function sameBand(item,other){
    return !!other && item.vendor===other.vendor && item.price===other.price;
  }
  const fullHints=x=>x && grades.every(g=>Number.isSafeInteger(x.hints[g])&&x.hints[g]>0);
  function groupRate(j,visibleRows=null){
    const group=j.batch.filter(x=>sameBand(j,x.item));
    if(j.options?.sheet && j.options?.sheetRefs){
      for(const ref of j.options.sheetRefs)if(sameBand(j,ref.item))group.push(ref);
    }
    const direct=[],problems=[];
    for(const x of group){
      const item=x.item;
      let rates,source;
      try{
        if(j.options?.sheet && x.sheet){
          rates=specialRates(item,x.sheet);source='특별단가표 '+j.options.sheet;
        }else if(x.confirmedRates){
          rates=x.confirmedRates;source=x.lookup;
        }else if(visibleRows?.has(x.code)){
          rates=specialRates(item,visibleRows.get(x.code));source='품목별 일괄 대조';
        }else if(!j.options?.sheet && j.options?.hints && fullHints(item)){
          rates={};source='구매현황 A~E';
          for(const g of grades){
            const p=item.hints[g];ensure(p<=item.price,g+' 단가가 소비자가보다 큽니다.');
            rates[g]={p,supply:100*p/item.price,discount:100*(item.price-p)/item.price};
          }
        }
      }catch(e){
        if(x.code===j.code)throw e;
        problems.push(x.code);continue;
      }
      if(rates)direct.push({code:x.code,rates,source});
    }
    const own=direct.find(d=>d.code===j.code);
    if(own)return own;
    if(!direct.length)return null;
    const ref=direct[0];
    ensure(!problems.length && direct.every(d=>grades.every(g=>d.rates[g].p===ref.rates[g].p)),
      '같은 거래처·소비자가의 기준 단가가 서로 달라 공유 보류');
    for(const g of grades)ensure(!j.hints[g]||j.hints[g]===ref.rates[g].p,
      g+'등급 구매현황 단가와 동일가 기준 단가가 다릅니다.');
    return {...ref,source:'동일가 공유 · '+ref.code+' ('+ref.source+')'};
  }
  function noteRates(j,choice){
    const x=active(j);
    if(choice.code===j.code)x.confirmedRates=choice.rates;
    x.lookup=choice.source;
    x.prices=grades.map(g=>g+' '+choice.rates[g].p).join(' / ');
    return choice.rates;
  }
  function advance(j) {
    const next=j.batch.find(x=>x.status===NEW && x.item);
    const root={vendor:j.vendor,batch:j.batch,until:Date.now()+TTL,id:crypto.randomUUID()};
    if(!next)return {...root,step:'ready'};
    const picked={...root,...next.item,step:'picked'};
    try{
      const choice=groupRate(picked);
      if(choice)return {...picked,rates:noteRates(picked,choice),step:'priced',notice:choice.source};
    }catch{}
    return picked;
  }
  // 사전 조회는 독립된 키를 사용한다. 등록 단계의 최종 조회는 직렬로 처리한다.
  // 검색어 부분 일치, 로그인 풀림, 결과 미확정은 모두 등록 대상에서 제외한다.
  let workerHandle;
  const readSlot=/^#ec24read-([a-f0-9-]{36})$/.exec(url.hash)?.[1];
  const slotKey=id=>KEY+'.read.'+id;
  function workerURL(j) {
    const s=j.scan,x=j.batch[s.index];
    return (s.detail || queryURL(s.purpose==='name'?x.item:x,s.purpose==='name'?'product_name':'ma_product_code'))+
      (j.slot?'#ec24read-'+j.slot:'#ec24scan-'+s.token);
  }
  function startScan(j,purpose,detail=null) {
    if(purpose!=='batch') onlyNew(j);
    const index=purpose==='batch'?j.batch.findIndex(x=>x.status==='대기'):j.batch.findIndex(x=>x.code===j.code);
    const next={...j,approved:0,notice:'',until:Date.now()+TTL};
    if(index<0) {GM_setValue(KEY,next);return;}
    next.scan={index,purpose,detail,token:crypto.randomUUID(),time:Date.now()};
    GM_setValue(KEY,next);
    try {
      workerHandle=GM_openInTab(workerURL(next),{active:false,insert:true,setParent:true});
    } catch(e) {
      delete next.scan;GM_setValue(KEY,next);throw new Error('카페24 조회 탭을 열 수 없습니다. Tampermonkey 권한과 로그인을 확인하세요.');
    }
  }
  function scanLive(token) {
    if(readSlot){
      const task=GM_getValue(slotKey(readSlot),null);
      if(!task || task.slot!==token || task.answer || task.deadline<Date.now())return null;
      try{live(task.run,task.id);return task;}catch{return null;}
    }
    const j=readJob();
    if(j?.scan?.token!==token)return null;
    try{permit(j);return j;}catch{return null;}
  }
  function moveWorker(j,extra) {
    if(j.slot){
      if(!scanLive(j.slot))return;
      j.scan={...j.scan,...extra};
      GM_setValue(slotKey(j.slot),j);
      location.replace(workerURL(j));return;
    }
    j.scan={...j.scan,...extra,token:crypto.randomUUID(),time:Date.now()};
    GM_setValue(KEY,j);
    location.replace(workerURL(j));
  }
  function finishLookup(token,flag,reason='') {
    let j=scanLive(token);if(!j)return;
    if(j.slot){
      GM_setValue(slotKey(j.slot),{...j,answer:{flag,reason}});
      return;
    }
    const s=j.scan,x=j.batch[s.index], purpose=s.purpose;
    if(purpose==='name') {
      if(flag!==NEW) {x.status=REVIEW;x.reason=reason||'같은 상품명 검색 결과 있음';}
    } else if(purpose==='audit'){
      j.audit={status:flag,reason};
    } else if(purpose==='batch') {
      x.status=flag;
      if(reason) x.reason=reason;
      const index=j.batch.findIndex(a=>a.status==='대기');
      if(index>=0) return moveWorker(j,{index,detail:null,more:[]});
      j.notice='바코드 조회 완료 · '+counts(j);
    } else if(purpose==='before') {
      if(flag===NEW) {j.approved=Date.now();j.notice='검증 완료 · 90초 안에 상품등록을 한 번 누르세요.';}
      else {
        x.status=flag; x.reason=reason;
        j.notice='저장 차단 · '+flag+' '+reason+' 미저장 양식을 닫고 다음 품목으로 이동하세요.';
      }
    } else if(purpose==='after') {
      if(flag===OLD) {
        x.status=DONE;j=advance(j);j.notice='자체 상품코드 등록 확인. '+(j.code?'다음 신제품을 조회하세요.':'처리가 끝났습니다.');
      } else j.notice='저장된 코드를 확인하지 못했습니다. 상품목록에서 확인 후 다시 조회하세요.';
    }
    delete j.scan; GM_setValue(KEY,j);
  }
  async function runWorker() {
    const token=readSlot||url.hash.slice('#ec24scan-'.length);
    let j=scanLive(token);
    for(let i=0;i<12&&!j;i++){await wait(180);j=scanLive(token);}
    if(!j)return;
    const target=new URL(workerURL(j));
    if(target.origin!==url.origin || target.pathname.toLowerCase()!==path ||
       target.hash!==url.hash || target.searchParams.toString()!==url.searchParams.toString())return;
    const s=j.scan, x=j.batch[s.index];
    const unknown=why=>finishLookup(token,REVIEW,why);
    try {
      if(document.readyState==='loading') await new Promise(resolve=>document.addEventListener('DOMContentLoaded',resolve,{once:true}));
      if(s.detail) {
        for(let i=0;i<40&&!shown(qs('#ma_product_code'));i++) await wait(150);
        const e=qs('#ma_product_code');
        if(!shown(e)||!url.searchParams.get('product_no'))return unknown('상세 코드 미확인');
        if(clean(e.value)===x.code) {
          if(s.purpose==='audit'){
            for(let i=0;i<25 && (promoRows().length<5 || !defaults.every(hasCat) || !soldOutChecked());i++)await wait(200);
            const current=scanLive(token);if(!current)return;
            current.audit=auditDetail(current);delete current.scan;GM_setValue(KEY,current);return;
          }
          return finishLookup(token,OLD);
        }
        if(s.more?.length && scanLive(token))return moveWorker(j,{detail:s.more.shift(),more:s.more});
        return unknown('부분 일치만 확인됨');
      }
      let state;
      const mode=s.purpose==='name'?'product_name':'ma_product_code',subject=s.purpose==='name'?x.item:x;
      for(let i=0;i<50;i++){
        state=result(subject,mode);
        if(state==='found'||state==='empty')break;
        await wait(150);
      }
      if(!scanLive(token))return;
      if(state==='empty' && result(subject,mode)==='empty')return finishLookup(token,NEW);
      if(state!=='found')return unknown('검색 조건 또는 결과 미확인');
      if(s.purpose==='name')return unknown('동일·유사 상품명 검색 결과 있음');
      const links=all('table.eChkColor a.eProductDetail._product_code').filter(shown);
      for(const link of links) {
        const table=link.closest('table');
        const idx=Array.from(table.tHead?.rows[0]?.cells||[]).findIndex(c=>norm(raw(c))==='자체상품코드');
        if(s.purpose!=='audit' && idx>=0 && raw(link.closest('tr').cells[idx])===x.code)return finishLookup(token,OLD);
      }
      const details=[...new Set(links.map(a=>a.href).filter(h=>{
        const u=new URL(h);
        return u.origin===url.origin && u.pathname.toLowerCase()==='/disp/admin/shop1/product/productregister' &&
          /^\d+$/.test(u.searchParams.get('product_no')||'') && !u.hash;
      }))].slice(0,4);
      if(!details.length)return unknown('상세 링크 미확인');
      moveWorker(j,{detail:details.shift(),more:details});
    } catch { if(scanLive(token))unknown('조회 오류'); }
  }


  // 가상 요소로 표시하므로 표의 textContent, 전표 데이터와 셀 값은 바뀌지 않는다.
  if(isERP) {
    const css=document.createElement('style');
    css.textContent='td[data-ec24-status]::before{content:attr(data-ec24-status);display:inline-block;padding:1px 5px;margin:0 4px 1px 0;border-radius:4px;font:700 11px/17px "Malgun Gothic",sans-serif;color:#794908;background:#fff0c6;white-space:nowrap}td[data-ec24-status="신상품"]::before,td[data-ec24-status="신제품"]::before{color:#066145;background:#d4f6e6}td[data-ec24-status="재입고"]::before{color:#164da2;background:#dbeaff}';
    document.head.append(css);
  }
  // 단순 조회는 구매현황 탭 메모리에만 보관한다. 등록 대기열 및 특별단가와 무관하다.
  let simpleLookup=null;
  const simpleKey=g=>g?.type==='buy'?JSON.stringify(g.rows.map(r=>[r.거래처명,r.품목코드])):'';
  function simpleControls(list){
    const scope=el('select','');
    scope.setAttribute('aria-label','단순 조회 범위');
    for(const [v,label] of [['one','선택 거래처만 조회'],['all','전체 거래처 조회']]){
      el('option',label,'',scope).value=v;
    }
    const go=el('button','신상품,재입고 단순 조회','minor');
    const info=el('p','품목코드만 대조합니다. 상품은 등록하지 않습니다.','small');
    const clear=el('button','조회 표시 지우기','minor');
    go.type=clear.type='button';clear.hidden=true;
    const reset=()=>{
      simpleLookup=null;
      paint(erpGrid(),readJob());
      info.textContent='품목코드만 대조합니다. 상품은 등록하지 않습니다.';
      clear.hidden=true;go.disabled=false;
    };
    list.addEventListener('change',reset);
    scope.onchange=reset;clear.onclick=reset;
    go.onclick=async()=>{
      if(busy||go.disabled)return;
      const grid=erpGrid(),vendor=scope.value==='all'?'':list.value;
      if(grid?.type!=='buy'||readJob()||(!vendor&&scope.value!=='all')){
        info.textContent='구매현황과 선택 거래처를 확인하세요.';return;
      }
      const rows=grid.rows.filter(r=>(!vendor||vendor===r.거래처명) && (r.품목코드||r.거래처명));
      const codes=[...new Set(rows.map(r=>r.품목코드))];
      reset();
      if(!codes.length){info.textContent='조회할 품목이 없습니다.';return;}
      const run=simpleLookup={vendor,key:simpleKey(grid),flags:new Map()};
      const counter=newStats();
      let cursor=0,error='',timer;
      go.disabled=true;clear.hidden=false;clear.textContent='조회 중지 및 표시 지우기';
      const valid=()=>ensure(simpleLookup===run && !readJob(),'단순 조회 종료');
      function draw(done){
        if(simpleLookup!==run)return;
        const live=erpGrid(),job=readJob();
        paint(live,job);
        if(simpleLookup!==run){go.disabled=false;clear.hidden=true;info.textContent='목록이 바뀌어 조회를 종료했습니다.';return;}
        const counts={'신상품':0,[OLD]:0,[REVIEW]:0};
        for(const flag of run.flags.values())counts[flag]++;
        info.textContent=(vendor||'전체 거래처')+' · '+run.flags.size+'/'+codes.length+'개 코드 · 신상품 '+counts.신상품+
          ' · 재입고 '+counts[OLD]+' · 확인 필요 '+counts[REVIEW]+(error?' · '+error:'');
        if(done){clear.textContent='조회 표시 지우기';go.disabled=false;}
      }
      async function lookup(){
        while(simpleLookup===run && !error && cursor<codes.length){
          const code=codes[cursor++];
          let flag=REVIEW;
          try{
            valid();
            if(codeOK(code)){
              const result=await quickRead({code},'simple',valid,counter);
              if(result?.flag===OLD)flag=OLD;
              if(result?.flag===NEW)flag='신상품';
            }
          }catch(err){error=err.message;}
          if(simpleLookup!==run)return;
          run.flags.set(code,flag);
          if(!timer)timer=setTimeout(()=>{timer=null;draw(false);},100);
        }
      }
      draw(false);
      await Promise.all(Array.from({length:Math.min(codes.length,4)},lookup));
      clearTimeout(timer);
      if(simpleLookup!==run)return;
      for(const code of codes)if(!run.flags.has(code))run.flags.set(code,REVIEW);
      draw(true);
    };
  }


  function paint(grid,j) {
    const selected=new Map();
    if(simpleLookup && (j || simpleKey(grid)!==simpleLookup.key))simpleLookup=null;
    if(simpleLookup){
      const {vendor,flags}=simpleLookup;
      grid.rows.forEach((r,i)=>{
        if((vendor && r.거래처명!==vendor) || (!r.품목코드&&!r.거래처명))return;
        const flag=flags.get(r.품목코드);
        if(flag)selected.set(grid.cells[i],flag);
      });
    }
    if(grid?.type==='buy' && j?.batch){
      const flags=new Map(j.batch.flatMap(x=>x.keys.map(k=>[k,x.status])));
      grid.rows.forEach((r,i)=>{
        const f=flags.get(keyFor(r));
        if(f)selected.set(grid.cells[i],f);
      });
    }
    for(const td of all('td[data-ec24-status]'))if(!selected.has(td))td.removeAttribute('data-ec24-status');
    for(const [td,f] of selected)if(td.getAttribute('data-ec24-status')!==f)td.setAttribute('data-ec24-status',f);
  }

  const field=n=>qs('[name="'+n+'"]');
  const switches=()=>all('input[type=checkbox][name^="is_display["],input[type=checkbox][name^="selling_status["]');
  function expected(j) {
    return {'product_name[1]':j.title, ma_product_code:j.code, purchase_prd_name:j.supplyName,
      'add_option_value[custom_option5]':j.box, 'add_option_value[custom_option2]':j.outer,
      'add_option_value[custom_option3]':j.inner, product_tag:j.vendor, product_buy:j.price,
      'product_custom[1]':j.price, 'product_custom[3]':j.price,
      'product_price[1]':j.price, 'product_price[3]':j.price, buy_unit:1, sp_stock_number:j.stock};
  }


  // 가격은 품목명 첫 대괄호의 정수만 사용한다. 그 밖의 가격 항목은 카페24에 맡긴다.
  const integers=[
    ['product_buy','공급가'],['product_custom[1]','소비자가(기본몰)'],['product_custom[3]','소비자가(이가라인몰)'],
    ['product_price[1]','판매가(기본몰)'],['product_price[3]','판매가(이가라인몰)'],
    ['buy_unit','구매 주문단위'],['sp_stock_number','재고수량']
  ];
  const wholeNumber=(v,label)=>{
    const text=String(v??'').trim();
    ensure(/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.0+)?$/.test(text),label+' 정수 아님 ['+(text.slice(0,30)||'공란')+']');
    const value=Number(text.replaceAll(',',''));
    ensure(Number.isSafeInteger(value) && value>=0 && value<=2147483647,label+' 허용 범위 초과');
    return String(value);
  };
  function integerInput(e,value,label,single=false) {
    ensure(e && !e.disabled && !e.readOnly && shown(e),label+' 입력란이 비활성입니다.');
    const digits=wholeNumber(value,label);
    ensure(!e.maxLength || e.maxLength<0 || digits.length<=e.maxLength,label+' 자리수 초과');
    e.focus();
    let written=false,changed=false,blurred=false,out=false;
    const onChange=()=>{changed=true;},onBlur=()=>{blurred=true;},onOut=()=>{out=true;};
    e.addEventListener('change',onChange,true);
    e.addEventListener('blur',onBlur,true);
    e.addEventListener('focusout',onOut,true);
    if(document.activeElement===e && ['text','tel','search'].includes(e.type) && typeof document.execCommand==='function'){
      try {
        e.select();
        if(document.activeElement===e)written=document.execCommand('insertText',false,digits);
      }catch{}
    }
    if(!written){
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,digits);
      e.dispatchEvent(new InputEvent('input',{bubbles:true,data:digits,inputType:'insertText'}));
    }
    const last=digits.slice(-1);
    e.dispatchEvent(new KeyboardEvent('keyup',{key:last,code:'Digit'+last,keyCode:48+Number(last),which:48+Number(last),bubbles:true}));
    const next=single?null:e===field('product_price[1]')?field('product_price[3]'):
      e===field('product_price[3]')?field('buy_unit'):null;
    if(next)next.focus();else e.blur();
    // 백그라운드 탭에서는 포커스 이동 시 브라우저 이벤트가 빠질 수 있다.
    if(!changed)e.dispatchEvent(new Event('change',{bubbles:true}));
    if(!blurred)e.dispatchEvent(new FocusEvent('blur',{relatedTarget:next}));
    if(!out)e.dispatchEvent(new FocusEvent('focusout',{bubbles:true,relatedTarget:next}));
    e.removeEventListener('change',onChange,true);
    e.removeEventListener('blur',onBlur,true);
    e.removeEventListener('focusout',onOut,true);
  }
  function checkIntegerFields(j) {
    const values=expected(j);
    for(const [name,label] of integers){
      const e=field(name);
      ensure(e && !e.disabled && wholeNumber(e.value,label)===String(values[name]),label+' 입력값을 확인하세요. 예상값 '+values[name]);
      ensure(!e.validity || e.validity.valid,label+' · '+e.validationMessage);
    }
  }
  // 신규 단일품목 양식에만 적용한다. 같은 화면의 옵션용·숨겨진 견본 체크박스는 제외한다.
  function soldOutCheckbox(){
    const stock=field('sp_stock_number');
    const matchesLabel=s=>/^품절표시사용[?？]*$/.test(norm(s||''));
    const candidates=all('input[type="checkbox"]').filter(e=>{
      if(e.closest('[hidden],.displaynone,template') || !(shown(e)||Array.from(e.labels||[]).some(shown)))return false;
      if(Array.from(e.labels||[]).some(l=>matchesLabel(l.textContent)) ||
        matchesLabel(e.getAttribute('aria-label')) || matchesLabel(e.title))return true;
      if(/^(?:sp_use_soldout|sp_soldout_display|sp_use_soldout_display)$/i.test(e.name) ||
        /^eSingle(?:UseSoldout|SoldoutDisplay|UseSoldoutDisplay)$/i.test(e.id))return true;
      // 일부 양식은 label 없이 바로 뒤에 문구가 붙어 있다.
      let n=e.nextSibling;
      while(n && (n.nodeType===8 || (n.nodeType===3 && !clean(n.textContent))))n=n.nextSibling;
      if(n && (n.nodeType===3 || n.matches('span,b,strong,em')) && matchesLabel(n.textContent) &&
        !n.querySelector?.('input,label'))return true;
      const wrap=e.parentElement;
      return wrap?.querySelectorAll('input[type=checkbox]').length===1 && matchesLabel(wrap.textContent);
    });
    for(const scope of [stock?.closest('td'),stock?.closest('tr'),document]){
      if(!scope)continue;
      const local=candidates.filter(e=>scope.contains(e));
      if(local.length)return local.length===1?local[0]:null;
    }
    return null;
  }
  const soldOutReady=e=>!!e && !e.matches(':disabled,[aria-disabled="true"]') && !e.indeterminate;
  function soldOutChecked(){
    const e=soldOutCheckbox();
    return soldOutReady(e) && e.checked;
  }
  async function enableSoldOut(j){
    ensure(qs('#eSingleManageStockT')?.checked,'재고관리 사용함을 확인하세요.');
    await until(()=>soldOutReady(soldOutCheckbox()),'품절표시 사용 체크박스를 확인할 수 없어 등록을 차단했습니다.');
    guard(j);
    const e=soldOutCheckbox();
    ensure(soldOutReady(e),'품절표시 사용을 설정할 수 없습니다.');
    if(!e.checked)e.click();
    ensure(soldOutChecked(),'품절표시 사용이 체크되지 않아 등록을 차단했습니다.');
  }


  async function settleNumbers(j,initial=false) {
    guard(j);
    if(initial){
      const values=expected(j);
      for(const [n,label] of integers){
        integerInput(field(n),values[n],label);
      }
      await wait(150);
      guard(j);
    }
    await enableSoldOut(j);
    checkIntegerFields(j);
  }

  function promoRows() {
    const table=all('table').find(t=>norm(t.caption?.textContent)==='할인혜택내역' && shown(t));
    if(!table) return all('tr.eSetPromotionRow').filter(shown);
    return Array.from(table.rows).filter(r=>shown(r) && r.cells.length>=4 && /^\d+$/.test(raw(r.cells[1])));
  }

  const defaults=[['1074','신상품'],['1500','베스트'],['1570','전체상품']];
  const categoryRows=()=>all('tr.eSelectedCategoryRow').filter(shown);
  const catLabel=e=>raw(e).replace(/\s*>\s*$/,'').trim();
  const hasCat=([id,name])=>categoryRows().some(r=>r.getAttribute('categorynum')===id && catLabel(r.cells[1])===name);
  function wakeOnChange(ms,key,dom=false){
    return new Promise(resolve=>{
      let observer,timer,listener,closed=false;
      const finish=()=>{
        if(closed)return;
        closed=true;clearTimeout(timer);observer?.disconnect();
        if(listener!=null)try{GM_removeValueChangeListener(listener);}catch{}
        resolve();
      };
      timer=setTimeout(finish,ms);
      if(key && typeof GM_addValueChangeListener==='function' && typeof GM_removeValueChangeListener==='function'){
        try{listener=GM_addValueChangeListener(key,finish);}catch{}
      }
      if(dom && typeof MutationObserver==='function'){
        observer=new MutationObserver(finish);
        observer.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:['class','hidden','disabled']});
      }
    });
  }
  async function until(fn,msg) {
    const end=Date.now()+5500;
    for(let i=0;i<70&&Date.now()<end;i++){if(fn())return;await wakeOnChange(130,null,true);}
    ensure(fn(),msg);
  }
  async function setCategories(j) {
    const top=()=>all('ul.eExposureCategory[depth="1"] li.category-item').filter(shown);
    const find=([id,name])=>top().find(e=>e.getAttribute('category_num')===id && catLabel(e)===name);
    await until(()=>defaults.every(find),'신상품·베스트·전체상품 대분류를 확인하세요.');
    const original=categoryRows();
    ensure(original.every(r=>defaults.some(([id])=>id===r.getAttribute('categorynum'))||
      (r.getAttribute('categorynum')==='1263'&&catLabel(r.cells[1])==='겨울상품')),
      '새 양식에 다른 분류가 이미 있습니다. 기존 선택을 확인해 주세요.');
    for(const pair of defaults) {
      if(hasCat(pair)) continue;
      guard(j);find(pair).click();
      await until(()=>find(pair)?.classList.contains('selected') && shown(qs('#eCategorySelect:not(.disabled)')),
        pair[1]+' 분류를 선택하지 못했습니다.');
      guard(j);qs('#eCategorySelect').click();
      await until(()=>hasCat(pair),pair[1]+' 분류를 적용하지 못했습니다.');
    }
    // 새 양식에 미리 들어 있던 겨울상품 연결만 해제한다. 분류 자체는 건드리지 않는다.
    const winter=categoryRows().find(r=>r.getAttribute('categorynum')==='1263' && catLabel(r.cells[1])==='겨울상품');
    if(winter) {
      guard(j);qs('a.eDeleteSelectedCategory',winter)?.click();
      await until(()=>!categoryRows().some(r=>r.getAttribute('categorynum')==='1263'),'신규 양식의 겨울상품 분류를 해제하세요.');
    }
    ensure(defaults.every(hasCat)&&categoryRows().length===3,'기본분류 3개를 확인하세요.');
  }
  function submitGuard(e) {
    if(!e.target?.closest?.('#eProductRegister') && e.type!=='submit')return;
    if(e.type==='submit' && !e.target.contains(field('product_name[1]')))return;
    try {
      const j=readJob();
      ensure(j?.step==='filled' && !j.scan && j.approved && Date.now()-j.approved<=90000,
        '등록 차단 · 저장 전 입력값 검증과 바코드 재조회를 먼저 완료하세요.');
      if(j.auto)ensure(j.sent && j.phase==='등록 요청' && formWorking===j.id,'자동 작업의 검증된 등록 요청만 허용합니다.');
      onlyNew(j);checkAll(j);
      if(e.type==='click') {
        ensure(!submitGuard.sent,'이미 등록을 요청했습니다. 상품목록을 확인하세요.');
        submitGuard.sent=true;
      }
    } catch(err) {
      e.preventDefault();e.stopImmediatePropagation();
      host.style.display='block';setPanelOpen(true);tell(err.message,true);
      if(!body.textContent)body.textContent='기존 작업이 만료 또는 종료되었습니다. 양식을 닫고 다시 시작하세요.';
    }
  }
  function guard(j) {
    onlyNew(j);
    ensure(location.pathname.toLowerCase().endsWith('/productregister') && !location.search &&
      url.hash==='#ec24-'+j.id && qs('#eProductRegister') &&
      all('h1').some(e=>norm(raw(e))==='상품등록'),'이 작업에서 연 신규 상품등록 탭에서만 사용할 수 있습니다.');
    ensure(qs('#eOptionUseF')?.checked,'옵션 사용 상품은 지원하지 않습니다.');
    const flags=switches();
    ensure(flags.length===4 && ['is_display','selling_status'].every(n=>[1,3].every(i=>flags.includes(qs('input[type=checkbox][name="'+n+'['+i+']"]')))),
      '쇼핑몰의 진열/판매 항목 구성이 바뀌었습니다.');
    ensure(!flags.some(e=>e.checked),'두 쇼핑몰 모두 진열과 판매를 해제하세요.');
    ensure(field('is_inherit_product_name[3]')?.checked,'이가라인몰의 상품명 기본몰 사용을 확인하세요.');
  }
  function verify(j) {
    guard(j);
    ensure(qs('#eSingleManageStockT')?.checked,'재고관리 사용함을 확인하세요.');
    ensure(soldOutChecked(),'품절표시 사용이 꺼져 있거나 확인되지 않아 등록을 차단했습니다.');
    verifyFields(j);checkIntegerFields(j);
  }
  function verifyFields(j) {
    for (const [n,v] of Object.entries(expected(j))) {
      const e=field(n);
      ensure(e && (typeof v==='number' ? wholeNumber(e.value,n) : clean(e.value))===String(v),
        n+' 입력값을 확인하세요. 예상값 '+(v||'공란'));
    }
  }
  async function fillProduct(j) {
    guard(j);
    ensure(j.step==='new' && j.rates && !promoRows().length,'기존 입력 또는 혜택이 있습니다.');
    const entries=Object.entries(expected(j));
    for(const [n,v] of entries) {
      if(n==='sp_stock_number' && !qs('#eSingleManageStockT')?.checked) continue;
      const e=field(n);
      ensure(e && !e.disabled && !e.readOnly,'입력란을 찾지 못했습니다. '+n);
      ensure(!e.value || e.value===String(v) || (typeof v==='number' && +e.value===0),n+'에 다른 값이 있습니다. 새 양식을 열어 주세요.');
    }
    await setCategories(j);
    if(!qs('#eSingleManageStockT')?.checked) qs('#eSingleManageStockT')?.click();
    for(let i=0;i<30 && !shown(field('sp_stock_number'));i++) await wait(100);
    guard(j);
    ensure(shown(field('sp_stock_number')),'재고수량을 입력할 수 없습니다.');
    for(const [n,v] of entries)if(typeof v!=='number')setField(field(n),v);
    await settleNumbers(j,true);
    verify(j);
    update(j,{step:'filled'});
    return '입력 확인 완료 · 품절표시 사용 체크. 기본 분류를 확인하고 할인혜택을 연결하세요.';
  }
  // art3426의 18번은 D 회원과 특수회원이 함께 쓰는 50% 혜택이다.
  // 회원 범위를 넓히지 않도록 확인한 번호·등급·비율·대상의 조합에만 예외를 둔다.
  function sharedD(box,g,target,j){
    return g==='D' && box.value==='18' && j.rates.D.supply===50 && j.rates.D.discount===50 &&
      ['회원(D회원,특수회원)','회원(특수회원,D회원)'].includes(target);
  }
  function selectPromos(j,probe=false) {
    const job=same(j);
    ensure(job.step==='filled' && Date.now()-job.popupAt<5*60000,'상품등록 패널에서 혜택 창을 다시 열어 주세요.');
    const boxes=all('table.eChkColor input.rowChk[name="benefit_no"]').filter(shown);
    ensure(boxes.length,'혜택 목록을 확인하세요.');
    const found=Object.fromEntries(grades.map(g=>[g,[]]));
    const excluded=Object.fromEntries(grades.map(g=>[g,new Set()]));
    for(const b of boxes) {
      const c=Array.from(b.closest('tr').cells,raw);
      const g=rateMatch(c[4],j);
      if(!g)continue;
      const target=norm(c[8]),shared=sharedD(b,g,target,j);
      if(c[1]!=='진행함')excluded[g].add('진행 중 아님');
      else if(c[2]!=='할인'||c[3]!=='회원할인'||c[9]!=='특정상품')excluded[g].add('혜택 유형·상품 범위 불일치');
      else if(b.disabled)excluded[g].add('선택 불가');
      else if(target!=='회원('+g+'회원)'&&!shared)excluded[g].add('참여대상 불일치 · '+(c[8]||'공란'));
      else found[g].push({box:b,shared});
    }
    const missing=grades.filter(g=>found[g].length!==1);
    if(probe)return missing.length===0;
    if(missing.length){
      const msg=missing.map(g=>{
        const n=found[g].length;
        const why=n?'일치하는 혜택 '+n+'건 중복':excluded[g].size?[...excluded[g]].join(', '):'현재 페이지에 일치하는 혜택 없음';
        return g+'등급 '+Number(j.rates[g].supply.toFixed(4))+'% 공급 · '+why;
      }).join(' / ');
      throw new Error(msg+' · 적용하지 않았습니다.');
    }
    const chosen=grades.map(g=>found[g][0].box);
    ensure(!boxes.some(b=>b.checked&&!chosen.includes(b)),'다른 혜택이 이미 선택되어 있습니다.');
    for(const b of chosen) if(!b.checked) b.click();
    ensure(chosen.every(b=>b.checked) && boxes.filter(b=>b.checked).length===5,'체크된 혜택을 확인하세요.');
    return 'A~E 5개 선택 완료. '+(found.D[0].shared?'D 50%는 특수회원 포함(18번). ':'')+'창 하단의 ‘선택’을 누르세요.';
  }

  function checkAll(j) {
    verify(j);
    const rows=promoRows(), matches=new Set(rows.map(r=>raw(r.cells[2])==='회원할인' && rateMatch(raw(r.cells[3]),j)));
    ensure(rows.length===5 && grades.every(g=>matches.has(g)),'혜택 내역에서 A~E 5개와 할인율을 확인하세요.');
    ensure(defaults.every(hasCat),'신상품·베스트·전체상품 기본분류를 확인하세요.');
    const cats=all('tr.eSelectedCategoryRow').filter(shown).map(r=>raw(r.cells[1]));
    return '가격·수량·진열안함·판매안함·할인 5건 일치\n분류 '+(cats.join(', ')||'미지정')+
      '\n분류·이미지 등을 검토한 뒤 카페24의 상품등록을 누르세요.';
  }


  // 자동 작업은 시작한 구매현황 탭 하나가 순서를 관리한다.
  // 저장 요청 후에는 재시도하지 않고 조회 전용 탭에서 결과를 검증한다.
  const tabId=crypto.randomUUID(), RATE=KEY+'.rate', LOG=KEY+'.report', STOP=KEY+'.stop', LEASE=KEY+'.lease';
  let autoForm,liveBatch='',rateWorking='',formWorking='',popupWorking='',keptRun='';
  function permit(j) {
    if(!j?.auto || j.finished)return;
    const lease=GM_getValue(LEASE,null);
    ensure(lease?.run===j.run && lease.owner===j.owner && Date.now()-lease.at<45000 &&
      GM_getValue(STOP,'')!==j.run,'중지 요청 또는 구매현황 연결 끊김');
  }
  function live(run,id) {
    const j=readJob();
    ensure(j?.auto && !j.finished && j.run===run && (!id||j.id===id),'이미 종료된 작업입니다.');
    permit(j);return j;
  }
  function writeAuto(j,changes={}) {
    const a=live(j.run,j.id);
    ensure(a.step===j.step && a.scan?.token===j.scan?.token,'진행 단계가 변경되었습니다.');
    const next={...j,...changes,until:Date.now()+TTL};GM_setValue(KEY,next);return next;
  }
  function phaseFail(j,err) {
    const now=readJob();
    if(now?.run===j.run && j.id===now.id && !now.finished && !now.scan &&
       now.phase===j.phase && !now.sent) {
      try{writeAuto(now,{problem:err.message||String(err)});}catch{}
    }
  }
  const pauseFor=async(run,id,predicate,ms,msg,dom=false)=>{
    let last='',end=Date.now()+ms;
    for(;;){
      const j=live(run,id);
      if(j.problem)throw new Error(j.problem);
      if(predicate(j))return j;
      if(j.scan && j.scan.token!==last){last=j.scan.token;end=Date.now()+ms;}
      ensure(Date.now()<end,msg);
      await wakeOnChange(160,KEY,dom);
    }
  };
  // 이카운트에서 카페24 관리자 상품목록을 읽기 전용으로 조회한다.
  // 검색 조건을 확인할 수 없는 HTML은 빈 결과로 판정하지 않는다.
  const origin24=new URL(shop).origin;
  const authError='카페24 로그인 확인 필요';
  const blockedError='카페24 조회 제한 · 잠시 후 다시 시작하세요.';
  const newStats=()=>({hits:0,tabs:0,miss:{},start:Date.now(),scanEnd:0});
  let stats=newStats();
  const timeSec=ms=>(ms/1000).toFixed(1)+'초';
  function summaryTime(){
    return '전체 '+timeSec(Date.now()-stats.start)+(stats.scanEnd?' · 사전 조회 '+timeSec(stats.scanEnd-stats.start):'')+
      ' · 직접 조회 '+stats.hits+'건 · 목록 탭 조회 '+stats.tabs+'건';
  }
  function readHTML(address){
    return new Promise(resolve=>{
      const expected=new URL(address);
      if(expected.origin!==origin24 || ![new URL('productmanage',shop).pathname,new URL('productregister',shop).pathname].includes(expected.pathname.toLowerCase()))
        return resolve(null);
      const stop=setTimeout(()=>resolve(null),6500);
      const done=v=>{clearTimeout(stop);resolve(v);};
      try{
        GM_xmlhttpRequest({method:'GET',url:address,anonymous:false,nocache:true,timeout:6000,
          headers:{'Cache-Control':'no-cache, no-store',Pragma:'no-cache'},
          ontimeout:()=>done(null),onerror:()=>done(null),onabort:()=>done(null),
          onload:r=>{
            try{
              const u=new URL(r.finalUrl||address);
              if(r.status===429)return done({error:blockedError});
              if(r.status===401 || /login/i.test(u.pathname) || /login/i.test(u.hostname))return done({error:authError});
              if(r.status!==200 || u.origin!==origin24 || u.pathname.toLowerCase()!==expected.pathname.toLowerCase())return done(null);
              const doc=new DOMParser().parseFromString(r.responseText,'text/html');
              if(qs('input[type="password"]',doc) && (qs('#mall_id',doc)||qs('input[name="mall_id"]',doc)))return done({error:authError});
              u.searchParams.sort();expected.searchParams.sort();
              if(u.searchParams.toString()!==expected.searchParams.toString())return done(null);
              done({doc});
            }catch{done(null);}
          }
        });
      }catch{done(null);}
    });
  }
  function detailLink(anchor){
    try{
      const u=new URL(anchor.getAttribute('href'),shop);
      if(u.origin===origin24 && u.pathname.toLowerCase()===new URL('productregister',shop).pathname &&
        /^\d+$/.test(u.searchParams.get('product_no')||'') && [...u.searchParams].length===1 && !u.username && !u.password){
        u.hash='';return u.href;
      }
    }catch{}
    return '';
  }
  async function quickRead(x,purpose,valid,counter=stats){
    const name=purpose==='name',mode=name?'product_name':'ma_product_code';
    if(typeof GM_xmlhttpRequest!=='function'||(counter===stats && counter.miss[mode]>=2))return null;
    const value=name?x.item.baseTitle:x.code;
    const fallback=()=>{counter.miss[mode]=(counter.miss[mode]||0)+1;return null;};
    const hit=(flag,reason='',link='')=>{counter.hits++;counter.miss[mode]=0;return {flag,reason,link};};
    const response=await readHTML(queryURL(name?x.item:x,mode));
    valid();
    if(response?.error)throw new Error(response.error);
    const doc=response?.doc;
    if(!doc)return fallback();
    const tables=all('table.eChkColor',doc).filter(t=>/상품코드/.test(norm(t.textContent)) && /상품명/.test(norm(t.textContent)));
    const table=tables[0];
    if(tables.length!==1 || qs('select.eSearch',doc)?.value!==mode ||
       qs('input.eSearchText',doc)?.value!==value || !qs('a.btnDate.selected[period="-1"]',doc))return fallback();
    const links=all('a.eProductDetail._product_code',table);
    if(!links.length){
      const rows=all('tbody > tr',table).filter(r=>r.closest('table')===table && clean(r.textContent));
      if(rows.length===1 && clean(rows[0].textContent)==='검색된 상품 내역이 없습니다.' &&
         !qs('a,input,button,[hidden],.displaynone',rows[0]) && rows[0].style.display!=='none' &&
         !rows[0].hidden && !rows[0].classList.contains('displaynone'))return hit(NEW);
      return fallback();
    }
    if(name)return hit(REVIEW,'동일·유사 상품명 검색 결과 있음');
    const idx=Array.from(table.tHead?.rows[0]?.cells||[]).findIndex(c=>norm(c.textContent)==='자체상품코드');
    const detail=new Set();
    for(const a of links){
      const href=detailLink(a);
      if(idx>=0 && clean(a.closest('tr')?.cells[idx]?.textContent)===x.code){
        if(purpose==='audit'&&!href)return null;
        return hit(OLD,'',href);
      }
      if(href)detail.add(href);
    }
    // 목록에 자체 상품코드 열이 없어도 결과가 한 개면 해당 상세 화면에서 코드를 검증한다.
    if(purpose==='audit' && detail.size===1 && links.length===1)return hit(OLD,'',[...detail][0]);
    if(!detail.size || purpose==='audit')return null;
    // 한 작업에서 동시에 보낼 수 있는 요청은 최대 네 건이다. 상세는 같은 순서 안에서 조회한다.
    for(const href of [...detail].slice(0,4)){
      const response=await readHTML(href);
      valid();
      if(response?.error)throw new Error(response.error);
      const code=response?.doc && qs('input#ma_product_code',response.doc)?.value;
      if(!code)return null;
      if(clean(code)===x.code)return hit(OLD,'',href);
    }
    return hit(REVIEW,'부분 일치만 확인됨');
  }
  async function manualBatch(j){
    if(typeof GM_xmlhttpRequest!=='function'){startScan(j,'batch');return;}
    stats=newStats();
    j.scan={purpose:'batch',index:0,token:crypto.randomUUID(),time:Date.now(),direct:true};
    GM_setValue(KEY,j);
    let cursor=0,completed=0;
    const valid=()=>{ensure(j.scan?.direct,'조회가 종료되었습니다.');return same(j);};
    const lane=async()=>{
      while(cursor<j.batch.length){
        const x=j.batch[cursor++];
        if(x.status!=='대기')continue;
        valid();
        const a=await quickRead(x,'batch',valid);
        valid();
        if(a){x.status=a.flag;if(a.reason)x.reason=a.reason;}
        j.scan.index=Math.min(++completed,j.batch.length-1);j.scan.time=Date.now();
        GM_setValue(KEY,j);
      }
    };
    try{
      await Promise.all(Array.from({length:Math.min(4,j.batch.length)},lane));
      valid();delete j.scan;
      j.notice='바코드 조회 완료 · '+counts(j);
      if(j.batch.some(x=>x.status==='대기'))startScan(j,'batch');else GM_setValue(KEY,j);
    }catch(e){
      if(readJob()?.id===j.id){delete j.scan;j.notice=e.message;GM_setValue(KEY,j);}
    }
  }
  // 구매현황 탭만 검토표에 기록한다. 늦게 도착한 결과는 다른 품목에 쓰일 수 없다.
  async function parallelRead(root,x,purpose) {
    const quick=await quickRead(x,purpose,()=>live(root.run,root.id));
    if(quick)return quick;
    stats.tabs++;
    const label=purpose==='name'?'상품명':'바코드';
    for(let attempt=0;attempt<2;attempt++){
      live(root.run,root.id);
      const slot=crypto.randomUUID(),key=slotKey(slot),deadline=Date.now()+14000;
      const task={slot,run:root.run,id:root.id,deadline,batch:[{code:x.code,item:{baseTitle:x.item?.baseTitle}}],
        scan:{purpose,index:0,token:slot}};
      let tab;
      GM_setValue(key,task);
      try{
        tab=GM_openInTab(workerURL(task),{active:false,insert:true,setParent:true});
        while(Date.now()<deadline){
          live(root.run,root.id);
          const r=GM_getValue(key,null);
          if(r?.slot===slot && r.id===root.id && r.run===root.run && r.batch[0].code===x.code &&
             r.scan.purpose===purpose && [NEW,OLD,REVIEW].includes(r.answer?.flag))return r.answer;
          if(tab?.closed)break;
          await wakeOnChange(160,key);
        }
      }finally{
        GM_deleteValue(key);
        try{tab?.close();}catch{}
      }
    }
    return {flag:REVIEW,reason:label+' 조회 시간 초과 · 2회 응답 없음 · 저장 안 함'};
  }
  async function preflight(root) {
    for(const purpose of ['batch','name']){
      const name=purpose==='name';
      const queue=live(root.run,root.id).batch.filter(x=>name?x.status===NEW:x.status==='대기');
      let cursor=0,done=0;
      const label=name?'상품명 확인':'바코드 조회';
      const progress=()=>label+' · '+done+' / '+queue.length;
      writeAuto(live(root.run,root.id),{phase:progress()});
      const lane=async()=>{
        while(cursor<queue.length){
          const x=queue[cursor++];
          const answer=await parallelRead(root,x,purpose);
          const j=live(root.run,root.id),row=j.batch.find(v=>v.code===x.code);
          if(answer.flag===NEW && !row.item){
            row.status=REVIEW;row.reason||='입력 정보 부족';
          }else if(name && answer.flag===NEW){
            row.nameAt=Date.now();
          }else{
            row.status=name?REVIEW:answer.flag;
            if(answer.reason || row.status===OLD)row.reason=answer.reason;
          }
          done++;writeAuto(j,{phase:progress()});
        }
      };
      await Promise.all(Array.from({length:Math.min(queue.length,typeof GM_xmlhttpRequest==='function'?4:3)},lane));
    }
    return live(root.run,root.id);
  }
  async function scanAuto(j,purpose) {
    permit(j);
    const answer=await quickRead(active(j),purpose,()=>live(j.run,j.id));
    j=live(j.run,j.id);
    if(answer && purpose==='audit' && answer.flag!==OLD)return writeAuto(j,{audit:{status:answer.flag,reason:answer.reason}});
    if(answer && purpose!=='audit'){
      const row=active(j);
      if(answer.flag!==NEW){
        row.status=answer.flag;row.reason=answer.reason||'저장 직전 중복 코드 발견';
      }
      return writeAuto(j,{approved:purpose==='before'&&answer.flag===NEW?Date.now():0});
    }
    if(!answer?.link)stats.tabs++;
    startScan(j,purpose,answer?.link||null);
    for(let attempt=0;;attempt++){
      try{
        return await pauseFor(j.run,j.id,x=>!x.scan,15000,'카페24 조회 시간 초과');
      }catch(e){
        const now=live(j.run,j.id);
        if(!now.scan || e.message!=='카페24 조회 시간 초과')throw e;
        try{workerHandle?.close();}catch{}
        workerHandle=null;
        if(!attempt){
          now.scan={index:now.scan.index,purpose,token:crypto.randomUUID(),time:Date.now()};
          GM_setValue(KEY,now);
          workerHandle=GM_openInTab(workerURL(now),{active:false,insert:true,setParent:true});
          continue;
        }
        finishLookup(now.scan.token,REVIEW,({name:'상품명',before:'저장 직전 바코드',audit:'저장 결과'})[purpose]+' 조회 시간 초과 · 2회 응답 없음');
        return live(j.run,j.id);
      }
    }
  }
  function closeOwned() {
    for(const h of [autoForm,workerHandle])try{h?.close();}catch{}
    autoForm=workerHandle=null;
  }
  function stopRun(j,why) {
    const now=readJob();
    if(!now?.auto || now.run!==j.run || now.finished)return;
    GM_setValue(STOP,j.run);
    for(const x of now.batch)if(x.status===NEW || x.status==='대기') {
      x.status=REVIEW;
      if(x.code===now.code && now.sent)x.reason='저장 요청 후 중단 · 상품목록 확인 필수';
      else {x.status=SKIP;x.reason='미시도 · '+why;}
    }
    delete now.scan;finishRun(now,why);
  }
  function finishRun(j,why='') {
    const final={id:crypto.randomUUID(),owner:j.owner,run:j.run,auto:true,finished:true,step:'ready',
      batch:j.batch,vendor:j.vendor,until:Date.now()+TTL,notice:why||'자동 일괄등록 종료',ended:Date.now()};
    GM_setValue(KEY,final);
    GM_setValue(LOG,{vendor:j.vendor,ended:final.ended,notice:final.notice,batch:j.batch.map(x=>({
      code:x.code,status:x.status,reason:x.reason||'',title:x.item?.title||x.label||'',link:x.link||'',
      outer:x.item?.outer||'',inner:x.item?.inner||'',
      stock:x.item?.stock,price:x.item?.price,memo:x.item?.memo,prices:x.prices||'',proof:x.proof||'',lookup:x.lookup||''}))});
    if(j.owner===tabId)closeOwned();
  }
  function checkSource(j) {
    const grid=erpGrid(),x=active(j);
    ensure(grid?.type==='buy' && grid.headers.includes('적요') && x?.keys.length===1 &&
      grid.rows.filter(r=>r.거래처명===j.vendor && r.품목코드===j.code).length===1 &&
      grid.rows.some(r=>keyFor(r)===x.keys[0]),'구매현황이 변경됨');
  }
  // 카페24 등록 전에 이번 거래처의 단가를 먼저 확정한다.
  // 단가 조회 작업과 상품등록 작업은 서로 다른 id를 가져 늦은 응답이 양식을 바꾸지 않는다.
  // 구매현황에서 사용자가 본 첫 행은 재입고여도 비율의 기준으로만 읽을 수 있다.
  function firstRate(j,visibleRows=null){
    const first=j.batch[0];
    ensure(first?.item && first.code===j.options.first && first.item.vendor===j.vendor,
      '첫 번째 기준 상품을 확인할 수 없습니다.');
    return groupRate({...j,...first.item,batch:[first],options:{...j.options,sheetRefs:[]}},visibleRows);
  }
  function scaledRates(rates,basePrice,price){
    const result={};
    for(const g of grades){
      const r=rates[g];
      ensure(r && Number.isSafeInteger(r.p) && r.p>0 && r.p<=basePrice,'기준 상품 '+g+'등급 단가 확인 필요');
      // 할인혜택은 기준 공급률 그대로 선택하고, 금액은 검토표와 저장 결과 대조용으로만 계산한다.
      const product=BigInt(r.p)*BigInt(price),denom=BigInt(basePrice);
      const p=Number((2n*product+denom)/(2n*denom));
      result[g]={p,supply:r.supply,discount:r.discount};
    }
    return result;
  }
  async function prepareFirst(root,targets){
    if(!targets.length)return root;
    const first=root.batch[0],run=root.run;
    let result,reason='';
    try{
      ensure(first.item && first.keys.length===1 && [NEW,OLD].includes(first.status),
        '첫 번째 기준 상품의 바코드와 구매현황을 확인하세요.');
      checkSource({...root,code:first.code});
      result=firstRate(root);
      if(!result){
        ensure(!root.options.sheet,'선택한 단가표에 첫 번째 상품의 A~E 단가가 없습니다.');
        const rate=GM_getValue(RATE,null);
        const job={...root,...targets[0].item,rateCode:first.code,step:'picked',phase:'단가 조회',
          rateId:rate?.id && Date.now()-rate.at<20000?rate.id:root.rateId,id:crypto.randomUUID()};
        GM_setValue(KEY,job);
        const priced=await pauseFor(run,job.id,q=>q.step==='priced',35000,'특별단가 탭 응답 없음');
        result=firstRate(priced);
      }
      ensure(result && result.code===first.code,'첫 번째 상품의 A~E 공급률 미확인');
      checkSource({...root,code:first.code});
    }catch(e){reason=e.message;result=null;}
    const current=live(run);
    const source=current.batch[0];
    if(result){
      source.lookup=result.source;
      source.prices=grades.map(g=>g+' '+result.rates[g].p).join(' / ');
    }
    for(const x of current.batch){
      if(x.status!==NEW||!x.item)continue;
      if(!result || x.item.vendor!==root.vendor){
        x.status=REVIEW;x.reason='[첫 상품 '+first.code+'] '+(reason||'거래처 확인 필요');continue;
      }
      x.prepared=scaledRates(result.rates,first.item.price,x.item.price);
      x.lookup=(x===source?'첫 상품 기준 · ':'첫 상품 공급률 · ')+source.code+' ('+result.source+')';
      x.prices=grades.map(g=>g+' '+x.prepared[g].p).join(' / ');
    }
    const next={...current,id:crypto.randomUUID(),phase:'단가 준비 완료',problem:'',until:Date.now()+TTL};
    GM_setValue(KEY,next);
    return next;
  }
  async function prepareVendorRates(root){
    const run=root.run;
    const targets=root.batch.filter(x=>x.status===NEW&&x.item);
    if(root.options?.first)return prepareFirst(root,targets);
    // 등록 대상과 단가 조회용 품목은 별개다. 재입고 행도 같은 거래처·소비자가의 조회 기준이 된다.
    const sources=root.batch.filter(x=>x.item && [NEW,OLD].includes(x.status) &&
      targets.some(t=>sameBand(t.item,x.item)));
    const failed=new Map(),unresponsive=new Set();
    for(const source of sources){
      const x=source.status===NEW?source:targets.find(t=>sameBand(t.item,source.item));
      const now=live(run),probe={...now,...x.item};
      try{if(groupRate(probe))continue;}catch(e){failed.set(x.code,e.message);continue;}
      if(root.options?.sheet)continue;
      const rate=GM_getValue(RATE,null);
      const rateId=rate?.id && Date.now()-rate.at<20000?rate.id:root.rateId;
      if(!rateId||unresponsive.has(rateId)){
        failed.set(x.code,'특별단가 탭 응답 없음 · 기준 단가 미확인');continue;
      }
      const job={auto:true,owner:tabId,run,rateId,options:root.options,id:crypto.randomUUID(),
        batch:now.batch,...x.item,rateCode:source.code,step:'picked',phase:'단가 조회',until:Date.now()+TTL};
      GM_setValue(KEY,job);
      try{
        checkSource(job);
        if(source.code!==x.code)checkSource({...job,code:source.code});
        await pauseFor(run,job.id,q=>q.step==='priced',35000,'특별단가 탭 응답 없음');
      }catch(e){
        const current=live(run,job.id);
        if(current.step==='priced')continue;
        if(e.message==='특별단가 탭 응답 없음')unresponsive.add(rateId);
        failed.set(x.code,e.message+' · 조회 코드 '+source.code);
        GM_setValue(KEY,{...current,id:crypto.randomUUID(),phase:'단가 재대조',problem:''});
      }
    }
    const final=live(run);
    for(const x of final.batch){
      if(x.status!==NEW || !x.item)continue;
      try{
        const j={...final,...x.item};
        const result=groupRate(j);
        ensure(result,failed.get(x.code)||'같은 거래처·소비자가의 기준 단가 없음');
        x.prepared=noteRates(j,result);
      }catch(e){
        x.status=REVIEW;x.reason='[단가 조회] '+e.message;
      }
    }
    return writeAuto(final,{phase:'단가 준비 완료',problem:''});
  }
  async function processOne(j) {
    const run=j.run,id=j.id;
    checkSource(j);
    if(!active(j).nameAt || Date.now()-active(j).nameAt>120000 ||
        j.batch.some(x=>x.code!==j.code && norm(x.item?.baseTitle)===norm(j.baseTitle))) j=await scanAuto(j,'name');
    if(active(j).status!==NEW)return j;
    const rates=active(j).prepared;
    ensure(rates && grades.every(g=>rates[g]?.p>0),'저장 전 특별단가 준비 미완료');
    checkSource(j);
    j=writeAuto(j,{rates,phase:'신규 양식 입력',step:'new'});
    autoForm=GM_openInTab(shop+'productregister#ec24-'+id,{active:!!j.options?.front,insert:true,setParent:true});
    j=await pauseFor(run,id,q=>q.phase==='혜택 검증 완료',90000,'신규 양식 또는 혜택 창 응답 없음');
    checkSource(j);
    j=await scanAuto(j,'before');
    if(active(j).status!==NEW || !j.approved)return j;
    checkSource(j);
    j=writeAuto(j,{phase:'비공개 저장'});
    j=await pauseFor(run,id,q=>q.sent,25000,'등록 요청을 확인하지 못함');
    // 창의 알림 여부와 관계없이 새 조회에서 확인한다. 같은 상품 재전송은 금지한다.
    await wait(450);
    for(let retry=0;retry<4;retry++) {
      j=live(run,id);
      j=writeAuto(j,{phase:'저장 결과 확인',audit:null});
      j=await scanAuto(j,'audit');
      if(j.audit?.status!==NEW)break;
      if(retry<3)await wait([800,1750,3500][retry]);
    }
    const x=active(j);
    const ack=GM_getValue(ACK,null);
    const handled=ack?.id===id && ack.run===run && ack.code===j.code;
    if(handled)GM_deleteValue(ACK);
    x.link=j.audit?.link||'';
    x.status=j.audit?.status===DONE?DONE:REVIEW;
    x.reason=x.status===DONE?'두 몰 미진열·판매안함 확인 · 품절표시 사용 확인':j.audit?.reason||
      ('저장 미확인 · '+(j.invalid||'바코드 조회 4회 결과 없음')+' · 상품목록 확인');
    if(handled)x.reason+=' · '+ack.kind;
    if(x.status===REVIEW && !x.link && autoForm && keptRun!==run) {
      keptRun=run;autoForm=null;
      x.reason+=' · 첫 미확인 창 자동 닫기 해제';
    }
    return writeAuto(j);
  }
  async function processVendor(root) {
    const run=root.run;
    try {
      let current=await prepareVendorRates(await preflight(root));
      stats.scanEnd=Date.now();
      let missed=0;
      for(;;){
        current=live(run);
        const target=current.batch.find(x=>x.status===NEW);
        if(!target)break;
        const j={auto:true,owner:tabId,run,rateId:root.rateId,options:root.options,id:crypto.randomUUID(),batch:current.batch,
          vendor:current.vendor,step:'picked',phase:'상품명 확인',...target.item,until:Date.now()+TTL};
        GM_setValue(KEY,j);
        try {
          current=await processOne(j);
        } catch(err) {
          const now=live(run,j.id);
          const x=active(now);
          if(now.scan || [authError,blockedError].includes(err.message))throw err;
          x.status=REVIEW;x.reason='['+now.phase+'] '+(now.sent?'저장 여부 확인 필요 · ':'')+err.message;
          writeAuto(now,{problem:'',phase:'보류'});
          if(/진열·판매 상태 이상|품절표시|팝업 차단|신규 양식 또는 혜택 창 응답 없음/.test(err.message))throw err;
        } finally {closeOwned();}
        if(current?.audit?.critical)throw new Error(current.audit.reason+' · 즉시 검토하세요.');
        if(current?.sent && current.id===j.id){
          missed=active(current)?.status===DONE?0:missed+1;
          if(missed>=2)throw new Error('저장 확인 연속 2회 실패 · 첫 미확인 창과 결과 CSV를 확인하세요.');
        }
      }
      finishRun(live(run),'자동 일괄등록 종료 · '+summaryTime());
    } catch(err) {stopRun(root,err.message);}
    finally {liveBatch='';closeOwned();}
  }
  function parseSheet(text,vendor){
    const lines=text.replace(/^\uFEFF/,'').trimEnd().split(/\r?\n/);
    ensure(lines.shift()==='조회일\t거래처명\t품목코드\t품목명[규격]\tA\tB\tC\tD\tE\tVat포함여부','특별단가표 머리글이 일치하지 않습니다.');
    const map=new Map();let day;
    for(const line of lines){
      if(!line.trim())continue;
      const cells=line.split('\t'),[date,supplier,code,label]=cells;
      ensure(cells.length===10 && supplier===vendor,'단가표 거래처 또는 열 구성 불일치');
      ensure(/^\d{4}-\d{2}-\d{2}$/.test(date)&&(!day||day===date),'조회일 확인 필요');
      day=date;
      ensure(codeOK(code)&&!map.has(code)&&label&&cells[9]==='포함','단가표 중복 또는 형식 오류 · '+code);
      const rows=grades.map((g,i)=>({품목코드:code,특별단가그룹명:g+'등급',적용단가:num(cells[i+4],code+' '+g),Vat포함여부:cells[9]}));
      map.set(code,{label,rows});
    }
    ensure(map.size,'빈 단가표입니다.');return {map,day};
  }
  function sheetReferences(batch,sheet){
    const listed=new Set(batch.batch.map(x=>x.code));
    const wanted=new Set(batch.batch.filter(x=>x.item).map(x=>x.item.price));
    const refs=[];
    for(const [code,entry] of sheet.map){
      if(listed.has(code))continue;
      const priceText=entry.label.match(/^\[([\d,]+)\]/)?.[1];
      if(!priceText)continue;
      const price=num(priceText,'기준 품목 소비자가');
      if(wanted.has(price))refs.push({code,sheet:entry.rows,item:{vendor:sheet.vendor,code,price,hints:{}}});
    }
    return refs;
  }
  function beginAuto(vendor,options,sheet=null) {
    const liveGrid=erpGrid();
    ensure(!readJob() && !liveBatch,'진행 중인 작업을 먼저 종료하세요.');
    ensure(liveGrid?.type==='buy'&&liveGrid.headers.includes('적요'),'구매현황과 적요 열을 확인하세요.');
    ensure(!['source','target','read','apply'].includes(copyState()?.stage),'카테고리 복사를 먼저 완료하거나 취소하세요.');
    const rate=GM_getValue(RATE,null);
    const batch=makeBatch(liveGrid,vendor);
    if(sheet){
      ensure(sheet.vendor===vendor,'선택 거래처와 단가표가 다릅니다.');
      options.sheet=sheet.day;
      for(const x of batch.batch){
        const entry=sheet.map.get(x.code);
        if(!entry||!x.item||(options.first&&x.code!==options.first))continue;
        if(norm(entry.label)!==norm(x.label)){x.item=null;x.reason='단가표 품목명 또는 규격 불일치';continue;}
        x.sheet=entry.rows;
      }
      options.sheetRefs=options.first?[]:sheetReferences(batch,sheet);
      if(!options.first)ensure(batch.batch.some(x=>x.sheet)||options.sheetRefs.length,'단가표에서 같은 거래처·소비자가의 기준을 찾지 못했습니다.');
    }
    if(options.first){
      checkFirstProduct(batch,options);
      if(sheet)ensure(batch.batch[0].sheet,'선택한 단가표에 첫 번째 상품이 없습니다. 단가표를 해제하거나 기준 상품을 확인하세요.');
    }
    const needsRate=!sheet && (options.first
      ? !(options.hints&&fullHints(batch.batch[0].item))
      : batch.batch.some(x=>x.item&&(!options.hints||!batch.batch.some(y=>sameBand(x.item,y.item)&&fullHints(y.item)))));
    const ready=rate?.id && Date.now()-rate.at<20000;
    ensure(!needsRate||ready,'단가 확인이 필요합니다. 특별단가등록 → 품목별을 다른 탭에 열고 다시 시작하세요.');
    stats=newStats();
    const j={...batch,auto:true,options,owner:tabId,rateId:ready?rate.id:'',run:crypto.randomUUID(),phase:'거래처 바코드 조회'};
    liveBatch=j.run;
    GM_setValue(LEASE,{owner:tabId,run:j.run,at:Date.now()});
    GM_setValue(KEY,j);
    void processVendor(j);
    return sheet?'미오픈 일괄등록 진행 중 · 선택한 단가표 사용':'미오픈 일괄등록 진행 중 · 이카운트 탭을 유지하세요.';
  }

  let lastAutoTag='',rateRun='';
  const loadedRates=new Map();
  function collectRates(j,g){
    if(rateRun!==j.run){loadedRates.clear();rateRun=j.run;}
    if(g?.type!=='rate')return;
    const wanted=new Set(j.batch.filter(x=>x.item).map(x=>x.code));
    const byCode=new Map();
    for(const row of g.rows){
      const code=row.품목코드;
      if(!wanted.has(code))continue;
      if(!byCode.has(code))byCode.set(code,[]);
      byCode.get(code).push(row);
    }
    for(const [code,rows] of byCode){
      loadedRates.delete(code);
      if(grades.every(g=>rows.some(r=>norm(r.특별단가그룹명)===g+'등급')))loadedRates.set(code,rows);
    }
  }
  async function detailedLookup(j,check=()=>onlyNew(j)) {
    check();
    const visible=s=>all(s).find(shown);
    const product=()=>visible('input[data-cid="txtSProdCd"]');
    if(!product()){
      const open=visible('button[data-cid="tgHeaderSearch"]');
      ensure(open&&/Search\s*\(F3\)|검색\s*\(F3\)/i.test(raw(open)),'품목별 상세 검색 버튼이 없습니다.');
      open.click();
      await until(()=>!!product(),'특별단가 상세검색이 열리지 않았습니다.');
    }
    const tags=()=>all('button.tag-remove',product().closest('[data-role="code.container"]')||product().parentElement.parentElement);
    const fingerprint=()=>clean(product().closest('[data-role="code.container"]')?.innerText);
    check();
    if(tags().length===1 && lastAutoTag && fingerprint()===lastAutoTag){
      tags()[0].click();await until(()=>!tags().length,'직전 품목 필터 해제 실패');lastAutoTag='';
    }
    check();
    ensure(!tags().length,'상세검색에 다른 품목 필터가 남아 있습니다. 품목 조건을 비우세요.');
    const p=product(),other=visible('input[data-cid="txtPriceLevel"]');
    ensure(other,'상세검색 단가그룹 입력란 확인 필요');
    inputCode(p,j.rateCode||j.code);
    await wait(90);
    check();
    let blurred=false,out=false;
    p.addEventListener('blur',()=>{blurred=true;},{once:true});
    p.addEventListener('focusout',()=>{out=true;},{once:true});
    if(product()&&!tags().length){
      other.click();other.focus();
      if(!blurred)p.dispatchEvent(new FocusEvent('blur',{relatedTarget:other}));
      if(!out)p.dispatchEvent(new FocusEvent('focusout',{bubbles:true,relatedTarget:other}));
    }
    await until(()=>{check();return product()&&tags().length===1;},'상세검색 입력이 확정되지 않았습니다. 품목별 탭 또는 단가표를 확인하세요. · '+(j.rateCode||j.code));
    check();
    lastAutoTag=fingerprint();
    const submit=visible('button[data-cid="searchGroup"]');
    ensure(submit&&norm(raw(submit))==='검색(F8)','검색(F8) 버튼을 확인하세요.');
    submit.click();
    await wakeOnChange(250,null,true);
  }
  async function autoRates(j) {
    rateWorking=j.id;
    try {
      onlyNew(j);
      const ref=j.batch.find(x=>x.code===(j.rateCode||j.code));
      const uniform=!!j.options?.first;
      ensure(ref && [NEW,OLD].includes(ref.status) && (uniform ?
        ref===j.batch[0] && ref.code===j.options.first && ref.item?.vendor===j.vendor : sameBand(j,ref.item)),'단가 기준 품목의 거래처 또는 소비자가가 다릅니다.');
      let reason='특별단가 결과 없음 · '+ref.code,rates,method='빠른 검색';
      const shownGrid=erpGrid();
      if(shownGrid?.type==='rate' && shownGrid.rows.some(r=>j.batch.some(x=>x.item&&x.code===r.품목코드))){
        await wait(120);onlyNew(j);
        const settled=erpGrid();
        if(JSON.stringify(settled?.rows)===JSON.stringify(shownGrid.rows))collectRates(j,settled);
      }
      const choice=rateRun===j.run?(uniform?firstRate(j,loadedRates):groupRate(j,loadedRates)):null;
      if(choice){rates=choice.rates;method=choice.source;}
      for(let turn=0;turn<2&&!rates;turn++){
        if(turn===0) {
          if(!all('input.title-simple-search').some(shown))continue;
          runSearch(j);
        } else {
          method='상세 검색';
          await detailedLookup(j);
        }
        let last='',stable=0;
        const end=Date.now()+(turn?5000:2800);
        for(let i=0;Date.now()<end&&i<60;i++){
          if(last)await wait(120);else await wakeOnChange(300,null,true);
          const a=live(j.run,j.id);if(a.phase!==j.phase)return;
          const g=erpGrid();
          if(g?.type!=='rate'||!g.rows.some(r=>r.품목코드===ref.code)){
            last='';stable=0;
            if(i>=2 && raw(document.body).includes('등록된 데이터가 없습니다.'))break;
            continue;
          }
          const fingerprint=JSON.stringify(g.rows);
          stable=fingerprint===last?stable+1:0;last=fingerprint;
          if(!stable)continue;
          try {rates=specialRates(ref.item,g.rows);collectRates(j,g);break;}
          catch(e){reason=e.message;if(stable>=3)throw e;}
        }
      }
      ensure(rates,reason);
      const a=live(j.run,j.id);onlyNew(a);
      if(uniform){
        const first=a.batch[0];
        ensure(first.code===ref.code && first.item.vendor===a.vendor,'기준 상품 변경');
        first.confirmedRates=rates;first.lookup=method;
        writeAuto(a,{step:'priced',phase:'단가 확인'});return;
      }
      if(rateRun===j.run){
        for(const x of a.batch){
          if(!x.item||!loadedRates.has(x.code)||x.confirmedRates)continue;
          try{
            x.confirmedRates=specialRates(x.item,loadedRates.get(x.code));
            if(!x.lookup)x.lookup='품목별 일괄 대조';
          }catch{}
        }
      }
      if(!choice){
        const basis=a.batch.find(x=>x.code===ref.code);
        basis.confirmedRates=rates;basis.lookup=method+(basis.status===OLD?' · 재입고 기준':'');
      }
      const applied=groupRate(a);
      ensure(applied,'동일가 단가 참조 실패');
      noteRates(a,applied);
      writeAuto(a,{step:'priced',phase:'단가 확인',rates:applied.rates});
    } catch(e){phaseFail(j,e);}
  }

  // 팝업은 이번 신규 양식이 실제로 연 창에서만 조작한다.
  function ourPopup(j) {
    try {
      return page==='popup' && window.opener && !window.opener.closed &&
        window.opener.location.origin===url.origin &&
        window.opener.document.querySelector('#eProductRegister')?.getAttribute('data-ec24-new')===j.id;
    } catch{return false;}
  }
  async function autoPopup(j) {
    popupWorking=j.id;
    try {
      onlyNew(j);
      const limit=qs('#selLimit');
      ensure(limit,'혜택 표시 개수 미확인');
      const boxes=()=>all('table.eChkColor input.rowChk[name="benefit_no"]').filter(shown);
      const before=boxes();
      const choices=[...limit.options].map(o=>o.value).filter(v=>/^\d+$/.test(v)&&+v<=100).sort((a,b)=>b-a);
      const size=choices[0];
      if((!before.length || !selectPromos(j,true)) && size && +limit.value<+size) {
        limit.value=size;limit.dispatchEvent(new Event('change',{bubbles:true}));
        await until(()=>{
          const now=boxes();
          return now.length && (now.length>=+size || now[0]!==before[0] || now.length!==before.length || selectPromos(j,true));
        },'혜택 목록 갱신 미확인');
      }
      if(!boxes().length)await until(()=>boxes().length,'혜택 목록 비어 있음');
      ensure(ourPopup(j),'등록창과 연결이 끊겼습니다.');
      const a=live(j.run,j.id);
      ensure(a.phase==='혜택 선택'&&!a.problem,'작업이 바뀌었습니다.');
      selectPromos(a);
      const select=all('a.btnSubmit._submit_action').filter(e=>shown(e)&&norm(raw(e))==='선택');
      ensure(select.length===1,'혜택 적용 버튼 미확인');
      select[0].click();
    } catch(err) {phaseFail(j,err);}
  }
  // 자동 신규 양식의 등록 요청 한 건에만 한시적으로 적용한다.
  // 성공 알림 처리는 저장 확인이 아니다. 확인/취소 선택창은 변경하지 않는다.
  const ACK=KEY+'.ack';
  function registrationNotice(value){
    if(typeof value!=='string'||value.length>150)return false;
    const s=norm(value).replace(/[.!。]+$/,'');
    return /^(?:정상적으로|성공적으로)?(?:상품(?:정보)?(?:이|가|을|를|의)?)?(?:정상적으로|성공적으로)?(?:등록|저장)(?:처리)?(?:이|을)?(?:정상적으로|성공적으로)?(?:완료)?(?:되었습니다|됐습니다|하였습니다|했습니다)$/.test(s) ||
      /^(?:상품(?:정보)?)?(?:등록|저장)완료$/.test(s);
  }
  function watchRegistrationNotice(j) {
    if(!j.auto || !j.sent || page!=='new' || formWorking!==j.id || url.hash!=='#ec24-'+j.id)return;
    const scope=typeof unsafeWindow!=='undefined'?unsafeWindow:window;
    const original=scope.alert;
    let hook,observer,timer,closed=false;
    function cleanup(){
      if(closed)return;
      closed=true;
      observer?.disconnect();clearTimeout(timer);
      window.removeEventListener('pagehide',cleanup);
      try{if(hook && scope.alert===hook)scope.alert=original;}catch{}
    }
    function allowed(){
      const cur=readJob();
      return !closed && Date.now()-j.sent<45000 && cur?.auto && !cur.finished &&
        cur.id===j.id && cur.run===j.run && cur.code===j.code && cur.sent===j.sent &&
        GM_getValue(STOP,'')!==j.run;
    }
    function note(kind){
      cleanup();
      try{GM_setValue(ACK,{run:j.run,id:j.id,code:j.code,kind});}catch{}
    }
    function intercept(message){
      try{
        if(registrationNotice(message) && allowed()){note('완료 알림 자동 확인');return;}
      }catch{}
      return original.apply(scope,arguments);
    }
    try{
      hook=typeof exportFunction==='function'?exportFunction(intercept,scope):intercept;
      scope.alert=hook;
    }catch{}
    // HTML 모달은 문구와 유일한 확인 버튼을 모두 확인한 뒤 처리한다.
    const inspect=()=>{
      if(!allowed()){cleanup();return;}
      for(const box of all('dialog[open],[role="dialog"],[role="alertdialog"],.ui-dialog,.mLayer,.ec-base-layer').filter(shown)){
        const actions=all('button,a,input[type="button"],input[type="submit"],[role="button"]',box).filter(shown);
        if(actions.length!==1)continue;
        const button=actions[0];
        if(button.disabled||button.getAttribute('aria-disabled')==='true'||norm(raw(button)||button.value)!=='확인')continue;
        if(button.form && button.type==='submit')continue;
        const text=clean(box.innerText??box.textContent).replace(/확인\s*$/,'').replace(/^알림\s*/,'');
        if(!registrationNotice(text))continue;
        note('완료 안내창 자동 확인');
        button.click();return;
      }
    };
    observer=new MutationObserver(inspect);
    observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['open','class','style','hidden']});
    timer=setTimeout(cleanup,45000);
    window.addEventListener('pagehide',cleanup,{once:true});
  }
  async function autoFill(j) {
    formWorking=j.id;
    try {
      await until(()=>shown(qs('#eProductRegister')) && shown(field('ma_product_code')) && shown(qs('#eSetpromotionAdd')),
        '상품등록 양식 미확인');
      await fillProduct(j);
      let a=live(j.run,j.id);
      verify(a);
      ensure(!promoRows().length && categoryRows().length===3,'기본 설정 확인 필요');
      const register=qs('#eProductRegister');
      register.setAttribute('data-ec24-new',a.id);
      a=writeAuto(a,{phase:'혜택 선택',popupAt:Date.now()});
      qs('#eSetpromotionAdd').click();
      a=await pauseFor(j.run,j.id,()=>promoRows().length>=5,35000,'혜택 창 미응답 · 팝업 차단 여부 확인',true);
      await settleNumbers(a);checkAll(a);
      a=writeAuto(a,{phase:'혜택 검증 완료'});
      a=await pauseFor(j.run,j.id,n=>n.phase==='비공개 저장'||active(n)?.status!==NEW,65000,'마지막 중복 조회 시간 초과');
      if(active(a).status!==NEW)return;
      ensure(a.step==='filled' && !a.sent && a.approved && Date.now()-a.approved<=90000,'중복 조회 미완료');
      ensure(categoryRows().length===3 && !switches().some(e=>e.checked),'기본분류 또는 미오픈 설정 확인 필요');
      await settleNumbers(a);checkAll(a);
      ensure(shown(register)&&register===qs('#eProductRegister'),'상품등록 버튼이 변경됨');
      active(a).proof=integers.map(([n,label])=>label+'='+field(n).value).join(' / ');
      const markInvalid=e=>{
        const t=e.target,cur=readJob();
        if(!cur || cur.id!==a.id || !cur.sent || cur.invalid || cur.scan || cur.finished)return;
        const label=integers.find(([name])=>name===t.name)?.[1]||t.name||t.id||'입력란';
        try{writeAuto(cur,{invalid:label+' · '+clean(t.validationMessage).slice(0,100)});}catch{}
      };
      document.addEventListener('invalid',markInvalid,true);
      a=writeAuto(a,{sent:Date.now(),phase:'등록 요청'});
      permit(a);
      try{watchRegistrationNotice(a);}catch{}
      register.click();
    } catch(err) {
      const a=readJob();
      if(a?.id===j.id&&!a.sent && !a.problem && !a.scan && active(a)?.status===NEW)phaseFail(a,err);
    }
  }
  function auditDetail(j) {
    const link=location.origin+location.pathname+location.search;
    try {
      ensure(field('ma_product_code')?.value===j.code && field('product_name[1]')?.value===j.title,'저장된 코드 또는 이름 불일치');
      const flags=switches();
      if(flags.length!==4 || flags.some(e=>e.checked)||!['is_display','selling_status'].every(n=>[1,3].every(i=>flags.includes(qs('input[type=checkbox][name="'+n+'['+i+']"]')))))
        return {status:REVIEW,critical:true,reason:'두 쇼핑몰 진열·판매 상태 확인 필요',link};
      ensure(qs('#eSingleManageStockT')?.checked,'저장된 재고관리 미확인');
      if(!soldOutChecked())return {status:REVIEW,critical:true,reason:'저장된 품절표시 사용 미확인 · 상품을 확인하세요.',link};
      verifyFields(j);
      ensure(categoryRows().length===3 && defaults.every(hasCat),'저장된 기본분류 불일치');
      const rows=promoRows();
      ensure(rows.length===5,'저장된 혜택 건수 불일치');
      const seen=new Set();
      for(const r of rows){
        const g=rateMatch(raw(r.cells[3]),j);
        ensure(g && !seen.has(g) && raw(r.cells[2])==='회원할인','저장된 회원할인 불일치');
        const amount=j.price-j.rates[g].p;
        for(const c of [6,7,8]){
          const value=raw(r.cells[c]).replace(/[,원\s]|KRW/g,'');
          ensure((value==='-' && amount===0) || (/^\d+(?:\.0+)?$/.test(value) && +value===amount),g+'등급 할인금액 확인 필요');
        }
        seen.add(g);
      }
      return {status:DONE,link};
    } catch(e){return {status:REVIEW,reason:e.message,link};}
  }
  function autoTick(j,type) {
    const ratePage=type==='rate'||(type==='erp' && document.title.includes('특별단가리스트') && shown(qs('input.title-simple-search')));
    if(type==='rate')GM_setValue(RATE,{id:tabId,at:Date.now()});
    if(!j?.auto||j.finished){loadedRates.clear();rateRun='';return;}
    if(j.owner===tabId && j.run===liveBatch)GM_setValue(LEASE,{owner:tabId,run:j.run,at:Date.now()});
    try{permit(j);}catch{return;}
    if(j.scan || j.problem || j.sent)return;
    if(j.phase==='단가 조회' && ratePage && j.rateId===tabId && rateWorking!==j.id)void autoRates(j);
    if(j.phase==='신규 양식 입력' && page==='new' && url.hash==='#ec24-'+j.id && formWorking!==j.id)void autoFill(j);
    if(j.phase==='혜택 선택' && page==='popup' && popupWorking!==j.id && ourPopup(j))void autoPopup(j);
  }


  // 카테고리 복사는 상품목록에서 사용자가 선택한 두 상품에만 한 번 적용한다.
  const COPY=KEY+'.categories';
  let sourceHandle;
  const autoRunning=()=>{const j=readJob();return j?.auto&&!j.finished;};
  function copyState(){
    const c=GM_getValue(COPY,null);
    if(c && c.until<=Date.now()){GM_deleteValue(COPY);return null;}
    return c;
  }
  function snapshotCategories() {
    return categoryRows().map(r=>{
      const id=r.getAttribute('categorynum'),path=catLabel(r.cells[1]).split(/\s*>\s*/).map(clean);
      ensure(/^\d+$/.test(id)&&path.length<=4&&path.every(Boolean),'분류 경로를 확인할 수 없습니다.');
      return {id,path};
    });
  }
  function stillCopying(c){
    const s=copyState();
    ensure(s?.key===c.key && s.stage===c.stage && !autoRunning(),'복사가 취소되었거나 다른 작업이 시작되었습니다.');
  }
  async function copyCategories(c) {
    const existing=snapshotCategories();
    const has=id=>categoryRows().some(r=>r.getAttribute('categorynum')===id);
    const missing=c.categories.filter(x=>!has(x.id));
    for(const item of missing) {
      for(let i=0;i<item.path.length;i++){
        stillCopying(c);
        const target=item.path[i];
        const choices=()=>all('ul.eExposureCategory[depth="'+(i+1)+'"] li.category-item')
          .filter(e=>shown(e)&&catLabel(e)===target&&(i+1!==item.path.length||e.getAttribute('category_num')===item.id));
        await until(()=>choices().length===1,'분류를 찾지 못했습니다. '+item.path.join(' > '));
        const node=choices()[0];
        if(!node.classList.contains('selected') || i===item.path.length-1)node.click();
        await until(()=>node.classList.contains('selected'),'분류 선택 실패 · '+target);
        if(i+1<item.path.length)await wait(230);
      }
      stillCopying(c);
      await until(()=>shown(qs('#eCategorySelect:not(.disabled)')),'분류 적용 버튼 미확인');
      const selected=all('ul.eExposureCategory li.category-item.selected').filter(shown);
      ensure(selected.at(-1)?.getAttribute('category_num')===item.id,'선택된 분류 번호 불일치');
      qs('#eCategorySelect').click();
      await until(()=>has(item.id),'분류 적용 실패 · '+item.path.join(' > '));
    }
    stillCopying(c);
    const union=new Set([...existing,...c.categories].map(x=>x.id));
    ensure([...union].every(has)&&categoryRows().length===union.size,'대상 상품의 분류가 변경되었습니다.');
    return missing.length;
  }
  function copyBanner(msg,failed=false) {
    const p=document.createElement('div');
    p.style.cssText='position:fixed;z-index:2147483646;right:24px;bottom:42px;max-width:390px;padding:15px 18px;border-radius:12px;color:white;white-space:pre-line;box-shadow:0 5px 20px #0002;font:14px/1.6 "Malgun Gothic",sans-serif;background:'+(failed?'#943908':'#07634c');
    p.textContent=msg; document.body.append(p);
  }
  async function categoryTab() {
    const c=copyState();
    if(!c || url.hash!=='#ec24cat-'+c.key || !['read','apply'].includes(c.stage))return;
    const role=c.stage==='read'?'source':'target';
    if(c[role].href!==url.origin+url.pathname+url.search)return;
    try{
      stillCopying(c);
      await until(()=>shown(qs('#eProductModify'))&&shown(field('product_name[1]'))&&shown(qs('ul.eExposureCategory[depth="1"] li.category-item')),'상품수정 화면 로딩 실패');
      await wait(400);
      stillCopying(c);
      const name=clean(field('product_name[1]').value);
      ensure(name && name===c[role].name,'목록과 상세 상품명이 다릅니다. 목록을 새로고침하세요.');
      if(role==='source'){
        const categories=snapshotCategories();
        ensure(categories.length,'원본 상품에 선택된 분류가 없습니다.');
        GM_setValue(COPY,{...c,stage:'target',categories});
        return;
      }
      ensure(c.source.no!==c.target.no,'원본과 대상이 같습니다.');
      const unchanged=()=>JSON.stringify([field('product_name[1]')?.value,field('ma_product_code')?.value,
        field('product_buy')?.value,field('product_price[1]')?.value,field('product_price[3]')?.value,
        field('sp_stock_number')?.value,switches().map(e=>[e.name,e.checked])]);
      const before=unchanged();
      const count=await copyCategories(c);
      stillCopying(c);
      ensure(before===unchanged(),'분류 외 항목이 변경되었습니다.');
      const msg=count?'원본 분류 '+c.categories.length+'개 중 '+count+'개 추가 · 기존 분류 유지':'모든 분류가 이미 있습니다.';
      const saving=count>0&&c.save;
      const note=msg+(count?(saving?'\n상품수정 요청 · 안내를 확인하세요.':'\n내용을 확인한 뒤 상품수정을 누르세요.'):'');
      GM_setValue(COPY,{...c,stage:'done',note});copyBanner(note);
      if(saving)qs('#eProductModify').click();
    } catch(err){
      const note='카테고리 복사 중단 · '+err.message+'\n자동으로 저장하지 않았습니다. 변경된 양식은 닫아 주세요.';
      if(copyState()?.key===c.key)GM_setValue(COPY,{...c,stage:'done',note});
      copyBanner(note,true);
    }
  }
  function pickCategory(e) {
    const c=copyState();
    if(!c || autoRunning() || !['source','target','read','apply'].includes(c.stage))return;
    const a=e.target?.closest?.('table.eChkColor a.eProductDetail._product_code,table.eChkColor a.ec-product-list-productname');
    if(!a)return;
    e.preventDefault();e.stopImmediatePropagation();
    if(c.stage==='read'||c.stage==='apply'){tell('처리 중입니다. 잠시 기다려 주세요.');return;}
    const tr=a.closest('tr'),link=qs('a.eProductDetail._product_code',tr),title=qs('a.ec-product-list-productname',tr);
    if(!link||!title)return tell('상품명 또는 상품코드를 확인할 수 없습니다.',true);
    const u=new URL(link.href),no=u.searchParams.get('product_no');
    if(u.origin!==url.origin || u.pathname.toLowerCase()!=='/disp/admin/shop1/product/productregister'||
      !/^\d+$/.test(no||'')||u.hash||title.href!==link.href)return tell('상품 상세 링크가 일치하지 않습니다.',true);
    if(c.source?.no===no)return tell('원본과 다른 상품을 선택하세요.',true);
    const mode=c.stage==='source'?'read':'apply';
    const next={...c,key:crypto.randomUUID(),stage:mode,[c.stage]:{no,name:raw(title),href:u.href}};
    GM_setValue(COPY,next);render(true);
    const handle=GM_openInTab(u.href+'#ec24cat-'+next.key,{active:mode==='apply',insert:true,setParent:true});
    if(mode==='read')sourceHandle=handle;
  }
  function categoryControls(){
    const c=copyState();
    if(c?.stage!=='read'&&sourceHandle){try{sourceHandle.close();}catch{}sourceHandle=null;}
    if(autoRunning())return;
    if(!c||c.stage==='done'){
      catButton();
      el('hr','');
      if(c?.note)el('p',c.note,'small');
      const label=el('label',''),auto=el('input','','',label);
      auto.type='checkbox';auto.style.width='auto';label.append(' 대상 클릭 시 분류 추가 후 바로 저장');
      button('카테고리 복사',()=>{
        ensure(!autoRunning(),'일괄 작업이 끝난 뒤 실행하세요.');
        GM_setValue(COPY,{key:crypto.randomUUID(),stage:'source',save:auto.checked,until:Date.now()+10*60000});
        return '먼저 원본 상품명 또는 상품코드를 클릭하세요.';
      });
    } else {
      el('b',({source:'① 원본 상품 클릭',read:'원본 분류 읽는 중',target:'② 대상 상품 클릭',apply:'대상 분류 적용 중'})[c.stage]);
      if(c.source)el('p',c.source.name+' · '+(c.categories?.length||0)+'개 분류');
      if(c.categories){
        const d=el('details','');el('summary','원본 전체 분류','',d);
        for(const cat of c.categories)el('p',cat.path.join(' > '),'small',d);
      }
      el('p',c.save?'대상 클릭 시 추가 후 자동 저장':'기존 분류 유지 · 추가 후 직접 저장','small');
      button('복사 취소',()=>{GM_deleteValue(COPY);},true);
    }
    el('hr','');
  }

  // 상품목록에서 읽기 전용으로 실행. 상품 편집 탭 및 등록 큐를 사용하지 않는다.
  const catLinks='table.eChkColor a.eProductDetail._product_code';
  let catRun=null,catButtonEl,catInfo,catSummary='';
  function numericCatCount(value){
    const m=norm(value).match(/^(?:총)?(\d{1,5})(?:개|건)?$/);
    return m?Number(m[1]):null;
  }
  function listedCount(a){
    const tr=a.closest('tr'),head=tr.closest('table').tHead?.rows[0];
    if(tr.hasAttribute('data-category-count'))return numericCatCount(tr.getAttribute('data-category-count'));
    if(!head || head.cells.length!==tr.cells.length)return null;
    const idx=Array.from(head.cells).findIndex(c=>/^(상품분류|카테고리)(수|개수)?$/.test(norm(c.textContent)));
    if(idx<0)return null;
    const cell=tr.cells[idx],text=norm(cell.textContent);
    if(/^(미분류|분류없음|카테고리없음)$/.test(text))return 0;
    if(!/(수|개수)$/.test(norm(head.cells[idx].textContent))&&!/(개|건)$/.test(text))return null;
    return numericCatCount(text);
  }
  // 실제 카페24 분류표는 숨은 예시 행에도 eSelectedCategoryRow 클래스를 붙인다.
  // 예시 행과 '선택된 상품분류 내역이 없습니다' 행은 실제 분류 수에 포함하지 않는다.
  function countFromDetail(doc,rendered=false){
    if(!doc)return null;
    const bodies=all('tbody.eSelectedCategoryTbody',doc);
    if(bodies.length>1)return null;
    const root=bodies[0]||doc;
    const rows=all('tr.eSelectedCategoryRow:not(#eSelectedCategoryTemplate)',root);
    const ids=new Set();
    for(const row of rows){
      const a=clean(row.getAttribute('categorynum'));
      const b=clean(qs('td.eSelectedCategoryName[categorynum]',row)?.getAttribute('categorynum'));
      if(a&&b&&a!==b)return null;
      const id=a||b;
      if(!/^\d+$/.test(id))return null;
      ids.add(id);
    }
    if(ids.size)return ids.size;
    const empty=qs('tr#eEmptyCategoryList',root);
    if(empty){
      if(!rendered || empty.hidden || empty.classList.contains('displaynone') ||
        empty.style.display==='none' || doc.defaultView?.getComputedStyle(empty).display==='none')return null;
      return norm(empty.textContent).includes('선택된상품분류내역이없습니다')?0:null;
    }
    if(!qs('#eProductModify',doc)||!qs('#eCategorySelect',doc))return null;
    return all('td,p,caption',root).some(e=>!e.closest('[hidden],.displaynone') && e.style.display!=='none' &&
      /^(?:선택된|등록된|선택한|지정된)?(?:상품분류|분류|카테고리)(?:가|이)?(?:내역이)?(?:없습니다|없음|0개)\.?$/.test(norm(e.textContent)))?0:null;
  }
  // HTML에 예시 행만 있으면 같은 관리자 주소에서 분류가 렌더링될 시간을 준다.
  // 별도의 상품 탭, 클릭, 양식 제출 없이 최대 두 화면만 동시에 읽는다.
  async function renderedCount(href,run){
    while(run.frames.size>=2 && run===catRun && !run.error)await wait(100);
    if(run!==catRun||run.error)return null;
    const f=document.createElement('iframe');
    f.setAttribute('sandbox','allow-scripts allow-same-origin');
    f.setAttribute('aria-hidden','true');f.tabIndex=-1;
    f.style.cssText='position:fixed;left:-5000px;top:0;width:1280px;height:900px;opacity:0;pointer-events:none;border:0';
    f.src=href;run.frames.add(f);
    try{
      document.body.append(f);
      let prev=null,since=0;
      const end=Date.now()+10000;
      while(run===catRun&&!run.error&&Date.now()<end){
        await wait(150);
        const doc=f.contentDocument;
        if(!doc||doc.readyState!=='complete'||doc.URL==='about:blank')continue;
        const actual=new URL(doc.URL),target=new URL(href);
        if(actual.origin!==target.origin||actual.pathname.toLowerCase()!==target.pathname.toLowerCase()||
          actual.searchParams.get('product_no')!==target.searchParams.get('product_no'))return null;
        const n=countFromDetail(doc,true);
        if(n!==prev){since=Date.now();prev=n;}
        if(n!==null && Date.now()-since>=(n===0?1800:450))return n;
      }
      return null;
    }finally{run.frames.delete(f);f.remove();}
  }
  function catBlocked(){
    return autoRunning() || ['source','target','read','apply'].includes(copyState()?.stage);
  }
  function catUI(){
    if(!catButtonEl?.isConnected)return;
    catButtonEl.textContent=catRun?'카테고리 확인 중지':'카테고리 확인';
    catInfo.textContent=catRun?catRun.done+' / '+catRun.total+'건 확인 · 3개 이하 '+catRun.hits+'건':
      catSummary||'버튼을 누르면 현재 페이지에서 분류 0~3개인 상품만 표시합니다.';
  }
  function cancelCatCheck(){
    if(!catRun)return;
    catSummary='중지 · '+catRun.done+' / '+catRun.total+'건 확인';
    const old=catRun;catRun=null;
    for(const f of old.frames)f.remove();
    catUI();
  }
  function catButton(){
    catButtonEl=el('button','','minor');catButtonEl.type='button';
    catInfo=el('p','','small');
    catButtonEl.onclick=()=>{
      if(catRun)cancelCatCheck();
      else if(catBlocked()){catSummary='진행 중인 작업을 완료하세요.';catUI();}
      else startCategoryCheck();
    };
    catUI();
  }
  async function detailCount(href,run){
    const res=await readHTML(href);
    if(res?.error)return {error:res.error};
    if(!res?.doc || catRun!==run)return {n:null,why:'상세 응답 없음'};
    const doc=res.doc,n=countFromDetail(doc);
    if(n!==null)return {n};
    if(!qs('.eSelectedCategoryTbody,#eSelectedCategoryTemplate,#eProductModify,#eCategorySelect',doc))
      return {n:null,why:'분류표 없음'};
    const value=await renderedCount(href,run);
    return {n:value,why:'분류 로딩 미확인'};
  }


  function catMark(x,n){
    if(n>3)return;
    const badge=document.createElement('span');
    badge.dataset.ec24Catcount=String(n);badge.textContent='카테고리 '+n+'개';
    badge.style.cssText='display:inline-block;vertical-align:middle;margin:2px 0 2px 6px;border-radius:4px;padding:2px 6px;background:#fff0ce;color:#934000;font:700 12px/18px "Malgun Gothic",sans-serif;white-space:nowrap';
    x.title.after(badge);
  }
  function startCategoryCheck(){
    const items=all(catLinks).filter(shown).map(a=>({
      a,title:qs('a.ec-product-list-productname',a.closest('tr'))||a,href:detailLink(a),listed:listedCount(a)
    }));
    for(const e of all('span[data-ec24-catcount]'))e.remove();
    if(!items.length){catSummary='현재 페이지에서 상품코드 링크를 찾지 못했습니다.';catUI();return;}
    const run=catRun={total:items.length,done:0,read:0,hits:0,error:'',frames:new Set(),requests:new Map(),issues:new Map()};
    const pending=[];
    const apply=(x,n,why)=>{
      if(catRun!==run)return;
      run.done++;
      if(Number.isInteger(n)&&n>=0&&x.title.isConnected&&x.a.isConnected&&detailLink(x.a)===x.href){
        catMark(x,n);run.read++;if(n<=3)run.hits++;
      }else{
        const msg=why||'목록 변경';
        run.issues.set(msg,(run.issues.get(msg)||0)+1);
      }
      catUI();
    };
    for(const x of items){
      if(x.listed!==null)apply(x,x.listed);
      else if(!x.href)apply(x,null,'상세 주소 미확인');
      else pending.push(x);
    }
    catUI();
    let next=0;
    const poll=async()=>{
      while(catRun===run&&!run.error&&next<pending.length){
        if(catBlocked()){cancelCatCheck();return;}
        const x=pending[next++];
        if(!x.a.isConnected||detailLink(x.a)!==x.href){run.error='목록이 변경되어 중지했습니다.';return;}
        if(!run.requests.has(x.href))
          run.requests.set(x.href,detailCount(x.href,run).catch(()=>({n:null,why:'조회 오류'})));
        const result=await run.requests.get(x.href);
        if(catRun!==run)return;
        if(result.error){run.error=result.error;return;}
        apply(x,result.n,result.why);
      }
    };
    void Promise.all(Array.from({length:Math.min(4,pending.length)},poll)).finally(()=>{
      if(catRun!==run)return;
      catRun=null;
      catSummary='분류 확인 '+run.read+' / '+run.total+'건 · 3개 이하 '+run.hits+'건'+
        (run.read<run.total?' · 미확인 '+(run.total-run.read)+'건':'')+(run.error?'\n'+run.error:'')+
        (run.issues.size?'\n'+[...run.issues].map(([why,n])=>why+' '+n+'건').join(' · '):'');
      catUI();
    });
  }


  // 검토 요청은 등록 큐를 변경하지 않는다. 원본은 요청에 포함된 상품만 잠시 공유한다.
  const reviewTitle=s=>clean(s).replace(/\s*적요확인요망\s*$/,'').trim();
  const inspectQ=KEY+'.verify.request',replyKey=(id,type)=>KEY+'.verify.'+id+'.'+type;
  const reviewBusy=()=>{const j=readJob();return !!j&&!j.finished;};
  function visiblePrices(rows,codes){
    const prices=[];
    for(const r of rows){
      const g=norm(r.특별단가그룹명).match(/^([A-E])등급$/)?.[1];
      if(g&&codes.has(r.품목코드))prices.push({code:r.품목코드,g,amount:clean(r.적용단가),vat:clean(r.Vat포함여부)});
    }
    return prices;
  }
  const completeReviewRates=rows=>grades.every(g=>rows?.filter(x=>x.g===g).length===1);
  function reviewRateTab(){
    for(const bar of all('ul.nav-tabs').filter(shown)){
      const links=all('li > a',bar).filter(shown);
      if(links.some(a=>norm(raw(a))==='특별단가그룹')&&links.some(a=>norm(raw(a))==='품목그룹별'))
        return links.find(a=>norm(raw(a))==='품목별');
    }
  }
  async function fetchReviewPrices(code,check){
    const wanted=new Set([code]);
    const pane=reviewRateTab();
    let grid=erpGrid(true);
    check();
    ensure(!all('[role="dialog"][aria-modal="true"]').some(shown),'특별단가 탭에 열린 팝업을 확인하세요.');
    if(pane&&!pane.parentElement.classList.contains('active')){
      pane.click();
      await until(()=>{check();return reviewRateTab()?.parentElement.classList.contains('active')&&erpGrid(true)?.type==='rate';},'특별단가 품목별 탭 전환 지연');
      grid=erpGrid(true);
    }
    if(grid?.type!=='rate'&&pane){
      await until(()=>{check();return erpGrid(true)?.type==='rate';},'품목별 표가 로드되지 않았습니다.');
      grid=erpGrid(true);
    }
    ensure(grid?.type==='rate','특별단가등록 → 품목별 화면을 확인하세요.');
    const prices=()=>{const g=erpGrid(true);return g?.type==='rate'?visiblePrices(g.rows,wanted):[];};
    let best=prices();
    if(completeReviewRates(best))return best;
    for(const mode of ['빠른 검색','상세 검색']){
      check();
      const current=reviewRateTab();
      ensure(!current||current.parentElement.classList.contains('active'),'특별단가 탭이 변경되었습니다.');
      const search=all('input.title-simple-search').find(shown);
      if(mode==='빠른 검색'){
        if(!search)continue;
        try{quickCodeSearch(search,code);}catch{continue;}
      }else{
        if(!all('button[data-cid="tgHeaderSearch"],input[data-cid="txtSProdCd"]').some(shown)){
          ensure(best.length,'품목별 검색 결과를 확인하지 못했습니다.');break;
        }
        await detailedLookup({code},check);
      }
      let prev='';
      const limit=Date.now()+(mode==='빠른 검색'?3100:4900);
      while(Date.now()<limit){
        await wakeOnChange(190,null,true);check();
        const found=prices(),sig=JSON.stringify(found);
        if(found.length&&prev===sig){
          best=found;
          if(completeReviewRates(best))return best;
        }
        prev=sig;
      }
    }
    return best;
  }

  // 값 변경 이벤트를 놓치는 백그라운드 탭은 기존 화면 갱신 주기에 같은 요청을 한 번만 수신한다.
  let handledReview='';
  async function sendReviewSource(req){
    if(!req?.id||req.id===handledReview||!Array.isArray(req.codes)||req.until<Date.now()||
       (req.target&&req.target!==tabId))return;
    const valid=()=>req.until>=Date.now()&&GM_getValue(inspectQ,null)?.id===req.id;
    if(!valid())return;
    const grid=erpGrid(true),pane=reviewRateTab();
    const type=req.target?'rate':pane?'rate':grid?.type;
    if(!type)return;
    handledReview=req.id;
    const wanted=new Set(req.codes),names=new Set(req.names||[]),entries=[];
    let reason='';
    try{
      if(req.target){
        const check=()=>{
          ensure(valid()&&!reviewBusy(),'원본 요청이 만료되었거나 다른 작업이 진행 중입니다.');
          ensure(!catBlocked(),'다른 작업이 진행 중입니다.');
        };
        ensure(req.codes.length===1&&codeOK(req.codes[0]),'품목코드 확인 필요');
        entries.push(...await fetchReviewPrices(req.codes[0],check));
        if(!entries.length)reason='품목별 검색에서 일치하는 코드가 없습니다.';
      }else if(type==='buy'){
        for(const row of grid.rows){
          const code=row.품목코드;
          try{
            const fields=purchaseFields(row),item={...fields,title:reviewTitle(fields.baseTitle)};
            if(wanted.has(code)||names.has(norm(item.title)))entries.push(item);
          }catch(e){if(wanted.has(code))entries.push({code,invalid:true,reason:e.message});}
        }
      }else if(grid?.type==='rate')entries.push(...visiblePrices(grid.rows,wanted));
    }catch(e){reason=e.message||'특별단가 조회 실패';}
    if(valid())GM_setValue(replyKey(req.id,type),{tabId,entries,reason,ready:grid?.type==='rate'});
  }
  function receiveReview(req){
    if(req?.id&&req.id!==handledReview)void sendReviewSource(req).catch(e=>console.warn('상품등록 검토',e.message));
  }
  if(isERP&&typeof GM_addValueChangeListener==='function'){
    GM_addValueChangeListener(inspectQ,(_k,_o,req)=>receiveReview(req));
  }
  async function reviewSources(run){
    const src={buy:new Map(),rate:new Map(),titles:new Map(),issues:new Map()},items=run.items.filter(x=>x.read&&!x.preorder);
    const codes=[...new Set(items.map(x=>x.code).filter(c=>codeOK(c)&&c!=='-'))];
    const add=(map,key,item)=>{
      if(!map.has(key))map.set(key,[]);
      map.get(key).push(item);
    };
    if(!items.length)return src;
    let priceTab='',ready=false,misses=0;
    const need=c=>{
      const rows=src.buy.get(c);
      return !completeReviewRates(src.rate.get(c))&&!(rows?.length===1&&!rows[0].invalid&&fullHints(rows[0]));
    };
    async function ask(target,query,names){
      const id=crypto.randomUUID(),until=Date.now()+(target?23500:4300),seen=new Set(),keys=[];
      let bought=false,reason='',wake=null;
      const accept=(type,r)=>{
        if(run.stop||!r?.tabId||seen.has(r.tabId)||!Array.isArray(r.entries)||target&&r.tabId!==target)return;
        seen.add(r.tabId);
        if(type==='rate'){
          if(!priceTab||(!ready&&r.ready)){priceTab=r.tabId;ready=r.ready;}
          reason=r.reason||'';
          const groups=new Map();
          for(const row of r.entries)add(groups,row.code,row);
          for(const [c,rows] of groups){
            const old=src.rate.get(c);
            if(!old||completeReviewRates(rows)||(!completeReviewRates(old)&&rows.length>old.length))src.rate.set(c,rows);
          }
        }else{
          bought=true;
          for(const row of r.entries){
            add(src.buy,row.code,row);
            if(row.title)add(src.titles,norm(row.title),row);
          }
        }
        wake?.();
      };
      try{
        for(const type of target?['rate']:['buy','rate']){
          const k=replyKey(id,type);
          let l;
          if(typeof GM_addValueChangeListener==='function'&&typeof GM_removeValueChangeListener==='function')
            l=GM_addValueChangeListener(k,(_k,_v,r)=>accept(type,r));
          keys.push({type,k,l});
        }
        GM_setValue(inspectQ,{id,codes:query,names,target,until});
        const end=Date.now()+ (target?23500:4300);
        for(let poll=0;!run.stop&&Date.now()<end&&poll<(target?122:23);poll++){
          for(const {k,type} of keys)accept(type,GM_getValue(k,null));
          if(target?seen.size:bought&&(priceTab||!query.some(need)))break;
          if(GM_getValue(inspectQ,null)?.id!==id){reason='검토 요청이 바뀌었습니다.';break;}
          await new Promise(resolve=>{
            const timer=setTimeout(resolve,200);
            wake=()=>{clearTimeout(timer);resolve();};
          });
          wake=null;
        }
        for(const {k,type} of keys)accept(type,GM_getValue(k,null));
      }finally{
        if(GM_getValue(inspectQ,null)?.id===id)GM_deleteValue(inspectQ);
        for(const {k,l} of keys){if(l!=null)GM_removeValueChangeListener(l);GM_deleteValue(k);}
      }
      return {ok:!!seen.size,reason};
    }
    await ask('',codes,items.map(x=>norm(reviewTitle(x.data.name))));
    if(!priceTab&&run.search){
      const last=GM_getValue(RATE,null);
      if(last?.id&&Date.now()-last.at<20000)priceTab=last.id;
    }
    const todo=codes.filter(need);
    for(const [i,c] of todo.entries()){
      if(run.stop||reviewBusy()||catBlocked())break;
      if(!run.search){src.issues.set(c,'특별단가 자동 검색 꺼짐');continue;}
      if(!priceTab){src.issues.set(c,'특별단가등록 탭 응답 없음 · 같은 버전으로 탭을 새로고침하세요.');continue;}
      if(misses>=2){src.issues.set(c,'특별단가 탭 연속 응답 지연 · 검색 보류');continue;}
      run.phase='특별단가 조회 '+(i+1)+' / '+todo.length+' · '+c;render(true);
      const response=await ask(priceTab,[c],[]);
      misses=response.ok?0:misses+1;
      if(need(c))src.issues.set(c,response.reason||(response.ok?'품목별 조회에서 일부 등급을 확인하지 못했습니다.':'특별단가 탭 검색 응답 시간 초과'));
    }
    run.rateCount=items.filter(x=>completeReviewRates(src.rate.get(x.code))).length;
    return src;
  }


  const reviewPrices=integers.filter(([n])=>['product_buy','product_custom[1]','product_price[1]'].includes(n));
  const reviewNames=['product_name[1]','ma_product_code','purchase_prd_name','product_tag',
    ...[2,3,5].map(i=>'add_option_value[custom_option'+i+']'),...reviewPrices.map(([name])=>name)];
  function reviewData(doc){
    const get=n=>qs('[name="'+n+'"]',doc);
    const title=get('product_name[1]'),code=get('ma_product_code')||qs('#ma_product_code',doc);
    if(!title||!code)return null;
    const data={name:clean(title.value),code:clean(code.value)};
    const valid=e=>!e.closest('[hidden],.displaynone,template') && e.style.display!=='none';
    const v={};
    for(const n of reviewNames){const e=get(n);if(e)v[n]=clean(e.value);}
    const table=all('table',doc).find(t=>norm(t.caption?.textContent)==='할인혜택내역');
    const rows=table?Array.from(table.rows).filter(r=>r.cells.length>=4 && /^\d+$/.test(clean(r.cells[1].textContent))):all('tr.eSetPromotionRow',doc);
    // A~E 회원할인만 검토한다. 다른 프로모션은 혜택 수에도 포함하지 않는다.
    const promos=rows.filter(valid).map(r=>Array.from(r.cells,c=>clean(c.textContent)))
      .filter(c=>c[2]==='회원할인' && /^[A-E]등급/.test(norm(c[3])));
    const secondary=get('product_name[3]');if(secondary)v['product_name[3]']=clean(secondary.value);
    return {...data,v,shopTitle:secondary?.value,independentName:!!secondary&&!secondary.disabled&&!secondary.readOnly,
      hasPromoTable:!!table||!!promos.length||!!qs('#eSetpromotionAdd',doc),promos};
  }
  function reviewReady(d){
    return !!d && reviewNames.every(n=>n in d.v) && d.promos.length>=5 &&
      reviewPrices.every(([n])=>d.v[n]!=='') && !!d.v.product_tag && !!d.v['add_option_value[custom_option2]'];
  }
  function assessReview(d,src){
    const errors=[],notes=[],v=d.v;
    const fail=s=>errors.push(s),note=s=>notes.push(s);
    const value=(n,label)=>{
      if(!(n in v)){note(label+' 항목 미확인');return null;}
      return v[n];
    };
    const diff=(label,a,b)=>fail(label+' '+(a||'공란')+' → '+(b||'공란'));
    const compare=(label,a,b)=>{if(a!==null && a!==b)diff(label,a,b);};
    const readNumber=(s,label)=>{
      try{return +wholeNumber(s,label);}catch{fail(label+' 형식 오류 ('+(s||'공란')+')');return null;}
    };
    if(!codeOK(d.code)||d.code==='-')fail('자체 상품코드 누락 또는 형식 오류');
    const list=src.buy.get(d.code)||[];
    const ref=list.length===1&&!list[0].invalid?list[0]:null;
    if(!ref)note(list.length>1?'구매현황 동일 코드 여러 행':list.length?'구매현황 · '+(list[0].reason||'원본 확인 필요'):'구매현황 원본 없음');
    const name=reviewTitle(d.name),titleMatches=src.titles.get(norm(name))||[];
    if(!ref&&!list.length&&titleMatches.length===1&&titleMatches[0].code!==d.code)note('동일 상품명의 구매 품목코드 '+titleMatches[0].code+' · 코드 확인 필요');
    if(d.shopTitle!=null&&reviewTitle(d.shopTitle)!==name)diff('이가라인몰 상품명',reviewTitle(d.shopTitle),name);
    const match=name.match(/^\[([\d,]+)\]\s*(.+)$/);
    let price;
    try{price=num(match?.[1],'상품명 가격');}catch{fail('상품명 앞 [소비자가] 또는 상품명 오류');}
    if(/\[\s*\d+(?:\s*[*x×]\s*\d+\s*=\s*\d+)?\s*(?:EA)?\s*\]$/i.test(name))fail('상품명에 박스 규격 포함');
    if(ref)compare('상품명',name,reviewTitle(ref.title));
    const base=ref?.price||price;
    for(const [n,label] of reviewPrices){
      const s=value(n,label);if(s===null)continue;
      const a=readNumber(s,label);if(a===null)continue;
      if(base!=null && a!==base)diff(label,s,String(base));
      else if(!a)fail(label+' 0원');
    }
    const tag=value('product_tag','검색어'),supply=value('purchase_prd_name','공급사 상품명');
    const [outer,inner,box]=[2,3,5].map((i,k)=>value('add_option_value[custom_option'+i+']',['아웃박스','인박스','인박스바코드'][k]));
    if(ref){
      if(tag!==null&&norm(tag)!==norm(ref.vendor)&&!tag.split(/[,\n;]/).some(t=>norm(t)===norm(ref.vendor)))fail('검색어에 거래처 누락 · '+ref.vendor);
      compare('공급사 상품명·위치',supply,ref.supplyName);
      compare('인박스바코드',box,ref.box);
      if(outer!==null && norm(outer).toUpperCase()!==norm(ref.outer).toUpperCase() && !(ref.outer.endsWith("EA")===false && norm(outer).toUpperCase()===ref.outer+"EA"))diff('아웃박스',outer,ref.outer);
      if(inner!==null)compare('인박스',norm(inner).toUpperCase(),ref.inner);
    }else{
      if(tag==='')fail('거래처 검색어 공란');
      if(supply!==null && box!==null && (supply.split('#')[0]!==box || /#$|##/.test(supply)))fail('공급사 상품명과 인박스바코드 또는 #위치 불일치');
      const m=norm(outer).match(/^([1-9]\d*)\*([1-9]\d*)=([1-9]\d*)(?:EA)?$/i);
      if(outer!==null && (!m || +m[1]*+m[2]!==+m[3]))fail('아웃박스 규격·곱셈 오류 ('+(outer||'공란')+')');
      if(inner!==null && (!/^[1-9]\d*EA$/i.test(norm(inner)) || (m&&parseInt(inner,10)!==+m[1])))fail('인박스 수량 오류 ('+(inner||'공란')+')');
    }
    const rates=src.rate.get(d.code)||[],seen=new Set(),unverified=[];
    if(!d.hasPromoTable)note('할인혜택 내역 미확인');
    else{
      if(d.promos.length!==5)fail('A~E 회원할인 '+d.promos.length+'건 / 기준 5건');
      for(const cells of d.promos){
        const m=norm(cells[3]).match(/^([A-E])등급(\d+(?:\.\d+)?)%공급\((\d+(?:\.\d+)?)%할인\)/);
        if(cells[2]!=='회원할인'||!m){fail('회원할인 혜택명·유형 확인 · '+(cells[3]||'공란'));continue;}
        const g=m[1],ratio=+m[2],discount=+m[3];
        if(seen.has(g))fail(g+'등급 혜택 중복');
        seen.add(g);
        if(ratio<=0 || ratio>100 || Math.abs(ratio+discount-100)>1e-6)fail(g+'등급 공급률·할인율 합계 오류');
        if(!base)continue;
        const amount=Math.round(base*ratio/100),rows=rates.filter(x=>x.g===g);
        let expectedPrice=ref?.hints[g];
        if(rows.length===1 && rows[0].vat==='포함'){
          try{
            const p=num(rows[0].amount,g);
            if(expectedPrice && p!==expectedPrice)note(g+'등급 구매현황과 특별단가 불일치');
            expectedPrice=p;
          }catch{note(g+'등급 특별단가 형식 확인');}
        }else if(rows.length)note(g+'등급 특별단가 중복 또는 VAT 확인');
        if(!expectedPrice)unverified.push(g);
        else if(expectedPrice!==amount){
          const target=+(100*expectedPrice/base).toFixed(4);
          diff(g+'등급 공급률',ratio+'% ('+amount+'원)',target+'% ('+expectedPrice+'원)');
        }
        const expectedDiscount=base-(expectedPrice||amount);
        if(cells.length<9)note(g+'등급 할인금액 미확인');
        else for(const idx of [6,7,8]){
          const t=cells[idx].replace(/[,원\s]|KRW/g,'');
          if(t==='-' && expectedDiscount===0)continue;
          if(!/^\d+(?:\.0+)?$/.test(t)){if(t==='-'&&expectedDiscount!==0)fail(g+'등급 할인금액 누락');else note(g+'등급 할인금액 미확인');break;}
          if(+t!==expectedDiscount)diff(g+'등급 '+['PC','모바일','브랜드앱'][idx-6]+' 할인금액',t,String(expectedDiscount));
        }
      }
      const absent=grades.filter(g=>!seen.has(g));
      if(absent.length)fail(absent.join('·')+'등급 혜택 누락');
      if(unverified.length)note(unverified.sort().join('·')+'등급 미확인 · '+(src.issues?.get(d.code)||'품목별 단가 원본 확인 필요'));
    }
    return {errors:[...new Set(errors)],notes:[...new Set(notes)],matched:!!ref};
  }

  // 상세 HTML의 동적 항목이 비어 있으면 같은 몰에서 최대 두 화면만 읽는다.
  async function renderedAudit(href,run,checkPreorder=false){
    while(run.frames.size>=2&&!run.stop)await wait(110);
    if(run.stop)return null;
    const f=document.createElement('iframe');
    f.setAttribute('sandbox','allow-scripts allow-same-origin');
    f.setAttribute('aria-hidden','true');f.tabIndex=-1;
    f.style.cssText='position:fixed;left:-5000px;top:0;width:1280px;height:900px;opacity:0;pointer-events:none;border:0';
    f.src=href;run.frames.add(f);
    let prev='',since=0;
    try{
      document.body.append(f);
      const end=Date.now()+10500;
      while(!run.stop&&Date.now()<end){
        await wait(180);
        const doc=f.contentDocument;
        if(!doc||doc.readyState!=='complete'||doc.URL==='about:blank')continue;
        const here=new URL(doc.URL),target=new URL(href);
        if(here.origin!==target.origin||here.pathname.toLowerCase()!==target.pathname.toLowerCase()||
           here.searchParams.get('product_no')!==target.searchParams.get('product_no'))return null;
        if(checkPreorder&&preorderDoc(doc))return {preorder:true};
        const d=reviewData(doc);
        if(!d)continue;
        const serial=JSON.stringify(d);
        if(serial!==prev){prev=serial;since=Date.now();}
        if(Date.now()-since>=(reviewReady(d)?500:2100))return d;
      }
      return null;
    }finally{f.remove();run.frames.delete(f);}
  }
  let reviewing=null,lastReview=null,reviewSearch=true;
  // 검토 전용. 상품명에 적힌 사전예약은 등록·카테고리 기능과 별개로 취급한다.
  const preorderTitle=value=>norm(value||'').replace(/[\u200b-\u200d\ufeff]/g,'').includes('사전예약');
  const preorderDoc=doc=>preorderTitle(qs('[name="product_name[1]"]',doc)?.value);
  function preorderRow(x){
    const name=x.name;
    if(name)return preorderTitle(raw(name))||preorderTitle(name.title);
    const tr=x.a.closest('tr'),table=tr?.closest('table');
    const i=Array.from(table?.tHead?.rows[0]?.cells||[]).findIndex(c=>norm(raw(c))==='상품명');
    const cell=tr?.cells[i]?.cloneNode(true);
    if(!cell)return false;
    for(const tag of all('[data-ec24-check]',cell))tag.remove();
    return preorderTitle(cell.textContent);
  }
  function skipPreorder(x){
    x.preorder=true;
    if(!x.a.isConnected || (x.href && detailLink(x.a)!==x.href))return;
    const tag=document.createElement('span');
    tag.dataset.ec24Check='audit';tag.textContent='사전예약';tag.title='상품등록 검토 제외';
    tag.style.cssText='display:block;width:fit-content;margin:4px 0;padding:3px 7px;font:bold 12px/1.5 "Malgun Gothic",sans-serif;border-radius:5px;color:#164da2;background:#dbeaff';
    (x.name||x.a).after(tag);
  }
  function reviewList(){
    return all(catLinks).filter(shown).map(a=>{
      const tr=a.closest('tr'),name=qs('a.ec-product-list-productname',tr);
      const table=tr.closest('table'),idx=Array.from(table.tHead?.rows[0]?.cells||[]).findIndex(c=>norm(raw(c))==='자체상품코드');
      const href=detailLink(a),box=qs('input.rowChk._product_no',tr)||qs('input[type=checkbox]',tr);
      return {a,name,href:href&&(!name||detailLink(name)===href)?href:'',
        label:raw(name)||raw(a),code:idx>=0?raw(tr.cells[idx]):'',selected:!!box?.checked,notes:[],errors:[]};
    });
  }
  function clearReview(){
    for(const e of all('[data-ec24-check="audit"]'))e.remove();
    for(const e of all('[data-ec24-issue]'))e.removeAttribute('data-ec24-issue');
    lastReview=null;
  }
  const stateOf=x=>x.preorder?'사전예약':x.errors.length?'차이 있음':!x.read?'미조회':x.notes.length?'일부 확인':'일치';
  function showReviewIssue(x){
    if(!x.a.isConnected||detailLink(x.a)!==x.href)return;
    const anchor=x.name||x.a;
    if(!x.errors.length&&!x.notes.length)return;
    const tag=document.createElement('span');tag.dataset.ec24Check='audit';
    const bad=!!x.errors.length;
    tag.style.cssText='display:block;width:fit-content;max-width:100%;margin:4px 0;padding:3px 7px;font:bold 12px/1.5 "Malgun Gothic",sans-serif;border-radius:5px;white-space:normal;overflow-wrap:anywhere;'+
      (bad?'color:#b90018;background:#ffe6eb':'color:#855308;background:#fff3d4');
    if(bad)anchor.setAttribute('data-ec24-issue','1');
    tag.textContent=bad?x.errors.slice(0,2).join(' · ')+(x.errors.length>2?' 외 '+(x.errors.length-2)+'건':''):stateOf(x)+' · '+x.notes[0];
    tag.title=[...x.errors,...x.notes,'클릭하여 상세 수정'].join('\n');anchor.after(tag);x.mark=tag;
    tag.style.cursor='pointer';tag.setAttribute('role','button');tag.tabIndex=0;
    tag.onclick=e=>{e.preventDefault();e.stopPropagation();if(lastReview?.items.includes(x)&&!editInFlight)editReviewDialog(lastReview,x);};
    tag.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();tag.click();}};
  }
  // 검토 결과와 연결된 수정안. 선택한 입력란과 회원 등급만 상품별로 묶는다.
  const editKey=KEY+'.editPlan.v271';
  const editPrices=new Set(reviewPrices.map(([n])=>n));
  const editNames=new Set([...reviewNames,'product_name[3]']);
  const fieldText=(n,value)=>{
    if(editPrices.has(n))try{return wholeNumber(value,n);}catch{}
    return clean(value);
  };
  const gradeOf=c=>c[2]==='회원할인'&&norm(c[3]).match(/^([A-E])등급/)?.[1];
  const amountsOf=c=>c.slice(6,9).map(t=>clean(t).replace(/[,원\s]|KRW/g,'').replace(/\.0+$/,''));
  const fmtAmount=n=>fmt(n)+'원';
  const supplyPct=(p,b)=>+(100*p/b).toFixed(4)+'%';
  function buildChanges(d,src){
    const changes=[],v=d.v,name=reviewTitle(d.name),refs=src.buy.get(d.code)||[];
    const ref=refs.length===1&&!refs[0].invalid?refs[0]:null;
    function add(n,label,to,part=''){
      if(!(n in v)||to==null||!editNames.has(n))return;
      const before=fieldText(n,v[n]),after=fieldText(n,to);
      if(before===after)return;
      changes.push({n,label,before,after,part});
    }
    const candidate=src.titles.get(norm(name))||[];
    if(!ref&&!refs.length&&candidate.length===1&&codeOK(candidate[0].code)&&
       name===reviewTitle(candidate[0].title)&&candidate[0].code!=='-'&&src.buy.get(candidate[0].code)?.length===1)
      add('ma_product_code','자체 상품코드',candidate[0].code);
    const correct=ref?reviewTitle(ref.title):name;
    const keepMarker=(from,to)=>to+(/적요확인요망$/.test(clean(from))?' 적요확인요망':'');
    if(ref&&name!==correct)add('product_name[1]','상품명',keepMarker(d.name,correct));
    if(d.shopTitle!=null&&reviewTitle(d.shopTitle)!==name&&name===correct&&d.independentName)
      add('product_name[3]','이가라인몰 상품명',keepMarker(d.shopTitle,correct));
    let base=ref?.price;
    if(!base)try{base=num(name.match(/^\[([\d,]+)\]\s*.+$/)?.[1],'소비자가');}catch{}
    if(base)for(const [n,label] of reviewPrices)add(n,label,base);
    if(ref){
      const original=v.purchase_prd_name;
      if(original!=null && original!==ref.supplyName){
        const sep=original.indexOf('#'),prefix=sep<0?original:original.slice(0,sep),suffix=sep<0?'':original.slice(sep);
        add('purchase_prd_name','공급사 상품명',ref.box+suffix,'prefix');
        add('purchase_prd_name','제품위치',prefix+(ref.pos?'#'+ref.pos:''),'location');
      }
      const tag=v.product_tag;
      if(tag!=null && norm(tag)!==norm(ref.vendor)&&!tag.split(/[,;\n]/).some(s=>norm(s)===norm(ref.vendor)))
        add('product_tag','거래처 검색어 추가',tag?tag.replace(/,\s*$/,'')+','+ref.vendor:ref.vendor);
      add('add_option_value[custom_option5]','인박스 바코드',ref.box);
      for(const [k,label,target] of [[2,'아웃박스 입수량',ref.outer],[3,'인박스 입수량',ref.inner]]){
        const key='add_option_value[custom_option'+k+']',value=norm(v[key]).toUpperCase();
        if(value!==target&&!(k===2&&!target.endsWith('EA')&&value===target+'EA'))add(key,label,target);
      }
    }
    if(!base || !d.hasPromoTable)return changes;
    for(const g of grades){
      const rows=(src.rate.get(d.code)||[]).filter(r=>r.g===g);
      const hint=ref?.hints[g];
      let price=hint;
      if(rows.length){
        if(rows.length!==1||rows[0].vat!=='포함')continue;
        try{price=num(rows[0].amount,g);}catch{continue;}
        if(hint&&price!==hint)continue;
      }
      const old=d.promos.filter(c=>gradeOf(c)===g);
      if(!price||price>base||old.length>1)continue;
      const supply=100*price/base,discount=100*(base-price)/base;
      const rates={[g]:{supply,discount,p:price}};
      if(old.length&&rateMatch(old[0][3],{rates})===g)continue;
      const before=old.length?clean(old[0][3]).match(/^.*?할인\)/)?.[0]||old[0][3]:'혜택 없음';
      changes.push({n:'grade',label:g+'등급 회원할인',g,base,rates,before,
        after:supplyPct(price,base)+' 공급 · '+fmtAmount(base-price)+' 할인'});
    }
    return changes;
  }
  // 가격 표기와 혜택 행 순서는 무시하고 실제 검토값을 비교한다.
  // 공급사 상품명과 위치는 같은 입력란을 쓴다. 선택한 부분만 합치고 한 번만 입력한다.
  function editPlan(selected){
    const plan=[],keys=new Set();
    ensure(selected.length,'수정할 항목을 선택하세요.');
    for(const a of selected){
      const key=a.n==='grade'?'grade:'+a.g:a.n;
      if(!keys.has(key)){keys.add(key);plan.push({...a});continue;}
      const prior=plan.find(item=>item.n===a.n);
      ensure(a.n==='purchase_prd_name'&&prior.before===a.before&&prior.part!==a.part&&prior.part!=='both','같은 항목을 두 번 수정할 수 없습니다.');
      const prefix=a.part==='prefix'?a:prior,loc=a.part==='location'?a:prior;
      const pos=loc.after.indexOf('#');
      prior.after=prefix.after.split('#')[0]+(pos<0?'':loc.after.slice(pos));
      prior.label='공급사 상품명·제품위치';prior.part='both';
    }
    return plan;
  }
  function editSnapshot(d,plan=[]){
    const names=new Set(plan.map(a=>a.n)),changedGrades=new Set(plan.filter(a=>a.n==='grade').map(a=>a.g));
    const values=reviewNames.filter(n=>!names.has(n)).map(n=>[n,fieldText(n,d.v[n])]);
    if(!names.has('product_name[3]')&&!names.has('product_name[1]'))values.push(['shopTitle',clean(d.shopTitle)]);
    const rates=d.promos.filter(c=>!changedGrades.has(gradeOf(c))).map(c=>[norm(c[3]),...(names.has('product_price[1]')?[]:amountsOf(c))]).sort();
    return JSON.stringify([values,rates]);
  }
  function verifiedPlan(d,before,plan){
    return !!d&&plan.every(a=>targetMatches(d,a))&&editSnapshot(d,plan)===editSnapshot(before,plan);
  }

  function targetMatches(d,a){
    if(a.n!=='grade')return fieldText(a.n,d.v[a.n])===a.after;
    const rows=d.promos.filter(c=>gradeOf(c)===a.g);
    if(rows.length!==1||rateMatch(rows[0][3],a)!==a.g)return false;
    const values=amountsOf(rows[0]),amount=a.base-a.rates[a.g].p;
    return values.length===3&&values.every(t=>t===String(amount)||(t==='-'&&!amount));
  }
  function permittedEdit(id,stage){
    const task=GM_getValue(editKey,null);
    ensure(task&&task.id===id&&task.until>Date.now()&&task.stage===stage,'수정 요청이 만료되었거나 이미 처리됐습니다.');
    ensure(!reviewBusy()&&!catBlocked(),'다른 작업이 진행 중입니다.');
    return task;
  }
  function editStatus(task,stage,reason=''){
    const t=GM_getValue(editKey,null);
    if(t?.id===task.id&&t.stage!=='sent'&&t.stage!=='error')GM_setValue(editKey,{...t,stage,reason});
  }
  function isEditPopup(task){
    try{
      return task?.stage==='popup'&&page==='popup'&&window.opener&&!window.opener.closed&&
        window.opener.location.href.split('#')[0]===task.href&&
        window.opener.document.querySelector('#eProductModify')?.getAttribute('data-ec24-edit')===task.id;
    }catch{return false;}
  }
  async function singleBenefitPopup(t){
    try{
      const {a}=t;
      const check=()=>{permittedEdit(t.id,'popup');ensure(isEditPopup(t),'수정창 연결 끊김');};
      check();
      const boxes=()=>all('table.eChkColor input.rowChk[name="benefit_no"]').filter(shown);
      const matches=()=>boxes().filter(b=>{
        const c=Array.from(b.closest('tr').cells,raw),who=norm(c[8]);
        return !b.disabled&&c[1]==='진행함'&&c[2]==='할인'&&c[3]==='회원할인'&&c[9]==='특정상품'&&
          rateMatch(c[4],a)===a.g&&(who==='회원('+a.g+'회원)'||sharedD(b,a.g,who,a));
      });
      const limit=qs('#selLimit'),old=boxes()[0];
      if(limit&&+limit.value<100&&[...limit.options].some(o=>o.value==='100')){
        limit.value='100';limit.dispatchEvent(new Event('change',{bubbles:true}));
        await until(()=>boxes().length&&(boxes()[0]!==old||boxes().length>=100),'혜택 목록이 갱신되지 않았습니다.');
      }
      check();
      const matched=matches();
      ensure(matched.length===1,a.g+'등급 혜택 후보 '+matched.length+'개 · 자동 선택 중단');
      ensure(!boxes().some(b=>b.checked),'이미 선택된 혜택이 있습니다.');
      const submit=all('a.btnSubmit._submit_action').filter(e=>shown(e)&&norm(raw(e))==='선택');
      ensure(submit.length===1,'혜택 선택 버튼을 확인하세요.');
      const b=matched[0];b.click();check();
      ensure(b.checked&&boxes().filter(x=>x.checked).length===1,'혜택 한 건만 선택해야 합니다.');
      GM_setValue(editKey,{...t,stage:'adding',benefit:b.value});
      submit[0].click();
    }catch(e){editStatus(t,'error',e.message);}
  }
  function currentBenefits(){
    return promoRows().map(row=>({cells:Array.from(row.cells,raw),box:qs('input.rowChk[name="benefit_no[]"]',row)}));
  }
  async function changeOneGrade(t,save){
    const {a}=t,others=()=>JSON.stringify(currentBenefits().filter(r=>gradeOf(r.cells)!==a.g)
      .map(r=>[r.box?.value,norm(r.cells[3]),...amountsOf(r.cells)]).sort());
    const previous=others(),rows=()=>currentBenefits().filter(r=>gradeOf(r.cells)===a.g);
    const original=rows();
    ensure(original.length<=1&&original.every(r=>r.box&&/^\d+$/.test(r.box.value)),'기존 혜택이 여러 건이거나 번호 미확인');
    const old=original[0]?.box.value,add=qs('#eSetpromotionAdd');
    ensure(add&&shown(add)&&currentBenefits().every(r=>!r.box?.checked),'혜택 추가 버튼과 기존 선택 상태를 확인하세요.');
    save.setAttribute('data-ec24-edit',t.id);
    const owner=permittedEdit(t.id,'editing');
    GM_setValue(editKey,{...owner,a,benefit:null,stage:'popup'});add.click();
    const limit=Date.now()+20000;
    let inserted;
    while(Date.now()<limit){
      const state=GM_getValue(editKey,null);
      ensure(state?.id===t.id&&state.until>Date.now()&&['popup','adding'].includes(state.stage),state?.reason||'혜택 선택 중단');
      if(state.stage==='adding'&&rows().some(r=>r.box?.value===state.benefit&&rateMatch(r.cells[3],a)===a.g)){
        inserted=state.benefit;break;
      }
      await wakeOnChange(200,editKey,true);
    }
    ensure(inserted&&inserted!==old,'새 혜택 추가를 확인하지 못했습니다. 팝업 차단 여부를 확인하세요.');
    permittedEdit(t.id,'adding');
    ensure(previous===others(),'다른 등급의 혜택이 변경됐습니다.');
    const oldRow=rows().find(r=>r.box?.value===old);
    if(old&&oldRow){
      const del=qs('#delPromotion');
      ensure(rows().length===2&&shown(del)&&currentBenefits().every(r=>r.box&&!r.box.checked),'기존 혜택 선택 확인 필요');
      oldRow.box.click();
      ensure(oldRow.box.checked&&currentBenefits().filter(r=>r.box?.checked).length===1,'다른 혜택도 선택되었습니다.');
      permittedEdit(t.id,'adding');del.click();
    }
    await until(()=>rows().length===1&&rows()[0].box?.value===inserted&&targetMatches(reviewData(document),a),'변경 후 등급·할인금액 미확인');
    permittedEdit(t.id,'adding');ensure(previous===others(),'다른 혜택도 변경되어 중지했습니다.');
    editStatus(t,'editing');
  }


  function unchangedControls(){
    // 검토 항목으로 표시하지 않는 설정도 수정 동작으로 바뀌지 않았는지 보호한다.
    return JSON.stringify([switches().map(e=>[e.name,e.checked]),field('buy_unit')?.value,
      field('sp_stock_number')?.value,qs('#eSingleManageStockT')?.checked,qs('#eOptionUseF')?.checked,
      categoryRows().map(e=>e.getAttribute('categorynum')).sort()]);
  }
  async function singleEditTab(id){
    const task=GM_getValue(editKey,null);
    if(!task||task.id!==id||task.stage!=='open'||task.href!==url.origin+url.pathname+url.search||
       url.origin!==origin24||url.pathname.toLowerCase()!==new URL('productregister',shop).pathname||
       !/^\?product_no=\d+$/.test(url.search))return;
    try{
      permittedEdit(id,'open');
      GM_setValue(editKey,{...task,stage:'editing',owner:tabId});
      const check=()=>ensure(permittedEdit(id,'editing').owner===tabId&&location.href.split('#')[0]===task.href,'다른 수정창 또는 상품으로 변경되었습니다.');
      await until(()=>document.readyState==='complete'&&shown(qs('#eProductModify'))&&shown(field('product_name[1]')),'카페24 상품수정 화면 로딩 지연');
      await wait(480);check();
      const submit=qs('#eProductModify');
      ensure(submit&&norm(raw(submit))==='상품수정'&&!shown(qs('#eProductRegister')),'기존 상품수정 버튼 미확인');
      ensure(!preorderDoc(document),'사전예약 상품은 수정 대상에서 제외됩니다.');
      const before=reviewData(document);
      ensure(before&&editSnapshot(before)===task.before,'검토 후 상품 정보가 바뀌었습니다. 다시 검토하세요.');
      const keep=unchangedControls(),plan=task.plan;
      ensure(Array.isArray(plan)&&plan.length,'수정할 항목이 없습니다.');
      const fields=plan.filter(a=>a.n!=='grade');
      for(const a of fields){
        ensure(editNames.has(a.n)&&a.before!==a.after&&typeof a.after==='string','수정 대상 오류');
        const e=field(a.n);
        ensure(e&&shown(e)&&!e.disabled&&!e.readOnly&&fieldText(a.n,e.value)===a.before,a.label+' 입력란이 비활성이거나 값이 변경됐습니다.');
        if(a.n==='ma_product_code'){
          ensure(codeOK(a.after)&&a.after!=='-','품목코드 형식 확인 필요');
          const result=await quickRead({code:a.after},'batch',check);
          ensure(result?.flag===NEW,'새 코드가 중복이거나 중복 조회가 확실하지 않아 중단했습니다.');
        }
      }
      for(const a of fields){
        check();
        const e=field(a.n);
        ensure(e&&fieldText(a.n,e.value)===a.before,a.label+' 값이 변경됐습니다.');
        if(editPrices.has(a.n)){
          ensure(num(a.after,a.label)>0,'가격 확인 필요');
          integerInput(e,a.after,a.label,true);
        }else setField(e,a.after);
        ensure(e.validity?.valid!==false,a.label+' 입력 형식 확인 필요');
      }
      const benefits=plan.filter(a=>a.n==='grade');
      if(fields.length&&benefits.length)await wait(450);
      for(const a of benefits){
        check();
        ensure(grades.includes(a.g)&&a.rates[a.g]?.p>0,'등급 원본 미확인');
        ensure(fieldText('product_price[1]',field('product_price[1]')?.value)===String(a.base),'기본몰 판매가를 먼저 수정하거나 함께 선택하세요.');
        await changeOneGrade({...task,a},submit);
      }
      await wait(460);check();
      const after=reviewData(document);
      ensure(after&&plan.every(a=>targetMatches(after,a)),'입력한 값과 수정안이 다릅니다.');
      ensure(verifiedPlan(after,before,plan)&&unchangedControls()===keep,'다른 항목도 바뀌어 저장을 중단했습니다.');
      if(fields.some(a=>a.n==='product_name[1]')&&before.shopTitle!==after.shopTitle)
        ensure(field('product_name[3]')?.disabled&&after.shopTitle===after.name,'다른 몰 상품명이 변경됐습니다.');

      ensure(submit===qs('#eProductModify')&&shown(submit),'저장 버튼이 변경되었습니다.');
      check();
      editStatus(task,'sent');
      submit.click();
    }catch(e){
      editStatus(task,'error',e.message);
      if(document?.body)copyBanner('수정 중단 · '+e.message+'\n이 창에서는 저장하지 말고 닫아 주세요.',true);
    }
  }

  let editInFlight=false;
  function checkEditRow(r,x){
    ensure(!reviewing&&!reviewBusy()&&!catRun&&!catBlocked(),'진행 중인 작업이 있습니다.');
    ensure(!x.preorder&&!preorderRow(x),'사전예약 상품은 수정 대상에서 제외됩니다.');
    ensure(lastReview===r&&!r.stop&&!x.uncertain&&x.read&&x.href&&x.a.isConnected&&detailLink(x.a)===x.href,
      '목록이 변경됐습니다. 다시 검토하세요.');
    ensure(Date.now()-r.started<30*60000,'검토한 지 30분이 지났습니다. 다시 검토하세요.');
  }
  async function applyReviewChange(r,x,selected,notify){
    checkEditRow(r,x);
    ensure(!editInFlight&&selected.every(a=>x.changes.includes(a)),'다른 수정이 진행 중이거나 수정안이 변경되었습니다.');
    const plan=editPlan(selected),gradeCount=plan.filter(a=>a.n==='grade').length;
    const active=GM_getValue(editKey,null);
    ensure(!active||active.until<Date.now(),'다른 창에서 수정 중입니다.');
    const id=crypto.randomUUID(),before=x.snapshot;
    const task={id,href:x.href,plan,before:editSnapshot(before),stage:'open',until:Date.now()+60000+gradeCount*23000};
    let tab,sent=false,confirmed=false;
    editInFlight=true;
    try{
      GM_setValue(editKey,task);
      ensure(GM_getValue(editKey,null)?.id===id,'다른 창에서 수정 중입니다.');
      notify('수정 전 원본 확인 중');
      tab=GM_openInTab(x.href+'#ec24edit-'+id,{active:gradeCount>0,insert:true,setParent:true});
      while(Date.now()<task.until){
        const t=GM_getValue(editKey,null);
        ensure(t?.id===id,'수정 요청 연결 끊김');
        if(t.stage==='sent'){sent=true;break;}
        ensure(t.stage!=='error',t.reason||'저장 전 중지');
        ensure(!tab?.closed,'수정창이 닫혔습니다.');
        if(t.stage==='popup')notify('해당 등급의 혜택 확인 중');
        if(t.stage==='adding')notify('수정창에 안내가 있으면 확인해 주세요.');
        await wakeOnChange(240,editKey);
      }
      ensure(sent,'수정창 응답 시간 초과');
      notify('저장 결과 재조회 중');
      let fresh=null;
      for(const delay of [850,1500,2500,3600]){
        await wait(delay);
        const res=await readHTML(x.href);
        if(res?.error)throw new Error(res.error);
        if(!res?.doc)continue;
        const d=reviewData(res.doc);
        if(verifiedPlan(d,before,plan)){fresh=d;break;}
      }
      if(!fresh){
        const d=await renderedAudit(x.href,{frames:new Set(),stop:false});
        if(verifiedPlan(d,before,plan))fresh=d;
      }
      ensure(fresh,'저장 결과 또는 다른 항목 유지 여부를 확인할 수 없습니다.');
      confirmed=true;
      x.snapshot=fresh;x.code=fresh.code;x.label=fresh.name;
      refreshReviewedRow(x,r);
      if(x.mark)x.mark.remove();
      (x.name||x.a).removeAttribute('data-ec24-issue');
      showReviewIssue(x);
      x.saved=(x.saved?x.saved+' · ':'')+selected.map(a=>a.label).join(', ')+' 수정 확인';
      notify('저장 후 재조회 완료');
    }catch(e){
      if(sent){x.uncertain=true;x.notes.push('저장 미확인 · 재검토 필요');if(x.mark)x.mark.title=x.notes.join('\n');}
      throw new Error((sent?'저장 미확인 · 다시 누르지 말고 재검토하세요. ':'저장 전 중단 · ')+e.message);
    }finally{
      if(GM_getValue(editKey,null)?.id===id)GM_deleteValue(editKey);
      if(confirmed||!sent)try{tab?.close();}catch{}
      editInFlight=false;
    }
  }
  function refreshReviewedRow(x,run){
    const d=x.snapshot,src=run.sources,result=assessReview(d,src);
    x.errors=[...x.initialErrors,...result.errors];x.notes=[...x.initialNotes,...result.notes];x.matched=result.matched;
    const duplicates=codeOK(d.code)&&run.items.filter(other=>!other.preorder&&other.code===d.code).length>1;
    if(duplicates)x.errors.push('검토 범위 내 자체 상품코드 중복');
    x.changes=duplicates||x.initialErrors.length||x.initialNotes.length||run.stop?[]:buildChanges(d,src);
  }
  if(/^#ec24edit-[a-f0-9-]{36}$/.test(url.hash)){void singleEditTab(url.hash.slice('#ec24edit-'.length));return;}
  if(page==='popup'){
    const pending=GM_getValue(editKey,null);
    if(isEditPopup(pending)){void singleBenefitPopup(pending);return;}
  }


  function editReviewDialog(r,start=null){
    const d=el('dialog','','review amend',ui);
    const ctl=(parent,name,fn,css='minor')=>{
      const b=el('button',name,css,parent);b.type='button';b.onclick=fn;return b;
    };
    const box=(parent,label,css)=>{
      const e=el('input','',css,parent);e.type='checkbox';e.setAttribute('aria-label',label);return e;
    };
    const chosen=new Set();
    let working=false,stopping=false,visible=[],groups=[];
    const available=x=>x.preorder||x.uncertain||r.stop?[]:x.changes||[];
    const selection=()=>r.items.map(x=>({x,items:available(x).filter(a=>chosen.has(a))})).filter(p=>p.items.length);
    const bar=el('div','','amendBar',d),title=el('div','','',bar);
    el('b','상품등록 검토 · 상세 수정','',title);
    const counts=el('p','','small',title);
    ctl(bar,'닫기',()=>{if(!working)d.close();});
    d.onclose=()=>d.remove();
    d.oncancel=e=>{if(working)e.preventDefault();};
    const tools=el('div','','amendBar',d);
    const find=el('input','','',tools);find.type='search';find.placeholder='상품명 또는 자체 상품코드 검색';find.value=start?.code||start?.label||'';
    const kind=el('select','','',tools);kind.setAttribute('aria-label','수정 항목 필터');
    el('option','모든 항목','',kind).value='';
    for(const t of new Set(r.items.flatMap(x=>available(x).map(a=>a.label))))el('option',t,'',kind);
    const filter=el('select','','',tools);
    for(const t of ['차이·미확인','수정 가능','선택한 항목','수정 확인','전체'])el('option',t,'',filter);
    const bulk=el('div','','batchBar',d);
    const scope=el('label','','',bulk),master=box(scope,'현재 보이는 항목 모두 선택','selectVisible');
    scope.append('현재 목록 전체 선택');
    const tally=el('b','','batchTally',bulk);
    const picked=ctl(bulk,'선택만 보기',()=>{find.value='';kind.value='';filter.value='선택한 항목';draw();});
    const clear=ctl(bulk,'선택 해제',()=>{chosen.clear();draw();});
    const submit=ctl(bulk,'선택 항목 일괄 수정',()=>execute(selection(),true),'batchApply');
    const stop=ctl(bulk,'현재 상품 후 중지',()=>{stopping=true;stop.disabled=true;stop.textContent='중지 요청됨';},'batchStop');
    stop.hidden=true;
    const note=el('p','체크한 항목은 필터를 바꿔도 유지됩니다. 일괄 수정 시 상품별로 한 번씩 바로 저장합니다.','amendNote',d);
    note.setAttribute('role','status');
    const wrap=el('div','','amendWrap',d),table=el('table','','',wrap);
    const head=el('tr','','',el('thead','','',table));
    for(const label of ['상품명 / 자체 상품코드','수정 항목','현재 값','수정할 값','개별 처리'])el('th',label,'',head);
    const tbody=el('tbody','','',table);
    const sync=(e,items)=>{
      const n=items.filter(a=>chosen.has(a)).length;
      e.checked=!!n&&n===items.length;e.indeterminate=n>0&&n<items.length;
      e.disabled=working||!items.length;
    };
    const update=()=>{
      const batch=selection(),total=batch.reduce((n,p)=>n+p.items.length,0);
      const hidden=total-visible.filter(v=>chosen.has(v.a)).length;
      tally.textContent='상품 '+batch.length+'개 · '+total+'개 선택'+(hidden?' (숨김 '+hidden+'개 포함)':'');
      submit.textContent=total?'선택 항목 일괄 수정 ('+total+')':'선택 항목 일괄 수정';
      submit.disabled=picked.disabled=clear.disabled=working||!total;
      sync(master,visible.map(v=>v.a));
      for(const g of groups)sync(g.input,g.items);
      for(const {a,input,row,save,displayAfter} of visible){
        input.checked=chosen.has(a);
        row.classList.toggle('willEdit',input.checked);
        if(displayAfter)displayAfter();
        save.disabled=working||!!total;
        save.title=total?'개별 저장하려면 선택을 해제하세요.':'이 항목만 저장';
      }
    };
    const change=(items,on)=>{
      if(working)return;
      for(const a of items)if(on)chosen.add(a);else chosen.delete(a);
      if(filter.value==='선택한 항목')draw();else update();
    };
    master.onchange=()=>change(visible.map(v=>v.a),master.checked);
    const lock=on=>{
      working=on;
      for(const e of all('input,button,select',d))e.disabled=on;
      stop.hidden=!on;stop.disabled=false;stop.textContent='현재 상품 후 중지';
      submit.hidden=on;
      update();
    };
    async function execute(batch,multi){
      if(working||editInFlight||!batch.length)return;
      const pos=wrap.scrollTop;
      let success=0,done=0,failed=0,attempted=0;
      const problems=[];
      note.className='amendNote';
      const seen=new Set();
      for(const {x,items} of batch){
        if(seen.has(x.href)){note.textContent='같은 상품이 여러 행입니다. 검토를 다시 실행하세요.';return;}
        seen.add(x.href);
        if(items.some(a=>a.n==='grade'&&String(a.base)!==fieldText('product_price[1]',x.snapshot.v['product_price[1]']))&&
           !items.some(a=>a.n==='product_price[1]')){
          note.textContent=x.label+' · 등급을 바꾸려면 기본몰 판매가를 먼저 수정하거나 함께 선택하세요.';return;
        }
      }
      stopping=false;lock(true);
      try{
        for(const {x,items} of batch){
          if(stopping||!d.isConnected)break;
          attempted++;
          const prefix=(multi?attempted+' / '+batch.length+' · ':'')+x.label+' · ';
          const tell=text=>{note.textContent=prefix+text;};
          x.editProblem='';
          try{
            const oldCode=x.code;
            await applyReviewChange(r,x,items,tell);
            if(find.value===oldCode&&oldCode!==x.code)find.value=x.code;
            success++;done+=items.length;
          }catch(e){
            failed++;x.editProblem=e.message;problems.push(x.label+' · '+e.message);
            if(x.uncertain||reviewBusy()||catBlocked()||lastReview!==r||Date.now()-r.started>=30*60000||!x.a.isConnected||GM_getValue(editKey,null))stopping=true;
          }finally{
            for(const a of items)chosen.delete(a);
          }
          if(multi){draw();lock(true);if(stopping)stop.disabled=true;}
        }
      }finally{
        const remaining=batch.length-attempted;
        if(problems.length)note.className='amendNote amendFrom';
        if(multi){
          note.textContent=(remaining?'중지 · ':'')+'저장 확인 '+success+'개 상품 / '+done+'개 항목 · 실패 또는 미확인 '+failed+'개 상품 · 미시도 '+remaining+'개 상품'+
            (failed?'\n'+problems[0]+(failed>1?' 외 '+(failed-1)+'건':''):'');
          if(filter.value==='선택한 항목'&&!remaining)filter.value=failed?'차이·미확인':'수정 확인';
          if(!remaining)kind.value='';
        }else if(problems.length)note.textContent=problems[0];
        render(true);draw();lock(false);wrap.scrollTop=pos;
      }
    }
    const draw=()=>{
      counts.textContent=reviewSummary(r);
      tbody.replaceChildren();visible=[];groups=[];
      const keyword=norm(find.value).toLowerCase();
      for(const x of r.items){
        if(x.preorder&&filter.value!=='전체')continue;
        if(keyword&&!norm(x.label+' '+x.code).toLowerCase().includes(keyword))continue;
        const changes=available(x).filter(a=>(!kind.value||kind.value===a.label)&&(filter.value!=='선택한 항목'||chosen.has(a)));
        if((kind.value||['선택한 항목','수정 가능'].includes(filter.value))&&!changes.length||
           filter.value==='수정 확인'&&!x.saved||
           filter.value==='차이·미확인'&&stateOf(x)==='일치'&&!x.saved)continue;
        const first=el('tr','','amendTop',tbody),name=el('td','','',first);
        if(x.href){
          const link=el('a',x.label,'',name);link.href=x.href;link.target='_blank';link.rel='noopener noreferrer';
        }else el('b',x.label,'',name);
        el('p',x.code||'코드 없음','small',name);
        if(changes.length){
          const label=el('label','','productPick',name);
          const input=box(label,x.label+' 표시 항목 모두 선택','selectProduct');
          label.append('이 상품 '+changes.length+'개 선택');
          groups.push({input,items:changes});
          input.onchange=()=>change(changes,input.checked);
        }
        if(x.saved)el('p',x.saved,'amendDone',name);
        if(x.editProblem)el('p',x.editProblem,'amendFrom',name);
        const rest=[...x.errors,...x.notes];
        if(rest.length){
          const detail=el('details','','',name);
          el('summary','검토 내역 '+rest.length+'건','',detail);
          el('p',rest.join('\n'),'small',detail);
          if(!changes.length)detail.open=true;
        }
        name.rowSpan=Math.max(1,changes.length);
        if(!changes.length){
          const text=x.preorder?'사전예약 · 검토 제외':x.uncertain?'저장 미확인 · 재검토 필요':!x.read?'미조회':rest.length?'원본 또는 수정 기준 확인 필요 · 상품명으로 상세 열기':'검토값 일치';
          el('td',text,'small',first).colSpan=4;continue;
        }
        for(const [i,a] of changes.entries()){
          const row=i?el('tr','','',tbody):first;
          const display=value=>editPrices.has(a.n)&&/^\d+$/.test(value)?fmtAmount(Number(value)):value;
          const label=el('label','','fieldPick',el('td','','',row));
          const input=box(label,x.label+' '+a.label+' 선택','selectChange');
          label.append(a.label);input.onchange=()=>change([a],input.checked);
          el('td',display(a.before)||'공란','amendFrom',row);
          const after=el('td',display(a.after)||'공란으로 변경','amendTo',row);
          const action=el('td','','',row);
          const save=ctl(action,'이 항목만 저장',()=>execute([{x,items:[a]}],false),'amendSave');
          save.setAttribute('aria-label',x.label+' '+a.label+' 한 항목 저장');
          const displayAfter=a.n==='purchase_prd_name'?()=>{
            const parts=available(x).filter(p=>p.n===a.n&&chosen.has(p));
            after.textContent=(parts.length===2?editPlan(parts)[0].after:a.after)||'공란으로 변경';
          }:null;
          visible.push({a,input,row,save,displayAfter});
        }
      }
      if(!tbody.children.length)el('td','표시할 항목이 없습니다.','',el('tr','','',tbody)).colSpan=5;
      update();
    };
    find.oninput=filter.onchange=kind.onchange=draw;draw();d.showModal();
  }

  function reviewDialog(r){
    const d=el('dialog','','review',ui);
    const close=el('button','닫기','minor',d);close.style.float='right';close.onclick=()=>d.close();d.onclose=()=>d.remove();
    el('b','상품등록 검토 · '+reviewSummary(r),'',d);
    const detail=el('button','상세 수정 목록','',d);detail.type='button';
    detail.onclick=()=>{d.close();editReviewDialog(r);};
    el('p','현재 값 → 등록 기준 · 구매현황·특별단가에 원본이 없으면 해당 값은 미확인입니다.','small',d);
    const filter=el('select','','',d);
    for(const s of ['차이 있음','미확인 포함','전체','일치','사전예약'])el('option',s,'',filter);
    if(!r.items.some(x=>x.errors.length))filter.value='전체';
    const table=el('table','','',d);
    const draw=()=>{
      table.replaceChildren();
      const head=el('tr','','',table);
      for(const label of ['결과','자체 상품코드','상품명','차이 내역','미확인·참고'])el('th',label,'',head);
      for(const x of r.items){
        const state=stateOf(x);
        if(filter.value==='미확인 포함'?(x.preorder||x.read&&!x.notes.length):filter.value!=='전체'&&state!==filter.value)continue;
        const row=el('tr','','',table);
        const status=el('td',state,'',row);el('td',x.code||'—','',row);
        const c=el('td','','',row);
        if(x.href){const a=el('a',x.label,'',c);a.href=x.href;a.target='_blank';a.rel='noopener noreferrer';}else c.textContent=x.label;
        const diff=el('td',x.errors.join('\n')||'—','',row);diff.style.whiteSpace='pre-line';
        if(x.errors.length)status.style.color=diff.style.color='#be001d';
        else status.style.color=x.preorder?'#164da2':state==='일치'?'#12685f':'#8a5100';
        if(x.changes?.length&&!x.uncertain){
          const go=el('button','항목별 수정 '+x.changes.length+'건','minor',diff);go.type='button';go.style.display='block';
          go.onclick=()=>{d.close();editReviewDialog(r,x);};
        }
        const note=el('td',x.preorder?'검토 제외':x.notes.join('\n')||(!x.read?'처리 전':'—'),'',row);note.style.whiteSpace='pre-line';
      }
    };
    filter.onchange=draw;draw();d.showModal();
  }
  function reviewSummary(r){
    return (r.stop?'중지 · ':'')+r.items.length+'건 중 '+['차이 있음','일부 확인','미조회','일치','사전예약'].map(s=>s+' '+r.items.filter(x=>stateOf(x)===s).length).join(' · ')+
      '\n구매현황 대조 '+r.items.filter(x=>x.matched).length+'건 · 특별단가 5등급 대조 '+(r.rateCount||0)+'건'+(r.reason?'\n'+r.reason:'');
  }
  function stopReview(reason){
    if(!reviewing)return;
    reviewing.stop=true;reviewing.reason=reason;
    for(const frame of reviewing.frames)frame.remove();
  }
  async function inspectList(run){
    const items=run.items.filter(x=>!x.preorder);
    let next=0;
    const poll=async()=>{
      while(!run.stop&&next<items.length){
        if(reviewBusy()||catBlocked()){stopReview('다른 작업이 시작되어 중지했습니다.');break;}
        const x=items[next++];
        try{
          ensure(x.href,'상세 주소 미확인');
          const result=await readHTML(x.href);
          if(run.stop)return;
          if(result?.error){stopReview(result.error);return;}
          ensure(result?.doc,'상세 응답 없음');
          if(preorderDoc(result.doc)){skipPreorder(x);continue;}
          let d=reviewData(result.doc);
          if(!reviewReady(d)&& (d||qs('#eProductModify,#ma_product_code,[name="product_name[1]"]',result.doc))){
            const loaded=await renderedAudit(x.href,run,true);
            if(run.stop)return;
            if(loaded?.preorder){skipPreorder(x);continue;}
            if(loaded)d=loaded;
            else if(!d||!d.hasPromoTable||!d.promos.length)throw new Error('상세 화면 로딩 미확인 · 다시 조회하세요.');
            else x.notes.push('동적 항목 미확인 · 상세 원문 기준');
          }
          ensure(d,'상품 상세를 읽을 수 없습니다. 로그인 상태를 확인하세요.');
          ensure(x.a.isConnected && detailLink(x.a)===x.href,'목록 변경');
          if(x.code&&x.code!=='-'&&x.code!==d.code)x.errors.push('목록과 상세 코드 불일치 · '+x.code+' / '+(d.code||'공란'));
          x.code=d.code;x.data=d;x.read=true;
        }catch(e){x.notes.push(e.message||'조회 실패');}
        finally{run.done++;if(reviewing===run)render(true);}
      }
    };
    try{
      await Promise.all(Array.from({length:Math.min(items.length,4)},poll));
      if(run.stop)return;
      run.phase='이카운트 원본 대조 중';render(true);
      const src=await reviewSources(run);
      if(run.stop)return;
      run.sources=src;run.started=Date.now();
      for(const x of items){
        if(x.preorder||!x.href)continue;
        if(!x.a.isConnected||detailLink(x.a)!==x.href){x.read=false;x.notes.push('목록 변경');continue;}
        if(x.read){
          try{
            x.snapshot=x.data;x.initialErrors=[...x.errors];x.initialNotes=[...x.notes];refreshReviewedRow(x,run);
          }catch(e){x.notes.push('상세 대조 실패 · '+e.message);}
        }
        showReviewIssue(x);
      }
    }catch(e){stopReview(e.message);}
    finally{
      for(const x of items){
        if(run.stop&&x.read)x.notes.push('검토 중단 · 재검토 필요');
        delete x.data;
      }
      lastReview=run;reviewing=null;render(true);
    }
  }
  function beginReview(){
    ensure(!reviewing&&!reviewBusy()&&!catBlocked()&&!catRun,'진행 중인 작업을 먼저 완료하세요.');
    const rows=reviewList(),selected=rows.filter(x=>x.selected);
    ensure(rows.length,'현재 페이지의 상품목록을 찾을 수 없습니다.');
    clearReview();
    reviewing={items:selected.length?selected:rows,search:reviewSearch,done:0,frames:new Set()};
    for(const x of reviewing.items)if(preorderRow(x)){skipPreorder(x);reviewing.done++;}
    void inspectList(reviewing);
  }
  function reviewControls(){
    if(reviewing){
      const r=reviewing;
      el('b','상품등록 검토 · '+r.done+' / '+r.items.length);
      const progress=el('progress','');progress.max=r.items.length;progress.value=r.done;
      el('p',r.stop?'중지 중':r.phase||'상세 조회 중 · 페이지를 유지하세요.','small');
      button('검토 중지',()=>stopReview('사용자 중지'),true);return;
    }
    button('상품등록 검토',beginReview);
    el('p','체크한 상품만 검사합니다. 선택이 없으면 현재 페이지 전체를 검사합니다. 상품명에 사전예약이 있으면 검토에서 제외합니다.\n상품명·가격, 자체 코드·바코드, 입수량, 공급사 상품명·위치·검색어, A~E 공급률·할인금액','small');
    const option=(title,checked,onchange)=>{
      const label=el('label','','small'),box=el('input','','',label);
      label.style.cssText='display:block;font-size:12px';box.type='checkbox';box.style.width='auto';box.checked=checked;
      box.onchange=()=>onchange(box.checked);label.append(' '+title);
    };
    option('특별단가등록 → 품목별 전환 후 부족한 단가 자동 검색',reviewSearch,v=>reviewSearch=v);
    if(lastReview){
      el('p',reviewSummary(lastReview),'small');
      button('상품등록 검토 결과 보기',()=>reviewDialog(lastReview),true);
      button('상세 수정 목록',()=>editReviewDialog(lastReview));
      button('검토 표시 지우기',clearReview,true);
    }else el('p','이카운트 구매현황과 특별단가등록을 각각 열면 원본과 대조합니다. 빨강은 차이, 노랑은 추가 확인입니다.','small');
    el('hr','');
  }
  if(page==='list'){
    const css=document.createElement('style');
    css.textContent='table.eChkColor a[data-ec24-issue]{color:#c40018!important;font-weight:bold!important}';
    document.head.append(css);
  }

  if(url.hash.startsWith('#ec24cat-')){void categoryTab();return;}
  if(readSlot || url.hash.startsWith('#ec24scan-')) {void runWorker();return;}
  if(!page)return;
  // 수동 등록, 자동 일괄등록, 분류 복사의 화면을 사이트 양식과 분리한다.
  const host=document.createElement('div');
  host.style.cssText='position:fixed;z-index:2147483645;right:24px;bottom:76px;max-width:calc(100vw - 32px);';
  const ui=host.attachShadow({mode:'open'});
  ui.innerHTML='<style>'+
    ':host{all:initial}*{box-sizing:border-box}section{width:326px;max-width:calc(100vw - 32px);font:13px/1.55 "Malgun Gothic",sans-serif;color:#183047;background:white;border:1px solid #c9d6e6;border-radius:14px;box-shadow:0 7px 32px #0e27432b;overflow:hidden}'+
    'header{display:flex;align-items:center;gap:8px;background:#122c48;color:white;padding:10px 14px;font-size:14px;font-weight:bold}header span{color:#6ce4c5;font-size:12px}header button{margin-left:auto;font-size:17px;padding:0 6px;color:white;background:none}'+
    'main{max-height:68vh;overflow:auto;padding:14px}button,input,select{font:inherit;border-radius:7px;border:0}button{cursor:pointer;font-weight:bold;background:#12685f;color:white;padding:9px 12px}button:hover{filter:brightness(1.12)}button:disabled{opacity:.5}main button{width:100%;margin-top:8px}button.minor{color:#285171;background:#edf3fa}'+
    'input,select{border:1px solid #c5d2df;width:100%;padding:7px;margin:4px 0;background:white;color:#163856}select option{padding:6px}p{margin:4px 0;white-space:pre-line;overflow-wrap:anywhere}p.small{font-size:12px;color:#506780}b{display:block;font-size:14px;overflow-wrap:anywhere}table{width:100%;margin:9px 0;border-collapse:collapse;font-size:12px;text-align:right;font-variant-numeric:tabular-nums}td,th{padding:3px 6px;border-bottom:1px solid #e3e9f1}th{background:#edf5f7}td:first-child,th:first-child{text-align:left}footer{font-size:12px;white-space:pre-line;overflow-wrap:anywhere;background:#e3f6ee;padding:11px 14px}footer:empty{display:none}footer.err{background:#fff0e5;color:#8a3511}'+
    '.amend{width:min(1250px,95vw);padding:20px}.amendBar{display:flex;gap:12px;align-items:center;justify-content:space-between;margin-bottom:8px}.amendBar b{font-size:18px}.amendBar input{width:min(460px,60vw);flex:1}.amendBar button{white-space:nowrap}.amendNote{padding:9px 12px;border-radius:7px;background:#e7f6f3;color:#0c6258;font-size:13px}.amendWrap{max-height:54vh;overflow:auto}.amendWrap table{margin:0}.amendWrap th{position:sticky;top:0;background:#16384e;color:white;z-index:1;white-space:nowrap}.amendWrap td{padding:10px;overflow-wrap:anywhere;vertical-align:middle;max-width:280px}.amendWrap table td:nth-child(n){white-space:normal}.amendWrap tr:hover{background:#f6f9fc}.amendWrap summary{cursor:pointer;color:#526a81}.amendWrap .amendTop{border-top:2px solid #ccdae4}.amendFrom{color:#b5162d;font-weight:bold}.amendTo,.amendDone{color:#087562;font-weight:bold}.amendSave{white-space:nowrap;padding:8px 12px}.amendWrap th:first-child{width:30%}.amendWrap th:last-child{width:132px}'+
    'hr{border:none;border-top:1px solid #dae2ed;margin:16px 0 10px}progress{width:100%;accent-color:#12685f}.review{width:min(1140px,93vw);max-height:85vh;overflow:auto;border:none;border-radius:14px;color:#183047;padding:24px;font:13px/1.55 "Malgun Gothic",sans-serif}.review::backdrop{background:#10203966}.review select{width:180px}.review td,.review th{text-align:left;padding:8px}.review td:first-child,.review td:nth-child(2){white-space:nowrap}.review a{color:#076098}.amend input[type=checkbox]{appearance:auto;flex:0 0 16px;width:16px;height:16px;cursor:pointer;accent-color:#12685f;margin:0}.batchBar,.batchBar label,.productPick,.fieldPick{display:flex;align-items:center;gap:7px}.batchBar{background:#eef5fa;border:1px solid #d2e2ed;padding:9px 12px;flex-wrap:wrap;border-radius:9px;gap:10px}.batchBar label,.productPick,.fieldPick{cursor:pointer}.batchBar label,.fieldPick{font-weight:bold}.batchBar button,.batchBar .batchTally{font-size:13px}.batchTally{margin-right:auto;color:#075c55}.batchBar .minor{background:white;border:1px solid #d2e2ed}.batchStop{background:#99321d}.batchBar button:disabled,.amendSave:disabled{opacity:.46;cursor:default}.productPick{color:#144c65;margin:9px 0;font-size:12px}.willEdit td:not([rowspan]){background:#e8f7f2}.amendWrap table td[rowspan]{vertical-align:top}.amendWrap .fieldPick{min-width:115px}.amend .amendWrap{max-height:calc(83vh - 233px);min-height:138px}.amend .amendBar{margin-bottom:6px}.amendBar input{min-width:0}.amend .amendNote{padding:7px 10px;max-height:80px;overflow:auto}.amend .amendWrap table{min-width:770px}.amend .amendWrap th:first-child{width:24%}.amend button[hidden]{display:none}section.mini{width:auto}section.mini main,section.mini footer{display:none}</style>'+
    '<section class="mini"><header><span>EC → 24</span> 상품등록 2.7.4<button type="button" aria-label="접기 또는 펼치기" aria-expanded="false">+</button></header><main></main><footer role="status"></footer></section>';
  document.body.append(host);
  const body=qs('main',ui), status=qs('footer',ui);
  function setPanelOpen(open){
    qs('section',ui).classList.toggle('mini',!open);
    const b=qs('header button',ui);
    b.textContent=open?'−':'+';b.setAttribute('aria-expanded',String(open));
  }
  qs('header button',ui).onclick=()=>setPanelOpen(qs('section',ui).classList.contains('mini'));
  function el(tag,text,style='',parent=body) {
    const x=document.createElement(tag);
    x.textContent=text; x.className=style; parent.append(x); return x;
  }
  function tell(s,err=false) {status.textContent=s;status.className=err?'err':'';}
  let busy=false, signature='';
  function button(label,fn,minor=false) {
    const b=el('button',label,minor?'minor':''); b.type='button';
    b.onclick=async()=>{
      if(busy) return;
      busy=true; b.disabled=true; tell('');
      try {
        const msg=await fn();
        busy=false; render(true); tell(msg||'');
      } catch(e) {tell(e.message,true);}
      finally {busy=false;b.disabled=false;}
    };
  }
  function summary(j) {
    el('b',j.title);
    if(j.memo)el('p','적요 있음 · 등록 전 내용을 확인하세요.');
    el('p',j.code+'  ·  '+fmt(j.price)+'원  ·  재고 '+fmt(j.stock)+'개');
    el('p','아웃 '+j.outer+'  /  인 '+j.inner+'\n공급사 상품명 '+(j.supplyName||'공란')+
      '\n검색어 '+j.vendor+'  ·  주문단위 1','small');
    if(j.rates) {
      const table=el('table','');
      const row=(vals,tag)=>{const tr=el('tr','','',table);for(const v of vals)el(tag,v,'',tr);};
      row(['등급','특별단가','공급률','할인율'],'th');
      const percent=v=>(+v.toFixed(4))+'%';
      for(const g of grades) {
        const r=j.rates[g];row([g,fmt(r.p)+'원',percent(r.supply),percent(r.discount)],'td');
      }
    }
  }



  function reportView(report) {
    const d=el('dialog','','review',ui);
    const close=el('button','닫기','minor',d);close.style.float='right';
    close.onclick=()=>d.close();d.onclose=()=>d.remove();
    el('b',report.vendor+' · 일괄등록 검토','',d);
    el('p',new Date(report.ended).toLocaleString('ko-KR')+' · '+counts(report),'small',d);
    if(report.notice)el('p',report.notice,'small',d);
    const filter=el('select','','',d);
    for(const s of ['전체',REVIEW,DONE,OLD,SKIP])el('option',s,'',filter);
    const table=el('table','','',d);
    const fields=['상태','품목코드','상품명','재고','소비자가','A~E 특별단가','단가 출처','결과 / 사유'];
    const cells=x=>[x.status,x.code,x.title||x.label||'',x.stock??'',x.price??'',x.prices||'',x.lookup||'',x.reason||''];
    const draw=()=>{
      table.replaceChildren();
      const tr=el('tr','','',table);for(const h of fields)el('th',h,'',tr);
      for(const x of report.batch.filter(x=>filter.value==='전체'||x.status===filter.value)){
        const r=el('tr','','',table);
        cells(x).forEach((v,i)=>{
          const td=el('td',String(v),'',r);
          if(i===2 && x.link?.toLowerCase().startsWith(shop+'productregister?product_no=')){
            td.textContent='';const a=el('a',String(v),'',td);a.href=x.link;a.target='_blank';a.rel='noopener noreferrer';
          }
          if(!i)td.style.color=x.status===DONE?'#07634c':x.status===REVIEW?'#ac4500':'#3c5681';
        });
      }
    };
    filter.onchange=draw;draw();
    const save=el('button','전체 결과 CSV 저장','',d);
    save.onclick=()=>{
      const protect=v=>{
        const s=String(v??'');
        return '"'+(/^\s*[=+\-@]/.test(s)?"'":'')+s.replaceAll('"','""')+'"';
      };
      const csv=[[...fields,'관리자 링크','저장 직전 가격과 수량','아웃박스','인박스'],...report.batch.map(x=>[...cells(x),x.link||'',x.proof||'',x.outer||'',x.inner||''])].map(r=>r.map(protect).join(',')).join('\r\n');
      const file=URL.createObjectURL(new Blob(['\ufeff'+csv],{type:'text/csv;charset=utf-8'}));
      const a=el('a','','',d);a.href=file;a.download='상품등록검토-'+report.ended+'.csv';a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(file),5000);
    };
    d.showModal();
  }
  function lastReport(){
    const r=GM_getValue(LOG,null);
    if(r&&Date.now()-r.ended>86400000){GM_deleteValue(LOG);return null;}
    return r;
  }
  let holdPreview=null;
  function automaticUI(list) {
    el('hr','');el('b','자동 일괄등록 · 미오픈');
    el('p','위에서 선택한 거래처의 신제품만 저장합니다. 두 쇼핑몰 모두 진열안함·판매안함입니다.','small');
    const target=el('b',list.selectedOptions[0]?.textContent||'거래처 없음');
    list.onchange=()=>{target.textContent=list.selectedOptions[0]?.textContent||'거래처 없음';};
    const option=(label,key,initial=false)=>{
      const wrap=el('label','','',body);
      wrap.style.cssText='display:flex;align-items:center;gap:6px;margin-top:7px;font-size:12px;cursor:pointer';
      const input=el('input','','',wrap);input.type='checkbox';input.style.width='auto';
      if(key){
        input.checked=(GM_getValue(KEY+'.option.'+key,initial)??initial)===true;
        input.onchange=()=>GM_setValue(KEY+'.option.'+key,input.checked);
      }
      wrap.append(label);return input;
    };
    const hints=option('구매현황 A~E 완비 시 특별단가 재조회 생략','hints');
    const front=option('등록 탭을 앞 화면으로 열기','front',true);

    let sheet=null,loading=false;
    const details=el('details','');
    el('summary','특별단가표 불러오기 · 선택 사항','',details);
    el('p','TSV에서 코드와 품목명·규격을 대조합니다. 없는 품목은 같은 거래처·소비자가의 확인된 단가를 사용합니다.','small',details);
    const file=el('input','','',details);file.type='file';file.accept='.tsv';
    const badge=el('p','','small',details);
    const reset=()=>{sheet=null;file.value='';badge.textContent='';hints.disabled=false;};
    const clear=el('button','단가표 해제','minor',details);clear.type='button';clear.onclick=reset;
    list.addEventListener('change',reset);
    file.onchange=async()=>{
      const f=file.files[0],vendor=list.value;sheet=null;hints.disabled=false;
      if(!f){reset();return;}
      loading=true;file.disabled=true;badge.textContent='특별단가표 확인 중';
      try{
        ensure(f.size<=2000000,'2MB 이하 TSV를 선택하세요.');
        const data=parseSheet(await f.text(),vendor);
        ensure(list.value===vendor && file.files[0]===f,'거래처가 변경되었습니다.');
        sheet={...data,vendor};hints.disabled=true;
        badge.textContent=vendor+' · '+data.day+' 조회 · '+data.map.size+'개 코드 · 파일 단가 사용';
      }catch(e){reset();badge.textContent=e.message;}
      finally{loading=false;file.disabled=false;}
    };
    const first=option('첫 번째 상품과 모두 같은 공급률 사용',null);
    const preview=el('p','','small'),explain=el('p','','small');
    let firstRow,sourceKeys,gridKeys;
    const showFirst=()=>{
      const grid=erpGrid(),rows=vendorRows(grid,list.value);
      firstRow=rows[0];sourceKeys=sortedKeys(rows);gridKeys=sortedKeys(grid?.rows||[]);
      first.disabled=!firstRow||!codeOK(firstRow.품목코드);
      first.checked=false;
      preview.textContent=firstRow?list.value+' 첫 상품 · '+firstRow['품목명(규격)']+' · '+firstRow.품목코드:'기준 상품 없음';
      first.onchange();
    };
    first.onchange=()=>{
      holdPreview=first.checked ? grid=>sortedKeys(grid.rows)===gridKeys : null;
      explain.textContent=first.disabled?'첫 상품의 품목코드를 확인하세요.':first.checked?'정렬이 바뀌어도 위 상품을 기준으로 고정합니다. 가격이 다른 신제품에도 같은 A~E 공급률을 적용하며 나머지 단가는 대조하지 않습니다.':'기본 설정 · 소비자가가 같은 상품끼리만 공유합니다.';
      explain.style.color=first.checked?'#a04400':'';
    };
    list.addEventListener('change',showFirst);showFirst();
    button('선택 거래처 자동 일괄등록 시작',()=>{
      ensure(!loading && (!file.files.length||sheet),'단가표 확인이 끝나지 않았습니다.');
      return beginAuto(list.value,{hints:hints.checked,front:front.checked,
        first:first.checked?firstRow.품목코드:'',...(first.checked?{firstKey:keyFor(firstRow),sourceKeys}:{})},sheet);
    });
    const r=lastReport();
    if(r)button('최근 결과 검토 · '+r.vendor,()=>reportView(r),true);
  }
  function automaticStatus(j,type) {
    if(j.finished) {
      if(type==='buy'){
        const r=lastReport();if(r)button('결과 검토 · 상품 열기 / CSV',()=>reportView(r));
        button('목록 표시 지우고 다른 거래처 선택',()=>{same(j);GM_deleteValue(KEY);},true);
      }
      return;
    }
    if(j.options?.first)el('p','거래처 공통 공급률 · 기준 '+j.options.first,'small');
    else if(j.phase==='단가 조회')el('p','등록 전 단가 준비 · '+fmt(j.price)+'원 가격대','small');
    const scanLabel={batch:'전체 바코드 조회',name:'상품명 조회',before:'저장 전 바코드 조회',audit:'저장된 상품 검증'};
    const done=j.batch.filter(x=>[DONE,REVIEW,OLD,SKIP].includes(x.status)).length;
    const meter=el('progress','');meter.max=j.batch.length;meter.value=done;
    el('p',j.scan?scanLabel[j.scan.purpose]+' · '+(j.scan.index+1)+' / '+j.batch.length:j.phase);
    el('p',j.title||j.batch[j.scan?.index]?.code||'','small');
    el('p',j.options?.sheet?'두 몰 미오픈 · '+j.options.sheet+' 특별단가표 사용':'두 몰 미오픈 · 구매현황과 특별단가 탭을 유지하세요.','small');
    if(type==='buy')button('일괄등록 중지',()=>{
      const current=readJob();if(current?.run===j.run&&!current.finished)stopRun(current,'사용자 중지');
      return '중지했습니다. 이미 요청한 상품은 결과를 확인하세요.';
    },true);
  }

  function buyUI(grid,j) {
    el('b','구매현황 · 거래처별 바코드 조회');
    if(!j){
      const list=el('select','');
      const vendors=new Map();
      for(const r of grid.rows)if(r.거래처명)vendors.set(r.거래처명,(vendors.get(r.거래처명)||0)+1);
      for(const [name,n] of vendors){const opt=el('option',name+' · '+n+'행','',list);opt.value=name;}
      el('p','현재 구매현황에 로드된 행을 조회합니다. 재입고는 등록에서 제외됩니다.','small');
      simpleControls(list);
      el('hr','');
      if(!grid.headers.includes('적요'))return el('p','구매현황에 적요 열을 표시한 후 다시 조회하세요.');
      el('b','수동 등록');
      button('선택 거래처 바코드 일괄 조회',()=>{
        ensure(!readJob(),'진행 중인 작업을 먼저 비우세요.');
        const live=erpGrid();
        ensure(live?.type==='buy'&&live.headers.includes('적요'),'구매현황과 적요 열을 확인하세요.');
        void manualBatch(makeBatch(live,list.value));
        return '바코드 조회 중 · 조회 탭이 열리면 유지하세요.';
      });
      automaticUI(list);
      return;
    }
    if(!grid.headers.includes('적요'))return el('p','구매현황에 적요 열을 표시한 후 다시 조회하세요.');
    const pending=j.batch.filter(x=>x.status===NEW && x.item);
    const issues=j.batch.filter(x=>x.status===REVIEW || (x.status===NEW&&!x.item));
    if(issues.length) {
      const d=el('details','');el('summary','자동등록 제외 사유 '+issues.length+'건','',d);
      for(const x of issues)el('p',(x.code||'코드 공란')+' · '+(x.reason||REVIEW),'small',d);
    }
    if(j.step==='ready') {
      if(j.batch.some(x=>x.status==='대기')) {
        button('남은 바코드 조회 재개',()=>startScan(same(j),'batch'));
      } else if(pending.length) {
        el('p','등록 가능한 신제품 '+pending.length+'개 · 구매현황 순서');
        button('신제품 순서대로 시작',()=>{
          const latest=same(j),live=erpGrid();
          ensure(live?.type==='buy' && pending.every(x=>live.rows.some(r=>keyFor(r)===x.keys[0])),
            '구매현황이 바뀌었습니다. 작업을 비우고 다시 조회하세요.');
          GM_setValue(KEY,advance(latest));return '특별단가등록 → 품목별에서 시작하세요.';
        });
      } else el('p','등록할 신제품이 없습니다.');
    } else {
      summary(j);
      if(j.step==='filled'&&active(j)?.status===NEW)button('등록 결과 조회 후 다음 신제품',()=>{
        startScan(same(j),'after');return '카페24에서 저장된 코드를 확인합니다.';
      });
      if(j.step==='picked')el('p','특별단가등록 → 품목별에서 조회하세요.','small');
      button('현재 품목 건너뛰기',()=>{
        const latest=same(j);ensure(!latest.scan,'조회가 끝날 때까지 기다리세요.');
        if(active(latest).status===NEW)active(latest).status=SKIP;
        GM_setValue(KEY,advance(latest));return '이전 미저장 양식은 닫아 주세요.';
      },true);
    }
  }
  function scanUI(j) {
    const s=j.scan;
    el('p',s.purpose==='batch'?'바코드 조회 중 '+(s.index+1)+' / '+j.batch.length:'카페24 등록 여부 확인 중');
    if(s.direct){el('p','카페24 직접 조회 중 · 최대 4건 동시 처리','small');return;}
    el('p',j.batch[s.index].code+' · 카페24 조회 탭을 닫지 마세요.','small');
    if(Date.now()-s.time>35000) {
      el('p','응답 지연 · 카페24 로그인과 조회 탭을 확인하세요.');
      button('조회 다시 시도',()=>{
        const current=same(j);
        ensure(current.scan?.token===s.token,'다른 조회가 진행 중입니다.');
        current.scan.token=crypto.randomUUID();current.scan.time=Date.now();GM_setValue(KEY,current);
        workerHandle=GM_openInTab(workerURL(current),{active:false,insert:true,setParent:true});
      });
    }
  }
  function listUI(j) {
    onlyNew(j);
    const codeMode='ma_product_code', nameMode='product_name';
    const mode=j.step==='priced'?codeMode:nameMode;
    const kind=mode===codeMode?'자체 상품코드':'상품명';
    const outcome=result(j,mode);
    if(outcome==='found') return el('p',kind+' 검색 결과가 있습니다. 신규 등록을 중단합니다. 기존 상품은 수정하지 않습니다.');
    if(outcome==='unknown') return el('p','조회 결과를 판별할 수 없습니다. 전체 기간과 검색 조건을 확인하세요.');
    if(outcome==='other') return button(kind+' 중복 확인',()=>{same(j);location.assign(queryURL(j,mode));});
    el('p',kind+' 조회 결과 없음');
    if(mode===codeMode) {
      button('상품명도 중복 확인',()=>{
        ensure(result(j,mode)==='empty','조회 결과가 바뀌었습니다.');
        update(j,{step:'codeOK'});location.assign(queryURL(j,nameMode));
      });
    } else {
      button('비공개 신규 양식 열기',()=>{
        ensure(result(j,mode)==='empty','상품명 중복 여부를 확인하세요.');
        const link=qs('a.eRegProduct[href]');
        ensure(link && link.href.toLowerCase()===shop+'productregister','기본몰 상품등록 주소를 확인하세요.');
        update(j,{step:'new'});location.assign(link.href+'#ec24-'+j.id);
      });
    }
  }
  function render(force=false) {
    if(busy) return;
    const grid=isERP?erpGrid():null, j=readJob();
    const type=grid?.type || page;
    if(isERP)paint(grid,j);
    autoTick(j,type);
    if(workerHandle && !j?.scan) {try{workerHandle.close();}catch{}workerHandle=null;}
    const hidden=(!grid && isERP) || (page==='new' && (!j || url.hash!=='#ec24-'+j.id)) ||
      (page==='popup' && (!j?.popupAt || Date.now()-j.popupAt>300000 || j.step!=='filled'));
    host.style.display=hidden?'none':'block';
    if(hidden) {signature='';holdPreview=null;return;}
    const key=[type,page==='list'?copyState()?.stage:'',j?.id,j?.phase,j?.sent,j?.problem,j?.step,j?.popupAt,j?.scan?.token,j?.scan&&Date.now()-j.scan.time>35000,j?.approved,j?.notice,type==='buy'?JSON.stringify(grid.rows):'',
      page==='list'&&j?result(j,j.step==='priced'?'ma_product_code':'product_name'):'',
      page==='popup'?qs('#selLimit')?.value:''].join('|');
    if(!force && key===signature) return;
    if(!force && !j && type==='buy' && holdPreview?.(grid))return;
    holdPreview=null;
    signature=key; body.replaceChildren();tell('');
    if(page==='list'){
      if(catRun && catBlocked())cancelCatCheck();
      if(reviewing && (reviewBusy()||catBlocked()))stopReview('다른 작업이 시작되었습니다.');
      if(!reviewing)categoryControls();
      if(reviewing||!catBlocked())reviewControls();
      if(reviewing)return;
    }
    if(j) {
      el('b',j.vendor+' · '+j.batch.length+'개 코드');
      el('p',counts(j),'small');
      if(j.notice && !j.scan && (!j.auto||j.finished))el('p',j.notice);
    }
    if(j?.auto) {automaticStatus(j,type);return;}
    if(j?.scan)scanUI(j);
    else if(type==='buy') buyUI(grid,j);
    else if(!j || j.step==='ready')el('p','이카운트 구매현황에서 거래처 조회 후 신제품을 시작하세요.');
    else if(active(j)?.status!==NEW)el('p','등록이 차단된 상품입니다. 구매현황에서 건너뛰세요.');
    else {
      summary(j);
      if(page==='popup') {
        el('p','진행 중인 특정상품 회원할인만 대조합니다.','small');
        if(qs('#selLimit')?.value!=='100') button('혜택 100개씩 보기',()=>{
          const e=qs('#selLimit');ensure(e,'표시 개수 선택란을 확인하세요.');
          e.value='100';e.dispatchEvent(new Event('change',{bubbles:true}));
          return '목록이 갱신되면 5개를 대조하세요.';
        });
        button('일치하는 A~E 혜택 체크',()=>selectPromos(j));
      } else if(j.step==='picked') {
        if(type==='rate') {
          button('품목코드로 특별단가 검색',()=>runSearch(j));
          button('조회된 A~E 단가 대조',()=>{
            const g=erpGrid(); ensure(g?.type==='rate','특별단가 품목별 탭이 아닙니다.');
            const now=same(j);
            const rates=noteRates(now,{code:now.code,rates:specialRates(now,g.rows),source:'품목별 직접 대조'});
            GM_setValue(KEY,{...now,rates,step:'priced'});
            return '특별단가 5건 확인. 카페24 중복 확인을 진행하세요.';
          },true);
        } else el('p','이카운트 특별단가등록 → 품목별에서 조회하세요.');
      } else if(page==='new' && ['new','filled'].includes(j.step)) {
        if(j.step==='new') button('신규 상품 정보 채우기',()=>fillProduct(j));
        else {
          button('할인혜택 추가 창 열기',()=>{
            verify(j);ensure(!promoRows().length,'할인혜택이 이미 들어 있습니다. 내역을 확인하세요.');
            const b=qs('#eSetpromotionAdd');ensure(b,'할인혜택 추가 버튼을 확인하세요.');
            update(j,{popupAt:Date.now()});b.click();
            return '팝업에서 100개씩 보기 → A~E 체크 → 선택';
          });
          button('저장 전 입력값 검증 · 재조회',async()=>{
            await settleNumbers(j);checkAll(j);startScan(same(j),'before');return '마지막으로 바코드 중복을 확인합니다.';
          },true);
          if(j.approved)el('p','상품등록 후 구매현황의 등록 결과 조회 버튼으로 다음 신제품을 준비하세요.','small');
        }
        el('p','자동 저장하지 않습니다. 기본으로 붙은 상품분류와 이미지를 확인하세요.','small');
      } else if(['priced','codeOK'].includes(j.step)) {
        if(page==='list') listUI(j);
        else button('카페24 중복 확인 열기',()=>{
          same(j);window.open(queryURL(j,j.step==='priced'?'ma_product_code':'product_name'),'_blank','noopener');
        });
      } else el('p','카페24 신규 상품 탭에서 계속하세요. 등록을 마쳤다면 작업을 비우세요.');
    }
    if(j && page!=='popup' && (!j.scan || type==='buy')) button('작업 비우기 · 원본 유지',()=>{
      same(j);GM_deleteValue(KEY);return '연동 패널의 선택 정보를 비웠습니다.';
    },true);
  }
  if(page==='new' && /^#ec24-[a-f0-9-]{36}$/.test(url.hash)) {
    window.addEventListener('click',submitGuard,true);
    window.addEventListener('submit',submitGuard,true);
  }
  if(page==='list')window.addEventListener('click',pickCategory,true);
  render();
  if(typeof GM_addValueChangeListener==='function'){
    let redraw=false;
    GM_addValueChangeListener(KEY,(_key,_old,_next,remote)=>{
      if(remote&&!redraw){redraw=true;queueMicrotask(()=>{redraw=false;render();});}
    });
  }
  function refreshPanel(){
    if(isERP)receiveReview(GM_getValue(inspectQ,null));
    render();
  }
  setInterval(refreshPanel,1200);
})();
