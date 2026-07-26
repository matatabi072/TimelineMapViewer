/*
  TimelineMapViewer - Worker
  データ処理層。UIスレッドから切り離してパース・フィルタ・GPS補正を実行する。
  外部ライブラリは使用しない（JSON.parse / DOMParser / 手書きパーサーのみ）。
*/

// ============ 共通データ構造 ============
// Feature = {
//   id: string,
//   source: 'json' | 'xlsx' | 'gpx' | 'kml' | 'kmz',
//   kind: 'point' | 'line' | 'polygon',
//   coords: [lat, lng] | [[lat,lng], ...] | [[[lat,lng],...],...],
//   time: number | null,           // unix ms (点の場合)
//   timeEnd: number | null,        // 期間の終端
//   name: string | null,
//   description: string | null,    // 生テキスト。HTMLサニタイズは main で実施
//   descriptionIsHtml: boolean,
//   address: string | null,
//   activity: string | null,
//   confidence: number | null,
//   altitude: number | null,       // meters
//   style: { color?, iconRef? } | null,
//   segmentId: string | null,
//   category: 'visit' | 'activity' | 'path' | 'generic' | 'kmz'
//   available: { alt: bool, desc: bool, addr: bool, activity: bool, confidence: bool, style: bool, time: bool }
// }

let __idSeq = 0;
function nextId(prefix) { __idSeq++; return `${prefix}-${__idSeq}`; }

function parseIsoMs(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function e7toDeg(v) { return v / 1e7; }

function parseLatLngString(s) {
  // "35.681236°, 139.767125°" もしくは "35.681236,139.767125"
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/(-?\d+(?:\.\d+)?)[^\-\d]+(-?\d+(?:\.\d+)?)/);
  if (!m) return null;
  return [parseFloat(m[1]), parseFloat(m[2])];
}

// ============ Google Timeline JSON ============
function parseTimelineJson(text) {
  const data = JSON.parse(text);
  const features = [];
  if (Array.isArray(data.semanticSegments)) {
    parseNewFormat(data.semanticSegments, features);
  } else if (Array.isArray(data.timelineObjects)) {
    parseLegacyFormat(data.timelineObjects, features);
  } else {
    throw new Error('Google タイムライン JSON のスキーマではありません');
  }
  return features;
}

function parseNewFormat(segments, out) {
  segments.forEach((seg, i) => {
    const segId = `S${String(i + 1).padStart(5, '0')}`;
    const t0 = parseIsoMs(seg.startTime);
    const t1 = parseIsoMs(seg.endTime);

    if (seg.visit && seg.visit.topCandidate) {
      const c = seg.visit.topCandidate;
      const ll = parseLatLngString(c.placeLocation && c.placeLocation.latLng);
      if (ll) {
        out.push({
          id: nextId('v'), source: 'json', kind: 'point',
          coords: ll, time: t0, timeEnd: t1,
          name: friendlySemanticType(c.semanticType) || c.placeId || null,
          description: null, descriptionIsHtml: false,
          address: null, activity: null,
          confidence: typeof c.probability === 'number' ? c.probability : null,
          altitude: null, style: null, segmentId: segId, category: 'visit',
          available: { alt: false, desc: false, addr: false, activity: false, confidence: true, style: false, time: true }
        });
      }
    }
    if (seg.activity) {
      const s = parseLatLngString(seg.activity.start && seg.activity.start.latLng);
      const e = parseLatLngString(seg.activity.end && seg.activity.end.latLng);
      if (s && e) {
        out.push({
          id: nextId('a'), source: 'json', kind: 'line',
          coords: [s, e], time: t0, timeEnd: t1,
          name: translateActivity((seg.activity.topCandidate && seg.activity.topCandidate.type) || ''),
          description: null, descriptionIsHtml: false,
          address: null,
          activity: (seg.activity.topCandidate && seg.activity.topCandidate.type) || null,
          confidence: (seg.activity.topCandidate && typeof seg.activity.topCandidate.probability === 'number') ? seg.activity.topCandidate.probability : null,
          altitude: null, style: null, segmentId: segId, category: 'activity',
          available: { alt: false, desc: false, addr: false, activity: true, confidence: true, style: false, time: true }
        });
      }
    }
    if (Array.isArray(seg.timelinePath)) {
      seg.timelinePath.forEach((p, j) => {
        const ll = parseLatLngString(p.point);
        if (!ll) return;
        out.push({
          id: nextId('p'), source: 'json', kind: 'point',
          coords: ll, time: parseIsoMs(p.time), timeEnd: null,
          name: `経路点 ${segId}-${j + 1}`,
          description: null, descriptionIsHtml: false,
          address: null, activity: null, confidence: null,
          altitude: null, style: null, segmentId: segId, category: 'path',
          available: { alt: false, desc: false, addr: false, activity: false, confidence: false, style: false, time: !!p.time }
        });
      });
    }
  });
}

function parseLegacyFormat(objects, out) {
  objects.forEach((obj, i) => {
    const segId = `S${String(i + 1).padStart(5, '0')}`;
    if (obj.placeVisit) {
      const v = obj.placeVisit;
      const loc = v.location || {};
      const lat = e7toDeg(loc.latitudeE7 || 0);
      const lng = e7toDeg(loc.longitudeE7 || 0);
      out.push({
        id: nextId('v'), source: 'json', kind: 'point',
        coords: [lat, lng],
        time: parseIsoMs(v.duration && v.duration.startTimestamp),
        timeEnd: parseIsoMs(v.duration && v.duration.endTimestamp),
        name: loc.name || loc.placeId || null,
        description: null, descriptionIsHtml: false,
        address: loc.address || null,
        activity: null,
        confidence: typeof v.locationConfidence === 'number' ? v.locationConfidence : null,
        altitude: null, style: null, segmentId: segId, category: 'visit',
        available: { alt: false, desc: false, addr: !!loc.address, activity: false, confidence: true, style: false, time: true }
      });
    }
    if (obj.activitySegment) {
      const a = obj.activitySegment;
      const s = a.startLocation ? [e7toDeg(a.startLocation.latitudeE7 || 0), e7toDeg(a.startLocation.longitudeE7 || 0)] : null;
      const e = a.endLocation   ? [e7toDeg(a.endLocation.latitudeE7 || 0),   e7toDeg(a.endLocation.longitudeE7 || 0)]   : null;
      if (s && e) {
        out.push({
          id: nextId('a'), source: 'json', kind: 'line',
          coords: [s, e],
          time: parseIsoMs(a.duration && a.duration.startTimestamp),
          timeEnd: parseIsoMs(a.duration && a.duration.endTimestamp),
          name: translateActivity(a.activityType || ''),
          description: null, descriptionIsHtml: false,
          address: null, activity: a.activityType || null,
          confidence: null, altitude: null, style: null,
          segmentId: segId, category: 'activity',
          available: { alt: false, desc: false, addr: false, activity: true, confidence: false, style: false, time: true }
        });
      }
      if (a.waypointPath && Array.isArray(a.waypointPath.waypoints)) {
        a.waypointPath.waypoints.forEach((w, j) => {
          out.push({
            id: nextId('p'), source: 'json', kind: 'point',
            coords: [e7toDeg(w.latE7 || 0), e7toDeg(w.lngE7 || 0)],
            time: null, timeEnd: null,
            name: `経路点 ${segId}-${j + 1}`,
            description: null, descriptionIsHtml: false,
            address: null, activity: null, confidence: null,
            altitude: null, style: null, segmentId: segId, category: 'path',
            available: { alt: false, desc: false, addr: false, activity: false, confidence: false, style: false, time: false }
          });
        });
      }
    }
  });
}

function friendlySemanticType(raw) {
  switch (raw) {
    case 'TYPE_HOME': case 'INFERRED_HOME': case 'HOME': return '自宅';
    case 'TYPE_WORK': case 'INFERRED_WORK': case 'WORK': return '職場';
    case 'TYPE_SEARCHED_ADDRESS': case 'SEARCHED_ADDRESS': return '検索した住所';
    default: return '';
  }
}
function translateActivity(raw) {
  const t = String(raw || '').toUpperCase();
  const map = {
    'WALKING': '徒歩', 'ON_FOOT': '徒歩', 'IN_TRAIN': '電車', 'IN_SUBWAY': '地下鉄',
    'IN_BUS': 'バス', 'IN_VEHICLE': '自動車', 'IN_PASSENGER_VEHICLE': '自動車',
    'CYCLING': '自転車', 'RUNNING': 'ランニング', 'FLYING': '飛行機',
    'SAILING': '船', 'SKIING': 'スキー', 'STILL': '静止',
    'IN SUBWAY': '地下鉄', 'IN BUS': 'バス', 'IN TRAIN': '電車'
  };
  return map[t] || raw;
}

// ============ GPX ============
function parseGpx(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const err = doc.querySelector('parsererror');
  if (err) throw new Error('GPX の解析に失敗しました');
  const out = [];

  // waypoints
  doc.querySelectorAll('wpt').forEach((wpt, i) => {
    const lat = parseFloat(wpt.getAttribute('lat'));
    const lng = parseFloat(wpt.getAttribute('lon'));
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const name = textOf(wpt, 'name');
    const desc = textOf(wpt, 'desc') || textOf(wpt, 'cmt');
    const ele  = parseFloat(textOf(wpt, 'ele')); const alt = Number.isFinite(ele) ? ele : null;
    const time = parseIsoMs(textOf(wpt, 'time'));
    out.push({
      id: nextId('w'), source: 'gpx', kind: 'point',
      coords: [lat, lng], time, timeEnd: null,
      name: name || `WPT ${i + 1}`,
      description: desc || null, descriptionIsHtml: false,
      address: null, activity: null, confidence: null,
      altitude: alt, style: null, segmentId: null, category: 'generic',
      available: { alt: alt !== null, desc: !!desc, addr: false, activity: false, confidence: false, style: false, time: time !== null }
    });
  });

  // tracks -> segments -> points (line + individual points)
  doc.querySelectorAll('trk').forEach((trk, ti) => {
    const trkName = textOf(trk, 'name') || `TRK ${ti + 1}`;
    trk.querySelectorAll('trkseg').forEach((seg, si) => {
      const segId = `T${ti + 1}-S${si + 1}`;
      const pts = [];
      seg.querySelectorAll('trkpt').forEach((pt, pi) => {
        const lat = parseFloat(pt.getAttribute('lat'));
        const lng = parseFloat(pt.getAttribute('lon'));
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const ele = parseFloat(textOf(pt, 'ele'));
        const alt = Number.isFinite(ele) ? ele : null;
        const time = parseIsoMs(textOf(pt, 'time'));
        pts.push([lat, lng]);
        out.push({
          id: nextId('gp'), source: 'gpx', kind: 'point',
          coords: [lat, lng], time, timeEnd: null,
          name: `${trkName} #${pi + 1}`,
          description: null, descriptionIsHtml: false,
          address: null, activity: null, confidence: null,
          altitude: alt, style: null, segmentId: segId, category: 'path',
          available: { alt: alt !== null, desc: false, addr: false, activity: false, confidence: false, style: false, time: time !== null }
        });
      });
      if (pts.length >= 2) {
        out.push({
          id: nextId('gl'), source: 'gpx', kind: 'line',
          coords: pts, time: null, timeEnd: null,
          name: trkName, description: null, descriptionIsHtml: false,
          address: null, activity: null, confidence: null,
          altitude: null, style: null, segmentId: segId, category: 'generic',
          available: { alt: false, desc: false, addr: false, activity: false, confidence: false, style: false, time: false }
        });
      }
    });
  });
  return out;
}

function textOf(node, tag) {
  const el = node.querySelector(':scope > ' + tag) || node.getElementsByTagName(tag)[0];
  return el ? el.textContent.trim() : '';
}

// ============ KML ============
function parseKml(text, iconMap /* kmz only */) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('KML の解析に失敗しました');
  const out = [];

  // styles
  const styles = {};
  doc.querySelectorAll('Style').forEach(st => {
    const id = st.getAttribute('id'); if (!id) return;
    const color = textOf(st, 'color');
    const iconHref = st.querySelector('IconStyle > Icon > href');
    styles['#' + id] = {
      color: color || null,
      iconRef: iconHref ? iconHref.textContent.trim() : null
    };
  });
  doc.querySelectorAll('StyleMap').forEach(sm => {
    const id = sm.getAttribute('id'); if (!id) return;
    const normal = sm.querySelector('Pair > styleUrl');
    if (normal) styles['#' + id] = styles[normal.textContent.trim()] || null;
  });

  doc.querySelectorAll('Placemark').forEach((pm, i) => {
    const name = textOf(pm, 'name') || `Placemark ${i + 1}`;
    const desc = textOf(pm, 'description');
    const styleUrl = textOf(pm, 'styleUrl');
    const style = styleUrl ? (styles[styleUrl] || null) : null;
    const timeSpanBegin = pm.querySelector('TimeSpan > begin');
    const timeSpanEnd   = pm.querySelector('TimeSpan > end');
    const timeStamp     = pm.querySelector('TimeStamp > when');
    const time = timeStamp ? parseIsoMs(timeStamp.textContent) : (timeSpanBegin ? parseIsoMs(timeSpanBegin.textContent) : null);
    const timeEnd = timeSpanEnd ? parseIsoMs(timeSpanEnd.textContent) : null;

    // gx:Track
    const gxTrack = pm.getElementsByTagNameNS('*', 'Track')[0];
    if (gxTrack) {
      const coords = [];
      const times  = [];
      Array.from(gxTrack.children).forEach(ch => {
        if (ch.localName === 'coord') {
          const t = ch.textContent.trim().split(/\s+/).map(parseFloat);
          if (t.length >= 2) coords.push([t[1], t[0], t[2]]);
        } else if (ch.localName === 'when') {
          times.push(parseIsoMs(ch.textContent));
        }
      });
      coords.forEach((c, k) => {
        out.push({
          id: nextId('kt'), source: 'kml', kind: 'point',
          coords: [c[0], c[1]], time: times[k] || null, timeEnd: null,
          name: `${name} #${k + 1}`,
          description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: Number.isFinite(c[2]) ? c[2] : null,
          style: style, segmentId: null, category: 'path',
          available: { alt: Number.isFinite(c[2]), desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: !!times[k] }
        });
      });
      if (coords.length >= 2) {
        out.push({
          id: nextId('kl'), source: 'kml', kind: 'line',
          coords: coords.map(c => [c[0], c[1]]),
          time: times[0] || null, timeEnd: times[times.length - 1] || null,
          name, description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: null, style: style, segmentId: null, category: 'generic',
          available: { alt: false, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: !!times[0] }
        });
      }
      return;
    }

    // Point / LineString / Polygon
    const point = pm.querySelector('Point > coordinates');
    if (point) {
      const t = point.textContent.trim().split(/[,\s]+/).map(parseFloat);
      if (t.length >= 2) {
        const isKmzIcon = iconMap && style && style.iconRef && !/^https?:/i.test(style.iconRef);
        out.push({
          id: nextId('k'), source: iconMap ? 'kmz' : 'kml', kind: 'point',
          coords: [t[1], t[0]], time, timeEnd,
          name, description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: Number.isFinite(t[2]) ? t[2] : null,
          style: style, segmentId: null,
          category: isKmzIcon ? 'kmz' : 'generic',
          available: { alt: Number.isFinite(t[2]), desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: time !== null }
        });
      }
    }
    const line = pm.querySelector('LineString > coordinates');
    if (line) {
      const pts = line.textContent.trim().split(/\s+/).map(s => {
        const t = s.split(',').map(parseFloat);
        return t.length >= 2 ? [t[1], t[0], Number.isFinite(t[2]) ? t[2] : null] : null;
      }).filter(Boolean);
      if (pts.length >= 2) {
        out.push({
          id: nextId('kl'), source: iconMap ? 'kmz' : 'kml', kind: 'line',
          coords: pts.map(p => [p[0], p[1]]),
          time, timeEnd,
          name, description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: null, style: style, segmentId: null, category: 'generic',
          available: { alt: false, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: time !== null }
        });
      }
    }
    const poly = pm.querySelector('Polygon outerBoundaryIs LinearRing coordinates');
    if (poly) {
      const pts = poly.textContent.trim().split(/\s+/).map(s => {
        const t = s.split(',').map(parseFloat);
        return t.length >= 2 ? [t[1], t[0]] : null;
      }).filter(Boolean);
      if (pts.length >= 3) {
        out.push({
          id: nextId('kp'), source: iconMap ? 'kmz' : 'kml', kind: 'polygon',
          coords: [pts], time, timeEnd,
          name, description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: null, style: style, segmentId: null, category: 'generic',
          available: { alt: false, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: time !== null }
        });
      }
    }
  });

  return out;
}

// ============ XLSX（TimelineToExcel 出力形式） ============
// Worker には SheetJS が無いので、main で解析 → 行データを渡してもらう。
function parseXlsxRows(sheets) {
  const out = [];
  const map = {};
  sheets.forEach(s => map[s.name] = s.rows);

  const chrono = map['時系列'] || [];
  chrono.forEach((r, i) => {
    const segId = r['セグメントID'] || `X${i + 1}`;
    const kind = r['種別'];
    const t0 = parseIsoMs(r['日時（開始）']);
    const t1 = parseIsoMs(r['日時（終了）']);
    const ll = parseLatLngString(r['緯度・経度']);
    if (kind === '滞在' && ll) {
      out.push({
        id: nextId('xv'), source: 'xlsx', kind: 'point',
        coords: ll, time: t0, timeEnd: t1,
        name: r['名称 / 移動手段'] || null,
        description: null, descriptionIsHtml: false,
        address: r['住所 / 出発地'] || null, activity: null, confidence: null,
        altitude: null, style: null, segmentId: segId, category: 'visit',
        available: { alt: false, desc: false, addr: !!r['住所 / 出発地'], activity: false, confidence: false, style: false, time: t0 !== null }
      });
    } else if (kind === '移動') {
      const s2 = parseLatLngString(r['住所 / 出発地']);
      const e2 = parseLatLngString(r['目的地']);
      if (s2 && e2) {
        out.push({
          id: nextId('xa'), source: 'xlsx', kind: 'line',
          coords: [s2, e2], time: t0, timeEnd: t1,
          name: r['名称 / 移動手段'] || null,
          description: null, descriptionIsHtml: false,
          address: null, activity: r['名称 / 移動手段'] || null,
          confidence: null, altitude: null, style: null,
          segmentId: segId, category: 'activity',
          available: { alt: false, desc: false, addr: false, activity: true, confidence: false, style: false, time: t0 !== null }
        });
      }
    }
  });

  const routes = map['経路点'] || [];
  routes.forEach((r, i) => {
    const lat = parseFloat(r['緯度']);
    const lng = parseFloat(r['経度']);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const t = parseIsoMs(r['日時']);
    out.push({
      id: nextId('xp'), source: 'xlsx', kind: 'point',
      coords: [lat, lng], time: t, timeEnd: null,
      name: `経路点 ${r['セグメントID'] || ''}-${r['順番'] || i + 1}`,
      description: null, descriptionIsHtml: false,
      address: null, activity: null, confidence: null,
      altitude: null, style: null, segmentId: r['セグメントID'] || null, category: 'path',
      available: { alt: false, desc: false, addr: false, activity: false, confidence: false, style: false, time: t !== null }
    });
  });
  return out;
}

// ============ フィルタ・GPS補正 ============
function haversine(a, b) {
  const R = 6371000;
  const toRad = x => x * Math.PI / 180;
  const dLat = toRad(b[0] - a[0]);
  const dLng = toRad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function applyFilter(features, opts) {
  const { from, to, keyword, bbox, includeUnknownTime, cleanSpeed, cleanSmooth, smoothWin } = opts;
  let filtered = features.filter(f => {
    // time
    if (from != null || to != null) {
      if (f.time == null) {
        if (!includeUnknownTime) return false;
      } else {
        if (from != null && f.time < from) return false;
        if (to   != null && f.time > to)   return false;
      }
    }
    // keyword
    if (keyword) {
      const kw = keyword.toLowerCase();
      const hay = [f.name, f.address, f.description].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    // bbox: 点は座標が範囲内、線/ポリゴンは頂点が1つでも範囲内なら残す
    if (bbox) {
      const inBbox = c => c[0] >= bbox.s && c[0] <= bbox.n && c[1] >= bbox.w && c[1] <= bbox.e;
      if (f.kind === 'point') {
        if (!inBbox(f.coords)) return false;
      } else if (f.kind === 'line') {
        if (!f.coords.some(inBbox)) return false;
      } else if (f.kind === 'polygon') {
        if (!f.coords.some(ring => ring.some(inBbox))) return false;
      }
    }
    return true;
  });

  // speed filter (mode-aware; per segment, sorted by time)
  //   - 各点ペアの mode を判定: 点の activity → 時刻を含む activity/visit → 速度からの推定
  //   - MODE_LIMITS[mode] を閾値として GPS 飛びを除去
  //   - 外れ値と判定した点は次の比較で prev として使わず、正常点との連続比較を継続
  if (cleanSpeed) {
    const intervals = [];
    for (const f of filtered) {
      if (f.kind === 'line' && f.category === 'activity' && f.time != null && f.timeEnd != null) {
        const m = classifyMode(f.activity);
        if (m) intervals.push({ start: f.time, end: f.timeEnd, mode: m });
      } else if (f.kind === 'point' && f.category === 'visit' && f.time != null && f.timeEnd != null) {
        intervals.push({ start: f.time, end: f.timeEnd, mode: 'walk' }); // 滞在中は歩行相当
      }
    }
    intervals.sort((a, b) => a.start - b.start);
    const modeAt = (t) => {
      for (const iv of intervals) {
        if (iv.start > t) break;
        if (iv.end >= t) return iv.mode;
      }
      return null;
    };

    const bySeg = groupBySegment(filtered.filter(f => f.kind === 'point' && f.time != null));
    const toRemove = new Set();
    let removedByMode = 0;
    const modeStats = { walk: 0, bike: 0, car: 0, train: 0, plane: 0, unknown: 0 };
    const pairSamples = [];
    for (const arr of Object.values(bySeg)) {
      arr.sort((a, b) => a.time - b.time);
      let prevIdx = -1;
      for (let i = 0; i < arr.length; i++) {
        if (prevIdx < 0) { prevIdx = i; continue; }
        const prev = arr[prevIdx], cur = arr[i];
        const d = haversine(prev.coords, cur.coords);
        const dt = (cur.time - prev.time) / 1000;
        if (dt <= 0) { prevIdx = i; continue; }
        const kmh = (d / dt) * 3.6;
        const mode = classifyMode(cur.activity) || classifyMode(prev.activity)
                  || modeAt(cur.time) || modeAt(prev.time)
                  || modeFromSpeed(kmh);
        const limit = MODE_LIMITS[mode] || MODE_LIMITS.unknown;
        modeStats[mode] = (modeStats[mode] || 0) + 1;
        if (pairSamples.length < 20) {
          pairSamples.push({ seg: cur.segmentId, prev: prev.name, cur: cur.name, dist_m: Math.round(d), dt_s: Math.round(dt), kmh: kmh.toFixed(1), mode, limit, removed: kmh > limit });
        }
        if (kmh > limit) {
          toRemove.add(cur.id);
          removedByMode++;
        } else {
          prevIdx = i;
        }
      }
    }
    filtered = filtered.filter(f => !toRemove.has(f.id));
    console.log(`[TLMV worker] speedFilter: intervals(mode context)=${intervals.length} segments=${Object.keys(bySeg).length} removed=${removedByMode} modeStats=`, modeStats);
    console.log(`[TLMV worker] speedFilter サンプル(先頭20ペア):`);
    console.table(pairSamples);

    // 追加: visit 期間 ±5分 の path 点で visit 座標から 200m 以上は GPS ドリフト扱い
    //   バッファにより visit 直前/直後の GPS 誤差点もカバー
    const visits = filtered.filter(f => f.kind === 'point' && f.category === 'visit' && f.time != null && f.timeEnd != null);
    const paths  = filtered.filter(f => f.kind === 'point' && f.category === 'path'  && f.time != null);
    visits.sort((a, b) => a.time - b.time);
    const BUFFER_MS = 5 * 60 * 1000; // ±5分
    const THRESHOLD_M = 200;
    const driftToRemove = new Set();
    const driftSamples = [];
    for (const p of paths) {
      for (const v of visits) {
        const vStart = v.time - BUFFER_MS;
        const vEnd = v.timeEnd + BUFFER_MS;
        if (vStart > p.time) break;
        if (vEnd < p.time) continue;
        const d = haversine(p.coords, v.coords);
        if (d > THRESHOLD_M) {
          driftToRemove.add(p.id);
          if (driftSamples.length < 20) {
            const inBuffer = p.time < v.time || p.time > v.timeEnd;
            driftSamples.push({
              path: p.name,
              visit_seg: v.segmentId,
              dist_m: Math.round(d),
              path_time: new Date(p.time).toLocaleString(),
              visit_span: `${new Date(v.time).toLocaleString()} 〜 ${new Date(v.timeEnd).toLocaleString()}`,
              in_buffer: inBuffer ? 'yes' : 'no'
            });
          }
          break;
        }
      }
    }
    if (driftToRemove.size > 0) {
      filtered = filtered.filter(f => !driftToRemove.has(f.id));
    }
    console.log(`[TLMV worker] visit中ドリフト除去: ${driftToRemove.size} 点 (visits=${visits.length}, paths=${paths.length}, 閾値=${THRESHOLD_M}m, バッファ=±${BUFFER_MS/60000}分)`);
    if (driftSamples.length) console.table(driftSamples);
  }

  // smoothing (moving average of point coords per segment)
  if (cleanSmooth && smoothWin >= 2) {
    const bySeg = groupBySegment(filtered.filter(f => f.kind === 'point' && f.category === 'path'));
    for (const arr of Object.values(bySeg)) {
      arr.sort((a, b) => (a.time || 0) - (b.time || 0));
      const orig = arr.map(f => f.coords.slice());
      for (let i = 0; i < arr.length; i++) {
        let sLat = 0, sLng = 0, n = 0;
        for (let j = Math.max(0, i - Math.floor(smoothWin / 2)); j <= Math.min(arr.length - 1, i + Math.floor(smoothWin / 2)); j++) {
          sLat += orig[j][0]; sLng += orig[j][1]; n++;
        }
        arr[i].coords = [sLat / n, sLng / n];
      }
    }
  }

  return filtered;
}

function groupBySegment(features) {
  const g = {};
  for (const f of features) {
    const k = f.segmentId || '_default';
    (g[k] ||= []).push(f);
  }
  return g;
}

// ============ 時系列軌跡ライン ============
const MODE_COLORS = { walk: '#27ae60', bike: '#7cb342', car: '#2f80ed', train: '#9b51e0', plane: '#f2994a', unknown: '#888888' };
// 上限速度 km/h (GPS飛び判定)
const MODE_LIMITS = { walk: 15, bike: 60, car: 200, train: 350, plane: 1000, unknown: 500 };

function classifyMode(activity) {
  if (!activity) return null;
  const a = String(activity).toUpperCase();
  if (a.includes('WALK') || a.includes('FOOT') || a.includes('STILL')) return 'walk';
  if (a.includes('RUN')) return 'walk';
  if (a.includes('CYCL') || a.includes('BIKE') || a.includes('BICYC')) return 'bike';
  if (a.includes('TRAIN') || a.includes('SUBWAY') || a.includes('BUS') || a.includes('METRO') || a.includes('TRAM')) return 'train';
  if (a.includes('FLY') || a.includes('AIRPLANE') || a.includes('AIRCRAFT')) return 'plane';
  if (a.includes('VEHICLE') || a.includes('DRIV') || a.includes('CAR') || a.includes('MOTOR')) return 'car';
  if (a.includes('SKI')) return 'walk';
  if (a.includes('SAIL') || a.includes('BOAT') || a.includes('FERRY')) return 'car';
  return null;
}
function modeFromSpeed(kmh) {
  if (!Number.isFinite(kmh)) return 'unknown';
  if (kmh <= 8) return 'walk';
  if (kmh <= 30) return 'bike';
  if (kmh <= 120) return 'car';
  if (kmh <= 350) return 'train';
  return 'plane';
}

// 時刻の無い点を、ファイル記述順で連結する（source + segmentId が変わったら区切る）
function buildOrderTrackline(features) {
  const segments = [];
  let curCoords = [];
  let curKey = null;
  const flush = () => {
    if (curCoords.length >= 2) {
      segments.push({ coords: curCoords, color: '#888888', mode: 'ordered-unknown', dashed: true });
    }
    curCoords = [];
  };
  for (const f of features) {
    if (f.kind !== 'point' || f.time != null) continue;
    const key = (f.source || '?') + '::' + (f.segmentId || '_');
    if (key !== curKey) {
      flush();
      curKey = key;
      curCoords = [f.coords];
    } else {
      curCoords.push(f.coords);
    }
  }
  flush();
  return segments;
}

function buildTrackline(features, opts) {
  // 時系列ノード収集: point(time付き) + activity端点 + visit の arrival/departure
  const nodes = [];
  for (const f of features) {
    if (f.kind === 'point' && f.time != null) {
      nodes.push({ coords: f.coords, time: f.time, activity: f.activity || null, category: f.category });
      if (f.category === 'visit' && f.timeEnd != null && f.timeEnd > f.time) {
        nodes.push({ coords: f.coords, time: f.timeEnd, activity: null, category: 'visit-depart' });
      }
    } else if (f.kind === 'line' && f.category === 'activity' && f.time != null && Array.isArray(f.coords) && f.coords.length >= 2) {
      nodes.push({ coords: f.coords[0], time: f.time, activity: f.activity || null, category: 'activity-start' });
      if (f.timeEnd != null) {
        nodes.push({ coords: f.coords[f.coords.length - 1], time: f.timeEnd, activity: f.activity || null, category: 'activity-end' });
      }
    }
  }
  nodes.sort((a, b) => a.time - b.time);

  const enableColor = !!opts.enableColor;
  const segments = [];
  let curCoords = [];
  let curMode = null;

  function flush() {
    if (curCoords.length >= 2) {
      segments.push({ coords: curCoords, color: MODE_COLORS[curMode] || MODE_COLORS.unknown, mode: curMode, dashed: curMode === 'plane' });
    }
    curCoords = [];
    curMode = null;
  }

  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1], b = nodes[i];
    const dt = (b.time - a.time) / 1000; // s
    const d = haversine(a.coords, b.coords); // m
    if (dt < 0) continue;
    const kmh = dt > 0 ? (d / dt) * 3.6 : 0;

    // モード判定: enableColor OFF なら unknown 一律
    let mode = 'unknown';
    if (enableColor) {
      mode = classifyMode(b.activity) || classifyMode(a.activity);
      if (!mode) mode = modeFromSpeed(kmh);
    }
    // GPS飛び: 速度が上限超え → 区間を切る
    const limit = MODE_LIMITS[mode] || MODE_LIMITS.unknown;
    if (kmh > limit) {
      flush();
      continue;
    }
    if (curMode !== mode) {
      flush();
      curCoords = [a.coords];
      curMode = mode;
    }
    curCoords.push(b.coords);
  }
  flush();
  return segments;
}

function computeStats(features) {
  let loaded = 0, visible = 0, unknown = 0, distance = 0;
  loaded = features.length;
  visible = features.length;
  unknown = features.filter(f => f.available.time === false).length;

  const bySeg = groupBySegment(features.filter(f => f.kind === 'point' && f.time != null));
  for (const arr of Object.values(bySeg)) {
    arr.sort((a, b) => a.time - b.time);
    for (let i = 1; i < arr.length; i++) {
      distance += haversine(arr[i - 1].coords, arr[i].coords);
    }
  }
  features.filter(f => f.kind === 'line').forEach(f => {
    for (let i = 1; i < f.coords.length; i++) distance += haversine(f.coords[i - 1], f.coords[i]);
  });
  return { loaded, visible, unknown, distanceKm: distance / 1000 };
}

// ============ メッセージハンドラ ============
self.onmessage = async (ev) => {
  const msg = ev.data;
  try {
    if (msg.type === 'parse') {
      const { name, text, kind, xlsxSheets, kmlText, iconMap } = msg;
      let features = [];
      if (kind === 'json')   features = parseTimelineJson(text);
      else if (kind === 'gpx')    features = parseGpx(text);
      else if (kind === 'kml')    features = parseKml(text, null);
      else if (kind === 'kmz')    features = parseKml(kmlText, iconMap || {});
      else if (kind === 'xlsx')   features = parseXlsxRows(xlsxSheets);
      else throw new Error('未対応の形式: ' + kind);
      self.postMessage({ type: 'parsed', requestId: msg.requestId, name, features, count: features.length });
    } else if (msg.type === 'filter') {
      const filtered = applyFilter(msg.features, msg.opts);
      const stats = computeStats(filtered);
      const trackSegments = msg.opts.buildTrackline
        ? buildTrackline(filtered, { enableColor: !!msg.opts.tracklineColor })
        : [];
      if (msg.opts.buildTrackline && msg.opts.connectUnknownTime) {
        const orderSegs = buildOrderTrackline(filtered);
        for (const s of orderSegs) trackSegments.push(s);
      }
      self.postMessage({ type: 'filtered', requestId: msg.requestId, features: filtered, stats, trackSegments });
    } else if (msg.type === 'stats') {
      self.postMessage({ type: 'stats', requestId: msg.requestId, stats: computeStats(msg.features) });
    }
  } catch (e) {
    self.postMessage({ type: 'error', requestId: msg.requestId, message: e.message || String(e) });
  }
};
