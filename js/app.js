/**
 * app.js
 * 主控制器：整合雙模式航線規劃 (UAV / 水深)、多邊形頂點編輯、經緯度快速定位、
 * 全地圖自訂右鍵選單 (複製經緯度 / TWD97 平面坐標)、圖層資料庫與單行灰色換算統計
 */
(function () {
  const IMPORT_EXTS = ['shp', 'kml', 'kmz', 'dxf', 'zip'];
  let activePlannerMode = 'uav';
  let isDrawing = false;
  let lastPlanResult = null;
  let activeSourceName = 'Survey_Plan';
  let localDbFilesMap = new Map();
  let pendingCrsResolver = null;
  let pendingContextHit = null;
  let pendingContextCoord3857 = null;

  const $ = (id) => document.getElementById(id);
  const dom = {
    dropOverlay: $('drop-overlay'),
    contextMenu: $('map-context-menu'),
    ctxTitle: $('ctx-title'),
    ctxPolygonGroup: $('ctx-polygon-group'),
    ctxCoordDivider: $('ctx-coord-divider'),
    ctxGenerateUav: $('ctx-generate-uav'),
    ctxGenerateBathy: $('ctx-generate-bathy'),
    ctxEditFeature: $('ctx-edit-feature'),
    ctxZoomFeature: $('ctx-zoom-feature'),
    ctxClearPath: $('ctx-clear-path'),
    ctxCopyLatLon: $('ctx-copy-latlon'),
    ctxCopyTwd97: $('ctx-copy-twd97'),
    btnGotoCoord: $('btn-goto-coord'),
    btnImportFile: $('btn-import-file'),
    importFileInput: $('import-file-input'),
    btnDraw: $('btn-draw-aoi'),
    btnEdit: $('btn-edit-aoi'),
    btnZoomAoi: $('btn-zoom-aoi'),
    btnClear: $('btn-clear-all'),
    btnOpenExport: $('btn-open-export'),
    btnRefreshDb: $('btn-refresh-db'),
    btnOpenFolder: $('btn-open-folder'),
    folderFallback: $('folder-input-fallback'),
    folderName: $('project-folder-name'),
    fileList: $('project-file-list'),
    dbLoadedLayers: $('db-loaded-layers'),
    basemapOpacity: $('basemap-opacity'),
    basemapOpacityVal: $('basemap-opacity-val'),
    toggleAoi: $('toggle-aoi'),
    togglePath: $('toggle-path'),
    toggleWaypoints: $('toggle-waypoints'),
    toggleChecklines: $('toggle-checklines'),
    epsgSelect: $('epsg-select'),
    coordDisplay: $('coord-display'),
    calcCrsBadge: $('calc-crs-badge'),
    plannerPanelTitle: $('planner-panel-title'),
    tabModeUav: $('tab-mode-uav'),
    tabModeBathy: $('tab-mode-bathy'),
    panelUavForm: $('panel-uav-form'),
    panelBathyForm: $('panel-bathy-form'),
    // UAV
    cameraPreset: $('camera-preset'),
    modeCameraFields: $('mode-camera-fields'),
    modeManualFields: $('mode-manual-fields'),
    azimuthRange: $('input-azimuth-range'),
    azimuthNum: $('input-azimuth'),
    altitude: $('input-altitude'),
    frontOverlap: $('input-front-overlap'),
    sideOverlap: $('input-side-overlap'),
    manualSpacing: $('input-manual-spacing'),
    manualFront: $('input-manual-front'),
    speed: $('input-speed'),
    overshoot: $('input-overshoot'),
    // 水深測量
    bathyAzimuthRange: $('bathy-azimuth-range'),
    bathyAzimuthNum: $('bathy-azimuth'),
    bathyLineSpacing: $('bathy-line-spacing'),
    bathyCheckSpacing: $('bathy-check-spacing'),
    bathySpeed: $('bathy-speed'),
    bathyOvershoot: $('bathy-overshoot'),
    // 儀表板
    plannerWarning: $('planner-warning'),
    lblStatDist: $('lbl-stat-dist'),
    lblStatTime: $('lbl-stat-time'),
    lblStatC3: $('lbl-stat-c3'),
    lblStatC4: $('lbl-stat-c4'),
    lblStatC5: $('lbl-stat-c5'),
    lblStatC6: $('lbl-stat-c6'),
    statTotalDist: $('stat-total-dist'),
    statTotalKm: $('stat-total-km'),
    statTotalTime: $('stat-total-time'),
    statTotalHours: $('stat-total-hours'),
    statC3: $('stat-c3'),
    statC4: $('stat-c4'),
    statC5: $('stat-c5'),
    statC6: $('stat-c6'),
    toast: $('status-toast'),
    // 對話框
    crsModal: $('crs-modal'),
    crsModalDesc: $('crs-modal-desc'),
    crsSampleCoord: $('crs-sample-coord'),
    crsModalSelect: $('crs-modal-select'),
    crsModalClose: $('crs-modal-close'),
    crsModalCancel: $('crs-modal-cancel'),
    crsModalConfirm: $('crs-modal-confirm'),
    exportModal: $('export-modal'),
    exportModalTitle: $('export-modal-title'),
    exportModalClose: $('export-modal-close'),
    exportModalCancel: $('export-modal-cancel'),
    exportModalRun: $('export-modal-run'),
    exportFilename: $('export-filename'),
    exportCrsSelect: $('export-crs-select'),
    exportCrsNote: $('export-crs-note'),
    expIncPath: $('exp-inc-path'),
    expIncSub: $('exp-inc-sub'),
    expIncAoi: $('exp-inc-aoi'),
    expLblPath: $('exp-lbl-path'),
    expLblSub: $('exp-lbl-sub'),
    expLblAoi: $('exp-lbl-aoi'),
    gotoModal: $('goto-modal'),
    gotoCoordInput: $('goto-coord-input'),
    gotoModalClose: $('goto-modal-close'),
    gotoModalCancel: $('goto-modal-cancel'),
    gotoModalConfirm: $('goto-modal-confirm')
  };

  let toastTimer = null;
  function showToast(msg, duration = 3600) {
    dom.toast.textContent = msg;
    dom.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { dom.toast.hidden = true; }, duration);
  }

  function formatDistanceKm(meters) {
    const km = meters / 1000;
    return km >= 1 ? `${km.toFixed(2)} km` : `${km.toFixed(3)} km`;
  }

  /** 雙軌剪貼簿複製（完整相容 file:///、localhost 與 HTTPS GitHub Pages） */
  async function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (_) {}
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  function base64ToArrayBuffer(b64) {
    const bin = atob(b64);
    const len = bin.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function loadDynamicScript(src, tagAttr) {
    return new Promise((resolve, reject) => {
      if (tagAttr) {
        const old = document.querySelector(`script[${tagAttr}]`);
        if (old) old.remove();
      }
      const s = document.createElement('script');
      s.src = src;
      if (tagAttr) s.setAttribute(tagAttr, '1');
      s.onload = () => resolve(s);
      s.onerror = () => {
        s.remove();
        reject(new Error(`無法載入腳本：${src}`));
      };
      document.head.appendChild(s);
    });
  }

  function setEditModeUI(enable, silent = false) {
    const active = MapCore.toggleEditPolygon(enable);
    dom.btnEdit.classList.toggle('warn-active', active);
    dom.btnEdit.innerHTML = active
      ? '<span class="icon">✓</span> 完成編輯'
      : '<span class="icon">✎</span> 編輯多邊形';
    if (active) {
      isDrawing = false;
      dom.btnDraw.classList.remove('active');
      if (!silent) {
        showToast('已開啟多邊形編輯：拖曳白點移動頂點、拖曳邊線新增折點、Alt+點擊 刪除頂點', 4800);
      }
    } else if (!silent && enable === false) {
      showToast('已結束多邊形編輯模式');
    }
  }

  function syncAoiToolbarButtons() {
    const hasAoi = MapCore.hasAoiFeatures();
    dom.btnEdit.disabled = !hasAoi;
    dom.btnZoomAoi.disabled = !hasAoi;
    if (!hasAoi && MapCore.isEditing()) setEditModeUI(false, true);
  }

  const readUavParams = () => ({
    preset: dom.cameraPreset.value,
    azimuth: dom.azimuthNum.value,
    altitude: dom.altitude.value,
    frontOverlap: dom.frontOverlap.value,
    sideOverlap: dom.sideOverlap.value,
    manualSpacing: dom.manualSpacing.value,
    manualFront: dom.manualFront.value,
    speed: dom.speed.value,
    overshoot: dom.overshoot.value
  });

  const readBathyParams = () => {
    const sonarEl = document.querySelector('input[name="sonar-type"]:checked');
    return {
      azimuth: dom.bathyAzimuthNum.value,
      lineSpacing: dom.bathyLineSpacing.value,
      checkSpacing: dom.bathyCheckSpacing.value,
      sonarType: sonarEl ? sonarEl.value : 'single',
      speedKnots: dom.bathySpeed.value,
      overshoot: dom.bathyOvershoot.value
    };
  };

  function switchPlannerMode(mode, shouldRecalc = true) {
    activePlannerMode = mode;
    const isBathy = mode === 'bathy';
    dom.plannerPanelTitle.textContent = isBathy ? '水深測量航線規劃' : 'UAV 航線規劃';
    dom.tabModeUav.classList.toggle('active', !isBathy);
    dom.tabModeBathy.classList.toggle('active', isBathy);
    dom.panelUavForm.hidden = isBathy;
    dom.panelBathyForm.hidden = !isBathy;

    dom.lblStatDist.textContent = isBathy ? '水深總測線路徑' : '飛行總路徑';
    dom.lblStatC4.textContent = isBathy ? '主測線 / 檢核線長' : '航帶 / 曝光間距';
    dom.lblStatC5.textContent = isBathy ? '主線 / 檢核線數' : '預估拍攝張數';
    dom.lblStatC6.textContent = isBathy ? '施測船速換算' : '地面解析度 (GSD)';

    if (shouldRecalc) recalculateActivePlan();
  }

  function resetTelemetry() {
    lastPlanResult = null;
    dom.statTotalDist.textContent = '-- m';
    dom.statTotalKm.textContent = '換算：-- km';
    dom.statTotalTime.textContent = '-- 分';
    dom.statTotalHours.textContent = '換算：-- 小時';
    dom.statC3.textContent = '--';
    dom.statC4.textContent = '--';
    dom.statC5.textContent = '--';
    dom.statC6.textContent = '--';
    dom.plannerWarning.hidden = true;
    dom.btnOpenExport.disabled = true;
    syncAoiToolbarButtons();
  }

  function recalculateActivePlan() {
    const aoiPolygon = MapCore.getCurrentAoiPolygon();
    if (!aoiPolygon) { resetTelemetry(); return; }

    const displayCRS = MapCore.getDisplayCRS();
    const result = activePlannerMode === 'bathy'
      ? UavPlanner.generateBathymetryPlan(aoiPolygon, readBathyParams(), displayCRS)
      : UavPlanner.generatePlan(aoiPolygon, readUavParams(), displayCRS);

    if (!result) {
      showToast('測區範圍過小或幾何異常，無法產生有效航線');
      return;
    }

    lastPlanResult = result;
    dom.calcCrsBadge.textContent = `運算: ${result.metricCRS}`;

    const areaHa = result.areaM2 / 10000;
    const totalHours = result.totalTimeMinutes / 60;

    // 總路徑與總花時採統一對稱格式：主數值 + 單行灰色「換算：...」
    dom.statTotalDist.textContent = `${result.totalDistanceM.toLocaleString('zh-TW', { maximumFractionDigits: 1 })} m`;
    dom.statTotalKm.textContent = `換算：${formatDistanceKm(result.totalDistanceM)}`;

    dom.statTotalTime.textContent = `${result.totalTimeMinutes.toFixed(1)} 分`;
    dom.statTotalHours.textContent = `換算：${totalHours.toFixed(2)} 小時`;

    dom.statC3.textContent = areaHa >= 1 ? `${areaHa.toFixed(2)} 公頃` : `${Math.round(result.areaM2).toLocaleString('zh-TW')} m²`;

    if (result.mode === 'bathy') {
      MapCore.renderBathymetryPlan(result.pathCoords, result.checkLineSegments, result.metricCRS);
      dom.statC4.textContent = `${Math.round(result.mainDistanceM)} / ${Math.round(result.checkDistanceM)} m`;
      dom.statC5.textContent = `${result.mainLineCount} / ${result.checkLineCount} 條`;
      dom.statC6.textContent = `${result.speedKnots} 節 (${result.speedMs.toFixed(2)} m/s)`;
    } else {
      MapCore.renderFlightPlan(result.pathCoords, result.waypointCoords, result.metricCRS);
      dom.statC4.textContent = `${result.lineSpacing.toFixed(1)} / ${result.frontSpacing.toFixed(1)} m`;
      dom.statC5.textContent = `${result.photoCount} 張`;
      dom.statC6.textContent = result.gsdCm ? `${result.gsdCm.toFixed(2)} cm/px` : '手動模式';
    }

    if (result.warning) {
      dom.plannerWarning.textContent = result.warning;
      dom.plannerWarning.hidden = false;
    } else {
      dom.plannerWarning.hidden = true;
    }
    dom.btnOpenExport.disabled = false;
    syncAoiToolbarButtons();
  }

  /* ==================== 經緯度快速定位對話框 ==================== */
  function openGotoModal() {
    hideContextMenu();
    dom.gotoModal.hidden = false;
    setTimeout(() => {
      dom.gotoCoordInput.focus();
      dom.gotoCoordInput.select();
    }, 30);
  }

  function closeGotoModal() {
    dom.gotoModal.hidden = true;
  }

  function executeGotoLatLon() {
    const raw = (dom.gotoCoordInput.value || '').trim();
    if (!raw) {
      showToast('請輸入經緯度，格式為「緯度, 經度」');
      return;
    }

    const cleaned = raw.replace(/[()[\]°'"]/g, '').trim();
    const parts = cleaned.split(/[\s,，]+/).filter(Boolean);
    if (parts.length !== 2) {
      showToast('格式無法辨識，請輸入兩個以逗號隔開的數值（緯度, 經度）', 4000);
      return;
    }

    const lat = parseFloat(parts[0]);
    const lon = parseFloat(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      showToast('請輸入有效的數字坐標（例如：23.7094, 120.5433）', 3800);
      return;
    }

    if (Math.abs(lat) > 90 && Math.abs(lon) <= 90) {
      showToast('第一個數值超出緯度範圍（-90~90），請確認輸入順序為「緯度, 經度」', 4500);
      return;
    }
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      showToast('坐標超出地球經緯度合法範圍，請重新確認', 3800);
      return;
    }

    MapCore.zoomToLatLon(lat, lon, 16);
    closeGotoModal();
    showToast(`已定位至：${lat.toFixed(6)}, ${lon.toFixed(6)}`, 3200);
  }

  dom.btnGotoCoord.addEventListener('click', openGotoModal);
  dom.gotoModalClose.addEventListener('click', closeGotoModal);
  dom.gotoModalCancel.addEventListener('click', closeGotoModal);
  dom.gotoModalConfirm.addEventListener('click', executeGotoLatLon);
  dom.gotoCoordInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') executeGotoLatLon();
  });

  /* ==================== 全地圖右鍵選單 (多邊形功能 + 複製坐標) ==================== */
  function hideContextMenu() {
    dom.contextMenu.hidden = true;
    pendingContextHit = null;
    pendingContextCoord3857 = null;
  }

  function showContextMenu(clientX, clientY, hitInfo, coord3857) {
    pendingContextHit = hitInfo;
    pendingContextCoord3857 = coord3857;

    const inPolygon = Boolean(hitInfo);
    dom.ctxTitle.hidden = !inPolygon;
    dom.ctxPolygonGroup.hidden = !inPolygon;
    dom.ctxCoordDivider.hidden = !inPolygon;

    if (inPolygon) {
      dom.ctxTitle.textContent = `目標：${hitInfo.label}`;
      dom.ctxEditFeature.hidden = hitInfo.sourceType !== 'aoi';
      dom.ctxClearPath.hidden = !lastPlanResult;
    }

    dom.contextMenu.hidden = false;
    const menuW = dom.contextMenu.offsetWidth || 200;
    const menuH = dom.contextMenu.offsetHeight || 90;
    dom.contextMenu.style.left = `${Math.max(8, Math.min(clientX, window.innerWidth - menuW - 10))}px`;
    dom.contextMenu.style.top = `${Math.max(8, Math.min(clientY, window.innerHeight - menuH - 10))}px`;
  }

  window.addEventListener('click', (e) => {
    if (!dom.contextMenu.hidden && !dom.contextMenu.contains(e.target)) hideContextMenu();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hideContextMenu();
      closeGotoModal();
      closeExportModal();
      closeCrsModal(null);
    }
  });

  function triggerPlanFromContext(targetMode) {
    if (!pendingContextHit) return;
    const { feature, polygon, label } = pendingContextHit;
    hideContextMenu();

    activeSourceName = label.replace(/\s+#\d+$/, '') || 'Survey_Plan';
    MapCore.setActiveTargetPolygon(feature, polygon);
    switchPlannerMode(targetMode, true);
    showToast(`已為「${label}」生成${targetMode === 'bathy' ? '水深軌跡航線' : 'UAV 飛行航線'}`);
  }

  dom.ctxGenerateUav.addEventListener('click', () => triggerPlanFromContext('uav'));
  dom.ctxGenerateBathy.addEventListener('click', () => triggerPlanFromContext('bathy'));
  dom.ctxEditFeature.addEventListener('click', () => {
    hideContextMenu();
    setEditModeUI(true);
  });
  dom.ctxZoomFeature.addEventListener('click', () => {
    if (pendingContextHit) MapCore.zoomToExtent(pendingContextHit.polygon.getExtent());
    hideContextMenu();
  });
  dom.ctxClearPath.addEventListener('click', () => {
    MapCore.clearFlightPathOnly();
    resetTelemetry();
    hideContextMenu();
    showToast('已清除目前航線');
  });

  // 複製經緯度坐標 (緯度, 經度)
  dom.ctxCopyLatLon.addEventListener('click', async () => {
    if (!pendingContextCoord3857) return;
    const [lon, lat] = ol.proj.transform(pendingContextCoord3857, 'EPSG:3857', 'EPSG:4326');
    const text = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
    hideContextMenu();
    const ok = await copyTextToClipboard(text);
    showToast(ok ? `已複製經緯度坐標 (緯度, 經度)：${text}` : `複製失敗，坐標為：${text}`, 3600);
  });

  // 複製 TWD97 平面坐標 (依目前選定之 3826/3825，若在 4326 則依經度自動判斷分帶)
  dom.ctxCopyTwd97.addEventListener('click', async () => {
    if (!pendingContextCoord3857) return;
    let twdCrs = MapCore.getDisplayCRS();
    if (twdCrs !== 'EPSG:3825' && twdCrs !== 'EPSG:3826') {
      const [lon] = ol.proj.transform(pendingContextCoord3857, 'EPSG:3857', 'EPSG:4326');
      twdCrs = lon < 120.0 ? 'EPSG:3825' : 'EPSG:3826';
    }
    const [easting, northing] = ol.proj.transform(pendingContextCoord3857, 'EPSG:3857', twdCrs);
    const text = `${easting.toFixed(3)}, ${northing.toFixed(3)}`;
    hideContextMenu();
    const ok = await copyTextToClipboard(text);
    showToast(ok ? `已複製 TWD97 平面坐標 (${twdCrs})：${text}` : `複製失敗，坐標為：${text}`, 3600);
  });

  /* ==================== 坐標確認對話框 ==================== */
  function askUserForCrs(fileName, reasonText, sampleCoord) {
    return new Promise((resolve) => {
      pendingCrsResolver = resolve;
      dom.crsModalDesc.textContent = `檔案「${fileName}」${reasonText}，請確認其原始坐標系統：`;
      dom.crsSampleCoord.textContent = sampleCoord
        ? `原始坐標抽樣: X = ${sampleCoord[0].toFixed(4)}, Y = ${sampleCoord[1].toFixed(4)}`
        : '原始坐標抽樣: 無';
      dom.crsModalSelect.value = SpatialIO.guessCrsFromSampleCoord(sampleCoord, MapCore.getDisplayCRS());
      dom.crsModal.hidden = false;
    });
  }

  function closeCrsModal(val) {
    dom.crsModal.hidden = true;
    if (pendingCrsResolver) { const fn = pendingCrsResolver; pendingCrsResolver = null; fn(val); }
  }
  dom.crsModalClose.addEventListener('click', () => closeCrsModal(null));
  dom.crsModalCancel.addEventListener('click', () => closeCrsModal(null));
  dom.crsModalConfirm.addEventListener('click', () => closeCrsModal(dom.crsModalSelect.value));

  /* ==================== 測區檔案匯入管線 ==================== */
  async function getFileObject(item) {
    return item.file ? item.file : item.handle ? item.handle.getFile() : item;
  }

  async function importSpatialToAoi(mainItem, companionMap) {
    try {
      const file = await getFileObject(mainItem);
      const name = file.name;
      const ext = name.split('.').pop().toLowerCase();
      const baseName = name.slice(0, -(ext.length + 1));

      let features3857 = [], crsInfoLabel = '', matchedCrs = null;

      if (ext === 'kml') {
        const res = SpatialIO.parseKmlText(await file.text());
        features3857 = res.features3857; crsInfoLabel = res.crsLabel;
      } else if (ext === 'kmz') {
        const res = await SpatialIO.parseKmzBuffer(await file.arrayBuffer());
        features3857 = res.features3857; crsInfoLabel = res.crsLabel;
      } else if (ext === 'shp' || ext === 'zip') {
        let shpBuffer, dbfBuffer = null, prjText = null, cpgText = null;
        if (ext === 'zip') {
          ({ shpBuffer, dbfBuffer, prjText, cpgText } = await SpatialIO.extractShpBundleFromZip(await file.arrayBuffer()));
        } else {
          shpBuffer = await file.arrayBuffer();
          const bLow = baseName.toLowerCase();
          if (companionMap?.has(`${bLow}.prj`)) prjText = await (await getFileObject(companionMap.get(`${bLow}.prj`))).text();
          if (companionMap?.has(`${bLow}.dbf`)) dbfBuffer = await (await getFileObject(companionMap.get(`${bLow}.dbf`))).arrayBuffer();
          if (companionMap?.has(`${bLow}.cpg`)) cpgText = await (await getFileObject(companionMap.get(`${bLow}.cpg`))).text();
        }
        const { records, sampleCoord } = SpatialIO.extractRecordsFromShp(shpBuffer, dbfBuffer, cpgText);
        if (!records.length) { showToast(`「${name}」找不到可用的多邊形圖徵`, 3800); return; }

        const detected = SpatialIO.detectCrsFromPrj(prjText);
        let srcCrs;
        if (detected) {
          srcCrs = detected.code; crsInfoLabel = detected.label;
          if (['EPSG:3825', 'EPSG:3826', 'EPSG:4326'].includes(srcCrs)) matchedCrs = srcCrs;
        } else {
          srcCrs = await askUserForCrs(name, '未偵測到同名 .prj 投影檔', sampleCoord);
          if (!srcCrs) return;
          crsInfoLabel = `${srcCrs} (手動指定)`; matchedCrs = srcCrs;
        }
        features3857 = SpatialIO.buildOlFeaturesFromRecords(records, srcCrs);
      } else if (ext === 'dxf') {
        const { records, sampleCoord } = SpatialIO.extractRecordsFromDxf(await file.text());
        if (!records.length) { showToast(`DXF「${name}」找不到封閉多邊形`, 4000); return; }
        const srcCrs = await askUserForCrs(name, 'DXF 格式不含 EPSG 坐標資訊', sampleCoord);
        if (!srcCrs) return;
        crsInfoLabel = `${srcCrs} (手動指定)`; matchedCrs = srcCrs;
        features3857 = SpatialIO.buildOlFeaturesFromRecords(records, srcCrs);
      } else {
        showToast(`不支援的檔案格式：.${ext}`); return;
      }

      if (!features3857.length) { showToast(`「${name}」轉換後無有效多邊形，請確認坐標系`, 4000); return; }
      if (matchedCrs === 'EPSG:3825' || matchedCrs === 'EPSG:3826') {
        dom.epsgSelect.value = matchedCrs;
        MapCore.setDisplayCRS(matchedCrs);
      }

      activeSourceName = baseName;
      const count = MapCore.loadImportedAoiFeatures(features3857, baseName);
      setEditModeUI(false, true);
      resetTelemetry();
      showToast(`已匯入「${name}」（${count} 個面｜${crsInfoLabel}），可按右鍵生成航線或點擊「編輯多邊形」微調`, 5000);
    } catch (err) {
      console.error(err);
      showToast(`匯入失敗：${err.message}`, 4500);
    }
  }

  async function handleDroppedOrSelectedFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const lookup = new Map();
    files.forEach((f) => lookup.set(f.name.toLowerCase(), { name: f.name, file: f }));
    const target = files.find((f) => IMPORT_EXTS.includes(f.name.split('.').pop().toLowerCase()));
    if (!target) { showToast('請拖曳或選擇 .shp / .zip / .kml / .kmz / .dxf 檔案'); return; }
    await importSpatialToAoi({ name: target.name, file: target }, lookup);
  }

  /* ==================== 圖層資料庫 (本機即時 / GitHub / file:/// 離線直開) ==================== */
  function classifyDatabaseLayerType(fileName, features) {
    if (/village_nlsc|town_moi/i.test(fileName)) return 'village';
    if (features.some((f) => f.get('VILLNAME') || f.get('TOWNNAME'))) return 'village';
    if (/county_moi/i.test(fileName)) return 'county';
    if (features.some((f) => f.get('COUNTYNAME'))) return 'county';
    return 'generic';
  }

  function addLoadedDbRowToLayerPanel(entry) {
    const emptyEl = dom.dbLoadedLayers.querySelector('.db-empty-text');
    if (emptyEl) emptyEl.remove();
    if (dom.dbLoadedLayers.querySelector(`[data-db-id="${CSS.escape(entry.id)}"]`)) return;

    const swatchCls = entry.layerType === 'county' ? 'swatch-county' : entry.layerType === 'village' ? 'swatch-village' : 'swatch-db';
    const row = document.createElement('div');
    row.className = 'db-layer-row';
    row.dataset.dbId = entry.id;
    row.innerHTML = `
      <label title="${entry.name}"><input type="checkbox" checked /><span class="swatch ${swatchCls}"></span><span class="db-layer-name">${entry.name}</span></label>
      <div class="db-layer-actions">
        <button class="tiny-icon-btn zoom" title="手動縮放至此圖層">⌖</button>
        <button class="tiny-icon-btn del" title="移除此圖層">✕</button>
      </div>`;

    row.querySelector('input').addEventListener('change', (e) => MapCore.setDatabaseLayerVisible(entry.id, e.target.checked));
    row.querySelector('.zoom').addEventListener('click', () => MapCore.zoomToDatabaseLayer(entry.id));
    row.querySelector('.del').addEventListener('click', () => {
      MapCore.removeDatabaseLayer(entry.id);
      row.remove();
      if (!dom.dbLoadedLayers.children.length) {
        dom.dbLoadedLayers.innerHTML = '<div class="db-empty-text">尚未雙擊載入資料庫圖層</div>';
      }
      showToast(`已移除圖層「${entry.name}」`);
    });
    dom.dbLoadedLayers.appendChild(row);
  }

  async function loadDatabaseShpEntry(item) {
    const layerId = `db:${item.relPath || item.name}`;
    if (MapCore.hasDatabaseLayer(layerId)) {
      MapCore.setDatabaseLayerVisible(layerId, true);
      const cb = dom.dbLoadedLayers.querySelector(`[data-db-id="${CSS.escape(layerId)}"] input`);
      if (cb) cb.checked = true;
      showToast(`圖層「${item.name}」已開啟顯示`);
      return;
    }

    try {
      showToast(`正在載入圖層「${item.name}」...`, 2200);
      let shpBuffer, dbfBuffer = null, prjText = null, cpgText = null;

      if (item.mode === 'offline-js') {
        const scriptEl = await loadDynamicScript(item.bundleUrl);
        const bundle = window.__SURVEY_GIS_OFFLINE_BUNDLES__?.[item.bundleKey];
        if (!bundle || !bundle.shpB64) throw new Error('離線圖層封裝檔讀取失敗，請重新執行「建立離線圖庫.bat」');
        shpBuffer = base64ToArrayBuffer(bundle.shpB64);
        dbfBuffer = bundle.dbfB64 ? base64ToArrayBuffer(bundle.dbfB64) : null;
        prjText = bundle.prjText || null;
        cpgText = bundle.cpgText || null;
        delete window.__SURVEY_GIS_OFFLINE_BUNDLES__[item.bundleKey];
        scriptEl.remove();
      } else if (item.mode === 'server') {
        const shpRes = await fetch(item.shpUrl);
        if (!shpRes.ok) throw new Error(`無法讀取 ${item.name}`);
        shpBuffer = await shpRes.arrayBuffer();
        if (item.dbfUrl) { const r = await fetch(item.dbfUrl); if (r.ok) dbfBuffer = await r.arrayBuffer(); }
        if (item.prjUrl) { const r = await fetch(item.prjUrl); if (r.ok) prjText = await r.text(); }
        if (item.cpgUrl) { const r = await fetch(item.cpgUrl); if (r.ok) cpgText = await r.text(); }
      } else {
        shpBuffer = await (await getFileObject(item.fileRef)).arrayBuffer();
        const bLow = item.name.slice(0, -4).toLowerCase();
        if (localDbFilesMap.has(`${bLow}.dbf`)) dbfBuffer = await (await getFileObject(localDbFilesMap.get(`${bLow}.dbf`))).arrayBuffer();
        if (localDbFilesMap.has(`${bLow}.prj`)) prjText = await (await getFileObject(localDbFilesMap.get(`${bLow}.prj`))).text();
        if (localDbFilesMap.has(`${bLow}.cpg`)) cpgText = await (await getFileObject(localDbFilesMap.get(`${bLow}.cpg`))).text();
      }

      const { records, sampleCoord } = SpatialIO.extractRecordsFromShp(shpBuffer, dbfBuffer, cpgText);
      if (!records.length) { showToast(`「${item.name}」中無可用多邊形圖徵`); return; }

      const detected = SpatialIO.detectCrsFromPrj(prjText);
      let srcCrs, crsLabel;
      if (detected) {
        srcCrs = detected.code; crsLabel = detected.label;
      } else {
        srcCrs = await askUserForCrs(item.name, '缺少 .prj 投影檔', sampleCoord);
        if (!srcCrs) return;
        crsLabel = `${srcCrs} (手動指定)`;
      }

      const features3857 = SpatialIO.buildOlFeaturesFromRecords(records, srcCrs);
      const layerType = classifyDatabaseLayerType(item.name, features3857);
      const entry = MapCore.addDatabaseLayer(layerId, item.name, features3857, layerType);
      addLoadedDbRowToLayerPanel(entry);

      const note = layerType === 'county' ? '｜黑粗白底 COUNTYNAME' : layerType === 'village' ? '｜黑粗白底 TOWNNAME' : '';
      showToast(`已載入「${item.name}」（${features3857.length} 筆｜${crsLabel}${note}）`, 4200);
    } catch (err) {
      console.error(err);
      showToast(`載入「${item.name}」失敗：${err.message}`, 4500);
    }
  }

  function renderDatabaseList(titleText, items) {
    dom.folderName.textContent = `🗄️ ${titleText}`;
    dom.fileList.innerHTML = '';
    if (!items.length) {
      dom.fileList.innerHTML = '<li class="empty-hint">目錄內尚未發現 <code>.shp</code> 檔案。</li>';
      return;
    }

    items.forEach((item) => {
      const isCounty = /county_moi/i.test(item.name);
      const isVillage = /village_nlsc|town_moi/i.test(item.name);
      const li = document.createElement('li');
      li.innerHTML = `
        <span class="file-name" title="${item.relPath || item.name}（雙擊載入，不變動目前視野）">${item.name}</span>
        <span class="file-tags">
          ${isCounty ? '<span class="ext-tag ext-county">縣市界</span>' : ''}
          ${isVillage ? '<span class="ext-tag ext-village">鄉鎮/村里</span>' : ''}
          ${item.hasPrj ? '<span class="ext-tag ext-prj">+PRJ</span>' : ''}
          <span class="ext-tag ext-shp">SHP</span>
        </span>`;
      li.addEventListener('dblclick', async () => {
        dom.fileList.querySelectorAll('li').forEach((el) => el.classList.remove('active-file'));
        li.classList.add('active-file');
        await loadDatabaseShpEntry(item);
      });
      dom.fileList.appendChild(li);
    });
  }

  async function scanDatabaseFromGitHubApi() {
    const host = window.location.hostname.toLowerCase();
    if (!host.endsWith('.github.io')) return null;
    const owner = host.slice(0, -'.github.io'.length);
    const segs = window.location.pathname.split('/').filter(Boolean);
    const repo = !segs.length || segs[0].toLowerCase() === 'index.html' ? `${owner}.github.io` : segs[0];
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/database/shp`, {
      headers: { Accept: 'application/vnd.github.v3+json' }
    });
    if (!res.ok) return null;
    const entries = await res.json();
    if (!Array.isArray(entries)) return null;

    const filesOnly = entries.filter((e) => e.type === 'file');
    const lowerMap = new Map();
    filesOnly.forEach((f) => lowerMap.set(f.name.toLowerCase(), f.name));
    const rel = (n) => (n ? `database/shp/${encodeURIComponent(n)}` : null);

    return filesOnly
      .filter((f) => f.name.toLowerCase().endsWith('.shp'))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))
      .map((f) => {
        const b = f.name.slice(0, -4).toLowerCase();
        return {
          mode: 'server', name: f.name, relPath: f.name,
          shpUrl: rel(f.name), dbfUrl: rel(lowerMap.get(`${b}.dbf`)),
          prjUrl: rel(lowerMap.get(`${b}.prj`)), cpgUrl: rel(lowerMap.get(`${b}.cpg`)),
          hasPrj: lowerMap.has(`${b}.prj`), hasDbf: lowerMap.has(`${b}.dbf`)
        };
      });
  }

  async function scanDatabaseFromServer() {
    if (window.location.protocol === 'file:') {
      try {
        window.__SURVEY_GIS_OFFLINE_CATALOG__ = null;
        await loadDynamicScript('database/catalog.js', 'data-offline-catalog');
        const data = window.__SURVEY_GIS_OFFLINE_CATALOG__;
        if (data && Array.isArray(data.files)) {
          renderDatabaseList(data.folder || 'database/shp (離線直開)', data.files.map((f) => ({ ...f, mode: 'offline-js' })));
          return;
        }
      } catch (_) {}

      dom.folderName.textContent = '🗄️ database/shp（file:/// 尚未建置離線索引）';
      dom.fileList.innerHTML =
        '<li class="empty-hint">瀏覽器禁止 <code>file:///</code> 直接掃描資料夾，請擇一執行：<br/>1. 雙擊 <code>啟動系統.bat</code>（推薦，即時掃描）<br/>2. 雙擊一次 <code>建立離線圖庫.bat</code> 後重整本頁<br/>3. 或點上方「掛載目錄」手動選取。</li>';
      return;
    }

    const isLocal = window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost';
    if (isLocal) {
      try {
        const r = await fetch('/api/database/shp');
        if (r.ok) {
          const d = await r.json();
          renderDatabaseList(`${d.folder || 'database/shp'} (本機即時)`, (d.files || []).map((f) => ({ ...f, mode: 'server' })));
          return;
        }
      } catch (_) {}
    }

    try {
      const r = await fetch(`./database/catalog.json?t=${Date.now()}`);
      if (r.ok) {
        const d = await r.json();
        renderDatabaseList(d.folder || 'database/shp', (d.files || []).map((f) => ({ ...f, mode: 'server' })));
        return;
      }
    } catch (_) {}

    try {
      const gh = await scanDatabaseFromGitHubApi();
      if (gh) { renderDatabaseList('database/shp (GitHub)', gh); return; }
    } catch (_) {}

    dom.folderName.textContent = '🗄️ database/shp（未找到索引檔）';
    dom.fileList.innerHTML = '<li class="empty-hint">請先執行 <code>python run_gis.py --build-only</code> 產生 <code>database/catalog.json</code>，或點「掛載目錄」。</li>';
  }

  function loadLocalDbFolder(folderTitle, wrappedFiles) {
    localDbFilesMap.clear();
    const prjSet = new Set();
    wrappedFiles.forEach((item) => {
      const low = item.name.toLowerCase();
      localDbFilesMap.set(low, item);
      if (low.endsWith('.prj')) prjSet.add(low.slice(0, -4));
    });
    const shpItems = wrappedFiles
      .filter((i) => i.name.toLowerCase().endsWith('.shp'))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))
      .map((i) => ({ mode: 'local', name: i.name, relPath: i.name, fileRef: i, hasPrj: prjSet.has(i.name.slice(0, -4).toLowerCase()) }));
    renderDatabaseList(folderTitle, shpItems);
    showToast(`已掛載圖層資料庫「${folderTitle}」（共 ${shpItems.length} 個 SHP）`);
  }

  dom.btnRefreshDb.addEventListener('click', () => { scanDatabaseFromServer(); showToast('已重新掃描圖層資料庫'); });
  dom.btnOpenFolder.addEventListener('click', async () => {
    if (window.location.protocol === 'file:' || !window.showDirectoryPicker) {
      dom.folderFallback.value = ''; dom.folderFallback.click(); return;
    }
    try {
      const dir = await window.showDirectoryPicker();
      const list = [];
      for await (const e of dir.values()) if (e.kind === 'file') list.push({ name: e.name, handle: e });
      loadLocalDbFolder(dir.name, list);
    } catch (err) { if (err.name !== 'AbortError') dom.folderFallback.click(); }
  });
  dom.folderFallback.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const title = files[0].webkitRelativePath ? files[0].webkitRelativePath.split('/')[0] : 'database/shp';
    loadLocalDbFolder(title, files.map((f) => ({ name: f.name, file: f })));
  });

  /* ==================== 雙模式匯出視窗 ==================== */
  function syncExportFormatUi() {
    const fmt = document.querySelector('input[name="export-format"]:checked').value;
    const isGoogle = fmt === 'kml' || fmt === 'kmz';
    dom.exportCrsSelect.disabled = isGoogle;
    dom.exportCrsSelect.value = isGoogle ? 'EPSG:4326' : MapCore.getDisplayCRS();
    dom.exportCrsNote.textContent = isGoogle ? 'OGC 標準強制輸出 EPSG:4326' : '預設同步右下角坐標系';
  }
  document.querySelectorAll('input[name="export-format"]').forEach((r) => r.addEventListener('change', syncExportFormatUi));

  dom.btnOpenExport.addEventListener('click', () => {
    if (!lastPlanResult) return;
    const isBathy = lastPlanResult.mode === 'bathy';
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    dom.exportModalTitle.textContent = isBathy ? '匯出水深測量航線' : '匯出 UAV 飛行路徑';
    dom.exportFilename.value = `${activeSourceName}_${isBathy ? 'Bathy' : 'UAV'}_${today}`;
    dom.expLblPath.textContent = isBathy ? '水深主測線（含長度、船速與時間屬性）' : 'UAV 飛行路徑（含航程、耗時與重疊度屬性）';
    dom.expLblSub.textContent = isBathy ? '水深檢核線 (Check Lines)' : '曝光拍照點位 (Waypoints)';
    dom.expLblAoi.innerHTML = isBathy ? '<strong>包含施測範圍</strong>（測區多邊形 AOI）' : '<strong>包含飛行範圍</strong>（測區多邊形 AOI）';
    syncExportFormatUi();
    dom.exportModal.hidden = false;
  });

  const closeExportModal = () => { dom.exportModal.hidden = true; };
  dom.exportModalClose.addEventListener('click', closeExportModal);
  dom.exportModalCancel.addEventListener('click', closeExportModal);

  dom.exportModalRun.addEventListener('click', async () => {
    if (!lastPlanResult) return;
    const format = document.querySelector('input[name="export-format"]:checked').value;
    const targetCrs = dom.exportCrsSelect.value;
    const baseName = (dom.exportFilename.value || 'Survey_Plan').trim().replace(/[\\/:*?"<>|]/g, '_') || 'Survey_Plan';
    const options = {
      baseName,
      includePath: dom.expIncPath.checked,
      includeSub: dom.expIncSub.checked,
      includeAoi: dom.expIncAoi.checked
    };
    if (!options.includePath && !options.includeSub && !options.includeAoi) {
      showToast('請至少勾選一項要匯出的內容'); return;
    }

    const params = lastPlanResult.mode === 'bathy' ? readBathyParams() : readUavParams();
    const aoiRing = MapCore.getActiveAoiRingInCRS(lastPlanResult.metricCRS);

    try {
      if (format === 'kml') {
        const str = SpatialIO.buildKmlString(lastPlanResult, aoiRing, params, options);
        SpatialIO.downloadBlob(new Blob([str], { type: 'application/vnd.google-earth.kml+xml;charset=utf-8' }), `${baseName}.kml`);
      } else if (format === 'kmz') {
        SpatialIO.downloadBlob(await SpatialIO.buildKmzBlob(lastPlanResult, aoiRing, params, options), `${baseName}.kmz`);
      } else if (format === 'dxf') {
        const str = SpatialIO.buildDxfString(lastPlanResult, aoiRing, params, targetCrs, options);
        SpatialIO.downloadBlob(new Blob([str], { type: 'application/dxf;charset=utf-8' }), `${baseName}_${targetCrs.replace(':', '')}.dxf`);
      } else if (format === 'shp') {
        SpatialIO.downloadBlob(await SpatialIO.buildShpZipBlob(lastPlanResult, aoiRing, params, targetCrs, options), `${baseName}_${targetCrs.replace(':', '')}_SHP.zip`);
      }
      closeExportModal();
      showToast(`已匯出 ${format.toUpperCase()}（${targetCrs}｜${options.includeAoi ? '含測區範圍' : '不含測區範圍'}）`, 3800);
    } catch (err) {
      console.error(err);
      showToast(`匯出失敗：${err.message}`, 4200);
    }
  });

  /* ==================== 地圖初始化與全部介面事件 ==================== */
  MapCore.init('map', {
    onPointerMove: (coord, crs) => {
      dom.coordDisplay.textContent = crs === 'EPSG:4326'
        ? `Lon: ${coord[0].toFixed(6)}°, Lat: ${coord[1].toFixed(6)}°`
        : `E: ${coord[0].toFixed(2)}, N: ${coord[1].toFixed(2)}`;
    },
    onAoiDrawn: () => {
      activeSourceName = 'Custom_AOI';
      recalculateActivePlan();
      showToast(`已建立測區並自動生成${activePlannerMode === 'bathy' ? '水深軌跡航線' : 'UAV 飛行航線'}（可點「編輯多邊形」微調頂點）`);
    },
    onAoiModified: () => {
      if (MapCore.getCurrentAoiPolygon()) {
        recalculateActivePlan();
      }
    },
    onContextMenu: showContextMenu
  });

  // 全螢幕拖曳匯入
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dom.dropOverlay.hidden = false;
  });
  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null || e.clientX <= 0 || e.clientY <= 0 || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) {
      dom.dropOverlay.hidden = true;
    }
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dom.dropOverlay.hidden = true;
    if (e.dataTransfer?.files.length) handleDroppedOrSelectedFiles(e.dataTransfer.files);
  });

  // 頂部工具列
  dom.btnImportFile.addEventListener('click', () => { dom.importFileInput.value = ''; dom.importFileInput.click(); });
  dom.importFileInput.addEventListener('change', (e) => handleDroppedOrSelectedFiles(e.target.files));
  dom.btnDraw.addEventListener('click', () => {
    hideContextMenu();
    setEditModeUI(false, true);
    isDrawing = !isDrawing;
    dom.btnDraw.classList.toggle('active', isDrawing);
    MapCore.toggleDrawPolygon(isDrawing, () => { isDrawing = false; dom.btnDraw.classList.remove('active'); });
    if (isDrawing) showToast('請依序點擊繪製測區頂點，雙擊滑鼠左鍵完成閉合');
  });
  dom.btnEdit.addEventListener('click', () => {
    hideContextMenu();
    if (!MapCore.hasAoiFeatures()) return;
    setEditModeUI(!MapCore.isEditing());
  });
  dom.btnZoomAoi.addEventListener('click', () => MapCore.zoomToAoi());
  dom.btnClear.addEventListener('click', () => {
    hideContextMenu();
    MapCore.clearAll();
    setEditModeUI(false, true);
    resetTelemetry();
    showToast('已清除測區、航線與定位標記');
  });

  // 左下底圖與圖層開關
  document.querySelectorAll('input[name="basemap"]').forEach((r) => r.addEventListener('change', (e) => MapCore.setBasemap(e.target.value)));
  dom.basemapOpacity.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    dom.basemapOpacityVal.textContent = `${pct}%`;
    MapCore.setBasemapOpacity(pct / 100);
  });
  dom.toggleAoi.addEventListener('change', (e) => MapCore.setVectorVisibility('aoi', e.target.checked));
  dom.togglePath.addEventListener('change', (e) => MapCore.setVectorVisibility('path', e.target.checked));
  dom.toggleWaypoints.addEventListener('change', (e) => MapCore.setVectorVisibility('waypoints', e.target.checked));
  dom.toggleChecklines.addEventListener('change', (e) => MapCore.setVectorVisibility('checklines', e.target.checked));

  // 右下 EPSG 切換
  dom.epsgSelect.addEventListener('change', (e) => {
    MapCore.setDisplayCRS(e.target.value);
    showToast(`坐標系統已切換至 ${e.target.value}`);
    recalculateActivePlan();
  });

  // 右側模式分頁切換
  dom.tabModeUav.addEventListener('click', () => switchPlannerMode('uav', true));
  dom.tabModeBathy.addEventListener('click', () => switchPlannerMode('bathy', true));

  // UAV 參數連動
  dom.cameraPreset.addEventListener('change', () => {
    const isManual = dom.cameraPreset.value === 'MANUAL';
    dom.modeCameraFields.hidden = isManual;
    dom.modeManualFields.hidden = !isManual;
    recalculateActivePlan();
  });
  dom.azimuthRange.addEventListener('input', () => { dom.azimuthNum.value = dom.azimuthRange.value; recalculateActivePlan(); });
  dom.azimuthNum.addEventListener('input', () => {
    dom.azimuthRange.value = Math.max(0, Math.min(359, Number(dom.azimuthNum.value) || 0));
    recalculateActivePlan();
  });
  [dom.altitude, dom.frontOverlap, dom.sideOverlap, dom.manualSpacing, dom.manualFront, dom.speed, dom.overshoot]
    .forEach((el) => el.addEventListener('input', recalculateActivePlan));

  // 水深測量參數連動
  dom.bathyAzimuthRange.addEventListener('input', () => { dom.bathyAzimuthNum.value = dom.bathyAzimuthRange.value; recalculateActivePlan(); });
  dom.bathyAzimuthNum.addEventListener('input', () => {
    dom.bathyAzimuthRange.value = Math.max(0, Math.min(359, Number(dom.bathyAzimuthNum.value) || 0));
    recalculateActivePlan();
  });
  dom.bathyLineSpacing.addEventListener('input', () => {
    const sp = parseFloat(dom.bathyLineSpacing.value);
    if (Number.isFinite(sp) && sp > 0) {
      dom.bathyCheckSpacing.value = Math.round(sp * 5 * 10) / 10;
    }
    recalculateActivePlan();
  });
  dom.bathyCheckSpacing.addEventListener('input', recalculateActivePlan);
  document.querySelectorAll('input[name="sonar-type"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      const preset = UavPlanner.SONAR_PRESETS[e.target.value];
      if (preset) dom.bathySpeed.value = preset.defaultKnots;
      recalculateActivePlan();
    });
  });
  [dom.bathySpeed, dom.bathyOvershoot].forEach((el) => el.addEventListener('input', recalculateActivePlan));

  // 啟動時自動掃描圖層資料庫
  scanDatabaseFromServer();
})();