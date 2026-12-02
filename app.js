'use strict';

/* ---------- 저장소 ---------- */
const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 저장 불가 환경 무시 */ }
  },
};

const settings = Object.assign({ apiKey: '', autoplay: true }, store.get('tv.settings', {}));
let history = store.get('tv.history', []);   // [{id,title,author,t,d,at}]
let saved = store.get('tv.saved', []);       // [{id,title,author}]

const $ = (s) => document.querySelector(s);

/* ---------- 유틸 ---------- */
const thumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`;
};
const fmtViews = (n) => {
  if (!n || n < 0) return '';
  if (n >= 1e8) return `조회수 ${(n / 1e8).toFixed(1)}억회`;
  if (n >= 1e4) return `조회수 ${(n / 1e4).toFixed(n >= 1e5 ? 0 : 1)}만회`;
  return `조회수 ${n.toLocaleString('ko-KR')}회`;
};
const decodeHtml = (s) => { const t = document.createElement('textarea'); t.innerHTML = s || ''; return t.value; };

function toast(msg) {
  const el = document.createElement('div');
  el.className = 'toast'; el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2600);
}

/** 입력이 유튜브 주소/ID면 {id, list, start} 반환 (공유 기능 대응용) */
function parseYouTube(input) {
  input = (input || '').trim();
  if (/^[\w-]{11}$/.test(input)) return { id: input };
  let url;
  try { url = new URL(input.includes('://') ? input : `https://${input}`); } catch { return null; }
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  let id = null;
  if (host === 'youtu.be') id = url.pathname.slice(1, 12);
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = url.searchParams.get('v');
    const m = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/);
    if (!id && m) id = m[1];
  } else return null;
  const list = url.searchParams.get('list');
  const t = url.searchParams.get('t') || url.searchParams.get('start');
  let start = 0;
  if (t) {
    const mm = String(t).match(/(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?/);
    start = mm ? (+mm[1] || 0) * 3600 + (+mm[2] || 0) * 60 + (+mm[3] || 0) : 0;
  }
  if (!id && !list) return null;
  return { id, list, start };
}

async function fetchJSON(url, ms = 7000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/* ---------- 검색 공급자 ---------- */
// 공개 인스턴스들은 수시로 바뀌므로 여러 곳을 차례로 시도하고, 성공한 곳을 기억합니다.
const PIPED = [
  'https://pipedapi.kavin.rocks',
  'https://api.piped.private.coffee',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.reallyaweso.me',
];
const INVIDIOUS = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yewtu.be',
  'https://invidious.f5.si',
  'https://iv.melmac.space',
];

const providers = {
  async youtube(q, page) {
    const u = new URL('https://www.googleapis.com/youtube/v3/search');
    Object.entries({
      part: 'snippet', type: 'video', maxResults: 24, q, key: settings.apiKey,
      regionCode: 'KR', relevanceLanguage: 'ko', safeSearch: 'moderate',
      videoEmbeddable: 'true', videoSyndicated: 'true', // 앱 안에서 재생 가능한 영상만
    }).forEach(([k, v]) => u.searchParams.set(k, v));
    if (page) u.searchParams.set('pageToken', page);
    const data = await fetchJSON(u, 9000);
    return {
      next: data.nextPageToken || null,
      items: (data.items || []).filter((x) => x.id?.videoId).map((x) => ({
        id: x.id.videoId,
        title: decodeHtml(x.snippet.title),
        author: decodeHtml(x.snippet.channelTitle),
        img: x.snippet.thumbnails?.medium?.url,
      })),
    };
  },
  async piped(q, page, base) {
    const url = page
      ? `${base}/nextpage/search?q=${encodeURIComponent(q)}&filter=videos&nextpage=${encodeURIComponent(page)}`
      : `${base}/search?q=${encodeURIComponent(q)}&filter=videos`;
    const data = await fetchJSON(url);
    const items = (data.items || []).filter((x) => x.url?.includes('watch?v=')).map((x) => ({
      id: x.url.split('v=')[1].slice(0, 11),
      title: x.title, author: x.uploaderName, dur: x.duration, views: x.views,
    }));
    if (!items.length && !page) throw new Error('empty');
    return { next: data.nextpage || null, items };
  },
  async invidious(q, page, base) {
    const p = page || 1;
    const data = await fetchJSON(`${base}/api/v1/search?q=${encodeURIComponent(q)}&type=video&region=KR&page=${p}`);
    const items = (Array.isArray(data) ? data : []).filter((x) => x.type === 'video').map((x) => ({
      id: x.videoId, title: x.title, author: x.author, dur: x.lengthSeconds, views: x.viewCount,
    }));
    if (!items.length && p === 1) throw new Error('empty');
    return { next: items.length ? p + 1 : null, items };
  },
};

function candidates() {
  const list = [];
  if (settings.apiKey) list.push({ kind: 'youtube' });
  PIPED.forEach((base) => list.push({ kind: 'piped', base }));
  INVIDIOUS.forEach((base) => list.push({ kind: 'invidious', base }));
  const last = store.get('tv.lastProvider', null);
  if (last) {
    const i = list.findIndex((c) => c.kind === last.kind && c.base === last.base);
    if (i > 0 && !(settings.apiKey && list[0].kind === 'youtube')) list.unshift(list.splice(i, 1)[0]);
  }
  return list;
}

async function runSearch(q, cursor) {
  // 이어보기(더 보기)는 같은 공급자를 사용
  if (cursor) return { ...(await providers[cursor.p.kind](q, cursor.next, cursor.p.base)), p: cursor.p };
  let lastErr;
  for (const p of candidates()) {
    try {
      const r = await providers[p.kind](q, null, p.base);
      store.set('tv.lastProvider', p);
      return { ...r, p };
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('검색 실패');
}

/* ---------- 화면: 카드 ---------- */
function makeCard(v, { onRemove, progress } = {}) {
  const node = $('#cardTpl').content.firstElementChild.cloneNode(true);
  const img = node.querySelector('img');
  img.src = v.img || thumb(v.id);
  img.onerror = () => { if (img.src !== thumb(v.id)) img.src = thumb(v.id); };
  node.querySelector('h3').textContent = v.title || '제목 불러오는 중…';
  node.querySelector('p').textContent = [v.author, fmtViews(v.views)].filter(Boolean).join(' · ');
  if (v.dur) {
    const d = document.createElement('span'); d.className = 'dur'; d.textContent = fmtTime(v.dur);
    node.querySelector('.thumb').appendChild(d);
  }
  const bar = node.querySelector('.progress');
  if (progress) bar.firstElementChild.style.width = `${Math.min(100, progress * 100)}%`;
  else bar.remove();
  node.querySelector('.thumb').onclick = () => play(v);
  const rm = node.querySelector('.remove');
  if (onRemove) rm.onclick = (e) => { e.stopPropagation(); onRemove(v); };
  else rm.remove();
  return node;
}

function renderLibrary() {
  const h = $('#history'); h.replaceChildren();
  history.slice(0, 24).forEach((v) => h.appendChild(makeCard(v, {
    progress: v.d ? v.t / v.d : 0,
    onRemove: (x) => { history = history.filter((y) => y.id !== x.id); store.set('tv.history', history); renderLibrary(); },
  })));
  const s = $('#saved'); s.replaceChildren();
  saved.forEach((v) => s.appendChild(makeCard(v, {
    onRemove: (x) => { saved = saved.filter((y) => y.id !== x.id); store.set('tv.saved', saved); renderLibrary(); updateSaveBtn(); },
  })));
}

/* ---------- 검색 화면 ---------- */
let searchState = null; // {q, cursor}
let searchSeq = 0;

async function search(q, { append = false } = {}) {
  q = q.trim();
  if (!q) return;
  const seq = ++searchSeq;
  const status = $('#resultsStatus');
  $('#resultsSection').hidden = false;
  $('#resultsTitle').textContent = `“${q}” 검색 결과`;
  if (!append) { $('#results').replaceChildren(); searchState = { q }; }
  $('#moreBtn').hidden = true;
  status.innerHTML = '<span class="spinner"></span>불러오는 중…';
  document.querySelectorAll('#chips button').forEach((b) => b.classList.toggle('active', b.dataset.q === q));
  try {
    const r = await runSearch(q, append ? searchState.cursor : null);
    if (seq !== searchSeq) return;
    const seen = new Set([...$('#results').children].map((c) => c.dataset.id));
    r.items.forEach((v) => {
      if (seen.has(v.id)) return;
      const c = makeCard(v); c.dataset.id = v.id; $('#results').appendChild(c);
    });
    searchState.cursor = r.next ? { p: r.p, next: r.next } : null;
    $('#moreBtn').hidden = !r.next;
    status.textContent = r.items.length || append ? '' : '검색 결과가 없어요.';
  } catch (e) {
    if (seq !== searchSeq) return;
    status.textContent = settings.apiKey
      ? '검색에 실패했어요. API 키가 맞는지 설정에서 확인해 주세요.'
      : '검색 서버가 모두 응답하지 않아요. 잠시 후 다시 시도하거나, 설정(⚙)에서 YouTube API 키를 넣어주세요.';
  }
}

// 첫 주제가 홈 피드. 공식 뮤직비디오는 외부 재생을 막은 경우가 많아 음악은 뒤로 뺌
const TOPICS = ['예능 하이라이트', '뉴스', '게임', '먹방', '코미디', '스포츠 하이라이트', '과학', '여행 브이로그', '요리', '공부할 때 듣는 음악'];

/* ---------- 플레이어 ---------- */
let player = null;
let current = null;
let apiReady = null;

function loadYTApi() {
  if (apiReady) return apiReady;
  apiReady = new Promise((resolve, reject) => {
    if (window.YT?.Player) return resolve();
    window.onYouTubeIframeAPIReady = resolve;
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => reject(new Error('api-load'));
    setTimeout(() => reject(new Error('api-timeout')), 8000);
    document.head.appendChild(s);
  }).catch((e) => { apiReady = null; throw e; });
  return apiReady;
}

async function play(v, start) {
  if (!v.id) return;
  const prev = history.find((h) => h.id === v.id);
  if (start == null) start = prev && prev.d && prev.t < prev.d - 15 ? prev.t : 0;
  current = { id: v.id, title: v.title || prev?.title || '', author: v.author || prev?.author || '' };
  $('#playerSection').hidden = false;
  $('#nowTitle').textContent = current.title || '불러오는 중…';
  $('#nowAuthor').textContent = current.author;
  document.title = current.title ? `${current.title} - Tube Viewer` : 'Tube Viewer';
  updateSaveBtn();
  $('#playerError').hidden = true;
  $('#simpleHint').hidden = true;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  const url = new URL(location.href);
  url.searchParams.set('v', v.id);
  history_replace(url);

  const token = ++playSeq;
  clearTimeout(readyTimer);
  try {
    await loadYTApi();
  } catch {
    // 플레이어 스크립트가 막히거나 느리면 기본 임베드로 바로 재생
    if (token === playSeq) simpleEmbed(v.id, start);
    return;
  }
  if (token !== playSeq) return;
  // origin/widget_referrer 가 없으면 유튜브가 재생을 거부하는 경우가 있음 (오류 153)
  const vars = {
    start: Math.floor(start), rel: 0, playsinline: 1, autoplay: settings.autoplay ? 1 : 0,
    origin: location.origin, widget_referrer: location.href, enablejsapi: 1,
  };
  if (player && playerReady) {
    settings.autoplay ? player.loadVideoById(v.id, start) : player.cueVideoById(v.id, start);
  } else {
    resetPlayerSlot();
    playerReady = false;
    player = new YT.Player('player', {
      videoId: v.id,
      playerVars: vars,
      events: {
        onReady: () => { playerReady = true; clearTimeout(readyTimer); },
        onStateChange: onState,
        onError: onPlayerError,
      },
    });
    // 10초 안에 플레이어가 준비되지 않으면 (검은 화면) 기본 임베드로 전환
    readyTimer = setTimeout(() => { if (!playerReady && token === playSeq) simpleEmbed(v.id, start); }, 10000);
  }
  recordHistory();
}

let playSeq = 0;
let playerReady = false;
let readyTimer = null;

function resetPlayerSlot() {
  const old = document.getElementById('player');
  const div = document.createElement('div');
  div.id = 'player';
  old.replaceWith(div);
}

/** 자바스크립트 API 없이 기본 유튜브 임베드로 재생 (대체 경로) */
function simpleEmbed(id, start) {
  try { player?.destroy?.(); } catch { /* 무시 */ }
  player = null; playerReady = false;
  resetPlayerSlot();
  const f = document.createElement('iframe');
  f.id = 'player';
  f.src = `https://www.youtube.com/embed/${id}?autoplay=1&rel=0&playsinline=1&start=${Math.floor(start || 0)}`;
  f.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen';
  f.allowFullscreen = true;
  f.referrerPolicy = 'strict-origin-when-cross-origin';
  f.title = 'YouTube video player';
  document.getElementById('player').replaceWith(f);
  $('#simpleHint').hidden = false;
}

const PLAYER_ERRORS = {
  2: '영상 주소가 올바르지 않아요.',
  5: '이 영상은 브라우저 플레이어에서 재생할 수 없어요.',
  100: '삭제됐거나 비공개로 바뀐 영상이에요.',
  101: '영상 주인이 유튜브 밖에서의 재생을 막아둔 영상이에요. (뮤직비디오에 흔해요)',
  150: '영상 주인이 유튜브 밖에서의 재생을 막아둔 영상이에요. (뮤직비디오에 흔해요)',
  153: '유튜브가 재생을 거부했어요. 앱을 새로고침(Ctrl+Shift+R)한 뒤 다시 시도해 주세요.',
};
function onPlayerError(e) {
  showPlayerError(PLAYER_ERRORS[e.data] || `재생 중 문제가 생겼어요. (오류 ${e.data})`);
}
function showPlayerError(msg) {
  $('#playerErrorMsg').textContent = msg;
  $('#playerError').hidden = false;
}

function history_replace(url) {
  try { window.history.replaceState(null, '', url); } catch { /* 무시 */ }
}

function onState() {
  if (!player?.getVideoData) return;
  const d = player.getVideoData();
  if (d && d.video_id === current?.id) {
    if (d.title && !current.title) {
      current.title = d.title; current.author = d.author || current.author;
      $('#nowTitle').textContent = current.title;
      $('#nowAuthor').textContent = current.author;
      document.title = `${current.title} - Tube Viewer`;
    }
    recordHistory();
  }
}

function recordHistory() {
  if (!current) return;
  let t = 0, d = 0;
  try { t = player?.getCurrentTime?.() || 0; d = player?.getDuration?.() || 0; } catch { /* 준비 전 */ }
  const prev = history.find((h) => h.id === current.id) || {};
  const entry = {
    id: current.id,
    title: current.title || prev.title || '',
    author: current.author || prev.author || '',
    t: t || prev.t || 0,
    d: d || prev.d || 0,
    at: Date.now(),
  };
  history = [entry, ...history.filter((h) => h.id !== current.id)].slice(0, 100);
  store.set('tv.history', history);
  const s = saved.find((x) => x.id === current.id);
  if (s && entry.title && !s.title) { s.title = entry.title; s.author = entry.author; store.set('tv.saved', saved); }
}

setInterval(() => {
  if (player?.getPlayerState?.() === 1) { recordHistory(); }
}, 5000);

function closePlayer() {
  recordHistory();
  try { player?.stopVideo?.(); } catch { /* 무시 */ }
  if (!player) resetPlayerSlot(); // 기본 임베드는 요소를 비워서 정지
  current = null;
  $('#playerSection').hidden = true;
  document.body.classList.remove('theater');
  document.title = 'Tube Viewer';
  const url = new URL(location.href); url.searchParams.delete('v'); history_replace(url);
  renderLibrary();
}

function updateSaveBtn() {
  const on = current && saved.some((s) => s.id === current.id);
  $('#saveBtn').textContent = on ? '★ 저장됨' : '☆ 나중에 볼 영상';
}

/* ---------- 이벤트 ---------- */
$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const val = $('#q').value;
  const yt = parseYouTube(val);
  if (yt?.id) { play({ id: yt.id }, yt.start); $('#q').value = ''; return; }
  $('#q').blur();
  search(val);
});
$('#moreBtn').onclick = () => searchState && search(searchState.q, { append: true });
$('#clearResults').onclick = () => {
  $('#resultsSection').hidden = true; searchState = null;
  document.querySelectorAll('#chips button').forEach((b) => b.classList.remove('active'));
};
$('#clearHistory').onclick = () => {
  if (!confirm('시청 기록을 모두 지울까요?')) return;
  history = []; store.set('tv.history', history); renderLibrary();
};
$('#saveBtn').onclick = () => {
  if (!current) return;
  if (saved.some((s) => s.id === current.id)) {
    saved = saved.filter((s) => s.id !== current.id); toast('저장 목록에서 뺐어요');
  } else {
    saved = [{ id: current.id, title: current.title, author: current.author }, ...saved]; toast('나중에 볼 영상에 저장했어요');
  }
  store.set('tv.saved', saved); updateSaveBtn(); renderLibrary();
};
$('#theaterBtn').onclick = () => document.body.classList.toggle('theater');
$('#closeBtn').onclick = closePlayer;
$('#errClose').onclick = closePlayer;
$('#openOnYT2').onclick = () => $('#openOnYT').click();
$('#openOnYT').onclick = () => {
  if (current) window.open(`https://www.youtube.com/watch?v=${current.id}`, '_blank', 'noopener');
};

$('#settingsBtn').onclick = () => {
  $('#apiKey').value = settings.apiKey;
  $('#autoplay').checked = settings.autoplay;
  $('#settings').showModal();
};
$('#saveSettings').onclick = () => {
  settings.apiKey = $('#apiKey').value.trim();
  settings.autoplay = $('#autoplay').checked;
  store.set('tv.settings', settings);
  toast('설정을 저장했어요');
};

document.addEventListener('keydown', (e) => {
  const typing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName);
  if (e.key === '/' && !typing) { e.preventDefault(); $('#q').focus(); $('#q').select(); }
  else if (e.key === 'Escape' && typing) $('#q').blur();
  else if (e.key === 'Escape' && !$('#playerSection').hidden && !$('#settings').open) closePlayer();
  else if ((e.key === 't' || e.key === 'T') && !typing && !$('#playerSection').hidden) document.body.classList.toggle('theater');
});

window.addEventListener('pagehide', recordHistory);

/* ---------- 앱 설치 (PWA) ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); installEvt = e; $('#installBtn').hidden = false;
});
$('#installBtn').onclick = async () => {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice;
  installEvt = null; $('#installBtn').hidden = true;
};
window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; toast('앱이 설치됐어요! 런처에서 Tube Viewer를 찾아보세요'); });

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

/* ---------- 시작 ---------- */
(function init() {
  const chips = $('#chips');
  TOPICS.forEach((t) => {
    const b = document.createElement('button');
    b.className = 'ghost'; b.textContent = t; b.dataset.q = t;
    b.onclick = () => { $('#q').value = ''; search(t); };
    chips.appendChild(b);
  });
  renderLibrary();

  const params = new URLSearchParams(location.search);
  // 다른 앱에서 '공유'로 넘어온 경우 (share_target)
  const shared = [params.get('url'), params.get('text'), params.get('title')].filter(Boolean).join(' ');
  const sharedLink = shared.match(/https?:\/\/\S+/)?.[0];
  const yt = parseYouTube(params.get('v') || sharedLink || '');
  if (yt?.id) play({ id: yt.id }, yt.start);
  else if (params.get('q')) { $('#q').value = params.get('q'); search(params.get('q')); }
  else search(TOPICS[0]); // 홈 화면 피드
})();
