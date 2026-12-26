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
  var SIGNED_URL_REFRESH_MARGIN = 300; // 만료 5분 전부터는 새로 발급해요
  var PHOTO_BATCH_SIZE = 30; // 추가로 서명 URL을 받아 화면에 붙이는 사진 수
  var PHOTO_FIRST_BATCH_SIZE = 15; // 첫 화면은 조금 더 적게 먼저 띄워 빠르게 보여줘요
  var PHOTO_SELECT_COLUMNS = "id,title,category,taken_date,place,memo,storage_path,thumb_path,lat,lng,people,file_size,created_at";
  var UPLOAD_MAX_SIDE = 1600; // 업로드 시 긴 변 최대 픽셀
  var UPLOAD_JPEG_QUALITY = 0.85;
  var UPLOAD_RESIZE_THRESHOLD = 300 * 1024; // 300KB 이하는 원본 그대로 올려요
  var THUMB_MAX_SIDE = 400; // 목록용 경량 썸네일 긴 변 최대 픽셀
  var THUMB_JPEG_QUALITY = 0.78;
  var EXIF_READ_BYTES = 512 * 1024; // 사진 앞부분에서만 EXIF를 읽어요
  var LEAFLET_CSS_URL = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css";
  var LEAFLET_JS_URL = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js";
  var OSM_TILES_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  var NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
  var NOMINATIM_REVERSE_URL = "https://nominatim.openstreetmap.org/reverse";
  var NOMINATIM_MIN_INTERVAL = 1100; // Nominatim 예절: 1초에 1번 이하로 요청
  var PEOPLE_MAX = 20; // 인물 태그 한 이름 최대 길이
  var DEFAULT_EMAIL = "baekk1204@gmail.com";
  var ALL_LABEL = "전체";
  var UPLOAD_CATEGORIES = ["일상", "여행", "기록"];
  var GRID_COLS_KEY = "jiyeon-photo-grid-cols";
  var GRID_COLS_STEPS = [3, 5];
  var DEFAULT_GRID_COLS = 3;
  var FREE_STORAGE_BYTES = 1024 * 1024 * 1024; // Supabase 무료 저장소 1GB
  var SLIDESHOW_DEFAULT_SPEED = 5000; // 기본 5초 간격
  var ON_THIS_DAY_WINDOW_DAYS = 7; // 오늘 기준 ±7일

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
    year: "",
    month: "",
    person: "",
    region: "", // 지역/장소 필터 (placeRegionOf 결과)
    viewMode: "grid", // "grid" | "map"
    selectMode: false,
    selected: {}, // photo.id -> true
    mapFocusId: "",
    shown: 0, // state.visible 앞쪽부터 서명 URL을 받아 화면에 붙인 장 수
    loadingMore: false,
    loadMoreError: "",
    pageSeq: 0, // 필터/정렬이 바뀌면 증가 — 늦게 도착한 이전 배치 무시
    lightboxIndex: -1,
    lastFocus: null,
    pending: [], // { file, url, status, exif, exifDone, takenDate }
    uploading: false,
    deleting: false,
    onThisDay: false, // 이맘때(작년 이전 ±7일) 사진만 보기 필터
    otdIds: {}, // 이맘때 사진 id 집합
    otdCount: 0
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
  var signedUrlCache = {}; // path -> { url, exp } 서명 URL 메모리 캐시
  var leafletPromise = null; // Leaflet 지연 로딩 Promise
  var mapObj = null; // Leaflet 지도 객체
  var mapLayerGroup = null; // 마커 레이어
  var mapMarkerByKey = {}; // 좌표 키 -> 마커
  var editCtx = null; // 사진 정보 수정 모달 상태
  var editSaving = false;
  var confirmCtx = null; // 삭제 확인 모달 상태
  var confirmBusy = false;
  var optimizeState = { running: false, stop: false, done: 0, failed: 0, total: 0, finished: false };
  var dupSel = {}; // photo.id -> true (중복 정리 모달에서 체크한 사진)
  var dupGroups = []; // 중복 의심 그룹 목록
  var dupUsage = null; // { total, originals, thumbs, count, source } | null
  var dupUsageSeq = 0; // 늦게 도착한 용량 조회 무시용
  var odList = []; // 이맘때 사진 목록
  var reverseGeocodeCache = {}; // "lat3,lng3" -> 지역명 (실패는 "")
  var lastReverseAt = 0; // Nominatim 역지오코딩 마지막 요청 시각
  var slideshowState = {
    list: [],
    index: 0,
    playing: true,
    speed: SLIDESHOW_DEFAULT_SPEED,
    timer: null,
    layer: "a",
    token: 0,
    label: "",
    lastFocus: null
  };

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
    var locked =
      !els.lightbox.hidden ||
      !els.uploadModal.hidden ||
      !els.dupModal.hidden ||
      (els.editModal && !els.editModal.hidden) ||
      (els.confirmModal && !els.confirmModal.hidden) ||
      (els.optimizeModal && !els.optimizeModal.hidden) ||
      (els.dupCleanModal && !els.dupCleanModal.hidden) ||
      (els.onThisDayModal && !els.onThisDayModal.hidden) ||
      (els.slideshow && !els.slideshow.hidden);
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
    state.year = "";
    state.month = "";
    state.person = "";
    state.region = "";
    state.onThisDay = false;
    state.otdIds = {};
    state.otdCount = 0;
    state.mapFocusId = "";
    state.shown = 0;
    state.loadingMore = false;
    state.loadMoreError = "";
    state.pageSeq++;
    signedUrlCache = {};
    stopOptimize();
    optimizeState = { running: false, stop: false, done: 0, failed: 0, total: 0, finished: false };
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
    // 필터·보기 모드 초기화
    els.yearSelect.innerHTML = "";
    els.monthSelect.innerHTML = "";
    els.peopleFilter.innerHTML = "";
    els.peopleGroup.hidden = true;
    state.viewMode = "grid";
    els.mapView.hidden = true;
    els.mapNote.hidden = true;
    els.mapModeBtn.setAttribute("aria-pressed", "false");
    els.mapModeBtn.textContent = "🗺️ 지도 보기";
    els.selectModeBtn.hidden = false;
    setSelectMode(false);
    els.optimizeOpenBtn.textContent = "⚡ 기존 사진 가볍게";
    closeLightbox(true);
    closeUploadModal(true);
    closeDupModal("skip");
    closeEditModal(true);
    closeConfirmModal(true);
    closeOptimizeModal();
    closeSlideshow(true);
    closeDupCleanModal(true);
    closeOnThisDayModal(true);
    dupSel = {};
    dupGroups = [];
    dupUsage = null;
    odList = [];
    els.odBanner.hidden = true;
    els.odBtn.textContent = "📅 이맘때";
    els.toast.hidden = true;
  }

  /* ---------- 사진 목록 불러오기 ---------- */

  // 서명 URL 메모리 캐시 (만료 5분 전부터는 다시 발급)
  function cachedSignedUrl(path) {
    var c = signedUrlCache[path];
    if (c && c.url && c.exp > Date.now() + SIGNED_URL_REFRESH_MARGIN * 1000) return c.url;
    return "";
  }

  function invalidateSignedUrl(path) {
    if (path) delete signedUrlCache[path];
  }

  function signPaths(paths) {
    var map = {};
    var missing = [];
    var seen = {};
    (paths || []).forEach(function (p) {
      if (!p || seen[p]) return;
      seen[p] = true;
      var cached = cachedSignedUrl(p);
      if (cached) map[p] = cached;
      else missing.push(p);
    });
    if (!missing.length) return Promise.resolve(map);

    var chunks = [];
    for (var i = 0; i < missing.length; i += 100) {
      chunks.push(missing.slice(i, i + 100));
    }
    return chunks.reduce(function (chain, chunk) {
      return chain.then(function () {
        return sb.storage
          .from(PHOTOS_BUCKET)
          .createSignedUrls(chunk, SIGNED_URL_TTL)
          .then(function (res) {
            if (res && res.error) throw res.error;
            var exp = Date.now() + SIGNED_URL_TTL * 1000;
            (res && res.data ? res.data : []).forEach(function (item) {
              if (item && item.path && item.signedUrl) {
                map[item.path] = item.signedUrl;
                signedUrlCache[item.path] = { url: item.signedUrl, exp: exp };
              }
            });
          });
      });
    }, Promise.resolve()).then(function () {
      return map;
    });
  }

  // 목록용 서명 URL (썸네일이 있으면 썸네일, 없으면 원본) — 이미 있으면 건너뜀
  function ensureThumbUrls(list) {
    var need = [];
    var paths = [];
    (list || []).forEach(function (p) {
      if (!p) return;
      var path = p.thumbPath || p.storagePath;
      if (!path) return;
      if (p.thumbUrl && cachedSignedUrl(path)) return;
      need.push(p);
      paths.push(path);
    });
    if (!need.length) return Promise.resolve();
    return signPaths(paths).then(function (urlMap) {
      need.forEach(function (p) {
        var path = p.thumbPath || p.storagePath;
        if (urlMap[path]) p.thumbUrl = urlMap[path];
      });
    });
  }

  // 라이트박스·수정·중복 비교할 때만 원본 서명 URL을 붙여요
  function ensureFullUrls(list) {
    var need = [];
    var paths = [];
    (list || []).forEach(function (p) {
      if (!p || !p.storagePath) return;
      if (p.fullUrl && cachedSignedUrl(p.storagePath)) return;
      need.push(p);
      paths.push(p.storagePath);
    });
    if (!need.length) return Promise.resolve();
    return signPaths(paths).then(function (urlMap) {
      need.forEach(function (p) {
        if (urlMap[p.storagePath]) p.fullUrl = urlMap[p.storagePath];
      });
    });
  }

  function ensureFullUrl(photo) {
    return ensureFullUrls([photo]).then(function () {
      return photo ? photo.fullUrl || "" : "";
    });
  }

  function refreshPhotoSearch(photo) {
    photo._search = normalize([
      photo.title,
      photo.category,
      photo.place,
      photo.memo,
      photo.date,
      photo.date.replace(/-/g, "."),
      photo.date.replace(/-/g, " "),
      (photo.people || []).join(" ")
    ].join(" "));
  }

  function mapRow(row, urlMap) {
    var category = String(row.category || "").trim() || "일상";
    var date = row.taken_date ? String(row.taken_date) : "";
    var title = String(row.title || "").trim() || formatFullDate(date) || "제목 없는 사진";
    var people = Array.isArray(row.people)
      ? row.people
          .map(function (n) {
            return String(n || "").trim();
          })
          .filter(Boolean)
      : [];
    var lat = typeof row.lat === "number" && isFinite(row.lat) ? row.lat : null;
    var lng = typeof row.lng === "number" && isFinite(row.lng) ? row.lng : null;
    if (lat === null || lng === null) {
      lat = null;
      lng = null;
    }
    var photo = {
      id: String(row.id),
      storagePath: row.storage_path || "",
      thumbPath: row.thumb_path || "",
      thumbUrl: "",
      fullUrl: "",
      title: title,
      date: date,
      category: category,
      place: String(row.place || ""),
      memo: String(row.memo || ""),
      people: people,
      lat: lat,
      lng: lng,
      tags: [],
      sample: false,
      fileSize: row.file_size,
      createdAt: row.created_at || ""
    };
    refreshPhotoSearch(photo);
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
        // 서명 URL이 필요 없는 메타데이터만 먼저 받아두고, 첫 배치만 바로 서명해 화면을 띄워요.
        state.photos = rows.map(function (row) {
          return mapRow(row, {});
        });
        // 없어진 사진은 선택에서 빼요
        var idSet = {};
        state.photos.forEach(function (p) {
          idSet[p.id] = true;
        });
        Object.keys(state.selected).forEach(function (id) {
          if (!idSet[id]) delete state.selected[id];
        });
        els.galleryLoading.hidden = true;
        renderTabs();
        renderFilterControls();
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

  /* ---------- 연도·월·인물 필터 ---------- */

  function getYears() {
    var counts = {};
    state.photos.forEach(function (p) {
      var m = /^(\d{4})-/.exec(p.date || "");
      if (m) counts[m[1]] = (counts[m[1]] || 0) + 1;
    });
    return Object.keys(counts)
      .sort(function (a, b) {
        return Number(b) - Number(a);
      })
      .map(function (y) {
        return { value: y, count: counts[y] };
      });
  }

  function getMonths(year) {
    var counts = {};
    state.photos.forEach(function (p) {
      var m = /^(\d{4})-(\d{2})/.exec(p.date || "");
      if (!m) return;
      if (year && m[1] !== year) return;
      counts[m[2]] = (counts[m[2]] || 0) + 1;
    });
    return Object.keys(counts)
      .sort()
      .map(function (mo) {
        return { value: mo, count: counts[mo] };
      });
  }

  function getPeople() {
    var counts = {};
    state.photos.forEach(function (p) {
      (p.people || []).forEach(function (name) {
        counts[name] = (counts[name] || 0) + 1;
      });
    });
    return Object.keys(counts).sort(function (a, b) {
      if (counts[b] !== counts[a]) return counts[b] - counts[a];
      return a.localeCompare(b, "ko");
    });
  }

  /* ---------- 지역/장소 (시·군·구 단위 묶기 + GPS 역지오코딩) ---------- */

  // 사진의 place에서 지역 묶음 이름을 만들어요.
  // "오산시 내삼미동" → "오산시", "수원시 팔달구 인계동" → "수원시 팔달구", 행정구역이 없는 장소명은 그대로.
  function placeRegionOf(photo) {
    var place = String((photo && photo.place) || "").trim();
    if (!place) return "";
    var tokens = place.split(/[\s,]+/).filter(Boolean);
    var city = "";
    var district = "";
    for (var i = 0; i < tokens.length && i < 5; i++) {
      var t = tokens[i];
      if (!city && !district && /(도)$/.test(t) && !/(시|군|구)$/.test(t)) continue; // 경기도 등 도는 건너뜀
      if (!city && /(시|군)$/.test(t)) {
        city = t;
        continue;
      }
      if (!district && /구$/.test(t)) {
        district = t;
        break;
      }
      if (city) break; // 시·군 다음에 구가 아니면 동·읍·면이므로 여기까지만
      return place; // 행정구역 표기가 아닌 장소명은 장소명 그대로 지역으로
    }
    if (city && district) return city + " " + district;
    if (city) return city;
    if (district) return district;
    return place;
  }

  function getRegions() {
    var counts = {};
    state.photos.forEach(function (p) {
      var region = placeRegionOf(p);
      if (!region) return;
      counts[region] = (counts[region] || 0) + 1;
    });
    return Object.keys(counts)
      .map(function (k) {
        return { value: k, count: counts[k] };
      })
      .sort(function (a, b) {
        if (b.count !== a.count) return b.count - a.count;
        return a.value.localeCompare(b.value, "ko");
      });
  }

  function renderMapRegions() {
    if (!els.mapRegions) return;
    var regions = getRegions();
    els.mapRegions.innerHTML = "";
    if (!regions.length) {
      els.mapRegions.hidden = true;
      return;
    }
    els.mapRegions.hidden = false;
    var all = document.createElement("button");
    all.type = "button";
    all.className = "chipbtn";
    all.dataset.mapRegion = "";
    all.setAttribute("aria-pressed", state.region === "" ? "true" : "false");
    all.textContent = "📍 전체 지역";
    els.mapRegions.appendChild(all);
    regions.forEach(function (r) {
      var b = document.createElement("button");
      b.type = "button";
      b.className = "chipbtn";
      b.dataset.mapRegion = r.value;
      b.setAttribute("aria-pressed", state.region === r.value ? "true" : "false");
      b.textContent = r.value + " (" + r.count + ")";
      els.mapRegions.appendChild(b);
    });
  }

  // Nominatim reverse 결과(address)에서 "시/구/동" 형태의 한국어 지역명을 만들어요.
  function koreanRegionFromReverse(data) {
    if (!data) return "";
    var a = data.address || {};
    function clean(v) {
      return String(v || "").trim();
    }
    var city = clean(a.city) || clean(a.municipality) || clean(a.county) || "";
    var district = "";
    if (clean(a.city) || clean(a.municipality)) {
      district = clean(a.city_district) || clean(a.borough) || clean(a.district) || clean(a.county) || "";
    } else {
      district = clean(a.city_district) || clean(a.borough) || clean(a.district) || "";
    }
    var dong =
      clean(a.suburb) ||
      clean(a.town) ||
      clean(a.village) ||
      clean(a.quarter) ||
      clean(a.neighbourhood) ||
      clean(a.hamlet) ||
      "";
    var parts = [];
    [city, district, dong].forEach(function (p) {
      if (p && parts.indexOf(p) === -1) parts.push(p);
    });
    var out = parts.slice(0, 3).join(" ");
    if (out) return out;
    var fallback = String(data.display_name || "")
      .split(",")
      .map(function (s) {
        return s.trim();
      })
      .filter(Boolean);
    return fallback.slice(0, 3).reverse().join(" ");
  }

  // GPS 좌표 → 한국어 지역명 (같은 좌표는 한 번만, 1초 간격, 실패해도 빈 문자열로 계속)
  function reverseRegionName(lat, lng) {
    if (lat === null || lat === undefined || lng === null || lng === undefined) return Promise.resolve("");
    var nlat = Number(lat);
    var nlng = Number(lng);
    if (!isFinite(nlat) || !isFinite(nlng)) return Promise.resolve("");
    var key = nlat.toFixed(3) + "," + nlng.toFixed(3);
    if (Object.prototype.hasOwnProperty.call(reverseGeocodeCache, key)) {
      return Promise.resolve(reverseGeocodeCache[key] || "");
    }
    var wait = Math.max(0, NOMINATIM_MIN_INTERVAL - (Date.now() - lastReverseAt));
    return new Promise(function (resolve) {
      window.setTimeout(resolve, wait);
    })
      .then(function () {
        lastReverseAt = Date.now();
        var url =
          NOMINATIM_REVERSE_URL +
          "?format=jsonv2&lat=" +
          encodeURIComponent(nlat) +
          "&lon=" +
          encodeURIComponent(nlng) +
          "&accept-language=ko";
        return fetch(url, { headers: { Accept: "application/json" } });
      })
      .then(function (res) {
        if (!res || !res.ok) throw new Error("reverse geocode " + (res ? res.status : "failed"));
        return res.json();
      })
      .then(function (data) {
        var name = koreanRegionFromReverse(data);
        reverseGeocodeCache[key] = name;
        return name;
      })
      .catch(function (err) {
        console.warn("역지오코딩 실패 — 장소 없이 업로드해요", err);
        reverseGeocodeCache[key] = "";
        return "";
      });
  }

  function fillSelect(select, options, placeholder) {
    select.innerHTML = "";
    var first = document.createElement("option");
    first.value = "";
    first.textContent = placeholder;
    select.appendChild(first);
    options.forEach(function (opt) {
      var o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.label;
      select.appendChild(o);
    });
  }

  function renderFilterControls() {
    var years = getYears();
    var yearValues = years.map(function (y) {
      return y.value;
    });
    if (state.year && yearValues.indexOf(state.year) === -1) state.year = "";
    fillSelect(
      els.yearSelect,
      years.map(function (y) {
        return { value: y.value, label: y.value + "년 (" + y.count + "장)" };
      }),
      "전체 연도"
    );
    els.yearSelect.value = state.year;

    var months = getMonths(state.year);
    var monthValues = months.map(function (m) {
      return m.value;
    });
    if (state.month && monthValues.indexOf(state.month) === -1) state.month = "";
    fillSelect(
      els.monthSelect,
      months.map(function (m) {
        return { value: m.value, label: Number(m.value) + "월 (" + m.count + "장)" };
      }),
      "전체 월"
    );
    els.monthSelect.value = state.month;

    var people = getPeople();
    if (state.person && people.indexOf(state.person) === -1) state.person = "";    els.peopleFilter.innerHTML = "";
    els.peopleGroup.hidden = people.length === 0;
    if (people.length) {
      var all = document.createElement("button");
      all.type = "button";
      all.className = "chipbtn";
      all.dataset.person = "";
      all.setAttribute("aria-pressed", state.person === "" ? "true" : "false");
      all.textContent = "전체";
      els.peopleFilter.appendChild(all);
      people.forEach(function (name) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "chipbtn";
        b.dataset.person = name;
        b.setAttribute("aria-pressed", state.person === name ? "true" : "false");
        b.textContent = name;
        els.peopleFilter.appendChild(b);
      });
    }

    // 지역/장소 필터
    var regions = getRegions();
    var regionValues = regions.map(function (r) {
      return r.value;
    });
    if (state.region && regionValues.indexOf(state.region) === -1) state.region = "";
    fillSelect(
      els.regionSelect,
      regions.map(function (r) {
        return { value: r.value, label: r.value + " (" + r.count + "장)" };
      }),
      regions.length ? "전체 지역" : "지역 정보 없음"
    );
    els.regionSelect.value = state.region;
    els.regionSelect.disabled = regions.length === 0;
    els.regionHint.hidden = regions.length !== 0;
  }

  /* ---------- 필터 / 정렬 ---------- */

  function applyFilters() {
    var q = normalize(state.query);
    var terms = q ? q.split(" ").filter(Boolean) : [];

    var list = state.photos.filter(function (p) {
      if (state.category !== ALL_LABEL && p.category !== state.category) return false;
      if (state.year && String(p.date || "").slice(0, 4) !== state.year) return false;
      if (state.month && String(p.date || "").slice(5, 7) !== state.month) return false;
      if (state.person && (p.people || []).indexOf(state.person) === -1) return false;
      if (state.region && placeRegionOf(p) !== state.region) return false;
      if (state.onThisDay && !state.otdIds[p.id]) return false;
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
    var size = state.shown === 0 ? PHOTO_FIRST_BATCH_SIZE : PHOTO_BATCH_SIZE;
    var batch = state.visible.slice(state.shown, state.shown + size);
    if (!batch.length) {
      state.loadingMore = false;
      render();
      return Promise.resolve();
    }
    return ensureThumbUrls(batch)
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
    updateOnThisDayData();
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
      els.mapView.hidden = true;
      els.selBar.hidden = true;
      return;
    }

    els.noPhotosState.hidden = true;
    els.toolbar.hidden = false;
    els.gallery.hidden = false;

    if (visibleCount === 0) {
      els.resultCount.innerHTML = "";
      if (state.viewMode === "map") {
        els.emptyState.hidden = true;
        els.gallery.hidden = true;
        renderMap();
      } else {
        els.emptyState.hidden = false;
        els.gallery.hidden = true;
      }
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

    if (state.viewMode === "map") {
      els.gallery.hidden = true;
      renderMap();
    } else {
      updateSelectionUI();
    }
  }

  function buildCard(photo, index) {
    var card = document.createElement("button");
    card.type = "button";
    card.className = "card" + (state.selectMode && state.selected[photo.id] ? " is-selected" : "");
    card.dataset.photoId = photo.id;
    card.setAttribute(
      "aria-label",
      (state.selectMode ? "선택: " : "") + photo.title + " 사진 크게 보기"
    );
    if (state.selectMode) card.setAttribute("aria-pressed", state.selected[photo.id] ? "true" : "false");

    var thumb = document.createElement("div");
    thumb.className = "card__thumb";

    var img = document.createElement("img");
    img.alt = photo.title + " 사진";
    img.loading = "lazy";
    img.decoding = "async";
    img.width = 800;
    img.height = 600;
    img.addEventListener("error", function () {
      if (photo.thumbUrl && !photo._thumbRetried) {
        // 서명 URL이 만료됐을 수 있어요 — 캐시를 비우고 한 번만 다시 받아요.
        photo._thumbRetried = true;
        invalidateSignedUrl(photo.thumbPath || photo.storagePath);
        photo.thumbUrl = "";
        ensureThumbUrls([photo])
          .then(function () {
            if (photo.thumbUrl) img.src = photo.thumbUrl;
          })
          .catch(function () {});
        return;
      }
      img.alt = "사진을 불러오지 못했어요";
      thumb.classList.add("card__thumb--broken");
    });
    if (photo.thumbUrl) {
      img.src = photo.thumbUrl;
    } else {
      thumb.classList.add("card__thumb--broken");
    }
    thumb.appendChild(img);

    var check = document.createElement("span");
    check.className = "card__check";
    check.setAttribute("aria-hidden", "true");
    thumb.appendChild(check);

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
      if (state.selectMode) {
        toggleSelected(photo.id);
        return;
      }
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
    loadLightboxPhoto(photo, photoIndex);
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

    // 인물 태그 + 지도에서 보기
    els.lbPeople.innerHTML = "";
    (photo.people || []).forEach(function (name) {
      var pchip = document.createElement("span");
      pchip.className = "chip chip--person";
      pchip.textContent = "👤 " + name;
      els.lbPeople.appendChild(pchip);
    });
    if (photo.lat !== null && photo.lng !== null) {
      var mapBtn = document.createElement("button");
      mapBtn.type = "button";
      mapBtn.className = "chip chip--map";
      mapBtn.textContent = "🗺️ 지도에서 보기";
      mapBtn.addEventListener("click", function () {
        focusPhotoOnMap(photo.id);
      });
      els.lbPeople.appendChild(mapBtn);
    }

    els.lbPrev.disabled = state.lightboxIndex <= 0;
    els.lbNext.disabled = state.lightboxIndex >= state.visible.length - 1;

    // 이웃 사진 원본 미리 불러오기 (서명 URL은 한 번에 받아요)
    var neighbors = [];
    [state.lightboxIndex - 1, state.lightboxIndex + 1].forEach(function (i) {
      var p = state.visible[i];
      if (p) neighbors.push(p);
    });
    if (neighbors.length) {
      ensureFullUrls(neighbors)
        .then(function () {
          neighbors.forEach(function (p) {
            if (p.fullUrl) {
              var pre = new Image();
              pre.src = p.fullUrl;
            }
          });
        })
        .catch(function () {});
    }
  }

  // 목록에서 받아 둔 가벼운 썸네일을 먼저 보여주고, 원본이 준비되면 조용히 바꿔요.
  function loadLightboxPhoto(photo, photoIndex) {
    if (photo.thumbUrl) {
      els.lbImg.src = photo.thumbUrl;
    } else {
      els.lbImg.removeAttribute("src");
      ensureThumbUrls([photo])
        .then(function () {
          if (state.lightboxIndex !== photoIndex) return;
          if (photo.thumbUrl) els.lbImg.src = photo.thumbUrl;
        })
        .catch(function () {});
    }
    ensureFullUrl(photo)
      .then(function (fullUrl) {
        if (state.lightboxIndex !== photoIndex || !fullUrl) return;
        if (fullUrl === photo.thumbUrl) {
          els.lbImg.src = fullUrl;
          return;
        }
        var pre = new Image();
        pre.onload = function () {
          if (state.lightboxIndex !== photoIndex) return;
          els.lbImg.src = fullUrl;
        };
        pre.src = fullUrl;
      })
      .catch(function () {});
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

    var paths = [];
    if (photo.storagePath) paths.push(photo.storagePath);
    if (photo.thumbPath) paths.push(photo.thumbPath);
    var chain = Promise.resolve();
    if (paths.length) {
      chain = chain.then(function () {
        return sb.storage
          .from(PHOTOS_BUCKET)
          .remove(paths)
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
        paths.forEach(invalidateSignedUrl);
        delete state.selected[photo.id];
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
    // 같은 크기의 후보만 골라 실제로 비교할 때, 원본 서명 URL이 없으면 그 사진만 서명해 와요.
    var srcPromise = photo.fullUrl ? Promise.resolve(photo.fullUrl) : ensureFullUrl(photo);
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
    var autoKey = normalize(autoTitleFor(file, entry.takenDate || meta.takenDate));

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
      if (ex.thumbUrl || ex.src) {
        els.dupOldImg.src = ex.thumbUrl || ex.src;
      } else if (ex.thumbPath || ex.storagePath) {
        // 아직 화면에 없는 기존 사진은 비교할 때만 서명 URL을 받아 와요.
        els.dupOldImg.removeAttribute("src");
        ensureThumbUrls([ex]).then(function () {
          els.dupOldImg.src = ex.thumbUrl || "";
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
      els.dupNewMeta.textContent = [formatShortDate(entry.takenDate || meta.takenDate) || "날짜 미상", meta.category || ""]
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
    els.uploadTakenDate.value = "";
    els.uploadPeople.value = "";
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

  // 캔버스에 그려 JPEG Blob으로 만들어요 (긴 변 maxSide, 투명은 흰 바탕)
  function drawToJpegBlob(srcEl, sw, sh, maxSide, quality) {
    var longSide = Math.max(sw, sh);
    var scale = longSide > maxSide ? maxSide / longSide : 1;
    var outW = Math.max(1, Math.round(sw * scale));
    var outH = Math.max(1, Math.round(sh * scale));
    var canvas = document.createElement("canvas");
    canvas.width = outW;
    canvas.height = outH;
    var ctx = canvas.getContext("2d");
    if (!ctx) return Promise.resolve(null);
    // JPEG은 투명을 못 담아 검게 나오므로 흰 바탕을 깔아요.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
    ctx.drawImage(srcEl, 0, 0, outW, outH);
    return new Promise(function (resolve) {
      try {
        canvas.toBlob(
          function (blob) {
            resolve(blob && blob.size ? blob : null);
          },
          "image/jpeg",
          quality
        );
      } catch (e) {
        resolve(null);
      }
    });
  }

  // 사진 Blob에서 400px 목록용 썸네일을 만들어요
  function makeThumbBlob(fileOrBlob) {
    if (!fileOrBlob || typeof document === "undefined") return Promise.resolve(null);
    return loadImageForCanvas(fileOrBlob)
      .then(function (src) {
        return drawToJpegBlob(src.el, src.width, src.height, THUMB_MAX_SIDE, THUMB_JPEG_QUALITY);
      })
      .catch(function () {
        return null;
      });
  }

  function optimizeImageFile(file) {
    var passthrough = {
      blob: file,
      size: typeof file.size === "number" ? file.size : 0,
      ext: fileExt(file),
      contentType: file.type || "application/octet-stream",
      resized: false,
      thumbBlob: null,
      thumbSize: 0
    };
    if (!file || typeof file.size !== "number") return Promise.resolve(passthrough);
    var type = String(file.type || "").toLowerCase();
    var ext = passthrough.ext;
    // 움직이는 GIF·SVG는 canvas로 옮기면 움직임/벡터가 사라져서 원본 유지 (썸네일도 만들지 않아요)
    if (type === "image/gif" || ext === "gif" || type === "image/svg+xml" || ext === "svg") {
      return Promise.resolve(passthrough);
    }
    if (typeof document === "undefined") return Promise.resolve(passthrough);

    // 300KB 이하 작은 사진은 원본 그대로 올리고 썸네일만 만들어요.
    if (file.size <= UPLOAD_RESIZE_THRESHOLD) {
      return makeThumbBlob(file).then(function (thumb) {
        if (thumb) {
          passthrough.thumbBlob = thumb;
          passthrough.thumbSize = thumb.size;
        }
        return passthrough;
      });
    }

    return loadImageForCanvas(file)
      .then(function (src) {
        return drawToJpegBlob(src.el, src.width, src.height, THUMB_MAX_SIDE, THUMB_JPEG_QUALITY).then(function (thumb) {
          return drawToJpegBlob(src.el, src.width, src.height, UPLOAD_MAX_SIDE, UPLOAD_JPEG_QUALITY).then(function (mainBlob) {
            var out = {
              blob: file,
              size: file.size,
              ext: ext,
              contentType: file.type || "application/octet-stream",
              resized: false,
              thumbBlob: thumb,
              thumbSize: thumb ? thumb.size : 0
            };
            // 줄어들지 않으면 원본을 그대로 올려요.
            if (mainBlob && mainBlob.size && mainBlob.size < file.size) {
              out.blob = mainBlob;
              out.size = mainBlob.size;
              out.ext = "jpg";
              out.contentType = "image/jpeg";
              out.resized = true;
            }
            return out;
          });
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

  // 사진 한 장의 촬영일: 날짜 직접 고른 값 > EXIF 촬영일 > 파일 날짜 > 오늘
  function entryTakenDate(entry, fallback) {
    var picked = els.uploadTakenDate ? els.uploadTakenDate.value : "";
    if (picked) return picked;
    if (entry && entry.exif && entry.exif.date) return entry.exif.date;
    var stamp = entry && entry.file ? entry.file.lastModified : null;
    if (typeof stamp === "number" && stamp > 0) {
      var d = dateStrFromMs(stamp);
      if (d) return d;
    }
    return fallback !== undefined ? fallback : todayLocalDate();
  }

  // "지연, 엄마" → ["지연", "엄마"]
  function parsePeople(text) {
    var seen = {};
    var out = [];
    String(text || "")
      .split(/[,\uff0c\u3001\n]/)
      .forEach(function (part) {
        var name = String(part || "")
          .replace(/^#+/, "")
          .replace(/\s+/g, " ")
          .trim();
        if (!name) return;
        if (name.length > PEOPLE_MAX) name = name.slice(0, PEOPLE_MAX);
        var key = name.toLowerCase();
        if (seen[key]) return;
        seen[key] = true;
        out.push(name);
      });
    return out;
  }

  function mergePeople(base, names, mode) {
    var list = (base || []).slice();
    if (mode === "replace") return names.slice();
    if (mode === "remove") {
      var drop = {};
      names.forEach(function (n) {
        drop[String(n).toLowerCase()] = true;
      });
      return list.filter(function (n) {
        return !drop[String(n).toLowerCase()];
      });
    }
    names.forEach(function (n) {
      var has = list.some(function (x) {
        return String(x).toLowerCase() === n.toLowerCase();
      });
      if (!has) list.push(n);
    });
    return list;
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

    images.forEach(function (file) {
      var url = "";
      try {
        url = URL.createObjectURL(file);
      } catch (e) {
        url = "";
      }
      var entry = { file: file, url: url, status: "", exif: null, exifDone: false, takenDate: "" };
      state.pending.push(entry);
      // 사진 파일의 EXIF에서 촬영일·GPS 위치를 읽어요 (JPEG)
      readExifFile(file).then(function (exif) {
        entry.exif = exif;
        entry.exifDone = true;
        if (!els.uploadModal.hidden && state.pending.indexOf(entry) !== -1) renderFileList();
      });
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
      var previewDate = entryTakenDate(entry, "");
      if (previewDate) {
        meta.textContent += " · " + formatShortDate(previewDate);
        if (!els.uploadTakenDate.value && entry.exif && entry.exif.date) meta.textContent += " (촬영일)";
      }
      if (entry.exif && entry.exif.lat !== null && entry.exif.lng !== null) {
        meta.textContent += " · 📍";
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
    els.uploadPeople.disabled = busy;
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
        resized: false,
        thumbBlob: null
      };
    var uid = meta.userId;
    var path = uid + "/" + genUuid() + "." + ready.ext;
    var thumbPath = ready.thumbBlob ? uid + "/" + genUuid() + ".thumb.jpg" : null;
    var title = titleOverride || meta.title || autoTitleFor(file, entry.takenDate || meta.takenDate);
    var exif = entry.exif || {};
    var hasGps = exif.lat !== null && exif.lat !== undefined && exif.lng !== null && exif.lng !== undefined;

    var bucket = sb.storage.from(PHOTOS_BUCKET);
    var uploads = [
      bucket.upload(path, ready.blob || file, {
        cacheControl: "3600",
        contentType: ready.contentType || "application/octet-stream",
        upsert: false
      })
    ];
    if (thumbPath) {
      uploads.push(
        bucket.upload(thumbPath, ready.thumbBlob, {
          cacheControl: "3600",
          contentType: "image/jpeg",
          upsert: false
        })
      );
    }

    // 장소를 비워두었고 GPS가 있으면, 무료 역지오코딩으로 "시/구/동" 지역명을 자동으로 채워요.
    // (실패해도 빈 장소로 업로드는 그대로 진행)
    var placePromise = meta.place
      ? Promise.resolve(meta.place)
      : hasGps
        ? reverseRegionName(exif.lat, exif.lng)
        : Promise.resolve("");

    return Promise.all([Promise.all(uploads), placePromise])
      .then(function (all) {
        var results = all[0];
        var resolvedPlace = all[1] || "";
        for (var i = 0; i < results.length; i++) {
          if (results[i] && results[i].error) throw results[i].error;
        }
        return sb.from("photos").insert({
          title: title,
          category: meta.category,
          taken_date: entry.takenDate || meta.takenDate || null,
          place: resolvedPlace || null,
          memo: meta.memo || null,
          storage_path: path,
          thumb_path: thumbPath,
          lat: hasGps ? Math.round(exif.lat * 1e6) / 1e6 : null,
          lng: hasGps ? Math.round(exif.lng * 1e6) / 1e6 : null,
          people: meta.people || [],
          file_size: typeof ready.size === "number" ? ready.size : null
        });
      })
      .then(function (ins) {
        if (ins && ins.error) throw ins.error;
        return ins;
      })
      .catch(function (err) {
        // 저장 실패 시 올라간 파일을 되돌려요.
        var cleanup = [path];
        if (thumbPath) cleanup.push(thumbPath);
        return sb.storage.from(PHOTOS_BUCKET).remove(cleanup).then(
          function () {
            throw err;
          },
          function () {
            throw err;
          }
        );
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
      memo: els.uploadMemo.value.trim(),
      people: parsePeople(els.uploadPeople.value)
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
      var finalTitle = title || meta.title || autoTitleFor(entry.file, entry.takenDate || meta.takenDate);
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
            date: entry.takenDate || meta.takenDate,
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
      entry.takenDate = entryTakenDate(entry);
      var proposedTitle = meta.title || autoTitleFor(entry.file, entry.takenDate);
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

  /* ---------- 일괄 선택 ---------- */

  function selectedCount() {
    return Object.keys(state.selected).length;
  }

  function selectedPhotos() {
    return state.photos.filter(function (p) {
      return !!state.selected[p.id];
    });
  }

  function setSelectMode(on) {
    on = !!on;
    if (on && state.viewMode === "map") setViewMode("grid");
    state.selectMode = on;
    if (!on) state.selected = {};
    document.body.classList.toggle("is-selecting", on);
    els.selectModeBtn.setAttribute("aria-pressed", on ? "true" : "false");
    els.selectModeBtn.textContent = on ? "✕ 선택 끝내기" : "☑️ 선택";
    updateSelectionUI();
  }

  function toggleSelected(id) {
    if (!id) return;
    if (state.selected[id]) delete state.selected[id];
    else state.selected[id] = true;
    updateSelectionUI();
  }

  function clearSelection() {
    state.selected = {};
    updateSelectionUI();
  }

  function selectAllVisible() {
    state.visible.forEach(function (p) {
      state.selected[p.id] = true;
    });
    updateSelectionUI();
  }

  function updateSelectionUI() {
    if (!els.selBar) return;
    var n = selectedCount();
    els.selBar.hidden = !state.selectMode;
    els.selCount.textContent = n + "장 선택됨";
    els.selEditBtn.disabled = n === 0;
    els.selDeleteBtn.disabled = n === 0;
    els.selAllBtn.disabled = state.visible.length === 0;
    els.selClearBtn.disabled = n === 0;
    if (els.gallery) {
      var cards = els.gallery.querySelectorAll(".card");
      for (var i = 0; i < cards.length; i++) {
        var card = cards[i];
        var on = !!state.selected[card.dataset.photoId];
        card.classList.toggle("is-selected", on);
        if (state.selectMode) card.setAttribute("aria-pressed", on ? "true" : "false");
        else card.removeAttribute("aria-pressed");
      }
    }
  }

  function openBulkEditFromSelection() {
    var photos = selectedPhotos();
    if (!photos.length) return;
    openEditModal(photos);
  }

  /* ---------- 보기 모드 (앨범 ↔ 지도) ---------- */

  function setViewMode(mode) {
    if (mode !== "map" && mode !== "grid") return;
    if (state.viewMode === mode) return;
    if (mode === "map" && state.selectMode) setSelectMode(false);
    state.viewMode = mode;
    var isMap = mode === "map";
    els.mapModeBtn.setAttribute("aria-pressed", isMap ? "true" : "false");
    els.mapModeBtn.textContent = isMap ? "🖼️ 앨범 보기" : "🗺️ 지도 보기";
    els.selectModeBtn.hidden = isMap;
    els.mapView.hidden = !isMap;
    if (isMap) {
      if (els.gallery) els.gallery.hidden = true;
      els.emptyState.hidden = true;
      renderMap();
    } else {
      state.mapFocusId = "";
      els.mapNote.hidden = true;
      render();
    }
  }

  function loadLeaflet() {
    if (window.L && typeof window.L.map === "function") return Promise.resolve(window.L);
    if (leafletPromise) return leafletPromise;
    leafletPromise = new Promise(function (resolve, reject) {
      if (!document.querySelector("link[data-leaflet]")) {
        var css = document.createElement("link");
        css.rel = "stylesheet";
        css.href = LEAFLET_CSS_URL;
        css.setAttribute("data-leaflet", "true");
        document.head.appendChild(css);
      }
      if (window.L && typeof window.L.map === "function") {
        resolve(window.L);
        return;
      }
      var s = document.createElement("script");
      s.src = LEAFLET_JS_URL;
      s.async = true;
      s.setAttribute("data-leaflet", "true");
      s.onload = function () {
        if (window.L) resolve(window.L);
        else {
          leafletPromise = null;
          reject(new Error("지도를 불러오지 못했어요"));
        }
      };
      s.onerror = function () {
        leafletPromise = null;
        reject(new Error("지도를 불러오지 못했어요"));
      };
      document.head.appendChild(s);
    });
    return leafletPromise;
  }

  function setMapNote(text) {
    if (!els.mapNote) return;
    els.mapNote.textContent = text || "";
    els.mapNote.hidden = !text;
  }

  function renderMap() {
    if (state.viewMode !== "map" || !els.mapView) return;
    els.mapView.hidden = false;
    renderMapRegions();
    var seq = state.pageSeq;
    loadLeaflet()
      .then(function (L) {
        if (state.viewMode !== "map") return;
        if (!mapObj) {
          mapObj = L.map(els.mapCanvas, { scrollWheelZoom: true });
          mapObj.setView([36.4, 127.9], 7);
          L.tileLayer(OSM_TILES_URL, {
            maxZoom: 19,
            attribution:
              '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
          }).addTo(mapObj);
          mapLayerGroup = L.layerGroup().addTo(mapObj);
          mapObj.getContainer().addEventListener("click", function (e) {
            var btn = e.target && e.target.closest ? e.target.closest(".mappop__btn") : null;
            if (btn && btn.dataset.photoId) openPhotoById(btn.dataset.photoId);
          });
        }
        mapObj.invalidateSize();

        mapLayerGroup.clearLayers();
        mapMarkerByKey = {};

        var groups = {};
        var keys = [];
        var located = [];
        state.visible.forEach(function (p, idx) {
          if (p.lat === null || p.lng === null) return;
          located.push(p);
          var key = p.lat.toFixed(5) + "," + p.lng.toFixed(5);
          if (!groups[key]) {
            groups[key] = { lat: p.lat, lng: p.lng, items: [] };
            keys.push(key);
          }
          groups[key].items.push({ photo: p, index: idx });
        });

        if (state.visible.length === 0) {
          setMapNote("조건에 맞는 사진이 없어요.");
          mapObj.setView([36.4, 127.9], 7);
          return;
        }
        if (!located.length) {
          setMapNote("📍 위치가 저장된 사진이 없어요. 사진의 정보 수정에서 장소를 검색하면 지도에 표시돼요.");
          mapObj.setView([36.4, 127.9], 7);
          return;
        }
        setMapNote(
          "📍 위치가 저장된 사진 " + located.length + "장을 " + keys.length + "개의 마커로 표시했어요. 마커를 누르면 사진을 볼 수 있어요."
        );

        return ensureThumbUrls(located.slice(0, 400)).then(function () {
          if (state.viewMode !== "map" || seq !== state.pageSeq) return;
          keys.forEach(function (key) {
            var g = groups[key];
            var marker = L.marker([g.lat, g.lng]);
            marker.bindPopup(buildMapPopup(g.items), { maxWidth: 260, minWidth: 220 });
            marker.addTo(mapLayerGroup);
            mapMarkerByKey[key] = marker;
          });
          var bounds = L.latLngBounds(
            located.map(function (p) {
              return [p.lat, p.lng];
            })
          );
          var focusPhoto = null;
          if (state.mapFocusId) {
            for (var i = 0; i < located.length; i++) {
              if (located[i].id === state.mapFocusId) {
                focusPhoto = located[i];
                break;
              }
            }
          }
          if (focusPhoto) {
            mapObj.setView([focusPhoto.lat, focusPhoto.lng], 15);
            var fkey = focusPhoto.lat.toFixed(5) + "," + focusPhoto.lng.toFixed(5);
            if (mapMarkerByKey[fkey]) mapMarkerByKey[fkey].openPopup();
          } else if (located.length === 1) {
            mapObj.setView([located[0].lat, located[0].lng], 14);
          } else {
            mapObj.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
          }
          window.setTimeout(function () {
            if (mapObj) mapObj.invalidateSize();
          }, 80);
        });
      })
      .catch(function (err) {
        console.error("지도를 불러오지 못했어요", err);
        setMapNote("지도를 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.");
      });
  }

  function buildMapPopup(items) {
    var pop = document.createElement("div");
    pop.className = "mappop";
    var max = 8;
    items.slice(0, max).forEach(function (entry) {
      var p = entry.photo;
      var row = document.createElement("div");
      row.className = "mappop__item";
      var img = document.createElement("img");
      img.alt = p.title + " 사진";
      img.loading = "lazy";
      if (p.thumbUrl) img.src = p.thumbUrl;
      row.appendChild(img);
      var meta = document.createElement("div");
      meta.className = "mappop__meta";
      var title = document.createElement("span");
      title.className = "mappop__title";
      title.textContent = p.title;
      var date = document.createElement("span");
      date.className = "mappop__date";
      date.textContent = formatShortDate(p.date) || "날짜 미상";
      meta.appendChild(title);
      meta.appendChild(date);
      row.appendChild(meta);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "mappop__btn";
      btn.dataset.photoId = p.id;
      btn.textContent = "보기";
      row.appendChild(btn);
      pop.appendChild(row);
    });
    if (items.length > max) {
      var more = document.createElement("p");
      more.className = "mappop__more";
      more.textContent = "이 위치에 사진이 " + (items.length - max) + "장 더 있어요";
      pop.appendChild(more);
    }
    return pop;
  }

  function openPhotoById(id) {
    if (!id) return;
    for (var i = 0; i < state.visible.length; i++) {
      if (state.visible[i].id === id) {
        if (mapObj) mapObj.closePopup();
        openLightbox(i, null);
        return;
      }
    }
  }

  function focusPhotoOnMap(id) {
    var photo = null;
    for (var i = 0; i < state.visible.length; i++) {
      if (state.visible[i].id === id) {
        photo = state.visible[i];
        break;
      }
    }
    if (!photo || photo.lat === null || photo.lng === null) return;
    closeLightbox();
    state.mapFocusId = id;
    if (state.viewMode === "map") renderMap();
    else setViewMode("map");
  }

  /* ---------- 사진 정보 수정 모달 (개별/일괄) ---------- */

  function showEditError(message) {
    els.editError.textContent = message || "";
    els.editError.hidden = !message;
  }

  function renderEditCoords() {
    if (!editCtx) return;
    els.editCoords.innerHTML = "";
    if (editCtx.lat !== null && editCtx.lng !== null) {
      var span = document.createElement("span");
      span.textContent = "📍 위치: " + Number(editCtx.lat).toFixed(5) + ", " + Number(editCtx.lng).toFixed(5);
      els.editCoords.appendChild(span);
      var clear = document.createElement("button");
      clear.type = "button";
      clear.textContent = "위치 지우기";
      clear.addEventListener("click", function () {
        if (!editCtx) return;
        editCtx.geoTouched = true;
        editCtx.lat = null;
        editCtx.lng = null;
        renderEditCoords();
      });
      els.editCoords.appendChild(clear);
    } else {
      var none = document.createElement("span");
      none.textContent = "📍 위치 없음";
      els.editCoords.appendChild(none);
    }
  }

  function openEditModal(photos) {
    if (!photos || !photos.length) return;
    var single = photos.length === 1;
    var first = photos[0];
    editCtx = {
      photos: photos,
      single: single,
      lat: single ? first.lat : null,
      lng: single ? first.lng : null,
      geoTouched: false,
      placeStart: single ? first.place || "" : "",
      results: [],
      searchSeq: 0,
      saving: false
    };
    editSaving = false;
    showEditError("");

    els.editTitle.textContent = single ? "✏️ 사진 정보 수정" : "✏️ " + photos.length + "장 한 번에 수정";
    els.editSub.textContent = single
      ? first.title
      : photos.length + "장의 사진을 한 번에 바꿔요. 비워 둔 항목은 그대로 둬요.";

    // 카테고리 목록
    els.editCategory.innerHTML = "";
    if (!single) {
      var keep = document.createElement("option");
      keep.value = "";
      keep.textContent = "변경 안 함";
      els.editCategory.appendChild(keep);
    }
    getCategories().forEach(function (c) {
      var o = document.createElement("option");
      o.value = c;
      o.textContent = categoryEmoji(c) + " " + c;
      els.editCategory.appendChild(o);
    });
    els.editCategory.value = single ? first.category : "";

    els.editDate.value = single ? first.date || "" : "";
    els.editDateHint.textContent = single ? "비우면 날짜 없음" : "비우면 그대로";

    els.editTitleWrap.hidden = !single;
    els.editMemoWrap.hidden = !single;
    els.editTitleInput.value = single ? first.title : "";
    els.editMemo.value = single ? first.memo : "";

    els.editPlace.value = single ? first.place || "" : "";
    els.editPlace.placeholder = single ? "예) 오산 물향기수목원" : "바꾸지 않으려면 비워 두세요";
    els.editPlaceQuery.value = "";
    els.editPlaceResults.innerHTML = "";
    els.editPlaceResults.hidden = true;

    // 인물 태그
    if (single) {
      els.editPeopleMode.hidden = true;
      els.editPeople.value = (first.people || []).join(", ");
      els.editPeople.placeholder = "예) 지연, 엄마";
      els.editPeopleHint.textContent = "쉼표(,)로 구분해 여러 명을 넣을 수 있어요. 비우면 인물 태그를 모두 지워요.";
    } else {
      els.editPeopleMode.hidden = false;
      els.editPeopleMode.value = "add";
      els.editPeople.value = "";
      els.editPeople.placeholder = "예) 지연, 엄마";
      els.editPeopleHint.textContent = "비워 두면 인물 태그는 그대로 둬요. 여러 명은 쉼표(,)로 구분해요.";
    }

    renderEditCoords();

    els.editSave.disabled = false;
    els.editSave.textContent = "저장";
    els.editCancel.disabled = false;
    els.editClose.disabled = false;

    els.editModal.hidden = false;
    syncBodyLock();
    window.setTimeout(function () {
      try {
        els.editPanel.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }, 60);
  }

  function setEditBusy(busy) {
    if (editCtx) editCtx.saving = busy;
    editSaving = busy;
    els.editSave.disabled = busy;
    els.editCancel.disabled = busy;
    els.editClose.disabled = busy;
    els.editSave.textContent = busy ? "저장 중..." : "저장";
  }

  function closeEditModal(force) {
    if (editCtx && editCtx.saving && !force) return;
    if (els.editModal.hidden) {
      editCtx = null;
      editSaving = false;
      return;
    }
    els.editModal.hidden = true;
    editCtx = null;
    editSaving = false;
    syncBodyLock();
  }

  function handlePlaceSearch() {
    if (!editCtx) return;
    var query = (els.editPlaceQuery.value || els.editPlace.value || "").replace(/\s+/g, " ").trim();
    if (!query) {
      els.editPlaceResults.hidden = false;
      els.editPlaceResults.innerHTML = '<li class="edit__results-note">검색할 장소 이름을 입력해 주세요.</li>';
      return;
    }
    var seq = ++editCtx.searchSeq;
    els.editPlaceResults.hidden = false;
    els.editPlaceResults.innerHTML = '<li class="edit__results-note">장소를 찾는 중...</li>';
    var url = NOMINATIM_URL + "?format=jsonv2&limit=5&accept-language=ko&q=" + encodeURIComponent(query);
    fetch(url, { headers: { Accept: "application/json" } })
      .then(function (res) {
        if (!res.ok) throw new Error("search " + res.status);
        return res.json();
      })
      .then(function (list) {
        if (!editCtx || seq !== editCtx.searchSeq) return;
        editCtx.results = Array.isArray(list) ? list : [];
        renderPlaceResults();
      })
      .catch(function (err) {
        console.error("장소 검색 실패", err);
        if (!editCtx || seq !== editCtx.searchSeq) return;
        els.editPlaceResults.innerHTML =
          '<li class="edit__results-note">장소 검색을 못 했어요. 잠시 후 다시 시도해 주세요.</li>';
      });
  }

  function renderPlaceResults() {
    if (!editCtx) return;
    els.editPlaceResults.innerHTML = "";
    if (!editCtx.results.length) {
      var none = document.createElement("li");
      none.className = "edit__results-note";
      none.textContent = "검색 결과가 없어요. 다른 이름으로 찾아보세요.";
      els.editPlaceResults.appendChild(none);
      return;
    }
    editCtx.results.forEach(function (r, i) {
      var li = document.createElement("li");
      var b = document.createElement("button");
      b.type = "button";
      b.dataset.resultIndex = String(i);
      b.textContent = r.display_name || r.name || "";
      li.appendChild(b);
      els.editPlaceResults.appendChild(li);
    });
    els.editPlaceResults.hidden = false;
  }

  function choosePlaceResult(index) {
    if (!editCtx) return;
    var r = editCtx.results[index];
    if (!r) return;
    var lat = Number(r.lat);
    var lng = Number(r.lon);
    if (!isFinite(lat) || !isFinite(lng)) return;
    editCtx.lat = Math.round(lat * 1e6) / 1e6;
    editCtx.lng = Math.round(lng * 1e6) / 1e6;
    editCtx.geoTouched = true;
    // 장소 이름이 비어 있으면 검색 결과의 짧은 이름으로 채워요
    if (!els.editPlace.value.trim()) {
      var name = String(r.name || (r.display_name || "").split(",")[0] || "").trim();
      if (name) els.editPlace.value = name;
    }
    editCtx.placeStart = els.editPlace.value.trim();
    els.editPlaceResults.hidden = true;
    renderEditCoords();
  }

  function applyPatchLocally(photo, patch) {
    if (Object.prototype.hasOwnProperty.call(patch, "category")) photo.category = patch.category || "일상";
    if (Object.prototype.hasOwnProperty.call(patch, "taken_date")) photo.date = patch.taken_date || "";
    if (Object.prototype.hasOwnProperty.call(patch, "place")) photo.place = patch.place || "";
    if (Object.prototype.hasOwnProperty.call(patch, "title")) {
      photo.title = patch.title || formatFullDate(photo.date) || "제목 없는 사진";
    }
    if (Object.prototype.hasOwnProperty.call(patch, "memo")) photo.memo = patch.memo || "";
    if (Object.prototype.hasOwnProperty.call(patch, "people")) photo.people = (patch.people || []).slice();
    if (Object.prototype.hasOwnProperty.call(patch, "lat")) {
      photo.lat = patch.lat === null || patch.lat === undefined ? null : patch.lat;
    }
    if (Object.prototype.hasOwnProperty.call(patch, "lng")) {
      photo.lng = patch.lng === null || patch.lng === undefined ? null : patch.lng;
    }
  }

  function runPeopleUpdates(photos, names, mode) {
    var todo = [];
    photos.forEach(function (p) {
      var next = mergePeople(p.people, names, mode);
      if (JSON.stringify(next) !== JSON.stringify(p.people || [])) {
        todo.push({ photo: p, people: next });
      }
    });
    var total = todo.length;
    var done = 0;
    var failed = 0;
    if (!total) return Promise.resolve({ failed: 0 });
    var cursor = 0;
    function worker() {
      if (cursor >= todo.length) return Promise.resolve();
      var item = todo[cursor++];
      return sb
        .from("photos")
        .update({ people: item.people })
        .eq("id", item.photo.id)
        .then(function (res) {
          if (res && res.error) throw res.error;
          item.photo.people = item.people;
          done++;
        })
        .catch(function (err) {
          console.error("인물 태그 저장 실패", item.photo.id, err);
          failed++;
        })
        .then(function () {
          if (els.editSave) els.editSave.textContent = "저장 중... (" + (done + failed) + " / " + total + ")";
          return worker();
        });
    }
    var workers = [];
    for (var i = 0; i < Math.min(3, todo.length); i++) workers.push(worker());
    return Promise.all(workers).then(function () {
      return { failed: failed };
    });
  }

  function handleEditSubmit(e) {
    e.preventDefault();
    if (!editCtx || editCtx.saving || !sb) return;
    var ctx = editCtx;
    showEditError("");

    var categoryVal = els.editCategory.value;
    var dateVal = els.editDate.value || "";
    var placeVal = els.editPlace.value.replace(/\s+/g, " ").trim();
    var peopleNames = parsePeople(els.editPeople.value);
    var peopleMode = ctx.single ? "replace" : els.editPeopleMode.value || "add";
    var memoVal = els.editMemo.value;
    var titleVal = els.editTitleInput.value.replace(/\s+/g, " ").trim();

    var basePatch = {};
    var hasBase = false;
    if (ctx.single) {
      basePatch.category = categoryVal || ctx.photos[0].category;
      basePatch.taken_date = dateVal || null;
      basePatch.place = placeVal || null;
      basePatch.title = titleVal || null;
      basePatch.memo = memoVal.trim() || null;
      hasBase = true;
    } else {
      if (categoryVal) {
        basePatch.category = categoryVal;
        hasBase = true;
      }
      if (dateVal) {
        basePatch.taken_date = dateVal;
        hasBase = true;
      }
      if (placeVal) {
        basePatch.place = placeVal;
        hasBase = true;
      }
    }
    if (ctx.geoTouched) {
      basePatch.lat = ctx.lat;
      basePatch.lng = ctx.lng;
      hasBase = true;
    }
    // 인물 태그: 단일/전체 교체는 함께 저장하고, 추가/빼기는 사진마다 달라서 따로 처리해요
    var peopleInline = false;
    if (ctx.single || peopleMode === "replace") {
      basePatch.people = peopleNames;
      peopleInline = true;
      hasBase = true;
    }
    var needsPeopleLoop = !peopleInline && peopleNames.length > 0;
    if (!hasBase && !needsPeopleLoop) {
      showEditError("바꿀 내용을 하나 이상 골라 주세요.");
      return;
    }

    var ids = ctx.photos.map(function (p) {
      return p.id;
    });
    setEditBusy(true);

    var peopleResult = null;
    var chain = Promise.resolve();
    if (hasBase) {
      chain = chain.then(function () {
        return sb
          .from("photos")
          .update(basePatch)
          .in("id", ids)
          .then(function (res) {
            if (res && res.error) throw res.error;
          });
      });
    }
    if (needsPeopleLoop) {
      chain = chain.then(function () {
        return runPeopleUpdates(ctx.photos, peopleNames, peopleMode).then(function (r) {
          peopleResult = r;
        });
      });
    }

    chain
      .then(function () {
        // 화면에 있는 사진 정보도 함께 맞춰요
        ctx.photos.forEach(function (p) {
          applyPatchLocally(p, basePatch);
          if (needsPeopleLoop) {
            p.people = mergePeople(p.people, peopleNames, peopleMode);
          }
          refreshPhotoSearch(p);
        });
        setEditBusy(false);
        closeEditModal(true);
        renderTabs();
        renderFilterControls();
        refreshView();
        if (!els.lightbox.hidden) {
          // 라이트박스가 열려 있으면 바뀐 내용을 다시 그리고, 필터에서 빠지면 닫아요
          var current = ctx.single ? ctx.photos[0] : null;
          var ni = -1;
          if (current) {
            for (var q = 0; q < state.visible.length; q++) {
              if (state.visible[q].id === current.id) {
                ni = q;
                break;
              }
            }
          }
          if (current && ni >= 0) {
            state.lightboxIndex = ni;
            updateLightbox();
          } else if (current) {
            closeLightbox();
          } else {
            updateLightbox();
          }
        }
        if (peopleResult && peopleResult.failed) {
          showToast("일부 사진의 인물 태그를 저장하지 못했어요 (" + peopleResult.failed + "장)");
        } else {
          showToast(ctx.single ? "✏️ 사진 정보를 저장했어요" : "✏️ " + ctx.photos.length + "장의 정보를 바꿨어요");
        }
      })
      .catch(function (err) {
        console.error("사진 정보 저장 실패", err);
        setEditBusy(false);
        showEditError("저장하지 못했어요. 잠시 후 다시 시도해 주세요.");
      });
  }

  /* ---------- 삭제 확인 모달 (일괄 삭제) ---------- */

  function showConfirmError(message) {
    els.confirmError.textContent = message || "";
    els.confirmError.hidden = !message;
  }

  function openConfirmModal(opts) {
    confirmCtx = opts;
    els.confirmTitle.textContent = opts.title || "사진을 삭제할까요?";
    els.confirmText.textContent = opts.text || "";
    els.confirmOk.textContent = opts.okLabel || "삭제하기";
    els.confirmOk.disabled = false;
    els.confirmCancel.disabled = false;
    showConfirmError("");
    confirmBusy = false;
    els.confirmModal.hidden = false;
    syncBodyLock();
    window.setTimeout(function () {
      try {
        els.confirmCancel.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }, 60);
  }

  function closeConfirmModal(force) {
    if (confirmBusy && !force) return;
    els.confirmModal.hidden = true;
    confirmCtx = null;
    confirmBusy = false;
    syncBodyLock();
  }

  function runConfirmAction() {
    if (!confirmCtx || confirmBusy) return;
    confirmBusy = true;
    showConfirmError("");
    els.confirmOk.disabled = true;
    els.confirmCancel.disabled = true;
    var label = els.confirmOk.textContent;
    els.confirmOk.textContent = "삭제 중...";
    Promise.resolve()
      .then(function () {
        return confirmCtx.action();
      })
      .then(function () {
        confirmBusy = false;
        closeConfirmModal(true);
      })
      .catch(function (err) {
        console.error("삭제 실패", err);
        confirmBusy = false;
        els.confirmOk.disabled = false;
        els.confirmCancel.disabled = false;
        els.confirmOk.textContent = label;
        showConfirmError("삭제하지 못했어요. 잠시 후 다시 시도해 주세요.");
      });
  }

  function chunkArray(arr, size) {
    var out = [];
    for (var i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  function deletePhotos(photos) {
    var ids = photos.map(function (p) {
      return p.id;
    });
    var paths = [];
    photos.forEach(function (p) {
      if (p.storagePath) paths.push(p.storagePath);
      if (p.thumbPath) paths.push(p.thumbPath);
    });
    var chain = Promise.resolve();
    chunkArray(paths, 100).forEach(function (chunk) {
      chain = chain.then(function () {
        return sb.storage
          .from(PHOTOS_BUCKET)
          .remove(chunk)
          .then(function (res) {
            if (res && res.error) throw res.error;
          });
      });
    });
    return chain
      .then(function () {
        return sb
          .from("photos")
          .delete()
          .in("id", ids)
          .then(function (res) {
            if (res && res.error) throw res.error;
          });
      })
      .then(function () {
        paths.forEach(invalidateSignedUrl);
        var cur = state.visible[state.lightboxIndex];
        if (cur && ids.indexOf(cur.id) !== -1) closeLightbox(true);
      });
  }

  function requestBulkDelete() {
    var photos = selectedPhotos();
    if (!photos.length) return;
    openConfirmModal({
      title: photos.length + "장의 사진을 삭제할까요?",
      text: "선택한 " + photos.length + "장의 사진 파일과 기록이 함께 지워져요. 되돌릴 수 없어요.",
      okLabel: "삭제하기",
      action: function () {
        return deletePhotos(photos).then(function () {
          state.selected = {};
          setSelectMode(false);
          showToast("🗑️ " + photos.length + "장의 사진을 삭제했어요");
          loadPhotos();
        });
      }
    });
  }

  /* ---------- 기존 사진 가볍게 만들기 ---------- */

  function pendingOptimizePhotos() {
    return state.photos.filter(function (p) {
      return !p.thumbPath && p.storagePath;
    });
  }

  function updateOptimizeUi() {
    var remaining = pendingOptimizePhotos().length;
    if (optimizeState.running) {
      els.optimizeLead.textContent = "가벼운 썸네일을 만드는 중이에요...";
      els.optimizeStart.hidden = true;
      els.optimizeStop.hidden = false;
      els.optimizeStop.disabled = optimizeState.stop;
      els.optimizeStop.textContent = optimizeState.stop ? "멈추는 중..." : "멈추기";
      els.optimizeOpenBtn.textContent =
        "⚡ " + (optimizeState.done + optimizeState.failed) + "/" + optimizeState.total + " 진행 중";
    } else {
      els.optimizeStart.hidden = false;
      els.optimizeStop.hidden = true;
      els.optimizeStart.disabled = remaining === 0;
      els.optimizeStart.textContent = remaining > 0 ? remaining + "장 시작" : "다 끝났어요 🎉";
      els.optimizeLead.textContent =
        remaining === 0
          ? "모든 사진이 이미 가벼워요! 🎉"
          : remaining + "장의 사진에 아직 가벼운 썸네일(400px)이 없어요.";
      els.optimizeOpenBtn.textContent = "⚡ 기존 사진 가볍게";
    }
  }

  function openOptimizeModal() {
    if (!state.user || !sb) return;
    updateOptimizeUi();
    els.optimizeError.hidden = true;
    if (!optimizeState.running) {
      els.optimizeStatus.hidden = !optimizeState.finished;
    }
    els.optimizeModal.hidden = false;
    syncBodyLock();
    window.setTimeout(function () {
      try {
        els.optimizePanel.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }, 60);
  }

  function closeOptimizeModal() {
    if (els.optimizeModal.hidden) return;
    els.optimizeModal.hidden = true;
    syncBodyLock();
    // 실행 중이면 창만 닫고 백그라운드에서 계속 만들어요
  }

  function stopOptimize() {
    if (optimizeState.running) optimizeState.stop = true;
  }

  function setOptimizeProgress(done, text) {
    var total = optimizeState.total || 1;
    var pct = Math.min(100, Math.round((done / total) * 100));
    els.optimizeProgressBar.style.width = pct + "%";
    els.optimizeProgress.setAttribute("aria-valuenow", String(pct));
    els.optimizeStatusText.textContent = text || "";
  }

  function startOptimize() {
    if (optimizeState.running || !state.user || !sb) return;
    var queue = pendingOptimizePhotos();
    if (!queue.length) return;
    optimizeState = { running: true, stop: false, done: 0, failed: 0, total: queue.length, finished: false };
    els.optimizeError.hidden = true;
    els.optimizeStatus.hidden = false;
    setOptimizeProgress(0, "가벼운 썸네일을 만드는 중... (0 / " + queue.length + ")");
    updateOptimizeUi();

    var index = 0;
    function finishOpt() {
      optimizeState.running = false;
      optimizeState.finished = true;
      var done = optimizeState.done;
      var failed = optimizeState.failed;
      var stopped = optimizeState.stop;
      setOptimizeProgress(
        index,
        (stopped ? "멈췄어요. " : "완료! ") + done + "장을 가볍게 만들었어요" + (failed ? " · " + failed + "장 실패" : "")
      );
      updateOptimizeUi();
      if (!els.optimizeModal.hidden || optimizeState.running) els.optimizeStatus.hidden = false;
      if (state.user) {
        showToast("⚡ " + done + "장을 가볍게 만들었어요" + (failed ? " (실패 " + failed + "장)" : ""));
        renderTabs();
        refreshView();
      }
    }
    function stepOpt() {
      if (optimizeState.stop || !state.user) return finishOpt();
      if (index >= queue.length) return finishOpt();
      var photo = queue[index];
      setOptimizeProgress(
        index,
        "가벼운 썸네일을 만드는 중... (" + (index + 1) + " / " + queue.length + ") · " + photo.title
      );
      optimizeOnePhoto(photo).then(function (ok) {
        if (ok) optimizeState.done++;
        else optimizeState.failed++;
        index++;
        setOptimizeProgress(
          index,
          "가벼운 썸네일을 만드는 중... (" + index + " / " + queue.length + ")" +
            (optimizeState.failed ? " · 실패 " + optimizeState.failed + "장" : "")
        );
        updateOptimizeUi();
        // 화면 부담을 줄이려고 한 장마다 잠깐 쉬어요
        window.setTimeout(stepOpt, 30);
      });
    }
    stepOpt();
  }

  function optimizeOnePhoto(photo) {
    var uid = state.user && state.user.id;
    if (!uid) return Promise.resolve(false);
    return ensureFullUrl(photo)
      .then(function (url) {
        if (!url) throw new Error("원본 주소를 받지 못했어요");
        return fetch(url);
      })
      .then(function (res) {
        if (!res || !res.ok) throw new Error("원본을 불러오지 못했어요");
        return res.blob();
      })
      .then(function (blob) {
        return makeThumbBlob(blob);
      })
      .then(function (thumbBlob) {
        if (!thumbBlob) throw new Error("썸네일을 만들지 못했어요");
        var thumbPath = uid + "/" + genUuid() + ".thumb.jpg";
        return sb.storage
          .from(PHOTOS_BUCKET)
          .upload(thumbPath, thumbBlob, { cacheControl: "3600", contentType: "image/jpeg", upsert: false })
          .then(function (up) {
            if (up && up.error) throw up.error;
            return sb.from("photos").update({ thumb_path: thumbPath }).eq("id", photo.id);
          })
          .then(function (upd) {
            if (upd && upd.error) {
              // DB 저장에 실패하면 올라간 썸네일을 정리해요
              return sb.storage.from(PHOTOS_BUCKET).remove([thumbPath]).then(
                function () {
                  throw upd.error;
                },
                function () {
                  throw upd.error;
                }
              );
            }
            photo.thumbPath = thumbPath;
            photo.thumbUrl = "";
            photo._thumbRetried = false;
            invalidateSignedUrl(thumbPath);
            return true;
          });
      })
      .catch(function (err) {
        console.error("썸네일 만들기 실패", photo.id, err);
        return false;
      });
  }

  /* ---------- EXIF (JPEG 촬영일·GPS) 읽기 ---------- */

  function emptyExif() {
    return { date: null, lat: null, lng: null };
  }

  function readExifFile(file) {
    if (!file || typeof file.slice !== "function" || typeof DataView === "undefined") {
      return Promise.resolve(emptyExif());
    }
    var type = String(file.type || "").toLowerCase();
    var ext = fileExt(file);
    if (!(type === "image/jpeg" || type === "image/jpg" || ext === "jpg" || ext === "jpeg")) {
      return Promise.resolve(emptyExif());
    }
    var size = Math.min(typeof file.size === "number" ? file.size : 0, EXIF_READ_BYTES);
    if (!size) return Promise.resolve(emptyExif());
    return file
      .slice(0, size)
      .arrayBuffer()
      .then(function (buf) {
        return parseExifBuffer(buf);
      })
      .catch(function () {
        return emptyExif();
      });
  }

  function parseExifBuffer(buffer) {
    var res = emptyExif();
    try {
      var view = new DataView(buffer);
      var len = view.byteLength;
      if (len < 4 || view.getUint16(0, false) !== 0xffd8) return res;
      var offset = 2;
      while (offset + 4 <= len) {
        if (view.getUint8(offset) !== 0xff) {
          offset++;
          continue;
        }
        var marker = view.getUint8(offset + 1);
        if (marker === 0xff) {
          offset++;
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (marker === 0xda) break; // 이미지 데이터 시작
        if (offset + 4 > len) break;
        var segLen = view.getUint16(offset + 2, false);
        if (segLen < 2) break;
        if (marker === 0xe1 && offset + 4 + 6 <= len) {
          var exifStart = offset + 4;
          if (
            view.getUint32(exifStart, false) === 0x45786966 &&
            view.getUint16(exifStart + 4, false) === 0x0000
          ) {
            return parseTiffExif(view, exifStart + 6, len, res);
          }
        }
        offset += 2 + segLen;
      }
    } catch (e) {
      /* 잘못된 EXIF는 무시 */
    }
    return res;
  }

  function readTiffIfd(view, tiffStart, little, dirOffset, len) {
    var entries = {};
    var start = tiffStart + dirOffset;
    if (dirOffset <= 0 || start + 2 > len) return entries;
    var count = view.getUint16(start, little);
    if (count > 512) return entries;
    var typeSize = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
    for (var i = 0; i < count; i++) {
      var e = start + 2 + i * 12;
      if (e + 12 > len) break;
      var tag = view.getUint16(e, little);
      var type = view.getUint16(e + 2, little);
      var n = view.getUint32(e + 4, little);
      var total = (typeSize[type] || 1) * n;
      var dataStart = total <= 4 ? e + 8 : tiffStart + view.getUint32(e + 8, little);
      entries[tag] = {
        tag: tag,
        type: type,
        count: n,
        value: view.getUint32(e + 8, little),
        dataStart: dataStart,
        total: total
      };
    }
    return entries;
  }

  function readExifAscii(view, entry, len) {
    if (!entry) return "";
    var chars = [];
    var max = Math.min(entry.total, 32);
    for (var i = 0; i < max; i++) {
      var pos = entry.dataStart + i;
      if (pos >= len) break;
      var c = view.getUint8(pos);
      if (c === 0) break;
      chars.push(c);
    }
    return String.fromCharCode.apply(null, chars).trim();
  }

  function readExifRational(view, little, entry, index, len) {
    if (!entry) return null;
    var pos = entry.dataStart + index * 8;
    if (pos + 8 > len) return null;
    var num;
    var den;
    if (entry.type === 10) {
      num = view.getInt32(pos, little);
      den = view.getInt32(pos + 4, little);
    } else {
      num = view.getUint32(pos, little);
      den = view.getUint32(pos + 4, little);
    }
    if (!den) return null;
    return num / den;
  }

  function parseExifDateText(text) {
    var m = /^(\d{4})[:\-](\d{2})[:\-](\d{2})/.exec(String(text || ""));
    if (!m) return null;
    var y = Number(m[1]);
    var mo = Number(m[2]);
    var d = Number(m[3]);
    if (y < 1900 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return y + "-" + pad2(mo) + "-" + pad2(d);
  }

  function readExifGps(view, little, gpsEntries, len, coordTag, refTag, negRef) {
    var coord = gpsEntries[coordTag];
    var ref = gpsEntries[refTag];
    if (!coord || coord.count < 3) return null;
    var deg = readExifRational(view, little, coord, 0, len);
    var min = readExifRational(view, little, coord, 1, len);
    var sec = readExifRational(view, little, coord, 2, len);
    if (deg === null || min === null || sec === null) return null;
    var val = deg + min / 60 + sec / 3600;
    if (!isFinite(val)) return null;
    var refText = readExifAscii(view, ref, len).toUpperCase();
    if (refText && refText.charAt(0) === negRef) val = -val;
    return Math.round(val * 1e6) / 1e6;
  }

  function parseTiffExif(view, tiffStart, len, res) {
    if (tiffStart + 8 > len) return res;
    var little = view.getUint16(tiffStart, false) === 0x4949;
    if (view.getUint16(tiffStart + 2, little) !== 42) return res;
    var ifd0Offset = view.getUint32(tiffStart + 4, little);
    var ifd0 = readTiffIfd(view, tiffStart, little, ifd0Offset, len);

    if (ifd0[0x0132]) {
      res.date = parseExifDateText(readExifAscii(view, ifd0[0x0132], len));
    }
    if (ifd0[0x8769]) {
      var exifIfd = readTiffIfd(view, tiffStart, little, ifd0[0x8769].value, len);
      var dt = exifIfd[0x9003] || exifIfd[0x9004];
      if (dt) {
        var d = parseExifDateText(readExifAscii(view, dt, len));
        if (d) res.date = d;
      }
    }
    if (ifd0[0x8825]) {
      var gps = readTiffIfd(view, tiffStart, little, ifd0[0x8825].value, len);
      var lat = readExifGps(view, little, gps, len, 0x0002, 0x0001, "S");
      var lng = readExifGps(view, little, gps, len, 0x0004, 0x0003, "W");
      if (
        lat !== null &&
        lng !== null &&
        Math.abs(lat) <= 90 &&
        Math.abs(lng) <= 180 &&
        !(lat === 0 && lng === 0)
      ) {
        res.lat = Math.round(lat * 1e6) / 1e6;
        res.lng = Math.round(lng * 1e6) / 1e6;
      }
    }
    return res;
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
      state.year = "";
      state.month = "";
      state.person = "";
      state.region = "";
      state.onThisDay = false;
      els.searchInput.value = "";
      updateTabSelection();
      renderFilterControls();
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
      ensureThumbUrls([target]).then(function () {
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
      state.year = "";
      state.month = "";
      state.person = "";
      state.region = "";
      state.onThisDay = false;
      els.searchInput.value = "";
      els.sortSelect.value = "newest";
      state.sort = "newest";
      updateTabSelection();
      renderFilterControls();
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
    els.lbEdit.addEventListener("click", function () {
      var photo = state.visible[state.lightboxIndex];
      if (photo) openEditModal([photo]);
    });

    // 연도·월·인물 필터
    els.yearSelect.addEventListener("change", function () {
      state.year = els.yearSelect.value;
      state.month = "";
      renderFilterControls();
      refreshView();
    });
    els.monthSelect.addEventListener("change", function () {
      state.month = els.monthSelect.value;
      refreshView();
    });
    els.regionSelect.addEventListener("change", function () {
      state.region = els.regionSelect.value;
      refreshView();
    });
    els.mapRegions.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-map-region]") : null;
      if (!btn) return;
      var next = btn.dataset.mapRegion || "";
      state.region = next === state.region ? "" : next;
      renderFilterControls();
      refreshView();
    });
    els.peopleFilter.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-person]") : null;
      if (!btn) return;
      state.person = btn.dataset.person || "";
      renderFilterControls();
      refreshView();
    });

    // 보기 전환 · 선택 모드 · 기존 사진 가볍게
    els.mapModeBtn.addEventListener("click", function () {
      setViewMode(state.viewMode === "map" ? "grid" : "map");
    });
    els.selectModeBtn.addEventListener("click", function () {
      setSelectMode(!state.selectMode);
    });
    els.selAllBtn.addEventListener("click", selectAllVisible);
    els.selClearBtn.addEventListener("click", clearSelection);
    els.selEditBtn.addEventListener("click", openBulkEditFromSelection);
    els.selDeleteBtn.addEventListener("click", requestBulkDelete);
    els.optimizeOpenBtn.addEventListener("click", openOptimizeModal);
    els.uploadTakenDate.addEventListener("change", function () {
      renderFileList();
    });

    // 사진 정보 수정 모달
    els.editForm.addEventListener("submit", handleEditSubmit);
    els.editClose.addEventListener("click", function () {
      closeEditModal();
    });
    els.editCancel.addEventListener("click", function () {
      closeEditModal();
    });
    els.editModal.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.dataset && t.dataset.closeEdit === "true" && !editSaving) closeEditModal();
    });
    els.editPlaceSearchBtn.addEventListener("click", handlePlaceSearch);
    els.editPlaceQuery.addEventListener("keydown", function (e) {
      if (e.key === "Enter") {
        e.preventDefault();
        handlePlaceSearch();
      }
    });
    els.editPlace.addEventListener("input", function () {
      // 장소 글자를 직접 바꾸면 예전 좌표는 지워져요 (검색으로 다시 고르면 새로 저장)
      if (editCtx && els.editPlace.value.trim() !== editCtx.placeStart) {
        editCtx.geoTouched = true;
        editCtx.lat = null;
        editCtx.lng = null;
        renderEditCoords();
      }
    });
    els.editPlaceResults.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("[data-result-index]") : null;
      if (btn && editCtx) choosePlaceResult(Number(btn.dataset.resultIndex));
    });

    // 삭제 확인 모달
    els.confirmCancel.addEventListener("click", function () {
      if (!confirmBusy) closeConfirmModal();
    });
    els.confirmOk.addEventListener("click", runConfirmAction);
    els.confirmModal.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.dataset && t.dataset.closeConfirm === "true" && !confirmBusy) closeConfirmModal();
    });

    // 기존 사진 가볍게 만들기 모달
    els.optimizeClose.addEventListener("click", closeOptimizeModal);
    els.optimizeModal.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.dataset && t.dataset.closeOptimize === "true") closeOptimizeModal();
    });
    els.optimizeStart.addEventListener("click", startOptimize);
    els.optimizeStop.addEventListener("click", function () {
      optimizeState.stop = true;
      els.optimizeStop.disabled = true;
      els.optimizeStop.textContent = "멈추는 중...";
    });

    // 추억 슬라이드쇼 · 이맘때 · 중복 정리/용량
    els.slideshowBtn.addEventListener("click", function () {
      if (state.selectMode) {
        var picked = slideshowTargetPhotos();
        if (!picked.length) {
          showToast("선택한 사진이 없어요. 사진을 먼저 선택해 주세요.");
          return;
        }
        startSlideshow(picked, "선택한 사진");
        return;
      }
      startSlideshow(state.visible.slice(), "");
    });

    els.onThisDayBtn.addEventListener("click", openOnThisDayModal);
    els.onThisDayFilterBtn.addEventListener("click", function () {
      if (state.onThisDay) {
        state.onThisDay = false;
        refreshView();
      } else {
        applyOnThisDayFilter();
      }
    });
    els.onThisDayPlayBtn.addEventListener("click", function () {
      var list = getOnThisDayPhotos();
      if (!list.length) {
        showToast("📅 이맘때 사진이 없어요");
        return;
      }
      startSlideshow(list, "이맘때의 추억");
    });

    els.odClose.addEventListener("click", function () {
      closeOnThisDayModal();
    });
    els.onThisDayModal.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.dataset && t.dataset.closeOd === "true") closeOnThisDayModal();
    });
    els.odFilterBtn.addEventListener("click", function () {
      var list = getOnThisDayPhotos();
      if (!list.length) return;
      closeOnThisDayModal();
      applyOnThisDayFilter();
    });
    els.odPlayBtn.addEventListener("click", function () {
      var list = getOnThisDayPhotos();
      if (!list.length) return;
      closeOnThisDayModal();
      startSlideshow(list, "이맘때의 추억");
    });

    els.dupCleanBtn.addEventListener("click", openDupCleanModal);
    els.dupCleanClose.addEventListener("click", function () {
      closeDupCleanModal();
    });
    els.dupCleanModal.addEventListener("click", function (e) {
      var t = e.target;
      if (t && t.dataset && t.dataset.closeDupc === "true") closeDupCleanModal();
    });
    els.dupGroups.addEventListener("change", function (e) {
      var box = e.target;
      if (!box || !box.dataset || !box.dataset.dupId) return;
      if (box.checked) dupSel[box.dataset.dupId] = true;
      else delete dupSel[box.dataset.dupId];
      updateDupSelectionUi();
    });
    els.dupAutoSelectBtn.addEventListener("click", autoSelectDuplicates);
    els.dupClearBtn.addEventListener("click", clearDupSelection);
    els.dupDeleteBtn.addEventListener("click", requestDupDelete);

    els.ssClose.addEventListener("click", function () {
      closeSlideshow();
    });
    els.ssPrev.addEventListener("click", function () {
      stepSlideshow(-1);
    });
    els.ssNext.addEventListener("click", function () {
      stepSlideshow(1);
    });
    els.ssPlay.addEventListener("click", toggleSlideshowPlay);
    els.ssSpeed.addEventListener("change", function () {
      setSlideshowSpeed(Number(els.ssSpeed.value));
    });

    var ssTouchX = 0;
    var ssTouchY = 0;
    var ssTouching = false;
    els.slideshow.addEventListener(
      "touchstart",
      function (e) {
        if (!e.touches || e.touches.length !== 1) return;
        ssTouching = true;
        ssTouchX = e.touches[0].clientX;
        ssTouchY = e.touches[0].clientY;
      },
      { passive: true }
    );
    els.slideshow.addEventListener(
      "touchend",
      function (e) {
        if (!ssTouching) return;
        ssTouching = false;
        var t = e.changedTouches && e.changedTouches[0];
        if (!t) return;
        var dx = t.clientX - ssTouchX;
        var dy = t.clientY - ssTouchY;
        if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          stepSlideshow(dx < 0 ? 1 : -1);
        }
      },
      { passive: true }
    );

    els.lightbox.addEventListener("click", function (e) {
      var target = e.target;
      if (target && target.dataset && target.dataset.close === "true") {
        closeLightbox();
      }
    });

    document.addEventListener("keydown", function (e) {
      // 슬라이드쇼가 열려 있으면 슬라이드쇼 키부터 처리해요
      if (!els.slideshow.hidden) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeSlideshow();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          stepSlideshow(-1);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          stepSlideshow(1);
        } else if (e.key === " " || e.code === "Space") {
          e.preventDefault();
          toggleSlideshowPlay();
        }
        return;
      }
      // 수정/확인/최적화 모달이 열려 있으면 그것부터 처리해요
      if (!els.editModal.hidden) {
        if (e.key === "Escape" && !editSaving) {
          e.preventDefault();
          closeEditModal();
        }
        return;
      }
      if (!els.confirmModal.hidden) {
        if (e.key === "Escape" && !confirmBusy) {
          e.preventDefault();
          closeConfirmModal();
        }
        return;
      }
      if (!els.optimizeModal.hidden) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeOptimizeModal();
        }
        return;
      }
      // 중복 정리 · 이맘때 모달
      if (!els.dupCleanModal.hidden) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeDupCleanModal();
        }
        return;
      }
      if (!els.onThisDayModal.hidden) {
        if (e.key === "Escape") {
          e.preventDefault();
          closeOnThisDayModal();
        }
        return;
      }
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

  /* ---------- 무료 용량 확인 (Supabase Storage 실제 사용량) ---------- */

  function formatStorageMb(bytes) {
    var mb = (Number(bytes) || 0) / (1024 * 1024);
    if (mb >= 100) return Math.round(mb) + " MB";
    return Math.round(mb * 10) / 10 + " MB";
  }

  function createdAtLabel(ts) {
    if (!ts) return "";
    var d = new Date(ts);
    if (isNaN(d.getTime())) return "";
    return d.getFullYear() + "." + pad2(d.getMonth() + 1) + "." + pad2(d.getDate());
  }

  // Storage 버킷(사진 폴더)의 파일 목록을 받아 원본·썸네일 실제 용량을 합산해요.
  function loadStorageUsage() {
    var seq = ++dupUsageSeq;
    if (!sb || !state.user) return Promise.resolve(null);
    var uid = state.user.id;
    var all = [];
    function fetchPage(offset) {
      return sb.storage
        .from(PHOTOS_BUCKET)
        .list(uid, { limit: 1000, offset: offset, sortBy: { column: "name", order: "asc" } })
        .then(function (res) {
          if (res && res.error) throw res.error;
          var items = res && Array.isArray(res.data) ? res.data : [];
          all = all.concat(items);
          if (items.length >= 1000) return fetchPage(offset + items.length);
          return all;
        });
    }
    return fetchPage(0)
      .then(function (items) {
        if (seq !== dupUsageSeq) return null;
        var originals = 0;
        var thumbs = 0;
        var count = 0;
        items.forEach(function (it) {
          if (!it || !it.name) return;
          var meta = it.metadata;
          var size = meta && typeof meta.size === "number" ? meta.size : 0;
          if (!size) return;
          count++;
          if (/\.thumb\.(jpg|jpeg|png|webp)$/i.test(it.name)) thumbs += size;
          else originals += size;
        });
        if (!count) throw new Error("저장소 목록이 비어 있어요");
        return { total: originals + thumbs, originals: originals, thumbs: thumbs, count: count, source: "storage" };
      })
      .catch(function (err) {
        if (seq !== dupUsageSeq) return null;
        console.warn("저장소 용량을 불러오지 못해 사진 크기 기록으로 계산해요", err);
        var sum = 0;
        state.photos.forEach(function (p) {
          if (typeof p.fileSize === "number" && isFinite(p.fileSize)) sum += p.fileSize;
        });
        return { total: sum, originals: sum, thumbs: null, count: state.photos.length, source: "db" };
      });
  }

  function renderUsageBox() {
    if (!els.usageValue) return;
    var u = dupUsage;
    if (!u) {
      els.usageValue.textContent = "사용량 확인 중...";
      els.usagePct.textContent = "";
      els.usageFill.style.width = "0%";
      els.usageFill.classList.remove("is-high");
      els.usageBar.setAttribute("aria-valuenow", "0");
      els.usageBreak.textContent = "";
      return;
    }
    var pct = Math.min(100, (u.total / FREE_STORAGE_BYTES) * 100);
    els.usageValue.textContent = "사용 중 " + formatStorageMb(u.total) + " / 1 GB";
    els.usagePct.textContent = pct.toFixed(1) + "%";
    els.usageFill.style.width = Math.max(pct, 1) + "%";
    els.usageFill.classList.toggle("is-high", pct >= 85);
    els.usageBar.setAttribute("aria-valuenow", String(Math.round(pct)));
    var parts = ["원본 " + formatStorageMb(u.originals)];
    if (u.thumbs !== null) parts.push("썸네일 " + formatStorageMb(u.thumbs));
    parts.push("남은 용량 " + formatStorageMb(Math.max(0, FREE_STORAGE_BYTES - u.total)));
    var note =
      u.source === "db"
        ? " (저장소 목록을 불러오지 못해 사진 크기 기록으로 계산했어요)"
        : " (파일 " + u.count + "개 기준)";
    els.usageBreak.textContent = parts.join(" · ") + note;
  }

  /* ---------- 중복 사진 정리 ---------- */

  function computeDuplicateGroups() {
    var byTitle = {};
    var bySize = {};
    state.photos.forEach(function (p) {
      var tk = normalize(p.title);
      if (tk) {
        if (!byTitle[tk]) byTitle[tk] = [];
        byTitle[tk].push(p);
      }
      var sz = Number(p.fileSize);
      if (sz > 0 && isFinite(sz)) {
        if (!bySize[sz]) bySize[sz] = [];
        bySize[sz].push(p);
      }
    });

    function sortMembers(list) {
      return list.slice().sort(function (a, b) {
        var ca = String(a.createdAt || "");
        var cb = String(b.createdAt || "");
        if (ca !== cb) return ca < cb ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : 1;
      });
    }
    function signature(list) {
      return list
        .map(function (p) {
          return p.id;
        })
        .sort()
        .join("|");
    }

    var groups = [];
    var seenSets = {};
    Object.keys(byTitle).forEach(function (key) {
      if (byTitle[key].length < 2) return;
      var members = sortMembers(byTitle[key]);
      var sig = signature(members);
      var sizeSet = {};
      members.forEach(function (p) {
        sizeSet[Number(p.fileSize)] = true;
      });
      var sameSize = Object.keys(sizeSet).length === 1 && Number(members[0].fileSize) > 0;
      groups.push({
        key: "title:" + key,
        kind: "title",
        badge: sameSize ? "같은 이름 + 같은 용량" : "같은 이름",
        name: "\u201c" + String(members[0].title || "").trim() + "\u201d",
        photos: members
      });
      seenSets[sig] = true;
    });
    Object.keys(bySize).forEach(function (szKey) {
      if (bySize[szKey].length < 2) return;
      var members = sortMembers(bySize[szKey]);
      var sig = signature(members);
      if (seenSets[sig]) return; // 이름 묶음과 완전히 같은 사진이면 한 번만 보여줘요
      groups.push({
        key: "size:" + szKey,
        kind: "size",
        badge: "같은 용량",
        name: formatFileSize(Number(szKey)),
        photos: members
      });
    });
    groups.sort(function (a, b) {
      if (b.photos.length !== a.photos.length) return b.photos.length - a.photos.length;
      if (a.kind !== b.kind) return a.kind === "title" ? -1 : 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    });
    return groups;
  }

  function buildDupItem(photo, isFirst) {
    var row = document.createElement("label");
    row.className = "dupitem" + (dupSel[photo.id] ? " is-checked" : "");
    row.dataset.dupRow = photo.id;

    var cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!dupSel[photo.id];
    cb.dataset.dupId = photo.id;
    cb.setAttribute(
      "aria-label",
      photo.title + " " + formatShortDate(photo.date) + " 삭제 대상으로 선택"
    );

    var thumb = document.createElement("span");
    thumb.className = "dupitem__thumb";
    if (photo.thumbUrl) {
      var img = document.createElement("img");
      img.src = photo.thumbUrl;
      img.alt = photo.title + " 사진";
      img.loading = "lazy";
      thumb.appendChild(img);
    }

    var body = document.createElement("span");
    body.className = "dupitem__body";
    var title = document.createElement("span");
    title.className = "dupitem__title";
    title.textContent = photo.title;
    var meta = document.createElement("span");
    meta.className = "dupitem__meta";
    var bits = [
      formatShortDate(photo.date) || "날짜 미상",
      formatFileSize(Number(photo.fileSize)) || "용량 미상"
    ];
    var created = createdAtLabel(photo.createdAt);
    if (created) bits.push("등록 " + created);
    meta.textContent = bits.join(" · ");
    body.appendChild(title);
    body.appendChild(meta);

    row.appendChild(cb);
    row.appendChild(thumb);
    row.appendChild(body);
    if (isFirst) {
      var keep = document.createElement("span");
      keep.className = "dupitem__keep";
      keep.textContent = "최초 · 남기기 추천";
      row.appendChild(keep);
    }
    return row;
  }

  function renderDupCleanModal() {
    dupGroups = computeDuplicateGroups();
    var groups = dupGroups;
    var suspectCount = 0;
    groups.forEach(function (g) {
      suspectCount += g.photos.length;
    });

    els.dupGroups.innerHTML = "";
    if (!groups.length) {
      els.dupSummary.textContent = "중복 의심 그룹 0개 · 같은 이름이나 같은 파일 용량의 사진이 없어요";
      var empty = document.createElement("div");
      empty.className = "dupc__empty";
      empty.textContent = "중복 의심 사진이 없어요 ✨ 같은 이름이나 같은 파일 용량의 사진이 생기면 여기에 모여요.";
      els.dupGroups.appendChild(empty);
    } else {
      els.dupSummary.textContent =
        "중복 의심 그룹 " + groups.length + "개 · 사진 " + suspectCount + "장 (같은 이름·같은 파일 용량)";
      var needThumbs = [];
      groups.forEach(function (group) {
        var card = document.createElement("section");
        card.className = "dupgroup";
        card.setAttribute("aria-label", group.badge + " " + group.name);

        var head = document.createElement("div");
        head.className = "dupgroup__head";
        var badge = document.createElement("span");
        badge.className = "dupgroup__badge" + (group.kind === "size" ? " dupgroup__badge--size" : "");
        badge.textContent = group.badge;
        var name = document.createElement("span");
        name.className = "dupgroup__name";
        name.textContent = group.name;
        var cnt = document.createElement("span");
        cnt.className = "dupgroup__count";
        cnt.textContent = group.photos.length + "장";
        head.appendChild(badge);
        head.appendChild(name);
        head.appendChild(cnt);
        card.appendChild(head);

        var items = document.createElement("div");
        items.className = "dupgroup__items";
        group.photos.forEach(function (photo, idx) {
          items.appendChild(buildDupItem(photo, idx === 0));
          if (!photo.thumbUrl) needThumbs.push(photo);
        });
        card.appendChild(items);
        els.dupGroups.appendChild(card);
      });
      if (needThumbs.length) {
        ensureThumbUrls(needThumbs)
          .then(function () {
            if (els.dupCleanModal.hidden) return;
            var gotAny = needThumbs.some(function (p) {
              return !!p.thumbUrl;
            });
            if (gotAny) renderDupCleanModal();
          })
          .catch(function () {});
      }
    }
    els.dupAutoSelectBtn.disabled = !groups.length;
    updateDupSelectionUi();
  }

  function updateDupSelectionUi() {
    if (!els.dupSelectedText) return;
    var count = 0;
    var bytes = 0;
    state.photos.forEach(function (p) {
      if (dupSel[p.id]) {
        count++;
        var sz = Number(p.fileSize);
        if (sz > 0 && isFinite(sz)) bytes += sz;
      }
    });
    els.dupSelectedText.textContent = count
      ? count + "장 선택됨 · 약 " + formatFileSize(bytes) + " 비워져요"
      : "삭제할 사진을 체크해 주세요";
    els.dupDeleteBtn.disabled = count === 0;
    els.dupClearBtn.disabled = count === 0;
    var rows = els.dupGroups.querySelectorAll("[data-dup-row]");
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var on = !!dupSel[row.dataset.dupRow];
      row.classList.toggle("is-checked", on);
      var box = row.querySelector('input[type="checkbox"]');
      if (box) box.checked = on;
    }
  }

  function openDupCleanModal() {
    if (!state.user || !sb) return;
    dupSel = {};
    dupUsage = null;
    els.dupCleanModal.hidden = false;
    syncBodyLock();
    renderUsageBox();
    renderDupCleanModal();
    loadStorageUsage().then(function (u) {
      if (!u) return;
      dupUsage = u;
      if (!els.dupCleanModal.hidden) renderUsageBox();
    });
    window.setTimeout(function () {
      try {
        els.dupCleanPanel.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }, 60);
  }

  function closeDupCleanModal(force) {
    if (els.dupCleanModal.hidden) return;
    els.dupCleanModal.hidden = true;
    dupSel = {};
    syncBodyLock();
  }

  function autoSelectDuplicates() {
    dupSel = {};
    dupGroups.forEach(function (group) {
      group.photos.slice(1).forEach(function (p) {
        dupSel[p.id] = true;
      });
    });
    updateDupSelectionUi();
    var n = Object.keys(dupSel).length;
    if (n) showToast("✅ 중복본 " + n + "장을 골랐어요. 확인 후 삭제해 주세요");
  }

  function clearDupSelection() {
    dupSel = {};
    updateDupSelectionUi();
  }

  function requestDupDelete() {
    var photos = state.photos.filter(function (p) {
      return !!dupSel[p.id];
    });
    if (!photos.length) return;
    var bytes = 0;
    photos.forEach(function (p) {
      var sz = Number(p.fileSize);
      if (sz > 0 && isFinite(sz)) bytes += sz;
    });
    openConfirmModal({
      title: "중복 의심 사진 " + photos.length + "장을 삭제할까요?",
      text:
        "선택한 " + photos.length + "장의 원본·썸네일 파일과 기록이 함께 지워져요. 약 " +
        formatFileSize(bytes) + "가 비워지고, 되돌릴 수 없어요.",
      okLabel: "삭제하기",
      action: function () {
        return deletePhotos(photos)
          .then(function () {
            photos.forEach(function (p) {
              delete dupSel[p.id];
            });
            showToast("🗑️ " + photos.length + "장을 정리했어요");
            return loadPhotos();
          })
          .then(function () {
            if (els.dupCleanModal.hidden) return;
            dupUsage = null;
            renderUsageBox();
            renderDupCleanModal();
            return loadStorageUsage().then(function (u) {
              if (!u) return;
              dupUsage = u;
              if (!els.dupCleanModal.hidden) renderUsageBox();
            });
          });
      }
    });
  }

  /* ---------- 이맘때의 추억 (오늘 월·일 기준 ±7일, 올해 이전 사진) ---------- */

  function dayOfYearNoYear(month, day) {
    // 윤년(2024) 기준으로 월·일만 같은 날짜의 일수 차이
    return Math.round((Date.UTC(2024, month - 1, day) - Date.UTC(2024, 0, 1)) / 86400000);
  }

  function getOnThisDayPhotos() {
    var today = parseDate(todayLocalDate());
    if (!today) return [];
    var todayDoy = dayOfYearNoYear(today.m, today.d);
    var YEAR_DAYS = 366;
    var list = state.photos.filter(function (p) {
      var d = parseDate(p.date);
      if (!d || d.y >= today.y) return false;
      var doy = dayOfYearNoYear(d.m, d.d);
      var diff = Math.abs(doy - todayDoy);
      diff = Math.min(diff, YEAR_DAYS - diff);
      return diff <= ON_THIS_DAY_WINDOW_DAYS;
    });
    list.sort(function (a, b) {
      var diff = sortValue(a) - sortValue(b);
      if (diff !== 0) return diff;
      var ca = String(a.createdAt || "");
      var cb = String(b.createdAt || "");
      return ca < cb ? -1 : ca > cb ? 1 : 0;
    });
    return list;
  }

  function onThisDayWindowLabel() {
    var t = new Date();
    var a = new Date(t.getFullYear(), t.getMonth(), t.getDate() - ON_THIS_DAY_WINDOW_DAYS);
    var b = new Date(t.getFullYear(), t.getMonth(), t.getDate() + ON_THIS_DAY_WINDOW_DAYS);
    return a.getMonth() + 1 + "월 " + a.getDate() + "일 ~ " + (b.getMonth() + 1) + "월 " + b.getDate() + "일";
  }

  function updateOnThisDayData() {
    var list = getOnThisDayPhotos();
    odList = list;
    var ids = {};
    list.forEach(function (p) {
      ids[p.id] = true;
    });
    state.otdIds = ids;
    state.otdCount = list.length;
    if (!list.length && state.onThisDay) state.onThisDay = false;
    if (!els.odBanner) return;
    if (!list.length) {
      els.odBanner.hidden = true;
      els.odBtn.textContent = "📅 이맘때";
      els.odBtn.classList.remove("has-count");
      return;
    }
    els.odBanner.hidden = false;
    els.odBannerTitle.textContent = "이맘때의 추억 " + list.length + "장";
    els.odBannerSub.textContent = onThisDayWindowLabel() + " · 올해 이전 사진";
    els.onThisDayFilterBtn.textContent = state.onThisDay ? "전체 보기" : "모아 보기";
    els.onThisDayFilterBtn.setAttribute("aria-pressed", state.onThisDay ? "true" : "false");
    els.odBtn.textContent = "📅 이맘때 " + list.length;
    els.odBtn.classList.add("has-count");
  }

  function applyOnThisDayFilter() {
    state.category = ALL_LABEL;
    state.query = "";
    state.year = "";
    state.month = "";
    state.person = "";
    state.region = "";
    els.searchInput.value = "";
    state.onThisDay = true;
    if (state.viewMode === "map") setViewMode("grid");
    updateTabSelection();
    renderFilterControls();
    refreshView();
    try {
      els.odBanner.scrollIntoView({ behavior: "smooth", block: "center" });
    } catch (e) {
      /* ignore */
    }
  }

  function renderOnThisDayModal() {
    var today = parseDate(todayLocalDate());
    var todayLabel = today ? today.m + "월 " + today.d + "일" : "오늘";
    var count = odList.length;
    els.odLead.textContent = count
      ? "오늘 " +
        todayLabel +
        " 기준 · " +
        onThisDayWindowLabel() +
        "에 찍은 올해 이전 사진 " +
        count +
        "장이에요."
      : "오늘 " +
        todayLabel +
        " 기준 · " +
        onThisDayWindowLabel() +
        "에 찍은 올해 이전 사진을 모아 보여줘요.";
    els.odGrid.innerHTML = "";
    if (!count) {
      var empty = document.createElement("div");
      empty.className = "od__empty";
      empty.textContent = "아직 이맘때 찍은 사진이 없어요. 사진이 쌓이면 내년부터 여기서 모아볼 수 있어요 🙂";
      els.odGrid.appendChild(empty);
    } else {
      var maxCells = 18;
      odList.slice(0, maxCells).forEach(function (p) {
        var cell = document.createElement("div");
        cell.className = "od__cell";
        var img = document.createElement("img");
        img.alt = p.title + " 사진";
        img.loading = "lazy";
        if (p.thumbUrl) img.src = p.thumbUrl;
        var cap = document.createElement("span");
        cap.textContent = formatShortDate(p.date);
        cell.appendChild(img);
        cell.appendChild(cap);
        els.odGrid.appendChild(cell);
      });
      if (count > maxCells) {
        var more = document.createElement("div");
        more.className = "od__cell";
        var moreText = document.createElement("span");
        moreText.textContent = "+" + (count - maxCells) + "장 더";
        more.appendChild(moreText);
        els.odGrid.appendChild(more);
      }
    }
    els.odFilterBtn.disabled = !count;
    els.odPlayBtn.disabled = !count;
  }

  function openOnThisDayModal() {
    if (!state.user) return;
    odList = getOnThisDayPhotos();
    renderOnThisDayModal();
    els.onThisDayModal.hidden = false;
    syncBodyLock();
    window.setTimeout(function () {
      try {
        els.odPanel.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }, 60);
    var need = odList.filter(function (p) {
      return !p.thumbUrl;
    });
    if (need.length) {
      ensureThumbUrls(need)
        .then(function () {
          if (!els.onThisDayModal.hidden) renderOnThisDayModal();
        })
        .catch(function () {});
    }
  }

  function closeOnThisDayModal(force) {
    if (els.onThisDayModal.hidden) return;
    els.onThisDayModal.hidden = true;
    syncBodyLock();
  }

  /* ---------- 추억 슬라이드쇼 ---------- */

  function slideshowTargetPhotos() {
    if (state.selectMode) {
      return state.visible.filter(function (p) {
        return !!state.selected[p.id];
      });
    }
    return state.visible.slice();
  }

  function clearSlideshowTimer() {
    if (slideshowState.timer) {
      window.clearTimeout(slideshowState.timer);
      slideshowState.timer = null;
    }
  }

  function updateSlideshowPlayButton() {
    var st = slideshowState;
    els.ssPlay.textContent = st.playing ? "⏸" : "▶";
    els.ssPlay.setAttribute("aria-label", st.playing ? "일시정지 (Space)" : "재생 (Space)");
    els.ssPlay.setAttribute("aria-pressed", st.playing ? "true" : "false");
  }

  function updateSlideshowProgress() {
    var st = slideshowState;
    var bar = els.ssProgressBar;
    bar.style.transition = "none";
    bar.style.width = "0%";
    if (els.slideshow.hidden || !st.playing || st.list.length < 2) return;
    void bar.offsetWidth; // 재시작을 위해 강제 리플로우
    bar.style.transition = "width " + st.speed + "ms linear";
    bar.style.width = "100%";
  }

  function scheduleSlideshow() {
    clearSlideshowTimer();
    var st = slideshowState;
    if (els.slideshow.hidden || !st.playing || st.list.length < 2) return;
    st.timer = window.setTimeout(function () {
      st.timer = null;
      if (els.slideshow.hidden || !st.playing) return;
      showSlideshowSlide(st.index + 1);
      scheduleSlideshow();
    }, st.speed);
  }

  function showSlideshowSlide(index) {
    var st = slideshowState;
    var n = st.list.length;
    if (!n) return;
    index = ((index % n) + n) % n;
    st.index = index;
    var photo = st.list[index];
    var token = ++st.token;

    var nextEl = st.layer === "a" ? els.ssImgB : els.ssImgA;
    var prevEl = st.layer === "a" ? els.ssImgA : els.ssImgB;
    var revealed = false;
    function reveal() {
      if (revealed || token !== st.token) return;
      revealed = true;
      nextEl.classList.add("is-active");
      prevEl.classList.remove("is-active");
      st.layer = st.layer === "a" ? "b" : "a";
    }

    els.ssCounter.textContent = index + 1 + " / " + n + (st.label ? " · " + st.label : "");
    els.ssTitle.textContent = photo.title || "";
    var meta = [];
    if (photo.date) meta.push(formatFullDate(photo.date));
    if (photo.place) meta.push("📍 " + photo.place);
    els.ssMeta.textContent = meta.join("  ·  ");
    var people = photo.people && photo.people.length ? "👤 " + photo.people.join(", ") : "";
    els.ssPeople.textContent = people;
    els.ssPeople.hidden = !people;
    els.ssImgA.alt = (photo.title || "") + " 사진";
    els.ssImgB.alt = (photo.title || "") + " 사진";

    nextEl.classList.remove("is-active");
    nextEl.removeAttribute("src");
    nextEl.onload = reveal;
    nextEl.onerror = reveal;

    if (photo.thumbUrl) {
      nextEl.src = photo.thumbUrl;
      if (nextEl.complete && nextEl.naturalWidth) reveal();
    }

    ensureFullUrl(photo)
      .then(function (fullUrl) {
        if (token !== st.token || !fullUrl) return;
        var pre = new Image();
        pre.onload = function () {
          if (token !== st.token) return;
          if (nextEl.src !== fullUrl) nextEl.src = fullUrl;
          reveal();
        };
        pre.src = fullUrl;
      })
      .catch(function () {});

    // 느린 연결에서도 멈춰 보이지 않게
    window.setTimeout(reveal, 3800);

    // 다음 사진 미리 불러오기
    if (n > 1) {
      var nextPhoto = st.list[(index + 1) % n];
      if (nextPhoto) {
        if (!nextPhoto.thumbUrl) ensureThumbUrls([nextPhoto]).catch(function () {});
        ensureFullUrls([nextPhoto])
          .then(function () {
            if (nextPhoto.fullUrl && token === st.token) {
              var pre2 = new Image();
              pre2.src = nextPhoto.fullUrl;
            }
          })
          .catch(function () {});
      }
    }
    updateSlideshowProgress();
  }

  function startSlideshow(list, label) {
    list = (list || []).filter(Boolean);
    if (!list.length) {
      showToast("🎞️ 재생할 사진이 없어요");
      return;
    }
    var st = slideshowState;
    clearSlideshowTimer();
    st.list = list.slice();
    st.index = 0;
    st.playing = true;
    st.label = label || "";
    st.layer = "a";
    st.token++;
    st.lastFocus = document.activeElement;
    els.ssImgA.classList.remove("is-active");
    els.ssImgB.classList.remove("is-active");
    els.ssImgA.removeAttribute("src");
    els.ssImgB.removeAttribute("src");
    els.ssSpeed.value = String(st.speed);
    els.slideshow.hidden = false;
    syncBodyLock();
    updateSlideshowPlayButton();
    showSlideshowSlide(0);
    scheduleSlideshow();
    try {
      els.ssClose.focus({ preventScroll: true });
    } catch (e) {
      /* ignore */
    }
  }

  function closeSlideshow(silent) {
    var st = slideshowState;
    clearSlideshowTimer();
    if (els.slideshow.hidden) return;
    els.slideshow.hidden = true;
    st.token++;
    st.playing = false;
    els.ssProgressBar.style.transition = "none";
    els.ssProgressBar.style.width = "0%";
    syncBodyLock();
    if (!silent && st.lastFocus && typeof st.lastFocus.focus === "function") {
      try {
        st.lastFocus.focus({ preventScroll: true });
      } catch (e) {
        /* ignore */
      }
    }
    st.lastFocus = null;
  }

  function toggleSlideshowPlay() {
    var st = slideshowState;
    st.playing = !st.playing;
    updateSlideshowPlayButton();
    if (st.playing) {
      updateSlideshowProgress();
      scheduleSlideshow();
    } else {
      clearSlideshowTimer();
      els.ssProgressBar.style.transition = "none";
      els.ssProgressBar.style.width = "0%";
    }
  }

  function stepSlideshow(delta) {
    var st = slideshowState;
    if (!st.list.length) return;
    showSlideshowSlide(st.index + delta);
    if (st.playing) scheduleSlideshow();
  }

  function setSlideshowSpeed(ms) {
    var st = slideshowState;
    if ([3000, 5000, 8000].indexOf(ms) === -1) return;
    st.speed = ms;
    if (st.playing) {
      updateSlideshowProgress();
      scheduleSlideshow();
    }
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
      selectModeBtn: $("selectModeBtn"),
      mapModeBtn: $("mapModeBtn"),
      slideshowBtn: $("slideshowBtn"),
      onThisDayBtn: $("onThisDayBtn"),
      odBtn: $("onThisDayBtn"),
      dupCleanBtn: $("dupCleanBtn"),
      odBanner: $("onThisDayBanner"),
      odBannerTitle: $("onThisDayBannerTitle"),
      odBannerSub: $("onThisDayBannerSub"),
      onThisDayFilterBtn: $("onThisDayFilterBtn"),
      onThisDayPlayBtn: $("onThisDayPlayBtn"),
      filterBar: $("filterBar"),
      yearSelect: $("yearSelect"),
      monthSelect: $("monthSelect"),
      regionGroup: $("regionGroup"),
      regionSelect: $("regionSelect"),
      regionHint: $("regionHint"),
      peopleGroup: $("peopleGroup"),
      peopleFilter: $("peopleFilter"),
      optimizeOpenBtn: $("optimizeOpenBtn"),
      mapView: $("mapView"),
      mapRegions: $("mapRegions"),
      mapNote: $("mapNote"),
      mapCanvas: $("mapCanvas"),
      selBar: $("selBar"),
      selCount: $("selCount"),
      selAllBtn: $("selAllBtn"),
      selClearBtn: $("selClearBtn"),
      selEditBtn: $("selEditBtn"),
      selDeleteBtn: $("selDeleteBtn"),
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
      lbPeople: $("lbPeople"),
      lbEdit: $("lbEdit"),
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
      uploadPeople: $("uploadPeople"),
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
      editModal: $("editModal"),
      editPanel: $("editPanel"),
      editClose: $("editClose"),
      editTitle: $("editTitle"),
      editSub: $("editSub"),
      editForm: $("editForm"),
      editCategory: $("editCategory"),
      editDate: $("editDate"),
      editDateHint: $("editDateHint"),
      editTitleWrap: $("editTitleWrap"),
      editTitleInput: $("editTitleInput"),
      editPlace: $("editPlace"),
      editPlaceQuery: $("editPlaceQuery"),
      editPlaceSearchBtn: $("editPlaceSearchBtn"),
      editPlaceResults: $("editPlaceResults"),
      editCoords: $("editCoords"),
      editPeopleMode: $("editPeopleMode"),
      editPeople: $("editPeople"),
      editPeopleHint: $("editPeopleHint"),
      editMemoWrap: $("editMemoWrap"),
      editMemo: $("editMemo"),
      editError: $("editError"),
      editCancel: $("editCancel"),
      editSave: $("editSave"),
      confirmModal: $("confirmModal"),
      confirmPanel: $("confirmPanel"),
      confirmTitle: $("confirmTitle"),
      confirmText: $("confirmText"),
      confirmError: $("confirmError"),
      confirmCancel: $("confirmCancel"),
      confirmOk: $("confirmOk"),
      optimizeModal: $("optimizeModal"),
      optimizePanel: $("optimizePanel"),
      optimizeClose: $("optimizeClose"),
      optimizeLead: $("optimizeLead"),
      optimizeStatus: $("optimizeStatus"),
      optimizeProgress: $("optimizeProgress"),
      optimizeProgressBar: $("optimizeProgressBar"),
      optimizeStatusText: $("optimizeStatusText"),
      optimizeError: $("optimizeError"),
      optimizeStart: $("optimizeStart"),
      optimizeStop: $("optimizeStop"),
      dupCleanModal: $("dupCleanModal"),
      dupCleanPanel: $("dupCleanPanel"),
      dupCleanClose: $("dupCleanClose"),
      usageValue: $("usageValue"),
      usagePct: $("usagePct"),
      usageBar: $("usageBar"),
      usageFill: $("usageFill"),
      usageBreak: $("usageBreak"),
      dupSummary: $("dupSummary"),
      dupAutoSelectBtn: $("dupAutoSelectBtn"),
      dupClearBtn: $("dupClearBtn"),
      dupGroups: $("dupGroups"),
      dupSelectedText: $("dupSelectedText"),
      dupDeleteBtn: $("dupDeleteBtn"),
      onThisDayModal: $("onThisDayModal"),
      odPanel: $("odPanel"),
      odClose: $("odClose"),
      odLead: $("odLead"),
      odGrid: $("odGrid"),
      odFilterBtn: $("odFilterBtn"),
      odPlayBtn: $("odPlayBtn"),
      slideshow: $("slideshow"),
      ssCounter: $("ssCounter"),
      ssPrev: $("ssPrev"),
      ssPlay: $("ssPlay"),
      ssNext: $("ssNext"),
      ssSpeed: $("ssSpeed"),
      ssClose: $("ssClose"),
      ssImgA: $("ssImgA"),
      ssImgB: $("ssImgB"),
      ssProgressBar: $("ssProgressBar"),
      ssTitle: $("ssTitle"),
      ssMeta: $("ssMeta"),
      ssPeople: $("ssPeople"),
      toast: $("toast")
    };
  }

  function init() {
    cacheEls();
    dropzoneDefaultHtml = els.dropzoneText.innerHTML;
    els.loginEmail.value = DEFAULT_EMAIL;
    els.uploadTakenDate.value = "";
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
