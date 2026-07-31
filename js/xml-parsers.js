/*
  TimelineMapViewer - XML パーサ (GPX / KML / KMZ)
  Worker には DOMParser が存在しないため、XML 系はメインスレッドで解析する。
  出力する Feature の形は worker.js のものと同一。ID プレフィックスも重複しない。
*/

let __xmlIdSeq = 0;
function nextId(prefix) { __xmlIdSeq++; return `${prefix}-${__xmlIdSeq}`; }

function parseIsoMs(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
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

  // routes -> rtept (GPX 1.0 の GPSBabel 出力・サイクリング/ハイキング系エディタで多用)
  //   時刻は通常持たない。個別 <name> があれば優先する。
  doc.querySelectorAll('rte').forEach((rte, ri) => {
    const rteName = textOf(rte, 'name') || `RTE ${ri + 1}`;
    const segId = `R${ri + 1}`;
    const pts = [];
    rte.querySelectorAll('rtept').forEach((pt, pi) => {
      const lat = parseFloat(pt.getAttribute('lat'));
      const lng = parseFloat(pt.getAttribute('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      const ele = parseFloat(textOf(pt, 'ele'));
      const alt = Number.isFinite(ele) ? ele : null;
      const time = parseIsoMs(textOf(pt, 'time'));
      const ptName = textOf(pt, 'name');
      const desc = textOf(pt, 'desc') || textOf(pt, 'cmt');
      pts.push([lat, lng]);
      out.push({
        id: nextId('gr'), source: 'gpx', kind: 'point',
        coords: [lat, lng], time, timeEnd: null,
        name: ptName || `${rteName} #${pi + 1}`,
        description: desc || null, descriptionIsHtml: false,
        address: null, activity: null, confidence: null,
        altitude: alt, style: null, segmentId: segId, category: 'path',
        available: { alt: alt !== null, desc: !!desc, addr: false, activity: false, confidence: false, style: false, time: time !== null }
      });
    });
    if (pts.length >= 2) {
      out.push({
        id: nextId('gL'), source: 'gpx', kind: 'line',
        coords: pts, time: null, timeEnd: null,
        name: rteName, description: null, descriptionIsHtml: false,
        address: null, activity: null, confidence: null,
        altitude: null, style: null, segmentId: segId, category: 'generic',
        available: { alt: false, desc: false, addr: false, activity: false, confidence: false, style: false, time: false }
      });
    }
  });

  return out;
}

function textOf(node, tag) {
  const el = node.querySelector(':scope > ' + tag) || node.getElementsByTagName(tag)[0];
  return el ? el.textContent.trim() : '';
}

// KML の <color> は aabbggrr（16進・# 無し・RGB が逆順）。
// これを CSS の #rrggbb と不透明度に変換する。
// 変換せず生の文字列を渡すと Canvas / CSS に無効値として捨てられ、線が意図しない色になる。
function kmlColorToCss(raw) {
  if (!raw) return null;
  const hex = String(raw).trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null;
  let a = 'ff', bb, gg, rr;
  if (hex.length === 8) {
    a = hex.slice(0, 2); bb = hex.slice(2, 4); gg = hex.slice(4, 6); rr = hex.slice(6, 8);
  } else if (hex.length === 6) {
    bb = hex.slice(0, 2); gg = hex.slice(2, 4); rr = hex.slice(4, 6);
  } else {
    return null;
  }
  return { color: ('#' + rr + gg + bb).toLowerCase(), opacity: parseInt(a, 16) / 255 };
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
    const css = kmlColorToCss(textOf(st, 'color'));
    const iconHref = st.querySelector('IconStyle > Icon > href');
    styles['#' + id] = {
      color: css ? css.color : null,
      opacity: css ? css.opacity : null,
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
        const segId = `K${i + 1}`;
        // GPX の trkseg と同じく、頂点も個別の点として出す（同一ルートを GPX/KML どちらで読んでも件数が揃う）
        // LineString は頂点ごとの時刻を持たないため、点の time は null にする
        pts.forEach((p, k) => {
          out.push({
            id: nextId('kv'), source: iconMap ? 'kmz' : 'kml', kind: 'point',
            coords: [p[0], p[1]], time: null, timeEnd: null,
            name: `${name} #${k + 1}`,
            description: desc || null, descriptionIsHtml: true,
            address: null, activity: null, confidence: null,
            altitude: p[2], style: style, segmentId: segId, category: 'path',
            available: { alt: p[2] !== null, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: false }
          });
        });
        out.push({
          id: nextId('kl'), source: iconMap ? 'kmz' : 'kml', kind: 'line',
          coords: pts.map(p => [p[0], p[1]]),
          time, timeEnd,
          name, description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: null, style: style, segmentId: segId, category: 'generic',
          available: { alt: false, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: time !== null }
        });
      }
    }
    const poly = pm.querySelector('Polygon outerBoundaryIs LinearRing coordinates');
    if (poly) {
      const pts = poly.textContent.trim().split(/\s+/).map(s => {
        const t = s.split(',').map(parseFloat);
        return t.length >= 2 ? [t[1], t[0], Number.isFinite(t[2]) ? t[2] : null] : null;
      }).filter(Boolean);
      if (pts.length >= 3) {
        const segId = `K${i + 1}`;
        // 外周の頂点も個別の点として出す（LineString と同じ扱い）
        pts.forEach((p, k) => {
          out.push({
            id: nextId('kv'), source: iconMap ? 'kmz' : 'kml', kind: 'point',
            coords: [p[0], p[1]], time: null, timeEnd: null,
            name: `${name} #${k + 1}`,
            description: desc || null, descriptionIsHtml: true,
            address: null, activity: null, confidence: null,
            altitude: p[2], style: style, segmentId: segId, category: 'path',
            available: { alt: p[2] !== null, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: false }
          });
        });
        out.push({
          id: nextId('kp'), source: iconMap ? 'kmz' : 'kml', kind: 'polygon',
          coords: [pts.map(p => [p[0], p[1]])], time, timeEnd,
          name, description: desc || null, descriptionIsHtml: true,
          address: null, activity: null, confidence: null,
          altitude: null, style: style, segmentId: segId, category: 'generic',
          available: { alt: false, desc: !!desc, addr: false, activity: false, confidence: false, style: !!style, time: time !== null }
        });
      }
    }
  });

  return out;
}

