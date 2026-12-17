# 이가라인 업무 도구

Chrome에서 [Tampermonkey](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo)를 설치한 뒤 확장 프로그램 세부정보에서 **사용자 스크립트 허용**을 켜세요. 담당 업무에 필요한 항목만 설치합니다.

| 프로그램 | 설치 |
| --- | --- |
| 이가라인 · 이카운트 → 카페24 상품등록 | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/product.user.js) |
| 이가라인 카페24 주문번호로 이카운트 거래처 연결 | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/order-customer.user.js) |
| 이가라인 카페24 주문서 상단 사업자 회원 정보 | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/business.user.js) |
| 카페24 → 이카운트 거래처 자동등록 | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/customer.user.js) |
| 카페24 배송완료·배송보류 상품명 빨간 취소선 (인쇄 포함) | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/shipping.user.js) |
| 카페24 입금내역 → 상호명 자동조회 | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/deposit.user.js) |
| 카페24 재고관리 판매량 조회 (금일/전일/이번주/한달) | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/inventory.user.js) |
| 카페24 주문서 QR·주문번호 바코드 | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/barcode.user.js) |
| Flow 할 일 엑셀 일괄 붙여넣기 (Flow Todo Bulk Paste) | [설치 · 업데이트](https://raw.githubusercontent.com/yeachan0586/egaline-tools/main/flow.user.js) |

## 처음 설치할 때

- 설치 화면의 이름과 적용 사이트를 확인한 후 승인하세요. 기존 수동 설치본과 중복으로 켜지지 않게 확인해 주세요.
- 주문번호로 거래처를 연결하는 도구는 최초 한 번 관리자가 별도로 제공한 사내 설정이 필요합니다. 이카운트나 카페24 주문 화면에서 **거래처 연결 · 사내 설정 필요**를 누르고 해당 파일을 선택하세요. 설정 전에는 연결하지 않습니다.
- 설정 파일, 주문 내역, 백업 파일, API 키는 이 저장소나 이슈에 올리지 마세요.

## 업데이트

Tampermonkey에서 업데이트 확인을 켜 두세요. PC별 확인 주기에 따라 적용됩니다. 진행 중인 작업이 끝나면 관련 탭을 새로고침하세요. 새 도구는 개별 설치가 필요합니다.
