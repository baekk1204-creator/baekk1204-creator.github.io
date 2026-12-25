# 📸 지연님의 사진첩

백지연님의 귀엽고 편리한 개인 웹 사진첩입니다.
GitHub Pages로 `https://baekk1204-creator.github.io` 주소에 올라가요.

## 새 사진 추가하는 방법

1. 사진 파일(jpg·png·webp)을 `photos/` 폴더에 넣습니다.
2. `photos.json`의 `photos` 배열에 아래처럼 한 줄(항목)을 추가합니다.

```json
{
  "id": "2026-12-25-01",
  "src": "photos/내사진.jpg",
  "title": "제목",
  "date": "2026-12-25",
  "category": "일상",
  "place": "장소",
  "memo": "짧은 메모",
  "tags": ["태그1", "태그2"]
}
```

- `category`는 자유롭게 정할 수 있고, 탭도 자동으로 생겨요. (예: 일상, 여행, 기록)
- 실제 사진에는 `"sample": true`를 넣지 않으면 돼요. 샘플 카드가 모두 사라지면
  상단의 "예시 카드" 안내도 자동으로 없어집니다.
- `photos.json`은 쉼표(,)와 따옴표(")만 정확히 지키면 돼요.

## 파일 구성

- `index.html` — 화면 구조
- `style.css` — 크림·핑크·버터 파스텔 디자인
- `app.js` — 카테고리 탭, 검색, 정렬, 월별 그룹, 라이트박스
- `photos.json` — 사진 목록 데이터
- `photos/` — 사진 파일 (현재는 샘플 SVG 일러스트 6장)
