/* =========================================================
   지연님의 사진첩 — app.js
   Supabase(이메일/비밀번호 로그인) + 비공개 Storage/DB 사진첩
   - 로그인 전: 잠금 화면 (사진 목록은 전혀 보이지 않음)
   - 로그인 후: 사진 목록(서명 URL), 업로드, 삭제, 검색/정렬/라이트박스
   ========================================================= */
(function () {
  "use strict";

  var SUPABASE_URL = "https://kdynuyjtbzyjiyyuazgt.supabase.co";
  var SUPABASE_ANON_KEY =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImtkeW51eWp0Ynp5aml5eXVhemd0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTgxNDAxODksImV4cCI6MjExMzcxNjE4OX0.yvGAw5IJtPwWkZwLkTz9maiEjaYp2TswsRlq8zNezbc";
  var PHOTOS_BUCKET = "photos";
  var SIGNED_URL_TTL = 3600; // 서명 URL 1시간 유효
  var PHOTO_BATCH_SIZE = 30; // 처음·추가로 서명 URL을 받아 화면에 붙이는 사진 수
  var PHOTO_SELECT_COLUMNS = "id,title,category,taken_date,place,memo,storage_path,file_size,created_at";
  var UPLOAD_MAX_SIDE = 1600; // 업로드 시 긴 변 최대 픽셀
  var UPLOAD_JPEG_QUALITY = 0.85;
  var UPLOAD_RESIZE_THRESHOLD = 300 * 1024; // 300KB 이하는 원본 그대로 올려요
  var DEFAULT_EMAIL = "baekk1204@gmail.com";
  var ALL_LABEL = "전체";
  var UPLOAD_CATEGORIES = ["일상", "여행", "기록"];
  var GRID_COLS_KEY = "jiyeon-photo-grid-cols";
  var GRID_COLS_STEPS = [3, 5];
  var DEFAULT_GRID_COLS = 3;

  var CATEGORY_EMOJI = {
    "일상": "☕",
    "여행": "🧳",
    "기록": "📔",
    "음식": "🍰",
    "풍경": "🌿",
    "가족": "🏠"
  };
  var DEFAULT_EMOJI = "✨";

  var state = {
    user: null,
    photos: [],
    visible: [],
    category: ALL_LABEL,
    query: "",
    sort: "newest",
    gridCols: DEFAULT_GRID_COLS,
    shown: 0, // state.visible 앞쪽부터 서명 URL을 받아 화면에 붙인 장 수
    loadingMore: false,
    loadMoreError: "",
    pageSeq: 0, // 필터/정렬이 바뀌면 증가 — 늦게 도착한 이전 배치 무시
    lightboxIndex: -1,
    lastFocus: null,
    pending: [], // { file, url, status }
    uploading: false,
    deleting: false
  };

  var els = {};
  var sb = null;
  var loadSeq = 0;
  var activeUid = null;
  var booted = false;
  var toastTimer = null;
  var dropzoneDefaultHtml = "";
  var existingHashes = {}; // photo.id -> SHA-256 (내용이 같은 사진 확인용)
  var galleryObserver = null; // 더 보기 자동 로딩(IntersectionObserver)
  var dupResolver = null; // 중복 확인 모달의 선택 대기 Promise
  var dupUsedKeys = {}; // 중복 확인 모달에서 이미 쓰고 있는 이름들

  function $(id) {
    return document.getElementById(id);
  }

  function normalize(str) {
    return String(str || "").toLowerCase().replace(/\s+/g, " ").trim();
  }

  /* ---------- 날짜 유틸 (시간대 밀림 없이 직접 파싱) ---------- */

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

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

  function dateStrFromMs(ms) {
    var d = new Date(ms);
    if (isNaN(d.getTime())) return "";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function todayLocalDate() {
    return dateStrFromMs(Date.now());
  }

  function sortValue(photo) {
    var p = parseDate(photo.date);
    return p ? p.key : 0;
  }

  function categoryEmoji(cat) {
    return CATEGORY_EMOJI[cat] || DEFAULT_EMOJI;
  }

  /* ---------- 화면 전환 ---------- */

  function showScreen(name) {
    els.bootScreen.hidden = name !== "boot";
    els.lockScreen.hidden = name !== "lock";
    els.appRoot.hidden = name !== "app";
    document.body.setAttribute("data-screen", name);
  }

  function syncBodyLock() {
    var locked = !els.lightbox.hidden || !els.uploadModal.hidden || (els.dupModal && !els.dupModal.hidden);
    document.body.classList.toggle("is-locked", locked);
  }

  /* ---------- 토스트 ---------- */

  function showToast(message) {
    window.clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.hidden = false;
    toastTimer = window.setTimeout(function () {
      els.toast.hidden = true;
    }, 3400);
  }

  /* ---------- Supabase 클라이언트 ---------- */

  function getClient() {
    if (sb) return sb;
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      throw new Error("Supabase 라이브러리를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.");
    }
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    return sb;
  }

  /* ---------- 인증 ---------- */

  function showLoginError(message) {
    els.loginError.textContent = message;
    els.loginError.hidden = false;
  }

  function hideLoginError() {
    els.loginError.hidden = true;
    els.loginError.textContent = "";
  }

  function setLoginBusy(busy) {
    els.loginSubmit.disabled = busy;
    els.loginSubmit.textContent = busy ? "여는 중..." : "사진첩 열기";
    els.loginEmail.disabled = busy;
    els.loginPassword.disabled = busy;
  }

  function friendlyAuthError(err) {
    var msg = (err && (err.message || err.error_description || err.msg)) || "";
    var code = (err && (err.code || err.error_code)) || "";
    var lower = String(msg).toLowerCase();
    if (code === "invalid_credentials" || lower.indexOf("invalid login credentials") !== -1) {
      return "이메일이나 비밀번호가 맞지 않아요. 다시 확인해 주세요.";
    }
    if (code === "email_not_confirmed" || lower.indexOf("email not confirmed") !== -1) {
      return "이메일 인증이 아직 안 됐어요.";
    }
    if (lower.indexOf("rate") !== -1 || lower.indexOf("too many") !== -1) {
      return "시도가 너무 잦아요. 잠시 후 다시 시도해 주세요.";
    }
    if (lower.indexOf("failed to fetch") !== -1 || lower.indexOf("network") !== -1) {
      return "인터넷 연결을 확인한 뒤 다시 시도해 주세요.";
    }
    return "로그인하지 못했어요. 잠시 후 다시 시도해 주세요.";
  }

  function handleLoginSubmit(e) {
    e.preventDefault();
    if (!sb || els.loginSubmit.disabled) return;
    var email = els.loginEmail.value.trim() || DEFAULT_EMAIL;
    var password = els.loginPassword.value;
    hideLoginError();
    if (!email) {
      showLoginError("이메일을 입력해 주세요.");
      els.loginEmail.focus();
      return;
    }
    if (!password) {
      showLoginError("비밀번호를 입력해 주세요.");
      els.loginPassword.focus();
      return;
    }
    setLoginBusy(true);
    sb.auth
      .signInWithPassword({ email: email, password: password })
      .then(function (res) {
        if (res && res.error) {
          setLoginBusy(false);
          showLoginError(friendlyAuthError(res.error));
          els.loginPassword.select();
          return;
        }
        // 성공하면 onAuthStateChange 에서 화면을 바꿔요.
        els.loginPassword.value = "";
        if (res && res.data && res.data.session) {
          handleSession(res.data.session);
        }
      })
      .catch(function (err) {
        console.error(err);
        setLoginBusy(false);
        showLoginError(friendlyAuthError(err));
      });
  }

  function handleLogout() {
    if (!sb) return;
    els.logoutBtn.disabled = true;
    sb.auth
      .signOut()
      .then(function (res) {
        els.logoutBtn.disabled = false;
        if (res && res.error) throw res.error;
        handleSession(null);
        showToast("안전하게 로그아웃했어요");
      })
      .catch(function (err) {
        console.error(err);
        els.logoutBtn.disabled = false;
        showToast("로그아웃하지 못했어요. 다시 시도해 주세요.");
      });
  }

  function handleSession(session) {
    var user = session && session.user ? session.user : null;
    var uid = user ? user.id : null;
    setLoginBusy(false);

    if (!booted) {
      booted = true;
      activeUid = uid;
      renderAuthState(user);
      return;
    }
    if (uid === activeUid) {
      if (user) els.userEmail.textContent = (user.email || "") + " 님, 반가워요";
      return;
    }
    activeUid = uid;
    renderAuthState(user);
  }

  function renderAuthState(user) {
    state.user = user;
    if (user) {
      hideLoginError();
      els.loginPassword.value = "";
      els.loginEmail.value = user.email || DEFAULT_EMAIL;
      els.userEmail.textContent = (user.email || "") + " 님, 반가워요";
      els.logoutBtn.disabled = false;
      showScreen("app");
      loadPhotos();
    } else {
      resetAfterLogout();
      els.loginEmail.value = DEFAULT_EMAIL;
      els.loginPassword.value = "";
      showScreen("lock");
      window.setTimeout(function () {
        try {
          els.loginPassword.focus({ preventScroll: true });
        } catch (e) {
          /* ignore */
        }
      }, 80);
    }
  }

  function resetAfterLogout() {
    loadSeq++;
    state.photos = [];
    state.visible = [];
    state.category = ALL_LABEL;
    state.query = "";
    state.sort = "newest";
    state.shown = 0;
    state.loadingMore = false;
    state.loadMoreError = "";
    state.pageSeq++;
    if (galleryObserver) galleryObserver.disconnect();
    els.categoryTabs.innerHTML = "";
    els.gallery.innerHTML = "";
    els.gallery.hidden = true;
    els.galleryLoading.hidden = true;
    els.emptyState.hidden = true;
    els.noPhotosState.hidden = true;
    els.errorState.hidden = true;
    els.resultCount.innerHTML = "";
    els.searchInput.value = "";
    els.sortSelect.value = "newest";
    els.toolbar.hidden = false;
    closeLightbox(true);
    closeUploadModal(true);
    closeDupModal("skip");
    els.toast.hidden = true;
  }

  /* ---------- 사진 목록 불러오기 ---------- */

  function signPaths(paths) {
    var map = {};
    if (!paths.length) return Promise.resolve(map);
    var chunks = [];
    for (var i = 0; i < paths.length; i += 100) {
      chunks.push(paths.slice(i, i + 100));
    }
    return chunks.reduce(function (chain, chunk) {
      return chain.then(function () {
        return sb.storage
          .from(PHOTOS_BUCKET)
          .createSignedUrls(chunk, SIGNED_URL_TTL)
          .then(function (res) {
            if (res && res.error) throw res.error;
            (res && res.data ? res.data : []).forEach(function (item) {
              if (item && item.path && item.signedUrl) {
                map[item.path] = item.signedUrl;
              }
            });
          });
      });
    }, Promise.resolve()).then(function () {
      return map;
    });
  }

  // 필요한 사진에만 서명 URL을 붙여요 (이미 있으면 건너뜀)
  function ensureSigned(list) {
    var need = [];
    (list || []).forEach(function (p) {
      if (p && !p.src && p.storagePath) need.push(p);
    });
    if (!need.length) return Promise.resolve();
    var paths = need.map(function (p) {
      return p.storagePath;
    });
    return signPaths(paths).then(function (urlMap) {
      need.forEach(function (p) {
        if (urlMap[p.storagePath]) p.src = urlMap[p.storagePath];
      });
    });
  }

  function mapRow(row, urlMap) {
    var category = String(row.category || "").trim() || "일상";
    var date = row.taken_date ? String(row.taken_date) : "";
    var title = String(row.title || "").trim() || formatFullDate(date) || "제목 없는 사진";
    var photo = {
      id: String(row.id),
      src: urlMap[row.storage_path] || "",
      storagePath: row.storage_path || "",
      title: title,
      date: date,
      category: category,
      place: String(row.place || ""),
      memo: String(row.memo || ""),
      tags: [],
      sample: false,
      fileSize: row.file_size,
      createdAt: row.created_at || ""
    };
    photo._search = normalize([
      photo.title,
      photo.category,
      photo.place,
      photo.memo,
      photo.date,
      photo.date.replace(/-/g, "."),
      photo.date.replace(/-/g, " ")
    ].join(" "));
    return photo;
  }

  function loadPhotos() {
    if (!sb || !state.user) return Promise.resolve();
    var seq = ++loadSeq;
    state.pageSeq++;
    state.loadingMore = false;
    state.loadMoreError = "";
    if (galleryObserver) galleryObserver.disconnect();
    els.galleryLoading.hidden = false;
    els.errorState.hidden = true;
    els.gallery.hidden = true;
    els.noPhotosState.hidden = true;
    els.emptyState.hidden = true;
    els.resultCount.innerHTML = "";

    return sb
      .from("photos")
      .select(PHOTO_SELECT_COLUMNS)
      .order("created_at", { ascending: false })
      .then(function (res) {
        if (res && res.error) throw res.error;
        if (seq !== loadSeq) return;
        var rows = res && Array.isArray(res.data) ? res.data : [];
        // 서명 URL이 필요 없는 메타데이터만 먼저 받아두고, 첫 30장만 바로 서명해 화면을 띄워요.
        state.photos = rows.map(function (row) {
          return mapRow(row, {});
        });
        els.galleryLoading.hidden = true;
        renderTabs();
        refreshView();
        openFromHash();
      })
      .catch(function (err) {
        if (seq !== loadSeq) return;
        console.error("사진을 불러오지 못했어요", err);
        els.galleryLoading.hidden = true;
        els.gallery.hidden = true;
        els.noPhotosState.hidden = true;
        els.emptyState.hidden = true;
        els.toolbar.hidden = true;
        els.errorState.hidden = false;
      });
  }

  /* ---------- 카테고리 탭 ---------- */

  function getCategories() {
    var seen = {};
    var cats = [];
    UPLOAD_CATEGORIES.forEach(function (c) {
      if (!seen[c]) {
        seen[c] = true;
        cats.push(c);
      }
    });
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
      var count =
        cat === ALL_LABEL
          ? state.photos.length
          : state.photos.filter(function (p) {
              return p.category === cat;
            }).length;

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
        refreshView();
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
      if (
        terms.length &&
        !terms.every(function (t) {
          return p._search.indexOf(t) !== -1;
        })
      ) {
        return false;
      }
      return true;
    });

    var dir = state.sort === "oldest" ? 1 : -1;
    list.sort(function (a, b) {
      var diff = sortValue(a) - sortValue(b);
      if (diff !== 0) return diff * dir;
      var ca = String(a.createdAt || "");
      var cb = String(b.createdAt || "");
      if (ca !== cb) return ca < cb ? -dir : dir;
      return a.title.localeCompare(b.title, "ko") * dir;
    });

    state.visible = list;
  }

  /* ---------- 그리드 보기 칸 수 (3칸 / 5칸, localStorage 유지) ---------- */

  function readGridCols() {
    try {
      var saved = window.localStorage.getItem(GRID_COLS_KEY);
      var n = Number(saved);
      return GRID_COLS_STEPS.indexOf(n) !== -1 ? n : DEFAULT_GRID_COLS;
    } catch (e) {
      return DEFAULT_GRID_COLS;
    }
  }

  function saveGridCols(cols) {
    try {
      window.localStorage.setItem(GRID_COLS_KEY, String(cols));
    } catch (e) {
      /* 저장할 수 없어도 이번 화면에서는 적용 */
    }
  }

  function applyGridCols() {
    if (els.gallery) {
      els.gallery.dataset.cols = String(state.gridCols);
    }
    if (!els.viewToggle) return;
    var btns = els.viewToggle.querySelectorAll("[data-cols]");
    for (var i = 0; i < btns.length; i++) {
      btns[i].setAttribute(
        "aria-pressed",
        btns[i].dataset.cols === String(state.gridCols) ? "true" : "false"
      );
    }
  }

  function setGridCols(cols) {
    if (GRID_COLS_STEPS.indexOf(cols) === -1) return;
    state.gridCols = cols;
    saveGridCols(cols);
    applyGridCols();
  }

  /* ---------- 분할 로딩 (처음 30장 → 스크롤/더 보기마다 30장) ---------- */

  // 필터·정렬·검색이 바뀌면 그 결과의 처음 30장부터 다시 띄워요.
  function refreshView() {
    state.pageSeq++;
    state.shown = 0;
    state.loadMoreError = "";
    state.loadingMore = true;
    render();
    return fetchNextBatch(state.pageSeq);
  }

  function loadNextBatch() {
    if (state.loadingMore) return Promise.resolve();
    if (state.shown >= state.visible.length) return Promise.resolve();
    state.loadingMore = true;
    state.loadMoreError = "";
    updateLoadMoreButton();
    return fetchNextBatch(state.pageSeq);
  }

  function fetchNextBatch(seq) {
    var batch = state.visible.slice(state.shown, state.shown + PHOTO_BATCH_SIZE);
    if (!batch.length) {
      state.loadingMore = false;
      render();
      return Promise.resolve();
    }
    return ensureSigned(batch)
      .then(function () {
        if (seq !== state.pageSeq) return;
        state.loadingMore = false;
        state.shown += batch.length;
        render();
      })
      .catch(function (err) {
        if (seq !== state.pageSeq) return;
        console.error("다음 사진을 불러오지 못했어요", err);
        state.loadingMore = false;
        state.loadMoreError = "다음 사진을 불러오지 못했어요. 다시 시도해 주세요.";
        render();
      });
  }

  function updateLoadMoreButton() {
    var btn = document.getElementById("loadMoreBtn");
    if (!btn) return;
    var remaining = Math.max(0, state.visible.length - state.shown);
    btn.disabled = !!state.loadingMore;
    btn.textContent = state.loadingMore ? "불러오는 중..." : "더 보기 (남은 " + remaining + "장)";
  }

  function renderGalleryFooter(visibleCount, shownEnd) {
    var remaining = visibleCount - shownEnd;
    if (remaining <= 0) return;

    var foot = document.createElement("div");
    foot.className = "gallery-foot";

    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "loadMoreBtn";
    btn.className = "btn btn--soft gallery-foot__btn";
    btn.textContent = state.loadingMore ? "불러오는 중..." : "더 보기 (남은 " + remaining + "장)";
    btn.disabled = !!state.loadingMore;
    btn.addEventListener("click", function () {
      loadNextBatch();
    });
    foot.appendChild(btn);

    if (state.loadMoreError) {
      var msg = document.createElement("p");
      msg.className = "gallery-foot__error";
      msg.textContent = state.loadMoreError;
      foot.appendChild(msg);
    }

    var sentinel = document.createElement("div");
    sentinel.className = "gallery-sentinel";
    sentinel.id = "gallerySentinel";
    sentinel.setAttribute("aria-hidden", "true");
    foot.appendChild(sentinel);

    els.gallery.appendChild(foot);
  }

  function observeSentinel() {
    var sentinel = document.getElementById("gallerySentinel");
    if (!sentinel || !("IntersectionObserver" in window)) return;
    if (!galleryObserver) {
      galleryObserver = new IntersectionObserver(
        function (entries) {
          for (var i = 0; i < entries.length; i++) {
            if (entries[i].isIntersecting) {
              loadNextBatch();
              break;
            }
          }
        },
        { rootMargin: "200px 0px" }
      );
    }
    galleryObserver.disconnect();
    galleryObserver.observe(sentinel);
  }

  /* ---------- 갤러리 렌더 ---------- */

  function render() {
    applyFilters();
    els.gallery.innerHTML = "";
    els.errorState.hidden = true;

    var total = state.photos.length;
    var visibleCount = state.visible.length;

    if (total === 0) {
      els.resultCount.innerHTML = "";
      els.gallery.hidden = true;
      els.emptyState.hidden = true;
      els.noPhotosState.hidden = false;
      els.toolbar.hidden = true;
      return;
    }

    els.noPhotosState.hidden = true;
    els.toolbar.hidden = false;
    els.gallery.hidden = false;

    if (visibleCount === 0) {
      els.resultCount.innerHTML = "";
      els.emptyState.hidden = false;
      return;
    }

    els.emptyState.hidden = true;
    els.resultCount.innerHTML =
      visibleCount === total
        ? "총 <strong>" + total + "</strong>장의 추억이 모여 있어요."
        : "찾은 사진 <strong>" + visibleCount + "</strong>장 · 전체 " + total + "장";

    // 앞에서부터 서명 URL이 준비된(state.shown장) 만큼만 월별로 그려요.
    var shownEnd = Math.min(state.shown, visibleCount);
    var prefix = state.visible.slice(0, shownEnd);

    // 월별 그룹화 (정렬 순서 유지)
    var groups = [];
    var groupMap = {};
    prefix.forEach(function (photo, index) {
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

    renderGalleryFooter(visibleCount, shownEnd);
    observeSentinel();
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
    img.alt = photo.title + " 사진";
    img.loading = "lazy";
    img.decoding = "async";
    img.width = 800;
    img.height = 600;
    img.addEventListener("error", function () {
      img.alt = "사진을 불러오지 못했어요";
      thumb.classList.add("card__thumb--broken");
    });
    if (photo.src) {
      img.src = photo.src;
    } else {
      thumb.classList.add("card__thumb--broken");
    }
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
    syncBodyLock();
    els.lbClose.focus({ preventScroll: true });

    var photo = state.visible[index];
    setHash("photo=" + encodeURIComponent(photo.id));
  }

  function closeLightbox(silent) {
    if (els.lightbox.hidden) return;
    els.lightbox.hidden = true;
    state.lightboxIndex = -1;
    state.deleting = false;
    cancelDelete();
    syncBodyLock();
    if (!silent) clearHash();

    if (!silent && state.lastFocus && typeof state.lastFocus.focus === "function") {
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
    var photoIndex = state.lightboxIndex;

    cancelDelete();

    els.lbImg.alt = photo.title + " 사진";
    if (photo.src) {
      els.lbImg.src = photo.src;
    } else {
      // 아직 서명 URL이 없는 사진(예: 링크로 바로 연 사진)은 그 사진만 서명해 보여줘요.
      els.lbImg.removeAttribute("src");
      ensureSigned([photo]).then(function () {
        if (state.lightboxIndex !== photoIndex) return;
        if (photo.src) els.lbImg.src = photo.src;
      });
    }
    els.lbTitle.textContent = photo.title;

    els.lbCategory.innerHTML = "";
    var emoji = document.createElement("span");
    emoji.setAttribute("aria-hidden", "true");
    emoji.textContent = categoryEmoji(photo.category) + " ";
    els.lbCategory.appendChild(emoji);
    els.lbCategory.appendChild(document.createTextNode(photo.category));

    els.lbCounter.textContent = state.lightboxIndex + 1 + " / " + state.visible.length;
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
    (photo.tags || []).forEach(function (tag) {
      var chip = document.createElement("span");
      chip.className = "chip chip--tag";
      chip.textContent = "#" + tag;
      els.lbTags.appendChild(chip);
    });

    els.lbPrev.disabled = state.lightboxIndex <= 0;
    els.lbNext.disabled = state.lightboxIndex >= state.visible.length - 1;

    // 이웃 사진 미리 불러오기 (서명 URL이 이미 있는 사진만)
    [state.lightboxIndex - 1, state.lightboxIndex + 1].forEach(function (i) {
      var p = state.visible[i];
      if (p && p.src) {
        var pre = new Image();
        pre.src = p.src;
      }
    });
  }

  /* ---------- 삭제 ---------- */

  function requestDelete() {
    var photo = state.visible[state.lightboxIndex];
    if (!photo || state.deleting) return;
    els.lbDeleteConfirmText.textContent = '"' + photo.title + '" 사진을 삭제할까요?';
    els.lbDeleteRow.hidden = true;
    els.lbDeleteConfirm.hidden = false;
    els.lbDeleteConfirmBtn.disabled = false;
    els.lbDeleteConfirmBtn.textContent = "삭제하기";
    els.lbDeleteCancel.focus({ preventScroll: true });
  }

  function cancelDelete() {
    els.lbDeleteConfirm.hidden = true;
    els.lbDeleteConfirmText.textContent = "";
    els.lbDeleteRow.hidden = false;
    els.lbDeleteConfirmBtn.disabled = false;
    els.lbDeleteCancel.disabled = false;
    els.lbDeleteConfirmBtn.textContent = "삭제하기";
  }

  function setDeleteBusy(busy) {
    state.deleting = busy;
    els.lbDeleteConfirmBtn.disabled = busy;
    els.lbDeleteCancel.disabled = busy;
    els.lbDeleteConfirmBtn.textContent = busy ? "삭제 중..." : "삭제하기";
  }

  function confirmDelete() {
    var photo = state.visible[state.lightboxIndex];
    if (!photo || state.deleting || !sb) return;
    setDeleteBusy(true);

    var chain = Promise.resolve();
    if (photo.storagePath) {
      chain = chain.then(function () {
        return sb.storage
          .from(PHOTOS_BUCKET)
          .remove([photo.storagePath])
          .then(function (res) {
            if (res && res.error) throw res.error;
          });
      });
    }
    chain
      .then(function () {
        return sb
          .from("photos")
          .delete()
          .eq("id", photo.id)
          .then(function (res) {
            if (res && res.error) throw res.error;
          });
      })
      .then(function () {
        setDeleteBusy(false);
        closeLightbox();
        showToast("🗑️ 사진을 삭제했어요");
        loadPhotos();
      })
      .catch(function (err) {
        console.error(err);
        setDeleteBusy(false);
        showToast("삭제하지 못했어요. 잠시 후 다시 시도해 주세요.");
      });
  }

  /* ---------- 중복 확인 (이름·사진 파일) ---------- */

  function sha256Hex(buffer) {
    if (!(window.crypto && window.crypto.subtle && typeof window.crypto.subtle.digest === "function")) {
      return Promise.resolve(null);
    }
    return window.crypto.subtle
      .digest("SHA-256", buffer)
      .then(function (digest) {
        var bytes = new Uint8Array(digest);
        var hex = "";
        for (var i = 0; i < bytes.length; i++) {
          hex += (bytes[i] + 0x100).toString(16).slice(1);
        }
        return hex;
      })
      .catch(function () {
        return null;
      });
  }

  function hashPendingFile(entry) {
    if (entry.hash !== undefined) return Promise.resolve(entry.hash);
    if (entry.hashPromise) return entry.hashPromise;
    entry.hashPromise = preparePendingFile(entry)
      .then(function (prep) {
        var blob = prep && prep.blob;
        if (!blob || typeof blob.arrayBuffer !== "function") return null;
        return blob.arrayBuffer().then(sha256Hex);
      })
      .then(function (hex) {
        entry.hash = hex || null;
        entry.hashPromise = null;
        return entry.hash;
      })
      .catch(function () {
        entry.hash = null;
        entry.hashPromise = null;
        return null;
      });
    return entry.hashPromise;
  }

  function hashExistingPhoto(photo) {
    var id = photo && photo.id ? String(photo.id) : "";
    if (id && existingHashes[id]) return Promise.resolve(existingHashes[id]);
    if (!photo || typeof fetch !== "function") return Promise.resolve(null);
    if (photo._sha256Promise) return photo._sha256Promise;
    // 같은 크기의 후보만 골라 실제로 비교할 때, 서명 URL이 없으면 그 사진만 서명해 와요.
    var srcPromise = photo.src
      ? Promise.resolve(photo.src)
      : ensureSigned([photo]).then(function () {
          return photo.src;
        });
    photo._sha256Promise = srcPromise
      .then(function (src) {
        if (!src) throw new Error("이미지 주소가 없어요");
        return fetch(src, { cache: "force-cache" });
      })
      .then(function (res) {
        if (!res || !res.ok) throw new Error("이미지를 불러오지 못했어요");
        return res.blob();
      })
      .then(function (blob) {
        return blob.arrayBuffer();
      })
      .then(sha256Hex)
      .then(function (hex) {
        photo._sha256Promise = null;
        if (hex && id) existingHashes[id] = hex;
        return hex || null;
      })
      .catch(function () {
        photo._sha256Promise = null;
        return null;
      });
    return photo._sha256Promise;
  }

  function suggestNextTitle(baseTitle, usedTitles) {
    var base = String(baseTitle || "").trim() || "제목 없는 사진";
    var m = /^(.*?)\s*\((\d+)\)$/.exec(base);
    var root = m && m[1].trim() ? m[1].trim() : base;
    var n = m ? Number(m[2]) + 1 : 2;
    var used = {};
    (usedTitles || []).forEach(function (t) {
      var k = normalize(t);
      if (k) used[k] = true;
    });
    for (var guard = 0; guard < 500; guard++) {
      var cand = root + " (" + n + ")";
      if (!used[normalize(cand)]) return cand;
      n++;
    }
    return root + " (" + Date.now() + ")";
  }

  function findDuplicate(entry, proposedTitle, uploadedInBatch, meta) {
    var file = entry.file;
    var key = normalize(proposedTitle);
    var fileNameKey = normalize(file.name || "");
    var autoKey = normalize(autoTitleFor(file, meta.takenDate));

    var titleMatches = [];
    if (key) {
      state.photos.forEach(function (p) {
        if (normalize(p.title) === key) titleMatches.push(p);
      });
      (uploadedInBatch || []).forEach(function (u) {
        if (normalize(u.title) === key && titleMatches.indexOf(u) === -1) titleMatches.push(u);
      });
    }

    return preparePendingFile(entry).then(function (prep) {
      // 최적화 후 실제로 저장될 크기끼리 비교해요 (저장 파일과 같은 기준)
      var size = prep && typeof prep.size === "number" ? prep.size : null;
      return hashPendingFile(entry).then(function (newHash) {
      var fileMatches = [];
      var sameSizeExisting = [];
      var sameSizeBatch = [];

      if (size !== null && size > 0) {
        state.photos.forEach(function (p) {
          if (p.fileSize !== null && p.fileSize !== undefined && Number(p.fileSize) === size) {
            sameSizeExisting.push(p);
          }
        });
        (uploadedInBatch || []).forEach(function (u) {
          if (u.size === size) sameSizeBatch.push(u);
        });
      }

      // 이번에 함께 올리는 사진과 비교 (해시가 있으면 해시로, 없으면 크기+파일명으로)
      sameSizeBatch.forEach(function (u) {
        if (newHash && u.hash) {
          if (newHash === u.hash && fileMatches.indexOf(u) === -1) fileMatches.push(u);
        } else if (fileNameKey && normalize(u.fileName || "") === fileNameKey && fileMatches.indexOf(u) === -1) {
          fileMatches.push(u);
        }
      });

      // 이미 저장된 사진 중 크기가 같은 후보만 실제 이미지 내용(SHA-256)을 비교
      var chain = Promise.resolve();
      sameSizeExisting.slice(0, 30).forEach(function (p) {
        chain = chain.then(function () {
          return hashExistingPhoto(p).then(function (oldHash) {
            if (fileMatches.indexOf(p) !== -1) return;
            if (newHash && oldHash) {
              if (newHash === oldHash) fileMatches.push(p);
            } else if (normalize(p.title) === autoKey || (fileNameKey && normalize(p.title) === fileNameKey)) {
              // 해시를 구하지 못했을 때만 크기+파일명(자동 제목) 기준으로 대신해요.
              fileMatches.push(p);
            }
          });
        });
      });

      return chain.then(function () {
        if (!fileMatches.length && !newHash && autoKey && autoKey === key) {
          // 해시를 쓸 수 없는 환경 보조 기준: 파일명에서 만든 제목과 같은 사진
          state.photos.forEach(function (p) {
            if (normalize(p.title) === autoKey && titleMatches.indexOf(p) === -1) fileMatches.push(p);
          });
        }

        var fileMatch = fileMatches[0] || null;
        var titleMatch = titleMatches[0] || null;
        if (!fileMatch && !titleMatch) return null;

        var all = [];
        fileMatches.forEach(function (x) {
          if (x && all.indexOf(x) === -1) all.push(x);
        });
        titleMatches.forEach(function (x) {
          if (x && all.indexOf(x) === -1) all.push(x);
        });

        var reason;
        if (fileMatch && titleMatch) reason = "같은 사진 파일이고, 이름(상품명)도 같아요";
        else if (fileMatch) reason = "같은 사진 파일이 있어요";
        else reason = "같은 이름(상품명)이 있어요";

        return {
          existing: fileMatch || titleMatch,
          reason: reason,
          moreCount: Math.max(0, all.length - 1),
          newTitle: proposedTitle
        };
      });
      });
    });
  }

  function setDupHint(text, isError) {
    els.dupHint.textContent = text || "";
    els.dupHint.classList.toggle("is-error", !!isError);
  }

  function openDupModal(entry, dup, meta, info, usedTitles) {
    return new Promise(function (resolve) {
      dupResolver = resolve;

      dupUsedKeys = {};
      (usedTitles || []).forEach(function (t) {
        var k = normalize(t);
        if (k) dupUsedKeys[k] = true;
      });

      var ex = dup.existing || {};
      els.dupOldImg.alt = (ex.title || "기존 사진") + " 사진";
      if (ex.src) {
        els.dupOldImg.src = ex.src;
      } else if (ex.storagePath) {
        // 아직 화면에 없는 기존 사진은 비교할 때만 서명 URL을 받아 와요.
        els.dupOldImg.removeAttribute("src");
        ensureSigned([ex]).then(function () {
          els.dupOldImg.src = ex.src || "";
        });
      } else {
        els.dupOldImg.removeAttribute("src");
      }
      els.dupOldTitle.textContent = ex.title || "제목 없는 사진";
      var oldMeta = [formatShortDate(ex.date) || "날짜 미상", ex.category || ""].filter(Boolean).join(" · ");
      if (ex.isNew) oldMeta = (oldMeta ? oldMeta + " · " : "") + "방금 올린 사진";
      els.dupOldMeta.textContent = oldMeta;

      els.dupNewImg.src = entry.url || "";
      els.dupNewImg.alt = (dup.newTitle || "새 사진") + " 사진";
      els.dupNewTitle.textContent = dup.newTitle || "제목 없는 사진";
      els.dupNewMeta.textContent = [formatShortDate(meta.takenDate) || "날짜 미상", meta.category || ""]
        .filter(Boolean)
        .join(" · ");

      els.dupReason.textContent = dup.reason || "이미 있는 사진과 겹쳐요";
      els.dupLead.textContent =
        (dup.moreCount > 0 ? "이 사진 말고도 겹치는 사진이 " + dup.moreCount + "장 더 있어요. " : "") +
        "기존 사진과 새 사진을 비교해 보고, 올릴지 정해 주세요.";
      els.dupStep.textContent = info
        ? info.total + "장 중 " + info.position + "번째 사진 · 겹친 사진 " + info.step + "번째"
        : "";

      els.dupNewName.value = suggestNextTitle(ex.title, usedTitles);
      els.dupNewName.disabled = false;
      els.dupSkipBtn.disabled = false;
      els.dupSaveBtn.disabled = false;
      setDupHint("이 이름으로 저장하거나, 이 사진을 건너뛸 수 있어요.", false);

      els.dupModal.hidden = false;
      syncBodyLock();
      window.setTimeout(function () {
        try {
          els.dupNewName.focus({ preventScroll: true });
          els.dupNewName.select();
        } catch (e) {
          /* ignore */
        }
      }, 60);
    });
  }

  function closeDupModal(defaultAction) {
    if (!dupResolver) {
      if (els.dupModal && !els.dupModal.hidden) {
        els.dupModal.hidden = true;
        syncBodyLock();
      }
      return;
    }
    var resolve = dupResolver;
    dupResolver = null;
    els.dupModal.hidden = true;
    syncBodyLock();
    resolve({ action: defaultAction || "skip" });
  }

  function onDupSkip() {
    closeDupModal("skip");
  }

  function onDupSave() {
    if (!dupResolver) return;
    var value = els.dupNewName.value.replace(/\s+/g, " ").trim();
    if (!value) {
      setDupHint("새 이름을 입력해 주세요.", true);
      els.dupNewName.focus();
      return;
    }
    if (dupUsedKeys[normalize(value)]) {
      setDupHint("이 이름도 이미 사진첩에 있어요. 다른 이름을 써 주세요.", true);
      els.dupNewName.focus();
      els.dupNewName.select();
      return;
    }
    var resolve = dupResolver;
    dupResolver = null;
    els.dupModal.hidden = true;
    syncBodyLock();
    resolve({ action: "save", title: value });
  }

  /* ---------- 업로드 모달 ---------- */

  function hideUploadError() {
    els.uploadError.hidden = true;
    els.uploadError.textContent = "";
  }

  function showUploadError(message) {
    els.uploadError.textContent = message;
    els.uploadError.hidden = false;
  }

  function revokePendingUrls() {
    state.pending.forEach(function (entry) {
      if (entry && entry.url) {
        try {
          URL.revokeObjectURL(entry.url);
        } catch (e) {
          /* ignore */
        }
      }
    });
  }

  function resetUploadForm() {
    revokePendingUrls();
    state.pending = [];
    els.uploadForm.reset();
    els.uploadCategory.value = "일상";
    els.uploadTakenDate.value = todayLocalDate();
    els.uploadTitleInput.value = "";
    els.uploadPlace.value = "";
    els.uploadMemo.value = "";
    els.fileInput.value = "";
    els.fileList.innerHTML = "";
    els.dropzoneText.innerHTML = dropzoneDefaultHtml;
    els.dropzone.classList.remove("is-over", "is-disabled");
    els.uploadStatus.hidden = true;
    setUploadProgress(0, 0, "");
    hideUploadError();
    els.uploadSubmit.disabled = true;
    els.uploadSubmit.textContent = "올리기";
    setUploadBusy(false);
    els.uploadSubmit.disabled = true;
  }

  function openUploadModal() {
    if (!state.user || !sb) return;
    resetUploadForm();
    els.uploadModal.hidden = false;
    syncBodyLock();
    window.setTimeout(function () {
      try {
        els.uploadPanel.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }, 60);
  }

  function closeUploadModal(force) {
    if (state.uploading && !force) return;
    closeDupModal("skip");
    if (els.uploadModal.hidden) {
      if (force) {
        revokePendingUrls();
        state.pending = [];
      }
      return;
    }
    revokePendingUrls();
    state.pending = [];
    els.fileList.innerHTML = "";
    if (force) {
      state.uploading = false;
      setUploadBusy(false);
    }
    els.uploadModal.hidden = true;
    syncBodyLock();
  }

  function fileExt(file) {
    var name = String(file.name || "");
    var m = /\.([A-Za-z0-9]+)$/.exec(name);
    if (m) {
      var ext = m[1].toLowerCase();
      if (ext.length <= 5) return ext === "jpeg" ? "jpg" : ext;
    }
    var type = String(file.type || "").toLowerCase();
    var map = {
      "image/jpeg": "jpg",
      "image/png": "png",
      "image/webp": "webp",
      "image/gif": "gif",
      "image/bmp": "bmp",
      "image/heic": "heic",
      "image/heif": "heif",
      "image/avif": "avif",
      "image/svg+xml": "svg"
    };
    return map[type] || "jpg";
  }

  /* ---------- 업로드 전 사진 가볍게 만들기 (긴 변 1600px · JPEG 0.85) ---------- */

  function loadImageForCanvas(file) {
    return new Promise(function (resolve, reject) {
      var url = "";
      try {
        url = URL.createObjectURL(file);
      } catch (e) {
        reject(e);
        return;
      }
      var img = new Image();
      img.onload = function () {
        var w = img.naturalWidth || img.width;
        var h = img.naturalHeight || img.height;
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          /* ignore */
        }
        if (!w || !h) {
          reject(new Error("이미지 크기를 읽지 못했어요"));
          return;
        }
        resolve({ el: img, width: w, height: h });
      };
      img.onerror = function () {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          /* ignore */
        }
        reject(new Error("이미지를 읽지 못했어요"));
      };
      // 최신 브라우저는 <img>로 그릴 때 EXIF 방향(orientation)을 자동으로 반영해요.
      img.src = url;
    });
  }

  function optimizeImageFile(file) {
    var passthrough = {
      blob: file,
      size: typeof file.size === "number" ? file.size : 0,
      ext: fileExt(file),
      contentType: file.type || "application/octet-stream",
      resized: false
    };
    if (!file || typeof file.size !== "number") return Promise.resolve(passthrough);
    // 300KB 이하 작은 사진은 원본 그대로 올려요.
    if (file.size <= UPLOAD_RESIZE_THRESHOLD) return Promise.resolve(passthrough);
    var type = String(file.type || "").toLowerCase();
    var ext = passthrough.ext;
    // 움직이는 GIF·SVG는 canvas로 옮기면 움직임/벽터가 사라져서 원본 유지
    if (type === "image/gif" || ext === "gif" || type === "image/svg+xml" || ext === "svg") {
      return Promise.resolve(passthrough);
    }
    if (typeof document === "undefined") return Promise.resolve(passthrough);

    return loadImageForCanvas(file)
      .then(function (src) {
        var longSide = Math.max(src.width, src.height);
        var scale = longSide > UPLOAD_MAX_SIDE ? UPLOAD_MAX_SIDE / longSide : 1;
        var outW = Math.max(1, Math.round(src.width * scale));
        var outH = Math.max(1, Math.round(src.height * scale));
        var canvas = document.createElement("canvas");
        canvas.width = outW;
        canvas.height = outH;
        var ctx = canvas.getContext("2d");
        if (!ctx) return passthrough;
        // JPEG은 투명을 못 담아 검게 나오므로 흰 바탕을 깔아요.
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, outW, outH);
        ctx.imageSmoothingEnabled = true;
        if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
        ctx.drawImage(src.el, 0, 0, outW, outH);
        return new Promise(function (resolve) {
          try {
            canvas.toBlob(
              function (blob) {
                if (!blob || !blob.size) {
                  resolve(passthrough);
                  return;
                }
                // 줄어들지 않으면 원본을 그대로 올려요.
                if (blob.size >= file.size) {
                  resolve(passthrough);
                  return;
                }
                resolve({
                  blob: blob,
                  size: blob.size,
                  ext: "jpg",
                  contentType: "image/jpeg",
                  resized: true
                });
              },
              "image/jpeg",
              UPLOAD_JPEG_QUALITY
            );
          } catch (e) {
            resolve(passthrough);
          }
        });
      })
      .catch(function () {
        // HEIC 등 브라우저가 못 그리는 사진은 원본 그대로 올려요.
        return passthrough;
      });
  }

  // 한 번만 최적화하고 결과를 기억해 중복 검사·업로드가 같은 파일을 써요.
  function preparePendingFile(entry) {
    if (entry.prepared) return Promise.resolve(entry.prepared);
    if (entry.preparePromise) return entry.preparePromise;
    entry.preparePromise = optimizeImageFile(entry.file).then(function (prep) {
      entry.prepared = prep;
      entry.preparePromise = null;
      return prep;
    });
    return entry.preparePromise;
  }

  function genUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    var b = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(b);
    } else {
      for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    var hex = [];
    for (var j = 0; j < 16; j++) hex.push((b[j] + 0x100).toString(16).slice(1));
    return (
      hex.slice(0, 4).join("") + "-" + hex.slice(4, 6).join("") + "-" + hex.slice(6, 8).join("") +
      "-" + hex.slice(8, 10).join("") + "-" + hex.slice(10, 16).join("")
    );
  }

  function formatFileSize(bytes) {
    if (typeof bytes !== "number" || isNaN(bytes)) return "";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  function autoTitleFor(file, takenDate) {
    var name = String(file.name || "");
    var base = name.replace(/\.[^.]+$/, "").trim();
    if (base) return base;
    return formatFullDate(takenDate) || "제목 없는 사진";
  }

  function isImageFile(file) {
    if (!file) return false;
    if (String(file.type || "").indexOf("image/") === 0) return true;
    return /\.(jpe?g|png|gif|webp|bmp|heic|heif|avif|svg)$/i.test(String(file.name || ""));
  }

  function addFiles(list) {
    if (!list || !list.length) return;
    var files = Array.prototype.slice.call(list);
    var images = files.filter(isImageFile);
    var skipped = files.length - images.length;
    if (skipped > 0) {
      showUploadError("사진이 아닌 파일 " + skipped + "개는 건너뛰었어요.");
    } else {
      hideUploadError();
    }
    if (!images.length) return;

    // 파일의 lastModified 날짜를 촬영일(taken_date) 기본값으로 자동 세팅
    var stamp = images[0].lastModified;
    if (typeof stamp === "number" && stamp > 0) {
      var d = dateStrFromMs(stamp);
      if (d) els.uploadTakenDate.value = d;
    }

    images.forEach(function (file) {
      var url = "";
      try {
        url = URL.createObjectURL(file);
      } catch (e) {
        url = "";
      }
      state.pending.push({ file: file, url: url, status: "" });
    });

    renderFileList();
    els.uploadSubmit.disabled = state.pending.length === 0;
    els.dropzoneText.innerHTML =
      "<strong>" + state.pending.length + "장 선택됨</strong><br /><small>더 추가하려면 눌러서 고르거나 여기로 끌어다 놓으세요</small>";
  }

  function renderFileList() {
    els.fileList.innerHTML = "";
    state.pending.forEach(function (entry, index) {
      var li = document.createElement("li");
      li.className = "filelist__item" + (entry.status ? " is-" + entry.status : "");

      if (entry.url) {
        var thumb = document.createElement("img");
        thumb.className = "filelist__thumb";
        thumb.src = entry.url;
        thumb.alt = "";
        li.appendChild(thumb);
      } else {
        var ph = document.createElement("span");
        ph.className = "filelist__thumb";
        ph.textContent = "🖼️";
        li.appendChild(ph);
      }

      var info = document.createElement("span");
      info.className = "filelist__info";
      var name = document.createElement("span");
      name.className = "filelist__name";
      name.textContent = entry.file.name || "사진";
      var meta = document.createElement("span");
      meta.className = "filelist__meta";
      meta.textContent = formatFileSize(entry.file.size);
      if (entry.prepared && entry.prepared.resized) {
        meta.textContent += " → " + formatFileSize(entry.prepared.size) + " (자동 최적화)";
      }
      info.appendChild(name);
      info.appendChild(meta);
      li.appendChild(info);

      var status = document.createElement("span");
      status.className = "filelist__status";
      if (entry.status === "checking") status.textContent = "🔍";
      else if (entry.status === "duplicate") status.textContent = "🔍";
      else if (entry.status === "uploading") status.textContent = "⏳";
      else if (entry.status === "done") status.textContent = "✅";
      else if (entry.status === "skipped") status.textContent = "⏭️";
      else if (entry.status === "error") status.textContent = "❌";
      li.appendChild(status);

      if (!state.uploading) {
        var remove = document.createElement("button");
        remove.type = "button";
        remove.className = "filelist__remove";
        remove.setAttribute("aria-label", (entry.file.name || "사진") + " 선택 취소");
        remove.textContent = "✕";
        remove.addEventListener("click", function () {
          var removed = state.pending.splice(index, 1)[0];
          if (removed && removed.url) {
            try {
              URL.revokeObjectURL(removed.url);
            } catch (e) {
              /* ignore */
            }
          }
          renderFileList();
          els.uploadSubmit.disabled = state.pending.length === 0;
          if (state.pending.length) {
            els.dropzoneText.innerHTML =
              "<strong>" + state.pending.length + "장 선택됨</strong><br /><small>더 추가하려면 눌러서 고르거나 여기로 끌어다 놓으세요</small>";
          } else {
            els.dropzoneText.innerHTML = dropzoneDefaultHtml;
          }
        });
        li.appendChild(remove);
      }

      els.fileList.appendChild(li);
    });
  }

  function setUploadProgress(doneCount, total, text) {
    var pct = total > 0 ? Math.min(100, Math.round((doneCount / total) * 100)) : 0;
    els.uploadProgressBar.style.width = pct + "%";
    els.uploadProgress.setAttribute("aria-valuenow", String(pct));
    els.uploadStatusText.textContent = text || "";
  }

  function setUploadBusy(busy) {
    state.uploading = busy;
    els.uploadSubmit.disabled = busy || state.pending.length === 0;
    els.uploadSubmit.textContent = busy ? "올리는 중..." : "올리기";
    els.uploadCancel.disabled = busy;
    els.uploadClose.disabled = busy;
    els.uploadCategory.disabled = busy;
    els.uploadTakenDate.disabled = busy;
    els.uploadTitleInput.disabled = busy;
    els.uploadPlace.disabled = busy;
    els.uploadMemo.disabled = busy;
    els.fileInput.disabled = busy;
    els.dropzone.classList.toggle("is-disabled", busy);
  }

  function normalizeUploadError(err) {
    var msg = (err && (err.message || err.msg)) || "";
    var lower = String(msg).toLowerCase();
    if (lower.indexOf("row-level security") !== -1 || lower.indexOf("unauthorized") !== -1 || lower.indexOf("permission") !== -1) {
      return "저장 권한이 없어요. 로그인 상태를 확인해 주세요.";
    }
    if (lower.indexOf("failed to fetch") !== -1 || lower.indexOf("network") !== -1) {
      return "인터넷 연결이 불안정해요.";
    }
    if (lower.indexOf("payload") !== -1 || lower.indexOf("too large") !== -1 || lower.indexOf("exceeded") !== -1) {
      return "사진 용량이 너무 커요.";
    }
    return msg || "업로드하지 못했어요.";
  }

  function uploadOne(entry, meta, titleOverride, prep) {
    var file = entry.file;
    var ready =
      prep ||
      entry.prepared || {
        blob: file,
        size: typeof file.size === "number" ? file.size : null,
        ext: fileExt(file),
        contentType: file.type || "application/octet-stream",
        resized: false
      };
    var path = meta.userId + "/" + genUuid() + "." + ready.ext;
    var title = titleOverride || meta.title || autoTitleFor(file, meta.takenDate);

    return sb.storage
      .from(PHOTOS_BUCKET)
      .upload(path, ready.blob || file, {
        cacheControl: "3600",
        contentType: ready.contentType || "application/octet-stream",
        upsert: false
      })
      .then(function (res) {
        if (res && res.error) throw res.error;
        return sb
          .from("photos")
          .insert({
            title: title,
            category: meta.category,
            taken_date: meta.takenDate || null,
            place: meta.place || null,
            memo: meta.memo || null,
            storage_path: path,
            file_size: typeof ready.size === "number" ? ready.size : null
          })
          .then(function (ins) {
            if (ins && ins.error) {
              // DB 저장 실패 시 올라간 파일을 되돌려요.
              return sb.storage
                .from(PHOTOS_BUCKET)
                .remove([path])
                .then(
                  function () {
                    throw ins.error;
                  },
                  function () {
                    throw ins.error;
                  }
                );
            }
            return ins;
          });
      });
  }

  function handleUploadSubmit(e) {
    e.preventDefault();
    if (state.uploading || !sb) return;
    if (!state.user) {
      showUploadError("로그인이 풀렸어요. 다시 로그인해 주세요.");
      return;
    }
    if (!state.pending.length) {
      showUploadError("올릴 사진을 먼저 선택해 주세요.");
      return;
    }

    var meta = {
      userId: state.user.id,
      category: els.uploadCategory.value || "일상",
      takenDate: els.uploadTakenDate.value || "",
      title: els.uploadTitleInput.value.trim(),
      place: els.uploadPlace.value.trim(),
      memo: els.uploadMemo.value.trim()
    };

    hideUploadError();
    els.uploadStatus.hidden = false;
    state.uploading = true;
    setUploadBusy(true);
    renderFileList();

    var queue = state.pending.slice();
    var total = queue.length;
    var finished = 0;
    var done = 0;
    var failed = 0;
    var skipped = 0;
    var dupAsked = 0;
    var errors = [];
    var uploadedInBatch = []; // 이번에 올린 사진 { title, src, date, category, size, hash, fileName, isNew }
    var index = 0;

    setUploadProgress(0, total, "사진을 올리는 중... (0 / " + total + ")");

    function finishEntry() {
      finished++;
      renderFileList();
      setUploadProgress(finished, total, "사진을 올리는 중... (" + finished + " / " + total + ")");
    }

    function uploadCurrent(entry, title) {
      var finalTitle = title || meta.title || autoTitleFor(entry.file, meta.takenDate);
      entry.status = "uploading";
      renderFileList();
      setUploadProgress(finished, total, "사진을 올리는 중... (" + Math.min(finished + 1, total) + " / " + total + ")");
      return preparePendingFile(entry)
        .then(function (prep) {
          return uploadOne(entry, meta, finalTitle, prep);
        })
        .then(function () {
          var prep = entry.prepared || {};
          var savedSize =
            typeof prep.size === "number"
              ? prep.size
              : typeof entry.file.size === "number"
                ? entry.file.size
                : null;
          entry.status = "done";
          done++;
          uploadedInBatch.push({
            title: finalTitle,
            src: entry.url || "",
            date: meta.takenDate,
            category: meta.category,
            size: savedSize,
            hash: entry.hash || null,
            fileName: entry.file.name || "",
            isNew: true
          });
        })
        .catch(function (err) {
          console.error("업로드 실패", entry.file && entry.file.name, err);
          entry.status = "error";
          failed++;
          errors.push((entry.file && entry.file.name ? entry.file.name : "사진") + ": " + normalizeUploadError(err));
        });
    }

    function step() {
      if (!state.user) return;
      if (index >= queue.length) return finish();

      var entry = queue[index];
      var proposedTitle = meta.title || autoTitleFor(entry.file, meta.takenDate);
      entry.status = "checking";
      renderFileList();
      setUploadProgress(finished, total, "겹치는 사진이 있는지 확인하는 중... (" + Math.min(finished + 1, total) + " / " + total + ")");

      findDuplicate(entry, proposedTitle, uploadedInBatch, meta)
        .catch(function (err) {
          // 확인에 실패하면 그대로 업로드해요.
          console.error("중복 확인 중 오류", err);
          return null;
        })
        .then(function (dup) {
          if (!state.user) return;
          if (!dup) {
            return uploadCurrent(entry, proposedTitle).then(function () {
              finishEntry();
              index++;
              step();
            });
          }

          dupAsked++;
          var usedTitles = state.photos
            .map(function (p) {
              return p.title;
            })
            .concat(
              uploadedInBatch.map(function (u) {
                return u.title;
              })
            );
          entry.status = "duplicate";
          renderFileList();
          setUploadProgress(finished, total, "겹치는 사진을 확인해 주세요... (" + Math.min(finished + 1, total) + " / " + total + ")");

          return openDupModal(
            entry,
            dup,
            meta,
            { step: dupAsked, position: Math.min(finished + 1, total), total: total },
            usedTitles
          ).then(function (choice) {
            if (!state.user) return;
            if (!choice || choice.action !== "save") {
              entry.status = "skipped";
              skipped++;
              finishEntry();
              index++;
              step();
              return;
            }
            return uploadCurrent(entry, choice.title).then(function () {
              finishEntry();
              index++;
              step();
            });
          });
        });
    }

    function finish() {
      if (!state.user) return;
      if (failed === 0) {
        var statusMsg = "완료! " + done + "장을 사진첩에 담았어요 ✨";
        if (skipped > 0) statusMsg += " (" + skipped + "장 건너뜀)";
        setUploadProgress(total, total, statusMsg);

        var toastMsg;
        if (done > 0 && skipped > 0) toastMsg = "✨ " + done + "장을 담았어요 · " + skipped + "장은 건너뛰었어요";
        else if (done > 0) toastMsg = "✨ " + done + "장을 사진첩에 담았어요!";
        else toastMsg = "건너뛴 " + skipped + "장은 올리지 않았어요";

        window.setTimeout(function () {
          closeUploadModal(true);
          showToast(toastMsg);
          if (done > 0) loadPhotos();
        }, 450);
        return;
      }

      setUploadBusy(false);

      // 성공한 사진과 건너뛴 사진은 정리하고, 실패한 사진만 남겨 다시 시도할 수 있게 해요.
      var failedEntries = state.pending.filter(function (entry) {
        return entry.status === "error";
      });
      state.pending.forEach(function (entry) {
        if ((entry.status === "done" || entry.status === "skipped") && entry.url) {
          try {
            URL.revokeObjectURL(entry.url);
          } catch (e) {
            /* ignore */
          }
        }
      });
      state.pending = failedEntries.map(function (entry) {
        entry.status = "";
        return entry;
      });
      renderFileList();
      els.uploadSubmit.disabled = state.pending.length === 0;

      var summary = done + "장 완료";
      if (skipped > 0) summary += " · " + skipped + "장 건너뜀";
      summary += " · " + failed + "장 실패";
      setUploadProgress(done + skipped + failed, total, summary);
      showUploadError(
        "일부 사진을 올리지 못했어요 (" + done + "장 성공 / " + failed + "장 실패). " + errors.slice(0, 3).join(" · ")
      );
      if (done > 0) {
        showToast("✨ " + done + "장을 사진첩에 담았어요!");
        loadPhotos();
      }
    }

    step();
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
    if (!state.user) return;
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

    var idx = -1;
    for (var i = 0; i < state.visible.length; i++) {
      if (state.visible[i].id === id) {
        idx = i;
        break;
      }
    }
    if (idx === -1) {
      state.category = ALL_LABEL;
      state.query = "";
      els.searchInput.value = "";
      updateTabSelection();
      refreshView();
      for (var j = 0; j < state.visible.length; j++) {
        if (state.visible[j].id === id) {
          idx = j;
          break;
        }
      }
    }
    if (idx !== -1) {
      var target = state.visible[idx];
      ensureSigned([target]).then(function () {
        for (var k = 0; k < state.visible.length; k++) {
          if (state.visible[k] === target) {
            openLightbox(k, null);
            return;
          }
        }
      });
    }
  }

  /* ---------- 이벤트 연결 ---------- */

  function bindEvents() {
    var searchTimer = null;
    els.searchInput.addEventListener("input", function () {
      var value = els.searchInput.value;
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(function () {
        state.query = value;
        refreshView();
      }, 120);
    });

    els.sortSelect.addEventListener("change", function () {
      state.sort = els.sortSelect.value;
      refreshView();
    });

    els.viewToggle.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-cols]") : null;
      if (!btn) return;
      setGridCols(Number(btn.dataset.cols));
    });

    els.resetFilterBtn.addEventListener("click", function () {
      state.category = ALL_LABEL;
      state.query = "";
      els.searchInput.value = "";
      els.sortSelect.value = "newest";
      state.sort = "newest";
      updateTabSelection();
      refreshView();
    });

    els.retryLoadBtn.addEventListener("click", function () {
      loadPhotos();
    });

    // 로그인 / 로그아웃
    els.loginForm.addEventListener("submit", handleLoginSubmit);
    els.logoutBtn.addEventListener("click", handleLogout);

    // 업로드 모달
    els.uploadOpenBtn.addEventListener("click", openUploadModal);
    els.noPhotosUploadBtn.addEventListener("click", openUploadModal);
    els.uploadClose.addEventListener("click", function () {
      closeUploadModal(false);
    });
    els.uploadCancel.addEventListener("click", function () {
      closeUploadModal(false);
    });
    els.uploadModal.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.dataset && t.dataset.closeUpload === "true") {
        closeUploadModal(false);
      }
    });
    els.uploadForm.addEventListener("submit", handleUploadSubmit);
    els.dupSkipBtn.addEventListener("click", onDupSkip);
    els.dupSaveBtn.addEventListener("click", onDupSave);
    els.dupNewName.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        onDupSave();
      }
    });

    els.fileInput.addEventListener("change", function () {
      addFiles(els.fileInput.files);
      els.fileInput.value = "";
    });

    // 드래그 앤 드롭
    ["dragenter", "dragover"].forEach(function (ev) {
      els.dropzone.addEventListener(ev, function (e) {
        if (state.uploading) return;
        e.preventDefault();
        els.dropzone.classList.add("is-over");
      });
    });
    ["dragleave", "dragend"].forEach(function (ev) {
      els.dropzone.addEventListener(ev, function (e) {
        e.preventDefault();
        els.dropzone.classList.remove("is-over");
      });
    });
    els.dropzone.addEventListener("drop", function (e) {
      e.preventDefault();
      els.dropzone.classList.remove("is-over");
      if (state.uploading) return;
      var files = e.dataTransfer && e.dataTransfer.files ? e.dataTransfer.files : null;
      addFiles(files);
    });

    // 라이트박스
    els.lbClose.addEventListener("click", function () {
      closeLightbox();
    });
    els.lbPrev.addEventListener("click", function () {
      stepLightbox(-1);
    });
    els.lbNext.addEventListener("click", function () {
      stepLightbox(1);
    });
    els.lbDelete.addEventListener("click", requestDelete);
    els.lbDeleteCancel.addEventListener("click", cancelDelete);
    els.lbDeleteConfirmBtn.addEventListener("click", confirmDelete);

    els.lightbox.addEventListener("click", function (e) {
      var target = e.target;
      if (target && target.dataset && target.dataset.close === "true") {
        closeLightbox();
      }
    });

    document.addEventListener("keydown", function (e) {
      // 중복 확인 모달이 열려 있으면 버튼으로만 정해요 (실수로 닫히지 않게 ESC 무시)
      if (!els.dupModal.hidden) {
        if (e.key === "Escape") e.preventDefault();
        return;
      }

      // 업로드 모달이 열려 있으면 ESC 로 닫기
      if (!els.uploadModal.hidden) {
        if (e.key === "Escape" && !state.uploading) {
          e.preventDefault();
          closeUploadModal(false);
        }
        return;
      }

      if (els.lightbox.hidden) {
        if (!state.user) return;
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
        if (!els.lbDeleteConfirm.hidden) {
          cancelDelete();
        } else {
          closeLightbox();
        }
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

  function cacheEls() {
    els = {
      bootScreen: $("bootScreen"),
      lockScreen: $("lockScreen"),
      appRoot: $("appRoot"),
      loginForm: $("loginForm"),
      loginEmail: $("loginEmail"),
      loginPassword: $("loginPassword"),
      loginError: $("loginError"),
      loginSubmit: $("loginSubmit"),
      albumTitle: $("albumTitle"),
      albumSubtitle: $("albumSubtitle"),
      uploadOpenBtn: $("uploadOpenBtn"),
      logoutBtn: $("logoutBtn"),
      userEmail: $("userEmail"),
      toolbar: $("toolbar"),
      categoryTabs: $("categoryTabs"),
      searchInput: $("searchInput"),
      sortSelect: $("sortSelect"),
      viewToggle: $("gridToggle"),
      resultCount: $("resultCount"),
      galleryLoading: $("galleryLoading"),
      gallery: $("gallery"),
      noPhotosState: $("noPhotosState"),
      noPhotosUploadBtn: $("noPhotosUploadBtn"),
      emptyState: $("emptyState"),
      resetFilterBtn: $("resetFilterBtn"),
      errorState: $("errorState"),
      retryLoadBtn: $("retryLoadBtn"),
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
      lbTags: $("lbTags"),
      lbDeleteRow: $("lbDeleteRow"),
      lbDelete: $("lbDelete"),
      lbDeleteConfirm: $("lbDeleteConfirm"),
      lbDeleteConfirmText: $("lbDeleteConfirmText"),
      lbDeleteCancel: $("lbDeleteCancel"),
      lbDeleteConfirmBtn: $("lbDeleteConfirmBtn"),
      uploadModal: $("uploadModal"),
      uploadPanel: $("uploadPanel"),
      uploadClose: $("uploadClose"),
      uploadForm: $("uploadForm"),
      uploadCancel: $("uploadCancel"),
      uploadSubmit: $("uploadSubmit"),
      dropzone: $("dropzone"),
      dropzoneText: $("dropzoneText"),
      fileInput: $("fileInput"),
      fileList: $("fileList"),
      uploadCategory: $("uploadCategory"),
      uploadTakenDate: $("uploadTakenDate"),
      uploadTitleInput: $("uploadTitleInput"),
      uploadPlace: $("uploadPlace"),
      uploadMemo: $("uploadMemo"),
      uploadStatus: $("uploadStatus"),
      uploadProgress: $("uploadProgress"),
      uploadProgressBar: $("uploadProgressBar"),
      uploadStatusText: $("uploadStatusText"),
      uploadError: $("uploadError"),
      dupModal: $("dupModal"),
      dupPanel: $("dupPanel"),
      dupStep: $("dupStep"),
      dupLead: $("dupLead"),
      dupOldImg: $("dupOldImg"),
      dupOldTitle: $("dupOldTitle"),
      dupOldMeta: $("dupOldMeta"),
      dupNewImg: $("dupNewImg"),
      dupNewTitle: $("dupNewTitle"),
      dupNewMeta: $("dupNewMeta"),
      dupReason: $("dupReason"),
      dupNewName: $("dupNewName"),
      dupHint: $("dupHint"),
      dupSkipBtn: $("dupSkipBtn"),
      dupSaveBtn: $("dupSaveBtn"),
      toast: $("toast")
    };
  }

  function init() {
    cacheEls();
    dropzoneDefaultHtml = els.dropzoneText.innerHTML;
    els.loginEmail.value = DEFAULT_EMAIL;
    els.uploadTakenDate.value = todayLocalDate();
    state.gridCols = readGridCols();
    applyGridCols();
    bindEvents();

    try {
      getClient();
    } catch (err) {
      showScreen("lock");
      showLoginError("사진첩을 준비하지 못했어요. 인터넷 연결을 확인하고 새로고침해 주세요.");
      return;
    }

    // 다른 탭에서 로그인/로그아웃해도 맞춰요 (콜백 안에서 바로 await 하지 않도록 살짝 미룸)
    sb.auth.onAuthStateChange(function (_event, session) {
      window.setTimeout(function () {
        handleSession(session);
      }, 0);
    });

    sb.auth
      .getSession()
      .then(function (res) {
        var session = res && res.data ? res.data.session : null;
        handleSession(session);
      })
      .catch(function (err) {
        console.error(err);
        showScreen("lock");
        showLoginError("사진첩을 열지 못했어요. 잠시 후 새로고침해 주세요.");
      });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
