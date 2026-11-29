/**
 * uav-planner.js
 * 支援：1. UAV 航空攝影測量航線規劃  2. 船隻水深測量 (主測線 + 正交檢核線 + 節數換算)
 */
window.UavPlanner = (function () {
  const KNOT_TO_MS = 1852 / 3600; // 1 節 ≈ 0.514444 m/s

  const CAMERA_PRESETS = {
    P4RTK: { name: 'DJI Phantom 4 RTK', sensorW: 13.2, sensorH: 8.8, focalLength: 8.8, imageW: 5472, minShutterInterval: 2.0 },
    M3E: { name: 'DJI Mavic 3E', sensorW: 17.3, sensorH: 13.0, focalLength: 12.29, imageW: 5280, minShutterInterval: 0.7 },
    P1_35: { name: 'DJI Zenmuse P1 (35mm)', sensorW: 35.9, sensorH: 24.0, focalLength: 35.0, imageW: 8192, minShutterInterval: 0.7 }
  };

  const SONAR_PRESETS = {
    single: { label: '單音束', defaultKnots: 5, minKnots: 4, maxKnots: 8 },
    multi: { label: '多音束', defaultKnots: 4, minKnots: 3, maxKnots: 6 },
    sidescan: { label: '側掃聲納', defaultKnots: 3, minKnots: 2, maxKnots: 5 }
  };

  function resolveMetricCRS(displayCRS, ring3857) {
    if (displayCRS === 'EPSG:3825' || displayCRS === 'EPSG:3826') return displayCRS;
    let sumLon = 0;
    const count = ring3857.length - 1;
    for (let i = 0; i < count; i++) {
      sumLon += ol.proj.transform(ring3857[i], 'EPSG:3857', 'EPSG:4326')[0];
    }
    return sumLon / Math.max(1, count) < 120.0 ? 'EPSG:3825' : 'EPSG:3826';
  }

  function computePolygonArea(ring) {
    let area = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      area += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    }
    return Math.abs(area) / 2;
  }

  function computeCentroid(ring) {
    let sx = 0, sy = 0;
    const n = ring.length - 1;
    for (let i = 0; i < n; i++) {
      sx += ring[i][0];
      sy += ring[i][1];
    }
    return [sx / n, sy / n];
  }

  function generateSwathLines(ringMetric, centroid, azimuthDeg, lineSpacing, overshoot, frontSpacing) {
    const [cx, cy] = centroid;
    const rad = (azimuthDeg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);

    const rotatedRing = ringMetric.map(([x, y]) => {
      const dx = x - cx, dy = y - cy;
      return [dx * cosA - dy * sinA, dx * sinA + dy * cosA];
    });

    let minX = Infinity, maxX = -Infinity;
    for (const [rx] of rotatedRing) {
      if (rx < minX) minX = rx;
      if (rx > maxX) maxX = rx;
    }

    const numLines = Math.max(1, Math.ceil((maxX - minX) / lineSpacing));
    const startX = (minX + maxX) / 2 - ((numLines - 1) * lineSpacing) / 2;
    const toWorld = ([rx, ry]) => [cx + rx * cosA + ry * sinA, cy - rx * sinA + ry * cosA];

    const continuousPath = [];
    const individualSegments = [];
    const waypoints = [];
    let reverseDir = false;

    for (let i = 0; i < numLines; i++) {
      const scanX = startX + i * lineSpacing;
      const intersectionsY = [];

      for (let j = 0; j < rotatedRing.length - 1; j++) {
        const [x1, y1] = rotatedRing[j];
        const [x2, y2] = rotatedRing[j + 1];
        if ((x1 <= scanX && scanX < x2) || (x2 <= scanX && scanX < x1)) {
          intersectionsY.push(y1 + ((scanX - x1) / (x2 - x1)) * (y2 - y1));
        }
      }

      if (intersectionsY.length < 2) continue;
      intersectionsY.sort((a, b) => a - b);

      const segments = [];
      for (let k = 0; k + 1 < intersectionsY.length; k += 2) {
        let yStart = intersectionsY[k];
        let yEnd = intersectionsY[k + 1];
        if (k === 0) yStart -= overshoot;
        if (k + 2 >= intersectionsY.length) yEnd += overshoot;
        segments.push([yStart, yEnd]);
      }

      if (reverseDir) segments.reverse();

      for (const [yLow, yHigh] of segments) {
        const pStartRot = reverseDir ? [scanX, yHigh] : [scanX, yLow];
        const pEndRot = reverseDir ? [scanX, yLow] : [scanX, yHigh];
        const pStartW = toWorld(pStartRot);
        const pEndW = toWorld(pEndRot);

        continuousPath.push(pStartW, pEndW);
        individualSegments.push([pStartW, pEndW]);

        if (frontSpacing > 0) {
          const segLen = Math.abs(yHigh - yLow);
          const dirSign = reverseDir ? -1 : 1;
          for (let d = 0; d <= segLen; d += frontSpacing) {
            waypoints.push(toWorld([scanX, pStartRot[1] + dirSign * d]));
          }
          if (segLen % frontSpacing > frontSpacing * 0.25) waypoints.push(pEndW);
        }
      }
      reverseDir = !reverseDir;
    }

    return { continuousPath, individualSegments, waypoints };
  }

  function computePolylineLength(coords) {
    let dist = 0;
    for (let i = 0; i < coords.length - 1; i++) {
      dist += Math.hypot(coords[i + 1][0] - coords[i][0], coords[i + 1][1] - coords[i][1]);
    }
    return dist;
  }

  function generatePlan(polygonGeom3857, params, displayCRS) {
    const rawRing3857 = polygonGeom3857.getCoordinates()[0];
    if (!rawRing3857 || rawRing3857.length < 4) return null;

    const metricCRS = resolveMetricCRS(displayCRS, rawRing3857);
    const ringMetric = rawRing3857.map((pt) => ol.proj.transform(pt, 'EPSG:3857', metricCRS));
    const areaM2 = computePolygonArea(ringMetric);
    const centroid = computeCentroid(ringMetric);

    let lineSpacing = 25, frontSpacing = 15, gsdCm = null, warning = '';
    const speed = Math.max(0.5, Number(params.speed) || 5);
    const overshoot = Math.max(0, Number(params.overshoot) || 0);
    const azimuthDeg = (((Number(params.azimuth) || 0) % 360) + 360) % 360;

    if (params.preset === 'MANUAL') {
      lineSpacing = Math.max(1, Number(params.manualSpacing) || 25);
      frontSpacing = Math.max(1, Number(params.manualFront) || 15);
    } else {
      const cam = CAMERA_PRESETS[params.preset] || CAMERA_PRESETS.P4RTK;
      const altitude = Math.max(10, Number(params.altitude) || 80);
      const frontOverlap = Math.min(95, Math.max(0, Number(params.frontOverlap) || 80)) / 100;
      const sideOverlap = Math.min(95, Math.max(0, Number(params.sideOverlap) || 70)) / 100;
      const groundW = (altitude * cam.sensorW) / cam.focalLength;
      const groundH = (altitude * cam.sensorH) / cam.focalLength;

      lineSpacing = Math.max(1, groundW * (1 - sideOverlap));
      frontSpacing = Math.max(1, groundH * (1 - frontOverlap));
      gsdCm = (groundW / cam.imageW) * 100;

      const shutterInterval = frontSpacing / speed;
      if (shutterInterval < cam.minShutterInterval) {
        warning = `⚠️ 拍照間隔僅 ${shutterInterval.toFixed(2)} 秒，低於 ${cam.name} 最短快門間隔 (${cam.minShutterInterval} 秒)！建議降低飛行速度、調高航高或降低重疊度。`;
      }
    }

    const swath = generateSwathLines(ringMetric, centroid, azimuthDeg, lineSpacing, overshoot, frontSpacing);
    if (swath.continuousPath.length < 2) return null;

    const totalDistanceM = computePolylineLength(swath.continuousPath);
    const pureFlightMinutes = totalDistanceM / speed / 60;

    return {
      mode: 'uav',
      metricCRS,
      areaM2,
      lineSpacing,
      frontSpacing,
      gsdCm,
      warning,
      totalDistanceM,
      pureFlightMinutes,
      totalTimeMinutes: pureFlightMinutes + 10,
      photoCount: swath.waypoints.length,
      pathCoords: swath.continuousPath,
      waypointCoords: swath.waypoints
    };
  }

  function generateBathymetryPlan(polygonGeom3857, params, displayCRS) {
    const rawRing3857 = polygonGeom3857.getCoordinates()[0];
    if (!rawRing3857 || rawRing3857.length < 4) return null;

    const metricCRS = resolveMetricCRS(displayCRS, rawRing3857);
    const ringMetric = rawRing3857.map((pt) => ol.proj.transform(pt, 'EPSG:3857', metricCRS));
    const areaM2 = computePolygonArea(ringMetric);
    const centroid = computeCentroid(ringMetric);

    const azimuthDeg = (((Number(params.azimuth) || 0) % 360) + 360) % 360;
    const checkAzimuthDeg = (azimuthDeg + 90) % 360;
    const lineSpacing = Math.max(1, Number(params.lineSpacing) || 20);
    const checkSpacing = Math.max(0, Number(params.checkSpacing) || 0);
    const overshoot = Math.max(0, Number(params.overshoot) || 0);

    const sonarKey = params.sonarType || 'single';
    const sonar = SONAR_PRESETS[sonarKey] || SONAR_PRESETS.single;
    const speedKnots = Math.max(0.5, Number(params.speedKnots) || sonar.defaultKnots);
    const speedMs = speedKnots * KNOT_TO_MS;

    let warning = '';
    if (speedKnots < sonar.minKnots || speedKnots > sonar.maxKnots) {
      warning = `⚠️ 目前船速 ${speedKnots} 節超出「${sonar.label}」建議區間（${sonar.minKnots}~${sonar.maxKnots} 節），請確認聲納資料品質。`;
    }

    const mainSwath = generateSwathLines(ringMetric, centroid, azimuthDeg, lineSpacing, overshoot, 0);
    if (mainSwath.continuousPath.length < 2) return null;

    let checkLineSegments = [];
    let checkDistanceM = 0;
    if (checkSpacing > 0) {
      const checkSwath = generateSwathLines(ringMetric, centroid, checkAzimuthDeg, checkSpacing, overshoot, 0);
      checkLineSegments = checkSwath.individualSegments;
      for (const seg of checkLineSegments) checkDistanceM += computePolylineLength(seg);
    }

    const mainDistanceM = computePolylineLength(mainSwath.continuousPath);
    const totalDistanceM = mainDistanceM + checkDistanceM;
    const pureFlightMinutes = totalDistanceM / speedMs / 60;

    return {
      mode: 'bathy',
      metricCRS,
      areaM2,
      azimuthDeg,
      checkAzimuthDeg,
      lineSpacing,
      checkSpacing,
      sonarType: sonarKey,
      sonarLabel: sonar.label,
      speedKnots,
      speedMs,
      warning,
      mainDistanceM,
      checkDistanceM,
      totalDistanceM,
      pureFlightMinutes,
      totalTimeMinutes: pureFlightMinutes + 10,
      mainLineCount: mainSwath.individualSegments.length,
      checkLineCount: checkLineSegments.length,
      pathCoords: mainSwath.continuousPath,
      checkLineSegments
    };
  }

  return { SONAR_PRESETS, generatePlan, generateBathymetryPlan };
})();