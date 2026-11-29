/**
 * map-core.js
 * 負責：EPSG 坐標、國土測繪 WMTS、黑粗白框縣市/村里標註 (載入不自動縮放)、
 *       經緯度快速定位標記 (zoomToLatLon)、多邊形繪製與編輯 (Modify)、
 *       UAV/水深雙模式航線渲染與全地圖自訂右鍵選單
 */
window.MapCore = (function () {
  proj4.defs('EPSG:3826', '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs');
  proj4.defs('EPSG:3825', '+proj=tmerc +lat_0=0 +lon_0=119 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs');
  proj4.defs('EPSG:3824', '+proj=longlat +ellps=GRS80 +no_defs');
  ol.proj.proj4.register(proj4);

  const NLSC_LAYERS = {
    EMAP: 'https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}',
    PHOTO2: 'https://wmts.nlsc.gov.tw/wmts/PHOTO2/default/GoogleMapsCompatible/{z}/{y}/{x}',
    PHOTO_MIX: 'https://wmts.nlsc.gov.tw/wmts/PHOTO_MIX/default/GoogleMapsCompatible/{z}/{y}/{x}'
  };

  let map, basemapLayer, aoiSource, aoiLayer, pathSource, pathLayer, wpSource, wpLayer, checkLineSource, checkLineLayer, locateSource, locateLayer;
  let drawInteraction = null;
  let modifyInteraction = null;
  let isEditMode = false;
  const dbLayers = new Map();

  let currentDisplayCRS = 'EPSG:3826';
  let activeAoiPolygon = null;
  let activeAoiFeature = null;
  let onAoiDrawnCallback = null;
  let onAoiModifiedCallback = null;
  let onContextMenuCallback = null;

  const createNlscSource = (key) =>
    new ol.source.XYZ({ url: NLSC_LAYERS[key], crossOrigin: 'anonymous', maxZoom: 20 });

  function getCachedInteriorPoint(feature) {
    let pt = feature.get('_cachedLabelPt');
    if (pt) return pt;
    const geom = feature.getGeometry();
    if (!geom) return null;
    if (geom.getType() === 'Polygon') {
      pt = geom.getInteriorPoint();
    } else if (geom.getType() === 'MultiPolygon') {
      let largest = null, maxArea = -1;
      for (const p of geom.getPolygons()) {
        const a = p.getArea();
        if (a > maxArea) { maxArea = a; largest = p; }
      }
      pt = largest ? largest.getInteriorPoint() : null;
    }
    if (pt) feature.set('_cachedLabelPt', pt, true);
    return pt;
  }

  function markTownCenterAnchors(features) {
    const groups = new Map();
    for (const feat of features) {
      const town = feat.get('TOWNNAME') || feat.get('townname');
      if (!town) continue;
      const key = `${feat.get('COUNTYNAME') || ''}|${town}`;
      if (!groups.has(key)) {
        groups.set(key, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, items: [] });
      }
      const g = groups.get(key);
      const ext = feat.getGeometry().getExtent();
      if (ext[0] < g.minX) g.minX = ext[0];
      if (ext[1] < g.minY) g.minY = ext[1];
      if (ext[2] > g.maxX) g.maxX = ext[2];
      if (ext[3] > g.maxY) g.maxY = ext[3];
      g.items.push({ feat, cx: (ext[0] + ext[2]) / 2, cy: (ext[1] + ext[3]) / 2 });
    }
    for (const g of groups.values()) {
      const tcx = (g.minX + g.maxX) / 2, tcy = (g.minY + g.maxY) / 2;
      let best = g.items[0].feat, bestDist = Infinity;
      for (const item of g.items) {
        const d = Math.hypot(item.cx - tcx, item.cy - tcy);
        if (d < bestDist) { bestDist = d; best = item.feat; }
      }
      best.set('_isTownCenter', true, true);
    }
  }

  function countyBoundaryStyleFn(feature, resolution) {
    const labelText = feature.get('COUNTYNAME') || feature.get('countyname') || '';
    const zoom = Math.log2(156543.03392804097 / Math.max(0.1, resolution));
    const fontSize = Math.round(Math.max(11, Math.min(34, 9.5 + (zoom - 6) * 2.6)));
    const bufferWidth = Math.max(3.5, Math.round(fontSize * 0.3));

    const styles = [
      new ol.style.Style({
        stroke: new ol.style.Stroke({ color: '#ef4444', width: zoom >= 11 ? 2.6 : 1.8 })
      })
    ];

    if (labelText && zoom >= 5.5) {
      const pt = getCachedInteriorPoint(feature);
      if (pt) {
        styles.push(new ol.style.Style({
          geometry: pt,
          text: new ol.style.Text({
            text: String(labelText),
            font: `bold ${fontSize}px "Noto Sans TC", "Microsoft JhengHei", sans-serif`,
            fill: new ol.style.Fill({ color: '#000000' }),
            stroke: new ol.style.Stroke({ color: '#ffffff', width: bufferWidth, lineJoin: 'round' }),
            overflow: true,
            textAlign: 'center',
            textBaseline: 'middle'
          })
        }));
      }
    }
    return styles;
  }

  function villageTownStyleFn(feature, resolution) {
    const labelText = feature.get('TOWNNAME') || feature.get('townname') || '';
    const zoom = Math.log2(156543.03392804097 / Math.max(0.1, resolution));
    const fontSize = Math.round(Math.max(10, Math.min(26, 8 + (zoom - 7) * 2.1)));
    const bufferWidth = Math.max(3.5, Math.round(fontSize * 0.3));

    const styles = [
      new ol.style.Style({
        stroke: new ol.style.Stroke({ color: '#f59e0b', width: zoom >= 13 ? 1.6 : 1.0 })
      })
    ];

    const showLabel =
      labelText && ((zoom >= 7.5 && feature.get('_isTownCenter')) || zoom >= 11.5);

    if (showLabel) {
      const pt = getCachedInteriorPoint(feature);
      if (pt) {
        styles.push(new ol.style.Style({
          geometry: pt,
          text: new ol.style.Text({
            text: String(labelText),
            font: `bold ${fontSize}px "Noto Sans TC", "Microsoft JhengHei", sans-serif`,
            fill: new ol.style.Fill({ color: '#000000' }),
            stroke: new ol.style.Stroke({ color: '#ffffff', width: bufferWidth, lineJoin: 'round' }),
            padding: [16, 24, 16, 24],
            overflow: true,
            textAlign: 'center',
            textBaseline: 'middle'
          })
        }));
      }
    }
    return styles;
  }

  const genericDbStyleFn = () =>
    new ol.style.Style({
      stroke: new ol.style.Stroke({ color: '#a855f7', width: 2 }),
      fill: new ol.style.Fill({ color: 'rgba(168, 85, 247, 0.1)' })
    });

  const editVertexStyle = new ol.style.Style({
    image: new ol.style.Circle({
      radius: 5.5,
      fill: new ol.style.Fill({ color: '#ffffff' }),
      stroke: new ol.style.Stroke({ color: '#f59e0b', width: 2.2 })
    }),
    geometry: function (feat) {
      const geom = feat.getGeometry();
      if (!geom || geom.getType() !== 'Polygon') return null;
      const pts = [];
      for (const ring of geom.getCoordinates()) {
        for (let i = 0; i < ring.length - 1; i++) pts.push(ring[i]);
      }
      return pts.length ? new ol.geom.MultiPoint(pts) : null;
    }
  });

  function extractHitPolygon(geom, coord) {
    if (!geom) return null;
    if (geom.getType() === 'Polygon') return geom.intersectsCoordinate(coord) ? geom : null;
    if (geom.getType() === 'MultiPolygon') {
      for (const p of geom.getPolygons()) {
        if (p.intersectsCoordinate(coord)) return p;
      }
    }
    return null;
  }

  function init(targetId, callbacks = {}) {
    onAoiDrawnCallback = callbacks.onAoiDrawn || null;
    onAoiModifiedCallback = callbacks.onAoiModified || null;
    onContextMenuCallback = callbacks.onContextMenu || null;

    basemapLayer = new ol.layer.Tile({ source: createNlscSource('EMAP'), zIndex: 0 });

    aoiSource = new ol.source.Vector();
    aoiLayer = new ol.layer.Vector({
      source: aoiSource,
      zIndex: 15,
      style: (feature) => {
        const isActive = feature === activeAoiFeature;
        const baseStyle = new ol.style.Style({
          stroke: new ol.style.Stroke({
            color: isEditMode ? '#fbbf24' : isActive ? '#38bdf8' : '#7dd3fc',
            width: isEditMode || isActive ? 2.8 : 2.0,
            lineDash: isEditMode ? [8, 4] : isActive ? undefined : [6, 4]
          }),
          fill: new ol.style.Fill({
            color: isEditMode
              ? 'rgba(251, 191, 36, 0.14)'
              : isActive
                ? 'rgba(56, 189, 248, 0.2)'
                : 'rgba(56, 189, 248, 0.1)'
          })
        });
        return isEditMode ? [baseStyle, editVertexStyle] : baseStyle;
      }
    });

    pathSource = new ol.source.Vector();
    pathLayer = new ol.layer.Vector({
      source: pathSource,
      zIndex: 25,
      style: (feature) => {
        const role = feature.get('role');
        if (role === 'start' || role === 'end') {
          const isStart = role === 'start';
          return new ol.style.Style({
            image: new ol.style.Circle({
              radius: 10,
              fill: new ol.style.Fill({ color: isStart ? '#10b981' : '#ef4444' }),
              stroke: new ol.style.Stroke({ color: '#ffffff', width: 2 })
            }),
            text: new ol.style.Text({
              text: isStart ? 'S' : 'E',
              fill: new ol.style.Fill({ color: '#ffffff' }),
              font: 'bold 11px JetBrains Mono, sans-serif'
            })
          });
        }
        return new ol.style.Style({
          stroke: new ol.style.Stroke({
            color: feature.get('mode') === 'bathy' ? '#06b6d4' : '#10b981',
            width: 2.5,
            lineJoin: 'round'
          })
        });
      }
    });

    checkLineSource = new ol.source.Vector();
    checkLineLayer = new ol.layer.Vector({
      source: checkLineSource,
      zIndex: 27,
      style: new ol.style.Style({
        stroke: new ol.style.Stroke({ color: '#f97316', width: 2.4, lineDash: [8, 5] })
      })
    });

    wpSource = new ol.source.Vector();
    wpLayer = new ol.layer.Vector({
      source: wpSource,
      zIndex: 30,
      style: new ol.style.Style({
        image: new ol.style.Circle({
          radius: 3.5,
          fill: new ol.style.Fill({ color: '#f59e0b' }),
          stroke: new ol.style.Stroke({ color: '#0f172a', width: 1 })
        })
      })
    });

    // 經緯度快速定位臨時標記圖層
    locateSource = new ol.source.Vector();
    locateLayer = new ol.layer.Vector({
      source: locateSource,
      zIndex: 35,
      style: (feature) => [
        new ol.style.Style({
          image: new ol.style.Circle({
            radius: 11,
            fill: new ol.style.Fill({ color: 'rgba(239, 68, 68, 0.22)' }),
            stroke: new ol.style.Stroke({ color: '#ef4444', width: 2 })
          })
        }),
        new ol.style.Style({
          image: new ol.style.Circle({
            radius: 4,
            fill: new ol.style.Fill({ color: '#ef4444' }),
            stroke: new ol.style.Stroke({ color: '#ffffff', width: 1.5 })
          }),
          text: new ol.style.Text({
            text: feature.get('label') || '',
            offsetY: -20,
            font: 'bold 12px JetBrains Mono, "Noto Sans TC", sans-serif',
            fill: new ol.style.Fill({ color: '#000000' }),
            stroke: new ol.style.Stroke({ color: '#ffffff', width: 3.5, lineJoin: 'round' })
          })
        })
      ]
    });

    map = new ol.Map({
      target: targetId,
      layers: [basemapLayer, aoiLayer, pathLayer, checkLineLayer, wpLayer, locateLayer],
      view: new ol.View({
        projection: 'EPSG:3857',
        center: ol.proj.fromLonLat([120.98, 23.75]),
        zoom: 8,
        minZoom: 5,
        maxZoom: 20
      })
    });

    map.on('pointermove', (evt) => {
      if (evt.dragging || !callbacks.onPointerMove) return;
      callbacks.onPointerMove(ol.proj.transform(evt.coordinate, 'EPSG:3857', currentDisplayCRS), currentDisplayCRS);
    });

    // 全地圖攔截右鍵選單：停用瀏覽器預設「檢視網頁碼」，改顯示自訂選單
    map.getViewport().addEventListener('contextmenu', (evt) => {
      evt.preventDefault();
      if (drawInteraction || !onContextMenuCallback) return;

      const coord = map.getEventCoordinate(evt);
      if (!coord) return;

      let hitInfo = null;

      if (aoiLayer.getVisible()) {
        for (const feat of aoiSource.getFeatures()) {
          const poly = extractHitPolygon(feat.getGeometry(), coord);
          if (poly) {
            hitInfo = {
              feature: feat,
              polygon: poly,
              sourceType: 'aoi',
              label: feat.get('name') || feat.get('_sourceName') || '測區多邊形'
            };
            break;
          }
        }
      }

      if (!hitInfo) {
        for (const entry of Array.from(dbLayers.values()).reverse()) {
          if (!entry.layer.getVisible() || entry.layerType === 'county' || entry.layerType === 'village') {
            continue;
          }
          for (const feat of entry.source.getFeatures()) {
            const poly = extractHitPolygon(feat.getGeometry(), coord);
            if (poly) {
              const title = feat.get('NAME') || feat.get('name') || entry.name;
              hitInfo = { feature: feat, polygon: poly, sourceType: entry.layerType, label: String(title) };
              break;
            }
          }
          if (hitInfo) break;
        }
      }

      onContextMenuCallback(evt.clientX, evt.clientY, hitInfo, coord);
    });
  }

  function setBasemap(key) {
    if (key === 'NONE') basemapLayer.setVisible(false);
    else if (NLSC_LAYERS[key]) {
      basemapLayer.setSource(createNlscSource(key));
      basemapLayer.setVisible(true);
    }
  }

  function setVectorVisibility(name, visible) {
    if (name === 'aoi') aoiLayer.setVisible(visible);
    if (name === 'path') pathLayer.setVisible(visible);
    if (name === 'waypoints') wpLayer.setVisible(visible);
    if (name === 'checklines') checkLineLayer.setVisible(visible);
  }

  /** 依輸入之 (緯度, 經度) 平滑移動並放大視角，同時於該點顯示紅色準星標記 */
  function zoomToLatLon(lat, lon, targetZoom = 16) {
    if (!map || !locateSource) return;
    const latNum = Number(lat);
    const lonNum = Number(lon);
    if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return;

    const center3857 = ol.proj.fromLonLat([lonNum, latNum]);
    locateSource.clear();
    locateSource.addFeature(
      new ol.Feature({
        geometry: new ol.geom.Point(center3857),
        label: `${latNum.toFixed(6)}, ${lonNum.toFixed(6)}`
      })
    );

    const view = map.getView();
    view.cancelAnimations();
    view.animate({
      center: center3857,
      zoom: Math.max(view.getZoom() || 0, targetZoom),
      duration: 600
    });
  }

  function toggleEditPolygon(enable) {
    if (modifyInteraction) {
      map.removeInteraction(modifyInteraction);
      modifyInteraction = null;
    }

    if (!enable || !aoiSource.getFeatures().length) {
      isEditMode = false;
      aoiLayer.changed();
      return false;
    }

    if (drawInteraction) {
      map.removeInteraction(drawInteraction);
      drawInteraction = null;
    }

    isEditMode = true;
    modifyInteraction = new ol.interaction.Modify({
      source: aoiSource,
      deleteCondition: function (evt) {
        return ol.events.condition.altKeyOnly(evt) && ol.events.condition.singleClick(evt);
      },
      style: new ol.style.Style({
        image: new ol.style.Circle({
          radius: 7,
          fill: new ol.style.Fill({ color: '#f59e0b' }),
          stroke: new ol.style.Stroke({ color: '#ffffff', width: 2 })
        })
      })
    });

    modifyInteraction.on('modifyend', function () {
      if (activeAoiFeature && activeAoiFeature.getGeometry()?.getType() === 'Polygon') {
        activeAoiPolygon = activeAoiFeature.getGeometry();
      }
      if (onAoiModifiedCallback) onAoiModifiedCallback();
    });

    map.addInteraction(modifyInteraction);
    aoiLayer.changed();
    return true;
  }

  function toggleDrawPolygon(enable, onFinishDraw) {
    if (drawInteraction) { map.removeInteraction(drawInteraction); drawInteraction = null; }
    if (!enable) return;

    toggleEditPolygon(false);

    drawInteraction = new ol.interaction.Draw({ source: aoiSource, type: 'Polygon' });
    drawInteraction.on('drawstart', () => {
      aoiSource.clear(); pathSource.clear(); wpSource.clear(); checkLineSource.clear();
      activeAoiFeature = null; activeAoiPolygon = null;
    });
    drawInteraction.on('drawend', (evt) => {
      evt.feature.set('_sourceName', '手繪測區');
      activeAoiFeature = evt.feature;
      activeAoiPolygon = evt.feature.getGeometry();
      aoiLayer.changed();
      setTimeout(() => {
        if (drawInteraction) { map.removeInteraction(drawInteraction); drawInteraction = null; }
        if (onFinishDraw) onFinishDraw();
        if (onAoiDrawnCallback) onAoiDrawnCallback(evt.feature);
      }, 0);
    });
    map.addInteraction(drawInteraction);
  }

  function loadImportedAoiFeatures(features3857, sourceName) {
    toggleEditPolygon(false);
    aoiSource.clear(); pathSource.clear(); wpSource.clear(); checkLineSource.clear();
    activeAoiFeature = null; activeAoiPolygon = null;
    if (!features3857 || !features3857.length) return 0;

    const flatFeatures = [];
    for (const f of features3857) {
      const g = f.getGeometry();
      if (!g) continue;
      if (g.getType() === 'MultiPolygon') {
        const props = f.getProperties();
        delete props.geometry;
        g.getPolygons().forEach((poly) => {
          const sub = new ol.Feature({ geometry: poly });
          sub.setProperties(props);
          flatFeatures.push(sub);
        });
      } else if (g.getType() === 'Polygon') {
        flatFeatures.push(f);
      }
    }

    flatFeatures.forEach((f, idx) => {
      if (!f.get('_sourceName')) {
        f.set('_sourceName', flatFeatures.length > 1 ? `${sourceName} #${idx + 1}` : sourceName);
      }
    });

    aoiSource.addFeatures(flatFeatures);
    zoomToExtent(aoiSource.getExtent());
    return flatFeatures.length;
  }

  function setActiveTargetPolygon(feature, polygonGeom) {
    activeAoiFeature = feature;
    activeAoiPolygon = polygonGeom;
    aoiLayer.changed();
  }

  function getActiveAoiRingInCRS(targetCrs) {
    if (!activeAoiPolygon) return null;
    const ring3857 = activeAoiPolygon.getCoordinates()[0];
    return ring3857 && ring3857.length >= 4
      ? ring3857.map((pt) => ol.proj.transform(pt, 'EPSG:3857', targetCrs))
      : null;
  }

  function addDatabaseLayer(id, name, features3857, layerType) {
    if (dbLayers.has(id)) {
      const existing = dbLayers.get(id);
      existing.layer.setVisible(true);
      return existing;
    }
    if (layerType === 'village') markTownCenterAnchors(features3857);

    const styleFn = layerType === 'county' ? countyBoundaryStyleFn : layerType === 'village' ? villageTownStyleFn : genericDbStyleFn;
    const source = new ol.source.Vector({ features: features3857 });
    const layer = new ol.layer.Vector({
      source,
      zIndex: layerType === 'county' ? 9 : layerType === 'village' ? 8 : 11,
      style: styleFn,
      declutter: layerType === 'village'
    });

    map.addLayer(layer);
    const entry = { id, name, layerType, layer, source };
    dbLayers.set(id, entry);
    return entry;
  }

  function renderFlightPlan(pathCoords, wpCoords, sourceCrs) {
    pathSource.clear(); wpSource.clear(); checkLineSource.clear();
    if (!pathCoords || pathCoords.length < 2) return;
    const pts = pathCoords.map((p) => ol.proj.transform(p, sourceCrs, 'EPSG:3857'));
    pathSource.addFeatures([
      new ol.Feature({ geometry: new ol.geom.LineString(pts), role: 'path', mode: 'uav' }),
      new ol.Feature({ geometry: new ol.geom.Point(pts[0]), role: 'start' }),
      new ol.Feature({ geometry: new ol.geom.Point(pts[pts.length - 1]), role: 'end' })
    ]);
    if (wpCoords && wpCoords.length) {
      wpSource.addFeatures(wpCoords.map((p) => new ol.Feature({ geometry: new ol.geom.Point(ol.proj.transform(p, sourceCrs, 'EPSG:3857')) })));
    }
  }

  function renderBathymetryPlan(mainPath, checkSegments, sourceCrs) {
    pathSource.clear(); wpSource.clear(); checkLineSource.clear();
    if (!mainPath || mainPath.length < 2) return;
    const pts = mainPath.map((p) => ol.proj.transform(p, sourceCrs, 'EPSG:3857'));
    pathSource.addFeatures([
      new ol.Feature({ geometry: new ol.geom.LineString(pts), role: 'path', mode: 'bathy' }),
      new ol.Feature({ geometry: new ol.geom.Point(pts[0]), role: 'start' }),
      new ol.Feature({ geometry: new ol.geom.Point(pts[pts.length - 1]), role: 'end' })
    ]);
    if (checkSegments && checkSegments.length) {
      checkLineSource.addFeatures(
        checkSegments.map((seg) => new ol.Feature({
          geometry: new ol.geom.LineString(seg.map((p) => ol.proj.transform(p, sourceCrs, 'EPSG:3857')))
        }))
      );
    }
  }

  function zoomToExtent(extent) {
    if (!extent || !extent.every(Number.isFinite)) return;
    map.getView().fit(extent, { padding: [80, 355, 80, 315], duration: 500, maxZoom: 18 });
  }

  return {
    init,
    setBasemap,
    setBasemapOpacity: (v) => basemapLayer.setOpacity(v),
    setVectorVisibility,
    setDisplayCRS: (c) => { currentDisplayCRS = c; },
    getDisplayCRS: () => currentDisplayCRS,
    zoomToLatLon,
    clearLocateMarker: () => locateSource && locateSource.clear(),
    toggleDrawPolygon,
    toggleEditPolygon,
    isEditing: () => isEditMode,
    hasAoiFeatures: () => aoiSource.getFeatures().length > 0,
    loadImportedAoiFeatures,
    setActiveTargetPolygon,
    getCurrentAoiPolygon: () => activeAoiPolygon,
    getActiveAoiRingInCRS,
    addDatabaseLayer,
    setDatabaseLayerVisible: (id, v) => { const e = dbLayers.get(id); if (e) e.layer.setVisible(v); },
    zoomToDatabaseLayer: (id) => { const e = dbLayers.get(id); if (e) zoomToExtent(e.source.getExtent()); },
    removeDatabaseLayer: (id) => { const e = dbLayers.get(id); if (e) { map.removeLayer(e.layer); dbLayers.delete(id); } },
    hasDatabaseLayer: (id) => dbLayers.has(id),
    renderFlightPlan,
    renderBathymetryPlan,
    clearFlightPathOnly: () => { pathSource.clear(); wpSource.clear(); checkLineSource.clear(); activeAoiPolygon = null; activeAoiFeature = null; aoiLayer.changed(); },
    zoomToExtent,
    zoomToAoi: () => { if (activeAoiPolygon) zoomToExtent(activeAoiPolygon.getExtent()); else if (aoiSource.getFeatures().length) zoomToExtent(aoiSource.getExtent()); },
    clearAll: () => { toggleEditPolygon(false); aoiSource.clear(); pathSource.clear(); wpSource.clear(); checkLineSource.clear(); locateSource && locateSource.clear(); activeAoiFeature = null; activeAoiPolygon = null; }
  };
})();