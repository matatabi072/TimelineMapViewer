/*
  TimelineMapViewer - Main
  UI（Leaflet 地図描画、DOM 操作、ワーカー通信、KMZ 画像遅延読込、HTMLサニタイズ、手動編集）。
*/

// ============ 状態 ============
const state = window.state = {
  allFeatures: [],           // 読み込んだ全データ（フィルタ前）
  filteredFeatures: [],      // フィルタ後の全件（表示上限適用前）
  currentShown: [],          // 実際にマップ描画中の配列（表示上限適用後）
  editedCoords: new Map(),   // id -> [lat,lng] （ドラッグ修正）
  deletedIds: new Set(),
  kmzArchives: new Map(),    // id prefix -> JSZip instance
  iconCache: new Map(),      // "kmzId::iconRef" -> objectURL
  worker: null,
  requestSeq: 0,
  pendingRequests: new Map(),
  displayLimit: 5000,        // 一度に描画する既定件数（設定で変更可）
  showAllMode: false,        // 「全て表示」が明示的に指定された状態
  rendering: false,          // チャンク描画中フラグ
  renderAbort: false,        // 描画中止フラグ
  trackSegments: [],         // 時系列軌跡ライン（Worker から受領）
  connectUnknownTime: false, // 時刻なしデータをファイル順で線連結するか
};

const DISPLAY_LIMIT_OPTIONS = [1000, 5000, 10000, 20000];

function loadDisplayLimit() {
  const v = parseInt(localStorage.getItem('tlmv_displayLimit'), 10);
  if (DISPLAY_LIMIT_OPTIONS.includes(v)) state.displayLimit = v;
}
function saveDisplayLimit(v) {
  state.displayLimit = v;
  try { localStorage.setItem('tlmv_displayLimit', String(v)); } catch (_) {}
}

// ============ ワーカー生成（file:// 対応: インラインコードから Blob URL 経由） ============
async function initWorker() {
  // 優先: index.html に埋め込まれたインラインコードから起動（file:// でも動く）
  const inline = document.getElementById('worker-code');
  if (inline && inline.textContent.trim().length > 0) {
    const blob = new Blob([inline.textContent], { type: 'application/javascript' });
    state.worker = new Worker(URL.createObjectURL(blob));
  } else {
    // フォールバック: 外部ファイル直接（http:// 配信時のみ確実に動く）
    try {
      state.worker = new Worker('js/worker.js');
    } catch (e) {
      const res = await fetch('js/worker.js');
      const code = await res.text();
      const blob = new Blob([code], { type: 'application/javascript' });
      state.worker = new Worker(URL.createObjectURL(blob));
    }
  }
  state.worker.onmessage = (ev) => {
    const msg = ev.data;
    const resolver = state.pendingRequests.get(msg.requestId);
    if (resolver) {
      state.pendingRequests.delete(msg.requestId);
      msg.type === 'error' ? resolver.reject(new Error(msg.message)) : resolver.resolve(msg);
    }
  };
  state.worker.onerror = (e) => {
    console.error('worker error:', e);
    // 保留中の全 Promise を reject して UI が固まらないようにする
    for (const [id, r] of state.pendingRequests) {
      r.reject(new Error('Worker error: ' + (e.message || e.filename + ':' + e.lineno)));
    }
    state.pendingRequests.clear();
  };
}

function callWorker(payload) {
  return new Promise((resolve, reject) => {
    const requestId = ++state.requestSeq;
    state.pendingRequests.set(requestId, { resolve, reject });
    state.worker.postMessage({ ...payload, requestId });
  });
}

// ============ 地図 ============
const map = L.map('map', { preferCanvas: true }).setView([35.681, 139.767], 10);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; OpenStreetMap contributors'
}).addTo(map);
const drawLayer = L.layerGroup().addTo(map);

function colorFor(cat) {
  return { visit: '#eb5757', activity: '#27ae60', path: '#f2994a', kmz: '#9b51e0', generic: '#2f80ed' }[cat] || '#2f80ed';
}

function addLayerFor(f, coords, bounds) {
  if (f.kind === 'point') {
    const marker = L.circleMarker(coords, {
      radius: f.category === 'path' ? 3 : 6,
      color: '#fff', weight: 1, fillColor: colorFor(f.category), fillOpacity: 0.9,
      interactive: true
    });
    marker.on('click', () => showDetail(f, marker));
    marker.addTo(drawLayer);
    bounds.push(coords);
  } else if (f.kind === 'line') {
    const line = L.polyline(coords, {
      color: (f.style && f.style.color) || colorFor(f.category),
      weight: 3, opacity: 0.75
    });
    line.on('click', () => showDetail(f, line));
    line.addTo(drawLayer);
    for (const c of coords) bounds.push(c);
  } else if (f.kind === 'polygon') {
    const poly = L.polygon(coords, {
      color: (f.style && f.style.color) || colorFor(f.category),
      weight: 2, fillOpacity: 0.15
    });
    poly.on('click', () => showDetail(f, poly));
    poly.addTo(drawLayer);
    for (const c of coords[0]) bounds.push(c);
  }
}

function addTrackline(segments) {
  for (const seg of segments) {
    L.polyline(seg.coords, {
      color: seg.color,
      weight: 4,
      opacity: 0.55,
      dashArray: seg.dashed ? '8,4' : null,
      interactive: false
    }).addTo(drawLayer);
  }
}

async function renderChunked(features, opts = {}) {
  // 既に描画中なら中止させて完了を待つ
  if (state.rendering) {
    state.renderAbort = true;
    while (state.rendering) await new Promise(r => setTimeout(r, 20));
  }
  state.rendering = true;
  state.renderAbort = false;
  drawLayer.clearLayers();
  state.currentShown = features;

  // 軌跡ラインを先に描画（point/線の背景として）
  addTrackline(state.trackSegments);

  const total = features.length;
  const CHUNK = 2000;
  const bounds = [];
  updateProgress(0, total, true);

  for (let i = 0; i < total; i += CHUNK) {
    if (state.renderAbort) break;
    const end = Math.min(i + CHUNK, total);
    for (let j = i; j < end; j++) {
      const f = features[j];
      if (state.deletedIds.has(f.id)) continue;
      const coords = state.editedCoords.has(f.id) ? state.editedCoords.get(f.id) : f.coords;
      addLayerFor(f, coords, bounds);
    }
    updateProgress(end, total, true);
    await new Promise(r => setTimeout(r, 0));
  }

  updateProgress(0, 0, false);
  state.rendering = false;

  const drawnCount = drawLayer.getLayers().length - state.trackSegments.length;
  console.log(
    `[TLMV] 描画完了: 対象=${features.length} / 実描画レイヤー=${drawnCount} ` +
    `(削除除外=${state.deletedIds.size}) | filtered全体=${state.filteredFeatures.length} ` +
    `| showAllMode=${state.showAllMode} displayLimit=${state.displayLimit}`
  );

  if (!state.renderAbort && bounds.length && opts.fit !== false) {
    try { map.fitBounds(L.latLngBounds(bounds), { padding: [20, 20], maxZoom: 15 }); } catch (_) {}
  }
}

function updateProgress(done, total, active) {
  const wrap = document.getElementById('progressWrap');
  const abortBtn = document.getElementById('abortRenderBtn');
  if (!active) { wrap.classList.add('hidden'); abortBtn.classList.add('hidden'); return; }
  wrap.classList.remove('hidden');
  abortBtn.classList.remove('hidden');
  const pct = total ? (done / total * 100) : 0;
  document.getElementById('progressFill').style.width = pct.toFixed(1) + '%';
  document.getElementById('progressText').textContent = `描画中 ${done.toLocaleString()} / ${total.toLocaleString()}`;
}

// 時刻降順で最新 n 件（時刻無しは末尾で補充）
function pickLatest(features, n) {
  const withTime = [];
  const noTime = [];
  for (const f of features) (f.time != null ? withTime : noTime).push(f);
  withTime.sort((a, b) => b.time - a.time);
  const out = [];
  for (let i = 0; i < withTime.length && out.length < n; i++) out.push(withTime[i]);
  for (let i = 0; i < noTime.length && out.length < n; i++) out.push(noTime[i]);
  return out;
}

function pickDisplaySet(features) {
  const total = features.length;
  if (state.showAllMode || total <= state.displayLimit) {
    return { shown: features, total, isLimited: false };
  }
  return { shown: pickLatest(features, state.displayLimit), total, isLimited: true };
}

async function displayCurrent(opts = {}) {
  const { shown, total, isLimited } = pickDisplaySet(state.filteredFeatures);
  updateDisplayInfo(shown.length, total, isLimited);
  // 「表示範囲に限定」が有効なら fitBounds は絶対に呼ばない（現在ビューを維持）
  const bboxOn = document.getElementById('filterAreaEnable').checked;
  const fit = opts.fit !== undefined ? opts.fit : !bboxOn;
  await renderChunked(shown, { fit });
}

function updateDisplayInfo(shownCount, filteredTotal, isLimited) {
  const hint = document.getElementById('markerLimitHint');
  const btn = document.getElementById('showAllBtn');
  if (isLimited) {
    hint.textContent = `⚠ マーカーは最新 ${shownCount.toLocaleString()} 件のみ描画されています。全て表示するには下の「全て表示」ボタンを押してください。`;
    hint.classList.remove('hidden');
    btn.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = `全て表示 (${filteredTotal.toLocaleString()} 件)`;
  } else if (state.showAllMode && filteredTotal > state.displayLimit) {
    hint.textContent = `マーカー全件描画中（${filteredTotal.toLocaleString()} 件）`;
    hint.classList.remove('hidden');
    btn.classList.remove('hidden');
    btn.disabled = true;
    btn.textContent = '全て表示中';
  } else {
    hint.textContent = '';
    hint.classList.add('hidden');
    btn.classList.add('hidden');
    btn.disabled = false;
  }
}

// ============ 詳細パネル ============
function showDetail(f, layer) {
  const el = document.getElementById('detail');
  const rows = [];
  const push = (label, val, av) => {
    if (av === false) { rows.push(`<tr><th>${label}</th><td class="hint">取得不能</td></tr>`); return; }
    if (val == null || val === '') { rows.push(`<tr><th>${label}</th><td class="hint">データ無し</td></tr>`); return; }
    rows.push(`<tr><th>${label}</th><td>${escapeHtml(String(val))}</td></tr>`);
  };
  push('データ出所', f.source);
  push('種別', f.category);
  push('名称', f.name);
  push('日時', f.time != null ? new Date(f.time).toLocaleString() : null, f.available.time);
  push('日時（終）', f.timeEnd != null ? new Date(f.timeEnd).toLocaleString() : null);
  push('高度', f.altitude != null ? f.altitude.toFixed(1) + ' m' : null, f.available.alt);
  push('住所', f.address, f.available.addr);
  push('移動手段', f.activity, f.available.activity);
  push('信頼度', f.confidence != null ? f.confidence : null, f.available.confidence);
  push('セグメントID', f.segmentId);
  push('座標', f.kind === 'point' ? f.coords.join(', ') : `${f.kind} (${(f.kind === 'polygon' ? f.coords[0].length : f.coords.length)} 点)`);

  let descHtml = '';
  if (f.description) {
    if (f.descriptionIsHtml && window.DOMPurify) {
      const safe = DOMPurify.sanitize(f.description, { ALLOWED_TAGS: ['a','b','i','em','strong','br','p','ul','ol','li','table','tr','td','th','span','div','img'], ALLOWED_ATTR: ['href','src','alt','title','style'] });
      descHtml = `<tr><th>説明</th><td><div class="desc-html">${safe}</div></td></tr>`;
    } else {
      descHtml = `<tr><th>説明</th><td>${escapeHtml(f.description)}</td></tr>`;
    }
  } else if (f.available.desc === false) {
    descHtml = `<tr><th>説明</th><td class="hint">取得不能</td></tr>`;
  }

  const actions = f.kind === 'point'
    ? `<div class="actions">
         <button data-act="drag">この点をドラッグ可能にする</button>
         <button data-act="del">この点を削除</button>
       </div>`
    : `<div class="actions"><button data-act="del">この項目を削除</button></div>`;

  const kmzBtn = f.category === 'kmz' && f.style && f.style.iconRef
    ? `<div class="actions"><button data-act="loadIcon">KMZ内アイコン画像を取得</button></div>` : '';

  el.innerHTML = `<table>${rows.join('')}${descHtml}</table>${actions}${kmzBtn}`;
  el.querySelectorAll('button[data-act]').forEach(b => {
    b.addEventListener('click', () => onDetailAction(b.dataset.act, f, layer));
  });
}

function onDetailAction(act, f, layer) {
  if (act === 'del') {
    state.deletedIds.add(f.id);
    renderChunked(state.currentShown, { fit: false });
    document.getElementById('detail').innerHTML = '<p class="hint">この表示から削除しました（リロードで復帰します）。</p>';
  } else if (act === 'drag') {
    // circleMarker はドラッグ不可なので通常マーカーへ差し替え
    const cur = state.editedCoords.get(f.id) || f.coords;
    drawLayer.removeLayer(layer);
    const m = L.marker(cur, { draggable: true }).addTo(drawLayer);
    m.on('dragend', () => {
      const p = m.getLatLng();
      state.editedCoords.set(f.id, [p.lat, p.lng]);
    });
    m.on('click', () => showDetail(f, m));
  } else if (act === 'loadIcon') {
    loadKmzIcon(f).then(() => showDetail(f, layer));
  }
}

// ============ ユーティリティ ============
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

function showOverlay(text, buttons) {
  const ov = document.getElementById('overlay');
  document.getElementById('overlayText').textContent = text;
  const bar = document.getElementById('overlayButtons');
  bar.innerHTML = '';
  buttons.forEach(b => {
    const btn = document.createElement('button');
    btn.textContent = b.label;
    if (b.primary) btn.className = 'primary';
    btn.onclick = () => { ov.classList.add('hidden'); b.onClick && b.onClick(); };
    bar.appendChild(btn);
  });
  ov.classList.remove('hidden');
}

// ============ 状態リセット（新規読込・全消去で共通） ============
function resetAllState() {
  state.renderAbort = true;
  state.allFeatures = [];
  state.filteredFeatures = [];
  state.currentShown = [];
  state.trackSegments = [];
  state.editedCoords.clear();
  state.deletedIds.clear();
  state.kmzArchives.clear();
  state.showAllMode = false;
  state.connectUnknownTime = false;
  document.getElementById('connectUnknownBtn').classList.add('hidden');
  document.getElementById('filterFrom').value = '';
  document.getElementById('filterTo').value = '';
  for (const url of state.iconCache.values()) URL.revokeObjectURL(url);
  state.iconCache.clear();
  drawLayer.clearLayers();
  document.getElementById('statLoaded').textContent = '0';
  document.getElementById('statFiltered').textContent = '0';
  document.getElementById('statUnknown').textContent = '0';
  document.getElementById('statDistance').textContent = '0.00';
  const hint = document.getElementById('markerLimitHint');
  hint.textContent = '';
  hint.classList.add('hidden');
  const showAllBtn = document.getElementById('showAllBtn');
  showAllBtn.classList.add('hidden');
  showAllBtn.disabled = false;
  document.getElementById('detail').innerHTML = '<p class="hint">地図上のマーカーをクリックすると詳細が表示されます。</p>';
}

// ============ ファイル読込 ============
async function handleFiles(files) {
  // 新規読込のたびに前回データ・フィルタ状態を全リセットしてから始める
  resetAllState();
  const status = document.getElementById('loadStatus');
  status.textContent = `${files.length} ファイル読込開始…`;
  const newFeatures = [];
  for (const file of files) {
    try {
      const ext = file.name.split('.').pop().toLowerCase();
      const size = file.size;
      status.textContent = `[${file.name}] 読込中 (${(size / 1024 / 1024).toFixed(1)} MB)…`;
      let features = [];
      if (ext === 'json') {
        const text = await file.text();
        const res = await callWorker({ type: 'parse', kind: 'json', name: file.name, text });
        features = res.features;
      } else if (ext === 'gpx') {
        const text = await file.text();
        const res = await callWorker({ type: 'parse', kind: 'gpx', name: file.name, text });
        features = res.features;
      } else if (ext === 'kml') {
        const text = await file.text();
        const res = await callWorker({ type: 'parse', kind: 'kml', name: file.name, text });
        features = res.features;
      } else if (ext === 'kmz') {
        const zip = await JSZip.loadAsync(await file.arrayBuffer());
        // 主要 KML を探す（doc.kml か最初の .kml）
        let kmlEntry = zip.file('doc.kml') || Object.values(zip.files).find(f => f.name.toLowerCase().endsWith('.kml'));
        if (!kmlEntry) throw new Error('KMZ 内に KML が見つかりません');
        const kmlText = await kmlEntry.async('string');
        const kmzId = `kmz-${Date.now()}`;
        state.kmzArchives.set(kmzId, zip);
        const iconMap = {};   // { iconRef: true } — 名前だけ渡す（実体は遅延取得）
        Object.keys(zip.files).forEach(n => { if (/\.(png|jpg|jpeg|gif|svg)$/i.test(n)) iconMap[n] = true; });
        const res = await callWorker({ type: 'parse', kind: 'kmz', name: file.name, kmlText, iconMap });
        // KMZ 由来 feature に kmzId を紐付けておく（アイコン解決用）
        res.features.forEach(f => { f._kmzId = kmzId; });
        features = res.features;
      } else if (ext === 'xlsx') {
        const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
        const sheets = wb.SheetNames.map(name => ({
          name,
          rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: null })
        }));
        const res = await callWorker({ type: 'parse', kind: 'xlsx', name: file.name, xlsxSheets: sheets });
        features = res.features;
      } else {
        throw new Error(`未対応の拡張子: .${ext}`);
      }
      // 大量配列の spread は RangeError を起こすので chunk 化して push
      for (let i = 0; i < features.length; i += 5000) {
        Array.prototype.push.apply(newFeatures, features.slice(i, i + 5000));
      }
    } catch (e) {
      status.textContent = `[${file.name}] エラー: ${e.message}`;
      continue;
    }
  }
  // 大量配列を push(...arr) するとスタックオーバーフローするので chunk 化
  for (let i = 0; i < newFeatures.length; i += 5000) {
    Array.prototype.push.apply(state.allFeatures, newFeatures.slice(i, i + 5000));
  }
  document.getElementById('statLoaded').textContent = state.allFeatures.length.toLocaleString();

  if (newFeatures.length === 0) {
    status.textContent = `読込完了だが 0 件でした。JSON の中身が想定と違う可能性があります（F12 → Console でエラー確認してください）。`;
    return;
  }

  // 自動フィルタ設定: 時刻付きデータがあれば直近1週間、無ければ件数ベース
  const fromEl = document.getElementById('filterFrom');
  const toEl   = document.getElementById('filterTo');
  const fromEmpty = !fromEl.value;
  const toEmpty   = !toEl.value;
  let modeMsg = `最新 ${state.displayLimit.toLocaleString()} 件を自動表示`;

  if (fromEmpty && toEmpty) {
    let latestTime = 0;
    for (const f of state.allFeatures) {
      if (f.time != null && f.time > latestTime) latestTime = f.time;
    }
    if (latestTime > 0) {
      const to = new Date(latestTime);
      const from = new Date(latestTime - 7 * 24 * 60 * 60 * 1000);
      fromEl.value = toLocalInputValue(from);
      toEl.value   = toLocalInputValue(to);
      modeMsg = `直近1週間 (${from.toLocaleDateString()}〜${to.toLocaleDateString()}) を自動表示`;
    }
  }

  status.textContent = `読込完了。累計 ${state.allFeatures.length.toLocaleString()} 件（今回 +${newFeatures.length.toLocaleString()}）。${modeMsg}します。`;

  if (state.allFeatures.length > 0) {
    await runFilter();
  }
}

function toLocalInputValue(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ============ KMZ アイコン遅延取得 ============
async function loadKmzIcon(feature) {
  if (!feature._kmzId || !feature.style || !feature.style.iconRef) return;
  const zip = state.kmzArchives.get(feature._kmzId);
  if (!zip) return;
  const key = `${feature._kmzId}::${feature.style.iconRef}`;
  if (state.iconCache.has(key)) return state.iconCache.get(key);
  const entry = zip.file(feature.style.iconRef);
  if (!entry) return null;
  const blob = await entry.async('blob');
  const url = URL.createObjectURL(blob);
  state.iconCache.set(key, url);
  feature.style.iconResolved = url;
  return url;
}

// ============ フィルタ実行 ============
async function runFilter() {
  if (!state.allFeatures.length) return;

  const opts = {
    from: readDatetime('filterFrom'),
    to:   readDatetime('filterTo'),
    keyword: document.getElementById('filterKeyword').value.trim() || null,
    bbox: document.getElementById('filterAreaEnable').checked ? bboxFromMap() : null,
    includeUnknownTime: document.getElementById('includeUnknownTime').checked,
    cleanSpeed: document.getElementById('cleanSpeed').checked,
    cleanSmooth: document.getElementById('cleanSmooth').checked,
    smoothWin: parseInt(document.getElementById('smoothWin').value) || 3,
    buildTrackline: document.getElementById('showTrackline').checked,
    tracklineColor: document.getElementById('tracklineColor').checked,
    connectUnknownTime: state.connectUnknownTime
  };

  // 手動編集を反映してからワーカーへ渡す
  const applied = state.allFeatures
    .filter(f => !state.deletedIds.has(f.id))
    .map(f => state.editedCoords.has(f.id) ? { ...f, coords: state.editedCoords.get(f.id) } : f);
  const res = await callWorker({ type: 'filter', features: applied, opts });
  state.filteredFeatures = res.features;
  state.trackSegments = res.trackSegments || [];
  state.showAllMode = false; // フィルタ変更時は必ず既定件数モードへ復帰
  document.getElementById('statFiltered').textContent = res.stats.visible.toLocaleString();
  document.getElementById('statUnknown').textContent = res.stats.unknown.toLocaleString();
  document.getElementById('statDistance').textContent = res.stats.distanceKm.toFixed(2);
  updateConnectBtn(res.stats.unknown);
  await displayCurrent();
}

function updateConnectBtn(unknownCount) {
  const btn = document.getElementById('connectUnknownBtn');
  if (unknownCount > 0) {
    btn.classList.remove('hidden');
    btn.textContent = state.connectUnknownTime ? '線連結を解除' : `時刻なしデータを線で連結 (${unknownCount.toLocaleString()} 件)`;
  } else {
    btn.classList.add('hidden');
  }
}

async function onConnectUnknownClick() {
  if (state.connectUnknownTime) {
    // 解除は警告不要
    state.connectUnknownTime = false;
    await runFilter();
    return;
  }
  showOverlay(
    `時刻なしデータの線連結について\n\n` +
    `時刻情報がないポイントを、ファイル記述順で線として連結します。\n\n` +
    `⚠ 「ファイル内の記述順」を経路順とみなして連結するため、実際の訪問順や経路と異なる場合があります。\n` +
    `例:\n` +
    `・KMLの手書きコース紹介 → 記述順 = 経路順（正しく描画されます）\n` +
    `・POI一覧やランドマーク集 → 記述順に意味なし（連結すると誤解を招きます）\n\n` +
    `連結線はグレーの破線で、通常の軌跡ラインと区別されます。`,
    [
      { label: 'キャンセル' },
      { label: '実行', primary: true, onClick: async () => {
        state.connectUnknownTime = true;
        // 軌跡ライン自体が OFF だと意味がないので自動で ON にする
        document.getElementById('showTrackline').checked = true;
        await runFilter();
      }}
    ]
  );
}

// 「全て表示」実行前確認
function onShowAllClick() {
  const total = state.filteredFeatures.length;
  if (!total) return;
  const est = Math.max(1, Math.round(total / 12000));
  const memMB = Math.max(1, Math.round(total * 0.0025)); // ラフな見積り
  showOverlay(
    `全件表示の確認\n\n` +
    `表示件数: ${total.toLocaleString()} 件\n` +
    `推定処理時間: 約 ${est} 秒\n` +
    `推定メモリ使用増: 約 ${memMB} MB\n\n` +
    `⚠ ブラウザがフリーズ・クラッシュする可能性があります\n` +
    `⚠ 描画中は「描画を中止」で停止できます`,
    [
      { label: 'キャンセル' },
      { label: '実行', primary: true, onClick: async () => {
        state.showAllMode = true;
        await displayCurrent();
      }}
    ]
  );
}

function onAbortRenderClick() {
  state.renderAbort = true;
}

// 表示件数設定
function openSettings() {
  const cur = state.displayLimit;
  const html = DISPLAY_LIMIT_OPTIONS.map(v =>
    `<label class="opt-label"><input type="radio" name="dl" value="${v}" ${v===cur?'checked':''}>${v.toLocaleString()} 件</label>`
  ).join('');
  showOverlayHtml(
    `<h3>表示設定</h3>
     <p style="margin:0 0 10px 0;color:#666;font-size:12px;">マップに一度に描画する既定件数（新しい順に表示。超過分は「全て表示」で追加描画）</p>
     ${html}`,
    [
      { label: 'キャンセル' },
      { label: '保存', primary: true, onClick: async () => {
        const sel = document.querySelector('input[name=dl]:checked');
        if (!sel) return;
        saveDisplayLimit(parseInt(sel.value, 10));
        if (state.filteredFeatures.length) {
          state.showAllMode = false;
          await displayCurrent();
        }
      }}
    ]
  );
}

function showOverlayHtml(html, buttons) {
  const ov = document.getElementById('overlay');
  document.getElementById('overlayText').innerHTML = html;
  const bar = document.getElementById('overlayButtons');
  bar.innerHTML = '';
  buttons.forEach(b => {
    const btn = document.createElement('button');
    btn.textContent = b.label;
    if (b.primary) btn.className = 'primary';
    btn.onclick = () => { ov.classList.add('hidden'); b.onClick && b.onClick(); };
    bar.appendChild(btn);
  });
  ov.classList.remove('hidden');
}

function readDatetime(id) {
  const v = document.getElementById(id).value;
  return v ? Date.parse(v) : null;
}
function bboxFromMap() {
  const b = map.getBounds();
  return { s: b.getSouth(), n: b.getNorth(), w: b.getWest(), e: b.getEast() };
}

// ============ 起動 ============
window.addEventListener('DOMContentLoaded', async () => {
  loadDisplayLimit();
  await initWorker();

  attachDatetimePicker(document.getElementById('filterFrom'));
  attachDatetimePicker(document.getElementById('filterTo'));

  const drop = document.getElementById('dropzone');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', e => {
    e.preventDefault(); drop.classList.remove('drag');
    handleFiles(Array.from(e.dataTransfer.files));
  });
  document.getElementById('fileInput').addEventListener('change', e => handleFiles(Array.from(e.target.files)));

  document.getElementById('applyFilter').addEventListener('click', runFilter);
  document.getElementById('clearAll').addEventListener('click', () => {
    if (!confirm('読込済みデータをすべて消去しますか？')) return;
    resetAllState();
    document.getElementById('loadStatus').textContent = '';
  });
  document.getElementById('settingsBtn').addEventListener('click', openSettings);
  document.getElementById('showAllBtn').addEventListener('click', onShowAllClick);
  document.getElementById('abortRenderBtn').addEventListener('click', onAbortRenderClick);
  document.getElementById('connectUnknownBtn').addEventListener('click', onConnectUnknownClick);
});
