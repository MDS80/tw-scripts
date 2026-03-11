// ==UserScript==
// @name         TW Map Notes Cleaner UI
// @namespace    tw-map-notes-cleaner-ui
// @version      5.0
// @description  Filtros visuais no mapa por notas, com cache persistente, scan manual, torres, cópia de coordenadas e painel dark.
// @match        *://*.tribalwars.com.pt/*
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    const CFG = {
        cacheKey: 'tw_map_notes_cleaner_cache',
        uiKey: 'tw_map_notes_cleaner_ui',
        ttl: 1000 * 60 * 60 * 24 * 30,
        styleId: 'twmc-style',
        toolbarId: 'twmc-toolbar',
        overlayId: 'twmc-overlay',
        statusId: 'twmc-status',
        popupBadgeId: 'twmc-popup-badge',
        popupTowerId: 'twmc-popup-tower',
        scanDoneModalId: 'twmc-scan-done-modal',
        coordBoxId: 'twmc-coord-box',
        towerIcon: 'https://dspt.innogamescdn.com/asset/71e34d99/graphic/buildings/watchtower.png'
    };

    const TYPE_KEYS = ['off', 'prov-off', 'prov-def', 'def', 'noinfo'];

    const MAP_LABELS = {
        off: 'OFF',
        'prov-off': 'P-O',
        'prov-def': 'P-D',
        def: 'DEF',
        noinfo: 'S/I'
    };

    const BTN_LABELS = {
        off: 'OFF',
        'prov-off': 'P-O',
        'prov-def': 'P-D',
        def: 'DEF',
        noinfo: 'S/INFO',
        tower: 'TORRE',
        notower: 'S/TORRE'
    };

    let selectedTypes = new Set();
    let towerMode = new Set();
    let scanInProgress = false;
    let lastHoveredVillageId = null;

    let coordMode = false;
    let coordSet = new Set();
    let originalHandleClick = null;
    let mapHooked = false;

    const $mapVillages = () => $("#map_container div:not('.map_border') img[id^='map_village']");
    const norm = t => (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

    function getCache() {
        try { return JSON.parse(localStorage.getItem(CFG.cacheKey) || '{}'); }
        catch { return {}; }
    }

    function setCache(cache) {
        localStorage.setItem(CFG.cacheKey, JSON.stringify(cache));
    }

    function getUiState() {
        try { return JSON.parse(localStorage.getItem(CFG.uiKey) || '{}'); }
        catch { return {}; }
    }

    function setUiState(state) {
        localStorage.setItem(CFG.uiKey, JSON.stringify(state));
    }

    function setStatus(text, subtext = 'Clique em "Scan mapa" para analisar ou atualizar as aldeias visíveis.') {
        const el = document.getElementById(CFG.statusId);
        if (!el) return;
        el.innerHTML = `<div>${text}</div><div class="twmc-status-sub">${subtext}</div>`;
    }

    function villageIdFromImg(img) {
        return (img.id || '').replace('map_village_', '');
    }

    function visibleVillageIds() {
        const ids = [];
        $("#map_container img[id^='map_village']").each(function () {
            ids.push(this.id.replace('map_village_', ''));
        });
        return [...new Set(ids)];
    }

    function classify(notes) {
        const t = norm(notes);
        if (t.includes('provavelmente ofensiva')) return 'prov-off';
        if (t.includes('provavelmente defensiva')) return 'prov-def';
        if (t.includes('ofensiva')) return 'off';
        if (t.includes('defensiva')) return 'def';
        return 'noinfo';
    }

    function towerInfo(notes) {
        const raw = notes || '';
        const lower = norm(raw);
        const matches = [...raw.matchAll(/(?:torre|watchtower)\s*[:\-]?\s*([0-9]{1,2})/gi)];

        if (matches.length) {
            const level = Math.max(...matches.map(m => parseInt(m[1], 10)).filter(n => !Number.isNaN(n)));
            return { hasTower: true, towerLevel: level || 1 };
        }

        if (lower.includes('torre') || lower.includes('watchtower')) {
            return { hasTower: true, towerLevel: 1 };
        }

        return { hasTower: false, towerLevel: null };
    }

    function notesFromHtml(doc) {
        const box = doc.querySelector('.village-notes-container');
        if (box) return box.innerText || '';

        const bodyText = doc.body?.innerText || '';
        const idx = bodyText.indexOf('Notas:');
        return idx >= 0 ? bodyText.slice(idx, idx + 2500) : '';
    }

    async function fetchVillageInfo(villageId) {
        const url = `${location.origin}/game.php?village=${game_data.village.id}&screen=info_village&id=${villageId}`;
        const res = await fetch(url, { credentials: 'same-origin' });

        if (!res.ok) {
            return {
                type: 'noinfo',
                hasTower: false,
                towerLevel: null,
                updatedAt: Date.now()
            };
        }

        const html = await res.text();
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const notes = notesFromHtml(doc);
        const type = classify(notes);
        const tower = towerInfo(notes);

        return {
            type,
            hasTower: tower.hasTower,
            towerLevel: tower.towerLevel,
            updatedAt: Date.now()
        };
    }

    async function scanVisibleMap(force = false) {
        if (scanInProgress) return;

        const ids = visibleVillageIds();
        if (!ids.length) {
            setStatus('Sem aldeias visíveis no mapa.');
            return;
        }

        const cache = getCache();
        const now = Date.now();

        const pending = ids.filter(id => {
            if (force) return true;
            const item = cache[id];
            return !item || !item.updatedAt || (now - item.updatedAt > CFG.ttl);
        });

        if (!pending.length) {
            updateCounters();
            setStatus('Zona já analisada.', 'A informação desta zona já está guardada em cache.');
            showScanDoneModal();
            return;
        }

        scanInProgress = true;
        setStatus('A analisar as aldeias visíveis no mapa...', 'A informação será guardada em cache para os próximos refresh.');

        let done = 0;
        for (const id of pending) {
            try {
                cache[id] = await fetchVillageInfo(id);
            } catch {
                cache[id] = {
                    type: 'noinfo',
                    hasTower: false,
                    towerLevel: null,
                    updatedAt: Date.now()
                };
            }
            done++;
            setStatus(`A analisar aldeias visíveis... ${done}/${pending.length}`, 'A informação será guardada em cache.');
        }

        setCache(cache);
        updateCounters();
        scanInProgress = false;
        setStatus('Análise concluída. Aldeias guardadas em cache.', 'Pode agora utilizar os filtros sem voltar a scanear esta zona.');
        showScanDoneModal();
    }

    function injectStyles() {
        if (document.getElementById(CFG.styleId)) return;

        const style = document.createElement('style');
        style.id = CFG.styleId;
        style.textContent = `
#${CFG.toolbarId}{
    position:fixed;
    top:88px;
    right:12px;
    z-index:999999;
    width:360px;
    background:#241c16;
    border:2px solid #8f6a3a;
    box-shadow:0 8px 22px rgba(0,0,0,.35);
    color:#f2e6d0;
    font-size:12px;
    overflow:hidden;
    border-radius:8px;
}
.twmc-head{
    background:linear-gradient(#3a2d22,#2d2219);
    border-bottom:1px solid #6f5330;
    padding:7px 8px;
    font-weight:700;
    display:flex;
    justify-content:space-between;
    align-items:center;
    cursor:move;
    user-select:none;
    gap:8px;
}
.twmc-head-left,.twmc-head-right{display:flex;align-items:center;gap:6px;}
.twmc-head-left{min-width:0;flex:1;}
.twmc-title{
    font-size:11px;
    font-weight:800;
    letter-spacing:.1px;
    line-height:1.05;
    white-space:nowrap;
    color:#f1e5cf;
}
.twmc-head-scan{
    background:linear-gradient(#ffe58a,#d9a829);
    border:1px solid #9d7a18;
    box-shadow:0 1px 0 rgba(255,255,255,.22) inset;
    color:#4a2e00;
    padding:4px 10px;
    border-radius:4px;
    font-size:11px;
    font-weight:900;
    cursor:pointer;
    white-space:nowrap;
}
.twmc-head-scan:hover{filter:brightness(1.03)}
.twmc-mini-btn{
    border:1px solid #6f5330;
    background:#3a2d22;
    color:#f1e5cf;
    min-width:24px;
    height:22px;
    display:flex;
    align-items:center;
    justify-content:center;
    font-size:12px;
    font-weight:800;
    cursor:pointer;
    padding:0;
    border-radius:4px;
}
.twmc-body{
    padding:8px;
    display:flex;
    flex-direction:column;
    gap:8px;
    background:#241c16;
}
.twmc-body.is-minimized{display:none}
.twmc-section{display:flex;flex-direction:column;gap:4px;}
.twmc-label{
    font-size:11px;
    font-weight:700;
    opacity:.92;
    margin-left:1px;
    color:#d8c8aa;
}
.twmc-row{display:flex;flex-wrap:wrap;gap:5px;}
.twmc-row.types-line{flex-wrap:nowrap}
#${CFG.toolbarId} button[data-filter],
#${CFG.toolbarId} .twmc-action-btn{
    border:1px solid #7b603a;
    color:#f7f0e4;
    padding:4px 8px;
    cursor:pointer;
    font-size:11px;
    font-weight:700;
    min-height:26px;
    border-radius:5px;
    transition:filter .12s ease, transform .04s ease, box-shadow .12s ease;
}
#${CFG.toolbarId} button[data-filter]:hover,
#${CFG.toolbarId} .twmc-action-btn:hover{filter:brightness(1.04)}
#${CFG.toolbarId} button[data-filter]:active,
#${CFG.toolbarId} .twmc-action-btn:active{transform:translateY(1px)}
#${CFG.toolbarId} button.tw-active{box-shadow:inset 0 0 0 2px #f5deb0}

.tw-btn-off{background:#cf3535!important;color:#fff!important;}
.tw-btn-prov-off{background:#b96a6a!important;color:#fff!important;}
.tw-btn-def{background:#7a34a8!important;color:#fff!important;}
.tw-btn-prov-def{background:#8d68a8!important;color:#fff!important;}
.tw-btn-noinfo{background:#5e5b58!important;color:#fff!important;}
.tw-btn-tower,.tw-btn-notower{background:#7b6345!important;color:#fff!important;}
.twmc-clear-btn{background:#564636!important;color:#fff!important;}
.twmc-copy-btn{background:#48603e!important;color:#fff!important;}

#${CFG.statusId}{
    font-size:11px;
    color:#f2e6d0;
    background:#31261d;
    border:1px solid #5e4830;
    padding:7px 8px;
    line-height:1.25;
    border-radius:5px;
}
.twmc-status-sub{
    margin-top:3px;
    font-size:10px;
    font-style:italic;
    opacity:.82;
    color:#cdbb9e;
}

#map_container{position:relative!important}
#${CFG.overlayId}{
    position:absolute;
    inset:0;
    pointer-events:none;
    z-index:99999;
}
body.twmc-copy-mode #map_container{cursor:crosshair!important;}

.twmc-badge{
    position:absolute;
    transform:translate(-50%,-50%);
    pointer-events:none;
    z-index:100000;
    padding:1px 5px;
    border-radius:8px;
    font-size:10px;
    font-weight:800;
    line-height:1;
    border:1px solid rgba(0,0,0,.22);
    box-shadow:0 1px 3px rgba(0,0,0,.16);
    white-space:nowrap;
    color:#111;
}
.twmc-off{
    background:#c92e2e;
    color:#fff;
    box-shadow:0 1px 4px rgba(201,46,46,.45);
    border-color:rgba(110,20,20,.48);
    font-size:11px;
    padding:2px 6px;
    font-weight:900;
}
.twmc-prov-off{background:#efadad;color:#4a1919;font-weight:800;}
.twmc-def{
    background:#6f2f9f;
    color:#fff;
    border-color:rgba(75,25,105,.45);
    font-size:11px;
    padding:2px 6px;
    font-weight:900;
}
.twmc-prov-def{background:#d4b2ea;color:#402357;font-weight:800;}
.twmc-noinfo{
    background:#d9d9d9;
    opacity:.88;
    font-size:8px;
    padding:0 3px;
    line-height:1.0;
}

.twmc-tower{
    position:absolute;
    transform:translate(-50%,-50%);
    pointer-events:none;
    z-index:100001;
    display:inline-flex;
    align-items:center;
    gap:3px;
    padding:2px 4px;
    border-radius:9px;
    font-size:10px;
    font-weight:800;
    line-height:1;
    color:#111;
    background:#d9ccb3;
    border:1px solid rgba(90,70,35,.35);
    box-shadow:0 1px 4px rgba(0,0,0,.22);
    white-space:nowrap;
    opacity:.98;
}
.twmc-tower img{width:11px;height:11px;object-fit:contain;display:block;}

.tw-dim-village{opacity:.12!important;filter:grayscale(55%)!important;}

#${CFG.popupBadgeId}, #${CFG.popupTowerId}{
    position:absolute;
    z-index:99999;
    display:inline-flex;
    align-items:center;
    gap:4px;
    padding:4px 8px;
    border-radius:12px;
    font-weight:700;
    font-size:13px;
    line-height:1;
    border:2px solid rgba(0,0,0,.35);
    box-shadow:0 2px 6px rgba(0,0,0,.25);
    color:#111;
    white-space:nowrap;
    pointer-events:none;
}
#${CFG.popupBadgeId}{left:6px;top:6px}
#${CFG.popupTowerId}{right:6px;top:6px;background:#d9ccb3}
#${CFG.popupTowerId} img{width:14px;height:14px;object-fit:contain;display:block;}

#${CFG.scanDoneModalId}{
    position:fixed;
    inset:0;
    background:rgba(0,0,0,.45);
    z-index:1000001;
    display:none;
    align-items:center;
    justify-content:center;
}
#${CFG.scanDoneModalId}.show{display:flex}
.twmc-modal-box{
    width:290px;
    background:#241c16;
    border:2px solid #8f6a3a;
    border-radius:8px;
    box-shadow:0 12px 30px rgba(0,0,0,.38);
    overflow:hidden;
    color:#f2e6d0;
}
.twmc-modal-head{
    background:linear-gradient(#3a2d22,#2d2219);
    border-bottom:1px solid #6f5330;
    padding:8px 10px;
    font-weight:800;
}
.twmc-modal-body{padding:14px 12px;font-size:13px;}
.twmc-modal-actions{padding:0 12px 12px;display:flex;justify-content:flex-end;}
.twmc-modal-actions button{
    border:1px solid #7b603a;
    background:#3a2d22;
    color:#f2e6d0;
    padding:5px 12px;
    cursor:pointer;
    font-size:12px;
    font-weight:700;
    border-radius:4px;
}

#${CFG.coordBoxId}{
    position:fixed;
    bottom:14px;
    left:14px;
    width:255px;
    z-index:1000000;
    background:#241c16;
    border:2px solid #8f6a3a;
    border-radius:8px;
    box-shadow:0 8px 20px rgba(0,0,0,.30);
    display:none;
    overflow:hidden;
    color:#f2e6d0;
}
#${CFG.coordBoxId}.show{display:block}
.twmc-coord-head{
    background:linear-gradient(#3a2d22,#2d2219);
    border-bottom:1px solid #6f5330;
    padding:6px 8px;
    font-weight:700;
    display:flex;
    justify-content:space-between;
    align-items:center;
    gap:6px;
    cursor:move;
    user-select:none;
}
.twmc-coord-head span{font-size:12px}
.twmc-coord-head button{
    border:1px solid #6f5330;
    background:#3a2d22;
    color:#f2e6d0;
    min-width:22px;
    height:22px;
    border-radius:4px;
    cursor:pointer;
    font-weight:700;
}
.twmc-coord-body{padding:8px}
.twmc-coord-info{font-size:11px;margin-bottom:6px;color:#d8c8aa;}
.twmc-coord-text{
    width:100%;
    height:120px;
    resize:vertical;
    border:1px solid #705734;
    background:#18120d;
    color:#f2e6d0;
    padding:6px;
    box-sizing:border-box;
    font-size:12px;
    font-family:monospace;
}
.twmc-coord-actions{display:flex;gap:6px;margin-top:8px;}
.twmc-coord-actions button{
    border:1px solid #7b603a;
    background:#3a2d22;
    color:#f2e6d0;
    padding:5px 8px;
    cursor:pointer;
    font-size:11px;
    font-weight:700;
    border-radius:4px;
}
        `;
        document.head.appendChild(style);
    }

    function ensureScanDoneModal() {
        if (document.getElementById(CFG.scanDoneModalId)) return;

        const modal = document.createElement('div');
        modal.id = CFG.scanDoneModalId;
        modal.innerHTML = `
            <div class="twmc-modal-box">
                <div class="twmc-modal-head">Análise concluída</div>
                <div class="twmc-modal-body">Aldeias scaneadas.</div>
                <div class="twmc-modal-actions">
                    <button type="button" class="twmc-modal-ok">OK</button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);

        modal.querySelector('.twmc-modal-ok').onclick = () => {
            modal.classList.remove('show');
        };
    }

    function showScanDoneModal() {
        ensureScanDoneModal();
        document.getElementById(CFG.scanDoneModalId)?.classList.add('show');
    }

    function makeCoordBoxDraggable() {
        const box = document.getElementById(CFG.coordBoxId);
        const head = box?.querySelector('.twmc-coord-head');
        if (!box || !head) return;

        let dragging = false;
        let offsetX = 0;
        let offsetY = 0;

        head.addEventListener('mousedown', (e) => {
            if (e.target.closest('button')) return;

            dragging = true;
            const rect = box.getBoundingClientRect();
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;

            box.style.left = `${rect.left}px`;
            box.style.top = `${rect.top}px`;
            box.style.right = 'auto';
            box.style.bottom = 'auto';
            e.preventDefault();
        });

        document.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            box.style.left = `${e.clientX - offsetX}px`;
            box.style.top = `${e.clientY - offsetY}px`;
        });

        document.addEventListener('mouseup', () => {
            dragging = false;
        });
    }

    function ensureCoordBox() {
        if (document.getElementById(CFG.coordBoxId)) return;

        const box = document.createElement('div');
        box.id = CFG.coordBoxId;
        box.innerHTML = `
            <div class="twmc-coord-head">
                <span>Coordenadas</span>
                <button type="button" class="twmc-coord-close" title="Fechar">×</button>
            </div>
            <div class="twmc-coord-body">
                <div class="twmc-coord-info">Clique nas aldeias do mapa para adicionar coordenadas.</div>
                <textarea class="twmc-coord-text" readonly></textarea>
                <div class="twmc-coord-actions">
                    <button type="button" class="twmc-coord-copy">Copiar</button>
                    <button type="button" class="twmc-coord-clear">Limpar</button>
                    <button type="button" class="twmc-coord-hide">Fechar</button>
                </div>
            </div>
        `;
        document.body.appendChild(box);

        box.querySelector('.twmc-coord-copy').onclick = async () => {
            const text = box.querySelector('.twmc-coord-text').value;
            if (!text) return;
            try {
                await navigator.clipboard.writeText(text);
                setStatus('Coordenadas copiadas.', 'Pode continuar a selecionar aldeias ou fechar a caixa.');
            } catch {
                setStatus('Não foi possível copiar automaticamente.', 'Selecione e copie manualmente a partir da caixa.');
            }
        };

        box.querySelector('.twmc-coord-clear').onclick = () => {
            coordSet = new Set();
            refreshCoordBox();
        };

        const closeFn = () => {
            box.classList.remove('show');
            coordMode = false;
            document.body.classList.remove('twmc-copy-mode');
            unhookMapClickForCoords();
            syncToolbar();
            setStatus('Modo de cópia de coordenadas desativado.', 'Clique em "Scan mapa" para analisar ou atualizar as aldeias visíveis.');
        };

        box.querySelector('.twmc-coord-close').onclick = closeFn;
        box.querySelector('.twmc-coord-hide').onclick = closeFn;

        makeCoordBoxDraggable();
    }

    function refreshCoordBox() {
        ensureCoordBox();
        const box = document.getElementById(CFG.coordBoxId);
        const textarea = box.querySelector('.twmc-coord-text');
        textarea.value = [...coordSet].join('\n');
    }

    function openCoordBox() {
        ensureCoordBox();
        const box = document.getElementById(CFG.coordBoxId);
        box.classList.add('show');
        refreshCoordBox();
    }

    function hookMapClickForCoords() {
        if (!window.TWMap || !TWMap.map || typeof TWMap.map._handleClick !== 'function') return;
        if (mapHooked) return;

        originalHandleClick = TWMap.map._handleClick;

        TWMap.map._handleClick = function (e) {
            if (!coordMode) {
                return originalHandleClick.call(this, e);
            }

            const pos = this.coordByEvent(e);
            if (!pos || !Array.isArray(pos) || pos.length < 2) return false;

            const coord = `${String(pos[0]).padStart(3, '0')}|${String(pos[1]).padStart(3, '0')}`;
            coordSet.add(coord);
            openCoordBox();
            refreshCoordBox();
            setStatus(`Coordenada ${coord} adicionada.`, 'Pode continuar a clicar noutras aldeias.');
            return false;
        };

        mapHooked = true;
    }

    function unhookMapClickForCoords() {
        if (!mapHooked) return;
        if (window.TWMap && TWMap.map && originalHandleClick) {
            TWMap.map._handleClick = originalHandleClick;
        }
        mapHooked = false;
    }

    function toggleCoordMode() {
        coordMode = !coordMode;
        document.body.classList.toggle('twmc-copy-mode', coordMode);

        if (coordMode) {
            openCoordBox();
            hookMapClickForCoords();
            setStatus('Modo de cópia de coordenadas ativo.', 'Clique nas aldeias do mapa para adicionar coordenadas à caixa.');
        } else {
            unhookMapClickForCoords();
            setStatus('Modo de cópia de coordenadas desativado.', 'Clique em "Scan mapa" para analisar ou atualizar as aldeias visíveis.');
        }

        syncToolbar();
    }

    function estimateBadgeSize(text, kind) {
        const len = (text || '').length;
        if (kind === 'tower') return { w: 30, h: 18 };
        if (text === 'S/I') return { w: 22, h: 14 };
        return {
            w: Math.max(28, 12 + len * 7),
            h: text === 'OFF' || text === 'DEF' ? 18 : 16
        };
    }

    function rectOverlaps(a, b, gap = 2) {
        return !(
            a.right + gap < b.left ||
            a.left > b.right + gap ||
            a.bottom + gap < b.top ||
            a.top > b.bottom + gap
        );
    }

    function getCandidateOffsets(kind) {
        if (kind === 'tower') {
            return [
                [14, 9], [18, 12], [18, -8], [-14, 10], [-16, -8], [0, 16], [0, -16]
            ];
        }
        return [
            [0, -12], [0, -20], [10, -12], [-10, -12], [12, -20], [-12, -20], [0, 10], [14, 10], [-14, 10]
        ];
    }

    function findFreeOverlayPosition(baseX, baseY, size, occupied, kind, mapWidth, mapHeight) {
        const candidates = getCandidateOffsets(kind);

        for (const [dx, dy] of candidates) {
            const x = baseX + dx;
            const y = baseY + dy;

            const rect = {
                left: x - size.w / 2,
                right: x + size.w / 2,
                top: y - size.h / 2,
                bottom: y + size.h / 2
            };

            if (rect.left < 0 || rect.top < 0 || rect.right > mapWidth || rect.bottom > mapHeight) continue;

            const collision = occupied.some(r => rectOverlaps(rect, r, 2));
            if (!collision) {
                occupied.push(rect);
                return { x, y };
            }
        }

        const fallback = {
            x: baseX + (kind === 'tower' ? 14 : 0),
            y: baseY + (kind === 'tower' ? 9 : -12)
        };

        occupied.push({
            left: fallback.x - size.w / 2,
            right: fallback.x + size.w / 2,
            top: fallback.y - size.h / 2,
            bottom: fallback.y + size.h / 2
        });

        return fallback;
    }

    function hasActiveFilters() {
        return selectedTypes.size > 0 || towerMode.size > 0;
    }

    function matchesVillage(info) {
        const typeMatch = selectedTypes.size > 0 && selectedTypes.has(info.type);
        const towerMatch = (towerMode.has('tower') && info.hasTower) || (towerMode.has('notower') && !info.hasTower);

        if (selectedTypes.size > 0 && towerMode.size > 0) {
            return typeMatch && towerMatch;
        }
        if (selectedTypes.size > 0) return typeMatch;
        if (towerMode.size > 0) return towerMatch;
        return false;
    }

    function badgeClass(type) {
        return ({
            off: 'twmc-off',
            'prov-off': 'twmc-prov-off',
            'prov-def': 'twmc-prov-def',
            def: 'twmc-def',
            noinfo: 'twmc-noinfo'
        })[type] || '';
    }

    function clearDim() {
        $mapVillages().removeClass('tw-dim-village');
        $("#map_container div:not('.map_border') img[id^='map_cmdicons_']").removeClass('tw-dim-village');
    }

    function cmdIcons(id) {
        return $(`#map_container div:not('.map_border') img[id^='map_cmdicons_${id}']`);
    }

    function syncToolbar() {
        const wrap = document.getElementById(CFG.toolbarId);
        if (!wrap) return;

        wrap.querySelectorAll('button[data-filter]').forEach(btn => {
            btn.classList.remove('tw-active');
            const value = btn.dataset.filter;
            if (TYPE_KEYS.includes(value) && selectedTypes.has(value)) btn.classList.add('tw-active');
            if (value === 'tower' && towerMode.has('tower')) btn.classList.add('tw-active');
            if (value === 'notower' && towerMode.has('notower')) btn.classList.add('tw-active');
        });

        const copyBtn = wrap.querySelector('.twmc-copy-toggle');
        if (copyBtn) copyBtn.classList.toggle('tw-active', coordMode);

        updateCounters();
    }

    function applySavedUiState() {
        const wrap = document.getElementById(CFG.toolbarId);
        const body = wrap?.querySelector('.twmc-body');
        const minimizeBtn = wrap?.querySelector('.twmc-minimize');
        if (!wrap || !body || !minimizeBtn) return;

        const ui = getUiState();

        wrap.style.left = '';
        wrap.style.top = '';
        wrap.style.right = '';
        wrap.style.bottom = '';

        if (ui.dockedBottomRight) {
            wrap.style.right = '12px';
            wrap.style.bottom = '12px';
            wrap.style.left = 'auto';
            wrap.style.top = 'auto';
        } else {
            if (typeof ui.left === 'number') {
                wrap.style.left = `${ui.left}px`;
                wrap.style.right = 'auto';
            } else {
                wrap.style.right = '12px';
            }

            if (typeof ui.top === 'number') {
                wrap.style.top = `${ui.top}px`;
                wrap.style.bottom = 'auto';
            } else {
                wrap.style.top = '88px';
            }
        }

        if (ui.minimized) {
            body.classList.add('is-minimized');
            minimizeBtn.textContent = '+';
        } else {
            body.classList.remove('is-minimized');
            minimizeBtn.textContent = '--';
        }
    }

    function saveCurrentUiState() {
        const wrap = document.getElementById(CFG.toolbarId);
        const body = wrap?.querySelector('.twmc-body');
        if (!wrap || !body) return;

        const dockedBottomRight =
            wrap.style.right === '12px' &&
            wrap.style.bottom === '12px' &&
            wrap.style.left === 'auto' &&
            wrap.style.top === 'auto';

        setUiState({
            left: dockedBottomRight ? null : parseInt(wrap.style.left || '0', 10),
            top: dockedBottomRight ? null : parseInt(wrap.style.top || '0', 10),
            minimized: body.classList.contains('is-minimized'),
            dockedBottomRight
        });
    }

    function dockBottomRightAndMinimize() {
        const wrap = document.getElementById(CFG.toolbarId);
        const body = wrap?.querySelector('.twmc-body');
        const minimizeBtn = wrap?.querySelector('.twmc-minimize');
        if (!wrap || !body || !minimizeBtn) return;

        wrap.style.left = 'auto';
        wrap.style.top = 'auto';
        wrap.style.right = '12px';
        wrap.style.bottom = '12px';

        body.classList.add('is-minimized');
        minimizeBtn.textContent = '+';
        saveCurrentUiState();
    }

    function makeToolbarDraggable() {
        const wrap = document.getElementById(CFG.toolbarId);
        const head = wrap?.querySelector('.twmc-head');
        if (!wrap || !head) return;

        let dragging = false;
        let offsetX = 0;
        let offsetY = 0;

        head.addEventListener('mousedown', (e) => {
            if (e.target.closest('.twmc-mini-btn') || e.target.closest('.twmc-head-scan')) return;

            dragging = true;
            const rect = wrap.getBoundingClientRect();
            offsetX = e.clientX - rect.left;
            offsetY = e.clientY - rect.top;

            wrap.style.left = `${rect.left}px`;
            wrap.style.top = `${rect.top}px`;
            wrap.style.right = 'auto';
            wrap.style.bottom = 'auto';
            e.preventDefault();
        });

        document.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            wrap.style.left = `${e.clientX - offsetX}px`;
            wrap.style.top = `${e.clientY - offsetY}px`;
        });

        document.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            saveCurrentUiState();
        });
    }

    function updateCounters() {
        const wrap = document.getElementById(CFG.toolbarId);
        if (!wrap) return;

        const ids = visibleVillageIds();
        const cache = getCache();
        const counts = { off: 0, 'prov-off': 0, 'prov-def': 0, def: 0, noinfo: 0, tower: 0, notower: 0 };

        ids.forEach(id => {
            const info = cache[id];
            if (!info) return;
            counts[info.type] = (counts[info.type] || 0) + 1;
            if (info.hasTower) counts.tower++;
            else counts.notower++;
        });

        wrap.querySelectorAll('button[data-filter]').forEach(btn => {
            const key = btn.dataset.filter;
            const base = BTN_LABELS[key] || key;
            const count = counts[key] || 0;
            btn.textContent = `${base} = ${count}`;
        });
    }

    function addButton(parent, label, cls, title, onClick, dataFilter = null) {
        const btn = document.createElement('button');
        btn.textContent = label;
        if (dataFilter) btn.dataset.filter = dataFilter;
        btn.className = cls;
        btn.title = title;
        btn.onclick = onClick;
        parent.appendChild(btn);
        return btn;
    }

    function ensureToolbar() {
        if (document.getElementById(CFG.toolbarId)) return;

        const wrap = document.createElement('div');
        wrap.id = CFG.toolbarId;
        wrap.innerHTML = `
            <div class="twmc-head">
                <div class="twmc-head-left">
                    <span class="twmc-title">Filtro de aldeias no mapa</span>
                </div>
                <div class="twmc-head-right">
                    <button type="button" class="twmc-head-scan" title="Analisar as aldeias visíveis no mapa">SCAN MAPA</button>
                    <button type="button" class="twmc-mini-btn twmc-dock" title="Encostar ao canto inferior direito e minimizar">↘</button>
                    <button type="button" class="twmc-mini-btn twmc-minimize" title="Minimizar ou expandir a barra">--</button>
                </div>
            </div>
            <div class="twmc-body">
                <div id="${CFG.statusId}"></div>
                <div class="twmc-section">
                    <div class="twmc-label">Tipos</div>
                    <div class="twmc-row types-line" id="twmc-types-line-1"></div>
                    <div class="twmc-row types-line" id="twmc-types-line-2"></div>
                    <div class="twmc-row" id="twmc-types-line-3"></div>
                </div>
                <div class="twmc-section">
                    <div class="twmc-label">Extra</div>
                    <div class="twmc-row" id="twmc-extra"></div>
                </div>
                <div class="twmc-section">
                    <div class="twmc-label">Ações</div>
                    <div class="twmc-row" id="twmc-actions"></div>
                </div>
            </div>
        `;
        document.body.appendChild(wrap);

        const l1 = wrap.querySelector('#twmc-types-line-1');
        const l2 = wrap.querySelector('#twmc-types-line-2');
        const l3 = wrap.querySelector('#twmc-types-line-3');
        const extra = wrap.querySelector('#twmc-extra');
        const actions = wrap.querySelector('#twmc-actions');

        addButton(l1, BTN_LABELS.off, 'tw-btn-off', 'Mostrar aldeias ofensivas', () => {
            selectedTypes.has('off') ? selectedTypes.delete('off') : selectedTypes.add('off');
            syncToolbar(); renderMap(); renderPopup();
        }, 'off');

        addButton(l1, BTN_LABELS['prov-off'], 'tw-btn-prov-off', 'Mostrar aldeias provavelmente ofensivas', () => {
            selectedTypes.has('prov-off') ? selectedTypes.delete('prov-off') : selectedTypes.add('prov-off');
            syncToolbar(); renderMap(); renderPopup();
        }, 'prov-off');

        addButton(l2, BTN_LABELS.def, 'tw-btn-def', 'Mostrar aldeias defensivas', () => {
            selectedTypes.has('def') ? selectedTypes.delete('def') : selectedTypes.add('def');
            syncToolbar(); renderMap(); renderPopup();
        }, 'def');

        addButton(l2, BTN_LABELS['prov-def'], 'tw-btn-prov-def', 'Mostrar aldeias provavelmente defensivas', () => {
            selectedTypes.has('prov-def') ? selectedTypes.delete('prov-def') : selectedTypes.add('prov-def');
            syncToolbar(); renderMap(); renderPopup();
        }, 'prov-def');

        addButton(l3, BTN_LABELS.noinfo, 'tw-btn-noinfo', 'Mostrar aldeias sem informação classificada', () => {
            selectedTypes.has('noinfo') ? selectedTypes.delete('noinfo') : selectedTypes.add('noinfo');
            syncToolbar(); renderMap(); renderPopup();
        }, 'noinfo');

        addButton(extra, BTN_LABELS.tower, 'tw-btn-tower', 'Mostrar aldeias com torre', () => {
            towerMode.has('tower') ? towerMode.delete('tower') : towerMode.add('tower');
            syncToolbar(); renderMap(); renderPopup();
        }, 'tower');

        addButton(extra, BTN_LABELS.notower, 'tw-btn-notower', 'Mostrar aldeias sem torre', () => {
            towerMode.has('notower') ? towerMode.delete('notower') : towerMode.add('notower');
            syncToolbar(); renderMap(); renderPopup();
        }, 'notower');

        addButton(actions, 'LIMPAR FILTROS', 'twmc-action-btn twmc-clear-btn', 'Limpar todos os filtros ativos', () => {
            selectedTypes = new Set();
            towerMode = new Set();
            syncToolbar(); renderMap(); renderPopup();
        });

        addButton(actions, 'COPIAR COORDENADAS', 'twmc-action-btn twmc-copy-btn twmc-copy-toggle', 'Ativar o modo de seleção de coordenadas e abrir a caixa', () => {
            toggleCoordMode();
        });

        wrap.querySelector('.twmc-head-scan').onclick = async () => {
            await scanVisibleMap(true);
            renderMap();
            renderPopup();
        };

        wrap.querySelector('.twmc-dock').onclick = () => dockBottomRightAndMinimize();

        const body = wrap.querySelector('.twmc-body');
        const minimizeBtn = wrap.querySelector('.twmc-minimize');
        minimizeBtn.onclick = () => {
            const isDocked =
                wrap.style.right === '12px' &&
                wrap.style.bottom === '12px' &&
                wrap.style.left === 'auto' &&
                wrap.style.top === 'auto';

            if (isDocked) {
                wrap.style.right = '12px';
                wrap.style.bottom = '12px';
                wrap.style.left = 'auto';
                wrap.style.top = 'auto';
            }

            body.classList.toggle('is-minimized');
            minimizeBtn.textContent = body.classList.contains('is-minimized') ? '+' : '--';
            saveCurrentUiState();
        };

        applySavedUiState();
        makeToolbarDraggable();
        syncToolbar();
        setStatus('Mapa ainda não analisado.', 'Clique em "Scan mapa" para analisar ou atualizar as aldeias visíveis.');
    }

    function ensureOverlay() {
        const map = document.getElementById('map_container');
        if (!map) return null;

        let overlay = document.getElementById(CFG.overlayId);
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = CFG.overlayId;
            map.appendChild(overlay);
        }
        return overlay;
    }

    function renderMap() {
        const overlay = ensureOverlay();
        const map = document.getElementById('map_container');
        if (!overlay || !map) return;

        overlay.innerHTML = '';
        clearDim();

        const cache = getCache();
        const mapRect = map.getBoundingClientRect();
        const filtering = hasActiveFilters();
        const occupied = [];

        $mapVillages().each(function () {
            const id = villageIdFromImg(this);
            const info = cache[id] || { type: 'noinfo', hasTower: false, towerLevel: null };

            if (!filtering) return;

            const match = matchesVillage(info);
            if (!match) {
                $(this).addClass('tw-dim-village');
                cmdIcons(id).addClass('tw-dim-village');
                return;
            }

            const rect = this.getBoundingClientRect();
            const baseX = rect.left - mapRect.left + rect.width / 2;
            const baseY = rect.top - mapRect.top + rect.height / 2;

            if (selectedTypes.size > 0 && selectedTypes.has(info.type)) {
                const badgeText = MAP_LABELS[info.type];
                const badgeSize = estimateBadgeSize(badgeText, 'badge');
                const pos = findFreeOverlayPosition(
                    baseX, baseY, badgeSize, occupied, 'badge', mapRect.width, mapRect.height
                );

                const badge = document.createElement('div');
                badge.className = `twmc-badge ${badgeClass(info.type)}`;
                badge.textContent = badgeText;
                badge.style.left = `${pos.x}px`;
                badge.style.top = `${pos.y}px`;
                overlay.appendChild(badge);
            }

            if (towerMode.has('tower') && info.hasTower) {
                const towerSize = estimateBadgeSize(String(info.towerLevel || 1), 'tower');
                const pos = findFreeOverlayPosition(
                    baseX, baseY, towerSize, occupied, 'tower', mapRect.width, mapRect.height
                );

                const tower = document.createElement('div');
                tower.className = 'twmc-tower';
                tower.style.left = `${pos.x}px`;
                tower.style.top = `${pos.y}px`;
                tower.innerHTML = `<img src="${CFG.towerIcon}"><span>${info.towerLevel || 1}</span>`;
                overlay.appendChild(tower);
            }
        });
    }

    function trackHovered() {
        $mapVillages().off('mouseenter.twmc').on('mouseenter.twmc', function () {
            lastHoveredVillageId = villageIdFromImg(this);
        });
    }

    function renderPopup() {
        const popup = document.querySelector('#map_popup');
        if (!popup) return;

        popup.querySelector(`#${CFG.popupBadgeId}`)?.remove();
        popup.querySelector(`#${CFG.popupTowerId}`)?.remove();

        if (!lastHoveredVillageId) return;
        const info = getCache()[lastHoveredVillageId];
        if (!info) return;

        const badge = document.createElement('div');
        badge.id = CFG.popupBadgeId;
        badge.className = badgeClass(info.type);
        badge.textContent = ({
            off: 'OFF',
            'prov-off': 'P-O',
            'prov-def': 'P-D',
            def: 'DEF',
            noinfo: 'S/INFO'
        })[info.type];
        popup.appendChild(badge);

        if (info.hasTower) {
            const tower = document.createElement('div');
            tower.id = CFG.popupTowerId;
            tower.innerHTML = `<img src="${CFG.towerIcon}"><span>${info.towerLevel || 1}</span>`;
            popup.appendChild(tower);
        }
    }

    function init() {
        injectStyles();
        ensureToolbar();
        ensureOverlay();
        ensureScanDoneModal();
        ensureCoordBox();
        trackHovered();
        updateCounters();
        hookMapClickForCoords();

        setInterval(() => {
            trackHovered();
            renderMap();
            renderPopup();
        }, 350);

        window.addEventListener('resize', renderMap, true);
        window.addEventListener('scroll', renderMap, true);
    }

    init();
})();
