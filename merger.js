/**
 * st-preset-lock — Core Preset Diff & State Inheritance Merger (v1.1.0)
 * Multi-pass high-precision matching engine supporting:
 *  1. Exact UUID / built-in identifier match
 *  2. Exact normalized prompt content fingerprint match (handles full UUID regeneration & duplicate names)
 *  3. Same-title bucket disambiguation (handles 2+ entries sharing titles like "去八股" or dividers "---" via content similarity + role + relative order)
 *  4. Fuzzy content bigram Dice similarity + title overlap match (handles UUID regeneration + title rename + minor content edits)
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
            // Fall back to JSON clone
        }
    }
    return JSON.parse(JSON.stringify(value));
}

/**
 * Normalize a prompt title so minor version bumps or decorative wrappers still match
 * when an author recreates an entry with a new UUID.
 * @param {string} rawName
 * @returns {string}
 */
export function normalizePromptName(rawName) {
    if (typeof rawName !== 'string') return '';
    let s = rawName.trim().toLowerCase();
    if (!s) return '';

    // Strip version tokens like v1.2, ver 2.0.3, [v0.2.6], (正式版), (测试版)
    s = s.replace(/[\[\(\{【（]?\b(?:v|ver|version)\s*\d+(?:\.\d+)*(?:-[a-z0-9]+)?\b[\]\)\}】）]?/gi, '');
    s = s.replace(/[\[\(【（]\s*(?:新|新增|更新|修复|测试|正式版|测试版|先行版|fix|new|update|updated|beta|exp|rc)\s*[\]\)】）]/gi, '');
    // Keep all Unicode letters and numbers (CJK, Latin, digits)
    s = s.replace(/[^\p{L}\p{N}]+/gu, '');
    return s;
}

/**
 * Build a grouping key for prompt titles that works even for single-char or symbol-only divider names (e.g. "━━━", "---").
 * @param {string} rawName
 * @returns {string}
 */
export function getTitleBucketKey(rawName) {
    const norm = normalizePromptName(rawName);
    if (norm.length > 0) return `norm:${norm}`;
    const trimmed = String(rawName ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    return trimmed.length > 0 ? `raw:${trimmed}` : 'empty:';
}

/**
 * Normalize prompt content for exact-content fingerprinting (ignores CRLF vs LF and trailing spaces).
 * @param {string} rawContent
 * @returns {string}
 */
export function normalizePromptContent(rawContent) {
    if (typeof rawContent !== 'string') return '';
    return rawContent.replace(/\r\n/g, '\n').trim().replace(/\s+/g, ' ');
}

/**
 * Compute character-bigram multiset Dice similarity in [0, 1].
 * Fast O(|A| + |B|) and highly accurate on mixed Chinese + Markdown/XML prompt text.
 * @param {string} textA
 * @param {string} textB
 * @returns {number}
 */
export function computeContentSimilarity(textA, textB) {
    const a = normalizePromptContent(textA);
    const b = normalizePromptContent(textB);
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length === 1 || b.length === 1) {
        return a === b ? 1 : (a.includes(b) || b.includes(a) ? 0.5 : 0);
    }

    const sliceLong = (str) => (str.length > 3600 ? `${str.slice(0, 2400)} ${str.slice(-1200)}` : str);
    const sa = sliceLong(a);
    const sb = sliceLong(b);

    const counts = new Map();
    const lenA = sa.length - 1;
    const lenB = sb.length - 1;
    for (let i = 0; i < lenA; i++) {
        const bg = sa.slice(i, i + 2);
        counts.set(bg, (counts.get(bg) || 0) + 1);
    }

    let intersection = 0;
    for (let j = 0; j < lenB; j++) {
        const bg = sb.slice(j, j + 2);
        const c = counts.get(bg) || 0;
        if (c > 0) {
            intersection++;
            counts.set(bg, c - 1);
        }
    }

    return (2 * intersection) / (lenA + lenB);
}

/**
 * Score how likely another preset name in SillyTavern is an older/sibling version of targetName.
 * Used to auto-pick e.g. "【未定】Gemini-v0.2.5" when currently on "【未定】Gemini-v0.2.6（正式版）".
 * @param {string} targetName
 * @param {string[]} candidateNames
 * @returns {string}
 */
export function findBestMatchingPresetName(targetName, candidateNames) {
    const candidates = (candidateNames || []).filter(n => n && n !== 'gui' && n !== targetName);
    if (candidates.length === 0) return targetName || '';

    const normTarget = normalizePromptName(targetName);
    let bestName = candidates[0];
    let bestScore = -1;

    for (const cand of candidates) {
        const normCand = normalizePromptName(cand);
        let score = 0;
        if (normTarget && normCand) {
            if (normTarget === normCand) {
                score = 100;
            } else {
                const sim = computeContentSimilarity(normTarget, normCand);
                score = sim * 80;
                if (normTarget.includes(normCand) || normCand.includes(normTarget)) {
                    score += 15;
                }
            }
        }
        if (/^default$/i.test(cand.trim()) && score < 10) {
            score -= 5;
        }
        if (score > bestScore) {
            bestScore = score;
            bestName = cand;
        }
    }
    return bestName;
}

/**
 * Extract the primary prompt_order entry list from a preset.
 * Prefers character_id 100001 -> 100000 -> longest non-empty order group.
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

    let longest = [];
    for (const g of groups) {
        if (Array.isArray(g?.order) && g.order.length > longest.length) {
            longest = g.order;
        }
    }
    return longest;
}

/**
 * Build an index of preset prompts, their effective enabled states, normalized fields, and relative positions.
 * Uses unique-name fallback for locks ONLY when a locked name is unique in the preset and its ID wasn't directly matched,
 * preventing duplicate-named entries (like two "去八股" blocks) from cross-locking each other.
 * @param {object} preset
 * @param {Set<string>} lockedIds
 * @param {Set<string>} lockedNormNames
 */
export function indexBasePreset(preset, lockedIds = new Set(), lockedNormNames = new Set()) {
    const prompts = Array.isArray(preset?.prompts) ? preset.prompts.filter(Boolean) : [];
    const primaryOrder = getPrimaryOrderList(preset);

    const orderEnabledMap = new Map();
    const orderIndexMap = new Map();
    primaryOrder.forEach((item, idx) => {
        if (!item || typeof item.identifier !== 'string') return;
        orderEnabledMap.set(item.identifier, Boolean(item.enabled));
        orderIndexMap.set(item.identifier, idx);
    });

    const normNameFreq = new Map();
    const matchedLockNamesById = new Set();
    for (const p of prompts) {
        if (!p || typeof p.identifier !== 'string') continue;
        const nn = normalizePromptName(p.name);
        if (nn) {
            normNameFreq.set(nn, (normNameFreq.get(nn) || 0) + 1);
            if (lockedIds.has(p.identifier)) matchedLockNamesById.add(nn);
        }
    }

    const totalOrderLen = primaryOrder.length;
    const totalPromptsLen = prompts.length;
    const byId = new Map();

    prompts.forEach((p, promptIdx) => {
        if (!p || typeof p.identifier !== 'string') return;
        const inPrimaryOrder = orderIndexMap.has(p.identifier);
        const orderIndex = orderIndexMap.get(p.identifier) ?? -1;
        const effectiveEnabled = inPrimaryOrder
            ? orderEnabledMap.get(p.identifier)
            : Boolean(p.enabled);

        const normName = normalizePromptName(p.name);
        const titleKey = getTitleBucketKey(p.name);
        const normContent = normalizePromptContent(p.content);
        const relPos = inPrimaryOrder
            ? (totalOrderLen > 1 ? orderIndex / (totalOrderLen - 1) : 0.5)
            : (totalPromptsLen > 1 ? promptIdx / (totalPromptsLen - 1) : 0.5);

        const lockedById = lockedIds.has(p.identifier);
        const lockedByUniqueNameFallback =
            !lockedById &&
            normName.length > 0 &&
            lockedNormNames.has(normName) &&
            !matchedLockNamesById.has(normName) &&
            normNameFreq.get(normName) === 1;

        const isLocked = lockedById || lockedByUniqueNameFallback;

        byId.set(p.identifier, {
            prompt: cloneData(p),
            identifier: p.identifier,
            name: p.name ?? p.identifier,
            role: p.role || 'system',
            marker: Boolean(p.marker),
            normName,
            titleKey,
            normContent,
            enabled: effectiveEnabled,
            inPrimaryOrder,
            orderIndex,
            promptIdx,
            relPos,
            isLocked,
        });
    });

    return {
        prompts,
        primaryOrder,
        orderEnabledMap,
        orderIndexMap,
        byId,
    };
}

/**
 * Greedily pair highest-scoring (oldRec, newRec) candidates 1-to-1.
 * @param {Array<{oldRec: object, newRec: object, score: number, matchType: string}>} candidates
 * @param {Set<string>} consumedOldIds
 * @param {Map<string, object>} matchesByNewId
 */
function commitGreedyPairs(candidates, consumedOldIds, matchesByNewId) {
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
        if (consumedOldIds.has(cand.oldRec.identifier)) continue;
        if (matchesByNewId.has(cand.newRec.identifier)) continue;
        consumedOldIds.add(cand.oldRec.identifier);
        matchesByNewId.set(cand.newRec.identifier, {
            matchType: cand.matchType,
            oldRecord: cand.oldRec,
            newPrompt: cand.newRec.prompt,
        });
    }
}

/**
 * Analyze differences and matching plan between the user's current preset and a newly imported preset JSON.
 *
 * @param {object} oldPreset - User's active/base preset object
 * @param {object} newPreset - Author's new preset JSON object
 * @param {object} [options]
 * @param {string[]} [options.lockedIds] - Prompt identifiers explicitly locked by the user
 * @param {string[]} [options.lockedNormNames] - Normalized prompt names locked by the user
 * @returns {object} Analysis plan
 */
export function analyzePresetUpdate(oldPreset, newPreset, options = {}) {
    if (!newPreset || typeof newPreset !== 'object' || !Array.isArray(newPreset.prompts)) {
        throw new Error('导入的文件不是有效的酒馆对话补全（Chat Completion）预设 JSON');
    }

    const lockedIds = new Set(options.lockedIds || oldPreset?.extensions?.st_preset_lock?.lockedIds || []);
    const lockedNormNames = new Set(options.lockedNormNames || oldPreset?.extensions?.st_preset_lock?.lockedNames || []);

    const baseIndex = indexBasePreset(oldPreset || {}, lockedIds, lockedNormNames);
    const newIndex = indexBasePreset(newPreset, new Set(), new Set());

    const consumedOldIds = new Set();
    /** @type {Map<string, {matchType: string, oldRecord: object, newPrompt: object}>} */
    const matchesByNewId = new Map();

    const allOldRecords = Array.from(baseIndex.byId.values());
    const allNewRecords = Array.from(newIndex.byId.values());

    // Pass 1: Exact identifier match (UUIDs preserved & built-in markers)
    for (const newRec of allNewRecords) {
        const exactOld = baseIndex.byId.get(newRec.identifier);
        if (exactOld) {
            consumedOldIds.add(exactOld.identifier);
            matchesByNewId.set(newRec.identifier, {
                matchType: 'identifier',
                oldRecord: exactOld,
                newPrompt: newRec.prompt,
            });
        }
    }

    const isEligibleCustom = (rec) => !BUILTIN_IDENTIFIERS.has(rec.identifier) && !rec.marker;

    // Pass 2: Exact normalized content match (catches regenerated UUIDs even when multiple entries share names like "去八股")
    const oldByContent = new Map();
    for (const oldRec of allOldRecords) {
        if (consumedOldIds.has(oldRec.identifier) || !isEligibleCustom(oldRec)) continue;
        if (!oldRec.normContent) continue;
        if (!oldByContent.has(oldRec.normContent)) oldByContent.set(oldRec.normContent, []);
        oldByContent.get(oldRec.normContent).push(oldRec);
    }

    const pass2Candidates = [];
    for (const newRec of allNewRecords) {
        if (matchesByNewId.has(newRec.identifier) || !isEligibleCustom(newRec)) continue;
        if (!newRec.normContent) continue;
        const matchingOldList = oldByContent.get(newRec.normContent);
        if (!matchingOldList) continue;

        for (const oldRec of matchingOldList) {
            let score = 100;
            if (oldRec.name.trim() === newRec.name.trim()) score += 10;
            else if (oldRec.titleKey === newRec.titleKey) score += 6;
            if (oldRec.role === newRec.role) score += 3;
            if (oldRec.inPrimaryOrder === newRec.inPrimaryOrder) score += 2;
            score += 2 * (1 - Math.abs(oldRec.relPos - newRec.relPos));
            pass2Candidates.push({ oldRec, newRec, score, matchType: 'content' });
        }
    }
    commitGreedyPairs(pass2Candidates, consumedOldIds, matchesByNewId);

    // Pass 3: Same-title bucket disambiguation (handles both unique titles AND 2+ duplicate titles like "去八股" or dividers "---")
    const oldByTitleKey = new Map();
    for (const oldRec of allOldRecords) {
        if (consumedOldIds.has(oldRec.identifier) || !isEligibleCustom(oldRec)) continue;
        if (!oldByTitleKey.has(oldRec.titleKey)) oldByTitleKey.set(oldRec.titleKey, []);
        oldByTitleKey.get(oldRec.titleKey).push(oldRec);
    }

    const newByTitleKey = new Map();
    for (const newRec of allNewRecords) {
        if (matchesByNewId.has(newRec.identifier) || !isEligibleCustom(newRec)) continue;
        if (!newByTitleKey.has(newRec.titleKey)) newByTitleKey.set(newRec.titleKey, []);
        newByTitleKey.get(newRec.titleKey).push(newRec);
    }

    for (const [titleKey, newList] of newByTitleKey.entries()) {
        const oldList = oldByTitleKey.get(titleKey);
        if (!oldList || oldList.length === 0) continue;

        const bucketPairs = [];
        for (const oldRec of oldList) {
            for (const newRec of newList) {
                const bothEmpty = !oldRec.normContent && !newRec.normContent;
                const sim = bothEmpty ? 1 : computeContentSimilarity(oldRec.normContent, newRec.normContent);
                const roleBonus = oldRec.role === newRec.role ? 1 : 0;
                const orderFlagBonus = oldRec.inPrimaryOrder === newRec.inPrimaryOrder ? 1 : 0;
                const posScore = 1 - Math.abs(oldRec.relPos - newRec.relPos);

                const score = bothEmpty
                    ? (0.35 * roleBonus + 0.15 * orderFlagBonus + 0.50 * posScore)
                    : (0.68 * sim + 0.12 * roleBonus + 0.05 * orderFlagBonus + 0.15 * posScore);

                bucketPairs.push({ oldRec, newRec, score, matchType: 'name' });
            }
        }
        commitGreedyPairs(bucketPairs, consumedOldIds, matchesByNewId);
    }

    // Pass 4: High content similarity + title overlap fallback (author regenerated UUID + renamed title + tweaked content)
    const remainingOld = allOldRecords.filter(r => !consumedOldIds.has(r.identifier) && isEligibleCustom(r) && r.normContent.length >= 16);
    const remainingNew = allNewRecords.filter(r => !matchesByNewId.has(r.identifier) && isEligibleCustom(r) && r.normContent.length >= 16);

    if (remainingOld.length > 0 && remainingNew.length > 0) {
        const pass4Candidates = [];
        for (const oldRec of remainingOld) {
            for (const newRec of remainingNew) {
                const sim = computeContentSimilarity(oldRec.normContent, newRec.normContent);
                const hasTitleOverlap =
                    oldRec.normName.length >= 2 &&
                    newRec.normName.length >= 2 &&
                    (oldRec.normName.includes(newRec.normName) || newRec.normName.includes(oldRec.normName));

                if (sim >= 0.56 || (hasTitleOverlap && sim >= 0.34)) {
                    const posScore = 1 - Math.abs(oldRec.relPos - newRec.relPos);
                    const roleBonus = oldRec.role === newRec.role ? 0.05 : 0;
                    const score = sim + (hasTitleOverlap ? 0.15 : 0) + roleBonus + 0.08 * posScore;
                    pass4Candidates.push({ oldRec, newRec, score, matchType: 'similarity' });
                }
            }
        }
        commitGreedyPairs(pass4Candidates, consumedOldIds, matchesByNewId);
    }

    const matchedEntries = [];
    const addedEntries = [];
    const lockedConflicts = [];
    let detachedNewStashCount = 0;

    const orderedNewRecords = [];
    const seenNewIds = new Set();
    for (const ordItem of newIndex.primaryOrder) {
        const rec = ordItem?.identifier ? newIndex.byId.get(ordItem.identifier) : null;
        if (rec && !seenNewIds.has(rec.identifier)) {
            orderedNewRecords.push(rec);
            seenNewIds.add(rec.identifier);
        }
    }
    for (const rec of allNewRecords) {
        if (!seenNewIds.has(rec.identifier)) {
            orderedNewRecords.push(rec);
            seenNewIds.add(rec.identifier);
        }
    }

    for (const newRec of orderedNewRecords) {
        const np = newRec.prompt;
        const newDefaultEnabled = newRec.enabled;
        const match = matchesByNewId.get(newRec.identifier);

        if (match) {
            const { oldRecord, matchType } = match;
            const contentChanged = oldRecord.normContent !== newRec.normContent;
            const toggleDiffers = oldRecord.enabled !== newDefaultEnabled;

            const item = {
                identifier: newRec.identifier,
                oldIdentifier: oldRecord.identifier,
                name: newRec.name,
                oldName: oldRecord.name,
                matchType,
                oldEnabled: oldRecord.enabled,
                newDefaultEnabled,
                toggleDiffers,
                contentChanged,
                isLocked: oldRecord.isLocked,
                marker: newRec.marker,
                inOrder: newRec.inPrimaryOrder,
            };
            if (newRec.inPrimaryOrder || oldRecord.isLocked) {
                matchedEntries.push(item);
            }
            if (oldRecord.isLocked && contentChanged && !newRec.marker) {
                lockedConflicts.push({
                    ...item,
                    oldContent: oldRecord.prompt.content ?? '',
                    newContent: np.content ?? '',
                });
            }
        } else {
            if (!newRec.inPrimaryOrder) {
                detachedNewStashCount++;
                continue;
            }
            addedEntries.push({
                identifier: newRec.identifier,
                name: newRec.name,
                role: newRec.role,
                defaultEnabled: newDefaultEnabled,
                contentPreview: String(np.content ?? '').trim().slice(0, 140),
                inOrder: true,
            });
        }
    }

    const removedOrPrivateEntries = [];
    for (const oldRec of allOldRecords) {
        if (consumedOldIds.has(oldRec.identifier)) continue;
        if (BUILTIN_IDENTIFIERS.has(oldRec.identifier) || oldRec.marker) continue;
        if (!oldRec.inPrimaryOrder && !oldRec.isLocked) continue;

        let prevAnchorId = null;
        let nextAnchorId = null;
        if (oldRec.orderIndex >= 0) {
            for (let i = oldRec.orderIndex - 1; i >= 0; i--) {
                const candidateId = baseIndex.primaryOrder[i]?.identifier;
                if (candidateId) {
                    prevAnchorId = candidateId;
                    break;
                }
            }
            for (let i = oldRec.orderIndex + 1; i < baseIndex.primaryOrder.length; i++) {
                const candidateId = baseIndex.primaryOrder[i]?.identifier;
                if (candidateId) {
                    nextAnchorId = candidateId;
                    break;
                }
            }
        }

        removedOrPrivateEntries.push({
            identifier: oldRec.identifier,
            name: oldRec.name,
            enabled: oldRec.enabled,
            isLocked: oldRec.isLocked,
            inPrimaryOrder: oldRec.inPrimaryOrder,
            prevAnchorId,
            nextAnchorId,
            contentPreview: String(oldRec.prompt.content ?? '').trim().slice(0, 140),
            prompt: cloneData(oldRec.prompt),
        });
    }

    const allInternalMatches = [];
    for (const [newId, m] of matchesByNewId.entries()) {
        allInternalMatches.push({
            identifier: newId,
            oldIdentifier: m.oldRecord.identifier,
            name: newIndex.byId.get(newId)?.name ?? newId,
            matchType: m.matchType,
            oldEnabled: m.oldRecord.enabled,
            isLocked: m.oldRecord.isLocked,
        });
    }

    return {
        matchedEntries,
        allInternalMatches,
        addedEntries,
        lockedConflicts,
        removedOrPrivateEntries,
        stats: {
            totalNewPrompts: allNewRecords.length,
            matchedCount: matchedEntries.length,
            smartFallbackCount: matchedEntries.filter(m => m.matchType !== 'identifier').length,
            toggleChangedFromDefaultCount: matchedEntries.filter(m => m.toggleDiffers).length,
            addedCount: addedEntries.length,
            detachedNewStashCount,
            lockedCount: matchedEntries.filter(m => m.isLocked).length + removedOrPrivateEntries.filter(r => r.isLocked).length,
            lockedConflictCount: lockedConflicts.length,
            privateCandidateCount: removedOrPrivateEntries.length,
        },
    };
}

/**
 * Execute the preset merge according to the analysis and user selections.
 */
export function mergePresets(oldPreset, newPreset, config = {}) {
    const {
        lockedIds: rawLockedIds = oldPreset?.extensions?.st_preset_lock?.lockedIds || [],
        lockedNormNames: rawLockedNames = oldPreset?.extensions?.st_preset_lock?.lockedNames || [],
        matchedEntryToggles = {},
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

    const oldToNewIdMap = new Map();
    const matchByNewId = new Map();
    for (const m of analysis.allInternalMatches) {
        oldToNewIdMap.set(m.oldIdentifier, m.identifier);
        matchByNewId.set(m.identifier, m);
    }

    const getEffectiveMatchedToggle = (newId, fallbackEnabled) => {
        if (Object.hasOwn(matchedEntryToggles, newId)) {
            return Boolean(matchedEntryToggles[newId]);
        }
        return Boolean(fallbackEnabled);
    };

    const privateIdsToKeep = new Set(
        Array.isArray(keepPrivateIds)
            ? keepPrivateIds
            : analysis.removedOrPrivateEntries.filter(e => e.isLocked).map(e => e.identifier),
    );

    const migratedLockedIds = new Set();
    const migratedLockedNames = new Set();

    // 1. Update prompts[] array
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
        const finalEnabled = getEffectiveMatchedToggle(np.identifier, match.oldEnabled);
        np.enabled = finalEnabled;

        if (match.isLocked) {
            migratedLockedIds.add(np.identifier);
            const norm = normalizePromptName(np.name);
            if (norm.length > 0) migratedLockedNames.add(norm);

            if (!np.marker && oldRec && !acceptAuthorSet.has(np.identifier)) {
                const preserved = cloneData(oldRec.prompt);
                preserved.identifier = np.identifier;
                preserved.enabled = finalEnabled;
                return preserved;
            }
        }
        return np;
    });

    // 2. Append kept private entries to merged.prompts
    const keptPrivateRecords = [];
    for (const priv of analysis.removedOrPrivateEntries) {
        if (!privateIdsToKeep.has(priv.identifier)) continue;
        if (!merged.prompts.some(p => p && p.identifier === priv.identifier)) {
            const clonedPrompt = cloneData(priv.prompt);
            clonedPrompt.enabled = priv.enabled;
            merged.prompts.push(clonedPrompt);
        }
        keptPrivateRecords.push(priv);
        if (priv.isLocked) {
            migratedLockedIds.add(priv.identifier);
            const norm = normalizePromptName(priv.name);
            if (norm.length > 0) migratedLockedNames.add(norm);
        }
    }

    // 3. Update prompt_order groups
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
            const validNewIds = new Set(merged.prompts.map(p => p?.identifier).filter(Boolean));
            const newDefaultMap = new Map(newOrderArr.map(x => [x.identifier, Boolean(x.enabled)]));
            const placed = new Set();

            for (const oldItem of correspondingOldOrderArr) {
                if (!oldItem?.identifier) continue;
                const targetId = oldToNewIdMap.get(oldItem.identifier) || oldItem.identifier;
                if (!validNewIds.has(targetId) || placed.has(targetId)) continue;
                const enabledVal = Object.hasOwn(matchedEntryToggles, targetId)
                    ? Boolean(matchedEntryToggles[targetId])
                    : Boolean(oldItem.enabled);
                resultOrder.push({
                    identifier: targetId,
                    enabled: enabledVal,
                });
                placed.add(targetId);
            }

            newOrderArr.forEach((newItem, idx) => {
                if (!newItem?.identifier || placed.has(newItem.identifier)) return;
                const enabledVal = Object.hasOwn(addedEntryToggles, newItem.identifier)
                    ? Boolean(addedEntryToggles[newItem.identifier])
                    : (Object.hasOwn(matchedEntryToggles, newItem.identifier)
                        ? Boolean(matchedEntryToggles[newItem.identifier])
                        : Boolean(newDefaultMap.get(newItem.identifier)));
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
            resultOrder = newOrderArr.map((item) => {
                if (!item || typeof item.identifier !== 'string') return item;
                const id = item.identifier;
                if (Object.hasOwn(matchedEntryToggles, id)) {
                    return { ...item, enabled: Boolean(matchedEntryToggles[id]) };
                }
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

            for (const priv of keptPrivateRecords) {
                if (!priv.inPrimaryOrder && !priv.isLocked) continue;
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

    // 5. Inherit preset-bound regex script disabled toggles
    let inheritedRegexCount = 0;
    const syncRegexList = (oldList, newList) => {
        if (!Array.isArray(oldList) || !Array.isArray(newList)) return;
        const oldRegexToggleMap = new Map();
        for (const rx of oldList) {
            if (!rx || typeof rx !== 'object') continue;
            const flag = rx.disabled !== undefined ? Boolean(rx.disabled) : (rx.enabled !== undefined ? !rx.enabled : null);
            if (flag === null) continue;
            if (rx.id) oldRegexToggleMap.set(`id:${rx.id}`, flag);
            const nameKey = rx.scriptName || rx.name;
            if (nameKey) oldRegexToggleMap.set(`name:${String(nameKey).trim()}`, flag);
        }

        for (const newRx of newList) {
            if (!newRx || typeof newRx !== 'object') continue;
            const byIdKey = newRx.id ? `id:${newRx.id}` : null;
            const nameKey = newRx.scriptName || newRx.name;
            const byNameKey = nameKey ? `name:${String(nameKey).trim()}` : null;
            const matchedDisabled = (byIdKey && oldRegexToggleMap.has(byIdKey))
                ? oldRegexToggleMap.get(byIdKey)
                : ((byNameKey && oldRegexToggleMap.has(byNameKey)) ? oldRegexToggleMap.get(byNameKey) : null);

            if (matchedDisabled !== null) {
                if ('disabled' in newRx || !('enabled' in newRx)) {
                    newRx.disabled = matchedDisabled;
                }
                if ('enabled' in newRx) {
                    newRx.enabled = !matchedDisabled;
                }
                inheritedRegexCount++;
            }
        }
    };

    if (inheritRegexToggles) {
        syncRegexList(oldPreset?.extensions?.regex_scripts, merged?.extensions?.regex_scripts);
        syncRegexList(
            oldPreset?.extensions?.SPreset?.RegexBinding?.regexes,
            merged?.extensions?.SPreset?.RegexBinding?.regexes,
        );
    }

    // 6. Persist migrated lock metadata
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
