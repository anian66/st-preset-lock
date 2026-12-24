/**
 * st-preset-lock — Core Preset Diff & State Inheritance Merger
 * Pure ES module with zero DOM dependencies so it runs identically in browser and Node tests.
 */

/** Environment / connection keys locked to the player's local setup by default */
export const LOCAL_ENV_KEYS = Object.freeze([
    'openai_max_context',
    'openai_max_tokens',
    'max_context_unlocked',
    'stream_openai',
    'chat_completion_source',
    'openai_model',
    'claude_model',
    'windowai_model',
    'openrouter_model',
    'google_model',
    'deepseek_model',
    'custom_model',
    'custom_url',
    'reverse_proxy',
    'proxy_password',
]);

/** Built-in SillyTavern system/marker identifiers that should only match by exact identifier */
export const BUILTIN_IDENTIFIERS = new Set([
    'main',
    'nsfw',
    'jailbreak',
    'enhanceDefinitions',
    'chatHistory',
    'worldInfoBefore',
    'worldInfoAfter',
    'charDescription',
    'charPersonality',
    'scenario',
    'personaDescription',
    'dialogueExamples',
]);

/**
 * Deep clone any JSON-safe preset structure.
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneData(value) {
    if (value === undefined || value === null) return value;
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall back to JSON clone if proxy/non-cloneable properties exist
        }
    }
    return JSON.parse(JSON.stringify(value));
}

/**
 * Normalize a prompt title so minor version bumps or decorative wrappers still match
 * when an author recreates an entry with a new UUID.
 * Examples:
 *   "【文风】现代日常流 v1.2" -> "文风现代日常流"
 *   "[v2.0.1] 思维链折叠 (新)" -> "思维链折叠"
 * @param {string} rawName
 * @returns {string}
 */
export function normalizePromptName(rawName) {
    if (typeof rawName !== 'string') return '';
    let s = rawName.trim().toLowerCase();
    if (!s) return '';

    // Strip common version tokens like v1.2, ver 2.0.3, [v3], (v1.5beta)
    s = s.replace(/[\[\(\{【（]?\b(?:v|ver|version)\s*\d+(?:\.\d+)*(?:-[a-z0-9]+)?\b[\]\)\}】）]?/gi, '');
    // Strip trailing update tags like (新), [更新], (fix), [beta]
    s = s.replace(/[\[\(【（]\s*(?:新|新增|更新|修复|测试|fix|new|update|updated|beta|exp)\s*[\]\)】）]/gi, '');
    // Strip decorative symbols, brackets, punctuation, and whitespace, keeping CJK & alphanumeric characters
    s = s.replace(/[^\p{L}\p{N}]+/gu, '');
    return s;
}

/**
 * Extract the primary prompt_order entry list from a preset.
 * Prefers character_id 100001 -> 100000 -> first non-empty order group.
 * @param {object} preset
 * @returns {Array<{identifier: string, enabled: boolean}>}
 */
export function getPrimaryOrderList(preset) {
    const groups = Array.isArray(preset?.prompt_order) ? preset.prompt_order : [];
    if (!groups.length) return [];

    const by100001 = groups.find(g => String(g?.character_id) === '100001' && Array.isArray(g.order) && g.order.length > 0);
    if (by100001) return by100001.order;

    const by100000 = groups.find(g => String(g?.character_id) === '100000' && Array.isArray(g.order) && g.order.length > 0);
    if (by100000) return by100000.order;

    const firstNonEmpty = groups.find(g => Array.isArray(g?.order) && g.order.length > 0);
    return firstNonEmpty ? firstNonEmpty.order : [];
}

/**
 * Build an index of old preset prompts, their effective enabled states, and order positions.
 * @param {object} oldPreset
 * @param {Set<string>} lockedIds
 * @param {Set<string>} lockedNormNames
 */
export function indexBasePreset(oldPreset, lockedIds = new Set(), lockedNormNames = new Set()) {
    const prompts = Array.isArray(oldPreset?.prompts) ? oldPreset.prompts.filter(Boolean) : [];
    const primaryOrder = getPrimaryOrderList(oldPreset);

    const orderEnabledMap = new Map();
    const orderIndexMap = new Map();
    primaryOrder.forEach((item, idx) => {
        if (!item || typeof item.identifier !== 'string') return;
        orderEnabledMap.set(item.identifier, Boolean(item.enabled));
        orderIndexMap.set(item.identifier, idx);
    });

    const byId = new Map();
    const byNormNameBuckets = new Map();

    for (const p of prompts) {
        if (!p || typeof p.identifier !== 'string') continue;
        const effectiveEnabled = orderEnabledMap.has(p.identifier)
            ? orderEnabledMap.get(p.identifier)
            : Boolean(p.enabled);
        const normName = normalizePromptName(p.name);
        const isLocked = lockedIds.has(p.identifier) || (normName.length >= 2 && lockedNormNames.has(normName));

        const record = {
            prompt: cloneData(p),
            identifier: p.identifier,
            name: p.name ?? p.identifier,
            normName,
            enabled: effectiveEnabled,
            inPrimaryOrder: orderIndexMap.has(p.identifier),
            orderIndex: orderIndexMap.get(p.identifier) ?? -1,
            isLocked,
        };
        byId.set(p.identifier, record);

        if (!BUILTIN_IDENTIFIERS.has(p.identifier) && !p.marker && normName.length >= 2) {
            if (!byNormNameBuckets.has(normName)) {
                byNormNameBuckets.set(normName, []);
            }
            byNormNameBuckets.get(normName).push(record);
        }
    }

    return {
        prompts,
        primaryOrder,
        orderEnabledMap,
        orderIndexMap,
        byId,
        byNormNameBuckets,
    };
}

/**
 * Analyze differences and matching plan between the user's current preset and a newly imported preset JSON.
 *
 * @param {object} oldPreset - User's active/base preset object
 * @param {object} newPreset - Author's new preset JSON object
 * @param {object} [options]
 * @param {string[]} [options.lockedIds] - Prompt identifiers explicitly locked by the user
 * @param {string[]} [options.lockedNormNames] - Normalized prompt names locked by the user
 * @returns {object} Analysis plan detailing matched, added, modifiedLocked, and privateOld entries
 */
export function analyzePresetUpdate(oldPreset, newPreset, options = {}) {
    if (!newPreset || typeof newPreset !== 'object' || !Array.isArray(newPreset.prompts)) {
        throw new Error('导入的文件不是有效的酒馆对话补全（Chat Completion）预设 JSON');
    }

    const lockedIds = new Set(options.lockedIds || oldPreset?.extensions?.st_preset_lock?.lockedIds || []);
    const lockedNormNames = new Set(options.lockedNormNames || oldPreset?.extensions?.st_preset_lock?.lockedNames || []);

    const baseIndex = indexBasePreset(oldPreset || {}, lockedIds, lockedNormNames);
    const newPrompts = newPreset.prompts.filter(Boolean);
    const newPrimaryOrder = getPrimaryOrderList(newPreset);
    const newOrderEnabledMap = new Map();
    newPrimaryOrder.forEach((item) => {
        if (item && typeof item.identifier === 'string') {
            newOrderEnabledMap.set(item.identifier, Boolean(item.enabled));
        }
    });

    const consumedOldIds = new Set();
    /** @type {Map<string, object>} newId -> matchRecord */
    const matchesByNewId = new Map();

    // Pass 1: Exact identifier match
    for (const np of newPrompts) {
        if (!np || typeof np.identifier !== 'string') continue;
        const exactOld = baseIndex.byId.get(np.identifier);
        if (exactOld) {
            consumedOldIds.add(exactOld.identifier);
            matchesByNewId.set(np.identifier, {
                matchType: 'identifier',
                oldRecord: exactOld,
                newPrompt: np,
            });
        }
    }

    // Pass 2: Normalized name fallback for recreated UUID entries (only unique 1-to-1 unmatched candidates)
    const unmatchedNewByNorm = new Map();
    for (const np of newPrompts) {
        if (!np || typeof np.identifier !== 'string') continue;
        if (matchesByNewId.has(np.identifier)) continue;
        if (BUILTIN_IDENTIFIERS.has(np.identifier) || np.marker) continue;
        const norm = normalizePromptName(np.name);
        if (norm.length < 2) continue;
        if (!unmatchedNewByNorm.has(norm)) unmatchedNewByNorm.set(norm, []);
        unmatchedNewByNorm.get(norm).push(np);
    }

    for (const [norm, candidateNewList] of unmatchedNewByNorm.entries()) {
        if (candidateNewList.length !== 1) continue;
        const oldBucket = (baseIndex.byNormNameBuckets.get(norm) || []).filter(r => !consumedOldIds.has(r.identifier));
        if (oldBucket.length !== 1) continue;

        const matchedOld = oldBucket[0];
        const matchedNew = candidateNewList[0];
        consumedOldIds.add(matchedOld.identifier);
        matchesByNewId.set(matchedNew.identifier, {
            matchType: 'name',
            oldRecord: matchedOld,
            newPrompt: matchedNew,
        });
    }

    const matchedEntries = [];
    const addedEntries = [];
    const lockedConflicts = [];

    for (const np of newPrompts) {
        if (!np || typeof np.identifier !== 'string') continue;
        const newDefaultEnabled = newOrderEnabledMap.has(np.identifier)
            ? newOrderEnabledMap.get(np.identifier)
            : Boolean(np.enabled);

        const match = matchesByNewId.get(np.identifier);
        if (match) {
            const { oldRecord, matchType } = match;
            const contentChanged = (oldRecord.prompt.content ?? '') !== (np.content ?? '');
            const toggleDiffers = oldRecord.enabled !== newDefaultEnabled;

            const item = {
                identifier: np.identifier,
                oldIdentifier: oldRecord.identifier,
                name: np.name ?? np.identifier,
                oldName: oldRecord.name,
                matchType,
                oldEnabled: oldRecord.enabled,
                newDefaultEnabled,
                toggleDiffers,
                contentChanged,
                isLocked: oldRecord.isLocked,
                marker: Boolean(np.marker),
            };
            matchedEntries.push(item);
            if (oldRecord.isLocked && contentChanged && !np.marker) {
                lockedConflicts.push({
                    ...item,
                    oldContent: oldRecord.prompt.content ?? '',
                    newContent: np.content ?? '',
                });
            }
        } else {
            addedEntries.push({
                identifier: np.identifier,
                name: np.name ?? np.identifier,
                role: np.role || 'system',
                defaultEnabled: newDefaultEnabled,
                contentPreview: String(np.content ?? '').slice(0, 140),
                inOrder: newOrderEnabledMap.has(np.identifier),
            });
        }
    }

    // Old entries absent from the new preset (user's private custom entries or author-removed entries)
    const removedOrPrivateEntries = [];
    for (const [oldId, oldRecord] of baseIndex.byId.entries()) {
        if (consumedOldIds.has(oldId)) continue;
        if (BUILTIN_IDENTIFIERS.has(oldId) || oldRecord.prompt.marker) continue;

        // Find neighboring anchors in old primaryOrder so we can re-insert at the exact relative position
        let prevAnchorId = null;
        let nextAnchorId = null;
        if (oldRecord.orderIndex >= 0) {
            for (let i = oldRecord.orderIndex - 1; i >= 0; i--) {
                const candidateId = baseIndex.primaryOrder[i]?.identifier;
                if (candidateId) {
                    prevAnchorId = candidateId;
                    break;
                }
            }
            for (let i = oldRecord.orderIndex + 1; i < baseIndex.primaryOrder.length; i++) {
                const candidateId = baseIndex.primaryOrder[i]?.identifier;
                if (candidateId) {
                    nextAnchorId = candidateId;
                    break;
                }
            }
        }

        removedOrPrivateEntries.push({
            identifier: oldId,
            name: oldRecord.name,
            enabled: oldRecord.enabled,
            isLocked: oldRecord.isLocked,
            inPrimaryOrder: oldRecord.inPrimaryOrder,
            prevAnchorId,
            nextAnchorId,
            contentPreview: String(oldRecord.prompt.content ?? '').slice(0, 140),
            prompt: cloneData(oldRecord.prompt),
        });
    }

    return {
        matchedEntries,
        addedEntries,
        lockedConflicts,
        removedOrPrivateEntries,
        stats: {
            totalNewPrompts: newPrompts.length,
            matchedCount: matchedEntries.length,
            nameFallbackCount: matchedEntries.filter(m => m.matchType === 'name').length,
            toggleChangedFromDefaultCount: matchedEntries.filter(m => m.toggleDiffers).length,
            addedCount: addedEntries.length,
            lockedCount: matchedEntries.filter(m => m.isLocked).length + removedOrPrivateEntries.filter(r => r.isLocked).length,
            lockedConflictCount: lockedConflicts.length,
            privateCandidateCount: removedOrPrivateEntries.length,
        },
    };
}

/**
 * Execute the preset merge according to the analysis and user selections.
 *
 * @param {object} oldPreset - User's active/base preset object
 * @param {object} newPreset - Author's new preset JSON object
 * @param {object} [config]
 * @param {string[]} [config.lockedIds] - Locked prompt identifiers
 * @param {string[]} [config.lockedNormNames] - Locked normalized names
 * @param {Record<string, boolean>} [config.addedEntryToggles] - Custom enabled overrides for newly added entries
 * @param {string[]} [config.keepPrivateIds] - Identifiers of old-only entries to carry forward into new preset
 * @param {string[]} [config.useAuthorContentForLockedIds] - Locked IDs where user explicitly chose to accept author's new content
 * @param {boolean} [config.keepLocalEnvParams=true] - Preserve max_context, max_tokens, stream, model/source settings
 * @param {boolean} [config.inheritRegexToggles=true] - Preserve disabled states of matching preset-bound regex scripts
 * @param {boolean} [config.preserveCustomOrder=false] - Keep user's prompt_order sequence instead of author's new sequence
 * @returns {{ mergedPreset: object, migratedLockedIds: string[], summary: object }}
 */
export function mergePresets(oldPreset, newPreset, config = {}) {
    const {
        lockedIds: rawLockedIds = oldPreset?.extensions?.st_preset_lock?.lockedIds || [],
        lockedNormNames: rawLockedNames = oldPreset?.extensions?.st_preset_lock?.lockedNames || [],
        addedEntryToggles = {},
        keepPrivateIds = null,
        useAuthorContentForLockedIds = [],
        keepLocalEnvParams = true,
        inheritRegexToggles = true,
        preserveCustomOrder = false,
    } = config;

    const lockedIdSet = new Set(rawLockedIds);
    const lockedNameSet = new Set(rawLockedNames);
    const acceptAuthorSet = new Set(useAuthorContentForLockedIds);

    const analysis = analyzePresetUpdate(oldPreset, newPreset, {
        lockedIds: Array.from(lockedIdSet),
        lockedNormNames: Array.from(lockedNameSet),
    });
    const baseIndex = indexBasePreset(oldPreset || {}, lockedIdSet, lockedNameSet);
    const merged = cloneData(newPreset);

    // Map oldId -> newId (for name-fallback UUID migrations) and newId -> match item
    const oldToNewIdMap = new Map();
    const matchByNewId = new Map();
    for (const m of analysis.matchedEntries) {
        oldToNewIdMap.set(m.oldIdentifier, m.identifier);
        matchByNewId.set(m.identifier, m);
    }

    // Determine which old-only entries to carry over:
    // If keepPrivateIds is explicitly passed, use it; otherwise default to keeping locked old-only entries!
    const privateIdsToKeep = new Set(
        Array.isArray(keepPrivateIds)
            ? keepPrivateIds
            : analysis.removedOrPrivateEntries.filter(e => e.isLocked).map(e => e.identifier),
    );

    const migratedLockedIds = new Set();
    const migratedLockedNames = new Set();

    // 1. Update prompts[] array: inherit enabled state & apply locked prompt content/injection protection
    merged.prompts = (Array.isArray(merged.prompts) ? merged.prompts : []).map((np) => {
        if (!np || typeof np.identifier !== 'string') return np;
        const match = matchByNewId.get(np.identifier);
        if (!match) {
            if (Object.hasOwn(addedEntryToggles, np.identifier)) {
                np.enabled = Boolean(addedEntryToggles[np.identifier]);
            }
            return np;
        }

        const oldRec = baseIndex.byId.get(match.oldIdentifier);
        np.enabled = match.oldEnabled;

        if (match.isLocked) {
            migratedLockedIds.add(np.identifier);
            const norm = normalizePromptName(np.name);
            if (norm.length >= 2) migratedLockedNames.add(norm);

            if (!np.marker && oldRec && !acceptAuthorSet.has(np.identifier)) {
                // Preserve user's locked prompt text & injection parameters while adopting new UUID if recreated
                const preserved = cloneData(oldRec.prompt);
                preserved.identifier = np.identifier;
                preserved.enabled = match.oldEnabled;
                return preserved;
            }
        }
        return np;
    });

    // 2. Append kept private entries to merged.prompts
    const keptPrivateRecords = [];
    for (const priv of analysis.removedOrPrivateEntries) {
        if (!privateIdsToKeep.has(priv.identifier)) continue;
        // Avoid duplicate ID collision
        if (!merged.prompts.some(p => p && p.identifier === priv.identifier)) {
            const clonedPrompt = cloneData(priv.prompt);
            clonedPrompt.enabled = priv.enabled;
            merged.prompts.push(clonedPrompt);
        }
        keptPrivateRecords.push(priv);
        if (priv.isLocked) {
            migratedLockedIds.add(priv.identifier);
            const norm = normalizePromptName(priv.name);
            if (norm.length >= 2) migratedLockedNames.add(norm);
        }
    }

    // 3. Update prompt_order groups (100000, 100001, and character-specific orders)
    if (!Array.isArray(merged.prompt_order)) {
        merged.prompt_order = [];
    }

    const oldGroupsByCharId = new Map();
    if (Array.isArray(oldPreset?.prompt_order)) {
        for (const g of oldPreset.prompt_order) {
            if (g && g.character_id !== undefined && Array.isArray(g.order)) {
                oldGroupsByCharId.set(String(g.character_id), g.order);
            }
        }
    }

    const updateOrderArray = (newOrderArr, correspondingOldOrderArr) => {
        const localOldEnabled = new Map();
        if (Array.isArray(correspondingOldOrderArr)) {
            for (const item of correspondingOldOrderArr) {
                if (!item || typeof item.identifier !== 'string') continue;
                const mappedId = oldToNewIdMap.get(item.identifier) || item.identifier;
                localOldEnabled.set(mappedId, Boolean(item.enabled));
            }
        }

        let resultOrder = [];

        if (preserveCustomOrder && Array.isArray(correspondingOldOrderArr) && correspondingOldOrderArr.length > 0) {
            // Keep user's custom sequence for existing items, then insert author's new items near neighbors
            const validNewIds = new Set(merged.prompts.map(p => p?.identifier).filter(Boolean));
            const newDefaultMap = new Map(newOrderArr.map(x => [x.identifier, Boolean(x.enabled)]));
            const placed = new Set();

            for (const oldItem of correspondingOldOrderArr) {
                if (!oldItem?.identifier) continue;
                const targetId = oldToNewIdMap.get(oldItem.identifier) || oldItem.identifier;
                if (!validNewIds.has(targetId) || placed.has(targetId)) continue;
                resultOrder.push({
                    identifier: targetId,
                    enabled: Boolean(oldItem.enabled),
                });
                placed.add(targetId);
            }

            // Splice any brand-new items from newOrderArr at their relative neighbor position
            newOrderArr.forEach((newItem, idx) => {
                if (!newItem?.identifier || placed.has(newItem.identifier)) return;
                const enabledVal = Object.hasOwn(addedEntryToggles, newItem.identifier)
                    ? Boolean(addedEntryToggles[newItem.identifier])
                    : Boolean(newDefaultMap.get(newItem.identifier));
                const entryObj = { identifier: newItem.identifier, enabled: enabledVal };

                let inserted = false;
                for (let prev = idx - 1; prev >= 0; prev--) {
                    const prevId = newOrderArr[prev]?.identifier;
                    const anchorIdx = resultOrder.findIndex(r => r.identifier === prevId);
                    if (anchorIdx !== -1) {
                        resultOrder.splice(anchorIdx + 1, 0, entryObj);
                        inserted = true;
                        break;
                    }
                }
                if (!inserted) {
                    resultOrder.push(entryObj);
                }
                placed.add(newItem.identifier);
            });
        } else {
            // Follow author's new prompt_order sequence while inheriting every matched toggle state
            resultOrder = newOrderArr.map((item) => {
                if (!item || typeof item.identifier !== 'string') return item;
                const id = item.identifier;
                if (Object.hasOwn(addedEntryToggles, id) && !matchByNewId.has(id)) {
                    return { ...item, enabled: Boolean(addedEntryToggles[id]) };
                }
                if (localOldEnabled.has(id)) {
                    return { ...item, enabled: localOldEnabled.get(id) };
                }
                const globalMatch = matchByNewId.get(id);
                if (globalMatch) {
                    return { ...item, enabled: globalMatch.oldEnabled };
                }
                return { ...item, enabled: Boolean(item.enabled) };
            });

            // Re-insert kept private entries at their original relative anchor positions
            for (const priv of keptPrivateRecords) {
                if (!priv.inPrimaryOrder) continue;
                if (resultOrder.some(r => r?.identifier === priv.identifier)) continue;

                const entryToInsert = {
                    identifier: priv.identifier,
                    enabled: localOldEnabled.has(priv.identifier)
                        ? localOldEnabled.get(priv.identifier)
                        : priv.enabled,
                };

                const mappedPrev = priv.prevAnchorId ? (oldToNewIdMap.get(priv.prevAnchorId) || priv.prevAnchorId) : null;
                const mappedNext = priv.nextAnchorId ? (oldToNewIdMap.get(priv.nextAnchorId) || priv.nextAnchorId) : null;

                let insertIdx = -1;
                if (mappedPrev) {
                    const foundPrev = resultOrder.findIndex(r => r?.identifier === mappedPrev);
                    if (foundPrev !== -1) insertIdx = foundPrev + 1;
                }
                if (insertIdx === -1 && mappedNext) {
                    const foundNext = resultOrder.findIndex(r => r?.identifier === mappedNext);
                    if (foundNext !== -1) insertIdx = foundNext;
                }

                if (insertIdx !== -1) {
                    resultOrder.splice(insertIdx, 0, entryToInsert);
                } else {
                    resultOrder.push(entryToInsert);
                }
            }
        }

        return resultOrder;
    };

    const handledCharIds = new Set();
    for (const group of merged.prompt_order) {
        if (!group || !Array.isArray(group.order)) continue;
        const cid = String(group.character_id);
        handledCharIds.add(cid);
        const matchingOldOrder = oldGroupsByCharId.get(cid) || baseIndex.primaryOrder;
        group.order = updateOrderArray(group.order, matchingOldOrder);
    }

    // Carry over character-specific prompt_order overrides (anything other than 100000 / 100001)
    for (const [cid, oldCharOrder] of oldGroupsByCharId.entries()) {
        if (handledCharIds.has(cid) || cid === '100000' || cid === '100001') continue;
        const templateNewOrder = getPrimaryOrderList(newPreset);
        const numericOrStringId = /^\d+$/.test(cid) ? Number(cid) : cid;
        merged.prompt_order.push({
            character_id: numericOrStringId,
            order: updateOrderArray(templateNewOrder, oldCharOrder),
        });
    }

    // 4. Preserve local environment/connection parameters if enabled
    if (keepLocalEnvParams && oldPreset && typeof oldPreset === 'object') {
        for (const key of LOCAL_ENV_KEYS) {
            if (oldPreset[key] !== undefined) {
                merged[key] = cloneData(oldPreset[key]);
            }
        }
    }

    // 5. Inherit preset-bound regex script disabled toggles if present in extensions.regex_scripts
    let inheritedRegexCount = 0;
    if (
        inheritRegexToggles &&
        Array.isArray(oldPreset?.extensions?.regex_scripts) &&
        Array.isArray(merged?.extensions?.regex_scripts)
    ) {
        const oldRegexToggleMap = new Map();
        for (const rx of oldPreset.extensions.regex_scripts) {
            if (!rx || typeof rx !== 'object') continue;
            if (rx.id) oldRegexToggleMap.set(`id:${rx.id}`, Boolean(rx.disabled));
            if (rx.scriptName) oldRegexToggleMap.set(`name:${String(rx.scriptName).trim()}`, Boolean(rx.disabled));
        }

        for (const newRx of merged.extensions.regex_scripts) {
            if (!newRx || typeof newRx !== 'object') continue;
            const byIdKey = newRx.id ? `id:${newRx.id}` : null;
            const byNameKey = newRx.scriptName ? `name:${String(newRx.scriptName).trim()}` : null;
            if (byIdKey && oldRegexToggleMap.has(byIdKey)) {
                newRx.disabled = oldRegexToggleMap.get(byIdKey);
                inheritedRegexCount++;
            } else if (byNameKey && oldRegexToggleMap.has(byNameKey)) {
                newRx.disabled = oldRegexToggleMap.get(byNameKey);
                inheritedRegexCount++;
            }
        }
    }

    // 6. Persist migrated lock metadata inside preset.extensions.st_preset_lock
    if (!merged.extensions || typeof merged.extensions !== 'object') {
        merged.extensions = {};
    }
    merged.extensions.st_preset_lock = {
        lockedIds: Array.from(migratedLockedIds),
        lockedNames: Array.from(migratedLockedNames),
        updatedAt: new Date().toISOString(),
    };

    return {
        mergedPreset: merged,
        migratedLockedIds: Array.from(migratedLockedIds),
        migratedLockedNames: Array.from(migratedLockedNames),
        summary: {
            inheritedToggleCount: analysis.matchedEntries.length,
            addedCount: analysis.addedEntries.length,
            lockedProtectedCount: migratedLockedIds.size,
            keptPrivateCount: keptPrivateRecords.length,
            inheritedRegexCount,
        },
    };
}
