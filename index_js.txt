/**
 * 预设条目锁 (Preset Lock) — SillyTavern Native Extension (v1.1.0)
 * Author: anian66
 */

import {
    analyzePresetUpdate,
    cloneData,
    findBestMatchingPresetName,
    LOCAL_ENV_KEYS,
    mergePresets,
    normalizePromptName,
} from './merger.js';

const MODULE_NAME = 'st_preset_lock';
const SNAPSHOT_STORAGE_KEY = 'st_preset_lock_snapshots_v1';
const MAX_SNAPSHOTS_PER_PRESET = 5;

const DEFAULT_SETTINGS = Object.freeze({
    keepLocalEnvParams: true,
    inheritRegexToggles: true,
    preserveCustomOrder: false,
    preventToggleWhenLocked: false,
    locksByPreset: {},
});

let observerInstance = null;
let rafInjectPending = false;
let filterLockedOnly = false;
let hiddenFileInput = null;

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getSTContext() {
    return globalThis.SillyTavern?.getContext?.() || null;
}

function getOpenAIPresetManager() {
    const ctx = getSTContext();
    if (!ctx || typeof ctx.getPresetManager !== 'function') return null;
    return ctx.getPresetManager('openai') || ctx.getPresetManager() || null;
}

function getSettings() {
    const ctx = getSTContext();
    if (!ctx) return cloneData(DEFAULT_SETTINGS);
    const { extensionSettings } = ctx;
    if (!extensionSettings[MODULE_NAME] || typeof extensionSettings[MODULE_NAME] !== 'object') {
        extensionSettings[MODULE_NAME] = cloneData(DEFAULT_SETTINGS);
    }
    const store = extensionSettings[MODULE_NAME];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (!Object.hasOwn(store, k)) {
            store[k] = cloneData(v);
        }
    }
    if (!store.locksByPreset || typeof store.locksByPreset !== 'object') {
        store.locksByPreset = {};
    }
    return store;
}

function saveSettings() {
    const ctx = getSTContext();
    ctx?.saveSettingsDebounced?.();
}

function getCurrentPresetName() {
    const pm = getOpenAIPresetManager();
    if (pm && typeof pm.getSelectedPresetName === 'function') {
        const name = pm.getSelectedPresetName();
        if (name) return name;
    }
    const select = document.getElementById('settings_preset_openai');
    if (select instanceof HTMLSelectElement && select.selectedIndex >= 0) {
        return select.options[select.selectedIndex]?.text || '';
    }
    return '';
}

/**
 * Retrieve the full preset object by name.
 * Overlays live in-memory oai_settings (chatCompletionSettings) ONLY when reading the active preset.
 */
function getEffectivePresetData(presetName) {
    const pm = getOpenAIPresetManager();
    const ctx = getSTContext();
    const activeName = getCurrentPresetName();
    const stored = (pm && presetName) ? pm.getCompletionPresetByName?.(presetName) : null;

    let base = stored ? cloneData(stored) : null;

    if (presetName && presetName === activeName && ctx?.chatCompletionSettings) {
        const live = ctx.chatCompletionSettings;
        if (!base) base = {};
        if (Array.isArray(live.prompts) && live.prompts.length > 0) {
            base.prompts = cloneData(live.prompts);
        }
        if (Array.isArray(live.prompt_order) && live.prompt_order.length > 0) {
            base.prompt_order = cloneData(live.prompt_order);
        }
        for (const key of LOCAL_ENV_KEYS) {
            if (live[key] !== undefined) {
                base[key] = cloneData(live[key]);
            }
        }
    }

    return base;
}

function getPresetLockRecord(presetName) {
    if (!presetName) return { ids: [], names: [] };
    const settings = getSettings();
    if (!settings.locksByPreset[presetName]) {
        settings.locksByPreset[presetName] = { ids: [], names: [] };
    }
    const rec = settings.locksByPreset[presetName];
    if (!Array.isArray(rec.ids)) rec.ids = [];
    if (!Array.isArray(rec.names)) rec.names = [];

    const presetObj = getEffectivePresetData(presetName);
    const embedded = presetObj?.extensions?.st_preset_lock;
    if (embedded) {
        let changed = false;
        if (Array.isArray(embedded.lockedIds)) {
            for (const id of embedded.lockedIds) {
                if (typeof id === 'string' && !rec.ids.includes(id)) {
                    rec.ids.push(id);
                    changed = true;
                }
            }
        }
        if (Array.isArray(embedded.lockedNames)) {
            for (const nm of embedded.lockedNames) {
                if (typeof nm === 'string' && !rec.names.includes(nm)) {
                    rec.names.push(nm);
                    changed = true;
                }
            }
        }
        if (changed) saveSettings();
    }

    return rec;
}

function setPresetLockRecord(presetName, ids, names) {
    if (!presetName) return;
    const settings = getSettings();
    settings.locksByPreset[presetName] = {
        ids: Array.from(new Set(ids.filter(Boolean))),
        names: Array.from(new Set(names.filter(Boolean))),
    };
    saveSettings();
}

/**
 * Check if a prompt row in the active preset is locked.
 * Matches strictly by identifier when present so duplicate-named entries (e.g. two "去八股" rows) lock independently.
 */
function isPromptLocked(presetName, identifier, rawName = '', uniqueNameCount = 2) {
    if (!presetName || !identifier) return false;
    const rec = getPresetLockRecord(presetName);
    if (rec.ids.includes(identifier)) return true;
    if (uniqueNameCount === 1) {
        const norm = normalizePromptName(rawName);
        return norm.length > 0 && rec.names.includes(norm);
    }
    return false;
}

function togglePromptLock(presetName, identifier, rawName = '', uniqueNameCount = 2) {
    if (!presetName || !identifier) return false;
    const rec = getPresetLockRecord(presetName);
    const norm = normalizePromptName(rawName);
    const currentlyLocked = isPromptLocked(presetName, identifier, rawName, uniqueNameCount);

    if (currentlyLocked) {
        rec.ids = rec.ids.filter(id => id !== identifier);
        if (norm) rec.names = rec.names.filter(n => n !== norm);
    } else {
        if (!rec.ids.includes(identifier)) rec.ids.push(identifier);
        if (uniqueNameCount === 1 && norm.length > 0 && !rec.names.includes(norm)) {
            rec.names.push(norm);
        }
    }
    saveSettings();
    return !currentlyLocked;
}

/* ========================= Snapshot Storage (IndexedDB / localStorage) ========================= */

async function readAllSnapshots() {
    const lf = globalThis.SillyTavern?.libs?.localforage;
    try {
        if (lf) {
            const data = await lf.getItem(SNAPSHOT_STORAGE_KEY);
            return (data && typeof data === 'object') ? data : {};
        }
        const raw = localStorage.getItem(SNAPSHOT_STORAGE_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (err) {
        console.warn('[st-preset-lock] Failed to read snapshots:', err);
        return {};
    }
}

async function writeAllSnapshots(store) {
    const lf = globalThis.SillyTavern?.libs?.localforage;
    try {
        if (lf) {
            await lf.setItem(SNAPSHOT_STORAGE_KEY, store);
        } else {
            localStorage.setItem(SNAPSHOT_STORAGE_KEY, JSON.stringify(store));
        }
    } catch (err) {
        console.warn('[st-preset-lock] Failed to save snapshot:', err);
    }
}

async function pushPresetSnapshot(presetName, presetData, note = '') {
    if (!presetName || !presetData) return;
    const store = await readAllSnapshots();
    if (!Array.isArray(store[presetName])) {
        store[presetName] = [];
    }
    const lockRec = getPresetLockRecord(presetName);
    store[presetName].unshift({
        timestamp: Date.now(),
        note,
        preset: cloneData(presetData),
        lockedIds: [...lockRec.ids],
        lockedNames: [...lockRec.names],
    });
    if (store[presetName].length > MAX_SNAPSHOTS_PER_PRESET) {
        store[presetName].length = MAX_SNAPSHOTS_PER_PRESET;
    }
    await writeAllSnapshots(store);
    updateToolbarStatus();
}

async function getLatestSnapshot(presetName) {
    if (!presetName) return null;
    const store = await readAllSnapshots();
    const list = store[presetName];
    return (Array.isArray(list) && list.length > 0) ? list[0] : null;
}

async function popLatestSnapshot(presetName) {
    if (!presetName) return null;
    const store = await readAllSnapshots();
    const list = store[presetName];
    if (!Array.isArray(list) || list.length === 0) return null;
    const latest = list.shift();
    await writeAllSnapshots(store);
    return latest;
}

/* ========================= Notification Helpers ========================= */

function notify(type, message, title = '预设条目锁') {
    if (globalThis.toastr && typeof globalThis.toastr[type] === 'function') {
        globalThis.toastr[type](message, title);
    } else {
        console.log(`[st-preset-lock][${type}] ${title}: ${message}`);
    }
}

function formatTime(ts) {
    try {
        return new Date(ts).toLocaleString('zh-CN', {
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        });
    } catch {
        return '';
    }
}

function getMatchTypeBadgeText(matchType) {
    switch (matchType) {
        case 'content': return '正文匹配';
        case 'name': return '同名定位';
        case 'similarity': return '相似匹配';
        default: return '';
    }
}

/* ========================= DOM Injection: Preset Bar & Prompt Manager ========================= */

function ensureHiddenFileInput() {
    if (hiddenFileInput && document.body.contains(hiddenFileInput)) {
        return hiddenFileInput;
    }
    hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.accept = '.json,.settings,application/json';
    hiddenFileInput.style.display = 'none';
    hiddenFileInput.id = 'st-pl-hidden-file-input';
    hiddenFileInput.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            const cleanName = file.name.replace(/\.(?:json|settings)$/i, '').trim() || 'Updated_Preset';
            openMergeModal({
                newPresetData: parsed,
                newSourceLabel: file.name,
                suggestedNewName: cleanName,
            });
        } catch (err) {
            console.error('[st-preset-lock] Failed to parse preset JSON:', err);
            notify('error', `解析 JSON 文件失败：${err.message || '格式无效'}`);
        }
    });
    document.body.appendChild(hiddenFileInput);
    return hiddenFileInput;
}

function triggerFileSelect() {
    const pm = getOpenAIPresetManager();
    if (!pm) {
        notify('warning', '请先切换到对话补全（Chat Completion）API 模式');
        return;
    }
    ensureHiddenFileInput().click();
}

function injectPresetBarButton() {
    if (document.getElementById('st-pl-preset-bar-btn')) return;

    const importBtn =
        document.querySelector('[data-preset-manager-import="openai"]') ||
        document.getElementById('import_oai_preset');
    if (!importBtn || !importBtn.parentElement) return;

    const btn = document.createElement('div');
    btn.id = 'st-pl-preset-bar-btn';
    btn.className = 'menu_button menu_button_icon st-pl-bar-btn interactable';
    btn.tabIndex = 0;
    btn.title = '继承更新预设（保留当前所有条目开关状态与已锁定条目）';
    btn.innerHTML = '<i class="fa-solid fa-user-lock"></i><span class="st-pl-bar-btn-label">继承更新</span>';
    btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        triggerFileSelect();
    });

    importBtn.insertAdjacentElement('afterend', btn);
}

async function updateToolbarStatus() {
    const toolbar = document.getElementById('st-pl-pm-toolbar');
    if (!toolbar) return;

    const presetName = getCurrentPresetName();
    const rec = getPresetLockRecord(presetName);
    const presetData = getEffectivePresetData(presetName);

    let activeLockCount = 0;
    if (Array.isArray(presetData?.prompts)) {
        const freq = new Map();
        for (const p of presetData.prompts) {
            const nn = normalizePromptName(p?.name);
            if (nn) freq.set(nn, (freq.get(nn) || 0) + 1);
        }
        for (const p of presetData.prompts) {
            if (!p || p.marker) continue;
            const nn = normalizePromptName(p.name);
            if (isPromptLocked(presetName, p.identifier, p.name, freq.get(nn) || 0)) {
                activeLockCount++;
            }
        }
    } else {
        activeLockCount = rec.ids.length;
    }

    const lockBadge = toolbar.querySelector('[data-st-pl-role="lock-count"]');
    if (lockBadge) {
        lockBadge.textContent = `已锁 ${activeLockCount}`;
        lockBadge.classList.toggle('is-active', filterLockedOnly);
    }

    const undoBtn = toolbar.querySelector('[data-st-pl-role="undo-btn"]');
    if (undoBtn) {
        const snap = await getLatestSnapshot(presetName);
        if (snap) {
            undoBtn.style.display = '';
            undoBtn.title = `回退到更新前快照（${formatTime(snap.timestamp)}${snap.note ? ` · ${snap.note}` : ''}）`;
        } else {
            undoBtn.style.display = 'none';
        }
    }
}

async function handleRollbackClick() {
    const presetName = getCurrentPresetName();
    const pm = getOpenAIPresetManager();
    if (!presetName || !pm) return;

    const snap = await getLatestSnapshot(presetName);
    if (!snap) {
        notify('info', '当前预设暂无可回退的快照');
        return;
    }

    const ctx = getSTContext();
    let confirmed = true;
    if (ctx?.Popup?.show?.confirm) {
        confirmed = Boolean(await ctx.Popup.show.confirm(
            '回退预设版本',
            `确定将「${escapeHtml(presetName)}」恢复到 ${escapeHtml(formatTime(snap.timestamp))} 更新前的状态吗？`,
        ));
    } else {
        confirmed = window.confirm(`确定将「${presetName}」恢复到 ${formatTime(snap.timestamp)} 更新前的状态吗？`);
    }
    if (!confirmed) return;

    const popped = await popLatestSnapshot(presetName);
    if (!popped) return;

    setPresetLockRecord(presetName, popped.lockedIds || [], popped.lockedNames || []);
    await pm.savePreset(presetName, cloneData(popped.preset));
    const optVal = pm.findPreset?.(presetName);
    if (optVal !== undefined) pm.selectPreset?.(optVal);

    notify('success', `已恢复「${presetName}」到更新前状态`);
    scheduleDecoratePromptList();
}

function openInheritFromExistingDialog() {
    const pm = getOpenAIPresetManager();
    if (!pm) {
        notify('warning', '未找到对话补全预设管理器');
        return;
    }
    const currentName = getCurrentPresetName();
    const allPresets = (pm.getAllPresets?.() || []).filter(n => n && n !== 'gui');
    if (allPresets.length < 2) {
        notify('info', '酒馆内至少需要有两个预设才能互相继承状态');
        return;
    }

    const currentData = getEffectivePresetData(currentName);
    if (!currentData) {
        notify('warning', '无法读取当前预设数据');
        return;
    }

    // Automatically pre-select the closest sibling/previous version preset (e.g. Gemini-v0.2.5 for Gemini-v0.2.6)
    const defaultOldName = findBestMatchingPresetName(currentName, allPresets);
    openMergeModal({
        initialBasePresetName: defaultOldName,
        newPresetData: cloneData(currentData),
        newSourceLabel: `酒馆内预设：${currentName}`,
        suggestedNewName: currentName,
        forceInPlaceTargetName: currentName,
    });
}

function injectPromptManagerToolbar(pmContainer) {
    if (!pmContainer) return;
    const listEl = pmContainer.querySelector('#completion_prompt_manager_list') ||
                   pmContainer.querySelector('[id$="prompt_manager_list"]');
    if (!listEl || !listEl.parentElement) return;

    let toolbar = pmContainer.querySelector('#st-pl-pm-toolbar');
    if (!toolbar) {
        toolbar = document.createElement('div');
        toolbar.id = 'st-pl-pm-toolbar';
        toolbar.className = 'st-pl-pm-toolbar';
        toolbar.setAttribute('data-st-pl-ui', '1');
        toolbar.innerHTML = `
            <div class="st-pl-pm-toolbar-left">
                <button type="button" class="st-pl-chip-btn st-pl-chip-primary" data-st-pl-role="import-merge" title="选择作者新版预设 JSON，自动保留当前所有开关状态与已锁条目">
                    <i class="fa-solid fa-file-import"></i>
                    <span>继承更新</span>
                </button>
                <button type="button" class="st-pl-chip-btn" data-st-pl-role="existing-merge" title="如果你已经按普通方式导入了新版预设，点此从旧预设一键把开关和锁条目搬过来">
                    <i class="fa-solid fa-right-left"></i>
                    <span>从旧预设搬运开关</span>
                </button>
                <button type="button" class="st-pl-chip-btn st-pl-chip-undo" data-st-pl-role="undo-btn" style="display:none;">
                    <i class="fa-solid fa-rotate-left"></i>
                    <span>回退上一版</span>
                </button>
            </div>
            <div class="st-pl-pm-toolbar-right">
                <button type="button" class="st-pl-lock-filter-badge" data-st-pl-role="lock-count" title="点击筛选只看已锁定条目（再次点击显示全部）">已锁 0</button>
            </div>
        `;

        toolbar.querySelector('[data-st-pl-role="import-merge"]').addEventListener('click', (e) => {
            e.preventDefault();
            triggerFileSelect();
        });
        toolbar.querySelector('[data-st-pl-role="existing-merge"]').addEventListener('click', (e) => {
            e.preventDefault();
            openInheritFromExistingDialog();
        });
        toolbar.querySelector('[data-st-pl-role="undo-btn"]').addEventListener('click', (e) => {
            e.preventDefault();
            handleRollbackClick();
        });
        toolbar.querySelector('[data-st-pl-role="lock-count"]').addEventListener('click', (e) => {
            e.preventDefault();
            filterLockedOnly = !filterLockedOnly;
            applyPromptListLocks();
        });

        listEl.insertAdjacentElement('beforebegin', toolbar);
    }

    updateToolbarStatus();
}

function applyPromptListLocks() {
    const pmContainer = document.getElementById('completion_prompt_manager');
    if (!pmContainer) return;

    injectPromptManagerToolbar(pmContainer);

    const listEl = pmContainer.querySelector('#completion_prompt_manager_list') ||
                   pmContainer.querySelector('[id$="prompt_manager_list"]');
    if (!listEl) return;

    const presetName = getCurrentPresetName();
    const rows = Array.from(listEl.querySelectorAll('li[data-pm-identifier]'));

    // Pre-count normalized title frequency so duplicate titles lock strictly per-ID
    const nameFreq = new Map();
    for (const li of rows) {
        const raw = li.querySelector('[data-pm-name]')?.getAttribute('data-pm-name') ||
                    li.querySelector('.prompt-manager-inspect-action')?.textContent || '';
        const nn = normalizePromptName(raw);
        if (nn) nameFreq.set(nn, (nameFreq.get(nn) || 0) + 1);
    }

    rows.forEach((li) => {
        const identifier = li.getAttribute('data-pm-identifier') || '';
        if (!identifier) return;

        const isMarker = li.classList.contains('completion_prompt_manager_marker') ||
                         li.querySelector('.fa-thumb-tack') !== null;

        const nameEl = li.querySelector('[data-pm-name]');
        const rawName = nameEl?.getAttribute('data-pm-name') ||
                        li.querySelector('.prompt-manager-inspect-action')?.textContent ||
                        identifier;
        const nn = normalizePromptName(rawName);
        const freq = nameFreq.get(nn) || 0;

        const locked = !isMarker && isPromptLocked(presetName, identifier, rawName, freq);
        li.classList.toggle('st-pl-item-locked', locked);

        if (filterLockedOnly) {
            li.classList.toggle('st-pl-hidden-by-filter', !locked);
        } else {
            li.classList.remove('st-pl-hidden-by-filter');
        }

        const toggleIcon = li.querySelector('.prompt-manager-toggle-action');
        if (toggleIcon && !toggleIcon.dataset.stPlGuarded) {
            toggleIcon.dataset.stPlGuarded = '1';
            toggleIcon.addEventListener('click', (ev) => {
                const curSettings = getSettings();
                if (!curSettings.preventToggleWhenLocked) return;
                const curPreset = getCurrentPresetName();
                if (isPromptLocked(curPreset, identifier, rawName, freq)) {
                    ev.stopImmediatePropagation();
                    ev.preventDefault();
                    notify('info', '该条目已上锁（可在扩展设置关闭“锁定时防误触开关”，或先点小锁解锁）');
                }
            }, true);
        }

        if (isMarker) return;

        const controls = li.querySelector('.prompt_manager_prompt_controls');
        if (!controls) return;

        let lockBtn = controls.querySelector('.st-pl-lock-btn');
        if (!lockBtn) {
            lockBtn = document.createElement('span');
            lockBtn.className = 'st-pl-lock-btn fa-solid fa-xs';
            lockBtn.setAttribute('data-st-pl-ui', '1');
            lockBtn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                const curPreset = getCurrentPresetName();
                if (!curPreset) return;
                const nowLocked = togglePromptLock(curPreset, identifier, rawName, freq);
                applyPromptListLocks();
                if (nowLocked) {
                    notify('success', `已锁定「${rawName}」：更新预设时将强制保留你的正文与条目位置`);
                }
            });
            controls.insertAdjacentElement('afterbegin', lockBtn);
        }

        lockBtn.classList.toggle('fa-lock', locked);
        lockBtn.classList.toggle('fa-lock-open', !locked);
        lockBtn.classList.toggle('is-locked', locked);
        lockBtn.title = locked
            ? '已锁定正文与私有留存（点击解锁）'
            : '点击锁定此条目（更新预设时保护你的正文修改或自建条目不被覆盖删除；未锁条目也会自动继承开关状态）';
    });

    updateToolbarStatus();
}

function scheduleDecoratePromptList() {
    if (rafInjectPending) return;
    rafInjectPending = true;
    requestAnimationFrame(() => {
        rafInjectPending = false;
        injectPresetBarButton();
        applyPromptListLocks();
    });
}

function setupPromptManagerObserver() {
    if (observerInstance) observerInstance.disconnect();

    observerInstance = new MutationObserver((mutations) => {
        for (const m of mutations) {
            const targetEl = m.target instanceof Element ? m.target : null;
            if (targetEl?.hasAttribute('data-st-pl-ui') || targetEl?.closest('[data-st-pl-ui]')) {
                continue;
            }
            const touchedPromptManager =
                targetEl?.id === 'completion_prompt_manager' ||
                targetEl?.id === 'completion_prompt_manager_list' ||
                targetEl?.closest?.('#completion_prompt_manager') ||
                targetEl?.querySelector?.('#completion_prompt_manager_list, #import_oai_preset, [data-preset-manager-import="openai"]');

            if (touchedPromptManager) {
                scheduleDecoratePromptList();
                break;
            }
        }
    });

    const rootTarget = document.getElementById('rm_api_block') || document.body;
    observerInstance.observe(rootTarget, {
        childList: true,
        subtree: true,
    });
}

/* ========================= Merge Preview & Diff Modal ========================= */

function closeActiveModal() {
    const existing = document.getElementById('st-pl-modal-backdrop');
    if (existing) existing.remove();
}

function openMergeModal({
    newPresetData,
    newSourceLabel,
    suggestedNewName,
    initialBasePresetName = '',
    forceInPlaceTargetName = '',
}) {
    closeActiveModal();

    const pm = getOpenAIPresetManager();
    if (!pm) {
        notify('error', '未检测到对话补全预设管理器');
        return;
    }

    const allPresetNames = (pm.getAllPresets?.() || []).filter(n => n && n !== 'gui');
    let basePresetName = initialBasePresetName || getCurrentPresetName() || allPresetNames[0] || '';
    const settings = getSettings();

    let saveMode = 'inplace';
    let customSaveName = suggestedNewName || `${basePresetName}_updated`;
    let keepLocalEnv = Boolean(settings.keepLocalEnvParams);
    let inheritRegex = Boolean(settings.inheritRegexToggles);
    let preserveOrder = Boolean(settings.preserveCustomOrder);
    let matchedSectionOpen = false;

    /** @type {Record<string, boolean>} */
    let matchedToggles = {};
    /** @type {Record<string, boolean>} */
    let addedToggles = {};
    /** @type {Set<string>} */
    let selectedPrivateIds = new Set();
    /** @type {Set<string>} */
    let acceptAuthorForLocked = new Set();

    const backdrop = document.createElement('div');
    backdrop.id = 'st-pl-modal-backdrop';
    backdrop.className = 'st-pl-modal-backdrop';
    backdrop.setAttribute('data-st-pl-ui', '1');

    const renderModalBody = (reinitSelections = false) => {
        const oldPresetData = getEffectivePresetData(basePresetName) || { prompts: [], prompt_order: [] };
        const lockRec = getPresetLockRecord(basePresetName);

        let analysis;
        try {
            analysis = analyzePresetUpdate(oldPresetData, newPresetData, {
                lockedIds: lockRec.ids,
                lockedNormNames: lockRec.names,
            });
        } catch (err) {
            notify('error', err.message || '无法分析预设结构');
            closeActiveModal();
            return;
        }

        if (reinitSelections) {
            matchedToggles = {};
            for (const m of analysis.matchedEntries) {
                matchedToggles[m.identifier] = m.oldEnabled;
            }
            addedToggles = {};
            for (const item of analysis.addedEntries) {
                addedToggles[item.identifier] = item.defaultEnabled;
            }
            selectedPrivateIds = new Set(
                analysis.removedOrPrivateEntries.filter(r => r.isLocked).map(r => r.identifier),
            );
            acceptAuthorForLocked = new Set();
        }

        const inPlaceTarget = forceInPlaceTargetName || basePresetName || customSaveName;

        const baseOptionsHtml = allPresetNames.map((name) => {
            const isSelfWarning = forceInPlaceTargetName && name === forceInPlaceTargetName ? '（当前正在用）' : '';
            return `<option value="${escapeHtml(name)}" ${name === basePresetName ? 'selected' : ''}>${escapeHtml(name + isSelfWarning)}</option>`;
        }).join('');

        const addedListHtml = analysis.addedEntries.length === 0
            ? '<div class="st-pl-empty-hint">本次新版没有新增条目，原有条目开关已全部自动对齐。</div>'
            : analysis.addedEntries.map((item) => {
                const checked = Boolean(addedToggles[item.identifier]);
                return `
                    <div class="st-pl-entry-row">
                        <label class="st-pl-entry-main">
                            <input type="checkbox" data-st-pl-added-id="${escapeHtml(item.identifier)}" ${checked ? 'checked' : ''} />
                            <span class="st-pl-entry-title">${escapeHtml(item.name)}</span>
                            <span class="st-pl-tag">${escapeHtml(item.role)}</span>
                            <span class="st-pl-tag ${item.defaultEnabled ? 'is-on' : 'is-off'}">作者默认${item.defaultEnabled ? '开' : '关'}</span>
                        </label>
                        ${item.contentPreview ? `<div class="st-pl-entry-preview">${escapeHtml(item.contentPreview)}${item.contentPreview.length >= 140 ? '…' : ''}</div>` : ''}
                    </div>
                `;
            }).join('');

        const conflictSectionHtml = analysis.lockedConflicts.length === 0 ? '' : `
            <div class="st-pl-section" id="st-pl-sec-conflicts">
                <div class="st-pl-section-header">
                    <span>已锁条目的新版正文变动（${analysis.lockedConflicts.length} 项）</span>
                    <span class="st-pl-section-sub">默认保护你的锁定正文，也可单独切换采用作者新版</span>
                </div>
                <div class="st-pl-entry-list">
                    ${analysis.lockedConflicts.map((c) => {
                        const useAuthor = acceptAuthorForLocked.has(c.identifier);
                        return `
                            <div class="st-pl-entry-row is-locked-row">
                                <div class="st-pl-conflict-top">
                                    <div>
                                        <i class="fa-solid fa-lock st-pl-gold-icon"></i>
                                        <span class="st-pl-entry-title">${escapeHtml(c.name)}</span>
                                    </div>
                                    <label class="st-pl-inline-switch">
                                        <input type="checkbox" data-st-pl-accept-author="${escapeHtml(c.identifier)}" ${useAuthor ? 'checked' : ''} />
                                        <span>改用作者新版正文</span>
                                    </label>
                                </div>
                                <details class="st-pl-diff-details">
                                    <summary>查看正文对比</summary>
                                    <div class="st-pl-diff-grid">
                                        <div>
                                            <div class="st-pl-diff-label">你的锁定版本</div>
                                            <pre class="st-pl-diff-pre">${escapeHtml(c.oldContent)}</pre>
                                        </div>
                                        <div>
                                            <div class="st-pl-diff-label">作者新版内容</div>
                                            <pre class="st-pl-diff-pre">${escapeHtml(c.newContent)}</pre>
                                        </div>
                                    </div>
                                </details>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `;

        const privateSectionHtml = analysis.removedOrPrivateEntries.length === 0 ? '' : `
            <div class="st-pl-section" id="st-pl-sec-private">
                <div class="st-pl-section-header">
                    <span>仅在旧预设中存在的条目（${analysis.removedOrPrivateEntries.length} 项）</span>
                    <span class="st-pl-section-sub">已上锁的自建条目默认保留并按原相对位置插回；作者废弃的旧条目保持不勾即可清理</span>
                </div>
                <div class="st-pl-entry-list">
                    ${analysis.removedOrPrivateEntries.map((priv) => {
                        const keep = selectedPrivateIds.has(priv.identifier);
                        return `
                            <div class="st-pl-entry-row ${priv.isLocked ? 'is-locked-row' : ''}">
                                <label class="st-pl-entry-main">
                                    <input type="checkbox" data-st-pl-private-id="${escapeHtml(priv.identifier)}" ${keep ? 'checked' : ''} />
                                    ${priv.isLocked ? '<i class="fa-solid fa-lock st-pl-gold-icon" title="已锁定"></i>' : ''}
                                    <span class="st-pl-entry-title">${escapeHtml(priv.name)}</span>
                                    <span class="st-pl-tag ${priv.enabled ? 'is-on' : 'is-off'}">原状态：${priv.enabled ? '开' : '关'}</span>
                                </label>
                                ${priv.contentPreview ? `<div class="st-pl-entry-preview">${escapeHtml(priv.contentPreview)}${priv.contentPreview.length >= 140 ? '…' : ''}</div>` : ''}
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        `;

        const matchedDetailsHtml = `
            <details class="st-pl-matched-collapse" id="st-pl-sec-matched" ${matchedSectionOpen ? 'open' : ''}>
                <summary>查看 / 微调已自动继承开关的 ${analysis.matchedEntries.length} 个匹配条目（${analysis.stats.toggleChangedFromDefaultCount} 项保留了你的开关修改${analysis.stats.smartFallbackCount > 0 ? `，${analysis.stats.smartFallbackCount} 项跨 UUID 智能识别` : ''}）</summary>
                <div class="st-pl-matched-list">
                    ${analysis.matchedEntries.map((m) => {
                        const curOn = Boolean(matchedToggles[m.identifier]);
                        const badgeText = getMatchTypeBadgeText(m.matchType);
                        return `
                            <label class="st-pl-matched-item">
                                <span class="st-pl-matched-left">
                                    <input type="checkbox" data-st-pl-matched-id="${escapeHtml(m.identifier)}" ${curOn ? 'checked' : ''} ${m.marker ? 'disabled' : ''} />
                                    ${m.isLocked ? '<i class="fa-solid fa-lock st-pl-gold-icon" title="已锁正文"></i>' : ''}
                                    <span class="st-pl-matched-title">${escapeHtml(m.name)}</span>
                                    ${badgeText ? `<span class="st-pl-tag">${escapeHtml(badgeText)}</span>` : ''}
                                    ${m.toggleDiffers ? '<span class="st-pl-tag is-diff">已保留你的开关</span>' : ''}
                                    ${m.contentChanged && !m.isLocked ? '<span class="st-pl-tag is-updated">正文已升级</span>' : ''}
                                </span>
                                <span class="st-pl-tag ${curOn ? 'is-on' : 'is-off'}" data-st-pl-matched-pill="${escapeHtml(m.identifier)}">${curOn ? '启用' : '关闭'}</span>
                            </label>
                        `;
                    }).join('')}
                </div>
            </details>
        `;

        backdrop.innerHTML = `
            <div class="st-pl-modal" role="dialog" aria-modal="true" aria-label="预设无损继承更新">
                <div class="st-pl-modal-header">
                    <div>
                        <div class="st-pl-modal-title">预设无损继承更新</div>
                        <div class="st-pl-modal-subtitle">载入源：${escapeHtml(newSourceLabel)}</div>
                    </div>
                    <button type="button" class="st-pl-close-btn" data-st-pl-action="close" aria-label="关闭">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>

                <div class="st-pl-modal-body" id="st-pl-modal-scroll-body">
                    <div class="st-pl-base-bar">
                        <div class="st-pl-base-select-wrap">
                            <label class="st-pl-base-select-label" for="st-pl-base-preset-select">继承基准（旧预设）：</label>
                            <select id="st-pl-base-preset-select" class="text_pole st-pl-select">
                                ${baseOptionsHtml}
                            </select>
                        </div>
                        <div class="st-pl-stats-row">
                            <button type="button" class="st-pl-stat-pill is-clickable" data-st-pl-jump="matched" title="点击展开并查看已继承开关列表">
                                继承开关 <b>${analysis.stats.matchedCount}</b>
                            </button>
                            <button type="button" class="st-pl-stat-pill is-clickable ${analysis.stats.addedCount > 0 ? 'is-highlight' : ''}" data-st-pl-jump="added" title="点击跳转到新增条目">
                                新增条目 <b>${analysis.stats.addedCount}</b>
                            </button>
                            ${analysis.stats.privateCandidateCount > 0 ? `
                            <button type="button" class="st-pl-stat-pill is-clickable" data-st-pl-jump="private" title="点击跳转到仅旧版存在的条目">
                                旧版独有 <b>${analysis.stats.privateCandidateCount}</b>
                            </button>` : ''}
                            <button type="button" class="st-pl-stat-pill is-clickable" data-st-pl-jump="locked" title="点击查看锁定保护条目">
                                锁定保护 <b>${analysis.stats.lockedCount}</b>
                            </button>
                        </div>
                    </div>

                    <div class="st-pl-options-card">
                        <div class="st-pl-save-mode-row">
                            <label class="st-pl-radio-label">
                                <input type="radio" name="st-pl-save-mode" value="inplace" ${saveMode === 'inplace' ? 'checked' : ''} />
                                <span>原地更新「${escapeHtml(inPlaceTarget)}」（推荐，自动存回退快照）</span>
                            </label>
                            <label class="st-pl-radio-label">
                                <input type="radio" name="st-pl-save-mode" value="new" ${saveMode === 'new' ? 'checked' : ''} />
                                <span>另存为新预设：</span>
                            </label>
                            <input
                                type="text"
                                id="st-pl-save-as-input"
                                class="text_pole st-pl-name-input"
                                value="${escapeHtml(customSaveName)}"
                                ${saveMode === 'new' ? '' : 'disabled'}
                            />
                        </div>

                        <div class="st-pl-checks-grid">
                            <label class="st-pl-check-item">
                                <input type="checkbox" id="st-pl-opt-env" ${keepLocalEnv ? 'checked' : ''} />
                                <span>锁定我的上下文长度、最大回复与流式连接参数</span>
                            </label>
                            <label class="st-pl-check-item">
                                <input type="checkbox" id="st-pl-opt-regex" ${inheritRegex ? 'checked' : ''} />
                                <span>继承预设内捆绑正则（Regex）开关状态</span>
                            </label>
                            <label class="st-pl-check-item">
                                <input type="checkbox" id="st-pl-opt-order" ${preserveOrder ? 'checked' : ''} />
                                <span>保留我调整过的旧版条目排列顺序（不勾则采用作者新版顺序）</span>
                            </label>
                        </div>
                    </div>

                    <div class="st-pl-section" id="st-pl-sec-added">
                        <div class="st-pl-section-header">
                            <span>作者本次新增条目（${analysis.addedEntries.length} 项）</span>
                            <span class="st-pl-section-sub">直接在此勾选是否启用，免去更新后进列表翻找</span>
                        </div>
                        <div class="st-pl-entry-list">
                            ${addedListHtml}
                        </div>
                    </div>

                    ${conflictSectionHtml}
                    ${privateSectionHtml}
                    ${matchedDetailsHtml}
                </div>

                <div class="st-pl-modal-footer">
                    <button type="button" class="menu_button st-pl-btn-cancel" data-st-pl-action="close">取消</button>
                    <button type="button" class="menu_button st-pl-btn-confirm" data-st-pl-action="confirm">
                        <i class="fa-solid fa-check"></i>
                        <span>确认合并并应用</span>
                    </button>
                </div>
            </div>
        `;

        // Wire close buttons
        backdrop.querySelectorAll('[data-st-pl-action="close"]').forEach(btn => {
            btn.addEventListener('click', closeActiveModal);
        });

        // Base preset select (unwrapped from <label> so Android WebView / Quark / Safari never swallows clicks)
        const baseSelect = backdrop.querySelector('#st-pl-base-preset-select');
        if (baseSelect) {
            baseSelect.addEventListener('click', (e) => e.stopPropagation());
            baseSelect.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
            baseSelect.addEventListener('change', (e) => {
                basePresetName = e.target.value;
                renderModalBody(true);
            });
        }

        // Interactive top stat pills: jump & expand corresponding section
        backdrop.querySelectorAll('[data-st-pl-jump]').forEach((pillBtn) => {
            pillBtn.addEventListener('click', (e) => {
                e.preventDefault();
                const target = pillBtn.getAttribute('data-st-pl-jump');
                let targetEl = null;
                if (target === 'matched') {
                    const detailsEl = backdrop.querySelector('#st-pl-sec-matched');
                    if (detailsEl) {
                        detailsEl.open = true;
                        matchedSectionOpen = true;
                        targetEl = detailsEl;
                    }
                } else if (target === 'added') {
                    targetEl = backdrop.querySelector('#st-pl-sec-added');
                } else if (target === 'private') {
                    targetEl = backdrop.querySelector('#st-pl-sec-private');
                } else if (target === 'locked') {
                    targetEl = backdrop.querySelector('#st-pl-sec-conflicts') || backdrop.querySelector('#st-pl-sec-matched');
                    if (targetEl?.tagName === 'DETAILS') {
                        targetEl.open = true;
                        matchedSectionOpen = true;
                    }
                }
                if (targetEl) {
                    targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    targetEl.classList.remove('st-pl-flash');
                    void targetEl.offsetWidth;
                    targetEl.classList.add('st-pl-flash');
                }
            });
        });

        backdrop.querySelector('#st-pl-sec-matched')?.addEventListener('toggle', (e) => {
            matchedSectionOpen = e.currentTarget.open;
        });

        backdrop.querySelectorAll('input[name="st-pl-save-mode"]').forEach(radio => {
            radio.addEventListener('change', (e) => {
                saveMode = e.target.value;
                const nameInput = backdrop.querySelector('#st-pl-save-as-input');
                if (nameInput) nameInput.disabled = (saveMode !== 'new');
            });
        });

        const saveAsInput = backdrop.querySelector('#st-pl-save-as-input');
        saveAsInput?.addEventListener('input', (e) => {
            customSaveName = e.target.value;
        });

        backdrop.querySelector('#st-pl-opt-env')?.addEventListener('change', (e) => {
            keepLocalEnv = e.target.checked;
        });
        backdrop.querySelector('#st-pl-opt-regex')?.addEventListener('change', (e) => {
            inheritRegex = e.target.checked;
        });
        backdrop.querySelector('#st-pl-opt-order')?.addEventListener('change', (e) => {
            preserveOrder = e.target.checked;
        });

        // Interactive toggles for inherited matched items
        backdrop.querySelectorAll('[data-st-pl-matched-id]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                const id = e.target.getAttribute('data-st-pl-matched-id');
                if (!id) return;
                const checked = e.target.checked;
                matchedToggles[id] = checked;
                const pill = backdrop.querySelector(`[data-st-pl-matched-pill="${CSS.escape(id)}"]`);
                if (pill) {
                    pill.textContent = checked ? '启用' : '关闭';
                    pill.classList.toggle('is-on', checked);
                    pill.classList.toggle('is-off', !checked);
                }
            });
        });

        backdrop.querySelectorAll('[data-st-pl-added-id]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                const id = e.target.getAttribute('data-st-pl-added-id');
                if (id) addedToggles[id] = e.target.checked;
            });
        });

        backdrop.querySelectorAll('[data-st-pl-private-id]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                const id = e.target.getAttribute('data-st-pl-private-id');
                if (!id) return;
                if (e.target.checked) selectedPrivateIds.add(id);
                else selectedPrivateIds.delete(id);
            });
        });

        backdrop.querySelectorAll('[data-st-pl-accept-author]').forEach(cb => {
            cb.addEventListener('change', (e) => {
                const id = e.target.getAttribute('data-st-pl-accept-author');
                if (!id) return;
                if (e.target.checked) acceptAuthorForLocked.add(id);
                else acceptAuthorForLocked.delete(id);
            });
        });

        backdrop.querySelector('[data-st-pl-action="confirm"]')?.addEventListener('click', async (e) => {
            const confirmBtn = e.currentTarget;
            confirmBtn.disabled = true;
            try {
                const targetPresetName = saveMode === 'new'
                    ? (customSaveName.trim() || suggestedNewName || `${basePresetName}_new`)
                    : inPlaceTarget;

                settings.keepLocalEnvParams = keepLocalEnv;
                settings.inheritRegexToggles = inheritRegex;
                settings.preserveCustomOrder = preserveOrder;
                saveSettings();

                const latestOldData = getEffectivePresetData(basePresetName) || { prompts: [], prompt_order: [] };
                const currentTargetBeforeWrite = getEffectivePresetData(targetPresetName);

                if (currentTargetBeforeWrite) {
                    await pushPresetSnapshot(targetPresetName, currentTargetBeforeWrite, `合入 ${newSourceLabel}`);
                }

                const effectiveLockedIds = new Set([...lockRec.ids, ...selectedPrivateIds]);

                const { mergedPreset, migratedLockedIds, migratedLockedNames, summary } = mergePresets(
                    latestOldData,
                    newPresetData,
                    {
                        lockedIds: Array.from(effectiveLockedIds),
                        lockedNormNames: lockRec.names,
                        matchedEntryToggles: matchedToggles,
                        addedEntryToggles: addedToggles,
                        keepPrivateIds: Array.from(selectedPrivateIds),
                        useAuthorContentForLockedIds: Array.from(acceptAuthorForLocked),
                        keepLocalEnvParams: keepLocalEnv,
                        inheritRegexToggles: inheritRegex,
                        preserveCustomOrder: preserveOrder,
                    },
                );

                mergedPreset.name = targetPresetName;
                setPresetLockRecord(targetPresetName, migratedLockedIds, migratedLockedNames);

                await pm.savePreset(targetPresetName, mergedPreset);
                const optVal = pm.findPreset?.(targetPresetName);
                if (optVal !== undefined) {
                    pm.selectPreset?.(optVal);
                }

                closeActiveModal();
                scheduleDecoratePromptList();

                notify(
                    'success',
                    `已继承 ${summary.inheritedToggleCount} 项开关${summary.lockedProtectedCount ? `、保护 ${summary.lockedProtectedCount} 项锁定条目` : ''}${summary.addedCount ? `、合入 ${summary.addedCount} 项新增条目` : ''}`,
                    `预设「${targetPresetName}」更新完成`,
                );
            } catch (err) {
                console.error('[st-preset-lock] Merge save failed:', err);
                notify('error', `保存合并预设失败：${err.message || '请检查网络连接'}`);
                confirmBtn.disabled = false;
            }
        });
    };

    backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeActiveModal();
    });

    document.body.appendChild(backdrop);
    renderModalBody(true);
}

/* ========================= Extension Settings Drawer Panel ========================= */

function injectExtensionSettingsPanel() {
    if (document.getElementById('st-pl-extension-settings')) return;
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container) return;

    const settings = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'st-pl-extension-settings';
    wrapper.className = 'st-pl-settings-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>预设条目锁 (Preset Lock)</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content st-pl-drawer-body">
                <div class="st-pl-drawer-desc">
                    更新预设时自动继承所有旧条目的启用/关闭开关状态；在提示词列表右侧点亮小锁图标，可额外锁死魔改正文与自建私有条目不被新版覆盖或删除。
                </div>
                <label class="checkbox_label">
                    <input type="checkbox" id="st-pl-cfg-prevent-toggle" ${settings.preventToggleWhenLocked ? 'checked' : ''} />
                    <span>条目上锁时禁止在列表中直接点击开关（防日常手滑误触）</span>
                </label>
                <label class="checkbox_label">
                    <input type="checkbox" id="st-pl-cfg-keep-env" ${settings.keepLocalEnvParams ? 'checked' : ''} />
                    <span>合并新版预设时默认锁定本地上下文与流式参数</span>
                </label>
                <div class="st-pl-drawer-actions">
                    <div class="menu_button menu_button_icon interactable" id="st-pl-cfg-trigger-update">
                        <i class="fa-solid fa-file-import"></i>
                        <span>选择新版预设 JSON 继承更新</span>
                    </div>
                    <div class="menu_button menu_button_icon interactable" id="st-pl-cfg-clear-locks">
                        <i class="fa-solid fa-unlock"></i>
                        <span>清空当前预设所有锁标记</span>
                    </div>
                </div>
            </div>
        </div>
    `;

    wrapper.querySelector('#st-pl-cfg-prevent-toggle')?.addEventListener('change', (e) => {
        getSettings().preventToggleWhenLocked = e.target.checked;
        saveSettings();
    });

    wrapper.querySelector('#st-pl-cfg-keep-env')?.addEventListener('change', (e) => {
        getSettings().keepLocalEnvParams = e.target.checked;
        saveSettings();
    });

    wrapper.querySelector('#st-pl-cfg-trigger-update')?.addEventListener('click', () => {
        triggerFileSelect();
    });

    wrapper.querySelector('#st-pl-cfg-clear-locks')?.addEventListener('click', async () => {
        const cur = getCurrentPresetName();
        if (!cur) return;
        const rec = getPresetLockRecord(cur);
        if (rec.ids.length === 0 && rec.names.length === 0) {
            notify('info', '当前预设没有已锁定的条目');
            return;
        }
        setPresetLockRecord(cur, [], []);
        filterLockedOnly = false;
        applyPromptListLocks();
        notify('success', `已清空「${cur}」的所有锁定标记`);
    });

    container.appendChild(wrapper);
}

/* ========================= Initialization ========================= */

function initExtension() {
    getSettings();
    injectExtensionSettingsPanel();
    injectPresetBarButton();
    applyPromptListLocks();
    setupPromptManagerObserver();

    const ctx = getSTContext();
    if (ctx?.eventSource && ctx?.event_types) {
        const { eventSource, event_types } = ctx;
        const refreshEvents = [
            event_types.PRESET_CHANGED,
            event_types.OAI_PRESET_CHANGED_AFTER,
            event_types.MAIN_API_CHANGED,
            event_types.SETTINGS_UPDATED,
            event_types.CHAT_CHANGED,
        ].filter(Boolean);

        for (const evt of refreshEvents) {
            eventSource.on(evt, () => {
                filterLockedOnly = false;
                scheduleDecoratePromptList();
            });
        }
    }

    console.log('[st-preset-lock] Extension initialized (v1.1.0)');
}

(function bootstrap() {
    const ctx = getSTContext();
    if (ctx?.eventSource && ctx?.event_types?.APP_READY) {
        ctx.eventSource.on(ctx.event_types.APP_READY, () => {
            setTimeout(initExtension, 60);
        });
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => setTimeout(initExtension, 200));
    } else {
        setTimeout(initExtension, 200);
    }
})();
