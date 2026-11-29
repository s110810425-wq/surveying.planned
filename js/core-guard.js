/**
 * core-guard.js
 * 前端防窺與除錯阻斷模組（不封鎖右鍵版本）：
 * 1. 封鎖 F12、Ctrl+Shift+I/J/C/K、Ctrl+U (檢視原始碼)、Ctrl+S (另存網頁) 與 macOS 對應快捷鍵
 * 2. 完全不攔截全域右鍵，確保地圖自訂選單與面板操作 100% 正常運作
 * 3. 主動偵測開發者工具開啟（含透過右鍵「檢查」或瀏覽器選單強制開啟），觸發即拉起全螢幕防護遮罩
 */
(function () {
  'use strict';
  const isLocalDev =
    window.location.protocol === 'file:' ||
    window.location.hostname === '127.0.0.1' ||
    window.location.hostname === 'localhost';

  const CONFIG = {
    // 本機開發 (file:/// 或 localhost) 自動停用方便除錯；上線至 GitHub Pages 自動啟用防護
    DEV_BYPASS: isLocalDev,
    ENABLE_DEBUGGER_TRAP: true,
    CHECK_INTERVAL_MS: 800,
    TRAP_THRESHOLD_MS: 120
  };

  if (CONFIG.DEV_BYPASS) return;

  let shieldVisible = false;

  /* 1. 攔截開發者工具與另存網頁快捷鍵（不影響 Ctrl+C/V、Alt+點擊刪點與右鍵操作） */
  window.addEventListener(
    'keydown',
    function (e) {
      const key = (e.key || '').toLowerCase();
      const ctrlOrMeta = e.ctrlKey || e.metaKey;

      const isF12 = e.key === 'F12' || e.keyCode === 123;
      const isDevToolsCombo = ctrlOrMeta && e.shiftKey && ['i', 'j', 'c', 'k'].includes(key);
      const isMacDevTools = e.metaKey && e.altKey && ['i', 'j', 'c', 'u'].includes(key);
      const isViewSourceOrSave = ctrlOrMeta && !e.shiftKey && !e.altKey && ['u', 's'].includes(key);

      if (isF12 || isDevToolsCombo || isMacDevTools || isViewSourceOrSave) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }
    },
    true
  );

  /* 2. 防護遮罩建立與切換 */
  function ensureShieldElement() {
    let shield = document.getElementById('core-guard-shield');
    if (shield || !document.body) return shield;

    shield = document.createElement('div');
    shield.id = 'core-guard-shield';
    shield.style.cssText = [
      'position:fixed',
      'inset:0',
      'z-index:2147483647',
      'background:#070b14',
      'color:#f1f5f9',
      'display:none',
      'flex-direction:column',
      'align-items:center',
      'justify-content:center',
      'gap:14px',
      'text-align:center',
      'padding:24px',
      'font-family:"Noto Sans TC","Microsoft JhengHei",sans-serif',
      'user-select:none'
    ].join(';');

    shield.innerHTML = `
      <div style="font-size:40px;color:#ef4444;">⛔</div>
      <div style="font-size:18px;font-weight:700;letter-spacing:0.5px;">系統已啟用原始碼保護機制</div>
      <div style="font-size:13px;color:#94a3b8;max-width:420px;line-height:1.7;">
        偵測到瀏覽器開發者工具已開啟，為保護測量規劃演算法與圖資內容，系統已暫停顯示畫面。<br/>
        請關閉開發者工具後點擊下方按鈕重新載入。
      </div>
      <button id="core-guard-reload" style="
        margin-top:6px;padding:8px 18px;border-radius:8px;
        border:1px solid rgba(56,189,248,0.6);background:rgba(14,165,233,0.22);
        color:#e0f2fe;font-size:13px;cursor:pointer;
      ">重新載入系統</button>
    `;

    document.body.appendChild(shield);
    const reloadBtn = document.getElementById('core-guard-reload');
    if (reloadBtn) {
      reloadBtn.addEventListener('click', () => window.location.reload());
    }
    return shield;
  }

  function setShieldState(locked) {
    if (shieldVisible === locked) return;
    const shield = ensureShieldElement();
    if (!shield) return;
    shieldVisible = locked;
    shield.style.display = locked ? 'flex' : 'none';
  }

  /* 3. 開發者工具主動偵測迴圈 */
  function startDevToolsMonitor() {
    if (!CONFIG.ENABLE_DEBUGGER_TRAP) return;

    const triggerTrap = Function('debugger');
    setInterval(function () {
      const start = performance.now();
      try {
        triggerTrap();
      } catch (_) {}
      const elapsed = performance.now() - start;

      if (elapsed > CONFIG.TRAP_THRESHOLD_MS) {
        setShieldState(true);
        try {
          console.clear();
        } catch (_) {}
      } else if (shieldVisible) {
        setShieldState(false);
      }
    }, CONFIG.CHECK_INTERVAL_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startDevToolsMonitor);
  } else {
    startDevToolsMonitor();
  }
})();