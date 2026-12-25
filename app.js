/* =========================================================
   지연님의 사진첩 — app.js
   photos.json 을 읽어서 카테고리 탭, 검색, 정렬, 월별 그룹,
   라이트박스(키보드·스와이프·딥링크)를 처리합니다.
   ========================================================= */
(function () {
  "use strict";

  var DATA_URL = "photos.json";

  var CATEGORY_EMOJI = {
    "일상": "☕",
    "여행": "🧳",
    "기록": "📔",
    "음식": "🍰",
    "풍경": "🌿",
    "가족": "🏠"
  };
  var DEFAULT_EMOJI = "✨";
  var ALL_LABEL = "전체";

  var state = {
    photos: [],
    visible: [],
    category: ALL_LABEL,
    query: "",
    sort: "newest",
    lightboxIndex: -1,
    lastFocus: null
  };

  var els = {};

  function $(id) {
    return document.getElementById(id);
  }

  function normalize(str) {
    return String(str || "").toLowerCase().replace(/\s+/g, " ").trim();
  }

  /* ---------- 날짜 유틸 (시간대 밀림 없이 직접 파싱) ---------- */

  function parseDate(dateStr) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || "").trim());
    if (!m) return null;
    var y = Number(m[1]);
    var mo = Number(m[2]);
    var d = Number(m[3]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return { y: y, m: mo, d: d, key: y * 10000 + mo * 100 + d };
  }

  function formatFullDate(dateStr) {
    var p = parseDate(dateStr);
    if (!p) return dateStr || "";
    return p.y + "년 " + p.m + "월 " + p.d + "일";
  }

  function formatShortDate(dateStr) {
    var p = parseDate(dateStr);
    if (!p) return dateStr || "";
    return p.y + "." + pad2(p.m) + "." + pad2(p.d);
  }

  function formatMonthLabel(dateStr) {
    var p = parseDate(dateStr);
    if (!p) return "날짜 없는 사진";
    return p.y + "년 " + p.m + "월";
  }

  function monthKey(dateStr) {
    var p = parseDate(dateStr);
    if (!p) return "0000-00";
    return p.y + "-" + pad2(p.m);
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function sortValue(photo) {
    var p = parseDate(photo.date);
    return p ? p.key : 0;
  }

  function categoryEmoji(cat) {
    return CATEGORY_EMOJI[cat] || DEFAULT_EMOJI;
  }

  /* ---------- 데이터 로드 ---------- */

  function loadPhotos() {
    return fetch(DATA_URL, { cache: "no-store" })
      .then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        var album = data && typeof data === "object" && !Array.isArray(data) ? data : null;
        var list = album ? data.photos : data;
        if (!Array.isArray(list)) throw new Error("photos.json 형식이 올바르지 않아요");

        if (album) {
          if (typeof album.title === "string" && album.title.trim()) {
            els.albumTitle.textContent = album.title.trim();
            document.title = album.title.trim() + " 📸";
          }
          if (typeof album.subtitle === "string" && album.subtitle.trim()) {
            els.albumSubtitle.textContent = album.subtitle.trim();
          }
        }

        state.photos = list
          .filter(function (p) { return p && typeof p === "object" && p.src; })
          .map(function (p, i) {
            var photo = {
              id: String(p.id || "photo-" + (i + 1)),
              src: String(p.src),
              title: String(p.title || "제목 없는 사진"),
              date: String(p.date || ""),
              category: String(p.category || "기타").trim() || "기타",
              place: String(p.place || ""),
              memo: String(p.memo || ""),
              tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
              sample: p.sample === true
            };
            photo._search = normalize([
              photo.title,
              photo.category,
              photo.place,
              photo.memo,
              photo.date,
              photo.date.replace(/-/g, "."),
              photo.date.replace(/-/g, " "),
              photo.tags.join(" ")
            ].join(" "));
            return photo;
          });

        els.sampleNotice.hidden = !state.photos.some(function (p) { return p.sample; });
        renderTabs();
        render();
        openFromHash();
      });
  }

  /* ---------- 카테고리 탭 ---------- */

  function getCategories() {
    var seen = {};
    var cats = [];
    state.photos.forEach(function (p) {
      if (!seen[p.category]) {
        seen[p.category] = true;
        cats.push(p.category);
      }
    });
    return cats;
  }

  function renderTabs() {
    var cats = getCategories();
    if (state.category !== ALL_LABEL && cats.indexOf(state.category) === -1) {
      state.category = ALL_LABEL;
    }

    var tabs = [ALL_LABEL].concat(cats);
    els.categoryTabs.innerHTML = "";

    tabs.forEach(function (cat) {
      var count = cat === ALL_LABEL
        ? state.photos.length
        : state.photos.filter(function (p) { return p.category === cat; }).length;

      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tab";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", state.category === cat ? "true" : "false");
      btn.dataset.category = cat;

      var emoji = document.createElement("span");
      emoji.setAttribute("aria-hidden", "true");
      emoji.textContent = cat === ALL_LABEL ? "🗂️" : categoryEmoji(cat);

      var label = document.createElement("span");
      label.textContent = cat;

      var cnt = document.createElement("span");
      cnt.className = "tab__count";
      cnt.textContent = String(count);

      btn.appendChild(emoji);
      btn.appendChild(label);
      btn.appendChild(cnt);

      btn.addEventListener("click", function () {
        if (state.category === cat) return;
        state.category = cat;
        updateTabSelection();
        render();
      });

      els.categoryTabs.appendChild(btn);
    });
  }

  function updateTabSelection() {
    var tabs = els.categoryTabs.querySelectorAll(".tab");
    Array.prototype.forEach.call(tabs, function (tab) {
      tab.setAttribute("aria-selected", tab.dataset.category === state.category ? "true" : "false");
    });
  }

  /* ---------- 필터 / 정렬 ---------- */

  function applyFilters() {
    var q = normalize(state.query);
    var terms = q ? q.split(" ").filter(Boolean) : [];

    var list = state.photos.filter(function (p) {
      if (state.category !== ALL_LABEL && p.category !== state.category) return false;
      if (terms.length && !terms.every(function (t) { return p._search.indexOf(t) !== -1; })) return false;
      return true;
    });

    var dir = state.sort === "oldest" ? 1 : -1;
    list.sort(function (a, b) {
      var diff = sortValue(a) - sortValue(b);
      if (diff !== 0) return diff * dir;
      return a.title.localeCompare(b.title, "ko") * dir;
    });

    state.visible = list;
  }

  /* ---------- 갤러리 렌더 ---------- */

  function render() {
    applyFilters();
    els.gallery.innerHTML = "";
    els.errorState.hidden = true;

    var total = state.photos.length;
    var shown = state.visible.length;

    if (total === 0) {
      els.resultCount.innerHTML = "";
      els.gallery.hidden = true;
      els.emptyState.hidden = true;
      return;
    }

    els.gallery.hidden = false;

    if (shown === 0) {
      els.resultCount.innerHTML = "";
      els.emptyState.hidden = false;
      return;
    }

    els.emptyState.hidden = true;
    els.resultCount.innerHTML = shown === total
      ? "총 <strong>" + total + "</strong>장의 추억이 모여 있어요."
      : "찾은 사진 <strong>" + shown + "</strong>장 · 전체 " + total + "장";

    // 월별 그룹화 (정렬 순서 유지)
    var groups = [];
    var groupMap = {};
    state.visible.forEach(function (photo, index) {
      var key = monthKey(photo.date);
      if (!groupMap[key]) {
        groupMap[key] = { key: key, label: formatMonthLabel(photo.date), items: [] };
        groups.push(groupMap[key]);
      }
      groupMap[key].items.push({ photo: photo, index: index });
    });

    var frag = document.createDocumentFragment();

    groups.forEach(function (group) {
      var section = document.createElement("section");
      section.className = "month-group";
      section.setAttribute("aria-label", group.label + " 사진");

      var head = document.createElement("div");
      head.className = "month-group__head";

      var h2 = document.createElement("h2");
      h2.className = "month-group__title";
      h2.textContent = group.label;

      var line = document.createElement("span");
      line.className = "month-group__line";
      line.setAttribute("aria-hidden", "true");

      var cnt = document.createElement("span");
      cnt.className = "month-group__count";
      cnt.textContent = group.items.length + "장";

      head.appendChild(h2);
      head.appendChild(line);
      head.appendChild(cnt);
      section.appendChild(head);

      var cards = document.createElement("div");
      cards.className = "cards";

      group.items.forEach(function (entry) {
        cards.appendChild(buildCard(entry.photo, entry.index));
      });

      section.appendChild(cards);
      frag.appendChild(section);
    });

    els.gallery.appendChild(frag);
  }

  function buildCard(photo, index) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "card";
    card.dataset.photoId = photo.id;
    card.setAttribute("aria-label", photo.title + " 사진 크게 보기");

    var thumb = document.createElement("div");
    thumb.className = "card__thumb";

    var img = document.createElement("img");
    img.src = photo.src;
    img.alt = photo.title + " 사진";
    img.loading = "lazy";
    img.decoding = "async";
    img.width = 800;
    img.height = 600;
    img.addEventListener("error", function () {
      img.alt = "사진을 불러오지 못했어요";
      thumb.classList.add("card__thumb--broken");
    });
    thumb.appendChild(img);

    if (photo.sample) {
      var badge = document.createElement("span");
      badge.className = "card__badge";
      badge.textContent = "예시";
      thumb.appendChild(badge);
    }

    var body = document.createElement("div");
    body.className = "card__body";

    var title = document.createElement("span");
    title.className = "card__title";
    title.textContent = photo.title;

    var meta = document.createElement("span");
    meta.className = "card__meta";

    var date = document.createElement("span");
    date.textContent = formatShortDate(photo.date);
    meta.appendChild(date);

    if (photo.place) {
      var place = document.createElement("span");
      place.className = "card__place";
      place.innerHTML = "<span aria-hidden=\"true\">📍</span>";
      place.appendChild(document.createTextNode(photo.place));
      meta.appendChild(place);
    }

    body.appendChild(title);
    body.appendChild(meta);

    if (photo.memo) {
      var memo = document.createElement("span");
      memo.className = "card__memo";
      memo.textContent = photo.memo;
      body.appendChild(memo);
    }

    card.appendChild(thumb);
    card.appendChild(body);

    card.addEventListener("click", function () {
      openLightbox(index, card);
    });

    return card;
  }

  /* ---------- 라이트박스 ---------- */

  function openLightbox(index, triggerEl) {
    if (index < 0 || index >= state.visible.length) return;
    state.lightboxIndex = index;
    state.lastFocus = triggerEl || document.activeElement;

    updateLightbox();
    els.lightbox.hidden = false;
    document.body.classList.add("is-locked");
    els.lbClose.focus({ preventScroll: true });

    var photo = state.visible[index];
    setHash("photo=" + encodeURIComponent(photo.id));
  }

  function closeLightbox() {
    if (els.lightbox.hidden) return;
    els.lightbox.hidden = true;
    document.body.classList.remove("is-locked");
    state.lightboxIndex = -1;
    clearHash();

    if (state.lastFocus && typeof state.lastFocus.focus === "function") {
      state.lastFocus.focus({ preventScroll: true });
    }
    state.lastFocus = null;
  }

  function stepLightbox(delta) {
    if (state.lightboxIndex < 0) return;
    var next = state.lightboxIndex + delta;
    if (next < 0 || next >= state.visible.length) return;
    state.lightboxIndex = next;
    updateLightbox();

    var photo = state.visible[next];
    setHash("photo=" + encodeURIComponent(photo.id));
  }

  function updateLightbox() {
    var photo = state.visible[state.lightboxIndex];
    if (!photo) return;

    els.lbImg.src = photo.src;
    els.lbImg.alt = photo.title + " 사진";
    els.lbTitle.textContent = photo.title;

    els.lbCategory.innerHTML = "";
    var emoji = document.createElement("span");
    emoji.setAttribute("aria-hidden", "true");
    emoji.textContent = categoryEmoji(photo.category) + " ";
    els.lbCategory.appendChild(emoji);
    els.lbCategory.appendChild(document.createTextNode(photo.category));

    els.lbCounter.textContent = (state.lightboxIndex + 1) + " / " + state.visible.length;
    els.lbDate.textContent = formatFullDate(photo.date) || "날짜 미상";

    if (photo.place) {
      els.lbPlace.hidden = false;
      els.lbPlace.textContent = "";
      var pin = document.createElement("span");
      pin.setAttribute("aria-hidden", "true");
      pin.textContent = "📍 ";
      els.lbPlace.appendChild(pin);
      els.lbPlace.appendChild(document.createTextNode(photo.place));
      els.lbPlace.previousElementSibling.hidden = false;
    } else {
      els.lbPlace.textContent = "";
      els.lbPlace.previousElementSibling.hidden = true;
    }

    els.lbMemo.textContent = photo.memo || "";
    els.lbMemo.hidden = !photo.memo;

    els.lbTags.innerHTML = "";
    photo.tags.forEach(function (tag) {
      var chip = document.createElement("span");
      chip.className = "chip chip--tag";
      chip.textContent = "#" + tag;
      els.lbTags.appendChild(chip);
    });

    els.lbPrev.disabled = state.lightboxIndex <= 0;
    els.lbNext.disabled = state.lightboxIndex >= state.visible.length - 1;

    // 이웃 사진 미리 불러오기
    [state.lightboxIndex - 1, state.lightboxIndex + 1].forEach(function (i) {
      var p = state.visible[i];
      if (p) {
        var pre = new Image();
        pre.src = p.src;
      }
    });
  }

  /* ---------- 해시 딥링크 ---------- */

  function setHash(value) {
    var next = "#" + value;
    if (window.location.hash === next) return;
    try {
      window.history.replaceState(null, "", next);
    } catch (e) {
      window.location.hash = value;
    }
  }

  function clearHash() {
    if (!window.location.hash) return;
    try {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch (e) {
      window.location.hash = "";
    }
  }

  function openFromHash() {
    var hash = window.location.hash.replace(/^#/, "");
    if (!hash) return;
    var id = null;
    if (hash.indexOf("photo=") === 0) {
      try {
        id = decodeURIComponent(hash.slice(6));
      } catch (e) {
        id = hash.slice(6);
      }
    } else {
      id = hash;
    }
    if (!id) return;

    // 전체 보기로 되돌린 뒤 해당 사진 찾기
    var idx = -1;
    for (var i = 0; i < state.visible.length; i++) {
      if (state.visible[i].id === id) { idx = i; break; }
    }
    if (idx === -1) {
      state.category = ALL_LABEL;
      state.query = "";
      els.searchInput.value = "";
      updateTabSelection();
      render();
      for (var j = 0; j < state.visible.length; j++) {
        if (state.visible[j].id === id) { idx = j; break; }
      }
    }
    if (idx !== -1) openLightbox(idx, null);
  }

  /* ---------- 이벤트 연결 ---------- */

  function bindEvents() {
    var searchTimer = null;
    els.searchInput.addEventListener("input", function () {
      var value = els.searchInput.value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        state.query = value;
        render();
      }, 120);
    });

    els.sortSelect.addEventListener("change", function () {
      state.sort = els.sortSelect.value;
      render();
    });

    els.resetFilterBtn.addEventListener("click", function () {
      state.category = ALL_LABEL;
      state.query = "";
      els.searchInput.value = "";
      els.sortSelect.value = "newest";
      state.sort = "newest";
      updateTabSelection();
      render();
    });

    els.lbClose.addEventListener("click", closeLightbox);
    els.lbPrev.addEventListener("click", function () { stepLightbox(-1); });
    els.lbNext.addEventListener("click", function () { stepLightbox(1); });

    els.lightbox.addEventListener("click", function (e) {
      var target = e.target;
      if (target && target.dataset && target.dataset.close === "true") {
        closeLightbox();
      }
    });

    document.addEventListener("keydown", function (e) {
      if (els.lightbox.hidden) {
        // 검색창 단축키: "/" 를 누르면 검색창으로 이동
        if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          var t = e.target;
          var tag = t && t.tagName ? t.tagName.toLowerCase() : "";
          if (tag !== "input" && tag !== "textarea" && tag !== "select" && !(t && t.isContentEditable)) {
            e.preventDefault();
            els.searchInput.focus();
          }
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeLightbox();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepLightbox(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepLightbox(1);
      }
    });

    // 모바일 스와이프
    var touchStartX = 0;
    var touchStartY = 0;
    var touching = false;

    els.lightbox.addEventListener("touchstart", function (e) {
      if (!e.touches || e.touches.length !== 1) return;
      touching = true;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }, { passive: true });

    els.lightbox.addEventListener("touchend", function (e) {
      if (!touching) return;
      touching = false;
      var t = e.changedTouches && e.changedTouches[0];
      if (!t) return;
      var dx = t.clientX - touchStartX;
      var dy = t.clientY - touchStartY;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        stepLightbox(dx < 0 ? 1 : -1);
      }
    }, { passive: true });

    window.addEventListener("hashchange", function () {
      if (els.lightbox.hidden) openFromHash();
    });
  }

  /* ---------- 시작 ---------- */

  function init() {
    els = {
      albumTitle: $("albumTitle"),
      albumSubtitle: $("albumSubtitle"),
      categoryTabs: $("categoryTabs"),
      searchInput: $("searchInput"),
      sortSelect: $("sortSelect"),
      sampleNotice: $("sampleNotice"),
      resultCount: $("resultCount"),
      gallery: $("gallery"),
      emptyState: $("emptyState"),
      resetFilterBtn: $("resetFilterBtn"),
      errorState: $("errorState"),
      lightbox: $("lightbox"),
      lbClose: $("lbClose"),
      lbPrev: $("lbPrev"),
      lbNext: $("lbNext"),
      lbImg: $("lbImg"),
      lbCategory: $("lbCategory"),
      lbCounter: $("lbCounter"),
      lbTitle: $("lbTitle"),
      lbDate: $("lbDate"),
      lbPlace: $("lbPlace"),
      lbMemo: $("lbMemo"),
      lbTags: $("lbTags")
    };

    bindEvents();

    loadPhotos().catch(function (err) {
      console.error(err);
      els.gallery.hidden = true;
      els.errorState.hidden = false;
      els.resultCount.textContent = "";
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
