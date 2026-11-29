/**
 * spatial-io.js
 * 完整雙向空間資料讀寫引擎：
 * - 匯入 (Import)：SHP (含 DBF UTF-8/Big5 自動解碼、PRJ 辨識與 MultiPolygon 洞口重組)、ZIP、KML、KMZ、DXF
 * - 匯出 (Export)：同步支援 UAV 航測與船隻水深測量 (主測線 + 正交檢核線) 之 SHP(ZIP)、DXF、KML、KMZ
 */
window.SpatialIO = (function () {
  const ESRI_WKT = {
    'EPSG:3826':
      'PROJCS["TWD97 / TM2 zone 121",GEOGCS["TWD97",DATUM["Taiwan_Datum_1997",SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",121],PARAMETER["scale_factor",0.9999],PARAMETER["false_easting",250000],PARAMETER["false_northing",0],UNIT["metre",1]]',
    'EPSG:3825':
      'PROJCS["TWD97 / TM2 zone 119",GEOGCS["TWD97",DATUM["Taiwan_Datum_1997",SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",119],PARAMETER["scale_factor",0.9999],PARAMETER["false_easting",250000],PARAMETER["false_northing",0],UNIT["metre",1]]',
    'EPSG:4326':
      'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["Degree",0.0174532925199433]]'
  };

  /* =========================================================================
   * 基礎工具函式：坐標辨識、幾何檢核、XML 跳脫與檔案下載
   * ========================================================================= */

  function escapeXml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function encodeUtf8Fixed(str, maxBytes, encoder) {
    const text = String(str ?? '');
    let out = new Uint8Array(0);
    for (const ch of text) {
      const chBytes = encoder.encode(ch);
      if (out.length + chBytes.length > maxBytes) break;
      const merged = new Uint8Array(out.length + chBytes.length);
      merged.set(out, 0);
      merged.set(chBytes, out.length);
      out = merged;
    }
    return out;
  }

  function detectCrsFromPrj(prjText) {
    if (!prjText || !prjText.trim()) return null;
    const upper = prjText.toUpperCase();

    if (upper.includes('PROJCS')) {
      if (upper.includes('3826') || /CENTRAL_MERIDIAN["',\s]+121(\.0+)?\b/.test(upper)) {
        return { code: 'EPSG:3826', label: 'EPSG:3826 (由 .prj 辨識)' };
      }
      if (upper.includes('3825') || /CENTRAL_MERIDIAN["',\s]+119(\.0+)?\b/.test(upper)) {
        return { code: 'EPSG:3825', label: 'EPSG:3825 (由 .prj 辨識)' };
      }
      if (upper.includes('3857') || upper.includes('MERCATOR_AUXILIARY_SPHERE')) {
        return { code: 'EPSG:3857', label: 'EPSG:3857 (由 .prj 辨識)' };
      }
      try {
        proj4(prjText, 'EPSG:3857', [250000, 2600000]);
        return { code: prjText, label: '自訂投影 (由 .prj WKT 解析)' };
      } catch (_) {
        return null;
      }
    }

    if (upper.includes('GEOGCS')) {
      if (
        upper.includes('TWD97') ||
        upper.includes('TWD_1997') ||
        upper.includes('GRS_1980') ||
        upper.includes('GRS 1980')
      ) {
        return { code: 'EPSG:3824', label: 'EPSG:3824 TWD97經緯度 (由 .prj 辨識)' };
      }
      if (upper.includes('WGS') || upper.includes('84')) {
        return { code: 'EPSG:4326', label: 'EPSG:4326 WGS84 (由 .prj 辨識)' };
      }
    }
    return null;
  }

  function guessCrsFromSampleCoord(sampleCoord, currentDisplayCRS) {
    if (!sampleCoord) return currentDisplayCRS || 'EPSG:3826';
    const [x, y] = sampleCoord;
    if (x >= -180 && x <= 180 && y >= -90 && y <= 90) {
      return 'EPSG:4326';
    }
    return currentDisplayCRS === 'EPSG:3825' ? 'EPSG:3825' : 'EPSG:3826';
  }

  function closeRing(coords) {
    if (!coords || coords.length < 3) return null;
    const ring = coords.map((p) => [p[0], p[1]]);
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) > 1e-9) {
      ring.push([first[0], first[1]]);
    }
    return ring.length >= 4 ? ring : null;
  }

  function computeSignedRingArea(ring) {
    // 正值 = 順時針 (ESRI 外環)，負值 = 逆時針 (ESRI 內洞)
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      sum += (ring[i + 1][0] - ring[i][0]) * (ring[i + 1][1] + ring[i][1]);
    }
    return sum / 2;
  }

  function getRingBbox(ring) {
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const [x, y] of ring) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    return [minX, minY, maxX, maxY];
  }

  function pointInRing(pt, ring) {
    const [px, py] = pt;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0],
        yi = ring[i][1];
      const xj = ring[j][0],
        yj = ring[j][1];
      const intersect =
        yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-18) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  /** 將單一 SHP 紀錄之多個環重組為 Polygon 或 MultiPolygon，完整保留內洞（如新北市包圍臺北市） */
  function assembleOlGeometry(rawRings, converter) {
    const outers = [];
    const holes = [];

    for (const rawRing of rawRings) {
      const closed = closeRing(rawRing);
      if (!closed) continue;
      const area = computeSignedRingArea(closed);
      const pts3857 = closed.map(([x, y]) => converter.forward([x, y]));
      if (!pts3857.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) continue;

      if (area >= 0) {
        outers.push({ rings: [pts3857], bbox: getRingBbox(pts3857) });
      } else {
        holes.push(pts3857);
      }
    }

    // 相容部分非標準工具全部輸出逆時針外環的情況
    if (!outers.length && holes.length) {
      for (const h of holes) {
        outers.push({ rings: [h], bbox: getRingBbox(h) });
      }
      holes.length = 0;
    }

    if (!outers.length) return null;

    for (const hole of holes) {
      const testPt = hole[0];
      let parent = null;
      for (const outer of outers) {
        const [minX, minY, maxX, maxY] = outer.bbox;
        if (testPt[0] >= minX && testPt[0] <= maxX && testPt[1] >= minY && testPt[1] <= maxY) {
          if (pointInRing(testPt, outer.rings[0])) {
            parent = outer;
            break;
          }
        }
      }
      if (parent) {
        parent.rings.push(hole);
      } else {
        outers.push({ rings: [hole], bbox: getRingBbox(hole) });
      }
    }

    if (outers.length === 1) {
      return new ol.geom.Polygon(outers[0].rings);
    }
    return new ol.geom.MultiPolygon(outers.map((o) => o.rings));
  }

  function buildOlFeaturesFromRecords(records, sourceCrs) {
    const converter = proj4(sourceCrs, 'EPSG:3857');
    const features = [];

    for (const rec of records) {
      const geom = assembleOlGeometry(rec.rings, converter);
      if (!geom) continue;
      const feat = new ol.Feature({ geometry: geom });
      if (rec.properties) {
        feat.setProperties(rec.properties);
      }
      features.push(feat);
    }
    return features;
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  /* =========================================================================
   * DBF 屬性表解析器（自動相容 UTF-8 與台灣政府圖資常見之 Big5 / CP950 編碼）
   * ========================================================================= */

  function parseDbfBuffer(arrayBuffer, cpgText) {
    if (!arrayBuffer || arrayBuffer.byteLength < 33) return [];
    const bytes = new Uint8Array(arrayBuffer);
    const view = new DataView(arrayBuffer);

    const numRecords = view.getUint32(4, true);
    const headerLen = view.getUint16(8, true);
    const recordLen = view.getUint16(10, true);
    const ldid = bytes[29];

    let forcedEncoding = null;
    if (cpgText) {
      const cpg = cpgText.trim().toUpperCase();
      if (cpg.includes('UTF') || cpg === '65001') forcedEncoding = 'utf-8';
      else if (cpg.includes('950') || cpg.includes('BIG5')) forcedEncoding = 'big5';
    } else if (ldid === 0x78) {
      forcedEncoding = 'big5';
    }

    const utf8Strict = new TextDecoder('utf-8', { fatal: true });
    const utf8Loose = new TextDecoder('utf-8');
    let big5Decoder = utf8Loose;
    try {
      big5Decoder = new TextDecoder('big5');
    } catch (_) {}

    function decodeFieldBytes(slice) {
      let end = slice.length;
      while (end > 0 && (slice[end - 1] === 0 || slice[end - 1] === 0x20)) end--;
      let start = 0;
      while (start < end && slice[start] === 0x20) start++;
      const trimmed = slice.subarray(start, end);
      if (!trimmed.length) return '';

      if (forcedEncoding === 'big5') return big5Decoder.decode(trimmed);
      if (forcedEncoding === 'utf-8') return utf8Loose.decode(trimmed);

      try {
        return utf8Strict.decode(trimmed);
      } catch (_) {
        return big5Decoder.decode(trimmed);
      }
    }

    const fields = [];
    let offset = 32;
    while (offset + 32 <= headerLen && bytes[offset] !== 0x0d) {
      let nameEnd = offset;
      while (nameEnd < offset + 11 && bytes[nameEnd] !== 0) nameEnd++;
      const name = utf8Loose.decode(bytes.subarray(offset, nameEnd)).trim();
      const type = String.fromCharCode(bytes[offset + 11]);
      const len = bytes[offset + 16];
      fields.push({ name, type, len });
      offset += 32;
    }

    const rows = [];
    let recOffset = headerLen;
    for (let i = 0; i < numRecords; i++) {
      if (recOffset + recordLen > bytes.length) break;
      const props = {};
      let fOff = recOffset + 1;
      for (const f of fields) {
        const rawStr = decodeFieldBytes(bytes.subarray(fOff, fOff + f.len));
        if (f.type === 'N' || f.type === 'F') {
          const num = parseFloat(rawStr);
          props[f.name] = Number.isFinite(num) ? num : rawStr;
        } else {
          props[f.name] = rawStr;
        }
        fOff += f.len;
      }
      rows.push(props);
      recOffset += recordLen;
    }
    return rows;
  }

  /* =========================================================================
   * 四大格式匯入解析器 (Import: KML / KMZ / SHP+ZIP / DXF)
   * ========================================================================= */

  function parseKmlText(kmlText) {
    const format = new ol.format.KML({ extractStyles: false });
    const rawFeatures = format.readFeatures(kmlText, {
      dataProjection: 'EPSG:4326',
      featureProjection: 'EPSG:3857'
    });

    const features = [];
    const fallbackLines = [];

    for (const f of rawFeatures) {
      const geom = f.getGeometry();
      if (!geom) continue;
      const type = geom.getType();
      const name = f.get('name') || '';

      if (type === 'Polygon' || type === 'MultiPolygon') {
        features.push(f);
      } else if (type === 'GeometryCollection') {
        geom.getGeometries().forEach((g) => {
          if (g.getType() === 'Polygon' || g.getType() === 'MultiPolygon') {
            features.push(new ol.Feature({ geometry: g, name }));
          }
        });
      } else if (type === 'LineString') {
        fallbackLines.push({ coords: geom.getCoordinates(), name });
      }
    }

    if (!features.length && fallbackLines.length) {
      for (const item of fallbackLines) {
        const ring = closeRing(item.coords);
        if (ring) {
          features.push(new ol.Feature({ geometry: new ol.geom.Polygon([ring]), name: item.name }));
        }
      }
    }

    return {
      features3857: features,
      detectedCrs: 'EPSG:4326',
      crsLabel: 'EPSG:4326 (KML 標準)'
    };
  }

  async function parseKmzBuffer(arrayBuffer) {
    if (!window.JSZip) throw new Error('JSZip 套件尚未載入。');
    const zip = await window.JSZip.loadAsync(arrayBuffer);
    const kmlEntries = Object.values(zip.files).filter(
      (f) => !f.dir && f.name.toLowerCase().endsWith('.kml')
    );
    if (!kmlEntries.length) throw new Error('KMZ 壓縮檔中找不到 .kml 檔案。');

    const mainKml =
      kmlEntries.find((f) => f.name.toLowerCase().endsWith('doc.kml')) || kmlEntries[0];
    const res = parseKmlText(await mainKml.async('string'));
    res.crsLabel = 'EPSG:4326 (KMZ 標準)';
    return res;
  }

  function extractRecordsFromShp(shpBuffer, dbfBuffer, cpgText) {
    const view = new DataView(shpBuffer);
    if (shpBuffer.byteLength < 100 || view.getInt32(0, false) !== 9994) {
      throw new Error('非有效的 ESRI Shapefile (.shp) 檔案。');
    }

    const dbfRows = dbfBuffer ? parseDbfBuffer(dbfBuffer, cpgText) : [];
    const polyRecords = [];
    const lineRecords = [];
    let offset = 100;
    let recIndex = 0;

    while (offset + 8 <= shpBuffer.byteLength) {
      const contentLengthWords = view.getInt32(offset + 4, false);
      const contentStart = offset + 8;
      const contentBytes = contentLengthWords * 2;
      if (contentBytes <= 0 || contentStart + contentBytes > shpBuffer.byteLength) break;

      const shapeType = view.getInt32(contentStart, true);
      const props = dbfRows[recIndex] || {};
      recIndex++;

      const isPoly = shapeType === 5 || shapeType === 15 || shapeType === 25;
      const isLine = shapeType === 3 || shapeType === 13 || shapeType === 23;

      if (isPoly || isLine) {
        const numParts = view.getInt32(contentStart + 36, true);
        const numPoints = view.getInt32(contentStart + 40, true);
        const partsOffset = contentStart + 44;
        const pointsOffset = partsOffset + numParts * 4;

        const parts = [];
        for (let p = 0; p < numParts; p++) {
          parts.push(view.getInt32(partsOffset + p * 4, true));
        }

        const rings = [];
        for (let p = 0; p < numParts; p++) {
          const startIdx = parts[p];
          const endIdx = p + 1 < numParts ? parts[p + 1] : numPoints;
          const ring = [];
          for (let idx = startIdx; idx < endIdx; idx++) {
            const ptPos = pointsOffset + idx * 16;
            ring.push([view.getFloat64(ptPos, true), view.getFloat64(ptPos + 8, true)]);
          }
          if (ring.length >= 3) rings.push(ring);
        }

        if (rings.length) {
          if (isPoly) polyRecords.push({ rings, properties: props });
          else lineRecords.push({ rings, properties: props });
        }
      }

      offset = contentStart + contentBytes;
    }

    const records = polyRecords.length ? polyRecords : lineRecords;
    const sampleCoord =
      records.length && records[0].rings.length && records[0].rings[0].length
        ? records[0].rings[0][0]
        : null;

    return { records, sampleCoord };
  }

  function extractRecordsFromDxf(dxfText) {
    const lines = dxfText.split(/\r?\n/);
    const records = [];
    const looseLines = [];

    let inEntities = false;
    let entityType = null;
    let lwVerts = [];
    let lwCurX = null;
    let inHeavyPolyline = false;
    let heavyVerts = [];
    let vtxX = null;
    let vtxY = null;
    let lineCoords = {};

    function flushEntity() {
      if (entityType === 'LWPOLYLINE') {
        if (lwVerts.length >= 3) records.push({ rings: [lwVerts], properties: {} });
        lwVerts = [];
        lwCurX = null;
      } else if (entityType === 'VERTEX' && inHeavyPolyline) {
        if (vtxX !== null && vtxY !== null) heavyVerts.push([vtxX, vtxY]);
        vtxX = null;
        vtxY = null;
      } else if (entityType === 'LINE') {
        if (
          lineCoords.x1 !== undefined &&
          lineCoords.y1 !== undefined &&
          lineCoords.x2 !== undefined &&
          lineCoords.y2 !== undefined
        ) {
          looseLines.push([
            [lineCoords.x1, lineCoords.y1],
            [lineCoords.x2, lineCoords.y2]
          ]);
        }
        lineCoords = {};
      }
    }

    for (let i = 0; i + 1 < lines.length; i += 2) {
      const code = lines[i].trim();
      const val = lines[i + 1].trim();
      if (code === '2' && val === 'ENTITIES') {
        inEntities = true;
        continue;
      }
      if (code === '0' && val === 'ENDSEC') {
        if (inEntities) flushEntity();
        inEntities = false;
        continue;
      }
      if (!inEntities) continue;

      if (code === '0') {
        flushEntity();
        if (val === 'POLYLINE') {
          inHeavyPolyline = true;
          heavyVerts = [];
          entityType = 'POLYLINE';
        } else if (val === 'SEQEND') {
          if (inHeavyPolyline && heavyVerts.length >= 3) {
            records.push({ rings: [heavyVerts], properties: {} });
          }
          inHeavyPolyline = false;
          heavyVerts = [];
          entityType = null;
        } else {
          entityType = val;
        }
        continue;
      }

      if (entityType === 'LWPOLYLINE') {
        if (code === '10') lwCurX = parseFloat(val);
        else if (code === '20' && lwCurX !== null) {
          const y = parseFloat(val);
          if (Number.isFinite(lwCurX) && Number.isFinite(y)) lwVerts.push([lwCurX, y]);
          lwCurX = null;
        }
      } else if (entityType === 'VERTEX' && inHeavyPolyline) {
        if (code === '10') vtxX = parseFloat(val);
        else if (code === '20') vtxY = parseFloat(val);
      } else if (entityType === 'LINE') {
        if (code === '10') lineCoords.x1 = parseFloat(val);
        else if (code === '20') lineCoords.y1 = parseFloat(val);
        else if (code === '11') lineCoords.x2 = parseFloat(val);
        else if (code === '21') lineCoords.y2 = parseFloat(val);
      }
    }
    flushEntity();

    // 若無封閉聚合線，嘗試將頭尾相接之 LINE 縫合成多邊形
    if (!records.length && looseLines.length >= 3) {
      const tol = 0.05;
      const used = new Array(looseLines.length).fill(false);
      for (let i = 0; i < looseLines.length; i++) {
        if (used[i]) continue;
        used[i] = true;
        const chain = [looseLines[i][0], looseLines[i][1]];
        let extended = true;
        while (extended) {
          extended = false;
          const tail = chain[chain.length - 1];
          for (let j = 0; j < looseLines.length; j++) {
            if (used[j]) continue;
            const [a, b] = looseLines[j];
            if (Math.hypot(tail[0] - a[0], tail[1] - a[1]) <= tol) {
              chain.push(b);
              used[j] = true;
              extended = true;
              break;
            } else if (Math.hypot(tail[0] - b[0], tail[1] - b[1]) <= tol) {
              chain.push(a);
              used[j] = true;
              extended = true;
              break;
            }
          }
        }
        if (chain.length >= 3) records.push({ rings: [chain], properties: {} });
      }
    }

    const sampleCoord =
      records.length && records[0].rings.length && records[0].rings[0].length
        ? records[0].rings[0][0]
        : null;

    return { records, sampleCoord };
  }

  async function extractShpBundleFromZip(arrayBuffer) {
    if (!window.JSZip) throw new Error('JSZip 套件尚未載入。');
    const zip = await window.JSZip.loadAsync(arrayBuffer);
    const files = Object.values(zip.files).filter((f) => !f.dir);
    const shpFile = files.find((f) => f.name.toLowerCase().endsWith('.shp'));
    if (!shpFile) throw new Error('此 ZIP 檔中未包含 .shp 檔案。');

    const baseLower = shpFile.name.slice(0, -4).toLowerCase();
    const prjFile = files.find((f) => f.name.toLowerCase() === `${baseLower}.prj`);
    const dbfFile = files.find((f) => f.name.toLowerCase() === `${baseLower}.dbf`);
    const cpgFile = files.find((f) => f.name.toLowerCase() === `${baseLower}.cpg`);

    return {
      shpBuffer: await shpFile.async('arraybuffer'),
      dbfBuffer: dbfFile ? await dbfFile.async('arraybuffer') : null,
      prjText: prjFile ? await prjFile.async('string') : null,
      cpgText: cpgFile ? await cpgFile.async('string') : null,
      shpName: shpFile.name
    };
  }

  /* =========================================================================
   * 雙模式匯出生成器 (Export: UAV 航測 / 水深測量)
   * ========================================================================= */

  function transformCoordsArray(coords, fromCrs, toCrs) {
    if (fromCrs === toCrs) return coords.map((p) => [p[0], p[1]]);
    const conv = proj4(fromCrs, toCrs);
    return coords.map((p) => conv.forward([p[0], p[1]]));
  }

  function resolveIncludeSub(options) {
    return options.includeSub !== undefined ? Boolean(options.includeSub) : Boolean(options.includeWaypoints);
  }

  /** 1. 產生 KML 字串 (強制 EPSG:4326) */
  function buildKmlString(plan, aoiMetricRing, params, options) {
    const isBathy = plan.mode === 'bathy';
    const includeSub = resolveIncludeSub(options);
    const alt = isBathy ? 0 : Number(params.altitude) || 80;
    const altMode = isBathy ? 'clampToGround' : 'relativeToGround';
    const safeName = escapeXml(options.baseName || 'Survey_Plan');

    const path4326 = transformCoordsArray(plan.pathCoords, plan.metricCRS, 'EPSG:4326');
    const aoi4326 = aoiMetricRing
      ? transformCoordsArray(aoiMetricRing, plan.metricCRS, 'EPSG:4326')
      : null;

    const desc = isBathy
      ? [
          `施測模式: 水深測量 (${plan.sonarLabel})`,
          `測區面積: ${(plan.areaM2 / 10000).toFixed(2)} 公頃 (${Math.round(plan.areaM2)} m²)`,
          `總測線長: ${plan.totalDistanceM.toFixed(1)} m (主測線 ${plan.mainDistanceM.toFixed(1)} m / 檢核線 ${plan.checkDistanceM.toFixed(1)} m)`,
          `預估總花時: ${plan.totalTimeMinutes.toFixed(1)} 分鐘 (含 10 分鐘整備)`,
          `主線方位角: ${plan.azimuthDeg}° | 船隻速度: ${plan.speedKnots} 節 (${plan.speedMs.toFixed(2)} m/s)`,
          `航線間距: ${plan.lineSpacing} m | 檢核線間距: ${plan.checkSpacing} m`
        ].join('\n')
      : [
          `施測模式: UAV 航空攝影測量`,
          `測區面積: ${(plan.areaM2 / 10000).toFixed(2)} 公頃 (${Math.round(plan.areaM2)} m²)`,
          `飛行總路徑: ${plan.totalDistanceM.toFixed(1)} m`,
          `預估總花時: ${plan.totalTimeMinutes.toFixed(1)} 分鐘 (含 10 分鐘整備)`,
          `航線方位角: ${params.azimuth}° | 相對航高: ${alt} m | 速度: ${params.speed} m/s`,
          `航帶間距: ${plan.lineSpacing.toFixed(1)} m | 曝光間距: ${plan.frontSpacing.toFixed(1)} m`,
          `預估拍照張數: ${plan.photoCount} 張`
        ].join('\n');

    let body = '';

    if (options.includeAoi && aoi4326 && aoi4326.length >= 4) {
      const ringStr = aoi4326.map((p) => `${p[0].toFixed(7)},${p[1].toFixed(7)},0`).join(' ');
      body += `
    <Folder>
      <name>${isBathy ? 'AOI_施測範圍' : 'AOI_飛行範圍'}</name>
      <Placemark>
        <name>${safeName}_AOI</name>
        <styleUrl>#aoiStyle</styleUrl>
        <Polygon>
          <tessellate>1</tessellate>
          <outerBoundaryIs><LinearRing><coordinates>${ringStr}</coordinates></LinearRing></outerBoundaryIs>
        </Polygon>
      </Placemark>
    </Folder>`;
    }

    if (options.includePath && path4326.length >= 2) {
      const lineStr = path4326
        .map((p) => `${p[0].toFixed(7)},${p[1].toFixed(7)},${alt}`)
        .join(' ');
      body += `
    <Folder>
      <name>${isBathy ? '水深主測線' : 'UAV_規劃飛行路徑'}</name>
      <Placemark>
        <name>${safeName}_${isBathy ? 'MainLines' : 'FlightPath'}</name>
        <description><![CDATA[${desc}]]></description>
        <styleUrl>#${isBathy ? 'bathyMainStyle' : 'pathStyle'}</styleUrl>
        <LineString>
          <tessellate>1</tessellate>
          <altitudeMode>${altMode}</altitudeMode>
          <coordinates>${lineStr}</coordinates>
        </LineString>
      </Placemark>
    </Folder>`;
    }

    if (includeSub) {
      if (isBathy && plan.checkLineSegments && plan.checkLineSegments.length) {
        const chkMarks = plan.checkLineSegments
          .map((seg, i) => {
            const seg4326 = transformCoordsArray(seg, plan.metricCRS, 'EPSG:4326');
            const segStr = seg4326.map((p) => `${p[0].toFixed(7)},${p[1].toFixed(7)},0`).join(' ');
            return `
      <Placemark>
        <name>CHK_${String(i + 1).padStart(3, '0')}</name>
        <styleUrl>#bathyCheckStyle</styleUrl>
        <LineString>
          <tessellate>1</tessellate>
          <altitudeMode>clampToGround</altitudeMode>
          <coordinates>${segStr}</coordinates>
        </LineString>
      </Placemark>`;
          })
          .join('');
        body += `
    <Folder>
      <name>水深檢核線 (${plan.checkLineSegments.length})</name>${chkMarks}
    </Folder>`;
      } else if (!isBathy && plan.waypointCoords && plan.waypointCoords.length) {
        const wp4326 = transformCoordsArray(plan.waypointCoords, plan.metricCRS, 'EPSG:4326');
        const wpMarks = wp4326
          .map(
            (p, i) => `
      <Placemark>
        <name>WP_${String(i + 1).padStart(4, '0')}</name>
        <styleUrl>#wpStyle</styleUrl>
        <Point>
          <altitudeMode>relativeToGround</altitudeMode>
          <coordinates>${p[0].toFixed(7)},${p[1].toFixed(7)},${alt}</coordinates>
        </Point>
      </Placemark>`
          )
          .join('');
        body += `
    <Folder>
      <name>UAV_曝光拍照點位 (${wp4326.length})</name>${wpMarks}
    </Folder>`;
      }
    }

    return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
  <Document>
    <name>${safeName}</name>
    <description><![CDATA[${desc}]]></description>
    <Style id="aoiStyle">
      <LineStyle><color>fff8bd38</color><width>2.5</width></LineStyle>
      <PolyStyle><color>40f8bd38</color></PolyStyle>
    </Style>
    <Style id="pathStyle">
      <LineStyle><color>ff81b910</color><width>3</width></LineStyle>
    </Style>
    <Style id="bathyMainStyle">
      <LineStyle><color>ffd4b606</color><width>3</width></LineStyle>
    </Style>
    <Style id="bathyCheckStyle">
      <LineStyle><color>ff1673f9</color><width>2.8</width></LineStyle>
    </Style>
    <Style id="wpStyle">
      <IconStyle>
        <color>ff0b9ef5</color>
        <scale>0.55</scale>
        <Icon><href>http://maps.google.com/mapfiles/kml/shapes/placemark_circle.png</href></Icon>
      </IconStyle>
      <LabelStyle><scale>0</scale></LabelStyle>
    </Style>${body}
  </Document>
</kml>`;
  }

  /** 2. 產生 KMZ Blob */
  async function buildKmzBlob(plan, aoiMetricRing, params, options) {
    if (!window.JSZip) throw new Error('JSZip 套件尚未載入。');
    const zip = new window.JSZip();
    zip.file('doc.kml', buildKmlString(plan, aoiMetricRing, params, options));
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  /** 3. 產生 AutoCAD R12 (AC1009) 分層 DXF 字串 */
  function buildDxfString(plan, aoiMetricRing, params, targetCrs, options) {
    const isBathy = plan.mode === 'bathy';
    const includeSub = resolveIncludeSub(options);
    const alt = isBathy ? 0 : Number(params.altitude) || 80;
    const isMetric = targetCrs !== 'EPSG:4326';
    const dec = isMetric ? 3 : 7;

    const pathOut = options.includePath
      ? transformCoordsArray(plan.pathCoords, plan.metricCRS, targetCrs)
      : [];
    const aoiOut =
      options.includeAoi && aoiMetricRing
        ? transformCoordsArray(aoiMetricRing, plan.metricCRS, targetCrs)
        : [];
    const checkOutList =
      includeSub && isBathy && plan.checkLineSegments
        ? plan.checkLineSegments.map((seg) => transformCoordsArray(seg, plan.metricCRS, targetCrs))
        : [];
    const wpOut =
      includeSub && !isBathy && plan.waypointCoords
        ? transformCoordsArray(plan.waypointCoords, plan.metricCRS, targetCrs)
        : [];

    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    const expandBbox = (pts) => {
      for (const [x, y] of pts) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    };
    expandBbox(pathOut);
    expandBbox(aoiOut);
    expandBbox(wpOut);
    checkOutList.forEach(expandBbox);

    if (!Number.isFinite(minX)) {
      throw new Error('沒有可匯出的圖徵（例如檢核線間距設為 0），請調整勾選項目。');
    }

    const out = [];
    const add = (code, val) => out.push(String(code), String(val));
    const mainLayer = isBathy ? 'BATHY_MAIN' : 'UAV_PATH';
    const subLayer = isBathy ? 'BATHY_CHECK' : 'UAV_WAYPOINTS';

    add(0, 'SECTION'); add(2, 'HEADER');
    add(9, '$ACADVER'); add(1, 'AC1009');
    add(9, '$INSUNITS'); add(70, isMetric ? 6 : 0);
    add(9, '$EXTMIN'); add(10, minX.toFixed(dec)); add(20, minY.toFixed(dec)); add(30, '0.0');
    add(9, '$EXTMAX'); add(10, maxX.toFixed(dec)); add(20, maxY.toFixed(dec)); add(30, alt.toFixed(2));
    add(0, 'ENDSEC');

    add(0, 'SECTION'); add(2, 'TABLES');
    add(0, 'TABLE'); add(2, 'LAYER'); add(70, 3);
    for (const l of [
      { name: mainLayer, color: isBathy ? 4 : 3 },
      { name: subLayer, color: isBathy ? 1 : 2 },
      { name: 'AOI_BOUNDARY', color: isBathy ? 3 : 4 }
    ]) {
      add(0, 'LAYER'); add(2, l.name); add(70, 0); add(62, l.color); add(6, 'CONTINUOUS');
    }
    add(0, 'ENDTAB'); add(0, 'ENDSEC');

    add(0, 'SECTION'); add(2, 'ENTITIES');

    if (aoiOut.length >= 4) {
      add(0, 'POLYLINE'); add(8, 'AOI_BOUNDARY'); add(66, 1);
      add(10, '0.0'); add(20, '0.0'); add(30, '0.0'); add(70, 1);
      for (let i = 0; i < aoiOut.length - 1; i++) {
        add(0, 'VERTEX'); add(8, 'AOI_BOUNDARY');
        add(10, aoiOut[i][0].toFixed(dec)); add(20, aoiOut[i][1].toFixed(dec)); add(30, '0.0');
      }
      add(0, 'SEQEND'); add(8, 'AOI_BOUNDARY');
    }

    if (pathOut.length >= 2) {
      add(0, 'POLYLINE'); add(8, mainLayer); add(66, 1);
      add(10, '0.0'); add(20, '0.0'); add(30, alt.toFixed(2)); add(70, 0);
      for (const [x, y] of pathOut) {
        add(0, 'VERTEX'); add(8, mainLayer);
        add(10, x.toFixed(dec)); add(20, y.toFixed(dec)); add(30, alt.toFixed(2));
      }
      add(0, 'SEQEND'); add(8, mainLayer);
    }

    if (checkOutList.length) {
      for (const segOut of checkOutList) {
        add(0, 'POLYLINE'); add(8, subLayer); add(66, 1);
        add(10, '0.0'); add(20, '0.0'); add(30, '0.0'); add(70, 0);
        for (const [x, y] of segOut) {
          add(0, 'VERTEX'); add(8, subLayer);
          add(10, x.toFixed(dec)); add(20, y.toFixed(dec)); add(30, '0.0');
        }
        add(0, 'SEQEND'); add(8, subLayer);
      }
    }

    if (wpOut.length) {
      for (const [x, y] of wpOut) {
        add(0, 'POINT'); add(8, subLayer);
        add(10, x.toFixed(dec)); add(20, y.toFixed(dec)); add(30, alt.toFixed(2));
        if (isMetric) {
          add(0, 'CIRCLE'); add(8, subLayer);
          add(10, x.toFixed(dec)); add(20, y.toFixed(dec)); add(30, alt.toFixed(2));
          add(40, '1.2');
        }
      }
    }

    add(0, 'ENDSEC'); add(0, 'EOF');
    return out.join('\r\n') + '\r\n';
  }

  /** 4. 二進位 ESRI Shapefile 生成器 (.shp + .shx + .dbf + .prj + .cpg) */
  function buildDbfUint8(fields, records) {
    const encoder = new TextEncoder();
    const headerLen = 32 + fields.length * 32 + 1;
    const recordLen = 1 + fields.reduce((s, f) => s + f.len, 0);
    const totalLen = headerLen + records.length * recordLen + 1;

    const buf = new ArrayBuffer(totalLen);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);

    const now = new Date();
    bytes[0] = 0x03;
    bytes[1] = now.getFullYear() - 1900;
    bytes[2] = now.getMonth() + 1;
    bytes[3] = now.getDate();
    view.setUint32(4, records.length, true);
    view.setUint16(8, headerLen, true);
    view.setUint16(10, recordLen, true);

    let offset = 32;
    for (const f of fields) {
      bytes.set(encoder.encode(f.name.slice(0, 10)), offset);
      bytes[offset + 11] = f.type.charCodeAt(0);
      bytes[offset + 16] = f.len;
      bytes[offset + 17] = f.dec || 0;
      offset += 32;
    }
    bytes[offset++] = 0x0d;

    for (const rec of records) {
      bytes[offset++] = 0x20;
      for (const f of fields) {
        bytes.fill(0x20, offset, offset + f.len);
        const rawVal = rec[f.name];
        if (f.type === 'N') {
          const num = Number(rawVal);
          const strVal = Number.isFinite(num) ? num.toFixed(f.dec || 0) : '0';
          const enc = encoder.encode(strVal.slice(-f.len));
          bytes.set(enc, offset + f.len - enc.length);
        } else {
          const enc = encodeUtf8Fixed(rawVal, f.len, encoder);
          bytes.set(enc, offset);
        }
        offset += f.len;
      }
    }

    bytes[totalLen - 1] = 0x1a;
    return bytes;
  }

  function buildShpAndShx(shapeType, geometries) {
    let globalMinX = Infinity,
      globalMinY = Infinity,
      globalMaxX = -Infinity,
      globalMaxY = -Infinity;
    const recordBuffers = [];

    for (const geom of geometries) {
      if (shapeType === 1) {
        const [x, y] = geom;
        if (x < globalMinX) globalMinX = x;
        if (y < globalMinY) globalMinY = y;
        if (x > globalMaxX) globalMaxX = x;
        if (y > globalMaxY) globalMaxY = y;

        const rBuf = new ArrayBuffer(20);
        const rView = new DataView(rBuf);
        rView.setInt32(0, 1, true);
        rView.setFloat64(4, x, true);
        rView.setFloat64(12, y, true);
        recordBuffers.push(rBuf);
      } else {
        let pts = geom.map((p) => [p[0], p[1]]);
        if (shapeType === 5) {
          pts = closeRing(pts) || pts;
          if (computeSignedRingArea(pts) < 0) pts.reverse();
        }
        let minX = Infinity,
          minY = Infinity,
          maxX = -Infinity,
          maxY = -Infinity;
        for (const [x, y] of pts) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
        if (minX < globalMinX) globalMinX = minX;
        if (minY < globalMinY) globalMinY = minY;
        if (maxX > globalMaxX) globalMaxX = maxX;
        if (maxY > globalMaxY) globalMaxY = maxY;

        const rBuf = new ArrayBuffer(48 + pts.length * 16);
        const rView = new DataView(rBuf);
        rView.setInt32(0, shapeType, true);
        rView.setFloat64(4, minX, true);
        rView.setFloat64(12, minY, true);
        rView.setFloat64(20, maxX, true);
        rView.setFloat64(28, maxY, true);
        rView.setInt32(36, 1, true);
        rView.setInt32(40, pts.length, true);
        rView.setInt32(44, 0, true);
        let pos = 48;
        for (const [x, y] of pts) {
          rView.setFloat64(pos, x, true);
          rView.setFloat64(pos + 8, y, true);
          pos += 16;
        }
        recordBuffers.push(rBuf);
      }
    }

    const totalShpBytes = 100 + recordBuffers.reduce((s, b) => s + 8 + b.byteLength, 0);
    const totalShxBytes = 100 + recordBuffers.length * 8;
    const shpBuf = new ArrayBuffer(totalShpBytes);
    const shxBuf = new ArrayBuffer(totalShxBytes);
    const shpView = new DataView(shpBuf);
    const shxView = new DataView(shxBuf);
    const shpBytes = new Uint8Array(shpBuf);

    function writeHeader(view, fileBytes) {
      view.setInt32(0, 9994, false);
      view.setInt32(24, fileBytes / 2, false);
      view.setInt32(28, 1000, true);
      view.setInt32(32, shapeType, true);
      view.setFloat64(36, Number.isFinite(globalMinX) ? globalMinX : 0, true);
      view.setFloat64(44, Number.isFinite(globalMinY) ? globalMinY : 0, true);
      view.setFloat64(52, Number.isFinite(globalMaxX) ? globalMaxX : 0, true);
      view.setFloat64(60, Number.isFinite(globalMaxY) ? globalMaxY : 0, true);
    }

    writeHeader(shpView, totalShpBytes);
    writeHeader(shxView, totalShxBytes);

    let shpOffset = 100;
    let shxOffset = 100;
    recordBuffers.forEach((rBuf, idx) => {
      const contentWords = rBuf.byteLength / 2;
      shxView.setInt32(shxOffset, shpOffset / 2, false);
      shxView.setInt32(shxOffset + 4, contentWords, false);
      shxOffset += 8;

      shpView.setInt32(shpOffset, idx + 1, false);
      shpView.setInt32(shpOffset + 4, contentWords, false);
      shpBytes.set(new Uint8Array(rBuf), shpOffset + 8);
      shpOffset += 8 + rBuf.byteLength;
    });

    return { shp: new Uint8Array(shpBuf), shx: new Uint8Array(shxBuf) };
  }

  async function buildShpZipBlob(plan, aoiMetricRing, params, targetCrs, options) {
    if (!window.JSZip) throw new Error('JSZip 套件尚未載入。');
    const zip = new window.JSZip();
    const wkt = ESRI_WKT[targetCrs] || ESRI_WKT['EPSG:3826'];
    const isBathy = plan.mode === 'bathy';
    const includeSub = resolveIncludeSub(options);
    const base = options.baseName || 'Survey_Plan';
    let layerCount = 0;

    function addLayerToZip(layerName, shapeType, geoms, fields, records) {
      const { shp, shx } = buildShpAndShx(shapeType, geoms);
      zip.file(`${layerName}.shp`, shp);
      zip.file(`${layerName}.shx`, shx);
      zip.file(`${layerName}.dbf`, buildDbfUint8(fields, records));
      zip.file(`${layerName}.prj`, wkt);
      zip.file(`${layerName}.cpg`, 'UTF-8');
      layerCount++;
    }

    if (options.includePath && plan.pathCoords && plan.pathCoords.length >= 2) {
      const pathOut = transformCoordsArray(plan.pathCoords, plan.metricCRS, targetCrs);
      if (isBathy) {
        addLayerToZip(
          `${base}_main_lines`,
          3,
          [pathOut],
          [
            { name: 'NAME', type: 'C', len: 48 },
            { name: 'SONAR', type: 'C', len: 20 },
            { name: 'CRS', type: 'C', len: 12 },
            { name: 'MAIN_M', type: 'N', len: 12, dec: 2 },
            { name: 'TOTAL_M', type: 'N', len: 12, dec: 2 },
            { name: 'TIME_MIN', type: 'N', len: 10, dec: 2 },
            { name: 'SPEED_KT', type: 'N', len: 8, dec: 1 },
            { name: 'LINE_SP_M', type: 'N', len: 8, dec: 1 },
            { name: 'CHK_SP_M', type: 'N', len: 8, dec: 1 },
            { name: 'AZIMUTH', type: 'N', len: 8, dec: 1 }
          ],
          [
            {
              NAME: base,
              SONAR: plan.sonarLabel,
              CRS: targetCrs,
              MAIN_M: plan.mainDistanceM,
              TOTAL_M: plan.totalDistanceM,
              TIME_MIN: plan.totalTimeMinutes,
              SPEED_KT: plan.speedKnots,
              LINE_SP_M: plan.lineSpacing,
              CHK_SP_M: plan.checkSpacing,
              AZIMUTH: plan.azimuthDeg
            }
          ]
        );
      } else {
        const alt = Number(params.altitude) || 80;
        addLayerToZip(
          `${base}_path`,
          3,
          [pathOut],
          [
            { name: 'NAME', type: 'C', len: 48 },
            { name: 'CRS', type: 'C', len: 12 },
            { name: 'DIST_M', type: 'N', len: 12, dec: 2 },
            { name: 'TIME_MIN', type: 'N', len: 10, dec: 2 },
            { name: 'SPEED_MS', type: 'N', len: 8, dec: 1 },
            { name: 'AZIMUTH', type: 'N', len: 8, dec: 1 },
            { name: 'ALT_M', type: 'N', len: 8, dec: 1 },
            { name: 'SIDE_SP_M', type: 'N', len: 8, dec: 2 },
            { name: 'FRONT_SP_M', type: 'N', len: 8, dec: 2 },
            { name: 'PHOTOS', type: 'N', len: 8, dec: 0 }
          ],
          [
            {
              NAME: base,
              CRS: targetCrs,
              DIST_M: plan.totalDistanceM,
              TIME_MIN: plan.totalTimeMinutes,
              SPEED_MS: Number(params.speed) || 5,
              AZIMUTH: Number(params.azimuth) || 0,
              ALT_M: alt,
              SIDE_SP_M: plan.lineSpacing,
              FRONT_SP_M: plan.frontSpacing,
              PHOTOS: plan.photoCount
            }
          ]
        );
      }
    }

    if (includeSub) {
      if (isBathy && plan.checkLineSegments && plan.checkLineSegments.length) {
        const chkGeoms = plan.checkLineSegments.map((seg) =>
          transformCoordsArray(seg, plan.metricCRS, targetCrs)
        );
        const chkRecords = plan.checkLineSegments.map((seg, idx) => ({
          CHK_ID: `CHK_${String(idx + 1).padStart(3, '0')}`,
          LEN_M: Math.hypot(seg[1][0] - seg[0][0], seg[1][1] - seg[0][1]),
          AZIMUTH: plan.checkAzimuthDeg,
          CRS: targetCrs
        }));
        addLayerToZip(
          `${base}_check_lines`,
          3,
          chkGeoms,
          [
            { name: 'CHK_ID', type: 'C', len: 12 },
            { name: 'LEN_M', type: 'N', len: 12, dec: 2 },
            { name: 'AZIMUTH', type: 'N', len: 8, dec: 1 },
            { name: 'CRS', type: 'C', len: 12 }
          ],
          chkRecords
        );
      } else if (!isBathy && plan.waypointCoords && plan.waypointCoords.length) {
        const alt = Number(params.altitude) || 80;
        const wpOut = transformCoordsArray(plan.waypointCoords, plan.metricCRS, targetCrs);
        const dec = targetCrs === 'EPSG:4326' ? 7 : 3;
        addLayerToZip(
          `${base}_waypoints`,
          1,
          wpOut,
          [
            { name: 'WP_ID', type: 'N', len: 8, dec: 0 },
            { name: 'COORD_X', type: 'N', len: 14, dec },
            { name: 'COORD_Y', type: 'N', len: 14, dec },
            { name: 'ALT_M', type: 'N', len: 8, dec: 1 },
            { name: 'CRS', type: 'C', len: 12 }
          ],
          wpOut.map((pt, idx) => ({
            WP_ID: idx + 1,
            COORD_X: pt[0],
            COORD_Y: pt[1],
            ALT_M: alt,
            CRS: targetCrs
          }))
        );
      }
    }

    if (options.includeAoi && aoiMetricRing && aoiMetricRing.length >= 4) {
      const aoiOut = transformCoordsArray(aoiMetricRing, plan.metricCRS, targetCrs);
      addLayerToZip(
        `${base}_aoi`,
        5,
        [aoiOut],
        [
          { name: 'NAME', type: 'C', len: 48 },
          { name: 'AREA_M2', type: 'N', len: 14, dec: 2 },
          { name: 'AREA_HA', type: 'N', len: 10, dec: 4 },
          { name: 'CRS', type: 'C', len: 12 }
        ],
        [
          {
            NAME: `${base}_AOI`,
            AREA_M2: plan.areaM2,
            AREA_HA: plan.areaM2 / 10000,
            CRS: targetCrs
          }
        ]
      );
    }

    if (layerCount === 0) {
      throw new Error('沒有可匯出的圖徵（例如檢核線間距設為 0），請調整勾選項目。');
    }

    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  }

  return {
    detectCrsFromPrj,
    guessCrsFromSampleCoord,
    buildOlFeaturesFromRecords,
    parseKmlText,
    parseKmzBuffer,
    extractRecordsFromShp,
    extractRecordsFromDxf,
    extractShpBundleFromZip,
    buildKmlString,
    buildKmzBlob,
    buildDxfString,
    buildShpZipBlob,
    downloadBlob
  };
})();