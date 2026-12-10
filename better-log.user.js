// ==UserScript==
// @name         PIW — Botão Log de Capturas na sidebar
// @namespace    http://tampermonkey.net/
// @version      1.6.1
// @description  Adiciona o botão 📜 na sidebar do PIW-QOL que abre o Log de Capturas com filtros persistentes, ordenação, ícones e botão de limpar histórico. Janela redimensionável pela alça no canto, modo reduzido, scroll, adapta-se ao viewport e auto-refresh a cada 40s quando a aba está visível.
// @author       KizaniN
// @match        https://poke.idleworld.online/play*
// @grant        none
// @run-at       document-start
// @homepageURL  https://github.com/mateuspedro/PIW-Better-log
// @supportURL   https://github.com/mateuspedro/PIW-Better-log/issues
// @updateURL    https://raw.githubusercontent.com/mateuspedro/PIW-Better-log/main/better-log.user.js
// @downloadURL  https://raw.githubusercontent.com/mateuspedro/PIW-Better-log/main/better-log.user.js
// ==/UserScript==

(function() {
    'use strict';

    const AUTO_REFRESH_MS = 40000;
    const VISIBLE_ROWS = 10;          // linhas visíveis antes do scroll
    const ROW_HEIGHT_ESTIMATE = 46;   // altura aproximada de uma linha (px)
    const COMPACT_VISIBLE_ROWS = 10;  // linhas visíveis no modo reduzido
    const COMPACT_ROW_HEIGHT = 30;    // altura de uma linha no modo reduzido (px)
    const MIN_WINDOW_WIDTH = 300;
    const MIN_WINDOW_HEIGHT = 240;
    const STORAGE_COMPACT = 'script_capture_log_compact_v1';
    const STORAGE_SIZE = 'script_capture_log_size_v1';

    // ===== Interceptação do WebSocket para detectar capturas em tempo real =====
    const NativeWebSocket = window.WebSocket;
    const nativeWebSocketSend = NativeWebSocket.prototype.send;
    let gameSocket = null;
    const trackedGameSockets = new WeakSet();
    const captureLogRefreshCallbacks = new Set();

    function notifyCaptureLogRefresh() {
        captureLogRefreshCallbacks.forEach(cb => {
            try { cb(); } catch (e) { console.warn('[PIW-Better-log] refresh callback falhou:', e); }
        });
    }

    function trackGameSocket(socket, url = socket?.url) {
        if (!socket || !String(url || '').includes('/ws')) return socket;
        if (!gameSocket || gameSocket.readyState !== NativeWebSocket.OPEN) gameSocket = socket;
        if (trackedGameSockets.has(socket)) return socket;
        trackedGameSockets.add(socket);
        socket.addEventListener('message', event => {
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            if (message?.type === 'catch-result' && message.success === true) {
                notifyCaptureLogRefresh();
            }
        });
        socket.addEventListener('close', () => {
            if (gameSocket === socket) gameSocket = null;
        });
        return socket;
    }

    function TrackedWebSocket(url, protocols) {
        const socket = protocols === undefined
            ? new NativeWebSocket(url)
            : new NativeWebSocket(url, protocols);
        return trackGameSocket(socket, url);
    }
    TrackedWebSocket.prototype = NativeWebSocket.prototype;
    Object.setPrototypeOf(TrackedWebSocket, NativeWebSocket);
    window.WebSocket = TrackedWebSocket;

    NativeWebSocket.prototype.send = function(data) {
        trackGameSocket(this);
        return nativeWebSocketSend.call(this, data);
    };

    function getPokemonQualityInfo(multiplier) {
        const value = Number(multiplier);
        if (!Number.isFinite(value)) return null;
        if (value < 1.0) return { label: 'Fraca', color: '#9e9e9e' };
        if (value < 1.1) return { label: 'Comum', color: '#a8a8a8' };
        if (value < 1.3) return { label: 'Incomum', color: '#5ed7b9' };
        if (value < 1.5) return { label: 'Rara', color: '#69b7ff' };
        if (value < 1.7) return { label: 'Épica', color: '#d985ff' };
        if (value < 2.0) return { label: 'Lendária', color: '#f1c644' };
        if (value < 3.0) return { label: 'Mítica', color: '#ff6680' };
        if (value < 4.0) return { label: 'Anciã', color: '#ff9800' };
        return { label: 'Divina', color: '#00bcd4' };
    }
    function formatPokemonQuality(multiplier) {
        const info = getPokemonQualityInfo(multiplier);
        const value = Number(multiplier);
        return info ? `${info.label} ×${value.toFixed(2)}` : null;
    }
    function escapeHTML(v) {
        return String(v ?? '').replace(/[&<>"']/g, c => ({
            '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'
        })[c]);
    }
    function getGameTokens() {
        try { return JSON.parse(sessionStorage.getItem('pokeweb:tokens') || 'null'); } catch { return null; }
    }
    async function refreshGameAccessToken() {
        const tokens = getGameTokens();
        if (!tokens?.refreshToken) return null;
        const response = await fetch('/api/auth/refresh', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refreshToken: tokens.refreshToken })
        });
        if (!response.ok) return null;
        const refreshed = await response.json();
        if (!refreshed?.accessToken) return null;
        sessionStorage.setItem('pokeweb:tokens', JSON.stringify(refreshed));
        return refreshed.accessToken;
    }
    async function gameApiRequest(url, options = {}) {
        const send = accessToken => fetch(url, {
            ...options,
            headers: {
                ...(options.body ? { 'Content-Type': 'application/json' } : {}),
                ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
                ...(options.headers || {})
            }
        });
        let response = await send(getGameTokens()?.accessToken);
        if (response.status === 401) {
            const refreshedToken = await refreshGameAccessToken();
            if (refreshedToken) response = await send(refreshedToken);
        }
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result?.message || `HTTP ${response.status}`);
        return result;
    }

    // CSS do log de capturas (janela arrastável)
    (function injectCaptureLogStyles() {
        if (document.getElementById('script-capture-log-styles')) return;
        const css = document.createElement('style');
        css.id = 'script-capture-log-styles';
        css.textContent = `
            .script-capture-log-backdrop {
                background: transparent !important;
                backdrop-filter: none !important;
            }
            .script-custom-capture-log .script-cl-tab.on {
                background: linear-gradient(rgb(230, 205, 142), rgb(200, 162, 78)) !important;
                color: rgb(26, 18, 6) !important;
                border-color: rgb(106, 82, 35) !important;
            }
            .script-custom-capture-log .script-cl-list > div:hover {
                background: rgba(200, 170, 110, .08) !important;
                border-color: rgba(200, 170, 110, .24) !important;
            }
            .script-capture-log-titlebar:active {
                cursor: grabbing !important;
            }
            /* Scrollbar discreta e estilizada */
            .script-custom-capture-log .script-cl-list::-webkit-scrollbar {
                width: 8px;
            }
            .script-custom-capture-log .script-cl-list::-webkit-scrollbar-track {
                background: rgba(0,0,0,.18);
                border-radius: 4px;
            }
            .script-custom-capture-log .script-cl-list::-webkit-scrollbar-thumb {
                background: rgba(200,170,110,.42);
                border-radius: 4px;
            }
            .script-custom-capture-log .script-cl-list::-webkit-scrollbar-thumb:hover {
                background: rgba(200,170,110,.68);
            }
            .script-custom-capture-log .script-cl-list {
                scrollbar-width: thin;
                scrollbar-color: rgba(200,170,110,.42) rgba(0,0,0,.18);
            }
            /* Botão de limpar filtros */
            .script-custom-capture-log .script-cl-reset-filters {
                background: #0c161f;
                color: #a0aec0;
                border: 1px solid #273f52;
                border-radius: 5px;
                padding: 5px 7px;
                font-size: 11px;
                cursor: pointer;
            }
            .script-custom-capture-log .script-cl-reset-filters:hover {
                color: #e2e8f0;
                border-color: #3a5a70;
            }
            /* Layout responsivo: o painel é o container, então reage à largura dele ao redimensionar */
            .script-custom-capture-log {
                container-type: inline-size;
            }
            .script-custom-capture-log .script-capture-log-titlebar > span:first-child {
                min-width: 0;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .script-custom-capture-log .script-capture-log-totals {
                flex: 1 1 auto;
                min-width: 0;
                overflow: hidden;
                white-space: nowrap;
                text-overflow: ellipsis;
            }
            .script-custom-capture-log .script-capture-log-titlebar > button {
                flex-shrink: 0;
            }
            .script-custom-capture-log .script-cl-tabs > button {
                flex: 1 1 0;
                min-width: 0;
            }
            .script-custom-capture-log .script-cl-filters {
                grid-template-columns: minmax(0,1.4fr) repeat(2,minmax(0,.7fr)) minmax(0,1fr);
            }
            .script-custom-capture-log .script-cl-filters > * {
                min-width: 0;
                width: 100%;
                box-sizing: border-box;
            }
            .script-custom-capture-log .script-cl-status {
                min-width: 0;
            }
            .script-custom-capture-log .script-cl-list-footer {
                flex: 1 1 auto;
                min-width: 0;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .script-custom-capture-log .script-cl-row-full {
                display: grid;
                grid-template-columns: 34px minmax(0,1.4fr) minmax(0,1fr) minmax(0,.7fr) minmax(0,.7fr);
                gap: 8px;
                align-items: center;
            }
            .script-custom-capture-log .script-cl-row-stats {
                display: contents;
            }
            @container (max-width: 460px) {
                .script-custom-capture-log .script-cl-filters {
                    grid-template-columns: minmax(0,1fr) minmax(0,1fr);
                }
                .script-custom-capture-log .script-cl-filters > .script-cl-search,
                .script-custom-capture-log .script-cl-filters > select {
                    grid-column: 1 / -1;
                }
                .script-custom-capture-log .script-cl-row-full {
                    grid-template-columns: 34px minmax(0,1fr);
                    gap: 3px 8px;
                }
                .script-custom-capture-log .script-cl-row-icon {
                    grid-row: 1 / span 2;
                }
                .script-custom-capture-log .script-cl-row-stats {
                    display: flex;
                    flex-wrap: wrap;
                    gap: 2px 10px;
                    grid-column: 2;
                    min-width: 0;
                }
            }
        `;
        (document.head || document.documentElement).appendChild(css);
    })();

    const POKEMON_ITEM_ICONS = {
        1:36575,2:36585,3:36595,4:36605,5:36615,6:36625,7:36634,8:36643,9:36651,10:36669,
        11:36660,12:36702,13:36696,14:36687,15:36705,16:36722,17:36713,18:36731,19:36740,20:36755,
        21:36758,22:36767,23:36776,24:36785,25:36639,26:36647,27:36601,28:36611,29:36586,30:36606,
        31:36596,32:36576,33:36626,34:36616,35:36644,36:36635,37:36674,38:36683,39:36620,40:36630,
        41:36580,42:36590,43:36717,44:36726,45:36735,46:36652,47:36661,48:36670,49:36900,50:36688,
        51:36697,52:36723,53:36714,54:36656,55:36665,56:36706,57:36759,58:36782,59:36741,60:36732,
        61:36768,62:36786,63:36691,64:36700,65:36709,66:36771,67:36780,68:36789,69:36777,70:36577,
        71:36587,72:36676,73:36685,74:36744,75:36753,76:36762,77:36597,78:36607,79:36617,80:36627,
        81:36631,82:36640,83:36636,84:36692,85:36701,86:36799,87:36653,88:36655,89:36641,90:36671,
        91:36662,92:36680,93:36689,94:36698,95:36707,96:36715,97:36724,98:36592,99:36733,100:36694,
        101:36703,102:36751,103:36760,104:36769,105:36778,106:36737,107:36648,108:36588,109:36673,110:36682,
        111:36710,112:36718,113:36598,114:36608,115:36618,116:36781,117:36738,118:36745,119:36754,120:36581,
        121:36591,122:36628,123:36637,124:36645,125:36622,126:36663,127:36621,128:36672,129:36711,130:36720,
        131:36681,132:36690,133:36699,134:36708,135:36716,136:36725,137:36734,138:36743,139:36752,140:36761,
        141:36770,142:36779,143:36788,147:36629,148:36638,149:36646,150:36609
    };

    function getPokemonIconUrl(speciesId) {
        const id = Number(speciesId);
        if (!Number.isFinite(id)) return '';
        if (id >= 152 && id <= 251 && id !== 201) return `/assets/pokeitems/gen2/${id}.png`;
        if ((id >= 252 && id <= 386) || id === 447 || id === 448) return `/assets/pokeitems/gen3/${id}.png`;
        return POKEMON_ITEM_ICONS[id] ? `/assets/pokeitems/${POKEMON_ITEM_ICONS[id]}.png` : '';
    }

    let activeCaptureLogRefreshTimer = null;

    function stopCaptureLogAutoRefresh() {
        if (activeCaptureLogRefreshTimer !== null) {
            clearInterval(activeCaptureLogRefreshTimer);
            activeCaptureLogRefreshTimer = null;
        }
    }

    // ===== Persistência de filtros =====
    const FILTERS_STORAGE_KEY = 'script_capture_log_filters_v1';
    const DEFAULT_FILTERS = {
        tab: 'all',
        search: '',
        ivMin: '',
        ivMax: '',
        sort: 'recent'
    };
    function loadSavedFilters() {
        try {
            const raw = JSON.parse(localStorage.getItem(FILTERS_STORAGE_KEY) || 'null');
            if (!raw || typeof raw !== 'object') return { ...DEFAULT_FILTERS };
            return {
                tab: ['all', 'shiny', 'normal'].includes(raw.tab) ? raw.tab : DEFAULT_FILTERS.tab,
                search: typeof raw.search === 'string' ? raw.search : DEFAULT_FILTERS.search,
                ivMin: raw.ivMin !== undefined && raw.ivMin !== null ? String(raw.ivMin) : DEFAULT_FILTERS.ivMin,
                ivMax: raw.ivMax !== undefined && raw.ivMax !== null ? String(raw.ivMax) : DEFAULT_FILTERS.ivMax,
                sort: ['recent','oldest','quality-desc','quality-asc','iv-desc','iv-asc','name'].includes(raw.sort)
                    ? raw.sort : DEFAULT_FILTERS.sort
            };
        } catch {
            return { ...DEFAULT_FILTERS };
        }
    }
    function saveFilters(state) {
        try {
            localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify({
                tab: state.tab,
                search: state.search,
                ivMin: state.ivMin,
                ivMax: state.ivMax,
                sort: state.sort
            }));
        } catch {}
    }

    function clampNumber(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }
    function loadCaptureLogSize() {
        try {
            const size = JSON.parse(localStorage.getItem(STORAGE_SIZE) || 'null');
            return Number.isFinite(size?.width) && Number.isFinite(size?.height) ? size : null;
        } catch {
            return null;
        }
    }
    function loadCaptureLogCompact() {
        return localStorage.getItem(STORAGE_COMPACT) === 'true';
    }

    // ===== Clamp de posição para manter a janela dentro do viewport =====
    function clampModalPosition(left, top, width, height) {
        const maxLeft = Math.max(0, window.innerWidth - width);
        const maxTop = Math.max(0, window.innerHeight - height);
        return {
            left: Math.min(maxLeft, Math.max(0, left)),
            top: Math.min(maxTop, Math.max(0, top))
        };
    }

    function showCustomCaptureLog() {
        document.querySelector('.script-capture-log-backdrop')?.remove();
        stopCaptureLogAutoRefresh();

        // Estado inicial carregado do localStorage
        const savedFilters = loadSavedFilters();
        const state = {
            tab: savedFilters.tab,
            sort: savedFilters.sort,
            search: savedFilters.search,
            ivMin: savedFilters.ivMin,
            ivMax: savedFilters.ivMax,
            allRows: [],
            loading: false,
            compact: loadCaptureLogCompact()
        };

        const STORAGE_POS = 'script_capture_log_pos_v1';
        let savedPos = null;
        try { savedPos = JSON.parse(localStorage.getItem(STORAGE_POS) || 'null'); } catch {}

        // Tamanho salvo pelo usuário na alça do canto; sem ele, a largura segue o viewport
        const savedSize = loadCaptureLogSize();
        // Largura e altura coerentes com o viewport (10 linhas + header + filtros + rodapé)
        const modalWidth = savedSize
            ? clampNumber(savedSize.width, MIN_WINDOW_WIDTH, window.innerWidth - 8)
            : Math.min(560, Math.max(320, window.innerWidth * 0.94));
        const listMaxHeight = VISIBLE_ROWS * ROW_HEIGHT_ESTIMATE + (VISIBLE_ROWS - 1) * 5; // 5 = gap

        let initialStyle;
        if (savedPos && Number.isFinite(savedPos.left) && Number.isFinite(savedPos.top)) {
            const clamped = clampModalPosition(savedPos.left, savedPos.top, modalWidth, 400);
            initialStyle = `position:fixed;left:${clamped.left}px;top:${clamped.top}px;`;
        } else {
            initialStyle = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);';
        }

        const backdrop = document.createElement('div');
        backdrop.className = 'script-capture-log-backdrop';
        backdrop.style.cssText = 'position:fixed;inset:0;background:transparent;pointer-events:none;z-index:10150;';
        backdrop.innerHTML = `
            <div class="script-custom-capture-log" style="${initialStyle}width:min(560px,94vw);max-height:70vh;display:flex;flex-direction:column;background:linear-gradient(rgba(16,24,35,.99),rgba(9,14,21,.99));color:rgb(233,226,208);border:2px solid rgb(120,90,40);border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.7);font-family:Barlow,sans-serif;pointer-events:auto;">
                <div class="script-capture-log-titlebar" style="min-height:40px;box-sizing:border-box;padding:10px 12px 6px;border-bottom:1px solid rgba(200,170,110,.16);color:rgb(240,230,210);font-size:15px;font-weight:700;display:flex;align-items:center;gap:8px;cursor:grab;user-select:none;">
                    <span>📜 Log de Capturas</span>
                    <span class="script-capture-log-totals" style="margin-left:8px;font-size:11px;color:#a0aec0;font-weight:400;"></span>
                    <button class="script-capture-log-refresh mk-bulk-btn" type="button" title="Atualizar agora" style="margin-left:auto;font-size:11px;padding:2px 6px;cursor:pointer;">↻</button>
                    <button class="script-capture-log-compact mk-bulk-btn" type="button" title="Alternar modo reduzido" style="font-size:11px;padding:2px 6px;cursor:pointer;white-space:nowrap;"></button>
                    <button class="script-capture-log-close" type="button" aria-label="Fechar" style="background:none;border:0;color:#a0aec0;font-size:20px;cursor:pointer;margin-left:4px;padding:0 4px;">×</button>
                </div>
                <div style="padding:10px 12px;display:flex;flex-direction:column;gap:8px;overflow:hidden;flex:1;min-height:0;">
                    <div class="script-cl-tabs" style="display:flex;gap:5px;">

                        <button class="mk-bulk-btn script-cl-tab" data-tab="shiny" type="button">✨ Shiny</button>
                        <button class="mk-bulk-btn script-cl-tab" data-tab="normal" type="button">Normais</button>
                    </div>
                    <div class="script-cl-filters" style="display:grid;gap:5px;background:#101d27;border:1px solid #203544;border-radius:7px;padding:6px;">
                        <input class="script-cl-search" type="search" placeholder="Buscar Pokémon..." style="background:#0c161f;color:#e2e8f0;border:1px solid #273f52;border-radius:5px;padding:5px 7px;font-size:12px;">
                        <input class="script-cl-iv-min" type="number" min="0" max="192" placeholder="IV mín." style="background:#0c161f;color:#e2e8f0;border:1px solid #273f52;border-radius:5px;padding:5px 7px;font-size:12px;">
                        <input class="script-cl-iv-max" type="number" min="0" max="192" placeholder="IV máx." style="background:#0c161f;color:#e2e8f0;border:1px solid #273f52;border-radius:5px;padding:5px 7px;font-size:12px;">
                        <select class="script-cl-sort" style="background:#0c161f;color:#e2e8f0;border:1px solid #273f52;border-radius:5px;padding:5px 7px;font-size:12px;">
                            <option value="recent">Mais recentes</option>
                            <option value="oldest">Mais antigos</option>
                            <option value="quality-desc">Qualidade ↓</option>
                            <option value="quality-asc">Qualidade ↑</option>
                            <option value="iv-desc">IV ↓</option>
                            <option value="iv-asc">IV ↑</option>
                            <option value="name">Nome (A–Z)</option>
                        </select>
                    </div>
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:0 2px;">
                        <div class="script-cl-status" style="color:#a0aec0;font-size:11px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">Carregando…</div>
                        <button class="script-cl-reset-filters" type="button" title="Limpar filtros salvos">↺ Limpar filtros</button>
                    </div>
                    <div class="script-cl-list" style="flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;display:grid;gap:5px;padding:1px;max-height:${listMaxHeight}px;"></div>
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding-top:4px;border-top:1px solid #1a2d3a;">
                        <span class="script-cl-list-footer" style="font-size:10px;color:#718096;"></span>
                        <button class="script-cl-clear mk-bulk-btn" type="button" style="margin-left:auto;font-size:11px;padding:3px 10px;color:#feb2b2;border-color:#71313c;">🗑 Limpar histórico</button>
                    </div>
                </div>
                <div class="script-cl-resize" title="Arraste para redimensionar (duplo clique restaura o tamanho padrão)" style="position:absolute;right:0;bottom:0;width:18px;height:18px;cursor:nwse-resize;touch-action:none;border-bottom-right-radius:10px;background:linear-gradient(135deg,transparent 0 45%,rgba(200,170,110,.55) 45% 55%,transparent 55% 65%,rgba(200,170,110,.55) 65% 75%,transparent 75%);"></div>
            </div>`;
        document.body.appendChild(backdrop);

        const modal = backdrop.querySelector('.script-custom-capture-log');
        const titleBar = backdrop.querySelector('.script-capture-log-titlebar');
        const listEl = backdrop.querySelector('.script-cl-list');
        const listFooterEl = backdrop.querySelector('.script-cl-list-footer');
        const statusEl = backdrop.querySelector('.script-cl-status');
        const totalsEl = backdrop.querySelector('.script-capture-log-totals');
        const searchEl = backdrop.querySelector('.script-cl-search');
        const ivMinEl = backdrop.querySelector('.script-cl-iv-min');
        const ivMaxEl = backdrop.querySelector('.script-cl-iv-max');
        const sortEl = backdrop.querySelector('.script-cl-sort');

        // ===== Restaurar valores dos campos a partir dos filtros salvos =====
        searchEl.value = state.search;
        ivMinEl.value = state.ivMin;
        ivMaxEl.value = state.ivMax;
        sortEl.value = state.sort;
        backdrop.querySelectorAll('.script-cl-tab').forEach(t => {
            t.classList.toggle('on', t.dataset.tab === state.tab);
        });

        const close = () => {
            stopCaptureLogAutoRefresh();
            captureLogRefreshCallbacks.delete(onCaptureDetected);
            document.removeEventListener('pointermove', onPointerMove);
            document.removeEventListener('pointerup', onPointerUp);
            document.removeEventListener('visibilitychange', onVisibilityChange);
            document.removeEventListener('resize', onWindowResize);
            backdrop.remove();
        };
        backdrop.querySelector('.script-capture-log-close').addEventListener('click', close);

        // ===== Arrastar pelo título =====
        let isDragging = false;
        let startX = 0, startY = 0, initialLeft = 0, initialTop = 0;
        function onPointerDown(e) {
            if (e.target.closest('button, input, select')) return;
            const rect = modal.getBoundingClientRect();
            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            initialLeft = rect.left;
            initialTop = rect.top;
            modal.style.setProperty('left', `${rect.left}px`, 'important');
            modal.style.setProperty('top', `${rect.top}px`, 'important');
            modal.style.transform = 'none';
            titleBar.setPointerCapture?.(e.pointerId);
            e.preventDefault();
        }
        function onPointerMove(e) {
            if (!isDragging) return;
            const rect = modal.getBoundingClientRect();
            const next = clampModalPosition(
                initialLeft + e.clientX - startX,
                initialTop + e.clientY - startY,
                rect.width,
                rect.height
            );
            modal.style.setProperty('left', `${next.left}px`, 'important');
            modal.style.setProperty('top', `${next.top}px`, 'important');
        }
        function onPointerUp() {
            if (isDragging) {
                const rect = modal.getBoundingClientRect();
                try {
                    localStorage.setItem(STORAGE_POS, JSON.stringify({ left: rect.left, top: rect.top }));
                } catch {}
            }
            isDragging = false;
        }
        titleBar.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('pointermove', onPointerMove);
        document.addEventListener('pointerup', onPointerUp);

        // ===== Re-clamp ao redimensionar a janela =====
        function onWindowResize() {
            if (!document.body.contains(backdrop)) return;
            const rect = modal.getBoundingClientRect();
            // Se estava centralizado (sem left/top), mantém centralizado
            if (modal.style.transform && modal.style.transform.includes('translate')) {
                return;
            }
            const clamped = clampModalPosition(rect.left, rect.top, rect.width, rect.height);
            modal.style.setProperty('left', `${clamped.left}px`, 'important');
            modal.style.setProperty('top', `${clamped.top}px`, 'important');
        }
        window.addEventListener('resize', onWindowResize);

        // ===== Tamanho da janela e modo reduzido =====
        const defaultWidthCss = 'min(560px,94vw)';
        const defaultMaxHeightCss = '70vh';
        const compactBtn = backdrop.querySelector('.script-capture-log-compact');
        const resizeHandle = backdrop.querySelector('.script-cl-resize');
        let hasCustomSize = savedSize !== null;
        if (hasCustomSize) {
            modal.style.width = `${modalWidth}px`;
            modal.style.height = `${clampNumber(savedSize.height, MIN_WINDOW_HEIGHT, window.innerHeight - 8)}px`;
            modal.style.maxHeight = 'none';
        }
        function applyListHeight() {
            if (hasCustomSize) {
                listEl.style.maxHeight = 'none';
                return;
            }
            const rows = state.compact ? COMPACT_VISIBLE_ROWS : VISIBLE_ROWS;
            const rowHeight = state.compact ? COMPACT_ROW_HEIGHT : ROW_HEIGHT_ESTIMATE;
            listEl.style.maxHeight = `${rows * rowHeight + (rows - 1) * 5}px`;
        }
        function syncCompactButton() {
            compactBtn.textContent = state.compact ? '▦ Normal' : '▤ Reduzido';
            compactBtn.classList.toggle('on', state.compact);
        }
        syncCompactButton();
        applyListHeight();
        compactBtn.addEventListener('click', () => {
            state.compact = !state.compact;
            try { localStorage.setItem(STORAGE_COMPACT, String(state.compact)); } catch {}
            syncCompactButton();
            applyListHeight();
            render();
        });

        let resizeStart = null;
        resizeHandle.addEventListener('pointerdown', event => {
            const rect = modal.getBoundingClientRect();
            modal.style.setProperty('left', `${rect.left}px`, 'important');
            modal.style.setProperty('top', `${rect.top}px`, 'important');
            modal.style.transform = 'none';
            modal.style.maxHeight = 'none';
            resizeStart = { x: event.clientX, y: event.clientY, width: rect.width, height: rect.height, left: rect.left, top: rect.top };
            resizeHandle.setPointerCapture?.(event.pointerId);
            event.preventDefault();
        });
        resizeHandle.addEventListener('pointermove', event => {
            if (!resizeStart) return;
            const width = clampNumber(resizeStart.width + event.clientX - resizeStart.x, MIN_WINDOW_WIDTH, window.innerWidth - resizeStart.left - 4);
            const height = clampNumber(resizeStart.height + event.clientY - resizeStart.y, MIN_WINDOW_HEIGHT, window.innerHeight - resizeStart.top - 4);
            modal.style.width = `${width}px`;
            modal.style.height = `${height}px`;
            hasCustomSize = true;
            applyListHeight();
        });
        const endResize = () => {
            if (!resizeStart) return;
            resizeStart = null;
            const rect = modal.getBoundingClientRect();
            try {
                localStorage.setItem(STORAGE_SIZE, JSON.stringify({ width: Math.round(rect.width), height: Math.round(rect.height) }));
                localStorage.setItem(STORAGE_POS, JSON.stringify({ left: rect.left, top: rect.top }));
            } catch {}
        };
        resizeHandle.addEventListener('pointerup', endResize);
        resizeHandle.addEventListener('pointercancel', endResize);
        resizeHandle.addEventListener('dblclick', () => {
            hasCustomSize = false;
            modal.style.width = defaultWidthCss;
            modal.style.height = '';
            modal.style.maxHeight = defaultMaxHeightCss;
            try { localStorage.removeItem(STORAGE_SIZE); } catch {}
            applyListHeight();
        });

        const fmtDate = iso => {
            const d = new Date(iso);
            const pad = n => String(n).padStart(2, '0');
            return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
        };
        const fmtNum = n => Number(n || 0).toLocaleString('pt-BR');
        const applyLocalFilters = rows => rows.filter(r => {
            if (state.tab === 'shiny' && !r.shiny) return false;
            if (state.tab === 'normal' && r.shiny) return false;
            const q = state.search.trim().toLowerCase();
            if (q && !String(r.name || '').toLowerCase().includes(q)) return false;
            const iv = Number(r.ivTotal ?? 0);
            if (state.ivMin !== '' && iv < Number(state.ivMin)) return false;
            if (state.ivMax !== '' && iv > Number(state.ivMax)) return false;
            return true;
        });
        const compareByMode = (a, b) => {
            switch (state.sort) {
                case 'recent': return new Date(b.at) - new Date(a.at);
                case 'oldest': return new Date(a.at) - new Date(b.at);
                case 'quality-desc': return Number(b.quality || 0) - Number(a.quality || 0);
                case 'quality-asc': return Number(a.quality || 0) - Number(b.quality || 0);
                case 'iv-desc': return Number(b.ivTotal || 0) - Number(a.ivTotal || 0);
                case 'iv-asc': return Number(a.ivTotal || 0) - Number(b.ivTotal || 0);
                case 'name': return String(a.name || '').localeCompare(String(b.name || ''), 'pt-BR');
                default: return 0;
            }
        };
        const sortRows = rows => {
            const shinies = rows.filter(r => r.shiny).sort(compareByMode);
            const normals = rows.filter(r => !r.shiny).sort(compareByMode);
            return [...shinies, ...normals];
        };
        const buildRow = r => {
            const qualityInfo = getPokemonQualityInfo(Number(r.quality));
            const ivTotal = Number(r.ivTotal ?? 0);
            const qualityColor = qualityInfo?.color || '#a0aec0';
            const qualityLabel = qualityInfo ? `${qualityInfo.label} ×${Number(r.quality).toFixed(2)}` : `×${Number(r.quality).toFixed(2)}`;
            const shinyTag = r.shiny ? '<span style="color:#f6e05e;font-weight:800;">✨</span> ' : '';
            const firstCatchTag = r.firstCatch
                ? '<span title="Primeira captura desta espécie!" style="display:inline-block;margin-left:4px;padding:1px 5px;border-radius:4px;background:#6feb47;color:#fff;font-size:9px;font-weight:800;letter-spacing:.5px;vertical-align:middle;">🆕 1ª</span>'
                : '';
            const iconUrl = getPokemonIconUrl(r.speciesId) || '';
            const iconSize = state.compact ? 22 : 30;
            const iconHTML = iconUrl
                ? `<img src="${escapeHTML(iconUrl)}" alt="" style="width:${iconSize}px;height:${iconSize}px;object-fit:contain;image-rendering:pixelated;" onerror="this.style.display='none'">`
                : `<span style="display:inline-block;width:${iconSize}px;height:${iconSize}px;border-radius:50%;border:1px solid #1a1a1a;background:linear-gradient(to bottom,#e53e3e 0%,#e53e3e 46%,#1a1a1a 46%,#1a1a1a 54%,#f7fafc 54%,#f7fafc 100%);"></span>`;
            const row = document.createElement('div');
            if (state.compact) {
                row.style.cssText = `display:grid;grid-template-columns:22px minmax(0,1fr) auto auto auto;gap:6px;align-items:center;background:#14222d;border:1px solid #1f3545;border-radius:6px;padding:3px 6px;color:#e2e8f0;font-size:11px;min-height:${COMPACT_ROW_HEIGHT}px;box-sizing:border-box;`;
                row.innerHTML = `
                    <span style="display:inline-flex;align-items:center;justify-content:center;">${iconHTML}</span>
                    <b style="min-width:0;color:#fff;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${shinyTag}${escapeHTML(r.name || '—')}${firstCatchTag}</b>
                    <b style="color:${qualityColor};font-weight:800;font-size:10px;white-space:nowrap;">${escapeHTML(qualityLabel)}</b>
                    <span style="color:#cbd5e0;font-size:10px;white-space:nowrap;">IV <b>${ivTotal}</b></span>
                    <span style="color:#cbd5e0;font-size:10px;white-space:nowrap;">Nv <b>${Number(r.level ?? 0)}</b></span>
                `;
                return row;
            }
            row.className = 'script-cl-row-full';
            row.style.cssText = 'background:#14222d;border:1px solid #1f3545;border-radius:7px;padding:6px 8px;color:#e2e8f0;font-size:12px;min-height:${ROW_HEIGHT_ESTIMATE - 10}px;box-sizing:border-box;';
            row.innerHTML = `
                <span class="script-cl-row-icon" style="width:30px;height:30px;display:inline-flex;align-items:center;justify-content:center;">${iconHTML}</span>
                <span style="min-width:0;">
                    <b style="display:block;color:#fff;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${shinyTag}${escapeHTML(r.name || '—')}${firstCatchTag}</b>
                    <small style="color:#a0aec0;font-size:10px;">${escapeHTML(fmtDate(r.at))} · ${escapeHTML(r.ballName || '—')}</small>
                </span>
                <span class="script-cl-row-stats">
                    <span><b style="color:${qualityColor};font-weight:800;font-size:11px;">${escapeHTML(qualityLabel)}</b></span>
                    <span style="color:#cbd5e0;font-size:11px;">IV <b>${ivTotal}</b>/192</span>
                    <span style="color:#cbd5e0;font-size:11px;">Nv <b>${Number(r.level ?? 0)}</b></span>
                </span>
            `;
            return row;
        };
        const render = () => {
            const filtered = sortRows(applyLocalFilters(state.allRows));
            totalsEl.textContent = `${fmtNum(filtered.length)} de ${fmtNum(state.allRows.length)}`;
            statusEl.textContent = state.allRows.length === 0 ? 'Nenhuma captura registrada.' : `${fmtNum(filtered.length)} exibida(s).`;
            listEl.innerHTML = '';
            if (filtered.length === 0) {
                listEl.innerHTML = '<div style="color:#718096;text-align:center;padding:18px;">Nenhuma captura corresponde aos filtros.</div>';
                listFooterEl.textContent = '';
            } else {
                filtered.forEach(r => listEl.appendChild(buildRow(r)));
                // Indicador de scroll
                if (filtered.length > VISIBLE_ROWS) {
                    listFooterEl.textContent = `Mostrando ${VISIBLE_ROWS} de ${filtered.length} · role para ver mais ↓`;
                } else {
                    listFooterEl.textContent = `${filtered.length} linha(s) exibida(s).`;
                }
            }
        };
        const load = async ({ silent = false } = {}) => {
            if (state.loading) return;
            state.loading = true;
            if (!silent) {
                statusEl.style.color = '#a0aec0';
                statusEl.textContent = 'Carregando…';
            }
            try {
                const payload = await gameApiRequest('/api/game/capture-log?filter=all');
                state.allRows = Array.isArray(payload?.rows) ? payload.rows : [];
                render();
            } catch (error) {
                if (!silent) {
                    statusEl.textContent = `Não foi possível carregar o log: ${error.message}`;
                    statusEl.style.color = '#feb2b2';
                }
            } finally { state.loading = false; }
        };
        backdrop.querySelector('.script-capture-log-refresh').addEventListener('click', () => load());
        backdrop.querySelectorAll('.script-cl-tab').forEach(tab => {
            tab.addEventListener('click', () => {
                state.tab = tab.dataset.tab;
                backdrop.querySelectorAll('.script-cl-tab').forEach(t => t.classList.toggle('on', t === tab));
                saveFilters(state);
                render();
            });
        });
        const bindInput = (el, key) => el.addEventListener('input', () => {
            state[key] = el.value;
            saveFilters(state);
            render();
        });
        bindInput(searchEl, 'search');
        bindInput(ivMinEl, 'ivMin');
        bindInput(ivMaxEl, 'ivMax');
        sortEl.addEventListener('change', () => {
            state.sort = sortEl.value;
            saveFilters(state);
            render();
        });

        // ===== Limpar filtros =====
        backdrop.querySelector('.script-cl-reset-filters').addEventListener('click', () => {
            state.tab = DEFAULT_FILTERS.tab;
            state.search = DEFAULT_FILTERS.search;
            state.ivMin = DEFAULT_FILTERS.ivMin;
            state.ivMax = DEFAULT_FILTERS.ivMax;
            state.sort = DEFAULT_FILTERS.sort;
            searchEl.value = '';
            ivMinEl.value = '';
            ivMaxEl.value = '';
            sortEl.value = DEFAULT_FILTERS.sort;
            backdrop.querySelectorAll('.script-cl-tab').forEach(t => {
                t.classList.toggle('on', t.dataset.tab === DEFAULT_FILTERS.tab);
            });
            saveFilters(state);
            render();
        });

        // ===== Refresh em tempo real quando uma captura acontece =====
        const onCaptureDetected = () => {
            if (!document.body.contains(backdrop)) return;
            clearTimeout(onCaptureDetected._timer);
            onCaptureDetected._timer = setTimeout(() => {
                if (!state.loading) load({ silent: true });
            }, 400);
        };
        captureLogRefreshCallbacks.add(onCaptureDetected);

        // ===== Auto-refresh a cada 40s (só com a aba visível) =====
        function startAutoRefresh() {
            stopCaptureLogAutoRefresh();
            activeCaptureLogRefreshTimer = setInterval(() => {
                if (document.hidden) return;
                if (!document.body.contains(backdrop)) {
                    stopCaptureLogAutoRefresh();
                    return;
                }
                load({ silent: true });
            }, AUTO_REFRESH_MS);
        }
        function onVisibilityChange() {
            if (document.hidden) {
                stopCaptureLogAutoRefresh();
            } else if (document.body.contains(backdrop)) {
                startAutoRefresh();
                load({ silent: true });
            }
        }
        document.addEventListener('visibilitychange', onVisibilityChange);
        startAutoRefresh();

        // ===== Limpar histórico =====
        backdrop.querySelector('.script-cl-clear').addEventListener('click', async () => {
            const confirmed = await new Promise(resolve => {
                const confirmBackdrop = document.createElement('div');
                confirmBackdrop.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.62);z-index:10200;display:flex;align-items:center;justify-content:center;';
                confirmBackdrop.innerHTML = `
                    <div style="width:min(360px,92vw);background:linear-gradient(rgba(16,24,35,.99),rgba(9,14,21,.99));color:rgb(233,226,208);border:2px solid rgb(120,90,40);border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.7);font-family:Barlow,sans-serif;overflow:hidden;">
                        <div style="min-height:44px;padding:11px 14px 7px;border-bottom:1px solid rgba(200,170,110,.16);font-weight:700;font-size:15px;display:flex;align-items:center;gap:8px;">⚠️ Limpar histórico</div>
                        <div style="padding:14px;">
                            <p style="margin:0 0 14px;color:#cbd5e0;font-size:13px;line-height:1.4;">Apagar <b>todo</b> o histórico de capturas? Esta ação é permanente e não pode ser desfeita.</p>
                            <div style="display:flex;gap:8px;">
                                <button class="cfg-clear-yes" type="button" style="flex:1;padding:8px;border:1px solid #9b2c2c;border-radius:6px;background:#742a2a;color:#fff;font-weight:700;font-size:13px;cursor:pointer;">Apagar tudo</button>
                                <button class="cfg-clear-no" type="button" style="flex:1;padding:8px;border:1px solid #273f52;border-radius:6px;background:#2b4c66;color:#e2e8f0;font-weight:700;font-size:13px;cursor:pointer;">Cancelar</button>
                            </div>
                        </div>
                    </div>`;
                document.body.appendChild(confirmBackdrop);
                const finish = value => { confirmBackdrop.remove(); resolve(value); };
                confirmBackdrop.querySelector('.cfg-clear-yes').addEventListener('click', () => finish(true));
                confirmBackdrop.querySelector('.cfg-clear-no').addEventListener('click', () => finish(false));
            });
            if (!confirmed) return;

            const clearButton = backdrop.querySelector('.script-cl-clear');
            clearButton.disabled = true;
            clearButton.textContent = 'Apagando…';
            try {
                await gameApiRequest('/api/game/capture-log/clear', { method: 'POST' });
                state.allRows = [];
                statusEl.style.color = '#48bb78';
                statusEl.textContent = 'Histórico apagado.';
                render();
                clearButton.textContent = '🗑 Limpar histórico';
            } catch (error) {
                statusEl.style.color = '#feb2b2';
                statusEl.textContent = `Não foi possível limpar: ${error.message}`;
                clearButton.textContent = '🗑 Limpar histórico';
            } finally {
                clearButton.disabled = false;
            }
        });

        load();
    }

    function injectCaptureLogButton() {
        const sidebar = document.getElementById('script-sidebar');
        if (!sidebar || sidebar.querySelector('#dock-btn-capturelog')) return;
        const btn = document.createElement('button');
        btn.id = 'dock-btn-capturelog';
        btn.className = 'dock-btn';
        btn.type = 'button';
        btn.title = 'Log de Capturas';
        btn.setAttribute('aria-label', 'Abrir Log de Capturas');
        btn.textContent = '📜';
        btn.style.cssText = 'background:transparent;border:0;display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:8px;cursor:pointer;color:#f6c453;font-size:16px;';
        btn.addEventListener('click', showCustomCaptureLog);
        sidebar.appendChild(btn);
    }

    setInterval(injectCaptureLogButton, 2000);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', injectCaptureLogButton, { once: true });
    else injectCaptureLogButton();
})();
